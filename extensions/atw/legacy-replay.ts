import { readFileSync } from "node:fs";
import { join } from "node:path";
import { firstHit, firstUnseen } from "../../scripts/watch";
import { journalFile, type Entry } from "../journal";
import { dataKey, lastClosedDate, parseCsv, type Row } from "../market-data";
import { isTradingDay, nextTradingDay, prevTradingDay } from "../market-hours";
import type { Market, Submission } from "./contracts";
import { market } from "./inputs";
import { Ledger } from "./ledger";

type Rule = Submission["rules"][number];
type Hit = { day: string; ruleId: number };
type Comparison = {
  id: number;
  symbol: string;
  rules: number;
  eligibleDays: number;
  cursor?: string;
  status: "match" | "mismatch" | "untested" | "unsupported";
  reason?: string;
  legacy: Hit | null;
  atw: Hit | null;
};

function validDate(date: string) {
  return /^\d{4}-\d\d-\d\d$/.test(date) && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().startsWith(date);
}

function translate(entry: Entry, cursor: string): Rule[] {
  if (dataKey(entry.symbol).source !== "yahoo") throw Error("不支持加密货币日历");
  if (entry.unparsed?.length) throw Error("存在 " + entry.unparsed.length + " 条未解析的条件");
  if (!entry.triggers.length) throw Error("没有复查条件");
  if (!validDate(entry.expires) || entry.expires <= cursor) throw Error("到期日无效或不晚于游标");
  return entry.triggers.map(({ all }, i) => {
    const rule: Rule = { expires: entry.expires };
    function fail(reason: string): never {
      throw Error(`规则 ${i + 1} ${reason}`);
    }
    if (!Array.isArray(all) || !all.length) fail("缺少条件");
    for (const c of all) {
      if (c.kind === "date") {
        if (!validDate(c.value) || ![">", ">="].includes(c.op)) fail("日期条件无效");
        const date = c.op === ">" ? new Date(Date.parse(c.value) + 86400000).toISOString().slice(0, 10) : c.value;
        if (date > entry.expires) fail("日期晚于到期日");
        if (!rule.date || date > rule.date) rule.date = date;
      } else if (c.kind === "close") {
        if (c.intraday) fail("不支持盘中价格");
        if (c.symbol !== entry.symbol) fail("不支持跨标的条件");
        if (!Number.isFinite(c.value) || c.value <= 0) fail("价格无效");
        if (c.op === ">") rule.above = Math.max(rule.above ?? 0, c.value);
        else if (c.op === "<") rule.below = Math.min(rule.below ?? Infinity, c.value);
        else fail(`不支持价格运算符 ${c.op}`);
      } else fail("未知条件");
    }
    if (rule.above && rule.below && rule.above >= rule.below) fail("价格区间无效");
    return rule;
  });
}

export type LegacyWatch = { entry: Entry; rules: Rule[]; cursor: string; close: number; benchmarkClose: number };
type Replay = { read: (file: string) => string; ready: LegacyWatch[] };

function bars(root: string, symbol: string, cursor: string, through: string, replay: Replay) {
  const file = join(root, "data", dataKey(symbol).key + ".csv");
  const rows = parseCsv(replay.read(file)).filter((r) => r.date >= cursor && r.date <= through);
  let expected = cursor;
  for (const row of rows) {
    if (row.date !== expected || !(row.c > 0)) throw Error(`${symbol} 日线无效，应为 ${expected}，实际 ${row.date}`);
    expected = nextTradingDay(expected);
  }
  if (expected <= through) throw Error(`${symbol} 缺少 ${expected} 日线`);
  return rows;
}

async function scan(symbol: string, rules: Rule[], feed: Market, now: number): Promise<Hit | null> {
  const ledger = new Ledger(":memory:", () => now);
  try {
    const day = feed.sessions[0];
    const { runId } = ledger.submit({
      symbol,
      rules,
      requestId: "replay",
      question: "只读对照",
      model: "offline/replay",
      direction: null,
      benchmark: "SPY",
      snapshot: {
        asOf: new Date(now).toISOString(),
        validUntil: new Date(now + 1).toISOString(),
        day,
        close: feed.closes[symbol][day],
        benchmarkClose: feed.closes.SPY[day],
        portfolioHash: null,
        policy: { currency: "USD", maxRisk: 0, sides: [] },
      },
    });
    const result = await ledger.resume(
      runId,
      async () => ({ kind: "decision", action: "defer", quantity: 0, reason: "只读对照" }),
      (input) => input.snapshot,
    );
    if (!result.decisionId) throw Error("ATW 未建立对照规则");
    const [first] = ledger.scan(feed, true).sort((a, b) => a.day.localeCompare(b.day) || a.ruleId - b.ruleId);
    return first ? { day: first.day, ruleId: first.ruleId } : null;
  } finally {
    ledger.db.close();
  }
}

