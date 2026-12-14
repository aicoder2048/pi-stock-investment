/**
 * rm.ts — pi extension: risk-management tools (prefix `rm_`).
 *
 *   rm_position_risk   one proposed trade: risk to stop, stop vs ATR, historical gap risk,
 *                      gap-adjusted size, liquidity, earnings inside the holding period
 *   rm_portfolio_risk  the whole book (optionally before / after a proposed trade): weights,
 *                      sector concentration, correlations and correlated clusters, open risk
 *                      to stops, volatility, historical VaR / ES, beta, limit checks
 *   rm_stress_test     historical crisis windows replayed on current holdings, plus
 *                      hypothetical shocks scaled by beta
 *
 * Holdings come from the tool arguments (account + positions) or from portfolio.json in the
 * project root (see portfolio.example.json). Prices: daily closes via ta.ts (Binance / Yahoo);
 * sector, currency and earnings dates via fa.ts (Yahoo). Non-USD holdings are converted with
 * Yahoo FX quotes; their FX volatility is not modelled.
 *
 * Load with: pi -e ./extensions/rm.ts
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { type Bar, atr, loadSeries } from "./ta";
import { quoteSummary } from "./fa";

// ============================================================================
// Types
// ============================================================================

export interface Position {
  symbol: string;
  quantity: number; // negative = short
  cost?: number;
  stop?: number;
}

export interface Portfolio {
  equity: number;
  positions: Position[];
  limits: Partial<Limits>;
  source: string;
  portfolioHash?: string;
}

export interface Proposed {
  symbol: string;
  side: "long" | "short";
  quantity: number;
  entry?: number;
  stop?: number;
}

export interface Limits {
  max_trade_risk_pct: number;
  max_position_pct: number;
  max_sector_pct: number;
  max_cluster_pct: number;
  max_open_risk_pct: number;
  max_var99_pct: number;
}

export const DEFAULT_LIMITS: Limits = {
  max_trade_risk_pct: 1,
  max_position_pct: 20,
  max_sector_pct: 40,
  max_cluster_pct: 30,
  max_open_risk_pct: 6,
  max_var99_pct: 4,
};

const LIMIT_LABELS: Record<keyof Limits, string> = {
  max_trade_risk_pct: "单笔风险（到止损）",
  max_position_pct: "单一持仓权重",
  max_sector_pct: "单一行业权重",
  max_cluster_pct: "高相关组合合计权重（ρ ≥ 0.7）",
  max_open_risk_pct: "在途总风险（全部止损触发）",
  max_var99_pct: "1 日 99% VaR",
};

// ============================================================================
// Math (pure, exported for tests)
// ============================================================================

const ok = (x: number) => Number.isFinite(x);
export const mean = (a: number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);

/** Sample standard deviation. */
export function std(a: number[]): number {
  if (a.length < 2) return NaN;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
}

export function cov(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length < 2) return NaN;
  const ma = mean(a);
  const mb = mean(b);
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i] - ma) * (b[i] - mb);
  return s / (a.length - 1);
}

export const corr = (a: number[], b: number[]) => cov(a, b) / (std(a) * std(b));
export const beta = (r: number[], rb: number[]) => cov(r, rb) / cov(rb, rb);

export function simpleReturns(closes: number[]): number[] {
  return closes.slice(1).map((c, i) => c / closes[i] - 1);
}

/** Historical VaR and expected shortfall, as positive loss fractions. */
export function histVaR(returns: number[], level: number): { var: number; es: number } {
  if (!returns.length) return { var: NaN, es: NaN };
  const sorted = [...returns].sort((a, b) => a - b);
  const k = Math.max(0, Math.floor((1 - level) * sorted.length) - 1);
  return { var: -sorted[k], es: -mean(sorted.slice(0, k + 1)) };
}

export function maxDrawdown(closes: number[]): number {
  let peak = -Infinity;
  let mdd = 0;
  for (const c of closes) {
    peak = Math.max(peak, c);
    mdd = Math.min(mdd, c / peak - 1);
  }
  return mdd;
}

/** Overnight gaps: open / previous close − 1. */
export function gaps(bars: Bar[]): number[] {
  return bars.slice(1).map((b, i) => b.o / bars[i].c - 1);
}

export const isCrypto = (s: string) => /^[A-Z0-9]{2,}(USDT|USDC|FDUSD|BUSD)$/.test(s.toUpperCase());
const day = (t: number) => new Date(t).toISOString().slice(0, 10);

/** Align several daily series on the dates they all share. */
export function alignCloses(series: Bar[][]): { dates: string[]; closes: number[][] } {
  const maps = series.map((bars) => new Map(bars.map((b) => [day(b.t), b.c])));
  const dates = [...maps[0].keys()].filter((d) => maps.every((m) => m.has(d))).sort();
  return { dates, closes: maps.map((m) => dates.map((d) => m.get(d)!)) };
}

/** Groups of positions whose pairwise correlation is ≥ threshold (union-find). */
export function correlatedClusters(symbols: string[], c: number[][], threshold = 0.7): string[][] {
  const parent = symbols.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < symbols.length; i++)
    for (let j = i + 1; j < symbols.length; j++) if (c[i][j] >= threshold) parent[find(i)] = find(j);
  const groups = new Map<number, string[]>();
  symbols.forEach((s, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), s]));
  return [...groups.values()].filter((g) => g.length > 1);
}

export interface SizeAdvice {
  riskBudget: number;
  stopDist: number;
  qtyByStop: number;
  worstGapLoss: number;
  qtyByGap: number;
  recommended: number;
}

/**
 * Size so that (a) hitting the stop loses the risk budget and (b) the worst historical
 * adverse gap loses at most `gapTolerance` × the budget.
 */
