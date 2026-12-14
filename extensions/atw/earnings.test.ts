import { expect, test } from "bun:test";
import { Ledger } from "./ledger";
import { runMethod } from "./methods";
import { submission } from "./inputs";
import preview from "../../trading/examples/preview.json";
import post from "../../trading/examples/reassess.json";
import example from "../../trading/examples/assessment.json";

async function fixture() {
  let now = Date.parse("2026-07-01T21:00:00Z");
  const ledger = new Ledger(":memory:", () => now);
  const input = submission(
    { ...example, snapshot: { ...example.snapshot, day: "2026-07-01", asOf: new Date(now).toISOString() } },
    "/dev/null",
    now,
  );
  const { caseId, runId } = ledger.submit(input);
  const current = (s: typeof input) => s.snapshot;
  await ledger.resume(runId, async () => ({ kind: "decision", action: "defer", quantity: 0, reason: "等待财报" }), current);
  const report = { ...post, caseId };
  runMethod(ledger.db, "earnings-preview@1", { ...preview, caseId }, new Date(now).toISOString());
  now = Date.parse("2026-07-02T21:00:00Z");
  const snap = { ...input.snapshot, day: "2026-07-02", asOf: new Date(now).toISOString() };
  return { ledger, caseId, report, snap, current };
}

test("earnings calendar cannot queue, actuals bind the frozen baseline and original decision once", async () => {
  const { ledger, caseId, report, snap, current } = await fixture();
  try {
    const { disclosure, ...event } = report;
    expect(ledger.earnings(event, snap)).toMatchObject({ state: "waiting_data", runId: null });
    expect(() => ledger.earnings({ ...report, symbol: "ABC" }, snap)).toThrow();
    expect(() => ledger.earnings(report, { ...snap, asOf: "2026-07-02T20:05:00Z" })).toThrow();
    expect(ledger.show(caseId).runs).toHaveLength(1);
    const job = ledger.earnings(report, snap);
    expect(ledger.earnings(report, snap)).toEqual(job);
    expect(() => ledger.earnings(report, { ...snap, close: 123 })).toThrow();
    expect(ledger.show(caseId).runs).toHaveLength(2);
    let context: any;
    await ledger.resume(
      job.runId!,
      async (_, __, raw) => {
        context = JSON.parse(raw!);
        return { kind: "no_proposal", missing: "利润率待核实" };
      },
      current,
    );
    expect(context.previous.action).toBe("defer");
    expect(context.earnings).toMatchObject({
      caseId,
      period: post.period,
      disclosure: { version: "1" },
      baseline: { version: "1", ref: preview.ref },
    });
    expect(context.earnings.changes.map((c: any) => c.verdict)).toEqual(["supported", "insufficient"]);
    expect(ledger.show(caseId).decisions).toHaveLength(1);
  } finally {
    ledger.db.close();
  }
});

test("correction during assessment blocks publication, incomparable readings cannot start a run", async () => {
  const { ledger, report, snap, current } = await fixture();
  try {
    const job = ledger.earnings(report, snap);
    const corrected = { ...report, disclosure: { ...report.disclosure, version: "2", actuals: [] } };
    const result = await ledger.resume(
      job.runId!,
      async () => {
        expect(ledger.earnings(corrected, snap)).toMatchObject({ state: "insufficient", runId: null });
        return { kind: "decision", action: "defer", quantity: 0, reason: "过时" };
      },
      current,
    );
    expect(result.state).toBe("stale");
    expect(ledger.show(report.caseId).decisions).toHaveLength(1);
    expect(() => ledger.refresh(job.runId!, snap)).toThrow();
    expect(() => ledger.earnings(report, snap)).toThrow();
  } finally {
    ledger.db.close();
  }
});

test("refresh preserves the disclosure and only the newer release may resume", async () => {
  const { ledger, report, snap, current } = await fixture();
  try {
    const job = ledger.earnings(report, snap);
    ledger.cancel(job.runId!);
    const next = ledger.refresh(job.runId!, snap);
    expect(ledger.show(report.caseId).earnings[1].review.disclosure.version).toBe("1");
    const update = { ...report, disclosure: { ...report.disclosure, version: "2" } };
    const revised = ledger.earnings(update, snap);
    expect(revised.runId).not.toBe(job.runId);
    let calls = 0;
    const assess = async (_: unknown, __: unknown, context: string) => {
      calls++;
      expect(JSON.parse(context).earnings.disclosure.version).toBe("2");
      return { kind: "no_proposal" as const, missing: "待核实" };
    };
    expect((await ledger.resume(next.runId, assess, current)).state).toBe("stale");
    expect((await ledger.resume(revised.runId!, assess, current)).state).toBe("done");
    expect(calls).toBe(1);
  } finally {
    ledger.db.close();
  }
});
