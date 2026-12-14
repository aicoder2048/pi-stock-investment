import type { ResearchWatch } from "./research-watch";
import { earningsInput, latestEarnings, runMethod, type EarningsReview } from "./methods";
import type { Assess, Market, Outcome, Snapshot, Step, Submission } from "./contracts";
import { lastClosedDate, localParts } from "../market-data";
import { isTradingDay, marketDays, nextTradingDay, prevTradingDay } from "../market-hours";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import Type from "typebox";
import Value from "typebox/value";

const requiredText = Type.String({ pattern: "\\S" });
const reflection = Type.Object(
  {
    decisionId: requiredText,
    horizon: Type.Union([Type.Literal(5), Type.Literal(20)]),
    revision: requiredText,
    evidence: requiredText,
    counterEvidence: requiredText,
    nextCheck: requiredText,
  },
  { additionalProperties: false },
);

const eventReviews = `
CREATE TABLE IF NOT EXISTS event_reviews (
  symbol TEXT NOT NULL, day TEXT NOT NULL, decisionId TEXT REFERENCES decisions, detail TEXT NOT NULL,
  runId TEXT NOT NULL UNIQUE REFERENCES runs, briefId TEXT, baseline TEXT, PRIMARY KEY(symbol,day),
  CHECK(decisionId IS NOT NULL OR briefId IS NOT NULL), CHECK((briefId IS NULL) = (baseline IS NULL))
);`;

const schema = `
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS cases (
  caseId TEXT PRIMARY KEY, symbol TEXT NOT NULL, input TEXT NOT NULL, created TEXT NOT NULL,
  currentDecisionId TEXT REFERENCES decisions, closedAt TEXT
);
CREATE TABLE IF NOT EXISTS runs (
  runId TEXT PRIMARY KEY, caseId TEXT NOT NULL REFERENCES cases, workflow TEXT NOT NULL,
  requestKey TEXT UNIQUE NOT NULL, parentRunId TEXT REFERENCES runs, baseDecisionId TEXT REFERENCES decisions,
  created TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', claim INTEGER DEFAULT 0 NOT NULL,
  leaseUntil INTEGER, snapshot TEXT, fingerprint TEXT, result TEXT, error TEXT
);
CREATE TABLE IF NOT EXISTS earnings_runs (
  runId TEXT PRIMARY KEY REFERENCES runs, receipt TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS steps (
  runId TEXT NOT NULL REFERENCES runs, key TEXT NOT NULL, claim INTEGER NOT NULL,
  started TEXT NOT NULL, finished TEXT, payload TEXT, digest TEXT, error TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS committed_step ON steps(runId,key) WHERE payload IS NOT NULL;
CREATE TABLE IF NOT EXISTS decisions (
  decisionId TEXT PRIMARY KEY, runId TEXT UNIQUE NOT NULL REFERENCES runs,
  caseId TEXT NOT NULL REFERENCES cases, created TEXT NOT NULL, body TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS watches (
  decisionId TEXT NOT NULL REFERENCES decisions, ruleId INTEGER NOT NULL, rule TEXT NOT NULL,
  cursor TEXT NOT NULL, previous INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'armed',
  PRIMARY KEY(decisionId,ruleId)
);
CREATE TABLE IF NOT EXISTS hits (
  decisionId TEXT NOT NULL, ruleId INTEGER NOT NULL, day TEXT NOT NULL, detected TEXT NOT NULL,
  evidence TEXT NOT NULL, runId TEXT REFERENCES runs,
  PRIMARY KEY(decisionId,ruleId), FOREIGN KEY(decisionId,ruleId) REFERENCES watches
);
CREATE TABLE IF NOT EXISTS scores (
  decisionId TEXT NOT NULL REFERENCES decisions, horizon INTEGER NOT NULL,
  revision TEXT NOT NULL, state TEXT NOT NULL, result TEXT, created TEXT NOT NULL,
  PRIMARY KEY(decisionId,horizon,revision)
);
CREATE TABLE IF NOT EXISTS reflections (
  decisionId TEXT NOT NULL, horizon INTEGER NOT NULL, revision TEXT NOT NULL,
  evidence TEXT NOT NULL, counterEvidence TEXT NOT NULL, nextCheck TEXT NOT NULL, created TEXT NOT NULL,
  PRIMARY KEY(decisionId,horizon,revision),
  FOREIGN KEY(decisionId,horizon,revision) REFERENCES scores(decisionId,horizon,revision)
);
CREATE TABLE IF NOT EXISTS responses (
  decisionId TEXT NOT NULL REFERENCES decisions, choice TEXT NOT NULL CHECK(choice IN ('accept','ignore')),
  reason TEXT NOT NULL CHECK(length(trim(reason))>0), created TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS intraday_reviews (
  decisionId TEXT NOT NULL REFERENCES decisions, day TEXT NOT NULL, detail TEXT NOT NULL,
  runId TEXT NOT NULL UNIQUE REFERENCES runs, PRIMARY KEY(decisionId,day)
);
${eventReviews}
CREATE TABLE IF NOT EXISTS watch_checks (at TEXT NOT NULL, open INTEGER NOT NULL, hits TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS outbox (
  runId TEXT PRIMARY KEY REFERENCES runs, event TEXT NOT NULL, created TEXT NOT NULL
);`;

