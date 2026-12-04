"""Offline tests for the Lighter connector (no network)."""
from __future__ import annotations

import json

import pytest

from equinox_bot.venues import lighter as L
from equinox_bot.venues.base import VenueError

ETH_ROW = {"symbol": "ETH", "market_id": 0, "market_type": "perp", "status": "active", "size_decimals": 4,
           "price_decimals": 2, "min_base_amount": "0.0020", "min_quote_amount": "10.000000",
           "min_initial_margin_fraction": 200, "mark_price": "1722.61", "open_interest_usd": "120462310.23",
           "daily_quote_token_volume": 208403148.53, "is_frozen": False}
BTC_ROW = dict(ETH_ROW, symbol="BTC", market_id=1, size_decimals=5, price_decimals=1, mark_price="61229.0",
               min_base_amount="0.00020")
DEAD_ROW = dict(ETH_ROW, symbol="OLD", market_id=99, status="inactive")


class FakeHttp:
    timeout = 5

    def __init__(self, routes: dict, posts: list | None = None):
        self.routes = routes
        self.calls = []
        self.s = FakeSession(posts or [])

    def request(self, method, path, *, params=None, json=None, headers=None, tries=3):
        self.calls.append((method, path, params))
        r = self.routes[path]
        return r(params) if callable(r) else r


class FakeResp:
    def __init__(self, body):
        self._b = body

    def json(self):
        return self._b


class FakeSession:
    def __init__(self, replies):
        self.replies = list(replies)
        self.sent = []

    def post(self, url, data=None, headers=None, timeout=None):
        self.sent.append((url, data, headers))
        return FakeResp(self.replies.pop(0))


class FakeSigner:
    account_index = 777
    api_key_index = 4

    def __init__(self):
        self.orders = []

    def create_order(self, market_index, coi, base, price, is_ask, order_type, tif, reduce_only, expiry, nonce):
        self.orders.append(dict(market=market_index, coi=coi, base=base, price=price, is_ask=is_ask,
                                type=order_type, tif=tif, reduce_only=reduce_only, expiry=expiry, nonce=nonce))
        return 14, json.dumps({"Nonce": nonce}), f"hash{nonce}"

    def cancel_all(self, nonce, market_index=L.ALL_MARKETS):
        self.orders.append(dict(cancel_all=market_index, nonce=nonce))
        return 16, "{}", f"hash{nonce}"

    def update_leverage(self, market_index, imf, nonce, margin_mode=0):
        self.orders.append(dict(leverage=market_index, imf=imf, nonce=nonce))
        return 20, "{}", f"hash{nonce}"


def _data(**extra):
    routes = {"/orderBookDetails": {"order_book_details": [ETH_ROW, BTC_ROW, DEAD_ROW]},
              "/funding-rates": {"funding_rates": [
                  {"market_id": 0, "exchange": "lighter", "symbol": "ETH", "rate": 9.6e-05},
                  {"market_id": 0, "exchange": "binance", "symbol": "ETH", "rate": 0.0005},
                  {"market_id": 1, "exchange": "lighter", "symbol": "BTC", "rate": -0.00008}]},
              "/nextNonce": {"code": 200, "nonce": 41}}
    routes.update(extra)
    return L.LighterData(FakeHttp(routes))


# --- unit conversion ---------------------------------------------------------------------

def test_funding_is_8h_fraction_divided_by_8():
    assert L.funding_1h_from_8h(9.6e-05) == pytest.approx(1.2e-05)
    assert L.funding_1h_from_8h(-0.00046) == pytest.approx(-5.75e-05)


def test_base_units_round_down():
    assert L.base_units(15.0, 1722.61, 4) == 87            # 0.00870... ETH -> 87 units
    assert L.base_units(100.0, 61229.0, 5) == 163
    assert L.base_units(1.0, 0.0, 4) == 0
    assert L.amount_units("489.6138", 4) == 4896138
    assert L.amount_units("-0.24480", 5) == 24480


def test_price_units_and_worst_price():
    assert L.price_units(1722.615, 2, up=True) == 172262
    assert L.price_units(1722.615, 2, up=False) == 172261
    assert L.price_units(1731.79, 2, up=True) == 173179     # exact tick stays put
    assert L.worst_price(1000.0, "long", 30) == pytest.approx(1003.0)
    assert L.worst_price(1000.0, "short", 30) == pytest.approx(997.0)


def test_leverage_to_imf():
    assert L.leverage_to_imf(10) == 1000
    assert L.leverage_to_imf(3) == 3334
    assert L.leverage_to_imf(100, min_imf=200) == 200       # capped at market max (50x)


# --- parsing -------------------------------------------------------------------------------

