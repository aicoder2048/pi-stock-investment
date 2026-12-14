/**
 * bt.ts — pi extension: a deliberately small backtester for the strategy validator.
 *
 * One tool, `bt_backtest`. It answers one question: "has this signal had an edge on this
 * symbol in the past?" Everything is fixed and printed, so a person can follow every trade:
 *
 *   signal   one of 4 rules from a fixed menu (the same indicators as ta.ts)
 *   entry    next bar's open after the signal bar closes (only closed bars are used)
 *   stop     signal bar's low − k × ATR(14)   (short: high + k × ATR)
 *   target   entry + R × (entry − stop)
 *   exits    a gap through the stop or target fills at the open; a bar touching both
 *            counts as a stop (conservative); optional time stop at the close
 *   costs    cost_pct per side, taken off every trade
 *   sizing   every trade risks 1% of the account, no compounding → 1R = 1% of the account
 *   one position at a time
 *
 * No parameter search. A tiny fixed grid (stop × target, each ×0.75 / ×1 / ×1.25) is shown
 * in full to see whether the result depends on the exact numbers.
 *
 * Load with: pi -e ./extensions/bt.ts
 */
import { markEquity } from "./bt-equity";
import { createHash } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { atr, type Bar, ema, findDivergences, fmt, histTroughs, loadSeries, macd, supertrend } from "./ta";

// ============================================================================
// Rules
// ============================================================================

export const STRATEGIES = {
  ema_cross: "均线交叉：快线 EMA 上穿慢线 EMA（空单为下穿）",
  supertrend: "超级趋势翻转：超级趋势由空翻多（空单为由多翻空）",
  macd_divergence: "半神 MACD 背离：零轴下柱子双/三背离并连续缩短两根确认（空单为零轴上）",
  breakout: "突破：收盘价突破过去 N 根的最高价（空单为跌破最低价）",
} as const;
export type Strategy = keyof typeof STRATEGIES;

export interface Rules {
  strategy: Strategy;
  side: 1 | -1;
  /** ema_cross */
  fast: number;
  slow: number;
  /** supertrend */
  atrLen: number;
  factor: number;
  /** macd_divergence */
  minShallower: number;
  /** breakout */
  lookback: number;
  /** stop = signal bar low − stopAtr × ATR(14) */
  stopAtr: number;
  /** target = targetR × risk */
  targetR: number;
  /** exit at the close after this many bars; 0 = no time stop */
  maxHold: number;
  /** cost per side, in percent */
  costPct: number;
}

export function defaultRules(strategy: Strategy, side: 1 | -1, crypto: boolean): Rules {
  return {
    strategy,
    side,
    fast: 20,
    slow: 50,
    atrLen: 10,
    factor: 3,
    minShallower: 0.2,
    lookback: 20,
    stopAtr: 1,
    // Same exit as ta_banshen_macd, so the two tools' win rates can be compared.
    targetR: strategy === "macd_divergence" ? 1.1 : 2,
    maxHold: 0,
    costPct: crypto ? 0.1 : 0.05,
  };
}

export const signalOptions: Record<Strategy, string[]> = {
  ema_cross: ["fast", "slow"],
  supertrend: ["atrLen", "factor"],
  breakout: ["lookback"],
  macd_divergence: ["minShallower"],
};

export const commonOptions = ["stopAtr", "targetR", "maxHold", "costPct"];

export function resolveRules(strategy: string, side: string, crypto: boolean, options: Record<string, number | undefined>): Rules {
  if (typeof strategy !== "string" || !Object.hasOwn(STRATEGIES, strategy)) throw new Error("未知策略：" + strategy);
  if (side !== "long" && side !== "short") throw new Error("--side 只能是 long 或 short");
  const rules = defaultRules(strategy as Strategy, side === "long" ? 1 : -1, crypto);
  const allowed = [...signalOptions[rules.strategy], ...commonOptions];
  for (const [key, value] of Object.entries(options)) {
    if (value === undefined) continue;
    const flag = "--" + key.replace(/[A-Z]/g, c => "-" + c.toLowerCase());
    if (!allowed.includes(key)) throw new Error(strategy + " 不支持 " + flag);
    const valid = key === "maxHold" ? Number.isSafeInteger(value) && value >= 0
      : ["fast", "slow", "lookback", "atrLen"].includes(key) ? Number.isSafeInteger(value) && value >= 2
      : key === "minShallower" ? value >= 0 && value < 1
      : key === "costPct" ? value >= 0 && value < 100
      : value > 0;
    if (!Number.isFinite(value) || !valid) throw new Error(flag + " 的值无效");
    Object.assign(rules, { [key]: value });
  }
  if (rules.fast >= rules.slow) throw new Error("--fast 必须小于 --slow");
  return rules;
}

