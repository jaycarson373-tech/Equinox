"""Lighter (zk-rollup perp DEX on Ethereum). Docs: https://docs.lighter.xyz/developers

Market data is public REST on https://mainnet.zklighter.elliot.ai/api/v1.

Auth: Lighter "API keys" are their own keypairs (not the Ethereum key), registered once to
one account index under an API-key index 4..254 (0..3 are reserved for Lighter's web/mobile
apps). Every transaction (order, cancel, leverage) is signed locally by the official signer
library shipped in `lighter-sdk` (a Go binary loaded via ctypes) and POSTed form-encoded to
/api/v1/sendTx. An API key can trade, cancel and change leverage, and can do "secure
withdrawals" that only go back to the account's own L1 address; it cannot transfer to
another owner or do fast withdrawals (those also need the Ethereum key).

What the bot needs:
  - API key private key  (secret, 0x + 80 hex chars)          -> env var named by key_env
  - account_index        (integer; master account or sub-account)
  - api_key_index        (integer 4..254 the key was registered under)
  - wallet               (your Ethereum L1 address; used to look up account_index if omitted)

Nonces: one stream per API key. A rejected sendTx does NOT consume the nonce, so we only
advance locally on code 200 and re-sync from /nextNonce on any error or after 30 s idle.
Use a dedicated api_key_index for the bot so the web app and bot never fight over nonces.

sendTx is geo-restricted: from a restricted jurisdiction the API answers code 20558
("You are accessing Lighter from a restricted jurisdiction"). Reads still work there.
Run the bot from a region Lighter serves.
"""
from __future__ import annotations

import math
import threading
import time
from decimal import ROUND_CEILING, ROUND_FLOOR, Decimal

from .base import Fill, Http, MarketData, Position, Quote, TradingClient, VenueError

HOST = "https://mainnet.zklighter.elliot.ai"
BASE = HOST + "/api/v1"
CHAIN_ID = 304                       # mainnet L2 chain id used in signatures (testnet: 300)

# order enums (docs: Signing Transactions -> Order parameters)
ORDER_LIMIT, ORDER_MARKET = 0, 1
TIF_IOC, TIF_GTT, TIF_POST_ONLY = 0, 1, 2
CANCEL_ALL_IMMEDIATE = 0
ALL_MARKETS = 255
MARGIN_CROSS = 0
MAX_CLIENT_ORDER_INDEX = 2 ** 48 - 1
GEO_BLOCKED = 20558
INVALID_NONCE = 21104


# --- unit conversion (pure, unit-tested) --------------------------------------------------

def funding_1h_from_8h(rate_8h: float) -> float:
    """/api/v1/funding-rates returns, for every venue, a signed FRACTION PER 8 HOURS
    (positive = longs pay shorts). Lighter itself settles every hour, charging
    clamp(premium)/8 each hour (docs: Trading -> Funding), so per-hour = rate / 8.
    Cross-checked live: funding-rates ETH 9.6e-05 -> 1.2e-05/h, and /fundings (hourly
    history, given in PERCENT) shows rate "0.0012" = 0.0012 % = 1.2e-05 with
    value = mark * 1.2e-05 per unit. The modal value 1e-4 for Hyperliquid/Binance
    (their 0.01 %/8h default) confirms the 8h normalisation."""
    return float(rate_8h) / 8.0


def base_units(size_usd: float, price: float, size_decimals: int) -> int:
    """USD notional -> integer base amount (size x 10^size_decimals), rounded down."""
    if price <= 0:
        return 0
    q = Decimal(str(size_usd)) / Decimal(str(price)) * (Decimal(10) ** size_decimals)
    return int(q.to_integral_value(rounding=ROUND_FLOOR))


def amount_units(amount: str | float, size_decimals: int) -> int:
    """Base amount as the API prints it ("489.6138") -> integer units, rounded down."""
    q = Decimal(str(amount)).copy_abs() * (Decimal(10) ** size_decimals)
    return int(q.to_integral_value(rounding=ROUND_FLOOR))