async function compare(root: string, entry: Entry, through: string, now: number, replay: Replay): Promise<Comparison> {
  const { id, symbol, triggers } = entry;
  const result: Comparison = {
    id,
    symbol,
    rules: triggers?.length ?? 0,
    eligibleDays: 0,
    status: "unsupported",
    legacy: null,
    atw: null,
  };
  try {
    if (!Number.isFinite(Date.parse(entry.created)) || Date.parse(entry.created) > now) throw Error("决议时间无效");
    const from = firstUnseen(entry.created);
    const cursor = prevTradingDay(from);
    result.cursor = cursor;
    const rules = translate(entry, cursor);
    if (cursor > through) return { ...result, status: "untested", reason: "游标日尚未收盘确认" };
    const spy = bars(root, "SPY", cursor, through, replay);
    const stock = symbol === "SPY" ? spy : bars(root, symbol, cursor, through, replay);
    const prices = (rows: Row[]) => Object.fromEntries(rows.map((row) => [row.date, row.c]));
    const feed = market(
      {
        sessions: spy.map((row) => row.date),
        closes: { SPY: prices(spy), [symbol]: prices(stock) },
        revision: "replay",
      },
      now,
    );
    result.eligibleDays = feed.sessions.filter(
      (day) => day >= from && day <= entry.expires && rules.some((rule) => !rule.date || day >= rule.date),
    ).length;
    const tagged = triggers.map((trigger, i) => ({ ...trigger, label: String(i) }));
    const hit = firstHit({ ...entry, triggers: tagged }, { [symbol]: stock }, from);
    result.legacy = hit ? { day: hit.date, ruleId: Number(hit.label) } : null;
    result.atw = await scan(symbol, rules, feed, now);
    if (result.legacy?.day !== result.atw?.day || result.legacy?.ruleId !== result.atw?.ruleId) {
      const reason = hit && hit.date > entry.expires ? "旧监控在到期后仍命中，ATW 已停止检查" : "首次命中日期或规则不同";
      return { ...result, status: "mismatch", reason };
    }
    replay.ready.push({ entry, rules, cursor, close: stock[0].c, benchmarkClose: spy[0].c });
    if (!result.eligibleDays) return { ...result, status: "untested", reason: "尚无可复查的收盘日" };
    if (hit && through > entry.expires) result.reason = "首次命中一致，ATW 不为已过期的历史命中创建复评任务";
    return { ...result, status: "match" };
  } catch (error) {
    return { ...result, reason: (error as Error).message };
  }
}

export async function prepareReplay(root: string, now: number) {
  const files = new Map<string, string>();
  const replay: Replay = {
    ready: [],
    read(file) {
      if (!files.has(file)) files.set(file, readFileSync(file, "utf8"));
      return files.get(file)!;
    },
  };
  const journal: Entry[] = JSON.parse(replay.read(journalFile(root)));
  const statuses: Entry["status"][] = ["open", "noted", "triggered", "expired", "superseded", "closed"];
  if (
    !Array.isArray(journal) ||
    journal.some(
      (e) =>
        !statuses.includes(e?.status) ||
        (e.status === "open" && (!Number.isInteger(e.id) || typeof e.symbol !== "string" || !Array.isArray(e.triggers))),
    )
  )
    throw Error("决议台账格式无效");
  const last = lastClosedDate("yahoo", "America/New_York", now);
  const through = isTradingDay(last) ? last : prevTradingDay(last);
  const entries: Comparison[] = [];
  for (const entry of journal) {
    if (entry.status === "open") entries.push(await compare(root, entry, through, now, replay));
  }
  const counts = {
    entries: entries.length,
    rules: entries.reduce((sum, e) => sum + e.rules, 0),
    comparable: entries.filter((e) => e.status === "match" || e.status === "mismatch").length,
    unsupported: entries.filter((e) => e.status === "unsupported").length,
    mismatched: entries.filter((e) => e.status === "mismatch").length,
    untested: entries.filter((e) => e.status === "untested").length,
  };
  return {
    report: { through, counts, entries },
    unparsed: journal.reduce((n, e) => n + (e.status === "open" && Array.isArray(e.unparsed) ? e.unparsed.length : 0), 0),
    ready: replay.ready,
    verify() {
      for (const [file, body] of files) if (readFileSync(file, "utf8") !== body) throw Error("旧台账或日线在核验期间已改变，请重新迁移");
    },
  };
}

export async function replayJournal(root: string, now = Date.now()) {
  return (await prepareReplay(root, now)).report;
}