export function sizeAdvice(equity: number, riskPct: number, entry: number, stop: number, worstAdverseGap: number, gapTolerance: number): SizeAdvice {
  const riskBudget = (equity * riskPct) / 100;
  const stopDist = Math.abs(entry - stop);
  const qtyByStop = riskBudget / stopDist;
  const worstGapLoss = Math.max(stopDist, entry * Math.abs(worstAdverseGap));
  const qtyByGap = (gapTolerance * riskBudget) / worstGapLoss;
  return { riskBudget, stopDist, qtyByStop, worstGapLoss, qtyByGap, recommended: Math.min(qtyByStop, qtyByGap) };
}

// ============================================================================
// Data
// ============================================================================

const ETF_SECTOR = "ETF（宽基/主题）";

export interface Info {
  name: string;
  currency: string;
  sector: string;
  nextEarnings?: string;
  verifiedCurrency?: boolean;
}

async function info(sym: string, signal?: AbortSignal): Promise<Info> {
  if (isCrypto(sym)) return { name: sym, currency: "USD", sector: "加密货币" };
  try {
    const r = await quoteSummary(sym, ["price", "assetProfile", "calendarEvents"], signal);
    const qt = r.price?.quoteType;
    return {
      name: r.price?.shortName ?? sym,
      currency: r.price?.currency ?? "USD",
      verifiedCurrency: !!r.price?.currency,
      sector: r.assetProfile?.sector ?? (qt === "ETF" ? ETF_SECTOR : "未知"),
      nextEarnings: r.calendarEvents?.earnings?.earningsDate?.[0]?.fmt,
    };
  } catch {
    return { name: sym, currency: "USD", sector: "未知（资料获取失败）" };
  }
}

async function daily(sym: string, limit: number, cwd: string, signal?: AbortSignal): Promise<Bar[]> {
  return (await loadSeries({ symbol: sym, interval: "1d", limit }, cwd, signal)).bars;
}

async function fxToUsd(currency: string, cwd: string, signal?: AbortSignal): Promise<number> {
  if (["USD", "USDT", "USDC"].includes(currency)) return 1;
  // London quotes in pence
  if (currency === "GBp" || currency === "GBX") return (await fxToUsd("GBP", cwd, signal)) / 100;
  const bars = await daily(`${currency}USD=X`, 50, cwd, signal);
  return bars[bars.length - 1].c;
}

function num(x: unknown, what: string): number {
  const n = Number(x);
  if (!ok(n)) throw new Error(`${what} 不是有效数字：${String(x)}`);
  return n;
}

export function resolvePortfolio(p: Record<string, any>, cwd: string): Portfolio {
  if (p.positions?.length || p.account !== undefined) {
    if (p.account === undefined) throw new Error("传了 positions 就必须同时传 account（账户总权益）");
    return {
      equity: num(p.account, "account"),
      positions: (p.positions ?? []).map((x: any) => ({ ...x, symbol: String(x.symbol).toUpperCase(), quantity: num(x.quantity, `${x.symbol} 的 quantity`) })),
      limits: {},
      source: "任务书参数",
    };
  }
  const file = resolvePath(cwd, p.portfolio_file ?? "portfolio.json");
  if (!existsSync(file))
    throw new Error(
      `portfolio.json 不存在（文件没有建立，不是读取失败）：用户没有登记持仓，按空仓处理。` +
        `请只传 account（任务书里的账户规模；任务书没给就用 100000）重新调用，把组合当成"只有这笔交易"评估。找过：${file}`,
    );
  const bytes = readFileSync(file);
  const data = JSON.parse(bytes.toString("utf8"));
  if (!Array.isArray(data.positions)) throw new Error(`${file}：需要 positions 数组`);
  return {
    equity: num(data.account_equity, `${file} 的 account_equity`),
    positions: data.positions.map((x: any) => ({
      symbol: String(x.symbol).toUpperCase(),
      quantity: num(x.quantity, `${x.symbol} 的 quantity`),
      cost: x.cost === undefined ? undefined : num(x.cost, `${x.symbol} 的 cost`),
      stop: x.stop === undefined ? undefined : num(x.stop, `${x.symbol} 的 stop`),
    })),
    limits: data.limits ?? {},
    source: file,
    portfolioHash: createHash("sha256").update(bytes).digest("hex"),
  };
}

/** Add a proposed trade to the holdings (merging with an existing position in the same symbol). */
export function withProposed(positions: Position[], prop?: Proposed): Position[] {
  if (!prop) return positions;
  const sym = prop.symbol.toUpperCase();
  const qty = (prop.side === "short" ? -1 : 1) * Math.abs(prop.quantity);
  const existing = positions.find((x) => x.symbol === sym);
  if (!existing) return [...positions, { symbol: sym, quantity: qty, cost: prop.entry, stop: prop.stop }];
  return positions.map((x) => (x.symbol === sym ? { ...x, quantity: x.quantity + qty, stop: prop.stop ?? x.stop } : x));
}

// ============================================================================
// Portfolio analytics
// ============================================================================

export interface Holding extends Position {
  info: Info;
  bars: Bar[];
  price: number;
  fx: number;
  value: number; // USD, signed
  weight: number; // value / equity, signed
  openRisk: number; // USD lost if the stop fills, NaN without a stop
}

export interface Analysis {
  equity: number;
  holdings: Holding[];
  dates: string[];
  rets: number[][];
  portRets: number[];
  periodsPerYear: number;
  spyRets: number[];
  corrM: number[][];
}

async function loadHoldings(equity: number, positions: Position[], lookback: number, cwd: string, signal?: AbortSignal): Promise<Holding[]> {
  const out: Holding[] = [];
  for (const pos of positions) {
    const inf = await info(pos.symbol, signal);
    // crypto trades 365 days a year, so it needs more bars to cover the same calendar span
    const n = Math.max(lookback + 40, 300);
    const bars = await daily(pos.symbol, isCrypto(pos.symbol) ? Math.ceil(n * 1.45) : n, cwd, signal);
    const fx = await fxToUsd(inf.currency, cwd, signal);
    const price = bars[bars.length - 1].c;
    const value = pos.quantity * price * fx;
    out.push({
      ...pos,
      info: inf,
      bars,
      price,
      fx,
      value,
      weight: value / equity,
      openRisk: pos.stop === undefined ? NaN : (price - pos.stop) * pos.quantity * fx,
    });
  }
  return out;
}

