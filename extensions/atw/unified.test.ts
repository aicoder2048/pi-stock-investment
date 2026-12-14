import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { toCsv, lastClosedDate, YEARS } from "../market-data";
import { readBoard } from "./queries";
import { ask } from "./ask";

let root: string;
const symbol = "XYZ";
const question = "XYZ 行情";
const at = new Date();
const day = lastClosedDate("yahoo", "America/New_York", +at);
const rolePlan = { reason: "对照行业指数，优先验证共同因素", jobs: [{ expert: "macro", purpose: "核对行业指数与基准表现" }] };
const point = { text: "行业影响仍待核查", refs: [1] };
const synthesis = {
  answer: point,
  reason: point,
  challenge: point,
  next: point,
  trace: {
    driver: point,
    hypotheses: ["行业", "市场"].map((name) => ({ name, support: "相对走势", against: "样本不足", test: "对照同业", refs: [1] })),
    weights: [{ ref: 2, use: "保留" as const, why: "缺乏行业资料" }],
  },
};
beforeEach(() => {
  root = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "atw-unified-"));
  mkdirSync(join(root, "data/.meta"), { recursive: true });
  const rows = [];
  for (let d = new Date(day); rows.length < 21; d.setUTCDate(d.getUTCDate() - 1)) {
    if (d.getUTCDay() % 6) rows.unshift({ date: d.toISOString().slice(0, 10), o: 100, c: 100, h: 101, l: 99, v: 100, adj: 100 });
  }
  for (const ticker of [symbol, "SPY"]) {
    writeFileSync(join(root, "data", ticker + ".csv"), toCsv(rows));
    writeFileSync(join(root, "data/.meta", ticker + ".json"), JSON.stringify({ years: YEARS, tz: "America/New_York" }));
  }
  writeFileSync(join(root, "portfolio.json"), JSON.stringify({ account_equity: 10000, positions: [] }));
  writeFileSync(
    join(root, "worker"),
    `#!/usr/bin/env bun
import {appendFileSync} from "node:fs";
const [recipe,...args]=process.argv.slice(2);
const p=args.at(-1);
if (/^[-@]/.test(p)) throw Error("Pi argument parsed as flag or file");
let result;
if(recipe==="pi-run" && p.includes("研究经理首轮派工")) result=p.includes("空 jobs")?{reason:"研究简报已经覆盖行业对照",jobs:[]}:${JSON.stringify(rolePlan)};
else if(recipe==="pi-run" && p.includes("做证据质检")) result={issues:[]};
else if(recipe==="pi-run" && p.includes("仅提供研究判断")) result="只核查收盘方向";
else if(recipe==="pi-run" && p.includes("你是 Portfolio Manager")) result=${JSON.stringify(synthesis)};
else if(recipe==="pi-run" && p.includes("本阶段只起草")) result={symbol:"XYZ",currency:"USD",side:"long",entry:100,stop:98,quantity:5,holdingDays:5,riskBudget:10,rationale:"对照行业"};
else if(recipe==="macro-strategy") result="行业观点";
else if(recipe==="risk-management") result={symbol:"XYZ",verdict:"否决",reason:"组合风险",maxApprovedQuantity:0};
else if(recipe==="red-team") result={symbol:"XYZ",verdict:"方案成立",reason:"通过核查"};
else process.exit(7);
appendFileSync("calls",JSON.stringify({recipe,p})+"\\n");
console.log(JSON.stringify({type:"agent_end",messages:[{role:"assistant",stopReason:"stop",content:[{type:"text",text:typeof result==="string"?result:JSON.stringify(result)}]}]}));
`,
    { mode: 0o700 },
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const command = (...args: string[]) => runWithVoice("off", ...args);
function runWithVoice(mode: string, ...args: string[]) {
  const result = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "../../scripts", args.shift() + ".ts"), ...args], {
    cwd: root,
    env: {
      PATH: root + ":" + process.env.PATH,
      COMMITTEE_JUST: join(root, "worker"),
      PI_MODEL: "fixture/model",
      ATW_RESEARCH_WATCH: "auto",
      COMMITTEE_VOICE: mode,
      COMMITTEE_REPORT: "off",
      COMMITTEE_NOTIFY: "off",
    },
    timeout: 8000,
  });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}
