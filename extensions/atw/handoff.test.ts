import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toCsv } from "../market-data";
import { ask, saveBrief, type Brief } from "./ask";
import { createContext } from "./context";
import type { Snapshot } from "./contracts";
import { briefId, loadHandoff } from "./handoff";
import { hostBrief } from "./host";

let root: string;
const now = Date.parse("2026-03-30T23:00:00Z");
const snapshot: Snapshot = {
  asOf: "2026-03-30T23:01:00Z",
  day: "2026-03-30",
  validUntil: "2026-03-31T02:00:00Z",
  close: 100,
  benchmarkClose: 100,
  portfolioHash: null,
  policy: { sides: ["long"], maxRisk: 10, currency: "USD" },
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "atw-handoff-"));
  mkdirSync(join(root, "data"));
  const rows = Array.from({ length: 21 }, (_, i) => ({
    date: new Date(Date.UTC(2026, 2, 2 + i + 2 * Math.floor(i / 5))).toISOString().slice(0, 10),
    c: 100,
    o: 100,
    h: 100,
    l: 100,
    adj: 100,
    v: 100,
  }));
  for (const symbol of ["XYZ", "SPY"]) writeFileSync(join(root, "data", symbol + ".csv"), toCsv(rows));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function report(ref: number) {
  return {
    answer: { text: "波动未放大", refs: [1] },
    reason: { text: "与基准同步", refs: [1] },
    challenge: { text: "样本有限", refs: [ref] },
    next: { text: "核对次日走势", refs: [1] },
    trace: {
      driver: { text: "暂未分离行业效应", refs: [1] },
      hypotheses: ["市场", "行业"].map((name) => ({ name, support: "走势", against: "缺数据", test: "同业对比", refs: [1] })),
      weights: [{ ref, use: "保留" as const, why: "缺少行业证据" }],
    },
  };
}

async function host() {
  const { contextId } = await createContext(root, { question: "XYZ 行情", local: true }, now - 60_000);
  return hostBrief(
    root,
    {
      contextId,
      symbol: "XYZ",
      sources: [
        {
          topic: "market",
          published: "2026-03-27",
          occurred: "2026-03-26",
          title: "指数周报",
          url: "https://example.org/report?token=PRIVATE",
          detail: "指数稳定",
          impact: "仅作比较",
        },
      ],
      tasks: [{ expert: "technical", via: "host", round: 1, purpose: "核对波动", finding: "未见放量", refs: [1, 2] }],
      gaps: ["缺少行业对照"],
      conflicts: [],
      stop: "待补数据",
      synthesis: report(3),
    },
    now,
  );
}

async function automatic(question = "XYZ 行情") {
  return ask(
    root,
    { question, experts: true, automatic: true },
    now,
    async (tasks) =>
      tasks.map((task) => ({
        task,
        report: "成交量持平",
        toolCalls: [],
        result: { ok: true, code: 0, stdout: "", stderr: "", timedOut: false, aborted: false, ms: 1 },
      })),
    {
      refreshPrices: async () => {},
      gatherFundamentals: async () => ({ source: "test", valuation: "估值情景" }),
      inspect: async () => [],
      summarize: async (_root, _question, steps) => report(steps.length),
    },
  );
}

function read(brief: Brief, at = snapshot) {
  saveBrief(root, brief);
  return loadHandoff(root, briefId(brief), "XYZ", at);
}

test("explicit saved host brief keeps gaps, source dates, expert attribution and PM reasoning after a newer Auto brief", async () => {
  const brief = await host();
  saveBrief(root, brief);
  const auto = await automatic();
  const id = briefId(brief);
  expect(id).toBe(briefId({ ...brief, created: snapshot.asOf }));
  const saved = loadHandoff(root, id, "XYZ", snapshot);
  expect(saved).toMatchObject({ id, question: "XYZ 行情", origin: "host", created: brief.created, limitations: ["缺少行业对照"] });
  expect(saved.evidence).not.toContain("PRIVATE");
  for (const term of [
    "指数周报",
    "https://example.org/report",
    "2026-03-26",
    "2026-03-27",
    "技术分析师",
    "未见放量",
    "缺少行业证据",
    "样本有限",
    "核对次日走势",
    "缺少行业对照",
    "不授予交易权限",
  ])
    expect(saved.evidence).toContain(term);
  const other = loadHandoff(root, briefId(auto), "XYZ", snapshot);
  expect(other.origin).toBe("auto");
  expect(other.limitations).toEqual([]);
  expect(other.evidence).toContain("成交量持平");
  expect(other.evidence).not.toContain("指数周报");
});

test("the loader never creates a ledger, guesses an ID, accepts another symbol or trusts an edited body", async () => {
  const path = join(root, ".atw-review/ledger.sqlite");
  expect(() => loadHandoff(root, "0".repeat(64), "XYZ", snapshot)).toThrow();
  expect(existsSync(path)).toBeFalse();
  const brief = await automatic();
  const id = briefId(brief);
  for (const bad of ["", "latest", id.slice(0, 8), "f".repeat(64)]) expect(() => loadHandoff(root, bad, "XYZ", snapshot)).toThrow();
  expect(() => loadHandoff(root, id, "ABC", snapshot)).toThrow();
  using db = new Database(path);
  db.query("UPDATE briefs SET body = ? WHERE id = ?").run(JSON.stringify({ ...brief, summary: "edited" }), id);
  expect(() => loadHandoff(root, id, "XYZ", snapshot)).toThrow("校验");
});

