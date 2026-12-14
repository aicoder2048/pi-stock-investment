import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import example from "../../trading/examples/assessment.json";
import valuation from "../../trading/examples/valuation.json";
import { runMethod } from "./methods";
import { toCsv } from "../market-data";
import { ask } from "./ask";
import { hostBrief } from "./host";
import { createContext, loadContext } from "./context";
import { submission } from "./inputs";
import { Ledger } from "./ledger";
import { readBoard } from "./queries";

const now = Date.parse("2026-03-30T23:00:00Z");
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "atw-context-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function prices() {
  mkdirSync(join(root, "data"));
  for (const symbol of ["NVDA", "SPY"]) {
    const rows = Array.from({ length: 21 }, (_, i) => {
      const date = new Date(Date.UTC(2026, 2, 2 + i + 2 * Math.floor(i / 5))).toISOString().slice(0, 10);
      const c = symbol === "SPY" ? 100 - i : 100 + i + (i === 20 ? 10 : 0);
      return { date, c, o: c, h: c, l: c, adj: c, v: 100 };
    });
    writeFileSync(join(root, "data", symbol + ".csv"), toCsv(rows));
  }
}

test("automatic context keeps all returns, preserves auto alerts and gaps, and writes no brief", async () => {
  prices();
  const question = "研究 NVDA 财报";
  let models = 0;
  const model = async () => {
    models++;
    throw Error("unexpected model call");
  };
  const services = {
    refreshPrices: async () => {},
    gatherFundamentals: async () => ({ source: "fixture", earnings: "财报摘要", gaps: ["缺少现金流"], conflicts: ["营收不一致"] }),
    disclosures: async () => [{ date: "2026-03-30", title: "公告", detail: "摘要", url: "https://example.com" }],
    inspect: model,
    summarize: model,
  };
  const context = await createContext(root, { question }, now, services);
  expect(models).toBe(0);
  expect(existsSync(join(root, ".atw-review/ledger.sqlite"))).toBeFalse();
  expect(context.daily).toHaveLength(20);
  expect(context.daily[0].day).toBe("2026-03-03");
  expect(context.daily[0].stock).toBeCloseTo(0.01, 10);
  expect(context.daily[0].spy).toBeCloseTo(-0.01, 10);
  expect(context.daily.at(-1)?.stock).toBeCloseTo(11 / 119, 10);
  expect(context.steps[0].moves).toEqual([context.daily.at(-1)!]);
  expect(context.gaps).toEqual(["缺少现金流"]);
  expect(context.conflicts).toEqual(["营收不一致"]);
  const saved = loadContext(root, context.contextId);
  expect(saved.daily).toEqual(context.daily);
  expect(saved.brief.manager).toMatchObject({ gaps: context.gaps, conflicts: context.conflicts });
  const automatic = await ask(root, { question, automatic: true }, now, model, services);
  expect(context.steps).toEqual(automatic.steps);
  expect(automatic.steps[0]).not.toHaveProperty("daily");
});

test("offline mode never calls a service and withholds stale daily returns", async () => {
  prices();
  let calls = 0;
  const fail = async () => {
    calls++;
    throw Error("offline");
  };
  const services = { refreshPrices: fail, gatherFundamentals: fail, disclosures: fail, inspect: fail, summarize: fail };
  const request = { question: "研究 NVDA 财报公告", local: true };
  const fresh = await createContext(root, request, now, services);
  expect(fresh.daily).toHaveLength(20);
  const stale = await createContext(root, request, now + 86400000, services);
  expect(calls).toBe(0);
  expect(stale.daily).toEqual([]);
  expect(stale.gaps).toHaveLength(3);
  expect(loadContext(root, stale.contextId).brief.manager?.gaps).toEqual(stale.gaps);
  expect(loadContext(root, fresh.contextId).daily).toHaveLength(20);
});

