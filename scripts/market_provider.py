#!/usr/bin/env python3
"""
market_provider.py — Cross-market symbol normalization, dual-source routing,
HK capital flow factors, and QFQ incremental K-line updates with split/dividend verification.

Strictly read-only. Falls back seamlessly to external sources (Yahoo Finance / Binance)
whenever Futu OpenD is offline, lacks market quote rights, or hits the K-line quota floor.
"""

from __future__ import annotations

import csv
import json
import logging
import math
import os
import re
import sys
import tempfile
import urllib.parse
import urllib.request
from dataclasses import asdict, dataclass
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Iterable

SCRIPT_DIR = Path(__file__).resolve().parent
ROOT_DIR = SCRIPT_DIR.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from scripts.futu_client import (  # noqa: E402
    FutuCapabilities,
    FutuConfig,
    FutuQuoteSession,
    FutuRpcCache,
    QuotaGuard,
    _atomic_write_json,
    _df_to_records,
    probe_capabilities,
)

logger = logging.getLogger("market_provider")

CSV_HEADER = ["date", "open", "high", "low", "close", "adj_close", "volume"]
OVERLAP_DEVIATION_THRESHOLD = 0.005  # 0.5% per spec 3.2
USER_AGENT = "Mozilla/5.0 (Macintosh) pi-market-provider"

KNOWN_CRYPTO_BASES = {
    "BTC",
    "ETH",
    "SOL",
    "BNB",
    "XRP",
    "DOGE",
    "ADA",
    "AVAX",
    "LINK",
    "LTC",
    "DOT",
    "MATIC",
    "UNI",
    "ARB",
    "OP",
}

KNOWN_FX_CURRENCIES = {"USD", "HKD", "CNH", "CNY", "EUR", "GBP", "JPY", "AUD", "CAD", "CHF", "SGD", "NZD"}

_RE_CRYPTO_PAIR = re.compile(r"^([A-Z0-9]{2,10})(USDT|USDC|FDUSD|BUSD)$")
_RE_CRYPTO_DASH = re.compile(r"^([A-Z0-9]{2,10})-USD$")
_RE_FX_PAIR = re.compile(r"^([A-Z]{3})([A-Z]{3})$")


# ============================================================================
# Data contracts
# ============================================================================


@dataclass
class ResolvedInstrument:
    raw: str  # 用户原始输入，如 "00700" / "0700.HK" / "NVDA" / "BTC"
    futu_code: str | None  # 如 "HK.00700" / "US.NVDA" / "FX.USDHKD" / None
    yahoo_code: str  # 如 "0700.HK" / "NVDA" / "BTC-USD"
    asset_class: str  # "HK_EQUITY" | "US_EQUITY" | "CN_EQUITY" | "CRYPTO" | "FX"
    preferred_source: str  # "futu" | "external"


@dataclass
class MarketSnapshot:
    symbol: str
    futu_code: str | None
    yahoo_code: str
    asset_class: str
    source: str  # "futu" | "external"
    last_price: float
    prev_close: float | None = None
    pe_ttm: float | None = None
    pb: float | None = None
    dividend_yield: float | None = None
    market_cap: float | None = None
    turnover_rate: float | None = None
    lot_size: int = 1
    currency: str = "USD"
    timestamp: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class DailyBar:
    date: str  # YYYY-MM-DD
    open: float
    high: float
    low: float
    close: float
    adj_close: float
    volume: float


@dataclass
class DailyUpdateResult:
    symbol: str
    data_key: str
    csv_path: Path
    source: str  # "futu" | "external"
    mode: str  # "full" | "incremental" | "full_refetch_adjusted" | "unchanged"
    rows_total: int
    rows_fetched: int
    degraded_reason: str | None = None
    overlap_deviation: float | None = None


# ============================================================================
# Pure helpers: symbol normalization, lot rounding, CSV IO & overlap check
# ============================================================================


