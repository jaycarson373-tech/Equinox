"""Public market data: the same three calls the site's /api/opportunities makes.

An empty or malformed answer raises FeedError instead of looking like "no opportunities": the engine
then keeps every held pair as it is and opens nothing until the data is back.
"""
from __future__ import annotations

from .opps import Opportunity, build_opportunities
from .venues.base import Http, VenueError

HL_INFO = "https://api.hyperliquid.xyz/info"
LIGHTER_API = "https://mainnet.zklighter.elliot.ai/api/v1"


class FeedError(VenueError):
    pass


class Feed:
    def __init__(self, hl: Http | None = None, lighter: Http | None = None):
        self.hl = hl or Http(HL_INFO)
        self.lighter = lighter or Http(LIGHTER_API)

    def opportunities(self) -> list[Opportunity]:
        reply = self.hl.request("POST", HL_INFO, json={"type": "metaAndAssetCtxs", "dex": "xyz"})
        if not isinstance(reply, list) or len(reply) != 2 or not (reply[0] or {}).get("universe") or not reply[1]:
            raise FeedError("hyperliquid: metaAndAssetCtxs came back empty")
        meta, ctxs = reply
        funding = self.lighter.request("GET", "/funding-rates").get("funding_rates")
        books = self.lighter.request("GET", "/orderBookDetails").get("order_book_details")
        if not funding or not books:
            raise FeedError("lighter: funding rates or order books came back empty")
        return build_opportunities(meta, ctxs, funding, books)
