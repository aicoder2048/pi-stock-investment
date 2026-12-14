import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "bun:test";
import voiceExtension, { anyAnswerText, finalAnswer, plain, speechText } from "./voice";

const answer = `## 投委会决议
**建议：等待条件（不现在做）—— 等日线收盘站上 54,066 再进场** —— 信号级别不对。
信心：**中低**

## 专家意见摘要
| 专家 | 结论 |
|---|---|
| 技术分析师 | 观望 |

## 执行计划
- **进场**：日线收盘站上 54,066 → 次日进场
- **仓位**：0.25 BTC（风控批准的上限）
- **止损**：50,000，用止损市价单

## 主要风险
1. 逆势单`;

describe("speech text", () => {
  test("reads the decision, confidence and plan; skips tables and other sections", () => {
    const t = speechText(answer);
    expect(t).toContain("建议：等待条件");
    expect(t).toContain("信心：中低");
    expect(t).toContain("仓位：0.25 BTC");
    expect(t).not.toContain("风控批准的上限"); // asides in brackets are dropped
    expect(t).not.toContain("|");
    expect(t).not.toContain("技术分析师");
    expect(t).not.toContain("逆势单");
    expect(t).not.toMatch(/[*#`]/);
  });

  test("also works when the decision is written inline, without a heading", () => {
    const t = speechText("**投委会决议：现在不买 NVDA。新增仓位 0 股。** 信心：中。\n\n- **技术面：反弹尚未扭转跌势。**");
    expect(t).toContain("现在不买 NVDA");
    expect(t).toContain("信心：中");
    expect(t).not.toContain("技术面");
  });

  test("keeps the conclusion written on the heading line", () => {
    const t = speechText("## 投委会决议：现在不抄底，先观望\n\n**跌得多，但还没看到止跌。** 信心：中等。");
    expect(t).toContain("现在不抄底，先观望");
    expect(t).toContain("信心：中等");
  });

  test("says nothing for answers that are not committee decisions", () => {
    expect(speechText("RSI 是相对强弱指标……")).toBe("");
  });

  test("long text is cut at a sentence end", () => {
    const long = "## 投委会决议\n" + "这是一句很长的话。".repeat(200);
    const t = speechText(long);
    expect(t.length).toBeLessThan(400);
    expect(t.endsWith("完整内容请看屏幕。")).toBe(true);
  });

  test("plain() turns markdown into sentences", () => {
    expect(plain("- **止损**：50,000 → 次日")).toBe("止损：50,000 ，然后 次日。");
  });
});

describe("follow-ups and /atw:voice all", () => {
  test("an updated decision is announced as an update", () => {
    const t = speechText("## 投委会决议（更新）\n**建议：改为分批买入** —— 跌到 200 日均线附近\n信心：中\n\n## 执行计划\n- 仓位：100 股");
    expect(t.startsWith("投委会决议更新。")).toBe(true);
    expect(t).toContain("改为分批买入");
    expect(t).toContain("仓位：100 股");
  });

  test("a plain follow-up is silent by default, but read in all mode (first paragraph)", () => {
    const a = "**200 日均线更适合当趋势过滤器，而不是抄底信号。** 它不试图买在最低点。\n\n技术面：……很长的细节";
    expect(speechText(a)).toBe("");
    const t = anyAnswerText(a);
    expect(t).toContain("200 日均线更适合当趋势过滤器");
    expect(t).not.toContain("很长的细节");
  });

  test("all mode cuts a long first paragraph at a sentence end", () => {
    const t = anyAnswerText("这是一句话。".repeat(60));
    expect(t.length).toBeLessThan(140);
    expect(t.endsWith("详细内容请看屏幕。")).toBe(true);
  });

  test("all mode still reads the full decision when there is one", () => {
    expect(anyAnswerText("## 投委会决议\n**建议：不参与**\n信心：高")).toContain("建议：不参与");
  });
});

describe("final answer", () => {
  test("last assistant text of a normal run", () => {
    expect(finalAnswer([{ role: "user", content: [] }, { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "A" }] }])).toBe("A");
  });
  test("nothing when the run failed or was aborted", () => {
    expect(finalAnswer([{ role: "assistant", stopReason: "error", content: [{ type: "text", text: "A" }] }])).toBe("");
    expect(finalAnswer([{ role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "A" }] }])).toBe("");
  });
});

test("the /voice alias shares /atw:voice settings without adding tools", async () => {
  const commands = new Map<string, RegisteredCommand["handler"]>();
  voiceExtension({
    registerCommand(name, command) { commands.set(name, command.handler); },
    on(_event, _handler) {},
  } as ExtensionAPI);
  expect([...commands.keys()]).toEqual(["atw:voice", "voice"]);
  const notices: string[] = [];
  const ctx = { ui: { notify(message: string) { notices.push(message); } } } as ExtensionCommandContext;
  await commands.get("atw:voice")!("off", ctx);
  await commands.get("voice")!("status", ctx);
  expect(notices).toHaveLength(2);
  expect(notices[1]).toContain("语音播报：关闭");
});

