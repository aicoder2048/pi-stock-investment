/**
 * market-data.ts — the market database: daily bars, one CSV per symbol in data/.
 *
 *   data/NVDA.csv, data/BTCUSDT.csv, data/VIX.csv ...
 *   columns: date,open,high,low,close,adj_close,volume   (only closed bars)
 *
 * - Keeps the last 10 years (all history when the symbol is younger); older rows roll off.
 *   A file downloaded with a shorter window (meta.years) is downloaded again in full.
 * - Updates incrementally: re-fetches the last few weeks and appends. If the overlap no
 *   longer matches (a split or dividend re-adjusted the history), the whole file is
 *   downloaded again.
 * - Crypto from Binance spot (BTCUSDT; BTC-USD is mapped to it), everything else from Yahoo.
 * - One writer at a time per symbol (lock file), files replaced atomically.
 *
 * Other tools call getDaily(): it reads the CSV, fetches what is missing first, then returns.
 * As a pi extension: /atw:data [update|status], and a background update of the watchlist,
 * holdings and ticker-bar symbols when the session starts. `bun extensions/market-data.ts`
 * (just data) updates the same list from the terminal.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { registerAtwCommand } from "./lib/atw-command";
import { allSymbols, holdingSymbols, loadSettings } from "./ticker";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const YEARS = 10;
const UA = { "User-Agent": "Mozilla/5.0 (Macintosh) pi-market-data" };
const DAY = 86_400_000;

// ============================================================================
// Pure helpers (exported for tests)
// ============================================================================

export interface Row {
  date: string; // YYYY-MM-DD (exchange date; UTC date for crypto)
  o: number;
  h: number;
  l: number;
  c: number;
  adj: number; // dividend- and split-adjusted close (= close for crypto)
  v: number;
}

export interface Meta {
  source: "binance" | "yahoo";
  symbol: string; // what the source is asked for: BTCUSDT, ^VIX, NVDA
  name?: string;
  tz?: string; // exchange time zone (Yahoo)
  years?: number; // window the file was downloaded with (files from before this field: 5)
  currency?: string;
}

export interface Key {
  key: string; // file name without .csv
  source: "binance" | "yahoo";
  symbol: string;
}

const PAIR = /^([A-Z0-9]{2,10})(USDT|USDC|FDUSD|BUSD)$/;

/** Any user / tool symbol → data file and source. BTC-USD → BTCUSDT (Binance), VIX → ^VIX (file VIX). */
export function dataKey(raw: string): Key {
  let s = (raw ?? "").trim().toUpperCase();
  if (!s) throw new Error("需要代码，如 NVDA、BTCUSDT");
  if (PAIR.test(s)) return { key: s, source: "binance", symbol: s };
  const coin = s.match(/^([A-Z0-9]{2,10})-USD$/);
  if (coin) return { key: `${coin[1]}USDT`, source: "binance", symbol: `${coin[1]}USDT` };
  if (s === "VIX") s = "^VIX";
  s = s.replace(/^([A-Z]+)\.([A-Z])$/, "$1-$2"); // BRK.B → BRK-B
  if (!/^\^?[A-Z0-9][A-Z0-9.\-=]{0,14}$/.test(s)) throw new Error(`代码无效：${raw}`);
  return { key: s.replace(/^\^/, ""), source: "yahoo", symbol: s };
}

const HEADER = "date,open,high,low,close,adj_close,volume";

export function toCsv(rows: Row[]): string {
  return [HEADER, ...rows.map((r) => [r.date, r.o, r.h, r.l, r.c, r.adj, r.v].join(","))].join("\n") + "\n";
}

export function parseCsv(text: string): Row[] {
  const lines = text.trim().split(/\r?\n/);
  if (lines[0]?.trim() !== HEADER) throw new Error(`CSV 表头不对：${lines[0]}`);
  return lines.slice(1).map((l, i) => {
    const [date, o, h, l2, c, adj, v] = l.split(",");
    const row = { date, o: +o, h: +h, l: +l2, c: +c, adj: +adj, v: +v };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || ![row.o, row.h, row.l, row.c].every(Number.isFinite)) throw new Error(`CSV 第 ${i + 2} 行无效：${l}`);
    return row;
  });
}

