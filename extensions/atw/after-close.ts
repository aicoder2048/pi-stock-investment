import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dataKey, lastClosedDate, parseCsv } from "../market-data";
import { isTradingDay, nextTradingDay, prevTradingDay } from "../market-hours";
import type { Market, Snapshot, Submission } from "./contracts";
import { Ledger, pendingScores } from "./ledger";
import { currentSnapshot } from "./inputs";
import { validateMarket } from "./market-validation";

function localMarket(root: string, db: Database, day: string): Market | undefined {
  const active = db
    .query<{ input: string; snapshot: string }, []>(
      `SELECT c.input, r.snapshot FROM decisions d JOIN cases c USING(caseId) JOIN runs r USING(runId)
       WHERE d.decisionId IN (SELECT decisionId FROM watches WHERE state='armed' UNION SELECT decisionId FROM (${pendingScores})
          UNION SELECT baseDecisionId FROM runs WHERE workflow='reassess@1' AND state IN ('queued','retry_due','running'))`,
    )
    .all();
  if (!active.length) return;
  const starts = new Map<string, string>();
  const anchors = active.map((row) => {
    const { symbol, benchmark } = JSON.parse(row.input) as Submission;
    const snapshot = JSON.parse(row.snapshot) as Snapshot;
    const start = snapshot.day;
    if (start > day || !isTradingDay(start) || new Date(start).toISOString().slice(0, 10) !== start)
      throw Error(`${symbol} 决议快照交易日无效 ${start}`);
    for (const ticker of [symbol, benchmark, "SPY"]) {
      if (dataKey(ticker).source !== "yahoo" || !/^[A-Z][A-Z0-9]*(?:[.-][A-Z])?$/.test(ticker))
        throw Error(`仅支持美股交易日历，无法核验 ${ticker}`);
      const first = starts.get(ticker);
      if (!first || start < first) starts.set(ticker, start);
    }
    return { symbol, benchmark, snapshot };
  });

  const sessions: string[] = [];
  for (let d = starts.get("SPY")!; d <= day; d = nextTradingDay(d)) sessions.push(d);
  const calendar = new Set(sessions);
  const closes: Market["closes"] = {};
  const sources = new Map<string, string>();
  for (const ticker of [...starts.keys()].sort()) {
    const path = join(root, "data", dataKey(ticker).key + ".csv");
    if (!existsSync(path)) throw Error(`缺少 ${path}，请先更新本地日线`);
    const text = readFileSync(path, "utf8");
    sources.set(ticker, createHash("sha256").update(text).digest("hex"));
    const start = starts.get(ticker)!;
    const rows = parseCsv(text).filter((r) => r.date >= start && r.date <= day);
    for (const row of rows) if (!calendar.has(row.date)) throw Error(`${ticker} 非交易日日线 ${row.date}`);
    closes[ticker] = Object.fromEntries(rows.map((r) => [r.date, r.c]));
  }
  const revision = "local-" + createHash("sha256").update(JSON.stringify(closes)).digest("hex");
  for (const start of new Set(starts.values())) {
    const group = Object.fromEntries(Object.entries(closes).filter(([ticker]) => starts.get(ticker) === start));
    const report = validateMarket(root, { revision, sessions: sessions.slice(sessions.indexOf(start)), closes: group });
    if (!report.ok || report.warnings.length) throw Error([...report.errors, ...report.warnings].join("\n"));
    for (const [ticker, hash] of Object.entries(report.sources)) {
      if (hash !== sources.get(ticker)) throw Error(`${ticker} 日线在读取期间发生变化，请重试`);
    }
  }
  for (const { symbol, benchmark, snapshot } of anchors) {
    for (const [ticker, frozen] of [
      [symbol, snapshot.close],
      [benchmark, snapshot.benchmarkClose],
    ] as const) {
      if (!Number.isFinite(frozen) || Math.abs(closes[ticker][snapshot.day] - frozen) > 0.010000001)
        throw Error(`${ticker} ${snapshot.day} 日线与决议快照不符`);
    }
  }
  return { sessions, revision, closes };
}

export function closeSnapshot(root: string, db: Database, input: Submission, allowRefresh: boolean, now = Date.now()): Snapshot {
  const { snapshot, symbol, benchmark } = input;
  const current = currentSnapshot(snapshot, root, now);
  if (!allowRefresh || Date.parse(current.validUntil) > now) return current;
  const last = lastClosedDate("yahoo", "America/New_York", now);
  const day = isTradingDay(last) ? last : prevTradingDay(last);
  if (day < snapshot.day) return current;
  const feed = localMarket(root, db, day);
  if (!feed || !(feed.closes[symbol]?.[day] > 0 && feed.closes[benchmark]?.[day] > 0)) throw Error("缺少有效复评日线");
  const ttl = Math.min(4 * 3600000, Date.parse(snapshot.validUntil) - Date.parse(snapshot.asOf));
  return {
    ...current,
    day,
    close: feed.closes[symbol][day],
    benchmarkClose: feed.closes[benchmark][day],
    asOf: new Date(now).toISOString(),
    validUntil: new Date(now + ttl).toISOString(),
  };
}

function preview(path: string) {
  using source = new Database(path, { readonly: true });
  return Database.deserialize(source.serialize());
}

export async function afterClose(root: string, apply = false, now = Date.now()) {
  const path = join(root, ".atw-review", "ledger.sqlite");
  const last = lastClosedDate("yahoo", "America/New_York", now);
  const day = isTradingDay(last) ? last : prevTradingDay(last);
  const summary = { dryRun: !apply, day };
  if (!existsSync(path)) return { ...summary, revision: null, hits: [], scores: [], resumeRunIds: [] };

  using db = apply ? new Database(path, { readwrite: true, create: false }) : preview(path);
  const ledger = new Ledger(db, () => now);
  return db
    .transaction(() => {
      const feed = localMarket(root, db, day);
      const open = db.query<{ n: number }, []>("SELECT COUNT(DISTINCT decisionId) n FROM watches WHERE state='armed'").get()!.n;
      const hits = feed ? ledger.scan(feed, !apply) : [];
      if (apply)
        db.run("INSERT INTO watch_checks VALUES(?,?,?)", [
          new Date(now).toISOString(),
          open,
          JSON.stringify([...new Set(hits.filter((h) => h.runId).map((h) => h.decisionId))]),
        ]);
      const scores = feed ? ledger.score(feed, true) : [];
      const resumeRunIds = db
        .query<{ runId: string }, [number]>(
          `SELECT runId FROM runs WHERE workflow='reassess@1'
         AND (state IN ('queued','retry_due') OR (state='running' AND leaseUntil<=?)) ORDER BY rowid`,
        )
        .all(now)
        .map((r) => r.runId);
      return { ...summary, revision: feed?.revision ?? null, hits, scores, resumeRunIds };
    })
    .immediate();
}
