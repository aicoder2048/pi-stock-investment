/**
 * event-results.ts — what a released macro event actually said, and how the market took it.
 *
 *   actual    the new value next to the one before it, from FRED (CPI, PPI, PCE, retail sales,
 *             payrolls, GDP, the fed funds target after an FOMC decision)
 *   reaction  the release day's close against the day before, for SPY and the watched symbols
 *
 * A number is shown only once FRED has published the release-day vintage (series/vintagedates),
 * so the brief never passes off last month's value as today's. FRED has no consensus forecasts:
 * nothing here says "beat" or "missed".
 *
 * No language model. Used by scripts/brief.ts (the morning brief and the after-close recap).
 */
import { at, calendarEvents, fredSeries, fredVintages, shiftDay, yoy, type MacroEvent, type Obs } from "./macro";
import type { Row } from "./market-data";

// ============================================================================
// Pure helpers (exported for tests)
// ============================================================================

type Kind = "mom" | "yoy" | "diff" | "level";
interface Measure {
  series: string;
  label: string;
  kind: Kind;
  unit?: string; // for "level" and "diff"
}

/** Which FRED series answer "what did it say" for each event (matched on the start of its name). */
export const MEASURES: { name: string; freq: "M" | "Q" | "FOMC"; measures: Measure[] }[] = [
  { name: "CPI", freq: "M", measures: [
    { series: "CPIAUCSL", label: "CPI 环比", kind: "mom" },
    { series: "CPIAUCSL", label: "CPI 同比", kind: "yoy" },
    { series: "CPILFESL", label: "核心 CPI 环比", kind: "mom" },
    { series: "CPILFESL", label: "核心 CPI 同比", kind: "yoy" },
  ] },
  { name: "PPI", freq: "M", measures: [
    { series: "PPIFIS", label: "PPI 环比", kind: "mom" },
    { series: "PPIFIS", label: "PPI 同比", kind: "yoy" },
  ] },
  { name: "PCE", freq: "M", measures: [
    { series: "PCEPI", label: "PCE 同比", kind: "yoy" },
    { series: "PCEPILFE", label: "核心 PCE 环比", kind: "mom" },
    { series: "PCEPILFE", label: "核心 PCE 同比", kind: "yoy" },
  ] },
  { name: "零售销售", freq: "M", measures: [{ series: "RSAFS", label: "零售销售环比", kind: "mom" }] },
  { name: "非农", freq: "M", measures: [
    { series: "PAYEMS", label: "非农新增就业", kind: "diff", unit: "千人" },
    { series: "UNRATE", label: "失业率", kind: "level", unit: "%" },
  ] },
  { name: "GDP", freq: "Q", measures: [{ series: "A191RL1Q225SBEA", label: "实际 GDP 年化季环比", kind: "level", unit: "%" }] },
  { name: "FOMC", freq: "FOMC", measures: [
    { series: "DFEDTARL", label: "联邦基金目标下限", kind: "level", unit: "%" },
    { series: "DFEDTARU", label: "联邦基金目标上限", kind: "level", unit: "%" },
  ] },
];

export const measuresFor = (eventName: string) => MEASURES.find((m) => eventName.startsWith(m.name));

export interface Reading {
  label: string;
  period: string; // 11 月 / 2026 Q3 / 决议后
  now: number;
  prev?: number;
  kind: Kind;
  unit?: string;
}

const periodOf = (date: string, freq: "M" | "Q" | "FOMC") =>
  freq === "Q" ? `${date.slice(0, 4)} Q${Math.floor((Number(date.slice(5, 7)) - 1) / 3) + 1}` : freq === "M" ? `${Number(date.slice(5, 7))} 月` : "决议后";

/** The latest value of a measure and the one before it. FOMC: the target the day after the decision against the decision day. */
export function read(m: Measure, obs: Obs[], freq: "M" | "Q" | "FOMC", released: string): Reading | undefined {
  if (freq === "FOMC") {
    const after = obs.find((o) => o.date > released);
    const before = at(obs, released);
    return after ? { label: m.label, period: periodOf(after.date, freq), now: after.value, prev: before?.value, kind: m.kind, unit: m.unit } : undefined;
  }
  // consecutive periods only: FRED has gaps (no October 2025 CPI), and a change across a gap is not "the last period"
  const back = (d: string) => {
    const [y, mo] = [Number(d.slice(0, 4)), Number(d.slice(5, 7)) - (freq === "Q" ? 3 : 1)];
    return mo < 1 ? `${y - 1}-${String(mo + 12).padStart(2, "0")}-01` : `${y}-${String(mo).padStart(2, "0")}-01`;
  };
  const level = new Map(obs.map((o) => [o.date, o.value]));
  const step = (f: (cur: number, prev: number) => number) =>
    obs.flatMap((o) => (level.has(back(o.date)) ? [{ date: o.date, value: f(o.value, level.get(back(o.date))!) }] : []));
  const series = m.kind === "yoy" ? yoy(obs) : m.kind === "mom" ? step((c, p) => (c / p - 1) * 100) : m.kind === "diff" ? step((c, p) => c - p) : obs;
  const last = series.at(-1);
  if (!last || last.date !== obs.at(-1)?.date) return undefined; // the newest period could not be computed
  const prev = series.find((o) => o.date === back(last.date));
  return { label: m.label, period: periodOf(last.date, freq), now: last.value, prev: prev?.value, kind: m.kind, unit: m.unit };
}

