#!/usr/bin/env python3
"""
Gate 2 Verification Matrix (Spec Section 4):
  1. Offline fallback (OpenD unreachable -> seamless external fallback, no exception)
  2. Permission degradation (us_quote_right=NONE, hk_quote_right=LV1 -> US external, HK OpenD)
  3. Quota circuit breaker (history_kl_quota_remaining=10 < 20 -> non-held external, held OpenD)
  4. Split/dividend overlap verification (> 0.5% close diff -> full re-fetch & overwrite)
  5. HK lot_size floor rounding + SIMULATE account filtering + --normalize 100000 weight invariance
"""

from __future__ import annotations

import json
import tempfile
import unittest
from datetime import date
from pathlib import Path
from typing import Any

from scripts.futu_client import FutuCapabilities, FutuConfig, QuotaGuard
from scripts.market_provider import (
    DailyBar,
    MarketProvider,
    MarketSnapshot,
    ResolvedInstrument,
    normalize_symbol,
    read_daily_csv,
    round_lot_size,
    write_daily_csv_atomic,
)
from scripts.sync_futu_portfolio import filter_accounts, sync_portfolio
from scripts.update_market_data import update_symbols


class MockFutuQuoteCtx:
    """Mock OpenQuoteContext supporting snapshots, QFQ klines, and HK capital flow."""

    def __init__(
        self,
        *,
        snapshots: dict[str, dict[str, Any]] | None = None,
        klines_by_code: dict[str, list[dict[str, Any]]] | None = None,
        full_klines_by_code: dict[str, list[dict[str, Any]]] | None = None,
        capital_flow: list[dict[str, Any]] | None = None,
        capital_dist: list[dict[str, Any]] | None = None,
    ) -> None:
        self.snapshots = snapshots or {}
        self.klines_by_code = klines_by_code or {}
        self.full_klines_by_code = full_klines_by_code or {}
        self.capital_flow = capital_flow or []
        self.capital_dist = capital_dist or []
        self.kline_requests: list[dict[str, Any]] = []
        self.snapshot_requests: list[list[str]] = []
        self.closed = False

    def get_market_snapshot(self, codes: list[str]) -> tuple[int, list[dict[str, Any]]]:
        self.snapshot_requests.append(list(codes))
        rows = [self.snapshots[c] for c in codes if c in self.snapshots]
        return (0, rows)

    def request_history_kline(
        self,
        code: str,
        *,
        start: str,
        end: str,
        ktype: Any,
        autype: Any,
        max_count: int = 1000,
        page_req_key: Any = None,
    ) -> tuple[int, list[dict[str, Any]], Any]:
        self.kline_requests.append(
            {"code": code, "start": start, "end": end, "ktype": ktype, "autype": autype}
        )
        # If start is far in the past (full fetch), return full_klines if provided
        if code in self.full_klines_by_code and start <= "2020-01-01":
            return (0, self.full_klines_by_code[code], None)
        return (0, self.klines_by_code.get(code, []), None)

    def get_capital_flow(self, code: str) -> tuple[int, list[dict[str, Any]]]:
        return (0, self.capital_flow)

    def get_capital_distribution(self, code: str) -> tuple[int, list[dict[str, Any]]]:
        return (0, self.capital_dist)

    def close(self) -> None:
        self.closed = True


class MockTradeCtx:
    def __init__(
        self,
        accounts: list[dict[str, Any]],
        acc_infos: dict[int, list[dict[str, Any]]],
        positions: dict[int, list[dict[str, Any]]],
    ) -> None:
        self._accounts = accounts
        self._acc_infos = acc_infos
        self._positions = positions
        self.closed = False

    def get_acc_list(self) -> tuple[int, list[dict[str, Any]]]:
        return (0, self._accounts)

    def accinfo_query(self, **kwargs: Any) -> tuple[int, list[dict[str, Any]]]:
        return (0, self._acc_infos.get(int(kwargs["acc_id"]), []))

    def position_list_query(self, **kwargs: Any) -> tuple[int, list[dict[str, Any]]]:
        return (0, self._positions.get(int(kwargs["acc_id"]), []))

    def close(self) -> None:
        self.closed = True


def _fake_external_snapshot(inst: ResolvedInstrument) -> MarketSnapshot:
    return MarketSnapshot(
        symbol=inst.raw,
        futu_code=inst.futu_code,
        yahoo_code=inst.yahoo_code,
        asset_class=inst.asset_class,
        source="external",
        last_price=123.45,
        prev_close=120.0,
        lot_size=1,
        currency="USD",
        timestamp="2026-12-10T20:00:00Z",
    )


