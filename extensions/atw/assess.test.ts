import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toCsv } from "../market-data";
import { submission as parseSubmission } from "./inputs";
import request from "../../trading/examples/assessment.json";
import type { AssessmentWorker } from "../atw-review";
import { Ledger } from "./ledger";
import { readBoard, attributionReport } from "./queries";
import { renderBoard } from "../../scripts/atw-dashboard";
import { createAssess } from "./assess";
import type { Submission } from "./contracts";

const submission: Submission = {
  requestId: "test",
  symbol: "XYZ",
  question: "是否继续？",
  model: "test/model",
  benchmark: "SPY",
  direction: "long",
  rules: [],
  snapshot: {
    asOf: "2026-01-02T22:00:00Z",
    validUntil: "2026-01-03T22:00:00Z",
    day: "2026-01-02",
    close: 100,
    benchmarkClose: 600,
    portfolioHash: "b".repeat(64),
    policy: { currency: "USD", maxRisk: 60, sides: ["long"] },
  },
};
const trade = { symbol: "XYZ", side: "long", entry: 100, stop: 95, quantity: 12 };
const draft = { ...trade, holdingDays: 5, riskBudget: 60, currency: "USD", rationale: "趋势" };
const snapshot = submission.snapshot;
const details = {
  portfolioHash: snapshot.portfolioHash,
  day: snapshot.day,
  close: 100,
  currency: "USD",
  maxQuantity: 8,
  worstLoss: 20,
  pricesHash: "a".repeat(64),
};

function events(change: Record<string, unknown>) {
  return ["rm_position_risk", "rm_portfolio_risk", "rm_stress_test"]
    .flatMap((toolName) => {
      const call = { toolName, toolCallId: toolName };
      const args = toolName === "rm_position_risk" ? { ...trade, holding_days: 5 } : { proposed: trade };
      const result = {
        content: [{ type: "text", text: "核算结果" }],
        details: toolName === "rm_portfolio_risk" ? { ...details, ...change } : details,
      };
      return [
        JSON.stringify({ type: "tool_execution_start", ...call, args }),
        JSON.stringify({ type: "tool_execution_end", ...call, isError: false, result }),
      ];
    })
    .join("\n");
}

function example(
  { change = {}, risk = "缩仓批准", red = "方案成立", input = submission, context = "前次决议", plan } = {} as {
    change?: Record<string, unknown>;
    risk?: string;
    red?: string;
    input?: Submission;
    context?: string;
    plan?: unknown;
  },
) {
  const calls: string[] = [];
  const prompts = new Map<string, string>();
  const worker: AssessmentWorker = async (stage, prompt) => {
    prompts.set(stage, prompt);
    calls.push(stage);
    if (context) expect(prompt).toContain(context);
    if (stage === "planner" && plan) return { report: JSON.stringify(plan) };
    const base = { symbol: "XYZ", reason: "依据" };
    if (stage === "draft") return { report: JSON.stringify(draft) };
    if (stage === "risk")
      return {
        stdout: events(change),
        report: JSON.stringify({
          ...base,
          verdict: risk,
          condition: risk === "有条件批准" ? "等待" : undefined,
          maxApprovedQuantity: risk === "否决" ? 0 : 8,
        }),
      };
    if (stage === "redteam") return { report: JSON.stringify({ ...base, verdict: red }) };
    if (stage === "decision") return { report: JSON.stringify({ ...base, action: "approve", quantity: 8, redTeamResponse: "回应" }) };
    return { report: stage + " 独立报告" };
  };
  return { calls, prompts, result: createAssess(".", worker)(input, (_key, work) => work(), context) };
}

test("ledger inputs reject a conflicting investment target but allow a comparison", () => {
  const now = Date.parse(request.snapshot.asOf);
  expect(() => parseSubmission({ ...request, question: "请评估 TSLA 是否值得投资" }, ".", now)).toThrow("主标的冲突");
  expect(parseSubmission({ ...request, question: "评估 XYZ，并用 TSLA 作对比" }, ".", now).symbol).toBe("XYZ");
});

