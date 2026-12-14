import { massiveKey } from "../iv-history";
import { localParts } from "../market-data";
import { marketDays } from "../market-hours";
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
};
type MarketCheck = { checks: string[]; conflicts: string[]; leads: string[] };
const zone = "America/New_York";

function newsLeads(rows: Record<string, unknown>[], ticker: string, day: string, now: number, key: string) {
  const early = marketDays(Number(day.slice(0, 4))).some((d) => d.date === day && d.close);
  const closeMinute = early ? 780 : 960;
  const items = [];
  for (const row of rows) {
    if (!Array.isArray(row?.tickers) || !row.tickers.includes(ticker)) continue;
    const { published_utc, title, article_url } = row;
    if (typeof published_utc !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(published_utc)) continue;
    const at = Date.parse(published_utc);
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
    if (date !== day) continue;
    const session = minutes < 570 ? "盘前" : minutes < closeMinute ? "盘中" : "盘后";
    const time = new Date(at).toLocaleTimeString("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit" });
    items.push({ at, afterClose: minutes >= closeMinute, lead: `Massive 新闻线索（不能证明因果）· ${day} ${time} ET ${session} · ${headline} ${url.href}` });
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
  if (!/^[A-Z][A-Z0-9]{0,9}(?:[.-][A-Z])?$/.test(symbol) || !Number.isFinite(now) || day !== closedSession(now)) {
    result.checks.push("Massive 核对失败，股票代码或最近收盘日无效。");
    return result;
  }

  async function get(path: string): Promise<Feed | undefined> {
    try {
      const response = await read("https://api.polygon.io/" + path, {
        signal,
        redirect: "error",
        headers: { Authorization: `Bearer ${key}` },
      });
      const body = JSON.parse(await boundedText(response));
      if (body.error || (body.status && !["OK", "DELAYED"].includes(body.status))) return;
      return body;
    } catch {
      return;
    }
  }

  const ticker = symbol.replace("-", ".");
  const noon = Date.parse(day + "T12:00:00Z");
  const start = noon - localParts(noon, zone).minutes * 60_000;
  const end = start + 86_400_000;
  const from = new Date(start).toISOString();
  const until = new Date(end).toISOString();
  const [bar, news] = await Promise.all([
    get(`v1/open-close/${ticker}/${day}?adjusted=false`),
    get(`v2/reference/news?ticker=${ticker}&published_utc.gte=${from}&published_utc.lt=${until}&limit=20`),
  ]);

  if (bar?.resultsCount === 0) result.checks.push(`Massive 未返回 ${symbol} ${day} 日线。`);
  else if (
    bar?.symbol !== ticker ||
    bar.from !== day ||
    bar.adjusted === true ||
    typeof bar.close !== "number" ||
    !Number.isFinite(bar.close) ||
    bar.close <= 0
  ) {
    result.checks.push(`Massive ${symbol} ${day} 日线核对失败。`);
  } else {
    const price = bar.close.toFixed(2);
    const text = `${symbol} ${day} 未复权收盘价，Massive ${price}，本地 ${market.close}`;
    if (price === Number(market.close).toFixed(2)) result.checks.push(text + "，一致。");
    else result.conflicts.push(text + "，价格冲突。");
  }

  if (!Array.isArray(news?.results)) result.checks.push(`Massive ${symbol} ${day} 新闻查询失败。`);
  else {
    result.leads = newsLeads(news.results, ticker, day, now, key);
    if (!result.leads.length) result.checks.push(`Massive 未找到 ${symbol} ${day} 的可用新闻线索。`);
  }
  return result;
}
