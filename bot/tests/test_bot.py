"""Offline tests: pair building, the strategy loop on paper venues, sizing, kill switch,
the profit ledger, and the Hyperliquid reply parsing."""
from __future__ import annotations

import pytest

from equinox_bot.config import Config
from equinox_bot.engine import Engine
from equinox_bot.opps import HL, LIGHTER, Opportunity, build_opportunities
from equinox_bot.paper import PaperVenue
from equinox_bot.profit import Ledger
from equinox_bot.venues import hyperliquid as H
from equinox_bot.venues.base import VenueError


# ---------------------------------------------------------------- pairs

def _feeds():
    meta = {"universe": [{"name": "xyz:TSLA"}, {"name": "xyz:GOLD"}, {"name": "xyz:NVDA"}, {"name": "xyz:OLD", "isDelisted": True},
                         {"name": "xyz:CL", "marginMode": "noCross"}]}
    ctxs = [{"funding": "0.00005", "markPx": "400", "openInterest": "10000"},
            {"funding": "-0.00001", "markPx": "2600", "openInterest": "500"},
            {"funding": "0.00001", "markPx": "100", "openInterest": "10000"},
            {"funding": "0.001", "markPx": "1", "openInterest": "1"},
            {"funding": "0.00002", "markPx": "70", "openInterest": "50000"}]
    funding = [{"exchange": "lighter", "symbol": "TSLA", "rate": 0.00008},     # 1e-5/h
               {"exchange": "binance", "symbol": "TSLA", "rate": 0.01},
               {"exchange": "lighter", "symbol": "XAU", "rate": 0.00024},      # 3e-5/h
               {"exchange": "lighter", "symbol": "NVDA", "rate": 0.0},
               {"exchange": "lighter", "symbol": "OLD", "rate": 0.0},
               {"exchange": "lighter", "symbol": "WTI", "rate": 0.0}]
    books = [{"symbol": "TSLA", "market_type": "perp", "status": "active", "mark_price": "401", "open_interest": "20000"},
             {"symbol": "XAU", "market_type": "perp", "status": "active", "mark_price": "2599", "open_interest": "1000"},
             {"symbol": "NVDA", "market_type": "perp", "status": "active", "mark_price": "110", "open_interest": "1"},
             {"symbol": "OLD", "market_type": "perp", "status": "active", "mark_price": "1", "open_interest": "1"},
             {"symbol": "WTI", "market_type": "perp", "status": "active", "mark_price": "70.1", "open_interest": "50000"}]
    return meta, ctxs, funding, books


def test_build_opportunities_matches_site_logic():
    opps = build_opportunities(*_feeds())
    by = {o.market: o for o in opps}
    assert set(by) == {"TSLA", "GOLD", "CL"}                  # NVDA >3% apart, OLD delisted
    t = by["TSLA"]
    assert t.short_venue == HL and t.long_venue == LIGHTER
    assert t.funding_gap_apr == pytest.approx(4e-5 * 8760 * 100, abs=0.01)
    assert t.rich_venue == LIGHTER and t.liquidity_usd == 4_000_000
    g = by["GOLD"]
    assert g.lighter_symbol == "XAU" and g.short_venue == LIGHTER and g.asset_class == "Commodities"
    assert by["CL"].lighter_symbol == "WTI" and by["CL"].hl_only_isolated
    assert opps[0].funding_gap_apr >= opps[-1].funding_gap_apr
    assert t.gap_apr_for(HL) == pytest.approx(t.funding_gap_apr, abs=0.01)
    assert t.gap_apr_for(LIGHTER) == pytest.approx(-t.funding_gap_apr, abs=0.01)


# ---------------------------------------------------------------- engine on paper venues

def opp(market="TSLA", hl_f=0.00004, li_f=0.0, hl_px=400.0, li_px=400.0, liq=5_000_000) -> Opportunity:
    hl_higher = hl_f >= li_f
    return Opportunity(market=market, asset_class="Equities", hl_symbol=f"xyz:{market}", lighter_symbol=market,
                       hl_funding_1h=hl_f, lighter_funding_1h=li_f, funding_gap_apr=round(abs(hl_f - li_f) * 876000, 2),
                       short_venue=HL if hl_higher else LIGHTER, long_venue=LIGHTER if hl_higher else HL,
                       price_gap_bps=abs(hl_px - li_px) / ((hl_px + li_px) / 2) * 1e4,
                       rich_venue=HL if hl_px >= li_px else LIGHTER, hl_price=hl_px, lighter_price=li_px,
                       liquidity_usd=liq)


FAST = {"min_history_minutes": 0, "exit_confirm_minutes": 0, "stray_confirm": 1}


