# Equinox bot

> On the `elysium` branch the bot also runs the Elysium edition's money loop (`EQX_CHAIN=elysium`, the default here): see
> "Elysium edition" at the end and `equinox_bot/elysium/`. The Solana steps below (buyback wallet, `/api/deposits`) apply
> to `EQX_CHAIN=solana`, the pump.fun edition on `main`.

Runs the Equinox desk, which the $EQX trading fee funds: delta-neutral pairs on real-world-asset perps, with one leg on Hyperliquid's xyz dex and one on Lighter. Profit is split 70% to buyback & burn and 30% compounding.

## What it does every minute

1. Reads the same live pairs the site shows, from Hyperliquid xyz and Lighter.
2. Opens the best pairs. It shorts the venue that pays more funding and longs the other with the same size. A pair opens only when:
   - the funding gap is at least 15% a year, both now and averaged over about 8 hours (the bot keeps a decaying average of every reading)
   - the market has at least an hour of funding history
   - the smaller venue has at least $250k of open interest
   - over 7 days, the lower of those two gaps plus or minus the price gap pays for fees and spread to get in and out
3. Hyperliquid fills first. Then the same amount goes on Lighter as an IOC order. Lighter's reply only says the order was accepted, so the bot reads the Lighter position until the fill shows: if it filled less, the Hyperliquid leg is trimmed to match; if nothing filled (or the order failed), the Hyperliquid leg is closed.
4. Keeps the book clean. Pairs are built from the two venues' positions alone, so missing market data never makes a held pair look orphaned:
   - closes a leg with no partner on the other venue, after seeing it on two checks in a row
   - trims legs that drift more than 5% apart (never below the minimum order)
   - halves a pair when a leg gets within 15% of liquidation; closes it instead when halving can't help: isolated margin (the liquidation price doesn't move), within 7.5%, or halves under the minimum order
5. Closes a pair when its averaged funding gap in our direction stays below 3% a year for 3 checks and at least 2 hours (two funding payments). A market it just closed waits one step before it can reopen. When market data is missing or empty, it holds every pair and opens nothing.

Default limits:
- up to 5 pairs
- 3x leverage per leg
- 60% of the smaller venue's equity in use
- at most $25k per leg
- at most 2% of a market's open interest

Every limit can be changed with an `EQX_*` variable (see `equinox_bot/config.py`).

## Profit and the 70/30 split

The bot keeps a ledger in its state file. **Capital** is what went onto the desks (the fees sent over, plus profit already compounded). **Profit** is desk equity above capital.

- Live, capital starts from `EQX_INITIAL_CAPITAL_USD`, or else each desk's `depositedUsd` in `config/treasury.json`. With no capital recorded it alerts `capital_unknown` and never reports a distribution.
- Every hour it logs `profit`, or `distribution_due` once profit reaches `EQX_DISTRIBUTE_MIN_USD` (default $50), with the split: `to_burn_usd` and `to_compound_usd`. The split is `profitSplit` in `config/treasury.json` (70/30); `EQX_BURN_PCT` can't disagree with it.
- To distribute: withdraw `to_burn_usd` from the desks to the Solana buyback wallet as SOL (main wallet; the alert names the address), then `python -m equinox_bot distribute <usd withdrawn>` on the bot's server. The site's hourly buyback job buys $EQX with it and burns it. Booking takes the amount withdrawn: a $70 burn at 70% settles $100 of profit and $30 becomes capital, so nothing is split twice. It refuses a burn bigger than the profit allows.
- Routed fees book themselves in live mode: every 5 minutes, and right before the hourly profit check, the bot reads `EQX_DEPOSITS_URL` (the site's `/api/deposits`: transfers from the fee wallet to the desks' deposit addresses, read from chain) and journals each new one with its transaction signature as id, so it counts once. If that list can't be read, or is incomplete, the hour's profit check is skipped rather than count an unbooked deposit as profit. Capital sent some other way, by hand: `python -m equinox_bot deposit <usd> [note] [--desk desk-hl] [--id <tx signature>]`.
- `python -m equinox_bot profit` prints the ledger now, including journal entries the loop hasn't booked yet.

Only the running loop writes the state file. `deposit` and `distribute` append to the journal under a file lock, and the loop books each entry once, by id, on its next step. A second trading process on the same state file refuses to start.

Withdrawals need the desk's main wallet; the bot's keys can't withdraw. That's deliberate.

## Run

```
pip install -r bot/requirements.txt
cd bot
python -m equinox_bot scan      # pairs it would open right now, trades nothing
python -m equinox_bot once      # one paper step
python -m equinox_bot run       # paper loop
python -m equinox_bot profit    # equity, capital and the 70/30 split now
python -m equinox_bot deposit 500 "desk A" --desk desk-hl   # record capital sent to the desks
python -m equinox_bot distribute 70          # book a $70 burn withdrawal, after it's sent
EQX_MODE=live python -m equinox_bot run
```

