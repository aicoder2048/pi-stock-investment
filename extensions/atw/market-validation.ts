import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dataKey, parseCsv, type Row } from "../market-data";
import type { Market } from "./contracts";

export function samePrice(a: number, b: number) {
  return Math.abs(a - b) <= 0.01 + 1e-9;
}

export function validateMarket(root: string, feed: Market) {
  const { sessions, revision, closes } = feed;
  const start = sessions[0],
    end = sessions.at(-1)!;
  const errors: string[] = [],
    warnings: string[] = [];
  const sources: Record<string, string> = {};
  let checkedPrices = 0;

  function load(symbol: string) {
    try {
      const path = join(root, "data", dataKey(symbol).key + ".csv");
      if (!existsSync(path)) {
        if (symbol === "SPY") errors.push("缺少 data/SPY.csv，无法核对交易日历");
        return;
      }
      const text = readFileSync(path, "utf8");
      const rows = parseCsv(text);
      const byDay = new Map<string, Row>();
      for (const [i, row] of rows.entries()) {
        const day = new Date(row.date);
        if (
          !Number.isFinite(day.getTime()) ||
          day.toISOString().slice(0, 10) !== row.date ||
          (symbol === "SPY" && [0, 6].includes(day.getUTCDay())) ||
          !(row.c > 0 && row.adj > 0 && Number.isFinite(row.adj)) ||
          (i > 0 && row.date <= rows[i - 1].date)
        ) {
          errors.push(`${symbol} 本地日线日期、顺序或价格无效 ${row.date}`);
          return;
        }
        byDay.set(row.date, row);
      }
      if (!rows.length) {
        errors.push(`${symbol} 本地日线为空`);
        return;
      }
      sources[symbol] = createHash("sha256").update(text).digest("hex");
      return byDay;
    } catch {
      errors.push(`${symbol} 本地日线无法读取或解析`);
    }
  }

  const calendar = load("SPY");
  if (calendar) {
    const days = new Set(sessions);
    for (const day of calendar.keys()) {
      if (day >= start && day <= end && !days.has(day)) errors.push(`行情缺少 SPY 交易日 ${day}`);
    }
    for (const day of sessions) {
      if (!calendar.has(day)) errors.push(`SPY 日历未覆盖 ${day}，请核对休市日期或更新日线`);
    }
  }

  if (!Object.keys(closes).length) warnings.push("未提供任何收盘价");
  for (const [symbol, prices] of Object.entries(closes)) {
    const local = symbol === "SPY" ? calendar : load(symbol);
    const missing: string[] = [],
      unverified: string[] = [];
    let prior: number | undefined;
    for (const day of sessions) {
      const price = prices[day];
      if (price === undefined) {
        missing.push(day);
        prior = undefined;
        continue;
      }
      if (prior !== undefined && (price >= prior * 1.8 || prior >= price * 1.8))
        warnings.push(`${symbol} ${day} 相邻收盘价跳变，请核查拆股等公司行动`);
      prior = price;
      const row = local?.get(day);
      if (!row) unverified.push(day);
      else if (!samePrice(price, row.c)) {
        const reason = samePrice(price, row.adj) ? "疑似使用复权价" : "与本地收盘价不符";
        errors.push(`${symbol} ${day} ${reason}，输入 ${price}，本地 close ${row.c}`);
      } else checkedPrices++;
    }
    if (missing.length) warnings.push(`${symbol} 缺价 ${missing.length} 日，首日 ${missing[0]}`);
    if (unverified.length) warnings.push(`${symbol} 缺少本地对照，未核验 ${unverified.length} 日，首日 ${unverified[0]}`);
  }
  return { ok: errors.length === 0, revision, start, end, sessions: sessions.length, checkedPrices, sources, errors, warnings };
}
