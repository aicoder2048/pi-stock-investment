import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAtwDraft, parseAtwReviewArgs } from "./atw-review";

const draft = {
  symbol: "TEST", side: "long" as const, currency: "USD", entry: 100, stop: 95,
  quantity: 10, riskBudget: 50, holdingDays: 5, rationale: "固定输入下的研究依据和假设",
};
const review = fileURLToPath(new URL("../scripts/review.ts", import.meta.url));
const justfile = fileURLToPath(new URL("../justfile", import.meta.url));
const start = ["--atw", "TEST", "-q", "固定方案", "--context", "固定背景"];
const allCalls = ["technical-analysis", "fundamental-analysis", "news-analysis", "pi-run"];
const UUID = "00000000-0000-0000-0000-000000000000";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "atw-review-test-"));
  const worker = join(root, "worker");
  const log = join(root, "calls.jsonl");
  const ready = join(root, "worker-ready");
  const release = join(root, "release-worker");
  const agentDir = join(root, "pi-agent");
  mkdirSync(agentDir);
  mkdirSync(join(root, "scripts"));
  symlinkSync(review, join(root, "scripts", "review.ts"));
  writeFileSync(worker, `#!/usr/bin/env bun
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const [recipe, ...flags] = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ recipe, flags, model: process.env.PI_MODEL }) + "\\n");
if (process.env.HOLD_WORKER === recipe) {
  writeFileSync(${JSON.stringify(ready)}, "ready");
  for (let tries = 0; tries < 500 && !existsSync(${JSON.stringify(release)}); tries++) await Bun.sleep(10);
}
if (process.env.FAIL_WORKER === recipe) process.exit(1);
const draft = ${JSON.stringify(draft)};
if (process.env.BAD_DRAFT === "1") draft.symbol = "WRONG";
const text = recipe === "pi-run" ? JSON.stringify(draft) : recipe + " fixture report";
console.log(JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text }] }] }));
`, { mode: 0o700 });
  const env = {
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`, COMMITTEE_JUST: worker,
    COMMITTEE_VOICE: "off", COMMITTEE_NOTIFY: "off", COMMITTEE_TIMEOUT_S: "10", REVIEW_TIMEOUT_S: "10",
    PI_CODING_AGENT_DIR: agentDir,
  };
  return {
    root, env, ready, release,
    setPiSettings(settings: Record<string, unknown>) {
      writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings));
    },
    savedModel(id: string): string | undefined {
      const db = new Database(join(root, ".atw-review", id, "state.sqlite"), { readonly: true });
      try {
        const row = db.query<{ payload: string }, []>("SELECT payload FROM artifacts WHERE stage = 'input'").get();
        return row ? (JSON.parse(row.payload) as { model?: string }).model : undefined;
      } finally { db.close(); }
    },
    run(args: string[], overrides: Record<string, string> = {}) {
      const r = spawnSync("just", ["--no-dotenv", "--justfile", justfile, "--working-directory", root, "review", ...args], {
        cwd: root, env: { ...env, ...overrides }, encoding: "utf8", timeout: 5_000,
      });
      if (r.error) throw r.error;
      return { code: r.status, out: r.stdout, err: r.stderr };
    },
    calls(): { recipe: string; flags: string[]; model: string }[] {
      if (!existsSync(log)) return [];
      return readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    },
    stages(id: string): string[] {
      const db = new Database(join(root, ".atw-review", id, "state.sqlite"), { readonly: true });
      try { return db.query<{ stage: string }, []>("SELECT stage FROM artifacts ORDER BY stage").all().map(({ stage }) => stage); }
      finally { db.close(); }
    },
    close() { rmSync(root, { recursive: true, force: true }); },
  };
}

function runId(output: string): string {
  const id = output.match(/^ATW 运行：([a-f0-9-]+)$/m)?.[1];
  if (!id) throw new Error(`ATW 没有显示运行标识：${output}`);
  expect(output).toContain(`just review --atw --resume ${id}`);
  return id;
}

const resume = (id: string) => ["--atw", "--resume", id];

const callsOf = (f: ReturnType<typeof fixture>) => f.calls().map(({ recipe }) => recipe);

test("ATW accepts one stock and one question, or exact resume syntax", () => {
  expect(parseAtwReviewArgs(["brk-b", "--question", "方案"], { REVIEW_MODEL: "openai" })).toEqual({
    input: { symbol: "BRK-B", question: "方案", context: undefined, model: undefined, alias: "openai" },
  });
  expect(parseAtwReviewArgs(["0700.hk", "-q", "方案"], { PI_MODEL: "fixture/model" })).toMatchObject({ input: { symbol: "0700.HK", model: "fixture/model" } });
  expect(parseAtwReviewArgs(["--resume", UUID], { REVIEW_MODEL: "ignored" })).toEqual({ resume: UUID });
  for (const invalid of [[], ["TEST"], ["TEST", "-q", " "], ["TEST,AAPL", "-q", "方案"], ["TEST", "-q", "方案", "--intraday"],
    ["TEST", "-q", "方案", "-q", "另一个方案"], ["../TEST", "-q", "方案"], ["--resume", "../file"], ["--resume", UUID, "TEST"]]) {
    expect(() => parseAtwReviewArgs(invalid, {})).toThrow();
  }
});

test("ATW rejects mismatched, incomplete and out-of-budget drafts", () => {
  expect(parseAtwDraft(`\`\`\`json\n${JSON.stringify(draft)}\n\`\`\``, "TEST")).toEqual(draft);
  for (const invalid of [{ ...draft, symbol: "WRONG" }, { ...draft, stop: 105 }, { ...draft, quantity: 11 }, { ...draft, holdingDays: 0 }, { ...draft, rationale: " " }]) {
    expect(() => parseAtwDraft(JSON.stringify(invalid), "TEST")).toThrow();
  }
  expect(() => parseAtwDraft('{"missing":"缺少进场依据"}', "TEST")).toThrow("缺少进场依据");
});

