"""The Elysium money loop for $EQX, one durable step at a time.

  claim     Montra creator fees -> EquinoxFeeVault (anyone may call; the bot does it hourly)
  release   vault -> bridge wallet, operator only, capped per run and cooled down on chain and here
  bridge    Relay: HYPE on Elysium -> USDC on Hyperliquid (Desk A) and on Arbitrum to Lighter's deposit (Desk B)
  credit    Relay reports the fill: the USD is booked as desk capital in the profit journal (once, by request id)
  return    `elysium return <usd>`: the 70% burn share, Hyperliquid USDC -> HYPE on Elysium (needs the desk's main
            key in that one shell; it never lives on the server)
  burn-fund HYPE that came back -> BurnEngine
  burn      the engine buys $EQX in its Montra v4 pool and sends it to the dead address (operator min-out)

Dry run unless LIVE=true *and* the live check passes (keys present and matching the on-chain roles, Relay API key,
chain id 99901, $EQX bound, the desk bot in live mode). In a dry run every step is still planned, quoted against
Relay's live API and eth_call-simulated against Elysium, and written to the ledger as a dry-run row. Strict per-run
and per-day caps apply in both modes. While any cross-chain transfer is in flight, nothing else moves.
"""
from __future__ import annotations

import math
import os
import time
import uuid
from dataclasses import dataclass, field

import requests

from ..config import load_treasury
from ..profit import append_event, read_events
from .chain import ChainError, ElysiumChain
from .constants import ELYSIUM_CHAIN_ID, ELYSIUM_RPC, is_address, same
from .ledger import ElysiumLedger
from .relay import RelayClient, back_request, check_back_quote, check_out_quote, out_request

WEI = 10**18
HL_INFO = "https://api.hyperliquid.xyz/info"
HL_EXCHANGE = "https://api.hyperliquid.xyz/exchange"


def load_edition(path: str | None = None) -> dict:
    """config/elysium.json (public addresses, route shares)."""
    import json
    from pathlib import Path
    p = Path(path or os.environ.get("EQX_ELYSIUM_CONFIG") or Path(__file__).resolve().parents[3] / "config" / "elysium.json")
    try:
        return json.loads(p.read_text())
    except (OSError, ValueError):
        return {}


def _hype(env: dict, name: str, default: str) -> int:
    v = (env.get(name) or default).strip()
    try:
        x = float(v)
    except ValueError:
        raise ValueError(f"{name} must be a HYPE amount") from None
    if not math.isfinite(x) or x < 0:
        raise ValueError(f"{name} must be a HYPE amount")
    return int(round(x * 1e6)) * 10**12


def _num(env: dict, name: str, default: float, lo: float = 0, hi: float = 1e12) -> float:
    v = float(env.get(name) or default)
    if not math.isfinite(v) or not lo <= v <= hi:
        raise ValueError(f"{name} must be between {lo:g} and {hi:g}")
    return v


