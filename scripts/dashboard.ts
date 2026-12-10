/**
 * dashboard.ts — one place to see the autonomous committee. No language model.
 *
 *   just dashboard            write reports/dashboard.html and open it in the browser
 *   bun scripts/dashboard.ts  write it only (the after-close job and the brief do this)
 *   bun scripts/dashboard.ts --menubar   print the SwiftBar menu (scripts/menubar.sh runs this)
 *
 * Everything is read from local files and launchd: journal/decisions.json, journal/watch-log.jsonl,
 * data/*.csv (latest closes), reports/briefs/, logs/schedule/, `launchctl print`. The page stays on
 * this Mac (reports/ is not in git) and reloads itself every 5 minutes.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, loadJournal, type Condition, type Entry } from "../extensions/journal";
import { dataDir, parseCsv, ROOT } from "../extensions/market-data";
import { fromEastern, JOBS, label, logDir, type Job } from "./schedule";
import { eastern } from "./watch";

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
  detail?: string;
}

export interface Status {
  generated: string;
  level: "ok" | "attention" | "error";
  headline: string;
  problems: string[];
  jobs: JobState[];
  open: (Entry & { lines: LineState[]; lastClose?: { date: string; c: number } })[];
  recent: { trigger: Entry; result?: Entry }[]; // last 3 days: items the watcher triggered, and the decision each produced
  closed: Entry[];
  events: WatchEvent[];
  macro: string[]; // table rows from the latest brief
  briefDate?: string;
  lastCheck?: string;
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
    .map((trigger) => ({
      trigger,
      result: journal.find((x) => x.symbol === trigger.symbol && x.id > trigger.id && Date.parse(x.created) >= Date.parse(trigger.updated ?? trigger.created)),
    }))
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
  for (const e of recent.filter((e) => e.event === "review-failed")) problems.push(`#${e.id} ${e.symbol} 触发后复查没有完成（会自动重试）`);
  // weekdays only: more than 4 calendar days without a check means the job is not running
  if (s.jobs.some((j) => j.name === "after-close" && j.installed) && (!s.lastCheck || now.getTime() - Date.parse(s.lastCheck) > 4 * DAY))
    problems.push(`收盘后检查超过 4 天没有运行${s.lastCheck ? `（上次 ${s.lastCheck.slice(0, 10)}）` : ""}：Mac 是否一直关机？`);
  const triggered = recent.filter((e) => e.event === "review").length;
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
        const detail = r.hit ? `${r.hit.date} ${r.hit.trigger}` : r.event === "check" ? `${r.open} 条等待，${r.hits?.length ? `触发 ${r.hits.map((i: number) => `#${i}`).join("、")}` : "没有触发"}` : undefined;
        return [{ at: r.at, event: r.event, id: r.id, symbol: r.symbol, detail }];
      } catch {
        return [];
      }
    });
}

export function collect(now = new Date()): Status {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const today = now.toLocaleDateString("en-CA"); // local date: "days left" as the user reads it
  const jobs: JobState[] = JOBS.map((j) => {
    const local = fromEastern(j.et.hour, j.et.minute, tz, now);
    const days = [1, 2, 3, 4, 5].map((d) => (d + local.dayShift + 7) % 7);
    const st = launchd(j);
    return {
      name: j.name,
      what: j.what,
      ...st,
      next: st.installed ? nextRun(local.hour, local.minute, days, now) : undefined,
      local: `${String(local.hour).padStart(2, "0")}:${String(local.minute).padStart(2, "0")}`,
    };
  });

  const journal = loadJournal();
  const symbols = [...new Set(journal.flatMap((e) => [e.symbol, ...e.triggers.flatMap((t) => t.all.flatMap((c) => (c.kind === "close" ? [c.symbol] : [])))]))];
  const closes = Object.fromEntries(symbols.map((s) => [s, latestClose(s)]));
  const open = journal
    .filter((e) => e.status === "open")
    .map((e) => ({ ...e, lines: e.triggers.map((t) => lineState(t, closes, today)), lastClose: closes[e.symbol] }))
    .reverse();
  const since = now.getTime() - 3 * DAY;
  const recent = triggeredSince(journal, since);
  const closed = journal.filter((e) => !["open", "noted"].includes(e.status)).reverse().slice(0, 20);

  const logPath = join(ROOT, "journal", "watch-log.jsonl");
  const events = existsSync(logPath) ? readEvents(readFileSync(logPath, "utf8")) : [];
  const lastCheck = events.filter((e) => e.event === "check").at(-1)?.at;

  const briefDir = join(ROOT, "reports", "briefs");
  const briefs = existsSync(briefDir) ? readdirSync(briefDir).filter((f) => f.endsWith(".md")).sort() : [];
  const briefDate = briefs.at(-1)?.slice(0, 10);
  const macro = briefDate
    ? readFileSync(join(briefDir, briefs.at(-1)!), "utf8")
        .split("\n")
        .filter((l) => /^\|\s*\d{4}-\d{2}-\d{2}/.test(l))
    : [];

  const a = assess({ jobs, events, lastCheck }, now);
  const headline =
    a.level === "error"
      ? `需要处理：${a.problems.length} 个问题`
      : a.level === "attention"
        ? `最近 3 天触发了 ${a.triggered} 次复查，有新决议`
        : `一切正常 · ${open.length} 条在等待复查`;
  return { generated: now.toISOString(), level: a.level, headline, problems: a.problems, jobs, open, recent, closed, events: events.slice(-12).reverse(), macro, briefDate, lastCheck };
}

// ============================================================================
// Render: HTML
// ============================================================================

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const fileUrl = (p?: string) => (p ? `file://${encodeURI(join(ROOT, p))}` : "");
const when = (d?: Date) =>
  d ? d.toLocaleString("zh-CN", { month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }) : "—";
const ago = (iso?: string, now = Date.now()) => {
  if (!iso) return "从未";
  const m = Math.round((now - Date.parse(iso)) / 60_000);
  return m < 60 ? `${m} 分钟前` : m < 1440 ? `${Math.round(m / 60)} 小时前` : `${Math.round(m / 1440)} 天前`;
};
const EVENT_NAME: Record<string, string> = { check: "收盘后检查", review: "触发，召集投委会", "review-failed": "复查没有完成", deferred: "超过每天上限，顺延" };

function lineHtml(l: LineState): string {
  let meter = "";
  if (l.holds) meter = `<span class="tag warn">现在已成立 · 要先回到另一侧再跨过来才触发</span>`;
  else if (l.distancePct !== undefined) {
    const d = Math.abs(l.distancePct);
    const fill = Math.max(4, Math.min(100, 100 - d * 5)); // within 0% → full, 20%+ → nearly empty
    meter = `<span class="meter"><i style="width:${fill.toFixed(0)}%" class="${d < 3 ? "near" : ""}"></i></span><span class="dist">${l.distancePct >= 0 ? "+" : ""}${l.distancePct.toFixed(1)}%（现价 ${l.last?.toFixed(2)}）</span>`;
  }
  if (l.kind !== "price" && l.daysLeft !== undefined && !l.holds)
    meter += `<span class="tag">${l.daysLeft <= 0 ? "今天收盘后" : l.daysLeft === 1 ? "明天收盘后" : `还有 ${l.daysLeft} 天`}</span>`;
  return `<li><div class="cond">${esc(l.text)}${l.label ? `<span class="muted"> · ${esc(l.label)}</span>` : ""}</div><div class="bar">${meter}</div></li>`;
}

export function renderHtml(s: Status): string {
  const now = Date.parse(s.generated);
  const jobs = s.jobs
    .map(
      (j) => `<div class="job"><div class="k">${j.name === "after-close" ? "收盘后检查" : "开盘前简报"}</div>
      <div class="v">${j.installed ? (j.running ? '<span class="dot run"></span>正在运行' : `下次 ${esc(when(j.next))}`) : '<span class="dot bad"></span>没有安装'}</div>
      <div class="muted">每个交易日 ${j.local} · 已运行 ${j.runs} 次${j.lastExit ? ` · 上次${j.lastExit === "0" ? "正常" : `退出码 ${j.lastExit}`}` : ""} · <a href="${fileUrl(relative(ROOT, join(logDir(), `${j.name}.log`)))}">日志</a></div></div>`,
    )
    .join("");
  const attention = [
    ...s.problems.map((p) => `<li class="bad">${esc(p)}</li>`),
    ...s.recent.map(
      ({ trigger: t, result: r }) =>
        `<li><b>${esc(t.symbol)} 触发了复查</b>（#${t.id}）：${esc(t.note)} <span class="muted">${esc(ago(t.updated ?? t.created, now))}</span><br>` +
        (r ? `→ 新决议 #${r.id}：<b>${esc(r.recommendation ?? "")}</b>${r.report ? ` · <a href="${fileUrl(r.report)}">PDF</a>` : ""}` : `<span class="muted">→ 还没有新决议（复查可能失败，会自动重试）</span>`) +
        `</li>`,
    ),
  ];
  const cards = s.open
    .map(
      (e) => `<div class="card"><div class="ch"><span class="sym">${esc(e.symbol)}</span><span class="rec">${esc(e.recommendation ?? "—")}</span><span class="muted">#${e.id} · ${esc(eastern(e.created).date)} 决议 · ${esc(e.expires)} 到期${e.lastClose ? ` · 最新收盘 ${e.lastClose.c.toFixed(2)}（${e.lastClose.date}）` : ""}</span>${e.report ? `<a class="pdf" href="${fileUrl(e.report)}">PDF</a>` : ""}</div>
      <ul class="lines">${e.lines.map(lineHtml).join("")}</ul>${e.unparsed.length ? `<div class="muted">需要人工判断：${e.unparsed.map(esc).join("；")}</div>` : ""}</div>`,
    )
    .join("");
  const events = s.events
    .map((e) => `<tr><td class="muted">${esc(new Date(e.at).toLocaleString("zh-CN", { hour12: false }))}</td><td>${esc(EVENT_NAME[e.event] ?? e.event)}</td><td>${e.id ? `#${e.id} ${esc(e.symbol)} · ` : ""}${esc(e.detail ?? "")}</td></tr>`)
    .join("");
  const macro = s.macro.map((r) => `<tr>${r.split("|").slice(1, -1).map((c) => `<td>${esc(c.trim().replace(/\*\*/g, ""))}</td>`).join("")}</tr>`).join("");
  const STATUS_NAME: Record<string, string> = { triggered: "已触发", expired: "已过期", superseded: "被取代", closed: "手动关闭" };
  const closed = s.closed
    .map((e) => `<tr><td>#${e.id} ${esc(e.symbol)}</td><td>${esc(e.recommendation ?? "")}</td><td>${esc(eastern(e.created).date)}</td><td>${esc(STATUS_NAME[e.status] ?? e.status)}</td><td class="muted">${esc(e.note ?? "")}</td><td>${e.report ? `<a href="${fileUrl(e.report)}">PDF</a>` : ""}</td></tr>`)
    .join("");

  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="refresh" content="300">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>投委会 · 自主运行看板</title>
