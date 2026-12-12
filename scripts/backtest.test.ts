import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { backtest, defaultRules } from "../extensions/bt";
import type { Bar } from "../extensions/ta";

const root = fileURLToPath(new URL("../", import.meta.url));
const sample = "fixtures/ema-cross.json";
const args = ["--side", "long", "--fast", "5", "--slow", "10", "--stop-atr", "1", "--target-r", "2", "--max-hold", "6", "--cost-pct", "0.05"];
const bytes = readFileSync(join(root, sample));
const bars = JSON.parse(bytes.toString("utf8")) as Bar[];

type Invoke = (argv: string[], tz?: string) => { code: number | null; out: string; err: string };

function withCli(run: (invoke: Invoke, dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "backtest-cli-"));
  try {
    const just = Bun.which("just");
    if (!just) throw new Error("测试需要 just");
    // The recipe gets no model binaries, configuration from HOME, or API credentials.
    symlinkSync(process.execPath, join(dir, "bun"));
    symlinkSync("/bin/sh", join(dir, "sh"));
    run((argv, tz = "UTC") => {
      const r = spawnSync(just, ["--no-dotenv", "backtest", ...argv], {
        cwd: root, env: { PATH: dir, HOME: dir, TZ: tz }, encoding: "utf8", timeout: 5_000,
      });
      if (r.error) throw r.error;
      return { code: r.status, out: r.stdout, err: r.stderr };
    }, dir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("offline ema_cross is reproducible in two processes and reports the engine's metrics", () => {
  withCli((invoke) => {
    const first = invoke(["ema_cross", sample, ...args]);
    const second = invoke(["ema_cross", sample, ...args], "America/Los_Angeles");
    if (first.code !== 0) throw new Error(first.err);
    if (second.code !== 0) throw new Error(second.err);
    expect(second.out).toBe(first.out);
    const rules = { ...defaultRules("ema_cross", 1, false), fast: 5, slow: 10, stopAtr: 1, targetR: 2, maxHold: 6, costPct: 0.05 };
    const { n, totalR, maxDrawdownR } = backtest(bars, rules).all;
    expect(n).toBeGreaterThan(0);
    expect(maxDrawdownR).toBeGreaterThan(0);
    expect(JSON.parse(first.out)).toEqual({
      sample: { path: sample, sha256: createHash("sha256").update(bytes).digest("hex"), barCount: bars.length },
      strategy: "ema_cross",
      parameters: { side: "long", fast: 5, slow: 10, stopAtr: 1, targetR: 2, maxHold: 6, costPct: 0.05 },
      metrics: { tradeCount: n, totalR, maxDrawdownR },
    });
    const zeroCost = invoke(["ema_cross", sample, ...args.slice(0, -1), "0"]);
    if (zeroCost.code !== 0) throw new Error(zeroCost.err);
    expect(JSON.parse(zeroCost.out).parameters.costPct).toBe(0);
    expect(JSON.parse(zeroCost.out).metrics.totalR).toBeGreaterThan(totalR);
  });
});

test("offline backtest rejects bad strategy and parameter combinations", () => {
  withCli((invoke) => {
    for (const [argv, message] of [
      [["breakout", sample], "请指定 ema_cross"],
      [["ema_cross", sample, "--fast", "10", "--slow", "5"], "--fast 必须小于 --slow"],
      [["ema_cross", sample, "--max-hold", "1.5"], "--max-hold 的值无效"],
      [["ema_cross", sample, "--cost-pct=-1"], "--cost-pct 的值无效"],
    ] as const) {
      const r = invoke([...argv]);
      expect(r.code).not.toBe(0);
      expect(r.out).toBe("");
      expect(r.err).toContain(message);
    }
  });
});

test("offline backtest rejects unreadable, malformed, unordered or short samples", () => {
  withCli((invoke, dir) => {
    const path = join(dir, "local bars.json");
    for (const [text, message] of [
      [undefined, "无法读取本地 K 线文件"],
      ["not JSON", "不是有效的 JSON"],
      [JSON.stringify([{ ...bars[0], h: bars[0].l }]), "OHLCV 无效"],
      [JSON.stringify([bars[0], bars[0]]), "严格升序且不重复"],
      [JSON.stringify(bars.slice(0, 10)), "至少需要 78 根"],
    ] as const) {
      if (text !== undefined) writeFileSync(path, text);
      const r = invoke(["ema_cross", path, ...args]);
      expect(r.code).not.toBe(0);
      expect(r.out).toBe("");
      expect(r.err).toContain(message);
    }
  });
});
