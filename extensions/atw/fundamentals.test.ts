import { expect, test } from "bun:test";
import { gatherFundamentals } from "./fundamentals";

const now = Date.parse("2026-09-01T20:00:00Z");
const summary = {
  price: { symbol: "XYZ", regularMarketTime: now / 1000 },
  financialData: { financialCurrency: "USD" },
  summaryDetail: { trailingPE: { raw: 20 } },
  incomeStatementHistoryQuarterly: {
    incomeStatementHistory: [
      { endDate: { fmt: "2026-03-31" }, totalRevenue: 100, netIncome: 20 },
      { endDate: { fmt: "2026-09-30" }, totalRevenue: 999, netIncome: 999 },
      { endDate: { fmt: "2026-06-30" }, totalRevenue: 120, netIncome: 18 },
    ],
  },
};
const series = {
  quarterlyFreeCashFlow: [{ date: "2026-03-31", value: 8 }],
  quarterlyOperatingCashFlow: [{ date: "2026-06-30", value: 12 }],
};
const failed = async () => {
  throw Error("unavailable");
};
function read(quoteSummary = async () => summary as any, timeseries: typeof import("../fa").timeseries = async () => series) {
  return gatherFundamentals("XYZ", now, new AbortController().signal, { quoteSummary, timeseries });
}

test("the latest visible quarter never inherits an older FCF or an unverified surprise", async () => {
  const b = await read();
  expect(b.earnings).toContain("2026-06-30");
  expect(b.earnings).toContain("环比 20.0%");
  expect(b.earnings).toContain("净利率 15.0%");
  expect(b.earnings).toContain("经营现金流 12");
  expect(b.earnings).toContain("自由现金流缺失");
  expect(b.earnings).toContain("2026-03-31");
  expect(b.earnings).not.toContain("999");
  expect(b.earnings).not.toContain("现金转化率");
  expect(b.source).toContain("Yahoo Finance");
  expect(b.valuation).toContain("20× → 10.00%");
  expect(b.valuation).toContain("口径未核实");
});

test("retain available facts when one endpoint fails", async () => {
  const income = await read(undefined, failed);
  expect(income.earnings).toContain("营收 120");
  expect(income.valuation).toBeDefined();
  const cash = await read(failed);
  expect(cash.earnings).toContain("经营现金流 12");
  expect(cash.valuation).toBeUndefined();
  const none = await read(failed, failed);
  expect(none.earnings).toBeUndefined();
  expect(none.valuation).toBeUndefined();
});

test("no forward multiple substitution or future price, guard mismatch", async () => {
  for (const q of [
    { summaryDetail: { trailingPE: -1, forwardPE: 22 } },
    { price: { regularMarketTime: now / 1000 + 100 } },
    { price: { regularMarketTime: now / 1000 - 864000 } },
    { price: { symbol: "ABC" } },
  ]) {
    expect((await read(async () => ({ ...summary, ...q }))).valuation).toBeUndefined();
  }
});

test("positive same-period profits permit FCF conversion", async () => {
  const b = await read(undefined, async () => ({ quarterlyFreeCashFlow: [{ date: "2026-06-30", value: 9 }] }));
  expect(b.earnings).toContain("现金转化率 50.0%");
});

const day = "2026-06-30";
const statement = (date: string, spending: number, operating = 12) => ({
  ...summary,
  cashflowStatementHistoryQuarterly: {
    cashflowStatements: [{ endDate: { fmt: date }, totalCashFromOperatingActivities: { raw: operating }, capitalExpenditures: spending }],
  },
});

test("request and recover same-quarter FCF from the cash-flow statement, with derivation", async () => {
  const b = await gatherFundamentals("XYZ", now, new AbortController().signal, {
    quoteSummary: async (_, modules) => {
      expect(modules).toContain("cashflowStatementHistoryQuarterly");
      return statement(day, -3);
    },
    timeseries: async (_, types) => {
      expect(types).toContain("quarterlyCapitalExpenditure");
      return series;
    },
  });
  expect(b.earnings).toContain("自由现金流 9（推算");
  expect(b.earnings).toContain("现金转化率 50.0%");
  expect(b.checks?.join()).toContain("2026-06-30");
  expect(b.gaps).toEqual([]);
  expect(b.conflicts).toEqual([]);
});

test("do not derive from another period, unclear sign or conflicting cash flow", async () => {
  for (const fixture of [statement("2026-03-31", -3), statement(day, 3), statement(day, -3, 15)]) {
    const b = await read(async () => fixture);
    expect(b.earnings).toContain("自由现金流缺失");
    expect(b.gaps?.join()).toContain("2026-06-30");
    expect(b.earnings).not.toContain("现金转化率");
  }
});

test("remove conflicting metrics and suppress their dependent calculations", async () => {
  const b = await read(undefined, async () => ({
    ...series,
    quarterlyTotalRevenue: [{ date: day, value: 110 }],
    quarterlyFreeCashFlow: [{ date: day, value: 13 }],
    quarterlyCapitalExpenditure: [{ date: day, value: -2 }],
  }));
  expect(b.conflicts?.join()).toContain("2026-06-30 营收");
  expect(b.conflicts?.join()).toContain("2026-06-30 自由现金流");
  expect(b.earnings).not.toContain("最近一期 2026-06-30");
  expect(b.earnings).not.toContain("净利率");
  expect(b.earnings).not.toContain("环比");
  expect(b.earnings).not.toContain("现金转化率");
});

test("surface stale quarters, missing fields and uncertain currency after partial failure", async () => {
  const b = await read(failed, async () => ({ quarterlyFreeCashFlow: [{ date: "2025-12-31", value: 0 }] }));
  const gaps = b.gaps?.join();
  for (const key of ["2025-12-31", "营收", "净利润", "币种", "150 天"]) expect(gaps).toContain(key);
  expect(gaps).not.toContain("自由现金流缺失");
  expect(b.earnings).toContain("自由现金流 0（直接");
});

test("仅在市盈率缺失时使用同币种正滚动 EPS，标明推算且不覆盖负倍数", async () => {
  const q = {
    ...summary,
    price: { ...summary.price, currency: "USD", regularMarketPrice: 100 },
    defaultKeyStatistics: { trailingEps: 5 },
    summaryDetail: {},
  };
  const derived = await read(async () => q);
  expect(derived.valuation).toContain("20.00×（按同币种");
  for (const bad of [
    { price: { ...q.price, currency: "EUR" } },
    { defaultKeyStatistics: { trailingEps: 0 } },
    { summaryDetail: { trailingPE: -10 } },
  ]) {
    expect((await read(async () => ({ ...q, ...bad }))).valuation).toBeUndefined();
  }
});