def _fake_external_kline(inst: ResolvedInstrument, start_date: str, end_date: str) -> list[DailyBar]:
    return [
        DailyBar(date="2026-12-08", open=100.0, high=102.0, low=99.0, close=101.0, adj_close=101.0, volume=1000),
        DailyBar(date="2026-12-09", open=101.0, high=103.0, low=100.0, close=102.0, adj_close=102.0, volume=1200),
    ]


class TestFutuRoutingMatrix(unittest.TestCase):
    # ------------------------------------------------------------------
    # Symbol normalization
    # ------------------------------------------------------------------

    def test_symbol_normalization_across_markets(self) -> None:
        caps = FutuCapabilities(
            connected=True,
            hk_quote_right="LV1",
            us_quote_right="NONE",
            cn_quote_right="LV1",
            crypto_enabled=True,
        )

        hk1 = normalize_symbol("00700", caps)
        self.assertEqual((hk1.futu_code, hk1.yahoo_code, hk1.asset_class, hk1.preferred_source), ("HK.00700", "0700.HK", "HK_EQUITY", "futu"))

        hk2 = normalize_symbol("0700.HK", caps)
        self.assertEqual((hk2.futu_code, hk2.yahoo_code, hk2.asset_class, hk2.preferred_source), ("HK.00700", "0700.HK", "HK_EQUITY", "futu"))

        us = normalize_symbol("NVDA", caps)
        self.assertEqual((us.futu_code, us.yahoo_code, us.asset_class, us.preferred_source), ("US.NVDA", "NVDA", "US_EQUITY", "external"))

        brk = normalize_symbol("BRK.B", caps)
        self.assertEqual((brk.futu_code, brk.yahoo_code, brk.asset_class), ("US.BRK.B", "BRK-B", "US_EQUITY"))

        cn_sh = normalize_symbol("600519", caps)
        self.assertEqual((cn_sh.futu_code, cn_sh.yahoo_code, cn_sh.asset_class, cn_sh.preferred_source), ("SH.600519", "600519.SS", "CN_EQUITY", "futu"))

        cn_sz = normalize_symbol("000001.SZ", caps)
        self.assertEqual((cn_sz.futu_code, cn_sz.yahoo_code, cn_sz.asset_class), ("SZ.000001", "000001.SZ", "CN_EQUITY"))

        btc = normalize_symbol("BTC", caps)
        self.assertEqual((btc.futu_code, btc.yahoo_code, btc.asset_class, btc.preferred_source), ("CRYPTO.BTC", "BTC-USD", "CRYPTO", "futu"))

        fx = normalize_symbol("FX.USDHKD", caps)
        self.assertEqual((fx.futu_code, fx.yahoo_code, fx.asset_class, fx.preferred_source), ("FX.USDHKD", "USDHKD=X", "FX", "futu"))

    # ------------------------------------------------------------------
    # 1. Offline fallback test
    # ------------------------------------------------------------------

    def test_1_offline_fallback_no_exception(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            cfg = FutuConfig(enabled="auto", cache_dir=tmp_path / ".cache")
            provider = MarketProvider(
                config=cfg,
                data_dir=tmp_path / "data",
                tcp_probe=lambda h, p, t: False,
                external_snapshot_fetcher=_fake_external_snapshot,
                external_kline_fetcher=_fake_external_kline,
            )

            snap = provider.get_snapshot("0700.HK")
            self.assertEqual(snap.source, "external")
            self.assertAlmostEqual(snap.last_price, 123.45)

            res = provider.update_daily_csv("NVDA", today=date(2026, 12, 10))
            self.assertEqual(res.source, "external")
            self.assertEqual(res.degraded_reason, "opend_offline")
            self.assertEqual(res.rows_total, 2)
            self.assertTrue(res.csv_path.is_file())

            # HK capital flow returns None cleanly when offline
            self.assertIsNone(provider.get_hk_capital_flow("00700"))
            self.assertIsNone(provider.get_hk_capital_distribution("00700"))

    # ------------------------------------------------------------------
    # 2. Permission degradation test
    # ------------------------------------------------------------------

    def test_2_permission_degradation_us_none_hk_lv1(self) -> None:
        caps = FutuCapabilities(
            connected=True,
            hk_quote_right="LV1",
            us_quote_right="NONE",
            cn_quote_right="NONE",
            crypto_enabled=False,
            history_kl_quota_remaining=200,
        )
        mock_ctx = MockFutuQuoteCtx(
            snapshots={
                "HK.00700": {
                    "code": "HK.00700",
                    "last_price": 410.2,
                    "prev_close_price": 405.0,
                    "pe_ttm_ratio": 18.5,
                    "pb_ratio": 3.8,
                    "dividend_ratio_ttm": 0.95,
                    "total_market_val": 3_800_000_000_000.0,
                    "turnover_rate": 0.42,
                    "lot_size": 100,
                    "update_time": "2026-12-10 15:59:00",
                }
            },
            capital_flow=[{"in_flow": 520_000_000.0, "main_in_flow": 310_000_000.0}],
            capital_dist=[{"capital_in_big": 400_000_000.0, "capital_out_big": 250_000_000.0}],
        )

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            cfg = FutuConfig(enabled="auto", cache_dir=tmp_path / ".cache")
            provider = MarketProvider(
                config=cfg,
                capabilities=caps,
                data_dir=tmp_path / "data",
                quote_ctx_factory=lambda **kw: mock_ctx,
                external_snapshot_fetcher=_fake_external_snapshot,
            )

            # US stock has us_quote_right == "NONE" -> must route to external
            us_snap = provider.get_snapshot("NVDA")
            self.assertEqual(us_snap.source, "external")
            self.assertEqual(len(mock_ctx.snapshot_requests), 0)

            # HK stock has hk_quote_right == "LV1" -> must route to OpenD and extract lot_size
            hk_snap = provider.get_snapshot("00700")
            self.assertEqual(hk_snap.source, "futu")
            self.assertAlmostEqual(hk_snap.last_price, 410.2)
            self.assertAlmostEqual(hk_snap.pe_ttm or 0.0, 18.5)
            self.assertAlmostEqual(hk_snap.pb or 0.0, 3.8)
            self.assertEqual(hk_snap.lot_size, 100)
            self.assertEqual(hk_snap.currency, "HKD")
            self.assertEqual(mock_ctx.snapshot_requests, [["HK.00700"]])

            # HK-specific capital flow works for HK, returns None for US
            flow = provider.get_hk_capital_flow("0700.HK")
            self.assertIsNotNone(flow)
            assert flow is not None
            self.assertAlmostEqual(flow[0]["main_in_flow"], 310_000_000.0)
            self.assertIsNone(provider.get_hk_capital_flow("NVDA"))

    # ------------------------------------------------------------------
    # 3. Quota circuit breaker test
    # ------------------------------------------------------------------

    def test_3_quota_circuit_breaker_low_quota(self) -> None:
        caps = FutuCapabilities(
            connected=True,
            hk_quote_right="LV1",
            us_quote_right="LV1",
            history_kl_quota_remaining=10,  # below threshold 20
        )
        mock_ctx = MockFutuQuoteCtx(
            klines_by_code={
                "HK.00700": [
                    {"time_key": "2026-12-09 00:00:00", "open": 400.0, "high": 412.0, "low": 398.0, "close": 410.0, "volume": 5000000}
                ]
            }
        )

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            cfg = FutuConfig(enabled="auto", kline_quota_min=20, cache_dir=tmp_path / ".cache")
            provider = MarketProvider(
                config=cfg,
                capabilities=caps,
                quota_guard=QuotaGuard(quota_min=20),
                data_dir=tmp_path / "data",
                quote_ctx_factory=lambda **kw: mock_ctx,
                external_kline_fetcher=_fake_external_kline,
            )

            held = ["0700.HK"]
            # Non-held symbol degrades to external when quota=10 < 20
            res_non_held, errs = update_symbols(["AAPL"], held_symbols=held, provider=provider)
            self.assertEqual(errs, [])
            self.assertEqual(res_non_held[0].source, "external")
            self.assertEqual(res_non_held[0].degraded_reason, "quota_below_threshold")

            # Held symbol still uses OpenD with QFQ
            res_held, errs2 = update_symbols(["00700"], held_symbols=held, provider=provider)
            self.assertEqual(errs2, [])
            self.assertEqual(res_held[0].source, "futu")
            self.assertEqual(len(mock_ctx.kline_requests), 1)
            self.assertEqual(mock_ctx.kline_requests[0]["autype"], "QFQ")

    # ------------------------------------------------------------------
    # 4. Split / dividend overlap verification test (> 0.5% triggers full re-fetch)
    # ------------------------------------------------------------------

    def test_4_overlap_adjustment_triggers_full_refetch(self) -> None:
        caps = FutuCapabilities(connected=True, hk_quote_right="LV1", history_kl_quota_remaining=200)

        # Pre-existing local CSV (before a 2-for-1 split / large ex-dividend adjustment)
        old_bars = [
            DailyBar(date="2026-12-04", open=400.0, high=405.0, low=395.0, close=400.0, adj_close=400.0, volume=1000),
            DailyBar(date="2026-12-07", open=401.0, high=408.0, low=400.0, close=406.0, adj_close=406.0, volume=1100),
            DailyBar(date="2026-12-08", open=406.0, high=412.0, low=404.0, close=410.0, adj_close=410.0, volume=1200),
        ]

        # Incremental fetch overlaps 2026-12-07 & 2026-12-08 with QFQ-adjusted prices (~2% lower -> > 0.5%)
        inc_klines = [
            {"time_key": "2026-12-07 00:00:00", "open": 393.0, "high": 400.0, "low": 392.0, "close": 397.8, "volume": 1100},
            {"time_key": "2026-12-08 00:00:00", "open": 398.0, "high": 404.0, "low": 396.0, "close": 401.8, "volume": 1200},
            {"time_key": "2026-12-09 00:00:00", "open": 402.0, "high": 406.0, "low": 400.0, "close": 405.0, "volume": 1300},
        ]
        # Full re-fetch returns complete QFQ-adjusted history
        full_klines = [
            {"time_key": "2026-12-04 00:00:00", "open": 392.0, "high": 397.0, "low": 387.0, "close": 392.0, "volume": 1000},
            *inc_klines,
        ]
        mock_ctx = MockFutuQuoteCtx(
            klines_by_code={"HK.00700": inc_klines},
            full_klines_by_code={"HK.00700": full_klines},
        )

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            data_dir = tmp_path / "data"
            csv_file = data_dir / "0700.HK.csv"
            write_daily_csv_atomic(csv_file, old_bars)

            provider = MarketProvider(
                config=FutuConfig(enabled="auto", cache_dir=tmp_path / ".cache"),
                capabilities=caps,
                data_dir=data_dir,
                quote_ctx_factory=lambda **kw: mock_ctx,
            )

            res = provider.update_daily_csv("0700.HK", today=date(2026, 12, 10))
            self.assertEqual(res.mode, "full_refetch_adjusted")
            self.assertIsNotNone(res.overlap_deviation)
            assert res.overlap_deviation is not None
            self.assertGreater(res.overlap_deviation, 0.005)
            # First request was incremental starting at previous trading day (2026-12-07), second was full
            self.assertEqual(len(mock_ctx.kline_requests), 2)
            self.assertEqual(mock_ctx.kline_requests[0]["start"], "2026-12-07")
            self.assertEqual(mock_ctx.kline_requests[0]["autype"], "QFQ")
            self.assertLessEqual(mock_ctx.kline_requests[1]["start"], "2017-01-01")

            # Verify local CSV was overwritten with full QFQ history
            updated = read_daily_csv(csv_file)
            self.assertEqual(len(updated), 4)
            self.assertAlmostEqual(updated[0].close, 392.0)
            self.assertAlmostEqual(updated[-1].close, 405.0)

    def test_4b_small_overlap_diff_stays_incremental(self) -> None:
        caps = FutuCapabilities(connected=True, hk_quote_right="LV1", history_kl_quota_remaining=200)
        old_bars = [
            DailyBar(date="2026-12-07", open=400.0, high=405.0, low=399.0, close=400.0, adj_close=400.0, volume=1000),
            DailyBar(date="2026-12-08", open=400.0, high=406.0, low=399.0, close=405.0, adj_close=405.0, volume=1100),
        ]
        # Overlap diff = 0.05% (<= 0.5%) -> must NOT trigger full re-fetch
        inc_klines = [
            {"time_key": "2026-12-07 00:00:00", "open": 400.0, "high": 405.0, "low": 399.0, "close": 400.2, "volume": 1000},
            {"time_key": "2026-12-08 00:00:00", "open": 400.0, "high": 406.0, "low": 399.0, "close": 405.0, "volume": 1100},
            {"time_key": "2026-12-09 00:00:00", "open": 405.0, "high": 410.0, "low": 404.0, "close": 409.0, "volume": 1200},
        ]
        mock_ctx = MockFutuQuoteCtx(klines_by_code={"HK.00700": inc_klines})

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            data_dir = tmp_path / "data"
            write_daily_csv_atomic(data_dir / "0700.HK.csv", old_bars)

            provider = MarketProvider(
                config=FutuConfig(enabled="auto", cache_dir=tmp_path / ".cache"),
                capabilities=caps,
                data_dir=data_dir,
                quote_ctx_factory=lambda **kw: mock_ctx,
            )
            res = provider.update_daily_csv("0700.HK", today=date(2026, 12, 10))
            self.assertEqual(res.mode, "incremental")
            self.assertEqual(len(mock_ctx.kline_requests), 1)
            self.assertEqual(res.rows_total, 3)

    # ------------------------------------------------------------------
    # 5. HK lot_size floor rounding + SIMULATE filter + --normalize 100000
    # ------------------------------------------------------------------

    def test_5_hk_lot_size_and_account_dedup_normalize(self) -> None:
        # HK lot_size=100 floor rounding
        self.assertEqual(round_lot_size(250.9, 100), 200)
        self.assertEqual(round_lot_size(100.0, 100), 100)
        self.assertEqual(round_lot_size(99.9, 100), 0)  # insufficient for 1 lot -> cannot open
        self.assertEqual(round_lot_size(500.0, 500), 500)
        self.assertEqual(round_lot_size(499.0, 500), 0)
        self.assertEqual(round_lot_size(82.7, 1), 82)  # US stock lot_size=1

        # SIMULATE account filtered & --normalize 100000 preserves weights
        accounts = [
            {"acc_id": 1, "uni_card_num": "CARD-1", "trd_env": "REAL", "acc_status": "ACTIVE"},
            {"acc_id": 2, "uni_card_num": "CARD-2", "trd_env": "SIMULATE", "acc_status": "ACTIVE"},
        ]
        self.assertEqual([a["acc_id"] for a in filter_accounts(accounts, trd_env="REAL")], [1])

        acc_infos = {
            1: [{"us_cash": 200000.0}],
            2: [{"us_cash": 1000000.0}],
        }
        positions = {
            1: [
                {"code": "US.NVDA", "qty": 200, "cost_price": 100.0, "nominal_price": 150.0, "currency": "USD"},
                {"code": "HK.00700", "qty": 400, "cost_price": 350.0, "nominal_price": 390.0, "currency": "HKD"},
            ],
            2: [
                {"code": "US.AMD", "qty": 999, "cost_price": 100.0, "nominal_price": 150.0, "currency": "USD"},
            ],
        }
        fx_ctx = MockFutuQuoteCtx(snapshots={"FX.USDHKD": {"code": "FX.USDHKD", "last_price": 7.80}})

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            cfg = FutuConfig(enabled="auto", trd_env="REAL", cache_dir=tmp_path / ".cache")
            raw_pf = sync_portfolio(
                config=cfg,
                output_path=tmp_path / "raw.json",
                external_assets_path=tmp_path / "none.json",
                trade_ctx_factory=lambda **kw: MockTradeCtx(accounts, acc_infos, positions),
                quote_ctx_factory=lambda **kw: fx_ctx,
                tcp_probe=lambda h, p, t: True,
            )
            norm_pf = sync_portfolio(
                config=cfg,
                output_path=tmp_path / "norm.json",
                external_assets_path=tmp_path / "none.json",
                normalize_nav=100000.0,
                trade_ctx_factory=lambda **kw: MockTradeCtx(accounts, acc_infos, positions),
                quote_ctx_factory=lambda **kw: fx_ctx,
                tcp_probe=lambda h, p, t: True,
            )
            assert raw_pf is not None and norm_pf is not None
            # Raw equity = $50k cash + $30k NVDA + $20k 0700.HK = $100k? Wait: 400*390/7.8 = $20k -> $100k.
            # Let's verify exact weights match and AMD (SIMULATE) is excluded.
            raw_map = {p["symbol"]: p for p in raw_pf["positions"]}
            norm_map = {p["symbol"]: p for p in norm_pf["positions"]}
            self.assertNotIn("AMD", raw_map)
            self.assertAlmostEqual(norm_pf["account_equity"], 100000.0, places=2)
            for sym, px_usd in (("NVDA", 150.0), ("0700.HK", 390.0 / 7.80)):
                w_raw = (raw_map[sym]["quantity"] * px_usd) / raw_pf["account_equity"]
                w_norm = (norm_map[sym]["quantity"] * px_usd) / norm_pf["account_equity"]
                self.assertAlmostEqual(w_raw, w_norm, places=5)


if __name__ == "__main__":
    unittest.main()
