# Equinox ($EQX)

**Every trade funds a market-neutral desk.** $EQX launches on pump.fun. Its creator fees fund a
funding-arbitrage desk on Hyperliquid and Lighter (two more venues to come). Desk profit is split:
**70% buys back and burns $EQX, 30% compounds** on the desks. Every wallet is public and shown live on the site.

```
 $EQX trade ──creator fee──▶ Fee wallet (SOL) ─┬─ SOL ──▶ Hyperliquid desk (Unit deposit → USOL → sold for USDC)
                                               └─ USDC ─▶ Lighter desk (Solana deposit address)
                                              │  short the venue paying more funding,
                                              │  long the other, same size: no price bet
                                              ▼
                                         Desk profit ──70%──▶ Buyback wallet ──▶ buy $EQX ──▶ burn
                                                     └─30%──▶ stays on the desks (compounds)
```

## What's here

| Path | What |
|---|---|
| `config/treasury.json` | Token name, profit split, desk labels and route shares. **No addresses to fill in**: the site and the crons derive them (below). An address or mint set here is an override and must agree with what's derived, or that wallet is flagged and nothing acts on it. |
| `api/_setup.ts` | Fills in every public address: fee and buyback wallets from the public keys of `FEE_KEY` and `BUYBACK_KEY`, the desks' accounts from the bot's `/status`, Hyperliquid's Solana deposit address from Unit (only when two of Unit's three guardians signed it), and the $EQX mint from chain (`api/_mint.ts`: the fee wallet's pump.fun `create`/`create_v2` with symbol EQX, checked against the bonding curve's recorded creator). Cached in Vercel Blob when connected, else in memory. |
| `api/treasury.ts` | Live balances: SOL/USDC/$EQX of the Solana wallets, desk equity, open legs and funding from Hyperliquid and Lighter, $EQX burned (from the mint's supply), price from Jupiter. Cached 60s. |
| `api/claims.ts` | Total fees claimed: all SOL that flowed into the fee wallet, plus `claimedBeforeTrackingSol`. Cached 10 min. |
| `api/history.ts` | Desk P&L over time, from Hyperliquid's `portfolio` and Lighter's daily P&L. Cached 1 h. |
| `api/burns.ts` | Every burn of the $EQX mint by the buyback wallet, read from chain, with Solscan links. Cached 10 min. |
| `api/deposits.ts` | Every transfer from the fee wallet to the desks' deposit addresses, read from chain, keyed by signature. The bot books these as capital, once each. SOL is valued at the open of Hyperliquid's hourly SOL candle it landed in. |
| `api/cron/route.ts` | Hourly at :07. Claims the pump.fun creator fees and sends them on: SOL to Hyperliquid's Unit address, USDC to Lighter's Solana address (no Lighter address: 100% to Hyperliquid). |
| `api/cron/buyback.ts` | Hourly at :37. Spends the buyback wallet's SOL above its reserve on $EQX in clips, then burns every $EQX it holds. |
| `api/_solana.ts`, `api/_route.ts`, `api/_buyback.ts` | The transaction checks (only our wallet signs, only expected programs, a simulation that spends no more than planned, confirmed for real) and the claim, route and buyback logic, shared by the crons and the scripts. |
| `api/opportunities.ts` | The live spread board: every Hyperliquid xyz perp matched to Lighter, with funding gap, price gap and depth. |
| `src/` | The site (React + Vite). It never imports a key or server code. `src/Docs.tsx` is the docs page at `/#/docs`; its desk rules mirror the defaults in `bot/equinox_bot/config.py`, so update both together. |
| `bot/` | The desk: pairs trades across Hyperliquid and Lighter, keeps them hedged, and tracks profit and the 70/30 split. Paper mode by default. |
| `scripts/claim-and-route.ts`, `scripts/buyback-burn.ts` | The same route and buyback from your machine: `npm run route`, `npm run buyback` (dry run unless `LIVE=1`). |
| `railway.json`, `bot/Dockerfile`, `docker-compose.yml` | Run the bot with a restart policy and a persistent volume for its state. |

## Run

```bash
npm install
npm test            # treasury, setup, deposits, crons, keys, transaction checks, buyback and spread-board tests
npm run dev         # site on :4620 with the /api routes
pip install -r bot/requirements.txt && (cd bot && python -m pytest -q)
```

## Go live, in order

1. **Make the wallets.** Two new Solana keypairs (fee wallet, buyback wallet), a Hyperliquid account with an API
   wallet, and a Lighter account with an API key. The desks run on routed fees alone. To seed one, send funds from
   any wallet other than the fee wallet and put the amount in its `depositedUsd` in `config/treasury.json` (0 by default).
2. **Railway (the bot).** New project, Deploy from GitHub repo, this repo. `railway.json` builds `bot/Dockerfile`.
   Add a volume mounted at `/data`, and under Networking generate a public domain. Variables:

   | Variable | Value |
   |---|---|
   | `HL_AGENT_KEY` | the Hyperliquid API wallet's private key (trades, can't withdraw) |
   | `HL_ACCOUNT_ADDRESS` | the Hyperliquid account's public address |
   | `LIGHTER_API_KEY` | the Lighter API key's private key |
   | `LIGHTER_ACCOUNT_INDEX` | the Lighter account index |
   | `LIGHTER_API_KEY_INDEX` | the API key's index (4 if left out) |
   | `EQX_DEPOSITS_URL` | `https://<your site>/api/deposits` |
   | `ALERT_WEBHOOK_URL` | optional: Discord or Slack webhook, or Telegram's sendMessage URL (then also `ALERT_CHAT_ID`) |
   | `EQX_MODE` | leave unset (paper) until you trust it, then `live` |

   The image already sets `PORT`, the state paths under `/data` and paper mode. The bot publishes its public
   accounts at `https://<bot domain>/status`.
