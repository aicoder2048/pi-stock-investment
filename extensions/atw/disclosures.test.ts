import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test } from "bun:test";
import { checkDisclosures, dealEvidence, disclosures, filingNotes } from "./disclosures";

const now = Date.parse("2026-03-10T12:00:00Z");
const signal = new AbortController().signal;
const identity = "ATW research@example.org";
const article = (name: string, date = "March 03, 2026", href = "/news/" + name) => `<article>
<span class="index-item-text-info-date">${date}</span>
<h3 class="index-item-text-title"><a href="${href}"> ${name} &amp; team </a></h3>
<div class="index-item-text-description">Company <b>update</b></div>
</article>`;

test("issuer releases preserve source date, deduplicate, filter future, malformed and unrelated links", async () => {
  const rows = await disclosures(
    "NVDA",
    now,
    signal,
    async (url, init) => {
      expect(init.redirect).toBe("error");
      if (url.endsWith("2")) throw Error("unavailable");
      return new Response(
        article("Board") +
          article("old", "January 1, 2026") +
          article("bad", "February 31, 2026") +
          article("future", "March 11, 2026") +
          article("external", undefined, "https://example.org/news/other"),
      );
    },
    "",
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ date: "2026-03-03", title: "Board & team", url: "https://nvidianews.nvidia.com/news/Board" });
  expect(rows[0].detail).toContain("Company update");
});
test("limit to eight without losing earlier governance disclosures when commercial releases crowd the first page", async () => {
  const rows = await disclosures(
    "NVDA",
    now,
    signal,
    async () => new Response(Array.from({ length: 10 }, (_, i) => article("product-" + i)).join("") + article("CEO", "February 20, 2026")),
    "",
  );
  expect(rows).toHaveLength(8);
  expect(rows.at(-1)?.title).toContain("CEO");
});

const issuer = {
  cik: "0000000123",
  tickers: ["XYZ-A"],
  filings: {
    recent: {
      form: ["8-K", "8-K", "8-K", "10-Q"],
      filingDate: Array(4).fill("2026-03-10"),
      acceptanceDateTime: ["2026-03-10T10:12:30Z", "2026-03-10T10:12:30Z", "2026-03-10T10:12:30Z", "2026-03-10T13:12:30Z"],
      accessionNumber: ["0000000123-26-000123", "0000000123-26-000124", "unknown", "0000000123-26-000125"],
      primaryDocument: ["doc.htm", "../path.htm", "doc.html", "q1.htm"],
      items: ["5.02"],
    },
  },
};
const index = { "0": { ticker: "XYZ-A", cik_str: 123 } };
test("SEC exact issuer match, safe document URL, acceptance cutoff, index-only status", async () => {
  const calls: string[] = [];
  const rows = await disclosures(
    "XYZ.A",
    now,
    signal,
    async (url, init) => {
      calls.push(url);
      expect(new Headers(init.headers).get("user-agent")).toBe(identity);
      return Response.json(url.endsWith("tickers.json") ? index : issuer);
    },
    identity,
  );
  expect(calls).toEqual(["https://www.sec.gov/files/company_tickers.json", "https://data.sec.gov/submissions/CIK0000000123.json"]);
  expect(rows).toHaveLength(1);
  expect(rows[0].url).toBe("https://www.sec.gov/Archives/edgar/data/123/000000012326000123/doc.htm");
  expect(rows[0].detail).toContain("尚未核对正文");
  expect(rows[0].title).toContain("5.02");
  for (const bad of [{ cik: "90" }, { tickers: ["ABC"] }]) {
    const other = await disclosures(
      "XYZ.A",
      now,
      signal,
      async (url) => Response.json(url.endsWith("tickers.json") ? index : { ...issuer, ...bad }),
      identity,
    );
    expect(other).toEqual([]);
  }
});
test("missing identity, cancellation and upstream failure degrade to no records", async () => {
  let calls = 0;
  const offline = async () => {
    calls++;
    throw Error("unavailable");
  };
  expect(await disclosures("XYZ", now, signal, offline, "")).toEqual([]);
  expect(await disclosures("NVDA", now, AbortSignal.abort(), offline, identity)).toEqual([]);
  expect(calls).toBe(0);
  expect(await disclosures("XYZ", now, signal, offline, identity)).toEqual([]);
  expect(calls).toBe(1);
});

