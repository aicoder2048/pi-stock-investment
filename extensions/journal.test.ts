import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clampDates, decisionChange, describe as say, earliestReview, stanceOf, formatEntry, loadJournal, parseConditions } from "./journal";

const BLOCK = [
  "## 投委会决议",
  "**建议：等待条件**",
  "",
  "```复查条件",
  "收盘 > 745                              # 收复 745",
  "- 收盘 <= 686.75",
  "日期 >= 2026-12-11 且 收盘 > 701.45     # CPI 公布后站上 701.45",
  "QQQ 收盘 < 600",
  "出现 MACD 底背离",
  "到期 2027-01-08",
  "```",
].join("\n");

describe("复查条件 block", () => {
  test("lines are alternatives, 且 joins, other symbols, expiry, comments", () => {
    const p = parseConditions(BLOCK, "SPY");
    expect(p.found).toBe(true);
    expect(p.expires).toBe("2027-01-08");
    expect(p.triggers.map((t) => t.all)).toEqual([
      [{ kind: "close", symbol: "SPY", op: ">", value: 745 }],
      [{ kind: "close", symbol: "SPY", op: "<=", value: 686.75 }],
      [
        { kind: "date", op: ">=", value: "2026-12-11" },
        { kind: "close", symbol: "SPY", op: ">", value: 701.45 },
      ],
      [{ kind: "close", symbol: "QQQ", op: "<", value: 600 }],
    ]);
    expect(p.triggers[2].label).toBe("CPI 公布后站上 701.45");
    expect(p.unparsed).toEqual(["出现 MACD 底背离"]); // judgement calls stay with people
  });
  test("full-width and ≥ symbols, thousands separators, ~~~ fences", () => {
    const p = parseConditions("~~~复查条件\n收盘价 ≥ 1,234.5\n日期 ≥ 2027-02-01\n~~~", "BRK-B");
    expect(p.triggers.map((t) => t.all[0])).toEqual([
      { kind: "close", symbol: "BRK-B", op: ">=", value: 1234.5 },
      { kind: "date", op: ">=", value: "2027-02-01" },
    ]);
  });
  test("no block", () => {
    expect(parseConditions("## 投委会决议\n观望", "SPY")).toEqual({ found: false, triggers: [], unparsed: [] });
  });
  test("readable description", () => {
    expect(say({ kind: "close", symbol: "SPY", op: "<", value: 686.75 })).toBe("SPY 收盘低于 686.75");
  });
});

test("historical journal remains readable without write or close commands", async () => {
  const root = mkdtempSync(join(tmpdir(), "archived-journal-"));
  try {
    mkdirSync(join(root, "journal"));
    const file = join(root, "journal/decisions.json");
    const raw = JSON.stringify([{ id: 3, symbol: "SPY", created: "2026-12-09", status: "open", triggers: [], unparsed: [] }]);
    writeFileSync(file, raw);
    expect(formatEntry(loadJournal(root)[0])).toContain("#3 SPY");
    const archive = await import("./journal");
    for (const name of ["saveJournal", "recordDecision", "closeEntry", "default"]) expect(name in archive).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(raw);
  } finally {
    rmSync(root, {recursive:true, force:true});
  }
});

describe("earliest review date", () => {
  test("a decision made overnight before the open reviews the next trading day, not the same day", () => {
    expect(earliestReview(new Date("2026-12-10T08:40:00Z"))).toBe("2026-12-11"); // 03:40 ET Thursday
  });
  test("a Friday evening decision reviews on Monday", () => {
    expect(earliestReview(new Date("2026-12-11T22:00:00Z"))).toBe("2026-12-14");
  });
  test("crypto: the next calendar day", () => {
    expect(earliestReview(new Date("2026-12-12T15:00:00Z"), true)).toBe("2026-12-13");
  });
  test("a same-day date condition is moved to the earliest review date", () => {
    const t = clampDates(parseConditions("```复查条件\n日期 >= 2026-12-10 且 收盘 > 700  # CPI 后\n收盘 < 650\n```", "SPY").triggers, "2026-12-11");
    expect(t[0].text).toBe("日期 >= 2026-12-11 且 收盘 > 700");
    expect(t[0].all[0]).toEqual({ kind: "date", op: ">=", value: "2026-12-11" });
    expect(t[0].label).toContain("原定 2026-12-10");
    expect(t[1].text).toBe("收盘 < 650");
  });
  test("a later date is kept", () => {
    const t = clampDates(parseConditions("```复查条件\n日期 >= 2026-12-15\n```", "SPY").triggers, "2026-12-11");
    expect(t[0].text).toBe("日期 >= 2026-12-15");
    expect(t[0].label).toBeUndefined();
  });
});

describe("decision change", () => {
  const entry = (id: number, recommendation: string | undefined, lines: number[]) =>
    ({ id, symbol: "TSLA", recommendation, triggers: lines.map((v) => ({ text: "", all: [{ kind: "close", symbol: "TSLA", op: "<", value: v }] })) }) as any;
  test("stances from free-text recommendations", () => {
    expect(["观望", "TSLA空仓观望", "ANT观望", "分批建仓", "减仓三分之一", "现在不抄底先观望", "持有", "等待条件", undefined].map(stanceOf)).toEqual(
      ["观望", "观望", "观望", "买入", "减仓", "观望", "观望", "观望", undefined],
    );
  });
  test("same stance is not a change, even with new price lines", () => {
    expect(decisionChange(entry(7, "TSLA空仓观望", [344.33, 371.6]), entry(10, "观望", [340, 365]))).toEqual({ changed: false, text: "建议不变（观望）；价格线 344.33 / 371.60 → 340.00 / 365.00" });
  });
  test("a new stance is a change", () => {
    expect(decisionChange(entry(7, "观望", [344.33]), entry(10, "减仓三分之一", [344.33]))).toEqual({ changed: true, text: "建议变了：观望 → 减仓" });
  });
  test("unknown stance is reported, not hidden", () => {
    expect(decisionChange(entry(7, undefined, []), entry(10, "观望", [])).changed).toBe(true);
  });
  test("first decision on a symbol", () => {
    expect(decisionChange(undefined, entry(10, "分批建仓", [])).text).toBe("首次决议：买入");
  });
});

test("盘中 lines parse as intraday price lines", async () => {
  const { parseConditions, describe: d } = await import("./journal");
  const p = parseConditions("```复查条件\n盘中 < 330  # 硬止损\nQQQ 盘中 >= 600\n收盘 < 344\n```", "TSLA");
  expect(p.triggers.map((t) => t.all[0])).toEqual([
    { kind: "close", symbol: "TSLA", op: "<", value: 330, intraday: true },
    { kind: "close", symbol: "QQQ", op: ">=", value: 600, intraday: true },
    { kind: "close", symbol: "TSLA", op: "<", value: 344 },
  ]);
  expect(d(p.triggers[0].all[0])).toBe("TSLA 盘中低于 330");
});
