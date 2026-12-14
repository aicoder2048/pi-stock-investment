import type { Assess } from "./contracts";
import type { ResearchPlan } from "./planner";

export type ReviewScope = "portfolio" | "research" | "invalid";
export const scopeNote: Record<ReviewScope, string> = {
  portfolio: "已读取持仓。形成合规方案后才进入风控和反方审查，不会自动下单。",
  research: "未找到 portfolio.json。本次仅研究，不拟案、不形成交易决议，不建立决议复评条件。研究假设仍可单独跟踪。可按 portfolio.example.json 填写真实账户和持仓。",
  invalid: "portfolio.json 无效，评估无法启动。请检查账户权益、持仓数组和风险限额。",
};

export type ReviewProgress = {
  startedAt: number;
  portfolio: boolean;
  jobs?: string[];
  steps: { key: string; start: number; end?: number }[];
};

export function trackAssessment(assess: Assess, emit: (progress: ReviewProgress) => void): Assess {
  return (input, step, context) => {
    const progress: ReviewProgress = { startedAt: Date.now(), portfolio: !!input.snapshot.portfolioHash, steps: [] };
    return assess(input, async (key, work) => {
      const current: ReviewProgress["steps"][number] = { key, start: Date.now() };
      progress.steps.push(current);
      emit(structuredClone(progress));
      const result = await step(key, work);
      if (key === "roster") progress.jobs = (result as ResearchPlan).jobs.map(job => job.expert);
      current.end = Date.now();
      emit(structuredClone(progress));
      return result;
    }, context);
  };
}
