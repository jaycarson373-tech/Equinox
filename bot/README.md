# Equinox bot

Runs the Equinox desk, which the $EQX trading fee funds: delta-neutral pairs on real-world-asset perps, with one leg on Hyperliquid's xyz dex and one on Lighter. Profit is split 70% to buyback & burn and 30% compounding.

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

## Profit and the 70/30 split

The bot keeps a ledger in its state file. **Capital** is what went onto the desks (the fees sent over, plus profit already compounded). **Profit** is desk equity above capital.

- Every hour it logs `profit`, or `distribution_due` once profit reaches `EQX_DISTRIBUTE_MIN_USD` (default $50), with the split: `to_burn_usd` (70%) and `to_compound_usd` (30%).
- To distribute: withdraw `to_burn_usd` from the desks to the Solana buyback wallet as SOL, run `LIVE=1 npm run buyback` from the repo root, then `python -m equinox_bot distribute`. The 30% becomes capital and keeps trading.
- When you send more fees to the desks: `python -m equinox_bot deposit <usd> [note]`.
- `python -m equinox_bot profit` prints the ledger now.

Withdrawals need the desk's main wallet; the bot's keys can't withdraw. That's deliberate.

## Run

```
pip install -r bot/requirements.txt
cd bot
python -m equinox_bot scan      # pairs it would open right now, trades nothing
python -m equinox_bot once      # one paper step
python -m equinox_bot run       # paper loop
python -m equinox_bot profit    # equity, capital and the 70/30 split now
python -m equinox_bot deposit 500 "desk A"   # record fees sent to the desks
python -m equinox_bot distribute             # book the split after the burn share is sent
EQX_MODE=live python -m equinox_bot run
```

The bot runs in paper mode unless `EQX_MODE=live`. Paper mode:
- fills at live prices with fees and spread
- earns or pays the real funding rates
- starts each venue with `EQX_PAPER_USD_PER_VENUE` (set 500 for two $500 desks)

Kill switch: create `bot/STOP`, or the file at `EQX_STOP_PATH`. The next step closes every position and the bot exits.

## Keys

Keys are read only from the environment (see `.env.example`). Never commit them.

- `HL_AGENT_KEY`: a Hyperliquid API wallet for your account. It can trade but cannot withdraw.
- `LIGHTER_API_KEY`: a Lighter API key registered to your account. It can trade, and can withdraw only back to your own address.

Lighter refuses orders from some regions (code 20558), so run the bot from a server in a region Lighter serves.

## Tests

```
cd bot && python -m pytest -q
```
