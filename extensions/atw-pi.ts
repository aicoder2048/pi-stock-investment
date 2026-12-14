import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { hostSchema, researchExperts } from "./atw/schemas";
import { voiceEvent, type VoiceItem } from "./lib/voice-item";
import { registerAtwCommand } from "./lib/atw-command";
import { EXPERTS, registerCommittee, runProcess } from "./committee";
import { scopeNote, type ReviewProgress, type ReviewScope } from "./atw/review-progress";
import type { CommitteePhase } from "./committee-board";

const project = fileURLToPath(new URL("../", import.meta.url));
const cli = join(project, "scripts/atw.ts");
const receipt = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
const method = (name: string) => readFileSync(join(project, "skills", name), "utf8");

export default function atwPi(pi: ExtensionAPI) {
  registerResearch(pi, project);
}

function registerResearchSkills(pi: ExtensionAPI) {
  const skills = [
    { recipe: "trader-mode", name: "主持单股研究", focus: "按问题和证据组织研究。" },
    { recipe: "research-manager", name: "研究经理", focus: "按 atw_context 的 research 方法检查证据缺口和补查顺序。" },
    { recipe: "portfolio-manager", name: "投资组合经理", focus: "按 atw_context 的 portfolio 研究方法权衡证据和分歧。" },
    ...researchExperts.map((id) => ({
      ...EXPERTS[id],
      focus: `优先请 ${id} 专家按其专业方法核查。仅在允许外部研究时使用 convene_committee。`,
    })),
  ];
  for (const { recipe, name, focus } of skills) {
    const command = "atw:" + recipe;
    pi.registerCommand(command, {
      description: `${name} · 输入研究问题，可能调用付费模型`,
      handler: async (args, ctx) => {
        if (!args.trim()) {
          ctx.ui.notify(`${name} · 用法：/${command} 研究 NVDA 最近两周的异动`, "info");
          return;
        }
        pi.sendUserMessage(`使用 ${command}。在当前 ATW 会话中，${focus}只做研究，不送审。\n\n${args.trim()}`, {
          deliverAs: "followUp",
          expandPromptTemplates: false,
        });
      },
    });
  }
}

