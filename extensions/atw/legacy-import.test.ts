import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { journalFile, parseConditions, type Entry } from "../journal";
import { toCsv } from "../market-data";
import { afterClose } from "./after-close";
import { currentSnapshot } from "./inputs";
import { Ledger } from "./ledger";
import { importJournal } from "./legacy-import";
import { prepareReplay } from "./legacy-replay";

let root: string, path: string;
const now = Date.parse("2026-12-14T18:00:00Z");
const model = "fixture/model";
const days = ["2026-12-09", "2026-12-10", "2026-12-11", "2026-12-14"];
function csv(symbol: string, closes: number[]) {
  const rows = closes.map((c, i) => ({ date: days[i], o: c, h: c, l: c, c, adj: c, v: 100 }));
  writeFileSync(join(root, "data", symbol + ".csv"), toCsv(rows));
}

function entry(id: number, lines = "收盘 < 101", overrides: Partial<Entry> = {}): Entry {
  const parsed = parseConditions("```复查条件\n" + lines + "\n```", "XYZ");
  return {
    id,
    symbol: "XYZ",
    question: "研究 XYZ",
    plan: "private plan",
    created: "2026-12-09T21:15:00Z",
    expires: "2026-12-31",
    status: "open",
    ...parsed,
    ...overrides,
  };
}
function source(...entries: Entry[]) {
  writeFileSync(journalFile(root), JSON.stringify(entries));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "atw-legacy-"));
  path = join(root, ".atw-review", "ledger.sqlite");
  mkdirSync(join(root, "journal"));
  mkdirSync(join(root, "data"));
  csv("SPY", [200, 201, 202]);
  csv("XYZ", [100, 102, 99]);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("dry run and repeated migration leave prior decisions and the original journal alone", async () => {
  const untouched = entry(1);
  source(
    untouched,
    entry(2, "日期 >= 2026-12-14\n收盘 > 104", { created: "2026-12-11T22:15:00Z" }),
    entry(3, "盘中 < 200", { status: "closed" }),
  );
  const old = readFileSync(journalFile(root));
  const preview = await importJournal(root, model, false, now);
  expect(preview).toMatchObject({
    dryRun: true,
    through: days[2],
    counts: { entries: 2, rules: 3, untested: 1, comparable: 1, added: 2, existing: 0 },
  });
  expect(existsSync(join(root, ".atw-review"))).toBeFalse();
  expect(JSON.stringify(preview)).not.toContain("private plan");
  const applied = await importJournal(root, model, true, now);
  expect(applied.counts).toEqual(preview.counts);
  const [first, second] = applied.mapping;
  const ledger = new Ledger(path, () => now);
  try {
    const record = ledger.show(first.caseId);
    expect(record).toMatchObject({
      currentDecisionId: first.decisionId,
      input: {
        model,
        review: { intraday: false },
        snapshot: { day: days[0], close: 100, benchmarkClose: 200, portfolioHash: null, policy: { maxRisk: 0, sides: [] } },
      },
    });
    expect(record.runs).toMatchObject([
      { workflow: "legacy@1", state: "done", created: untouched.created, result: { kind: "decision", action: "defer", quantity: 0 } },
    ]);
    expect(record.watches).toMatchObject([{ cursor: days[0], previous: 1, state: "armed" }]);
    expect(record.scores).toHaveLength(0);
    expect(ledger.db.query("SELECT * FROM outbox").all()).toHaveLength(0);
    expect(ledger.db.query("SELECT entry FROM legacy_imports WHERE legacyId=1").get()).toEqual({ entry: JSON.stringify(untouched) });
    ledger.close(second.caseId);
    const before = readFileSync(path);
    expect((await importJournal(root, model, false, now)).counts.existing).toBe(2);
    expect(readFileSync(path)).toEqual(before);
    const repeated = await importJournal(root, model, true, now);
    expect(repeated.counts).toMatchObject({ added: 0, existing: 2 });
    expect(repeated.mapping[1]).toEqual({ ...second, status: "existing" });
    expect(ledger.show(second.caseId).watches).toMatchObject([{ state: "superseded" }, { state: "superseded" }]);
    expect(ledger.list()).toHaveLength(2);
    expect(readFileSync(journalFile(root))).toEqual(old);
  } finally {
    ledger.db.close();
  }
});

