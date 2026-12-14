import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toCsv } from "../market-data";
import { afterClose, closeSnapshot } from "./after-close";
import type { Submission } from "./contracts";
import { Ledger } from "./ledger";

const days = ["2026-06-29", "2026-06-30", "2026-07-01", "2026-07-02", "2026-07-06", "2026-07-07", "2026-07-08"];
const at = (i: number) => Date.parse(days[i] + "T21:00:00Z");
let root: string, path: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "atw-close-"));
  mkdirSync(join(root, "data"));
  path = join(root, ".atw-review", "ledger.sqlite");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function daily(symbol: string, prices: number[], dates = days) {
  const rows = prices.map((c, i) => ({ date: dates[i], o: c, h: c, l: c, c, adj: c * 0.98, v: 100 }));
  writeFileSync(join(root, "data", symbol + ".csv"), toCsv(rows));
}

async function setup() {
  daily(
    "SPY",
    days.map(() => 300),
  );
  daily(
    "QQQ",
    days.map((_, i) => 200 + i),
  );
  daily("XYZ", [100, 98, 94, 99, 105, 110, 112]);
  const input: Submission = {
    requestId: "close",
    symbol: "XYZ",
    benchmark: "QQQ",
    direction: "long",
    question: "是否值得关注？",
    model: "test/offline",
    rules: [
      { below: 95, expires: days[6] },
      { below: 96, expires: days[6] },
    ],
    snapshot: {
      day: days[0],
      asOf: new Date(at(0)).toISOString(),
      validUntil: new Date(at(1)).toISOString(),
      close: 100,
      benchmarkClose: 200,
      portfolioHash: "frozen",
      policy: { sides: ["long"], maxRisk: 1, currency: "USD" },
    },
  };
  const ledger = new Ledger(path, () => at(0));
  try {
    const { caseId, runId } = ledger.submit(input);
    await ledger.resume(
      runId,
      async () => ({ kind: "decision", action: "approve", quantity: 1, reason: "ok" }),
      (s) => s.snapshot,
    );
    return caseId;
  } finally {
    ledger.db.close();
  }
}

test("no ledger means no work or files even with apply", async () => {
  expect(await afterClose(root, true, at(5))).toMatchObject({ hits: [], scores: [], resumeRunIds: [] });
  expect(existsSync(join(root, ".atw-review"))).toBeFalse();
});

test("preview preserves the original bytes, apply coalesces hits and leaves the decision intact across days", async () => {
  const caseId = await setup();
  const before = readFileSync(path);
  const preview = await afterClose(root, undefined, at(5));
  expect(preview.dryRun).toBeTrue();
  expect(preview.hits).toHaveLength(2);
  expect(preview.hits[0]).toMatchObject({ day: days[2], runId: null, evidence: { close: 94 } });
  expect(preview.scores).toMatchObject([{ horizon: 5, state: "scored", result: { directional: 0.1, benchmark: 0.025 } }]);
  expect(preview.resumeRunIds).toEqual([]);
  expect(readFileSync(path)).toEqual(before);

  const applied = await afterClose(root, true, at(5));
  const runId = applied.hits[0].runId!;
  expect(runId).toBeTruthy();
  expect(applied.hits[1].runId).toBe(runId);
  expect(applied.revision).toBe(preview.revision);
  expect(applied.scores).toEqual(preview.scores);
  expect(applied.resumeRunIds).toEqual([runId]);
  const repeated = await afterClose(root, true, at(5) + 1000);
  expect(repeated).toMatchObject({ hits: [], scores: [], revision: applied.revision, resumeRunIds: [runId] });
  expect(await afterClose(root, true, at(6))).toMatchObject({ hits: [], scores: [] });
  const ledger = new Ledger(path);
  try {
    const { runs, decisions, scores } = ledger.show(caseId);
    expect(runs).toHaveLength(2);
    expect(runs.find((r) => r.runId === runId)).toMatchObject({
      runId,
      state: "queued",
      snapshot: { day: days[5], close: 110, benchmarkClose: 205 },
    });
    expect(decisions).toHaveLength(1);
    expect(scores.map((s) => s.state)).toEqual(["scored", "pending"]);
  } finally {
    ledger.db.close();
  }
});

