import { describe, expect, test } from "bun:test";
import { parseConditions, type Entry } from "../extensions/journal";
import { assess, lineState, nextRun, readEvents, renderHtml, renderMenu, triggeredSince, type JobState, type Status } from "./dashboard";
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
  expect(triggeredSince([t, r, other], Date.parse("2026-12-09T00:00:00Z"))).toEqual([{ trigger: t, result: r }]);
});

test("watch log lines become readable events; bad lines are skipped", () => {
  const ev = readEvents('{"at":"x","event":"check","open":2,"hits":[]}\nnot json\n{"at":"y","event":"review","id":2,"symbol":"SPY","hit":{"date":"2026-12-04","trigger":"SPY 收盘低于 730"}}\n');
  expect(ev.map((e) => e.detail)).toEqual(["2 条等待，没有触发", "2026-12-04 SPY 收盘低于 730"]);
});

describe("rendering", () => {
  const s: Status = {
    generated: "2026-12-10T05:00:00Z", level: "ok", headline: "一切正常 · 1 条在等待复查", problems: [],
    jobs: [{ name: "after-close", what: "", installed: true, running: false, runs: 1, lastExit: "0", local: "13:45", next: new Date(2026, 11, 10, 13, 45) }],
    open: [{ ...entry(5, "ANT", "收盘 > 121.55  # 收复<阻力>"), lines: [{ text: "ANT 收盘高于 121.55", label: "收复<阻力>", kind: "price", last: 118.47, distancePct: 2.6, holds: false }] }],
    recent: [], closed: [], events: [], macro: [],
  };
  test("HTML escapes text and shows the item", () => {
    const h = renderHtml(s);
    expect(h).toContain("收复&lt;阻力&gt;");
    expect(h).toContain("ANT");
    expect(h).not.toContain("<阻力>");
  });
  test("menu: icon line with the count, one line per item", () => {
    const m = renderMenu(s, "/x/dashboard.html", "/usr/bin/bun").split("\n");
    expect(m[0]).toBe("1 | sfimage=checkmark.seal sfcolor=#1A7F6B");
    expect(m.some((l) => l.startsWith("#5 ANT · 观望 · 价格线 +2.6%"))).toBe(true);
  });
  test("plugin script quotes paths", () => {
    expect(pluginScript("/a b/bun", "/p'q")).toContain(`cd '/p'\\''q' && exec '/a b/bun' scripts/dashboard.ts --menubar`);
  });
});
