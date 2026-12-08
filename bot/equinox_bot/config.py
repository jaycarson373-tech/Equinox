"""Settings, all from environment variables. Keys are only ever read from the environment.

The profit split comes from config/treasury.json (`profitSplit.buybackBurnPct`), the same file the site
and the scripts read. EQX_BURN_PCT may restate it but can't disagree with it.
"""
from __future__ import annotations

import json
import os
from dataclasses import dataclass
from pathlib import Path

BOT_DIR = Path(__file__).resolve().parents[1]
TREASURY_JSON = BOT_DIR.parent / "config" / "treasury.json"


def load_treasury(path: str | os.PathLike | None = None) -> dict:
    """config/treasury.json, or {} when it isn't there (e.g. a container built without it)."""
    p = Path(path or os.environ.get("EQX_TREASURY_PATH") or TREASURY_JSON)
    try:
        return json.loads(p.read_text())
    except (OSError, ValueError):
        return {}


def _f(name: str, default: float) -> float:
    v = os.environ.get(name)
    return float(v) if v not in (None, "") else default


def _i(name: str, default: int) -> int:
    v = os.environ.get(name)
    return int(v) if v not in (None, "") else default


def _s(name: str, default: str = "") -> str:
    v = os.environ.get(name, "").strip()
    return v or default


