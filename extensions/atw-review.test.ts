import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAtwDraft, parseAtwReview, parseAtwReviewArgs } from "./atw-review";

const draft = {
  symbol: "TEST", side: "long" as const, currency: "USD", entry: 100, stop: 95,
  quantity: 10, riskBudget: 50, holdingDays: 5, rationale: "固定输入下的研究依据和假设",
};
const review = fileURLToPath(new URL("../scripts/atw.ts", import.meta.url));
const justfile = fileURLToPath(new URL("../justfile", import.meta.url));
const start = ["--atw", "TEST", "-q", "固定方案", "--context", "固定背景"];
const researchCalls = ["technical-analysis", "fundamental-analysis", "news-analysis"];
const prepCalls = [...researchCalls, "pi-run"];
const researchStages = ["fundamental", "input", "news", "technical"];
const noProposalReason = "缺少验证进场条件所需的研究依据";
const completion = `Assessment complete — no proposal.\n理由：${noProposalReason}`;
const reviewCalls = ["risk-management", "red-team"];
const allCalls = [...prepCalls, ...reviewCalls];
const draftStages = ["draft", "fundamental", "input", "news", "technical"];
const reviewStages = [...draftStages, "redteam", "risk"].sort();
const allStages = ["decision", ...reviewStages];
const veto = { symbol: "TEST", verdict: "否决", reason: "压力测试超过限额", maxApprovedQuantity: 0 };
const approval = { symbol: "TEST", verdict: "批准", reason: "三项风险评估通过", maxApprovedQuantity: draft.quantity };
const reduced = { ...approval, verdict: "缩仓批准", maxApprovedQuantity: 4 };
const conditional = { ...reduced, verdict: "有条件批准", condition: "先等事件落地" };
const proposedDecision = { symbol: "TEST", action: "approve", quantity: 4, reason: "在风控额度内评估原草案", redTeamResponse: "保留异议；用已审查的缩仓额度限制暴露" };
const riskTools = ["rm_position_risk", "rm_portfolio_risk", "rm_stress_test"];
const objection = { symbol: "TEST", verdict: "需要修改", reason: "技术报告没有支持草案中的假设" };
const UUID = "00000000-0000-0000-0000-000000000000";

