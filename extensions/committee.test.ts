import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import committeeExtension, { applyEvent, defaultConcurrency, expertChains, withReports, cleanReport, convene, describeArgs, EXPERTS, formatReports, initialMembers, registerCommittee, parseWorkerEvents, runProcess, WORKER_FLAGS, workerLineEvent, type CommitteeEvent } from "./committee";
import { visibleWidth } from "@earendil-works/pi-tui";
import { boardSummary, briefTitle, renderBoard, renderCard, rosterText, workerColumns, type CommitteePhase } from "./committee-board";

// A fake `just`: prints the recipe and the prompt (last argument).
// Prompts containing SLOW sleep; FAIL exits 1; STDIN reads stdin (must not hang).
const dir = mkdtempSync(join(tmpdir(), "committee-test-"));
const fakeJust = join(dir, "fake-just");
writeFileSync(
  fakeJust,
  `#!/bin/sh
recipe="$1"; for a; do prompt="$a"; done
case "$prompt" in
  *SLOW*) sleep 5 ;;
  *NAP*) sleep 1 ;;
  *FAIL*) echo "boom" >&2; exit 1 ;;
  *STDIN*) cat >/dev/null ;;
esac
text="REPORT from $recipe: $prompt | ARGS: $* | MODEL: \${PI_MODEL:-default}"
case "$prompt" in *NOFINAL*) exit 0 ;; esac
echo "just: echo noise before JSON"
printf '{"type":"tool_execution_start","toolName":"fa_overview","args":{"symbol":"NVDA"}}\\n'
printf '{"type":"agent_end","messages":[{"role":"user","content":[{"type":"text","text":"brief"}]},{"role":"assistant","content":[{"type":"text","text":"\\\\u001b[1m%s\\\\u001b[0m"}]}]}\\n' "$text"
`,
);
chmodSync(fakeJust, 0o755);

let saved: Record<string, string | undefined>;
beforeAll(() => {
  saved = { j: process.env.COMMITTEE_JUST, t: process.env.COMMITTEE_TIMEOUT_S };
  process.env.COMMITTEE_JUST = fakeJust;
  process.env.COMMITTEE_TIMEOUT_S = "2";
});
afterAll(() => {
  if (saved.j === undefined) delete process.env.COMMITTEE_JUST;
  else process.env.COMMITTEE_JUST = saved.j;
  if (saved.t === undefined) delete process.env.COMMITTEE_TIMEOUT_S;
  else process.env.COMMITTEE_TIMEOUT_S = saved.t;
});

const opts = { cwd: dir, checkOllama: false };

describe("convene", () => {
  test("runs each task through its expert's recipe, in order", async () => {
    const reports = await convene(
      [
        { expert: "technical", request: "NVDA 4h" },
        { expert: "fundamental", request: "NVDA valuation" },
      ],
      opts,
    );
    expect(reports.map((r) => r.result.ok)).toEqual([true, true]);
    expect(reports[0].report).toContain(`from ${EXPERTS.technical.recipe}: NVDA 4h`);
    expect(reports[1].report).toContain(`from ${EXPERTS.fundamental.recipe}: NVDA valuation`);
    expect(reports[0].toolCalls).toEqual(["fa_overview(NVDA)"]);
  });

  test("workers are limited to their own tools and run in JSON mode", async () => {
    const [r] = await convene([{ expert: "technical", request: "flags" }], opts);
    expect(r.report).toContain("--no-extensions");
    for (const f of WORKER_FLAGS) expect(r.report).toContain(f);
  });

  test("a worker that exits 0 without a final answer counts as failed", async () => {
    const [r] = await convene([{ expert: "technical", request: "NOFINAL" }], opts);
    expect(r.result.ok).toBe(false);
  });

  test("each run is logged when logDir is given", async () => {
    const [r] = await convene([{ expert: "fundamental", request: "logged" }], { ...opts, logDir: join(dir, "logs") });
    expect(r.logFile && existsSync(r.logFile)).toBe(true);
    expect(readFileSync(r.logFile!, "utf8")).toContain('"committee_task"');
  });

  test("each worker gets only its own brief", async () => {
    const [a, b] = await convene(
      [
        { expert: "technical", request: "brief A" },
        { expert: "fundamental", request: "brief B" },
      ],
      opts,
    );
    expect(a.report).not.toContain("brief B");
    expect(b.report).not.toContain("brief A");
  });

  test("a worker that reads stdin does not hang", async () => {
    const [r] = await convene([{ expert: "technical", request: "STDIN" }], opts);
    expect(r.result.ok).toBe(true);
  });

  test("a slow worker times out and the next one still runs", async () => {
    const reports = await convene(
      [
        { expert: "technical", request: "SLOW" },
        { expert: "fundamental", request: "fast" },
      ],
      opts,
    );
    expect(reports[0].result.timedOut).toBe(true);
    expect(reports[1].result.ok).toBe(true);
  }, 10_000);

  test("unknown expert and empty brief are rejected before anything runs", async () => {
    await expect(convene([{ expert: "astrologer" as any, request: "x" }], opts)).rejects.toThrow(/未知专家/);
    await expect(convene([{ expert: "technical", request: "  " }], opts)).rejects.toThrow(/空的/);
    await expect(convene([], opts)).rejects.toThrow(/不能为空/);
  });

  test("abort stops the running worker", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const [r] = await convene([{ expert: "technical", request: "SLOW" }], { ...opts, signal: ac.signal });
    expect(r.result.aborted).toBe(true);
  }, 10_000);
});

