/**
 * brief-page.ts — the brief and the after-close recap as a standalone HTML page
 * (reports/briefs/<date>.html, <date>-close.html), in the dashboard's colors.
 *
 * Top: one sentence with what matters, four numbers. Then the released macro events (actual vs
 * the period before, and the day's close-to-close move), each open decision as a price corridor
 * between its two nearest lines, and the next three days. Desktop only; light and dark.
 */
import type { LastCheck } from "./brief";
import { describe, type Condition, type Entry } from "../extensions/journal";
import { fmtReading, type EventResult } from "../extensions/event-results";
import { LOGO } from "./dashboard-page";
import { THEME_CSS, THEME_HEAD, THEME_JS, THEME_SWITCH } from "./themes";
import { eastern } from "./watch";

export type Closes = Record<string, { date: string; c: number } | undefined>;

export interface BriefData {
  kind: "morning" | "close";
  date: string; // US Eastern
  generated: Date;
  since: string; // released events from this day on
  check?: LastCheck;
  results: EventResult[];
  resultsNote?: string; // why there are no results (no key, fetch failed)
  open: Entry[];
  closes: Closes;
  upcoming: string[]; // mc_calendar table rows
  upcomingNote?: string;
  mdFile: string; // the Markdown copy, relative to the page
}

const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const WEEK = ["日", "一", "二", "三", "四", "五", "六"];
const weekday = (d: string) => `周${WEEK[new Date(d + "T12:00:00Z").getUTCDay()]}`;
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
const hm = (t: Date) => `${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`;
const signed = (x: number, d = 1) => `${x >= 0 ? "+" : "−"}${Math.abs(x).toFixed(d)}`;
const px = (x: number) => x.toFixed(2);
const shortName = (n: string) => n.replace(/（.*$/, "");

// ============================================================================
// Pure helpers (exported for tests)
// ============================================================================

export interface PriceLine {
  value: number;
  pct: number; // from the latest close to the line
  label?: string;
  above: boolean;
}

/** One open decision, laid out: its own symbol's two nearest lines, its dates, everything else as text. */
export function layoutEntry(e: Entry, closes: Closes) {
  const last = closes[e.symbol];
  const lines: PriceLine[] = [];
  const dates: { value: string; label?: string }[] = [];
  const other: string[] = [];
  for (const t of e.triggers) {
    const [c] = t.all;
    if (t.all.length === 1 && c.kind === "close" && c.symbol === e.symbol && last) lines.push({ value: c.value, pct: ((c.value - last.c) / last.c) * 100, label: t.label, above: c.op === ">" || c.op === ">=" });
    else if (t.all.length === 1 && c.kind === "date") dates.push({ value: c.value, label: t.label });
    else other.push(`${t.all.map((x: Condition) => describe(x)).join(" 且 ")}${t.label ? `（${t.label}）` : ""}`);
  }
  // the nearest line on each side of the close (a line already crossed stays in "other")
  const below = lines.filter((l) => !l.above && l.pct < 0).sort((a, b) => b.pct - a.pct)[0];
  const above = lines.filter((l) => l.above && l.pct > 0).sort((a, b) => a.pct - b.pct)[0];
  for (const l of lines) if (l !== below && l !== above) other.push(`${e.symbol} 收盘${l.above ? "高于" : "低于"} ${l.value}${l.label ? `（${l.label}）` : ""}${(l.above ? l.pct <= 0 : l.pct >= 0) ? " · 现在已成立，要先回到另一侧" : ""}`);
  const nearest = [below, above].filter((x): x is PriceLine => !!x).sort((a, b) => Math.abs(a.pct) - Math.abs(b.pct))[0];
  return { last, below, above, nearest, dates: dates.sort((a, b) => a.value.localeCompare(b.value)), other };
}