/** The rules in plain Chinese, as printed at the top of the report. */
export function describeRules(r: Rules): string {
  const long = r.side === 1;
  const sig: Record<Strategy, string> = {
    ema_cross: `EMA${r.fast} ${long ? "上穿" : "下穿"} EMA${r.slow}`,
    supertrend: `超级趋势（ATR ${r.atrLen}，倍数 ${r.factor}）${long ? "由空翻多" : "由多翻空"}`,
    macd_divergence: `MACD(12,26,9) 柱子在零轴${long ? "下" : "上"}方出现双/三背离（后一个波谷至少浅 ${Math.round(r.minShallower * 100)}%，价格创新${long ? "低" : "高"}），柱子连续缩短两根确认`,
    breakout: `收盘价${long ? "高于过去 " + r.lookback + " 根的最高价" : "低于过去 " + r.lookback + " 根的最低价"}`,
  };
  return [
    `- 方向：只做${long ? "多" : "空"}`,
    `- 信号：${sig[r.strategy]}（信号K线收盘后才算数）`,
    `- 进场：信号出现后下一根K线开盘价`,
    `- 止损：信号K线${long ? "最低价 − " : "最高价 + "}${r.stopAtr} × ATR(14)`,
    `- 止盈：${r.targetR}R（R = 进场价到止损的距离）`,
    `- 时间止损：${r.maxHold > 0 ? `持有 ${r.maxHold} 根K线仍未出场，按收盘价离场` : "无"}`,
    `- 成交：跳空越过止损/止盈按开盘价成交；同一根K线同时碰到止损和止盈，按止损算`,
    `- 费用：买卖各 ${r.costPct}%`,
    `- 仓位：每笔计划风险为初始账户 1%（不复利），所以 1R = 初始账户 1%；同一时间只持有一笔`,
  ].join("\n");
}

// ============================================================================
// Signals (each uses only bars up to and including the signal bar)
// ============================================================================

/** Bars needed before a signal can be trusted. */
export function warmup(r: Rules): number {
  const ind = { ema_cross: r.slow * 2, supertrend: r.atrLen * 2, macd_divergence: 60, breakout: r.lookback }[r.strategy];
  return Math.max(ind, 28);
}

/** Indices of signal bars (the bar whose close produces the signal). */
export function signalBars(bars: Bar[], r: Rules): number[] {
  const out: number[] = [];
  const c = bars.map((b) => b.c);
  const from = warmup(r);
  if (r.strategy === "ema_cross") {
    const f = ema(c, r.fast);
    const s = ema(c, r.slow);
    for (let i = Math.max(1, from); i < bars.length; i++) {
      const now = r.side * (f[i] - s[i]);
      const before = r.side * (f[i - 1] - s[i - 1]);
      if (now > 0 && before <= 0) out.push(i);
    }
  } else if (r.strategy === "supertrend") {
    const { trend } = supertrend(bars, r.atrLen, r.factor);
    for (let i = Math.max(1, from); i < bars.length; i++) if (trend[i] === r.side && trend[i - 1] === -r.side) out.push(i);
  } else if (r.strategy === "breakout") {
    for (let i = Math.max(r.lookback, from); i < bars.length; i++) {
      const prior = bars.slice(i - r.lookback, i);
      const level = r.side === 1 ? Math.max(...prior.map((b) => b.h)) : Math.min(...prior.map((b) => b.l));
      if (r.side * (bars[i].c - level) > 0) out.push(i);
    }
  } else {
    const m = macd(c);
    const tr = histTroughs(m.hist, bars.map((b) => b.l), bars.map((b) => b.h), r.side);
    for (const d of findDivergences(tr, r.minShallower)) if (d.confirm >= from) out.push(d.confirm);
  }
  return out;
}