/** The first date still inside the window: same calendar day YEARS years ago. */
export function windowStart(today: string, years = YEARS): string {
  const [y, m, d] = today.split("-").map(Number);
  const t = new Date(Date.UTC(y - years, m - 1, d));
  return t.toISOString().slice(0, 10);
}

export function trim(rows: Row[], today: string): Row[] {
  const start = windowStart(today);
  return rows.filter((r) => r.date >= start);
}

/** Relative difference that still counts as "the same number" (Yahoo rounding noise). */
const SAME = 0.002;
const same = (a: number, b: number) => Math.abs(a - b) <= SAME * Math.max(Math.abs(a), Math.abs(b), 1e-9);

/**
 * Append fresh rows to the stored ones. Fresh rows win on the same date. If a date in the
 * overlap has a different close or adjusted close, the stored history was adjusted
 * (split / dividend): `adjusted` is true and the caller must download everything again.
 */
export function merge(stored: Row[], fresh: Row[]): { rows: Row[]; adjusted: boolean } {
  if (!fresh.length) return { rows: stored, adjusted: false };
  const first = fresh[0].date;
  const byDate = new Map(stored.map((r) => [r.date, r]));
  // compare only completed overlap bars; the last stored bar may be the one most recently closed
  const adjusted = fresh.some((f) => {
    const s = byDate.get(f.date);
    return s ? !same(s.c, f.c) || !same(s.adj, f.adj) : false;
  });
  return { rows: [...stored.filter((r) => r.date < first), ...fresh], adjusted };
}

/** Calendar date (YYYY-MM-DD) and minutes after midnight of `ms` in time zone `tz`. */
export function localParts(ms: number, tz: string): { date: string; minutes: number; weekday: number } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" })
      .formatToParts(new Date(ms))
      .map((x) => [x.type, x.value]),
  );
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday);
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute), weekday };
}

const prevDate = (date: string) => new Date(Date.parse(date + "T00:00:00Z") - DAY).toISOString().slice(0, 10);

/**
 * The latest date whose daily bar must be closed by `now`. Crypto: yesterday (UTC).
 * Stocks: today after 16:30 local on a weekday, otherwise the previous weekday.
 * Holidays are not known: on a holiday this date has no bar, which is handled by the
 * "checked recently" rule in isStale.
 */
export function lastClosedDate(source: "binance" | "yahoo", tz: string | undefined, now: number): string {
  if (source === "binance") return prevDate(new Date(now).toISOString().slice(0, 10));
  const { date, minutes, weekday } = localParts(now, tz || "America/New_York");
  let d = weekday >= 1 && weekday <= 5 && minutes >= 16 * 60 + 30 ? date : prevDate(date);
  for (let i = 0; i < 7; i++) {
    const wd = new Date(d + "T12:00:00Z").getUTCDay();
    if (wd >= 1 && wd <= 5) break;
    d = prevDate(d);
  }
  return d;
}

const RECHECK_MS = 6 * 3_600_000;

/** Needs an update: no file, or a closed bar is missing and we have not checked in the last 6 hours. */
export function isStale(rows: Row[], meta: Meta, checkedAt: number, now: number): boolean {
  if (!rows.length) return true;
  const want = lastClosedDate(meta.source, meta.tz, now);
  return rows[rows.length - 1].date < want && now - checkedAt > RECHECK_MS;
}

// ============================================================================
// Fetching
// ============================================================================

