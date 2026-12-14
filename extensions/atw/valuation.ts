import type { Database } from "bun:sqlite";
import Type, { type Static } from "typebox";
import Value from "typebox/value";

const strict = { additionalProperties: false };
const text = Type.String({ pattern: "\\S" });
const timestamp = Type.String({ format: "date-time", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:[0-5]\\d(\\.\\d{1,3})?Z$" });
const source = { ref: text, version: text, availableAt: timestamp, currency: Type.String({ pattern: "^[A-Z]{3}$" }) };
const positive = Type.Number({ exclusiveMinimum: 0 });
const perShare = { ...source, value: positive, unit: Type.Literal("per-share") };
const periodEnd = Type.String({ format: "date" });
const years = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const rate = Type.Integer({ exclusiveMinimum: -10000, maximum: Number.MAX_SAFE_INTEGER });
const valuation = Type.Object(
  {
    caseId: text,
    symbol: Type.String({ pattern: "^[A-Z0-9][A-Z0-9.-]{0,15}$" }),
    version: text,
    price: Type.Object(perShare, strict),
    eps: Type.Object({ ...perShare, periodEnd, definition: Type.Literal("TTM diluted GAAP EPS") }, strict),
    years,
    requiredReturnBps: rate,
    exitPEs: Type.Array(positive, { minItems: 2, uniqueItems: true }),
    expectedGrowth: Type.Optional(
      Type.Object({ ...source, periodEnd, definition: text, years, unit: Type.Literal("annual-bps"), value: rate }, strict),
    ),
  },
  strict,
);

function invert(data: Static<typeof valuation>, now: string) {
  const { price, eps, expectedGrowth, years, exitPEs, requiredReturnBps } = data;
  const cutoff = Date.parse(price.availableAt);
  if (
    !(
      cutoff <= Date.parse(now) &&
      Date.parse(eps.availableAt) <= cutoff &&
      (!expectedGrowth || Date.parse(expectedGrowth.availableAt) <= cutoff)
    )
  )
    throw new Error("估值证据在对应时点尚不可用");
  if (eps.currency !== price.currency || eps.periodEnd > eps.availableAt.slice(0, 10)) throw new Error("每股盈利币种或报告期不符");
  if (expectedGrowth && expectedGrowth.periodEnd > expectedGrowth.availableAt.slice(0, 10)) throw new Error("预期基期晚于估计时间");
  const aligned =
    expectedGrowth &&
    expectedGrowth.currency === eps.currency &&
    expectedGrowth.periodEnd === eps.periodEnd &&
    expectedGrowth.definition === eps.definition &&
    expectedGrowth.years === years;
  const comparison = !expectedGrowth ? "unknown" : aligned ? "comparable" : "incomparable";
  const scenarios = exitPEs.map((exitPE) => {
    const impliedGrowth = (price.value / eps.value / exitPE) ** (1 / years) * (1 + requiredReturnBps / 10000) - 1;
    if (!Number.isFinite(impliedGrowth) || impliedGrowth <= -1) throw new Error("反推增长率超出计算范围");
    return { exitPE, impliedGrowth, gap: aligned ? impliedGrowth - expectedGrowth.value / 10000 : null };
  });
  return {
    kind: "valuation",
    ...data,
    comparison,
    scenarios,
    caveats: [
      "假设无分红且每股口径一致，期末市盈率由用户指定。",
      "隐含增长率取决于假设，无法单凭价格确定市场预期。",
      "年增长率用小数表示，差值为隐含增长率减可比预期。",
    ],
  };
}

export const valuationMethod = {
  status: "draft",
  owner: "圆桌派",
  purpose: "从价格与期末市盈率反推每股收益年增长率",
  outputKind: "valuation",
  evaluation: "extensions/atw/valuation.test.ts",
  escalation: "具体方案须另行评估并双审",
  playbookRef: "trading/playbooks/research-v1.md",
  skillRefs: ["as-of@1", "compare@1"],
  requires: ["caseId", "symbol", "version", "price", "eps", "years", "requiredReturnBps", "exitPEs"],
  optional: ["expectedGrowth"],
  stopRules: "仅支持同币种的正 TTM 稀释 GAAP 每股收益。预期口径不符时不计算差值。",
  prepare(input: unknown, now: string, _db: Database) {
    if (!Value.Check(valuation, input)) {
      const error = Value.Errors(valuation, input)[0];
      throw new Error(`估值输入无效 ${error.instancePath} ${error.message}`);
    }
    return { key: JSON.stringify([input.caseId, input.symbol, input.version]), execute: () => invert(input, now) };
  },
};