async function analyze(equity: number, positions: Position[], lookback: number, cwd: string, signal?: AbortSignal): Promise<Analysis> {
  if (!positions.length) throw new Error("组合里没有持仓");
  const holdings = await loadHoldings(equity, positions, lookback, cwd, signal);
  const spy = await daily("SPY", Math.max(lookback + 40, 300), cwd, signal);
  const { dates, closes } = alignCloses([...holdings.map((h) => h.bars), spy]);
  const used = closes.map((c) => c.slice(-(lookback + 1)));
  const usedDates = dates.slice(-(lookback + 1));
  if (usedDates.length < 30) throw new Error(`共同交易日只有 ${usedDates.length} 天，无法计算相关性和 VaR`);
  const rets = used.map(simpleReturns);
  const spyRets = rets.pop()!;
  const portRets = spyRets.map((_, t) => holdings.reduce((s, h, i) => s + h.weight * rets[i][t], 0));
  const years = (Date.parse(usedDates[usedDates.length - 1]) - Date.parse(usedDates[0])) / (365.25 * 86_400_000);
  const corrM = rets.map((a) => rets.map((b) => corr(a, b)));
  return { equity, holdings, dates: usedDates, rets, portRets, periodsPerYear: rets[0].length / years, spyRets, corrM };
}

interface Metrics {
  gross: number;
  net: number;
  openRisk: number;
  noStop: string[];
  vol: number;
  var95: number;
  es95: number;
  var99: number;
  es99: number;
  beta: number;
  sectors: [string, number][];
  clusters: { members: string[]; weight: number }[];
  topWeight: [string, number];
}

function metrics(a: Analysis): Metrics {
  const h = a.holdings;
  const sectors = new Map<string, number>();
  for (const x of h) sectors.set(x.info.sector, (sectors.get(x.info.sector) ?? 0) + Math.abs(x.weight));
  // broad / thematic ETFs are already diversified: they don't count toward single-position limits
  const v95 = histVaR(a.portRets, 0.95);
  const v99 = histVaR(a.portRets, 0.99);
  const clusters = correlatedClusters(
    h.map((x) => x.symbol),
    a.corrM,
    0.7,
  ).map((members) => ({ members, weight: members.reduce((s, m) => s + Math.abs(h.find((x) => x.symbol === m)!.weight), 0) }));
  const single = h.filter((x) => x.info.sector !== ETF_SECTOR);
  const top = [...(single.length ? single : h)].sort((x, y) => Math.abs(y.weight) - Math.abs(x.weight))[0];
  return {
    gross: h.reduce((s, x) => s + Math.abs(x.weight), 0),
    net: h.reduce((s, x) => s + x.weight, 0),
    openRisk: h.reduce((s, x) => s + (ok(x.openRisk) ? Math.max(0, x.openRisk) : 0), 0) / a.equity,
    noStop: h.filter((x) => x.stop === undefined).map((x) => x.symbol),
    vol: std(a.portRets) * Math.sqrt(a.periodsPerYear),
    var95: v95.var,
    es95: v95.es,
    var99: v99.var,
    es99: v99.es,
    beta: beta(a.portRets, a.spyRets),
    sectors: [...sectors.entries()].sort((x, y) => y[1] - x[1]),
    clusters,
    topWeight: [top.symbol, Math.abs(top.weight)],
  };
}

// ============================================================================
// Formatting
// ============================================================================

const pct = (x: number, d = 1) => (ok(x) ? `${(x * 100).toFixed(d)}%` : "n/a");
const usd = (x: number) => (ok(x) ? `$${Math.round(x).toLocaleString("en-US")}` : "n/a");
const fmt = (x: number, d = 2) => (ok(x) ? x.toFixed(d) : "n/a");
const today = () => new Date().toISOString().slice(0, 10);

function table(headers: string[], rows: string[][]): string {
  return [`| ${headers.join(" | ")} |`, `|${"---|".repeat(headers.length)}`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
}

function limitsFor(pf: Portfolio, p: Record<string, any>): Limits {
  const l = { ...DEFAULT_LIMITS, ...pf.limits };
  for (const k of Object.keys(DEFAULT_LIMITS) as (keyof Limits)[]) if (p[k] !== undefined) l[k] = num(p[k], k);
  return l;
}

// ============================================================================
// Largest approvable quantity
// ============================================================================

type LimitValues = Record<keyof Limits, number>;

/**
 * Values of every limit (in %) when the proposed holding `idx` has quantity `qty`
 * and `q` units of it are the new trade. Other holdings keep their weights.
 */
export function limitValuesAt(a: Analysis, idx: number, qty: number, q: number, tradeRiskPerUnit: number): LimitValues {
  const h = a.holdings;
  const target = h[idx];
  const w = h.map((x, j) => (j === idx ? (qty * x.price * x.fx) / a.equity : x.weight));
  const portRets = a.rets[0].map((_, t) => w.reduce((s, wj, j) => s + wj * a.rets[j][t], 0));
  const sector = target.info.sector === ETF_SECTOR ? 0 : h.reduce((s, x, j) => s + (x.info.sector === target.info.sector ? Math.abs(w[j]) : 0), 0);
  const clusters = correlatedClusters(
    h.map((x) => x.symbol),
    a.corrM,
    0.7,
  ).filter((c) => c.includes(target.symbol));
  const cluster = Math.max(0, ...clusters.map((c) => c.reduce((s, m) => s + Math.abs(w[h.findIndex((x) => x.symbol === m)]), 0)));
  const ownRisk = target.stop === undefined ? 0 : Math.max(0, (target.price - target.stop) * qty * target.fx);
  const otherRisk = h.reduce((s, x, j) => s + (j !== idx && ok(x.openRisk) ? Math.max(0, x.openRisk) : 0), 0);
  return {
    max_trade_risk_pct: ((q * tradeRiskPerUnit) / a.equity) * 100,
    max_position_pct: target.info.sector === ETF_SECTOR ? 0 : Math.abs(w[idx]) * 100,
    max_sector_pct: sector * 100,
    max_cluster_pct: cluster * 100,
    max_open_risk_pct: ((ownRisk + otherRisk) / a.equity) * 100,
    max_var99_pct: histVaR(portRets, 0.99).var * 100,
  };
}

export interface Approval {
  qty: number;
  binding: (keyof Limits)[];
}

/**
 * Largest q in [0, proposedQty] (in steps of `step`) such that, for every limit, the value
 * is within the limit or no worse than without the trade. A limit already breached before
 * the trade does not block it unless the trade makes that breach worse.
 */
export function maxApprovable(a: Analysis, idx: number, baseQty: number, side: 1 | -1, proposedQty: number, l: Limits, tradeRiskPerUnit: number, step: number): Approval {
  const at = (q: number) => limitValuesAt(a, idx, baseQty + side * q, q, tradeRiskPerUnit);
  const v0 = at(0);
  const keys = Object.keys(l) as (keyof Limits)[];
  const failing = (q: number) => {
    const v = at(q);
    return keys.filter((k) => v[k] > l[k] + 1e-9 && v[k] > v0[k] + 1e-9);
  };
  const binding = failing(proposedQty);
  if (!binding.length) return { qty: proposedQty, binding };
  let lo = 0;
  let hi = proposedQty;
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2;
    if (failing(mid).length) hi = mid;
    else lo = mid;
  }
  let qty = Math.floor(lo / step + 1e-9) * step;
  while (qty > 0 && failing(qty).length) qty -= step;
  return { qty: Math.max(0, Number(qty.toFixed(8))), binding };
}

