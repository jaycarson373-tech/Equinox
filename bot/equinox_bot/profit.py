"""The profit ledger: how much of the desks' equity is profit, and how it splits.

Capital is what went into the desks: the trading fees sent over, plus profit already compounded.
Profit is equity above that. When it reaches EQX_DISTRIBUTE_MIN_USD the bot logs `distribution_due`:
  - the burn share (EQX_BURN_PCT, default 70%) is to be withdrawn to the Solana buyback wallet,
    where `npm run buyback` swaps it for EQX and burns it;
  - the compound share stays on the desks and becomes capital, so it keeps earning.

Withdrawals from Hyperliquid need the main wallet (the bot's agent key can't withdraw), so moving the
burn share is a deliberate step. Record it with `python -m equinox_bot distribute` once it's sent.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import time


@dataclass
class Ledger:
    capital_usd: float = 0.0            # fees deposited + profit compounded
    burned_usd: float = 0.0             # profit sent to buyback & burn
    compounded_usd: float = 0.0         # profit kept on the desks
    history: list[dict] = field(default_factory=list)

    @classmethod
    def load(cls, d: dict | None) -> "Ledger":
        d = d or {}
        return cls(float(d.get("capital_usd", 0)), float(d.get("burned_usd", 0)), float(d.get("compounded_usd", 0)), list(d.get("history", [])))

    def dump(self) -> dict:
        return {"capital_usd": round(self.capital_usd, 2), "burned_usd": round(self.burned_usd, 2),
                "compounded_usd": round(self.compounded_usd, 2), "history": self.history[-200:]}

    def deposit(self, usd: float, note: str = "fees") -> None:
        """Fees (or any capital) moved onto the desks."""
        if usd <= 0:
            raise ValueError("deposit must be positive")
        self.capital_usd += usd
        self.history.append({"t": int(time.time()), "kind": "deposit", "usd": round(usd, 2), "note": note})

    def profit(self, equity_usd: float) -> float:
        return equity_usd - self.capital_usd

    def split(self, equity_usd: float, burn_pct: float) -> tuple[float, float]:
        """(to burn, to compound) for the profit right now. Nothing when the desks are at or below capital."""
        p = max(0.0, self.profit(equity_usd))
        burn = round(p * burn_pct / 100, 2)
        return burn, round(p - burn, 2)

    def distribute(self, equity_usd: float, burn_pct: float) -> dict:
        """Book a distribution: the compound share becomes capital; the burn share leaves the desks."""
        burn, keep = self.split(equity_usd, burn_pct)
        if burn + keep <= 0:
            raise ValueError("no profit to distribute")
        self.capital_usd += keep
        self.burned_usd += burn
        self.compounded_usd += keep
        entry = {"t": int(time.time()), "kind": "distribution", "burn_usd": burn, "compound_usd": keep, "equity_usd": round(equity_usd, 2)}
        self.history.append(entry)
        return entry
