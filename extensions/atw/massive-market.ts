import type { SourceRecord } from "./sources";
import { massiveKey } from "../iv-history";
import { localParts } from "../market-data";
import { isTradingDay, marketDays, prevTradingDay } from "../market-hours";
import type { MarketSummary } from "./ask";
import { boundedText, plain, type Reader } from "./disclosures";
import { closedSession } from "./handoff";

type Feed = {
  from?: unknown;
  symbol?: unknown;
  close?: unknown;
  adjusted?: unknown;
  results?: Record<string, unknown>[];
  resultsCount?: number;
  next_url?: unknown;
};
type MarketCheck = { sources?: SourceRecord[]; checks: string[]; conflicts: string[]; leads: string[] };
const zone = "America/New_York";

const tickerPattern = /^[A-Z][A-Z0-9]{0,9}(?:[.-][A-Z])?$/;

function closeMinuteET(day: string) {
  return marketDays(Number(day.slice(0, 4))).some((d) => d.date === day && d.close) ? 780 : 960;
}

function atMinuteET(day: string, minute: number) {
  const noon = Date.parse(day + "T12:00:00Z");
  return noon + (minute - localParts(noon, zone).minutes) * 60_000;
}

async function get(path: string, signal: AbortSignal, key: string, read: Reader): Promise<{ data?: Feed; error?: string }> {
  try {
    signal.throwIfAborted();
    const response = await read("https://api.polygon.io/" + path, {
      signal,
      redirect: "error",
      headers: { Authorization: `Bearer ${key}` },
    });
    if (!response.ok) {
      const reason = { 401: "密钥无效", 403: "无访问权限", 429: "请求过于频繁" }[response.status];
      const error = "HTTP " + response.status + " " + (reason ?? "请求失败") + "。";
      await response.body?.cancel().catch(() => {});
      return { error };
    }
    const body = JSON.parse(await boundedText(response));
    if (body.error || (body.status && !["OK", "DELAYED"].includes(body.status))) return {};
    return { data: body };
  } catch {
    return { error: signal.aborted ? "请求已取消或超时。" : "请求失败或响应无效。" };
  }
}

function* articles(rows: Record<string, unknown>[], ticker: string, now: number, key: string) {
  for (const row of rows) {
    if (!Array.isArray(row?.tickers) || !row.tickers.includes(ticker)) continue;
    const { published_utc, title, article_url } = row;
    if (typeof published_utc !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(published_utc))
      continue;
    const at = Date.parse(published_utc);
    const utcDay = published_utc.slice(0, 10);
    if (!Number.isFinite(at) || new Date(utcDay).toISOString().slice(0, 10) !== utcDay) continue;
    if (!(at <= now) || typeof title !== "string" || typeof article_url !== "string" || article_url.length > 2048) continue;
    const url = URL.parse(article_url);
    if (url?.protocol !== "https:" || url.username || url.password || url.port) continue;
    if (!/\.[a-z]{2,}$/.test(url.hostname) || /\.(?:localhost|local|internal)$/.test(url.hostname)) continue;
    const headline = plain(title.slice(0, 1024))
      .replace(/[<>\p{C}]/gu, " ")
      .trim()
      .slice(0, 240);
    if (!headline || headline.includes(key) || url.href.includes(key)) continue;
    const { date, minutes } = localParts(at, zone);
    const time = new Date(at).toLocaleTimeString("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit" });
    yield { at, date, minutes, time, title: headline, url: url.href };
  }
}

function newsLeads(rows: Record<string, unknown>[], ticker: string, day: string, now: number, key: string) {
  const closeMinute = closeMinuteET(day);
  const items = [];
  for (const { at, date, minutes, time, title, url } of articles(rows, ticker, now, key)) {
    if (date !== day) continue;
    const session = minutes < 570 ? "盘前" : minutes < closeMinute ? "盘中" : "盘后";
    items.push({
      at,
      afterClose: minutes >= closeMinute,
      lead: `Massive 新闻线索（不能证明因果）· ${day} ${time} ET ${session} · ${title} ${url}`,
    });
  }
  return items
    .sort((a, b) => Number(a.afterClose) - Number(b.afterClose) || b.at - a.at)
    .slice(0, 4)
    .map((item) => item.lead);
}

