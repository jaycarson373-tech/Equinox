"""Run the Equinox strategy.

    python -m equinox_bot run       loop forever (paper unless EQX_MODE=live)
    python -m equinox_bot once      one step, then exit
    python -m equinox_bot scan      print the pairs the bot would open now, trade nothing
    python -m equinox_bot unwind    close every position on both venues, retrying until flat
    python -m equinox_bot profit    equity, capital and the profit split right now
    python -m equinox_bot deposit <usd> [note] [--desk ID] [--id ID]
                                    record fees (or capital) sent to the desks; --id makes it count once
    python -m equinox_bot distribute <burn_usd>
                                    book a burn withdrawal, after it has left the desks
    python -m equinox_bot elysium [status|tick|return <usd>|ack <id> <note>]
                                    the Elysium edition's money loop (see equinox_bot/elysium/cli.py)

Edition: EQX_CHAIN=elysium (this branch's default) runs the Elysium pipeline inside the loop every
ELY_EVERY_SECONDS: claim Montra fees into the FeeVault, release and bridge them to the desks with Relay, book
each bridged amount as capital once Relay fills it, and burn whatever HYPE reached the BurnEngine. Dry run unless
LIVE=true. EQX_CHAIN=solana is the pump.fun edition on `main`: routed fees come from the site's /api/deposits.

Solana edition: routed fees book themselves in live mode: the bot reads the site's /api/deposits (EQX_DEPOSITS_URL), which lists
every transfer from the fee wallet to the desks' deposit addresses, read from chain, and books each once by its
transaction signature. `deposit` is only for capital sent some other way.

Kill switch: create the file at EQX_STOP_PATH (default bot/STOP), or set EQX_KILL=1. The bot closes
everything, retries until both venues are flat, and then idles without trading. Delete the file (or
unset EQX_KILL and restart) to let it trade again.

Only the running loop writes the state file. `deposit` and `distribute` append to the journal
(EQX_JOURNAL_PATH, default journal.jsonl beside the state file); the loop books them on its next step.
"""
from __future__ import annotations

import fcntl
import json
import os
import sys
import time

from .config import Config, load_treasury
from .deposits import lighter_l1_address, public_accounts, sync_deposits
from .engine import Engine, FundingTracker, liq_distance, log
from .feeds import Feed
from .opps import HL, LIGHTER
from .ops import Alerter, serve_status, write_status
from .paper import PaperVenue
from .profit import Ledger, append_event, read_events

PAPER_USD_PER_VENUE = 500.0          # the size of the real desks, so paper fills hit the same minimums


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


def lock_state(path: str):
    """One trading process per state file. Returns the open lock file (keep it open)."""
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    f = open(path + ".lock", "w")
    try:
        fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        f.close()
        raise SystemExit("another bot process is running on this state file; use the kill switch to stop it")
    return f


def build_venues(cfg: Config, state: dict) -> dict:
    if not cfg.live:
        cash = float(os.environ.get("EQX_PAPER_USD_PER_VENUE") or PAPER_USD_PER_VENUE)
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


def initial_deposits(cfg: Config, ledger: Ledger, nav_usd: float, treasury: dict | None = None) -> list[dict]:
    """Starting capital for a ledger with nothing in it yet. Live: EQX_INITIAL_CAPITAL_USD, else each desk's
    `depositedUsd` in config/treasury.json (what was funded by hand; routed fees come in through the journal).
    Paper: the paper cash. Ids keep these from ever counting twice."""
    if ledger.applied or ledger.history or ledger.capital_usd:
        return []
    if cfg.initial_capital_usd > 0:
        return [{"id": "initial", "kind": "deposit", "usd": cfg.initial_capital_usd, "note": "initial capital (EQX_INITIAL_CAPITAL_USD)"}]
    if not cfg.live:
        return [{"id": "initial:paper", "kind": "deposit", "usd": nav_usd, "note": "paper cash"}] if nav_usd > 0 else []
    t = load_treasury() if treasury is None else treasury
    return [{"id": f"initial:{w['id']}", "kind": "deposit", "usd": float(w["depositedUsd"]), "desk": w["id"],
             "note": "funded by hand (treasury.json depositedUsd)"}
            for w in t.get("wallets", []) if w.get("role") == "strategy" and not w.get("planned")
            and w.get("chain") in ("hyperliquid", "lighter") and float(w.get("depositedUsd") or 0) > 0]


