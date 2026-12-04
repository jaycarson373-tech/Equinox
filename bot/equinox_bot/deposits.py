"""Routed fees, booked automatically.

The site's /api/deposits (EQX_DEPOSITS_URL) lists every transfer the fee wallet made to the desks' Solana deposit
addresses, read from chain and keyed by transaction signature. In live mode the bot reads it every few minutes and
appends each deposit it hasn't seen to the journal, with the signature as its id; the loop then books it once.
A signature already in the journal or the ledger (e.g. one `npm run route` recorded) is never added again.

It also publishes the desks' public accounts in the status file, so the site finds them without config:
the Hyperliquid account address and the Lighter account index (and its L1 address when Lighter reports one).
Only public identifiers: never a key.
"""
from __future__ import annotations

import math
import os
import re

import requests

from .profit import append_event, read_events

SIG = re.compile(r"^[1-9A-HJ-NP-Za-km-z]{64,90}(:[\w-]{1,40})?$")
EVM = re.compile(r"^0x[0-9a-fA-F]{40}$")
LIGHTER_API = "https://mainnet.zklighter.elliot.ai/api/v1"


def fetch_deposits(url: str, get=None, timeout: float = 15.0) -> dict:
    """The site's deposit list. Raises on anything that isn't a well-formed answer."""
    get = get or (lambda u: requests.get(u, timeout=timeout))
    r = get(url)
    r.raise_for_status()
    body = r.json()
    if not isinstance(body, dict) or not isinstance(body.get("deposits"), list):
        raise ValueError("deposits endpoint returned no deposit list")
    return body


def to_event(row: dict, desks: set[str] | None = None) -> dict | None:
    """A journal deposit event for one row of /api/deposits, or None when the row isn't usable."""
    if not isinstance(row, dict):
        return None
    sid, desk = str(row.get("id") or ""), str(row.get("desk") or "")
    try:
        usd = float(row.get("usd"))
    except (TypeError, ValueError):
        return None
    if not SIG.match(sid) or not desk or (desks is not None and desk not in desks) or not math.isfinite(usd) or usd <= 0:
        return None
    what = f"{row['sol']:.4f} SOL to Hyperliquid" if row.get("venue") == "hyperliquid" and row.get("sol") else \
        f"{usd:.2f} USDC to Lighter" if row.get("venue") == "lighter" else f"${usd:.2f}"
    e = {"id": sid, "kind": "deposit", "usd": round(usd, 2), "desk": desk, "note": f"fees routed: {what}", "source": "chain"}
    try:
        e["t"] = int(float(row["t"]) / 1000)
    except (KeyError, TypeError, ValueError):
        pass
    return e


OVERLAP_S = 2 * 86_400                # re-read two days before the newest booked deposit, in case one landed late


def since_url(url: str, events: list[dict]) -> str:
    """Ask only for deposits from shortly before the newest one already journaled (all of them the first time)."""
    ts = [int(e.get("t") or 0) for e in events if e.get("source") == "chain" and e.get("kind") == "deposit"]
    if not ts or max(ts) <= OVERLAP_S:
        return url
    return f"{url}{'&' if '?' in url else '?'}since={(max(ts) - OVERLAP_S) * 1000}"


def sync_deposits(url: str, journal: str, applied: list[str] | set[str], desks: set[str] | None = None, get=None) -> tuple[list[dict], dict]:
    """Append every deposit not yet in the journal or the ledger. Returns (events appended, the raw answer)."""
    events = read_events(journal)
    body = fetch_deposits(since_url(url, events), get)
    seen = set(applied) | {str(e.get("id")) for e in events}
    added = []
    for row in body["deposits"]:
        e = to_event(row, desks)
        if not e or e["id"] in seen:
            continue
        added.append(append_event(journal, e))
        seen.add(e["id"])
    return added, body


def public_accounts(env=None, lighter_l1: str | None = None) -> dict:
    """The desks' public accounts from the environment, for the status file. Never a key."""
    env = os.environ if env is None else env
    out: dict = {}
    hl = (env.get("HL_ACCOUNT_ADDRESS") or "").strip()
    if EVM.match(hl):
        out["hyperliquid"] = {"address": hl.lower()}
    idx = (env.get("LIGHTER_ACCOUNT_INDEX") or "").strip()
    if idx.isdigit():
        out["lighter"] = {"account_index": int(idx)}
        if lighter_l1 and EVM.match(lighter_l1):
            out["lighter"]["l1_address"] = lighter_l1.lower()
    return out


def lighter_l1_address(index: int, http=None) -> str | None:
    """The L1 address Lighter reports for an account index (public), or None."""
    try:
        if http is not None:
            body = http.request("GET", "/account", params={"by": "index", "value": index})
        else:
            r = requests.get(f"{LIGHTER_API}/account", params={"by": "index", "value": index}, timeout=10)
            r.raise_for_status()
            body = r.json()
        l1 = str(((body or {}).get("accounts") or [{}])[0].get("l1_address") or "")
        return l1 if EVM.match(l1) and int(l1, 16) != 0 else None
    except Exception:  # noqa: BLE001 - best effort; the index alone is enough for the site
        return None
