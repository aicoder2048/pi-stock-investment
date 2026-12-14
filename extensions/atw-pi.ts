import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { hostSchema, researchExperts } from "./atw/schemas";
import { voiceEvent, type VoiceItem } from "./lib/voice-item";
import { registerAtwCommand } from "./lib/atw-command";
import { EXPERTS, registerCommittee, runProcess } from "./committee";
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
      const { voice, ...result } = await invoke(["brief", "-", "--pi"], signal, JSON.stringify(args));
      if (phases.get(key) !== checking) throw Error("本会话的研究资料已改变，请重新核查。");
      if (result.saved && result.hasClose && result.answer && result.status !== "conflict") {
        update(key, { stage: "ready", symbol: result.symbol, id: result.briefId });
        result.reviewCommand = "/atw:review " + result.symbol;
      } else {
        update(key, { stage: "blocked", symbol: result.symbol });
      }
      if (result.saved) publish(key, voice);
      return receipt(JSON.stringify(result));
    },
  });
  registerAtwCommand(pi, "review", {
    description: "正式评估本会话刚交付的简报。用 /atw:review NVDA，可加 --follow 设定第 5、20 个交易日复评。会调用模型。",
    handler: async (args, ctx) => {
      const [symbol, flag, ...extra] = args.trim().split(/\s+/);
      const key = ctx.sessionManager.getSessionId();
      const brief = phases.get(key);
      if (brief?.stage !== "ready" || symbol.toUpperCase() !== brief.symbol || extra.length || (flag && flag !== "--follow")) {
        ctx.ui.notify("请先在本会话交付对应股票的简报，再用 /atw:review 股票代码 [--follow]。", "error");
        return;
      }
      const pending = { stage: "assessing", symbol: brief.symbol } as const;
      update(key, pending);
      ctx.ui.notify("ATW 正在评估 " + brief.symbol + "，仅供研究。", "info");
      const result = await runProcess("bun", [cli, "review", "--pi", brief.symbol, "--brief", brief.id, ...(flag ? [flag] : [])], {
        cwd: root,
        timeoutMs: 3600000,
        env: {
          COMMITTEE_VOICE: "off",
          ...(ctx.model ? { PI_MODEL: ctx.model.provider + "/" + ctx.model.id, REVIEW_MODEL: "" } : {}),
        },
      });
      if (phases.get(key) !== pending) return;
      update(key, { stage: result.ok ? "finished" : "failed", symbol: brief.symbol });
      const report = result.stdout.trim() ? JSON.parse(result.stdout) : undefined;
      if (result.ok) publish(key, report?.voice);
      ctx.ui.notify(
        [report?.text, result.ok ? "" : result.stderr.trim() || "评估未完成"].filter(Boolean).join("\n"),
        result.ok ? "info" : "error",
      );
    },
  }, "atw-review");
}
