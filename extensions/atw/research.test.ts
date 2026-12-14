import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ask } from "./ask";
import { inspect, summarize } from "./research";
import { readBoard } from "./queries";
import { renderBoard } from "../../scripts/atw-dashboard";

const question = "请研究 NVDA 是否值得投资";
const now = Date.parse("2026-05-12T21:00:00Z");
const pt = { text: "研究证据有局限。", refs: [2] };
const answer = { answer: pt, reason: pt, challenge: { text: "仍无法验证。", refs: [1] }, next: pt };
function pmTrace(refs: number[], news: number[]) {
  return {
    driver: { text: "事件与异动相近，原因仍需核实。", refs: news },
    hypotheses: ["治理", "经营"].map((name) => ({ name, support: "存在相关线索", against: "缺少验证", test: "核查披露", refs: [2] })),
    weights: refs.map((ref) => ({ ref, use: "保留" as const, why: "仍待核对" })),
  };
}
function reply(data: object) {
  return {
    ok: true,
    stdout: JSON.stringify({
      type: "agent_end",
      messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: JSON.stringify(data) }] }],
    }),
    stderr: "",
    code: 0,
    timedOut: false,
    aborted: false,
    ms: 10,
  };
}

test("autonomous workflow gathers first, selects experts, and saves traceable synthesis even with unavailable prices", async () => {
  const root = mkdtempSync(join(tmpdir(), "research-"));
  try {
    const calls: string[] = [];
    const b = await ask(
      root,
      { question, automatic: true, experts: true },
      now,
      async (tasks) => {
        calls.push("team");
        expect(tasks.map((t) => t.expert)).toEqual(["fundamental", "news", "technical"]);
        expect(tasks[0].request).toContain("公开财报证据");
        return tasks.map((task) => ({ task, toolCalls: [], report: "**判断** 仍需复核。", result: reply({}) }));
      },
      {
        refreshPrices: async () => {
          calls.push("prices");
          throw Error("offline");
        },
        gatherFundamentals: async () => {
          calls.push("facts");
          return { source: "fixture", earnings: "公开财报证据", valuation: "示例倍数" };
        },
        inspect: async () => [],
        summarize: async (dir, q, steps) =>
          summarize(dir, q, steps, async (_, args) => {
            calls.push("digest");
            expect(args).toContain("--no-builtin-tools");
            expect(args.at(-1)).toContain("仍需复核");
            return reply({ ...answer, trace: pmTrace([4, 5, 6], [5]) });
          }),
      },
    );
    expect(calls).toEqual(["facts", "prices", "team", "digest"]);
    expect(b.synthesis).toEqual({ ...answer, trace: pmTrace([4, 5, 6], [5]) });
    expect(b.steps[0].state).toBe("missing");
    expect(b.steps.filter((s) => s.state === "source")).toHaveLength(2);
    const board = readBoard(join(root, ".atw-review/ledger.sqlite"));
    expect(board.cases).toEqual([]);
    const html = renderBoard(board, new Date(now).toISOString());
    expect(html).toContain('href="#source-0-2"');
    expect(html).toContain('id="source-0-2"');
    expect(html).toContain("研究证据有局限");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reject invented citations and unsupported summaries", async () => {
  const evidence = [{ title: "估值", state: "missing" as const, finding: "暂无", why: "不可用" }];
  for (const refs of [[0], [1], [2], [], [1.5]]) {
    await expect(
      summarize(".", question, evidence, async () =>
        reply({ ...answer, reason: { ...pt, refs: [1] }, next: { ...pt, refs: [1] }, answer: { ...pt, refs } }),
      ),
    ).rejects.toThrow();
  }
});

test("public-only mode tolerates data outage without invoking any model, ambiguous requests stop before fetch", async () => {
  const root = mkdtempSync(join(tmpdir(), "research-"));
  try {
    let count = 0;
    const offline = async () => {
      count++;
      throw Error("offline");
    };
    const services = { refreshPrices: offline, gatherFundamentals: offline, summarize: offline };
    await expect(ask(root, { question: "研究 NVDA AAPL", automatic: true, experts: true }, now, offline, services)).rejects.toThrow();
    expect(count).toBe(0);
    expect(existsSync(join(root, ".atw-review"))).toBeFalse();
    const result = await ask(root, { question, automatic: true }, now, offline, services);
    expect(count).toBe(2);
    expect(result.synthesis).toBeUndefined();
    expect(result.steps.every((s) => s.state === "missing")).toBeTrue();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a holding review requests missing cash flow and still delivers the underlying report if synthesis fails", async () => {
  const root = mkdtempSync(join(tmpdir(), "review-data-"));
  try {
    let task = "";
    const brief = await ask(
      root,
      { question: "复查 NVDA 投资逻辑", automatic: true, experts: true },
      now,
      async (jobs) => {
        task ||= jobs.find((j) => j.expert === "fundamental")?.request ?? "";
        return [{ task: jobs[0], result: reply({}), report: "谨慎。", toolCalls: [] }];
      },
      {
        refreshPrices: async () => {},
        gatherFundamentals: async () => ({ source: "fixture", earnings: "本季自由现金流缺失" }),
        summarize: async () => {
          throw Error("bad reference");
        },
      },
    );
    expect(task).toContain("fa_financials");
    expect(brief.steps.some((s) => s.state === "opinion")).toBeTrue();
    expect(brief.steps.find((s) => s.title === "研究汇总")?.state).toBe("missing");
    expect(brief.synthesis).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("质检只接收合法专家和证据，分歧必须有两个不同的非缺失来源", async () => {
  const steps = [
    { title: "行情", state: "source" as const, finding: "1", why: "来源" },
    { title: "报告", state: "opinion" as const, finding: "2", why: "意见" },
    { title: "缺口", state: "missing" as const, finding: "无", why: "缺价" },
  ];
  const claim = { expert: "technical" as const, kind: "conflict" as const, text: "价格不一致", refs: [1, 2] };
  for (const bad of [{ refs: [1] }, { refs: [1, 1] }, { refs: [1, 3] }, { refs: [1, 4] }, { expert: "risk" }, { text: " " }]) {
    await expect(inspect(".", question, steps, async () => reply({ issues: [{ ...claim, ...bad }] }))).rejects.toThrow();
  }
  expect(
    await inspect(".", question, steps, async (_, args) => {
      expect(args).toContain("--no-extensions");
      expect(args[args.indexOf("--thinking") + 1]).toBe(process.env.COMMITTEE_THINKING || "low");
      return reply({ issues: [claim] });
    }),
  ).toEqual([claim]);
  const long = { ...claim, text: "同一季度口径存在分歧。".repeat(32) };
  expect(await inspect(".", question, steps, async () => reply({ issues: [long] }))).toEqual([long]);
  await expect(inspect(".", question, steps, async () => reply({ issues: [{ ...long, text: "文".repeat(1001) }] }))).rejects.toThrow();
  for (const field of ["answer", "reason"]) {
    const data = { ...answer, answer: { ...pt, refs: [1] }, reason: { ...pt, refs: [1] }, [field]: pt };
    await expect(summarize(".", question, steps, async () => reply(data))).rejects.toThrow();
  }
});

test("研究经理只补查一次，分歧优先于缺口，保留原始报告、质检与补查出处", async () => {
  const root = mkdtempSync(join(tmpdir(), "manager-"));
  const rounds: string[][] = [];
  let prompt = "",
    final = "";
  try {
    const brief = await ask(
      root,
      { question, automatic: true, experts: true },
      now,
      async (tasks) => {
        rounds.push(tasks.map((t) => t.expert));
        prompt = tasks[0].request;
        return tasks.map((task) => ({
          task,
          toolCalls: ["nw_moves(NVDA)"],
          result: reply({}),
          report: rounds.length === 1 ? "首轮" + task.expert : "补查仍有不确定性",
        }));
      },
      {
        refreshPrices: async () => {},
        gatherFundamentals: async () => ({ source: "fixture", earnings: "季报", valuation: "模型", gaps: ["缺现金流"] }),
        inspect: async () => [
          { expert: "technical", kind: "gap", refs: [1], text: "行情缺失" },
          { expert: "news", kind: "conflict", refs: [4, 5], text: "公告日期冲突" },
        ],
        summarize: async (r, q, steps, _, limits) =>
          summarize(
            r,
            q,
            steps,
            async (_, args) => {
              final = args.at(-1)!;
              return reply({ ...answer, answer: { text: "无分歧", refs: [2] }, trace: pmTrace([4, 5, 6, 7], [5, 7]) });
            },
            limits,
          ),
      },
    );
    expect(rounds).toEqual([["fundamental", "news", "technical"], ["news"]]);
    expect(prompt).toContain("公告日期冲突");
    expect(prompt).toContain("首轮fundamental");
    expect(final).toContain("补查仍有不确定性");
    expect(final).toContain("缺现金流");
    expect(brief.manager?.status).toBe("conflict");
    expect(brief.manager?.tasks.at(-1)).toMatchObject({ ref: 7, round: 2, role: "新闻分析师" });
    expect(brief.summary).not.toContain("无分歧");
    expect(brief.synthesis?.answer.refs).toEqual([4, 5]);
    const saved = readBoard(join(root, ".atw-review/ledger.sqlite"));
    expect(saved.briefs?.[0].manager).toEqual(brief.manager);
    expect(saved.cases).toHaveLength(0);
    expect(renderBoard(saved, new Date(now).toISOString())).toContain('href="#source-0-7"');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("缺少同季数据且质检服务失败时仍会定向补查，补查失败不丢失首轮意见", async () => {
  const root = mkdtempSync(join(tmpdir(), "manager-"));
  const calls: string[] = [];
  try {
    const b = await ask(
      root,
      { question: "核查 NVDA FCF", automatic: true, experts: true },
      now,
      async (tasks) => {
        calls.push(tasks.map((t) => t.expert).join());
        if (calls.length > 1) throw Error("provider error");
        return tasks.map((task) => ({ task, toolCalls: [], result: reply({}), report: "原始报告" }));
      },
      {
        refreshPrices: async () => {},
        gatherFundamentals: async () => ({
          source: "fixture",
          earnings: "本季自由现金流缺失",
          cashFlowAvailable: false,
          gaps: ["核实现金流"],
        }),
        inspect: async () => {
          throw Error("internal");
        },
        summarize: async () => answer,
      },
    );
    expect(calls).toEqual(["fundamental,news", "fundamental"]);
    expect(b.manager?.status).toBe("limited");
    expect(b.manager?.gaps[0]).toContain("质检未完成");
    expect(b.manager?.gaps.join()).toContain("补查未交付");
    expect(b.summary).toContain("本季自由现金流尚未核实");
    expect(b.steps.filter((s) => s.state === "opinion")).toHaveLength(2);
    expect(JSON.stringify(b)).not.toContain("provider error");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("单专家首次失败重试，不能把行情当作回测依据", async () => {
  const root = mkdtempSync(join(tmpdir(), "manager-"));
  try {
    const calls: string[] = [];
    const brief = await ask(
      root,
      { question: "回测 NVDA 策略", automatic: true, experts: true },
      now,
      async (tasks) => {
        calls.push(tasks[0].expert);
        if (calls.length === 1) throw Error("offline");
        return [{ task: tasks[0], toolCalls: [], result: reply({}), report: "趋势" }];
      },
      {
        refreshPrices: async () => {},
        gatherFundamentals: async () => {
          throw Error("unexpected");
        },
        inspect: async () => [{ kind: "gap", text: "缺进场规则", refs: [2], expert: "technical" }],
        summarize: async () => {
          throw Error("不应生成汇总");
        },
      },
    );
    expect(calls).toEqual(["technical", "technical"]);
    expect(brief.manager?.gaps.join()).toContain("缺进场规则");
    expect(brief.manager?.checks.join()).toContain("重试成功");
    expect(brief.manager?.gaps.join()).not.toContain("技术分析师未交付");
    expect(brief.synthesis).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("缺回测规则时，财报不能替代回测，质检无疑点不重复派工", async () => {
  const root = mkdtempSync(join(tmpdir(), "manager-"));
  try {
    let rounds = 0;
    const brief = await ask(
      root,
      { question: "研究 NVDA 财报并回测策略", automatic: true, experts: true },
      now,
      async (tasks) => {
        rounds++;
        return tasks.map((task) => ({ task, toolCalls: [], result: reply({}), report: "意见" }));
      },
      {
        refreshPrices: async () => {},
        gatherFundamentals: async () => ({ source: "fixture", earnings: "财报" }),
        inspect: async () => [],
        summarize: async () => ({ ...answer, answer: { text: "策略有效", refs: [2] } }),
      },
    );
    expect(rounds).toBe(1);
    expect(brief.summary).toContain("暂缓判断");
    expect(brief.synthesis?.answer.refs).toEqual([3]);
    expect(brief.manager?.status).toBe("limited");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("if inspection times out, withhold the PM verdict and label price explanations as hypotheses", async () => {
  const root = mkdtempSync(join(tmpdir(), "inspection-"));
  try {
    const brief = await ask(
      root,
      { question: "XYZ 估值", automatic: true, experts: true },
      now,
      async (tasks) => tasks.map((task) => ({ task, toolCalls: [], report: "独立意见", result: reply({}) })),
      {
        refreshPrices: async () => {},
        gatherFundamentals: async () => ({ source: "fixture", valuation: "估值数据", gaps: ["缺少预测"] }),
        inspect: (r, q, s) => inspect(r, q, s, async () => ({ ...reply({}), ok: false, timedOut: true })),
        summarize: async () => ({ ...answer, answer: { text: "唯一原因已经确定", refs: [2] }, trace: pmTrace([3], [2]) }),
      },
    );
    expect(brief.manager?.inspection).toBe("incomplete");
    expect(brief.manager?.gaps[0]).toContain("模型超时");
    expect(brief.summary).toContain("暂缓判断");
    const html = renderBoard(readBoard(join(root, ".atw-review/ledger.sqlite")), brief.created);
    expect(html).not.toContain("唯一原因已经确定");
    expect(html).toContain("归因假设");
    expect(html).toContain("独立意见");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an issuer quarter supports a conditional earnings answer during a Yahoo outage only with the right citation", async () => {
  const root = mkdtempSync(join(tmpdir(), "research-"));
  try {
    for (const [question, cite, supported] of [
      ["NVDA 财报", true, true],
      ["NVDA 财报", false, false],
      ["NVDA 财报及估值", true, false],
      ["NVDA 财报和自由现金流", true, false],
    ] as const) {
      const brief = await ask(
        root,
        { question, automatic: true, experts: true },
        now,
        async (tasks) => tasks.map((task) => ({ task, toolCalls: [], report: "仅讨论已披露季度。", result: reply({}) })),
        {
          refreshPrices: async () => {},
          gatherFundamentals: async () => ({ source: "Yahoo", gaps: ["待检查最新报告期"] }),
          searchWeb: async () => ({
            items: [],
            checks: ["已查原文"],
            release: {
              topic: "earnings",
              published: "2026-04-20",
              url: "https://nvidianews.nvidia.com/results",
              title: "季报",
              impact: "未确认最新一期",
              detail: "本季收入增长。",
            },
          }),
          inspect: async () => [],
          summarize: async (_root, _question, steps) => ({
            ...answer,
            answer: { text: "仅该季度有增长。", refs: [cite ? steps.findIndex((s) => !!s.external) + 1 : 1] },
          }),
        },
      );
      expect(brief.manager?.status).toBe("limited");
      expect(brief.synthesis?.answer.text === "仅该季度有增长。").toBe(supported);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