describe("formatReports", () => {
  test("lists status per expert, strips ANSI, and shows stderr for failures", async () => {
    const reports = await convene(
      [
        { expert: "technical", request: "ok one" },
        { expert: "fundamental", request: "FAIL" },
      ],
      opts,
    );
    const text = formatReports(reports);
    expect(text).toContain("技术分析师：✅ 已交报告");
    expect(text).toContain("基本面分析师：❌ 失败（退出码 1）");
    expect(text).toContain("boom");
    expect(text).not.toContain("\x1b[");
  });

  test("cleanReport truncates very long reports", () => {
    expect(cleanReport("x".repeat(20_000))).toContain("已截断");
  });
});

describe("describeArgs", () => {
  test("summarises TA, FA and RM arguments", () => {
    expect(describeArgs({ symbol: "BTCUSDT", interval: "4h" })).toBe("BTCUSDT; 4h");
    expect(describeArgs({ symbols: ["NVDA", "AMD"] })).toBe("NVDA,AMD");
    expect(describeArgs({ symbol: "MSFT", side: "long", quantity: 42, stop: 435 })).toBe("long 42 MSFT");
    expect(describeArgs({ account: 1e5, positions: [{ symbol: "AAPL", quantity: 60 }], proposed: { symbol: "MSFT", side: "long", quantity: 42 } })).toBe("拟议 long 42 MSFT; 持仓 AAPL 60");
    expect(describeArgs({ proposed: { symbol: "MSFT", side: "long", quantity: 42 } })).toBe("拟议 long 42 MSFT; 持仓文件 portfolio.json");
  });
});

describe("parseWorkerEvents", () => {
  test("takes the last assistant message and ignores non-JSON lines", () => {
    const out = [
      "just noise",
      JSON.stringify({ type: "tool_execution_start", toolName: "ta_rsi", args: { symbol: "BTCUSDT", interval: "4h" } }),
      JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "draft" }] }, { role: "assistant", content: [{ type: "text", text: "final" }] }] }),
    ].join("\n");
    expect(parseWorkerEvents(out)).toEqual({ report: "final", toolCalls: ["ta_rsi(BTCUSDT; 4h)"], error: undefined });
  });
});

test("parseWorkerEvents reports a model error", () => {
  const out = JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "Connection error. (ECONNREFUSED)" }] });
  expect(parseWorkerEvents(out)).toEqual({ report: "", toolCalls: [], error: "Connection error. (ECONNREFUSED)" });
});

describe("runProcess", () => {
  test("reports a missing command as a failure, not a throw", async () => {
    const r = await runProcess("definitely-not-a-command-xyz", [], { cwd: dir, timeoutMs: 1000 });
    expect(r.ok).toBe(false);
  });
});

