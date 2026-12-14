import { massiveKey } from "../iv-history";
import { isTradingDay, prevTradingDay } from "../market-hours";
import { boundedText, type Reader } from "./disclosures";

type Bar = { date: string; o: number; h: number; l: number; c: number };
type HistoryBar = Bar & { v: number };
type Window = { stock: Bar[]; spy: Bar[] };
class WindowFailure extends Error {}
class PriceConflict extends WindowFailure {}

export function tradingSessions(cutoff: string, count: number): string[] {
  if (!Number.isSafeInteger(count) || count < 1 || count > 5000) throw new WindowFailure("日线数量须为 1 至 5000 的整数。");
  if (
    !/^20\d\d-\d\d-\d\d$/.test(cutoff) ||
    !Number.isFinite(Date.parse(cutoff)) ||
    new Date(cutoff).toISOString().slice(0, 10) !== cutoff ||
    !isTradingDay(cutoff)
  )
    throw new WindowFailure("收盘日期无效。");
  const days = [cutoff];
  while (days.length < count) days.push(prevTradingDay(days[days.length - 1]));
  return days.reverse();
}

function bars<T extends Bar>(rows: unknown, days: string[], project: (bar: Bar, volume: unknown) => T): T[] {
  if (!Array.isArray(rows) || rows.length !== days.length) throw new WindowFailure(`未取得完整的 ${days.length} 个交易日。`);
  return rows.map((row, i) => {
    const { t, o, h, l, c, v } = row ?? {};
    const date = days[i];
    if (!Number.isSafeInteger(t) || new Date(t).toISOString().slice(0, 10) !== date)
      throw new WindowFailure("日线与美股交易日期不一致。");
    if (![o, h, l, c].every((n) => Number.isFinite(n) && n > 0) || h < Math.max(o, c) || l > Math.min(o, c))
      throw new WindowFailure("日线价格无效。");
    if (i > 0 && (c >= rows[i - 1].c * 1.8 || rows[i - 1].c >= c * 1.8))
      throw new PriceConflict("相邻收盘价跳变，请核查拆股等公司行动。");
    return project({ date, o, h, l, c }, v);
  });
}

function tickerFor(symbol: string) {
  if (!/^[A-Z][A-Z0-9]{0,9}(?:[.-][A-Z])?$/.test(symbol)) throw new WindowFailure("股票代码无效。");
  return symbol.replace("-", ".");
}

function request(cutoff: string, count: number, signal: AbortSignal, key: string | undefined, read: Reader) {
  if (!key?.trim()) throw new WindowFailure("未配置密钥。");
  const days = tradingSessions(cutoff, count);

  async function get(path: string) {
    signal.throwIfAborted();
    const res = await read("https://api.polygon.io/" + path, {
      headers: { Authorization: "Bearer " + key },
      redirect: "error",
      signal,
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      const reason = { 401: "密钥无效", 403: "没有访问权限", 429: "请求过于频繁" }[res.status];
      throw new WindowFailure((reason ?? "请求失败") + "（HTTP " + res.status + "）。");
    }
    const body = JSON.parse(await boundedText(res, 16_384 + count * 384));
    if (body?.error || !["OK", "DELAYED"].includes(body?.status)) throw new WindowFailure("日线响应状态异常。");
    return body;
  }

  return async function series<T extends Bar>(ticker: string, project: (bar: Bar, volume: unknown) => T): Promise<T[]> {
    const body = await get(`v2/aggs/ticker/${ticker}/range/1/day/${days[0]}/${cutoff}?adjusted=false&sort=asc&limit=50000`);
    if (body.ticker !== ticker || body.adjusted !== false) throw new PriceConflict("日线代码或复权口径不符。");
    const rows = bars(body.results, days, project);
    const last = await get(`v1/open-close/${ticker}/${cutoff}?adjusted=false`);
    if (
      last.symbol !== ticker ||
      last.from !== cutoff ||
      (last.adjusted !== undefined && last.adjusted !== false) ||
      !Number.isFinite(last.close) ||
      last.close <= 0 ||
      last.close.toFixed(2) !== rows[count - 1].c.toFixed(2)
    )
      throw new PriceConflict("日线与指定日期的收盘记录不符。");
    signal.throwIfAborted();
    return rows;
  };
}

function failure(e: unknown, signal: AbortSignal) {
  return e instanceof WindowFailure ? e.message : signal.aborted ? "已取消或超时。" : "请求失败。";
}

export async function massiveHistory(
  symbol: string,
  cutoff: string,
  count: number,
  signal: AbortSignal,
  key = massiveKey(),
  read: Reader = fetch,
): Promise<{ rows: HistoryBar[] } | { error: string; conflict?: true }> {
  try {
    const series = request(cutoff, count, signal, key, read);
    const rows = await series(tickerFor(symbol), (bar, v) => {
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new WindowFailure("成交量无效。");
      return { ...bar, v };
    });
    return { rows };
  } catch (e) {
    const error = "Massive 回测行情" + failure(e, signal);
    return e instanceof PriceConflict ? { error, conflict: true } : { error };
  }
}

export async function massiveWindow(
  symbol: string,
  cutoff: string,
  signal: AbortSignal,
  key = massiveKey(),
  read: Reader = fetch,
): Promise<Window | { error: string }> {
  try {
    const series = request(cutoff, 21, signal, key, read);
    const stock = series(tickerFor(symbol), (bar) => bar);
    const [target, spy] = await Promise.all([stock, symbol === "SPY" ? stock : series("SPY", (bar) => bar)]);
    return { stock: target, spy };
  } catch (e) {
    return { error: "Massive 备用行情" + failure(e, signal) };
  }
}
