import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ask, type Brief } from "./ask";
import { toCsv } from "../market-data";
import { summarize } from "./research";
import { readBoard } from "./queries";
import { renderBoard } from "../../scripts/atw-dashboard";
import { checkEventInterval, moves, signals } from "./signals";

const now = Date.parse("2026-03-30T23:00:00Z");
const release = { date: "2026-03-17", title: "Board appoints CEO", url: "https://www.sec.gov/Archives/fixture.htm", detail: "公司公告" };
function reply(data: object) {
  return {
    ok: true,
    code: 0,
    ms: 1,
    aborted: false,
    timedOut: false,
    stderr: "",
    stdout: JSON.stringify({
      type: "agent_end",
      messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: JSON.stringify(data) }] }],
    }),
  };
}
const point = { text: "尚待核对", refs: [2] };
const trace = {
  driver: { text: "3 月 17 日 CEO 公告与股价异动重合，经营影响未知。", refs: [1, 4, 6, 10] },
  hypotheses: ["治理风险", "经营恶化"].map((name, i) => ({
    name,
    support: "有线索",
    against: "证据有限",
    test: "核对下季度披露",
    refs: [i ? 2 : 4],
  })),
  weights: [5, 6, 7, 8, 9, 10].map((ref) => ({ ref, use: "保留" as const, why: "需核对" })),
};
const conclusion = { answer: point, reason: point, challenge: point, next: point, trace };

test("count observed trading sessions between a release and a move without changing ambiguous claims", () => {
  const steps: Brief["steps"] = [
    {
      title: "价格",
      state: "done",
      market: { start: "2026-03-13", end: "2026-03-17", close: "80", stock: "-20%", benchmark: "0%", spread: "-20" },
      finding: "",
      why: "",
      sessions: ["2026-03-13", "2026-03-16", "2026-03-17"],
      moves: [{ day: "2026-03-13", stock: -0.2, spy: 0 }],
    },
    { title: "公告", state: "source", finding: "", why: "", disclosures: [release] },
  ];
  const claim = "异动日2026-03-13与公告03-17相差约4个交易日";
  expect(checkEventInterval(claim, steps)).toContain("相隔 2 个交易日");
  for (const other of [claim + "，另有03-16的报道", claim.replace("03-17", "03-16"), claim.replace("03-13", "03-12")])
    expect(checkEventInterval(other, steps)).toBe(other);
});

