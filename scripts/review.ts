/**
 * review.ts — run the investment committee without the UI: one question in, a decision out.
 *
 *   just review --atw NVDA -q "待评估方案"    resumable single-stock evaluation; may end without a proposal
 *   just review --atw --resume RUN_ID       continue with the saved model and checkpoints
 *   just review NVDA                       default question, pi's own default model
 *   just review NVDA AAPL                  one committee per symbol, one after another
 *   just review ollama NVDA                another model alias (ollama | deepseek | openai)
 *   just review NVDA -q "财报前要不要减仓？"  your own question
 *   just review NVDA --context "收盘站上 701.45（上次决议的复查条件）"
 *   just review NVDA --intraday --context "…"   urgent review in market hours (scripts/intraday.ts):
 *                                               a smaller committee, the report in reports/intraday/
 *
 * Each run: the PM convenes the experts as usual (no questions back: nobody is there to
 * answer), the PDF lands in reports/ (report.ts), the decision is printed, spoken
 * (COMMITTEE_VOICE=off to mute) and shown as a macOS notification (COMMITTEE_NOTIFY=off), led by
 * what changed against the symbol's previous decision. --quiet-if-same (used by the watcher):
 * no notification and no voice when the stance did not change; it is still recorded and logged.
 *
 * Model: pi's own default (~/.pi/agent/settings.json), like every other recipe. A model alias
 * first, or REVIEW_MODEL=<alias>, picks another; pi-run refuses anthropic/* models, pi's default
 * included. Unattended runs (schedule, watch, intraday) spend whatever that default costs.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { finalAnswer, speechText } from "../extensions/voice";
import { findRecommendation } from "../extensions/report";
import { decisionChange, loadJournal, type Entry } from "../extensions/journal";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ALIASES = ["ollama", "deepseek", "openai"];
const TIMEOUT_MS = Number(process.env.REVIEW_TIMEOUT_S ?? 1800) * 1000;

// ============================================================================
// Pure helpers (exported for tests)
// ============================================================================

export interface ReviewArgs {
  model: string; // a pi-run alias; "" = pi's own default
  symbols: string[];
  question?: string;
  context?: string;
  quietIfSame?: boolean;
  intraday?: boolean;
}

export function parseArgs(argv: string[], env = process.env): ReviewArgs {
  const a = [...argv];
  let model = env.REVIEW_MODEL || "";
  if (model && !ALIASES.includes(model)) throw new Error(`REVIEW_MODEL 只能是 ${ALIASES.join(" / ")}，现在是 ${model}`);
  if (ALIASES.includes(a[0])) model = a.shift()!;
  const symbols: string[] = [];
  let question: string | undefined;
  let context: string | undefined;
  let quietIfSame = false;
  let intraday = false;
  while (a.length) {
    const x = a.shift()!;
    if (x === "-q" || x === "--question") question = a.shift();
    else if (x === "--context") context = a.shift();
    else if (x === "--quiet-if-same") quietIfSame = true;
    else if (x === "--intraday") intraday = true;
    else if (x.startsWith("-")) throw new Error(`不认识的选项：${x}`);
    else symbols.push(...x.split(/[\s,，]+/).filter(Boolean).map((s) => s.toUpperCase()));
  }
  if (!symbols.length) throw new Error('用法：just review [ollama|deepseek|openai] 代码… [-q "问题"] [--context "背景"]');
  return { model, symbols, question, context, ...(quietIfSame ? { quietIfSame } : {}), ...(intraday ? { intraday } : {}) };
}

export const INTRADAY_TAG = "【盘中紧急复查】";

export function buildPrompt(symbol: string, question?: string, context?: string, intraday = false): string {
  return [
    `【无人值守复查】${intraday ? INTRADAY_TAG : ""}${question ?? `${symbol} 现在应该怎么做？新开仓、持有、减仓还是观望？给出执行计划，或者什么条件下再复查。`}`,
    `代码：${symbol}`,
    ...(context ? [`背景：${context}`] : []),
    `代码 ${symbol} 是用户自己给的，专家工具查到的公司就是它，不要质疑或要求核实证券身份。没有 portfolio.json 就是空仓。`,
    ...(intraday
      ? [
          "这是盘中紧急复查：现在美股还在交易，价格已经越过上次决议的线。时间要紧，只召集风险经理、技术分析师和新闻分析师（查今天为什么动），其余专家这次不召集。",
          "专家工具里的日线只到昨天收盘，今天的价格以背景里的盘中报价为准（可能延迟约 15 分钟），不要把它当成收盘价。建议要能在今天收盘前执行，或者明确写“等收盘确认”。复查条件照常写，收盘后的检查会接着判断。",
        ]
      : []),
    "这是自动运行，没有人能回答你的问题：不要反问。缺少的信息（账户规模、持仓、期限）按合理默认处理——风险经理会读 portfolio.json，没有的话按 10 万美元空仓、单笔风险 1%、持有几周——并在答复里写明假设。按正常流程开会，最后必须给出“## 投委会决议”。",
  ].join("\n");
}

export interface RunResult {
  answer: string;
  experts: string[];
  report?: string;
  journal?: string; // "已记入决议台账 #3（NVDA）：…" from report.ts
}

/** pi --mode json output → the final answer and who was convened. */
export function readEvents(stdout: string): Omit<RunResult, "report"> {
  let answer = "";
  const experts: string[] = [];
  for (const line of stdout.split("\n")) {
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type === "tool_execution_start" && e.toolName === "convene_committee")
      for (const t of e.args?.tasks ?? []) if (t?.expert && !experts.includes(t.expert)) experts.push(t.expert);
    if (e.type === "agent_end") answer = finalAnswer(e.messages ?? []);
  }
  return { answer, experts };
}

