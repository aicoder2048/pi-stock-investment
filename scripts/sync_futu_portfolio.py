#!/usr/bin/env python3
"""
sync_futu_portfolio.py — Read-only Futu OpenD portfolio sync & privacy normalization.

Pulls ACTIVE accounts matching FUTU_TRD_ENV (default: REAL) and optional FUTU_ACC_IDS,
deduplicates unified-account cash across markets, merges optional external_assets.json,
converts all balances to base currency (default USD) via OpenD FX quotes, and atomically
writes `portfolio.json` in the exact schema expected by `extensions/rm.ts` and `ticker.ts`.

Supports `--normalize <target_nav>` to proportionally scale total equity, cash, and
position quantities so true absolute asset size is hidden from cloud LLMs while
preserving exact portfolio weights and risk exposures.
"""

from __future__ import annotations

import argparse
import json
import logging
import math
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

# Allow running both as `python3 scripts/sync_futu_portfolio.py` and `import scripts.sync_futu_portfolio`
SCRIPT_DIR = Path(__file__).resolve().parent
ROOT_DIR = SCRIPT_DIR.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from scripts.futu_client import (  # noqa: E402
    FutuConfig,
    FutuQuoteSession,
    FutuRpcCache,
    FutuTradeSession,
    _atomic_write_json,
    is_futu_installed,
    probe_capabilities,
)

logger = logging.getLogger("sync_futu_portfolio")

DEFAULT_LIMITS: dict[str, Any] = {
    "max_position_pct": 20,
    "max_sector_pct": 40,
}

# Fallback FX rates (1 unit of currency -> USD) used only when OpenD FX snapshot is unavailable
FALLBACK_FX_TO_USD: dict[str, float] = {
    "USD": 1.0,
    "USDT": 1.0,
    "USDC": 1.0,
    "HKD": 1.0 / 7.80,
    "CNH": 1.0 / 7.25,
    "CNY": 1.0 / 7.25,
    "SGD": 1.0 / 1.34,
    "JPY": 1.0 / 150.0,
    "EUR": 1.08,
    "GBP": 1.27,
    "AUD": 0.65,
    "CAD": 0.72,
}

# Futu FX quote symbols: (futu_code, invert) where invert=True means rate is USD/CCY so CCY->USD = 1/rate
FUTU_FX_PAIRS: dict[str, tuple[str, bool]] = {
    "HKD": ("FX.USDHKD", True),
    "CNH": ("FX.USDCNH", True),
    "CNY": ("FX.USDCNH", True),
    "SGD": ("FX.USDSGD", True),
    "JPY": ("FX.USDJPY", True),
    "CAD": ("FX.USDCAD", True),
    "EUR": ("FX.EURUSD", False),
    "GBP": ("FX.GBPUSD", False),
    "AUD": ("FX.AUDUSD", False),
}

KNOWN_CRYPTO_BASES = {"BTC", "ETH", "SOL", "BNB", "XRP", "DOGE", "ADA", "AVAX", "LINK", "LTC"}


def normalize_portfolio_symbol(raw_symbol: str) -> str:
    """
    Convert Futu / user / external symbol into `portfolio.json` format expected by `rm.ts`:
      - US.NVDA -> NVDA
      - HK.00700 -> 0700.HK (4-digit zero-padded if <= 4 significant digits)
      - SH.600519 -> 600519.SS
      - SZ.000001 -> 000001.SZ
      - BTC / BTC-USD / CRYPTO.BTC -> BTCUSDT
    """
    s = (raw_symbol or "").strip().upper()
    if not s:
        return ""

    if s.startswith("HK."):
        digits = s[3:].lstrip("0") or "0"
        return f"{digits.zfill(4)}.HK"
    if s.endswith(".HK"):
        digits = s[:-3].lstrip("0") or "0"
        return f"{digits.zfill(4)}.HK"

    if s.startswith("SH."):
        return f"{s[3:]}.SS"
    if s.startswith("SZ."):
        return f"{s[3:]}.SZ"

    if s.startswith("US."):
        base = s[3:]
        return base

    if s.startswith("CRYPTO."):
        base = s[7:]
        if base.endswith(("USDT", "USDC")):
            return base
        if base.endswith("-USD"):
            return f"{base[:-4]}USDT"
        return f"{base}USDT"

    if s.endswith("-USD"):
        base = s[:-4]
        if base in KNOWN_CRYPTO_BASES:
            return f"{base}USDT"
    if s in KNOWN_CRYPTO_BASES:
        return f"{s}USDT"

    return s


