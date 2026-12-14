import { expect, test } from "bun:test";
import type { Reader } from "./disclosures";
import { massiveEvents, massiveMarket } from "./massive-market";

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

function article(published_utc: string, title: string) {
  return { ...story, published_utc, title, article_url: "https://news.example/" + title };
}

test("historical windows cross a DST weekend and assign the opening instant to intraday", async () => {
  let requested = "";
  const [result] = await massiveEvents("META", ["2026-03-09"], now, signal, key, async (url) => {
    requested = url;
    return Response.json({
      results: [
        article("2026-03-09T20:00:00Z", "closed"),
        article("2026-03-06T20:59:59Z", "before"),
        article("2026-03-09T13:30:00Z", "opening"),
        article("2026-03-06T21:00:00Z", "prior"),
        article("2026-03-08T16:30:00Z", "sunday"),
        article("2026-03-09T19:59:59Z", "late"),
      ],
    });
  });
  const q = new URL(requested).searchParams;
  expect(q.get("published_utc.gte")).toBe("2026-03-06T21:00:00.000Z");
  expect(q.get("published_utc.lt")).toBe("2026-03-09T20:00:00.000Z");
  expect(result.status).toBe("used");
  expect(result.leads.map((x) => [x.title, x.timeET, x.phase])).toEqual([
    ["prior", "2026-03-06 16:00", "隔夜"],
    ["sunday", "2026-03-08 12:30", "隔夜"],
    ["opening", "2026-03-09 09:30", "盘中"],
    ["late", "2026-03-09 15:59", "盘中"],
  ]);
  expect(result.leads[0].published).toBe("2026-03-06T21:00:00.000Z");
});

test("early closes separate contiguous event windows and skip the holiday", async () => {
  const starts: string[] = [];
  const [friday, monday] = await massiveEvents("META", ["2026-11-27", "2026-11-30"], now, signal, key, async (url) => {
    starts.push(new URL(url).searchParams.get("published_utc.gte")!);
    return Response.json({ results: [article("2026-11-27T18:00:00Z", "after")] });
  });
  expect(starts.sort()).toEqual(["2026-11-25T21:00:00.000Z", "2026-11-27T18:00:00.000Z"]);
  expect(friday).toMatchObject({ status: "empty", leads: [] });
  expect(monday.leads[0].phase).toBe("隔夜");
});

test("discard unsafe and duplicate leads, limit each phase and indicate incomplete coverage", async () => {
  const at = "2026-12-11T12:00:00Z";
  const results = [
    { ...article(at, "other"), tickers: ["SPY"] },
    article(at, key),
    { ...article(at, "bad-link"), article_url: "file:///secret" },
    article(at, "first"),
    { ...article(at, "first"), article_url: "https://example.org/dup" },
    { ...article(at, "duplicated"), article_url: "https://news.example/first#entry" },
    article(at, "second"),
    article(at, "third"),
  ];
  const [result] = await massiveEvents("META", ["2026-12-11"], now, signal, key, async () =>
    Response.json({ results, next_url: key }),
  );
  expect(result.leads.map((x) => x.title)).toEqual(["first", "second"]);
  expect(result.detail).toContain("覆盖不全");
  expect(result.detail).toContain("每个时段");
  expect(JSON.stringify(result)).not.toContain(key);
});

test("unavailable news is distinct from an empty feed, with at most five distinct requests", async () => {
  let calls = 0;
  const read: Reader = async () => {
    calls++;
    return Response.json({ message: key }, { status: 403 });
  };
  const days = ["2026-12-04", "2026-12-04", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"];
  const res = await massiveEvents("META", days, now, signal, key, read);
  expect(calls).toBe(5);
  expect(res).toHaveLength(5);
  expect(res.every((x) => x.status === "unavailable" && x.detail.includes("403"))).toBeTrue();
  expect(JSON.stringify(res)).not.toContain(key);
  const rejected = await massiveEvents(
    "META",
    ["2026-12-11", "2026-11-26", "2026-12-01?", "2026-02-30"],
    Date.parse("2026-12-11T17:00Z"),
    signal,
    key,
    read,
  );
  expect(rejected.every((x) => x.status === "unavailable")).toBeTrue();
  await massiveEvents("META", days, now, signal, "", read);
  await massiveEvents("../META", days, now, signal, key, read);
  await massiveEvents("META", days, now, AbortSignal.abort(), key, read);
  expect(calls).toBe(5);
});

test("a vendor ticker tag does not imply that the headline names the ticker", async () => {
  const [result] = await massiveEvents("META", [market.end], now, signal, key, async () =>
    Response.json({ results: [article("2026-12-11T12:00:00Z", "Meta opens"), article("2026-12-11T13:00:00Z", "Metaverse outlook")] }),
  );
  expect(result.leads.map((item) => item.tickerInTitle)).toEqual([true, false]);
});
