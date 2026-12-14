import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { VoiceItem } from "./voice-item";

export type VoiceMode = "decision" | "brief" | "full" | "changes" | "all" | "off";
export type VoiceEngine = "local" | "edge";

export function initialMode(): VoiceMode {
  const mode = process.env.COMMITTEE_VOICE;
  if (mode === undefined) return "brief";
  if (mode === "on" || mode === "decision") return "decision";
  if (mode === "brief" || mode === "full" || mode === "changes" || mode === "all") return mode;
  return "off";
}

export function initialEngine(): VoiceEngine {
  return process.env.COMMITTEE_VOICE_ENGINE === "edge" ? "edge" : "local";
}

export function voiceName(engine: VoiceEngine): string {
  return engine === "edge"
    ? process.env.COMMITTEE_VOICE_NAME || "zh-CN-XiaoxiaoNeural"
    : process.env.COMMITTEE_VOICE_LOCAL_NAME || "Tingting";
}

export function selectSpeech(item: VoiceItem, mode: VoiceMode): string {
  switch (mode) {
    case "off":
      return "";
    case "decision":
      return item.kind === "decision" ? item.full : "";
    case "changes":
      return item.kind === "alert" || (item.kind === "decision" && item.changed) ? item.brief : "";
    case "all":
      return item.kind === "decision" ? item.full : item.brief;
    case "brief":
    case "full":
      return item.kind === "answer" ? "" : item[mode];
  }
}

const run = promisify(execFile);

async function speak(text: string, engine: VoiceEngine, signal: AbortSignal) {
  const dir = mkdtempSync(join(tmpdir(), "committee-voice-"));
  try {
    const file = join(dir, "speech.txt");
    const voice = voiceName(engine);
    const options = { signal, timeout: 300_000, killSignal: "SIGKILL" as const };
    writeFileSync(file, text, { mode: 0o600 });
    if (engine === "edge") {
      const audio = join(dir, "speech.mp3");
      await run("edge-tts", ["--voice", voice, "--file", file, "--write-media", audio], { ...options, timeout: 30_000 });
      if (!signal.aborted) await run("afplay", [audio], options);
    } else {
      await run("say", ["-v", voice, "-f", file], options);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function createPlayer(warn: (msg: string) => void) {
  let active: AbortController | undefined;

  function stop() {
    active?.abort();
  }

  async function play(text: string, engine: VoiceEngine): Promise<void> {
    if (process.platform !== "darwin" || !text.trim()) return;
    stop();
    const current = new AbortController();
    active = current;
    try {
      await speak(text, engine, current.signal);
    } catch {
      if (!current.signal.aborted) {
        warn(engine === "edge" ? "语音播报失败，请检查 edge-tts 和 afplay。" : "本地语音播报失败，请检查 say 和系统语音设置。");
      }
    } finally {
      if (active === current) active = undefined;
    }
  }

  return { play, stop };
}

export async function announceVoice(item: VoiceItem): Promise<void> {
  await createPlayer(console.error).play(selectSpeech(item, initialMode()), initialEngine());
}
