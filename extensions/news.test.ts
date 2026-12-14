import { describe, expect, test } from "bun:test";
import newsExtension, { atr, bigMoves, companyName, earningsReactions, headlinesFor, lockup, nameQuery, parseRss, resolveSymbol, searchName, type Bar } from "./news";

const LIVE = !!process.env.TA_LIVE;

/** Weekday bars starting Mon 2026-11-02, session open 14:30 UTC (09:30 ET). */
function bars(closes: number[], vol = 100): Bar[] {
  const out: Bar[] = [];
  let t = Date.parse("2026-11-02T14:30:00Z") / 1000;
  closes.forEach((c, i) => {
    const prev = i ? closes[i - 1] : c;
    out.push({ t, o: prev, h: Math.max(prev, c) + 1, l: Math.min(prev, c) - 1, c, v: vol });
    t += 86400;
    if (new Date(t * 1000).getUTCDay() === 6) t += 2 * 86400;
  });
  return out;
}

describe("symbols", () => {
  test("crypto pairs and stocks", () => {
    expect(resolveSymbol("btcusdt")).toEqual({ sym: "BTC-USD", crypto: true });
    expect(resolveSymbol("NVDA")).toEqual({ sym: "NVDA", crypto: false });
    expect(resolveSymbol("BRK.B").sym).toBe("BRK-B");
    expect(() => resolveSymbol("")).toThrow("代码无效");
  });

  test("search by company / coin name, not ticker", () => {
    expect(searchName("NVDA", false, "NVIDIA Corporation")).toBe('"NVIDIA" stock');
    expect(searchName("AAPL", false, "Apple Inc.")).toBe('"Apple" stock');
    expect(searchName("BTC-USD", true)).toBe("Bitcoin");
    expect(searchName("PEPE-USD", true)).toBe("PEPE crypto");
    expect(searchName("XYZ", false)).toBe("XYZ stock");
  });
});

describe("RSS", () => {
  test("Google News: strips ' - Publisher' from titles, keeps the source", () => {
    const xml = `<rss><channel><item><title>Nvidia slides after SEC probe report - Barron&#39;s</title><link>https://x</link>
      <pubDate>Fri, 20 Nov 2026 08:00:00 GMT</pubDate><description>&lt;a href="x"&gt;Nvidia slides after SEC probe report&lt;/a&gt;</description>
      <source url="https://barrons.com">Barron's</source></item><item><title>no date</title></item></channel></rss>`;
    const [h, ...rest] = parseRss(xml);
    expect(rest).toEqual([]);
    expect(h.title).toBe("Nvidia slides after SEC probe report");
    expect(h.source).toBe("Barron's");
    expect(h.summary).toBeUndefined(); // the description only repeats the title
    expect(h.date.toISOString().slice(0, 10)).toBe("2026-11-20");
  });

  test("Yahoo: keeps the summary, decodes CDATA and entities", () => {
    const xml = `<item><title><![CDATA[Nvidia files delayed 10-Q]]></title><description>Filed with the SEC &amp; disclosed lawsuits.</description><pubDate>Wed, 09 Dec 2026 21:57:06 +0000</pubDate></item>`;
    const [h] = parseRss(xml);
    expect(h.title).toBe("Nvidia files delayed 10-Q");
    expect(h.summary).toBe("Filed with the SEC & disclosed lawsuits.");
  });
});

describe("moves", () => {
  test("ATR is NaN until 14 bars, then positive", () => {
    const a = atr(bars(Array.from({ length: 20 }, (_, i) => 100 + i)));
    expect(Number.isNaN(a[13])).toBe(true);
    expect(a[14]).toBeGreaterThan(0);
  });

  test("the biggest moves are ranked by ATR multiple, with gap and volume", () => {
    const closes = Array.from({ length: 40 }, (_, i) => 100 + (i % 2));
    closes[30] = 120; // +19%
    closes[35] = 90;
    const b = bars(closes);
    b[30].v = 500;
    const [first, second] = bigMoves(b, 20, 2, "UTC");
    expect(first.date).toBe("2026-12-14");
    expect(first.ret).toBeCloseTo(120 / 101 - 1, 5);
    expect(first.atrMult).toBeGreaterThan(5);
    expect(first.volMult).toBeCloseTo(5, 5);
    expect(second.ret).toBeLessThan(0);
  });

  test("only the last N days are considered", () => {
    const closes = Array.from({ length: 40 }, (_, i) => 100 + (i % 2));
    closes[20] = 150;
    expect(bigMoves(bars(closes), 10, 3, "UTC").every((m) => m.atrMult < 2)).toBe(true);
  });
});

