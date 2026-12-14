import { lastClosedDate } from "../market-data";
import { attributionReport, type Board } from "./queries";

export type Feedback = {
  decisionId: string;
  horizon: 5 | 20;
  revision: string;
  reviewedAt: string;
  check: string;
};

function utc(value: string | null) {
  if (typeof value !== "string") return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value.replace(/(T\d\d:\d\d:\d\d)Z$/, "$1.000Z") ? ms : NaN;
}

function session(day: string | null) {
  const ms = utc(day + "T00:00:00Z");
  return [0, 6].includes(new Date(ms).getUTCDay()) ? NaN : ms;
}

function recheck(selection: number, directional: number, entryEffect: number) {
  if (selection < 0 && directional > 0) return "方向收益为正但超额为负。对照基准，核对公司公告前后的方向超额是否改善。";
  if (selection < 0) return "方向超额为负。找出单日方向超额最低的一天，核对当天有无推翻原假设的披露。";
  if (entryEffect < 0) return "草案价格拖累模拟表现。核对决议发布后的价格区间是否覆盖草案价。";
  if (selection > 0) return "方向超额为正。剔除单日方向超额最高的一天后，方向超额是否仍为正？";
  return "方向超额为零。逐日对照基准，检查期内偏离是否在期末抵消。";
}

export function reviewedFeedback(board: Board, symbol: string, caseId: string | undefined, now: number): Feedback[] {
  if (board.error || !caseId?.trim() || !Number.isFinite(now)) return [];
  const selected = board.cases.find((c) => c.id === caseId);
  if (!selected || selected.symbol !== symbol || (selected.direction !== "long" && selected.direction !== "short")) return [];
  const decisions = new Set(selected.runs.map((r) => r.decisionId));
  if (selected.scores.some((s) => !decisions.has(s.decisionId))) return [];

  const latest = new Map<string, Feedback>();
  for (const row of attributionReport(board, caseId).rows) {
    const { decisionId, revision, horizon, reviewedAt, end, attribution: a } = row;
    if (row.symbol !== symbol || row.direction !== selected.direction) continue;
    if (row.state !== "scored" || row.action !== "approve" || row.directionConflict || !a?.scenario || a.reason !== null) continue;
    if (!decisionId?.trim() || !revision?.trim() || !reviewedAt || !end || (horizon !== 5 && horizon !== 20)) continue;
    const scored = utc(row.created);
    const reviewed = utc(reviewedAt);
    const decided = utc(row.decidedAt);
    const start = session(row.day);
    if (!(start <= decided && decided <= scored && scored <= reviewed && reviewed <= now)) continue;
    const minimumElapsedDays = (horizon / 5) * 7;
    if (!(session(end) - start >= minimumElapsedDays * 86_400_000)) continue;
    if (end > lastClosedDate("yahoo", "America/New_York", scored) || end <= lastClosedDate("yahoo", "America/New_York", decided)) continue;

    const { entryEffect, riskSizing, chairSizing, total } = a.scenario;
    if (![a.directional, a.market, a.selection, entryEffect, riskSizing, chairSizing, total].every(Number.isFinite)) continue;
    if (a.directional !== row.directional || a.selection !== row.excess || row.benchmark === null) continue;
    if (a.market !== (row.direction === "short" ? -row.benchmark : row.benchmark)) continue;
    if (
      Math.abs(a.market + a.selection - a.directional) > 1e-10 ||
      Math.abs(a.directional + entryEffect + riskSizing + chairSizing - total) > 1e-10
    )
      continue;
    const key = `D+${horizon} ${recheck(a.selection, a.directional, entryEffect)}`;
    const prior = latest.get(key);
    const check = `${row.day} 至 ${end} · ${key}`;
    if (!prior || reviewed > Date.parse(prior.reviewedAt)) latest.set(key, { decisionId, horizon, revision, reviewedAt, check });
  }
  return [...latest.values()].sort((a, b) => Date.parse(b.reviewedAt) - Date.parse(a.reviewedAt)).slice(0, 3);
}