/** Read the original PM checkpoint without reopening a completed review. */
export function savedWatchSummary(db: Database, runId: string): string | undefined {
  const row = db.query<{ fingerprint: string; payload: string; digest: string }, [string]>(
    `SELECT r.fingerprint, s.payload, s.digest FROM steps s JOIN runs r USING(runId)
     WHERE runId=? AND r.workflow IN ('research-watch@1','event-watch@1') AND r.state='done'
       AND s.key='summary' AND s.payload IS NOT NULL AND length(s.payload)<=10000 AND json_valid(s.payload)`,
  ).get(runId);
  if (!row || row.digest !== digest([row.fingerprint, "summary", row.payload])) return;
  const summary = JSON.parse(row.payload);
  return typeof summary === "string" ? summary : undefined;
}

function digest(value: unknown) {
  const json = JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
  return createHash("sha256").update(json).digest("hex");
}

class Exhausted extends Error {}

type Rule = Submission["rules"][number];
type Case = { caseId: string; symbol: string; input: string; currentDecisionId: string | null; closedAt: string | null };
type Run = {
  runId: string;
  caseId: string;
  workflow: string;
  parentRunId: string | null;
  baseDecisionId: string | null;
  state: string;
  snapshot: string;
  fingerprint: string;
  claim: number;
  leaseUntil: number | null;
  result: string | null;
  error: string | null;
  decisionId: string | null;
  replacementRunId: string | null;
};
type Alert = { day: string; detail: string } & ({ kind: "event"; symbol: string; briefId?: string; baseline?: string } | { kind?: never });

function workflowFor(base: string | null, earnings?: EarningsReview, alert?: Alert | null) {
  if (alert) return alert.kind === "event" ? (base ? "event-watch@1" : "research-watch@1") : "intraday@1";
  return earnings ? "earnings-event@1" : base ? "reassess@1" : "assess@1";
}

type Watch = { decisionId: string; ruleId: number; rule: string; cursor: string; previous: number; caseId: string };
type Hit = { decisionId: string; ruleId: number; day: string; detected: string; evidence: object; runId: string | null };

export function holds(rule: Rule, day: string, close: number) {
  return (
    (rule.below === undefined || close < rule.below) &&
    (rule.above === undefined || close > rule.above) &&
    (rule.date === undefined || day >= rule.date)
  );
}

function valid(snapshot: Snapshot, now: number) {
  return (
    Date.parse(snapshot.asOf) <= now &&
    now < Date.parse(snapshot.validUntil) &&
    snapshot.day <= snapshot.asOf.slice(0, 10) &&
    Number.isFinite(snapshot.close) &&
    snapshot.close > 0 &&
    Number.isFinite(snapshot.benchmarkClose) &&
    snapshot.benchmarkClose > 0
  );
}

const runQuery = `SELECT r.*, d.decisionId,
  (SELECT runId FROM runs WHERE requestKey='refresh:'||r.runId) AS replacementRunId
  FROM runs r LEFT JOIN decisions d ON d.runId=r.runId`;

function decodeRun(row: Run) {
  return { ...row, snapshot: JSON.parse(row.snapshot) as Snapshot, result: row.result ? (JSON.parse(row.result) as Outcome) : null };
}

export const pendingScores = `SELECT decisionId, horizon FROM scores
  WHERE state IN ('pending','unavailable')
  AND rowid IN (SELECT MAX(rowid) FROM scores GROUP BY decisionId, horizon)`;

export class Ledger {
  readonly db: Database;

