import cfg from "../config/treasury.json" with { type: "json" };
import { loadTreasury, type TreasuryConfig } from "./_treasury.js";

/** Every Equinox wallet, live. SOLANA_RPC (server-side only) should be a keyed RPC such as Helius.
 *  BOT_STATUS_URL (optional) is the desk bot's status endpoint: its heartbeat and its deposit ledger. */
export function treasury() {
  return loadTreasury(cfg as TreasuryConfig, fetch, process.env.SOLANA_RPC || "https://api.mainnet-beta.solana.com", Date.now(), process.env.BOT_STATUS_URL || undefined);
}

export default async function handler(_req: any, res: any) {
  try {
    const data = await treasury();
    res.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate=300");
    res.status(200).json(data);
  } catch (e: any) {
    res.status(502).json({ error: `Wallet data is unavailable right now (${e.message}).` });
  }
}
