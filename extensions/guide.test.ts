import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import guideExtension, { doctorMarkdown, unknownCommand } from "./guide";

test("registers /atw:guide and /atw:doctor plus aliases without adding tools", () => {
  const cmds: string[] = [];
  guideExtension({ registerCommand: (n: string) => cmds.push(n), registerTool: () => cmds.push("TOOL"), registerEntryRenderer() {}, appendEntry() {}, on() {} } as any);
  expect(cmds).toEqual(["atw:guide", "guide", "atw:doctor", "doctor"]);
});

test("doctor output becomes a markdown list; failures get a hint", () => {
  const md = doctorMarkdown("项目：/x\n✅ pi 1.8.0\n❌ 没有 just → brew install just\n\n结论：先处理上面的 ❌\n", 1);
  expect(md).toContain("- ✅ pi 1.8.0");
  expect(md).toContain("- ❌ 没有 just → brew install just");
  expect(md).toContain("按 ❌ 后面的提示处理");
  expect(md).toContain("`/atw:doctor`");
  expect(doctorMarkdown("✅ ok\n", 0)).not.toContain("按 ❌");
});

test("the files /atw:guide and /atw:doctor show exist", () => {
  expect(existsSync(new URL("../README.md", import.meta.url))).toBe(true);
  expect(existsSync(new URL("../scripts/doctor.sh", import.meta.url))).toBe(true);
});

test("typos of commands are caught with a suggestion; questions and skills pass", () => {
  const known = ["atw:ticker", "ticker", "atw:voice", "voice", "atw:experts-grid", "experts-grid", "atw:review", "atw-review", "skill:finance-report-pdf"];
  expect(unknownCommand("/atw:ticket add SPCX", known)?.suggestion).toBe("atw:ticker");
  expect(unknownCommand("/atw:experts-grd 2", known)?.suggestion).toBe("atw:experts-grid");
  expect(unknownCommand("/atw:ticker add SPCX", known)).toBeUndefined();
  expect(unknownCommand("/ticket add SPCX", known)).toEqual({ name: "ticket", suggestion: "atw:ticker" });
  expect(unknownCommand("/vioce off", known)).toEqual({ name: "vioce", suggestion: "atw:voice" });
  expect(unknownCommand("/atw-reveiw", known)?.suggestion).toBe("atw:review");
  expect(unknownCommand("/foo", known)).toEqual({ name: "foo", suggestion: undefined });
  expect(unknownCommand("/ticker add SPCX", known)).toBeUndefined();
  expect(unknownCommand("/skill:finance-report-pdf x", known)).toBeUndefined();
  expect(unknownCommand("NVDA 能买吗？", known)).toBeUndefined();
  expect(unknownCommand("/ 这是什么", known)).toBeUndefined();
});

test("/atw:guide documents every public command loaded by the portfolio manager", async () => {
  const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
  const justfile = read("../justfile");
  const pm = justfile.split("portfolio-manager *args:\n")[1].split("\n\n")[0];
  const commands: string[] = [];
  for (const [, file] of pm.matchAll(/-e (extensions\/\S+\.ts)/g)) {
    const { default: register } = await import(`../${file}`);
    await register({
      registerCommand(name: string) {
        if (!name.startsWith("atw:")) commands.push(name);
      },
      registerTool() {},
      registerEntryRenderer() {},
      on() {},
    });
  }
  expect(commands.length).toBeGreaterThan(5);
  const documented = [...read("../README.md").matchAll(/`\/([a-z:-]+)(?=\s|`)/g)].map((m) => m[1]);
  for (const name of commands) expect(documented).toContain(name);
});
