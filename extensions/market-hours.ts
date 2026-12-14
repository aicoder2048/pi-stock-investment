/**
 * NYSE / Nasdaq full holidays and 13:00 early closes, computed from the exchange's rules
 * (no network): a holiday on Saturday is observed the Friday before, on Sunday the Monday after,
 * except New Year's Day on a Saturday, which is not observed.
 */
export interface MarketDay { date: string; name: string; close?: "13:00" }

const iso = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
const dow = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d)).getUTCDay();
/** The n-th given weekday of a month (n = -1: the last one). */
function nth(y: number, m: number, wd: number, n: number): number {
  if (n > 0) return 1 + ((wd - dow(y, m, 1) + 7) % 7) + (n - 1) * 7;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return last - ((dow(y, m, last) - wd + 7) % 7);
}
/** Easter Sunday (Gregorian, anonymous algorithm) as [month, day]. */
function easter(y: number): [number, number] {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  return [month, ((h + l - 7 * m + 114) % 31) + 1];
}
/** A fixed-date holiday moved off the weekend; undefined when it is not observed. */
function observed(y: number, m: number, d: number, satToFri = true): string | undefined {
  const w = dow(y, m, d);
  if (w === 6) return satToFri ? iso(y, m, d - 1) : undefined;
  if (w === 0) return iso(y, m, d + 1);
  return iso(y, m, d);
}

export function marketDays(year: number): MarketDay[] {
  const y = year;
  const [em, ed] = easter(y);
  const goodFriday = new Date(Date.UTC(y, em - 1, ed - 2)).toISOString().slice(0, 10);
  const thanks = nth(y, 11, 4, 4);
  const exceptional = ["2007-01-02", "2012-10-29", "2012-10-30", "2018-12-05", "2025-01-09"];
  const out: (MarketDay | undefined)[] = [
    ...exceptional.filter(date => date.startsWith(y + "-")).map(date => ({date, name: "特别休市"})),
    (() => { const d = observed(y, 1, 1, false); return d ? { date: d, name: "元旦" } : undefined; })(),
    { date: iso(y, 1, nth(y, 1, 1, 3)), name: "马丁·路德·金纪念日" },
    { date: iso(y, 2, nth(y, 2, 1, 3)), name: "总统日" },
    { date: goodFriday, name: "耶稣受难日" },
    { date: iso(y, 5, nth(y, 5, 1, -1)), name: "阵亡将士纪念日" },
    ...(y >= 2022 ? [{ date: observed(y, 6, 19)!, name: "六月节" }] : []),
    { date: observed(y, 7, 4)!, name: "独立日" },
    { date: iso(y, 9, nth(y, 9, 1, 1)), name: "劳动节" },
    { date: iso(y, 11, thanks), name: "感恩节" },
    { date: observed(y, 12, 25)!, name: "圣诞节" },
    // early closes: only when that day is itself a normal weekday session
    ...([1, 2, 3, 4].includes(dow(y, 7, 3)) ? [{ date: iso(y, 7, 3), name: "独立日前夜", close: "13:00" as const }] : []),
    { date: iso(y, 11, thanks + 1), name: "感恩节次日", close: "13:00" },
    ...([1, 2, 3, 4].includes(dow(y, 12, 24)) ? [{ date: iso(y, 12, 24), name: "平安夜", close: "13:00" as const }] : []),
  ];
  return out.filter((x): x is MarketDay => !!x).sort((a, b) => a.date.localeCompare(b.date));
}

/** Whether a US Eastern date (YYYY-MM-DD) has a stock market session (early closes count). */
export function isTradingDay(date: string): boolean {
  const w = new Date(date + "T12:00:00Z").getUTCDay();
  if (w === 0 || w === 6) return false;
  return !marketDays(Number(date.slice(0, 4))).some((d) => d.date === date && !d.close);
}

/** The first trading day strictly after a date. */
export function nextTradingDay(date: string): string {
  let t = Date.parse(date + "T12:00:00Z");
  for (;;) {
    t += 86_400_000;
    const d = new Date(t).toISOString().slice(0, 10);
    if (isTradingDay(d)) return d;
  }
}

/** The last trading day strictly before a date. */
export function prevTradingDay(date: string): string {
  let t = Date.parse(date + "T12:00:00Z");
  for (;;) {
    t -= 86_400_000;
    const d = new Date(t).toISOString().slice(0, 10);
    if (isTradingDay(d)) return d;
  }
}
