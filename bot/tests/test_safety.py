"""The launch fixes: Lighter fills, the kill switch, degraded feeds, the journal, the ledger order,
starting capital, de-risking, funding smoothing, alerts."""
from __future__ import annotations

import multiprocessing
import os

import pytest

from equinox_bot import main as M
from equinox_bot.config import Config
from equinox_bot.engine import Engine
from equinox_bot.feeds import Feed, FeedError
from equinox_bot.opps import HL, LIGHTER
from equinox_bot.ops import Alerter
from equinox_bot.paper import PaperVenue
from equinox_bot.profit import Ledger, append_event, read_events
from equinox_bot.venues.base import Fill, VenueError
from test_bot import FAST, opp, sides


class Venue(PaperVenue):
    """A paper venue with knobs: partial fills, failing closes, and liquidation prices."""

    def __init__(self, venue, cash=10_000.0):
        super().__init__(venue, cash, 0, 0)
        self.fill = 1.0
        self.close_failures = 0
        self.liq: dict[str, tuple[float, bool]] = {}     # symbol -> (liquidation price, isolated)
        self.closes = 0

    def market(self, symbol, side, size_usd, ref_price, *, reduce_only=False, slippage_bps=30.0, **kw):
        if self.fill < 1.0 and not reduce_only:
            if self.fill == 0:
                return Fill(symbol=symbol, side=side, price=ref_price, size_usd=0.0)
            size_usd *= self.fill
        return super().market(symbol, side, size_usd, ref_price, reduce_only=reduce_only)

    def close(self, symbol, ref_price):
        self.closes += 1
        if self.close_failures > 0:
            self.close_failures -= 1
            raise VenueError(f"{self.venue}: close refused")
        return super().close(symbol, ref_price)

    def positions(self):
        out = super().positions()
        for p in out:
            if p.symbol in self.liq:
                p.liquidation, p.isolated = self.liq[p.symbol]
        return out


def eng(**cfg) -> Engine:
    slept: list[float] = []
    e = Engine(Config(**{**FAST, **cfg}), {HL: Venue(HL), LIGHTER: Venue(LIGHTER)}, sleep=slept.append)
    e.slept = slept
    return e


# ---------------------------------------------------------------- 1. Lighter IOC fills

def test_unfilled_lighter_ioc_closes_the_hyperliquid_leg():
    e = eng()
    e.venues[LIGHTER].fill = 0.0
    assert e.step([opp()])["opened"] == 0
    assert sides(e) == {}                                     # not counted as hedged, HL leg closed


def test_partial_lighter_fill_trims_hyperliquid_to_match():
    e = eng()
    e.venues[LIGHTER].fill = 0.4
    assert e.step([opp()])["opened"] == 1
    s = sides(e)
    assert s[(LIGHTER, "TSLA")][1] == pytest.approx(3600 * 0.4)
    assert s[(HL, "xyz:TSLA")][1] == pytest.approx(s[(LIGHTER, "TSLA")][1])


def test_sliver_fill_below_the_minimum_closes_both():
    e = eng()
    e.venues[LIGHTER].fill = 0.005                            # $18 of $3,600, under the $25 minimum
    assert e.step([opp()])["opened"] == 0
    assert sides(e) == {}


# ---------------------------------------------------------------- 2. kill switch

def test_kill_switch_retries_until_both_venues_are_flat():
    alerts = []
    e = eng()
    e.notify = lambda ev, kw: alerts.append(ev)
    e.step([opp("A"), opp("B")])
    e.venues[HL].close_failures = 5                           # the venue refuses closes for a while
    assert e.step([opp("A"), opp("B")], stop_requested=True) == {"stopped": True}
    assert sides(e) == {} and e.stopped                       # only returns once flat
    assert e.slept[:3] == [2.0, 4.0, 8.0]                     # with backoff
    assert "kill_switch" in alerts and "unwind_incomplete" in alerts


def test_unwind_reports_exposure_it_could_not_close():
    e = eng()
    e.step([opp()])
    e.venues[LIGHTER].close_failures = 99
    assert e.unwind([opp()], "test", max_rounds=3) is False
    assert (LIGHTER, "TSLA") in sides(e)


