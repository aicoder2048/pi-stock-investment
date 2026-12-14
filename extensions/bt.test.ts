import { describe, expect, test } from "bun:test";
import type { Bar } from "./ta";
import btExtension, { backtest, defaultRules, describeRules, formatBacktest, type Rules, signalBars, simulate, STRATEGIES, stats, type Strategy, type Trade, verdict } from "./bt";

const DAY = 86_400_000;
const T0 = Date.UTC(2020, 0, 1);

/** Bars from [o, h, l, c] tuples. */
function mk(rows: [number, number, number, number][]): Bar[] {
  return rows.map(([o, h, l, c], i) => ({ t: T0 + i * DAY, o, h, l, c, v: 1000 }));
}

/** 30 flat bars (ATR settles at 2), then the given rows. */
function withFlat(rows: [number, number, number, number][]): Bar[] {
  const flat: [number, number, number, number][] = Array.from({ length: 30 }, () => [100, 101, 99, 100]);
  return mk([...flat, ...rows]);
}

/** Deterministic random walk, for property tests. */
function walk(n: number, seed = 7): Bar[] {
  let x = seed;
  const rnd = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648);
  const bars: Bar[] = [];
  let c = 100;
  for (let i = 0; i < n; i++) {
    const o = c * (1 + (rnd() - 0.5) * 0.02);
    c = o * (1 + (rnd() - 0.5) * 0.06);
    const h = Math.max(o, c) * (1 + rnd() * 0.02);
    const l = Math.min(o, c) * (1 - rnd() * 0.02);
    bars.push({ t: T0 + i * DAY, o, h, l, c, v: 1000 });
  }
  return bars;
}

const rules = (over: Partial<Rules> = {}): Rules => ({ ...defaultRules("breakout", 1, false), costPct: 0, ...over });

describe("simulate: fills", () => {
  // Signal on bar 30 (index of the first extra row). Its low is 99 and ATR(14) is 2,
  // so the stop is 99 − 1 × 2 = 97. Entry is bar 31's open (100): risk 3, 2R target 106.
  test("normal stop fills at the stop price: −1R", () => {
    const bars = withFlat([[100, 101, 99, 100], [100, 101, 99, 100], [99, 100, 96, 97]]);
    const r = simulate(bars, [30], rules());
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0]).toMatchObject({ entry: 100, stop: 97, exit: 97, reason: "止损" });
    expect(r.trades[0].r).toBeCloseTo(-1);
  });

  test("a gap through the stop fills at the open, worse than −1R", () => {
    const bars = withFlat([[100, 101, 99, 100], [100, 101, 99, 100], [94, 95, 93, 94]]);
    const t = simulate(bars, [30], rules()).trades[0];
    expect(t).toMatchObject({ exit: 94, reason: "跳空止损" });
    expect(t.r).toBeCloseTo(-2);
  });

  test("target fills at the target price: +2R", () => {
    const bars = withFlat([[100, 101, 99, 100], [100, 101, 99, 100], [101, 107, 100, 106]]);
    const t = simulate(bars, [30], rules()).trades[0];
    expect(t).toMatchObject({ exit: 106, reason: "止盈" });
    expect(t.r).toBeCloseTo(2);
  });

  for (const side of [1, -1] as const) {
    test(`opening target gap precedes a later stop touch (side ${side})`, () => {
      const open = side === 1 ? 108 : 92;
      const bars = withFlat([[100, 101, 99, 100], [100, 101, 99, 100], [open, 110, 90, 100]]);
      const t = simulate(bars, [30], rules({ side })).trades[0];
      expect(t).toMatchObject({ exit: open, reason: "跳空止盈" });
      expect(t.r).toBeCloseTo(8 / 3);
    });
  }

  test("a bar touching both stop and target counts as a stop", () => {
    const bars = withFlat([[100, 101, 99, 100], [100, 101, 99, 100], [100, 110, 90, 100]]);
    expect(simulate(bars, [30], rules()).trades[0].reason).toBe("止损");
  });

  test("costs come off each trade", () => {
    const bars = withFlat([[100, 101, 99, 100], [100, 101, 99, 100], [101, 107, 100, 106]]);
    const t = simulate(bars, [30], rules({ costPct: 0.1 })).trades[0];
    expect(t.r).toBeCloseTo((6 - 0.001 * (100 + 106)) / 3);
  });

  test("time stop exits at the close", () => {
    const bars = withFlat([[100, 101, 99, 100], [100, 101, 99, 100], [100, 101, 99, 101]]);
    const t = simulate(bars, [30], rules({ maxHold: 2 })).trades[0];
    expect(t).toMatchObject({ exit: 101, reason: "时间止损", exitIdx: 32 });
  });

  test("a signal on the last bar is pending, not traded", () => {
    const bars = withFlat([[100, 101, 99, 100]]);
    const r = simulate(bars, [30], rules());
    expect(r.trades).toHaveLength(0);
    expect(r.pending).toBe(true);
  });

  test("a trade still open at the end is reported but not counted", () => {
    const bars = withFlat([[100, 101, 99, 100], [100, 101, 99, 100]]);
    const r = simulate(bars, [30], rules());
    expect(r.trades).toHaveLength(0);
    expect(r.open).toMatchObject({ entry: 100, stop: 97 });
  });

  test("short side mirrors long", () => {
    // stop = high 101 + 2 = 103, entry 100, risk 3, target 94
    const bars = withFlat([[100, 101, 99, 100], [100, 101, 99, 100], [99, 100, 93, 94]]);
    const t = simulate(bars, [30], rules({ side: -1 })).trades[0];
    expect(t).toMatchObject({ stop: 103, target: 94, exit: 94, reason: "止盈" });
    expect(t.r).toBeCloseTo(2);
  });

  test("only one position at a time", () => {
    const bars = withFlat([[100, 101, 99, 100], [100, 101, 99, 100], [100, 101, 99, 100], [101, 107, 100, 106]]);
    const r = simulate(bars, [30, 31], rules());
    expect(r.trades).toHaveLength(1);
  });
});

