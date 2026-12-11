#!/usr/bin/env python3
"""
futu_client.py — Read-only, permission-aware, quota-guarded Futu OpenD client.

Strict read-only boundary: only quote and account/position query APIs are used.
Order placement, modification, cancellation, and trade unlock are intentionally absent.

`futu-api` is an optional dependency loaded lazily so the project runs cleanly
without it installed or without a local OpenD daemon running.
"""

from __future__ import annotations

import argparse
import dataclasses
import hashlib
import json
import logging
import os
import socket
import sys
import tempfile
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable

logger = logging.getLogger("futu_client")

ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_CACHE_DIR = ROOT_DIR / ".cache"
CAPABILITIES_TTL_SECONDS = 600  # 10 minutes
DEFAULT_SNAPSHOT_TTL_SECONDS = 30
DEFAULT_ACCOUNT_TTL_SECONDS = 60
TCP_PROBE_TIMEOUT_SECONDS = 1.0


def _import_futu() -> Any | None:
    """Lazy import of `futu` so missing optional dependency or init error never crashes."""
    try:
        import futu  # type: ignore[import-not-found]

        # Silence futu-api's noisy stdout connection logs so CLI --json output stays clean
        try:
            from futu.common import ft_logger  # type: ignore[import-not-found]

            ft_logger.logger.console_level = logging.CRITICAL
            for h in getattr(ft_logger.logger, "_logger", None).handlers if getattr(ft_logger.logger, "_logger", None) else []:
                if isinstance(h, logging.StreamHandler) and not isinstance(h, logging.FileHandler):
                    h.setLevel(logging.CRITICAL)
        except Exception:
            pass

        return futu
    except (ImportError, OSError) as exc:
        logger.debug("futu-api unavailable: %s", exc)
        return None


def is_futu_installed() -> bool:
    """Return True if optional `futu-api` package is importable."""
    return _import_futu() is not None


def _load_dotenv_file(env_path: Path) -> dict[str, str]:
    """Minimal .env parser (no external dependencies); does not overwrite os.environ."""
    parsed: dict[str, str] = {}
    if not env_path.is_file():
        return parsed
    try:
        for raw_line in env_path.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, val = line.partition("=")
            key = key.strip()
            val = val.strip()
            if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
                val = val[1:-1]
            else:
                # Strip inline comments preceded by whitespace
                if " #" in val:
                    val = val.split(" #", 1)[0].strip()
            if key:
                parsed[key] = val
    except OSError as exc:
        logger.debug("Failed to read %s: %s", env_path, exc)
    return parsed


def _get_env(key: str, default: str, dotenv: dict[str, str]) -> str:
    val = os.environ.get(key)
    if val is not None and val != "":
        return val
    return dotenv.get(key, default)


@dataclass(frozen=True)
class FutuConfig:
    enabled: str = "auto"  # "auto" | "on" | "off"
    host: str = "127.0.0.1"
    port: int = 11111
    trd_env: str = "REAL"  # "REAL" | "SIMULATE"
    acc_ids: tuple[str, ...] = ()
    kline_quota_min: int = 20
    cache_dir: Path = DEFAULT_CACHE_DIR

    @classmethod
    def from_env(
        cls,
        env_file: Path | None = None,
        cache_dir: Path | None = None,
    ) -> "FutuConfig":
        dotenv = _load_dotenv_file(env_file or (ROOT_DIR / ".env"))
        enabled = _get_env("FUTU_ENABLED", "auto", dotenv).strip().lower()
        if enabled not in ("auto", "on", "off"):
            enabled = "auto"
        host = _get_env("FUTU_HOST", "127.0.0.1", dotenv).strip() or "127.0.0.1"
        try:
            port = int(_get_env("FUTU_PORT", "11111", dotenv).strip())
        except ValueError:
            port = 11111
        trd_env = _get_env("FUTU_TRD_ENV", "REAL", dotenv).strip().upper()
        if trd_env not in ("REAL", "SIMULATE"):
            trd_env = "REAL"
        raw_ids = _get_env("FUTU_ACC_IDS", "", dotenv).strip()
        acc_ids = tuple(x.strip() for x in raw_ids.split(",") if x.strip())
        try:
            kline_quota_min = int(_get_env("FUTU_KLINE_QUOTA_MIN", "20", dotenv).strip())
        except ValueError:
            kline_quota_min = 20
        return cls(
            enabled=enabled,
            host=host,
            port=port,
            trd_env=trd_env,
            acc_ids=acc_ids,
            kline_quota_min=max(0, kline_quota_min),
            cache_dir=cache_dir or DEFAULT_CACHE_DIR,
        )


