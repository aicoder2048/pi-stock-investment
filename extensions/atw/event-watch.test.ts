import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prevTradingDay } from "../market-hours";
import type { Submission } from "./contracts";
import { toCsv } from "../market-data";
import { readEventWatch, scanEvents } from "./event-watch";
import { manageWatches, subscribe as register } from "./research-watch";
import { Ledger } from "./ledger";

const day = "2026-07-06",
  prev = "2026-07-02";
const now = Date.parse(day + "T15:00:00Z");
const prior = Date.parse(prev + "T21:00:00Z");
const iso = (at: number) => new Date(at).toISOString();
const lead = {
  key: "one",
  title: "XYZ CEO testifies",
  category: "听证",
  source: "wire",
  published: iso(now - 60000),
  url: "https://example.org/hearing",
};
let root: string, path: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "atw-event-"));
  mkdirSync(join(root, "data"));
  path = join(root, ".atw-review", "ledger.sqlite");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function bar(symbol: string, c: number) {
  writeFileSync(join(root, "data", symbol + ".csv"), toCsv([{ date: prev, o: c, h: c, l: c, c, adj: c, v: 1234 }]));
}

async function setup(expires = day, created = prior) {
  bar("SPY", 300);
  bar("XYZ", 100);
  const ledger = new Ledger(path, () => created);
  using db = ledger.db;
  const { caseId, runId } = ledger.submit({
    requestId: iso(created),
    symbol: "XYZ",
    benchmark: "SPY",
    model: "test/model",
    question: "继续观察吗？",
    direction: null,
    rules: [
      { below: 95, expires },
      { date: expires, expires },
    ],
    snapshot: {
      day: prev,
      close: 100,
      benchmarkClose: 300,
      asOf: iso(created),
      validUntil: iso(created + 3600000),
      portfolioHash: null,
      policy: { currency: "USD", maxRisk: 0, sides: [] },
    },
  });
  await ledger.resume(
    runId,
    async () => ({ kind: "decision", action: "defer", quantity: 0, reason: "watch" }),
    (s) => s.snapshot,
  );
  return caseId;
}
const scan = (events = [lead], apply = true, at = now) => scanEvents(root, apply, at, async () => ({ events, errors: [] }));

test("event preview leaves a pre-migration database unchanged; only fresh HTTPS headlines enter the latest watched case", async () => {
  expect((await scan()).checked).toEqual([]);
  expect(existsSync(path)).toBeFalse();
  await setup();
  const caseId = await setup(day, now - 120000);
  using db = new Database(path);
  expect(readEventWatch(db)).toEqual({ checks: [], items: [] });
  const before = readFileSync(path);
  const events = [
    lead,
    lead,
    { ...lead, key: "two", title: "XYZ \nregulatory probe" },
    { ...lead, key: "late", published: iso(now + 1) },
    { ...lead, key: "unsafe", url: "javascript:bad()" },
    { ...lead, key: "before", published: iso(now - 180000) },
    { ...lead, key: "invalid", published: "bad" },
  ];
  expect((await scan(events, false)).alerts).toHaveLength(2);
  expect(readFileSync(path)).toEqual(before);
  const first = await scan(events);
  expect(first.errors).toEqual([]);
  expect(first.checked).toEqual(["XYZ"]);
  expect(first.alerts).toHaveLength(2);
  expect(first.resumeRunIds).toHaveLength(1);
  const [id] = first.resumeRunIds;
  expect(db.query("SELECT caseId,workflow FROM runs WHERE runId=?").get(id)).toEqual({ caseId, workflow: "event-watch@1" });
  expect(readEventWatch(db).items.map((r) => r.runId)).toEqual([id, id]);
  expect((await scan(events)).alerts).toEqual([]);
  const later = await scan([{ ...lead, key: "other" }]);
  expect(later.resumeRunIds).toEqual([id]);
  expect(readEventWatch(db).items.filter((r) => !r.runId)).toHaveLength(1);
  expect(db.query("SELECT * FROM event_reviews").all()).toHaveLength(1);
  db.run("UPDATE runs SET state='retry_due' WHERE runId=?", [id]);
  expect((await scan([])).resumeRunIds).toEqual([id]);
  expect((await scan([], true, now + 4 * 3600000)).resumeRunIds).toEqual([]);
  expect(db.query("SELECT state FROM runs WHERE runId=?").get(id)).toEqual({ state: "stale" });
});

