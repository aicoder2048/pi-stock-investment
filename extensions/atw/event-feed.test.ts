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
