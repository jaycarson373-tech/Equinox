# Equinox on X

**Handle ideas:** @equinoxdesk · @eqx_ely · @equinox_eqx
**Name:** Equinox
**Bio (149 characters):** Every $EQX trade funds a market-neutral desk on Hyperliquid and Lighter. 70% of its profit buys $EQX on Elysium and burns it. Every wallet is public.
**Location:** Montra × Elysium · **Link:** the site
**Avatar:** `x-avatar.png` · **Header:** `x-banner.png` · **Link preview:** `og.png` (also `public/og.png`) · **Pinned video:** `equinox-trailer.mp4`

Numbers below come from `snapshot.json`: live public data captured 2026-12-08 00:58 UTC (Hyperliquid xyz and Lighter funding, HYPE at $57.39). Re-run `node brand/render.cjs` after refreshing it to update the trailer. Anything not from the snapshot or from chain is marked *illustrative*.

## Pinned thread

1/ Equinox is a memecoin with a job. Every $EQX trade on Montra pays a creator fee. 100% of it funds a market-neutral desk. 70% of the desk's profit buys $EQX on Elysium and burns it. 🧵 [attach trailer]

2/ The fee route is locked at launch. $EQX launches through a fee vault on Elysium that sets itself as Montra's only fee recipient. The vault has no function to change that, and it can only release fees to one bridge wallet, capped per run, once an hour.

3/ The desk trades funding, not direction. Same market on Hyperliquid and Lighter, short where funding is high, long where it's low, same size. Price moves cancel. At 00:58 UTC on Dec 8, Brent oil paid an 87.7%/yr gap between the two venues, before costs. Gaps move every hour.

4/ Fees cross with Relay: HYPE on Elysium to USDC on Hyperliquid (Desk A) and to USDC on Arbitrum into Lighter (Desk B). The 70% comes home the same way and lands in the burn engine, which can only buy $EQX on Montra and send it to 0x…dEaD. No withdraw function.

5/ What isn't on chain: Elysium can't reach HyperCore or Lighter from a contract, so the desk accounts are held by the operator. Trading keys can't withdraw, main keys are offline, every address is on the site. We'd rather say that than pretend.

6/ Everything is public: the vault, the engine, both desks, every bridge with its Relay link, every burn with its Elysium tx. Unaudited. A memecoin, not an investment. [site link]

## Launch-day posts

- **Launch:** "$EQX is live on Montra. Fee vault: [address]. Burn engine: [address]. Both on the site, both on the explorer. The fee route can't be moved."
- **Live board** (any time, screenshot the site's spreads table, never retype it): "What the desk sees right now: [top gap] on [market], short [venue], long [venue]. Gross, before costs. [screenshot]"
- **First bridge:** "First fees bridged: [x] HYPE → [y] USDC on Hyperliquid. Relay: [link]. Release tx: [link]." (numbers from the ledger row)
- **Burn receipt:** "Burn #[n]: [x] HYPE → [y] $EQX → 0x…dEaD. [Elysium tx]" (numbers from the Burned event)
- **Weekly:** "Week [n]: fees collected [x] HYPE · desk P&L [y] · burned [z] $EQX. Every figure links to chain." (from the site's figures band)

*Illustrative format only, not a result:* "Burn #1: 12.4 HYPE → 1.2M $EQX → 0x…dEaD."

## Rules

- Post only numbers you can link: an Elysium tx, a Relay request, a desk address, or a screenshot of the live site with its timestamp.
- Label anything illustrative as illustrative.
- Never promise returns. Funding gaps close and flip; there may be no profit to burn.
- Say "operator-custodied" when talking about the desk. It's true.
