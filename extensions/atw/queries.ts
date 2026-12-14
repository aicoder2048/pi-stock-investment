import { readResearchWatches, type ResearchWatch } from "./research-watch";
import { readEventWatch } from "./event-watch";
import type { Brief } from "./ask";
import { classifyResponse } from "./response";
import { attribute, type Attribution } from "./attribution";
import type { ComponentResult } from "./backtest";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import type { Submission, WatchUpdate } from "./contracts";
import { savedWatchSummary } from "./ledger";
import { readUpdate, unverifiedUpdate } from "./watch-update";

export interface Board {
  briefs?: Brief[];
  researchWatches?: ResearchWatch[];
  events?: ReturnType<typeof readEventWatch>;
  cases: BoardCase[];
  research: Research[];
  error?: string;
}

export interface BoardCase {
  briefId?: string | null;
  id: string;
  symbol: string;
  question: string;
  benchmark: string;
  direction: Submission["direction"];
  created: string;
  closedAt: string | null;
  currentDecisionId: string | null;
  runs: BoardRun[];
  watches: {
    decisionId: string;
    ruleId: number;
    state: string;
    cursor: string;
    expires: string;
    below: number | null;
    above: number | null;
    date: string | null;
  }[];
  hits: {
    decisionId: string;
    ruleId: number;
    day: string;
    detected: string;
    revision: string;
    runId: string | null;
    close: number | null;
  }[];
  scores: {
    reviewedAt: string | null;
    attribution: Attribution | null;
    decisionId: string;
    horizon: number;
    state: string;
    revision: string;
    created: string;
    directional: number | null;
    benchmark: number | null;
    excess: number | null;
    end: string | null;
    reason: string | null;
  }[];
  responses: { decisionId: string; choice: string; reason: string; created: string }[];
}

export interface BoardRun {
  update?: WatchUpdate;
  planning?: Pick<import("./planner").ResearchPlan, "source" | "reason">;
  roster?: { expert: string; purpose: string }[];
  draftSide: Submission["direction"];
  entry?: number | null;
  stop?: number | null;
  holdingDays?: number | null;
  decidedAt: string | null;
  backtest: ComponentResult | null;
  id: string;
  state: string;
  workflow: string;
  model: string;
  day: string;
  close: number;
  created: string;
  asOf: string;
  validUntil: string;
  supersededEarnings: boolean;
  error: string | null;
  parentRunId: string | null;
  baseDecisionId: string | null;
  decisionId: string | null;
  action: string | null;
  quantity: number | null;
  reason: string | null;
  risk: string | null;
  redteam: string | null;
  redTeamResponse: string | null;
  missing: string | null;
  steps: {
    key: string;
    started: string;
    finished: string | null;
    state: "done" | "running" | "failed" | "interrupted";
    tools: string[];
  }[];
}

export interface Research {
  method: string;
  asOf: string;
  kind: string;
  summary: string;
  caseId: string | null;
  symbol: string | null;
}

function readResearch(db: Database): Research[] {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='method_runs'").get()) return [];
  return db
    .query<Research, []>(
      `
    SELECT method, asOf, json_extract(result,'$.kind') AS kind,
      json_extract(input,'$.caseId') AS caseId, json_extract(input,'$.symbol') AS symbol,
      CASE json_extract(result,'$.kind')
        WHEN 'expectations' THEN json_extract(result,'$.period') || ' · 冻结 ' || json_array_length(result,'$.hypotheses') || ' 项假设'
        WHEN 'thesis_review' THEN json_extract(result,'$.period') || ' · 披露 ' || json_extract(result,'$.disclosure.version') || ' · ' || (
          SELECT group_concat(json_extract(value,'$.hypothesis.metric') || ' ' || CASE json_extract(value,'$.verdict')
            WHEN 'supported' THEN '支持' WHEN 'weakened' THEN '削弱' WHEN 'refuted' THEN '推翻' ELSE '证据不足' END, '、')
          FROM json_each(result,'$.changes'))
        WHEN 'thesis_check' THEN json_extract(result,'$.metric') || ' · ' || CASE json_extract(result,'$.status')
          WHEN 'refuted' THEN '假设失效，待人工复核' WHEN 'intact' THEN '假设仍成立' ELSE '证据不足' END
        WHEN 'valuation' THEN json_extract(result,'$.years') || ' 年隐含 EPS 年增长 · ' || (
          SELECT group_concat(printf('%g× → %.2f%%',json_extract(value,'$.exitPE'),100*json_extract(value,'$.impliedGrowth')), '、')
          FROM json_each(result,'$.scenarios')) || CASE json_extract(result,'$.comparison')
          WHEN 'comparable' THEN ' · 同口径预期 ' || printf('%.2f%%',json_extract(result,'$.expectedGrowth.value')/100.0)
          WHEN 'unknown' THEN ' · 无预期' ELSE ' · 预期不可比' END
        WHEN 'stress' THEN json_array_length(result,'$.proposals') || ' 项方案 · ' ||
          CASE json_extract(result,'$.conflict') WHEN 1 THEN '合计超出风险预算' ELSE '在共同风险预算内' END
        WHEN 'waiting_data' THEN '等待补充 · ' || json_extract(result,'$.missing')
        ELSE '查看研究记录'
      END AS summary
    FROM method_runs ORDER BY rowid DESC`,
    )
    .all();
}