// ============================================================================
// Simulation
// ============================================================================

export type ExitReason = "止损" | "跳空止损" | "止盈" | "跳空止盈" | "时间止损";

export interface Trade {
  signal: number;
  entryIdx: number;
  exitIdx: number;
  entry: number;
  stop: number;
  target: number;
  exit: number;
  reason: ExitReason;
  /** Result in R, after costs. */
  r: number;
}

export interface SimResult {
  trades: Trade[];
  /** A trade still open at the end of the data (not counted in the statistics). */
  open?: { signal: number; entryIdx: number; entry: number; stop: number; target: number };
  /** Signals skipped because the next open was already beyond the stop. */
  skipped: number;
  /** Signals on the last bar: the entry would be the next, not yet existing, bar. */
  pending: boolean;
}

export function simulate(bars: Bar[], signals: number[], r: Rules): SimResult {
  return replay(bars, signals, r, atr(bars, 14));
}

function replay(bars: Bar[], signals: number[], r: Rules, a: number[]): SimResult {
  const s = r.side;
  const cost = r.costPct / 100;
  const trades: Trade[] = [];
  let skipped = 0;
  let free = 0; // first bar index at which a new signal may be taken
  let open: SimResult["open"];
  let pending = false;

  for (const i of signals) {
    if (i < free || !(a[i] > 0)) continue;
    if (i + 1 >= bars.length) {
      pending = true;
      continue;
    }
    const j = i + 1;
    const entry = bars[j].o;
    const stop = s === 1 ? bars[i].l - r.stopAtr * a[i] : bars[i].h + r.stopAtr * a[i];
    const risk = s * (entry - stop);
    if (!(risk > 0)) {
      skipped++;
      continue;
    }
    const target = entry + s * r.targetR * risk;

    let exit = NaN;
    let reason: ExitReason | undefined;
    let k = j;
    for (; k < bars.length; k++) {
      const b = bars[k];
      const lowSide = s === 1 ? b.l : b.h; // the side that hits the stop
      const highSide = s === 1 ? b.h : b.l; // the side that hits the target
      if (k > j && s * (b.o - stop) <= 0) [exit, reason] = [b.o, "跳空止损"];
      else if (k > j && s * (b.o - target) >= 0) [exit, reason] = [b.o, "跳空止盈"];
      else if (s * (lowSide - stop) <= 0) [exit, reason] = [stop, "止损"];
      else if (s * (highSide - target) >= 0) [exit, reason] = [target, "止盈"];
      else if (r.maxHold > 0 && k - j + 1 >= r.maxHold) [exit, reason] = [b.c, "时间止损"];
      if (reason) break;
    }
    if (!reason) {
      open = { signal: i, entryIdx: j, entry, stop, target };
      break;
    }
    const pnl = s * (exit - entry) - cost * (entry + exit);
    trades.push({ signal: i, entryIdx: j, exitIdx: k, entry, stop, target, exit, reason, r: pnl / risk });
    free = k;
  }
  return { trades, open, skipped, pending };
}

// ============================================================================
// Statistics
// ============================================================================

export interface Stats {
  n: number;
  winRate: number;
  avgR: number;
  totalR: number;
  profitFactor: number;
  /** Largest peak-to-trough fall of the cumulative R curve (closed trades), as a positive number. */
  maxDrawdownR: number;
  maxLosingStreak: number;
}

export function stats(trades: Trade[]): Stats {
  const n = trades.length;
  const wins = trades.filter((t) => t.r > 0);
  const gain = wins.reduce((x, t) => x + t.r, 0);
  const loss = -trades.filter((t) => t.r <= 0).reduce((x, t) => x + t.r, 0);
  let cum = 0;
  let peak = 0;
  let dd = 0;
  let streak = 0;
  let worst = 0;
  for (const t of trades) {
    cum += t.r;
    peak = Math.max(peak, cum);
    dd = Math.max(dd, peak - cum);
    streak = t.r <= 0 ? streak + 1 : 0;
    worst = Math.max(worst, streak);
  }
  return {
    n,
    winRate: n ? wins.length / n : NaN,
    avgR: n ? cum / n : NaN,
    totalR: cum,
    profitFactor: loss > 0 ? gain / loss : gain > 0 ? Infinity : NaN,
    maxDrawdownR: dd,
    maxLosingStreak: worst,
  };
}

