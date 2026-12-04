import { loadTreasury } from "./_treasury.js";
import { rpcUrl, setup } from "./_setup.js";

/** Every Equinox wallet, live. SOLANA_RPC (server-side only) should be a keyed RPC such as Helius.
 *  BOT_STATUS_URL (optional) is the desk bot's status endpoint: its heartbeat, its deposit ledger and its desk
 *  accounts. Addresses come from api/_setup.ts; no key ever reaches this response, only public addresses. */
export async function treasury() {
  const s = await setup();
  const t = await loadTreasury(s.cfg, fetch, rpcUrl(process.env), Date.now(), process.env.BOT_STATUS_URL || undefined);
  return { ...t, setup: { launched: !!s.mint, issues: s.issues.map((i) => i.message), notes: s.notes } };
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
