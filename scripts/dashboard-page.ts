// dashboard-page.ts — the dashboard's HTML: 事件表盘。中栏主角：一块 24 小时表盘（本地时间，00 在正上方，顺时针），
// 指针 = 现在，进度弧 = 现在 → 下一次自动运行，外圈刻度点 = 未来 24 小时里会发生的事。
// 左栏：在盯的股票离触发线多远；右栏：24 小时以后的事 + 2 行值守证据。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { marketDays } from "../extensions/market-hours";
import { corridor, episodes, etTime, summary, type Status } from "./dashboard";
import { THEME_CSS, THEME_HEAD, THEME_JS, THEME_SWITCH } from "./themes";
import { ROOT } from "../extensions/market-data";

type Open = Status["open"][number];
type CalEvent = NonNullable<Status["calendar"]>[number];

/** 圆桌派 logo (assets/logo/roundtable-pi.svg), coloured by the page's theme. */
export const LOGO = `<svg class="dk-logo" viewBox="0 0 64 64" aria-hidden="true"><defs><mask id="dk-logo-m"><rect width="64" height="64" fill="#fff"/><g transform="translate(32 35.2) scale(0.7) translate(-32 -33)" fill="none" stroke="#000" stroke-width="7.2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 20 H50"/><path d="M24 20 V46"/><path d="M40 20 V40 Q40 46 46 46"/></g><circle cx="32" cy="12.5" r="6.2" fill="#000"/></mask></defs><circle cx="32" cy="32" r="28" fill="var(--accent)" mask="url(#dk-logo-m)"/><circle cx="32" cy="12.5" r="4" fill="var(--warn)"/></svg>`;
const FAVICON = "data:image/svg+xml," + encodeURIComponent(readFileSync(join(ROOT, "assets/logo/roundtable-pi.svg"), "utf8").trim());

const DAY = 86_400_000;
const HOUR = 3_600_000;
const WINDOW = 24 * HOUR;
const WEEK = "日一二三四五六";
const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const fileUrl = (p?: string) => (p ? `file://${encodeURI(join(ROOT, p))}` : "");
const pad = (n: number) => String(n).padStart(2, "0");
const hm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const md = (d: Date) => `${d.getMonth() + 1}/${d.getDate()}`;
const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const localDays = (t: Date, now: Date) => Math.round((startOfDay(t).getTime() - startOfDay(now).getTime()) / DAY);
const dayWord = (d: Date, now: Date) => {
  const n = localDays(d, now);
  return n === 0 ? "今天" : n === 1 ? "明天" : n === -1 ? "昨天" : n > 1 && n < 7 ? `周${WEEK[d.getDay()]}` : md(d);
};
const relDays = (d: Date, now: Date) => {
  const n = localDays(d, now);
  return n <= 0 ? "今天" : n === 1 ? "明天" : `${n} 天后`;
};
const ago = (t: number, now: number) => {
  const m = Math.round((now - t) / 60_000);
  return m < 60 ? `${Math.max(m, 0)} 分钟前` : m < 1440 ? `${Math.round(m / 60)} 小时前` : `${Math.round(m / 1440)} 天前`;
};
const pct = (n: number) => `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(1)}%`;
const px = (n?: number) => (n === undefined || Number.isNaN(n) ? "—" : n >= 1000 ? n.toFixed(1) : n.toFixed(2));
const shortMacro = (t: string) => {
  const clean = t.replace(/（.*?）/g, "").trim();
  return clean.match(/^[A-Z]{2,5}\b/)?.[0] ?? clean;
};
const isWeekday = (d: Date) => d.getDay() > 0 && d.getDay() < 6;

/** Clock angle (deg, 0 = midnight at the top, clockwise) of a local moment on the 24-hour face. */
const angleOf = (d: Date) => ((d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()) / 86400) * 360;

// ============================================================================
// Events: what happens when
// ============================================================================

type Tone = "run" | "warn" | "plain";
interface Ev { at: Date; label: string; tone: Tone; symbol?: string; kind: "job" | "review" | "macro" | "earnings" | "dividend"; timed: boolean; estimate?: boolean; level?: string }

/** The local moment the after-close check that evaluates a date line will run: that day (or the next weekday) at the job's time. */
function reviewMoment(s: Status, daysLeft: number, now: Date): Date {
  const job = s.jobs.find((j) => j.name === "after-close");
  const [h, m] = (job?.local ?? "16:00").split(":").map(Number);
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysLeft, h, m);
  while (!isWeekday(d) || d < now) d.setDate(d.getDate() + 1);
  if (job?.next && startOfDay(job.next).getTime() === startOfDay(d).getTime()) return new Date(job.next);
  return d;
}

function allEvents(s: Status, now: Date): Ev[] {
  const out: Ev[] = [];
  for (const j of s.jobs)
    if (j.installed && j.next) out.push({ at: new Date(j.next), label: j.name === "brief" ? "简报" : j.name === "after-close" ? "值守" : j.name === "intraday" ? "盘中" : j.name, tone: "run", kind: "job", timed: true });
  for (const e of s.open) {
    const nd = summary(e).nextDate;
    if (nd?.daysLeft !== undefined) out.push({ at: reviewMoment(s, nd.daysLeft, now), label: `${e.symbol} 复查`, tone: "warn", symbol: e.symbol, kind: "review", timed: true });
  }
  for (const c of (s.calendar ?? []) as CalEvent[]) {
    const timed = c.at !== undefined;
    const at = etTime(c.date, c.at ?? 9 * 60);
    if (at.getTime() < now.getTime()) continue;
    out.push({
      at,
      label: c.kind === "macro" ? shortMacro(c.title) : c.kind === "earnings" ? `${c.symbol ?? ""} 财报`.trim() : c.title,
      tone: c.kind === "macro" && c.level === "高" ? "warn" : c.kind === "earnings" ? "warn" : "plain",
      symbol: c.symbol,
      kind: c.kind,
      timed,
      estimate: c.estimate,
      level: c.level,
    });
  }
  return out.filter((e) => e.at.getTime() >= now.getTime()).sort((a, b) => a.at.getTime() - b.at.getTime());
}

/** One line of a dial popover. */
interface PopItem { when: string; title: string; sub?: string; href?: string; tone: Tone }
interface Hist { at: Date; label: string; sub: string; href?: string; tone: Tone; kind: "macro" | "run" | "decision" }

/** What already happened in the last 24 hours: released macro events (with what they said), runs, unattended decisions. */
function history(s: Status, now: Date): Hist[] {
  const from = now.getTime() - WINDOW, to = now.getTime();
  const out: Hist[] = [];
  for (const r of s.results ?? []) {
    const t = Date.parse(r.at);
    if (t > from && t <= to) out.push({ at: new Date(t), label: shortMacro(r.name), sub: r.headline || "已公布，FRED 还没有更新数值", href: r.href, tone: "warn", kind: "macro" });
  }
  for (const a of s.activity) {
    const t = Date.parse(a.at);
    if (t <= from || t > to) continue;
    if (a.kind === "brief") out.push({ at: new Date(t), label: "开盘前简报", sub: "宏观结果、离触发线多远、未来 3 天", href: a.report, tone: "run", kind: "run" });
    else if (a.kind === "check") out.push({ at: new Date(t), label: "收盘后值守", sub: a.detail ?? "", href: a.report, tone: "run", kind: "run" });
    else if (a.kind === "alert") out.push({ at: new Date(t), label: `盘中提醒 ${a.title.replace(/^盘中提醒 /, "")}`, sub: `${a.detail ?? ""}。收盘后按收盘价再判断`, tone: "warn", kind: "run" });
    else if (a.kind === "trigger" && a.intraday) out.push({ at: new Date(t), label: "盘中紧急复查", sub: a.detail ?? a.title, tone: "warn", kind: "run" });
    else if (a.kind === "decision" && a.auto) out.push({ at: new Date(t), label: a.title.replace(/^投委会给出决议 /, "决议 "), sub: a.detail ?? "", href: a.report, tone: "warn", kind: "decision" });
  }
  return out.sort((a, b) => a.at.getTime() - b.at.getTime());
}

