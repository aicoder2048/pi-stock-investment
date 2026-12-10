/**
 * sentiment.ts — pi extension: sentiment & positioning tools (prefix `sf_`).
 *
 *   sf_positioning  short interest (Yahoo, twice a month), FINRA daily short-sale volume,
 *                   insider buying / selling, top institutional holders, analyst rating changes
 *   sf_options      put/call open interest and volume, implied vs realised volatility, the
 *                   options-implied move (ATM straddle), strikes with the most open interest;
 *                   with a Massive key (optional), where today's 30-day IV sits in its own
 *                   1-year history (iv-history.ts), and today's put/call volume ratio against its
 *                   own year (options-volume.ts, Massive Flat Files); without keys, a
 *                   friendly note and Yahoo only
 *   sf_mood         CNN Fear & Greed (stocks), the crypto Fear & Greed index, and for crypto
 *                   OKX perpetual funding rate, open interest and long/short account ratio
 *
 * No API keys. Yahoo options and quoteSummary go through fa.ts (cookie + crumb).
 * Binance and Bybit futures are blocked from the US, so crypto derivatives come from OKX.
 *
 * Load with: pi -e ./extensions/sentiment.ts
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import { quoteSummary, yahooGet } from "./fa";
import { ivHistory, ivStats, massiveKey, MIN_DAYS_FOR_RANK, type IvRow } from "./iv-history";
import { getDaily } from "./market-data";
import { MIN_DAYS_FOR_HISTORY, pcStats, s3Creds, storedDays, syncVolume, volumeSeries, type PcDay } from "./options-volume";
import { resolveSymbol } from "./news";

const UA = { "User-Agent": "Mozilla/5.0 (Macintosh) pi-sentiment-extension" };
const DAY = 86_400_000;

// ============================================================================
// Pure helpers (exported for tests)
// ============================================================================

export interface Contract {
  strike: number;
  openInterest?: number;
  volume?: number;
  impliedVolatility?: number;
  bid?: number;
  ask?: number;
  lastPrice?: number;
}

export interface Expiry {
  date: string; // YYYY-MM-DD
  calls: Contract[];
  puts: Contract[];
}

const sum = (xs: Contract[], f: "openInterest" | "volume") => xs.reduce((s, x) => s + (x[f] ?? 0), 0);

/** Put/call ratios over a set of expiries. */
export function putCall(expiries: Expiry[]): { oi: number; vol: number; callOi: number; putOi: number } {
  const calls = expiries.flatMap((e) => e.calls);
  const puts = expiries.flatMap((e) => e.puts);
  const callOi = sum(calls, "openInterest");
  const putOi = sum(puts, "openInterest");
  return { oi: callOi ? putOi / callOi : NaN, vol: sum(calls, "volume") ? sum(puts, "volume") / sum(calls, "volume") : NaN, callOi, putOi };
}

/** Mid price, or the last trade when there is no two-sided quote. */
export function mid(c?: Contract): number {
  if (!c) return NaN;
  if ((c.bid ?? 0) > 0 && (c.ask ?? 0) > 0) return ((c.bid as number) + (c.ask as number)) / 2;
  return c.lastPrice ?? NaN;
}

/** At-the-money: the strike closest to spot that has both a call and a put. */
export function atm(e: Expiry, spot: number): { strike: number; iv: number; straddle: number } | undefined {
  const puts = new Map(e.puts.map((p) => [p.strike, p]));
  const pairs = e.calls.filter((c) => puts.has(c.strike)).sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot));
  const c = pairs[0];
  if (!c) return undefined;
  const p = puts.get(c.strike)!;
  const ivs = [c.impliedVolatility, p.impliedVolatility].filter((x): x is number => Number.isFinite(x) && (x as number) > 0.01);
  return { strike: c.strike, iv: ivs.length ? ivs.reduce((a, b) => a + b, 0) / ivs.length : NaN, straddle: mid(c) + mid(p) };
}

