import { describe, expect, test } from "bun:test";
import { dayMove, headlineOf, measuresFor, read, renderResult, type EventResult } from "./event-results";

const monthly = (vals: number[], start = 2025) =>
  vals.map((value, i) => ({ date: `${start + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}-01`, value }));

describe("read", () => {
  const cpi = monthly([100, 100.2, 100.4, 100.6, 100.8, 101, 101.2, 101.4, 101.6, 101.8, 102, 102.2, 102.5, 102.6]);
  test("month over month: latest and the one before, labelled by month", () => {
    const r = read({ series: "X", label: "CPI 环比", kind: "mom" }, cpi, "M", "2026-03-11")!;
    expect(r.period).toBe("2 月");
    expect(r.now).toBeCloseTo(0.0976, 3);
    expect(r.prev).toBeCloseTo(0.2935, 3);
  });
  test("year over year needs a year back", () => {
    const r = read({ series: "X", label: "CPI 同比", kind: "yoy" }, cpi, "M", "2026-03-11")!;
    expect(r.now).toBeCloseTo(2.4, 1); // 102.6 vs 100.2
    expect(r.prev).toBeCloseTo(2.5, 1);
  });
  test("payrolls: the change, not the level", () => {
    const r = read({ series: "PAYEMS", label: "非农", kind: "diff", unit: "千人" }, monthly([1000, 1150, 1210]), "M", "2025-04-03")!;
    expect([r.now, r.prev]).toEqual([60, 150]);
  });
  test("FOMC: the target the day after the decision against the decision day; nothing before FRED has it", () => {
    const obs = [{ date: "2026-12-08", value: 4 }, { date: "2026-12-09", value: 4 }];
    const m = { series: "DFEDTARU", label: "上限", kind: "level" as const, unit: "%" };
    expect(read(m, obs, "FOMC", "2026-12-09")).toBeUndefined();
    const r = read(m, [...obs, { date: "2026-12-10", value: 3.75 }], "FOMC", "2026-12-09")!;
    expect([r.now, r.prev]).toEqual([3.75, 4]);
  });
});

test("event names map to their series", () => {
  expect(measuresFor("CPI 通胀")?.measures[0].series).toBe("CPIAUCSL");
  expect(measuresFor("FOMC 利率决议（含经济预测和点阵图）")?.freq).toBe("FOMC");
  expect(measuresFor("非农就业（就业报告）")?.measures[0].series).toBe("PAYEMS");
  expect(measuresFor("别的")).toBeUndefined();
});

test("dayMove: the release day's close against the bar before; none before it closes", () => {
  const rows = [{ date: "2026-12-09", o: 0, h: 0, l: 0, c: 100, v: 0 }, { date: "2026-12-10", o: 0, h: 0, l: 0, c: 98.5, v: 0 }] as any;
  expect(dayMove(rows, "2026-12-10")!.pct).toBeCloseTo(-1.5, 5);
  expect(dayMove(rows, "2026-12-11")).toBeUndefined();
  expect(dayMove(rows, "2026-12-09")).toBeUndefined();
});

describe("render", () => {
  const base: EventResult = {
    event: { date: "2026-12-10", name: "CPI 通胀", level: "高", time: "", at: 510 },
    readings: [
      { label: "CPI 环比", period: "11 月", now: -0.08, prev: 0.35, kind: "mom" },
      { label: "CPI 同比", period: "11 月", now: 2.9, prev: 3.04, kind: "yoy" },
    ],
    pending: [], errors: [], sources: ["CPIAUCSL", "CPIAUCSL"], reaction: [{ symbol: "SPY", c: 727.1, pct: 0.32 }], noBar: false,
  };
  test("a table of actual vs previous, the source, and the day's move", () => {
    const md = renderResult(base).join("\n");
    expect(md).toContain("| CPI 环比 | **−0.1%** | +0.3% |");
    expect(md).toContain("来源：FRED CPIAUCSL（2026-12-10 版）");
    expect(md).toContain("不判断是否超预期");
    expect(md).toContain("SPY +0.3%（727.10）");
  });
  test("before the close, and before FRED updates", () => {
    const md = renderResult({ ...base, readings: [], pending: ["CPI 环比"], reaction: [], noBar: true }).join("\n");
    expect(md).toContain("FRED 还没有更新 CPI 环比");
    expect(md).toContain("还没有收盘，收盘后的值守会补上");
  });
  test("notification line prefers year over year", () => {
    expect(headlineOf(base)).toBe("CPI 同比 +2.9%（上期 +3.0%）；SPY +0.3%");
  });
});

test("a missing month (no October 2025 CPI): no previous value rather than an older one", () => {
  const obs = [
    { date: "2025-09-01", value: 330.4 }, { date: "2025-11-01", value: 331.0 },
    ...monthly([332, 333, 334, 335, 336, 337, 338, 339, 339.5, 339.9, 340.7], 2026).slice(0, 11).map((o, i) => ({ ...o, date: `2026-${String(i + 1).padStart(2, "0")}-01` })),
  ];
  const yoy = read({ series: "X", label: "同比", kind: "yoy" }, obs, "M", "2026-12-10")!;
  expect(yoy.period).toBe("11 月");
  expect(yoy.prev).toBeUndefined(); // October 2026 has no October 2025 to compare with
  const m = { series: "X", label: "环比", kind: "mom" as const };
  expect(read(m, obs.slice(0, 2), "M", "2025-12-10")).toBeUndefined(); // November vs September is two months, not one
  const dec = read(m, [...obs.slice(0, 2), { date: "2025-12-01", value: 331.8 }], "M", "2026-01-14")!;
  expect(dec.prev).toBeUndefined();
});
