/**
 * news.ts — pi extension: news & catalyst tools (prefix `nw_`), for stocks, ETFs and crypto.
 *
 *   nw_moves      the biggest daily moves of the last N days (in ATR multiples, with volume),
 *                 each with the headlines published that day or the day before (Google News)
 *   nw_headlines  latest headlines with one-paragraph summaries (Yahoo Finance RSS)
 *   nw_calendar   next earnings date, ex-dividend date, and how the stock moved after the
 *                 last 4 earnings reports, compared with ATR (stocks only); for stocks listed
 *                 less than 2 years ago also the IPO date, the standard 180-day lock-up
 *                 (estimated), float vs shares outstanding, and dated lock-up headlines
 *
 * Headlines and summaries only, no article bodies. No API keys.
 * Prices: daily bars from the market database (data/). Earnings dates: Yahoo quoteSummary (via fa.ts).
 *
 * Load with: pi -e ./extensions/news.ts
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import { quoteSummary } from "./fa";
import { getDaily } from "./market-data";
import { toYahoo } from "./ticker";

const UA = { "User-Agent": "Mozilla/5.0 (Macintosh) pi-news-extension" };

// ============================================================================
// Pure helpers (exported for tests)
// ============================================================================

export interface Bar {
  t: number; // unix seconds (session open)
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface Headline {
  date: Date;
  title: string;
  source?: string;
  summary?: string;
  link?: string;
}

/** Symbol → Yahoo symbol; crypto pairs (BTCUSDT, BTC-USD) are recognised. */
export function resolveSymbol(raw: string): { sym: string; crypto: boolean } {
  const sym = toYahoo(raw ?? "");
  if (!sym) throw new Error(`代码无效：${raw}。股票如 NVDA、BRK-B；加密货币如 BTCUSDT 或 BTC-USD`);
  return { sym, crypto: /-USD$/.test(sym) };
}

const COINS: Record<string, string> = {
  BTC: "Bitcoin", ETH: "Ethereum", SOL: "Solana", XRP: "XRP", BNB: "BNB", DOGE: "Dogecoin",
  ADA: "Cardano", AVAX: "Avalanche crypto", LINK: "Chainlink", DOT: "Polkadot", LTC: "Litecoin", TRX: "Tron crypto",
};

/** The names the media use when the legal name is not it (Yahoo gives the legal name). */
export const COMMON_NAMES: Record<string, string> = {
  SPCX: "SpaceX",
  GOOGL: "Google",
  GOOG: "Google",
  META: "Meta",
  "BRK-A": "Berkshire Hathaway",
  "BRK-B": "Berkshire Hathaway",
};

/** Legal name → the name headlines use: "Anthropic, PBC Class A Common Stock" → "Anthropic". */
export function companyName(longName?: string): string {
  return (longName ?? "")
    .split(",")[0]
    .replace(/\s+(Class [A-Z]\b|Common Stock|Ordinary Shares|American Depositary|ADR\b|PBC\b).*$/i, "")
    .replace(/\s+(Inc\.?|Corporation|Corp\.?|Incorporated|Ltd\.?|Limited|plc|PLC|Holdings?|Co\.?|N\.V\.|S\.A\.|AG|SE)\b.*$/i, "")
    .trim();
}

/** Google News name query for a company: `"Space Exploration Technologies" OR "SpaceX"` in parentheses. */
export function nameQuery(sym: string, longName?: string): string {
  const names = [...new Set([companyName(longName), COMMON_NAMES[sym]].filter(Boolean))];
  if (!names.length) return sym;
  return names.length === 1 ? `"${names[0]}"` : `(${names.map((n) => `"${n}"`).join(" OR ")})`;
}

/** What to search Google News for: the company / coin name, not the ticker. */
export function searchName(sym: string, crypto: boolean, longName?: string): string {
  if (crypto) {
    const base = sym.replace(/-USD$/, "");
    return COINS[base] ?? `${base} crypto`;
  }
  return `${nameQuery(sym, longName)} stock`;
}

/** Listed less than this many days ago: show the IPO and lock-up block. */
export const NEW_LISTING_DAYS = 730;