describe("no look-ahead", () => {
  const bars = walk(1500);
  for (const strategy of Object.keys(STRATEGIES) as Strategy[]) {
    for (const side of [1, -1] as const) {
      test(`${strategy} ${side === 1 ? "long" : "short"}: cutting the data later never changes earlier trades`, () => {
        const r = defaultRules(strategy, side, false);
        const full = simulate(bars, signalBars(bars, r), r).trades;
        expect(full.length).toBeGreaterThan(0);
        for (const k of [400, 800, 1200]) {
          const cut = bars.slice(0, k);
          const part = simulate(cut, signalBars(cut, r), r).trades;
          const closed = (ts: Trade[]) => ts.filter((t) => t.exitIdx < k - 1);
          expect(closed(part)).toEqual(closed(full));
        }
      });
    }
  }
});

describe("stats and verdict", () => {
  const tr = (r: number) => ({ r }) as Trade;
  test("win rate, average, drawdown and losing streak", () => {
    const s = stats([tr(2), tr(-1), tr(-1), tr(-1), tr(2), tr(-1)]);
    expect(s).toMatchObject({ n: 6, totalR: 0, maxDrawdownR: 3, maxLosingStreak: 3 });
    expect(s.winRate).toBeCloseTo(1 / 3);
    expect(s.profitFactor).toBeCloseTo(1);
  });

  const s = (n: number, avgR: number) => ({ n, avgR }) as any;
  test("fewer than 30 trades is 样本不足, whatever the result", () => {
    expect(verdict(s(29, 1), s(10, 1), 9).verdict).toBe("样本不足");
  });
  test("non-positive average is 样本均值非正", () => {
    expect(verdict(s(40, -0.1), s(10, 1), 9).verdict).toBe("样本均值非正");
  });
  test("positive, recent positive and robust is 样本表现为正", () => {
    expect(verdict(s(40, 0.2), s(12, 0.1), 7).verdict).toBe("样本表现为正");
  });
  test("positive but fragile or fading is 表现不稳", () => {
    expect(verdict(s(40, 0.2), s(12, -0.1), 9).verdict).toBe("表现不稳");
    expect(verdict(s(40, 0.2), s(12, 0.1), 6).verdict).toBe("表现不稳");
  });
});

