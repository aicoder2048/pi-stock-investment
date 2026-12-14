import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Assess, Market, Submission } from "./contracts";
import { Ledger } from "./ledger";

const dates = Array.from({ length: 21 }, (_, i) => new Date(Date.UTC(2025, 2, 3 + i + 2 * Math.floor(i / 5))).toISOString().slice(0, 10));
const at = (i: number) => Date.parse(dates[i] + "T22:00:00Z");
const input: Submission = {
  requestId: "r1",
  symbol: "XYZ",
  question: "趋势能否持续？",
  model: "test/offline",
  benchmark: "SPY",
  direction: "long",
  snapshot: {
    day: dates[0],
    asOf: new Date(at(0)).toISOString(),
    validUntil: new Date(at(1)).toISOString(),
    close: 100,
    benchmarkClose: 200,
    portfolioHash: "v1",
    policy: { sides: ["long", "short"], maxRisk: 200, currency: "USD" },
  },
  rules: [{ below: 95, expires: dates[20] }],
};
function market(i: number): Market {
  const sessions = dates.slice(0, i + 1);
  const prices = [100, 98, 94, 97, 101, 103];
  return {
    sessions,
    revision: "v1",
    closes: {
      XYZ: Object.fromEntries(sessions.map((d, j) => [d, prices[j] ?? 98])),
      SPY: Object.fromEntries(sessions.map((d, j) => [d, 200 + j])),
    },
  };
}

let now = at(0);
const folders: string[] = [];
const opened: Ledger[] = [];
function open(path = ":memory:") {
  const ledger = new Ledger(path, () => now, 5_000);
  opened.push(ledger);
  return ledger;
}
function temp() {
  const folder = mkdtempSync(join(tmpdir(), "atw-"));
  folders.push(folder);
  return join(folder, "ledger.sqlite");
}
afterEach(() => {
  now = at(0);
  for (const ledger of opened.splice(0)) ledger.db.close();
  for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true });
});
const current = (s: Submission) => s.snapshot;
const approve: Assess = async () => ({ kind: "decision", action: "approve", quantity: 8, reason: "ok" });

test("one case survives a restart, overlapping hits coalesce, the original score survives reassessment", async () => {
  const path = temp();
  const db = open(path);
  const request = { ...input, rules: [...input.rules, { below: 96, expires: dates[20] }, { above: 120, expires: dates[20] }] };
  const ids = db.submit(request);
  const { caseId, runId } = ids;
  expect(db.submit(request)).toEqual(ids);
  expect(() => db.submit({ ...request, question: "changed" })).toThrow("Conflicting");
  expect(db.list()).toHaveLength(1);
  let risk = 0,
    red = 0;
  const assess: Assess = async (s, step, context) => {
    await step("risk", async () => ++risk);
    await step("redteam", async () => {
      if (++red === 1) throw new Error("timeout");
      return red;
    });
    return approve(s, step, context);
  };
  await expect(db.resume(runId, assess, current)).rejects.toThrow("timeout");
  expect(db.show(caseId).decisions).toHaveLength(0);
  db.db.close();
  const reopened = open(path);
  const decision = await reopened.resume(runId, assess, current);
  expect((await reopened.resume(runId, assess, current)).decisionId).toBe(decision.decisionId);
  expect({ risk, red }).toEqual({ risk: 1, red: 2 });
  expect(reopened.score(market(0))).toHaveLength(0);
  now = at(3);
  const before = reopened.show(caseId);
  expect(reopened.scan(market(3), true)).toHaveLength(2);
  expect(reopened.show(caseId)).toEqual(before);
  const [a, b] = reopened.scan(market(3));
  expect(a.day).toBe(dates[2]);
  expect(a.detected).toBe(new Date(now).toISOString());
  expect(a.runId).toBe(b.runId);
  expect(reopened.scan(market(3))).toEqual([]);
  const result = await reopened.resume(
    a.runId!,
    async (s, _, context) => {
      expect(s.snapshot.day).toBe(dates[3]);
      expect(s.snapshot.close).toBe(97);
      expect(JSON.parse(context).hits).toHaveLength(2);
      return { kind: "decision", action: "defer", quantity: 0, reason: "event" };
    },
    current,
  );
  expect(result.parentRunId).toBe(runId);
  expect(result.baseDecisionId).toBe(decision.decisionId);
  reopened.respond(result.decisionId!, "ignore", "not actionable");
  reopened.close(caseId);
  now = at(5);
  expect(reopened.score(market(5))[0].result).toMatchObject({ directional: 0.03, benchmark: 0.025 });
  now = at(20);
  expect(reopened.score(market(20))[0].result).toMatchObject({ directional: -0.02 });
  expect(reopened.score(market(20))).toEqual([]);
  const timeline = reopened.show(caseId);
  expect(timeline.responses).toHaveLength(1);
  expect(timeline.decisions).toHaveLength(2);
  expect(timeline.scores.map((s) => s.state)).toEqual(["scored", "scored", "not_applicable", "not_applicable"]);
  expect(timeline.watches[2]).toMatchObject({ state: "superseded" });
});

