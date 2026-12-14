import type { SourceRecord } from "./sources";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
export type Disclosure = { date: string; title: string; url: string; detail: string; availableAt?: string };
export type Reader = (url: string, init: RequestInit) => Promise<Response>;
const newsroom = "https://nvidianews.nvidia.com";
const day = 86400000;

export function plain(text: string) {
  return text
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

function releases(html: string): Disclosure[] {
  const out: Disclosure[] = [];
  for (const [item] of html.matchAll(/<article\b[^>]*>[\s\S]*?<\/article>/gi)) {
    const dateText = item.match(/class="index-item-text-info-date">([a-z]+ \d{1,2}, \d{4})</i)?.[1];
    const anchor = item.match(/class="index-item-text-title">\s*<a href="(\/news\/[a-z0-9_-]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!dateText || !anchor) continue;
    const at = new Date(dateText + " UTC");
    if (!Number.isFinite(at.getTime()) || at.getUTCDate() !== Number(dateText.match(/\d+/)?.[0])) continue;
    const title = plain(anchor[2]).slice(0, 180);
    const summary = plain(item.match(/class="index-item-text-description">([\s\S]*?)<\/div>/)?.[1] ?? "");
    if (title)
      out.push({
        date: at.toISOString().slice(0, 10),
        title,
        url: newsroom + anchor[1],
        detail:
          "NVIDIA 官方新闻室 · 发布日及公告" + (summary ? "摘要（节选）" + summary.slice(0, 230) : "标题") + " · 未核对盘前盘后时点。",
      });
  }
  return out;
}

export async function boundedText(response: Response, limit = 1_048_576) {
  if (!response.ok || !response.body || response.redirected) throw Error("source unavailable");
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of response.body) {
    limit -= chunk.byteLength;
    if (limit < 0) throw Error("size limit");
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

export async function filings(symbol: string, now: number, signal: AbortSignal, read: Reader, agent: string): Promise<Disclosure[]> {
  if (!agent) return [];
  if (!/^[\x20-\x7e]{1,200}$/.test(agent) || !/[^\s@]+@[^\s@]+\.[^\s@]+/.test(agent)) throw Error("invalid identity");
  const init: RequestInit = { signal, redirect: "error", headers: { "User-Agent": agent } };
  const index = await read("https://www.sec.gov/files/company_tickers.json", init);
  const tickers = JSON.parse(await boundedText(index, 3_000_000)) as Record<string, { ticker: string; cik_str: number }>;
  const ticker = symbol.replace(".", "-");
  const cik = Object.values(tickers).find((x) => x.ticker === ticker)?.cik_str;
  if (!cik || !Number.isSafeInteger(cik) || cik < 1 || cik > 9999999999) throw Error("issuer mapping unavailable");
  const response = await read("https://data.sec.gov/submissions/CIK" + String(cik).padStart(10, "0") + ".json", init);
  const issuer = JSON.parse(await boundedText(response, 4_000_000)) as {
    cik: string;
    tickers: string[];
    filings: { recent: Record<string, string[]> };
  };
  if (Number(issuer.cik) !== cik || !Array.isArray(issuer.tickers) || !issuer.tickers.includes(ticker)) throw Error("issuer mismatch");
  const r = issuer.filings.recent;
  const out: Disclosure[] = [];
  for (const [i, form] of r.form.entries()) {
    if (!/^(?:8-K|6-K|10-Q|10-K|20-F)(?:\/A)?$/.test(form)) continue;
    const accession = r.accessionNumber[i];
    const doc = r.primaryDocument[i];
    const time = r.acceptanceDateTime?.[i] ?? "";
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(time)) continue;
    const accepted = Date.parse(time);
    const date = r.filingDate[i];
    if (!/^\d{10}-\d\d-\d{6}$/.test(accession) || !doc || !/^\w[\w.-]*\.html?$/i.test(doc) || !(accepted <= now)) continue;
    const items = r.items?.[i];
    const subject = items && /^[0-9., ]+$/.test(items) ? " · Item " + items : "";
    out.push({
      date,
      availableAt: new Date(accepted).toISOString(),
      title: "SEC " + form + subject,
      url: "https://www.sec.gov/Archives/edgar/data/" + cik + "/" + accession.replaceAll("-", "") + "/" + doc,
      detail: "SEC EDGAR 申报索引，受理于 " + new Date(accepted).toISOString() + "。尚未核对正文，申报日可能晚于事件发生日。",
    });
  }
  return out;
}

export function dealEvidence(body: string) {
  const text = plain(body.replace(/<(script|style|head|ix:hidden)\b[^>]*>[\s\S]*?<\/\1>/gi, " "));
  const section = text.split(/forward.looking statements/i)[0];
  const discussions = section.match(
    /\b(?:terminated|ended|ceased|discontinued) (?:the |their )?(?:discussions|negotiations)(?: regarding a potential business combination)?\b|\bdiscontinue (?:its |the )?evaluation of a potential combination\b/i,
  );
  const contract = section.match(
    /\b(?:terminated (?:the |its |their )?(?:definitive )?(?:agreement and plan of merger|merger agreement|business combination agreement)|(?:the )?(?:merger agreement|business combination agreement) (?:was|has been) terminated)\b/i,
  );
  const quote = discussions ?? contract;
  if (!quote || !/\b(merger|combination|acquisition)\b/i.test(section) || quote.index === undefined) return;
  const prefix = section.slice(Math.max(0, quote.index - 90), quote.index);
  if (/\b(?:not|never|may|might|could|if|whether|will|would|intends? to|proposed to)\b[^.!?]{0,85}$/i.test(prefix)) return;
  if (discussions && contract) return;
  const finding = discussions
    ? "停止讨论或评估潜在合并，不能据此断言已签合并协议被解除"
    : "原文明确提及终止合并协议，须核对签约方和生效条件";
  return finding + " · 〔" + quote[0] + "〕";
}

function priority(d: Disclosure) {
  if (d.detail.includes("〔")) return 3;
  if (
    /\b(?:CEO|CFO|board|reinstat\w*|resign\w*|investigation|compliance|export controls?|national security|restatement|5\.02)\b/i.test(
      d.title,
    )
  )
    return 2;
  if (/SEC |financial results|earnings/i.test(d.title)) return 1;
  return 0;
}

export interface DisclosureCheck {
  sources?: SourceRecord[];
  items: Disclosure[];
  checks: string[];
}

// Local source notes are untrusted research context. Never use them as network targets or event triggers.
export function filingNotes(root: string, symbol: string, now: number): Disclosure[] {
  if (!/^[A-Z][A-Z0-9.-]{0,11}$/.test(symbol)) return [];
  const file = join(root, ".atw-review", "filing-notes", symbol + ".json");
  if (!existsSync(file)) return [];
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 32000) throw Error("invalid notes");
  const rows = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(rows) || rows.length > 16) throw Error("invalid notes");
  const items: Disclosure[] = [];
  for (const row of rows) {
    if (
      row?.symbol !== symbol ||
      typeof row.issuer !== "string" ||
      !/^[\p{L}\p{N} .,&-]{1,60}$/u.test(row.issuer) ||
      typeof row.url !== "string" ||
      !/^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/\d{1,10}\/\d{18}\/[a-zA-Z0-9_-]{1,128}\.htm[l]?$/.test(row.url) ||
      typeof row.quote !== "string" ||
      !/^[a-zA-Z0-9,.' -]{10,240}$/.test(row.quote) ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(row.accepted) ||
      !(Date.parse(row.accepted) <= Date.parse(row.checked) && Date.parse(row.checked) <= now)
    )
      continue;
    const finding = dealEvidence(row.quote);
    if (!finding) continue;
    items.push({
      title: row.issuer + " · SEC 8-K · 本地原文摘录",
      date: row.accepted.slice(0, 10),
      availableAt: row.accepted,
      url: row.url,
      detail: "本地摘录，核对时间 " + row.checked + "，非本次联网核验。SEC 受理 " + row.accepted + "，首发时刻未确认。" + finding,
    });
  }
  return items;
}

export async function checkDisclosures(
  symbol: string,
  now: number,
  signal: AbortSignal,
  read: Reader = fetch,
  agent = process.env.SEC_USER_AGENT?.trim() ?? "",
  root?: string,
): Promise<DisclosureCheck> {
  if (signal.aborted || !Number.isFinite(now)) return { items: [], checks: ["核查未执行，时间无效或已取消。"] };
  const checks: string[] = [];
  const sources: SourceRecord[] = [];
  function secStatus(status: SourceRecord["status"], detail: string) {
    sources.push({ scope: "监管索引", provider: "SEC 直连", status, detail });
    checks.push(detail);
  }
  const unique = new Map<string, Disclosure>();
  const recent = (event: Disclosure) => {
    const date = Date.parse(event.date);
    return date <= now && date >= now - 45 * day && new Date(date).toISOString().slice(0, 10) === event.date;
  };
  const sec = async () => {
    if (!agent) {
      secStatus("disabled", "SEC 申报索引直连查询未执行，未配置 SEC_USER_AGENT。");
      return;
    }
    if (!/^[\x20-\x7e]{1,200}$/.test(agent) || !/[^\s@]+@[^\s@]+\.[^\s@]+/.test(agent)) {
      secStatus("disabled", "SEC 申报索引直连查询未执行，联系标识格式无效。");
      return;
    }
    const rows = (await filings(symbol, now, signal, read, agent)).filter(recent);
    secStatus(rows.length ? "used" : "empty", "SEC 申报索引已查询，近 45 天匹配 " + rows.length + " 份。");
    for (const row of rows) unique.set(row.url, row);
    const candidates = rows
      .filter((d) => /^SEC 8-K\b/.test(d.title) && /\b(?:8\.01|1\.01|1\.02|2\.01|7\.01)\b/.test(d.title))
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, 4);
    for (const row of candidates) {
      try {
        const html = await boundedText(
          await read(row.url, { signal, redirect: "error", headers: { "User-Agent": agent } }),
          3_000_000,
        );
        if (!/\bItem\s+(?:8\.01|1\.0[12]|2\.01|7\.01)\b/i.test(plain(html))) throw Error("form unavailable");
        const finding = dealEvidence(html);
        row.detail = "SEC 受理 " + row.availableAt + "。已读取正文。" + (finding ?? "未提取明确的并购终止措辞，仍需核对原文。");
      } catch {
        row.detail = "SEC 受理 " + row.availableAt + "。正文读取失败或无法识别，只有索引。";
      }
    }
  };
  const jobs = [
    sec().catch(() => {
      secStatus("unavailable", "SEC 申报索引查询失败，无法判断是否有公告。");
    }),
  ];
  if (symbol === "NVDA") {
    for (const page of [1, 2, 3])
      jobs.push(
        (async () => {
          const html = await boundedText(await read(newsroom + "/news?c=21926&page=" + page, { signal, redirect: "error" }));
          const items = releases(html);
          if (!items.length) throw Error("unrecognized");
          for (const item of items.filter(recent)) unique.set(item.url, item);
        })().catch(() => {
          checks.push("NVIDIA 新闻室第 " + page + " 页读取失败。");
        }),
      );
  } else checks.push("该公司的新闻室尚未接入直连接口。");
  await Promise.all(jobs);
  if (symbol === "NVDA") {
    const count = [...unique.values()].filter((row) => row.url.startsWith(newsroom + "/")).length;
    sources.push({
      scope: "公司公告",
      provider: "NVIDIA 新闻室",
      status: count ? "used" : checks.some((c) => c.startsWith("NVIDIA")) ? "unavailable" : "empty",
      detail: "近 45 天匹配 " + count + " 条，详见核查记录。",
    });
  }
  if (root) {
    try {
      const notes = filingNotes(root, symbol, now).filter(recent);
      if (notes.length)
        sources.push({
          scope: "公告摘录",
          provider: "本地记录",
          status: "used",
          detail: notes.length + " 条历史摘录，不计为新增核验。",
        });
      for (const item of notes) {
        const online = unique.get(item.url);
        if (!online) unique.set(item.url, item);
        else if (!online.detail.includes("已读取正文")) online.detail += " " + item.detail;
      }
    } catch {
      checks.push("本地原文摘录格式无效或无法读取。");
    }
  }
  const latest = (a: Disclosure, b: Disclosure) => b.date.localeCompare(a.date);
  return {
    items: [...unique.values()]
      .sort((a, b) => priority(b) - priority(a) || latest(a, b))
      .slice(0, 8)
      .sort(latest),
    checks: checks.sort(),
    sources,
  };
}

export async function disclosures(...args: Parameters<typeof checkDisclosures>): Promise<Disclosure[]> {
  return (await checkDisclosures(...args)).items;
}

export function governance(items: Disclosure[]) {
  return items.filter((item) => /\b(?:CEO|CFO|5\.02)\b/i.test(item.title)).sort((a, b) => a.date.localeCompare(b.date));
}
