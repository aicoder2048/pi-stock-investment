import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { valuationMethod } from "./valuation";
import input from "../../trading/examples/valuation.json";

const now = "2026-07-07T00:00:00Z";
function evaluate(raw: unknown) {
  using db = new Database(":memory:");
  return valuationMethod.prepare(raw, now, db).execute();
}

test("implied EPS growth reconstructs price at every exit multiple and compares aligned growth", () => {
  const report = evaluate(input);
  expect(report.comparison).toBe("comparable");
  expect(report.scenarios).toHaveLength(3);
  for (const { exitPE, impliedGrowth } of report.scenarios) {
    expect((5 * (1 + impliedGrowth) ** 3 * exitPE) / 1.1 ** 3).toBeCloseTo(100, 9);
  }
  expect(report.scenarios[1].impliedGrowth).toBeCloseTo(0.1, 10);
  expect(report.scenarios[1].gap).toBeCloseTo(-0.02, 10);
  expect(report.scenarios[0].impliedGrowth).toBeGreaterThan(report.scenarios[2].impliedGrowth);
  expect(report.price.ref).toBe(input.price.ref);
});

test("unknown and incompatible forecasts leave the growth gap empty", () => {
  const { expectedGrowth, ...base } = input;
  expect(evaluate(base).comparison).toBe("unknown");
  for (const change of [{ years: 4 }, { definition: "adjusted" }, { currency: "EUR" }, { periodEnd: "2026-03-31" }]) {
    const report = evaluate({ ...base, expectedGrowth: { ...expectedGrowth, ...change } });
    expect(report.comparison).toBe("incomparable");
    expect(report.scenarios.every((s) => s.gap === null)).toBeTrue();
  }
});

test("versioned evidence must be available by price time and price must be visible now", () => {
  for (const field of ["eps", "price", "expectedGrowth"] as const) {
    for (const change of [{ version: " " }, { ref: "" }, { availableAt: "2026-07-08T00:00:00Z" }, { unit: "percent" }]) {
      expect(() => evaluate({ ...input, [field]: { ...input[field], ...change } })).toThrow();
    }
  }
  for (const field of ["eps", "expectedGrowth"] as const) {
    expect(() => evaluate({ ...input, [field]: { ...input[field], availableAt: "2026-07-06T21:00:01Z" } })).toThrow();
  }
});

test("invalid P/E inputs never create plausible scenarios", () => {
  for (const change of [
    { value: 0 },
    { value: -1 },
    { value: Infinity },
    { currency: "JPY" },
    { periodEnd: "2026-07-06" },
    { periodEnd: "2026-02-29" },
  ]) {
    expect(() => evaluate({ ...input, eps: { ...input.eps, ...change } })).toThrow();
  }
  for (const change of [
    { years: 0 },
    { years: 2.5 },
    { requiredReturnBps: -10000 },
    { exitPEs: [20, 20] },
    { exitPEs: [0, 20] },
    { exitPEs: [20] },
    { eps: null },
    { price: { ...input.price, value: 0 } },
    { years: 1, exitPEs: [Number.MIN_VALUE, 20] },
  ]) {
    expect(() => evaluate({ ...input, ...change })).toThrow();
  }
});
