import { loadHandoff } from "./handoff";
import { dailyPlan } from "./backtest";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { assertReviewTarget, modelId } from "../atw-review";
import { EXPERTS } from "../committee";
import { isTradingDay, prevTradingDay } from "../market-hours";
import { lastClosedDate } from "../market-data";
import { researchExperts } from "./skills";
import type { Market, Snapshot, Submission } from "./contracts";

const strict = { additionalProperties: false };
const text = Type.String({ pattern: "\\S" });
const ticker = Type.String({ pattern: "^[A-Z0-9]{1,10}(?:\\.[A-Z0-9]{1,6}|-[A-Z])?$" });
const positive = Type.Number({ exclusiveMinimum: 0 });
const side = Type.Union([Type.Literal("long"), Type.Literal("short")]);
const snapshotSchema = Type.Object(
  {
    asOf: text,
    validUntil: text,
    day: text,
    close: positive,
    benchmarkClose: positive,
    policy: Type.Object(
      {
        currency: Type.String({ pattern: "^[A-Z]{3}$" }),
        maxRisk: positive,
        sides: Type.Array(side, { minItems: 1, uniqueItems: true }),
      },
      strict,
    ),
  },
  strict,
);
const requestSchema = Type.Object(
  {
    requestId: text,
    briefId: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
    backtest: Type.Optional(Type.Unknown()),
    symbol: ticker,
    question: text,
    model: text,
    direction: Type.Union([side, Type.Null()]),
    benchmark: ticker,
    snapshot: snapshotSchema,
    rules: Type.Array(
      Type.Object(
        {
          below: Type.Optional(positive),
          above: Type.Optional(positive),
          date: Type.Optional(text),
          expires: text,
        },
        strict,
      ),
    ),
  },
  strict,
);
const marketSchema = Type.Object(
  {
    sessions: Type.Array(text, { minItems: 1 }),
    revision: text,
    closes: Type.Record(Type.String(), Type.Record(Type.String(), positive)),
  },
  strict,
);

function date(value: string) {
  const ms = Date.parse(value);
  return /^\d{4}-\d\d-\d\d$/.test(value) && Number.isFinite(ms) && new Date(ms).toISOString().startsWith(value);
}

export function runtimeHash() {
  const hash = createHash("sha256");
  const files = [
    "justfile",
    "extensions/atw-review.ts",
    "extensions/atw/assess.ts",
    "extensions/atw/roster.ts",
    "extensions/atw/planner.ts",
    "extensions/atw/schemas.ts",
    "extensions/atw/handoff.ts",
    "skills/research-manager/SKILL.md",
    "skills/portfolio-manager/SKILL.md",
    "extensions/atw/skills.ts",
    "extensions/atw/signals.ts",
    "extensions/atw/intent.ts",
    "extensions/atw/market-validation.ts",
    "extensions/atw/backtest.ts",
    "extensions/atw/backtest-data.ts",
    "extensions/atw/event-study.ts",
    "extensions/atw/massive-window.ts",
    "extensions/atw/massive-market.ts",
    "extensions/bt.ts",
    "extensions/bt-equity.ts",
    "extensions/atw/ledger.ts",
    "extensions/atw/intraday.ts",
    "extensions/atw/event-feed.ts",
    "extensions/atw/event-evidence.ts",
    "extensions/atw/disclosures.ts",
    "extensions/atw/watch-update.ts",
    "extensions/atw/research-watch.ts",
    "extensions/atw/event-watch.ts",
    "extensions/market-hours.ts",
    "extensions/atw/methods.ts",
    "extensions/atw/inputs.ts",
    "extensions/committee.ts",
    "extensions/market-data.ts",
    "extensions/rm.ts",
    "extensions/ta.ts",
    "extensions/fa.ts",
    "extensions/news.ts",
    "extensions/sentiment.ts",
    "extensions/options-volume.ts",
    "extensions/iv-history.ts",
    "extensions/macro.ts",
    "skills/trader-mode/references/routes.json",
    "skills/trader-mode/references/brief.md",
    "skills/trader-mode/SKILL.md",
    ...[...researchExperts, "risk" as const, "redteam" as const].map((expert) => `skills/${EXPERTS[expert].recipe}/SKILL.md`),
  ];
  for (const file of files) hash.update(file).update(readFileSync(new URL("../../" + file, import.meta.url)));
  return hash.digest("hex");
}

export function currentSnapshot(saved: Snapshot, root: string, now = Date.now()): Snapshot {
  const day = lastClosedDate("yahoo", "America/New_York", now);
  const latest = isTradingDay(day) ? day : prevTradingDay(day);
  return {
    ...saved,
    runtimeHash: runtimeHash(),
    portfolioHash: holdings(root),
    validUntil: saved.day === latest ? saved.validUntil : saved.asOf,
  };
}

export function holdings(root: string) {
  const file = join(root, "portfolio.json");
  return existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : null;
}

export function snapshot(raw: unknown, root: string, now = Date.now()): Snapshot {
  if (!Value.Check(snapshotSchema, raw)) throw new Error("快照字段无效，请检查价格、有效期与风险政策");
  const utc = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/;
  const asOf = Date.parse(raw.asOf);
  if (
    ![raw.asOf, raw.validUntil].every((t) => utc.test(t) && date(t.slice(0, 10)) && Number.isFinite(Date.parse(t))) ||
    asOf > now ||
    Date.parse(raw.validUntil) <= asOf ||
    !date(raw.day) ||
    raw.day > lastClosedDate("yahoo", "America/New_York", asOf)
  )
    throw new Error("快照须使用 UTC 时间和已结束的交易日");
  return { ...raw, runtimeHash: runtimeHash(), portfolioHash: holdings(root) };
}

export function submission(raw: unknown, root: string, now = Date.now()): Submission {
  if (!Value.Check(requestSchema, raw)) throw new Error("议题输入无效，请对照 trading/examples/assessment.json");
  assertReviewTarget(raw.symbol, raw.question);
  modelId(raw.model);
  const evidence = snapshot(raw.snapshot, root, now);
  for (const rule of raw.rules) {
    if (
      !(rule.above || rule.below || rule.date) ||
      !date(rule.expires) ||
      rule.expires <= evidence.day ||
      (rule.date !== undefined && (!date(rule.date) || rule.date > rule.expires)) ||
      (rule.above && rule.below && rule.above >= rule.below)
    )
      throw new Error("无效的收盘复查规则");
  }
  const { backtest, briefId, ...fields } = raw;
  const rest = briefId ? { ...fields, handoff: loadHandoff(root, briefId, raw.symbol, evidence) } : fields;
  if (backtest === undefined) return { ...rest, snapshot: evidence };
  const plan = dailyPlan(backtest, raw.symbol, raw.direction);
  if (!evidence.policy.sides.includes(plan.side)) throw new Error("回测方向超出议题政策");
  return { ...rest, backtest: plan, snapshot: evidence };
}

export function market(raw: unknown, now = Date.now()): Market {
  if (!Value.Check(marketSchema, raw)) throw new Error("请提供交易日历、收盘价和数据版本");
  const last = lastClosedDate("yahoo", "America/New_York", now);
  const days = new Set(raw.sessions);
  if (
    raw.sessions.some((day, i) => !date(day) || day > last || (i && day <= raw.sessions[i - 1])) ||
    Object.entries(raw.closes).some(([symbol, prices]) => !Value.Check(ticker, symbol) || Object.keys(prices).some((day) => !days.has(day)))
  )
    throw new Error("行情须按已结束的交易日升序排列，所有价格须属于该日历");
  return raw;
}