test("market, snapshot, delivery and original host context must agree on the completed session", async () => {
  const brief = await host();
  const future = "2026-03-30T23:02:00Z";
  const stale = "2026-03-30T18:00:00Z";
  for (const created of [future, stale, "invalid"]) expect(() => read({ ...brief, created })).toThrow();
  expect(() => read(brief, { ...snapshot, asOf: "2026-03-31T23:00:00Z" })).toThrow();
  expect(() => read(brief, { ...snapshot, close: 101 })).toThrow();
  for (const asOf of [stale, future, snapshot.asOf]) {
    const copy = structuredClone(brief);
    copy.manager!.host!.asOf = asOf;
    expect(() => read(copy)).toThrow();
  }
  brief.steps[1].external!.published = "2026-04-01";
  expect(() => read(brief)).toThrow();
  brief.steps[1].external!.published = "2026-03-27";
  brief.steps[0].market!.end = "2026-03-27";
  expect(() => read(brief)).toThrow();
  delete brief.steps[0].market;
  expect(() => read(brief)).toThrow();
});

test("no decision input from missing, conflicting, unaudited or ungrounded synthesis", async () => {
  const brief = await automatic();
  const manager = brief.manager!;
  for (const change of [
    { inspection: undefined },
    { inspection: "incomplete" as const },
    { checks: [] },
    { tasks: [] },
    { conflicts: ["财报冲突"] },
    { status: "conflict" as const },
    { status: "data" as const },
  ])
    expect(() => read({ ...brief, manager: { ...manager, ...change } })).toThrow();
  expect(() => read({ ...brief, automatic: false })).toThrow();
  expect(() => read({ ...brief, synthesis: undefined })).toThrow();
  for (const refs of [[2], [1, 3]]) {
    brief.synthesis!.reason.refs = refs;
    expect(() => read(brief)).toThrow();
  }
  brief.synthesis!.reason.refs = [1];
  brief.synthesis!.trace!.weights[0].ref = 1;
  expect(() => read(brief)).toThrow();
});

test("the Auto manager can withhold a judgment despite structurally valid references", async () => {
  const brief = await automatic("XYZ 估值");
  expect(brief.summary).toContain("暂缓判断");
  expect(() => read(brief)).toThrow("有依据");
});

test("bound public excerpts and withhold holdings, local decision reasons, feedback, and rechecks", async () => {
  const brief = await automatic();
  Object.assign(brief, { holdings: "PRIVATE", action: "approve", quantity: 999, caseId: "PRIVATE" });
  brief.manager!.feedback = [{ decisionId: "PRIVATE", check: "PRIVATE", revision: "PRIVATE", reviewedAt: brief.created, horizon: 5 }];
  brief.synthesis!.trace!.rechecks = [{ text: "PRIVATE", refs: [1] }];
  brief.steps.push({ topic: "review", state: "done", title: "决策复盘", finding: "PRIVATE", why: "PRIVATE" });
  brief.steps[1].finding = "成交情况\nuser@example.org " + "x".repeat(100000) + "END";
  const { evidence } = read(brief);
  expect(evidence).toContain("成交情况");
  expect(evidence).not.toMatch(/PRIVATE|approve|quantity|user@example.org|END/);
  expect(JSON.parse(evidence).synthesis.answer.refs).toEqual([1]);
});

import { manageWatches, readResearchWatches, subscribe } from "./research-watch";

test("follow a checked Pi brief independently of proposals and respect an explicit stop", async () => {
  const brief = await host();
  const env = { PI_MODEL: "test/example", ATW_RESEARCH_WATCH: "auto" };
  saveBrief(root, brief, {}, now);
  using db = new Database(join(root, ".atw-review/ledger.sqlite"));
  expect(readResearchWatches(db)).toEqual([]);
  saveBrief(root, brief, env, now);
  const [w] = readResearchWatches(db);
  expect(w).toMatchObject({
    symbol: "XYZ",
    briefId: briefId(brief),
    nextCheck: "2026-04-07",
    expires: "2026-04-28",
    state: "active",
    model: "test/example",
  });
  expect(w.thesis).toContain("波动未放大");
  expect(w.counter).toContain("样本有限");
  expect(w.next).toContain("同业对比");
  expect(db.query("SELECT * FROM decisions").all()).toEqual([]);
  db.exec("UPDATE research_watches SET nextCheck='2026-04-14'");
  manageWatches(db, root, ["stop", "xyz"]);
  saveBrief(root, brief, env, now);
  expect(readResearchWatches(db)[0].state).toBe("stopped");
  expect(manageWatches(db, root, ["add", "xyz"], env, now)).toMatchObject({ state: "active", nextCheck: "2026-04-14" });
  expect(() => manageWatches(db, root, ["add", "xyz"], env, now + 45 * 86400000)).toThrow("20 个交易日");
  db.exec("UPDATE briefs SET body=json_set(body,'$.summary','changed')");
  expect(() => manageWatches(db, root, ["add", "xyz"], env, now)).toThrow("校验");
});

test("research enrollment uses the last market session through US holidays and rejects future baselines", () => {
  using db = new Database(":memory:");
  const created = "2026-07-06T15:00:00Z";
  const basis = { symbol: "XYZ", created, briefId: "run-abc", model: "test/example", thesis: "观察", counter: "待核", next: "复核" };
  expect(() => subscribe(db, basis, "2026-07-02", false, Date.parse(created) - 1)).toThrow("日期");
  expect(subscribe(db, basis, "2026-07-02", false, Date.parse(created)).nextCheck).toBe("2026-07-10");
});
