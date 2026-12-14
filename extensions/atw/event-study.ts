import { dailyMoves, isAnomaly, type Move } from "./signals";
import { dailySample, lastSession } from "./backtest-data";
import { massiveEvents, type EventCoverage } from "./massive-market";
import { massiveKey } from "../iv-history";
import { isTradingDay, prevTradingDay } from "../market-hours";

export type Study = {
  move: Move;
  text: string;
  news?: EventCoverage;
};

export function eventDays(moves: Move[], start: string | undefined, question: string) {
  const requested = new Set(question.match(/(?<!\d)20\d\d-\d\d-\d\d(?!\d)/g) ?? []);
  const priority = (m: Move) => Number(isAnomaly(m)) * 2 + Math.abs(m.stock - m.spy);
  const candidates = requested.size ? moves.filter((m) => requested.has(m.day)) : [...moves].sort((a, b) => priority(b) - priority(a));
  const notable = candidates.filter((m) => requested.size || isAnomaly(m) || Math.abs(m.stock - m.spy) >= 0.03 - 1e-10);
  const selected = (notable.length ? notable : candidates.slice(0, 1)).slice(0, 5);
  const days = selected
    .filter((m) => {
      const prior = moves[moves.indexOf(m) - 1]?.day ?? start;
      return isTradingDay(m.day) && prior === prevTradingDay(m.day);
    })
    .sort((a, b) => a.day.localeCompare(b.day));
  const skipped = [...(requested.size ? requested : selected.map((m) => m.day))].filter((d) => !days.some((m) => m.day === d));
  return { days, skipped };
}

function comparison(period: string, returns: Pick<Move, "stock" | "spy">) {
  const pct = (v: number) => (v > 0 ? "+" : "") + (v * 100).toFixed(2);
  return (
    period + " " + pct(returns.stock) + "%，SPY " + pct(returns.spy) + "%，相差 " + pct(returns.stock - returns.spy) + " 个百分点"
  );
}

export async function studyMoves(symbol: string, moves: Move[], now: number, load?: typeof massiveEvents): Promise<Study[]> {
  if (!moves.length) return [];
  const days = moves.map((m) => m.day);
  const coverage = load ? await load(symbol, days, now, AbortSignal.timeout(9000)).catch(() => []) : [];
  return moves.map((move) => {
    const news =
      coverage.find((c) => c.day === move.day) ??
      (load ? { day: move.day, leads: [], status: "unavailable" as const, detail: "新闻请求未完成。" } : undefined);
    const text = [
      comparison("全天", move),
      ...(move.split
        ? [comparison("隔夜跳空", move.split.gap), comparison("盘中", move.split.intraday)]
        : ["缺少有效开盘价，不能分解时段"]),
    ].join("。");
    return { move, text, news };
  });
}

export const attributionLimit =
  "美东时间，从前一交易日收盘到当日收盘前。盘中报道不能解释开盘跳空。各时段涨跌按不同起点计算，不能直接相加。标题是线索，时间相关不能证明因果。";

export function historicalNews() {
  return process.env.ATW_MASSIVE_MARKET === "on" && massiveKey() ? massiveEvents : undefined;
}

export async function eventStudy(root: string, symbol: string, day: string, local: boolean, now = Date.now()) {
  if (day > lastSession(now)) throw Error("指定交易日尚未收盘");
  const signal = AbortSignal.timeout(20000);
  const sample = (ticker: string) => dailySample({ root, symbol: ticker, day, count: 2, source: local ? "local" : "auto" }, signal);
  const stock = sample(symbol);
  const [a, b] = await Promise.all([stock, symbol === "SPY" ? stock : sample("SPY")]);
  const prices = (s: typeof a) => s.bars.map((bar) => ({ ...bar, date: new Date(bar.t).toISOString().slice(0, 10) }));
  const [move] = dailyMoves(prices(a), prices(b));
  if (move.day !== day || a.start !== prevTradingDay(day) || b.start !== prevTradingDay(day))
    throw Error("交易日历不连续，缺少前一交易日行情。");
  const [study] = await studyMoves(symbol, [move], now, local ? undefined : historicalNews());
  const receipt = ({ provider, note, sha256 }: typeof a) => ({ provider, note, sha256 });
  return {
    symbol,
    day,
    previous: prevTradingDay(day),
    ...study,
    prices: { stock: receipt(a), benchmark: receipt(b) },
    limit: attributionLimit + (study.news ? "" : " 本次仅分析行情，未查询历史新闻。"),
  };
}
