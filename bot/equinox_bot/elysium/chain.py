"""Elysium access for the pipeline: reads, eth_call simulations and (live only) signed transactions from two roles,
the vault/engine operator and the bridge wallet. Keys come from the environment only, never from the repo.

Plain JSON-RPC over HTTPS with eth_abi for encoding and eth_account for signing, so the bot needs no web3 stack.
Signing refuses unless the pipeline armed this client for the current tick (LIVE=true and the live check passed).
"""
from __future__ import annotations

import itertools
import re
import time

import requests
from eth_abi import decode, encode
from eth_account import Account
from eth_utils import keccak, to_checksum_address

from .constants import ELYSIUM_CHAIN_ID, ELYSIUM_RPC, is_address

# name -> (input types, output types). Only what the pipeline and the site read or call.
VAULT = {
    "token": ([], ["address"]), "poolId": ([], ["bytes32"]), "owner": ([], ["address"]), "operator": ([], ["address"]),
    "bridge": ([], ["address"]), "claimed": ([], ["uint256"]), "deskBalance": ([], ["uint256"]),
    "released": ([], ["uint256"]), "toBurn": ([], ["uint256"]), "releases": ([], ["uint64"]),
    "lastRelease": ([], ["uint64"]), "maxReleasePerRun": ([], ["uint256"]), "releaseCooldown": ([], ["uint256"]),
    "staleAfter": ([], ["uint256"]), "claimable": ([], ["uint256"]), "schedule": ([], ["uint256", "uint256"]),
    "claim": ([], ["uint256"]), "release": (["uint256"], []), "fallbackBurn": ([], ["uint256"]),
}
ENGINE = {
    "token": ([], ["address"]), "operator": ([], ["address"]), "vault": ([], ["address"]), "funded": ([], ["uint256"]),
    "spent": ([], ["uint256"]), "burned": ([], ["uint256"]), "runs": ([], ["uint64"]), "lastRun": ([], ["uint64"]),
    "maxPerRun": ([], ["uint256"]), "cooldown": ([], ["uint256"]), "staleAfter": ([], ["uint256"]),
    "nextRun": (["address"], ["uint256", "bool"]), "burn": (["uint256"], ["uint256"]), "fund": ([], []),
}
EVENTS = {
    "Claimed": "Claimed(address,uint256)", "Released": "Released(address,uint256)",
    "Burned": "Burned(address,uint256,uint256)", "Funded": "Funded(address,uint256)",
}
TOPIC = {k: "0x" + keccak(text=v).hex() for k, v in EVENTS.items()}
KEY = re.compile(r"^(0x)?[0-9a-fA-F]{64}$")


class ChainError(RuntimeError):
    pass


def selector(name: str, inputs: list[str]) -> bytes:
    return keccak(text=f"{name}({','.join(inputs)})")[:4]


def calldata(abi: dict, name: str, args: list | tuple = ()) -> str:
    ins, _ = abi[name]
    return "0x" + (selector(name, ins) + encode(ins, list(args))).hex()


def account(value: str | None, label: str):
    if not value:
        return None
    if not KEY.match(value.strip()):
        raise ChainError(f"{label} must be a 32-byte hex private key")
    return Account.from_key("0x" + value.strip().removeprefix("0x"))