function fixture(symbol = draft.symbol) {
  const root = mkdtempSync(join(tmpdir(), "atw-review-test-"));
  const worker = join(root, "worker");
  const log = join(root, "calls.jsonl");
  const ready = join(root, "worker-ready");
  const release = join(root, "release-worker");
  const agentDir = join(root, "pi-agent");
  mkdirSync(agentDir);
  mkdirSync(join(root, "scripts"));
  symlinkSync(review, join(root, "scripts", "atw.ts"));
  const seed = join(root, "seed.ts");
  writeFileSync(seed, `import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { parseAtwReviewArgs, pinInput, resumeLegacyReview } from "${import.meta.dir}/atw-review";
import { reviewJobs } from "${import.meta.dir}/atw/roster";
import { lastClosedDate } from "${import.meta.dir}/market-data";
const root = process.cwd();
const {input} = parseAtwReviewArgs(process.argv.slice(3));
const pinned=pinInput(input, root, process.env);
const roster=reviewJobs(root, input.symbol, [input.question,input.context].join(" "), lastClosedDate("yahoo","America/New_York", Date.now()));
const id=crypto.randomUUID();
const dir=".atw-review/"+id;
mkdirSync(dir, {recursive:true});
const db=new Database(dir+"/state.sqlite");
db.exec("CREATE TABLE artifacts(stage TEXT PRIMARY KEY NOT NULL,payload TEXT NOT NULL)");
db.run("INSERT INTO artifacts VALUES('input',?)",[JSON.stringify({...pinned,roster})]);
db.close();
process.exitCode=await resumeLegacyReview(id,root);`);
  writeFileSync(worker, `#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, readdirSync, writeFileSync } from "node:fs";
const [recipe, ...flags] = process.argv.slice(2);
const phase = recipe === "pi-run" && flags.at(-1)?.startsWith("你是投委会主席，本阶段只作决议") ? "decision" : recipe;
const riskMode = recipe === "risk-management" ? process.env.RISK_APPROVAL : undefined;
const review = recipe === "risk-management" ? (riskMode === "reduced" ? ${JSON.stringify(reduced)}
  : riskMode === "conditional" ? ${JSON.stringify(conditional)} : riskMode ? ${JSON.stringify(approval)} : ${JSON.stringify(veto)})
  : recipe === "red-team" ? ${JSON.stringify(objection)} : undefined;
if (review) review.symbol = ${JSON.stringify(symbol)};
let savedDraft;
let savedStages;
if (review || phase === "decision") {
  const [id] = readdirSync(".atw-review");
  using db = new Database(".atw-review/" + id + "/state.sqlite", { readonly: true });
  savedDraft = db.query("SELECT payload FROM artifacts WHERE stage = 'draft'").get()?.payload;
  savedStages = db.query("SELECT stage FROM artifacts ORDER BY stage").all().map(({ stage }) => stage);
}
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ recipe, phase, flags, model: process.env.PI_MODEL, savedDraft, savedStages }) + "\\n");
if (process.env.HOLD_WORKER === phase) {
  writeFileSync(${JSON.stringify(ready)}, "ready");
  for (let tries = 0; tries < 500 && !existsSync(${JSON.stringify(release)}); tries++) await Bun.sleep(10);
}
if (process.env.FAIL_WORKER === phase) process.exit(1);
const draft = ${JSON.stringify({ ...draft, symbol })};
if (process.env.BAD_DRAFT === "1") draft.symbol = "WRONG";
if (riskMode) {
  const tools = ${JSON.stringify(riskTools)};
  for (const toolName of tools) {
    const { symbol, side, entry, stop, quantity, holdingDays } = draft;
    const last = toolName === "rm_stress_test";
    const trade = { symbol, side, entry, stop, quantity: last && riskMode === "wrong-draft" ? quantity + 1 : quantity };
    const args = toolName === "rm_position_risk" ? { ...trade, holding_days: holdingDays } : { proposed: trade };
    const toolCallId = toolName + "-call";
    console.log(JSON.stringify({ type: "tool_execution_start", toolName, toolCallId, args }));
    if (last && riskMode === "start-only") continue;
    const isError = last && riskMode === "tool-error";
    const text = isError ? "fixture tool error" : last && riskMode === "empty-result" ? " " : "fixture result: " + toolName;
    console.log(JSON.stringify({ type: "tool_execution_end", toolName, toolCallId, isError, result: { content: [{ type: "text", text }] } }));
  }
}
let text = recipe === "pi-run" ? JSON.stringify(draft) : recipe + " fixture report";
if (phase === "pi-run" && process.env.DRAFT_OUTPUT !== undefined) text = process.env.DRAFT_OUTPUT;
if (phase === "pi-run" && process.env.DRAFT_TIMEOUT === "1") await Bun.sleep(3000);
if (phase === "decision") {
  const decision = ${JSON.stringify({ ...proposedDecision, symbol })};
  if (process.env.DECISION_OUTPUT === "oversized") decision.quantity = 5;
  if (process.env.DECISION_OUTPUT === "new-stop") decision.stop = 99;
  if (process.env.DECISION_OUTPUT === "other-symbol") decision.symbol = "OTHER";
  if (process.env.DECISION_OUTPUT === "no-reply") decision.redTeamResponse = " ";
  text = JSON.stringify(decision);
}
if (review) text += "\\n\\n\`\`\`json\\n" + JSON.stringify(review) + "\\n\`\`\`";
const failure = process.env.BREAK_REVIEWER === recipe ? process.env.REVIEW_FAILURE : undefined;
if (failure === "timeout") await Bun.sleep(3000);
if (failure === "blank") text = "   ";
if (failure === "malformed") text = "审查报告没有机器可读结论";
const stopReason = failure === "model-error" ? "error" : "stop";
console.log(JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", stopReason, content: [{ type: "text", text }] }] }));
if (failure === "exit") process.exit(1);
`, { mode: 0o700 });
  const env = {
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`, COMMITTEE_JUST: worker,
    COMMITTEE_VOICE: "off", COMMITTEE_NOTIFY: "off", COMMITTEE_TIMEOUT_S: "10", REVIEW_TIMEOUT_S: "10",
    PI_CODING_AGENT_DIR: agentDir,
  };
  return {
    root, env, ready, release, seed,
    setPiSettings(settings: Record<string, unknown>) {
      writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings));
    },
    savedModel(id: string): string | undefined {
      const db = new Database(join(root, ".atw-review", id, "state.sqlite"), { readonly: true });
      try {
        const row = db.query<{ payload: string }, []>("SELECT payload FROM artifacts WHERE stage = 'input'").get();
        return row ? (JSON.parse(row.payload) as { model?: string }).model : undefined;
      } finally { db.close(); }
    },
    run(args: string[], overrides: Record<string, string> = {}) {
      const [bin, ...cmd] = args[1]==="--resume" ? ["just","--no-dotenv","--justfile",justfile,"--working-directory",root,"atw","resume",...args.slice(2)] : [process.execPath, "--no-env-file", seed,...args];
      const r = spawnSync(bin, cmd, {
        cwd: root, env: { ...env, ...overrides }, encoding: "utf8", timeout: 5_000,
      });
      if (r.error) throw r.error;
      return { code: r.status, out: r.stdout, err: r.stderr };
    },
    calls(): { recipe: string; phase: string; flags: string[]; model: string; savedDraft?: string; savedStages?: string[] }[] {
      if (!existsSync(log)) return [];
      return readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    },
    artifacts(id: string): Record<string, string> {
      const db = new Database(join(root, ".atw-review", id, "state.sqlite"), { readonly: true });
      try {
        return Object.fromEntries(db.query<{ stage: string; payload: string }, []>("SELECT stage, payload FROM artifacts ORDER BY stage").all().map(({ stage, payload }) => [stage, payload]));
      } finally { db.close(); }
    },
    stages(id: string): string[] { return Object.keys(this.artifacts(id)); },
    replaceRisk(id: string, value: Record<string, unknown>) {
      const db = new Database(join(root, ".atw-review", id, "state.sqlite"));
      try { db.query("UPDATE artifacts SET payload = ? WHERE stage = 'risk'").run(JSON.stringify(value)); }
      finally { db.close(); }
    },
    blockSave(id: string, stage: "decision" | "no-proposal", blocked: boolean) {
      using db = new Database(join(root, ".atw-review", id, "state.sqlite"));
      db.exec(blocked
        ? `CREATE TRIGGER block_save BEFORE INSERT ON artifacts WHEN NEW.stage = '${stage}' BEGIN SELECT RAISE(ABORT, 'fixture commit failed'); END`
        : "DROP TRIGGER block_save");
    },
    close() { rmSync(root, { recursive: true, force: true }); },
  };
}

function runId(output: string): string {
  const id = output.match(/^ATW 运行：([a-f0-9-]+)$/m)?.[1];
  if (!id) throw new Error(`ATW 没有显示运行标识：${output}`);
  expect(output).toContain(`just atw resume ${id}`);
  return id;
}

const resume = (id: string) => ["--atw", "--resume", id];

const callsOf = (f: ReturnType<typeof fixture>) => f.calls().map(({ phase }) => phase);

test("ATW accepts one stock and one question, or exact resume syntax", () => {
  expect(parseAtwReviewArgs(["brk-b", "--question", "方案"], { REVIEW_MODEL: "openai" })).toEqual({
    input: { symbol: "BRK-B", question: "方案", context: undefined, model: undefined, alias: "openai" },
  });
  expect(parseAtwReviewArgs(["0700.hk", "-q", "方案"], { PI_MODEL: "fixture/model" })).toMatchObject({ input: { symbol: "0700.HK", model: "fixture/model" } });
  expect(parseAtwReviewArgs(["--resume", UUID], { REVIEW_MODEL: "ignored" })).toEqual({ resume: UUID });
  for (const invalid of [[], ["TEST"], ["TEST", "-q", " "], ["TEST,AAPL", "-q", "方案"], ["TEST", "-q", "方案", "--intraday"],
    ["TEST", "-q", "方案", "-q", "另一个方案"], ["../TEST", "-q", "方案"], ["--resume", "../file"], ["--resume", UUID, "TEST"]]) {
    expect(() => parseAtwReviewArgs(invalid, {})).toThrow();
  }
});

const conflictingQuestion = "TSLA 现在有没有值得评估的做多方案？";
const comparisonQuestion = "评估 NVDA，并用 TSLA 作对比";

test("ATW distinguishes explicit trade targets from comparison and background mentions", () => {
  for (const [question, other] of [
    [conflictingQuestion, "TSLA"],
    ["请评估 TSLA 是否值得投资", "TSLA"],
    ["请研究 TSLA 是否值得投资，核对资金情绪", "TSLA"],
    ["请评估 tsla 的做多方案", "TSLA"],
    ["买入 TSLA 吗？", "TSLA"],
    ["请评估 0700.HK 的做空计划", "0700.HK"],
    ["BRK-B 目前是否适合做多？", "BRK-B"],
    ["评估 NVDA；评估 TSLA", "TSLA"],
  ]) {
    expect(() => parseAtwReviewArgs(["NVDA", "-q", question], {})).toThrow(`命令指定 NVDA，问题要求评估 ${other}`);
  }
  for (const question of [
    comparisonQuestion,
    "用 TSLA 作对比，评估 NVDA",
    "评估 TSLA，作为 NVDA 的对比基准",
    "评估 TSLA 对 NVDA 的影响",
    "评估 TSLA 的财报对 NVDA 的影响",
    "NVDA 做多方案，TSLA 仅作背景",
    "不要买入 TSLA；评估 NVDA",
  ]) {
    expect(parseAtwReviewArgs(["NVDA", "-q", question], {})).toMatchObject({ input: { symbol: "NVDA", question } });
  }
});

test("legacy ATW checkpoint rejects an explicit conflict before a run is created or a worker is called", () => {
  const f = fixture();
  try {
    const rejected = f.run(["--atw", "NVDA", "-q", conflictingQuestion]);
    expect(rejected.code).not.toBe(0);
    expect(rejected.err).toContain("命令指定 NVDA，问题要求评估 TSLA");
    expect(rejected.err).toContain("请统一命令和问题的主标的");
    expect(callsOf(f)).toEqual([]);
    expect(existsSync(join(f.root, ".atw-review"))).toBe(false);
  } finally { f.close(); }
});

test("legacy ATW checkpoint keeps NVDA as the only target when TSLA is a comparison, including on resume", () => {
  const f = fixture("NVDA");
  try {
    const first = f.run(["--atw", "NVDA", "-q", comparisonQuestion, "--context", "关注 TSLA 财报"], {
      PI_MODEL: "fixture/model", FAIL_WORKER: "red-team", RISK_APPROVAL: "success",
    });
    expect(first.code).not.toBe(0);
    expect(first.err).toContain("缺少反方审查员");
    const id = runId(first.out);
    const before = f.artifacts(id);
    expect(JSON.parse(before.input)).toMatchObject({ symbol: "NVDA", question: comparisonQuestion });
    expect(JSON.parse(before.draft).symbol).toBe("NVDA");
    expect(JSON.parse(before.risk).symbol).toBe("NVDA");
    expect(callsOf(f)).toEqual(allCalls);
    const resumed = f.run(resume(id));
    expect(resumed.code).toBe(0);
    expect(resumed.out).toContain("ATW 决议（仅供评估）：NVDA 采纳原方案");
    expect(callsOf(f)).toEqual([...allCalls, "red-team", "decision"]);
    for (const { flags } of f.calls()) {
      const request = flags.at(-1)!;
      expect(request.match(/^唯一主标的：.*$/m)?.[0]).toBe("唯一主标的：NVDA（由命令指定）");
      expect(request).toContain("其他股票只能用于对比或提供背景");
      expect(request).toContain(comparisonQuestion);
    }
    const complete = f.artifacts(id);
    expect(complete).toMatchObject(before);
    expect(JSON.parse(complete.redteam).symbol).toBe("NVDA");
    expect(JSON.parse(complete.decision).draft.symbol).toBe("NVDA");
  } finally { f.close(); }
});

test("per-run ATW includes background-driven specialists and forwards their reports after resume", () => {
  const f = fixture();
  try {
    const first = f.run(["--atw", "TEST", "-q", "核对方案", "--context", "核对期权和行业风险"], {
      PI_MODEL: "fixture/model", FAIL_WORKER: "macro-strategy",
    });
    const id = runId(first.out);
    expect(first.code).not.toBe(0);
    const jobs = [...researchCalls, "sentiment-analysis", "macro-strategy"];
    expect(callsOf(f)).toEqual(jobs);
    const retry = f.run(resume(id), { RISK_APPROVAL: "success" });
    expect(retry.code).toBe(0);
    expect(callsOf(f)).toEqual([...jobs, "macro-strategy", "pi-run", ...reviewCalls, "decision"]);
    for (const { phase, flags } of f.calls()) {
      if (["pi-run", "red-team", "decision"].includes(phase))
        for (const job of jobs) expect(flags.at(-1)).toContain(job + " fixture report");
    }
  } finally { f.close(); }
});

test("ATW rejects mismatched, incomplete and out-of-budget drafts", () => {
  expect(parseAtwDraft(`\`\`\`json\n${JSON.stringify(draft)}\n\`\`\``, "TEST")).toEqual(draft);
  for (const invalid of [{ ...draft, symbol: "WRONG" }, { ...draft, stop: 105 }, { ...draft, quantity: 11 }, { ...draft, holdingDays: 0 }, { ...draft, rationale: " " }]) {
    expect(() => parseAtwDraft(JSON.stringify(invalid), "TEST")).toThrow();
  }
});

