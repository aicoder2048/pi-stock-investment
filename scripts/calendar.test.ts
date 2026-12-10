import { expect, test } from "bun:test";
import { parseMacro, parseStock } from "./calendar";
import { etTime } from "./dashboard";

test("macro table rows become events with their Eastern time", () => {
  const md = "| 日期 | 距今 | 事件 | 重要程度 | 时间 |\n|---|---|---|---|---|\n| 2026-12-09（周三） | 今天，**已公布** | FOMC 利率决议（含经济预测和点阵图） | 高 | 美东 14:00 声明，14:30 记者会 |\n| 2026-12-10（周四） | 约 1 个交易日 | CPI 通胀 | 高 | 通常美东 8:30（开盘前） |";
  expect(parseMacro(md)).toEqual([
    { date: "2026-12-09", kind: "macro", title: "FOMC 利率决议（含经济预测和点阵图）", level: "高", time: "美东 14:00 声明，14:30 记者会", at: 840 },
    { date: "2026-12-10", kind: "macro", title: "CPI 通胀", level: "高", time: "通常美东 8:30（开盘前）", at: 510 },
  ]);
});

test("earnings: the next date on or after today, flagged when estimated; past ex-dividend dropped", () => {
  const sec = (d: string) => Date.parse(d + "T21:00:00Z") / 1000;
  const ce = { earnings: { earningsDate: [{ raw: sec("2026-11-19") }, { raw: sec("2027-02-24") }], isEarningsDateEstimate: true }, exDividendDate: { raw: sec("2026-12-01") } };
  expect(parseStock("NVDA", ce, "2026-12-10")).toEqual([{ date: "2027-02-24", kind: "earnings", symbol: "NVDA", title: "NVDA 财报", estimate: true }]);
  expect(parseStock("SPY", undefined, "2026-12-10")).toEqual([]);
});

test("Eastern time to an instant, winter and summer", () => {
  expect(etTime("2026-12-10", 8 * 60 + 30).toISOString()).toBe("2026-12-10T13:30:00.000Z");
  expect(etTime("2026-07-15", 14 * 60).toISOString()).toBe("2026-07-15T18:00:00.000Z");
});
