import { expect, test } from "bun:test";
import { webEvidence } from "./web-evidence";
const now = Date.parse("2026-12-14T17:00:00Z");
const req = { symbol: "META", now, quarter: "2026-09-30", earnings: true };
const url = "https://investor.atmeta.com/releases/quarter-results";
const title = "Meta Reports Third Quarter 2026 Results";
const content = `## ${title}
October 21, 2026
Meta Platforms (Nasdaq: META) reports results for the quarter ended September 30, 2026.
Expenses include a $9.89 billion charge.
Cash flow from operating activities was $32.79 billion and free cash flow was negative $2.12 billion.
Capital expenditures include principal payments on finance leases.`;
const table = `
| (In millions) |
| | Three Months Ended September 30, | |
| | 2026 | 2025 |
| Net cash provided by operating activities | 32,786 | 11 |
| Purchases of property and equipment | (33,942) | 22 |
| Principal payments on finance leases | (964) | 33 |
| Free cash flow | (2,120) | 44 |`;
const signal = new AbortController().signal;
const client = {
  search: async (_query: string) => [{ url: url + "#1", title, date: "2026-10-20T16:00:00Z" }],
  fetch: async (_url: string) => ({ title, content }),
};
test("use release date, restrict fetch to issuer and retry the same incomplete filing once", async () => {
  const fetched: string[] = [];
  const result = await webEvidence(
    req,
    signal,
    {
      search: async (q) => {
        expect(q).toContain("site:investor.atmeta.com");
        return [{ url: url.replace(".com/", ".com.evil.org/"), title }, ...(await client.search(q))];
      },
      fetch: async (u) => {
        fetched.push(u);
        return { title, content };
      },
    },
    async (u) => {
      fetched.push(u);
      return content + table;
    },
  );
  expect(fetched).toEqual([url, url]);
  expect(result.release?.published).toBe("2026-10-21");
  expect(result.release?.detail).toContain("9.89");
  expect(result.release?.detail).toContain("(964)");
  expect(result.release?.detail).toContain("(2,120)");
  expect(result.release?.impact).toContain("Firecrawl");
});
test("complete release uses no fallback, mismatched quarter, wrong date and offsite pages are rejected", async () => {
  let calls = 0;
  const result = await webEvidence(req, signal, { ...client, fetch: async () => ({ title, content: content + table }) }, async () => {
    calls++;
    return "";
  });
  expect(calls).toBe(0);
  expect(result.release?.detail).toContain("(964)");
  for (const body of [
    content.replace("September", "June"),
    content.replace("quarter ended", "quarter compared with"),
    content.replace("October 21, 2026", "January 20, 2027"),
    "No results",
  ]) {
    expect((await webEvidence(req, signal, { ...client, fetch: async () => ({ title, content: body }) })).release).toBeUndefined();
  }
});
test("no fabricated rows when table unavailable and a failed search is explicit", async () => {
  const incomplete = await webEvidence(req, signal, client, async () => {
    throw Error("private");
  });
  expect(incomplete.release?.impact).toContain("缺");
  expect(JSON.stringify(incomplete)).not.toContain("private");
  expect((await webEvidence(req, signal, { ...client, search: async () => [] })).checks.join("")).toContain("未找到");
});
test("SEC results need matching issuer, accession and dated filing index, not a search date or a signature date", async () => {
  const page = "https://www.sec.gov/Archives/edgar/data/1318605/000162828026077532/tsla-20261207.htm";
  const index =
    "Form 8-K SEC Accession No. 0001628280-26-077532 Filing Date 2026-12-07 Accepted 2026-12-07 06:45:20 Tesla CIK: 0001318605";
  const check = (doc: string, ticker = "TSLA", link = page) =>
    webEvidence({ symbol: "TSLA", now, earnings: false, event: "merger" }, signal, {
      search: async () => [{ url: link, title: "tsla-20261207" }],
      fetch: async (u) => ({
        title: "8-K",
        content:
          u === link
            ? "Form 8-K Trading Symbol: " +
              ticker +
              " | Item 8.01. We terminated discussions regarding a potential business combination."
            : doc,
      }),
    });
  expect((await check(index)).items[0].detail).toContain("停止讨论");
  expect((await check(index, "OTHER")).items).toHaveLength(0);
  expect((await check(index.replace("1318605", "1318606"), "TSLA", page.replace("1318605", "1318606"))).items).toHaveLength(0);
  for (const text of [
    "",
    index.replace("06:45:20", "99:00:00"),
    index.replace("0001318605", "0000000001"),
    index.replace("077532", "077533"),
    index.replaceAll("2026-12-07", "2026-12-15"),
  ])
    expect((await check(text)).items).toHaveLength(0);
});

test("a prior period value or a different first column cannot fill a missing quarter", async () => {
  for (const wrong of [table.replace("(2,120)", ""), table.replace("2026 |", "2025 |"), table.replace("September", "June")]) {
    let calls = 0;
    const result = await webEvidence(
      req,
      signal,
      { ...client, fetch: async () => ({ title, content: content + wrong }) },
      async () => {
        calls++;
        return content + wrong;
      },
    );
    expect(calls).toBe(1);
    expect(result.release?.detail).not.toContain("44");
    expect(result.release?.detail).not.toContain("(964)");
    expect(result.release?.impact).toContain("仍有缺项");
  }
});

test("when the platform lacks a quarter, recover only a recent explicitly dated issuer release", async () => {
  const recovery = { ...req, quarter: undefined };
  const result = await webEvidence(recovery, signal, client, async () => content + table);
  expect(result.release?.title).toContain("2026-09-30");
  expect(result.release?.impact).toContain("尚未确认是最新一期");
  expect(result.sources?.map((s) => s.status)).toEqual(["fallback", "fallback"]);
  const old = await webEvidence(recovery, signal, {
    ...client,
    fetch: async () => ({ title, content: content.replaceAll("2026", "2025") }),
  });
  expect(old.release).toBeUndefined();
});
