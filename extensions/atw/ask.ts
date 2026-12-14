import { SampleFailure } from "./backtest-data";
import { attributionLimit, eventDays, studyMoves, type Study } from "./event-study";
import { researchPrices, publicNews, type SourceRecord } from "./sources";
import { watchBrief } from "./research-watch";
import { reviewedFeedback } from "./feedback";
import { catalog, plan } from "./skills";
import { signals, type Move } from "./signals";
import { missing, pct, priceReview } from "./roster";
import type { Sensitivity } from "./fundamentals";
import { manage, type ManagerReport } from "./manager";
import { researchServices, type ResearchServices, type Synthesis } from "./research";
import { briefId } from "./handoff";
import { join } from "node:path";
import { convene } from "../committee";
import { dataKey, lastClosedDate } from "../market-data";
import { parseIntent, type Topic } from "./intent";
import { testComponent, type ComponentResult } from "./backtest";
import { submission } from "./inputs";
import { Ledger } from "./ledger";
import { readBoard, attributionReport } from "./queries";

export type MarketSummary = {
  backup?: "Massive";
  start: string;
  end: string;
  close: string;
  stock: string;
  benchmark: string;
  spread: string;
};
type Step = {
  topic?: Topic;
  external?: import("./host").HostSource;
  expert?: import("./research").Issue["expert"];
  studies?: Study[];
  moves?: Move[];
  sessions?: string[];
  disclosures?: import("./disclosures").Disclosure[];
  scenarios?: Sensitivity;
  market?: MarketSummary;
  title: string;
  state: "done" | "missing" | "opinion" | "source";
  finding: string;
  why: string;
  next?: string;
};
export type Brief = {
  symbol: string;
  question: string;
  created: string;
  caseId?: string;
  summary: string;
  steps: Step[];
  experts: boolean;
  automatic?: boolean;
  synthesis?: Synthesis;
  manager?: ManagerReport;
};
type Request = { question: string; caseId?: string; plan?: unknown; automatic?: boolean; experts?: boolean };

function backtestReview(b: ComponentResult): Step {
  const timing = b.timing;
  const rules = b.plan;
  const name = { breakout: "突破", ema_cross: "均线交叉", supertrend: "超级趋势", macd_divergence: "MACD 背离" }[rules.strategy];
  return {
    title: "交易规则验证",
    state: "done",
    finding: `${name} · ${rules.side === "long" ? "做多" : "做空"} · 最多持有 ${rules.max_hold} 日 · 单边成本 ${rules.cost_pct}%\n ${b.start} 至 ${b.end}，${b.trades} 笔平仓。平均每笔 ${b.avgR === null ? "未知" : b.avgR.toFixed(2) + "R"}，最大收盘回撤 ${b.drawdownR.toFixed(2)}R。\n${timing ? `超过 ${timing.betterCount} / ${timing.count} 组移位对照。` : "没有可用的择时对照。"}`,
    why:
      (b.provider ? b.provider + " · " + b.note + " " : "") +
      "R 是每笔计划风险。移位对照把同一信号挪到其他时间，帮助区分择时效果和市场走势。模拟结果未核实实际成交。",
  };
}

function intent(question: string, automatic?: boolean) {
  const { symbol, topics } = parseIntent(question);
  if (
    automatic &&
    ((topics.includes("review") && /持仓|持有|投资逻辑|假设|thesis|holdings?/i.test(question)) ||
      /值得投资|投资价值|能否投资|worth investing/i.test(question))
  ) {
    if (!topics.includes("earnings")) topics.push("earnings");
    if (!topics.includes("valuation")) topics.push("valuation");
  }
  return { symbol, topics };
}

export function preview(root: string, question: string, now = Date.now()) {
  const { symbol, topics } = intent(question, true);
  if (dataKey(symbol).source !== "yahoo") throw Error("自主研究仅支持美股日线");
  const price = priceReview(root, symbol, lastClosedDate("yahoo", "America/New_York", now), true);
  return { symbol, price: price.finding, jobs: plan({ symbol, question, topics, steps: [price], automatic: true }) };
}

export async function ask(
  root: string,
  request: Request,
  now = Date.now(),
  team = convene,
  services: ResearchServices = researchServices,
): Promise<Brief> {
  const { brief } = await collectResearch(root, request, now, services, "brief", team);
  saveBrief(root, brief, process.env, now);
  return brief;
}

