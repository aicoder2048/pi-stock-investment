import { expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { toCsv } from "../market-data";
import { createContext } from "./context";
import { hostBrief } from "./host";
import { readBoard } from "./queries";
import { runAtw } from "../../scripts/atw";
import { renderBoard } from "../../scripts/atw-dashboard";

const now = Date.parse("2026-03-30T23:00:00Z");
const project = join(import.meta.dir, "../..");
const guide = readFileSync(join(project, "skills/trader-mode/references/brief.md"), "utf8");
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "atw-host-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function example() {
  mkdirSync(join(root, "data"));
  for (const symbol of ["XYZ", "SPY"]) {
    const rows = Array.from({ length: 21 }, (_, i) => {
      const date = new Date(Date.UTC(2026, 2, 2 + i + 2 * Math.floor(i / 5))).toISOString().slice(0, 10);
      const c = symbol === "SPY" ? 100 : i === 10 ? 104 : 100;
      return { date, c, o: c, h: c, l: c, adj: c, v: 100 };
    });
    writeFileSync(join(root, "data", symbol + ".csv"), toCsv(rows));
  }
  const context = await createContext(root, { question: "XYZ 国会听证", local: true }, now);
  expect(context.steps.map((s) => s.topic)).toEqual(["market", "event"]);
  const draft = JSON.parse(guide.split("```json")[1].split("```")[0]);
  draft.contextId = context.contextId;
  return draft;
}

test("host can choose its own analysts and investigate multiple times without losing low-volatility event days", async () => {
  const draft = await example();
  expect(hostBrief(root, draft, now).synthesis).toBeDefined();
  draft.sources[0].title = "<img onerror='x'>";
  for (const round of [2, 3]) {
    draft.tasks.push({ ...draft.tasks[0], expert: round === 2 ? "macro" : "technical", via: "agent", round });
    draft.synthesis.trace.weights.push({ ref: 3 + round, use: "采纳", why: "补查" });
  }
  const brief = hostBrief(root, draft, now);
  expect(brief.manager?.tasks.map((t) => t.round)).toEqual([1, 2, 3]);
  expect(brief.manager?.status).toBe("limited");
  expect(brief.manager?.priceQuality).toContain("单一行情来源");
  expect(brief.manager?.sources?.[0].provider).toBe("本地日线");
  expect(brief.steps[0].moves?.map((m) => m.day)).toEqual(["2026-03-16", "2026-03-17"]);
  const page = renderBoard({ cases: [], research: [], briefs: [brief] }, new Date(now).toISOString());
  for (const s of [
    "AI 主导研究",
    "公开日",
    "发生于 2026-03-16",
    "相差 +4.00",
    "相差 -3.85",
    "开盘跳空 +4.00%",
    "结束原因",
    "补查 2 项",
    "https://example.org/transcript",
  ])
    expect(page).toContain(s);
  expect(page).not.toContain("<img onerror");
  expect(existsSync(join(root, ".atw-review/ledger.sqlite"))).toBeFalse();
});

test("cross-symbol, invalid source, fabricated role, missing PM coverage and trading fields fail closed", async () => {
  const d = await example();
  for (const change of [
    { symbol: "AAPL" },
    { action: "approve" },
    { contextId: "../malformed" },
    { steps: [] },
    ...[{ via: "fake" }, { expert: "risk" }, { round: 2 }, { refs: [2] }, { refs: [4] }].map((t) => ({ tasks: [{ ...d.tasks[0], ...t }] })),
    ...[
      { url: "javascript:alert(1)" },
      { url: "https://example.com@bad.com" },
      { occurred: "2026-02-30" },
      { published: "2026-04-03" },
    ].map((s) => ({ sources: [{ ...d.sources[0], ...s }] })),
  ])
    expect(() => hostBrief(root, { ...d, ...change }, now)).toThrow();
  const trace = d.synthesis.trace;
  trace.driver.refs = [1, 4];
  expect(() => hostBrief(root, d, now)).toThrow("价格归因遗漏");
  trace.driver.refs.push(3);
  trace.weights[0].ref = 2;
  expect(() => hostBrief(root, d, now)).toThrow("逐份");
  trace.weights[0].ref = 4;
  d.synthesis.answer.refs = [1];
  expect(() => hostBrief(root, d, now)).toThrow("直接相关");
});

test("snapshot conflicts and gaps cannot be silently dropped or turned into decisions", async () => {
  const d = await example();
  const c = await createContext(root, { question: "研究 XYZ 财报与听证" }, now, {
    refreshPrices: async () => {},
    gatherFundamentals: async () => ({ source: "test", gaps: ["缺少原文"], conflicts: ["同一期数字不同"] }),
    summarize: async () => {
      throw Error("unexpected Pi call");
    },
  });
  const b = hostBrief(root, { ...d, contextId: c.contextId, gaps: [], synthesis: null }, now);
  expect(b.manager?.status).toBe("conflict");
  expect(b.manager?.gaps).toContain("缺少原文");
  expect(b.manager?.conflicts).toEqual(["同一期数字不同"]);
  expect(hostBrief(root, { ...d, conflicts: ["来源矛盾"] }, now).synthesis).toBeUndefined();
});

test("CLI context and check make no brief, submission writes only a local brief, never calls Pi", async () => {
  const file = join(root, ".atw-review/ledger.sqlite");
  const d = {
    contextId: (await createContext(root, { question: "XYZ 作证", local: true })).contextId,
    symbol: "XYZ",
    sources: [],
    tasks: [],
    gaps: ["无原文"],
    conflicts: [],
    stop: "仅查本地",
    synthesis: null,
  };
  const path = join(root, "draft.json");
  writeFileSync(path, JSON.stringify(d));
  expect(await runAtw(["brief", path, "--check"], root)).toBe(0);
  expect(existsSync(file)).toBeFalse();
  const mode = process.env.COMMITTEE_VOICE;
  try {
    process.env.COMMITTEE_VOICE = "off";
    expect(await runAtw(["brief", path], root)).toBe(0);
  } finally {
    if (mode === undefined) delete process.env.COMMITTEE_VOICE;
    else process.env.COMMITTEE_VOICE = mode;
  }
  expect(readBoard(file).cases).toHaveLength(0);
  expect(readBoard(file).briefs).toHaveLength(1);
  expect(readFileSync(join(root, "reports/atw.html"), "utf8")).toContain("无原文");
});

test("event-only questions require event evidence even when the original parser only selected prices", async () => {
  const d = await example();
  for (const q of ["新闻", "为什么大跌", "股价归因", "闭门访谈", "interview", "笔录"]) {
    const ctx = await createContext(root, { question: "XYZ " + q, local: true }, now);
    expect(ctx.topics).toContain("event");
    const submission = { ...d, contextId: ctx.contextId };
    if (ctx.steps.length === 1) {
      submission.sources = [];
      submission.tasks = [{ ...d.tasks[0], refs: [1] }];
      const point = { text: "没有来源", refs: [1] };
      submission.synthesis = {
        answer: point,
        reason: point,
        challenge: point,
        next: point,
        trace: {
          driver: { ...point, refs: [1, 2] },
          hypotheses: d.synthesis.trace.hypotheses.map((h: { name: string }) => ({ ...h, refs: [1] })),
          weights: [{ ...d.synthesis.trace.weights[0], ref: 2 }],
        },
      };
      expect(() => hostBrief(root, submission, now)).toThrow("直接相关");
    } else expect(hostBrief(root, submission, now).synthesis).toBeDefined();
  }
});
