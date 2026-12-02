# Equinox bot

Runs the strategy behind the vault: delta-neutral pairs on real-world-asset perps, with one leg on Hyperliquid's xyz dex and one on Lighter.

## What it does every minute

1. Reads the same live pairs the site shows, from Hyperliquid xyz and Lighter.
2. Opens the best pairs. It shorts the venue that pays more funding and longs the other with the same size. A pair opens only when:
   - the funding gap is at least 15% a year
   - the smaller venue has at least $250k of open interest
   - over 7 days, the funding plus or minus the price gap pays for fees and spread to get in and out
3. Hyperliquid fills first. Then the same amount goes on Lighter. If the Lighter leg fails, the Hyperliquid leg is closed.
4. Keeps the book clean:
   - closes any leg with no partner
   - trims legs that drift more than 5% apart
   - halves a pair when a leg gets within 15% of liquidation
5. Closes a pair when its funding gap in our direction drops below 3% a year for 3 checks in a row. A market it just closed waits one step before it can reopen.

Default limits:
- up to 5 pairs
- 3x leverage per leg
- 60% of the smaller venue's equity in use
- at most $25k per leg
- at most 2% of a market's open interest

Every limit can be changed with an `EQX_*` variable (see `equinox_bot/config.py`).

## Vault upkeep (hourly, on Elysium)

- **Queued redemptions waiting on cash:** sends back USDC from the strategist wallet with `returnCapital`, then runs `processQueue`. If the wallet is short, the log says how much more is needed.
- **`reportValue`:** reports the strategy's value, meaning venue equity plus any USDC in the custody and strategist wallets. A report moves the value by at most 1%, and reports come at most once an hour, as the contract requires.
- **`deploy` (only with `EQX_AUTO_DEPLOY=1`):** sends idle cash above the 10% buffer and the queued amount to custody.

Moving USDC between custody and the venues is done by hand. The bot logs `bridge_needed` with the amount.

## Run

```
pip install -r bot/requirements.txt
cd bot
python -m equinox_bot scan      # pairs it would open right now, trades nothing
python -m equinox_bot once      # one paper step
python -m equinox_bot run       # paper loop
EQX_MODE=live python -m equinox_bot run
```

The bot runs in paper mode unless `EQX_MODE=live`. Paper mode:
- fills at live prices with fees and spread
- earns or pays the real funding rates
- sends nothing to the vault and only logs what it would call

Kill switch: create `bot/STOP`, or the file at `EQX_STOP_PATH`. The next step closes every position and the bot exits.

## Keys

Keys are read only from the environment (see `.env.example`). Never commit them.

- `HL_AGENT_KEY`: a Hyperliquid API wallet for your account. It can trade but cannot withdraw.
- `LIGHTER_API_KEY`: a Lighter API key registered to your account. It can trade, and can withdraw only back to your own address.
- `STRATEGIST_KEY`: the wallet set as the vault's strategist. Give it only a little HYPE for gas.

Lighter refuses orders from some regions (code 20558), so run the bot from a server in a region Lighter serves.

## Tests

```
cd bot && python -m pytest -q
```

To also run the vault test against the real contract, start a local node and point the tests at it:

```
cd contracts && npx hardhat node --config hardhat.config.cjs
cd bot && EQX_TEST_RPC=http://127.0.0.1:8545 python -m pytest -q
```
