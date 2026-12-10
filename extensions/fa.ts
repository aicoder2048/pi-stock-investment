/**
 * fa.ts — pi extension: fundamental-analysis tools (prefix `fa_`), data from Yahoo Finance.
 *
 *   fa_overview    profile, valuation multiples, margins, growth, balance sheet, ownership
 *   fa_financials  quarterly + annual income statements, cash flow, debt / cash / equity trends
 *   fa_estimates   consensus EPS / revenue estimates, revisions, beat / miss history,
 *                  analyst ratings and price targets, next earnings date
 *   fa_compare     valuation and quality side by side for several tickers (peer comparison)
 *
 * News lives with the news & catalyst analyst (news.ts), so the same story is not counted twice.
 *
 * Yahoo's quoteSummary API needs a cookie + crumb; it is fetched once and refreshed on 401.
 * Covers stocks, ETFs and ADRs. Crypto has no fundamentals here.
 *
 * Load with: pi -e ./extensions/fa.ts
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";

// ============================================================================
// Yahoo client
// ============================================================================

const UA = { "User-Agent": "Mozilla/5.0 (Macintosh) pi-fa-extension" };

let session: { cookie: string; crumb: string; at: number } | null = null;
const SESSION_MS = 30 * 60_000;

async function yahooSession(signal?: AbortSignal, force = false) {
  if (session && !force && Date.now() - session.at < SESSION_MS) return session;
  const r = await fetch("https://fc.yahoo.com", { headers: UA, redirect: "manual", signal });
  const cookie = (r.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
  if (!cookie) throw new Error("Yahoo 没有返回 cookie，无法获取 crumb（可能被限流，稍后再试）");
  const cr = await fetch("https://query1.finance.yahoo.com/v1/test/getcrumb", { headers: { ...UA, cookie }, signal });
  const crumb = (await cr.text()).trim();
  if (!cr.ok || !crumb || crumb.includes("<") || crumb.includes("{")) throw new Error(`获取 Yahoo crumb 失败（HTTP ${cr.status}）`);
  session = { cookie, crumb, at: Date.now() };
  return session;
}

export async function yahooGet(url: string, signal?: AbortSignal): Promise<any> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const s = await yahooSession(signal, attempt > 0);
    const u = `${url}${url.includes("?") ? "&" : "?"}crumb=${encodeURIComponent(s.crumb)}`;
    const res = await fetch(u, { headers: { ...UA, cookie: s.cookie }, signal });
    if (res.status === 401 && attempt === 0) continue;
    if (!res.ok) throw new Error(`Yahoo 请求失败 HTTP ${res.status}: ${url}\n${(await res.text()).slice(0, 300)}`);
    return res.json();
  }
  throw new Error("Yahoo 认证失败（crumb 无效）");
}

const cache = new Map<string, { at: number; data: any }>();
const CACHE_MS = 5 * 60_000;

async function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data as T;
  const data = await load();
  cache.set(key, { at: Date.now(), data });
  return data;
}

export async function quoteSummary(symbol: string, modules: string[], signal?: AbortSignal): Promise<any> {
  const sym = normalizeSymbol(symbol);
  return cached(`qs|${sym}|${modules.join(",")}`, async () => {
    const data = await yahooGet(
      `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(sym)}?modules=${modules.join(",")}`,
      signal,
    );
    const r = data?.quoteSummary?.result?.[0];
    if (!r) throw new Error(`Yahoo 没有 ${sym} 的基本面数据：${data?.quoteSummary?.error?.description ?? "空结果"}`);
    return r;
  });
}

export interface Point {
  date: string;
  value: number;
}

/** Yahoo fundamentals time series → { type: points sorted by date }. Missing types map to []. */
export async function timeseries(symbol: string, types: string[], signal?: AbortSignal): Promise<Record<string, Point[]>> {
  const sym = normalizeSymbol(symbol);
  return cached(`ts|${sym}|${types.join(",")}`, async () => {
    const now = Math.floor(Date.now() / 1000);
    const data = await yahooGet(
      `https://query1.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries/${encodeURIComponent(sym)}` +
        `?type=${types.join(",")}&period1=${now - 6 * 365 * 86400}&period2=${now}`,
      signal,
    );
    const out: Record<string, Point[]> = Object.fromEntries(types.map((t) => [t, []]));
    for (const r of data?.timeseries?.result ?? []) {
      const k = r?.meta?.type?.[0];
      if (!k) continue;
      out[k] = (r[k] ?? [])
        .filter((p: any) => p && Number.isFinite(p?.reportedValue?.raw))
        .map((p: any) => ({ date: p.asOfDate, value: p.reportedValue.raw }))
        .sort((a: Point, b: Point) => a.date.localeCompare(b.date));
    }
    return out;
  });
}

