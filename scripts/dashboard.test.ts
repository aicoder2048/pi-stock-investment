import { describe, expect, test } from "bun:test";
import { parseConditions, type Entry } from "../extensions/journal";
import { agenda, assess, buildActivity, corridor, episodes, lineState, nextRun, readEvents, renderHtml, renderMenu, scaleX, summary, triggeredSince, type JobState, type Status } from "./dashboard";
import { pluginScript } from "./menubar";

const entry = (id: number, symbol: string, block: string, extra: Partial<Entry> = {}): Entry => ({
  id, symbol, created: "2026-12-09T22:00:00Z", recommendation: "观望", question: "q",
  triggers: parseConditions("```复查条件\n" + block + "\n```", symbol).triggers,
  unparsed: [], expires: "2027-01-08", status: "open", ...extra,
});

describe("next run", () => {
  const wd = [1, 2, 3, 4, 5];
  test("later today, tomorrow, and over the weekend", () => {
    expect(nextRun(13, 45, wd, new Date(2026, 11, 9, 10, 0)).getDate()).toBe(9); // Wed morning → today
    expect(nextRun(13, 45, wd, new Date(2026, 11, 9, 21, 0)).getDate()).toBe(10); // Wed night → Thu
    expect(nextRun(13, 45, wd, new Date(2026, 11, 11, 20, 0)).getDate()).toBe(14); // Fri night → Mon
  });
});

describe("line state", () => {
  const [up, down, day] = entry(1, "NVDA", "收盘 > 150.5\n收盘 < 150\n日期 >= 2026-12-11").triggers;
  const closes = { NVDA: { date: "2026-12-09", c: 132.82 } };
  test("distance to a price line", () => {
    const s = lineState(up, closes, "2026-12-09");
    expect(s).toMatchObject({ kind: "price", holds: false, last: 132.82 });
    expect(s.distancePct).toBeCloseTo(13.31, 2);
  });
  test("a line that already holds", () => {
    expect(lineState(down, closes, "2026-12-09").holds).toBe(true);
  });
  test("days left on a date line", () => {
    expect(lineState(day, closes, "2026-12-09")).toMatchObject({ kind: "date", daysLeft: 2, holds: false });
    expect(lineState(day, closes, "2026-12-11").holds).toBe(true);
  });
});

