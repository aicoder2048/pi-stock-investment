import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import taExtension, {
  type Bar,
  atrTierStop,
  ema,
  evalTrade,
  findDivergences,
  histTroughs,
  parseBarsFile,
  resample,
  rsi,
  sma,
  supertrend,
  volumeProfile,
  isFormingBar,
} from "./ta";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Deterministic pseudo-random walk with trend phases, 4h bars. */
function makeBars(n: number, seed = 7): Bar[] {
  let x = seed;
  const rnd = () => {
    x = (x * 1103515245 + 12345) % 2 ** 31;
    return x / 2 ** 31;
  };
  const bars: Bar[] = [];
  let price = 100;
  for (let i = 0; i < n; i++) {
    const drift = Math.sin(i / 60) * 0.004;
    const o = price;
    const c = o * (1 + drift + (rnd() - 0.5) * 0.02);
    const h = Math.max(o, c) * (1 + rnd() * 0.01);
    const l = Math.min(o, c) * (1 - rnd() * 0.01);
    bars.push({ t: Date.UTC(2024, 0, 1) + i * 4 * 3600_000, o, h, l, c, v: 1000 + rnd() * 1000 });
    price = c;
  }
  return bars;
}

function writeCsv(bars: Bar[]): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), "ta-test-"));
  const file = join(dir, "bars.csv");
  const rows = bars.map((b) => [new Date(b.t).toISOString(), b.o, b.h, b.l, b.c, b.v].join(","));
  writeFileSync(file, ["time,open,high,low,close,volume", ...rows].join("\n"));
  return { dir, file };
}

// ---------------------------------------------------------------------------
// Math primitives
// ---------------------------------------------------------------------------

describe("moving averages", () => {
  test("sma of 1..5 with length 3", () => {
    expect(sma([1, 2, 3, 4, 5], 3).slice(2)).toEqual([2, 3, 4]);
  });

  test("ema is seeded with the sma of the first window", () => {
    const e = ema([1, 2, 3, 4, 5], 3);
    expect(Number.isNaN(e[1])).toBe(true);
    expect(e[2]).toBe(2);
    expect(e[3]).toBeCloseTo(0.5 * 4 + 0.5 * 2);
  });
});

describe("rsi", () => {
  test("only rising closes gives 100", () => {
    const r = rsi(Array.from({ length: 30 }, (_, i) => i + 1), 14);
    expect(r[29]).toBe(100);
  });

  test("stays within 0..100", () => {
    const r = rsi(makeBars(300).map((b) => b.c)).filter(Number.isFinite);
    expect(Math.min(...r)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...r)).toBeLessThanOrEqual(100);
  });
});

describe("atrTierStop", () => {
  const bar: Bar = { t: 0, o: 100, h: 101, l: 99, c: 100.5, v: 1 };

  test("range below 1 ATR → 1 ATR stop under the low", () => {
    expect(atrTierStop(bar, 4, 1)).toEqual({ ratio: 0.5, mult: 1, stop: 95 });
  });

  test("range between 1 and 2 ATR → 2 ATR", () => {
    expect(atrTierStop(bar, 1.5, 1).mult).toBe(2);
  });

  test("range above 2 ATR → 3 ATR, short stop above the high", () => {
    const st = atrTierStop(bar, 0.5, -1);
    expect(st.mult).toBe(3);
    expect(st.stop).toBe(102.5);
  });
});

describe("evalTrade", () => {
  const bars: Bar[] = [
    { t: 0, o: 10, h: 11, l: 9.5, c: 10.5, v: 1 },
    { t: 1, o: 10.5, h: 12.1, l: 10, c: 12, v: 1 },
  ];

  test("long hits target first", () => {
    expect(evalTrade(bars, 0, 1, 9, 12).outcome).toBe("win");
  });

  test("a bar touching both stop and target counts as a loss", () => {
    expect(evalTrade(bars, 0, 1, 9.6, 10.9).outcome).toBe("loss");
  });

  test("open when nothing is hit", () => {
    expect(evalTrade(bars, 0, 1, 5, 20).outcome).toBe("open");
  });
});

describe("MACD histogram divergence", () => {
  // Three troughs below zero, each shallower, while price makes lower lows.
  const hist = [0, -1, -3, -5, -6, -10, -8, -6, -4, -5, -6, -7, -5, -3, -2, -3, -3.5, -4, -3, -2, -1];
  const lows = [100, 99, 98, 97, 96, 95, 96, 97, 97, 96, 95, 94, 95, 96, 96, 95, 94, 93, 94, 95, 96];
  const highs = lows.map((x) => x + 2);

  test("finds the three troughs", () => {
    const tr = histTroughs(hist, lows, highs, 1, 3);
    expect(tr.map((t) => t.idx)).toEqual([5, 11, 17]);
    expect(tr[0].confirm).toBe(7);
  });

  test("chains them into a double then a triple divergence", () => {
    const d = findDivergences(histTroughs(hist, lows, highs, 1, 3), 0.2, 50);
    expect(d.map((x) => x.kind)).toEqual(["double", "triple"]);
    expect(d[1].confirm).toBe(19);
  });

  test("a trough that is not clearly shallower is skipped, not chained", () => {
    // depths 10 → 7 → 4 with a 50% rule: 7 is skipped, 4 chains to 10
    const d = findDivergences(histTroughs(hist, lows, highs, 1, 3), 0.5, 50);
    expect(d.length).toBe(1);
    expect(d[0].kind).toBe("double");
    expect(d[0].troughs.map((t) => t.idx)).toEqual([5, 17]);
  });
});

