/**
 * dashboard.ts — one place to see the autonomous committee. No language model.
 *
 *   just dashboard            write reports/dashboard.html and open it in the browser
 *   bun scripts/dashboard.ts  write it only (the after-close job and the brief do this)
 *   bun scripts/dashboard.ts --menubar   print the SwiftBar menu (scripts/menubar.sh runs this)
 *
 * Everything is read from local files and launchd: ATW watches, archived journal,
 * data/*.csv (latest closes), reports/briefs/, logs/schedule/, `launchctl print`. The page stays on
 * this Mac (reports/ is not in git) and reloads itself every 5 minutes.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { scoreAll, summarize, writeScorecard } from "./scorecard";
import { watchView } from "../extensions/atw/watch-view";
import { decisionChange, describe, loadJournal as loadArchive, type Condition, type Entry } from "../extensions/journal";
import { dataDir, parseCsv, ROOT } from "../extensions/market-data";
import { fromEastern, JOBS, label, logDir, runTimes, type Job } from "./schedule";
import { loadCalendar, type CalEvent } from "./calendar";
import { writeBoard } from "./atw-dashboard";
import { renderHtml } from "./dashboard-page";
export { renderHtml };
import { eastern } from "./watch";
import { INTRADAY_TAG } from "./atw-review";

// ============================================================================
// Status model
// ============================================================================

export interface JobState {
  name: Job["name"];
  what: string;
  installed: boolean;
  running: boolean;
  runs: number;
  lastExit?: string; // "0", "1", or undefined when it never exited
  next?: Date;
  local: string; // "13:45"
}

export interface LineState {
  text: string; // readable condition
  label?: string;
  kind: "price" | "date" | "mixed";
  last?: number; // latest close of the symbol in a price line
  distancePct?: number; // (line - last) / last
  holds: boolean; // already true now (must cross back before it can fire)
  daysLeft?: number; // date lines
}

export interface WatchEvent {
  at: string;
  event: string;
  id?: number;
  symbol?: string;
  hit?: { date: string; trigger: string; label?: string; closes?: Record<string, number>; detail?: string };
  trigger?: string; // intraday-alert
  detail?: string; // intraday-alert
  open?: number;
  hits?: number[];
  quotes?: Record<string, LiveQuote>; // intraday-check: the prices it saw
}

/** A price the hourly check saw during the session (Yahoo, may lag ~15 min). */
export interface LiveQuote { price: number; time: string; high: number; low: number; prevClose: number }

/** One thing the system did on its own (or that the user asked for), for the duty log. */
export interface Activity {
  at: string;
  kind: "check" | "trigger" | "decision" | "brief" | "failed" | "deferred" | "alert";
  intraday?: boolean; // from the hourly check in market hours
  auto: boolean; // done by the system, not asked for in a chat
  title: string;
  detail?: string;
  report?: string;
  source?: "atw";
  chain?: boolean; // follows from the entry before it (a trigger → its decision)
}

export interface Week { checks: number; triggers: number; decisions: number; briefs: number; failures: number }

export interface Status {
  generated: string;
  level: "ok" | "attention" | "error";
  headline: string;
  scorecard?: string; // one-line summary of reports/scorecard.html
  problems: string[];
  jobs: JobState[];
  open: (Entry & { lines: LineState[]; lastClose?: { date: string; c: number }; live?: LiveQuote })[]; // live: today's intraday quote, until the close lands in the data
  recent: { trigger: Entry; result?: Entry; change?: { changed: boolean; text: string } }[]; // last 3 days: items the watcher triggered, the decision each produced and how it differs
  closed: Entry[];
  events: WatchEvent[];
  macro: string[]; // table rows from the latest brief
  activity: Activity[]; // newest first
  calendar?: CalEvent[]; // macro events, earnings and ex-dividend dates (data/calendar.json)
  calendarFetched?: string;
  week: Week;
  briefDate?: string;
  lastCheck?: string;
  results?: Released[]; // released macro events with what they said (reports/briefs/*.json)
}

/** A released macro event as the brief recorded it, with the page that shows it. */
export interface Released {
  at: string; // release moment, ISO
  name: string;
  headline: string; // "核心 CPI 同比 +2.9%（上期 —）；SPY +0.3%", or "" before FRED has it
  href: string; // reports/briefs/<file>.html#ev-n
}