  constructor(
    path: string | Database,
    private now = Date.now,
    private leaseMs = 15 * 60_000,
  ) {
    if (typeof path === "string" && path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = typeof path === "string" ? new Database(path) : path;
    this.db.exec(schema);
    // Old event reviews always had a decision. Keep their original fingerprints and daily slots.
    const hasBriefId = this.db.query("SELECT 1 FROM pragma_table_info('event_reviews') WHERE name='briefId'");
    if (!hasBriefId.get())
      this.db
        .transaction(() => {
          if (hasBriefId.get()) return;
          this.db.exec(`ALTER TABLE event_reviews RENAME TO old_event_reviews;
        ${eventReviews}
        INSERT INTO event_reviews(symbol,day,decisionId,detail,runId) SELECT * FROM old_event_reviews;
        DROP TABLE old_event_reviews;`);
        })
        .immediate();
  }

  private timestamp() {
    return new Date(this.now()).toISOString();
  }

  private getCase(caseId: string) {
    const row = this.db.query<Case, [string]>("SELECT * FROM cases WHERE caseId=?").get(caseId);
    if (!row) throw new Error("Unknown ATW case");
    return { ...row, input: JSON.parse(row.input) as Submission };
  }

  hasRun(runId: string) {
    return !!this.db.query("SELECT 1 FROM runs WHERE runId=?").get(runId);
  }

  private run(runId: string) {
    const row = this.db.query<Run, [string]>(runQuery + " WHERE r.runId=?").get(runId);
    if (!row) throw new Error("Unknown ATW run");
    return decodeRun(row);
  }

  list() {
    return this.db
      .query(
        `SELECT c.caseId,c.symbol,c.currentDecisionId,c.closedAt,r.runId,r.state,r.workflow,r.created
      FROM cases c JOIN runs r USING(caseId) ORDER BY r.rowid DESC`,
      )
      .all();
  }

  show(caseId: string) {
    return this.db.transaction(() => {
      const linked = " WHERE decisionId IN (SELECT decisionId FROM decisions WHERE caseId=?) ORDER BY rowid";
      return {
        ...this.getCase(caseId),
        runs: this.db
          .query<Run, [string]>(runQuery + " WHERE r.caseId=? ORDER BY r.rowid")
          .all(caseId)
          .map(decodeRun),
        steps: this.db.query(`SELECT * FROM steps WHERE runId IN (SELECT runId FROM runs WHERE caseId=?) ORDER BY rowid`).all(caseId),
        decisions: this.db
          .query<{ body: string; decisionId: string; runId: string }, [string]>("SELECT * FROM decisions WHERE caseId=? ORDER BY rowid")
          .all(caseId)
          .map((d) => ({ ...d, body: JSON.parse(d.body) as Outcome })),
        watches: this.db.query("SELECT * FROM watches" + linked).all(caseId),
        hits: this.db
          .query<Omit<Hit, "evidence"> & { evidence: string }, [string]>("SELECT * FROM hits" + linked)
          .all(caseId)
          .map((h) => ({ ...h, evidence: JSON.parse(h.evidence) })),
        scores: this.db
          .query<{ result: string | null; state: string; horizon: number; decisionId: string; revision: string }, [string]>(
            "SELECT * FROM scores" + linked,
          )
          .all(caseId)
          .map((s) => ({ ...s, result: s.result && JSON.parse(s.result) })),
        earnings: this.db
          .query<{ runId: string; receipt: string }, [string]>(
            "SELECT runId,receipt FROM earnings_runs JOIN runs USING(runId) WHERE caseId=? ORDER BY runs.rowid",
          )
          .all(caseId)
          .map((r) => ({ runId: r.runId, review: JSON.parse(r.receipt) })),
        reflections: this.db.query("SELECT * FROM reflections" + linked).all(caseId),
        responses: this.db.query("SELECT * FROM responses" + linked).all(caseId),
      };
    })();
  }

  reflect(input: unknown) {
    if (!Value.Check(reflection, input)) throw new Error("复盘字段无效，请核对 trading/examples/reflection.json");
    const { decisionId, horizon, revision, evidence, counterEvidence, nextCheck } = input;
    return this.db
      .transaction(() => {
        const latest = this.db
          .query<
            { state: string; revision: string },
            [string, number]
          >("SELECT state,revision FROM scores WHERE decisionId=? AND horizon=? ORDER BY rowid DESC LIMIT 1")
          .get(decisionId, horizon);
        if (latest?.state !== "scored" || latest.revision !== revision) throw new Error("只能复盘当前已评分版本，请重新查看 attribution");
        const prior = this.db
          .query<
            { created: string; evidence: string; counterEvidence: string; nextCheck: string },
            [string, number, string]
          >("SELECT created,evidence,counterEvidence,nextCheck FROM reflections WHERE decisionId=? AND horizon=? AND revision=?")
          .get(decisionId, horizon, revision);
        if (prior && (prior.evidence !== evidence || prior.counterEvidence !== counterEvidence || prior.nextCheck !== nextCheck))
          throw new Error("该评分版本已有不同的复盘记录");
        const created = prior?.created ?? this.timestamp();
        if (!prior)
          this.db.run("INSERT INTO reflections VALUES (?,?,?,?,?,?,?)", [
            decisionId,
            horizon,
            revision,
            evidence,
            counterEvidence,
            nextCheck,
            created,
          ]);
        return { decisionId, horizon, revision, created };
      })
      .immediate();
  }

  respond(decisionId: string, choice: "accept" | "ignore", reason: string) {
    this.db.run("INSERT INTO responses VALUES (?,?,?,?)", [decisionId, choice, reason, this.timestamp()]);
  }

  close(caseId: string) {
    this.db
      .transaction(() => {
        const c = this.getCase(caseId);
        if (c.closedAt) return;
        this.db.run("UPDATE cases SET closedAt=? WHERE caseId=?", [this.timestamp(), caseId]);
        this.db.run("UPDATE watches SET state='superseded' WHERE decisionId=? AND state='armed'", [c.currentDecisionId]);
        this.db.run("UPDATE runs SET state='cancelled' WHERE caseId=? AND state IN ('running','queued','retry_due','waiting_human')", [
          caseId,
        ]);
      })
      .immediate();
  }

  cancel(runId: string) {
    this.db.run("UPDATE runs SET state='cancelled' WHERE runId=? AND state IN ('running','queued','retry_due','waiting_human')", [runId]);
    return this.run(runId);
  }

  private enqueue(
    caseId: string,
    key: string,
    snapshot: Snapshot,
    parentRunId: string | null,
    base: string | null,
    earnings?: EarningsReview,
    alert?: Alert,
  ) {
    const c = this.getCase(caseId);
    if (c.closedAt) throw new Error("Case is closed");
    const workflow = workflowFor(base, earnings, alert);
    const runId = randomUUID();
    const fingerprint = digest({ workflow, input: { ...c.input, snapshot }, base, earnings, alert });
    this.db.run(
      `INSERT INTO runs(runId,caseId,workflow,requestKey,parentRunId,baseDecisionId,created,snapshot,fingerprint)
      VALUES(?,?,?,?,?,?,?,?,?)`,
      [runId, caseId, workflow, key, parentRunId, base, this.timestamp(), JSON.stringify(snapshot), fingerprint],
    );
    if (alert?.kind === "event")
      this.db.run("INSERT INTO event_reviews(symbol,day,decisionId,detail,runId,briefId,baseline) VALUES(?,?,?,?,?,?,?)", [
        c.symbol,
        alert.day,
        base,
        alert.detail,
        runId,
        alert.briefId ?? null,
        alert.baseline ?? null,
      ]);
    else if (alert) this.db.run("INSERT INTO intraday_reviews VALUES(?,?,?,?)", [base, alert.day, alert.detail, runId]);
    if (earnings) this.db.run("INSERT INTO earnings_runs VALUES(?,?)", [runId, JSON.stringify(earnings)]);
    return { caseId, runId };
  }

  private eventTarget(decisionId: string, day: string) {
    return this.db
      .query<{ runId: string; caseId: string; symbol: string; created: string }, [string, string]>(
        `SELECT d.runId,d.caseId,c.symbol,d.created FROM decisions d JOIN cases c USING(caseId)
         WHERE d.decisionId=? AND c.currentDecisionId=d.decisionId AND c.closedAt IS NULL
         AND EXISTS (SELECT 1 FROM watches w WHERE w.decisionId=d.decisionId AND w.state='armed'
           AND json_extract(w.rule,'$.expires')>=?)`,
      )
      .get(decisionId, day);
  }

  private researchTarget(symbol: string, day: string, baseline: string) {
    const watch = this.db.query<ResearchWatch, [string]>("SELECT * FROM research_watches WHERE symbol=?").get(symbol);
    return watch && watch.state === "active" && watch.expires >= day && digest(watch) === baseline;
  }

  eventReview(decisionId: string | null, day: string, detail: string, snapshot: Snapshot, research?: ResearchWatch): string | null {
    return this.db
      .transaction(() => {
        const parent = decisionId ? this.eventTarget(decisionId, day) : null;
        const symbol = parent?.symbol ?? research?.symbol;
        if (!symbol || (decisionId !== null && !parent)) throw Error("原决议已无有效监控");
        const baseline = research ? digest(research) : undefined;
        if (baseline && !this.researchTarget(symbol, day, baseline)) throw Error("研究假设已变更或停止监控");
        const now = this.now();
        const last = lastClosedDate("yahoo", "America/New_York", now);
        if (
          day !== localParts(now, "America/New_York").date ||
          snapshot.day !== (isTradingDay(last) ? last : prevTradingDay(last)) ||
          !valid(snapshot, now) ||
          (parent && Date.parse(snapshot.asOf) < Date.parse(parent.created)) ||
          (research && !(Date.parse(snapshot.asOf) >= Date.parse(research.created))) ||
          !detail.trim()
        )
          throw Error("事件复核快照无效");
        if (this.db.query("SELECT 1 FROM event_reviews WHERE symbol=? AND day=?").get(symbol, day)) return null;

        const key = "event-watch:" + symbol + ":" + day;
        let caseId = parent?.caseId;
        if (!caseId) {
          if (!research) throw Error("没有已订阅的研究假设");
          caseId = this.db
            .query<{ caseId: string }, [string, string]>(
              `SELECT c.caseId FROM event_reviews e JOIN runs r USING(runId) JOIN cases c USING(caseId)
             WHERE e.symbol=? AND e.briefId=? AND e.decisionId IS NULL AND c.closedAt IS NULL
             ORDER BY e.day DESC LIMIT 1`,
            )
            .get(symbol, research.briefId)?.caseId;
          if (!caseId) {
            caseId = randomUUID();
            const input: Submission = {
              requestId: key,
              symbol,
              benchmark: "SPY",
              model: research.model,
              question: `复核 ${symbol} 原研究假设是否仍成立，说明证据、反证及下一步。`,
              direction: null,
              rules: [],
              snapshot,
            };
            this.db.run("INSERT INTO cases(caseId,symbol,input,created) VALUES(?,?,?,?)", [
              caseId,
              symbol,
              JSON.stringify(input),
              this.timestamp(),
            ]);
          }
        }
        return this.enqueue(caseId, key, snapshot, parent?.runId ?? null, decisionId, undefined, {
          kind: "event",
          symbol,
          day,
          detail,
          briefId: research?.briefId,
          baseline,
        }).runId;
      })
      .immediate();
  }

  intradayReview(decisionId: string, day: string, detail: string, capture: (parent: Snapshot) => Snapshot) {
    return this.db
      .transaction(() => {
        if (this.db.query("SELECT 1 FROM intraday_reviews WHERE decisionId=? AND day=?").get(decisionId, day)) return null;
        const parent = this.db
          .query<
            { runId: string; caseId: string },
            [string]
          >("SELECT d.runId,d.caseId FROM decisions d JOIN cases c USING(caseId) WHERE d.decisionId=? AND c.currentDecisionId=d.decisionId AND c.closedAt IS NULL")
          .get(decisionId);
        if (!parent) throw Error("原决议已关闭或被替代");
        const now = this.now();
        const wall = new Intl.DateTimeFormat("en-US", {
          timeZone: "America/New_York",
          hour: "numeric",
          minute: "numeric",
          hourCycle: "h23",
        }).format(new Date(now));
        const [h, m] = wall.split(":").map(Number);
        const end = marketDays(Number(day.slice(0, 4))).some((d) => d.date === day && d.close) ? 780 : 960;
        const expires = now - (now % 60000) + (end - h * 60 - m) * 60000;
        const snapshot = {
          ...capture(this.run(parent.runId).snapshot),
          day: prevTradingDay(day),
          asOf: this.timestamp(),
          validUntil: new Date(Math.min(expires, now + 90 * 60000)).toISOString(),
        };
        if (!valid(snapshot, now) || !detail.trim()) throw Error("盘中核查快照无效");
        return this.enqueue(parent.caseId, "intraday:" + decisionId + ":" + day, snapshot, parent.runId, decisionId, undefined, {
          day,
          detail,
        }).runId;
      })
      .immediate();
  }

  submit(input: Submission) {
    return this.db
      .transaction(() => {
        const key = "manual:" + input.requestId;
        const existing = this.db
          .query<{ caseId: string; runId: string }, [string]>("SELECT caseId,runId FROM runs WHERE requestKey=?")
          .get(key);
        if (existing) {
          if (digest(this.getCase(existing.caseId).input) !== digest(input)) throw new Error("Conflicting ATW request");
          return existing;
        }
        const caseId = randomUUID();
        this.db.run("INSERT INTO cases(caseId,symbol,input,created) VALUES(?,?,?,?)", [
          caseId,
          input.symbol,
          JSON.stringify(input),
          this.timestamp(),
        ]);
        return this.enqueue(caseId, key, input.snapshot, null, null);
      })
      .immediate();
  }

  private earningsReceipt(runId: string): EarningsReview | undefined {
    const row = this.db.query<{ receipt: string }, [string]>("SELECT receipt FROM earnings_runs WHERE runId=?").get(runId);
    return row ? JSON.parse(row.receipt) : undefined;
  }

  earnings(raw: unknown, snapshot: Snapshot) {
    const data = earningsInput(raw);
    return this.db
      .transaction(() => {
        const { caseId, symbol, period } = data;
        const c = this.getCase(caseId);
        if (c.closedAt || c.symbol !== symbol || !c.currentDecisionId) throw new Error("财报复评需要同一标的、未关闭且已有决议的议题");
        const review = runMethod(this.db, "earnings-reassess@1", data, this.timestamp());
        if (review.kind === "waiting_data") return { caseId, runId: null, state: "waiting_data", review };
        const receipt: EarningsReview = review;
        if (!latestEarnings(this.db, receipt)) throw new Error("已有更新披露，请重新检查版本");
        if (receipt.changes.every((c) => c.verdict === "insufficient")) return { caseId, runId: null, state: "insufficient", review };
        const key = "earnings:" + JSON.stringify([caseId, symbol, period, receipt.disclosure.version]);
        const previous = this.db.query<{ runId: string }, [string]>("SELECT runId FROM runs WHERE requestKey=?").get(key);
        if (previous) {
          const r = this.run(previous.runId);
          if (digest(r.snapshot) !== digest(snapshot)) throw new Error("同版财报快照冲突，请核对原运行");
          return { caseId, runId: r.runId, state: r.state, review };
        }
        const parent = this.db
          .query<{ runId: string; created: string }, [string]>("SELECT runId,created FROM decisions WHERE decisionId=?")
          .get(c.currentDecisionId)!;
        if (
          !valid(snapshot, this.now()) ||
          Date.parse(snapshot.asOf) < Math.max(Date.parse(receipt.disclosure.availableAt), Date.parse(parent.created))
        )
          throw new Error("复评快照已过期或早于披露或决议");
        return { ...this.enqueue(caseId, key, snapshot, parent.runId, c.currentDecisionId, receipt), state: "queued", review };
      })
      .immediate();
  }

  refresh(runId: string, snapshot: Snapshot) {
    return this.db
      .transaction(() => {
        const r = this.run(runId);
        if (r.workflow === "event-watch@1" || r.workflow === "research-watch@1") throw Error("事件复核不能脱离原线索刷新");
        if (r.workflow === "intraday@1") throw Error("盘中核查不能脱离原报价刷新");
        if (r.replacementRunId) {
          if (digest(this.run(r.replacementRunId).snapshot) !== digest(snapshot)) throw new Error("Conflicting replacement");
          return { caseId: r.caseId, runId: r.replacementRunId };
        }
        if (!["failed", "stale", "cancelled"].includes(r.state) || !valid(snapshot, this.now())) throw new Error("Cannot refresh run");
        if (this.getCase(r.caseId).currentDecisionId !== r.baseDecisionId) throw new Error("Base decision changed");
        const earnings = this.earningsReceipt(runId);
        if (earnings && (!latestEarnings(this.db, earnings) || Date.parse(snapshot.asOf) < Date.parse(r.snapshot.asOf)))
          throw new Error("财报已修订或快照倒退");
        return this.enqueue(r.caseId, "refresh:" + runId, snapshot, runId, r.baseDecisionId, earnings);
      })
      .immediate();
  }

  private assertClaim(runId: string, claim: number) {
    const owned = this.db
      .query("SELECT 1 FROM runs WHERE runId=? AND claim=? AND state='running' AND leaseUntil>?")
      .get(runId, claim, this.now());
    if (!owned) throw new Error("Lost ATW claim");
  }

  private checkpoint(runId: string, claim: number, fingerprint: string): Step {
    return async <T>(key: string, work: () => Promise<T>) => {
      const attempt = this.db
        .transaction(() => {
          this.assertClaim(runId, claim);
          const cached = this.db
            .query<
              { payload: string; digest: string },
              [string, string]
            >("SELECT payload,digest FROM steps WHERE runId=? AND key=? AND payload IS NOT NULL")
            .get(runId, key);
          if (cached) {
            if (cached.digest !== digest([fingerprint, key, cached.payload])) throw new Error("Invalid ATW checkpoint");
            return cached;
          }
          const count = this.db.query<{ n: number }, [string]>("SELECT count(*) n FROM steps WHERE runId=?").get(runId)!.n;
          if (count >= 20) throw new Exhausted("ATW step budget exhausted");
          this.db.run("UPDATE runs SET leaseUntil=? WHERE runId=?", [this.now() + this.leaseMs, runId]);
          return this.db.run("INSERT INTO steps(runId,key,claim,started) VALUES(?,?,?,?)", [runId, key, claim, this.timestamp()]);
        })
        .immediate();
      if ("payload" in attempt) return JSON.parse(attempt.payload) as T;
      const commit = (payload: string | null, error: string | null) =>
        this.db
          .transaction(() => {
            this.assertClaim(runId, claim);
            this.db.run("UPDATE steps SET payload=?,digest=?,error=?,finished=? WHERE rowid=?", [
              payload,
              payload ? digest([fingerprint, key, payload]) : null,
              error,
              this.timestamp(),
              attempt.lastInsertRowid,
            ]);
          })
          .immediate();
      let value: T;
      try {
        value = await work();
      } catch (error) {
        commit(null, String(error));
        throw error;
      }
      commit(JSON.stringify(value), null);
      return value;
    };
  }

  async resume(runId: string, assess: Assess, current: (input: Submission) => Snapshot) {
    const selected = this.db
      .transaction(() => {
        const r = this.run(runId);
        if (r.state === "running" && (r.leaseUntil ?? 0) > this.now()) throw new Error("Run already claimed");
        if (!["queued", "retry_due", "running"].includes(r.state)) return;
        if (r.claim >= 5) {
          this.db.run("UPDATE runs SET state='failed',error='ATW retry budget exhausted' WHERE runId=?", [runId]);
          return;
        }
        this.db.run("UPDATE runs SET state='running',error=NULL,claim=claim+1,leaseUntil=? WHERE runId=?", [
          this.now() + this.leaseMs,
          runId,
        ]);
        return this.run(runId);
      })
      .immediate();
    if (!selected) return this.run(runId);
    const { claim, caseId, baseDecisionId, snapshot } = selected;
    const input = { ...this.getCase(caseId).input, snapshot };
    const earnings = this.earningsReceipt(runId);
    let alert: Alert | undefined | null;
    if (selected.workflow === "intraday@1")
      alert = this.db.query<Alert, [string]>("SELECT day,detail FROM intraday_reviews WHERE runId=?").get(runId);
    if (selected.workflow === "event-watch@1" || selected.workflow === "research-watch@1") {
      const row = this.db
        .query<
          { symbol: string; day: string; detail: string; briefId: string | null; baseline: string | null },
          [string, string | null]
        >("SELECT symbol,day,detail,briefId,baseline FROM event_reviews WHERE runId=? AND decisionId IS ?")
        .get(runId, baseDecisionId);
      if (row) alert = { ...row, kind: "event", briefId: row.briefId ?? undefined, baseline: row.baseline ?? undefined };
    }
    const check = () => {
      const latest = current(structuredClone(input));
      this.assertClaim(runId, claim);
      if (this.getCase(caseId).currentDecisionId !== baseDecisionId) {
        this.db.run("UPDATE runs SET state='waiting_human',error='Base decision changed' WHERE runId=?", [runId]);
        return false;
      }
      if (
        alert?.kind === "event" &&
        (localParts(this.now(), "America/New_York").date !== alert.day ||
          (baseDecisionId && !this.eventTarget(baseDecisionId, alert.day)) ||
          (alert.baseline && !this.researchTarget(alert.symbol, alert.day, alert.baseline)))
      ) {
        this.db.run("UPDATE runs SET state='stale',error='事件复核监控已失效' WHERE runId=?", [runId]);
        return false;
      }
      if (earnings && !latestEarnings(this.db, earnings)) {
        this.db.run("UPDATE runs SET state='stale',error='Earnings superseded' WHERE runId=?", [runId]);
        return false;
      }
      if (digest(latest) !== digest(snapshot) || !valid(snapshot, this.now())) {
        this.db.run("UPDATE runs SET state='stale',error='Evidence changed or expired' WHERE runId=?", [runId]);
        if (!alert && valid(latest, this.now())) this.refresh(runId, latest);
        return false;
      }
      return true;
    };
    try {
      const workflow = workflowFor(baseDecisionId, earnings, alert);
      if (selected.workflow !== workflow || selected.fingerprint !== digest({ workflow, input, base: baseDecisionId, earnings, alert }))
        throw new Error("Invalid ATW evidence fingerprint");
      if (!this.db.transaction(check).immediate()) return this.run(runId);
      const context = baseDecisionId ? this.context(runId, baseDecisionId, earnings) : "";
      const request = structuredClone(input);
      if (alert) request.review = { intraday: alert.kind !== "event", alert: true, context: alert.detail };
      const outcome = await assess(request, this.checkpoint(runId, claim, selected.fingerprint), context);
      if (alert && outcome.kind !== "no_proposal")
        throw Error(alert.kind === "event" ? "事件复核不得替代原决议" : "盘中提醒不得替代原决议");
      this.db
        .transaction(() => {
          if (!check()) return;
          if (outcome.kind === "decision") this.publish(caseId, runId, baseDecisionId, input, outcome);
          if (alert?.kind === "event" && alert.briefId) {
            let nextCheck = snapshot.day;
            for (let i = 0; i < 5; i++) nextCheck = nextTradingDay(nextCheck);
            this.db.run("UPDATE research_watches SET nextCheck=? WHERE symbol=? AND briefId=? AND state='active'", [
              nextCheck,
              alert.symbol,
              alert.briefId,
            ]);
          }
          const event = outcome.kind === "no_proposal" && (baseDecisionId || alert) ? "review_needed" : outcome.kind;
          this.db.run("INSERT INTO outbox VALUES(?,?,?)", [runId, event, this.timestamp()]);
          this.db.run("UPDATE runs SET state='done',result=?,leaseUntil=NULL WHERE runId=?", [JSON.stringify(outcome), runId]);
        })
        .immediate();
      return this.run(runId);
    } catch (error) {
      this.db.run(`UPDATE runs SET state=?,error=?,leaseUntil=NULL WHERE runId=? AND state='running' AND claim=? AND leaseUntil>?`, [
        claim >= 5 || error instanceof Exhausted ? "failed" : "retry_due",
        String(error),
        runId,
        claim,
        this.now(),
      ]);
      throw error;
    }
  }

  private context(runId: string, decisionId: string, earnings?: EarningsReview) {
    const parent = this.db.query<{ body: string }, [string]>("SELECT body FROM decisions WHERE decisionId=?").get(decisionId)!;
    const hits = this.db
      .query(
        `WITH RECURSIVE origin(id) AS (
        SELECT ? UNION ALL SELECT parentRunId FROM runs JOIN origin ON runId=id WHERE requestKey LIKE 'refresh:%'
      ) SELECT * FROM hits WHERE runId IN origin ORDER BY ruleId`,
      )
      .all(runId);
    return JSON.stringify({ decisionId, previous: JSON.parse(parent.body), hits, earnings });
  }

  private publish(caseId: string, runId: string, base: string | null, input: Submission, decision: Extract<Outcome, { kind: "decision" }>) {
    const { day, close, portfolioHash } = input.snapshot;
    if (decision.action === "approve" ? !portfolioHash || !(decision.quantity > 0) : decision.quantity !== 0)
      throw new Error("Invalid quantity or unknown holdings");
    const id = randomUUID();
    this.db.run("INSERT INTO decisions VALUES(?,?,?,?,?)", [id, runId, caseId, this.timestamp(), JSON.stringify(decision)]);
    this.db.run("UPDATE cases SET currentDecisionId=? WHERE caseId=?", [id, caseId]);
    this.db.run("UPDATE watches SET state='superseded' WHERE decisionId=? AND state='armed'", [base]);
    input.rules.forEach((rule, i) => {
      if (rule.expires > day)
        this.db.run("INSERT INTO watches(decisionId,ruleId,rule,cursor,previous) VALUES(?,?,?,?,?)", [
          id,
          i,
          JSON.stringify(rule),
          day,
          Number(holds(rule, day, close)),
        ]);
    });
    const state = decision.action === "approve" && input.direction ? "pending" : "not_applicable";
    for (const horizon of [5, 20]) this.db.run("INSERT INTO scores VALUES(?,?, '', ?,NULL,?)", [id, horizon, state, this.timestamp()]);
  }

  scan(market: Market, dryRun = false) {
    const detected = this.timestamp();
    const latest = market.sessions.at(-1);
    if (!latest) return [];
    if (latest > detected.slice(0, 10)) throw new Error("Future close");
    const scan = this.db.transaction(() => {
      const hits: Hit[] = [];
      const watches = this.db
        .query<Watch, []>(
          `SELECT w.*,d.caseId FROM watches w
        JOIN decisions d USING(decisionId) WHERE state='armed' ORDER BY w.rowid`,
        )
        .all();
      for (const watch of watches) {
        const { caseId, decisionId, ruleId } = watch;
        const { symbol, benchmark } = this.getCase(caseId).input;
        const rule: Rule = JSON.parse(watch.rule);
        const start = market.sessions.indexOf(watch.cursor);
        if (start < 0) continue;
        let { cursor, previous } = watch;
        let state = "armed";
        for (const day of market.sessions.slice(start + 1)) {
          if (day > rule.expires) {
            state = "expired";
            break;
          }
          const close = market.closes[symbol]?.[day];
          if ((rule.above !== undefined || rule.below !== undefined) && !(close > 0)) break;
          const match = holds(rule, day, close);
          if (match && !previous) {
            const expired = latest > rule.expires;
            if (!expired && (!(market.closes[symbol]?.[latest] > 0) || !(market.closes[benchmark]?.[latest] > 0))) break;
            cursor = day;
            state = expired ? "expired" : "fired";
            const evidence = { symbol, close, rule, revision: market.revision };
            const runId = expired || dryRun ? null : this.child(caseId, decisionId, market, day, latest, detected);
            hits.push({ decisionId, ruleId, day, detected, evidence, runId });
            if (!dryRun)
              this.db.run("INSERT INTO hits VALUES(?,?,?,?,?,?)", [decisionId, ruleId, day, detected, JSON.stringify(evidence), runId]);
            break;
          }
          cursor = day;
          previous = Number(match);
          if (day === rule.expires) state = "expired";
        }
        if (!dryRun)
          this.db.run("UPDATE watches SET state=?,cursor=?,previous=? WHERE decisionId=? AND ruleId=?", [
            state,
            cursor,
            previous,
            decisionId,
            ruleId,
          ]);
      }
      return hits;
    });
    return dryRun ? scan.deferred() : scan.immediate();
  }

  private child(caseId: string, decisionId: string, market: Market, day: string, latest: string, asOf: string) {
    const key = "close:" + decisionId + ":" + day;
    const existing = this.db.query<{ runId: string }, [string]>("SELECT runId FROM runs WHERE requestKey=?").get(key);
    if (existing) return existing.runId;
    const { symbol, benchmark } = this.getCase(caseId).input;
    const parent = this.db.query<{ runId: string }, [string]>("SELECT runId FROM decisions WHERE decisionId=?").get(decisionId)!;
    const old = this.run(parent.runId).snapshot;
    const ttl = Math.min(86_400_000, Date.parse(old.validUntil) - Date.parse(old.asOf));
    const snapshot = {
      ...old,
      day: latest,
      asOf,
      validUntil: new Date(Math.min(Date.parse(asOf) + ttl, Date.parse(latest) + 4 * 86_400_000)).toISOString(),
      close: market.closes[symbol]?.[latest],
      benchmarkClose: market.closes[benchmark]?.[latest],
    };
    return this.enqueue(caseId, key, snapshot, parent.runId, decisionId).runId;
  }

  score(market: Market, pendingOnly = false) {
    if (!market.revision || (market.sessions.at(-1) ?? "") > this.timestamp().slice(0, 10))
      throw new Error("Invalid market revision or day");
    return this.db
      .transaction(() => {
        const changes = [];
        const tasks = this.db
          .query<{ decisionId: string; caseId: string; runId: string; horizon: number }, []>(
            `SELECT DISTINCT decisionId,caseId,runId,horizon FROM
          (${pendingOnly ? pendingScores : "SELECT decisionId,horizon FROM scores WHERE state<>'not_applicable'"})
          JOIN decisions USING(decisionId)`,
          )
          .all();
        for (const { decisionId, caseId, runId, horizon } of tasks) {
          const { symbol, benchmark, direction } = this.getCase(caseId).input;
          const { day, close, benchmarkClose } = this.run(runId).snapshot;
          const i = market.sessions.indexOf(day);
          if (i < 0 || !market.sessions[i + horizon]) continue;
          const end = market.sessions[i + horizon];
          const price = market.closes[symbol]?.[end];
          const reference = market.closes[benchmark]?.[end];
          const sign = direction === "short" ? -1 : 1;
          const points = { day, close, benchmarkClose, end, price, reference };
          const mismatch = [
            { ticker: symbol, frozen: close },
            { ticker: benchmark, frozen: benchmarkClose },
          ].find(({ ticker, frozen }) => {
            const supplied = market.closes[ticker]?.[day];
            return supplied !== undefined && Math.abs(supplied - frozen) > 0.010000001;
          });
          const available = !mismatch && price > 0 && reference > 0;
          const ret = (price - close) / close;
          const indexReturn = (reference - benchmarkClose) / benchmarkClose;
          const state = available ? "scored" : "unavailable";
          const result = available
            ? { ...points, directional: sign * ret, benchmark: indexReturn, excess: sign * (ret - indexReturn) }
            : mismatch
              ? { ...points, reason: "快照与行情起点价格不符 " + mismatch.ticker, supplied: market.closes[mismatch.ticker][day] }
              : { ...points, reason: "Missing close for " + (!(price > 0) ? symbol : benchmark) };
          const raw = JSON.stringify(result);
          const prior = this.db
            .query<
              { result: string },
              [string, number, string]
            >("SELECT result FROM scores WHERE decisionId=? AND horizon=? AND revision=?")
            .get(decisionId, horizon, market.revision);
          if (prior) {
            if (raw !== prior.result) throw new Error("Conflicting score revision");
            continue;
          }
          const updated = this.db.run(
            `UPDATE scores SET revision=?,state=?,result=?,created=?
          WHERE decisionId=? AND horizon=? AND state='pending'`,
            [market.revision, state, raw, this.timestamp(), decisionId, horizon],
          );
          if (!updated.changes)
            this.db.run("INSERT INTO scores VALUES (?,?,?,?,?,?)", [decisionId, horizon, market.revision, state, raw, this.timestamp()]);
          changes.push({ decisionId, horizon, revision: market.revision, state, result });
        }
        return changes;
      })
      .immediate();
  }
}
