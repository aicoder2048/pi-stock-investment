import type { ResearchServices } from "./research";
import { localParts } from "../market-data";
import { backupReview, priceReview } from "./roster";
import { closedSession } from "./handoff";
import { marketDays } from "../market-hours";

export type SourceRecord = {
  scope: string;
  provider: string;
  status: "used" | "verified" | "fallback" | "conflict" | "unavailable" | "disabled" | "empty";
  detail: string;
};

export async function researchPrices(
  root: string,
  symbol: string,
  now: number,
  online: boolean,
  refreshed: Awaited<ReturnType<ResearchServices["refreshPrices"]>>,
  services: ResearchServices,
  sources: SourceRecord[],
  conflicts: string[],
) {
  const cutoff = closedSession(now);
  const local = priceReview(root, symbol, cutoff, online);
  const scope = "日线";
  if (local.market) {
    const failed = refreshed && refreshed.filter((x) => x.updated === "failed").map((x) => x.ticker);
    const downloaded = refreshed && refreshed.filter((x) => x.updated === "full" || x.updated === "appended").map((x) => x.ticker);
    const detail = symbol + " 与 SPY 截至 " + cutoff + "，21 个共同收盘日。";
    if (failed?.length) {
      sources.push({ scope, provider: "Yahoo Finance", status: "unavailable", detail: failed.join("、") + " 更新失败。" });
    }
    sources.push({
      scope,
      provider: downloaded?.length ? "Yahoo Finance + 本地日线" : "本地日线",
      status: failed?.length ? "fallback" : "used",
      detail: detail + (downloaded?.length ? "本次更新 " + downloaded.join("、") + "。" : "未重新下载。"),
    });
    return local;
  }
  sources.push({ scope, provider: online ? "Yahoo Finance / 本地日线" : "本地日线", status: "unavailable", detail: local.finding });
  if (!online || !services.backupWindow) return local;
  const window = await services
    .backupWindow(symbol, cutoff, AbortSignal.timeout(10000))
    .catch(() => ({ error: "备用行情请求失败。" }));
  if (!window || "error" in window) {
    sources.push({
      scope,
      provider: "Massive",
      status: window ? "unavailable" : "disabled",
      detail: window?.error ?? "未启用备用行情。",
    });
    return local;
  }
  const result = backupReview(root, symbol, window);
  if (!result.step) {
    conflicts.push(...result.conflicts);
    sources.push({ scope, provider: "Massive", status: "conflict", detail: result.conflicts.join(" ") });
    return local;
  }
  const detail = symbol + " 与 SPY 截至 " + cutoff + "，本次采用 Massive 的 21 个共同收盘日。单一来源，不写入本地日线。";
  sources.push({ scope, provider: "Massive", status: "fallback", detail });
  return { ...result.step, market: { ...result.step.market, backup: "Massive" as const }, why: result.step.why + " " + detail };
}

export async function publicNews(
  symbol: string,
  now: number,
  load: NonNullable<ResearchServices["newsBackup"]>,
  sources: SourceRecord[],
) {
  const scope = "新闻线索";
  const provider = "Google News / Yahoo RSS";
  const day = closedSession(now);
  const feed = await load(symbol, now, day).catch(() => undefined);
  if (!feed || feed.errors.length >= 2) {
    sources.push({ scope, provider, status: "unavailable", detail: "公开新闻检索失败，不能认定没有消息。" });
    return [];
  }
  const close = marketDays(Number(day.slice(0, 4))).some((d) => d.date === day && d.close) ? 780 : 960;
  const beforeClose: string[] = [];
  const afterClose: string[] = [];
  for (const item of feed.events) {
    const ms = Date.parse(item.published);
    if (!(ms <= now)) continue;
    const { date, minutes } = localParts(ms, "America/New_York");
    if (date !== day) continue;
    const time = new Date(ms).toLocaleTimeString("en-GB", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit" });
    const session = minutes < 570 ? "盘前" : minutes < close ? "盘中" : "盘后，不解释当日收盘";
    (minutes < close ? beforeClose : afterClose).push(
      "新闻线索（不能证明因果）· " + date + " " + time + " ET " + session + " · " + item.source + " · " + item.title + " " + item.url,
    );
  }
  const leads = [...beforeClose, ...afterClose].slice(0, 4);
  const detail =
    (leads.length
      ? day + " 保留 " + leads.length + " 条公开标题，仅作线索。"
      : day + " 可读 RSS 未匹配到当日事件标题，覆盖可能不全。") + feed.errors.join(" ");
  sources.push({ scope, provider, status: leads.length ? "fallback" : "empty", detail });
  return leads;
}

export function priceQuality(records: SourceRecord[]) {
  if (records.some((s) => (s.scope === "收盘核对" || s.scope === "日线") && s.status === "conflict")) return "行情冲突，暂停判断";
  if (records.some((s) => s.scope === "收盘核对" && s.status === "verified")) return "最新收盘价已交叉核对";
  if (records.some((s) => s.scope === "日线" && (s.status === "used" || s.status === "fallback")))
    return "单一行情来源，收盘价未独立核对";
  return "缺少有效行情，不能判断近期表现";
}