def engine(cash=10_000.0, **cfg) -> Engine:
    """Paper venues, with the history and time gates off unless a test turns them on."""
    c = Config(**{**FAST, **cfg})
    return Engine(c, {HL: PaperVenue(HL, cash, 0, 0), LIGHTER: PaperVenue(LIGHTER, cash, 0, 0)}, sleep=lambda s: None)


def sides(e: Engine) -> dict:
    return {(v, p.symbol): (p.side, round(p.size_usd, 6)) for v in (HL, LIGHTER) for p in e.venues[v].positions()}


def test_opens_short_on_the_higher_funding_venue_with_equal_size():
    e = engine()
    res = e.step([opp()])
    assert res["opened"] == 1
    s = sides(e)
    assert s[(HL, "xyz:TSLA")][0] == "short" and s[(LIGHTER, "TSLA")][0] == "long"
    assert s[(HL, "xyz:TSLA")][1] == pytest.approx(s[(LIGHTER, "TSLA")][1])
    # sized by the smaller venue's equity x leverage x utilization / max pairs
    assert s[(HL, "xyz:TSLA")][1] == pytest.approx(10_000 * 3 * 0.6 / 5)
    assert e.step([opp()])["opened"] == 0                     # already held: no duplicate


def test_skips_thin_small_or_costly_pairs():
    e = engine()
    assert e.step([opp(liq=100_000)])["opened"] == 0          # below min liquidity
    assert e.step([opp(hl_f=0.00001)])["opened"] == 0         # 8.76%/yr < 15% min
    # shorting the cheap venue with a wide price gap eats the edge
    assert e.edge_bps(opp(hl_px=396, li_px=404)) < 0
    assert e.step([opp(hl_px=396, li_px=404)])["opened"] == 0


def test_size_caps_by_open_interest_and_pair_count():
    e = engine(cash=1_000_000.0, max_pair_usd=1e9)
    e.step([opp(liq=300_000)])
    assert sides(e)[(HL, "xyz:TSLA")][1] == pytest.approx(300_000 * 0.02)
    e = engine(max_pairs=2)
    assert e.step([opp(m) for m in ("A", "B", "C")])["opened"] == 2


def test_second_leg_failure_closes_the_first():
    e = engine()

    def boom(*a, **k):
        raise VenueError("lighter down")
    e.venues[LIGHTER].market = boom
    assert e.step([opp()])["opened"] == 0
    assert sides(e) == {}


def test_orphan_leg_is_closed():
    e = engine()
    e.venues[HL].market("xyz:TSLA", "short", 1000, 400)
    e.step([opp(hl_f=0.0)])                                   # no new entry (gap 0), orphan gets closed
    assert sides(e) == {}


class Clock:
    """Steps a minute apart, so the funding average follows the latest rate (tiny smoothing window)."""
    def __init__(self):
        self.t = 1_000_000.0

    def __call__(self):
        self.t += 60
        return self.t


def test_exit_needs_confirmation():
    e, now = engine(exit_confirm=3, funding_smooth_hours=1e-6), Clock()
    e.step([opp()], now=now())
    faded = [opp(hl_f=0.000001)]
    e.step(faded, now=now())
    e.step(faded, now=now())
    assert len(sides(e)) == 2
    e.step([opp()], now=now())                                # recovers: votes reset
    e.step(faded, now=now())
    e.step(faded, now=now())
    assert len(sides(e)) == 2
    e.step(faded, now=now())
    assert sides(e) == {}


def test_flipped_funding_exits():
    e, now = engine(exit_confirm=1, funding_smooth_hours=1e-6), Clock()
    e.step([opp()], now=now())
    flipped = [opp(hl_f=0.0, li_f=0.00004)]                    # now the short side pays
    e.step(flipped, now=now())
    assert sides(e) == {}                                     # closed, not reopened in the same step
    e.step(flipped, now=now())
    assert sides(e)[(LIGHTER, "TSLA")][0] == "short"          # next step it opens the other way


def test_drifted_legs_are_trimmed():
    e = engine()
    e.step([opp()])
    e.venues[LIGHTER].market("TSLA", "long", 200, 400)        # lighter leg now ~1.55x... bigger
    e.step([opp()])
    s = sides(e)
    assert s[(HL, "xyz:TSLA")][1] == pytest.approx(s[(LIGHTER, "TSLA")][1], rel=0.01)


def test_kill_switch_unwinds_everything():
    e = engine()
    e.step([opp("A"), opp("B")])
    assert len(sides(e)) == 4
    assert e.step([opp("A"), opp("B")], stop_requested=True) == {"stopped": True}
    assert sides(e) == {} and e.stopped


