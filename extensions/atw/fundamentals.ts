import { lastClosedDate } from "../market-data";
import { big, pct, quoteSummary, raw, timeseries, type Point } from "../fa";

const labels = { revenue: "营收", profit: "净利润", operating: "经营现金流", capex: "资本开支", free: "自由现金流" };
type Field = keyof typeof labels;
type Quarter = { values: Partial<Record<Field, number>>; conflicts: Map<Field, string> };
export type Sensitivity = { multiple: number; growth: string }[];
type Snapshot = {
  quarter?: string;
  website?: string;
  scenarios?: Sensitivity;
  earnings?: string;
  cashFlowAvailable?: boolean;
  valuation?: string;
  source: string;
  gaps?: string[];
  conflicts?: string[];
  checks?: string[];
};
type Quote = {
  assetProfile?: { website?: string };
  price?: { symbol?: string; regularMarketTime?: unknown; regularMarketPrice?: unknown; currency?: string };
  defaultKeyStatistics?: { trailingEps?: unknown };
  summaryDetail?: { trailingPE?: unknown };
  financialData?: { financialCurrency?: string };
  cashflowStatementHistoryQuarterly?: {
    cashflowStatements?: {
      endDate?: { fmt?: string };
      totalCashFromOperatingActivities?: unknown;
      capitalExpenditures?: unknown;
      freeCashFlow?: unknown;
    }[];
  };
  incomeStatementHistoryQuarterly?: {
    incomeStatementHistory?: { endDate?: { fmt?: string }; totalRevenue?: unknown; netIncome?: unknown }[];
  };
};

function quarterly(q: Quote, series: Record<string, Point[]>, cutoff: string) {
  const quarters = new Map<string, Quarter>();
  function add(day: string | undefined, key: Field, value: number) {
    if (
      !day ||
      !/^\d{4}-\d\d-\d\d$/.test(day) ||
      day > cutoff ||
      !Number.isFinite(Date.parse(day)) ||
      new Date(day).toISOString().slice(0, 10) !== day ||
      !Number.isFinite(value)
    )
      return;
    const row: Quarter = quarters.get(day) ?? { values: {}, conflicts: new Map() };
    if (row.conflicts.has(key)) return;
    const original = row.values[key];
    if (original !== undefined && original !== value) {
      row.conflicts.set(key, `${day} ${labels[key]}在 Yahoo 数据中不一致（${original} 与 ${value}），已排除。`);
      delete row.values[key];
    } else row.values[key] = value;
    quarters.set(day, row);
  }
  for (const [type, key] of Object.entries({
    quarterlyTotalRevenue: "revenue",
    quarterlyNetIncome: "profit",
    quarterlyOperatingCashFlow: "operating",
    quarterlyFreeCashFlow: "free",
    quarterlyCapitalExpenditure: "capex",
  } as const)) {
    for (const point of series[type] ?? []) add(point.date, key, point.value);
  }
  for (const item of q.incomeStatementHistoryQuarterly?.incomeStatementHistory ?? []) {
    add(item.endDate?.fmt, "revenue", raw(item.totalRevenue));
    add(item.endDate?.fmt, "profit", raw(item.netIncome));
  }
  for (const item of q.cashflowStatementHistoryQuarterly?.cashflowStatements ?? []) {
    add(item.endDate?.fmt, "operating", raw(item.totalCashFromOperatingActivities));
    add(item.endDate?.fmt, "capex", raw(item.capitalExpenditures));
    add(item.endDate?.fmt, "free", raw(item.freeCashFlow));
  }
  const dates = [...quarters.keys()].sort().reverse();
  if (!dates.length) return { gaps: [`截至 ${cutoff} 未取得季度财务数据。`] };
  const day = dates[0];
  const { values, conflicts } = quarters.get(day)!;
  const { revenue, profit, operating, capex } = values;
  const gaps: string[] = [];
  const checks: string[] = [];
  const cashSources = [
    q.cashflowStatementHistoryQuarterly?.cashflowStatements?.some((item) => item.endDate?.fmt === day) && "现金流量表",
    ["quarterlyOperatingCashFlow", "quarterlyFreeCashFlow", "quarterlyCapitalExpenditure"].some((type) =>
      series[type]?.some((point) => point.date === day),
    ) && "时间序列",
  ].filter(Boolean);
  if (cashSources.length) checks.push(`${day} 现金流资料来自 Yahoo ${cashSources.join("和")}。`);
  const currency = q.financialData?.financialCurrency;
  const knownCurrency = currency && /^[A-Z]{3}$/.test(currency);
  if (!knownCurrency) gaps.push(`${day} 财报币种待核实。`);
  if (Date.parse(cutoff) - Date.parse(day) > 150 * 86400000) gaps.push(`最新可见季末 ${day} 距查询日超过 150 天，需核对更新披露。`);
  const facts = [`截至 ${day} 的季度（${knownCurrency ? currency : "币种待核实"}）`];
  let free = values.free;
  const derived = free === undefined;
  if (operating !== undefined && capex !== undefined && capex <= 0 && !conflicts.has("free")) {
    const calculated = operating + capex;
    if (Number.isFinite(calculated)) {
      if (free !== undefined && free !== calculated) {
        conflicts.set("free", `${day} 自由现金流直接值 ${free} 与同季推算值 ${calculated} 不一致，已排除。`);
        free = undefined;
      } else {
        free = calculated;
        checks.push(
          `${day} 自由现金流${derived ? "按同季数据推算" : "与同季推算相符"}（经营现金流 ${big(operating)} 减资本开支 ${big(-capex)}）。`,
        );
      }
    }
  }
  if (revenue === undefined) gaps.push(`${day} 营收缺失或待核实。`);
  if (profit === undefined) gaps.push(`${day} 净利润缺失或待核实。`);
  if (revenue !== undefined) {
    facts.push("营收 " + big(revenue));
    const priorDate = dates.find((d) => d < day && quarters.get(d)?.values.revenue !== undefined);
    if (priorDate) {
      const prior = quarters.get(priorDate)!.values.revenue!;
      const days = (Date.parse(day) - Date.parse(priorDate)) / 86400000;
      if (prior > 0 && days >= 80 && days <= 100) facts.push("环比 " + pct(revenue / prior - 1));
    }
  }
  if (profit !== undefined) facts.push("净利润 " + big(profit));
  if (profit !== undefined && revenue !== undefined && revenue > 0) facts.push("净利率 " + pct(profit / revenue));
  if (operating !== undefined) facts.push("经营现金流 " + big(operating));
  if (free !== undefined) {
    facts.push("自由现金流 " + big(free) + (derived ? "（推算，经营现金流减资本开支）" : "（直接取数）"));
    if (profit !== undefined && profit > 0) facts.push("现金转化率 " + pct(free / profit) + "（自由现金流 / 净利润）");
  } else {
    gaps.push(`${day} 自由现金流缺失或待核实，无法用同季现金流量表和时间序列确认。`);
    const prior = dates.find((d) => d < day && quarters.get(d)?.values.free !== undefined);
    facts.push("本季自由现金流缺失" + (prior ? `（最近一期 ${prior} 为 ${big(quarters.get(prior)!.values.free!)}）` : ""));
  }
  return {
    quarter: day,
    cashFlowAvailable: free !== undefined,
    earnings: facts.join("，") + "。未核对事前预期，无法判断是否超预期。",
    checks,
    conflicts: [...conflicts.values()],
    gaps,
  };
}

