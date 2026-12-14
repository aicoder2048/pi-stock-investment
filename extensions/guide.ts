/**
 * guide.ts — pi extension: help for the person using the committee, without the model.
 *
 *   /atw:guide    shows README.md (members, commands, examples)
 *   /atw:doctor   runs scripts/doctor.sh (environment check) and shows the result
 *   typo guard: "/atw:ticket add X" (no such command) is stopped with "did you mean /atw:ticker?"
 *             instead of being sent to the portfolio manager as a question
 *
 * Both are shown in the chat as custom entries: they never enter the model's context and
 * cost no tokens.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Markdown } from "@earendil-works/pi-tui";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { registerAtwCommand } from "./lib/atw-command";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = "committee-guide";

/** Doctor output (✅ / ⚠️ / ❌ lines) as markdown. */
export function doctorMarkdown(output: string, code: number | null): string {
  const lines = output.trim().split("\n").map((l) => l.trimEnd());
  const body = lines.map((l) => (/^(✅|⚠️|❌)/.test(l) ? `- ${l}` : l ? `\n**${l}**\n` : "")).join("\n");
  return `## 环境检查\n\n${body}\n\n${code === 0 ? "" : "按 ❌ 后面的提示处理，处理完再运行 `/atw:doctor`。"}`.trim();
}

function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

/**
 * "/name ..." that is not a known command → the name and the closest known command.
 * Known extension commands never reach the input event, so anything here is a typo or a
 * command of another project. Skills and prompt templates in `known` pass through.
 */
export function unknownCommand(text: string, known: string[]): { name: string; suggestion?: string } | undefined {
  const m = text.trim().match(/^\/([A-Za-z][\w:.-]*)(?=\s|$)/);
  if (!m) return undefined;
  const name = m[1];
  if (known.includes(name) || name.startsWith("skill:")) return undefined;
  const best = known
    .filter((k) => !k.includes(":") || k.startsWith("atw:"))
    .map((k) => ({ k, d: distance(name.toLowerCase(), k.toLowerCase()) }))
    .sort((x, y) => x.d - y.d)[0];
  if (!best || best.d > 2) return { name, suggestion: undefined };
  const canonical = `atw:${best.k.replace(/^atw-/, "")}`;
  return { name, suggestion: known.includes(canonical) ? canonical : best.k };
}

function runDoctor(): Promise<{ output: string; code: number | null }> {
  return new Promise((done) => {
    const p = spawn("bash", [join(ROOT, "scripts/doctor.sh")], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("error", (e) => done({ output: `❌ 无法运行 scripts/doctor.sh：${e.message}`, code: 1 }));
    p.on("close", (code) => done({ output: out, code }));
  });
}

export default function guideExtension(pi: ExtensionAPI) {
  pi.on("input", async (event: any, ctx: any) => {
    if (event.source !== "interactive") return { action: "continue" };
    const bad = unknownCommand(event.text ?? "", pi.getCommands().map((c) => c.name));
    if (!bad) return { action: "continue" };
    ctx.ui.notify(
      `没有 /${bad.name} 这个命令${bad.suggestion ? `，你是不是想输入 /${bad.suggestion}？` : "。"}\n` +
        `这句话没有发给投委会。输入 /atw:guide 查看所有命令。`,
      "warning",
    );
    return { action: "handled" };
  });

  pi.registerEntryRenderer(ENTRY, (entry: any) => new Markdown(String(entry.data?.markdown ?? ""), 1, 1, getMarkdownTheme()));

  registerAtwCommand(pi, "guide", {
    description: "使用说明：成员、命令、换模型、例子（不经过模型）",
    handler: async (_args, ctx) => {
      try {
        pi.appendEntry(ENTRY, { markdown: readFileSync(join(ROOT, "README.md"), "utf8") });
      } catch (e) {
        ctx.ui.notify(`读不到 README.md：${(e as Error).message}`, "error");
      }
    },
  });

  registerAtwCommand(pi, "doctor", {
    description: "检查环境：Ollama、模型、登录、数据源、语音（不经过模型）",
    handler: async (_args, ctx) => {
      ctx.ui.notify("正在检查环境…", "info");
      const { output, code } = await runDoctor();
      pi.appendEntry(ENTRY, { markdown: doctorMarkdown(output, code) });
    },
  });
}