test("snapshot IDs cannot escape their directory, overwrite a file, or accept tampered content", async () => {
  const request = { question: "研究 NVDA 行情", local: true };
  const { contextId } = await createContext(root, request, now);
  expect(contextId).toMatch(/^[0-9a-f]{64}$/);
  const dir = join(root, ".atw-review/contexts");
  const file = join(dir, contextId + ".json");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect((await createContext(root, request, now)).contextId).toBe(contextId);
  expect(() => loadContext(root, "../contexts/" + contextId)).toThrow();
  const other = join(root, "other.json");
  writeFileSync(other, readFileSync(file), { mode: 0o600 });
  writeFileSync(file, "{}");
  expect(() => loadContext(root, contextId)).toThrow();
  await expect(createContext(root, request, now)).rejects.toThrow();
  expect(readFileSync(file, "utf8")).toBe("{}");
  rmSync(file);
  symlinkSync(other, file);
  expect(() => loadContext(root, contextId)).toThrow();
});

test("only reviewed checks for this case leave the ledger, and local display overrides stay out of snapshots", async () => {
  let at = Date.parse(example.snapshot.asOf);
  const path = join(root, ".atw-review/ledger.sqlite");
  const ledger = new Ledger(path, () => at);
  try {
    writeFileSync(join(root, "portfolio.json"), "[]");
    const input = submission({ ...example, question: "PRIVATE question" }, root, at);
    const { runId, caseId } = ledger.submit(input);
    const other = ledger.submit({ ...input, requestId: "other" });
    const { decisionId } = await ledger.resume(
      runId,
      async () => ({
        kind: "decision",
        action: "approve",
        quantity: 1,
        reason: "PRIVATE reason",
        draft: { side: "long", entry: 100, quantity: 1 },
        risk: { maxApprovedQuantity: 1 },
      }),
      (s) => s.snapshot,
    );
    at = Date.parse("2026-07-13T22:00:00Z");
    const revision = "local-revision";
    const market = {
      revision,
      sessions: ["2026-07-06", "2026-07-07", "2026-07-08", "2026-07-09", "2026-07-10", "2026-07-13"],
      closes: { XYZ: { "2026-07-13": 98 }, SPY: { "2026-07-13": 210 } },
    };
    ledger.score(market);
    ledger.reflect({ decisionId, revision, horizon: 5, evidence: "PRIVATE", counterEvidence: "PRIVATE", nextCheck: "PRIVATE" });
    const request = { local: true, question: "复盘 XYZ 决议", caseId };
    await expect(createContext(root, { ...request, caseId: undefined }, at)).rejects.toThrow(/^[^\n]*--case[^\n]*$/);
    const context = await createContext(root, request, at);
    expect(context.pastChecks).toEqual([expect.stringContaining("方向超额为负")]);
    const snapshot = loadContext(root, context.contextId);
    expect(snapshot.feedback[0]).toMatchObject({ decisionId, revision });
    expect(JSON.stringify(snapshot)).not.toContain("PRIVATE");
    for (const secret of [caseId, decisionId!, revision, "PRIVATE"]) expect(JSON.stringify(context)).not.toContain(secret);
    expect((await createContext(root, { ...request, caseId: other.caseId }, at)).pastChecks).toEqual([]);
    expect(readBoard(path).briefs).toBeUndefined();
    expect(JSON.stringify(await ask(root, request, at))).toContain("PRIVATE reason");
    const draft = {
      contextId: context.contextId,
      symbol: "XYZ",
      sources: [],
      tasks: [],
      gaps: ["缺少价格"],
      conflicts: [],
      stop: "资料不足",
      synthesis: null,
    };
    expect(hostBrief(root, draft, at).manager?.feedback).toEqual(snapshot.feedback);
    ledger.score({ ...market, revision: "correction" });
    expect(() => hostBrief(root, draft, at)).toThrow("复盘问题已变化");
  } finally {
    ledger.db.close();
  }
});

