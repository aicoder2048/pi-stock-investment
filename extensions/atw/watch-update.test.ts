import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewSpeech } from "../lib/speech";
import { createAssess } from "./assess";
import type { Submission } from "./contracts";
import { Ledger } from "./ledger";
import { readBoard } from "./queries";
import { watchFocus, watchUpdate } from "./watch-update";

const day = "2026-07-06";
const now = Date.parse(day + "T15:00:00Z");
const request: Submission = {
  symbol: "XYZ",
  question: "增长预期是否成立？",
  model: "test/model",
  requestId: "watch",
  direction: null,
  benchmark: "SPY",
  snapshot: {
    day: "2026-07-02",
    asOf: new Date(now).toISOString(),
    validUntil: new Date(now + 3600_000).toISOString(),
    close: 100,
    benchmarkClose: 300,
    portfolioHash: "a".repeat(64),
    policy: { currency: "USD", maxRisk: 50, sides: ["long"] },
  },
  rules: [{ below: 95, expires: day }],
};
const quote = "2026-07-03 公司下调年度营收指引";
const official = "原文节选 · SEC EDGAR · 2026-07-03 · https://example.org · 〔" + quote + "〕";
const update = {
  change: "营收指引低于原先的增长预期。",
  impact: "削弱",
  evidence: "公司披露〔" + quote + "〕。",
  counter: "现金流仍有韧性，但缺少同季数据。",
  next: "核对下一季现金流和指引。",
};