/** IPO date → the standard 180-day lock-up end and days from `today` (negative: already passed). */
export function lockup(ipo: string, today: string): { standard: string; daysTo: number; listedDays: number } {
  const d = (x: string) => Date.parse(x + "T00:00:00Z") / 86_400_000;
  const standard = new Date((d(ipo) + 180) * 86_400_000).toISOString().slice(0, 10);
  return { standard, daysTo: d(standard) - d(today), listedDays: d(today) - d(ipo) };
}

function decode(s: string): string {
  return s
    .replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;(?=[a-z#])/g, "&")
    .replace(/<[^>]+>/g, "") // descriptions often carry escaped HTML
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

/** RSS 2.0 items (Yahoo Finance, Google News). Items without a valid date are dropped. */
export function parseRss(xml: string): Headline[] {
  const out: Headline[] = [];
  for (const [, item] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const tag = (t: string) => item.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`))?.[1];
    const date = new Date(tag("pubDate") ?? "");
    const title = decode(tag("title") ?? "");
    if (!title || Number.isNaN(date.getTime())) continue;
    let source = tag("source") ? decode(tag("source")!) : undefined;
    let t = title;
    // Google News titles end with " - Publisher"
    if (source && t.endsWith(` - ${source}`)) t = t.slice(0, -(source.length + 3));
    const summary = tag("description") ? decode(tag("description")!) : undefined;
    out.push({ date, title: t, source, summary: summary && summary !== t && !summary.startsWith(t) ? summary : undefined, link: tag("link") ? decode(tag("link")!) : undefined });
  }
  return out;
}

/** Wilder ATR; atr[i] uses bars 0..i (NaN until n bars). */
export function atr(bars: Bar[], n = 14): number[] {
  const out = new Array<number>(bars.length).fill(NaN);
  let prev = NaN;
  let sum = 0;
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i];
    const pc = bars[i - 1].c;
    const tr = Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc));
    if (i <= n) {
      sum += tr;
      if (i === n) prev = out[i] = sum / n;
    } else out[i] = prev = (prev * (n - 1) + tr) / n;
  }
  return out;
}

export const dayOf = (sec: number, tz = "America/New_York") =>
  new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(sec * 1000));

export interface Move {
  date: string;
  close: number;
  ret: number; // close / previous close − 1
  gap: number; // open / previous close − 1
  atrMult: number; // |close − previous close| / ATR(14) of the previous day
  volMult: number; // volume / average of the previous 20 days
}

/** The `top` biggest close-to-close moves of the last `days` bars, measured in ATR multiples. */
export function bigMoves(bars: Bar[], days: number, top: number, tz?: string): Move[] {
  const a = atr(bars);
  const moves: Move[] = [];
  for (let i = Math.max(1, bars.length - days); i < bars.length; i++) {
    const pc = bars[i - 1].c;
    if (!(Number.isFinite(a[i - 1]) && pc > 0)) continue;
    const vols = bars.slice(Math.max(0, i - 20), i).map((b) => b.v).filter((v) => v > 0);
    const avgVol = vols.length ? vols.reduce((x, y) => x + y, 0) / vols.length : NaN;
    moves.push({
      date: dayOf(bars[i].t, tz),
      close: bars[i].c,
      ret: bars[i].c / pc - 1,
      gap: bars[i].o / pc - 1,
      atrMult: Math.abs(bars[i].c - pc) / a[i - 1],
      volMult: avgVol > 0 && bars[i].v > 0 ? bars[i].v / avgVol : NaN,
    });
  }
  return moves.sort((x, y) => y.atrMult - x.atrMult).slice(0, top);
}

export interface Reaction extends Move {
  reported: string; // report date (ET) and session
}

/**
 * Price reaction to each earnings report. Before 09:30 ET → that day's session reacts;
 * otherwise (after the close, or time unknown) → the next session.
 */
export function earningsReactions(bars: Bar[], reportedAt: number[]): Reaction[] {
  const a = atr(bars);
  const out: Reaction[] = [];
  for (const ts of reportedAt) {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "numeric", hourCycle: "h23" }).formatToParts(new Date(ts * 1000));
    const hm = Number(parts.find((p) => p.type === "hour")?.value) * 60 + Number(parts.find((p) => p.type === "minute")?.value);
    const day = dayOf(ts);
    const premarket = hm < 9 * 60 + 30;
    const i = bars.findIndex((b) => (premarket ? dayOf(b.t) >= day : dayOf(b.t) > day));
    if (i < 1 || !Number.isFinite(a[i - 1])) continue;
    const pc = bars[i - 1].c;
    out.push({
      reported: `${day} ${premarket ? "盘前" : "盘后"}`,
      date: dayOf(bars[i].t),
      close: bars[i].c,
      ret: bars[i].c / pc - 1,
      gap: bars[i].o / pc - 1,
      atrMult: Math.abs(bars[i].c - pc) / a[i - 1],
      volMult: NaN,
    });
  }
  return out;
}

/** Headlines dated the move day or the day before (UTC dates; Google News dates are day-precision). */
export function headlinesFor(day: string, items: Headline[], max = 6): Headline[] {
  const prev = new Date(Date.parse(day + "T00:00:00Z") - 86_400_000).toISOString().slice(0, 10);
  const seen = new Set<string>();
  return items
    .filter((h) => {
      const d = h.date.toISOString().slice(0, 10);
      const key = h.title.toLowerCase().slice(0, 60);
      if ((d !== day && d !== prev) || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, max);
}

const pct = (x: number, d = 1) => (Number.isFinite(x) ? `${x >= 0 ? "+" : ""}${(x * 100).toFixed(d)}%` : "n/a");
const mult = (x: number) => (Number.isFinite(x) ? `${x.toFixed(1)} 倍` : "n/a");
const price = (x: number) => (x >= 1000 ? x.toLocaleString("en-US", { maximumFractionDigits: 0 }) : x.toFixed(2));
const stamp = (d: Date) => d.toISOString().slice(0, 16).replace("T", " ");
const shift = (day: string, n: number) => new Date(Date.parse(day + "T00:00:00Z") + n * 86_400_000).toISOString().slice(0, 10);

function table(headers: string[], rows: string[][]): string {
  return [`| ${headers.join(" | ")} |`, `|${"---|".repeat(headers.length)}`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
}

// ============================================================================
// Data
// ============================================================================

async function getText(url: string, signal?: AbortSignal): Promise<string> {
  const res = await fetch(url, { headers: UA, signal });
  if (!res.ok) throw new Error(`请求失败 HTTP ${res.status}: ${url.split("?")[0]}`);
  return res.text();
}

/** Daily bars from the market database (data/), which fetches what is missing first. */
export async function dailyBars(sym: string, signal?: AbortSignal): Promise<{ bars: Bar[]; name?: string; tz?: string }> {
  const d = await getDaily(sym, { signal });
  // noon UTC: the same calendar date in every exchange time zone used by dayOf()
  const bars = d.rows.map((r) => ({ t: Date.parse(r.date + "T12:00:00Z") / 1000, o: r.o, h: r.h, l: r.l, c: r.c, v: r.v }));
  return { bars, name: d.meta.name, tz: d.meta.tz };
}

async function googleNews(query: string, from: string, to: string, signal?: AbortSignal): Promise<Headline[]> {
  const q = `${query} after:${from} before:${to}`;
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`;
  return parseRss(await getText(url, signal));
}

/**
 * For a stock listed less than 2 years ago: IPO date, the standard 180-day lock-up (an
 * estimate: many IPOs unlock in stages or early), float, and dated lock-up headlines,
 * which are where the real schedule shows up.
 */
async function newListing(sym: string, bars: Bar[], stats: any, name: string | undefined, signal?: AbortSignal): Promise<string> {
  if (!bars.length) return "";
  const ipo = dayOf(bars[0].t);
  const today = new Date().toISOString().slice(0, 10);
  const { standard, daysTo, listedDays } = lockup(ipo, today);
  if (listedDays > NEW_LISTING_DAYS) return "";
  const float = stats?.floatShares?.raw;
  const out = stats?.sharesOutstanding?.raw;
  const insiders = stats?.heldPercentInsiders?.raw;
  const bn = (x: number) => (x >= 1e8 ? `${(x / 1e8).toFixed(1)} 亿` : `${(x / 1e4).toFixed(0)} 万`);
  let news: string;
  try {
    const items = (await googleNews(`${nameQuery(sym, name)} (lockup OR "lock-up")`, shift(ipo, -30), shift(today, 1), signal))
      .sort((a, b) => b.date.getTime() - a.date.getTime())
      .slice(0, 8);
    news = items.length
      ? items.map((h) => `  - ${h.date.toISOString().slice(0, 10)} · ${h.source ?? "?"} · ${h.title}`).join("\n")
      : "  - （没有找到解禁相关的新闻标题：实际安排未核实）";
  } catch (e) {
    news = `  - （解禁新闻获取失败：${(e as Error).message}）`;
  }
  return (
    `\n\n**新股与解禁**（上市不到 2 年）\n` +
    `- 上市日：${ipo}（本地市场数据库里最早的日线），已上市 ${listedDays} 天\n` +
    `- 标准 180 天解禁：约 ${standard}（${daysTo >= 0 ? `${daysTo} 天后` : `${-daysTo} 天前`}）。**这是推算**：很多新股分批解禁或提前解禁，实际安排以招股书和下面的新闻为准\n` +
    `- 流通股：${Number.isFinite(float) ? bn(float) : "n/a"}股，总股本 ${Number.isFinite(out) ? bn(out) : "n/a"}股` +
    (Number.isFinite(float) && Number.isFinite(out) && out > 0 ? `（流通比例 ${((float / out) * 100).toFixed(0)}%）` : "") +
    (Number.isFinite(insiders) ? ` · 内部人持股 ${(insiders * 100).toFixed(1)}%` : "") +
    `（Yahoo）\n` +
    `- 解禁相关新闻（Google News，按日期从新到旧，只有标题）：\n${news}\n` +
    `判断方法：新闻标题里写明的解禁日期比推算可靠，引用时写"据报道"并注明日期和来源；几家媒体说法不一致时，都列出来。`
  );
}

// ============================================================================
// Tools
// ============================================================================

const SYMBOL = Type.String({ description: "代码：股票 / ETF 用 Yahoo 格式（NVDA、BRK-B、0700.HK），加密货币用 BTCUSDT 或 BTC-USD" });

interface ToolSpec {
  name: string;
  label: string;
  description: string;
  params: Record<string, TSchema>;
  run(p: Record<string, any>, signal?: AbortSignal): Promise<string>;
}

const tools: ToolSpec[] = [];

tools.push({
  name: "nw_moves",
  label: "NW: 近期异动与当日新闻",
  description:
    "找出最近 N 个交易日里涨跌最大的几天（按 ATR 倍数排序，附跳空和成交量倍数），并列出每一天和前一天发布的新闻标题（Google News），用来判断异动的原因。只有标题，没有正文。",
  params: {
    symbol: SYMBOL,
    days: Type.Optional(Type.Number({ description: "回看多少个交易日，默认 60，最多 250", minimum: 5, maximum: 250 })),
    top: Type.Optional(Type.Number({ description: "列出几天，默认 5，最多 8", minimum: 1, maximum: 8 })),
  },
  async run(p, signal) {
    const { sym, crypto } = resolveSymbol(p.symbol);
    const days = Math.min(250, p.days ?? 60);
    const { bars, name, tz } = await dailyBars(sym, signal);
    if (bars.length < 30) throw new Error(`${sym} 的日线太少（${bars.length} 根），无法计算异动`);
    const moves = bigMoves(bars, days, Math.min(8, p.top ?? 5), crypto ? "UTC" : tz);
    const query = searchName(sym, crypto, name);
    const last = bars[bars.length - 1];
    const parts: string[] = [];
    for (const m of moves) {
      let lines: string;
      try {
        const found = headlinesFor(m.date, await googleNews(query, shift(m.date, -2), shift(m.date, 1), signal));
        lines = found.length ? found.map((h) => `  - ${h.date.toISOString().slice(0, 10)} · ${h.source ?? "?"} · ${h.title}`).join("\n") : "  - （这两天没有找到相关新闻标题）";
      } catch (e) {
        lines = `  - （新闻获取失败：${(e as Error).message}）`;
      }
      parts.push(`**${m.date}**：收盘 ${price(m.close)}，涨跌 ${pct(m.ret)}（${mult(m.atrMult)} ATR），开盘跳空 ${pct(m.gap)}，成交量是 20 日均量的 ${mult(m.volMult)}\n${lines}`);
    }
    return (
      `## 近期异动：${sym}${name ? `（${name}）` : ""}\n` +
      `行情 Yahoo Finance 日线（最新已收盘 ${dayOf(last.t, crypto ? "UTC" : tz)}，收盘 ${price(last.c)}）· 新闻 Google News（搜索词 ${query}，日期精确到天）· 获取于 ${stamp(new Date())} UTC\n` +
      `回看 ${days} 个交易日，按"涨跌幅 ÷ 前一日 ATR(14)"排序，列出最大的 ${moves.length} 天${crypto ? "（加密货币按 UTC 日）" : ""}：\n\n` +
      parts.join("\n\n") +
      `\n\n注意：只有标题。同一天的标题不一定是原因，可能只是报道了下跌本身；要找到"事件"类标题（财报、调查、监管、管理层变动、并购、宏观数据）才能归因。`
    );
  },
});

tools.push({
  name: "nw_headlines",
  label: "NW: 最新新闻（标题 + 摘要）",
  description: "最新的新闻标题和一句话摘要（Yahoo Finance RSS，通常只覆盖最近一两天），带发布时间和链接。用来了解刚刚发生的事。",
  params: {
    symbol: SYMBOL,
    count: Type.Optional(Type.Number({ description: "条数，默认 12，最多 25", minimum: 1, maximum: 25 })),
  },
  async run(p, signal) {
    const { sym } = resolveSymbol(p.symbol);
    const items = parseRss(await getText(`https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(sym)}&region=US&lang=en-US`, signal))
      .sort((a, b) => b.date.getTime() - a.date.getTime())
      .slice(0, Math.min(25, p.count ?? 12));
    const span = items.length ? `${stamp(items[items.length - 1].date)} 至 ${stamp(items[0].date)} UTC` : "";
    return (
      `## 最新新闻：${sym}\n来源 Yahoo Finance RSS · 获取于 ${stamp(new Date())} UTC${span ? ` · 覆盖 ${span}` : ""}\n\n` +
      (items.length
        ? items.map((h) => `- ${stamp(h.date)} · ${h.title}${h.summary ? `\n  摘要：${h.summary.slice(0, 300)}` : ""}`).join("\n")
        : "Yahoo 这次返回 0 条。这不代表没有新闻，报告里要写明新闻数据缺失。") +
      `\n\n注意：只有标题和摘要。摘要是媒体的写法，事实细节要标"据报道"。更早的新闻用 nw_moves 按异动日期查。`
    );
  },
});

tools.push({
  name: "nw_calendar",
  label: "NW: 事件日历与财报反应",
  description:
    "下次财报日（注明是否为预估）、除息日和距今天数；过去 4 次财报后第一个交易日的跳空和涨跌，换算成 ATR 倍数，并和当前 ATR 比较，用来估计财报跳空可能越过多远的止损。只覆盖股票 / ETF。",
  params: { symbol: SYMBOL },
  async run(p, signal) {
    const { sym, crypto } = resolveSymbol(p.symbol);
    if (crypto) return `## 事件日历：${sym}\n加密货币没有财报和除息日；Yahoo 也没有加密货币的事件日历（如代币解锁、升级）。宏观事件（FOMC、CPI）不在本工具范围内。请在报告里写明"事件日历：无数据"，不要推测。`;
    // ETFs and indices have no earnings: Yahoo answers 404, which is not an error here
    const [r, { bars, name }] = await Promise.all([quoteSummary(sym, ["calendarEvents", "earnings", "defaultKeyStatistics"], signal).catch(() => ({}) as any), dailyBars(sym, signal)]);
    const ce = r.calendarEvents ?? {};
    const now = Date.now() / 1000;
    const daysTo = (sec: number) => Math.round((sec - now) / 86400);
    const earn: number[] = (ce.earnings?.earningsDate ?? []).map((d: any) => d.raw).filter(Number.isFinite);
    const estimate = ce.earnings?.isEarningsDateEstimate === true;
    const exDiv = ce.exDividendDate?.raw;
    const a = atr(bars);
    const last = bars[bars.length - 1];
    const atrNow = a[a.length - 1];
    const reported: number[] = (r.earnings?.earningsChart?.quarterly ?? []).map((q: any) => q.reportedDate?.raw).filter(Number.isFinite);
    const reactions = earningsReactions(bars, reported);
    const rows = reactions.map((x) => [x.reported, x.date, pct(x.gap), pct(x.ret), mult(x.atrMult)]);
    const mults = reactions.map((x) => x.atrMult).sort((x, y) => x - y);
    const median = mults.length ? (mults.length % 2 ? mults[(mults.length - 1) / 2] : (mults[mults.length / 2 - 1] + mults[mults.length / 2]) / 2) : NaN;
    const upcoming = earn.filter((t) => t > now - 86400);
    const listing = await newListing(sym, bars, r.defaultKeyStatistics, name, signal);
    return (
      `## 事件日历：${sym}${name ? `（${name}）` : ""}\n来源 Yahoo Finance · 获取于 ${stamp(new Date())} UTC\n\n` +
      (!r.calendarEvents && !r.earnings ? `- 财报：没有（ETF / 指数，或 Yahoo 没有这个代码的财报数据）\n` : "") +
      `- 下次财报日：${upcoming.length ? upcoming.map((t) => `${dayOf(t)}（${daysTo(t)} 天后）`).join(" ~ ") + (estimate ? "，**预估日期，公司尚未确认**" : "，公司已确认") : "未公布"}\n` +
      `- 除息日：${Number.isFinite(exDiv) ? `${dayOf(exDiv)}（${daysTo(exDiv) >= 0 ? `${daysTo(exDiv)} 天后` : `${-daysTo(exDiv)} 天前`}）` : "无 / 未公布"}\n` +
      `- 当前 ATR(14)：${price(atrNow)}（${pct(atrNow / last.c)}，截至 ${dayOf(last.t)} 收盘 ${price(last.c)}）\n\n` +
      `**过去财报后的第一个交易日**\n${rows.length ? table(["发布", "反应日", "开盘跳空", "收盘涨跌", "涨跌 ÷ ATR"], rows) : "（无数据）"}\n` +
      (rows.length ? `\n中位数 ${mult(median)} ATR：按当前 ATR 约 ${price(median * atrNow)}（${pct((median * atrNow) / last.c)}）。止损离现价比这近的话，财报跳空可能直接越过止损，止损单按开盘价成交。` : "") +
      listing +
      `\n\n宏观事件（FOMC、CPI）不在本工具范围内。`
    );
  },
});

tools.push({
  name: "nw_disclosures",
  label: "NW: 公司与监管原文核查",
  description: "查询近45天披露，按 SEC 受理时间读取重大 8-K，核对并购谈判与协议。未执行或失败不等于没有公告。",
  params: { symbol: SYMBOL },
  async run(p, signal) {
    const { sym, crypto } = resolveSymbol(p.symbol);
    if (crypto) return "仅适用于上市公司。";
    const {checkDisclosures}=await import("./atw/disclosures");
    const timeout=AbortSignal.timeout(12000);
    const report=await checkDisclosures(sym, Date.now(), signal ? AbortSignal.any([signal,timeout]) : timeout, undefined,undefined,process.cwd());
    return [...report.checks,...report.items.map(d=>[d.date,d.title,d.detail,d.url].join(" · "))].join("\n");
  },
});

export default function newsExtension(pi: ExtensionAPI) {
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
              "nw_* tools return dated headlines (titles, plus summaries from nw_headlines) and event dates. Quote dates and sources; never invent news or attribute a move without a dated headline.",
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
