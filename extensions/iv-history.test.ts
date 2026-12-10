import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bsPrice, impliedVol, ivHistory, ivStats, parseCsv, pickExpiry, thirdFriday, toCsv, type IvRow } from "./iv-history";
import { updateTargets } from "./market-data";
import { ivSection } from "./sentiment";

const KEY = "SECRET_TEST_KEY_123";

describe("Black-Scholes", () => {
  test("implied volatility inverts the price", () => {
    for (const type of ["call", "put"] as const) {
      const p = bsPrice(type, 100, 105, 30 / 365, 0.42);
      expect(impliedVol(type, p, 100, 105, 30 / 365)).toBeCloseTo(0.42, 4);
    }
  });
  test("a price below intrinsic value has no implied volatility", () => {
    expect(impliedVol("call", 1, 120, 100, 30 / 365)).toBeNaN();
  });
});

describe("expiry and strike choice", () => {
  test("third Friday", () => {
    expect(thirdFriday("2027-01")).toBe("2027-01-15");
    expect(thirdFriday("2026-12")).toBe("2026-12-18");
  });
  test("the expiry closest to 30 days, at least 14 days out", () => {
    expect(pickExpiry("2026-12-09", ["2026-12-18", "2027-01-15", "2027-02-19"])).toBe("2027-01-15");
    expect(pickExpiry("2026-12-09", ["2026-12-18"])).toBeUndefined();
  });
});

describe("IV rank", () => {
  const rows = (ivs: number[]): IvRow[] => ivs.map((iv, i) => ({ date: `2026-01-${String(i + 1).padStart(2, "0")}`, iv, expiry: "2026-02-20", strike: 100 }));
  test("rank and percentile of the latest day", () => {
    const st = ivStats(rows([0.2, 0.4, 0.3, 0.25]))!;
    expect(st.rank).toBeCloseTo(0.25, 6); // (0.25 − 0.2) / (0.4 − 0.2)
    expect(st.percentile).toBeCloseTo(0.25, 6); // one of four days lower
  });
  test("CSV round trip", () => {
    const r = rows([0.31234, 0.5]);
    expect(parseCsv(toCsv(r))).toEqual(r.map((x) => ({ ...x, iv: Number(x.iv.toFixed(5)) })));
  });
});

/** A tiny Massive: stock at 100, monthly expiry 2026-02-20, strikes 95–105; 102.5 listed but never traded. */
function fakeMassive(calls: string[]) {
  const bars = (days: string[], c: number) => ({ results: days.map((d) => ({ t: Date.parse(d + "T05:00:00Z"), c, v: 10 })) });
  const days = ["2026-01-20", "2026-01-21", "2026-01-22"];
  return async (url: string, init?: RequestInit) => {
    calls.push(url);
    expect((init?.headers as any).Authorization).toBe(`Bearer ${KEY}`);
    expect(url).not.toContain(KEY);
    const u = new URL(url);
    let body: any = { results: [] };
    if (u.pathname === "/v2/aggs/ticker/ZZT/range/1/day/2025-12-16/2026-01-23") body = { results: days.map((d) => ({ t: Date.parse(d + "T05:00:00Z"), c: 102.4 })) };
    else if (u.pathname.startsWith("/v3/reference/options/contracts") && u.searchParams.get("expiration_date") === "2026-02-20")
      body = { results: [95, 100, 102.5, 105].map((k) => ({ strike_price: k, expiration_date: "2026-02-20" })) };
    else if (u.pathname.includes("O:ZZT260220C00100000")) body = bars(days, bsPrice("call", 102.4, 100, 29 / 365, 0.4));
    else if (u.pathname.includes("O:ZZT260220P00100000")) body = bars(days, bsPrice("put", 102.4, 100, 29 / 365, 0.4));
    return new Response(JSON.stringify(body), { status: 200 });
  };
}

describe("IV history from Massive (fake)", () => {
  test("untraded nearest strike falls back to the next one; cache under data/iv", async () => {
    const root = mkdtempSync(join(tmpdir(), "iv-"));
    try {
      const calls: string[] = [];
      const rows = await ivHistory("ZZT", { root, key: KEY, fetch: fakeMassive(calls) as any, today: "2026-01-23", lookbackDays: 38 });
      expect(rows.map((r) => r.date)).toEqual(["2026-01-20", "2026-01-21", "2026-01-22"]);
      expect(rows.every((r) => r.strike === 100)).toBe(true); // 102.5 is nearest but never traded
      expect(rows[0].iv).toBeGreaterThan(0.3);
      expect(rows[0].iv).toBeLessThan(0.5);
      // the cache is not a ticker for /data update all
      writeFileSync(join(root, "ticker.json"), JSON.stringify({ watchlist: [] }));
      expect(updateTargets("all", root).symbols.map((s) => s.toUpperCase())).not.toContain("IV");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  test("no key: a clear message, no request", async () => {
    await expect(ivHistory("SPY", { key: "", fetch: (() => { throw new Error("no request expected"); }) as any })).rejects.toThrow(/POLYGON_API_KEY/);
  });
  test("an HTTP error never carries the key", async () => {
    const root = mkdtempSync(join(tmpdir(), "iv-"));
    try {
      const f = async () => new Response(JSON.stringify({ message: "not authorized" }), { status: 403 });
      const err = (await ivHistory("SPY", { root, key: KEY, fetch: f as any }).catch((e) => e)) as Error;
      expect(err.message).toContain("403");
      expect(err.message).not.toContain(KEY);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("sf_options IV section: optional, friendly, never blocking", () => {
  const rows = (n: number): IvRow[] => Array.from({ length: n }, (_, i) => ({ date: new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString().slice(0, 10), iv: 0.2 + (i % 10) / 100, expiry: "2026-12-18", strike: 100 }));
  test("without a key: a short note, not a warning", async () => {
    const t = await ivSection("SPY", undefined, async () => { throw new Error("must not load"); }, {});
    expect(t).toContain("未启用");
    expect(t).toContain("不影响");
    expect(t).not.toMatch(/⚠️|失败|错误/);
  });
  test("Massive fails or is slow: one line, the rest stands", async () => {
    expect(await ivSection("SPY", undefined, async () => { throw new Error("HTTP 500"); }, { POLYGON_API_KEY: "k" })).toContain("这次没有拿到（HTTP 500）");
    expect(await ivSection("SPY", undefined, () => new Promise(() => {}), { POLYGON_API_KEY: "k" }, 20)).toContain("超过 0 秒");
  });
  test("short history: no rank; enough history: rank and percentile", async () => {
    expect(await ivSection("ANT", undefined, async () => rows(10), { POLYGON_API_KEY: "k" })).toContain("历史不足");
    const full = await ivSection("SPY", undefined, async () => rows(200), { POLYGON_API_KEY: "k" });
    expect(full).toContain("IV Rank");
    expect(full).not.toContain("历史不足");
  });
});
