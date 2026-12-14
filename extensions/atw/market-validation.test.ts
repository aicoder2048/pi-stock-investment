import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toCsv } from "../market-data";
import { validateMarket } from "./market-validation";

const sessions = ["2026-07-02", "2026-07-06", "2026-07-07"];
const feed = { revision: "v1", sessions, closes: { SPY: { "2026-07-02": 100.01, "2026-07-06": 100, "2026-07-07": 100 } } };
let root: string;

function reference(symbol: string, days = sessions) {
  const rows = days.map((date) => ({ date, o: 100, h: 101, l: 99, c: 100, adj: 95, v: 100 }));
  writeFileSync(join(root, "data", symbol + ".csv"), toCsv(rows));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "atw-validator-"));
  mkdirSync(join(root, "data"));
  reference("SPY");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("local SPY sessions define holidays and accept cent rounding within the supplied range", () => {
  reference("SPY", ["2026-07-01", ...sessions, "2026-07-08"]);
  const result = validateMarket(root, feed);
  expect(result).toMatchObject({ ok: true, errors: [], warnings: [], checkedPrices: 3 });
  expect(validateMarket(root, feed)).toEqual(result);
});

test("a shifted horizon, extra day or stale calendar blocks the feed", () => {
  for (const days of [
    [sessions[0], sessions[2]],
    [sessions[0], "2026-07-03", ...sessions.slice(1)],
    [...sessions, "2026-07-08"],
  ]) {
    const result = validateMarket(root, { ...feed, sessions: days, closes: {} });
    expect(result.ok).toBeFalse();
    expect(result.errors.join(" ")).toMatch(/2026-07-(06|03|08)/);
  }
});

test("missing, impossible, duplicated and out of order reference dates fail closed", () => {
  rmSync(join(root, "data", "SPY.csv"));
  expect(validateMarket(root, feed).ok).toBeFalse();
  for (const dates of [[], ["2026-02-30", ...sessions], [sessions[0], ...sessions], [...sessions].reverse()]) {
    reference("SPY", dates);
    expect(validateMarket(root, feed).ok).toBeFalse();
  }
});

test("wrong and adjusted closes are rejected on stocks as well as benchmarks", () => {
  reference("XYZ");
  for (const price of [95, 100.02]) {
    const result = validateMarket(root, { ...feed, closes: { XYZ: { "2026-07-02": price } } });
    expect(result.ok).toBeFalse();
    expect(result.errors[0]).toContain("XYZ");
    if (price === 95) expect(result.errors[0]).toContain("复权");
  }
});

test("gaps, absent reference and possible splits are explicit warnings, never filled in", () => {
  const closes = { XYZ: { "2026-07-02": 100, "2026-07-06": 50 } };
  const result = validateMarket(root, { ...feed, closes });
  expect(result.ok).toBeTrue();
  expect(result.warnings.join(" ")).toContain("2026-07-07");
  expect(result.warnings.join(" ")).toContain("拆股");
  expect(result.warnings.join(" ")).toContain("未核验");
  expect(closes.XYZ).not.toHaveProperty("2026-07-07");
});
