import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dataKey, parseCsv } from "../market-data";
import type { Brief } from "./ask";
import { validateMarket } from "./market-validation";
import { dailyMoves, isAnomaly, type Move } from "./signals";
import { plan, type Job } from "./skills";

type Step = Brief["steps"][number];

export const pct = (n: number) => (n > 0 ? "+" : "") + (100 * n).toFixed(2) + "%";
export const missing = (title: string, finding: string, next: string): Step => ({
  title,
  state: "missing",
  finding,
  why: "这项证据还不能支持结论。",
  next,
});

export function reviewWindow(
  root: string,
  symbol: string,
  cutoff: string,
  automatic = false,
): Step & {
  daily?: Move[];
  prices?: { close: number; benchmarkClose: number };
} {
  const title = "近期表现与市场对照";
  const next = `用 just data ${symbol} SPY 更新本地日线，再核对休市与缺价日期。`;
  try {
    const rows = (s: string) =>
      parseCsv(readFileSync(join(root, "data", dataKey(s).key + ".csv"), "utf8"))
        .filter((r) => r.date <= cutoff)
        .slice(-21);
    const spy = rows("SPY");
    const stock = rows(symbol);
    if (spy.length !== 21 || stock.length !== 21 || spy.some((s, i) => s.date !== stock[i].date))
      return missing(title, "最近 21 个收盘日不足或标的与 SPY 日期不一致。", next);
    const end = stock[20];
    if (end.date !== cutoff) return missing(title, `共同数据截至 ${end.date}，尚未确认 ${cutoff} 的收盘数据。`, next);
    const prices = (r: typeof spy) => Object.fromEntries(r.map((x) => [x.date, x.c]));
    const check = validateMarket(root, {
      revision: "local",
      sessions: spy.map((r) => r.date),
      closes: { SPY: prices(spy), [symbol]: prices(stock) },
    });
    if (!check.ok || check.warnings.length) return missing(title, [...check.errors, ...check.warnings][0], next);
    return summarizeWindow(symbol, stock, spy, automatic, "本地");
  } catch {
    return missing(title, "未能读取有效的股票与 SPY 本地日线。", next);
  }
}

type Bars = { date: string; o: number; h: number; l: number; c: number }[];

function summarizeWindow(symbol: string, stock: Bars, spy: Bars, automatic: boolean, source: string) {
  const title = "近期表现与市场对照";
  const end = stock[20];
  const ret = end.c / stock[0].c - 1,
    index = spy[20].c / spy[0].c - 1;
  const daily = dailyMoves(stock, spy);
  const anomalies = automatic ? daily.filter(isAnomaly) : [];
  const timeline = anomalies.map((m) => m.day + " " + pct(m.stock) + "（SPY " + pct(m.spy) + "）").join("，");
  return {
    title,
    state: "done" as const,
    daily,
    prices: { close: end.c, benchmarkClose: spy[20].c },
    moves: anomalies.length ? anomalies : undefined,
    sessions: anomalies.length ? stock.map((row) => row.date) : undefined,
    market: {
      start: stock[0].date,
      end: end.date,
      close: end.c.toFixed(2),
      stock: pct(ret),
      benchmark: pct(index),
      spread: ((ret - index) * 100).toFixed(2),
    },
    finding:
      `${stock[0].date} 至 ${end.date}，${symbol} 收盘 ${end.c.toFixed(2)}。20 个交易日股价变化 ${pct(ret)}，SPY ${pct(index)}。` +
      (timeline ? " 异动日 " + timeline : ""),
    why: `两者相差 ${((ret - index) * 100).toFixed(2)} 个百分点。按${source}未复权收盘价比较，仅说明近期相对表现，不能判断估值。`,
  };
}

export function backupReview(root: string, symbol: string, window: { stock: Bars; spy: Bars }) {
  const conflicts: string[] = [];
  for (const [ticker, bars] of new Map([
    [symbol, window.stock],
    ["SPY", window.spy],
  ])) {
    const path = join(root, "data", dataKey(ticker).key + ".csv");
    if (!existsSync(path)) continue;
    try {
      const byDate = new Map(bars.map((b) => [b.date, b.c]));
      for (const row of parseCsv(readFileSync(path, "utf8"))) {
        const price = byDate.get(row.date);
        if (price !== undefined && row.c.toFixed(2) !== price.toFixed(2)) {
          conflicts.push(ticker + " " + row.date + " 本地收盘 " + row.c + "，Massive " + price + "，价格冲突。");
          break;
        }
      }
    } catch {
      conflicts.push(ticker + " 本地日线不可读，无法核对重叠日期。");
    }
  }
  if (conflicts.length) return { conflicts };
  const { prices, ...step } = summarizeWindow(symbol, window.stock, window.spy, true, "Massive ");
  return { step, conflicts };
}

export function priceReview(root: string, symbol: string, cutoff: string, automatic = false) {
  const { prices, ...step } = reviewWindow(root, symbol, cutoff, automatic);
  return step;
}

export function reviewJobs(root: string, symbol: string, question: string, cutoff: string): Job[] {
  const price = priceReview(root, symbol, cutoff, true);
  return plan({ symbol, question, steps: [price], topics: [], automatic: true, assessment: true });
}
