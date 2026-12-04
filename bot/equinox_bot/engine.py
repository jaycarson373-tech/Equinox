"""The strategy loop. Each step:

1. Kill switch: if it's set, close everything, retrying until both venues are flat, and stop trading.
2. Read both venues' positions and pair them up by market. That needs no market data, so a missing or
   partial feed never makes a held pair look like a stray.
3. Fix the book: close legs with no partner on the other venue (after a second look), trim legs that
   drifted apart, de-risk pairs near liquidation.
4. Exit pairs whose smoothed funding gap in our direction has faded, confirmed over several checks and
   at least two funding intervals. A pair with no market data this step is held, never closed for it.
5. Open the best new pairs: short the venue that pays more funding, long the other, same size.
"""
from __future__ import annotations

import json
import math
import time
from dataclasses import dataclass, field
from typing import Callable

from .config import Config
from .opps import HL, LIGHTER, Opportunity, market_of
from .venues.base import Position, TradingClient

VENUES = (HL, LIGHTER)
HOURS_A_YEAR_PCT = 8760 * 100


def log(event: str, **kw) -> None:
    print(json.dumps({"t": round(time.time()), "event": event, **kw}, default=str), flush=True)


def base_of(p: Position) -> float:
    return p.size_usd / p.mark if p.mark else 0.0


def liq_distance(p: Position) -> float | None:
    """How far the mark is from liquidation, as a fraction of the mark. None when the venue reports none."""
    if not p.liquidation or not p.mark:
        return None
    return abs(p.liquidation - p.mark) / p.mark


@dataclass
class FundingTracker:
    """Funding per market, averaged with an exponential time decay (about `tau_hours`), so one noisy
    snapshot can't open or close a pair. Tiny to persist: four numbers a market."""
    tau_hours: float = 8.0
    data: dict[str, list[float]] = field(default_factory=dict)   # market -> [sum_hl, sum_li, weight, first_t, last_t]

    @classmethod
    def load(cls, tau_hours: float, d: dict | None) -> "FundingTracker":
        return cls(tau_hours, {k: [float(x) for x in v] for k, v in (d or {}).items() if len(v) == 5})

    def dump(self) -> dict:
        return {k: [round(v[0], 12), round(v[1], 12), round(v[2], 6), round(v[3]), round(v[4])] for k, v in self.data.items()}

    def observe(self, opps: list[Opportunity], now: float) -> None:
        tau = self.tau_hours * 3600
        for o in opps:
            d = self.data.get(o.market)
            if d is None or now - d[4] > 3 * tau:           # new, or so stale it says nothing about now
                d = [0.0, 0.0, 0.0, now, now]
            k = math.exp(-max(0.0, now - d[4]) / tau)
            d[0] = d[0] * k + o.hl_funding_1h
            d[1] = d[1] * k + o.lighter_funding_1h
            d[2] = d[2] * k + 1.0
            d[4] = now
            self.data[o.market] = d

    def history_minutes(self, market: str) -> float:
        d = self.data.get(market)
        return (d[4] - d[3]) / 60 if d else 0.0

    def gap_apr(self, market: str, short_venue: str) -> float | None:
        """Smoothed funding APR (%) earned by being short `short_venue` and long the other."""
        d = self.data.get(market)
        if not d or d[2] <= 0:
            return None
        hl, li = d[0] / d[2], d[1] / d[2]
        return ((hl - li) if short_venue == HL else (li - hl)) * HOURS_A_YEAR_PCT


@dataclass
class Pair:
    market: str
    legs: dict[str, Position]            # venue -> position
    opp: Opportunity | None              # None when this step has no market data for it

    @property
    def short_venue(self) -> str | None:
        s = [v for v, p in self.legs.items() if p.side == "short"]
        return s[0] if len(s) == 1 else None

    @property
    def hedged(self) -> bool:
        return len(self.legs) == 2 and {p.side for p in self.legs.values()} == {"long", "short"}

    def notional(self) -> float:
        return max((p.size_usd for p in self.legs.values()), default=0.0)

    def price(self, venue: str) -> float:
        return self.opp.price(venue) if self.opp else self.legs[venue].mark


