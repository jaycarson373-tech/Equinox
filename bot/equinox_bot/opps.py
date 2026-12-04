"""Market-neutral pairs on real-world-asset perps: Hyperliquid's HIP-3 "xyz" dex vs Lighter.

Same logic as api/_opps.ts (the site's live board), so the bot trades what the site shows.
Pure functions, no network.
"""
from __future__ import annotations

from dataclasses import dataclass

HL, LIGHTER = "Hyperliquid", "Lighter"

# Hyperliquid xyz names that differ on Lighter. Same-name stocks need no entry.
RENAMES = {
    "GOLD": "XAU", "SILVER": "XAG", "PLATINUM": "XPT", "PALLADIUM": "XPD", "COPPER": "XCU",
    "CL": "WTI", "SP500": "US500", "XYZ100": "US100", "EUR": "EURUSD",
    "SMSN": "SAMSUNGUSD", "HYUNDAI": "HYUNDAIUSD", "SKHX": "SKHYNIXUSD",
}
COMMODITIES = {"GOLD", "SILVER", "PLATINUM", "PALLADIUM", "COPPER", "CL", "BRENTOIL", "NATGAS"}
FX = {"EUR"}
INDEXES = {"SP500", "XYZ100", "EWY"}
MAX_PRICE_MISMATCH = 0.03          # >3% apart means it isn't the same contract
LIGHTER_TO_MARKET = {v: k for k, v in RENAMES.items()}


def market_of(venue: str, symbol: str) -> str:
    """The market a venue's symbol belongs to, from the symbol alone (no live data needed):
    Hyperliquid "xyz:GOLD" and Lighter "XAU" are both "GOLD"."""
    if venue == HL:
        return symbol.removeprefix("xyz:")
    return LIGHTER_TO_MARKET.get(symbol, symbol)


def classify(base: str) -> str:
    if base in COMMODITIES:
        return "Commodities"
    if base in FX:
        return "FX"
    if base in INDEXES:
        return "Indexes"
    return "Equities"


@dataclass
class Opportunity:
    market: str
    asset_class: str
    hl_symbol: str
    lighter_symbol: str
    hl_funding_1h: float           # fraction per hour, positive = longs pay shorts
    lighter_funding_1h: float
    funding_gap_apr: float         # % a year earned by shorting the higher-funding venue
    short_venue: str
    long_venue: str
    price_gap_bps: float
    rich_venue: str                # the venue with the higher price
    hl_price: float
    lighter_price: float
    liquidity_usd: float           # smaller of the two venues' open interest
    hl_only_isolated: bool = False

    def price(self, venue: str) -> float:
        return self.hl_price if venue == HL else self.lighter_price

    def symbol(self, venue: str) -> str:
        return self.hl_symbol if venue == HL else self.lighter_symbol

    def gap_apr_for(self, short_venue: str) -> float:
        """Funding APR (%) earned by a pair that is short `short_venue` and long the other.
        Negative when that direction now pays."""
        hl, li = self.hl_funding_1h, self.lighter_funding_1h
        diff = (hl - li) if short_venue == HL else (li - hl)
        return diff * 8760 * 100


def build_opportunities(hl_meta: dict, hl_ctxs: list, lighter_funding: list, lighter_books: list) -> list[Opportunity]:
    l_fund = {r["symbol"]: float(r["rate"]) / 8 for r in lighter_funding if r.get("exchange") == "lighter"}
    l_book = {b["symbol"]: b for b in lighter_books if b.get("market_type") == "perp" and b.get("status") == "active"}
    out: list[Opportunity] = []
    for i, u in enumerate(hl_meta.get("universe") or []):
        if u.get("isDelisted"):
            continue
        base = u["name"].removeprefix("xyz:")
        ls = RENAMES.get(base, base)
        book, lh = l_book.get(ls), l_fund.get(ls)
        ctx = hl_ctxs[i] if i < len(hl_ctxs) else None
        if book is None or lh is None or not ctx:
            continue
        hl_price = float(ctx.get("markPx") or 0)
        l_price = float(book.get("mark_price") or book.get("last_trade_price") or 0)
        if hl_price <= 0 or l_price <= 0:
            continue
        mid = (hl_price + l_price) / 2
        if abs(hl_price - l_price) / mid > MAX_PRICE_MISMATCH:
            continue
        hl_h = float(ctx.get("funding") or 0)
        hl_higher = hl_h >= lh
        out.append(Opportunity(
            market=base, asset_class=classify(base), hl_symbol=u["name"], lighter_symbol=ls,
            hl_funding_1h=hl_h, lighter_funding_1h=lh,
            funding_gap_apr=round(abs(hl_h - lh) * 8760 * 100, 2),
            short_venue=HL if hl_higher else LIGHTER, long_venue=LIGHTER if hl_higher else HL,
            price_gap_bps=round(abs(hl_price - l_price) / mid * 10_000, 2),
            rich_venue=HL if hl_price >= l_price else LIGHTER,
            hl_price=hl_price, lighter_price=l_price,
            liquidity_usd=round(min(float(ctx.get("openInterest") or 0) * hl_price,
                                    float(book.get("open_interest") or 0) * l_price)),
            hl_only_isolated=bool(u.get("onlyIsolated")) or u.get("marginMode") in ("noCross", "strictIsolated"),
        ))
    return sorted(out, key=lambda o: o.funding_gap_apr, reverse=True)