def test_paper_funding_accrues_to_the_short():
    v = PaperVenue(HL, 1000, 0, 0)
    v.market("xyz:TSLA", "short", 1000, 400)
    v.update({"xyz:TSLA": 400}, {"xyz:TSLA": 0.0001}, now=v.last_accrual + 3600 * 10)
    assert v.equity_usd() == pytest.approx(1000 + 1000 * 0.0001 * 10)
    v.close("xyz:TSLA", 400)
    assert v.positions() == [] and v.cash == pytest.approx(1001)


def test_paper_fees_and_pnl():
    v = PaperVenue(LIGHTER, 1000, 10, 0)
    v.market("TSLA", "long", 1000, 100)
    assert v.equity_usd() == pytest.approx(999)
    v.update({"TSLA": 110}, {}, now=v.last_accrual)
    assert v.equity_usd() == pytest.approx(1099)
    v.close("TSLA", 110)
    assert v.cash == pytest.approx(999 + 100 - 1.1)


def test_config_guards(monkeypatch):
    monkeypatch.setenv("EQX_LEVERAGE", "50")
    with pytest.raises(ValueError):
        Config.from_env()
    monkeypatch.setenv("EQX_LEVERAGE", "3")
    assert Config.from_env().live is False                    # paper unless EQX_MODE=live
    monkeypatch.setenv("EQX_MODE", "live")
    assert Config.from_env().live is True


# ---------------------------------------------------------------- profit ledger

def test_ledger_splits_profit_and_compounds_the_rest():
    led = Ledger()
    led.deposit(1000)                       # two desks of $500 from the trading fee
    assert led.split(990, 70) == (0, 0)     # below capital: nothing to distribute
    assert led.split(1100, 70) == (70.0, 30.0)
    # README order: the burn share leaves the desks first (equity 1100 -> 1030), then it's booked
    led.check_distribution(1030, 70, 70)
    e = led.distribute(70, 70)
    assert e["burn_usd"] == 70 and e["compound_usd"] == 30
    assert led.capital_usd == 1030          # the compound share is capital now
    assert led.profit(1030) == 0            # no phantom profit left behind
    assert led.split(1030, 70) == (0, 0)
    assert (led.burned_usd, led.compounded_usd, led.deposited_usd) == (70, 30, 1000)
    with pytest.raises(ValueError, match="Withdraw first"):
        led.check_distribution(1030, 70, 70)  # a second booking of the same burn has no profit behind it
    assert Ledger.load(led.dump()).capital_usd == 1030


def test_ledger_rejects_bad_deposits():
    with pytest.raises(ValueError):
        Ledger().deposit(0)


# ---------------------------------------------------------------- hyperliquid replies

def test_hl_round_size_and_parse():
    assert H.round_size(1.23456, 3) == 1.234 and H.round_size(0.0009, 3) == 0
    ok = {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"filled": {"totalSz": "2.5", "avgPx": "401.2", "oid": 7}}]}}}
    assert H.parse_fill(ok, "xyz:TSLA", "long") == (2.5, 401.2, "7")
    err = {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"error": "Insufficient margin"}]}}}
    with pytest.raises(VenueError, match="Insufficient margin"):
        H.parse_fill(err, "xyz:TSLA", "long")
    rest = {"status": "ok", "response": {"type": "order", "data": {"statuses": [{"resting": {"oid": 1}}]}}}
    with pytest.raises(VenueError, match="did not fill"):
        H.parse_fill(rest, "xyz:TSLA", "long")
    st = {"assetPositions": [{"position": {"coin": "xyz:TSLA", "szi": "-2.5", "positionValue": "1000", "entryPx": "401",
                                           "unrealizedPnl": "2.5", "liquidationPx": "520"}}]}
    p = H.parse_positions(st)[0]
    assert p.side == "short" and p.size_usd == 1000 and p.mark == 400 and p.liquidation == 520


class FakeInfo:
    asset_to_sz_decimals = {110001: 3}
    usol = 2.5

    def spot_user_state(self, addr):
        return {"balances": [{"coin": "USOL", "total": str(self.usol)}, {"coin": "USDC", "total": "4"}]}

    mode = "default"

    def post(self, path, body):
        assert body["type"] == "userAbstraction"
        return self.mode

    def spot_meta(self):
        return {"tokens": [{"index": 0, "name": "USDC", "szDecimals": 8, "tokenId": "0xusdc"}, {"index": 7, "name": "USOL", "szDecimals": 3}],
                "universe": [{"name": "@156", "tokens": [7, 0]}]}

    def all_mids(self):
        return {"@156": "100"}

    def name_to_asset(self, name):
        return 110001

    def user_state(self, addr, dex=""):
        return {"marginSummary": {"accountValue": "700" if dex else "300"}, "assetPositions": []}


