"""EquinoxVault on Elysium: read state, and (as the strategist) report value, deploy,
return capital and process the redemption queue.

Plain JSON-RPC plus eth-account signing. The strategist key comes from STRATEGIST_KEY in the
environment and is never printed or stored. In paper mode nothing is sent: every write is logged
as what would have been called.
"""
from __future__ import annotations

import time

import requests
from eth_abi import decode, encode
from eth_utils import keccak, to_checksum_address

from .engine import log

MAX_REPORT_MOVE_BPS = 100          # matches the contract: at most 1% per report
MIN_REPORT_INTERVAL = 3600
BUFFER_BPS = 1000                  # 10% of assets stays in the vault


def selector(sig: str) -> bytes:
    return keccak(text=sig)[:4]


def calldata(sig: str, types: list[str], args: list) -> str:
    return "0x" + (selector(sig) + encode(types, args)).hex()


def next_report(current: int, target: int) -> int:
    """The value to report: the target, moved toward from `current` by at most 1%."""
    if current == 0:
        return 0                   # the contract only accepts 0 while nothing is deployed
    step = current * MAX_REPORT_MOVE_BPS // 10_000
    return max(current - step, min(current + step, target))


def deploy_amount(total: int, idle: int, owed: int, minimum: int) -> int:
    """Cash above the 10% buffer and what queued redemptions are owed, if it's worth moving."""
    keep = total * BUFFER_BPS // 10_000 + owed
    extra = idle - keep
    return extra if extra >= minimum else 0


class Rpc:
    def __init__(self, url: str, timeout: float = 15.0):
        self.url = url
        self.s = requests.Session()
        self.timeout = timeout
        self._id = 0

    def __call__(self, method: str, *params):
        self._id += 1
        r = self.s.post(self.url, json={"jsonrpc": "2.0", "id": self._id, "method": method, "params": list(params)},
                        timeout=self.timeout)
        body = r.json()
        if "error" in body:
            raise RuntimeError(f"{method}: {body['error']}")
        return body["result"]