test("an exchange holiday and an open session use the previous confirmed close", async () => {
  await setup();
  for (const time of ["2026-07-03T22:00:00Z", "2026-07-06T15:00:00Z"]) {
    expect(await afterClose(root, false, Date.parse(time))).toMatchObject({ day: "2026-07-02", scores: [] });
  }
});

test("missing, stale, gapped, split-like and changed prices block all writes, then corrected data catches up", async () => {
  await setup();
  const before = readFileSync(path);
  async function blocked() {
    await expect(afterClose(root, true, at(5))).rejects.toThrow();
    expect(readFileSync(path)).toEqual(before);
  }
  rmSync(join(root, "data", "QQQ.csv"));
  await blocked();
  daily("QQQ", [200, 201, 202, 203, 204]);
  await blocked();
  daily("QQQ", [200, 201, 202, 203, 204, 205]);
  daily(
    "SPY",
    [300, 300, 300, 300, 300],
    days.filter((_, i) => i !== 2),
  );
  await blocked();
  daily(
    "SPY",
    days.map(() => 300),
  );
  daily("XYZ", [100, 98, 50, 51, 52, 53]);
  await blocked();
  daily("XYZ", [101, 98, 94, 99, 105, 110]);
  await blocked();
  daily("XYZ", [100, 98, 94, 99, 105, 110]);
  const result = await afterClose(root, true, at(5));
  expect(result.hits).toHaveLength(2);
  expect(result.scores).toHaveLength(1);
});

test("score failure rolls back hits, cursors and queued jobs", async () => {
  await setup();
  const ledger = new Ledger(path);
  ledger.db.exec("CREATE TRIGGER fail BEFORE UPDATE ON scores BEGIN SELECT RAISE(ABORT, 'forced score failure'); END");
  ledger.db.close();
  const before = readFileSync(path);
  await expect(afterClose(root, true, at(5))).rejects.toThrow("forced score failure");
  expect(readFileSync(path)).toEqual(before);
});

test("the latest unavailable score can complete once and preserves the unavailable revision", async () => {
  const caseId = await setup();
  const ledger = new Ledger(path, () => at(5));
  try {
    ledger.close(caseId);
    ledger.score({ sessions: days.slice(0, 6), revision: "missing", closes: {} });
    const result = await afterClose(root, true, at(5));
    expect(result.hits).toEqual([]);
    expect(result.scores).toMatchObject([{ horizon: 5, state: "scored" }]);
    expect((await afterClose(root, true, at(6))).scores).toEqual([]);
    expect(ledger.show(caseId).scores.map((s) => s.state)).toEqual(["unavailable", "pending", "scored"]);
  } finally {
    ledger.db.close();
  }
});

test("retry after TTL uses a new checked close, links the original hit and never executes the expired run", async () => {
  const caseId = await setup();
  let now = at(5);
  const {
    resumeRunIds: [id],
  } = await afterClose(root, true, now);
  const ledger = new Ledger(path, () => now);
  try {
    await expect(
      ledger.resume(
        id,
        async () => {
          throw Error("offline");
        },
        (s) => s.snapshot,
      ),
    ).rejects.toThrow("offline");
    now = at(6) + 3600000;
    const stale = await ledger.resume(
      id,
      async () => {
        throw Error("expired dispatch");
      },
      (s) => closeSnapshot(root, ledger.db, s, true, now),
    );
    expect(stale.state).toBe("stale");
    expect(stale.replacementRunId).toBeTruthy();
    const done = await ledger.resume(
      stale.replacementRunId!,
      async (s, _, context) => {
        expect(s.snapshot).toMatchObject({ day: days[6], close: 112, benchmarkClose: 206 });
        expect(context).toContain(days[2]);
        return { kind: "no_proposal", missing: "reviewed" };
      },
      (s) => s.snapshot,
    );
    expect(done.state).toBe("done");
    expect(ledger.show(caseId).decisions).toHaveLength(1);
    expect((await afterClose(root, true, now)).resumeRunIds).toEqual([]);
  } finally {
    ledger.db.close();
  }
});