/** Quantity display: whole shares for stocks, 4 decimals for crypto. */
export const qtyFmt = (sym: string, x: number) => (!ok(x) ? "n/a" : isCrypto(sym) ? x.toFixed(4) : String(Math.floor(x + 1e-9)));

type Check = [string, string, string, boolean];

function checkRows(m: Metrics, l: Limits, tradeRiskPct?: number): Check[] {
  const rows: Check[] = [];
  if (tradeRiskPct !== undefined) rows.push([LIMIT_LABELS.max_trade_risk_pct, pct(tradeRiskPct / 100, 2), `≤ ${l.max_trade_risk_pct}%`, tradeRiskPct <= l.max_trade_risk_pct + 1e-9]);
  rows.push([`${LIMIT_LABELS.max_position_pct}（${m.topWeight[0]}）`, pct(m.topWeight[1]), `≤ ${l.max_position_pct}%`, m.topWeight[1] * 100 <= l.max_position_pct + 1e-9]);
  const [sec, sw] = m.sectors.find(([s]) => s !== ETF_SECTOR) ?? ["—", 0];
  rows.push([`${LIMIT_LABELS.max_sector_pct}（${sec}）`, pct(sw), `≤ ${l.max_sector_pct}%`, sw * 100 <= l.max_sector_pct + 1e-9]);
  for (const c of m.clusters)
    rows.push([`${LIMIT_LABELS.max_cluster_pct}（${c.members.join("+")}）`, pct(c.weight), `≤ ${l.max_cluster_pct}%`, c.weight * 100 <= l.max_cluster_pct + 1e-9]);
  rows.push([LIMIT_LABELS.max_open_risk_pct + (m.noStop.length ? "（不含无止损持仓）" : ""), pct(m.openRisk, 2), `≤ ${l.max_open_risk_pct}%`, m.openRisk * 100 <= l.max_open_risk_pct + 1e-9]);
  rows.push([LIMIT_LABELS.max_var99_pct, pct(m.var99, 2), `≤ ${l.max_var99_pct}%`, m.var99 * 100 <= l.max_var99_pct + 1e-9]);
  return rows;
}

const checkTable = (rows: Check[]) => table(["限额", "数值", "上限", "结果"], rows.map(([a, b, c, okay]) => [a, b, c, okay ? "✅ 通过" : "❌ 超限"]));

// ============================================================================
// Tool parameters
// ============================================================================

const POSITION = Type.Object({
  symbol: Type.String({ description: "代码：股票用 Yahoo 格式（NVDA、0700.HK），加密货币用 Binance 交易对（BTCUSDT）" }),
  quantity: Type.Number({ description: "数量（股 / 枚），空头为负数" }),
  cost: Type.Optional(Type.Number({ description: "持仓成本（每股）" })),
  stop: Type.Optional(Type.Number({ description: "止损价" })),
});

const PORTFOLIO_PARAMS = {
  account: Type.Optional(Type.Number({ description: "账户总权益（美元）。不传就读项目根目录的 portfolio.json" })),
  positions: Type.Optional(Type.Array(POSITION, { description: "现有持仓。不传就读 portfolio.json" })),
  portfolio_file: Type.Optional(Type.String({ description: "持仓文件路径，默认 portfolio.json" })),
};

const PROPOSED = Type.Optional(
  Type.Object(
    {
      symbol: Type.String(),
      side: Type.Unsafe<"long" | "short">({ type: "string", enum: ["long", "short"] }),
      quantity: Type.Number({ description: "拟买入 / 卖空的数量（正数）" }),
      entry: Type.Optional(Type.Number()),
      stop: Type.Optional(Type.Number()),
    },
    { description: "拟议交易：传了就同时给出加仓前后的对比" },
  ),
);

const LIMIT_PARAMS: Record<string, TSchema> = Object.fromEntries(
  (Object.keys(DEFAULT_LIMITS) as (keyof Limits)[]).map((k) => [k, Type.Optional(Type.Number({ description: `${LIMIT_LABELS[k]}上限（%），默认 ${DEFAULT_LIMITS[k]}` }))]),
);

