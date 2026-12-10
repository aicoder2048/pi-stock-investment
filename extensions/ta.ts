/**
 * ta.ts — pi extension: technical-analysis tools.
 *
 * Registers 33 tools, all prefixed `ta_`:
 *   - 23 classic indicators (SMA, EMA, RSI, MACD, Bollinger, ...)
 *   - 10 "signature" tools from the Speculation Lab video
 *     https://www.youtube.com/watch?v=XGprSA41GNA
 *
 * Every tool loads its own candles: Binance spot (crypto, via data-api.binance.vision),
 * Yahoo Finance (stocks / ETFs / indices), or a local CSV/JSON file. Only CLOSED bars are
 * used: a bar that is still forming is dropped. Daily bars come from the market database
 * (data/, market-data.ts), which fetches what is missing first; intraday and weekly bars,
 * and daily requests longer than its 10 years, are downloaded live.
 *
 * Several signature tools re-implement closed or unseen TradingView scripts from the rules
 * spoken in the video. Their descriptions and outputs say "近似实现" (approximation).
 *
 * Load with: pi -e ./extensions/ta.ts
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import { readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { getDaily } from "./market-data";

// ============================================================================
// Types
// ============================================================================

export interface Bar {
  t: number; // open time, ms UTC
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface Series {
  symbol: string;
  source: string;
  interval: string;
  barMs: number;
  bars: Bar[];
  note: string;
}

export const INTERVALS = ["1m", "5m", "15m", "30m", "1h", "2h", "4h", "1d", "1w"] as const;
export type Interval = (typeof INTERVALS)[number];

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export const INTERVAL_MS: Record<Interval, number> = {
  "1m": MIN,
  "5m": 5 * MIN,
  "15m": 15 * MIN,
  "30m": 30 * MIN,
  "1h": HOUR,
  "2h": 2 * HOUR,
  "4h": 4 * HOUR,
  "1d": DAY,
  "1w": 7 * DAY,
};

const SOURCES = ["auto", "binance", "yahoo", "file"] as const;
type Source = (typeof SOURCES)[number];

// ============================================================================
// Math primitives (pure, exported for tests)
// ============================================================================

const ok = (x: number) => Number.isFinite(x);
const nans = (n: number) => new Array<number>(n).fill(NaN);

/** Simple moving average; NaN until a full window of valid values. */
export function sma(src: number[], n: number): number[] {
  const out = nans(src.length);
  let sum = 0;
  let valid = 0;
  for (let i = 0; i < src.length; i++) {
    if (ok(src[i])) {
      sum += src[i];
      valid++;
    }
    if (i >= n && ok(src[i - n])) {
      sum -= src[i - n];
      valid--;
    }
    if (i >= n - 1 && valid === n) out[i] = sum / n;
  }
  return out;
}

/** Exponential smoothing seeded with the SMA of the first n valid values. */
function smooth(src: number[], n: number, alpha: number): number[] {
  const out = nans(src.length);
  let prev = NaN;
  let run = 0;
  let sum = 0;
  for (let i = 0; i < src.length; i++) {
    const x = src[i];
    if (!ok(prev)) {
      if (ok(x)) {
        sum += x;
        run++;
        if (run === n) {
          prev = sum / n;
          out[i] = prev;
        }
      } else {
        sum = 0;
        run = 0;
      }
      continue;
    }
    if (ok(x)) prev = alpha * x + (1 - alpha) * prev;
    out[i] = prev;
  }
  return out;
}

export const ema = (src: number[], n: number) => smooth(src, n, 2 / (n + 1));
/** Wilder's moving average (RMA), as used by RSI / ATR / ADX. */
export const rma = (src: number[], n: number) => smooth(src, n, 1 / n);

export function wma(src: number[], n: number): number[] {
  const out = nans(src.length);
  const denom = (n * (n + 1)) / 2;
  for (let i = n - 1; i < src.length; i++) {
    let s = 0;
    let good = true;
    for (let k = 0; k < n; k++) {
      const x = src[i - k];
      if (!ok(x)) {
        good = false;
        break;
      }
      s += x * (n - k);
    }
    if (good) out[i] = s / denom;
  }
  return out;
}

/** Population standard deviation (TradingView ta.stdev). */
export function stdev(src: number[], n: number): number[] {
  const mean = sma(src, n);
  const out = nans(src.length);
  for (let i = n - 1; i < src.length; i++) {
    if (!ok(mean[i])) continue;
    let s = 0;
    for (let k = 0; k < n; k++) s += (src[i - k] - mean[i]) ** 2;
    out[i] = Math.sqrt(s / n);
  }
  return out;
}

export function highest(src: number[], n: number): number[] {
  const out = nans(src.length);
  for (let i = n - 1; i < src.length; i++) {
    let m = -Infinity;
    for (let k = 0; k < n; k++) m = Math.max(m, src[i - k]);
    out[i] = ok(m) ? m : NaN;
  }
  return out;
}

export function lowest(src: number[], n: number): number[] {
  const out = nans(src.length);
  for (let i = n - 1; i < src.length; i++) {
    let m = Infinity;
    for (let k = 0; k < n; k++) m = Math.min(m, src[i - k]);
    out[i] = ok(m) ? m : NaN;
  }
  return out;
}

const col = (bars: Bar[], k: keyof Bar) => bars.map((b) => b[k]);
const hl2 = (bars: Bar[]) => bars.map((b) => (b.h + b.l) / 2);
const hlc3 = (bars: Bar[]) => bars.map((b) => (b.h + b.l + b.c) / 3);

export function rsi(src: number[], n = 14): number[] {
  const gains = nans(src.length);
  const losses = nans(src.length);
  for (let i = 1; i < src.length; i++) {
    const d = src[i] - src[i - 1];
    gains[i] = Math.max(d, 0);
    losses[i] = Math.max(-d, 0);
  }
  const up = rma(gains, n);
  const dn = rma(losses, n);
  return up.map((u, i) => {
    if (!ok(u) || !ok(dn[i])) return NaN;
    if (dn[i] === 0) return 100;
    if (u === 0) return 0;
    return 100 - 100 / (1 + u / dn[i]);
  });
}

export function macd(src: number[], fast = 12, slow = 26, signal = 9) {
  const f = ema(src, fast);
  const s = ema(src, slow);
  const line = f.map((x, i) => x - s[i]);
  const sig = ema(line, signal);
  const hist = line.map((x, i) => x - sig[i]);
  return { line, signal: sig, hist };
}

export function trueRange(bars: Bar[]): number[] {
  return bars.map((b, i) =>
    i === 0 ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c)),
  );
}

export const atr = (bars: Bar[], n = 14) => rma(trueRange(bars), n);

/**
 * ADX / DMI. smoothing "rma" = TradingView built-in ta.dmi;
 * "sma" = the popular community "ADX and DI" script (ADX = SMA of DX), which reads higher.
 */
export function adx(bars: Bar[], n = 14, smoothing: "sma" | "rma" = "sma") {
  const len = bars.length;
  const pdm = nans(len);
  const mdm = nans(len);
  const tr = trueRange(bars);
  tr[0] = NaN;
  for (let i = 1; i < len; i++) {
    const up = bars[i].h - bars[i - 1].h;
    const dn = bars[i - 1].l - bars[i].l;
    pdm[i] = up > dn && up > 0 ? up : 0;
    mdm[i] = dn > up && dn > 0 ? dn : 0;
  }
  const trS = rma(tr, n);
  const pS = rma(pdm, n);
  const mS = rma(mdm, n);
  const plusDI = pS.map((p, i) => (100 * p) / trS[i]);
  const minusDI = mS.map((m, i) => (100 * m) / trS[i]);
  const dx = plusDI.map((p, i) => {
    const s = p + minusDI[i];
    return s === 0 ? 0 : (100 * Math.abs(p - minusDI[i])) / s;
  });
  const adxLine = smoothing === "sma" ? sma(dx, n) : rma(dx, n);
  return { adx: adxLine, plusDI, minusDI };
}

export function stochastic(bars: Bar[], kLen = 14, smoothK = 3, dLen = 3) {
  const hh = highest(col(bars, "h"), kLen);
  const ll = lowest(col(bars, "l"), kLen);
  const raw = bars.map((b, i) => (hh[i] === ll[i] ? 50 : (100 * (b.c - ll[i])) / (hh[i] - ll[i])));
  const k = sma(raw, smoothK);
  return { k, d: sma(k, dLen) };
}

export function stochRsi(src: number[], rsiLen = 14, stochLen = 14, kLen = 3, dLen = 3) {
  const r = rsi(src, rsiLen);
  const hh = highest(r, stochLen);
  const ll = lowest(r, stochLen);
  const raw = r.map((x, i) => (!ok(hh[i]) ? NaN : hh[i] === ll[i] ? 50 : (100 * (x - ll[i])) / (hh[i] - ll[i])));
  const k = sma(raw, kLen);
  return { k, d: sma(k, dLen) };
}

export function bollinger(src: number[], n = 20, mult = 2) {
  const basis = sma(src, n);
  const dev = stdev(src, n);
  return {
    basis,
    upper: basis.map((b, i) => b + mult * dev[i]),
    lower: basis.map((b, i) => b - mult * dev[i]),
  };
}

export function cci(bars: Bar[], n = 20): number[] {
  const tp = hlc3(bars);
  const ma = sma(tp, n);
  return tp.map((x, i) => {
    if (!ok(ma[i])) return NaN;
    let md = 0;
    for (let k = 0; k < n; k++) md += Math.abs(tp[i - k] - ma[i]);
    md /= n;
    return md === 0 ? 0 : (x - ma[i]) / (0.015 * md);
  });
}

export function williamsR(bars: Bar[], n = 14): number[] {
  const hh = highest(col(bars, "h"), n);
  const ll = lowest(col(bars, "l"), n);
  return bars.map((b, i) => (hh[i] === ll[i] ? -50 : (-100 * (hh[i] - b.c)) / (hh[i] - ll[i])));
}

export function mfi(bars: Bar[], n = 14): number[] {
  const tp = hlc3(bars);
  const out = nans(bars.length);
  for (let i = n; i < bars.length; i++) {
    let pos = 0;
    let neg = 0;
    for (let k = 0; k < n; k++) {
      const j = i - k;
      const flow = tp[j] * bars[j].v;
      if (tp[j] > tp[j - 1]) pos += flow;
      else if (tp[j] < tp[j - 1]) neg += flow;
    }
    out[i] = neg === 0 ? 100 : 100 - 100 / (1 + pos / neg);
  }
  return out;
}

export function obv(bars: Bar[]): number[] {
  const out = [0];
  for (let i = 1; i < bars.length; i++) {
    const d = bars[i].c - bars[i - 1].c;
    out.push(out[i - 1] + (d > 0 ? bars[i].v : d < 0 ? -bars[i].v : 0));
  }
  return out;
}

/** VWAP, reset each UTC day for intraday bars; cumulative over the loaded data otherwise. */
export function vwap(bars: Bar[], barMs: number): number[] {
  let pv = 0;
  let vol = 0;
  let day = -1;
  return bars.map((b) => {
    const d = Math.floor(b.t / DAY);
    if (barMs < DAY && d !== day) {
      pv = 0;
      vol = 0;
      day = d;
    }
    const tp = (b.h + b.l + b.c) / 3;
    pv += tp * b.v;
    vol += b.v;
    return vol === 0 ? tp : pv / vol;
  });
}

export function ichimoku(bars: Bar[], conv = 9, base = 26, spanB = 52, disp = 26) {
  const h = col(bars, "h");
  const l = col(bars, "l");
  const mid = (n: number) => {
    const hh = highest(h, n);
    const ll = lowest(l, n);
    return hh.map((x, i) => (x + ll[i]) / 2);
  };
  const tenkan = mid(conv);
  const kijun = mid(base);
  const aRaw = tenkan.map((x, i) => (x + kijun[i]) / 2);
  const bRaw = mid(spanB);
  const shift = disp - 1; // TradingView plots the cloud displacement-1 bars ahead
  const spanA = bars.map((_, i) => (i >= shift ? aRaw[i - shift] : NaN));
  const spanBv = bars.map((_, i) => (i >= shift ? bRaw[i - shift] : NaN));
  return { tenkan, kijun, spanA, spanB: spanBv };
}

export function donchian(bars: Bar[], n = 20) {
  const upper = highest(col(bars, "h"), n);
  const lower = lowest(col(bars, "l"), n);
  return { upper, lower, mid: upper.map((u, i) => (u + lower[i]) / 2) };
}

export function keltner(bars: Bar[], n = 20, mult = 2, atrLen = 10) {
  const mid = ema(col(bars, "c"), n);
  const a = atr(bars, atrLen);
  return { mid, upper: mid.map((m, i) => m + mult * a[i]), lower: mid.map((m, i) => m - mult * a[i]) };
}

export function psar(bars: Bar[], start = 0.02, inc = 0.02, max = 0.2) {
  const sar = nans(bars.length);
  const dir = nans(bars.length);
  if (bars.length < 2) return { sar, dir };
  let up = bars[1].c >= bars[0].c;
  let s = up ? bars[0].l : bars[0].h;
  let ep = up ? bars[0].h : bars[0].l;
  let af = start;
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i];
    s = s + af * (ep - s);
    if (up) {
      s = Math.min(s, bars[i - 1].l, bars[Math.max(i - 2, 0)].l);
      if (b.l < s) {
        up = false;
        s = ep;
        ep = b.l;
        af = start;
      } else if (b.h > ep) {
        ep = b.h;
        af = Math.min(af + inc, max);
      }
    } else {
      s = Math.max(s, bars[i - 1].h, bars[Math.max(i - 2, 0)].h);
      if (b.h > s) {
        up = true;
        s = ep;
        ep = b.h;
        af = start;
      } else if (b.l < ep) {
        ep = b.l;
        af = Math.min(af + inc, max);
      }
    }
    sar[i] = s;
    dir[i] = up ? 1 : -1;
  }
  return { sar, dir };
}

export function roc(src: number[], n = 12): number[] {
  return src.map((x, i) => (i >= n ? (100 * (x - src[i - n])) / src[i - n] : NaN));
}

/** Choppiness Index: > ~61.8 means ranging, < ~38.2 means trending. */
export function choppiness(bars: Bar[], n = 14): number[] {
  const tr = trueRange(bars);
  const hh = highest(col(bars, "h"), n);
  const ll = lowest(col(bars, "l"), n);
  return bars.map((_, i) => {
    if (i < n - 1 || hh[i] === ll[i]) return NaN;
    let s = 0;
    for (let k = 0; k < n; k++) s += tr[i - k];
    return (100 * Math.log10(s / (hh[i] - ll[i]))) / Math.log10(n);
  });
}

/** SuperTrend (TradingView algorithm). trend: +1 bullish (line below price), -1 bearish. */
export function supertrend(bars: Bar[], atrLen = 10, factor = 3) {
  const a = atr(bars, atrLen);
  const src = hl2(bars);
  const line = nans(bars.length);
  const trend = nans(bars.length);
  let prevUpper = NaN;
  let prevLower = NaN;
  let prevLine = NaN;
  for (let i = 0; i < bars.length; i++) {
    if (!ok(a[i])) continue;
    let upper = src[i] + factor * a[i];
    let lower = src[i] - factor * a[i];
    const pc = i > 0 ? bars[i - 1].c : bars[i].c;
    if (ok(prevLower)) lower = lower > prevLower || pc < prevLower ? lower : prevLower;
    if (ok(prevUpper)) upper = upper < prevUpper || pc > prevUpper ? upper : prevUpper;
    let t: number;
    if (!ok(prevLine)) t = -1;
    else if (prevLine === prevUpper) t = bars[i].c > upper ? 1 : -1;
    else t = bars[i].c < lower ? -1 : 1;
    line[i] = t === 1 ? lower : upper;
    trend[i] = t;
    prevUpper = upper;
    prevLower = lower;
    prevLine = line[i];
  }
  return { line, trend };
}