describe("registration", () => {
  test("both Pi entry points show one ATW team and restrict dispatch to research", async () => {
    for (const load of [committeeExtension, (await import("./atw-pi")).default]) {
      const tools = new Map<string, any>();
      const commands = new Map<string, any>();
      await load({
        registerTool: (t: any) => tools.set(t.name, t),
        registerCommand: (name: string, command: any) => commands.set(name, command),
        on() {},
      } as any);
      const ctx = { sessionManager: { getSessionId: () => "first" } };
      for (const name of ["atw:experts", "atw:experts-grid", "experts", "experts-grid"]) expect(commands.has(name)).toBeTrue();
      expect([...tools.keys()]).toEqual(["convene_committee", "atw_context", "atw_brief"]);
      expect(commands.has("atw-review")).toBeTrue();
      const dispatch = tools.get("convene_committee");
      const roles = dispatch.parameters.properties.tasks.items.properties.expert.enum;
      expect(roles.slice().sort()).toEqual(["fundamental", "macro", "news", "sentiment", "technical"]);
      for (const expert of ["risk", "redteam", "backtest"]) {
        await expect(dispatch.execute("test", { tasks: [{ expert, request: "test" }] }, undefined, undefined, ctx)).rejects.toThrow("无权");
      }
    }
  });

  test("a returning expert waiting for this call never replays their previous result", async () => {
    const { registerResearch } = await import("./atw-pi");
    let dispatch: any;
    registerResearch({
      registerTool(t: any) { if (t.name === "convene_committee") dispatch = t; },
      registerCommand() {},
      on() {},
    } as any, dir);
    const ctx = { cwd: dir, model: { provider: "fixture", id: "test" }, sessionManager: { getSessionId: () => "repeat" } };
    const news = { expert: "news", request: "NVDA" };
    await dispatch.execute("1", { tasks: [news] }, undefined, undefined, ctx);
    const progress: string[] = [];
    await dispatch.execute("2", { tasks: [{ expert: "technical", request: "NVDA" }, news] }, undefined,
      (result: any) => progress.push(result.details.experts[1].status), ctx);
    expect(progress[0]).toBe("idle");
    expect(progress.at(-1)).toBe("done");
  });

  test("every expert's recipe exists in the justfile and points at real files", () => {
    const root = join(import.meta.dir, "..");
    const justfile = readFileSync(join(root, "justfile"), "utf8");
    for (const ex of Object.values(EXPERTS)) {
      // the extension (-e) is optional: the red-team reviewer has no tools at all
      const m = justfile.match(new RegExp(`^${ex.recipe} \\*args:\\n\\s+@just pi-run "\\$@" (?:-e (\\S+) )?.*--append-system-prompt (\\S+)$`, "m"));
      expect(m).not.toBeNull();
      if (m![1]) expect(existsSync(join(root, m![1]))).toBe(true);
      expect(existsSync(join(root, m![2]))).toBe(true);
    }
  });

  test("the red-team recipe has no tools at all", () => {
    const justfile = readFileSync(join(import.meta.dir, "..", "justfile"), "utf8");
    const line = justfile.match(/^red-team \*args:\n(.*)$/m)![1];
    expect(line).toContain("--no-builtin-tools");
    expect(line).not.toContain(" -e ");
  });
});

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

const plain = { fg: (_c: any, t: string) => t, bold: (t: string) => t };

