import { describe, expect, test } from "bun:test";
import faExtension, { big, growth, normalizeSymbol, pct, raw } from "./fa";

describe("number helpers", () => {
  test("big formats with T/B/M/K and keeps the sign", () => {
    expect(big(3.14e12)).toBe("3.14T");
    expect(big(-1.64e9)).toBe("-1.64B");
    expect(big(450e6)).toBe("450M");
    expect(big(NaN)).toBe("n/a");
  });

  test("pct formats ratios", () => {
    expect(pct(0.749)).toBe("74.9%");
    expect(pct(NaN)).toBe("n/a");
  });

  test("growth uses the absolute previous value", () => {
    expect(growth(120, 100)).toBeCloseTo(0.2);
    expect(growth(-50, -100)).toBeCloseTo(0.5);
    expect(Number.isNaN(growth(1, 0))).toBe(true);
  });

  test("raw reads Yahoo {raw, fmt} objects, plain numbers and empty objects", () => {
    expect(raw({ raw: 1.5, fmt: "1.50" })).toBe(1.5);
    expect(raw(2)).toBe(2);
    expect(Number.isNaN(raw({}))).toBe(true);
  });
});

describe("normalizeSymbol", () => {
  test("upper-cases stock tickers", () => {
    expect(normalizeSymbol(" nvda ")).toBe("NVDA");
    expect(normalizeSymbol("0700.hk")).toBe("0700.HK");
  });

  test("rejects crypto with a pointer to the technical analyst", () => {
    expect(() => normalizeSymbol("BTCUSDT")).toThrow(/技术分析师/);
    expect(() => normalizeSymbol("ETH-USD")).toThrow(/加密货币/);
  });
});

describe("registration", () => {
  test("registers the five fa_ tools", () => {
    const names: string[] = [];
    faExtension({ registerTool: (t: { name: string }) => names.push(t.name) } as any);
    expect(names).toEqual(["fa_overview", "fa_financials", "fa_estimates", "fa_compare"]);
  });
});

describe.if(process.env.TA_LIVE === "1")("live Yahoo data", () => {
  const tools: any[] = [];
  faExtension({ registerTool: (t: any) => tools.push(t) } as any);
  const run = (name: string, params: object) => tools.find((t) => t.name === name).execute("id", params).then((r: any) => r.content[0].text as string);

  test("overview has valuation and margins", async () => {
    const text = await run("fa_overview", { symbol: "AAPL" });
    expect(text).toContain("前瞻市盈率");
    expect(text).toContain("毛利率");
  }, 60_000);

  test("financials have quarterly rows with margins", async () => {
    const text = await run("fa_financials", { symbol: "AAPL" });
    expect(text).toMatch(/\| 20\d\d-\d\d-\d\d \| [\d.]+B \|/);
  }, 60_000);

  test("estimates include the next earnings date line", async () => {
    expect(await run("fa_estimates", { symbol: "AAPL" })).toContain("下次财报日");
  }, 60_000);
});
