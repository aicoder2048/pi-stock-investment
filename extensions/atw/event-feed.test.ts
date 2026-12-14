import { expect, test } from "bun:test";
import { eventFeed } from "./event-feed";

const now = Date.parse("2026-12-14T14:30:00Z");
const rss = (...items: string[]) => new Response("<rss version='2.0'><channel>" + items.join("") + "</channel></rss>");
function item(title: string, path: string, at = now, source = "") {
  const link = path.includes(":") ? path : "https://example.org/" + path;
  return `<item><title>${title}</title><pubDate>${new Date(at).toUTCString()}</pubDate><link>${link}</link><source>${source}</source></item>`;
}

test("dated issuer events include testimony, preserve provenance and collapse syndicated copies", async () => {
  const called: string[] = [];
  const title = "Jensen Huang testifies before Congress";
  const result = await eventFeed("NVDA", now, async (url, init) => {
    called.push(new URL(url).hostname);
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.redirect).toBe("error");
    if (url.includes("google.com")) {
      expect(decodeURIComponent(url)).toContain("NVIDIA");
      return rss(item(title + " - Reuters", "1", now, "Reuters"), item("Nvidia CFO steps down", "2", now - 1000));
    }
    return rss(item(title.toUpperCase(), "3"), item("US imposes export ban on NVDA chips", "4", now - 72 * 3600000));
  });
  expect(called.sort()).toEqual(["feeds.finance.yahoo.com", "news.google.com"]);
  expect(result.errors).toEqual([]);
  expect(result.events.map((e) => e.category)).toEqual(["听证与作证", "管理层变动", "出口管制"]);
  expect(result.events[0]).toMatchObject({
    title,
    source: "Reuters",
    published: new Date(now).toISOString(),
    url: "https://example.org/1",
  });
  expect(result.events[0].key).toMatch(/^[a-f0-9]{64}$/);
  const repeat = await eventFeed("NVDA", now, async () => rss(item(title, "5")));
  expect(repeat.events[0].key).toBe(result.events[0].key);
});

test("skip speculation, promotions, other issuers, expired or future stories and unsafe URLs", async () => {
  const stories = [
    "NVDA earnings preview",
    "Nvidia to report earnings tomorrow",
    "Could Nvidia face a DOJ investigation?",
    "Nvidia CEO may resign",
    "Buy Nvidia before earnings",
    "Nvidia rival reports quarterly results",
    "Tesla CEO resigns as NVDA shares rise",
    "XNVDA CEO steps down",
    "Nvidia CEO presents new chip",
    "Nvidia beats earnings estimates, should you buy?",
    "DOJ opens investigation into Microsoft",
  ];
  const result = await eventFeed("NVDA", now, async () =>
    rss(
      ...stories.map((title, i) => item(title, String(i))),
      item("NVDA reports earnings", "old", now - 72 * 3600000 - 1000),
      item("Nvidia lowers guidance", "future", now + 1000),
      ...["javascript:alert(1)", "https://bad@host.com/news", "http://example.org", "https://127.0.0.1"].map((url) =>
        item("NVDA CEO resigns", url),
      ),
    ),
  );
  expect(result).toEqual({ events: [], errors: [] });
});

test("keep material stories from a healthy source and describe missing coverage without leaked response text", async () => {
  const result = await eventFeed("MSFT", now, async (url) => {
    if (url.includes("google.com")) throw new Error("private exception text");
    return rss(
      item("DOJ launches investigation into Microsoft", "a"),
      item("Microsoft reports Q3 earnings", "b"),
      item("MSFT cuts full-year guidance", "c"),
    );
  });
  expect(result.events.map((e) => e.category).sort()).toEqual(["监管调查", "财报与指引", "财报与指引"].sort());
  expect(result.errors).toHaveLength(1);
  expect(result.errors[0]).toContain("Google");
  expect(result.errors[0]).not.toContain("private");
});

test("distinguish malformed and oversized responses, invalid inputs and empty feeds", async () => {
  expect(await eventFeed("TSLA", now, async () => rss())).toEqual({ events: [], errors: [] });
  for (const response of [
    () => new Response("private"),
    () => new Response("x".repeat(1100000)),
    () => new Response("private", { status: 429 }),
  ]) {
    const result = await eventFeed("TSLA", now, async () => response());
    expect(result.errors).toHaveLength(2);
    expect(result.errors.join("")).not.toContain("private");
  }
  let calls = 0;
  expect(
    (
      await eventFeed("MSFT account", now, async () => {
        calls++;
        return rss();
      })
    ).errors,
  ).toHaveLength(1);
  expect(calls).toBe(0);
});

