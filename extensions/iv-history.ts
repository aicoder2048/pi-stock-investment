/**
 * iv-history.ts — 30-day implied volatility history from Massive (formerly Polygon.io) options
 * prices, for "is implied volatility high or low for this stock?" (IV rank / percentile).
 *
 * Optional: needs POLYGON_API_KEY (a Massive options plan). Without it, or when Massive fails,
 * callers get an explanation instead and keep working on Yahoo data.
 *
 * Massive has no historical implied volatility and no historical open interest, only daily
 * prices per contract. So for each trading day we take the monthly expiry closest to 30 days
 * out, the strike closest to the stock's close that day, the call and put at that strike, and
 * invert Black-Scholes on their closes; the day's IV is the average of the two. Days on which
 * either leg did not trade are skipped, not filled.
 *
 * Stock closes come from Massive with adjusted=false: strikes on a past date are in that day's
 * prices, while data/ holds split-adjusted closes.
 *
 * Cache: data/iv/<KEY>.csv (a subdirectory, so data/ ticker scans never see it), extended
 * incrementally, written atomically.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir, ROOT } from "./market-data";

const DAY = 86_400_000;
export const MIN_DAYS_FOR_RANK = 120;

// ============================================================================
// Pure helpers (exported for tests)
// ============================================================================

function normCdf(x: number): number {
  // Abramowitz–Stegun 7.1.26 via erf; error < 1.5e-7
  const t = 1 / (1 + 0.3275911 * (Math.abs(x) / Math.SQRT2));
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

/** Black-Scholes price, no rates or dividends (they mostly cancel in the call/put average). */
export function bsPrice(type: "call" | "put", S: number, K: number, T: number, sigma: number): number {
  if (T <= 0 || sigma <= 0) return Math.max(0, type === "call" ? S - K : K - S);
  const d1 = (Math.log(S / K) + 0.5 * sigma * sigma * T) / (sigma * Math.sqrt(T));
  const d2 = d1 - sigma * Math.sqrt(T);
  return type === "call" ? S * normCdf(d1) - K * normCdf(d2) : K * normCdf(-d2) - S * normCdf(-d1);
}

/** Implied volatility by bisection; NaN when the price is outside what any volatility gives. */
export function impliedVol(type: "call" | "put", price: number, S: number, K: number, T: number): number {
  let lo = 0.005;
  let hi = 5;
  if (!(price > 0) || T <= 0 || price < bsPrice(type, S, K, T, lo) || price > bsPrice(type, S, K, T, hi)) return NaN;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (bsPrice(type, S, K, T, mid) > price) hi = mid;
    else lo = mid;
  }
  return (lo + hi) / 2;
}

/** Third Friday of a month (YYYY-MM) — the standard monthly expiry before holiday shifts. */
export function thirdFriday(ym: string): string {
  const first = new Date(`${ym}-01T00:00:00Z`);
  const offset = (5 - first.getUTCDay() + 7) % 7;
  return new Date(first.getTime() + (offset + 14) * DAY).toISOString().slice(0, 10);
}

export const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);

/** The expiry closest to 30 days out, at least 14 days away. */
export function pickExpiry(day: string, expiries: string[]): string | undefined {
  return expiries
    .filter((e) => daysBetween(day, e) >= 14)
    .sort((a, b) => Math.abs(daysBetween(day, a) - 30) - Math.abs(daysBetween(day, b) - 30))[0];
}

export interface IvRow {
  date: string;
  iv: number; // annualised, e.g. 0.42
  expiry: string;
  strike: number;
}

export interface IvStats {
  current: IvRow;
  days: number;
  from: string;
  rank: number; // (current − min) / (max − min) over the window, 0–1
  percentile: number; // share of days with lower IV, 0–1
  min: number;
  max: number;
  median: number;
}

/** IV rank and percentile of the latest row against the last `window` rows. */
export function ivStats(rows: IvRow[], window = 252): IvStats | undefined {
  const r = rows.slice(-window);
  if (!r.length) return undefined;
  const ivs = r.map((x) => x.iv);
  const current = r[r.length - 1];
  const min = Math.min(...ivs);
  const max = Math.max(...ivs);
  const sorted = [...ivs].sort((a, b) => a - b);
  const median = sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  return {
    current,
    days: r.length,
    from: r[0].date,
    rank: max > min ? (current.iv - min) / (max - min) : NaN,
    percentile: ivs.filter((x) => x < current.iv).length / ivs.length,
    min,
    max,
    median,
  };
}

