import { createHash } from "node:crypto";
import { parseRss } from "../news";
import { boundedText, dealEvidence, filings, plain, type Reader } from "./disclosures";
import type { MarketEvent } from "./event-feed";

type Subject = (text: string) => boolean;
type Get = (url: string, agent?: string) => Promise<string>;
const day = 86400000;
const hearing = /\b(?:testif\w+|testimony|hearings?|witness(?:es)?|transcribed interview)\b/i;
const newsroom = "NVIDIA 官方新闻室";
const edgar = "SEC EDGAR";

function text(html: string) {
  return plain(html)
    .replace(/[<>\p{C}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function excerpt(html: string, relevant: Subject) {
  const body = html.replace(/<(script|style|head|nav|footer|ix:hidden)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
  for (const [, paragraph] of body.matchAll(/<(?:p|li|td)\b[^>]*>([\s\S]*?)<\/(?:p|li|td)>/gi)) {
    const value = text(paragraph).slice(0, 300);
    if (value.length >= 35 && relevant(value)) return "〔" + value + "〕";
  }
}

function committeeLinks(html: string) {
  const links = new Set<string>();
  for (const [, href] of html.matchAll(/<a\b[^>]*\bhref=["']([^"']{1,1600})["']/gi)) {
    const url = URL.parse(href, "https://html.duckduckgo.com");
    const link = url?.hostname === "duckduckgo.com" ? url.searchParams.get("uddg") : href;
    if (
      link &&
      link.length <= 300 &&
      /^https:\/\/(?:[a-z0-9-]+\.){0,3}(?:house|senate)\.gov\/[a-z0-9_/-]+$/i.test(link) &&
      /\/(?:hearings?|news(?:room)?|media|press-releases?)\/|hearing|testimony|transcript/i.test(link)
    )
      links.add(link);
    if (links.size === 4) break;
  }
  return [...links];
}

// Committee pages can be agendas or statements. They are context, never independent triggers.
async function hearingContext(name: string, now: number, matches: Subject, get: Get) {
  const query = '(site:house.gov OR site:senate.gov) "' + name + '" testimony hearing';
  const results = await get("https://html.duckduckgo.com/html/?q=" + encodeURIComponent(query));
  const pages = await Promise.allSettled(
    committeeLinks(results).map(async (url) => {
      const html = await get(url);
      const date =
        html.match(/<meta\b[^>]*article:published_time["'][^>]*content=["']([^"']+)["']/i)?.[1] ??
        html.match(/<time\b[^>]*datetime=["']([^"']+)["']/i)?.[1];
      if (!date || !/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))?$/.test(date)) return;
      const at = Date.parse(date);
      if (!(at <= now && at >= now - 14 * day) || (date.length === 10 && at + day > now)) return;
      const quote = excerpt(html, (value) => matches(value) && hearing.test(value));
      if (quote)
        return { at, url, content: ["原文节选", "美国国会（议程或披露，不证明已作证）", date.slice(0, 10), url, quote].join(" · ") };
    }),
  );
  return pages.flatMap((p) => (p.status === "fulfilled" && p.value ? [p.value] : [])).sort((a, b) => b.at - a.at);
}

function releaseCategory(title: string) {
  if (
    /\b(?:CEO|CFO|chief executive|board of directors)\b/i.test(title) &&
    /\b(?:change|appoint\w*|resign\w*|step\w* down|reinstat\w*|transition|depart\w*|success\w*)\b/i.test(title)
  )
    return "管理层变动";
  if (
    /\b(?:reports?|announces?|updates?|releases?)\b.{0,50}\b(?:financial results|guidance|earnings)\b/i.test(title) &&
    !/\b(?:to report|will|conference|call|to announce|to release|date)\b/i.test(title)
  )
    return "财报与指引";
  if (/\bexport (?:controls?|restrictions?)\b/i.test(title)) return "出口管制";
  if (/\b(?:investigation|restatement)\b/i.test(title)) return "监管调查";
}

async function releases(get: Get) {
  const xml = await get("https://nvidianews.nvidia.com/releases.xml");
  if (!/<rss\b[^>]*>[\s\S]*<\/channel>\s*<\/rss>/i.test(xml)) throw Error();
  // A calendar date alone must never be treated as a midnight trigger.
  return parseRss(
    xml.replace(/<pubDate>([^<]*)<\/pubDate>/gi, (tag, value) => (/\d\d:\d\d.*(?:Z|GMT|UTC|[+-]\d\d:?\d\d)\s*$/i.test(value) ? tag : "")),
  ).flatMap(({ title, link, date }) => {
    const category = releaseCategory(title);
    if (!category || !/\bnvidia\b/i.test(title) || !link || !/^https:\/\/nvidianews\.nvidia\.com\/news\/[a-z0-9_-]{1,200}$/i.test(link))
      return [];
    return [{ category, title: text(title).slice(0, 200), url: link, source: newsroom, published: date.toISOString() }];
  });
}

export async function addEvidence(
  symbol: string,
  now: number,
  events: Map<string, MarketEvent>,
  errors: string[],
  read: Reader,
  agent: string,
  matches: Subject,
  name = symbol,
) {
  const signal = AbortSignal.timeout(6000);
  const get: Get = async (url, identity) =>
    boundedText(
      await read(url, {
        signal,
        redirect: "error",
        headers: identity ? { "User-Agent": identity } : {},
      }),
    );
  const testimony = [...events.values()].some((event) => event.category === "听证与作证");
  const [context, news, sec] = await Promise.all([
    testimony ? hearingContext(name, now, matches, get).catch(() => undefined) : undefined,
    symbol === "NVDA"
      ? releases(get).catch(() => {
          errors.push("NVIDIA 公告源不可用或格式异常");
          return [];
        })
      : [],
    filings(symbol, now, signal, read, agent).catch(() => {
      errors.push("SEC 申报索引不可用或格式异常");
      return [];
    }),
  ]);
  for (const event of events.values()) {
    const lead = "仅新闻标题 · " + (agent ? "未核对报道正文" : "SEC 未配置") + "。";
    // Do not attach a company witness's page to someone else's testimony about that company.
    const who = event.title.split(/\b(?:testif\w+|testimony)\b/i)[0];
    const chamber = event.title.match(/\b(house|senate)\b/i)?.[0].toLowerCase();
    const page =
      event.category === "听证与作证" && (matches(who) || /\btestimony\b/i.test(event.title))
        ? context?.find((row) => !chamber || new URL(row.url).hostname.endsWith(chamber + ".gov"))
        : undefined;
    event.evidence = lead + (page ? "同期背景，未确认与报道为同一事件。" + page.content : "证据缺口：未取得对应官方原文");
  }

  const filingsToCheck = sec.flatMap(({ title, url, availableAt, date }) => {
    if (!availableAt || !/^\d{4}-\d\d-\d\d$/.test(date) || !(Date.parse(date) <= now && Date.parse(date) >= now - 4 * day)) return [];
    // Exclude routine notices and unclassified filings. Item 5.02 can cover compensation as well as turnover.
    if (!/SEC (?:10-Q|10-K|20-F)\b|\b(?:1\.01|1\.02|2\.01|2\.02|4\.02|5\.02|8\.01)\b/.test(title)) return [];
    const category = /\b(?:1\.01|1\.02|2\.01|8\.01)\b/.test(title)
      ? "其他重大事项"
      : /\b5\.02\b/.test(title)
        ? "董事及高管披露"
        : /\b4\.02\b/.test(title)
          ? "财报可靠性披露"
          : "财报与指引";
    return [{ title, url, category, source: edgar, published: availableAt }];
  });
  const fresh = (e: { published: string }) => Date.parse(e.published) <= now && Date.parse(e.published) >= now - 3 * day;
  const recent = [...news.filter(fresh).slice(0, 2), ...filingsToCheck.filter(fresh).slice(0, 2)];
  const enriched = await Promise.all(
    recent.map(async (event) => {
      const { source, url, published } = event;
      const key = createHash("sha256")
        .update(symbol + ":" + url)
        .digest("hex");
      const html = await get(url, source === edgar ? agent : undefined).catch(() => "");
      if (event.category === "其他重大事项") {
        const finding = dealEvidence(html);
        if (!finding) return;
        return { ...event, category: "并购进展", key, evidence: ["原文节选", source, published, url, finding].join(" · ") };
      }
      const quote = excerpt(html, (value) =>
        source === edgar
          ? /\b(?:item [245]\.02|financial results|earnings|resign\w*|appointed|restatement|net income)\b/i.test(value)
          : matches(value) && /\b(?:results|revenue|earnings|guidance|CEO|CFO|investigation|export|board)\b/i.test(value),
      );
      const evidence = [quote ? "原文节选" : "官方索引", source, published, url, quote ?? "证据缺口：未取得正文"].join(" · ");
      return { ...event, key, evidence };
    }),
  );
  for (const event of enriched) {
    if (!event) continue;
    for (const [key, item] of events) if (item.url === event.url) events.delete(key);
    events.set(event.key, event);
  }
}
