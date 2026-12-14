import { valuationMethod } from "./valuation";
import type { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import Type, { type Static, type TSchema } from "typebox";
import Value from "typebox/value";

const strict = { additionalProperties: false };
const text = Type.String({ pattern: "\\S" });
const timestamp = Type.String({ format: "date-time", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:[0-5]\\d(\\.\\d{1,3})?Z$" });
const symbol = Type.String({ pattern: "^[A-Z0-9][A-Z0-9.-]{0,15}$" });
const source = { ref: text, version: text, availableAt: timestamp };
const basis = { unit: text, currency: Type.String({ pattern: "^[A-Z]{3}$" }), definition: text };
const fact = Type.Object({ ...basis, ...source, value: Type.Number() }, strict);
const forecast = Type.Object({ ...fact.properties, period: text }, strict);
const claim = Type.Object(
  {
    metric: text,
    thesis: text,
    ...basis,
    supportAbove: Type.Number(),
    invalidateBelow: Type.Number(),
    guidance: Type.Optional(forecast),
    consensus: Type.Optional(forecast),
  },
  strict,
);
const event = { caseId: text, symbol, period: text };
const preview = Type.Object(
  {
    ...event,
    ...source,
    scheduledAt: timestamp,
    hypotheses: Type.Array(claim, { minItems: 1 }),
  },
  strict,
);
const disclosure = Type.Object(
  {
    ...source,
    publishedAt: timestamp,
    actuals: Type.Array(Type.Object({ metric: text, ...basis, value: Type.Number(), location: text }, strict)),
    objections: Type.Array(text),
    nextCheck: text,
  },
  strict,
);
const reassess = Type.Object({ ...event, disclosure: Type.Optional(disclosure) }, strict);
const check = Type.Object(
  {
    caseId: text,
    symbol,
    horizon: text,
    thesis: text,
    declaredAt: timestamp,
    metric: text,
    ...basis,
    invalidateBelow: Type.Number(),
    observation: fact,
  },
  strict,
);
const cents = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const exposure = { symbol, valueCents: Type.Integer({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER }) };
const stress = Type.Object(
  {
    ...source,
    portfolioId: text,
    currency: Type.String({ pattern: "^[A-Z]{3}$" }),
    holdings: Type.Optional(Type.Array(Type.Object(exposure, strict))),
    proposals: Type.Array(Type.Object({ id: text, ...exposure, riskCents: cents }, strict)),
    remainingBudgetCents: cents,
    shockBps: Type.Integer({ minimum: -10000, maximum: 10000 }),
  },
  strict,
);

function parse<S extends TSchema>(schema: S, input: unknown): Static<S> {
  if (Value.Check(schema, input)) return input;
  const error = Value.Errors(schema, input)[0];
  throw new Error(`研究输入无效 ${error.instancePath} ${error.message}`);
}

function visible(availableAt: string, now: string) {
  if (!(Date.parse(availableAt) <= Date.parse(now))) throw new Error("证据尚不可用");
}

function unique(values: string[]) {
  if (new Set(values).size !== values.length) throw new Error("研究输入含重复项");
}

function eventKey(input: Pick<Static<typeof preview>, keyof typeof event>) {
  return [input.caseId, input.symbol, input.period];
}

function freeze(data: Static<typeof preview>, now: string) {
  visible(data.availableAt, now);
  if (Date.parse(now) >= Date.parse(data.scheduledAt)) throw new Error("已到预定披露时间，不能补写事前假设");
  unique(data.hypotheses.map((h) => h.metric));
  for (const h of data.hypotheses) {
    if (h.supportAbove < h.invalidateBelow) throw new Error("支持与失效条件重叠");
    if (h.consensus) visible(h.consensus.availableAt, now);
    if (h.guidance) visible(h.guidance.availableAt, now);
  }
  return { kind: "expectations", ...data };
}

type Basis = Pick<Static<typeof fact>, "currency" | "unit" | "definition">;
function comparable(a: Basis, b: Basis) {
  return a.currency === b.currency && a.unit === b.unit && a.definition === b.definition;
}

export function earningsInput(raw: unknown) {
  return parse(reassess, raw);
}

function review(data: Static<typeof reassess>, now: string, db: Database) {
  const prior = db
    .query<
      { input: string; asOf: string },
      [string]
    >("SELECT input, asOf FROM method_runs WHERE method='earnings-preview@1' AND eventKey=?")
    .get(JSON.stringify(eventKey(data)));
  if (!prior) throw new Error("缺少同一议题、标的和报告期的事前记录");
  const baseline = parse(preview, JSON.parse(prior.input));
  const report = data.disclosure;
  if (!report) return { kind: "waiting_data", missing: "正式披露" };
  visible(report.publishedAt, report.availableAt);
  visible(report.availableAt, now);
  if (Date.parse(prior.asOf) >= Date.parse(report.publishedAt)) throw new Error("冻结时间晚于或等于实际披露时间");
  unique(report.actuals.map((a) => a.metric));
  const metrics = new Map(report.actuals.map((a) => [a.metric, a]));
  const changes = baseline.hypotheses.map((h) => {
    const actual = metrics.get(h.metric);
    const aligned = actual && comparable(h, actual);
    const compare = (expected?: Static<typeof forecast>) => {
      if (!expected || !actual) return { status: "unknown" };
      if (!aligned || expected.period !== data.period || !comparable(expected, actual)) return { status: "incomparable" };
      const delta = actual.value - expected.value;
      if (!Number.isFinite(delta)) throw new Error("差值超出范围");
      return { status: "comparable", delta };
    };
    const verdict = !aligned
      ? "insufficient"
      : actual.value > h.supportAbove
        ? "supported"
        : actual.value < h.invalidateBelow
          ? "refuted"
          : "weakened";
    return {
      hypothesis: h,
      actual: actual ?? null,
      verdict,
      gap: !actual ? "missing" : !aligned ? "incomparable" : null,
      guidance: compare(h.guidance),
      consensus: compare(h.consensus),
    };
  });
  return {
    kind: "thesis_review" as const,
    caseId: data.caseId,
    symbol: data.symbol,
    period: data.period,
    frozenAt: prior.asOf,
    baseline: { ref: baseline.ref, version: baseline.version, availableAt: baseline.availableAt, scheduledAt: baseline.scheduledAt },
    changes,
    disclosure: report,
  };
}

export type EarningsReview = Extract<ReturnType<typeof review>, { kind: "thesis_review" }>;

export function latestEarnings(db: Database, review: EarningsReview) {
  const latest = db
    .query<{ result: string }, [string, string, string]>(
      `
    SELECT result FROM method_runs WHERE method='earnings-reassess@1'
      AND json_extract(result,'$.caseId')=? AND json_extract(result,'$.symbol')=? AND json_extract(result,'$.period')=?
      AND json_extract(result,'$.kind')='thesis_review'
    ORDER BY julianday(json_extract(result,'$.disclosure.availableAt')) DESC, rowid DESC LIMIT 1`,
    )
    .get(review.caseId, review.symbol, review.period);
  return !!latest && isDeepStrictEqual(JSON.parse(latest.result), review);
}

function invalidate(data: Static<typeof check>, now: string) {
  const obs = data.observation;
  visible(obs.availableAt, now);
  if (Date.parse(data.declaredAt) >= Date.parse(obs.availableAt)) throw new Error("证伪条件必须事前声明");
  const status = !comparable(data, obs) ? "insufficient" : obs.value < data.invalidateBelow ? "refuted" : "intact";
  return { kind: "thesis_check", status, ...data, closeCandidate: status === "refuted" ? data.caseId : null };
}

function scenario(data: Static<typeof stress>, now: string) {
  visible(data.availableAt, now);
  if (!data.holdings) return { kind: "waiting_data", missing: "持仓未知，请提供持仓快照或明确空仓" };
  unique(data.proposals.map((p) => p.id));
  const risk = data.proposals.reduce((sum, p) => sum + BigInt(p.riskCents), 0n);
  const remaining = BigInt(data.remainingBudgetCents) - risk;
  const net = [...data.holdings, ...data.proposals].reduce((sum, p) => sum + BigInt(p.valueCents), 0n);
  const impact = net * BigInt(data.shockBps);
  const abs = impact < 0n ? -impact : impact;
  const rounded = (abs + 5000n) / 10000n;
  return {
    kind: "stress",
    portfolioId: data.portfolioId,
    currency: data.currency,
    shockBps: data.shockBps,
    pnlCents: String(impact < 0n ? -rounded : rounded),
    proposedRiskCents: String(risk),
    remainingCents: String(remaining),
    conflict: remaining < 0n,
    proposals: data.proposals.map((p) => p.id),
  };
}

function workflow<S extends TSchema>(
  schema: S,
  key: (data: Static<S>) => unknown[],
  execute: (data: Static<S>, now: string, db: Database) => object,
) {
  return (input: unknown, now: string, db: Database) => {
    const data = parse(schema, input);
    return { key: JSON.stringify(key(data)), execute: () => execute(data, now, db) };
  };
}

const draft = {
  status: "draft",
  owner: "圆桌派",
  evaluation: "extensions/atw/methods.test.ts",
  escalation: "具体方案须另行评估并双审",
  playbookRef: "trading/playbooks/research-v1.md",
};
export const methods = {
  "valuation-expectations@1": valuationMethod,
  "earnings-preview@1": {
    ...draft,
    purpose: "冻结财报预期",
    outputKind: "expectations",
    skillRefs: ["as-of@1"],
    requires: ["hypotheses", "scheduledAt"],
    optional: ["guidance", "consensus"],
    stopRules: "到期拒绝补录",
    prepare: workflow(preview, eventKey, freeze),
  },
  "earnings-reassess@1": {
    ...draft,
    purpose: "复核财报假设",
    outputKind: "thesis_review",
    skillRefs: ["as-of@1", "compare@1"],
    requires: ["earnings-preview@1", "disclosure"],
    optional: ["consensus"],
    stopRules: "等待正式披露，口径不符不计算差异",
    prepare: workflow(reassess, (d) => [...eventKey(d), d.disclosure?.version ?? null], review),
  },
  "thesis-check@1": {
    ...draft,
    purpose: "检查持仓假设失效条件",
    outputKind: "thesis_check",
    skillRefs: ["compare@1"],
    requires: ["observation", "invalidateBelow"],
    optional: [],
    stopRules: "只建议人工核对被证伪的议题",
    prepare: workflow(check, (d) => [d.caseId, d.metric, d.observation.ref, d.observation.version], invalidate),
  },
  "portfolio-stress@1": {
    ...draft,
    purpose: "合并组合情景损益与风险预算",
    outputKind: "stress",
    skillRefs: ["shock@1"],
    requires: ["holdings", "proposals", "shockBps", "remainingBudgetCents"],
    optional: [],
    stopRules: "持仓未知时等待",
    prepare: workflow(stress, (d) => [d.portfolioId, d.ref, d.version, !!d.holdings, d.shockBps, d.proposals.map((p) => p.id)], scenario),
  },
};

export function runMethod(db: Database, method: string, input: unknown, now: string) {
  if (!Object.hasOwn(methods, method)) throw new Error("请选择已登记的方法版本");
  parse(timestamp, now);
  db.exec(`CREATE TABLE IF NOT EXISTS method_runs(
    method TEXT NOT NULL, eventKey TEXT NOT NULL, asOf TEXT NOT NULL, input TEXT NOT NULL, result TEXT NOT NULL,
    PRIMARY KEY(method, eventKey)
  )`);
  const spec = methods[method as keyof typeof methods];
  const { key, execute } = spec.prepare(input, now, db);
  return db
    .transaction(() => {
      if (
        input &&
        typeof input === "object" &&
        "caseId" in input &&
        typeof input.caseId === "string" &&
        "symbol" in input &&
        db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cases'").get()
      ) {
        const linked = db.query<{ symbol: string }, [string]>("SELECT symbol FROM cases WHERE caseId=?").get(input.caseId);
        if (linked && linked.symbol !== input.symbol) throw new Error("研究标的与议题不符");
      }
      const previous = db
        .query<
          { input: string; result: string; asOf: string },
          [string, string]
        >("SELECT input, result, asOf FROM method_runs WHERE method=? AND eventKey=?")
        .get(method, key);
      if (previous) {
        visible(previous.asOf, now);
        if (!isDeepStrictEqual(JSON.parse(previous.input), input)) throw new Error("同一事件版本内容冲突");
        return JSON.parse(previous.result);
      }
      const result = { method, asOf: now, selection: "explicit", methodStatus: spec.status, ...execute() };
      db.query("INSERT INTO method_runs VALUES(?,?,?,?,?)").run(method, key, now, JSON.stringify(input), JSON.stringify(result));
      return result;
    })
    .immediate();
}

export function researchHistory(db: Database, caseId?: string) {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='method_runs'").get()) return [];
  return db
    .query<{ result: string }, [string | null, string | null]>(
      "SELECT result FROM method_runs WHERE ? IS NULL OR json_extract(input,'$.caseId')=? ORDER BY rowid",
    )
    .all(caseId ?? null, caseId ?? null)
    .map((row) => JSON.parse(row.result));
}