export function toCsv(rows: IvRow[]): string {
  return ["date,iv,expiry,strike", ...rows.map((r) => `${r.date},${r.iv.toFixed(5)},${r.expiry},${r.strike}`)].join("\n") + "\n";
}

export function parseCsv(text: string): IvRow[] {
  return text
    .trim()
    .split("\n")
    .slice(1)
    .map((l) => l.split(","))
    .filter((f) => f.length === 4)
    .map(([date, iv, expiry, strike]) => ({ date, iv: Number(iv), expiry, strike: Number(strike) }))
    .filter((r) => Number.isFinite(r.iv) && r.iv > 0);
}

// ============================================================================
// Massive
// ============================================================================

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export function massiveKey(env = process.env): string | undefined {
  return env.POLYGON_API_KEY?.trim() || undefined;
}

/** GET from Massive; the key goes in a header, never in the URL or an error message. */
async function massive(path: string, key: string, fetchFn: Fetch, signal?: AbortSignal): Promise<any> {
  const res = await fetchFn(`https://api.polygon.io${path}`, { headers: { Authorization: `Bearer ${key}` }, signal });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Massive HTTP ${res.status}：${String(body.message ?? body.error ?? "").slice(0, 120)}（${path.split("?")[0]}）`);
  return body;
}

/** Run tasks with at most `n` at a time. */
async function pool<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

const massiveSymbol = (sym: string) => sym.replace("-", ".");

export interface IvOptions {
  root?: string;
  key?: string;
  fetch?: Fetch;
  signal?: AbortSignal;
  today?: string; // YYYY-MM-DD, for tests
  lookbackDays?: number; // calendar days of history to build, default 400
}

/**
 * The cached 30-day IV series for a US stock / ETF, extended up to the last close.
 * Throws when Massive is not configured or fails; callers turn that into a note.
 */
export async function ivHistory(sym: string, opts: IvOptions = {}): Promise<IvRow[]> {
  const key = opts.key ?? massiveKey();
  if (!key) throw new Error("没有配置 Massive（.env 里的 POLYGON_API_KEY），这一项是可选的");
  const f = opts.fetch ?? fetch;
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  const dir = join(dataDir(opts.root ?? ROOT), "iv");
  const file = join(dir, `${sym.replace(/[^A-Za-z0-9.-]/g, "_")}.csv`);
  const cached = existsSync(file) ? parseCsv(readFileSync(file, "utf8")) : [];
  const start = new Date(Date.parse(today) - (opts.lookbackDays ?? 400) * DAY).toISOString().slice(0, 10);
  const after = cached.length ? cached[cached.length - 1].date : undefined;

  // stock closes, unadjusted (strikes are in each day's prices)
  const from = after ?? start;
  const bars = await massive(`/v2/aggs/ticker/${massiveSymbol(sym)}/range/1/day/${from}/${today}?adjusted=false&sort=asc&limit=50000`, key, f, opts.signal);
  const closes = new Map<string, number>(
    (bars.results ?? []).map((b: any) => [new Date(b.t).toISOString().slice(0, 10), b.c] as [string, number]),
  );
  const days = [...closes.keys()].filter((d) => (!after || d > after) && d < today).sort();
  if (!days.length) return cached;

  // monthly expiries that can serve these days, with their listed strikes
  const months = new Set<string>();
  for (const d of days) for (let m = 0; m < 3; m++) months.add(new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1 + m, 1)).toISOString().slice(0, 7));
  const listed = await pool([...months], 6, async (ym) => {
    const fri = thirdFriday(ym);
    const thu = new Date(Date.parse(fri) - DAY).toISOString().slice(0, 10); // Good Friday and similar shifts
    // strikes around the prices of the days that can use this expiry (up to 60 days before it)
    const near = [...closes].filter(([d]) => d < fri && daysBetween(d, fri) <= 60).map(([, c]) => c);
    if (!near.length) return undefined;
    const lo = (Math.min(...near) * 0.85).toFixed(2);
    const hi = (Math.max(...near) * 1.15).toFixed(2);
    // contracts stay listed until expiry, so the last day before it sees every strike listed by then
    // (and still works for a new listing whose options started trading days after the IPO)
    const asOf = [...days].reverse().find((d) => d < thu) ?? days[days.length - 1];
    // the exact date: products with daily expiries also list a Thursday contract
    for (const expiry of [fri, thu]) {
      const q = `underlying_ticker=${massiveSymbol(sym)}&contract_type=call&expiration_date=${expiry}&strike_price.gte=${lo}&strike_price.lte=${hi}&as_of=${asOf}&limit=1000`;
      const rows: any[] = (await massive(`/v3/reference/options/contracts?${q}`, key, f, opts.signal)).results ?? [];
      if (rows.length) return { expiry, strikes: [...new Set(rows.map((r) => Number(r.strike_price)))].sort((a, b) => a - b) };
    }
    return undefined;
  });
  const expiries = new Map(listed.filter(Boolean).map((x) => [x!.expiry, x!]));

  const occ = (expiry: string, type: "C" | "P", strike: number) =>
    `O:${massiveSymbol(sym).replace(".", "")}${expiry.slice(2).replaceAll("-", "")}${type}${String(Math.round(strike * 1000)).padStart(8, "0")}`;
  const daily = async (ticker: string, a: string, b: string) => {
    const j = await massive(`/v2/aggs/ticker/${ticker}/range/1/day/${a}/${b}?adjusted=false&sort=asc&limit=50000`, key, f, opts.signal);
    return new Map<string, { c: number; v: number }>((j.results ?? []).map((x: any) => [new Date(x.t).toISOString().slice(0, 10), { c: x.c, v: x.v ?? 0 }]));
  };

  // Each day uses the strike nearest its close; strikes listed later (e.g. half strikes) did not
  // trade on earlier days, so days without a trade on both legs retry the 2nd and 3rd nearest.
  const fresh: IvRow[] = [];
  let pending = days.filter((d) => pickExpiry(d, [...expiries.keys()]));
  for (let rank = 0; rank < 3 && pending.length; rank++) {
    const plan = new Map<string, { expiry: string; strike: number; days: string[] }>();
    for (const d of pending) {
      const expiry = pickExpiry(d, [...expiries.keys()])!;
      const S = closes.get(d)!;
      const strike = [...expiries.get(expiry)!.strikes].sort((a, b) => Math.abs(a - S) - Math.abs(b - S))[rank];
      if (strike === undefined) continue;
      const k = `${expiry}|${strike}`;
      if (!plan.has(k)) plan.set(k, { expiry, strike, days: [] });
      plan.get(k)!.days.push(d);
    }
    const done = (
      await pool([...plan.values()], 8, async (p) => {
        const [calls, puts] = await Promise.all([
          daily(occ(p.expiry, "C", p.strike), p.days[0], p.days[p.days.length - 1]),
          daily(occ(p.expiry, "P", p.strike), p.days[0], p.days[p.days.length - 1]),
        ]);
        return p.days.flatMap((d) => {
          const c = calls.get(d);
          const q = puts.get(d);
          if (!c || !q || !(c.v > 0) || !(q.v > 0)) return [];
          const S = closes.get(d)!;
          // from the day's close (16:00 ET) to expiry close: calendar days / 365
          const T = daysBetween(d, p.expiry) / 365;
          const ivs = [impliedVol("call", c.c, S, p.strike, T), impliedVol("put", q.c, S, p.strike, T)].filter(Number.isFinite);
          return ivs.length === 2 ? [{ date: d, iv: (ivs[0] + ivs[1]) / 2, expiry: p.expiry, strike: p.strike }] : [];
        });
      })
    ).flat();
    fresh.push(...done);
    const got = new Set(done.map((r) => r.date));
    pending = pending.filter((d) => !got.has(d));
  }

  const rows = [...cached, ...fresh].sort((x, y) => x.date.localeCompare(y.date)).filter((r) => r.date >= start); // rolling window
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, toCsv(rows));
  renameSync(tmp, file);
  return rows;
}
