"""Elysium (Kinetiq), Montra and Relay constants. Public addresses only: no key, RPC secret or deployment state.

Ported from Satburn's lib/elysium/config.mjs (branch `elysium`); Relay's deposit targets were re-checked against
the live API (GET /chains, Elysium entry) when this was written.
"""
from __future__ import annotations

import re

ELYSIUM_CHAIN_ID = 99901
ELYSIUM_RPC = "https://rpc.elysium.kinetiq.xyz"
ELYSIUM_EXPLORER = "https://elysium.kinetiq.xyz"

MONTRA_API = "https://api.montramarkets.xyz/api"
MONTRA_APP = "https://montramarkets.xyz"
MONTRA_FACTORY = "0x38d3ef3a06d18fa3286fb5deafe611be725fcd15"
MONTRA_HOOK = "0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec"
POOL_MANAGER = "0xe2e105d3f7209a9da11f83ccf3e7398a753823f1"

RELAY_API = "https://api.relay.link"
HYPERLIQUID_CHAIN_ID = 1337            # Relay's id for HyperCore
ARBITRUM_CHAIN_ID = 42161
NATIVE = "0x0000000000000000000000000000000000000000"
HL_PERPS_USDC = "0x00000000000000000000000000000000"   # Relay's 16-byte "perps USDC" on HyperCore (8 decimals)
ARBITRUM_USDC = "0xaf88d065e77c8cc2239327c5edb3a432268e5831"   # native USDC on Arbitrum One (6 decimals)
# Contracts a Relay deposit transaction on Elysium may target.
ELYSIUM_DEPOSIT_TARGETS = frozenset({
    "0x0729e2a4716d9f7dd17858d5d504426d228697f7",   # erc20Router (v3.2)
    "0xb92fe925dc43a0ecde6c8b1a2709c170ec4fff4f",   # erc20Router (v3)
    "0x4cd00e387622c35bddb9b4c962c136462338bc31",   # v2 depository
})
# Relay's depository on Hyperliquid: the only destination a profit-return sendAsset may name.
HYPERLIQUID_DEPOSITORY = "0x66cf0aace1b4e562593bec10ec7868fba9932224"
HL_SPOT_USDC_TOKEN = "USDC:0x6d1e7cde53ba9467b783cb7c530ce054"
DEAD = "0x000000000000000000000000000000000000dead"

_ADDR = re.compile(r"^0x[0-9a-fA-F]{40}$")


def is_address(v) -> bool:
    return isinstance(v, str) and bool(_ADDR.match(v))


def same(a, b) -> bool:
    return is_address(a) and is_address(b) and a.lower() == b.lower()


def explorer_tx(h: str) -> str:
    return f"{ELYSIUM_EXPLORER}/tx/{h}"
