# Equinox ($EQX)

**Every trade funds a market-neutral desk.** $EQX trades on Solana with a 1% fee. The fees fund a
funding-arbitrage desk on Hyperliquid and Lighter (two more venues to come). Desk profit is split:
**70% buys back and burns $EQX, 30% compounds** on the desks. Every wallet is public and shown live on the site.

```
 $EQX trade ──1%──▶ Fee wallet (SOL) ──▶ Desks: Hyperliquid + Lighter (+ Drift, Aster later)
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
| `api/opportunities.ts` | The live spread board: every Hyperliquid xyz perp matched to Lighter, with funding gap, price gap and depth. |
| `src/` | The site (React + Vite). |
| `bot/` | The desk: pairs trades across Hyperliquid and Lighter, keeps them hedged, and tracks profit and the 70/30 split. Paper mode by default. |
| `scripts/buyback-burn.ts` | Buyback & burn: swaps the buyback wallet's SOL for $EQX on Jupiter, then burns every $EQX it holds. Dry run by default. |

## Run

```bash
npm install
npm test            # treasury, claims, buyback and spread-board tests
npm run dev         # site on :4620 with the /api routes
pip install -r bot/requirements.txt && (cd bot && python -m pytest -q)
```

## Go live, in order

1. **Launch $EQX on Solana** on a launchpad that pays the creator a 1% trading fee, with the **fee wallet** as the creator/fee receiver. Put the mint in `token.mint`.
2. **Create the wallets** and paste their public addresses into `config/treasury.json`:
   - `fees`: the fee wallet (Solana).
   - `buyback`: a separate Solana wallet that only buys and burns.
   - `desk-hl`: the Hyperliquid account address. `desk-lighter`: the Lighter account's L1 address (or account index).
   - Set each desk's `depositedUsd` to what you funded it with (default $500 each).
3. **Fund the desks**: claim fees, swap SOL to USDC, deposit to Hyperliquid and Lighter. Record each deposit for the profit ledger: `cd bot && python -m equinox_bot deposit 500 "desk A"`.
4. **Run the desk** on a server (not Vercel): paper first, then `EQX_MODE=live`. See `bot/README.md`.
5. **Deploy the site** on Vercel. Set `SOLANA_RPC` (a keyed RPC such as Helius) as a server-side env var.
6. **Distribute profit** when the bot logs `distribution_due`: withdraw the burn share from the desks to the buyback wallet as SOL, run `LIVE=1 npm run buyback`, then `python -m equinox_bot distribute` to book it. The 30% stays on the desks.

## Keys (never in the repo, never in the site)

| Key | Where | Can do |
|---|---|---|
| `HL_AGENT_KEY` | bot server | trade the Hyperliquid desk, **not withdraw** |
| `LIGHTER_API_KEY` | bot server | trade the Lighter desk, withdraw only back to its own address |
| `BUYBACK_KEY` | wherever you run `npm run buyback` | spend the buyback wallet. The script refuses any key that isn't the configured buyback address |
| `SOLANA_RPC` | Vercel (server-side) | read-only RPC access |

The fee wallet's key and the desks' main keys stay with you, offline. Withdrawing from a desk is a deliberate,
manual step: that's what stops a leaked bot key from draining anything.

## Risks

Funding gaps close and flip; a venue can fail, halt or mis-price; a leg can fill without its hedge; the
desk can lose money. Burns depend on profit, and there may be none. $EQX is a memecoin, not an investment, and
nothing here is a promise of returns. Unaudited.
