"""Run the Equinox strategy.

    python -m equinox_bot run       loop forever (paper unless EQX_MODE=live)
    python -m equinox_bot once      one step, then exit
    python -m equinox_bot scan      print the pairs the bot would open now, trade nothing
    python -m equinox_bot unwind    close every position on both venues
    python -m equinox_bot profit    equity, capital and the profit split right now
    python -m equinox_bot deposit <usd> [note]   record fees (or capital) sent to the desks
    python -m equinox_bot distribute             book the profit split once the burn share is sent

Kill switch: create the file at EQX_STOP_PATH (default bot/STOP). The next step closes everything
and the bot exits. Delete the file to allow a restart.
"""
from __future__ import annotations

import json
import os
import sys
import time

from .config import Config
from .engine import Engine, log
from .feeds import Feed
from .opps import HL, LIGHTER
from .paper import PaperVenue
from .profit import Ledger


def need(name: str) -> str:
    v = os.environ.get(name, "").strip()
    if not v:
        raise SystemExit(f"{name} is not set")
    return v


def load_state(path: str) -> dict:
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def save_state(path: str, state: dict) -> None:
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(state, f, indent=1)
    os.replace(tmp, path)


def build_venues(cfg: Config, state: dict) -> dict:
    if not cfg.live:
        cash = float(os.environ.get("EQX_PAPER_USD_PER_VENUE", "10000"))
        return {
            HL: PaperVenue(HL, cash, cfg.hl_taker_bps, cfg.spread_bps, state.get("paper", {}).get(HL)),
            LIGHTER: PaperVenue(LIGHTER, cash, cfg.lighter_taker_bps, cfg.spread_bps, state.get("paper", {}).get(LIGHTER)),
        }
    from .venues.hyperliquid import HyperliquidTrader
    from .venues.lighter import LighterData, LighterTrader
    hl = HyperliquidTrader.from_keys(need("HL_AGENT_KEY"), need("HL_ACCOUNT_ADDRESS"), cfg.leverage)
    li = LighterTrader.from_keys(need("LIGHTER_API_KEY"), int(need("LIGHTER_ACCOUNT_INDEX")),
                                 int(os.environ.get("LIGHTER_API_KEY_INDEX", "4")), LighterData(), leverage=cfg.leverage)
    li.verify()
    return {HL: hl, LIGHTER: li}


def mark_paper(venues: dict, opps) -> None:
    for v in venues.values():
        if isinstance(v, PaperVenue):
            if v.venue == HL:
                v.update({o.hl_symbol: o.hl_price for o in opps}, {o.hl_symbol: o.hl_funding_1h for o in opps})
            else:
                v.update({o.lighter_symbol: o.lighter_price for o in opps}, {o.lighter_symbol: o.lighter_funding_1h for o in opps})


def arg(i: int, default: str | None = None) -> str:
    rest = sys.argv[2:]
    if i < len(rest):
        return rest[i]
    if default is None:
        raise SystemExit(__doc__)
    return default


def run(cmd: str) -> None:
    cfg = Config.from_env()
    feed = Feed()
    if cmd == "scan":
        eng = Engine(cfg, {})
        for o in eng.candidates(feed.opportunities(), set())[: cfg.max_pairs]:
            print(f"{o.market:<10} short {o.short_venue:<11} gap {o.funding_gap_apr:6.2f}%/yr  "
                  f"price gap {o.price_gap_bps:5.1f} bps  liquidity ${o.liquidity_usd:,.0f}  edge {eng.edge_bps(o):6.1f} bps")
        return

    state = load_state(cfg.state_path)
    venues = build_venues(cfg, state)
    eng = Engine(cfg, venues, exit_votes=state.get("exit_votes", {}))
    ledger = Ledger.load(state.get("ledger"))
    if not ledger.capital_usd and not cfg.live:
        ledger.capital_usd = eng.nav_usd()  # paper: start from the paper cash
    last_tick = float(state.get("last_profit_tick", 0))
    log("start", mode="live" if cfg.live else "paper", capital_usd=round(ledger.capital_usd, 2))

    if cmd in ("profit", "deposit", "distribute"):
        equity = eng.nav_usd()
        if cmd == "deposit":
            ledger.deposit(float(arg(0)), arg(1, "fees"))
        if cmd == "distribute":
            log("distributed", **ledger.distribute(equity, cfg.burn_pct))
        burn, keep = ledger.split(equity, cfg.burn_pct)
        log("profit", equity_usd=round(equity, 2), capital_usd=round(ledger.capital_usd, 2),
            profit_usd=round(ledger.profit(equity), 2), to_burn_usd=burn, to_compound_usd=keep,
            burned_usd=round(ledger.burned_usd, 2), compounded_usd=round(ledger.compounded_usd, 2))
        state["ledger"] = ledger.dump()
        save_state(cfg.state_path, state)
        return

    if cmd == "unwind":
        opps = feed.opportunities()
        mark_paper(venues, opps)
        eng.unwind(opps, "manual unwind")
        cmd = "once"

    while True:
        try:
            opps = feed.opportunities()
            mark_paper(venues, opps)
            res = eng.step(opps, stop_requested=os.path.exists(cfg.stop_path))
            nav = eng.nav_usd()
            log("step", nav_usd=round(nav, 2), **res)
            if time.time() - last_tick >= cfg.profit_every and not eng.stopped:
                hl = venues.get(HL)
                if cfg.live and hasattr(hl, "sweep_spot"):
                    try:
                        swept = hl.sweep_spot()
                        if swept.get("sold_usol") or swept.get("moved_to_perps") or swept.get("transfer_needed"):
                            log("sweep", venue=HL, **swept)
                    except Exception as e:  # noqa: BLE001
                        log("error", action="sweep", error=f"{type(e).__name__}: {e}")
                burn, keep = ledger.split(nav, cfg.burn_pct)
                event = "distribution_due" if burn + keep >= cfg.distribute_min_usd else "profit"
                log(event, equity_usd=round(nav, 2), capital_usd=round(ledger.capital_usd, 2),
                    profit_usd=round(ledger.profit(nav), 2), to_burn_usd=burn, to_compound_usd=keep)
                last_tick = time.time()
        except Exception as e:  # noqa: BLE001 - keep looping; every failure is logged
            log("error", action="step", error=f"{type(e).__name__}: {e}")
        state = {"exit_votes": eng.exit_votes, "last_profit_tick": last_tick, "ledger": ledger.dump(),
                 "paper": {k: v.dump() for k, v in venues.items() if isinstance(v, PaperVenue)}}
        save_state(cfg.state_path, state)
        if cmd == "once" or eng.stopped:
            return
        time.sleep(cfg.loop_seconds)


def main() -> None:
    cmd = sys.argv[1] if len(sys.argv) > 1 else "run"
    if cmd not in ("run", "once", "scan", "unwind", "profit", "deposit", "distribute"):
        raise SystemExit(__doc__)
    run(cmd)


if __name__ == "__main__":
    main()
