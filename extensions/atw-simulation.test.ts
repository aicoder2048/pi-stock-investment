import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAtwSimulation } from "./atw-simulation";

const signal = { id: "fixture-signal-1", scenario: "offline smoke test" };
const decision = { kind: "simulated", signalId: signal.id, outcome: "no-action" } as const;

function withTestStore(test: (directory: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), "atw-simulation-"));
  try {
    test(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function runInNewProcess(directory: string, mode: "pause" | "run"): ReturnType<typeof runAtwSimulation> {
  const moduleUrl = new URL("./atw-simulation.ts", import.meta.url).href;
  const script = `
    import { runAtwSimulation } from ${JSON.stringify(moduleUrl)};
    const [directory, mode] = process.argv.slice(-2);
    console.log(JSON.stringify(runAtwSimulation(directory, ${JSON.stringify(signal)}, {
      stopAfterSignal: mode === "pause",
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

function readStoredRuns(directory: string) {
  const db = new Database(join(directory, "atw-simulation.sqlite"), { readonly: true });
  try {
    return db.query("SELECT signal_id AS id, scenario, outcome FROM simulated_runs").all();
  } finally {
    db.close();
  }
}

test("ATW runs a fixed signal through to one persisted offline decision", () => {
  withTestStore((directory) => {
    expect(runAtwSimulation(directory, signal)).toEqual({
      status: "completed", stepsCompleted: ["signal", "decision"], decision,
    });
    expect(readStoredRuns(directory)).toEqual([{ ...signal, outcome: "no-action" }]);
  });
});

test("ATW resumes after the checkpoint process exits and reuses the decision on replay", () => {
  withTestStore((directory) => {
    expect(runInNewProcess(directory, "pause")).toEqual({
      status: "paused", stepsCompleted: ["signal"], decision: null,
    });
    expect(readStoredRuns(directory)).toEqual([{ ...signal, outcome: null }]);

    expect(runInNewProcess(directory, "run")).toEqual({
      status: "completed", stepsCompleted: ["decision"], decision,
    });
    expect(runInNewProcess(directory, "run")).toEqual({
      status: "completed", stepsCompleted: [], decision,
    });
    expect(readStoredRuns(directory)).toEqual([{ ...signal, outcome: "no-action" }]);
  });
});

test("ATW does not overwrite a checkpoint when different input reuses a signal ID", () => {
  withTestStore((directory) => {
    runAtwSimulation(directory, signal, { stopAfterSignal: true });
    expect(() => runAtwSimulation(directory, { ...signal, scenario: "different fixture" })).toThrow("different scenario");
    expect(readStoredRuns(directory)).toEqual([{ ...signal, outcome: null }]);
  });
});
