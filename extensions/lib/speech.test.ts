import { expect, test } from "bun:test";
import type { Brief } from "../atw/ask";
import type { BoardRun } from "../atw/queries";
import { cleanSpeech, researchSpeech, reviewSpeech } from "./speech";

const point = (text: string) => ({ text, refs: [1] });
const brief: Brief = {
  symbol: "XYZ",
  created: "2026-03-17T23:00:00Z",
  experts: true,
  question: "问题原文",
  summary: "旧摘要",
  steps: [
    { title: "外部消息", state: "source", finding: "外部原文", why: "" },
    ...(["news", "news", "fundamental"] as const).map((expert) => ({
      expert,
      title: "报告",
      state: "opinion" as const,
      finding: "专家原文",
      why: "",
    })),
  ],
  synthesis: {
    answer: point("增长能否持续仍待验证。"),
    reason: point("订单放缓。"),
    challenge: point("利润率可能回落。"),
    next: point("核对下季指引。"),
    trace: {
      driver: point("跌幅集中在公告日。"),
      hypotheses: [],
      weights: [{ ref: 2, use: "保留", why: "时间重合不能证明因果。" }],
    },
  },
};

test("research speaks the PM's evidence and limits, counting a follow-up only once", () => {
  const item = researchSpeech(brief);
  expect(item.kind).toBe("research");
  for (const text of [item.brief, item.full]) {
    for (const fact of ["XYZ", "研究", "增长能否持续", "订单放缓", "跌幅集中", "利润率", "核对下季指引"]) expect(text).toContain(fact);
    expect(text).not.toMatch(/原文|旧摘要|批准|决议|置信度/);
  }
  expect(item.full).toMatch(/2个研究角色/);
  expect(item.full).toContain("时间重合不能证明因果");
});

test("unresolved conflicts and gaps survive a long answer and are also available without synthesis", () => {
  const manager: Brief["manager"] = {
    status: "conflict",
    headline: "暂缓判断",
    conflicts: ["两份报表口径不同"],
    gaps: ["缺少季报"],
    tasks: [],
    checks: [],
  };
  const long = point("需要更多证据才能确定。".repeat(90));
  const synthesis = { ...brief.synthesis!, answer: long, reason: long, challenge: long };
  for (const report of [synthesis, undefined]) {
    const item = researchSpeech({ ...brief, manager, synthesis: report, summary: manager.headline });
    expect(item.brief.length).toBeLessThanOrEqual(155);
    expect(item.full.length).toBeLessThanOrEqual(800);
    for (const text of [item.brief, item.full]) {
      expect(text).toContain("报表口径不同");
      expect(text).toContain("缺少季报");
      if (report) expect(text).toContain("核对下季指引");
      else expect(text).toContain("暂缓判断");
    }
  }
});

const approved = {
  id: "a",
  decisionId: "d",
  state: "done",
  workflow: "assess@1",
  day: "2026-03-17",
  close: 999,
  model: "model",
  created: "",
  asOf: "",
  validUntil: "",
  decidedAt: "",
  parentRunId: null,
  baseDecisionId: null,
  error: null,
  action: "approve",
  draftSide: "long",
  quantity: 6,
  risk: "缩仓批准",
  redteam: "方案成立",
  reason: "回撤可控。",
  redTeamResponse: "已核对宏观假设。",
  missing: null,
  backtest: null,
  steps: [],
  supersededEarnings: false,
  entry: 145.5,
  stop: 130,
  holdingDays: 20,
} satisfies BoardRun;

test("approval reads only the recorded terms, alongside both reviews and the reason", () => {
  const item = reviewSpeech("XYZ", approved);
  expect(item.kind).toBe("decision");
  expect(item.changed).toBeFalsy();
  for (const text of [item.brief, item.full]) {
    for (const field of ["XYZ", "做多", "6股", "145.5", "130", "20天", "风控", "缩仓批准", "方案成立", "回撤可控"])
      expect(text).toContain(field);
    expect(text).not.toMatch(/999|置信度|已成交/);
  }
  expect(item.full).toContain("已核对宏观假设");
  const sparse = reviewSpeech("XYZ", { ...approved, entry: null, holdingDays: null, risk: null, redteam: null });
  expect(sparse.full).not.toMatch(/进场|持有|缩仓批准|方案成立|999|null|undefined/);
});

