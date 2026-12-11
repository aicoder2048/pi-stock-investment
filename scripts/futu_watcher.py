#!/usr/bin/env python3
"""
futu_watcher.py — Event-driven, zero-token real-time quote watcher via Futu OpenD.

Reads open entries from `journal/decisions.json` that contain price or percentage-change
trigger conditions, subscribes to real-time quote pushes via `StockQuoteHandlerBase`
when OpenD is online, enforces a per-symbol cooldown window (default: 4 hours), and
invokes `just review <SYMBOL> --context "Futu Watcher 触发条件: <详情>"` on breach.

Strictly read-only. Exits cleanly when OpenD is offline or `futu-api` is not installed.
"""

from __future__ import annotations

import argparse
import json
import logging
import signal
import subprocess
import sys
import time
from dataclasses import dataclass
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any, Callable

SCRIPT_DIR = Path(__file__).resolve().parent
ROOT_DIR = SCRIPT_DIR.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from scripts.futu_client import (  # noqa: E402
    FutuConfig,
    FutuQuoteSession,
    _atomic_write_json,
    _df_to_records,
    _import_futu,
    is_futu_installed,
    probe_capabilities,
)
from scripts.market_provider import normalize_symbol  # noqa: E402

logger = logging.getLogger("futu_watcher")

DEFAULT_JOURNAL_PATH = ROOT_DIR / "journal" / "decisions.json"
DEFAULT_COOLDOWN_SECONDS = 4 * 3600  # 4 hours per spec 3.4


@dataclass
class WatchItem:
    entry_id: int
    symbol: str  # Journal symbol (e.g. NVDA, 0700.HK)
    futu_code: str  # Futu subscription code (e.g. US.NVDA, HK.00700)
    trigger_text: str
    trigger_label: str | None
    conditions: list[dict[str, Any]]
    expires: str


def _compare(op: str, lhs: float | str, rhs: float | str) -> bool:
    if op == ">":
        return lhs > rhs  # type: ignore[operator]
    if op == ">=":
        return lhs >= rhs  # type: ignore[operator]
    if op == "<":
        return lhs < rhs  # type: ignore[operator]
    if op == "<=":
        return lhs <= rhs  # type: ignore[operator]
    return False


