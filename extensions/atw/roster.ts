import { readFileSync } from "node:fs";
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
    const ret = end.c / stock[0].c - 1,
      index = spy[20].c / spy[0].c - 1;
    const daily = dailyMoves(stock, spy);
    const anomalies = automatic ? daily.filter(isAnomaly) : [];
    const timeline = anomalies.map((m) => m.day + " " + pct(m.stock) + "（SPY " + pct(m.spy) + "）").join("，");
    return {
      title,
      state: "done",
      daily,
      prices: { close: end.c, benchmarkClose: spy[20].c },
      moves: anomalies.length ? anomalies : undefined,
      sessions: anomalies.length ? stock.map((row) => row.date) : undefined,
      market: {
        start: check.start,
        end: check.end,
        close: end.c.toFixed(2),
        stock: pct(ret),
        benchmark: pct(index),
        spread: ((ret - index) * 100).toFixed(2),
      },
      finding:
        `${check.start} 至 ${check.end}，${symbol} 收盘 ${end.c.toFixed(2)}。20 个交易日股价变化 ${pct(ret)}，SPY ${pct(index)}。` +
        (timeline ? " 异动日 " + timeline : ""),
      why: `两者相差 ${((ret - index) * 100).toFixed(2)} 个百分点。按本地未复权收盘价比较，仅说明近期相对表现，不能判断估值。`,
    };
  } catch {
    return missing(title, "未能读取有效的股票与 SPY 本地日线。", next);
  }
}

export function priceReview(root: string, symbol: string, cutoff: string, automatic = false) {
  const { prices, ...step } = reviewWindow(root, symbol, cutoff, automatic);
  return step;
}

export function reviewJobs(root: string, symbol: string, question: string, cutoff: string): Job[] {
  const price = priceReview(root, symbol, cutoff, true);
  return plan({ symbol, question, steps: [price], topics: [], automatic: true, assessment: true });
}
