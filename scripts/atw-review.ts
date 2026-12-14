import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parseAtwReviewArgs, pinInput, type AssessmentWorker } from "../extensions/atw-review";
import { createAssess } from "../extensions/atw/assess";
import type { Snapshot, Submission } from "../extensions/atw/contracts";
import { currentSnapshot } from "../extensions/atw/inputs";
import { nextTradingDay, isTradingDay, prevTradingDay } from "../extensions/market-hours";
import { loadHandoff } from "../extensions/atw/handoff";
import { Ledger } from "../extensions/atw/ledger";
import { readBoard, type BoardRun } from "../extensions/atw/queries";
import { refreshPrices } from "../extensions/atw/research";
import { reviewWindow } from "../extensions/atw/roster";
import { EXPERTS } from "../extensions/committee";
import { dataKey, lastClosedDate } from "../extensions/market-data";
import { saveReport } from "../extensions/report";
import { DEFAULT_LIMITS, resolvePortfolio } from "../extensions/rm";
import { writeBoard } from "./atw-dashboard";

export const INTRADAY_TAG = "【盘中紧急复查】";

export function requests(root: string, args: string[], env = process.env) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      question: { short: "q", type: "string", multiple: true },
      context: { type: "string", multiple: true },
      intraday: { type: "boolean" },
      follow: { type: "boolean" },
      brief: { type: "string", multiple: true },
      "quiet-if-same": { type: "boolean" },
      "require-decision": { type: "boolean" },
      "local-prices": { type: "boolean" },
    },
  });
  const alias = ["openai", "deepseek", "ollama"].includes(positionals[0]) ? [positionals.shift()!] : [];
  const symbols = [
    ...new Set(
      positionals
        .flatMap((s) => s.split(","))
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean),
    ),
  ];
  if (!symbols.length || (values.question?.length ?? 0) > 1 || (values.context?.length ?? 0) > 1)
    throw Error('用法：just atw review NVDA [AAPL…] [-q "问题"] [--context "背景"]');
  if (values.brief && (symbols.length !== 1 || values.brief.length !== 1 || !/^[0-9a-f]{64}$/.test(values.brief[0])))
    throw Error("一份研究简报只能用于一次单股评估，请指定完整编号。");
  const inputs = symbols
    .map((symbol) => {
      const question = values.question?.[0] ?? `请研究 ${symbol} 是否值得投资，评估可行方案和风险。`;
      const parsed = parseAtwReviewArgs([...alias, symbol, "-q", question], env);
      if (!("input" in parsed) || dataKey(symbol).source !== "yahoo" || !/^[A-Z][A-Z0-9]*(?:[.-][A-Z])?$/.test(symbol))
        throw Error("仅支持美股代码");
      return parsed.input;
    })
    .map((input) => pinInput(input, root, env));
  return { values, inputs };
}

async function evidence(root: string, symbol: string, local: boolean, now: number): Promise<Snapshot> {
  const latest = lastClosedDate("yahoo", "America/New_York", now);
  const day = isTradingDay(latest) ? latest : prevTradingDay(latest);
  let prices = reviewWindow(root, symbol, day);
  if (!local && !prices.prices) {
    await refreshPrices(root, symbol, now);
    prices = reviewWindow(root, symbol, day);
  }
  if (!prices.prices) throw Error(prices.finding + " " + prices.next);
  const account = existsSync(join(root, "portfolio.json")) ? resolvePortfolio({}, root) : null;
  const limit = account?.limits.max_trade_risk_pct ?? DEFAULT_LIMITS.max_trade_risk_pct;
  const maxRisk = account ? (account.equity * limit) / 100 : 0;
  if (account && (!Number.isFinite(limit) || limit > 100 || !Number.isFinite(maxRisk) || maxRisk <= 0))
    throw Error("持仓权益或风险上限无效");
  const snapshot = currentSnapshot(
    {
      asOf: new Date(now).toISOString(),
      validUntil: new Date(now + 4 * 3600000).toISOString(),
      day,
      ...prices.prices,
      portfolioHash: null,
      policy: { currency: "USD", maxRisk, sides: account ? ["long"] : [] },
    },
    root,
    now,
  );
  if (snapshot.portfolioHash !== (account?.portfolioHash ?? null)) throw Error("读取期间持仓已变化");
  return snapshot;
}

