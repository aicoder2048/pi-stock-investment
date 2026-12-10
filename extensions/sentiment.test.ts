import { describe, expect, test } from "bun:test";
import sentimentExtension, { atm, mid, okxSwap, parseFinra, putCall, realisedVol, topStrikes, weekdaysBack, type Expiry } from "./sentiment";

const chain: Expiry = {
  date: "2026-12-18",
  calls: [
    { strike: 95, openInterest: 100, volume: 10, impliedVolatility: 0.5, bid: 6, ask: 6.4 },
    { strike: 100, openInterest: 300, volume: 50, impliedVolatility: 0.4, bid: 2, ask: 2.2 },
    { strike: 110, openInterest: 900, volume: 40, impliedVolatility: 0.45, lastPrice: 0.3 },
  ],
  puts: [
    { strike: 100, openInterest: 200, volume: 30, impliedVolatility: 0.44, bid: 1.8, ask: 2.0 },
    { strike: 90, openInterest: 500, volume: 20, impliedVolatility: 0.6, bid: 0.2, ask: 0.3 },
  ],
};

describe("options", () => {
  test("put/call ratios of open interest and volume", () => {
    const pc = putCall([chain]);
    expect(pc.callOi).toBe(1300);
    expect(pc.putOi).toBe(700);
    expect(pc.oi).toBeCloseTo(700 / 1300, 6);
    expect(pc.vol).toBeCloseTo(50 / 100, 6);
  });
  test("ATM: nearest strike with both a call and a put; straddle from mids", () => {
    const a = atm(chain, 101)!;
    expect(a.strike).toBe(100);
    expect(a.iv).toBeCloseTo(0.42, 6);
    expect(a.straddle).toBeCloseTo(2.1 + 1.9, 6);
  });
  test("mid falls back to the last trade without a two-sided quote", () => {
    expect(mid({ strike: 1, bid: 0, ask: 0.5, lastPrice: 0.3 })).toBe(0.3);
  });
  test("strikes with the most open interest", () => {
    expect(topStrikes(chain.calls, 2)).toEqual([{ strike: 110, oi: 900 }, { strike: 100, oi: 300 }]);
  });
});

describe("volatility", () => {
  test("constant growth has zero realised volatility; too few closes → NaN", () => {
    expect(realisedVol(Array.from({ length: 30 }, (_, i) => 100 * 1.01 ** i))).toBeCloseTo(0, 9);
    expect(realisedVol([1, 2, 3])).toBeNaN();
  });
  test("alternating ±1% days ≈ 16% a year", () => {
    const c = [100];
    for (let i = 0; i < 20; i++) c.push(c[c.length - 1] * (i % 2 ? 0.99 : 1.01));
    expect(realisedVol(c)).toBeGreaterThan(0.15);
    expect(realisedVol(c)).toBeLessThan(0.17);
  });
});

describe("data parsing", () => {
  test("FINRA Reg SHO line for one symbol", () => {
    const text = "Date|Symbol|ShortVolume|ShortExemptVolume|TotalVolume|Market\n20261208|NVD|5|0|10|Q\n20261208|NVDA|36013379.04|338160|114436565.08|B,Q,N\n";
    expect(parseFinra(text, "NVDA")).toEqual({ short: 36013379.04, total: 114436565.08 });
    expect(parseFinra(text, "AMD")).toBeUndefined();
  });
  test("crypto symbol → OKX swap", () => {
    expect(okxSwap("BTC-USD")).toBe("BTC-USDT-SWAP");
    expect(okxSwap("ETHUSDT")).toBe("ETH-USDT-SWAP");
  });
  test("weekdays back skip weekends", () => {
    expect(weekdaysBack("2026-12-14", 3)).toEqual(["2026-12-14", "2026-12-11", "2026-12-10"]);
  });
});

test("registers the three sf_ tools", () => {
  const names: string[] = [];
  sentimentExtension({ registerTool: (t: any) => names.push(t.name) } as any);
  expect(names).toEqual(["sf_positioning", "sf_options", "sf_mood"]);
});

describe.skipIf(!process.env.TA_LIVE)("live (TA_LIVE=1)", () => {
  const tools: any[] = [];
  sentimentExtension({ registerTool: (t: any) => tools.push(t) } as any);
  const run = async (name: string, p: any) => (await tools.find((t) => t.name === name).execute("t", p)).content[0].text as string;
  test("positioning for a stock", async () => {
    const t = await run("sf_positioning", { symbol: "NVDA" });
    expect(t).toMatch(/做空股数 [\d.]+ 亿/);
    expect(t).toContain("FINRA 每日卖空成交量**（最近");
  }, 60_000);
  test("options for an ETF", async () => {
    const t = await run("sf_options", { symbol: "SPY" });
    expect(t).toMatch(/= \*\*\d+\.\d\d\*\*/);
    expect(t).toMatch(/±[\d.]+（±[\d.]+%）/);
  }, 60_000);
  test("mood with crypto derivatives", async () => {
    const t = await run("sf_mood", { symbol: "BTCUSDT" });
    expect(t).toContain("BTC-USDT-SWAP");
    expect(t).toMatch(/资金费率：当前 -?[\d.]+%/);
  }, 60_000);
});
