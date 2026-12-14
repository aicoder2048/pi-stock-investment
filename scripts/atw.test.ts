import { expect, test } from "bun:test";
import { readFileSync, mkdtempSync, mkdirSync, symlinkSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { lastClosedDate, toCsv } from "../extensions/market-data";
import request from "../trading/examples/assessment.json";

test("just atw and review share checkpoints, replay completed research and detect legacy ID collisions", () => {
  const root = mkdtempSync(join(tmpdir(), "atw-cli-"));
  const project = join(import.meta.dir, "..");
  const dir = join(root, ".atw-review");
  const worker = join(root, "worker.ts");
  function run(...args: string[]) {
    const out = spawnSync("just", ["--no-dotenv", "--justfile", join(project, "justfile"), "--working-directory", root, ...args], {
      cwd: root,
      env: { PATH: process.env.PATH, COMMITTEE_JUST: worker, COMMITTEE_TIMEOUT_S: "3" },
      encoding: "utf8",
      timeout: 4000,
    });
    if (out.error) throw out.error;
    return out;
  }
  try {
    symlinkSync(join(project, "scripts"), join(root, "scripts"));
    writeFileSync(
      worker,
      `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
appendFileSync("called", process.argv[2] + "\\n");
console.log(JSON.stringify({type:"agent_end",messages:[{role:"assistant",stopReason:"stop",content:[{type:"text",text:"report"}]}]}));`,
      { mode: 0o700 },
    );
    const exampleFile = join(project, "trading/examples/market.json");
    expect(run("atw", "score", exampleFile).status).not.toBe(0);
    mkdirSync(join(root, "data"));
    const rows = [200, 202, 200, 204].map((c, i) => ({ date: "2026-07-0" + (6 + i), o: c, h: c, l: c, c, adj: c, v: 10 }));
    writeFileSync(join(root, "data/SPY.csv"), toCsv(rows));
    expect(JSON.parse(run("atw", "validate-market", exampleFile).stdout)).toMatchObject({ ok: true, checkedPrices: 4 });
    writeFileSync(join(root, "gap.json"), JSON.stringify({ revision: "gap", sessions: ["2026-07-06", "2026-07-08"], closes: {} }));
    for (const command of ["scan", "score", "validate-market"]) expect(run("atw", command, "gap.json").status).not.toBe(0);
    expect(JSON.parse(run("atw", "demo").stdout).checkedPrices).toBe(8);
    const demoPage = readFileSync(join(root, "reports/atw-p1-demo.html"), "utf8");
    expect(demoPage).toContain("财报事件复评");
    expect(demoPage).toContain("20× → 10.00%");
    expect(demoPage).toContain("margin 证据不足");
    expect(existsSync(join(root, "called"))).toBeFalse();
    expect(run("atw", "scan", "--dry-run", join(project, "trading/examples/market.json")).status).toBe(0);
    expect(JSON.parse(run("atw", "attribution").stdout).rows).toEqual([]);
    expect(run("atw", "attribution", "unknown").status).not.toBe(0);
    expect(run("atw", "backtest", join(project, "trading/examples/assessment.json")).stderr).toContain("backtest");
    expect(existsSync(dir)).toBeFalse();
    expect(run("atw", "ask", "研究 NVDA 和 AAPL", "--experts").status).not.toBe(0);
    expect(existsSync(dir)).toBeFalse();
    const brief = run("atw", "ask", "请研究 NVDA 是否值得投资");
    expect(brief.status, brief.stderr).toBe(0);
    expect(brief.stdout).toContain("研究委托已保存");
    expect(existsSync(join(root, "called"))).toBeFalse();
    const experts = run("atw", "ask", "请研究 NVDA 是否值得投资", "--experts");
    expect(experts.status, experts.stderr).toBe(0);
    expect(experts.stdout).toContain("基本面分析师");
    expect(readFileSync(join(root, "called"), "utf8").trim().split("\n")).toEqual(["fundamental-analysis", "news-analysis"]);
    expect(readFileSync(join(root, "reports/atw.html"), "utf8")).toContain("专家意见");
    expect(JSON.parse(run("atw", "list").stdout)).toEqual([]);
    const now = Date.now();
    const day = lastClosedDate("yahoo", "America/New_York", now);
    const snapshot = { ...request.snapshot, asOf: new Date(now).toISOString(), validUntil: new Date(now + 60000).toISOString(), day };
    writeFileSync(join(root, "input.json"), JSON.stringify({ ...request, snapshot, rules: [] }));
    const queued = run("atw", "submit", "input.json");
    expect(queued.status).toBe(0);
    const ids = JSON.parse(queued.stdout);
    expect(JSON.parse(run("atw", "submit", "input.json").stdout)).toEqual(ids);
    const result = run("atw", "resume", ids.runId);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).result.kind).toBe("no_proposal");
    rmSync(worker);
    expect(run("atw", "resume", ids.runId).status).toBe(0);
    expect(JSON.parse(run("atw", "show", ids.caseId).stdout).decisions).toEqual([]);
    const stress = run("atw", "research", "portfolio-stress@1", join(project, "trading/examples/stress.json"));
    expect(JSON.parse(stress.stdout).conflict).toBeTrue();
    expect(JSON.parse(run("atw", "history").stdout)).toEqual([JSON.parse(stress.stdout)]);
    mkdirSync(join(dir, ids.runId));
    writeFileSync(join(dir, ids.runId, "state.sqlite"), "");
    expect(run("atw", "resume", ids.runId).stderr).toContain("编号冲突");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