// ============================================================================
// Running
// ============================================================================

function runCommittee(args: ReviewArgs, symbol: string): Promise<RunResult & { code: number; stderr: string }> {
  const piArgs = ["pi-pm", ...(args.model ? [args.model] : []), "--no-session", "--mode", "json", "-p", buildPrompt(symbol, args.question, args.context, args.intraday)];
  return new Promise((done) => {
    // COMMITTEE_SESSION=intraday: report.ts files the PDF under reports/intraday/
    const env = args.intraday ? { ...process.env, COMMITTEE_SESSION: "intraday" } : process.env;
    const p = spawn("just", piArgs, { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    const timer = setTimeout(() => p.kill("SIGTERM"), TIMEOUT_MS);
    p.on("close", (code) => {
      clearTimeout(timer);
      const report = err.match(/投委会报告已保存：(\S+)/)?.[1];
      const journal = err.match(/(?:已记入决议台账|决议台账没有记上)[^\n]*/)?.[0];
      done({ ...readEvents(out), report, journal, code: code ?? 1, stderr: err });
    });
  });
}

function speak(text: string) {
  if (process.env.COMMITTEE_VOICE === "off" || process.platform !== "darwin" || !text) return;
  const dir = mkdtempSync(join(tmpdir(), "review-voice-"));
  writeFileSync(join(dir, "t.txt"), text);
  const voice = process.env.COMMITTEE_VOICE_NAME || "zh-CN-XiaoxiaoNeural";
  const tts = spawnSync("edge-tts", ["--voice", voice, "--file", join(dir, "t.txt"), "--write-media", join(dir, "t.mp3")], { stdio: "ignore" });
  if (tts.status === 0) spawnSync("afplay", [join(dir, "t.mp3")], { stdio: "ignore" });
}

function notify(title: string, body: string) {
  if (process.env.COMMITTEE_NOTIFY === "off" || process.platform !== "darwin") return;
  const q = (s: string) => JSON.stringify(s.slice(0, 200)); // AppleScript string literal
  spawnSync("osascript", ["-e", `display notification ${q(body)} with title ${q(title)}`], { stdio: "ignore" });
}

if (import.meta.main) {
  if (process.argv[2] === "--atw") {
    const { runAtwReviewCli } = await import("../extensions/atw-review");
    process.exitCode = await runAtwReviewCli(process.argv.slice(3), process.cwd());
  } else {
    process.exit(await runLegacyReview());
  }
}

async function runLegacyReview(): Promise<number> {
  let args: ReviewArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
  let failed = 0;
  for (const symbol of args.symbols) {
    const t0 = Date.now();
    const latest = (): Entry | undefined => loadJournal().filter((e) => e.symbol === symbol).at(-1);
    const before = latest();
    console.log(`\n━━ 投委会复查：${symbol}（模型 ${args.model || "pi 默认"}，开始于 ${new Date().toLocaleTimeString("zh-CN", { hour12: false })}）`);
    const r = await runCommittee(args, symbol);
    const secs = Math.round((Date.now() - t0) / 1000);
    if (!r.answer) {
      failed++;
      console.log(`❌ ${symbol}：没有得到答复（退出码 ${r.code}，${secs} 秒）\n${r.stderr.trim().split("\n").slice(-5).join("\n")}`);
      notify(`投委会 ${symbol}`, "复查没有完成，详情见终端输出");
      continue;
    }
    console.log(r.answer);
    console.log(`\n—— 用时 ${secs} 秒 · 参会：${r.experts.join("、") || "（未召集专家）"}${r.report ? ` · 报告 ${r.report}` : " · 没有生成报告（答复里没有“投委会决议”）"}`);
    if (r.journal) console.log(`—— ${r.journal}`);
    const rec = findRecommendation(r.answer);
    const after = latest();
    const change = after && after.id !== before?.id ? decisionChange(before, after) : undefined;
    if (change) console.log(`—— 和上次比：${change.text}`);
    if (args.quietIfSame && change && !change.changed) {
      console.log("—— 建议没有变，不发通知、不播报（已记入台账）");
      continue;
    }
    notify(`投委会${args.intraday ? "（盘中）" : ""} ${symbol}${change?.changed ? "：建议变了" : ""}`, change?.text ?? rec ?? (r.answer.includes("投委会决议") ? "已出决议，见报告" : "已答复，没有决议"));
    speak(speechText(r.answer));
  }
  return failed ? 1 : 0;
}
