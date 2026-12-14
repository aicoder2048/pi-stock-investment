import { expect, test } from "bun:test";
import { defaultRules, simulate } from "./bt";
import { markEquity } from "./bt-equity";
import type { Bar } from "./ta";

function sample(tail: number[][]): Bar[] {
  // The first signal at 30 has ATR 2. From an entry at 100 the stop is 3 away.
  const flat = Array.from({ length: 31 }, () => [100, 101, 99, 100]);
  return [...flat, ...tail].map(([o, h, l, c], t) => ({ t, o, h, l, c, v: 10 }));
}

test("marks through a gap exit, stays flat, then includes a second unfinished long", () => {
  const bars = sample([
    [100, 104, 99, 103],
    [94, 101, 92, 100],
    [100, 101, 99, 100],
    [100, 101, 99, 100],
    [100, 103, 99, 102],
  ]);
  const rules = { ...defaultRules("breakout", 1, false), costPct: 0 };
  const sim = simulate(bars, [30, 33], rules);
  const equity = markEquity(bars, sim, rules, 30);
  expect(equity.curve.slice(0, 5)).toEqual([0, 1, -2, -2, -2]);
  expect(equity.maxDrawdownR).toBe(3);
  expect(equity.openR).toBeCloseTo(2 / (100 - sim.open!.stop));
  expect(equity.totalR).toBeCloseTo(-2 + equity.openR);
  expect(equity.heldBars).toBe(4);
  expect(equity.maxNotionalPct).toBeCloseTo(100 / 3);
});

test("short marks deduct both fees once, including a loss from initial equity", () => {
  const bars = sample([[100, 102, 99, 101], [101, 102, 96, 97]]);
  const rules = { ...defaultRules("breakout", -1, false), costPct: 0.1 };
  const equity = markEquity(bars, simulate(bars, [30], rules), rules, 30);
  expect(equity.curve[1]).toBeCloseTo((-1 - 0.201) / 3);
  expect(equity.maxDrawdownR).toBeCloseTo(1.201 / 3);
  expect(equity.totalR).toBeCloseTo((3 - 0.197) / 3);
  expect(equity.openR).toBe(equity.totalR);
});

test("uses a same-bar actual fill including fees even if the close differs", () => {
  const bars = sample([[100, 107, 98, 101]]);
  const rules = { ...defaultRules("breakout", 1, false), costPct: 0.1 };
  const equity = markEquity(bars, simulate(bars, [30], rules), rules, 30);
  expect(equity.totalR).toBeCloseTo((6 - 0.206) / 3);
  expect(equity.openR).toBe(0);
  expect(equity.heldBars).toBe(1);
});

test("pending signals without an entry leave equity flat", () => {
  const bars = sample([]);
  const rules = defaultRules("breakout", 1, false);
  expect(markEquity(bars, simulate(bars, [30], rules), rules, 29)).toEqual({
    curve: [0, 0], totalR: 0, maxDrawdownR: 0, openR: 0, heldBars: 0, maxNotionalPct: 0,
  });
});
