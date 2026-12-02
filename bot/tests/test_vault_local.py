"""The vault upkeep against the real EquinoxVault contract on a local Hardhat node.

    cd contracts && npx hardhat compile --config hardhat.config.cjs
    npx hardhat node --config hardhat.config.cjs        # chain id 99901, port 8545
    EQX_TEST_RPC=http://127.0.0.1:8545 python -m pytest tests/test_vault_local.py

Skipped when no node is running.
"""
from __future__ import annotations

import json
import os
from pathlib import Path

import pytest
from eth_abi import encode
from eth_account import Account

from equinox_bot.config import Config
from equinox_bot.vault import Rpc, Vault, calldata, vault_tick

RPC = os.environ.get("EQX_TEST_RPC", "")
ART = Path(__file__).resolve().parents[2] / "contracts" / "artifacts" / "src"
U = 10 ** 6

pytestmark = pytest.mark.skipif(not RPC, reason="set EQX_TEST_RPC to a local Hardhat node")


def _send(rpc, frm, to, data):
    tx = {"from": frm, "data": data, "gas": hex(8_000_000)}
    if to:
        tx["to"] = to
    h = rpc("eth_sendTransaction", tx)
    rc = rpc("eth_getTransactionReceipt", h)
    assert int(rc["status"], 16) == 1, rc
    return rc


def _deploy(rpc, frm, name, ctor_types=(), ctor_args=()):
    art = json.loads((ART / f"{name}.sol" / f"{name}.json").read_text())
    data = art["bytecode"] + encode(list(ctor_types), list(ctor_args)).hex()
    return _send(rpc, frm, None, data)["contractAddress"]


def _hour(rpc):
    rpc("evm_increaseTime", 3601)
    rpc("evm_mine")


def test_vault_upkeep_on_real_contract():
    rpc = Rpc(RPC)
    owner, _, alice, _, custody = rpc("eth_accounts")[:5]
    strat = Account.create()
    rpc("hardhat_setBalance", strat.address, hex(10 ** 19))

    usdc = _deploy(rpc, owner, "MockUSDC")
    vault = _deploy(rpc, owner, "EquinoxVault", ["address", "address", "uint256"], [usdc, strat.address, 10_000_000 * U])
    _send(rpc, owner, usdc, calldata("mint(address,uint256)", ["address", "uint256"], [alice, 100_000 * U]))
    _send(rpc, alice, usdc, calldata("approve(address,uint256)", ["address", "uint256"], [vault, 2 ** 256 - 1]))
    _send(rpc, alice, vault, calldata("deposit(uint256,address)", ["uint256", "address"], [50_000 * U, alice]))
    _send(rpc, owner, vault, calldata("proposeCustody(address)", ["address"], [custody]))
    _send(rpc, owner, vault, calldata("acceptCustody()", [], []))

    v = Vault(rpc, vault, 99901, strat.key.hex(), live=True)
    cfg = Config(auto_deploy=True, deploy_min_usdc=1000)

    # 1) idle cash above the 10% buffer goes to custody
    done = vault_tick(v, 0.0, 6, cfg)
    assert done["deployed"] == 45_000.0
    assert v.read("deployedValue") == 45_000 * U and v.usdc_balance(usdc, custody) == 45_000 * U

    # 2) custody bridges it all to the venues; next hour they hold 46,000, the report is capped at +1%
    _send(rpc, custody, usdc, calldata("transfer(address,uint256)", ["address", "uint256"], ["0x" + "de" * 20, 45_000 * U]))
    _hour(rpc)
    done = vault_tick(v, 46_000.0, 6, cfg)
    assert done["reported"] == 45_450.0 and v.read("deployedValue") == 45_450 * U

    # 3) too soon for another report: nothing reported
    assert "reported" not in vault_tick(v, 46_000.0, 6, cfg)

    # 4) alice queues a redemption bigger than the vault's cash. 30,000 came back from the venues
    #    to the strategist wallet, so venues now hold 15,450. The bot returns what the queue needs,
    #    pays it, and reports the rest at its true value (no 1% cap hit: nothing was gained or lost).
    shares = v._call(vault, "balanceOf(address)", ["address"], [alice], ["uint256"])
    _send(rpc, alice, vault, calldata("requestRedeem(uint256)", ["uint256"], [shares // 2]))
    _send(rpc, owner, usdc, calldata("mint(address,uint256)", ["address", "uint256"], [strat.address, 30_000 * U]))
    before = v.usdc_balance(usdc, alice)
    _hour(rpc)
    done = vault_tick(v, 15_450.0, 6, cfg)
    assert done["returned"] > 0
    assert v.read("queuedShares") == 0
    assert v.usdc_balance(usdc, alice) - before > 25_000 * U
    left = v.usdc_balance(usdc, strat.address)
    assert v.read("deployedValue") == 15_450 * U + left == done["reported"] * U
