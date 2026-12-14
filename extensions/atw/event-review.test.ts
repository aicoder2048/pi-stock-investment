import { expect, test } from "bun:test";
import type { Snapshot, Submission } from "./contracts";
import { createAssess } from "./assess";
import { Ledger } from "./ledger";

const day = "2026-07-06";
const now = Date.parse(day + "T15:00:00Z");
const snapshot: Snapshot = {
  day: "2026-07-02",
  asOf: new Date(now).toISOString(),
  validUntil: new Date(now + 3600_000).toISOString(),
  close: 100,
  benchmarkClose: 300,
  portfolioHash: "b".repeat(64),
  policy: { currency: "USD", maxRisk: 60, sides: ["long"] },
};
const detail = "XYZ 国会听证报道（待核实）";
const current = (s: Submission) => s.snapshot;
const decision = async () => ({ kind: "decision", action: "defer", quantity: 0, reason: "继续观察" }) as const;
async function watch(ledger: Ledger, requestId = "watch", expires = day) {
  const { caseId, runId } = ledger.submit({
    requestId,
    symbol: "XYZ",
    benchmark: "SPY",
    model: "test/model",
    question: "原假设还成立吗？",
    direction: null,
    rules: [{ below: 95, expires }],
    snapshot,
  });
  const { decisionId } = await ledger.resume(runId, decision, current);
  return { caseId, id: decisionId! };
}

test("event review is once per symbol and ET day, keeps watches and requires news even with holdings", async () => {
  const ledger = new Ledger(":memory:", () => now);
  using db = ledger.db;
  const { caseId, id } = await watch(ledger);
  const other = await watch(ledger, "other");
  const before = ledger.show(caseId);
  const run = ledger.eventReview(id, day, detail, snapshot)!;
  expect(ledger.eventReview(other.id, day, "另一则消息", snapshot)).toBeNull();
  expect(db.query("SELECT detail FROM event_reviews").all()).toEqual([{ detail }]);
  const calls: string[] = [];
  const assess = createAssess(".", async (stage, prompt) => {
    calls.push(stage);
    expect(prompt).toContain(detail);
    if (stage === "planner")
      return { report: JSON.stringify({ reason: "核实盈利变化", jobs: [{ expert: "fundamental", purpose: "核实盈利变化" }] }) };
    if (stage === "draft") {
      expect(prompt).toContain("继续观察");
      expect(prompt).toContain("因果");
    }
    return { report: stage + " 材料不足" };
  });
  const result = await ledger.resume(run, assess, current);
  expect(result).toMatchObject({ workflow: "event-watch@1", state: "done", baseDecisionId: id, result: { kind: "no_proposal" } });
  expect(result.result?.missing).toContain("事件复核");
  expect(calls).toEqual(["planner", "fundamental", "news", "draft"]);
  expect(ledger.show(caseId)).toMatchObject({ decisions: before.decisions, watches: before.watches, scores: before.scores });
});

test("event evidence cannot be detached, edited, or used to publish a replacement decision", async () => {
  const ledger = new Ledger(":memory:", () => now);
  using db = ledger.db;
  const { caseId, id } = await watch(ledger);
  const run = ledger.eventReview(id, day, detail, snapshot)!;
  await expect(ledger.resume(run, decision, current)).rejects.toThrow("事件");
  expect(ledger.show(caseId).decisions).toHaveLength(1);
  expect(ledger.show(caseId).watches).toMatchObject([{ state: "armed" }]);
  db.run("UPDATE event_reviews SET detail='other'");
  await expect(ledger.resume(run, decision, current)).rejects.toThrow("fingerprint");
  db.run("UPDATE event_reviews SET detail=?", [detail]);
  expect(await ledger.resume(run, decision, () => ({ ...snapshot, close: 91 }))).toMatchObject({ state: "stale", replacementRunId: null });
  expect(() => ledger.refresh(run, snapshot)).toThrow("事件");
});

test("only current, open and armed watches can request a review with a fresh market snapshot", async () => {
  const ledger = new Ledger(":memory:", () => now);
  using db = ledger.db;
  const expired = await watch(ledger, "expired", "2026-07-05");
  const closed = await watch(ledger, "closed");
  ledger.close(closed.caseId);
  for (const { id } of [expired, closed]) expect(() => ledger.eventReview(id, day, detail, snapshot)).toThrow("监控");
  const { id } = await watch(ledger);
  expect(() => ledger.eventReview(id, "2026-07-07", detail, snapshot)).toThrow();
  expect(() => ledger.eventReview(id, day, detail, { ...snapshot, day: "2026-07-01" })).toThrow();
  expect(() => ledger.eventReview(id, day, detail, { ...snapshot, validUntil: snapshot.asOf })).toThrow();
  const run = ledger.eventReview(id, day, detail, snapshot)!;
  db.run("UPDATE watches SET state='fired' WHERE decisionId=?", [id]);
  expect((await ledger.resume(run, decision, current)).state).toBe("stale");
});