async function startGrid(root = mkdtempSync(join(dir, "grid-"))) {
  const events = new Map<string, any>();
  const commands = new Map<string, any>();
  const messages: { text: string; level: string }[] = [];
  const terminal = { rows: 24 };
  let widget!: { render(width: number): string[] };
  let dispatch: any;
  let phase: CommitteePhase = { stage: "research" };
  registerCommittee({
    registerTool(t: any) { dispatch = t; },
    registerCommand(name: string, command: any) { commands.set(name, command); },
    on(name: string, callback: any) { events.set(name, callback); },
  } as any, root, () => phase);
  const ctx = {
    hasUI: true,
    model: { provider: "fixture", id: "test" },
    sessionManager: { getSessionId: () => "grid" },
    ui: {
      setWidget(_name: string, factory: any) { widget = factory({ terminal }, plain); },
      setFooter() {},
      notify(text: string, level: string) { messages.push({ text, level }); },
    },
  };
  const event = (name: string) => events.get(name)({ toolName: "convene_committee" }, ctx);
  await event("session_start");
  const render = (width = 80, rows = 24) => {
    terminal.rows = rows;
    const lines = widget.render(width);
    for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
    if (rows === 24) expect(lines.length).toBeLessThanOrEqual(12);
    return lines.join("\n");
  };
  return {
    root, render, event, commands, welcome: messages[0].text,
    setPhase(next: CommitteePhase) { phase = next; },
    async run(args: string, name = "atw:experts-grid") {
      await commands.get(name).handler(args, ctx);
      return messages.at(-1)!;
    },
    async research() {
      const updates: string[] = [];
      await dispatch.execute("test", { tasks: [{ expert: "technical", request: "NVDA" }] },
        undefined, () => updates.push(render(115, 42)), ctx);
      return updates;
    },
  };
}

