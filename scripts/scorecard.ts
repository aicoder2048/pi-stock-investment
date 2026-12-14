/**
 * scorecard.ts — did the committee's advice hold up? Every decision in the journal is checked
 * against what the price did afterwards, 5 and 20 trading days on. No model, only data/*.csv.
 *
 *   just scorecard        print the table; reports/scorecard.html is rewritten with the dashboard
 *
 * The starting price is the last close the committee could see. How a stance is judged
 * (stanceOf turns the free-text recommendation into one of three):
 *   买入  right when the price went up        减仓  right when it went down
 *   观望  right unless it went up by more than the band (3% over 5 days, 5% over 20): waiting
 *         cost nothing; a bigger rise was a missed move. 观望 assumes no position (positions are
 *         not known yet).
 * Left out: test entries ("测试…") and decisions replaced before their first session closed.
 */
import { THEME_CSS, THEME_HEAD, THEME_JS, THEME_SWITCH } from "./themes";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadJournal, stanceOf, type Entry, type Stance } from "../extensions/journal";
import { dataDir, dataKey, parseCsv, ROOT, type Row } from "../extensions/market-data";
import { eastern, firstUnseen } from "./watch";

export const HORIZONS = [5, 20] as const;
const BAND: Record<number, number> = { 5: 3, 20: 5 };

export interface Outcome { date: string; ret: number; spy?: number; verdict: "对" | "错" | "—"; note: string }
export interface Score {
  id: number;
  symbol: string;
  created: string;
  rec?: string;
  stance?: Stance;
  report?: string;
  ref?: { date: string; c: number };
  at: Record<number, Outcome | undefined>;
}

export function judge(stance: Stance | undefined, ret: number, band: number): Pick<Outcome, "verdict" | "note"> {
  const p = `${ret >= 0 ? "+" : "−"}${Math.abs(ret).toFixed(1)}%`;
  if (stance === "买入") return ret > 0 ? { verdict: "对", note: `涨了 ${p}` } : { verdict: "错", note: `跌了 ${p}` };
  if (stance === "减仓") return ret < 0 ? { verdict: "对", note: `跌了 ${p}` } : { verdict: "错", note: `涨了 ${p}` };
  if (stance === "观望")
    return ret > band ? { verdict: "错", note: `错过上涨 ${p}` } : { verdict: "对", note: ret < -band ? `躲过下跌 ${p}` : `波动不大 ${p}` };
  return { verdict: "—", note: `${p}（建议没法归类）` };
}

const pctChange = (a: number, b: number) => ((b - a) / a) * 100;

export function scoreEntry(e: Entry, rows: Row[], spy: Row[] = []): Score {
  const crypto = dataKey(e.symbol).source === "binance";
  const start = firstUnseen(e.created, crypto);
  const stance = stanceOf(e.recommendation);
  const s: Score = { id: e.id, symbol: e.symbol, created: e.created, rec: e.recommendation, stance, report: e.report, at: {} };
  let i = rows.length - 1;
  while (i >= 0 && rows[i].date >= start) i--;
  if (i < 0) return s;
  s.ref = { date: rows[i].date, c: rows[i].c };
  for (const h of HORIZONS) {
    const end = rows[i + h];
    if (!end) continue;
    const ret = pctChange(rows[i].c, end.c);
    const a = spy.find((r) => r.date === rows[i].date), b = spy.find((r) => r.date === end.date);
    s.at[h] = { date: end.date, ret, spy: a && b && e.symbol !== "SPY" ? pctChange(a.c, b.c) : undefined, ...judge(stance, ret, BAND[h]) };
  }
  return s;
}

/** Real decisions only: not tests, not ones replaced before their first session closed. */
export function counts(e: Entry): boolean {
  if (/^测试/.test(e.recommendation ?? "")) return false;
  if (e.status === "superseded" && e.updated) {
    const start = firstUnseen(e.created, dataKey(e.symbol).source === "binance");
    if (e.updated < `${start}T21:00:00Z`) return false; // 16:00 New York is 20:00–21:00 UTC
  }
  return true;
}

export function summarize(scores: Score[]): string {
  const parts = HORIZONS.map((h) => {
    const done = scores.filter((s) => s.at[h] && s.at[h]!.verdict !== "—");
    return done.length ? `${h} 日对 ${done.filter((s) => s.at[h]!.verdict === "对").length}/${done.length}` : "";
  }).filter(Boolean);
  const waiting = scores.filter((s) => !s.at[HORIZONS[0]]).length;
  return [...parts, waiting ? `${waiting} 条还没满 ${HORIZONS[0]} 个交易日` : ""].filter(Boolean).join(" · ") || "还没有决议";
}