interface ToolSpec {
  name: string;
  label: string;
  description: string;
  params: Record<string, TSchema>;
  run(p: Record<string, any>, cwd: string, signal?: AbortSignal, details?: Record<string, unknown>): Promise<string>;
}

const tools: ToolSpec[] = [];

function portfolioReceipt(p: Record<string, any>, pf: Portfolio, holdings: Holding[]) {
  if (!pf.portfolioHash || !(pf.equity > 0) || Object.keys(p).some(k => k !== "proposed")) return;
  const target = holdings.find(h => h.symbol === p.proposed?.symbol.toUpperCase());
  if (!target) return;
  const session = day(target.bars.at(-1)!.t);
  if (holdings.some(h => !h.info.verifiedCurrency || h.info.currency !== "USD" ||
    day(h.bars.at(-1)!.t) !== session || !(h.price > 0))) return;
  const prices = holdings.map(h => [h.symbol, h.price]);
  const pricesHash = createHash("sha256").update(JSON.stringify(prices)).digest("hex");
  return { portfolioHash: pf.portfolioHash, day: session, close: target.price, currency: "USD", pricesHash };
}

// ============================================================================
// rm_position_risk
// ============================================================================

tools.push({
  name: "rm_position_risk",
  label: "RM: 单笔交易风险",
  description:
    "评估一笔拟议交易的风险：止损亏损占账户比例、止损距离是几个 ATR（太近会被正常波动扫掉）、过去 N 年的不利跳空（跳空会穿透止损）、按'到止损亏 risk_pct、最坏跳空亏不超过 gap_tolerance 倍'计算的建议仓位、仓位占日均成交额比例、持有期内是否有财报。",
  params: {
    symbol: Type.String({ description: "代码：股票 NVDA / 0700.HK，加密货币 BTCUSDT" }),
    side: Type.Unsafe<"long" | "short">({ type: "string", enum: ["long", "short"], description: "方向" }),
    stop: Type.Number({ description: "止损价" }),
    entry: Type.Optional(Type.Number({ description: "进场价，默认最新收盘价" })),
    quantity: Type.Optional(Type.Number({ description: "拟议数量；不传就只给建议仓位" })),
    account: Type.Optional(Type.Number({ description: "账户总权益（美元）；不传就读 portfolio.json" })),
    risk_pct: Type.Optional(Type.Number({ description: "到止损的单笔风险占账户百分比，默认 1" })),
    holding_days: Type.Optional(Type.Number({ description: "预计持有天数，用于判断是否跨财报，默认 30" })),
    gap_tolerance: Type.Optional(Type.Number({ description: "最坏历史跳空最多亏几倍风险预算，默认 2" })),
    lookback_years: Type.Optional(Type.Number({ description: "跳空统计回看年数，默认 2" })),
  },
  async run(p, cwd, signal, details) {
    const sym = String(p.symbol).toUpperCase();
    const side: 1 | -1 = p.side === "short" ? -1 : 1;
    const pf = resolvePortfolio(p.account !== undefined ? { account: p.account } : {}, cwd);
    const equity = pf.equity;
    const crypto = isCrypto(sym);
    const years = p.lookback_years ?? 2;
    const bars = await daily(sym, Math.ceil(years * (crypto ? 365 : 252)) + 30, cwd, signal);
    const inf = await info(sym, signal);
    const fx = await fxToUsd(inf.currency, cwd, signal);
    const lastBar = bars[bars.length - 1];
    const entry = p.entry ?? lastBar.c;
    const stop = num(p.stop, "stop");
    if (side === 1 ? stop >= entry : stop <= entry) throw new Error(`止损 ${stop} 在进场价 ${entry} 的错误一侧`);
    const a = atr(bars, 14);
    const atrNow = a[a.length - 1];
    const stopDist = Math.abs(entry - stop);
    const riskPct = p.risk_pct ?? 1;

    // Gaps against the position (stocks only: crypto trades around the clock)
    const g = gaps(bars).map((x) => side * x);
    const adverse = g.map((x, i) => ({ x, i: i + 1 })).sort((u, v) => u.x - v.x);
    const worstGap = crypto ? 0 : Math.min(0, adverse[0]?.x ?? 0);
    const beyondStop = crypto ? 0 : g.filter((x) => -x * entry > stopDist).length;

    const adv = sizeAdvice(equity, riskPct, entry * fx, stop * fx, worstGap, p.gap_tolerance ?? 2);
    if (details && pf.portfolioHash && inf.verifiedCurrency && equity > 0 &&
      p.risk_pct === undefined && p.gap_tolerance === undefined && p.lookback_years === undefined) {
      Object.assign(details, { portfolioHash: pf.portfolioHash, currency: inf.currency, day: day(lastBar.t),
        close: lastBar.c, maxQuantity: Math.floor(adv.recommended) });
    }
    const qty = p.quantity !== undefined ? Math.abs(num(p.quantity, "quantity")) : undefined;
    const notional = (q: number) => q * entry * fx;
    const adv20 = mean(bars.slice(-20).map((b) => b.c * b.v)) * fx;

    const lines: string[] = [];
    lines.push(`## 单笔交易风险：${sym}（${inf.name}）`);
    lines.push(`数据：日线 ${bars.length} 根，最后收盘 ${day(lastBar.t)} · 获取于 ${today()} · 币种 ${inf.currency}${fx !== 1 ? `（按 ${fmt(fx, 4)} 折算美元）` : ""}`);
    lines.push("");
    lines.push(`**交易**：${side === 1 ? "做多" : "做空"}，进场 ${fmt(entry)}，止损 ${fmt(stop)}（距离 ${fmt(stopDist)} = ${pct(stopDist / entry)} = ${fmt(stopDist / atrNow)} 个日线 ATR）`);
    if (stopDist / atrNow < 1) lines.push(`⚠️ 止损不到 1 个日线 ATR（${fmt(atrNow)}），正常波动就可能扫掉。`);
    lines.push("");
    lines.push("**仓位建议**");
    lines.push(
      table(
        ["规则", "每股/枚可能亏损", "对应数量", "名义金额", "占账户"],
        [
          [`到止损亏 ${riskPct}%（${usd(adv.riskBudget)}）`, fmt(adv.stopDist), qtyFmt(sym, adv.qtyByStop), usd(notional(adv.qtyByStop)), pct(notional(adv.qtyByStop) / equity)],
          crypto
            ? ["最坏跳空（加密货币 24 小时交易，不适用）", "—", "—", "—", "—"]
            : [`最坏跳空 ${pct(worstGap)} 亏 ≤ ${p.gap_tolerance ?? 2}× 预算`, fmt(adv.worstGapLoss), qtyFmt(sym, adv.qtyByGap), usd(notional(adv.qtyByGap)), pct(notional(adv.qtyByGap) / equity)],
          ["**建议（取较小者）**", "", `**${qtyFmt(sym, adv.recommended)}**`, usd(notional(adv.recommended)), pct(notional(adv.recommended) / equity)],
        ],
      ),
    );
    if (qty !== undefined) {
      const riskQ = (qty * adv.stopDist) / equity;
      const gapQ = crypto ? NaN : (qty * adv.worstGapLoss) / equity;
      lines.push("");
      lines.push(
        `**拟议数量 ${qtyFmt(sym, qty)}**：名义 ${usd(notional(qty))}（${pct(notional(qty) / equity)}），到止损亏 ${pct(riskQ, 2)}${crypto ? "" : `，最坏跳空亏 ${pct(gapQ, 2)}`} → ${qty <= adv.recommended * 1.0001 ? "✅ 不超过建议仓位" : `❌ 超过建议仓位 ${pct(qty / adv.recommended - 1, 0)}`}`,
      );
    }
    lines.push("");
    if (!crypto) {
      const top = adverse.slice(0, 5).map(({ x, i }) => `${day(bars[i].t)} ${pct(x)}`);
      lines.push(`**跳空风险**（过去 ${years} 年，对${side === 1 ? "多头" : "空头"}不利的方向）：最坏 5 次 ${top.join("、")}；其中 ${beyondStop} 次跳空幅度超过本次止损距离（止损会被直接穿透）。`);
    } else {
      const worstDay = Math.min(...simpleReturns(bars.map((b) => b.c)).map((x) => side * x));
      lines.push(`**跳空风险**：加密货币 24 小时交易，没有收盘跳空；但闪崩时止损会有滑点。过去 ${years} 年最差单日 ${pct(worstDay)}。`);
    }
    const ne = inf.nextEarnings;
    if (ne) {
      const daysTo = (Date.parse(ne) - Date.now()) / 86_400_000;
      const hd = p.holding_days ?? 30;
      lines.push(`**事件**：下次财报 ${ne}（${Math.round(daysTo)} 天后）${daysTo >= 0 && daysTo <= hd ? `⚠️ 在 ${hd} 天持有期内，财报跳空是穿透止损的主要来源` : "，不在持有期内"}`);
    }
    lines.push(`**流动性**：20 日平均成交额 ${usd(adv20)}；建议仓位占 ${pct(notional(adv.recommended) / adv20, 3)}${notional(adv.recommended) / adv20 > 0.01 ? " ⚠️ 超过 1%，进出会有冲击成本" : "，流动性没问题"}`);
    lines.push(`**波动**：日线 ATR ${fmt(atrNow)}（${pct(atrNow / lastBar.c)}），近 1 年最大回撤 ${pct(maxDrawdown(bars.slice(-252).map((b) => b.c)))}`);
    return lines.join("\n");
  },
});