def infer_currency_from_code(code: str, explicit_currency: str | None = None) -> str:
    if explicit_currency and str(explicit_currency).strip():
        cur = str(explicit_currency).strip().upper()
        if cur not in ("N/A", "NONE", "NAN"):
            return cur
    s = (code or "").strip().upper()
    if s.startswith("HK.") or s.endswith(".HK"):
        return "HKD"
    if s.startswith(("SH.", "SZ.")) or s.endswith((".SS", ".SZ")):
        return "CNH"
    return "USD"


def _safe_float(value: Any, default: float = 0.0) -> float:
    try:
        num = float(value)
        return num if math.isfinite(num) else default
    except (ValueError, TypeError):
        return default


# ============================================================================
# Account filtering & cash deduplication
# ============================================================================


def filter_accounts(
    accounts: list[dict[str, Any]],
    *,
    trd_env: str = "REAL",
    acc_ids: tuple[str, ...] | list[str] = (),
) -> list[dict[str, Any]]:
    """
    Filter Futu accounts to only ACTIVE accounts matching `trd_env` (REAL by default).
    If `acc_ids` whitelist is non-empty, only accounts in that whitelist are kept.
    """
    wanted_env = trd_env.strip().upper()
    whitelist = {str(x).strip() for x in acc_ids if str(x).strip()}
    filtered: list[dict[str, Any]] = []

    for acc in accounts:
        env = str(acc.get("trd_env", "")).strip().upper()
        status = str(acc.get("acc_status", "")).strip().upper()
        acc_id = str(acc.get("acc_id", "")).strip()

        if env != wanted_env:
            continue
        if status != "ACTIVE":
            continue
        if whitelist and acc_id not in whitelist:
            continue
        filtered.append(acc)

    return filtered


def _account_group_key(acc: dict[str, Any]) -> str:
    """
    Identify unified-account groups (综合账户 / 统一购买力) so cash is never double-counted.
    Accounts sharing `uni_card_num` or `card_num` belong to the same cash pool.
    """
    for field in ("uni_card_num", "card_num"):
        val = acc.get(field)
        if val is not None and str(val).strip() not in ("", "0", "N/A", "None", "nan"):
            return f"{field}:{str(val).strip()}"
    return f"acc_id:{str(acc.get('acc_id', '')).strip()}"


def extract_cash_by_currency(
    account_infos: list[tuple[dict[str, Any], list[dict[str, Any]]]],
) -> dict[str, float]:
    """
    Extract and deduplicate cash balances across accounts by `(group_key, currency)`.

    Handles:
      - `cash_info_list` / `currency_list` entries
      - Explicit per-currency columns (`us_cash`, `hk_cash`, `cn_cash`)
      - Generic `cash` + `currency` columns
    """
    seen: dict[tuple[str, str], float] = {}

    for acc, rows in account_infos:
        group_key = _account_group_key(acc)
        for row in rows:
            found_explicit = False

            # Case 1: explicit per-currency fields
            for col, cur in (("us_cash", "USD"), ("hk_cash", "HKD"), ("cn_cash", "CNH")):
                if col in row and row[col] is not None and str(row[col]).strip() not in ("", "N/A", "nan"):
                    val = _safe_float(row[col], 0.0)
                    key = (group_key, cur)
                    if key not in seen:
                        seen[key] = val
                    found_explicit = True

            # Case 2: nested cash_info_list
            cash_list = row.get("cash_info_list")
            if isinstance(cash_list, list) and cash_list:
                for item in cash_list:
                    if not isinstance(item, dict):
                        continue
                    cur = str(item.get("currency", "USD")).strip().upper()
                    val = _safe_float(item.get("cash", item.get("available_funds", 0.0)), 0.0)
                    key = (group_key, cur)
                    if key not in seen:
                        seen[key] = val
                found_explicit = True

            # Case 3: generic `cash` + `currency`
            if not found_explicit and "cash" in row:
                cur = str(row.get("currency", "USD")).strip().upper()
                if cur in ("", "N/A", "NONE", "NAN"):
                    cur = "USD"
                val = _safe_float(row.get("cash"), 0.0)
                key = (group_key, cur)
                if key not in seen:
                    seen[key] = val

    totals: dict[str, float] = {}
    for (_, cur), amount in seen.items():
        totals[cur] = totals.get(cur, 0.0) + amount
    return totals


