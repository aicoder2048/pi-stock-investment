/**
 * macro.ts — pi extension: macro tools (prefix `mc_`) for the macro strategist.
 *
 *   mc_regime    rates, curve, inflation, jobs, credit spreads, dollar (FRED), with the values
 *                1 and 3 months earlier and the 5-year range; SPY trend and VIX (data/)
 *   mc_calendar  upcoming FOMC decisions (federalreserve.gov) and CPI / jobs / PCE / GDP /
 *                retail sales / PPI release dates (FRED release calendar)
 *   mc_sectors   the 11 SPDR sector ETFs against SPY over 1 / 3 / 6 months, and which sector
 *                a stock belongs to (data/ + Yahoo profile)
 *
 * FRED needs FRED_API_KEY (from .env, loaded by just). FRED data is fetched live, not stored:
 * a run makes about a dozen requests, far below FRED's 120 a minute.
 *
 * Load with: pi -e ./extensions/macro.ts
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import { quoteSummary } from "./fa";
import { getDaily } from "./market-data";
import { resolveSymbol } from "./news";

const UA = { "User-Agent": "Mozilla/5.0 (Macintosh) pi-macro-extension" };
const DAY = 86_400_000;

// ============================================================================
// Pure helpers (exported for tests)
// ============================================================================

export interface Obs {
  date: string; // YYYY-MM-DD
  value: number;
}

/** FRED observations JSON → numeric observations (FRED writes "." for missing values). */
export function parseObs(json: any): Obs[] {
  return (json?.observations ?? [])
    .map((o: any) => ({ date: String(o.date), value: Number(o.value) }))
    .filter((o: Obs, i: number) => json.observations[i].value !== "." && Number.isFinite(o.value) && /^\d{4}-\d{2}-\d{2}$/.test(o.date));
}

export const shiftDay = (day: string, days: number) => new Date(Date.parse(day + "T00:00:00Z") + days * DAY).toISOString().slice(0, 10);

/** The last observation on or before `day`. */
export function at(obs: Obs[], day: string): Obs | undefined {
  let found: Obs | undefined;
  for (const o of obs) if (o.date <= day) found = o;
  return found;
}

/** Monthly index → year-over-year % change, dated like the later month. */
export function yoy(obs: Obs[]): Obs[] {
  const byMonth = new Map(obs.map((o) => [o.date.slice(0, 7), o.value]));
  return obs.flatMap((o) => {
    const prev = byMonth.get(`${Number(o.date.slice(0, 4)) - 1}${o.date.slice(4, 7)}`);
    return prev ? [{ date: o.date, value: (o.value / prev - 1) * 100 }] : [];
  });
}

