import { Database } from "bun:sqlite";
import { join } from "node:path";

export interface SimulatedSignal {
  id: string;
  scenario: string;
}

interface SimulatedDecision {
  kind: "simulated";
  signalId: string;
  outcome: "no-action";
}

type Step = "signal" | "decision";
type SimulationResult = { stepsCompleted: Step[] } & (
  | { status: "paused"; decision: null }
  | { status: "completed"; decision: SimulatedDecision }
);

/** Offline ATW slice. The caller supplies an isolated test directory; there is no production store. */
export function runAtwSimulation(
  testDirectory: string,
  signal: SimulatedSignal,
  { stopAfterSignal = false }: { stopAfterSignal?: boolean } = {},
): SimulationResult {
  if (!testDirectory) throw new Error("An isolated ATW test directory is required");
  const db = new Database(join(testDirectory, "atw-simulation.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec(`CREATE TABLE IF NOT EXISTS simulated_runs (
      signal_id TEXT PRIMARY KEY NOT NULL CHECK (length(signal_id) > 0),
      scenario TEXT NOT NULL,
      outcome TEXT CHECK (outcome = 'no-action')
    )`);
    const load = db.query<{ scenario: string; outcome: SimulatedDecision["outcome"] | null }, [string]>(
      "SELECT scenario, outcome FROM simulated_runs WHERE signal_id = ?",
    );
    const stepsCompleted: Step[] = [];

    // Commit the signal independently so it can be resumed even without a decision.
    let checkpoint = load.get(signal.id);
    if (!checkpoint) {
      const inserted = db.query(`INSERT INTO simulated_runs (signal_id, scenario) VALUES (?, ?)
        ON CONFLICT(signal_id) DO NOTHING`).run(signal.id, signal.scenario);
      if (inserted.changes) stepsCompleted.push("signal");
      checkpoint = load.get(signal.id);
    }
    if (!checkpoint) throw new Error("ATW signal checkpoint is missing");
    if (checkpoint.scenario !== signal.scenario) throw new Error("ATW signal ID already has a different scenario");
    if (checkpoint.outcome === null && stopAfterSignal) {
      return { status: "paused", stepsCompleted, decision: null };
    }

    let outcome = checkpoint.outcome;
    if (outcome === null) {
      // Record the fixture outcome only once, even if two runs reach this step.
      const completed = db.query(`UPDATE simulated_runs SET outcome = 'no-action'
        WHERE signal_id = ? AND outcome IS NULL`).run(signal.id);
      if (completed.changes) stepsCompleted.push("decision");
      outcome = load.get(signal.id)?.outcome ?? null;
    }
    if (outcome === null) throw new Error("ATW simulated decision is missing");
    return { status: "completed", stepsCompleted, decision: { kind: "simulated", signalId: signal.id, outcome } };
  } finally {
    db.close();
  }
}
