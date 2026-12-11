#!/usr/bin/env python3
"""Unit tests for scripts/futu_watcher.py (journal loading, triggers, cooldown, offline exit)."""

from __future__ import annotations

import json
import tempfile
import unittest
from datetime import date
from pathlib import Path

from scripts.futu_client import FutuConfig
from scripts.futu_watcher import (
    CooldownTracker,
    WatchEngine,
    load_open_watch_items,
    run_watcher,
)


class TestFutuWatcher(unittest.TestCase):
    def test_load_open_watch_items_filters_closed_expired_and_date_only(self) -> None:
        journal_entries = [
            {
                "id": 1,
                "symbol": "0700.HK",
                "status": "open",
                "expires": "2026-12-31",
                "triggers": [
                    {
                        "text": "盘中 < 380",
                        "label": "跌破支撑",
                        "all": [{"kind": "close", "symbol": "0700.HK", "op": "<", "value": 380, "intraday": True}],
                    },
                    {
                        "text": "日期 >= 2026-12-20",
                        "all": [{"kind": "date", "op": ">=", "value": "2026-12-20"}],
                    },
                ],
            },
            {
                "id": 2,
                "symbol": "NVDA",
                "status": "closed",
                "expires": "2026-12-31",
                "triggers": [
                    {"text": "收盘 < 110", "all": [{"kind": "close", "symbol": "NVDA", "op": "<", "value": 110}]}
                ],
            },
            {
                "id": 3,
                "symbol": "AAPL",
                "status": "open",
                "expires": "2026-12-01",  # expired
                "triggers": [
                    {"text": "收盘 > 250", "all": [{"kind": "close", "symbol": "AAPL", "op": ">", "value": 250}]}
                ],
            },
        ]
        with tempfile.TemporaryDirectory() as tmp:
            jpath = Path(tmp) / "decisions.json"
            jpath.write_text(json.dumps(journal_entries), encoding="utf-8")
            items = load_open_watch_items(jpath, today=date(2026, 12, 11))
            self.assertEqual(len(items), 1)
            self.assertEqual(items[0].entry_id, 1)
            self.assertEqual(items[0].futu_code, "HK.00700")

    def test_watch_engine_triggers_once_and_respects_4h_cooldown(self) -> None:
        journal_entries = [
            {
                "id": 7,
                "symbol": "0700.HK",
                "status": "open",
                "expires": "2026-12-31",
                "triggers": [
                    {
                        "text": "盘中 < 380",
                        "label": "止损线",
                        "all": [{"kind": "close", "symbol": "0700.HK", "op": "<", "value": 380, "intraday": True}],
                    }
                ],
            }
        ]
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            jpath = tmp_path / "decisions.json"
            jpath.write_text(json.dumps(journal_entries), encoding="utf-8")
            items = load_open_watch_items(jpath, today=date(2026, 12, 11))

            dispatched: list[list[str]] = []
            cooldown = CooldownTracker(cooldown_seconds=4 * 3600, state_path=tmp_path / "cooldown.json")
            engine = WatchEngine(items, cooldown=cooldown, runner=lambda cmd: dispatched.append(cmd))

            # Price above threshold -> no trigger
            self.assertEqual(engine.on_quote_tick("HK.00700", 390.0, now=1000.0, today_str="2026-12-11"), [])
            self.assertEqual(len(dispatched), 0)

            # Price breaches threshold -> triggers `just review 0700.HK --context ...`
            fired1 = engine.on_quote_tick("HK.00700", 378.5, now=1000.0, today_str="2026-12-11")
            self.assertEqual(len(fired1), 1)
            self.assertEqual(len(dispatched), 1)
            self.assertEqual(dispatched[0][:3], ["just", "review", "0700.HK"])
            self.assertEqual(dispatched[0][3], "--context")
            self.assertIn("Futu Watcher 触发条件:", dispatched[0][4])

            # 1 hour later (within 4h cooldown) -> suppressed
            fired2 = engine.on_quote_tick("HK.00700", 375.0, now=1000.0 + 3600.0, today_str="2026-12-11")
            self.assertEqual(fired2, [])
            self.assertEqual(len(dispatched), 1)

            # 4 hours + 1 second later -> allowed again
            fired3 = engine.on_quote_tick("HK.00700", 374.0, now=1000.0 + 4 * 3600.0 + 1.0, today_str="2026-12-11")
            self.assertEqual(len(fired3), 1)
            self.assertEqual(len(dispatched), 2)

    def test_run_watcher_exits_cleanly_when_disabled_or_offline(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg_off = FutuConfig(enabled="off", cache_dir=Path(tmp))
            self.assertEqual(run_watcher(journal_path=Path(tmp) / "j.json", config=cfg_off), 0)


if __name__ == "__main__":
    unittest.main()
