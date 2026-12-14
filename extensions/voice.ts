/**
 * voice.ts — pi extension: reads the investment committee's decision aloud.
 *
 * After the portfolio manager answers, if the answer contains "投委会决议", the decision line,
 * the confidence and the first 4 points of the execution plan (asides in brackets dropped,
 * at most 350 characters) are spoken with Microsoft Edge TTS
 * (female voice zh-CN-XiaoxiaoNeural) and played with afplay (macOS).
 * Tables, markdown and long sections are left out.
 *
 * Modes (per session): /atw:voice on = decisions only (default, includes "投委会决议（更新）" in
 * follow-ups), /atw:voice all = every answer (decision, else the first paragraph), /atw:voice off.
 * COMMITTEE_VOICE=all|off sets the starting mode;
 * COMMITTEE_VOICE_NAME picks another edge-tts voice.
 *
 * The text goes to Microsoft's TTS service. It is passed to edge-tts as a file in an args
 * array, never through a shell. Does nothing without an interactive UI.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAtwCommand } from "./lib/atw-command";

export const DEFAULT_VOICE = "zh-CN-XiaoxiaoNeural";
const MAX_CHARS = 350;

/** The markdown section that starts with a "## <title>" line, without the heading. */
function section(text: string, title: string): string {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => /^#{1,3}\s/.test(l) && l.includes(title));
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
  // Normally a "## 投委会决议" section; some models write it inline, so fall back to the
  // paragraph that mentions it.
  let decision = section(answer, "投委会决议");
  if (!decision.trim()) {
    const paras = answer.split(/\n\s*\n/);
    decision = (paras.find((p) => p.includes("投委会决议")) ?? "").replace(/^[\s*#]*投委会决议[：:]?\**\s*/, "");
  }
  if (!decision.trim()) return "";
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
  const first = plain(answer.split(/\n\s*\n/).find((p) => plain(p).trim()) ?? "").replace(/（[^）]*）|\([^)]*\)/g, "");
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

export default function voiceExtension(pi: ExtensionAPI) {
  type Mode = "decision" | "all" | "off";
  const MODE_NAME: Record<Mode, string> = { decision: "只播报投委会决议（默认）", all: "播报每个答复（有决议读决议，否则读第一段）", off: "关闭" };
  const envMode = process.env.COMMITTEE_VOICE;
  let mode: Mode = envMode === "off" || envMode === "all" ? envMode : "decision";
  const voice = process.env.COMMITTEE_VOICE_NAME || DEFAULT_VOICE;
  let ui: any;
  let warned = false;
  let procs: ChildProcess[] = [];
  let generation = 0;

  const stop = () => {
    generation++;
    for (const p of procs) p.kill("SIGTERM");
    procs = [];
  };

  const run = (cmd: string, args: string[]) =>
    new Promise<void>((done, fail) => {
      const p = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
      procs.push(p);
      let err = "";
      p.stderr?.on("data", (d) => (err += d));
      p.on("error", fail);
      p.on("close", (code, sig) => {
        procs = procs.filter((x) => x !== p);
        if (code === 0) done();
        else fail(new Error(sig ? `被中止（${sig}）` : err.trim().split("\n").pop() || `${cmd} 退出码 ${code}`));
      });
    });

  const speak = async (text: string) => {
    stop();
    const mine = generation;
    const dir = mkdtempSync(join(tmpdir(), "committee-voice-"));
    const txt = join(dir, "decision.txt");
    const mp3 = join(dir, "decision.mp3");
    writeFileSync(txt, text);
    try {
      await run("edge-tts", ["--voice", voice, "--file", txt, "--write-media", mp3]);
      if (mine !== generation) return; // stopped or superseded while generating
      await run("afplay", [mp3]);
    } catch (e) {
      if (mine !== generation || warned) return;
      warned = true; // one notice per session, never an error that breaks the session
      const msg = (e as NodeJS.ErrnoException).code === "ENOENT" ? "没找到 edge-tts 或 afplay（安装：uv tool install edge-tts）" : (e as Error).message;
      ui?.notify(`语音播报失败：${msg}。/atw:voice off 可关闭播报`, "warning");
    }
  };

  pi.on("session_start", async (_e, ctx) => {
    if (ctx.hasUI) ui = ctx.ui;
  });
  pi.on("agent_start", async () => stop());
  pi.on("session_shutdown", async () => stop());
  pi.on("agent_end", async (e: any) => {
    if (!ui || mode === "off" || process.platform !== "darwin") return;
    const answer = finalAnswer(e.messages);
    const text = mode === "all" ? anyAnswerText(answer) : speechText(answer);
    if (text) void speak(text); // never block the session on playback
  });

  registerAtwCommand(pi, "voice", {
    description: "语音播报：/atw:voice on（只播决议）| all（每个答复）| off | status",
    getArgumentCompletions: (prefix: string) => ["on", "all", "off", "status"].filter((x) => x.startsWith(prefix)).map((x) => ({ value: x, label: x })),
    handler: async (args, ctx) => {
      const cmd = (args ?? "").trim() || "status";
      if (cmd === "on") mode = "decision";
      else if (cmd === "all") mode = "all";
      else if (cmd === "off") {
        mode = "off";
        stop();
      } else if (cmd !== "status") return ctx.ui.notify("用法：/atw:voice on | all | off | status", "error");
      ctx.ui.notify(
        `语音播报：${MODE_NAME[mode]}（只对本次会话有效；COMMITTEE_VOICE=all 或 off 可改启动时的默认）\n` +
          `声音：${voice}（Microsoft Edge TTS，文字会发送到微软的语音服务）\n` +
          `决议播报内容：投委会决议（含更新）、信心和执行计划前 4 条（括号里的补充说明不读，最多约 350 字）；表格不读。`,
        "info",
      );
    },
  });
}