test("feed and market failures remain visible, then saved leads retry without alerting twice", async () => {
  await setup();
  bar("SPY", 301);
  const result = await scanEvents(root, true, now, async () => ({ events: [lead], errors: ["one source offline"] }));
  expect(result.alerts).toHaveLength(1);
  expect(result.resumeRunIds).toEqual([]);
  using db = new Database(path);
  const check = readEventWatch(db).checks[0];
  expect(check.errors).toHaveLength(2);
  expect(check.errors.join(" ")).toContain("原决议");
  bar("SPY", 300);
  const retry = await scan([]);
  expect(retry.errors).toEqual([]);
  expect(retry.alerts).toEqual([]);
  expect(retry.resumeRunIds).toHaveLength(1);
  expect(readEventWatch(db).checks[0].errors).toEqual([]);
});

test("expired subscriptions never fetch, stale stories do not trigger and closing during fetch prevents queueing", async () => {
  await setup("2026-07-05");
  expect((await scan()).checked).toEqual([]);
  const id = await setup(day, prior + 1);
  expect((await scan([{ ...lead, published: iso(now - 72 * 3600000 - 1) }])).alerts).toEqual([]);
  const result = await scanEvents(root, true, now, async () => {
    const ledger = new Ledger(path);
    using db = ledger.db;
    ledger.close(id);
    return { events: [lead], errors: [] };
  });
  expect(result).toMatchObject({ alerts: [], resumeRunIds: [], errors: [] });
});

function history() {
  const sessions = [prev];
  while (sessions.length < 21) sessions.unshift(prevTradingDay(sessions[0]));
  for (const [symbol, c] of [
    ["SPY", 300],
    ["XYZ", 100],
  ] as const)
    writeFileSync(join(root, "data", symbol + ".csv"), toCsv(sessions.map((date) => ({ date, o: c, h: c, l: c, c, adj: c, v: 1234 }))));
}

function subscribe(nextCheck = day, created = prior) {
  const ledger = new Ledger(path, () => now);
  register(
    ledger.db,
    {
      symbol: "XYZ",
      briefId: "b".repeat(64),
      created: iso(created),
      thesis: "需求回升",
      counter: "毛利率下降",
      next: "查指引",
      model: "test/model",
    },
    prev,
    false,
    now,
  );
  ledger.db.run("UPDATE research_watches SET nextCheck=?", [nextCheck]);
  return ledger;
}
const current = (s: Submission) => s.snapshot;
const reviewed = async () => ({ kind: "no_proposal", missing: "仍需跟进" }) as const;

test("scheduled thesis check queues once without a news item or decision and advances only on completion", async () => {
  const ledger = subscribe(prev);
  using db = ledger.db;
  history();
  const before = readFileSync(path);
  const preview = await scan([], false);
  expect(preview.alerts[0].detail).toContain("复核到期");
  expect(preview.resumeRunIds).toEqual([]);
  expect(readFileSync(path)).toEqual(before);
  const first = await scan([]);
  expect(first.errors).toEqual([]);
  expect(first.alerts).toEqual(preview.alerts);
  expect(readEventWatch(db).items).toEqual([]);
  const [id] = first.resumeRunIds;
  expect((await scan([])).alerts).toEqual([]);
  expect(db.query("SELECT nextCheck FROM research_watches").get()).toEqual({ nextCheck: prev });
  await expect(ledger.resume(id, async () => ({ kind: "decision", action: "defer", quantity: 0, reason: "x" }), current)).rejects.toThrow(
    "事件",
  );
  expect((await scan([])).resumeRunIds).toEqual([id]);
  expect(db.query("SELECT nextCheck FROM research_watches").get()).toEqual({ nextCheck: prev });
  const result = await ledger.resume(
    id,
    async (request) => {
      expect(request).toMatchObject({
        symbol: "XYZ",
        model: "test/model",
        rules: [],
        direction: null,
        review: { alert: true, intraday: false },
        snapshot: { day: prev, close: 100, benchmarkClose: 300 },
      });
      expect(JSON.parse(request.review!.context!)).toMatchObject({
        closed: prev,
        events: [],
        research: { thesis: "需求回升", counter: "毛利率下降", next: "查指引", due: true },
      });
      return reviewed();
    },
    current,
  );
  expect(result).toMatchObject({ workflow: "research-watch@1", baseDecisionId: null, state: "done" });
  expect(db.query("SELECT nextCheck FROM research_watches").get()).toEqual({ nextCheck: "2026-07-10" });
  expect(ledger.show(result.caseId)).toMatchObject({ decisions: [], watches: [], scores: [] });
  expect((await scan([])).resumeRunIds).toEqual([]);
  expect(() => ledger.refresh(id, result.snapshot)).toThrow("事件");
});