function readCases(db: Database, now: number): BoardCase[] {
  const cases = new Map<string, BoardCase>();
  const headers = db
    .query<Pick<BoardCase, "id" | "symbol" | "question" | "benchmark" | "direction" | "created" | "closedAt" | "currentDecisionId">, []>(
      `
    SELECT caseId AS id, symbol, created, closedAt, currentDecisionId, json_extract(input,'$.handoff.id') AS briefId,
      json_extract(input,'$.question') AS question, json_extract(input,'$.benchmark') AS benchmark,
      json_extract(input,'$.direction') AS direction FROM cases ORDER BY rowid DESC`,
    )
    .all();
  for (const c of headers) cases.set(c.id, { ...c, runs: [], watches: [], hits: [], scores: [], responses: [] });

  const runs = new Map<string, BoardRun>();
  const decisions = new Map<string, BoardCase>();
  const rows = db
    .query<
      Omit<BoardRun, "steps" | "backtest" | "supersededEarnings"> & { superseded: number; caseId: string; receipt: string | null; watchUpdate: string | null },
      [number]
    >(
      `
    SELECT r.caseId, coalesce(r.error='Earnings superseded',0) AS superseded,r.runId AS id,d.created AS decidedAt, json_extract(d.body,'$.draft.side') AS draftSide,
      json_extract(d.body,'$.draft.entry') AS entry, json_extract(d.body,'$.draft.stop') AS stop,
      json_extract(d.body,'$.draft.holdingDays') AS holdingDays,
      (SELECT payload FROM steps WHERE runId=r.runId AND key='backtest' AND payload IS NOT NULL) AS receipt,
      CASE WHEN r.state='running' AND coalesce(r.leaseUntil,0)<=? THEN 'retry_due' ELSE r.state END AS state, r.workflow, r.created, r.parentRunId, r.baseDecisionId, d.decisionId,
      json_extract(c.input,'$.model') AS model, json_extract(r.snapshot,'$.day') AS day, json_extract(r.snapshot,'$.close') AS close,
      json_extract(r.snapshot,'$.asOf') AS asOf, json_extract(r.snapshot,'$.validUntil') AS validUntil,
      CASE WHEN r.workflow!='legacy@1' THEN json_extract(d.body,'$.action') END AS action,
      CASE WHEN r.workflow!='legacy@1' THEN json_extract(d.body,'$.quantity') END AS quantity,
      CASE WHEN r.workflow='legacy@1' THEN '旧台账迁入，沿用原有复查条件。未生成新的投资判断。' ELSE json_extract(d.body,'$.reason') END AS reason,
      json_extract(d.body,'$.risk.verdict') AS risk, json_extract(d.body,'$.redteam.verdict') AS redteam,
      json_extract(d.body,'$.redTeamResponse') AS redTeamResponse, json_extract(r.result,'$.missing') AS missing,
      json_extract(r.result,'$.update') AS watchUpdate,
      CASE WHEN r.error IS NULL THEN NULL WHEN r.error='Earnings superseded' THEN '财报已更正，请按最新披露重新复评' WHEN r.state='stale' THEN '证据已改变或过期'
        WHEN r.state='waiting_human' THEN '基准决议已改变'
        WHEN r.error LIKE '%budget exhausted%' THEN '运行预算已耗尽'
        ELSE '运行异常，请在本机查看步骤记录' END AS error
    FROM runs r JOIN cases c USING(caseId) LEFT JOIN decisions d USING(runId) ORDER BY r.rowid DESC`,
    )
    .all(now);
  for (const { caseId, receipt, superseded, watchUpdate, ...row } of rows) {
    const run: BoardRun = { ...row, supersededEarnings: !!superseded, backtest: receipt ? JSON.parse(receipt) : null, steps: [] };
    if (watchUpdate && run.state === "done" && !run.decisionId) run.update = readUpdate(watchUpdate);
    // Older reports discarded the entire abstention when the verdict included an explanation.
    if (run.update?.impact === "证据不足" && run.update.counter === unverifiedUpdate) {
      const original = readUpdate(savedWatchSummary(db, run.id) ?? "");
      if (original?.impact === "证据不足") run.update = original;
    }
    const c = cases.get(caseId)!;
    c.runs.push(run);
    if (run.decisionId) decisions.set(run.decisionId, c);
    runs.set(run.id, run);
  }

  type Step = BoardRun["steps"][number];
  const steps = db
    .query<Omit<Step, "tools"> & { runId: string; names: string | null; verdict: string | null; roster: string | null }, [number]>(
      `
    SELECT s.runId, s.key, s.started, s.finished, CASE WHEN s.key='roster' THEN s.payload END AS roster, json_extract(s.payload,'$.verdict') AS verdict,
      CASE WHEN s.payload IS NOT NULL THEN 'done' WHEN s.error IS NOT NULL THEN 'failed'
        WHEN r.state='running' AND s.claim=r.claim AND r.leaseUntil>? THEN 'running' ELSE 'interrupted' END AS state,
      CASE WHEN s.key='risk' THEN (
        SELECT group_concat(DISTINCT json_extract(value,'$.toolName')) FROM json_each(s.payload,'$.riskEvidence.receipts')
        WHERE json_extract(value,'$.toolName') IN ('rm_position_risk','rm_portfolio_risk','rm_stress_test'))
      ELSE (
        SELECT group_concat(DISTINCT substr(value,1,instr(value,'(')-1)) FROM json_each(s.payload,'$.toolCalls')
        WHERE instr(value,'(')>1) END AS names
    FROM steps s JOIN runs r USING(runId) ORDER BY s.rowid`,
    )
    .all(now);
  for (const { runId, names, verdict, roster, ...step } of steps) {
    const tools = names?.split(",").filter((name) => /^(ta|fa|nw|rm|sf|mc)_[a-z0-9_]+$/.test(name)) ?? [];
    const run = runs.get(runId)!;
    if (roster) {
      const plan = JSON.parse(roster);
      if (Array.isArray(plan)) run.roster = plan;
      else {
        run.roster = plan.jobs;
        run.planning = { source: plan.source, reason: plan.reason };
      }
    }
    if (step.key === "risk" || step.key === "redteam") run[step.key] ??= verdict;
    run.steps.push({ ...step, tools });
  }

  function attach<K extends "watches" | "hits" | "responses">(key: K, fields: string) {
    type Item = BoardCase[K][number];
    const rows = db
      .query<Item, []>(
        `
      SELECT t.decisionId, ${fields} FROM ${key} t ORDER BY t.rowid DESC`,
      )
      .all();
    for (const item of rows) {
      const list: Item[] = decisions.get(item.decisionId)![key];
      list.push(item);
    }
  }

  attach(
    "watches",
    `ruleId, cursor, state, json_extract(rule,'$.below') AS below, json_extract(rule,'$.above') AS above,
    json_extract(rule,'$.date') AS date, json_extract(rule,'$.expires') AS expires`,
  );
  attach(
    "hits",
    `ruleId, day, detected, t.runId, json_extract(evidence,'$.close') AS close, json_extract(evidence,'$.revision') AS revision`,
  );
  type Score = Omit<BoardCase["scores"][number], "attribution">;
  const hasReflections = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reflections'").get();
  const scores = db
    .query<Score & { body: string; close: number; price: number }, []>(
      `
    SELECT s.decisionId, s.horizon, s.revision, s.state, s.created, d.body,
      ${hasReflections ? "f.created" : "NULL"} AS reviewedAt,
      json_extract(s.result,'$.directional') AS directional, json_extract(s.result,'$.benchmark') AS benchmark,
      json_extract(s.result,'$.excess') AS excess, json_extract(s.result,'$.end') AS end,
      json_extract(s.result,'$.close') AS close, json_extract(s.result,'$.price') AS price,
      json_extract(s.result,'$.reason') AS reason
    FROM scores s JOIN decisions d USING(decisionId)
    ${hasReflections ? "LEFT JOIN reflections f USING(decisionId,horizon,revision)" : ""}
    ORDER BY s.rowid DESC`,
    )
    .all();
  for (const { body, close, price, ...score } of scores) {
    const c = decisions.get(score.decisionId)!;
    const { directional, benchmark, excess } = score;
    const attribution =
      score.state === "scored" && directional !== null && benchmark !== null && excess !== null
        ? attribute(c.direction, { directional, benchmark, excess, close, price }, JSON.parse(body))
        : null;
    c.scores.push({ ...score, attribution });
  }
  attach("responses", "choice, reason, t.created");
  return [...cases.values()];
}

