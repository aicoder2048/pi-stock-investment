import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastClosedDate, toCsv } from "../extensions/market-data";
import { readBoard } from "../extensions/atw/queries";
import { requests, review, INTRADAY_TAG } from "./atw-review";

const env = { PI_MODEL: "test/model" };
test("preserves multi-stock and model options, validates the batch before dispatch", () => {
  const batch = requests(".", ["nvda,aapl", "NVDA", "-q", "要不要减仓？", "--context", "跌破 128", "--intraday"], env);
  expect(batch.inputs.map((x) => x.symbol)).toEqual(["NVDA", "AAPL"]);
  expect(batch.inputs[0].model).toBe(env.PI_MODEL);
  expect(batch.values.context).toEqual(["跌破 128"]);
  expect(batch.values.intraday).toBe(true);
  expect(requests(".", ["NVDA"], { REVIEW_MODEL: "deepseek" }).inputs[0].model).toStartWith("deepseek/");
  expect(requests(".", ["ollama", "NVDA"], env).inputs[0].model).toStartWith("ollama/");
  expect(() => requests(".", ["NVDA"], { REVIEW_MODEL: "invalid" })).toThrow(/REVIEW_MODEL/);
  for (const args of [
    [],
    ["NVDA", "--fast"],
    ["NVDA", "-q", ""],
    ["NVDA", "-q", "投资 TSLA"],
    ["NVDA", "AAPL", "-q", "投资 NVDA"],
    ["NVDA", "../bad"],
  ])
    expect(() => requests(".", args, env)).toThrow();
});

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "formal-review-"));
  roots.push(root);
  mkdirSync(join(root, "data"));
  const day = new Date(lastClosedDate("yahoo", "America/New_York", Date.now()));
  const rows = [];
  while (rows.length < 21) {
    if (day.getUTCDay() % 6) rows.unshift({ date: day.toISOString().slice(0, 10), o: 100, h: 101, l: 99, c: 100.004, adj: 100, v: 100 });
    day.setUTCDate(day.getUTCDate() - 1);
  }
  for (const symbol of ["XYZ", "SPY"]) writeFileSync(join(root, "data", symbol + ".csv"), toCsv(rows));
  return root;
}
const saved = { ...process.env };
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  for (const k of ["COMMITTEE_VOICE", "COMMITTEE_REPORT", "COMMITTEE_NOTIFY", "PI_MODEL", "REVIEW_MODEL"]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});
function silent() {
  Object.assign(process.env, { ...env, COMMITTEE_VOICE: "off", COMMITTEE_NOTIFY: "off", COMMITTEE_REPORT: "off", REVIEW_MODEL: "" });
}
test("an intraday research summary cannot consume a watch or invent a portfolio", async () => {
  silent();
  const root = fixture();
  const calls: string[] = [];
  const code = await review(
    root,
    ["XYZ", "--intraday", "--local-prices", "--context", "核对行业与期权", "--require-decision"],
    async (stage, prompt) => {
      calls.push(stage);
      expect(prompt).toContain("核对行业与期权");
      expect(prompt).toContain("100.004");
      if (stage === "draft") {
        expect(prompt).toContain("研究-macro");
        expect(prompt).toContain("研究-sentiment");
        return { report: "缺少独立核查" };
      }
      return { report: "研究-" + stage };
    },
  );
  expect(code).toBe(1);
  expect(calls).toEqual(["planner", "technical", "fundamental", "news", "sentiment", "macro", "draft"]);
  const item = readBoard(join(root, ".atw-review", "ledger.sqlite")).cases[0];
  expect(item.question).toStartWith(INTRADAY_TAG);
  expect(item.runs[0].missing).toContain("缺少独立核查");
  expect(item.currentDecisionId).toBeNull();
  expect(item.runs[0].roster).toHaveLength(5);
  expect(readFileSync(join(root, "reports", "atw.html"), "utf8")).toContain("为什么请这些专家");
  expect(existsSync(join(root, "journal"))).toBe(false);
});
test("an out-of-policy draft cannot reach approval, even with a portfolio", async () => {
  silent();
  const root = fixture();
  writeFileSync(join(root, "portfolio.json"), JSON.stringify({ account_equity: 1000, positions: [], limits: { max_trade_risk_pct: 0.5 } }));
  const code = await review(root, ["XYZ", "--local-prices"], async (stage) => ({
    report:
      stage === "draft"
        ? JSON.stringify({
            symbol: "XYZ",
            side: "long",
            currency: "USD",
            entry: 100,
            stop: 90,
            quantity: 1,
            riskBudget: 10,
            holdingDays: 5,
            rationale: "假设",
          })
        : stage,
  }));
  expect(code).toBe(0);
  expect(readBoard(join(root, ".atw-review", "ledger.sqlite")).cases[0].runs[0].missing).toContain("预设政策");
});
test("only ATW is installed and missing market data stops dispatch", () => {
  const root = fixture();
  expect(existsSync(join(import.meta.dir, "review.ts"))).toBeFalse();
  const commands = Bun.spawnSync(["just", "--summary"], { cwd: join(import.meta.dir, "..") });
  expect(commands.exitCode).toBe(0);
  expect(commands.stdout.toString().split(/\s+/)).not.toContain("review");
  for (const command of [["atw.ts", "review"]]) {
    const res = Bun.spawnSync(
      [process.execPath, "--no-env-file", join(import.meta.dir, command[0]), ...command.slice(1), "ABC", "--local-prices"],
      { cwd: root, env: { ...process.env, ...env, REVIEW_MODEL: "" } },
    );
    expect(res.exitCode).toBe(1);
    expect(res.stderr.toString()).toContain("本地日线");
    expect(existsSync(join(root, ".atw-review"))).toBe(false);
  }
});