describe("Pi expert grid", () => {
  test("defaults to two columns with all roles and adapts to resizing", async () => {
    const grid = await startGrid();
    expect(grid.render()).toMatch(/技术分析师.*基本面分析师/);
    expect(grid.welcome).toContain("atw:trader-mode");
    expect(grid.welcome).toContain("/atw:dashboard");
    expect(grid.welcome).toContain("/atw:experts-grid");
    for (const [width, rows] of [[40, 24], [80, 24], [115, 42], [160, 48]]) {
      const text = grid.render(width, rows);
      expect(text.split("\n")[0]).toContain("/atw:dashboard");
      if (width >= 80) expect(text.split("\n")[0]).toContain("atw:trader-mode 已加载");
      for (const name of ["自主研究", "投资组合经理", "PM", "研究经理", "RM", "质检", "待规则", "待方案",
        ...Object.values(EXPERTS).map(e => e.name)]) expect(text).toContain(name);
      if (rows > 24) {
        expect(text).toContain("┌");
        expect(text).toContain("\x1b[48;2;");
      }
    }
    for (const cmd of ["atw:experts", "experts"]) {
      const { text } = await grid.run("", cmd);
      for (const word of ["主席", "研究团队", "决策审查", "ATW", "atw:trader-mode", "回测引擎", "方案",
        ...Object.values(EXPERTS).map(e => e.name)]) expect(text).toContain(word);
      expect(text).not.toContain("已给出投委会决议");
    }
    expect(readdirSync(grid.root)).toEqual([]);
  });

  test("keeps the dashboard shortcut visible when evidence blocks review", async () => {
    const grid = await startGrid();
    grid.setPhase({ stage: "blocked", symbol: "TSLA" });
    expect(grid.render(80)).toContain("TSLA 暂不能送审  /atw:dashboard 查看证据缺口与分歧");
    expect(grid.render(40)).toContain("/atw:dashboard");
    expect(grid.render(160).match(/\/atw:dashboard/g)).toHaveLength(1);
    expect(grid.render()).not.toContain("/atw:review");
  });

  test("keeps PM, research status and phase current after a meeting", async () => {
    const grid = await startGrid();
    try {
      await grid.event("agent_start");
      expect(grid.render()).toContain("思考中");
      await grid.event("tool_execution_start");
      expect(grid.render()).toContain("等专家报告");
      const frames = await grid.research();
      expect(frames[0]).toContain("分析中");
      expect(frames[0]).toContain("新闻分析师");
      expect(frames.join("")).toContain("fa_overview(NVDA)");
      await grid.event("tool_execution_end");
      await grid.event("agent_end");
      grid.setPhase({ stage: "ready", symbol: "NVDA", id: "test" });
      expect(grid.render()).toContain("/atw:review NVDA");
      expect(grid.render(115)).toContain("/atw:dashboard");
      expect(grid.render()).toContain("已答复");
      expect(grid.render()).toContain("已交报告");
    } finally {
      await grid.event("session_shutdown");
    }
  });

  test("formal assessment replaces stale cards, shows long waits, and stops the clock", async () => {
    const grid = await startGrid();
    try {
      await grid.research();
      const now = Date.now();
      const progress = {
        startedAt: now - 420000, portfolio: true, jobs: ["macro"],
        steps: [
          { key: "roster", start: now - 420000, end: now - 416000 },
          { key: "macro", start: now - 416000, end: now - 400000 },
          { key: "draft", start: now - 400000, end: now - 380000 },
          { key: "risk", start: now - 380000 },
        ],
      };
      grid.setPhase({ stage: "assessing", symbol: "NVDA", startedAt: progress.startedAt, progress });
      const text = grid.render(115, 42);
      expect(text).toContain("等待较久");
      expect(text).not.toContain("/atw:dashboard");
      expect(text).toMatch(/风险经理.*分析中/);
      expect(text).toContain("1/1");
      expect(text).not.toContain("fa_overview");
      expect((await grid.run("", "atw:experts")).text).toMatch(/风险经理.*分析中/);
      await grid.run("active");
      expect(grid.render()).toContain("风险经理");
      await grid.run("2");
      grid.setPhase({ stage: "failed", symbol: "NVDA", progress, endedAt: now });
      expect(grid.render()).toMatch(/风险经理.*失败/);
      expect(grid.render()).toContain("/atw:dashboard");
      expect(grid.render()).not.toContain("分析中");
      grid.setPhase({ stage: "finished", symbol: "NVDA", result: "research",
        progress: { startedAt: now, portfolio: false, jobs: [], steps: [] }, endedAt: now });
      expect(grid.render()).toContain("未形成决议");
      expect(grid.render(115)).toContain("/atw:dashboard");
      expect(grid.render()).not.toMatch(/待规则|待方案|已交报告/);
      expect((await grid.run("", "atw:experts")).text).toContain("未执行");
    } finally {
      await grid.event("session_shutdown");
    }
  });

  test("validates whole arguments, offers completions and remembers only explicit choices", async () => {
    const grid = await startGrid();
    const complete = grid.commands.get("atw:experts-grid").getArgumentCompletions;
    const args = ["1", "2", "3", "4", "active", "off"];
    expect(complete("").map((x: any) => x.value)).toEqual(args);
    expect(complete("a")).toMatchObject([{ value: "active" }]);
    for (const arg of args) expect(complete(arg)).toEqual([]);
    expect((await grid.run("")).text).toMatch(/2 列.*active.*off/s);
    for (const bad of ["0", "5", "3x", "2.5", "4 extra", "00", "OFF"]) expect((await grid.run(bad)).level).toBe("error");
    expect(readdirSync(grid.root)).toEqual([]);
    for (const value of args) {
      await grid.run(value, "experts-grid");
      expect(existsSync(join(grid.root, ".atw-ui.json"))).toBeTrue();
      const fresh = await startGrid(grid.root);
      expect((await fresh.run("")).text.split("\n")[0]).toContain(value.length === 1 ? value + " 列" : value);
      if (value.length === 1) {
        const first = fresh.render(160, 48).split("\n").find(l => l.includes("技术分析师"))!;
        expect(first.match(/分析师|策略师/g)).toHaveLength(Number(value));
        expect(fresh.render()).toContain("反方审查员");
      } else {
        expect(fresh.render()).toContain("自主研究");
        expect(fresh.render()).not.toContain("技术分析师");
        const [live] = await fresh.research();
        expect(live.includes("技术分析师")).toBe(value === "active");
        expect(live).not.toContain("新闻分析师");
        expect(fresh.render()).not.toContain("技术分析师");
      }
    }
    expect((await startGrid()).render()).toContain("技术分析师");
  });

  test("falls back without rewriting bad settings and warns on a failed save", async () => {
    for (const broken of ["{", "null", '{"expertsGrid":5}', '{"expertsGrid":"3x"}']) {
      const root = mkdtempSync(join(dir, "grid-"));
      const file = join(root, ".atw-ui.json");
      writeFileSync(file, broken);
      expect((await startGrid(root)).render()).toMatch(/技术分析师.*基本面分析师/);
      expect(readFileSync(file, "utf8")).toBe(broken);
    }
    const grid = await startGrid();
    mkdirSync(join(grid.root, ".atw-ui.json"));
    expect((await grid.run("off")).level).toBe("warning");
    expect(grid.render()).not.toContain("技术分析师");
    expect(readdirSync(grid.root)).toEqual([".atw-ui.json"]);
  });
});