const calls = () =>
  readFileSync(join(root, "calls"), "utf8")
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s) as { recipe: string; p: string });
const board = () => readBoard(join(root, ".atw-review/ledger.sqlite"));
test("Auto selects a specialist, transfers the exact brief to formal assessment and respects both reviews", () => {
  const result = command("atw", "auto", question, "--review", "--follow");
  expect(result.code, result.err + result.out).toBe(0);
  const [item] = board().cases;
  expect(item.briefId).toMatch(/^[0-9a-f]{64}$/);
  expect(result.out).toContain(item.briefId!);
  expect(board().briefs?.[0].manager?.planning?.source).toBe("ai");
  expect(item.runs[0].planning).toMatchObject({ source: "ai", reason: "研究简报已经覆盖行业对照" });
  expect(item.runs[0].roster).toEqual([]);
  expect(item.runs[0]).toMatchObject({ action: "reject", quantity: 0, risk: "否决", redteam: "方案成立" });
  expect(item.watches).toHaveLength(2);
  const workers = calls();
  expect(workers.filter((c) => c.recipe === "macro-strategy")).toHaveLength(1);
  expect(workers.at(-1)!.p).toContain("行业观点");
  expect(workers.at(-1)!.p).toContain(point.text);
  const page = readFileSync(join(root, "reports/atw.html"), "utf8");
  expect(page).toContain(rolePlan.reason);
  expect(page).toContain("关联简报");
  expect(command("atw", "resume", item.runs[0].id).code).toBe(0);
  expect(calls()).toEqual(workers);
}, 12000);
test("Pi brief delivery and ATW review use the same ledger. A wrong target cannot call the team", () => {
  const local = command("atw", "context", question, "--local");
  expect(local.code, local.err).toBe(0);
  const { contextId } = JSON.parse(local.out);
  writeFileSync(
    join(root, "brief.json"),
    JSON.stringify({
      contextId,
      symbol,
      sources: [],
      tasks: [{ via: "host", purpose: "检查行业", expert: "macro", round: 1, finding: "会话内行业核对", refs: [1] }],
      gaps: ["需核实原文"],
      conflicts: [],
      stop: "已核对",
      synthesis,
    }),
  );
  const receipt = command("atw", "brief", "brief.json");
  expect(receipt.code, receipt.err).toBe(0);
  const { briefId } = JSON.parse(receipt.out);
  const wrong = command("atw", "review", "SPY", "--brief", briefId);
  expect(wrong.code).not.toBe(0);
  expect(existsSync(join(root, "calls"))).toBe(false);
  const review = command("atw", "review", symbol, "--brief", briefId);
  expect(review.code, review.err).toBe(0);
  expect(board().cases).toHaveLength(1);
  expect(board().cases[0].briefId).toBe(briefId);
  expect(board().cases[0].watches).toHaveLength(0);
  expect(calls().at(-1)!.p).toContain("会话内行业核对");
  expect(calls().find((c) => c.recipe === "macro-strategy")!.p).not.toContain("会话内行业核对");
  expect(readdirSync(join(root, ".atw-review")).some((s) => s.endsWith(".sqlite") && s !== "ledger.sqlite")).toBeFalse();
  expect(existsSync(join(root, "journal"))).toBeFalse();
}, 12000);
test("manager can follow new evidence into another discipline and stops on repeated leads", async () => {
  for (const repeat of [true, false]) {
    const teams: string[] = [];
    const brief = await ask(
      root,
      { question, automatic: true, experts: true },
      +at,
      async (tasks) =>
        tasks.map((task) => {
          teams.push(task.expert);
          return {
            task,
            report: "独立意见" + task.expert,
            toolCalls: [],
            result: { ok: true, code: 0, stdout: "", stderr: "", timedOut: false, aborted: false, ms: 1 },
          };
        }),
      {
        generatePlan: async () => rolePlan,
        refreshPrices: async () => {},
        gatherFundamentals: async () => ({ source: "test" }),
        inspect: async (_r, _q, steps) => [
          {
            kind: "gap",
            expert: steps.length === 2 ? "news" : "sentiment",
            text: repeat || steps.length === 2 ? "需查消息" : "核查期权",
            refs: [steps.length],
          },
        ],
        summarize: async () => {
          throw Error("offline");
        },
      },
    );
    expect(teams).toEqual(repeat ? ["macro", "news"] : ["macro", "news", "sentiment"]);
    expect(brief.manager?.tasks.map((t) => t.round)).toEqual(repeat ? [1, 2] : [1, 2, 3]);
    expect(brief.manager?.status).toBe("limited");
  }
});