def opt(args: list[str], flag: str) -> tuple[list[str], str | None]:
    if flag in args:
        i = args.index(flag)
        if i + 1 >= len(args):
            raise SystemExit(f"{flag} needs a value")
        return args[:i] + args[i + 2:], args[i + 1]
    return args, None


def strategy_desks(treasury: dict | None = None) -> set[str] | None:
    """Desk ids a deposit may name (config/treasury.json's strategy wallets), or None to accept any."""
    t = load_treasury() if treasury is None else treasury
    ids = {w["id"] for w in t.get("wallets", []) if w.get("role") == "strategy" and w.get("id")}
    return ids or None


def distribution_steps(burn_usd: float, buyback: str | None, chain: str = "solana") -> str:
    """What the operator does when a distribution is due. Withdrawing needs the desk's main wallet, by design."""
    if chain == "elysium":
        return (f"move ${burn_usd:.2f} of USDC to the Hyperliquid desk's main perps balance (Lighter profit goes over "
                f"Arbitrum first), then run `LIVE=true HL_MASTER_KEY=<desk main key> python -m equinox_bot elysium return "
                f"{burn_usd:.2f}` in a shell on the bot's server (the key lives only in that shell). Relay brings it to "
                f"Elysium as HYPE; the next pipeline tick funds the BurnEngine and burns $EQX. The return is booked as a "
                f"distribution when it leaves the desk.")
    to = buyback or "the buyback wallet (shown on the site)"
    return (f"withdraw ${burn_usd:.2f} from the desks to {to} as SOL with the desk's main wallet "
            f"(Hyperliquid app: swap USDC to SOL on spot, then Withdraw -> SOL -> Solana address), then run "
            f"`python -m equinox_bot distribute <usd withdrawn>` on the bot's server. The hourly buyback job buys "
            f"$EQX with it and burns it.")


def pending_ledger(cfg: Config) -> Ledger:
    """The ledger as the state file has it, plus journal events the loop hasn't booked yet."""
    led = Ledger.load(load_state(cfg.state_path).get("ledger"))
    led.ingest(read_events(cfg.journal))
    return led


def profit_line(ledger: Ledger, equity: float, burn_pct: float) -> dict:
    burn, keep = ledger.split(equity, burn_pct)
    return {"equity_usd": round(equity, 2), "capital_usd": round(ledger.capital_usd, 2),
            "profit_usd": round(ledger.profit(equity), 2), "to_burn_usd": burn, "to_compound_usd": keep,
            "burned_usd": round(ledger.burned_usd, 2), "compounded_usd": round(ledger.compounded_usd, 2)}


def journal_cmd(cmd: str, cfg: Config, args: list[str], equity: float | None) -> dict:
    """`deposit` and `distribute`: validate, then append to the journal. Never touches the state file."""
    if cmd == "deposit":
        args, desk = opt(args, "--desk")
        args, eid = opt(args, "--id")
        if not args:
            raise SystemExit(__doc__)
        usd = float(args[0])
        if usd <= 0:
            raise SystemExit("deposit must be positive")
        e = {"kind": "deposit", "usd": usd, "note": args[1] if len(args) > 1 else "fees", "source": "cli"}
        if desk:
            e["desk"] = desk
        if eid:
            e["id"] = eid
        if eid and any(x.get("id") == eid for x in read_events(cfg.journal)):
            log("journal", already_recorded=eid)
            return {"id": eid, "duplicate": True}
        return append_event(cfg.journal, e)
    if not args:
        raise SystemExit("distribute <burn_usd>: the amount withdrawn to the buyback wallet, in USD")
    burn = float(args[0])
    led = pending_ledger(cfg)
    try:
        led.check_distribution(equity or 0.0, burn, cfg.burn_pct)
    except ValueError as e:
        raise SystemExit(str(e)) from None
    return append_event(cfg.journal, {"kind": "distribution", "burn_usd": burn, "burn_pct": cfg.burn_pct, "source": "cli"})


