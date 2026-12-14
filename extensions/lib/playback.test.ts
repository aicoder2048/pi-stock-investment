import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { announceVoice, createPlayer, initialEngine, initialMode, selectSpeech, type VoiceMode, voiceName } from "./playback";
import type { VoiceItem } from "./voice-item";

const decision: VoiceItem = { kind: "decision", brief: "摘要", full: "决议和计划" };

test("modes select only the requested kinds and level of detail", () => {
  const items: VoiceItem[] = [
    decision,
    { ...decision, changed: false },
    { ...decision, changed: true },
    { kind: "alert", brief: "提醒", full: "风险提醒" },
    { kind: "research", brief: "研究", full: "研究内容", changed: true },
    { kind: "answer", brief: "开头", full: "普通答复" },
  ];
  const read = (mode: VoiceMode) => items.map((item) => selectSpeech(item, mode));
  expect(read("decision")).toEqual(["决议和计划", "决议和计划", "决议和计划", "", "", ""]);
  expect(read("changes")).toEqual(["", "", "摘要", "提醒", "", ""]);
  expect(read("brief")).toEqual(["摘要", "摘要", "摘要", "提醒", "研究", ""]);
  expect(read("full")).toEqual(["决议和计划", "决议和计划", "决议和计划", "风险提醒", "研究内容", ""]);
  expect(read("all")).toEqual(["决议和计划", "决议和计划", "决议和计划", "提醒", "研究", "开头"]);
  expect(read("off")).toEqual(["", "", "", "", "", ""]);
});

const keys = ["COMMITTEE_VOICE", "COMMITTEE_VOICE_ENGINE", "COMMITTEE_VOICE_NAME", "COMMITTEE_VOICE_LOCAL_NAME", "PATH", "TMPDIR"];
const saved = new Map<string, string>();

beforeEach(() => {
  for (const key of keys) {
    const value = process.env[key];
    if (value !== undefined) saved.set(key, value);
    if (key.startsWith("COMMITTEE_")) delete process.env[key];
  }
});

afterEach(() => {
  for (const key of keys) delete process.env[key];
  for (const [key, value] of saved) process.env[key] = value;
  saved.clear();
});

test("mode defaults to brief for research and decisions, accepts on and fails closed on typos", () => {
  expect(initialMode()).toBe("brief");
  expect(selectSpeech({ kind: "research", brief: "判断", full: "全文" }, initialMode())).toBe("判断");
  expect(selectSpeech(decision, initialMode())).toBe("摘要");
  process.env.COMMITTEE_VOICE = "on";
  expect(initialMode()).toBe("decision");
  for (const mode of ["brief", "full", "all", "decision", "changes", "off"] as const) {
    process.env.COMMITTEE_VOICE = mode;
    expect(initialMode()).toBe(mode);
  }
  process.env.COMMITTEE_VOICE = "of";
  expect(initialMode()).toBe("off");
});

test("only explicit Edge opt-in sends speech to the cloud", () => {
  expect(initialEngine()).toBe("local");
  expect(voiceName("local")).toBe("Tingting");
  expect(voiceName("edge")).toBe("zh-CN-XiaoxiaoNeural");
  process.env.COMMITTEE_VOICE_NAME = "EdgeVoice";
  process.env.COMMITTEE_VOICE_ENGINE = "unknown";
  expect(initialEngine()).toBe("local");
  expect(voiceName(initialEngine())).toBe("Tingting");
  process.env.COMMITTEE_VOICE_LOCAL_NAME = "Local Voice";
  expect(voiceName(initialEngine())).toBe("Local Voice");
  process.env.COMMITTEE_VOICE_ENGINE = "edge";
  expect(initialEngine()).toBe("edge");
  expect(voiceName(initialEngine())).toBe("EdgeVoice");
});

describe.skipIf(process.platform !== "darwin")("macOS voice commands", () => {
  let root: string;
  let log: string;
  let scratch: string;
  function command(name: string, body: string) {
    writeFileSync(join(root, name), `#!/bin/sh\necho ${name} "$@" >> "$PATH/log"\n${body}\n`, { mode: 0o700 });
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "voice-test-"));
    log = join(root, "log");
    scratch = join(root, "scratch");
    mkdirSync(scratch);
    process.env.PATH = root;
    process.env.TMPDIR = scratch;
    command("say", '/bin/cat "$4" >> "$PATH/log"');
    command("edge-tts", '/bin/cp "$4" "$6"');
    command("afplay", '/bin/cat "$1" >> "$PATH/log"');
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("CLI waits for local playback and keeps speech out of the argument list", async () => {
    await announceVoice({ ...decision, kind: "answer" });
    expect(existsSync(log)).toBe(false);
    await announceVoice(decision);
    const lines = readFileSync(log, "utf8").split("\n");
    expect(lines[0]).toMatch(/^say -v Tingting -f /);
    expect(lines[0]).not.toContain(decision.brief);
    expect(lines.slice(1)).toEqual([decision.brief]);
    expect(readdirSync(scratch)).toEqual([]);
  });

  test("explicit Edge playback uses the configured voice and removes text and audio", async () => {
    process.env.COMMITTEE_VOICE = "brief";
    process.env.COMMITTEE_VOICE_ENGINE = "edge";
    process.env.COMMITTEE_VOICE_NAME = "CustomVoice";
    await announceVoice(decision);
    const lines = readFileSync(log, "utf8").split("\n");
    expect(lines[0]).toMatch(/^edge-tts --voice CustomVoice --file .+ --write-media /);
    expect(lines[0]).not.toContain(decision.brief);
    expect(lines[1]).toMatch(/^afplay /);
    expect(lines.slice(2)).toEqual([decision.brief]);
    expect(readdirSync(scratch)).toEqual([]);
  });

  test("local failure warns without leaking speech or falling back to Edge", async () => {
    command("say", '/bin/cat "$4" >&2; exit 1');
    const warnings: string[] = [];
    await createPlayer((msg) => warnings.push(msg)).play(decision.full, "local");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("say");
    expect(warnings[0]).not.toContain(decision.full);
    expect(readFileSync(log, "utf8")).not.toContain("edge-tts");
    expect(readdirSync(scratch)).toEqual([]);
  });

  test("stop and a newer play both cancel synthesis without a stale afplay or warning", async () => {
    command("edge-tts", "exec /bin/sleep 10");
    const warnings: string[] = [];
    const player = createPlayer((msg) => warnings.push(msg));
    const first = player.play("旧", "edge");
    player.stop();
    await first;
    const second = player.play("旧", "edge");
    await Promise.all([second, player.play("新", "local")]);
    const calls = readFileSync(log, "utf8");
    expect(calls).toContain("新");
    expect(calls).not.toContain("afplay");
    expect(warnings).toEqual([]);
    expect(readdirSync(scratch)).toEqual([]);
  });
});