test("lease expiry fences the old writer even when work finishes successfully", async () => {
  const path = temp(),
    a = open(path),
    b = open(path);
  const { caseId, runId } = a.submit(input);
  let release!: (n: number) => void;
  const pending = a.resume(
    runId,
    async (s, step, context) => {
      await step("risk", () => new Promise<number>((resolve) => (release = resolve)));
      return approve(s, step, context);
    },
    current,
  );
  await expect(b.resume(runId, approve, current)).rejects.toThrow("claimed");
  now += 5001;
  await b.resume(
    runId,
    async (s, step, context) => {
      await step("risk", async () => 2);
      return approve(s, step, context);
    },
    current,
  );
  release(1);
  await expect(pending).rejects.toThrow("Lost");
  expect(a.show(caseId).decisions).toHaveLength(1);
  expect(a.db.query("SELECT payload FROM steps WHERE payload IS NOT NULL").all()).toEqual([{ payload: "2" }]);
});

test("changed holdings after a failed review force a linked run, including a new risk check", async () => {
  const db = open(),
    { caseId, runId } = db.submit(input);
  let n = 0;
  const assess: Assess = async (s, step, context) => {
    await step("risk", async () => ++n);
    if (s.snapshot.portfolioHash === "v1") throw new Error("timeout");
    return approve(s, step, context);
  };
  await expect(db.resume(runId, assess, current)).rejects.toThrow("timeout");
  const changed = () => ({ ...input.snapshot, portfolioHash: "v2" });
  const stale = await db.resume(runId, assess, changed);
  expect(stale.state).toBe("stale");
  expect(db.show(caseId).decisions).toHaveLength(0);
  const next = await db.resume(stale.replacementRunId!, assess, changed);
  expect(next.parentRunId).toBe(runId);
  expect(n).toBe(2);
  expect(db.show(caseId).decisions).toHaveLength(1);
});

test("transaction abort during publication leaves no partial decision", async () => {
  const db = open(),
    { caseId, runId } = db.submit(input);
  db.db.exec("CREATE TRIGGER abort_publish BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT,'crash'); END");
  await expect(db.resume(runId, approve, current)).rejects.toThrow("crash");
  expect(db.show(caseId)).toMatchObject({ decisions: [], currentDecisionId: null, watches: [], scores: [] });
  db.db.exec("DROP TRIGGER abort_publish");
  await db.resume(runId, approve, current);
  await db.resume(runId, approve, current);
  expect(db.show(caseId).decisions).toHaveLength(1);
  expect(db.db.query("SELECT * FROM outbox").all()).toHaveLength(1);
});

test("watch crossing starts from initial truth; missing observations and absent latest benchmark block advancement", async () => {
  const db = open();
  const a = db.submit({ ...input, rules: [{ below: 101, expires: dates[20] }] });
  const b = db.submit({ ...input, requestId: "r2" });
  await db.resume(a.runId, approve, current);
  await db.resume(b.runId, approve, current);
  now = at(3);
  const gap = market(3);
  delete gap.closes.XYZ[dates[1]];
  expect(db.scan(gap)).toEqual([]);
  expect(db.show(b.caseId).watches[0]).toMatchObject({ cursor: dates[0] });
  const missing = market(3);
  delete missing.closes.SPY[dates[3]];
  expect(db.scan(missing)).toEqual([]);
  expect(db.show(b.caseId).watches[0]).toMatchObject({ cursor: dates[1] });
  expect(db.scan(market(3))).toHaveLength(1);
  expect(db.show(a.caseId).hits).toHaveLength(0);
  now = at(6);
  const [hit] = db.scan(market(6));
  expect(hit.day).toBe(dates[6]);
  expect(db.show(a.caseId).hits).toHaveLength(1);
});

