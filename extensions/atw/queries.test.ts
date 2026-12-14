import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger";
import type { Submission } from "./contracts";
import { attributionReport, readBoard } from "./queries";
import { runMethod } from "./methods";
import preview from "../../trading/examples/preview.json";
import disclosure from "../../trading/examples/reassess.json";
import stress from "../../trading/examples/stress.json";
import check from "../../trading/examples/check.json";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
function path() {
  const root = mkdtempSync(join(tmpdir(), "atw-board-"));
  folders.push(root);
  return join(root, "ledger.sqlite");
}

test("readBoard creates no ledger and leaves invalid files untouched", () => {
  const file = path();
  expect(readBoard(file)).toEqual({ cases: [], research: [] });
  expect(existsSync(file)).toBeFalse();
  writeFileSync(file, "bad file");
  expect(readBoard(file).error).toBeTruthy();
  expect(readFileSync(file, "utf8")).toBe("bad file");
});

test("the read-only timeline keeps same-symbol cases separate and projects only receipt names and decision summaries", async () => {
  const file = path();
  const sessions = ["2026-07-06", "2026-07-07", "2026-07-08", "2026-07-09", "2026-07-10", "2026-07-13"];
  let now = Date.parse("2026-07-06T21:00:00Z");
  const ledger = new Ledger(file, () => now);
  const input: Submission = {
    requestId: "r",
    question: "关注价格变化",
    symbol: "XYZ",
    benchmark: "SPY",
    model: "local/model",
    direction: "long",
    rules: [{ below: 95, expires: "2026-08-01" }],
    snapshot: {
      day: sessions[0],
      asOf: new Date(now).toISOString(),
      validUntil: "2026-07-07T01:00:00Z",
      close: 100,
      benchmarkClose: 200,
      portfolioHash: "PRIVATE",
      policy: { currency: "USD", maxRisk: 50, sides: ["long"] },
    },
  };
  try {
    const ids = ledger.submit(input);
    const other = ledger.submit({ ...input, requestId: "second" });
    const current = (s: Submission) => s.snapshot;
    const first = await ledger.resume(
      ids.runId,
      async (_, step) => {
        await step("technical", async () => ({ report: "PRIVATE", toolCalls: ["ta_rsi(PRIVATE)"] }));
        await step("risk", async () => ({ riskEvidence: { receipts: [{ toolName: "rm_portfolio_risk", result: "PRIVATE" }] } }));
        return {
          kind: "decision",
          action: "approve",
          quantity: 1,
          reason: "趋势仍在",
          risk: { verdict: "批准" },
          redteam: { verdict: "方案成立" },
          redTeamResponse: "已核对",
        };
      },
      current,
    );
    ledger.respond(first.decisionId!, "ignore", "观察");
    await expect(
      ledger.resume(
        other.runId,
        async (_, step) =>
          step("news", async () => {
            throw new Error("PRIVATE");
          }),
        current,
      ),
    ).rejects.toThrow();
    now = Date.parse("2026-07-13T21:00:00Z");
    const market = { sessions, revision: "v1", closes: { XYZ: { "2026-07-07": 94, "2026-07-13": 103 }, SPY: { "2026-07-13": 210 } } };
    const [hit] = ledger.scan(market);
    await ledger.resume(hit.runId!, async () => ({ kind: "no_proposal", missing: "等待披露" }), current);
    ledger.score(market);
    ledger.score({ ...market, revision: "v2" });
    ledger.respond(first.decisionId!, "accept", "事后改选");
    const before = readFileSync(file);
    const board = readBoard(file);
    expect(readFileSync(file)).toEqual(before);
    expect(board.error).toBeUndefined();
    expect(JSON.stringify(board)).not.toContain("PRIVATE");
    expect(board.cases[0].runs[0].steps[0].state).toBe("failed");
    const c = board.cases[1];
    expect(c.currentDecisionId).toBe(first.decisionId);
    expect(c.runs[0]).toMatchObject({ parentRunId: ids.runId, missing: "等待披露", decisionId: null });
    expect(c.runs[1]).toMatchObject({ action: "approve", risk: "批准", redteam: "方案成立", redTeamResponse: "已核对" });
    expect(c.runs[1].steps.map((s) => s.tools)).toEqual([["ta_rsi"], ["rm_portfolio_risk"]]);
    expect(c.scores.map((s) => s.revision)).toEqual(["v2", "", "v1"]);
    expect(c.scores[0]).toMatchObject({ horizon: 5, directional: 0.03, benchmark: 0.05 });
    expect(c.scores[0].attribution).toMatchObject({ market: 0.05, scenario: null });
    const report = attributionReport(board, ids.caseId);
    expect(report.rows).toHaveLength(2);
    expect(report.rows[0].revision).toBe("v2");
    expect(report.horizons[0]).toMatchObject({ scored: 1, scenarios: 0, meanMarket: 0.05 });
    expect(report.horizons[1]).toMatchObject({ scored: 0, pending: 1, meanMarket: null });
    expect(JSON.stringify(report)).not.toContain("PRIVATE");
    expect(JSON.stringify(report)).not.toContain("事后改选");
    expect(c.hits[0]).toMatchObject({ runId: hit.runId, day: sessions[1], close: 94 });
    expect(c.watches[0]).toMatchObject({ below: 95, state: "fired" });
    expect(c.responses[0].choice).toBe("accept");
    expect(report.rows[0].response).toMatchObject({ status: "eligible", choice: "ignore" });
    expect(report.horizons[0].feedback).toMatchObject({ ignored: 1, accepted: 0, reviewed: 0 });
    const legacy = structuredClone(board);
    legacy.cases[1].runs[1].draftSide = "short";
    expect(attributionReport(legacy).horizons[0].feedback).toMatchObject({ directionConflicts: 1, ignored: 0, meanIgnoredExcess: null });
    const note = {
      decisionId: first.decisionId!,
      horizon: 5,
      revision: "v2",
      evidence: "PRIVATE",
      counterEvidence: "相对落后",
      nextCheck: "核对入场时点",
    };
    expect(() => ledger.reflect({ ...note, horizon: 20 })).toThrow();
    expect(() => ledger.reflect({ ...note, nextCheck: " " })).toThrow();
    const receipt = ledger.reflect(note);
    expect(ledger.reflect(note)).toEqual(receipt);
    expect(() => ledger.reflect({ ...note, evidence: "changed" })).toThrow();
    expect(ledger.show(ids.caseId).reflections).toHaveLength(1);
    const reviewed = attributionReport(readBoard(file), ids.caseId);
    expect(reviewed.horizons[0].feedback.reviewed).toBe(1);
    expect(JSON.stringify(reviewed)).not.toContain("PRIVATE");
    ledger.score({ ...market, revision: "v3" });
    expect(attributionReport(readBoard(file)).horizons[0].feedback.reviewed).toBe(0);
    expect(() => ledger.reflect(note)).toThrow();
    ledger.score({ ...market, revision: "correction", closes: { XYZ: {}, SPY: {} } });
    const latest = attributionReport(readBoard(file), ids.caseId);
    expect(latest.horizons[0]).toMatchObject({ scored: 0, unavailable: 1, meanMarket: null });
    expect(latest.rows[0].attribution).toBeNull();
    expect(latest.horizons[0].feedback.ignored).toBe(0);
    expect(() => ledger.reflect({ ...note, revision: "correction" })).toThrow();
    ledger.db.exec("DROP TABLE reflections");
    expect(readBoard(file).error).toBeUndefined();
  } finally {
    ledger.db.close();
  }
});

test("research summaries retain case references and hide private positions and raw sources", () => {
  const file = path();
  const { db } = new Ledger(file);
  try {
    const after = "2026-07-03T00:00:00Z";
    runMethod(db, "earnings-preview@1", preview, "2026-07-01T00:00:00Z");
    runMethod(db, "earnings-reassess@1", disclosure, after);
    runMethod(db, "thesis-check@1", check, after);
    runMethod(db, "portfolio-stress@1", { ...stress, holdings: [{ symbol: "PRIVATE", valueCents: 100000 }] }, after);
    const { research } = readBoard(file);
    expect(research.map((r) => r.kind)).toEqual(["stress", "thesis_check", "thesis_review", "expectations"]);
    expect(research[0].summary).toContain("超出");
    expect(research[1].caseId).toBe(check.caseId);
    expect(research[2].summary).toContain("支持");
    expect(JSON.stringify(research)).not.toContain("PRIVATE");
    expect(JSON.stringify(research)).not.toContain(preview.ref);
  } finally {
    db.close();
  }
});
