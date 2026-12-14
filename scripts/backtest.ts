import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { backtest, commonOptions, formatBacktest, resolveRules, signalOptions, warmup, type Rules } from "../extensions/bt";
import { dailySample, lastSession } from "../extensions/atw/backtest-data";
import { prevTradingDay } from "../extensions/market-hours";
import { renderBacktest } from "./backtest-page";
import { parseCsv } from "../extensions/market-data";
import type { Bar } from "../extensions/ta";

const usage = `用法：just --no-dotenv bt 策略 本地K线.json 或 data/代码.csv [选项]
联网日线：just bt 策略 美股代码 --source auto|massive [--bars 252] [--until YYYY-MM-DD]
auto 优先本地，再尝试已启用的 Massive、Yahoo。massive 只用指定通道。--until 当日不计入。--audit 含原始样本供重放。
策略及其默认参数（只能指定所选策略的参数）：
  ema_cross        --fast 20 --slow 50
  breakout         --lookback 20
  supertrend       --atr-len 10 --factor 3
  macd_divergence  --min-shallower 0.2（比例，0.2 表示 20%）
通用选项：
  --side long|short  --stop-atr 1  --target-r 2（macd_divergence 默认 1.1）
  --max-hold 0（不限）  --cost-pct 0.05（每边费用百分比）
  --from YYYY-MM-DD（含） --until YYYY-MM-DD（不含），按 UTC 开盘日，区间前仅预热，空仓开始
  --report 输出 Markdown，--html 输出交互报告，--audit 输出逐笔 JSON。默认输出平仓 JSON 摘要（R）
CSV 按仓库日线格式读取 OHLC，不使用 adj_close。
只读已收盘 K 线 JSON 数组，按 t（UTC 开盘毫秒）严格升序，每项含 t、o、h、l、c、v。
示例（合成数据）：just --no-dotenv bt ema_cross fixtures/ema-cross.json --fast 5 --slow 10 --report`;

const flagNames = [...Object.values(signalOptions).flat(), ...commonOptions]
  .map(key => [key, key.replace(/[A-Z]/g, c => "-" + c.toLowerCase())] as const);
const numericFlags = Object.fromEntries(flagNames.map(([, name]) => [name, { type: "string" } as const]));

function utcDay(date: string) {
  const time = Date.parse(date + "T00:00:00Z");
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date)
    throw new Error("日期必须为有效的 YYYY-MM-DD");
  return time;
}

function readBars(bytes: Buffer, csv: boolean): Bar[] {
  let data: unknown;
  if (csv) {
    data = parseCsv(bytes.toString("utf8")).map(row => ({ ...row, t: utcDay(row.date) }));
  } else try { data = JSON.parse(bytes.toString("utf8")); }
  catch { throw new Error("K 线文件不是有效的 JSON"); }
  if (!Array.isArray(data) || !data.length) throw new Error("K 线文件必须是非空数组");
  const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
  let prev = -Infinity;
  return data.map((row: unknown, i): Bar => {
    if (!row || typeof row !== "object") throw new Error(`第 ${i + 1} 根 K 线不是 OHLCV 对象`);
    const { t, o, h, l, c, v } = row as Record<string, unknown>;
    if (typeof t !== "number" || !Number.isSafeInteger(t) || Math.abs(t) > 8.64e15 || t <= prev) {
      throw new Error(`第 ${i + 1} 根 K 线时间无效：t 必须是严格升序且不重复的 UTC 毫秒整数`);
    }
    if (!positive(o) || !positive(h) || !positive(l) || !positive(c) ||
      h < Math.max(o, c) || l > Math.min(o, c) || typeof v !== "number" || !Number.isFinite(v) || v < 0) {
      throw new Error(`第 ${i + 1} 根 K 线 OHLCV 无效`);
    }
    prev = t;
    return { t, o, h, l, c, v };
  });
}