test("research-only material events retain primary evidence and retry missing local prices", async () => {
  const ledger = subscribe(day, now - 120000);
  using db = ledger.db;
  const evidence = "Item 5.02 · management update";
  const result = await scanEvents(root, true, now, async () => ({
    events: [
      { ...lead, evidence },
      { ...lead, key: "old", published: iso(now - 180000) },
    ],
    errors: [],
  }));
  expect(result.alerts).toHaveLength(1);
  expect(result.errors).toHaveLength(1);
  expect(result.resumeRunIds).toEqual([]);
  history();
  const retry = await scan([]);
  expect(retry.alerts).toEqual([]);
  const [id] = retry.resumeRunIds;
  expect(readEventWatch(db).items).toMatchObject([{ runId: id, evidence }]);
  const run = await ledger.resume(
    id,
    async (request) => {
      const detail = JSON.parse(request.review!.context!);
      expect(detail.guidance).toContain("禁止执行");
      expect(detail).toMatchObject({
        research: { due: false },
        events: [{ category: lead.category, evidence, url: lead.url, published: lead.published }],
      });
      return reviewed();
    },
    current,
  );
  expect(run.state).toBe("done");
});

test("a watched decision and research subscription share a single ET-day review and retain price watches", async () => {
  const caseId = await setup();
  const ledger = subscribe(prev);
  using db = ledger.db;
  const before = ledger.show(caseId);
  const first = await scan();
  expect(first.checked).toEqual(["XYZ"]);
  expect(first.resumeRunIds).toHaveLength(1);
  const [id] = first.resumeRunIds;
  const result = await ledger.resume(
    id,
    async (request) => {
      expect(JSON.parse(request.review!.context!)).toMatchObject({
        events: [{ title: lead.title }],
        research: { thesis: "需求回升", due: true },
      });
      return reviewed();
    },
    current,
  );
  expect(result).toMatchObject({ workflow: "event-watch@1", caseId, baseDecisionId: before.currentDecisionId, state: "done" });
  expect(ledger.show(caseId)).toMatchObject({ decisions: before.decisions, watches: before.watches });
  expect(db.query("SELECT nextCheck FROM research_watches").get()).toEqual({ nextCheck: "2026-07-10" });
  expect((await scan()).resumeRunIds).toEqual([]);
});

test("a changed thesis invalidates a queued review before model invocation", async () => {
  const ledger = subscribe(prev);
  using db = ledger.db;
  history();
  const [id] = (await scan([])).resumeRunIds;
  db.run("UPDATE research_watches SET thesis='new'");
  const run = await ledger.resume(
    id,
    async () => {
      throw Error("unexpected invocation");
    },
    current,
  );
  expect(run.state).toBe("stale");
  expect(() => ledger.refresh(id, run.snapshot)).toThrow("事件");
  expect(db.query("SELECT nextCheck FROM research_watches").get()).toEqual({ nextCheck: prev });
});

test("stopping a subscription during a review prevents commit and resumption", async () => {
  const ledger = subscribe(prev);
  using db = ledger.db;
  history();
  const [id] = (await scan([])).resumeRunIds;
  const run = await ledger.resume(
    id,
    async () => {
      db.run("UPDATE research_watches SET state='stopped'");
      return reviewed();
    },
    current,
  );
  expect(run.state).toBe("stale");
  expect(db.query("SELECT * FROM outbox").all()).toEqual([]);
  expect((await scan()).checked).toEqual([]);
});

test("pre-subscription events keep a decision-only review and leave the later thesis untouched", async () => {
  await setup();
  const ledger = subscribe(day, now - 5000);
  using db = ledger.db;
  const [id] = (await scan()).resumeRunIds;
  const run = await ledger.resume(
    id,
    async (request) => {
      expect(JSON.parse(request.review!.context!).research).toBeUndefined();
      return reviewed();
    },
    current,
  );
  expect(run.state).toBe("done");
  expect(db.query("SELECT nextCheck FROM research_watches").get()).toEqual({ nextCheck: day });
});

test("legacy queued event reviews and their evidence survive preview and schema migration", async () => {
  await setup();
  const [id] = (await scan()).resumeRunIds;
  using db = new Database(path);
  db.exec(`
    CREATE TABLE legacy_reviews AS SELECT symbol,day,decisionId,detail,runId FROM event_reviews;
    DROP TABLE event_reviews;
    ALTER TABLE legacy_reviews RENAME TO event_reviews;
    CREATE TABLE legacy_items AS SELECT symbol,key,decisionId,detected,published,category,title,source,url,runId FROM event_items;
    DROP TABLE event_items;
    ALTER TABLE legacy_items RENAME TO event_items;`);
  const before = readFileSync(path);
  expect(readEventWatch(db).items[0].runId).toBe(id);
  expect((await scan([], false)).errors).toEqual([]);
  expect(readFileSync(path)).toEqual(before);
  expect((await scan([])).resumeRunIds).toEqual([id]);
  const ledger = new Ledger(db, () => now);
  expect((await ledger.resume(id, reviewed, current)).state).toBe("done");
  expect(readEventWatch(db).items[0].runId).toBe(id);
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
});