test("rejected and deferred decisions never present draft terms as an executable plan", () => {
  for (const action of ["defer", "reject"]) {
    const item = reviewSpeech("XYZ", { ...approved, action, quantity: 0, risk: "否决", reason: "数据过期" }, approved);
    expect(item.changed).toBe(true);
    for (const text of [item.brief, item.full]) {
      expect(text).toContain(action === "defer" ? "暂缓" : "否决");
      expect(text).toContain("数据过期");
      expect(text).toContain("上次");
      expect(text).not.toMatch(/股|145.5|130|20天|做多/);
    }
  }
});

test("no proposal is research, even after an approval or when step verdicts exist", () => {
  const run = { ...approved, decisionId: null, action: null, quantity: null, missing: "持仓尚未核实。\n等待财报。" };
  const item = reviewSpeech("XYZ", run, approved);
  expect(item.kind).toBe("research");
  expect(item.changed).toBeFalsy();
  for (const text of [item.brief, item.full]) {
    expect(text).toContain("研究");
    expect(text).toContain("持仓尚未核实");
    expect(text).not.toMatch(/批准|风控|方案成立|回撤可控|145.5|做多|股/);
  }
  expect(item.full).toContain("等待财报");
});

test("a comparison names material changes and ignores rewording", () => {
  const same = reviewSpeech("XYZ", { ...approved, reason: "表达有变化", redTeamResponse: "补充说明" }, approved);
  expect(same.changed).toBe(false);
  expect(same.brief).toContain("上次");
  for (const [key, value, label] of [
    ["quantity", 4, "数量"],
    ["entry", 148, "进场"],
    ["stop", 129, "止损"],
    ["holdingDays", 25, "持有"],
    ["draftSide", "short", "方向"],
    ["risk", "批准", "风控"],
    ["redteam", "方案存疑", "反方"],
  ] as const) {
    const item = reviewSpeech("XYZ", { ...approved, [key]: value }, approved);
    expect(item.changed).toBe(true);
    expect(item.brief).toContain("上次");
    expect(item.full).toContain(label);
  }
});