/** Annualised volatility of daily log returns over the last n closes. */
export function realisedVol(closes: number[], n = 20): number {
  const c = closes.slice(-(n + 1));
  if (c.length < n + 1) return NaN;
  const r = c.slice(1).map((x, i) => Math.log(x / c[i]));
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  return Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1)) * Math.sqrt(252);
}

/** Strikes with the most open interest. */
export function topStrikes(xs: Contract[], n = 3): { strike: number; oi: number }[] {
  const by = new Map<number, number>();
  for (const x of xs) by.set(x.strike, (by.get(x.strike) ?? 0) + (x.openInterest ?? 0));
  return [...by].map(([strike, oi]) => ({ strike, oi })).filter((x) => x.oi > 0).sort((a, b) => b.oi - a.oi).slice(0, n);
}

/** FINRA Reg SHO daily file → this symbol's short-sale and total volume. */
export function parseFinra(text: string, sym: string): { short: number; total: number } | undefined {
  for (const line of text.split("\n")) {
    const f = line.split("|");
    if (f[1] === sym) return { short: Number(f[2]), total: Number(f[4]) };
  }
  return undefined;
}

/** BTCUSDT / BTC-USD → OKX perpetual swap id. */
export const okxSwap = (sym: string) => `${sym.replace(/-USD$/, "").replace(/USDT?$/, "")}-USDT-SWAP`;

/** The last n weekdays up to and including `day` (YYYY-MM-DD), newest first. */
export function weekdaysBack(day: string, n: number): string[] {
  const out: string[] = [];
  for (let t = Date.parse(day + "T00:00:00Z"); out.length < n; t -= DAY) {
    const w = new Date(t).getUTCDay();
    if (w !== 0 && w !== 6) out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

export const IV_TIME_BUDGET_MS = 45_000;

/**
 * The IV-history section of sf_options. Never throws: without a Massive key it is a short,
 * friendly note (an optional data source, not a problem); when Massive fails or is slow, it
 * says so in one line and the rest of the report stands on Yahoo data.
 */
export async function ivSection(
  sym: string,
  earningsAt: number | undefined,
  load: (sym: string) => Promise<IvRow[]> = (s) => ivHistory(s),
  env = process.env,
  budgetMs = IV_TIME_BUDGET_MS,
): Promise<string> {
  const head = `**隐含波动率的历史位置**（30 天平值，Massive 期权数据）\n`;
  if (!massiveKey(env))
    return head + `- 未启用：这一项用的是可选的 Massive 期权数据，没有配置不影响上面的分析。想开启的话，在 .env 里加 POLYGON_API_KEY（需要 Massive 的期权套餐）。`;
  let rows: IvRow[];
  try {
    rows = await Promise.race([
      load(sym),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`超过 ${Math.round(budgetMs / 1000)} 秒`)), budgetMs)),
    ]);
  } catch (e) {
    return head + `- 这次没有拿到（${(e as Error).message}）。上面基于 Yahoo 的分析不受影响。`;
  }
  const st = ivStats(rows);
  if (!st) return head + `- 还没有可用的历史（期权上市时间太短，或成交太少）。`;
  const lines = [
    `- 最新 ${st.current.date}：**${pct(st.current.iv)}**（${st.current.expiry} 到期、行权价 ${st.current.strike} 的看涨看跌平均）`,
  ];
  if (st.days < MIN_DAYS_FOR_RANK)
    lines.push(`- 历史不足：只有 ${st.days} 天（${st.from} 起），少于 ${MIN_DAYS_FOR_RANK} 天，不计算排名。区间 ${pct(st.min)}–${pct(st.max)}`);
  else
    lines.push(
      `- 过去 ${st.days} 个交易日（${st.from} 起）：区间 ${pct(st.min)}–${pct(st.max)}，中位数 ${pct(st.median)}`,
      `- IV Rank **${(st.rank * 100).toFixed(0)}**（0 = 一年最低，100 = 一年最高）；IV 百分位 **${(st.percentile * 100).toFixed(0)}%**（一年里有这么多天比现在低）`,
    );
  if (earningsAt && earningsAt * 1000 - Date.parse(st.current.date) < 35 * DAY && earningsAt * 1000 > Date.parse(st.current.date))
    lines.push(`- 下次财报（${ymd(earningsAt)}）落在这个 30 天窗口里，隐含波动率会被财报推高，排名偏高是正常的。`);
  lines.push(`- 算法：每天选最接近 30 天的月度到期日和最接近收盘价的行权价，用期权收盘价反推；与 VIX 对照验证过（SPY 相关 0.98）。`);
  return head + lines.join("\n");
}

