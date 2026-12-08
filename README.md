# Equinox ($EQX), the Elysium edition

**Every trade funds the desk.** $EQX launches on **Montra** (Elysium, Kinetiq's Hyperliquid L2). Its creator fees fund a
funding-arbitrage desk on Hyperliquid and Lighter. Desk profit splits **70% buy-and-burn $EQX on Elysium, 30% compounds**.
Every wallet is public on the site.

> **Editions.** `main` is the original pump.fun edition (Solana). This branch, `elysium`, is the Elysium edition. The
> desk bot is shared and runs either one (`EQX_CHAIN=elysium`, the default here, or `EQX_CHAIN=solana`). The Solana
> modules in `api/` and `scripts/` are still here and still tested, but on this branch nothing schedules them and the
> site shows the Elysium edition only.

```
 $EQX trade on Montra ──creator fee (HYPE)──▶ EquinoxFeeVault (Elysium; the only recipient, locked at launch)
                                                │ operator release: ≤ cap per run, once per cooldown, only to the bridge wallet
                                                ▼
                                       bridge wallet ──Relay──┬─▶ USDC on Hyperliquid ─▶ Desk A ┐ short the venue paying more
                                                              └─▶ USDC on Arbitrum ─▶ Lighter ─▶ Desk B ┘ funding, long the other
                                                                                                     │
         0x…dEaD ◀── buys $EQX in its Montra v4 pool ◀── BurnEngine ◀── HYPE ◀──Relay── 70% of profit ┘   30% compounds
```

## Trust model, plainly

| Where | What enforces it |
|---|---|
| **Fee route** | The vault launches $EQX with itself as Montra's only fee recipient. Montra's hook lets only the recipient move that slot, and the vault has no function that does. Fork-tested. |
| **Vault → desk** | Only the operator can release, only to the named bridge wallet, at most `maxReleasePerRun` per `releaseCooldown` (on chain), plus the pipeline's per-run and per-day caps. If the operator releases nothing for `staleAfter` (7 days by default), anyone can push the balance into the BurnEngine. Nobody can take it. |
| **Desk (Hyperliquid, Lighter)** | **Operator-custodied.** Elysium can't reach HyperCore or Lighter from a contract (no precompiles, no CoreWriter), so no contract can hold or verify the desk. The bot's keys trade and can't withdraw; the main keys stay offline; every account is public. |
| **Profit → burn** | The 70% return is a deliberate operator step, capped, logged with its Relay request. On Elysium the BurnEngine has no withdraw, no sweep, no upgrade: its HYPE can only buy $EQX and send it to `0x…dEaD`, with the operator's min-out, a per-run cap and a cooldown. If the operator goes silent for a day, anyone can run a burn of a tenth of the cap. |

## What's here

| Path | What |
|---|---|
| `contracts/src/EquinoxFeeVault.sol` | Satburn's vault pattern for one coin: launch/enlist with the fee route forced to the vault, `claim` (anyone), capped `release` to the bridge wallet (operator), `fallbackBurn` (anyone, when stale). |
| `contracts/src/BurnEngine.sol` | Satburn's BurnEngine narrowed to $EQX, bound once by the vault (its address is predicted at deploy). Accepts plain HYPE transfers. |
| `contracts/test/EquinoxElysium.fork.t.sol` | 13 fork tests on live Elysium: the real Montra factory and hook, the real Uniswap v4 PoolManager, real trades and fees, and the enlist path with a real graduated coin (HERMES). |
| `contracts/script/Deploy.s.sol`, `Launch.s.sol` | Deploy both contracts (wired to each other, no admin step), then launch $EQX through the vault. Sign with a Foundry keystore or hardware wallet; no key in the repo. |
| `contracts/rehearse.sh` | The whole loop on an anvil fork of Elysium with no real key: deploy, launch, real Montra fees, then the bot's pipeline (claim, release, real Relay quotes whose deposits execute on the fork, capital booked, a profit return, a real buy-and-burn). |
| `bot/equinox_bot/elysium/` | The money loop. `relay.py` (Satburn's Relay module ported to Python, plus the Arbitrum leg to Lighter), `chain.py` (JSON-RPC, eth_abi, eth_account), `ledger.py` (SQLite step ledger), `pipeline.py` (claim → release → bridge → credit → return → burn-fund → burn), `cli.py`. |
| `bot/` (rest) | The desk: pairs trades across Hyperliquid and Lighter, keeps them hedged, keeps the 70/30 profit ledger (`profit.py`). Unchanged, apart from booking Elysium bridges as capital and returns as distributions. |
| `api/_elysium.ts`, `api/elysium.ts` | The site's Elysium data: vault and engine state, $EQX on Montra and at the dead address, every `Burned` event with explorer links, the bot's public ledger (Relay links), and the desks. |
| `src/` | The site (React + Vite): `App.tsx` and `Docs.tsx` (`/#/docs`). Photography in `public/photos/`, credited below. |
| `config/elysium.json` | Public addresses (fill in after deploy: `feeVault`, `burnEngine`, `deployBlock`; `token` is read from the vault) and the route shares (50/50). |
| `brand/` | The launch kit: `equinox-trailer.mp4`, `x-banner.png`, `x-avatar.png`, `og.png`, `X.md`. `node brand/render.cjs` re-renders it from `snapshot.json`. |

## The pipeline (dry run by default)

`python -m equinox_bot elysium tick` runs one pass; the running bot does it every `ELY_EVERY_SECONDS` (3600).

1. **Reconcile** any Relay transfer in flight. While one is pending nothing else moves. A filled bridge is booked as desk capital (journal `deposit`, id `relay:<request>`), once.
2. **Claim** the vault's Montra fees (when at least `ELY_MIN_CLAIM_HYPE`).
3. **Release and bridge**: `min(desk balance, vault cap, ELY_MAX_RELEASE_HYPE_PER_RUN, what's left of ELY_MAX_BRIDGE_HYPE_PER_DAY)`, only after the vault's cooldown and above `ELY_MIN_BRIDGE_USD`. Split by route share; without `LIGHTER_ARBITRUM_DEPOSIT`, 100% to Hyperliquid. Each Relay quote is checked (chains, currencies, exact amount, sender, recipient, impact, one deposit tx to a known Relay contract, exact value) before anything is signed. HYPE released but not bridged (or refunded) is re-bridged before any new release.
4. **Burn** whatever HYPE is in the engine: `minOut` = eth_call simulation × (1 − `ELY_BURN_SLIPPAGE_BPS`), within `ELY_MAX_BURN_HYPE_PER_RUN`/`_PER_DAY`.

**Profit home** (manual, by design): when the bot alerts `distribution_due`, move the burn share to the Hyperliquid desk's main perps balance (Lighter's share goes over Arbitrum first), then in a shell on the bot's server:

```bash
LIVE=true HL_MASTER_KEY=<desk main key, this shell only> python -m equinox_bot elysium return <usd>
```

It checks the profit ledger (no more than the burn share of booked profit), the caps (`ELY_MAX_RETURN_USD_PER_RUN`, `_PER_DAY`), quotes and checks Relay, signs the nonce mapping and the HyperCore `sendAsset`, and books the distribution. The next tick funds the BurnEngine with exactly what arrived and burns. Without `LIVE=true` and the key it's a dry run that prints the checked quote.

**Live gate.** Real transactions need `LIVE=true` *and*: `ELY_OPERATOR_KEY` / `ELY_BRIDGE_KEY` matching the vault's and engine's operator and the vault's bridge, `RELAY_API_KEY` (Relay's `/quote/v3`), `HL_ACCOUNT_ADDRESS`, chain id 99901, $EQX bound, and the desk in `EQX_MODE=live`. Anything else plans, quotes and simulates and writes dry-run rows. An outcome the bot can't confirm stops all money movement until `elysium ack <row id> <note>`.

