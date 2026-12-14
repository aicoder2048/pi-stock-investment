/**
 * committee.ts — pi extension: the investment committee.
 *
 * Registers one tool, `convene_committee`, for the orchestrator (the portfolio manager).
 * Each task goes to an expert worker: a separate, fresh pi process started through a
 * justfile recipe in one-shot JSON mode. Workers run one after another (they share one
 * local model) and never see each other's reports, so their opinions stay independent.
 *
 * Workers only get their own domain tools (no bash / file tools, no MCP, no skills), and
 * every run is saved to committee-logs/ so each number in a report can be traced to a tool call.
 *
 * Env:
 *   COMMITTEE_TIMEOUT_S   per-expert timeout in seconds (default 900)
 *   COMMITTEE_THINKING    worker thinking level (default low)
 *   COMMITTEE_JUST        just binary (default "just"; tests point it at a fake)
 *
 * In the interactive TUI it also shows a live dashboard (committee-board.ts): the chair and
 * every expert as a card, with status, elapsed time, tool calls and the latest activity.
 * Commands: /experts (list the committee), /experts-grid N (expert columns).
 *
 * Load with: pi -e ./extensions/committee.ts --tools convene_committee
 */
import {researchExperts} from "./atw/schemas";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { isDeepStrictEqual } from "node:util";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { boardSummary, briefTitle, isActive, renderBoard, seconds, type MemberState } from "./committee-board";

// ============================================================================
// Expert roster — add a worker here and give it a justfile recipe
// (it then shows up in convene_committee, the PM's tool description and the dashboard)
// ============================================================================

/** The orchestrator: shown on the dashboard, but not a worker that can be convened. */
export const CHAIR = {
  name: "投资组合经理",
  covers: "投委会主持：拆解问题、写任务书、召集专家、起草方案送风控、汇总决策",
};

export interface Expert {
  name: string;
  recipe: string;
  covers: string;
}

export const EXPERTS = {
  technical: {
    name: "技术分析师",
    recipe: "technical-analysis",
    covers: "价格趋势、关键价位、进出场时机、止损止盈（经典指标 + 十指标方法）；股票和加密货币都覆盖",
  },
  fundamental: {
    name: "基本面分析师",
    recipe: "fundamental-analysis",
    covers: "生意质量、增长、盈利质量、财务健康、估值是否合理（含同业对比）、一致预期与修正、财报日（新闻归新闻分析师）；只覆盖股票 / ETF，不覆盖加密货币",
  },
  risk: {
    name: "风险经理",
    recipe: "risk-management",
    covers: "审核拟议交易（品种、方向、进场、止损、数量）放进组合后的风险：单笔风险、跳空、集中度、相关性、VaR、压力测试；给出批准 / 缩仓批准 / 有条件批准 / 否决，和最大可批准数量。需要任务书里的拟议交易和账户规模，持仓可写进任务书或用 portfolio.json",
  },
  news: {
    name: "新闻分析师",
    recipe: "news-analysis",
    covers: "近期大涨大跌的原因（按日期对齐新闻标题，找不到就写无法解释）、最新新闻和摘要、下次财报日和除息日、过去 4 次财报后的跳空幅度（ATR 倍数）；给出事件风险高 / 中 / 低和对交易计划的影响。股票和加密货币都覆盖（加密货币没有事件日历）。只有标题和摘要",
  },
  backtest: {
    name: "策略验证师",
    recipe: "strategy-validation",
    covers: "只验证可重复的技术规则（ema_cross / supertrend / macd_divergence / breakout）。任务书须附单行 BT_PLAN 完整 JSON，含信号参数、品种、周期、方向、样本根数、ATR 止损、R 止盈、持有期与费用。下一根开盘进场。不能验证主观判断或整份决议。",
  },
  macro: {
    name: "宏观策略师",
    recipe: "macro-strategy",
    covers: "宏观环境顺风还是逆风（利率、收益率曲线、通胀、就业、信用利差、美元、SPY 趋势和 VIX，FRED 数据），持有期内的 FOMC、CPI、非农等事件日期，以及板块轮动（行业 ETF 相对 SPY 的强弱）。不解释个股新闻，不预测利率决议或数据结果",
  },
  sentiment: {
    name: "情绪 / 资金流分析师",
    recipe: "sentiment-analysis",
    covers: "交易这个品种的人怎么下注、是否拥挤：做空余额和回补天数、FINRA 卖空占比、内部人买卖、机构持仓变化、评级调整；期权看跌看涨比、隐含 vs 实际波动率、期权隐含的涨跌幅度；CNN 和加密恐惧贪婪指数、加密资金费率和多空比。情绪是反向参考，不是方向信号",
  },
  redteam: {
    name: "反方审查员",
    recipe: "red-team",
    covers: "拍板前审查 PM 起草的交易方案：找事实错误、专家报告之间的矛盾、被忽略的风险和隐含假设，给出方案成立 / 需要修改 / 应该放弃和 PM 必须回答的问题。没有数据工具；本轮专家报告原文由程序自动附在任务书后面，任务书里只写方案本身",
  },
} satisfies Record<string, Expert>;

