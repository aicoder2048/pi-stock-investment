import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import tickerExtension, {
  allSymbols,
  changePct,
  fetchQuote,
  holdingSymbols,
  label,
  loadSettings,
  MARKET,
  parseChart,
  parseSymbols,
  type Quote,
  readFutuCachedQuotes,
  renderTicker,
  saveSettings,
  tickerContent,
  toYahoo,
  usSession,
} from "./ticker";

const plain = { fg: (_c: any, t: string) => t };
const dir = mkdtempSync(join(tmpdir(), "ticker-test-"));

describe("symbols", () => {
  test("normalizes to Yahoo symbols", () => {
    expect(toYahoo("btcusdt")).toBe("BTC-USD");
    expect(toYahoo("VIX")).toBe("^VIX");
    expect(toYahoo("BRK.B")).toBe("BRK-B");
    expect(toYahoo("0700.HK")).toBe("0700.HK");
    expect(toYahoo("rm -rf")).toBeUndefined();
  });

  test("short labels", () => {
    expect(label("^VIX")).toBe("VIX");
    expect(label("BTC-USD")).toBe("BTC");
  });

  test("parses mixed separators and reports bad input", () => {
    expect(parseSymbols("META,TSLA nvda；AMZN、BRK.B $$$")).toEqual({ ok: ["META", "TSLA", "NVDA", "AMZN", "BRK-B"], bad: ["$$$"] });
  });

  test("order: market, crypto, watchlist, holdings, without duplicates", () => {
    const s = allSymbols({ enabled: true, watchlist: ["NVDA", "SPY"] }, ["AAPL", "NVDA", "BTC-USD"]);
    expect(s.slice(0, MARKET.length)).toEqual(MARKET);
    expect(s).toEqual([...MARKET, "BTC-USD", "ETH-USD", "NVDA", "AAPL"]);
  });

  test("holdings come from portfolio.json; a missing file means none", () => {
    const f = join(dir, "portfolio.json");
    writeFileSync(f, JSON.stringify({ positions: [{ symbol: "AAPL" }, { symbol: "BTCUSDT" }] }));
    expect(holdingSymbols(f)).toEqual(["AAPL", "BTC-USD"]);
    expect(holdingSymbols(join(dir, "nope.json"))).toEqual([]);
  });

  test("settings round-trip; a missing file gives defaults", () => {
    const f = join(dir, "ticker.json");
    expect(loadSettings(f)).toEqual({ enabled: true, watchlist: [] });
    saveSettings(f, { enabled: false, watchlist: ["NVDA"] });
    expect(loadSettings(f)).toEqual({ enabled: false, watchlist: ["NVDA"] });
    expect(JSON.parse(readFileSync(f, "utf8")).watchlist).toEqual(["NVDA"]);
  });
});

const q = (symbol: string, price: number, prevClose: number, extra: Partial<Quote> = {}): Quote => ({ symbol, price, prevClose, time: 0, type: "ETF", ...extra });

describe("quotes", () => {
  test("parses Yahoo chart meta", () => {
    const json = { chart: { result: [{ meta: { symbol: "SPY", regularMarketPrice: 716.94, chartPreviousClose: 724.36, regularMarketTime: 100, instrumentType: "ETF", currentTradingPeriod: { regular: { start: 50, end: 200 } } } }] } };
    expect(parseChart(json)).toEqual({ symbol: "SPY", price: 716.94, prevClose: 724.36, time: 100_000, type: "ETF", regular: { start: 50_000, end: 200_000 } });
  });

  test("rejects an empty result instead of showing zero", () => {
    expect(() => parseChart({ chart: { result: null, error: { description: "No data found" } } })).toThrow("No data found");
  });

  test("change versus previous close", () => {
    expect(changePct(q("SPY", 110, 100))).toBeCloseTo(10);
  });

  test("US session from SPY's trading period", () => {
    const spy = q("SPY", 1, 1, { regular: { start: 1000, end: 2000 }, time: 500 });
    expect(usSession(spy, 1500)).toBe("盘中");
    expect(usSession(spy, 800)).toBe("盘前");
    expect(usSession({ ...spy, time: 1999 }, 2500)).toBe("已收盘");
    expect(usSession(undefined, 0)).toBe("");
  });
});

