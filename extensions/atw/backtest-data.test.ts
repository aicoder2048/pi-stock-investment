import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { toCsv } from "../market-data";
import { dailySample, supportsUSHistory } from "./backtest-data";
import { tradingSessions } from "./massive-window";
import { eventStudy, eventDays } from "./event-study";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "atw-history-"));
  mkdirSync(join(root, "data"));
});
afterEach(() => rmSync(root, { force: true, recursive: true }));
const day = "2025-01-10";
const days = tradingSessions(day, 3);
const rows = days.map((date, i) => ({ date, o: 100 + i, h: 102 + i, l: 99 + i, c: 101 + i, v: 1000, adj: 5 }));
const signal = new AbortController().signal;
const request = () => ({ root, symbol: "META", day, count: 3, source: "massive" as const, close: 103 });
const providers = {
  massive: async () => ({ rows }),
  yahoo: async () => {
    throw Error("unexpected Yahoo");
  },
};
test("a strict Massive sample is dated, reproducible, checked against the snapshot and leaves the cache alone", async () => {
  expect(days).toEqual(["2025-01-07", "2025-01-08", "2025-01-10"]);
  const input = request();
  const result = await dailySample(input, signal, providers);
  expect(result.provider).toBe("Massive");
  expect(result.bars.map((b) => b.c)).toEqual([101, 102, 103]);
  expect(existsSync(join(root, "data", "META.csv"))).toBeFalse();
  await expect(dailySample({ ...input, close: 99 }, signal, providers)).rejects.toThrow("快照");
  await expect(dailySample(input, signal, { ...providers, massive: async () => ({ error: "HTTP 403" }) })).rejects.toThrow("403");
  await expect(dailySample(input, signal, { ...providers, massive: async () => ({ rows: rows.slice(1) }) })).rejects.toThrow(
    "日线缺失",
  );
  await expect(dailySample({ ...input, day: "2099-01-12" }, signal, providers)).rejects.toThrow("尚未收盘");
  const file = join(root, "data", "META.csv");
  const content = toCsv([...rows, { ...rows[2], date: "2025-01-13", c: 900 }]);
  writeFileSync(file, content);
  const local = await dailySample({ ...input, source: "auto" }, signal, providers);
  expect(local.provider).toBe("本地日线");
  expect(local.sha256).toEqual(result.sha256);
  expect(readFileSync(file, "utf8")).toEqual(content);
});
test("overlap conflicts block even with matching final prices, sub-cent noise does not", async () => {
  const file = join(root, "data", "META.csv");
  writeFileSync(file, toCsv([{ ...rows[0], c: 101.005 }]));
  expect((await dailySample(request(), signal, providers)).note).toContain("1 日");
  writeFileSync(file, toCsv([{ ...rows[0], c: 101.1 }]));
  await expect(dailySample(request(), signal, providers)).rejects.toThrow("收盘冲突");
});
test("a failed provider can be replaced with a complete free sample without including later bars", async () => {
  const result = await dailySample({ ...request(), source: "auto" }, signal, {
    enabled: true,
    massive: async () => ({ error: "HTTP 403" }),
    yahoo: async () => ({ rows: [...rows, { ...rows[2], date: "2025-01-13", c: 300 }], meta: {} }),
  });
  expect(result.provider).toBe("Yahoo Finance");
  expect(result.note).toContain("HTTP 403");
  await expect(
    dailySample({ ...request(), source: "auto" }, signal, {
      ...providers,
      enabled: true,
      massive: async () => ({ error: "价格不符", conflict: true as const }),
    }),
  ).rejects.toThrow("价格不符");
  expect(result.bars.at(-1)?.c).toBe(103);
  expect(result.bars).toHaveLength(3);
});
test("event-study uses the preceding trading session and fails closed without a contiguous benchmark", async () => {
  for (const symbol of ["META", "SPY"]) writeFileSync(join(root, "data", symbol + ".csv"), toCsv(rows));
  const result = await eventStudy(root, "META", day, true);
  expect(result.previous).toBe("2025-01-08");
  expect(result.move.stock).toBeCloseTo(103 / 102 - 1);
  expect(result.move.split?.gap.stock).toBe(0);
  expect(result.news).toBeUndefined();
  writeFileSync(join(root, "data", "SPY.csv"), toCsv([rows[0], rows[2]]));
  await expect(eventStudy(root, "META", day, true)).rejects.toThrow("前一交易日");
});

test("the US session calendar only handles supported tickers", () => {
  for (const symbol of ["BTC-USD", "BTCUSDT", "^GSPC", "VIX", "0700.HK", "7203.T"]) expect(supportsUSHistory(symbol)).toBeFalse();
  for (const symbol of ["META", "BRK-B", "BRK.B"]) expect(supportsUSHistory(symbol)).toBeTrue();
});

test("never match a single night of news to a multi-session move, nor substitute a date", () => {
  const dates = tradingSessions(day, 7);
  const moves = dates.slice(1).map((day, i) => ({ day, stock: i === 2 ? 0.09 : 0.04, spy: 0 }));
  const gap = eventDays(moves, "2024-12-20", dates[1]);
  expect(gap).toEqual({ days: [], skipped: [dates[1]] });
  expect(eventDays(moves, dates[0], "2025-01-09")).toEqual({ days: [], skipped: ["2025-01-09"] });
  expect(eventDays(moves, dates[0], dates.slice(1).join("、")).skipped).toEqual([day]);
  expect(eventDays(moves, dates[0], "研究异动").days).toHaveLength(5);
});