export type ExpertId = keyof typeof EXPERTS;
const EXPERT_IDS = Object.keys(EXPERTS) as ExpertId[];

// ============================================================================
// Running a worker
// ============================================================================

export interface ProcessResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
  aborted: boolean;
  ms: number;
}

export function runProcess(
  command: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; input?:string; signal?: AbortSignal; onLine?: (line: string) => void; env?: Record<string, string> },
): Promise<ProcessResult> {
  return new Promise((done) => {
    const started = Date.now();
    const env = opts.env ? { ...process.env, ...opts.env } : process.env;
    const child = spawn(command, args, { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"], env });
    child.stdin.on("error", (err) => { if ((err as NodeJS.ErrnoException).code !== "EPIPE") child.kill(); });
    child.stdin.end(opts.input);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let pending = "";
    child.stdout.on("data", (d) => {
      stdout += d;
      if (!opts.onLine) return;
      pending += d;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const l of lines) opts.onLine(l);
    });
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, opts.timeoutMs);
    const onAbort = () => {
      aborted = true;
      child.kill("SIGTERM");
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (code: number | null, err?: Error) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (err) stderr += `\n${err.message}`;
      if (opts.onLine && pending) opts.onLine(pending);
      done({ ok: code === 0 && !timedOut && !aborted, stdout, stderr, code, timedOut, aborted, ms: Date.now() - started });
    };
    child.on("error", (err) => finish(null, err));
    child.on("close", (code) => finish(code));
  });
}

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const MAX_REPORT = 15_000;

export function cleanReport(text: string): string {
  const t = text.replace(ANSI, "").trim();
  return t.length > MAX_REPORT ? `${t.slice(0, MAX_REPORT)}\n\n[报告过长，已截断到前 ${MAX_REPORT} 字]` : t;
}

function projectDir(fallback: string): string {
  try {
    return resolve(dirname(fileURLToPath(import.meta.url)), "..");
  } catch {
    return fallback;
  }
}

async function ollamaUp(signal?: AbortSignal): Promise<boolean> {
  try {
    const r = await fetch("http://localhost:11434/api/version", { signal });
    return r.ok;
  } catch {
    return false;
  }
}

export interface Task {
  expert: ExpertId;
  request: string;
}

export interface TaskReport {
  task: Task;
  result: ProcessResult;
  /** Final answer text of the worker (from its JSON event stream). */
  report: string;
  /** Tools the worker called, in order, e.g. ["fa_overview(NVDA)", ...]. */
  toolCalls: string[];
  /** Where the worker's full event log was saved, if it was. */
  logFile?: string;
}

/** Short, human-readable summary of a tool call's arguments for the data-source line. */
export function describeArgs(a: Record<string, any>): string {
  const parts: string[] = [];
  const main = a.symbol ?? a.symbols?.join(",") ?? a.file;
  if (main) parts.push([a.side, a.quantity, main].filter((x) => x !== undefined).join(" "));
  if (a.strategy) parts.push(a.strategy);
  if (a.interval) parts.push(a.interval);
  if (a.proposed?.symbol) parts.push(`拟议 ${[a.proposed.side, a.proposed.quantity, a.proposed.symbol].filter((x) => x !== undefined).join(" ")}`);
  if (Array.isArray(a.positions)) parts.push(`持仓 ${a.positions.map((x: any) => `${x.symbol} ${x.quantity}`).join(", ") || "无"}`);
  else if (a.portfolio_file || (a.account === undefined && (a.proposed || a.positions === undefined) && !main)) parts.push(`持仓文件 ${a.portfolio_file ?? "portfolio.json"}`);
  return parts.join("; ");
}