describe("rendering", () => {
  const quotes = new Map([
    ["SPY", q("SPY", 716.94, 724.36)],
    ["^VIX", q("^VIX", 21.93, 21.83, { type: "INDEX" })],
    ["BTC-USD", q("BTC-USD", 49780.26, 47294.38)],
  ]);
  const content = tickerContent(["SPY", "^VIX", "BTC-USD", "NOPE"], quotes, new Map([["NOPE", "代码不存在"]]), plain, 0);

  test("shows price and signed change; missing quotes are not shown as zero", () => {
    expect(content).toContain("SPY 716.94 −1.02%");
    expect(content).toContain("VIX 21.93 +0.46%");
    expect(content).toContain("BTC 49,780 +5.26%");
    expect(content).toContain("NOPE 无报价");
    expect(content).toContain("Yahoo（可能延迟）");
  });

  test("fits any width, also while scrolling", () => {
    for (const width of [5, 20, 60, 100, 300])
      for (const offset of [0, 7, 133]) {
        const r = renderTicker(content, width, offset, plain);
        expect(visibleWidth(r.line)).toBeLessThanOrEqual(width);
      }
  });

  test("static when it fits, scrolls when it does not", () => {
    expect(renderTicker(content, 300, 0, plain).scrolling).toBe(false);
    const a = renderTicker(content, 60, 0, plain);
    const b = renderTicker(content, 60, 1, plain);
    expect(a.scrolling).toBe(true);
    expect(stripTerminalSequences(a.line)).not.toBe(stripTerminalSequences(b.line));
  });
});

describe("registration", () => {
  test("one command, /ticker; no tools for the model", () => {
    const commands: string[] = [];
    const tools: string[] = [];
    tickerExtension({ registerCommand: (n: string) => commands.push(n), registerTool: (t: any) => tools.push(t.name), on() {} } as any);
    expect(commands).toEqual(["ticker"]);
    expect(tools).toEqual([]);
  });
});

describe("Futu HK symbols and local quote cache", () => {
  test("normalizes HK symbols to Yahoo format", () => {
    expect(toYahoo("00700")).toBe("0700.HK");
    expect(toYahoo("HK.00700")).toBe("0700.HK");
    expect(toYahoo("HK.09988")).toBe("9988.HK");
    expect(toYahoo("US.NVDA")).toBe("NVDA");
  });

  test("reads fresh cached quotes when OpenD is online and ignores when offline", () => {
    const cacheRoot = mkdtempSync(join(tmpdir(), "futu-ticker-cache-"));
    const rpcDir = join(cacheRoot, "futu_rpc");
    mkdirSync(rpcDir, { recursive: true });
    const nowSec = Math.floor(Date.now() / 1000);
    writeFileSync(join(cacheRoot, "futu_capabilities.json"), JSON.stringify({ connected: true }));
    writeFileSync(
      join(rpcDir, "snap1.json"),
      JSON.stringify({
        key: 'get_market_snapshot:{"codes":["HK.00700"]}',
        stored_at: nowSec,
        data: [{ code: "HK.00700", last_price: 412.4, prev_close_price: 405.0 }],
      }),
    );

    const onlineQuotes = readFutuCachedQuotes(cacheRoot, nowSec * 1000 + 5000);
    expect(onlineQuotes.get("0700.HK")?.price).toBe(412.4);
    expect(onlineQuotes.get("0700.HK")?.prevClose).toBe(405.0);

    // Offline -> returns empty map
    writeFileSync(join(cacheRoot, "futu_capabilities.json"), JSON.stringify({ connected: false }));
    expect(readFutuCachedQuotes(cacheRoot, nowSec * 1000 + 5000).size).toBe(0);
  });
});

describe.skipIf(!process.env.TA_LIVE)("live Yahoo", () => {
  test("SPY, ^VIX and BTC-USD quote", async () => {
    for (const s of ["SPY", "^VIX", "BTC-USD"]) {
      const r = await fetchQuote(s);
      expect(r.price).toBeGreaterThan(0);
      expect(r.prevClose).toBeGreaterThan(0);
    }
  });
  test("an unknown symbol fails clearly", async () => {
    await expect(fetchQuote("ZZZZQQQ")).rejects.toThrow();
  });
});
