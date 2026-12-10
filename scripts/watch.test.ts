import { describe, expect, test } from "bun:test";
import type { Entry } from "../extensions/journal";
import { parseConditions } from "../extensions/journal";
import type { Row } from "../extensions/market-data";
import { eastern, firstHit, firstUnseen, reviewContext } from "./watch";

const bars = (sym: string, list: [string, number][]): Row[] => list.map(([date, c]) => ({ date, o: c, h: c, l: c, c, adj: c, v: 1 }));
const entry = (block: string, symbol = "NVDA"): Entry => ({
  id: 7,
  created: "2026-12-09T22:31:15Z", // 17:31 ET: after the close
  symbol,
  recommendation: "观望",
  question: "q",
  plan: "- 进场：收复 150.5",
  triggers: parseConditions("```复查条件\n" + block + "\n```", symbol).triggers,
  unparsed: [],
  expires: "2027-01-08",
  status: "open",
});

describe("times", () => {
  test("US Eastern date and minutes", () => {
    expect(eastern("2026-12-09T22:31:15Z")).toEqual({ date: "2026-12-09", minutes: 17 * 60 + 31 });
  });
  test("after the close the day's bar was seen; before it, not", () => {
    expect(firstUnseen("2026-12-09T22:31:15Z")).toBe("2026-12-10");
    expect(firstUnseen("2026-12-09T15:00:00Z")).toBe("2026-12-09"); // 10:00 ET
    expect(firstUnseen("2026-12-09T15:00:00Z", true)).toBe("2026-12-10"); // crypto: UTC days
  });
});

describe("firstHit: fires when a line turns true", () => {
  const nvda = bars("NVDA", [["2026-12-08", 129.86], ["2026-12-09", 132.82], ["2026-12-10", 140], ["2026-12-11", 151], ["2026-12-14", 149]]);
  test("a line already true at the decision does not fire at once", () => {
    // 收盘 < 150 holds at 132.82 on the decision day → nothing until it crosses back
    expect(firstHit(entry("收盘 < 150"), { NVDA: nvda }, "2026-12-10")?.date).toBe("2026-12-14");
  });
  test("crossing above, with the actual close", () => {
    expect(firstHit(entry("收盘 > 150.5  # 收复"), { NVDA: nvda }, "2026-12-10")).toEqual({
      date: "2026-12-11",
      trigger: "NVDA 收盘高于 150.5",
      label: "收复",
      closes: { NVDA: 151 },
    });
  });
  test("date and close together; the date alone makes it turn true", () => {
    expect(firstHit(entry("日期 >= 2026-12-11 且 收盘 > 135"), { NVDA: nvda }, "2026-12-10")?.date).toBe("2026-12-11");
    expect(firstHit(entry("日期 >= 2027-01-08"), { NVDA: nvda }, "2026-12-10")).toBeUndefined(); // not yet
  });
  test("another symbol's close; a day it has no bar does not count", () => {
    const qqq = bars("QQQ", [["2026-12-09", 610], ["2026-12-11", 590]]);
    expect(firstHit(entry("QQQ 收盘 < 600"), { NVDA: nvda, QQQ: qqq }, "2026-12-10")?.date).toBe("2026-12-11");
  });
  test("nothing after the decision", () => {
    expect(firstHit(entry("收盘 > 100"), { NVDA: nvda.slice(0, 2) }, "2026-12-10")).toBeUndefined();
  });
});

test("review context carries the old plan and what happened", () => {
  const e = entry("收盘 > 150.5  # 收复 SMA20");
  const t = reviewContext(e, { date: "2026-12-11", trigger: "NVDA 收盘高于 150.5", label: "收复 SMA20", closes: { NVDA: 151 } });
  expect(t).toContain("台账 #7");
  expect(t).toContain("2026-12-11 收盘时满足：NVDA 收盘高于 150.5（收复 SMA20）；实际 NVDA 收盘 151");
  expect(t).toContain("- 进场：收复 150.5");
});

test("after the close, a 盘中 line is checked against the day's low / high", async () => {
  const { firstHit } = await import("./watch");
  const { parseConditions } = await import("../extensions/journal");
  const e: any = { id: 1, created: "2026-12-09T22:00:00Z", symbol: "TSLA", question: "q", triggers: parseConditions("```复查条件\n盘中 < 330\n```", "TSLA").triggers, unparsed: [], expires: "2027-01-09", status: "open" };
  const bar = (date: string, l: number, c: number) => ({ date, o: c, h: c + 5, l, c, adj: c, v: 0 });
  const hit = firstHit(e, { TSLA: [bar("2026-12-09", 340, 349), bar("2026-12-10", 328.5, 346)] }, "2026-12-10");
  expect(hit?.date).toBe("2026-12-10");
  expect(hit?.closes).toEqual({ TSLA: 328.5 });
});