function rowsOf(sym: string): Row[] {
  const f = join(dataDir(), `${dataKey(sym).key}.csv`);
  return existsSync(f) ? parseCsv(readFileSync(f, "utf8")) : [];
}

export function scoreAll(journal = loadJournal()): Score[] {
  const spy = rowsOf("SPY");
  return journal.filter(counts).map((e) => scoreEntry(e, rowsOf(e.symbol), spy)).reverse();
}

// ============================================================================
// Output
// ============================================================================

const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const sgn = (n?: number) => (n === undefined ? "" : `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(1)}%`);
const cell = (o?: Outcome) => (o ? `${o.verdict} ${o.note}${o.spy !== undefined ? `（SPY ${sgn(o.spy)}）` : ""}` : "待满");

export function renderText(scores: Score[]): string {
  const head = `| # | 代码 | 决议日 | 建议 | 起点收盘 | ${HORIZONS.map((h) => `${h} 个交易日后`).join(" | ")} |`;
  const rows = scores.map((s) => `| ${s.id} | ${s.symbol} | ${eastern(s.created).date} | ${s.rec ?? "—"}（${s.stance ?? "?"}） | ${s.ref ? `${s.ref.date} ${s.ref.c.toFixed(2)}` : "—"} | ${HORIZONS.map((h) => cell(s.at[h])).join(" | ")} |`);
  return [`决议成绩单：${summarize(scores)}`, "", head, `|${"---|".repeat(5 + HORIZONS.length)}`, ...rows].join("\n");
}

export function renderHtml(scores: Score[], now = new Date()): string {
  const td = (o?: Outcome) => (o ? `<td class="${o.verdict === "对" ? "ok" : o.verdict === "错" ? "bad" : ""}"><b>${o.verdict}</b> ${esc(o.note)}${o.spy !== undefined ? `<small>SPY ${sgn(o.spy)}</small>` : ""}<small>${o.date}</small></td>` : `<td class="wait">待满</td>`);
  const rows = scores
    .map((s) => `<tr><td>#${s.id}</td><td><b>${esc(s.symbol)}</b></td><td>${eastern(s.created).date}</td><td>${s.report ? `<a target="_blank" rel="noopener" href="${esc(`file://${encodeURI(join(ROOT, s.report))}`)}">${esc(s.rec ?? "见报告")}</a>` : esc(s.rec ?? "—")}<small>${s.stance ?? "没法归类"}</small></td><td>${s.ref ? `${s.ref.c.toFixed(2)}<small>${s.ref.date}</small>` : "—"}</td>${HORIZONS.map((h) => td(s.at[h])).join("")}</tr>`)
    .join("");
  return `<!DOCTYPE html><html lang="zh-CN"><head>${THEME_HEAD}<meta charset="utf-8"><title>圆桌派 · 决议成绩单</title><style>
${THEME_CSS}
:root{--ok:var(--accent);--bad:var(--warn)}
.top{display:flex;align-items:center;justify-content:space-between}
body{margin:0;padding:32px 40px;background:var(--bg);color:var(--ink);font:14px/1.5 -apple-system,"PingFang SC",sans-serif}
h1{font-family:var(--serif);font-weight:300;font-size:30px;margin:0 0 4px}p{color:var(--ink3);margin:0 0 20px;max-width:900px}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:10px 12px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-weight:500;color:var(--ink3);font-size:12px}small{display:block;color:var(--ink3);font-size:11.5px}
td.ok b{color:var(--ok)}td.bad b{color:var(--bad)}td.wait{color:var(--ink3)}a{color:inherit}
</style></head><body><div class="top"><h1>决议成绩单</h1>${THEME_SWITCH}</div><p>${esc(summarize(scores))}。起点是投委会当时能看到的最后一个收盘价。买入：之后涨了算对；减仓：之后跌了算对；观望：没错过大涨（5 日 &gt;3%、20 日 &gt;5%）算对，按"没有持仓"理解。更新于 ${now.toLocaleString("zh-CN", { hour12: false })}。</p>
<table><thead><tr><th>#</th><th>代码</th><th>决议日</th><th>建议</th><th>起点收盘</th>${HORIZONS.map((h) => `<th>${h} 个交易日后</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table>${THEME_JS}</body></html>`;
}

export const scorecardPath = (root = ROOT) => join(root, "reports", "scorecard.html");

export function writeScorecard(scores = scoreAll()): string {
  mkdirSync(join(ROOT, "reports"), { recursive: true });
  writeFileSync(scorecardPath(), renderHtml(scores));
  return scorecardPath();
}

if (import.meta.main) {
  const scores = scoreAll();
  console.log(renderText(scores));
  console.log(`\n网页版：${writeScorecard(scores).replace(ROOT + "/", "")}`);
}
