import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { backtest, toolPlan, warmup, type Strategy } from "../bt";
import { dataKey, parseCsv } from "../market-data";
import type { Submission } from "./contracts";

export interface DailyPlan {
  symbol: string;
  interval: "1d";
  side: "long" | "short";
  strategy: Strategy;
  bars: number;
  stop_atr: number;
  target_r: number;
  cost_pct: number;
  max_hold: number;
  fast?: number;
  slow?: number;
  atr_len?: number;
  factor?: number;
  min_shallower?: number;
  lookback?: number;
}

export function dailyPlan(raw: unknown, symbol: string, direction: Submission["direction"]): DailyPlan {
  const p = raw as DailyPlan;
  if (!p || p.interval !== "1d" || p.symbol !== symbol || !["long", "short"].includes(p.side) || (direction && p.side !== direction))
    throw new Error("回测须使用同一标的、方向及日线周期");
  if (dataKey(symbol).source !== "yahoo" || !Number.isSafeInteger(p.max_hold) || p.max_hold < 1)
    throw new Error("ATW 回测仅支持股票日线，max_hold 须为正整数并与草案持有期一致");
  const { rules, plan } = toolPlan(p);
  if (!isDeepStrictEqual(plan, raw) || p.bars < warmup(rules) + 50)
    throw new Error("回测须显式填写完整 BT_PLAN，样本需覆盖预热及至少 50 根测试日线");
  return p;
}

export const draftInstruction = [
  "如研究依据明确给出可复现的日线技术规则，额外提供 backtest 对象，仅验证技术组件。不得替换或补造原信号、费用或退出规则。",
  "固定收盘确认、次日开盘入场、信号极值外 k 倍 ATR(14) 止损、R 倍止盈。缺字段、主观条件或不支持时省略 backtest。",
  "必填 symbol、interval=1d、side、bars（最多5000）、stop_atr、target_r、cost_pct（每边百分数）、max_hold（与 holdingDays 一致）、strategy。",
  "仅加对应专属参数：ema_cross 用 fast/slow，breakout 用 lookback，supertrend 用 atr_len/factor，macd_divergence 用 min_shallower。",
].join("\n");

export function testComponent(root: string, input: Submission, plan: DailyPlan) {
  const { day, close } = input.snapshot;
  const { rules } = toolPlan(dailyPlan(plan, input.symbol, input.direction));
  const key = dataKey(input.symbol);
  const file = join(root, "data", key.key + ".csv");
  if (!existsSync(file)) throw new Error("回测需要本地股票日线 data/" + key.key + ".csv");
  const lines = readFileSync(file, "utf8").trim().split(/\r?\n/);
  const history = lines
    .slice(1)
    .filter((line) => line.slice(0, 10) <= day)
    .slice(-plan.bars);
  const rows = parseCsv([lines[0], ...history].join("\n"));
  if (rows.length !== plan.bars || rows.at(-1)?.date !== day || rows.at(-1)?.c !== close)
    throw new Error("回测日线不足或末日收盘与快照不一致，请核对本地行情");
  const bars = rows.map(({ date, o, h, l, c, v }, i) => {
    const t = Date.parse(date + "T00:00:00Z");
    if (
      !Number.isFinite(t) ||
      new Date(t).toISOString().slice(0, 10) !== date ||
      (i && date <= rows[i - 1].date) ||
      l <= 0 ||
      l > Math.min(o, c) ||
      h < Math.max(o, c) ||
      !Number.isFinite(v) ||
      v < 0
    )
      throw new Error("回测日线必须按交易日升序且 OHLCV 有效");
    return { t, o, h, l, c, v };
  });
  const b = backtest(bars, rules);
  const t = b.timing;
  return {
    scope: "signal" as const,
    plan,
    start: rows[0].date,
    end: day,
    sha256: createHash("sha256").update(JSON.stringify(bars)).digest("hex"),
    verdict: b.verdict.verdict,
    trades: b.all.n,
    recentTrades: b.recent.n,
    avgR: b.all.n ? b.all.avgR : null,
    doubleCostAvgR: b.all.n ? b.doubleCost.avgR : null,
    totalR: b.equity.totalR,
    drawdownR: b.equity.maxDrawdownR,
    maxNotionalPct: b.equity.maxNotionalPct,
    timing: t
      ? {
          medianR: t.medianR,
          differenceR: t.differenceR,
          betterCount: t.betterCount,
          count: t.controls.length,
          heldBars: b.equity.heldBars,
          medianHeldBars: t.medianHeldBars,
        }
      : null,
  };
}
export type ComponentResult = ReturnType<typeof testComponent>;
