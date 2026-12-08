#!/usr/bin/env bash
# Fetch pinned Solidity dependencies (kept out of git).
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p lib
[ -d lib/forge-std ] || git clone -q --depth 1 --branch v1.9.7 https://github.com/foundry-rs/forge-std lib/forge-std
[ -d lib/v4-core ] || git clone -q --depth 1 --branch v4.0.0 --recurse-submodules --shallow-submodules https://github.com/Uniswap/v4-core lib/v4-core
echo "deps ready"
