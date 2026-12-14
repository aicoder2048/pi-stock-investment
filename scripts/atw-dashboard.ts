import { localParts } from "../extensions/market-data";
import { briefId } from "../extensions/atw/handoff";
import { eventMode } from "../extensions/atw/event-policy";
import { governance } from "../extensions/atw/disclosures";
import { renderOpinion } from "./atw-markdown";
import type { Brief } from "../extensions/atw/ask";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { collect, agenda, type Status } from "./dashboard-state";
import { FAVICON, LOGO, monitorStyle, renderHtml } from "./dashboard-page";
import { attributionReport, readBoard, type Board, type BoardCase, type BoardRun, type Research } from "../extensions/atw/queries";
import { THEME_CSS, THEME_HEAD, THEME_JS, THEME_SWITCH } from "./themes";

const labels: Record<string, string> = {
  queued: "待启动",
  running: "运行中",
  done: "已完成",
  retry_due: "待重试",
  waiting_human: "待确认",
  waiting_data: "待补资料",
  stale: "证据已过期",
  failed: "失败",
  cancelled: "已取消",
  interrupted: "已中断",
  approve: "委员会批准",
  reject: "否决",
  defer: "暂缓",
  armed: "监控中",
  fired: "已命中",
  expired: "已到期",
  superseded: "已停止",
  scored: "已评分",
  pending: "待评分",
  not_applicable: "不评分",
  unavailable: "缺少行情",
  roster: "研究分工",
  summary: "研究判断",
  sentiment: "情绪／资金",
  macro: "宏观",
  technical: "技术",
  fundamental: "基本面",
  news: "新闻",
  draft: "草案",
  backtest: "规则回测",
  risk: "风控",
  redteam: "反方",
  decision: "决议",
  accept: "个人采纳",
  ignore: "个人忽略",
  "valuation-expectations@1": "估值与隐含预期",
  "earnings-preview@1": "财报前预期",
  "earnings-reassess@1": "财报复评",
  "thesis-check@1": "持仓假设",
  "portfolio-stress@1": "组合压力",
};
const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const label = (s: string) => esc(Object.hasOwn(labels, s) ? labels[s] : s);
// Stored times are UTC ISO strings; show them in the reader's local time zone (e.g. "2026-12-13 16:18 PST").
const localTime = new Intl.DateTimeFormat("en-US", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short",
});
const stamp = (s: string) => {
  const t = Date.parse(s);
  if (!s.includes("T") || Number.isNaN(t)) return esc(s);
  const p = Object.fromEntries(localTime.formatToParts(t).map((x) => [x.type, x.value]));
  return esc(`${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${p.timeZoneName}`);
};
const short = (id: string) => esc(id.slice(0, 8));
const price = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const pct = (n: number | null) => (n === null ? "—" : (n > 0 ? "+" : "") + (n * 100).toFixed(2) + "%");
const isWatch = (r: BoardRun) => ["event-watch@1", "research-watch@1"].includes(r.workflow);
const attention = (r: BoardRun) => ["queued", "retry_due", "waiting_data", "waiting_human", "failed", "stale"].includes(r.state);
const todo = (c: BoardCase) =>
  !c.closedAt &&
  c.runs.some(
    (r) =>
      (attention(r) && !c.runs.some((child) => child.parentRunId === r.id)) ||
      (!isWatch(r) && r.missing && r.baseDecisionId && r.baseDecisionId === c.currentDecisionId),
  );
function result(r: BoardRun) {
  if (r.workflow === "legacy@1") return "旧台账迁入";
  if (r.workflow === "research-watch@1") return r.state === "done" ? "研究假设已复核" : "假设复核 · " + label(r.state);
  if (r.workflow === "event-watch@1") return r.state === "done" ? "事件已复核" : "事件核查 · " + label(r.state);
  return r.missing ? "无方案" : label(r.action ?? r.state);
}

function researchRows(rows: Research[], indexed = false) {
  return rows
    .map(
      (row, i) => `<section class="study"${indexed ? ` id="study-${i}"` : ""}><small>${stamp(row.asOf)} · ${esc(row.method)}</small>
  <h3>${esc(row.symbol)} ${label(row.method)} ${row.kind === "waiting_data" ? " · 待补资料" : ""}</h3><p>${esc(row.summary)}</p>
  ${row.caseId ? `<small>议题 ${esc(row.caseId)}</small>` : ""}</section>`,
    )
    .join("");
}

function backtestView(b: BoardRun["backtest"]) {
  if (!b) return "";
  const r = (n: number | null) => (n === null ? "—" : n.toFixed(2) + "R");
  const t = b.timing;
  return `<div class="review"><b>技术组件回测 · ${esc(b.plan.strategy)}</b>　${esc(b.verdict)}
  <p>${esc(b.start)} 至 ${esc(b.end)} · 平仓 ${esc(b.trades)} 笔，近期 ${esc(b.recentTrades)} 笔</p>
  <p>平均每笔 ${r(b.avgR)}　双倍费用 ${r(b.doubleCostAvgR)}　期末 ${r(b.totalR)}　收盘最大回撤 ${r(b.drawdownR)}</p>
  <p>${t ? `高于 ${esc(t.betterCount)} / ${esc(t.count)} 组移位对照，中位数 ${r(t.medianR)}，差额 ${r(t.differenceR)}。` : "无可用时点对照。"}${b.maxNotionalPct > 100 ? "入场金额曾超过初始资金。" : ""}</p>
  <small>仅检验技术规则，未验证草案成交价。不得据此增加仓位。</small>
  ${b.provider?`<p>回测数据 · ${esc(b.provider)} · ${esc(b.note)}</p>`:""}
  <details><summary>规则和样本摘要</summary><code>${esc(JSON.stringify(b.plan))}</code>SHA-256　${esc(b.sha256)}</details></div>`;
}

function attributionView(scores: BoardCase["scores"]) {
  const rows = scores.flatMap((s) => {
    const a = s.attribution;
    if (!a) return [];
    const v = a.scenario;
    return [
      `<tr><td>D+${s.horizon} · ${esc(s.revision)}</td><td>${pct(a.market)}</td><td>${pct(a.selection)}</td><td>${pct(a.directional)}</td>${v ? [v.entryEffect, v.riskSizing, v.chairSizing, v.total].map((x) => "<td>" + pct(x) + "</td>").join("") : '<td colspan="4">' + esc(a.reason) + "</td>"}</tr>`,
    ];
  });
  if (!rows.length) return "";
  return `<div class="scroll"><table><caption>决策归因 · 前两项合计为方向表现，后四列为假设情景</caption>
  <thead><tr><th>交易日 · 版本</th><th>市场方向</th><th>个股相对</th><th>方向表现</th><th>进场价差</th><th>风控缩仓</th><th>主席调整</th><th>情景合计</th></tr></thead>
  <tbody>${rows.join("")}</tbody></table></div>
  <small>假设按草案价进场并持有至期末，按原拟数量 × 快照收盘价归一化。未模拟实际成交、止损或费用。</small>`;
}

function attributionOverview(report: ReturnType<typeof attributionReport>, validation: boolean) {
  const rows = report.horizons.filter((h) => h.scored);
  const scored = report.rows.filter((s) => s.attribution);
  const pending = scored.filter((s) => !s.reviewedAt);
  const status = { late: "逾期", missing: "未回应", invalid: "记录异常", eligible: "有效" };
  const reviews = scored.map((s) => {
    const choice = s.response.choice;
    const focus = s.directionConflict
      ? "草案与评分方向冲突，排除分组"
      : choice === "accept" && s.excess! < 0
        ? "采纳后跑输，核对原假设"
        : choice === "ignore" && s.excess! > 0
          ? "忽略后跑赢，核对放弃理由"
          : "对照反方证据";
    return `<tr><td><a href="#run-${esc(s.runId)}">${esc(s.symbol)} · ${short(s.decisionId)}</a></td><td>D+${s.horizon} · ${esc(s.revision)}</td><td>${choice === "accept" ? "采纳" : choice === "ignore" ? "忽略" : status[s.response.status]}</td><td>${pct(s.excess)}</td><td>${s.reviewedAt ? "已复盘" : focus}</td></tr>`;
  });
  if (!rows.length) return "";
  return `<details${pending.length ? " open" : ""}><summary>决策复盘 · 待复盘 ${pending.length} / ${scored.length} 个评分窗口</summary>
  <div class="scroll"><table><thead><tr><th>标的 · 决议</th><th>窗口 · 版本</th><th>个人首次回应</th><th>方向超额</th><th>复盘重点</th></tr></thead>
  <tbody>${reviews.join("")}</tbody></table></div>
  <small>${esc(report.feedbackBasis)}${validation ? "" : " 用 just atw reflect FILE 保存反证与下次检查条件。"}</small></details>
  <details><summary>决策归因汇总 · 最新版本，按决议等权</summary><div class="scroll"><table>
  <thead><tr><th>窗口</th><th>议题</th><th>已评分</th><th>市场方向</th><th>个股相对</th><th>方向表现</th><th>情景样本</th><th>情景均值</th></tr></thead>
  <tbody>${rows.map((h) => `<tr><td>D+${h.horizon}</td><td>${h.cases}</td><td>${h.scored}</td><td>${pct(h.meanMarket)}</td><td>${pct(h.meanSelection)}</td><td>${pct(h.meanDirectional)}</td><td>${h.scenarios}</td><td>${pct(h.meanScenario)}</td></tr>`).join("")}</tbody></table></div>
  <small>每次复评独立计数。情景只纳入资料完整的决议，不能当作实盘收益。</small></details>`;
}

