import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../extensions/atw/ledger";
import { eventMode } from "../extensions/atw/event-policy";
import { readBoard } from "../extensions/atw/queries";
import { toCsv } from "../extensions/market-data";

test("scheduled event checks require opt-in and respect the stricter global policy", () => {
  expect(eventMode({})).toBe("off");
  expect(eventMode({ ATW_EVENTS: "resum" })).toBe("invalid");
  expect(eventMode({ ATW_EVENTS: "resume", ATW_WATCH: "ledger" })).toBe("notify");
  expect(eventMode({ ATW_EVENTS: "resume", COMMITTEE_WATCH: "off" })).toBe("off");
  expect(eventMode({ ATW_EVENTS: "resume" })).toBe("resume");
});

test("a scheduled hearing lead reaches the dashboard and news analyst once, without changing the price watch", async () => {
  const root = mkdtempSync(join(tmpdir(), "atw-hearing-"));
  const path = join(root, ".atw-review/ledger.sqlite");
  const worker = join(root, "fixture.ts");
  const log = join(root, "calls");
  const now = Date.parse("2026-07-06T22:00:00Z");
  try {
    mkdirSync(join(root, "data"));
    for (const symbol of ["NVDA", "SPY"]) {
      const c = 100;
      writeFileSync(
        join(root, "data", symbol + ".csv"),
        toCsv(["2026-07-02", "2026-07-06"].map((date) => ({ date, o: c, h: c, l: c, c, adj: c, v: 500 }))),
      );
    }
    const ledger = new Ledger(path, () => now - 3600000);
    using db = ledger.db;
    const { runId } = ledger.submit({
      requestId: "offline",
      symbol: "NVDA",
      benchmark: "SPY",
      direction: null,
      model: "test/model",
      question: "观察",
      rules: [{ below: 90, expires: "2026-07-31" }],
      snapshot: {
        day: "2026-07-06",
        asOf: "2026-07-06T21:00:00Z",
        validUntil: "2026-07-07T01:00:00Z",
        close: 100,
        benchmarkClose: 100,
        portfolioHash: null,
        policy: { currency: "USD", maxRisk: 0, sides: [] },
      },
    });
    const { decisionId } = await ledger.resume(
      runId,
      async () => ({ kind: "decision", action: "defer", quantity: 0, reason: "原假设" }),
      (s) => s.snapshot,
    );
    writeFileSync(
      worker,
      `#!/usr/bin/env bun
import {appendFileSync} from "node:fs";
appendFileSync("calls",process.argv[2]+"\\n");
const text="模拟核查，未取得听证原文，因果关系尚不明确。";
console.log(JSON.stringify({type:"agent_end",messages:[{role:"assistant",stopReason:"stop",content:[{type:"text",text}]}]}));`,
      { mode: 0o700 },
    );
    const driver = join(root, "run.ts");
    writeFileSync(
      driver,
      `import {scheduledWatch} from ${JSON.stringify(join(import.meta.dir, "atw-watch.ts"))};
Date.now=()=>${now};
globalThis.fetch=async ()=> new Response("<rss><channel><item><title>Jensen Huang testifies before Congress</title><pubDate>Mon, 06 Jul 2026 21:40:00 GMT</pubDate><link>https://example.org/testimony</link></item></channel></rss>");
process.exitCode=await scheduledWatch("after-close",process.argv.slice(2),process.cwd());`,
    );
    function schedule(mode: string, ...args: string[]) {
      const child = spawnSync(process.execPath, ["--no-env-file", driver, ...args], {
        cwd: root,
        encoding: "utf8",
        timeout: 8000,
        env: {
          PATH: process.env.PATH,
          COMMITTEE_VOICE: "off",
          COMMITTEE_NOTIFY: "off",
          COMMITTEE_REPORT: "off",
          ATW_EVENTS: "resume",
          ATW_WATCH: mode,
          COMMITTEE_JUST: worker,
        },
      });
      expect(child.status, child.stderr + child.stdout).toBe(0);
    }
    const original = readFileSync(path);
    schedule("resume", "--dry-run");
    expect(readFileSync(path)).toEqual(original);
    schedule("ledger");
    expect(existsSync(log)).toBeFalse();
    const page = () => readFileSync(join(root, "reports/atw.html"), "utf8");
    expect(page()).toContain("听证与作证");
    expect(page()).toContain("https://example.org/testimony");
    expect(page()).toContain("复核待启动");
    schedule("resume");
    const calls = readFileSync(log, "utf8");
    expect(calls).toContain("news-analysis");
    schedule("resume");
    expect(readFileSync(log, "utf8")).toEqual(calls);
    const board = readBoard(path);
    expect(board.events?.items).toHaveLength(1);
    expect(board.cases[0].currentDecisionId).toBe(decisionId);
    expect(board.cases[0].watches[0].state).toBe("armed");
    expect(board.cases[0].runs[0]).toMatchObject({ workflow: "event-watch@1", state: "done" });
    expect(page()).toContain("事件已复核");
    expect(page()).toContain("未取得听证原文");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);

import { eventAlert } from "./atw-watch";

test("due checks do not invent news, even when a different symbol has multiple leads", () => {
  const due = { symbol: "XYZ", detail: "XYZ · 研究假设复核到期（2026-07-06）" };
  const news = { symbol: "ABC", detail: "ABC · 出口管制" };
  expect(eventAlert([due])).not.toContain("重大事件");
  expect(eventAlert([news, due, news])).toBe("ABC 发现新的重大事件线索，尚待核实。XYZ 研究假设已到复核日。详情见持续监控。");
});
