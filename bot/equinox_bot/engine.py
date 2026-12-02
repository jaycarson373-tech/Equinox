"""The strategy loop. Each step:

1. Kill switch: if the STOP file exists, close everything and stop.
2. Read live pairs and both venues' positions.
3. Fix the book: close orphan legs, trim legs that drifted apart, de-risk legs near liquidation.
4. Exit pairs whose funding gap in our direction has faded (confirmed over several checks).
5. Open the best new pairs: short the venue that pays more funding, long the other, same size.
"""
from __future__ import annotations

import json
import time
from dataclasses import dataclass, field

from .config import Config
from .opps import HL, LIGHTER, Opportunity
from .venues.base import Position, TradingClient, VenueError

VENUES = (HL, LIGHTER)


def log(event: str, **kw) -> None:
    print(json.dumps({"t": round(time.time()), "event": event, **kw}, default=str), flush=True)


def base_of(p: Position) -> float:
    return p.size_usd / p.mark if p.mark else 0.0


@dataclass
class Pair:
    market: str
    legs: dict[str, Position]            # venue -> position
    opp: Opportunity | None

    @property
    def short_venue(self) -> str | None:
        s = [v for v, p in self.legs.items() if p.side == "short"]
        return s[0] if len(s) == 1 else None

    @property
    def hedged(self) -> bool:
        return len(self.legs) == 2 and {p.side for p in self.legs.values()} == {"long", "short"}

    def notional(self) -> float:
        return max((p.size_usd for p in self.legs.values()), default=0.0)