/** What a future dot means, and where to read more. */
function futureItem(s: Status, e: Ev, now: Date): PopItem {
  const when = `${dayWord(e.at, now)} ${hm(e.at)}`;
  if (e.kind === "job") {
    const JOB: Record<string, [string, string]> = {
      简报: ["开盘前简报", "写今日简报：已公布宏观事件的结果、离触发线多远"],
      值守: ["收盘后值守", "检查复评条件，写收盘复盘"],
      盘中: ["盘中检查", "检查价格线，按监控设置提醒或启动紧急复评"],
    };
    const [title, sub] = JOB[e.label] ?? [e.label, ""];
    return { when, title, tone: "run", sub };
  }
  if (e.kind === "review") {
    const entry = s.open.find((x) => x.symbol === e.symbol);
    return { when, title: e.label, tone: "warn", sub: entry ? `#${entry.id} ${entry.recommendation ?? ""} 到复查日，值守会召集投委会` : "到复查日，值守会召集投委会", href: entry?.report ? fileUrl(entry.report) : undefined };
  }
  if (e.kind === "macro") return { when, title: e.label, tone: e.tone, sub: `宏观事件${e.level ? ` · 重要度 ${e.level}` : ""} · 公布后结果出现在内圈，点开看数值和市场反应` };
  return { when, title: e.label, tone: e.tone, sub: e.estimate ? "日期是预估" : undefined };
}

// ============================================================================
// The dial
// ============================================================================

const W = 820, H = 640, CX = 410, CY = 320, R = 240, RH = R - 30; // RH: the inner "already happened" ring
const pt = (deg: number, r: number) => {
  const a = (deg * Math.PI) / 180;
  return { x: CX + r * Math.sin(a), y: CY - r * Math.cos(a) };
};
const f1 = (n: number) => n.toFixed(1);

interface Cluster { at: Date; evs: Ev[] }

/** Events within 30 minutes of each other share one dot and one label. */
function cluster(evs: Ev[]): Cluster[] {
  const out: Cluster[] = [];
  for (const e of evs) {
    const last = out[out.length - 1];
    if (last && e.at.getTime() - last.at.getTime() <= 30 * 60_000) last.evs.push(e);
    else out.push({ at: e.at, evs: [e] });
  }
  return out;
}

/** Spread labels on one side so no two are closer than `gap`, staying inside [lo, hi]. */
function spread(items: { y: number }[], gap: number, lo: number, hi: number) {
  items.sort((a, b) => a.y - b.y);
  for (let i = 0; i < items.length; i++) items[i].y = Math.max(items[i].y, i ? items[i - 1].y + gap : lo);
  for (let i = items.length - 1; i >= 0; i--) items[i].y = Math.min(items[i].y, i < items.length - 1 ? items[i + 1].y - gap : hi);
  for (let i = 0; i < items.length; i++) items[i].y = Math.max(items[i].y, i ? items[i - 1].y + gap : lo); // a crowded side keeps order over bounds
}

function dial(s: Status, now: Date, evs: Ev[], nextRun: Ev | undefined, past: Hist[], pops: PopItem[][]): string {
  const end = now.getTime() + WINDOW;
  const inWin = evs.filter((e) => e.timed && e.at.getTime() < end);
  const clusters = cluster(inWin);
  const nowDeg = angleOf(now);

  // ring, ticks, numerals
  let g = `<circle class="dk-ring" cx="${CX}" cy="${CY}" r="${R}"/>`;
  for (let h = 0; h < 24; h++) {
    const major = h % 6 === 0;
    const a = pt(h * 15, R - 9), b = pt(h * 15, R - (major ? 22 : 15));
    g += `<line class="dk-tick${major ? " major" : ""}" x1="${f1(a.x)}" y1="${f1(a.y)}" x2="${f1(b.x)}" y2="${f1(b.y)}"/>`;
  }
  for (const h of [6, 12, 18]) {
    const p = pt(h * 15, R - 44);
    g += `<text class="dk-num" x="${f1(p.x)}" y="${f1(p.y)}" text-anchor="middle" dominant-baseline="central">${h}</text>`;
  }
  // the day seam at midnight: today on the left of it, tomorrow on the right
  const tmr = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const top = pt(0, R - 44);
  g += `<text class="dk-num" x="${CX}" y="${f1(top.y)}" text-anchor="middle" dominant-baseline="central">0</text>`;
  g += `<text class="dk-day" x="${CX - 16}" y="${f1(top.y + 26)}" text-anchor="end">今天 ${md(now)}</text>`;
  g += `<text class="dk-day" x="${CX + 16}" y="${f1(top.y + 26)}">明天 ${md(tmr)}</text>`;

  // US regular session (weekdays 9:30–16:00 ET, in local time). Today's rest and tomorrow's session
  // fall on the same hours of the face, so it is drawn and labelled once: the hours, not the days.
  const sessions: { o: Date; c: Date }[] = [];
  for (let k = 0; k <= 1; k++) {
    const d = new Date(now.getTime() + k * DAY);
    const et = d.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
    const wd = new Date(`${et}T12:00:00Z`).getUTCDay();
    const o = etTime(et, 570), c = etTime(et, 960);
    if (wd !== 0 && wd !== 6 && c.getTime() > now.getTime() && o.getTime() < end) sessions.push({ o, c });
  }
  const sess = sessions[0];
  if (sess) {
    const da = angleOf(sess.o), db0 = angleOf(sess.c);
    const db = db0 <= da ? db0 + 360 : db0;
    const r = R - 62;
    const p1 = pt(da, r), p2 = pt(db, r);
    g += `<path class="dk-session" d="M${f1(p1.x)} ${f1(p1.y)} A${r} ${r} 0 ${db - da > 180 ? 1 : 0} 1 ${f1(p2.x)} ${f1(p2.y)}"/>`;
    const mid = pt((da + db) / 2, r - 66);
    g += `<text class="dk-sess-t" x="${f1(mid.x)}" y="${f1(mid.y)}" text-anchor="middle" dominant-baseline="central">美股交易 ${hm(sess.o)}–${hm(sess.c)}</text>`;
  }

  // progress arc: now → next run (a full circle when the next run is more than 24h away)
  const C = 2 * Math.PI * R;
  const frac = nextRun ? Math.min(1, (nextRun.at.getTime() - now.getTime()) / WINDOW) : 0;
  g += `<circle class="dk-prog" cx="${CX}" cy="${CY}" r="${R}" data-c="${C.toFixed(2)}" stroke-dasharray="${(C * frac).toFixed(1)} ${C.toFixed(1)}" transform="rotate(${f1(nowDeg - 90)} ${CX} ${CY})"/>`;

  // event dots + labels with leaders
  const labels: { c: Cluster; deg: number; right: boolean; y: number; ex: number; ey: number }[] = [];
  for (const c of clusters) {
    const deg = angleOf(c.at);
    const e = pt(deg, R + 24);
    const right = Math.sin((deg * Math.PI) / 180) > 0.001 || (Math.abs(Math.sin((deg * Math.PI) / 180)) <= 0.001 && Math.cos((deg * Math.PI) / 180) > 0);
    labels.push({ c, deg, right, y: e.y, ex: e.x, ey: e.y });
  }
  for (const side of [true, false]) spread(labels.filter((l) => l.right === side), 50, 24, H - 30);
  let dots = "", lbls = "";
  for (const l of labels) {
    const tone: Tone = l.c.evs.some((e) => e.tone === "warn") ? "warn" : l.c.evs.some((e) => e.tone === "run") ? "run" : "plain";
    const p = pt(l.deg, R);
    const lx = l.right ? CX + R + 40 : CX - R - 40;
    // at most two names per label (our runs first), the rest as "+n" so a crowded moment never runs off the column
    const order = { job: 0, review: 1, macro: 2, earnings: 3, dividend: 4 } as const;
    const names = [...l.c.evs].sort((x, y) => order[x.kind] - order[y.kind]).map((e) => e.label);
    const title = names.slice(0, 2).join(" · ") + (names.length > 2 ? ` +${names.length - 2}` : "");
    const fullTitle = names.join(" · ");
    const whenTxt = `${dayWord(l.c.at, now)} ${hm(l.c.at)}`;
    pops.push([...l.c.evs].sort((x, y) => order[x.kind] - order[y.kind]).map((e) => futureItem(s, e, now)));
    const pi = pops.length - 1;
    dots += `<g class="dk-fut" data-pop="${pi}" tabindex="0" role="button" aria-label="${esc(whenTxt + " " + fullTitle)}"><circle class="dk-hit" cx="${f1(p.x)}" cy="${f1(p.y)}" r="16"/><circle class="dk-dot ${tone}" data-t="${l.c.at.toISOString()}" cx="${f1(p.x)}" cy="${f1(p.y)}" r="8"/></g>`;
    lbls += `<g class="dk-lab ${tone}" data-pop="${pi}" data-t="${l.c.at.toISOString()}" data-deg="${f1(l.deg)}"><polyline class="dk-lead" points="${f1(p.x)},${f1(p.y)} ${f1(l.ex)},${f1(l.ey)} ${f1(l.right ? lx - 8 : lx + 8)},${f1(l.y)}"/>
      <text x="${lx}" y="${f1(l.y - 5)}" text-anchor="${l.right ? "start" : "end"}"><tspan class="dk-lt">${esc(whenTxt)}</tspan><tspan class="dk-ln" x="${lx}" dy="21">${esc(title)}</tspan></text></g>`;
  }

  // inner ring: the last 24 hours, behind the hand. Each dot opens what came of it.
  g += `<circle class="dk-hring" cx="${CX}" cy="${CY}" r="${RH}"/>`;
  let pdots = "";
  for (const c of cluster(past as unknown as Ev[]) as unknown as { at: Date; evs: Hist[] }[]) {
    const deg = angleOf(c.at);
    const p = pt(deg, RH);
    const tone: Tone = c.evs.some((e) => e.tone === "warn") ? "warn" : "run";
    const items = c.evs.map((e) => ({ when: `${dayWord(e.at, now)} ${hm(e.at)}`, title: e.label, sub: e.sub, href: e.href ? fileUrl(e.href) : undefined, tone: e.tone }));
    pops.push(items);
    const macro = c.evs.find((e) => e.kind === "macro");
    const lp = pt(deg, RH - 38);
    pdots += `<g class="dk-past ${tone}" data-pop="${pops.length - 1}" tabindex="0" role="button" aria-label="${esc(items.map((i) => `${i.when} ${i.title}`).join("；"))}"><circle class="dk-hit" cx="${f1(p.x)}" cy="${f1(p.y)}" r="15"/><circle class="dk-pdot" cx="${f1(p.x)}" cy="${f1(p.y)}" r="6.5"/>${c.evs.length > 1 ? `<text class="dk-pn" x="${f1(p.x)}" y="${f1(p.y)}" text-anchor="middle" dominant-baseline="central">${c.evs.length}</text>` : ""}${macro ? `<text class="dk-pl" x="${f1(lp.x)}" y="${f1(lp.y)}" text-anchor="middle" dominant-baseline="central">${esc(macro.label)} ↗</text>` : ""}</g>`;
  }

  // the hand: now
  const tip = pt(0, R + 15);
  g += `<g class="dk-hand" transform="rotate(${f1(nowDeg)} ${CX} ${CY})"><line x1="${CX}" y1="${CY - R + 16}" x2="${CX}" y2="${CY - R - 6}"/><path d="M${CX - 7} ${f1(tip.y - 9)} L${CX + 7} ${f1(tip.y - 9)} L${CX} ${f1(tip.y + 3)} Z"/></g>`;

  return `<svg class="dk-face" viewBox="0 0 ${W} ${H}" role="img" aria-label="24 小时表盘：外圈未来，内圈过去">${g}${pdots}${dots}${lbls}</svg>`;
}

