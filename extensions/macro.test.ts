import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import macroExtension, { at, change, eastern, parseFomc, parseObs, released, sectorEtf, weekdaysBetween, yoy } from "./macro";

const FOMC_HTML = `
<h4><a id="2027">2027 FOMC Meetings</a></h4>
<div class="fomc-meeting__month col-xs-5"><strong>January</strong></div><div class="fomc-meeting__date col-xs-4">26-27</div>
<div class="fomc-meeting__month col-xs-5"><strong>Apr/May</strong></div><div class="fomc-meeting__date col-xs-4">30-1*</div>
<h4><a id="2026">2026 FOMC Meetings</a></h4>
<div class="fomc-meeting__month col-xs-5"><strong>December</strong></div><div class="fomc-meeting__date col-xs-4">8-9*</div>
<div class="fomc-meeting__month col-xs-5"><strong>October</strong></div><div class="fomc-meeting__date col-xs-4">12 (notation vote)</div>
`;

describe("FOMC calendar", () => {
  test("decision day is the last day; cross-month meetings and the dot plot (*) are handled", () => {
    expect(parseFomc(FOMC_HTML)).toEqual([
      { decision: "2026-10-12", sep: false },
      { decision: "2026-12-09", sep: true },
      { decision: "2027-01-27", sep: false },
      { decision: "2027-05-01", sep: true },
    ]);
  });
  test("a page without meetings gives nothing (the tool then reports a data gap)", () => {
    expect(parseFomc("<html>maintenance</html>")).toEqual([]);
  });
});

describe("FRED observations", () => {
  test("missing values ('.') are dropped", () => {
    const obs = parseObs({ observations: [{ date: "2026-12-01", value: "4.10" }, { date: "2026-12-02", value: "." }, { date: "2026-12-03", value: "4.20" }] });
    expect(obs).toEqual([{ date: "2026-12-01", value: 4.1 }, { date: "2026-12-03", value: 4.2 }]);
  });
  test("value on or before a date", () => {
    const obs = [{ date: "2026-11-01", value: 1 }, { date: "2026-11-10", value: 2 }];
    expect(at(obs, "2026-11-09")?.value).toBe(1);
    expect(at(obs, "2026-10-01")).toBeUndefined();
  });
  test("year-over-year from a monthly index", () => {
    const y = yoy([{ date: "2025-09-01", value: 100 }, { date: "2026-08-01", value: 102 }, { date: "2026-09-01", value: 103 }]);
    expect(y).toHaveLength(1);
    expect(y[0].date).toBe("2026-09-01");
    expect(y[0].value).toBeCloseTo(3, 6);
  });
});

describe("dates and times", () => {
  test("weekdays between two dates skip weekends", () => {
    expect(weekdaysBetween("2026-12-09", "2026-12-10")).toBe(1); // Wed → Thu
    expect(weekdaysBetween("2026-12-11", "2026-12-14")).toBe(1); // Fri → Mon
  });
  test("US Eastern date: 01:00 UTC is still the previous evening in New York", () => {
    expect(eastern(new Date("2026-12-10T01:00:00Z"))).toEqual({ day: "2026-12-09", minutes: 20 * 60 });
  });
  test("an event is released once its time has passed", () => {
    const now = { day: "2026-12-09", minutes: 15 * 60 };
    expect(released("2026-12-09", 14 * 60, now)).toBe(true);
    expect(released("2026-12-10", 8 * 60 + 30, now)).toBe(false);
    expect(released("2026-12-09", 16 * 60, now)).toBe(false);
  });
});

describe("sectors", () => {
  test("Yahoo sector → SPDR ETF", () => {
    expect(sectorEtf("Technology")).toBe("XLK");
    expect(sectorEtf("Consumer Cyclical")).toBe("XLY");
    expect(sectorEtf(undefined)).toBeUndefined();
  });
  test("change over the last n bars", () => {
    expect(change([100, 110, 121], 2)).toBeCloseTo(21, 6);
    expect(change([100], 5)).toBeNaN();
  });
});

describe("extension", () => {
  test("registers the three mc_ tools", () => {
    const names: string[] = [];
    macroExtension({ registerTool: (t: any) => names.push(t.name) } as any);
    expect(names).toEqual(["mc_regime", "mc_calendar", "mc_sectors"]);
  });
  test("the FRED key never appears in an error message", () => {
    const src = readFileSync(new URL("./macro.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/Error\([^)]*\$\{q\}/);
    expect(src).not.toMatch(/Error\([^)]*api_key/);
  });
});

describe.skipIf(!process.env.TA_LIVE || !process.env.FRED_API_KEY)("live (TA_LIVE=1, FRED_API_KEY)", () => {
  const tools: any[] = [];
  macroExtension({ registerTool: (t: any) => tools.push(t) } as any);
  const run = async (name: string, p: any) => (await tools.find((t) => t.name === name).execute("t", p)).content[0].text as string;
  test("regime has every indicator with a date", async () => {
    const text = await run("mc_regime", {});
    for (const id of ["DFF", "DGS10", "T10Y2Y", "CPIAUCSL", "BAMLH0A0HYM2"]) expect(text).toContain(id);
    expect(text).not.toContain("获取失败");
    expect(text).toMatch(/SPY [\d.]+（\d{4}-\d{2}-\d{2}）/);
  }, 60_000);
  test("calendar lists CPI or FOMC within 120 days", async () => {
    const text = await run("mc_calendar", { days: 120 });
    expect(text).toMatch(/CPI 通胀|FOMC 利率决议/);
    expect(text).not.toContain("FOMC 日历获取失败");
  }, 60_000);
  test("sectors: 11 ETFs ranked, NVDA in XLK", async () => {
    const text = await run("mc_sectors", { symbol: "NVDA" });
    expect(text).toContain("→ XLK");
    expect(text.match(/^\| \d+ \|/gm)).toHaveLength(11);
  }, 120_000);
});