test("fresh NVDA research stays independent of multiple open cases, while history still requires a choice", async () => {
  const at = Date.parse(example.snapshot.asOf);
  const ledger = new Ledger(join(root, ".atw-review/ledger.sqlite"), () => at);
  const input = submission({ ...example, symbol: "NVDA", question: "旧议题研究" }, root, at);
  const question = "请研究 NVDA 是否值得投资。重点调查最近三周股价异动的原因，核实管理层事件、国会听证、机构资金流向及市场情绪，区分企业经营变化与非经营性风险，评估当前估值是否提供足够的安全边际。";
  const local = { question, local: true };
  const later = Date.parse("2026-07-08T00:00:00Z");
  const { caseId } = ledger.submit(input);
  try {
    runMethod(ledger.db, "valuation-expectations@1", { ...valuation, caseId, symbol: "NVDA" }, "2026-07-07T00:00:00Z");
    const single = await createContext(root, local, later);
    expect(loadContext(root, single.contextId).brief.caseId).toBe(caseId);
    ledger.submit({ ...input, requestId: "other" });
  } finally {
    ledger.db.close();
  }
  const services = {
    refreshPrices: async () => {},
    gatherFundamentals: async () => ({ source: "fixture", valuation: "公开估值" }),
    summarize: async () => { throw Error("unexpected model call"); },
  };
  for (const context of [await createContext(root, local, later), await createContext(root, { question }, later, services)]) {
    const saved = loadContext(root, context.contextId);
    expect(saved.brief.caseId).toBeUndefined();
    expect(context.pastChecks).toEqual([]);
    expect(JSON.stringify(saved)).not.toMatch(/旧议题研究|历史研究|21\.07%/);
  }
  const automatic = await ask(root, { question, automatic: true }, later, undefined, services);
  expect(automatic.caseId).toBeUndefined();
  expect(JSON.stringify(automatic)).toContain("公开估值");
  expect((await ask(root, { question }, later)).caseId).toBeUndefined();
  const chosen = await createContext(root, { ...local, caseId }, later);
  expect(JSON.stringify(chosen)).toContain("21.07%");
  await expect(createContext(root, { ...local, caseId: "wrong" }, later)).rejects.toThrow("不匹配");
  for (const q of ["复盘 NVDA 决议", "回测 NVDA 策略"]) {
    await expect(createContext(root, { ...local, question: q }, later)).rejects.toThrow(/^[^\n]*--case[^\n]*$/);
    await expect(ask(root, { question: q }, later)).rejects.toThrow("--case");
  }
});

test("a merger question reaches disclosure checks and explains an unexecuted search", async () => {
  prices();
  const report = await createContext(root, {question:"核查 NVDA 的合并谈判是否终止"}, now, {
    refreshPrices:async()=>{},
    gatherFundamentals: async()=>{throw Error("unexpected fundamentals")},
    summarize: async()=>{throw Error("unexpected model")},
    disclosures:async()=>({items:[],checks:["SEC 查询未执行，未配置 SEC_USER_AGENT。"]}),
  });
  expect(report.topics).toContain("event");
  const source=report.steps.find(s=>s.topic==="event");
  expect(source?.state).toBe("missing");
  expect(source?.finding).toContain("SEC 查询未执行");
  expect(source?.finding).not.toContain("未取得近 45 天匹配");
});

test("online research shares web evidence, keeps news separate and flags a second close that disagrees", async () => {
  prices();
  const question = "研究 NVDA 财报，备注 7654321";
  const release = {
    topic: "earnings" as const,
    published: "2026-03-15",
    title: "Issuer results",
    url: "https://nvidianews.nvidia.com/results",
    detail: "cash-flow reconciliation",
    impact: "check report period",
  };
  const requests: unknown[] = [];
  const doc = { date: "2026-03-18", title: "8-K", detail: "原文", url: "https://www.sec.gov/Archives/edgar/test.htm" };
  const services = {
    refreshPrices: async () => {},
    summarize: async () => {
      throw Error("no model");
    },
    gatherFundamentals: async () => ({ source: "fixture", quarter: "2026-01-31", earnings: "季度摘要" }),
    disclosures: async () => [{ ...doc, detail: "仅索引" }],
    searchWeb: async (req: unknown) => {
      requests.push(req);
      return { release, items: [doc], checks: ["补读原文"] };
    },
    marketCheck: async () => {
      requests.push("market");
      return { checks: ["复核完成"], conflicts: ["收盘价不同"], leads: ["仅线索"] };
    },
  };
  await createContext(root, { question, local: true }, now, services);
  expect(requests).toHaveLength(0);
  const result = await createContext(root, { question }, now, services);
  expect(requests).toHaveLength(2);
  expect(JSON.stringify(requests)).not.toContain("7654321");
  expect(result.steps.find((s) => s.external)?.external).toEqual(release);
  expect(result.steps.find((s) => s.disclosures)?.disclosures).toEqual([doc]);
  expect(result.steps.find((s) => s.market)?.why).toContain("仅线索");
  expect(result.checks).toContain("补读原文");
  expect(result.conflicts).toContain("收盘价不同");
  expect(loadContext(root, result.contextId).brief.manager?.status).toBe("conflict");
});

