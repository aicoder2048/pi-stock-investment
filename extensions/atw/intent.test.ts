import { expect, test } from "bun:test";
import { parseIntent } from "./intent";

test("a single investment question selects a market, earnings and valuation brief", () => {
  for (const question of ["请研究 NVDA 是否值得投资。", "研究英伟达（NVDA）", "Is Nvidia worth investing in?", "Research nvda"]) {
    expect(parseIntent(question)).toEqual({ symbol: "NVDA", topics: ["market", "earnings", "valuation"] });
  }
  expect(parseIntent("分析苹果公司的股价走势")).toEqual({ symbol: "AAPL", topics: ["market"] });
  expect(parseIntent("Research $xyZ")).toMatchObject({ symbol: "XYZ" });
});

test("combine explicit requests without conflating finance terms with stock codes", () => {
  expect(parseIntent("复查我持有的 NVDA，最新财报是否改变了原来的投资逻辑？").topics).toEqual(["market", "earnings", "review"]);
  expect(parseIntent("Review my Apple position after Q3 earnings").topics).toEqual(["market", "earnings", "review"]);
  expect(parseIntent("NVDA 的 TTM EPS 和 P/E 支持目前估值吗？").topics).toEqual(["market", "valuation"]);
  expect(parseIntent("BRK.B PE valuation")).toEqual({ symbol: "BRK.B", topics: ["market", "valuation"] });
  expect(parseIntent("审查投委会昨天推荐的 NVDA 交易方案，验证是否有历史统计优势").topics).toContain("backtest");
  expect(parseIntent("Backtest TSLA breakout strategy").topics).toEqual(["market", "backtest"]);
  expect(parseIntent("复盘微软的决议").topics).toEqual(["market", "review"]);
  expect(parseIntent("英伟达财报、估值、回测与回测").topics).toEqual(["market", "earnings", "valuation", "backtest"]);
});

test("missing, ambiguous and unsupported requests fail before issuing work", () => {
  for (const q of [
    "",
    "最新 EPS 和 PE",
    "Review my portfolio",
    "研究两只股票 NVDA 和 AAPL",
    "Compare Apple vs NVDA",
    "NVDA 今天的天气",
    "给我写一首关于苹果的诗",
    "帮我买入 100 股 NVDA",
    "研究 NVDA 然后下单",
    "Buy 100 shares of NVDA",
    "Check NVDA earnings and sell now",
  ]) {
    expect(() => parseIntent(q)).toThrow();
  }
});

test("distinguishes event and price attribution from formal decision reviews", () => {
  expect(parseIntent("NVDA 股价下跌归因").topics).toEqual(["market"]);
  expect(parseIntent("NVDA CEO 复任").topics).toEqual(["market", "event"]);
  expect(parseIntent("复盘 NVDA 下跌后的决议归因").topics).toContain("review");
});