async function piSession() {
  const { registerResearch } = await import("../atw-pi");
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const messages: string[] = [];
  const audio: import("../lib/voice-item").VoiceEvent[] = [];
  registerResearch(
    {
      events: { emit(channel: string, data: import("../lib/voice-item").VoiceEvent) {
        if (channel === "atw:voice-item") audio.push(data);
      } },
      registerTool(t: any) {
        tools.set(t.name, t);
      },
      registerCommand(n: string, c: any) {
        commands.set(n, c);
      },
      on() {},
    } as any,
    root,
  );
  const ctx = {
    sessionManager: { getSessionId: () => "session-1" },
    model: { provider: "fixture", id: "model" },
    ui: { notify: (text: string) => messages.push(text) },
  };
  return { tools, commands, messages, audio, ctx };
}

test("Pi opens the local dashboard on request and distinguishes failed refresh from failed launch", async () => {
  const { commands, messages, ctx } = await piSession();
  expect(commands.has("atw-dashboard")).toBeFalse();
  const dashboard = commands.get("atw:dashboard").handler;
  const file = join(realpathSync(root), "reports/atw.html");
  const opened = join(root, "opened");
  const path = process.env.PATH;
  writeFileSync(join(root, "open"), '#!/bin/sh\necho "$1" >> opened\ntest ! -f fail-open\n', { mode: 0o700 });
  try {
    process.env.PATH = root + ":" + path;
    await dashboard("--open", ctx);
    expect(messages.at(-1)).toContain("/atw:dashboard");
    expect(existsSync(file)).toBeFalse();
    expect(existsSync(opened)).toBeFalse();
    await dashboard("", ctx);
    expect(messages.at(-1)).toContain(file);
    expect(readFileSync(opened, "utf8").trim()).toBe(file);
    expect(readFileSync(file, "utf8")).toContain("ATW");
    writeFileSync(join(root, "fail-open"), "");
    await dashboard("", ctx);
    expect(messages.at(-1)).toContain("手动");
    expect(messages.at(-1)).toContain(file);
    rmSync(join(root, "reports"), { recursive: true });
    writeFileSync(join(root, "reports"), "");
    await dashboard("", ctx);
    expect(messages.at(-1)).toContain("刷新失败");
    expect(readFileSync(opened, "utf8").trim().split("\n")).toEqual([file, file]);
    expect(existsSync(join(root, "calls"))).toBeFalse();
  } finally {
    process.env.PATH = path;
  }
});

