/**
 * guide.ts — pi extension: help for the person using the committee, without the model.
 *
 *   /guide    shows README.md (members, commands, examples)
 *   /doctor   runs scripts/doctor.sh (environment check) and shows the result
 *   /sync     runs scripts/sync_futu_portfolio.py to refresh portfolio.json from Futu OpenD
 *   typo guard: "/ticket add X" (no such command) is stopped with "did you mean /ticker?"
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

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = "committee-guide";

/** Doctor output (✅ / ⚠️ / ❌ / ℹ️ lines) as markdown. */
export function doctorMarkdown(output: string, code: number | null): string {
  const lines = output.trim().split("\n").map((l) => l.trimEnd());
  const body = lines.map((l) => (/^(✅|⚠️|❌|ℹ️)/.test(l) ? `- ${l}` : l ? `\n**${l}**\n` : "")).join("\n");
  return `## 环境检查\n\n${body}\n\n${code === 0 ? "" : "按 ❌ 后面的提示处理，处理完再运行 `/doctor`。"}`.trim();
}

/** Format `sync_futu_portfolio.py --json` output into a concise TUI summary. */
export function syncMarkdown(output: string, code: number | null): string {
  const trimmed = output.trim();
  if (code !== 0) {
    return `## 持仓同步（Futu OpenD）\n\n❌ 同步失败：${trimmed || `退出码 ${code}`}`;
  }
  try {
    const data = JSON.parse(trimmed);
    const equity = Number(data.account_equity ?? 0);
    const cash = Number(data.cash_usd ?? 0);
    const positions: any[] = Array.isArray(data.positions) ? data.positions : [];
    const normNote = data.normalized_to ? `（已按 \`--normalize ${data.normalized_to}\` 脱敏缩放）` : "";
    const lines: string[] = [
      "## 持仓同步完成（Futu OpenD）",
      "",
      `- **最新总净值**：$${equity.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${normNote}`,
      `- **现金（折合 USD）**：$${cash.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
      ...(data.fund_assets_usd
        ? [`- **基金资产（折合 USD）**：$${Number(data.fund_assets_usd).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`]
        : []),
      `- **持仓数量**：${positions.length} 只（已写入 \`portfolio.json\`）`,
    ];
    if (positions.length) {
      lines.push("", "| 代码 | 数量 | 成本 | 止损 |", "|---|---|---|---|");
      for (const p of positions) {
        lines.push(`| ${p.symbol} | ${p.quantity} | ${p.cost ?? "—"} | ${p.stop ?? "—"} |`);
      }
    }
    return lines.join("\n");
  } catch {
    return `## 持仓同步（Futu OpenD）\n\nℹ️ ${trimmed || "OpenD 未连接或已禁用，未修改 portfolio.json。"}`;
  }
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
    .filter((k) => !k.includes(":"))
    .map((k) => ({ k, d: distance(name.toLowerCase(), k.toLowerCase()) }))
    .sort((x, y) => x.d - y.d)[0];
  return { name, suggestion: best && best.d <= 2 ? best.k : undefined };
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

function runFutuSync(rawArgs: string): Promise<{ output: string; code: number | null }> {
  const extra = rawArgs.trim() ? rawArgs.trim().split(/\s+/) : [];
  return new Promise((done) => {
    const p = spawn("python3", [join(ROOT, "scripts/sync_futu_portfolio.py"), "--json", ...extra], {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("error", (e) => done({ output: `无法运行 scripts/sync_futu_portfolio.py：${e.message}`, code: 1 }));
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
        `这句话没有发给投委会。输入 /guide 查看所有命令。`,
      "warning",
    );
    return { action: "handled" };
  });

  pi.registerEntryRenderer(ENTRY, (entry: any) => new Markdown(String(entry.data?.markdown ?? ""), 1, 1, getMarkdownTheme()));

  pi.registerCommand("guide", {
    description: "使用说明：成员、命令、换模型、例子（不经过模型）",
    handler: async (_args, ctx) => {
      try {
        pi.appendEntry(ENTRY, { markdown: readFileSync(join(ROOT, "README.md"), "utf8") });
      } catch (e) {
        ctx.ui.notify(`读不到 README.md：${(e as Error).message}`, "error");
      }
    },
  });

  pi.registerCommand("doctor", {
    description: "检查环境：Ollama、模型、登录、数据源、Futu OpenD、语音（不经过模型）",
    handler: async (_args, ctx) => {
      ctx.ui.notify("正在检查环境…", "info");
      const { output, code } = await runDoctor();
      pi.appendEntry(ENTRY, { markdown: doctorMarkdown(output, code) });
    },
  });

  pi.registerCommand("sync", {
    description: "从 Futu OpenD 同步实盘持仓到 portfolio.json（可选 --normalize 100000，不经过模型）",
    handler: async (args, ctx) => {
      ctx.ui.notify("正在同步 Futu 持仓…", "info");
      const { output, code } = await runFutuSync(args ?? "");
      pi.appendEntry(ENTRY, { markdown: syncMarkdown(output, code) });
    },
  });
}
