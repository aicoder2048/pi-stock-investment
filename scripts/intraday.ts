/**
 * intraday.ts — the hourly check while the US market is open (launchd, weekdays 10:30–15:30 ET).
 *
 *   just intraday            check now (does nothing outside regular hours)
 *   just intraday --dry-run  only list what would happen; changes nothing, runs nothing
 *   just intraday --force    check even outside regular hours (testing; uses the last session)
 *
 * Two tiers, from the latest Yahoo quote and the session's high and low so far:
 *
 *   1 alert   a "收盘" line of an open decision is crossed during the session: a notification only.
 *             The after-close check still decides on the close. Once per line per day.
 *   2 review  a "盘中" line (written by the PM as a hard line) is crossed, or a "收盘" line is
 *             crossed and the price is still INTRADAY_REVIEW_PCT (default 2%) beyond it: the
 *             committee is convened now (review.ts --intraday: a smaller committee, the PDF in
 *             reports/intraday/). Once per decision per day.
 *
 * A line counts only if the previous close was on the other side (as after the close: a line
 * fires when it turns true). Crypto decisions are left to the after-close check. No language
 * model here; the review runs on the Codex subscription like every unattended review.
 * Logged in journal/watch-log.jsonl; state of the day in journal/intraday-state.json.
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, loadJournal, saveJournal, type Condition, type Entry } from "../extensions/journal";
import { dataKey, fetchIntraday, ROOT, type Quote } from "../extensions/market-data";
import { isTradingDay, marketDays } from "../extensions/market-hours";
import { eastern } from "./watch";

// ============================================================================
// Pure helpers (exported for tests)
// ============================================================================

const cmp = (a: number, op: string, b: number) => (op === ">" ? a > b : op === ">=" ? a >= b : op === "<" ? a < b : a <= b);
const below = (op: string) => op === "<" || op === "<=";
const px = (n: number) => n.toFixed(2);

export interface IntradayHit {
  id: number;
  symbol: string; // the decision's symbol
  trigger: number; // index in entry.triggers
  text: string; // the trigger, readable
  label?: string;
  tier: 1 | 2;
  detail: string; // what the quotes show
  quotes: Record<string, { price: number; low: number; high: number; time: string }>;
}

/** Is the regular session open at this moment (US Eastern date and minutes)? Early closes end at 13:00. */
export function sessionOpen(et: { date: string; minutes: number }): boolean {
  if (!isTradingDay(et.date)) return false;
  const early = marketDays(Number(et.date.slice(0, 4))).find((d) => d.date === et.date)?.close;
  const close = early ? Number(early.slice(0, 2)) * 60 + Number(early.slice(3, 5)) : 16 * 60;
  return et.minutes >= 9 * 60 + 30 && et.minutes < close;
}

/** The triggers of one decision that the session so far has met, with their tier. */
export function evaluate(e: Entry, quotes: Record<string, Quote>, today: string, reviewPct = 2): IntradayHit[] {
  const out: IntradayHit[] = [];
  e.triggers.forEach((t, i) => {
    const prices = t.all.filter((c): c is Extract<Condition, { kind: "close" }> => c.kind === "close");
    if (!prices.length) return; // date-only lines wait for the after-close check
    const datesOk = t.all.every((c) => c.kind !== "date" || (c.op === ">" ? today > c.value : today >= c.value));
    if (!datesOk) return;
    const seen: IntradayHit["quotes"] = {};
    const parts: string[] = [];
    let beyond = Infinity;
    for (const c of prices) {
      const q = quotes[c.symbol];
      if (!q) return;
      if (cmp(q.prevClose, c.op, c.value)) return; // already on that side at yesterday's close: not a cross
      const extreme = below(c.op) ? q.low : q.high;
      if (!cmp(extreme, c.op, c.value)) return;
      seen[c.symbol] = { price: q.price, low: q.low, high: q.high, time: q.time };
      const nowPct = cmp(q.price, c.op, c.value) ? (Math.abs(q.price - c.value) / c.value) * 100 : 0;
      beyond = Math.min(beyond, nowPct);
      parts.push(
        `${c.symbol} 盘中${below(c.op) ? `最低 ${px(q.low)} 跌破` : `最高 ${px(q.high)} 突破`} ${c.value}，现价 ${px(q.price)}` +
          (nowPct > 0 ? `（越过 ${nowPct.toFixed(1)}%）` : "（已回到线内）"),
      );
    }
    const hard = prices.some((c) => c.intraday);
    out.push({
      id: e.id,
      symbol: e.symbol,
      trigger: i,
      text: t.all.map(describe).join(" 且 "),
      label: t.label,
      tier: hard || beyond >= reviewPct ? 2 : 1,
      detail: parts.join("；"),
      quotes: seen,
    });
  });
  return out;
}

