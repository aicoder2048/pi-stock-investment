/**
 * journal.ts — pi extension: the decision journal (journal/decisions.json).
 *
 * Every committee decision ("## 投委会决议") is recorded with its review conditions, which the
 * PM writes as a fenced block at the end of the decision:
 *
 *   ```复查条件
 *   收盘 > 745
 *   收盘 < 686.75
 *   日期 >= 2026-12-11 且 收盘 > 701.45   # CPI 公布后站上 701.45
 *   QQQ 收盘 > 701.45
 *   到期 2027-01-08
 *   ```
 *
 * Lines are alternatives (any one triggers a review); "且" joins conditions that must all hold.
 * A line triggers when it turns true (false on the day before), so a line already true when the
 * decision was made — "收盘 < 150" with the stock at 133 — does not fire at once.
 * Only conditions a program can decide are allowed: closes above / below a price, on or after
 * a date; judgement calls (a MACD divergence) stay in the prose. No expiry → 30 days.
 * A new decision on the same symbol supersedes its open items. The watcher (next step) reads
 * open items; /journal lists and closes them. report.ts records each decision (with its PDF).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { dataKey, ROOT } from "./market-data";
import { nextTradingDay } from "./market-hours";

export const DEFAULT_EXPIRY_DAYS = 30;

// ============================================================================
// Conditions
// ============================================================================

export type Op = ">" | ">=" | "<" | "<=";
/** A price line. `intraday`: "盘中 < 330", met when the session's low (or high) crosses it, checked every hour
 *  while the market is open; otherwise "收盘 < 344", met by the daily close, checked after the close. */
export type Condition = { kind: "close"; symbol: string; op: Op; value: number; intraday?: true } | { kind: "date"; op: ">=" | ">"; value: string };

export interface Trigger {
  text: string; // the line as written, without the comment
  label?: string; // the comment after #
  all: Condition[]; // every one must hold
}

export interface Parsed {
  found: boolean; // the answer had a 复查条件 block
  triggers: Trigger[];
  expires?: string;
  unparsed: string[];
}

const OPS: Record<string, Op> = { ">": ">", ">=": ">=", "≥": ">=", "<": "<", "<=": "<=", "≤": "<=", "＞": ">", "＜": "<" };

function parseCondition(s: string, symbol: string): Condition | undefined {
  const t = s.trim();
  let m = t.match(/^(?:([A-Za-z][A-Za-z0-9.^-]*)\s*)?(收盘(?:价)?|盘中)\s*(>=|<=|≥|≤|>|<|＞|＜)\s*\$?([\d,]+(?:\.\d+)?)$/);
  if (m)
    return { kind: "close", symbol: (m[1] ?? symbol).toUpperCase(), op: OPS[m[3]], value: Number(m[4].replace(/,/g, "")), ...(m[2] === "盘中" ? { intraday: true as const } : {}) };
  m = t.match(/^日期\s*(>=|≥|>|＞)\s*(\d{4}-\d{2}-\d{2})$/);
  if (m) return { kind: "date", op: OPS[m[1]] === ">" ? ">" : ">=", value: m[2] };
  return undefined;
}

