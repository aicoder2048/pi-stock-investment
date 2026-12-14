import { localParts } from "../market-data";
import { createHash } from "node:crypto";
import { COMMON_NAMES, parseRss, type Headline } from "../news";
import { boundedText, type Reader } from "./disclosures";
import { addEvidence } from "./event-evidence";

export type MarketEvent = {
  key: string;
  category: string;
  title: string;
  url: string;
  published: string;
  source: string;
  evidence?: string;
};

const aliases: Record<string, string[]> = {
  NVDA: ["NVIDIA", "Jensen Huang"],
  MSFT: ["Microsoft"],
  TSLA: ["Tesla"],
  AAPL: ["Apple"],
  AMZN: ["Amazon"],
  AMD: ["Advanced Micro Devices"],
  GOOG: ["Alphabet"],
  GOOGL: ["Alphabet"],
};
const topics: [string, RegExp][] = [
  [
    "并购进展",
    /\b(?:terminat(?:es?|ed)|end(?:s|ed)?|call(?:s|ed)? off|discontinue[sd]?)\b.{0,50}\b(?:merger|acquisition|business combination)\b|\b(?:merger|acquisition) (?:talks|negotiations|discussions|agreement) (?:end|collapse|break down|terminated)\b/i,
  ],
  [
    "听证与作证",
    /\b(?:testif(?:y|ies|ied|ying)|testimony|(?:congressional|senate|house|committee|congress|regulatory) hearings?|appears? before (?:the )?(?:congress|senate|house))\b/i,
  ],
  [
    "管理层变动",
    /^(?=.*\b(?:CEO|CFO|chairman|chief executive|chief financial officer)\b).*\b(?:resign\w*|steps? down|stepped down|oust\w*|fired|reinstat\w*|depart\w*|appoint\w*|replac\w*|names|retires?|quits?)\b/i,
  ],
  ["监管调查", /\b(?:investigat(?:es?|ing|ions?)|probes?|subpoena\w*|indict\w*|antitrust lawsuit|restatement)\b/i],
  ["出口管制", /\b(?:export (?:controls?|bans?|curbs?|restrictions?|limits?)|bans? (?:chip )?exports?)\b/i],
  [
    "财报与指引",
    /\b(?:reports?|reported|posts?|posted|releases?|released|announces?|announced|beats?|misses|cuts?|lowers?|raises?|withdraws?|updates?|issues?|reaffirms?)\b.{0,48}\b(?:earnings|results|guidance|outlook|forecast)\b/i,
  ],
];
const speculative =
  /\?|\b(?:could|might|may|would|should|rumou?rs?|speculation|opinion|doubts?|needs? to|no replacing|if necessary|here[’\x27]s what|preparing to|considers?|demands?|calls? for|outages?|analysts?|preview|expected to|to report|to announce|to release|to post|to present|to testify|will report|will announce|ahead of|legal notice|investor alert|law firm|stock alert|what to expect|why|buy|sell|top stocks?|price target|explained)\b/i;

function subject(symbol: string, names: string[]) {
  const company = new RegExp("\\b(?:" + names.map((s) => s.replaceAll(".", "\\.")).join("|") + ")\\b", "i");
  const ticker = new RegExp((symbol.length === 1 ? "\\$" : "\\b") + symbol.replace(/[.-]/, "[.-]") + "\\b");
  return (clause: string) => {
    if (/\b(?:rival|competitor|supplier|partner|customer)s?\b/i.test(clause)) return false;
    return ticker.test(clause) || (names.length > 0 && company.test(clause));
  };
}

function plain(value: string) {
  return value
    .replace(/<[^>]*>|[<>\p{C}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function articleUrl(link?: string) {
  if (!link || link.length > 2048 || !URL.canParse(link)) return;
  const url = new URL(link);
  if (url.protocol !== "https:" || url.username || url.password || url.port || !/\.[a-z]{2,}$/i.test(url.hostname)) return;
  return url.href;
}

async function headlines(response: Response): Promise<Headline[]> {
  const xml = await boundedText(response);
  if (/<rss\b[^>]*>\s*<channel\s*\/>\s*<\/rss>/i.test(xml)) return [];
  if (!/<rss\b[^>]*>[\s\S]*<channel\b[^>]*>[\s\S]*<\/channel>\s*<\/rss>/i.test(xml)) throw Error();
  const items = parseRss(xml);
  if (/<item\b/.test(xml) && !items.some((item) => articleUrl(item.link))) throw Error();
  return items;
}

export async function eventFeed(
  symbol: string,
  now: number,
  reader?: Reader,
  official = reader === undefined ? { secAgent: process.env.SEC_USER_AGENT ?? "" } : undefined,
  session?: string,
): Promise<{ events: MarketEvent[]; errors: string[] }> {
  if (!/^[A-Z][A-Z0-9]*(?:[.-][A-Z])?$/.test(symbol) || symbol.length > 12 || !Number.isFinite(now))
    return { events: [], errors: ["股票代码或检查时间无效"] };
  const read = reader ?? fetch;
  const ticker = symbol.replace(".", "-");
  const names = [...(aliases[ticker] ?? []), COMMON_NAMES[ticker]].filter(Boolean);
  const matches = subject(symbol, names);
  const query = [ticker, ...names].map((s) => '"' + s + '"').join(" OR ");
  const q = `(${query}) (testimony OR testifies OR hearing OR CEO OR CFO OR investigation OR export OR earnings OR guidance) ${session ? "when:7d" : "when:3d"}`;
  const feeds = [
    ["Google News", `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`],
    ["Yahoo Finance", `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${ticker}&region=US&lang=en-US`],
  ];
  const signal = AbortSignal.timeout(8_000);
  const results = await Promise.allSettled(
    feeds.map(async ([, url]) =>
      headlines(
        await read(url, { signal, redirect: "error", headers: { "User-Agent": "Mozilla/5.0 (Macintosh) pi-news-extension" } }),
      ),
    ),
  );
  const errors: string[] = [];
  const events = new Map<string, MarketEvent>();
  const urls = new Set<string>();
  for (const [i, result] of results.entries()) {
    const feed = feeds[i][0];
    if (result.status === "rejected") {
      errors.push(feed + " 新闻源不可用或格式异常");
      continue;
    }
    for (const item of result.value) {
      const age = now - item.date.getTime();
      const title = plain(item.title);
      if (age < 0 || !Number.isFinite(age) || title.length > 260 || speculative.test(title)) continue;
      if (session ? localParts(item.date.getTime(), "America/New_York").date !== session : age > 72 * 3600000) continue;
      const clauses = title.split(/[;,]|\s(?:as|while|after|amid|versus|vs\.?)\s/i);
      const topic = topics.find(([, pattern]) => clauses.some((c) => matches(c) && pattern.test(c)));
      const url = articleUrl(item.link);
      if (!topic || !url || urls.has(url)) continue;
      const key = createHash("sha256")
        .update(
          symbol +
            ":" +
            title
              .toLowerCase()
              .replace(/[^\p{L}\p{N}]+/gu, " ")
              .trim(),
        )
        .digest("hex");
      if (events.has(key)) continue;
      urls.add(url);
      events.set(key, {
        key,
        category: topic[0],
        title,
        url,
        published: item.date.toISOString(),
        source: plain(item.source ?? "").slice(0, 80) || feed,
      });
    }
  }
  if (official) await addEvidence(symbol, now, events, errors, read, official.secAgent, matches, names[0]);
  return {
    events: [...events.values()].sort((a, b) => b.published.localeCompare(a.published)).slice(0, session ? events.size : 16),
    errors,
  };
}