/** The briefs' sidecars → released events, newest record of each (the after-close recap wins: it has the day's move). */
export function releasedFrom(files: { name: string; json: any }[]): Released[] {
  const by = new Map<string, Released>();
  for (const f of [...files].sort((a, b) => a.name.localeCompare(b.name)))
    for (const r of f.json?.results ?? []) {
      const key = `${r.date} ${r.name}`;
      const prev = by.get(key);
      if (prev && !r.headline && prev.headline) continue; // never replace a number with "not yet"
      by.set(key, { at: etTime(r.date, r.at).toISOString(), name: r.name, headline: r.headline, href: `reports/briefs/${f.name.replace(/\.json$/, ".html")}#${r.anchor}` });
    }
  return [...by.values()].sort((a, b) => a.at.localeCompare(b.at));
}

const DAY = 86_400_000;
const cmp = (a: number, op: string, b: number) => (op === ">" ? a > b : op === ">=" ? a >= b : op === "<" ? a < b : a <= b);

/** The next time a weekday job runs, in local time. weekdays: 0=Sun … 6=Sat. */
export function nextRun(hour: number, minute: number, weekdays: number[], now = new Date()): Date {
  for (let i = 0; i < 8; i++) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i, hour, minute);
    if (weekdays.includes(d.getDay()) && d > now) return d;
  }
  throw new Error("找不到下一次运行时间");
}

export function lineState(t: Entry["triggers"][number], closes: Record<string, { date: string; c: number } | undefined>, today: string): LineState {
  const prices = t.all.filter((c): c is Extract<Condition, { kind: "close" }> => c.kind === "close");
  const dates = t.all.filter((c): c is Extract<Condition, { kind: "date" }> => c.kind === "date");
  const kind = prices.length && dates.length ? "mixed" : prices.length ? "price" : "date";
  const s: LineState = { text: t.all.map(describe).join(" 且 "), label: t.label, kind, holds: false };
  if (dates.length) s.daysLeft = Math.max(...dates.map((d) => Math.ceil((Date.parse(d.value) - Date.parse(today)) / DAY)));
  if (prices.length) {
    const p = prices[0];
    const last = closes[p.symbol]?.c;
    if (last !== undefined) {
      s.last = last;
      s.distancePct = ((p.value - last) / last) * 100;
      s.holds = prices.every((c) => {
        const l = closes[c.symbol]?.c;
        return l !== undefined && cmp(l, c.op, c.value);
      }) && (s.daysLeft === undefined || s.daysLeft <= 0);
    }
  } else s.holds = (s.daysLeft ?? 1) <= 0;
  return s;
}

/** Items the watcher triggered since a time, each with the first later decision on that symbol. */
export function triggeredSince(journal: Entry[], since: number): Status["recent"] {
  return journal
    .filter((e) => e.status === "triggered" && Date.parse(e.updated ?? e.created) >= since)
    .map((trigger) => {
      const result = journal.find((x) => x.symbol === trigger.symbol && x.id > trigger.id && Date.parse(x.created) >= Date.parse(trigger.updated ?? trigger.created));
      return result ? { trigger, result, change: decisionChange(trigger, result) } : { trigger };
    })
    .reverse();
}

export function assess(s: Pick<Status, "jobs" | "events" | "lastCheck">, now = new Date()): { level: Status["level"]; problems: string[]; triggered: number } {
  const problems: string[] = [];
  for (const j of s.jobs) {
    if (!j.installed) problems.push(`${j.name} 定时任务没有安装（just schedule install）`);
    else if (j.lastExit && j.lastExit !== "0") problems.push(`${j.name} 上次运行没有正常结束（退出码 ${j.lastExit}），看日志 logs/schedule/${j.name}.log`);
  }
  const since = now.getTime() - 3 * DAY;
  const recent = s.events.filter((e) => Date.parse(e.at) >= since);
  for (const e of recent.filter((e) => e.event === "review-failed")) {
    if (!recent.some((later) => later.event === "review" && later.id === e.id && later.at > e.at))
      problems.push(`#${e.id} ${e.symbol} 触发后复查没有完成，请检查运行记录`);
  }
  // weekdays only: more than 4 calendar days without a check means the job is not running
  if (s.jobs.some((j) => j.name === "after-close" && j.installed) && (!s.lastCheck || now.getTime() - Date.parse(s.lastCheck) > 4 * DAY))
    problems.push(`收盘后检查超过 4 天没有运行${s.lastCheck ? `（上次 ${s.lastCheck.slice(0, 10)}）` : ""}：Mac 是否一直关机？`);
  const triggered = recent.filter((e) => e.event === "review" || e.event === "intraday-review").length;
  return { level: problems.length ? "error" : triggered ? "attention" : "ok", problems, triggered };
}

// ============================================================================
// Collect
// ============================================================================