test("just review --atw persists independent reports, then drafts without tools, and reuses the draft", () => {
  const f = fixture();
  try {
    const first = f.run(start, { REVIEW_MODEL: "openai" });
    expect(first.code).toBe(0);
    expect(first.out).toContain("方案草案（尚未审查，未生成决议）");
    const id = runId(first.out);
    expect(f.stages(id)).toEqual(["draft", "fundamental", "input", "news", "technical"]);
    expect(callsOf(f)).toEqual(allCalls);
    const calls = f.calls();
    const chosen = f.savedModel(id) ?? "";
    expect(chosen).toMatch(/^openai-codex\/.+$/);
    for (const [index, call] of calls.entries()) {
      expect(call.model).toBe(chosen);
      expect(call.flags[0]).toBe("--no-session");
      expect(call.flags).toContain("--no-builtin-tools");
      expect(call.flags).toContain("--no-skills");
      expect(call.flags).toContain("--no-mcp");
      expect(call.flags.at(-1)).toContain("固定背景");
      for (const report of allCalls.slice(0, 3)) {
        if (index < 3) expect(call.flags.at(-1)).not.toContain(`${report} fixture report`);
        else expect(call.flags.at(-1)).toContain(`${report} fixture report`);
      }
    }
    const replay = f.run(resume(id));
    expect(replay.code).toBe(0);
    expect(replay.out).toContain("复用已保存方案草案");
    expect(callsOf(f)).toEqual(allCalls);
  } finally { f.close(); }
});

test("just review --atw resumes only missing work with its saved model after worker and draft failures", () => {
  const f = fixture();
  try {
    const first = f.run(start, { PI_MODEL: "fixture/original", FAIL_WORKER: "fundamental-analysis" });
    expect(first.code).not.toBe(0);
    expect(first.err).toContain("基本面分析师未交付有效报告");
    const id = runId(first.out);
    expect(f.stages(id)).toEqual(["input", "technical"]);
    const bad = f.run(resume(id), { PI_MODEL: "fixture/changed", REVIEW_MODEL: "ignored", BAD_DRAFT: "1" });
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain("同标的");
    expect(f.stages(id)).toEqual(["fundamental", "input", "news", "technical"]);
    const finished = f.run(resume(id), { PI_MODEL: "fixture/changed" });
    expect(finished.code).toBe(0);
    expect(finished.out).toContain("未生成决议");
    expect(callsOf(f)).toEqual(["technical-analysis", "fundamental-analysis", "fundamental-analysis", "news-analysis", "pi-run", "pi-run"]);
    expect([...new Set(f.calls().map(({ model }) => model))]).toEqual(["fixture/original"]);
  } finally { f.close(); }
});