export interface DayState {
  date: string;
  alerted: string[]; // "<id>:<trigger>"
  reviewed: number[]; // decision ids
}

export function freshState(s: DayState | undefined, today: string): DayState {
  return s && s.date === today ? s : { date: today, alerted: [], reviewed: [] };
}

/** The --context for an urgent review: the old decision, what the session did, and how to read it. */
export function intradayContext(e: Entry, hits: IntradayHit[], at: Date): string {
  const et = eastern(at.toISOString());
  const hm = `${String(Math.floor(et.minutes / 60)).padStart(2, "0")}:${String(et.minutes % 60).padStart(2, "0")}`;
  return [
    `上次投委会决议（台账 #${e.id}，${e.created.slice(0, 10)}，建议：${e.recommendation ?? "见报告"}）的复查线在今天盘中被越过（美东 ${et.date} ${hm} 检查，Yahoo 报价，可能延迟约 15 分钟）：`,
    ...hits.map((h) => `- ${h.text}${h.label ? `（${h.label}）` : ""}：${h.detail}`),
    e.plan ? `上次的执行计划：\n${e.plan}` : "",
    "今天还没有收盘：专家工具的日线只到昨天，今天的价格以上面为准。请判断原计划是否仍然成立、今天收盘前应该怎么做。",
  ]
    .filter(Boolean)
    .join("\n");
}

// ============================================================================
// Run
// ============================================================================

const logFile = join(ROOT, "journal", "watch-log.jsonl");
const stateFile = join(ROOT, "journal", "intraday-state.json");

function log(rec: Record<string, unknown>) {
  mkdirSync(dirname(logFile), { recursive: true });
  appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), ...rec }) + "\n");
}

function notify(title: string, body: string) {
  if (process.env.COMMITTEE_NOTIFY === "off" || process.platform !== "darwin") return;
  const q = (s: string) => JSON.stringify(s.slice(0, 220));
  spawnSync("osascript", ["-e", `display notification ${q(body)} with title ${q(title)}`], { stdio: "ignore" });
}

function review(symbol: string, context: string): Promise<boolean> {
  return new Promise((done) => {
    const p = spawn("bun", ["scripts/review.ts", symbol, "--intraday", "--context", context, "--quiet-if-same"], { cwd: ROOT, stdio: "inherit" });
    p.on("close", (code) => done(code === 0));
    p.on("error", () => done(false));
  });
}

