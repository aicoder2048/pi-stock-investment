import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toCsv } from "../market-data";
import { readEventWatch, scanEvents } from "./event-watch";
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