def extract_non_equity_assets_by_currency(
    account_infos: list[tuple[dict[str, Any], list[dict[str, Any]]]],
    field_name: str,
) -> dict[str, float]:
    """
    Extract and deduplicate non-equity asset balances (e.g. `fund_assets`, `bond_assets`)
    across accounts by `(group_key, currency)`.
    """
    seen: dict[tuple[str, str], float] = {}
    for acc, rows in account_infos:
        group_key = _account_group_key(acc)
        for row in rows:
            raw_val = row.get(field_name)
            if raw_val is None or str(raw_val).strip() in ("", "N/A", "nan"):
                continue
            val = _safe_float(raw_val, 0.0)
            if abs(val) <= 1e-12:
                continue
            cur = str(row.get("currency", "USD")).strip().upper()
            if cur in ("", "N/A", "NONE", "NAN"):
                cur = "USD"
            key = (group_key, cur)
            if key not in seen:
                seen[key] = val

    totals: dict[str, float] = {}
    for (_, cur), amount in seen.items():
        totals[cur] = totals.get(cur, 0.0) + amount
    return totals


# ============================================================================
# FX rate fetching
# ============================================================================


def fetch_fx_rates_to_usd(
    currencies: set[str],
    quote_session: FutuQuoteSession | None = None,
) -> dict[str, float]:
    """
    Fetch FX conversion rates (1 unit of currency -> USD).
    Prefers Futu OpenD free real-time FX snapshots (`FX.USDHKD`, `FX.USDCNH`, etc.).
    """
    rates: dict[str, float] = {"USD": 1.0, "USDT": 1.0, "USDC": 1.0}
    needed = {c.strip().upper() for c in currencies if c and c.strip().upper() not in rates}
    if not needed:
        return rates

    if quote_session is not None:
        futu_codes = [FUTU_FX_PAIRS[c][0] for c in needed if c in FUTU_FX_PAIRS]
        if futu_codes:
            try:
                snaps = quote_session.get_market_snapshot(futu_codes)
                price_by_code: dict[str, float] = {}
                for snap in snaps:
                    code = str(snap.get("code", "")).strip().upper()
                    px = _safe_float(snap.get("last_price", snap.get("prev_close_price", 0.0)), 0.0)
                    if code and px > 0:
                        price_by_code[code] = px
                for cur in needed:
                    if cur in FUTU_FX_PAIRS:
                        fcode, invert = FUTU_FX_PAIRS[cur]
                        px = price_by_code.get(fcode)
                        if px and px > 0:
                            rates[cur] = (1.0 / px) if invert else px
            except Exception as exc:
                logger.debug("Futu FX snapshot fetch failed, using fallback rates: %s", exc)

    for cur in needed:
        if cur not in rates:
            rates[cur] = FALLBACK_FX_TO_USD.get(cur, 1.0)

    return rates


# ============================================================================
# External assets & portfolio assembly
# ============================================================================


@dataclass
class RawPosition:
    symbol: str  # normalized portfolio.json symbol
    quantity: float
    cost: float | None
    price: float  # price in native currency
    currency: str
    stop: float | None = None
    market_val: float | None = None  # native-currency market value (accurate for options with multipliers)


