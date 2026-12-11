/**
 * ticker.ts — pi extension: a scrolling market ticker below the input box.
 *
 *   行情 ›  SPY 716.94 −1.02%  │  QQQ …  │  VIX 21.93 +0.46%  │  BTC 49,780 +5.26%  │  …  │  美股 盘中 · 15:30 ET
 *
 * Data: Yahoo Finance (the same source as yfinance and our ta / fa tools), chart endpoint
 * per symbol, no API key. Change is versus the previous close. Yahoo quotes can be delayed.
 *
 * Symbols, in order: the market (SPY QQQ DIA IWM ^VIX), crypto (BTC-USD ETH-USD), your
 * watchlist (ticker.json, managed with /ticker add|remove), and holdings from portfolio.json.
 *
 * Commands: /ticker [on|off|status|add SYM…|remove SYM…]
 * Refreshes every 60 s; scrolls only when the line is wider than the terminal.
 * Does nothing without an interactive UI (print / JSON mode, committee workers).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// ============================================================================
// Symbols
// ============================================================================

export const MARKET = ["SPY", "QQQ", "DIA", "IWM", "^VIX"];
export const CRYPTO = ["BTC-USD", "ETH-USD"];

/** User input / portfolio symbols → Yahoo symbols: BTCUSDT → BTC-USD, VIX → ^VIX, BRK.B → BRK-B, HK.00700 / 00700 → 0700.HK. */
export function toYahoo(raw: string): string | undefined {
  let s = raw.trim().toUpperCase();
  if (!s) return undefined;
  if (s === "VIX") s = "^VIX";
  const hkPrefix = s.match(/^HK\.(\d{1,5})$/);
  if (hkPrefix) s = `${(hkPrefix[1].replace(/^0+/, "") || "0").padStart(4, "0")}.HK`;
  else if (/^\d{5}$/.test(s)) s = `${(s.replace(/^0+/, "") || "0").padStart(4, "0")}.HK`;
  else if (/^\d{1,5}\.HK$/.test(s)) s = `${(s.slice(0, -3).replace(/^0+/, "") || "0").padStart(4, "0")}.HK`;
  else if (s.startsWith("US.")) s = s.slice(3);
  const pair = s.match(/^([A-Z0-9]{2,10})(USDT|USDC|FDUSD|BUSD)$/);
  if (pair) s = `${pair[1]}-USD`;
  s = s.replace(/^([A-Z]+)\.([A-Z])$/, "$1-$2");
  return /^\^?[A-Z0-9][A-Z0-9.\-=]{0,14}$/.test(s) ? s : undefined;
}

/** Short label on the ticker: ^VIX → VIX, BTC-USD → BTC. */
export function label(symbol: string): string {
  return symbol.replace(/^\^/, "").replace(/-USD$/, "");
}

/** Split "META,TSLA NVDA；AMZN、BRK.B" into symbols. */
export function parseSymbols(text: string): { ok: string[]; bad: string[] } {
  const ok: string[] = [];
  const bad: string[] = [];
  for (const part of text.split(/[\s,，;；、]+/).filter(Boolean)) {
    const y = toYahoo(part);
    if (y) ok.push(y);
    else bad.push(part);
  }
  return { ok: [...new Set(ok)], bad };
}

export interface Settings {
  enabled: boolean;
  watchlist: string[];
}

export function loadSettings(file: string): Settings {
  if (!existsSync(file)) return { enabled: true, watchlist: [] };
  const j = JSON.parse(readFileSync(file, "utf8"));
  return {
    enabled: j.enabled !== false,
    watchlist: Array.isArray(j.watchlist) ? j.watchlist.map(String).map(toYahoo).filter(Boolean) : [],
  };
}

export function saveSettings(file: string, s: Settings): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n");
  renameSync(tmp, file); // atomic: never leaves a half-written file
}

/** Holdings' symbols from portfolio.json (missing or broken file → none). */
export function holdingSymbols(file: string): string[] {
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    return (j.positions ?? []).map((p: any) => toYahoo(String(p.symbol ?? ""))).filter(Boolean);
  } catch {
    return [];
  }
}

export function allSymbols(settings: Settings, holdings: string[]): string[] {
  return [...new Set([...MARKET, ...CRYPTO, ...settings.watchlist, ...holdings])];
}

// ============================================================================
// Quotes
// ============================================================================