export async function massiveMarket(
  symbol: string,
  market: MarketSummary,
  now: number,
  signal: AbortSignal,
  key = massiveKey(),
  read: Reader = fetch,
): Promise<MarketCheck> {
  const result: MarketCheck = { checks: [], conflicts: [], leads: [] };
  if (!key) return result;
  const day = market.end;
  if (!tickerPattern.test(symbol) || !Number.isFinite(now) || day !== closedSession(now)) {
    result.checks.push("Massive 核对失败，股票代码或最近收盘日无效。");
    return result;
  }

  const sources: SourceRecord[] = [];
  result.sources = sources;
  const ticker = symbol.replace("-", ".");
  const start = atMinuteET(day, 0);
  const end = start + 86_400_000;
  const from = new Date(start).toISOString();
  const until = new Date(end).toISOString();
  const [closeResult, newsResult] = await Promise.all([
    get(`v1/open-close/${ticker}/${day}?adjusted=false`, signal, key, read),
    get(`v2/reference/news?ticker=${ticker}&published_utc.gte=${from}&published_utc.lt=${until}&limit=20`, signal, key, read),
  ]);

  const bar = closeResult.data,
    news = newsResult.data;
  let status: SourceRecord["status"] = "unavailable";
  if (bar?.resultsCount === 0) {
    status = "empty";
    result.checks.push(`Massive 未返回 ${symbol} ${day} 日线。`);
  } else if (
    bar?.symbol !== ticker ||
    bar.from !== day ||
    bar.adjusted === true ||
    typeof bar.close !== "number" ||
    !Number.isFinite(bar.close) ||
    bar.close <= 0
  ) {
    result.checks.push(`Massive ${symbol} ${day} 日线核对失败。` + (closeResult.error ?? ""));
  } else {
    const price = bar.close.toFixed(2);
    const text = `${symbol} ${day} 未复权收盘价，Massive ${price}，本地 ${market.close}`;
    status = price === Number(market.close).toFixed(2) ? "verified" : "conflict";
    if (status === "verified") result.checks.push(text + "，一致。");
    else result.conflicts.push(text + "，价格冲突。");
  }

  sources.push({ scope: "收盘核对", provider: "Massive", status, detail: result.conflicts[0] ?? result.checks[0] });
  if (!Array.isArray(news?.results)) result.checks.push(`Massive ${symbol} ${day} 新闻查询失败。` + (newsResult.error ?? ""));
  else {
    result.leads = newsLeads(news.results, ticker, day, now, key);
    if (!result.leads.length) result.checks.push(`Massive 未找到 ${symbol} ${day} 的可用新闻线索。`);
  }
  sources.push({
    scope: "新闻线索",
    provider: "Massive",
    status: result.leads.length ? "used" : Array.isArray(news?.results) ? "empty" : "unavailable",
    detail: result.leads.length ? day + " 保留 " + result.leads.length + " 条标题，仅作线索。" : result.checks.at(-1)!,
  });
  return result;
}

export type EventCoverage = {
  day: string;
  status: "used" | "empty" | "unavailable";
  detail: string;
  leads: { published: string; timeET: string; phase: "隔夜" | "盘中"; tickerInTitle?: boolean; title: string; url: string }[];
};

export async function massiveEvents(
  symbol: string,
  days: string[],
  now: number,
  signal: AbortSignal,
  key = massiveKey(),
  read: Reader = fetch,
): Promise<EventCoverage[]> {
  const ticker = symbol.replace("-", ".");
  return Promise.all(
    [...new Set(days)].slice(0, 5).map(async (day): Promise<EventCoverage> => {
      const unavailable = (detail: string): EventCoverage => ({ day, status: "unavailable", detail, leads: [] });
      if (!key?.trim()) return unavailable("未配置 Massive 密钥。");
      if (
        !tickerPattern.test(symbol) ||
        !Number.isFinite(now) ||
        !/^20\d\d-\d\d-\d\d$/.test(day) ||
        !Number.isFinite(Date.parse(day)) ||
        new Date(day).toISOString().slice(0, 10) !== day ||
        !isTradingDay(day)
      )
        return unavailable("股票代码或交易日期无效。");
      const prior = prevTradingDay(day);
      const start = atMinuteET(prior, closeMinuteET(prior));
      const open = atMinuteET(day, 570);
      const end = atMinuteET(day, closeMinuteET(day));
      if (end > now) return unavailable("该交易日尚未收盘。");
      const from = new Date(start).toISOString(),
        until = new Date(end).toISOString();
      const { data, error } = await get(
        `v2/reference/news?ticker=${ticker}&published_utc.gte=${from}&published_utc.lt=${until}&sort=published_utc&order=asc&limit=100`,
        signal,
        key,
        read,
      );
      if (!Array.isArray(data?.results)) return unavailable(error ?? "历史新闻响应无效。");
      const items = [...articles(data.results, ticker, now, key)]
        .filter((item) => item.at >= start && item.at < end)
        .sort((a, b) => a.at - b.at);
      const links = new Set<string>(),
        titles = new Set<string>();
      const leads: EventCoverage["leads"] = [];
      const counts = { 隔夜: 0, 盘中: 0 };
      for (const { at, date, time, title, url } of items) {
        const link = url.split("#")[0];
        const normalized = title.toLowerCase().replace(/\s+/g, " ");
        if (links.has(link) || titles.has(normalized)) continue;
        links.add(link);
        titles.add(normalized);
        const phase = at < open ? "隔夜" : "盘中";
        if (++counts[phase] > 2) continue;
        const tickerInTitle = title
          .toUpperCase()
          .split(/[^A-Z0-9.-]+/)
          .some((word) => word.replace(/[.-]+$/, "").replace("-", ".") === ticker);
        leads.push({ tickerInTitle, published: new Date(at).toISOString(), timeET: date + " " + time, phase, title, url });
      }
      const truncated = data.next_url || data.results.length >= 100;
      const detail =
        (leads.length ? "保留标题 " + leads.length + " 条，仅为线索。" : "未找到可用的当日线索。") +
        (truncated ? "仅检查首批结果，覆盖不全。" : "") +
        (counts.隔夜 > 2 || counts.盘中 > 2 ? "每个时段只展示最早两条。" : "");
      return { day, status: leads.length ? "used" : "empty", detail, leads };
    }),
  );
}
