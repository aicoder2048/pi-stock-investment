import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dataKey, fetchYahoo, lastClosedDate, parseCsv, type Row } from "../market-data";
import { isTradingDay, prevTradingDay } from "../market-hours";
import { massiveHistory, tradingSessions } from "./massive-window";
import { samePrice } from "./market-validation";

export type HistorySource = "local" | "auto" | "massive";
type Daily = Omit<Row, "adj">;
type Request = { root: string; symbol: string; day: string; count: number; source: HistorySource; close?: number };
type Providers = { enabled?: boolean; massive: typeof massiveHistory; yahoo: typeof fetchYahoo };
const live = { massive: massiveHistory, yahoo: fetchYahoo };

export class SampleFailure extends Error {
  constructor(
    message: string,
    readonly status: "unavailable" | "conflict" = "unavailable",
  ) {
    super(message);
  }
}

export function supportsUSHistory(symbol: string) {
  return /^[A-Z][A-Z0-9]{0,9}(?:[.-][A-Z])?$/.test(symbol) && dataKey(symbol).source === "yahoo" && symbol !== "VIX";
}

export function lastSession(now = Date.now()) {
  const day = lastClosedDate("yahoo", "America/New_York", now);
  return isTradingDay(day) ? day : prevTradingDay(day);
}

function localRows({ root, symbol, day, count }: Request) {
  const path = join(root, "data", dataKey(symbol).key + ".csv");
  if (!existsSync(path)) return [];
  const [header, ...lines] = readFileSync(path, "utf8").trim().split(/\r?\n/);
  return parseCsv([header, ...lines.filter((line) => line.slice(0, 10) <= day).slice(-count)].join("\n"));
}

function sample(rows: Daily[], req: Request, provider: "本地日线" | "Massive" | "Yahoo Finance", note: string) {
  const { day, count, close } = req;
  if (rows.length !== count || rows.at(-1)?.date !== day)
    throw new SampleFailure("回测日线不足或末日收盘与快照不一致，请核对本地行情");
  if (close !== undefined && !(provider === "本地日线" ? rows[count - 1].c === close : samePrice(rows[count - 1].c, close)))
    throw new SampleFailure("回测日线末日收盘与快照不一致，暂停验证", "conflict");
  const bars = rows.map(({ date, o, h, l, c, v }, i) => {
    const t = Date.parse(date + "T00:00:00Z");
    if (
      !Number.isFinite(t) ||
      new Date(t).toISOString().slice(0, 10) !== date ||
      (i && date <= rows[i - 1].date) ||
      ![o, h, l, c].every((n) => Number.isFinite(n) && n > 0) ||
      l > Math.min(o, c) ||
      h < Math.max(o, c) ||
      !Number.isFinite(v) ||
      v < 0
    )
      throw new SampleFailure("回测日线必须按交易日升序且 OHLCV 有效");
    if (req.source !== "local" && i && (c >= rows[i - 1].c * 1.8 || rows[i - 1].c >= c * 1.8))
      throw new SampleFailure("回测日线相邻收盘价跳变，请核查拆股等公司行动", "conflict");
    return { t, o, h, l, c, v };
  });
  return {
    bars,
    provider,
    note,
    start: rows[0].date,
    end: day,
    sha256: createHash("sha256").update(JSON.stringify(bars)).digest("hex"),
  };
}

export async function dailySample(req: Request, signal: AbortSignal, providers: Providers = live) {
  const { symbol, source, count, day } = req;
  if (source !== "local" && !supportsUSHistory(symbol)) throw new SampleFailure("历史行情只支持美股代码");
  if (day > lastSession()) throw new SampleFailure("回测截止日尚未收盘");
  const days = tradingSessions(day, count);
  const local = localRows(req);
  const complete = (rows: Daily[]) => rows.length === count && rows.every((row, i) => row.date === days[i]);
  if (source === "local" || (source === "auto" && complete(local)))
    return sample(local, req, "本地日线", "使用本地 OHLC，未读取 adj_close。");
  const notes: string[] = [];
  let rows: Daily[] | undefined;
  let provider: "Massive" | "Yahoo Finance" = "Massive";
  if (source === "massive" || (providers.enabled ?? process.env.ATW_MASSIVE_MARKET === "on")) {
    const budget = source === "auto" ? AbortSignal.any([signal, AbortSignal.timeout(9000)]) : signal;
    const result = await providers.massive(symbol, day, count, budget);
    if ("error" in result) {
      if (source === "massive" || result.conflict) throw new SampleFailure(result.error, result.conflict ? "conflict" : "unavailable");
      notes.push(result.error);
    } else rows = result.rows;
  }
  if (!rows) {
    signal.throwIfAborted();
    provider = "Yahoo Finance";
    try {
      const response = await providers.yahoo(
        dataKey(symbol).symbol,
        Date.parse(days[0]),
        Date.parse(day + "T12:00:00Z") + 86400000,
        signal,
      );
      rows = response.rows.filter((r) => r.date >= days[0] && r.date <= day);
    } catch {
      throw new SampleFailure(notes.join("") + "本地日线不足，Yahoo 补查失败。");
    }
  }
  signal.throwIfAborted();
  if (!complete(rows)) throw new SampleFailure(notes.join("") + provider + " 回测日线缺失或交易日不匹配。");
  const byDate = new Map(rows.map((row) => [row.date, row.c]));
  let overlaps = 0;
  for (const row of local) {
    const other = byDate.get(row.date);
    if (other === undefined) continue;
    if (!samePrice(row.c, other))
      throw new SampleFailure(row.date + " 收盘冲突，本地 " + row.c + "，" + provider + " " + other + "。暂停回测。", "conflict");
    overlaps++;
  }
  notes.push(provider === "Massive" ? "采用未复权日线。" : "采用 Yahoo OHLC，未读取 adj_close。");
  notes.push("本地重叠收盘核对 " + overlaps + " 日，容差 0.01 美元。");
  return sample(rows, req, provider, notes.join(""));
}
