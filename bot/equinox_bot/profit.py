"""The profit ledger: how much of the desks' equity is profit, and how it splits.

Capital is what went into the desks: the fees sent over, plus profit already compounded.
Profit is equity above that. When it reaches EQX_DISTRIBUTE_MIN_USD the bot logs `distribution_due`:
  - the burn share (profitSplit.buybackBurnPct in config/treasury.json, 70%) is to be withdrawn to the
    Solana buyback wallet, where the hourly buyback job (api/cron/buyback.ts) swaps it for EQX and burns it;
  - the compound share stays on the desks and becomes capital, so it keeps earning.

Order matters and is the README's: withdraw the burn share first, then book it with
`python -m equinox_bot distribute <burn_usd>`. Booking takes the amount withdrawn, not today's equity:
a withdrawal of B at a burn share of 70% settles B / 0.7 of profit, and the other 30% of that becomes
capital. So the books close at zero profit after the withdrawal and nothing is split twice.

Every change to the ledger is an event in a journal (one JSON object per line). The CLI and the
fee router only ever append to it, under a file lock; the running bot applies events it hasn't seen
(by id) and is the only writer of the state file. Ids make it idempotent: a deposit recorded twice
with the same id (e.g. its transaction signature) counts once.
"""
from __future__ import annotations

import fcntl
import json
import os
import time
import uuid
from dataclasses import dataclass, field