@dataclass
class Engine:
    cfg: Config
    venues: dict[str, TradingClient]
    exit_votes: dict[str, int] = field(default_factory=dict)
    stopped: bool = False

    # ------------------------------------------------------------------ helpers
    def _kw(self, venue: str, opp: Opportunity | None) -> dict:
        return {"isolated": bool(opp and opp.hl_only_isolated)} if venue == HL else {}

    def pairs(self, opps: list[Opportunity]) -> tuple[list[Pair], list[tuple[str, Position]]]:
        """Group live positions into pairs by market. Positions on markets we can't match are strays."""
        by_sym = {(HL, o.hl_symbol): o for o in opps} | {(LIGHTER, o.lighter_symbol): o for o in opps}
        pairs: dict[str, Pair] = {}
        strays: list[tuple[str, Position]] = []
        for v in VENUES:
            for p in self.venues[v].positions():
                o = by_sym.get((v, p.symbol))
                if o is None:
                    strays.append((v, p))
                    continue
                pairs.setdefault(o.market, Pair(o.market, {}, o)).legs[v] = p
        return list(pairs.values()), strays

    def _close(self, venue: str, symbol: str, price: float, why: str) -> None:
        try:
            f = self.venues[venue].close(symbol, price)
            log("close", venue=venue, symbol=symbol, why=why, size_usd=f and round(f.size_usd, 2))
        except VenueError as e:
            log("error", action="close", venue=venue, symbol=symbol, error=str(e))

    def _reduce(self, venue: str, p: Position, usd: float, price: float, why: str, opp) -> None:
        side = "short" if p.side == "long" else "long"
        try:
            self.venues[venue].market(p.symbol, side, usd, price, reduce_only=True,
                                      slippage_bps=self.cfg.slippage_bps, **self._kw(venue, opp))
            log("reduce", venue=venue, symbol=p.symbol, usd=round(usd, 2), why=why)
        except VenueError as e:
            log("error", action="reduce", venue=venue, symbol=p.symbol, error=str(e))

    # ------------------------------------------------------------------ the step
    def step(self, opps: list[Opportunity], stop_requested: bool = False) -> dict:
        if stop_requested:
            self.unwind(opps, "kill switch")
            self.stopped = True
            return {"stopped": True}

        closed: set[str] = set()                 # markets closed this step are not reopened until the next
        pairs, strays = self.pairs(opps)
        for v, p in strays:
            self._close(v, p.symbol, p.mark, "no matching pair on the other venue")

        live: list[Pair] = []
        for pair in pairs:
            o = pair.opp
            if not pair.hedged:
                for v, p in pair.legs.items():
                    self._close(v, p.symbol, o.price(v), "unhedged leg")
                self.exit_votes.pop(pair.market, None)
                closed.add(pair.market)
                continue
            if self._fix(pair):
                live.append(pair)

        # exits: funding gap in our direction has faded, confirmed over several checks
        kept: list[Pair] = []
        for pair in live:
            gap = pair.opp.gap_apr_for(pair.short_venue)
            if gap < self.cfg.exit_gap_apr:
                self.exit_votes[pair.market] = self.exit_votes.get(pair.market, 0) + 1
            else:
                self.exit_votes.pop(pair.market, None)
            if self.exit_votes.get(pair.market, 0) >= self.cfg.exit_confirm:
                for v, p in pair.legs.items():
                    self._close(v, p.symbol, pair.opp.price(v), f"gap {gap:.1f}% < {self.cfg.exit_gap_apr}%")
                self.exit_votes.pop(pair.market, None)
                closed.add(pair.market)
            else:
                kept.append(pair)

        opened = self._enter(opps, kept, closed)
        return {"pairs": len(kept) + opened, "opened": opened}

    def _fix(self, pair: Pair) -> bool:
        """Trim drift between legs and de-risk legs near liquidation. False if the pair was closed."""
        o, cfg = pair.opp, self.cfg
        (va, pa), (vb, pb) = pair.legs.items()
        ba, bb = base_of(pa), base_of(pb)
        big = max(ba, bb)
        if big > 0 and abs(ba - bb) / big > cfg.rebalance_drift:
            v, p = (va, pa) if ba > bb else (vb, pb)
            usd = abs(ba - bb) * o.price(v)
            if usd >= cfg.min_order_usd:
                self._reduce(v, p, usd, o.price(v), "legs drifted apart", o)
        for v, p in pair.legs.items():
            if p.liquidation and p.mark and abs(p.liquidation - p.mark) / p.mark < cfg.liq_buffer:
                log("derisk", market=pair.market, venue=v, mark=p.mark, liquidation=p.liquidation)
                for v2, p2 in pair.legs.items():
                    self._reduce(v2, p2, p2.size_usd / 2, o.price(v2), "near liquidation", o)
                break
        return True

    def capacity_usd(self) -> float:
        """Notional per leg the whole book may carry: the smaller venue's equity x leverage x utilization."""
        eq = min(self.venues[v].equity_usd() for v in VENUES)
        return max(0.0, eq) * self.cfg.leverage * self.cfg.utilization

    def edge_bps(self, o: Opportunity) -> float:
        """Expected bps over the hold horizon: funding, plus the price gap if we short the rich venue,
        minus fees and spread to get in and out."""
        funding = o.funding_gap_apr / 100 * self.cfg.hold_days / 365 * 10_000
        basis = o.price_gap_bps if o.short_venue == o.rich_venue else -o.price_gap_bps
        return funding + basis - self.cfg.round_trip_cost_bps()

    def candidates(self, opps: list[Opportunity], held: set[str]) -> list[Opportunity]:
        cfg = self.cfg
        return [o for o in opps
                if o.market not in held and o.funding_gap_apr >= cfg.min_gap_apr
                and o.liquidity_usd >= cfg.min_liquidity_usd and self.edge_bps(o) > 0]

    def _enter(self, opps: list[Opportunity], held_pairs: list[Pair], skip: set[str] = frozenset()) -> int:
        cfg = self.cfg
        slots = cfg.max_pairs - len(held_pairs)
        if slots <= 0:
            return 0
        cap = self.capacity_usd()
        used = sum(p.notional() for p in held_pairs)
        per_pair = min(cfg.max_pair_usd, cap / cfg.max_pairs)
        opened = 0
        for o in self.candidates(opps, {p.market for p in held_pairs} | set(skip))[:slots]:
            size = min(per_pair, cap - used, o.liquidity_usd * cfg.max_oi_share)
            if size < cfg.min_order_usd:
                break
            if self._open(o, size):
                used += size
                opened += 1
        return opened

    def _open(self, o: Opportunity, size_usd: float) -> bool:
        """Hyperliquid first (it reports the exact fill), then the same base amount on Lighter.
        If the second leg fails, the first is closed so the book is never left one-sided."""
        cfg = self.cfg
        first, second = HL, LIGHTER
        side = {o.short_venue: "short", o.long_venue: "long"}
        try:
            f1 = self.venues[first].market(o.symbol(first), side[first], size_usd, o.price(first),
                                           slippage_bps=cfg.slippage_bps, **self._kw(first, o))
        except VenueError as e:
            log("error", action="open", venue=first, market=o.market, error=str(e))
            return False
        base = f1.size_usd / f1.price
        try:
            self.venues[second].market(o.symbol(second), side[second], base * o.price(second), o.price(second),
                                       slippage_bps=cfg.slippage_bps)
        except VenueError as e:
            log("error", action="open", venue=second, market=o.market, error=str(e))
            self._close(first, o.symbol(first), o.price(first), "second leg failed")
            return False
        log("open", market=o.market, short=o.short_venue, long=o.long_venue, usd=round(f1.size_usd, 2),
            gap_apr=o.funding_gap_apr, price_gap_bps=o.price_gap_bps, edge_bps=round(self.edge_bps(o), 1))
        return True

    def unwind(self, opps: list[Opportunity], why: str) -> None:
        prices = {(HL, o.hl_symbol): o.hl_price for o in opps} | {(LIGHTER, o.lighter_symbol): o.lighter_price for o in opps}
        for v in VENUES:
            for p in self.venues[v].positions():
                self._close(v, p.symbol, prices.get((v, p.symbol), p.mark), why)
        log("unwound", why=why)

    def nav_usd(self) -> float:
        return sum(self.venues[v].equity_usd() for v in VENUES)