test("formal assessments with malformed planning preserve the fallback core, add relevant Skills and share the evidence with the chair and red team", async () => {
  const core = ["technical", "fundamental", "news"];
  const stages = ["draft", "risk", "redteam", "decision"];
  for (const [question, extras] of [
    ["是否继续？", []],
    ["是否值得投资？", ["sentiment"]],
    ["核查资金流", ["sentiment"]],
    ["核对异常放量和股价异动", ["sentiment"]],
    ["核对 options positioning", ["sentiment"]],
    ["核对美联储利率", ["macro"]],
    ["请研究 XYZ 是否值得投资，核对资金情绪、行业与大盘，评估可行方案和风险。", ["sentiment", "macro"]],
  ] as const) {
    const { calls, prompts, result } = example({ input: { ...submission, question } });
    expect(await result).toMatchObject({ action: "approve" });
    expect(calls).toEqual(["planner", ...core, ...extras, ...stages]);
    for (const expert of [...core, ...extras]) {
      expect(prompts.get(expert)).toContain("规则派工");
      for (const stage of ["draft", "redteam", "decision"]) expect(prompts.get(stage)).toContain(expert + " 独立报告");
    }
    if (prompts.has("sentiment")) expect(prompts.get("sentiment")).toContain("sf_positioning");
  }
});