function launchd(j: Job): Pick<JobState, "installed" | "running" | "runs" | "lastExit"> {
  const r = spawnSync("launchctl", ["print", `gui/${process.getuid?.()}/${label(j)}`], { encoding: "utf8" });
  if (r.status !== 0) return { installed: false, running: false, runs: 0 };
  const exit = r.stdout.match(/last exit code = (\d+)/)?.[1];
  return {
    installed: true,
    running: /^\s*state = running/m.test(r.stdout),
    runs: Number(r.stdout.match(/runs = (\d+)/)?.[1] ?? 0),
    lastExit: exit,
  };
}

function latestClose(sym: string): { date: string; c: number } | undefined {
  const f = join(dataDir(), `${sym.toUpperCase()}.csv`);
  if (!existsSync(f)) return undefined;
  const last = parseCsv(readFileSync(f, "utf8")).at(-1);
  return last ? { date: last.date, c: last.c } : undefined;
}

export function readEvents(text: string): WatchEvent[] {
  return text
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        const r = JSON.parse(l);
        const detail = r.detail ?? (r.hit ? `${r.hit.date} ${r.hit.trigger}` : r.event === "check" ? `${r.open} 条等待，${r.hits?.length ? `触发 ${r.hits.map((i: number) => `#${i}`).join("、")}` : "没有触发"}` : undefined);
        return [{ at: r.at, event: r.event, id: r.id, symbol: r.symbol, detail, trigger: r.trigger, hit: r.hit, open: r.open, hits: r.hits, quotes: r.quotes }];
      } catch {
        return [];
      }
    });
}

const AUTO = "【无人值守复查】";
const minutes = (a: string, b: string) => {
  const s = Math.round((Date.parse(b) - Date.parse(a)) / 1000);
  return s < 90 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
};