/**
 * The put/call-volume-history section of sf_options. Never throws. Without Flat Files keys:
 * a short friendly note. Keys but no local history yet: how to download it once. Otherwise
 * fetches at most a few missing recent days, then compares today's 5-day ratio with the year.
 */
export async function pcSection(
  sym: string,
  load: (sym: string) => PcDay[] = (s) => volumeSeries(s),
  refresh: () => Promise<unknown> = () => syncVolume({ maxDownloads: 3, newOnly: true }),
  env = process.env,
  stored: () => string[] = () => storedDays(),
  budgetMs = 30_000,
): Promise<string> {
  const head = `**看跌 / 看涨成交量比的历史位置**（全部到期日合计，Massive Flat Files）\n`;
  if (!s3Creds(env))
    return head + `- 未启用：这一项用的是可选的 Massive 批量期权数据，没有配置不影响上面的分析。想开启的话，在 .env 里加 MASSIVE_S3_ACCESS_KEY 和 MASSIVE_S3_SECRET_KEY，再运行一次 just options-volume。`;
  if (stored().length < MIN_DAYS_FOR_HISTORY)
    return head + `- 本地还没有足够的历史（${stored().length} 天）。在终端运行一次 \`just options-volume\` 下载一年的历史（约 1 GB，十几分钟），之后每天自动补新的一天。`;
  let note = "";
  try {
    await Promise.race([refresh(), new Promise((_, reject) => setTimeout(() => reject(new Error(`超过 ${Math.round(budgetMs / 1000)} 秒`)), budgetMs))]);
  } catch (e) {
    note = `（这次没有补到最新的一天：${(e as Error).message}，以下用本地已有的数据）`;
  }
  const st = pcStats(load(sym));
  if (!st || st.latest.call + st.latest.put === 0)
    return head + `- 本地数据里没有 ${sym} 的期权成交（可能没有上市期权，或刚上市）。${note}`;
  const lines = [
    `- 最新 ${st.latest.date}（批量文件次日才发布，所以是上一交易日）：看跌 ${st.latest.put.toLocaleString("en-US")} 张，看涨 ${st.latest.call.toLocaleString("en-US")} 张，当日比 **${fmt(st.latest.ratio)}**；5 日合计比 **${fmt(st.ratio5)}**${note}`,
  ];
  if (st.days < MIN_DAYS_FOR_HISTORY)
    lines.push(`- 历史不足：只有 ${st.days} 天（${st.from} 起），少于 ${MIN_DAYS_FOR_HISTORY} 天，不判断高低。`);
  else
    lines.push(
      `- 过去 ${st.days} 个交易日（${st.from} 起）：5 日比的中位数 ${fmt(st.median5)}，现在处在 **${(st.percentile5 * 100).toFixed(0)}%** 百分位（一年里有这么多天比现在低）`,
      `- 期权成交活跃度：当日总成交是一年中位数的 **${fmt(st.activity, 1)} 倍**`,
    );
  lines.push(`- 读法：比值相对自身历史偏高 = 买看跌（对冲或看空）比平时多；偏低 = 看涨投机比平时多。成交量包含开仓和平仓，不等于新增持仓。`);
  return head + lines.join("\n");
}