test("ATW accepts the standalone no-proposal envelope, including fenced JSON", () => {
  const response = JSON.stringify({ missing: `  ${noProposalReason}  ` });
  expect(parseAtwDraft(`\`\`\`json\n${response}\n\`\`\``, "TEST")).toEqual({ missing: noProposalReason });
  expect(() => parseAtwDraft(JSON.stringify({ missing: "\x00" }), "TEST")).toThrow("非空理由");
});

test("legacy ATW checkpoint saves a no-proposal outcome and replays it without any workers", () => {
  const f = fixture();
  try {
    const first = f.run(start, { PI_MODEL: "fixture/model", DRAFT_OUTPUT: JSON.stringify({ missing: noProposalReason }) });
    expect(first.code).toBe(0);
    expect(first.err).toBe("");
    expect(first.out).toContain(completion);
    expect(first.out).not.toContain("ATW 决议");
    const id = runId(first.out);
    const saved = f.artifacts(id);
    expect(f.stages(id)).toEqual([...researchStages, "no-proposal"].sort());
    expect(JSON.parse(saved["no-proposal"])).toEqual({ missing: noProposalReason });
    expect(callsOf(f)).toEqual(prepCalls);

    const replay = f.run(resume(id), { FAIL_WORKER: "pi-run" });
    expect(replay.code).toBe(0);
    expect(replay.err).toBe("");
    expect(replay.out).toContain(completion);
    expect(replay.out).not.toContain("ATW 决议");
    expect(callsOf(f)).toEqual(prepCalls);
    expect(f.artifacts(id)).toEqual(saved);
  } finally { f.close(); }
});

