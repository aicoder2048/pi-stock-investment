import Type from "typebox";
import Value from "typebox/value";
import { boundedText, type Reader } from "./disclosures";

const count = 8;
const searchResponse = Type.Object({ results: Type.Array(Type.Unknown()) });
const hit = Type.Object({
  title: Type.String({ pattern: "\\S", maxLength: 1000 }),
  url: Type.String(),
  date: Type.Optional(Type.Union([Type.String({ maxLength: 40 }), Type.Null()])),
});
const page = Type.Object({ title: Type.String({ maxLength: 1000 }), content: Type.String({ pattern: "\\S" }) });
const failures: Record<number, string> = {
  401: "DeepSeek 鉴权失败，请检查 DEEPSEEK_API_KEY。",
  402: "DeepSeek 账户余额不足。",
  403: "DeepSeek 拒绝抓取该网页。",
  404: "DeepSeek 未能获取网页正文。",
  429: "DeepSeek 请求过于频繁，请稍后再试。",
};

function publicUrl(link: string) {
  if (link.length > 8192 || !/^https:\/\/[a-z0-9.-]+(?::443)?(?:[/?#]|$)/i.test(link) || /[\s\\\p{C}]/u.test(link)) return;
  const url = URL.parse(link);
  if (!url || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(url.hostname)) return;
  if (/\.(?:local|localhost|internal|lan|home|arpa|onion|test|invalid|example)$/.test(url.hostname)) return;
  if (url.href.length <= 8192) return url.href;
}

export function deepseek(key = process.env.DEEPSEEK_API_KEY, read: Reader = fetch) {
  async function post(body: { query: string; count: number } | { url: string }, signal: AbortSignal): Promise<unknown> {
    if (!key?.trim()) throw Error("未配置 DEEPSEEK_API_KEY。");
    const tool = "query" in body ? "search" : "fetch";
    let response: Response | undefined;
    try {
      signal.throwIfAborted();
      response = await read("https://api.deepseek.com/v1/tools/" + tool, {
        method: "POST",
        headers: { Authorization: "Bearer " + key.trim(), "Content-Type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal,
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        throw Error();
      }
      const text = await boundedText(response);
      signal.throwIfAborted();
      return JSON.parse(text);
    } catch {
      if (signal.aborted) throw Error("DeepSeek 请求已取消或超时。");
      if (response?.status === 200) throw Error("DeepSeek 返回的数据不可用。");
      throw Error((response && failures[response.status]) ?? "DeepSeek 请求失败。");
    }
  }

  return {
    async search(query: string, signal: AbortSignal) {
      if (!query.trim() || [...query].length > 128) throw Error("DeepSeek 搜索词须为 1 至 128 个字符。");
      const data = await post({ query, count }, signal);
      if (!Value.Check(searchResponse, data)) throw Error("DeepSeek 搜索结果不可用。");
      const hits: { title: string; url: string; date?: string }[] = [];
      for (const row of data.results.slice(0, count)) {
        if (!Value.Check(hit, row)) continue;
        const url = publicUrl(row.url);
        if (url) hits.push({ title: row.title, url, ...(row.date && { date: row.date }) });
      }
      if (data.results.length && !hits.length) throw Error("DeepSeek 搜索结果不可用。");
      return hits;
    },
    async fetch(url: string, signal: AbortSignal) {
      const target = publicUrl(url);
      if (!target) throw Error("DeepSeek 抓取地址无效。");
      const data = await post({ url: target }, signal);
      if (!Value.Check(page, data)) throw Error("DeepSeek 网页正文不可用。");
      return { title: data.title, content: data.content };
    },
  };
}

export type WebClient = ReturnType<typeof deepseek>;
