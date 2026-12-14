import type { Brief } from "../atw/ask";
import type { BoardRun } from "../atw/queries";
import type { VoiceItem } from "./voice-item";

export function cleanSpeech(text: string): string {
  return text
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, "")
    .split(/\r?\n/)
    .filter((line) => !/^\s*(?:>|---+$)/.test(line) && !line.includes("|"))
    .map((line) =>
      line
        .replace(/`[^`]*`|!\[[^\]]*\]\([^)]*\)/g, "")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/(?:\b\w+:\/\/|www\.)[^\s，。！？；、）】]+/gi, "")
        .replace(/(?:[a-z]:|~|\.{1,2}|(?<!\w)|\b[a-z_][\w.-]*(?=[\\/][\w.-]+[.\\/]))[\\/][^\s，。！？；、）】]+/gi, "")
        .replace(/^\s*(?:[-•+]\s+|\d+(?:\.\s+|[)、]\s*))/, "")
        .replace(/[*_`#]|\[\d+\]/g, "")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter(Boolean)
    .join(" ");
}

type Line = [label: string, text?: string | null];

function paragraph(opening: string, fields: Line[], limit: number, cue = "详情请查看评估记录。"): string {
  const lines = fields.flatMap(([label, text]) => {
    const body = cleanSpeech(text ?? "").replace(/。{2,}/g, "。");
    if (!body) return [];
    return [label + body + (/[。！？.!?…]$/.test(body) ? "" : "。")];
  });
  const complete = opening + lines.join("");
  if (complete.length <= limit) return complete;

  const parts = lines.map((line) => line.split(/(?<=[。！？!?])\s*|(?<=\.)\s+/u));
  const selected = lines.map(() => "");
  let remaining = limit - opening.length - cue.length;
  for (let i = 0; remaining > 0; i++) {
    let added = false;
    for (const [index, line] of parts.entries()) {
      const sentence = line[i];
      if (!sentence) continue;
      if (sentence.length > remaining) {
        line.length = i;
        continue;
      }
      selected[index] += sentence;
      remaining -= sentence.length;
      added = true;
    }
    if (!added) break;
  }
  return opening + selected.join("") + cue;
}