for (const [scenario, output, error] of [
  ["timeout", JSON.stringify({ missing: noProposalReason }), "主席拟案调用超时"],
  ["malformed JSON", '{"missing":', "草案不是有效 JSON"],
  ["absent explanation", '{}', "草案缺少完整"],
  ["blank explanation", JSON.stringify({ missing: "  \n " }), "非空理由"],
  ["non-string explanation", JSON.stringify({ missing: false }), "非空理由"],
  ["mixed outcome", JSON.stringify({ ...draft, missing: noProposalReason }), "非空理由"],
]) {
  test(`ATW does not complete a no-proposal run after ${scenario}`, () => {
    const f = fixture();
    try {
      const failed = f.run(start, {
        PI_MODEL: "fixture/model", DRAFT_OUTPUT: output,
        ...(scenario === "timeout" ? { DRAFT_TIMEOUT: "1", REVIEW_TIMEOUT_S: "1" } : {}),
      });
      expect(failed.code).not.toBe(0);
      expect(failed.err).toContain(error);
      expect(failed.out).not.toContain("Assessment complete — no proposal.");
      expect(f.stages(runId(failed.out))).toEqual(researchStages);
      expect(callsOf(f)).toEqual(prepCalls);
    } finally { f.close(); }
  });
}

test("ATW does not report no proposal until its database insert succeeds", () => {
  const f = fixture();
  try {
    const partial = f.run(start, { PI_MODEL: "fixture/model", FAIL_WORKER: "pi-run" });
    expect(partial.code).not.toBe(0);
    const id = runId(partial.out);
    const reply = { DRAFT_OUTPUT: JSON.stringify({ missing: noProposalReason }) };
    f.blockSave(id, "no-proposal", true);
    const failed = f.run(resume(id), reply);
    expect(failed.code).not.toBe(0);
    expect(failed.err).toContain("fixture commit failed");
    expect(failed.out).not.toContain("Assessment complete — no proposal.");
    expect(f.stages(id)).toEqual(researchStages);

    f.blockSave(id, "no-proposal", false);
    const finished = f.run(resume(id), reply);
    expect(finished.code).toBe(0);
    expect(finished.out).toContain(completion);
    expect(f.stages(id)).toEqual([...researchStages, "no-proposal"].sort());
    expect(callsOf(f)).toEqual([...prepCalls, "pi-run", "pi-run"]);
  } finally { f.close(); }
});

