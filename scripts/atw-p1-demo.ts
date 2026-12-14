import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toCsv } from "../extensions/market-data";
import { Ledger } from "../extensions/atw/ledger";
import { market, submission } from "../extensions/atw/inputs";
import { runMethod } from "../extensions/atw/methods";
import { validateMarket } from "../extensions/atw/market-validation";
import { readBoard } from "../extensions/atw/queries";
import { renderBoard } from "./atw-dashboard";
import preview from "../trading/examples/preview.json";
import actual from "../trading/examples/reassess.json";
import valuation from "../trading/examples/valuation.json";
import assessment from "../trading/examples/assessment.json";
import feed from "../trading/examples/market.json";

export async function demo(root: string) {
  const dir = mkdtempSync(join(tmpdir(), "atw-demo-"));
  const path = join(dir, "demo.sqlite");
  let now = Date.parse("2026-07-01T21:00:00Z");
  const clock = () => new Date(now).toISOString();
  const ledger = new Ledger(path, () => now);
  try {
    const input = submission(
      {
        ...assessment,
        question: "虚构 XYZ · 有机增长能否持续？请对照财报与不同期末市盈率下的隐含增长。",
        rules: [],
        snapshot: { ...assessment.snapshot, day: "2026-07-01", asOf: clock(), validUntil: "2026-07-02T01:00:00Z" },
      },
      dir,
      now,
    );
    const { caseId, runId } = ledger.submit(input);
    await ledger.resume(
      runId,
      async () => ({ kind: "decision", action: "defer", quantity: 0, reason: "模拟决议，等待正式披露。" }),
      (s) => s.snapshot,
    );
    runMethod(ledger.db, "earnings-preview@1", { ...preview, caseId }, clock());
    now = Date.parse("2026-07-06T21:00:00Z");
    const event = ledger.earnings({ ...actual, caseId }, submission(assessment, dir, now).snapshot);
    if (!event.runId) throw new Error("示例披露未触发复评");
    await ledger.resume(
      event.runId,
      async (_, __, context) => {
        const review = JSON.parse(context).earnings;
        const missing = review.changes
          .filter((c: { verdict: string }) => c.verdict === "insufficient")
          .map((c: { hypothesis: { metric: string } }) => c.hypothesis.metric);
        return { kind: "no_proposal", missing: "模拟复评 · 仍缺 " + missing.join("、") + "。" + review.disclosure.nextCheck };
      },
      (s) => s.snapshot,
    );
    const value = runMethod(ledger.db, "valuation-expectations@1", { ...valuation, caseId }, clock());
    now = Date.parse("2026-07-09T21:00:00Z");
    mkdirSync(join(dir, "data"));
    for (const [symbol, values] of Object.entries({ SPY: [200, 202, 200, 204], XYZ: [100, 98, 94, 97] })) {
      const rows = values.map((c, i) => ({ date: "2026-07-0" + (6 + i), o: c, h: c, l: c, c, adj: c, v: 100 }));
      writeFileSync(join(dir, "data", symbol + ".csv"), toCsv(rows));
    }
    const validation = validateMarket(dir, market(feed, now));
    if (!validation.ok) throw new Error(validation.errors.join("\n"));
    const board = readBoard(path);
    if (board.error) throw new Error(board.error);
    const out = join(root, "reports");
    mkdirSync(out, { recursive: true });
    const html = join(out, "atw-p1-demo.html");
    const report = join(out, "atw-p1-demo.json");
    const summary = { demo: "虚构标的、行情、决议和专家回复。未运行真实专家。", validation, earnings: event.review, valuation: value };
    writeFileSync(report, JSON.stringify(summary, null, 2));
    writeFileSync(
      html,
      renderBoard(board, clock(), true, false, false)
        .replace('<a href="atw.html">我的议题</a>', '<a href="atw-p1-demo.json">示例数据 ↗</a>')
        .replace(
          "验证快照 · 虚构持仓，不执行监控。",
          `虚构示例 · 行情校验通过，核对 ${validation.checkedPrices} 个收盘价。点击「研究记录」查看财报与估值。`,
        ),
    );
    return { html, report, checkedPrices: validation.checkedPrices, scenarios: value.scenarios };
  } finally {
    ledger.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
