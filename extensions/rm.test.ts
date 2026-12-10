import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import rmExtension, {
  alignCloses,
  beta,
  closeAt,
  corr,
  correlatedClusters,
  gaps,
  histVaR,
  isCrypto,
  maxApprovable,
  maxDrawdown,
  qtyFmt,
  resolvePortfolio,
  sizeAdvice,
  std,
  withProposed,
} from "./rm";
import type { Bar } from "./ta";
import { DEFAULT_LIMITS, type Analysis, type Holding } from "./rm";

const DAY = 86_400_000;
const bar = (t: number, o: number, c: number): Bar => ({ t, o, h: Math.max(o, c), l: Math.min(o, c), c, v: 1 });

describe("statistics", () => {
  test("std is the sample standard deviation", () => {
    expect(std([2, 4, 4, 4, 5, 5, 7, 9])).toBeCloseTo(2.138, 3);
  });

  test("correlation and beta of a scaled series", () => {
    const a = [0.01, -0.02, 0.03, -0.01, 0.02];
    const b = a.map((x) => 2 * x);
    expect(corr(a, b)).toBeCloseTo(1);
    expect(beta(b, a)).toBeCloseTo(2);
    expect(corr(a, a.map((x) => -x))).toBeCloseTo(-1);
  });

  test("historical VaR picks the tail loss and ES averages beyond it", () => {
    const r = Array.from({ length: 100 }, (_, i) => (i - 50) / 1000); // -5% .. +4.9%
    const v = histVaR(r, 0.95);
    expect(v.var).toBeCloseTo(0.046); // 5th worst
    expect(v.es).toBeCloseTo(0.048); // mean of 5 worst
  });

  test("max drawdown", () => {
    expect(maxDrawdown([100, 120, 90, 130, 104])).toBeCloseTo(-0.25);
  });

  test("gaps are open over previous close", () => {
    const g = gaps([bar(0, 100, 100), bar(DAY, 90, 95), bar(2 * DAY, 95, 100)]);
    expect(g[0]).toBeCloseTo(-0.1);
    expect(g[1]).toBeCloseTo(0);
  });
});

describe("sizeAdvice", () => {
  test("stop rule when gaps are small", () => {
    const a = sizeAdvice(100_000, 1, 100, 90, -0.05, 2);
    expect(a.qtyByStop).toBeCloseTo(100);
    expect(a.recommended).toBeCloseTo(100);
  });

  test("gap rule caps size when the worst gap is far beyond the stop", () => {
    // stop $5 away, worst gap -30% = $30 loss per share; 2× $1000 budget -> 66.7 shares
    const a = sizeAdvice(100_000, 1, 100, 95, -0.3, 2);
    expect(a.qtyByStop).toBeCloseTo(200);
    expect(a.qtyByGap).toBeCloseTo(66.67, 1);
    expect(a.recommended).toBeCloseTo(66.67, 1);
  });
});

describe("maxApprovable", () => {
  // Account $100k. OLD: $30k of Technology already held. NEW: proposed Technology buy at $100/share.
  // Returns are small and uncorrelated so VaR and clusters never bind.
  const mk = (symbol: string, sector: string, price: number, quantity: number, stop?: number): Holding => ({
    symbol,
    quantity,
    stop,
    price,
    fx: 1,
    value: price * quantity,
    weight: (price * quantity) / 100_000,
    openRisk: stop === undefined ? NaN : (price - stop) * quantity,
    bars: [],
    info: { name: symbol, currency: "USD", sector },
  });
  const rets = (seed: number) => Array.from({ length: 250 }, (_, t) => 0.001 * Math.sin(t * seed));
  const analysis = (old: Holding, neu: Holding): Analysis => ({
    equity: 100_000,
    holdings: [old, neu],
    dates: [],
    rets: [rets(1), rets(2.7)],
    portRets: [],
    periodsPerYear: 252,
    spyRets: rets(1),
    corrM: [
      [1, 0],
      [0, 1],
    ],
  });

  test("passes the proposed quantity when every limit holds", () => {
    const a = analysis(mk("OLD", "Technology", 100, 100), mk("NEW", "Technology", 100, 50, 95));
    expect(maxApprovable(a, 1, 0, 1, 50, DEFAULT_LIMITS, 5, 1)).toEqual({ qty: 50, binding: [] });
  });

  test("shrinks to the sector limit: 30% held, 40% cap -> 100 shares of $100", () => {
    const a = analysis(mk("OLD", "Technology", 300, 100), mk("NEW", "Technology", 100, 150, 95));
    const r = maxApprovable(a, 1, 0, 1, 150, DEFAULT_LIMITS, 5, 1);
    expect(r.qty).toBe(100);
    expect(r.binding).toContain("max_sector_pct");
  });

  test("a breach that exists before the trade and is not worsened does not block it", () => {
    // OLD alone is 25% (> 20% position cap) in another sector; NEW stays small
    const a = analysis(mk("OLD", "Energy", 250, 100), mk("NEW", "Technology", 100, 50, 95));
    expect(maxApprovable(a, 1, 0, 1, 50, DEFAULT_LIMITS, 5, 1).qty).toBe(50);
  });

  test("never approves more than proposed", () => {
    const a = analysis(mk("OLD", "Energy", 100, 10), mk("NEW", "Technology", 100, 5, 95));
    expect(maxApprovable(a, 1, 0, 1, 5, DEFAULT_LIMITS, 5, 1).qty).toBe(5);
  });

  test("quantity display", () => {
    expect(qtyFmt("NVDA", 120.42)).toBe("120");
    expect(qtyFmt("BTCUSDT", 0.00412)).toBe("0.0041");
  });
});

