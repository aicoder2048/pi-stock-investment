import { join } from "node:path";
import Value from "typebox/value";
import { EXPERTS } from "../committee";
import type { Brief } from "./ask";
import { loadContext } from "./context";
import { reviewedFeedback } from "./feedback";
import { finish, type ManagerReport } from "./manager";
import { readBoard } from "./queries";
import { validateSynthesis } from "./research";
import { skill } from "./skills";

import { hostSchema, type HostSource } from "./schemas";
export { hostSchema, type HostSource } from "./schemas";

function verifySource(item: HostSource, now: number) {
  const url = URL.parse(item.url);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port) throw Error("来源需使用公开 HTTPS 原文地址");
  for (const d of [item.published, item.occurred]) {
    if (d === undefined) continue;
    const at = Date.parse(d);
    if (!(at <= now) || new Date(at).toISOString().slice(0, 10) !== d) throw Error("来源日期无效或在未来 · " + d);
  }
}

export function hostBrief(root: string, input: unknown, now = Date.now()): Brief {
  if (!Value.Check(hostSchema, input)) {
    const error = Value.Errors(hostSchema, input)[0];
    throw Error("研究交付格式无效 · " + error.instancePath + " " + error.message + "。用 just atw brief --schema 核对。");
  }
  const { brief, daily, feedback, topics } = loadContext(root, input.contextId);
  if (input.symbol !== brief.symbol || !(Date.parse(brief.created) <= now)) throw Error("研究标的或快照时间不匹配");
  if (brief.caseId) {
    const board = readBoard(join(root, ".atw-review/ledger.sqlite"));
    if (board.error) throw Error(board.error);
    const current = reviewedFeedback(board, brief.symbol, brief.caseId, now);
    if (JSON.stringify(current) !== JSON.stringify(feedback)) throw Error("复盘问题已变化，请重新获取 context");
  }
  const steps = brief.steps;
  const manager: ManagerReport = {
    status: "data",
    headline: "仅保留研究记录，暂缓判断",
    host: { contextId: input.contextId, asOf: brief.created, stop: input.stop },
    priceQuality: brief.manager?.priceQuality,
    sources: brief.manager?.sources,
    checks: [...(brief.manager?.checks ?? []), "AI 提交的来源和分工已检查格式与编号，原文及实际调用仍需独立核实。"],
    gaps: [...new Set([...(brief.manager?.gaps ?? []), ...input.gaps])],
    conflicts: [...new Set([...(brief.manager?.conflicts ?? []), ...input.conflicts])],
    feedback,
    tasks: [],
  };
  const days = new Set<string>();
  for (const item of input.sources) {
    verifySource(item, now);
    if (item.topic === "event") {
      days.add(item.published);
      if (item.occurred) days.add(item.occurred);
    }
    steps.push({
      external: item,
      state: "source",
      title: item.title,
      topic: item.topic,
      finding: item.detail,
      why: item.impact,
    });
  }
  const prices = steps.find((s) => s.market);
  if (prices && days.size) {
    const existing = new Set(prices.moves?.map((m) => m.day));
    prices.moves = daily.filter((m) => days.has(m.day) || existing.has(m.day));
  }
  const evidenceCount = steps.length;
  const methods = new Set(["trader-mode", "research-manager"]);
  let round = 0;
  for (const t of input.tasks) {
    if (t.round < round || t.round > round + 1) throw Error("任务须从首轮起连续按轮次排列");
    round = t.round;
    if (t.refs.some((n) => n > evidenceCount) || t.refs.every((n) => steps[n - 1].state === "missing"))
      throw Error("专家须引用本次快照或新增来源中的可用资料");
    const role = EXPERTS[t.expert];
    methods.add(role.recipe);
    const via = { host: "主 AI 分析", agent: "子代理", pi: "Pi 专家" }[t.via];
    const title = role.name + " · " + via + (round > 1 ? " · 补查第 " + (round - 1) + " 轮" : "");
    manager.tasks.push({ role: role.name + " · " + via, purpose: t.purpose, round, ref: steps.length + 1 });
    steps.push({
      expert: t.expert,
      state: "opinion",
      title,
      finding: t.finding,
      why: "AI 提交的研究意见 · 依据 " + t.refs.map((n) => "[" + n + "]").join(" "),
    });
  }
  const note = input.synthesis && validateSynthesis(steps, input.synthesis, feedback.length);
  if (note) {
    methods.add("portfolio-manager");
    const core = topics.length > 1 ? topics.filter((t) => t !== "market") : topics;
    for (const p of [note.answer, note.reason]) {
      if (
        !p.refs.some((n) => {
          const s = steps[n - 1];
          return (s.state === "done" || s.state === "source") && s.topic && core.includes(s.topic);
        })
      )
        throw Error("判断和依据都须引用与问题直接相关的资料，资料不足时提交缺口并将 synthesis 设为 null");
    }
    if (core.includes("event") && !note.trace!.driver.refs.some((n) => steps[n - 1].topic === "event" && steps[n - 1].state === "source"))
      throw Error("事件归因缺少可查来源");
  } else if (!manager.gaps.length && !manager.conflicts.length) throw Error("暂缓判断时须记录缺口或分歧");
  manager.skills = [...methods].map((name) => ({ name, digest: skill(name).digest }));
  const result = finish(manager, manager.conflicts.length ? undefined : (note ?? undefined));
  return {
    ...brief,
    ...result,
    created: new Date(now).toISOString(),
    experts: !!input.tasks.length,
    summary: result.synthesis?.answer.text ?? manager.headline,
  };
}