## Go live, in order

1. **Wallets.** Operator and bridge wallets (two fresh EVM keys, a little HYPE each for gas), an owner (hardware wallet or keystore), a Hyperliquid account with an API (agent) wallet, a Lighter account with an API key. Copy Lighter's Arbitrum USDC deposit address from its app (Deposit, Arbitrum One, USDC).
2. **Deploy** (from `contracts/`, after `./setup.sh`):
   `EQX_OWNER=… EQX_OPERATOR=… EQX_BRIDGE=… forge script script/Deploy.s.sol --rpc-url elysium --broadcast --account <owner keystore> --sender <owner>`.
   Put the printed `feeVault`, `burnEngine` and `deployBlock` in `config/elysium.json`. Optionally rehearse first: `contracts/rehearse.sh`.
3. **Launch $EQX through the vault** (owner): `EQX_VAULT=<vault> EQX_LOGO=… EQX_X=… EQX_SITE=… EQX_FIRST_BUY=<wei> forge script script/Launch.s.sol --rpc-url elysium --broadcast --account <owner keystore> --sender <owner>`. It asserts the fee route is locked to the vault. Montra config 2: 3% total fee, HYPE quote.
4. **Bot (Railway).** As before (`railway.json`, volume at `/data`), plus: `ELY_OPERATOR_KEY`, `ELY_BRIDGE_KEY`, `RELAY_API_KEY`, `HL_ACCOUNT_ADDRESS`, `LIGHTER_ARBITRUM_DEPOSIT`, and the desk keys (`HL_AGENT_KEY`, `LIGHTER_API_KEY`, `LIGHTER_ACCOUNT_INDEX`). Leave `LIVE` unset and `EQX_MODE` paper; read a few dry-run ticks in the log (`elysium status` shows the gate and the chain). Then `EQX_MODE=live`, then `LIVE=true`. See `bot/.env.example` for every cap.
5. **Site (Vercel).** `BOT_STATUS_URL=https://<bot>/status`, optionally `ELY_FROM_BLOCK` and `ELY_RPC_URL`. No key goes on the site.
6. **Announce** with `brand/` (refresh `snapshot.json` and re-render first).

