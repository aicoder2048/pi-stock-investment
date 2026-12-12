import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAtwSimulation } from "./atw-simulation";

const signal = { id: "fixture-signal-1", scenario: "offline smoke test" };
const research = { signalId: signal.id, summary: "Fixed offline fixture: no external data used." };
const decision = { kind: "simulated", signalId: signal.id, outcome: "no-action" } as const;

function withTestStore(test: (directory: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), "atw-simulation-"));
  try {
    test(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function runInNewProcess(directory: string, mode: "pause-signal" | "pause-research" | "run"): ReturnType<typeof runAtwSimulation> {
  const moduleUrl = new URL("./atw-simulation.ts", import.meta.url).href;
  const script = `
    import { runAtwSimulation } from ${JSON.stringify(moduleUrl)};
    const [directory, mode] = process.argv.slice(-2);
    console.log(JSON.stringify(runAtwSimulation(directory, ${JSON.stringify(signal)}, {
      stopAfterSignal: mode === "pause-signal",
      stopAfterResearch: mode === "pause-research",
    })));
  `;
  const child = spawnSync(process.execPath, ["--no-env-file", "-e", script, directory, mode], {
    cwd: directory,
    encoding: "utf8",
    env: { COMMITTEE_VOICE: "off", COMMITTEE_NOTIFY: "off" },
    timeout: 5_000,
  });
  if (child.status !== 0) throw new Error(`Simulation process failed: ${child.error?.message ?? child.stderr}`);
  return JSON.parse(child.stdout);
}

function readStoredState(directory: string) {
  const db = new Database(join(directory, "atw-simulation.sqlite"), { readonly: true });
  try {
    return {
      runs: db.query("SELECT signal_id AS id, scenario, outcome FROM simulated_runs").all(),
      research: db.query("SELECT signal_id AS signalId, summary FROM simulated_research").all(),
    };
  } finally {
    db.close();
  }
}

test("ATW runs a fixed signal through to one persisted offline decision", () => {
  withTestStore((directory) => {
    expect(runAtwSimulation(directory, signal)).toEqual({
      status: "completed", stepsCompleted: ["signal", "research", "decision"], decision,
    });
    expect(readStoredState(directory)).toEqual({
      runs: [{ ...signal, outcome: "no-action" }], research: [research],
    });
  });
});

test("ATW resumes after the signal checkpoint", () => {
  withTestStore((directory) => {
    expect(runInNewProcess(directory, "pause-signal")).toEqual({
      status: "paused", stepsCompleted: ["signal"], decision: null,
    });
    expect(readStoredState(directory)).toEqual({
      runs: [{ ...signal, outcome: null }], research: [],
    });

    expect(runInNewProcess(directory, "run")).toEqual({
      status: "completed", stepsCompleted: ["research", "decision"], decision,
    });
    expect(runInNewProcess(directory, "run")).toEqual({
      status: "completed", stepsCompleted: [], decision,
    });
    expect(readStoredState(directory)).toEqual({
      runs: [{ ...signal, outcome: "no-action" }], research: [research],
    });
  });
});

test("ATW resumes in a new process after research and keeps one of each record on replay", () => {
  withTestStore((directory) => {
    expect(runInNewProcess(directory, "pause-research")).toEqual({
      status: "paused", stepsCompleted: ["signal", "research"], decision: null,
    });
    expect(readStoredState(directory)).toEqual({
      runs: [{ ...signal, outcome: null }], research: [research],
    });

    expect(runInNewProcess(directory, "run")).toEqual({
      status: "completed", stepsCompleted: ["decision"], decision,
    });
    expect(runInNewProcess(directory, "run")).toEqual({
      status: "completed", stepsCompleted: [], decision,
    });
    expect(readStoredState(directory)).toEqual({
      runs: [{ ...signal, outcome: "no-action" }], research: [research],
    });
  });
});

test("ATW cannot save a decision if saving research fails", () => {
  withTestStore((directory) => {
    runAtwSimulation(directory, signal, { stopAfterSignal: true });
    const db = new Database(join(directory, "atw-simulation.sqlite"));
    try {
      db.exec(`CREATE TRIGGER reject_research BEFORE INSERT ON simulated_research
        BEGIN SELECT RAISE(ABORT, 'test research write failure'); END`);
    } finally {
      db.close();
    }

    expect(() => runAtwSimulation(directory, signal)).toThrow("test research write failure");
    expect(readStoredState(directory)).toEqual({
      runs: [{ ...signal, outcome: null }], research: [],
    });
  });
});

test("ATW does not overwrite a checkpoint when different input reuses a signal ID", () => {
  withTestStore((directory) => {
    runAtwSimulation(directory, signal, { stopAfterSignal: true });
    expect(() => runAtwSimulation(directory, { ...signal, scenario: "different fixture" })).toThrow("different scenario");
    expect(readStoredState(directory)).toEqual({
      runs: [{ ...signal, outcome: null }], research: [],
    });
  });
});
