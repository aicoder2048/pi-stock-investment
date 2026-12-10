/**
 * options-volume.ts — daily call / put option volume for every US underlying, from Massive
 * Flat Files (S3), for "is today's put/call ratio high or low for this stock?".
 *
 * Optional: needs MASSIVE_S3_ACCESS_KEY / MASSIVE_S3_SECRET_KEY (a Massive options plan).
 * Massive has no open-interest history, so the history is of volume, not open interest.
 *
 * Each trading day's file (us_options_opra/day_aggs_v1/YYYY/MM/YYYY-MM-DD.csv.gz, ~3.5 MB,
 * every contract) is reduced to one line per underlying (underlying,call,put) and kept as
 * data/options-volume/YYYY-MM-DD.csv (~110 KB); the original is not stored. A year of history
 * is ~1 GB to download once (`just options-volume`); after that a day is one file.
 *
 * Plain fetch + node:crypto (S3 Signature V4) + node:zlib: runs under pi (Node) and bun.
 */
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { dataDir, ROOT } from "./market-data";

const ENDPOINT = "https://files.massive.com";
const BUCKET = "flatfiles";
const PREFIX = "us_options_opra/day_aggs_v1";
export const MIN_DAYS_FOR_HISTORY = 60;

// ============================================================================
// Pure helpers (exported for tests)
// ============================================================================

/** O:NVDA261218C00135000 → { root: "NVDA", type: "C" }; adjusted roots keep their digit (NVDA1). */
export function parseOcc(ticker: string): { root: string; type: "C" | "P" } | undefined {
  const m = ticker.match(/^O:(.+?)\d{6}([CP])\d{8}$/);
  return m ? { root: m[1], type: m[2] as "C" | "P" } : undefined;
}

/** A day_aggs CSV (ticker,volume,...) → call and put volume per underlying. */
export function reduceDay(csv: string): Map<string, { call: number; put: number }> {
  const out = new Map<string, { call: number; put: number }>();
  const lines = csv.split("\n");
  const head = lines[0].split(",");
  const iT = head.indexOf("ticker");
  const iV = head.indexOf("volume");
  if (iT < 0 || iV < 0) throw new Error("期权日线文件格式变了：找不到 ticker / volume 列");
  for (let i = 1; i < lines.length; i++) {
    const f = lines[i].split(",");
    const o = f[iT] ? parseOcc(f[iT]) : undefined;
    const v = Number(f[iV]);
    if (!o || !(v > 0)) continue;
    const row = out.get(o.root) ?? { call: 0, put: 0 };
    if (o.type === "C") row.call += v;
    else row.put += v;
    out.set(o.root, row);
  }
  return out;
}