export const MIN_TRADES = 30;

const MIN_RECENT = 10;
export type Verdict = "样本不足" | "样本均值非正" | "表现不稳" | "样本表现为正";

export function verdict(all: Stats, recent: Stats, gridPositive: number): { verdict: Verdict; reason: string } {
  if (all.n < MIN_TRADES || recent.n < MIN_RECENT)
    return { verdict: "样本不足", reason: `全部平仓 ${all.n} 笔，近期 ${recent.n} 笔。筛查下限分别为 ${MIN_TRADES} 和 ${MIN_RECENT} 笔` };
  if (all.avgR <= 0) return { verdict: "样本均值非正", reason: `本样本扣费后平均每笔 ${fmtR(all.avgR)}` };
  const reason = `扣费后平均每笔 ${fmtR(all.avgR)}，最近 30% 为 ${fmtR(recent.avgR)}，9 组中 ${gridPositive} 组满 ${MIN_TRADES} 笔且均值为正（要求至少 7 组）`;
  return { verdict: recent.avgR > 0 && gridPositive >= 7 ? "样本表现为正" : "表现不稳", reason };
}

export function fmtR(x: number): string {
  return Number.isFinite(x) ? `${x >= 0 ? "+" : ""}${x.toFixed(2)}R` : "—";
}

// ============================================================================
// Full backtest
// ============================================================================

// Rotate raw signals, before filtering for open positions. The last bar cannot place an entry.
function timingControl(bars: Bar[], signals: number[], rules: Rules, start: number, volatility: number[], actualR: number) {
  const width = bars.length - start - 1;
  const eligible = signals.filter(i => i < bars.length - 1);
  if (!eligible.length || eligible.length === width) return null;
  const count = Math.min(width - 1, 199);
  const controls = [];
  for (let k = 1; k <= count; k++) {
    const offset = Math.round(k * width / (count + 1));
    const shifted = eligible.map(i => start + (i - start + offset) % width).sort((a, b) => a - b);
    if (shifted.every((i, j) => i === eligible[j])) continue;
    const sim = replay(bars, shifted, rules, volatility);
    const { totalR, heldBars } = markEquity(bars, sim, rules, start);
    controls.push({ offset, totalR, heldBars, closed: sim.trades.length, open: !!sim.open });
  }
  if (!controls.length) return null;
  const median = (xs: number[]) => {
    xs.sort((a, b) => a - b);
    return (xs[Math.floor((xs.length - 1) / 2)] + xs[Math.floor(xs.length / 2)]) / 2;
  };
  const medianR = median(controls.map(c => c.totalR));
  return {
    controls, medianR, differenceR: actualR - medianR,
    betterCount: controls.filter(c => actualR > c.totalR).length,
    medianHeldBars: median(controls.map(c => c.heldBars)),
    medianClosed: median(controls.map(c => c.closed)),
  };
}

export function timingSummary(b: Backtest) {
  const t = b.timing;
  if (!t) return "没有可区分的进场时点对照，无法评价择时。";
  return `实际期末 ${fmtR(b.equity.totalR)}，移位对照中位数 ${fmtR(t.medianR)}，差额 ${fmtR(t.differenceR)}。实际高于 ${t.betterCount} / ${t.controls.length} 组对照。平仓笔数 ${b.all.n} 对 ${t.medianClosed}，持仓根数 ${b.equity.heldBars} 对 ${t.medianHeldBars}（对照取中位数）。`;
}