/** Extract the final answer and the tool calls from pi's `--mode json` event stream. */
export function parseWorkerEvents(stdout: string, backtestBrief?: string): { report: string; toolCalls: string[]; error?: string } {
  let report = "";
  const receipts: { plan: unknown; text: string }[] = [];
  let error: string | undefined;
  const toolCalls: string[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    let ev: any;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === "tool_execution_start") {
      toolCalls.push(`${ev.toolName}(${describeArgs(ev.args ?? {})})`);
    }
    if (backtestBrief !== undefined && ev.type === "tool_execution_end" && ev.toolName === "bt_backtest" && ev.isError === false) {
      const part = ev.result?.content?.[0];
      receipts.push({ plan: ev.result?.details?.plan, text: part?.type === "text" && typeof part.text === "string" ? part.text.trim() : "" });
    }
    if (ev.type === "agent_end") {
      const msgs: any[] = ev.messages ?? [];
      const lastAssistant = [...msgs].reverse().find((m) => m.role === "assistant");
      error = lastAssistant?.stopReason === "error" ? String(lastAssistant.errorMessage ?? "模型调用出错") : undefined;
      report = (lastAssistant?.content ?? [])
        .filter((c: any) => c.type === "text")
        .map((c: any) => c.text)
        .join("\n")
        .trim();
    }
  }
  if (backtestBrief !== undefined && report && !error) {
    const lines = backtestBrief.split("\n").map(line => line.trim()).filter(line => line.startsWith("BT_PLAN "));
    let plan: unknown;
    if (lines.length === 1) {
      try { plan = JSON.parse(lines[0].slice(8)); } catch { /* Invalid briefs cannot support a verdict. */ }
    }
    const receipt = receipts[0];
    if (plan && typeof plan === "object" && receipts.length === 1 && receipt.text && isDeepStrictEqual(plan, receipt.plan)) {
      report = `## 已核对 BT_PLAN 的工具原文\n${receipt.text}\n\n## 验证师解读（以工具原文为准）\n${report}`;
    } else {
      const reason = !plan || typeof plan !== "object" ? "任务书缺少唯一有效的 BT_PLAN"
        : !receipts.length ? "未收到成功的工具回执"
        : receipts.length > 1 ? "同一任务有多次成功回测"
        : "回测内容为空或实际规则和 BT_PLAN 不一致";
      report = `无法验证：${reason}。不得据此评价方案。`;
    }
  }
  return { report, toolCalls, error };
}

/** Live progress of a committee meeting, for the dashboard. */
export type CommitteeEvent =
  | { kind: "start"; index: number; task: Task }
  | { kind: "tool"; index: number; task: Task; call: string }
  | { kind: "writing"; index: number; task: Task }
  | { kind: "end"; index: number; task: Task; report: TaskReport };