describe("other primitives", () => {
  test("resample 4h → 1d keeps OHLC semantics", () => {
    const day = resample(makeBars(12), 24 * 3600_000);
    expect(day.length).toBe(2);
    expect(day[0].o).toBe(makeBars(12)[0].o);
    expect(day[0].c).toBe(makeBars(12)[5].c);
  });

  test("volume profile POC sits where volume concentrates", () => {
    const bars: Bar[] = [
      { t: 0, o: 10, h: 11, l: 10, c: 11, v: 1000 },
      { t: 1, o: 11, h: 20, l: 11, c: 20, v: 10 },
    ];
    const vp = volumeProfile(bars, 10);
    expect(vp.poc).toBeGreaterThan(10);
    expect(vp.poc).toBeLessThan(12);
  });

  test("supertrend is bullish in a steady uptrend", () => {
    const bars = Array.from({ length: 100 }, (_, i) => ({ t: i, o: 100 + i, h: 101.5 + i, l: 99.5 + i, c: 101 + i, v: 1 }));
    expect(supertrend(bars, 10, 3).trend[99]).toBe(1);
  });

  test("parseBarsFile reads CSV with an ISO time column", () => {
    const { file } = writeCsv(makeBars(3));
    const text = require("node:fs").readFileSync(file, "utf8");
    const bars = parseBarsFile(text, file);
    expect(bars.length).toBe(3);
    expect(bars[0].t).toBe(Date.UTC(2024, 0, 1));
  });
});

// ---------------------------------------------------------------------------
// Registration + execution through a fake pi
// ---------------------------------------------------------------------------

type Registered = { name: string; execute: (...a: any[]) => Promise<{ content: { text: string }[] }> };

function registerAll(): Registered[] {
  const tools: Registered[] = [];
  taExtension({ registerTool: (t: Registered) => tools.push(t) } as any);
  return tools;
}

describe("extension registration", () => {
  const tools = registerAll();

  test("registers 33 uniquely named ta_ tools", () => {
    const names = tools.map((t) => t.name);
    expect(names.length).toBe(33);
    expect(new Set(names).size).toBe(33);
    for (const n of names) expect(n).toMatch(/^ta_[a-z0-9_]+$/);
  });

  test("every tool runs on a local CSV file", async () => {
    const bars = makeBars(2500);
    const { dir, file } = writeCsv(bars);
    for (const t of tools) {
      const params: Record<string, unknown> = { file, limit: 2500 };
      const res = await t.execute("id", params, undefined, undefined, { cwd: dir });
      const text = res.content[0].text;
      expect(text.length).toBeGreaterThan(50);
      expect(text).not.toContain("NaN");
    }
  });

  test("a missing symbol and file is a descriptive error", async () => {
    const rsiTool = tools.find((t) => t.name === "ta_rsi")!;
    await expect(rsiTool.execute("id", {}, undefined, undefined, { cwd: "/" })).rejects.toThrow(/symbol/);
  });

  test("too few bars is an error, not a number", async () => {
    const { dir, file } = writeCsv(makeBars(300));
    const vegas = tools.find((t) => t.name === "ta_vegas_tunnel")!;
    await expect(vegas.execute("id", { file }, undefined, undefined, { cwd: dir })).rejects.toThrow(/至少需要/);
  });
});

// ---------------------------------------------------------------------------
// Live data (opt-in: TA_LIVE=1 bun test)
// ---------------------------------------------------------------------------

describe.if(process.env.TA_LIVE === "1")("live data", () => {
  const tools = registerAll();
  const run = (name: string, params: Record<string, unknown>) =>
    tools.find((t) => t.name === name)!.execute("id", params, undefined, undefined, { cwd: process.cwd() }).then((r) => r.content[0].text);

  test("Binance BTCUSDT 4h, paginated past 1000 bars", async () => {
    const text = await run("ta_vegas_tunnel", { symbol: "BTCUSDT", interval: "4h", limit: 2000 });
    expect(text).toContain("2000 根已收盘K线");
  }, 60_000);

  test("Yahoo NVDA 1d", async () => {
    const text = await run("ta_rsi", { symbol: "NVDA", interval: "1d" });
    expect(text).toContain("NVDA · yahoo");
  }, 60_000);

  test("ADX strategy loads the 4h higher timeframe", async () => {
    const text = await run("ta_adx_trend", { symbol: "BTCUSDT", interval: "1h" });
    expect(text).toContain("4h SMA200");
  }, 60_000);
});

describe("isFormingBar (Yahoo)", () => {
  const H = 3_600_000;
  const D = 24 * H;
  // Wednesday 2026-12-09 session: 14:30Z – 21:00Z
  const open = Date.parse("2026-12-09T14:30:00Z");
  const close = Date.parse("2026-12-09T21:00:00Z");
  const yesterday = Date.parse("2026-12-08T14:30:00Z");

  test("before the open, yesterday's daily bar is complete", () => {
    expect(isFormingBar(yesterday, D, Date.parse("2026-12-09T11:00:00Z"), open, close)).toBe(false);
  });
  test("during the session, today's daily bar is forming", () => {
    expect(isFormingBar(open, D, Date.parse("2026-12-09T16:00:00Z"), open, close)).toBe(true);
  });
  test("after the close, today's daily bar is complete", () => {
    expect(isFormingBar(open, D, Date.parse("2026-12-09T22:00:00Z"), open, close)).toBe(false);
  });
  test("this week's weekly bar is forming mid-week, before the open", () => {
    expect(isFormingBar(Date.parse("2026-12-07T14:30:00Z"), 7 * D, Date.parse("2026-12-09T11:00:00Z"), open, close)).toBe(true);
  });
  test("an intraday bar from yesterday is complete before the open", () => {
    expect(isFormingBar(Date.parse("2026-12-08T20:30:00Z"), H, Date.parse("2026-12-09T11:00:00Z"), open, close)).toBe(false);
  });
});
