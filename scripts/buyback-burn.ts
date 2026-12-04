// Buyback & burn by hand: spends the buyback wallet's SOL on $EQX through Jupiter, then burns every $EQX it holds.
// The same code runs every hour on Vercel (api/cron/buyback.ts); this is for running it from your machine.
//
//   npm run buyback                    # dry run: quotes and simulates each clip, sends nothing
//   LIVE=1 npm run buyback             # swaps and burns for real
//
// Env (your machine or a server):
//   BUYBACK_KEY           the buyback wallet's secret key: base58, or a JSON byte array as solana-keygen writes it
//   SOLANA_RPC            a keyed RPC (Helius etc.); the public one works but is slow and rate-limited
//   EQX_MINT              optional; the mint is found on chain as the fee wallet's pump.fun coin (needs FEE_KEY, or
//                         the fee wallet in config/treasury.json) and an EQX_MINT that disagrees is refused
//   SPEND_SOL             SOL to spend (default: everything above RESERVE_SOL)
//   RESERVE_SOL           SOL always kept for fees (default 0.02)
//   SLIPPAGE_BPS          max slippage on each swap (default 100 = 1%)
//   MAX_PRICE_IMPACT_PCT  skip a clip whose quote moves the price more than this (default 1)
//   CLIP_SOL              spend at most this much SOL per swap (default 0.5)
//   CLIP_DELAY_S          seconds between clips (default 20)
//
// The buyback wallet is BUYBACK_KEY's; if config/treasury.json names a buyback address too, the two must match.
import { Connection } from "@solana/web3.js";
import { fileURLToPath } from "node:url";
import { parseKey } from "../api/_keys.js";
import { buybackAndBurn } from "../api/_buyback.js";
import { resolveSetup, rpcUrl } from "../api/_setup.js";
import { memoryStore } from "../api/_store.js";

export { parseKey } from "../api/_keys.js";
export { clips, impactTooHigh, spendable } from "../api/_buyback.js";

export async function main(env = process.env) {
  const s = await resolveSetup(env, { fetch, store: memoryStore() });
  const blocking = s.issues.filter((i) => i.scope === "buyback" || i.scope === "mint");
  if (blocking.length) throw new Error(blocking.map((i) => i.message).join("; "));
  const wallet = parseKey(env.BUYBACK_KEY || "", "BUYBACK_KEY");
  if (!s.keys.buyback) throw new Error("BUYBACK_KEY isn't the buyback wallet");
  if (!s.mint) throw new Error("No $EQX mint yet: launch it on pump.fun from the fee wallet (or set EQX_MINT)");
  const live = env.LIVE === "1";
  const log = (event: string, kw: object = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), event, live, ...kw }));
  if (!s.mintOnChain) log("mint-not-verified", { mint: s.mint, note: "using EQX_MINT / token.mint; the fee wallet's launch wasn't found on chain" });
  await buybackAndBurn({ conn: new Connection(rpcUrl(env), "confirmed"), wallet, mint: s.mint, live, env, log });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(JSON.stringify({ event: "error", error: String(e?.message ?? e) })); process.exit(1); });
}