// ============================================================================
// Page
// ============================================================================

export function renderHtml(s: Status): string {
  const now = new Date(s.generated);
  const nowMs = now.getTime();
  const evs = allEvents(s, now);
  const runs = evs.filter((e) => e.kind === "job").sort((a, b) => a.at.getTime() - b.at.getTime());
  const nextRun = runs[0];
  const RUN_VERB: Record<string, string> = { 简报: "写开盘前简报", 值守: "收盘后值守", 盘中: "盘中检查" };
  const runsJson = esc(JSON.stringify(runs.map((r) => ({ t: r.at.toISOString(), w: `${RUN_VERB[r.label] ?? r.label}` }))));

  // ---- stocks
  const recentBy = new Map<string, { id: number; rec: string; report?: string }>();
  for (const r of s.recent) if (r.result && r.result.status === "open" && r.change?.changed) recentBy.set(r.result.symbol, { id: r.result.id, rec: r.result.recommendation, report: r.result.report });
  const rows = s.open.map((e: Open) => {
    const c = corridor(e);
    const sm = summary(e);
    const next = evs.find((x) => x.symbol === e.symbol && (x.kind === "review" || x.kind === "earnings"));
    // in the session: distances from the latest intraday quote; a line already beyond the quote is "crossed" (distance 0)
    const lv = e.live;
    const from = (line: number | undefined, pct: number | undefined) => (lv && line !== undefined ? ((line - lv.price) / lv.price) * 100 : pct);
    let lo = from(c.lo, c.below?.distancePct), hi = from(c.hi, c.above?.distancePct);
    const crossed = lo !== undefined && lo >= 0 ? "lo" : hi !== undefined && hi <= 0 ? "hi" : undefined;
    if (crossed === "lo") lo = 0;
    if (crossed === "hi") hi = 0;
    const near = lv ? [lo, hi].filter((x): x is number => x !== undefined).sort((a, b) => Math.abs(a) - Math.abs(b))[0] : sm.nearest?.distancePct;
    return { e, c, sm, next, near, lo, hi, crossed };
  });
  rows.sort((a, b) => Math.abs(a.near ?? 99) - Math.abs(b.near ?? 99));
  const SCALE = 10;
  // square-root scale: a 1.4% gap stays visible next to a 13% one, order and side are preserved
  const xOf = (p: number) => 50 + Math.sign(p) * Math.sqrt(Math.min(Math.abs(p), SCALE) / SCALE) * 50;
  const endOfWin = nowMs + WINDOW;
  const stockRows = rows
    .map((r) => {
      const { e, c, next, lo, hi, crossed } = r;
      const near = r.near !== undefined && Math.abs(r.near) < 3;
      const nearSide = crossed ?? (r.near === undefined ? "" : r.near < 0 ? "lo" : "hi");
      const endTxt = (p: number) => (p === 0 && crossed ? "已越线" : pct(p));
      const lv = e.live;
      const pxHtml = lv
        ? `<span class="dk-px">${esc(px(lv.price))}</span><span class="dk-pxw" title="${esc(`盘中检查取到的 Yahoo 报价，时间是成交时间，可能延迟约 15 分钟。上一交易日（${e.lastClose ? md(new Date(e.lastClose.date + "T12:00:00")) : "?"}）收盘 ${px(e.lastClose?.c)}（data/${e.symbol}.csv）`)}">盘中 ${esc(hm(new Date(lv.time)))} · 昨收 ${esc(px(e.lastClose?.c))}</span>`
        : `<span class="dk-px">${esc(px(e.lastClose?.c))}</span>${e.lastClose ? `<span class="dk-pxw">${esc(md(new Date(e.lastClose.date + "T12:00:00")))} 收盘</span>` : ""}`;
      const mark = (p: number | undefined, side: "lo" | "hi") =>
        p === undefined ? "" : `<i class="dk-line ${side}${nearSide === side && near ? " hot" : ""}${Math.abs(p) > SCALE ? " clip" : ""}" style="left:${xOf(p).toFixed(1)}%"></i>`;
      const fill = r.near !== undefined ? `<i class="dk-fill${near ? " hot" : ""}" style="left:${Math.min(50, xOf(r.near)).toFixed(1)}%;width:${Math.abs(xOf(r.near) - 50).toFixed(1)}%"></i>` : "";
      const fresh = recentBy.get(e.symbol);
      const nextTxt = next
        ? `${next.timed ? `${dayWord(next.at, now)} ${hm(next.at)}` : `${md(next.at)}${next.estimate ? "（预估）" : ""}`} ${next.kind === "review" ? "到期复查" : next.label}`
        : sm2(r.sm);
      const onDial = next && next.timed && next.at.getTime() < endOfWin;
      return `<div class="dk-stock${near ? " is-near" : ""}">
        <div class="dk-sh"><b class="dk-sym">${esc(e.symbol)}</b>${pxHtml}${
          fresh ? `<a class="dk-new" target="_blank" rel="noopener" href="${esc(fileUrl(fresh.report))}">新决议 #${fresh.id} ↗</a>` : ""
        }<span class="dk-gap${near ? " hot" : ""}">${crossed ? "已越线" : r.near !== undefined ? `差 ${Math.abs(r.near).toFixed(1)}%` : "无价格线"}</span></div>
        <div class="dk-bar"><i class="dk-mid"></i>${fill}${mark(lo, "lo")}${mark(hi, "hi")}<i class="dk-cur"></i></div>
        <div class="dk-ends"><span class="${nearSide === "lo" && near ? "hot" : ""}">${lo !== undefined ? `▼ ${esc(px(c.lo))} · ${endTxt(lo)}` : "下方无线"}</span><span class="${nearSide === "hi" && near ? "hot" : ""}">${hi !== undefined ? `▲ ${esc(px(c.hi))} · ${endTxt(hi)}` : "上方无线"}</span></div>
        <div class="dk-next${onDial ? " on" : ""}"><span class="dk-nd"></span>${esc(nextTxt)}${onDial ? `<span class="dk-tag">表盘上</span>` : ""}</div>
      </div>`;
    })
    .join("");
  function sm2(m: ReturnType<typeof summary>) {
    return m.nextDate?.daysLeft !== undefined ? `${relDays(new Date(nowMs + m.nextDate.daysLeft * DAY), now)}复查` : "没有排期，只等价格线";
  }

  // ---- right: further out (beyond the dial), same-moment macros merged, a watched stock's earnings kept
  const watched = new Set(s.open.map((e) => e.symbol));
  const beyond = evs.filter((e) => e.at.getTime() >= endOfWin && e.kind !== "job");
  const merged: Ev[] = [];
  for (const e of beyond) {
    const last = merged[merged.length - 1];
    if (last && e.kind === "macro" && last.kind === "macro" && last.at.getTime() === e.at.getTime()) merged[merged.length - 1] = { ...last, label: `${last.label} · ${e.label}`, tone: last.tone === "warn" || e.tone === "warn" ? "warn" : "plain" };
    else merged.push(e);
  }
  const MAX = 5;
  let far = merged.slice(0, MAX);
  const earn = merged.find((e) => e.kind === "earnings" && e.symbol && watched.has(e.symbol));
  if (earn && !far.includes(earn)) far = [...far.slice(0, MAX - 1), earn];
  const farRows = far
    .map((e) => {
      const tag = e.symbol ? `<span class="dk-chip">${esc(e.symbol)}</span>` : `<span class="dk-chip mute">${e.level === "高" ? "宏观 · 高" : "宏观"}</span>`;
      const name = e.kind === "review" ? `${e.symbol} 到期复查` : e.kind === "earnings" ? `${e.label}${e.estimate ? "（预估）" : ""}` : e.label;
      return `<div class="dk-far ${e.tone}"><div class="dk-date"><b>${md(e.at)}</b><span>周${WEEK[e.at.getDay()]}</span></div><div class="dk-ft"><div class="dk-fn">${esc(name)}</div><div class="dk-fs">${tag}${e.timed ? `<span>${hm(e.at)}</span>` : "<span>时间未定</span>"}</div></div><span class="dk-rel">${relDays(e.at, now)}</span></div>`;
    })
    .join("");

  // ---- evidence: last two runs
  const eps = episodes(s.activity).slice(0, 2);
  const evid = eps.length
    ? eps.map((p) => {
        const t = new Date(p.at);
        const bad = p.steps.some((x) => x.kind === "failed");
        const rep = p.steps.find((x) => x.kind === "decision" && x.report)?.report ?? p.steps.find((x) => x.report)?.report; // a new decision first, else the brief / recap
        return `<div class="dk-ev${bad ? " bad" : ""}"><span class="dk-ok">${bad ? "!" : "✓"}</span><span class="dk-et">${esc(dayWord(t, now))} ${hm(t)}</span><span class="dk-ew">${esc(p.title)} · ${rep ? `<a target="_blank" rel="noopener" href="${esc(fileUrl(rep))}">${esc(p.outcome)}</a>` : esc(p.outcome)}</span><span class="dk-ago">${ago(t.getTime(), nowMs)}</span></div>`;
      }).join("")
    : `<div class="dk-ev"><span class="dk-ok">·</span><span class="dk-ew">还没有值守记录</span></div>`;

  // ---- top: status + one-line conclusion
  const fresh = s.recent.filter((r) => r.result && r.result.status === "open" && r.change?.changed);
  const noJobs = !s.jobs.some((j) => j.installed);
  const level = s.level === "error" || noJobs ? "bad" : !s.open.length && !fresh.length ? "idle" : s.level === "attention" ? "warn" : "ok";
  const pill = level === "bad" ? (s.level === "error" ? "有故障" : "没有定时任务") : level === "idle" ? "待命" : level === "warn" ? `建议变了 ${fresh.length ? fresh.map((r) => `${r.result!.symbol} ${r.change!.text.replace(/^建议变了：/, "").replace(/；.*/, "")}`).join("、") : ""}`.trim() : "一切正常";
  /** Where a "离触发线 x%" comes from: the close (data/<SYM>.csv) and the line (decision #id's review conditions). */
  const cite = (r: (typeof rows)[number]): string => {
    const lv = r.e.live;
    if (lv && r.near !== undefined) {
      const line = r.near < 0 || r.crossed === "lo" ? r.c.lo : r.c.hi;
      return `依据：${esc(hm(new Date(lv.time)))} 盘中报价 ${esc(px(lv.price))}（Yahoo，可能延迟约 15 分钟）· 触发线 ${esc(px(line))} 来自 ${r.e.report ? `<a target="_blank" rel="noopener" href="${esc(fileUrl(r.e.report))}">#${r.e.id} 决议</a>` : `#${r.e.id} 决议`}`;
    }
    const l = r.sm.nearest;
    const close = r.e.lastClose;
    if (!l || l.distancePct === undefined || !close) return "";
    const line = l.distancePct < 0 ? r.c.lo : r.c.hi;
    const csv = `data/${r.e.symbol.toUpperCase()}.csv`;
    return `依据：<a target="_blank" rel="noopener" href="${esc(fileUrl(csv))}" title="${esc(csv)}">${esc(r.e.symbol)} ${esc(md(new Date(close.date + "T12:00:00")))} 收盘 ${esc(px(close.c))}</a>`
      + ` · 触发线 ${esc(px(line))} 来自 ${r.e.report ? `<a target="_blank" rel="noopener" href="${esc(fileUrl(r.e.report))}">#${r.e.id} 决议</a>` : `#${r.e.id} 决议`}的复查条件「${esc(l.text)}」`
      + ` · (${esc(px(line))} − ${esc(px(close.c))}) ÷ ${esc(px(close.c))} = ${esc(pct(l.distancePct))}`;
  };
  type Claim = { text: string; hot?: string; cite?: string };
  const claims = ((): Claim[] => {
    if (s.level === "error") return [{ text: `有故障，需要你处理：${s.problems[0] ?? s.headline}`, hot: "有故障" }];
    if (!s.jobs.some((j) => j.installed)) return [{ text: "定时任务没有安装，表盘停了", hot: "没有安装" }];
    if (!s.open.length) return [{ text: "没有在盯的决议，到点照常写简报。" }];
    const top = rows.find((r) => r.near !== undefined);
    const soon = nowMs + 2 * DAY;
    const macro = evs.find((e) => e.kind === "macro" && e.timed && e.at.getTime() < soon && (e.level === "高" || !e.level));
    const review = evs.find((e) => e.kind === "review" && e.at.getTime() < soon);
    const close = rows.filter((r) => r.near !== undefined && Math.abs(r.near) < 3);
    // lines crossed in today's session come first: tonight's after-close check decides on them
    const ac = s.jobs.find((j) => j.name === "after-close" && j.next);
    const acAt = ac?.next ? new Date(ac.next) : undefined;
    const openIds = new Set(s.open.map((e) => e.id));
    const crossed = s.activity
      .filter((a) => a.kind === "alert" && startOfDay(new Date(a.at)).getTime() === startOfDay(now).getTime() && openIds.has(Number(a.title.match(/#(\d+)/)?.[1])))
      .sort((a, b) => Number((b.detail ?? "").includes("越过")) - Number((a.detail ?? "").includes("越过")));
    if (crossed.length && acAt && localDays(acAt, now) === 0)
      return crossed.map((a) => {
        const when = `今天 ${hm(acAt)}`;
        const back = (a.detail ?? "").includes("已回到线内");
        const sym = a.title.match(/#\d+ (\S+)/)?.[1];
        const q = s.open.find((e) => e.symbol === sym)?.live;
        // the alert's price is from its own check; a later check's quote is newer
        const short = q
          ? `${sym} 盘中${(a.detail ?? "").includes("跌破") ? "跌破" : "突破"} ${a.detail?.match(/(?:跌破|突破) ([\d.]+)/)?.[1]}，${hm(new Date(q.time))} 报价 ${px(q.price)}`
          : (a.detail ?? "").replace(/盘中(?:最低|最高) [\d.]+ (跌破|突破) ([\d.]+)，现价 ([\d.]+)（[^）]*）/, `盘中$1 $2，${hm(new Date(a.at))} 报价 $3`);
        return { text: back ? `${short}，已回到线内；${when} 再看收盘。` : `${short}；${when} 收盘仍在线外时检查复评条件。`, hot: when };
      });
    if (close.length && macro)
      return close.map((r) => {
        const line = r.near! < 0 ? `跌破 ${px(r.c.lo)}` : `涨过 ${px(r.c.hi)}`;
        const gap = `离触发线 ${Math.abs(r.near!).toFixed(1)}%`;
        return { text: `${dayWord(macro.at, now)} ${hm(macro.at)} 的 ${macro.label}，可能让 ${r.e.symbol} ${line}，${gap}。`, hot: gap, cite: cite(r) };
      });
    if (review) return [{ text: `${dayWord(review.at, now)} ${hm(review.at)} ${review.symbol} 到复查日，进度见 ATW 看板。`, hot: `${review.symbol} 到复查日` }];
    if (top) return [{ text: `最近的触发线是 ${top.e.symbol}，还差 ${Math.abs(top.near!).toFixed(1)}%，暂时不用管。`, cite: cite(top) }];
    return [{ text: "在盯的决议只剩日期条件，到日子会自动复查。" }];
  })();

  // ---- ticker (from v4, trimmed)
  const tick: string[] = [];
  for (const r of rows) {
    const lv = r.e.live;
    const d = (p: number) => (p === 0 && r.crossed ? "已越线" : pct(p));
    tick.push(`<span class="dk-ti"><b>${esc(r.e.symbol)}</b> ${esc(px(lv?.price ?? r.e.lastClose?.c))}${lv ? ` <span class="dk-mute">盘中 ${esc(hm(new Date(lv.time)))}</span>` : ""}${r.lo !== undefined ? ` <span class="dk-dn">▼${esc(px(r.c.lo))} ${d(r.lo)}</span>` : ""}${r.hi !== undefined ? ` <span class="dk-up">▲${esc(px(r.c.hi))} ${d(r.hi)}</span>` : ""}</span>`);
  }
  for (const m of evs.filter((e) => e.kind === "macro" || e.kind === "earnings").slice(0, 6))
    tick.push(`<span class="dk-ti"><span class="${m.tone === "warn" ? "dk-hot" : "dk-mute"}">◆</span> ${esc(m.label)}${m.estimate ? "（预估）" : ""} <span class="dk-mute">${esc(m.timed && m.at.getTime() - nowMs < 7 * DAY ? `${dayWord(m.at, now)} ${hm(m.at)}` : md(m.at))}</span></span>`);
  const tickHtml = tick.join('<span class="dk-sep">│</span>');

  // ---- the dial: its popovers, and the newest released result for the center
  const pops: PopItem[][] = [];
  const past = history(s, now);
  const dialSvg = dial(s, now, evs, nextRun, past, pops);
  const fresh24 = [...(s.results ?? [])].reverse().find((r) => Date.parse(r.at) <= nowMs && nowMs - Date.parse(r.at) < WINDOW);

  // ---- center text
  const centerWhat = nextRun ? `${dayWord(nextRun.at, now)} ${hm(nextRun.at)} · ${RUN_VERB[nextRun.label] ?? nextRun.label}` : "定时任务没有安装";
  const nowHm = hm(now);

  const claimHtml = (c: Claim) => {
    const at = c.hot ? c.text.lastIndexOf(c.hot) : -1;
    return at >= 0 ? `${esc(c.text.slice(0, at))}<em>${esc(c.hot!)}</em>${esc(c.text.slice(at + c.hot!.length))}` : esc(c.text);
  };
  const slides = claims
    .map((c, i) => `<div class="dk-slide${i ? "" : " on"}"><h1 class="dk-concl" title="${esc(c.text)}">${claimHtml(c)}</h1>${c.cite ? `<div class="dk-cite">${c.cite}</div>` : ""}</div>`)
    .join("");
  const pager = claims.length > 1 ? `<div class="dk-pager" role="tablist">${claims.map((_, i) => `<button class="${i ? "" : "on"}" aria-label="第 ${i + 1} 条"></button>`).join("")}<span>${claims.length} 只临近触发线，轮流显示</span></div>` : "";
  return `<!DOCTYPE html>
<html lang="zh-CN"><head>${THEME_HEAD}<meta charset="utf-8"><meta http-equiv="refresh" content="300">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>圆桌派 · 事件表盘</title><link rel="icon" href="${FAVICON}">
<style>
${THEME_CSS}
.dk-concl,.dk-cd{font-family:var(--serif)}
*{box-sizing:border-box;min-width:0}
html,body{margin:0;height:100%}
body{background:var(--bg);color:var(--ink);font:14px/1.45 system-ui,-apple-system,"PingFang SC",sans-serif;font-variant-numeric:tabular-nums;display:flex;flex-direction:column;min-height:100vh;overflow-x:clip}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
.dk-hot{color:var(--warn)}.dk-mute{color:var(--ink3)}
/* top: status + the sentence */
.dk-top{flex:none;padding:22px 40px 22px;display:flex;flex-direction:column;gap:8px}
.dk-meta{display:flex;align-items:center;gap:16px;font-size:12.5px;color:var(--ink3);letter-spacing:.04em}
.dk-brand{display:inline-flex;align-items:center;gap:8px;color:var(--ink);font-weight:600;letter-spacing:.12em}.dk-brand small{font-weight:400;color:var(--ink3);letter-spacing:.2em;font-size:10.5px}
.dk-logo{width:22px;height:22px;flex:none}
.dk-pill{display:inline-flex;align-items:center;gap:8px;color:var(--accent);font-weight:500}
.dk-pill i{width:7px;height:7px;border-radius:50%;background:currentColor;animation:dk-breathe 2.4s ease-in-out infinite}
.dk-pill.warn,.dk-pill.bad{color:var(--warn)}
.dk-pill.idle{color:var(--ink2)}
.dk-stamp{margin-left:18px}
.dk-score{display:flex;justify-content:space-between;gap:10px;margin-top:10px;padding-top:10px;border-top:1px solid var(--line2);font-size:12.5px;color:var(--ink3);text-decoration:none}.dk-score b{font-weight:500;color:var(--ink2)}.dk-score:hover b{color:var(--ink)}
.dk-clocks{margin-left:auto;display:flex;gap:14px;align-items:center;color:var(--ink2)}.dk-clocks b{font-weight:500;color:var(--ink);font-variant-numeric:tabular-nums;letter-spacing:.02em}
.dk-mkt{padding:1px 7px;border-radius:9px;border:1px solid var(--line);font-size:11px}.dk-mkt.open{color:var(--accent);border-color:currentColor}
.dk-concl{margin:0;font-size:clamp(26px,2.5vw,44px);font-weight:300;letter-spacing:.02em;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dk-concl em{font-style:normal;color:var(--warn);border-bottom:1px solid currentColor}
.dk-slides{display:grid}.dk-slide{grid-area:1/1;opacity:0;visibility:hidden;transition:opacity .5s}.dk-slide.on{opacity:1;visibility:visible}
.dk-cite{margin-top:6px;font-size:12.5px;color:var(--ink3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.dk-cite a{color:var(--ink2);text-decoration:none;border-bottom:1px dotted currentColor}.dk-cite a:hover{color:var(--ink)}
.dk-pager{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--ink3)}.dk-pager button{width:18px;height:3px;padding:0;border:0;border-radius:2px;background:var(--line);cursor:pointer}.dk-pager button.on{background:var(--warn)}.dk-pager span{margin-left:6px}
@keyframes dk-breathe{50%{opacity:.3}}
/* ticker */
.dk-ticker{height:34px;border-top:1px solid var(--line);border-bottom:1px solid var(--line);overflow:hidden;position:relative;font-size:12px;color:var(--ink2);flex:none}
.dk-ticker::before,.dk-ticker::after{content:"";position:absolute;top:0;bottom:0;width:56px;z-index:1;pointer-events:none}
.dk-ticker::before{left:0;background:linear-gradient(90deg,var(--bg),transparent)}.dk-ticker::after{right:0;background:linear-gradient(-90deg,var(--bg),transparent)}
.dk-track{display:flex;width:max-content;height:34px;align-items:center;animation:dk-scroll 60s linear infinite}
.dk-track>div{display:flex;align-items:center;white-space:nowrap;padding-right:18px}
.dk-ti{padding:0 16px}.dk-ti b{color:var(--ink);font-weight:600;letter-spacing:.04em}
.dk-up,.dk-dn{color:var(--ink2)}
.dk-sep{color:var(--ink3);opacity:.6}
@keyframes dk-scroll{from{transform:translateX(0)}to{transform:translateX(-50%)}}
.dk-ticker:hover .dk-track{animation-play-state:paused}
/* main: three columns split by hairlines, no cards */
.dk-main{flex:1;display:grid;grid-template-columns:340px minmax(0,1fr) 340px;padding:0 8px;min-height:660px;max-height:calc(100vh - 150px)}
@media (min-width:1800px){.dk-main{grid-template-columns:420px minmax(0,1fr) 420px;padding:0 24px}}
.dk-col{padding:26px 32px 24px;display:flex;flex-direction:column;min-height:0}
.dk-col+.dk-col{border-left:1px solid var(--line)}
.dk-h{display:flex;align-items:baseline;justify-content:space-between;font-size:12px;font-weight:500;color:var(--ink2);letter-spacing:.08em;margin-bottom:6px;flex:none}
.dk-h span{color:var(--ink3);letter-spacing:.02em}
/* left: stocks */
.dk-stocks{flex:1;display:flex;flex-direction:column}
.dk-stock{flex:1;display:flex;flex-direction:column;justify-content:center;gap:12px;padding:16px 0;border-top:1px solid var(--line2);max-height:240px}
.dk-stock:first-child{border-top:0}
.dk-sh{display:flex;align-items:baseline;gap:12px}
.dk-sym{font-size:20px;font-weight:500;letter-spacing:.08em}
.dk-px{color:var(--ink2);font-size:14px}
.dk-pxw{color:var(--ink3);font-size:11px;margin-left:6px;white-space:nowrap}
.dk-new{font-size:12px;color:var(--warn);white-space:nowrap}
.dk-gap{margin-left:auto;font-size:22px;font-weight:300;color:var(--ink);white-space:nowrap}
.dk-gap.hot{color:var(--warn)}
.dk-bar{position:relative;height:30px}
.dk-bar::before{content:"";position:absolute;left:0;right:0;top:14px;height:1px;background:var(--line)}
.dk-mid{position:absolute;left:50%;top:9px;width:1px;height:12px;background:var(--ink3)}
.dk-fill{position:absolute;top:12px;height:5px;border-radius:3px;background:var(--ink2);opacity:.6}
.dk-fill.hot{background:var(--warn);opacity:1}
.dk-line{position:absolute;top:3px;width:2px;height:24px;margin-left:-1px;background:var(--ink2)}
.dk-line.hot{background:var(--warn)}
.dk-line.clip{background:none;width:0;height:0;top:9px;margin-left:0}
.dk-line.lo.clip{border-right:9px solid var(--ink3);border-top:6px solid transparent;border-bottom:6px solid transparent}
.dk-line.hi.clip{border-left:9px solid var(--ink3);border-top:6px solid transparent;border-bottom:6px solid transparent;margin-left:-9px}
.dk-cur{position:absolute;left:50%;top:9px;width:12px;height:12px;margin-left:-6px;border-radius:50%;background:var(--ink);box-shadow:0 0 0 3px var(--bg)}
.dk-ends{display:flex;justify-content:space-between;font-size:12.5px;color:var(--ink3)}
.dk-ends .hot{color:var(--warn)}
.dk-next{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--ink2)}
.dk-nd{width:7px;height:7px;border-radius:50%;border:1px solid var(--ink3);flex:none}
.dk-next.on .dk-nd{background:var(--accent);border-color:var(--accent)}
.dk-tag{font-size:11.5px;color:var(--accent);margin-left:auto;white-space:nowrap}
.dk-scale{font-size:11.5px;color:var(--ink3);margin-top:6px;flex:none}
/* center: dial */
.dk-center{padding:26px 12px 16px}
.dk-center .dk-h{padding:0 20px}
.dk-dialwrap{flex:1;min-height:0;position:relative;display:flex;align-items:center;justify-content:center}
.dk-face{width:100%;height:100%;display:block;overflow:visible}
.dk-ring{fill:none;stroke:var(--line);stroke-width:3}
.dk-prog{fill:none;stroke:var(--accent);stroke-width:5;stroke-linecap:round}
.dk-tick{stroke:var(--ink3);stroke-width:1}.dk-tick.major{stroke:var(--ink2);stroke-width:1.5}
.dk-num{fill:var(--ink2);font-size:14px;font-weight:400}
.dk-day{fill:var(--ink3);font-size:12.5px}
.dk-session{fill:none;stroke:var(--ink3);stroke-width:3;stroke-linecap:round;opacity:.7}
.dk-sess-t{fill:var(--ink3);font-size:12px}
.dk-hand line{stroke:var(--accent);stroke-width:2.5;stroke-linecap:round}
.dk-hand path{fill:var(--accent)}
.dk-dot{fill:var(--bg);stroke:var(--ink2);stroke-width:2}
.dk-dot.run{stroke:var(--accent);fill:var(--accent)}
.dk-dot.warn{stroke:var(--warn);fill:var(--warn)}
.dk-dot.dk-done,.dk-lab.dk-done{opacity:.3}
.dk-hit{fill:transparent}
.dk-fut,.dk-past,.dk-lab{cursor:pointer;outline:none}
.dk-fut:hover .dk-dot,.dk-fut:focus-visible .dk-dot,.dk-fut.on .dk-dot{stroke-width:4;r:10}
.dk-lab:hover .dk-ln{opacity:.8}
.dk-hring{fill:none;stroke:var(--line);stroke-width:1;stroke-dasharray:2 5}
.dk-pdot{fill:var(--bg);stroke-width:2.5}
.dk-past.run .dk-pdot{stroke:var(--accent)}.dk-past.warn .dk-pdot{stroke:var(--warn)}
.dk-past:hover .dk-pdot,.dk-past:focus-visible .dk-pdot,.dk-past.on .dk-pdot{r:9}
.dk-past.run:hover .dk-pdot,.dk-past.run.on .dk-pdot{fill:var(--accent-soft)}.dk-past.warn:hover .dk-pdot,.dk-past.warn.on .dk-pdot{fill:var(--warn-soft)}
.dk-pn{font-size:9.5px;font-weight:700;fill:var(--ink);pointer-events:none}
.dk-pl{font-size:12.5px;font-weight:600;fill:var(--warn)}
.dk-past:hover .dk-pl{opacity:.8}
.dk-pop{position:absolute;z-index:5;width:300px;background:var(--panel);border:1px solid var(--line);border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,.28);padding:6px 0;font-size:13px}
.dk-pop[hidden]{display:none}
.dk-pi{display:block;padding:9px 14px;color:inherit;text-decoration:none;border-left:2px solid transparent}
.dk-pi+.dk-pi{border-top:1px solid var(--line2)}
.dk-pi.warn{border-left-color:var(--warn)}.dk-pi.run{border-left-color:var(--accent)}
a.dk-pi:hover,a.dk-cres:hover{text-decoration:none}
a.dk-pi:hover{background:var(--line2)}
a.dk-pi:hover .dk-pgo{color:var(--ink)}
.dk-pw{font-size:11.5px;color:var(--ink3)}
.dk-pt{font-size:14.5px;font-weight:600;margin:1px 0}
.dk-ps{color:var(--ink2);line-height:1.45}
.dk-pgo{display:inline-block;margin-top:4px;font-size:12px;color:var(--accent)}
.dk-cres{pointer-events:auto;display:inline-flex;flex-direction:column;align-items:center;margin-top:12px;padding:5px 12px;border:1px solid var(--warn);border-radius:8px;color:var(--ink);text-decoration:none;font-size:13px;white-space:nowrap}
.dk-cres span{font-size:11.5px;color:var(--warn);letter-spacing:.06em}
.dk-cres:hover{background:var(--warn-soft)}
.dk-lab text{fill:var(--ink)}
.dk-lead{fill:none;stroke:var(--ink3);stroke-width:1}
.dk-lt{font-size:14px;fill:var(--ink2)}
.dk-ln{font-size:16px;font-weight:500}
.dk-lab.warn .dk-ln{fill:var(--warn)}
.dk-lab.run .dk-ln{fill:var(--accent)}
.dk-cin{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);text-align:center;pointer-events:none;white-space:nowrap}
.dk-ck{font-size:12.5px;color:var(--ink3);letter-spacing:.08em}
.dk-cd{font-size:44px;font-weight:200;letter-spacing:.02em;line-height:1.15;margin:4px 0}
.dk-cd.long{font-size:34px;padding:8px 0}
.dk-cw{font-size:14px;color:var(--accent)}
.dk-cn{font-size:12px;color:var(--ink3);margin-top:8px;letter-spacing:.04em}
/* right */
.dk-fars{flex:1;display:flex;flex-direction:column}
.dk-far{flex:1;max-height:112px;display:flex;align-items:center;gap:16px;border-top:1px solid var(--line2);padding:10px 0}
.dk-far:first-child{border-top:0}
.dk-date{width:50px;flex:none;display:flex;flex-direction:column;line-height:1.25}
.dk-date b{font-size:19px;font-weight:300}.dk-date span{font-size:12px;color:var(--ink3)}
.dk-ft{flex:1}
.dk-fn{font-size:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dk-far.warn .dk-fn{color:var(--warn)}
.dk-fs{display:flex;gap:10px;align-items:center;font-size:12px;color:var(--ink3);margin-top:3px}
.dk-chip{font-size:11.5px;font-weight:600;letter-spacing:.06em;color:var(--accent)}
.dk-chip.mute{color:var(--ink3);font-weight:400;letter-spacing:0}
.dk-rel{font-size:12.5px;color:var(--ink2);white-space:nowrap}
.dk-evh{margin-top:12px;padding-top:18px;border-top:1px solid var(--line)}
.dk-ev{display:grid;grid-template-columns:16px auto 1fr;column-gap:10px;padding:7px 0;font-size:13px}
.dk-ok{grid-row:span 2;font-size:12px;color:var(--accent);line-height:20px}
.dk-ev.bad .dk-ok{color:var(--warn)}
.dk-et{white-space:nowrap}
.dk-ago{color:var(--ink3);font-size:12px;text-align:right;grid-column:3;grid-row:1}
.dk-ew{grid-column:2 / 4;grid-row:2;color:var(--ink2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:12.5px}
@media (max-width:980px){.dk-meta{flex-wrap:wrap}.dk-main{grid-template-columns:1fr;max-height:none}.dk-col+.dk-col{border-left:0;border-top:1px solid var(--line)}.dk-center{min-height:420px}.dk-concl{white-space:normal}.dk-top{padding:16px}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
</style></head><body>
<header class="dk-top">
  <div class="dk-meta"><span class="dk-brand">${LOGO}圆桌派<small>ROUNDTABLE PI</small></span><span class="dk-pill ${level}"><i></i>${esc(pill)}</span><a href="atw.html">ATW 议题 ↗</a><span class="dk-clocks"><span>本地 <b data-tz="">--:--:--</b></span><span>美东 <b data-tz="America/New_York">--:--:--</b></span><span class="dk-mkt" data-days="${esc(JSON.stringify(Object.fromEntries([...marketDays(now.getFullYear()), ...marketDays(now.getFullYear() + 1)].map((d) => [d.date, d]))))}"></span></span><span class="dk-stamp">数据 ${esc(dayWord(now, now))} ${nowHm} · 只给建议，从不下单</span>${THEME_SWITCH}</div>
  <div class="dk-slides">${slides}</div>${pager}
</header>
<div class="dk-ticker" aria-label="行情滚动条"><div class="dk-track"><div>${tickHtml}</div><div aria-hidden="true">${tickHtml}</div></div></div>
<main class="dk-main">
  <section class="dk-col">
    <div class="dk-h">在盯 · ${s.open.length} 只<span>离触发线多远</span></div>
    <div class="dk-stocks">${stockRows || `<div class="dk-stock"><div class="dk-next">台账里没有在盯的决议</div></div>`}</div>
    ${rows.length ? `<div class="dk-scale">中点 = 现价 · 两端 = ±${SCALE}%（平方根刻度）</div>` : ""}
  </section>
  <section class="dk-col dk-center">
    <div class="dk-h">24 小时表盘<span>外圈是接下来的事，内圈是过去 24 小时 · 点圆点看详情和结果</span></div>
    <div class="dk-dialwrap">
      ${dialSvg}
      <div class="dk-pop" hidden></div>
      <script type="application/json" id="dk-pops">${JSON.stringify(pops).replace(/</g, "\\u003c")}</script>
      <div class="dk-cin" data-runs="${runsJson}">
        <div class="dk-ck">距下一次自动运行</div>
        <div class="dk-cd${nextRun && nextRun.at.getTime() - nowMs >= DAY ? " long" : ""}" data-count>${nextRun ? "--:--:--" : "—"}</div>
        <div class="dk-cw" data-what>${esc(centerWhat)}</div>
        ${fresh24 ? `<a class="dk-cres" target="_blank" rel="noopener" href="${esc(fileUrl(fresh24.href))}"><span>刚公布 · ${esc(shortMacro(fresh24.name))}</span>${esc(fresh24.headline || "FRED 还没有更新数值")} ↗</a>` : ""}
      </div>
    </div>
  </section>
  <section class="dk-col">
    <div class="dk-h">更远 · 24 小时以后<span>它会做的事和市场日程</span></div>
    <div class="dk-fars">${farRows || `<div class="dk-far"><div class="dk-ft"><div class="dk-fn dk-mute">没有排期</div></div></div>`}</div>
    <div class="dk-evh"><div class="dk-h">值守证据<span>最近 2 次运行</span></div>${evid}${s.scorecard ? `<a class="dk-score" target="_blank" rel="noopener" href="${esc(fileUrl("reports/scorecard.html"))}"><b>决议成绩单 ↗</b>${esc(s.scorecard)}</a>` : ""}</div>
  </section>
</main>
<script>
const PAGE_LOAD = Date.now();
{
  // Local and New York clocks, plus the US market session (regular 9:30–16:00 ET, Mon–Fri; exchange holidays not counted).
  const nowAt = () => new Date(Date.now() + (document.documentElement.dataset.now ? Date.parse(document.documentElement.dataset.now) - PAGE_LOAD : 0));
  const fmt = (tz) => new Intl.DateTimeFormat("en-GB", { timeZone: tz || undefined, hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  const clocks = [...document.querySelectorAll(".dk-clocks b")].map((el) => [el, fmt(el.dataset.tz)]);
  const ny = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", weekday: "short", hour: "numeric", minute: "numeric", hour12: false });
  const mkt = document.querySelector(".dk-mkt");
  const days = JSON.parse(mkt.dataset.days || "{}"); // NYSE holidays and 13:00 early closes, by ET date
  const tickClock = () => {
    const t = nowAt();
    for (const [el, f] of clocks) el.textContent = f.format(t);
    const p = Object.fromEntries(ny.formatToParts(t).map((x) => [x.type, x.value]));
    const m = (Number(p.hour) % 24) * 60 + Number(p.minute), wk = !["Sat", "Sun"].includes(p.weekday);
    const day = days[p.year + "-" + p.month + "-" + p.day];
    const close = day?.close ? 780 : 960, post = day?.close ? 1020 : 1200; // early close: 13:00, after-hours to 17:00
    const [txt, open] = !wk ? ["周末休市", false] : day && !day.close ? ["休市 · " + day.name, false]
      : m >= 570 && m < close ? [day ? "美股盘中 · 13:00 提前收盘" : "美股盘中", true] : m >= 240 && m < 570 ? [day ? "盘前 · 今天 13:00 收盘" : "盘前", false] : m >= close && m < post ? ["盘后", false] : ["休市", false];
    mkt.textContent = txt; mkt.classList.toggle("open", open);
  };
  tickClock(); setInterval(tickClock, 1000);
}
{
  const slides = [...document.querySelectorAll(".dk-slide")], dots = [...document.querySelectorAll(".dk-pager button")];
  if (slides.length > 1) {
    let i = 0, hold = false;
    const show = (n) => { i = (n + slides.length) % slides.length; slides.forEach((el, k) => el.classList.toggle("on", k === i)); dots.forEach((el, k) => el.classList.toggle("on", k === i)); };
    dots.forEach((d, k) => d.addEventListener("click", () => show(k)));
    const top = document.querySelector(".dk-top");
    top.addEventListener("mouseenter", () => (hold = true));
    top.addEventListener("mouseleave", () => (hold = false));
    setInterval(() => { if (!hold && !matchMedia("(prefers-reduced-motion: reduce)").matches) show(i + 1); }, 8000);
  }
}
{
  const root = document.documentElement;
  const off = root.dataset.now ? Date.parse(root.dataset.now) - Date.now() : 0;
  const pad = (n) => String(n).padStart(2, "0");
  const fmt = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
    return (d ? d + " 天 " : "") + pad(h) + ":" + pad(m) + ":" + pad(s % 60); };
  const CX = ${CX}, CY = ${CY}, WIN = ${WINDOW};
  const cin = document.querySelector(".dk-cin");
  const runs = JSON.parse(cin.dataset.runs || "[]");
  const hand = document.querySelector(".dk-hand");
  const prog = document.querySelector(".dk-prog");
  const marks = document.querySelectorAll("[data-t]");
  const tick = () => {
    const now = new Date(Date.now() + off), t = now.getTime();
    const deg = (now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds()) / 86400 * 360;
    if (hand) hand.setAttribute("transform", "rotate(" + deg.toFixed(2) + " " + CX + " " + CY + ")");
    const next = runs.find((r) => Date.parse(r.t) > t);
    const cd = cin.querySelector("[data-count]");
    if (next) {
      const left = Date.parse(next.t) - t;
      cd.textContent = fmt(left); cd.classList.toggle("long", left >= 86400000);
      if (prog) { const c = +prog.dataset.c; prog.setAttribute("stroke-dasharray", (c * Math.min(1, left / WIN)).toFixed(1) + " " + c.toFixed(1)); prog.setAttribute("transform", "rotate(" + (deg - 90).toFixed(2) + " " + CX + " " + CY + ")"); }
    } else if (runs.length) { cd.textContent = "运行中…"; if (prog) prog.setAttribute("stroke-dasharray", "0 9999"); }
    for (const m of marks) m.classList.toggle("dk-done", Date.parse(m.dataset.t) <= t);
    const ck = document.querySelector("[data-clock]");
    if (ck) ck.textContent = pad(now.getHours()) + ":" + pad(now.getMinutes()) + ":" + pad(now.getSeconds());
  };
  tick(); setInterval(tick, 1000);
}
{
  // Dial popovers: hover previews, click pins (a dot with one link opens it), Esc or a click elsewhere closes.
  const wrap = document.querySelector(".dk-dialwrap");
  const pop = wrap && wrap.querySelector(".dk-pop");
  const data = JSON.parse((document.getElementById("dk-pops") || {}).textContent || "[]");
  let pinned = null;
  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const base = "";
  const show = (el) => {
    const items = data[+el.dataset.pop] || [];
    pop.innerHTML = items.map((i) => {
      const body = '<div class="dk-pw">' + esc(i.when) + '</div><div class="dk-pt">' + esc(i.title) + '</div>' + (i.sub ? '<div class="dk-ps">' + esc(i.sub) + '</div>' : '') + (i.href ? '<span class="dk-pgo">打开 ↗</span>' : '');
      return i.href ? '<a class="dk-pi ' + i.tone + '" target="_blank" rel="noopener" href="' + esc(base + i.href) + '">' + body + '</a>' : '<div class="dk-pi ' + i.tone + '">' + body + '</div>';
    }).join("");
    pop.hidden = false;
    const w = wrap.getBoundingClientRect(), r = el.getBoundingClientRect();
    const outward = r.left + r.width / 2 > w.left + w.width / 2; // open away from the center, so the countdown stays visible
    let x = outward ? r.right - w.left + 6 : r.left - w.left - pop.offsetWidth - 6;
    let y = r.top - w.top + r.height / 2 - pop.offsetHeight / 2;
    x = Math.max(4, Math.min(x, w.width - pop.offsetWidth - 4));
    y = Math.max(4, Math.min(y, w.height - pop.offsetHeight - 4));
    pop.style.left = x + "px"; pop.style.top = y + "px";
  };
  // leaving a dot starts a short grace period, so the pointer can cross the gap into the popover
  let timer = 0, owner = null;
  const cancel = () => { clearTimeout(timer); timer = 0; };
  const hide = () => { cancel(); timer = setTimeout(() => { if (!pinned) { pop.hidden = true; owner = null; } }, 350); };
  const unpin = () => { cancel(); if (pinned) pinned.classList.remove("on"); pinned = null; owner = null; pop.hidden = true; };
  if (pop) {
    for (const el of wrap.querySelectorAll("[data-pop]")) {
      el.addEventListener("mouseenter", () => { cancel(); if (!pinned && owner !== el) { owner = el; show(el); } });
      el.addEventListener("mouseleave", hide);
      el.addEventListener("focus", () => { cancel(); if (!pinned) { owner = el; show(el); } });
      el.addEventListener("blur", hide);
      const open = (ev) => {
        ev.stopPropagation();
        const items = data[+el.dataset.pop] || [];
        const links = items.filter((i) => i.href);
        if (items.length === 1 && links.length === 1) { window.open(base + links[0].href, "_blank", "noopener"); return; }
        if (pinned === el) return unpin();
        if (pinned) pinned.classList.remove("on");
        pinned = el; owner = el; el.classList.add("on"); show(el);
      };
      el.addEventListener("click", open);
      el.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); open(ev); } });
    }
    pop.addEventListener("mouseenter", cancel);
    pop.addEventListener("mouseleave", hide);
    pop.addEventListener("click", (ev) => ev.stopPropagation());
    document.addEventListener("click", unpin);
    document.addEventListener("keydown", (ev) => { if (ev.key === "Escape") unpin(); });
  }
}
</script>
${THEME_JS}
</body></html>
`;
}