// ============================================================================
// rm_portfolio_risk
// ============================================================================

function portfolioSection(title: string, a: Analysis, m: Metrics): string {
  const rows = a.holdings.map((h, i) => [
    h.symbol,
    h.info.sector,
    fmt(h.quantity, 4).replace(/\.?0+$/, ""),
    fmt(h.price),
    usd(h.value),
    pct(h.weight),
    h.stop === undefined ? "⚠️ 无" : fmt(h.stop),
    ok(h.openRisk) ? `${usd(h.openRisk)}（${pct(h.openRisk / a.equity, 2)}）` : "—",
    pct(std(a.rets[i]) * Math.sqrt(a.periodsPerYear), 0),
    fmt(beta(a.rets[i], a.spyRets)),
  ]);
  return (
    `### ${title}\n` +
    table(["代码", "行业", "数量", "现价", "市值(USD)", "权重", "止损", "到止损风险", "年化波动", "β(SPY)"], rows) +
    `\n\n总敞口 ${pct(m.gross)}，净敞口 ${pct(m.net)}；组合年化波动 ${pct(m.vol)}，β ${fmt(m.beta)}；` +
    `1 日 VaR95 ${pct(m.var95, 2)}（${usd(m.var95 * a.equity)}），ES95 ${pct(m.es95, 2)}；VaR99 ${pct(m.var99, 2)}（${usd(m.var99 * a.equity)}），ES99 ${pct(m.es99, 2)}\n` +
    `行业：${m.sectors.map(([s, w]) => `${s} ${pct(w)}`).join("，")}\n` +
    (m.clusters.length ? `高相关组合（ρ ≥ 0.7）：${m.clusters.map((c) => `${c.members.join("+")} 合计 ${pct(c.weight)}`).join("；")}\n` : "") +
    (m.noStop.length ? `⚠️ 没有止损的持仓：${m.noStop.join("、")}（在途风险没有上限）\n` : "")
  );
}

function corrTable(a: Analysis): string {
  const syms = a.holdings.map((h) => h.symbol);
  if (syms.length < 2) return "";
  return (
    "\n**相关系数（日收益）**\n" +
    table(
      ["", ...syms],
      syms.map((s, i) => [s, ...syms.map((_, j) => (i === j ? "1" : fmt(a.corrM[i][j])))]),
    )
  );
}