test("legacy ATW checkpoint saves a veto decision after both reviews without asking the chair to override it", () => {
  const f = fixture();
  try {
    const first = f.run(start, { REVIEW_MODEL: "openai" });
    expect(first.code).toBe(0);
    expect(first.out).toContain("ATW 决议已保存");
    expect(first.out).toContain("ATW 决议（仅供评估）：TEST 不采纳原方案");
    expect(first.out).toContain("反方意见处理：不采用原方案");
    expect(first.out).not.toContain("建议：");
    expect(first.out).toContain(`风险经理：${veto.verdict}。依据：${veto.reason}`);
    expect(first.out).toContain(`反方审查员：${objection.verdict}。依据：${objection.reason}`);
    const id = runId(first.out);
    const artifacts = f.artifacts(id);
    expect(f.stages(id)).toEqual(allStages);
    expect(JSON.parse(artifacts.risk)).toMatchObject(veto);
    expect(JSON.parse(artifacts.redteam)).toMatchObject(objection);
    expect(JSON.parse(artifacts.redteam).report).toContain("red-team fixture report");
    expect(JSON.parse(artifacts.decision)).toMatchObject({
      action: "reject", quantity: 0, draft, risk: { verdict: veto.verdict, reason: veto.reason }, redteam: { verdict: objection.verdict, reason: objection.reason },
    });
    expect(callsOf(f)).toEqual(allCalls);
    const calls = f.calls();
    const chosen = f.savedModel(id) ?? "";
    expect(chosen).toMatch(/^openai-codex\/.+$/);
    for (const [index, call] of calls.entries()) {
      expect(call.model).toBe(chosen);
      expect(call.flags[0]).toBe("--no-session");
      expect(call.flags).toContain("--no-builtin-tools");
      expect(call.flags).toContain("--no-skills");
      expect(call.flags).toContain("--no-mcp");
      expect(call.flags.at(-1)).toContain("固定背景");
      const request = call.flags.at(-1);
      for (const report of researchCalls) {
        if (call.recipe === "pi-run" || call.recipe === "red-team") expect(request).toContain(`${report} fixture report`);
        else expect(request).not.toContain(`${report} fixture report`);
      }
      if (index >= prepCalls.length) {
        expect(call.savedDraft).toBe(artifacts.draft);
        expect(call.savedStages?.filter((stage) => stage !== "risk")).toEqual(draftStages);
        expect(request?.split("\n").find((line) => line.startsWith("已保存草案："))).toBe(`已保存草案：${artifacts.draft}`);
      }
      if (call.recipe === "red-team") expect(request).toContain("附件：专家报告原文");
    }
    const replay = f.run(resume(id));
    expect(replay.code).toBe(0);
    expect(replay.out).toContain("复用已保存决议");
    expect(replay.out).toContain("ATW 决议（仅供评估）：TEST 不采纳原方案");
    expect(callsOf(f)).toEqual(allCalls);
    expect(f.artifacts(id)).toEqual(artifacts);
  } finally { f.close(); }
});

test("legacy ATW checkpoint resumes only missing work with its saved model after worker and draft failures", () => {
  const f = fixture();
  try {
    const first = f.run(start, { PI_MODEL: "fixture/original", FAIL_WORKER: "fundamental-analysis" });
    expect(first.code).not.toBe(0);
    expect(first.err).toContain("基本面分析师未交付有效报告");
    const id = runId(first.out);
    expect(f.stages(id)).toEqual(["input", "technical"]);
    expect(callsOf(f)).toEqual(researchCalls.slice(0, 2));
    const bad = f.run(resume(id), { PI_MODEL: "fixture/changed", REVIEW_MODEL: "ignored", BAD_DRAFT: "1" });
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain("同标的");
    expect(f.stages(id)).toEqual(["fundamental", "input", "news", "technical"]);
    expect(callsOf(f)).toEqual([...researchCalls.slice(0, 2), ...prepCalls.slice(1)]);
    const finished = f.run(resume(id), { PI_MODEL: "fixture/changed" });
    expect(finished.code).toBe(0);
    expect(finished.out).toContain("ATW 决议已保存");
    expect(callsOf(f)).toEqual([...researchCalls.slice(0, 2), ...prepCalls.slice(1), "pi-run", ...reviewCalls]);
    expect([...new Set(f.calls().map(({ model }) => model))]).toEqual(["fixture/original"]);
  } finally { f.close(); }
});

