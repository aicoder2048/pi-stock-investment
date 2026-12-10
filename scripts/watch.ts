/**
 * watch.ts — the after-close check: is any open review condition in the decision journal met?
 *
 *   just watch            check, and convene the committee (just review) for what triggered
 *   just watch --dry-run  only list what would trigger; changes nothing, runs nothing
 *
 * No language model here: plain code compares daily closes (data/, updated first via getDaily)
 * with the conditions the PM wrote (journal.ts). Every daily bar after the decision counts, so
 * a run after days with the Mac off still finds the day a condition was met. A line fires when
 * it turns true, not while it stays true (see firstHit).
 *
 * Triggered → the entry is marked "triggered", then `just review SYMBOL --context "…"` runs with
 * the old plan and what happened; if that review fails the entry goes back to "open".
 * Past its expiry without triggering → "expired".
 *
 * Safety: at most WATCH_MAX_REVIEWS (default 3) committee runs a day, counted in
 * journal/watch-log.jsonl; COMMITTEE_WATCH=off turns the whole check off.
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, loadJournal, saveJournal, type Condition, type Entry } from "../extensions/journal";
import { dataKey, getDaily, ROOT, type Row } from "../extensions/market-data";

// ============================================================================
// Pure helpers (exported for tests)
// ============================================================================

/** US Eastern date and minutes of an ISO time. */
export function eastern(iso: string): { date: string; minutes: number } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(iso))
      .map((x) => [x.type, x.value]),
  );
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}

/** The first bar date a decision had not seen: its own day counts only if made before the 16:00 close. */
export function firstUnseen(created: string, crypto = false): string {
  if (crypto) return new Date(Date.parse(created.slice(0, 10)) + 86_400_000).toISOString().slice(0, 10); // UTC days
  const et = eastern(created);
  return et.minutes < 16 * 60 ? et.date : new Date(Date.parse(et.date) + 86_400_000).toISOString().slice(0, 10);
}

const cmp = (a: number, op: string, b: number) => (op === ">" ? a > b : op === ">=" ? a >= b : op === "<" ? a < b : a <= b);

export interface Hit {
  date: string;
  trigger: string; // readable conditions
  label?: string;
  closes: Record<string, number>; // the closes that met it
}

/**
 * The first day after the decision on which a trigger turned true. Each line starts from its
 * state on the last bar the decision saw, so a line already true then ("收盘 < 150" at 133)
 * fires only after it has been false and becomes true again.
 * closes: symbol → bars. A close condition on a day its symbol has no bar is not met.
 */
export function firstHit(entry: Entry, closes: Record<string, Row[]>, from: string): Hit | undefined {
  const byDay: Record<string, Map<string, number>> = {};
  for (const [sym, rows] of Object.entries(closes)) byDay[sym] = new Map(rows.map((r) => [r.date, r.c]));
  const all = [...new Set(Object.values(byDay).flatMap((m) => [...m.keys()]))].sort();
  const base = all.filter((d) => d < from).at(-1);
  const days = all.filter((d) => d >= from);
  const holds = (t: Entry["triggers"][number], d: string, seen: Record<string, number> = {}) =>
    t.all.every((c: Condition) => {
      if (c.kind === "date") return c.op === ">" ? d > c.value : d >= c.value;
      const close = byDay[c.symbol]?.get(d);
      if (close === undefined) return false;
      seen[c.symbol] = Math.round(close * 100) / 100;
      return cmp(close, c.op, c.value);
    });
  const prev = entry.triggers.map((t) => (base ? holds(t, base) : false));
  for (const d of days) {
    for (const [i, t] of entry.triggers.entries()) {
      const seen: Record<string, number> = {};
      const now = holds(t, d, seen);
      if (now && !prev[i]) return { date: d, trigger: t.all.map(describe).join(" 且 "), label: t.label, closes: seen };
      prev[i] = now;
    }
  }
  return undefined;
}

/** The --context for the review: what was decided, what happened. */
export function reviewContext(e: Entry, hit: Hit): string {
  const actual = Object.entries(hit.closes)
    .map(([s, c]) => `${s} 收盘 ${c}`)
    .join("，");
  return [
    `上次投委会决议（台账 #${e.id}，${e.created.slice(0, 10)}，建议：${e.recommendation ?? "见报告"}）的复查条件在 ${hit.date} 收盘时满足：${hit.trigger}${hit.label ? `（${hit.label}）` : ""}${actual ? `；实际 ${actual}` : ""}。`,
    e.plan ? `上次的执行计划：\n${e.plan}` : "",
    "请按现在的数据重新评估：原计划是否仍然成立，现在应该怎么做。",
  ]
    .filter(Boolean)
    .join("\n");
}