def test_halted_bot_stays_flat_and_resumes_when_cleared():
    e = eng()
    e.step([opp()], stop_requested=True)
    assert e.step([opp()], stop_requested=True) == {"stopped": True} and sides(e) == {}
    assert e.step([opp()])["opened"] == 1 and not e.stopped


# ---------------------------------------------------------------- 3. degraded feeds

def test_missing_or_partial_feed_never_closes_held_pairs():
    e = eng()
    e.step([opp("TSLA"), opp("NVDA")])
    assert len(sides(e)) == 4
    e.step([])                                                # empty feed
    e.step([opp("NVDA")])                                     # partial: TSLA missing (e.g. >3% basis)
    e.step([], feed_ok=False)                                 # feed down
    assert len(sides(e)) == 4


def test_stray_means_no_partner_leg_and_needs_a_second_look():
    e = eng(stray_confirm=2)
    e.venues[HL].market("xyz:TSLA", "short", 1000, 400)       # a leg with nothing on Lighter
    e.step([], feed_ok=False)
    assert (HL, "xyz:TSLA") in sides(e)                       # first sighting: not yet
    e.step([], feed_ok=False)
    assert sides(e) == {}                                     # closed from positions alone


def test_renamed_markets_pair_up_without_market_data():
    e = eng()
    e.venues[HL].market("xyz:GOLD", "short", 1000, 2600)
    e.venues[LIGHTER].market("XAU", "long", 1000, 2600)
    pairs, strays = e.book([])
    assert strays == [] and pairs[0].market == "GOLD" and pairs[0].hedged
    e.step([])
    assert len(sides(e)) == 2


def test_feed_raises_on_empty_answers():
    class H:
        def __init__(self, reply):
            self.reply = reply

        def request(self, *a, **k):
            return self.reply
    with pytest.raises(FeedError):
        Feed(H([{"universe": []}, []]), H({})).opportunities()
    with pytest.raises(FeedError):
        Feed(H([{"universe": [{"name": "xyz:TSLA"}]}, [{}]]), H({"funding_rates": [], "order_book_details": []})).opportunities()


# ---------------------------------------------------------------- 4. one writer, a journal

def test_cli_deposit_during_a_running_loop_is_not_lost(tmp_path, monkeypatch):
    monkeypatch.setenv("EQX_STATE_PATH", str(tmp_path / "state.json"))
    cfg = Config.from_env()
    loop = Ledger()
    loop.ingest([{"id": "initial", "kind": "deposit", "usd": 1000}])
    M.save_state(cfg.state_path, {"ledger": loop.dump()})
    # the CLI records a deposit while the loop holds its own copy of the ledger in memory
    M.journal_cmd("deposit", cfg, ["250", "fees routed", "--desk", "desk-hl", "--id", "sig1"], None)
    M.save_state(cfg.state_path, {"ledger": loop.dump()})     # the loop's save would have erased it before
    assert M.pending_ledger(cfg).capital_usd == 1250          # `profit` already sees it
    loop.ingest(read_events(cfg.journal))                     # next loop step books it
    assert loop.capital_usd == 1250 and loop.by_desk == {"desk-hl": 250}
    loop.ingest(read_events(cfg.journal))                     # and only once
    M.journal_cmd("deposit", cfg, ["250", "again", "--id", "sig1"], None)
    loop.ingest(read_events(cfg.journal))
    assert loop.capital_usd == 1250


def _writer(path, n, tag):
    for i in range(n):
        append_event(path, {"id": f"{tag}-{i}", "kind": "deposit", "usd": 1, "note": "x" * 200})


def test_concurrent_journal_writers_never_interleave(tmp_path):
    path = str(tmp_path / "journal.jsonl")
    ps = [multiprocessing.get_context("spawn").Process(target=_writer, args=(path, 100, t)) for t in "abcd"]
    for p in ps:
        p.start()
    for p in ps:
        p.join()
    events = read_events(path)
    assert len(events) == 400 and len({e["id"] for e in events}) == 400
    led = Ledger()
    led.ingest(events)
    assert led.capital_usd == 400


def test_only_one_trading_process_per_state_file(tmp_path):
    path = str(tmp_path / "state.json")
    held = M.lock_state(path)
    with pytest.raises(SystemExit, match="another bot process"):
        M.lock_state(path)
    held.close()


