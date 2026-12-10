/**
 * brief.ts — the pre-open brief and the after-close recap. No language model.
 *
 *   bun scripts/brief.ts          pre-open brief (launchd 08:30 ET; `just brief` by hand)
 *   bun scripts/brief.ts --close  after-close recap (scripts/after-close.sh, after the check)
 *
 *   - what the after-close check did last time (journal/watch-log.jsonl)
 *   - macro events released since the previous trading day (the brief) or today (the recap):
 *     the actual numbers from FRED and the day's close-to-close move (extensions/event-results.ts)
 *   - open items in the decision journal, with how far the latest close is from each price line
 *   - high- and medium-importance macro events in the next 3 days (FRED key needed; skipped without)
 *
 * Written to reports/briefs/<date>.md (recap: <date>-close.md), each with an .html copy the
 * dashboard links to, and shown as a silent macOS notification. COMMITTEE_NOTIFY=off skips it.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, loadJournal, type Entry } from "../extensions/journal";
import { releasedResults, renderResult, headlineOf, type EventResult } from "../extensions/event-results";
import { tools as macroTools, eastern as etNow } from "../extensions/macro";
import { prevTradingDay } from "../extensions/market-hours";
import { dataDir, parseCsv, ROOT, type Row } from "../extensions/market-data";
import { refreshCalendar } from "./calendar";
import { writeDashboard } from "./dashboard";
import { renderBriefPage } from "./brief-page";
import { eastern } from "./watch";

// ============================================================================
// Pure helpers (exported for tests)
// ============================================================================

export type Closes = Record<string, { date: string; c: number } | undefined>;

/** One open item: its price lines with the distance from the latest close. */
export function itemLines(e: Entry, closes: Closes): string[] {
  const out = [`- **#${e.id} ${e.symbol}** · ${e.recommendation ?? "—"} · ${eastern(e.created).date} 决议 · ${e.expires} 到期`];
  for (const t of e.triggers) {
    const dist = t.all
      .flatMap((c) => {
        if (c.kind !== "close") return [];
        const last = closes[c.symbol];
        if (!last) return [`${c.symbol} 没有本地行情`];
        const pct = ((c.value - last.c) / last.c) * 100;
        const holds = c.op === ">" ? last.c > c.value : c.op === ">=" ? last.c >= c.value : c.op === "<" ? last.c < c.value : last.c <= c.value;
        return [
          `${c.symbol} 最新 ${last.c.toFixed(2)}，` +
            (holds ? "现在已成立（要先回到另一侧，再跨过来才触发）" : `距离 ${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`),
        ];
      })
      .join("；");
    out.push(`  - ${t.all.map(describe).join(" 且 ")}${t.label ? `（${t.label}）` : ""}${dist ? ` — ${dist}` : ""}`);
  }
  return out;
}

export interface LastCheck {
  at: string;
  open: number;
  hits: number[];
}

export function lastCheck(log: string): LastCheck | undefined {
  const recs = log
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((r) => r.event === "check");
  return recs.at(-1);
}

/** The calendar tool's table rows of the next few days, high and medium importance only. */
export function macroRows(markdown: string): string[] {
  return markdown.split("\n").filter((l) => /^\|\s*\d{4}-\d{2}-\d{2}/.test(l) && /\|\s*(高|中)\s*\|/.test(l));
}

// ============================================================================
// Run
// ============================================================================

function bars(sym: string): Row[] {
  const f = join(dataDir(), `${sym.toUpperCase()}.csv`);
  return existsSync(f) ? parseCsv(readFileSync(f, "utf8")) : [];
}

function latestClose(sym: string): { date: string; c: number } | undefined {
  const last = bars(sym).at(-1);
  return last ? { date: last.date, c: last.c } : undefined;
}