class FakeExchange:
    def __init__(self):
        self.info = FakeInfo()
        self.calls = []

    def update_leverage(self, lev, name, is_cross=True):
        self.calls.append(("lev", lev, name, is_cross))
        return {"status": "ok"}

    def _slippage_price(self, name, is_buy, slippage, px):
        return round(px * (1 + slippage if is_buy else 1 - slippage), 2)

    def send_asset(self, destination, source_dex, destination_dex, token, amount):
        self.calls.append(("send", destination, source_dex, destination_dex, token, amount))
        return {"status": "ok"}

    def order(self, name, is_buy, sz, px, order_type, reduce_only=False):
        self.calls.append(("order", name, is_buy, sz, px, order_type, reduce_only))
        return {"status": "ok", "response": {"data": {"statuses": [{"filled": {"totalSz": str(sz), "avgPx": "400", "oid": 1}}]}}}


def test_hl_trader_order_flow():
    t = H.HyperliquidTrader(FakeExchange(), "0xabc", leverage=3)
    assert t.equity_usd() == 1254       # 700 xyz + 300 main + 254 spot (USOL and USDC)
    assert t.margin_usd() == 700        # but only the xyz dex is margin by default
    f = t.market("xyz:TSLA", "short", 1000.5, 400.0, slippage_bps=30, isolated=True)
    assert t.ex.calls[0] == ("lev", 3, "xyz:TSLA", False)
    _, name, is_buy, sz, px, ot, ro = t.ex.calls[1]
    assert (name, is_buy, sz, px, ot, ro) == ("xyz:TSLA", False, 2.501, 398.8, {"limit": {"tif": "Ioc"}}, False)
    assert f.size_usd == pytest.approx(2.501 * 400)
    t.market("xyz:TSLA", "long", 400, 400.0, reduce_only=True)
    assert len([c for c in t.ex.calls if c[0] == "lev"]) == 1 and t.ex.calls[-1][-1] is True
    with pytest.raises(VenueError, match="below one lot"):
        t.market("xyz:TSLA", "long", 0.1, 400.0)


def test_hl_sweep_sells_usol_and_asks_for_the_transfer_with_an_agent_key():
    ex = FakeExchange()
    t = H.HyperliquidTrader(ex, "0xabc")
    assert t.spot_value_usd() == 254                      # 2.5 USOL at $100 + 4 USDC
    out = t.sweep_spot(min_usd=10)
    sell = next(c for c in ex.calls if c[0] == "order")
    assert sell[1] == "@156" and sell[2] is False and sell[3] == 2.5 and sell[4] < 100
    assert out["sold_usol"] == 2.5                        # fake fills at 400
    assert not any(c[0] == "send" for c in ex.calls)      # an agent key can't sign transfers: never tried
    acts = t.action_needed()
    assert [(a["from"], a["to"], a["usd"]) for a in acts] == [("spot", "xyz", 1004.0), ("perp", "xyz", 300.0)]
    assert "main wallet" in acts[0]["message"]


def test_hl_sweep_moves_usdc_to_xyz_when_signed_by_the_main_wallet():
    ex = FakeExchange()
    ex.wallet = type("W", (), {"address": "0xABC"})()
    t = H.HyperliquidTrader(ex, "0xabc")
    out = t.sweep_spot(min_usd=10)
    assert ("send", "0xabc", "spot", "xyz", "USDC:0xusdc", 1004.0) in ex.calls
    assert ("send", "0xabc", "", "xyz", "USDC:0xusdc", 300.0) in ex.calls
    assert t.action_needed() == [] and len(out["moved"]) == 2


def test_hl_margin_counts_only_usable_collateral():
    ex = FakeExchange()
    t = H.HyperliquidTrader(ex, "0xabc")
    assert t.equity_usd() == 1254                         # the ledger sees everything
    assert t.margin_usd() == 700                          # default mode: only the xyz dex
    t._mode = "dexAbstraction"
    assert t.margin_usd() == 1000                         # main-dex USDC is pulled into xyz orders
    t._mode = "unifiedAccount"
    assert t.margin_usd() == 1000                         # max(perp books, spot USDC 4); never USOL
    ex.info.mode, t._mode = "unifiedAccount", None
    t.sweep_spot(min_usd=10)
    assert t.action_needed() == []                        # unified: spot USDC is already collateral


def test_hl_sweep_leaves_dust_alone():
    ex = FakeExchange()
    ex.info.usol = 0.01
    out = H.HyperliquidTrader(ex, "0xabc").sweep_spot(min_usd=10)
    assert "sold_usol" not in out and not any(c[0] == "order" for c in ex.calls)