def _safe_float(val: Any) -> float | None:
    if val is None:
        return None
    try:
        num = float(val)
        return num if math.isfinite(num) else None
    except (ValueError, TypeError):
        return None


def _safe_int(val: Any, default: int = 1) -> int:
    num = _safe_float(val)
    if num is None or num <= 0:
        return default
    return int(round(num))


def _hk_codes(digits: str) -> tuple[str, str]:
    """Return (futu_code, yahoo_code) for HK stock digits."""
    stripped = digits.lstrip("0") or "0"
    futu_digits = stripped.zfill(5)
    yahoo_digits = stripped.zfill(4)
    return f"HK.{futu_digits}", f"{yahoo_digits}.HK"


def normalize_symbol(
    raw: str,
    capabilities: FutuCapabilities | None = None,
) -> ResolvedInstrument:
    """
    Normalize cross-market user inputs into a `ResolvedInstrument`.

    Rules (Spec 3.2):
      - 5-digit pure digits or `.HK` / `HK.` -> HK_EQUITY (`HK.XXXXX` / `XXXX.HK`)
      - 6-digit A-share or `.SS` / `.SZ` / `SH.` / `SZ.` -> CN_EQUITY (`SH.`/`SZ.`)
      - Common crypto (`BTC`, `ETH`, `SOL`, `BTC-USD`, `BTCUSDT`, `CRYPTO.BTC`) -> CRYPTO
      - FX pairs (`FX.USDHKD`, `USDHKD=X`, `USDHKD`) -> FX
      - Other alphabetic tickers (`NVDA`, `US.NVDA`, `BRK.B`) -> US_EQUITY
    """
    text = (raw or "").strip()
    if not text:
        raise ValueError("Symbol cannot be empty")
    s = text.upper()

    futu_code: str | None = None
    yahoo_code: str = s
    asset_class: str = "US_EQUITY"

    # 1. Explicit FX formats
    if s.startswith("FX."):
        pair = s[3:]
        futu_code = f"FX.{pair}"
        yahoo_code = f"{pair}=X"
        asset_class = "FX"
    elif s.endswith("=X") and len(s) == 8 and _RE_FX_PAIR.match(s[:-2]):
        pair = s[:-2]
        futu_code = f"FX.{pair}"
        yahoo_code = s
        asset_class = "FX"
    elif _RE_FX_PAIR.match(s) and s[:3] in KNOWN_FX_CURRENCIES and s[3:] in KNOWN_FX_CURRENCIES:
        futu_code = f"FX.{s}"
        yahoo_code = f"{s}=X"
        asset_class = "FX"

    # 2. HK equities
    elif s.startswith("HK.") and s[3:].isdigit():
        futu_code, yahoo_code = _hk_codes(s[3:])
        asset_class = "HK_EQUITY"
    elif s.endswith(".HK") and s[:-3].isdigit():
        futu_code, yahoo_code = _hk_codes(s[:-3])
        asset_class = "HK_EQUITY"
    elif s.isdigit() and len(s) == 5:
        futu_code, yahoo_code = _hk_codes(s)
        asset_class = "HK_EQUITY"

    # 3. CN A-share equities
    elif s.startswith("SH.") and s[3:].isdigit() and len(s[3:]) == 6:
        code = s[3:]
        futu_code = f"SH.{code}"
        yahoo_code = f"{code}.SS"
        asset_class = "CN_EQUITY"
    elif s.startswith("SZ.") and s[3:].isdigit() and len(s[3:]) == 6:
        code = s[3:]
        futu_code = f"SZ.{code}"
        yahoo_code = f"{code}.SZ"
        asset_class = "CN_EQUITY"
    elif s.endswith(".SS") and s[:-3].isdigit() and len(s[:-3]) == 6:
        code = s[:-3]
        futu_code = f"SH.{code}"
        yahoo_code = f"{code}.SS"
        asset_class = "CN_EQUITY"
    elif s.endswith(".SZ") and s[:-3].isdigit() and len(s[:-3]) == 6:
        code = s[:-3]
        futu_code = f"SZ.{code}"
        yahoo_code = f"{code}.SZ"
        asset_class = "CN_EQUITY"
    elif s.isdigit() and len(s) == 6:
        if s.startswith(("6", "9")):
            futu_code = f"SH.{s}"
            yahoo_code = f"{s}.SS"
        else:
            futu_code = f"SZ.{s}"
            yahoo_code = f"{s}.SZ"
        asset_class = "CN_EQUITY"

    # 4. Crypto
    elif s.startswith("CRYPTO."):
        base = s[7:].replace("-USD", "")
        if base.endswith(("USDT", "USDC")):
            base = base[:-4]
        futu_code = f"CRYPTO.{base}"
        yahoo_code = f"{base}-USD"
        asset_class = "CRYPTO"
    elif _RE_CRYPTO_PAIR.match(s):
        base = _RE_CRYPTO_PAIR.match(s).group(1)  # type: ignore[union-attr]
        futu_code = f"CRYPTO.{base}"
        yahoo_code = f"{base}-USD"
        asset_class = "CRYPTO"
    elif _RE_CRYPTO_DASH.match(s):
        base = _RE_CRYPTO_DASH.match(s).group(1)  # type: ignore[union-attr]
        futu_code = f"CRYPTO.{base}"
        yahoo_code = f"{base}-USD"
        asset_class = "CRYPTO"
    elif s in KNOWN_CRYPTO_BASES:
        futu_code = f"CRYPTO.{s}"
        yahoo_code = f"{s}-USD"
        asset_class = "CRYPTO"

    # 5. US equities (default)
    else:
        if s.startswith("US."):
            ticker = s[3:]
        else:
            ticker = s
        if ticker == "VIX":
            futu_code = None
            yahoo_code = "^VIX"
            asset_class = "US_EQUITY"
        elif ticker.startswith("^"):
            futu_code = None
            yahoo_code = ticker
            asset_class = "US_EQUITY"
        else:
            # Yahoo uses BRK-B while Futu uses US.BRK.B
            yahoo_ticker = re.sub(r"^([A-Z]+)\.([A-Z])$", r"\1-\2", ticker)
            futu_ticker = re.sub(r"^([A-Z]+)-([A-Z])$", r"\1.\2", ticker)
            futu_code = f"US.{futu_ticker}"
            yahoo_code = yahoo_ticker
            asset_class = "US_EQUITY"

    preferred_source = "external"
    if capabilities is not None and futu_code is not None and capabilities.has_quote_right(asset_class):
        preferred_source = "futu"

    return ResolvedInstrument(
        raw=text,
        futu_code=futu_code,
        yahoo_code=yahoo_code,
        asset_class=asset_class,
        preferred_source=preferred_source,
    )


