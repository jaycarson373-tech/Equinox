import { loadBurns } from "./_treasury.js";
import { rpcUrl, setup } from "./_setup.js";

/** Every $EQX burn by the buyback wallet, read from chain. Cached like the claim history. */
export async function burns() {
  return loadBurns((await setup()).cfg, fetch, rpcUrl(process.env));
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
