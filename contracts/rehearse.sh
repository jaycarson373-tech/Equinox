#!/usr/bin/env bash
# Fork rehearsal: the whole Elysium loop on an anvil fork of live Elysium, with no real key anywhere.
#   1. fork Elysium (anvil, every sender impersonated: nothing here signs with a real key)
#   2. deploy BurnEngine + EquinoxFeeVault with script/Deploy.s.sol, launch $EQX with script/Launch.s.sol
#   3. trade $EQX on its real Montra pool so real creator fees accrue to the vault
#   4. run the bot's fork test: claim, capped release, two real Relay quotes whose deposits execute on the fork,
#      capital booked on (stand-in) fills, a profit return, and a real buy-and-burn of $EQX
# Throwaway operator/bridge keys are generated for the fork only, into a temp dir outside the repo.
# Usage: contracts/rehearse.sh            (needs forge, anvil, cast, python3 with bot/requirements.txt)
set -euo pipefail
cd "$(dirname "$0")"
[ -d lib/forge-std ] || ./setup.sh
PORT=${PORT:-8547}
RPC=http://127.0.0.1:$PORT
OUT=$(mktemp -d)
anvil --fork-url "${ELYSIUM_RPC:-https://rpc.elysium.kinetiq.xyz}" --port "$PORT" --silent --auto-impersonate &
ANVIL=$!
trap 'kill $ANVIL 2>/dev/null; rm -rf "$OUT"' EXIT
for _ in $(seq 60); do cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 && break; sleep 0.5; done
[ "$(cast chain-id --rpc-url "$RPC")" = 99901 ] || { echo "not an Elysium fork"; exit 1; }

OWNER=0x00000000000000000000000000000000000e0a01
TRADER=0x00000000000000000000000000000000000e0a02
cast rpc anvil_setBalance $OWNER 0x3635C9ADC5DEA00000 --rpc-url "$RPC" >/dev/null     # 1000 HYPE (fork only)
cast rpc anvil_setBalance $TRADER 0x3635C9ADC5DEA00000 --rpc-url "$RPC" >/dev/null
cast wallet new --json > "$OUT/op.json"
cast wallet new --json > "$OUT/br.json"
field() { python3 -c "import json,sys; print(json.load(open(sys.argv[1]))[0][sys.argv[2]])" "$1" "$2"; }
OP=$(field "$OUT/op.json" address); BR=$(field "$OUT/br.json" address)
for a in $OP $BR; do cast rpc anvil_setBalance "$a" 0x8AC7230489E80000 --rpc-url "$RPC" >/dev/null; done   # gas

deployed=$(EQX_OWNER=$OWNER EQX_OPERATOR=$OP EQX_BRIDGE=$BR forge script script/Deploy.s.sol --rpc-url "$RPC" --broadcast --unlocked --sender $OWNER)
ENGINE=$(echo "$deployed" | awk '/^  BurnEngine /{print $2}')
VAULT=$(echo "$deployed" | awk '/^  EquinoxFeeVault /{print $2}')
launched=$(EQX_VAULT=$VAULT EQX_FIRST_BUY=1000000000000000000 forge script script/Launch.s.sol --rpc-url "$RPC" --broadcast --unlocked --sender $OWNER)
TOKEN=$(echo "$launched" | awk '/^  \$EQX /{print $2}')
echo "fork: engine $ENGINE  vault $VAULT  \$EQX $TOKEN"

ROUTER=$(forge create test/TestRouter.sol:TestRouter --rpc-url "$RPC" --broadcast --unlocked --from $TRADER --constructor-args 0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1 | awk '/Deployed to/{print $3}')
KEY="0x0000000000000000000000000000000000000000,$TOKEN,8388608,200,0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC"
for _ in 1 2 3 4 5 6; do
  cast send "$ROUTER" "swapExactIn((address,address,uint24,int24,address),bool,uint256,address)" "($KEY)" true 50ether $TRADER \
    --value 50ether --unlocked --from $TRADER --rpc-url "$RPC" >/dev/null
done
echo "fees accrued: $(cast call "$VAULT" 'claimable()(uint256)' --rpc-url "$RPC")"

cd ../bot
ELY_FORK_RPC=$RPC ELY_VAULT_ADDRESS=$VAULT ELY_BURN_ENGINE_ADDRESS=$ENGINE \
ELY_OPERATOR_KEY=$(field "$OUT/op.json" private_key) ELY_BRIDGE_KEY=$(field "$OUT/br.json" private_key) \
  python3 -m pytest -q tests/test_elysium_fork.py
