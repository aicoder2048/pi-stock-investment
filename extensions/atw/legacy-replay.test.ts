import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConditions, type Entry } from "../journal";
import { toCsv } from "../market-data";
import { replayJournal } from "./legacy-replay";

function seedArchive(entries: Entry[], root: string) {
  mkdirSync(join(root, "journal"), { recursive: true });
  writeFileSync(join(root, "journal/decisions.json"), JSON.stringify(entries));
}

let root: string;
const now = Date.parse("2026-12-14T18:00:00Z");
const days = ["2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-14"];

function csv(symbol: string, closes: (number | null)[]) {
  const rows = closes.flatMap((c, i) => (c === null ? [] : [{ date: days[i], o: c, h: c, l: c, c, adj: 1, v: 1 }]));
  writeFileSync(join(root, "data", symbol + ".csv"), toCsv(rows));
}

function entry(lines: string, overrides: Partial<Entry> = {}): Entry {
  const { triggers, unparsed } = parseConditions("```复查条件\n" + lines + "\n```", "XYZ");
  return {
    id: 1,
    symbol: "XYZ",
    question: "test",
    status: "open",
    created: "2026-12-08T21:00:00Z",
    triggers,
    unparsed,
    expires: "2026-12-31",
    ...overrides,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "atw-replay-"));
  mkdirSync(join(root, "data"));
  csv("SPY", [200, 201, 202, 203, 204]);
  csv("XYZ", [99, 98, 101, 99, 104]);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("compares the earliest edge, breaking ties in journal order, without touching the journal or live ledger", async () => {
  seedArchive(
    [
      entry("收盘 < 100\n日期 > 2026-12-09 且 收盘 > 100 # first\n收盘 > 100"),
      entry("收盘 > 103", { id: 2 }),
      entry("收盘 < 100", { id: 3 }),
      entry("收盘 > 100", { id: 4, status: "superseded" }),
    ],
    root,
  );
  mkdirSync(join(root, ".atw-review"));
  writeFileSync(join(root, ".atw-review/ledger.sqlite"), "untouched");
  const files = () =>
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => [f.name, readFileSync(join(f.parentPath, f.name), "utf8")]);
  const before = files();
  const report = await replayJournal(root, now);
  expect(report.through).toBe("2026-12-11");
  expect(report.counts).toEqual({ entries: 3, rules: 5, comparable: 3, unsupported: 0, mismatched: 0, untested: 0 });
  const first = { day: "2026-12-10", ruleId: 1 };
  const reset = { day: "2026-12-11", ruleId: 0 };
  expect(report.entries[0]).toMatchObject({ cursor: days[0], eligibleDays: 3, status: "match", legacy: first, atw: first });
  expect(report.entries[1]).toMatchObject({ status: "match", legacy: null, atw: null });
  expect(report.entries[2]).toMatchObject({ status: "match", legacy: reset, atw: reset });
  expect(await replayJournal(root, now)).toEqual(report);
  expect(files()).toEqual(before);
});

test("preserves the expiry difference instead of clipping legacy input to ATW's expiry", async () => {
  seedArchive([entry("收盘 < 100", { expires: "2026-12-10" }), entry("日期 >= 2026-12-10", { id: 2, expires: "2026-12-10" })], root);
  const report = await replayJournal(root, now);
  expect(report.counts).toMatchObject({ mismatched: 1, comparable: 2 });
  expect(report.entries[0]).toMatchObject({
    status: "mismatch",
    eligibleDays: 2,
    legacy: { day: "2026-12-11", ruleId: 0 },
    atw: null,
  });
  expect(report.entries[0].reason).toContain("到期");
  expect(report.entries[1]).toMatchObject({ status: "match", eligibleDays: 1, atw: { day: "2026-12-10" } });
  expect(report.entries[1].reason).toContain("已过期");
});

test("excludes untested entries and includes the decision day made before the close", async () => {
  seedArchive(
    [
      entry("收盘 < 100", { created: "2026-12-11T21:00:00Z" }),
      entry("收盘 < 100", { id: 2, created: "2026-12-11T20:59:00Z" }),
      entry("日期 > 2026-12-11", { id: 3 }),
    ],
    root,
  );
  const report = await replayJournal(root, now);
  expect(report.counts).toMatchObject({ untested: 2, comparable: 1 });
  expect(report.entries[0]).toMatchObject({ status: "untested", eligibleDays: 0 });
  expect(report.entries[1]).toMatchObject({ status: "match", eligibleDays: 1, atw: { day: days[3] } });
  expect(report.entries[2]).toMatchObject({ status: "untested", eligibleDays: 0 });
});

test("does not weaken unsupported alternatives or compare partial observations", async () => {
  seedArchive(
    [
      entry("收盘 > 100\n盘中 < 98"),
      entry("收盘 >= 101", { id: 2 }),
      entry("QQQ 收盘 > 80", { id: 3 }),
      entry("日期 >= 2026-12-10", { id: 4, symbol: "MISSING" }),
      entry("收盘 < 100", { id: 5 }),
      entry("收盘 > 100\nmanual", { id: 6 }),
    ],
    root,
  );
  csv("XYZ", [99, null, 101, 99]);
  const report = await replayJournal(root, now);
  expect(report.counts).toMatchObject({ entries: 6, comparable: 0, unsupported: 6 });
  for (const [i, reason] of ["盘中", ">=", "跨标的", "MISSING", "2026-12-09", "未解析"].entries()) {
    expect(report.entries[i].reason).toContain(reason);
  }
});

test("missing journal, missing baseline, and gaps even in both calendars cannot pass", async () => {
  await expect(replayJournal(root, now)).rejects.toThrow();
  seedArchive([entry("收盘 > 100")], root);
  csv("XYZ", [null, 98, 101, 99]);
  expect((await replayJournal(root, now)).entries[0].reason).toContain(days[0]);
  csv("SPY", [200, 201, null, 203]);
  csv("XYZ", [99, 98, null, 99]);
  expect((await replayJournal(root, now)).entries[0].reason).toContain(days[2]);
});