export interface Quote {
  symbol: string;
  price: number;
  prevClose: number;
  /** Time of the last trade, ms. */
  time: number;
  type: string;
  /** Regular session of the current / next trading day, ms. */
  regular?: { start: number; end: number };
}

export const changePct = (q: Quote) => (100 * (q.price - q.prevClose)) / q.prevClose;

export function parseChart(json: any): Quote {
  const m = json?.chart?.result?.[0]?.meta;
  if (!m || !(m.regularMarketPrice > 0) || !(m.chartPreviousClose > 0)) throw new Error(json?.chart?.error?.description ?? "没有报价");
  const reg = m.currentTradingPeriod?.regular;
  return {
    symbol: m.symbol,
    price: m.regularMarketPrice,
    prevClose: m.chartPreviousClose,
    time: m.regularMarketTime * 1000,
    type: m.instrumentType ?? "",
    regular: reg ? { start: reg.start * 1000, end: reg.end * 1000 } : undefined,
  };
}

const UA = { "User-Agent": "Mozilla/5.0 (Macintosh) pi-ticker" };

export async function fetchQuote(symbol: string, signal?: AbortSignal): Promise<Quote> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=5m`;
  const r = await fetch(url, { headers: UA, signal: signal ?? AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(r.status === 404 ? "代码不存在" : `Yahoo ${r.status}`);
  return parseChart(await r.json());
}

/**
 * Read fresh locally cached Futu OpenD quotes from `.cache/futu_rpc/` when OpenD is online.
 * Returns an empty map if OpenD is offline, cache is absent, or entries are stale.
 */
export function readFutuCachedQuotes(cacheDir: string, now = Date.now(), maxAgeMs = 120_000): Map<string, Quote> {
  const out = new Map<string, Quote>();
  const capsFile = join(cacheDir, "futu_capabilities.json");
  if (!existsSync(capsFile)) return out;
  try {
    const caps = JSON.parse(readFileSync(capsFile, "utf8"));
    if (!caps?.connected) return out;
  } catch {
    return out;
  }
  const rpcDir = join(cacheDir, "futu_rpc");
  if (!existsSync(rpcDir)) return out;
  try {
    for (const name of readdirSync(rpcDir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const entry = JSON.parse(readFileSync(join(rpcDir, name), "utf8"));
        if (typeof entry?.key !== "string" || !entry.key.startsWith("get_market_snapshot:")) continue;
        const storedMs = Number(entry.stored_at) * 1000;
        if (!Number.isFinite(storedMs) || now - storedMs > maxAgeMs) continue;
        if (!Array.isArray(entry.data)) continue;
        for (const row of entry.data) {
          const sym = toYahoo(String(row?.code ?? ""));
          const price = Number(row?.last_price);
          const prevClose = Number(row?.prev_close_price);
          if (!sym || !(price > 0) || !(prevClose > 0)) continue;
          const prev = out.get(sym);
          if (!prev || storedMs >= prev.time) {
            out.set(sym, { symbol: sym, price, prevClose, time: storedMs, type: "FUTU" });
          }
        }
      } catch {
        // ignore unreadable or half-written cache entries
      }
    }
  } catch {
    // ignore missing rpcDir
  }
  return out;
}

/** US stock session from SPY's trading period: 盘前 / 盘中 / 已收盘. */
export function usSession(spy: Quote | undefined, now: number): string {
  if (!spy?.regular) return "";
  if (now >= spy.regular.start && now < spy.regular.end) return "盘中";
  if (now < spy.regular.start && spy.time < spy.regular.start) return "盘前";
  return "已收盘";
}

export function etTime(ms: number): string {
  return new Date(ms).toLocaleTimeString("zh-CN", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hour12: false }) + " ET";
}

// ============================================================================
// Rendering
// ============================================================================

export interface TickerTheme {
  fg(color: any, text: string): string;
}

export function priceStr(x: number): string {
  return x >= 1000 ? x.toLocaleString("en-US", { maximumFractionDigits: 0 }) : x.toFixed(2);
}

/** The ticker's content, before fitting it to the width. */
export function tickerContent(symbols: string[], quotes: Map<string, Quote>, errors: Map<string, string>, theme: TickerTheme, now: number): string {
  const parts = symbols.map((s) => {
    const q = quotes.get(s);
    if (!q) return theme.fg("muted", `${label(s)} ${errors.has(s) ? "无报价" : "—"}`);
    const c = changePct(q);
    const color = c > 0 ? "success" : c < 0 ? "error" : "muted";
    return theme.fg(color, `${label(s)} ${priceStr(q.price)} ${c >= 0 ? "+" : "−"}${Math.abs(c).toFixed(2)}%`);
  });
  const spy = quotes.get("SPY");
  const session = usSession(spy, now);
  if (spy) parts.push(theme.fg("dim", `美股${session ? " " + session : ""} · 最新 ${etTime(spy.time)} · Yahoo（可能延迟）`));
  return parts.join(theme.fg("dim", "  │  "));
}

/** One line, exactly fitting `width`; scrolls by `offset` columns when the content is wider. */
export function renderTicker(content: string, width: number, offset: number, theme: TickerTheme): { line: string; scrolling: boolean } {
  const prefix = theme.fg("accent", " 行情 › ");
  const room = width - visibleWidth(prefix);
  if (room < 1) return { line: truncateToWidth(prefix, Math.max(0, width), ""), scrolling: false };
  if (visibleWidth(content) <= room) return { line: prefix + content, scrolling: false };
  const loop = content + "      ";
  const period = visibleWidth(loop);
  const start = offset % period;
  const strip = sliceByColumn(loop.repeat(Math.ceil((start + room) / period) + 1), start, room, true);
  const pad = " ".repeat(Math.max(0, room - visibleWidth(strip)));
  return { line: prefix + strip + "\x1b[0m" + pad, scrolling: true };
}

// ============================================================================
// Extension
// ============================================================================

const REFRESH_MS = 60_000;
const SCROLL_MS = 350;
const WIDGET = "market-ticker";

function projectDir(fallback: string): string {
  try {
    return resolve(dirname(fileURLToPath(import.meta.url)), "..");
  } catch {
    return fallback;
  }
}

export default function tickerExtension(pi: ExtensionAPI) {
  const quotes = new Map<string, Quote>();
  const errors = new Map<string, string>();
  let settings: Settings = { enabled: true, watchlist: [] };
  let files = { settings: "", portfolio: "", cacheDir: "" };
  let symbols: string[] = [];
  let ui: any;
  let tui: any;
  let offset = 0;
  let scrolling = false;
  let lastFetch = 0;
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
  let scrollTimer: ReturnType<typeof setInterval> | undefined;

  const refresh = async () => {
    symbols = allSymbols(settings, holdingSymbols(files.portfolio));
    const futuCache = files.cacheDir ? readFutuCachedQuotes(files.cacheDir) : new Map<string, Quote>();
    await Promise.all(
      symbols.map(async (s) => {
        const cached = futuCache.get(s);
        if (cached) {
          quotes.set(s, cached);
          errors.delete(s);
          return;
        }
        try {
          quotes.set(s, await fetchQuote(s));
          errors.delete(s);
        } catch (e) {
          errors.set(s, (e as Error).message); // keep the last good quote, if any
        }
      }),
    );
    lastFetch = Date.now();
    tui?.requestRender?.();
  };

  const stop = () => {
    clearInterval(refreshTimer);
    clearInterval(scrollTimer);
    refreshTimer = scrollTimer = undefined;
    ui?.setWidget(WIDGET, undefined);
  };

  const start = () => {
    stop();
    ui.setWidget(
      WIDGET,
      (t: any, theme: any) => {
        tui = t;
        return {
          invalidate() {},
          render(width: number) {
            const r = renderTicker(tickerContent(symbols, quotes, errors, theme, Date.now()), width, offset, theme);
            scrolling = r.scrolling;
            return [r.line];
          },
        };
      },
      { placement: "belowEditor" },
    );
    void refresh();
    refreshTimer = setInterval(() => void refresh(), REFRESH_MS);
    scrollTimer = setInterval(() => {
      if (!scrolling) return;
      offset++;
      tui?.requestRender?.();
    }, SCROLL_MS);
    refreshTimer.unref?.();
    scrollTimer.unref?.();
  };

  pi.on("session_start", async (_e, ctx) => {
    if (!ctx.hasUI) return;
    ui = ctx.ui;
    const root = projectDir(ctx.cwd);
    files = { settings: join(root, "ticker.json"), portfolio: join(root, "portfolio.json"), cacheDir: join(root, ".cache") };
    try {
      settings = loadSettings(files.settings);
    } catch (e) {
      ctx.ui.notify(`ticker.json 读不了（${(e as Error).message}），先用默认设置，不会覆盖原文件`, "warning");
      files.settings = ""; // never overwrite a file we could not read
    }
    symbols = allSymbols(settings, holdingSymbols(files.portfolio));
    if (settings.enabled) start();
  });
  pi.on("session_shutdown", async () => stop());

  pi.registerCommand("ticker", {
    description: "行情条：/ticker on | off | status | add 代码… | remove 代码…",
    getArgumentCompletions: (prefix: string) =>
      ["on", "off", "status", "add ", "remove "].filter((x) => x.startsWith(prefix)).map((x) => ({ value: x, label: x.trim() })),
    handler: async (args, ctx) => {
      const [cmd = "status", ...rest] = (args ?? "").trim().split(/\s+/);
      const save = () => {
        if (!files.settings) throw new Error("ticker.json 读取失败，这次不保存设置");
        saveSettings(files.settings, settings);
      };
      if (cmd === "on" || cmd === "off") {
        settings.enabled = cmd === "on";
        save();
        if (settings.enabled) start();
        else stop();
        ctx.ui.notify(settings.enabled ? "行情条已开启" : "行情条已关闭", "info");
      } else if (cmd === "add" || cmd === "remove") {
        const { ok, bad } = parseSymbols(rest.join(" "));
        if (!ok.length) return ctx.ui.notify(`用法：/ticker ${cmd} 代码…（如 NVDA,TSLA 或 BTCUSDT）${bad.length ? `；无法识别：${bad.join(" ")}` : ""}`, "error");
        let rejected: string[] = [];
        if (cmd === "add") {
          // Check new symbols first: Yahoo's "no such symbol" is final, so they are not saved.
          const checked = await Promise.all(ok.map(async (sym) => fetchQuote(sym).then(() => "", (e: Error) => e.message)));
          rejected = ok.filter((_, i) => checked[i] === "代码不存在");
          settings.watchlist = [...new Set([...settings.watchlist, ...ok.filter((x) => !rejected.includes(x))])];
        } else settings.watchlist = settings.watchlist.filter((x) => !ok.includes(x));
        save();
        await refresh();
        const missing = settings.watchlist.filter((x) => ok.includes(x) && errors.has(x));
        ctx.ui.notify(
          `自选：${settings.watchlist.map(label).join(" ") || "（空）"}` +
            (rejected.length ? `\n没有加入（Yahoo 查无此代码）：${rejected.join(" ")}` : "") +
            (missing.length ? `\n⚠️ 暂时没拿到报价：${missing.map((x) => `${x}（${errors.get(x)}）`).join("、")}` : "") +
            (bad.length ? `\n无法识别：${bad.join(" ")}` : ""),
          rejected.length || missing.length || bad.length ? "warning" : "info",
        );
      } else if (cmd === "status") {
        const holdings = holdingSymbols(files.portfolio);
        const rows = symbols.map((s) => {
          const q = quotes.get(s);
          const src = MARKET.includes(s) ? "大盘" : CRYPTO.includes(s) ? "加密" : settings.watchlist.includes(s) ? "自选" : holdings.includes(s) ? "持仓" : "";
          return q
            ? `${label(s).padEnd(6)} ${priceStr(q.price).padStart(9)} ${changePct(q) >= 0 ? "+" : "−"}${Math.abs(changePct(q)).toFixed(2)}%  ${src}  成交 ${etTime(q.time)}${errors.has(s) ? `（最近一次刷新失败：${errors.get(s)}）` : ""}`
            : `${label(s).padEnd(6)} 无报价  ${src}  ${errors.get(s) ?? "等待刷新"}`;
        });
        ctx.ui.notify(
          `行情条：${settings.enabled ? "开启" : "关闭"} · 每 60 秒刷新 · 上次 ${lastFetch ? new Date(lastFetch).toLocaleTimeString("zh-CN", { hour12: false }) : "—"}\n` +
            `${rows.join("\n")}\n` +
            `数据：Yahoo Finance（与 yfinance 同源），涨跌相对昨收，可能延迟。SPY/QQQ/DIA/IWM 是指数 ETF 报价，VIX 是指数本身。\n` +
            `自选存在 ticker.json，持仓来自 portfolio.json。`,
          "info",
        );
      } else ctx.ui.notify("用法：/ticker on | off | status | add 代码… | remove 代码…", "error");
    },
  });
}