describe("report", () => {
  test("full backtest report has rules, results, grid, trades and verdict", () => {
    const bars = walk(1500);
    const r = defaultRules("supertrend", 1, false);
    const b = backtest(bars, r);
    expect(b.grid).toHaveLength(9);
    const text = formatBacktest(b, bars, { symbol: "TEST", interval: "1d", source: "file" });
    for (const k of ["规则（固定", "最近 30%", "参数微调", "按年", "最近", "机械判定", "最长连亏"]) expect(text).toContain(k);
  });

  test("divergence strategy uses ta_banshen_macd's 1.1R exit by default", () => {
    expect(defaultRules("macd_divergence", 1, false).targetR).toBe(1.1);
    expect(describeRules(defaultRules("macd_divergence", 1, true))).toContain("1.1R");
  });

  test("registers one tool, bt_backtest", () => {
    const tools: any[] = [];
    btExtension({ registerTool: (t: any) => tools.push(t) } as any);
    expect(tools.map((t) => t.name)).toEqual(["bt_backtest"]);
  });
});

test("one recent winner cannot establish a positive result", () => {
  expect(verdict(stats(Array(40).fill({ r: 1 })), stats([{ r: 1 } as Trade]), 9).verdict).toBe("样本不足");
});

test("parameter sensitivity cannot count sparse cells as evidence", () => {
  const b = backtest(walk(300), rules({ maxHold: 2 }));
  expect(b.grid.some(g => g.n < 30 && g.avgR > 0)).toBe(true);
  expect(b.gridPositive).toBe(b.grid.filter(g => g.n >= 30 && g.avgR > 0).length);
});

test("double cost uses the same trades with a second round of fees", () => {
  const bars = walk(500);
  const b = backtest(bars, rules({ costPct: 0.1 }));
  expect(b.doubleCost).toEqual(expect.objectContaining({ n: b.all.n }));
  expect(b.doubleCost.totalR).toBeCloseTo(backtest(bars, rules({ costPct: 0.2 })).all.totalR);
  expect(b.doubleCost.totalR).toBeLessThan(b.all.totalR);
});

test("reserved window reuses indicators without carrying earlier signals or trades", () => {
  const bars = walk(1000);
  const r = rules();
  const start = 500;
  const b = backtest(bars, r, start);
  const eligible = signalBars(bars, r).filter(i => i >= start);
  expect(b.sim).toEqual(simulate(bars, eligible, r));
  expect(b.sim.trades.length).toBeGreaterThan(0);
  expect(b.start).toBe(start);
  expect(b.grid[4].n).toBe(b.all.n);
});

describe("entry timing control", () => {
  test("flat and always-on schedules have no timing comparison", () => {
    expect(backtest(withFlat(Array(80).fill([100, 101, 99, 100])), rules()).timing).toBeNull();
    const rising = mk(Array.from({length: 100}, (_, i) => [100+i, 101+i, 99+i, 101+i]));
    expect(backtest(rising, rules()).timing).toBeNull();
  });

  test("each possible alternative entry in a small window gets the same stop, fees and horizon", () => {
    const bars = withFlat([[100,101,99,100], [100,104,99,103], [103,104,101,102], [102,103,98,100], [100,101,97,99]]);
    const r = rules({ maxHold: 1, costPct: 0.1 });
    const b = backtest(bars, r, 30);
    expect(b.sim.trades.map(t => t.signal)).toEqual([31]);
    const results = [32,33,30].map(i => simulate(bars, [i], r).trades[0].r);
    expect(b.timing?.controls.map(t => t.totalR)).toEqual(results);
    expect(b.timing?.medianR).toBe([...results].sort((a,b) => a-b)[1]);
    expect(b.timing?.betterCount).toBe(results.filter(x => b.all.totalR > x).length);
  });

  test("large windows produce 199 deterministic shifts and count open trades at the final close", () => {
    const bars = walk(1200);
    const r = rules();
    const b = backtest(bars, r, 300);
    expect(b.timing?.controls.length).toBe(199);
    expect(b.timing).toEqual(backtest(bars, r, 300).timing);
    expect(new Set(b.timing?.controls.map(c => c.offset)).size).toBe(199);
    expect(b.timing?.controls.some(c => c.open)).toBe(true);
    expect(b.equity.curve.length).toBe(900);
    expect(b.equity.totalR).toBeCloseTo(b.all.totalR + b.equity.openR);
  });
});