if (import.meta.main) {
  const dry = process.argv.includes("--dry-run");
  const force = process.argv.includes("--force");
  const now = new Date();
  const et = eastern(now.toISOString());
  if (process.env.COMMITTEE_WATCH === "off") {
    console.log("检查已关闭（COMMITTEE_WATCH=off）。");
    process.exit(0);
  }
  if (!force && !sessionOpen(et)) {
    console.log(`美股现在不在常规交易时段（美东 ${et.date} ${Math.floor(et.minutes / 60)}:${String(et.minutes % 60).padStart(2, "0")}），不检查。`);
    process.exit(0);
  }
  const reviewPct = Number(process.env.INTRADAY_REVIEW_PCT ?? 2);
  const open = loadJournal().filter((e) => e.status === "open" && dataKey(e.symbol).source === "yahoo");
  console.log(`━━ 盘中检查 ${et.date}${dry ? "（演练：不发通知、不开会）" : ""}：${open.length} 条等待复查，紧急复查阈值 ${reviewPct}%`);

  const symbols = [...new Set(open.flatMap((e) => e.triggers.flatMap((t) => t.all.flatMap((c) => (c.kind === "close" ? [c.symbol] : [])))))];
  const quotes: Record<string, Quote> = {};
  for (const s of symbols) {
    try {
      quotes[s] = await fetchIntraday(s, AbortSignal.timeout(20_000));
    } catch (e) {
      console.log(`  ⚠️ ${s} 盘中报价没取到：${(e as Error).message}（这次跳过和它有关的线）`);
    }
  }
  for (const q of Object.values(quotes)) console.log(`  · ${q.symbol} 现价 ${px(q.price)} · 今日 ${px(q.low)}–${px(q.high)} · 昨收 ${px(q.prevClose)}`);

  const state = freshState(existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : undefined, et.date);
  const alerts: IntradayHit[] = [];
  const reviews: { e: Entry; hits: IntradayHit[] }[] = [];
  for (const e of open) {
    const hits = evaluate(e, quotes, et.date, reviewPct);
    const urgent = hits.filter((h) => h.tier === 2);
    if (urgent.length && !state.reviewed.includes(e.id)) reviews.push({ e, hits: urgent });
    for (const h of hits.filter((h) => h.tier === 1 || state.reviewed.includes(e.id)))
      if (!state.alerted.includes(`${h.id}:${h.trigger}`)) alerts.push(h);
  }

  for (const h of alerts) console.log(`  ▷ 提醒 #${h.id} ${h.symbol}：${h.text} — ${h.detail}`);
  for (const r of reviews) console.log(`  ▶ 紧急复查 #${r.e.id} ${r.e.symbol}：${r.hits.map((h) => h.detail).join("；")}`);
  if (!alerts.length && !reviews.length) console.log("没有越过任何线。");
  if (dry) process.exit(0);

  if (alerts.length) {
    notify("盘中提醒", alerts.map((h) => `${h.detail}（#${h.id} ${h.label ?? h.text}）`).join("；") + "。收盘后按收盘价再判断。");
    for (const h of alerts) {
      state.alerted.push(`${h.id}:${h.trigger}`);
      log({ event: "intraday-alert", id: h.id, symbol: h.symbol, trigger: h.text, label: h.label, detail: h.detail });
    }
  }
  for (const r of reviews) state.reviewed.push(r.e.id);
  writeFileSync(stateFile, JSON.stringify(state, null, 1) + "\n"); // before the reviews: a second run must not start them again

  for (const { e, hits } of reviews) {
    notify(`盘中紧急复查 ${e.symbol}`, `${hits.map((h) => h.detail).join("；")}。正在召集投委会。`);
    const fresh = loadJournal();
    Object.assign(fresh.find((x) => x.id === e.id)!, { status: "triggered", updated: new Date().toISOString(), note: `盘中 ${hits.map((h) => h.text).join("；")}` });
    saveJournal(fresh);
    log({ event: "intraday-review", id: e.id, symbol: e.symbol, hit: { date: et.date, trigger: hits.map((h) => h.text).join("；"), label: hits[0].label, detail: hits.map((h) => h.detail).join("；") } });
    const ok = await review(e.symbol, intradayContext(e, hits, now));
    if (!ok) {
      const again = loadJournal();
      Object.assign(again.find((x) => x.id === e.id)!, { status: "open", updated: new Date().toISOString(), note: "盘中触发了但复查没有完成，收盘后检查会再看" });
      saveJournal(again);
      log({ event: "review-failed", id: e.id, symbol: e.symbol });
    }
  }
  const seen = Object.fromEntries(Object.entries(quotes).map(([s, q]) => [s, { price: q.price, time: q.time, high: q.high, low: q.low, prevClose: q.prevClose }]));
  log({ event: "intraday-check", open: open.length, alerts: alerts.map((h) => h.id), hits: reviews.map((r) => r.e.id), quotes: seen });
  try {
    (await import("./dashboard")).writeDashboard();
  } catch {
    // the check matters more than the page
  }
}
