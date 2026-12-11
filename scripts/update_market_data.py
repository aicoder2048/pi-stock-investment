#!/usr/bin/env python3
"""
update_market_data.py — Market data updater powered by `market_provider.py`.

When Futu OpenD is online and permitted (within quota), performs QFQ incremental
updates with 0.5% overlap split/dividend verification. Otherwise seamlessly falls
back to external sources (Yahoo Finance / Binance) while writing the exact CSV
schema used by `extensions/market-data.ts`.
"""

from __future__ import annotations

import argparse
import json
import logging
import sys
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
ROOT_DIR = SCRIPT_DIR.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from scripts.market_provider import DailyUpdateResult, MarketProvider  # noqa: E402

logger = logging.getLogger("update_market_data")

DEFAULT_MARKET_SYMBOLS = ["SPY", "QQQ", "DIA", "IWM", "^VIX", "BTC-USD", "ETH-USD"]


def load_held_symbols(portfolio_path: Path) -> list[str]:
    if not portfolio_path.is_file():
        return []
    try:
        data = json.loads(portfolio_path.read_text(encoding="utf-8"))
        return [
            str(p["symbol"]).strip()
            for p in data.get("positions", [])
            if isinstance(p, dict) and p.get("symbol")
        ]
    except (OSError, ValueError):
        return []


def load_watchlist_symbols(ticker_path: Path) -> list[str]:
    if not ticker_path.is_file():
        return []
    try:
        data = json.loads(ticker_path.read_text(encoding="utf-8"))
        return [str(s).strip() for s in data.get("watchlist", []) if str(s).strip()]
    except (OSError, ValueError):
        return []


def collect_target_symbols(
    cli_symbols: list[str],
    *,
    portfolio_path: Path,
    ticker_path: Path,
) -> tuple[list[str], list[str]]:
    held = load_held_symbols(portfolio_path)
    if cli_symbols:
        targets = list(dict.fromkeys(s.strip() for s in cli_symbols if s.strip()))
    else:
        watch = load_watchlist_symbols(ticker_path)
        targets = list(dict.fromkeys([*DEFAULT_MARKET_SYMBOLS, *watch, *held]))
    return targets, held


def update_symbols(
    symbols: list[str],
    *,
    held_symbols: list[str] | None = None,
    provider: MarketProvider | None = None,
    full: bool = False,
) -> tuple[list[DailyUpdateResult], list[dict[str, str]]]:
    mp = provider or MarketProvider()
    held = held_symbols or []
    results: list[DailyUpdateResult] = []
    errors: list[dict[str, str]] = []

    for sym in symbols:
        try:
            res = mp.update_daily_csv(sym, held_symbols=held, full=full)
            results.append(res)
        except Exception as exc:
            logger.debug("Failed to update %s: %s", sym, exc)
            errors.append({"symbol": sym, "error": str(exc)})

    return results, errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Update daily market CSVs via MarketProvider")
    parser.add_argument("symbols", nargs="*", help="Symbols to update (defaults to tracked + holdings)")
    parser.add_argument("--full", action="store_true", help="Force full historical re-fetch")
    parser.add_argument("--data-dir", type=Path, default=ROOT_DIR / "data", help="Target data directory")
    parser.add_argument("--portfolio", type=Path, default=ROOT_DIR / "portfolio.json", help="Portfolio JSON path")
    parser.add_argument("--ticker", type=Path, default=ROOT_DIR / "ticker.json", help="Ticker watchlist JSON path")
    parser.add_argument("--json", action="store_true", help="Output results as JSON")
    parser.add_argument("--quiet", action="store_true", help="Suppress progress output")
    parser.add_argument("--debug", action="store_true", help="Enable debug logging")
    args = parser.parse_args(argv)

    logging.basicConfig(
        level=logging.DEBUG if args.debug else logging.WARNING,
        format="%(levelname)s %(name)s: %(message)s",
    )

    targets, held = collect_target_symbols(
        args.symbols,
        portfolio_path=args.portfolio,
        ticker_path=args.ticker,
    )
    provider = MarketProvider(data_dir=args.data_dir)
    results, errors = update_symbols(targets, held_symbols=held, provider=provider, full=args.full)

    if args.json:
        payload: dict[str, Any] = {
            "updated": [
                {
                    "symbol": r.symbol,
                    "data_key": r.data_key,
                    "source": r.source,
                    "mode": r.mode,
                    "rows_total": r.rows_total,
                    "rows_fetched": r.rows_fetched,
                    "degraded_reason": r.degraded_reason,
                    "overlap_deviation": r.overlap_deviation,
                }
                for r in results
            ],
            "errors": errors,
        }
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    elif not args.quiet:
        for r in results:
            note = f" (降级: {r.degraded_reason})" if r.degraded_reason else ""
            print(f"✅ {r.data_key}: {r.mode} via {r.source} ({r.rows_total} rows){note}")
        for err in errors:
            print(f"❌ {err['symbol']}: {err['error']}", file=sys.stderr)

    return 1 if errors and not results else 0


if __name__ == "__main__":
    sys.exit(main())