export function readBoard(path: string): Board {
  if (!existsSync(path)) return { cases: [], research: [] };
  try {
    using db = new Database(path, { readonly: true });
    return db
      .transaction(() => {
        const board: Board = { cases: readCases(db, Date.now()), research: readResearch(db) };
        if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='briefs'").get()) {
          board.briefs = db
            .query<{ body: string }, []>("SELECT body FROM briefs ORDER BY rowid DESC LIMIT 20")
            .all()
            .map((r) => JSON.parse(r.body));
        }
        const watches = readResearchWatches(db);
        if (watches.length) board.researchWatches = watches;
        const events = readEventWatch(db);
        if (events.checks.length || events.items.length) board.events = events;
        return board;
      })
      .deferred();
  } catch {
    return { cases: [], research: [], error: "无法读取 ATW 账本，请检查文件、权限和数据库版本。" };
  }
}

// Scores are newest first. A later unavailable revision supersedes a previously scored one.
export function attributionReport(board: Board, caseId?: string) {
  if (board.error) throw new Error(board.error);
  const cases = board.cases.filter((c) => caseId === undefined || c.id === caseId);
  if (caseId !== undefined && !cases.length) throw new Error("未找到 ATW 议题");
  const rows = cases.flatMap((c) => {
    const seen = new Set<string>();
    const decisions = new Map(c.runs.map((r) => [r.decisionId, r]));
    // Responses arrive newest first. Later edits cannot replace the original choice.
    const first = new Map(c.responses.map((r) => [r.decisionId, r]));
    return c.scores.flatMap((s) => {
      const key = s.decisionId + ":" + s.horizon;
      if (seen.has(key)) return [];
      seen.add(key);
      const run = decisions.get(s.decisionId)!;
      return [
        {
          caseId: c.id,
          symbol: c.symbol,
          direction: c.direction,
          benchmarkSymbol: c.benchmark,
          runId: run.id,
          day: run.day,
          decidedAt: run.decidedAt,
          validUntil: run.validUntil,
          directionConflict: run.draftSide != null && run.draftSide !== c.direction,
          response: classifyResponse(run, first.get(s.decisionId)),
          action: run.action,
          backtest: run.backtest,
          ...s,
        },
      ];
    });
  });
  const horizons = [5, 20].map((horizon) => {
    const group = rows.filter((s) => s.horizon === horizon);
    const outcomes = group.filter((s) => s.attribution);
    const aligned = outcomes.filter((s) => !s.directionConflict);
    const accepted = aligned.filter((s) => s.response.choice === "accept");
    const ignored = aligned.filter((s) => s.response.choice === "ignore");
    const scored = group.flatMap((s) => (s.attribution ? [s.attribution] : []));
    const scenarios = scored.flatMap((a) => (a.scenario ? [a.scenario] : []));
    const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);
    return {
      horizon,
      scored: scored.length,
      feedback: {
        reviewed: outcomes.filter((s) => s.reviewedAt).length,
        directionConflicts: outcomes.length - aligned.length,
        accepted: accepted.length,
        ignored: ignored.length,
        late: aligned.filter((s) => s.response.status === "late").length,
        invalid: aligned.filter((s) => s.response.status === "invalid").length,
        missing: aligned.filter((s) => s.response.status === "missing").length,
        meanAcceptedExcess: mean(accepted.map((s) => s.attribution!.selection)),
        meanIgnoredExcess: mean(ignored.map((s) => s.attribution!.selection)),
      },
      cases: new Set(group.filter((s) => s.attribution).map((s) => s.caseId)).size,
      pending: group.filter((s) => s.state === "pending").length,
      unavailable: group.filter((s) => s.state === "unavailable").length,
      notApplicable: group.filter((s) => s.state === "not_applicable").length,
      meanDirectional: mean(scored.map((a) => a.directional)),
      meanMarket: mean(scored.map((a) => a.market)),
      meanSelection: mean(scored.map((a) => a.selection)),
      scenarios: scenarios.length,
      meanScenario: mean(scenarios.map((s) => s.total)),
    };
  });
  return {
    method: "decision-attribution@1",
    feedbackMethod: "decision-review@1",
    feedbackBasis:
      "各期限只统计最新已评分决议，方向冲突单列。首次回应须在决议发布后（含）、快照过期前且在纽约快照日内。采纳仅表示意向，组间差异不能证明选择能力。",
    basis: "每份决议每个期限取最后写入版本，按决议等权。情景假设草案价成交并持有至期末，不代表账户收益。",
    horizons,
    rows,
  };
}
