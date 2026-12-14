import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import reportExtension, { attendance, findRecommendation, findTicker, lastQuestion, reportMarkdown, reportName, saveReport } from "./report";

const answer = `## 投委会决议：现在不抄底，先观望
**跌得多，但还没看到止跌。** 信心：中。

| 专家 | 关键依据 |
|---|---|
| 技术 | NVDA 收 $132.82，ATR 10.69 |
| 新闻 | SEC 调查，NVDA 事件风险高 |`;

describe("file name", () => {
  test("<mmddyy>-<ticker-recommendation>-<hhmmss>.pdf in local time", () => {
    expect(reportName("英伟达可以抄底吗？", answer, new Date(2026, 11, 9, 22, 6, 5))).toBe("120926-NVDA-现在不抄底-220605.pdf");
  });

  test("ticker from the question first; common abbreviations are not tickers", () => {
    expect(findTicker("BTCUSDT 能买吗？用 ATR 止损", "ETH ETH ETH")).toBe("BTCUSDT");
    expect(findTicker("我的仓位", "ATR CEO SEC USD")).toBeUndefined();
    expect(findTicker("0700.HK 怎么看", "")).toBe("0700.HK");
  });

  test("recommendation from '建议：' or the decision heading", () => {
    expect(findRecommendation("## 投委会决议\n**建议：等待条件（不现在做）** —— 理由")).toBe("等待条件");
    expect(findRecommendation(answer)).toBe("现在不抄底");
    expect(findRecommendation("## 投委会决议\n\n**MSFT：观望，维持空仓，不挂买单。** 截至收盘")).toBe("观望");
    expect(findRecommendation("## 投委会决议（更新）\n**建议：改为分批买入。**")).toBe("改为分批买入");
    expect(findRecommendation("没有结论")).toBeUndefined();
  });

  test("falls back to 投委会决议 and strips characters a file name cannot have", () => {
    const n = reportName("怎么看？", "## 投委会决议\n先等", new Date(2026, 0, 2, 3, 4, 5));
    expect(n).toBe("010226-投委会决议-030405.pdf");
    expect(reportName("A/B", "**建议：买 入/卖出**", new Date(2026, 0, 2, 3, 4, 5))).not.toMatch(/[/\s]/);
  });
});

describe("content", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "英伟达可以抄底吗？" }] },
    { role: "toolResult", toolName: "convene_committee", details: { reports: [{ name: "技术分析师", ok: true, status: "✅", ms: 38000, tools: 6 }] } },
    { role: "toolResult", toolName: "convene_committee", details: { reports: [{ name: "风险经理", ok: false, status: "⏱️", ms: 900000, tools: 2 }] } },
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: answer }] },
  ];

  test("question and every expert across all meetings of the run", () => {
    expect(lastQuestion(messages)).toBe("英伟达可以抄底吗？");
    expect(attendance(messages).map((x) => x.name)).toEqual(["技术分析师", "风险经理"]);
  });

  test("metadata table, then the full answer", () => {
    const md = reportMarkdown({ question: "a | b\nc", answer, model: "openai-codex/gpt-6.2-sol", when: new Date(2026, 11, 9, 22, 6, 5), experts: attendance(messages) });
    expect(md).toContain("| 问题 | a ／ b c |");
    expect(md).toContain("| 时间 | 2026-12-09 22:06:05 |");
    expect(md).toContain("技术分析师 √ 38秒 · 工具 6 次；风险经理 × 900秒");
    expect(md).toContain("## 投委会决议：现在不抄底");
  });
});

test("registers /atw:report and its alias without adding tools", () => {
  const cmds: string[] = [];
  reportExtension({ registerCommand: (n: string) => cmds.push(n), registerTool: () => cmds.push("TOOL"), on() {} } as any);
  expect(cmds).toEqual(["atw:report", "report"]);
});

test("renders a real PDF with uv + reportlab", async () => {
  const dir = mkdtempSync(join(tmpdir(), "report-test-"));
  try {
    const path = await saveReport({ question: "英伟达可以抄底吗？", answer, model: "test/model", when: new Date(2026, 11, 9, 22, 6, 5), experts: [], dir });
    expect(path).toBe(join(dir, "120926-NVDA-现在不抄底-220605.pdf"));
    expect(existsSync(path)).toBe(true);
    expect(existsSync(path + ".part")).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);

test("intraday reports are named 盘中", async () => {
  const { reportName } = await import("./report");
  expect(reportName("TSLA 怎么办", "## 投委会决议\n建议：减仓一半", new Date(2026, 11, 10, 12, 30, 5), true)).toBe("121026-盘中-TSLA-减仓一半-123005.pdf");
});

test("watch updates are labeled as research rather than committee decisions", () => {
  const name = reportName("NVDA 研究", "研究复核 · 保留原决议与监控条件", new Date(2026, 11, 9, 22, 6, 5));
  expect(name).toBe("120926-NVDA-研究复核-220605.pdf");
});