@dataclass
class Config:
    live: bool = False                     # EQX_MODE=live to trade real money; anything else is paper
    chain: str = "elysium"                 # EQX_CHAIN: elysium (this branch: Montra + Relay) or solana (main: pump.fun)
    loop_seconds: int = 60

    # strategy
    max_pairs: int = 5
    min_gap_apr: float = 15.0              # open a pair only above this funding gap (% a year)
    exit_gap_apr: float = 3.0              # close when the smoothed gap in our direction falls below this
    exit_confirm: int = 3                  # ...for this many checks in a row
    exit_confirm_minutes: float = 120.0    # ...and for at least this long (two hourly fundings)
    funding_smooth_hours: float = 8.0      # funding is averaged over about this many hours
    min_history_minutes: float = 60.0      # a market needs this much funding history before it can open
    stray_confirm: int = 2                 # a leg without a partner is closed after this many checks
    min_liquidity_usd: float = 250_000.0   # smaller venue's open interest
    max_oi_share: float = 0.02             # never be more than 2% of the smaller venue's open interest
    max_pair_usd: float = 25_000.0         # notional per leg
    min_order_usd: float = 25.0
    leverage: int = 3                      # per leg, on both venues
    utilization: float = 0.6               # share of (equity x leverage) the book may use
    hold_days: float = 7.0                 # entry must pay for its costs within this many days
    hl_taker_bps: float = 9.0              # xyz taker fee (HIP-3 deployer fee included)
    lighter_taker_bps: float = 0.0
    spread_bps: float = 4.0                # assumed cost of crossing both books, per side
    slippage_bps: float = 30.0             # limit for IOC orders
    rebalance_drift: float = 0.05          # trim when legs differ by more than 5%
    liq_buffer: float = 0.15               # de-risk when a leg is within 15% of liquidation

    # profit: what share of profit is burned (the rest compounds), and when a distribution is due
    burn_pct: float = 70.0                 # from config/treasury.json when it's there
    distribute_min_usd: float = 50.0
    profit_every: int = 3600               # log the profit status this often
    initial_capital_usd: float = 0.0       # live: capital before any recorded deposit (else treasury.json depositedUsd)

    # operations
    low_margin_leverage: float = 3.6       # alert when a venue's notional / equity goes above this
    kill: bool = False                     # EQX_KILL=1: same as the STOP file
    alert_webhook_url: str = ""
    status_port: int = 0                   # serve status.json over HTTP on this port (0 = off)
    deposits_url: str = ""                 # the site's /api/deposits: routed fees, read from chain (live only)
    deposits_every: int = 300              # read it this often (seconds), and always before the hourly profit check

    # files
    state_path: str = str(BOT_DIR / "state.json")
    stop_path: str = str(BOT_DIR / "STOP")
    journal_path: str = ""                 # default: journal.jsonl next to the state file
    status_path: str = ""                  # default: status.json next to the state file

    @classmethod
    def from_env(cls) -> "Config":
        c = cls()
        c.live = _s("EQX_MODE", "paper").lower() == "live"
        c.chain = _s("EQX_CHAIN", c.chain).lower()
        if c.chain not in ("elysium", "solana"):
            raise ValueError("EQX_CHAIN must be elysium or solana")
        c.loop_seconds = _i("EQX_LOOP_SECONDS", c.loop_seconds)
        c.max_pairs = _i("EQX_MAX_PAIRS", c.max_pairs)
        c.min_gap_apr = _f("EQX_MIN_GAP_APR", c.min_gap_apr)
        c.exit_gap_apr = _f("EQX_EXIT_GAP_APR", c.exit_gap_apr)
        c.exit_confirm = _i("EQX_EXIT_CONFIRM", c.exit_confirm)
        c.exit_confirm_minutes = _f("EQX_EXIT_CONFIRM_MINUTES", c.exit_confirm_minutes)
        c.funding_smooth_hours = _f("EQX_FUNDING_SMOOTH_HOURS", c.funding_smooth_hours)
        c.min_history_minutes = _f("EQX_MIN_HISTORY_MINUTES", c.min_history_minutes)
        c.stray_confirm = _i("EQX_STRAY_CONFIRM", c.stray_confirm)
        c.min_liquidity_usd = _f("EQX_MIN_LIQUIDITY_USD", c.min_liquidity_usd)
        c.max_oi_share = _f("EQX_MAX_OI_SHARE", c.max_oi_share)
        c.max_pair_usd = _f("EQX_MAX_PAIR_USD", c.max_pair_usd)
        c.min_order_usd = _f("EQX_MIN_ORDER_USD", c.min_order_usd)
        c.leverage = _i("EQX_LEVERAGE", c.leverage)
        c.utilization = _f("EQX_UTILIZATION", c.utilization)
        c.hold_days = _f("EQX_HOLD_DAYS", c.hold_days)
        c.hl_taker_bps = _f("EQX_HL_TAKER_BPS", c.hl_taker_bps)
        c.lighter_taker_bps = _f("EQX_LIGHTER_TAKER_BPS", c.lighter_taker_bps)
        c.spread_bps = _f("EQX_SPREAD_BPS", c.spread_bps)
        c.slippage_bps = _f("EQX_SLIPPAGE_BPS", c.slippage_bps)
        c.rebalance_drift = _f("EQX_REBALANCE_DRIFT", c.rebalance_drift)
        c.liq_buffer = _f("EQX_LIQ_BUFFER", c.liq_buffer)
        split = (load_treasury().get("profitSplit") or {}).get("buybackBurnPct")
        if split is not None:
            c.burn_pct = float(split)
        env_burn = _f("EQX_BURN_PCT", c.burn_pct)
        if split is not None and env_burn != c.burn_pct:
            raise ValueError(f"EQX_BURN_PCT={env_burn:g} disagrees with config/treasury.json "
                             f"profitSplit.buybackBurnPct={c.burn_pct:g}; change the JSON (the site shows it)")
        c.burn_pct = env_burn
        c.distribute_min_usd = _f("EQX_DISTRIBUTE_MIN_USD", c.distribute_min_usd)
        c.profit_every = _i("EQX_PROFIT_EVERY", c.profit_every)
        c.initial_capital_usd = _f("EQX_INITIAL_CAPITAL_USD", c.initial_capital_usd)
        c.low_margin_leverage = _f("EQX_LOW_MARGIN_LEVERAGE", c.leverage * 1.2)
        c.kill = _s("EQX_KILL").lower() in ("1", "true", "yes", "on")
        c.alert_webhook_url = _s("ALERT_WEBHOOK_URL")
        c.status_port = _i("EQX_STATUS_PORT", _i("PORT", 0))
        c.deposits_url = _s("EQX_DEPOSITS_URL")
        c.deposits_every = _i("EQX_DEPOSITS_EVERY", c.deposits_every)
        # "{mode}" in a path becomes paper or live, so flipping EQX_MODE starts the live ledger in its own files
        mode = "live" if c.live else "paper"
        c.state_path = _s("EQX_STATE_PATH", c.state_path).replace("{mode}", mode)
        c.stop_path = _s("EQX_STOP_PATH", c.stop_path).replace("{mode}", mode)
        c.journal_path = _s("EQX_JOURNAL_PATH", c.journal_path).replace("{mode}", mode)
        c.status_path = _s("EQX_STATUS_PATH", c.status_path).replace("{mode}", mode)
        if c.leverage < 1 or c.leverage > 10:
            raise ValueError("EQX_LEVERAGE must be 1..10")
        if not 0 <= c.burn_pct <= 100:
            raise ValueError("EQX_BURN_PCT must be 0..100")
        if c.exit_gap_apr >= c.min_gap_apr:
            raise ValueError("EQX_EXIT_GAP_APR must be below EQX_MIN_GAP_APR")
        if c.stray_confirm < 1 or c.exit_confirm < 1:
            raise ValueError("EQX_STRAY_CONFIRM and EQX_EXIT_CONFIRM must be at least 1")
        return c

    def _beside_state(self, explicit: str, name: str) -> str:
        return explicit or os.path.join(os.path.dirname(self.state_path) or ".", name)

    @property
    def journal(self) -> str:
        return self._beside_state(self.journal_path, "journal.jsonl")

    @property
    def status_file(self) -> str:
        return self._beside_state(self.status_path, "status.json")

    def round_trip_cost_bps(self) -> float:
        """Open and later close both legs: fees on both venues plus crossing the spread."""
        return 2 * (self.hl_taker_bps + self.lighter_taker_bps + 2 * self.spread_bps)