describe("health", () => {
  const job = (o: Partial<JobState>): JobState => ({ name: "after-close", what: "", installed: true, running: false, runs: 3, lastExit: "0", local: "13:45", ...o });
  const now = new Date("2026-12-10T22:00:00Z");
  test("all fine", () => {
    expect(assess({ jobs: [job({})], events: [], lastCheck: "2026-12-09T22:00:00Z" }, now).level).toBe("ok");
  });
  test("a recent trigger needs attention", () => {
    const events = [{ at: "2026-12-10T21:50:00Z", event: "review", id: 5, symbol: "ANT" }];
    expect(assess({ jobs: [job({})], events, lastCheck: "2026-12-10T21:55:00Z" }, now)).toMatchObject({ level: "attention", triggered: 1 });
  });
  test("an earlier failure no longer reports an outage after a later successful review of the same decision", () => {
    const events = [{ at: "2026-12-10T18:10:00Z", event: "review-failed", id: 8, symbol: "META" },
      { at: "2026-12-10T21:50:00Z", event: "review", id: 8, symbol: "META" }];
    const status = { jobs: [job({})], events, lastCheck: "2026-12-10T21:55:00Z" };
    expect(assess(status, now).problems).toEqual([]);
    events[1].id = 9;
    expect(assess(status, now).problems[0]).toContain("#8 META");
  });
  test("not installed, failed exit, failed review, stale check", () => {
    const a = assess(
      { jobs: [job({ installed: false }), job({ name: "brief", lastExit: "1" })], events: [{ at: "2026-12-10T21:50:00Z", event: "review-failed", id: 5, symbol: "ANT" }], lastCheck: undefined },
      now,
    );
    expect(a.level).toBe("error");
    expect(a.problems.join("\n")).toMatch(/没有安装[\s\S]*退出码 1[\s\S]*#5 ANT/);
    const stale = assess({ jobs: [job({})], events: [], lastCheck: "2026-12-04T22:00:00Z" }, now);
    expect(stale.problems[0]).toContain("超过 4 天");
  });
});

test("a triggered item is paired with the decision it produced", () => {
  const t = entry(2, "SPY", "收盘 < 730", { status: "triggered", updated: "2026-12-10T01:34:00Z" });
  const r = entry(3, "SPY", "收盘 > 735", { created: "2026-12-10T01:36:26Z" });
  const other = entry(4, "ANT", "收盘 > 121", { created: "2026-12-10T02:00:00Z" });
  expect(triggeredSince([t, r, other], Date.parse("2026-12-09T00:00:00Z"))).toEqual([{ trigger: t, result: r, change: expect.anything() }]);
});

test("duty log: a trigger and the decision it produced are chained; chat questions are marked", () => {
  const events = [{ at: "2026-12-10T01:33:59Z", event: "review", id: 2, symbol: "SPY", hit: { date: "2026-12-04", trigger: "SPY 收盘低于 730", closes: { SPY: 728.08 } } }];
  const auto = entry(3, "SPY", "收盘 > 735", { created: "2026-12-10T01:36:26Z", question: "【无人值守复查】SPY 现在应该怎么做？", model: "openai-codex/gpt-6.2-sol" });
  const asked = entry(4, "ANT", "收盘 > 121", { created: "2026-12-10T02:00:00Z", question: "ANT 能买吗" });
  const log = buildActivity([auto, asked], events, [{ at: "2026-12-10T13:30:00Z", items: ["CPI 通胀", "PPI"] }]);
  expect(log.map((a) => a.kind)).toEqual(["brief", "decision", "decision", "trigger"]);
  expect(log[2]).toMatchObject({ chain: true, auto: true });
  expect(log[2].detail).toContain("开会用了 2 分 27 秒");
  expect(log[1]).toMatchObject({ auto: false, chain: false });
  expect(log[3].detail).toContain("SPY 收盘 728.08");
});

test("runs: a check collects the trigger and decision inside it, in order; other work stands alone", () => {
  const A = (at: string, kind: any, extra: any = {}) => ({ at, kind, auto: true, title: kind, ...extra });
  const eps = episodes([
    A("2026-12-10T01:31:00Z", "decision", { title: "投委会给出决议 #1 NVDA：观望" }),
    A("2026-12-10T01:33:59Z", "trigger"),
    A("2026-12-10T01:36:26Z", "decision", { chain: true }),
    A("2026-12-10T01:37:51Z", "check", { title: "收盘后检查：看了 2 条决议的复查条件" }),
    A("2026-12-10T01:38:30Z", "brief", { detail: "2 个宏观事件，台账里…" }),
  ]);
  expect(eps.map((e) => e.kind)).toEqual(["brief", "after-close", "review"]);
  expect(eps[1].steps.map((s) => s.kind)).toEqual(["check", "trigger", "decision"]);
  expect(eps[1]).toMatchObject({ hot: true, outcome: "触发 1 次 · 出了 1 份决议" });
  expect(eps[2].outcome).toBe("#1 NVDA：观望");
});

test("corridor: nearest own line below and above, other symbols and held lines left out", () => {
  const e: any = { symbol: "ANT", lines: [
    { text: "ANT 收盘高于 121.55", kind: "price", distancePct: 2.6, holds: false },
    { text: "ANT 收盘高于 130", kind: "price", distancePct: 9.7, holds: false },
    { text: "ANT 收盘低于 110.48", kind: "price", distancePct: -6.7, holds: false },
    { text: "ANT 收盘低于 118", kind: "price", distancePct: -0.4, holds: true },
    { text: "QQQ 收盘低于 500", kind: "price", distancePct: -1, holds: false },
  ] };
  expect(corridor(e)).toMatchObject({ lo: 110.48, hi: 121.55 });
});

test("watch log lines become readable events; bad lines are skipped", () => {
  const ev = readEvents('{"at":"x","event":"check","open":2,"hits":[]}\nnot json\n{"at":"y","event":"review","id":2,"symbol":"SPY","hit":{"date":"2026-12-04","trigger":"SPY 收盘低于 730"}}\n');
  expect(ev.map((e) => e.detail)).toEqual(["2 条等待，没有触发", "2026-12-04 SPY 收盘低于 730"]);
});

test("one shared distance scale: zero in the middle, far lines clamped at the edge", () => {
  expect(scaleX(0)).toEqual({ left: 50, width: 0, clamped: false });
  expect(scaleX(7.5)).toEqual({ left: 50, width: 25, clamped: false });
  expect(scaleX(-7.5)).toEqual({ left: 25, width: 25, clamped: false });
  expect(scaleX(-25)).toEqual({ left: 0, width: 50, clamped: true });
});

describe("rendering", () => {
  const s: Status = {
    generated: "2026-12-10T05:00:00Z", level: "ok", headline: "一切正常 · 1 条在等待复查", problems: [],
    jobs: [{ name: "after-close", what: "", installed: true, running: false, runs: 1, lastExit: "0", local: "13:45", next: new Date(2026, 11, 10, 13, 45) }],
    open: [{ ...entry(5, "ANT", "收盘 > 121.55  # 收复<阻力>"), lines: [{ text: "ANT 收盘高于 121.55", label: "收复<阻力>", kind: "price", last: 118.47, distancePct: 2.6, holds: false }] }],
    recent: [], closed: [], events: [], macro: [], activity: [], week: { checks: 0, triggers: 0, decisions: 0, briefs: 0, failures: 0 },
  };
  test("HTML escapes text and shows the item", () => {
    const h = renderHtml({ ...s, level: "error", problems: ["任务 <brief> 没有运行"] });
    expect(h).toContain("&lt;brief&gt;");
    expect(h).toContain("ANT");
    expect(h).not.toContain("<brief>");
    expect(h).toContain("+2.6%"); // the distance is printed, not only drawn
  });
  test("a decision is summed up by its nearest live line and its next date", () => {
    const e = { ...s.open[0], lines: [
      { text: "ANT 收盘高于 121.55", kind: "price" as const, last: 118.47, distancePct: 2.6, holds: false },
      { text: "ANT 收盘低于 110", kind: "price" as const, last: 118.47, distancePct: -7.2, holds: false },
      { text: "ANT 收盘高于 100", kind: "price" as const, last: 118.47, distancePct: -15.6, holds: true },
      { text: "到了 2026-12-12", kind: "date" as const, holds: false, daysLeft: 3 },
    ] };
    const r = summary(e);
    expect([r.nearest?.distancePct, r.nextDate?.daysLeft, r.holds]).toEqual([2.6, 3, 1]);
  });
  test("agenda: jobs, date reviews and macro events in time order", () => {
    const withDate = { ...s, open: [{ ...s.open[0], lines: [{ text: "到了 2026-12-11", label: "CPI 后", kind: "date" as const, holds: false, daysLeft: 1 }] }], macro: ["| 2026-12-10（周四） | 约 1 个交易日 | CPI 通胀 | 高 | 8:30 |"] };
    expect(agenda(withDate).map((a) => a.title)).toEqual(["CPI 通胀", "收盘后检查", "ANT 复查"]);
  });
  test("menu: icon line with the count, one line per item", () => {
    const m = renderMenu(s, "/x/dashboard.html", "/usr/bin/bun").split("\n");
    expect(m[0]).toMatch(/^1 \| templateImage=[A-Za-z0-9+/]+=*$/); // all well: the logo
    expect(m.some((l) => l.startsWith("#5 ANT · 观望 · 价格线 +2.6%"))).toBe(true);
  });
  test("plugin script quotes paths", () => {
    expect(pluginScript("/a b/bun", "/p'q")).toContain(`cd '/p'\\''q' && exec '/a b/bun' scripts/dashboard.ts --menubar`);
  });
});

test("released events from the briefs' sidecars: the recap's numbers win, 'not yet' never replaces a number", async () => {
  const { releasedFrom } = await import("./dashboard");
  const r = releasedFrom([
    { name: "2026-12-10.json", json: { results: [{ name: "CPI 通胀", date: "2026-12-10", at: 510, anchor: "ev-1", headline: "" }, { name: "FOMC", date: "2026-12-09", at: 840, anchor: "ev-0", headline: "SPY +0.1%" }] } },
    { name: "2026-12-10-close.json", json: { results: [{ name: "CPI 通胀", date: "2026-12-10", at: 510, anchor: "ev-0", headline: "核心 CPI 同比 +2.9%" }] } },
    { name: "2026-12-11.json", json: { results: [{ name: "FOMC", date: "2026-12-09", at: 840, anchor: "ev-0", headline: "" }] } },
  ]);
  expect(r.map((x) => [x.name, x.headline, x.href])).toEqual([
    ["FOMC", "SPY +0.1%", "reports/briefs/2026-12-10.html#ev-0"],
    ["CPI 通胀", "核心 CPI 同比 +2.9%", "reports/briefs/2026-12-10-close.html#ev-0"],
  ]);
  expect(r[1].at).toBe("2026-12-10T13:30:00.000Z"); // 8:30 ET
});

test("intraday: alerts and urgent reviews are their own episodes, not part of the after-close run", async () => {
  const { buildActivity, episodes } = await import("./dashboard");
  const a = buildActivity(
    [{ id: 12, created: "2026-12-10T19:40:00Z", symbol: "SPY", recommendation: "减仓", question: "【无人值守复查】【盘中紧急复查】SPY", triggers: [], unparsed: [], expires: "2027-01-09", status: "open", report: "reports/intraday/x.pdf" } as any],
    [
      { at: "2026-12-10T18:30:00Z", event: "intraday-alert", id: 8, symbol: "META", detail: "META 盘中最高 673.42 突破 669.3" },
      { at: "2026-12-10T19:30:00Z", event: "intraday-review", id: 3, symbol: "SPY", hit: { date: "2026-12-10", trigger: "SPY 收盘低于 714.55", detail: "现价 700" } },
      { at: "2026-12-10T21:45:00Z", event: "check", open: 4, hits: [] },
    ],
    [],
  );
  const eps = episodes(a);
  expect(eps.map((e) => [e.kind, e.title])).toEqual([["after-close", "收盘后值守"], ["intraday", "盘中紧急复查"], ["intraday", "盘中提醒"]]);
  expect(eps[1].outcome).toBe("#12 SPY：减仓");
  expect(eps[1].steps.find((s) => s.report)?.report).toBe("reports/intraday/x.pdf");
  expect(eps[0].steps).toHaveLength(1);
});

test("intraday quotes show until the close lands in the data", async () => {
  const { attachLive } = await import("./dashboard");
  const q = { price: 705.85, time: "2026-12-10T20:44:04Z", high: 725.58, low: 704.2, prevClose: 724.75 };
  const ev = [{ at: "2026-12-10T20:44:06Z", event: "intraday-check", quotes: { SPY: q } }] as any;
  const open = () => [{ symbol: "SPY", lastClose: { date: "2026-12-09", c: 724.75 } }] as any;
  const a = open(); attachLive(a, ev, new Date("2026-12-10T20:50:00Z"));
  expect(a[0].live).toEqual(q);
  const closed = [{ symbol: "SPY", lastClose: { date: "2026-12-10", c: 706.1 } }] as any; attachLive(closed, ev, new Date("2026-12-10T21:50:00Z"));
  expect(closed[0].live).toBeUndefined();
  const next = open(); attachLive(next, ev, new Date("2026-12-11T15:00:00Z")); // yesterday's quotes are stale
  expect(next[0].live).toBeUndefined();
});

test("a brief's listed macro events, by name", async () => {
  const { briefEvents } = await import("./dashboard");
  expect(briefEvents("| 日期 | 状态 | 事件 |\n|---|---|---|\n| 2026-12-10（周四） | 今天，**已公布** | CPI 通胀 | 高 | 8:30 |\n| 2026-12-11（周五） | 明天 | **PPI** | 中 | 8:30 |")).toEqual(["CPI 通胀", "PPI"]);
});
