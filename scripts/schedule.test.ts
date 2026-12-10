import { describe, expect, test } from "bun:test";
import { fromEastern, JOBS, plist } from "./schedule";
import { itemLines, lastCheck, macroRows } from "./brief";
import { parseConditions, type Entry } from "../extensions/journal";

describe("US Eastern → local time", () => {
  const winter = new Date("2026-12-09T12:00:00Z");
  const summer = new Date("2026-07-09T12:00:00Z");
  test("Pacific: three hours earlier, summer and winter", () => {
    expect(fromEastern(16, 45, "America/Los_Angeles", winter)).toEqual({ hour: 13, minute: 45, dayShift: 0 });
    expect(fromEastern(16, 45, "America/Los_Angeles", summer)).toEqual({ hour: 13, minute: 45, dayShift: 0 });
  });
  test("Shanghai: next morning, and the weekday moves", () => {
    expect(fromEastern(16, 45, "Asia/Shanghai", winter)).toEqual({ hour: 5, minute: 45, dayShift: 1 });
    expect(fromEastern(16, 45, "Asia/Shanghai", summer)).toEqual({ hour: 4, minute: 45, dayShift: 1 });
  });
});

test("plist: weekdays shifted with the day, PATH and logs, XML-escaped", () => {
  const x = plist(JOBS[0], { hour: 5, minute: 45, dayShift: 1 }, { PATH: "/a&b:/usr/bin" }, "/root");
  expect(x).toContain("<string>com.ollamapi.committee.after-close</string>");
  expect([...x.matchAll(/<key>Weekday<\/key><integer>(\d)<\/integer>/g)].map((m) => m[1])).toEqual(["2", "3", "4", "5", "6"]);
  expect(x).toContain("<string>/a&amp;b:/usr/bin</string>");
  expect(x).toContain("<string>/root/logs/schedule/after-close.log</string>");
});

describe("brief", () => {
  const e: Entry = {
    id: 1, created: "2026-12-09T22:31:15Z", symbol: "NVDA", recommendation: "观望", question: "q",
    triggers: parseConditions("```复查条件\n收盘 > 150.5  # 收复\n收盘 < 150\n日期 >= 2027-01-08\n```", "NVDA").triggers,
    unparsed: [], expires: "2027-01-08", status: "open",
  };
  test("distance to a line, or that it already holds", () => {
    const l = itemLines(e, { NVDA: { date: "2026-12-09", c: 132.82 } });
    expect(l[0]).toBe("- **#1 NVDA** · 观望 · 2026-12-09 决议 · 2027-01-08 到期");
    expect(l[1]).toContain("NVDA 收盘高于 150.5（收复） — NVDA 最新 132.82，距离 +13.3%");
    expect(l[2]).toContain("现在已成立");
    expect(l[3]).toBe("  - 到了 2027-01-08");
  });
  test("last check and macro rows", () => {
    expect(lastCheck('{"event":"review"}\n{"event":"check","at":"x","open":2,"hits":[4]}\n')).toEqual({ event: "check", at: "x", open: 2, hits: [4] } as any);
    expect(macroRows("| 2026-12-10（周四） | 约 1 个交易日 | CPI 通胀 | 高 | 8:30 |\n| 2026-12-11 | x | 某某 | 低 | y |\n| 日期 |")).toHaveLength(1);
  });
});
