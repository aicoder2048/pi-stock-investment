import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import guideExtension, { doctorMarkdown, syncMarkdown, unknownCommand } from "./guide";

test("registers /guide, /doctor and /sync, no tools", () => {
  const cmds: string[] = [];
  guideExtension({ registerCommand: (n: string) => cmds.push(n), registerTool: () => cmds.push("TOOL"), registerEntryRenderer() {}, appendEntry() {}, on() {} } as any);
  expect(cmds).toEqual(["guide", "doctor", "sync"]);
});

test("syncMarkdown formats synced portfolio JSON and offline fallback cleanly", () => {
  const okMd = syncMarkdown(
    JSON.stringify({
      account_equity: 100000,
      cash_usd: 40000,
      normalized_to: 100000,
      positions: [{ symbol: "0700.HK", quantity: 200, cost: 350 }],
    }),
    0,
  );
  expect(okMd).toContain("100,000.00");
  expect(okMd).toContain("0700.HK");
  expect(okMd).toContain("--normalize 100000");

  const offMd = syncMarkdown("Futu OpenD 未连接或已禁用，跳过持仓同步。\n", 0);
  expect(offMd).toContain("ℹ️");
  expect(offMd).toContain("未连接");
});

test("doctor output becomes a markdown list; failures get a hint", () => {
  const md = doctorMarkdown("项目：/x\n✅ pi 1.8.0\n❌ 没有 just → brew install just\n\n结论：先处理上面的 ❌\n", 1);
  expect(md).toContain("- ✅ pi 1.8.0");
  expect(md).toContain("- ❌ 没有 just → brew install just");
  expect(md).toContain("按 ❌ 后面的提示处理");
  expect(doctorMarkdown("✅ ok\n", 0)).not.toContain("按 ❌");
});

test("the files /guide and /doctor show exist", () => {
  expect(existsSync(new URL("../README.md", import.meta.url).pathname)).toBe(true);
  expect(existsSync(new URL("../scripts/doctor.sh", import.meta.url).pathname)).toBe(true);
});

test("typos of commands are caught with a suggestion; questions and skills pass", () => {
  const known = ["ticker", "voice", "report", "data", "guide", "doctor", "experts", "experts-grid", "skill:finance-report-pdf"];
  expect(unknownCommand("/ticket add SPCX", known)).toEqual({ name: "ticket", suggestion: "ticker" });
  expect(unknownCommand("/vioce off", known)).toEqual({ name: "vioce", suggestion: "voice" });
  expect(unknownCommand("/foo", known)).toEqual({ name: "foo", suggestion: undefined });
  expect(unknownCommand("/ticker add SPCX", known)).toBeUndefined();
  expect(unknownCommand("/skill:finance-report-pdf x", known)).toBeUndefined();
  expect(unknownCommand("NVDA 能买吗？", known)).toBeUndefined();
  expect(unknownCommand("/ 这是什么", known)).toBeUndefined();
});

test("/guide (README.md) documents every command the portfolio manager has", async () => {
  const { readFileSync } = await import("node:fs");
  const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
  const justfile = read("../justfile");
  const pm = justfile.match(/^portfolio-manager \*args:\n.*$/m)![0];
  const exts = [...pm.matchAll(/-e (extensions\/\S+\.ts)/g)].map((m) => m[1]);
  const commands = exts.flatMap((f) => [...read(`../${f}`).matchAll(/registerCommand\("([a-z-]+)"/g)].map((m) => m[1]));
  expect(commands.length).toBeGreaterThan(5);
  const readme = read("../README.md");
  for (const c of commands) expect(readme).toContain("`/" + c);
});
