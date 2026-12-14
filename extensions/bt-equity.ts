import type { Rules, SimResult } from "./bt";
import type { Bar } from "./ta";

/** Value each close as if liquidated then. The actual fill supersedes that mark on the exit bar. */
export function markEquity(bars: Bar[], sim: SimResult, rules: Rules, start: number) {
  const curve: number[] = [];
  const fee = rules.costPct / 100;
  let closed = 0;
  let realized = 0;
  let openR = 0;
  let peak = 0;
  let maxDrawdownR = 0;
  let heldBars = 0;
  let maxNotionalPct = 0;
  for (let i = start; i < bars.length; i++) {
    const trade = sim.trades[closed] ?? sim.open;
    if (trade && trade.entryIdx <= i) {
      heldBars++;
      const risk = Math.abs(trade.entry - trade.stop);
      // A 1% risk budget makes the price/risk ratio the notional in percentage points.
      maxNotionalPct = Math.max(maxNotionalPct, trade.entry / risk);
      if ("exitIdx" in trade && trade.exitIdx === i) {
        realized += trade.r;
        closed++;
        openR = 0;
      } else {
        const close = bars[i].c;
        openR = (rules.side * (close - trade.entry) - fee * (trade.entry + close)) / risk;
      }
    }
    const value = realized + openR;
    curve.push(value);
    peak = Math.max(peak, value);
    maxDrawdownR = Math.max(maxDrawdownR, peak - value);
  }
  return { curve, maxDrawdownR, totalR: realized + openR, openR, heldBars, maxNotionalPct };
}
