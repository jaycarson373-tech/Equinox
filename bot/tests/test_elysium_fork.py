"""The Elysium pipeline end to end against a fork of live Elysium: the real EquinoxFeeVault and BurnEngine (deployed
on the fork with contracts/script/Deploy.s.sol and Launch.s.sol), real Montra fees, real Relay quotes from
api.relay.link whose deposit transactions execute on the fork, and a real $EQX buy-and-burn in its Montra v4 pool.
Only Relay's fill reports and Hyperliquid's answer are stood in for, since a fork can't be filled.

Skipped unless ELY_FORK_RPC (an anvil fork of Elysium) and the fork's ELY_VAULT_ADDRESS, ELY_BURN_ENGINE_ADDRESS,
ELY_OPERATOR_KEY and ELY_BRIDGE_KEY are set (throwaway keys on the fork; see the README's "Fork rehearsal").
"""
from __future__ import annotations

import os

import pytest
import requests

from equinox_bot.elysium.chain import ElysiumChain
from equinox_bot.elysium.ledger import ElysiumLedger
from equinox_bot.elysium.pipeline import ElyConfig, Pipeline, hype_usd_from_hyperliquid
from equinox_bot.elysium.relay import RelayClient, normalize_status
from equinox_bot.profit import read_events

RPC = os.environ.get("ELY_FORK_RPC")
pytestmark = pytest.mark.skipif(not RPC, reason="needs ELY_FORK_RPC: an anvil fork of Elysium with the contracts deployed")
HL_ACCOUNT = "0x5e1f0000000000000000000000000000000e0b02"     # neutral addresses: Relay only quotes to them
LIGHTER = "0x5e1f0000000000000000000000000000000e0b03"
DEAD = "0x000000000000000000000000000000000000dead"


def rpc(method, params):
    r = requests.post(RPC, json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params}, timeout=30).json()
    assert "error" not in r, r
    return r["result"]


class ForkRelay(RelayClient):
    """Real quotes from Relay's live API; fills reported by the test (a fork is never filled)."""
    version = "v3"

    def __init__(self):
        super().__init__(None)
        self.fills: dict[str, str] = {}
        self.posted = []

    def status(self, rid):
        return normalize_status({"status": self.fills.get(rid, "pending"), "txHashes": []})

    def post_signature(self, post, signature):
        self.posted.append(signature)
        return {}


class Master:
    address = HL_ACCOUNT

    def sign_message(self, msg):
        class S:
            signature = bytes(65)
        return S()


@pytest.fixture
def fork():
    snap = rpc("evm_snapshot", [])
    yield
    if not os.environ.get("ELY_FORK_KEEP"):     # KEEP=1 contracts/rehearse.sh keeps the result for the site
        rpc("evm_revert", [snap])


def test_the_whole_loop_on_a_fork_of_elysium(fork, tmp_path):
    env = os.environ
    chain = ElysiumChain(env["ELY_VAULT_ADDRESS"], env["ELY_BURN_ENGINE_ADDRESS"], RPC, env["ELY_OPERATOR_KEY"], env["ELY_BRIDGE_KEY"])
    cfg = ElyConfig(live=True, rpc_url=RPC, vault=chain.addresses["vault"], engine=chain.addresses["engine"],
                    hl_account=HL_ACCOUNT, lighter_deposit=LIGHTER)
    relay = ForkRelay()
    price = hype_usd_from_hyperliquid()
    p = Pipeline(cfg, chain, relay, ElysiumLedger(str(tmp_path / "ely.sqlite")), str(tmp_path / "journal.jsonl"), 70.0, True,
                 hype_usd=lambda: price)
    token = chain.read("vault", "token")
    assert chain.read("vault", "claimable") >= cfg.min_claim_wei, "generate Montra fees on the fork first"

    # 1. claim + release (capped) + two Relay deposits, all real transactions on the fork
    r = p.tick()
    assert r["mode"] == "live", r
    rows = {a["step"]: a for a in r["actions"]}
    assert not [a for a in r["actions"] if a.get("error")], r["actions"]
    assert rows["claim"]["state"] == "confirmed" and rows["release"]["state"] == "confirmed"
    assert int(rows["release"]["amount"]) <= cfg.max_release_wei_per_run
    bridges = [a for a in r["actions"] if a["step"] == "bridge"]
    assert {b["leg"] for b in bridges} == {"hyperliquid", "arbitrum"}
    for b in bridges:
        rc = rpc("eth_getTransactionReceipt", [b["tx_hash"]])
        assert int(rc["status"], 16) == 1 and rc["to"] in ("0x0729e2a4716d9f7dd17858d5d504426d228697f7", "0xb92fe925dc43a0ecde6c8b1a2709c170ec4fff4f")
    assert chain.read("vault", "released") == int(rows["release"]["amount"])

    # 2. nothing moves while in flight; Relay fills; the USD is booked as desk capital once
    assert [a["state"] for a in p.tick()["actions"]] == ["waiting", "waiting"]
    for row in p.ledger.inflight():
        relay.fills[row["relay_request"]] = "success"
    p.tick()
    deposits = read_events(p.journal)
    assert sorted(e["desk"] for e in deposits) == ["desk-hl", "desk-lighter"]
    usd = sum(e["usd"] for e in deposits)
    assert usd == pytest.approx(int(rows["release"]["amount"]) / 1e18 * price, rel=0.05)

    # 3. the 70% comes home: a real Relay quote, signed (stand-in key) and booked; Relay delivers HYPE to the bridge
    out = p.send_return(25.0, master=Master(), exchange=lambda m, params: {"status": "ok"})
    assert out["state"] == "submitted" and relay.posted
    ret = p.ledger.inflight()[0]
    bridge = chain.address("bridge")
    arrived = int(ret["detail"]["out_raw"])
    rpc("anvil_setBalance", [bridge, hex(chain.balance(bridge) + arrived)])
    relay.fills[ret["relay_request"]] = "success"
    dead_before = int(rpc("eth_call", [{"to": token, "data": "0x70a08231" + DEAD[2:].rjust(64, "0")}, "latest"]), 16)

    # 4. the next tick funds the engine with exactly what arrived and buys and burns $EQX on Montra
    r = p.tick()
    steps = [(a["step"], a["state"]) for a in r["actions"]]
    assert ("burn-fund", "confirmed") in steps and ("burn", "confirmed") in steps, steps
    burn = [x for x in p.ledger.rows(20, "live") if x["step"] == "burn"][0]
    dead_after = int(rpc("eth_call", [{"to": token, "data": "0x70a08231" + DEAD[2:].rjust(64, "0")}, "latest"]), 16)
    assert dead_after - dead_before == int(burn["detail"]["burned"]) > 0
    assert int(burn["detail"]["burned"]) >= int(burn["detail"]["min_out"])
    assert chain.read("engine", "spent") == int(burn["amount"]) == min(arrived, chain.read("engine", "maxPerRun"))
    assert [e["kind"] for e in read_events(p.journal)][-1] == "distribution"
