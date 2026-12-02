"""Public market data: the same three calls the site's /api/opportunities makes."""
from __future__ import annotations

from .opps import Opportunity, build_opportunities
from .venues.base import Http

HL_INFO = "https://api.hyperliquid.xyz/info"
LIGHTER_API = "https://mainnet.zklighter.elliot.ai/api/v1"


class Feed:
    def __init__(self, hl: Http | None = None, lighter: Http | None = None):
        self.hl = hl or Http(HL_INFO)
        self.lighter = lighter or Http(LIGHTER_API)

    def opportunities(self) -> list[Opportunity]:
        meta, ctxs = self.hl.request("POST", HL_INFO, json={"type": "metaAndAssetCtxs", "dex": "xyz"})
        funding = self.lighter.request("GET", "/funding-rates").get("funding_rates") or []
        books = self.lighter.request("GET", "/orderBookDetails").get("order_book_details") or []
        return build_opportunities(meta, ctxs, funding, books)