export interface Backtest {
  rules: Rules;
  sim: SimResult;
  all: Stats;
  signals: number[];
  equity: ReturnType<typeof markEquity>;
  timing: ReturnType<typeof timingControl>;
  doubleCost: Stats;
  early: Stats;
  recent: Stats;
  /** Index of the first bar of the recent 30%. */
  split: number;
  start: number;
  grid: { stopAtr: number; targetR: number; n: number; avgR: number }[];
  gridPositive: number;
  years: { year: string; n: number; winRate: number; totalR: number }[];
  buyHold: { returnPct: number; maxDrawdownPct: number };
  verdict: { verdict: Verdict; reason: string };
}

export function backtest(bars: Bar[], rules: Rules, start = warmup(rules)): Backtest {
  if (!Number.isSafeInteger(start) || start < warmup(rules) || start >= bars.length)
    throw new Error("起点必须在预热期后且在样本内");
  const sigs = signalBars(bars, rules).filter(i => i >= start);
  const volatility = atr(bars, 14);
  const sim = replay(bars, sigs, rules, volatility);
  const equity = markEquity(bars, sim, rules, start);
  const timing = sim.trades.length || sim.open ? timingControl(bars, sigs, rules, start, volatility, equity.totalR) : null;
  const split = start + Math.floor(0.7 * (bars.length - start));
  const all = stats(sim.trades);
  const early = stats(sim.trades.filter((t) => t.entryIdx < split));
  const recent = stats(sim.trades.filter((t) => t.entryIdx >= split));

  const grid: Backtest["grid"] = [];
  for (const sm of [0.75, 1, 1.25])
    for (const tm of [0.75, 1, 1.25]) {
      const rr = { ...rules, stopAtr: rules.stopAtr * sm, targetR: rules.targetR * tm };
      const st = stats(replay(bars, sigs, rr, volatility).trades);
      grid.push({ stopAtr: rr.stopAtr, targetR: rr.targetR, n: st.n, avgR: st.avgR });
    }
  const gridPositive = grid.filter((g) => g.n >= MIN_TRADES && g.avgR > 0).length;

  const byYear = new Map<string, Trade[]>();
  for (const t of sim.trades) {
    const y = String(new Date(bars[t.entryIdx].t).getUTCFullYear());
    byYear.set(y, [...(byYear.get(y) ?? []), t]);
  }
  const years = [...byYear.entries()].map(([year, ts]) => {
    const st = stats(ts);
    return { year, n: st.n, winRate: st.winRate, totalR: st.totalR };
  });

  let peak = bars[start].o;
  let mdd = 0;
  for (let i = start; i < bars.length; i++) {
    peak = Math.max(peak, bars[i].c);
    mdd = Math.max(mdd, 1 - bars[i].c / peak);
  }
  const buyHold = { returnPct: 100 * (bars[bars.length - 1].c / bars[start].o - 1), maxDrawdownPct: 100 * mdd };

  const doubleCost = stats(sim.trades.map(t => ({
    ...t, r: t.r - rules.costPct / 100 * (t.entry + t.exit) / Math.abs(t.entry - t.stop),
  })));
  return { rules, signals: sigs, sim, equity, timing, all, doubleCost, early, recent, split, start, grid, gridPositive, years, buyHold, verdict: verdict(all, recent, gridPositive) };
}

// ============================================================================
// Report
// ============================================================================

const day = (t: number) => new Date(t).toISOString().slice(0, 10);
const pctStr = (x: number) => (Number.isFinite(x) ? `${(100 * x).toFixed(0)}%` : "—");
const pfStr = (x: number) => (x === Infinity ? "∞" : Number.isFinite(x) ? x.toFixed(2) : "—");

function statsRow(label: string, s: Stats): string {
  return `| ${label} | ${s.n} | ${pctStr(s.winRate)} | ${fmtR(s.avgR)} | ${fmtR(s.totalR)}（${s.totalR >= 0 ? "+" : ""}${s.totalR.toFixed(1)}%） | ${pfStr(s.profitFactor)} | ${s.maxDrawdownR.toFixed(1)}R（−${s.maxDrawdownR.toFixed(1)}%） | ${s.maxLosingStreak} |`;
}

