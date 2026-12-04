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
| `config/treasury.json` | **The one file to edit.** Token mint, profit split, and every wallet: fee wallet, buyback wallet, Desk A (Hyperliquid), Desk B (Lighter), Desks C and D (planned). Empty addresses show as "setting up" on the site. |
| `api/treasury.ts` | Live balances: SOL/USDC/$EQX of the Solana wallets, desk equity, open legs and funding from Hyperliquid and Lighter, $EQX burned (from the mint's supply), price from Jupiter. Cached 60s. |
| `api/claims.ts` | Total fees claimed: all SOL that flowed into the fee wallet, plus `claimedBeforeTrackingSol`. Cached 10 min. |
| `api/history.ts` | Desk P&L over time, from Hyperliquid's `portfolio` and Lighter's daily P&L. Cached 1 h. |
| `api/burns.ts` | Every burn of the $EQX mint by the buyback wallet, read from chain, with Solscan links. Cached 10 min. |
| `api/opportunities.ts` | The live spread board: every Hyperliquid xyz perp matched to Lighter, with funding gap, price gap and depth. |
| `src/` | The site (React + Vite). `src/Docs.tsx` is the docs page at `/#/docs`; its desk rules mirror the defaults in `bot/equinox_bot/config.py`, so update both together. |
| `bot/` | The desk: pairs trades across Hyperliquid and Lighter, keeps them hedged, and tracks profit and the 70/30 split. Paper mode by default. |
| `scripts/claim-and-route.ts` | Claims the pump.fun creator fees (through PumpPortal) and sends them to the desks: SOL to Hyperliquid's Solana deposit address, USDC to Lighter's. Records each confirmed deposit in the bot's journal. Dry run by default. |
| `scripts/buyback-burn.ts` | Buyback & burn: swaps the buyback wallet's SOL for $EQX on Jupiter in clips, then burns every $EQX it holds. Dry run by default. |
| `scripts/solana.ts` | Checks every PumpPortal and Jupiter transaction before signing (only our wallet signs, only expected programs, a simulation that spends no more than planned) and confirms it for real. |
| `docker-compose.yml`, `railway.json` | Run the bot with a restart policy and a persistent volume for its state. |

## Run

```bash
npm install
npm test            # treasury, claims, burns, history, transaction checks, buyback and spread-board tests
npm run dev         # site on :4620 with the /api routes
pip install -r bot/requirements.txt && (cd bot && python -m pytest -q)
```

## Go live, in order

1. **Create the wallets.** A fee wallet and a buyback wallet on Solana; a Hyperliquid account and a Lighter account for the desks.
2. **Launch $EQX on pump.fun from the fee wallet**, so it's the creator and pump.fun pays the creator fee to it. pump.fun sets that fee, not us: about 0.30% of volume on the bonding curve, and after graduation a rate that starts near 0.95% and falls toward 0.05% as market cap grows. Check pump.fun's current fee page before launch. Put the mint in `token.mint`.
3. **Get each desk's Solana deposit address** and put it in `solanaDeposit`:
   - Hyperliquid: Deposit → SOL. SOL sent there lands as USOL on spot; the bot sells it for USDC and moves it to perps.
   - Lighter: Deposit → Solana → USDC (its universal deposit address; minimum 5 USDC).
   `routeShare` splits the fees between them (50/50 by default).
4. **Paste the public addresses** into `config/treasury.json`: `fees`, `buyback`, `desk-hl` (Hyperliquid address), `desk-lighter` (Lighter L1 address or account index). Set each desk's `depositedUsd` to what you funded it with by hand (routed fees are recorded separately, below). The bot starts its capital from these.
5. **Route fees**: `FEE_KEY=... npm run route` simulates the claim and the swaps and shows the plan; `LIVE=1` claims and sends. Each confirmed deposit is written to the bot's journal (`EQX_JOURNAL_PATH`, keyed by transaction signature, so it counts once). If the router runs somewhere other than the bot, run the `deposit ... --id <signature>` line it prints on the bot's server. Run it on a schedule (e.g. daily cron) once you trust it.
6. **Run the desk** on a server (not Vercel): `docker compose up -d --build`, or Railway with `railway.json` and a volume mounted at `/data`. Paper first, then `EQX_MODE=live`. See `bot/README.md`.
7. **Deploy the site** on Vercel with `SOLANA_RPC` (a keyed RPC such as Helius) and `BOT_STATUS_URL` (the bot's `/status`) set server-side. Without `BOT_STATUS_URL` the site's P&L uses `depositedUsd`, which then has to include routed fees.
8. **Distribute profit** when the bot logs `distribution_due`: withdraw `to_burn_usd` from the desks to the buyback wallet as SOL (main wallet), then `python -m equinox_bot distribute <usd withdrawn>`, then `LIVE=1 npm run buyback`. Withdraw first: booking takes the amount sent and keeps the 30% as capital. The 30% stays on the desks.

**Rebalancing between desks** goes over Arbitrum USDC: Hyperliquid withdraws USDC to Arbitrum, and Lighter takes Arbitrum USDC
(and the other way round). Do it from the venues' apps when one desk runs low on margin.

## Keys (never in the repo, never in the site)

| Key | Where | Can do |
|---|---|---|
| `HL_AGENT_KEY` | bot server | trade the Hyperliquid desk (including selling bridged USOL), **not withdraw or transfer**. Moving USDC from spot to the xyz dex needs the main wallet; the bot alerts "action needed" with the amount. Setting the account to unified mode once removes that step. |
| `LIGHTER_API_KEY` | bot server | trade the Lighter desk, withdraw only back to its own address |
| `FEE_KEY` | wherever you run `npm run route` | claim fees and send them on. The script refuses any key that isn't the configured fee wallet |
| `BUYBACK_KEY` | wherever you run `npm run buyback` | spend the buyback wallet. The script refuses any key that isn't the configured buyback address |
| `SOLANA_RPC` | Vercel (server-side) | read-only RPC access |

The desks' main keys stay with you, offline. Withdrawing from a desk is a deliberate,
manual step: that's what stops a leaked bot key from draining anything.

## Risks

Funding gaps close and flip; a venue can fail, halt or mis-price; a leg can fill without its hedge; the
desk can lose money. Burns depend on profit, and there may be none. $EQX is a memecoin, not an investment, and
nothing here is a promise of returns. Unaudited.
