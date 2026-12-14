import type { ReviewProgress, ReviewScope } from "./atw/review-progress";
import type { VoiceItem } from "./lib/voice-item";
import { researchExperts } from "./atw/schemas";
import { defaultLayout, type GridLayout } from "./committee-layout";
import type { ExpertId } from "./committee";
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
  reviewLabel?: string;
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
  if (m.reviewLabel) return m.reviewLabel;
  const time = m.startedAt !== undefined ? ` ${seconds(now - m.startedAt)}` : m.lastMs !== undefined && m.status !== "idle" ? ` ${seconds(m.lastMs)}` : "";
  const count = m.toolCount > 0 ? (m.role === "主持" ? ` · 召集 ${m.toolCount} 次` : ` · 工具 ${m.toolCount} 次`) : "";
  return `${st.icon} ${st.label}${time}${count}`;
}

const reviewConditions: Record<Exclude<ExpertId, typeof researchExperts[number]>, { wait: string; detail: string }> = {
  backtest: { wait: "待规则", detail: "有可重复规则时由回测引擎验证" },
  risk: { wait: "待方案", detail: "有方案后核查组合风险" },
  redteam: { wait: "待方案", detail: "有方案后独立审查反证" },
};

const reviewRoles = new Map(Object.entries(reviewConditions));