def load_open_watch_items(
    journal_path: Path,
    *,
    today: date | None = None,
) -> list[WatchItem]:
    """
    Read `journal/decisions.json` and return all open, non-expired triggers
    that have at least one price (`close`) or percentage-change (`change_pct`) condition.
    """
    if not journal_path.is_file():
        return []
    try:
        entries = json.loads(journal_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        logger.warning("Failed to parse journal %s: %s", journal_path, exc)
        return []

    if not isinstance(entries, list):
        return []

    today_str = (today or datetime.now(timezone.utc).date()).isoformat()
    items: list[WatchItem] = []

    for entry in entries:
        if not isinstance(entry, dict):
            continue
        if str(entry.get("status", "")).lower() != "open":
            continue
        expires = str(entry.get("expires", "")).strip()
        if expires and expires < today_str:
            continue

        entry_id = int(entry.get("id", 0))
        entry_sym = str(entry.get("symbol", "")).strip()
        if not entry_sym:
            continue

        for trig in entry.get("triggers", []):
            if not isinstance(trig, dict):
                continue
            conds = trig.get("all")
            if not isinstance(conds, list) or not conds:
                continue

            # Must contain at least one price or pct-change condition
            price_conds = [
                c for c in conds
                if isinstance(c, dict) and c.get("kind") in ("close", "price", "change_pct")
            ]
            if not price_conds:
                continue

            # Determine primary watched symbol from the price condition
            watched_sym = str(price_conds[0].get("symbol") or entry_sym).strip()
            try:
                inst = normalize_symbol(watched_sym)
            except ValueError:
                continue
            if not inst.futu_code:
                continue

            items.append(
                WatchItem(
                    entry_id=entry_id,
                    symbol=entry_sym.upper(),
                    futu_code=inst.futu_code,
                    trigger_text=str(trig.get("text", "")).strip(),
                    trigger_label=trig.get("label"),
                    conditions=conds,
                    expires=expires,
                )
            )

    return items


class CooldownTracker:
    """Tracks per-symbol trigger cooldown timestamps with optional JSON persistence."""

    def __init__(self, cooldown_seconds: float = DEFAULT_COOLDOWN_SECONDS, state_path: Path | None = None) -> None:
        self.cooldown_seconds = max(0.0, float(cooldown_seconds))
        self.state_path = state_path
        self._last_fired: dict[str, float] = {}
        self._load()

    def _load(self) -> None:
        if self.state_path is None or not self.state_path.is_file():
            return
        try:
            raw = json.loads(self.state_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                self._last_fired = {str(k).upper(): float(v) for k, v in raw.items()}
        except (OSError, ValueError, TypeError):
            self._last_fired = {}

    def _save(self) -> None:
        if self.state_path is None:
            return
        try:
            _atomic_write_json(self.state_path, self._last_fired)
        except OSError as exc:
            logger.debug("Failed to persist watcher cooldown state: %s", exc)

    def in_cooldown(self, symbol: str, now: float | None = None) -> bool:
        ts = self._last_fired.get(symbol.upper())
        if ts is None:
            return False
        current = time.time() if now is None else now
        return (current - ts) < self.cooldown_seconds

    def mark_fired(self, symbol: str, now: float | None = None) -> None:
        current = time.time() if now is None else now
        self._last_fired[symbol.upper()] = current
        self._save()


def default_review_runner(cmd: list[str]) -> int:
    """Spawn `just review ...` as a child process."""
    proc = subprocess.Popen(cmd, cwd=str(ROOT_DIR))
    return proc.pid


class WatchEngine:
    """Pure evaluation & dispatch engine decoupled from OpenD SDK callbacks for easy testing."""

    def __init__(
        self,
        items: list[WatchItem],
        *,
        cooldown: CooldownTracker | None = None,
        runner: Callable[[list[str]], Any] = default_review_runner,
        dry_run: bool = False,
    ) -> None:
        self.items = items
        self.cooldown = cooldown or CooldownTracker()
        self.runner = runner
        self.dry_run = dry_run
        self._by_futu_code: dict[str, list[WatchItem]] = {}
        for item in items:
            self._by_futu_code.setdefault(item.futu_code.upper(), []).append(item)

    @property
    def subscribed_codes(self) -> list[str]:
        return sorted(self._by_futu_code.keys())

    def evaluate_item(
        self,
        item: WatchItem,
        *,
        last_price: float,
        prev_close: float | None = None,
        today_str: str | None = None,
    ) -> bool:
        today_s = today_str or datetime.now(timezone.utc).date().isoformat()
        pct_change = (
            ((last_price - prev_close) / prev_close) * 100.0
            if (prev_close is not None and prev_close > 0)
            else None
        )

        for cond in item.conditions:
            kind = cond.get("kind")
            op = str(cond.get("op", ""))
            val = cond.get("value")
            if kind == "date":
                if not _compare(op, today_s, str(val)):
                    return False
            elif kind in ("close", "price"):
                if not _compare(op, float(last_price), float(val)):
                    return False
            elif kind == "change_pct":
                if pct_change is None or not _compare(op, float(pct_change), float(val)):
                    return False
            else:
                return False
        return True

    def on_quote_tick(
        self,
        futu_code: str,
        last_price: float,
        *,
        prev_close: float | None = None,
        now: float | None = None,
        today_str: str | None = None,
    ) -> list[dict[str, Any]]:
        """Process a real-time quote tick; returns a list of triggered events."""
        code_key = futu_code.strip().upper()
        matched_items = self._by_futu_code.get(code_key, [])
        fired: list[dict[str, Any]] = []

        for item in matched_items:
            if not self.evaluate_item(
                item,
                last_price=last_price,
                prev_close=prev_close,
                today_str=today_str,
            ):
                continue

            if self.cooldown.in_cooldown(item.symbol, now=now):
                logger.debug("Skipping %s (in cooldown window)", item.symbol)
                continue

            self.cooldown.mark_fired(item.symbol, now=now)
            detail = (
                f"#{item.entry_id} {item.trigger_text}"
                + (f" ({item.trigger_label})" if item.trigger_label else "")
                + f" | 实时价 {last_price}"
            )
            context = f"Futu Watcher 触发条件: {detail}"
            cmd = ["just", "review", item.symbol, "--context", context]

            if not self.dry_run:
                self.runner(cmd)

            fired.append(
                {
                    "entry_id": item.entry_id,
                    "symbol": item.symbol,
                    "futu_code": code_key,
                    "price": last_price,
                    "detail": detail,
                    "command": cmd,
                    "dry_run": self.dry_run,
                }
            )

        return fired


def run_watcher(
    *,
    journal_path: Path = DEFAULT_JOURNAL_PATH,
    cooldown_hours: float = 4.0,
    dry_run: bool = False,
    config: FutuConfig | None = None,
) -> int:
    """Start the OpenD push watcher loop. Exits cleanly when OpenD is offline."""
    cfg = config or FutuConfig.from_env()
    if cfg.enabled == "off":
        print("FUTU_ENABLED=off，Futu Watcher 未启动。")
        return 0

    caps = probe_capabilities(config=cfg)
    if not caps.connected:
        print(f"Futu OpenD ({cfg.host}:{cfg.port}) 未连接，Futu Watcher 不启动。")
        return 0

    futu = _import_futu()
    if futu is None:
        print("未安装 futu-api（可选依赖），Futu Watcher 不启动。")
        return 0

    items = load_open_watch_items(journal_path)
    if not items:
        print(f"决议台账 ({journal_path}) 中暂无未关闭的价格触发条件，无需订阅。")
        return 0

    cooldown = CooldownTracker(
        cooldown_seconds=cooldown_hours * 3600.0,
        state_path=cfg.cache_dir / "futu_watcher_cooldown.json",
    )
    engine = WatchEngine(items, cooldown=cooldown, dry_run=dry_run)
    codes = engine.subscribed_codes

    class _PushHandler(futu.StockQuoteHandlerBase):  # type: ignore[misc]
        def on_recv_rsp(self, rsp_pb: Any) -> tuple[int, Any]:
            ret, data = super().on_recv_rsp(rsp_pb)
            if ret != futu.RET_OK:
                logger.debug("Quote push error: %s", data)
                return ret, data
            for row in _df_to_records(data):
                code = str(row.get("code", "")).strip()
                last_price = row.get("last_price")
                prev_close = row.get("prev_close_price")
                if not code or last_price is None:
                    continue
                try:
                    events = engine.on_quote_tick(
                        code,
                        float(last_price),
                        prev_close=float(prev_close) if prev_close is not None else None,
                    )
                    for ev in events:
                        tag = "[DRY-RUN] " if ev["dry_run"] else ""
                        print(f"{tag}🔔 触发复查 {ev['symbol']}: {ev['detail']}")
                except Exception as exc:
                    logger.warning("Error handling quote tick for %s: %s", code, exc)
            return ret, data

    stop_requested = False

    def _handle_signal(_signum: int, _frame: Any) -> None:
        nonlocal stop_requested
        stop_requested = True

    signal.signal(signal.SIGINT, _handle_signal)
    signal.signal(signal.SIGTERM, _handle_signal)

    with FutuQuoteSession(host=cfg.host, port=cfg.port) as session:
        session.raw.set_handler(_PushHandler())
        ret, err = session.raw.subscribe(codes, [futu.SubType.QUOTE], subscribe_push=True)
        if ret != futu.RET_OK:
            print(f"❌ OpenD 订阅失败: {err}", file=sys.stderr)
            return 1

        print(
            f"✅ Futu Watcher 已启动（0 Token 盯盘）：订阅 {len(codes)} 个标的 {codes}，"
            f"冷却窗口 {cooldown_hours:g} 小时（Ctrl+C 退出）"
        )
        while not stop_requested:
            time.sleep(1.0)

    print("Futu Watcher 已安全停止。")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Event-driven Futu OpenD quote watcher (read-only)")
    parser.add_argument("--journal", type=Path, default=DEFAULT_JOURNAL_PATH, help="Journal JSON path")
    parser.add_argument("--cooldown-hours", type=float, default=4.0, help="Cooldown window in hours (default: 4)")
    parser.add_argument("--dry-run", action="store_true", help="Print triggers without invoking `just review`")
    parser.add_argument("--debug", action="store_true", help="Enable debug logging")
    args = parser.parse_args(argv)

    logging.basicConfig(
        level=logging.DEBUG if args.debug else logging.WARNING,
        format="%(levelname)s %(name)s: %(message)s",
    )
    return run_watcher(
        journal_path=args.journal,
        cooldown_hours=args.cooldown_hours,
        dry_run=args.dry_run,
    )


if __name__ == "__main__":
    sys.exit(main())
