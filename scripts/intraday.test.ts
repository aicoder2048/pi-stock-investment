import { describe, expect, test } from "bun:test";
import { evaluate, freshState, intradayContext, sessionOpen } from "./intraday";
import { parseConditions, type Entry } from "../extensions/journal";
import type { Quote } from "../extensions/market-data";

const entry = (block: string, sym = "SPY"): Entry => ({
  id: 3, created: "2026-12-09T15:00:00Z", symbol: sym, recommendation: "观望", question: "q", plan: "等 CPI",
  triggers: parseConditions("```复查条件\n" + block + "\n```", sym).triggers,
  unparsed: [], expires: "2027-01-09", status: "open",
});
const q = (o: Partial<Quote>): Quote => ({ symbol: "SPY", price: 720, time: "2026-12-10T20:25:00Z", high: 726, low: 718, prevClose: 724.75, ...o });

describe("evaluate", () => {
  test("a close line crossed by the session low: an alert", () => {
    const h = evaluate(entry("收盘 < 714.55  # 下行风险"), { SPY: q({ price: 710, low: 704.21 }) }, "2026-12-10");
    expect(h).toHaveLength(1);
    expect(h[0].tier).toBe(1);
    expect(h[0].label).toBe("下行风险");
    expect(h[0].detail).toBe("SPY 盘中最低 704.21 跌破 714.55，现价 710.00（越过 0.6%）");
  });
  test("2% or more beyond a close line: an urgent review", () => {
    expect(evaluate(entry("收盘 < 714.55"), { SPY: q({ price: 700, low: 699 }) }, "2026-12-10")[0].tier).toBe(2);
    expect(evaluate(entry("收盘 < 714.55"), { SPY: q({ price: 700, low: 699 }) }, "2026-12-10", 3)[0].tier).toBe(1);
  });
  test("touched and back inside: still an alert, said so", () => {
    const h = evaluate(entry("收盘 > 669.3", "META"), { META: q({ symbol: "META", price: 644.9, high: 673.42, low: 640, prevClose: 651.17 }) }, "2026-12-10");
    expect(h[0].tier).toBe(1);
    expect(h[0].detail).toContain("（已回到线内）");
  });
  test("a 盘中 line: an urgent review as soon as it is touched", () => {
    const h = evaluate(entry("盘中 < 705  # 硬止损"), { SPY: q({ price: 706, low: 704.9 }) }, "2026-12-10");
    expect(h[0].tier).toBe(2);
  });
  test("already beyond at yesterday's close, a date not reached, no quote, not touched: nothing", () => {
    expect(evaluate(entry("收盘 < 730"), { SPY: q({ low: 700 }) }, "2026-12-10")).toEqual([]);
    expect(evaluate(entry("日期 >= 2026-12-11 且 收盘 < 714.55"), { SPY: q({ low: 700 }) }, "2026-12-10")).toEqual([]);
    expect(evaluate(entry("收盘 < 714.55"), {}, "2026-12-10")).toEqual([]);
    expect(evaluate(entry("收盘 < 714.55\n日期 >= 2026-12-10"), { SPY: q({}) }, "2026-12-10")).toEqual([]);
  });
});

test("session: 9:30 to 16:00 ET on trading days, 13:00 on early closes", () => {
  expect(sessionOpen({ date: "2026-12-10", minutes: 10 * 60 + 30 })).toBe(true);
  expect(sessionOpen({ date: "2026-12-10", minutes: 9 * 60 + 29 })).toBe(false);
  expect(sessionOpen({ date: "2026-12-10", minutes: 16 * 60 })).toBe(false);
  expect(sessionOpen({ date: "2026-12-25", minutes: 11 * 60 })).toBe(false); // Christmas
  expect(sessionOpen({ date: "2026-12-24", minutes: 13 * 60 + 30 })).toBe(false); // early close
  expect(sessionOpen({ date: "2026-12-12", minutes: 11 * 60 })).toBe(false); // Saturday
});

test("day state resets on a new day", () => {
  const s = { date: "2026-12-09", alerted: ["3:0"], reviewed: [3] };
  expect(freshState(s, "2026-12-09")).toBe(s);
  expect(freshState(s, "2026-12-10")).toEqual({ date: "2026-12-10", alerted: [], reviewed: [] });
});

test("review context: the old plan, what the session did, that today's bar is not closed", () => {
  const e = entry("收盘 < 714.55");
  const c = intradayContext(e, evaluate(e, { SPY: q({ price: 700, low: 699 }) }, "2026-12-10"), new Date("2026-12-10T19:30:00Z"));
  expect(c).toContain("美东 2026-12-10 14:30 检查");
  expect(c).toContain("SPY 盘中最低 699.00 跌破 714.55");
  expect(c).toContain("上次的执行计划：\n等 CPI");
  expect(c).toContain("日线只到昨天");
});
