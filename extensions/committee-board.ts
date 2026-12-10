/**
 * committee-board.ts — the investment committee's live dashboard (TUI widget), in Chinese.
 *
 * One card for the chair (portfolio manager, the orchestrator) on top, then one card per
 * expert worker in a grid. The roster comes from EXPERTS in committee.ts, so a new expert
 * shows up here without touching this file.
 *
 * Rendering is pure (state + width + theme → lines) so it can be tested. Widths are measured
 * with pi-tui's visibleWidth / truncateToWidth: Chinese characters take two terminal columns,
 * and a line wider than the terminal breaks the TUI.
 */
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export type MemberStatus =
  | "idle" // 待命
  | "thinking" // 主持人：思考中
  | "waiting" // 主持人：等专家
  | "answered" // 主持人：已答复
  | "running" // 专家：分析中
  | "done"
  | "failed"
  | "timeout"
  | "cancelled";

export interface MemberState {
  id: string;
  name: string;
  role: "主持" | "专家";
  covers: string;
  status: MemberStatus;
  /** When the current run started (ms epoch); undefined when idle. */
  startedAt?: number;
  /** Duration of the last finished run, in ms. */
  lastMs?: number;
  /** Tool calls in the current or last run (for the chair: committee meetings called). */
  toolCount: number;
  /** Latest activity: a tool call, "撰写报告…", or a result summary. */
  activity: string;
  /** Short title of the current or last brief. */
  task: string;
  runs: number;
}

/** Theme methods the board uses (pi's Theme satisfies this; tests pass a plain stub). */
export interface BoardTheme {
  fg(color: any, text: string): string;
  bold(text: string): string;
}

const STATUS: Record<MemberStatus, { icon: string; label: string; color: string }> = {
  idle: { icon: "○", label: "待命", color: "dim" },
  thinking: { icon: "●", label: "思考中", color: "accent" },
  waiting: { icon: "◐", label: "等专家报告", color: "warning" },
  answered: { icon: "✓", label: "已答复", color: "success" },
  running: { icon: "●", label: "分析中", color: "accent" },
  done: { icon: "✓", label: "已交报告", color: "success" },
  failed: { icon: "✗", label: "失败", color: "error" },
  timeout: { icon: "⏱", label: "超时", color: "error" },
  cancelled: { icon: "⛔", label: "已取消", color: "warning" },
};

export const isActive = (s: MemberStatus) => s === "running" || s === "thinking" || s === "waiting";

// Card hues (border + a dark fill), cycled by roster position so future experts get one too.
const HUES: [number, number, number][] = [
  [215, 150, 40], // amber — the chair
  [70, 110, 210], // navy
  [55, 175, 90], // forest
  [210, 65, 85], // crimson
  [145, 80, 220], // violet
  [40, 175, 195], // teal
  [210, 55, 160], // rose
  [160, 210, 55], // lime
];
function hue(i: number, colors: boolean) {
  if (!colors) return { br: "", bg: "", reset: "" };
  const [r, g, b] = HUES[i % HUES.length];
  const d = (x: number) => Math.round(x * 0.16);
  return { br: `\x1b[38;2;${r};${g};${b}m`, bg: `\x1b[48;2;${d(r)};${d(g)};${d(b)}m`, reset: "\x1b[39m\x1b[49m" };
}

