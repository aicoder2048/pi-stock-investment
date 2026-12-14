import Type from "typebox";
export const researchExperts = ["fundamental", "news", "sentiment", "macro", "technical"] as const;
const text = Type.String({ pattern: "^(?!.*[\\x00-\\x1f\\x7f])(?=.*\\S).+$", maxLength: 1000 });
export const point = Type.Object(
  { text, refs: Type.Array(Type.Integer({ minimum: 1 }), { minItems: 1, uniqueItems: true }) },
  { additionalProperties: false },
);
const trace = Type.Object(
  {
    driver: point,
    rechecks: Type.Optional(Type.Array(point, { maxItems: 3 })),
    hypotheses: Type.Array(
      Type.Object({ name: text, support: text, against: text, test: text, refs: point.properties.refs }, { additionalProperties: false }),
      { minItems: 2, maxItems: 5 },
    ),
    weights: Type.Array(
      Type.Object(
        {
          ref: Type.Integer({ minimum: 1 }),
          use: Type.Union([Type.Literal("采纳"), Type.Literal("保留"), Type.Literal("不采纳")]),
          why: text,
        },
        { additionalProperties: false },
      ),
      { minItems: 1 },
    ),
  },
  { additionalProperties: false },
);
export const synthesis = Type.Object(
  { answer: point, reason: point, challenge: point, next: point, trace: Type.Optional(trace) },
  { additionalProperties: false },
);
export type Synthesis = Type.Static<typeof synthesis>;

const strict = { additionalProperties: false };
const line = Type.String({ pattern: "^[^\\x00-\\x1f\\x7f]*\\S[^\\x00-\\x1f\\x7f]*$", maxLength: 1000 });
const date = Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" });
const source = Type.Object(
  {
    topic: Type.Enum(["event", "earnings", "valuation", "market"]),
    published: date,
    occurred: Type.Optional(date),
    title: line,
    url: Type.String({ maxLength: 2048, pattern: "^https://[^\\s]+$" }),
    detail: line,
    impact: line,
  },
  strict,
);
export type HostSource = Type.Static<typeof source>;

const task = Type.Object(
  {
    expert: Type.Enum(researchExperts),
    via: Type.Enum(["host", "agent", "pi"]),
    round: Type.Integer({ minimum: 1 }),
    purpose: line,
    finding: Type.String({ pattern: "\\S", maxLength: 16000 }),
    refs: Type.Array(Type.Integer({ minimum: 1 }), { minItems: 1, uniqueItems: true }),
  },
  strict,
);

export const hostSchema = Type.Object(
  {
    contextId: Type.String({ pattern: "^[a-f0-9]{64}$" }),
    symbol: Type.String(),
    sources: Type.Array(source, { maxItems: 50 }),
    tasks: Type.Array(task, { maxItems: 30 }),
    gaps: Type.Array(line, { maxItems: 30 }),
    conflicts: Type.Array(line, { maxItems: 30 }),
    stop: line,
    synthesis: Type.Union([synthesis, Type.Null()]),
  },
  strict,
);