def price_units(price: float, price_decimals: int, *, up: bool) -> int:
    """Price -> integer ticks (price x 10^price_decimals). Rounded away from the book for
    a worst-acceptable taker price (buy: up, sell: down)."""
    q = Decimal(str(price)) * (Decimal(10) ** price_decimals)
    return int(q.to_integral_value(rounding=ROUND_CEILING if up else ROUND_FLOOR))


def worst_price(ref_price: float, side: str, slippage_bps: float) -> float:
    """Limit for a market order: Lighter cancels whatever cannot fill at this price or better."""
    k = slippage_bps / 10_000.0
    return ref_price * (1 + k) if side == "long" else ref_price * (1 - k)


def leverage_to_imf(leverage: float, min_imf: int = 0) -> int:
    """Leverage -> initial margin fraction in basis points of 10,000 (10x -> 1000),
    capped at the market's max leverage (min_initial_margin_fraction)."""
    imf = int(math.ceil(10_000 / max(leverage, 1.0)))
    return max(imf, int(min_imf or 0))


def parse_market(m: dict) -> dict:
    """orderBookDetails row -> the fields the bot uses."""
    return {"symbol": m["symbol"], "market_id": int(m["market_id"]),
            "size_decimals": int(m.get("size_decimals", m.get("supported_size_decimals", 0))),
            "price_decimals": int(m.get("price_decimals", m.get("supported_price_decimals", 0))),
            "min_base": float(m.get("min_base_amount") or 0), "min_quote": float(m.get("min_quote_amount") or 0),
            "min_imf": int(m.get("min_initial_margin_fraction") or 0),
            "mark": float(m.get("mark_price") or m.get("last_trade_price") or 0),
            "oi_usd": float(m.get("open_interest_usd") or 0),
            "vol_usd": float(m.get("daily_quote_token_volume") or 0),
            "active": m.get("status") == "active" and m.get("market_type", "perp") == "perp"
            and not m.get("is_frozen", False)}


def parse_position(p: dict) -> Position | None:
    amt = abs(float(p.get("position") or 0))
    if amt == 0:
        return None
    value = abs(float(p.get("position_value") or 0))
    liq = float(p.get("liquidation_price") or 0)
    return Position(symbol=p["symbol"], side="long" if int(p.get("sign", 1)) > 0 else "short",
                    size_usd=value, entry=float(p.get("avg_entry_price") or 0),
                    mark=value / amt if amt else 0.0, upnl=float(p.get("unrealized_pnl") or 0),
                    liquidation=liq if liq > 0 else None, isolated=int(p.get("margin_mode") or 0) == 1,
                    funding_usd=-float(p.get("total_funding_paid_out") or 0))



# --- market data ---------------------------------------------------------------------------

