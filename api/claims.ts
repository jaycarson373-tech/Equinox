import { loadClaims } from "./_treasury.js";
import { rpcUrl, setup } from "./_setup.js";

/** Total fees claimed into the fee wallet. Cached longer than balances: it reads the wallet's history. */
export async function claims() {
  return loadClaims((await setup()).cfg, fetch, rpcUrl(process.env));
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
