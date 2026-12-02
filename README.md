# Equinox

**Market-neutral yield on Elysium.** Deposit USDC, get EQS vault shares at NAV. The strategy trades stock, commodity, index and FX perps on both sides at once across perp DEXes (Hyperliquid's HIP-3 markets and Lighter) and keeps the gaps between them. No price bet. No fees.

## Three engines

1. **Funding gap**: the same market pays different funding on two venues. Short the high side, long the low side, collect the difference hourly.
2. **Price gap**: sell the venue trading rich, buy the one trading cheap, close both when they meet.
3. **Rewards**: points and rewards the vault earns go to depositors, split by share.

## What's here

| Path | What |
|---|---|
| `contracts/src/EquinoxVault.sol` | The vault on Elysium: USDC in, EQS out at NAV; instant redemptions from a 10% cash buffer, a queue when it's empty; the strategy wallet can only send USDC to custody and report value (max 1% move, once an hour); custody changes take 2 days; no fees, no withdraw path. 12 tests. |
| `api/_opps.ts`, `api/opportunities.ts` | Live opportunity engine: matches every Hyperliquid xyz RWA perp to Lighter and computes the funding gap (per year), price gap (bp) and depth. Vercel function, cached 60s. |
| `src/` | The site (React + Vite + viem): landing page with live APY/TVL from the vault and the live spread board, and the app (deposit, redeem, queue). |

## Run

```bash
npm install && (cd contracts && npm install)
npm test                 # opportunity engine
npm run contracts:test   # vault
npm run dev              # site on :4620, with /api/opportunities
```

## Deploy

1. Vault (key from env only, never committed):
   `cd contracts && DEPLOYER_KEY=0x... USDC=<Elysium USDC> STRATEGIST=<strategy wallet> CUSTODY=<bridge/deposit address> CAP_USDC=50000 npx hardhat run scripts/deploy.cjs --network elysium --config hardhat.config.cjs`
2. Put the printed `VITE_VAULT_ADDRESS` and `VITE_VAULT_BLOCK` in Vercel and deploy.

## Still to build

The trading engine that runs the positions on Hyperliquid and Lighter, returns capital and reports NAV. The venue connectors in the `perpbot` repo are the starting point.

Perps carry risk: venues can fail and gaps can close against you. Unaudited.