test("SEC distinguishes disabled, failed, checked-empty, index-only and actually read filings", async () => {
  const fail = async () => {
    throw Error("do not leak private data");
  };
  const check = async (items: string[], html?: string) =>
    checkDisclosures(
      "XYZ.A",
      now,
      signal,
      async (url, init) => {
        expect(new URL(url).hostname.endsWith(".sec.gov")).toBeTrue();
        expect(init.redirect).toBe("error");
        expect(new Headers(init.headers).get("user-agent")).toBe(identity);
        if (url.endsWith("tickers.json")) return Response.json(index);
        if (url.endsWith(".json"))
          return Response.json({ ...issuer, filings: { recent: { ...issuer.filings.recent, items: ["8.01"], form: items } } });
        return html ? new Response(html) : fail();
      },
      identity,
    );
  expect((await checkDisclosures("TSLA", now, signal, fail, "")).checks.join(" ")).toContain("查询未执行");
  const failure = await checkDisclosures("TSLA", now, signal, fail, identity);
  expect(failure.checks.join(" ")).toContain("查询失败");
  expect(failure.checks.join(" ")).not.toContain("private data");
  expect((await check([])).checks.join(" ")).toContain("近 45 天匹配 0 份");
  expect((await check(["8-K"])).items[0].detail).toContain("正文读取失败");
  const row = (
    await check(
      ["8-K"],
      "<p>Item 8.01 Other Events. The companies have terminated discussions regarding a potential business combination. Advisor engagements have been terminated.</p>",
    )
  ).items[0];
  expect(row.detail).toContain("已读取正文");
  expect(row.detail).toContain("停止讨论");
  expect(row.availableAt).toBe("2026-03-10T10:12:30.000Z");
});

test("negotiations, adviser contracts, cancellations and conditional agreement language stay distinct", () => {
  expect(dealEvidence("They terminated the merger agreement.")).toContain("终止合并协议");
  expect(dealEvidence("The board will discontinue its evaluation of a potential combination.")).toBeUndefined();
  expect(dealEvidence("The committees have not terminated discussions concerning a merger.")).toBeUndefined();
  expect(dealEvidence("They terminated their advisors during merger talks.")).toBeUndefined();
  expect(dealEvidence("If the merger agreement was terminated, costs could arise.")).toBeUndefined();
  expect(dealEvidence("The committee has determined to discontinue its evaluation of a potential combination with the company.")).toContain(
    "停止讨论",
  );
});

test("local 8-K notes are bounded to their issuer and availability and never become URLs to fetch", async () => {
  const root = mkdtempSync(join(tmpdir(), "atw-doc-"));
  try {
    const dir = join(root, ".atw-review", "filing-notes");
    mkdirSync(dir, { recursive: true });
    const row = {
      symbol: "XYZ",
      issuer: "Example",
      accepted: "2026-03-10T10:00:00Z",
      checked: "2026-03-10T11:00:00Z",
      quote: "The companies have terminated discussions regarding a potential business combination",
      url: "https://www.sec.gov/Archives/edgar/data/123/000000012326000123/xyz-20260310.htm",
    };
    writeFileSync(
      join(dir, "XYZ.json"),
      JSON.stringify([row, { ...row, checked: "2026-03-11T12:00:00Z" }, { ...row, url: "https://example.org" }, { ...row, symbol: "ABC" }]),
    );
    expect(filingNotes(root, "XYZ", now)).toHaveLength(1);
    const out = await checkDisclosures(
      "XYZ",
      now,
      signal,
      async () => {
        throw Error("offline");
      },
      "",
      root,
    );
    expect(out.items[0].detail).toContain("非本次联网核验");
    expect(out.checks.join(" ")).toContain("未执行");
    expect(filingNotes(root, "XYZ", now - 7200000)).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
