import { describe, expect, test } from "bun:test";
import { counts, judge, scoreEntry, summarize } from "./scorecard";

const bars = (start: string, closes: number[]) =>
  closes.map((c, i) => ({ date: new Date(Date.parse(start) + i * 86_400_000).toISOString().slice(0, 10), o: c, h: c, l: c, c, adj: c, v: 1 }));
const entry = (recommendation: string, created = "2026-12-03T22:00:00Z") =>
  ({ id: 1, symbol: "TSLA", created, recommendation, triggers: [], unparsed: [], question: "", expires: "2027-01-01", status: "open" }) as any;

describe("judge", () => {
  test("buy is right when the price rose", () => expect(judge("买入", 2.1, 3).verdict).toBe("对"));
  test("reduce is right when the price fell", () => expect(judge("减仓", -1, 3).verdict).toBe("对"));
  test("wait is wrong only when it missed a rise above the band", () => {
    expect(judge("观望", 6, 5)).toEqual({ verdict: "错", note: "错过上涨 +6.0%" });
    expect(judge("观望", -9, 5)).toEqual({ verdict: "对", note: "躲过下跌 −9.0%" });
    expect(judge("观望", 2, 5).verdict).toBe("对");
  });
  test("an unknown stance is not judged", () => expect(judge(undefined, 5, 3).verdict).toBe("—"));
});

describe("scoreEntry", () => {
  // decided 12-03 17:00 New York (after the close) → starting price is the 12-03 close
  const rows = bars("2026-12-01", [100, 101, 102, 103, 104, 105, 106, 107, 108, 109]);
  test("starts from the last close the committee saw and counts trading bars", () => {
    const s = scoreEntry(entry("分批建仓"), rows);
    expect(s.ref).toEqual({ date: "2026-12-03", c: 102 });
    expect(s.at[5]).toMatchObject({ date: "2026-12-08", verdict: "对" });
    expect(s.at[5]!.ret).toBeCloseTo(4.9, 1);
    expect(s.at[20]).toBeUndefined();
  });
  test("a decision before the open starts from the day before", () => {
    expect(scoreEntry(entry("观望", "2026-12-03T13:00:00Z"), rows).ref?.date).toBe("2026-12-02");
  });
});

describe("which decisions count", () => {
  test("tests are left out", () => expect(counts(entry("测试：等待回调"))).toBe(false));
  test("a decision replaced before its first session closed is left out", () => {
    expect(counts({ ...entry("观望", "2026-12-10T01:31:00Z"), status: "superseded", updated: "2026-12-10T08:24:00Z" })).toBe(false);
    expect(counts({ ...entry("观望", "2026-12-10T01:31:00Z"), status: "superseded", updated: "2026-12-12T08:24:00Z" })).toBe(true);
  });
  test("summary", () => {
    const rows = bars("2026-12-01", Array.from({ length: 30 }, (_, i) => 100 + i));
    expect(summarize([scoreEntry(entry("分批建仓"), rows), scoreEntry(entry("减仓"), rows)])).toBe("5 日对 1/2 · 20 日对 1/2");
  });
});
