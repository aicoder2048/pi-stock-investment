import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { modelId } from "../atw-review";
import type { Outcome, Snapshot, Submission } from "./contracts";
import { runtimeHash } from "./inputs";
import { Ledger, holds } from "./ledger";
import { prepareReplay, type LegacyWatch } from "./legacy-replay";

function target(path: string, apply: boolean) {
  if (apply) return new Ledger(path).db;
  if (!existsSync(path)) return new Ledger(":memory:").db;
  using source = new Database(path, { readonly: true });
  return new Ledger(Database.deserialize(source.serialize())).db;
}

function insert(db: Database, watch: LegacyWatch, model: string, runtimeHash: string) {
  const { entry, rules, cursor, close, benchmarkClose } = watch;
  const legacyId = entry.id;
  const existing = db
    .query<{ entry: string; caseId: string; decisionId: string; snapshot: string }, [number]>(
      `SELECT l.entry, d.caseId, l.decisionId, r.snapshot FROM legacy_imports l
      JOIN decisions d USING(decisionId) JOIN runs r USING(runId) WHERE l.legacyId=?`,
    )
    .get(legacyId);
  if (existing) {
    const original: Snapshot = JSON.parse(existing.snapshot);
    if (
      !isDeepStrictEqual(JSON.parse(existing.entry), entry) ||
      original.day !== cursor ||
      original.close !== close ||
      original.benchmarkClose !== benchmarkClose
    )
      throw Error("旧决议或基准日价格与上次迁移冲突 #" + legacyId);
    return { legacyId, caseId: existing.caseId, decisionId: existing.decisionId, status: "existing" as const };
  }
  const caseId = randomUUID(),
    runId = randomUUID(),
    decisionId = randomUUID();
  const { created, symbol, question } = entry;
  const requestId = "legacy:" + legacyId;
  const snapshot: Snapshot = {
    asOf: created,
    validUntil: new Date(Date.parse(created) + 4 * 3600000).toISOString(),
    day: cursor,
    close,
    benchmarkClose,
    runtimeHash,
    portfolioHash: null,
    policy: { currency: "USD", maxRisk: 0, sides: [] },
  };
  const input: Submission = {
    requestId,
    symbol,
    question,
    model,
    snapshot,
    rules,
    direction: null,
    benchmark: "SPY",
    review: { intraday: false },
  };
  const outcome: Outcome = {
    kind: "decision",
    action: "defer",
    quantity: 0,
    reason: "沿用旧台账 #" + legacyId + " 的复查条件。迁移未形成新决议，也未批准交易。",
    legacyId,
    recommendation: entry.recommendation,
    plan: entry.plan,
  };
  const body = JSON.stringify(outcome);
  db.run("INSERT INTO cases(caseId,symbol,input,created) VALUES(?,?,?,?)", [caseId, symbol, JSON.stringify(input), created]);
  db.run(
    `INSERT INTO runs(runId,caseId,workflow,requestKey,created,state,snapshot,result)
    VALUES(?,?,'legacy@1',?,?,'done',?,?)`,
    [runId, caseId, requestId, created, JSON.stringify(snapshot), body],
  );
  db.run("INSERT INTO decisions(decisionId,runId,caseId,created,body) VALUES(?,?,?,?,?)", [decisionId, runId, caseId, created, body]);
  db.run("UPDATE cases SET currentDecisionId=? WHERE caseId=?", [decisionId, caseId]);
  db.run("INSERT INTO legacy_imports(decisionId,legacyId,entry) VALUES(?,?,?)", [decisionId, legacyId, JSON.stringify(entry)]);
  rules.forEach((rule, i) => {
    const previous = holds(rule, cursor, close);
    db.run("INSERT INTO watches(decisionId,ruleId,rule,cursor,previous) VALUES(?,?,?,?,?)", [
      decisionId,
      i,
      JSON.stringify(rule),
      cursor,
      Number(previous),
    ]);
  });
  return { legacyId, caseId, decisionId, status: "added" as const };
}

export async function importJournal(root: string, model: string, apply = false, now = Date.now()) {
  modelId(model);
  const { report, ready, verify, unparsed } = await prepareReplay(root, now);
  const { counts, through, entries } = report;
  if (unparsed) throw Error("旧台账有 " + unparsed + " 条未解析的条件，无法完整迁移");
  const invalid = entries.find((e) => e.status === "mismatch" || e.status === "unsupported" || !e.cursor || e.cursor > through);
  if (invalid || ready.length !== counts.entries)
    throw Error("旧台账未通过回放核验 #" + invalid?.id + " " + (invalid?.reason ?? "缺少已确认的基准日"));
  const seen = new Set<number>();
  for (const { entry } of ready) {
    if (!Number.isSafeInteger(entry.id) || entry.id <= 0 || seen.has(entry.id)) throw Error("旧决议编号重复或无效 #" + entry.id);
    if (
      !/^[A-Z][A-Z0-9]*(?:[.-][A-Z])?$/.test(entry.symbol) ||
      typeof entry.question !== "string" ||
      !entry.question.trim() ||
      typeof entry.created !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(entry.created) ||
      !new Date(entry.created).toISOString().startsWith(entry.created.slice(0, 10)) ||
      !Array.isArray(entry.unparsed)
    )
      throw Error("旧决议字段无效 #" + entry.id);
    seen.add(entry.id);
  }
  verify();
  const version = runtimeHash();
  using db = target(join(root, ".atw-review", "ledger.sqlite"), apply);
  return db
    .transaction(() => {
      db.exec(`CREATE TABLE IF NOT EXISTS legacy_imports (
      decisionId TEXT PRIMARY KEY REFERENCES decisions, legacyId INTEGER NOT NULL UNIQUE, entry TEXT NOT NULL
    )`);
      const mapping = ready.map((w) => insert(db, w, model, version));
      verify();
      const added = mapping.filter((m) => m.status === "added").length;
      return { dryRun: !apply, through, counts: { ...counts, unparsed, added, existing: mapping.length - added }, mapping };
    })
    .immediate();
}