export function renderCard(m: MemberState, index: number, width: number, theme: BoardTheme, now = Date.now(), colors = true, compact = false): string[] {
  compact ||= width < 3;
  const review = m.status === "idle" && !m.reviewLabel ? reviewRoles.get(m.id) : undefined;
  const status = review ? "◇ " + review.wait : statusLine(m, now);
  const title = theme.bold(m.name) + "  " + theme.fg(review ? "muted" : STATUS[m.status].color, status);
  const { br, bg, reset } = hue(index, colors);
  const inner = compact ? width : width - 2;
  const row = (content: string) => {
    const text = truncateToWidth(content, inner, "…");
    const pad = " ".repeat(Math.max(0, inner - visibleWidth(text)));
    return bg + text + bg + pad + reset;
  };
  if (compact) return [row(br + title)];
  const detail = review?.detail ?? ([m.task, m.activity].filter(Boolean).join(" · ") || m.covers);
  const frame = (s: string) => bg + br + s + reset;
  return [
    frame("┌" + "─".repeat(inner) + "┐"),
    frame("│") + row(" " + br + title) + frame("│"),
    frame("│") + row(theme.fg("muted", " " + detail)) + frame("│"),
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

export function renderBoard(
  members: MemberState[], width: number, theme: BoardTheme,
  opts: { layout?: GridLayout; rows?: number; now?: number; colors?: boolean } = {},
): string[] {
  const { layout = defaultLayout, rows = 24, now = Date.now(), colors = true } = opts;
  if (layout === "off") return [];
  const lines: string[] = [];
  const chair = members.find(m => m.role === "主持");
  if (chair && layout !== "active") {
    const pm = theme.bold(`PM ${chair.name}`) + "  " + theme.fg(STATUS[chair.status].color, statusLine(chair, now));
    const rm = theme.fg("muted", "RM 研究经理 · 组织研究与质检");
    const both = pm + "    " + rm;
    for (const line of visibleWidth(both) <= width ? [both] : [pm, rm]) lines.push(truncateToWidth(line, width));
  }
  const workers = members.filter(m => m.role === "专家");
  const research = workers.filter(m => !reviewRoles.has(m.id));
  const experts = layout === "active"
    ? workers.filter(m => m.status === "running")
    : [...research, ...workers.filter(m => reviewRoles.has(m.id))];
  if (!experts.length) return lines;
  const cols = workerColumns(experts.length, width, layout === "active" ? undefined : layout);
  const colWidth = Math.floor((width + 1) / cols) - 1;
  const framedRows = 1 + lines.length + 4 * Math.ceil(experts.length / cols);
  const compact = colWidth < 30 || framedRows > rows / 2;
  for (let i = 0; i < experts.length; i += cols) {
    const cards = experts.slice(i, i + cols).map(m => renderCard(m, members.indexOf(m), colWidth, theme, now, colors, compact));
    for (let l = 0; l < cards[0].length; l++) lines.push(cards.map(c => c[l]).join(" "));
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

export type CommitteePhase =
  | { stage: "research" }
  | { stage: "ready"; symbol: string; id: string; scope?: ReviewScope }
  | { stage: "blocked"; symbol: string }
  | { stage: "assessing"; symbol: string; progress?: ReviewProgress; startedAt: number }
  | { stage: "finished" | "failed"; symbol: string; progress?: ReviewProgress; endedAt: number; result?: VoiceItem["kind"] };

const longWaitMs = 3 * 60_000;
const reviewSteps: Record<string, string> = {
  roster: "研究经理分工", draft: "投资经理拟案", summary: "投资经理汇总", decision: "投资经理决议",
  technical: "技术分析", fundamental: "基本面研究", sentiment: "情绪与资金", macro: "宏观研究", news: "新闻核查",
  backtest: "策略回测", risk: "风控审查", redteam: "反方审查",
};

function jobCount(p: ReviewProgress) {
  const jobs = p.jobs;
  if (!jobs) return "";
  if (!jobs.length) return " · 复用简报，未另派专家";
  const done = p.steps.filter(s => s.end && jobs.includes(s.key)).length;
  return ` · 专家 ${done}/${jobs.length}`;
}

export function phaseLabel(phase: CommitteePhase, now = Date.now()): string {
  switch (phase.stage) {
    case "research": return "自主研究";
    case "ready": {
      const command = `${phase.symbol} 简报已保存 · /atw:review ${phase.symbol}`;
      if (phase.scope === "research") return `${phase.symbol} 仅研究 · 缺 portfolio.json · /atw:review ${phase.symbol} 复核`;
      if (phase.scope === "invalid") return `${phase.symbol} 评估未完成 · 请修正 portfolio.json 后输入 /atw:review ${phase.symbol}`;
      return command + " 送审，可加 --follow 复评";
    }
    case "blocked": return `${phase.symbol} 暂不能送审  /atw:dashboard 查看证据缺口与分歧`;
    case "assessing": {
      const p = phase.progress;
      const last = p?.steps.at(-1);
      const label = p && !p.portfolio ? "仅研究" : "正式评估中";
      const total = seconds(now - phase.startedAt);
      if (!last || !p) return `${phase.symbol} ${label} · 核对资料 ${total}${now - phase.startedAt >= longWaitMs ? " · 等待较久" : ""}`;
      const elapsed = now - (last.end ?? last.start);
      const slow = elapsed >= longWaitMs ? " · 等待较久" : "";
      const step = last.end ? "整理结果" : reviewSteps[last.key] ?? last.key;
      return `${phase.symbol} ${label} · ${step} ${seconds(elapsed)}${slow}${jobCount(p)} · 总计 ${total}`;
    }
    case "finished": {
      const outcome = phase.result === "decision" ? "正式决议已保存" : "仅研究，未形成决议";
      const detail = phase.progress ? jobCount(phase.progress) + " · 用时 " + seconds(phase.endedAt - phase.progress.startedAt) : "";
      return `${phase.symbol} 评估已结束 · ${outcome}${detail}`;
    }
    case "failed": return `${phase.symbol} 评估未完成 · 请查看错误提示`;
  }
}

export function visibleMembers(members: MemberState[], phase: CommitteePhase): MemberState[] {
  if (phase.stage !== "assessing" && phase.stage !== "finished" && phase.stage !== "failed") return members;
  const p = phase.progress;
  const ended = phase.stage !== "assessing";
  const steps = [...(p?.steps ?? [])].reverse();
  return members.map((m): MemberState => {
    const chair = m.role === "主持";
    const row: MemberState = { ...m, activity: "", task: "", toolCount: 0, startedAt: undefined, lastMs: undefined, runs: 0, status: "idle" };
    const step = steps.find(s => chair ? ["draft", "summary", "decision"].includes(s.key) : s.key === m.id);
    if (step) {
      row.runs = 1;
      row.task = reviewSteps[step.key];
      const stop = step.end ?? (ended ? phase.endedAt : undefined);
      if (stop !== undefined) {
        row.status = !step.end ? "failed" : chair ? "answered" : "done";
        row.lastMs = stop - step.start;
      } else {
        row.status = chair ? "thinking" : "running";
        row.startedAt = step.start;
      }
    } else if (ended || (reviewRoles.has(m.id) && p && !p.portfolio)) {
      row.reviewLabel = "未执行";
      row.task = p && !p.portfolio && reviewRoles.has(m.id) ? "仅研究，未确认持仓" : row.covers;
    } else if (chair) {
      row.reviewLabel = "等待研究资料";
    } else if (!reviewRoles.has(m.id)) {
      row.reviewLabel = !p?.jobs ? "待分工" : p.jobs.includes(m.id) ? "排队中" : "未派工";
      row.task = row.covers;
    }
    return row;
  });
}

export const committeeHelp = "直接输入研究问题 · /atw:dashboard 打开研究看板\n/atw:experts 查看分工 · /atw:experts-grid 调整专家网格";

export function rosterText(members: MemberState[], phase: CommitteePhase): string {
  members = visibleMembers(members, phase);
  if (phase.stage === "assessing" || phase.stage === "finished" || phase.stage === "failed") {
    return [phaseLabel(phase), ...members.map(m => m.name + " · " + statusLine(m, Date.now()))].join("\n");
  }
  const research = members.filter((m) => researchExperts.some((id) => id === m.id));
  return [
    "圆桌派 · ATW 投委会 · atw:trader-mode",
    `当前阶段 · ${phaseLabel(phase)}`,
    `★ ${members[0].name} PM（主席）· 权衡证据与分歧`,
    "◆ 研究经理 RM · 组织研究与质检",
    "研究团队 · 本会话按需召集",
    ...research.map((m) => `  · ${m.name}  ${m.runs ? `${STATUS[m.status].label} · ${m.runs} 次` : "待命"}`),
    "决策审查 · 仅在送审后按条件执行",
    ...Array.from(reviewRoles, ([id, condition]) => `  · ${members.find((m) => id === m.id)!.name}  ${condition.detail}`),
    committeeHelp,
  ].join("\n");
}
