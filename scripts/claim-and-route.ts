// Claim & route by hand: claims $EQX's pump.fun creator fees into the fee wallet, then sends them to the desks.
// The same code runs every hour on Vercel (api/cron/route.ts); this is for running it from your machine.
//
//   npm run route                    # dry run: simulates the claim and the swaps, shows the plan, sends nothing
//   LIVE=1 npm run route             # claims, then routes for real
//
// Desk deposit addresses are found the way the site finds them (api/_setup.ts): Hyperliquid's from Unit, for the
// desk account the bot publishes (BOT_STATUS_URL) or HL_ACCOUNT_ADDRESS; Lighter's from LIGHTER_SOLANA_DEPOSIT.
// Without a Lighter address everything goes to Hyperliquid.
//
// The bot picks up every confirmed deposit from the site's /api/deposits (read from chain). Each one is also
// appended to EQX_JOURNAL_PATH (default bot/journal.jsonl), keyed by its signature, so it counts once either way.
//
// Env (your machine or a server):
//   FEE_KEY              the fee wallet's secret key (base58 or JSON byte array)
//   SOLANA_RPC           a keyed RPC (Helius etc.)
//   BOT_STATUS_URL       the bot's /status (its desk accounts), or HL_ACCOUNT_ADDRESS
//   LIGHTER_SOLANA_DEPOSIT  Lighter's Solana USDC deposit address (optional)
//   RESERVE_SOL          SOL kept in the fee wallet for fees (default 0.05)
//   MIN_SEND_SOL         don't route less than this in total (default 0.5)
//   HL_MIN_DEPOSIT_SOL   Unit's minimum SOL deposit to Hyperliquid (default 0.2)
//   SKIP_CLAIM=1         route what's already in the wallet without claiming
//   EQX_JOURNAL_PATH     where to record confirmed deposits for a bot on this machine
import { Connection } from "@solana/web3.js";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseKey } from "../api/_keys.js";
import { claimAndRoute, journalLine, type Deposit, type Desk } from "../api/_route.js";
import { resolveSetup, rpcUrl } from "../api/_setup.js";
import { memoryStore } from "../api/_store.js";

export { belowMinimum, journalLine, plan, type Deposit, type Desk } from "../api/_route.js";

export async function main(env = process.env) {
  const s = await resolveSetup(env, { fetch, store: memoryStore() });
  const live = env.LIVE === "1";
  const log = (event: string, kw: object = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), event, live, ...kw }));
  const blocking = s.issues.filter((i) => i.scope === "fees" || i.scope.startsWith("desk-"));
  if (blocking.length) throw new Error(blocking.map((i) => i.message).join("; "));
  const wallet = parseKey(env.FEE_KEY || "", "FEE_KEY");
  if (!s.keys.fee) throw new Error("FEE_KEY isn't the fee wallet");
  for (const n of s.notes) log("note", { note: n });
  const journal = env.EQX_JOURNAL_PATH || fileURLToPath(new URL("../bot/journal.jsonl", import.meta.url));
  const record = (d: Deposit) => {
    try {
      mkdirSync(dirname(journal), { recursive: true });
      appendFileSync(journal, journalLine(d));
      log("recorded", { journal, ...d });
    } catch (e: any) {
      log("record-failed", { error: String(e?.message ?? e), ...d, note: "the bot still books it from /api/deposits" });
    }
  };
  const desks = s.cfg.wallets.filter((w) => w.role === "strategy") as Desk[];
  const r = await claimAndRoute({ conn: new Connection(rpcUrl(env), "confirmed"), wallet, desks, live, env, log, record });
  if (r.failedLegs) throw new Error(`${r.failedLegs} leg(s) failed; confirmed legs above are recorded`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(JSON.stringify({ event: "error", error: String(e?.message ?? e) })); process.exit(1); });
}