def data_file_key(inst: ResolvedInstrument) -> str:
    """Map ResolvedInstrument to the exact CSV filename stem used by `extensions/market-data.ts`."""
    if inst.asset_class == "CRYPTO":
        base = inst.yahoo_code.replace("-USD", "")
        return f"{base}USDT"
    return inst.yahoo_code.lstrip("^")


def round_lot_size(raw_qty: float, lot_size: int) -> int:
    """
    Round a suggested share quantity DOWN to a whole multiple of `lot_size`.
    For HK stocks (e.g. lot_size=100), if `raw_qty < lot_size`, returns 0 (cannot open position).
    """
    if raw_qty <= 0 or not math.isfinite(raw_qty):
        return 0
    lot = max(1, int(lot_size))
    whole = int(math.floor(raw_qty + 1e-9))
    return (whole // lot) * lot


def read_daily_csv(path: Path) -> list[DailyBar]:
    if not path.is_file():
        return []
    bars: list[DailyBar] = []
    with path.open("r", encoding="utf-8", newline="") as fh:
        reader = csv.DictReader(fh)
        for row in reader:
            dt = (row.get("date") or "").strip()
            if not dt:
                continue
            o = _safe_float(row.get("open"))
            h = _safe_float(row.get("high"))
            l = _safe_float(row.get("low"))
            c = _safe_float(row.get("close"))
            adj = _safe_float(row.get("adj_close"))
            v = _safe_float(row.get("volume"))
            if o is None or h is None or l is None or c is None:
                continue
            bars.append(
                DailyBar(
                    date=dt,
                    open=o,
                    high=h,
                    low=l,
                    close=c,
                    adj_close=c if adj is None else adj,
                    volume=0.0 if v is None else v,
                )
            )
    bars.sort(key=lambda b: b.date)
    return bars


def write_daily_csv_atomic(path: Path, bars: list[DailyBar]) -> None:
    """Atomically write daily CSV in `extensions/market-data.ts` schema."""
    path.parent.mkdir(parents=True, exist_ok=True)
    sorted_bars = sorted(bars, key=lambda b: b.date)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as fh:
            writer = csv.writer(fh, lineterminator="\n")
            writer.writerow(CSV_HEADER)
            for b in sorted_bars:
                writer.writerow([b.date, b.open, b.high, b.low, b.close, b.adj_close, b.volume])
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def compute_overlap_deviation(stored: list[DailyBar], fresh: list[DailyBar]) -> float | None:
    """
    Compute the maximum relative close-price deviation across overlapping dates:
      abs(new_close - old_close) / old_close
    Returns None if there is no overlap.
    """
    by_date = {b.date: b.close for b in stored if b.close > 0}
    max_dev: float | None = None
    for f in fresh:
        old_close = by_date.get(f.date)
        if old_close is None or old_close <= 0:
            continue
        dev = abs(f.close - old_close) / old_close
        if max_dev is None or dev > max_dev:
            max_dev = dev
    return max_dev


def merge_daily_bars(stored: list[DailyBar], fresh: list[DailyBar]) -> list[DailyBar]:
    merged: dict[str, DailyBar] = {b.date: b for b in stored}
    for b in fresh:
        merged[b.date] = b
    return [merged[d] for d in sorted(merged.keys())]


# ============================================================================
# Default external fetchers (Yahoo Finance / Binance via stdlib urllib)
# ============================================================================


def _http_get_json(url: str, timeout: float = 10.0) -> Any:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def default_external_snapshot(inst: ResolvedInstrument) -> MarketSnapshot:
    """Fetch snapshot from external source (Binance for crypto, Yahoo Finance otherwise)."""
    if inst.asset_class == "CRYPTO":
        pair = f"{inst.yahoo_code.replace('-USD', '')}USDT"
        url = f"https://data-api.binance.vision/api/v3/ticker/24hr?symbol={urllib.parse.quote(pair)}"
        data = _http_get_json(url)
        return MarketSnapshot(
            symbol=inst.raw,
            futu_code=inst.futu_code,
            yahoo_code=inst.yahoo_code,
            asset_class=inst.asset_class,
            source="external",
            last_price=float(data["lastPrice"]),
            prev_close=_safe_float(data.get("prevClosePrice")),
            lot_size=1,
            currency="USD",
            timestamp=datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        )

    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(inst.yahoo_code)}?range=1d&interval=5m"
    payload = _http_get_json(url)
    result = (payload.get("chart", {}).get("result") or [None])[0]
    if not result:
        raise RuntimeError(f"External source returned no snapshot for {inst.yahoo_code}")
    meta = result.get("meta") or {}
    price = _safe_float(meta.get("regularMarketPrice"))
    if price is None:
        raise RuntimeError(f"External source missing regularMarketPrice for {inst.yahoo_code}")
    return MarketSnapshot(
        symbol=inst.raw,
        futu_code=inst.futu_code,
        yahoo_code=inst.yahoo_code,
        asset_class=inst.asset_class,
        source="external",
        last_price=price,
        prev_close=_safe_float(meta.get("chartPreviousClose", meta.get("previousClose"))),
        lot_size=1,
        currency=str(meta.get("currency") or "USD"),
        timestamp=datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    )


