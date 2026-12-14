import { describe, type Condition, type Entry } from "../extensions/journal";
import type { Quote } from "../extensions/market-data";
import { isTradingDay, marketDays } from "../extensions/market-hours";
import { eastern } from "./watch";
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

if (import.meta.main) {
  const { scheduledWatch } = await import("./atw-watch");
  process.exitCode = await scheduledWatch("intraday", process.argv.slice(2));
}
