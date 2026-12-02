"""Settings, all from environment variables. Keys are only ever read from the environment."""
from __future__ import annotations

import os
from dataclasses import dataclass, field


def _f(name: str, default: float) -> float:
    v = os.environ.get(name)
    return float(v) if v not in (None, "") else default


def _i(name: str, default: int) -> int:
    v = os.environ.get(name)
    return int(v) if v not in (None, "") else default


def _s(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


@dataclass
class Config:
    live: bool = False                     # EQX_MODE=live to trade real money; anything else is paper
    loop_seconds: int = 60

    # strategy
    max_pairs: int = 5
    min_gap_apr: float = 15.0              # open a pair only above this funding gap (% a year)
    exit_gap_apr: float = 3.0              # close when the gap in our direction falls below this
    exit_confirm: int = 3                  # ...for this many checks in a row (funding is noisy)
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

    # vault on Elysium
    rpc_url: str = "https://rpc.elysium.kinetiq.xyz"
    chain_id: int = 99901
    vault: str = ""
    report_every: int = 3600
    auto_deploy: bool = False              # call deploy() when idle cash is above the buffer
    deploy_min_usdc: float = 1_000.0
    extra_nav_addresses: list[str] = field(default_factory=list)  # Elysium addresses whose USDC counts toward NAV

    # files
    state_path: str = "bot/state.json"
    stop_path: str = "bot/STOP"

    @classmethod
    def from_env(cls) -> "Config":
        c = cls()
        c.live = _s("EQX_MODE", "paper").lower() == "live"
        c.loop_seconds = _i("EQX_LOOP_SECONDS", c.loop_seconds)
        c.max_pairs = _i("EQX_MAX_PAIRS", c.max_pairs)
        c.min_gap_apr = _f("EQX_MIN_GAP_APR", c.min_gap_apr)
        c.exit_gap_apr = _f("EQX_EXIT_GAP_APR", c.exit_gap_apr)
        c.exit_confirm = _i("EQX_EXIT_CONFIRM", c.exit_confirm)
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
        c.rpc_url = _s("ELYSIUM_RPC", c.rpc_url)
        c.vault = _s("VAULT_ADDRESS")
        c.report_every = _i("EQX_REPORT_EVERY", c.report_every)
        c.auto_deploy = _s("EQX_AUTO_DEPLOY") == "1"
        c.deploy_min_usdc = _f("EQX_DEPLOY_MIN_USDC", c.deploy_min_usdc)
        c.extra_nav_addresses = [a for a in _s("EQX_NAV_ADDRESSES").split(",") if a.strip()]
        c.state_path = _s("EQX_STATE_PATH", c.state_path)
        c.stop_path = _s("EQX_STOP_PATH", c.stop_path)
        if c.leverage < 1 or c.leverage > 10:
            raise ValueError("EQX_LEVERAGE must be 1..10")
        if c.exit_gap_apr >= c.min_gap_apr:
            raise ValueError("EQX_EXIT_GAP_APR must be below EQX_MIN_GAP_APR")
        return c

    def round_trip_cost_bps(self) -> float:
        """Open and later close both legs: fees on both venues plus crossing the spread."""
        return 2 * (self.hl_taker_bps + self.lighter_taker_bps + 2 * self.spread_bps)