describe("dashboard", () => {
  test("lists the chair first, then every expert in roster order", () => {
    const m = initialMembers();
    expect(m[0]).toMatchObject({ id: "chair", role: "主持", name: "投资组合经理" });
    expect(m.slice(1).map((x) => x.id)).toEqual(Object.keys(EXPERTS));
    expect(m.slice(1).every((x) => x.role === "专家")).toBe(true);
  });

  test("every rendered line fits the terminal exactly, Chinese text counted as two columns", () => {
    const m = initialMembers();
    m[1].task = "技术分析师任务书：NVDA 日线趋势、关键价位、进出场、止损止盈、作废条件，越长越好越长越好";
    for (const width of [30, 61, 80, 120, 200]) {
      for (const colors of [true, false]) {
        const lines = renderBoard(m, width, plain, { colors, now: 0 });
        expect(lines.length).toBeGreaterThan(0);
        for (const l of lines) expect(visibleWidth(l)).toBeLessThanOrEqual(width);
      }
    }
  });

  test("a card is exactly as wide as asked on every line", () => {
    const [chair] = initialMembers();
    for (const line of renderCard(chair, 0, 50, plain, 0, false)) expect(visibleWidth(line)).toBe(50);
  });

  test("keeps the PM and RM above aligned expert cells even with wide names", () => {
    const lines = renderBoard(initialMembers(), 80, plain, { colors: false });
    expect(lines[0]).toMatch(/PM 投资组合经理.*RM 研究经理/);
    for (const [i, name] of ["基本面分析师", "宏观策略师", "风险经理", "反方审查员"].entries()) {
      const [before, after] = lines[i + 1].split(name);
      expect(after).toBeDefined();
      expect(visibleWidth(before)).toBe(40);
    }
  });

  test("columns shrink to fit narrow terminals and honour /atw:experts-grid", () => {
    expect(workerColumns(3, 120)).toBe(3);
    expect(workerColumns(4, 160)).toBe(4);
    expect(workerColumns(4, 100)).toBe(2); // 2 + 2, not 3 + 1
    expect(workerColumns(5, 160)).toBe(5);
    expect(workerColumns(5, 150)).toBe(3); // 3 + 2
    expect(workerColumns(6, 200)).toBe(3);
    expect(workerColumns(3, 40)).toBe(1);
    expect(workerColumns(3, 120, 1)).toBe(1);
    expect(workerColumns(2, 120, 4)).toBe(2);
  });

  test("briefTitle strips the brief header", () => {
    expect(briefTitle("\n## 任务书：technical · NVDA\n- 品种")).toBe("NVDA");
    expect(briefTitle("## 任务书：risk · BTCUSDT 持仓审核")).toBe("BTCUSDT 持仓审核");
  });

  test("worker JSON lines become tool / writing events", () => {
    const task = { expert: "risk" as const, request: "x" };
    expect(workerLineEvent('{"type":"tool_execution_start","toolName":"rm_position_risk","args":{"symbol":"NVDA","side":"long","quantity":82}}', 0, task)).toMatchObject({ kind: "tool", call: "rm_position_risk(long 82 NVDA)" });
    expect(workerLineEvent('{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"a"}}', 0, task)).toMatchObject({ kind: "writing" });
    expect(workerLineEvent("just: noise", 0, task)).toBeUndefined();
  });

  test("events drive an expert card from running to done", () => {
    const m = initialMembers();
    const task = { expert: "technical" as const, request: "## 任务书：technical · BTCUSDT\n..." };
    applyEvent(m, { kind: "start", index: 0, task }, 1000);
    const t = m.find((x) => x.id === "technical")!;
    expect(t).toMatchObject({ status: "running", startedAt: 1000, task: "BTCUSDT", runs: 1 });
    const running = rosterText(m, { stage: "research" });
    expect(running).toContain("技术分析师  分析中 · 1 次");
    expect(running).toContain("新闻分析师  待命");
    expect(boardSummary(m, 38_000)).toBe("● 技术分析师 分析中 37秒");
    applyEvent(m, { kind: "tool", index: 0, task, call: "ta_macd(BTCUSDT; 1d)" });
    expect(t).toMatchObject({ toolCount: 1, activity: "ta_macd(BTCUSDT; 1d)" });
    const report = { task, report: "报告", toolCalls: [], result: { ok: true, stdout: "", stderr: "", code: 0, timedOut: false, aborted: false, ms: 54_000 } };
    applyEvent(m, { kind: "end", index: 0, task, report } as CommitteeEvent);
    expect(t).toMatchObject({ status: "done", startedAt: undefined, lastMs: 54_000 });
    expect(boardSummary(m)).toBe("✓ 1 位专家已交报告");
    expect(rosterText(m, { stage: "research" })).toContain("技术分析师  已交报告 · 1 次");
  });

  test("convene reports live events for every expert in order", async () => {
    const seen: string[] = [];
    await convene([{ expert: "technical", request: "A" }, { expert: "risk", request: "B" }], { ...opts, onEvent: (e) => seen.push(`${e.kind}:${e.task.expert}`) });
    expect(seen).toEqual(["start:technical", "tool:technical", "end:technical", "start:risk", "tool:risk", "end:risk"]);
  });
});

