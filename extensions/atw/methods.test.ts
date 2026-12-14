import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { runMethod } from "./methods";
import preview from "../../trading/examples/preview.json";
import post from "../../trading/examples/reassess.json";
import check from "../../trading/examples/check.json";
import stress from "../../trading/examples/stress.json";

const before = "2026-07-01T00:00:00Z";
const after = "2026-07-03T00:00:00Z";
const preId = "earnings-preview@1";
const postId = "earnings-reassess@1";
let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
});
afterEach(() => db.close());

test("a delayed filing reuses frozen guidance, missing consensus stays unknown and duplicate delivery is harmless", () => {
  const original = runMethod(db, preId, preview, before);
  const { disclosure, ...calendarOnly } = post;
  expect(runMethod(db, postId, calendarOnly, after).kind).toBe("waiting_data");
  expect(runMethod(db, preId, preview, after)).toEqual(original);
  const result = runMethod(db, postId, post, after);
  expect(result.frozenAt).toBe(before);
  expect(result.changes[0]).toMatchObject({
    verdict: "supported",
    guidance: { delta: 1 },
    consensus: { status: "unknown" },
  });
  expect(result.changes[1]).toMatchObject({ verdict: "insufficient", gap: "missing" });
  expect(runMethod(db, postId, post, "2026-07-04T00:00:00Z")).toEqual(result);
  expect(db.query("SELECT count(*) n FROM method_runs").get()).toEqual({ n: 3 });
  expect(() => runMethod(db, preId, { ...preview, version: "2" }, after)).toThrow("冲突");
  expect(() => runMethod(db, postId, { ...post, consensus: 14 }, after)).toThrow("无效");
  expect(() => runMethod(db, postId, { ...post, disclosure: { ...disclosure, actuals: [] } }, after)).toThrow("冲突");
});

test("reject retrospective freezes, future expectations, early release and mismatched baselines", () => {
  expect(() => runMethod(db, preId, preview, after)).toThrow("补写");
  const h = preview.hypotheses[0];
  const late = { ...h, consensus: { ...h.guidance, availableAt: after } };
  expect(() => runMethod(db, preId, { ...preview, hypotheses: [late] }, before)).toThrow("尚不可用");
  runMethod(db, preId, preview, before);
  expect(() => runMethod(db, postId, post, before)).toThrow("尚不可用");
  const early = { ...post.disclosure, publishedAt: before };
  expect(() => runMethod(db, postId, { ...post, disclosure: early }, after)).toThrow("冻结时间");
  for (const change of [{ caseId: "other" }, { symbol: "ABC" }, { period: "FY26Q1" }]) {
    expect(() => runMethod(db, postId, { ...post, ...change }, after)).toThrow("事前记录");
  }
});

test("revisions keep the original and suppress comparisons across incompatible definitions", () => {
  const h = preview.hypotheses[0];
  runMethod(db, preId, { ...preview, hypotheses: [{ ...h, consensus: h.guidance }] }, before);
  const original = runMethod(db, postId, post, after);
  expect(original.changes[0].consensus.delta).toBe(1);
  const revision = (changes: object, version: string) => {
    const actuals = [{ ...post.disclosure.actuals[0], ...changes }];
    const disclosure = { ...post.disclosure, version, actuals };
    return runMethod(db, postId, { ...post, disclosure }, after).changes[0];
  };
  for (const field of ["currency", "definition", "unit"]) {
    expect(revision({ [field]: "EUR" }, field)).toMatchObject({
      verdict: "insufficient",
      gap: "incomparable",
      consensus: { status: "incomparable" },
    });
  }
  expect(revision({ value: 11 }, "2").verdict).toBe("weakened");
  expect(revision({ value: 9 }, "3").verdict).toBe("refuted");
  expect(runMethod(db, postId, post, after)).toEqual(original);
});

test("same symbol, independent cases and no automatic closure", () => {
  const id = "thesis-check@1";
  expect(runMethod(db, id, check, after).closeCandidate).toBe(check.caseId);
  const other = { ...check, caseId: "long", horizon: "20 sessions", invalidateBelow: 90 };
  expect(runMethod(db, id, other, after)).toMatchObject({ status: "intact", closeCandidate: null });
  expect(() => runMethod(db, id, { ...other, caseId: "late", declaredAt: after }, after)).toThrow("事前声明");
});

test("unknown holdings stop stress, confirmed cash is valid, all proposals share one budget", () => {
  const id = "portfolio-stress@1";
  const { holdings, ...unknown } = stress;
  expect(runMethod(db, id, unknown, after).kind).toBe("waiting_data");
  expect(runMethod(db, id, stress, after)).toMatchObject({ pnlCents: "-12000", remainingCents: "-1000", conflict: true });
  expect(runMethod(db, id, { ...stress, version: "2", holdings: [] }, after).pnlCents).toBe("-2000");
  const p = stress.proposals[0];
  expect(() => runMethod(db, id, { ...stress, proposals: [p, p] }, after)).toThrow("重复");
  expect(() => runMethod(db, id, { ...stress, shockBps: Infinity }, after)).toThrow("无效");
  expect(() => runMethod(db, "portfolio-stress@2", stress, after)).toThrow("已登记");
});

test("valuation registration deduplicates a version, preserves scenario changes and rejects conflicting rewrites", async () => {
  const { default: sample } = await import("../../trading/examples/valuation.json");
  const id = "valuation-expectations@1";
  const now = "2026-07-07T00:00:00Z";
  const first = runMethod(db, id, sample, now);
  expect(runMethod(db, id, sample, now)).toEqual(first);
  expect(() => runMethod(db, id, { ...sample, years: 5 }, now)).toThrow("冲突");
  expect(runMethod(db, id, { ...sample, years: 5, version: "2" }, now).comparison).toBe("incomparable");
  expect(db.query("SELECT count(*) n FROM method_runs").get()).toEqual({ n: 2 });
});
