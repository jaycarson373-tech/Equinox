// Hourly (vercel.json): claim $EQX's pump.fun creator fees into the fee wallet and send them to the desks.
// Acts only with CRON_SECRET, FEE_KEY and a mint found on chain; otherwise it answers with the reason and does
// nothing. EQX_PAUSED=1 stops it; EQX_DRY_RUN=1 simulates without sending.
import { Connection } from "@solana/web3.js";
import { parseKey } from "../_keys.js";
import { claimAndRoute, type Desk } from "../_route.js";
import { rpcUrl, setup } from "../_setup.js";
import { makeStore } from "../_store.js";
import { alert, dryRun, logger, notReady, paused, unauthorized } from "../_cron.js";

export async function runRoute(env = process.env, now = Date.now()) {
  if (paused(env)) return { acted: false, reason: "paused (EQX_PAUSED)" };
  const s = await setup(env, now);
  const why = notReady(s, "fee", ["fees", "desk-hl", "desk-lighter", "mint"]);
  const store = makeStore(env);
  // a misconfiguration (a key and an override disagree) is worth an alert; "not launched yet" isn't
  if (why && s.issues.length) await alert(env, store, "route", `not running: ${why}`);
  if (why) return { acted: false, reason: why };
  const desks = s.cfg.wallets.filter((w) => w.role === "strategy") as Desk[];
  if (!s.cfg.wallets.some((w) => w.role === "strategy" && w.chain === "hyperliquid" && w.solanaDeposit)) return { acted: false, reason: "Hyperliquid's deposit address isn't known yet (BOT_STATUS_URL or HL_ACCOUNT_ADDRESS)" };
  const unlock = await store.lock("route", 10 * 60_000);
  if (!unlock) return { acted: false, reason: "another route run is in progress" };
  const events: object[] = [];
  const log = logger("route", events);
  try {
    for (const n of s.notes) log("note", { note: n });
    const wallet = parseKey(env.FEE_KEY || "", "FEE_KEY");
    const live = !dryRun(env);
    const r = await claimAndRoute({ conn: new Connection(rpcUrl(env), "confirmed"), wallet, desks, live, env, log, deadline: now + 150_000 });
    if (r.failedLegs) await alert(env, store, "route", `${r.failedLegs} leg(s) failed; see the cron log`);
    return { acted: live, result: { ...r, deposits: r.deposits.map((d) => ({ signature: d.id, desk: d.desk, usd: Math.round(d.usd * 100) / 100 })) }, events };
  } catch (e: any) {
    await alert(env, store, "route", `error: ${e?.message ?? e}`);
    throw e;
  } finally {
    await unlock();
  }
}

export default async function handler(req: any, res: any) {
  const denied = unauthorized(req, process.env);
  if (denied) return res.status(401).json({ acted: false, reason: denied });
  try {
    res.status(200).json(await runRoute());
  } catch (e: any) {
    res.status(500).json({ acted: false, reason: `error: ${e?.message ?? e}` });
  }
}