export function registerResearch(pi: ExtensionAPI, root: string) {
  registerResearchSkills(pi);
  const publish = (sessionId: string, item?: VoiceItem) => {
    if (item) pi.events?.emit(voiceEvent, { sessionId, item });
  };
  const contexts = new Map<string, string>();
  const phases = new Map<string, CommitteePhase>();
  const refresh = registerCommittee(pi, root, (key) => phases.get(key) ?? { stage: "research" });
  function update(key: string, phase: CommitteePhase) {
    phases.set(key, phase);
    refresh();
  }
  async function invoke(args: string[], signal?: AbortSignal, input?: string) {
    const result = await runProcess("bun", [cli, ...args], { cwd: root, timeoutMs: 90000, signal, input });
    if (!result.ok) throw Error(result.stderr.trim() || "ATW 研究服务未完成");
    return JSON.parse(result.stdout);
  }
  pi.registerTool({
    name: "atw_context",
    label: "ATW 研究资料",
    description: "开始单股研究。提供公开资料、复盘待查问题、专业方法和简报格式。请保留 contextId 与资料编号。local 只读取本地资料。",
    parameters: Type.Object(
      {
        question: Type.String({ minLength: 1, maxLength: 2000 }),
        local: Type.Optional(Type.Boolean()),
        caseId: Type.Optional(Type.String({ pattern: "^[a-f0-9-]{36}$" })),
      },
      { additionalProperties: false },
    ),
    async execute(_id, args, signal, _update, ctx) {
      const key = ctx.sessionManager.getSessionId();
      const opening = { stage: "research" } as const;
      update(key, opening);
      contexts.delete(key);
      const snapshot = await invoke(
        ["context", ...(args.local ? ["--local"] : []), ...(args.caseId ? ["--case", args.caseId] : []), "--", args.question],
        signal,
      );
      if (phases.get(key) !== opening) throw Error("本会话的研究资料已改变，请重新核查。");
      contexts.set(key, snapshot.contextId);
      return receipt(
        JSON.stringify({
          ...snapshot,
          methods: {
            research: method("research-manager/SKILL.md"),
            portfolio: method("portfolio-manager/SKILL.md").split("<!-- research:start -->")[1].split("<!-- research:end -->")[0],
            delivery: method("trader-mode/references/brief.md"),
          },
        }),
      );
    },
  });
  pi.registerTool({
    name: "atw_brief",
    label: "ATW 校验与交付",
    description: "按 atw_context 中的交付格式提交研究结果。程序先校验再保存，失败可修正重交。不得提交交易决议。",
    parameters: hostSchema,
    async execute(_id, args, signal, _update, ctx) {
      const key = ctx.sessionManager.getSessionId();
      const checking = { stage: "research" } as const;
      update(key, checking);
      if (contexts.get(key) !== args.contextId) throw Error("请先在本会话获取对应的研究资料。");
      const { voice, scope, ...result } = await invoke(["brief", "-", "--pi"], signal, JSON.stringify(args));
      if (phases.get(key) !== checking) throw Error("本会话的研究资料已改变，请重新核查。");
      const ready = result.saved && result.hasClose && result.answer && result.status !== "conflict";
      const notes = [];
      if (ready) {
        update(key, { stage: "ready", symbol: result.symbol, id: result.briefId, scope });
        notes.push(scopeNote[scope as ReviewScope], "用 /atw:dashboard 查看简报和证据。");
        result.reviewCommand = "/atw:review " + result.symbol;
      } else {
        update(key, { stage: "blocked", symbol: result.symbol });
        if (result.saved) notes.push("简报已保存。用 /atw:dashboard 查看证据缺口和分歧。");
      }
      if (result.tracking) notes.push("研究跟踪 · " + result.tracking);
      if (notes.length) ctx.ui.notify(notes.join("\n"), ready && scope === "portfolio" ? "info" : "warning");
      if (result.saved) publish(key, voice);
      return receipt(JSON.stringify(result));
    },
  });
  pi.registerCommand("atw:dashboard", {
    description: "刷新并打开 ATW 投资看板，不调用模型",
    handler: async (args, ctx) => {
      if (args.trim()) {
        ctx.ui.notify("直接输入 /atw:dashboard，无需参数。", "info");
        return;
      }
      const result = await runProcess("bun", [cli, "dashboard", "--open"], { cwd: root, timeoutMs: 90000 });
      const file = result.stdout.trim();
      if (!file) {
        const reason = result.timedOut ? "操作超时" : result.stderr.trim();
        ctx.ui.notify("ATW 看板刷新失败。" + reason, "error");
      } else if (!result.ok) {
        ctx.ui.notify("ATW 看板已刷新。请在浏览器中手动打开 " + file, "warning");
      } else {
        ctx.ui.notify("已打开 ATW 看板 · " + file, "info");
      }
    },
  });
  pi.registerCommand("atw:watchlist", {
    description: "研究跟踪 · /atw:watchlist 查看，add NVDA 跟踪最新简报，stop NVDA 停止",
    handler: async (args, ctx) => {
      try {
        const result = await invoke(["watchlist", ...args.trim().split(/\s+/).filter(Boolean)]);
        const watches = result.watches ?? [result.watch];
        const lines = watches.map((w: {symbol:string; state:string; expires:string; nextCheck:string}) =>
          w.symbol + (w.state==="stopped" ? " · 已停止" : " · 下次核查 " + w.nextCheck + " · 跟踪至 " + w.expires));
        ctx.ui.notify(["研究跟踪 · " + result.mode, ...lines, "/atw:watchlist add NVDA 或 stop NVDA"].join("\n"), "info");
      } catch (error) {
        ctx.ui.notify(String(error), "error");
      }
    },
  });
  registerAtwCommand(pi, "review", {
    description: "正式评估本会话刚交付的简报。用 /atw:review NVDA，可加 --follow 设定第 5、20 个交易日复评。会调用模型。",
    handler: async (args, ctx) => {
      const [symbol, flag, ...extra] = args.trim().split(/\s+/);
      const key = ctx.sessionManager.getSessionId();
      const brief = phases.get(key);
      if (brief?.stage === "assessing") {
        ctx.ui.notify(brief.symbol + " 正在评估，请用 /atw:experts 查看进度。", "info");
        return;
      }
      if (brief?.stage !== "ready" || symbol.toUpperCase() !== brief.symbol || extra.length || (flag && flag !== "--follow")) {
        ctx.ui.notify("请先在本会话交付对应股票的简报，再用 /atw:review 股票代码 [--follow]。", "error");
        return;
      }
      const pending: Extract<CommitteePhase, { stage: "assessing" }> = {
        stage: "assessing", symbol: brief.symbol, startedAt: Date.now(),
      };
      update(key, pending);
      ctx.ui.notify("ATW 正在核对 " + brief.symbol + " 的评估条件。", "info");
      const result = await runProcess("bun", [cli, "review", "--pi", brief.symbol, "--brief", brief.id, ...(flag ? [flag] : [])], {
        cwd: root,
        timeoutMs: 3600000,
        onLine(line) {
          if (phases.get(key) !== pending || !line.startsWith("{")) return;
          let event: { notice?: string; progress?: ReviewProgress };
          try {
            event = JSON.parse(line);
          } catch {
            return;
          }
          if (event.notice && (!brief.scope || event.notice !== scopeNote[brief.scope])) ctx.ui.notify(event.notice, "info");
          if (!event.progress) return;
          pending.progress = event.progress;
          refresh();
        },
        env: {
          COMMITTEE_VOICE: "off",
          ...(ctx.model ? { PI_MODEL: ctx.model.provider + "/" + ctx.model.id, REVIEW_MODEL: "" } : {}),
        },
      });
      if (phases.get(key) !== pending) return;
      if (!result.ok && !pending.progress && result.stderr.includes(scopeNote.invalid)) {
        update(key, { ...brief, scope: "invalid" });
        ctx.ui.notify(scopeNote.invalid + " 修正后可再次输入 /atw:review " + brief.symbol + "。\n用 /atw:dashboard 查看简报。", "error");
        return;
      }
      let report: { text: string; voice?: VoiceItem } | undefined;
      try {
        const last = JSON.parse(result.stdout.trim().split("\n").at(-1) || "null");
        if (typeof last?.text === "string") report = last;
      } catch {
        report = undefined;
      }
      const ok = result.ok && !!report?.voice;
      update(key, {
        stage: ok ? "finished" : "failed", symbol: brief.symbol, progress: pending.progress,
        result: ok ? report?.voice?.kind : undefined, endedAt: Date.now(),
      });
      if (ok) publish(key, report?.voice);
      const error = result.timedOut ? "评估超时。" : result.stderr.trim() || "评估未完成。";
      const hint = ok ? "用 /atw:dashboard 查看评估报告。" : "用 /atw:dashboard 查看任务状态。";
      ctx.ui.notify([report?.text, ok ? "" : error, hint].filter(Boolean).join("\n"), ok ? "info" : "error");
    },
  }, "atw-review");
}