def pairs_view(eng: Engine, opps) -> list[dict]:
    """Every pair with both legs, funding earned so far and distance to liquidation, for the status file."""
    pairs, strays = eng.book(opps)
    out = []
    for pair in pairs:
        out.append({"market": pair.market, "hedged": pair.hedged,
                    "smoothed_gap_apr": (round(g, 2) if (g := eng.funding.gap_apr(pair.market, pair.short_venue or HL)) is not None else None),
                    "legs": [leg_view(v, p) for v, p in pair.legs.items()]})
    for v, p in strays:
        out.append({"market": p.symbol, "hedged": False, "legs": [leg_view(v, p)]})
    return out


def leg_view(v: str, p) -> dict:
    d = liq_distance(p)
    return {"venue": v, "symbol": p.symbol, "side": p.side, "size_usd": round(p.size_usd, 2), "mark": p.mark,
            "liquidation": p.liquidation, "liq_distance_pct": round(d * 100, 2) if d is not None else None,
            "funding_usd": round(p.funding_usd, 4), "upnl_usd": round(p.upnl, 2)}


def elysium_pipeline(cfg: Config, log_fn=log):
    """The Elysium pipeline for this bot's journal and state directory, or (None, why) when it can't run."""
    from .elysium.pipeline import build
    try:
        p = build(journal=cfg.journal, state_dir=os.path.dirname(cfg.state_path) or ".", burn_pct=cfg.burn_pct,
                  desk_live=cfg.live, log=lambda event, **kw: log_fn(event, **kw))
        return p, None
    except Exception as e:  # noqa: BLE001 - not deployed yet, or misconfigured: the desk still trades
        return None, f"{type(e).__name__}: {e}"[:300]


def elysium_cmd(cfg: Config, state: dict, args: list[str]) -> None:
    from .elysium import cli
    p, why = elysium_pipeline(cfg)
    if p is None:
        raise SystemExit(f"the Elysium pipeline can't start: {why}")

    def check_profit(usd: float) -> None:
        equity = Engine(cfg, build_venues(cfg, state)).nav_usd()
        led = pending_ledger(cfg)
        for e in initial_deposits(cfg, led, equity):
            led.apply(e)
        try:
            led.check_distribution(equity - usd, usd, cfg.burn_pct)
        except ValueError as e:
            raise SystemExit(str(e).replace("Withdraw first, then book what was sent.", "Return at most the burn share of booked profit.")) from None

    print(cli.dump(cli.run(p, args, check_profit=check_profit)))