class LighterData(MarketData):
    name = "lighter"
    tradable = True

    def __init__(self, http: Http | None = None):
        # Standard accounts get 60 REST requests/min per IP, so quotes() costs only two
        # calls (all markets + all funding) and .
        self.http = http or Http(BASE)
        self._markets: dict[str, dict] = {}
        self._markets_at = 0.0

    def _load_markets(self) -> dict[str, dict]:
        body = self.http.request("GET", "/orderBookDetails")
        self._markets = {m["symbol"]: m for m in (parse_market(x) for x in body.get("order_book_details") or [])}
        self._markets_at = time.time()
        return self._markets

    def markets(self, max_age: float = 600) -> dict[str, dict]:
        if not self._markets or time.time() - self._markets_at > max_age:
            self._load_markets()
        return self._markets

    def market(self, symbol: str) -> dict:
        m = self.markets().get(symbol)
        if not m:
            raise VenueError(f"lighter: unknown symbol {symbol}")
        return m

    def funding(self) -> dict[str, float]:
        body = self.http.request("GET", "/funding-rates")
        return {r["symbol"]: funding_1h_from_8h(r.get("rate") or 0.0)
                for r in body.get("funding_rates") or [] if r.get("exchange") == "lighter"}

    def book(self, symbol: str) -> tuple[float, float]:
        m = self.market(symbol)
        body = self.http.request("GET", "/orderBookOrders", params={"market_id": m["market_id"], "limit": 1})
        if not body.get("bids") or not body.get("asks"):
            raise VenueError(f"lighter: empty book for {symbol}")
        return float(body["bids"][0]["price"]), float(body["asks"][0]["price"])

    def quotes(self) -> dict[str, Quote]:
        markets = self._load_markets()          # one call refreshes marks for every market
        fund = self.funding()
        out = {}
        for sym, m in markets.items():
            if not m["active"] or m["mark"] <= 0:
                continue
            # orderBookDetails has mark only (no top of book); use a 1 bp half-spread estimate.
            # Strategies re-price from book() right before trading.
            half = m["mark"] * 0.0001
            out[sym] = Quote(symbol=sym, bid=m["mark"] - half, ask=m["mark"] + half,
                             funding_1h=fund.get(sym, 0.0), open_interest_usd=m["oi_usd"],
                             volume_24h_usd=m["vol_usd"])
        return out



# --- signer (official lighter-sdk binary, used synchronously) -----------------------------

class LighterSigner:
    """Thin synchronous wrapper over the signer library bundled with lighter-sdk.
    (SDK's SignerClient builds an aiohttp session and needs a running event loop, so we
    call the same ctypes functions it calls, with the argtypes the SDK declares.)
    Argument order matches lighter-sdk 1.1.9 — keep bot/requirements.txt pinned."""

    def __init__(self, private_key: str, account_index: int, api_key_index: int,
                 url: str = HOST, chain_id: int = CHAIN_ID):
        try:
            from lighter.signer_client import decode_and_free, get_signer
        except ImportError as e:  # pragma: no cover - depends on deployment
            raise VenueError("lighter: `pip install -r bot/requirements.txt` (lighter-sdk) to trade") from e
        self._free = decode_and_free
        self._lib = get_signer()
        key = private_key.strip()
        key = key[2:] if key.lower().startswith("0x") else key
        if len(key) != 80 or any(c not in "0123456789abcdefABCDEF" for c in key):
            raise VenueError("lighter: API key private key must be 80 hex chars (optionally 0x-prefixed)")
        self.account_index = int(account_index)
        self.api_key_index = int(api_key_index)
        if not 0 <= self.api_key_index <= 254:
            raise VenueError("lighter: api_key_index must be 0..254 (use 4..254; 0..3 are Lighter's apps)")
        err = self._free(self._lib.CreateClient(url.encode(), key.encode(), chain_id,
                                                self.api_key_index, self.account_index))
        if err:
            raise VenueError(f"lighter signer: {err}")

    def _tx(self, res) -> tuple[int, str, str]:
        err = self._free(res.err)
        info = self._free(res.txInfo)
        tx_hash = self._free(res.txHash)
        self._free(res.messageToSign)
        if err:
            raise VenueError(f"lighter signer: {err}")
        return int(res.txType), info, tx_hash

    def create_order(self, market_index: int, client_order_index: int, base_amount: int, price: int,
                     is_ask: bool, order_type: int, tif: int, reduce_only: bool, order_expiry: int,
                     nonce: int, trigger_price: int = 0) -> tuple[int, str, str]:
        return self._tx(self._lib.SignCreateOrder(
            market_index, client_order_index, base_amount, price, int(is_ask), order_type, tif,
            int(reduce_only), trigger_price, order_expiry,
            0, 0, 0,                 # integrator account / taker fee / maker fee
            0, 0,                    # self-trade behaviour / equality (expire maker, same account)
            0, nonce,                # skip_nonce off, nonce
            self.api_key_index, self.account_index))

    def cancel_all(self, nonce: int, market_index: int = ALL_MARKETS) -> tuple[int, str, str]:
        return self._tx(self._lib.SignCancelAllOrders(CANCEL_ALL_IMMEDIATE, 0, market_index, 0, nonce,
                                                      self.api_key_index, self.account_index))

    def update_leverage(self, market_index: int, imf: int, nonce: int, margin_mode: int = MARGIN_CROSS):
        return self._tx(self._lib.SignUpdateLeverage(market_index, imf, margin_mode, 0, nonce,
                                                     self.api_key_index, self.account_index))

    def auth_token(self, ttl_s: int = 3600) -> str:
        res = self._lib.CreateAuthToken(int(time.time()) + ttl_s, self.api_key_index, self.account_index)
        tok, err = self._free(res.str), self._free(res.err)
        if err:
            raise VenueError(f"lighter signer: {err}")
        return tok

    def check(self) -> str | None:
        """None if the key matches the public key registered on Lighter for (account, index)."""
        return self._free(self._lib.CheckClient(self.api_key_index, self.account_index))


