import { describe, type Condition, type Entry } from "../extensions/journal";
import type { Row } from "../extensions/market-data";

export const INTRADAY_TAG = "【盘中紧急复查】";

/** US Eastern date and minutes of an ISO time. */
export function eastern(iso: string): { date: string; minutes: number } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(iso))
      .map((x) => [x.type, x.value]),
  );
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}

/** The first bar date a decision had not seen: its own day counts only if made before the 16:00 close. */
export function firstUnseen(created: string, crypto = false): string {
  if (crypto) return new Date(Date.parse(created.slice(0, 10)) + 86_400_000).toISOString().slice(0, 10); // UTC days
  const et = eastern(created);
  return et.minutes < 16 * 60 ? et.date : new Date(Date.parse(et.date) + 86_400_000).toISOString().slice(0, 10);
}

const cmp = (a: number, op: string, b: number) => (op === ">" ? a > b : op === ">=" ? a >= b : op === "<" ? a < b : a <= b);

export interface Hit {
  date: string;
  trigger: string; // readable conditions
  label?: string;
  closes: Record<string, number>; // the closes that met it
}

/**
 * The first day after the decision on which a trigger turned true. Each line starts from its
 * state on the last bar the decision saw, so a line already true then ("收盘 < 150" at 133)
 * fires only after it has been false and becomes true again.
 * closes: symbol → bars. A close condition on a day its symbol has no bar is not met. An intraday
 * line ("盘中 < 330") uses the day's low or high, so a cross the hourly check missed is still found.
 */
export function firstHit(entry: Entry, closes: Record<string, Row[]>, from: string): Hit | undefined {
  const byDay: Record<string, Map<string, Row>> = {};
  for (const [sym, rows] of Object.entries(closes)) byDay[sym] = new Map(rows.map((r) => [r.date, r]));
  const all = [...new Set(Object.values(byDay).flatMap((m) => [...m.keys()]))].sort();
  const base = all.filter((d) => d < from).at(-1);
  const days = all.filter((d) => d >= from);
  const holds = (t: Entry["triggers"][number], d: string, seen: Record<string, number> = {}) =>
    t.all.every((c: Condition) => {
      if (c.kind === "date") return c.op === ">" ? d > c.value : d >= c.value;
      const bar = byDay[c.symbol]?.get(d);
      if (bar === undefined) return false;
      // an intraday line is met when the session's low (for < / <=) or high (for > / >=) crosses it
      const px = c.intraday ? (c.op === "<" || c.op === "<=" ? bar.l : bar.h) : bar.c;
      seen[c.symbol] = Math.round(px * 100) / 100;
      return cmp(px, c.op, c.value);
    });
  const prev = entry.triggers.map((t) => (base ? holds(t, base) : false));
  for (const d of days) {
    for (const [i, t] of entry.triggers.entries()) {
      const seen: Record<string, number> = {};
      const now = holds(t, d, seen);
      if (now && !prev[i]) return { date: d, trigger: t.all.map(describe).join(" 且 "), label: t.label, closes: seen };
      prev[i] = now;
    }
  }
  return undefined;
}

/** The --context for the review: what was decided, what happened. */
export function reviewContext(e: Entry, hit: Hit): string {
  const actual = Object.entries(hit.closes)
    .map(([s, c]) => `${s} 收盘 ${c}`)
    .join("，");
  return [
    `上次投委会决议（台账 #${e.id}，${e.created.slice(0, 10)}，建议：${e.recommendation ?? "见报告"}）的复查条件在 ${hit.date} 收盘时满足：${hit.trigger}${hit.label ? `（${hit.label}）` : ""}${actual ? `；实际 ${actual}` : ""}。`,
    e.plan ? `上次的执行计划：\n${e.plan}` : "",
    "请按现在的数据重新评估：原计划是否仍然成立，现在应该怎么做。",
  ]
    .filter(Boolean)
    .join("\n");
}
