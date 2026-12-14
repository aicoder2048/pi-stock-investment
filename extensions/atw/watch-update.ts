import type { TaskReport } from "../committee";
import type { WatchUpdate } from "./contracts";
import type { Job } from "./skills";

const impacts = ["支持", "削弱", "推翻", "证据不足"];
const fields = ["change", "impact", "evidence", "counter", "next"] as const;

export function readUpdate(text: string): WatchUpdate | undefined {
  try {
    const data = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ""));
    // Preserve explanations attached to abstentions. Never infer a directional verdict.
    if (typeof data?.impact === "string" && /^证据不足[；。]/u.test(data.impact) && typeof data.change === "string" && data.change.trim()) {
      data.change = (data.change.trim() + " " + data.impact.slice(5).trim()).trim();
      data.impact = "证据不足";
    }
    if (!impacts.includes(data?.impact)) return;
    if (!fields.every((key) => typeof data[key] === "string" && data[key].trim() && data[key].length <= 240 && !/\p{C}/u.test(data[key])))
      return;
    return { change: data.change, impact: data.impact, evidence: data.evidence, counter: data.counter, next: data.next };
  } catch {
    return;
  }
}

// A legacy alert contains free text. Treat it as an unverified news lead.
export function watchFocus(detail: string) {
  let news = true;
  let categories = "";
  let next = "";
  let excerpts: string[] = [];
  try {
    const data = JSON.parse(detail);
    if (Array.isArray(data?.events)) {
      const events: { category?: string; evidence?: string }[] = data.events;
      next = typeof data.research?.next === "string" ? data.research.next.trim() : "";
      news = events.length > 0 || !data.research?.due;
      categories = events.map((e) => e?.category).join(" ");
      excerpts = events.flatMap((event) => {
        const source = event?.evidence;
        const quote = typeof source === "string" && !source.includes("同期背景") && source.match(/原文节选[^〔〕]*〔([^〔〕]+)〕/u);
        return quote ? [quote[1]] : [];
      });
    }
  } catch {
    // Earlier event-watch@1 runs predate structured evidence.
  }
  const jobs: Job[] = [];
  const focus = categories + " " + next;
  if (news || /公告|监管|听证|调查|披露/.test(next))
    jobs.push({ expert: "news", purpose: "核实事件原始来源、披露时间和价格异动时间，只有报道时保留证据缺口。" });
  if (/并购|协议|合并|财报|指引|盈利|营收|利润|现金流|估值|出口|EPS/i.test(focus))
    jobs.push({ expert: "fundamental", purpose: "对照原假设核对经营和盈利预期，区分已披露结果与推测。" });
  if (/出口|利率|通胀|宏观|美联储/.test(focus)) jobs.push({ expert: "macro", purpose: "核实政策变化的适用范围，分离行业和公司影响。" });
  if (/听证|作证|管理层|监管|情绪|资金/.test(focus))
    jobs.push({ expert: "sentiment", purpose: "核查资金与情绪能否解释异动，标明数据日期、代理指标和局限。" });
  if (/股价|价格|走势|成交量|跳空|异动|突破/.test(focus))
    jobs.push({ expert: "technical", purpose: "对照原条件、事件时点和基准，核查价格变化。" });
  return { news, jobs, excerpts, next };
}

type Focus = ReturnType<typeof watchFocus>;

export type WatchReport = TaskReport & { quotes?: string[] };

// Keep only dated data actually quoted by an expert from a successful tool result.
// A tool_execution_start alone is not a receipt.
export function dataQuotes({ report, result }: TaskReport) {
  const quotes = [...report.matchAll(/〔([^〔〕\n]{8,160})〕/gu)]
    .map((m) => m[1])
    .filter((q) => /\d{4}[-年]\d{1,2}[-月]\d{1,2}(?!\d).*\d/.test(q))
    .slice(0, 5);
  const found = new Set<string>();
  if (!quotes.length) return [];
  for (const line of result.stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const event = JSON.parse(line);
      if (event.type !== "tool_execution_end" || event.isError !== false || !/^(fa|ta|sf|mc)_/.test(event.toolName)) continue;
      for (const block of event.result?.content ?? []) {
        if (block.type !== "text" || typeof block.text !== "string") continue;
        for (const q of quotes) if (block.text.includes(q)) found.add(q);
      }
    } catch {
      // Non-event stdout cannot establish provenance.
    }
  }
  return [...found];
}

export function updatePrompt({ news }: Focus) {
  return [
    "以 research.thesis、counter、next 为冻结的原判断、反证与核查条件。没有 research 时只比较关联的 previous 决议和假设。禁止引用无关决议。",
    "说明相对原判断的新变化、对假设的影响和理由、带日期与来源的依据、反证和仍缺的证据、下次可观察的核查条件。区分发生、报道与确认，听证议程不证明已作证。",
    "只返回 JSON 对象，impact 严格只写一个枚举值，不能附加理由。将专家取舍和理由写入 change。每项最多 100 字。格式如 " +
      '{"change":"原先判断与最新变化","impact":"支持或削弱或推翻或证据不足","evidence":"依据与出处","counter":"反证与证据缺口","next":"下一项核查条件"}。',
    news
      ? "除证据不足外，evidence 必须用〔〕逐字引用原文节选中的关键短句，至少 8 字符。标题、官方索引、专家意见或行情不能单独确认事件及其因果。"
      : "没有新消息不代表原判断成立。除证据不足外，evidence 必须用〔〕逐字引用专家报告 quotes 中带日期的关键数据，至少 8 字符。工具调用不等于数据已核实。",
  ].join("\n");
}

export const unverifiedUpdate = "投资经理的复核未通过引证或格式检查，原有反证仍需核实。";

export function watchUpdate(focus: Focus, summary: string, reports: WatchReport[]): WatchUpdate {
  const parsed = readUpdate(summary);
  if (parsed?.impact === "证据不足") return parsed;
  if (parsed) {
    const quotes = [...parsed.evidence.matchAll(/〔([^〔〕]+)〕/gu)].map((m) => m[1].trim());
    const matched = (quote: string) =>
      focus.news ? focus.excerpts.some((excerpt) => excerpt.includes(quote)) : reports.some((r) => r.quotes?.includes(quote));
    if (quotes.length && quotes.every((q) => q.length >= 8 && matched(q))) return parsed;
  }
  const caveat =
    !parsed && !/[{}`]/.test(summary)
      ? summary
          .split(/[，。！？；\n]/)
          .filter((clause) => /不足|未取得|尚不明确|待核实|无法核实/.test(clause))
          .join("，")
          .slice(0, 200)
      : "";
  const gap = focus.news ? "缺少能对照原假设的原文引证，不能确认事件影响。" : "缺少能对照原假设的带日期数据引证。";
  return {
    change: focus.news ? "已收到事件线索，尚无法判断原假设是否改变。" : "已到复查时间，尚无法判断原假设是否改变。",
    impact: "证据不足",
    evidence: gap,
    counter: caveat || unverifiedUpdate,
    next: focus.next.slice(0, 240) || "核对原始披露、日期和原假设的作废条件。",
  };
}

export function describeUpdate(update: WatchUpdate) {
  return [
    "对原判断的影响 · " + update.impact,
    "变化 · " + update.change,
    "依据 · " + update.evidence,
    "反证与缺口 · " + update.counter,
    "下次核查 · " + update.next,
  ].join("\n");
}