function announce(title: string, text: string) {
  if (process.platform !== "darwin") return;
  if (process.env.COMMITTEE_NOTIFY !== "off")
    spawnSync("osascript", ["-e", `display notification ${JSON.stringify(text.slice(0, 200))} with title ${JSON.stringify(title)}`], {
      stdio: "ignore",
    });
  if (process.env.COMMITTEE_VOICE === "off") return;
  const dir = mkdtempSync(join(tmpdir(), "review-voice-"));
  try {
    const file = join(dir, "review.txt"),
      audio = join(dir, "review.mp3");
    writeFileSync(file, title + "。" + text.slice(0, 240));
    const tts = spawnSync(
      "edge-tts",
      ["--voice", process.env.COMMITTEE_VOICE_NAME || "zh-CN-XiaoxiaoNeural", "--file", file, "--write-media", audio],
      { stdio: "ignore", timeout: 30000 },
    );
    if (tts.status === 0) spawnSync("afplay", [audio], { stdio: "ignore" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const action = { approve: "批准", reject: "否决", defer: "暂缓" };
function conclusion(r: BoardRun) {
  if (!r.action) return "未形成决议";
  return [action[r.action as keyof typeof action], r.draftSide, r.quantity].join(" · ");
}

export async function deliver(root: string, path: string, runId: string, request: Submission, quiet: boolean) {
  const { symbol, model, question } = request;
  const runs = readBoard(path)
    .cases.filter((c) => c.symbol === symbol)
    .flatMap((c) => c.runs);
  const run = runs.find((r) => r.id === runId);
  if (!run) throw Error("未找到刚保存的评估");
  const previous = runs
    .filter((r) => r.id !== runId && r.workflow !== "legacy@1" && r.decisionId)
    .sort((a, b) => b.decidedAt!.localeCompare(a.decidedAt!))[0];
  const change = previous ? "上次 ATW 决议 " + conclusion(previous) + " → 本次 " + conclusion(run) : "本次 " + conclusion(run);
  const answer = [
    change,
    run.missing || run.reason,
    run.risk && "风控 · " + run.risk,
    run.redteam && "反方 · " + run.redteam,
    run.redTeamResponse,
    request.handoff && "关联简报 · " + request.handoff.id,
    run.planning && (run.planning.source === "ai" ? "AI 研究经理选人" : "规则回退") + " · " + run.planning.reason,
    run.roster?.length ? "研究分工" : "本轮复用研究简报，未重复派工。",
    ...(run.roster ?? []).map((j) => (EXPERTS[j.expert as keyof typeof EXPERTS]?.name ?? j.expert) + " · " + j.purpose),
  ]
    .filter(Boolean)
    .join("\n\n");
  console.log(answer);
  const experts = run.steps.flatMap((s) => {
    const expert = Object.hasOwn(EXPERTS, s.key) && EXPERTS[s.key as keyof typeof EXPERTS];
    return expert
      ? [
          {
            name: expert.name,
            ok: s.state === "done",
            status: s.state,
            ms: Date.parse(s.finished!) - Date.parse(s.started),
            tools: s.tools.length,
          },
        ]
      : [];
  });
  const intraday = request.review?.intraday;
  if (process.env.COMMITTEE_REPORT !== "off") {
    try {
      console.log(
        await saveReport({
          question: symbol + " " + question,
          answer,
          model,
          experts,
          when: new Date(),
          intraday,
          dir: join(root, "reports", intraday ? "intraday" : ""),
        }),
      );
    } catch (e) {
      console.warn("PDF 生成失败", (e as Error).message);
    }
  }
  if (!quiet || !run.action || !previous || conclusion(previous) !== conclusion(run) || previous.reason !== run.reason)
    announce("ATW " + symbol, change + "。" + (run.missing || run.reason));
}

function followRules(day: string): Submission["rules"] {
  const rules: Submission["rules"] = [];
  for (let i = 1; i <= 20; i++) {
    day = nextTradingDay(day);
    if (i === 5 || i === 20) rules.push({ date: day, expires: day });
  }
  return rules;
}

export async function review(root: string, args: string[], worker?: AssessmentWorker) {
  const { values, inputs } = requests(root, args);
  const path = join(root, ".atw-review", "ledger.sqlite");
  let failed = false;
  for (const { symbol, question, model } of inputs) {
    try {
      const intraday = !!values.intraday;
      const snapshot = await evidence(root, symbol, !!values["local-prices"], Date.now());
      const handoff = values.brief && loadHandoff(root, values.brief[0], symbol, snapshot);
      const request: Submission = {
        ...(handoff ? { handoff } : {}),
        requestId: crypto.randomUUID(),
        symbol,
        model,
        question: (intraday ? INTRADAY_TAG : "") + (!values.question && handoff ? handoff.question : question),
        review: { intraday, context: values.context?.[0] },
        snapshot,
        direction: values.follow ? "long" : null,
        benchmark: "SPY",
        rules: values.follow ? followRules(snapshot.day) : [],
      };
      const ledger = new Ledger(path);
      try {
        const { caseId, runId } = ledger.submit(request);
        console.log(`${symbol} · ATW 议题 ${caseId} · 研究经理规划中 · 仅供研究\n恢复命令 just atw resume ${runId}`);
        const run = await ledger.resume(runId, createAssess(root, worker), (input) => currentSnapshot(input.snapshot, root));
        writeBoard(root);
        if (run.state !== "done" || !run.result) throw Error(run.error || run.state);
        await deliver(root, path, runId, request, !!values["quiet-if-same"]);
        if (values.follow && run.result.kind === "decision")
          console.log("盘后复评日期 " + request.rules.map((r) => r.date).join("、") + "。需要运行 ATW 盘后扫描。");
        if (values.follow && run.result.kind === "no_proposal") console.log("未形成决议，未建立复评条件。");
        if (values["require-decision"] && run.result.kind !== "decision") throw Error("没有形成新决议，保留旧监控");
      } finally {
        ledger.db.close();
      }
    } catch (e) {
      failed = true;
      console.error(symbol, (e as Error).message);
    }
  }
  return failed ? 1 : 0;
}