function runView(r: BoardRun, c: BoardCase, validation: boolean) {
  const current = r.decisionId && r.decisionId === c.currentDecisionId;
  const steps = [...new Map(r.steps.map(step => [step.key, step])).values()]
    .map(
      (s) =>
        `<li class="${s.state === "done" ? "ok" : s.state === "running" ? "" : "warn"}" title="${stamp(s.started)} · ${label(s.state)} ${s.tools.map(esc).join(" · ")}">${label(s.key)} ${s.state === "done" ? "✓" : label(s.state)}</li>`,
    )
    .join("");
  const receipts = r.steps.find((s) => s.key === "risk" && s.state === "done")?.tools || [];
  const scores = c.scores.filter((s) => s.decisionId === r.decisionId).sort((a, b) => a.horizon - b.horizon);
  const responses = c.responses.filter((s) => s.decisionId === r.decisionId);
  const command = r.supersededEarnings
    ? ""
    : ["queued", "retry_due"].includes(r.state)
      ? "resume"
      : ["stale", "failed"].includes(r.state) && !isWatch(r) && r.workflow !== "intraday@1"
        ? "refresh"
        : "";
  return `<section class="run" id="run-${esc(r.id)}"${isWatch(r) && r.state === "running" ? " data-refresh" : ""}>
  <div class="line"><h3>${r.workflow === "legacy@1" ? "历史记录" : r.workflow === "earnings-event@1" ? "财报事件复评" : isWatch(r) ? "持续监控" : r.baseDecisionId ? "复评" : "初评"} · ${result(r)}${r.action === "approve" ? " " + esc(r.quantity) + " 股" : ""}</h3>
  ${current && r.workflow !== "legacy@1" ? `<span class="tag">当前决议</span>` : ""}<small>${stamp(r.created)}</small></div>
  <small>${esc(r.day)} 收盘 ${esc(price(r.close))}${r.workflow === "legacy@1" ? "" : " · " + esc(r.model)}${r.baseDecisionId ? " · 基于 " + short(r.baseDecisionId) : ""}</small>
  ${r.workflow === "event-watch@1" ? '<p>仅核查新线索，保留原决议和监控条件。<a href="#event-watch">查看事件来源 ›</a></p>' : ""}
  ${steps ? `<ol>${steps}</ol>` : ""}
  ${c.briefId ? `<small>关联简报 · ${esc(c.briefId)}</small>`:""}
  ${r.planning ? `<p><b>${r.planning.source==="ai"?"AI 研究经理选人":"规则回退"}</b> · ${esc(r.planning.reason)}</p>`:""}
  ${r.roster?.length ? `<details class="manager-plan"><summary>为什么请这些专家 · ${r.roster.length} 位</summary>${r.roster.map((job) => `<div><b>${label(job.expert)}</b><span>${esc(job.purpose)}</span></div>`).join("")}</details>` : ""}
  ${backtestView(r.backtest)}
  ${r.error ? `<p class="warn">${esc(r.error)}</p>` : ""}
  ${r.update ? `<div class="opinion">
    <h4>对原判断的影响 · ${esc(r.update.impact)}</h4>
    <small>投资经理研究意见，所引事实仍需独立核实。</small>
    <p><b>发生了什么</b>　${esc(r.update.change)}</p>
    <p><b>依据</b>　${esc(r.update.evidence)}</p>
    <p><b>反证与缺口</b>　${esc(r.update.counter)}</p>
    <p><b>下次核查</b>　${esc(r.update.next)}</p>
    ${r.workflow === "research-watch@1" ? '<a href="#research-watch">研究跟踪 · 未形成新决议 ›</a>' : ""}
  </div>` : r.reason || r.missing ? `<div class="opinion">${renderOpinion(r.reason ?? r.missing ?? "")}</div>` : ""}
  ${
    r.risk || r.redteam
      ? `<div class="review"><b>风控</b> ${esc(r.risk ?? "待审")}　<b>反方</b> ${esc(r.redteam ?? "待审")}
  ${r.redTeamResponse ? `<p>${esc(r.redTeamResponse)}</p>` : ""}</div>`
      : ""
  }
  ${!validation && command && !c.closedAt && !c.runs.some((child) => child.parentRunId === r.id) ? `<code>just atw ${isWatch(r) ? "events " + esc(c.symbol) + " --apply --resume" : command + " " + esc(r.id)}${command === "refresh" ? " SNAPSHOT" : ""}</code>` : ""}
  ${scores.length ? `<div class="scroll"><table><caption>方向评分 · 基准 ${esc(c.benchmark)}</caption><thead><tr><th>交易日</th><th>状态</th><th>方向</th><th>基准</th><th>超额</th><th>版本</th></tr></thead><tbody>${scores.map((s) => `<tr><td>D+${esc(s.horizon)}</td><td>${label(s.state)} ${esc(s.end ?? s.reason)}</td><td>${pct(s.directional)}</td><td>${pct(s.benchmark)}</td><td>${pct(s.excess)}</td><td>${esc(s.revision || "—")}</td></tr>`).join("")}</tbody></table></div>` : ""}
  ${attributionView(scores)}
  ${responses.map((s) => `<p><b>${label(s.choice)}</b> · ${stamp(s.created)}　${esc(s.reason)}</p>`).join("")}
  <details><summary>运行记录 · ${short(r.id)}</summary><p>运行 ${esc(r.id)} · ${esc(r.workflow)}<br>
  ${r.parentRunId ? "父运行 " + esc(r.parentRunId) + "<br>" : ""}${r.decisionId ? "决议 " + esc(r.decisionId) + "<br>" : ""}
  快照 ${stamp(r.asOf)} 至 ${stamp(r.validUntil)}<br>风控回执　${receipts.map(esc).join(" · ") || "无"}</p>
  ${r.steps.map((s) => `<div>${label(s.key)} · ${label(s.state)}　${stamp(s.started)}${s.finished ? " → " + stamp(s.finished) : ""} ${s.key !== "risk" ? s.tools.map(esc).join(" · ") : ""}</div>`).join("")}</details>
  </section>`;
}

function caseView(c: BoardCase, board: Board, validation: boolean) {
  return `<div class="line"><h2>${esc(c.symbol)}</h2><span class="tag">${c.closedAt ? "已关闭" : c.direction === "short" ? "原假设 · 看空" : c.direction === "long" ? "原假设 · 看多" : "无方向"}</span><small>议题 ${short(c.id)}</small></div>
  <p class="question">${esc(c.question)}</p>
  ${!validation ? `<a href="#symbol-${esc(encodeURIComponent(c.symbol))}">查看该标的全部动态 ›</a>` : ""}
  <details><summary>议题编号与创建时间</summary>${esc(c.id)} · ${stamp(c.created)}</details>
  ${
    c.watches.length
      ? `<h4>复查条件</h4>${c.watches
          .map((w) => {
            const hit = c.hits.find((h) => h.decisionId === w.decisionId && h.ruleId === w.ruleId);
            const terms = [
              w.below !== null ? "收盘 < " + w.below : "",
              w.above !== null ? "收盘 > " + w.above : "",
              w.date ? "日期 ≥ " + w.date : "",
            ].filter(Boolean);
            return `<div class="rule"><b>${esc(terms.join(" 且 "))}</b>　${validation && w.state === "armed" ? "仅验证" : label(w.state)}<br><small>决议 ${short(w.decisionId)} · 已查至 ${esc(w.cursor)} · ${esc(w.expires)} 到期</small>
    ${hit ? `<p>${esc(hit.day)} 命中${hit.close !== null ? " · 收盘 " + esc(price(hit.close)) : ""} · ${stamp(hit.detected)} 发现 · ${hit.runId ? "复评 " + short(hit.runId) : "历史记录"} · ${esc(hit.revision)}</p>` : ""}</div>`;
          })
          .join("")}`
      : ""
  }
  <h4>评估时间线 · ${c.runs.length}</h4>${c.runs.map((r) => runView(r, c, validation)).join("")}
  ${researchRows(board.research.filter((r) => r.caseId === c.id))}`;
}

function marketView(b: Brief) {
  const s = b.steps.find((s) => s.state === "done" && s.title === "近期表现与市场对照");
  if (!s) return "";
  const old = s.finding.match(
    /^(\d{4}-\d\d-\d\d) 至 (\d{4}-\d\d-\d\d)，\S+ 收盘 ([\d.]+)。20 个交易日股价变化 ([+-]?[\d.]+%)，SPY ([+-]?[\d.]+%)。$/,
  );
  const spread = s.why.match(/两者相差 ([+-]?[\d.]+) 个百分点/)?.[1];
  const m = s.market ?? (old && spread ? { start: old[1], end: old[2], close: old[3], stock: old[4], benchmark: old[5], spread } : null);
  if (!m) return "";
  return `<div class="metrics">${[
    [b.symbol + " 收盘", m.close],
    [b.symbol + " · 20 日", m.stock],
    ["SPY · 20 日", m.benchmark],
    ["相差（百分点）", m.spread],
  ]
    .map(
      ([label, value]) =>
        `<div><small>${esc(label)}</small><strong class="${value.startsWith("-") ? "warn" : value.startsWith("+") ? "ok" : ""}">${esc(value)}</strong></div>`,
    )
    .join("")}</div>
 <small class="period">${esc(m.start)} 至 ${esc(m.end)} · 未复权收盘价 · 差额按原始数值计算</small>`;
}

