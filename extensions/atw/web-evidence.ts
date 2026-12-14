import type { SourceRecord } from "./sources";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { deepseek, type WebClient } from "./deepseek";
import { dealEvidence, plain, type Disclosure } from "./disclosures";
import type { HostSource } from "./schemas";
import { localParts } from "../market-data";

type Request = {
  symbol: string;
  now: number;
  earnings: boolean;
  quarter?: string;
  website?: string;
  event?: "merger" | "filing";
};
type Result = { sources?: SourceRecord[]; release?: HostSource; items: Disclosure[]; checks: string[] };
const issuers: Record<string, { host: string; cik: number }> = {
  META: { host: "investor.atmeta.com", cik: 1326801 },
  NVDA: { host: "nvidianews.nvidia.com", cik: 1045810 },
  AAPL: { host: "apple.com", cik: 320193 },
  MSFT: { host: "microsoft.com", cik: 789019 },
  TSLA: { host: "ir.tesla.com", cik: 1318605 },
  AMZN: { host: "ir.aboutamazon.com", cik: 1018724 },
  GOOGL: { host: "abc.xyz", cik: 1652044 },
  GOOG: { host: "abc.xyz", cik: 1652044 },
};
const day = 86400000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const monthDay = (isoDate: string) => new Date(isoDate).toLocaleDateString("en-US", { dateStyle: "long", timeZone: "UTC" });

async function scrape(url: string, signal: AbortSignal) {
  const { HOME, PATH } = process.env;
  const { stdout } = await promisify(execFile)("firecrawl", ["scrape", url, "--format", "markdown", "--only-main-content"], {
    env: { HOME, PATH },
    signal,
    timeout: 12000,
    maxBuffer: 2000000,
    encoding: "utf8",
  });
  return stdout;
}

function reportPeriod(content: string) {
  const period = plain(content.slice(0, 5000)).match(/(?:quarter|three months) (?:ended|ending) ([A-Za-z]+ \d{1,2}, 20\d\d)/i)?.[1];
  if (!period) return;
  const ms = Date.parse(period + " UTC");
  if (Number.isFinite(ms) && monthDay(iso(ms)) === period) return iso(ms);
}

