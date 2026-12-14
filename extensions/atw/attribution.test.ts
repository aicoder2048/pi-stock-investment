import { expect, test } from "bun:test";
import { attribute } from "./attribution";

const score = { close: 100, price: 110, directional: 0.1, benchmark: 0.04, excess: 0.06 };
const draft = { entry: 102, side: "long", quantity: 10 };
const approved = { action: "approve", draft, risk: { maxApprovedQuantity: 8 }, quantity: 5 };

test("long return separates market and selection before entry and both sizing decisions", () => {
  const a = attribute("long", score, approved);
  expect(a).toMatchObject({ market: 0.04, selection: 0.06, directional: 0.1, reason: null });
  const s = a.scenario!;
  expect(s.entryEffect).toBeCloseTo(-0.02);
  expect(s.riskSizing).toBeCloseTo(-0.016);
  expect(s.chairSizing).toBeCloseTo(-0.024);
  expect(s.total).toBeCloseTo(0.04);
  expect(a.market + a.selection + s.entryEffect + s.riskSizing + s.chairSizing).toBeCloseTo(s.total, 12);
});

test("a losing short signs the benchmark once and benefits from reduced exposure", () => {
  const a = attribute(
    "short",
    { ...score, directional: -0.1, excess: -0.06 },
    {
      ...approved,
      draft: { ...draft, side: "short" },
    },
  );
  expect(a.market).toBe(-0.04);
  expect(a.selection).toBe(-0.06);
  const s = a.scenario!;
  expect(s.entryEffect).toBeCloseTo(0.02);
  expect(s.riskSizing).toBeCloseTo(0.016);
  expect(s.chairSizing).toBeCloseTo(0.024);
  expect(s.total).toBeCloseTo(-0.04);
  expect(a.market + a.selection + s.entryEffect + s.riskSizing + s.chairSizing).toBeCloseTo(s.total, 12);
});

test("a loose cap cannot increase draft exposure", () => {
  const a = attribute("long", score, { ...approved, quantity: 10, risk: { maxApprovedQuantity: 15 } });
  expect(a.scenario?.riskSizing).toBeCloseTo(0);
  expect(a.scenario?.chairSizing).toBeCloseTo(0);
  expect(a.scenario?.total).toBeCloseTo(0.08);
});

test("unusable decision evidence preserves the thesis without simulating a position", () => {
  for (const decision of [
    null,
    {},
    { ...approved, action: "defer" },
    { ...approved, risk: {} },
    { ...approved, quantity: 9 },
    { ...approved, quantity: 11, risk: { maxApprovedQuantity: 12 } },
    { ...approved, quantity: NaN },
    { ...approved, quantity: -1 },
    { ...approved, quantity: 0 },
    { ...approved, draft: { ...draft, side: "short" } },
    { ...approved, draft: { ...draft, entry: Infinity } },
    { ...approved, risk: { maxApprovedQuantity: Infinity } },
  ]) {
    const a = attribute("long", score, decision);
    expect(a).toMatchObject({ market: 0.04, selection: 0.06, directional: 0.1, scenario: null });
    expect(a.reason).toBeTruthy();
  }
  expect(attribute(null, score, approved).scenario).toBeNull();
  expect(attribute("long", { ...score, price: 120 }, approved).scenario).toBeNull();
  expect(attribute("long", { ...score, close: 0 }, approved).scenario).toBeNull();
});
