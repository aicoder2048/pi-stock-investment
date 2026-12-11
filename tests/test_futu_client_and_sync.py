#!/usr/bin/env python3
"""Phase 1 Gate tests: Futu OpenD client probing, caching, quota guard, account filtering & --normalize."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from typing import Any

from scripts.futu_client import (
    FutuCapabilities,
    FutuConfig,
    FutuQuoteSession,
    FutuRpcCache,
    FutuTradeSession,
    QuotaGuard,
    probe_capabilities,
)
from scripts.sync_futu_portfolio import (
    extract_cash_by_currency,
    filter_accounts,
    normalize_portfolio_symbol,
    sync_portfolio,
)


class MockQuoteContext:
    def __init__(self, *, snapshots: list[dict[str, Any]] | None = None, quota_remain: int = 245) -> None:
        self.closed = False
        self.snapshot_calls = 0
        self.user_info_calls = 0
        self._snapshots = snapshots or []
        self._quota_remain = quota_remain

    def get_user_info(self, flag: Any = None) -> tuple[int, list[dict[str, Any]]]:
        self.user_info_calls += 1
        return (
            0,
            [
                {
                    "hk_qot_right": "LV1",
                    "us_qot_right": "NONE",
                    "cn_qot_right": "LV1",
                    "crypto_enabled": True,
                }
            ],
        )

    def get_global_state(self) -> tuple[int, dict[str, Any]]:
        return (0, {"qot_logined": True})

    def get_history_kl_quota(self, get_detail: bool = False) -> tuple[int, tuple[int, int, list[Any]]]:
        return (0, (300 - self._quota_remain, self._quota_remain, []))

    def query_subscription(self, is_all_conn: bool = True) -> tuple[int, dict[str, Any]]:
        return (0, {"total_used": 20, "remain": 280, "own_used": 5})

    def get_market_snapshot(self, codes: list[str]) -> tuple[int, list[dict[str, Any]]]:
        self.snapshot_calls += 1
        wanted = set(codes)
        return (0, [s for s in self._snapshots if s["code"] in wanted])

    def close(self) -> None:
        self.closed = True


class MockTradeContext:
    def __init__(
        self,
        accounts: list[dict[str, Any]],
        acc_infos: dict[int, list[dict[str, Any]]],
        positions: dict[int, list[dict[str, Any]]],
    ) -> None:
        self.closed = False
        self._accounts = accounts
        self._acc_infos = acc_infos
        self._positions = positions
        self.accinfo_calls = 0
        self.position_calls = 0

    def get_acc_list(self) -> tuple[int, list[dict[str, Any]]]:
        return (0, self._accounts)

    def accinfo_query(self, **kwargs: Any) -> tuple[int, list[dict[str, Any]]]:
        self.accinfo_calls += 1
        return (0, self._acc_infos.get(int(kwargs["acc_id"]), []))

    def position_list_query(self, **kwargs: Any) -> tuple[int, list[dict[str, Any]]]:
        self.position_calls += 1
        return (0, self._positions.get(int(kwargs["acc_id"]), []))

    def close(self) -> None:
        self.closed = True


class TestFutuClientPhase1(unittest.TestCase):
    def test_probe_offline_graceful_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg = FutuConfig(enabled="auto", host="127.0.0.1", port=11111, cache_dir=Path(tmp))
            caps = probe_capabilities(force=True, config=cfg, tcp_probe=lambda h, p, t: False)
            self.assertFalse(caps.connected)
            self.assertEqual(caps.hk_quote_right, "NONE")
            self.assertTrue((Path(tmp) / "futu_capabilities.json").is_file())

    def test_probe_disabled_skips_tcp(self) -> None:
        called = False

        def _should_not_run(h: str, p: int, t: float) -> bool:
            nonlocal called
            called = True
            return True

        with tempfile.TemporaryDirectory() as tmp:
            cfg = FutuConfig(enabled="off", cache_dir=Path(tmp))
            caps = probe_capabilities(force=True, config=cfg, tcp_probe=_should_not_run)
            self.assertFalse(caps.connected)
            self.assertFalse(called)

    def test_probe_online_caches_and_force_refreshes(self) -> None:
        created: list[MockQuoteContext] = []

        def _factory(**kwargs: Any) -> MockQuoteContext:
            ctx = MockQuoteContext(quota_remain=245)
            created.append(ctx)
            return ctx

        with tempfile.TemporaryDirectory() as tmp:
            cfg = FutuConfig(enabled="auto", cache_dir=Path(tmp))
            caps1 = probe_capabilities(
                force=True,
                config=cfg,
                tcp_probe=lambda h, p, t: True,
                quote_ctx_factory=_factory,
            )
            self.assertTrue(caps1.connected)
            self.assertEqual(caps1.hk_quote_right, "LV1")
            self.assertEqual(caps1.us_quote_right, "NONE")
            self.assertEqual(caps1.cn_quote_right, "LV1")
            self.assertTrue(caps1.crypto_enabled)
            self.assertEqual(caps1.history_kl_quota_remaining, 245)
            self.assertEqual(caps1.sub_quota_remaining, 280)
            self.assertEqual(len(created), 1)
            self.assertTrue(created[0].closed)

            # Second call within TTL hits cache
            caps2 = probe_capabilities(
                force=False,
                config=cfg,
                tcp_probe=lambda h, p, t: True,
                quote_ctx_factory=_factory,
            )
            self.assertEqual(len(created), 1)
            self.assertEqual(caps2.history_kl_quota_remaining, 245)

            # Force refresh bypasses cache
            probe_capabilities(
                force=True,
                config=cfg,
                tcp_probe=lambda h, p, t: True,
                quote_ctx_factory=_factory,
            )
            self.assertEqual(len(created), 2)
            self.assertTrue(created[1].closed)

    def test_context_managers_close_on_exception(self) -> None:
        q_ctx = MockQuoteContext()
        with self.assertRaises(ValueError):
            with FutuQuoteSession(ctx_factory=lambda **kw: q_ctx):
                raise ValueError("boom")
        self.assertTrue(q_ctx.closed)

        t_ctx = MockTradeContext([], {}, {})
        with self.assertRaises(RuntimeError):
            with FutuTradeSession(ctx_factory=lambda **kw: t_ctx):
                raise RuntimeError("boom")
        self.assertTrue(t_ctx.closed)

    def test_rpc_cache_reuses_and_expires(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cache = FutuRpcCache(Path(tmp))
            calls = 0

            def _fetch() -> dict[str, int]:
                nonlocal calls
                calls += 1
                return {"v": calls}

            r1 = cache.get_or_fetch("snap", {"codes": ["HK.00700"]}, ttl_seconds=30, fetcher=_fetch, now=1000.0)
            r2 = cache.get_or_fetch("snap", {"codes": ["HK.00700"]}, ttl_seconds=30, fetcher=_fetch, now=1020.0)
            r3 = cache.get_or_fetch("snap", {"codes": ["HK.00700"]}, ttl_seconds=30, fetcher=_fetch, now=1035.0)
            self.assertEqual(r1, {"v": 1})
            self.assertEqual(r2, {"v": 1})
            self.assertEqual(r3, {"v": 2})
            self.assertEqual(calls, 2)

    def test_quota_guard_degrades_non_held_but_keeps_held(self) -> None:
        guard = QuotaGuard(quota_min=20)
        low_caps = FutuCapabilities(connected=True, history_kl_quota_remaining=10)
        held = ["0700.HK", "NVDA"]

        allow_non_held, reason_non_held = guard.evaluate("US.TSLA", low_caps, held)
        self.assertFalse(allow_non_held)
        self.assertEqual(reason_non_held, "quota_below_threshold")

        allow_held_hk, reason_held_hk = guard.evaluate("HK.00700", low_caps, held)
        self.assertTrue(allow_held_hk)
        self.assertEqual(reason_held_hk, "held_symbol_priority")

        allow_held_us, _ = guard.evaluate("US.NVDA", low_caps, held)
        self.assertTrue(allow_held_us)

        offline_caps = FutuCapabilities(connected=False, history_kl_quota_remaining=100)
        allow_off, reason_off = guard.evaluate("HK.00700", offline_caps, held)
        self.assertFalse(allow_off)
        self.assertEqual(reason_off, "opend_offline")


class TestSyncFutuPortfolioPhase1(unittest.TestCase):
    def test_symbol_normalization(self) -> None:
        self.assertEqual(normalize_portfolio_symbol("HK.00700"), "0700.HK")
        self.assertEqual(normalize_portfolio_symbol("HK.09988"), "9988.HK")
        self.assertEqual(normalize_portfolio_symbol("US.NVDA"), "NVDA")
        self.assertEqual(normalize_portfolio_symbol("SH.600519"), "600519.SS")
        self.assertEqual(normalize_portfolio_symbol("SZ.000001"), "000001.SZ")
        self.assertEqual(normalize_portfolio_symbol("BTC"), "BTCUSDT")
        self.assertEqual(normalize_portfolio_symbol("ETH-USD"), "ETHUSDT")

    def test_filter_accounts_excludes_simulate_and_inactive_and_respects_whitelist(self) -> None:
        accounts = [
            {"acc_id": 1001, "trd_env": "REAL", "acc_status": "ACTIVE"},
            {"acc_id": 1002, "trd_env": "SIMULATE", "acc_status": "ACTIVE"},
            {"acc_id": 1003, "trd_env": "REAL", "acc_status": "DISABLED"},
            {"acc_id": 1004, "trd_env": "REAL", "acc_status": "ACTIVE"},
        ]
        real_active = filter_accounts(accounts, trd_env="REAL")
        self.assertEqual([a["acc_id"] for a in real_active], [1001, 1004])

        whitelisted = filter_accounts(accounts, trd_env="REAL", acc_ids=("1004",))
        self.assertEqual([a["acc_id"] for a in whitelisted], [1004])

    def test_deduplicate_unified_account_cash(self) -> None:
        acc_hk = {"acc_id": 2001, "uni_card_num": "OMNI-888", "trd_env": "REAL", "acc_status": "ACTIVE"}
        acc_us = {"acc_id": 2002, "uni_card_num": "OMNI-888", "trd_env": "REAL", "acc_status": "ACTIVE"}
        acc_other = {"acc_id": 2003, "uni_card_num": "OMNI-999", "trd_env": "REAL", "acc_status": "ACTIVE"}

        cash = extract_cash_by_currency(
            [
                (acc_hk, [{"us_cash": 10000.0, "hk_cash": 78000.0}]),
                # Same unified card reported again for US view -> must NOT double-count
                (acc_us, [{"us_cash": 10000.0, "hk_cash": 78000.0}]),
                # Separate account -> SHOULD be added
                (acc_other, [{"us_cash": 5000.0}]),
            ]
        )
        self.assertAlmostEqual(cash["USD"], 15000.0)
        self.assertAlmostEqual(cash["HKD"], 78000.0)

    def test_sync_portfolio_full_merge_and_normalize_preserves_weights(self) -> None:
        accounts = [
            {"acc_id": 101, "uni_card_num": "UNI-1", "trd_env": "REAL", "acc_status": "ACTIVE"},
            {"acc_id": 102, "uni_card_num": "UNI-1", "trd_env": "REAL", "acc_status": "ACTIVE"},
            # SIMULATE account must be completely ignored
            {"acc_id": 999, "uni_card_num": "SIM-1", "trd_env": "SIMULATE", "acc_status": "ACTIVE"},
        ]
        acc_infos = {
            101: [{"us_cash": 20000.0, "hk_cash": 78000.0}],  # $20k + $10k = $30k
            102: [{"us_cash": 20000.0, "hk_cash": 78000.0}],  # duplicate unified cash -> deduped
            999: [{"us_cash": 999999.0}],  # simulate -> ignored
        }
        positions = {
            101: [
                {"code": "US.NVDA", "qty": 100, "cost_price": 120.0, "nominal_price": 150.0, "currency": "USD"},
                {"code": "HK.00700", "qty": 200, "cost_price": 350.0, "nominal_price": 390.0, "currency": "HKD"},
            ],
            102: [
                # Duplicate position in same unified group -> deduped
                {"code": "US.NVDA", "qty": 100, "cost_price": 120.0, "nominal_price": 150.0, "currency": "USD"},
            ],
            999: [
                {"code": "US.TSLA", "qty": 500, "cost_price": 200.0, "nominal_price": 250.0, "currency": "USD"},
            ],
        }
        fx_snaps = [
            {"code": "FX.USDHKD", "last_price": 7.80},
            {"code": "FX.USDCNH", "last_price": 7.25},
        ]

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            cfg = FutuConfig(enabled="auto", trd_env="REAL", cache_dir=tmp_path / ".cache")
            out_raw = tmp_path / "portfolio_raw.json"
            out_norm = tmp_path / "portfolio_norm.json"
            ext_path = tmp_path / "external_assets.json"

            # Pre-existing portfolio with custom stop and limits that must be preserved
            out_raw.write_text(
                json.dumps(
                    {
                        "account_equity": 1,
                        "positions": [{"symbol": "NVDA", "quantity": 1, "stop": 130.0}],
                        "limits": {"max_position_pct": 15, "max_sector_pct": 35},
                    }
                ),
                encoding="utf-8",
            )
            ext_path.write_text(
                json.dumps(
                    {
                        "base_currency": "USD",
                        "cash": [{"currency": "HKD", "amount": 78000, "note": "Bank"}],  # +$10,000
                        "positions": [
                            {"symbol": "BTC", "quantity": 0.5, "avg_cost": 60000, "price": 80000, "currency": "USD"}
                        ],  # +$40,000
                    }
                ),
                encoding="utf-8",
            )

            # Raw math:
            # Cash: Futu $20k + HKD 78k ($10k) + External HKD 78k ($10k) = $40,000
            # NVDA: 100 * $150 = $15,000
            # 0700.HK: 200 * HKD 390 / 7.80 = $10,000
            # BTCUSDT: 0.5 * $80,000 = $40,000
            # Total equity = $105,000
            raw_res = sync_portfolio(
                config=cfg,
                output_path=out_raw,
                external_assets_path=ext_path,
                trade_ctx_factory=lambda **kw: MockTradeContext(accounts, acc_infos, positions),
                quote_ctx_factory=lambda **kw: MockQuoteContext(snapshots=fx_snaps),
                tcp_probe=lambda h, p, t: True,
            )
            self.assertIsNotNone(raw_res)
            assert raw_res is not None
            self.assertAlmostEqual(raw_res["account_equity"], 105000.0, places=2)
            self.assertAlmostEqual(raw_res["cash_usd"], 40000.0, places=2)
            self.assertEqual(raw_res["limits"]["max_position_pct"], 15)
            by_sym_raw = {p["symbol"]: p for p in raw_res["positions"]}
            self.assertNotIn("TSLA", by_sym_raw)  # SIMULATE filtered out
            self.assertEqual(by_sym_raw["NVDA"]["stop"], 130.0)  # existing stop preserved
            self.assertAlmostEqual(by_sym_raw["0700.HK"]["quantity"], 200.0)
            self.assertAlmostEqual(by_sym_raw["BTCUSDT"]["quantity"], 0.5)

            # Now run with --normalize 100000
            norm_res = sync_portfolio(
                config=cfg,
                output_path=out_norm,
                external_assets_path=ext_path,
                normalize_nav=100000.0,
                trade_ctx_factory=lambda **kw: MockTradeContext(accounts, acc_infos, positions),
                quote_ctx_factory=lambda **kw: MockQuoteContext(snapshots=fx_snaps),
                tcp_probe=lambda h, p, t: True,
            )
            self.assertIsNotNone(norm_res)
            assert norm_res is not None
            self.assertAlmostEqual(norm_res["account_equity"], 100000.0, places=2)
            self.assertEqual(norm_res["normalized_to"], 100000.0)

            # Verify exact weight preservation for every position & cash
            prices_usd = {"NVDA": 150.0, "0700.HK": 390.0 / 7.80, "BTCUSDT": 80000.0}
            by_sym_norm = {p["symbol"]: p for p in norm_res["positions"]}
            for sym, px_usd in prices_usd.items():
                w_raw = (by_sym_raw[sym]["quantity"] * px_usd) / raw_res["account_equity"]
                w_norm = (by_sym_norm[sym]["quantity"] * px_usd) / norm_res["account_equity"]
                self.assertAlmostEqual(w_raw, w_norm, places=5, msg=f"Weight mismatch for {sym}")

            cash_w_raw = raw_res["cash_usd"] / raw_res["account_equity"]
            cash_w_norm = norm_res["cash_usd"] / norm_res["account_equity"]
            self.assertAlmostEqual(cash_w_raw, cash_w_norm, places=5)

    def test_offline_sync_does_not_overwrite_existing_portfolio(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            cfg = FutuConfig(enabled="auto", cache_dir=tmp_path / ".cache")
            out_file = tmp_path / "portfolio.json"
            original = '{"account_equity": 50000, "positions": []}\n'
            out_file.write_text(original, encoding="utf-8")

            res = sync_portfolio(
                config=cfg,
                output_path=out_file,
                tcp_probe=lambda h, p, t: False,
            )
            self.assertIsNone(res)
            self.assertEqual(out_file.read_text(encoding="utf-8"), original)

    def test_fund_assets_included_deduped_and_normalized(self) -> None:
        accounts = [
            {"acc_id": 101, "uni_card_num": "UNI-1", "trd_env": "REAL", "acc_status": "ACTIVE"},
            {"acc_id": 102, "uni_card_num": "UNI-1", "trd_env": "REAL", "acc_status": "ACTIVE"},
        ]
        acc_infos = {
            101: [{"us_cash": 10000.0, "fund_assets": 78000.0, "currency": "HKD"}],  # $10k cash + $10k fund
            102: [{"us_cash": 10000.0, "fund_assets": 78000.0, "currency": "HKD"}],  # duplicate -> deduped
        }
        positions = {
            101: [{"code": "US.NVDA", "qty": 100, "cost_price": 150.0, "nominal_price": 200.0, "currency": "USD"}],
        }
        fx_snaps = [{"code": "FX.USDHKD", "last_price": 7.80}]

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            cfg = FutuConfig(enabled="auto", trd_env="REAL", cache_dir=tmp_path / ".cache")
            raw = sync_portfolio(
                config=cfg,
                output_path=tmp_path / "raw.json",
                external_assets_path=tmp_path / "none.json",
                trade_ctx_factory=lambda **kw: MockTradeContext(accounts, acc_infos, positions),
                quote_ctx_factory=lambda **kw: MockQuoteContext(snapshots=fx_snaps),
                tcp_probe=lambda h, p, t: True,
            )
            norm = sync_portfolio(
                config=cfg,
                output_path=tmp_path / "norm.json",
                external_assets_path=tmp_path / "none.json",
                normalize_nav=100000.0,
                trade_ctx_factory=lambda **kw: MockTradeContext(accounts, acc_infos, positions),
                quote_ctx_factory=lambda **kw: MockQuoteContext(snapshots=fx_snaps),
                tcp_probe=lambda h, p, t: True,
            )
            assert raw is not None and norm is not None
            # Raw: $10k cash + $10k fund + $20k NVDA = $40k
            self.assertAlmostEqual(raw["fund_assets_usd"], 10000.0, places=2)
            self.assertAlmostEqual(raw["account_equity"], 40000.0, places=2)
            # Normalized to $100k (2.5x): fund_assets_usd = $25k
            self.assertAlmostEqual(norm["fund_assets_usd"], 25000.0, places=2)
            self.assertAlmostEqual(norm["account_equity"], 100000.0, places=2)


if __name__ == "__main__":
    unittest.main()