export function formatBacktest(b: Backtest, bars: Bar[], meta: { symbol: string; interval: string; source: string }): string {
  const { rules: r, sim } = b;
  const out: string[] = [];
  out.push(`## 回测：${meta.symbol} ${meta.interval} · ${STRATEGIES[r.strategy].split("：")[0]} · ${r.side === 1 ? "做多" : "做空"}`);
  out.push(`数据：${meta.source}，${bars.length} 根已收盘K线，${day(bars[0].t)} → ${day(bars[bars.length - 1].t)}；前 ${b.start} 根用于指标预热，从 ${day(bars[b.start].t)} 开始接收信号`);
  out.push(`\n**规则（固定，没有做参数优化）**\n${describeRules(r)}`);

  out.push(`\n**结果**（较早 = 前 70% 区间，最近 = 后 30% 区间，从 ${day(bars[b.split].t)} 起；按入场时间归组，跨界交易归较早段。仅作描述，未经独立样本外验证）`);
  out.push("| 区间 | 交易笔数 | 胜率 | 平均每笔 | 累计（≈ 初始账户%） | 盈利因子 | 平仓最大回撤 | 最长连亏 |\n|---|---|---|---|---|---|---|---|");
  out.push(statsRow("全部", b.all));
  out.push(statsRow("较早 70%", b.early));
  out.push(statsRow("最近 30%", b.recent));
  out.push(statsRow("全部，双倍费用", b.doubleCost));
  out.push("\n双倍费用只改变交易成本。回撤按平仓累计 R 计算，不含浮亏。未建模滑点、借券、资金限制或分红。");
  out.push(`\n**逐根收盘估值**（含预计平仓费）\n期末 ${fmtR(b.equity.totalR)}，其中未平仓 ${fmtR(b.equity.openR)}，最大回撤 ${b.equity.maxDrawdownR.toFixed(2)}R。最高入场名义金额占初始资金 ${b.equity.maxNotionalPct.toFixed(1)}%。不含盘中浮亏峰值。`);
  if (b.equity.maxNotionalPct > 100) out.push("⚠ 按固定风险计算的入场金额超过初始资金，需另检验资金可行性。");
  out.push("\n**进场时点对照**\n" + timingSummary(b));
  if (b.timing) out.push("在测试区间内循环平移信号，重算相同的退出规则和费用。持仓时间可能不同。各组共享数据，排名不代表显著性。");
  out.push(`同期买入持有（未扣费）：${b.buyHold.returnPct >= 0 ? "+" : ""}${b.buyHold.returnPct.toFixed(1)}%，最大回撤 −${b.buyHold.maxDrawdownPct.toFixed(1)}%（买入持有一直满仓，策略敞口不同，两者只能粗略对比）`);
  const extra: string[] = [];
  if (sim.skipped) extra.push(`${sim.skipped} 个信号因为下一根开盘已越过止损而跳过`);
  if (sim.open) extra.push(`最后一笔还在持仓中（${day(bars[sim.open.entryIdx].t)} 以 ${fmt(sim.open.entry)} 进场，止损 ${fmt(sim.open.stop)}，止盈 ${fmt(sim.open.target)}），不计入统计`);
  if (sim.pending) extra.push(`最后一根K线（${day(bars[bars.length - 1].t)}）刚出现信号：下一根开盘才会进场`);
  if (extra.length) out.push(extra.map((x) => `- ${x}`).join("\n"));

  out.push(`\n**参数微调**（平均每笔 R；止损和止盈各 ×0.75 / ×1 / ×1.25，全部列出，不挑最好的）`);
  const targets = [...new Set(b.grid.map((g) => g.targetR))];
  const stops = [...new Set(b.grid.map((g) => g.stopAtr))];
  out.push(`| 止损 \\ 止盈 | ${targets.map((t) => `${+t.toFixed(2)}R`).join(" | ")} |\n|---|${targets.map(() => "---").join("|")}|`);
  for (const st of stops) {
    const cells = targets.map((t) => {
      const g = b.grid.find((x) => x.stopAtr === st && x.targetR === t)!;
      return `${fmtR(g.avgR)}（${g.n} 笔）`;
    });
    out.push(`| ${+st.toFixed(2)} ATR | ${cells.join(" | ")} |`);
  }
  out.push(`9 组中 ${b.gridPositive} 组满 ${MIN_TRADES} 笔且均值为正`);

  if (b.years.length) {
    out.push(`\n**按年**`);
    out.push("| 年份 | 笔数 | 胜率 | 累计 |\n|---|---|---|---|");
    for (const y of b.years) out.push(`| ${y.year} | ${y.n} | ${pctStr(y.winRate)} | ${fmtR(y.totalR)} |`);
  }

  const last = sim.trades.slice(-10);
  if (last.length) {
    out.push(`\n**最近 ${last.length} 笔交易**（可以对照K线图核对）`);
    out.push("| 信号K线 | 进场日 | 进场 | 止损 | 止盈 | 出场日 | 出场 | 原因 | 结果 |\n|---|---|---|---|---|---|---|---|---|");
    for (const t of last)
      out.push(`| ${day(bars[t.signal].t)} | ${day(bars[t.entryIdx].t)} | ${fmt(t.entry)} | ${fmt(t.stop)} | ${fmt(t.target)} | ${day(bars[t.exitIdx].t)} | ${fmt(t.exit)} | ${t.reason} | ${fmtR(t.r)} |`);
  } else out.push("\n加载区间内没有完成的交易。");

  out.push(`\n**机械判定：${b.verdict.verdict}** —— ${b.verdict.reason}`);
  out.push("判定只描述这组规则的历史样本。参数网格共享数据，不能证明信号有独立优势或验证整份决议。");
  if (b.timing && b.timing.differenceR <= 0) out.push("实际表现未超过移位中位数，样本未显示择时改善。");
  if (b.all.avgR > 0 && b.doubleCost.avgR <= 0) out.push("双倍费用后均值非正，结果对成本敏感。");
  return out.join("\n");
}