def default_external_kline(
    inst: ResolvedInstrument,
    start_date: str,
    end_date: str,
) -> list[DailyBar]:
    """Fetch daily bars from external source (Binance for crypto, Yahoo Finance otherwise)."""
    start_dt = datetime.fromisoformat(start_date).replace(tzinfo=timezone.utc)
    end_dt = (datetime.fromisoformat(end_date) + timedelta(days=1)).replace(tzinfo=timezone.utc)

    if inst.asset_class == "CRYPTO":
        pair = f"{inst.yahoo_code.replace('-USD', '')}USDT"
        start_ms = int(start_dt.timestamp() * 1000)
        end_ms = int(end_dt.timestamp() * 1000)
        bars: list[DailyBar] = []
        cursor = start_ms
        for _ in range(10):
            url = (
                f"https://data-api.binance.vision/api/v3/klines"
                f"?symbol={urllib.parse.quote(pair)}&interval=1d&startTime={cursor}&endTime={end_ms}&limit=1000"
            )
            batch = _http_get_json(url)
            if not batch:
                break
            now_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
            for k in batch:
                if int(k[6]) >= now_ms:
                    continue
                c = float(k[4])
                d = datetime.fromtimestamp(int(k[0]) / 1000, tz=timezone.utc).strftime("%Y-%m-%d")
                bars.append(DailyBar(date=d, open=float(k[1]), high=float(k[2]), low=float(k[3]), close=c, adj_close=c, volume=float(k[5])))
            if len(batch) < 1000:
                break
            cursor = int(batch[-1][0]) + 86_400_000
        return bars

    p1 = int(start_dt.timestamp())
    p2 = int(end_dt.timestamp())
    url = (
        f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(inst.yahoo_code)}"
        f"?interval=1d&period1={p1}&period2={p2}&includePrePost=false&events=div,split"
    )
    payload = _http_get_json(url)
    result = (payload.get("chart", {}).get("result") or [None])[0]
    if not result:
        return []
    timestamps = result.get("timestamp") or []
    quote = (result.get("indicators", {}).get("quote") or [{}])[0]
    adj_list = (result.get("indicators", {}).get("adjclose") or [{}])[0].get("adjclose") or []
    bars = []
    for i, ts in enumerate(timestamps):
        o = _safe_float((quote.get("open") or [None] * len(timestamps))[i])
        h = _safe_float((quote.get("high") or [None] * len(timestamps))[i])
        l = _safe_float((quote.get("low") or [None] * len(timestamps))[i])
        c = _safe_float((quote.get("close") or [None] * len(timestamps))[i])
        if o is None or h is None or l is None or c is None:
            continue
        adj = _safe_float(adj_list[i]) if i < len(adj_list) else None
        vol = _safe_float((quote.get("volume") or [0.0] * len(timestamps))[i]) or 0.0
        d = datetime.fromtimestamp(int(ts), tz=timezone.utc).strftime("%Y-%m-%d")
        bars.append(DailyBar(date=d, open=o, high=h, low=l, close=c, adj_close=c if adj is None else adj, volume=vol))
    return bars