@dataclass
class Ledger:
    capital_usd: float = 0.0            # fees deposited + profit compounded
    burned_usd: float = 0.0             # profit sent to buyback & burn
    compounded_usd: float = 0.0         # profit kept on the desks
    deposited_usd: float = 0.0          # deposits only (fees routed, capital sent by hand)
    by_desk: dict[str, float] = field(default_factory=dict)       # deposits per desk id, when known
    applied: list[str] = field(default_factory=list)              # journal ids already in the numbers
    history: list[dict] = field(default_factory=list)

    @classmethod
    def load(cls, d: dict | None) -> "Ledger":
        d = d or {}
        cap = float(d.get("capital_usd", 0))
        comp = float(d.get("compounded_usd", 0))
        return cls(cap, float(d.get("burned_usd", 0)), comp, float(d.get("deposited_usd", cap - comp)),
                   {k: float(v) for k, v in (d.get("by_desk") or {}).items()},
                   list(d.get("applied", [])), list(d.get("history", [])))

    def dump(self) -> dict:
        return {"capital_usd": round(self.capital_usd, 2), "burned_usd": round(self.burned_usd, 2),
                "compounded_usd": round(self.compounded_usd, 2), "deposited_usd": round(self.deposited_usd, 2),
                "by_desk": {k: round(v, 2) for k, v in self.by_desk.items()},
                "applied": self.applied, "history": self.history[-200:]}

    # ------------------------------------------------------------------ events
    def apply(self, e: dict) -> bool:
        """Apply one journal event. False if it was already applied (same id)."""
        eid = str(e.get("id") or "")
        if eid and eid in self.applied:
            return False
        kind = e.get("kind")
        if kind == "deposit":
            usd = float(e["usd"])
            if usd <= 0:
                raise ValueError("deposit must be positive")
            self.capital_usd += usd
            self.deposited_usd += usd
            if e.get("desk"):
                self.by_desk[e["desk"]] = self.by_desk.get(e["desk"], 0.0) + usd
            entry = {"t": int(e.get("t") or time.time()), "kind": "deposit", "usd": round(usd, 2),
                     "note": e.get("note", "fees"), **({"desk": e["desk"]} if e.get("desk") else {})}
        elif kind == "distribution":
            burn, keep = self.settle(float(e["burn_usd"]), float(e["burn_pct"]))
            self.capital_usd += keep
            self.burned_usd += burn
            self.compounded_usd += keep
            entry = {"t": int(e.get("t") or time.time()), "kind": "distribution", "burn_usd": burn, "compound_usd": keep}
        else:
            raise ValueError(f"unknown journal event {kind!r}")
        if eid:
            self.applied.append(eid)
            entry["id"] = eid
        self.history.append(entry)
        return True

    def ingest(self, events: list[dict]) -> list[dict]:
        """Apply every event not seen yet; returns the ones applied. A bad line is skipped, not fatal."""
        done = []
        for e in events:
            try:
                if self.apply(e):
                    done.append(e)
            except (KeyError, TypeError, ValueError):
                continue
        return done

    # ------------------------------------------------------------------ numbers
    def deposit(self, usd: float, note: str = "fees", desk: str | None = None, id: str | None = None) -> dict:
        """Fees (or any capital) moved onto the desks. In-memory; the CLI journals instead."""
        e = {"id": id or f"dep-{uuid.uuid4().hex}", "t": int(time.time()), "kind": "deposit", "usd": usd, "note": note}
        if desk:
            e["desk"] = desk
        if usd <= 0:
            raise ValueError("deposit must be positive")
        self.apply(e)
        return e

    def profit(self, equity_usd: float) -> float:
        return equity_usd - self.capital_usd

    def split(self, equity_usd: float, burn_pct: float) -> tuple[float, float]:
        """(to burn, to compound) for the profit right now. Nothing when the desks are at or below capital."""
        p = max(0.0, self.profit(equity_usd))
        burn = round(p * burn_pct / 100, 2)
        return burn, round(p - burn, 2)

    @staticmethod
    def settle(burn_usd: float, burn_pct: float) -> tuple[float, float]:
        """A burn withdrawal of `burn_usd` settles burn_usd / burn_pct of profit; the rest of it compounds."""
        if burn_usd <= 0:
            raise ValueError("the burn amount must be positive")
        if not 0 < burn_pct <= 100:
            raise ValueError("burn share must be above 0 and at most 100")
        profit = burn_usd * 100 / burn_pct
        return round(burn_usd, 2), round(profit - burn_usd, 2)

    def check_distribution(self, equity_after_usd: float, burn_usd: float, burn_pct: float) -> None:
        """Refuse to book more burn than the profit allows. `equity_after_usd` is equity with the burn share
        already withdrawn (the README's order), so profit before it was equity_after + burn - capital."""
        burn, keep = self.settle(burn_usd, burn_pct)
        before = equity_after_usd + burn - self.capital_usd
        if burn + keep > before + 0.01:
            raise ValueError(f"a ${burn:.2f} burn settles ${burn + keep:.2f} of profit, but profit before the "
                             f"withdrawal was ${max(0.0, before):.2f}. Withdraw first, then book what was sent.")

    def distribute(self, burn_usd: float, burn_pct: float) -> dict:
        """Book a burn withdrawal in memory (tests, paper). The CLI journals a `distribution` event instead."""
        e = {"id": f"dist-{uuid.uuid4().hex}", "t": int(time.time()), "kind": "distribution",
             "burn_usd": burn_usd, "burn_pct": burn_pct}
        self.apply(e)
        return self.history[-1]


# ---------------------------------------------------------------------- the journal file

def append_event(path: str, event: dict) -> dict:
    """Append one event under an exclusive lock, so concurrent writers never interleave lines."""
    event = {"id": event.get("id") or f"{event.get('kind', 'ev')}-{uuid.uuid4().hex}", "t": int(time.time()), **event}
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    line = (json.dumps(event, separators=(",", ":")) + "\n").encode()
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        os.write(fd, line)
        os.fsync(fd)
    finally:
        fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)
    return event


def read_events(path: str) -> list[dict]:
    """Every complete event in the journal. A half-written last line (a crash mid-write) is ignored."""
    try:
        with open(path, "rb") as f:
            fcntl.flock(f.fileno(), fcntl.LOCK_SH)
            try:
                raw = f.read()
            finally:
                fcntl.flock(f.fileno(), fcntl.LOCK_UN)
    except FileNotFoundError:
        return []
    out = []
    for line in raw.decode(errors="replace").splitlines():
        try:
            e = json.loads(line)
        except ValueError:
            continue
        if isinstance(e, dict):
            out.append(e)
    return out