// ============================================================================
// Tool
// ============================================================================

const CRYPTO = /^[A-Z0-9]{2,}(USDT|USDC|FDUSD|BUSD|BTC|ETH|BNB)$/;
const DEFAULT_BARS: Record<string, number> = { "4h": 3000, "1d": 2000, "1w": 600 };

export function toolPlan(p: {
  symbol: string; strategy: string; side?: string; interval?: "4h" | "1d" | "1w"; bars?: number;
  fast?: number; slow?: number; lookback?: number; factor?: number; atr_len?: number;
  min_shallower?: number; stop_atr?: number; target_r?: number; max_hold?: number; cost_pct?: number;
}) {
  const symbol = p.symbol.trim().toUpperCase();
  const interval = p.interval ?? "1d";
  const bars = p.bars ?? DEFAULT_BARS[interval];
  if (!symbol || !Object.hasOwn(DEFAULT_BARS, interval)) throw new Error("品种或周期无效");
  if (!Number.isSafeInteger(bars) || bars < 50 || bars > 5000) throw new Error("bars 必须是 50 到 5000 的整数");
  const side = p.side ?? "long";
  const rules = resolveRules(p.strategy, side, CRYPTO.test(symbol), {
    fast: p.fast, slow: p.slow, lookback: p.lookback, factor: p.factor, atrLen: p.atr_len,
    minShallower: p.min_shallower, stopAtr: p.stop_atr, targetR: p.target_r, maxHold: p.max_hold, costPct: p.cost_pct,
  });
  const keys = [...signalOptions[rules.strategy], ...commonOptions];
  const params = Object.fromEntries(keys.map(k => [k.replace(/[A-Z]/g, c => "_" + c.toLowerCase()), rules[k as keyof Rules]]));
  const plan = { symbol, interval, bars, strategy: rules.strategy, side, ...params };
  return { symbol, interval, bars, rules, plan };
}