tools.push({
  name: "rm_portfolio_risk",
  label: "RM: 组合风险与限额",
  description:
    "组合层面风险：每个持仓的市值、权重、行业、止损和到止损风险、年化波动、β；组合总/净敞口、年化波动、历史 VaR/ES（95%、99%）、行业集中度、相关系数矩阵和高相关组合、在途总风险，并逐项检查风控限额。传 proposed 时给出加入拟议交易前后的对比。",
  params: {
    ...PORTFOLIO_PARAMS,
    proposed: PROPOSED,
    lookback_days: Type.Optional(Type.Number({ description: "相关性 / VaR 回看交易日数，默认 252" })),
    ...LIMIT_PARAMS,
  },
  async run(p, cwd, signal, details) {
    const pf = resolvePortfolio(p, cwd);
    const l = limitsFor(pf, p);
    const lookback = p.lookback_days ?? 252;
    const prop: Proposed | undefined = p.proposed;
    const out: string[] = [
      `## 组合风险：账户 ${usd(pf.equity)}`,
      `持仓来源：${pf.source} · 回看 ${lookback} 个共同交易日 · 获取于 ${today()} · 现价为最近收盘`,
      "",
    ];
    let before: Metrics | undefined;
    if (pf.positions.length) {
      const a0 = await analyze(pf.equity, pf.positions, lookback, cwd, signal);
      before = metrics(a0);
      out.push(portfolioSection(prop ? "当前组合（交易前）" : "当前组合", a0, before));
      if (!prop) out.push(corrTable(a0));
    }
    if (prop) {
      const a1 = await analyze(pf.equity, withProposed(pf.positions, prop), lookback, cwd, signal);
      const after = metrics(a1);
      const h = a1.holdings.find((x) => x.symbol === prop.symbol.toUpperCase())!;
      const entry = prop.entry ?? h.price;
      const tradeRisk = prop.stop === undefined ? NaN : (Math.abs(entry - prop.stop) * Math.abs(prop.quantity) * h.fx) / pf.equity;
      out.push(portfolioSection(`加入拟议交易后：${prop.side === "short" ? "卖空" : "买入"} ${prop.quantity} ${prop.symbol.toUpperCase()}`, a1, after));
      out.push(corrTable(a1));
      if (before) {
        out.push(
          "\n**交易前后变化**\n" +
            table(
              ["指标", "交易前", "交易后"],
              [
                ["总敞口", pct(before.gross), pct(after.gross)],
                ["组合年化波动", pct(before.vol), pct(after.vol)],
                ["1 日 VaR99", pct(before.var99, 2), pct(after.var99, 2)],
                ["β(SPY)", fmt(before.beta), fmt(after.beta)],
                ["在途总风险", pct(before.openRisk, 2), pct(after.openRisk, 2)],
                ["最大行业权重", `${before.sectors[0]?.[0]} ${pct(before.sectors[0]?.[1] ?? 0)}`, `${after.sectors[0]?.[0]} ${pct(after.sectors[0]?.[1] ?? 0)}`],
              ],
            ),
        );
      }
      const rows = checkRows(after, l, ok(tradeRisk) ? tradeRisk * 100 : undefined);
      if (prop.stop === undefined) rows.unshift(["拟议交易止损", "未提供", "必须有", false]);
      out.push(`\n**限额检查（交易后）**\n${checkTable(rows)}`);
      const fails = rows.filter((r) => !r[3]).length;
      out.push(`\n结果：${fails ? `❌ ${fails} 项超限` : "✅ 全部限额通过"}`);
      const sym = prop.symbol.toUpperCase();
      const idx = a1.holdings.findIndex((x) => x.symbol === sym);
      const baseQty = pf.positions.find((x) => x.symbol === sym)?.quantity ?? 0;
      const perUnit = prop.stop === undefined ? 0 : Math.abs(entry - prop.stop) * h.fx;
      const appr = maxApprovable(a1, idx, baseQty, prop.side === "short" ? -1 : 1, Math.abs(prop.quantity), l, perUnit, isCrypto(sym) ? 1e-4 : 1);
      if (details && a1.dates.at(-1) === day(h.bars.at(-1)!.t)) {
        Object.assign(details, portfolioReceipt(p, pf, a1.holdings), { maxQuantity: appr.qty });
      }
      const notional = appr.qty * h.price * h.fx;
      out.push(
        `\n**最大可批准数量（组合限额，工具计算）：${qtyFmt(sym, appr.qty)}**（名义 ${usd(notional)}，占账户 ${pct(notional / pf.equity)}${perUnit ? `，到止损风险 ${usd(appr.qty * perUnit)}` : ""}）` +
          (appr.binding.length ? `；卡住的限额：${appr.binding.map((k) => LIMIT_LABELS[k]).join("、")}` : "；拟议数量全部通过") +
          `\n规则：只在拟议数量 ${qtyFmt(sym, Math.abs(prop.quantity))} 以内搜索（风控只能缩仓）；交易前就已超限、且这笔交易没有让它更糟的项，不卡这笔交易。还要和 rm_position_risk 的建议仓位（跳空约束）取较小者。`,
      );
      if (before) {
        const pre = checkRows(before, l).filter((r) => !r[3]);
        if (pre.length) out.push(`交易前就已超限、需要先处理的项：${pre.map((r) => `${r[0]} ${r[1]}`).join("；")}`);
      }
    } else if (before) {
      const rows = checkRows(before, l);
      out.push(`\n**限额检查**\n${checkTable(rows)}`);
    }
    out.push("\n说明：VaR/ES 为历史模拟法（当前权重 × 过去日收益），不含跳空以外的流动性风险；非美元资产只折算了价格，没有计入汇率波动。");
    return out.join("\n");
  },
});

// ============================================================================
// rm_stress_test
// ============================================================================

export const HISTORICAL_SCENARIOS = [
  { name: "2018 Q4 抛售", start: "2018-09-20", end: "2018-12-24" },
  { name: "2020 新冠崩盘", start: "2020-02-19", end: "2020-03-23" },
  { name: "2022 加息熊市", start: "2022-01-03", end: "2022-10-12" },
];

