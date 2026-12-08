"""Relay (api.relay.link) for Equinox's three cross-chain legs, with strict quote checks.

    out (Desk A):  Elysium native HYPE (99901)  -> Hyperliquid perps USDC (1337), to the Hyperliquid desk account
    out (Desk B):  Elysium native HYPE (99901)  -> Arbitrum USDC (42161), to Lighter's Arbitrum deposit address
    back (burn):   Hyperliquid perps USDC (1337) -> Elysium native HYPE (99901), to the Elysium bridge wallet

A Python port of Satburn's lib/elysium/relay.mjs (branch `elysium`): the same request shapes, the same checks,
extended with the Arbitrum leg. Every quote is re-checked before anything is signed: currencies, chains, amount,
sender, recipient, price impact, the exact steps, the deposit contract and the value. Both "out" routes are one
deposit transaction on Elysium; "back" is an EIP-712 nonce mapping plus a HyperCore sendAsset with the same nonce.
Keyless POST /quote is deprecated; live execution requires RELAY_API_KEY (POST /quote/v3).
"""
from __future__ import annotations

import json
import re

import requests

from .constants import (ARBITRUM_CHAIN_ID, ARBITRUM_USDC, ELYSIUM_CHAIN_ID, ELYSIUM_DEPOSIT_TARGETS, HL_PERPS_USDC,
                        HL_SPOT_USDC_TOKEN, HYPERLIQUID_CHAIN_ID, HYPERLIQUID_DEPOSITORY, NATIVE, RELAY_API, is_address,
                        same)

HASH = re.compile(r"^0x[0-9a-fA-F]{64}$")
HEX = re.compile(r"^0x[0-9a-fA-F]*$")

# destination legs out of Elysium: Relay chain id, currency, decimals of that currency
LEGS = {
    "hyperliquid": (HYPERLIQUID_CHAIN_ID, HL_PERPS_USDC, 8),
    "arbitrum": (ARBITRUM_CHAIN_ID, ARBITRUM_USDC, 6),
}


class RelayError(ValueError):
    pass


class RelayClient:
    def __init__(self, api_key: str | None = None, api: str = RELAY_API, session=None, timeout: float = 30.0):
        self.api_key = api_key or None
        self.api = api
        self.http = session or requests.Session()
        self.timeout = timeout

    @property
    def version(self) -> str:
        return "v3" if self.api_key else "legacy"

    def request(self, path: str, method: str = "GET", body: dict | None = None) -> dict:
        headers = {"content-type": "application/json"}
        if self.api_key:
            headers["x-api-key"] = self.api_key
        r = self.http.request(method, self.api + path, headers=headers, data=json.dumps(body) if body else None,
                              timeout=self.timeout, allow_redirects=False)
        try:
            data = r.json()
        except ValueError:
            data = {"message": r.text[:200]}
        if not r.ok:
            raise RelayError(f"Relay {path.split('?')[0]} failed: {data.get('errorCode') or r.status_code} "
                             f"{str(data.get('message') or '')[:160]}")
        return data

    def quote(self, body: dict) -> dict:
        return normalize_quote(self.request("/quote/v3" if self.api_key else "/quote", "POST", body))

    def status(self, request_id: str) -> dict:
        if not HASH.match(request_id or ""):
            raise RelayError("Relay request id required")
        return normalize_status(self.request(f"/intents/status/v3?requestId={request_id}"))

    def post_signature(self, post: dict, signature: str) -> dict:
        if not post or post.get("method") != "POST" or not re.match(r"^/[a-z0-9/_-]+$", post.get("endpoint") or "", re.I):
            raise RelayError("unexpected Relay signature endpoint")
        if not re.match(r"^0x[0-9a-fA-F]{130}$", signature or ""):
            raise RelayError("a 65-byte signature is required")
        return self.request(f"{post['endpoint']}?signature={signature}", "POST", post.get("body"))


def normalize_quote(raw: dict) -> dict:
    """Legacy quotes nest each action under steps[].items[]; v3 is flat."""
    if not isinstance(raw, dict) or not isinstance(raw.get("steps"), list):
        raise RelayError("Relay returned no executable steps")
    steps = []
    for s in raw["steps"]:
        if isinstance(s.get("items"), list):
            steps += [{"id": s.get("id"), "kind": s.get("kind"), "status": i.get("status"), "data": i.get("data"),
                       "check": i.get("check")} for i in s["items"]]
        else:
            steps.append({"id": s.get("id"), "kind": s.get("kind"), "status": s.get("status"), "data": s.get("data"),
                          "check": s.get("check")})
    rid = raw.get("requestId") or next((s.get("requestId") for s in raw["steps"] if s.get("requestId")), None)
    if not HASH.match(rid or ""):
        raise RelayError("Relay quote has no request id")
    return {"request_id": rid, "steps": steps, "details": raw.get("details") or {}}


