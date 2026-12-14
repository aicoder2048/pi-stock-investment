import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import marketDataExtension, { dataKey, formatStatus, getDaily, updateTargets, isStale, lastClosedDate, merge, parseCsv, toCsv, trim, windowStart, withLock, type FetchFns, type Row } from "./market-data";

const LIVE = !!process.env.TA_LIVE;
const DAY = 86_400_000;

/** One row per calendar day from `from` (inclusive) for `n` days; close = base + index. */
function days(from: string, n: number, base = 100, scale = 1): Row[] {
  return Array.from({ length: n }, (_, i) => {
    const date = new Date(Date.parse(from + "T00:00:00Z") + i * DAY).toISOString().slice(0, 10);
    const c = (base + i) * scale;
    return { date, o: c, h: c + 1, l: c - 1, c, adj: c, v: 10 };
  });
}

function tmp() {
  return mkdtempSync(join(tmpdir(), "md-test-"));
}

test("registers /atw:data and its alias and points empty databases to /atw:data update", () => {
  const commands: string[] = [];
  marketDataExtension({
    registerCommand(name, _command) { commands.push(name); },
    on(_event, _handler) {},
  } as ExtensionAPI);
  expect(commands).toEqual(["atw:data", "data"]);
  expect(formatStatus([])).toContain("/atw:data update");
});

describe("symbols", () => {
  test("crypto goes to Binance pairs, the rest to Yahoo", () => {
    expect(dataKey("btcusdt")).toEqual({ key: "BTCUSDT", source: "binance", symbol: "BTCUSDT" });
    expect(dataKey("BTC-USD")).toEqual({ key: "BTCUSDT", source: "binance", symbol: "BTCUSDT" });
    expect(dataKey("VIX")).toEqual({ key: "VIX", source: "yahoo", symbol: "^VIX" });
    expect(dataKey("^VIX").key).toBe("VIX");
    expect(dataKey("BRK.B")).toEqual({ key: "BRK-B", source: "yahoo", symbol: "BRK-B" });
    expect(dataKey("0700.HK").key).toBe("0700.HK");
    expect(() => dataKey("")).toThrow();
    expect(() => dataKey("a b")).toThrow("代码无效");
  });
});

describe("CSV and window", () => {
  test("round trip", () => {
    const rows = days("2026-01-01", 3);
    expect(parseCsv(toCsv(rows))).toEqual(rows);
    expect(() => parseCsv("x,y\n1,2")).toThrow("表头");
  });

  test("keeps exactly the last 10 years", () => {
    expect(windowStart("2026-12-09")).toBe("2016-12-09");
    const kept = trim(days("2016-12-01", 20), "2026-12-09");
    expect(kept[0].date).toBe("2016-12-09");
  });
});

describe("merge", () => {
  test("appends new days; fresh rows win on the same date", () => {
    const m = merge(days("2026-01-01", 10), days("2026-01-08", 5, 107));
    expect(m.adjusted).toBe(false);
    expect(m.rows).toHaveLength(12);
    expect(m.rows.map((r) => r.date)).toEqual([...new Set(m.rows.map((r) => r.date))]);
  });

  test("a split re-scales history: the overlap no longer matches → adjusted", () => {
    const stored = days("2026-01-01", 10);
    const afterSplit = days("2026-01-08", 5, 107, 0.1);
    expect(merge(stored, afterSplit).adjusted).toBe(true);
  });

  test("a dividend changes only the adjusted close → adjusted", () => {
    const fresh = days("2026-01-08", 5, 107).map((r) => ({ ...r, adj: r.adj * 0.99 }));
    expect(merge(days("2026-01-01", 10), fresh).adjusted).toBe(true);
  });

  test("rounding noise is not an adjustment", () => {
    const fresh = days("2026-01-08", 5, 107).map((r) => ({ ...r, c: r.c * 1.0005 }));
    expect(merge(days("2026-01-01", 10), fresh).adjusted).toBe(false);
  });
});

describe("latest closed bar", () => {
  const ny = "America/New_York";
  test("stocks: today after 16:30 local, before that the previous weekday; weekends roll back", () => {
    expect(lastClosedDate("yahoo", ny, Date.parse("2026-12-09T22:00:00Z"))).toBe("2026-12-09"); // Wed 17:00 ET
    expect(lastClosedDate("yahoo", ny, Date.parse("2026-12-09T15:00:00Z"))).toBe("2026-12-08"); // Wed 10:00 ET
    expect(lastClosedDate("yahoo", ny, Date.parse("2026-12-07T15:00:00Z"))).toBe("2026-12-04"); // Mon 10:00 ET → Fri
    expect(lastClosedDate("yahoo", ny, Date.parse("2026-12-06T15:00:00Z"))).toBe("2026-12-04"); // Sunday → Fri
  });

  test("crypto: yesterday UTC", () => {
    expect(lastClosedDate("binance", undefined, Date.parse("2026-12-09T00:30:00Z"))).toBe("2026-12-08");
  });

  test("stale only when a closed bar is missing and not checked in the last 6 hours", () => {
    const meta = { source: "binance" as const, symbol: "BTCUSDT" };
    const now = Date.parse("2026-12-09T12:00:00Z");
    expect(isStale(days("2026-12-01", 8), meta, 0, now)).toBe(false); // ends 2026-12-08
    expect(isStale(days("2026-12-01", 7), meta, 0, now)).toBe(true);
    expect(isStale(days("2026-12-01", 7), meta, now - 3_600_000, now)).toBe(false); // holiday-safe recheck window
    expect(isStale([], meta, now, now)).toBe(true);
  });
});