export function dayCsv(m: Map<string, { call: number; put: number }>): string {
  return ["underlying,call,put", ...[...m].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k},${v.call},${v.put}`)].join("\n") + "\n";
}

export interface PcDay {
  date: string;
  call: number;
  put: number;
}

export interface PcStats {
  latest: PcDay & { ratio: number };
  ratio5: number; // 5-day put / call (summed volumes)
  days: number;
  from: string;
  percentile5: number; // share of days whose 5-day ratio is lower, 0–1
  median5: number;
  activity: number; // latest total volume ÷ median daily total volume
}

export function pcStats(series: PcDay[], window = 252): PcStats | undefined {
  const s = series.filter((d) => d.call + d.put > 0).slice(-window);
  if (s.length < 5) return undefined;
  const r5 = s.map((_, i) => {
    if (i < 4) return NaN;
    const w = s.slice(i - 4, i + 1);
    const c = w.reduce((a, d) => a + d.call, 0);
    return c > 0 ? w.reduce((a, d) => a + d.put, 0) / c : NaN;
  });
  const valid = r5.filter(Number.isFinite);
  const cur = r5[r5.length - 1];
  const sorted = [...valid].sort((a, b) => a - b);
  const totals = s.map((d) => d.call + d.put).sort((a, b) => a - b);
  const med = (xs: number[]) => (xs.length % 2 ? xs[(xs.length - 1) / 2] : (xs[xs.length / 2 - 1] + xs[xs.length / 2]) / 2);
  const latest = s[s.length - 1];
  return {
    latest: { ...latest, ratio: latest.call > 0 ? latest.put / latest.call : NaN },
    ratio5: cur,
    days: s.length,
    from: s[0].date,
    percentile5: valid.filter((x) => x < cur).length / valid.length,
    median5: med(sorted),
    activity: (latest.call + latest.put) / med(totals),
  };
}

/** Yahoo symbol → OPRA root: BRK-B → BRKB. */
export const occRoot = (sym: string) => sym.toUpperCase().replace(/[-.]/g, "");

// ============================================================================
// S3 (Signature V4, GET only)
// ============================================================================

export interface S3Creds {
  accessKey: string;
  secretKey: string;
}

export function s3Creds(env = process.env): S3Creds | undefined {
  const accessKey = env.MASSIVE_S3_ACCESS_KEY?.trim();
  const secretKey = env.MASSIVE_S3_SECRET_KEY?.trim();
  return accessKey && secretKey ? { accessKey, secretKey } : undefined;
}

const sha256 = (x: string | Buffer) => createHash("sha256").update(x).digest("hex");
const hmac = (k: string | Buffer, x: string) => createHmac("sha256", k).update(x).digest();
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** Signed headers for GET {ENDPOINT}/{BUCKET}/{key}?{query}. */
export function signGet(key: string, query: Record<string, string>, creds: S3Creds, now = new Date()) {
  const host = new URL(ENDPOINT).host;
  const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const path = `/${BUCKET}${key ? "/" + key.split("/").map(enc).join("/") : ""}`;
  const qs = Object.keys(query)
    .sort()
    .map((k) => `${enc(k)}=${enc(query[k])}`)
    .join("&");
  const payload = sha256("");
  const canonical = ["GET", path, qs, `host:${host}\nx-amz-content-sha256:${payload}\nx-amz-date:${amzDate}\n`, "host;x-amz-content-sha256;x-amz-date", payload].join("\n");
  const scope = `${day}/us-east-1/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const kSign = hmac(hmac(hmac(hmac(`AWS4${creds.secretKey}`, day), "us-east-1"), "s3"), "aws4_request");
  const sig = createHmac("sha256", kSign).update(toSign).digest("hex");
  return {
    url: `${ENDPOINT}${path}${qs ? "?" + qs : ""}`,
    headers: {
      "x-amz-date": amzDate,
      "x-amz-content-sha256": payload,
      Authorization: `AWS4-HMAC-SHA256 Credential=${creds.accessKey}/${scope}, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${sig}`,
    },
  };
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

async function s3Get(key: string, query: Record<string, string>, creds: S3Creds, f: Fetch, signal?: AbortSignal): Promise<Response> {
  const { url, headers } = signGet(key, query, creds);
  const res = await f(url, { headers, signal });
  // never echo the URL or headers: the signature carries the access key id
  if (!res.ok) throw new Error(`Massive Flat Files HTTP ${res.status}（${key || "列表"}）`);
  return res;
}

/** Trading days that have a file, for the months covering [from, to]. */
async function listDays(from: string, to: string, creds: S3Creds, f: Fetch, signal?: AbortSignal): Promise<string[]> {
  const months: string[] = [];
  for (let d = new Date(from.slice(0, 7) + "-01T00:00:00Z"); d.toISOString().slice(0, 7) <= to.slice(0, 7); d.setUTCMonth(d.getUTCMonth() + 1))
    months.push(d.toISOString().slice(0, 7));
  const lists = await Promise.all(
    months.map(async (ym) => {
      const xml = await (await s3Get("", { "list-type": "2", prefix: `${PREFIX}/${ym.slice(0, 4)}/${ym.slice(5)}/` }, creds, f, signal)).text();
      return [...xml.matchAll(/<Key>[^<]*\/(\d{4}-\d{2}-\d{2})\.csv\.gz<\/Key>/g)].map((m) => m[1]);
    }),
  );
  return [...new Set(lists.flat())].filter((d) => d >= from && d <= to).sort();
}

// ============================================================================
// Store
// ============================================================================

export const volumeDir = (root = ROOT) => join(dataDir(root), "options-volume");

export function storedDays(root = ROOT): string[] {
  const dir = volumeDir(root);
  return existsSync(dir) ? readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.csv$/.test(f)).map((f) => f.slice(0, 10)).sort() : [];
}