test("just review --atw pins the actual Pi default before any work and ignores default changes on resume", () => {
  const f = fixture();
  try {
    f.setPiSettings({ defaultProvider: "fixture", defaultModel: "initial", enabledModels: ["other/model", "fixture/initial"] });
    const first = f.run(start, { FAIL_WORKER: "fundamental-analysis" });
    expect(first.code).not.toBe(0);
    expect(first.err).toContain("基本面分析师未交付有效报告");
    const id = runId(first.out);
    expect(f.savedModel(id)).toBe("fixture/initial");
    expect(f.stages(id)).toEqual(["input", "technical"]);
    f.setPiSettings({ defaultProvider: "changed", defaultModel: "replacement" });
    const resumed = f.run(resume(id));
    expect(resumed.code).toBe(0);
    expect(resumed.out).toContain("复用研究：技术分析师");
    expect(resumed.out).toContain("已保存方案草案");
    expect(callsOf(f)).toEqual(["technical-analysis", "fundamental-analysis", "fundamental-analysis", "news-analysis", "pi-run"]);
    expect([...new Set(f.calls().map(({ model }) => model))]).toEqual(["fixture/initial"]);
  } finally { f.close(); }
});

test("unresolved or disallowed models fail before creating a run or calling an expert", () => {
  const f = fixture();
  try {
    expect(f.run(start).err).toContain("请显式设置 PI_MODEL=provider/model");
    f.setPiSettings({ defaultModel: "incomplete" });
    expect(f.run(start).err).toContain("请显式设置 PI_MODEL=provider/model");
    f.setPiSettings({ defaultProvider: "fixture", defaultModel: "one", enabledModels: ["other/*"] });
    expect(f.run(start).err).toContain("请显式设置 PI_MODEL=provider/model");
    f.setPiSettings({ defaultProvider: "anthropic", defaultModel: "disallowed" });
    expect(f.run(start).err).toContain("不使用 anthropic/* 模型");
    expect(f.run(start, { PI_MODEL: "unqualified" }).err).toContain("请显式设置 PI_MODEL=provider/model");
    expect(f.calls()).toEqual([]);
    expect(existsSync(join(f.root, ".atw-review"))).toBe(false);
  } finally { f.close(); }
});

test("invalid ATW invocation or unknown run never calls an expert", () => {
  const f = fixture();
  try {
    expect(f.run(["--atw", "TEST", "OTHER", "-q", "方案"]).code).not.toBe(0);
    expect(f.run([...resume(UUID), "--context", "新背景"]).code).not.toBe(0);
    expect(f.run(resume(UUID)).err).toContain("找不到该 ATW 运行");
    expect(f.calls()).toEqual([]);
    expect(existsSync(join(f.root, ".atw-review"))).toBe(false);
  } finally { f.close(); }
});

test("a competing process cannot advance an active run, and a killed process releases the lock", async () => {
  const f = fixture();
  f.setPiSettings({ defaultProvider: "fixture", defaultModel: "concurrency" });
  const child = Bun.spawn([process.execPath, "--no-env-file", review, ...start], {
    cwd: f.root, env: { ...f.env, HOLD_WORKER: "fundamental-analysis" }, stdout: "pipe", stderr: "pipe",
  });
  const out = new Response(child.stdout).text();
  try {
    for (let count = 0; count < 300 && !existsSync(f.ready); count++) await Bun.sleep(10);
    expect(existsSync(f.ready)).toBe(true);
    const paths = await Array.fromAsync(new Bun.Glob("*/state.sqlite").scan({ cwd: join(f.root, ".atw-review") }));
    expect(paths).toHaveLength(1);
    const id = dirname(paths[0]);
    expect(f.stages(id)).toEqual(["input", "technical"]);
    const competing = f.run(resume(id));
    expect(competing.code).not.toBe(0);
    expect(competing.err).toContain("另一进程");
    expect(callsOf(f)).toEqual(["technical-analysis", "fundamental-analysis"]);
    child.kill("SIGKILL");
    await child.exited;
    expect(runId(await out)).toBe(id);
    writeFileSync(f.release, "release");
    const resumed = f.run(resume(id));
    expect(resumed.code).toBe(0);
    expect(resumed.out).toContain("复用研究：技术分析师");
    expect(callsOf(f)).toEqual(["technical-analysis", "fundamental-analysis", "fundamental-analysis", "news-analysis", "pi-run"]);
  } finally {
    child.kill();
    await child.exited;
    writeFileSync(f.release, "release");
    f.close();
  }
});
