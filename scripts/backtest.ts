import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { backtest, defaultRules, warmup } from "../extensions/bt";
import type { Bar } from "../extensions/ta";

const usage = `用法：just --no-dotenv backtest ema_cross 本地K线.json [选项]
  --side long|short  --fast 20  --slow 50  --stop-atr 1  --target-r 2
  --max-hold 0（不限）  --cost-pct 0.05（每边费用百分比）
只读已收盘 K 线 JSON 数组，按 t（UTC 开盘毫秒）严格升序，每项含 t、o、h、l、c、v。
示例：just --no-dotenv backtest ema_cross fixtures/ema-cross.json --fast 5 --slow 10
示例为合成数据。输出 JSON：样本 SHA-256、生效参数、已平仓笔数、扣费后累计收益和最大回撤（单位 R）。
按引擎每笔风险固定为账户 1%、不复利的假设，1R 对应账户 1%。`;

function numberOption(name: string, raw: string | undefined, fallback: number, valid: (n: number) => boolean): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!raw.trim() || !Number.isFinite(n) || !valid(n)) throw new Error(`--${name} 的值无效`);
  return n;
}

function readBars(bytes: Buffer): Bar[] {
  let data: unknown;
  try { data = JSON.parse(bytes.toString("utf8")); }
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

function main(argv: string[]): void {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: {
    help: { type: "boolean", short: "h" }, side: { type: "string" }, fast: { type: "string" }, slow: { type: "string" },
    "stop-atr": { type: "string" }, "target-r": { type: "string" }, "max-hold": { type: "string" }, "cost-pct": { type: "string" },
  } });
  if (values.help) { console.log(usage); return; }
  const [strategy, path] = positionals;
  if (positionals.length !== 2 || strategy !== "ema_cross" || !path) throw new Error("请指定 ema_cross 和本地 K 线文件");
  const side = values.side ?? "long";
  if (side !== "long" && side !== "short") throw new Error("--side 只能是 long 或 short");
  const rules = defaultRules(strategy, side === "long" ? 1 : -1, false);
  const { fast, slow, stopAtr, targetR, maxHold, costPct } = {
    fast: numberOption("fast", values.fast, rules.fast, (n) => Number.isSafeInteger(n) && n > 1),
    slow: numberOption("slow", values.slow, rules.slow, (n) => Number.isSafeInteger(n) && n > 1),
    stopAtr: numberOption("stop-atr", values["stop-atr"], rules.stopAtr, (n) => n > 0),
    targetR: numberOption("target-r", values["target-r"], rules.targetR, (n) => n > 0),
    maxHold: numberOption("max-hold", values["max-hold"], rules.maxHold, (n) => Number.isSafeInteger(n) && n >= 0),
    costPct: numberOption("cost-pct", values["cost-pct"], rules.costPct, (n) => n >= 0),
  };
  if (fast >= slow) throw new Error("--fast 必须小于 --slow");
  const parameters = { fast, slow, stopAtr, targetR, maxHold, costPct };
  Object.assign(rules, parameters);

  let bytes: Buffer;
  try { bytes = readFileSync(path); }
  catch { throw new Error(`无法读取本地 K 线文件：${JSON.stringify(path)}`); }
  const bars = readBars(bytes);
  const minBars = warmup(rules) + 50;
  if (bars.length < minBars) throw new Error(`只有 ${bars.length} 根 K 线；此参数至少需要 ${minBars} 根`);
  const { n, totalR, maxDrawdownR } = backtest(bars, rules).all;
  if (!Number.isFinite(totalR) || !Number.isFinite(maxDrawdownR)) throw new Error("回测结果非有限值，请检查价格和参数范围");
  console.log(JSON.stringify({
    sample: { path, sha256: createHash("sha256").update(bytes).digest("hex"), barCount: bars.length },
    strategy, parameters: { side, ...parameters },
    metrics: { tradeCount: n, totalR, maxDrawdownR },
  }, null, 2));
}

if (import.meta.main) {
  try { main(process.argv.slice(2)); }
  catch (error) {
    console.error(`回测失败：${(error as Error).message}\n${usage}`);
    process.exitCode = 1;
  }
}