test("review checks the linked decision, routes specialists and persists the same PM comparison for dashboard and speech", async () => {
  const root = mkdtempSync(join(tmpdir(), "watch-update-"));
  try {
    const path = join(root, "watch.sqlite");
    const ledger = new Ledger(path, () => now);
    using db = ledger.db;
    const { runId } = ledger.submit(request);
    const current = (s: Submission) => s.snapshot;
    const previous = await ledger.resume(
      runId,
      async () => ({
        kind: "decision",
        action: "defer",
        quantity: 0,
        reason: "订单增长预期未变",
      }),
      current,
    );
    const detail = JSON.stringify({ events: [{ category: "财报与指引", evidence: official }] });
    const eventId = ledger.eventReview(previous.decisionId!, day, detail, request.snapshot)!;
    const calls: string[] = [];
    const assess = createAssess(root, async (stage, prompt) => {
      calls.push(stage);
      if (stage === "planner")
        return { report: JSON.stringify({ reason: "核对价格变化", jobs: [{ expert: "technical", purpose: "核查价格和基准" }] }) };
      if (stage === "draft") {
        expect(prompt).toContain("订单增长预期未变");
        expect(prompt).toContain(quote);
        return { report: JSON.stringify(update) };
      }
      return { report: "调查结果供复核。" };
    });
    await ledger.resume(eventId, assess, current);
    expect(calls).toEqual(["planner", "technical", "news", "fundamental", "draft"]);
    const board = readBoard(path);
    const run = board.cases[0].runs[0];
    expect(run.update).toEqual(update);
    expect(board.cases[0].currentDecisionId).toBe(previous.decisionId);
    expect(run.decisionId).toBeNull();
    const speech = reviewSpeech("XYZ", run);
    expect(speech.brief).toContain("削弱");
    expect(speech.brief).toContain("原决议保留");
    expect(speech.full).toContain(update.counter);
    expect(speech.full).toContain(update.next);
    const standalone = reviewSpeech("XYZ", { ...run, workflow: "research-watch@1", baseDecisionId: null }, board.cases[0].runs[1]);
    expect(standalone.brief).not.toMatch(/原决议|上次/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scheduled review uses the frozen check, never requires news for a cash flow check and stays research-only", async () => {
  const research = { due: true, thesis: "订单增长", counter: "回款变慢", next: "核实现金流" };
  const review = { intraday: false, alert: true, context: JSON.stringify({ events: [], research }) } as const;
  const calls: string[] = [];
  const assess = createAssess(".", async (stage, prompt) => {
    calls.push(stage);
    if (stage === "draft") {
      for (const fact of [research.thesis, research.counter, research.next]) expect(prompt).toContain(fact);
      return { report: JSON.stringify(update) };
    }
    return { report: quote };
  });
  const outcome = await assess({ ...request, review }, (_, work) => work(), "");
  expect(calls).toEqual(["planner", "fundamental", "draft"]);
  expect(outcome).toMatchObject({ kind: "no_proposal", update: { impact: "证据不足", next: research.next } });
  expect(outcome.missing).not.toContain("原决议");
});

test("scheduled impact requires the dated quote from a successful data result, not a call or an opinion", async () => {
  const context = JSON.stringify({ events: [], research: { due: true, next: "核实现金流", thesis: "回款改善" } });
  const data = "2026-07-01 自由现金流下降 20%";
  const pm = { ...update, change: "现金流较原预期弱。", evidence: "公司财报显示〔" + data + "〕。" };
  for (const isError of [true, false]) {
    const assess = createAssess(".", async (stage) => {
      if (stage === "draft") return { report: JSON.stringify(pm) };
      const result = { content: [{ type: "text", text: data }] };
      return {
        report: "〔" + data + "〕",
        stdout: JSON.stringify({ type: "tool_execution_end", toolName: "fa_financials", isError, result }),
      };
    });
    const outcome = await assess({ ...request, review: { intraday: false, alert: true, context } }, (_, work) => work(), "");
    expect(outcome).toMatchObject({ kind: "no_proposal", update: { impact: isError ? "证据不足" : "削弱" } });
  }
});

test("headlines, indexes, fabricated quotes or prose cannot change the thesis", () => {
  for (const evidence of [
    "同期背景，未确认与报道为同一事件。" + official,
    "仅新闻标题 · " + quote,
    "官方索引 · " + quote,
    official.replace("下调", "维持"),
  ]) {
    const detail = JSON.stringify({ events: [{ category: "听证与作证", evidence, title: quote }, { category: "出口管制" }] });
    const focus = watchFocus(detail);
    expect(focus.jobs.map((j) => j.expert)).toEqual(["news", "fundamental", "macro", "sentiment"]);
    for (const reply of [JSON.stringify(update), "建议买入", JSON.stringify({ ...update, impact: "批准" })]) {
      const result = watchUpdate(focus, reply, []);
      expect(result.impact).toBe("证据不足");
      expect(JSON.stringify(result)).not.toMatch(/买入|批准|下调/);
    }
  }
});

test("a failed event check waits for concurrent experts and resumes only the failed step", async () => {
  const ledger = new Ledger(":memory:", () => now);
  using db = ledger.db;
  const { runId } = ledger.submit(request);
  const current = (s: Submission) => s.snapshot;
  const prior = await ledger.resume(runId, async () => ({ kind: "decision", action: "defer", quantity: 0, reason: "观察" }), current);
  const id = ledger.eventReview(prior.decisionId!, day, JSON.stringify({ events: [{ category: "听证与作证" }] }), request.snapshot)!;
  const saved = process.env.COMMITTEE_CONCURRENCY;
  process.env.COMMITTEE_CONCURRENCY = "2";
  try {
    const calls: string[] = [];
    let delivered = false;
    const assess = createAssess(".", async (stage) => {
      calls.push(stage);
      if (stage === "planner") return { report: JSON.stringify({ reason: "听证报道", jobs: [{ expert: "news", purpose: "核对来源" }] }) };
      if (stage === "news" && calls.filter((s) => s === "news").length === 1) throw Error("暂时失败");
      if (stage === "sentiment") {
        await Bun.sleep(15);
        delivered = true;
      }
      return { report: "证据不足" };
    });
    await expect(ledger.resume(id, assess, current)).rejects.toThrow("暂时失败");
    expect(delivered).toBeTrue();
    expect(calls).not.toContain("draft");
    const result = await ledger.resume(id, assess, current);
    expect(result.state).toBe("done");
    expect(calls).toEqual(["planner", "news", "sentiment", "news", "draft"]);
  } finally {
    if (saved === undefined) delete process.env.COMMITTEE_CONCURRENCY;
    else process.env.COMMITTEE_CONCURRENCY = saved;
  }
});

test("preserve a reason attached to 证据不足 without upgrading or rewriting old outcomes", async () => {
  const root = mkdtempSync(join(tmpdir(), "atw-preserve-"));
  const path = join(root, "ledger.sqlite");
  try {
    const ledger = new Ledger(path, () => now);
    using db = ledger.db;
    const { runId } = ledger.submit(request);
    const current = (s: Submission) => s.snapshot;
    const prior = await ledger.resume(runId, async () => ({ kind: "decision", action: "defer", quantity: 0, reason: "观察" }), current);
    const id = ledger.eventReview(prior.decisionId!, day, "听证线索", request.snapshot)!;
    const focus = watchFocus("听证线索");
    const summary = JSON.stringify({ ...update, impact: "证据不足；缺少同时段的比较。" });
    const parsed = watchUpdate(focus, summary, []);
    expect(parsed.impact).toBe("证据不足");
    expect(parsed.change).toContain("缺少同时段的比较");
    expect(watchUpdate(focus, summary.replace("证据不足", "支持"), []).impact).toBe("证据不足");
    const old = watchUpdate(focus, "{}", []);
    await ledger.resume(
      id,
      async (_, step) => {
        await step("summary", async () => summary);
        return { kind: "no_proposal", missing: "旧记录", update: old };
      },
      current,
    );
    const stored = () => db.query("SELECT result FROM runs WHERE runId=?").get(id);
    const before = stored();
    expect(readBoard(path).cases[0].runs[0].update).toEqual(parsed);
    expect(stored()).toEqual(before);
    db.run("UPDATE steps SET payload=? WHERE runId=?", [JSON.stringify(summary.replace("同时段", "准确")), id]);
    expect(readBoard(path).cases[0].runs[0].update).toEqual(old);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
