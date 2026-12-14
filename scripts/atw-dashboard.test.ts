import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../extensions/atw/ledger";
import { readBoard } from "../extensions/atw/queries";
import { submission } from "../extensions/atw/inputs";
import { renderBoard, writeBoard } from "./atw-dashboard";
import example from "../trading/examples/assessment.json";

test("the dashboard separates validation from personal cases, escapes text and creates no ledger on first use", () => {
  const root = mkdtempSync(join(tmpdir(), "atw-dashboard-"));
  try {
    const page = writeBoard(root);
    const file = join(root, ".atw-review", "ledger.sqlite");
    expect(existsSync(file)).toBeFalse();
    expect(readFileSync(page, "utf8")).toContain("还没有议题");
    const ledger = new Ledger(file);
    const sample = new Ledger(join(root, ".atw-review", "validation.sqlite"));
    try {
      const input = submission(example, root, Date.parse(example.snapshot.asOf));
      ledger.submit({ ...input, question: "</article><script>alert(1)</script>" });
      sample.submit({ ...input, question: "synthetic case" });
    } finally {
      ledger.db.close();
      sample.db.close();
    }
    const personal = readFileSync(writeBoard(root), "utf8");
    const validation = readFileSync(join(root, "reports", "atw-validation.html"), "utf8");
    expect(personal).toContain("&lt;script&gt;alert(1)");
    expect(personal).not.toContain("<script>alert(1)");
    expect(personal).not.toContain("synthetic case");
    expect(personal).toContain("atw-validation.html");
    expect(validation).toContain("synthetic case");
    expect(validation).toContain("虚构持仓");
    expect(validation).not.toContain("just atw resume");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a lapsed lease surfaces the interrupted step and retains the completed review without raw evidence", async () => {
  const root = mkdtempSync(join(tmpdir(), "atw-lease-"));
  const file = join(root, "ledger.sqlite");
  const now = Date.parse("2024-01-03T22:00:00Z");
  const ledger = new Ledger(file, () => now);
  try {
    const { runId } = ledger.submit(
      submission(
        {
          ...example,
          snapshot: { ...example.snapshot, day: "2024-01-03", asOf: new Date(now).toISOString(), validUntil: "2024-01-04T01:00:00Z" },
        },
        root,
        now,
      ),
    );
    let started!: () => void;
    const ready = new Promise<void>((resolve) => (started = resolve));
    let release!: () => void;
    const running = ledger.resume(
      runId,
      async (_, step) => {
        await step("risk", async () => ({ verdict: "批准", report: "private test data" }));
        await step(
          "redteam",
          () =>
            new Promise<boolean>((resolve) => {
              release = () => resolve(true);
              started();
            }),
        );
        return { kind: "no_proposal", missing: "test" };
      },
      (s) => s.snapshot,
    );
    await ready;
    const board = readBoard(file);
    release();
    await running;
    const run = board.cases[0].runs[0];
    expect(run.state).toBe("retry_due");
    expect(run.risk).toBe("批准");
    expect(run.steps.at(-1)?.state).toBe("interrupted");
    expect(JSON.stringify(board)).not.toContain("private test data");
    const after = readBoard(file);
    after.cases[0].runs[0].steps.unshift({ ...run.steps[0], state: "failed" });
    const page = renderBoard(after, new Date(now).toISOString());
    expect(page).not.toContain("风控 失败</li>");
    expect(page).toContain("风控 ✓</li>");
    expect(page).toContain("风控 · 失败");
  } finally {
    ledger.db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("review queue distinguishes committee approval from a late choice and hides private notes", async () => {
  const root = mkdtempSync(join(tmpdir(), "atw-reflect-"));
  let now = Date.parse(example.snapshot.asOf);
  const ledger = new Ledger(join(root, ".atw-review", "ledger.sqlite"), () => now);
  try {
    const input = submission(example, root, now);
    input.snapshot.portfolioHash = "fixture";
    const { runId } = ledger.submit(input);
    const run = await ledger.resume(
      runId,
      async () => ({ kind: "decision", action: "approve", quantity: 1, reason: "test" }),
      (s) => s.snapshot,
    );
    now = Date.parse("2026-07-13T21:00:00Z");
    const end = "2026-07-13";
    ledger.score({
      revision: "<v1>",
      sessions: [input.snapshot.day, "2026-07-07", "2026-07-08", "2026-07-09", "2026-07-10", end],
      closes: { XYZ: { [end]: 103 }, SPY: { [end]: 210 } },
    });
    const decisionId = run.decisionId!;
    ledger.respond(decisionId, "accept", "看到结果后补记");
    const page = () => readFileSync(writeBoard(root), "utf8");
    const html = page();
    expect(html).toContain("委员会批准");
    expect(html).toContain("待复盘 1 / 1");
    expect(html).toContain("&lt;v1&gt;</td><td>逾期");
    expect(html).not.toContain("采纳后跑输");
    ledger.reflect({ decisionId, horizon: 5, revision: "<v1>", evidence: "private note", counterEvidence: "落后", nextCheck: "D+20" });
    expect(page()).toContain("待复盘 0 / 1");
    expect(page()).not.toContain("private note");
  } finally {
    ledger.db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("saved opinions appear side by side before gaps, with readable and inert full reports", () => {
  const brief = {
    symbol: "XYZ",
    question: "看法如何？",
    experts: true,
    created: "2026-07-07T21:00:00Z",
    summary: "旧摘要",
    steps: [
      {
        title: "近期表现与市场对照",
        state: "done" as const,
        finding: "2026-06-05 至 2026-07-07，XYZ 收盘 100.00。20 个交易日股价变化 -10.02%，SPY -1.01%。",
        why: "两者相差 -9.00 个百分点。",
      },
      { title: "估值与隐含增长", state: "missing" as const, finding: "没有情景", why: "未知", next: "核对历史估值" },
      {
        title: "基本面分析师",
        state: "opinion" as const,
        finding: "## 结论\n\n**中性：利润增长。** 现金流待核对。\n\n## 下一步\n\n核对原始报表。\n\n<script>alert(1)</script>",
        why: "未验证",
      },
      {
        title: "新闻分析师",
        state: "opinion" as const,
        finding: "## 新闻\n\n**结论：风险仍高。**\n\n|日期|事项|\n|---|---|\n|周一|公告|",
        why: "未验证",
      },
    ],
  };
  const html = renderBoard({ cases: [], research: [], briefs: [brief] }, brief.created);
  expect(html).toContain("中性：利润增长。");
  expect(html).toContain("风险仍高。");
  expect(html.indexOf("风险仍高。")).toBeLessThan(html.indexOf("核对历史估值"));
  expect(html).toContain("-9.00");
  expect(html).toContain("<table");
  expect(html).not.toContain("## 结论");
  expect(html).not.toContain("**结论");
  expect(html).not.toContain("<script>alert(1)</script>");
  expect(html.match(/<details class="expert-report">/g)).toHaveLength(2);
});

test("managed briefs put unresolved issues ahead of analysis and link each round to the right evidence", () => {
  const point = { text: "两份报告意见不同。", refs: [1, 2] };
  const brief = {
    symbol: "XYZ",
    question: "是否值得研究？",
    experts: true,
    automatic: true,
    created: "2026-07-07T21:00:00Z",
    summary: "旧摘要",
    synthesis: {
      answer: point,
      reason: { ...point, text: "对照行业" },
      challenge: { ...point, text: "缺少依据" },
      next: { ...point, text: "等新披露" },
    },
    steps: [
      { title: "基本面分析师", state: "opinion" as const, finding: "报告甲", why: "待核实" },
      { title: "补查", state: "opinion" as const, finding: "报告乙", why: "待核实" },
    ],
    manager: {
      status: "conflict" as const,
      headline: "两处信息仍需澄清",
      conflicts: ["净利润口径冲突" + "说明".repeat(160) + "结尾<script>"],
      gaps: ["缺季报<script>"],
      tasks: [
        { role: "基本面分析师", round: 1 as const, ref: 1, purpose: "了解盈利能力" },
        { role: "基本面分析师", round: 2 as const, ref: 2, purpose: "核对口径<script>" },
      ],
      checks: ["已比对日期<script>"],
    },
  };
  const html = renderBoard({ cases: [], research: [], briefs: [brief, brief] }, brief.created);
  const pos = html.indexOf("两份报告意见不同。");
  expect(pos).toBeGreaterThan(0);
  for (const line of ["两处信息仍需澄清", "净利润口径冲突", "缺季报&lt;script&gt;"]) {
    expect(html.indexOf(line)).toBeGreaterThan(0);
    expect(html.indexOf(line)).toBeLessThan(pos);
  }
  expect(html).not.toContain("旧摘要");
  expect(html).toContain('class="explain"');
  expect(html).toContain("结尾&lt;script&gt;");
  expect(html).toContain("已比对日期&lt;script&gt;");
  const plan = html.split('<details class="manager-plan">')[2].split("</details>")[0];
  expect(plan).toContain("补查");
  expect(plan).toContain("核对口径&lt;script&gt;");
  expect(plan).toContain('href="#source-1-2"');
  expect(html).toContain('id="source-1-2"');
  expect(html).toContain('href="#source-0-1"');
});

test("data-only briefs highlight gaps without implying a model or committee judgment", () => {
  const brief = {
    symbol: "XYZ",
    question: "研究股价",
    experts: false,
    automatic: true,
    created: "2026-07-07T21:00:00Z",
    summary: "尚未获得行情",
    steps: [],
    manager: { status: "data" as const, headline: "尚未获得行情", conflicts: [], gaps: ["缺标的收盘价"], tasks: [], checks: [] },
  };
  const html = renderBoard({ cases: [], research: [], briefs: [brief] }, brief.created);
  expect(html.split("尚未获得行情")).toHaveLength(2);
  expect(html).toContain("缺标的收盘价");
  expect(html).not.toContain("AI 研究判断");
  expect(html).not.toContain('<details class="manager-plan">');
});

test("source disclosures distinguish checks from fallback and failures without changing older briefs", () => {
  const manager = { status: "data" as const, headline: "本次取数", conflicts: [], gaps: [], tasks: [], checks: [] };
  const brief = { symbol: "XYZ", question: "研究股价", experts: false, created: "2026-07-07T21:00:00Z", summary: "", steps: [], manager };
  const sources = [
    { scope: "行情", provider: "Yahoo", status: "used", detail: "日线" },
    { scope: "收盘价", provider: "Massive", status: "verified", detail: "与本地一致" },
    { scope: "财报表格", provider: "Firecrawl", status: "fallback", detail: "补读同页" },
    { scope: "估值", provider: "Yahoo", status: "conflict", detail: "口径有分歧" },
    { scope: "披露", provider: "SEC", status: "unavailable", detail: "请求失败" },
    { scope: "期权", provider: "Flat Files", status: "disabled", detail: "未配置" },
    { scope: "新闻<script>", provider: "A&B", status: "empty", detail: "<img onerror=alert(1)>" },
    null, { scope: "坏记录", provider: "未知", status: "__proto__", detail: "" },
  ];
  const current = { ...brief, manager: { ...manager, sources: JSON.parse(JSON.stringify(sources)) } };
  const html = renderBoard({ cases: [], research: [], briefs: [brief, current] }, brief.created);
  const parts = html.split('<details class="data-sources">');
  expect(parts).toHaveLength(2);
  const panel = parts[1].split("</details>")[0];
  const summary = panel.split("</summary>")[0];
  for (const text of ["数据来源", "Yahoo、Massive、Firecrawl", "备用 1 项", "冲突 1 项", "不可用 1 项"]) expect(summary).toContain(text);
  expect(summary).not.toContain("SEC");
  for (const text of ["已采用", "已核对", "已切换备用", "口径有分歧", "请求失败", "未启用", "无匹配", "新闻&lt;script&gt;", "A&amp;B", "&lt;img"]) {
    expect(panel).toContain(text);
  }
  expect(panel).not.toContain("坏记录");
  expect(panel).not.toContain("<img");
});

test("PM surfaces the driver, competing explanations, source-linked dissent and a dated sequence of filings and moves", () => {
  const point = { text: "需核实盈利。", refs: [1] };
  const brief = {
    symbol: "XYZ",
    question: "发生了什么？",
    experts: true,
    automatic: true,
    summary: "",
    created: "2026-07-07T21:00:00Z",
    synthesis: {
      answer: point,
      reason: point,
      challenge: point,
      next: point,
      trace: {
        driver: { text: "待核对管理层新闻。", refs: [1, 2, 3] },
        hypotheses: [{ name: "事件风险", support: "异动", against: "未经核实", test: "核对披露", refs: [2, 3] }],
        weights: [{ ref: 3, use: "保留" as const, why: "只有新闻标题<script>" }],
      },
    },
    steps: [
      {
        state: "done" as const,
        title: "近期表现与市场对照",
        market: { start: "2026-06-08", end: "2026-07-07", close: "100", stock: "-10%", benchmark: "-2%", spread: "-8" },
        finding: "表现",
        why: "未复权",
        moves: [{ day: "2026-07-02", stock: -0.11, spy: 0.01 }],
      },
      {
        state: "source" as const,
        title: "公司公告",
        finding: "按披露日",
        why: "核实实际发生日期",
        disclosures: [
          { date: "2026-07-03", title: "监管文件", url: "https://www.sec.gov/Archives/xyz", detail: "通告" },
          { date: "2026-07-01", title: "公司公告<script>", url: "https://nvidianews.nvidia.com/news/xyz", detail: "公司变动" },
          ...[
            "javascript:alert(1)",
            "https://fakesec.gov/",
            "https://sec.gov.example/",
            "https://sec.gov@evil.example/",
            "http://nvidia.com/",
            "无地址",
          ].map((url) => ({ date: "2026-07-06", title: "未确认", url, detail: "<script>" })),
        ],
      },
      { state: "opinion" as const, title: "新闻分析师", finding: "意见", why: "意见" },
    ],
  };
  const html = renderBoard({ cases: [], research: [], briefs: [brief, brief] }, brief.created);
  expect(html.indexOf("待核对管理层新闻。")).toBeGreaterThan(0);
  expect(html.indexOf("待核对管理层新闻。")).toBeLessThan(html.indexOf("主要依据"));
  expect(html).toContain('href="#source-1-3"');
  expect(html).toContain("事件风险");
  expect(html).toContain("核对披露");
  expect(html).toContain("只有新闻标题&lt;script&gt;");
  expect(html).toContain("保留");
  expect(html).toContain("公司公告&lt;script&gt;");
  expect(html).toContain("https://www.sec.gov/Archives/xyz");
  expect(html).toContain("https://nvidianews.nvidia.com/news/xyz");
  expect(html).not.toMatch(/href="(?:javascript:|http:|https:\/\/(?:fakesec|sec\.gov[.@]))/);
  expect(html).toContain("-11.00%");
  expect(html).toContain("+1.00%");
  expect(html.indexOf("2026-07-01")).toBeLessThan(html.indexOf("2026-07-02"));
  expect(html.indexOf("2026-07-02")).toBeLessThan(html.indexOf("2026-07-03"));
  for (const id of [1, 2, 3]) expect(html.split('id="source-1-' + id + '"')).toHaveLength(2);
});

test("one local workspace links monitoring, research and assessment, with a redirect for old bookmarks", async () => {
  const root = mkdtempSync(join(tmpdir(), "atw-workspace-"));
  const now = Date.parse(example.snapshot.asOf);
  try {
    const ledger = new Ledger(join(root, ".atw-review", "ledger.sqlite"), () => now);
    try {
      const input = submission(example, root, now);
      const { runId } = ledger.submit(input);
      await ledger.resume(runId, async () => ({kind: "no_proposal", missing: "# XYZ 研究\n\n**研究判断**\n\n缺资料。<script>evil()</script>"}), s => s.snapshot);
      const file = writeBoard(root);
      const html = readFileSync(file, "utf8");
      expect(file).toBe(join(root, "reports/atw.html"));
      expect(html.match(/<!doctype html>/gi)).toHaveLength(1);
      for (const id of ["today", "research", "monitor", "committee", "review", "symbol-XYZ", "run-" + runId]) expect(html).toContain('id="' + id + '"');
      expect(html).toContain('href="#run-' + runId + '"');
      expect(html).toContain("24 小时表盘");
      expect(html).toContain("<strong>研究判断</strong>");
      expect(html).not.toContain("**研究判断**");
      expect(html).not.toContain("<script>evil()");
      expect(html).not.toContain("file://");
      const redirect = readFileSync(join(root, "reports/dashboard.html"), "utf8");
      expect(redirect).toContain("url=atw.html");
      expect(redirect).not.toContain("XYZ");
    } finally {
      ledger.db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