## Run and test

```bash
npm install && npm test && npm run dev       # site on :4620 with the /api routes (vitest: 61 tests)
pip install -r bot/requirements.txt && (cd bot && python -m pytest -q)   # 107 passed, 1 skipped (the fork test)
(cd contracts && ./setup.sh && forge test)    # 13 fork tests on live Elysium (needs network)
contracts/rehearse.sh                         # the pipeline end to end on an anvil fork (runs the skipped test)
KEEP=1 contracts/rehearse.sh                  # ...and keep the fork up: it prints the env for a populated local site
```

On a fork, `rehearse.sh` holds block time next to the fork block and shims Arbitrum's ArbSys precompile (`0x64`), because
Elysium's price feeds don't update on a fork and some DEX hooks on Relay's routes call `arbBlockNumber`. Mainnet needs neither.

## Keys (never in the repo, never in the browser)

| Key | Where | Can do |
|---|---|---|
| `ELY_OPERATOR_KEY` | bot server | claim, release (capped, only to the bridge wallet), burn (capped, min-out). Can't withdraw from either contract. |
| `ELY_BRIDGE_KEY` | bot server | send released HYPE through Relay; fund the BurnEngine with returned HYPE |
| `HL_AGENT_KEY` | bot server | trade Desk A. Can't withdraw or transfer. |
| `LIGHTER_API_KEY` | bot server | trade Desk B; withdraws only to its own address |
| `HL_MASTER_KEY` | one shell, one command | the profit return. Never a server variable. |
| owner | offline | name the operator and the bridge wallet; nothing else |

## Photography

From Unsplash, under the Unsplash License: hero, BehindTheTmuna ("Sunset over the calm sea"); day, Samuel Yongbo Kwon;
night, Patrick Schöpflin; blue hour, Tyler Lastovich. Credited on the site where each appears and in the footer.

## Risks

Funding gaps close and flip; a venue or a bridge can fail, halt or mis-price; a leg can fill without its hedge; the desk
can lose money, and it is operator-custodied. Burns depend on profit, and there may be none. $EQX is a memecoin, not an
investment, and nothing here promises returns. Unaudited.
