import { marketFocus } from "./intent";
import type { Brief } from "./ask";

type Returns = { stock: number; spy: number };
export type Move = Returns & { day: string; split?: { gap: Returns; intraday: Returns } };

export function checkEventInterval(text: string, steps: Brief["steps"]) {
  const prices = steps.find((s) => s.market);
  const dates = text.match(/(?<!\d)(?:\d{4}-)?\d{2}-\d{2}(?!\d)/g);
  const sessions = prices?.sessions;
  if (!sessions || dates?.length !== 2) return text;
  const [a, b] = dates.map((date) => sessions.findIndex((day) => day.endsWith(date)));
  if (a < 0 || b < 0 || a === b) return text;
  const pair = (i: number, j: number) =>
    prices.moves?.some((m) => m.day === sessions[i]) && steps.some((s) => s.disclosures?.some((d) => d.date === sessions[j]));
  if (!pair(a, b) && !pair(b, a)) return text;
  return text.replace(/相[差隔]\s*约?\s*\d+\s*个?交易日/, "相隔 " + Math.abs(a - b) + " 个交易日（按共同收盘日核算）");
}

type Bar = { c: number; o?: number; h?: number; l?: number };
function validOpen(bar: Bar): bar is Required<Bar> {
  return (
    bar.o !== undefined &&
    bar.h !== undefined &&
    bar.l !== undefined &&
    bar.l > 0 &&
    bar.l <= Math.min(bar.o, bar.c) &&
    bar.h >= Math.max(bar.o, bar.c)
  );
}

export function dailyMoves(stock: (Bar & { date: string })[], spy: Bar[]): Move[] {
  return stock.slice(1).map((row, i) => {
    const benchmark = spy[i + 1];
    const move: Move = { day: row.date, stock: row.c / stock[i].c - 1, spy: benchmark.c / spy[i].c - 1 };
    if (validOpen(row) && validOpen(benchmark)) {
      move.split = {
        gap: { stock: row.o / stock[i].c - 1, spy: benchmark.o / spy[i].c - 1 },
        intraday: { stock: row.c / row.o - 1, spy: benchmark.c / benchmark.o - 1 },
      };
    }
    return move;
  });
}

export function isAnomaly(move: Move) {
  return Math.abs(move.stock) >= 0.07 - 1e-10;
}

export function moves(stock: { date: string; c: number }[], spy: { c: number }[]): Move[] {
  return dailyMoves(stock, spy).filter(isAnomaly);
}

export function signals(question: string, steps: Brief["steps"]) {
  const prices = steps.find((s) => s.market);
  const market = prices?.market;
  const big = prices?.moves?.length;
  const stress = big ? "单日涨跌至少 7%" : market && Math.abs(Number(market.spread)) >= 12 ? "20 日与 SPY 相差至少 12 个百分点" : "";
  const focus = marketFocus(question);
  const event = stress || (focus.event || /原因/.test(question) ? "问题涉及事件或异动" : "");
  const sentiment = stress || (focus.sentiment || /[天周]内|\b(?:days?|weeks?)\b/i.test(question) ? "问题涉及短线或资金情绪" : "");
  const macro =
    market && Math.abs(parseFloat(market.benchmark)) >= 5
      ? "SPY 20 日涨跌至少 5%"
      : focus.macro || /长期|中期|个月|年内|\b(?:months?|years?)\b/i.test(question)
        ? "问题涉及宏观或中长期环境"
        : "";
  return { stress, event, sentiment, macro, price: focus.price };
}
