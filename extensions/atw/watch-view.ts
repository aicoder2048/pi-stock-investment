import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, type Condition, type Entry, type Trigger } from "../journal";
import { ROOT } from "../market-data";
import type { Submission } from "./contracts";

type Rule = Submission["rules"][number];
type Check = { at: string; open: number; hits: number[] };
type Event = { at: string; event: "intraday-alert" | "atw-intraday" | "atw-hit"; symbol: string; id: number; detail: string };
type WatchView = { open: Entry[]; checks: Check[]; events: Event[] };
type Decision = {
  id: number;
  decisionId: string;
  created: string;
  symbol: string;
  question: string;
  action: string;
  entry: string | null;
};

function trigger(symbol: string, rule: Rule, label?: string): Trigger {
  const all: Condition[] = [];
  if (rule.above !== undefined) all.push({ kind: "close", symbol, op: ">", value: rule.above });
  if (rule.below !== undefined) all.push({ kind: "close", symbol, op: "<", value: rule.below });
  if (rule.date) all.push({ kind: "date", op: ">=", value: rule.date });
  return { text: all.map(describe).join(" 且 "), all, label };
}

function project(db: Database): WatchView {
  const tables = new Set(
    db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((row) => row.name),
  );
  const imported = tables.has("legacy_imports");
  const decisions = new Map(
    db
      .query<Decision, []>(
        `
    SELECT d.decisionId, d.created, c.symbol, json_extract(c.input,'$.question') AS question,
      json_extract(d.body,'$.action') AS action,
      ${imported ? "coalesce(i.legacyId, d.rowid + (SELECT coalesce(max(legacyId),0) FROM legacy_imports)) AS id, i.entry" : "d.rowid AS id, NULL AS entry"}
    FROM decisions d JOIN cases c USING(caseId)
    ${imported ? "LEFT JOIN legacy_imports i USING(decisionId)" : ""}`,
      )
      .all()
      .map((row) => [row.decisionId, row]),
  );
  const armed = db
    .query<{ decisionId: string; ruleId: number; rule: string }, []>(
      `
    SELECT w.decisionId, w.ruleId, w.rule FROM watches w JOIN cases c ON c.currentDecisionId=w.decisionId
    WHERE w.state='armed' AND c.closedAt IS NULL ORDER BY w.rowid`,
    )
    .all();
  const open = new Map<string, Entry>();
  const actions: Record<string, string> = { approve: "已批准", reject: "已否决", defer: "暂缓" };
  for (const { decisionId, ruleId, rule } of armed) {
    const { id, created, symbol, question, action, entry } = decisions.get(decisionId)!;
    const source: Entry | null = entry && JSON.parse(entry);
    const parsed: Rule = JSON.parse(rule);
    let item = open.get(decisionId);
    if (!item) {
      item = {
        id,
        created,
        symbol,
        question,
        status: "open",
        triggers: [],
        expires: parsed.expires,
        unparsed: [],
        report: "reports/atw.html",
        recommendation: source
          ? ["旧台账迁入", source.recommendation].filter(Boolean).join(" · ")
          : "ATW · " + (actions[action] ?? "见议题看板"),
      };
      open.set(decisionId, item);
    }
    if (parsed.expires > item.expires) item.expires = parsed.expires;
    item.triggers.push(trigger(symbol, parsed, source?.triggers[ruleId]?.label));
  }
  const events: Event[] = [];
  const checks: Check[] = [];
  if (tables.has("watch_checks")) {
    const rows = db
      .query<{ at: string; open: number; hits: string }, []>("SELECT at,open,hits FROM watch_checks ORDER BY rowid DESC LIMIT 30")
      .all()
      .reverse();
    for (const { at, open, hits } of rows) {
      const ids = [...new Set<string>(JSON.parse(hits))];
      checks.push({ at, open, hits: ids.map((id) => decisions.get(id)!.id) });
      for (const decisionId of ids) {
        const { symbol, id } = decisions.get(decisionId)!;
        events.push({ event: "atw-hit", at, symbol, id, detail: "收盘条件命中，复评进度见 ATW 议题看板。" });
      }
    }
  }
  if (tables.has("intraday_alerts")) {
    for (const row of db
      .query<
        { at: string; decisionId: string; detail: string },
        []
      >("SELECT detected AS at,decisionId,detail FROM intraday_alerts ORDER BY rowid DESC LIMIT 60")
      .all()) {
      const { id, symbol } = decisions.get(row.decisionId)!;
      events.push({ event: "intraday-alert", at: row.at, symbol, id, detail: row.detail });
    }
  }
  if (tables.has("intraday_reviews")) {
    for (const row of db
      .query<
        { at: string; decisionId: string; detail: string },
        []
      >("SELECT r.created AS at,i.decisionId,i.detail FROM intraday_reviews i JOIN runs r USING(runId) ORDER BY i.rowid DESC LIMIT 60")
      .all()) {
      const { id, symbol } = decisions.get(row.decisionId)!;
      events.push({ event: "atw-intraday", at: row.at, symbol, id, detail: row.detail });
    }
  }
  return { open: [...open.values()], checks, events };
}

export function watchView(root = ROOT): WatchView {
  const path = join(root, ".atw-review", "ledger.sqlite");
  if (!existsSync(path)) return { open: [], checks: [], events: [] };
  using db = new Database(path, { readonly: true });
  return db.transaction(() => project(db)).deferred();
}
