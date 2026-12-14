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

function withCli(run: (invoke: Invoke, dir: string) => void, recipe = "backtest") {
  const dir = mkdtempSync(join(tmpdir(), "backtest-cli-"));
  try {
    const just = Bun.which("just");
    if (!just) throw new Error("测试需要 just");
    // The recipe gets no model binaries, configuration from HOME, or API credentials.
    symlinkSync(process.execPath, join(dir, "bun"));
    symlinkSync("/bin/sh", join(dir, "sh"));
    run((argv, tz = "UTC") => {
      const r = spawnSync(just, ["--no-dotenv", recipe, ...argv], {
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

test("offline menu reports only effective parameters and matches each engine strategy", () => {
  withCli((invoke, dir) => {
    const path = join(dir, "longer sample.json");
    const data = bars.concat(bars.map((b) => ({ ...b, t: b.t + bars.at(-1)!.t - bars[0].t + 86400000 })));
    writeFileSync(path, JSON.stringify(data));
    for (const [strategy, flags, signal] of [
      ["breakout", ["--lookback", "8"], { lookback: 8 }],
      ["supertrend", ["--atr-len", "7", "--factor", "1.5"], { atrLen: 7, factor: 1.5 }],
      ["macd_divergence", ["--min-shallower", "0.15"], { minShallower: 0.15 }],
    ] as const) {
      const result = invoke([strategy, path, "--side", "short", ...flags]);
      if (result.code !== 0) throw new Error(result.err);
      const rules = { ...defaultRules(strategy, -1, false), ...signal };
      const { n, totalR, maxDrawdownR } = backtest(data, rules).all;
      const { parameters, metrics } = JSON.parse(result.out);
      expect(parameters).toEqual({ side: "short", ...signal, stopAtr: 1, targetR: rules.targetR, maxHold: 0, costPct: 0.05 });
      expect(metrics).toEqual({ tradeCount: n, totalR, maxDrawdownR });
    }
  });
});

test("just bt --report identifies the sample and prints the detailed engine report", () => {
  withCli((invoke) => {
    const result = invoke(["ema_cross", sample, ...args, "--report"]);
    if (result.code !== 0) throw new Error(result.err);
    for (const text of [sample, createHash("sha256").update(bytes).digest("hex"), "合成", "EMA5", "最近 30%", "参数微调"]) {
      expect(result.out).toContain(text);
    }
  }, "bt");
});

test("offline backtest rejects bad strategy and parameter combinations", () => {
  withCli((invoke) => {
    for (const [argv, message] of [
      [["other", sample], "未知策略"],
      [["breakout", sample, "--fast", "10"], "--fast"],
      [["supertrend", sample, "--atr-len", "1.5"], "--atr-len"],
      [["macd_divergence", sample, "--min-shallower", "2"], "--min-shallower"],
      [["ema_cross", sample, "--cost-pct", " "], "--cost-pct 的值无效"],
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

test("a reserved window starts flat and excludes the end date", () => {
  withCli(invoke => {
    const out = invoke(["ema_cross", sample, ...args, "--from", "2020-02-10", "--until", "2020-04-01"]);
    if (out.code !== 0) throw new Error(out.err);
    const result = JSON.parse(out.out);
    expect(result.window).toEqual({ from: "2020-02-10", until: "2020-04-01", bars: 51 });
    expect(result.metrics.tradeCount).toBeLessThan(JSON.parse(invoke(["ema_cross", sample, ...args]).out).metrics.tradeCount);
    for (const date of ["2020-02-30", "2020-01-01", "2030-01-01"]) {
      expect(invoke(["ema_cross", sample, ...args, "--from", date]).code).not.toBe(0);
    }
  });
});

test("market database CSV uses OHLC prices and never substitutes adjusted close", () => {
  withCli((invoke, dir) => {
    const path = join(dir, "XYZ.csv");
    const rows = bars.map(b => [new Date(b.t).toISOString().slice(0,10), b.o, b.h, b.l, b.c, 999, b.v].join(","));
    writeFileSync(path, ["date,open,high,low,close,adj_close,volume", ...rows].join("\n"));
    const csv = invoke(["ema_cross", path, ...args]);
    if (csv.code !== 0) throw new Error(csv.err);
    expect(JSON.parse(csv.out).metrics).toEqual(JSON.parse(invoke(["ema_cross", sample, ...args]).out).metrics);
  });
});

test("bt exposes inspectable equity and every trade without altering compact JSON", () => {
  withCli((invoke, dir) => {
    const path = join(dir, "sample<&>.json");
    writeFileSync(path, bytes);
    const run = (format: string) => invoke(["ema_cross", path, ...args, format]);
    const audit = run("--audit");
    if (audit.code !== 0) throw new Error(audit.err);
    const a = JSON.parse(audit.out);
    expect(a.trades.length).toBe(a.metrics.tradeCount);
    expect(a.equity.curve.length).toBe(bars.length - 28);
    expect(a.timing.controls.length).toBe(70);
    expect(a.trades[0].entryTime).toBe(bars[a.trades[0].entryIdx].t);
    const html = run("--html");
    expect(html.code).toBe(0);
    expect(html.out).toContain("sample&lt;&amp;&gt;.json");
    expect(html.out).not.toContain("sample<&>.json");
    expect(html.out).toContain("<svg");
    expect(html.out).toContain(a.sample.sha256);
    expect(invoke(["ema_cross", path, ...args, "--html", "--report"]).code).not.toBe(0);
  }, "bt");
});

test("ticker backtests reject invalid windows and never silently replace a requested paid source", () => {
  withCli((invoke) => {
    const run = (...flags: string[]) => invoke(["breakout", "META", "--source", "massive", ...flags]);
    expect(run("--bars", "1").err).toContain("预热");
    expect(run("--until", "2025-02-30").code).not.toBe(0);
    const missing = run("--until", "2025-01-11");
    expect(missing.code).not.toBe(0);
    expect(missing.err).toContain("未配置密钥");
    expect(missing.out).toBe("");
  });
});