// ============================================================================
// Helpers (pure, exported for tests)
// ============================================================================

export function normalizeSymbol(s: string): string {
  const sym = s.trim().toUpperCase();
  if (!sym) throw new Error("需要 symbol，如 NVDA、AAPL、0700.HK");
  if (/^[A-Z0-9]{2,}(USDT|USDC|FDUSD|BUSD)$/.test(sym) || /-USD$/.test(sym))
    throw new Error(`${sym} 看起来是加密货币。基本面工具只覆盖股票 / ETF，加密货币请交给技术分析师。`);
  return sym;
}

/** Yahoo fields are {raw, fmt} objects, plain numbers, or {} when missing. */
export const raw = (x: any): number => (typeof x === "number" ? x : Number.isFinite(x?.raw) ? x.raw : NaN);
const ok = (x: number) => Number.isFinite(x);

/** 1.16T / 96.2B / 450M / 12.3K, keeping sign. */
export function big(x: number): string {
  if (!ok(x)) return "n/a";
  const a = Math.abs(x);
  const [d, u] = a >= 1e12 ? [1e12, "T"] : a >= 1e9 ? [1e9, "B"] : a >= 1e6 ? [1e6, "M"] : a >= 1e3 ? [1e3, "K"] : [1, ""];
  return `${(x / d).toFixed(u ? 2 : 2).replace(/\.?0+$/, "")}${u}`;
}

export const pct = (x: number, digits = 1) => (ok(x) ? `${(x * 100).toFixed(digits)}%` : "n/a");
export const num = (x: number, digits = 2) => (ok(x) ? x.toFixed(digits) : "n/a");

/** (cur − prev) / |prev| */
export const growth = (cur: number, prev: number) => (ok(cur) && ok(prev) && prev !== 0 ? (cur - prev) / Math.abs(prev) : NaN);