test("valuation alone does not trigger the direct filing service on a quiet market", async () => {
  let calls = 0;
  const context = await createContext(root, { question: "META 估值" }, now, {
    refreshPrices: async () => {},
    gatherFundamentals: async () => ({ source: "fixture", valuation: "估值" }),
    summarize: async () => { throw Error("no model"); },
    disclosures: async () => {
      calls++;
      return [];
    },
  });
  expect(context.topics).toContain("valuation");
  expect(calls).toBe(0);
  expect(context.steps.some((s) => s.title === "公司公告与监管披露")).toBe(false);
});

test("Yahoo outage uses a current cache, reports the failed permission and recovers public leads", async () => {
  prices();
  const news = {
    source: "RSS",
    published: "2026-03-30T20:15:00Z",
    category: "公告",
    key: "f",
    title: "公告标题",
    url: "https://example.org/news",
  };
  const online = await createContext(root, { question: "研究 NVDA 行情" }, now, {
    refreshPrices: async () => {
      throw Error("offline");
    },
    gatherFundamentals: async () => ({ source: "fixture" }),
    summarize: async () => {
      throw Error();
    },
    backupWindow: async () => {
      throw Error("unexpected backup");
    },
    marketCheck: async () => ({
      checks: ["新闻查询失败"],
      conflicts: [],
      leads: [],
      sources: [{ scope: "新闻", provider: "Massive", status: "unavailable", detail: "HTTP 403" }],
    }),
    newsBackup: async () => ({ errors: [], events: [news, { ...news, published: "2026-03-31T00:01:00Z", title: "未来消息" }] }),
  });
  expect(online.daily).toHaveLength(20);
  expect(online.sources).toContainEqual(expect.objectContaining({ provider: "本地日线", status: "fallback" }));
  expect(online.sources).toContainEqual(expect.objectContaining({ provider: "Massive", detail: "HTTP 403" }));
  expect(online.steps[0].why).toContain("盘后，不解释当日收盘");
  expect(JSON.stringify(online)).not.toContain("未来消息");
  expect(online.steps.some((s) => s.state === "source" && s.finding.includes(news.title))).toBeFalse();
});