function releaseDate(content: string, quarter: string, now: number) {
  const head = plain(content.slice(0, 5000));
  const date = head.match(
    /\b(?:January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, 20\d\d\b/,
  )?.[0];
  if (!date || !Number.isFinite(Date.parse(date + " UTC"))) return;
  const published = iso(Date.parse(date + " UTC"));
  if (monthDay(published) !== date || published <= quarter || published > iso(now)) return;
  if (reportPeriod(content) !== quarter) return;
  return published;
}

function excerpts(body: string, quarter: string) {
  const lines = body
    .split(/\n/)
    .map((line) => plain(line.replace(/[*_]/g, "")).trim())
    .filter(Boolean);
  const heading = lines.reduce((last, line, i) => (/reconciliation of gaap to non-gaap/i.test(line) ? i : last), -1);
  const section = heading < 0 ? lines : lines.slice(heading);
  const cells = section
    .filter((s) => s.startsWith("|"))
    .map((s) =>
      s
        .split("|")
        .slice(1)
        .map((v) => v.trim()),
    );
  const date = monthDay(quarter);
  const year = quarter.slice(0, 4);
  const period = cells.reduce((last, row, i) => (/months ended|year ended/i.test(row[1] ?? "") ? i : last), -1);
  const label = cells[period]?.[1];
  const target =
    label === "Three Months Ended " + date || (label === "Three Months Ended " + date.slice(0, -5) && cells[period + 1]?.[1] === year);
  const units = cells
    .slice(0, period)
    .reverse()
    .find((row) => /in millions|in thousands/i.test(row[0]))?.[0];
  const metrics = [
    /^net cash provided by operating activities$/i,
    /^purchases of property and equipment$/i,
    ...(/principal payments on finance leases/i.test(body) ? [/^principal payments on finance leases$/i] : []),
    /^free cash flow$/i,
  ];
  const rows = metrics.map((metric) => {
    const values = cells.slice(period + 1).filter((row) => metric.test(row[0]));
    const [name, amount] = values[0] ?? [];
    if (values.length !== 1 || !amount || !/^\$?\s*(?:-?\d+(?:,\d{3})*(?:\.\d+)?|\(\d+(?:,\d{3})*(?:\.\d+)?\))$/.test(amount)) return;
    return "| " + name + " | " + amount + " |";
  });
  const table = ["Three Months Ended " + date + " " + units, ...rows].join("\n");
  const complete = !!target && !!units && rows.every(Boolean) && table.length <= 615;
  const summary = [
    /resolve litigation|litigation settlement/i,
    /\bcharge\b.*(?:billion|million)|billion charge/i,
    /income from operations.*excluding|income from operations.*would have/i,
    /ad impressions.*%/i,
    /average price per ad.*%/i,
    /free cash flow.*\d/i,
    /capital expenditures.*\d/i,
    /revenue.*\d/i,
  ];
  const facts = summary.map((re) => {
    const line = lines.find((line) => re.test(line) && !line.startsWith("|"));
    return line
      ?.split(/(?<=[.!?])\s+/)
      .find((s) => re.test(s))
      ?.slice(0, 230);
  });
  return { facts: facts.filter(Boolean), rows: complete ? table : "", complete };
}

async function earnings(
  req: Request,
  client: WebClient,
  signal: AbortSignal,
  sources: SourceRecord[],
  fallback?: typeof scrape,
): Promise<HostSource | undefined> {
  const { symbol, quarter: expected, now } = req;
  const website = URL.parse(req.website ?? "");
  const host = issuers[symbol]?.host ?? website?.hostname.replace(/^www\./, "");
  if (!host || !/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(host) || host.length > 56) throw Error("未取得可信的公司域名。");
  if (expected && (!/^\d{4}-\d\d-\d\d$/.test(expected) || !(now - Date.parse(expected) <= 180 * day && expected <= iso(now))))
    throw Error("缺少近期报告期，无法匹配原文。");
  const period = expected ? monthDay(expected).replace(/ \d+,/, "") : "after:" + iso(now - 120 * day);
  const hits = await client.search("site:" + host + " " + symbol + " reports quarterly financial results " + period, signal);
  const seen = new Set<string>();
  for (const hit of hits) {
    const link = new URL(hit.url);
    if (link.hostname !== host && !link.hostname.endsWith("." + host)) continue;
    if (link.protocol !== "https:" || link.port || link.username || link.password || link.href.length > 2048) continue;
    if (
      !/results|earnings/i.test(hit.title + " " + link.pathname) ||
      /to announce|will announce|dividend/i.test(hit.title) ||
      /\.pdf$/i.test(link.pathname)
    )
      continue;
    const url = link.origin + link.pathname;
    if (seen.has(url) || seen.size >= 2) continue;
    seen.add(url);
    const { content, title } = await client.fetch(url, signal);
    const quarter = expected ?? reportPeriod(content);
    if (!quarter || now - Date.parse(quarter) > 180 * day) continue;
    const published = releaseDate(content, quarter, now);
    if (!published) continue;
    const base = excerpts(content, quarter);
    let table = base;
    let provider = "DeepSeek";
    if (!table.complete && fallback && !signal.aborted) {
      const row: SourceRecord = {
        scope: "补读表格",
        provider: "Firecrawl",
        status: "empty",
        detail: "同页仍未找到匹配报告期的完整现金流表。",
      };
      sources.push(row);
      try {
        const second = await fallback(url, signal);
        if (releaseDate(second, quarter, now) === published) {
          const extra = excerpts(second, quarter);
          if (extra.complete) {
            table = extra;
            row.status = "fallback";
            row.detail = "补齐同一份公告中的本季现金流表，不增加独立来源。";
            provider += " + Firecrawl 同一页面补表";
          }
        }
      } catch {
        row.status = "unavailable";
        row.detail = "补读失败，保留已读原文。";
        provider += "，Firecrawl 补表失败";
      }
    }
    if (!base.facts.length && !table.complete) continue;
    const parts = [table.rows].filter(Boolean);
    for (const fact of base.facts) {
      if (fact && !parts.includes(fact) && parts.join(" · ").length + fact.length < 990) parts.push(fact);
    }
    const impact =
      provider +
      (expected ? "。" : "。报告期来自公告，尚未确认是最新一期。") +
      (table.complete ? "已取现金流表本季列，请核对单位和租赁本金。" : "现金流对账表仍有缺项，不可据摘要推断租赁本金。") +
      "不证明价格异动原因。";
    return {
      topic: "earnings",
      published,
      url,
      title: [
        symbol,
        quarter,
        plain(title || hit.title)
          .split(" - ")[0]
          .slice(0, 140),
      ].join(" · "),
      detail: parts.join(" · "),
      impact,
    };
  }
}

async function filing(req: Request, client: WebClient, signal: AbortSignal): Promise<Disclosure | undefined> {
  const { symbol, now } = req;
  const cutoff = iso(now - 45 * day);
  const hits = await client.search(
    "site:sec.gov/Archives/edgar " + symbol + " 8-K " + (req.event === "merger" ? "merger agreement " : "") + "after:" + cutoff,
    signal,
  );
  const visited = new Set<string>();
  for (const hit of hits) {
    const link = new URL(hit.url);
    if (link.origin !== "https://www.sec.gov" || link.username || link.password) continue;
    const parts = link.pathname.match(/^\/Archives\/edgar\/data\/(\d{1,10})\/(\d{10})(\d{2})(\d{6})\/([\w.-]+)-\d{8}\.htm$/i);
    if (!parts || parts[5].toUpperCase() !== symbol) continue;
    const expected = issuers[symbol]?.cik;
    if (expected && expected !== Number(parts[1])) continue;
    const url = link.origin + link.pathname;
    if (visited.has(url) || visited.size >= 2) continue;
    visited.add(url);
    const accession = parts.slice(2, 5).join("-");
    const indexUrl = new URL(accession + "-index.htm", url).href;
    const index = plain((await client.fetch(indexUrl, signal)).content);
    if (!/Form 8-K\b/i.test(index)) continue;
    const accepted = index.match(/Accepted\s+(\d{4}-\d\d-\d\d) ([01]\d|2[0-3]):([0-5]\d):([0-5]\d)/);
    const date = accepted?.[1];
    if (
      !accepted ||
      !date ||
      date < cutoff ||
      date > iso(now) ||
      !index.includes(accession) ||
      Number(index.match(/CIK:\s*(\d+)/)?.[1]) !== Number(parts[1])
    )
      continue;
    const eastern = accepted[0].slice(-19);
    const at = [4, 5]
      .map((h) => Date.parse(eastern.replace(" ", "T") + "-0" + h + ":00"))
      .find((ms) => {
        if (!Number.isFinite(ms)) return false;
        const p = localParts(ms, "America/New_York");
        return p.date === date && p.minutes === Number(accepted[2]) * 60 + Number(accepted[3]);
      });
    if (at === undefined || at > now) continue;
    const body = plain((await client.fetch(url, signal)).content);
    const item = body.match(/\bItem\s+\d\.\d\d\b.{1,680}/i)?.[0];
    if (!item || !/(?:Form )?8-K\b/i.test(body)) continue;
    const cover = body.split(/\bItem\s+\d\.\d\d\b/i, 1)[0];
    const ticker =
      cover.match(/Trading Symbols?(?:\(s\))?\s*[:|]\s*([A-Z][A-Z0-9.-]{0,14})\s*(?:\||$)/i)?.[1] ??
      cover.match(/(?:common stock|ordinary shares)[^|]{0,140}\|\s*([A-Z][A-Z0-9.-]{0,14})\s*\|/i)?.[1];
    if (ticker ? ticker.toUpperCase() !== symbol : !expected) continue;
    const conclusion = dealEvidence(body);
    if (req.event === "merger" && !/merger|business combination|acquisition/i.test(body)) continue;
    return {
      date,
      url,
      availableAt: new Date(at).toISOString(),
      title: "SEC 8-K · " + symbol,
      detail: "DeepSeek 读取 SEC 正文及索引。受理 " + eastern + " ET，不代表首发。" + (conclusion ?? item) + " " + indexUrl,
    };
  }
}

export async function webEvidence(req: Request, signal: AbortSignal, client = deepseek(), fallback?: typeof scrape): Promise<Result> {
  const sources: SourceRecord[] = [];
  const result: Result = { items: [], checks: [], sources };
  if (!/^[A-Z][A-Z0-9.-]{0,15}$/.test(req.symbol)) return result;
  if (req.earnings) {
    try {
      const source = await earnings(req, client, signal, sources, fallback);
      if (source) result.release = source;
      result.checks.push(source ? "公司财报 · " + source.impact : "DeepSeek 未找到与报告期匹配的公司财报正文。");
      sources.push({
        scope: "公司财报",
        provider: "DeepSeek",
        status: source ? (req.quarter ? "used" : "fallback") : "empty",
        detail: source ? source.title + (req.quarter ? "" : "，尚未确认是最新一期。") : result.checks.at(-1)!,
      });
    } catch (e) {
      sources.push({ scope: "公司财报", provider: "DeepSeek", status: "unavailable", detail: (e as Error).message });
      result.checks.push("公司财报检索未完成 · " + (e as Error).message);
    }
  }
  if (req.event && signal.aborted) result.checks.push("8-K 网页检索未执行，已超时或取消。");
  if (req.event && !signal.aborted) {
    try {
      const doc = await filing(req, client, signal);
      if (doc) result.items.push(doc);
      result.checks.push(doc ? "DeepSeek 另行读取 SEC 8-K 网页及受理记录。" : "DeepSeek 未找到可同时核对受理时间和正文的 8-K。");
      sources.push({ scope: "SEC 原文", provider: "DeepSeek", status: doc ? "used" : "empty", detail: result.checks.at(-1)! });
    } catch (e) {
      sources.push({ scope: "SEC 原文", provider: "DeepSeek", status: "unavailable", detail: (e as Error).message });
      result.checks.push("8-K 网页检索未完成 · " + (e as Error).message);
    }
  }
  return result;
}

export function searchWeb(req: Request, signal: AbortSignal) {
  if (process.env.ATW_WEB_SEARCH !== "deepseek") return;
  return webEvidence(req, signal, deepseek(), process.env.ATW_WEB_FALLBACK === "firecrawl" ? scrape : undefined);
}
