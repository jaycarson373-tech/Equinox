"""The Elysium edition's pipeline: Relay quote checks, the step ledger, the LIVE gate, caps, reconciliation and the
profit journal. Chain and Relay are in-memory fakes here; tests/test_elysium_fork.py runs the same pipeline against
a fork of live Elysium."""
from __future__ import annotations

import copy
import itertools
import json
from pathlib import Path

import pytest

from equinox_bot.elysium.chain import ChainError, calldata, selector, TOPIC, VAULT
from equinox_bot.elysium.ledger import ElysiumLedger
from equinox_bot.elysium.pipeline import ElyConfig, Pipeline
from equinox_bot.elysium.relay import (RelayError, back_request, check_back_quote, check_out_quote, normalize_quote,
                                       normalize_status, out_request, usdc8)
from equinox_bot.profit import Ledger, read_events

FIX = Path(__file__).parent / "fixtures"
WEI = 10**18
USER, RECIP = "0x5e1f0000000000000000000000000000000e0b01", "0x5e1f0000000000000000000000000000000e0b02"
LIGHTER = "0x5e1f0000000000000000000000000000000e0b03"
OP, BRIDGE = "0x00000000000000000000000000000000000000a2", USER
TOKEN = "0x2b2fb112096371a0dc9a3138a94f344e40da78d9"


def raw(name):
    return json.loads((FIX / name).read_text())


# ---------------------------------------------------------------------- 1. Relay quotes (recorded from the live API)

def test_selectors_match_the_contracts():
    # `cast sig` on the deployed ABI
    assert selector("claim", []).hex() == "4e71d92d"
    assert selector("release", ["uint256"]).hex() == "37bdc99b"
    assert selector("burn", ["uint256"]).hex() == "42966c68"
    assert selector("nextRun", ["address"]).hex() == "0f55523a"
    assert TOPIC["Burned"] == "0x23ff0e75edf108e3d0392d92e13e8c8a868ef19001bd49f9e94876dc46dff87f"
    assert calldata(VAULT, "release", [5]).startswith("0x37bdc99b" + "0" * 63 + "5")


def test_out_quotes_to_hyperliquid_and_arbitrum_pass_their_checks():
    hl = check_out_quote(normalize_quote(raw("relay_to_hl.json")), leg="hyperliquid", user=USER, recipient=RECIP, amount_wei=2 * WEI)
    assert hl["tx"]["to"] == "0x0729e2a4716d9f7dd17858d5d504426d228697f7" and hl["tx"]["value"] == 2 * WEI
    assert hl["decimals"] == 8 and hl["min_out_raw"] <= hl["out_raw"]
    arb = check_out_quote(normalize_quote(raw("relay_to_arb.json")), leg="arbitrum", user=USER, recipient=RECIP, amount_wei=2 * WEI)
    assert arb["decimals"] == 6 and 50 < arb["out_raw"] / 1e6 < 500


@pytest.mark.parametrize("tamper, msg", [
    (lambda q: q["details"].update(recipient=LIGHTER), "recipient changed"),
    (lambda q: q["steps"][0]["items"][0]["data"].update(to=LIGHTER), "unknown contract"),
    (lambda q: q["steps"][0]["items"][0]["data"].update(value="3000000000000000000"), "value changed"),
    (lambda q: q["steps"][0]["items"][0]["data"].update(**{"from": LIGHTER}), "not from the bridge wallet"),
    (lambda q: q["details"]["totalImpact"].update(percent="-4.5"), "exceeds"),
    (lambda q: q["details"]["currencyOut"]["currency"].update(address="0x" + "11" * 16), "output currency"),
    (lambda q: q["steps"].append(copy.deepcopy(q["steps"][0])), "single transaction"),
])
def test_out_quote_tampering_is_refused(tamper, msg):
    q = raw("relay_to_hl.json")
    tamper(q)
    with pytest.raises(RelayError, match=msg):
        check_out_quote(normalize_quote(q), leg="hyperliquid", user=USER, recipient=RECIP, amount_wei=2 * WEI)