/** The upcoming-events table rows of mc_calendar → cells. */
export function parseUpcoming(rows: string[]) {
  return rows.map((r) => {
    const [date, dist, name, level, time] = r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim().replace(/\*\*/g, ""));
    return { date: date.slice(0, 10), dist, name, level, time };
  });
}

/** The one sentence at the top. */
export function headline(d: BriefData): string {
  const out: string[] = [];
  if (d.kind === "close" && d.check) out.push(d.check.hits.length ? `收盘后检查触发了 <em>${d.check.hits.map((i) => `#${i}`).join("、")}</em>` : "收盘后检查没有触发");
  const r = d.results.find((x) => x.readings.length) ?? d.results[0];
  if (r) {
    const pick = r.readings.find((x) => /核心.*同比/.test(x.label)) ?? r.readings.find((x) => x.kind === "yoy") ?? r.readings[0];
    out.push(pick ? `${esc(shortName(r.event.name))} 出炉：${esc(pick.label)} <em>${esc(fmtReading(pick, pick.now))}</em>` : `${esc(shortName(r.event.name))} 已公布，FRED 还没更新数值`);
  }
  const near = d.open
    .map((e) => ({ e, n: layoutEntry(e, d.closes).nearest }))
    .filter((x) => x.n)
    .sort((a, b) => Math.abs(a.n!.pct) - Math.abs(b.n!.pct))[0];
  if (near) out.push(`${esc(near.e.symbol)} 离${near.n!.above ? "上方" : "下方"}触发线最近，只差 <em>${esc(Math.abs(near.n!.pct).toFixed(1))}%</em>`);
  if (!out.length) out.push(d.open.length ? `${d.open.length} 条决议在等复查，今天没有要处理的事` : "没有在盯的决议");
  return out.join("；") + "。";
}

// ============================================================================
// Render
// ============================================================================

function stats(d: BriefData): string {
  const nextDate = d.open.flatMap((e) => layoutEntry(e, d.closes).dates.map((x) => x.value)).filter((x) => x >= d.date).sort()[0];
  const near = d.open.map((e) => ({ e, n: layoutEntry(e, d.closes).nearest })).filter((x) => x.n).sort((a, b) => Math.abs(a.n!.pct) - Math.abs(b.n!.pct))[0];
  const ev = d.results.length;
  const tiles = [
    { k: d.kind === "close" ? "今天收盘后检查" : "上次收盘后检查", v: d.check ? (d.check.hits.length ? `触发 ${d.check.hits.length} 条` : "没有触发") : "还没运行", s: d.check ? `${hm(new Date(d.check.at))}（本地） · 看了 ${d.check.open} 条` : "尚无 ATW 检查记录", hot: !!d.check?.hits.length },
    { k: "等待复查", v: `${d.open.length} 条`, s: nextDate ? `最近的复查日 ${md(nextDate)} ${weekday(nextDate)}` : "没有定好的复查日" },
    { k: "离触发线最近", v: near ? `${near.e.symbol} ${Math.abs(near.n!.pct).toFixed(1)}%` : "—", s: near ? `${near.n!.above ? "涨过" : "跌破"} ${px(near.n!.value)}` : "没有价格线", hot: !!near && Math.abs(near.n!.pct) < 3 },
    { k: d.kind === "close" ? "今天公布" : `${md(d.since)} 以来公布`, v: ev ? `${ev} 个宏观事件` : "没有", s: ev ? d.results.map((r) => shortName(r.event.name)).join("、") : "宏观日历里没有已公布的事件" },
  ];
  return `<section class="bf-stats">${tiles.map((t) => `<div class="bf-stat${t.hot ? " hot" : ""}"><span>${esc(t.k)}</span><b>${esc(t.v)}</b><small>${esc(t.s)}</small></div>`).join("")}</section>`;
}

function eventCard(r: EventResult, i: number): string {
  const tiles = r.readings
    .map((x) => {
      const delta = x.prev === undefined || x.kind === "diff" ? "" : x.now - x.prev;
      const dTxt = delta === "" ? "" : Math.abs(delta) < 0.05 ? `<i class="flat">持平</i>` : `<i class="delta">${delta > 0 ? "▲" : "▼"} ${Math.abs(delta).toFixed(1)}</i>`;
      return `<div class="bf-tile"><span class="bf-tl">${esc(x.label)}</span><b class="bf-tv">${esc(fmtReading(x, x.now))}</b><span class="bf-tp">${x.prev === undefined ? "上期无可比数据" : `上期 ${esc(fmtReading(x, x.prev))}`}${dTxt}</span></div>`;
    })
    .join("");
  const max = Math.max(1, ...r.reaction.map((x) => Math.abs(x.pct)));
  const react = r.noBar
    ? `<p class="bf-wait">${esc(r.event.date)} 还没有收盘，收盘后的值守会补上当天涨跌。</p>`
    : `<div class="bf-react">${[...r.reaction]
        .sort((a, b) => (a.symbol === "SPY" ? -1 : b.symbol === "SPY" ? 1 : b.pct - a.pct))
        .map((x) => {
          const w = (Math.abs(x.pct) / max) * 50;
          return `<div class="bf-rr"><span class="bf-rs">${esc(x.symbol)}</span><span class="bf-rbar"><i class="${x.pct >= 0 ? "up" : "down"}" style="${x.pct >= 0 ? "left:50%" : `left:${(50 - w).toFixed(1)}%`};width:${Math.max(w, 0.6).toFixed(1)}%"></i></span><b class="${x.pct >= 0 ? "up" : "down"}">${signed(x.pct)}%</b><small>收 ${px(x.c)}</small></div>`;
        })
        .join("")}</div>`;
  const notes = [
    r.pending.length ? `FRED 还没有更新 ${r.pending.join("、")}${r.event.name.startsWith("FOMC") ? "：目标利率通常在决议生效后一两天才进 FRED，决议原文见美联储官网" : "：通常公布后几分钟到一小时，下次运行会补上"}。` : "",
    r.errors.length ? `没有取到：${r.errors.join("；")}` : "",
  ].filter(Boolean);
  return `<article class="bf-ev" id="ev-${i}">
  <header><h3>${esc(shortName(r.event.name))}</h3><span class="bf-chip${r.event.level === "高" ? " hot" : ""}">重要度 ${esc(r.event.level)}</span><span class="bf-when">${esc(r.event.date)} ${weekday(r.event.date)} · ${esc(r.event.time)}</span></header>
  ${r.readings.length ? `<div class="bf-sub">实际公布（${esc(r.readings[0].period)}数据）</div><div class="bf-tiles">${tiles}</div>` : ""}
  ${notes.map((n) => `<p class="bf-note">${esc(n)}</p>`).join("")}
  <div class="bf-sub">当天市场反应 <small>收盘对前一天收盘</small></div>${react}
  ${r.readings.length ? `<p class="bf-src">来源：FRED ${esc([...new Set(r.sources)].join(" / "))}，${esc(r.event.date)} 版。FRED 不提供市场预期，这里只和上一期比，不判断是否超预期。</p>` : ""}
</article>`;
}

function entryRow(e: Entry, closes: Closes, today: string): string {
  const L = layoutEntry(e, closes);
  let corridor = `<div class="bf-cor empty">${L.last ? `最新收盘 ${px(L.last.c)} · 没有本股的价格线` : "没有本地行情"}</div>`;
  if (L.last && (L.below || L.above)) {
    const lo = L.below?.value ?? L.last.c * 0.97;
    const hi = L.above?.value ?? L.last.c * 1.03;
    const pos = Math.min(96, Math.max(4, ((L.last.c - lo) / (hi - lo)) * 100));
    const near = (l?: PriceLine) => (l && l === L.nearest && Math.abs(l.pct) < 3 ? " hot" : "");
    corridor = `<div class="bf-cor">
      <div class="bf-ct"><span class="bf-seg lo${near(L.below)}" style="left:0;width:${pos}%"></span><span class="bf-seg hi${near(L.above)}" style="left:${pos}%;width:${100 - pos}%"></span>${L.below ? `<i class="bf-tick" style="left:0"></i>` : ""}${L.above ? `<i class="bf-tick" style="left:100%"></i>` : ""}<i class="bf-dot" style="left:${pos}%"></i></div>
      <div class="bf-cl"><span class="${near(L.below)}">${L.below ? `▼ ${px(L.below.value)} · ${signed(L.below.pct)}%` : "下方没有线"}</span><span class="bf-now">${esc(md(L.last.date))} 收 <b>${px(L.last.c)}</b></span><span class="${near(L.above)}">${L.above ? `▲ ${px(L.above.value)} · ${signed(L.above.pct)}%` : "上方没有线"}</span></div>
      <div class="bf-why"><span>${esc(L.below?.label ?? "")}</span><span>${esc(L.above?.label ?? "")}</span></div>
    </div>`;
  }
  const dates = L.dates.map((x) => `<li class="${x.value <= today ? "due" : ""}"><span><b>${esc(md(x.value))} ${weekday(x.value)}</b> 复查日</span>${x.label ? `<small>${esc(x.label)}</small>` : ""}</li>`).join("");
  return `<div class="bf-item">
    <div class="bf-who"><b>${esc(e.symbol)}</b><span>#${e.id} · ${esc(e.recommendation ?? "—")}</span><small>${esc(eastern(e.created).date)} 决议 · ${esc(md(e.expires))} 到期</small></div>
    ${corridor}
    <ul class="bf-dates">${dates || "<li class='none'>没有定好的复查日</li>"}${L.other.map((o) => `<li class="other">${esc(o)}</li>`).join("")}</ul>
  </div>`;
}

export function renderBriefPage(d: BriefData): string {
  const title = d.kind === "close" ? "收盘复盘" : "今日简报";
  const order = [...d.open].sort((a, b) => Math.abs(layoutEntry(a, d.closes).nearest?.pct ?? 99) - Math.abs(layoutEntry(b, d.closes).nearest?.pct ?? 99));
  const up = parseUpcoming(d.upcoming);
  const events = d.results.length
    ? d.results.map((r, i) => eventCard(r, i)).join("")
    : `<p class="bf-empty">${esc(d.resultsNote ?? (d.kind === "close" ? "今天没有日历里的宏观事件公布。" : "上一个交易日以来没有日历里的宏观事件公布。"))}</p>`;
  const upcoming = up.length
    ? `<div class="bf-up">${up.map((u) => `<div class="bf-ur"><span class="bf-ud"><b>${esc(md(u.date))}</b>${esc(weekday(u.date))}</span><span class="bf-un">${esc(u.name)}</span><span class="bf-chip${u.level === "高" ? " hot" : ""}">重要度 ${esc(u.level)}</span><span class="bf-ut">${esc(u.time)}</span><span class="bf-us">${esc(u.dist)}</span></div>`).join("")}</div>`
    : `<p class="bf-empty">${esc(d.upcomingNote ?? "未来 3 天没有日历里的宏观事件。")}</p>`;

  return `<!DOCTYPE html><html lang="zh-CN"><head>${THEME_HEAD}<meta charset="utf-8"><title>${title} ${esc(d.date)} · 圆桌派</title>
<style>
${THEME_CSS}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,-apple-system,"PingFang SC",sans-serif;font-variant-numeric:tabular-nums}
.bf{max-width:1180px;margin:0 auto;padding:28px 48px 56px}
.bf-meta{display:flex;align-items:center;gap:18px;color:var(--ink2);font-size:13px}
.bf-brand{display:flex;align-items:center;gap:8px;color:var(--ink);font-weight:600;font-size:15px}
.bf-brand small{font-weight:400;letter-spacing:.2em;color:var(--ink3);font-size:11px}
.dk-logo{width:22px;height:22px}
.bf-kind{padding:2px 10px;border:1px solid var(--accent);color:var(--accent);border-radius:999px;font-size:12px}
.bf-stamp{margin-left:auto}
h1.bf-hl{font-family:var(--serif);font-size:34px;line-height:1.3;font-weight:500;margin:22px 0 26px;letter-spacing:-.01em}
h1.bf-hl em{font-style:normal;color:var(--warn)}
.bf-stats{display:grid;grid-template-columns:repeat(4,1fr);border-top:1px solid var(--line);border-bottom:1px solid var(--line)}
.bf-stat{padding:16px 20px;display:flex;flex-direction:column;gap:2px}
.bf-stat+.bf-stat{border-left:1px solid var(--line)}
.bf-stat span{color:var(--ink2);font-size:12px}
.bf-stat b{font-size:22px;font-weight:500}
.bf-stat.hot b{color:var(--warn)}
.bf-stat small{color:var(--ink3);font-size:12px}
section.bf-sec{margin-top:40px}
.bf-h{display:flex;align-items:baseline;gap:12px;margin:0 0 14px;font-size:13px;font-weight:600;letter-spacing:.06em;color:var(--ink2)}
.bf-h small{font-weight:400;letter-spacing:0;color:var(--ink3)}
.bf-ev:target{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent)}
.bf-ev{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:20px 24px;margin-bottom:16px}
.bf-ev header{display:flex;align-items:center;gap:12px;margin-bottom:6px}
.bf-ev h3{font-family:var(--serif);margin:0;font-size:20px;font-weight:600}
.bf-when{margin-left:auto;color:var(--ink2);font-size:12px}
.bf-chip{font-size:11px;padding:1px 8px;border-radius:999px;background:var(--line2);color:var(--ink2)}
.bf-chip.hot{background:var(--warn-soft);color:var(--warn)}
.bf-sub{margin:16px 0 8px;font-size:12px;color:var(--ink2)}
.bf-sub small{color:var(--ink3);margin-left:6px}
.bf-tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:10px}
.bf-tile{border:1px solid var(--line);border-radius:8px;padding:12px 14px;display:flex;flex-direction:column;gap:2px}
.bf-tl{font-size:12px;color:var(--ink2)}
.bf-tv{font-size:28px;font-weight:500;line-height:1.2}
.bf-tp{font-size:12px;color:var(--ink3);display:flex;gap:8px}
.bf-tp i{font-style:normal}
i.up,b.up{color:var(--accent)} i.down,b.down{color:var(--warn)} i.flat,i.delta{color:var(--ink2)}
.bf-react{display:flex;flex-direction:column;gap:6px;max-width:640px}
.bf-rr{display:grid;grid-template-columns:56px 1fr 64px 90px;align-items:center;gap:12px}
.bf-rs{font-weight:600}
.bf-rbar{position:relative;height:8px;background:var(--line2);border-radius:4px}
.bf-rbar::after{content:"";position:absolute;left:50%;top:-3px;bottom:-3px;width:1px;background:var(--ink3)}
.bf-rbar i{position:absolute;top:0;bottom:0;border-radius:4px}
.bf-rbar i.up{background:var(--accent)} .bf-rbar i.down{background:var(--warn)}
.bf-rr b{text-align:right;font-weight:500}
.bf-rr small{color:var(--ink3)}
.bf-wait,.bf-note{margin:6px 0;padding:8px 12px;border-left:2px solid var(--ink3);color:var(--ink2);background:var(--line2);border-radius:0 6px 6px 0;font-size:13px}
.bf-src{margin:14px 0 0;color:var(--ink3);font-size:12px}
.bf-empty{color:var(--ink2)}
.bf-item{display:grid;grid-template-columns:200px 1fr 300px;gap:28px;align-items:start;padding:18px 0;border-top:1px solid var(--line)}
.bf-item:last-child{border-bottom:1px solid var(--line)}
.bf-who{display:flex;flex-direction:column;gap:2px}
.bf-who b{font-size:20px;font-weight:600;letter-spacing:.02em}
.bf-who span{color:var(--ink)}
.bf-who small{color:var(--ink3)}
.bf-cor{padding-top:6px}
.bf-cor.empty{color:var(--ink3)}
.bf-ct{position:relative;height:14px;margin:0 6px}
.bf-seg{position:absolute;top:6px;height:2px;background:var(--line)}
.bf-seg.hot{background:var(--warn);height:3px;top:5.5px}
.bf-tick{position:absolute;top:0;width:2px;height:14px;background:var(--ink3);margin-left:-1px}
.bf-dot{position:absolute;top:2px;width:10px;height:10px;margin-left:-5px;border-radius:50%;background:var(--ink);box-shadow:0 0 0 2px var(--bg)}
.bf-cl{display:flex;justify-content:space-between;margin-top:6px;font-size:13px;color:var(--ink2)}
.bf-cl .hot{color:var(--warn);font-weight:500}
.bf-now b{color:var(--ink);font-weight:600}
.bf-why{display:flex;justify-content:space-between;gap:24px;font-size:12px;color:var(--ink3);margin-top:2px}
.bf-why span:last-child{text-align:right}
.bf-dates{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px;font-size:13px}
.bf-dates li{display:flex;flex-direction:column}
.bf-dates li b{font-weight:500}
.bf-dates li.due b{color:var(--warn)}
.bf-dates small,.bf-dates li.other,.bf-dates li.none{color:var(--ink3);font-size:12px}
.bf-up{display:flex;flex-direction:column}
.bf-ur{display:grid;grid-template-columns:90px 1fr 90px 220px 140px;gap:16px;align-items:center;padding:12px 0;border-top:1px solid var(--line)}
.bf-ur:last-child{border-bottom:1px solid var(--line)}
.bf-ur .bf-chip{justify-self:start}
.bf-ud b{font-size:17px;font-weight:500;margin-right:6px}
.bf-ud{color:var(--ink2);font-size:12px}
.bf-un{font-weight:500}
.bf-ut,.bf-us{color:var(--ink2);font-size:13px}
.bf-us{text-align:right}
footer.bf-foot{margin-top:44px;color:var(--ink3);font-size:12px;display:flex;gap:16px}
footer.bf-foot a{color:var(--ink2)}
</style></head><body><main class="bf">
<div class="bf-meta"><span class="bf-brand">${LOGO}圆桌派<small>ROUNDTABLE PI</small></span><span class="bf-kind">${title}</span><span class="bf-stamp">美东 ${esc(d.date)} ${weekday(d.date)} · 生成于本地 ${hm(d.generated)} · 只给建议，从不下单</span>${THEME_SWITCH}</div>
<h1 class="bf-hl">${headline(d)}</h1>
${stats(d)}
<section class="bf-sec"><h2 class="bf-h">宏观事件：结果和市场反应<small>${d.kind === "close" ? "今天公布的" : `${esc(d.since)} 以来公布的`}</small></h2>${events}</section>
<section class="bf-sec"><h2 class="bf-h">等待复查 · ${d.open.length} 条<small>离触发线由近到远；价格线按最新收盘计算，条件按收盘判断</small></h2>${order.map((e) => entryRow(e, d.closes, d.date)).join("") || `<p class="bf-empty">没有未结事项。</p>`}</section>
<section class="bf-sec"><h2 class="bf-h">未来 3 天的宏观事件</h2>${upcoming}</section>
<footer class="bf-foot"><span>数据：FRED（宏观数值、发布日历）· 美联储官网（FOMC）· data/*.csv（日线收盘）</span><a href="${esc(d.mdFile)}" target="_blank" rel="noopener">Markdown 版</a></footer>
</main>${THEME_JS}</body></html>
`;
}