def test_parse_market_and_position():
    m = L.parse_market(ETH_ROW)
    assert (m["market_id"], m["size_decimals"], m["price_decimals"], m["min_base"], m["min_quote"]) == (0, 4, 2, 0.002, 10.0)
    assert m["active"] and not L.parse_market(DEAD_ROW)["active"]
    p = L.parse_position({"symbol": "ETH", "sign": -1, "position": "2.0", "avg_entry_price": "1700",
                          "position_value": "3400", "unrealized_pnl": "-5.5", "liquidation_price": "0"})
    assert (p.side, p.size_usd, p.entry, p.mark, p.upnl, p.liquidation) == ("short", 3400.0, 1700.0, 1700.0, -5.5, None)
    assert L.parse_position({"symbol": "BTC", "sign": 1, "position": "0.00000"}) is None



def test_quotes():
    q = _data().quotes()
    assert set(q) == {"ETH", "BTC"}
    eth = q["ETH"]
    assert eth.bid < 1722.61 < eth.ask and eth.mid == pytest.approx(1722.61)
    assert eth.funding_1h == pytest.approx(1.2e-05)          # lighter row only, not binance
    assert q["BTC"].funding_1h == pytest.approx(-1e-05)
    assert eth.open_interest_usd == pytest.approx(120462310.23)



class FakeAccount:
    """A Lighter account whose position moves when an order is sent: by `fill` of the order's size
    (1.0 = full fill, 0.5 = partial, 0 = the IOC was cancelled), after `lag` reads."""

    def __init__(self, signer, fill=1.0, lag=0, positions=None):
        self.signer, self.fill, self.lag = signer, fill, lag
        self.units = dict(positions or {})          # symbol -> signed base units (ETH: 4 decimals)
        self.seen_orders = 0
        self.pending: list[tuple[int, str, int]] = []

    def __call__(self, params):
        orders = [o for o in self.signer.orders if "base" in o]
        for o in orders[self.seen_orders:]:
            sym = {0: "ETH", 1: "BTC"}[o["market"]]
            delta = int(o["base"] * self.fill) * (-1 if o["is_ask"] else 1)
            self.pending.append((self.lag, sym, delta))
        self.seen_orders = len(orders)
        still = []
        for wait, sym, delta in self.pending:
            if wait <= 0:
                self.units[sym] = self.units.get(sym, 0) + delta
            else:
                still.append((wait - 1, sym, delta))
        self.pending = still
        dec = {"ETH": 4, "BTC": 5}
        pos = [{"symbol": s, "market_id": 0 if s == "ETH" else 1, "sign": 1 if u >= 0 else -1,
                "position": f"{abs(u) / 10 ** dec[s]:.{dec[s]}f}", "avg_entry_price": "1700",
                "position_value": f"{abs(u) / 10 ** dec[s] * 1700:.6f}", "unrealized_pnl": "0",
                "liquidation_price": "0"} for s, u in self.units.items() if u]
        return {"accounts": [{"total_asset_value": "500", "positions": pos}]}


def _trader(replies, fill=1.0, lag=0, positions=None, **routes):
    signer = FakeSigner()
    acct = FakeAccount(signer, fill, lag, positions)
    routes.setdefault("/account", acct)
    d = _data(**routes)
    d.http.s = FakeSession(replies)
    t = L.LighterTrader(signer, d)
    t._sleep = lambda s: None
    return t, d


def test_market_order_payload():
    t, d = _trader([{"code": 200, "tx_hash": "abc"}])
    f = t.market("ETH", "long", 15.0, 1722.61, slippage_bps=30)
    o = t.signer.orders[-1]
    assert o["base"] == 87 and o["is_ask"] is False and o["type"] == L.ORDER_MARKET and o["tif"] == L.TIF_IOC
    assert o["price"] == L.price_units(1722.61 * 1.003, 2, up=True) and o["expiry"] == 0 and o["nonce"] == 41
    assert 0 < o["coi"] <= L.MAX_CLIENT_ORDER_INDEX
    url, data, headers = d.http.s.sent[-1]
    assert url.endswith("/sendTx") and data["tx_type"] == 14 and json.loads(data["tx_info"])["Nonce"] == 41
    assert f.order_id == "abc" and f.size_usd == pytest.approx(0.0087 * 1722.61)


def test_short_rounds_price_down_and_min_size_enforced():
    t, _ = _trader([{"code": 200}])
    t.market("ETH", "short", 20.0, 1722.61, slippage_bps=50)
    o = t.signer.orders[-1]
    assert o["is_ask"] is True and o["price"] == L.price_units(1722.61 * 0.995, 2, up=False)
    with pytest.raises(VenueError, match="below the minimum"):
        t.market("ETH", "long", 5.0, 1722.61)                 # < $10 min_quote