const fmt = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : "n/a");
const pct = (x: number, d = 1) => (Number.isFinite(x) ? `${(x * 100).toFixed(d)}%` : "n/a");
const shares = (x: number) => (!Number.isFinite(x) ? "n/a" : Math.abs(x) >= 1e8 ? `${(x / 1e8).toFixed(2)} 亿` : `${(x / 1e4).toFixed(0)} 万`);
const usd = (x: number) => (!Number.isFinite(x) ? "n/a" : Math.abs(x) >= 1e9 ? `$${(x / 1e9).toFixed(2)}B` : `$${(x / 1e6).toFixed(1)}M`);
const ymd = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);
const nyDay = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
const stamp = () => new Date().toISOString().slice(0, 16).replace("T", " ");

function table(headers: string[], rows: string[][]): string {
  return [`| ${headers.join(" | ")} |`, `|${"---|".repeat(headers.length)}`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
}

async function getJson(url: string, signal?: AbortSignal): Promise<any> {
  const res = await fetch(url, { headers: UA, signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}：${url.split("?")[0]}`);
  return res.json();
}

// ============================================================================
// Tools
// ============================================================================

interface ToolSpec {
  name: string;
  label: string;
  description: string;
  params: Record<string, TSchema>;
  run(p: Record<string, any>, signal?: AbortSignal): Promise<string>;
}

const tools: ToolSpec[] = [];
const SYMBOL = Type.String({ description: "代码：股票 / ETF 用 Yahoo 格式（NVDA、SPY），加密货币用 BTCUSDT 或 BTC-USD" });

tools.push({
  name: "sf_positioning",
  label: "SF: 持仓与做空",
  description:
    "谁在押注、怎么押：做空余额及变化、占流通股比例、回补天数（Yahoo，每月两次）；FINRA 最近 10 个交易日的卖空成交量占比；内部人 6 个月净买卖和最近的交易；前十大机构持仓及变化（季度 13F）；最近 90 天的分析师评级调整。只覆盖股票 / ETF。",
  params: { symbol: SYMBOL },
  async run(p, signal) {
    const { sym, crypto } = resolveSymbol(p.symbol);
    if (crypto) return `## 持仓与做空：${sym}\n加密货币没有做空余额、内部人和机构持仓数据。请用 sf_mood（资金费率、持仓量、多空比）。`;
    const r: any = await quoteSummary(sym, ["defaultKeyStatistics", "netSharePurchaseActivity", "insiderTransactions", "institutionOwnership", "upgradeDowngradeHistory"], signal);
    const k = r.defaultKeyStatistics ?? {};
    const parts: string[] = [];

    const ss = k.sharesShort?.raw;
    const prior = k.sharesShortPriorMonth?.raw;
    parts.push(
      `**做空余额**（Yahoo，截至 ${k.dateShortInterest?.raw ? ymd(k.dateShortInterest.raw) : "n/a"}，每月两次更新，滞后约 2 周）\n` +
        `- 做空股数 ${shares(ss)}，上一期 ${shares(prior)}${k.sharesShortPreviousMonthDate?.raw ? `（${ymd(k.sharesShortPreviousMonthDate.raw)}）` : ""}，变化 ${Number.isFinite(ss / prior) ? pct(ss / prior - 1) : "n/a"}\n` +
        `- 占流通股 ${pct(k.shortPercentOfFloat?.raw)} · 回补天数 ${fmt(k.shortRatio?.raw, 1)} 天（做空股数 ÷ 日均成交量）`,
    );

    const days = weekdaysBack(nyDay(), 14);
    const finra = await Promise.all(
      days.map((d) =>
        fetch(`https://cdn.finra.org/equity/regsho/daily/CNMSshvol${d.replaceAll("-", "")}.txt`, { headers: UA, signal })
          .then(async (res) => (res.ok ? { d, v: parseFinra(await res.text(), sym) } : { d, v: undefined }))
          .catch(() => ({ d, v: undefined })),
      ),
    );
    const got = finra.filter((x) => x.v && x.v.total > 0).slice(0, 10);
    if (got.length) {
      const ratios = got.map((x) => x.v!.short / x.v!.total);
      const avg = ratios.reduce((a, b) => a + b, 0) / ratios.length;
      parts.push(
        `**FINRA 每日卖空成交量**（最近 ${got.length} 个交易日，${got[got.length - 1].d} 至 ${got[0].d}）\n` +
          `- 最新 ${got[0].d}：${pct(ratios[0])}；平均 ${pct(avg)}；最高 ${pct(Math.max(...ratios))}，最低 ${pct(Math.min(...ratios))}\n` +
          `- 注意：这是当天成交里标记为卖空的比例，包括做市商的日内对冲，通常在 40–55%。只看它和自身平均的偏离，不等于做空余额。`,
      );
    } else parts.push(`**FINRA 每日卖空成交量**：没有获取到（文件不存在或网络失败）。`);

    const n = r.netSharePurchaseActivity;
    const tx = (r.insiderTransactions?.transactions ?? []).slice(0, 8);
    parts.push(
      `**内部人交易**（Yahoo，来自 SEC Form 4）\n` +
        (n
          ? `- 最近 ${n.period ?? "6m"}：买入 ${n.buyInfoCount?.raw ?? 0} 笔 ${shares(n.buyInfoShares?.raw)}股，卖出 ${n.sellInfoCount?.raw ?? 0} 笔 ${shares(n.sellInfoShares?.raw)}股，净 ${shares(n.netInfoShares?.raw)}股（占内部人持股 ${pct(n.netPercentInsiderShares?.raw, 2)}）\n`
          : "- 没有汇总数据\n") +
        (tx.length
          ? tx.map((t: any) => `- ${t.startDate?.fmt ?? "?"} · ${t.filerName ?? "?"}（${t.filerRelation ?? "?"}）· ${t.transactionText || "（无说明）"}${t.value?.raw ? ` · ${usd(t.value.raw)}` : ""}`).join("\n")
          : "- 没有逐笔记录") +
        `\n- 注意：Yahoo 的"买入"笔数包含股权激励授予，不全是公开市场买入；高管卖出很多是预先设定的 10b5-1 计划或缴税，单笔卖出不说明看空。逐笔记录里写明 "Purchase" 的公开市场买入最有信息量。`,
    );

    const inst = (r.institutionOwnership?.ownershipList ?? []).slice(0, 10);
    parts.push(
      `**前十大机构持仓**（季度 13F，截至 ${inst[0]?.reportDate?.fmt ?? "n/a"}，滞后约 1.5 个月）\n` +
        (inst.length
          ? table(["机构", "持股比例", "较上季度变化"], inst.map((x: any) => [x.organization ?? "?", x.pctHeld?.fmt ?? "n/a", x.pctChange?.fmt ?? "n/a"]))
          : "没有数据"),
    );

    const since = Date.now() / 1000 - 90 * 86400;
    const hist = (r.upgradeDowngradeHistory?.history ?? []).filter((h: any) => h.epochGradeDate >= since);
    const cnt = (a: string) => hist.filter((h: any) => h.action === a).length;
    parts.push(
      `**最近 90 天评级调整**（Yahoo）：上调 ${cnt("up")} 次，下调 ${cnt("down")} 次，维持 ${cnt("main")} 次，首次覆盖 ${cnt("init")} 次\n` +
        (hist.length
          ? hist
              .slice(0, 10)
              .map((h: any) => `- ${ymd(h.epochGradeDate)} · ${h.firm} · ${h.fromGrade || "—"} → ${h.toGrade}${h.currentPriceTarget ? ` · 目标价 ${h.priorPriceTarget ? `${h.priorPriceTarget} → ` : ""}${h.currentPriceTarget}` : ""}`)
              .join("\n")
          : "- 没有记录"),
    );

    return `## 持仓与做空：${sym}（获取于 ${stamp()} UTC）\n\n${parts.join("\n\n")}`;
  },
});