# ============================================================================
# MarketProvider
# ============================================================================


class MarketProvider:
    """Dual-source market data router with permission awareness, quota guard & QFQ checks."""

    def __init__(
        self,
        *,
        config: FutuConfig | None = None,
        capabilities: FutuCapabilities | None = None,
        quota_guard: QuotaGuard | None = None,
        data_dir: Path | None = None,
        quote_ctx_factory: Callable[..., Any] | None = None,
        tcp_probe: Callable[[str, int, float], bool] | None = None,
        external_snapshot_fetcher: Callable[[ResolvedInstrument], MarketSnapshot] | None = None,
        external_kline_fetcher: Callable[[ResolvedInstrument, str, str], list[DailyBar]] | None = None,
    ) -> None:
        self.config = config or FutuConfig.from_env()
        self._capabilities = capabilities
        self.quota_guard = quota_guard or QuotaGuard(config=self.config)
        self.data_dir = data_dir or (ROOT_DIR / "data")
        self._quote_ctx_factory = quote_ctx_factory
        self._tcp_probe = tcp_probe
        self._external_snapshot = external_snapshot_fetcher or default_external_snapshot
        self._external_kline = external_kline_fetcher or default_external_kline
        self.rpc_cache = FutuRpcCache(self.config.cache_dir)

    def get_capabilities(self, force: bool = False) -> FutuCapabilities:
        if self._capabilities is not None and not force:
            return self._capabilities
        kwargs: dict[str, Any] = {"force": force, "config": self.config}
        if self._tcp_probe is not None:
            kwargs["tcp_probe"] = self._tcp_probe
        if self._quote_ctx_factory is not None:
            kwargs["quote_ctx_factory"] = self._quote_ctx_factory
        self._capabilities = probe_capabilities(**kwargs)
        return self._capabilities

    def resolve(self, raw_symbol: str) -> ResolvedInstrument:
        caps = self.get_capabilities()
        return normalize_symbol(raw_symbol, capabilities=caps)

    def _open_quote_session(self) -> FutuQuoteSession:
        return FutuQuoteSession(
            host=self.config.host,
            port=self.config.port,
            ctx_factory=self._quote_ctx_factory,
            rpc_cache=self.rpc_cache,
        )

    # ------------------------------------------------------------------
    # Snapshots & real-time valuation (with lot_size)
    # ------------------------------------------------------------------

    def get_snapshot(self, raw_symbol: str) -> MarketSnapshot:
        inst = self.resolve(raw_symbol)
        if inst.preferred_source == "futu" and inst.futu_code:
            try:
                with self._open_quote_session() as session:
                    rows = session.get_market_snapshot([inst.futu_code])
                if rows:
                    r = rows[0]
                    price = _safe_float(r.get("last_price"))
                    if price is not None:
                        currency = "HKD" if inst.asset_class == "HK_EQUITY" else ("CNH" if inst.asset_class == "CN_EQUITY" else "USD")
                        return MarketSnapshot(
                            symbol=inst.raw,
                            futu_code=inst.futu_code,
                            yahoo_code=inst.yahoo_code,
                            asset_class=inst.asset_class,
                            source="futu",
                            last_price=price,
                            prev_close=_safe_float(r.get("prev_close_price")),
                            pe_ttm=_safe_float(r.get("pe_ttm_ratio")),
                            pb=_safe_float(r.get("pb_ratio")),
                            dividend_yield=_safe_float(r.get("dividend_ratio_ttm")),
                            market_cap=_safe_float(r.get("total_market_val")),
                            turnover_rate=_safe_float(r.get("turnover_rate")),
                            lot_size=_safe_int(r.get("lot_size"), default=1),
                            currency=currency,
                            timestamp=str(r.get("update_time") or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")),
                        )
            except Exception as exc:
                logger.debug("Futu snapshot failed for %s, falling back to external: %s", inst.raw, exc)

        return self._external_snapshot(inst)

    # ------------------------------------------------------------------
    # HK-specific capital flow & distribution factors
    # ------------------------------------------------------------------

    def get_hk_capital_flow(self, raw_symbol: str, *, ttl_seconds: float = 60.0) -> list[dict[str, Any]] | None:
        inst = self.resolve(raw_symbol)
        if inst.asset_class != "HK_EQUITY" or inst.preferred_source != "futu" or not inst.futu_code:
            return None
        try:
            with self._open_quote_session() as session:
                def _fetch() -> list[dict[str, Any]]:
                    ret, data = session.raw.get_capital_flow(inst.futu_code)
                    if ret != 0:
                        raise RuntimeError(f"get_capital_flow failed: {data}")
                    return _df_to_records(data)

                return self.rpc_cache.get_or_fetch(
                    "get_capital_flow",
                    {"code": inst.futu_code},
                    ttl_seconds=ttl_seconds,
                    fetcher=_fetch,
                )
        except Exception as exc:
            logger.debug("get_hk_capital_flow unavailable for %s: %s", inst.raw, exc)
            return None

    def get_hk_capital_distribution(self, raw_symbol: str, *, ttl_seconds: float = 60.0) -> dict[str, Any] | None:
        inst = self.resolve(raw_symbol)
        if inst.asset_class != "HK_EQUITY" or inst.preferred_source != "futu" or not inst.futu_code:
            return None
        try:
            with self._open_quote_session() as session:
                def _fetch() -> dict[str, Any]:
                    ret, data = session.raw.get_capital_distribution(inst.futu_code)
                    if ret != 0:
                        raise RuntimeError(f"get_capital_distribution failed: {data}")
                    recs = _df_to_records(data)
                    return recs[0] if recs else {}

                return self.rpc_cache.get_or_fetch(
                    "get_capital_distribution",
                    {"code": inst.futu_code},
                    ttl_seconds=ttl_seconds,
                    fetcher=_fetch,
                )
        except Exception as exc:
            logger.debug("get_hk_capital_distribution unavailable for %s: %s", inst.raw, exc)
            return None

    # ------------------------------------------------------------------
    # Historical daily K-line (QFQ) + incremental overlap verification
    # ------------------------------------------------------------------

    def _fetch_futu_daily_kline(self, futu_code: str, start_date: str, end_date: str) -> list[DailyBar]:
        futu_mod = sys.modules.get("futu")
        ktype_day = getattr(getattr(futu_mod, "KLType", None), "K_DAY", "K_DAY") if futu_mod else "K_DAY"
        autype_qfq = getattr(getattr(futu_mod, "AuType", None), "QFQ", "QFQ") if futu_mod else "QFQ"

        bars: list[DailyBar] = []
        with self._open_quote_session() as session:
            page_req_key: Any = None
            for _ in range(20):
                ret, data, page_req_key = session.raw.request_history_kline(
                    futu_code,
                    start=start_date,
                    end=end_date,
                    ktype=ktype_day,
                    autype=autype_qfq,
                    max_count=1000,
                    page_req_key=page_req_key,
                )
                if ret != 0:
                    raise RuntimeError(f"request_history_kline failed: {data}")
                for row in _df_to_records(data):
                    time_key = str(row.get("time_key", "")).strip()
                    dt = time_key[:10]
                    o = _safe_float(row.get("open"))
                    h = _safe_float(row.get("high"))
                    l = _safe_float(row.get("low"))
                    c = _safe_float(row.get("close"))
                    v = _safe_float(row.get("volume")) or 0.0
                    if not dt or o is None or h is None or l is None or c is None:
                        continue
                    # QFQ close is already forward-adjusted
                    bars.append(DailyBar(date=dt, open=o, high=h, low=l, close=c, adj_close=c, volume=v))
                if page_req_key is None:
                    break
        bars.sort(key=lambda b: b.date)
        return bars

    def update_daily_csv(
        self,
        raw_symbol: str,
        *,
        held_symbols: Iterable[str] = (),
        full: bool = False,
        lookback_days: int = 3650,
        today: date | None = None,
    ) -> DailyUpdateResult:
        """
        Update `data/<key>.csv` with QFQ daily bars.

        - Applies `QuotaGuard`: if OpenD quota < threshold and symbol is not held, degrades to external.
        - Incremental fetch starts at the previous trading day before the last stored bar (>=1 overlap).
        - If overlap close deviation > 0.5% (split/dividend or source change), automatically triggers
          a full re-fetch and overwrites the local CSV.
        """
        caps = self.get_capabilities()
        inst = normalize_symbol(raw_symbol, capabilities=caps)
        key = data_file_key(inst)
        csv_path = self.data_dir / f"{key}.csv"
        today_dt = today or datetime.now(timezone.utc).date()
        end_str = today_dt.isoformat()
        full_start_str = (today_dt - timedelta(days=lookback_days)).isoformat()

        # Route decision: permission + quota guard
        use_futu = False
        degraded_reason: str | None = None
        if inst.preferred_source == "futu" and inst.futu_code:
            allowed, reason = self.quota_guard.evaluate(raw_symbol, caps, held_symbols)
            if allowed:
                use_futu = True
            else:
                degraded_reason = reason
        else:
            degraded_reason = "opend_offline" if not caps.connected else "no_quote_right"

        def _fetch_range(start_str: str, end_s: str) -> tuple[list[DailyBar], str]:
            if use_futu and inst.futu_code:
                try:
                    return self._fetch_futu_daily_kline(inst.futu_code, start_str, end_s), "futu"
                except Exception as exc:
                    logger.debug("Futu kline failed for %s, falling back to external: %s", inst.raw, exc)
            return self._external_kline(inst, start_str, end_s), "external"

        stored = read_daily_csv(csv_path)
        overlap_dev: float | None = None

        if full or not stored:
            fresh, used_source = _fetch_range(full_start_str, end_str)
            write_daily_csv_atomic(csv_path, fresh)
            self._write_meta(key, inst, used_source)
            return DailyUpdateResult(
                symbol=inst.raw,
                data_key=key,
                csv_path=csv_path,
                source=used_source,
                mode="full",
                rows_total=len(fresh),
                rows_fetched=len(fresh),
                degraded_reason=degraded_reason if used_source == "external" else None,
            )

        # Incremental update: start from previous trading day before last stored bar (1+ bar overlap)
        overlap_start = stored[-2].date if len(stored) >= 2 else stored[-1].date
        fresh, used_source = _fetch_range(overlap_start, end_str)
        overlap_dev = compute_overlap_deviation(stored, fresh)

        if overlap_dev is not None and overlap_dev > OVERLAP_DEVIATION_THRESHOLD:
            logger.info(
                "Overlap deviation %.4f%% > 0.5%% for %s; triggering full re-fetch.",
                overlap_dev * 100.0,
                inst.raw,
            )
            full_bars, used_source = _fetch_range(full_start_str, end_str)
            write_daily_csv_atomic(csv_path, full_bars)
            self._write_meta(key, inst, used_source)
            return DailyUpdateResult(
                symbol=inst.raw,
                data_key=key,
                csv_path=csv_path,
                source=used_source,
                mode="full_refetch_adjusted",
                rows_total=len(full_bars),
                rows_fetched=len(full_bars),
                degraded_reason=degraded_reason if used_source == "external" else None,
                overlap_deviation=overlap_dev,
            )

        merged = merge_daily_bars(stored, fresh)
        mode = "incremental" if len(merged) > len(stored) or fresh else "unchanged"
        write_daily_csv_atomic(csv_path, merged)
        self._write_meta(key, inst, used_source)
        return DailyUpdateResult(
            symbol=inst.raw,
            data_key=key,
            csv_path=csv_path,
            source=used_source,
            mode=mode,
            rows_total=len(merged),
            rows_fetched=len(fresh),
            degraded_reason=degraded_reason if used_source == "external" else None,
            overlap_deviation=overlap_dev,
        )

    def _write_meta(self, key: str, inst: ResolvedInstrument, source: str) -> None:
        meta_path = self.data_dir / ".meta" / f"{key}.json"
        meta: dict[str, Any] = {
            "source": "binance" if (source == "external" and inst.asset_class == "CRYPTO") else ("futu" if source == "futu" else "yahoo"),
            "symbol": f"{inst.yahoo_code.replace('-USD', '')}USDT" if inst.asset_class == "CRYPTO" else inst.yahoo_code,
            "years": 10,
            "currency": "HKD" if inst.asset_class == "HK_EQUITY" else ("CNH" if inst.asset_class == "CN_EQUITY" else "USD"),
        }
        try:
            _atomic_write_json(meta_path, meta)
        except OSError as exc:
            logger.debug("Failed to write meta %s: %s", meta_path, exc)