def test_nonce_increments_and_resyncs_on_error():
    t, d = _trader([{"code": 200}, {"code": 21104, "message": "invalid nonce"}, {"code": 200}])
    t.cancel_all()
    assert t.signer.orders[-1] == {"cancel_all": 255, "nonce": 41}
    t.cancel_all("BTC")                                        # 1st try nonce 42 rejected -> re-sync -> 41
    assert [o["nonce"] for o in t.signer.orders[-2:]] == [42, 41]
    assert t.signer.orders[-1]["cancel_all"] == 1


def test_geo_block_message():
    t, _ = _trader([{"code": 20558, "message": "You are accessing Lighter from a restricted jurisdiction."}])
    with pytest.raises(VenueError, match="geo-blocked"):
        t.cancel_all()
    assert t._nonce is None


def test_close_uses_exact_position_reduce_only():
    acct = {"accounts": [{"total_asset_value": "123.45", "positions": [
        {"symbol": "ETH", "market_id": 0, "sign": 1, "position": "0.0123", "avg_entry_price": "1700",
         "position_value": "21.2", "unrealized_pnl": "0.3", "liquidation_price": "900"}]}]}
    t, _ = _trader([{"code": 200}], **{"/account": acct})
    assert t.equity_usd() == pytest.approx(123.45)
    assert t.positions()[0].liquidation == 900.0
    f = t.close("ETH", 1720.0)
    o = t.signer.orders[-1]
    assert o["base"] == 123 and o["reduce_only"] is True and o["is_ask"] is True and f.side == "short"
    assert o["price"] == L.price_units(1720.0 * 0.992, 2, up=False)
    assert t.close("BTC", 60000.0) is None


def test_ioc_fill_is_read_from_the_position():
    t, _ = _trader([{"code": 200}], fill=1.0, lag=2)
    f = t.market("ETH", "long", 15.0, 1722.61)                # 87 units, shows up after two reads
    assert f.raw["filled_units"] == 87 and f.size_usd == pytest.approx(0.0087 * 1722.61)


def test_ioc_that_does_not_fill_reports_zero():
    t, _ = _trader([{"code": 200}], fill=0.0)
    f = t.market("ETH", "short", 20.0, 1722.61)
    assert f.size_usd == 0 and f.raw["filled_units"] == 0     # accepted by sendTx, cancelled unfilled


def test_ioc_partial_fill_reports_what_filled():
    t, _ = _trader([{"code": 200}], fill=0.5, positions={"ETH": 1000})
    f = t.market("ETH", "short", 20.0, 1722.61)               # 116 units asked, 58 filled
    assert f.raw["wanted_units"] == 116 and f.raw["filled_units"] == 58
    assert f.size_usd == pytest.approx(0.0058 * 1722.61)


def test_post_only_and_leverage():
    t, _ = _trader([{"code": 200}, {"code": 200}])
    coi = t.post_only("ETH", "short", 20.0, 1800.005)
    o = t.signer.orders[-1]
    assert o["tif"] == L.TIF_POST_ONLY and o["type"] == L.ORDER_LIMIT and o["price"] == 180001  # ask rounds up
    assert o["expiry"] > 0 and str(o["coi"]) == coi
    t.set_leverage("ETH", 100)
    assert t.signer.orders[-1]["imf"] == 200




# --- real signer binary (offline: signing needs no network) ---------------------------------

def test_real_signer_payload_shape():
    pytest.importorskip("lighter")
    priv, pub = L.generate_api_key()
    assert priv.startswith("0x") and len(priv) == 82 and len(pub) == 82
    s = L.LighterSigner(priv, 999999999, 10)
    tx_type, info, tx_hash = s.create_order(0, 123, 87, 172777, False, L.ORDER_MARKET, L.TIF_IOC, False, 0, 5)
    tx = json.loads(info)
    assert tx_type == 14 and len(tx_hash) == 80
    assert {k: tx[k] for k in ("AccountIndex", "ApiKeyIndex", "MarketIndex", "ClientOrderIndex", "BaseAmount",
                               "Price", "IsAsk", "Type", "TimeInForce", "ReduceOnly", "OrderExpiry", "Nonce")} == {
        "AccountIndex": 999999999, "ApiKeyIndex": 10, "MarketIndex": 0, "ClientOrderIndex": 123, "BaseAmount": 87,
        "Price": 172777, "IsAsk": 0, "Type": 1, "TimeInForce": 0, "ReduceOnly": 0, "OrderExpiry": 0, "Nonce": 5}
    assert tx["Sig"] and tx["ExpiredAt"] > 0
    assert json.loads(s.cancel_all(6)[1])["Nonce"] == 6
    tok = s.auth_token(600)
    assert tok.split(":")[1:3] == ["999999999", "10"]
    with pytest.raises(VenueError):
        L.LighterSigner("nothex", 1, 10)
