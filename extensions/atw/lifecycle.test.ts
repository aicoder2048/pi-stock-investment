import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "../../trading/examples/assessment.json";
import feed from "../../trading/examples/market.json";
import { createAssess } from "./assess";
import { Ledger } from "./ledger";
import { firstHit } from "../../scripts/watch";
import { currentSnapshot, market, submission } from "./inputs";
import type { Submission } from "./contracts";

test("manual XYZ review survives restart, catches the missed close once and scores the original thesis", async () => {
  const root = mkdtempSync(join(tmpdir(), "atw-cycle-"));
  const path = join(root, "ledger.sqlite");
  let now = Date.parse(request.snapshot.asOf);
  let ledger = new Ledger(path, () => now);
  try {
    writeFileSync(join(root, "portfolio.json"), JSON.stringify({ account_equity: 100000, positions: [] }));
    const input = submission(request, root, now);
    const current = (s: Submission) => currentSnapshot(s.snapshot, root, now);
    const initial = ledger.submit(input);
    const { runId, caseId } = initial;
    expect(ledger.submit(input)).toEqual(initial);
    const calls: string[] = [];
    const trade = { symbol: "XYZ", side: "long", quantity: 12, entry: 100, stop: 95 };
    let retry = true;
    let quantity = 9;
    const assess = createAssess(root, async (stage, prompt) => {
      calls.push(stage);
      const followup = now > Date.parse(input.snapshot.asOf);
      if (followup) {
        expect(prompt).toContain("2026-07-08");
        expect(prompt).toContain("2026-07-09");
        expect(prompt).toContain("previous");
      }
      const common = { symbol: "XYZ", reason: followup ? "跌破 95，趋势存疑" : "增长持续" };
      if (stage === "draft")
        return { report: JSON.stringify({ ...trade, currency: "USD", holdingDays: 5, riskBudget: 60, rationale: common.reason }) };
      if (stage === "risk") {
        const details = {
          portfolioHash: input.snapshot.portfolioHash,
          pricesHash: "a".repeat(64),
          currency: "USD",
          day: followup ? "2026-07-09" : input.snapshot.day,
          close: followup ? 97 : 100,
          maxQuantity: 8,
          worstLoss: 30,
        };
        const stdout = ["rm_position_risk", "rm_portfolio_risk", "rm_stress_test"]
          .flatMap((toolName) => {
            const call = { toolName, toolCallId: toolName };
            const args = toolName === "rm_position_risk" ? { ...trade, holding_days: 5 } : { proposed: trade };
            const result = { content: [{ type: "text", text: "核算" }], details };
            return [
              JSON.stringify({ ...call, type: "tool_execution_start", args }),
              JSON.stringify({ ...call, type: "tool_execution_end", result, isError: false }),
            ];
          })
          .join("\n");
        return { stdout, report: JSON.stringify({ ...common, verdict: "缩仓批准", maxApprovedQuantity: 8 }) };
      }
      if (stage === "redteam") {
        if (retry) throw new Error("red team timeout");
        return { report: JSON.stringify({ ...common, verdict: "方案成立" }) };
      }
      if (stage === "decision")
        return {
          report: JSON.stringify({
            ...common,
            action: followup ? "defer" : "approve",
            quantity: followup ? 0 : quantity,
            redTeamResponse: "保留异议",
          }),
        };
      return { report: "XYZ 研究" };
    });

    await expect(ledger.resume(runId, assess, current)).rejects.toThrow("timeout");
    expect(ledger.show(caseId).decisions).toHaveLength(0);
    ledger.db.close();
    ledger = new Ledger(path, () => now);
    retry = false;
    await expect(ledger.resume(runId, assess, current)).rejects.toThrow("数量");
    quantity = 8;
    const first = await ledger.resume(runId, assess, current);
    expect(first.result).toMatchObject({ action: "approve", quantity: 8 });
    expect(calls).toEqual(["planner", "technical", "fundamental", "news", "draft", "risk", "redteam", "redteam", "decision", "decision"]);
    now = Date.parse("2026-07-09T21:00:00Z");
    const prices = market(feed, now);
    const legacy = firstHit(
      {
        id: 1,
        created: input.snapshot.asOf,
        symbol: "XYZ",
        question: input.question,
        model: input.model,
        status: "open",
        unparsed: [],
        expires: input.rules[0].expires,
        triggers: [{ text: "收盘低于 95", all: [{ kind: "close", symbol: "XYZ", op: "<", value: 95 }] }],
      },
      {
        XYZ: prices.sessions.map((date) => {
          const c = prices.closes.XYZ[date];
          return { date, o: c, h: c, l: c, c, adj: c, v: 1 };
        }),
      },
      "2026-07-07",
    );
    expect(legacy?.date).toBe("2026-07-08");
    expect(ledger.scan(prices, true)[0].day).toBe(legacy!.date);
    expect(ledger.show(caseId).hits).toHaveLength(0);
    const [hit] = ledger.scan(prices);
    expect(ledger.scan(prices)).toEqual([]);
    const next = await ledger.resume(hit.runId!, assess, current);
    expect(next.parentRunId).toBe(runId);
    expect(next.baseDecisionId).toBe(first.decisionId);
    expect(next.result).toMatchObject({ action: "defer", quantity: 0 });
    expect(ledger.show(caseId).runs).toHaveLength(2);
    now = Date.parse("2026-08-03T21:00:00Z");
    for (let day = Date.parse("2026-07-10"); day < now; day += 86400000) {
      const d = new Date(day);
      if ([0, 6].includes(d.getUTCDay())) continue;
      const key = d.toISOString().slice(0, 10);
      prices.sessions.push(key);
      prices.closes.XYZ[key] = prices.sessions.length === 6 ? 103 : 98;
      prices.closes.SPY[key] = 201;
    }
    const scores = ledger.score(prices);
    expect(scores).toHaveLength(2);
    for (const score of scores) {
      expect(score.decisionId).toBe(first.decisionId!);
      if (!("directional" in score.result)) throw new Error("Expected directional score");
      expect(score.result.directional).toBeCloseTo(score.horizon === 5 ? 0.03 : -0.02);
    }
    expect(ledger.score(prices)).toEqual([]);
    expect(ledger.show(caseId).scores.filter((s) => s.state === "not_applicable")).toHaveLength(2);
  } finally {
    ledger.db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an intervening close invalidates saved risk even before the requested deadline", async () => {
  let now = Date.parse(request.snapshot.asOf);
  const ledger = new Ledger(":memory:", () => now);
  try {
    const input = submission({ ...request, snapshot: { ...request.snapshot, validUntil: "2026-07-10T00:00:00Z" } }, "/unused", now);
    const { runId, caseId } = ledger.submit(input);
    const current = (s: Submission) => currentSnapshot(s.snapshot, "/unused", now);
    await expect(
      ledger.resume(
        runId,
        async (_, step) => {
          await step("risk", async () => "saved");
          throw new Error("interrupted");
        },
        current,
      ),
    ).rejects.toThrow("interrupted");
    now = Date.parse("2026-07-07T22:00:00Z");
    const run = await ledger.resume(
      runId,
      async () => {
        throw new Error("should not call experts");
      },
      current,
    );
    expect(run.state).toBe("stale");
    expect(ledger.show(caseId).decisions).toHaveLength(0);
  } finally {
    ledger.db.close();
  }
});

test("external inputs reject forged holdings, impossible conditions and future prices", () => {
  const now = Date.parse(request.snapshot.asOf);
  expect(() => submission({ ...request, snapshot: { ...request.snapshot, portfolioHash: "forged" } }, "/unused", now)).toThrow();
  expect(() => submission({ ...request, rules: [{ below: 90, above: 95, expires: "2026-08-01" }] }, "/unused", now)).toThrow();
  expect(() => market(feed, now)).toThrow();
  expect(() => market({ ...feed, sessions: [...feed.sessions].reverse() }, Date.parse("2026-07-20"))).toThrow();
});

test("frozen daily component runs once before both reviews and never sees future bars", async () => {
  const root = mkdtempSync(join(tmpdir(), "atw-bt-"));
  const now = Date.parse(request.snapshot.asOf);
  const ledger = new Ledger(":memory:", () => now);
  try {
    mkdirSync(join(root, "data"));
    writeFileSync(join(root, "portfolio.json"), "{}");
    const plan = {
      symbol: "XYZ",
      interval: "1d",
      bars: 100,
      strategy: "breakout",
      side: "long",
      lookback: 20,
      stop_atr: 1,
      target_r: 2,
      max_hold: 5,
      cost_pct: 0.05,
    };
    const raw = { ...request, backtest: plan };
    const input = submission(raw, root, now);
    expect(() => submission({ ...raw, symbol: "BTCUSDT", backtest: { ...plan, symbol: "BTCUSDT" } }, root, now)).toThrow("股票日线");
    for (const override of [
      { max_hold: 0 },
      { strategy: ["breakout"] },
      { side: "short" },
      { symbol: "ABC" },
      { fast: 2 },
      { interval: "4h" },
      { cost_pct: undefined },
      { bars: 52 },
    ]) {
      expect(() => submission({ ...raw, backtest: { ...plan, ...override } }, root, now)).toThrow();
    }
    const { runId, caseId } = ledger.submit(input);
    const current = (s: Submission) => currentSnapshot(s.snapshot, root, now);
    let interrupt = true;
    const assess = createAssess(root, async (stage, prompt) => {
      if (stage === "draft")
        return {
          report: JSON.stringify({
            symbol: "XYZ",
            side: "long",
            quantity: 10,
            entry: 100,
            stop: 95,
            currency: "USD",
            holdingDays: 5,
            riskBudget: 50,
            rationale: "趋势",
          }),
        };
      if (stage === "risk" || stage === "redteam") {
        expect(prompt).toContain("仅验证技术组件");
        if (stage === "redteam" && interrupt) throw new Error("interrupted");
        return {
          report: JSON.stringify({
            symbol: "XYZ",
            reason: "测试",
            verdict: stage === "risk" ? "否决" : "方案成立",
            maxApprovedQuantity: 0,
          }),
        };
      }
      return { report: "研究" };
    });
    await expect(ledger.resume(runId, assess, current)).rejects.toThrow("日线");
    const path = join(root, "data/XYZ.csv");
    const rows = Array.from(
      { length: 101 },
      (_, i) =>
        new Date(Date.parse(input.snapshot.day) + (i - 99) * 86400000).toISOString().slice(0, 10) +
        (i === 100 ? ",999,999,999,999,999,10" : ",100,101,99,100,100,10"),
    );
    writeFileSync(path, ["date,open,high,low,close,adj_close,volume", ...rows].join("\n"));
    await expect(ledger.resume(runId, assess, current)).rejects.toThrow("interrupted");
    unlinkSync(path);
    interrupt = false;
    const result = await ledger.resume(runId, assess, current);
    expect(result.result).toMatchObject({ action: "reject", quantity: 0, backtest: { plan, end: input.snapshot.day, trades: 0 } });
    const stored = ledger.show(caseId);
    expect(
      stored.steps.filter((s) => typeof s === "object" && s && "key" in s && s.key === "backtest" && "payload" in s && s.payload),
    ).toHaveLength(1);
    expect(stored.decisions[0].body).toEqual(result.result!);
  } finally {
    ledger.db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