test("Pi bridges context and checked delivery through Bun, and the user command binds the exact session and symbol", async () => {
  const { tools, commands, messages, audio, ctx } = await piSession();
  const hints = (start = 0) => messages.slice(start).filter(message => message.includes("/atw:dashboard"));
  expect([...tools.keys()]).toEqual(["convene_committee", "atw_context", "atw_brief"]);
  const invoke = async (name: string, args: unknown) =>
    JSON.parse((await tools.get(name).execute("test", args, undefined, undefined, ctx)).content[0].text);
  await expect(invoke("convene_committee", { tasks: [{ expert: "risk", request: "test" }] })).rejects.toThrow("无权");
  const { contextId, methods } = await invoke("atw_context", { question, local: true });
  expect(methods.research).toContain("研究经理");
  const brief = {
    contextId,
    symbol,
    sources: [],
    tasks: [{ via: "host", purpose: "检查行业", expert: "macro", round: 1, finding: "会话观点", refs: [1] }],
    gaps: [],
    conflicts: [],
    stop: "调查结束",
    synthesis,
  };
  await expect(invoke("atw_brief", { ...brief, symbol: "SPY" })).rejects.toThrow("标的");
  expect(hints()).toHaveLength(0);
  const delivery = await invoke("atw_brief", brief);
  expect(hints()).toHaveLength(1);
  expect(audio).toHaveLength(1);
  expect(audio[0]).toMatchObject({sessionId: "session-1", item: {kind: "research"}});
  expect(audio[0].item.full).toContain(point.text);
  expect(delivery.voice).toBeUndefined();
  expect(delivery.reviewCommand).toBe("/atw:review XYZ");
  expect(board().cases).toHaveLength(0);
  const watchlist = commands.get("atw:watchlist").handler;
  await watchlist("", ctx);
  expect(messages.at(-1)).toContain("研究跟踪");
  const review = commands.get("atw:review").handler;
  expect(commands.get("atw-review").handler).toBe(review);
  const roster = async (context = ctx) => {
    await commands.get("atw:experts").handler("", context);
    return messages.at(-1)!;
  };
  expect(await roster()).toContain("/atw:review XYZ");
  const other = { ...ctx, sessionManager: { getSessionId: () => "other" } };
  await expect(tools.get("atw_brief").execute("test", brief, undefined, undefined, other)).rejects.toThrow("本会话");
  expect(await roster(other)).not.toContain("/atw:review XYZ");
  await review("XYZ", other);
  await expect(invoke("atw_brief", { ...brief, symbol: "SPY" })).rejects.toThrow("标的");
  expect(await roster()).not.toContain("/atw:review XYZ");
  await review("XYZ", ctx);
  expect(messages.at(-1)).toContain("请先在本会话");
  await invoke("atw_brief", brief);
  await review("SPY", ctx);
  expect(existsSync(join(root, "calls"))).toBeFalse();
  const previous = { ...process.env };
  try {
    Object.assign(process.env, {
      COMMITTEE_JUST: join(root, "worker"),
      COMMITTEE_NOTIFY: "off",
      COMMITTEE_VOICE: "off",
      COMMITTEE_REPORT: "off",
    });
    const pending = review("XYZ", ctx);
    expect(await roster()).toContain("正式评估中");
    const assessing = messages.length;
    await pending;
    expect(hints(assessing)).toHaveLength(1);
    expect(audio.map(a => a.item.kind)).toEqual(["research", "research", "decision"]);
    expect(audio[2].item.full).toContain("否决");
    expect(messages.at(-1)).not.toContain('"kind":"decision"');
    expect(await roster(), messages.at(-2)).toContain("评估已结束");
    expect(await roster()).not.toContain("/atw:review XYZ");
    expect(board().cases[0]?.briefId, messages.join("\n")).toBe(delivery.briefId);
    await review("XYZ", ctx);
    expect(board().cases).toHaveLength(1);
    await invoke("atw_brief", brief);
    writeFileSync(join(root, "portfolio.json"), "{}");
    await review("XYZ", ctx);
    expect(messages.at(-1)).toContain("/atw:dashboard");
    expect(audio.map(a => a.item.kind)).toEqual(["research", "research", "decision", "research"]);
    expect(await roster()).toContain("评估未完成");
    expect(await roster()).toContain("portfolio.json");
    expect(await roster()).toContain("/atw:review XYZ");
    const count = calls().length;
    await review("XYZ", ctx);
    expect(calls()).toHaveLength(count);
    rmSync(join(root, "portfolio.json"));
    await invoke("atw_brief", brief);
    expect(await roster()).toContain("仅研究");
    await review("XYZ", ctx);
    expect(await roster()).toContain("未形成决议");
    expect(audio.at(-1)?.item.kind).toBe("research");
    expect(audio.at(-1)?.item.brief).toContain("只核查收盘方向");
    expect(await roster()).not.toContain("/atw:review XYZ");
    await invoke("atw_brief", brief);
    const path = process.env.PATH;
    try {
      writeFileSync(join(root, "bun"), '#!/bin/sh\necho "review failed" >&2\nexit 1\n', { mode: 0o700 });
      process.env.PATH = root + ":" + path;
      await review("XYZ", ctx);
      expect(messages.at(-1)).toContain("review failed");
      expect(messages.at(-1)).toContain("/atw:dashboard");
    } finally {
      process.env.PATH = path;
    }
    const before = messages.length;
    const blocked = await invoke("atw_brief", { ...brief, synthesis: null, gaps: ["缺少行业对照"] });
    expect(blocked.reviewCommand).toBeUndefined();
    expect(hints(before)).toHaveLength(1);
    expect(hints(before)[0]).toContain("缺口");
    expect(await roster()).not.toContain("/atw:review XYZ");
  } finally {
    for (const key of ["COMMITTEE_JUST", "COMMITTEE_NOTIFY", "COMMITTEE_VOICE", "COMMITTEE_REPORT"]) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}, 12000);

test("Pi gets a literal PM prompt when the research skill starts with a Markdown bullet",()=>{
  rmSync(join(root,"portfolio.json"));
  const result=command("atw","review",symbol,"--local-prices");
  expect(result.code,result.err).toBe(0);
  expect(board().cases[0].runs[0].missing).toContain("只核查收盘方向");
  const list = () => JSON.parse(command("atw", "watchlist").out).watches;
  expect(list()[0]).toMatchObject({symbol, state: "active", briefId: "run-" + board().cases[0].runs[0].id});
  expect(list()[0].thesis).toContain("只核查收盘方向");
  expect(command("atw","watchlist","stop",symbol).code).toBe(0);
  expect(list()[0].state).toBe("stopped");
  expect(command("atw","watchlist","add",symbol).code).toBe(0);
  expect(list()[0].state).toBe("active");
  expect(calls().at(-1)?.p).toContain("仅提供研究判断");
});

test.skipIf(process.platform !== "darwin")("changes speaks a new review verdict once and ignores repeats", () => {
  writeFileSync(join(root, "say"), '#!/bin/sh\ncat "$4" >> spoken\necho >> spoken\n', { mode: 0o700 });
  let briefId: string | undefined;
  const assess = () => {
    const result = briefId
      ? runWithVoice("changes", "atw", "review", symbol, "--local-prices", "--brief", briefId, "--quiet-if-same")
      : runWithVoice("changes", "atw", "auto", question, "--review");
    expect(result.code, result.err + result.out).toBe(0);
  };
  assess();
  briefId = board().cases[0].briefId!;
  expect(briefId).toBeTruthy();
  assess();
  expect(existsSync(join(root, "spoken"))).toBe(false);
  const worker = join(root, "worker");
  writeFileSync(worker, readFileSync(worker, "utf8").replace("方案成立", "需要修改"));
  assess();
  assess();
  const spoken = readFileSync(join(root, "spoken"), "utf8").trim().split("\n");
  expect(spoken).toHaveLength(1);
  expect(spoken[0]).toContain("需要修改");
  expect(spoken[0]).not.toContain("进场价");
}, 30000);

test("review streams committed steps and warns before work when no holdings are configured", () => {
  rmSync(join(root, "portfolio.json"));
  const result = command("atw", "review", "--pi", symbol, "--local-prices");
  expect(result.code, result.err).toBe(0);
  expect(result.out).toContain("portfolio.json");
  const lines = result.out.trim().split("\n").map(line => JSON.parse(line));
  const events = lines.filter(e => e.progress).map(e => e.progress);
  expect(events[0].portfolio).toBe(false);
  expect(events.some(p => p.steps.at(-1)?.key === "macro" && !p.steps.at(-1)?.end)).toBe(true);
  expect(events.at(-1).steps.map((s: any) => s.key)).toEqual(["roster", "macro", "summary"]);
  expect(events.at(-1).steps.every((s: any) => s.end >= s.start)).toBe(true);
  expect(lines[0].notice).toContain("portfolio.json");
  expect(lines.at(-1).text).not.toContain("规划中");
  expect(lines.at(-1).text).not.toContain("恢复命令");
  expect(lines.at(-1).voice.kind).toBe("research");
  expect(calls().map(c => c.recipe)).not.toContain("risk-management");
});

test("invalid holdings fail before a model is called and never echo the account input", () => {
  writeFileSync(join(root, "portfolio.json"), JSON.stringify({account_equity: "private value", positions: []}));
  for (const args of [["review", symbol, "--local-prices"], ["auto", question, "--review"]]) {
    const result = command("atw", ...args);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("portfolio.json");
    expect(result.err).not.toContain("private value");
    expect(existsSync(join(root, "calls"))).toBeFalse();
  }
});