test("ATW validates risk verdicts, quantity caps, and conditions without defaulting to approval", () => {
  const accepted = { ...veto, verdict: "批准", maxApprovedQuantity: draft.quantity };
  expect(parseAtwReview("risk", JSON.stringify(accepted), draft)).toMatchObject(accepted);
  const reduced = { ...veto, verdict: "缩仓批准", maxApprovedQuantity: 4 };
  expect(parseAtwReview("risk", JSON.stringify(reduced), draft)).toMatchObject(reduced);
  const conditional = { ...reduced, verdict: "有条件批准", condition: "先等事件落地" };
  expect(parseAtwReview("risk", JSON.stringify(conditional), draft)).toMatchObject(conditional);
  for (const invalid of [
    { ...veto, symbol: "WRONG" }, { ...veto, reason: " " }, { ...veto, maxApprovedQuantity: 1 },
    { ...accepted, maxApprovedQuantity: 0 }, { ...accepted, maxApprovedQuantity: 11 },
    { ...reduced, maxApprovedQuantity: draft.quantity }, { ...conditional, condition: " " },
    { ...veto, verdict: "未知" },
  ]) expect(() => parseAtwReview("risk", JSON.stringify(invalid), draft)).toThrow();
  expect(() => parseAtwReview("redteam", JSON.stringify(veto), draft)).toThrow("未知反方审查结论");
});

for (const scenario of ["tool-error", "start-only", "wrong-draft", "empty-result"]) {
  test(`ATW refuses an approval with ${scenario} and retries only risk with verified evidence`, () => {
    const f = fixture();
    try {
      const first = f.run(start, { PI_MODEL: "fixture/review", RISK_APPROVAL: scenario });
      expect(first.code).not.toBe(0);
      expect(first.err).toContain("缺少同一草案的成功风控工具结果：rm_stress_test");
      expect(first.err).toContain("审查未齐：缺少风险经理；未生成决议");
      const id = runId(first.out);
      const checkpoint = f.artifacts(id);
      expect(checkpoint.risk).toBeUndefined();
      expect(JSON.parse(checkpoint.redteam)).toMatchObject(objection);
      expect(callsOf(f)).toEqual(allCalls);

      const resumed = f.run(resume(id), { RISK_APPROVAL: "success" });
      expect(resumed.code).toBe(0);
      expect(resumed.out).toContain("复用已保存审查：反方审查员");
      const complete = f.artifacts(id);
      expect(complete).toMatchObject(checkpoint);
      const saved = JSON.parse(complete.risk);
      expect(saved).toMatchObject(approval);
      expect(saved.riskEvidence.receipts.map((receipt: { toolName: string }) => receipt.toolName)).toEqual(riskTools);
      expect(callsOf(f)).toEqual([...allCalls, "risk-management", "decision"]);
      const replay = f.run(resume(id));
      expect(replay.code).toBe(0);
      expect(callsOf(f)).toEqual([...allCalls, "risk-management", "decision"]);
      expect(f.artifacts(id)).toEqual(complete);
    } finally { f.close(); }
  });
}

test("ATW does not resume an earlier stored approval with no verified evidence", () => {
  const f = fixture();
  try {
    const first = f.run(start, { PI_MODEL: "fixture/review", RISK_APPROVAL: "success", FAIL_WORKER: "decision" });
    expect(first.code).not.toBe(0);
    const id = runId(first.out);
    const checkpoint = f.artifacts(id);
    const { riskEvidence: _, ...legacyApproval } = JSON.parse(checkpoint.risk);
    f.replaceRisk(id, legacyApproval);
    const retry = f.run(resume(id), { RISK_APPROVAL: "tool-error" });
    expect(retry.code).not.toBe(0);
    expect(retry.out).toContain("已保存的风控意见未通过同案证据校验");
    expect(f.artifacts(id).risk).toBeUndefined();
    expect(f.artifacts(id).redteam).toBe(checkpoint.redteam);
    expect(callsOf(f)).toEqual([...allCalls, "decision", "risk-management"]);
  } finally { f.close(); }
});

for (const { failed, name, stage, other, failure, error } of [
  { failed: "risk-management", name: "风险经理", stage: "risk", other: "redteam", failure: "timeout", error: "超时" },
  { failed: "risk-management", name: "风险经理", stage: "risk", other: "redteam", failure: "exit", error: "未交付有效报告" },
  { failed: "red-team", name: "反方审查员", stage: "redteam", other: "risk", failure: "blank", error: "未交付有效报告" },
  { failed: "red-team", name: "反方审查员", stage: "redteam", other: "risk", failure: "malformed", error: "审查缺少有效的结论 JSON" },
  { failed: "risk-management", name: "风险经理", stage: "risk", other: "redteam", failure: "model-error", error: "未交付有效报告" },
]) {
  test(`legacy ATW checkpoint retries only ${failed} after ${failure}`, () => {
    const f = fixture();
    try {
      const first = f.run(start, {
        PI_MODEL: "fixture/review", BREAK_REVIEWER: failed, REVIEW_FAILURE: failure, COMMITTEE_TIMEOUT_S: "1",
      });
      expect(first.code).not.toBe(0);
      expect(first.err).toContain(`${name}未完成：${error}`);
      expect(first.err).toContain(`审查未齐：缺少${name}；未生成决议`);
      expect(first.out).not.toContain("ATW 决议已保存");
      const id = runId(first.out);
      expect(callsOf(f)).toEqual(allCalls);
      expect(f.stages(id)).toEqual(reviewStages.filter((s) => s !== stage));
      const checkpoint = f.artifacts(id);
      expect(JSON.parse(checkpoint[other])).toMatchObject(other === "risk" ? veto : objection);
      const resumed = f.run(resume(id));
      expect(resumed.code).toBe(0);
      expect(resumed.out).toContain("ATW 决议已保存");
      expect(callsOf(f)).toEqual([...allCalls, failed]);
      const complete = f.artifacts(id);
      expect(f.stages(id)).toEqual(allStages);
      expect(complete).toMatchObject(checkpoint);
      const replay = f.run(resume(id));
      expect(replay.code).toBe(0);
      expect(callsOf(f)).toEqual([...allCalls, failed]);
      expect(f.artifacts(id)).toEqual(complete);
    } finally { f.close(); }
  });
}

