import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dataKey, fetchIntraday, localParts, parseCsv, type Quote } from "../market-data";
import { isTradingDay, marketDays, nextTradingDay, prevTradingDay } from "../market-hours";
import type { Market, Snapshot, Submission } from "./contracts";
import { currentSnapshot } from "./inputs";
import { Ledger } from "./ledger";
import { validateMarket } from "./market-validation";

type Rule = Submission["rules"][number];
type Watch = { symbol: string; decisionId: string; ruleId: number; rule: Rule; benchmark: string; snapshot: Snapshot; created: string };
const eastern = (ms: number) => localParts(ms, "America/New_York");

function active(db: Database, day: string): Watch[] {
  return db
    .query<Omit<Watch, "rule" | "snapshot"> & { rule: string; snapshot: string }, []>(
      `SELECT c.symbol, w.decisionId, w.ruleId, w.rule, json_extract(c.input,'$.benchmark') AS benchmark, r.snapshot, d.created
     FROM watches w JOIN decisions d USING(decisionId) JOIN cases c USING(caseId) JOIN runs r USING(runId)
     WHERE w.state='armed' AND c.closedAt IS NULL AND c.currentDecisionId=w.decisionId ORDER BY w.rowid`,
    )
    .all()
    .map((w) => ({ ...w, rule: JSON.parse(w.rule) as Rule, snapshot: JSON.parse(w.snapshot) as Snapshot }))
    .filter(
      ({ rule }) => (rule.above !== undefined || rule.below !== undefined) && day <= rule.expires && (!rule.date || day >= rule.date),
    );
}

function checkQuote(symbol: string, quote: Quote, day: string, now: number) {
  const time = Date.parse(quote.time);
  if (!Number.isFinite(time) || time > now || now - time > 30 * 60_000 || eastern(time).date !== day || eastern(time).minutes < 570)
    throw Error("盘中报价过期或时点无效");
  const { price, low, high, prevClose } = quote;
  if (
    quote.symbol !== dataKey(symbol).key ||
    ![price, low, high, prevClose].every((v) => Number.isFinite(v) && v > 0) ||
    low > price ||
    price > high
  )
    throw Error("报价标的或价格范围无效");
}

export function watchPrices(root: string, watch: Pick<Watch, "symbol" | "benchmark" | "snapshot">, prev: string) {
  const { symbol, benchmark, snapshot } = watch;
  const start = snapshot.day;
  if (start > prev || !isTradingDay(start) || new Date(start).toISOString().slice(0, 10) !== start) throw Error("决议快照日期无效");
  const sessions: string[] = [];
  for (let d = start; d <= prev; d = nextTradingDay(d)) sessions.push(d);
  const closes: Market["closes"] = {};
  for (const ticker of new Set([symbol, benchmark])) {
    const key = dataKey(ticker);
    if (key.source !== "yahoo") throw Error("仅支持美股交易日历");
    const rows = parseCsv(readFileSync(join(root, "data", key.key + ".csv"), "utf8"));
    closes[ticker] = Object.fromEntries(rows.filter((r) => r.date >= start && r.date <= prev).map((r) => [r.date, r.c]));
  }
  const report = validateMarket(root, { revision: "intraday", sessions, closes });
  if (!report.ok || report.warnings.length) throw Error([...report.errors, ...report.warnings].join("，"));
  const close = closes[symbol][prev],
    benchmarkClose = closes[benchmark][prev];
  if (
    ![snapshot.close, snapshot.benchmarkClose].every((v) => Number.isFinite(v) && v > 0) ||
    Math.abs(snapshot.close - closes[symbol][start]) > 0.010000001 ||
    Math.abs(snapshot.benchmarkClose - closes[benchmark][start]) > 0.010000001
  )
    throw Error("原决议收盘价与本地日线不符");
  return { close, benchmarkClose };
}

function crossing({ rule, created, symbol }: Watch, quote: Quote, close: number, pct: number) {
  const { above, below } = rule;
  const { low, high, price, time, prevClose } = quote;
  const inside = (v: number) => (above === undefined || v > above) && (below === undefined || v < below);
  if (inside(close) || inside(prevClose) || Date.parse(created) > Date.parse(time)) return;
  const currentlyInside = inside(price);
  const since = eastern(Date.parse(created));
  if (!currentlyInside && ((since.date === eastern(Date.parse(time)).date && since.minutes >= 570) || (!inside(low) && !inside(high))))
    return;
  const depth =
    Math.min(above === undefined ? Infinity : (price - above) / above, below === undefined ? Infinity : (below - price) / below) * 100;
  const lines = [above !== undefined ? "高于 " + above : "", below !== undefined ? "低于 " + below : ""].filter(Boolean).join(" 且 ");
  const detail = `${symbol} 收盘条件「${lines}」盘中触及，昨收 ${close}，日内 ${low}–${high}，现价 ${price}（${time}），尚未收盘。`;
  return { detail, urgent: currentlyInside && depth + 1e-10 >= pct };
}