test("native after-close fires only on the first new edge, preserving the original historical context and other watches", async () => {
  source(entry(1, "收盘 < 101\n日期 >= 2026-12-14"));
  const {
    mapping: [first],
  } = await importJournal(root, model, true, now);
  const scan = await afterClose(root, true, now);
  expect(scan.hits).toMatchObject([{ decisionId: first.decisionId, ruleId: 0, day: days[2] }]);
  expect(scan.resumeRunIds).toHaveLength(1);
  const ledger = new Ledger(path, () => now);
  try {
    let evidence = "";
    const run = await ledger.resume(
      scan.resumeRunIds[0],
      async (input, _step, context) => {
        evidence = context;
        expect(input.snapshot.day).toBe(days[2]);
        return { kind: "no_proposal", missing: "no portfolio" };
      },
      (input) => currentSnapshot(input.snapshot, root, now),
    );
    expect(run.state).toBe("done");
    expect(evidence).toContain("private plan");
    expect(ledger.show(first.caseId).watches).toMatchObject([{ state: "fired" }, { state: "armed" }]);
    expect((await afterClose(root, true, now)).hits).toHaveLength(0);
    csv("XYZ", [100, 102, 99, 100]);
    csv("SPY", [200, 201, 202, 203]);
    const next = await afterClose(root, true, Date.parse("2026-12-14T22:00:00Z"));
    expect(next.hits).toMatchObject([{ decisionId: first.decisionId, ruleId: 1, day: days[3] }]);
  } finally {
    ledger.db.close();
  }
});

test("conflicting source IDs roll back the whole batch and price revisions cannot silently replace anchors", async () => {
  source(entry(1));
  await importJournal(root, model, true, now);
  source(entry(2), entry(1, "收盘 > 105"));
  await expect(importJournal(root, model, true, now)).rejects.toThrow("冲突");
  source(entry(1));
  csv("XYZ", [99, 102, 99]);
  await expect(importJournal(root, model, true, now)).rejects.toThrow("冲突");
  const ledger = new Ledger(path);
  try {
    expect(ledger.list()).toHaveLength(1);
    expect(ledger.db.query("SELECT legacyId FROM legacy_imports").all()).toEqual([{ legacyId: 1 }]);
  } finally {
    ledger.db.close();
  }
});

test("bad records, missing bars, and mismatched or unsupported conditions never import a partial subset", async () => {
  source(entry(1), entry(1));
  await expect(importJournal(root, model, true, now)).rejects.toThrow("重复");
  source(entry(1, "收盘 > 104", { unparsed: ["one", "two"] }), entry(2, "收盘 < 100", { unparsed: ["three"] }));
  await expect(importJournal(root, model, true, now)).rejects.toThrow("3 条未解析");
  source(entry(1), entry(2, "盘中 < 100"));
  await expect(importJournal(root, model, true, now)).rejects.toThrow("不支持");
  source(entry(1), entry(2, "收盘 < 101", { expires: "2026-12-10" }));
  await expect(importJournal(root, model, true, now)).rejects.toThrow("到期");
  source(entry(1));
  csv("XYZ", [100, 102]);
  await expect(importJournal(root, model, true, now)).rejects.toThrow("缺少");
  expect(existsSync(path)).toBeFalse();
});

test("migration validates the exact journal and CSV versions used during replay", async () => {
  source(entry(1));
  const first = await prepareReplay(root, now);
  source(entry(2));
  expect(first.verify).toThrow("已改变");
  const next = await prepareReplay(root, now);
  csv("SPY", [201, 202, 203]);
  expect(next.verify).toThrow("已改变");
});