test("a heading or a disclaimer cannot become a spoken decision", () => {
  expect(speechText("尚未形成投委会决议。")).toBe("");
  expect(speechText("## 投委会决议\n尚未形成决议。")).toBe("");
  expect(speechText("## 为什么没有投委会决议\n缺少资料。")).toBe("");
  expect(anyAnswerText("## 投资经理研究判断\n\nXYZ 的现金流仍待核实。")).toBe("XYZ 的现金流仍待核实。");
  expect(anyAnswerText("## 标题\n\n```json\nsecret\n```\n\n结论。")).toBe("结论。");
});

function mockVoice(confirm = false) {
  const spoken: string[] = [], tips: string[] = [];
  const events = new Map<string, Function>();
  const ctx = {
    hasUI: true, sessionManager: { getSessionId: () => "a" },
    ui: { notify: (s: string) => tips.push(s), confirm: async () => confirm },
  };
  voiceExtension({
    on: (key: string, fn: Function) => events.set(key, fn),
    events: { on: (key: string, fn: Function) => events.set(key, fn) },
    registerCommand: (key: string, cmd: RegisteredCommand) => events.set(key, cmd.handler),
  } as unknown as ExtensionAPI, warn => ({
    stop() {},
    async play(text, engine) {
      spoken.push(engine + "/" + text);
      if (engine === "edge") warn("模拟在线语音故障。");
    },
  }));
  const emit = (key: string, input: unknown = {}, context = ctx) => events.get(key)?.(input, context);
  const command = (name: string) => emit("atw:voice", name);
  const event = { sessionId: "a", item: { kind: "research", brief: "研究摘要", full: "研究全文" } };
  const end = { messages: [{ role: "assistant", content: [{ type: "text", text: "## 投委会决议\n未经核验的判断" }] }] };
  return { ctx, command, event, end, emit, spoken, tips };
}

test("Pi speaks a saved brief once, respects mute during review and never replays across sessions", async () => {
  const { ctx, command, event, end, emit, spoken, tips } = mockVoice();
  await emit("session_start");
  if (process.platform === "darwin") expect(tips.at(-1)).toContain("/atw:voice status");
  await command("local");
  await command("on");
  await emit("agent_start");
  await emit("agent_end", end);
  expect(spoken).toEqual([]);
  await command("brief");
  await emit("agent_start");
  await emit("atw:voice-item", event);
  await emit("agent_end", end);
  expect(spoken).toEqual(["local/研究摘要"]);
  await command("full");
  await command("replay");
  expect(spoken.at(-1)).toBe("local/研究全文");
  await command("off");
  const decision = { sessionId: "a", item: { kind: "decision", brief: "暂缓", full: "正式暂缓" } };
  await emit("atw:voice-item", decision);
  await command("replay");
  expect(spoken).toHaveLength(2);
  await command("decision");
  await command("edge");
  await emit("atw:voice-item", decision);
  expect(spoken.at(-1)).toBe("local/正式暂缓");
  await emit("session_shutdown");
  ctx.sessionManager.getSessionId = () => "b";
  await emit("session_start");
  await command("brief");
  await emit("atw:voice-item", event);
  await command("replay");
  expect(spoken).toHaveLength(3);
  expect(tips.at(-1)).toContain("暂无");
});

test.skipIf(process.platform !== "darwin")("voice test uses a fixed sample without a saved report and never replaces replay", async () => {
  const { emit, command, spoken, tips, event } = mockVoice(true);
  await emit("session_start");
  await command("local");
  await command("brief");
  await command("test");
  expect(spoken).toHaveLength(1);
  expect(spoken[0]).toMatch(/^local\/.*语音/);
  expect(tips.at(-1)).toContain("本地");
  await command("replay");
  expect(tips.at(-1)).toContain("暂无");
  await emit("atw:voice-item", event);
  await command("edge");
  await emit("voice", "test");
  expect(spoken[2]).toBe(spoken[0].replace("local/", "edge/"));
  expect(tips.at(-1)).toContain("/atw:voice local");
  await command("local");
  await command("replay");
  expect(spoken[3]).toBe("local/研究摘要");
  await command("off");
  await command("test");
  expect(spoken).toHaveLength(4);
  expect(tips.at(-1)).toContain("关闭");
});

test("only a research turn missing its delivery explains silence in brief and full modes", async () => {
  const { ctx, emit, command, tips, end, event, spoken } = mockVoice();
  await emit("session_start");
  await command("local");
  const tool = { toolName: "atw_context" };
  for (const mode of ["brief", "full", "off", "decision", "changes", "all"]) {
    await command(mode);
    tips.length = 0;
    await emit("agent_start");
    await emit("tool_execution_start", tool);
    await emit("agent_end", end);
    if (mode === "brief" || mode === "full") {
      expect(tips).toHaveLength(1);
      expect(tips[0]).toContain("本轮没有保存简报，未播报。/atw:voice test 可试听。");
    } else expect(tips).toEqual([]);
    expect(spoken).toHaveLength(mode === "all" ? 1 : 0);
  }
  await command("brief");
  tips.length = 0;
  await emit("agent_start");
  await emit("tool_execution_start", tool, { ...ctx, sessionManager: { getSessionId: () => "other" } });
  await emit("agent_end", end);
  await emit("agent_start");
  await emit("tool_execution_start", tool);
  await emit("atw:voice-item", event);
  await emit("agent_end", end);
  await emit("agent_start");
  await emit("agent_end", end);
  expect(tips).toEqual([]);
  expect(spoken.at(-1)).toBe("local/研究摘要");
});
