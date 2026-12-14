import type { Database } from "bun:sqlite";
import { parseAtwReviewArgs, pinInput } from "../atw-review";
import { isTradingDay, nextTradingDay } from "../market-hours";
import { briefId, closedSession, validateBrief } from "./handoff";
import type { Brief } from "./ask";

export type ResearchWatch = {
  symbol: string;
  briefId: string;
  created: string;
  expires: string;
  nextCheck: string;
  thesis: string;
  counter: string;
  next: string;
  model: string;
  state: "active" | "stopped";
};

export function readResearchWatches(db: Database): ResearchWatch[] {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='research_watches'").get()) return [];
  return db.query<ResearchWatch, []>("SELECT * FROM research_watches ORDER BY symbol").all();
}

type Basis = Omit<ResearchWatch, "state" | "nextCheck" | "expires">;
const clean = (s: string) =>
  s
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/[\w.+%-]{1,64}@[\w.-]{1,255}/g, "（邮箱已隐藏）")
    .trim()
    .slice(0, 600);

export function subscribe(db: Database, basis: Basis, day: string, manual = false, now = Date.now()) {
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
    !isTradingDay(day) ||
    !(Date.parse(basis.created) <= now) ||
    closedSession(Date.parse(basis.created)) !== day
  )
    throw Error("研究基准日期无效");
  let expires = day,
    nextCheck = day;
  for (let i = 1; i <= 20; i++) {
    expires = nextTradingDay(expires);
    if (i === 5) nextCheck = expires;
  }
  const closed = closedSession(now);
  if (expires < closed) throw Error("已超出 20 个交易日，请先更新研究。");
  return db
    .transaction(() => {
      db.exec(`CREATE TABLE IF NOT EXISTS research_watches(
      symbol TEXT PRIMARY KEY, briefId TEXT NOT NULL, created TEXT NOT NULL, expires TEXT NOT NULL,
      nextCheck TEXT NOT NULL, thesis TEXT NOT NULL, counter TEXT NOT NULL, next TEXT NOT NULL,
      model TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('active','stopped')))`);
      const previous = readResearchWatches(db).find((w) => w.symbol === basis.symbol);
      if (previous) {
        if (!manual && previous.state === "stopped") return previous;
        if (
          previous.briefId === basis.briefId ||
          previous.created >= basis.created ||
          (basis.briefId.startsWith("run-") && previous.expires >= closed && !previous.briefId.startsWith("run-"))
        ) {
          if (manual && previous.state === "stopped") {
            db.query("UPDATE research_watches SET state='active' WHERE symbol=?").run(basis.symbol);
            previous.state = "active";
          }
          return previous;
        }
      }
      const watch: ResearchWatch = {
        ...basis,
        thesis: clean(basis.thesis),
        counter: clean(basis.counter),
        next: clean(basis.next),
        nextCheck,
        expires,
        state: "active",
      };
      db.query(
        `INSERT OR REPLACE INTO research_watches(symbol,briefId,created,expires,nextCheck,thesis,counter,next,model,state)
      VALUES (?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        watch.symbol,
        watch.briefId,
        watch.created,
        expires,
        nextCheck,
        watch.thesis,
        watch.counter,
        watch.next,
        watch.model,
        watch.state,
      );
      return watch;
    })
    .immediate();
}

export function watchBrief(db: Database, root: string, brief: Brief, manual = false, env = process.env, now = Date.now()) {
  const { symbol, created } = brief;
  const market = brief.steps.find((s) => s.market)?.market;
  if (!market) throw Error("缺少研究基准行情。");
  const { answer, reason, challenge, next, trace } = validateBrief(brief, symbol, {
    day: market.end,
    close: Number(market.close),
    asOf: created,
  });
  const args = parseAtwReviewArgs([symbol, "-q", "研究 " + symbol], env);
  if (!("input" in args)) throw Error("股票代码无效");
  const model = pinInput(args.input, root, env).model;
  const tests = trace?.hypotheses.map((h) => h.name + " · " + h.test).join("；");
  return subscribe(
    db,
    {
      symbol,
      briefId: briefId(brief),
      created,
      model,
      thesis: answer.text + " " + reason.text,
      counter: challenge.text,
      next: [next.text, tests].filter(Boolean).join(" "),
    },
    market.end,
    manual,
    now,
  );
}

export function manageWatches(db: Database, root: string, args: string[], env = process.env, now = Date.now()) {
  if (!args.length) return readResearchWatches(db);
  const [action, raw] = args;
  const symbol = raw?.toUpperCase();
  if (args.length !== 2 || !symbol || !["add", "stop"].includes(action)) throw Error("用法：just atw watchlist [add|stop 股票代码]");
  if (action === "stop") {
    if (!readResearchWatches(db).some((w) => w.symbol === symbol)) throw Error("没有该股票的研究跟踪。");
    db.transaction(() => {
      db.query("UPDATE research_watches SET state='stopped' WHERE symbol=?").run(symbol);
      if (db.query("SELECT 1 FROM pragma_table_info('event_reviews') WHERE name='briefId'").get())
        db.query(
          `UPDATE runs SET state='cancelled',leaseUntil=NULL WHERE state IN ('queued','retry_due','running')
          AND runId IN (SELECT runId FROM event_reviews WHERE symbol=? AND briefId IS NOT NULL)`,
        ).run(symbol);
    }).immediate();
    return { symbol, state: "stopped" };
  }
  if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='briefs'").get()) {
    const row = db
      .query<{ id: string; body: string }, [string]>(
        `SELECT id,body FROM briefs WHERE length(body)<=2000000 AND json_valid(body)
      AND json_extract(body,'$.symbol')=? AND json_extract(body,'$.synthesis.answer.text') IS NOT NULL
      ORDER BY json_extract(body,'$.created') DESC,rowid DESC LIMIT 1`,
      )
      .get(symbol);
    if (row) {
      const brief = JSON.parse(row.body);
      if (briefId(brief) !== row.id) throw Error("研究简报校验失败。");
      return watchBrief(db, root, brief, true, env, now);
    }
  }
  const existing = readResearchWatches(db).find(w => w.symbol === symbol);
  if (existing?.briefId.startsWith("run-")) {
    return subscribe(db, existing, closedSession(Date.parse(existing.created)), true, now);
  }
  throw Error("请先完成该股票的自主研究并交付简报。");
}
