import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import Type from "typebox";
import Value from "typebox/value";
import { EXPERTS } from "../committee";
import type { Brief } from "./ask";
import type { Topic } from "./intent";
import { researchExperts } from "./schemas";
import { signals } from "./signals";

const skillNames = ["trader-mode", "research-manager", "portfolio-manager", ...Object.values(EXPERTS).map((e) => e.recipe)];
const read = (file: string) => readFileSync(new URL("../../skills/" + file, import.meta.url), "utf8");
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const text = Type.String({ pattern: "\\S" });
const strict = { additionalProperties: false };
const header = Type.Object({ name: text, description: text }, strict);
export { researchExperts } from "./schemas";
const triggers = [
  "earnings",
  "valuation",
  "review",
  "event",
  "moves",
  "sentiment",
  "macro",
  "index",
  "stress",
  "investment",
  "price",
  "backtest",
] as const;
const policy = Type.Object(
  {
    version: Type.Literal(1),
    rules: Type.Array(
      Type.Object(
        {
          expert: Type.Enum(researchExperts),
          when: Type.Array(Type.Enum(triggers), { minItems: 1, uniqueItems: true }),
          purpose: text,
        },
        strict,
      ),
      { minItems: researchExperts.length, maxItems: researchExperts.length },
    ),
    focus: Type.Object({ cash: text, valuation: text, backtest: text }, strict),
  },
  strict,
);
export function parseRoutes(data: unknown) {
  if (!Value.Check(policy, data) || new Set(data.rules.map((r) => r.expert)).size !== researchExperts.length)
    throw Error("trader-mode 派工表无效，请核对版本、专家和触发条件");
  return data;
}

export function parseSkill(name: string, source: string) {
  const match = source.match(/^---\r?\n([\s\S]+?)\r?\n---\r?\n([\s\S]+)$/);
  const meta = match && Bun.YAML.parse(match[1]);
  if (!match || !Value.Check(header, meta) || meta.name !== name || !match[2].trim()) throw Error("专业技能格式无效 · " + name);
  return { ...meta, body: match[2].trim() };
}

export function skill(name: string) {
  if (!skillNames.includes(name)) throw Error("未登记的专业技能");
  const source = read(name + "/SKILL.md");
  const routes = name === "trader-mode" ? read("trader-mode/references/routes.json") : "";
  const guide = name === "trader-mode" ? read("trader-mode/references/brief.md") : "";
  const doc = parseSkill(name, source);
  const body =
    name === "portfolio-manager" ? doc.body.match(/<!-- research:start -->([\s\S]+?)<!-- research:end -->/)?.[1].trim() : doc.body;
  if (!body) throw Error("投资经理研究规则缺失");
  return { ...doc, body, digest: digest(source + routes + guide), routes: routes ? parseRoutes(JSON.parse(routes)) : undefined };
}

export function catalog() {
  return skillNames.map((name) => {
    const { description, digest } = skill(name);
    return { name, description, digest };
  });
}

export type Job = { expert: (typeof researchExperts)[number]; purpose: string };
export const coreExperts: readonly Job["expert"][] = ["technical", "fundamental", "news"];
type Context = {
  symbol: string;
  question: string;
  topics: Topic[];
  steps: Brief["steps"];
  automatic?: boolean;
  assessment?: boolean;
  facts?: { cashFlowAvailable?: boolean };
};
export function plan(
  { topics, automatic, assessment, question, steps, symbol, facts }: Context,
  routes = skill("trader-mode").routes!,
): Job[] {
  const trigger = signals(question, steps);
  const conditions: Record<(typeof triggers)[number], string> = {
    earnings: topics.includes("earnings") ? "财报研究" : "",
    valuation: topics.includes("valuation") ? "估值研究" : "",
    review: topics.includes("review") ? "复盘原判断" : "",
    event: topics.includes("event") ? "核查事件" : "",
    moves: automatic ? trigger.event : "",
    sentiment: automatic ? trigger.sentiment : "",
    macro: automatic ? trigger.macro : "",
    index: automatic && ["SPY", "QQQ", "IWM", "DIA"].includes(symbol) ? "指数研究" : "",
    stress: automatic ? trigger.stress : "",
    investment: automatic && topics.includes("valuation") && topics.includes("earnings") ? "综合投资研究" : "",
    price: automatic && trigger.price ? "核查价格走势" : "",
    backtest: topics.includes("backtest") ? "核查技术规则" : "",
  };
  if (assessment) {
    const q = question.normalize("NFKC");
    if (/值得投资|投资价值|能否投资|适合投资|投资前景|投资机会|\binvest(?:ing|ment)?\b/i.test(q)) conditions.sentiment ||= "综合投资研究";
    if (
      /异动|暴涨|暴跌|大涨|大跌|跳空|剧烈波动|放量|压力测试|市场压力|仓位|持仓变化|筹码|多空/.test(q) ||
      /\b(?:funds?|positioning|stress|crash|unusual moves?|spike)\b/i.test(q)
    )
      conditions.sentiment ||= "核查异动与资金情绪";
    if (/指数|市场压力|美联储|\b(?:index|market stress|fed)\b/i.test(q)) conditions.macro ||= "核查大盘环境";
  }
  const jobs: Job[] = [];
  for (const { expert, when, purpose } of routes.rules) {
    const reasons = when.map((key) => conditions[key]).filter(Boolean);
    if (assessment && coreExperts.includes(expert)) reasons.unshift("单股评估必查");
    if (!reasons.length) continue;
    let focus = "";
    if (expert === "fundamental") {
      if (conditions.valuation) focus += routes.focus.valuation;
      if (automatic && conditions.earnings && facts?.cashFlowAvailable !== true) focus += routes.focus.cash;
    }
    if (expert === "technical" && conditions.backtest) focus = routes.focus.backtest;
    jobs.push({ expert, purpose: (assessment ? "规则派工：" : "") + reasons.join("、") + "。" + purpose + focus });
  }
  if (assessment) {
    const core = coreExperts.map((expert) => jobs.find((job) => job.expert === expert)!);
    return [...core, ...jobs.filter((job) => !coreExperts.includes(job.expert))];
  }
  if (!jobs.length) jobs.push({ expert: "technical", purpose: routes.rules.find((r) => r.expert === "technical")!.purpose });
  return jobs;
}
