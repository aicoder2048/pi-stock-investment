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

const FIXTURE_RESEARCH_SUMMARY = "Fixed offline fixture: no external data used.";

type Step = "signal" | "research" | "decision";
type SimulationResult = { stepsCompleted: Step[] } & (
  | { status: "paused"; decision: null }
  | { status: "completed"; decision: SimulatedDecision }
);

/** Offline ATW slice. The caller supplies an isolated test directory; there is no production store. */
export function runAtwSimulation(
  testDirectory: string,
  signal: SimulatedSignal,
  { stopAfterSignal = false, stopAfterResearch = false }: {
    stopAfterSignal?: boolean;
    stopAfterResearch?: boolean;
  } = {},
): SimulationResult {
  if (!testDirectory) throw new Error("An isolated ATW test directory is required");
  const db = new Database(join(testDirectory, "atw-simulation.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(`CREATE TABLE IF NOT EXISTS simulated_runs (
      signal_id TEXT PRIMARY KEY NOT NULL CHECK (length(signal_id) > 0),
      scenario TEXT NOT NULL,
      outcome TEXT CHECK (outcome = 'no-action')
    )`);
    db.exec(`CREATE TABLE IF NOT EXISTS simulated_research (
      signal_id TEXT PRIMARY KEY NOT NULL REFERENCES simulated_runs(signal_id),
      summary TEXT NOT NULL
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

    // Commit research in its own statement, before the decision can be recorded.
    const savedResearch = db.query<{ summary: string }, [string]>(
      "SELECT summary FROM simulated_research WHERE signal_id = ?",
    );
    if (!savedResearch.get(signal.id)) {
      const inserted = db.query(`INSERT INTO simulated_research (signal_id, summary) VALUES (?, ?)
        ON CONFLICT(signal_id) DO NOTHING`).run(signal.id, FIXTURE_RESEARCH_SUMMARY);
      if (inserted.changes) stepsCompleted.push("research");
    }
    if (checkpoint.outcome === null && stopAfterResearch) {
      return { status: "paused", stepsCompleted, decision: null };
    }

    let outcome = checkpoint.outcome;
    if (outcome === null) {
      // Record the fixture outcome only once, even if two runs reach this step.
      const completed = db.query(`UPDATE simulated_runs SET outcome = 'no-action'
        WHERE signal_id = ? AND outcome IS NULL AND EXISTS (
          SELECT 1 FROM simulated_research WHERE signal_id = simulated_runs.signal_id
        )`).run(signal.id);
      if (completed.changes) stepsCompleted.push("decision");
      outcome = load.get(signal.id)?.outcome ?? null;
    }
    if (outcome === null) throw new Error("ATW simulated decision is missing");
    return { status: "completed", stepsCompleted, decision: { kind: "simulated", signalId: signal.id, outcome } };
  } finally {
    db.close();
  }
}