export interface Meeting {
  decision: string; // YYYY-MM-DD: the last day of the meeting, when the statement comes out
  sep: boolean; // with the Summary of Economic Projections (dot plot)
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** federalreserve.gov FOMC calendar page → scheduled meetings (decision day). */
export function parseFomc(html: string): Meeting[] {
  const out: Meeting[] = [];
  const marks = [...html.matchAll(/>\s*(\d{4}) FOMC Meetings\s*</g)];
  marks.forEach((m, i) => {
    const year = Number(m[1]);
    const seg = html.slice(m.index!, i + 1 < marks.length ? marks[i + 1].index : undefined);
    const months = [...seg.matchAll(/fomc-meeting__month[^>]*>\s*<strong>([^<]+)<\/strong>/g)].map((x) => x[1].trim());
    const dates = [...seg.matchAll(/fomc-meeting__date[^>]*>([^<]+)</g)].map((x) => x[1].trim());
    months.forEach((mon, k) => {
      const d = dates[k] ?? "";
      const days = d.match(/^(\d{1,2})(?:-(\d{1,2}))?/);
      if (!days) return;
      const lastMonth = mon.split("/").pop()!.slice(0, 3).toLowerCase();
      const mi = MONTHS.indexOf(lastMonth);
      if (mi < 0) return;
      const day = Number(days[2] ?? days[1]);
      out.push({ decision: `${year}-${String(mi + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`, sep: d.includes("*") });
    });
  });
  return [...new Map(out.map((x) => [x.decision, x])).values()].sort((a, b) => a.decision.localeCompare(b.decision));
}

/** Weekdays after `from` up to and including `to` (US holidays not counted, so "about"). */
export function weekdaysBetween(from: string, to: string): number {
  let n = 0;
  for (let d = shiftDay(from, 1); d <= to; d = shiftDay(d, 1)) {
    const w = new Date(d + "T00:00:00Z").getUTCDay();
    if (w !== 0 && w !== 6) n++;
  }
  return n;
}

/** % change over the last `n` bars. */
export function change(closes: number[], n: number): number {
  return closes.length > n ? (closes[closes.length - 1] / closes[closes.length - 1 - n] - 1) * 100 : NaN;
}

export const SECTORS: Record<string, { name: string; yahoo: string }> = {
  XLK: { name: "科技", yahoo: "Technology" },
  XLC: { name: "通信服务", yahoo: "Communication Services" },
  XLY: { name: "可选消费", yahoo: "Consumer Cyclical" },
  XLP: { name: "必需消费", yahoo: "Consumer Defensive" },
  XLF: { name: "金融", yahoo: "Financial Services" },
  XLV: { name: "医疗", yahoo: "Healthcare" },
  XLI: { name: "工业", yahoo: "Industrials" },
  XLE: { name: "能源", yahoo: "Energy" },
  XLB: { name: "原材料", yahoo: "Basic Materials" },
  XLU: { name: "公用事业", yahoo: "Utilities" },
  XLRE: { name: "房地产", yahoo: "Real Estate" },
};

export const sectorEtf = (yahooSector?: string) => Object.keys(SECTORS).find((k) => SECTORS[k].yahoo === yahooSector);

const fmt = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : "n/a");
const pct = (x: number) => (Number.isFinite(x) ? `${x >= 0 ? "+" : "−"}${Math.abs(x).toFixed(1)}%` : "n/a");
/** Date and minutes since midnight in New York: release times and "today" are US Eastern. */
export function eastern(now = new Date()): { day: string; minutes: number } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(now)
      .map((x) => [x.type, x.value]),
  );
  return { day: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}

/** An event dated today whose release time (minutes after midnight ET) has passed. */
export const released = (date: string, at: number, now = eastern()) => date < now.day || (date === now.day && now.minutes >= at);

const today = () => eastern().day;
const stamp = () => new Date().toISOString().slice(0, 16).replace("T", " ");