// ============================================================================
// Log
// ============================================================================

const logFile = (root = ROOT) => join(root, "journal", "watch-log.jsonl");

function log(rec: Record<string, unknown>, root = ROOT) {
  mkdirSync(dirname(logFile(root)), { recursive: true });
  appendFileSync(logFile(root), JSON.stringify({ at: new Date().toISOString(), ...rec }) + "\n");
}

export function reviewsToday(today: string, root = ROOT): number {
  if (!existsSync(logFile(root))) return 0;
  return readFileSync(logFile(root), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((r) => r.event === "review" && eastern(r.at).date === today).length;
}

// ============================================================================
// Run
// ============================================================================

function review(symbol: string, context: string): Promise<boolean> {
  return new Promise((done) => {
    const p = spawn("bun", ["scripts/review.ts", symbol, "--context", context], { cwd: ROOT, stdio: "inherit" });
    p.on("close", (code) => done(code === 0));
    p.on("error", () => done(false));
  });
}

if (import.meta.main) {
  const dry = process.argv.includes("--dry-run");
  if (process.env.COMMITTEE_WATCH === "off") {
    console.log("检查已关闭（COMMITTEE_WATCH=off）。");
    process.exit(0);
  }
  const max = Number(process.env.WATCH_MAX_REVIEWS ?? 3);
  const today = eastern(new Date().toISOString()).date;
  const entries = loadJournal();
  const open = entries.filter((e) => e.status === "open");
  console.log(`━━ 收盘后检查 ${today}${dry ? "（演练：不改台账、不开会）" : ""}：台账里 ${open.length} 条等待复查`);

  // closes for every symbol any open condition mentions (getDaily fetches what is missing)
  const symbols = [...new Set(open.flatMap((e) => e.triggers.flatMap((t) => t.all.flatMap((c) => (c.kind === "close" ? [c.symbol] : [])))))];
  const closes: Record<string, Row[]> = {};
  for (const s of symbols) {
    try {
      closes[s] = (await getDaily(s)).rows.slice(-400);
    } catch (e) {
      console.log(`  ⚠️ ${s} 行情没取到：${(e as Error).message}（这次跳过和它有关的条件）`);
    }
  }

  const hits: { e: Entry; hit: Hit }[] = [];
  for (const e of open) {
    const crypto = dataKey(e.symbol).source === "binance";
    const hit = firstHit(e, closes, firstUnseen(e.created, crypto));
    if (hit) hits.push({ e, hit });
    else if (today > e.expires) {
      console.log(`  · #${e.id} ${e.symbol}：${e.expires} 到期，没有触发 → 已过期`);
      if (!dry) Object.assign(e, { status: "expired", updated: new Date().toISOString(), note: "到期没有触发" });
    } else {
      const last = closes[e.symbol]?.at(-1);
      console.log(`  · #${e.id} ${e.symbol}：没有触发${last ? `（最新收盘 ${last.date} ${last.c.toFixed(2)}）` : ""}，${e.expires} 到期`);
    }
  }
  if (!dry) saveJournal(entries);

  let budget = Math.max(0, max - reviewsToday(today));
  for (const { e, hit } of hits) {
    const what = `#${e.id} ${e.symbol}：${hit.date} ${hit.trigger}${hit.label ? `（${hit.label}）` : ""}`;
    if (dry) {
      console.log(`  ▶ 会触发 ${what}`);
      continue;
    }
    if (budget <= 0) {
      console.log(`  ⏸ ${what}：今天已经开了 ${max} 次会（WATCH_MAX_REVIEWS），明天再处理`);
      log({ event: "deferred", id: e.id, symbol: e.symbol });
      continue;
    }
    budget--;
    console.log(`  ▶ 触发 ${what} → 召集投委会`);
    const fresh = loadJournal(); // reload: a review records into the journal
    Object.assign(fresh.find((x) => x.id === e.id)!, { status: "triggered", updated: new Date().toISOString(), note: `${hit.date} ${hit.trigger}` });
    saveJournal(fresh);
    log({ event: "review", id: e.id, symbol: e.symbol, hit });
    const ok = await review(e.symbol, reviewContext(e, hit));
    if (!ok) {
      const again = loadJournal();
      Object.assign(again.find((x) => x.id === e.id)!, { status: "open", updated: new Date().toISOString(), note: "触发了但复查没有完成，下次再试" });
      saveJournal(again);
      log({ event: "review-failed", id: e.id, symbol: e.symbol });
    }
  }
  if (!hits.length) console.log("没有触发任何复查。");
  if (!dry) log({ event: "check", open: open.length, hits: hits.map((h) => h.e.id) });
}
