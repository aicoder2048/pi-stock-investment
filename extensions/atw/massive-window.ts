import { massiveKey } from "../iv-history";
import { isTradingDay, prevTradingDay } from "../market-hours";
import { boundedText, type Reader } from "./disclosures";

type Bar = { date: string; o: number; h: number; l: number; c: number };
type Window = { stock: Bar[]; spy: Bar[] };
class WindowFailure extends Error {}

function bars(rows: unknown, days: string[]): Bar[] {
  if (!Array.isArray(rows) || rows.length !== days.length) throw new WindowFailure("未取得完整的 21 个交易日。");
  return rows.map((row, i) => {
    const { t, o, h, l, c } = row ?? {};
    const date = days[i];
    if (!Number.isSafeInteger(t) || new Date(t).toISOString().slice(0, 10) !== date)
      throw new WindowFailure("日线与美股交易日期不一致。");
    if (![o, h, l, c].every((n) => Number.isFinite(n) && n > 0) || h < Math.max(o, c) || l > Math.min(o, c))
      throw new WindowFailure("日线价格无效。");
    if (i > 0 && (c >= rows[i - 1].c * 1.8 || rows[i - 1].c >= c * 1.8))
      throw new WindowFailure("相邻收盘价跳变，请核查拆股等公司行动。");
    return { date, o, h, l, c };
  });
}

export async function massiveWindow(
  symbol: string,
  cutoff: string,
  signal: AbortSignal,
  key = massiveKey(),
  read: Reader = fetch,
): Promise<Window | { error: string }> {
  if (!key?.trim()) return { error: "未配置 Massive 密钥。" };
  if (
    !/^[A-Z][A-Z0-9]{0,9}(?:[.-][A-Z])?$/.test(symbol) ||
    !/^20\d\d-\d\d-\d\d$/.test(cutoff) ||
    !Number.isFinite(Date.parse(cutoff)) ||
    new Date(cutoff).toISOString().slice(0, 10) !== cutoff ||
    !isTradingDay(cutoff)
  )
    return { error: "Massive 股票代码或收盘日期无效。" };

  const days = [cutoff];
  while (days.length < 21) days.unshift(prevTradingDay(days[0]));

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
    const body = JSON.parse(await boundedText(res));
    if (body?.error || !["OK", "DELAYED"].includes(body?.status)) throw new WindowFailure("日线响应状态异常。");
    return body;
  }

  async function series(ticker: string) {
    const body = await get(`v2/aggs/ticker/${ticker}/range/1/day/${days[0]}/${cutoff}?adjusted=false&sort=asc`);
    if (body.ticker !== ticker || body.adjusted !== false) throw new WindowFailure("日线代码或复权口径不符。");
    const rows = bars(body.results, days);
    const last = await get(`v1/open-close/${ticker}/${cutoff}?adjusted=false`);
    if (
      last.symbol !== ticker ||
      last.from !== cutoff ||
      (last.adjusted !== undefined && last.adjusted !== false) ||
      !Number.isFinite(last.close) ||
      last.close <= 0 ||
      last.close.toFixed(2) !== rows[20].c.toFixed(2)
    )
      throw new WindowFailure("日线与指定日期的收盘记录不符。");
    return rows;
  }

  try {
    const spy = series("SPY");
    const [stock, benchmark] = await Promise.all([symbol === "SPY" ? spy : series(symbol.replace("-", ".")), spy]);
    signal.throwIfAborted();
    return { stock, spy: benchmark };
  } catch (e) {
    return { error: "Massive 备用行情" + (e instanceof WindowFailure ? e.message : signal.aborted ? "已取消或超时。" : "请求失败。") };
  }
}