describe("portfolio helpers", () => {
  test("crypto symbols", () => {
    expect(isCrypto("BTCUSDT")).toBe(true);
    expect(isCrypto("NVDA")).toBe(false);
    expect(isCrypto("0700.HK")).toBe(false);
  });

  test("alignCloses keeps only shared dates", () => {
    const a = [bar(0, 1, 1), bar(DAY, 1, 2), bar(2 * DAY, 1, 3)];
    const b = [bar(DAY, 1, 20), bar(2 * DAY, 1, 30), bar(3 * DAY, 1, 40)];
    const { dates, closes } = alignCloses([a, b]);
    expect(dates.length).toBe(2);
    expect(closes).toEqual([[2, 3], [20, 30]]);
  });

  test("correlated clusters chain through pairs above the threshold", () => {
    const c = [
      [1, 0.8, 0.1, 0.2],
      [0.8, 1, 0.75, 0.1],
      [0.1, 0.75, 1, 0.0],
      [0.2, 0.1, 0.0, 1],
    ];
    expect(correlatedClusters(["A", "B", "C", "D"], c)).toEqual([["A", "B", "C"]]);
  });

  test("withProposed adds a new position or merges into an existing one", () => {
    const pos = [{ symbol: "AAPL", quantity: 10, stop: 100 }];
    expect(withProposed(pos, { symbol: "nvda", side: "long", quantity: 5, stop: 90 })).toEqual([
      ...pos,
      { symbol: "NVDA", quantity: 5, cost: undefined, stop: 90 },
    ]);
    expect(withProposed(pos, { symbol: "AAPL", side: "long", quantity: 5 })[0].quantity).toBe(15);
    expect(withProposed(pos, { symbol: "AAPL", side: "short", quantity: 4 })[0].quantity).toBe(6);
  });

  test("closeAt returns the last close on or before the date, NaN before history", () => {
    const d = Date.parse("2020-03-20");
    const bars = [bar(d, 1, 10), bar(d + DAY, 1, 11), bar(d + 4 * DAY, 1, 12)];
    expect(closeAt(bars, "2020-03-23")).toBe(11);
    expect(Number.isNaN(closeAt(bars, "2020-01-01"))).toBe(true);
  });
});

describe("resolvePortfolio", () => {
  const dir = mkdtempSync(join(tmpdir(), "rm-test-"));

  test("arguments win over the file", () => {
    const pf = resolvePortfolio({ account: 50_000, positions: [{ symbol: "btcusdt", quantity: 0.3 }] }, dir);
    expect(pf.equity).toBe(50_000);
    expect(pf.positions[0].symbol).toBe("BTCUSDT");
  });

  test("reads portfolio.json, including limits", () => {
    writeFileSync(join(dir, "portfolio.json"), JSON.stringify({ account_equity: 80_000, positions: [{ symbol: "SPY", quantity: 10 }], limits: { max_sector_pct: 35 } }));
    const pf = resolvePortfolio({}, dir);
    expect(pf.equity).toBe(80_000);
    expect(pf.limits.max_sector_pct).toBe(35);
  });

  test("clear errors for missing account or file", () => {
    expect(() => resolvePortfolio({ positions: [{ symbol: "SPY", quantity: 1 }] }, dir)).toThrow(/account/);
    expect(() => resolvePortfolio({}, join(dir, "nowhere"))).toThrow(/portfolio.json/);
  });
});

describe("registration", () => {
  test("registers the three rm_ tools", () => {
    const names: string[] = [];
    rmExtension({ registerTool: (t: { name: string }) => names.push(t.name) } as any);
    expect(names).toEqual(["rm_position_risk", "rm_portfolio_risk", "rm_stress_test"]);
  });
});

describe.skipIf(!process.env.TA_LIVE)("live (TA_LIVE=1)", () => {
  const tools: any[] = [];
  rmExtension({ registerTool: (t: any) => tools.push(t) } as any);
  const run = async (name: string, params: object) =>
    (await tools.find((t) => t.name === name).execute("x", params, undefined, undefined, { cwd: process.cwd() })).content[0].text as string;
  const positions = [
    { symbol: "AAPL", quantity: 20, stop: 300 },
    { symbol: "BTCUSDT", quantity: 0.1, stop: 40000 },
  ];

  test("position risk", async () => {
    const t = await run("rm_position_risk", { symbol: "NVDA", side: "long", stop: 110, account: 100_000 });
    expect(t).toContain("建议（取较小者）");
    expect(t).toContain("跳空风险");
  }, 60_000);

  test("portfolio risk with a proposed trade", async () => {
    const t = await run("rm_portfolio_risk", { account: 100_000, positions, proposed: { symbol: "NVDA", side: "long", quantity: 50, stop: 110 } });
    expect(t).toContain("限额检查（交易后）");
    expect(t).not.toContain("NaN");
  }, 60_000);

  test("stress test", async () => {
    const t = await run("rm_stress_test", { account: 100_000, positions });
    expect(t).toContain("2020 新冠崩盘");
    expect(t).not.toContain("NaN");
  }, 120_000);
});