/** HalfTrend (everget). trend: +1 up, -1 down. */
export function halftrend(bars: Bar[], amplitude = 2, channelDeviation = 2) {
  const h = col(bars, "h");
  const l = col(bars, "l");
  const hh = highest(h, amplitude);
  const ll = lowest(l, amplitude);
  const highma = sma(h, amplitude);
  const lowma = sma(l, amplitude);
  const a2 = atr(bars, 100).map((x) => x / 2);
  const line = nans(bars.length);
  const trendOut = nans(bars.length);
  let trend = 0; // 0 = up, 1 = down (Pine convention)
  let nextTrend = 0;
  let maxLowPrice = bars.length > 0 ? bars[0].l : NaN;
  let minHighPrice = bars.length > 0 ? bars[0].h : NaN;
  let up = NaN;
  let down = NaN;
  let prevTrend = NaN;
  for (let i = 0; i < bars.length; i++) {
    if (!ok(hh[i]) || !ok(highma[i])) continue;
    if (nextTrend === 1) {
      maxLowPrice = Math.max(ll[i], maxLowPrice);
      if (highma[i] < maxLowPrice && bars[i].c < (i > 0 ? bars[i - 1].l : bars[i].l)) {
        trend = 1;
        nextTrend = 0;
        minHighPrice = hh[i];
      }
    } else {
      minHighPrice = Math.min(hh[i], minHighPrice);
      if (lowma[i] > minHighPrice && bars[i].c > (i > 0 ? bars[i - 1].h : bars[i].h)) {
        trend = 0;
        nextTrend = 1;
        maxLowPrice = ll[i];
      }
    }
    if (trend === 0) {
      if (ok(prevTrend) && prevTrend !== 0) up = ok(down) ? down : up;
      else up = ok(up) ? Math.max(maxLowPrice, up) : maxLowPrice;
      line[i] = up;
    } else {
      if (ok(prevTrend) && prevTrend !== 1) down = ok(up) ? up : down;
      else down = ok(down) ? Math.min(minHighPrice, down) : minHighPrice;
      line[i] = down;
    }
    trendOut[i] = trend === 0 ? 1 : -1;
    prevTrend = trend;
  }
  void a2; // channel deviation only affects the drawn bands, not the trend
  void channelDeviation;
  return { line, trend: trendOut };
}

/** WaveTrend wt1 (LazyBear). */
export function wavetrend(bars: Bar[], n1 = 10, n2 = 11): number[] {
  const ap = hlc3(bars);
  const esa = ema(ap, n1);
  const d = ema(
    ap.map((x, i) => Math.abs(x - esa[i])),
    n1,
  );
  const ci = ap.map((x, i) => (x - esa[i]) / (0.015 * d[i]));
  return ema(ci, n2);
}

/** Indices of confirmed swing highs / lows (left/right strength). */
export function pivots(src: number[], left: number, right: number, kind: "high" | "low"): number[] {
  const out: number[] = [];
  for (let i = left; i < src.length - right; i++) {
    let isPivot = true;
    for (let k = i - left; k <= i + right && isPivot; k++) {
      if (k === i) continue;
      if (kind === "high") isPivot = k < i ? src[k] < src[i] : src[k] <= src[i];
      else isPivot = k < i ? src[k] > src[i] : src[k] >= src[i];
    }
    if (isPivot) out.push(i);
  }
  return out;
}

/** Bucket bars into a coarser timeframe (UTC-aligned). */
export function resample(bars: Bar[], ms: number): Bar[] {
  const out: Bar[] = [];
  for (const b of bars) {
    const t = Math.floor(b.t / ms) * ms;
    const last = out[out.length - 1];
    if (last && last.t === t) {
      last.h = Math.max(last.h, b.h);
      last.l = Math.min(last.l, b.l);
      last.c = b.c;
      last.v += b.v;
    } else out.push({ t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v });
  }
  return out;
}

export interface TradeResult {
  outcome: "win" | "loss" | "open";
  exitIdx: number;
}

/**
 * Walk forward from `from` and report whether target or stop is hit first.
 * A bar touching both counts as a loss (conservative).
 */
export function evalTrade(bars: Bar[], from: number, side: 1 | -1, stop: number, target: number): TradeResult {
  for (let i = from; i < bars.length; i++) {
    const b = bars[i];
    const hitStop = side === 1 ? b.l <= stop : b.h >= stop;
    const hitTarget = side === 1 ? b.h >= target : b.l <= target;
    if (hitStop) return { outcome: "loss", exitIdx: i };
    if (hitTarget) return { outcome: "win", exitIdx: i };
  }
  return { outcome: "open", exitIdx: -1 };
}

export interface AtrStop {
  ratio: number;
  mult: number;
  stop: number;
}

/** The video's ATR tier rule: bar range < 1 ATR → 1 ATR, 1–2 → 2 ATR, > 2 → 3 ATR. */
export function atrTierStop(bar: Bar, atrValue: number, side: 1 | -1): AtrStop {
  const ratio = (bar.h - bar.l) / atrValue;
  const mult = ratio < 1 ? 1 : ratio <= 2 ? 2 : 3;
  const stop = side === 1 ? bar.l - mult * atrValue : bar.h + mult * atrValue;
  return { ratio, mult, stop };
}

// ---------------------------------------------------------------------------
// MACD histogram divergence (BanShen MACD approximation)
// ---------------------------------------------------------------------------

export interface Trough {
  side: 1 | -1; // 1 = trough below zero (bullish), -1 = peak above zero (bearish)
  idx: number; // deepest histogram bar
  confirm: number; // second shortening bar (closed) = confirmation
  depth: number; // |hist| at idx
  extreme: number; // lowest low (bull) / highest high (bear) around the trough
}

/**
 * Histogram troughs below zero (side 1) or peaks above zero (side -1).
 * A trough is a bar whose |hist| is the largest of the last `lookback` bars,
 * followed by two bars that each shorten — the second shortening bar is the confirmation.
 */
export function histTroughs(hist: number[], lows: number[], highs: number[], side: 1 | -1, lookback = 5): Trough[] {
  const g = hist.map((x) => (side === 1 ? -x : x));
  const out: Trough[] = [];
  for (let i = lookback; i + 2 < g.length; i++) {
    if (!(g[i] > 0) || !(g[i + 1] < g[i]) || !(g[i + 2] < g[i + 1])) continue;
    let isMax = true;
    for (let k = i - lookback; k < i; k++) if (!(g[k] < g[i])) isMax = false;
    if (!isMax) continue;
    let ext = side === 1 ? Infinity : -Infinity;
    for (let k = i - lookback; k <= i + 2; k++) ext = side === 1 ? Math.min(ext, lows[k]) : Math.max(ext, highs[k]);
    out.push({ side, idx: i, confirm: i + 2, depth: g[i], extreme: ext });
  }
  return out;
}

export interface Divergence {
  side: 1 | -1;
  kind: "double" | "triple";
  troughs: Trough[];
  confirm: number;
}

/**
 * Chain troughs into divergences: each trough must be clearly shallower
 * (depth ≤ previous × (1 − minShallower)) while price makes a new extreme.
 * A deeper trough restarts the chain; a "差不多" trough is ignored.
 */