def generate_api_key() -> tuple[str, str]:
    """(private_key, public_key) for a fresh Lighter API key. It still has to be registered
    to your account with an Ethereum signature (ChangePubKey) before it can trade."""
    from lighter.signer_client import create_api_key
    priv, pub, err = create_api_key()
    if err:
        raise VenueError(f"lighter signer: {err}")
    return priv, pub


def account_index_for(l1_address: str, http: Http | None = None) -> int:
    """Master account index of an L1 address (first entry of accountsByL1Address)."""
    body = (http or Http(BASE)).request("GET", "/accountsByL1Address", params={"l1_address": l1_address})
    subs = body.get("sub_accounts") or []
    if not subs:
        raise VenueError(f"lighter: no account for {l1_address}")
    return int(subs[0]["index"])


# --- trading -------------------------------------------------------------------------------

class LighterTrader(TradingClient):
    venue = "lighter"

    def __init__(self, signer: LighterSigner, data: LighterData, leverage: float | None = None):
        self.signer = signer
        self.account_index = signer.account_index
        self.api_key_index = signer.api_key_index
        self.data = data
        self.http = data.http
        self.leverage = leverage
        self._lock = threading.Lock()
        self._nonce: int | None = None
        self._nonce_at = 0.0
        self._last_coi = 0
        self._lev_set: set[str] = set()
        self.fill_polls = 12                 # read the position up to 12 times...
        self.fill_poll_s = 0.5               # ...half a second apart, after each IOC
        self._sleep = time.sleep
        self._acct: dict | None = None
        self._acct_at = 0.0

    @classmethod
    def from_keys(cls, private_key: str, account_index: int, api_key_index: int, data: LighterData,
                  leverage: float | None = None) -> "LighterTrader":
        return cls(LighterSigner(private_key, account_index, api_key_index), data, leverage)

    # --- tx plumbing ------------------------------------------------------------------
    def _next_nonce(self) -> int:
        if self._nonce is None or time.time() - self._nonce_at > 30:
            body = self.http.request("GET", "/nextNonce", params={
                "account_index": self.account_index, "api_key_index": self.api_key_index})
            self._nonce = int(body["nonce"])
        return self._nonce

    def _coi(self) -> int:
        """client_order_index: unique uint48, strictly increasing (ms clock)."""
        self._last_coi = max(self._last_coi + 1, int(time.time() * 1000)) % MAX_CLIENT_ORDER_INDEX
        return self._last_coi

    def _post_tx(self, tx_type: int, tx_info: str) -> dict:
        try:
            r = self.http.s.post(f"{BASE}/sendTx", data={"tx_type": tx_type, "tx_info": tx_info,
                                                         "price_protection": "true"},
                                 headers={"Content-Type": "application/x-www-form-urlencoded"},
                                 timeout=self.http.timeout)
            body = r.json()
        except Exception as e:  # noqa: BLE001
            raise VenueError(f"lighter sendTx: {e}") from e
        return body

    def _send(self, build) -> dict:
        """build(nonce) -> (tx_type, tx_info, tx_hash). Retries once on a nonce mismatch."""
        with self._lock:
            for attempt in range(2):
                nonce = self._next_nonce()
                tx_type, tx_info, tx_hash = build(nonce)
                body = self._post_tx(tx_type, tx_info)
                code = int(body.get("code", 0) or 0)
                if code == 200:
                    self._nonce, self._nonce_at = nonce + 1, time.time()
                    self._acct = None               # the account changes; don't serve a stale read
                    body.setdefault("tx_hash", tx_hash)
                    return body
                self._nonce = None                  # rejected: nonce not consumed, re-sync next time
                if code == INVALID_NONCE and attempt == 0:
                    continue
                msg = body.get("message") or body
                if code == GEO_BLOCKED:
                    msg = f"{msg} (sendTx is geo-blocked from this server's region; deploy outside it)"
                raise VenueError(f"lighter sendTx refused {code}: {msg}")
        raise VenueError("lighter sendTx: nonce retry failed")

    def _order(self, m: dict, base: int, px: int, is_ask: bool, *, order_type: int, tif: int,
               reduce_only: bool, expiry_ms: int = 0) -> tuple[dict, int]:
        price = px / 10 ** m["price_decimals"]
        if px <= 0 or px >= 2 ** 32:
            raise VenueError(f"lighter: price {price} out of range for {m['symbol']}")
        coi = self._coi()
        res = self._send(lambda n: self.signer.create_order(m["market_id"], coi, base, px, is_ask, order_type,
                                                            tif, reduce_only, expiry_ms, n))
        return res, coi

    def _check_min(self, m: dict, base: int, price: float, size_usd: float) -> None:
        amt = base / 10 ** m["size_decimals"]
        if base <= 0 or amt < m["min_base"] or amt * price < m["min_quote"]:
            raise VenueError(f"lighter: ${size_usd:.2f} of {m['symbol']} is below the minimum "
                             f"({m['min_base']} base / ${m['min_quote']:.0f})")

    # --- reads --------------------------------------------------------------------------
    def _account(self, fresh: bool = False) -> dict:
        """The account, reused for 2 s between reads (Lighter allows 60 REST calls a minute per IP).
        Fill checks and anything after an order read it fresh."""
        if not fresh and self._acct is not None and time.time() - self._acct_at < 2.0:
            return self._acct
        body = self.http.request("GET", "/account", params={"by": "index", "value": self.account_index})
        accts = body.get("accounts") or []
        if not accts:
            raise VenueError(f"lighter: account {self.account_index} not found")
        self._acct, self._acct_at = accts[0], time.time()
        return self._acct

    def positions(self) -> list[Position]:
        return [p for p in (parse_position(x) for x in self._account().get("positions") or []) if p]

    def equity_usd(self) -> float:
        a = self._account()
        return float(a.get("total_asset_value") or a.get("collateral") or 0.0)

    def verify(self) -> None:
        """Raise if the API key is not the one registered for (account_index, api_key_index)."""
        err = self.signer.check()
        if err:
            raise VenueError(f"lighter: API key check failed: {err}")

    # --- orders --------------------------------------------------------------------------
    def set_leverage(self, symbol: str, leverage: float) -> None:
        m = self.data.market(symbol)
        imf = leverage_to_imf(leverage, m["min_imf"])
        self._send(lambda n: self.signer.update_leverage(m["market_id"], imf, n))
        self._lev_set.add(symbol)

    def market(self, symbol, side, size_usd, ref_price, *, reduce_only=False, slippage_bps=30.0) -> Fill:
        m = self.data.market(symbol)
        base = base_units(size_usd, ref_price, m["size_decimals"])
        if not reduce_only:
            self._check_min(m, base, ref_price, size_usd)
            if self.leverage and symbol not in self._lev_set:
                try:
                    self.set_leverage(symbol, self.leverage)
                except VenueError:
                    self._lev_set.add(symbol)      # keep the account's existing setting
        elif base <= 0:
            raise VenueError(f"lighter: ${size_usd:.2f} is below one lot of {symbol}")
        return self._market_units(m, side, base, ref_price, reduce_only, slippage_bps)

    def _signed_units(self, symbol: str, size_decimals: int) -> int:
        """Our position in `symbol` in integer base units, signed (short < 0)."""
        for p in self._account(fresh=True).get("positions") or []:
            if p.get("symbol") == symbol:
                units = amount_units(p.get("position") or 0, size_decimals)
                return units if int(p.get("sign", 1)) > 0 else -units
        return 0

    def _await_fill(self, m: dict, before: int, want: int) -> int:
        """sendTx code 200 only means the sequencer took the order. An IOC that can't fill within its price
        limit is cancelled, possibly after a partial fill, so read the position until it shows the fill:
        all of it, or a partial amount that has stopped moving. Returns the filled base units (>= 0).
        If the account never moves within the window, that's 0, and the caller unwinds the other leg; a
        fill that shows up later is a leg with no partner, which the next steps close."""
        filled, still = 0, 0
        for _ in range(self.fill_polls):
            self._sleep(self.fill_poll_s)
            try:
                delta = self._signed_units(m["symbol"], m["size_decimals"]) - before
            except VenueError:
                continue
            moved = max(0, min(abs(want), delta if want > 0 else -delta))
            if moved >= abs(want):
                return abs(want)
            if moved > filled:
                filled, still = moved, 0
            elif filled:
                still += 1
                if still >= 2:
                    break
        return filled

    def _market_units(self, m, side, base, ref_price, reduce_only, slippage_bps) -> Fill:
        is_ask = side == "short"
        px = price_units(worst_price(ref_price, side, slippage_bps), m["price_decimals"], up=not is_ask)
        before = self._signed_units(m["symbol"], m["size_decimals"])
        res, coi = self._order(m, base, px, is_ask,
                               order_type=ORDER_MARKET, tif=TIF_IOC, reduce_only=reduce_only)
        filled = self._await_fill(m, before, -base if is_ask else base)
        # The fill price isn't in the reply; ref_price stands in (the limit bounds it within slippage).
        return Fill(symbol=m["symbol"], side=side, price=ref_price,
                    size_usd=filled / 10 ** m["size_decimals"] * ref_price,
                    order_id=str(res.get("tx_hash") or coi), raw={**res, "filled_units": filled, "wanted_units": base})

    def close(self, symbol, ref_price) -> Fill | None:
        for p in self._account(fresh=True).get("positions") or []:
            pos = parse_position(p)
            if pos and pos.symbol == symbol:
                m = self.data.market(symbol)
                side = "short" if pos.side == "long" else "long"
                base = amount_units(p["position"], m["size_decimals"])   # exact size, reduce-only
                return self._market_units(m, side, base, ref_price, True, 80.0)
        return None

    def post_only(self, symbol, side, size_usd, price) -> str:
        m = self.data.market(symbol)
        base = base_units(size_usd, price, m["size_decimals"])
        self._check_min(m, base, price, size_usd)
        is_ask = side == "short"
        # round toward our own side of the book so a post-only never crosses by rounding
        px = price_units(price, m["price_decimals"], up=is_ask)
        expiry = int(time.time() * 1000) + 27 * 86_400_000     # GTT up to 30 days; 27 d margin
        _, coi = self._order(m, base, px, is_ask, order_type=ORDER_LIMIT, tif=TIF_POST_ONLY,
                             reduce_only=False, expiry_ms=expiry)
        return str(coi)   # client_order_index; cancel accepts it in place of order_index

    def cancel_all(self, symbol=None) -> None:
        idx = self.data.market(symbol)["market_id"] if symbol else ALL_MARKETS
        self._send(lambda n: self.signer.cancel_all(n, idx))