function table(headers: string[], rows: string[][]): string {
  return [`| ${headers.join(" | ")} |`, `|${"---|".repeat(headers.length)}`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
}

const today = () => new Date().toISOString().slice(0, 10);

function head(title: string, sym: string, name?: string): string {
  return `## ${title}：${sym}${name ? `（${name}）` : ""}\n数据来源 Yahoo Finance · 获取于 ${today()} UTC\n`;
}

// ============================================================================
// Tools
// ============================================================================

const SYMBOL = Type.String({ description: "股票 / ETF 代码（Yahoo 格式），如 NVDA、AAPL、BRK-B、0700.HK、7203.T" });

interface ToolSpec {
  name: string;
  label: string;
  description: string;
  params: Record<string, TSchema>;
  run(p: Record<string, any>, signal?: AbortSignal): Promise<string>;
}

const tools: ToolSpec[] = [];

tools.push({
  name: "fa_overview",
  label: "FA: 公司概况与估值",
  description:
    "公司基本面快照：行业、业务简介、市值、估值倍数（市盈率 TTM / 前瞻、PEG、市销率、市净率、EV/EBITDA）、利润率、增长、ROE、现金与负债、自由现金流、股息、Beta、52 周区间、做空比例和机构持股。",
  params: { symbol: SYMBOL },
  async run(p, signal) {
    const r = await quoteSummary(p.symbol, ["assetProfile", "price", "summaryDetail", "defaultKeyStatistics", "financialData"], signal);
    const sym = normalizeSymbol(p.symbol);
    const pr = r.price ?? {};
    const sd = r.summaryDetail ?? {};
    const ks = r.defaultKeyStatistics ?? {};
    const fd = r.financialData ?? {};
    const ap = r.assetProfile ?? {};
    const price = raw(fd.currentPrice) || raw(pr.regularMarketPrice);
    const lo52 = raw(sd.fiftyTwoWeekLow);
    const hi52 = raw(sd.fiftyTwoWeekHigh);
    const summary = String(ap.longBusinessSummary ?? "").slice(0, 500);
    const fcf = raw(fd.freeCashflow);
    const mcap = raw(pr.marketCap) || raw(sd.marketCap);
    return (
      head("公司概况与估值", sym, pr.longName ?? pr.shortName) +
      `行业：${ap.sector ?? "n/a"} / ${ap.industry ?? "n/a"} · 员工 ${ap.fullTimeEmployees ?? "n/a"} · 货币 ${pr.currency ?? "n/a"}\n` +
      (summary ? `业务：${summary}${summary.length >= 500 ? "…" : ""}\n` : "") +
      `\n**价格与规模**：现价 ${num(price)}，市值 ${big(mcap)}，企业价值 ${big(raw(ks.enterpriseValue))}，52 周 ${num(lo52)}–${num(hi52)}（现价距高点 ${pct(growth(price, hi52))}），Beta ${num(raw(sd.beta) || raw(ks.beta))}\n\n` +
      table(
        ["类别", "指标", "数值"],
        [
          ["估值", "市盈率 TTM", num(raw(sd.trailingPE))],
          ["估值", "前瞻市盈率", num(raw(sd.forwardPE) || raw(ks.forwardPE))],
          ["估值", "PEG", num(raw(ks.pegRatio))],
          ["估值", "市销率 TTM", num(raw(sd.priceToSalesTrailing12Months))],
          ["估值", "市净率", num(raw(ks.priceToBook))],
          ["估值", "EV/营收", num(raw(ks.enterpriseToRevenue))],
          ["估值", "EV/EBITDA", num(raw(ks.enterpriseToEbitda))],
          ["估值", "自由现金流收益率", pct(fcf / mcap, 2)],
          ["盈利能力", "毛利率", pct(raw(fd.grossMargins))],
          ["盈利能力", "营业利润率", pct(raw(fd.operatingMargins))],
          ["盈利能力", "净利率", pct(raw(fd.profitMargins))],
          ["盈利能力", "ROE", pct(raw(fd.returnOnEquity))],
          ["盈利能力", "ROA", pct(raw(fd.returnOnAssets))],
          ["增长", "营收同比（最近一季）", pct(raw(fd.revenueGrowth))],
          ["增长", "盈利同比（最近一季）", pct(raw(fd.earningsGrowth))],
          ["规模", "营收 TTM", big(raw(fd.totalRevenue))],
          ["规模", "EBITDA TTM", big(raw(fd.ebitda))],
          ["规模", "自由现金流 TTM", big(fcf)],
          ["财务健康", "现金", big(raw(fd.totalCash))],
          ["财务健康", "总负债（有息）", big(raw(fd.totalDebt))],
          ["财务健康", "负债/权益（%）", num(raw(fd.debtToEquity), 1)],
          ["财务健康", "流动比率", num(raw(fd.currentRatio))],
          ["股东回报", "股息率", pct(raw(sd.dividendYield), 2)],
          ["股东回报", "派息率", pct(raw(sd.payoutRatio))],
          ["筹码", "做空占流通股", pct(raw(ks.shortPercentOfFloat))],
          ["筹码", "机构持股", pct(raw(ks.heldPercentInstitutions))],
          ["筹码", "内部人持股", pct(raw(ks.heldPercentInsiders))],
        ],
      )
    );
  },
});

tools.push({
  name: "fa_financials",
  label: "FA: 财务报表趋势",
  description:
    "财务报表趋势：最近 4 个季度和最近 4 个财年的营收、毛利、营业利润、净利润（含环比/同比增速与利润率），以及经营现金流、资本开支、自由现金流、现金、有息负债、股东权益的变化。用来判断增长是否在加速/放缓、盈利质量（自由现金流 vs 净利润）和资产负债表。",
  params: { symbol: SYMBOL },
  async run(p, signal) {
    const sym = normalizeSymbol(p.symbol);
    const r = await quoteSummary(sym, ["price", "incomeStatementHistoryQuarterly", "incomeStatementHistory"], signal);
    const ts = await timeseries(
      sym,
      [
        "annualOperatingCashFlow",
        "annualCapitalExpenditure",
        "annualFreeCashFlow",
        "annualCashAndCashEquivalents",
        "annualTotalDebt",
        "annualStockholdersEquity",
        "quarterlyOperatingCashFlow",
        "quarterlyCapitalExpenditure",
        "quarterlyFreeCashFlow",
        "quarterlyCashAndCashEquivalents",
        "quarterlyTotalDebt",
        "quarterlyStockholdersEquity",
        "annualGrossProfit",
        "annualOperatingIncome",
        "quarterlyGrossProfit",
        "quarterlyOperatingIncome",
      ],
      signal,
    );
    // quoteSummary no longer fills grossProfit / operatingIncome; take them from the time series by date
    const fromTs = (key: string, date: string | undefined, fallback: number) => {
      const v = (ts[key] ?? []).find((x) => x.date === date)?.value;
      return v !== undefined ? v : fallback > 0 || fallback < 0 ? fallback : NaN;
    };
    const incomeRows = (list: any[], label: "季度" | "财年") => {
      const pre = label === "季度" ? "quarterly" : "annual";
      const rows = [...(list ?? [])].sort((a, b) => raw(a.endDate) - raw(b.endDate));
      return rows.map((q, i) => {
        const rev = raw(q.totalRevenue);
        const prev = i > 0 ? raw(rows[i - 1].totalRevenue) : NaN;
        return [
          q.endDate?.fmt ?? "?",
          big(rev),
          pct(growth(rev, prev)),
          pct(fromTs(`${pre}GrossProfit`, q.endDate?.fmt, raw(q.grossProfit)) / rev),
          pct(fromTs(`${pre}OperatingIncome`, q.endDate?.fmt, raw(q.operatingIncome)) / rev),
          big(raw(q.netIncome)),
          pct(raw(q.netIncome) / rev),
          label === "季度" ? "环比" : "同比",
        ];
      });
    };
    const q = incomeRows(r.incomeStatementHistoryQuarterly?.incomeStatementHistory, "季度");
    const a = incomeRows(r.incomeStatementHistory?.incomeStatementHistory, "财年");
    const hdr = ["截止日", "营收", "营收增速", "毛利率", "营业利润率", "净利润", "净利率", "增速口径"];
    const series = (prefix: "annual" | "quarterly") => {
      const keys = ["OperatingCashFlow", "CapitalExpenditure", "FreeCashFlow", "CashAndCashEquivalents", "TotalDebt", "StockholdersEquity"];
      const pts = (k: string) => ts[prefix + k] ?? [];
      const dates = [...new Set(keys.flatMap((k) => pts(k).map((x) => x.date)))].sort().slice(-4);
      if (!dates.length) return "（无数据）";
      const get = (k: string, d: string) => pts(k).find((x) => x.date === d)?.value ?? NaN;
      return table(
        ["截止日", "经营现金流", "资本开支", "自由现金流", "现金", "有息负债", "股东权益"],
        dates.map((d) => [d, ...keys.map((k) => big(get(k, d)))]),
      );
    };
    // Earnings quality: annual FCF vs net income, matched by fiscal year end
    const quality = (r.incomeStatementHistory?.incomeStatementHistory ?? [])
      .map((y: any) => {
        const d = y.endDate?.fmt;
        const f = ts.annualFreeCashFlow.find((x) => x.date === d)?.value ?? NaN;
        return ok(f) ? `${d}: 自由现金流/净利润 = ${num(f / raw(y.netIncome))}` : "";
      })
      .filter(Boolean);
    return (
      head("财务报表趋势", sym, r.price?.longName) +
      `\n**最近 4 个季度（利润表）**\n${q.length ? table(hdr, q) : "（无数据）"}\n` +
      `\n**最近 4 个财年（利润表）**\n${a.length ? table(hdr, a) : "（无数据）"}\n` +
      `\n**现金流与资产负债（季度，可能比利润表晚一季）**\n${series("quarterly")}\n` +
      `\n**现金流与资产负债（财年）**\n${series("annual")}\n` +
      (quality.length ? `\n盈利质量：${quality.join("；")}（>1 说明利润有现金支撑）\n` : "")
    );
  },
});

tools.push({
  name: "fa_estimates",
  label: "FA: 预期、评级与财报日",
  description:
    "市场预期：本季/下季/本年/明年的 EPS 与营收一致预期和增速、过去 7/30 天预期上调与下调次数（修正方向）、过去 4 个季度 EPS 超预期/不及预期、分析师评级分布、目标价（均值/最高/最低）、最近的评级变动和下次财报日。",
  params: { symbol: SYMBOL },
  async run(p, signal) {
    const sym = normalizeSymbol(p.symbol);
    const r = await quoteSummary(
      sym,
      ["price", "financialData", "earningsTrend", "earningsHistory", "recommendationTrend", "upgradeDowngradeHistory", "calendarEvents"],
      signal,
    );
    const fd = r.financialData ?? {};
    const price = raw(fd.currentPrice);
    const periodName: Record<string, string> = { "0q": "本季", "+1q": "下季", "0y": "本财年", "+1y": "下财年" };
    const trend = (r.earningsTrend?.trend ?? []).filter((t: any) => periodName[t.period]);
    const trendRows = trend.map((t: any) => [
      `${periodName[t.period]}（${t.endDate ?? "?"}）`,
      num(raw(t.earningsEstimate?.avg)),
      pct(raw(t.earningsEstimate?.growth)),
      big(raw(t.revenueEstimate?.avg)),
      pct(raw(t.revenueEstimate?.growth)),
      `${raw(t.epsRevisions?.upLast7days) || 0}↑ ${raw(t.epsRevisions?.downLast7Days) || raw(t.epsRevisions?.downLast7days) || 0}↓`,
      `${raw(t.epsRevisions?.upLast30days) || 0}↑ ${raw(t.epsRevisions?.downLast30days) || 0}↓`,
      `${num(raw(t.epsTrend?.current))} ← ${num(raw(t.epsTrend?.["90daysAgo"]))}`,
    ]);
    const hist = (r.earningsHistory?.history ?? []).map((h: any) => {
      const est = raw(h.epsEstimate);
      const act = raw(h.epsActual);
      return [h.quarter?.fmt ?? "?", num(est), num(act), pct(growth(act, est)), act >= est ? "超预期" : "不及预期"];
    });
    const rec = r.recommendationTrend?.trend?.[0] ?? {};
    const recTxt = ["strongBuy", "buy", "hold", "sell", "strongSell"].map((k, i) => `${["强买", "买入", "持有", "卖出", "强卖"][i]} ${rec[k] ?? 0}`).join(" · ");
    const changes = (r.upgradeDowngradeHistory?.history ?? [])
      .slice(0, 8)
      .map((h: any) => `- ${new Date(h.epochGradeDate * 1000).toISOString().slice(0, 10)} ${h.firm}：${h.fromGrade || "—"} → ${h.toGrade}（${h.action}）`);
    const earn = r.calendarEvents?.earnings?.earningsDate?.map((d: any) => d.fmt).join(" ~ ");
    return (
      head("市场预期与评级", sym, r.price?.longName) +
      `下次财报日：${earn || "未公布"}\n` +
      `目标价：均值 ${num(raw(fd.targetMeanPrice))}（较现价 ${pct(growth(raw(fd.targetMeanPrice), price))}），最高 ${num(raw(fd.targetHighPrice))}，最低 ${num(raw(fd.targetLowPrice))}，${raw(fd.numberOfAnalystOpinions) || "n/a"} 位分析师；现价 ${num(price)}\n` +
      `评级分布（本月）：${recTxt}\n\n` +
      `**一致预期与修正**\n${trendRows.length ? table(["期间", "EPS 预期", "EPS 增速", "营收预期", "营收增速", "7 天修正", "30 天修正", "EPS 预期 现在←90天前"], trendRows) : "（无数据）"}\n\n` +
      `**过去 4 个季度 EPS**\n${hist.length ? table(["季度", "预期", "实际", "差异", "结果"], hist) : "（无数据）"}\n\n` +
      `**最近评级变动**\n${changes.join("\n") || "（无）"}`
    );
  },
});

tools.push({
  name: "fa_compare",
  label: "FA: 同业对比",
  description: "同业对比：把几只股票的估值（前瞻市盈率、PEG、市销率、EV/EBITDA）、增长、利润率、ROE 和负债放在一张表里，判断目标公司相对同行贵还是便宜。",
  params: {
    symbols: Type.Array(Type.String(), { description: "2–8 个代码，第一个是目标公司，如 [NVDA, AMD, AVGO, INTC]", minItems: 2, maxItems: 8 }),
  },
  async run(p, signal) {
    const syms: string[] = (p.symbols as string[]).map(normalizeSymbol);
    const rows: string[][] = [];
    for (const s of syms) {
      try {
        const r = await quoteSummary(s, ["price", "summaryDetail", "defaultKeyStatistics", "financialData"], signal);
        const sd = r.summaryDetail ?? {};
        const ks = r.defaultKeyStatistics ?? {};
        const fd = r.financialData ?? {};
        rows.push([
          s,
          big(raw(r.price?.marketCap)),
          num(raw(sd.trailingPE), 1),
          num(raw(sd.forwardPE) || raw(ks.forwardPE), 1),
          num(raw(ks.pegRatio)),
          num(raw(sd.priceToSalesTrailing12Months), 1),
          num(raw(ks.enterpriseToEbitda), 1),
          pct(raw(fd.revenueGrowth)),
          pct(raw(fd.grossMargins)),
          pct(raw(fd.operatingMargins)),
          pct(raw(fd.returnOnEquity)),
          num(raw(fd.debtToEquity), 0),
        ]);
      } catch (e) {
        rows.push([s, `取数失败：${(e as Error).message.split("\n")[0]}`, ...new Array(10).fill("")]);
      }
    }
    return (
      `## 同业对比\n数据来源 Yahoo Finance · 获取于 ${today()} UTC · 第一行是目标公司\n\n` +
      table(["代码", "市值", "PE TTM", "前瞻 PE", "PEG", "市销率", "EV/EBITDA", "营收同比", "毛利率", "营业利润率", "ROE", "负债/权益%"], rows)
    );
  },
});

export function getToolSpecs(): readonly ToolSpec[] {
  return tools;
}

// ============================================================================
// Registration
// ============================================================================

export default function faExtension(pi: ExtensionAPI) {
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
              "fa_* tools fetch fundamentals from Yahoo Finance by ticker (NVDA, 0700.HK). Quote their numbers and dates; never estimate financial figures yourself.",
              "fa_* tools do not cover crypto. Say so instead of guessing crypto fundamentals.",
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
