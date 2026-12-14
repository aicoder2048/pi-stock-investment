import { expect, test } from "bun:test";
import { deepseek } from "./deepseek";

const signal = new AbortController().signal;
const url = "https://www.sec.gov/news/announcement";
const date = "2026-03-10T12:00:00+00:00";
const result = { title: "Announcement", url, date };
const key = "mock-secret";

test("uses standalone DeepSeek endpoints and keeps search snippets out of evidence", async () => {
  const calls: [string, RequestInit][] = [];
  const page = { title: "", content: "# Official announcement\n\n正文" };
  const client = deepseek(key, async (endpoint, init) => {
    calls.push([endpoint, init]);
    return Response.json(
      calls.length === 1
        ? { results: [{ ...result, summary: "claim", snippet: "claim", content: "claim" }, { title: "Other", url, date: null }] }
        : { ...page, extra: "ignored" },
    );
  });
  const query = "公告 site:sec.gov";
  expect(await client.search(query, signal)).toEqual([result, { title: "Other", url }]);
  expect(await client.fetch(url, signal)).toEqual(page);
  expect(calls.map(([endpoint]) => endpoint)).toEqual([
    "https://api.deepseek.com/v1/tools/search",
    "https://api.deepseek.com/v1/tools/fetch",
  ]);
  for (const [, init] of calls) {
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect(init.signal).toBe(signal);
    const headers = new Headers(init.headers);
    expect(headers.get("Authorization")).toBe("Bearer " + key);
    expect(headers.get("Content-Type")).toBe("application/json");
  }
  expect(calls.map(([, init]) => JSON.parse(String(init.body)))).toEqual([{ query, count: 8 }, { url }]);
});

test("bounds Unicode queries and result counts and preserves a valid empty search", async () => {
  let calls = 0;
  const client = deepseek(key, async () => Response.json({ results: calls++ ? [] : Array(10).fill(result) }));
  await expect(client.search(" ", signal)).rejects.toThrow("搜索词");
  await expect(client.search("文".repeat(129), signal)).rejects.toThrow("搜索词");
  expect(await client.search("𠀀".repeat(128), signal)).toHaveLength(8);
  expect(await client.search("none", signal)).toEqual([]);
  expect(calls).toBe(2);
});

test("drops unsafe links and refuses to forward them to Fetch", async () => {
  const unsafe = [
    "http://www.sec.gov/",
    "https://user:pass@www.sec.gov/",
    "https://www.sec.gov:8080/",
    "https://localhost/",
    "https://foo.localhost/",
    "https://printer.local/",
    "https://127.0.0.1/",
    "https://0x7f000001/",
    "https://[::1]/",
    "https://www.sec.gov\\@evil.org/",
    "https://www.sec.gov/" + "x".repeat(8192),
  ];
  let calls = 0;
  const client = deepseek(key, async () => {
    calls++;
    return Response.json({ results: [result, ...unsafe.map((link) => ({ title: "skip", url: link }))] });
  });
  expect(await client.search("test", signal)).toEqual([result]);
  for (const link of unsafe) await expect(client.fetch(link, signal)).rejects.toThrow("抓取地址无效");
  expect(calls).toBe(1);
});

test("rejects malformed, empty and oversized responses without exposing their contents", async () => {
  for (const data of [null, {}, { results: [{}] }, { results: [{ ...result, url: "http://localhost" }] }]) {
    await expect(deepseek(key, async () => Response.json(data)).search("test", signal)).rejects.toThrow("搜索结果不可用");
  }
  for (const body of [key, JSON.stringify({ title: key, content: " " }), JSON.stringify({ title: key, content: "文".repeat(400000) })]) {
    await expect(deepseek(key, async () => new Response(body)).fetch(url, signal)).rejects.toThrow(/^DeepSeek (网页正文|返回的数据)不可用。$/);
  }
});

test("reports missing credentials and cancellation without sending a request or revealing abort reasons", async () => {
  let calls = 0;
  const read = async () => {
    calls++;
    throw Error(key);
  };
  await expect(deepseek(" ", read).search("test", signal)).rejects.toThrow("未配置");
  await expect(deepseek(key, read).fetch(url, AbortSignal.abort(key))).rejects.toThrow(/^DeepSeek 请求已取消或超时。$/);
  expect(calls).toBe(0);
  await expect(deepseek(key, read).fetch(url, signal)).rejects.toThrow(/^DeepSeek 请求失败。$/);
});

test("discards results when the caller cancels an in-flight search", async () => {
  const controller = new AbortController();
  const client = deepseek(key, async () => {
    controller.abort(key);
    return Response.json({ results: [result] });
  });
  await expect(client.search("test", controller.signal)).rejects.toThrow(/^DeepSeek 请求已取消或超时。$/);
});

test("maps provider failures without echoing response bodies or retrying", async () => {
  for (const [status, message] of [
    [401, "鉴权失败，请检查 DEEPSEEK_API_KEY"],
    [402, "账户余额不足"],
    [429, "请求过于频繁，请稍后再试"],
    [302, "请求失败"],
    [500, "请求失败"],
  ] as const) {
    let calls = 0;
    const client = deepseek(key, async () => {
      calls++;
      return new Response(key, { status });
    });
    await expect(client.search("test", signal)).rejects.toThrow(new Error("DeepSeek " + message + "。"));
    expect(calls).toBe(1);
  }
});