async function main(argv: string[]) {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: {
    help: { type: "boolean", short: "h" }, report: { type: "boolean" }, side: { type: "string" },
    audit: { type: "boolean" }, html: { type: "boolean" },
    from: { type: "string" }, until: { type: "string" },
    source: {type:"string"}, bars:{type:"string"},
    ...numericFlags,
  } });
  if (values.help) { console.log(usage); return; }
  if ([values.report, values.html, values.audit].filter(Boolean).length > 1) throw new Error("--report、--html、--audit 只能选一项");
  const [strategy, path] = positionals;
  if (positionals.length !== 2 || !path) throw new Error("请指定策略和本地 K 线文件");
  const side = values.side ?? "long";
  const flags: Record<string, unknown> = values;
  const options: Record<string, number> = {};
  for (const [key, name] of flagNames) {
    const raw = flags[name];
    if (raw === undefined) continue;
    if (typeof raw !== "string" || !raw.trim()) throw new Error(`--${name} 的值无效`);
    options[key] = Number(raw);
  }
  const rules = resolveRules(strategy, side, false, options);

  const source = values.source;
  let input: Bar[],
    sha256: string,
    label = path;
  let meta: { provider: string; note: string; start: string; end: string } | undefined;
  const csv = /\.csv$/i.test(path);
  if (values.from !== undefined) utcDay(values.from);
  if (source !== undefined) {
    if (source !== "massive" && source !== "auto") throw Error("指定代码回测时，--source 须为 auto 或 massive");
    const day = values.until === undefined ? lastSession() : prevTradingDay(new Date(utcDay(values.until)).toISOString().slice(0, 10));
    const count = Number(values.bars ?? 252);
    if (!Number.isSafeInteger(count) || count < warmup(rules) + 50 || count > 5000)
      throw Error("样本须覆盖预热及 50 根测试日线，最多 5000 根");
    const data = await dailySample({ root: process.cwd(), symbol: path, day, count, source }, AbortSignal.timeout(20000));
    ({ bars: input, sha256, ...meta } = data);
    label = path + " · " + data.provider + " · " + data.note;
  } else {
    if (values.bars !== undefined) throw Error("--bars 只适用于指定 --source 的代码回测");
    let bytes: Buffer;
    try {
      bytes = readFileSync(path);
    } catch {
      throw new Error(`无法读取本地 K 线文件：${JSON.stringify(path)}`);
    }
    input = readBars(bytes, csv);
    sha256 = createHash("sha256").update(bytes).digest("hex");
  }
  const boundary = (date: string) => {
    const time = utcDay(date);
    const index = input.findIndex(b => b.t >= time);
    return index < 0 ? input.length : index;
  };
  const start = values.from === undefined ? warmup(rules) : boundary(values.from);
  if (start < warmup(rules)) throw new Error("--from 之前的 K 线不足以预热");
  const bars = values.until === undefined ? input : input.slice(0, boundary(values.until));
  const minBars = start + 50;
  if (bars.length < minBars) throw new Error(`只有 ${bars.length} 根 K 线；此参数至少需要 ${minBars} 根`);
  const result = backtest(bars, rules, start);
  const window = values.from === undefined && values.until === undefined ? undefined
    : { from: values.from, until: values.until, bars: bars.length - start };
  const { n, totalR, maxDrawdownR } = result.all;
  if (!Number.isFinite(totalR) || !Number.isFinite(maxDrawdownR)) throw new Error("回测结果非有限值，请检查价格和参数范围");
  if (values.html) {
    console.log(renderBacktest(result, bars, label, sha256));
    return;
  }
  if (values.report) {
    if (window) console.log(`测试窗口（UTC，左闭右开）：${window.from ?? "预热结束"} 至 ${window.until ?? "样本结束"}，空仓开始，共 ${window.bars} 根。`);
    console.log(formatBacktest(result, bars, {
      symbol: meta ? path : resolve(path) === resolve("fixtures/ema-cross.json") ? "合成样本" : "标的未知",
      interval: meta || csv ? "1d" : "周期未知",
      source: `${label}${csv ? "（日线 OHLC，未使用 adj_close）" : ""}（SHA-256 ${sha256}）`,
    }));
    return;
  }
  const keys = [...signalOptions[rules.strategy], ...commonOptions];
  const parameters = Object.fromEntries(keys.map(key => [key, rules[key as keyof Rules]]));
  const audit = values.audit ? {
    version: 1, verdict: result.verdict, all: result.all, recent: result.recent, early: result.early,
    doubleCost: result.doubleCost, grid: result.grid, buyHold: result.buyHold,
    equity: result.equity, timing: result.timing, start: result.start, split: result.split,
    signals: result.signals, times: bars.slice(result.start).map(b => b.t),
    trades: result.sim.trades.map(t => ({
      ...t, signalTime: bars[t.signal].t, entryTime: bars[t.entryIdx].t, exitTime: bars[t.exitIdx].t,
    })),
    open: result.sim.open ?? null, skipped: result.sim.skipped, pending: result.sim.pending,
  } : undefined;
  console.log(JSON.stringify({
    ...audit,
    sample: { path, sha256, barCount: input.length, ...meta, ...(meta&&values.audit?{bars:input}:{}) }, window,
    strategy, parameters: { side, ...parameters },
    metrics: { tradeCount: n, totalR, maxDrawdownR },
  }, null, 2));
}

if (import.meta.main) {
  try { await main(process.argv.slice(2)); }
  catch (error) {
    console.error(`回测失败：${(error as Error).message}\n${usage}`);
    process.exitCode = 1;
  }
}