test("saved prose is bounded and does not speak paths, URLs, tables, quotes or code", () => {
  const text =
    "现金流改善。\n| 隐藏表格 |\n> 隐藏引用\n```ts\n隐藏代码\n```\n`内联代码` /tmp/账户.csv https://example.com\n" +
    "谨慎核实。".repeat(300);
  for (const item of [
    reviewSpeech("XYZ", { ...approved, reason: text }),
    researchSpeech({ ...brief, summary: text, synthesis: undefined }),
  ]) {
    expect(item.brief.length).toBeLessThanOrEqual(155);
    expect(item.full.length).toBeLessThanOrEqual(800);
    for (const spoken of [item.brief, item.full]) {
      expect(spoken).toContain("现金流改善");
      expect(spoken).not.toMatch(/隐藏|代码|tmp|账户|example|https|\||`/);
    }
  }
});

test("speech cleanup keeps leading decimals, dates and financial ratios intact", () => {
  expect(cleanSpeech("142.5 美元，预计 2026/8/12 公布。\n- P/E 为 24.2。")).toBe("142.5 美元，预计 2026/8/12 公布。 P/E 为 24.2。");
  expect(cleanSpeech("详见 [公告](https://test.example) reports/atw.html")).toBe("详见 公告");
});

test("all sections compete for the space left after short fields have been read", () => {
  const long = point("关键指标有待确认，".repeat(80));
  const item = researchSpeech({
    ...brief,
    synthesis: {
      answer: long,
      reason: point("依据" + long.text),
      next: point("复查" + long.text),
      challenge: point("风险" + long.text),
      trace: { driver: point("归因" + long.text), hypotheses: [], weights: [2, 3].map((ref) => ({ ref, use: "保留", why: long.text })) },
    },
    manager: { status: "conflict", headline: "暂缓", gaps: ["缺失" + long.text], conflicts: ["冲突" + long.text], tasks: [], checks: [] },
  });
  expect(item.brief.length).toBeLessThanOrEqual(155);
  expect(item.full.length).toBeLessThanOrEqual(800);
  expect(item.brief).toContain("下一步");
});

test("an unpublished or incomplete approval cannot supply an approved position", () => {
  for (const patch of [{ quantity: null }, { quantity: 0 }, { decisionId: null }, { state: "failed" }]) {
    const item = reviewSpeech("XYZ", { ...approved, ...patch });
    expect(item.kind).toBe("research");
    expect(item.full).not.toMatch(/批准|145.5|130|20天|6股/);
  }
});

test("a change in verdict identifies the old review without repeating an unchanged position", () => {
  const item = reviewSpeech("XYZ", { ...approved, risk: "批准" }, approved);
  expect(item.full).toContain("上次风控缩仓批准");
  expect(item.full.match(/6股/g)).toHaveLength(1);
});

test("a repeated PM conclusion is read once, even with formatting and punctuation", () => {
  const answer = point("行业影响仍待核查。");
  const item = researchSpeech({ ...brief, synthesis: { ...brief.synthesis!, answer, reason: point("**行业影响仍待核查**"), challenge: answer } });
  for (const text of [item.brief, item.full]) {
    expect(text.match(/行业影响仍待核查/g)).toHaveLength(1);
    expect(text).toContain("核对下季指引");
  }
});

test("a change to a rejected or deferred draft alone is silent", () => {
  for (const action of ["reject", "defer"]) {
    const prior = { ...approved, action, quantity: 0 };
    const item = reviewSpeech("XYZ", { ...prior, entry: 155, stop: 125, holdingDays: 14 }, prior);
    expect(item.changed).toBe(false);
    expect(item.full).not.toMatch(/进场价|止损价|持有期/);
  }
});

test("a long research brief leads with a complete qualified conclusion and risks", () => {
  const answer = "按上周五收盘价127.53美元，仍有长期吸引力，但现价能否补偿盈利质量风险尚无定论。";
  const risk = "利润率下降，现金回收情况有待核实。";
  const more = "还有其他未核查的数据。".repeat(40);
  const item = researchSpeech({
    ...brief,
    synthesis: {
      answer: point(answer + more),
      challenge: point(risk + more),
      next: point("需要交叉核实。" + more),
      reason: point("公告后的价格反应尚无定论。" + more),
      trace: { driver: point("同业走势不足以解释跌幅。" + more), hypotheses: [], weights: [] },
    },
    manager: { status: "limited", headline: "有条件", gaps: ["缺当季现金流。" + more], conflicts: [], tasks: [], checks: [] },
  });
  for (const spoken of [item.brief, item.full]) {
    expect(spoken).toContain(answer);
    expect(spoken).toContain(risk);
    expect(spoken).toContain("缺当季现金流");
    expect(spoken).not.toContain("…");
  }
  expect(item.brief).toEndWith("详见简报。");
  expect(item.brief.length).toBeLessThanOrEqual(155);
});

test("a review without holdings reads the PM's conclusion, skipping the report title and metadata", () => {
  const conclusion = "值得继续跟踪，但证据不足以判断有安全边际。";
  const missing = [
    "未确认持仓，保留一般研究。",
    "# XYZ 投资研究综合判断",
    "**研究截止：2026-12-14 05:21 UTC｜最新收盘：127.53 美元（12/11）**",
    "**结论：" + conclusion + "**",
    "需核对现金流。".repeat(80),
  ].join("\n\n");
  const item = reviewSpeech("XYZ", { ...approved, decisionId: null, action: null, quantity: null, missing });
  expect(item.kind).toBe("research");
  for (const spoken of [item.brief, item.full]) {
    expect(spoken).toContain("未确认持仓");
    expect(spoken).toContain(conclusion);
    expect(spoken).not.toMatch(/投委会决议|批准|研究截止|研究综合判断|UTC|\*|#/);
  }
});