export function seconds(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}秒` : `${Math.floor(s / 60)}分${String(s % 60).padStart(2, "0")}秒`;
}

/** First meaningful line of a brief, without the "## 任务书：" prefix. */
export function briefTitle(request: string): string {
  const line = request.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  return line
    .replace(/^#+\s*/, "")
    .replace(/^任务书[:：]\s*/, "")
    .replace(/^[a-z][a-z_-]*\s*·\s*/, ""); // "technical · NVDA" → "NVDA"
}

function statusLine(m: MemberState, now: number): string {
  const st = STATUS[m.status];
  const time = m.startedAt !== undefined ? ` ${seconds(now - m.startedAt)}` : m.lastMs !== undefined && m.status !== "idle" ? ` ${seconds(m.lastMs)}` : "";
  const count = m.toolCount > 0 ? (m.role === "主持" ? ` · 召集 ${m.toolCount} 次` : ` · 工具 ${m.toolCount} 次`) : "";
  return `${st.icon} ${st.label}${time}${count}`;
}

/** One card, exactly `width` columns wide on every line. */
export function renderCard(m: MemberState, index: number, width: number, theme: BoardTheme, now = Date.now(), colors = true): string[] {
  const inner = Math.max(1, width - 2);
  const { br, bg, reset } = hue(index, colors);
  const frame = (s: string) => bg + br + s + reset;
  const row = (styled: (s: string) => string, raw: string) => {
    const text = truncateToWidth(` ${raw}`, inner, "…");
    const pad = " ".repeat(Math.max(0, inner - visibleWidth(text)));
    return frame("│") + bg + styled(text) + bg + pad + reset + frame("│");
  };
  const st = STATUS[m.status];
  const work = m.task || m.covers;
  return [
    frame("┌" + "─".repeat(inner) + "┐"),
    row((s) => theme.fg("accent", theme.bold(s)), `${m.name} · ${m.role}`),
    row((s) => theme.fg(st.color, s), statusLine(m, now)),
    row((s) => theme.fg("muted", s), work),
    row((s) => theme.fg("dim", s), m.activity || "—"),
    frame("└" + "─".repeat(inner) + "┘"),
  ];
}

/** Worker columns: up to 4 in a row (5+ experts: 3), as many as fit at ≥ 30 columns each, capped by `preferred`. */
export function workerColumns(count: number, width: number, preferred?: number): number {
  const fit = Math.max(1, Math.floor((width + 1) / 31));
  if (preferred) return Math.max(1, Math.min(preferred, count, fit));
  // Everyone on one row when it fits (at most 5); otherwise rows as even as possible (5 → 3 + 2)
  const cols = Math.max(1, Math.min(count, fit, 5));
  return Math.ceil(count / Math.ceil(count / cols));
}

/** The whole board: the chair across the top, experts below in a grid. */
export function renderBoard(members: MemberState[], width: number, theme: BoardTheme, opts: { cols?: number; now?: number; colors?: boolean } = {}): string[] {
  const now = opts.now ?? Date.now();
  const colors = opts.colors ?? true;
  const chair = members.filter((m) => m.role === "主持");
  const experts = members.filter((m) => m.role === "专家");
  const lines: string[] = [];
  chair.forEach((m) => lines.push(...renderCard(m, members.indexOf(m), width, theme, now, colors)));
  if (!experts.length) return lines;
  const cols = workerColumns(experts.length, width, opts.cols);
  const gap = 1;
  const colWidth = Math.floor((width - gap * (cols - 1)) / cols);
  for (let i = 0; i < experts.length; i += cols) {
    const cards = experts.slice(i, i + cols).map((m) => renderCard(m, members.indexOf(m), colWidth, theme, now, colors));
    for (let l = 0; l < cards[0].length; l++) lines.push(cards.map((c) => c[l]).join(" ".repeat(gap)));
  }
  return lines;
}

/** One-line summary for the footer, e.g. "● 技术分析师 分析中 37秒" or "✓ 3 位专家已交报告". */
export function boardSummary(members: MemberState[], now = Date.now()): string {
  const active = members.filter((m) => m.role === "专家" && m.status === "running");
  if (active.length) return active.map((m) => `● ${m.name} 分析中 ${m.startedAt !== undefined ? seconds(now - m.startedAt) : ""}`.trim()).join("  ");
  const chair = members.find((m) => m.role === "主持");
  if (chair && isActive(chair.status)) return `● ${chair.name}${STATUS[chair.status].label}`;
  const done = members.filter((m) => m.role === "专家" && m.status === "done").length;
  const bad = members.filter((m) => m.role === "专家" && ["failed", "timeout", "cancelled"].includes(m.status)).length;
  return [done ? `✓ ${done} 位专家已交报告` : "", bad ? `✗ ${bad} 位失败` : ""].filter(Boolean).join(" · ") || "投委会待命";
}