def normalize_status(raw: dict) -> dict:
    status = str((raw or {}).get("status") or "unknown")
    state = "success" if status == "success" else "failed" if status in ("failure", "refund", "refunded") else "pending"
    hashes = lambda v: [h for h in (v or []) if isinstance(h, str)]  # noqa: E731
    return {"state": state, "status": status, "in_tx_hashes": hashes(raw.get("inTxHashes")),
            "tx_hashes": hashes(raw.get("txHashes") or raw.get("outTxHashes"))}


# ---------------------------------------------------------------------- requests

def out_request(leg: str, user: str, recipient: str, amount_wei: int) -> dict:
    chain, currency, _ = LEGS[leg]
    return {"user": user.lower(), "recipient": recipient.lower(), "originChainId": ELYSIUM_CHAIN_ID,
            "destinationChainId": chain, "originCurrency": NATIVE, "destinationCurrency": currency,
            "amount": str(int(amount_wei)), "tradeType": "EXACT_INPUT", "refundTo": user.lower()}


def back_request(user: str, recipient: str, amount_usdc8: int) -> dict:
    return {"user": user.lower(), "recipient": recipient.lower(), "originChainId": HYPERLIQUID_CHAIN_ID,
            "destinationChainId": ELYSIUM_CHAIN_ID, "originCurrency": HL_PERPS_USDC, "destinationCurrency": NATIVE,
            "amount": str(int(amount_usdc8)), "tradeType": "EXACT_INPUT", "refundTo": user.lower()}


# ---------------------------------------------------------------------- checks

def _int(v) -> int:
    return int(v) if isinstance(v, (int, str)) and re.match(r"^\d+$", str(v)) else 0


def _details(q: dict, *, origin_chain, origin_currency, dest_chain, dest_currency, amount, user, recipient, max_impact_bps):
    d = q["details"]
    cin, cout = d.get("currencyIn") or {}, d.get("currencyOut") or {}
    if (cin.get("currency") or {}).get("chainId") != origin_chain or str((cin.get("currency") or {}).get("address")).lower() != origin_currency:
        raise RelayError("Relay quote input currency changed")
    if (cout.get("currency") or {}).get("chainId") != dest_chain or str((cout.get("currency") or {}).get("address")).lower() != dest_currency:
        raise RelayError("Relay quote output currency changed")
    if str(cin.get("amount")) != str(amount):
        raise RelayError("Relay quote input amount changed")
    if d.get("sender") and not same(d.get("sender"), user):
        raise RelayError("Relay quote sender changed")
    if not same(d.get("recipient"), recipient):
        raise RelayError("Relay quote recipient changed")
    out, mn = _int(cout.get("amount")), _int(cout.get("minimumAmount"))
    if out <= 0 or mn <= 0 or mn > out:
        raise RelayError("Relay quote has no usable output")
    try:
        impact = float((d.get("totalImpact") or {}).get("percent"))
    except (TypeError, ValueError):
        raise RelayError("Relay quote has no price impact") from None
    if impact * 100 < -max_impact_bps:
        raise RelayError(f"Relay quote impact {impact}% exceeds the {max_impact_bps / 100}% limit")
    usd = lambda v: float(v) if v not in (None, "") else None  # noqa: E731
    return {"out_raw": out, "min_out_raw": mn, "impact_pct": impact, "out_usd": usd(cout.get("amountUsd")),
            "in_usd": usd(cin.get("amountUsd"))}