async function getJson(url: string, signal?: AbortSignal): Promise<any> {
  const res = await fetch(url, { headers: UA, signal });
  const text = await res.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (res.status === 404 || (res.status === 400 && /invalid symbol/i.test(text))) throw new Error("代码不存在（数据源查无此代码）");
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}：${body?.msg ?? body?.chart?.error?.description ?? text.slice(0, 200)}`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return body;
}

/** Binance daily klines from `startMs`; the bar that is still forming is dropped. */
export async function fetchBinance(pair: string, startMs: number, now = Date.now(), signal?: AbortSignal): Promise<Row[]> {
  const rows: Row[] = [];
  let from = startMs;
  for (let page = 0; page < 10; page++) {
    const batch = (await getJson(`https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(pair)}&interval=1d&startTime=${from}&limit=1000`, signal)) as any[][];
    for (const k of batch) {
      if (Number(k[6]) >= now) continue; // close time in the future: still forming
      const c = +k[4];
      rows.push({ date: new Date(+k[0]).toISOString().slice(0, 10), o: +k[1], h: +k[2], l: +k[3], c, adj: c, v: +k[5] });
    }
    if (batch.length < 1000) break;
    from = Number(batch[batch.length - 1][0]) + DAY;
  }
  return rows;
}

/** Yahoo daily bars between two times; the bar of a session that has not ended is dropped. */
export async function fetchYahoo(symbol: string, startMs: number, now = Date.now(), signal?: AbortSignal): Promise<{ rows: Row[]; meta: Partial<Meta> }> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&period1=${Math.floor(startMs / 1000)}&period2=${Math.floor(now / 1000)}&includePrePost=false&events=div,split`;
  const r = (await getJson(url, signal))?.chart?.result?.[0];
  if (!r) throw new Error(`Yahoo 没有 ${symbol} 的数据`);
  const tz: string = r.meta?.exchangeTimezoneName ?? "America/New_York";
  const q = r.indicators?.quote?.[0] ?? {};
  const adj = r.indicators?.adjclose?.[0]?.adjclose ?? [];
  const sessionEnd = (r.meta?.currentTradingPeriod?.regular?.end ?? 0) * 1000;
  const rows: Row[] = [];
  (r.timestamp ?? []).forEach((t: number, i: number) => {
    const [o, h, l, c] = [q.open?.[i], q.high?.[i], q.low?.[i], q.close?.[i]];
    if ([o, h, l, c].some((x) => x == null || !Number.isFinite(x))) return;
    rows.push({ date: localParts(t * 1000, tz).date, o, h, l, c, adj: Number.isFinite(adj[i]) ? adj[i] : c, v: q.volume?.[i] ?? 0 });
  });
  // today's bar while today's session has not ended is still forming
  const last = rows[rows.length - 1];
  if (last && last.date === localParts(now, tz).date && now < sessionEnd) rows.pop();
  return { rows, meta: { name: r.meta?.longName ?? r.meta?.shortName, tz, currency: r.meta?.currency } };
}

export interface Quote {
  symbol: string;
  price: number; // latest regular-session price
  time: string; // ISO time of that price
  high: number; // session high so far
  low: number; // session low so far
  prevClose: number;
}

/** The regular session so far (5-minute bars) and the latest price. Yahoo; free quotes can lag up to ~15 minutes. */
export function parseIntraday(json: any, symbol: string): Quote {
  const r = json?.chart?.result?.[0];
  if (!r) throw new Error(`Yahoo 没有 ${symbol} 的盘中数据`);
  const m = r.meta ?? {};
  const q = r.indicators?.quote?.[0] ?? {};
  const start = m.currentTradingPeriod?.regular?.start ?? 0;
  const highs: number[] = [], lows: number[] = [];
  (r.timestamp ?? []).forEach((t: number, i: number) => {
    if (t < start) return; // pre-market
    if (Number.isFinite(q.high?.[i])) highs.push(q.high[i]);
    if (Number.isFinite(q.low?.[i])) lows.push(q.low[i]);
  });
  const price = Number(m.regularMarketPrice);
  if (!Number.isFinite(price)) throw new Error(`Yahoo 没有 ${symbol} 的现价`);
  return {
    symbol,
    price,
    time: new Date(Number(m.regularMarketTime ?? 0) * 1000).toISOString(),
    high: Math.max(price, ...highs, Number(m.regularMarketDayHigh) || -Infinity),
    low: Math.min(price, ...lows, Number(m.regularMarketDayLow) || Infinity),
    prevClose: Number(m.chartPreviousClose ?? m.previousClose),
  };
}

