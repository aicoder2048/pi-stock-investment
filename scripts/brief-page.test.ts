import { describe, expect, test } from "bun:test";
import { headline, layoutEntry, parseUpcoming, renderBriefPage, type BriefData } from "./brief-page";
import { parseConditions, type Entry } from "../extensions/journal";

const entry = (id: number, sym: string, block: string, created = "2026-12-10T05:00:00Z"): Entry => ({
  id, created, symbol: sym, recommendation: "观望", question: "q",
  triggers: parseConditions("```复查条件\n" + block + "\n```", sym).triggers,
  unparsed: [], expires: "2027-01-09", status: "open",
});

describe("layoutEntry", () => {
  const e = entry(7, "TSLA", "收盘 < 344.33  # 支撑\n收盘 > 371.6  # 反弹\n收盘 < 300\n日期 >= 2026-12-11  # CPI 后\nSPY 收盘 < 700");
  const L = layoutEntry(e, { TSLA: { date: "2026-12-09", c: 349.02 } });
  test("the nearest line on each side, with distance and reason", () => {
    expect(L.below?.value).toBe(344.33);
    expect(L.below?.pct).toBeCloseTo(-1.34, 2);
    expect(L.below?.label).toBe("支撑");
    expect(L.above?.value).toBe(371.6);
    expect(L.nearest).toBe(L.below);
  });
  test("dates apart; farther lines and other symbols as text", () => {
    expect(L.dates).toEqual([{ value: "2026-12-11", label: "CPI 后" }]);
    expect(L.other).toEqual(["SPY 收盘低于 700", "TSLA 收盘低于 300"]);
  });
  test("a line already crossed is not a corridor side", () => {
    const x = layoutEntry(entry(1, "NVDA", "收盘 > 120"), { NVDA: { date: "2026-12-09", c: 132 } });
    expect(x.above).toBeUndefined();
    expect(x.other[0]).toContain("现在已成立");
  });
});

test("upcoming rows → cells", () => {
  expect(parseUpcoming(["| 2026-12-10（周四） | 今天，**已公布** | CPI 通胀 | 高 | 通常美东 8:30（开盘前） |"])[0]).toEqual({ date: "2026-12-10", dist: "今天，已公布", name: "CPI 通胀", level: "高", time: "通常美东 8:30（开盘前）" });
});

describe("page", () => {
  const d: BriefData = {
    kind: "morning", date: "2026-12-10", generated: new Date("2026-12-10T13:45:00Z"), since: "2026-12-09",
    results: [{
      event: { date: "2026-12-10", name: "CPI 通胀", level: "高", time: "通常美东 8:30（开盘前）", at: 510 },
      readings: [{ label: "核心 CPI 同比", period: "11 月", now: 2.93, kind: "yoy" }, { label: "CPI 环比", period: "11 月", now: -0.08, prev: 0.35, kind: "mom" }],
      pending: [], errors: [], sources: ["CPILFESL"], reaction: [], noBar: true,
    }],
    open: [entry(7, "TSLA", "收盘 < 344.33\n收盘 > 371.6"), entry(8, "META<x>", "收盘 > 669.3")],
    closes: { TSLA: { date: "2026-12-09", c: 349.02 } },
    upcoming: [], mdFile: "2026-12-10.md",
  };
  test("the headline: what came out, and the nearest line", () => {
    expect(headline(d)).toBe("CPI 通胀 出炉：核心 CPI 同比 <em>+2.9%</em>；TSLA 离下方触发线最近，只差 <em>1.3%</em>。");
  });
  const h = renderBriefPage(d);
  test("event cards are anchored for the dashboard; values and no-previous are shown", () => {
    expect(h).toContain('<article class="bf-ev" id="ev-0">');
    expect(h).toContain("上期无可比数据");
    expect(h).toContain("还没有收盘");
  });
  test("escaped, themed, linked to the Markdown copy", () => {
    expect(h).toContain("META&lt;x&gt;");
    expect(h).not.toContain("META<x>");
    expect(h).toContain('data-theme-set="ink"');
    expect(h).toContain('href="2026-12-10.md"');
  });
});