export interface SyncOptions {
  root?: string;
  creds?: S3Creds;
  fetch?: Fetch;
  signal?: AbortSignal;
  today?: string;
  days?: number; // calendar days of history to keep, default 380
  maxDownloads?: number; // stop after this many files (a tool keeps this small)
  newOnly?: boolean; // only days after the latest stored one (a tool; backfill is `just options-volume`)
  onDay?: (day: string, done: number, total: number) => void;
}

/** Download and reduce the day files that are missing locally; returns what is still missing. */
export async function syncVolume(opts: SyncOptions = {}): Promise<{ downloaded: string[]; missing: string[] }> {
  const creds = opts.creds ?? s3Creds();
  if (!creds) throw new Error("没有配置 Massive Flat Files（.env 里的 MASSIVE_S3_ACCESS_KEY / MASSIVE_S3_SECRET_KEY），这一项是可选的");
  const f = opts.fetch ?? fetch;
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  const from = new Date(Date.parse(today) - (opts.days ?? 380) * 86_400_000).toISOString().slice(0, 10);
  const have = new Set(storedDays(opts.root));
  const latest = [...have].sort().pop() ?? "";
  const want = (await listDays(opts.newOnly && latest ? latest : from, today, creds, f, opts.signal))
    .filter((d) => !have.has(d) && (!opts.newOnly || d > latest))
    .reverse(); // newest first
  const todo = want.slice(0, opts.maxDownloads ?? want.length);
  const dir = volumeDir(opts.root);
  mkdirSync(dir, { recursive: true });
  const downloaded: string[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, todo.length) }, async () => {
      while (next < todo.length) {
        const d = todo[next++];
        const gz = Buffer.from(await (await s3Get(`${PREFIX}/${d.slice(0, 4)}/${d.slice(5, 7)}/${d}.csv.gz`, {}, creds, f, opts.signal)).arrayBuffer());
        const file = join(dir, `${d}.csv`);
        const tmp = `${file}.${process.pid}.tmp`;
        writeFileSync(tmp, dayCsv(reduceDay(gunzipSync(gz).toString("utf8"))));
        renameSync(tmp, file);
        downloaded.push(d);
        opts.onDay?.(d, downloaded.length, todo.length);
      }
    }),
  );
  return { downloaded: downloaded.sort(), missing: want.filter((d) => !downloaded.includes(d)).sort() };
}

/** One underlying's daily call / put volume from the stored day files. */
export function volumeSeries(sym: string, root = ROOT): PcDay[] {
  const target = occRoot(sym);
  return storedDays(root).flatMap((date) => {
    const text = readFileSync(join(volumeDir(root), `${date}.csv`), "utf8");
    const i = text.indexOf(`\n${target},`);
    if (i < 0) return [{ date, call: 0, put: 0 }];
    const [, call, put] = text.slice(i + 1, text.indexOf("\n", i + 1)).split(",");
    return [{ date, call: Number(call), put: Number(put) }];
  });
}

if (import.meta.main) {
  const days = Number(process.argv[2] ?? 380);
  console.log(`下载期权成交量历史（最近 ${days} 天，Massive Flat Files）→ ${volumeDir()}`);
  const t0 = Date.now();
  const r = await syncVolume({
    days,
    onDay: (d, i, n) => {
      if (i === 1 || i % 20 === 0 || i === n) console.log(`  ${i}/${n} · ${d} · ${Math.round((Date.now() - t0) / 1000)} 秒`);
    },
  });
  console.log(`完成：新下载 ${r.downloaded.length} 天，本地共 ${storedDays().length} 天${r.missing.length ? `，还缺 ${r.missing.length} 天` : ""}`);
}