class ElysiumChain:
    def __init__(self, vault: str, engine: str, rpc_url: str = ELYSIUM_RPC, operator_key: str | None = None,
                 bridge_key: str | None = None, session=None, timeout: float = 20.0):
        if not is_address(vault) or not is_address(engine):
            raise ChainError("set ELY_VAULT_ADDRESS and ELY_BURN_ENGINE_ADDRESS (or contracts in config/elysium.json)")
        self.addresses = {"vault": vault.lower(), "engine": engine.lower()}
        self.abis = {"vault": VAULT, "engine": ENGINE}
        self.rpc_url = rpc_url
        self.http = session or requests.Session()
        self.timeout = timeout
        self.ids = itertools.count(1)
        self.armed = False
        self.accounts = {"operator": account(operator_key, "ELY_OPERATOR_KEY"), "bridge": account(bridge_key, "ELY_BRIDGE_KEY")}

    # ------------------------------------------------------------------ rpc
    def rpc(self, method: str, params: list):
        r = self.http.post(self.rpc_url, json={"jsonrpc": "2.0", "id": next(self.ids), "method": method, "params": params},
                           timeout=self.timeout)
        r.raise_for_status()
        body = r.json()
        if body.get("error"):
            err = body["error"]
            raise ChainError(f"{method}: {err.get('message', err)}" + (f" ({err['data']})" if err.get("data") else ""))
        return body.get("result")

    def address(self, role: str) -> str | None:
        a = self.accounts.get(role)
        return a.address.lower() if a else None

    def can_sign(self) -> bool:
        return bool(self.accounts["operator"] and self.accounts["bridge"])

    def chain_id(self) -> int:
        return int(self.rpc("eth_chainId", []), 16)

    def balance(self, address: str) -> int:
        return int(self.rpc("eth_getBalance", [address, "latest"]), 16)

    def read(self, contract: str, name: str, args: list | tuple = ()):
        return self.simulate(None, contract, name, args)

    def simulate(self, sender: str | None, contract: str, name: str, args: list | tuple = (), value: int = 0):
        """eth_call as `sender`: what the call would return, without sending anything. Reverts raise."""
        abi = self.abis[contract]
        call = {"to": self.addresses[contract], "data": calldata(abi, name, args)}
        if sender:
            call["from"] = sender
        if value:
            call["value"] = hex(value)
        out = self.rpc("eth_call", [call, "latest"])
        outs = abi[name][1]
        if not outs:
            return None
        vals = decode(outs, bytes.fromhex(out[2:]))
        vals = tuple(v.lower() if isinstance(v, str) else v for v in vals)
        return vals[0] if len(vals) == 1 else vals

    # ------------------------------------------------------------------ writes (live only)
    def write(self, role: str, contract: str, name: str, args: list | tuple = (), value: int = 0) -> str:
        """Simulate as `role`, then sign and send. Returns the hash as soon as the node accepts it."""
        acct = self._signer(role)
        self.simulate(acct.address, contract, name, args, value)
        return self.send(role, {"to": self.addresses[contract], "data": calldata(self.abis[contract], name, args), "value": value})

    def send(self, role: str, tx: dict) -> str:
        acct = self._signer(role)
        latest = self.rpc("eth_getBlockByNumber", ["latest", False])
        base = int(latest.get("baseFeePerGas") or "0x0", 16)
        try:
            tip = int(self.rpc("eth_maxPriorityFeePerGas", []), 16)
        except ChainError:
            tip = 0
        call = {"from": acct.address, "to": tx["to"], "data": tx.get("data") or "0x", "value": hex(int(tx.get("value") or 0))}
        gas = int(self.rpc("eth_estimateGas", [call, "latest"]), 16)
        if tx.get("gas"):
            gas = max(gas, int(tx["gas"]))
        signed = acct.sign_transaction({
            "chainId": ELYSIUM_CHAIN_ID, "type": 2, "to": to_checksum_address(tx["to"]), "data": tx.get("data") or "0x",
            "value": int(tx.get("value") or 0), "gas": gas * 12 // 10,
            "nonce": int(self.rpc("eth_getTransactionCount", [acct.address, "pending"]), 16),
            "maxPriorityFeePerGas": tip, "maxFeePerGas": base * 2 + tip,
        })
        raw = getattr(signed, "raw_transaction", None) or signed.rawTransaction
        return self.rpc("eth_sendRawTransaction", ["0x" + bytes(raw).hex().removeprefix("0x")])

    def _signer(self, role: str):
        if not self.armed:
            raise ChainError("live execution is not armed (LIVE=true and the live check must pass)")
        acct = self.accounts.get(role)
        if not acct:
            raise ChainError(f"no {role} key is configured")
        return acct

    def receipt(self, tx_hash: str, timeout: float = 90.0, poll: float = 1.0) -> dict:
        end = time.time() + timeout
        while time.time() < end:
            r = self.rpc("eth_getTransactionReceipt", [tx_hash])
            if r:
                if int(r.get("status", "0x0"), 16) != 1:
                    raise ChainError(f"transaction {tx_hash} reverted")
                return r
            time.sleep(poll)
        raise ChainError(f"no receipt for {tx_hash} after {timeout:.0f}s")

    def events(self, receipt: dict, contract: str, name: str) -> list[list[int]]:
        """The data words of every `name` event `contract` emitted in this receipt."""
        out = []
        for log in receipt.get("logs", []):
            if str(log.get("address")).lower() != self.addresses[contract] or not log.get("topics") or log["topics"][0] != TOPIC[name]:
                continue
            data = bytes.fromhex(log["data"][2:])
            out.append([int.from_bytes(data[i:i + 32], "big") for i in range(0, len(data), 32)])
        return out