# ---------------------------------------------------------------- 5. withdraw first, then distribute

def test_distribution_after_withdrawal_keeps_the_compound_share(tmp_path, monkeypatch):
    monkeypatch.setenv("EQX_STATE_PATH", str(tmp_path / "state.json"))
    cfg = Config.from_env()
    led = Ledger()
    led.ingest([{"id": "initial", "kind": "deposit", "usd": 1000}])
    M.save_state(cfg.state_path, {"ledger": led.dump()})
    assert led.split(1100, 70) == (70.0, 30.0)                # distribution_due: burn 70, compound 30
    equity_after_withdrawal = 1030.0
    M.journal_cmd("distribute", cfg, ["70"], equity_after_withdrawal)
    led.ingest(read_events(cfg.journal))
    assert (led.capital_usd, led.burned_usd, led.compounded_usd) == (1030, 70, 30)
    assert led.profit(equity_after_withdrawal) == 0           # no phantom profit to split again
    with pytest.raises(SystemExit, match="Withdraw first"):
        M.journal_cmd("distribute", cfg, ["70"], equity_after_withdrawal)


# ---------------------------------------------------------------- 6. starting capital

def test_live_capital_starts_from_treasury_deposits():
    cfg = Config(live=True)
    t = {"wallets": [{"id": "desk-hl", "role": "strategy", "chain": "hyperliquid", "depositedUsd": 500},
                     {"id": "desk-lighter", "role": "strategy", "chain": "lighter", "depositedUsd": 400},
                     {"id": "desk-c", "role": "strategy", "chain": "drift", "planned": True, "depositedUsd": 9}]}
    led = Ledger()
    led.ingest(M.initial_deposits(cfg, led, 0.0, t))
    assert led.capital_usd == 900 and led.by_desk == {"desk-hl": 500, "desk-lighter": 400}
    assert M.initial_deposits(cfg, led, 0.0, t) == []          # never twice
    cfg.initial_capital_usd = 1234
    fresh = Ledger()
    fresh.ingest(M.initial_deposits(cfg, fresh, 0.0, t))
    assert fresh.capital_usd == 1234


def test_burn_share_comes_from_treasury_json(monkeypatch):
    assert Config.from_env().burn_pct == 70
    monkeypatch.setenv("EQX_BURN_PCT", "50")
    with pytest.raises(ValueError, match="treasury.json"):
        Config.from_env()


def test_paper_default_is_the_real_desk_size(monkeypatch):
    monkeypatch.delenv("EQX_PAPER_USD_PER_VENUE", raising=False)
    v = M.build_venues(Config(), {})
    assert v[HL].cash == 500 and v[LIGHTER].cash == 500


# ---------------------------------------------------------------- 7. de-risk

def _held(e, liq=None, isolated=False, venue=HL, size=None):
    e.step([opp()])
    if size is not None:
        for v in (HL, LIGHTER):
            p = e.venues[v].positions()[0]
            e.venues[v].market(p.symbol, "long" if p.side == "short" else "short", p.size_usd - size, 400, reduce_only=True)
    sym = "xyz:TSLA" if venue == HL else "TSLA"
    e.venues[venue].liq[sym] = (liq, isolated)


def test_derisk_halves_a_cross_margin_pair():
    e = eng()
    _held(e, liq=450)                                         # short HL at 400, liquidation 12.5% away
    e.step([opp()])
    s = sides(e)
    assert s[(HL, "xyz:TSLA")][1] == pytest.approx(1800) and s[(LIGHTER, "TSLA")][1] == pytest.approx(1800)


def test_derisk_closes_an_isolated_pair():
    e = eng()
    _held(e, liq=450, isolated=True)                          # halving wouldn't move an isolated liq price
    e.step([opp()])
    assert sides(e) == {}


def test_derisk_closes_when_very_close_or_too_small_to_halve():
    e = eng()
    _held(e, liq=420)                                         # 5% away: under half the buffer
    e.step([opp()])
    assert sides(e) == {}
    e = eng()
    _held(e, liq=450, size=40)                                # halves would be $20 < $25 minimum
    e.step([opp()])
    assert sides(e) == {}