@dataclass
class ElyConfig:
    live: bool = False
    rpc_url: str = ELYSIUM_RPC
    vault: str = ""
    engine: str = ""
    hl_account: str = ""                  # Desk A: Relay's USDC lands here; profit returns leave from here
    lighter_deposit: str = ""             # Desk B: Lighter's Arbitrum USDC deposit address (copied from Lighter's app)
    shares: dict = field(default_factory=lambda: {"hyperliquid": 50.0, "arbitrum": 50.0})
    desks: dict = field(default_factory=lambda: {"hyperliquid": "desk-hl", "arbitrum": "desk-lighter"})
    min_claim_wei: int = 10**16
    max_release_wei_per_run: int = 5 * WEI
    max_bridge_wei_per_day: int = 20 * WEI
    min_bridge_usd: float = 25.0
    max_return_usd_per_run: float = 250.0
    max_return_usd_per_day: float = 1000.0
    min_return_usd: float = 20.0
    max_burn_wei_per_run: int = 25 * WEI
    max_burn_wei_per_day: int = 100 * WEI
    burn_slippage_bps: int = 300
    max_relay_impact_bps: int = 300
    gas_reserve_wei: int = 2 * 10**16
    every: int = 3600

    @classmethod
    def from_env(cls, env: dict | None = None, edition: dict | None = None) -> "ElyConfig":
        env = dict(os.environ if env is None else env)
        ed = load_edition() if edition is None else edition
        k = ed.get("contracts") or {}
        c = cls()
        c.live = (env.get("LIVE") or "").strip().lower() == "true"
        c.rpc_url = env.get("ELY_RPC_URL") or (ed.get("chain") or {}).get("rpc") or ELYSIUM_RPC
        c.vault = (env.get("ELY_VAULT_ADDRESS") or k.get("feeVault") or "").lower()
        c.engine = (env.get("ELY_BURN_ENGINE_ADDRESS") or k.get("burnEngine") or "").lower()
        for name, cfg_value in (("vault", k.get("feeVault")), ("engine", k.get("burnEngine"))):
            if cfg_value and getattr(c, name) and not same(cfg_value, getattr(c, name)):
                raise ValueError(f"the {name} address in the environment disagrees with config/elysium.json")
        c.hl_account = (env.get("HL_ACCOUNT_ADDRESS") or "").strip().lower()
        c.lighter_deposit = (env.get("LIGHTER_ARBITRUM_DEPOSIT") or "").strip().lower()
        for a, n in ((c.hl_account, "HL_ACCOUNT_ADDRESS"), (c.lighter_deposit, "LIGHTER_ARBITRUM_DEPOSIT")):
            if a and not is_address(a):
                raise ValueError(f"{n} must be an EVM address")
        routes = ed.get("routes") or []
        if routes:
            c.shares = {r["leg"]: float(r["share"]) for r in routes}
            c.desks = {r["leg"]: r["desk"] for r in routes}
            if abs(sum(c.shares.values()) - 100) > 1e-9 or set(c.shares) - {"hyperliquid", "arbitrum"}:
                raise ValueError("config/elysium.json routes must be hyperliquid/arbitrum legs whose shares add up to 100")
        c.min_claim_wei = _hype(env, "ELY_MIN_CLAIM_HYPE", "0.01")
        c.max_release_wei_per_run = _hype(env, "ELY_MAX_RELEASE_HYPE_PER_RUN", "5")
        c.max_bridge_wei_per_day = _hype(env, "ELY_MAX_BRIDGE_HYPE_PER_DAY", "20")
        c.min_bridge_usd = _num(env, "ELY_MIN_BRIDGE_USD", 25)
        c.max_return_usd_per_run = _num(env, "ELY_MAX_RETURN_USD_PER_RUN", 250)
        c.max_return_usd_per_day = _num(env, "ELY_MAX_RETURN_USD_PER_DAY", 1000)
        c.min_return_usd = _num(env, "ELY_MIN_RETURN_USD", 20)
        c.max_burn_wei_per_run = _hype(env, "ELY_MAX_BURN_HYPE_PER_RUN", "25")
        c.max_burn_wei_per_day = _hype(env, "ELY_MAX_BURN_HYPE_PER_DAY", "100")
        c.burn_slippage_bps = int(_num(env, "ELY_BURN_SLIPPAGE_BPS", 300, 0, 2000))
        c.max_relay_impact_bps = int(_num(env, "ELY_MAX_RELAY_IMPACT_BPS", 300, 0, 2000))
        c.every = int(_num(env, "ELY_EVERY_SECONDS", 3600, 60, 86400))
        if c.max_release_wei_per_run > c.max_bridge_wei_per_day:
            raise ValueError("ELY_MAX_RELEASE_HYPE_PER_RUN cannot exceed ELY_MAX_BRIDGE_HYPE_PER_DAY")
        if c.max_return_usd_per_run > c.max_return_usd_per_day:
            raise ValueError("ELY_MAX_RETURN_USD_PER_RUN cannot exceed ELY_MAX_RETURN_USD_PER_DAY")
        if c.max_burn_wei_per_run > c.max_burn_wei_per_day:
            raise ValueError("ELY_MAX_BURN_HYPE_PER_RUN cannot exceed ELY_MAX_BURN_HYPE_PER_DAY")
        return c


def hype_usd_from_hyperliquid(get=None, tries: int = 3) -> float:
    post = get or (lambda body: requests.post(HL_INFO, json=body, timeout=10).json())
    for i in range(tries):
        try:
            p = float((post({"type": "allMids"}) or {}).get("HYPE") or 0)
            if p > 0:
                return p
        except (requests.RequestException, ValueError, TypeError):
            pass
        time.sleep(1.5 * (i + 1) if get is None else 0)
    raise RuntimeError("HYPE price unavailable")