function sensitivity(q: Quote, now: number) {
  let pe = raw(q.summaryDetail?.trailingPE);
  const derived = !Number.isFinite(pe);
  if (derived) {
    const price = raw(q.price?.regularMarketPrice);
    const eps = raw(q.defaultKeyStatistics?.trailingEps);
    const currency = q.price?.currency;
    if (!(price > 0 && eps > 0 && currency && /^[A-Z]{3}$/.test(currency) && currency === q.financialData?.financialCurrency)) return;
    pe = price / eps;
  }
  const priceTime = raw(q.price?.regularMarketTime) * 1000;
  if (!(pe > 0 && Number.isFinite(pe) && priceTime > 0 && priceTime <= now)) return;
  if (new Date(priceTime).toISOString().slice(0, 10) < lastClosedDate("yahoo", "America/New_York", now)) return;
  const scenarios = [15, 20, 25].map((multiple) => ({ multiple, growth: pct(1.1 * (pe / multiple) ** (1 / 3) - 1, 2) }));
  const rows = scenarios.map((s) => `${s.multiple}× → ${s.growth}`);
  return {
    scenarios,
    valuation: `报价日 ${new Date(priceTime).toISOString().slice(0, 10)}，滚动市盈率 ${pe.toFixed(2)}×${derived ? "（按同币种报价与滚动每股收益推算）" : ""}。示例假设持有 3 年、要求年回报 10%、忽略分红。期末市盈率与所需 EPS 年复合增长率分别为 ${rows.join("、")}。平台 EPS 口径未核实，情景只展示假设敏感性。`,
  };
}

export async function gatherFundamentals(
  symbol: string,
  now: number,
  signal: AbortSignal,
  fetchers = { quoteSummary, timeseries },
): Promise<Snapshot> {
  const source = `Yahoo Finance · ${symbol} · 查询时间 ${new Date(now).toISOString()} · quoteSummary / fundamentals-timeseries`;
  const [summary, series] = await Promise.allSettled([
    fetchers.quoteSummary(
      symbol,
      [
        "price",
        "assetProfile",
        "summaryDetail",
        "defaultKeyStatistics",
        "financialData",
        "incomeStatementHistoryQuarterly",
        "cashflowStatementHistoryQuarterly",
      ],
      signal,
    ),
    fetchers.timeseries(
      symbol,
      ["quarterlyTotalRevenue", "quarterlyNetIncome", "quarterlyOperatingCashFlow", "quarterlyFreeCashFlow", "quarterlyCapitalExpenditure"],
      signal,
    ),
  ]);
  const q: Quote = summary.status === "fulfilled" && summary.value ? summary.value : {};
  const verified = q.price?.symbol && q.price.symbol !== symbol ? {} : q;
  return {
    source,
    website: typeof verified.assetProfile?.website === "string" ? verified.assetProfile.website : undefined,
    ...quarterly(verified, series.status === "fulfilled" ? series.value : {}, new Date(now).toISOString().slice(0, 10)),
    ...sensitivity(verified, now),
  };
}