describe("getDaily (fake sources)", () => {
  const now = Date.parse("2026-12-09T12:00:00Z");
  function fakes(scale = { v: 1 }) {
    const calls: { kind: string; from: string }[] = [];
    // 6 years of daily bars ending yesterday; `scale.v` lets a test simulate a split
    // closed bars only: through yesterday (UTC) relative to the `now` the caller passes
    const all = (at: number) => days("2015-12-01", Math.floor((at - Date.parse("2015-12-01")) / DAY), 100, scale.v);
    const f: FetchFns = {
      binance: async (_p, start, at = now) => {
        calls.push({ kind: "binance", from: new Date(start).toISOString().slice(0, 10) });
        return all(at).filter((r) => Date.parse(r.date) >= start);
      },
      yahoo: async (_s, start, at = now) => {
        calls.push({ kind: "yahoo", from: new Date(start).toISOString().slice(0, 10) });
        return { rows: all(at).filter((r) => Date.parse(r.date) >= start), meta: { name: "Fake Inc.", tz: "UTC" } };
      },
    };
    return { f, calls };
  }

  test("first call downloads 10 years and writes the CSV; a fresh file is not fetched again", async () => {
    const root = tmp();
    try {
      const { f, calls } = fakes();
      const d = await getDaily("BTC-USD", { root, now, fetch: f });
      expect(d.updated).toBe("full");
      expect(d.rows[0].date).toBe("2016-12-09");
      expect(d.rows.at(-1)!.date).toBe("2026-12-08");
      expect(d.complete).toBe(false);
      expect(existsSync(join(root, "data", "BTCUSDT.csv"))).toBe(true);
      expect(calls).toEqual([{ kind: "binance", from: "2016-12-09" }]);
      const again = await getDaily("BTCUSDT", { root, now, fetch: f });
      expect(again.updated).toBe("none");
      expect(calls).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("later: fetches only the last weeks, appends, and rolls old rows off", async () => {
    const root = tmp();
    try {
      const { f, calls } = fakes();
      await getDaily("BTCUSDT", { root, now, fetch: f });
      const later = now + 3 * DAY;
      const d = await getDaily("BTCUSDT", { root, now: later, fetch: f });
      expect(d.updated).toBe("appended");
      expect(d.rows.at(-1)!.date).toBe("2026-12-11");
      expect(d.rows[0].date).toBe("2016-12-12");
      expect(calls[1].from).toBe("2026-11-17"); // 21 days before the last stored bar
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a split detected in the overlap triggers a full re-download", async () => {
    const root = tmp();
    try {
      const scale = { v: 1 };
      const { f, calls } = fakes(scale);
      await getDaily("NVDA", { root, now, fetch: f });
      scale.v = 0.1;
      const d = await getDaily("NVDA", { root, now: now + DAY, fetch: f });
      expect(d.updated).toBe("full");
      expect(calls.map((c) => c.from)).toEqual(["2016-12-09", "2026-11-17", "2016-12-10"]);
      const day = (Date.parse("2016-12-10") - Date.parse("2015-12-01")) / DAY;
      expect(d.rows[0].c).toBeCloseTo((100 + day) * 0.1, 6); // whole file on the new scale
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a file downloaded with the old 5-year window is downloaded again in full", async () => {
    const root = tmp();
    try {
      const { f, calls } = fakes();
      const { mkdirSync, writeFileSync } = await import("node:fs");
      mkdirSync(join(root, "data"), { recursive: true });
      writeFileSync(join(root, "data", "BTCUSDT.csv"), toCsv(days("2021-12-09", 1826))); // 5 years, up to date
      const d = await getDaily("BTCUSDT", { root, now, fetch: f });
      expect(d.updated).toBe("full");
      expect(d.rows[0].date).toBe("2016-12-09");
      expect(calls).toEqual([{ kind: "binance", from: "2016-12-09" }]);
      expect((await getDaily("BTCUSDT", { root, now, fetch: f })).updated).toBe("none"); // years recorded: not again
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a young symbol keeps its whole history and is marked complete", async () => {
    const root = tmp();
    try {
      const f: FetchFns = { binance: async () => [], yahoo: async () => ({ rows: days("2025-03-01", 100), meta: { tz: "UTC" } }) };
      const d = await getDaily("NEWCO", { root, now, fetch: f });
      expect(d.complete).toBe(true);
      expect(d.rows).toHaveLength(100);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an unknown symbol fails without writing a file", async () => {
    const root = tmp();
    try {
      const f: FetchFns = { binance: async () => [], yahoo: async () => ({ rows: [], meta: {} }) };
      await expect(getDaily("ZZZZQ", { root, now, fetch: f })).rejects.toThrow("没有拿到");
      expect(existsSync(join(root, "data", "ZZZZQ.csv"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("parallel callers download once (lock + re-check)", async () => {
    const root = tmp();
    try {
      const { f, calls } = fakes();
      const slow: FetchFns = { ...f, binance: async (...a) => (await new Promise((r) => setTimeout(r, 100)), f.binance(...a)) };
      const ds = await Promise.all([1, 2, 3, 4].map(() => getDaily("BTCUSDT", { root, now, fetch: slow })));
      expect(calls).toHaveLength(1);
      expect(ds.every((d) => d.rows.length === ds[0].rows.length)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("withLock runs one at a time", async () => {
  const root = tmp();
  try {
    const order: string[] = [];
    const job = (id: string) => withLock(root, "X", async () => (order.push(`${id}+`), await new Promise((r) => setTimeout(r, 50)), order.push(`${id}-`)));
    await Promise.all([job("a"), job("b")]);
    expect(order).toEqual(order[0] === "a+" ? ["a+", "a-", "b+", "b-"] : ["b+", "b-", "a+", "a-"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe.skipIf(!LIVE)("live (TA_LIVE=1)", () => {
  test("NVDA and BTCUSDT: 10 years (BTC: since Binance listing), then an update that changes nothing", async () => {
    const root = tmp();
    try {
      for (const s of ["NVDA", "BTCUSDT"]) {
        const d = await getDaily(s, { root });
        expect(d.rows.length).toBeGreaterThan(2500);
        expect(d.rows[0].date >= windowStart(new Date().toISOString().slice(0, 10))).toBe(true);
        const again = await getDaily(s, { root, force: true });
        expect(again.updated).toBe("none");
        expect(again.rows).toEqual(d.rows);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

test("tools read daily bars from data/ without going online when the file is fresh", async () => {
  const { loadSeries } = await import("./ta");
  const { ROOT, lastClosedDate } = await import("./market-data");
  const { writeFileSync, unlinkSync, mkdirSync } = await import("node:fs");
  const last = lastClosedDate("yahoo", "America/New_York", Date.now());
  const rows = days(new Date(Date.parse(last) - 99 * DAY).toISOString().slice(0, 10), 100);
  const { YEARS } = await import("./market-data");
  const path = join(ROOT, "data", "ZZTEST.csv");
  const meta = join(ROOT, "data", ".meta", "ZZTEST.json");
  mkdirSync(join(ROOT, "data", ".meta"), { recursive: true });
  writeFileSync(path, toCsv(rows));
  writeFileSync(meta, JSON.stringify({ source: "yahoo", symbol: "ZZTEST", years: YEARS }));
  try {
    const s = await loadSeries({ symbol: "ZZTEST", interval: "1d", limit: 60 }, ROOT);
    expect(s.note).toContain("data/");
    expect(s.bars).toHaveLength(60);
    expect(s.bars.at(-1)!.c).toBe(rows.at(-1)!.c);
  } finally {
    unlinkSync(path);
    unlinkSync(meta);
  }
});

describe("what an update covers", () => {
  test("nothing → tracked; all → tracked + every CSV; names → just those, invalid listed", async () => {
    const root = tmp();
    try {
      const { mkdirSync, writeFileSync } = await import("node:fs");
      mkdirSync(join(root, "data"), { recursive: true });
      writeFileSync(join(root, "data", "AAPL.csv"), toCsv(days("2026-01-01", 2)));
      writeFileSync(join(root, "data", "BTCUSDT.csv"), toCsv(days("2026-01-01", 2)));
      writeFileSync(join(root, "ticker.json"), JSON.stringify({ watchlist: ["META"] }));
      const tracked = updateTargets("", root);
      expect(tracked.symbols).toContain("META");
      expect(tracked.symbols).not.toContain("AAPL");
      const all = updateTargets("all", root);
      expect(all.symbols).toContain("AAPL");
      expect(all.symbols.filter((s) => dataKey(s).key === "BTCUSDT")).toHaveLength(1); // BTC-USD and BTCUSDT are one file
      expect(updateTargets("NVDA, aapl  btc-usd a$b", root)).toEqual({ symbols: ["NVDA", "aapl", "btc-usd"], scope: "指定的代码", bad: ["a$b"] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
