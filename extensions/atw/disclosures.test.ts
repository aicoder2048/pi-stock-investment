import { expect, test } from "bun:test";
import { disclosures } from "./disclosures";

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