export function findDivergences(troughs: Trough[], minShallower = 0.2, maxGap = 50): Divergence[] {
  const out: Divergence[] = [];
  let chain: Trough[] = [];
  for (const tr of troughs) {
    const last = chain[chain.length - 1];
    if (!last || tr.idx - last.idx > maxGap || tr.depth >= last.depth) {
      chain = [tr];
      continue;
    }
    const newExtreme = tr.side === 1 ? tr.extreme < last.extreme : tr.extreme > last.extreme;
    if (tr.depth <= last.depth * (1 - minShallower) && newExtreme) {
      chain.push(tr);
      out.push({
        side: tr.side,
        kind: chain.length >= 3 ? "triple" : "double",
        troughs: chain.slice(-3),
        confirm: tr.confirm,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Volume profile
// ---------------------------------------------------------------------------

export interface VolumeProfile {
  rows: { lo: number; hi: number; vol: number }[];
  poc: number;
  vah: number;
  val: number;
}

export function volumeProfile(bars: Bar[], rows = 50, valueArea = 0.7): VolumeProfile {
  const lo = Math.min(...bars.map((b) => b.l));
  const hi = Math.max(...bars.map((b) => b.h));
  const step = (hi - lo) / rows || 1;
  const vol = new Array<number>(rows).fill(0);
  for (const b of bars) {
    const a = Math.min(rows - 1, Math.floor((b.l - lo) / step));
    const z = Math.min(rows - 1, Math.floor((b.h - lo) / step));
    const share = b.v / (z - a + 1);
    for (let r = a; r <= z; r++) vol[r] += share;
  }
  const pocRow = vol.indexOf(Math.max(...vol));
  const total = vol.reduce((s, x) => s + x, 0);
  let inside = vol[pocRow];
  let a = pocRow;
  let z = pocRow;
  while (inside < total * valueArea && (a > 0 || z < rows - 1)) {
    const below = a > 0 ? vol[a - 1] : -1;
    const above = z < rows - 1 ? vol[z + 1] : -1;
    if (above >= below) inside += vol[++z];
    else inside += vol[--a];
  }
  const rowsOut = vol.map((v, r) => ({ lo: lo + r * step, hi: lo + (r + 1) * step, vol: v }));
  return { rows: rowsOut, poc: lo + (pocRow + 0.5) * step, vah: lo + (z + 1) * step, val: lo + a * step };
}

// ============================================================================
// Data loading
// ============================================================================

const UA = { "User-Agent": "Mozilla/5.0 (Macintosh) pi-ta-extension" };

async function fetchJson(url: string, signal?: AbortSignal): Promise<unknown> {
  const res = await fetch(url, { signal, headers: UA });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 300);
    throw new Error(`请求失败 HTTP ${res.status}: ${url}\n${body}`);
  }
  return res.json();
}

async function loadBinance(symbol: string, interval: Interval, limit: number, signal?: AbortSignal) {
  const rows: unknown[][] = [];
  let endTime: number | undefined;
  // +1 so we still have `limit` bars after dropping a forming bar
  while (rows.length < limit + 1) {
    const n = Math.min(1000, limit + 1 - rows.length);
    const url =
      `https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(symbol)}` +
      `&interval=${interval}&limit=${n}` +
      (endTime !== undefined ? `&endTime=${endTime}` : "");
    const batch = (await fetchJson(url, signal)) as unknown[][];
    if (!Array.isArray(batch) || batch.length === 0) break;
    rows.unshift(...batch);
    endTime = Number(batch[0][0]) - 1;
    if (batch.length < n) break;
  }
  let bars: Bar[] = rows.map((r) => ({ t: +r[0]!, o: +r[1]!, h: +r[2]!, l: +r[3]!, c: +r[4]!, v: +r[5]! }));
  let dropped = false;
  const lastClose = rows.length ? Number(rows[rows.length - 1][6]) : 0;
  if (lastClose > Date.now()) {
    bars = bars.slice(0, -1);
    dropped = true;
  }
  return { bars: bars.slice(-limit), dropped };
}

const YAHOO: Partial<Record<Interval, { iv: string; range: string }>> = {
  "1m": { iv: "1m", range: "7d" },
  "5m": { iv: "5m", range: "60d" },
  "15m": { iv: "15m", range: "60d" },
  "30m": { iv: "30m", range: "60d" },
  "1h": { iv: "1h", range: "730d" },
  "4h": { iv: "4h", range: "730d" },
  "1d": { iv: "1d", range: "20y" },
  "1w": { iv: "1wk", range: "max" },
};

interface YahooChart {
  chart: {
    result?: {
      meta: { currentTradingPeriod?: { regular?: { start: number; end: number } } };
      timestamp?: number[];
      indicators: { quote: { open: (number | null)[]; high: (number | null)[]; low: (number | null)[]; close: (number | null)[]; volume: (number | null)[] }[] };
    }[];
    error?: { description?: string } | null;
  };
}

/**
 * Is the last Yahoo bar still forming? Only if it reaches into the current (or upcoming)
 * regular session, that session has not ended, and the bar's own span has not ended.
 * Before the open, Yahoo's "current" session is today's: yesterday's daily bar is complete.
 */
export function isFormingBar(barStart: number, barMs: number, now: number, sessionStart: number, sessionEnd: number): boolean {
  const barEnd = barStart + barMs;
  return barEnd > now && barEnd > sessionStart && now < sessionEnd;
}

async function loadYahoo(symbol: string, interval: Interval, limit: number, signal?: AbortSignal) {
  const spec = YAHOO[interval];
  if (!spec) throw new Error(`Yahoo 不支持 ${interval} 周期，请改用 ${Object.keys(YAHOO).join(", ")}`);
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
    `?interval=${spec.iv}&range=${spec.range}&includePrePost=false`;
  const data = (await fetchJson(url, signal)) as YahooChart;
  const r = data.chart.result?.[0];
  if (!r || !r.timestamp) throw new Error(`Yahoo 没有返回 ${symbol} 的数据：${data.chart.error?.description ?? "空结果"}`);
  const q = r.indicators.quote[0];
  let bars: Bar[] = [];
  r.timestamp.forEach((ts, i) => {
    const [o, h, l, c] = [q.open[i], q.high[i], q.low[i], q.close[i]];
    if (o == null || h == null || l == null || c == null) return; // Yahoo emits null rows
    bars.push({ t: ts * 1000, o, h, l, c, v: q.volume[i] ?? 0 });
  });
  const reg = r.meta.currentTradingPeriod?.regular;
  const last = bars[bars.length - 1];
  let dropped = false;
  if (last && isFormingBar(last.t, INTERVAL_MS[interval], Date.now(), (reg?.start ?? 0) * 1000, (reg?.end ?? 0) * 1000)) {
    bars = bars.slice(0, -1);
    dropped = true;
  }
  return { bars: bars.slice(-limit), dropped };
}

const TIME_KEYS = ["time", "date", "datetime", "timestamp", "open_time", "opentime"];
const COL_KEYS: Record<"o" | "h" | "l" | "c" | "v", string[]> = {
  o: ["open", "o"],
  h: ["high", "h"],
  l: ["low", "l"],
  c: ["close", "c"],
  v: ["volume", "vol", "v"],
};

function parseTime(x: unknown): number {
  if (typeof x === "number") return x < 1e12 ? x * 1000 : x;
  const s = String(x).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return parseTime(Number(s));
  const t = Date.parse(s.includes("T") || s.length <= 10 ? s : s.replace(" ", "T"));
  if (!ok(t)) throw new Error(`无法解析时间: ${s}`);
  return t;
}

export function parseBarsFile(text: string, path: string): Bar[] {
  let rows: Record<string, unknown>[];
  if (path.toLowerCase().endsWith(".json")) {
    const data = JSON.parse(text) as unknown;
    if (!Array.isArray(data)) throw new Error(`${path}: JSON 需要是数组`);
    rows = data.map((d) =>
      Array.isArray(d) ? { time: d[0], open: d[1], high: d[2], low: d[3], close: d[4], volume: d[5] } : (d as Record<string, unknown>),
    );
  } else {
    const lines = text.split(/\r?\n/).filter((l) => l.trim());
    const header = lines[0].split(",").map((h) => h.trim().toLowerCase().replace(/^"|"$/g, ""));
    rows = lines.slice(1).map((l) => {
      const cells = l.split(",").map((c) => c.trim().replace(/^"|"$/g, ""));
      return Object.fromEntries(header.map((h, i) => [h, cells[i]]));
    });
  }
  if (!rows.length) throw new Error(`${path}: 没有数据行`);
  const keys = Object.keys(rows[0]).map((k) => k.toLowerCase());
  const pick = (cands: string[]) => {
    const k = Object.keys(rows[0]).find((key) => cands.includes(key.toLowerCase()));
    return k;
  };
  const tk = pick(TIME_KEYS);
  const ck = { o: pick(COL_KEYS.o), h: pick(COL_KEYS.h), l: pick(COL_KEYS.l), c: pick(COL_KEYS.c), v: pick(COL_KEYS.v) };
  if (!tk || !ck.o || !ck.h || !ck.l || !ck.c)
    throw new Error(`${path}: 需要列 time/date, open, high, low, close（可选 volume），实际列: ${keys.join(", ")}`);
  const bars = rows.map((r) => ({
    t: parseTime(r[tk]),
    o: Number(r[ck.o!]),
    h: Number(r[ck.h!]),
    l: Number(r[ck.l!]),
    c: Number(r[ck.c!]),
    v: ck.v ? Number(r[ck.v]) || 0 : 0,
  }));
  const bad = bars.findIndex((b) => ![b.o, b.h, b.l, b.c].every(ok));
  if (bad >= 0) throw new Error(`${path}: 第 ${bad + 2} 行有非数字的 OHLC`);
  return bars.sort((a, b) => a.t - b.t);
}

function medianStep(bars: Bar[]): number {
  const d = bars
    .slice(1)
    .map((b, i) => b.t - bars[i].t)
    .sort((a, b) => a - b);
  return d.length ? d[Math.floor(d.length / 2)] : DAY;
}

export interface DataParams {
  symbol?: string;
  source?: Source;
  interval?: Interval;
  limit?: number;
  file?: string;
  tail?: number;
}

function pickSource(p: DataParams): Exclude<Source, "auto"> {
  if (p.source && p.source !== "auto") return p.source;
  if (p.file) return "file";
  if (!p.symbol) throw new Error("需要 symbol（如 BTCUSDT、NVDA）或 file（CSV/JSON 路径）");
  return /^[A-Z0-9]{2,}(USDT|USDC|FDUSD|BUSD|BTC|ETH|BNB)$/.test(p.symbol.toUpperCase()) ? "binance" : "yahoo";
}

const cache = new Map<string, { at: number; series: Series }>();
const CACHE_MS = 60_000;

/**
 * Daily bars from the market database, or undefined when it cannot serve the request
 * (more bars than its 10 years hold, or the update failed): the caller downloads live.
 */
async function fromDataStore(symbol: string, limit: number, signal?: AbortSignal): Promise<{ bars: Bar[]; source: string } | undefined> {
  try {
    const d = await getDaily(symbol, { signal });
    if (d.rows.length < limit && !d.complete) return undefined;
    const bars = d.rows.slice(-limit).map((r) => ({ t: Date.parse(r.date + "T00:00:00Z"), o: r.o, h: r.h, l: r.l, c: r.c, v: r.v }));
    return { bars, source: d.meta.source };
  } catch {
    return undefined;
  }
}

export async function loadSeries(p: DataParams, cwd: string, signal?: AbortSignal): Promise<Series> {
  const source = pickSource(p);
  const interval: Interval = p.interval ?? "1d";
  if (!INTERVALS.includes(interval)) throw new Error(`interval 必须是 ${INTERVALS.join(", ")} 之一`);
  const limit = Math.max(50, Math.min(5000, Math.floor(p.limit ?? 1000)));
  const key = [source, p.symbol, interval, limit, p.file].join("|");
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.series;

  let bars: Bar[];
  let dropped = false;
  let symbol = p.symbol?.toUpperCase() ?? "";
  let sourceLabel: string = source;
  let note = "";
  const stored = source !== "file" && interval === "1d" ? await fromDataStore(symbol, limit, signal) : undefined;
  if (stored) {
    bars = stored.bars;
    sourceLabel = stored.source;
    note = "（日线来自本地市场数据库 data/）";
  } else if (source === "file") {
    if (!p.file) throw new Error("source=file 需要 file 参数");
    const path = resolvePath(cwd, p.file);
    bars = parseBarsFile(readFileSync(path, "utf8"), path).slice(-limit);
    symbol = symbol || p.file;
  } else if (source === "binance") {
    ({ bars, dropped } = await loadBinance(symbol, interval, limit, signal));
  } else {
    ({ bars, dropped } = await loadYahoo(symbol, interval, limit, signal));
  }
  if (bars.length < 2) throw new Error(`${symbol} ${interval} 只拿到 ${bars.length} 根 K 线`);
  const barMs = source === "file" ? medianStep(bars) : INTERVAL_MS[interval];
  const series: Series = {
    symbol,
    source: sourceLabel,
    interval: source === "file" ? labelFor(barMs) : interval,
    barMs,
    bars,
    note: note + (dropped ? "（未收盘的最后一根已剔除）" : ""),
  };
  cache.set(key, { at: Date.now(), series });
  return series;
}

function labelFor(ms: number): string {
  const hit = (Object.entries(INTERVAL_MS) as [Interval, number][]).find(([, v]) => v === ms);
  return hit ? hit[0] : `${Math.round(ms / MIN)}m`;
}

// ============================================================================
// Formatting
// ============================================================================

export function fmt(x: number, digits?: number): string {
  if (!ok(x)) return "n/a";
  if (digits !== undefined) return x.toFixed(digits);
  const a = Math.abs(x);
  return x.toFixed(a >= 1000 ? 2 : a >= 1 ? 4 : 6).replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1");
}

const pct = (x: number) => (ok(x) ? `${x >= 0 ? "+" : ""}${x.toFixed(2)}%` : "n/a");

function timeStr(t: number, barMs: number): string {
  const iso = new Date(t).toISOString();
  return barMs >= DAY ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}

function header(title: string, s: Series): string {
  const last = s.bars[s.bars.length - 1];
  return (
    `## ${title}\n` +
    `${s.symbol} · ${s.source} · ${s.interval} · ${s.bars.length} 根已收盘K线 · ` +
    `最后一根开盘于 ${timeStr(last.t, s.barMs)} UTC${s.note}\n`
  );
}

type Column = [string, (number | string)[]];

function table(s: Series, cols: Column[], tail: number, digits?: number): string {
  const n = s.bars.length;
  const from = Math.max(0, n - tail);
  const head = `| 时间 (UTC) | ${cols.map((c) => c[0]).join(" | ")} |`;
  const sep = `|${"---|".repeat(cols.length + 1)}`;
  const rows: string[] = [];
  for (let i = from; i < n; i++) {
    const cells = cols.map(([, v]) => (typeof v[i] === "number" ? fmt(v[i] as number, digits) : String(v[i] ?? "")));
    rows.push(`| ${timeStr(s.bars[i].t, s.barMs)} | ${cells.join(" | ")} |`);
  }
  return [head, sep, ...rows].join("\n");
}

const last = <T>(a: T[]) => a[a.length - 1];
const crossUp = (a: number[], b: number[], i: number) => i > 0 && a[i - 1] <= b[i - 1] && a[i] > b[i];
const crossDown = (a: number[], b: number[], i: number) => i > 0 && a[i - 1] >= b[i - 1] && a[i] < b[i];
const yes = (b: boolean) => (b ? "✅ 满足" : "❌ 未满足");

function lastIndexWhere(n: number, pred: (i: number) => boolean): number {
  for (let i = n - 1; i >= 0; i--) if (pred(i)) return i;
  return -1;
}

function sideName(side: 1 | -1) {
  return side === 1 ? "多" : "空";
}

function tradeStats(results: TradeResult[]): string {
  const w = results.filter((r) => r.outcome === "win").length;
  const l = results.filter((r) => r.outcome === "loss").length;
  const o = results.length - w - l;
  const rate = w + l ? ` · 胜率 ${((100 * w) / (w + l)).toFixed(0)}%` : "";
  return `${results.length} 次：先到目标 ${w}，先到止损 ${l}，未结束 ${o}${rate}（同一根同时触及按止损计）`;
}

const outcomeName = (r: TradeResult) => (r.outcome === "win" ? "✅ 先到目标" : r.outcome === "loss" ? "❌ 先到止损" : "⏳ 未结束");

function requireBars(s: Series, need: number, why: string) {
  if (s.bars.length < need)
    throw new Error(`${why} 至少需要 ${need} 根 K 线，只拿到 ${s.bars.length} 根。请增大 limit 或换更长的周期/数据。`);
}

function requireVolume(s: Series) {
  if (s.bars.every((b) => b.v === 0)) throw new Error("这组数据没有成交量，无法计算量能类指标");
}

// ============================================================================
// Tool framework
// ============================================================================

const strEnum = <T extends string>(values: readonly T[], description: string) =>
  Type.Unsafe<T>({ type: "string", enum: [...values], description });

const num = (description: string, extra: Record<string, number> = {}) =>
  Type.Optional(Type.Number({ description, ...extra }));

const DATA_PARAMS = {
  symbol: Type.Optional(
    Type.String({
      description: "代码。加密货币用 Binance 现货交易对如 BTCUSDT、ETHUSDT；美股/ETF/指数用 Yahoo 代码如 NVDA、SPY、^GSPC、BTC-USD",
    }),
  ),
  interval: Type.Optional(strEnum(INTERVALS, "K 线周期，默认 1d（Yahoo 不支持 2h）")),
  source: Type.Optional(strEnum(SOURCES, "数据源，默认 auto：给了 file 就读文件，USDT 等结尾的交易对走 Binance，其余走 Yahoo")),
  limit: num("加载多少根已收盘 K 线（50–5000），默认按指标需要自动选择", { minimum: 50, maximum: 5000 }),
  file: Type.Optional(Type.String({ description: "本地 CSV/JSON 路径，列为 time, open, high, low, close, volume" })),
  tail: num("输出最近多少根的数值，默认 5", { minimum: 1, maximum: 100 }),
};

const DATA_HELP = "数据：传 symbol + interval（自动从 Binance/Yahoo 拉取），或传 file。只用已收盘的 K 线。";

interface RunCtx {
  tail: number;
  /** Load another timeframe of the same instrument (resampled when the source is a file). */
  loadOther(interval: Interval): Promise<Series>;
}

interface ToolSpec {
  name: string;
  label: string;
  description: string;
  params?: Record<string, TSchema>;
  /** Default number of bars to load when the caller does not pass `limit`. */
  bars: number;
  /** Default interval when the caller does not pass one. */
  interval?: Interval;
  run(s: Series, p: Record<string, any>, ctx: RunCtx): Promise<string> | string;
}

const tools: ToolSpec[] = [];
const tool = (spec: ToolSpec) => tools.push(spec);

export function getToolSpecs(): readonly ToolSpec[] {
  return tools;
}

export async function runTool(name: string, params: Record<string, any>, cwd: string, signal?: AbortSignal): Promise<string> {
  const spec = tools.find((t) => t.name === name);
  if (!spec) throw new Error(`未知工具 ${name}`);
  const dp: DataParams = { ...params, interval: params.interval ?? spec.interval, limit: params.limit ?? spec.bars };
  const s = await loadSeries(dp, cwd, signal);
  const ctx: RunCtx = {
    tail: Math.max(1, Math.min(100, Math.floor(params.tail ?? 5))),
    async loadOther(interval) {
      if (s.source === "file") return { ...s, interval, barMs: INTERVAL_MS[interval], bars: resample(s.bars, INTERVAL_MS[interval]) };
      return loadSeries({ ...dp, interval, limit: Math.max(300, Math.ceil(dp.limit! / 2)) }, cwd, signal);
    },
  };
  return spec.run(s, params, ctx);
}

// ============================================================================
// Classic indicators
// ============================================================================

tool({
  name: "ta_ohlcv",
  label: "TA: K 线数据",
  description: `查看最近的 K 线（开高低收量）和区间统计。${DATA_HELP}`,
  bars: 300,
  run(s, _p, { tail }) {
    const b = s.bars;
    const first = b[0];
    const lst = last(b);
    const hi = Math.max(...b.map((x) => x.h));
    const lo = Math.min(...b.map((x) => x.l));
    const avgV = b.reduce((a, x) => a + x.v, 0) / b.length;
    return (
      header("K 线数据", s) +
      `区间 ${timeStr(first.t, s.barMs)} → ${timeStr(lst.t, s.barMs)}：涨跌 ${pct((100 * (lst.c - first.o)) / first.o)}，最高 ${fmt(hi)}，最低 ${fmt(lo)}，平均成交量 ${fmt(avgV)}\n\n` +
      table(s, [["开", col(b, "o")], ["高", col(b, "h")], ["低", col(b, "l")], ["收", col(b, "c")], ["量", col(b, "v")]], tail)
    );
  },
});

const lengthsParam = Type.Optional(Type.Array(Type.Number({ minimum: 1, maximum: 2000 }), { description: "均线周期列表，如 [20, 50, 200]" }));

function maTool(name: string, label: string, fn: (src: number[], n: number) => number[]) {
  tool({
    name,
    label: `TA: ${label}`,
    description: `${label}，可一次算多条（如 20/50/200），并给出价格与各均线的位置关系和均线排列。${DATA_HELP}`,
    params: { lengths: lengthsParam },
    bars: 600,
    run(s, p, { tail }) {
      const lengths: number[] = p.lengths?.length ? p.lengths : [20, 50, 200];
      requireBars(s, Math.max(...lengths) + 1, label);
      const c = col(s.bars, "c");
      const lines = lengths.map((n) => [n, fn(c, n)] as const);
      const price = last(c);
      const pos = lines.map(([n, v]) => `${label}${n}=${fmt(last(v))}（价格${price >= last(v) ? "在上方" : "在下方"} ${pct((100 * (price - last(v))) / last(v))}）`).join("；");
      const sorted = [...lines].sort((a, b) => a[0] - b[0]).map(([, v]) => last(v));
      const bull = sorted.every((x, i) => i === 0 || sorted[i - 1] > x);
      const bear = sorted.every((x, i) => i === 0 || sorted[i - 1] < x);
      return (
        header(label, s) +
        `收盘 ${fmt(price)}。${pos}\n排列：${bull ? "多头排列（短在上）" : bear ? "空头排列（短在下）" : "交织"}\n\n` +
        table(s, [["收", c], ...lines.map(([n, v]) => [`${label}${n}`, v] as Column)], tail)
      );
    },
  });
}
maTool("ta_sma", "SMA", sma);
maTool("ta_ema", "EMA", ema);

tool({
  name: "ta_rsi",
  label: "TA: RSI",
  description: `RSI 相对强弱指标（Wilder 平滑），给出超买超卖状态。${DATA_HELP}`,
  params: { length: num("周期，默认 14"), overbought: num("超买线，默认 70"), oversold: num("超卖线，默认 30") },
  bars: 500,
  run(s, p, { tail }) {
    const n = p.length ?? 14;
    const ob = p.overbought ?? 70;
    const os = p.oversold ?? 30;
    requireBars(s, n * 3, "RSI");
    const r = rsi(col(s.bars, "c"), n);
    const x = last(r);
    const state = x >= ob ? "超买" : x <= os ? "超卖" : x >= 50 ? "中性偏强" : "中性偏弱";
    return header(`RSI(${n})`, s) + `RSI=${fmt(x, 2)} → ${state}（>${ob} 超买，<${os} 超卖）\n\n` + table(s, [["收", col(s.bars, "c")], [`RSI${n}`, r]], tail);
  },
});

tool({
  name: "ta_macd",
  label: "TA: MACD",
  description: `MACD（快线、慢线、柱状图），给出金叉死叉和柱子变化。${DATA_HELP}`,
  params: { fast: num("快线 EMA，默认 12"), slow: num("慢线 EMA，默认 26"), signal: num("信号线，默认 9") },
  bars: 500,
  run(s, p, { tail }) {
    const f = p.fast ?? 12;
    const sl = p.slow ?? 26;
    const sg = p.signal ?? 9;
    requireBars(s, sl + sg + 10, "MACD");
    const m = macd(col(s.bars, "c"), f, sl, sg);
    const n = s.bars.length;
    const lastX = lastIndexWhere(n, (i) => crossUp(m.line, m.signal, i) || crossDown(m.line, m.signal, i));
    const h = m.hist;
    const shrinking = Math.abs(h[n - 1]) < Math.abs(h[n - 2]);
    const crossTxt =
      lastX >= 0 ? `最近一次${crossUp(m.line, m.signal, lastX) ? "金叉" : "死叉"}在 ${timeStr(s.bars[lastX].t, s.barMs)}（${n - 1 - lastX} 根前）` : "加载范围内无交叉";
    return (
      header(`MACD(${f},${sl},${sg})`, s) +
      `MACD=${fmt(last(m.line))}，信号=${fmt(last(m.signal))}，柱=${fmt(last(h))}（${h[n - 1] >= 0 ? "零轴上方" : "零轴下方"}，${shrinking ? "在缩短" : "在放大"}）。${crossTxt}；MACD 线${last(m.line) >= 0 ? "在" : "不在"}零轴上方\n\n` +
      table(s, [["收", col(s.bars, "c")], ["MACD", m.line], ["信号", m.signal], ["柱", h]], tail)
    );
  },
});

tool({
  name: "ta_bollinger",
  label: "TA: 布林带",
  description: `布林带（中轨、上下轨、%B、带宽）。${DATA_HELP}`,
  params: { length: num("周期，默认 20"), mult: num("标准差倍数，默认 2") },
  bars: 400,
  run(s, p, { tail }) {
    const n = p.length ?? 20;
    const k = p.mult ?? 2;
    requireBars(s, n + 1, "布林带");
    const c = col(s.bars, "c");
    const bb = bollinger(c, n, k);
    const pb = c.map((x, i) => (x - bb.lower[i]) / (bb.upper[i] - bb.lower[i]));
    const bw = bb.basis.map((b, i) => (100 * (bb.upper[i] - bb.lower[i])) / b);
    const bwHist = bw.filter(ok);
    const bwRank = bwHist.filter((x) => x <= last(bw)).length / bwHist.length;
    return (
      header(`布林带(${n},${k})`, s) +
      `%B=${fmt(last(pb), 2)}（>1 在上轨外，<0 在下轨外），带宽 ${fmt(last(bw), 2)}%，处于加载区间 ${(bwRank * 100).toFixed(0)}% 分位${bwRank < 0.15 ? "（收口，可能酝酿突破）" : ""}\n\n` +
      table(s, [["收", c], ["上轨", bb.upper], ["中轨", bb.basis], ["下轨", bb.lower], ["%B", pb]], tail)
    );
  },
});

tool({
  name: "ta_stochastic",
  label: "TA: 随机指标",
  description: `随机指标 Stochastic %K/%D。${DATA_HELP}`,
  params: { k: num("%K 周期，默认 14"), smooth: num("%K 平滑，默认 3"), d: num("%D 周期，默认 3") },
  bars: 400,
  run(s, p, { tail }) {
    const st = stochastic(s.bars, p.k ?? 14, p.smooth ?? 3, p.d ?? 3);
    const n = s.bars.length;
    const x = last(st.k);
    const cross = crossUp(st.k, st.d, n - 1) ? "，本根金叉" : crossDown(st.k, st.d, n - 1) ? "，本根死叉" : "";
    return header("随机指标", s) + `%K=${fmt(x, 2)} %D=${fmt(last(st.d), 2)} → ${x >= 80 ? "超买" : x <= 20 ? "超卖" : "中性"}${cross}\n\n` + table(s, [["收", col(s.bars, "c")], ["%K", st.k], ["%D", st.d]], tail);
  },
});

tool({
  name: "ta_stoch_rsi",
  label: "TA: 随机 RSI",
  description: `随机 RSI（Stoch RSI）K/D，20 以下超卖、80 以上超买，并报告最近的金叉死叉。${DATA_HELP}`,
  params: { rsi_length: num("RSI 周期，默认 14"), stoch_length: num("随机周期，默认 14"), k: num("K 平滑，默认 3"), d: num("D 平滑，默认 3") },
  bars: 500,
  run(s, p, { tail }) {
    const st = stochRsi(col(s.bars, "c"), p.rsi_length ?? 14, p.stoch_length ?? 14, p.k ?? 3, p.d ?? 3);
    const n = s.bars.length;
    const lx = lastIndexWhere(n, (i) => crossUp(st.k, st.d, i) || crossDown(st.k, st.d, i));
    const txt = lx >= 0 ? `最近一次${crossUp(st.k, st.d, lx) ? "金叉" : "死叉"}在 ${n - 1 - lx} 根前（K=${fmt(st.k[lx], 1)}）` : "无交叉";
    return (
      header("随机 RSI", s) +
      `K=${fmt(last(st.k), 2)} D=${fmt(last(st.d), 2)} → ${last(st.k) >= 80 ? "超买" : last(st.k) <= 20 ? "超卖" : "中性"}；${txt}\n\n` +
      table(s, [["收", col(s.bars, "c")], ["K", st.k], ["D", st.d]], tail)
    );
  },
});

tool({
  name: "ta_atr",
  label: "TA: ATR",
  description: `ATR 平均真实波幅（Wilder），以及 ATR 占价格的百分比。止损分档用 ta_atr_stop。${DATA_HELP}`,
  params: { length: num("周期，默认 14") },
  bars: 300,
  run(s, p, { tail }) {
    const n = p.length ?? 14;
    const a = atr(s.bars, n);
    const c = col(s.bars, "c");
    return header(`ATR(${n})`, s) + `ATR=${fmt(last(a))}，约为收盘价的 ${fmt((100 * last(a)) / last(c), 2)}%\n\n` + table(s, [["收", c], ["TR", trueRange(s.bars)], [`ATR${n}`, a]], tail);
  },
});

const adxSmoothing = Type.Optional(strEnum(["sma", "rma"] as const, "ADX 平滑方式：sma=社区版 ADX and DI（默认，读数偏高），rma=TradingView 自带 DMI"));

tool({
  name: "ta_adx",
  label: "TA: ADX/DMI",
  description: `ADX 趋势强度和 +DI/-DI 方向。ADX 不分涨跌，只看单边强弱。${DATA_HELP}`,
  params: { length: num("周期，默认 14"), smoothing: adxSmoothing },
  bars: 500,
  run(s, p, { tail }) {
    const n = p.length ?? 14;
    const d = adx(s.bars, n, p.smoothing ?? "sma");
    const x = last(d.adx);
    const strength = x >= 50 ? "极强趋势" : x >= 25 ? "有趋势" : x >= 20 ? "趋势偏弱" : "无趋势/震荡";
    return (
      header(`ADX(${n}, ${p.smoothing ?? "sma"})`, s) +
      `ADX=${fmt(x, 2)} → ${strength}；+DI=${fmt(last(d.plusDI), 2)} -DI=${fmt(last(d.minusDI), 2)} → ${last(d.plusDI) > last(d.minusDI) ? "多方占优" : "空方占优"}\n\n` +
      table(s, [["收", col(s.bars, "c")], ["ADX", d.adx], ["+DI", d.plusDI], ["-DI", d.minusDI]], tail)
    );
  },
});

tool({
  name: "ta_cci",
  label: "TA: CCI",
  description: `CCI 顺势指标，±100 为常用阈值。${DATA_HELP}`,
  params: { length: num("周期，默认 20") },
  bars: 300,
  run(s, p, { tail }) {
    const v = cci(s.bars, p.length ?? 20);
    const x = last(v);
    return header("CCI", s) + `CCI=${fmt(x, 2)} → ${x > 100 ? "强势/超买区" : x < -100 ? "弱势/超卖区" : "常态区间"}\n\n` + table(s, [["收", col(s.bars, "c")], ["CCI", v]], tail);
  },
});

tool({
  name: "ta_williams_r",
  label: "TA: 威廉指标",
  description: `威廉 %R（-20 以上超买，-80 以下超卖）。${DATA_HELP}`,
  params: { length: num("周期，默认 14") },
  bars: 300,
  run(s, p, { tail }) {
    const v = williamsR(s.bars, p.length ?? 14);
    const x = last(v);
    return header("威廉 %R", s) + `%R=${fmt(x, 2)} → ${x > -20 ? "超买" : x < -80 ? "超卖" : "中性"}\n\n` + table(s, [["收", col(s.bars, "c")], ["%R", v]], tail);
  },
});

tool({
  name: "ta_mfi",
  label: "TA: MFI",
  description: `资金流量指标 MFI（带成交量的 RSI，80 超买 20 超卖）。${DATA_HELP}`,
  params: { length: num("周期，默认 14") },
  bars: 300,
  run(s, p, { tail }) {
    requireVolume(s);
    const v = mfi(s.bars, p.length ?? 14);
    const x = last(v);
    return header("MFI", s) + `MFI=${fmt(x, 2)} → ${x >= 80 ? "超买" : x <= 20 ? "超卖" : "中性"}\n\n` + table(s, [["收", col(s.bars, "c")], ["量", col(s.bars, "v")], ["MFI", v]], tail);
  },
});

tool({
  name: "ta_obv",
  label: "TA: OBV",
  description: `能量潮 OBV 及其 20 均线，判断量能是否配合价格。${DATA_HELP}`,
  bars: 300,
  run(s, _p, { tail }) {
    requireVolume(s);
    const o = obv(s.bars);
    const m = ema(o, 20);
    const n = s.bars.length;
    const k = Math.min(20, n - 1);
    const priceUp = s.bars[n - 1].c > s.bars[n - 1 - k].c;
    const obvUp = o[n - 1] > o[n - 1 - k];
    return (
      header("OBV", s) +
      `OBV ${last(o) > last(m) ? "在" : "在"}其 20 EMA ${last(o) > last(m) ? "上方" : "下方"}；近 ${k} 根价格${priceUp ? "上涨" : "下跌"}、OBV${obvUp ? "上升" : "下降"} → ${priceUp === obvUp ? "量价同向" : "量价背离"}\n\n` +
      table(s, [["收", col(s.bars, "c")], ["OBV", o], ["OBV EMA20", m]], tail)
    );
  },
});

tool({
  name: "ta_vwap",
  label: "TA: VWAP",
  description: `成交量加权均价 VWAP：日内周期按 UTC 日重置，日线及以上为整段加载数据的累计 VWAP。${DATA_HELP}`,
  bars: 500,
  interval: "15m",
  run(s, _p, { tail }) {
    requireVolume(s);
    const v = vwap(s.bars, s.barMs);
    const c = last(s.bars).c;
    return header(s.barMs < DAY ? "VWAP（UTC 日内）" : "VWAP（区间累计）", s) + `收盘 ${fmt(c)} ${c >= last(v) ? "高于" : "低于"} VWAP ${fmt(last(v))}（${pct((100 * (c - last(v))) / last(v))}）\n\n` + table(s, [["收", col(s.bars, "c")], ["VWAP", v]], tail);
  },
});

tool({
  name: "ta_ichimoku",
  label: "TA: 一目均衡表",
  description: `一目均衡表（转换线、基准线、先行带 A/B 云）。${DATA_HELP}`,
  bars: 500,
  run(s, _p, { tail }) {
    requireBars(s, 80, "一目均衡表");
    const ic = ichimoku(s.bars);
    const c = last(s.bars).c;
    const top = Math.max(last(ic.spanA), last(ic.spanB));
    const bot = Math.min(last(ic.spanA), last(ic.spanB));
    const where = c > top ? "云上（偏多）" : c < bot ? "云下（偏空）" : "云中（方向不明）";
    return (
      header("一目均衡表(9,26,52)", s) +
      `价格在${where}；转换线 ${fmt(last(ic.tenkan))} ${last(ic.tenkan) > last(ic.kijun) ? ">" : "<"} 基准线 ${fmt(last(ic.kijun))}；云 ${last(ic.spanA) > last(ic.spanB) ? "绿（A>B）" : "红（A<B）"}\n\n` +
      table(s, [["收", col(s.bars, "c")], ["转换", ic.tenkan], ["基准", ic.kijun], ["先行A", ic.spanA], ["先行B", ic.spanB]], tail)
    );
  },
});

tool({
  name: "ta_donchian",
  label: "TA: 唐奇安通道",
  description: `唐奇安通道（N 根最高/最低），用于突破判断。${DATA_HELP}`,
  params: { length: num("周期，默认 20") },
  bars: 300,
  run(s, p, { tail }) {
    const n = p.length ?? 20;
    const d = donchian(s.bars, n);
    const i = s.bars.length - 1;
    const c = s.bars[i].c;
    const brk = c > d.upper[i - 1] ? "收盘突破前一根上轨" : c < d.lower[i - 1] ? "收盘跌破前一根下轨" : "通道内";
    return header(`唐奇安通道(${n})`, s) + `${brk}\n\n` + table(s, [["收", col(s.bars, "c")], ["上轨", d.upper], ["中轨", d.mid], ["下轨", d.lower]], tail);
  },
});

tool({
  name: "ta_keltner",
  label: "TA: 肯特纳通道",
  description: `肯特纳通道（EMA ± 倍数×ATR）。${DATA_HELP}`,
  params: { length: num("EMA 周期，默认 20"), mult: num("ATR 倍数，默认 2"), atr_length: num("ATR 周期，默认 10") },
  bars: 300,
  run(s, p, { tail }) {
    const k = keltner(s.bars, p.length ?? 20, p.mult ?? 2, p.atr_length ?? 10);
    const c = last(s.bars).c;
    return header("肯特纳通道", s) + `收盘${c > last(k.upper) ? "在上轨外" : c < last(k.lower) ? "在下轨外" : "在通道内"}\n\n` + table(s, [["收", col(s.bars, "c")], ["上轨", k.upper], ["中轨", k.mid], ["下轨", k.lower]], tail);
  },
});

tool({
  name: "ta_psar",
  label: "TA: 抛物线 SAR",
  description: `抛物线转向 SAR，可当移动止损。${DATA_HELP}`,
  params: { start: num("起始加速因子，默认 0.02"), increment: num("步长，默认 0.02"), max: num("最大加速因子，默认 0.2") },
  bars: 300,
  run(s, p, { tail }) {
    const r = psar(s.bars, p.start ?? 0.02, p.increment ?? 0.02, p.max ?? 0.2);
    const n = s.bars.length;
    const flip = lastIndexWhere(n, (i) => i > 1 && r.dir[i] !== r.dir[i - 1]);
    return (
      header("抛物线 SAR", s) +
      `当前${last(r.dir) === 1 ? "多头（SAR 在下）" : "空头（SAR 在上）"}，SAR=${fmt(last(r.sar))}；上次翻转在 ${flip >= 0 ? `${n - 1 - flip} 根前` : "加载范围外"}\n\n` +
      table(s, [["收", col(s.bars, "c")], ["SAR", r.sar], ["方向", r.dir.map((d) => (d === 1 ? "多" : "空"))]], tail)
    );
  },
});

tool({
  name: "ta_roc",
  label: "TA: ROC 动量",
  description: `变动率 ROC（N 根涨跌百分比）。${DATA_HELP}`,
  params: { length: num("周期，默认 12") },
  bars: 300,
  run(s, p, { tail }) {
    const v = roc(col(s.bars, "c"), p.length ?? 12);
    return header(`ROC(${p.length ?? 12})`, s) + `ROC=${pct(last(v))}\n\n` + table(s, [["收", col(s.bars, "c")], ["ROC%", v]], tail);
  },
});

tool({
  name: "ta_fibonacci",
  label: "TA: 斐波那契",
  description: `在最近 N 根里找波段最高/最低点，计算斐波那契回撤与扩展位，并标出当前价格位置。${DATA_HELP}`,
  params: { lookback: num("回看根数，默认 120") },
  bars: 300,
  run(s, p) {
    const n = s.bars.length;
    const lb = Math.min(n, p.lookback ?? 120);
    const seg = s.bars.slice(n - lb);
    let hiI = 0;
    let loI = 0;
    seg.forEach((b, i) => {
      if (b.h > seg[hiI].h) hiI = i;
      if (b.l < seg[loI].l) loI = i;
    });
    const hi = seg[hiI].h;
    const lo = seg[loI].l;
    const upLeg = loI < hiI; // low came first → measuring a rally, retrace down from the high
    const ratios = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.272, 1.618];
    const lvl = (r: number) => (upLeg ? hi - (hi - lo) * r : lo + (hi - lo) * r);
    const c = last(s.bars).c;
    const rows = ratios.map((r) => `| ${r} | ${fmt(lvl(r))} | ${pct((100 * (lvl(r) - c)) / c)} |`);
    return (
      header("斐波那契", s) +
      `最近 ${lb} 根：${upLeg ? "上涨" : "下跌"}波段，低点 ${fmt(lo)}（${timeStr(seg[loI].t, s.barMs)}）→ 高点 ${fmt(hi)}（${timeStr(seg[hiI].t, s.barMs)}）。当前收盘 ${fmt(c)}，回撤 ${fmt(Math.abs((upLeg ? hi - c : c - lo) / (hi - lo)), 3)}\n` +
      `${upLeg ? "回撤位从高点往下量（支撑）" : "反弹位从低点往上量（阻力）"}；>1 为扩展位\n\n| 比例 | 价位 | 距现价 |\n|---|---|---|\n${rows.join("\n")}`
    );
  },
});

tool({
  name: "ta_pivot_points",
  label: "TA: 枢轴点",
  description: `经典枢轴点（P、R1–R3、S1–S3），用上一个完整周期（日/周/月，UTC）的高低收计算。${DATA_HELP}`,
  params: { period: Type.Optional(strEnum(["day", "week", "month"] as const, "计算周期，默认：日内 K 线用 day，日线用 week，周线用 month")) },
  bars: 500,
  interval: "1h",
  run(s, p) {
    const period: "day" | "week" | "month" = p.period ?? (s.barMs < DAY ? "day" : s.barMs < 7 * DAY ? "week" : "month");
    const keyOf = (t: number) => {
      const d = new Date(t);
      if (period === "day") return d.toISOString().slice(0, 10);
      if (period === "month") return d.toISOString().slice(0, 7);
      const monday = new Date(t - (((d.getUTCDay() + 6) % 7) * DAY));
      return `W${monday.toISOString().slice(0, 10)}`;
    };
    const groups: { key: string; h: number; l: number; c: number }[] = [];
    for (const b of s.bars) {
      const k = keyOf(b.t);
      const g = last(groups);
      if (g && g.key === k) {
        g.h = Math.max(g.h, b.h);
        g.l = Math.min(g.l, b.l);
        g.c = b.c;
      } else groups.push({ key: k, h: b.h, l: b.l, c: b.c });
    }
    if (groups.length < 2) throw new Error(`数据不足一个完整的 ${period} 周期，请增大 limit`);
    const prev = groups[groups.length - 2];
    const P = (prev.h + prev.l + prev.c) / 3;
    const lv: [string, number][] = [
      ["R3", prev.h + 2 * (P - prev.l)],
      ["R2", P + (prev.h - prev.l)],
      ["R1", 2 * P - prev.l],
      ["P", P],
      ["S1", 2 * P - prev.h],
      ["S2", P - (prev.h - prev.l)],
      ["S3", prev.l - 2 * (prev.h - P)],
    ];
    const c = last(s.bars).c;
    return (
      header(`枢轴点（${period}）`, s) +
      `基于上一个周期 ${prev.key}：高 ${fmt(prev.h)} 低 ${fmt(prev.l)} 收 ${fmt(prev.c)}。当前收盘 ${fmt(c)}\n\n| 位 | 价位 | 距现价 |\n|---|---|---|\n` +
      lv.map(([k, v]) => `| ${k} | ${fmt(v)} | ${pct((100 * (v - c)) / c)} |`).join("\n")
    );
  },
});

tool({
  name: "ta_choppiness",
  label: "TA: 震荡指数",
  description: `震荡指数 Choppiness Index：>61.8 视为震荡，<38.2 视为趋势。${DATA_HELP}`,
  params: { length: num("周期，默认 14") },
  bars: 300,
  run(s, p, { tail }) {
    const v = choppiness(s.bars, p.length ?? 14);
    const x = last(v);
    return header("震荡指数", s) + `CHOP=${fmt(x, 2)} → ${x > 61.8 ? "震荡" : x < 38.2 ? "趋势" : "过渡"}\n\n` + table(s, [["收", col(s.bars, "c")], ["CHOP", v]], tail);
  },
});

// ============================================================================
// Signature tools (Speculation Lab, "真正有用的指标只有10个")
// ============================================================================

const sideParam = Type.Optional(strEnum(["long", "short", "both"] as const, "方向，默认 both"));
const sidesOf = (x: string | undefined): (1 | -1)[] => (x === "long" ? [1] : x === "short" ? [-1] : [1, -1]);
const signalsParam = num("列出最近多少个信号，默认 8", { minimum: 1, maximum: 50 });

// ---- 1. 半神 MACD ---------------------------------------------------------

tool({
  name: "ta_banshen_macd",
  label: "TA: 半神 MACD 背离",
  description:
    "半神 MACD（近似实现）：找 MACD 柱子的双背离/三背离（价格创新低、零轴下柱子一次比一次浅），柱子连续缩短两根才确认，下一根开盘进场；" +
    "止损=确认那根最低点减 1 ATR，止盈=止损幅度的 1.1 倍全平。只建议用在日线和 4 小时。输出历史信号及先到止盈/止损的回测结果。" +
    DATA_HELP,
  params: {
    side: sideParam,
    min_shallower: num("后一个波谷至少比前一个浅多少才算'明显'（0–1），默认 0.2", { minimum: 0, maximum: 0.9 }),
    max_gap: num("相邻两个波谷最多隔多少根，默认 50"),
    signals: signalsParam,
  },
  bars: 3000,
  interval: "4h",
  run(s, p) {
    requireBars(s, 100, "半神 MACD");
    const bars = s.bars;
    const m = macd(col(bars, "c"));
    const a = atr(bars, 14);
    const notes: string[] = [];
    if (![4 * HOUR, DAY].includes(s.barMs)) notes.push(`⚠️ 视频回测：小于 4 小时的周期算上手续费和滑点都是亏的，只建议用日线和 4 小时（当前 ${s.interval}）。`);
    const sigs: { d: Divergence; entry: number; pending: boolean; stop: number; target: number; res: TradeResult }[] = [];
    for (const side of sidesOf(p.side)) {
      const tr = histTroughs(m.hist, col(bars, "l"), col(bars, "h"), side);
      for (const d of findDivergences(tr, p.min_shallower ?? 0.2, p.max_gap ?? 50)) {
        const cb = bars[d.confirm];
        const pending = d.confirm + 1 >= bars.length;
        const entry = pending ? cb.c : bars[d.confirm + 1].o;
        const stop = side === 1 ? cb.l - a[d.confirm] : cb.h + a[d.confirm];
        const target = entry + 1.1 * (entry - stop);
        const res: TradeResult = pending ? { outcome: "open", exitIdx: -1 } : evalTrade(bars, d.confirm + 1, side, stop, target);
        sigs.push({ d, entry, pending, stop, target, res });
      }
    }
    sigs.sort((x, y) => x.d.confirm - y.d.confirm);
    const n = bars.length;
    const h = m.hist;
    const shrinkRun = (() => {
      let k = 0;
      for (let i = n - 1; i > 0 && Math.sign(h[i]) === Math.sign(h[n - 1]) && Math.abs(h[i]) < Math.abs(h[i - 1]); i--) k++;
      return k;
    })();
    const state = `当前柱子 ${fmt(h[n - 1])}（零轴${h[n - 1] < 0 ? "下" : "上"}方），已连续缩短 ${shrinkRun} 根${shrinkRun === 1 ? "，再缩短一根才算确认" : ""}`;
    const shown = sigs.slice(-(p.signals ?? 8));
    const rows = shown.map(({ d, entry, pending, stop, target, res }) => {
      const depths = d.troughs.map((t) => fmt(t.depth)).join(" → ");
      return `| ${timeStr(bars[d.confirm].t, s.barMs)} | ${sideName(d.side)} | ${d.kind === "triple" ? "三背离" : "双背离"} | ${depths} | ${fmt(entry)}${pending ? "（下一根开盘）" : ""} | ${fmt(stop)} | ${fmt(target)} | ${outcomeName(res)} |`;
    });
    const by = (k: Divergence["kind"]) => sigs.filter((x) => x.d.kind === k && !x.pending).map((x) => x.res);
    return (
      header("半神 MACD 背离（近似实现）", s) +
      notes.map((x) => x + "\n").join("") +
      `${state}\n` +
      `历史回测（加载区间内）— 双背离 ${tradeStats(by("double"))}；三背离 ${tradeStats(by("triple"))}\n` +
      `规则：确认=波谷后柱子连续缩短两根收完；进场=下一根开盘；止损=确认K线${"最低点"}−1 ATR（空单为最高点+1 ATR）；止盈=1.1 倍止损幅度全平。\n\n` +
      (rows.length
        ? `| 确认时间 | 方向 | 类型 | 柱子深度 | 进场 | 止损 | 止盈 | 结果 |\n|---|---|---|---|---|---|---|---|\n${rows.join("\n")}`
        : "加载区间内没有符合条件的背离。")
    );
  },
});

// ---- 2. ATR 止损分档 -------------------------------------------------------

tool({
  name: "ta_atr_stop",
  label: "TA: ATR 止损分档",
  description:
    "按视频的 ATR(14) 分档放止损：量最后一根已收盘 K 线（进场那根）的高低差，不到 1 个 ATR 止损放 1 ATR，1–2 个放 2 ATR，超过 2 个放 3 ATR（且只在方向特别有把握时进）。" +
    "给出 account 和 risk_pct 时同时算仓位。" +
    DATA_HELP,
  params: {
    side: Type.Optional(strEnum(["long", "short"] as const, "方向，默认 long")),
    atr_length: num("ATR 周期，默认 14"),
    entry: num("进场价，默认用最后一根收盘价"),
    account: num("账户规模（金额），可选"),
    risk_pct: num("每笔风险占账户百分比，默认 1"),
  },
  bars: 200,
  run(s, p) {
    const side: 1 | -1 = p.side === "short" ? -1 : 1;
    const a = atr(s.bars, p.atr_length ?? 14);
    const b = last(s.bars);
    const st = atrTierStop(b, last(a), side);
    const entry = p.entry ?? b.c;
    const risk = Math.abs(entry - st.stop);
    const lines = [
      `进场K线高低差 ${fmt(b.h - b.l)} = ${fmt(st.ratio, 2)} 个 ATR（ATR=${fmt(last(a))}）→ 止损放 ${st.mult} 个 ATR`,
      `${sideName(side)}单进场 ${fmt(entry)}，止损 ${fmt(st.stop)}（距离 ${fmt(risk)}，${pct((100 * risk) / entry).replace("+", "")}）`,
      `1:1 目标 ${fmt(entry + side * risk)}，1:2 目标 ${fmt(entry + 2 * side * risk)}`,
    ];
    if (st.mult === 3) lines.push("⚠️ 这根波动超过 2 个 ATR，远超平时：只有对方向特别有把握才进。");
    if (p.account) {
      const rp = p.risk_pct ?? 1;
      const money = (p.account * rp) / 100;
      lines.push(`账户 ${fmt(p.account)} × ${rp}% = 本笔最多亏 ${fmt(money)} → 仓位 ${fmt(money / risk)} 单位（名义金额 ${fmt((money / risk) * entry)}）`);
    }
    lines.push("自带止损线的指标（如半神 MACD）优先用它自带的止损；不带止损的指标按这个分档放。");
    return header("ATR 止损分档", s) + lines.join("\n");
  },
});

// ---- 3. Vegas 隧道 ---------------------------------------------------------

tool({
  name: "ta_vegas_tunnel",
  label: "TA: Vegas 隧道",
  description:
    "Vegas 隧道：EMA144/169 为隧道，EMA576/676 看大方向，EMA12 过滤假突破。隧道在大方向线上方且 EMA12 在隧道上方为多头（只做多），反之为空头。" +
    "多头回踩隧道是进场位；跌破隧道时看成交量：≥ 前 20 根均量的 3 倍立即止损，否则给 24 小时收回；跌破 EMA676 必须走（止损挂在 676）。止盈 1:1 先出一半。" +
    DATA_HELP,
  params: {
    volume_mult: num("放量阈值（相对前 20 根均量），默认 3"),
    grace_hours: num("跌破隧道后等待收回的小时数，默认 24"),
    touch_pct: num("价格距隧道多少百分比内算回踩，默认 0.5"),
  },
  bars: 2000,
  interval: "4h",
  run(s, p) {
    requireBars(s, 676 + 100, "Vegas 隧道（EMA676）");
    const bars = s.bars;
    const c = col(bars, "c");
    const [e12, e144, e169, e576, e676] = [12, 144, 169, 576, 676].map((n) => ema(c, n));
    const n = bars.length;
    const volAvg = sma(col(bars, "v"), 20);
    const state = (i: number): 1 | -1 | 0 => {
      const tTop = Math.max(e144[i], e169[i]);
      const tBot = Math.min(e144[i], e169[i]);
      const bTop = Math.max(e576[i], e676[i]);
      const bBot = Math.min(e576[i], e676[i]);
      if (tBot > bTop && e12[i] > tTop) return 1;
      if (tTop < bBot && e12[i] < tBot) return -1;
      return 0;
    };
    const i = n - 1;
    const st = state(i);
    const tTop = Math.max(e144[i], e169[i]);
    const tBot = Math.min(e144[i], e169[i]);
    const price = c[i];
    const loc = price > tTop ? "隧道上方" : price < tBot ? "隧道下方" : "隧道内";
    const out: string[] = [
      `EMA12 ${fmt(e12[i])} · 隧道 ${fmt(tBot)}–${fmt(tTop)} · 大方向 EMA576 ${fmt(e576[i])} / EMA676 ${fmt(e676[i])}`,
      `状态：${st === 1 ? "多头（只做多）" : st === -1 ? "空头（只做空）" : "均线交织，方向不清 → 少做"}；收盘 ${fmt(price)} 在${loc}，距隧道 ${pct((100 * (price - (price > tTop ? tTop : tBot))) / price)}`,
    ];
    if (st !== 0) {
      let start = i;
      while (start > 0 && state(start - 1) === st) start--;
      const tol = (p.touch_pct ?? 0.5) / 100;
      let touches = 0;
      for (let k = start; k <= i; k++) {
        const top = Math.max(e144[k], e169[k]);
        const bot = Math.min(e144[k], e169[k]);
        const touched = st === 1 ? bars[k].l <= top * (1 + tol) && bars[k].c >= bot : bars[k].h >= bot * (1 - tol) && bars[k].c <= top;
        const prevTouched =
          k > start &&
          (st === 1
            ? bars[k - 1].l <= Math.max(e144[k - 1], e169[k - 1]) * (1 + tol)
            : bars[k - 1].h >= Math.min(e144[k - 1], e169[k - 1]) * (1 - tol));
        if (touched && !prevTouched) touches++;
      }
      out.push(`本段${st === 1 ? "多头" : "空头"}始于 ${timeStr(bars[start].t, s.barMs)}（${i - start} 根前），期间回踩隧道 ${touches} 次${touches >= 2 ? "（一段涨幅不大的趋势里最多进两次）" : ""}`);
      const edge = st === 1 ? tTop : tBot;
      const stop = e676[i];
      const risk = Math.abs(edge - stop);
      out.push(`计划：在隧道 ${fmt(edge)} 附近${st === 1 ? "做多" : "做空"}，止损 EMA676 ${fmt(stop)}（距离 ${pct((100 * risk) / edge).replace("+", "")}），1:1 先出一半于 ${fmt(edge + st * risk)}，剩余持有到收盘跌破隧道`);
      // Most recent close through the tunnel against the trend
      const brk = lastIndexWhere(n, (k) => k > start && (st === 1 ? c[k] < Math.min(e144[k], e169[k]) && c[k - 1] >= Math.min(e144[k - 1], e169[k - 1]) : c[k] > Math.max(e144[k], e169[k]) && c[k - 1] <= Math.max(e144[k - 1], e169[k - 1])));
      if (brk >= 0) {
        const ratio = bars[brk].v / volAvg[brk - 1];
        const graceBars = Math.max(1, Math.round(((p.grace_hours ?? 24) * HOUR) / s.barMs));
        let reclaimed = -1;
        for (let k = brk + 1; k <= Math.min(i, brk + graceBars); k++) {
          const back = st === 1 ? c[k] >= Math.min(e144[k], e169[k]) : c[k] <= Math.max(e144[k], e169[k]);
          if (back) {
            reclaimed = k;
            break;
          }
        }
        const thr = p.volume_mult ?? 3;
        const verdict =
          ratio >= thr
            ? `放量 ${fmt(ratio, 1)} 倍 ≥ ${thr} 倍 → 有大资金砸盘，应立即止损`
            : reclaimed >= 0
              ? `量 ${fmt(ratio, 1)} 倍不大，${reclaimed - brk} 根后收回隧道 → 按规则继续持有`
              : i - brk >= graceBars
                ? `量 ${fmt(ratio, 1)} 倍不大，但 ${p.grace_hours ?? 24} 小时内没收回 → 应离场`
                : `量 ${fmt(ratio, 1)} 倍不大 → 再等 ${graceBars - (i - brk)} 根（共 ${p.grace_hours ?? 24} 小时）看能否收回`;
        out.push(`最近一次收盘${st === 1 ? "跌破" : "升破"}隧道：${timeStr(bars[brk].t, s.barMs)}，${verdict}`);
      }
      const beyond676 = st === 1 ? price < e676[i] : price > e676[i];
      if (beyond676) out.push("⛔ 收盘已越过 EMA676：无论成交量如何都必须离场。");
    }
    return header("Vegas 隧道", s) + out.join("\n");
  },
});

// ---- 4. ADX 趋势策略 -------------------------------------------------------

tool({
  name: "ta_adx_trend",
  label: "TA: ADX 趋势策略",
  description:
    "ADX 趋势策略（视频用 1 小时图）：做多三条件同时满足——价格在大周期（默认 4h）200 均线上方；ADX ≥ 50（社区版算法）；随机 RSI 跌到 20 以下后金叉，收盘进场。做空镜像。" +
    "止损按 ATR 分档，止盈 1:1 先出一半。输出当前条件逐项检查和历史信号回测。" +
    DATA_HELP,
  params: {
    side: sideParam,
    threshold: num("ADX 门槛，默认 50"),
    adx_length: num("ADX 周期，默认 14"),
    smoothing: adxSmoothing,
    htf_interval: Type.Optional(strEnum(INTERVALS, "大周期，默认 4h")),
    htf_ma: num("大周期均线长度（SMA），默认 200"),
    oversold: num("随机 RSI 超卖线，默认 20（超买线 = 100 − 它）"),
    signals: signalsParam,
  },
  bars: 3000,
  interval: "1h",
  async run(s, p, ctx) {
    const bars = s.bars;
    const htfInterval: Interval = p.htf_interval ?? "4h";
    const maLen = p.htf_ma ?? 200;
    const htf = await ctx.loadOther(htfInterval);
    requireBars(htf, maLen + 1, `大周期 ${htfInterval} SMA${maLen}`);
    const htfMa = sma(col(htf.bars, "c"), maLen);
    const htfMs = INTERVAL_MS[htfInterval];
    // HTF MA as known at each base bar's close (only fully closed HTF bars)
    const maAt = nans(bars.length);
    let j = -1;
    for (let i = 0; i < bars.length; i++) {
      const closeT = bars[i].t + s.barMs;
      while (j + 1 < htf.bars.length && htf.bars[j + 1].t + htfMs <= closeT) j++;
      if (j >= 0) maAt[i] = htfMa[j];
    }
    const thr = p.threshold ?? 50;
    const os = p.oversold ?? 20;
    const d = adx(bars, p.adx_length ?? 14, p.smoothing ?? "sma");
    const sr = stochRsi(col(bars, "c"));
    const a = atr(bars, 14);
    const cond = (i: number, side: 1 | -1) => {
      const trend = ok(maAt[i]) && (side === 1 ? bars[i].c > maAt[i] : bars[i].c < maAt[i]);
      const strong = d.adx[i] >= thr;
      let dipped = false;
      for (let k = Math.max(0, i - 5); k <= i; k++) if (side === 1 ? sr.k[k] < os : sr.k[k] > 100 - os) dipped = true;
      const cross = side === 1 ? crossUp(sr.k, sr.d, i) : crossDown(sr.k, sr.d, i);
      return { trend, strong, trigger: dipped && cross };
    };
    const results: { i: number; side: 1 | -1; stop: AtrStop; res: TradeResult; target: number }[] = [];
    for (const side of sidesOf(p.side)) {
      for (let i = 1; i < bars.length; i++) {
        const c0 = cond(i, side);
        if (!(c0.trend && c0.strong && c0.trigger)) continue;
        const st = atrTierStop(bars[i], a[i], side);
        const target = bars[i].c + (bars[i].c - st.stop);
        results.push({ i, side, stop: st, target, res: evalTrade(bars, i + 1, side, st.stop, target) });
      }
    }
    results.sort((x, y) => x.i - y.i);
    const i = bars.length - 1;
    const checks = sidesOf(p.side).map((side) => {
      const c0 = cond(i, side);
      return (
        `**${sideName(side)}**：价格${side === 1 ? "在" : "在"} ${htfInterval} SMA${maLen}（${fmt(maAt[i])}）${side === 1 ? "上方" : "下方"} ${yes(c0.trend)}；` +
        `ADX ${fmt(d.adx[i], 1)} ≥ ${thr} ${yes(c0.strong)}；随机 RSI ${side === 1 ? `跌破 ${os} 后金叉` : `升破 ${100 - os} 后死叉`}（K=${fmt(sr.k[i], 1)} D=${fmt(sr.d[i], 1)}）${yes(c0.trigger)}`
      );
    });
    const rows = results.slice(-(p.signals ?? 8)).map(
      (r) =>
        `| ${timeStr(bars[r.i].t, s.barMs)} | ${sideName(r.side)} | ${fmt(bars[r.i].c)} | ${fmt(d.adx[r.i], 1)} | ${fmt(r.stop.stop)}（${r.stop.mult}ATR） | ${fmt(r.target)} | ${outcomeName(r.res)} |`,
    );
    return (
      header("ADX 趋势策略", s) +
      `${checks.join("\n")}\n+DI ${fmt(d.plusDI[i], 1)} / -DI ${fmt(d.minusDI[i], 1)}（ADX 不分涨跌，方向看大周期均线）\n` +
      `历史信号（到 1:1）：${tradeStats(results.map((r) => r.res))}\n` +
      (s.interval !== "1h" ? `ℹ️ 视频规则基于 1 小时图，当前 ${s.interval}。\n` : "") +
      "\n" +
      (rows.length ? `| 时间 | 方向 | 进场 | ADX | 止损 | 1:1 | 结果 |\n|---|---|---|---|---|---|---|\n${rows.join("\n")}` : "加载区间内没有三条件同时满足的信号。")
    );
  },
});

// ---- 5. 超级趋势 -----------------------------------------------------------

tool({
  name: "ta_supertrend",
  label: "TA: 超级趋势",
  description:
    "超级趋势（近似实现，参数因子 2.5）：线在价格下方为多头。视频用的'成交量+AI'版本源码未公开，这里用成交量加权动量给线着色（绿/红）代替 AI 颜色；" +
    "三角=线刚翻到价格下方且为绿，圆点=颜色刚变绿。做多=线在下方+绿色+出现三角或圆点+阳线，收盘进场，止损放线下（线即移动止损）。" +
    "用震荡指数（长度 10）识别震荡（视频里 K 线变橙色），震荡时不做。" +
    DATA_HELP,
  params: {
    side: sideParam,
    atr_length: num("ATR 周期，默认 10"),
    factor: num("因子，默认 2.5（越小跟得越紧）"),
    color_length: num("颜色（成交量加权动量）回看根数，默认 10"),
    chop_length: num("震荡指数长度，默认 10"),
    chop_threshold: num("震荡阈值，默认 61.8"),
    signals: signalsParam,
  },
  bars: 1500,
  interval: "4h",
  run(s, p, { tail }) {
    const bars = s.bars;
    const st = supertrend(bars, p.atr_length ?? 10, p.factor ?? 2.5);
    const cl = p.color_length ?? 10;
    const vwm = bars.map((_, i) => {
      if (i < cl) return NaN;
      let x = 0;
      for (let k = i - cl + 1; k <= i; k++) x += (bars[k].c - bars[k].o) * bars[k].v;
      return x;
    });
    const color = vwm.map((x) => (!ok(x) ? 0 : x >= 0 ? 1 : -1));
    const chop = choppiness(bars, p.chop_length ?? 10);
    const choppy = chop.map((x) => x > (p.chop_threshold ?? 61.8));
    const mark = bars.map((_, i) => {
      if (i === 0) return "";
      for (const side of [1, -1] as const) {
        if (st.trend[i] === side && st.trend[i - 1] !== side && color[i] === side) return side === 1 ? "▲" : "▼";
        if (st.trend[i] === side && st.trend[i - 1] === side && color[i] === side && color[i - 1] !== side) return "●";
      }
      return "";
    });
    const results: { i: number; side: 1 | -1; res: TradeResult; stop: number; target: number }[] = [];
    for (let i = 1; i < bars.length; i++) {
      for (const side of sidesOf(p.side)) {
        const bodyOk = side === 1 ? bars[i].c > bars[i].o : bars[i].c < bars[i].o;
        if (st.trend[i] === side && color[i] === side && mark[i] && bodyOk && !choppy[i]) {
          const stop = st.line[i];
          const target = bars[i].c + (bars[i].c - stop);
          results.push({ i, side, stop, target, res: evalTrade(bars, i + 1, side, stop, target) });
        }
      }
    }
    const i = bars.length - 1;
    const rows = results.slice(-(p.signals ?? 8)).map((r) => `| ${timeStr(bars[r.i].t, s.barMs)} | ${sideName(r.side)} ${mark[r.i]} | ${fmt(bars[r.i].c)} | ${fmt(r.stop)} | ${fmt(r.target)} | ${outcomeName(r.res)} |`);
    return (
      header("超级趋势（近似实现）", s) +
      `当前：线 ${fmt(st.line[i])} 在价格${st.trend[i] === 1 ? "下方（多头）" : "上方（空头）"}，颜色${color[i] === 1 ? "绿" : "红"}（成交量加权动量代替 AI），震荡指数 ${fmt(chop[i], 1)} ${choppy[i] ? "→ 🟧 震荡，先不做" : "→ 非震荡"}\n` +
      `历史信号（到 1:1，排除震荡期）：${tradeStats(results.map((r) => r.res))}\n\n` +
      table(s, [["收", col(bars, "c")], ["超级趋势线", st.line], ["方向", st.trend.map((t) => (t === 1 ? "多" : "空"))], ["颜色", color.map((c) => (c === 1 ? "绿" : "红"))], ["记号", mark], ["震荡", choppy.map((x) => (x ? "🟧" : ""))]], tail) +
      "\n\n" +
      (rows.length ? `| 时间 | 信号 | 进场 | 止损 | 1:1 | 结果 |\n|---|---|---|---|---|---|\n${rows.join("\n")}` : "加载区间内没有符合条件的信号。")
    );
  },
});

// ---- 6. 洛伦兹分类 ---------------------------------------------------------

/**
 * Simplified Lorentzian Classification (jdehorty): kNN with Lorentzian distance over
 * five normalised features; label = direction of close `horizon` bars later.
 */
export function lorentzian(bars: Bar[], opts: { neighbors?: number; maxBarsBack?: number; horizon?: number; minVote?: number } = {}) {
  const k = opts.neighbors ?? 8;
  const back = opts.maxBarsBack ?? 2000;
  const horizon = opts.horizon ?? 4;
  const c = col(bars, "c");
  const raw = [rsi(c, 14), wavetrend(bars, 10, 11), cci(bars, 20), adx(bars, 20, "rma").adx, rsi(c, 9)];
  // expanding min-max normalisation (no look-ahead)
  const feats = raw.map((f) => {
    let lo = Infinity;
    let hi = -Infinity;
    return f.map((x) => {
      if (!ok(x)) return NaN;
      lo = Math.min(lo, x);
      hi = Math.max(hi, x);
      return hi === lo ? 0.5 : (x - lo) / (hi - lo);
    });
  });
  const n = bars.length;
  const pred = nans(n);
  const start = Math.max(0, n - back);
  for (let i = start; i < n; i++) {
    if (feats.some((f) => !ok(f[i]))) continue;
    const best: { d: number; y: number }[] = [];
    for (let j = Math.max(0, i - back); j <= i - horizon; j += 4) {
      if (feats.some((f) => !ok(f[j]))) continue;
      let dist = 0;
      for (const f of feats) dist += Math.log(1 + Math.abs(f[i] - f[j]));
      const y = Math.sign(c[j + horizon] - c[j]);
      if (best.length < k) best.push({ d: dist, y });
      else {
        let worst = 0;
        for (let q = 1; q < best.length; q++) if (best[q].d > best[worst].d) worst = q;
        if (dist < best[worst].d) best[worst] = { d: dist, y };
      }
    }
    if (best.length) pred[i] = best.reduce((s0, b) => s0 + b.y, 0);
  }
  // The signal only flips on a clear majority (|vote| ≥ minVote); otherwise it keeps its previous value.
  // The original script uses volatility / regime filters instead; this is a simpler stand-in.
  const minVote = opts.minVote ?? 4;
  const signal = nans(n);
  let cur = 0;
  for (let i = 0; i < n; i++) {
    if (ok(pred[i]) && Math.abs(pred[i]) >= minVote) cur = Math.sign(pred[i]);
    signal[i] = ok(pred[i]) ? cur : NaN;
  }
  return { pred, signal };
}

tool({
  name: "ta_lorentzian",
  label: "TA: 洛伦兹分类",
  description:
    "洛伦兹分类（简化近似实现，非原作者代码）：用 RSI/WaveTrend/CCI/ADX 等特征在历史中找最相似的 K 线（kNN，洛伦兹距离），投票预测后 4 根涨跌；投票差 ≥ min_vote 才改变方向（代替原版过滤器）。" +
    "按视频建议只用来定方向：最近一次标记为买就只做半神 MACD 或超级趋势给出的多单。附带预测方向的历史命中率。" +
    DATA_HELP,
  params: {
    neighbors: num("近邻数，默认 8"),
    max_bars_back: num("回看根数，默认 2000"),
    min_vote: num("投票差至少多少才改变方向（代替原版的过滤器），默认 4"),
    signals: signalsParam,
  },
  bars: 3000,
  interval: "1h",
  run(s, p) {
    requireBars(s, 300, "洛伦兹分类");
    const bars = s.bars;
    const { pred, signal } = lorentzian(bars, { neighbors: p.neighbors ?? 8, maxBarsBack: p.max_bars_back ?? 2000, minVote: p.min_vote ?? 4 });
    const n = bars.length;
    const flips: number[] = [];
    for (let i = 1; i < n; i++) if (ok(signal[i]) && ok(signal[i - 1]) && signal[i] !== signal[i - 1] && signal[i] !== 0) flips.push(i);
    let hit = 0;
    let tot = 0;
    for (let i = 0; i + 4 < n; i++) {
      if (!ok(pred[i]) || pred[i] === 0) continue;
      tot++;
      if (Math.sign(pred[i]) === Math.sign(bars[i + 4].c - bars[i].c)) hit++;
    }
    const lastFlip = last(flips);
    const rows = flips.slice(-(p.signals ?? 8)).map((i) => `| ${timeStr(bars[i].t, s.barMs)} | ${signal[i] === 1 ? "买" : "卖"} | ${fmt(bars[i].c)} | ${fmt(pred[i], 0)} |`);
    return (
      header("洛伦兹分类（简化近似实现）", s) +
      `当前方向：${last(signal) === 1 ? "🟢 买（只做多单）" : last(signal) === -1 ? "🔴 卖（只做空单）" : "未定"}；投票 ${fmt(last(pred), 0)}/${p.neighbors ?? 8}` +
      (lastFlip !== undefined ? `；最近一次标记在 ${timeStr(bars[lastFlip].t, s.barMs)}（${n - 1 - lastFlip} 根前）` : "") +
      `\n预测后 4 根方向的命中率：${tot ? ((100 * hit) / tot).toFixed(1) : "n/a"}%（${tot} 次）。视频重测：英伟达 72%，比特币 1 小时只有 43%——不要单独当策略用。\n\n` +
      (rows.length ? `| 标记时间 | 标记 | 收盘 | 投票 |\n|---|---|---|---|\n${rows.join("\n")}` : "")
    );
  },
});

// ---- 7. 聪明钱 -------------------------------------------------------------

interface OrderBlock {
  side: 1 | -1;
  top: number;
  bottom: number;
  idx: number;
}

export function smartMoney(bars: Bar[], swingLen = 10) {
  const highs = col(bars, "h");
  const lows = col(bars, "l");
  const ph = new Set(pivots(highs, swingLen, swingLen, "high"));
  const pl = new Set(pivots(lows, swingLen, swingLen, "low"));
  let lastHigh: { price: number; idx: number; crossed: boolean } | null = null;
  let lastLow: { price: number; idx: number; crossed: boolean } | null = null;
  let trend = 0;
  const events: { idx: number; kind: "BOS" | "CHoCH"; side: 1 | -1; level: number }[] = [];
  let obs: OrderBlock[] = [];
  for (let i = 0; i < bars.length; i++) {
    // pivots become known swingLen bars later
    const pi = i - swingLen;
    if (pi >= 0 && ph.has(pi)) lastHigh = { price: highs[pi], idx: pi, crossed: false };
    if (pi >= 0 && pl.has(pi)) lastLow = { price: lows[pi], idx: pi, crossed: false };
    const c = bars[i].c;
    if (lastHigh && !lastHigh.crossed && c > lastHigh.price) {
      events.push({ idx: i, kind: trend === -1 ? "CHoCH" : "BOS", side: 1, level: lastHigh.price });
      trend = 1;
      lastHigh.crossed = true;
      let k = lastHigh.idx;
      for (let q = lastHigh.idx; q < i; q++) if (lows[q] < lows[k]) k = q;
      obs.push({ side: 1, top: highs[k], bottom: lows[k], idx: k });
    }
    if (lastLow && !lastLow.crossed && c < lastLow.price) {
      events.push({ idx: i, kind: trend === 1 ? "CHoCH" : "BOS", side: -1, level: lastLow.price });
      trend = -1;
      lastLow.crossed = true;
      let k = lastLow.idx;
      for (let q = lastLow.idx; q < i; q++) if (highs[q] > highs[k]) k = q;
      obs.push({ side: -1, top: highs[k], bottom: lows[k], idx: k });
    }
    // mitigation: an order block is used up once price closes through it
    obs = obs.filter((ob) => (ob.side === 1 ? c >= ob.bottom : c <= ob.top));
  }
  return { trend, events, obs, lastHigh, lastLow };
}

tool({
  name: "ta_smart_money",
  label: "TA: 聪明钱结构",
  description:
    "聪明钱概念 SMC（近似实现）：自动识别摆动高低点、BOS（突破前高/前低，趋势延续）和 CHoCH（反向突破，趋势可能转变）、订单块（突破前最后的反向K线区间）、溢价区/折价区。" +
    "规则：上涨中只在平衡位下方的折价区找多，价格回踩多头订单块时做多，止损放订单块下沿，目标看上方的空头订单块或前高。" +
    DATA_HELP,
  params: { swing_length: num("摆动点左右强度，默认 10"), events: num("列出最近多少个结构事件，默认 8") },
  bars: 1000,
  interval: "4h",
  run(s, p) {
    const bars = s.bars;
    const L = p.swing_length ?? 10;
    requireBars(s, L * 6, "聪明钱结构");
    const r = smartMoney(bars, L);
    const i = bars.length - 1;
    const c = bars[i].c;
    const from = Math.min(r.lastHigh?.idx ?? i, r.lastLow?.idx ?? i);
    const rangeHi = Math.max(...bars.slice(from).map((b) => b.h));
    const rangeLo = Math.min(...bars.slice(from).map((b) => b.l));
    const eq = (rangeHi + rangeLo) / 2;
    const zone = c < eq ? "折价区（平衡位下方，适合找多）" : "溢价区（平衡位上方，适合找空，不追多）";
    const nearOb = (side: 1 | -1) =>
      r.obs
        .filter((o) => o.side === side)
        .sort((a, b) => Math.abs((a.top + a.bottom) / 2 - c) - Math.abs((b.top + b.bottom) / 2 - c))
        .slice(0, 3);
    const obLine = (o: OrderBlock) => `${o.side === 1 ? "多头" : "空头"}订单块 ${fmt(o.bottom)}–${fmt(o.top)}（形成于 ${timeStr(bars[o.idx].t, s.barMs)}，距现价 ${pct((100 * ((o.top + o.bottom) / 2 - c)) / c)}）`;
    const ev = r.events.slice(-(p.events ?? 8)).map((e) => `| ${timeStr(bars[e.idx].t, s.barMs)} | ${e.kind} | ${e.side === 1 ? "向上" : "向下"} | ${fmt(e.level)} |`);
    const plans: string[] = [];
    for (const side of [1, -1] as const) {
      if (r.trend !== side) continue;
      const inZone = side === 1 ? c < eq : c > eq;
      const ob = nearOb(side).find((o) => (side === 1 ? o.bottom <= c : o.top >= c));
      if (!ob) continue;
      const entry = side === 1 ? ob.top : ob.bottom;
      const stop = side === 1 ? ob.bottom : ob.top;
      const opp = r.obs.filter((o) => o.side === -side && (side === 1 ? o.bottom > entry : o.top < entry)).sort((a, b) => (side === 1 ? a.bottom - b.bottom : b.top - a.top))[0];
      const target = opp ? (side === 1 ? opp.bottom : opp.top) : side === 1 ? rangeHi : rangeLo;
      const rr = Math.abs(target - entry) / Math.abs(entry - stop);
      const touching = side === 1 ? bars[i].l <= ob.top : bars[i].h >= ob.bottom;
      plans.push(
        `${sideName(side)}：${inZone ? "✅ 在" + (side === 1 ? "折价区" : "溢价区") : "❌ 不在" + (side === 1 ? "折价区（不追高）" : "溢价区")}；${touching ? "价格正在回踩" : "等待回踩"}订单块 → 进场 ${fmt(entry)}，止损 ${fmt(stop)}，目标 ${fmt(target)}（${opp ? "对侧订单块" : "区间极值"}），盈亏比 ${fmt(rr, 2)}`,
      );
    }
    return (
      header("聪明钱结构（近似实现）", s) +
      `结构趋势：${r.trend === 1 ? "多头" : r.trend === -1 ? "空头" : "未定"}；当前区间 ${fmt(rangeLo)}–${fmt(rangeHi)}，平衡位 ${fmt(eq)}，收盘 ${fmt(c)} 在${zone}\n` +
      `未失效的订单块：\n${[...nearOb(1), ...nearOb(-1)].map((o) => "- " + obLine(o)).join("\n") || "- 无"}\n` +
      (plans.length ? `计划：\n${plans.map((x) => "- " + x).join("\n")}\n` : "") +
      "ℹ️ 视频回测：枢轴点'回到中轴做多'的配合规则在 BTC 15 分钟上 90 次合计亏损，不要再用。\n\n" +
      (ev.length ? `| 时间 | 事件 | 方向 | 突破位 |\n|---|---|---|---|\n${ev.join("\n")}` : "")
    );
  },
});

// ---- 8. 成交量分布 ---------------------------------------------------------

tool({
  name: "ta_volume_profile",
  label: "TA: 成交量分布",
  description:
    "成交量分布（可见范围）：按价位统计成交量，给出 POC（成交最多的价位）、价值区 VAH/VAL 和主要成交密集区。从下方涨上来时 POC 是阻力，从上方跌下来是支撑；" +
    "到了 POC 先别急着进，同时检查半神 MACD 背离和 Vegas 隧道是否也在附近（共振）。" +
    DATA_HELP,
  params: { lookback: num("统计最近多少根，默认 300"), rows: num("价格分层数，默认 50"), value_area: num("价值区比例，默认 0.7") },
  bars: 1500,
  interval: "4h",
  run(s, p) {
    requireVolume(s);
    const bars = s.bars;
    const lb = Math.min(bars.length, p.lookback ?? 300);
    const vp = volumeProfile(bars.slice(-lb), p.rows ?? 50, p.value_area ?? 0.7);
    const c = last(bars).c;
    const a = last(atr(bars, 14));
    const nodes = vp.rows
      .map((r, k) => ({ ...r, k }))
      .filter((r, k, arr) => (k === 0 || r.vol >= arr[k - 1].vol) && (k === arr.length - 1 || r.vol >= arr[k + 1].vol))
      .sort((x, y) => y.vol - x.vol)
      .slice(0, 5);
    const maxV = Math.max(...vp.rows.map((r) => r.vol));
    const rel = c >= vp.poc ? "价格在 POC 上方 → POC 是下方支撑" : "价格在 POC 下方 → POC 是上方阻力";
    // confluence checks
    const conf: string[] = [];
    const m = macd(col(bars, "c"));
    for (const side of [1, -1] as const) {
      const div = last(findDivergences(histTroughs(m.hist, col(bars, "l"), col(bars, "h"), side)));
      if (div && bars.length - 1 - div.confirm <= 10) conf.push(`半神 MACD ${div.kind === "triple" ? "三" : "双"}背离（${sideName(side)}，${bars.length - 1 - div.confirm} 根前确认）`);
    }
    if (bars.length >= 200) {
      const cc = col(bars, "c");
      const t1 = last(ema(cc, 144));
      const t2 = last(ema(cc, 169));
      const near = Math.abs((t1 + t2) / 2 - vp.poc) <= a;
      conf.push(`Vegas 隧道 ${fmt(Math.min(t1, t2))}–${fmt(Math.max(t1, t2))} ${near ? "✅ 与 POC 相距 1 ATR 内" : "❌ 离 POC 超过 1 ATR"}`);
    }
    const nodeRows = nodes.map((r) => `| ${fmt(r.lo)}–${fmt(r.hi)} | ${"█".repeat(Math.max(1, Math.round((10 * r.vol) / maxV)))} | ${pct((100 * ((r.lo + r.hi) / 2 - c)) / c)} |`);
    return (
      header(`成交量分布（最近 ${lb} 根）`, s) +
      `POC ${fmt(vp.poc)} · 价值区 ${fmt(vp.val)}–${fmt(vp.vah)} · 收盘 ${fmt(c)}（距 POC ${fmt((c - vp.poc) / a, 2)} 个 ATR）\n${rel}\n` +
      `共振检查：${conf.length ? conf.join("；") : "无"}\n提醒：POC 不是每次都能挡住价格，要等其他指标一起确认再动手。\n\n` +
      `| 成交密集区 | 相对量 | 距现价 |\n|---|---|---|\n${nodeRows.join("\n")}`
    );
  },
});

// ---- 9. 努力与结果 ---------------------------------------------------------

/**
 * Effort vs Result oscillator (own definition — the TradingView script in the video is not public):
 *   effort = volume / SMA(volume, 20);  result = (close − prev close) / ATR(14)
 *   main   = EMA(200 × result / max(effort, 0.25), 9);  signal = EMA(main, 5)
 * Large volume with little price movement pulls `main` toward 0 (absorption).
 */
export function effortResult(bars: Bar[], volLen = 20, atrLen = 14, mainLen = 9, sigLen = 5) {
  const vAvg = sma(col(bars, "v"), volLen);
  const a = atr(bars, atrLen);
  const raw = bars.map((b, i) => {
    if (i === 0 || !ok(vAvg[i]) || !ok(a[i]) || vAvg[i] === 0) return NaN;
    const effort = b.v / vAvg[i];
    const result = (b.c - bars[i - 1].c) / a[i];
    return (200 * result) / Math.max(effort, 0.25);
  });
  const main = ema(raw, mainLen);
  const signal = ema(main, sigLen);
  const absorption = bars.map((b, i) => ok(vAvg[i]) && ok(a[i]) && b.v / vAvg[i] >= 2 && Math.abs(b.c - b.o) / a[i] < 0.3);
  return { main, signal, absorption };
}

tool({
  name: "ta_effort_result",
  label: "TA: 努力与结果",
  description:
    "努力与结果（威科夫，自定义近似公式，±30 阈值未经校准）：努力=成交量，结果=价格移动。量很大价格却走不动（吸收）说明有人挡着，趋势可能要变，越靠近关键支撑阻力越可靠。" +
    "做多规则：MACD 与价格底背离，前大波谷是后小波谷的 2–3 倍（差太多不算），指标在 −30 以下时主线上穿信号线，收盘进场；止损放下方支撑，1:1 先出一半，剩余拿到上方阻力。做空镜像。" +
    DATA_HELP,
  params: {
    side: sideParam,
    level: num("阈值，默认 30"),
    min_ratio: num("大小波谷深度比下限，默认 2"),
    max_ratio: num("大小波谷深度比上限，默认 3"),
    signals: signalsParam,
  },
  bars: 2000,
  interval: "1h",
  run(s, p, { tail }) {
    requireVolume(s);
    const bars = s.bars;
    requireBars(s, 200, "努力与结果");
    const er = effortResult(bars);
    const lvl = p.level ?? 30;
    const lo = p.min_ratio ?? 2;
    const hi = p.max_ratio ?? 3;
    const m = macd(col(bars, "c"));
    const lows = col(bars, "l");
    const highs = col(bars, "h");
    const out: { i: number; side: 1 | -1; ratio: number; stop: number; tp1: number; tp2: number; res: TradeResult; valid: boolean }[] = [];
    for (const side of sidesOf(p.side)) {
      const tr = histTroughs(m.hist, lows, highs, side);
      for (let i = 1; i < bars.length; i++) {
        const cross = side === 1 ? crossUp(er.main, er.signal, i) && er.main[i] < -lvl : crossDown(er.main, er.signal, i) && er.main[i] > lvl;
        if (!cross) continue;
        const prior = tr.filter((t) => t.confirm <= i && i - t.idx <= 60);
        if (prior.length < 2) continue;
        const [t1, t2] = prior.slice(-2);
        const newExtreme = side === 1 ? t2.extreme < t1.extreme : t2.extreme > t1.extreme;
        if (!newExtreme || t2.depth >= t1.depth) continue;
        const ratio = t1.depth / t2.depth;
        const entry = bars[i].c;
        // support: lowest low of the divergence; resistance: highest high before it
        const seg = bars.slice(t1.idx, i + 1);
        const stop = side === 1 ? Math.min(...seg.map((b) => b.l)) : Math.max(...seg.map((b) => b.h));
        const before = bars.slice(Math.max(0, t1.idx - 60), t1.idx + 1);
        const tp2 = side === 1 ? Math.max(...before.map((b) => b.h)) : Math.min(...before.map((b) => b.l));
        const tp1 = entry + (entry - stop);
        const valid = ratio >= lo && ratio <= hi && (side === 1 ? stop < entry : stop > entry);
        out.push({ i, side, ratio, stop, tp1, tp2, valid, res: valid ? evalTrade(bars, i + 1, side, stop, tp1) : { outcome: "open", exitIdx: -1 } });
      }
    }
    out.sort((a, b) => a.i - b.i);
    const i = bars.length - 1;
    const recentAbs = lastIndexWhere(bars.length, (k) => er.absorption[k]);
    const rows = out
      .slice(-(p.signals ?? 8))
      .map((r) => `| ${timeStr(bars[r.i].t, s.barMs)} | ${sideName(r.side)} | ${fmt(r.ratio, 1)} 倍${r.valid ? "" : "（不在区间，不算）"} | ${fmt(bars[r.i].c)} | ${fmt(r.stop)} | ${fmt(r.tp1)} | ${fmt(r.tp2)} | ${r.valid ? outcomeName(r.res) : "—"} |`);
    return (
      header("努力与结果（近似实现）", s) +
      `主线 ${fmt(er.main[i], 1)} / 信号线 ${fmt(er.signal[i], 1)}（阈值 ±${lvl}，未经校准）；最近一次'放量不涨跌'（量 ≥ 2 倍均量、实体 < 0.3 ATR）在 ${recentAbs >= 0 ? `${i - recentAbs} 根前，价格 ${fmt(bars[recentAbs].c)}` : "加载范围外"}\n` +
      `公式：主线 = EMA9(200 × 涨跌/ATR ÷ 相对成交量)，信号线 = EMA5(主线)。\n` +
      `有效信号（到 1:1）：${tradeStats(out.filter((r) => r.valid).map((r) => r.res))}\n\n` +
      table(s, [["收", col(bars, "c")], ["量", col(bars, "v")], ["主线", er.main], ["信号线", er.signal]], tail, 2) +
      "\n\n" +
      (rows.length ? `| 时间 | 方向 | 波谷比 | 进场 | 止损(支撑) | 1:1 | 阻力目标 | 结果 |\n|---|---|---|---|---|---|---|---|\n${rows.join("\n")}` : "加载区间内没有背离+阈值外交叉的组合。")
    );
  },
});

// ---- 10. 30 合 1 综合体 ----------------------------------------------------

const LEADING = ["halftrend", "supertrend", "macd_cross", "rsi_50", "stoch_cross", "ema_cross", "psar", "donchian_breakout", "bollinger_breakout"] as const;
const CONFIRMS = ["ema169", "ema200", "sma200", "rsi", "macd", "adx", "supertrend", "halftrend", "vwap", "ichimoku", "obv", "roc", "stoch_rsi", "psar", "chop"] as const;
type Leading = (typeof LEADING)[number];
type Confirm = (typeof CONFIRMS)[number];
/** Confirmations computed from close only — they tend to agree with each other. */
const CLOSE_ONLY_MOMENTUM: Confirm[] = ["rsi", "macd", "roc", "stoch_rsi"];

function leadingEvents(bars: Bar[], kind: Leading): number[] {
  const c = col(bars, "c");
  const n = bars.length;
  const ev = new Array<number>(n).fill(0);
  const flip = (t: number[]) => t.forEach((x, i) => i > 0 && ok(x) && ok(t[i - 1]) && x !== t[i - 1] && (ev[i] = x));
  const cross = (a: number[], b: number[]) => {
    for (let i = 1; i < n; i++) ev[i] = crossUp(a, b, i) ? 1 : crossDown(a, b, i) ? -1 : 0;
  };
  switch (kind) {
    case "halftrend":
      flip(halftrend(bars).trend);
      break;
    case "supertrend":
      flip(supertrend(bars, 10, 3).trend);
      break;
    case "psar":
      flip(psar(bars).dir);
      break;
    case "macd_cross": {
      const m = macd(c);
      cross(m.line, m.signal);
      break;
    }
    case "rsi_50":
      cross(rsi(c), new Array<number>(n).fill(50));
      break;
    case "stoch_cross": {
      const st = stochastic(bars);
      cross(st.k, st.d);
      break;
    }
    case "ema_cross":
      cross(ema(c, 9), ema(c, 21));
      break;
    case "donchian_breakout": {
      const d = donchian(bars, 20);
      for (let i = 1; i < n; i++) ev[i] = c[i] > d.upper[i - 1] ? 1 : c[i] < d.lower[i - 1] ? -1 : 0;
      break;
    }
    case "bollinger_breakout": {
      const bb = bollinger(c);
      for (let i = 1; i < n; i++) ev[i] = c[i] > bb.upper[i] && c[i - 1] <= bb.upper[i - 1] ? 1 : c[i] < bb.lower[i] && c[i - 1] >= bb.lower[i - 1] ? -1 : 0;
      break;
    }
  }
  return ev;
}

/** Direction each confirmation currently agrees with: +1 long, −1 short, 0 neither; "chop" returns 1 when NOT choppy (non-directional). */
function confirmStates(bars: Bar[], kind: Confirm, barMs: number): number[] {
  const c = col(bars, "c");
  const dir = (a: number[]) => a.map((x) => (!ok(x) ? 0 : x > 0 ? 1 : x < 0 ? -1 : 0));
  switch (kind) {
    case "ema169":
      return dir(ema(c, 169).map((m, i) => c[i] - m));
    case "ema200":
      return dir(ema(c, 200).map((m, i) => c[i] - m));
    case "sma200":
      return dir(sma(c, 200).map((m, i) => c[i] - m));
    case "rsi":
      return dir(rsi(c).map((x) => x - 50));
    case "macd":
      return dir(macd(c).hist);
    case "adx": {
      const d = adx(bars, 14, "rma");
      return d.adx.map((x, i) => (!ok(x) || x < 20 ? 0 : d.plusDI[i] > d.minusDI[i] ? 1 : -1));
    }
    case "supertrend":
      return dir(supertrend(bars, 10, 3).trend);
    case "halftrend":
      return dir(halftrend(bars).trend);
    case "vwap":
      return dir(vwap(bars, barMs).map((v, i) => c[i] - v));
    case "ichimoku": {
      const ic = ichimoku(bars);
      return c.map((x, i) => (x > Math.max(ic.spanA[i], ic.spanB[i]) ? 1 : x < Math.min(ic.spanA[i], ic.spanB[i]) ? -1 : 0));
    }
    case "obv": {
      const o = obv(bars);
      const m = ema(o, 20);
      return dir(o.map((x, i) => x - m[i]));
    }
    case "roc":
      return dir(roc(c, 12));
    case "stoch_rsi": {
      const st = stochRsi(c);
      return dir(st.k.map((k, i) => k - st.d[i]));
    }
    case "psar":
      return dir(psar(bars).dir);
    case "chop":
      return choppiness(bars, 14).map((x) => (ok(x) && x < 61.8 ? 1 : 0));
  }
}

tool({
  name: "ta_confluence",
  label: "TA: 30 合 1 综合体",
  description:
    "30 合 1 综合体（近似实现）：选一个领先指标出信号，再勾几个确认指标；领先信号出现后 window 根（默认 3）之内确认指标全部同向，才标做多/做空，等不齐就作废。" +
    "例：Vegas 趋势可用 halftrend 领先 + ema169 和一个动量指标确认。会检测确认指标之间的同向率，提示'算法差不多、等于数了两遍'的组合（如 MACD 与 RSI）。只管进场，止损请用 ta_atr_stop。" +
    `领先可选：${LEADING.join(", ")}；确认可选：${CONFIRMS.join(", ")}（chop=非震荡过滤）。` +
    DATA_HELP,
  params: {
    leading: Type.Optional(strEnum(LEADING, "领先指标，默认 halftrend")),
    confirm: Type.Optional(Type.Array(strEnum(CONFIRMS, "确认指标"), { description: "确认指标列表，默认 [ema169, adx]" })),
    window: num("确认窗口（根），默认 3"),
    side: sideParam,
    signals: signalsParam,
  },
  bars: 1500,
  interval: "4h",
  run(s, p) {
    const bars = s.bars;
    const lead: Leading = p.leading ?? "halftrend";
    const confirms: Confirm[] = p.confirm?.length ? p.confirm : ["ema169", "adx"];
    const win = p.window ?? 3;
    const sides = sidesOf(p.side);
    requireBars(s, 250, "30 合 1 综合体");
    const ev = leadingEvents(bars, lead);
    const states = confirms.map((k) => confirmStates(bars, k, s.barMs));
    const agrees = (i: number, side: number) => confirms.every((k, q) => (k === "chop" ? states[q][i] === 1 : states[q][i] === side));
    const a = atr(bars, 14);
    const sig: { lead: number; at: number; side: 1 | -1; stop: AtrStop; res: TradeResult }[] = [];
    let expired = 0;
    let pending: { lead: number; side: number } | null = null;
    for (let i = 0; i < bars.length; i++) {
      const side = ev[i] as 1 | -1 | 0;
      if (!side || !sides.includes(side)) continue;
      let at = -1;
      for (let j = i; j < Math.min(bars.length, i + win); j++)
        if (agrees(j, side)) {
          at = j;
          break;
        }
      if (at >= 0) {
        const st = atrTierStop(bars[at], a[at], side);
        const target = bars[at].c + (bars[at].c - st.stop);
        sig.push({ lead: i, at, side, stop: st, res: evalTrade(bars, at + 1, side, st.stop, target) });
      } else if (i + win > bars.length) pending = { lead: i, side };
      else expired++;
    }
    // correlation warning: how often do pairs of directional confirmations agree?
    const warn: string[] = [];
    const momentum = confirms.filter((k) => CLOSE_ONLY_MOMENTUM.includes(k));
    if (momentum.length >= 2) warn.push(`${momentum.join(" 和 ")} 都只用收盘价计算，叠在一起等于数了两遍`);
    for (let x = 0; x < confirms.length; x++)
      for (let y = x + 1; y < confirms.length; y++) {
        if (confirms[x] === "chop" || confirms[y] === "chop") continue;
        let same = 0;
        let tot = 0;
        for (let i = 0; i < bars.length; i++) {
          if (!states[x][i] || !states[y][i]) continue;
          tot++;
          if (states[x][i] === states[y][i]) same++;
        }
        if (tot > 50 && same / tot > 0.75) warn.push(`${confirms[x]} 与 ${confirms[y]} 同向率 ${((100 * same) / tot).toFixed(0)}%，信息重复`);
      }
    const i = bars.length - 1;
    const now = confirms.map((k, q) => `${k}=${k === "chop" ? (states[q][i] === 1 ? "非震荡" : "震荡") : states[q][i] === 1 ? "多" : states[q][i] === -1 ? "空" : "中性"}`).join("，");
    const rows = sig.slice(-(p.signals ?? 8)).map((r) => `| ${timeStr(bars[r.lead].t, s.barMs)} | ${timeStr(bars[r.at].t, s.barMs)} | ${sideName(r.side)} | ${fmt(bars[r.at].c)} | ${fmt(r.stop.stop)}（${r.stop.mult}ATR） | ${outcomeName(r.res)} |`);
    return (
      header(`30 合 1 综合体：${lead} + [${confirms.join(", ")}]（近似实现）`, s) +
      `当前确认状态：${now}\n` +
      (pending ? `⏳ 领先信号（${sideName(pending.side as 1 | -1)}）出现在 ${timeStr(bars[pending.lead].t, s.barMs)}，还在 ${win} 根确认窗口内\n` : "") +
      `历史：成立 ${sig.length} 次，作废 ${expired} 次；成立信号按 ATR 分档止损到 1:1：${tradeStats(sig.map((r) => r.res))}\n` +
      (warn.length ? `⚠️ ${warn.join("；")}\n` : "") +
      "\n" +
      (rows.length ? `| 领先信号 | 确认成立 | 方向 | 进场 | 止损 | 结果 |\n|---|---|---|---|---|---|\n${rows.join("\n")}` : "加载区间内没有成立的信号。")
    );
  },
});

// ============================================================================
// Registration
// ============================================================================

export default function taExtension(pi: ExtensionAPI) {
  for (const spec of tools) {
    pi.registerTool({
      name: spec.name,
      label: spec.label,
      description: spec.description,
      parameters: Type.Object({ ...DATA_PARAMS, ...(spec.params ?? {}) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      ...(spec.name === "ta_ohlcv"
        ? {
            promptGuidelines: [
              "ta_* tools fetch candles themselves: pass symbol (e.g. BTCUSDT, NVDA) and interval (e.g. 4h, 1d), or a local file. Do not download data with bash first.",
              "ta_* tool outputs only use closed bars; quote their numbers instead of estimating indicator values yourself.",
            ],
          }
        : {}),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const text = await runTool(spec.name, params as Record<string, any>, ctx.cwd, signal);
        return { content: [{ type: "text", text }], details: {} };
      },
    });
  }
}
