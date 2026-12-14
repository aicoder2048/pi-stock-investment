import type { Submission } from "./contracts";

type Score = { directional: number; benchmark: number; excess: number; close: number; price: number };
export interface Attribution {
  market: number;
  selection: number;
  directional: number;
  scenario: { entryEffect: number; riskSizing: number; chairSizing: number; total: number } | null;
  reason: string | null;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** The ledger already signs excess. All hypothetical effects use draft quantity × snapshot close as denominator. */
export function attribute(direction: Submission["direction"], score: Score, decision: unknown): Attribution {
  const { directional, benchmark, excess, close, price } = score;
  const sign = direction === "short" ? -1 : 1;
  const base = { market: sign * benchmark, selection: excess, directional };
  const unavailable = (reason: string): Attribution => ({ ...base, scenario: null, reason });
  if (!direction) return unavailable("未声明评分方向");
  if (!positive(close) || !positive(price) || ![directional, benchmark, excess].every(Number.isFinite))
    return unavailable("评分价格或收益无效");
  if (Math.abs(directional - sign * ((price - close) / close)) > 1e-10 || Math.abs(base.market + excess - directional) > 1e-10)
    return unavailable("评分与价格或基准不一致");
  if (!record(decision) || decision.action !== "approve") return unavailable("缺少已采纳决议");
  const { draft, risk, quantity } = decision;
  if (!record(draft) || !positive(draft.entry) || !positive(draft.quantity)) return unavailable("缺少有效草案价格或数量");
  if (draft.side !== direction) return unavailable("草案方向与评分方向不同");
  if (!record(risk) || !positive(risk.maxApprovedQuantity)) return unavailable("缺少有效风控上限");
  const cap = Math.min(draft.quantity, risk.maxApprovedQuantity);
  if (!positive(quantity) || quantity > cap) return unavailable("决议数量无效或超过草案及风控上限");

  const planned = sign * ((price - draft.entry) / close);
  if (!Number.isFinite(planned)) return unavailable("草案情景超出计算范围");
  const afterRisk = planned * (cap / draft.quantity);
  const total = planned * (quantity / draft.quantity);
  return {
    ...base,
    scenario: {
      entryEffect: planned - directional,
      riskSizing: afterRisk - planned,
      chairSizing: total - afterRisk,
      total,
    },
    reason: null,
  };
}