<style>
:root{--bg:#F6F8FA;--card:#fff;--ink:#1F2328;--muted:#6E7781;--line:#D0D7DE;--blue:#0B5CAB;--green:#1A7F6B;--amber:#B7791F;--red:#CF222E;--soft:#EEF1F4}
@media (prefers-color-scheme:dark){:root{--bg:#0D1117;--card:#161B22;--ink:#E6EDF3;--muted:#8B949E;--line:#30363D;--blue:#58A6FF;--green:#3FB950;--amber:#D29922;--red:#F85149;--soft:#21262D}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.55 -apple-system,"PingFang SC","Helvetica Neue",sans-serif}
main{max-width:1040px;margin:0 auto;padding:24px 20px 48px}h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:28px 0 10px;color:var(--muted);font-weight:600}
a{color:var(--blue);text-decoration:none}a:hover{text-decoration:underline}.muted{color:var(--muted);font-size:12.5px}
.status{display:flex;align-items:center;gap:12px;padding:16px 18px;border-radius:10px;background:var(--card);border:1px solid var(--line);border-left:6px solid var(--green)}
.status.attention{border-left-color:var(--amber)}.status.error{border-left-color:var(--red)}.status .h{font-size:17px;font-weight:600}
.jobs{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:12px}.job{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px}.job .k{color:var(--muted);font-size:12.5px}.job .v{font-size:16px;font-weight:600;margin:2px 0}
.dot{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:6px}.dot.run{background:var(--blue)}.dot.bad{background:var(--red)}
ul.attn{margin:0;padding:0;list-style:none}ul.attn li{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:9px 12px;margin-bottom:8px}ul.attn li.bad{border-color:var(--red)}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px;margin-bottom:12px}.ch{display:flex;flex-wrap:wrap;align-items:baseline;gap:10px}
.sym{font-size:18px;font-weight:700}.rec{background:var(--soft);border-radius:6px;padding:1px 8px;font-weight:600}.pdf{margin-left:auto}
ul.lines{list-style:none;padding:0;margin:10px 0 0}ul.lines li{display:grid;grid-template-columns:minmax(240px,1fr) minmax(260px,1fr);gap:12px;padding:6px 0;border-top:1px dashed var(--line);align-items:center}
.meter{display:inline-block;width:120px;height:8px;background:var(--soft);border-radius:4px;overflow:hidden;vertical-align:middle;margin-right:8px}.meter i{display:block;height:100%;background:var(--blue);border-radius:4px}.meter i.near{background:var(--amber)}
.dist{font-variant-numeric:tabular-nums}.tag{display:inline-block;font-size:12px;border:1px solid var(--line);border-radius:10px;padding:0 8px;margin-left:6px}.tag.warn{border-color:var(--amber);color:var(--amber);margin-left:0}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden}td{padding:7px 10px;border-top:1px solid var(--line);vertical-align:top}tr:first-child td{border-top:0}
details summary{cursor:pointer;color:var(--muted);margin:24px 0 10px}.empty{color:var(--muted);padding:6px 2px}
@media (max-width:720px){.jobs{grid-template-columns:1fr}ul.lines li{grid-template-columns:1fr}}
</style></head><body><main>
<h1>投委会 · 自主运行看板</h1>
<div class="muted">更新于 ${esc(new Date(now).toLocaleString("zh-CN", { hour12: false }))} · 上次收盘后检查 ${esc(ago(s.lastCheck, now))} · 页面每 5 分钟自动重新载入；要立刻更新数据运行 <code>just dashboard</code></div>