test("ATW decision consumes the saved materials and preserves the original trade terms and risk condition", () => {
  const f = fixture();
  try {
    const first = f.run(start, { PI_MODEL: "fixture/decision", RISK_APPROVAL: "conditional" });
    expect(first.code).toBe(0);
    const id = runId(first.out);
    const stored = f.artifacts(id);
    expect(f.stages(id)).toEqual(allStages);
    expect(callsOf(f)).toEqual([...allCalls, "decision"]);
    const call = f.calls().at(-1)!;
    expect(call.savedStages).toEqual(reviewStages);
    expect(call.flags).toContain("--no-extensions");
    expect(call.flags).toContain("--no-builtin-tools");
    expect(call.flags.at(-1)).toContain(`已保存草案：${stored.draft}`);
    for (const stage of ["technical", "fundamental", "news", "risk", "redteam"]) {
      expect(call.flags.at(-1)).toContain(JSON.parse(stored[stage]).report);
    }
    const persisted = JSON.parse(stored.decision);
    expect(persisted).toMatchObject({
      action: "approve", quantity: 4, draft, risk: { condition: conditional.condition, maxApprovedQuantity: 4, reason: conditional.reason },
      redteam: { reason: objection.reason }, redTeamResponse: proposedDecision.redTeamResponse,
    });
    expect(first.out).toContain("有条件采纳原方案");
    expect(first.out).toContain("建议：做多 4 股，进场 100、止损 95 USD、计划 5 天");
    expect(first.out).toContain(`风控先决条件：${conditional.condition}`);
    expect(first.out).toContain(`反方意见处理：${proposedDecision.redTeamResponse}`);
    const replay = f.run(resume(id), { FAIL_WORKER: "decision", PI_MODEL: "fixture/wrong" });
    expect(replay.code).toBe(0);
    expect(replay.out).toContain("复用已保存决议");
    const decisionOutput = (out: string) => out.slice(out.indexOf("ATW 决议（仅供评估）"));
    expect(decisionOutput(replay.out)).toBe(decisionOutput(first.out));
    expect(callsOf(f)).toEqual([...allCalls, "decision"]);
    expect(f.artifacts(id)).toEqual(stored);
  } finally { f.close(); }
});

for (const [scenario, error] of [
  ["oversized", "风控批准上限"], ["new-stop", "未审查的字段"],
  ["other-symbol", "决议标的与已审查草案不同"], ["no-reply", "反方回应"],
]) {
  test(`ATW rejects ${scenario} decisions and resumes only the decision`, () => {
    const f = fixture();
    try {
      const first = f.run(start, { PI_MODEL: "fixture/decision", RISK_APPROVAL: "reduced", DECISION_OUTPUT: scenario });
      expect(first.code).not.toBe(0);
      expect(first.err).toContain(error);
      expect(first.out).not.toContain("ATW 决议已保存");
      expect(first.out).not.toContain("建议：");
      const id = runId(first.out);
      expect(f.stages(id)).toEqual(reviewStages);
      const checkpoint = f.artifacts(id);
      const resumed = f.run(resume(id));
      expect(resumed.code).toBe(0);
      expect(resumed.out).toContain("ATW 决议已保存");
      expect(callsOf(f)).toEqual([...allCalls, "decision", "decision"]);
      const complete = f.artifacts(id);
      expect(complete).toMatchObject(checkpoint);
      expect(JSON.parse(complete.decision)).toMatchObject({ quantity: 4, draft });
    } finally { f.close(); }
  });
}

test("ATW never displays a decision whose insert failed", () => {
  const f = fixture();
  try {
    const partial = f.run(start, { PI_MODEL: "fixture/decision", FAIL_WORKER: "red-team" });
    expect(partial.code).not.toBe(0);
    const id = runId(partial.out);
    f.blockSave(id, "decision", true);
    const failed = f.run(resume(id));
    expect(failed.code).not.toBe(0);
    expect(failed.err).toContain("fixture commit failed");
    expect(failed.out).not.toContain("ATW 决议");
    expect(f.stages(id)).toEqual(reviewStages);
    f.blockSave(id, "decision", false);
    const resumed = f.run(resume(id));
    expect(resumed.code).toBe(0);
    expect(resumed.out).toContain("ATW 决议已保存");
    expect(callsOf(f)).toEqual([...allCalls, "red-team"]);
    expect(f.stages(id)).toEqual(allStages);
  } finally { f.close(); }
});

