/**
 * calendar.ts — the dates that matter for the stocks being watched, cached for the dashboard.
 *
 *   bun scripts/calendar.ts              refresh data/calendar.json
 *   bun scripts/calendar.ts --if-stale 6 refresh only if the cache is older than 6 hours
 *
 * Macro: FOMC decisions and CPI / jobs / PCE / PPI / retail sales / GDP releases for the next
 * 60 days, plus those of the last 3 days (marked released on the dashboard) (mc_calendar: federalreserve.gov + FRED; FRED needs FRED_API_KEY).
 * Per stock: next earnings date (and whether Yahoo marks it as an estimate) and ex-dividend date,
 * for every symbol with an open decision in the journal (Yahoo quoteSummary).
 *
 * The dashboard reads the cache and never goes to the network. A part that fails keeps the events
 * it had last time, so one bad fetch does not empty the calendar.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadJournal } from "../extensions/journal";
import { quoteSummary } from "../extensions/fa";
import { tools as macroTools } from "../extensions/macro";
import { ROOT } from "../extensions/market-data";

export interface CalEvent {
  date: string; // YYYY-MM-DD (US Eastern)
  kind: "macro" | "earnings" | "dividend";
  title: string;
  symbol?: string;
  level?: string; // 高 / 中 (macro)
  time?: string; // e.g. 美东 14:00 声明
  at?: number; // minutes after midnight ET, when known
  estimate?: boolean; // earnings date not confirmed by the company
}

export interface Calendar {
  fetched: string;
  symbols: string[];
  events: CalEvent[];
  gaps: string[];
}

export const calendarFile = (root = ROOT) => join(root, "data", "calendar.json");

/** mc_calendar's markdown table → events. Rows look like `| 2026-12-10（周四） | 约 1 个交易日 | CPI 通胀 | 高 | 通常美东 8:30（开盘前） |`. */
export function parseMacro(markdown: string): CalEvent[] {
  return markdown
    .split("\n")
    .map((l) => l.match(/^\|\s*(\d{4}-\d{2}-\d{2})[^|]*\|[^|]*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|/))
    .filter((m): m is RegExpMatchArray => !!m)
    .map((m) => {
      const hm = m[4].match(/(\d{1,2}):(\d{2})/);
      return { date: m[1], kind: "macro" as const, title: m[2].replace(/\*\*/g, ""), level: m[3], time: m[4], at: hm ? Number(hm[1]) * 60 + Number(hm[2]) : undefined };
    });
}

const etDay = (sec: number) => new Date(sec * 1000).toLocaleDateString("en-CA", { timeZone: "America/New_York" });

/** Yahoo calendarEvents → this symbol's upcoming earnings and ex-dividend dates. */
export function parseStock(symbol: string, ce: any, today: string): CalEvent[] {
  const out: CalEvent[] = [];
  const earn: number[] = (ce?.earnings?.earningsDate ?? []).map((d: any) => d?.raw).filter(Number.isFinite);
  const next = earn.map(etDay).filter((d) => d >= today).sort()[0];
  if (next) out.push({ date: next, kind: "earnings", symbol, title: `${symbol} 财报`, estimate: ce.earnings?.isEarningsDateEstimate === true });
  const ex = ce?.exDividendDate?.raw;
  if (Number.isFinite(ex) && etDay(ex) >= today) out.push({ date: etDay(ex), kind: "dividend", symbol, title: `${symbol} 除息日` });
  return out;
}

export function loadCalendar(root = ROOT): Calendar | undefined {
  try {
    return JSON.parse(readFileSync(calendarFile(root), "utf8"));
  } catch {
    return undefined;
  }
}

export async function refreshCalendar(opts: { root?: string; symbols?: string[]; days?: number } = {}): Promise<Calendar> {
  const root = opts.root ?? ROOT;
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const symbols = opts.symbols ?? [...new Set(loadJournal(root).filter((e) => e.status === "open").map((e) => e.symbol.toUpperCase()))];
  const old = loadCalendar(root);
  const gaps: string[] = [];

  let macro: CalEvent[];
  try {
    const cal = macroTools.find((t) => t.name === "mc_calendar")!;
    const text = await cal.run({ days: opts.days ?? 60 } as any, AbortSignal.timeout(30_000));
    macro = parseMacro(text);
    for (const g of text.match(/^- .+$/gm) ?? []) gaps.push(g.slice(2));
  } catch (e) {
    gaps.push(`宏观日历这次没有取到（${(e as Error).message}），沿用上次的`);
    macro = (old?.events ?? []).filter((x) => x.kind === "macro");
  }

  const stock = await Promise.all(
    symbols.map((sym) =>
      quoteSummary(sym, ["calendarEvents"], AbortSignal.timeout(20_000)).then(
        (r: any) => parseStock(sym, r.calendarEvents, today),
        () => (old?.events ?? []).filter((x) => x.symbol === sym), // ETFs answer 404: nothing to show, or keep what we had
      ),
    ),
  );

  // keep the last 3 days of macro events: "what just came out" is worth seeing too
  const since = new Date(Date.parse(today + "T12:00:00Z") - 3 * 86_400_000).toISOString().slice(0, 10);
  const recent = (old?.events ?? []).filter((x) => x.kind === "macro" && x.date >= since && x.date < today && !macro.some((m) => m.date === x.date && m.title === x.title));
  macro = [...recent, ...macro];
  const cal: Calendar = {
    fetched: new Date().toISOString(),
    symbols,
    events: [...macro, ...stock.flat()].filter((e) => e.date >= since).sort((a, b) => a.date.localeCompare(b.date) || (a.at ?? 0) - (b.at ?? 0)),
    gaps,
  };
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(calendarFile(root), JSON.stringify(cal, null, 2) + "\n");
  return cal;
}

if (import.meta.main) {
  const i = process.argv.indexOf("--if-stale");
  const hours = i > 0 ? Number(process.argv[i + 1] ?? 6) : 0;
  const old = loadCalendar();
  if (hours && old && Date.now() - Date.parse(old.fetched) < hours * 3600_000) process.exit(0);
  const cal = await refreshCalendar();
  const n = (k: CalEvent["kind"]) => cal.events.filter((e) => e.kind === k).length;
  console.log(`日历已更新：${n("macro")} 个宏观事件，${n("earnings")} 个财报日，${n("dividend")} 个除息日（${cal.symbols.join("、") || "没有在盯的股票"}）`);
  for (const g of cal.gaps) console.log(`  · ${g}`);
}