export async function fetchIntraday(raw: string, signal?: AbortSignal): Promise<Quote> {
  const k = dataKey(raw);
  if (k.source !== "yahoo") throw new Error(`${raw}：盘中检查只支持美股`);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(k.symbol)}?interval=5m&range=1d&includePrePost=false`;
  return parseIntraday(await getJson(url, signal), k.key);
}

// ============================================================================
// Store
// ============================================================================

export const dataDir = (root = ROOT) => join(root, "data");
const csvPath = (root: string, key: string) => join(dataDir(root), `${key}.csv`);
const metaPath = (root: string, key: string) => join(dataDir(root), ".meta", `${key}.json`);

function writeAtomic(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One writer per symbol across processes (experts run in parallel). */
export async function withLock<T>(root: string, key: string, fn: () => Promise<T>, timeoutMs = 120_000): Promise<T> {
  const dir = join(dataDir(root), ".locks");
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, `${key}.lock`);
  const t0 = Date.now();
  for (;;) {
    try {
      closeSync(openSync(lock, "wx"));
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > timeoutMs) unlinkSync(lock); // left by a crashed process
      } catch {
        // removed by its owner in the meantime
      }
      if (Date.now() - t0 > timeoutMs) throw new Error(`等待 ${key} 的数据锁超时`);
      await sleep(150);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      unlinkSync(lock);
    } catch {
      // already gone
    }
  }
}

function readStored(root: string, k: Key): { rows: Row[]; meta: Meta; checkedAt: number } {
  const path = csvPath(root, k.key);
  let meta: Meta = { source: k.source, symbol: k.symbol };
  try {
    meta = { ...meta, ...JSON.parse(readFileSync(metaPath(root, k.key), "utf8")) };
  } catch {
    // no meta yet
  }
  if (!existsSync(path)) return { rows: [], meta, checkedAt: 0 };
  return { rows: parseCsv(readFileSync(path, "utf8")), meta, checkedAt: statSync(path).mtimeMs };
}

export interface Daily {
  key: string;
  rows: Row[];
  meta: Meta;
  path: string;
  /** true when the file holds the symbol's whole history (younger than the window) */
  complete: boolean;
  updated: "none" | "appended" | "full";
}

export interface FetchFns {
  binance: typeof fetchBinance;
  yahoo: typeof fetchYahoo;
}
const LIVE: FetchFns = { binance: fetchBinance, yahoo: fetchYahoo };

async function download(k: Key, meta: Meta, startMs: number, now: number, f: FetchFns, signal?: AbortSignal): Promise<{ rows: Row[]; meta: Meta }> {
  if (k.source === "binance") return { rows: await f.binance(k.symbol, startMs, now, signal), meta };
  const r = await f.yahoo(k.symbol, startMs, now, signal);
  return { rows: r.rows, meta: { ...meta, ...Object.fromEntries(Object.entries(r.meta).filter(([, v]) => v)) } };
}

/**
 * Daily bars for a symbol from data/, fetching first what is missing. Use this everywhere a
 * tool needs daily trading data.
 */
export async function getDaily(raw: string, opts: { root?: string; now?: number; signal?: AbortSignal; fetch?: FetchFns; force?: boolean } = {}): Promise<Daily> {
  const root = opts.root ?? ROOT;
  const now = opts.now ?? Date.now();
  const f = opts.fetch ?? LIVE;
  const k = dataKey(raw);
  const today = new Date(now).toISOString().slice(0, 10);
  const start = windowStart(today);

  const finish = (rows: Row[], meta: Meta, updated: Daily["updated"]): Daily => ({
    key: k.key,
    rows,
    meta,
    path: csvPath(root, k.key),
    // the first bar starts well after the window start → the symbol is younger than the window
    complete: rows.length > 0 && Date.parse(rows[0].date) - Date.parse(start) > 10 * DAY,
    updated,
  });

  const first = readStored(root, k);
  const firstShort = first.rows.length > 0 && (first.meta.years ?? 5) < YEARS;
  if (!opts.force && !firstShort && !isStale(first.rows, first.meta, first.checkedAt, now)) return finish(first.rows, first.meta, "none");

  return withLock(root, k.key, async () => {
    // another process may have updated it while we waited for the lock
    const cur = readStored(root, k);
    const shortWindow = cur.rows.length > 0 && (cur.meta.years ?? 5) < YEARS;
    if (!opts.force && !shortWindow && !isStale(cur.rows, cur.meta, cur.checkedAt, now)) return finish(cur.rows, cur.meta, "none");

    let rows: Row[];
    let meta = cur.meta;
    let updated: Daily["updated"];
    const full = async () => {
      const r = await download(k, meta, Date.parse(start + "T00:00:00Z"), now, f, opts.signal);
      meta = r.meta;
      return r.rows;
    };
    if (!cur.rows.length || shortWindow) {
      rows = await full();
      updated = "full";
    } else {
      const from = Date.parse(cur.rows[cur.rows.length - 1].date + "T00:00:00Z") - 21 * DAY;
      const r = await download(k, meta, from, now, f, opts.signal);
      meta = r.meta;
      const m = merge(cur.rows, r.rows);
      if (m.adjusted) {
        rows = await full();
        updated = "full";
      } else {
        rows = m.rows;
        updated = m.rows.length > cur.rows.length ? "appended" : "none";
      }
    }
    if (!rows.length) throw new Error(`${k.symbol} 没有拿到任何日线（代码是否存在？）`);
    rows = trim(rows, today);
    meta = { ...meta, years: YEARS };
    writeAtomic(csvPath(root, k.key), toCsv(rows));
    writeAtomic(metaPath(root, k.key), JSON.stringify(meta, null, 2) + "\n");
    utimesSync(csvPath(root, k.key), new Date(now), new Date(now)); // "checked at"
    return finish(rows, meta, updated);
  });
}

/** Symbols the database keeps up to date: ticker-bar defaults, watchlist, holdings. */
export function trackedSymbols(root = ROOT): string[] {
  let watch: string[] = [];
  try {
    watch = loadSettings(join(root, "ticker.json")).watchlist;
  } catch {
    // unreadable ticker.json: defaults and holdings still count
  }
  const keys = new Map<string, string>();
  for (const s of allSymbols({ enabled: true, watchlist: watch }, holdingSymbols(join(root, "portfolio.json")))) {
    try {
      keys.set(dataKey(s).key, s);
    } catch {
      // skip invalid
    }
  }
  return [...keys.values()];
}

/**
 * What an update covers: nothing → tracked symbols; "all" → tracked + every CSV in data/;
 * otherwise the symbols given ("NVDA AAPL", "NVDA, AAPL"). Same for /atw:data update and just data.
 */
export function updateTargets(args: string, root = ROOT): { symbols: string[]; scope: string; bad: string[] } {
  const words = args.split(/[\s,，;；、]+/).filter(Boolean);
  const byKey = new Map<string, string>();
  const add = (s: string) => {
    const k = dataKey(s).key;
    if (!byKey.has(k)) byKey.set(k, s);
  };
  if (!words.length || (words.length === 1 && words[0].toLowerCase() === "all")) {
    trackedSymbols(root).forEach(add);
    if (words.length) dataStatus(root).forEach((f) => add(f.key));
    return { symbols: [...byKey.values()], scope: words.length ? "data/ 里的全部代码" : "跟踪中的代码（行情条、自选、持仓）", bad: [] };
  }
  const bad: string[] = [];
  for (const w of words) {
    try {
      add(w);
    } catch {
      bad.push(w);
    }
  }
  return { symbols: [...byKey.values()], scope: "指定的代码", bad };
}

export interface UpdateResult {
  symbol: string;
  key?: string;
  ok: boolean;
  updated?: Daily["updated"];
  rows?: number;
  last?: string;
  error?: string;
}

export async function updateAll(symbols: string[], opts: { root?: string; concurrency?: number; signal?: AbortSignal; force?: boolean } = {}): Promise<UpdateResult[]> {
  const out: UpdateResult[] = new Array(symbols.length);
  let next = 0;
  const lane = async () => {
    while (next < symbols.length) {
      const i = next++;
      const s = symbols[i];
      try {
        const d = await getDaily(s, { root: opts.root, signal: opts.signal, force: opts.force });
        out[i] = { symbol: s, key: d.key, ok: true, updated: d.updated, rows: d.rows.length, last: d.rows[d.rows.length - 1]?.date };
      } catch (e) {
        out[i] = { symbol: s, ok: false, error: (e as Error).message };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.concurrency ?? 4, symbols.length) }, lane));
  return out;
}

export interface FileStatus {
  key: string;
  rows: number;
  first: string;
  last: string;
  tracked: boolean;
}

export function dataStatus(root = ROOT): FileStatus[] {
  const dir = dataDir(root);
  if (!existsSync(dir)) return [];
  const tracked = new Set(trackedSymbols(root).map((s) => dataKey(s).key));
  return readdirSync(dir)
    .filter((f) => f.endsWith(".csv"))
    .sort()
    .map((f) => {
      const key = f.slice(0, -4);
      const lines = readFileSync(join(dir, f), "utf8").trim().split("\n");
      return { key, rows: lines.length - 1, first: lines[1]?.split(",")[0] ?? "", last: lines[lines.length - 1]?.split(",")[0] ?? "", tracked: tracked.has(key) };
    });
}

export function formatUpdate(results: UpdateResult[]): string {
  const word = { full: "首次 / 重新下载", appended: "追加新数据", none: "已是最新" } as const;
  return results
    .map((r) => (r.ok ? `✅ ${r.key}：${word[r.updated!]}，${r.rows} 行，最新 ${r.last}` : `❌ ${r.symbol}：${r.error}`))
    .join("\n");
}

export function formatStatus(files: FileStatus[]): string {
  if (!files.length) return "data/ 还是空的：运行 /atw:data update 或 just data。";
  return files.map((f) => `${f.tracked ? "●" : "○"} ${f.key.padEnd(10)} ${String(f.rows).padStart(5)} 行  ${f.first} → ${f.last}`).join("\n") + "\n● 自动更新（行情条 / 自选 / 持仓）  ○ 专家用过、不再自动更新（用到时照样会补齐）";
}

// ============================================================================
// pi extension + CLI
// ============================================================================

export default function marketDataExtension(pi: ExtensionAPI) {
  pi.on("session_start", async (_e, ctx) => {
    if (!ctx.hasUI || process.env.COMMITTEE_DATA_AUTO === "off") return;
    // background: never delays the session; failures show once
    void updateAll(trackedSymbols()).then((r) => {
      const bad = r.filter((x) => !x.ok);
      if (bad.length) ctx.ui.notify(`市场数据库：${bad.length} 个代码更新失败（/atw:data status 查看）\n${formatUpdate(bad)}`, "warning");
    });
  });

  registerAtwCommand(pi, "data", {
    description: "市场数据库：/atw:data status | update（跟踪中的代码）| update all（全部 CSV）| update NVDA AAPL（指定代码）",
    getArgumentCompletions: (prefix: string) =>
      ["status", "update", "update all"].filter((x) => x.startsWith(prefix)).map((x) => ({ value: x, label: x })),
    handler: async (args, ctx) => {
      const [cmd = "status", ...rest] = (args ?? "").trim().split(/\s+/).filter(Boolean);
      if (cmd === "status") return ctx.ui.notify(formatStatus(dataStatus()), "info");
      if (cmd !== "update") return ctx.ui.notify("用法：/atw:data status | update | update all | update 代码…（如 NVDA AAPL）", "error");
      const t = updateTargets(rest.join(" "));
      if (!t.symbols.length) return ctx.ui.notify(`没有可更新的代码${t.bad.length ? `；无法识别：${t.bad.join(" ")}` : ""}`, "error");
      ctx.ui.notify(`正在更新${t.scope}：${t.symbols.length} 个…`, "info");
      const results = await updateAll(t.symbols);
      ctx.ui.notify(formatUpdate(results) + (t.bad.length ? `\n无法识别：${t.bad.join(" ")}` : ""), results.every((r) => r.ok) && !t.bad.length ? "info" : "warning");
    },
  });
}

if (import.meta.main) {
  const t = updateTargets(process.argv.slice(2).join(" "));
  console.log(`更新${t.scope}：${t.symbols.length} 个 → ${dataDir()}`);
  const results = await updateAll(t.symbols);
  console.log(formatUpdate(results));
  if (t.bad.length) console.log(`无法识别：${t.bad.join(" ")}`);
  process.exit(results.every((r) => r.ok) && !t.bad.length ? 0 : 1);
}
