/**
 * report.ts — pi extension: saves every investment-committee decision as a PDF in reports/.
 *
 * After the portfolio manager answers, if the answer contains "投委会决议" (also
 * "投委会决议（更新）" in follow-ups), the question, time, model, the experts who took part and
 * the full answer are rendered with the finance-report-pdf skill
 * (skills/finance-report-pdf/scripts/md2pdf.py, via `uv run --with reportlab`).
 *
 * File name: reports/<mmddyy>-<short-description>-<hhmmss>.pdf (local time), e.g.
 * reports/120926-NVDA-现在不抄底-222642.pdf. The description is the ticker plus the recommendation.
 * Urgent reviews in market hours (COMMITTEE_SESSION=intraday, set by scripts/review.ts --intraday)
 * go to reports/intraday/<mmddyy>-盘中-<ticker>-<recommendation>-<hhmmss>.pdf, titled 投委会盘中决议.
 *
 * On by default; /report off|on|status (per session). COMMITTEE_REPORT=off starts it off.
 * Works in interactive and -p mode. A failed render is reported, never thrown.
 * Every decision is also recorded in the decision journal (journal.ts), PDF on or off.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { recordDecision } from "./journal";
import { finalAnswer } from "./voice";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Words that look like tickers but are not. */
const NOT_TICKERS = new Set(
  "ATR ETF USD USDT EPS CEO CFO SEC RSI MACD EMA SMA VIX FOMC CPI UTC GMT ET PE PEG ROE FCF OK AI AND THE FOR NYSE NASDAQ IPO GDP YOY QOQ TTM API PDF CNBC WSJ BBC FBI DOJ FTC EU US UK VAR VWAP OBV ADX KDJ BOLL ATH ESG".split(" "),
);

