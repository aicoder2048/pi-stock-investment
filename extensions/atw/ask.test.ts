import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { toCsv } from "../market-data";
import { ask } from "./ask";
import { readBoard } from "./queries";
import { writeBoard } from "../../scripts/atw-dashboard";
import { Ledger } from "./ledger";
import { runMethod } from "./methods";
import sample from "../../trading/examples/valuation.json";

function local() {
  const root = mkdtempSync(join(tmpdir(), "ask-"));
  mkdirSync(join(root, "data"));
  for (const symbol of ["NVDA", "SPY"]) {
    const rows = Array.from({ length: 21 }, (_, i) => {
      const c = 100 + i * (symbol === "NVDA" ? 1 : 0.5);
      return {
        date: new Date(Date.UTC(2026, 2, 2 + i + 2 * Math.floor(i / 5))).toISOString().slice(0, 10),
        c,
        o: c,
        h: c,
        l: c,
        adj: c,
        v: 100,
      };
    });
    writeFileSync(join(root, "data", symbol + ".csv"), toCsv(rows));
  }
  return root;
}
const now = Date.parse("2026-03-30T23:00:00Z");
test("one question generates a visible, replayable brief without a committee decision", async () => {
  const root = local();
  try {
    const question = "请研究 NVDA 是否值得投资？<script>alert(1)</script>";
    const first = await ask(root, { question }, now);
    expect(first.steps[0].finding).toContain("+20.00%");
    expect(first.steps[0].finding).toContain("+10.00%");
    expect(first.steps.filter((s) => s.state === "missing")).toHaveLength(2);
    await ask(root, { question }, now);
    const board = readBoard(join(root, ".atw-review/ledger.sqlite"));
    expect(board.cases).toHaveLength(0);
    expect(board.briefs).toHaveLength(1);
    const html = readFileSync(writeBoard(root), "utf8");
    expect(html).toContain("研究委托");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("还没有议题");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("missing evidence never borrows an unrelated stock or a sample strategy", async () => {
  const root = local();
  try {
    const ledger = new Ledger(join(root, ".atw-review/ledger.sqlite"));
    runMethod(ledger.db, "valuation-expectations@1", sample, "2026-07-07T00:00:00Z");
    ledger.db.close();
    const b = await ask(root, { question: "回测 NVDA 的交易策略并检查估值" }, Date.parse("2026-07-08T00:00:00Z"));
    expect(b.steps.every((s) => s.state === "missing")).toBeTrue();
    expect(JSON.stringify(b)).not.toContain("21.07%");
    expect(JSON.stringify(b)).not.toContain("79 笔");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("ambiguity stops without creating a ledger", async () => {
  const root = local();
  try {
    await expect(ask(root, { question: "研究 NVDA 和 AAPL" })).rejects.toThrow();
    expect(existsSync(join(root, ".atw-review"))).toBeFalse();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unavailable AI service yields explicit gaps and keeps local results", async () => {
  const root = local();
  try {
    const report = await ask(root, { question: "研究 NVDA", experts: true }, now, async (tasks) => {
      expect(tasks.map((t) => t.expert)).toEqual(["fundamental", "news"]);
      expect(tasks[0].request).toContain("+20.00%");
      throw Error("private service details");
    });
    expect(report.steps[0].state).toBe("done");
    expect(report.steps.slice(-2).map((s) => s.state)).toEqual(["missing", "missing"]);
    expect(JSON.stringify(report)).not.toContain("private service details");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("standalone studies stay separate even when the symbol is identical", async () => {
  const root = local();
  try {
    const ledger = new Ledger(join(root, ".atw-review/ledger.sqlite"));
    for (const caseId of ["a", "b"])
      runMethod(ledger.db, "valuation-expectations@1", { ...sample, caseId, symbol: "NVDA" }, "2026-07-07T00:00:00Z");
    ledger.db.close();
    const later = Date.parse("2026-07-08T00:00:00Z");
    const question = "研究 NVDA 估值";
    await expect(ask(root, { question }, later)).rejects.toThrow("--case");
    const report = await ask(root, { question, caseId: "b" }, later);
    expect(report.steps[1].finding).toContain("· b");
    expect(report.steps[1].finding).toContain("21.07%");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("估值遇到市场大幅变化时增加宏观对照，行情引用不能替代估值依据", async () => {
  const root = local();
  try {
    for (const ref of [1, 2]) {
      const point = { text: "假设敏感性较高。", refs: [ref] };
      const b = await ask(
        root,
        { question: "研究 NVDA 估值", automatic: true, experts: true },
        now,
        async (tasks) =>
          tasks.map((task) => ({
            task,
            result: { ok: true, stdout: "", stderr: "", code: 0, timedOut: false, aborted: false, ms: 1 },
            report: "估值研究",
            toolCalls: ["fa_overview(NVDA)"],
          })),
        {
          refreshPrices: async () => {},
          gatherFundamentals: async () => ({ source: "fixture", valuation: "情景分析" }),
          inspect: async () => [],
          summarize: async () => ({ answer: point, reason: point, challenge: point, next: point }),
        },
      );
      expect(b.manager?.tasks.map((t) => t.role)).toEqual(["基本面分析师", "宏观策略师"]);
      expect(b.manager?.status).toBe(ref === 1 ? "limited" : "ready");
      expect(b.summary.includes("暂缓判断")).toBe(ref === 1);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