def check_out_quote(q: dict, *, leg: str, user: str, recipient: str, amount_wei: int, max_impact_bps: int = 300) -> dict:
    """Elysium HYPE -> USDC on `leg`: exactly one deposit transaction, from the bridge wallet, to a pinned Relay
    contract, for exactly `amount_wei`."""
    if leg not in LEGS:
        raise RelayError(f"unknown leg {leg!r}")
    if not is_address(user) or not is_address(recipient):
        raise RelayError("bridge wallet and destination are required")
    chain, currency, decimals = LEGS[leg]
    out = _details(q, origin_chain=ELYSIUM_CHAIN_ID, origin_currency=NATIVE, dest_chain=chain, dest_currency=currency,
                   amount=str(amount_wei), user=user, recipient=recipient, max_impact_bps=max_impact_bps)
    pending = [s for s in q["steps"] if s.get("status") != "complete"]
    if len(pending) != 1 or pending[0].get("kind") != "transaction" or pending[0].get("id") != "deposit":
        raise RelayError("Relay deposit must be a single transaction step")
    tx = pending[0].get("data") or {}
    if tx.get("chainId") != ELYSIUM_CHAIN_ID or not same(tx.get("from"), user):
        raise RelayError("Relay deposit is not from the bridge wallet on Elysium")
    if str(tx.get("to")).lower() not in ELYSIUM_DEPOSIT_TARGETS:
        raise RelayError("Relay deposit targets an unknown contract")
    if str(tx.get("value")) != str(amount_wei) or not HEX.match(tx.get("data") or ""):
        raise RelayError("Relay deposit value changed")
    return {"request_id": q["request_id"], "leg": leg, "decimals": decimals,
            "tx": {"to": tx["to"].lower(), "data": tx["data"], "value": int(tx["value"]),
                   "gas": int(tx["gas"]) if str(tx.get("gas") or "").isdigit() else None}, **out}


def usdc8(amount: str) -> int:
    """A HyperCore decimal amount ("50.000000") in 8-decimal perps-USDC units."""
    if not isinstance(amount, str) or not re.match(r"^\d+(\.\d{1,8})?$", amount):
        raise RelayError("invalid HyperCore amount")
    i, _, f = amount.partition(".")
    return int(i) * 100_000_000 + int((f + "00000000")[:8])


def check_back_quote(q: dict, *, user: str, recipient: str, amount_usdc8: int, max_impact_bps: int = 300) -> dict:
    """Hyperliquid perps USDC -> Elysium HYPE: authorize (nonce mapping) then a sendAsset of exactly `amount_usdc8`
    to Relay's depository, from the desk's own account and nothing else."""
    if not is_address(user) or not is_address(recipient):
        raise RelayError("Hyperliquid account and Elysium recipient are required")
    out = _details(q, origin_chain=HYPERLIQUID_CHAIN_ID, origin_currency=HL_PERPS_USDC, dest_chain=ELYSIUM_CHAIN_ID,
                   dest_currency=NATIVE, amount=str(amount_usdc8), user=user, recipient=recipient,
                   max_impact_bps=max_impact_bps)
    pending = [s for s in q["steps"] if s.get("status") != "complete"]
    if len(pending) != 2 or pending[0].get("kind") != "signature" or pending[1].get("kind") != "transaction":
        raise RelayError("Relay withdrawal must be one authorization and one deposit")
    data = pending[0].get("data") or {}
    sign, post = data.get("sign") or {}, data.get("post") or {}
    dep = pending[1].get("data") or {}
    action = dep.get("action") or {}
    p = action.get("parameters") or {}
    v = sign.get("value") or {}
    if sign.get("signatureKind") != "eip712" or sign.get("primaryType") != "NonceMapping" or (sign.get("domain") or {}).get("name") != "RelayNonceMapping":
        raise RelayError("unexpected Relay authorization message")
    if not same(v.get("wallet"), user) or not same(v.get("depositor"), user) or v.get("chainId") != "hyperliquid":
        raise RelayError("Relay authorization names another wallet")
    body = post.get("body") or {}
    if post.get("endpoint") != "/authorize" or post.get("method") != "POST" or body.get("type") != "nonce-mapping" or not same(body.get("wallet"), user):
        raise RelayError("unexpected Relay authorization endpoint")
    nonce = dep.get("nonce")
    if not isinstance(nonce, int) or isinstance(nonce, bool) or v.get("nonce") != nonce or body.get("nonce") != nonce or p.get("nonce") != nonce:
        raise RelayError("Relay authorization and deposit nonces differ")
    if action.get("type") != "sendAsset" or p.get("hyperliquidChain") != "Mainnet" or not same(p.get("destination"), HYPERLIQUID_DEPOSITORY):
        raise RelayError("Relay deposit is not a sendAsset to its Hyperliquid depository")
    if p.get("token") != HL_SPOT_USDC_TOKEN or p.get("sourceDex") != "" or p.get("destinationDex") != "" or p.get("fromSubAccount") != "":
        raise RelayError("Relay deposit moves an unexpected asset or account")
    if usdc8(p.get("amount")) != int(amount_usdc8):
        raise RelayError("Relay deposit amount changed")
    return {"request_id": q["request_id"], "nonce": nonce, "authorize": {"sign": sign, "post": post},
            "send_asset": dict(p), **out}