<div class="status ${s.level}" style="margin-top:16px"><div class="h">${s.level === "ok" ? "✓ " : s.level === "attention" ? "● " : "! "}${esc(s.headline)}</div></div>
<div class="jobs">${jobs}</div>

<h2>需要你注意的</h2>
${attention.length ? `<ul class="attn">${attention.join("")}</ul>` : '<div class="empty">没有。系统在安静地盯着，有触发会通知你。</div>'}

<h2>等待复查（${s.open.length}）</h2>
${cards || '<div class="empty">没有等待中的事项。对一只股票跑一次 just review 代码，它的决议就会进来。</div>'}

<h2>宏观事件（${esc(s.briefDate ?? "还没有简报")}）</h2>
${macro ? `<table>${macro}</table>` : '<div class="empty">没有。</div>'}

<h2>最近的运行</h2>
${events ? `<table>${events}</table>` : '<div class="empty">还没有运行记录。</div>'}

<details><summary>历史决议（最近 ${s.closed.length} 条）</summary>${closed ? `<table>${closed}</table>` : '<div class="empty">没有。</div>'}</details>
<p class="muted" style="margin-top:28px">只给建议，从不下单。研究和决策辅助，不是投资建议。</p>
</main></body></html>
`;
}

// ============================================================================
// Render: SwiftBar menu
// ============================================================================

export function renderMenu(s: Status, htmlPath: string, bun: string): string {
  const color = s.level === "ok" ? "#1A7F6B" : s.level === "attention" ? "#B7791F" : "#CF222E";
  const icon = s.level === "ok" ? "checkmark.seal" : s.level === "attention" ? "bell.badge" : "exclamationmark.triangle";
  const out = [`${s.open.length} | sfimage=${icon} sfcolor=${color}`, "---", `${s.headline} | color=${color}`];
  for (const p of s.problems) out.push(`--${p.replace(/\|/g, "/")}`);
  for (const j of s.jobs) out.push(`${j.name === "after-close" ? "收盘后检查" : "开盘前简报"}：${j.installed ? (j.running ? "正在运行" : `下次 ${when(j.next)}`) : "没有安装"} | size=12`);
  out.push("---");
  if (s.recent.length) {
    out.push("最近 3 天自动复查");
    for (const { trigger: t, result: r } of s.recent)
      out.push(`${t.symbol} 触发 → ${r ? `新决议：${r.recommendation ?? ""}` : "还没有新决议"}${r?.report ? ` | href=${fileUrl(r.report)}` : ""}`);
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
