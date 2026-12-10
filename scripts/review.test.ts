import { describe, expect, test } from "bun:test";
import { buildPrompt, parseArgs, readEvents } from "./review";

describe("arguments", () => {
  test("defaults to the Codex subscription; alias, symbols, question and context", () => {
    expect(parseArgs(["nvda"], {})).toEqual({ model: "openai", symbols: ["NVDA"], question: undefined, context: undefined });
    expect(parseArgs(["ollama", "NVDA,aapl", "-q", "要不要减仓？", "--context", "跌破 128"], {})).toEqual({
      model: "ollama",
      symbols: ["NVDA", "AAPL"],
      question: "要不要减仓？",
      context: "跌破 128",
    });
  });
  test("PI_MODEL is ignored (the justfile always sets it to Ollama); REVIEW_MODEL picks an alias", () => {
    expect(parseArgs(["NVDA"], { PI_MODEL: "ollama/qwen" }).model).toBe("openai");
    expect(parseArgs(["NVDA"], { REVIEW_MODEL: "deepseek" }).model).toBe("deepseek");
    expect(() => parseArgs(["NVDA"], { REVIEW_MODEL: "anthropic/claude" })).toThrow(/REVIEW_MODEL/);
  });
  test("no symbol or an unknown option: usage", () => {
    expect(() => parseArgs([], {})).toThrow(/用法/);
    expect(() => parseArgs(["NVDA", "--fast"], {})).toThrow(/--fast/);
  });
});

test("the prompt forbids questions back and asks for a decision", () => {
  const p = buildPrompt("NVDA", undefined, "收盘站上 701.45");
  expect(p).toContain("代码：NVDA");
  expect(p).toContain("背景：收盘站上 701.45");
  expect(p).toContain("不要反问");
  expect(p).toContain("## 投委会决议");
});

test("events: the final answer and the experts convened", () => {
  const lines = [
    JSON.stringify({ type: "tool_execution_start", toolName: "convene_committee", args: { tasks: [{ expert: "technical" }, { expert: "news" }] } }),
    JSON.stringify({ type: "tool_execution_start", toolName: "convene_committee", args: { tasks: [{ expert: "risk" }, { expert: "technical" }] } }),
    "not json",
    JSON.stringify({ type: "agent_end", messages: [{ role: "user", content: [{ type: "text", text: "q" }] }, { role: "assistant", content: [{ type: "text", text: "## 投委会决议\n**建议：观望**" }] }] }),
  ].join("\n");
  const r = readEvents(lines);
  expect(r.experts).toEqual(["technical", "news", "risk"]);
  expect(r.answer).toContain("建议：观望");
});

test("--intraday: a smaller committee and the tag the dashboard reads", async () => {
  const { parseArgs, buildPrompt, INTRADAY_TAG } = await import("./review");
  expect(parseArgs(["SPY", "--intraday", "--context", "x"], {}).intraday).toBe(true);
  const p = buildPrompt("SPY", undefined, "x", true);
  expect(p.startsWith(`【无人值守复查】${INTRADAY_TAG}`)).toBe(true);
  expect(p).toContain("只召集风险经理、技术分析师和新闻分析师");
  expect(buildPrompt("SPY", undefined, "x")).not.toContain(INTRADAY_TAG);
});