tools.push({
  name: "sf_options",
  label: "SF: 期权市场",
  description:
    "期权市场怎么看：45 天内到期合约的看跌 / 看涨持仓量比和成交量比；平值隐含波动率与 20 日实际波动率；平值跨式价格隐含的到期涨跌幅度（含下次财报后的第一个到期日）；持仓量最集中的行权价。数据 Yahoo（持仓量是上一交易日的）。只覆盖有期权的股票 / ETF。",
  params: { symbol: SYMBOL },
  async run(p, signal) {
    const { sym, crypto } = resolveSymbol(p.symbol);
    if (crypto) return `## 期权市场：${sym}\n本工具不覆盖加密货币期权。请用 sf_mood（资金费率、持仓量、多空比）。`;
    const base = await yahooGet(`https://query2.finance.yahoo.com/v7/finance/options/${encodeURIComponent(sym)}`, signal);
    const res = base?.optionChain?.result?.[0];
    if (!res?.expirationDates?.length) return `## 期权市场：${sym}\nYahoo 没有这个代码的期权数据（可能没有上市期权）。`;
    const spot: number = res.quote?.regularMarketPrice;
    const now = Date.now() / 1000;
    const cal: any = await quoteSummary(sym, ["calendarEvents"], signal).catch(() => ({}));
    const earn: number | undefined = (cal.calendarEvents?.earnings?.earningsDate ?? []).map((d: any) => d.raw).find((t: number) => t > now);
    const near = (res.expirationDates as number[]).filter((t) => t - now <= 45 * 86400).slice(0, 8);
    const afterEarn = earn ? (res.expirationDates as number[]).find((t) => t > earn + 86400) : undefined;
    const wanted = [...new Set([...near, ...(afterEarn && afterEarn - now <= 120 * 86400 ? [afterEarn] : [])])];
    const chains: Expiry[] = await Promise.all(
      wanted.map(async (t) => {
        const j = t === res.options?.[0]?.expirationDate ? base : await yahooGet(`https://query2.finance.yahoo.com/v7/finance/options/${encodeURIComponent(sym)}?date=${t}`, signal);
        const o = j?.optionChain?.result?.[0]?.options?.[0] ?? {};
        return { date: ymd(t), calls: o.calls ?? [], puts: o.puts ?? [] };
      }),
    );
    const nearChains = chains.filter((c) => near.some((t) => ymd(t) === c.date));
    const pc = putCall(nearChains);
    let hv = NaN;
    try {
      hv = realisedVol((await getDaily(sym, { signal })).rows.map((r) => r.c));
    } catch {
      /* realised vol is optional */
    }
    const moveRow = (e: Expiry, label: string) => {
      const a = atm(e, spot);
      if (!a) return [e.date, label, "n/a", "n/a", "n/a"];
      return [e.date, label, `${fmt(a.strike)}`, pct(a.iv), Number.isFinite(a.straddle) ? `±${fmt(a.straddle)}（±${pct(a.straddle / spot)}）` : "n/a"];
    };
    const firstWeek = nearChains.find((c) => Date.parse(c.date) / 1000 - now >= 6 * 86400) ?? nearChains[0];
    const monthly = nearChains.find((c) => Date.parse(c.date) / 1000 - now >= 25 * 86400);
    const earnChain = afterEarn ? chains.find((c) => c.date === ymd(afterEarn)) : undefined;
    const rows = [
      ...(firstWeek ? [moveRow(firstWeek, "约 1 周后")] : []),
      ...(monthly && monthly !== firstWeek ? [moveRow(monthly, "约 1 个月后")] : []),
      ...(earnChain ? [moveRow(earnChain, `下次财报（${ymd(earn!)}）后第一个到期日`)] : []),
    ];
    const ivRef = firstWeek ? atm(firstWeek, spot)?.iv ?? NaN : NaN;
    const calls = topStrikes(nearChains.flatMap((c) => c.calls));
    const puts = topStrikes(nearChains.flatMap((c) => c.puts));
    return (
      `## 期权市场：${sym}（现价 ${fmt(spot)}，获取于 ${stamp()} UTC，Yahoo）\n` +
      `统计 ${nearChains.length} 个到期日（${nearChains[0]?.date ?? "?"} 至 ${nearChains[nearChains.length - 1]?.date ?? "?"}，45 天以内）。持仓量是上一交易日收盘后的数据。\n\n` +
      `**看跌 / 看涨比**\n` +
      `- 持仓量：看跌 ${pc.putOi.toLocaleString("en-US")} 张 ÷ 看涨 ${pc.callOi.toLocaleString("en-US")} 张 = **${fmt(pc.oi)}**\n` +
      `- 当天成交量：**${fmt(pc.vol)}**\n` +
      `- 参考：个股通常 0.5–0.8，指数 ETF 通常 1.0–1.6（机构买看跌做对冲）。和自身常态比较，不要和别的品种比。\n\n` +
      `**波动率**\n` +
      `- 平值隐含波动率（约 1 周后到期）${pct(ivRef)}，20 日实际波动率 ${Number.isFinite(hv) ? pct(hv) : "n/a（日线不足 21 根）"}${Number.isFinite(ivRef / hv) ? `，比值 ${fmt(ivRef / hv)}` : ""}\n` +
      `- 隐含明显高于实际：市场在为未来的事件付保险费；明显低于实际：市场可能低估了波动。\n\n` +
      `**期权隐含的涨跌幅度**（平值跨式价格 ≈ 到期前预期的单边波动）\n` +
      (rows.length ? table(["到期日", "说明", "平值行权价", "隐含波动率", "隐含幅度"], rows) : "没有可用的到期日") +
      `\n\n**持仓量最集中的行权价**（45 天内合计）\n` +
      `- 看涨：${calls.map((x) => `${fmt(x.strike)}（${x.oi.toLocaleString("en-US")} 张）`).join("、") || "n/a"}\n` +
      `- 看跌：${puts.map((x) => `${fmt(x.strike)}（${x.oi.toLocaleString("en-US")} 张）`).join("、") || "n/a"}\n` +
      `这些价位附近做市商的对冲买卖较多，常有吸引或阻挡价格的作用，但不是支撑阻力的证明。\n\n` +
      (await ivSection(sym, earn)) +
      "\n\n" +
      (await pcSection(sym))
    );
  },
});

