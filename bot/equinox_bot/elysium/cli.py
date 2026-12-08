"""`python -m equinox_bot elysium ...`

    elysium status              the live check, the vault and engine on chain, the ledger's totals
    elysium tick                one pass of the pipeline: reconcile, claim, release + bridge, burn
                                (a dry run unless LIVE=true and every live check passes)
    elysium return <usd>        bridge the burn share of desk profit home: Hyperliquid USDC -> HYPE -> BurnEngine.
                                Checks the profit ledger first. Signs only with LIVE=true and HL_MASTER_KEY set in this
                                shell (the desk's main wallet; never put it in the server's variables)
    elysium ack <row id> <note> clear a live step whose outcome was unknown, after checking it by hand
"""
from __future__ import annotations

import json
import os
from typing import Callable

from .chain import account
from .pipeline import Pipeline

WEI = 10**18


def _hype(v) -> str:
    return f"{int(v) / WEI:.4f} HYPE"


def status(p: Pipeline) -> dict:
    gate = p.live_check()
    out: dict = {"gate": gate, "config": {"vault": p.cfg.vault, "engine": p.cfg.engine, "hl_account": p.cfg.hl_account or None,
                                          "lighter_deposit": p.cfg.lighter_deposit or None, "split_of_100_wei": p.legs(100)}}
    try:
        c = p.chain
        out["vault"] = {"token": c.read("vault", "token"), "operator": c.read("vault", "operator"), "bridge": c.read("vault", "bridge"),
                        "claimable": _hype(c.read("vault", "claimable")), "claimed": _hype(c.read("vault", "claimed")),
                        "desk_balance": _hype(c.read("vault", "deskBalance")), "released": _hype(c.read("vault", "released")),
                        "to_burn": _hype(c.read("vault", "toBurn"))}
        out["engine"] = {"token": c.read("engine", "token"), "balance": _hype(c.balance(p.cfg.engine)),
                         "spent": _hype(c.read("engine", "spent")), "burned_tokens": str(c.read("engine", "burned")),
                         "runs": c.read("engine", "runs")}
    except Exception as e:  # noqa: BLE001
        out["chain_error"] = f"{type(e).__name__}: {e}"[:300]
    out["ledger"] = p.ledger.summary()
    out["inflight"] = p.ledger.inflight()
    return out


def run(p: Pipeline, args: list[str], check_profit: Callable[[float], None] | None = None) -> dict:
    cmd = args[0] if args else "status"
    if cmd == "status":
        return status(p)
    if cmd == "tick":
        return p.tick()
    if cmd == "return":
        if len(args) < 2:
            raise SystemExit("elysium return <usd>: the burn share to bridge home, in USD")
        usd = float(args[1])
        if check_profit:
            check_profit(usd)          # refuses more than the profit allows
        master = account(os.environ.get("HL_MASTER_KEY") or None, "HL_MASTER_KEY")
        return p.send_return(usd, master=master)
    if cmd == "ack":
        if len(args) < 3:
            raise SystemExit("elysium ack <row id> <note>")
        return p.ledger.acknowledge(args[1], " ".join(args[2:]))
    raise SystemExit(__doc__)


def dump(obj) -> str:
    return json.dumps(obj, indent=1, default=str)
