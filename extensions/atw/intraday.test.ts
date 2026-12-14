import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toCsv, type Quote } from "../market-data";
import type { Submission } from "./contracts";
import { intraday } from "./intraday";
import { currentSnapshot } from "./inputs";
import { Ledger } from "./ledger";

const day = "2026-07-06";
const prev = "2026-07-02";
const now = Date.parse(day + "T15:00:00Z");
const prior = Date.parse(prev + "T21:00:00Z");
const quote: Quote = { symbol: "XYZ", price: 94, prevClose: 100, low: 93, high: 102, time: new Date(now - 10 * 60_000).toISOString() };
const pct = process.env.INTRADAY_REVIEW_PCT;
let root: string, path: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "atw-intraday-"));
  mkdirSync(join(root, "data"));
  path = join(root, ".atw-review", "ledger.sqlite");
  delete process.env.INTRADAY_REVIEW_PCT;
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  if (pct === undefined) delete process.env.INTRADAY_REVIEW_PCT;
  else process.env.INTRADAY_REVIEW_PCT = pct;
});

function bar(symbol: string, c: number, date = prev) {
  writeFileSync(join(root, "data", symbol + ".csv"), toCsv([{ date, o: c, h: c, l: c, c, adj: c, v: 1234 }]));
}

async function setup(rules: Submission["rules"] = [{ below: 95, expires: day }]) {
  bar("SPY", 300);
  bar("XYZ", 100);
  const ledger = new Ledger(path, () => prior);
  try {
    const { caseId, runId } = ledger.submit({
      symbol: "XYZ",
      benchmark: "SPY",
      question: "异动?",
      requestId: "abc",
      direction: null,
      model: "fixture/offline",
      review: { intraday: false },
      rules,
      snapshot: {
        day: prev,
        close: 100,
        benchmarkClose: 300,
        asOf: new Date(prior).toISOString(),
        validUntil: new Date(prior + 4 * 3600000).toISOString(),
        portfolioHash: null,
        policy: { currency: "USD", maxRisk: 0, sides: [] },
      },
    });
    await ledger.resume(
      runId,
      async () => ({ kind: "decision", action: "defer", quantity: 0, reason: "watch" }),
      (s) => s.snapshot,
    );
    return caseId;
  } finally {
    ledger.db.close();
  }
}

const run = (overrides: Partial<Quote> = {}, apply = true) => intraday(root, apply, now, async () => ({ ...quote, ...overrides }));

test("no database, holidays, premarket, early and regular closes, future dates and date-only watches never fetch", async () => {
  let calls = 0;
  const check = (time = now) =>
    intraday(root, true, time, async () => {
      calls++;
      return quote;
    });
  expect(await check()).toMatchObject({ alerts: [], errors: [] });
  expect(existsSync(join(root, ".atw-review"))).toBeFalse();
  await setup([
    { date: day, expires: day },
    { date: "2026-07-07", above: 99, expires: "2026-07-08" },
    { below: 95, expires: "2026-07-05" },
  ]);
  for (const iso of ["2026-07-03T15:00Z", "2026-11-27T18:00Z", "2026-07-06T13:29Z", "2026-07-06T20:00Z"])
    expect((await check(Date.parse(iso))).open).toBeFalse();
  expect((await check()).open).toBeTrue();
  expect(calls).toBe(0);
});

test("crossings are strict; no alert for already-true conditions; bounds apply together", async () => {
  await setup([
    { below: 95, expires: day },
    { above: 105, expires: day },
    { above: 90, expires: day },
    { above: 107, below: 112, expires: day },
  ]);
  expect(await run({ low: 95, price: 100, high: 105 })).toMatchObject({ alerts: [], errors: [] });
  const recovered = await run({ low: 94, price: 100, high: 106 });
  expect(recovered.alerts).toHaveLength(2);
  expect(recovered.resumeRunIds).toHaveLength(0);
  const range = await run({ price: 108, high: 110 });
  expect(range.alerts).toHaveLength(1);
  expect(range.alerts[0].detail).toContain("高于 107 且 低于 112");
  expect(range.resumeRunIds).toHaveLength(1);
  expect(range.urgent[0].detail).not.toContain("高于 107");
});

test("dry run leaves bytes untouched and threshold escalation coalesces two rules without consuming their closes", async () => {
  const caseId = await setup([
    { below: 95, expires: day },
    { below: 96, expires: day },
  ]);
  const before = readFileSync(path);
  const urgent = { price: 93, low: 92 };
  const preview = await run(urgent, false);
  expect(preview.alerts).toHaveLength(2);
  expect(preview.urgent).toHaveLength(1);
  expect(preview.resumeRunIds).toEqual([]);
  expect(readFileSync(path)).toEqual(before);
  process.env.INTRADAY_REVIEW_PCT = "4";
  const a = await run(urgent);
  expect(a.alerts).toHaveLength(2);
  expect(a.resumeRunIds).toHaveLength(0);
  delete process.env.INTRADAY_REVIEW_PCT;
  const b = await run(urgent);
  expect(b.alerts).toHaveLength(0);
  expect(b.resumeRunIds).toHaveLength(1);
  expect(b.urgent[0].detail).toContain("低于 95");
  expect(b.urgent[0].detail).toContain("低于 96");
  expect(await run(urgent)).toMatchObject({ alerts: [], resumeRunIds: [], errors: [] });
  using db = new Database(path);
  expect(db.query("SELECT state,cursor FROM watches").all()).toEqual(Array(2).fill({ state: "armed", cursor: prev }));
  expect(db.query("SELECT * FROM hits").all()).toHaveLength(0);
  expect(db.query("SELECT caseId FROM runs WHERE runId=?").get(b.resumeRunIds[0])).toEqual({ caseId });
});