test("hostile feed metadata stays plain text and oversized headlines are dropped", async () => {
  const { events } = await eventFeed("NVDA", now, async () =>
    rss(
      item("NVIDIA CFO resigns &#60;script&#62; &#x202e;", "valid", now, "&#60;b&#62;Wire"),
      item("NVIDIA CEO resigns " + "X".repeat(400), "long"),
    ),
  );
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ title: "NVIDIA CFO resigns", source: "Wire" });
});

test("opinions, hypotheticals and unrelated testimony do not initiate reviews", async () => {
  const titles = [
    "Investor doubts DOJ will investigate Jensen Huang",
    "NVIDIA needs to lower guidance",
    "Rival CEO says there is no replacing Nvidia",
    "Nvidia CEO if necessary will subpoena witnesses",
    "Nvidia after Jensen Huang’s testimony. Here’s what I’m doing",
    "NVIDIA preparing to oust CEO",
    "Congress considers subpoena for Nvidia CEO",
    "Nvidia funds research, public testifies in support",
    "Jensen Huang testifies before Congress",
  ];
  const { events } = await eventFeed("NVDA", now, async () => rss(...titles.map((s, i) => item(s, String(i)))));
  expect(events.map((e) => e.title)).toEqual(titles.slice(-1));
  expect(await eventFeed("ANT", now, async () => new Response("<rss><channel/></rss>"))).toEqual({ events: [], errors: [] });
});

const noSec = { secAgent: "" };
test("search only discovers official hearing links. Never fetch the headline, accept search snippets, or use future or unrelated pages", async () => {
  const urls = [
    "https://intelligence.house.gov/hearings/nvidia",
    "https://www.banking.senate.gov/hearings/old",
    "https://house.gov/news/future",
    "https://house.gov/media/wrong",
    "https://house.gov.evil.org/hearings/",
    "http://house.gov/hearings/",
    "https://user@house.gov/hearings/",
    "https://house.gov/redirect?url=https://bad.com",
    "https://house.gov/hearings/doc.pdf",
    "https://house.gov/hearings/../private",
  ];
  const called: string[] = [];
  const result = await eventFeed(
    "NVDA",
    now,
    async (url, init) => {
      expect(init.redirect).toBe("error");
      expect(init.signal).toBeInstanceOf(AbortSignal);
      if (url.includes("duckduckgo")) {
        expect(decodeURIComponent(url)).toContain("NVIDIA");
        return new Response(
          [...urls.slice(4), ...urls.slice(0, 4)]
            .map((x) => '<a href="//duckduckgo.com/l/?uddg=' + encodeURIComponent(x) + '">untrusted snippet</a>')
            .join(""),
        );
      }
      if (url.endsWith("releases.xml")) return rss();
      if (url.includes("google") || url.includes("yahoo"))
        return rss(item("Jensen Huang testifies before Congress", "evil"), item("Another person testifies on Nvidia", "other"));
      called.push(url);
      const date = url.endsWith("old") ? "2025-12-13" : url.endsWith("future") ? "2026-12-15" : "2026-12-13";
      const name = url.endsWith("wrong") ? "Microsoft" : "NVIDIA";
      return new Response(
        '<time datetime="' + date + '"></time><p>The committee hearing lists ' + name + " as a witness. " + "x".repeat(900) + "</p>",
      );
    },
    noSec,
  );
  expect(called.sort()).toEqual(urls.slice(0, 4).sort());
  expect(result.errors).toEqual([]);
  const evidence = result.events[0].evidence!;
  expect(evidence).toContain("原文节选");
  expect(evidence).toContain(urls[0]);
  expect(evidence).not.toContain("snippet");
  expect(evidence.length).toBeLessThan(600);
  expect(result.events[1].evidence).not.toContain("原文节选");
});

