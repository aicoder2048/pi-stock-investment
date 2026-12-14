import { expect, test } from "bun:test";
import type { Reader } from "./disclosures";
import { massiveMarket } from "./massive-market";

const market = { start: "2026-11-12", end: "2026-12-11", close: "622.18", stock: "", benchmark: "", spread: "" };
const now = Date.parse("2026-12-12T03:30Z");
const signal = new AbortController().signal;
const key = "fake-token";
const bar = { symbol: "META", from: market.end, close: 622.179 };
const story = {
  published_utc: "2026-12-12T00:30:00Z",
  title: "Meta update",
  article_url: "https://news.example/meta",
  tickers: ["META"],
};

function check(bars: unknown, articles: unknown) {
  return massiveMarket("META", market, now, signal, key, async (url) => {
    const data = url.includes("/open-close/") ? bars : articles;
    if (data instanceof Error) throw data;
    return Response.json(data);
  });
}

test("no key, invalid symbols and stale sessions never send requests", async () => {
  let calls = 0;
  const read: Reader = async () => {
    calls++;
    return Response.json({});
  };
  expect(await massiveMarket("META", market, now, signal, "", read)).toEqual({ checks: [], conflicts: [], leads: [] });
  await massiveMarket("../META", market, now, signal, key, read);
  await massiveMarket("META", { ...market, end: "2026-12-10" }, now, signal, key, read);
  expect(calls).toBe(0);
});

test("two authenticated GETs use the same Eastern day, and closes agree to the cent", async () => {
  const calls: [string, RequestInit][] = [];
  const result = await massiveMarket("META", market, now, signal, key, async (url, init) => {
    calls.push([url, init]);
    return Response.json(url.includes("/open-close/") ? bar : { results: [story] });
  });
  expect(calls).toHaveLength(2);
  for (const [url, init] of calls) {
    expect(new URL(url).origin).toBe("https://api.polygon.io");
    expect(url).not.toContain(key);
    expect(init.method ?? "GET").toBe("GET");
    expect(init.redirect).toBe("error");
    expect(init.signal).toBe(signal);
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + key);
  }
  expect(calls.map(([url]) => url)).toContain("https://api.polygon.io/v1/open-close/META/2026-12-11?adjusted=false");
  const news = new URL(calls.find(([url]) => url.includes("/reference/news?"))![0]);
  expect(news.searchParams.get("ticker")).toBe("META");
  expect(Date.parse(news.searchParams.get("published_utc.gte")!)).toBe(Date.parse("2026-12-11T05:00Z"));
  expect(Date.parse(news.searchParams.get("published_utc.lt")!)).toBe(Date.parse("2026-12-12T05:00Z"));
  expect(result.conflicts).toEqual([]);
  expect(result.checks.join()).toMatch(/622\.18.*一致/);
  expect(result.leads.join()).toContain("不能证明因果");
  expect(result.leads.join()).toMatch(/2026-12-11 19:30 ET.*盘后.*Meta update.*https:\/\/news.example\/meta/);
});

test("failures are sanitized and preserve the other feed, including both conflicting prices", async () => {
  const failed = Error("Bearer " + key);
  const mismatch = await check({ ...bar, close: 622.19 }, failed);
  expect(mismatch.conflicts.join()).toContain("622.18");
  expect(mismatch.conflicts.join()).toContain("622.19");
  expect(mismatch.checks.join()).toMatch(/新闻.*失败/);
  const newsOnly = await check(failed, { results: [story] });
  expect(newsOnly.leads).toHaveLength(1);
  expect(newsOnly.checks.join()).toMatch(/日线.*失败/);
  expect(JSON.stringify([newsOnly, mismatch])).not.toContain(key);
  const empty = await check({ resultsCount: 0 }, { results: [] });
  expect(empty.checks.join()).not.toContain("失败");
  expect(empty.checks).toHaveLength(2);
});

test("adjusted, mismatched and stale bars cannot confirm or contradict a price", async () => {
  for (const bad of [{ adjusted: true }, { symbol: "SPY" }, { from: "2026-12-10", close: 600 }, { close: 0 }]) {
    const result = await check({ ...bar, ...bad }, { results: [] });
    expect(result.conflicts).toEqual([]);
    expect(result.checks.join()).toContain("日线核对失败");
  }
});

test("only recent public links for the right ticker survive, with at most four leads", async () => {
  const invalid = [
    { published_utc: "2026-12-12T04:00:00Z" },
    { published_utc: "2026-12-11T04:59:00Z" },
    { tickers: ["SPY"] },
    { article_url: "http://news.example" },
    { article_url: "https://news.localhost/story" },
    { article_url: "https://127.0.0.1/news" },
    { article_url: "https://user:pwd@news.example" },
    { title: key },
  ];
  const valid = [12, 13, 14, 15, 16].map((hour) => ({
    ...story,
    published_utc: `2026-12-11T${hour}:00:00Z`,
    article_url: story.article_url + hour,
  }));
  const { leads } = await check(bar, { results: [...invalid.map((item) => ({ ...story, ...item })), story, ...valid] });
  expect(leads).toHaveLength(4);
  expect(leads[0]).toContain("11:00 ET 盘中");
  expect(leads[3]).toContain("08:00 ET 盘前");
  expect(leads.join()).not.toContain(key);
});

test("news published at the early close is labeled after market", async () => {
  const item = { ...story, published_utc: "2026-11-27T18:00:00Z" };
  const read = async () => Response.json({ results: [item] });
  const result = await massiveMarket("META", { ...market, end: "2026-11-27" }, Date.parse("2026-11-27T22:00Z"), signal, key, read);
  expect(result.leads.join()).toContain("13:00 ET 盘后");
});

test("summer news windows begin at 04:00 UTC, and provider errors are never quoted", async () => {
  const day = "2026-06-15";
  const summerBar = { ...bar, from: day };
  let newsUrl = "";
  const read: Reader = async (url) => {
    if (url.includes("/open-close/")) return Response.json(summerBar);
    newsUrl = url;
    return Response.json({ status: "ERROR", message: key, results: [] });
  };
  const result = await massiveMarket("META", { ...market, end: day }, Date.parse(day + "T22:00Z"), signal, key, read);
  expect(newsUrl).toContain("2026-06-15T04:00:00.000Z");
  expect(result.checks.join()).toContain("一致");
  expect(result.checks.join()).toContain("新闻查询失败");
  expect(JSON.stringify(result)).not.toContain(key);
});

test("permission, throttling and missing keys do not imply an empty news search", async () => {
  for (const code of [401, 403, 429]) {
    const result = await massiveMarket("META", market, now, signal, key, async (url) =>
      url.includes("open-close") ? Response.json(bar) : Response.json({ error: key }, { status: code }),
    );
    expect(result.sources?.map((s) => s.status)).toEqual(["verified", "unavailable"]);
    expect(result.sources?.[1].detail).toContain(String(code));
    expect(JSON.stringify(result)).not.toContain(key);
  }
});
