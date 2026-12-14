import { expect, test } from "bun:test";
import { copyFileSync, symlinkSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EXPERTS, WORKER_FLAGS } from "../committee";
import { ask, preview } from "./ask";
import { catalog, parseRoutes, parseSkill, plan, skill } from "./skills";
import { inspect, summarize } from "./research";
import { Ledger } from "./ledger";
import { readBoard } from "./queries";
import { renderBoard } from "../../scripts/atw-dashboard";
import { submission } from "./inputs";
import example from "../../trading/examples/assessment.json";

const project = join(import.meta.dir, "../..");

test("each committee recipe runs its own registered method, with research policy isolated from trading", () => {
  const entries = catalog();

  expect(new Set(entries.map((e) => e.name)).size).toBe(11);
  for (const { name, digest } of entries) {
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    const root = join(project, "skills", name);
    const source = readFileSync(join(root, "SKILL.md"), "utf8");
    for (const [, path] of source.matchAll(/\]\(([^():\s]+)\)/g)) expect(existsSync(join(root, path.split("#")[0])), path).toBe(true);
  }
  const dir = mkdtempSync(join(tmpdir(), "skills-"));
  try {
    copyFileSync(join(project, "justfile"), join(dir, "justfile"));
    for (const folder of [".tsf", "skills", "extensions"]) symlinkSync(join(project, folder), join(dir, folder));
    writeFileSync(join(dir, "pi"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
    for (const name of ["portfolio-manager", ...Object.values(EXPERTS).map((e) => e.recipe)]) {
      const flags = name === "portfolio-manager" ? [] : WORKER_FLAGS;
      const proc = spawnSync("just", ["--no-dotenv", name, ...flags, "-p", "研究 XYZ"], {
        cwd: dir,
        env: { PATH: dir + ":" + process.env.PATH, HOME: dir, PI_MODEL: "fixture/local" },
        encoding: "utf8",
        timeout: 4000,
      });
      expect(proc.status, proc.stderr).toBe(0);
      const args = proc.stdout.trim().split("\n");
      if (name === "portfolio-manager") {
        expect(args[args.indexOf("--append-system-prompt") + 1]).toBe("skills/trader-mode/SKILL.md");
        expect(args).toContain("extensions/atw-pi.ts");
        expect(args).not.toContain("extensions/report.ts");
        expect(args).not.toContain("--no-skills");
        continue;
      }
      expect(args[args.indexOf("--append-system-prompt") + 1]).toBe("skills/" + name + "/SKILL.md");
      expect(args).toContain("--no-skills");
      if (name !== "portfolio-manager") expect(args).toContain("--no-builtin-tools");
      if (name === "red-team") expect(args).not.toContain("-e");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  expect(skill("portfolio-manager").body).not.toContain("convene_committee");
  expect(() => skill("../trader-mode")).toThrow();
  for (const bad of ["", "---\nname: wrong\ndescription: test\n---\nbody", "---\nname: test\ndescription: test\n---\n "])
    expect(() => parseSkill("test", bad)).toThrow();
});

test("the manual trader-mode launcher reaches the same restricted ATW session as just atw pi", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-entry-"));
  try {
    copyFileSync(join(project, "justfile"), join(dir, "justfile"));
    for (const folder of ["skills", "extensions", "scripts"]) symlinkSync(join(project, folder), join(dir, folder));
    writeFileSync(join(dir, "pi"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
    const run = (...args: string[]) => {
      const proc = spawnSync("just", ["--no-dotenv", ...args], {
        cwd: dir,
        env: { PATH: dir + ":" + process.env.PATH, HOME: dir, PI_MODEL: "fixture/local" },
        encoding: "utf8",
        timeout: 4000,
      });
      expect(proc.status, proc.stderr).toBe(0);
      return proc.stdout.trim().split("\n");
    };
    const standard = run("atw", "pi");
    expect(standard).toContain("extensions/atw-pi.ts");
    expect(standard).toContain("--no-mcp");
    expect(standard[standard.indexOf("--tools") + 1]).toBe("convene_committee,atw_context,atw_brief");
    expect(run("pi-pm")).toEqual(standard);
    expect(run("pi-run", "--skill", "skills/trader-mode", "-e", "extensions/committee.ts")).toEqual(standard);
    const literal = run("pi-run", "-e", "extensions/committee.ts", "-p", "--", "- NVDA");
    expect(literal.slice(literal.indexOf("--"))).toEqual(["--", "- NVDA"]);
    expect(literal.slice(0, literal.indexOf("--"))).toContain("extensions/atw-pi.ts");
    const query = "研究 NVDA 最近两周";
    expect(run("pi-run", "openai", "--extension", "./extensions/committee.ts", "--skill", "./skills/trader-mode", "-p", query))
      .toEqual(run("pi-pm", "openai", "-p", query));
    expect(run("pi-run", "-e", "extensions/committee.ts", "--tools", "convene_committee")).toEqual(standard);
    expect(run("pi-run", "-p", "extensions/committee.ts")).not.toContain("extensions/atw-pi.ts");
    expect(run("pi-run", "--", "-e", "extensions/committee.ts")).not.toContain("extensions/atw-pi.ts");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only declared roles and triggers can change the plan", () => {
  const rules = skill("trader-mode").routes!;
  const ctx = { question: "复盘 XYZ 决议", topics: ["review" as const], symbol: "XYZ", automatic: true, steps: [] };
  expect(plan(ctx).map((j) => j.expert)).toEqual(["fundamental"]);
  const variant = structuredClone(rules);
  variant.rules.find((r) => r.expert === "news")!.when.push("review");
  expect(plan(ctx, parseRoutes(variant)).map((j) => j.expert)).toEqual(["fundamental", "news"]);
  for (const change of [
    { expert: "risk" },
    { expert: "redteam" },
    { expert: "news" },
    { when: ["shell"] },
    { purpose: " " },
    { tool: "bash" },
  ]) {
    expect(() => parseRoutes({ ...rules, rules: [{ ...rules.rules[0], ...change }, ...rules.rules.slice(1)] })).toThrow();
  }
  expect(() => parseRoutes({ ...rules, version: 99 })).toThrow();
});

test("offline planning separates price attribution, decision review and orders without creating storage", () => {
  const root = mkdtempSync(join(tmpdir(), "plan-"));
  try {
    const jobs = (q: string) => preview(root, q).jobs.map((j) => j.expert);
    for (const q of ["股价下跌归因", "股价归因", "价格归因", "下跌归因", "price attribution"])
      expect(jobs("XYZ " + q)).toEqual(["news", "technical"]);
    for (const q of ["技术分析", "支撑和阻力"]) expect(jobs("XYZ " + q)).toEqual(["technical"]);
    expect(jobs("XYZ 的行业风险")).toEqual(["macro"]);
    expect(jobs("复盘 XYZ 决议归因")).toEqual(["fundamental"]);
    expect(jobs("XYZ 的空头和大盘")).toEqual(["sentiment", "macro"]);
    expect(jobs("XYZ 财报与估值")).toEqual(["fundamental", "news", "technical"]);
    expect(() => jobs("立即买入 XYZ")).toThrow();
    expect(() => jobs("研究 XYZ 和 AAPL")).toThrow();
    expect(existsSync(join(root, ".atw-review"))).toBeFalse();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function result(data: unknown) {
  return {
    ok: true,
    code: 0,
    stderr: "",
    ms: 1,
    aborted: false,
    timedOut: false,
    stdout: JSON.stringify({
      type: "agent_end",
      messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: JSON.stringify(data) }] }],
    }),
  };
}

test("same-case reviewed attribution reaches inspection and PM only, and is withdrawn when its score changes", async () => {
  const root = mkdtempSync(join(tmpdir(), "feedback-skill-"));
  let now = Date.parse(example.snapshot.asOf);
  const file = join(root, ".atw-review/ledger.sqlite");
  const ledger = new Ledger(file, () => now);
  try {
    writeFileSync(join(root, "portfolio.json"), "[]");
    const input = submission(example, root, now);
    const ids = ledger.submit(input);
    const { decisionId } = await ledger.resume(
      ids.runId,
      async () => ({
        kind: "decision",
        action: "approve",
        quantity: 1,
        reason: "PRIVATE",
        draft: { side: "long", entry: 100, quantity: 1 },
        risk: { maxApprovedQuantity: 1 },
      }),
      (s) => s.snapshot,
    );
    now = Date.parse("2026-07-13T22:00:00Z");
    const market = {
      revision: "PRIVATE-v1",
      sessions: ["2026-07-06", "2026-07-07", "2026-07-08", "2026-07-09", "2026-07-10", "2026-07-13"],
      closes: { XYZ: { "2026-07-13": 98 }, SPY: { "2026-07-13": 210 } },
    };
    ledger.score(market);
    ledger.reflect({
      decisionId,
      revision: market.revision,
      horizon: 5,
      evidence: "PRIVATE",
      counterEvidence: "PRIVATE",
      nextCheck: "PRIVATE",
    });
    const prompts: string[] = [];
    const pt = { refs: [2], text: "本季情况未知" };
    const question = "复盘 XYZ 决议";
    const run = (skipRecheck = false) =>
      ask(
        root,
        { question, caseId: ids.caseId, automatic: true, experts: true },
        now,
        async (tasks) => {
          prompts.push(tasks[0].request);
          return tasks.map((task) => ({ task, result: result({}), report: "专家意见", toolCalls: [] }));
        },
        {
          refreshPrices: async () => {},
          gatherFundamentals: async () => ({ source: "fixture", valuation: "估值场景" }),
          inspect: (r, q, s, _, checks) =>
            inspect(
              r,
              q,
              s,
              async (_, args) => {
                prompts.push(args.at(-1)!);
                return result({ issues: [] });
              },
              checks,
            ),
          summarize: (r, q, s, _, limits, checks) =>
            summarize(
              r,
              q,
              s,
              async (_, args) => {
                prompts.push(args.at(-1)!);
                return result({
                  answer: pt,
                  reason: pt,
                  challenge: pt,
                  next: pt,
                  trace: {
                    driver: pt,
                    rechecks: skipRecheck ? [] : checks?.map(() => ({ text: "缺逐日超额，不能确认公告影响", refs: [1] })),
                    hypotheses: ["经营", "预期"].map((name) => ({ name, support: "未知", against: "未知", test: "核对", refs: [2] })),
                    weights: [{ ref: 3, use: "保留", why: "资料不全" }],
                  },
                });
              },
              limits,
              checks,
            ),
        },
      );
    const brief = await run();
    expect(brief.synthesis?.trace).toBeDefined();
    expect(brief.steps[1].finding).toContain("PRIVATE");
    const check = brief.manager?.feedback?.[0].check;
    expect(check).toContain("方向超额为负");
    expect(check).toContain("2026-07-06 至 2026-07-13");
    expect(prompts).toHaveLength(3);
    expect(prompts[0]).not.toContain(check!);
    expect(prompts[1]).toContain(skill("research-manager").body);
    expect(prompts[2]).toContain(skill("portfolio-manager").body);
    for (const prompt of prompts.slice(1)) {
      expect(prompt).toContain(check!);
      expect(prompt).not.toContain("PRIVATE");
      expect(prompt).not.toContain(decisionId!);
    }
    const page = renderBoard(readBoard(file), new Date(now).toISOString());
    expect(page).toContain(check!);
    expect(page).toContain("缺逐日超额，不能确认公告影响");
    expect(page).toContain(skill("trader-mode").digest.slice(0, 10));
    const skipped = await run(true);
    expect(skipped.synthesis).toBeUndefined();
    expect(skipped.manager?.checks.join("")).toContain("复盘问题未逐项回应");
    ledger.score({ ...market, revision: "correction" });
    const rerun = await run();
    expect(rerun.manager?.feedback).toBeUndefined();
    expect(prompts.slice(-3).join("")).not.toContain(check!);
  } finally {
    ledger.db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex namespaces only the project's skill directories under atw", () => {
  const market = JSON.parse(readFileSync(join(project, ".agents/plugins/marketplace.json"), "utf8"));
  expect(market.plugins[0].name).toBe("atw");
  expect(market.plugins[0].source).toEqual({ source: "local", path: "./skills" });
  const manifest = JSON.parse(readFileSync(join(project, "skills/.codex-plugin/plugin.json"), "utf8"));
  expect(manifest.name).toBe("atw");
  const names = [...catalog().map((s) => s.name), "finance-report-pdf"];
  expect(manifest.skills.sort()).toEqual(names.map((name) => "./" + name).sort());
});

test("Pi exposes only research skills under /atw: and keeps empty requests local", async () => {
  const { registerResearch } = await import("../atw-pi");
  const messages: string[] = [];
  const commands = new Map<string, any>();
  registerResearch({
    registerCommand(name: string, cmd: any) { commands.set(name, cmd); },
    registerTool() {},
    on() {},
    sendUserMessage(text: string) { messages.push(text); },
  } as any, project);
  const tips: string[] = [];
  const ctx = { ui: { notify(text: string) { tips.push(text); } } };
  for (const { name } of catalog()) {
    const key = "atw:" + name;
    if (["strategy-validation", "risk-management", "red-team"].includes(name)) {
      expect(commands.has(key)).toBeFalse();
      continue;
    }
    expect(commands.has(key), key).toBeTrue();
    const { handler } = commands.get(key);
    await handler("  ", ctx);
    expect(tips.at(-1)).toContain("/" + key);
    const count = messages.length;
    await handler("研究 XYZ 异动", ctx);
    expect(messages).toHaveLength(count + 1);
    expect(messages.at(-1)).toContain(key);
    expect(messages.at(-1)).toContain("研究 XYZ 异动");
  }
  expect(messages).toHaveLength(8);
});
