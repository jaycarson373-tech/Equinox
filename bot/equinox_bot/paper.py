"""Paper venue: fills at the live mark plus an assumed spread, charges taker fees, and accrues
real funding from the live rates every step. Same interface as the live traders."""
from __future__ import annotations

import time

from .venues.base import Fill, Position, TradingClient, VenueError


class PaperVenue(TradingClient):
    def __init__(self, venue: str, cash: float, fee_bps: float, spread_bps: float, state: dict | None = None):
        self.venue = venue
        self.fee_bps = fee_bps
        self.spread_bps = spread_bps
        s = state or {}
        self.cash = float(s.get("cash", cash))
        self.pos: dict[str, dict] = s.get("pos", {})       # symbol -> {base (signed), entry}
        self.marks: dict[str, float] = s.get("marks", {})
        self.funding_paid = float(s.get("funding", 0.0))   # positive = we received
        self.fees = float(s.get("fees", 0.0))
        self.last_accrual = float(s.get("last_accrual", time.time()))

    def dump(self) -> dict:
        return {"cash": self.cash, "pos": self.pos, "marks": self.marks, "funding": self.funding_paid,
                "fees": self.fees, "last_accrual": self.last_accrual}

    def update(self, marks: dict[str, float], funding_1h: dict[str, float], now: float | None = None) -> None:
        """New marks, and funding for the time since the last update (longs pay positive rates)."""
        now = now or time.time()
        hours = max(0.0, (now - self.last_accrual) / 3600)
        for sym, p in self.pos.items():
            mark = marks.get(sym, self.marks.get(sym, p["entry"]))
            rate = funding_1h.get(sym, 0.0)
            pay = p["base"] * mark * rate * hours           # long (base>0) pays when rate>0
            self.cash -= pay
            self.funding_paid -= pay
        self.marks.update(marks)
        self.last_accrual = now

    def _upnl(self, sym: str) -> float:
        p = self.pos[sym]
        return p["base"] * (self.marks.get(sym, p["entry"]) - p["entry"])

    def positions(self) -> list[Position]:
        out = []
        for sym, p in self.pos.items():
            mark = self.marks.get(sym, p["entry"])
            out.append(Position(symbol=sym, side="long" if p["base"] > 0 else "short",
                                size_usd=abs(p["base"]) * mark, entry=p["entry"], mark=mark, upnl=self._upnl(sym)))
        return out

    def equity_usd(self) -> float:
        return self.cash + sum(self._upnl(s) for s in self.pos)

    def market(self, symbol, side, size_usd, ref_price, *, reduce_only=False, slippage_bps=30.0, **_) -> Fill:
        if ref_price <= 0 or size_usd <= 0:
            raise VenueError(f"paper: bad order {symbol} {size_usd} @ {ref_price}")
        sign = 1 if side == "long" else -1
        px = ref_price * (1 + sign * self.spread_bps / 10_000)
        base = size_usd / ref_price
        cur = self.pos.get(symbol)
        if reduce_only:
            if not cur or (cur["base"] > 0) == (sign > 0):
                raise VenueError(f"paper: nothing to reduce on {symbol}")
            base = min(base, abs(cur["base"]))
        fee = base * px * self.fee_bps / 10_000
        self.cash -= fee
        self.fees += fee
        self._apply(symbol, sign * base, px)
        self.marks.setdefault(symbol, ref_price)
        return Fill(symbol=symbol, side=side, price=px, size_usd=base * px, fee_usd=fee)

    def _apply(self, sym: str, delta: float, px: float) -> None:
        cur = self.pos.get(sym)
        if not cur:
            self.pos[sym] = {"base": delta, "entry": px}
            return
        b0, e0 = cur["base"], cur["entry"]
        b1 = b0 + delta
        if b0 * delta > 0:                                   # adding
            cur["entry"] = (b0 * e0 + delta * px) / b1
        else:                                                # reducing: realize the closed part
            closed = min(abs(delta), abs(b0))
            self.cash += closed * (px - e0) * (1 if b0 > 0 else -1)
            if abs(delta) > abs(b0):                         # flipped
                cur["entry"] = px
        if abs(b1) < 1e-12:
            del self.pos[sym]
        else:
            cur["base"] = b1

    def close(self, symbol, ref_price) -> Fill | None:
        cur = self.pos.get(symbol)
        if not cur:
            return None
        side = "short" if cur["base"] > 0 else "long"
        return self.market(symbol, side, abs(cur["base"]) * ref_price, ref_price, reduce_only=True)