class Pipeline:
    def __init__(self, cfg: ElyConfig, chain: ElysiumChain, relay: RelayClient, ledger: ElysiumLedger, journal: str,
                 burn_pct: float, desk_live: bool, hype_usd=None, now=time.time, log=lambda *a, **k: None):
        self.cfg, self.chain, self.relay, self.ledger, self.journal = cfg, chain, relay, ledger, journal
        self.burn_pct, self.desk_live = burn_pct, desk_live
        self.hype_usd = hype_usd or hype_usd_from_hyperliquid
        self.now, self.log = now, log
        self.last: dict = {}

    # ------------------------------------------------------------------ gate
    def live_check(self) -> dict:
        if not self.cfg.live:
            return {"live": False, "reason": "LIVE is not true: dry run"}
        missing = []
        if not self.chain.can_sign():
            missing.append("ELY_OPERATOR_KEY/ELY_BRIDGE_KEY")
        if self.relay.version != "v3":
            missing.append("RELAY_API_KEY (Relay /quote/v3)")
        if not is_address(self.cfg.hl_account):
            missing.append("HL_ACCOUNT_ADDRESS")
        if missing:
            return {"live": False, "blocked": True, "reason": "LIVE=true but missing " + ", ".join(missing)}
        if not self.desk_live:
            return {"live": False, "blocked": True, "reason": "LIVE=true but the desk bot is in paper mode (EQX_MODE=live books deposits in the live ledger)"}
        if self.chain.chain_id() != ELYSIUM_CHAIN_ID:
            return {"live": False, "blocked": True, "reason": "ELY_RPC_URL is not Elysium (99901)"}
        op = self.chain.address("operator")
        if not same(self.chain.read("vault", "operator"), op) or not same(self.chain.read("engine", "operator"), op):
            return {"live": False, "blocked": True, "reason": "the operator key is not the vault's and the engine's operator"}
        if not same(self.chain.read("vault", "bridge"), self.chain.address("bridge")):
            return {"live": False, "blocked": True, "reason": "the bridge key is not the vault's bridge wallet"}
        token = self.chain.read("vault", "token")
        if int(token, 16) == 0 or not same(self.chain.read("engine", "token"), token):
            return {"live": False, "blocked": True, "reason": "$EQX is not launched through the vault yet"}
        return {"live": True}

    # ------------------------------------------------------------------ tick
    def tick(self) -> dict:
        run = uuid.uuid4().hex[:12]
        gate = self.live_check()
        mode = "live" if gate["live"] else "dry-run"
        self.chain.armed = gate["live"] is True   # hard interlock: signing refuses unless this tick passed the check
        res = {"run": run, "mode": "blocked" if gate.get("blocked") else mode, "reason": gate.get("reason"),
               "at": int(self.now() * 1000), "actions": []}
        if gate.get("blocked"):
            self.last = res
            return res
        ctx = {"run": run, "mode": mode, "res": res, "burned_wei": 0}
        try:
            if mode == "live":
                if self.ledger.needs_reconcile():
                    res["actions"].append({"step": "hold", "reason": "a live step has an unknown outcome: reconcile, then `elysium ack <id>`"})
                    return res
                if self.ledger.inflight():
                    self.reconcile(ctx)
                    if self.ledger.inflight():
                        return res
            self.step(ctx, "claim", self.claim)
            self.step(ctx, "bridge", self.fund_desks)
            self.step(ctx, "burn", self.burn)
            return res
        finally:
            self.chain.armed = False
            self.last = res

    def step(self, ctx, name, fn):
        """A failing step is reported and never aborts the others."""
        try:
            return fn(ctx)
        except Exception as e:  # noqa: BLE001
            msg = f"{type(e).__name__}: {e}"[:300]
            ctx["res"]["actions"].append({"step": name, "error": msg})
            self.log("elysium_step_failed", step=name, error=msg)
            return False

    def rec(self, ctx, **fields) -> dict:
        row = self.ledger.record(run=ctx["run"], mode=ctx["mode"], **fields)
        ctx["res"]["actions"].append({k: row[k] for k in ("id", "step", "state", "leg", "asset", "amount", "tx_hash", "relay_request")})
        return row

    # ------------------------------------------------------------------ 1. claim
    def claim(self, ctx) -> bool:
        if int(self.chain.read("vault", "token"), 16) == 0:
            return False
        pending = self.chain.read("vault", "claimable")
        if pending < self.cfg.min_claim_wei:
            return False
        if ctx["mode"] == "dry-run":
            sender = self.chain.address("operator") or self.chain.read("vault", "operator")
            amount = self.chain.simulate(sender, "vault", "claim")
            self.rec(ctx, step="claim", state="dry-run", asset="HYPE", amount=amount, detail={"simulated": True})
            return True
        h = self.chain.write("operator", "vault", "claim")
        ev = self.chain.events(self.chain.receipt(h), "vault", "Claimed")
        if not ev:
            raise ChainError("claim receipt has no Claimed event")
        self.rec(ctx, step="claim", state="confirmed", asset="HYPE", amount=ev[0][0], tx_hash=h)
        return True

    # ------------------------------------------------------------------ 2. release + bridge
    def legs(self, amount: int) -> dict[str, int]:
        """Split a release across the desks by route share. No Lighter deposit address: 100% to Hyperliquid."""
        shares = dict(self.cfg.shares)
        if not is_address(self.cfg.lighter_deposit):
            shares = {"hyperliquid": 100.0}
        out, left = {}, amount
        for i, (leg, pct) in enumerate(sorted(shares.items())):
            part = left if i == len(shares) - 1 else amount * int(pct * 100) // 10_000
            if part > 0:
                out[leg] = part
            left -= part
        return out

    def recipient(self, leg: str) -> str:
        r = self.cfg.hl_account if leg == "hyperliquid" else self.cfg.lighter_deposit
        if not is_address(r):
            raise ValueError("HL_ACCOUNT_ADDRESS is required to quote the Hyperliquid leg")
        return r

    def fund_desks(self, ctx) -> bool:
        live = ctx["mode"] == "live"
        unbridged = self.ledger.sum("release") - self.ledger.sum("bridge", states=("submitted", "confirmed")) if live else 0
        price = self.hype_usd()
        day_left = max(0, self.cfg.max_bridge_wei_per_day - self.ledger.today("bridge"))
        if unbridged > 0:            # released earlier, bridge not sent (or refunded): send that first, no new release
            amount = min(unbridged, self.cfg.max_release_wei_per_run, day_left)
        else:
            if int(self.chain.read("vault", "token"), 16) == 0:
                return False
            next_release, _ = self.chain.read("vault", "schedule")
            if self.now() < next_release:
                return False
            desk = self.chain.read("vault", "deskBalance")
            amount = min(desk, self.chain.read("vault", "maxReleasePerRun"), self.cfg.max_release_wei_per_run, day_left)
            if amount * price / WEI < self.cfg.min_bridge_usd:
                return False
        if amount <= 0:
            return False
        user = self.chain.address("bridge") or self.chain.read("vault", "bridge")
        quotes = {}
        for leg, part in self.legs(amount).items():
            to = self.recipient(leg)
            quotes[leg] = check_out_quote(self.relay.quote(out_request(leg, user, to, part)), leg=leg, user=user,
                                          recipient=to, amount_wei=part, max_impact_bps=self.cfg.max_relay_impact_bps)
        detail = lambda q: {"recipient": self.recipient(q["leg"]), "out_raw": q["out_raw"], "min_out_raw": q["min_out_raw"],  # noqa: E731
                            "decimals": q["decimals"], "impact_pct": q["impact_pct"], "out_usd": q["out_usd"],
                            "hype_usd": price, "to": q["tx"]["to"], "relay": self.relay.version}
        if not live:
            operator = self.chain.address("operator") or self.chain.read("vault", "operator")
            try:
                self.chain.simulate(operator, "vault", "release", [amount])
                sim = "ok"
            except ChainError as e:
                sim = f"reverts: {str(e)[:120]}"
            self.rec(ctx, step="release", state="dry-run", asset="HYPE", amount=amount, detail={"simulated": sim})
            for leg, q in quotes.items():
                self.rec(ctx, step="bridge", state="dry-run", leg=leg, asset="HYPE", amount=int(q["tx"]["value"]),
                         relay_request=q["request_id"], detail=detail(q))
            return True
        if unbridged <= 0:
            h = self.chain.write("operator", "vault", "release", [amount])
            ev = self.chain.events(self.chain.receipt(h), "vault", "Released")
            if not ev or ev[0][0] != amount:
                raise ChainError("release receipt does not match")
            self.rec(ctx, step="release", state="confirmed", asset="HYPE", amount=amount, tx_hash=h)
        if self.chain.balance(user) < amount + self.cfg.gas_reserve_wei:
            raise ChainError("the bridge wallet can't cover the bridge and its gas; top it up with a little HYPE for gas")
        for leg, q in quotes.items():
            row = self.rec(ctx, step="bridge", state="submitted", leg=leg, asset="HYPE", amount=int(q["tx"]["value"]),
                           relay_request=q["request_id"], detail={**detail(q), "since": self.now()})
            try:
                h = self.chain.send("bridge", q["tx"])
            except Exception as e:
                self.ledger.settle(row["id"], "failed", detail={"error": str(e)[:200]})
                raise
            self.ledger.update(row["id"], tx_hash=h)
            ctx["res"]["actions"][-1]["tx_hash"] = h
        return True

    # ------------------------------------------------------------------ 3. reconcile in-flight Relay transfers
    def reconcile(self, ctx) -> None:
        for row in self.ledger.inflight():
            st = self.relay.status(row["relay_request"])
            if st["state"] == "pending":
                ctx["res"]["actions"].append({"step": row["step"], "state": "waiting", "relay": st["status"], "relay_request": row["relay_request"]})
                continue
            if st["state"] == "failed":
                self.ledger.settle(row["id"], "failed", detail={"relay": st["status"], "out_tx_hashes": st["tx_hashes"]})
                ctx["res"]["actions"].append({"step": row["step"], "state": "failed", "relay": st["status"]})
                if row["step"] == "return":   # the USDC was refunded to the desk: book it back as capital
                    append_event(self.journal, {"id": f"refund:{row['relay_request']}", "kind": "deposit",
                                                "usd": round(int(row["amount"]) / 1e8, 2), "desk": self.cfg.desks["hyperliquid"],
                                                "note": "Relay profit return refunded to the desk", "source": "elysium"})
                continue
            if row["step"] == "bridge":
                d = row["detail"]
                usd = round(int(d["out_raw"]) / 10 ** int(d["decimals"]), 2)   # USDC at Relay's quoted output
                self.ledger.settle(row["id"], "confirmed", detail={"relay": "success", "out_tx_hashes": st["tx_hashes"]})
                self.rec(ctx, step="credit", state="confirmed", leg=row["leg"], asset="USDC", amount=int(d["out_raw"]),
                         relay_request=row["relay_request"], detail={"usd": usd, "out_tx_hashes": st["tx_hashes"]})
                append_event(self.journal, {"id": f"relay:{row['relay_request']}", "kind": "deposit", "usd": usd,
                                            "desk": self.cfg.desks.get(row["leg"], row["leg"]), "source": "elysium",
                                            "note": f"fees bridged from Elysium: {int(row['amount']) / WEI:.4f} HYPE -> {usd:.2f} USDC (Relay)"})
                continue
            # profit return: HYPE arrived in the bridge wallet; send exactly what arrived to the BurnEngine
            bridge = self.chain.address("bridge")
            received = self.chain.balance(bridge) - int(row["detail"]["balance_before_wei"])
            if received < int(row["detail"]["min_out_raw"]):
                ctx["res"]["actions"].append({"step": "return", "state": "waiting", "relay": "success", "received_wei": str(received)})
                continue
            self.ledger.settle(row["id"], "confirmed", detail={"relay": "success", "out_tx_hashes": st["tx_hashes"], "received_wei": str(received)})
            h = self.chain.write("bridge", "engine", "fund", [], received)
            self.chain.receipt(h)
            self.rec(ctx, step="burn-fund", state="confirmed", asset="HYPE", amount=received, tx_hash=h,
                     relay_request=row["relay_request"])

    # ------------------------------------------------------------------ 4. burn
    def burn(self, ctx) -> bool:
        if int(self.chain.read("engine", "token"), 16) == 0:
            return False
        operator = self.chain.address("operator") or self.chain.read("engine", "operator")
        amount, allowed = self.chain.read("engine", "nextRun", [operator])
        if not allowed or amount == 0:
            return False
        if amount > self.cfg.max_burn_wei_per_run:
            self.rec(ctx, step="burn", state="skipped", asset="HYPE", amount=amount, detail={"reason": "the engine's run exceeds ELY_MAX_BURN_HYPE_PER_RUN"})
            return False
        if self.ledger.today("burn") + amount > self.cfg.max_burn_wei_per_day:
            self.rec(ctx, step="burn", state="skipped", asset="HYPE", amount=amount, detail={"reason": "ELY_MAX_BURN_HYPE_PER_DAY reached"})
            return False
        expected = self.chain.simulate(operator, "engine", "burn", [0])
        min_out = expected * (10_000 - self.cfg.burn_slippage_bps) // 10_000
        if ctx["mode"] == "dry-run":
            self.rec(ctx, step="burn", state="dry-run", asset="HYPE", amount=amount, detail={"expected": str(expected), "min_out": str(min_out)})
            return True
        h = self.chain.write("operator", "engine", "burn", [min_out])
        ev = self.chain.events(self.chain.receipt(h), "engine", "Burned")
        if not ev:
            raise ChainError("burn receipt has no Burned event")
        self.rec(ctx, step="burn", state="confirmed", asset="HYPE", amount=ev[0][0], tx_hash=h,
                 detail={"burned": str(ev[0][1]), "min_out": str(min_out)})
        return True

    # ------------------------------------------------------------------ the 70% home: Hyperliquid -> Elysium
    def plan_return(self, usd: float, ctx) -> dict:
        """Check caps and quote the return; nothing is signed here."""
        if not is_address(self.cfg.hl_account):
            raise ValueError("HL_ACCOUNT_ADDRESS is required")
        if usd < self.cfg.min_return_usd:
            raise ValueError(f"returns below ${self.cfg.min_return_usd:g} aren't worth the bridge (ELY_MIN_RETURN_USD)")
        if usd > self.cfg.max_return_usd_per_run:
            raise ValueError(f"${usd:.2f} is above the per-run cap ELY_MAX_RETURN_USD_PER_RUN=${self.cfg.max_return_usd_per_run:g}")
        today = self.ledger.today("return") / 1e8
        if today + usd > self.cfg.max_return_usd_per_day:
            raise ValueError(f"${usd:.2f} would pass the daily cap ELY_MAX_RETURN_USD_PER_DAY (${today:.2f} already today)")
        amount8 = int(round(usd * 100)) * 10**6
        recipient = self.chain.address("bridge") or self.chain.read("vault", "bridge")
        q = check_back_quote(self.relay.quote(back_request(self.cfg.hl_account, recipient, amount8)), user=self.cfg.hl_account,
                             recipient=recipient, amount_usdc8=amount8, max_impact_bps=self.cfg.max_relay_impact_bps)
        return {"amount8": amount8, "recipient": recipient, "quote": q}

    def send_return(self, usd: float, master=None, exchange=None) -> dict:
        """Quote, check and (live only) sign the profit return. `master` is the desk's main-wallet account, from
        HL_MASTER_KEY in this shell only; `exchange` posts the signed sendAsset (Hyperliquid's /exchange)."""
        run = uuid.uuid4().hex[:12]
        gate = self.live_check()
        live = gate["live"] and master is not None
        ctx = {"run": run, "mode": "live" if live else "dry-run", "res": {"actions": []}}
        if live and (self.ledger.inflight() or self.ledger.needs_reconcile()):
            raise RuntimeError("a cross-chain transfer is still in flight or unreconciled; run `elysium tick` first")
        if live and not same(master.address, self.cfg.hl_account):
            raise RuntimeError("HL_MASTER_KEY is not the desk account HL_ACCOUNT_ADDRESS")
        plan = self.plan_return(usd, ctx)
        q = plan["quote"]
        detail = {"recipient": plan["recipient"], "out_raw": q["out_raw"], "min_out_raw": q["min_out_raw"], "usd": usd,
                  "out_usd": q["out_usd"], "impact_pct": q["impact_pct"], "nonce": q["nonce"], "relay": self.relay.version}
        if not live:
            self.rec(ctx, step="return", state="dry-run", asset="USDC", amount=plan["amount8"], relay_request=q["request_id"], detail=detail)
            return {"mode": "dry-run", "reason": gate.get("reason") or "HL_MASTER_KEY is not set in this shell", **detail, "relay_request": q["request_id"]}
        from eth_account.messages import encode_typed_data
        sign = q["authorize"]["sign"]
        msg = encode_typed_data(full_message={"domain": sign["domain"], "types": {**sign["types"], "EIP712Domain": _domain_types(sign["domain"])},
                                              "primaryType": sign["primaryType"], "message": sign["value"]})
        signature = "0x" + master.sign_message(msg).signature.hex().removeprefix("0x")
        self.relay.post_signature(q["authorize"]["post"], signature)
        self.rec(ctx, step="authorize", state="confirmed", relay_request=q["request_id"], detail={"nonce": q["nonce"]})
        before = self.chain.balance(plan["recipient"])
        row = self.rec(ctx, step="return", state="submitted", asset="USDC", amount=plan["amount8"], relay_request=q["request_id"],
                       detail={**detail, "balance_before_wei": str(before)})
        sent = (exchange or post_send_asset)(master, q["send_asset"])
        if sent.get("status") != "ok":
            outcome = "rejected" if sent.get("status") == "err" else "unknown"
            if outcome == "rejected":
                self.ledger.settle(row["id"], "failed", detail={"outcome": outcome, "venue": str(sent)[:200]})
            else:
                self.ledger.update(row["id"], detail={"outcome": outcome, "venue": str(sent)[:200]})
            return {"mode": "live", "state": outcome, "relay_request": q["request_id"], "venue": sent}
        # the USDC has left the desk: book the distribution now (70% burned, 30% of the same profit compounds)
        append_event(self.journal, {"id": f"relay:{q['request_id']}", "kind": "distribution", "burn_usd": usd,
                                    "burn_pct": self.burn_pct, "source": "elysium"})
        return {"mode": "live", "state": "submitted", "relay_request": q["request_id"], **detail}

    # ------------------------------------------------------------------ status
    def public_status(self) -> dict:
        return {"mode": "live" if self.cfg.live else "dry-run", "vault": self.cfg.vault, "engine": self.cfg.engine,
                "last_tick": {k: v for k, v in self.last.items() if k != "actions"} if self.last else None,
                "inflight": len(self.ledger.inflight()), "summary": self.ledger.summary(), "steps": self.ledger.public(60)}