/** Close on the last bar at or before `date`, NaN when the series starts later. */
export function closeAt(bars: Bar[], date: string): number {
  if (!bars.length || day(bars[0].t) > date) return NaN;
  let c = NaN;
  for (const b of bars) {
    if (day(b.t) > date) break;
    c = b.c;
  }
  return c;
}

tools.push({
  name: "rm_stress_test",
  label: "RM: 压力测试",
  description:
    "压力测试：把当前持仓（可加上拟议交易）放进历史危机区间（2018 Q4 抛售、2020 新冠崩盘、2022 加息熊市）用真实价格重放，标的当时还没上市的用 β × 基准涨跌代理；再加假设冲击：美股 −10% / −20%（按对 SPY 的 β），加密货币 −30%（按对 BTC 的 β）。给出每个情景的组合亏损金额和占账户比例。",
  params: { ...PORTFOLIO_PARAMS, proposed: PROPOSED },
  async run(p, cwd, signal, details) {
    const pf = resolvePortfolio(p, cwd);
    const positions = withProposed(pf.positions, p.proposed);
    if (!positions.length) throw new Error("组合里没有持仓");
    // 2500 daily bars ≈ 10 years: reaches back before the 2018 Q4 scenario and fits the market database
    const holdings = await loadHoldings(pf.equity, positions, 2500, cwd, signal);
    const spy = await daily("SPY", 2500, cwd, signal);
    const btc = await daily("BTCUSDT", 3800, cwd, signal); // Binance history starts 2017-08
    const betaTo = (bars: Bar[], bench: Bar[]) => {
      const { closes } = alignCloses([bars.slice(-300), bench.slice(-300)]);
      return beta(simpleReturns(closes[0]), simpleReturns(closes[1]));
    };
    const scen: { name: string; pnl: number; detail: string[] }[] = [];
    for (const s of HISTORICAL_SCENARIOS) {
      const spyR = closeAt(spy, s.end) / closeAt(spy, s.start) - 1;
      const btcR = closeAt(btc, s.end) / closeAt(btc, s.start) - 1;
      let pnl = 0;
      const detail: string[] = [];
      for (const h of holdings) {
        let r = closeAt(h.bars, s.end) / closeAt(h.bars, s.start) - 1;
        let how = "实际";
        if (!ok(r)) {
          const useBtc = isCrypto(h.symbol) && ok(btcR);
          r = betaTo(h.bars, useBtc ? btc : spy) * (useBtc ? btcR : spyR);
          how = `代理 β×${useBtc ? "BTC" : "SPY"}`;
        }
        pnl += h.value * r;
        detail.push(`${h.symbol} ${pct(r)}（${how}）`);
      }
      scen.push({ name: `${s.name}（${s.start} → ${s.end}，SPY ${pct(spyR)}）`, pnl, detail });
    }
    const shock = (name: string, f: (h: Holding) => number) => {
      let pnl = 0;
      const detail = holdings.map((h) => {
        const r = f(h);
        pnl += h.value * r;
        return `${h.symbol} ${pct(r)}`;
      });
      scen.push({ name, pnl, detail });
    };
    const bSpy = new Map(holdings.map((h) => [h.symbol, betaTo(h.bars, spy)]));
    const bBtc = new Map(holdings.map((h) => [h.symbol, isCrypto(h.symbol) ? betaTo(h.bars, btc) : 0]));
    shock("假设：美股 −10%（按 β）", (h) => -0.1 * (bSpy.get(h.symbol) ?? 1));
    shock("假设：美股 −20%（按 β）", (h) => -0.2 * (bSpy.get(h.symbol) ?? 1));
    shock("假设：加密货币 −30%（按对 BTC 的 β）", (h) => -0.3 * (bBtc.get(h.symbol) ?? 0));
    const worst = scen.filter((s) => ok(s.pnl)).sort((a, b) => a.pnl - b.pnl)[0];
    if (details && scen.every(s => ok(s.pnl))) {
      Object.assign(details, portfolioReceipt(p, pf, holdings), { worstLoss: Math.max(0, -worst.pnl) });
    }
    return (
      `## 压力测试：账户 ${usd(pf.equity)}\n持仓来源：${pf.source}${p.proposed ? `，含拟议交易 ${p.proposed.side === "short" ? "卖空" : "买入"} ${p.proposed.quantity} ${p.proposed.symbol}` : ""} · 获取于 ${today()}\n\n` +
      table(
        ["情景", "组合盈亏", "占账户", "各持仓涨跌"],
        scen.map((s) => [s.name, usd(s.pnl), pct(s.pnl / pf.equity), s.detail.join("；")]),
      ) +
      `\n\n最坏情景：${worst.name}，${usd(worst.pnl)}（${pct(worst.pnl / pf.equity)}）\n` +
      "说明：历史情景用当前持仓数量重放当时的涨跌（不含当时的止损和调仓）；β 用最近约 300 个共同交易日估计；假设冲击只是线性近似，危机中相关性通常会升高。"
    );
  },
});

export function getToolSpecs(): readonly ToolSpec[] {
  return tools;
}

// ============================================================================
// Registration
// ============================================================================

export default function rmExtension(pi: ExtensionAPI) {
  tools.forEach((spec, i) =>
    pi.registerTool({
      name: spec.name,
      label: spec.label,
      description: spec.description,
      parameters: Type.Object(spec.params),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      ...(i === 0
        ? {
            promptGuidelines: [
              "rm_* tools load prices themselves. Holdings come from the account + positions arguments, or from portfolio.json in the project root when those are omitted.",
              "Quote rm_* numbers with their dates; never estimate VaR, correlations or position sizes yourself.",
            ],
          }
        : {}),
      async execute(_id, params, signal, _onUpdate, ctx) {
        const details = {};
        const text = await spec.run(params as Record<string, any>, ctx.cwd, signal, details);
        return { content: [{ type: "text", text }], details };
      },
    }),
  );
}