def run(cmd: str, args: list[str]) -> None:
    cfg = Config.from_env()
    feed = Feed()
    if cmd == "scan":
        eng = Engine(cfg, {})
        for o in eng.candidates(feed.opportunities(), set(), require_history=False)[: cfg.max_pairs]:
            print(f"{o.market:<10} short {o.short_venue:<11} gap {o.funding_gap_apr:6.2f}%/yr  "
                  f"price gap {o.price_gap_bps:5.1f} bps  liquidity ${o.liquidity_usd:,.0f}  edge {eng.edge_bps(o):6.1f} bps")
        print("(one snapshot; the bot also needs an hour of funding history and judges the smoothed gap)")
        return

    state = load_state(cfg.state_path)
    if cmd == "elysium":
        elysium_cmd(cfg, state, args)
        return
    if cmd in ("profit", "deposit", "distribute"):
        equity = Engine(cfg, build_venues(cfg, state)).nav_usd() if cmd != "deposit" else None
        if cmd != "profit":
            log("journal", recorded=journal_cmd(cmd, cfg, args, equity),
                note="the running bot books it on its next step")
            return
        led = pending_ledger(cfg)
        for e in initial_deposits(cfg, led, equity):
            led.apply(e)
        log("profit", **profit_line(led, equity, cfg.burn_pct))
        return

    lock = lock_state(cfg.state_path)  # noqa: F841 - held for the life of the process
    mode = "live" if cfg.live else "paper"
    if state.get("mode", mode) != mode:
        raise SystemExit(f"{cfg.state_path} holds a {state['mode']} ledger; give {mode} mode its own EQX_STATE_PATH")
    alerter = Alerter(cfg.alert_webhook_url, os.environ.get("ALERT_CHAT_ID", "").strip())
    venues = build_venues(cfg, state)
    eng = Engine(cfg, venues, exit_votes=state.get("exit_votes", {}), stray_votes=state.get("stray_votes", {}),
                 funding=FundingTracker.load(cfg.funding_smooth_hours, state.get("funding")), notify=alerter.send)
    ledger = Ledger.load(state.get("ledger"))
    ledger.ingest(initial_deposits(cfg, ledger, eng.nav_usd()))
    last_tick = float(state.get("last_profit_tick", 0))
    li_idx = os.environ.get("LIGHTER_ACCOUNT_INDEX", "").strip()
    status: dict = {"mode": "live" if cfg.live else "paper", "started_at": int(time.time() * 1000),
                    "accounts": public_accounts(lighter_l1=lighter_l1_address(int(li_idx)) if li_idx.isdigit() else None)}
    desk_ids = strategy_desks()
    last_deposits, buyback = 0.0, None
    elysium, last_ely = None, 0.0
    if cfg.chain == "elysium":
        elysium, why = elysium_pipeline(cfg)
        status["elysium"] = {"enabled": elysium is not None, **({"reason": why} if why else {})}
    if cfg.status_port and cmd == "run":
        serve_status(cfg.status_file, cfg.status_port)
    log("start", mode=status["mode"], capital_usd=round(ledger.capital_usd, 2), journal=cfg.journal,
        accounts=status["accounts"], deposits_url=cfg.deposits_url or None)

    def notify(event: str, **kw) -> None:
        log(event, **kw)
        alerter.send(event, kw)

    if cfg.live and cfg.chain == "solana" and not cfg.deposits_url:
        notify("action_needed", message="EQX_DEPOSITS_URL is not set: routed fees won't be booked as capital, "
               "so they'd show up as profit. Set it to https://<site>/api/deposits")

    def save() -> None:
        save_state(cfg.state_path, {
            "mode": status["mode"], "exit_votes": eng.exit_votes, "stray_votes": eng.stray_votes, "funding": eng.funding.dump(),
            "last_profit_tick": last_tick, "ledger": ledger.dump(),
            "paper": {k: v.dump() for k, v in venues.items() if isinstance(v, PaperVenue)}})

    if cmd == "unwind":
        opps = []
        try:
            opps = feed.opportunities()
        except Exception as e:  # noqa: BLE001 - unwinding doesn't need market data
            log("error", action="feed", error=f"{type(e).__name__}: {e}")
        mark_paper(venues, opps)
        eng.unwind(opps, "manual unwind")
        save()
        return

    while True:
        now = time.time()
        # deposits are read right before the profit check too, so a fresh deposit never counts as profit
        deposits_ok = not (cfg.live and cfg.deposits_url and cfg.chain == "solana")
        if elysium is not None and (now - last_ely >= elysium.cfg.every or now - last_tick >= cfg.profit_every):
            try:
                r = elysium.tick()
                log("elysium", **{k: v for k, v in r.items() if k != "actions"}, actions=r["actions"])
                for a in r["actions"]:
                    if a.get("error") or a.get("state") == "failed":
                        notify("elysium_attention", **a)
            except Exception as e:  # noqa: BLE001
                notify("error", action="elysium", error=f"{type(e).__name__}: {e}")
            last_ely = now
            status["elysium"] = {"enabled": True, **elysium.public_status()}
        if elysium is not None and elysium.ledger.inflight():
            deposits_ok = False      # a bridge in flight may land before it's booked: don't call it profit yet
        if not deposits_ok and cfg.chain == "solana" and (now - last_deposits >= cfg.deposits_every or now - last_tick >= cfg.profit_every):
            try:
                added, body = sync_deposits(cfg.deposits_url, cfg.journal, ledger.applied, desk_ids)
                buyback = body.get("buyback") or buyback
                for e in added:
                    log("deposit", recorded=e)
                last_deposits = now
                deposits_ok = body.get("complete", True) is not False
                status["deposits"] = {"read_at": int(now * 1000), "complete": deposits_ok}
            except Exception as e:  # noqa: BLE001 - no deposit data: try again next step
                notify("error", action="deposits", error=f"{type(e).__name__}: {e}")
        for e in ledger.ingest(read_events(cfg.journal)):
            log("journal", booked=e)
        stop = os.path.exists(cfg.stop_path) or cfg.kill
        try:
            feed_ok, opps = True, []
            try:
                opps = feed.opportunities()
            except Exception as e:  # noqa: BLE001 - no data is not "no opportunity": hold, don't trade
                feed_ok = False
                notify("error", action="feed", error=f"{type(e).__name__}: {e}")
            mark_paper(venues, opps)
            res = eng.step(opps, stop_requested=stop, feed_ok=feed_ok, now=now)
            nav = eng.nav_usd()
            margins = eng.margin_report()
            for m in margins:
                if m["low"]:
                    notify("low_margin", **m)
            log("step", nav_usd=round(nav, 2), feed_ok=feed_ok, **res)
            actions = [a for v in venues.values() for a in v.action_needed()]
            if now - last_tick >= cfg.profit_every and not eng.stopped:
                hl = venues.get(HL)
                if cfg.live and hasattr(hl, "sweep_spot"):
                    try:
                        swept = hl.sweep_spot()
                        log("sweep", venue=HL, **swept)
                        actions = [a for v in venues.values() for a in v.action_needed()]
                    except Exception as e:  # noqa: BLE001
                        notify("error", action="sweep", error=f"{type(e).__name__}: {e}")
                for a in actions:
                    notify("action_needed", **a)
                if not deposits_ok:
                    log("profit", waiting="a deposit may have landed that isn't booked yet (deposit list unavailable, "
                        "or a Relay bridge in flight), so it could look like profit; no profit check this hour")
                elif ledger.capital_usd <= 0 and cfg.live:
                    notify("capital_unknown", message="no capital recorded: set depositedUsd in config/treasury.json "
                           "or EQX_INITIAL_CAPITAL_USD, or record deposits; no distribution is reported until then")
                else:
                    line = profit_line(ledger, nav, cfg.burn_pct)
                    due = line["to_burn_usd"] + line["to_compound_usd"] >= cfg.distribute_min_usd
                    if due:
                        notify("distribution_due", **line, message=distribution_steps(line["to_burn_usd"], buyback, cfg.chain))
                    else:
                        log("profit", **line)
                last_tick = now
            status.update({
                "state": "halted" if eng.stopped else ("degraded" if not feed_ok else "running"),
                "updated_at": int(time.time() * 1000), "last_step_at": int(now * 1000),
                "equity_usd": round(nav, 2), "margins": margins, "action_needed": actions,
                "pairs": pairs_view(eng, opps), "kill_switch": stop,
                "ledger": {k: v for k, v in ledger.dump().items() if k not in ("applied", "history")},
                "profit_usd": round(ledger.profit(nav), 2) if ledger.capital_usd > 0 else None,
            })
        except Exception as e:  # noqa: BLE001 - keep looping; every failure is logged
            notify("error", action="step", error=f"{type(e).__name__}: {e}")
            status.update({"state": "error", "updated_at": int(time.time() * 1000), "last_error": f"{type(e).__name__}: {e}"[:300]})
        save()
        try:
            write_status(cfg.status_file, status)
        except OSError as e:
            log("error", action="status", error=str(e))
        if cmd == "once":
            return
        time.sleep(cfg.loop_seconds)


def main() -> None:
    cmd = sys.argv[1] if len(sys.argv) > 1 else "run"
    if cmd not in ("run", "once", "scan", "unwind", "profit", "deposit", "distribute", "elysium"):
        raise SystemExit(__doc__)
    run(cmd, sys.argv[2:])


if __name__ == "__main__":
    main()
