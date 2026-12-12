import { expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import guideExtension, { doctorMarkdown, unknownCommand } from "./guide";

test("registers /guide and /doctor, no tools", () => {
  const cmds: string[] = [];
  guideExtension({ registerCommand: (n: string) => cmds.push(n), registerTool: () => cmds.push("TOOL"), registerEntryRenderer() {}, appendEntry() {}, on() {} } as any);
  expect(cmds).toEqual(["guide", "doctor"]);
});

test("/guide keeps the README and displays the project link on its own final line", async () => {
  type Handler = Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];
  const handlers = new Map<string, Handler>();
  const entries: { markdown: string }[] = [];
  const notifications: string[] = [];
  guideExtension({
    registerCommand(name: string, command: { handler: Handler }) {
      handlers.set(name, command.handler);
    },
    registerEntryRenderer() {},
    appendEntry(_type: string, data: { markdown: string }) {
      entries.push(data);
    },
    on() {},
  } as unknown as ExtensionAPI);

  await handlers.get("guide")!("", {
    ui: { notify(message: string) { notifications.push(message); } },
  } as Parameters<Handler>[1]);

  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  expect(notifications).toEqual([]);
  expect(entries).toHaveLength(1);
  const markdown = entries[0].markdown;
  expect(markdown.startsWith(readme)).toBe(true);
  expect(markdown.split("\n").at(-1)).toBe("项目链接：https://github.com/aicoder2048/pi-stock-investment");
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