/** The duty log: checks, triggers, the decisions they produced, briefs. Newest first. */
export function buildActivity(journal: Entry[], events: WatchEvent[], briefs: { at: string; items: string[]; report?: string }[], recap: (at: string) => string | undefined = () => undefined): Activity[] {
  const out: Activity[] = [];
  for (const e of events) {
    if (e.event === "check")
      out.push({ at: e.at, kind: "check", auto: true, title: `收盘后检查：看了 ${e.open ?? 0} 条决议的复查条件`, detail: e.hits?.length ? `${e.hits.map((i) => `#${i}`).join("、")} 的条件成立了` : "都没有触发，继续盯着", report: recap(e.at) });
    else if (e.event === "atw-hit" || e.event === "atw-intraday")
      out.push({ at: e.at, kind: "trigger", source: "atw", auto: true, intraday: e.event === "atw-intraday", title: `ATW ${e.event === "atw-intraday" ? "盘中" : "盘后"}触发 #${e.id} ${e.symbol}`, detail: e.detail, report: "reports/atw.html" });
    else if (e.event === "review") {
      const px = e.hit?.closes ? Object.entries(e.hit.closes).map(([k, v]) => `${k} 收盘 ${v}`).join("，") : "";
      out.push({ at: e.at, kind: "trigger", auto: true, title: `发现 ${e.hit?.trigger ?? e.symbol}，自己召集投委会`, detail: [px && `${e.hit?.date} ${px}`, e.hit?.label && `决议 #${e.id} 的复查条件：${e.hit.label}`].filter(Boolean).join("；") });
    } else if (e.event === "intraday-alert")
      out.push({ at: e.at, kind: "alert", auto: true, intraday: true, title: `盘中提醒 #${e.id} ${e.symbol}`, detail: e.detail ?? e.trigger });
    else if (e.event === "intraday-review")
      out.push({ at: e.at, kind: "trigger", auto: true, intraday: true, title: `盘中越线：${e.hit?.trigger ?? e.symbol}，紧急召集投委会`, detail: [e.hit?.detail, e.hit?.label && `决议 #${e.id} 的复查条件：${e.hit.label}`].filter(Boolean).join("；") });
    else if (e.event === "review-failed") out.push({ at: e.at, kind: "failed", auto: true, title: `#${e.id} ${e.symbol} 的复查没有开完`, detail: "旧台账的历史事件，当前复评状态请查 ATW 议题看板。" });
    else if (e.event === "deferred") out.push({ at: e.at, kind: "deferred", auto: true, title: `#${e.id} ${e.symbol} 触发了，但今天开会次数到上限`, detail: "顺延到下一个交易日" });
  }
  for (const d of journal) {
    if (d.question.startsWith("【测试")) continue;
    const auto = d.question.startsWith(AUTO);
    const trig = out.find((a) => a.kind === "trigger" && a.title.includes(d.symbol) && Date.parse(a.at) <= Date.parse(d.created) && Date.parse(d.created) - Date.parse(a.at) < 3600_000);
    const model = d.model ? d.model.split("/")[0].replace("openai-codex", "Codex").replace("ollama", "本地模型").replace("deepseek", "DeepSeek") : "";
    out.push({
      at: d.created,
      kind: "decision",
      auto,
      chain: !!trig,
      title: `投委会给出决议 #${d.id} ${d.symbol}：${d.recommendation ?? "—"}`,
      intraday: d.question.includes(INTRADAY_TAG) || undefined,
      detail: [trig ? `开会用了 ${minutes(trig.at, d.created)}` : auto ? (d.question.includes(INTRADAY_TAG) ? "盘中紧急复查" : "无人值守复查") : "你在对话里问的", model && `模型 ${model}`, d.triggers.length ? `留下 ${d.triggers.length} 个复查条件，接着盯` : "没有留下复查条件"].filter(Boolean).join(" · "),
      report: d.report,
    });
  }
  for (const b of briefs) out.push({ at: b.at, kind: "brief", auto: true, title: "写好开盘前简报", detail: b.items.length ? `列了 ${b.items.length} 个宏观事件：${b.items.join("、")}` : "没有宏观事件，只看台账", report: b.report });
  return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

export function weekOf(activity: Activity[], now = new Date()): Week {
  const a = activity.filter((x) => Date.parse(x.at) >= now.getTime() - 7 * DAY);
  const n = (k: Activity["kind"], auto?: boolean) => a.filter((x) => x.kind === k && (auto === undefined || x.auto === auto)).length;
  return { checks: n("check"), triggers: n("trigger"), decisions: n("decision", true), briefs: n("brief"), failures: n("failed") };
}

export function collect(now = new Date()): Status {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const today = now.toLocaleDateString("en-CA"); // local date: "days left" as the user reads it
  const jobs: JobState[] = JOBS.map((j) => {
    const local = fromEastern(j.et.hour, j.et.minute, tz, now);
    const st = launchd(j);
    // the soonest of the job's daily runs (the intraday check runs hourly)
    const next = runTimes(j)
      .map((t) => {
        const l = fromEastern(t.hour, t.minute, tz, now);
        return nextRun(l.hour, l.minute, [1, 2, 3, 4, 5].map((d) => (d + l.dayShift + 7) % 7), now);
      })
      .sort((a, b) => a.getTime() - b.getTime())[0];
    return {
      name: j.name,
      what: j.what,
      ...st,
      next: st.installed ? next : undefined,
      local: `${String(local.hour).padStart(2, "0")}:${String(local.minute).padStart(2, "0")}`,
    };
  });

  const journal = loadArchive();
  const watches = watchView();
  const symbols = [...new Set(watches.open.flatMap((e) => [e.symbol, ...e.triggers.flatMap((t) => t.all.flatMap((c) => (c.kind === "close" ? [c.symbol] : [])))]))];
  const closes = Object.fromEntries(symbols.map((s) => [s, latestClose(s)]));
  const open = watches.open
    .map((e) => ({ ...e, lines: e.triggers.map((t) => lineState(t, closes, today)), lastClose: closes[e.symbol] }))
    .reverse();
  const since = now.getTime() - 3 * DAY;
  const recent = triggeredSince(journal, since);
  const closed = journal.filter((e) => !["open", "noted"].includes(e.status)).reverse().slice(0, 20);

  const logPath = join(ROOT, "journal", "watch-log.jsonl");
  const events: WatchEvent[] = [
    ...(existsSync(logPath) ? readEvents(readFileSync(logPath, "utf8")) : []),
    ...watches.checks.map((e) => ({ ...e, event: "check" })),
    ...watches.events,
  ].sort((a, b) => a.at.localeCompare(b.at));
  const lastCheck = watches.checks.at(-1)?.at;
  attachLive(open, events, now);

  const briefDir = join(ROOT, "reports", "briefs");
  const briefs = existsSync(briefDir) ? readdirSync(briefDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort() : [];
  const briefDate = briefs.at(-1)?.slice(0, 10);
  const macro = briefDate
    ? readFileSync(join(briefDir, briefs.at(-1)!), "utf8")
        .split("\n")
        .filter((l) => /^\|\s*\d{4}-\d{2}-\d{2}/.test(l))
    : [];

  const sidecars = existsSync(briefDir) ? readdirSync(briefDir).filter((f) => f.endsWith(".json")).sort().slice(-6) : [];
  const results = releasedFrom(
    sidecars.flatMap((name) => {
      try {
        return [{ name, json: JSON.parse(readFileSync(join(briefDir, name), "utf8")) }];
      } catch {
        return [];
      }
    }),
  );
  const briefInfo = briefs.map((f) => {
    const p = join(briefDir, f);
    const html = `reports/briefs/${f.replace(/\.md$/, ".html")}`;
    return { at: statSync(p).mtime.toISOString(), items: briefEvents(readFileSync(p, "utf8")), report: existsSync(join(ROOT, html)) ? html : undefined };
  });
  const recap = (at: string) => {
    const f = `reports/briefs/${eastern(at).date}-close.html`;
    return existsSync(join(ROOT, f)) ? f : undefined;
  };
  const activity = buildActivity(journal, events, briefInfo, recap);
  const a = assess({ jobs, events: watches.events, lastCheck }, now);
  const changed = recent.filter((r) => !r.change || r.change.changed);
  const triggered = watches.events.filter((e) => e.event !== "intraday-alert" && Date.parse(e.at) >= since).length;
  if (a.level !== "error") a.level = changed.length || triggered ? "attention" : "ok";
  const headline =
    a.level === "error"
      ? `需要处理：${a.problems.length} 个问题`
      : a.level === "attention"
        ? triggered ? `最近 3 天 ATW 触发 ${triggered} 次复评，进度见议题看板` : `最近 3 天 ${changed.length} 次复查改了建议`
        : `一切正常 · ${open.length} 条在等待复查${recent.length ? `（最近 ${recent.length} 次复查建议都没变）` : ""}`;
  const cal = loadCalendar();
  let scorecard: string | undefined;
  try {
    if (journal.length) scorecard = "旧台账 · " + summarize(scoreAll(journal));
  } catch {}
  return { scorecard, calendar: cal?.events, calendarFetched: cal?.fetched, generated: now.toISOString(), level: a.level, headline, problems: a.problems, jobs, open, recent, closed, events: events.slice(-12).reverse(), macro, briefDate, lastCheck, activity, results, week: weekOf(activity, now) };
}

// ============================================================================
// Render: HTML
// ============================================================================

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const fileUrl = (p?: string) => (p ? `file://${encodeURI(join(ROOT, p))}` : "");
const when = (d?: Date) =>
  d ? d.toLocaleString("zh-CN", { month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }) : "—";
const ago = (iso?: string, now = Date.now()) => {
  if (!iso) return "从未";
  const m = Math.round((now - Date.parse(iso)) / 60_000);
  return m < 60 ? `${m} 分钟前` : m < 1440 ? `${Math.round(m / 60)} 小时前` : `${Math.round(m / 1440)} 天前`;
};
const until = (d: Date | undefined, now: number) => {
  if (!d) return "";
  const m = Math.round((d.getTime() - now) / 60_000);
  return m < 60 ? `${m} 分钟后` : m < 1440 ? `${Math.round(m / 60)} 小时后` : `${Math.round(m / 1440)} 天后`;
};
const signed = (n: number) => `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(1)}%`;
const EVENT_NAME: Record<string, string> = { "atw-hit": "ATW 盘后复评", "atw-intraday": "ATW 盘中复评", check: "收盘后检查", review: "触发，召集投委会", "review-failed": "复查没有完成", deferred: "超过每天上限，顺延", "intraday-alert": "盘中提醒", "intraday-review": "盘中越线，紧急召集投委会", "intraday-check": "盘中检查" };
const JOB_NAME: Record<string, string> = { "after-close": "收盘后检查", brief: "开盘前简报", intraday: "盘中检查" };

/** Shared distance scale for every card: ±SCALE % from the latest close, zero in the middle. */
export const SCALE = 15;
export function scaleX(pct: number): { left: number; width: number; clamped: boolean } {
  const c = Math.max(-SCALE, Math.min(SCALE, pct));
  const x = 50 + (c / SCALE) * 50; // 0..100 (% of the track)
  return { left: Math.min(50, x), width: Math.abs(x - 50), clamped: Math.abs(pct) > SCALE };
}

const ICON = { ok: "✓", attention: "↻", error: "!", warn: "!" } as const;
const statusMark = (level: "ok" | "attention" | "error" | "warn") => `<span class="mark ${level}" aria-hidden="true">${ICON[level]}</span>`;
const WEEK = "日一二三四五六";
const hm = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
const dayName = (d: Date, now: Date) => {
  const diff = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) / DAY);
  return diff === 0 ? "今天" : diff === 1 ? "明天" : diff < 7 ? `周${WEEK[d.getDay()]}` : `${d.getMonth() + 1}/${d.getDate()}`;
};
/** Calendar days from now to a moment, counted on the local calendar (tomorrow 05:30 is 1). */
const localDays = (t: Date, now: Date) => Math.round((new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime() - new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) / DAY);
const daysText = (n: number) => (n <= 0 ? "今天" : n === 1 ? "明天" : `${n} 天后`);

type Open = Status["open"][number];

/** One decision summed up in a row: its nearest live price line and its next date review. */
/** The macro events a brief's calendar table lists (its third column), in order. */
export function briefEvents(md: string): string[] {
  return md.split("\n").filter((l) => /^\|\s*\d{4}-\d{2}-\d{2}/.test(l)).map((l) => l.split("|")[3]?.trim().replace(/\*/g, "")).filter((x): x is string => !!x);
}

/** Today's latest intraday quotes onto the open entries, while the data still ends before today (the close replaces them). */
export function attachLive(open: Open[], events: WatchEvent[], now: Date): void {
  const today = eastern(now).date;
  const check = events.filter((e) => e.event === "intraday-check" && e.quotes && eastern(new Date(e.at)).date === today).at(-1);
  if (!check) return;
  for (const e of open) {
    const q = check.quotes![e.symbol];
    if (q && (!e.lastClose || e.lastClose.date < today)) e.live = q;
  }
}

export function summary(e: Open) {
  const live = e.lines.filter((l) => l.distancePct !== undefined && !l.holds && l.kind !== "date");
  const nearest = [...live].sort((a, b) => Math.abs(a.distancePct!) - Math.abs(b.distancePct!))[0];
  const nextDate = e.lines.filter((l) => l.kind !== "price" && l.daysLeft !== undefined && l.daysLeft >= 0).sort((a, b) => a.daysLeft! - b.daysLeft!)[0];
  return { nearest, nextDate, holds: e.lines.filter((l) => l.holds && l.kind !== "date").length };
}

interface AgendaItem { date: Date; time: string; title: string; kind: "job" | "review" | "macro" | "earnings" | "dividend"; past?: boolean; level?: string; note?: string; symbol?: string }

/** The next week: scheduled runs, date reviews and macro events, one line each. */
/** A US Eastern date and minutes after midnight → the moment, whatever the local time zone (handles daylight saving). */
export function etTime(date: string, minutes: number): Date {
  const [y, m, d] = date.split("-").map(Number);
  const noon = new Date(Date.UTC(y, m - 1, d, 12));
  const etHour = Number(noon.toLocaleString("en-US", { timeZone: "America/New_York", hour: "2-digit", hour12: false }));
  return new Date(Date.UTC(y, m - 1, d, 0, minutes) + (12 - etHour) * 3600_000);
}

/** Its own next actions and the market's dates, in time order. `days` ahead, plus (withPast) calendar events of the last 3 days. */
export function agenda(s: Status, days = 8, limit = 8, withPast = false): AgendaItem[] {
  const now = new Date(s.generated);
  const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const items: AgendaItem[] = [];
  for (const j of s.jobs) if (j.next) items.push({ date: j.next, time: hm(j.next), title: JOB_NAME[j.name] ?? j.name, kind: "job" });
  for (const e of s.open)
    for (const l of e.lines)
      if (l.kind !== "price" && l.daysLeft !== undefined && l.daysLeft >= 0)
        items.push({ date: new Date(day0.getFullYear(), day0.getMonth(), day0.getDate() + l.daysLeft, 16, 0), time: "收盘后", title: `${e.symbol} 复查`, kind: "review" });
  for (const c of s.calendar ?? []) {
    const d = etTime(c.date, c.at ?? 9 * 60);
    const past = d < now;
    if (!past || (withPast && now.getTime() - d.getTime() < 3 * DAY))
      items.push({ date: d, time: c.at !== undefined ? hm(d) : "", title: c.kind === "macro" ? c.title.replace(/（.*?）/g, "") : c.title + (c.estimate ? "（预估）" : ""), kind: c.kind, past, level: c.level, note: c.time ?? (c.kind === "earnings" ? "具体时间未定" : undefined), symbol: c.symbol });
  }
  for (const r of s.calendar ? [] : s.macro) {
    const [date, , ev] = r.split("|").slice(1, -1).map((c) => c.trim().replace(/\*\*/g, ""));
    const m = date?.match(/(\d{4})-(\d{2})-(\d{2})/);
    if (!m) continue;
    const d = new Date(+m[1], +m[2] - 1, +m[3], 9, 0);
    if (d >= now) items.push({ date: d, time: "", title: ev.replace(/（.*?）/g, ""), kind: "macro" }); // today's already-past events drop off
  }
  const horizon = day0.getTime() + days * DAY;
  return items.filter((a) => a.date.getTime() < horizon && (a.past || a.date.getTime() >= day0.getTime())).sort((a, b) => a.date.getTime() - b.date.getTime()).slice(0, limit);
}

export interface Episode {
  at: string; // when it ended
  kind: "after-close" | "brief" | "review" | "intraday";
  title: string;
  outcome: string;
  hot: boolean; // something triggered or a decision came out
  steps: Activity[]; // oldest first
}

/** Group the duty log into runs: each after-close check with the triggers and decisions inside it; each brief; each standalone review. Newest first. */
export function episodes(activity: Activity[]): Episode[] {
  const asc = [...activity].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const used = new Set<Activity>();
  const out: Episode[] = [];
  let prev = 0;
  for (const c of asc.filter((a) => a.kind === "check")) {
    const end = Date.parse(c.at);
    const start = Math.max(prev, end - 2 * 3600_000);
    const inside = asc.filter((a) => a !== c && !a.intraday && ["trigger", "failed", "deferred"].includes(a.kind) && Date.parse(a.at) > start && Date.parse(a.at) <= end);
    const decisions = asc.filter((a) => a.kind === "decision" && a.chain && !a.intraday && Date.parse(a.at) > start && Date.parse(a.at) <= end);
    const steps = [{ ...c, title: c.title.replace(/^收盘后检查：/, "") }, ...[...inside, ...decisions].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))];
    [c, ...inside, ...decisions].forEach((a) => used.add(a));
    const t = inside.filter((a) => a.kind === "trigger").length;
    const atw = inside.some((a) => a.source === "atw");
    out.push({ at: c.at, kind: "after-close", title: "收盘后值守", outcome: atw ? `触发 ${t} 次 · 见 ATW 议题看板` : t ? `触发 ${t} 次 · 出了 ${decisions.length} 份决议` : "没有触发", hot: t > 0, steps });
    prev = end;
  }
  // an urgent review in market hours: the trigger and the decision it produced
  for (const t of asc.filter((a) => a.kind === "trigger" && a.intraday)) {
    if (t.source === "atw") {
      used.add(t);
      out.push({ at: t.at, kind: "intraday", title: "盘中复评", outcome: "进度见 ATW 议题看板", hot: true, steps: [t] });
      continue;
    }
    const d = asc.find((a) => a.kind === "decision" && a.intraday && !used.has(a) && Date.parse(a.at) >= Date.parse(t.at) && Date.parse(a.at) - Date.parse(t.at) < 3600_000);
    [t, d].forEach((a) => a && used.add(a));
    out.push({ at: d?.at ?? t.at, kind: "intraday", title: "盘中紧急复查", outcome: d ? d.title.replace(/^投委会给出决议 /, "") : "会还没开完", hot: true, steps: d ? [t, d] : [t] });
  }
  for (const a of asc) {
    if (used.has(a)) continue;
    if (a.kind === "alert") {
      // the alerts of one hourly check (written within a minute) are one episode
      const run = asc.filter((b) => b.kind === "alert" && !used.has(b) && Math.abs(Date.parse(b.at) - Date.parse(a.at)) < 60_000);
      run.forEach((b) => used.add(b));
      out.push({ at: a.at, kind: "intraday", title: "盘中提醒", outcome: `${run.length} 条线被越过：${run.map((b) => b.title.replace(/^盘中提醒 #\d+ /, "")).join("、")}`, hot: false, steps: run });
      continue;
    }
    if (a.kind === "brief") out.push({ at: a.at, kind: "brief", title: "开盘前简报", outcome: a.detail?.split("，")[0] ?? "", hot: false, steps: [a] });
    else if (a.kind === "decision") out.push({ at: a.at, kind: "review", title: a.auto ? "无人值守复查" : "你发起的复查", outcome: a.title.replace(/^投委会给出决议 /, ""), hot: true, steps: [a] });
    else out.push({ at: a.at, kind: "after-close", title: "收盘后值守", outcome: a.title, hot: a.kind === "trigger", steps: [a] });
  }
  return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

/** A decision's price corridor: the nearest line below and above the last close. */
export function corridor(e: Open) {
  const own = e.lines.filter((l) => l.distancePct !== undefined && !l.holds && l.kind !== "date" && l.text.startsWith(e.symbol));
  const below = own.filter((l) => l.distancePct! < 0).sort((a, b) => b.distancePct! - a.distancePct!)[0];
  const above = own.filter((l) => l.distancePct! > 0).sort((a, b) => a.distancePct! - b.distancePct!)[0];
  const lineValue = (l?: LineState) => (l ? Number(l.text.match(/([\d.]+)\s*$/)?.[1] ?? NaN) : undefined);
  return { below, above, lo: lineValue(below), hi: lineValue(above) };
}


// ============================================================================
// Render: SwiftBar menu
// ============================================================================

/** assets/logo/menubar@2x.png as base64, or undefined when the file is missing (the menu falls back to a symbol). */
function menubarLogo(): string | undefined {
  try {
    return readFileSync(join(ROOT, "assets/logo/menubar@2x.png")).toString("base64");
  } catch {
    return undefined;
  }
}

export function renderMenu(s: Status, htmlPath: string, bun: string): string {
  const color = s.level === "ok" ? "#1A7F6B" : s.level === "attention" ? "#B7791F" : "#CF222E";
  const icon = s.level === "ok" ? "checkmark.seal" : s.level === "attention" ? "bell.badge" : "exclamationmark.triangle";
  // All well: the 圆桌派 logo as a template image (follows the menu bar's light/dark). Something for you: a coloured alert symbol.
  const mark = s.level === "ok" ? menubarLogo() : undefined;
  const out = [mark ? `${s.open.length} | templateImage=${mark}` : `${s.open.length} | sfimage=${icon} sfcolor=${color}`, "---", `${s.headline} | color=${color}`];
  for (const p of s.problems) out.push(`--${p.replace(/\|/g, "/")}`);
  for (const j of s.jobs) out.push(`${j.name === "after-close" ? "收盘后检查" : "开盘前简报"}：${j.installed ? (j.running ? "正在运行" : `下次 ${when(j.next)}`) : "没有安装"} | size=12`);
  out.push("---");
  if (s.recent.length) {
    out.push("最近 3 天自动复查");
    for (const { trigger: t, result: r, change: c } of s.recent)
      out.push(`${t.symbol} 触发 → ${r ? (c?.text ?? `新决议：${r.recommendation ?? ""}`) : "还没有新决议"}${r?.report ? ` | href=${fileUrl(r.report)}` : ""}`);
    out.push("---");
  }
  out.push(`等待复查（${s.open.length}）`);
  for (const e of s.open) {
    const near = e.lines.filter((l) => l.distancePct !== undefined && !l.holds).sort((a, b) => Math.abs(a.distancePct!) - Math.abs(b.distancePct!))[0];
    const date = e.lines.filter((l) => l.kind !== "price" && l.daysLeft !== undefined && l.daysLeft >= 0).sort((a, b) => a.daysLeft! - b.daysLeft!)[0];
    const hint = [
      date ? (date.daysLeft === 0 ? "今天收盘后复查" : date.daysLeft === 1 ? "明天收盘后复查" : `${date.daysLeft} 天后复查`) : "",
      near ? `价格线 ${near.distancePct! >= 0 ? "+" : ""}${near.distancePct!.toFixed(1)}%` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    out.push(`#${e.id} ${e.symbol} · ${e.recommendation ?? ""}${hint ? ` · ${hint}` : ""}${e.report ? ` | href=${fileUrl(e.report)}` : ""}`);
  }
  out.push("---", `打开看板 | bash=${bun} param1=${join(ROOT, "scripts/dashboard.ts")} param2=--open terminal=false refresh=true`, `打开报告文件夹 | href=file://${encodeURI(join(ROOT, "reports"))}`, "刷新 | refresh=true");
  void htmlPath;
  return out.join("\n");
}

// ============================================================================
// CLI
// ============================================================================

export const dashboardPath = () => join(ROOT, "reports", "dashboard.html");

export function writeDashboard(s = collect()): string {
  mkdirSync(join(ROOT, "reports"), { recursive: true });
  writeFileSync(dashboardPath(), renderHtml(s));
  try {
    writeBoard(ROOT);
  } catch {
    console.error("ATW 看板更新失败，原报告可能已过期。");
  }
  try {
    writeScorecard();
  } catch {}
  return dashboardPath();
}

if (import.meta.main) {
  const s = collect();
  const path = writeDashboard(s);
  if (process.argv.includes("--menubar")) console.log(renderMenu(s, path, process.execPath));
  else {
    console.log(`${s.headline}\n看板：${relative(ROOT, path)}`);
    if (process.argv.includes("--open")) spawnSync("open", [path]);
  }
}