The bot runs in paper mode unless `EQX_MODE=live`. Paper mode:
- fills at live prices with fees and spread
- earns or pays the real funding rates
- starts each venue with `EQX_PAPER_USD_PER_VENUE` (default 500, the size of the real desks)

Kill switch: create `bot/STOP` (the file at `EQX_STOP_PATH`; `/data/STOP` in Docker), or set `EQX_KILL=1` (a Railway variable or `bot/.env`; it takes effect on the restart that follows). The bot closes every position and keeps retrying, with backoff and an alert each round, until both venues report flat. It never exits with a leg open. Then it idles without trading; delete the file (or unset `EQX_KILL`) to let it trade again.

## Running it on a server

- `docker compose up -d --build` from the repo root: restarts unless stopped, keeps state in a volume.
- Railway: New service, Deploy from GitHub repo. `railway.json` at the repo root builds `bot/Dockerfile` with an always-restart policy and one replica. Add a volume at `/data` (state, journal, status, STOP) and a public domain, and set the variables in the repo README's "Go live". Paper mode until `EQX_MODE=live`.
- State, journal and status live under `/data/paper/` or `/data/live/` (`EQX_STATE_PATH=/data/{mode}/state.json` in the image), so flipping to live starts a clean live ledger. The STOP file is `/data/STOP` for both.
- `status.json` is served at `/status` on `PORT` (8080 in the image): state, last step, equity, pairs with both legs, ledger, any action needed, and the desks' public accounts (`accounts`: the Hyperliquid address from `HL_ACCOUNT_ADDRESS`, the Lighter index from `LIGHTER_ACCOUNT_INDEX` and the L1 address Lighter reports for it). Never a key. Point the site's `BOT_STATUS_URL` at it: the site and the fee router find the desks there.
- `ALERT_WEBHOOK_URL` (Discord, Slack, or Telegram's sendMessage with `ALERT_CHAT_ID`) gets errors, the kill switch, unwind retries, `distribution_due`, de-risking, legs closed without a partner, low margin (a venue's notional above 1.2x the target leverage of its equity) and actions needed, each at most once per 15 minutes.

## Hyperliquid collateral

The xyz dex has its own USDC. The bot counts as margin only what it can trade with: USDC on the xyz dex; plus the main perp dex with DEX abstraction on; or the larger of the perp books and spot USDC in unified mode. Bridged SOL lands on spot as USOL; the bot sells it for USDC every hour. Moving that USDC into the xyz dex is a `sendAsset` transfer, which only the account's main wallet can sign. With the agent key the bot logs, alerts and publishes `action_needed` with the amount and the exact move (Portfolio -> Transfer, spot -> xyz). Switch the account to unified mode once and spot USDC is margin with no transfers.

## Keys

Keys are read only from the environment (see `.env.example`). Never commit them.

- `HL_AGENT_KEY`: a Hyperliquid API wallet for your account. It can trade but cannot withdraw or move funds between spot and perp dexes.
- `LIGHTER_API_KEY`: a Lighter API key registered to your account. It can trade, and can withdraw only back to your own address.

Lighter refuses orders from some regions (code 20558), so run the bot from a server in a region Lighter serves.

## Tests

```
cd bot && python -m pytest -q
```

## Elysium edition

`equinox_bot/elysium/` claims $EQX's Montra creator fees into the EquinoxFeeVault, releases them under caps, bridges
them with Relay (HYPE on Elysium to USDC on Hyperliquid, and to USDC on Arbitrum into Lighter), books each filled bridge
as capital (`relay:<request id>` in the journal, once), and burns whatever HYPE reaches the BurnEngine. Every step is a
row in `elysium.sqlite` beside the state file, with its transaction hash and Relay request; live rows are published in
`/status` under `elysium`.

```
python -m equinox_bot elysium status            # the live gate, the vault and engine on chain, the ledger's totals
python -m equinox_bot elysium tick              # one pass (dry run unless LIVE=true and every check passes)
LIVE=true HL_MASTER_KEY=... python -m equinox_bot elysium return 70   # the burn share home, after distribution_due
python -m equinox_bot elysium ack <row id> <note>   # clear an unknown outcome after checking it by hand
```

Dry run by default; caps and the live gate are in `bot/.env.example` and the root README. `tests/test_elysium.py` covers
the quote checks (against recorded live Relay quotes), the ledger, the gate, the caps, reconciliation and the journal;
`tests/test_elysium_fork.py` runs the whole loop on an anvil fork of Elysium (`contracts/rehearse.sh`).
