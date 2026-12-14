import { describe, expect, test } from "bun:test";
import { isTradingDay, marketDays, nextTradingDay } from "./market-hours";

const full = (y: number) => marketDays(y).filter((d) => !d.close).map((d) => d.date);
const early = (y: number) => marketDays(y).filter((d) => d.close).map((d) => d.date);

describe("marketDays", () => {
  // NYSE published schedules
  test("2025 holidays", () => {
    expect(full(2025)).toEqual(["2025-01-01", "2025-01-09", "2025-01-20", "2025-02-17", "2025-04-18", "2025-05-26", "2025-06-19", "2025-07-04", "2025-09-01", "2025-11-27", "2025-12-25"]);
  });
  test("2026 holidays: July 4 on Saturday is observed Friday July 3", () => {
    expect(full(2026)).toEqual(["2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25"]);
  });
  test("2026 early closes: no July 3 half day, it is a holiday", () => {
    expect(early(2026)).toEqual(["2026-11-27", "2026-12-24"]);
  });
  test("2025 early closes", () => {
    expect(early(2025)).toEqual(["2025-07-03", "2025-11-28", "2025-12-24"]);
  });
  test("New Year's Day on Saturday is not observed (2022)", () => {
    expect(full(2022)).not.toContain("2021-12-31");
    expect(full(2022)[0]).toBe("2022-01-17");
  });
  test("2027: Christmas on Saturday is observed Friday 12/24, no half day", () => {
    expect(full(2027)).toContain("2027-12-24");
    expect(early(2027)).not.toContain("2027-12-24");
  });
});

describe("nextTradingDay", () => {
  test("weekday to the next weekday", () => expect(nextTradingDay("2026-12-10")).toBe("2026-12-11"));
  test("Friday to Monday", () => expect(nextTradingDay("2026-12-11")).toBe("2026-12-14"));
  test("skips Christmas", () => expect(nextTradingDay("2026-12-24")).toBe("2026-12-28"));
  test("an early close is a trading day", () => expect(isTradingDay("2026-11-27")).toBe(true));
});
