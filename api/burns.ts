import cfg from "../config/treasury.json" with { type: "json" };
import { loadBurns, type TreasuryConfig } from "./_treasury.js";

/** Every $EQX burn by the buyback wallet, read from chain. Cached like the claim history. */
export function burns() {
  return loadBurns(cfg as TreasuryConfig, fetch, process.env.SOLANA_RPC || "https://api.mainnet-beta.solana.com");
}

export default async function handler(_req: any, res: any) {
  try {
    const data = await burns();
    res.setHeader("Cache-Control", "s-maxage=600, stale-while-revalidate=3600");
    res.status(200).json(data);
  } catch (e: any) {
    res.status(502).json({ error: `Burn history is unavailable right now (${e.message}).` });
  }
}