test("missing prices switch only for online research, never cross-check a source with itself or overwrite files", async () => {
  const rows = Array.from({ length: 21 }, (_, i) => {
    const date = new Date(Date.UTC(2026, 2, 2 + i + 2 * Math.floor(i / 5))).toISOString().slice(0, 10);
    return { date, c: 100, o: 100, h: 100, l: 100, adj: 100, v: 100 };
  });
  let restores = 0,
    crossChecks = 0,
    newsCalls = 0;
  const services = {
    refreshPrices: async () => {},
    gatherFundamentals: async () => ({ source: "fixture" }),
    summarize: async () => {
      throw Error();
    },
    marketCheck: async () => {
      crossChecks++;
      return undefined;
    },
    backupWindow: async () => {
      restores++;
      return { stock: rows, spy: rows };
    },
    newsBackup: async () => {
      newsCalls++;
      return { errors: [], events: [] };
    },
  };
  const question = "研究 NVDA 行情";
  const local = await createContext(root, { question, local: true }, now, services);
  expect(local.daily).toHaveLength(0);
  expect([restores, crossChecks, newsCalls]).toEqual([0, 0, 0]);
  const online = await createContext(root, { question }, now, services);
  expect([restores, crossChecks, newsCalls]).toEqual([1, 0, 1]);
  expect(online.daily).toHaveLength(20);
  expect(online.sources).toContainEqual(expect.objectContaining({ provider: "Massive", status: "fallback" }));
  expect(online.sources?.some((s) => s.status === "verified")).toBeFalse();
  expect(online.priceQuality).toContain("单一行情来源");
  expect(existsSync(join(root, "data", "NVDA.csv"))).toBeFalse();
  mkdirSync(join(root, "data"));
  const stored = toCsv([{ ...rows[0], c: 103 }]);
  writeFileSync(join(root, "data", "NVDA.csv"), stored);
  const conflict = await createContext(root, { question }, now, services);
  expect(conflict.daily).toHaveLength(0);
  expect(conflict.priceQuality).toContain("行情冲突");
  expect(conflict.conflicts.join()).toContain("价格冲突");
  expect(loadContext(root, conflict.contextId).brief.manager?.status).toBe("conflict");
  expect(readFileSync(join(root, "data", "NVDA.csv"), "utf8")).toBe(stored);
});

test("a missing price does not hide dated public news or turn a headline into official evidence", async () => {
  const result = await createContext(root, { question: "NVDA 国会听证" }, now, {
    refreshPrices: async () => {},
    gatherFundamentals: async () => ({ source: "fixture" }),
    summarize: async () => {
      throw Error();
    },
    newsBackup: async () => ({
      errors: [],
      events: [
        {
          source: "RSS",
          published: "2026-03-30T13:00:00Z",
          key: "a",
          category: "听证",
          title: "公开标题",
          url: "https://example.org/item",
        },
      ],
    }),
  });
  expect(result.steps[0].why).toContain("09:00 ET 盘前");
  expect(result.steps[0].why).toContain("https://example.org/item");
  expect(result.steps[0].state).toBe("missing");
  expect(result.steps.some((s) => s.state === "source")).toBeFalse();
});

test("event research pairs dates with market phases and keeps historical headlines out of official sources", async () => {
  prices();
  const calls: string[][] = [];
  const result = await createContext(root, { question: "研究 NVDA 2026-03-20 股价异动原因" }, now, {
    refreshPrices: async () => {},
    gatherFundamentals: async () => ({ source: "fixture" }),
    summarize: async () => {
      throw Error();
    },
    historicalNews: () => async (_symbol, days) => {
      calls.push(days);
      return days.map((day) => ({
        day,
        status: "used",
        detail: "线索",
        leads: [
          {
            phase: "隔夜",
            title: "历史标题",
            timeET: day + " 08:00",
            published: day + "T12:00:00Z",
            url: "https://example.org/history",
          },
        ],
      }));
    },
  });
  expect(calls).toEqual([["2026-03-20"]]);
  const s = result.steps[0].studies?.[0];
  expect(s?.text).toContain("隔夜跳空");
  expect(s?.text).toContain("个百分点");
  expect(s?.news?.leads[0].title).toBe("历史标题");
  expect(result.steps.some((step) => step.state === "source")).toBeFalse();
  const { brief } = loadContext(root, result.contextId);
  expect(brief.steps[0].studies).toEqual([s!]);
  const { renderBoard } = await import("../../scripts/atw-dashboard");
  const render = () => renderBoard({ briefs: [brief], cases: [], research: [] }, brief.created);
  expect(render()).toContain("异动日对照 · 1 个交易日");
  expect(render()).toContain('href="https://example.org/history"');
  const lead = brief.steps[0].studies![0].news!.leads[0];
  lead.title = "<img onerror=alert(1)>";
  lead.url = "javascript:alert(1)";
  expect(render()).toContain("&lt;img");
  expect(render()).not.toContain("javascript:");
});
