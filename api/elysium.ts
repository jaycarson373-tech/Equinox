import { loadElysium } from "./_elysium.js";
import { loadTreasury, type TreasuryConfig } from "./_treasury.js";
import { setup } from "./_setup.js";

/** The Elysium edition in one answer: the FeeVault and BurnEngine on Elysium, $EQX on Montra, every burn, the
 *  pipeline's ledger (from the bot's /status), and the desks on Hyperliquid and Lighter. Public data only. */
export async function elysium() {
  const env = process.env;
  const s = await setup();
  const desksOnly: TreasuryConfig = { ...s.cfg, wallets: s.cfg.wallets.filter((w) => w.role === "strategy") };
  const [ely, desks] = await Promise.all([
    loadElysium(fetch, env),
    loadTreasury(desksOnly, fetch, "", Date.now(), env.BOT_STATUS_URL || undefined).catch((e: any) => ({ error: String(e?.message ?? e) })),
  ]);
  return { ...ely, desks };
}

export default async function handler(_req: any, res: any) {
  try {
    const data = await elysium();
    res.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate=300");
    res.status(200).json(data);
  } catch (e: any) {
    res.status(502).json({ error: `Elysium data is unavailable right now (${e.message}).` });
  }
}