// ---------------------------------------------------------------------------
// Model and concurrency
// ---------------------------------------------------------------------------

describe("model and concurrency", () => {
  test("Ollama runs one expert at a time, cloud models four; COMMITTEE_CONCURRENCY overrides", () => {
    expect(defaultConcurrency("ollama/qwen4", "")).toBe(1);
    expect(defaultConcurrency(undefined, "")).toBe(1);
    expect(defaultConcurrency("openai-codex/gpt-6.2-astra", "")).toBe(4);
    expect(defaultConcurrency("deepseek/deepseek-flash", "")).toBe(4);
    expect(defaultConcurrency("deepseek/deepseek-flash", "2")).toBe(2);
    expect(defaultConcurrency("ollama/qwen4", "3")).toBe(3);
    expect(defaultConcurrency("deepseek/deepseek-flash", "abc")).toBe(4);
  });

  test("tasks for the same expert are chained, in order", () => {
    const t = (expert: any) => ({ expert, request: "x" });
    expect(expertChains([t("technical"), t("fundamental"), t("technical"), t("risk")])).toEqual([[0, 2], [1], [3]]);
  });

  test("workers get the PM's model", async () => {
    const [r] = await convene([{ expert: "risk", request: "m" }], { ...opts, model: "deepseek/deepseek-flash" });
    expect(r.report).toContain("MODEL: deepseek/deepseek-flash");
  });

  test("anthropic models are refused, also behind a router", async () => {
    await expect(convene([{ expert: "risk", request: "m" }], { ...opts, model: "openrouter/anthropic/claude-x" })).rejects.toThrow("anthropic");
  });

  test("different experts overlap in parallel; reports stay in task order", async () => {
    const t0 = Date.now();
    const reports = await convene(
      [
        { expert: "technical", request: "A NAP" },
        { expert: "fundamental", request: "B NAP" },
        { expert: "risk", request: "C NAP" },
      ],
      { ...opts, concurrency: 4 },
    );
    expect(Date.now() - t0).toBeLessThan(2500); // three 1-second naps, run together
    expect(reports.map((r) => r.task.request)).toEqual(["A NAP", "B NAP", "C NAP"]);
  });

  test("the same expert's tasks never overlap, even in parallel mode", async () => {
    const t0 = Date.now();
    const reports = await convene(
      [
        { expert: "technical", request: "A NAP" },
        { expert: "technical", request: "B NAP" },
      ],
      { ...opts, concurrency: 4 },
    );
    expect(Date.now() - t0).toBeGreaterThanOrEqual(2000);
    expect(reports.every((r) => r.result.ok)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Red team: reports attached by the program
// ---------------------------------------------------------------------------

describe("red-team brief", () => {
  const rep = (expert: any, report: string, ok = true) =>
    ({ task: { expert, request: `## 任务书：${expert} · NVDA\n…` }, result: { ok, code: ok ? 0 : 1, stdout: "", stderr: "", ms: 1, timedOut: false, aborted: false }, report, toolCalls: [] }) as any;

  test("appends the original reports, not failed ones or earlier red-team reviews", () => {
    const text = withReports("## 任务书：redteam · NVDA\n- 拟议方案：买 80 股", [
      rep("technical", "收于 132.82，低于 141.18 阻力"),
      rep("news", "事件风险：高"),
      rep("fundamental", "", false),
      rep("redteam", "上一次的反方意见"),
    ]);
    expect(text.startsWith("## 任务书：redteam · NVDA\n- 拟议方案：买 80 股")).toBe(true);
    expect(text).toContain("未经 PM 转述");
    expect(text).toContain("### 技术分析师");
    expect(text).toContain("收于 132.82，低于 141.18 阻力");
    expect(text).toContain("### 新闻分析师");
    expect(text).not.toContain("基本面分析师");
    expect(text).not.toContain("上一次的反方意见");
  });

  test("without reports it says so", () => {
    expect(withReports("方案", [])).toContain("本轮还没有专家报告");
  });

  test("too long: the oldest reports are dropped first", () => {
    const text = withReports("方案", [rep("technical", "A".repeat(500)), rep("news", "B".repeat(500))], 700);
    expect(text).toContain("较早的 1 份报告因篇幅省略");
    expect(text).not.toContain("AAAA");
    expect(text).toContain("BBBB");
  });
});

const validatorEnd = JSON.stringify({ type: "agent_end", messages: [
  { role: "assistant", content: [{ type: "text", text: "validator summary" }] },
] });

test("committee accepts only one successful backtest matching the frozen rule", () => {
  const plan = { symbol: "XYZ", strategy: "breakout", lookback: 20 };
  const brief = "BT_PLAN " + JSON.stringify(plan);
  const event = { type: "tool_execution_end", toolName: "bt_backtest", isError: false,
    result: { details: { plan }, content: [{ type: "text", text: "actual metrics" }] } };
  const stream = JSON.stringify(event);
  const answer = (request: string, events: string) => parseWorkerEvents(events + "\n" + validatorEnd, request).report;
  expect(answer(brief, stream)).toContain("actual metrics");
  for (const [request, events] of [
    ["unstructured", stream], [brief, ""], [brief, stream.replace("20", "21")],
    [brief, stream.replace("false", "true")], [brief, stream + "\n" + stream],
  ]) expect(answer(request, events)).toContain("无法验证");
});

test("a real tool receipt binds all effective defaults and the actual sample size", async () => {
  const { default: register } = await import("./bt");
  let tool: any;
  register({ registerTool(t: any) { tool = t; } } as any);
  const fetch = globalThis.fetch;
  const rows = Array.from({ length: 100 }, (_, i) => [i * 14400000, 100, 101, 99, 100, 20, (i + 1) * 14400000 - 1]);
  globalThis.fetch = Object.assign(async () => Response.json(rows), { preconnect: fetch.preconnect });
  try {
    const input = { symbol: "TESTUSDT", interval: "4h", strategy: "breakout", bars: 100, max_hold: 0 };
    const plan = { ...input, side: "long", stop_atr: 1, target_r: 2, lookback: 20, cost_pct: 0.1 };
    const result = await tool.execute("a", input, undefined, undefined, opts);
    expect(result.details.plan).toEqual(plan);
    const event = { type: "tool_execution_end", toolName: "bt_backtest", isError: false, result };
    const read = (p: object) => parseWorkerEvents(JSON.stringify(event) + "\n" + validatorEnd, "BT_PLAN " + JSON.stringify(p)).report;
    expect(read(plan)).toContain("机械判定");
    expect(read(input)).toContain("无法验证");
    expect(read({ ...plan, max_hold: 2 })).toContain("无法验证");
    await expect(tool.execute("b", { ...input, bars: 120 }, undefined, undefined, opts)).rejects.toThrow("120");
    await expect(tool.execute("c", { ...input, lookback: 3.5 }, undefined, undefined, opts)).rejects.toThrow("lookback");
  } finally {
    globalThis.fetch = fetch;
  }
});

test("a missing validator response is a failed process", async () => {
  const [r] = await convene([{ expert: "backtest", request: "NOFINAL" }], opts);
  expect(r.result.ok).toBe(false);
});