export function researchSpeech(brief: Brief): VoiceItem {
  const { symbol, synthesis: pm, manager, steps } = brief;
  const roles = new Set(steps.filter((s) => s.state === "opinion" && s.expert).map((s) => s.expert));
  const gaps = manager?.gaps.length ? manager.gaps : steps.filter((s) => s.state === "missing").map((s) => s.title);
  const conflicts = manager?.conflicts ?? [];
  const market = steps.find((s) => s.market)?.market;
  const driver = pm?.trace?.driver.text ?? (market && `近20个交易日涨跌幅${market.stock}，同期SPY为${market.benchmark}`);
  const opening = `${symbol}研究简报。`;

  function render(full: boolean) {
    const lines: Line[] = [
      [pm ? "投资经理判断，" : "", pm?.answer.text ?? brief.summary],
      ["证据冲突，", conflicts.slice(0, full ? 3 : 1).join("。")],
      ["证据缺口，", gaps.slice(0, full ? 3 : 1).join("。")],
      ["主要风险，", pm?.challenge.text],
      ["主要依据，", pm?.reason.text],
      ["股价方面，", driver],
      ["下一步，", pm?.next.text],
    ];
    if (full) {
      if (roles.size) lines.push(["", `共收到${roles.size}个研究角色的意见`]);
      for (const weight of pm?.trace?.weights.slice(0, 2) ?? []) {
        const step = steps[weight.ref - 1];
        if (step?.state === "opinion") {
          const role = step.title.split(" · ")[0];
          lines.push(["", `投资经理${weight.use}${role}的意见，${weight.why}`]);
        }
      }
    }
    const seen = new Set<string>();
    const distinct = lines.filter(([, text]) => {
      const key = cleanSpeech(text ?? "").replace(/[。！？.!?]+$/, "");
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const caution = conflicts.length ? "证据冲突" : gaps.length ? "证据缺口" : "风险";
    const cue = pm ? caution + "和下一步详见简报。" : "详情请查看简报。";
    return paragraph(opening, distinct, full ? 800 : 155, cue);
  }
  return { kind: "research", brief: render(false), full: render(true) };
}

function decision(run?: BoardRun) {
  if (!run?.decisionId || run.state !== "done") return;
  if (run.action === "approve" && positive(run.quantity)) return "批准";
  if (run.action === "defer") return "暂缓";
  if (run.action === "reject") return "否决";
}

function positive(n?: number | null): n is number {
  return typeof n === "number" && Number.isFinite(n) && n > 0;
}

function plan(run: BoardRun) {
  const side = run.draftSide === "long" ? "做多" : run.draftSide === "short" ? "做空" : "";
  return [
    `${side}${run.quantity}股`,
    positive(run.entry) && `进场价${run.entry}`,
    positive(run.stop) && `止损价${run.stop}`,
    positive(run.holdingDays) && `计划持有${run.holdingDays}天`,
  ]
    .filter(Boolean)
    .join("，");
}

const fields = {
  action: "决议",
  draftSide: "方向",
  quantity: "数量",
  entry: "进场价",
  stop: "止损价",
  holdingDays: "持有期",
  risk: "风控",
  redteam: "反方意见",
} as const;

export function reviewSpeech(symbol: string, run: BoardRun, previous?: BoardRun): VoiceItem {
  const action = decision(run);
  const prior = decision(previous);
  if (!action && run.update && run.state === "done") {
    const { impact, change, next, evidence, counter } = run.update;
    const headline = `${symbol}研究复核。对原判断的影响，${impact}。${run.baseDecisionId ? "原决议保留" : "未形成新决议"}。`;
    const lines: Line[] = [["", change], ["下一步，", next]];
    return {
      kind: "research",
      changed: impact !== "证据不足",
      brief: paragraph(headline, lines, 155),
      full: paragraph(headline, [["", change], ["依据，", evidence], ["反证与缺口，", counter], ["下一步，", next]], 800),
    };
  }
  if (!action) {
    const headline = run.workflow === "event-watch@1" ? `${symbol}事件复核，原决议保留。` : `${symbol}研究简报，本次未形成新决议。`;
    const summary = run.missing
      ?.replace(/^[ \t]*#{1,6}[ \t]+[^：:\n]+$/gm, "")
      .replace(/^[ \t*]*(?:研究截止|数据截止|报告日期|最新收盘)[：:].*$/gm, "");
    return {
      kind: "research",
      changed: false,
      brief: paragraph(headline, [["", summary]], 155),
      full: paragraph(headline, [["", summary]], 800),
    };
  }
  let comparison = "";
  let detail = "";
  let changed = false;
  if (previous && prior) {
    const keys: (keyof typeof fields)[] = ["action", "risk", "redteam"];
    if (action === "批准" && prior === "批准") keys.push("draftSide", "quantity", "entry", "stop", "holdingDays");
    const changes = keys.filter((key) => run[key] != null && previous[key] != null && run[key] !== previous[key]);
    changed = changes.length > 0;
    if (prior !== action) comparison = `上次为${prior}。`;
    else if (changed) {
      comparison = `与上次相比，${changes.map((key) => fields[key]).join("、")}有变化。`;
      if (action === "批准" && changes.some((key) => key !== "risk" && key !== "redteam")) detail = `上次批准${plan(previous)}。`;
      if (changes.includes("risk")) detail += `上次风控${previous.risk}。`;
      if (changes.includes("redteam")) detail += `上次反方认为，${previous.redteam}。`;
    } else comparison = "与上次相比，决议要点未变。";
  }
  const headline = `${symbol}投委会决议，${action}${action === "批准" ? plan(run) : ""}。`;
  const lines: Line[] = [
    ["风控", run.risk],
    ["反方认为，", run.redteam],
    ["理由是，", run.reason],
  ];
  return {
    kind: "decision",
    changed,
    brief: paragraph(headline + comparison, lines, 155),
    full: paragraph(headline + comparison, [...lines, ["投委会回应，", run.redTeamResponse], ["", detail]], 800),
  };
}