class Vault:
    def __init__(self, rpc: Rpc, address: str, chain_id: int, key: str | None, live: bool):
        self.rpc = rpc
        self.address = address
        self.chain_id = chain_id
        self.live = live
        self.acct = None
        if key:
            from eth_account import Account
            self.acct = Account.from_key(key)

    # ---------------------------------------------------------------- reads
    def _call(self, to: str, sig: str, types: list[str], args: list, out: list[str]):
        res = self.rpc("eth_call", {"to": to, "data": calldata(sig, types, args)}, "latest")
        vals = decode(out, bytes.fromhex(res[2:]))
        return vals[0] if len(vals) == 1 else vals

    def read(self, name: str, out: str = "uint256"):
        return self._call(self.address, f"{name}()", [], [], [out])

    def state(self) -> dict:
        r = {k: self.read(k) for k in ("totalAssets", "idle", "deployedValue", "lastReport", "queuedShares")}
        r["asset"] = self.read("asset", "address")
        r["strategist"] = self.read("strategist", "address")
        r["custody"] = self.read("custody", "address")
        r["owed"] = self._call(self.address, "convertToAssets(uint256)", ["uint256"], [r["queuedShares"]], ["uint256"])
        r["now"] = int(self.rpc("eth_getBlockByNumber", "latest", False)["timestamp"], 16)
        return r

    def usdc_balance(self, asset: str, who: str) -> int:
        return self._call(asset, "balanceOf(address)", ["address"], [who], ["uint256"])

    # ---------------------------------------------------------------- writes
    def _send(self, to: str, sig: str, types: list[str], args: list, what: str) -> str | None:
        data = calldata(sig, types, args)
        if not self.live or self.acct is None:
            log("vault_dry_run", call=what)
            return None
        frm = self.acct.address
        self.rpc("eth_call", {"from": frm, "to": to, "data": data}, "latest")      # revert check first
        gas = int(self.rpc("eth_estimateGas", {"from": frm, "to": to, "data": data}), 16)
        tx = {"to": to_checksum_address(to), "data": data, "value": 0, "chainId": self.chain_id,
              "nonce": int(self.rpc("eth_getTransactionCount", frm, "pending"), 16),
              "gas": gas * 12 // 10, "gasPrice": int(self.rpc("eth_gasPrice"), 16) * 12 // 10}
        signed = self.acct.sign_transaction(tx)
        raw = getattr(signed, "raw_transaction", None) or signed.rawTransaction
        h = self.rpc("eth_sendRawTransaction", "0x" + raw.hex().removeprefix("0x"))
        for _ in range(60):
            rc = self.rpc("eth_getTransactionReceipt", h)
            if rc:
                if int(rc["status"], 16) != 1:
                    raise RuntimeError(f"{what} reverted ({h})")
                log("vault_tx", call=what, tx=h)
                return h
            time.sleep(2)
        raise RuntimeError(f"{what}: no receipt after 2 minutes ({h})")

    def report_value(self, value: int) -> str | None:
        return self._send(self.address, "reportValue(uint256)", ["uint256"], [value], f"reportValue({value})")

    def deploy(self, amount: int) -> str | None:
        return self._send(self.address, "deploy(uint256)", ["uint256"], [amount], f"deploy({amount})")

    def return_capital(self, asset: str, amount: int) -> str | None:
        frm = self.acct.address if self.acct else None
        if frm and self.live:
            allowance = self._call(asset, "allowance(address,address)", ["address", "address"], [frm, self.address], ["uint256"])
            if allowance < amount:
                self._send(asset, "approve(address,uint256)", ["address", "uint256"], [self.address, amount],
                           f"approve({amount})")
        return self._send(self.address, "returnCapital(uint256)", ["uint256"], [amount], f"returnCapital({amount})")

    def process_queue(self, max_count: int = 50) -> str | None:
        return self._send(self.address, "processQueue(uint256)", ["uint256"], [max_count], f"processQueue({max_count})")


def vault_tick(v: Vault, nav_usd: float, decimals: int, cfg) -> dict:
    """Hourly vault upkeep. `nav_usd` is the venues' equity. Returns what was done."""
    st = v.state()
    done: dict = {}
    unit = 10 ** decimals
    strategist = v.acct.address if v.acct else st["strategist"]

    # 1) queued redemptions waiting on cash: send back what the strategist wallet holds on Elysium
    short = st["owed"] - st["idle"]
    if short > 0:
        have = v.usdc_balance(st["asset"], strategist)
        amt = min(short, have)
        if amt > 0:
            v.return_capital(st["asset"], amt)
            done["returned"] = amt / unit
        if amt < short:
            log("needs_cash", usdc=(short - amt) / unit,
                note="queued redemptions need this much more USDC sent back to the strategist wallet on Elysium")
        st = v.state()
    if st["queuedShares"] and st["idle"] > 0:
        v.process_queue()

    # 2) value report, at most once an hour and at most 1% per report. Strategy value is the
    #    venues' equity plus USDC waiting in the custody and strategist wallets (and any extras).
    wallets = {a.lower() for a in [st["custody"], strategist, *cfg.extra_nav_addresses]} - {"0x" + "0" * 40}
    in_wallets = sum(v.usdc_balance(st["asset"], a) for a in sorted(wallets))
    target = int(nav_usd * unit) + in_wallets
    done["nav"] = target / unit
    if st["deployedValue"] > 0 and st["now"] >= st["lastReport"] + MIN_REPORT_INTERVAL:
        value = next_report(st["deployedValue"], target)
        v.report_value(value)
        done["reported"] = value / unit
        if value != target:
            log("report_capped", reported=value / unit, nav=target / unit)

    # 3) idle cash above the buffer goes to custody (only with EQX_AUTO_DEPLOY=1)
    if cfg.auto_deploy:
        amt = deploy_amount(st["totalAssets"], st["idle"], st["owed"], int(cfg.deploy_min_usdc * unit))
        if amt:
            v.deploy(amt)
            done["deployed"] = amt / unit
            log("bridge_needed", usdc=amt / unit, custody=st["custody"],
                note="move this USDC from custody to the Hyperliquid and Lighter accounts")
    return done
