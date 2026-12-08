import json
import os

from equinox_bot import main as M
from equinox_bot.config import Config
from equinox_bot.deposits import public_accounts, sync_deposits, to_event
from equinox_bot.feeds import FeedError
from equinox_bot.profit import Ledger, read_events

SIG_A = "5" * 88
SIG_B = "4" * 87


class Resp:
    def __init__(self, body, code=200):
        self.body, self.code = body, code

    def raise_for_status(self):
        if self.code >= 400:
            raise RuntimeError(f"HTTP {self.code}")

    def json(self):
        return self.body


def site(rows, **kw):
    return lambda url: Resp({"deposits": rows, "buyback": "Buy111", "complete": True, **kw})


ROWS = [
    {"id": SIG_A, "t": 1_800_000_000_000, "desk": "desk-hl", "venue": "hyperliquid", "usd": 225.0, "sol": 1.5},
    {"id": SIG_B, "t": 1_800_000_100_000, "desk": "desk-lighter", "venue": "lighter", "usd": 120.5, "usdc": 120.5},
]


def test_routed_fees_are_booked_once_by_signature(tmp_path):
    journal = str(tmp_path / "journal.jsonl")
    led = Ledger()
    added, body = sync_deposits("https://site/api/deposits", journal, led.applied, {"desk-hl", "desk-lighter"}, get=site(ROWS))
    assert [e["id"] for e in added] == [SIG_A, SIG_B] and body["buyback"] == "Buy111"
    assert added[0]["note"] == "fees routed: 1.5000 SOL to Hyperliquid" and added[0]["source"] == "chain"
    assert added[0]["t"] == 1_800_000_000
    led.ingest(read_events(journal))
    assert led.capital_usd == 345.5 and led.by_desk == {"desk-hl": 225.0, "desk-lighter": 120.5}
    # read again (and again): nothing new is written or booked
    for _ in range(3):
        again, _ = sync_deposits("https://site/api/deposits", journal, led.applied, None, get=site(ROWS))
        assert again == []
        assert led.ingest(read_events(journal)) == []
    assert len(read_events(journal)) == 2 and led.capital_usd == 345.5


def test_a_deposit_npm_run_route_already_journaled_isnt_added_again(tmp_path):
    journal = str(tmp_path / "journal.jsonl")
    with open(journal, "w") as f:
        f.write(json.dumps({"id": SIG_A, "t": 1, "kind": "deposit", "usd": 224.1, "desk": "desk-hl", "source": "route"}) + "\n")
    added, _ = sync_deposits("u", journal, [], None, get=site(ROWS))
    assert [e["id"] for e in added] == [SIG_B]
    # nor one the ledger has booked but the journal lost
    added, _ = sync_deposits("u", str(tmp_path / "other.jsonl"), [SIG_A, SIG_B], None, get=site(ROWS))
    assert added == []


def test_later_reads_ask_only_for_recent_deposits(tmp_path):
    journal = str(tmp_path / "journal.jsonl")
    urls = []

    def get(url):
        urls.append(url)
        return site(ROWS)(url)
    sync_deposits("https://site/api/deposits", journal, [], None, get=get)
    sync_deposits("https://site/api/deposits", journal, [], None, get=get)
    assert urls[0] == "https://site/api/deposits"
    assert urls[1] == f"https://site/api/deposits?since={(1_800_000_100 - 2 * 86_400) * 1000}"


def test_bad_rows_are_skipped():
    assert to_event({"id": "short", "desk": "desk-hl", "usd": 5}) is None
    assert to_event({"id": SIG_A, "desk": "desk-hl", "usd": -5}) is None
    assert to_event({"id": SIG_A, "desk": "desk-hl", "usd": "nan"}) is None
    assert to_event({"id": SIG_A, "desk": "desk-x", "usd": 5}, {"desk-hl"}) is None
    assert to_event({"id": SIG_A + ":desk-lighter", "desk": "desk-lighter", "venue": "lighter", "usd": 6})["id"].endswith(":desk-lighter")