tools.push({
  name: "sf_mood",
  label: "SF: 市场情绪",
  description:
    "整体市场情绪：CNN 恐惧贪婪指数（股市，0–100，含 1 周 / 1 个月 / 1 年前）和加密恐惧贪婪指数（alternative.me）；给出加密货币代码时，再加 OKX 永续合约的资金费率（当前和 7 天平均）、持仓量、多空账户比。",
  params: { symbol: Type.Optional(Type.String({ description: "可选：加密货币代码（BTCUSDT、ETH-USD）时附带衍生品数据" })) },
  async run(p, signal) {
    const parts: string[] = [];
    const crypto = p.symbol ? resolveSymbol(p.symbol) : undefined;
    try {
      const j = await getJson("https://production.dataviz.cnn.io/index/fearandgreed/graphdata", signal);
      const f = j.fear_and_greed;
      parts.push(
        `**CNN 恐惧贪婪指数**（股市，0 极度恐惧 – 100 极度贪婪，更新于 ${String(f.timestamp).slice(0, 16).replace("T", " ")} UTC）\n` +
          `- 现在 **${fmt(f.score, 0)}（${f.rating}）**；前一日 ${fmt(f.previous_close, 0)}，1 周前 ${fmt(f.previous_1_week, 0)}，1 个月前 ${fmt(f.previous_1_month, 0)}，1 年前 ${fmt(f.previous_1_year, 0)}\n` +
          `- 来源是 CNN 网站的内部数据接口，不是公开 API。`,
      );
    } catch (e) {
      parts.push(`**CNN 恐惧贪婪指数**：获取失败（${(e as Error).message}），请写"股市情绪指数：数据缺失"。`);
    }
    try {
      const j = await getJson("https://api.alternative.me/fng/?limit=31", signal);
      const d = j.data ?? [];
      const v = (i: number) => (d[i] ? `${d[i].value}（${d[i].value_classification}）` : "n/a");
      parts.push(`**加密恐惧贪婪指数**（alternative.me，0–100，每天更新）\n- 今天 **${v(0)}**；1 周前 ${v(7)}；30 天前 ${v(30)}`);
    } catch (e) {
      parts.push(`**加密恐惧贪婪指数**：获取失败（${(e as Error).message}）。`);
    }
    if (crypto?.crypto) {
      const inst = okxSwap(crypto.sym);
      const base = inst.split("-")[0];
      const [fr, hist, oi, ls] = await Promise.all([
        getJson(`https://www.okx.com/api/v5/public/funding-rate?instId=${inst}`, signal).catch(() => null),
        getJson(`https://www.okx.com/api/v5/public/funding-rate-history?instId=${inst}&limit=21`, signal).catch(() => null),
        getJson(`https://www.okx.com/api/v5/public/open-interest?instType=SWAP&instId=${inst}`, signal).catch(() => null),
        getJson(`https://www.okx.com/api/v5/rubik/stat/contracts/long-short-account-ratio?ccy=${base}&period=1D`, signal).catch(() => null),
      ]);
      const rate = Number(fr?.data?.[0]?.fundingRate);
      const past = (hist?.data ?? []).map((x: any) => Number(x.realizedRate ? x.realizedRate : x.fundingRate)).filter(Number.isFinite);
      const avg = past.length ? past.reduce((a: number, b: number) => a + b, 0) / past.length : NaN;
      const lsRows: [string, string][] = (ls?.data ?? []).slice(0, 8);
      parts.push(
        `**${base} 永续合约（OKX ${inst}）**\n` +
          `- 资金费率：当前 ${Number.isFinite(rate) ? `${(rate * 100).toFixed(4)}%` : "n/a"} / 8 小时（年化约 ${Number.isFinite(rate) ? pct(rate * 3 * 365) : "n/a"}）；最近 ${past.length} 期平均 ${Number.isFinite(avg) ? `${(avg * 100).toFixed(4)}%` : "n/a"}（年化约 ${pct(avg * 3 * 365)}）\n` +
          `  正 = 多头付钱给空头（多头拥挤），负 = 空头拥挤。年化超过 30% 一般算过热。\n` +
          `- 持仓量：${oi?.data?.[0] ? `${Number(oi.data[0].oiCcy).toLocaleString("en-US", { maximumFractionDigits: 0 })} ${base}（约 ${usd(Number(oi.data[0].oiUsd))}）` : "n/a"}\n` +
          `- 多空账户比（持多账户数 ÷ 持空账户数，每日）：${lsRows.length ? lsRows.map(([t, v]) => `${ymd(Number(t) / 1000)} ${v}`).join("，") : "n/a"}\n` +
          `- 注意：只是 OKX 一家交易所的数据，Binance 和 Bybit 在美国无法访问。`,
      );
    }
    return `## 市场情绪（获取于 ${stamp()} UTC）\n\n${parts.join("\n\n")}\n\n情绪指标是反向参考：极度贪婪时追高风险大，极度恐惧时不等于马上见底。`;
  },
});

export default function sentimentExtension(pi: ExtensionAPI) {
  tools.forEach((spec, i) =>
    pi.registerTool({
      name: spec.name,
      label: spec.label,
      description: spec.description,
      parameters: Type.Object(spec.params),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      ...(i === 0
        ? {
            promptGuidelines: [
              "sf_* tools return dated positioning, options and sentiment data. Quote every number with its date and source; positioning data lags (short interest ~2 weeks, 13F ~6 weeks) and must be labelled so.",
            ],
          }
        : {}),
      async execute(_id, params, signal) {
        const text = await spec.run(params as Record<string, any>, signal);
        return { content: [{ type: "text", text }], details: {} };
      },
    }),
  );
}