test("a volatile single stock triggers flows and sector comparison, with a dated PM trace and event-first follow-up", async () => {
  const root = mkdtempSync(join(tmpdir(), "pm-"));
  try {
    mkdirSync(join(root, "data"));
    for (const symbol of ["XYZ", "SPY"]) {
      const rows = Array.from({ length: 21 }, (_, i) => {
        const c = i < 11 ? 100 : symbol === "XYZ" ? 80 : 94;
        return {
          date: new Date(Date.UTC(2026, 2, 2 + i + 2 * Math.floor(i / 5))).toISOString().slice(0, 10),
          o: c,
          h: c,
          l: c,
          c,
          adj: c,
          v: 100,
        };
      });
      writeFileSync(join(root, "data", symbol + ".csv"), toCsv(rows));
    }
    const batches: string[][] = [];
    let prompt = "",
      plan = "",
      fetches = 0;
    const services = {
      refreshPrices: async () => {},
      gatherFundamentals: async () => ({ source: "行情服务", earnings: "盈利", valuation: "估值" }),
      disclosures: async () => {
        fetches++;
        return [release];
      },
      inspect: async () => [
        { kind: "gap" as const, expert: "fundamental" as const, text: "EPS 口径", refs: [2] },
        { kind: "gap" as const, expert: "news" as const, text: "公告是否先于异动", refs: [4, 6] },
      ],
      summarize: async (r: string, q: string, steps: Brief["steps"]) =>
        summarize(r, q, steps, async (_, args) => {
          prompt = args.at(-1)!;
          return reply(conclusion);
        }),
    };
    const question = "研究 XYZ 是否值得投资";
    const b = await ask(
      root,
      { question, automatic: true, experts: true },
      now,
      async (tasks) => {
        batches.push(tasks.map((t) => t.expert));
        plan = tasks[0].request;
        return tasks.map((task) => ({ task, toolCalls: [], report: "独立意见", result: reply({}) }));
      },
      services,
    );
    expect(batches).toEqual([["fundamental", "news", "sentiment", "macro", "technical"], ["news"]]);
    expect(plan).toContain("公告是否先于异动");
    expect(prompt).toContain("Portfolio Manager");
    expect(prompt).toContain("Board appoints CEO");
    expect(prompt).toContain("2026-03-17 -20.00%");
    expect(prompt).toContain("不能靠多数投票");
    expect(b.steps[0].moves?.[0].day).toBe("2026-03-17");
    expect(b.synthesis?.trace?.weights).toHaveLength(6);
    const board = readBoard(join(root, ".atw-review/ledger.sqlite"));
    expect(board.cases).toEqual([]);
    const html = renderBoard(board, b.created);
    expect(html).toContain("涨跌归因");
    expect(html).toContain("治理风险");
    expect(html).toContain("情绪 / 资金流分析师");
    expect(html).toContain('href="#source-0-10"');
    const noTeam = async () => {
      throw Error("model must not run");
    };
    const data = await ask(root, { question, automatic: true }, now, noTeam, services);
    expect(data.manager?.tasks).toHaveLength(0);
    expect(data.steps[3].disclosures).toEqual([release]);
    const local = await ask(root, { question }, now, noTeam, services);
    expect(local.manager).toBeUndefined();
    expect(fetches).toBe(2);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("reject a PM report that loses the event, omits an opinion, duplicates hypotheses or invents evidence", async () => {
  const step = { title: "来源", finding: "事实", why: "局限", state: "source" as const };
  const steps: Brief["steps"] = [
    step,
    step,
    step,
    { ...step, disclosures: [release] },
    ...trace.weights.map((w) => ({
      ...step,
      state: "opinion" as const,
      expert: w.ref === 6 ? ("news" as const) : ("fundamental" as const),
    })),
  ];
  for (const partial of [
    undefined,
    { ...trace, driver: { ...trace.driver, refs: [1, 4] } },
    { ...trace, driver: { ...trace.driver, refs: [6] } },
    { ...trace, weights: trace.weights.slice(1) },
    { ...trace, weights: [...trace.weights, trace.weights[0]] },
    { ...trace, hypotheses: [trace.hypotheses[0], trace.hypotheses[0]] },
    { ...trace, hypotheses: [trace.hypotheses[0], { ...trace.hypotheses[1], refs: [99] }] },
  ]) {
    await expect(summarize(".", "研究 XYZ", steps, async () => reply({ ...conclusion, trace: partial }))).rejects.toThrow();
  }
});

test("flow, macro and event questions also route without valid price history", () => {
  expect(signals("XYZ 的空头是否拥挤", []).sentiment).toBeTruthy();
  expect(signals("XYZ 是否受利率影响", []).macro).toBeTruthy();
  expect(signals("XYZ CEO 是否复任", []).event).toBeTruthy();
  expect(
    moves(
      [
        { date: "1", c: 100 },
        { date: "2", c: 93 },
      ],
      [{ c: 100 }, { c: 101 }],
    ),
  ).toHaveLength(1);
  expect(signals("研究 XYZ", []).stress).toBeFalsy();
});

test("an event question can use an issuer release without a price series, but prices cannot substitute for the release", async () => {
  const root = mkdtempSync(join(tmpdir(), "pm-"));
  try {
    for (const ref of [1, 2]) {
      const result = await ask(
        root,
        { question: "XYZ CEO 复任公告对公司有何影响", automatic: true, experts: true },
        now,
        async (tasks) => {
          return tasks.map((task) => ({ task, toolCalls: [], result: reply({}), report: "报道" }));
        },
        {
          refreshPrices: async () => {},
          gatherFundamentals: async () => ({ source: "fixture" }),
          disclosures: async () => [release],
          inspect: async () => [],
          summarize: async () => ({ ...conclusion, answer: { text: "公告属于一手披露", refs: [ref] } }),
        },
      );
      expect(result.manager?.tasks[0].role).toBe("新闻分析师");
      expect(result.summary.includes("暂缓判断")).toBe(ref === 1);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("adding a flow expert never crowds out explicit technical coverage", async () => {
  const root = mkdtempSync(join(tmpdir(), "pm-"));
  try {
    const b = await ask(
      root,
      { question: "分析 XYZ 短期技术面和资金流", automatic: true, experts: true },
      now,
      async (tasks) => tasks.map((task) => ({ task, toolCalls: [], result: reply({}), report: "报告" })),
      {
        refreshPrices: async () => {},
        gatherFundamentals: async () => ({ source: "fixture" }),
        inspect: async () => [],
        summarize: async () => conclusion,
      },
    );
    expect(b.manager?.tasks.map((t) => t.role)).toEqual(["情绪 / 资金流分析师", "技术分析师"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