def _domain_types(domain: dict) -> list[dict]:
    order = [("name", "string"), ("version", "string"), ("chainId", "uint256"), ("verifyingContract", "address"), ("salt", "bytes32")]
    return [{"name": n, "type": t} for n, t in order if n in domain]


def post_send_asset(master, params: dict, post=None) -> dict:
    """Sign Relay's sendAsset with the desk's main wallet, with Relay's nonce, and post it to Hyperliquid."""
    from hyperliquid.utils.signing import SEND_ASSET_SIGN_TYPES, sign_user_signed_action
    action = {"type": "sendAsset", "destination": params["destination"].lower(), "sourceDex": params["sourceDex"],
              "destinationDex": params["destinationDex"], "token": params["token"], "amount": params["amount"],
              "fromSubAccount": params["fromSubAccount"], "nonce": params["nonce"]}
    signature = sign_user_signed_action(master, action, SEND_ASSET_SIGN_TYPES, "HyperliquidTransaction:SendAsset", True)
    body = {"action": action, "nonce": params["nonce"], "signature": signature}
    try:
        r = (post or (lambda b: requests.post(HL_EXCHANGE, json=b, timeout=15).json()))(body)
        return r if isinstance(r, dict) else {"status": "unknown", "response": str(r)[:200]}
    except Exception as e:  # noqa: BLE001 - the outcome is unknown: never retried automatically
        return {"status": "unknown", "error": str(e)[:200]}


def build(env: dict | None = None, *, journal: str, state_dir: str, burn_pct: float, desk_live: bool, log=None) -> Pipeline:
    env = dict(os.environ if env is None else env)
    cfg = ElyConfig.from_env(env)
    chain = ElysiumChain(cfg.vault, cfg.engine, cfg.rpc_url, env.get("ELY_OPERATOR_KEY") or None, env.get("ELY_BRIDGE_KEY") or None)
    relay = RelayClient(env.get("RELAY_API_KEY") or None)
    ledger = ElysiumLedger(env.get("ELY_LEDGER_PATH") or os.path.join(state_dir, "elysium.sqlite"))
    return Pipeline(cfg, chain, relay, ledger, journal, burn_pct, desk_live, log=log or (lambda *a, **k: None))


def burn_pct_default() -> float:
    return float(((load_treasury().get("profitSplit") or {}).get("buybackBurnPct")) or 70)


def journal_has(journal: str, eid: str) -> bool:
    return any(e.get("id") == eid for e in read_events(journal))