const signed = (x: number, d: number) => `${x >= 0 ? "+" : "−"}${Math.abs(x).toFixed(d)}`;

export function fmtReading(r: Reading, v: number): string {
  if (r.kind === "mom" || r.kind === "yoy") return `${signed(v, 1)}%`;
  if (r.kind === "diff") return `${signed(v, 0)} ${r.unit ?? ""}`.trim();
  return `${v.toFixed(2)}${r.unit ?? ""}`;
}

/** The release day's close against the close before it, or undefined while that day has no bar. */
export function dayMove(rows: Row[], day: string): { c: number; pct: number } | undefined {
  const i = rows.findIndex((r) => r.date === day);
  if (i < 1) return undefined;
  return { c: rows[i].c, pct: (rows[i].c / rows[i - 1].c - 1) * 100 };
}

export interface EventResult {
  event: MacroEvent;
  readings: Reading[];
  pending: string[]; // measures FRED has not updated yet
  errors: string[];
  sources: string[];
  reaction: { symbol: string; c: number; pct: number }[];
  noBar: boolean; // the release day has not closed yet
}

/** Markdown for one released event. */
export function renderResult(r: EventResult): string[] {
  const out = [`### ${r.event.name} · ${r.event.date} 公布`];
  if (r.readings.length)
    out.push(
      "",
      `| 指标 | 本次（${r.readings[0].period}） | 上一期 |`,
      "|---|---|---|",
      ...r.readings.map((x) => `| ${x.label} | **${fmtReading(x, x.now)}** | ${x.prev === undefined ? "—" : fmtReading(x, x.prev)} |`),
      "",
      `来源：FRED ${[...new Set(r.sources)].join(" / ")}（${r.event.date} 版）。FRED 不提供市场预期，这里不判断是否超预期。`,
    );
  if (r.pending.length) out.push("", `FRED 还没有更新 ${r.pending.join("、")}${r.event.name.startsWith("FOMC") ? "（目标利率通常在决议生效后一两天才进 FRED；决议原文见美联储官网）" : "（通常公布后几分钟到一小时）"}，下次运行会补上。`);
  if (r.errors.length) out.push("", `没有取到：${r.errors.join("；")}`);
  out.push(
    "",
    r.noBar
      ? `**市场反应：** ${r.event.date} 还没有收盘，收盘后的值守会补上当天涨跌。`
      : `**市场反应（${r.event.date} 收盘对前一天收盘）：** ${r.reaction.map((x) => `${x.symbol} ${signed(x.pct, 1)}%（${x.c.toFixed(2)}）`).join("，") || "没有本地行情"}`,
  );
  return out;
}

/** One line for a notification: "CPI 同比 +2.9%（上期 +3.0%）；SPY +0.4%". */
export function headlineOf(r: EventResult): string {
  const pick = r.readings.find((x) => /核心.*同比/.test(x.label)) ?? r.readings.find((x) => x.kind === "yoy") ?? r.readings.find((x) => x.kind !== "level" || r.event.name.startsWith("FOMC")) ?? r.readings[0];
  const value = pick ? `${pick.label} ${fmtReading(pick, pick.now)}${pick.prev !== undefined ? `（上期 ${fmtReading(pick, pick.prev)}）` : ""}` : `${r.event.name}已公布`;
  const spy = r.reaction.find((x) => x.symbol === "SPY");
  return `${value}${spy ? `；SPY ${signed(spy.pct, 1)}%` : ""}`;
}

// ============================================================================
// Fetch
// ============================================================================

/** Events released between `from` and now (US Eastern), each with what it said and the day's move. */
export async function releasedResults(
  from: string,
  now: { day: string; minutes: number },
  closes: Record<string, Row[]>,
  signal?: AbortSignal,
): Promise<{ results: EventResult[]; gaps: string[] }> {
  const { events, gaps } = await calendarEvents(from, now.day, signal);
  const done = events.filter((e) => e.date < now.day || now.minutes >= e.at);
  const results: EventResult[] = [];
  for (const event of done) {
    const spec = measuresFor(event.name);
    const res: EventResult = { event, readings: [], pending: [], errors: [], sources: [], reaction: [], noBar: false };
    for (const m of spec?.measures ?? []) {
      try {
        const start = shiftDay(event.date, spec!.freq === "FOMC" ? -10 : spec!.freq === "Q" ? -500 : -800);
        const obs = await fredSeries(m.series, start, signal);
        const fresh = spec!.freq === "FOMC" ? obs.some((o) => o.date > event.date) : (await fredVintages(m.series, event.date, signal)).includes(event.date);
        const r = fresh ? read(m, obs, spec!.freq, event.date) : undefined;
        if (r) {
          res.readings.push(r);
          res.sources.push(m.series);
        } else res.pending.push(m.label);
      } catch (e) {
        res.errors.push(`${m.label}（${(e as Error).message}）`);
      }
    }
    for (const [symbol, rows] of Object.entries(closes)) {
      const mv = dayMove(rows, event.date);
      if (mv) res.reaction.push({ symbol, ...mv });
    }
    res.noBar = !res.reaction.length;
    results.push(res);
  }
  return { results, gaps };
}