@dataclass
class Engine:
    cfg: Config
    venues: dict[str, TradingClient]
    exit_votes: dict[str, dict] = field(default_factory=dict)    # market -> {"n": checks, "since": first time}
    stray_votes: dict[str, int] = field(default_factory=dict)    # "venue|symbol" -> checks seen without a partner
    funding: FundingTracker | None = None
    stopped: bool = False
    notify: Callable[[str, dict], None] | None = None            # loud events: kill switch, errors, de-risk
    sleep: Callable[[float], None] = time.sleep

    def __post_init__(self):
        if self.funding is None:
            self.funding = FundingTracker(self.cfg.funding_smooth_hours)
        # state files written before exit votes carried a timestamp held plain counts
        self.exit_votes = {k: (v if isinstance(v, dict) else {"n": int(v), "since": time.time()})
                           for k, v in (self.exit_votes or {}).items()}

    # ------------------------------------------------------------------ helpers
    def _alert(self, event: str, **kw) -> None:
        log(event, **kw)
        if self.notify:
            try:
                self.notify(event, kw)
            except Exception as e:  # noqa: BLE001 - an alert must never break trading
                log("error", action="notify", error=f"{type(e).__name__}: {e}")

    def _kw(self, venue: str, opp: Opportunity | None) -> dict:
        return {"isolated": bool(opp and opp.hl_only_isolated)} if venue == HL else {}

    def book(self, opps: list[Opportunity]) -> tuple[list[Pair], list[tuple[str, Position]]]:
        """Group live positions by market, from the symbols alone. A market with legs on both venues is a
        pair (hedged or not); a leg alone on its market is a stray. Market data only gets attached."""
        by_market = {o.market: o for o in opps}
        legs: dict[str, dict[str, Position]] = {}
        for v in VENUES:
            for p in self.venues[v].positions():
                legs.setdefault(market_of(v, p.symbol), {})[v] = p
        pairs, strays = [], []
        for m, lg in legs.items():
            if len(lg) == 2:
                pairs.append(Pair(m, lg, by_market.get(m)))
            else:
                strays.extend(lg.items())
        return pairs, strays

    def pairs(self, opps: list[Opportunity]):
        return self.book(opps)

    def _close(self, venue: str, symbol: str, price: float, why: str) -> bool:
        try:
            f = self.venues[venue].close(symbol, price)
            log("close", venue=venue, symbol=symbol, why=why, size_usd=f and round(f.size_usd, 2))
            return True
        except Exception as e:  # noqa: BLE001 - SDKs raise more than VenueError; the caller re-checks
            self._alert("error", action="close", venue=venue, symbol=symbol, error=f"{type(e).__name__}: {e}")
            return False

    def _reduce(self, venue: str, p: Position, usd: float, price: float, why: str, opp) -> bool:
        if usd < self.cfg.min_order_usd:
            log("skip", action="reduce", venue=venue, symbol=p.symbol, usd=round(usd, 2), why="below the minimum order")
            return False
        side = "short" if p.side == "long" else "long"
        try:
            self.venues[venue].market(p.symbol, side, usd, price, reduce_only=True,
                                      slippage_bps=self.cfg.slippage_bps, **self._kw(venue, opp))
            log("reduce", venue=venue, symbol=p.symbol, usd=round(usd, 2), why=why)
            return True
        except Exception as e:  # noqa: BLE001
            self._alert("error", action="reduce", venue=venue, symbol=p.symbol, error=f"{type(e).__name__}: {e}")
            return False

    def _close_pair(self, pair: Pair, why: str) -> None:
        for v, p in pair.legs.items():
            self._close(v, p.symbol, pair.price(v), why)
        self.exit_votes.pop(pair.market, None)

    # ------------------------------------------------------------------ the step
    def step(self, opps: list[Opportunity], stop_requested: bool = False, now: float | None = None,
             feed_ok: bool = True) -> dict:
        """One pass. `feed_ok=False` means the market data couldn't be read: positions are still kept
        safe (strays, drift, liquidation), but nothing exits on funding and nothing opens."""
        now = now or time.time()
        if stop_requested:
            if not self.stopped:
                self._alert("kill_switch", why="kill switch set: closing every position")
            self.unwind(opps, "kill switch", quiet=self.stopped)
            self.stopped = True
            return {"stopped": True}
        self.stopped = False
        if feed_ok:
            self.funding.observe(opps, now)

        closed: set[str] = set()                 # markets closed this step are not reopened until the next
        pairs, strays = self.book(opps)
        by_market = {o.market: o for o in opps}
        lonely: list[tuple[str, Position, Opportunity | None]] = [(v, p, by_market.get(market_of(v, p.symbol))) for v, p in strays]
        live: list[Pair] = []
        for pair in pairs:
            if pair.hedged:
                live.append(pair)
            else:                                # both legs on the same side: nothing hedges them
                lonely.extend((v, p, pair.opp) for v, p in pair.legs.items())

        seen = set()
        for v, p, o in lonely:
            key = f"{v}|{p.symbol}"
            seen.add(key)
            n = self.stray_votes.get(key, 0) + 1
            self.stray_votes[key] = n
            market = market_of(v, p.symbol)
            if n >= self.cfg.stray_confirm:
                self._alert("stray", venue=v, symbol=p.symbol, size_usd=round(p.size_usd, 2), action="closing")
                self._close(v, p.symbol, o.price(v) if o else p.mark, "no hedge on the other venue")
                self.stray_votes.pop(key, None)
                self.exit_votes.pop(market, None)
                closed.add(market)
            else:
                log("stray", venue=v, symbol=p.symbol, size_usd=round(p.size_usd, 2), checks=n,
                    action=f"closing after {self.cfg.stray_confirm} checks")
                closed.add(market)
        self.stray_votes = {k: n for k, n in self.stray_votes.items() if k in seen}

        fixed = [pair for pair in live if self._fix(pair)]
        closed |= {pair.market for pair in live} - {pair.market for pair in fixed}

        # exits: the smoothed funding gap in our direction has faded, over enough checks and enough time
        kept: list[Pair] = []
        for pair in fixed:
            if pair.opp is None:
                log("hold", market=pair.market, why="no market data this step; held as is")
                kept.append(pair)
                continue
            if not feed_ok:
                kept.append(pair)
                continue
            gap = self.funding.gap_apr(pair.market, pair.short_venue)
            if gap is None:
                gap = pair.opp.gap_apr_for(pair.short_venue)
            if gap < self.cfg.exit_gap_apr:
                v = self.exit_votes.setdefault(pair.market, {"n": 0, "since": now})
                v["n"] += 1
            else:
                self.exit_votes.pop(pair.market, None)
            v = self.exit_votes.get(pair.market)
            if v and v["n"] >= self.cfg.exit_confirm and now - v["since"] >= self.cfg.exit_confirm_minutes * 60:
                self._close_pair(pair, f"gap {gap:.1f}% < {self.cfg.exit_gap_apr}%")
                closed.add(pair.market)
            else:
                kept.append(pair)

        opened = self._enter(opps, kept, closed, now) if feed_ok else 0
        return {"pairs": len(kept) + opened, "opened": opened}

    def _fix(self, pair: Pair) -> bool:
        """Trim drift between legs and de-risk legs near liquidation. False if the pair was closed."""
        o, cfg = pair.opp, self.cfg
        near = [(v, d) for v, p in pair.legs.items() if (d := liq_distance(p)) is not None and d < cfg.liq_buffer]
        if near:
            v, d = min(near, key=lambda x: x[1])
            isolated = any(p.isolated for p in pair.legs.values()) or bool(o and o.hl_only_isolated)
            half = min(p.size_usd for p in pair.legs.values()) / 2
            self._alert("derisk", market=pair.market, venue=v, distance_pct=round(d * 100, 2),
                        mark=pair.legs[v].mark, liquidation=pair.legs[v].liquidation)
            # Halving only helps in cross margin, and only if both halves stay above the minimum order.
            # Isolated margin keeps the same liquidation price at any size; very close calls get no second try.
            if isolated or d < cfg.liq_buffer / 2 or half < cfg.min_order_usd:
                why = "near liquidation (isolated margin)" if isolated else "near liquidation"
                self._close_pair(pair, why)
                return False
            for v2, p2 in pair.legs.items():
                self._reduce(v2, p2, p2.size_usd / 2, pair.price(v2), "near liquidation", o)
            return True
        (va, pa), (vb, pb) = pair.legs.items()
        ba, bb = base_of(pa), base_of(pb)
        big = max(ba, bb)
        if big > 0 and abs(ba - bb) / big > cfg.rebalance_drift:
            v, p = (va, pa) if ba > bb else (vb, pb)
            self._reduce(v, p, abs(ba - bb) * pair.price(v), pair.price(v), "legs drifted apart", o)
        return True

    def capacity_usd(self) -> float:
        """Notional per leg the whole book may carry: the smaller venue's usable margin x leverage x utilization."""
        eq = min(self.venues[v].margin_usd() for v in VENUES)
        return max(0.0, eq) * self.cfg.leverage * self.cfg.utilization

    def entry_gap(self, o: Opportunity) -> float:
        """The gap an entry is judged on: the lower of now and the smoothed average, so a spike alone can't open."""
        sm = self.funding.gap_apr(o.market, o.short_venue)
        return o.funding_gap_apr if sm is None else min(o.funding_gap_apr, sm)

    def edge_bps(self, o: Opportunity, gap_apr: float | None = None) -> float:
        """Expected bps over the hold horizon: funding, plus the price gap if we short the rich venue,
        minus fees and spread to get in and out."""
        gap = self.entry_gap(o) if gap_apr is None else gap_apr
        funding = gap / 100 * self.cfg.hold_days / 365 * 10_000
        basis = o.price_gap_bps if o.short_venue == o.rich_venue else -o.price_gap_bps
        return funding + basis - self.cfg.round_trip_cost_bps()

    def candidates(self, opps: list[Opportunity], held: set[str], require_history: bool = True) -> list[Opportunity]:
        cfg = self.cfg
        out = []
        for o in opps:
            if o.market in held or o.liquidity_usd < cfg.min_liquidity_usd:
                continue
            if require_history and self.funding.history_minutes(o.market) < cfg.min_history_minutes:
                continue
            if self.entry_gap(o) >= cfg.min_gap_apr and self.edge_bps(o) > 0:
                out.append(o)
        return out

    def _enter(self, opps: list[Opportunity], held_pairs: list[Pair], skip: set[str], now: float) -> int:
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
            got = self._open(o, size)
            if got:
                used += got
                opened += 1
        return opened

    def _open(self, o: Opportunity, size_usd: float) -> float:
        """Hyperliquid first (it reports the exact fill), then the same base amount on Lighter. Lighter
        reports what actually filled; Hyperliquid is trimmed to match, and closed if Lighter filled nothing.
        Returns the notional opened (0 when nothing is left open)."""
        cfg = self.cfg
        first, second = HL, LIGHTER
        side = {o.short_venue: "short", o.long_venue: "long"}
        try:
            f1 = self.venues[first].market(o.symbol(first), side[first], size_usd, o.price(first),
                                           slippage_bps=cfg.slippage_bps, **self._kw(first, o))
        except Exception as e:  # noqa: BLE001
            log("error", action="open", venue=first, market=o.market, error=f"{type(e).__name__}: {e}")
            return 0.0
        base1 = f1.size_usd / f1.price
        try:
            f2 = self.venues[second].market(o.symbol(second), side[second], base1 * o.price(second), o.price(second),
                                            slippage_bps=cfg.slippage_bps)
            base2 = f2.size_usd / f2.price if f2.price else 0.0
        except Exception as e:  # noqa: BLE001
            self._alert("error", action="open", venue=second, market=o.market, error=f"{type(e).__name__}: {e}")
            self._close(first, o.symbol(first), o.price(first), "second leg failed")
            return 0.0
        if base2 <= 0:
            log("unfilled", venue=second, market=o.market, why="IOC did not fill; closing the first leg")
            self._close(first, o.symbol(first), o.price(first), "second leg did not fill")
            return 0.0
        if base2 * o.price(second) < cfg.min_order_usd:
            log("unfilled", venue=second, market=o.market, filled_base=base2, why="filled below the minimum order; closing both")
            self._close(first, o.symbol(first), o.price(first), "second leg filled too little")
            self._close(second, o.symbol(second), o.price(second), "second leg filled too little")
            return 0.0
        excess = (base1 - base2) * o.price(first)
        if excess >= cfg.min_order_usd:
            log("partial", venue=second, market=o.market, filled_base=base2, wanted_base=base1)
            p1 = next((p for p in self.venues[first].positions() if p.symbol == o.symbol(first)), None)
            if p1:
                self._reduce(first, p1, excess, o.price(first), "second leg filled partly", o)
        usd = base2 * o.price(first)
        log("open", market=o.market, short=o.short_venue, long=o.long_venue, usd=round(usd, 2),
            gap_apr=o.funding_gap_apr, entry_gap_apr=round(self.entry_gap(o), 2), price_gap_bps=o.price_gap_bps,
            edge_bps=round(self.edge_bps(o), 1))
        return usd

    def exposure(self) -> list[str] | None:
        """Open legs on both venues as "venue symbol", or None if a venue couldn't be read."""
        out = []
        for v in VENUES:
            try:
                out += [f"{v} {p.symbol}" for p in self.venues[v].positions()]
            except Exception as e:  # noqa: BLE001
                log("error", action="positions", venue=v, error=f"{type(e).__name__}: {e}")
                return None
        return out

    def unwind(self, opps: list[Opportunity], why: str, max_rounds: int | None = None, quiet: bool = False) -> bool:
        """Close every position on both venues and keep at it, with backoff, until both report flat.
        Never returns with exposure left unless `max_rounds` (tests, one-off commands) says so."""
        prices = {(HL, o.hl_symbol): o.hl_price for o in opps} | {(LIGHTER, o.lighter_symbol): o.lighter_price for o in opps}
        rounds = 0
        while True:
            for v in VENUES:
                try:
                    legs = self.venues[v].positions()
                except Exception as e:  # noqa: BLE001
                    log("error", action="positions", venue=v, error=f"{type(e).__name__}: {e}")
                    continue
                for p in legs:
                    quiet = False
                    self._close(v, p.symbol, prices.get((v, p.symbol), p.mark), why)
            left = self.exposure()
            if left == []:
                if not quiet:
                    log("unwound", why=why, rounds=rounds + 1)
                return True
            rounds += 1
            wait = min(60.0, 2.0 ** rounds)
            self._alert("unwind_incomplete", why=why, round=rounds, open_legs=left if left is not None else "unreadable",
                        retry_in_s=wait)
            if max_rounds is not None and rounds >= max_rounds:
                return False
            self.sleep(wait)

    def nav_usd(self) -> float:
        return sum(self.venues[v].equity_usd() for v in VENUES)

    def margin_report(self) -> list[dict]:
        """Per venue: equity, open notional and effective leverage, flagged when it runs above the alert level."""
        out = []
        for v in VENUES:
            eq = self.venues[v].equity_usd()
            notional = sum(p.size_usd for p in self.venues[v].positions())
            lev = notional / eq if eq > 0 else (math.inf if notional else 0.0)
            out.append({"venue": v, "equity_usd": round(eq, 2), "notional_usd": round(notional, 2),
                        "leverage": round(lev, 2) if math.isfinite(lev) else None,
                        "low": lev > self.cfg.low_margin_leverage})
        return out