/** The ticker the decision is about: first one in the question, else the most frequent in the answer. */
export function findTicker(question: string, answer: string): string | undefined {
  const re = /\b([A-Z]{2,5}(?:USDT|-USD)?|\d{4}\.HK)\b/g;
  const pick = (text: string) => [...text.matchAll(re)].map((m) => m[1]).filter((t) => !NOT_TICKERS.has(t));
  const q = pick(question);
  if (q.length) return q[0];
  const counts = new Map<string, number>();
  for (const t of pick(answer)) counts.set(t, (counts.get(t) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
}

/** The recommendation in a few words: "等待条件", "现在不抄底", "分批买入". */
export function findRecommendation(answer: string): string | undefined {
  const m =
    answer.match(/建议\s*[：:]\s*\**\s*([^，。,；;（(*—\n|]+)/) ?? // 建议：等待条件（不现在做）
    answer.match(/投委会决议(?:[（(]更新[）)])?\s*[：:]\s*\**\s*([^，。,；;（(*—\n|]+)/) ?? // ## 投委会决议：现在不抄底，先观望
    answer.match(/#+\s*投委会决议[^\n]*\n+\s*\**\s*[A-Z][A-Z0-9.\-]{0,9}\s*[：:]\s*\**\s*([^，。,；;（(*—\n|]+)/); // ## 投委会决议 \n **MSFT：观望，…**
  const text = m?.[1]?.replace(/\s+/g, "").trim();
  return text ? [...text].slice(0, 10).join("") : undefined;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** reports/<mmddyy>-<short-description>-<hhmmss>.pdf, local time. */
export function reportName(question: string, answer: string, when: Date, intraday = false): string {
  const desc = [intraday ? "盘中" : "", findTicker(question, answer), findRecommendation(answer) ?? "投委会决议"]
    .filter(Boolean)
    .join("-")
    .replace(/[\\/:*?"<>|\s]+/g, "-");
  const date = `${pad(when.getMonth() + 1)}${pad(when.getDate())}${pad(when.getFullYear() % 100)}`;
  const time = `${pad(when.getHours())}${pad(when.getMinutes())}${pad(when.getSeconds())}`;
  return `${date}-${desc}-${time}.pdf`;
}

export interface Attendance {
  name: string;
  ok: boolean;
  status: string;
  ms: number;
  tools: number;
}

/** Experts who took part in this run, from the convene_committee tool results. */
export function attendance(messages: any[]): Attendance[] {
  return (messages ?? [])
    .filter((m) => m?.role === "toolResult" && m.toolName === "convene_committee")
    .flatMap((m) => (m.details?.reports ?? []) as Attendance[]);
}

/** The last user prompt of the run. */
export function lastQuestion(messages: any[]): string {
  const m = [...(messages ?? [])].reverse().find((x) => x?.role === "user");
  if (!m) return "";
  return typeof m.content === "string" ? m.content : (m.content ?? []).filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n");
}

const cell = (s: string) => s.replace(/\|/g, "／").replace(/\s*\n\s*/g, " ").trim();
const stamp = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

export function reportMarkdown(o: { question: string; answer: string; model: string; when: Date; experts: Attendance[] }): string {
  const experts = o.experts.length
    ? o.experts.map((x) => `${x.name} ${x.ok ? "√" : "×"} ${Math.round(x.ms / 1000)}秒 · 工具 ${x.tools} 次`).join("；")
    : "本轮没有召集专家（沿用之前的报告）";
  const meta = [
    "|  |  |",
    "|---|---|",
    `| 问题 | ${cell(o.question) || "（无）"} |`,
    `| 时间 | ${stamp(o.when)} |`,
    `| 模型 | ${cell(o.model)} |`,
    `| 参会专家 | ${cell(experts)} |`,
  ].join("\n");
  return `${meta}\n\n${o.answer.trim()}\n`;
}

function run(cmd: string, args: string[], cwd: string): Promise<string> {
  return new Promise((done, fail) => {
    const p = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", fail);
    p.on("close", (code) => (code === 0 ? done(out.trim()) : fail(new Error(err.trim().split("\n").slice(-3).join(" ") || `退出码 ${code}`))));
  });
}

/** Renders the report; returns the PDF path. */
export async function saveReport(o: { question: string; answer: string; model: string; when: Date; experts: Attendance[]; dir?: string; intraday?: boolean }): Promise<string> {
  const dir = o.dir ?? join(ROOT, "reports", ...(o.intraday ? ["intraday"] : []));
  mkdirSync(dir, { recursive: true });
  const out = join(dir, reportName(o.question, o.answer, o.when, o.intraday));
  const tmp = mkdtempSync(join(tmpdir(), "committee-report-"));
  const md = join(tmp, "report.md");
  writeFileSync(md, reportMarkdown(o));
  const ticker = findTicker(o.question, o.answer);
  const updated = /投委会决议[（(]更新[）)]/.test(o.answer);
  await run(
    "uv",
    [
      "run", "--quiet", "--with", "reportlab", "python", join(ROOT, "skills/finance-report-pdf/scripts/md2pdf.py"), md, out,
      "--title", `${o.intraday ? "投委会盘中决议" : updated ? "投委会决议（更新）" : "投委会决议"}${ticker ? ` · ${ticker}` : ""}`,
      "--meta", `${stamp(o.when)} · ${o.model}`,
      "--footer", `圆桌派 Roundtable Pi · ${stamp(o.when)}`,
      "--logo", join(ROOT, "assets/logo/roundtable-pi.png"),
    ],
    ROOT,
  );
  return out;
}

export default function reportExtension(pi: ExtensionAPI) {
  let enabled = process.env.COMMITTEE_REPORT !== "off";
  let ui: any;

  pi.on("session_start", async (_e, ctx) => {
    if (ctx.hasUI) ui = ctx.ui;
  });

  pi.on("agent_end", async (e: any, ctx: any) => {
    const answer = finalAnswer(e.messages);
    if (!answer.includes("投委会决议")) return;
    const say = (msg: string, level: "info" | "warning") => (ui ? ui.notify(msg, level) : process.stderr.write(msg + "\n"));
    const model = ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : process.env.PI_MODEL ?? "未知模型";
    const question = lastQuestion(e.messages);
    const when = new Date();
    let rel: string | undefined;
    if (enabled) {
      try {
        // awaited so -p runs don't exit before the PDF is written (takes about a second)
        const path = await saveReport({ question, answer, model, when, experts: attendance(e.messages), intraday: process.env.COMMITTEE_SESSION === "intraday" });
        rel = path.startsWith(ROOT + "/") ? path.slice(ROOT.length + 1) : path;
        say(`投委会报告已保存：${rel}`, "info");
      } catch (err) {
        say(`投委会报告生成失败：${(err as Error).message}（/report off 可关闭）`, "warning");
      }
    }
    // the decision journal (journal.ts) is kept whether or not PDFs are on
    try {
      const symbol = findTicker(question, answer);
      if (!symbol) return;
      const entry = recordDecision({ symbol, recommendation: findRecommendation(answer), question, answer, when, report: rel, model });
      say(
        `已记入决议台账 #${entry.id}（${entry.symbol}）：` +
          (entry.triggers.length ? `${entry.triggers.length} 个复查条件，${entry.expires} 后作废` : "没有程序能检查的复查条件") +
          (entry.unparsed.length ? `；${entry.unparsed.length} 行无法解析，见 /journal` : ""),
        "info",
      );
    } catch (err) {
      say(`决议台账没有记上：${(err as Error).message}`, "warning");
    }
  });

  pi.registerCommand("report", {
    description: "投委会决议自动存为 PDF：/report on | off | status",
    getArgumentCompletions: (prefix: string) => ["on", "off", "status"].filter((x) => x.startsWith(prefix)).map((x) => ({ value: x, label: x })),
    handler: async (args, ctx) => {
      const cmd = (args ?? "").trim() || "status";
      if (cmd === "on") enabled = true;
      else if (cmd === "off") enabled = false;
      else if (cmd !== "status") return ctx.ui.notify("用法：/report on | off | status", "error");
      ctx.ui.notify(
        `PDF 报告：${enabled ? "开启" : "关闭"}（只对本次会话有效；COMMITTEE_REPORT=off 可默认关闭）\n` +
          `位置：reports/<月日年>-<代码-建议>-<时分秒>.pdf，例如 reports/120926-NVDA-现在不抄底-222642.pdf\n` +
          `内容：问题、时间、模型、参会专家和 PM 的完整答复（含决议更新）。`,
        "info",
      );
    },
  });
}