test("a targeted scan does not fetch, enqueue, resume or expire another symbol's run", async () => {
  const ledger = subscribe(prev);
  using db = ledger.db;
  history();
  register(
    db,
    { symbol: "ABC", briefId: "a".repeat(64), created: iso(prior), thesis: "test", counter: "risk", next: "watch", model: "test/model" },
    prev,
    false,
    now,
  );
  const fetched: string[] = [];
  const check = (symbol: string, at = now) =>
    scanEvents(
      root,
      true,
      at,
      async (s) => {
        fetched.push(s);
        return { events: [], errors: [] };
      },
      symbol,
    );
  expect((await check("abc")).resumeRunIds).toEqual([]);
  const [id] = (await check("XYZ")).resumeRunIds;
  expect((await check("ABC", now + 5 * 3600000)).resumeRunIds).toEqual([]);
  expect(db.query("SELECT state FROM runs WHERE runId=?").get(id)).toEqual({ state: "queued" });
  expect(fetched).toEqual(["ABC", "XYZ", "ABC"]);
});

test("cancelled thesis checks cannot be resumed or refreshed, and expired subscriptions stop fetching", async () => {
  const ledger = subscribe(prev);
  using db = ledger.db;
  history();
  const [id] = (await scan([])).resumeRunIds;
  const cancelled = ledger.cancel(id);
  expect((await scan()).resumeRunIds).toEqual([]);
  expect((await ledger.resume(id, reviewed, current)).state).toBe("cancelled");
  expect(() => ledger.refresh(id, cancelled.snapshot)).toThrow("事件");
  expect(db.query("SELECT nextCheck FROM research_watches").get()).toEqual({ nextCheck: prev });
  expect((await scan([], true, Date.parse("2026-09-01T15:00:00Z"))).checked).toEqual([]);
});

test("stopping a subscription cancels its queued work before a later reactivation", async () => {
  const ledger = subscribe(prev);
  using db = ledger.db;
  history();
  const [id] = (await scan([])).resumeRunIds;
  manageWatches(db, root, ["stop", "XYZ"]);
  db.exec("UPDATE research_watches SET state='active'");
  expect(db.query("SELECT state FROM runs WHERE runId=?").get(id)).toEqual({ state: "cancelled" });
  expect((await scan([])).resumeRunIds).toEqual([]);
});

test("an independent thesis flows from scheduled scan to PM, board and speech without a decision", async () => {
  const { createAssess } = await import("./assess");
  const { writeBoard } = await import("../../scripts/atw-dashboard");
  const { readBoard } = await import("./queries");
  const { reviewSpeech } = await import("../lib/speech");
  const ledger = subscribe(prev);
  using db = ledger.db;
  history();
  const [id] = (await scan([])).resumeRunIds;
  const calls: string[] = [];
  const assess = createAssess(root, async (stage, prompt) => {
    calls.push(stage);
    expect(prompt).toContain("需求回升");
    if (stage === "draft")
      return {
        report: JSON.stringify({
          change: "暂无新订单数据",
          impact: "证据不足",
          evidence: "未披露新指引",
          counter: "毛利率下降",
          next: "跟踪订单与毛利率 <script>oops</script>",
        }),
      };
    return { report: "没有新指引" };
  });
  await ledger.resume(id, assess, current);
  expect(calls).toEqual(["planner", "fundamental", "draft"]);
  const board = readBoard(path);
  expect(board.researchWatches?.[0].nextCheck).toBe("2026-07-10");
  const run = board.cases[0].runs[0];
  expect(run.update?.change).toBe("暂无新订单数据");
  expect(reviewSpeech("XYZ", run).brief).toContain("暂无新订单数据");
  const page = readFileSync(writeBoard(root), "utf8");
  expect(page).toContain("研究假设已复核");
  expect(page).toContain("对原判断的影响 · 证据不足");
  expect(page).toContain("跟踪订单与毛利率 &lt;script&gt;");
  expect(page).not.toContain("<script>oops");
  expect(db.query("SELECT * FROM decisions").all()).toEqual([]);
});