function table(headers: string[], rows: string[][]): string {
  return [`| ${headers.join(" | ")} |`, `|${"---|".repeat(headers.length)}`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
}

// ============================================================================
// Data
// ============================================================================

function fredKey(): string {
  const key = process.env.FRED_API_KEY?.trim();
  if (!key) throw new Error("没有 FRED_API_KEY：在项目的 .env 里加一行 FRED_API_KEY=…，并用 just 启动（just 会读入 .env）");
  return key;
}

async function fred(path: string, params: Record<string, string>, signal?: AbortSignal): Promise<any> {
  const q = new URLSearchParams({ ...params, api_key: fredKey(), file_type: "json" });
  const res = await fetch(`https://api.stlouisfed.org/fred/${path}?${q}`, { headers: UA, signal });
  // the error text never includes the URL: it carries the key
  if (!res.ok) throw new Error(`FRED 请求失败 HTTP ${res.status}（${path}）`);
  return res.json();
}

export async function fredSeries(id: string, start: string, signal?: AbortSignal): Promise<Obs[]> {
  return parseObs(await fred("series/observations", { series_id: id, observation_start: start }, signal));
}

async function closes(sym: string, signal?: AbortSignal): Promise<{ closes: number[]; last: string }> {
  const d = await getDaily(sym, { signal });
  return { closes: d.rows.map((r) => r.c), last: d.rows[d.rows.length - 1]?.date ?? "?" };
}

// ============================================================================
// Tools
// ============================================================================

export interface ToolSpec {
  name: string;
  label: string;
  description: string;
  params: Record<string, TSchema>;
  run(p: Record<string, any>, signal?: AbortSignal): Promise<string>;
}

export const tools: ToolSpec[] = [];

interface Indicator {
  id: string;
  name: string;
  unit: "%" | "pt";
  yoy?: boolean;
  note: string;
}

export const INDICATORS: Indicator[] = [
  { id: "DFF", name: "联邦基金有效利率", unit: "%", note: "政策利率" },
  { id: "DGS2", name: "2 年期美债收益率", unit: "%", note: "对降息 / 加息预期最敏感" },
  { id: "DGS10", name: "10 年期美债收益率", unit: "%", note: "长期利率，影响估值和房贷" },
  { id: "T10Y2Y", name: "收益率曲线 10Y−2Y", unit: "%", note: "小于 0 为倒挂" },
  { id: "CPIAUCSL", name: "CPI 同比", unit: "%", yoy: true, note: "月度" },
  { id: "CPILFESL", name: "核心 CPI 同比", unit: "%", yoy: true, note: "不含食品和能源，月度" },
  { id: "UNRATE", name: "失业率", unit: "%", note: "月度" },
  { id: "BAMLH0A0HYM2", name: "高收益债利差", unit: "%", note: "上升 = 信用风险偏好下降" },
  { id: "DTWEXBGS", name: "美元指数（广义）", unit: "pt", note: "上升 = 美元走强" },
];

tools.push({
  name: "mc_regime",
  label: "MC: 宏观环境",
  description:
    "宏观环境快照：联邦基金利率、2 年 / 10 年美债收益率、收益率曲线、CPI 和核心 CPI 同比、失业率、高收益债利差、美元指数（FRED），每项给出最新值和日期、1 个月前和 3 个月前的值、5 年区间；另有 SPY 相对 200 日均线的位置和 VIX（本地市场数据库）。",
  params: {},
  async run(_p, signal) {
    const end = today();
    const start = shiftDay(end, -6 * 366);
    const series = await Promise.all(
      INDICATORS.map((ind) =>
        fredSeries(ind.id, start, signal).then(
          (obs) => ({ ind, obs: ind.yoy ? yoy(obs) : obs, err: "" }),
          (e: Error) => ({ ind, obs: [] as Obs[], err: e.message }),
        ),
      ),
    );
    if (series.every((s) => s.err)) throw new Error(series[0].err);
    const rows = series.map(({ ind, obs, err }) => {
      const last = obs[obs.length - 1];
      if (!last) return [ind.name, `获取失败：${err || "无数据"}`, "", "", "", ind.id];
      const m1 = at(obs, shiftDay(last.date, -30));
      const m3 = at(obs, shiftDay(last.date, -91));
      const recent = obs.filter((o) => o.date >= shiftDay(last.date, -5 * 365));
      const lo = Math.min(...recent.map((o) => o.value));
      const hi = Math.max(...recent.map((o) => o.value));
      const u = ind.unit === "%" ? "%" : "";
      return [ind.name, `**${fmt(last.value)}${u}**（${last.date}）`, m1 ? `${fmt(m1.value)}${u}` : "n/a", m3 ? `${fmt(m3.value)}${u}` : "n/a", `${fmt(lo)}–${fmt(hi)}${u}`, `${ind.id} · ${ind.note}`];
    });
    let market = "";
    try {
      const [spy, vix] = await Promise.all([closes("SPY", signal), closes("^VIX", signal)]);
      const c = spy.closes;
      const ma200 = c.slice(-200).reduce((a, b) => a + b, 0) / Math.min(200, c.length);
      const v = vix.closes;
      market =
        `\n\n**市场（本地市场数据库，Yahoo 日线）**\n` +
        `- SPY ${fmt(c[c.length - 1])}（${spy.last}），${c[c.length - 1] >= ma200 ? "高于" : "低于"} 200 日均线 ${fmt(ma200)}（${pct((c[c.length - 1] / ma200 - 1) * 100)}）；1 个月 ${pct(change(c, 21))}，3 个月 ${pct(change(c, 63))}\n` +
        `- VIX ${fmt(v[v.length - 1])}（${vix.last}），1 个月前 ${fmt(v[v.length - 22])}，5 年区间 ${fmt(Math.min(...v.slice(-1260)))}–${fmt(Math.max(...v.slice(-1260)))}`;
    } catch (e) {
      market = `\n\n市场数据获取失败：${(e as Error).message}`;
    }
    return (
      `## 宏观环境（FRED，获取于 ${stamp()} UTC）\n` +
      `每项都注明了最新数据的日期：日度数据通常滞后 1–2 天，月度数据（CPI、失业率）滞后约 1 个月。\n\n` +
      table(["指标", "最新", "1 个月前", "3 个月前", "5 年区间", "FRED 代码 · 说明"], rows) +
      market
    );
  },
});

export const RELEASES = [
  { id: 10, name: "CPI 通胀", level: "高" },
  { id: 50, name: "非农就业（就业报告）", level: "高" },
  { id: 54, name: "PCE 通胀（个人收入与支出）", level: "中" },
  { id: 46, name: "PPI 生产者价格", level: "中" },
  { id: 9, name: "零售销售", level: "中" },
  { id: 53, name: "GDP", level: "中" },
];

export interface MacroEvent {
  date: string; // YYYY-MM-DD, US Eastern
  name: string;
  level: string; // 高 / 中
  time: string;
  at: number; // release time, minutes after midnight ET
}

/** FOMC decisions (federalreserve.gov) and FRED-calendar releases from `from` to `to`, by date. */
export async function calendarEvents(from: string, to: string, signal?: AbortSignal): Promise<{ events: MacroEvent[]; gaps: string[] }> {
  const events: MacroEvent[] = [];
  const gaps: string[] = [];
  try {
    const res = await fetch("https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm", { headers: UA, signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const meetings = parseFomc(await res.text());
    if (!meetings.length) throw new Error("页面格式变了，没有解析出会议日期");
    for (const m of meetings)
      if (m.decision >= from && m.decision <= to)
        events.push({ date: m.decision, name: `FOMC 利率决议${m.sep ? "（含经济预测和点阵图）" : ""}`, level: "高", time: "美东 14:00 声明，14:30 记者会", at: 14 * 60 });
  } catch (e) {
    gaps.push(`FOMC 日历获取失败（${(e as Error).message}），请写明"FOMC 日期未核实"`);
  }
  const lists = await Promise.all(
    RELEASES.map((r) =>
      fred("release/dates", { release_id: String(r.id), realtime_start: from, realtime_end: "9999-12-31", include_release_dates_with_no_data: "true", sort_order: "asc", limit: "20" }, signal).then(
        (j) => ({ r, dates: (j.release_dates ?? []).map((x: any) => String(x.date)) as string[], err: "" }),
        (e: Error) => ({ r, dates: [] as string[], err: e.message }),
      ),
    ),
  );
  for (const { r, dates, err } of lists) {
    if (err) gaps.push(`${r.name}：${err}`);
    for (const d of dates) if (d >= from && d <= to) events.push({ date: d, name: r.name, level: r.level, time: "通常美东 8:30（开盘前）", at: 8 * 60 + 30 });
  }
  events.sort((a, b) => a.date.localeCompare(b.date));
  return { events, gaps };
}

/** The dates on which FRED published a new vintage of a series (on or after `from`). */
export async function fredVintages(id: string, from: string, signal?: AbortSignal): Promise<string[]> {
  const j = await fred("series/vintagedates", { series_id: id, realtime_start: from }, signal);
  return (j.vintage_dates ?? []).map(String);
}

tools.push({
  name: "mc_calendar",
  label: "MC: 宏观事件日历",
  description:
    "未来 N 天的宏观大事：FOMC 利率决议（美联储官网，标出是否有点阵图）和 CPI、非农就业、PCE、PPI、零售销售、GDP 的发布日期（FRED 发布日历），每项给出距今大约几个交易日和重要程度。",
  params: {
    days: Type.Optional(Type.Number({ description: "往后看多少个日历日，默认 45，最多 120", minimum: 1, maximum: 120 })),
  },
  async run(p, signal) {
    const from = today();
    const to = shiftDay(from, Math.min(120, p.days ?? 45));
    const { events, gaps } = await calendarEvents(from, to, signal);
    const rows = events.map((e) => {
      const n = weekdaysBetween(from, e.date);
      const w = ["日", "一", "二", "三", "四", "五", "六"][new Date(e.date + "T00:00:00Z").getUTCDay()];
      return [`${e.date}（周${w}）`, e.date === from ? (released(e.date, e.at) ? "今天，**已公布**" : "今天，尚未公布") : `约 ${n} 个交易日`, e.name, e.level, e.time];
    });
    const soon = events.filter((e) => e.level === "高" && !released(e.date, e.at) && weekdaysBetween(from, e.date) <= 2);
    const done = events.filter((e) => released(e.date, e.at));
    return (
      `## 宏观事件日历：${from} 至 ${to}\n来源：FOMC 来自美联储官网会议日历；其余来自 FRED 发布日历 · 获取于 ${stamp()} UTC\n\n` +
      (rows.length ? table(["日期", "距今", "事件", "重要程度", "时间"], rows) : "这段时间里没有找到列出的事件。") +
      (soon.length ? `\n\n⚠️ 2 个交易日内有高重要度事件：${soon.map((e) => `${e.date} ${e.name}`).join("；")}。` : "") +
      (done.length ? `\n\n今天已公布：${done.map((e) => e.name).join("；")}。本工具没有公布结果，结果要看新闻（新闻分析师），不要猜。` : "") +
      (gaps.length ? `\n\n数据缺口：\n${gaps.map((g) => `- ${g}`).join("\n")}` : "") +
      `\n\n注意：交易日按工作日估算，没有扣除美国假日。FRED 只列出已排期的发布；没有列出不代表没有。`
    );
  },
});

tools.push({
  name: "mc_sectors",
  label: "MC: 板块轮动",
  description:
    "11 个行业 ETF（XLK、XLF、XLE…）相对 SPY 的 1 / 3 / 6 个月强弱，按 3 个月相对强弱排名，并标出各自是否高于 50 日均线。给出股票代码时，标出它所属的板块（Yahoo 行业分类）。日线来自本地市场数据库。",
  params: {
    symbol: Type.Optional(Type.String({ description: "可选：要定位板块的股票代码，如 NVDA。ETF、指数和加密货币没有板块" })),
  },
  async run(p, signal) {
    let mine: string | undefined;
    let note = "";
    if (p.symbol) {
      const { sym, crypto } = resolveSymbol(p.symbol);
      if (crypto) note = `${sym} 是加密货币，不属于任何股票板块。`;
      else {
        const r = await quoteSummary(sym, ["assetProfile"], signal).catch(() => ({}) as any);
        const sector = r.assetProfile?.sector as string | undefined;
        mine = sectorEtf(sector);
        note = mine ? `${sym} 属于 ${SECTORS[mine].name}（Yahoo：${sector}），对应 ${mine}。` : `${sym} 没有板块分类（ETF、指数，或 Yahoo 没有数据）。`;
      }
    }
    const syms = ["SPY", ...Object.keys(SECTORS)];
    const data = await Promise.all(syms.map((s) => closes(s, signal)));
    const spy = data[0].closes;
    const bench = [21, 63, 126].map((n) => change(spy, n));
    const rows = Object.keys(SECTORS).map((k, i) => {
      const c = data[i + 1].closes;
      const rel = [21, 63, 126].map((n, j) => change(c, n) - bench[j]);
      const ma50 = c.slice(-50).reduce((a, b) => a + b, 0) / Math.min(50, c.length);
      return { k, rel, above: c[c.length - 1] >= ma50, abs3: change(c, 63) };
    });
    rows.sort((a, b) => b.rel[1] - a.rel[1]);
    const body = rows.map((r, i) => [
      String(i + 1),
      `${r.k === mine ? "**→ " : ""}${r.k} ${SECTORS[r.k].name}${r.k === mine ? "**" : ""}`,
      pct(r.rel[0]),
      pct(r.rel[1]),
      pct(r.rel[2]),
      pct(r.abs3),
      r.above ? "上方" : "下方",
    ]);
    return (
      `## 板块轮动（数据截至 ${data[0].last}，本地市场数据库 / Yahoo 日线）\n` +
      `SPY 1 个月 ${pct(bench[0])}，3 个月 ${pct(bench[1])}，6 个月 ${pct(bench[2])}。下表的"相对"是板块 ETF 涨跌减去 SPY 涨跌。\n` +
      (note ? `${note}\n` : "") +
      `\n` +
      table(["排名", "板块", "相对 1 个月", "相对 3 个月", "相对 6 个月", "3 个月绝对", "50 日均线"], body) +
      `\n\n按"相对 3 个月"排序。前几名是近期资金偏好的板块，后几名是被冷落的板块；1 个月和 3 个月方向相反，说明轮动可能正在转向。`
    );
  },
});

export default function macroExtension(pi: ExtensionAPI) {
  tools.forEach((spec, i) =>
    pi.registerTool({
      name: spec.name,
      label: spec.label,
      description: spec.description,
      parameters: Type.Object(spec.params),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      ...(i === 0
        ? {
            promptGuidelines: [
              "mc_* tools return dated macro data (FRED, federalreserve.gov) and sector ETF performance. Quote every number with its date; never fill in a value or a release date from memory.",
            ],
          }
        : {}),
      async execute(_id, params, signal) {
        const text = await spec.run(params as Record<string, any>, signal);
        return { content: [{ type: "text", text }], details: {} };
      },
    }),
  );
}