export default function btExtension(pi: ExtensionAPI) {
  const menu = (Object.keys(STRATEGIES) as Strategy[]).map((k) => `${k}=${STRATEGIES[k]}`).join("；");
  pi.registerTool({
    name: "bt_backtest",
    label: "回测",
    description:
      "回测一个固定规则的交易信号：信号K线收盘后、下一根开盘进场；止损=信号K线最低价−k×ATR(14)（空单为最高价+k×ATR）；止盈=R 倍数；扣费；每笔风险 1%。" +
      `策略菜单（只能选这 4 个）：${menu}。` +
      "输出全部/较早 70%/最近 30% 的胜率、平均每笔 R、最大回撤、最长连亏、收盘估值回撤、进场时点移位对照，止损×止盈的 9 组微调，按年结果，最近 10 笔交易明细和机械判定。不做参数优化。",
    promptGuidelines: [
      "bt_backtest is the only source of backtest numbers: quote its output, never estimate win rates or R yourself.",
      "Use the parameters of the plan you were given; do not rerun bt_backtest with different parameters to find a better result.",
    ],
    parameters: Type.Object({
      symbol: Type.String({ description: "代码，如 NVDA、BTCUSDT" }),
      strategy: Type.Unsafe<Strategy>({ type: "string", enum: Object.keys(STRATEGIES), description: "策略（见工具说明的菜单）" }),
      side: Type.Optional(Type.Unsafe<"long" | "short">({ type: "string", enum: ["long", "short"], description: "方向，默认 long" })),
      interval: Type.Optional(Type.Unsafe<"4h" | "1d" | "1w">({ type: "string", enum: ["4h", "1d", "1w"], description: "K线周期，默认 1d" })),
      bars: Type.Optional(Type.Number({ description: "加载多少根K线，默认 4h 3000 / 1d 2000 / 1w 600，最多 5000" })),
      stop_atr: Type.Optional(Type.Number({ description: "止损 = 信号K线最低价 − 几个 ATR(14)，默认 1" })),
      target_r: Type.Optional(Type.Number({ description: "止盈是止损距离的几倍，默认 2（macd_divergence 默认 1.1，与 ta_banshen_macd 一致）" })),
      max_hold: Type.Optional(Type.Number({ description: "时间止损：最多持有几根K线，默认不限" })),
      fast: Type.Optional(Type.Number({ description: "ema_cross 快线，默认 20" })),
      slow: Type.Optional(Type.Number({ description: "ema_cross 慢线，默认 50" })),
      atr_len: Type.Optional(Type.Integer({ description: "supertrend ATR 周期，默认 10" })),
      min_shallower: Type.Optional(Type.Number({ description: "macd_divergence 波谷变浅比例，默认 0.2" })),
      factor: Type.Optional(Type.Number({ description: "supertrend ATR 倍数，默认 3（ATR 周期 10）" })),
      lookback: Type.Optional(Type.Number({ description: "breakout 回看根数，默认 20" })),
      cost_pct: Type.Optional(Type.Number({ description: "每边费用 %，默认股票 0.05、加密货币 0.1" })),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async execute(_id, params, signal, _onUpdate, ctx) {
      const { symbol, interval, bars: limit, rules, plan } = toolPlan(params);
      const load = async () => {
        const original = () => loadSeries({ symbol, interval, limit }, ctx.cwd, signal);
        if (interval !== "1d" || params.bars === undefined || CRYPTO.test(symbol) || process.env.ATW_MASSIVE_MARKET !== "on")
          return original();
        const { dailySample, lastSession, supportsUSHistory } = await import("./atw/backtest-data");
        if (!supportsUSHistory(symbol)) return original();
        const timeout = AbortSignal.timeout(20000);
        const data = await dailySample(
          { root: ctx.cwd, symbol, day: lastSession(), count: limit, source: "auto" },
          signal ? AbortSignal.any([signal, timeout]) : timeout,
        );
        return { symbol, interval, bars: data.bars, source: data.provider + " · " + data.note };
      };
      const s = await load();
      if (params.bars !== undefined && s.bars.length !== limit)
        throw new Error(`要求 ${limit} 根K线，实际取得 ${s.bars.length} 根，不能按指定样本验证`);
      if (s.bars.length < warmup(rules) + 50) throw new Error(`${symbol} ${interval} 只有 ${s.bars.length} 根K线，不够回测`);
      const b = backtest(s.bars, rules);
      const sha256 = createHash("sha256").update(JSON.stringify(s.bars)).digest("hex");
      const text = formatBacktest(b, s.bars, { symbol: s.symbol, interval: s.interval, source: `${s.source}（K线 SHA-256 ${sha256}）` });
      return { content: [{ type: "text", text }], details: { plan: { ...plan, bars: s.bars.length }, sha256 } };
    },
  });
}