test("issuer releases independently trigger with exact times and safe article text only", async () => {
  const base = "https://nvidianews.nvidia.com/news/";
  const docs: string[] = [];
  const result = await eventFeed(
    "NVDA",
    now,
    async (url) => {
      if (url.endsWith("releases.xml"))
        return rss(
          item("NVIDIA Reports Financial Results", base + "q1"),
          item("NVIDIA Appoints CEO", base + "ceo", now - 1000),
          item("NVIDIA Reports Earnings", base + "date-only").replace(/<pubDate>.*?<\/pubDate>/, "<pubDate>2026-12-14</pubDate>"),
          item("NVIDIA Reports Earnings", base + "future", now + 1000),
          item("NVIDIA Reports Earnings", base + "stale", now - 4 * 86400000),
          item("NVIDIA Reports Earnings", "https://nvidia.example.org/news/evil"),
          item("NVIDIA launches a new product", base + "marketing"),
        );
      if (!url.startsWith(base)) return rss();
      docs.push(url);
      return new Response(url.endsWith("q1") ? "<p>NVIDIA reported financial results for the first quarter.</p>" : "x".repeat(1100000));
    },
    noSec,
  );
  expect(docs).toEqual([base + "q1", base + "ceo"]);
  expect(result.events).toHaveLength(2);
  expect(result.events[0].evidence).toContain("原文节选 · NVIDIA 官方新闻室");
  expect(result.events[1].evidence).toContain("官方索引");
  expect(result.events[1].evidence).toContain("证据缺口");
});

test("only configured SEC receives identity. Accepted material filings trigger even without headlines", async () => {
  const secAgent = "ATW research@example.org";
  const hits: string[] = [];
  const result = await eventFeed(
    "MSFT",
    now,
    async (url, init) => {
      const sec = url.includes(".sec.gov/");
      expect(new Headers(init.headers).get("user-agent") === secAgent).toBe(sec);
      if (!sec) return rss();
      hits.push(url);
      if (url.endsWith("tickers.json")) return Response.json({ "0": { ticker: "MSFT", cik_str: 123 } });
      if (url.includes("submissions"))
        return Response.json({
          cik: "123",
          tickers: ["MSFT"],
          filings: {
            recent: {
              form: ["8-K", "8-K", "8-K"],
              items: ["5.02", "8.01", "2.02"],
              filingDate: Array(3).fill("2026-12-14"),
              acceptanceDateTime: ["2026-12-14T12:00:00Z", "2026-12-14T12:00:00Z", "2026-12-14T22:00:00Z"],
              accessionNumber: ["0000000123-26-000123", "0000000123-26-000124", "0000000123-26-000125"],
              primaryDocument: ["a.htm", "b.htm", "c.htm"],
            },
          },
        });
      return new Response("<p>Item 5.02. The board appointed a new chief executive today.</p>");
    },
    { secAgent },
  );
  expect(hits).toHaveLength(4);
  expect(hits.some(url => url.endsWith("/b.htm"))).toBeTrue(); // Item 8.01 needs a body check, no deal in this one.
  expect(result.events).toHaveLength(1);
  expect(result.events[0].published).toBe("2026-12-14T12:00:00.000Z");
  expect(result.events[0].evidence).toContain("原文节选 · SEC EDGAR");
  expect(JSON.stringify(result)).not.toContain(secAgent);
});

test("optional search failures and absent SEC produce visible gaps without failing the job", async () => {
  const result = await eventFeed(
    "MSFT",
    now,
    async (url) => {
      if (url.includes("duckduckgo")) throw Error("private");
      return rss(item("Microsoft CEO testifies before Congress", "news"));
    },
    noSec,
  );
  expect(result.errors).toEqual([]);
  expect(result.events[0].evidence).toContain("仅新闻标题");
  expect(result.events[0].evidence).toContain("证据缺口");
  expect(result.events[0].evidence).toContain("SEC 未配置");
  const broken = await eventFeed(
    "NVDA",
    now,
    async (url) => {
      if (url.includes("nvidia.com") || url.includes("sec.gov")) throw Error("private");
      return rss();
    },
    { secAgent: "ATW research@example.org" },
  );
  expect(broken.errors).toHaveLength(2);
  expect(JSON.stringify([result, broken])).not.toContain("private");
});

test("Monday session research can see Friday morning before recent unrelated titles fill the window", async () => {
  const monday = Date.parse("2026-12-14T19:00:00Z");
  const friday = Date.parse("2026-12-11T13:00:00Z");
  const recent = Array.from({ length: 18 }, (_, i) => item("Nvidia CFO steps down " + i, "story" + i, monday - i * 1000));
  const read = async () => rss(...recent, item("Nvidia CEO testifies before Congress", "earlier", friday));
  const session = await eventFeed("NVDA", monday, read, undefined, "2026-12-11");
  expect(session.events.map((e) => e.url)).toEqual(["https://example.org/earlier"]);
  const regular = await eventFeed("NVDA", monday, read);
  expect(regular.events).toHaveLength(16);
  expect(regular.events.some((e) => e.url.endsWith("earlier"))).toBeFalse();
});