test("late expired hit remains historical; an old feed cannot yield a new approval", async () => {
  const db = open();
  const a = db.submit({ ...input, rules: [{ below: 95, expires: dates[2] }] });
  const b = db.submit({ ...input, requestId: "r2" });
  await db.resume(a.runId, approve, current);
  await db.resume(b.runId, approve, current);
  now = at(20);
  const [expired, late] = db.scan(market(3));
  expect(expired.runId).toBeNull();
  expect(db.show(a.caseId).runs).toHaveLength(1);
  expect((await db.resume(late.runId!, approve, current)).state).toBe("stale");
  expect(db.show(b.caseId).decisions).toHaveLength(1);
});

test("unavailable scores can be revised; a short thesis uses a negative sign for returns and excess", async () => {
  const db = open();
  const { caseId, runId } = db.submit({ ...input, direction: "short" });
  await db.resume(runId, approve, current);
  now = at(5);
  const missing = market(5);
  delete missing.closes.XYZ[dates[5]];
  expect(db.score(missing)[0].state).toBe("unavailable");
  expect(() => db.score(market(5))).toThrow("Conflicting");
  const [change] = db.score({ ...market(5), revision: "v2" });
  expect(change.result).toMatchObject({ directional: -0.03, benchmark: 0.025 });
  expect(db.show(caseId).scores[2].result.excess).toBeCloseTo(-0.005);
  expect(db.show(caseId).scores.map((x) => x.state)).toEqual(["unavailable", "pending", "scored"]);
});

test("no proposal does not replace a decision or rearm an old watch", async () => {
  const db = open();
  const { caseId, runId } = db.submit({ ...input, rules: [...input.rules, { date: dates[3], expires: dates[20] }] });
  const first = await db.resume(runId, approve, current);
  now = at(3);
  const [a, b] = db.scan(market(3));
  expect(a.runId).not.toBe(b.runId);
  await db.resume(a.runId!, async () => ({ kind: "no_proposal", missing: "data" }), current);
  expect(db.show(caseId).currentDecisionId).toBe(first.decisionId);
  expect(db.scan(market(3))).toHaveLength(0);
  await db.resume(b.runId!, approve, current);
  now = at(5);
  expect(db.scan(market(5))).toHaveLength(0);
});

test("base decision change blocks a queued sibling", async () => {
  const db = open();
  const { caseId, runId } = db.submit({ ...input, rules: [...input.rules, { date: dates[3], expires: dates[20] }] });
  await db.resume(runId, approve, current);
  now = at(3);
  const [a, b] = db.scan(market(3));
  const winner = await db.resume(a.runId!, approve, current);
  expect((await db.resume(b.runId!, approve, current)).state).toBe("waiting_human");
  expect(db.show(caseId).currentDecisionId).toBe(winner.decisionId);
});

test("expiry during execution prevents publication, and a manual refresh is linked", async () => {
  const db = open();
  const { caseId, runId } = db.submit({ ...input, snapshot: { ...input.snapshot, validUntil: new Date(now + 1000).toISOString() } });
  const result = await db.resume(
    runId,
    async (...args) => {
      now += 1000;
      return approve(...args);
    },
    current,
  );
  expect(result.state).toBe("stale");
  expect(db.show(caseId).scores).toHaveLength(0);
  now = at(1);
  const revised = {
    ...input.snapshot,
    asOf: new Date(now).toISOString(),
    day: dates[1],
    close: 98,
    validUntil: new Date(at(2)).toISOString(),
  };
  const next = db.refresh(runId, revised);
  expect(db.refresh(runId, revised)).toEqual(next);
  expect((await db.resume(next.runId, approve, current)).parentRunId).toBe(runId);
});

test("persistent step budget and cancellation prevent further assessment", async () => {
  const db = open();
  const { runId } = db.submit(input);
  let n = 0;
  const many: Assess = async (s, step, context) => {
    for (let i = 0; i <= 20; i++) await step(String(i), async () => ++n);
    return approve(s, step, context);
  };
  await expect(db.resume(runId, many, current)).rejects.toThrow("budget");
  expect((await db.resume(runId, many, current)).state).toBe("failed");
  const next = db.refresh(runId, input.snapshot);
  db.cancel(next.runId);
  expect((await db.resume(next.runId, many, current)).state).toBe("cancelled");
  expect(n).toBe(20);
});

test("a revised start price cannot silently change the return basis", async () => {
  const db = open();
  const { runId } = db.submit(input);
  await db.resume(runId, approve, current);
  now = at(5);
  const feed = market(5);
  feed.closes.XYZ[dates[0]] = 50;
  expect(db.score(feed)[0]).toMatchObject({ state: "unavailable", result: { supplied: 50, close: 100 } });
  expect(db.score({ ...market(5), revision: "v2" })[0].state).toBe("scored");
});