if (import.meta.main && process.env.COMMITTEE_WATCH === "off") console.log("已关闭（COMMITTEE_WATCH=off）");
else if (import.meta.main) {
  const close = process.argv.includes("--close");
  const now = etNow();
  const today = now.day;
  const open = loadJournal().filter((e) => e.status === "open");
  const symbols = [...new Set(open.flatMap((e) => e.triggers.flatMap((t) => t.all.flatMap((c) => (c.kind === "close" ? [c.symbol] : [])))))];
  const closes: Closes = Object.fromEntries(symbols.map((s) => [s, latestClose(s)]));

  const parts = [close ? `# 收盘复盘 ${today}` : `# 今日简报 ${today}`, ""];
  const logPath = join(ROOT, "journal", "watch-log.jsonl");
  const check = existsSync(logPath) ? lastCheck(readFileSync(logPath, "utf8")) : undefined;
  parts.push(
    close ? "## 今天收盘后检查" : "## 上次收盘后检查",
    check
      ? `${check.at.slice(0, 16).replace("T", " ")} UTC：${check.open} 条等待复查，${check.hits.length ? `触发 ${check.hits.map((i) => `#${i}`).join("、")}（新决议见 reports/）` : "没有触发"}`
      : "还没有运行过（just watch）。",
    "",
  );

  // what the released events said, and how the market took them
  let results: EventResult[] = [];
  let resultsNote: string | undefined;
  const since = close ? today : prevTradingDay(today);
  parts.push(close ? "## 今天公布的宏观事件：结果和市场反应" : `## 已公布的宏观事件：结果和市场反应（${since} 起）`);
  if (process.env.FRED_API_KEY) {
    try {
      const react = Object.fromEntries(["SPY", ...symbols.filter((s) => s !== "SPY")].map((s) => [s, bars(s)]).filter(([, r]) => (r as Row[]).length)) as Record<string, Row[]>;
      results = (await releasedResults(since, now, react, AbortSignal.timeout(60_000))).results;
      parts.push(...(results.length ? results.flatMap((r) => [...renderResult(r), ""]) : ["没有。", ""]));
    } catch (e) {
      resultsNote = `这次没有取到（${(e as Error).message}）。`;
      parts.push(resultsNote, "");
    }
  } else parts.push((resultsNote = "未启用：需要 .env 里的 FRED_API_KEY。"), "");

  parts.push(
    `## 等待复查（${open.length} 条）`,
    ...(open.length ? open.flatMap((e) => itemLines(e, closes)) : ["没有未结事项。"]),
    "",
  );

  let events: string[] = [];
  let upcomingNote: string | undefined;
  if (process.env.FRED_API_KEY) {
    try {
      const cal = macroTools.find((t) => t.name === "mc_calendar")!;
      events = macroRows(await cal.run({ days: 3 } as any, AbortSignal.timeout(30_000)));
      parts.push("## 未来 3 天的宏观事件", ...(events.length ? ["| 日期 | 距今 | 事件 | 重要程度 | 时间 |", "|---|---|---|---|---|", ...events] : ["没有。"]), "");
    } catch (e) {
      parts.push("## 未来 3 天的宏观事件", (upcomingNote = `这次没有取到（${(e as Error).message}）。`), "");
    }
  } else parts.push("## 未来 3 天的宏观事件", (upcomingNote = "未启用：需要 .env 里的 FRED_API_KEY。"), "");

  const text = parts.join("\n");
  const dir = join(ROOT, "reports", "briefs");
  mkdirSync(dir, { recursive: true });
  const base = join(dir, close ? `${today}-close` : today);
  writeFileSync(`${base}.md`, text + "\n");
  writeFileSync(
    `${base}.html`,
    renderBriefPage({ kind: close ? "close" : "morning", date: today, generated: new Date(), since, check, results, resultsNote, open, closes, upcoming: events, upcomingNote, mdFile: `${base.slice(dir.length + 1)}.md` }),
  );
  // for the dashboard dial: what each released event said, and where its card is
  const sidecar = {
    kind: close ? "close" : "morning",
    date: today,
    results: results.map((r, i) => ({ name: r.event.name, date: r.event.date, at: r.event.at, anchor: `ev-${i}`, headline: r.readings.length || !r.noBar ? headlineOf(r) : "", pending: !r.readings.length, noBar: r.noBar })),
  };
  writeFileSync(`${base}.json`, JSON.stringify(sidecar, null, 1) + "\n");
  console.log(text);
  console.log(`\n—— 已保存 ${base.slice(ROOT.length + 1)}.md / .html`);
  if (!close) {
    try {
      await refreshCalendar(); // macro events and earnings dates for the dashboard
    } catch {
      // the calendar keeps what it had
    }
  }
  try {
    writeDashboard(); // keep reports/dashboard.html current
  } catch {
    // the brief matters more than the page
  }

  if (process.env.COMMITTEE_NOTIFY !== "off" && process.platform === "darwin") {
    const said = results.filter((r) => r.readings.length || !r.noBar).map((r) => `${r.event.name.replace(/（.*$/, "")}：${headlineOf(r)}`);
    const todayEvents = events.filter((r) => r.includes(today) && !r.includes("已公布")).map((r) => r.split("|")[3]?.trim());
    const body = close
      ? said.join("；")
      : [said.join("；"), `${open.length} 条等待复查`, todayEvents.length ? `今天：${todayEvents.join("、")}` : "", check?.hits.length ? `昨天触发 ${check.hits.length} 条` : ""].filter(Boolean).join("；");
    if (body) spawnSync("osascript", ["-e", `display notification ${JSON.stringify(body)} with title ${JSON.stringify(close ? "投委会收盘复盘" : "投委会今日简报")}`], { stdio: "ignore" });
  }
}