def load_external_assets(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {"base_currency": "USD", "cash": [], "positions": []}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return {"base_currency": "USD", "cash": [], "positions": []}
        return data
    except (OSError, ValueError) as exc:
        logger.warning("Failed to parse external assets %s: %s", path, exc)
        return {"base_currency": "USD", "cash": [], "positions": []}


def load_existing_portfolio(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def build_portfolio_payload(
    *,
    cash_by_currency: dict[str, float],
    raw_positions: list[RawPosition],
    fx_to_usd: dict[str, float],
    fund_assets_by_currency: dict[str, float] | None = None,
    bond_assets_by_currency: dict[str, float] | None = None,
    existing_portfolio: dict[str, Any] | None = None,
    normalize_nav: float | None = None,
) -> dict[str, Any]:
    """
    Merge positions, compute total equity in USD, optionally apply `--normalize`,
    and return a dict strictly aligned with `portfolio.example.json`.
    """
    existing = existing_portfolio or {}
    existing_stops: dict[str, float] = {}
    for pos in existing.get("positions", []):
        if isinstance(pos, dict) and pos.get("symbol") and pos.get("stop") is not None:
            stop_val = _safe_float(pos["stop"], float("nan"))
            if math.isfinite(stop_val):
                existing_stops[str(pos["symbol"]).upper()] = stop_val

    # Merge duplicate symbols across accounts / external assets
    merged: dict[str, dict[str, Any]] = {}
    for p in raw_positions:
        if abs(p.quantity) <= 1e-12:
            continue
        sym = p.symbol.upper()
        fx = fx_to_usd.get(p.currency.upper(), FALLBACK_FX_TO_USD.get(p.currency.upper(), 1.0))
        native_mv = p.market_val if p.market_val is not None else (p.quantity * p.price)
        mv_usd = native_mv * fx

        if sym not in merged:
            merged[sym] = {
                "symbol": sym,
                "quantity": p.quantity,
                "cost_num": (p.cost * abs(p.quantity)) if p.cost is not None else 0.0,
                "cost_den": abs(p.quantity) if p.cost is not None else 0.0,
                "mv_usd": mv_usd,
                "stop": p.stop if p.stop is not None else existing_stops.get(sym),
            }
        else:
            entry = merged[sym]
            entry["quantity"] += p.quantity
            if p.cost is not None:
                entry["cost_num"] += p.cost * abs(p.quantity)
                entry["cost_den"] += abs(p.quantity)
            entry["mv_usd"] += mv_usd
            if entry["stop"] is None and p.stop is not None:
                entry["stop"] = p.stop

    cash_usd = sum(
        amt * fx_to_usd.get(cur.upper(), FALLBACK_FX_TO_USD.get(cur.upper(), 1.0))
        for cur, amt in cash_by_currency.items()
    )
    fund_assets_usd = sum(
        amt * fx_to_usd.get(cur.upper(), FALLBACK_FX_TO_USD.get(cur.upper(), 1.0))
        for cur, amt in (fund_assets_by_currency or {}).items()
    )
    bond_assets_usd = sum(
        amt * fx_to_usd.get(cur.upper(), FALLBACK_FX_TO_USD.get(cur.upper(), 1.0))
        for cur, amt in (bond_assets_by_currency or {}).items()
    )
    positions_mv_usd = sum(item["mv_usd"] for item in merged.values())
    raw_equity = cash_usd + fund_assets_usd + bond_assets_usd + positions_mv_usd

    scale = 1.0
    if normalize_nav is not None and normalize_nav > 0 and raw_equity > 0:
        scale = normalize_nav / raw_equity

    final_equity = round(raw_equity * scale, 2)
    final_cash_usd = round(cash_usd * scale, 2)
    final_fund_assets_usd = round(fund_assets_usd * scale, 2)
    final_bond_assets_usd = round(bond_assets_usd * scale, 2)

    positions_out: list[dict[str, Any]] = []
    for sym in sorted(merged.keys()):
        item = merged[sym]
        qty = item["quantity"] * scale
        if abs(qty) <= 1e-12:
            continue
        pos_obj: dict[str, Any] = {
            "symbol": sym,
            "quantity": round(qty, 6),
        }
        if item["cost_den"] > 0:
            pos_obj["cost"] = round(item["cost_num"] / item["cost_den"], 4)
        if item["stop"] is not None:
            pos_obj["stop"] = round(item["stop"], 4)
        positions_out.append(pos_obj)

    limits = dict(DEFAULT_LIMITS)
    if isinstance(existing.get("limits"), dict):
        limits.update(existing["limits"])

    payload: dict[str, Any] = {
        "account_equity": final_equity,
        "positions": positions_out,
        "limits": limits,
        "base_currency": "USD",
        "cash_usd": final_cash_usd,
        "synced_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": "futu",
    }
    if abs(final_fund_assets_usd) > 1e-6:
        payload["fund_assets_usd"] = final_fund_assets_usd
    if abs(final_bond_assets_usd) > 1e-6:
        payload["bond_assets_usd"] = final_bond_assets_usd
    if normalize_nav is not None and normalize_nav > 0:
        payload["normalized_to"] = round(normalize_nav, 2)

    return payload


# ============================================================================
# End-to-end sync orchestrator
# ============================================================================


def sync_portfolio(
    *,
    config: FutuConfig | None = None,
    output_path: Path | None = None,
    external_assets_path: Path | None = None,
    normalize_nav: float | None = None,
    trade_ctx_factory: Callable[..., Any] | None = None,
    quote_ctx_factory: Callable[..., Any] | None = None,
    tcp_probe: Callable[[str, int, float], bool] | None = None,
) -> dict[str, Any] | None:
    """
    Execute read-only portfolio synchronization from Futu OpenD + external_assets.json.

    Returns the written portfolio dict, or None if Futu OpenD is disabled / offline.
    """
    cfg = config or FutuConfig.from_env()
    out_file = output_path or (ROOT_DIR / "portfolio.json")
    ext_file = external_assets_path or (ROOT_DIR / "external_assets.json")

    if cfg.enabled == "off":
        logger.debug("FUTU_ENABLED=off; skipping portfolio sync.")
        return None

    probe_kwargs: dict[str, Any] = {"config": cfg}
    if tcp_probe is not None:
        probe_kwargs["tcp_probe"] = tcp_probe
    if quote_ctx_factory is not None:
        probe_kwargs["quote_ctx_factory"] = quote_ctx_factory

    caps = probe_capabilities(**probe_kwargs)
    if not caps.connected:
        logger.debug("Futu OpenD offline (%s:%s); skipping portfolio sync.", cfg.host, cfg.port)
        return None

    if trade_ctx_factory is None and not is_futu_installed():
        logger.debug("futu-api not installed; skipping portfolio sync.")
        return None

    rpc_cache = FutuRpcCache(cfg.cache_dir)
    account_infos: list[tuple[dict[str, Any], list[dict[str, Any]]]] = []
    raw_positions: list[RawPosition] = []
    seen_pos_keys: set[tuple[str, str]] = set()
    currencies_needed: set[str] = {"USD"}

    with FutuTradeSession(
        host=cfg.host,
        port=cfg.port,
        ctx_factory=trade_ctx_factory,
        rpc_cache=rpc_cache,
    ) as trade_session:
        all_accounts = trade_session.get_acc_list()
        active_accounts = filter_accounts(
            all_accounts,
            trd_env=cfg.trd_env,
            acc_ids=cfg.acc_ids,
        )

        for acc in active_accounts:
            acc_id = int(acc.get("acc_id", 0))
            trd_env_val = acc.get("trd_env", cfg.trd_env)
            group_key = _account_group_key(acc)

            info_rows = trade_session.accinfo_query(trd_env=trd_env_val, acc_id=acc_id)
            account_infos.append((acc, info_rows))

            pos_rows = trade_session.position_list_query(trd_env=trd_env_val, acc_id=acc_id)
            for row in pos_rows:
                code = str(row.get("code", "")).strip()
                qty = _safe_float(row.get("qty", 0.0), 0.0)
                if not code or abs(qty) <= 1e-12:
                    continue
                pos_key = (group_key, code.upper())
                if pos_key in seen_pos_keys:
                    continue
                seen_pos_keys.add(pos_key)

                # Short positions in Futu may have position_side == "SHORT" with positive qty
                side = str(row.get("position_side", "LONG")).strip().upper()
                if side == "SHORT" and qty > 0:
                    qty = -qty

                cur = infer_currency_from_code(code, row.get("currency"))
                currencies_needed.add(cur)

                cost = row.get("cost_price", row.get("average_cost"))
                cost_val = _safe_float(cost, float("nan"))
                cost_opt = cost_val if math.isfinite(cost_val) and cost_val > 0 else None

                mv_raw = row.get("market_val")
                mv_val = _safe_float(mv_raw, float("nan"))
                mv_opt = mv_val if math.isfinite(mv_val) else None
                # Ensure short positions carry negative market value if Futu returned positive magnitude
                if mv_opt is not None and qty < 0 and mv_opt > 0:
                    mv_opt = -mv_opt

                price = _safe_float(row.get("nominal_price", 0.0), 0.0)
                if price <= 0 and qty != 0:
                    price = abs(mv_opt / qty) if (mv_opt is not None and mv_opt != 0) else (cost_opt or 0.0)

                raw_positions.append(
                    RawPosition(
                        symbol=normalize_portfolio_symbol(code),
                        quantity=qty,
                        cost=cost_opt,
                        price=price,
                        currency=cur,
                        market_val=mv_opt,
                    )
                )

    cash_by_currency = extract_cash_by_currency(account_infos)
    fund_assets_by_currency = extract_non_equity_assets_by_currency(account_infos, "fund_assets")
    bond_assets_by_currency = extract_non_equity_assets_by_currency(account_infos, "bond_assets")
    currencies_needed.update(cash_by_currency.keys())
    currencies_needed.update(fund_assets_by_currency.keys())
    currencies_needed.update(bond_assets_by_currency.keys())

    # Merge optional external_assets.json
    ext = load_external_assets(ext_file)
    for item in ext.get("cash", []):
        if not isinstance(item, dict):
            continue
        cur = str(item.get("currency", "USD")).strip().upper()
        amt = _safe_float(item.get("amount", 0.0), 0.0)
        if amt != 0:
            cash_by_currency[cur] = cash_by_currency.get(cur, 0.0) + amt
            currencies_needed.add(cur)

    for item in ext.get("positions", []):
        if not isinstance(item, dict):
            continue
        sym_raw = str(item.get("symbol", "")).strip()
        qty = _safe_float(item.get("quantity", 0.0), 0.0)
        if not sym_raw or abs(qty) <= 1e-12:
            continue
        cur = infer_currency_from_code(sym_raw, item.get("currency"))
        currencies_needed.add(cur)
        avg_cost = _safe_float(item.get("avg_cost", item.get("cost", 0.0)), 0.0)
        price = _safe_float(item.get("price", avg_cost), avg_cost)
        raw_positions.append(
            RawPosition(
                symbol=normalize_portfolio_symbol(sym_raw),
                quantity=qty,
                cost=avg_cost if avg_cost > 0 else None,
                price=price,
                currency=cur,
            )
        )

    # Fetch live FX rates from OpenD
    fx_rates: dict[str, float]
    try:
        with FutuQuoteSession(
            host=cfg.host,
            port=cfg.port,
            ctx_factory=quote_ctx_factory,
            rpc_cache=rpc_cache,
        ) as quote_session:
            fx_rates = fetch_fx_rates_to_usd(currencies_needed, quote_session=quote_session)
    except Exception as exc:
        logger.debug("Quote session unavailable for FX rates, using fallback: %s", exc)
        fx_rates = fetch_fx_rates_to_usd(currencies_needed, quote_session=None)

    existing = load_existing_portfolio(out_file)
    payload = build_portfolio_payload(
        cash_by_currency=cash_by_currency,
        raw_positions=raw_positions,
        fx_to_usd=fx_rates,
        fund_assets_by_currency=fund_assets_by_currency,
        bond_assets_by_currency=bond_assets_by_currency,
        existing_portfolio=existing,
        normalize_nav=normalize_nav,
    )
    _atomic_write_json(out_file, payload)
    return payload


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Sync Futu OpenD portfolio to portfolio.json (read-only)")
    parser.add_argument(
        "--normalize",
        type=float,
        default=None,
        metavar="TARGET_NAV",
        help="Proportionally scale equity, cash, and position quantities to TARGET_NAV (e.g. 100000)",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=ROOT_DIR / "portfolio.json",
        help="Output portfolio JSON path (default: portfolio.json)",
    )
    parser.add_argument(
        "--external-assets",
        type=Path,
        default=ROOT_DIR / "external_assets.json",
        help="Optional external assets JSON path (default: external_assets.json)",
    )
    parser.add_argument("--quiet", action="store_true", help="Suppress non-error output")
    parser.add_argument("--json", action="store_true", help="Print synced portfolio JSON to stdout")
    parser.add_argument("--debug", action="store_true", help="Enable debug logging")
    args = parser.parse_args(argv)

    logging.basicConfig(
        level=logging.DEBUG if args.debug else logging.WARNING,
        format="%(levelname)s %(name)s: %(message)s",
    )

    if args.normalize is not None and args.normalize <= 0:
        print("Error: --normalize must be a positive number", file=sys.stderr)
        return 2

    try:
        result = sync_portfolio(
            output_path=args.output,
            external_assets_path=args.external_assets,
            normalize_nav=args.normalize,
        )
    except Exception as exc:
        if args.quiet:
            logger.debug("Futu portfolio sync failed: %s", exc)
            return 0
        print(f"Futu portfolio sync failed: {exc}", file=sys.stderr)
        return 1

    if result is None:
        if not args.quiet:
            print("Futu OpenD 未连接或已禁用，跳过持仓同步。")
        return 0

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    elif not args.quiet:
        nav_note = f"（已脱敏缩放至 ${result['normalized_to']:,.2f}）" if "normalized_to" in result else ""
        fund_note = f" | 基金 ${result['fund_assets_usd']:,.2f}" if result.get("fund_assets_usd") else ""
        print(
            f"✅ 持仓同步完成 -> {args.output.name}: "
            f"总净值 ${result['account_equity']:,.2f} {nav_note} | "
            f"现金 ${result.get('cash_usd', 0.0):,.2f}{fund_note} | "
            f"持仓 {len(result['positions'])} 只"
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