test("local stress uses the snapshot cutoff and the ledger keeps its roster across failed workers", async () => {
  const root = mkdtempSync(join(tmpdir(), "atw-roles-"));
  const ledger = new Ledger(join(root, "ledger.sqlite"), () => Date.parse(snapshot.asOf));
  const calls: string[] = [];
  const core = ["technical", "fundamental", "news"];
  try {
    mkdirSync(join(root, "data"));
    const dates = Array.from({ length: 31 }, (_, i) => new Date(Date.parse(snapshot.day) + (i - 30) * 86400000))
      .filter((d) => d.getUTCDay() !== 0 && d.getUTCDay() !== 6)
      .map((d) => d.toISOString().slice(0, 10));
    dates.push("2026-01-05");
    const write = (symbol: string, last: number, prior: number) => {
      const rows = dates.map((date) => {
        const c = date < snapshot.day ? prior : date === snapshot.day ? last : last * 1.3;
        return { date, o: c, h: c, l: c, c, adj: c, v: 100 };
      });
      writeFileSync(join(root, "data", symbol + ".csv"), toCsv(rows));
    };
    const input = { ...submission, snapshot: { ...snapshot, portfolioHash: null } };
    let fail = false;
    const assess = createAssess(root, async (stage) => {
      calls.push(stage);
      if (fail) throw new Error("worker offline");
      return { report: "独立报告" };
    });
    write("XYZ", 100, 100);
    write("SPY", 600, 600);
    await assess(input, (_, work) => work(), "");
    expect(calls.splice(0)).toEqual(["planner", ...core]);
    await assess({ ...input, symbol: "QQQ" }, (_, work) => work(), "");
    expect(calls.splice(0)).toEqual(["planner", ...core, "macro"]);
    write("XYZ", 100, 90);
    write("SPY", 600, 560);
    const { runId } = ledger.submit(input);
    const run = () => ledger.resume(runId, assess, (s) => s.snapshot);
    fail = true;
    await expect(run()).rejects.toThrow("worker offline");
    write("XYZ", 100, 100);
    write("SPY", 600, 600);
    fail = false;
    expect((await run()).result?.kind).toBe("no_proposal");
    expect(calls).toEqual(["planner", "technical", ...core, "sentiment", "macro"]);
  } finally {
    ledger.db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("only matching, sufficient structured risk receipts permit an approval", async () => {
  expect(await example().result).toMatchObject({ action: "approve", quantity: 8 });
  for (const change of [
    { maxQuantity: 7 },
    { day: "2026-01-01" },
    { portfolioHash: "old" },
    { currency: "EUR" },
    { close: 99 },
    { pricesHash: "c".repeat(64) },
  ]) {
    expect(await example({ change }).result).toMatchObject({ action: "defer", quantity: 0 });
  }
});

test("conditions and unresolved objections defer, a veto never goes to the chair", async () => {
  for (const options of [{ risk: "有条件批准" }, { red: "应该放弃" }, { red: "需要修改" }]) {
    expect(await example(options).result).toMatchObject({ action: "defer", quantity: 0 });
  }
  const veto = example({ risk: "否决" });
  expect(await veto.result).toMatchObject({ action: "reject", quantity: 0 });
  expect(veto.calls.at(-1)).toBe("redteam");
});

test("unknown holdings and out-of-policy drafts stop before review", async () => {
  for (const override of [{ portfolioHash: null }, { policy: { ...snapshot.policy, maxRisk: 50 } }]) {
    const attempt = example({ input: { ...submission, snapshot: { ...snapshot, ...override } } });
    expect(await attempt.result).toMatchObject({ kind: "no_proposal" });
    expect(attempt.calls).not.toContain("risk");
  }
});

test("the chair can supply a daily component but cannot change a locked plan", async () => {
  const root = mkdtempSync(join(tmpdir(), "component-"));
  try {
    mkdirSync(join(root, "data"));
    const rows = Array.from({ length: 100 }, (_, i) => {
      const d = new Date(Date.parse(snapshot.day) - (99 - i) * 86400000);
      return d.toISOString().slice(0, 10) + ",100,101,99,100,100,10";
    });
    writeFileSync(join(root, "data", "XYZ.csv"), ["date,open,high,low,close,adj_close,volume", ...rows].join("\n"));
    const plan = {
      symbol: "XYZ",
      interval: "1d",
      strategy: "ema_cross",
      fast: 5,
      slow: 10,
      bars: 100,
      side: "long",
      cost_pct: 0.05,
      max_hold: 5,
      stop_atr: 1,
      target_r: 2,
    } as const;
    const steps: string[] = [];
    const assess = createAssess(root, async (stage, prompt) => {
      if (stage === "draft") return { report: JSON.stringify({ ...draft, backtest: plan }) };
      if (stage === "decision") {
        expect(prompt).toContain("仅验证技术组件");
        return { report: JSON.stringify({ symbol: "XYZ", action: "approve", quantity: 6, reason: "测试", redTeamResponse: "回应" }) };
      }
      if (stage === "risk")
        return {
          stdout: events({}),
          report: JSON.stringify({ symbol: "XYZ", verdict: "缩仓批准", reason: "测试", maxApprovedQuantity: 8 }),
        };
      if (stage === "redteam") return { report: JSON.stringify({ symbol: "XYZ", verdict: "方案成立", reason: "测试" }) };
      return { report: "基础研究" };
    });
    const run = (input: Submission) =>
      assess(
        input,
        (key, work) => {
          steps.push(key);
          return work();
        },
        "",
      );
    expect(await run(submission)).toMatchObject({ action: "approve", quantity: 6, backtest: { plan, verdict: "样本不足" } });
    expect(steps).toEqual(["roster", "technical", "fundamental", "news", "draft", "backtest", "risk", "redteam", "decision"]);
    await expect(run({ ...submission, backtest: { ...plan, fast: 7 } })).rejects.toThrow("冲突");
    let now = Date.parse(snapshot.asOf);
    const file = join(root, "ledger.sqlite");
    const ledger = new Ledger(file, () => now);
    try {
      const ids = ledger.submit(submission);
      const result = await ledger.resume(ids.runId, assess, (s) => s.snapshot);
      now = Date.parse("2026-01-09T22:00:00Z");
      ledger.score({
        revision: "r1",
        sessions: ["2026-01-02", "2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08", "2026-01-09"],
        closes: { XYZ: { "2026-01-09": 110 }, SPY: { "2026-01-09": 612 } },
      });
      const board = readBoard(file);
      const report = attributionReport(board);
      const scored = report.rows.find((s) => s.horizon === 5)!;
      expect(scored.decisionId).toBe(result.decisionId!);
      expect(scored.backtest?.plan).toEqual(plan);
      expect(scored.attribution?.scenario?.total).toBeCloseTo(0.05);
      const html = renderBoard(board, new Date(now).toISOString());
      expect(html).toContain("技术组件回测 · ema_cross");
      expect(html).toContain("风控缩仓");
      expect(html).toContain("+5.00%");
      expect(html).not.toContain(snapshot.portfolioHash!);
    } finally {
      ledger.db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unlocked drafts cannot receive approval against the opposite scoring direction", async () => {
  const input: Submission = {
    ...submission,
    direction: "short",
    snapshot: { ...snapshot, policy: { ...snapshot.policy, sides: ["long", "short"] } },
  };
  const conflict = example({ input });
  expect(await conflict.result).toMatchObject({ kind: "no_proposal" });
  expect(conflict.calls).not.toContain("risk");
  expect(await example({ input: { ...input, direction: null } }).result).toMatchObject({ action: "approve" });
});

test("only a first review of the same current question reuses limited research, with both reviewers and the deferral intact", async () => {
  const handoff = {
    id: "a".repeat(64),
    question: submission.question,
    origin: "host" as const,
    created: "2026-01-02T21:50:00Z",
    evidence: "原简报经核对的行情记录",
    limitations: ["未取得本季现金流量表"],
  };
  const input = { ...submission, handoff };
  const first = example({ input, context: "", plan: { reason: "原始报表尚未发布，无法补查。", jobs: [] } });
  expect(await first.result).toMatchObject({ action: "defer", quantity: 0 });
  expect(first.calls).toEqual(["planner", "draft", "risk", "redteam", "decision"]);
  expect(first.prompts.get("draft")).toContain(handoff.evidence);
  expect(first.prompts.get("draft")).toContain("原始报表尚未发布");
  for (const patch of [
    { context: "前次决议" },
    { input: { ...input, question: "另一问题" } },
    { input: { ...input, handoff: { ...handoff, created: "2025-12-31T22:00:00Z" } } },
    { input: { ...input, review: { intraday: true } } },
  ]) {
    const review = example({ input, context: "", plan: { reason: "不再复查。", jobs: [] }, ...patch });
    await review.result;
    expect(review.calls.slice(1, 4)).toEqual(["technical", "fundamental", "news"]);
  }
});

test("a research-only handoff sends the targeted gap to the reviewer and the prior evidence to the PM", async () => {
  const calls: string[] = [];
  const limitations = ["现金流缺少同期数据", "实际出席国会听证的记录待确认"];
  const evidence = "此前的独立研究摘要";
  const assess = createAssess(".", async (stage, prompt) => {
    calls.push(stage);
    if (stage === "planner") {
      return {
        report: JSON.stringify({
          reason: "只有听证时间能用新披露核实，现金流仍待披露。",
          jobs: [{ expert: "news", gap: 2, purpose: "核对听证出席名单与公开时间" }],
        }),
      };
    }
    if (stage === "news") {
      expect(prompt).toContain(limitations[1]);
      expect(prompt).not.toContain(limitations[0]);
      expect(prompt).not.toContain(evidence);
      return { report: "未取得出席名单" };
    }
    expect(prompt).toContain(evidence);
    expect(prompt).toContain("未取得出席名单");
    return { report: "仍缺少出席证据" };
  });
  const result = await assess(
    {
      ...submission,
      snapshot: { ...snapshot, portfolioHash: null },
      review: { intraday: false },
      handoff: { id: "a".repeat(64), created: snapshot.asOf, origin: "host", question: submission.question, evidence, limitations },
    },
    (_key, work) => work(),
    "",
  );
  expect(result.kind).toBe("no_proposal");
  expect(calls).toEqual(["planner", "news", "draft"]);
});