/** The ```复查条件 block of a decision (the last one, if a follow-up repeated it). */
export function parseConditions(answer: string, symbol: string): Parsed {
  const blocks = [...answer.matchAll(/(```|~~~)\s*复查条件[^\n]*\n([\s\S]*?)\1/g)];
  const out: Parsed = { found: blocks.length > 0, triggers: [], unparsed: [] };
  if (!out.found) return out;
  for (const raw of blocks[blocks.length - 1][2].split("\n")) {
    const line = raw.replace(/^\s*[-*•]\s*/, "").trim();
    if (!line) continue;
    const [body, ...comment] = line.split(/\s+#\s*/);
    const label = comment.join(" # ").trim() || undefined;
    const exp = body.match(/^(?:到期|作废|有效期至)\s*[:：]?\s*(\d{4}-\d{2}-\d{2})$/);
    if (exp) {
      out.expires = exp[1];
      continue;
    }
    const parts = body.split(/\s*(?:且|并且|AND|and|&&)\s*/);
    const all = parts.map((p) => parseCondition(p, symbol));
    if (all.every(Boolean)) out.triggers.push({ text: body.trim(), label, all: all as Condition[] });
    else out.unparsed.push(line);
  }
  return out;
}

/** The earliest review date for a decision made at `when`: the first trading day after its US Eastern
 *  date (crypto: the next day), so a review always has at least one new session to look at. */
export function earliestReview(when: Date, crypto = false): string {
  const et = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(when);
  return crypto ? new Date(Date.parse(et + "T12:00:00Z") + 86_400_000).toISOString().slice(0, 10) : nextTradingDay(et);
}

/** Moves date conditions earlier than `earliest` to it (the PM sometimes writes the decision's own day). */
export function clampDates(triggers: Trigger[], earliest: string): Trigger[] {
  const prev = new Date(Date.parse(earliest + "T12:00:00Z") - 86_400_000).toISOString().slice(0, 10);
  return triggers.map((t) => {
    const early = t.all.filter((c) => c.kind === "date" && (c.op === ">=" ? c.value < earliest : c.value < prev));
    if (!early.length) return t;
    const was = early.map((c) => c.value).join("、");
    return {
      text: t.text.replace(/日期\s*(?:>=|≥|>|＞)\s*\d{4}-\d{2}-\d{2}/g, (m) => (early.some((c) => m.endsWith(c.value as string)) ? `日期 >= ${earliest}` : m)),
      label: `${t.label ? t.label + "；" : ""}原定 ${was}，顺延到最早复查日 ${earliest}`,
      all: t.all.map((c) => (early.includes(c) ? { kind: "date" as const, op: ">=" as const, value: earliest } : c)),
    };
  });
}

const describeOp: Record<Op, string> = { ">": "高于", ">=": "不低于", "<": "低于", "<=": "不高于" };

export function describe(c: Condition): string {
  return c.kind === "close" ? `${c.symbol} ${c.intraday ? "盘中" : "收盘"}${describeOp[c.op]} ${c.value}` : `${c.op === ">" ? "晚于" : "到了"} ${c.value}`;
}

// ============================================================================
// Store
// ============================================================================

export type Status = "open" | "noted" | "triggered" | "expired" | "superseded" | "closed";

export interface Entry {
  id: number;
  created: string; // ISO time
  symbol: string;
  recommendation?: string;
  question: string;
  plan?: string; // the decision's 执行计划 section, for the next review's context
  report?: string;
  model?: string;
  triggers: Trigger[];
  unparsed: string[];
  expires: string; // YYYY-MM-DD
  status: Status;
  updated?: string;
  note?: string; // why it was closed / what triggered it
}

export const journalFile = (root = ROOT) => join(root, "journal", "decisions.json");

export function loadJournal(root = ROOT): Entry[] {
  const f = journalFile(root);
  return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as Entry[]) : [];
}

export function saveJournal(entries: Entry[], root = ROOT): void {
  const f = journalFile(root);
  mkdirSync(dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(entries, null, 2) + "\n");
  renameSync(tmp, f);
}

const day = (d: Date) => d.toISOString().slice(0, 10);

/** The "## 执行计划" section of a decision, shortened. */
export function planOf(answer: string, max = 1500): string | undefined {
  const m = answer.match(/^#{1,4}\s*执行计划[^\n]*\n([\s\S]*?)(?=^#{1,4}\s|^```|^~~~|(?![\s\S]))/m);
  const t = m?.[1].trim();
  return t ? (t.length > max ? t.slice(0, max) + "……" : t) : undefined;
}

/** Record a decision. If it has a 复查条件 block, open items of the same symbol are superseded;
 *  without one (a follow-up that forgot it) they are kept. */
export function recordDecision(
  o: { symbol: string; recommendation?: string; question: string; answer: string; when: Date; report?: string; model?: string },
  root = ROOT,
): Entry {
  const symbol = o.symbol.toUpperCase();
  const p = parseConditions(o.answer, symbol);
  p.triggers = clampDates(p.triggers, earliestReview(o.when, dataKey(symbol).source === "binance"));
  const entries = loadJournal(root);
  const now = o.when.toISOString();
  if (p.found)
    for (const e of entries)
      if (e.symbol === symbol && (e.status === "open" || e.status === "noted")) Object.assign(e, { status: "superseded", updated: now, note: "同一代码有了新决议" });
  const entry: Entry = {
    id: entries.reduce((m, e) => Math.max(m, e.id), 0) + 1,
    created: now,
    symbol,
    recommendation: o.recommendation,
    question: o.question.slice(0, 300),
    plan: planOf(o.answer),
    report: o.report,
    model: o.model,
    triggers: p.triggers,
    unparsed: p.unparsed,
    expires: p.expires ?? day(new Date(o.when.getTime() + DEFAULT_EXPIRY_DAYS * 86_400_000)),
    status: p.triggers.length ? "open" : "noted",
  };
  entries.push(entry);
  saveJournal(entries, root);
  return entry;
}

export function closeEntry(id: number, note: string, root = ROOT, status: Status = "closed"): Entry | undefined {
  const entries = loadJournal(root);
  const e = entries.find((x) => x.id === id);
  if (!e) return undefined;
  Object.assign(e, { status, updated: new Date().toISOString(), note });
  saveJournal(entries, root);
  return e;
}

const STATUS_NAME: Record<Status, string> = {
  open: "等待复查条件",
  noted: "已记录（没有复查条件）",
  triggered: "已触发",
  expired: "已过期",
  superseded: "被新决议取代",
  closed: "已手动关闭",
};

export function formatEntry(e: Entry): string {
  const head = `#${e.id} ${e.symbol} · ${e.recommendation ?? "（无建议摘要）"} · ${e.created.slice(0, 10)} · ${STATUS_NAME[e.status]}${e.note ? `（${e.note}）` : ""}`;
  const lines = [
    ...e.triggers.map((t) => `  - 触发：${t.all.map(describe).join(" 且 ")}${t.label ? `（${t.label}）` : ""}`),
    ...e.unparsed.map((u) => `  - 无法解析（只能人工看）：${u}`),
  ];
  if (e.status === "open") lines.push(`  - ${e.expires} 后作废`);
  if (e.report) lines.push(`  - 报告：${e.report}`);
  return [head, ...lines].join("\n");
}

// ============================================================================
// Extension
// ============================================================================

export default function journalExtension(pi: ExtensionAPI) {
  pi.registerCommand("journal", {
    description: "决议台账：/journal（未结事项）| all（全部）| close 编号 [原因]",
    getArgumentCompletions: (prefix: string) => ["all", "close"].filter((x) => x.startsWith(prefix)).map((x) => ({ value: x, label: x })),
    handler: async (args, ctx) => {
      const [cmd = "", ...rest] = (args ?? "").trim().split(/\s+/).filter(Boolean);
      if (cmd === "close") {
        const id = Number(rest[0]);
        const e = Number.isInteger(id) ? closeEntry(id, rest.slice(1).join(" ") || "手动关闭") : undefined;
        return ctx.ui.notify(e ? `已关闭：\n${formatEntry(e)}` : "用法：/journal close 编号 [原因]（编号见 /journal）", e ? "info" : "error");
      }
      if (cmd && cmd !== "all") return ctx.ui.notify("用法：/journal | /journal all | /journal close 编号 [原因]", "error");
      const all = loadJournal();
      const shown = cmd === "all" ? all.slice(-30) : all.filter((e) => e.status === "open");
      ctx.ui.notify(
        shown.length
          ? `${cmd === "all" ? "决议台账（最近 30 条）" : "未结的复查事项"}：\n\n${shown.map(formatEntry).join("\n\n")}`
          : cmd === "all"
            ? "决议台账是空的：投委会给出决议后会自动记录。"
            : "没有未结的复查事项。/journal all 查看全部记录。",
        "info",
      );
    },
  });
}

// ============================================================================
// What changed between two decisions
// ============================================================================

/** The direction of a recommendation: buy, reduce or wait. Undefined when the text does not say. */
export type Stance = "买入" | "减仓" | "观望";

export function stanceOf(rec?: string): Stance | undefined {
  if (!rec) return undefined;
  const t = rec.replace(/(?:不|别|暂不|先不|无需|不要)(?:买入?|抄底|加仓|建仓|追高|卖出?|减仓|清仓|做空)/g, "");
  if (/卖|减仓|清仓|做空|止盈|离场|回避|降低仓位|减持/.test(t)) return "减仓";
  if (/买|建仓|加仓|增持|做多|抄底|进场/.test(t)) return "买入";
  if (/观望|持有|等待|不动|空仓|维持|按兵/.test(t)) return "观望";
  return undefined;
}

/** A decision's price lines, low to high: "344.33 / 371.60". */
export function priceLines(e: Pick<Entry, "triggers">): string {
  const v = [...new Set(e.triggers.flatMap((t) => t.all.flatMap((c) => (c.kind === "close" ? [c.value] : []))))].sort((a, b) => a - b);
  return v.map((x) => x.toFixed(2)).join(" / ");
}

/** How a new decision differs from the one before it on the same symbol. `changed` = worth telling the user. */
export function decisionChange(prev: Entry | undefined, cur: Entry): { changed: boolean; text: string } {
  const b = stanceOf(cur.recommendation);
  if (!prev) return { changed: true, text: `首次决议：${b ?? cur.recommendation ?? "见报告"}` };
  const a = stanceOf(prev.recommendation);
  const lp = priceLines(prev), lc = priceLines(cur);
  const lines = lp && lc && lp !== lc ? `；价格线 ${lp} → ${lc}` : "";
  if (a && b && a === b) return { changed: false, text: `建议不变（${b}）${lines}` };
  if (a && b) return { changed: true, text: `建议变了：${a} → ${b}${lines}` };
  return { changed: true, text: `建议：${prev.recommendation ?? "?"} → ${cur.recommendation ?? "见报告"}（没法自动比较，请看报告）${lines}` };
}
