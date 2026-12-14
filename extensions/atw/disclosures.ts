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
  if (!cik || !Number.isSafeInteger(cik) || cik < 1 || cik > 9999999999) return [];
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

function priority(d: Disclosure) {
  if (
    /\b(?:CEO|CFO|board|reinstat\w*|resign\w*|investigation|compliance|export controls?|national security|restatement|5\.02)\b/i.test(
      d.title,
    )
  )
    return 2;
  if (/SEC |financial results|earnings/i.test(d.title)) return 1;
  return 0;
}

export async function disclosures(
  symbol: string,
  now: number,
  signal: AbortSignal,
  read: Reader = fetch,
  agent = process.env.SEC_USER_AGENT ?? "",
): Promise<Disclosure[]> {
  if (signal.aborted || !Number.isFinite(now)) return [];
  const jobs = [filings(symbol, now, signal, read, agent)];
  if (symbol === "NVDA") {
    const page = async (number: number) => {
      const res = await read(newsroom + "/news?c=21926&page=" + number, { signal, redirect: "error" });
      return res.ok ? releases(await boundedText(res)) : [];
    };
    jobs.push(page(1), page(2), page(3));
  }
  const all = await Promise.allSettled(jobs);
  const unique = new Map<string, Disclosure>();
  for (const result of all) {
    if (result.status === "rejected") continue;
    for (const event of result.value) {
      const date = Date.parse(event.date);
      if (!(date <= now && date >= now - 45 * day) || new Date(date).toISOString().slice(0, 10) !== event.date) continue;
      unique.set(event.url, event);
    }
  }
  const latest = (a: Disclosure, b: Disclosure) => b.date.localeCompare(a.date);
  return [...unique.values()]
    .sort((a, b) => priority(b) - priority(a) || latest(a, b))
    .slice(0, 8)
    .sort(latest);
}

export function governance(items: Disclosure[]) {
  return items.filter((item) => /\b(?:CEO|CFO|5\.02)\b/i.test(item.title)).sort((a, b) => a.date.localeCompare(b.date));
}
