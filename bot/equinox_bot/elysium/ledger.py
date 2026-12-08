"""The Elysium step ledger: one SQLite row per pipeline step, next to the bot's state on its volume.

Steps: claim (Montra fees -> vault), release (vault -> bridge wallet), bridge (Relay out, one row per desk leg),
credit (USDC landed on a desk), authorize + return (Relay back: desk profit -> HYPE on Elysium), burn-fund (HYPE ->
BurnEngine), burn (the engine buys $EQX and sends it to the dead address). Every row carries its mode (dry-run or
live), amount, transaction hash and Relay request id. A dry run never records a transaction hash.
Cross-chain transfers in flight (live `bridge`/`return` rows in state `submitted`) block every other money movement
until they are reconciled, so nothing is ever sent twice.
"""
from __future__ import annotations

import json
import os
import sqlite3
import time
import uuid

STEPS = ("claim", "release", "bridge", "credit", "authorize", "return", "burn-fund", "burn")
STATES = ("dry-run", "submitted", "confirmed", "failed", "skipped")
TRANSIT = ("bridge", "return")
DAY = 86_400


def _enc(v) -> str:
    return json.dumps(v or {}, default=str, separators=(",", ":"))


class ElysiumLedger:
    def __init__(self, path: str, now=time.time):
        if path != ":memory:":
            os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
        self.db = sqlite3.connect(path, isolation_level=None, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.now = now
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS steps(id TEXT PRIMARY KEY, run TEXT NOT NULL, step TEXT NOT NULL, state TEXT NOT NULL,
              mode TEXT NOT NULL, leg TEXT, asset TEXT, amount TEXT, tx_hash TEXT, relay_request TEXT, detail TEXT NOT NULL,
              created REAL NOT NULL, updated REAL NOT NULL);
            CREATE INDEX IF NOT EXISTS steps_created ON steps(created);
            CREATE UNIQUE INDEX IF NOT EXISTS steps_tx ON steps(tx_hash, step) WHERE tx_hash IS NOT NULL;
        """)

    def record(self, *, run: str, step: str, state: str, mode: str, leg: str | None = None, asset: str | None = None,
               amount: int | None = None, tx_hash: str | None = None, relay_request: str | None = None, detail: dict | None = None) -> dict:
        if step not in STEPS:
            raise ValueError(f"unknown ledger step {step!r}")
        if state not in STATES or mode not in ("dry-run", "live"):
            raise ValueError("invalid ledger state")
        if mode == "dry-run" and (state not in ("dry-run", "skipped") or tx_hash):
            raise ValueError("a dry run never records a transaction")
        rid, t = uuid.uuid4().hex, self.now()
        self.db.execute("INSERT INTO steps VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                        (rid, run, step, state, mode, leg, asset, None if amount is None else str(int(amount)), tx_hash,
                         relay_request, _enc(detail), t, t))
        return self.get(rid)

    def get(self, rid: str) -> dict | None:
        r = self.db.execute("SELECT * FROM steps WHERE id=?", (rid,)).fetchone()
        return self._row(r) if r else None

    @staticmethod
    def _row(r) -> dict:
        d = dict(r)
        d["detail"] = json.loads(d["detail"])
        return d

    def update(self, rid: str, *, tx_hash: str | None = None, detail: dict | None = None) -> dict:
        row = self.get(rid)
        if not row:
            raise ValueError("unknown ledger row")
        self.db.execute("UPDATE steps SET tx_hash=COALESCE(?,tx_hash), detail=?, updated=? WHERE id=?",
                        (tx_hash, _enc({**row["detail"], **(detail or {})}), self.now(), rid))
        return self.get(rid)

    def settle(self, rid: str, state: str, *, tx_hash: str | None = None, detail: dict | None = None) -> dict:
        row = self.get(rid)
        if not row or row["state"] != "submitted" or state not in ("confirmed", "failed"):
            raise ValueError("only a submitted step can settle")
        self.db.execute("UPDATE steps SET state=?, tx_hash=COALESCE(?,tx_hash), detail=?, updated=? WHERE id=? AND state='submitted'",
                        (state, tx_hash, _enc({**row["detail"], **(detail or {})}), self.now(), rid))
        return self.get(rid)

    def rows(self, limit: int = 200, mode: str | None = None) -> list[dict]:
        q = "SELECT * FROM steps" + (" WHERE mode=?" if mode else "") + " ORDER BY created DESC, rowid DESC LIMIT ?"
        return [self._row(r) for r in self.db.execute(q, ((mode, limit) if mode else (limit,))).fetchall()]

    def inflight(self) -> list[dict]:
        """Every live cross-chain transfer not yet reconciled."""
        q = f"SELECT * FROM steps WHERE mode='live' AND state='submitted' AND step IN ({','.join('?' * len(TRANSIT))}) ORDER BY created"
        return [self._row(r) for r in self.db.execute(q, TRANSIT).fetchall()]

    def sum(self, step: str, *, states=("confirmed",), mode: str = "live", since: float = 0, leg: str | None = None) -> int:
        q = (f"SELECT amount FROM steps WHERE step=? AND mode=? AND created>=? AND state IN ({','.join('?' * len(states))})"
             + (" AND leg=?" if leg else ""))
        args = (step, mode, since, *states) + ((leg,) if leg else ())
        return sum(int(r["amount"] or 0) for r in self.db.execute(q, args).fetchall())

    def today(self, step: str) -> int:
        """Live amount moved by `step` in the last 24 hours, in flight included: what the daily caps count."""
        return self.sum(step, states=("submitted", "confirmed"), since=self.now() - DAY)

    def needs_reconcile(self) -> bool:
        """A live action with an unknown outcome blocks money movement until the operator acknowledges it."""
        r = self.db.execute("SELECT 1 FROM steps WHERE mode='live' AND json_extract(detail,'$.outcome')='unknown' "
                            "AND json_extract(detail,'$.acknowledged') IS NULL LIMIT 1").fetchone()
        return r is not None

    def acknowledge(self, rid: str, note: str) -> dict:
        row = self.get(rid)
        if not row or row["detail"].get("outcome") != "unknown":
            raise ValueError("only an unknown outcome can be acknowledged")
        return self.update(rid, detail={"acknowledged": str(note)[:200]})

    def summary(self) -> dict:
        """Public totals, from confirmed live rows only."""
        s = lambda step, **kw: str(self.sum(step, **kw))  # noqa: E731
        burned = sum(int(json.loads(r["detail"]).get("burned") or 0) for r in self.db.execute(
            "SELECT detail FROM steps WHERE step='burn' AND mode='live' AND state='confirmed'").fetchall())
        return {"claimed_wei": s("claim"), "released_wei": s("release"), "bridged_wei": s("bridge"),
                "credited_usd": round(sum(float(r["detail"].get("usd") or 0) for r in self.rows(100000, "live")
                                          if r["step"] == "credit" and r["state"] == "confirmed"), 2),
                "returned_usdc8": s("return"), "burn_funded_wei": s("burn-fund"), "burn_spent_wei": s("burn"),
                "burned_tokens": str(burned)}

    def public(self, limit: int = 50) -> list[dict]:
        """Recent live rows for the status endpoint: public facts only (amounts, hashes, Relay ids)."""
        keep = ("burned", "min_out", "usd", "out_usd", "recipient", "outcome", "relay", "reason", "out_tx_hashes")
        return [{"step": r["step"], "state": r["state"], "leg": r["leg"], "asset": r["asset"], "amount": r["amount"],
                 "tx_hash": r["tx_hash"], "relay_request": r["relay_request"], "t": int(r["created"] * 1000),
                 "detail": {k: v for k, v in r["detail"].items() if k in keep}}
                for r in self.rows(limit, "live")]