def test_wrong_leg_or_amount_is_refused():
    with pytest.raises(RelayError, match="output currency"):
        check_out_quote(normalize_quote(raw("relay_to_hl.json")), leg="arbitrum", user=USER, recipient=RECIP, amount_wei=2 * WEI)
    with pytest.raises(RelayError, match="input amount"):
        check_out_quote(normalize_quote(raw("relay_to_hl.json")), leg="hyperliquid", user=USER, recipient=RECIP, amount_wei=WEI)


def test_back_quote_is_one_authorization_and_one_send_asset_to_the_depository():
    q = check_back_quote(normalize_quote(raw("relay_to_ely.json")), user=RECIP, recipient=USER, amount_usdc8=10_000_000_000)
    assert q["send_asset"]["destination"] == "0x66cf0aace1b4e562593bec10ec7868fba9932224"
    assert q["send_asset"]["amount"] == "100.000000" and q["nonce"] == q["send_asset"]["nonce"]
    bad = raw("relay_to_ely.json")
    bad["steps"][1]["items"][0]["data"]["action"]["parameters"]["destination"] = LIGHTER
    with pytest.raises(RelayError, match="depository"):
        check_back_quote(normalize_quote(bad), user=RECIP, recipient=USER, amount_usdc8=10_000_000_000)
    bad = raw("relay_to_ely.json")
    bad["steps"][0]["items"][0]["data"]["sign"]["value"]["nonce"] += 1
    with pytest.raises(RelayError, match="nonces differ"):
        check_back_quote(normalize_quote(bad), user=RECIP, recipient=USER, amount_usdc8=10_000_000_000)
    bad = raw("relay_to_ely.json")
    bad["steps"][1]["items"][0]["data"]["action"]["parameters"]["fromSubAccount"] = LIGHTER
    with pytest.raises(RelayError, match="unexpected asset or account"):
        check_back_quote(normalize_quote(bad), user=RECIP, recipient=USER, amount_usdc8=10_000_000_000)


def test_usdc8_and_status():
    assert usdc8("50.000000") == 5_000_000_000 and usdc8("1") == 100_000_000
    with pytest.raises(RelayError):
        usdc8("1e5")
    assert normalize_status({"status": "refund"})["state"] == "failed"
    assert normalize_status({"status": "success", "txHashes": ["0xab", 3]})["tx_hashes"] == ["0xab"]
    assert normalize_status({"status": "waiting"})["state"] == "pending"
    assert out_request("arbitrum", USER, RECIP, 7)["destinationCurrency"] == "0xaf88d065e77c8cc2239327c5edb3a432268e5831"
    assert back_request(RECIP, USER, 9)["originChainId"] == 1337


# ---------------------------------------------------------------------- 2. the ledger

def test_dry_run_rows_never_carry_a_transaction():
    led = ElysiumLedger(":memory:")
    with pytest.raises(ValueError, match="never records"):
        led.record(run="r", step="claim", state="dry-run", mode="dry-run", tx_hash="0x1")
    with pytest.raises(ValueError, match="never records"):
        led.record(run="r", step="claim", state="confirmed", mode="dry-run")
    with pytest.raises(ValueError, match="unknown ledger step"):
        led.record(run="r", step="withdraw", state="confirmed", mode="live")
    row = led.record(run="r", step="bridge", state="submitted", mode="live", amount=5, relay_request="0x" + "1" * 64)
    assert led.inflight()[0]["id"] == row["id"]
    led.settle(row["id"], "confirmed")
    assert not led.inflight() and led.sum("bridge") == 5
    with pytest.raises(ValueError, match="only a submitted"):
        led.settle(row["id"], "failed")


# ---------------------------------------------------------------------- 3. the pipeline, against fakes