describe("earnings reactions", () => {
  const b = bars(Array.from({ length: 30 }, (_, i) => 100 + i));
  test("after the close → next session; before the open → same session", () => {
    const after = Date.parse("2026-11-25T21:20:00Z") / 1000; // Wed 16:20 ET
    const before = Date.parse("2026-11-25T12:00:00Z") / 1000; // Wed 07:00 ET
    const [x, y] = earningsReactions(b, [after, before]);
    expect(x.reported).toBe("2026-11-25 盘后");
    expect(x.date).toBe("2026-11-26");
    expect(y.reported).toBe("2026-11-25 盘前");
    expect(y.date).toBe("2026-11-25");
  });

  test("reports before there is enough history are skipped", () => {
    expect(earningsReactions(b, [Date.parse("2026-11-03T21:00:00Z") / 1000])).toEqual([]);
  });
});

describe("headlines for a move day", () => {
  const h = (d: string, title: string) => ({ date: new Date(d + "T08:00:00Z"), title });
  test("same day or the day before, duplicates removed", () => {
    const items = [h("2026-11-20", "Probe report"), h("2026-11-19", "Day before"), h("2026-11-18", "Too early"), h("2026-11-21", "Too late"), h("2026-11-20", "probe report")];
    expect(headlinesFor("2026-11-20", items).map((x) => x.title)).toEqual(["Probe report", "Day before"]);
  });
});

test("registers price, headline, calendar and primary disclosure tools", () => {
  const names: string[] = [];
  newsExtension({ registerTool: (t: any) => names.push(t.name) } as any);
  expect(names).toEqual(["nw_moves", "nw_headlines", "nw_calendar", "nw_disclosures"]);
});

describe.skipIf(!LIVE)("live (TA_LIVE=1)", () => {
  const tools: Record<string, any> = {};
  newsExtension({ registerTool: (t: any) => (tools[t.name] = t) } as any);
  const run = async (name: string, params: any) => (await tools[name].execute("x", params)).content[0].text as string;

  test("nw_moves NVDA lists dated moves with headlines", async () => {
    const t = await run("nw_moves", { symbol: "NVDA", top: 2 });
    expect(t).toMatch(/\*\*\d{4}-\d{2}-\d{2}\*\*：收盘/);
    expect(t).toContain("ATR");
  }, 60_000);

  test("nw_headlines BTCUSDT returns headlines", async () => {
    expect(await run("nw_headlines", { symbol: "BTCUSDT", count: 3 })).toContain("最新新闻：BTC-USD");
  }, 30_000);

  test("nw_calendar NVDA has earnings reactions", async () => {
    expect(await run("nw_calendar", { symbol: "NVDA" })).toContain("涨跌 ÷ ATR");
  }, 30_000);
});

describe("company names for news search", () => {
  test("legal suffixes, share classes and PBC are dropped", () => {
    expect(companyName("Anthropic, PBC Class A Common Stock")).toBe("Anthropic");
    expect(companyName("Space Exploration Technologies Corp.")).toBe("Space Exploration Technologies");
    expect(companyName("Alphabet Inc. Class A")).toBe("Alphabet");
  });
  test("the name the media use is searched too", () => {
    expect(nameQuery("SPCX", "Space Exploration Technologies Corp.")).toBe('("Space Exploration Technologies" OR "SpaceX")');
    expect(searchName("ANT", false, "Anthropic, PBC Class A Common Stock")).toBe('"Anthropic" stock');
    expect(searchName("GOOGL", false, "Alphabet Inc.")).toBe('("Alphabet" OR "Google") stock');
  });
});

describe("lock-up", () => {
  test("standard lock-up is 180 days after the IPO", () => {
    expect(lockup("2026-11-19", "2026-12-09")).toEqual({ standard: "2027-05-18", daysTo: 160, listedDays: 20 });
    expect(lockup("2026-06-12", "2026-12-10").daysTo).toBe(-1);
  });
});

describe.skipIf(!LIVE)("live: new listings (TA_LIVE=1)", () => {
  test("a recent IPO gets the lock-up block with dated headlines; an old stock does not", async () => {
    const tools: any[] = [];
    newsExtension({ registerTool: (t: any) => tools.push(t) } as any);
    const cal = async (symbol: string) => (await tools.find((t) => t.name === "nw_calendar").execute("t", { symbol })).content[0].text as string;
    const ant = await cal("ANT");
    expect(ant).toContain("新股与解禁");
    expect(ant).toContain("上市日：2026-11-19");
    expect(ant).toMatch(/\d{4}-\d{2}-\d{2} · .+ · .*[Ll]ock-?up/);
    expect(await cal("NVDA")).not.toContain("新股与解禁");
  }, 120_000);
});