def _atomic_write_json(path: Path, payload: Any) -> None:
    """Atomically write JSON to `path` via a temp file + os.replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _parse_iso_utc(ts: str) -> float | None:
    try:
        if ts.endswith("Z"):
            ts = ts[:-1] + "+00:00"
        return datetime.fromisoformat(ts).timestamp()
    except (ValueError, TypeError):
        return None


def _normalize_quote_right(value: Any) -> str:
    """Normalize Futu quote right strings into 'NONE', 'LV1', 'LV2', 'BMP', 'SF', etc."""
    if value is None:
        return "NONE"
    text = str(value).strip().upper()
    if text in ("", "NO", "NONE", "N/A", "NULL", "NAN", "0"):
        return "NONE"
    return text


def _df_to_records(data: Any) -> list[dict[str, Any]]:
    """Convert a pandas DataFrame or list of dicts to a plain list[dict]."""
    if data is None:
        return []
    if isinstance(data, list):
        return [dict(row) if isinstance(row, dict) else row for row in data]
    if hasattr(data, "to_dict"):
        try:
            return data.to_dict(orient="records")
        except TypeError:
            return list(data.to_dict())
    if isinstance(data, dict):
        return [data]
    return []


# ============================================================================
# Concurrent short-term RPC file cache (.cache/futu_rpc/)
# ============================================================================


class FutuRpcCache:
    """Lightweight file-based RPC cache safe across concurrent processes."""

    def __init__(self, cache_dir: Path | None = None) -> None:
        base = cache_dir or DEFAULT_CACHE_DIR
        self.rpc_dir = base / "futu_rpc"

    def _entry_path(self, key: str) -> Path:
        digest = hashlib.sha256(key.encode("utf-8")).hexdigest()[:32]
        return self.rpc_dir / f"{digest}.json"

    def make_key(self, method: str, params: Any = None) -> str:
        serialized = json.dumps(params, sort_keys=True, ensure_ascii=False, default=str)
        return f"{method}:{serialized}"

    def get(self, key: str, ttl_seconds: float, now: float | None = None) -> tuple[bool, Any]:
        path = self._entry_path(key)
        if not path.is_file():
            return False, None
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
            stored_at = float(payload["stored_at"])
            current = time.time() if now is None else now
            if current - stored_at <= ttl_seconds:
                return True, payload.get("data")
        except (OSError, ValueError, KeyError, TypeError):
            return False, None
        return False, None

    def set(self, key: str, data: Any, now: float | None = None) -> None:
        path = self._entry_path(key)
        payload = {
            "key": key,
            "stored_at": time.time() if now is None else now,
            "data": data,
        }
        try:
            _atomic_write_json(path, payload)
        except OSError as exc:
            logger.debug("Failed to write RPC cache %s: %s", path, exc)

    def get_or_fetch(
        self,
        method: str,
        params: Any,
        ttl_seconds: float,
        fetcher: Callable[[], Any],
        now: float | None = None,
    ) -> Any:
        key = self.make_key(method, params)
        hit, cached = self.get(key, ttl_seconds=ttl_seconds, now=now)
        if hit:
            return cached
        result = fetcher()
        self.set(key, result, now=now)
        return result


# ============================================================================
# Context managers for Futu OpenD sessions (strictly read-only)
# ============================================================================


class FutuUnavailableError(RuntimeError):
    """Raised when futu-api is not installed or OpenD cannot be reached."""


class FutuQuoteSession:
    """Context manager around `futu.OpenQuoteContext` ensuring guaranteed close()."""

    def __init__(
        self,
        host: str = "127.0.0.1",
        port: int = 11111,
        *,
        ctx_factory: Callable[..., Any] | None = None,
        rpc_cache: FutuRpcCache | None = None,
    ) -> None:
        self.host = host
        self.port = port
        self._ctx_factory = ctx_factory
        self._ctx: Any = None
        self.rpc_cache = rpc_cache or FutuRpcCache()

    def __enter__(self) -> "FutuQuoteSession":
        if self._ctx_factory is not None:
            self._ctx = self._ctx_factory(host=self.host, port=self.port)
        else:
            futu = _import_futu()
            if futu is None:
                raise FutuUnavailableError("futu-api is not installed")
            self._ctx = futu.OpenQuoteContext(host=self.host, port=self.port)
        return self

    def __exit__(self, exc_type: Any, exc_val: Any, exc_tb: Any) -> None:
        if self._ctx is not None:
            try:
                self._ctx.close()
            except Exception as exc:
                logger.debug("Error closing FutuQuoteSession: %s", exc)
            finally:
                self._ctx = None

    @property
    def raw(self) -> Any:
        if self._ctx is None:
            raise RuntimeError("FutuQuoteSession must be used inside a `with` block")
        return self._ctx

    def get_market_snapshot(
        self,
        code_list: list[str],
        *,
        ttl_seconds: float = DEFAULT_SNAPSHOT_TTL_SECONDS,
        use_cache: bool = True,
    ) -> list[dict[str, Any]]:
        """Read-only market snapshot with optional short-term RPC cache."""
        codes = sorted({c.strip() for c in code_list if c and c.strip()})
        if not codes:
            return []

        def _fetch() -> list[dict[str, Any]]:
            ret, data = self.raw.get_market_snapshot(codes)
            if ret != 0:
                raise RuntimeError(f"get_market_snapshot failed: {data}")
            return _df_to_records(data)

        if use_cache:
            return self.rpc_cache.get_or_fetch(
                "get_market_snapshot",
                {"host": self.host, "port": self.port, "codes": codes},
                ttl_seconds=ttl_seconds,
                fetcher=_fetch,
            )
        return _fetch()


class FutuTradeSession:
    """Read-only context manager around `futu.OpenSecTradeContext` ensuring guaranteed close()."""

    def __init__(
        self,
        host: str = "127.0.0.1",
        port: int = 11111,
        *,
        filter_trdmarket: Any = None,
        security_firm: Any = None,
        ctx_factory: Callable[..., Any] | None = None,
        rpc_cache: FutuRpcCache | None = None,
    ) -> None:
        self.host = host
        self.port = port
        self.filter_trdmarket = filter_trdmarket
        self.security_firm = security_firm
        self._ctx_factory = ctx_factory
        self._ctx: Any = None
        self.rpc_cache = rpc_cache or FutuRpcCache()

    def __enter__(self) -> "FutuTradeSession":
        kwargs: dict[str, Any] = {"host": self.host, "port": self.port}
        if self.filter_trdmarket is not None:
            kwargs["filter_trdmarket"] = self.filter_trdmarket
        if self.security_firm is not None:
            kwargs["security_firm"] = self.security_firm

        if self._ctx_factory is not None:
            self._ctx = self._ctx_factory(**kwargs)
        else:
            futu = _import_futu()
            if futu is None:
                raise FutuUnavailableError("futu-api is not installed")
            if "filter_trdmarket" not in kwargs and hasattr(futu, "TrdMarket"):
                kwargs["filter_trdmarket"] = futu.TrdMarket.NONE
            self._ctx = futu.OpenSecTradeContext(**kwargs)
        return self

    def __exit__(self, exc_type: Any, exc_val: Any, exc_tb: Any) -> None:
        if self._ctx is not None:
            try:
                self._ctx.close()
            except Exception as exc:
                logger.debug("Error closing FutuTradeSession: %s", exc)
            finally:
                self._ctx = None

    @property
    def raw(self) -> Any:
        if self._ctx is None:
            raise RuntimeError("FutuTradeSession must be used inside a `with` block")
        return self._ctx

    def get_acc_list(self) -> list[dict[str, Any]]:
        ret, data = self.raw.get_acc_list()
        if ret != 0:
            raise RuntimeError(f"get_acc_list failed: {data}")
        return _df_to_records(data)

    def accinfo_query(
        self,
        *,
        trd_env: Any,
        acc_id: int = 0,
        acc_index: int = 0,
        currency: Any = None,
        ttl_seconds: float = DEFAULT_ACCOUNT_TTL_SECONDS,
        use_cache: bool = True,
    ) -> list[dict[str, Any]]:
        """Read-only account info query with optional short-term RPC cache."""
        kwargs: dict[str, Any] = {"trd_env": trd_env, "acc_id": acc_id, "acc_index": acc_index}
        if currency is not None:
            kwargs["currency"] = currency

        def _fetch() -> list[dict[str, Any]]:
            ret, data = self.raw.accinfo_query(**kwargs)
            if ret != 0:
                raise RuntimeError(f"accinfo_query failed: {data}")
            return _df_to_records(data)

        if use_cache:
            return self.rpc_cache.get_or_fetch(
                "accinfo_query",
                {
                    "host": self.host,
                    "port": self.port,
                    "trd_env": str(trd_env),
                    "acc_id": acc_id,
                    "acc_index": acc_index,
                    "currency": str(currency) if currency is not None else None,
                },
                ttl_seconds=ttl_seconds,
                fetcher=_fetch,
            )
        return _fetch()

    def position_list_query(
        self,
        *,
        trd_env: Any,
        acc_id: int = 0,
        acc_index: int = 0,
        ttl_seconds: float = DEFAULT_ACCOUNT_TTL_SECONDS,
        use_cache: bool = True,
    ) -> list[dict[str, Any]]:
        """Read-only position list query with optional short-term RPC cache."""

        def _fetch() -> list[dict[str, Any]]:
            ret, data = self.raw.position_list_query(
                trd_env=trd_env,
                acc_id=acc_id,
                acc_index=acc_index,
            )
            if ret != 0:
                raise RuntimeError(f"position_list_query failed: {data}")
            return _df_to_records(data)

        if use_cache:
            return self.rpc_cache.get_or_fetch(
                "position_list_query",
                {
                    "host": self.host,
                    "port": self.port,
                    "trd_env": str(trd_env),
                    "acc_id": acc_id,
                    "acc_index": acc_index,
                },
                ttl_seconds=ttl_seconds,
                fetcher=_fetch,
            )
        return _fetch()


# ============================================================================
# Capability probing (.cache/futu_capabilities.json)
# ============================================================================


@dataclass
class FutuCapabilities:
    connected: bool
    host: str = "127.0.0.1"
    port: int = 11111
    hk_quote_right: str = "NONE"
    us_quote_right: str = "NONE"
    cn_quote_right: str = "NONE"
    crypto_enabled: bool = False
    history_kl_quota_remaining: int = 0
    sub_quota_remaining: int = 0
    checked_at: str = field(default_factory=_utc_now_iso)

    def to_dict(self) -> dict[str, Any]:
        return dataclasses.asdict(self)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "FutuCapabilities":
        return cls(
            connected=bool(data.get("connected", False)),
            host=str(data.get("host", "127.0.0.1")),
            port=int(data.get("port", 11111)),
            hk_quote_right=_normalize_quote_right(data.get("hk_quote_right", "NONE")),
            us_quote_right=_normalize_quote_right(data.get("us_quote_right", "NONE")),
            cn_quote_right=_normalize_quote_right(data.get("cn_quote_right", "NONE")),
            crypto_enabled=bool(data.get("crypto_enabled", False)),
            history_kl_quota_remaining=int(data.get("history_kl_quota_remaining", 0)),
            sub_quota_remaining=int(data.get("sub_quota_remaining", 0)),
            checked_at=str(data.get("checked_at") or _utc_now_iso()),
        )

    def has_quote_right(self, market: str) -> bool:
        """Check whether real-time quote permission is available for a market."""
        if not self.connected:
            return False
        m = market.strip().upper()
        if m in ("HK", "HK_EQUITY"):
            return self.hk_quote_right != "NONE"
        if m in ("US", "US_EQUITY"):
            return self.us_quote_right != "NONE"
        if m in ("CN", "SH", "SZ", "CN_EQUITY"):
            return self.cn_quote_right != "NONE"
        if m == "CRYPTO":
            return self.crypto_enabled
        if m == "FX":
            return True
        return False


def _tcp_probe(host: str, port: int, timeout: float = TCP_PROBE_TIMEOUT_SECONDS) -> bool:
    """Low-timeout TCP connect check so offline OpenD never blocks the main workflow."""
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def _extract_capabilities_from_ctx(ctx: Any, host: str, port: int) -> FutuCapabilities:
    hk_right = "NONE"
    us_right = "NONE"
    cn_right = "NONE"
    crypto_enabled = False
    kl_remaining = 0
    sub_remaining = 0

    # 1. Quote rights from get_user_info (if supported)
    if hasattr(ctx, "get_user_info"):
        try:
            futu_mod = sys.modules.get("futu")
            flag = getattr(getattr(futu_mod, "UserInfoField", None), "QotRight", None) if futu_mod else None
            ret, data = ctx.get_user_info(flag=flag) if flag is not None else ctx.get_user_info()
            if ret == 0:
                records = _df_to_records(data)
                if records:
                    row = records[0]
                    hk_right = _normalize_quote_right(row.get("hk_qot_right", hk_right))
                    us_right = _normalize_quote_right(row.get("us_qot_right", us_right))
                    cn_right = _normalize_quote_right(row.get("cn_qot_right", cn_right))
                    for crypto_key in ("crypto_qot_right", "hk_crypto_qot_right", "crypto_enabled"):
                        if crypto_key in row:
                            val = row[crypto_key]
                            if isinstance(val, bool):
                                crypto_enabled = val
                            else:
                                crypto_enabled = _normalize_quote_right(val) != "NONE"
                            break
        except Exception as exc:
            logger.debug("get_user_info probe failed: %s", exc)

    # 2. Global state fallback / supplemental check
    if hasattr(ctx, "get_global_state"):
        try:
            ret, state = ctx.get_global_state()
            if ret == 0 and isinstance(state, dict):
                if "hk_qot_right" in state and hk_right == "NONE":
                    hk_right = _normalize_quote_right(state.get("hk_qot_right"))
                if "us_qot_right" in state and us_right == "NONE":
                    us_right = _normalize_quote_right(state.get("us_qot_right"))
                if "cn_qot_right" in state and cn_right == "NONE":
                    cn_right = _normalize_quote_right(state.get("cn_qot_right"))
                if "crypto_enabled" in state and not crypto_enabled:
                    crypto_enabled = bool(state.get("crypto_enabled"))
        except Exception as exc:
            logger.debug("get_global_state probe failed: %s", exc)

    # 3. 7-day history K-line quota
    if hasattr(ctx, "get_history_kl_quota"):
        try:
            ret, quota_data = ctx.get_history_kl_quota(get_detail=False)
            if ret == 0:
                if isinstance(quota_data, (tuple, list)) and len(quota_data) >= 2:
                    kl_remaining = int(quota_data[1])
                elif isinstance(quota_data, dict):
                    kl_remaining = int(quota_data.get("remain_quota", quota_data.get("remain", 0)))
        except Exception as exc:
            logger.debug("get_history_kl_quota probe failed: %s", exc)

    # 4. Subscription quota
    if hasattr(ctx, "query_subscription"):
        try:
            ret, sub_data = ctx.query_subscription(is_all_conn=True)
            if ret == 0 and isinstance(sub_data, dict):
                sub_remaining = int(sub_data.get("remain", 0))
        except Exception as exc:
            logger.debug("query_subscription probe failed: %s", exc)

    return FutuCapabilities(
        connected=True,
        host=host,
        port=port,
        hk_quote_right=hk_right,
        us_quote_right=us_right,
        cn_quote_right=cn_right,
        crypto_enabled=crypto_enabled,
        history_kl_quota_remaining=kl_remaining,
        sub_quota_remaining=sub_remaining,
        checked_at=_utc_now_iso(),
    )


def probe_capabilities(
    force: bool = False,
    *,
    config: FutuConfig | None = None,
    ttl_seconds: float = CAPABILITIES_TTL_SECONDS,
    tcp_probe: Callable[[str, int, float], bool] = _tcp_probe,
    quote_ctx_factory: Callable[..., Any] | None = None,
    now: float | None = None,
) -> FutuCapabilities:
    """
    Probe Futu OpenD connectivity, quote permissions, and quotas.

    Results are cached in `.cache/futu_capabilities.json` (default TTL 10 min).
    Pass `force=True` (e.g. from `/doctor`) to bypass the cache.
    """
    cfg = config or FutuConfig.from_env()
    cache_path = cfg.cache_dir / "futu_capabilities.json"
    current_ts = time.time() if now is None else now

    if cfg.enabled == "off":
        return FutuCapabilities(
            connected=False,
            host=cfg.host,
            port=cfg.port,
            checked_at=_utc_now_iso(),
        )

    if not force and cache_path.is_file():
        try:
            cached_raw = json.loads(cache_path.read_text(encoding="utf-8"))
            cached_caps = FutuCapabilities.from_dict(cached_raw)
            checked_ts = _parse_iso_utc(cached_caps.checked_at)
            if (
                cached_caps.host == cfg.host
                and cached_caps.port == cfg.port
                and checked_ts is not None
                and (current_ts - checked_ts) <= ttl_seconds
            ):
                return cached_caps
        except (OSError, ValueError, TypeError):
            pass

    # Low-timeout TCP check first
    if not tcp_probe(cfg.host, cfg.port, TCP_PROBE_TIMEOUT_SECONDS):
        caps = FutuCapabilities(
            connected=False,
            host=cfg.host,
            port=cfg.port,
            checked_at=_utc_now_iso(),
        )
        try:
            _atomic_write_json(cache_path, caps.to_dict())
        except OSError:
            pass
        return caps

    if quote_ctx_factory is None and not is_futu_installed():
        caps = FutuCapabilities(
            connected=False,
            host=cfg.host,
            port=cfg.port,
            checked_at=_utc_now_iso(),
        )
        try:
            _atomic_write_json(cache_path, caps.to_dict())
        except OSError:
            pass
        return caps

    try:
        with FutuQuoteSession(
            host=cfg.host,
            port=cfg.port,
            ctx_factory=quote_ctx_factory,
            rpc_cache=FutuRpcCache(cfg.cache_dir),
        ) as session:
            caps = _extract_capabilities_from_ctx(session.raw, cfg.host, cfg.port)
    except Exception as exc:
        logger.debug("Futu capability probe failed: %s", exc)
        caps = FutuCapabilities(
            connected=False,
            host=cfg.host,
            port=cfg.port,
            checked_at=_utc_now_iso(),
        )

    try:
        _atomic_write_json(cache_path, caps.to_dict())
    except OSError as exc:
        logger.debug("Failed to persist capabilities cache: %s", exc)

    return caps


# ============================================================================
# Quota protection (QuotaGuard)
# ============================================================================


def _canonical_holding_key(symbol: str) -> str:
    """Normalize symbol variants so held-symbol matching works across Yahoo & Futu codes."""
    s = symbol.strip().upper()
    if s.startswith("HK."):
        code = s[3:].lstrip("0") or "0"
        return f"HK:{code.zfill(5)}"
    if s.endswith(".HK"):
        code = s[:-3].lstrip("0") or "0"
        return f"HK:{code.zfill(5)}"
    if s.isdigit() and len(s) <= 5:
        return f"HK:{s.zfill(5)}"
    if s.startswith("US."):
        return f"US:{s[3:]}"
    if s.startswith("SH."):
        return f"SH:{s[3:]}"
    if s.endswith(".SS"):
        return f"SH:{s[:-3]}"
    if s.startswith("SZ."):
        return f"SZ:{s[3:]}"
    if s.endswith(".SZ"):
        return f"SZ:{s[:-3]}"
    for suffix in ("-USD", "USDT", "USDC"):
        if s.endswith(suffix) and len(s) > len(suffix):
            return f"CRYPTO:{s[:-len(suffix)]}"
    return f"US:{s}"


class QuotaGuard:
    """Protects the 7-day Futu history K-line quota by degrading non-held symbols."""

    def __init__(
        self,
        *,
        quota_min: int | None = None,
        config: FutuConfig | None = None,
    ) -> None:
        cfg = config or FutuConfig.from_env()
        self.quota_min = cfg.kline_quota_min if quota_min is None else max(0, quota_min)

    def evaluate(
        self,
        symbol: str,
        capabilities: FutuCapabilities,
        held_symbols: Iterable[str] = (),
    ) -> tuple[bool, str]:
        """
        Decide whether historical K-line fetching may use Futu OpenD.

        Returns `(allowed, reason)`:
          - `(False, "opend_offline")` if OpenD is disconnected
          - `(True, "quota_ok")` if remaining quota >= quota_min
          - `(True, "held_symbol_priority")` if quota < quota_min but symbol is currently held
          - `(False, "quota_below_threshold")` if quota < quota_min and symbol is not held
        """
        if not capabilities.connected:
            return False, "opend_offline"

        if capabilities.history_kl_quota_remaining >= self.quota_min:
            return True, "quota_ok"

        target_key = _canonical_holding_key(symbol)
        held_keys = {_canonical_holding_key(h) for h in held_symbols if h}
        if target_key in held_keys:
            return True, "held_symbol_priority"

        return False, "quota_below_threshold"

    def allow_history_kline(
        self,
        symbol: str,
        capabilities: FutuCapabilities,
        held_symbols: Iterable[str] = (),
    ) -> bool:
        allowed, _ = self.evaluate(symbol, capabilities, held_symbols)
        return allowed


# ============================================================================
# CLI entry (for scripts/doctor.sh and /doctor)
# ============================================================================


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Futu OpenD capability probe (read-only)")
    parser.add_argument("--probe", action="store_true", help="Probe OpenD connectivity and capabilities")
    parser.add_argument("--force", action="store_true", help="Bypass cached capabilities")
    parser.add_argument("--json", action="store_true", help="Output JSON")
    args = parser.parse_args(argv)

    cfg = FutuConfig.from_env()
    caps = probe_capabilities(force=args.force, config=cfg)

    if args.json or not args.probe:
        out = caps.to_dict()
        out["futu_installed"] = is_futu_installed()
        out["enabled"] = cfg.enabled
        out["kline_quota_min"] = cfg.kline_quota_min
        print(json.dumps(out, ensure_ascii=False, indent=2))
        return 0

    status = "已连接" if caps.connected else "离线 / 未启用"
    print(f"Futu OpenD ({caps.host}:{caps.port}): {status}")
    if caps.connected:
        print(
            f"行情权限: HK={caps.hk_quote_right} | US={caps.us_quote_right} | "
            f"CN={caps.cn_quote_right} | Crypto={'ON' if caps.crypto_enabled else 'OFF'}"
        )
        print(
            f"剩余配额: 7天历史K线={caps.history_kl_quota_remaining} (阈值 {cfg.kline_quota_min}) | "
            f"订阅={caps.sub_quota_remaining}"
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