/** Turn one line of a worker's JSON event stream into a dashboard event (or nothing). */
export function workerLineEvent(line: string, index: number, task: Task): CommitteeEvent | undefined {
  if (!line.startsWith("{")) return undefined;
  let ev: any;
  try {
    ev = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (ev.type === "tool_execution_start") return { kind: "tool", index, task, call: `${ev.toolName}(${describeArgs(ev.args ?? {})})` };
  if (ev.type === "message_update" && ev.assistantMessageEvent?.type === "text_delta") return { kind: "writing", index, task };
  return undefined;
}

/** Flags that keep a worker to its own domain tools. */
export function piPrompt(text: string) {
  return /^[-@]/.test(text) ? "任务内容\n" + text : text;
}

export const WORKER_FLAGS = ["--no-session", "--no-builtin-tools", "--no-mcp", "--no-skills", "--mode", "json"];

/** Ollama serves one request at a time here, so experts take turns; cloud models run up to 4 at once. */
export function defaultConcurrency(model: string | undefined, env: string | undefined = process.env.COMMITTEE_CONCURRENCY): number {
  const n = Number(env);
  if (env && Number.isInteger(n) && n >= 1) return Math.min(n, 8);
  return !model || model.startsWith("ollama/") ? 1 : 4;
}

/**
 * Tasks for the same expert stay in order, one after another (one dashboard card, one log
 * stream each); different experts run in parallel, at most `concurrency` at a time.
 */
export function expertChains(tasks: Task[]): number[][] {
  const byExpert = new Map<ExpertId, number[]>();
  tasks.forEach((t, i) => byExpert.set(t.expert, [...(byExpert.get(t.expert) ?? []), i]));
  return [...byExpert.values()];
}

export async function convene(
  tasks: Task[],
  opts: {
    cwd: string;
    signal?: AbortSignal;
    onProgress?: (text: string) => void;
    onEvent?: (e: CommitteeEvent) => void;
    checkOllama?: boolean;
    logDir?: string;
    /** "provider/id" the workers should use; undefined = the recipe's default (PI_MODEL, else pi's own default). */
    model?: string;
    /** How many experts may run at once (default 1). */
    concurrency?: number;
  },
): Promise<TaskReport[]> {
  if (!tasks.length) throw new Error("tasks 不能为空：至少给一位专家一份任务书");
  for (const t of tasks) {
    if (!(t.expert in EXPERTS)) throw new Error(`未知专家 ${t.expert}，可选：${EXPERT_IDS.join(", ")}`);
    if (!t.request?.trim()) throw new Error(`给 ${t.expert} 的任务书是空的`);
  }
  if (opts.model?.includes("anthropic/")) throw new Error(`不使用 anthropic/* 模型（在 pi 里按 Anthropic API 计费）：${opts.model}`);
  const usesOllama = !!opts.model?.startsWith("ollama/");
  if (usesOllama && opts.checkOllama !== false && !(await ollamaUp(opts.signal)))
    throw new Error("Ollama 没在运行，专家无法工作。请用户先启动 Ollama（ollama serve 或打开 Ollama.app）。");

  const just = process.env.COMMITTEE_JUST || "just";
  const timeoutMs = 1000 * Number(process.env.COMMITTEE_TIMEOUT_S || 900);
  const thinking = process.env.COMMITTEE_THINKING || "low";
  const env = opts.model ? { PI_MODEL: opts.model } : undefined;
  const results: (TaskReport | undefined)[] = new Array(tasks.length);
  let started = 0;

  const runOne = async (i: number) => {
    const task = tasks[i];
    const ex = EXPERTS[task.expert];
    opts.onProgress?.(`正在请${ex.name}分析（第 ${++started}/${tasks.length} 份任务书）…`);
    opts.onEvent?.({ kind: "start", index: i, task });
    const result = await runProcess(just, [ex.recipe, ...WORKER_FLAGS, "--thinking", thinking, "-p", piPrompt(task.request)], {
      cwd: opts.cwd,
      timeoutMs,
      signal: opts.signal,
      env,
      onLine: opts.onEvent
        ? (line) => {
            const e = workerLineEvent(line, i, task);
            if (e) opts.onEvent!(e);
          }
        : undefined,
    });
    const { report, toolCalls, error } = parseWorkerEvents(result.stdout, task.expert === "backtest" ? task.request : undefined);
    if (result.ok && (!report || error)) {
      result.ok = false;
      result.stderr += `\n专家进程正常退出，但没有产出最终答复。${error ? `模型错误：${error}` : ""}`;
    }
    let logFile: string | undefined;
    if (opts.logDir) {
      try {
        mkdirSync(opts.logDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        logFile = join(opts.logDir, `${stamp}-${i + 1}-${task.expert}.jsonl`);
        const processEvent = { type: "committee_process", code: result.code, timedOut: result.timedOut, aborted: result.aborted };
        writeFileSync(logFile, JSON.stringify({ type: "committee_task", task, model: opts.model ?? process.env.PI_MODEL ?? "" }) + "\n" + result.stdout + `\n${JSON.stringify(processEvent)}\n` + (result.stderr ? `${JSON.stringify({ type: "stderr", text: result.stderr })}\n` : ""));
      } catch {
        logFile = undefined; // logging is best effort; the report itself is still returned
      }
    }
    const done: TaskReport = { task, result, report, toolCalls, logFile };
    results[i] = done;
    opts.onEvent?.({ kind: "end", index: i, task, report: done });
  };

  const chains = expertChains(tasks);
  let nextChain = 0;
  const lane = async () => {
    while (nextChain < chains.length) {
      const chain = chains[nextChain++];
      for (const i of chain) {
        if (opts.signal?.aborted) return;
        await runOne(i);
      }
    }
  };
  const lanes = Math.max(1, Math.min(opts.concurrency ?? 1, chains.length));
  await Promise.all(Array.from({ length: lanes }, lane));
  return results.filter((r): r is TaskReport => r !== undefined); // in task order
}

export const REDTEAM_ATTACH_MAX = 60_000;

/**
 * The red-team brief, with the full reports of this question's earlier meetings appended by
 * the program (not retold by the PM). Failed reports and earlier red-team reports are left
 * out; the oldest are dropped first when the text gets too long for a local model.
 */
export function withReports(request: string, reports: TaskReport[], max = REDTEAM_ATTACH_MAX): string {
  const usable = reports.filter((r) => r.task.expert !== "redteam" && r.result.ok && r.report.trim());
  const head = "## 附件：专家报告原文（由投委会程序自动附上，未经 PM 转述）";
  if (!usable.length) return `${request}\n\n${head}\n（本轮还没有专家报告：只能审查方案本身，请在结论里说明。）`;
  const parts = usable.map((r) => `### ${EXPERTS[r.task.expert].name}（任务书：${briefTitle(r.task.request)}）\n\n${cleanReport(r.report)}`);
  let dropped = 0;
  while (parts.length > 1 && parts.join("\n\n").length > max) {
    parts.shift();
    dropped++;
  }
  return `${request}\n\n${head}\n${dropped ? `（较早的 ${dropped} 份报告因篇幅省略）\n` : ""}\n${parts.join("\n\n")}`;
}

export function statusText(result: ProcessResult): string {
  return result.ok ? "✅ 已交报告" : result.timedOut ? "⏱️ 超时" : result.aborted ? "⛔ 已取消" : `❌ 失败（退出码 ${result.code}）`;
}

export function formatReports(reports: TaskReport[]): string {
  const summary = reports
    .map(({ task, result }, i) => {
      const ex = EXPERTS[task.expert];
      const status = statusText(result);
      return `${i + 1}. ${ex.name}：${status}，用时 ${Math.round(result.ms / 1000)} 秒`;
    })
    .join("\n");
  const bodies = reports.map(({ task, result, report, toolCalls, logFile }, i) => {
    const ex = EXPERTS[task.expert];
    const body = result.ok
      ? cleanReport(report) || "（报告为空）"
      : `没有拿到报告。${result.timedOut ? "超过时限被中止。" : ""}\n错误输出（末尾）：\n${cleanReport(result.stderr).slice(-1500) || "无"}`;
    const calls = toolCalls.length ? toolCalls.join("、") : "无（报告里的数据没有工具来源，须谨慎对待）";
    return (
      `---\n## 报告 ${i + 1}：${ex.name}\n**任务书：**\n${task.request.trim()}\n\n` +
      `**数据来源（工具调用）：** ${calls}${logFile ? `\n**完整记录：** ${logFile}` : ""}\n\n**报告：**\n${body}`
    );
  });
  return `# 投委会专家报告\n${summary}\n\n各位专家独立完成，互相没有看到对方的报告。每份报告都列出了专家实际调用的工具：报告里的数字和事实必须能对应到这些工具；对不上的（例如新闻工具只有标题，报告却写了标题里没有的细节）当作未经核实。汇总时请引用并标明出处。\n\n${bodies.join("\n\n")}`;
}

// ============================================================================
// Dashboard state
// ============================================================================

/** Fresh dashboard state: the chair first, then every expert in roster order. */
export function initialMembers(): MemberState[] {
  const blank = { status: "idle" as const, toolCount: 0, activity: "", task: "", runs: 0 };
  return [
    { id: "chair", name: CHAIR.name, role: "主持", covers: CHAIR.covers, ...blank },
    ...EXPERT_IDS.map((id) => ({ id, name: EXPERTS[id].name, role: "专家" as const, covers: EXPERTS[id].covers.split("：")[0].split("；")[0], ...blank })),
  ];
}

/** Apply one committee event to the dashboard state. */
export function applyEvent(members: MemberState[], e: CommitteeEvent, now = Date.now()): void {
  const m = members.find((x) => x.id === e.task.expert);
  if (!m) return;
  if (e.kind === "start") {
    Object.assign(m, { status: "running", startedAt: now, toolCount: 0, activity: "读任务书…", task: briefTitle(e.task.request), runs: m.runs + 1 });
  } else if (e.kind === "tool") {
    m.toolCount++;
    m.activity = e.call;
  } else if (e.kind === "writing") {
    m.activity = "撰写报告…";
  } else {
    const r = e.report.result;
    m.status = r.ok ? "done" : r.timedOut ? "timeout" : r.aborted ? "cancelled" : "failed";
    m.lastMs = r.ms;
    m.startedAt = undefined;
    m.activity = r.ok ? `报告 ${e.report.report.length} 字 · ${seconds(r.ms)}` : statusText(r).replace(/^\S+\s/, "");
  }
}

// ============================================================================
// Registration
// ============================================================================

export default function committeeExtension(pi: ExtensionAPI) {
  registerCommittee(pi,false);
}

export function registerCommittee(pi: ExtensionAPI, researchOnly:boolean) {
  const available:readonly ExpertId[]=researchOnly?researchExperts:EXPERT_IDS;
  const members = initialMembers().filter(m=>m.id==="chair" || available.some(id=>id===m.id));
  // every report of this session; reports from runStart on belong to the current question
  const history: TaskReport[] = [];
  let runStart = 0;
  const chair = members[0];
  if(researchOnly) Object.assign(chair,{name:"研究经理",covers:"按证据派工、质检、交付 ATW 简报"});
  let gridCols: number | undefined;
  let ui: any; // ExtensionUIContext of the interactive session, if any
  let tui: any; // set when the widget is first rendered
  let ticker: ReturnType<typeof setInterval> | undefined;

  const refresh = () => {
    tui?.requestRender?.();
    const anyActive = members.some((m) => isActive(m.status));
    if (anyActive && !ticker) ticker = setInterval(() => tui?.requestRender?.(), 1000);
    if (!anyActive && ticker) {
      clearInterval(ticker);
      ticker = undefined;
    }
  };

  const showBoard = (ctx: any) => {
    ui = ctx.ui;
    ui.setWidget("investment-committee", (t: any, theme: any) => {
      tui = t;
      return { render: (width: number) => renderBoard(members, width, theme, { cols: gridCols }), invalidate() {} };
    });
    ui.setFooter((_t: any, theme: any) => ({
      invalidate() {},
      render(width: number): string[] {
        const model = ctx.model?.id ?? "无模型";
        const pct = ctx.getContextUsage?.()?.percent ?? 0;
        const filled = Math.max(0, Math.min(10, Math.round(pct / 10)));
        const left = theme.fg("dim", ` ${model}`) + theme.fg("muted", " · ") + theme.fg("accent", "投委会") + theme.fg("muted", " · ") + theme.fg("text", boardSummary(members));
        const right = theme.fg("dim", `上下文 [${"#".repeat(filled)}${"-".repeat(10 - filled)}] ${Math.round(pct)}% `);
        const pad = " ".repeat(Math.max(1, width - visibleWidth(left) - visibleWidth(right)));
        return [truncateToWidth(left + pad + right, width)];
      },
    }));
  };

  pi.on("session_start", async (_e, ctx) => {
    if (!ctx.hasUI) return;
    showBoard(ctx);
    const list = members.map((m) => `${m.role === "主持" ? "★" : "·"} ${m.name}（${m.role}）`).join("\n");
    ctx.ui.notify(`${researchOnly?"ATW 研究团队已就位，直接输入研究问题。":"投委会已就位："}\n${list}\n\n/experts           查看成员与状态\n/experts-grid <1-4> 设置专家看板列数`, "info");
  });
  pi.on("before_agent_start", async (e: any) => {
    runStart = history.length;
    if (e.messageType === "user" && typeof e.prompt === "string") chair.task = `问题：${briefTitle(e.prompt)}`;
  });
  pi.on("agent_start", async () => {
    Object.assign(chair, { status: "thinking", startedAt: Date.now(), toolCount: 0, activity: "阅读用户问题…", runs: chair.runs + 1 });
    refresh();
  });
  pi.on("tool_execution_start", async (e: any) => {
    if (e.toolName !== "convene_committee") return;
    chair.status = "waiting";
    chair.toolCount++;
    const names = ((e.args?.tasks ?? []) as Task[]).map((t) => EXPERTS[t.expert]?.name ?? t.expert);
    chair.activity = `召集：${names.join("、")}`;
    for (const t of (e.args?.tasks ?? []) as Task[]) {
      const m = members.find((x) => x.id === t.expert);
      if (m && m.status !== "running") Object.assign(m, { status: "idle", startedAt: undefined, toolCount: 0, activity: "排队中", task: briefTitle(t.request) });
    }
    refresh();
  });
  pi.on("tool_execution_end", async (e: any) => {
    if (e.toolName !== "convene_committee") return;
    chair.status = "thinking";
    chair.activity = "汇总专家报告…";
    refresh();
  });
  pi.on("agent_end", async () => {
    chair.lastMs = chair.startedAt !== undefined ? Date.now() - chair.startedAt : undefined;
    Object.assign(chair, { status: "answered", startedAt: undefined, activity: researchOnly?"本轮研究会话已结束":"已给出投委会决议" });
    refresh();
  });

  pi.registerCommand("experts", {
    description: "查看投委会成员（主持人和各位专家）及当前状态",
    handler: async (_args, ctx) => {
      const lines = members.map((m) => {
        const runs = m.role === "主持" ? `已主持 ${m.runs} 次` : `已出场 ${m.runs} 次`;
        return `${m.name}（${m.role}，${runs}）：${m.covers}`;
      });
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
  pi.registerCommand("experts-grid", {
    description: "设置专家看板列数：/experts-grid <1-4>",
    getArgumentCompletions: (prefix: string) => ["1", "2", "3", "4"].filter((n) => n.startsWith(prefix)).map((n) => ({ value: n, label: `${n} 列` })),
    handler: async (args, ctx) => {
      const n = parseInt(args?.trim() ?? "", 10);
      if (n >= 1 && n <= 4) {
        gridCols = n;
        ctx.ui.notify(`专家看板改为 ${n} 列`, "info");
        refresh();
      } else ctx.ui.notify("用法：/experts-grid <1-4>", "error");
    },
  });

  const roster = available.map((id) => `- ${id}：${EXPERTS[id].name} —— ${EXPERTS[id].covers}`).join("\n");
  pi.registerTool({
    name: "convene_committee",
    label: "召集投委会",
    description:
      "召集投资委员会：把任务书分别发给专家，每位专家用自己的工具和实时数据独立分析，返回全部报告。用本地 Ollama 模型时专家依次执行（每位约 1–3 分钟），用云端模型时最多 4 位同时执行；无论哪种，专家都互相看不到对方的结论。" +
      `\n专家名单：\n${roster}\n` +
      "一次调用可以发多份任务书（同一位专家也可以收多份，例如不同品种）。追问时再调用一次，并把需要的上下文写进新任务书——专家不记得之前的对话。",
    promptSnippet: "Send task briefs to expert workers (" + available.join(", ") + ") and get their independent reports",
    promptGuidelines: researchOnly ? ["只召集研究专家。正式评估、风控与反方审查由 ATW 另行执行。"] : [
      "Use convene_committee for any market or investment analysis; you have no other way to get prices, indicators, financials or news.",
      "In convene_committee task briefs, give each expert everything it needs (ticker, timeframe, purpose, position, risk limits): experts do not see the user's message or each other's reports.",
      "Before recommending any trade, send the drafted plan (symbol, side, entry, stop, quantity, account size, holdings) to the risk expert in a separate convene_committee call; its approved quantity is a ceiling.",
      "In that same call, also send the plan to the redteam expert. Write only the plan: the program appends this question's expert reports to its brief. Answer every objection in the decision.",
    ],
    parameters: Type.Object({
      tasks: Type.Array(
        Type.Object({
          expert: Type.Unsafe<ExpertId>({ type: "string", enum: available, description: "专家：" + available.join(" / ") }),
          request: Type.String({ description: "任务书：品种（代码）、周期、目的、当前持仓、风险约束、需要回答的具体问题、需要的输出" }),
        }),
        { minItems: 1, maxItems: 6, description: "任务书列表，按顺序执行" },
      ),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    async execute(_id, params, signal, onUpdate, ctx) {
      if (params.tasks.some(t=>!available.includes(t.expert))) throw Error("无权召集该角色");
      const root = projectDir(ctx.cwd);
      // the red team reviews the original reports of this question (or of the previous one,
      // when a follow-up convenes it directly)
      const basis = history.length > runStart ? history.slice(runStart) : history;
      const tasks = (params as { tasks: Task[] }).tasks.map((t) => (t.expert === "redteam" ? { ...t, request: withReports(t.request, basis) } : t));
      const progress = () =>
        onUpdate?.({
          content: [{ type: "text", text: boardSummary(members) }],
          details: { experts: tasks.map((t) => members.find((m) => m.id === t.expert)).filter(Boolean).map((m) => ({ ...m })) },
        });
      const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : process.env.PI_MODEL;
      const reports = await convene(tasks, {
        cwd: root,
        model,
        concurrency: defaultConcurrency(model),
        logDir: join(root, "committee-logs"),
        signal,
        onEvent: (e) => {
          applyEvent(members, e);
          refresh();
          if (e.kind !== "writing") progress();
        },
      });
      history.push(...reports);
      const text = formatReports(reports);
      const allFailed = reports.every((r) => !r.result.ok);
      const details = {
        reports: reports.map((r) => ({ name: EXPERTS[r.task.expert].name, ok: r.result.ok, status: statusText(r.result), ms: r.result.ms, tools: r.toolCalls.length })),
      };
      return { content: [{ type: "text", text }], details, ...(allFailed ? { isError: true } : {}) };
    },
    renderCall(args: any, theme: any) {
      const tasks: Task[] = args?.tasks ?? [];
      const names = tasks.map((t) => EXPERTS[t.expert]?.name ?? t.expert).join("、");
      const title = tasks[0] ? briefTitle(tasks[0].request) : "";
      return new Text(theme.fg("toolTitle", theme.bold("召集投委会 ")) + theme.fg("accent", names || "?") + (title ? theme.fg("dim", " — ") + theme.fg("muted", title) : ""), 0, 0);
    },
    renderResult(result: any, options: any, theme: any) {
      const d = result.details ?? {};
      if (options.isPartial) {
        const live = (d.experts ?? []) as MemberState[];
        const line = live.length
          ? live.map((m) => (m.status === "running" ? theme.fg("accent", `● ${m.name} 分析中`) : m.status === "done" ? theme.fg("success", `✓ ${m.name}`) : m.status === "idle" ? theme.fg("dim", `○ ${m.name} 排队`) : theme.fg("error", `✗ ${m.name}`))).join(theme.fg("dim", " · "))
          : theme.fg("accent", "● 专家工作中…");
        return new Text(line, 0, 0);
      }
      const reps = (d.reports ?? []) as { name: string; ok: boolean; status: string; ms: number; tools: number }[];
      if (!reps.length) {
        const c = result.content?.[0];
        return new Text(c?.type === "text" ? c.text : "", 0, 0);
      }
      const header = reps
        .map((r) => theme.fg(r.ok ? "success" : "error", `${r.ok ? "✓" : "✗"} ${r.name}`) + theme.fg("dim", ` ${seconds(r.ms)} · 工具 ${r.tools} 次`))
        .join(theme.fg("dim", " · "));
      if (!options.expanded) return new Text(header + theme.fg("dim", "（展开查看全部报告）"), 0, 0);
      const c = result.content?.[0];
      return new Text(header + "\n\n" + theme.fg("muted", c?.type === "text" ? c.text : ""), 0, 0);
    },
  });
}