test("legacy ATW checkpoint pins the actual Pi default before any work and ignores default changes on resume", () => {
  const f = fixture();
  try {
    f.setPiSettings({ defaultProvider: "fixture", defaultModel: "initial", enabledModels: ["other/model", "fixture/initial"] });
    const first = f.run(start, { FAIL_WORKER: "fundamental-analysis" });
    expect(first.code).not.toBe(0);
    expect(first.err).toContain("基本面分析师未交付有效报告");
    const id = runId(first.out);
    expect(f.savedModel(id)).toBe("fixture/initial");
    expect(f.stages(id)).toEqual(["input", "technical"]);
    f.setPiSettings({ defaultProvider: "changed", defaultModel: "replacement" });
    const resumed = f.run(resume(id));
    expect(resumed.code).toBe(0);
    expect(resumed.out).toContain("复用研究：技术分析师");
    expect(resumed.out).toContain("已保存方案草案");
    expect(callsOf(f)).toEqual([...researchCalls.slice(0, 2), ...allCalls.slice(1)]);
    expect([...new Set(f.calls().map(({ model }) => model))]).toEqual(["fixture/initial"]);
  } finally { f.close(); }
});

test("unresolved or disallowed models fail before creating a run or calling an expert", () => {
  const f = fixture();
  try {
    expect(f.run(start).err).toContain("请显式设置 PI_MODEL=provider/model");
    f.setPiSettings({ defaultModel: "incomplete" });
    expect(f.run(start).err).toContain("请显式设置 PI_MODEL=provider/model");
    f.setPiSettings({ defaultProvider: "fixture", defaultModel: "one", enabledModels: ["other/*"] });
    expect(f.run(start).err).toContain("请显式设置 PI_MODEL=provider/model");
    f.setPiSettings({ defaultProvider: "anthropic", defaultModel: "disallowed" });
    expect(f.run(start).err).toContain("不使用 anthropic/* 模型");
    expect(f.run(start, { PI_MODEL: "unqualified" }).err).toContain("请显式设置 PI_MODEL=provider/model");
    expect(f.calls()).toEqual([]);
    expect(existsSync(join(f.root, ".atw-review"))).toBe(false);
  } finally { f.close(); }
});

test("invalid ATW invocation or unknown run never calls an expert", () => {
  const f = fixture();
  try {
    expect(f.run(["--atw", "TEST", "OTHER", "-q", "方案"]).code).not.toBe(0);
    expect(f.run([...resume(UUID), "--context", "新背景"]).code).not.toBe(0);
    expect(f.run(resume(UUID)).err).toContain("找不到该 ATW 运行");
    expect(f.calls()).toEqual([]);
    expect(existsSync(join(f.root, ".atw-review"))).toBe(false);
  } finally { f.close(); }
});

test("a competing process cannot advance an active run, and a killed process releases the lock", async () => {
  const f = fixture();
  f.setPiSettings({ defaultProvider: "fixture", defaultModel: "concurrency" });
  const child = Bun.spawn([process.execPath, "--no-env-file", f.seed, ...start], {
    cwd: f.root, env: { ...f.env, HOLD_WORKER: "fundamental-analysis" }, stdout: "pipe", stderr: "pipe",
  });
  const out = new Response(child.stdout).text();
  try {
    for (let count = 0; count < 300 && !existsSync(f.ready); count++) await Bun.sleep(10);
    expect(existsSync(f.ready)).toBe(true);
    const paths = await Array.fromAsync(new Bun.Glob("*/state.sqlite").scan({ cwd: join(f.root, ".atw-review") }));
    expect(paths).toHaveLength(1);
    const id = dirname(paths[0]);
    expect(f.stages(id)).toEqual(["input", "technical"]);
    const competing = f.run(resume(id));
    expect(competing.code).not.toBe(0);
    expect(competing.err).toContain("另一进程");
    expect(callsOf(f)).toEqual(["technical-analysis", "fundamental-analysis"]);
    child.kill("SIGKILL");
    await child.exited;
    expect(runId(await out)).toBe(id);
    writeFileSync(f.release, "release");
    const resumed = f.run(resume(id));
    expect(resumed.code).toBe(0);
    expect(resumed.out).toContain("复用研究：技术分析师");
    expect(callsOf(f)).toEqual([...researchCalls.slice(0, 2), ...allCalls.slice(1)]);
  } finally {
    child.kill();
    await child.exited;
    writeFileSync(f.release, "release");
    f.close();
  }
});

test("an interrupted chair can be resumed without re-running research or reviews", async () => {
  const f = fixture();
  const child = Bun.spawn([process.execPath, "--no-env-file", f.seed, ...start], {
    cwd: f.root, env: { ...f.env, PI_MODEL: "fixture/decision", RISK_APPROVAL: "success", HOLD_WORKER: "decision" }, stdout: "pipe", stderr: "pipe",
  });
  const out = new Response(child.stdout).text();
  try {
    for (let count = 0; count < 300 && !existsSync(f.ready); count++) await Bun.sleep(10);
    expect(existsSync(f.ready)).toBe(true);
    child.kill("SIGKILL");
    await child.exited;
    const id = runId(await out);
    expect(f.stages(id)).toEqual(reviewStages);
    writeFileSync(f.release, "release");
    const resumed = f.run(resume(id));
    expect(resumed.code).toBe(0);
    expect(resumed.out).toContain("ATW 决议已保存");
    expect(callsOf(f)).toEqual([...allCalls, "decision", "decision"]);
    expect(f.stages(id)).toEqual(allStages);
  } finally {
    child.kill();
    await child.exited;
    writeFileSync(f.release, "release");
    f.close();
  }
});
