import type { DailyPlan } from "./backtest";
export interface Snapshot {
  asOf: string; // ISO UTC
  validUntil: string;
  day: string; // exchange session YYYY-MM-DD
  close: number;
  benchmarkClose: number;
  runtimeHash?: string;
  portfolioHash: string | null;
  policy: { currency: string; maxRisk: number; sides: ("long" | "short")[] };
}
export interface Submission {
  handoff?: import("./handoff").Handoff;
  requestId: string;
  review?: { intraday: boolean; alert?: true; context?: string };
  backtest?: DailyPlan;
  symbol: string;
  question: string;
  model: string;
  direction: "long" | "short" | null;
  benchmark: string;
  rules: { below?: number; above?: number; date?: string; expires: string }[];
  snapshot: Snapshot;
}
export interface Market {
  sessions: string[];
  closes: Record<string, Record<string, number>>; // symbol -> day -> close
  revision: string;
}
export interface WatchUpdate {
  change: string;
  impact: string;
  evidence: string;
  counter: string;
  next: string;
}
export type Outcome =
  | { kind: "no_proposal"; missing: string; update?: WatchUpdate }
  | {
      kind: "decision";
      action: "approve" | "defer" | "reject";
      quantity: number;
      reason: string;
      [key: string]: unknown;
    };
export type Step = <T>(key: string, work: () => Promise<T>) => Promise<T>;
export type Assess = (input: Submission, step: Step, context: string) => Promise<Outcome>;