def test_reduce_respects_the_minimum_order():
    e = eng()
    e.step([opp()])
    p = e.venues[HL].positions()[0]
    assert e._reduce(HL, p, 10, 400, "test", None) is False
    assert sides(e)[(HL, "xyz:TSLA")][1] == pytest.approx(3600)


# ---------------------------------------------------------------- 9. funding smoothing

def test_entry_needs_history_and_a_smoothed_gap():
    e = eng(min_history_minutes=60, funding_smooth_hours=8)
    t = 1_000_000.0
    calm = opp(hl_f=0.000005)                                 # 4.4%/yr: below the 15% entry gap
    for i in range(60):
        e.step([calm], now=t + i * 60)
    spike = opp(hl_f=0.0001)                                  # one 87.6%/yr print
    assert e.step([spike], now=t + 3660)["opened"] == 0       # the average is still ~5.8%/yr
    e2 = eng(min_history_minutes=60, funding_smooth_hours=8)
    assert e2.step([spike], now=t)["opened"] == 0             # no history yet
    opened = [e2.step([spike], now=t + i * 60)["opened"] for i in range(1, 62)]
    assert opened.index(1) == 59 and sum(opened) == 1         # opens once it has an hour of steady gap


def test_exit_confirmation_spans_two_funding_intervals():
    e = eng(exit_confirm=3, exit_confirm_minutes=120, funding_smooth_hours=1e-6)
    t = 1_000_000.0
    e.step([opp()], now=t)
    faded = [opp(hl_f=0.000001)]
    for i in range(1, 120):                                   # 119 checks a minute apart: still held
        e.step(faded, now=t + i * 60)
    assert len(sides(e)) == 2
    e.step(faded, now=t + 121 * 60)
    assert sides(e) == {}


def test_docs_defaults_mention_the_smoothing():
    c = Config()
    assert c.exit_confirm_minutes >= 60 and c.min_history_minutes >= 60 and c.funding_smooth_hours >= 1


# ---------------------------------------------------------------- 12. ops

def test_alerts_go_to_the_webhook_once_per_window():
    sent, clock = [], [0.0]
    a = Alerter("https://example.invalid/hook", chat_id="42", every=900, post=lambda u, b: sent.append(b), clock=lambda: clock[0])
    assert a.send("kill_switch", {"why": "x"})
    assert not a.send("kill_switch", {"why": "x"})            # deduped
    assert not a.send("step", {})                             # not an alert
    clock[0] = 1000
    assert a.send("kill_switch", {"why": "x"})
    assert sent[0]["content"] == sent[0]["text"] and sent[0]["chat_id"] == "42"
    assert not Alerter("").send("error", {})                  # no webhook: nothing


def test_low_margin_is_flagged():
    e = eng(leverage=3)
    e.step([opp()])
    e.venues[HL].cash = 500                                   # $3,600 notional on $500: 7.2x
    rep = {m["venue"]: m for m in e.margin_report()}
    assert rep[HL]["low"] and not rep[LIGHTER]["low"]


def test_once_writes_status_and_state(tmp_path, monkeypatch):
    monkeypatch.setenv("EQX_STATE_PATH", str(tmp_path / "state.json"))
    monkeypatch.setenv("EQX_STOP_PATH", str(tmp_path / "STOP"))

    class F:
        def opportunities(self):
            raise FeedError("down")
    monkeypatch.setattr(M, "Feed", F)
    M.run("once", [])
    import json
    st = json.loads((tmp_path / "status.json").read_text())
    assert st["state"] == "degraded" and st["mode"] == "paper" and st["ledger"]["capital_usd"] == 1000
    assert os.path.exists(tmp_path / "state.json")


def test_live_refuses_a_paper_state_file(tmp_path, monkeypatch):
    monkeypatch.setenv("EQX_STATE_PATH", str(tmp_path / "state.json"))
    M.save_state(str(tmp_path / "state.json"), {"mode": "paper", "ledger": {"capital_usd": 1000}})
    monkeypatch.setenv("EQX_MODE", "live")
    with pytest.raises(SystemExit, match="paper ledger"):
        M.run("once", [])