class FakeChain:
    """The vault and the engine as the contracts behave, enough for the pipeline's reads, simulations and writes."""

    def __init__(self, keys=True):
        self.armed = False
        self.addresses = {"vault": "0x" + "aa" * 20, "engine": "0x" + "bb" * 20}
        self.keys = keys
        self.v = {"token": TOKEN, "operator": OP, "bridge": BRIDGE, "claimable": 8 * WEI, "deskBalance": 0, "maxReleasePerRun": 50 * WEI,
                  "next_release": 0, "released": 0}
        self.e = {"token": TOKEN, "operator": OP, "balance": 0, "maxPerRun": 25 * WEI, "allowed": True}
        self.balances = {BRIDGE: WEI}
        self.sent, self.writes, self.n = [], [], 0
        self.chain = 99901

    def address(self, role):
        return {"operator": OP, "bridge": BRIDGE}[role] if self.keys else None

    def can_sign(self):
        return self.keys

    def chain_id(self):
        return self.chain

    def balance(self, a):
        return self.e["balance"] if a == self.addresses["engine"] else self.balances.get(a, 0)

    def read(self, contract, name, args=()):
        return self.simulate(None, contract, name, args)

    def simulate(self, sender, contract, name, args=(), value=0):
        if contract == "vault":
            if name == "schedule":
                return (self.v["next_release"], 0)
            if name == "claim":
                return self.v["claimable"]
            if name == "release":
                if sender != self.v["operator"] or args[0] > self.v["deskBalance"]:
                    raise ChainError("execution reverted")
                return None
            return self.v[name]
        if name == "nextRun":
            amt = min(self.e["balance"], self.e["maxPerRun"])
            return (amt, self.e["allowed"])
        if name == "burn":
            return min(self.e["balance"], self.e["maxPerRun"]) * 1000   # 1 HYPE buys 1000 EQX
        return self.e[name]

    def _need(self):
        if not self.armed:
            raise ChainError("live execution is not armed")

    def write(self, role, contract, name, args=(), value=0):
        self._need()
        self.n += 1
        h = "0x%064x" % self.n
        self.writes.append((role, contract, name, tuple(args), value, h))
        if name == "claim":
            amt = self.v["claimable"]
            self.v["deskBalance"] += amt
            self.v["claimable"] = 0
            self.last = ("Claimed", [amt])
        elif name == "release":
            self.v["deskBalance"] -= args[0]
            self.v["released"] += args[0]
            self.balances[BRIDGE] = self.balances.get(BRIDGE, 0) + args[0]
            self.v["next_release"] = 10**12
            self.last = ("Released", [args[0]])
        elif name == "fund":
            self.balances[BRIDGE] -= value
            self.e["balance"] += value
            self.last = ("Funded", [value])
        elif name == "burn":
            amt = min(self.e["balance"], self.e["maxPerRun"])
            out = amt * 1000
            if out < args[0]:
                raise ChainError("Slippage")
            self.e["balance"] -= amt
            self.last = ("Burned", [amt, out])
        return h

    def send(self, role, tx):
        self._need()
        self.n += 1
        h = "0x%064x" % self.n
        self.sent.append((role, tx, h))
        self.balances[BRIDGE] -= int(tx["value"])
        return h

    def receipt(self, h):
        return {"h": h, "event": self.last}

    def events(self, receipt, contract, name):
        ev = receipt["event"]
        return [ev[1]] if ev[0] == name else []


IDS = itertools.count(1)


