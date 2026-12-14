import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderBoard } from "../../scripts/atw-dashboard";
import { Ledger } from "./ledger";
import { readBoard } from "./queries";
import { watchView } from "./watch-view";

let root: string, path: string;
const at = "2026-12-11T21:45:00.000Z";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "watch-view-"));
  path = join(root, ".atw-review", "ledger.sqlite");
  mkdirSync(join(root, "journal"));
  writeFileSync(join(root, "journal", "decisions.json"), JSON.stringify([{ id: 42, symbol: "OLD", status: "open" }]));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function publish(ledger: Ledger, symbol: string) {
  const ids = ledger.submit({
    requestId: symbol,
    symbol,
    benchmark: "SPY",
    direction: null,
    question: "Which risks?",
    model: "test/offline",
    rules: [
      { below: 95, expires: "2026-12-18" },
      { date: "2026-12-15", expires: "2026-12-15" },
    ],
    snapshot: {
      day: "2026-12-11",
      asOf: at,
      validUntil: "2026-12-12T01:45:00.000Z",
      close: 100,
      benchmarkClose: 150,
      portfolioHash: null,
      policy: { currency: "USD", sides: [], maxRisk: 0 },
    },
  });
  const result = await ledger.resume(
    ids.runId,
    async () => ({ kind: "decision", action: "defer", quantity: 0, reason: "Stored decision" }),
    (s) => s.snapshot,
  );
  return { ...ids, decisionId: result.decisionId! };
}

test("old journal entries never become active watches when the ledger is absent", () => {
  expect(watchView(root)).toEqual({ open: [], events: [], checks: [] });
  expect(existsSync(path)).toBeFalse();
});

test("only the current decision's armed rules appear, preserving imported numbers and labels without issuing a new verdict", async () => {
  const ledger = new Ledger(path, () => Date.parse(at));
  try {
    const first = await publish(ledger, "XYZ");
    const second = await publish(ledger, "ABC");
    const db = ledger.db;
    expect(watchView(root).open.map((e) => e.symbol)).toEqual(["XYZ", "ABC"]);
    db.run("CREATE TABLE IF NOT EXISTS legacy_imports(decisionId TEXT, legacyId INTEGER, entry TEXT)");
    db.run("INSERT INTO legacy_imports(decisionId,legacyId,entry) VALUES (?,?,?)", [
      first.decisionId,
      19,
      JSON.stringify({ triggers: [{ label: "Old" }, { label: "Time" }], recommendation: "Historical", plan: "private plan" }),
    ]);
    db.run("UPDATE runs SET workflow='legacy@1' WHERE runId=?", [first.runId]);
    db.run("UPDATE watches SET state='fired' WHERE decisionId=? AND ruleId=0", [first.decisionId]);
    db.run("CREATE TABLE IF NOT EXISTS watch_checks(at TEXT, open INTEGER, hits TEXT)");
    db.run("INSERT INTO watch_checks(at,open,hits) VALUES (?,?,?)", [at, 2, JSON.stringify([first.decisionId, first.decisionId])]);
    db.run("CREATE TABLE IF NOT EXISTS intraday_alerts(decisionId TEXT,ruleId INTEGER,day TEXT,detail TEXT,detected TEXT)");
    db.run("INSERT INTO intraday_alerts(decisionId,ruleId,day,detail,detected) VALUES (?,?,?,?,?)", [
      first.decisionId,
      0,
      "2026-12-11",
      "Crossed",
      at,
    ]);
    db.run("CREATE TABLE IF NOT EXISTS intraday_reviews(decisionId TEXT,day TEXT,detail TEXT,runId TEXT)");
    db.run("INSERT INTO intraday_reviews(decisionId,day,detail,runId) VALUES (?,?,?,?)", [
      second.decisionId,
      "2026-12-11",
      "Check",
      second.runId,
    ]);
    const before = readFileSync(path);
    const { open, events, checks } = watchView(root);
    expect(readFileSync(path).equals(before)).toBeTrue();
    expect(open[0]).toMatchObject({
      id: 19,
      symbol: "XYZ",
      recommendation: "旧台账迁入 · Historical",
      expires: "2026-12-15",
      triggers: [{ label: "Time", all: [{ kind: "date", op: ">=", value: "2026-12-15" }] }],
    });
    expect(open[1].triggers[0].all).toEqual([{ kind: "close", symbol: "ABC", op: "<", value: 95 }]);
    expect(open[1].id).not.toBe(19);
    expect(checks).toEqual([{ open: 2, at, hits: [19] }]);
    expect(events.map((e) => [e.event, e.id])).toEqual([
      ["atw-hit", 19],
      ["intraday-alert", 19],
      ["atw-intraday", open[1].id],
    ]);
    const board = readBoard(path);
    const old = board.cases.find((c) => c.id === first.caseId)!;
    expect(old.runs[0]).toMatchObject({ action: null, quantity: null, workflow: "legacy@1" });
    const page = renderBoard({ ...board, cases: [old] }, at);
    expect(page).toContain("旧台账迁入");
    expect(page).not.toContain("初评 · 暂缓");
    expect(page).not.toContain("private plan");
    ledger.close(first.caseId);
    expect(watchView(root).open.map((e) => e.symbol)).toEqual(["ABC"]);
  } finally {
    ledger.db.close();
  }
});
