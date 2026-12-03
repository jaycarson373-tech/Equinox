import cfg from "../config/treasury.json" with { type: "json" };
import { loadClaims, type TreasuryConfig } from "./_treasury.js";

/** Total fees claimed into the fee wallet. Cached longer than balances: it reads the wallet's history. */
export function claims() {
  return loadClaims(cfg as TreasuryConfig, fetch, process.env.SOLANA_RPC || "https://api.mainnet-beta.solana.com");
}

export default async function handler(_req: any, res: any) {
  try {
    const data = await claims();
    res.setHeader("Cache-Control", "s-maxage=600, stale-while-revalidate=3600");
    res.status(200).json(data);
  } catch (e: any) {
    res.status(502).json({ error: `Claim history is unavailable right now (${e.message}).` });
  }
}
