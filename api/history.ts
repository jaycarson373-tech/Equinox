import { loadHistory } from "./_treasury.js";
import { setup } from "./_setup.js";

/** Desk P&L over time, from Hyperliquid and Lighter. Changes slowly, so it's cached for an hour. */
export async function history() {
  return loadHistory((await setup()).cfg, fetch);
}

export default async function handler(_req: any, res: any) {
  try {
    const data = await history();
    res.setHeader("Cache-Control", "s-maxage=3600, stale-while-revalidate=86400");
    res.status(200).json(data);
  } catch (e: any) {
    res.status(502).json({ error: `P&L history is unavailable right now (${e.message}).` });
  }
}
