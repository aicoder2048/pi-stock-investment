import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { dayCsv, occRoot, parseOcc, pcStats, reduceDay, signGet, storedDays, syncVolume, volumeSeries, type PcDay } from "./options-volume";
import { updateTargets } from "./market-data";
import { pcSection } from "./sentiment";

const CREDS = { accessKey: "AKIDSECRETTEST", secretKey: "VERYSECRETKEY123" };

describe("parsing", () => {
  test("OCC tickers → underlying and type", () => {
    expect(parseOcc("O:NVDA261218C00135000")).toEqual({ root: "NVDA", type: "C" });
    expect(parseOcc("O:BRKB270115P00500000")).toEqual({ root: "BRKB", type: "P" });
    expect(parseOcc("O:NVDA1261218C00135000")).toEqual({ root: "NVDA1", type: "C" }); // adjusted contract kept apart
    expect(parseOcc("NVDA")).toBeUndefined();
    expect(occRoot("BRK-B")).toBe("BRKB");
  });
  test("a day file reduces to call / put volume per underlying", () => {
    const csv = "ticker,volume,open,close\nO:A261218C00150000,3,1,1\nO:A261218P00150000,2,1,1\nO:A270115C00160000,5,1,1\nO:SPY261218P00700000,7,1,1\nbad,9,1,1\n";
    expect(dayCsv(reduceDay(csv))).toBe("underlying,call,put\nA,8,2\nSPY,0,7\n");
  });
});

describe("put/call statistics", () => {
  const series = (n: number, put: (i: number) => number): PcDay[] =>
    Array.from({ length: n }, (_, i) => ({ date: new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString().slice(0, 10), call: 100, put: put(i) }));
  test("5-day ratio, percentile against the year, activity", () => {
    const st = pcStats(series(100, (i) => (i === 99 ? 300 : 50)))!;
    expect(st.latest.ratio).toBe(3);
    expect(st.ratio5).toBeCloseTo((50 * 4 + 300) / 500, 6);
    expect(st.percentile5).toBeCloseTo(95 / 96, 6); // every other 5-day window is 0.5
    expect(st.activity).toBeCloseTo(400 / 150, 6);
  });
  test("too short: nothing", () => {
    expect(pcStats(series(3, () => 50))).toBeUndefined();
  });
});

describe("S3 signing and sync (fake)", () => {
  test("signature headers never put the secret in the URL", () => {
    const { url, headers } = signGet("us_options_opra/day_aggs_v1/2026/12/2026-12-08.csv.gz", {}, CREDS, new Date("2026-12-09T00:00:00Z"));
    expect(url).toBe("https://files.massive.com/flatfiles/us_options_opra/day_aggs_v1/2026/12/2026-12-08.csv.gz");
    expect(headers.Authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDSECRETTEST\/20261209\/us-east-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
    expect(JSON.stringify(headers)).not.toContain(CREDS.secretKey);
  });
  test("lists, downloads missing days newest first, stores reduced files; errors carry no secrets", async () => {
    const root = mkdtempSync(join(tmpdir(), "ov-"));
    try {
      const f = async (url: string) => {
        const u = new URL(url);
        if (u.searchParams.get("list-type"))
          return new Response(`<x><Key>us_options_opra/day_aggs_v1/2026/12/2026-12-07.csv.gz</Key><Key>us_options_opra/day_aggs_v1/2026/12/2026-12-08.csv.gz</Key></x>`);
        return new Response(gzipSync(`ticker,volume\nO:ZZT261218C00010000,4,\nO:ZZT261218P00010000,1,\n`));
      };
      const r = await syncVolume({ root, creds: CREDS, fetch: f as any, today: "2026-12-09", days: 20, maxDownloads: 1 });
      expect(r.downloaded).toEqual(["2026-12-08"]);
      expect(r.missing).toEqual(["2026-12-07"]);
      expect(storedDays(root)).toEqual(["2026-12-08"]);
      expect(volumeSeries("ZZT", root)).toEqual([{ date: "2026-12-08", call: 4, put: 1 }]);
      // a tool only adds days after the latest stored one, never backfills
      expect((await syncVolume({ root, creds: CREDS, fetch: f as any, today: "2026-12-09", days: 20, newOnly: true })).downloaded).toEqual([]);
      expect(updateTargets("all", root).symbols.map((s) => s.toUpperCase())).not.toContain("OPTIONS-VOLUME");
      const bad = async () => new Response("denied", { status: 403 });
      const err = (await syncVolume({ root, creds: CREDS, fetch: bad as any, today: "2026-12-09" }).catch((e) => e)) as Error;
      expect(err.message).toContain("403");
      expect(err.message).not.toContain(CREDS.accessKey);
      expect(err.message).not.toContain(CREDS.secretKey);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("sf_options put/call history section: optional, friendly, never blocking", () => {
  const keys = { MASSIVE_S3_ACCESS_KEY: "a", MASSIVE_S3_SECRET_KEY: "b" };
  const year: PcDay[] = Array.from({ length: 120 }, (_, i) => ({ date: `d${i}`, call: 100, put: 60 + (i % 7) }));
  const days = () => Array.from({ length: 120 }, (_, i) => `d${i}`);
  test("no keys: a short note, not a warning", async () => {
    const t = await pcSection("SPY", () => { throw new Error("must not load"); }, async () => { throw new Error("must not sync"); }, {}, () => []);
    expect(t).toContain("未启用");
    expect(t).not.toMatch(/⚠️|失败|错误/);
  });
  test("keys but no history yet: how to download it once", async () => {
    expect(await pcSection("SPY", () => [], async () => {}, keys, () => [])).toContain("just options-volume");
  });
  test("sync fails: uses local data and says so in passing", async () => {
    const t = await pcSection("SPY", () => year, async () => { throw new Error("HTTP 500"); }, keys, days);
    expect(t).toContain("这次没有补到最新的一天：HTTP 500");
    expect(t).toContain("百分位");
  });
  test("symbol without options", async () => {
    expect(await pcSection("ZZZ", () => [], async () => {}, keys, days)).toContain("没有 ZZZ 的期权成交");
  });
});