def test_status_carries_public_accounts_and_never_a_key(tmp_path, monkeypatch):
    env = {"HL_ACCOUNT_ADDRESS": "0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD", "LIGHTER_ACCOUNT_INDEX": "42",
           "HL_AGENT_KEY": "0x" + "ab" * 32, "LIGHTER_API_KEY": "cd" * 40}
    assert public_accounts(env, "0x" + "12" * 20) == {
        "hyperliquid": {"address": "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd"},
        "lighter": {"account_index": 42, "l1_address": "0x" + "12" * 20}}
    assert public_accounts({"HL_ACCOUNT_ADDRESS": "nope", "LIGHTER_ACCOUNT_INDEX": "x"}) == {}

    for k, v in env.items():
        monkeypatch.setenv(k, v)
    monkeypatch.setenv("EQX_STATE_PATH", str(tmp_path / "state.json"))
    monkeypatch.setenv("EQX_STOP_PATH", str(tmp_path / "STOP"))
    monkeypatch.setattr(M, "lighter_l1_address", lambda idx: None)

    class F:
        def opportunities(self):
            raise FeedError("down")
    monkeypatch.setattr(M, "Feed", F)
    M.run("once", [])
    raw = (tmp_path / "status.json").read_text()
    st = json.loads(raw)
    assert st["accounts"] == {"hyperliquid": {"address": env["HL_ACCOUNT_ADDRESS"].lower()}, "lighter": {"account_index": 42}}
    assert env["HL_AGENT_KEY"][2:] not in raw and env["LIGHTER_API_KEY"] not in raw


def test_paths_can_follow_the_mode(monkeypatch, tmp_path):
    monkeypatch.setenv("EQX_STATE_PATH", str(tmp_path / "{mode}" / "state.json"))
    c = Config.from_env()
    assert c.state_path == str(tmp_path / "paper" / "state.json") and c.journal == str(tmp_path / "paper" / "journal.jsonl")
    monkeypatch.setenv("EQX_MODE", "live")
    c = Config.from_env()
    assert c.state_path == str(tmp_path / "live" / "state.json") and c.status_file == str(tmp_path / "live" / "status.json")
    assert os.path.dirname(c.state_path) != os.path.dirname(Config().state_path)


def test_distribution_alert_says_where_to_send_and_what_to_run():
    msg = M.distribution_steps(70.0, "Buy111")
    assert "$70.00" in msg and "Buy111" in msg and "python -m equinox_bot distribute" in msg
    assert "the buyback wallet" in M.distribution_steps(70.0, None)


def live_once(tmp_path, monkeypatch, sync):
    from equinox_bot.opps import HL, LIGHTER
    from equinox_bot.paper import PaperVenue
    monkeypatch.setenv("EQX_MODE", "live")
    monkeypatch.setenv("EQX_STATE_PATH", str(tmp_path / "state.json"))
    monkeypatch.setenv("EQX_STOP_PATH", str(tmp_path / "STOP"))
    monkeypatch.setenv("EQX_DEPOSITS_URL", "https://site/api/deposits")
    monkeypatch.setenv("EQX_CHAIN", "solana")              # the pump.fun edition reads routed fees from the site
    monkeypatch.setenv("EQX_INITIAL_CAPITAL_USD", "1000")
    monkeypatch.setattr(M, "build_venues", lambda cfg, state: {HL: PaperVenue(HL, 700, 0, 0), LIGHTER: PaperVenue(LIGHTER, 700, 0, 0)})
    monkeypatch.setattr(M, "sync_deposits", sync)
    logged = []
    monkeypatch.setattr(M, "log", lambda event, **kw: logged.append((event, kw)))

    class F:
        def opportunities(self):
            return []
    monkeypatch.setattr(M, "Feed", F)
    M.run("once", [])
    return json.loads((tmp_path / "status.json").read_text()), logged


def test_live_books_deposits_before_judging_profit(tmp_path, monkeypatch):
    def sync(url, journal, applied, desks, get=None):
        return sync_deposits(url, journal, applied, desks, get=site([dict(ROWS[0], usd=400.0)]))
    st, logged = live_once(tmp_path, monkeypatch, sync)
    # equity 1400 on 1000 by hand + 400 routed: no profit, so no distribution
    assert st["ledger"]["capital_usd"] == 1400 and st["profit_usd"] == 0
    assert not any(e == "distribution_due" for e, _ in logged)


def test_live_holds_the_profit_check_when_deposits_cant_be_read(tmp_path, monkeypatch):
    def down(*a, **kw):
        raise RuntimeError("site down")
    st, logged = live_once(tmp_path, monkeypatch, down)
    # $400 of equity above capital could be an unbooked deposit: no distribution is called
    assert st["profit_usd"] == 400
    assert not any(e == "distribution_due" for e, _ in logged)
    assert any(e == "profit" and "waiting" in kw for e, kw in logged)