function memoryCopy(path: string) {
  using source = new Database(path, { readonly: true });
  return Database.deserialize(source.serialize());
}

export async function intraday(
  root: string,
  apply = false,
  clock?: number,
  fetchQuote = (symbol: string) => fetchIntraday(symbol, AbortSignal.timeout(20_000)),
) {
  const { date: day, minutes } = eastern(clock ?? Date.now());
  const early = marketDays(Number(day.slice(0, 4))).some((d) => d.date === day && d.close);
  const closeMinute = early ? 780 : 960;
  const open = isTradingDay(day) && minutes >= 570 && minutes < closeMinute;
  const result = {
    day,
    open,
    dryRun: !apply,
    alerts: [] as { symbol: string; detail: string }[],
    urgent: [] as { symbol: string; detail: string }[],
    resumeRunIds: [] as string[],
    errors: [] as string[],
  };
  const path = join(root, ".atw-review", "ledger.sqlite");
  if (!open || !existsSync(path)) return result;
  const pct = Number(process.env.INTRADAY_REVIEW_PCT ?? 2);
  if (!Number.isFinite(pct) || pct <= 0) throw Error("INTRADAY_REVIEW_PCT 必须为正数");
  using db = apply ? new Database(path, { readwrite: true, create: false }) : memoryCopy(path);
  const symbols = [...new Set(active(db, day).map((w) => w.symbol))];
  if (!symbols.length) return result;
  const quotes = new Map<string, Quote>();
  for (const symbol of symbols) {
    try {
      quotes.set(symbol, await fetchQuote(symbol));
    } catch (e) {
      result.errors.push(symbol + " · " + String(e));
    }
  }
  const now = clock ?? Date.now();
  const asOf = eastern(now);
  if (asOf.date !== day || asOf.minutes >= closeMinute) return { ...result, open: false };
  const prev = prevTradingDay(day);
  const ledger = new Ledger(db, () => now);
  return db
    .transaction(() => {
      db.exec(`CREATE TABLE IF NOT EXISTS intraday_alerts (
      decisionId TEXT NOT NULL,ruleId INTEGER NOT NULL,day TEXT NOT NULL,detail TEXT NOT NULL,detected TEXT NOT NULL,
      PRIMARY KEY(decisionId,ruleId,day), FOREIGN KEY(decisionId,ruleId) REFERENCES watches)`);
      const groups = new Map<string, Watch[]>();
      for (const w of active(db, day)) {
        const group = groups.get(w.decisionId) ?? [];
        group.push(w);
        groups.set(w.decisionId, group);
      }
      for (const [decisionId, watches] of groups) {
        const { symbol } = watches[0];
        const q = quotes.get(symbol);
        if (!q) continue;
        let prices: ReturnType<typeof watchPrices>;
        try {
          checkQuote(symbol, q, day, now);
          prices = watchPrices(root, watches[0], prev);
          if (Math.abs(q.prevClose - prices.close) > 0.010000001) throw Error("报价昨收与本地日线不符");
        } catch (e) {
          result.errors.push(symbol + " · " + String(e));
          continue;
        }
        const urgent: string[] = [];
        for (const w of watches) {
          const hit = crossing(w, q, prices.close, pct);
          if (!hit) continue;
          if (hit.urgent) urgent.push(hit.detail);
          const insertion = db.run("INSERT OR IGNORE INTO intraday_alerts VALUES(?,?,?,?,?)", [
            decisionId,
            w.ruleId,
            day,
            hit.detail,
            new Date(now).toISOString(),
          ]);
          if (insertion.changes) result.alerts.push({ symbol, detail: hit.detail });
        }
        if (urgent.length) {
          const runId = ledger.intradayReview(decisionId, day, urgent.join("\n"), (parent) =>
            currentSnapshot({ ...parent, ...prices, day: prev }, root, now),
          );
          if (runId) {
            result.urgent.push({ symbol, detail: urgent.join("\n") });
            if (apply) result.resumeRunIds.push(runId);
          }
        }
      }
      return result;
    })
    .immediate();
}
