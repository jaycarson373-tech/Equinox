from __future__ import annotations

import time
from dataclasses import dataclass, field

import requests


@dataclass
class Quote:
    symbol: str
    bid: float
    ask: float
    funding_1h: float            # fraction per hour; positive = longs pay shorts
    open_interest_usd: float = 0.0
    volume_24h_usd: float = 0.0

    @property
    def mid(self) -> float:
        return (self.bid + self.ask) / 2


@dataclass
class Position:
    symbol: str
    side: str                    # "long" | "short"
    size_usd: float
    entry: float
    mark: float = 0.0
    upnl: float = 0.0
    liquidation: float | None = None
    isolated: bool = False       # isolated margin: shrinking the position doesn't move its liquidation price
    funding_usd: float = 0.0     # funding received on this position since it opened (negative = paid)


@dataclass
class Fill:
    symbol: str
    side: str
    price: float
    size_usd: float
    fee_usd: float = 0.0
    order_id: str = ""
    raw: dict = field(default_factory=dict)


class VenueError(RuntimeError):
    pass


class Http:
    """requests with timeouts, retry on 429/5xx, and JSON decoding."""

    def __init__(self, base: str, timeout: float = 15.0):
        self.base = base.rstrip("/")
        self.timeout = timeout
        self.s = requests.Session()
        self.s.headers.update({"User-Agent": "equinox-bot/1.0", "Accept": "application/json"})

    def request(self, method: str, path: str, *, params=None, json=None, headers=None, tries: int = 3):
        url = path if path.startswith("http") else f"{self.base}{path}"
        last = None
        for attempt in range(tries):
            try:
                r = self.s.request(method, url, params=params, json=json, headers=headers, timeout=self.timeout)
            except requests.RequestException as e:
                last = e
                time.sleep(0.5 * (attempt + 1))
                continue
            if r.status_code == 429 or r.status_code >= 500:
                last = VenueError(f"{method} {url} -> {r.status_code}: {r.text[:200]}")
                time.sleep(float(r.headers.get("Retry-After", 0.7 * (attempt + 1))))
                continue
            try:
                body = r.json()
            except ValueError:
                body = {"_text": r.text}
            if r.status_code >= 400:
                raise VenueError(f"{method} {url} -> {r.status_code}: {str(body)[:300]}")
            return body
        raise VenueError(str(last))


class MarketData:
    """Read-only side of a venue."""
    name = "base"
    tradable = False

    def quotes(self) -> dict[str, Quote]:
        raise NotImplementedError



class TradingClient:
    """Authenticated side, bound to one account (wallet + optional subaccount)."""
    venue = "base"

    def positions(self) -> list[Position]:
        raise NotImplementedError

    def equity_usd(self) -> float:
        raise NotImplementedError

    def margin_usd(self) -> float:
        """Collateral the bot can actually trade with on this venue. Defaults to equity."""
        return self.equity_usd()

    def action_needed(self) -> list[dict]:
        """Things only the operator can do (e.g. move funds with the main wallet). Empty when none."""
        return []

    def market(self, symbol: str, side: str, size_usd: float, ref_price: float, *,
               reduce_only: bool = False, slippage_bps: float = 30.0) -> Fill:
        raise NotImplementedError

    def close(self, symbol: str, ref_price: float) -> Fill | None:
        raise NotImplementedError

    def post_only(self, symbol: str, side: str, size_usd: float, price: float) -> str:
        raise VenueError(f"{self.venue}: post-only quoting not supported")

    def cancel_all(self, symbol: str | None = None) -> None:
        pass

    def set_leverage(self, symbol: str, leverage: float) -> None:
        pass

    def points(self) -> float | None:
        return None