export async function collectResearch(
  root: string,
  request: Request,
  now: number,
  services: ResearchServices,
  mode: "brief" | "context",
  team = convene,
) {
  const question = request.question.trim();
  const { symbol, topics } = intent(question, request.automatic);
  const path = join(root, ".atw-review", "ledger.sqlite");
  const board = readBoard(path);
  if (board.error) throw new Error(board.error);
  const candidates = board.cases.filter((c) => c.symbol === symbol && (request.caseId ? c.id === request.caseId : !c.closedAt));
  const historical = board.research.filter((s) => s.symbol === symbol && Date.parse(s.asOf) <= now);
  if (request.caseId && !candidates.length && !historical.some((s) => s.caseId === request.caseId))
    throw new Error("指定的议题与股票不匹配。");
  if (request.plan !== undefined && !topics.includes("backtest")) topics.push("backtest");
  const multipleCases = candidates.length > 1;
  if (multipleCases && (topics.includes("review") || topics.includes("backtest"))) {
    const choices = mode === "brief" ? "\n" + candidates.map((c) => c.id + " " + c.question).join("\n") : "";
    throw new Error("该股票有多个议题，请加 --case 编号选择。" + choices);
  }
  const selected = multipleCases ? undefined : candidates[0];
  const caseId = selected?.id ?? request.caseId;
  const studies = multipleCases
    ? []
    : historical.filter((s) => (caseId ? s.caseId === caseId : !board.cases.some((c) => c.id === s.caseId && c.closedAt)));
  const studyCases = new Set(studies.map((s) => s.caseId));
  if (!caseId && studyCases.size > 1 && topics.some((t) => t === "earnings" || t === "valuation")) {
    const choices = mode === "brief" ? "\n" + [...studyCases].join("\n") : "";
    throw new Error("有多个研究议题，请加 --case 编号选择。" + choices);
  }
  const steps: Step[] = [];
  let daily: Move[] = [];
  const localFindings = mode === "brief" ? new Map<number, string>() : undefined;
  const publicFacts: string[] = [];
  const sources: SourceRecord[] = [];
  const conflicts: string[] = [];
  let refreshed: Awaited<ReturnType<ResearchServices["refreshPrices"]>> = undefined;
  const automatic = request.automatic;
  const includeExperts = mode === "brief" && !!request.experts;
  let facts: Awaited<ReturnType<typeof services.gatherFundamentals>> | undefined;
  const explicitPlan = request.plan === undefined ? undefined : submission(request.plan, root, now);
  if (explicitPlan && (!explicitPlan.backtest || explicitPlan.symbol !== symbol))
    throw new Error("回测文件须包含同一标的的明确技术规则。");
  if (automatic) {
    if (dataKey(symbol).source !== "yahoo") throw Error("自主研究仅支持美股日线");
    console.error("正在核对 " + symbol + " 与 SPY 日线，按需获取公开财务数据…");
    if (includeExperts) catalog();
    const needFacts = topics.some((t) => t === "earnings" || t === "valuation");
    const [financial, refresh] = await Promise.all([
      needFacts ? services.gatherFundamentals(symbol, now, AbortSignal.timeout(16000)).catch(() => undefined) : undefined,
      services.refreshPrices(root, symbol, now).catch(() => [{ ticker: symbol, updated: "failed" as const }]),
    ]);
    facts = financial;
    refreshed = refresh;
  }
  for (const topic of topics) {
    const first = steps.length;
    switch (topic) {
      case "event":
        if (!automatic)
          steps.push(missing("公司公告与监管披露", "本地查询不联网核对公司公告。", "使用 auto --data-only 核对已接入的公开披露。"));
        break;
      case "market": {
        const { daily: returns, ...prices } = await researchPrices(
          root,
          symbol,
          now,
          !!automatic,
          refreshed,
          services,
          sources,
          conflicts,
        );
        daily = returns ?? [];
        steps.push(prices);
        if (prices.state === "done") publicFacts.push(prices.finding);
        break;
      }
      case "earnings":
      case "valuation": {
        const earnings = topic === "earnings";
        const title = earnings ? "财报与原假设" : "估值与隐含增长";
        const matches = studies.filter((s) => s.kind === (earnings ? "thesis_review" : "valuation"));
        const study = matches[0];
        const collected = facts?.[topic];
        if (automatic)
          sources.push({
            scope: earnings ? "财报" : "估值",
            provider: "Yahoo Finance",
            status: earnings && facts?.conflicts?.length ? "conflict" : collected ? "used" : "unavailable",
            detail: collected
              ? earnings
                ? (facts?.quarter ?? "最近季度") + "，平台数据，需核对公司口径。"
                : "估值情景只展示假设敏感性。"
              : "未取得足够的可用字段。",
          });
        if (collected && facts) {
          const source = facts.source;
          publicFacts.push(source + " · " + collected);
          steps.push({
            scenarios: earnings ? undefined : facts.scenarios,
            title: earnings ? "公开财报数据" : "估值敏感性",
            state: "source",
            finding: collected,
            why: source + (earnings ? "。公开数据无法替代事前冻结的假设。" : "。情景假设不代表一致预期。"),
          });
          if (!study) break;
        } else if (automatic) {
          steps.push(
            missing(
              earnings ? "本次财报取数" : "本次估值计算",
              earnings ? "数据源未提供足够的可用字段。" : "没有可核对的近期正滚动市盈率，无法测算隐含增长。",
              "请稍后重试，核对提供方与披露日期。",
            ),
          );
          if (!study) break;
        }
        if (!study)
          steps.push(
            earnings
              ? missing(
                  title,
                  studies.some((s) => s.kind === "expectations") ? "已有事前预期，尚无对应披露复评。" : "没有可核对的财报复评记录。",
                  "核对已发布财报、报告期与事前预期。缺少事前记录时不要补写。",
                )
              : missing(
                  title,
                  "没有匹配的估值情景。",
                  "补充同一时点的股价、过去十二个月稀释每股收益、投资年限、要求回报和期末市盈率假设。",
                ),
          );
        else {
          const date = study.asOf.slice(0, 10);
          localFindings?.set(steps.length, `历史研究 · ${date} · ${study.caseId}\n${study.summary}`);
          steps.push({
            title,
            state: "done",
            finding: `历史研究 · ${date}\n${study.summary}`,
            why: earnings
              ? "依据本地已登记的披露复评，请核对报告期与后续更正。"
              : "增长要求随期末市盈率而变。历史情景未按今天的价格重算。",
          });
        }
        break;
      }
      case "backtest": {
        let receipt = selected?.runs.find((r) => r.decisionId && r.decisionId === selected.currentDecisionId)?.backtest;
        if (explicitPlan?.backtest) {
          try {
            receipt = await testComponent(root, explicitPlan, explicitPlan.backtest, automatic ? "auto" : "local");
          } catch (error) {
            if (!automatic) throw error;
            const detail = error instanceof SampleFailure ? error.message : "指定回测未能完成。";
            const status = error instanceof SampleFailure ? error.status : "unavailable";
            if (status === "conflict") conflicts.push(detail);
            sources.push({ scope: "回测日线", provider: "自动取样", status, detail });
            steps.push(missing("交易规则验证", detail, "核对样本截止日、日线和方案参数，保留其他研究结果。"));
            break;
          }
        }
        if (receipt) {
          publicFacts.push(backtestReview(receipt).finding);
          if (receipt.provider)
            sources.push({
              scope: "回测日线",
              provider: receipt.provider,
              status: "used",
              detail: receipt.note + " SHA-256 " + receipt.sha256,
            });
        }
        steps.push(
          receipt
            ? backtestReview(receipt)
            : missing(
                "交易规则验证",
                "没有可追溯到当前决议的技术规则回执。",
                "提供原始进出场、方向、期限和成本规则，用 --plan 指定文件。不会代选示例策略。",
              ),
        );
        break;
      }
      case "review": {
        const run = selected?.runs.find((r) => r.decisionId && r.decisionId === selected.currentDecisionId);
        if (!selected || !run) {
          steps.push(missing("决策复盘", "未找到此标的可复盘的当前决议。", "请先核对原议题与委员会记录。持仓本身无法还原买入理由。"));
          break;
        }
        const rows = attributionReport(board, selected.id).rows.filter((s) => s.decisionId === run.decisionId);
        const scores = rows
          .map(
            (s) =>
              `D+${s.horizon} ${s.excess !== null ? "方向超额 " + pct(s.excess) : s.state === "pending" ? "待评分" : s.state === "unavailable" ? "缺价" : "不适用"}`,
          )
          .join("，");
        localFindings?.set(steps.length, `${run.day} · ${run.reason ?? "未记录理由"}\n${scores}`);
        steps.push({
          title: "决策复盘",
          state: "done",
          finding: `${run.day} · 原决议理由仅在本地展示，不推测当时动机。\n${scores}`,
          why: "各期限只取最新评分版本，方向超额不代表账户收益。",
        });
      }
    }
    for (let i = first; i < steps.length; i++) steps[i].topic = topic;
  }
  const event = topics.includes("event") || !!signals(question, steps).event;
  const earnings = topics.includes("earnings") || topics.includes("valuation");
  const checks: string[] = [];

  if (automatic) {
    const price = steps.find((s) => s.market);
    const onBackup = price?.market?.backup === "Massive";
    const merger = /合并|并购|收购|谈判|merger|acquisition|negotiations?/i.test(question);
    const { days: selectedDays, skipped: missingDates } = event
      ? eventDays(daily, price?.market?.start, question)
      : { days: [], skipped: [] };
    const [studies, market, web, report] = await Promise.all([
      studyMoves(symbol, selectedDays, now, services.historicalNews?.()),
      !onBackup &&
        price?.market &&
        services.marketCheck?.(symbol, price.market, now, AbortSignal.timeout(8000)).catch(() => ({
          checks: ["Massive 核查失败。"],
          conflicts: [],
          leads: [],
          sources: [{ scope: "收盘核对", provider: "Massive", status: "unavailable" as const, detail: "请求失败。" }],
        })),
      earnings || event
        ? services.searchWeb?.(
            {
              symbol,
              now,
              earnings,
              quarter: facts?.quarter,
              website: facts?.website,
              event: event ? (merger ? "merger" : "filing") : undefined,
            },
            AbortSignal.timeout(29000),
          )
        : undefined,
      topics.includes("earnings") || event
        ? services.disclosures?.(symbol, now, AbortSignal.timeout(12000), root).catch(() => ({
            items: [],
            checks: ["披露查询失败，无法判断是否有公告。"],
          }))
        : undefined,
    ]);
    if (missingDates.length) {
      const detail =
        "以下日期未做单日归因（缺少连续行情或超出 5 天上限）" +
        missingDates.join("、") +
        "。请用 event-study 核对指定交易日，不能用其他日期替代。";
      checks.push(detail);
      sources.push({ scope: "历史事件", provider: "研究样本", status: "unavailable", detail });
    }
    if (price && studies.length) {
      price.studies = studies;
      const rows = studies.flatMap((s) => (s.news ? [s.news] : []));
      if (rows.length) {
        for (const row of rows)
          sources.push({ scope: "事件 " + row.day, provider: "Massive", status: row.status, detail: row.detail });
      } else
        sources.push({ scope: "历史新闻", provider: "Massive", status: "disabled", detail: "只做异动日行情分解，历史新闻未启用。" });
      const info = "历史异动对照 · " + attributionLimit;
      checks.push(info);
      publicFacts.push(info, ...studies.map((study) => JSON.stringify(study)));
    }
    if (market && price) {
      sources.push(...(market.sources ?? []));
      checks.push(...market.checks);
      conflicts.push(...market.conflicts);
      const notes = [...market.checks, ...market.conflicts, ...market.leads];
      if (notes.length) {
        price.why += "\n" + notes.join("\n");
        publicFacts.push(...notes);
      }
    }
    if (
      price &&
      !onBackup &&
      services.marketCheck &&
      (!market || (!market.sources?.length && !market.checks.length && !market.conflicts.length))
    ) {
      sources.push({ scope: "收盘核对", provider: "Massive", status: "disabled", detail: "未启用或缺少密钥，未做独立收盘核对。" });
    }
    if (services.newsBackup && (event || price) && (!market || !market.leads.length)) {
      const leads = await publicNews(symbol, now, services.newsBackup, sources);
      const marketStep = price ?? steps.find((s) => s.topic === "market");
      if (marketStep && leads.length) marketStep.why += "\n" + leads.join("\n");
      publicFacts.push(...leads);
    }
    if (web) {
      checks.push(...web.checks);
      sources.push(...(web.sources ?? []));
    } else if (services.searchWeb && (earnings || event)) {
      sources.push({ scope: "网页补查", provider: "DeepSeek", status: "disabled", detail: "未启用网页搜索。" });
    }
    if (web?.release) {
      const source = web.release;
      const finding = source.published + " · " + source.detail + " " + source.url;
      steps.push({ state: "source", topic: "earnings", external: source, title: source.title, finding, why: source.impact });
      publicFacts.push(source.title + " · " + finding + " · " + source.impact);
    }
    if (report || web?.items.length) {
      if (report && !Array.isArray(report) && "sources" in report && report.sources) sources.push(...report.sources);
      const title = "公司公告与监管披露";
      const direct = Array.isArray(report) ? report : (report?.items ?? []);
      const byUrl = new Map(direct.map((d) => [d.url, d]));
      for (const d of web?.items ?? []) {
        const prior = byUrl.get(d.url);
        if (!prior?.detail.includes("已读取正文")) byUrl.set(d.url, d);
      }
      const items = [...byUrl.values()];
      const statuses = Array.isArray(report) ? [] : (report?.checks ?? []);
      const status =
        web && statuses.length ? "直连接口 · " + statuses.join(" ") + " 网页补查 · " + web.checks.join(" ") : statuses.join(" ");
      if (items.length) {
        const finding = items.map((item) => item.date + " · " + item.title + " · " + item.detail + " " + item.url).join("\n");
        publicFacts.push([status, finding].filter(Boolean).join("\n"));
        steps.push({
          title,
          state: "source",
          topic: "event",
          disclosures: items,
          finding,
          why: status + " 按披露日期列示。文件索引不能代替正文，事件与异动同日也不能证明因果。",
        });
      } else if (event || !web?.release) {
        steps.push({
          ...missing(
            title,
            status || "没有返回可核验的披露，不能据此认定没有公告。",
            "请区分未执行、查询失败与已查无匹配。未核验原文时不能用标题确认事件。",
          ),
          topic: "event",
        });
      } else if (statuses.length) checks.push("直连接口 · " + statuses.join(" "));
    }
  }
  if (automatic && sources.length) publicFacts.push(...sources.map((s) => s.scope + " · " + s.provider + " · " + s.detail));
  const feedback = mode === "context" || (automatic && includeExperts) ? reviewedFeedback(board, symbol, selected?.id, now) : [];
  const { manager, synthesis } = await manage(
    {
      root,
      symbol,
      topics,
      automatic: mode === "context" || automatic,
      includeExperts,
      question,
      steps,
      publicFacts,
      sources,
      checks,
      conflicts,
      facts,
      feedback,
    },
    team,
    services,
  );
  const displaySteps = steps.map((step, i) => (localFindings?.has(i) ? { ...step, finding: localFindings.get(i)! } : step));
  const gaps = steps.filter((s) => s.state === "missing");
  const verified = steps.filter((s) => s.state === "done");
  const summary = gaps.length
    ? `${verified.length ? "已核对" + verified.map((s) => s.title).join("、") + "。" : ""}尚缺${gaps.map((s) => s.title).join("、")}的可核验证据。`
    : topics.includes("backtest")
      ? "历史回测可查。应同时看风险和择时对照，不能仅凭盈利判断策略有效。"
      : "已整理所选研究证据，请结合适用日期和局限判断。";
  const brief: Brief = {
    symbol,
    question,
    created: new Date(now).toISOString(),
    caseId,
    summary: synthesis?.answer.text ?? manager?.headline ?? summary,
    steps: displaySteps,
    synthesis,
    manager,
    automatic,
    experts: includeExperts,
  };
  return { brief, daily, feedback, topics };
}

export function saveBrief(root: string, brief: Brief, env = process.env, now = Date.now()) {
  const path = join(root, ".atw-review", "ledger.sqlite");
  const id = briefId(brief);
  const ledger = new Ledger(path);
  try {
    ledger.db.exec("CREATE TABLE IF NOT EXISTS briefs(id TEXT PRIMARY KEY,body TEXT NOT NULL)");
    ledger.db.query("INSERT OR REPLACE INTO briefs(id,body) VALUES(?,?)").run(id, JSON.stringify(brief));
    if (env.ATW_RESEARCH_WATCH === "auto" && brief.experts && (brief.automatic || brief.manager?.host) && brief.synthesis) {
      try {
        watchBrief(ledger.db, root, brief, false, env, now);
      } catch (error) {
        console.warn("简报已保存，无法建立研究跟踪。", String(error));
      }
    }
    return id;
  } finally {
    ledger.db.close();
  }
}