3. **Vercel (the site and the hourly jobs).** Settings, Environment Variables, all server-side (never `VITE_`):

   | Variable | Value |
   |---|---|
   | `FEE_KEY` | the fee wallet's secret key (base58 or the JSON byte array from solana-keygen) |
   | `BUYBACK_KEY` | the buyback wallet's secret key |
   | `CRON_SECRET` | a long random string; Vercel sends it to the crons, and they refuse any request without it |
   | `SOLANA_RPC` | a keyed RPC such as Helius |
   | `BOT_STATUS_URL` | `https://<bot domain>/status` |
   | `ALERT_WEBHOOK_URL` | optional: cron errors and failed legs |
   | `LIGHTER_SOLANA_DEPOSIT` | optional: Lighter's Solana USDC deposit address (Lighter app: Deposit, Solana, USDC). Lighter's API only gives deposit addresses for EVM chains, so this one is copied by hand. Without it, all fees go to Hyperliquid. |

   Optionally connect a Blob store (Storage, Blob): it caches the mint and the deposit address and locks the crons.
   Redeploy. The crons are in `vercel.json`. Until launch they answer `"$EQX isn't launched yet"` and do nothing;
   `EQX_PAUSED=1` stops them, `EQX_DRY_RUN=1` makes them simulate. Check `/api/treasury`: both Solana wallets and
   both desks should show their addresses, and `setup.issues` should be empty.
4. **Launch $EQX on pump.fun from the fee wallet, last.** Import the fee wallet into a Solana wallet app and create
   the coin with symbol EQX from it, so it's the creator and pump.fun pays it the creator fee (about 0.30% of volume
   on the bonding curve, then a rate that starts near 0.95% after graduation and falls toward 0.05% as market cap
   grows; check pump.fun's current fee page). Within a minute the site finds the coin on chain and shows it; the next
   route run claims and routes, and the bot books each deposit from `/api/deposits`.

**Distributing profit** (the one manual step, by design). When the bot alerts `distribution_due`, withdraw
`to_burn_usd` from the desks to the buyback wallet as SOL with the desk's main wallet (Hyperliquid app: swap USDC
to SOL on spot, then Withdraw, SOL, to the buyback address; the alert names it). Then book it with one command on
the bot (Railway: `railway ssh`, or the service's shell):

```bash
python -m equinox_bot distribute <usd withdrawn>
```

The buyback cron buys $EQX with that SOL within the hour and burns it. The 30% stays on the desks as capital.
The main key never goes on Railway or Vercel: agent keys can't withdraw, and that's what stops a leaked bot key
from draining anything.

**Rebalancing between desks** goes over Arbitrum USDC: Hyperliquid withdraws USDC to Arbitrum, and Lighter takes Arbitrum USDC
(and the other way round). Do it from the venues' apps when one desk runs low on margin.

## Keys (never in the repo, never in the browser)

| Key | Where | Can do |
|---|---|---|
| `HL_AGENT_KEY` | Railway | trade the Hyperliquid desk (including selling bridged USOL), **not withdraw or transfer**. Moving USDC from spot to the xyz dex needs the main wallet; the bot alerts "action needed" with the amount. Setting the account to unified mode once removes that step. |
| `LIGHTER_API_KEY` | Railway | trade the Lighter desk, withdraw only back to its own address |
| `FEE_KEY` | Vercel (server-only env) | claim fees and send them to the desks' deposit addresses, from the hourly cron. Only its public address leaves the server. |
| `BUYBACK_KEY` | Vercel (server-only env) | spend the buyback wallet on $EQX and burn it, from the hourly cron |
| `CRON_SECRET` | Vercel | lets Vercel's scheduler run the crons; nothing else can |
| `SOLANA_RPC` | Vercel | read and send through your RPC |

The desks' main keys stay with you, offline. Withdrawing from a desk is a deliberate, manual step.

## Risks

Funding gaps close and flip; a venue can fail, halt or mis-price; a leg can fill without its hedge; the
desk can lose money. Burns depend on profit, and there may be none. $EQX is a memecoin, not an investment, and
nothing here is a promise of returns. Unaudited.