function excerpt(markdown: string) {
  const paragraphs = markdown
    .split(/\n\s*\n/)
    .map((p) =>
      p
        .replace(/^#{1,6}\s+.*$/gm, "")
        .replace(/\*\*|`/g, "")
        .trim(),
    )
    .filter((p) => p && !p.startsWith("|") && !/^(研究判断|结论|判断)[：:]?$/.test(p));
  const first = paragraphs.find((p) => /^(结论|判断)[：:]/.test(p)) ?? paragraphs[0] ?? "展开查看原文";
  const lead = first.replace(/^结论[：:]\s*/, "").split(/(?<=[。！？])/, 1)[0];
  return lead.length > 145 ? "详见下方报告中的完整判断。" : lead;
}

type Manager = NonNullable<Brief["manager"]>;

function expandable(text: string, body: string) {
  if (text.length <= 110) return body;
  const subject = text.match(/^(.{6,72}?)[。：；！？，]/u)?.[1];
  const preview =
    subject ??
    Array.from(text)
      .slice(0, 64)
      .join("")
      .replace(/[0-9.,%+×-]+$/, "");
  return `<details class="explain"><summary>${esc(preview)}…　展开</summary>${body}</details>`;
}

const sourceLabels = new Map([
  ["used", "已采用"], ["verified", "已核对"], ["fallback", "已切换备用"], ["conflict", "有冲突"],
  ["unavailable", "不可用"], ["disabled", "未启用"], ["empty", "无匹配"],
]);

function dataSources(m: Manager) {
  if (!("sources" in m) || !Array.isArray(m.sources)) return "";
  const rows = m.sources.filter((s) =>
    sourceLabels.has(s?.status) && typeof s.scope === "string" && typeof s.provider === "string" && typeof s.detail === "string",
  );
  if (!rows.length) return "";
  const providers = new Set(rows.filter((s) => ["used", "verified", "fallback"].includes(s.status)).map((s) => s.provider));
  const summary = ["数据来源", m.priceQuality ? esc(m.priceQuality) : "", [...providers].map(esc).join("、")];
  for (const [status, label] of [["fallback", "备用"], ["conflict", "冲突"], ["unavailable", "不可用"]]) {
    const count = rows.filter((s) => s.status === status).length;
    if (count) summary.push(`<span class="source-${status}">${label} ${count} 项</span>`);
  }
  return `<details class="data-sources"><summary>${summary.filter(Boolean).join(" · ")}</summary>
    ${rows.map((s) => `<div><strong>${esc(s.scope)}</strong><span>${esc(s.provider)}</span><span class="source-${s.status}">${sourceLabels.get(s.status)}</span><span>${esc(s.detail)}</span></div>`).join("")}
  </details>`;
}

function quality(m: Manager, link: (n: number) => string) {
  const caution = m.conflicts.length || m.gaps.length || m.status === "conflict" || m.status === "limited";
  const line = (v: string) =>
    expandable(
      v,
      esc(v).replace(/\[(\d+)\]/g, (full, n) => link(Number(n)) || full),
    );
  const issues = (label: string, lines: string[]) => {
    if (!lines.length) return "";
    const more =
      lines.length > 1 ? `<details><summary>另有 ${lines.length - 1} 项</summary>${lines.slice(1).map(line).join("<br>")}</details>` : "";
    return `<div><b>${label}</b><div>${line(lines[0])}${more}</div></div>`;
  };
  return `<section class="quality${caution ? " caution" : ""}"><h3>${esc(m.headline)}</h3>
    ${issues("仍有分歧", m.conflicts)}${issues("证据缺口", m.gaps)}${dataSources(m)}</section>`;
}

function managerPlan(m: Manager, link: (n: number) => string) {
  if (!m.tasks.length && !m.checks.length) return "";
  const followUps = m.tasks.filter((task) => task.round > 1).length;
  return `<details class="manager-plan"><summary>研究经理 · 分工与核查${followUps ? " · 补查 " + followUps + " 项" : ""}</summary>
    ${m.planning ? `<div><b>${m.planning.source==="ai"?"AI 研究经理选人":"规则回退"}</b><span>${esc(m.planning.reason)}</span></div>`:""}
    ${m.tasks.map((t) => `<div><b>${t.round === 1 ? "首轮" : "补查" + (m.host ? " " + (t.round - 1) : "")} · ${esc(t.role)} ${link(t.ref)}</b><div>${expandable(t.purpose, esc(t.purpose))}</div></div>`).join("")}
    ${m.host ? `<div><b>结束原因</b><span>${esc(m.host.stop)}</span></div><div><b>资料快照</b><span>${stamp(m.host.asOf)} · ${esc(m.host.contextId.slice(0, 12))}</span></div>` : ""}
    ${m.checks.length ? `<div><b>核查记录</b><span>${m.checks.map(esc).join("<br>")}</span></div>` : ""}
    ${m.skills?.length ? `<div><b>${m.host ? "交付时的技能版本" : "本次技能版本"}</b><small>${m.skills.map((s) => "atw:" + esc(s.name) + " · " + esc(s.digest.slice(0, 10))).join("　")}</small></div>` : ""}
  </details>`;
}

function judgment(b: Brief, link: (n: number) => string) {
  const trace = b.synthesis?.trace;
  if (!trace) return "";
  const comparisons = trace.hypotheses
    .map(
      (h) =>
        `<div><b>${esc(h.name)} ${h.refs.map(link).join("")}</b>
      <div>${expandable(h.support, esc(h.support))}</div>
      <div>${expandable(h.against, esc(h.against))}</div>
      <div>${expandable(h.test, esc(h.test))}</div></div>`,
    )
    .join("");
  const weights = trace.weights
    .map(
      (w) => `<div><b>${esc(b.steps[w.ref - 1]?.title)} ${link(w.ref)}</b><div><strong>${esc(w.use)}</strong>　${esc(w.why)}</div></div>`,
    )
    .join("");
  return `<details class="pm"><summary>投资经理如何判断 · ${trace.hypotheses.length} 种解释 · ${trace.weights.length} 份意见</summary>
    <div class="theories"><div><b>可能原因</b><b>支持依据</b><b>反证或局限</b><b>如何验证</b></div>${comparisons}</div>
    <div class="weights">${weights}</div></details>`;
}

function headlineLink(title: string, link: string) {
  const url = URL.parse(link);
  return url?.protocol === "https:" && !url.username && !url.password && !url.port
    ? `<a href="${esc(url.href)}" target="_blank" rel="noopener noreferrer">${esc(title)} · ${esc(url.hostname)} ↗</a>`
    : esc(title);
}

function filingTitle(title: string, url: string) {
  const source = URL.parse(url);
  const official =
    source?.protocol === "https:" &&
    !source.username &&
    !source.password &&
    !source.port &&
    /(^|\.)(sec\.gov|nvidia\.com)$/.test(source.hostname);
  return official ? `<a href="${esc(source.href)}" target="_blank" rel="noopener noreferrer">${esc(title)} ↗</a>` : esc(title);
}

function governanceLabel(title: string) {
  if (/\bCEO Transition$/i.test(title)) return "CEO 变更公告";
  if (/\bReinstates\b.*\bCEO\b/i.test(title)) return "CEO 复任公告";
  return title;
}

function hostSources(b: Brief, id: (n: number) => string) {
  const sources = b.steps.flatMap((s, i) => (s.external ? [{ item: s.external, ref: i + 1 }] : []));
  if (!sources.length) return "";
  const moves = b.steps.find((s) => s.market)?.moves;
  function comparison(date: string) {
    const m = moves?.find((row) => row.day === date);
    if (!m) return "无当日可比收盘数据";
    const diff = (m.stock - m.spy) * 100;
    const split = m.split;
    const phases = split ? "　开盘跳空 " + pct(split.gap.stock) + "，盘中 " + pct(split.intraday.stock) : "";
    return (
      esc(b.symbol) +
      " " +
      pct(m.stock) +
      "　SPY " +
      pct(m.spy) +
      "　相差 " +
      (diff > 0 ? "+" : "") +
      diff.toFixed(2) +
      " 个百分点" +
      phases
    );
  }
  const rows = sources
    .sort((a, b) => a.item.published.localeCompare(b.item.published))
    .map(({ item, ref }) => {
      const title = headlineLink(item.title, item.url);
      const occurred =
        item.occurred && item.occurred !== item.published
          ? `<small>发生于 ${esc(item.occurred)}　${comparison(item.occurred)}</small>`
          : "";
      return `<div id="${id(ref)}"><time>${esc(item.published)}<br>资料公开</time><div>
      <b>[${ref}] ${title}</b><div>${esc(item.detail)}</div>
      ${item.topic === "event" ? occurred + "<small>公开日　" + comparison(item.published) + "</small>" : ""}
      <div>判断与局限 · ${esc(item.impact)}</div></div></div>`;
    });
  return `<section class="dates host-sources"><h3>AI 补充资料与影响</h3><small>来源需独立核实。同期涨跌不能证明因果，盘后公开的资料不能解释当日收盘。</small>${rows.join("")}</section>`;
}

function eventComparison(brief: Brief) {
  const rows = brief.steps.find((s) => s.studies?.length)?.studies;
  if (!rows?.length) return "";
  return `<details class="timeline studies"><summary>异动日对照 · ${rows.length} 个交易日</summary>
    <small>美东时间 · 前一交易日收盘至当日收盘前。盘中报道不能解释开盘跳空。新闻标题仅供追查，时间先后不能证明因果。</small>
    ${rows
      .map(({ move, news }) => {
        const price = (label: string, r: Pick<typeof move, "stock" | "spy">) =>
          `<div><small>${label}</small><b class="${r.stock < 0 ? "warn" : "ok"}">${pct(r.stock)}</b>　SPY ${pct(r.spy)}<br><small>相差 ${r.stock > r.spy ? "+" : ""}${((r.stock - r.spy) * 100).toFixed(2)} 个百分点</small></div>`;
        const leads = news?.leads
          .map((item) => {
            const url = URL.parse(item.url);
            const title =
              url?.protocol === "https:" && !url.username && !url.password && !url.port
                ? `<a href="${esc(url.href)}" target="_blank" rel="noopener noreferrer">${esc(item.title)} ↗</a>`
                : esc(item.title);
            return `<div><time>${esc(item.timeET)} · ${esc(item.phase)}</time><span>${item.tickerInTitle === false ? "<small>标题未含代码 · </small>" : ""}${title}</span></div>`;
          })
          .join("");
        return `<section><strong>${esc(move.day)} · ${esc(brief.symbol)}</strong><div class="study-moves">${price("全天", move)}${move.split ? price("隔夜跳空", move.split.gap) + price("盘中", move.split.intraday) : "开盘价不足，无法分解"}</div>
      <small>${news ? "Massive · " + esc(news.detail) : "未查询历史新闻，仅作行情对照。"}</small><div class="study-leads">${leads ?? ""}</div></section>`;
      })
      .join("")}</details>`;
}

function timeline(b: Brief, id: (n: number) => string) {
  const entries: { date: string; html: string }[] = [];
  const sources: string[] = [];
  for (const [i, s] of b.steps.entries()) {
    if (s.state === "missing" || s.state === "opinion" || (!s.moves?.length && !s.disclosures?.length)) continue;
    const ref = `<small class="number">[${i + 1}]</small>`;
    sources.push(`<div id="${id(i + 1)}">${ref} ${esc(s.title)} · ${esc(s.why)}</div>`);
    for (const m of s.moves ?? [])
      entries.push({
        date: m.day,
        html: `${ref} ${esc(b.symbol)} <strong class="${m.stock < 0 ? "warn" : "ok"}">${pct(m.stock)}</strong>　SPY ${pct(m.spy)}`,
      });
    for (const d of s.disclosures ?? [])
      entries.push({ date: d.date, html: `${ref} ${filingTitle(d.title, d.url)}<div>${esc(d.detail)}</div>` });
  }
  if (!entries.length) return "";
  const rows = entries
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((e) => `<div><time>${esc(e.date)}</time><div>${e.html}</div></div>`)
    .join("");
  return `<details class="timeline"><summary>按日核对行情与披露 · ${entries.length} 条</summary>
    <small>披露日可能晚于事件发生日。日期相近不能证明因果关系。</small>
    <div class="sources">${sources.join("")}</div><div class="dates">${rows}</div></details>`;
}

function briefing(board: Board) {
  if (!board.briefs?.length) return "";
  return `<section class="briefs"><h4>研究委托 · 最近 ${board.briefs.length} 份（最多 20 份）</h4>${board.briefs
    .map((b, i) => {
      const opinions = b.steps.filter((s) => s.state === "opinion");
      const missing = b.steps.filter((s) => s.state === "missing");
      const metrics = marketView(b);
      const marketIndex = b.steps.findIndex((s) => s.state === "done" && s.title === "近期表现与市场对照");
      const market = b.steps[marketIndex];
      const facts = b.steps.filter(
        (s) =>
          !["opinion", "missing"].includes(s.state) &&
          !s.external &&
          !s.disclosures?.length &&
          !s.moves?.length &&
          !(metrics && s.title === "近期表现与市场对照"),
      );
      const ref = (s: Brief["steps"][number]) => `<small class="number">[${b.steps.indexOf(s) + 1}]</small>`;
      const note = b.synthesis;
      const keyEvents = governance(b.steps.flatMap((s) => s.disclosures ?? []));
      const mode = b.manager?.host
        ? "AI 主导研究"
        : b.automatic
          ? b.experts
            ? b.manager?.planning?.source==="ai"?"自主研究 · AI 研究经理选人":b.manager?.planning?"自主研究 · 规则回退":"自主研究 · 程序派工"
            : "公开数据"
          : b.experts
            ? "专家研究"
            : "本地研究";
      const id = (n: number) => "source-" + i + "-" + n;
      const link = (n: number) =>
        Number.isInteger(n) && n > 0 && n <= b.steps.length ? ` <a href="#${id(n)}" class="ref" aria-label="查看依据 ${n}">[${n}]</a>` : "";
      const point = (p: NonNullable<Brief["synthesis"]>["answer"]) => esc(p.text) + p.refs.map(link).join("");
      return `<details class="brief" id="brief-${briefId(b)}"${i === 0 ? " open" : ""}>
 <summary><b>${esc(b.symbol)}</b>　${esc(b.question)} <small>${stamp(b.created)}</small></summary>
 <div class="briefbody">
 <small>${mode} · ${opinions.length} 份${b.manager?.host ? "分析记录" : "专家意见"} · 未形成新决议${b.caseId ? " · 议题 " + esc(b.caseId) : ""}</small>
 ${b.manager ? quality(b.manager, link) : ""}
 ${keyEvents.length && !b.manager?.host ? `<div class="key-events"><b>管理层披露</b>　${keyEvents.map((d) => esc(d.date) + " " + filingTitle(governanceLabel(d.title), d.url)).join("　·　")}</div>` : ""}
 ${
   note
     ? `<div class="lead"><small>${note.trace ? "投资经理研究判断" : "研究判断"} · 需独立核实</small><div class="answer">${expandable(note.answer.text, point(note.answer))}</div>
 ${[
   ...(note.trace ? [[b.manager?.inspection === "incomplete" ? "归因假设" : "涨跌归因", note.trace.driver]] : []),
   ["主要依据", note.reason],
   ["反证与局限", note.challenge],
   ["下一步", note.next],
 ]
   .map(
     ([label, p]) => `<div class="key"><b>${label}</b> ${expandable((p as typeof note.answer).text, point(p as typeof note.answer))}</div>`,
   )
   .join("")}</div>`
     : ""
 }
 ${opinions.length && !note ? `<div class="verdict">${opinions.map((s) => `<div><small>${esc(s.title)} · 结论摘录 ${ref(s)}</small><h3>${esc(excerpt(s.finding))}</h3></div>`).join("")}</div>` : ""}
 ${!opinions.length && !note && !b.manager ? `<p>${esc(b.summary)}</p>` : ""}
 ${
   b.manager?.feedback?.length
     ? `<section class="checks"><b>上次复盘带来的核查问题</b>${b.manager.feedback
         .map((f, index) => {
           const reply = note?.trace?.rechecks?.[index];
           return `<div><strong>决议 ${short(f.decisionId)} · ${esc(f.revision)}</strong><span>${esc(f.check)}<br>本轮核查 · ${reply ? point(reply) : "未收到可核对的答复"}</span></div>`;
         })
         .join("")}<small>历史评分只用于提出问题，不能作为本次投资依据。</small></section>`
     : ""
 }
 ${hostSources(b, id)}
 ${judgment(b, link)}
 ${eventComparison(b)}
 ${timeline(b, id)}
 ${b.manager ? managerPlan(b.manager, link) : ""}
 ${note && (b.manager?.host || b.automatic) && b.manager?.status!=="conflict" && b.manager?.inspection!=="incomplete" && metrics ? `<details><summary>交给 ATW 评估</summary><p>提交前复核标的、收盘日与证据。会调用模型，不下单。</p><code>just atw review ${esc(b.symbol)} --brief ${briefId(b)}</code></details>`:""}
 ${metrics && !market.moves?.length && !market.disclosures?.length ? `<section id="${id(marketIndex + 1)}">${metrics}</section>` : metrics}
 ${facts.map((s) => `<section class="fact" id="${id(b.steps.indexOf(s) + 1)}"><b>${ref(s)} ${esc(s.title)}</b>${s.scenarios?.length ? `<div class="scenarios">${s.scenarios.map((x) => `<div><small>期末市盈率 ${esc(x.multiple)}×</small><b>${esc(x.growth)}</b></div>`).join("")}</div><small>所需 EPS 年复合增长率</small><p>${esc(s.finding.split("期末市盈率与所需")[0])}平台 EPS 口径未核实。</p>` : `<p>${esc(s.finding)}</p>`}<small>${esc(s.why)}</small></section>`).join("")}
 ${missing.length ? `<section class="checks"><b>${b.manager?.host ? "取数时的缺口" : b.automatic ? "待核实" : "本地记录缺口"} · ${missing.length} 项</b>${missing.map((s) => `<div id="${id(b.steps.indexOf(s) + 1)}"><strong>${ref(s)} ${esc(s.title)}</strong><span>${esc(s.finding)} ${esc(s.next)}</span></div>`).join("")}</section>` : ""}
 ${opinions.map((s) => `<details class="expert-report"><summary id="${id(b.steps.indexOf(s) + 1)}">${ref(s)} ${esc(s.title)} · 查看完整报告</summary><div class="opinion">${renderOpinion(s.finding)}<small>${esc(s.why)}</small></div></details>`).join("")}
 </div></details>`;
    })
    .join("")}</section>`;
}
const style = `
.guide{padding:10px 14px;border-radius:8px;background:var(--accent-soft);color:var(--accent);overflow-wrap:anywhere}.guide code{white-space:pre-wrap}
.brief{border:1px solid var(--line);border-radius:12px;background:var(--card);overflow-wrap:anywhere;color:var(--ink);font-size:15px}
.brief>summary{padding:15px 22px;font-size:17px}.brief>summary b{color:var(--accent)}.brief>summary small{float:right}
.briefbody{padding:0 22px 16px}.briefbody>small{display:block;margin-top:-7px}
.brief .explain{margin:0;color:inherit;font-size:inherit}.brief .explain summary{padding:0;color:inherit;font-weight:inherit}.brief .key .explain{display:inline}.lead .key{margin-top:8px}
.host-sources{font-size:14px}.host-sources small{display:block;color:var(--ink2)}
.key-events{font-size:14px;margin-top:12px}.key-events b{font-weight:600}
.quality{margin-top:14px;padding:12px 16px;background:var(--bg);border-radius:7px}
.quality.caution{background:var(--warn-soft)}.quality b{color:var(--warn)}
.data-sources{margin-top:8px}.data-sources summary,.data-sources strong{font-weight:550;color:var(--ink)}
.data-sources>div{display:grid;grid-template-columns:minmax(6em,1fr) minmax(8em,1.5fr) 5.5em minmax(0,4fr);gap:4px 12px;border-top:1px solid var(--line);padding-top:6px;margin-top:6px}
.source-verified{color:var(--accent)}.source-fallback{color:var(--ink);font-weight:600}.source-conflict,.source-unavailable{color:var(--warn)}
@media(max-width:740px){.data-sources>div{grid-template-columns:1fr auto}.data-sources>div span:first-of-type{grid-row:2}.data-sources>div span:last-child{grid-column:1/-1}}
.quality>div,.manager-plan>div{display:grid;grid-template-columns:5em minmax(0,1fr);gap:4px 16px;font-size:14px;margin-top:6px;color:var(--ink)}
.manager-plan>div{grid-template-columns:14em minmax(0,1fr);padding-top:6px;border-top:1px solid var(--line)}
.manager-plan summary,.pm summary,.timeline summary{font-weight:550;font-size:14px}.manager-plan b{font-weight:500}
.studies section{padding:12px 0;border-bottom:1px solid var(--line)}
.study-moves{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin:8px 0}.study-moves small:first-child{display:block}.study-moves b{font-size:18px}
.study-leads>div{display:grid;grid-template-columns:14em 1fr;gap:8px;margin-top:5px}.study-leads time{color:var(--ink2)}
@media(max-width:700px){.study-leads>div{display:block}.study-leads time{display:block}.study-moves{grid-template-columns:1fr}.study-moves small:first-child{display:inline-block;min-width:6em}}
.pm,.timeline{font-size:14px;color:var(--ink)}
.pm>summary,.timeline>summary{color:var(--accent)}
.theories,.dates,.weights{margin-top:10px}.theories>div,.dates>div,.weights>div{display:grid;gap:6px 18px;padding:9px 0;border-bottom:1px solid var(--line);grid-template-columns:1fr repeat(3,1.55fr)}
.theories>div:first-child,.dates time,.sources{color:var(--ink2);font-size:13px}
.weights strong,.theories>div:first-child b{font-weight:500;color:var(--accent)}.weights>div{grid-template-columns:minmax(13em,1fr) 4fr}
.dates>div{grid-template-columns:7em 1fr}.dates time{font-variant-numeric:tabular-nums}
@media(max-width:700px){.theories>div,.weights>div,.dates>div{grid-template-columns:1fr}.theories>div:first-child{display:none}.theories>div div:nth-child(2)::before{content:"支持依据　"}.theories>div div:nth-child(3)::before{content:"反证或局限　"}.theories>div div:nth-child(4)::before{content:"如何验证　"}.theories>div div::before{color:var(--ink2)}}
.quality+.lead{background:transparent;padding:0 0 6px}
@media(max-width:700px){.manager-plan>div,.quality>div{grid-template-columns:1fr}.quality+.lead .answer{font-size:17px}}
.verdict,.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(270px,100%),1fr));gap:14px;margin:15px 0}
.verdict>div,.lead{background:var(--accent-soft);padding:14px 18px;border-radius:8px}
.lead{margin-top:15px}.lead .answer{font-size:20px}.lead .key b{display:inline-block;min-width:95px;color:var(--accent)}
.verdict h3,.lead .answer{margin-top:6px;font-weight:550;line-height:1.65}.verdict small,.lead small,.ref{color:var(--accent);font-weight:600}
.ref,.number{font-size:12px;font-variant-numeric:tabular-nums}
.metrics{grid-template-columns:repeat(4,1fr);gap:0;margin-bottom:4px}.metrics>div+div{padding-left:22px;border-left:1px solid var(--line)}
.metrics strong{display:block;font-size:24px;font-weight:550}.period{display:block;margin-bottom:15px}
.scenarios{display:flex;gap:8px;margin-top:8px;flex-wrap:wrap}.scenarios>div{flex:1;min-width:125px;border-radius:6px;padding:8px 13px;background:var(--bg)}.scenarios b{display:block;font-size:20px}.checks,.fact{padding:12px 0;border-top:1px solid var(--line)}.fact p{white-space:pre-line;margin:4px 0}
.checks>b{color:var(--warn);font-size:14px}.checks>div{display:grid;grid-template-columns:175px 1fr;gap:8px;margin-top:6px;font-size:14px}
.checks strong{font-weight:500}.checks span{color:var(--ink2)}.briefbody :target{outline:2px solid var(--accent);outline-offset:3px;scroll-margin:30px}
.expert-report{border-top:1px solid var(--line);margin:0;color:var(--ink)}.expert-report summary{padding:12px 0;color:var(--accent);font-weight:600;font-size:15px}
.opinion{font-size:15px;line-height:1.85;max-width:900px;margin:0 auto 24px}.opinion :is(h3,h4,h5,h6){font-size:17px;letter-spacing:0;color:var(--ink);margin:18px 0 8px}
.opinion :is(ol,ul){display:block;padding-left:1.5em;font-size:inherit;list-style:disc}.opinion ol{list-style:decimal}.opinion li+li{margin-top:7px}
.opinion table{white-space:normal;min-width:560px;font-size:14px;line-height:1.65}.opinion .scroll{margin:12px 0}.opinion :is(th,td){text-align:left;vertical-align:top;padding:10px 12px}.opinion th{color:var(--ink);background:var(--accent-soft);font-weight:600}.opinion td:first-child{min-width:125px}
.opinion code{display:inline;padding:2px 4px}.opinion pre{white-space:pre-wrap}.opinion blockquote{margin:8px 0;padding-left:14px;border-left:3px solid var(--accent)}
@media(max-width:700px){.brief>summary{padding:14px}.briefbody{padding:0 14px 12px}.brief>summary small{float:none;display:block}.metrics{grid-template-columns:1fr 1fr;row-gap:10px}.metrics>div:nth-child(odd){border:0;padding:0}.metrics strong{font-size:21px}.checks>div{display:block}.checks strong{display:block}.verdict h3{font-size:15px}}
*{box-sizing:border-box}body{margin:0;color:var(--ink);font:14px/1.6 system-ui,"PingFang SC",sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1240px;margin:auto;padding:24px 4vw 60px}header,.line,nav{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
header{border-bottom:1px solid var(--line);padding-bottom:18px}header .rtp-theme{margin-left:auto}header strong{letter-spacing:.1em}header strong b{color:var(--accent);font:700 25px Georgia}
header a:last-of-type{margin-right:auto}a,.ok,.tag{color:var(--accent)}a{text-decoration:none}a:hover{text-decoration:underline}
h1,h2,h3,p{margin:0}h1,h2{font-family:var(--serif);font-weight:500;line-height:1.3}h1{font-size:30px;font-weight:500;margin:26px 0 6px}h2{font-size:28px}
h3{font-size:17px}h4{color:var(--ink2);letter-spacing:.08em;font-weight:500;margin:24px 0 8px}small,details,.muted,caption{color:var(--ink2);font-size:13px}
.line small{margin-left:auto}.warn{color:var(--warn)}.tag{background:var(--accent-soft);font-size:12px;padding:3px 9px;border-radius:5px}
button,input{font:inherit;color:inherit;background:none;border:0;cursor:pointer;text-align:left}
:focus-visible{outline:2px solid var(--accent)!important;outline-offset:2px}
nav{gap:22px;margin:18px 0;border-bottom:1px solid var(--line)}
nav button{border-bottom:2px solid transparent;color:var(--ink2);padding:10px 0}
nav button[aria-pressed=true]{color:var(--accent);border-color:currentColor}nav b{margin-left:6px}
.layout{display:grid;grid-template-columns:minmax(240px,30%) minmax(0,1fr);gap:32px}
aside{min-width:0;max-height:78vh;overflow:auto;padding:4px;position:sticky;top:12px;align-self:start}
input{border:1px solid var(--line);border-radius:7px;width:100%;cursor:text;padding:9px 12px;background:var(--card);margin-bottom:10px}
aside button{display:block;width:100%;padding:16px;border-bottom:1px solid var(--line);overflow-wrap:anywhere}
aside button:hover{background:var(--card)}aside button[aria-pressed=true]{border-left:3px solid var(--accent);padding-left:13px;background:var(--accent-soft)}
aside button span{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;margin:4px 0}
aside button strong{font-size:17px}aside button small{float:right;margin-top:3px}
article,.study{min-width:0;overflow-wrap:anywhere}article{padding:4px 0}.question{font-size:16px;margin-top:10px;line-height:1.8}
.run,.study,.rule{background:var(--card);border:1px solid var(--line);padding:20px;border-radius:10px;margin-bottom:12px}
.rule{padding:12px 18px;border-left:3px solid var(--accent)}p{margin-top:8px;white-space:pre-wrap}
.review{padding:12px 14px;background:var(--accent-soft);margin-top:14px;border-radius:6px}.review b{color:var(--accent)}
details{margin-top:12px}summary{cursor:pointer}details p{white-space:normal}code{display:block;padding:9px;background:var(--bg);margin-top:12px;user-select:all}
ol{display:flex;gap:8px 16px;flex-wrap:wrap;padding:0;list-style:none;font-size:13px}
.scroll{overflow:auto}table{width:100%;white-space:nowrap;border-collapse:collapse;font-size:13px}caption{text-align:left;margin:18px 0 4px}td,th{padding:7px;text-align:right;border-bottom:1px solid var(--line)}th{font-weight:400;color:var(--ink2)}td:first-child,th:first-child{text-align:left}
.empty{border:1px dashed var(--line);padding:40px 20px;text-align:center;color:var(--ink2);border-radius:10px}
[hidden]{display:none!important}
@media(max-width:740px){main{padding:14px}header,nav{gap:8px 14px}nav{display:grid;grid-template-columns:repeat(3,1fr);gap:2px 8px}.layout{display:block}aside{position:static;max-height:245px;margin-bottom:16px}.run,.study{padding:14px}nav button{padding:4px 0}.line{gap:6px}.line small{margin-left:0}h1{font-size:24px}}
`;

type TimelineItem = { at: string; title: string; detail: string; target: string };

function evidenceView(evidence?: string) {
  if (!evidence) return "";
  const url = URL.parse(evidence.match(/https:\/\/[^\s〔〕]+/u)?.[0] ?? "");
  const verifiedHost = url && /(^|\.)(house\.gov|senate\.gov|sec\.gov|nvidia\.com)$/i.test(url.hostname);
  const summary = evidence.includes("同期背景") ? "同期背景 · 未确认是同一事件" :
    evidence.startsWith("原文节选") ? "查看原文节选" : evidence.startsWith("官方索引") ? "仅有申报索引" : "仅有标题 · 缺少官方原文";
  const detail = verifiedHost ? evidence.replace(url.href + " · ", "") : evidence;
  return `<details><summary>${summary}</summary><p>${esc(detail)}</p>${verifiedHost ? headlineLink("官方页面", url.href) : ""}</details>`;
}

function researchPanel(board: Board, today: string) {
  const rows = (board.researchWatches ?? []).map(w => {
    const stopped = w.state === "stopped";
    const active = !stopped && today <= w.expires;
    const status = stopped ? "已停止" : !active ? "已到期" : eventMode()==="off" || eventMode()==="invalid" ? "已暂停" :
      w.nextCheck > w.expires ? "定期核查结束" : "下次核查 " + w.nextCheck;
    const source = w.briefId.startsWith("run-") ? "run-" + w.briefId.slice(4) : "brief-" + w.briefId;
    const linked = w.briefId.startsWith("run-") || board.briefs?.some(b => briefId(b) === w.briefId);
    return `<details class="rule" id="thesis-${esc(w.symbol)}">
      <summary><b>${esc(w.symbol)} · ${esc(status)}</b>　跟踪至 ${esc(w.expires)}</summary>
      <small>基准 · ${stamp(w.created)}　${linked ? `<a href="#${esc(source)}">查看原判断 ›</a>` : short(w.briefId)}</small>
      <p><b>原判断</b>　${esc(w.thesis)}</p><p><b>反证与局限</b>　${esc(w.counter)}</p>
      <p><b>复核条件</b>　${esc(w.next)}</p>
      ${active ? `<small>在 Pi 中停止研究跟踪　<kbd>/atw:watchlist stop ${esc(w.symbol)}</kbd>　原决议的监控条件继续生效。</small>` : ""}
    </details>`;
  });
  return `<section id="research-watch" class="study"><div class="line"><h3>研究假设跟踪</h3>
    <small>新简报 · ${process.env.ATW_RESEARCH_WATCH === "auto" ? "自动加入" : "手动加入"}</small></div>
    <p class="muted">重大事件触发核查，另每 5 个交易日检查一次，最长 20 个交易日。复核只更新研究意见。</p>
    ${rows.join("") || "<p>在 Pi 中输入 <kbd>/atw:watchlist add NVDA</kbd> 可跟踪已交付的简报。</p>"}</section>`;
}

function eventPanel(board: Board) {
  const mode = eventMode();
  const names = { off: "自动检查已关闭", invalid: "配置有误，已暂停", notify: "记录并提醒", resume: "自动复核" };
  const { checks, items } = board.events ?? { checks: [], items: [] };
  const states = new Map(board.cases.flatMap(c => c.runs.map(r => [r.id, r.state] as const)));
  const log = checks.map(c => `<p>${esc(c.symbol)} · ${stamp(c.at)} · ${c.errors.length
    ? `<span class="warn">${esc(c.errors.join("，"))}</span>` : "已检查"}</p>`);
  const rows = items.map((e,i) => {
    const state = e.runId && states.get(e.runId);
    const link = state ? `<a href="#run-${esc(e.runId)}">复核${label(state)} ›</a>` : "仅记录，未关联复核";
    return `<div class="rule" id="event-${i}"><b>${esc(e.symbol)} · ${esc(e.category)}</b>　${link}
      <div>${headlineLink(e.title, e.url)}</div><small>${esc(e.source)} · 发布 ${stamp(e.published)} · 发现 ${stamp(e.detected)}</small>${evidenceView(e.evidence)}</div>`;
  });
  return `<section class="study" id="event-watch"><div class="line"><h3>重大事件</h3><small>${names[mode]}</small></div>
    <p class="muted">跟踪研究假设和有生效条件的决议。新闻标题是待核实线索，不能据此判定涨跌原因。</p>
    ${!process.env.SEC_USER_AGENT ? "<small>SEC 申报源未配置，本次不含自动查询的 SEC 原文。</small>" : ""}
    ${mode === "off" ? '<p>在终端运行 <kbd>just atw events</kbd> 可联网预览一次，不保存、不调用模型。</p>' : ""}
    ${log.length ? `<details><summary>各标的最近检查 · ${checks.length} 只</summary>${log.join("")}</details>` : '<p>尚无已保存的检查记录。</p>'}
    ${rows.length ? `<h4>最近线索 · ${rows.length} 条</h4>${rows.join("")}` : ""}
    </section>`;
}

function overview(board: Board, status: Status, pending: number) {
  const history = new Map<string, TimelineItem[]>();
  function add(symbol: string, at: string, title: string, detail: string, target: string) {
    if (!history.has(symbol)) history.set(symbol, []);
    history.get(symbol)!.push({ at, title, detail, target });
  }
  const briefs = board.briefs ?? [];
  const priorities: string[] = [];
  const noProposal = new Set<string>();
  const eventSources = new Map(board.events?.items.filter(e => e.runId).map(e => [e.runId, e]));
  function priority(target: string, title: string, reason: string) {
    priorities.push(`<a href="#${esc(target)}"><b>${esc(title)}</b><span>${esc(reason)}</span><i>›</i></a>`);
  }
  for (const issue of status.problems) priority("monitor", "后台任务", issue);
  const today = localParts(Date.parse(status.generated), "America/New_York").date;
  const watching = new Set<string>();
  for (const w of board.researchWatches ?? []) {
    if (w.state !== "active" || w.expires < today) continue;
    if (["resume", "notify"].includes(eventMode())) watching.add(w.symbol);
    add(w.symbol, w.created, "研究假设", w.thesis, "thesis-" + w.symbol);
  }
  const failed = board.events?.checks.filter(c => c.errors.length && (watching.has(c.symbol) || status.open.some(w => w.symbol === c.symbol))) ?? [];
  if (failed.length) priority("event-watch", "事件检查不完整", failed.map(c => c.symbol).join("、") + " · 查看来源和原因");
  board.events?.items.forEach((e, i) => {
    add(e.symbol, e.detected, "线索 · " + e.category, e.title, "event-" + i);
    if (i < 3 && !e.runId && Date.parse(status.generated) - Date.parse(e.detected) <= 86400000)
      priority("event-" + i, e.symbol + " · 待核实线索", e.title);
  });
  for (const c of board.cases) {
    const target = "case-" + c.id;
    if (c.closedAt) add(c.symbol, c.closedAt, "议题已关闭", c.question, target);
    if (!c.runs.length) add(c.symbol, c.created, "待启动", c.question, target);
    for (const r of c.runs) {
      const stage = r.workflow === "legacy@1" ? "历史决议" : isWatch(r) ? "持续监控" : r.baseDecisionId ? "复评" : "初评";
      add(c.symbol, r.decidedAt ?? r.created, stage + " · " + result(r), excerpt(r.update?.change ?? r.missing ?? r.reason ?? c.question), "run-" + r.id);
    }
    const latest = c.runs[0];
    const noPlan = latest?.missing && !isWatch(latest);
    if (!c.closedAt && latest) {
      const source = eventSources.get(latest.id);
      if (isWatch(latest) && latest.state === "done") {
        if (Date.parse(status.generated) - Date.parse(latest.created) <= 86400000) {
          const summary = latest.update ? latest.update.impact + " · " + latest.update.change : latest.missing?.replace(/^重大事件复核，保留原决议与监控条件。\s*/, "");
          priority("run-" + latest.id, c.symbol + " · " + result(latest), excerpt(summary || "查看投资经理的复核意见"));
        }
      } else if (source) {
        priority("run-" + latest.id, c.symbol + " · " + result(latest), source.category + " · " + source.title);
      } else if (todo(c) || (noPlan && !noProposal.has(c.symbol))) {
        priority("run-" + latest.id, c.symbol + " · " + result(latest), excerpt(latest.missing || latest.error || c.question));
      }
      if (noPlan) noProposal.add(c.symbol);
    }
    for (const h of c.hits) add(c.symbol, h.detected, "触发复查", h.day + (h.close === null ? "" : " · 收盘 " + price(h.close)), target);
    for (const r of c.responses) add(c.symbol, r.created, "个人回应", label(r.choice), target);
    for (const s of c.scores) {
      const run = c.runs.find((r) => r.decisionId === s.decisionId);
      const link = run ? "run-" + run.id : target;
      add(c.symbol, s.created, "D+" + s.horizon + " · " + label(s.state), s.excess === null ? s.reason ?? "" : "超额 " + pct(s.excess), link);
      if (s.reviewedAt) add(c.symbol, s.reviewedAt, "D+" + s.horizon + " · 已复盘", "查看决议与归因", link);
    }
  }
  if (pending) priority("review", "待复盘", pending + " 个已评分窗口尚未记录反证与下次核查条件");
  briefs.forEach((b) => add(b.symbol, b.created, "研究简报", b.question, "brief-" + briefId(b)));
  board.research.forEach((r, i) => {
    if (r.symbol) add(r.symbol, r.asOf, label(r.method), r.summary, "study-" + i);
  });
  const active = new Set([...watching, ...status.open.map((e) => e.symbol)]);
  const rules = status.open.reduce((n, e) => n + e.lines.length, 0);
  const metrics = [
    ["监控标的", active.size, "monitor"],
    ["生效条件", rules, "monitor"],
    ["开放议题", board.cases.filter((c) => !c.closedAt).length, "committee"],
    ["待复盘窗口", pending, "review"],
  ];
  const latest = briefs[0];
  const agendaRows = agenda(status, 8, 6).map((a) => `<div><time>${a.date.getMonth() + 1}/${a.date.getDate()}　${esc(a.time)}</time><span>${esc(a.title)}</span></div>`);
  const sorted = [...history].map(([symbol, items]) => ({
    symbol,
    items: items.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)),
  })).sort((a, b) => Date.parse(b.items[0].at) - Date.parse(a.items[0].at));
  const lines = sorted.map(({symbol, items}) => {
    const latest = items[0];
    const rows = items.map((item) => `<a href="#${esc(item.target)}"><time>${stamp(item.at)}</time><b>${esc(item.title)}</b><span>${esc(item.detail)}</span><i>›</i></a>`).join("");
    return `<details class="stock-history" id="symbol-${esc(encodeURIComponent(symbol))}">
    <summary><strong>${esc(symbol)}</strong><span>${esc(latest.title)}</span><time>${stamp(latest.at)}</time><small>${watching.has(symbol) ? "研究跟踪中" : active.has(symbol) ? (noProposal.has(symbol) ? "另有旧决议监控中" : "监控中") : "无生效条件"}</small></summary>
    ${rows}</details>`;
  });
  return `<div class="stats">${metrics.map(([name, value, tab]) => `<a href="#${tab}">${name}<strong>${value}</strong></a>`).join("")}</div>
  ${latest ? `<a class="last-brief" href="#brief-${briefId(latest)}"><b>最新研究 · ${esc(latest.symbol)}</b><span>${esc(latest.summary || latest.question)}</span><time>${stamp(latest.created)} ›</time></a>` : ""}
  <div class="digest">
    <section><div class="line"><h3>需要关注</h3><a href="#committee">查看议题 ›</a></div>
      ${priorities.join("") || '<p class="muted">暂无待处理事项。</p>'}
    </section>
    <section><div class="line"><h3>近期日程</h3><a href="#monitor">事件表盘 ›</a></div>
      ${agendaRows.join("") || '<p class="muted">未来一周暂无排期。</p>'}
    </section>
  </div>
  <div class="line history-title"><h3>按标的追踪</h3><a href="#research-watch">研究跟踪 ›</a><a href="#event-watch">重大事件 ›</a><small>展开查看研究、决议与复评 · 简报仅含最近 20 份</small></div>
  ${lines.join("") || '<a href="#research">还没有记录，去研究中心发起委托 ›</a>'}`;
}

const workspaceStyle = `
main{max-width:1440px}
header strong{display:inline-flex;align-items:center;gap:8px;font-size:16px}
header .health{margin-right:auto;font-size:13px}
header a:last-of-type{margin-right:0}
.tabs{display:flex;gap:clamp(12px,3vw,40px);flex-wrap:wrap;margin:0 0 24px;border-bottom:1px solid var(--line)}
.tabs a{color:var(--ink2);padding:14px 0 11px;border-bottom:3px solid transparent;font-size:16px;font-weight:600}
.tabs a[aria-current]{color:var(--accent);border-color:currentColor}
.tabs a:hover{text-decoration:none;color:var(--ink)}
.stats,.digest{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px;margin:18px 0}
.stats a,.digest section,.stock-history{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 20px}
.stats a{color:var(--ink2);font-size:13px}
.stats a:hover,.stock-history[open]{border-color:var(--accent);text-decoration:none}
.stats strong{display:block;font:600 32px/1.25 system-ui;color:var(--ink);margin-top:5px}
.digest{grid-template-columns:minmax(0,1.4fr) minmax(0,1fr)}
.last-brief{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap;padding:13px 20px;background:var(--accent-soft);border-radius:10px;overflow-wrap:anywhere}
.last-brief span{color:var(--ink)}.last-brief time{margin-left:auto;font-size:13px}
.digest .line{justify-content:space-between;padding-bottom:10px}
.digest section>a,.digest section>div:not(.line),.stock-history a{display:grid;align-items:baseline;gap:12px;padding:11px 0;border-top:1px solid var(--line2);overflow-wrap:anywhere;color:var(--ink)}
.digest section>a{grid-template-columns:auto 1fr auto}
.digest section>a b{color:var(--warn)}
.digest section>div:not(.line){grid-template-columns:110px 1fr}
.digest section>a span,.stock-history a span{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.digest time,.stock-history time{color:var(--ink2);font-size:13px}
.digest i,.stock-history i{font-style:normal;color:var(--accent);font-weight:bold}
.history-title{margin-top:30px}
.stock-history{padding:0 20px;color:var(--ink);font-size:14px}
.stock-history summary{display:grid;align-items:center;grid-template-columns:12px 1fr 2fr 2fr 1fr;gap:12px;padding:15px 0}
.stock-history summary::before{content:"▸";color:var(--ink2)}
.stock-history[open] summary::before{content:"▾"}
.stock-history strong{color:var(--accent);font-size:16px}
.stock-history small{text-align:right}
.stock-history a{grid-template-columns:170px 160px 1fr auto;font-size:13px}
.stock-history a b{font-weight:500}
.stock-history a:hover,.digest section>a:hover{color:var(--accent);text-decoration:none}
.slot{scroll-margin-top:14px}
#monitor{line-height:1.45}
#monitor .dk-sym{color:var(--accent)}
#monitor .dk-clocks{flex-wrap:wrap}
@media(max-width:740px){
  .tabs{display:flex;flex-wrap:nowrap;overflow:auto;white-space:nowrap;gap:16px}
  .tabs a{font-size:14px}
  .stats{grid-template-columns:1fr 1fr;gap:8px}
  .stats a,.digest section,.stock-history{padding:10px 12px}
  .digest{grid-template-columns:1fr}
  .stock-history summary{grid-template-columns:12px 1fr 1.6fr;gap:5px;padding:0}
  .stock-history summary time{grid-column:2/4}
  .stock-history small{grid-column:2/4;text-align:left}
  .stock-history a{grid-template-columns:1fr auto;gap:4px;margin-top:8px}
  .stock-history a span{grid-column:1/-1}.stock-history a i{display:none}
  .digest section>a{grid-template-columns:1fr auto;gap:6px}
  .digest section>a span{grid-column:1/-1}
  .digest section>a i{grid-area:1 / 2}
  .brief .quality>div,.manager-plan>div,.brief .lead .key{display:block}
  header .rtp-theme{margin-left:0}
}
`;

const workspaceScript = `<script>{
  const tabs = [...document.querySelectorAll(".tabs a")];
  const panels = [...document.querySelectorAll("[data-panel]")];
  const filters = [...document.querySelectorAll("[data-filter]")];
  const items = [...document.querySelectorAll("[data-index]")];
  const views = [...document.querySelectorAll("#detail > article")];
  const search = document.querySelector("#cases input");
  let group = "0", index = 0;
  function update(){
    const q = search.value.trim().toLowerCase();
    filters.forEach(b=>b.setAttribute("aria-pressed",String(b.dataset.filter===group)));
    items.forEach(b=>b.hidden=!b.dataset.groups.split(" ").includes(group)||!(b.textContent+b.dataset.id).toLowerCase().includes(q));
    if(!items[index]||items[index].hidden) index=items.findIndex(b=>!b.hidden);
    document.getElementById("empty").hidden=index>=0;
    items.forEach((b,i)=>{b.setAttribute("aria-pressed",String(i===index));views[i].hidden=i!==index});
  }
  if (search) {
    filters.forEach(b=>b.onclick=()=>{group=b.dataset.filter;update()});
    items.forEach((b,i)=>b.onclick=()=>{index=i;update()});
    search.oninput=update;
    update();
  }

  function navigate() {
    const target=document.getElementById(location.hash.slice(1));
    const panel=target?.closest("[data-panel]") || panels[0];
    if (!panel) return;
    panels.forEach(p=>p.hidden=p!==panel);
    tabs.forEach(a=>{
      if (a.hash==="#"+panel.id) a.setAttribute("aria-current","page");
      else a.removeAttribute("aria-current");
    });
    const view=target?.closest("#detail > article");
    if(view){
      group="0";search.value="";index=views.indexOf(view);update();
    }
    if(target && target!==panel){
      for(let node=target;node && node!==panel;node=node.parentElement)
        if(node.tagName==="DETAILS") node.open=true;
      target.scrollIntoView({block:"start"});
    } else window.scrollTo(0,0);
  }
  if (panels.length) {
    window.addEventListener("hashchange",navigate);
    document.addEventListener("click",ev=>{
      const a=ev.target.closest("a");
      if(a && a.getAttribute("href")===location.hash){ev.preventDefault();navigate()}
    });
    navigate();
    setInterval(()=>{
      if (document.hidden || window.getSelection()?.toString()) return;
      const run = document.getElementById(location.hash.slice(1));
      if (run?.matches(".run[data-refresh]") && run.getClientRects().length) location.reload();
    },30000);
    setInterval(()=>{
      const monitor=document.getElementById("monitor");
      if (monitor && !monitor.hidden && !document.hidden && !document.querySelector(".dk-pop:not([hidden])") && !window.getSelection()?.toString()) location.reload();
    },300000);
  }
}</script>`;

function committee(board: Board, validation: boolean, alternate: boolean) {
  const { cases } = board;
  const filters = [
    ["全部议题", () => true],
    ["待处理", todo],
    [validation ? "已设规则" : "监控中", (c: BoardCase) => c.watches.some((w) => w.state === "armed")],
    ["待评分", (c: BoardCase) => c.scores.some((s) => s.state === "pending")],
    ["已关闭", (c: BoardCase) => !!c.closedAt],
  ] as const;
  return `<nav aria-label="筛选">${filters.map(([name, matches], i) => `<button data-filter="${i}">${name}<b>${cases.filter(matches).length}</b></button>`).join("")}
</nav>
  <div id="cases" class="layout">
  <aside><input type="search" placeholder="搜索标的、问题或议题编号" aria-label="搜索议题">
  ${cases
    .map(
      (
        c,
        i,
      ) => `<button data-index="${i}" data-id="${esc(c.id)}" data-groups="${filters.flatMap(([, test], n) => (test(c) ? [n] : [])).join(" ")}">
  <small class="${todo(c) ? "warn" : ""}">${c.closedAt ? "已关闭" : c.runs.length ? result(c.runs[0]) : "待启动"}</small><strong>${esc(c.symbol)}</strong>
  <span>${esc(c.question)}</span><small>${c.runs.length} 次评估</small><time>${esc(c.created.slice(0, 10))}</time></button>`,
    )
    .join("")}</aside>
  <div id="detail">${cases.map((c) => `<article hidden id="case-${esc(c.id)}">${caseView(c, board, validation)}</article>`).join("")}
  <div class="empty" id="empty">${cases.length ? "没有匹配的议题。" : board.briefs?.length ? '<a href="#research">研究简报已保存。可在研究中心查看提交投委会的条件。</a>' : `<h3>还没有议题</h3><p>先在终端提出一个研究问题。提交正式议题后，还能跟踪委员会决议。</p><code>just atw ask &quot;请研究 NVDA 是否值得投资&quot; --open</code>${alternate ? '<a href="atw-validation.html">查看独立验证记录 ↗</a>' : ""}`}</div></div></div>`;
}

const guide = `<details class="guide"><summary>发起研究委托</summary>
  <p>先看分工。只读本地行情，不联网、不调用模型，也不保存委托。</p>
  <code>just atw plan "请研究 NVDA 是否值得投资"</code>
  <p>把问题交给研究经理。下面的命令会联网、调用专家并按需补查，可能计费。</p>
  <code>just trader-mode "请研究 NVDA 是否值得投资" --open</code>
  <p>只采集公开数据并核查，不调用模型。</p>
  <code>just atw auto "研究 NVDA 财报" --data-only --open</code>
  <p>仅查询本地资料时，选择下面的命令。</p>
  <code>just atw ask "请研究 NVDA 是否值得投资" --open</code>
  <code>just atw ask "复查 NVDA 财报和投资逻辑" --open</code>
  <code>just atw ask "回测 NVDA 突破策略" --plan trading/examples/assessment-bt.json --open</code>
  <p>最后一条使用历史示例规则。为 ask 另加 --experts 可调用 AI 专家，可能计费。</p></details>`;

function panels(board: Board, validation: boolean, alternate: boolean, status?: Status) {
  if (board.error) return `<p role="alert" class="warn">${esc(board.error)}</p>`;
  const report = attributionReport(board);
  const pending = report.rows.filter((s) => s.attribution && !s.reviewedAt).length;
  const sections = [];
  if (status && !validation) {
    sections.push({ id: "today", name: "今日概览", body: overview(board, status, pending) });
  }
  const research = `${validation ? "" : guide}${briefing(board)}
    <h4>研究记录 · ${board.research.length}</h4>
    ${researchRows(board.research, true) || '<div class="empty">尚无研究记录。运行 just atw methods 查看可用方法。</div>'}`;
  sections.push({ id: "research", name: "研究中心", body: research });
  if (status && !validation) {
    sections.push({ id: "monitor", name: "持续监控", body: researchPanel(board, localParts(Date.parse(status.generated), "America/New_York").date) + renderHtml(status) + eventPanel(board) });
  }
  sections.push({ id: "committee", name: "投委会", body: committee(board, validation, alternate) });
  const review = attributionOverview(report, validation) || '<div class="empty">暂无可归因的评分。决议到达评分窗口后，可在这里对照市场和个股表现。</div>';
  sections.push({ id: "review", name: "复盘与归因", body: review });
  return `<nav class="tabs" aria-label="工作台">${sections.map(p => `<a href="#${p.id}">${p.name}</a>`).join("")}</nav>
    ${sections.map((p, i) => `<section class="slot" id="${p.id}" data-panel aria-label="${p.name}"${i ? " hidden" : ""}>${p.body}</section>`).join("")}`;
}

export function renderBoard(board: Board, generated: string, validation = false, alternate = false, status?: Status) {
  const title = validation ? "验证记录" : "投资工作台";
  const health = !status || validation ? "" : status.level === "error" ? "后台异常" : status.level === "attention" ? "近期有复评" : status.jobs.length ? "后台正常" : "未连接调度";
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">${THEME_HEAD}<meta name="viewport" content="width=device-width,initial-scale=1">
  <title>圆桌派 · ATW ${title}</title><link rel="icon" href="${FAVICON}"><style>${THEME_CSS}${style}${monitorStyle}${workspaceStyle}</style></head>
  <body><main><header><strong>${LOGO} 圆桌派 · ATW ${title}</strong>
  ${health ? `<a class="health ${status?.level === "error" ? "warn" : ""}" href="#monitor">● ${health}</a>` : ""}
  ${validation ? '<a href="atw.html">我的议题</a>' : alternate ? '<a href="atw-validation.html">验证记录 ↗</a>' : ""}${THEME_SWITCH}</header>
  <div class="line"><small class="${validation ? "warn" : "muted"}">${validation ? "验证快照 · 虚构持仓，不执行监控。" : "本地只读 · 运行 just dashboard 更新快照。"} 仅供研究，不下单。</small>
  <small>快照 ${stamp(generated)}</small></div>
  ${panels(board, validation, alternate, status)}
  </main>${workspaceScript}${THEME_JS}</body></html>`;
}

export function writeBoard(root: string, snapshot?: Status) {
  const dir = join(root, "reports");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "atw.html");
  const validation = join(root, ".atw-review", "validation.sqlite");
  const hasValidation = existsSync(validation);
  const board = readBoard(join(root, ".atw-review", "ledger.sqlite"));
  const status = board.error ? undefined : snapshot ?? collect(new Date(), root);
  const generated = status?.generated ?? new Date().toISOString();
  const save = (path: string, html: string) => {
    const temp = path + "." + process.pid + ".tmp";
    writeFileSync(temp, html, { mode: 0o600 });
    renameSync(temp, path);
  };
  save(file, renderBoard(board, generated, false, hasValidation, status));
  save(join(dir, "dashboard.html"), '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=atw.html"><title>ATW 投资工作台</title><a href="atw.html">打开工作台</a></html>');
  if (hasValidation) save(join(dir, "atw-validation.html"), renderBoard(readBoard(validation), generated, true));
  return file;
}