def quote_for(body):
    """A Relay quote shaped like the recorded ones, echoing the request (what the live API does)."""
    if body["originChainId"] == 99901:
        q = raw("relay_to_hl.json" if body["destinationChainId"] == 1337 else "relay_to_arb.json")
        q["details"]["currencyIn"]["amount"] = body["amount"]
        q["details"]["recipient"], q["details"]["sender"] = body["recipient"], body["user"]
        d = q["steps"][0]["items"][0]["data"]
        d["value"], d["from"] = body["amount"], body["user"]
        out = int(body["amount"]) * 57 // 10**(18 - (8 if body["destinationChainId"] == 1337 else 6))
        q["details"]["currencyOut"]["amount"] = str(out)
        q["details"]["currencyOut"]["minimumAmount"] = str(out * 99 // 100)
    else:
        q = raw("relay_to_ely.json")
        q["details"]["currencyIn"]["amount"] = body["amount"]
        q["details"]["recipient"], q["details"]["sender"] = body["recipient"], body["user"]
        a, d = q["steps"][0]["items"][0]["data"], q["steps"][1]["items"][0]["data"]
        a["sign"]["value"]["wallet"] = a["sign"]["value"]["depositor"] = a["post"]["body"]["wallet"] = body["user"]
        n = int(body["amount"])
        d["action"]["parameters"]["amount"] = f"{n // 10**8}.{n % 10**8:08d}"[:-2]
        out = n * 10**10 // 57
        q["details"]["currencyOut"]["amount"], q["details"]["currencyOut"]["minimumAmount"] = str(out), str(out * 99 // 100)
    q["requestId"] = "0x%064x" % next(IDS)
    return normalize_quote(q)


class FakeRelay:
    def __init__(self, version="v3"):
        self.version = version
        self.statuses: dict[str, str] = {}
        self.quotes, self.posted = [], []

    def quote(self, body):
        q = quote_for(body)
        self.quotes.append((body, q))
        return q

    def status(self, rid):
        return normalize_status({"status": self.statuses.get(rid, "pending"), "txHashes": ["0x" + "ee" * 32]})

    def post_signature(self, post, sig):
        self.posted.append(sig)
        return {}


def make(tmp_path, live=True, keys=True, desk_live=True, lighter=True, **cfg_kw):
    cfg = ElyConfig(live=live, vault="0x" + "aa" * 20, engine="0x" + "bb" * 20, hl_account=RECIP,
                    lighter_deposit=LIGHTER if lighter else "", **cfg_kw)
    chain, relay = FakeChain(keys), FakeRelay()
    p = Pipeline(cfg, chain, relay, ElysiumLedger(":memory:"), str(tmp_path / "journal.jsonl"), 70.0, desk_live,
                 hype_usd=lambda: 57.0, now=lambda: 1_800_000_000.0)
    return p, chain, relay


def test_dry_run_by_default_plans_everything_and_sends_nothing(tmp_path):
    p, chain, relay = make(tmp_path, live=False)
    chain.v["deskBalance"] = 4 * WEI
    chain.e["balance"] = 2 * WEI
    r = p.tick()
    assert r["mode"] == "dry-run" and "LIVE is not true" in r["reason"]
    steps = [(a["step"], a["state"], a["leg"]) for a in r["actions"]]
    assert steps == [("claim", "dry-run", None), ("release", "dry-run", None), ("bridge", "dry-run", "arbitrum"),
                     ("bridge", "dry-run", "hyperliquid"), ("burn", "dry-run", None)]
    assert all(a["tx_hash"] is None for a in r["actions"])
    assert chain.sent == [] and chain.writes == [] and not chain.armed
    assert read_events(p.journal) == []
    legs = {a["leg"]: int(a["amount"]) for a in r["actions"] if a["step"] == "bridge"}
    assert legs == {"hyperliquid": 2 * WEI, "arbitrum": 2 * WEI}, "split 50/50 by config route shares"


@pytest.mark.parametrize("kw, why", [
    ({"keys": False}, "ELY_OPERATOR_KEY"),
    ({"desk_live": False}, "paper mode"),
])
def test_live_is_blocked_without_keys_or_a_live_desk(tmp_path, kw, why):
    p, chain, _ = make(tmp_path, **kw)
    r = p.tick()
    assert r["mode"] == "blocked" and why in r["reason"] and r["actions"] == []
    assert chain.writes == [] and chain.sent == []


def test_live_is_blocked_without_a_relay_key_or_on_the_wrong_roles(tmp_path):
    p, chain, relay = make(tmp_path)
    relay.version = "legacy"
    assert "RELAY_API_KEY" in p.tick()["reason"]
    relay.version = "v3"
    chain.v["operator"] = "0x" + "99" * 20
    assert "operator key" in p.tick()["reason"]
    chain.v["operator"] = OP
    chain.v["bridge"] = "0x" + "98" * 20
    assert "bridge key" in p.tick()["reason"]
    chain.v["bridge"] = BRIDGE
    chain.chain = 1
    assert "99901" in p.tick()["reason"]
    chain.chain = 99901
    chain.v["token"] = "0x" + "00" * 20
    assert "not launched" in p.tick()["reason"]
    assert chain.writes == [] and chain.sent == []


def test_live_tick_claims_releases_under_the_cap_and_bridges_both_legs(tmp_path):
    p, chain, relay = make(tmp_path)
    r = p.tick()
    assert r["mode"] == "live"
    names = [w[2] for w in chain.writes]
    assert names == ["claim", "release"]
    released = chain.writes[1][3][0]
    assert released == 5 * WEI, "per-run cap (ELY_MAX_RELEASE_HYPE_PER_RUN=5) under 8 HYPE claimed"
    assert [s[0] for s in chain.sent] == ["bridge", "bridge"]
    assert sum(int(s[1]["value"]) for s in chain.sent) == released
    assert all(s[1]["to"] == "0x0729e2a4716d9f7dd17858d5d504426d228697f7" for s in chain.sent)
    bridged = [a for a in r["actions"] if a["step"] == "bridge"]
    assert all(a["state"] == "submitted" and a["tx_hash"] and a["relay_request"] for a in bridged)
    assert not chain.armed, "disarmed after the tick"


def test_in_flight_transfers_hold_everything_until_relay_settles_then_book_capital_once(tmp_path):
    p, chain, relay = make(tmp_path)
    p.tick()
    chain.v["claimable"] = 3 * WEI
    chain.e["balance"] = WEI
    r = p.tick()                                         # Relay still pending
    assert [a["state"] for a in r["actions"]] == ["waiting", "waiting"]
    assert [w[2] for w in chain.writes] == ["claim", "release"], "no new claim, release or burn while in flight"
    for row in p.ledger.inflight():
        relay.statuses[row["relay_request"]] = "success"
    r = p.tick()
    credits = [a for a in r["actions"] if a["step"] == "credit"]
    assert len(credits) == 2 and not p.ledger.inflight()
    events = read_events(p.journal)
    assert sorted(e["desk"] for e in events) == ["desk-hl", "desk-lighter"]
    assert all(e["id"].startswith("relay:") and e["kind"] == "deposit" for e in events)
    led = Ledger()
    led.ingest(events + events)                          # booked once, even if read twice
    assert led.capital_usd == pytest.approx(sum(e["usd"] for e in events))
    assert 250 < led.capital_usd < 320, "5 HYPE at $57"
    assert "burn" in [w[2] for w in chain.writes], "the engine's HYPE burned once nothing was in flight"


def test_no_lighter_address_sends_everything_to_hyperliquid(tmp_path):
    p, chain, _ = make(tmp_path, lighter=False)
    p.tick()
    assert len(chain.sent) == 1
    assert p.ledger.rows(5, "live")[0]["leg"] == "hyperliquid"


def test_daily_bridge_cap_and_minimum(tmp_path):
    p, chain, relay = make(tmp_path, max_bridge_wei_per_day=6 * WEI)
    p.tick()                                             # 5 HYPE out
    for row in p.ledger.inflight():
        relay.statuses[row["relay_request"]] = "success"
    chain.v["next_release"] = 0
    chain.v["claimable"] = 0
    p.tick()                                             # 1 HYPE left of the day: $57 > $25 minimum
    assert sum(int(s[1]["value"]) for s in chain.sent) == 6 * WEI
    for row in p.ledger.inflight():
        relay.statuses[row["relay_request"]] = "success"
    chain.v["next_release"] = 0
    p.tick()
    assert sum(int(s[1]["value"]) for s in chain.sent) == 6 * WEI, "nothing more today"
    p2, chain2, _ = make(tmp_path / "b", min_bridge_usd=1000)
    p2.tick()
    assert chain2.sent == [] and [w[2] for w in chain2.writes] == ["claim"], "below ELY_MIN_BRIDGE_USD: wait"


def test_a_failed_bridge_is_resent_from_the_bridge_wallet_without_a_new_release(tmp_path):
    p, chain, relay = make(tmp_path)
    p.tick()
    for row in p.ledger.inflight():
        relay.statuses[row["relay_request"]] = "refund"
    chain.balances[BRIDGE] += 5 * WEI                     # Relay refunded the HYPE
    chain.v["next_release"] = 0
    p.tick()
    assert [w[2] for w in chain.writes].count("release") == 1
    assert sum(int(s[1]["value"]) for s in chain.sent) == 10 * WEI, "the same 5 HYPE bridged again"
    assert read_events(p.journal) == [], "nothing booked for a refunded bridge"


def test_burn_uses_operator_min_out_and_respects_caps(tmp_path):
    p, chain, _ = make(tmp_path, burn_slippage_bps=200)
    chain.v["claimable"] = 0
    chain.e["balance"] = 3 * WEI
    p.tick()
    burn = [w for w in chain.writes if w[2] == "burn"][0]
    assert burn[3][0] == 3 * WEI * 1000 * 98 // 100
    row = [r for r in p.ledger.rows(10, "live") if r["step"] == "burn"][0]
    assert row["state"] == "confirmed" and row["detail"]["burned"] == str(3000 * WEI)
    p, chain, _ = make(tmp_path / "b", max_burn_wei_per_run=2 * WEI)
    chain.v["claimable"] = 0
    chain.e["balance"] = 3 * WEI
    r = p.tick()
    assert [a["state"] for a in r["actions"] if a["step"] == "burn"] == ["skipped"]
    assert not [w for w in chain.writes if w[2] == "burn"]


def test_unknown_outcome_blocks_money_movement_until_acknowledged(tmp_path):
    p, chain, _ = make(tmp_path)
    row = p.ledger.record(run="x", step="return", state="failed", mode="live", detail={"outcome": "unknown"})
    r = p.tick()
    assert r["actions"][0]["step"] == "hold" and chain.writes == []
    p.ledger.acknowledge(row["id"], "checked on Hyperliquid: never sent")
    p.tick()
    assert chain.writes


# ---------------------------------------------------------------------- 4. the 70% home

class Master:
    address = RECIP

    def sign_message(self, msg):
        class S:
            signature = bytes(65)
        return S()


def test_return_dry_run_without_the_main_key_and_caps(tmp_path):
    p, chain, relay = make(tmp_path)
    out = p.send_return(100.0, master=None)
    assert out["mode"] == "dry-run" and "HL_MASTER_KEY" in out["reason"]
    assert relay.posted == [] and read_events(p.journal) == []
    with pytest.raises(ValueError, match="per-run cap"):
        p.send_return(300.0)
    with pytest.raises(ValueError, match="aren't worth"):
        p.send_return(5.0)


def test_return_signs_books_the_distribution_and_burns_what_arrives(tmp_path):
    p, chain, relay = make(tmp_path)
    chain.v["claimable"] = 0
    sent = []
    out = p.send_return(100.0, master=Master(), exchange=lambda m, params: sent.append(params) or {"status": "ok"})
    assert out["state"] == "submitted" and relay.posted and sent[0]["amount"] == "100.000000"
    ev = read_events(p.journal)
    assert ev[0]["kind"] == "distribution" and ev[0]["burn_usd"] == 100.0 and ev[0]["burn_pct"] == 70.0
    led = Ledger()
    led.ingest([{"id": "i", "kind": "deposit", "usd": 1000}] + ev)
    assert (led.burned_usd, led.compounded_usd) == (100.0, pytest.approx(42.86, abs=0.01))
    with pytest.raises(RuntimeError, match="in flight"):
        p.send_return(50.0, master=Master(), exchange=lambda m, params: {"status": "ok"})
    # Relay fills: HYPE lands in the bridge wallet; the next tick funds the engine with exactly that and burns it
    rid = p.ledger.inflight()[0]["relay_request"]
    relay.statuses[rid] = "success"
    arrived = 100 * 10**18 // 57
    chain.balances[BRIDGE] += arrived
    p.tick()
    fund = [w for w in chain.writes if w[2] == "fund"][0]
    assert fund[0] == "bridge" and fund[4] == arrived
    assert [w[2] for w in chain.writes][-1] == "burn"


def test_return_refused_by_hyperliquid_is_failed_and_unknown_is_held(tmp_path):
    p, chain, relay = make(tmp_path)
    out = p.send_return(100.0, master=Master(), exchange=lambda m, params: {"status": "err", "response": "insufficient"})
    assert out["state"] == "rejected" and not p.ledger.inflight() and read_events(p.journal) == []
    out = p.send_return(100.0, master=Master(), exchange=lambda m, params: {"status": "unknown"})
    assert out["state"] == "unknown" and p.ledger.needs_reconcile()


def test_return_master_must_be_the_desk_account(tmp_path):
    p, *_ = make(tmp_path)

    class Other(Master):
        address = LIGHTER
    with pytest.raises(RuntimeError, match="not the desk account"):
        p.send_return(100.0, master=Other(), exchange=lambda m, params: {"status": "ok"})


def test_refunded_return_books_the_usdc_back_as_capital(tmp_path):
    p, chain, relay = make(tmp_path)
    p.send_return(100.0, master=Master(), exchange=lambda m, params: {"status": "ok"})
    relay.statuses[p.ledger.inflight()[0]["relay_request"]] = "refund"
    p.tick()
    ev = read_events(p.journal)
    assert [e["kind"] for e in ev] == ["distribution", "deposit"] and ev[1]["id"].startswith("refund:")


# ---------------------------------------------------------------------- 5. config

def test_config_caps_and_addresses():
    ed = {"contracts": {"feeVault": "0x" + "aa" * 20, "burnEngine": "0x" + "bb" * 20},
          "routes": [{"desk": "desk-hl", "leg": "hyperliquid", "share": 60}, {"desk": "desk-lighter", "leg": "arbitrum", "share": 40}]}
    c = ElyConfig.from_env({}, ed)
    assert not c.live and c.vault == "0x" + "aa" * 20 and c.shares == {"hyperliquid": 60, "arbitrum": 40}
    assert c.max_release_wei_per_run == 5 * WEI and c.max_bridge_wei_per_day == 20 * WEI
    assert ElyConfig.from_env({"LIVE": "true"}, ed).live and not ElyConfig.from_env({"LIVE": "1"}, ed).live
    with pytest.raises(ValueError, match="disagrees"):
        ElyConfig.from_env({"ELY_VAULT_ADDRESS": "0x" + "cc" * 20}, ed)
    with pytest.raises(ValueError, match="cannot exceed"):
        ElyConfig.from_env({"ELY_MAX_RELEASE_HYPE_PER_RUN": "30"}, ed)
    with pytest.raises(ValueError, match="add up to 100"):
        ElyConfig.from_env({}, {**ed, "routes": [{"desk": "a", "leg": "hyperliquid", "share": 70}]})
    with pytest.raises(ValueError, match="EVM address"):
        ElyConfig.from_env({"HL_ACCOUNT_ADDRESS": "nope"}, ed)


def test_repo_config_is_the_elysium_edition_with_no_keys():
    ed = json.loads((Path(__file__).parents[2] / "config" / "elysium.json").read_text())
    assert ed["chain"]["id"] == 99901 and ed["montra"]["factory"] == "0x38d3ef3a06d18fa3286fb5deafe611be725fcd15"
    assert sum(r["share"] for r in ed["routes"]) == 100
    text = json.dumps(ed).lower()
    assert "key" not in text and "secret" not in text


# ---------------------------------------------------------------------- 6. inside the bot's loop

def test_loop_reports_the_pipeline_off_until_contracts_exist(tmp_path, monkeypatch):
    import equinox_bot.main as M
    from equinox_bot.feeds import FeedError
    monkeypatch.setenv("EQX_STATE_PATH", str(tmp_path / "state.json"))
    monkeypatch.setenv("EQX_STOP_PATH", str(tmp_path / "STOP"))
    monkeypatch.setenv("EQX_ELYSIUM_CONFIG", str(tmp_path / "none.json"))
    monkeypatch.delenv("ELY_VAULT_ADDRESS", raising=False)

    class F:
        def opportunities(self):
            raise FeedError("down")
    monkeypatch.setattr(M, "Feed", F)
    M.run("once", [])
    st = json.loads((tmp_path / "status.json").read_text())
    assert st["elysium"]["enabled"] is False and "ELY_VAULT_ADDRESS" in st["elysium"]["reason"]


def test_distribution_message_names_the_elysium_return():
    import equinox_bot.main as M
    msg = M.distribution_steps(70.0, None, "elysium")
    assert "elysium return 70.00" in msg and "HL_MASTER_KEY" in msg
    assert "Solana" in M.distribution_steps(70.0, None, "solana")