test("future, stale, mismatched, missing or invalid quotes, revised anchors and stale local prices cannot trigger", async () => {
  await setup();
  for (const invalid of [
    { time: new Date(now + 1000).toISOString() },
    { time: new Date(now - 31 * 60000).toISOString() },
    { symbol: "SPY" },
    { prevClose: 99 },
    { low: 0 },
    { low: 95 },
    { price: NaN },
  ]) {
    const check = await run(invalid);
    expect(check.errors).toHaveLength(1);
    expect(check.alerts).toHaveLength(0);
  }
  expect(
    (
      await intraday(root, true, now, async () => {
        throw Error("quote failed");
      })
    ).errors[0],
  ).toContain("quote failed");
  bar("SPY", 301);
  expect((await run()).errors[0]).toContain("原决议");
  bar("SPY", 300);
  bar("XYZ", 100, "2026-07-01");
  expect((await run()).errors).toHaveLength(1);
  bar("XYZ", 100);
  expect((await run()).alerts).toHaveLength(1);
});

test("a case closed while fetching cannot alert or schedule an urgent review", async () => {
  const id = await setup();
  const result = await intraday(root, true, now, async () => {
    const ledger = new Ledger(path);
    ledger.close(id);
    ledger.db.close();
    return { ...quote, price: 93 };
  });
  expect(result).toMatchObject({ alerts: [], urgent: [], resumeRunIds: [], errors: [] });
});

test("an urgent enqueue failure rolls back the alert so the next scan can deliver it", async () => {
  await setup();
  using db = new Database(path);
  db.exec("CREATE TRIGGER reject_review BEFORE INSERT ON runs BEGIN SELECT RAISE(ABORT,'rejected'); END");
  await expect(run({ price: 93 })).rejects.toThrow("rejected");
  db.exec("DROP TRIGGER reject_review");
  const retry = await run({ price: 93 });
  expect(retry.alerts).toHaveLength(1);
  expect(retry.resumeRunIds).toHaveLength(1);
});

test("an opening gap through both range bounds is not evidence of a trade inside", async () => {
  await setup([{ above: 101, below: 104, expires: day }]);
  expect(await run({ low: 105, high: 112, price: 106 })).toMatchObject({ alerts: [], urgent: [], errors: [] });
  expect((await run({ low: 102, high: 112, price: 106 })).alerts).toHaveLength(1);
});

test("an intraday assessment carries the quote, cannot change the decision, and still allows a closing hit", async () => {
  const caseId = await setup([{ below: 95, expires: day }]);
  const {
    resumeRunIds: [id],
  } = await run({ price: 92, low: 92 });
  const ledger = new Ledger(path, () => now);
  try {
    const current = (s: Submission) => currentSnapshot(s.snapshot, root, now);
    await expect(
      ledger.resume(id, async () => ({ kind: "decision", action: "defer", quantity: 0, reason: "cannot supersede" }), current),
    ).rejects.toThrow("盘中提醒");
    const result = await ledger.resume(
      id,
      async (input) => {
        expect(input.review).toMatchObject({ intraday: true, alert: true });
        expect(input.review?.context).toContain("现价 92");
        expect(input.snapshot.day).toBe(prev);
        return { kind: "no_proposal", missing: "checked" };
      },
      current,
    );
    expect(result.state).toBe("done");
    expect(ledger.show(caseId).decisions).toHaveLength(1);
    const feed = {
      sessions: [prev, day],
      revision: "sample",
      closes: { XYZ: { [prev]: 100, [day]: 93 }, SPY: { [prev]: 300, [day]: 301 } },
    };
    expect(ledger.scan(feed)).toHaveLength(1);
    expect(ledger.scan(feed)).toHaveLength(0);
  } finally {
    ledger.db.close();
  }
});

test("edited quotes and expired intraday snapshots cannot enter the model", async () => {
  await setup([{ below: 95, expires: day }]);
  const {
    resumeRunIds: [id],
  } = await run({ price: 92, low: 92 });
  let clock = now;
  const ledger = new Ledger(path, () => clock);
  try {
    const assess = async (): Promise<never> => {
      throw Error("unexpected dispatch");
    };
    const current = (s: Submission) => s.snapshot;
    const row = ledger.db.query<{ detail: string }, [string]>("SELECT detail FROM intraday_reviews WHERE runId=?").get(id)!;
    ledger.db.run("UPDATE intraday_reviews SET detail='other' WHERE runId=?", [id]);
    await expect(ledger.resume(id, assess, current)).rejects.toThrow("fingerprint");
    ledger.db.run("UPDATE intraday_reviews SET detail=? WHERE runId=?", [row.detail, id]);
    clock += 2 * 3600000;
    expect((await ledger.resume(id, assess, current)).state).toBe("stale");
  } finally {
    ledger.db.close();
  }
});
