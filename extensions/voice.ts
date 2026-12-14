import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { completeArgs, registerAtwCommand } from "./lib/atw-command";
import { createPlayer, initialMode, initialEngine, selectSpeech, voiceName, type VoiceMode } from "./lib/playback";
import { cleanSpeech } from "./lib/speech";
import { voiceEvent, type VoiceEvent, type VoiceItem } from "./lib/voice-item";

const MAX_CHARS = 350;

function withoutCode(text: string) {
  let code = false;
  return text.split("\n").filter(line => {
    if (!/^\s*(?:```|~~~)/.test(line)) return !code;
    code = !code;
    return false;
  }).join("\n");
}

/** The markdown section that starts with a "## <title>" line, without the heading. */
function section(text: string, title: string): string {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => l.replace(/^#{1,3}\s+/, "").startsWith(title) && l.startsWith("#"));
  if (at < 0) return "";
  // Keep anything written on the heading line after the title, e.g. "## 投委会决议：现在不抄底，先观望".
  const rest = lines[at].slice(lines[at].indexOf(title) + title.length).replace(/^[\s：:—–-]+/, "").trim();
  const out: string[] = rest ? [rest] : [];
  for (const l of lines.slice(at + 1)) {
    if (/^#{1,3}\s/.test(l)) break;
    out.push(l);
  }
  return out.join("\n");
}

/** Markdown → plain sentences for speech; tables, code fences and quotes are dropped. */
export function plain(md: string): string {
  return md
    .split("\n")
    .filter((l) => !/^\s*\|/.test(l) && !/^\s*```/.test(l) && !/^\s*>/.test(l) && !/^\s*-{3,}\s*$/.test(l))
    .map((l) =>
      l
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1") // links → text
        .replace(/[*_`#]/g, "")
        .replace(/^\s*(?:[-•]|\d+[.)、])\s*/, "")
        .replace(/[—–]{1,2}/g, "，")
        .replace(/→/g, "，然后")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter(Boolean)
    .map((l) => (/[。！？；.!?;：:]$/.test(l) ? l : l + "。"))
    .join("\n");
}

/** What to say for a final answer, or "" when it is not a committee decision. */
export function speechText(answer: string): string {
  answer = withoutCode(answer);
  if (!/^(?:#{1,3}\s+|\*\*)?投委会决议(?:[（(]更新[）)])?(?:[：:\s*]|$)/m.test(answer)) return "";
  let decision = section(answer, "投委会决议");
  if (!decision.trim()) {
    const line = answer.split(/\n\s*\n/).find((p) => /^(?:\*\*)?投委会决议[：:]/.test(p));
    decision = line?.replace(/^[*]*投委会决议[：:]\**\s*/, "") ?? "";
  }
  if (!decision.trim() || /(?:未|没有|无法|暂不)(?:形成|作出|做出|产生|生成)(?:新的?)?(?:投委会)?决议/.test(decision)) return "";
  const plan = section(answer, "执行计划")
    .split("\n")
    .filter((l) => /^\s*(?:[-•]|\d+[.)、])\s/.test(l))
    .slice(0, 4)
    .join("\n");
  const brief = (md: string) => plain(md).replace(/（[^）]*）|\([^)]*\)/g, "");
  const updated = /投委会决议[（(]更新[）)]/.test(answer);
  let text = (updated ? "投委会决议更新。\n" : "投委会决议。\n") + brief(decision) + (plan ? "\n执行计划。\n" + brief(plan) : "");
  if (text.length > MAX_CHARS) text = text.slice(0, MAX_CHARS).replace(/[^。！？；\n]*$/, "") + "\n完整内容请看屏幕。";
  return text;
}

/** For "/atw:voice all": the decision if there is one, otherwise the first paragraph (about 100 characters). */
export function anyAnswerText(answer: string): string {
  const decision = speechText(answer);
  if (decision) return decision;
  const first = withoutCode(answer)
    .replace(/^#{1,6}\s+.*$/gm, "")
    .split(/\n\s*\n/)
    .map(cleanSpeech)
    .find(Boolean);
  if (!first) return "";
  if (first.length <= 120) return first;
  const cut = first.slice(0, 120).replace(/[^。！？；]*$/, "");
  return (cut || first.slice(0, 100) + "……") + "\n详细内容请看屏幕。";
}

/** Final assistant text of a finished run, or "" if it ended with an error / was aborted. */
export function finalAnswer(messages: any[]): string {
  const last = [...(messages ?? [])].reverse().find((m) => m?.role === "assistant");
  if (!last || last.stopReason === "error" || last.stopReason === "aborted") return "";
  return (last.content ?? [])
    .filter((c: any) => c?.type === "text")
    .map((c: any) => c.text)
    .join("\n");
}

const modes: Record<VoiceMode, string> = {
  brief: "研究与评估摘要",
  full: "详细研究与评估",
  decision: "只播正式决议",
  changes: "只播决议变化和风险提醒",
  all: "研究摘要、正式决议和普通答复",
  off: "关闭",
};

export default function voiceExtension(pi: ExtensionAPI, makePlayer = createPlayer) {
  let mode = initialMode();
  let engine = initialEngine();
  let session: string | undefined;
  let ui: ExtensionContext["ui"] | undefined;
  let latest: VoiceItem | undefined;
  let pending: VoiceItem | undefined;
  let turn: "idle" | "answering" | "research" = "idle";
  const player = makePlayer(message => ui?.notify(
    engine === "edge" ? message + " 可用 /atw:voice local 切回 Mac 本地语音。" : message, "warning",
  ));
  const play = (item: VoiceItem) => {
    const text = selectSpeech(item, mode);
    if (text) void player.play(text, engine);
  };

  function reset() {
    player.stop();
    latest = pending = ui = session = undefined;
    turn = "idle";
  }
  pi.on("session_start", async (_event, ctx) => {
    reset();
    mode = initialMode();
    engine = initialEngine();
    if (!ctx.hasUI) return;
    session = ctx.sessionManager.getSessionId();
    ui = ctx.ui;
    const voice = engine === "edge" ? "微软在线语音，播报文字会发送给微软" : "Mac 本地语音";
    const setting = mode === "off" ? "已关闭" : modes[mode] + " · " + voice + " " + voiceName(engine);
    if (process.platform === "darwin") ui.notify("语音 · " + setting + " · /atw:voice status", "info");
  });
  pi.on("session_shutdown", async () => reset());
  pi.on("agent_start", async (_event, ctx) => {
    if (!ui || ctx.sessionManager.getSessionId() !== session) return;
    player.stop();
    pending = undefined;
    turn = "answering";
  });
  pi.on("tool_execution_start", async (event, ctx) => {
    if (event.toolName === "atw_context" && turn !== "idle" && ctx.sessionManager.getSessionId() === session) turn = "research";
  });
  pi.events?.on(voiceEvent, (data) => {
    const { sessionId, item } = data as VoiceEvent;
    if (!ui || sessionId !== session) return;
    latest = item;
    if (turn !== "idle") pending = item;
    else play(item);
  });
  pi.on("agent_end", async (event, ctx) => {
    if (!ui || ctx.sessionManager.getSessionId() !== session) return;
    if (turn === "research" && !pending && (mode === "brief" || mode === "full")) {
      ui.notify("本轮没有保存简报，未播报。/atw:voice test 可试听。", "info");
    }
    turn = "idle";
    const item = pending;
    pending = undefined;
    const answer = finalAnswer(event.messages);
    if (!answer) return;
    if (item) play(item);
    else if (mode === "all") {
      const text = anyAnswerText(answer);
      if (text) void player.play(text, engine);
    }
  });

  const usage = "/atw:voice brief | full | decision | changes | all | off | test | replay | local | edge | status";
  registerAtwCommand(pi, "voice", {
    description: "语音简报 · " + usage,
    getArgumentCompletions: completeArgs([...Object.keys(modes), "test", "replay", "local", "edge", "status", "on"]),
    handler: async (args, ctx) => {
      const cmd = args.trim() || "status";
      if (cmd === "replay" || cmd === "test") {
        if (mode === "off") return ctx.ui.notify("语音已关闭，请先用 /atw:voice brief 开启。", "info");
        if (cmd === "test") {
          if (process.platform !== "darwin") return ctx.ui.notify("语音播报目前仅支持 macOS。", "warning");
          const source = engine === "edge" ? "微软 Edge 在线语音" : "Mac 本地语音";
          ctx.ui.notify(`正在试听 · ${source} ${voiceName(engine)}`, "info");
          void player.play("你好，这是圆桌派的语音测试。", engine);
          return;
        }
        if (!latest) return ctx.ui.notify("本会话暂无可重播的研究或评估。", "info");
        void player.play(mode === "full" || mode === "decision" ? latest.full : latest.brief, engine);
        return;
      }
      if (cmd === "local" || cmd === "edge") {
        if (cmd === "edge" && engine !== "edge" && !await ctx.ui.confirm(
          "启用 Microsoft Edge 在线语音？", "播报文字可能包含仓位和价格，会发送到微软。取消将保留本地语音。"
        )) return;
        player.stop();
        engine = cmd;
      } else if (cmd === "on" || Object.hasOwn(modes, cmd)) {
        player.stop();
        mode = cmd === "on" ? "decision" : cmd as VoiceMode;
      } else if (cmd !== "status") return ctx.ui.notify(usage, "error");
      ctx.ui.notify(
        `语音播报：${modes[mode]}（本次 Pi 会话）\n` +
        `声音：${voiceName(engine)} · ${engine === "local" ? "macOS 本地合成" : "在线合成，播报文字会发送到微软"}\n${usage}`,
        "info",
      );
    },
  });
}
