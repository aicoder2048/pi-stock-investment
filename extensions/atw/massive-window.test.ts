import { expect, test } from "bun:test";
import { massiveWindow } from "./massive-window";
import type { Reader } from "./disclosures";

const cutoff = "2026-12-11";
const sessions = [
  "11-12", "11-13", "11-16", "11-17", "11-18", "11-19", "11-20", "11-23", "11-24", "11-25", "11-27",
  "11-30", "12-01", "12-02", "12-03", "12-04", "12-07", "12-08", "12-09", "12-10", "12-11",
].map((d) => "2026-" + d);
const key = "fake-token";
const signal = new AbortController().signal;

function feed(ticker: string) {
  const price = ticker === "SPY" ? 600 : 300;
  const results = sessions.map((day, i) => ({
    t: Date.parse(day + "T02:00Z"),
    o: price + i, h: price + i + 1, l: price + i - 1, c: price + i,
  }));
  return { status: "OK", ticker, adjusted: false, results, resultsCount: results.length };
}

function fixture(edit?: (body: ReturnType<typeof feed>) => void, last = {}): Reader {
  return async (url) => {
    const ticker = url.includes("/SPY/") ? "SPY" : "BRK.B";
    if (url.includes("open-close")) {
      return Response.json({ status: "OK", symbol: ticker, from: cutoff, close: ticker === "SPY" ? 620 : 320, ...last });
    }
    const body = feed(ticker);
    if (ticker === "SPY") edit?.(body);
    return Response.json(body);
  };
}

test("Massive matches both unadjusted series to 21 US trading dates and each dated close", async () => {
  const requests: string[] = [];
  const read = fixture();
  const result = await massiveWindow("BRK-B", cutoff, signal, key, async (url, init) => {
    requests.push(url);
    expect(init.headers).toEqual({ Authorization: "Bearer " + key });
    expect(init.redirect).toBe("error");
    expect(init.signal).toBe(signal);
    return read(url, init);
  });
  expect(requests).toHaveLength(4);
  for (const symbol of ["SPY", "BRK.B"]) {
    expect(requests.some((url) => url.includes("/aggs/ticker/" + symbol + "/range/1/day/2026-11-12/" + cutoff))).toBe(true);
    expect(requests.some((url) => url.includes("/open-close/" + symbol + "/" + cutoff))).toBe(true);
  }
  expect(requests.every((url) => !url.includes(key) && new URL(url).searchParams.get("adjusted") === "false")).toBe(true);
  if ("error" in result) throw Error(result.error);
  expect(result.stock.map((b) => b.date)).toEqual(sessions);
  expect(result.spy.map((b) => b.date)).toEqual(sessions);
  expect(result.stock.at(-1)).toEqual({ date: cutoff, o: 320, h: 321, l: 319, c: 320 });
  expect(result.spy.at(-1)?.c).toBe(620);
});

test("reject wrong ticker, adjusted prices, invalid dates, gaps, malformed OHLC and split-like moves in either feed", async () => {
  const changes: ((body: ReturnType<typeof feed>) => void)[] = [
    (b) => b.ticker = "OTHER",
    (b) => b.adjusted = true,
    (b) => b.status = "ERROR",
    (b) => b.results.pop(),
    (b) => b.results[5].t = b.results[6].t,
    (b) => b.results[10].t = Date.parse("2026-11-26T02:00Z"),
    (b) => b.results[1].l = 0,
    (b) => b.results[1].o = b.results[1].l - 1,
    (b) => b.results[1].c = b.results[1].h + 1,
    (b) => Object.assign(b.results[1], { o: 30, c: 30, l: 28, h: 32 }),
  ];
  for (const edit of changes)
    expect(await massiveWindow("BRK-B", cutoff, signal, key, fixture(edit))).toHaveProperty("error");
  for (const last of [{ from: "2026-12-10" }, { close: 320 }, { adjusted: true }, { symbol: "OTHER" }, { status: "NOT_FOUND" }])
    expect(await massiveWindow("BRK-B", cutoff, signal, key, fixture(undefined, last))).toHaveProperty("error");
});

test("invalid inputs and missing credentials never fetch, network errors do not expose tokens", async () => {
  let calls = 0;
  const fail = async () => { calls++; throw Error("Bearer " + key); };
  for (const [ticker, day, token] of [["SPY", cutoff, ""], ["../SPY", cutoff, key], ["AAPL", "2026-11-26", key], ["META", "2026-02-30", key]])
    expect(await massiveWindow(ticker, day, signal, token, fail)).toHaveProperty("error");
  expect(calls).toBe(0);
  for (const code of [401, 403, 429]) {
    const result = await massiveWindow("META", cutoff, signal, key, async () => Response.json({ error: key }, { status: code }));
    expect(JSON.stringify(result)).toContain(String(code));
    expect(JSON.stringify(result)).not.toContain(key);
  }
  expect(JSON.stringify(await massiveWindow("META", cutoff, signal, key, fail))).not.toContain(key);
});

test("SPY as the target only requires one series and an aborted request cannot return prices", async () => {
  const read = fixture();
  let calls = 0;
  const result = await massiveWindow("SPY", cutoff, signal, key, async (url, init) => {
    calls++;
    return read(url, init);
  });
  expect(calls).toBe(2);
  if ("error" in result) throw Error(result.error);
  expect(result.stock).toEqual(result.spy);
  const cancelled = await massiveWindow("SPY", cutoff, AbortSignal.abort(Error(key)), key, read);
  expect(cancelled).toHaveProperty("error");
  expect(JSON.stringify(cancelled)).not.toContain(key);
});
