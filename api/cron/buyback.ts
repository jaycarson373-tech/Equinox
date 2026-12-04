// Hourly, half an hour after the route (vercel.json): spend the buyback wallet's SOL above its reserve on $EQX,
// in clips, and burn every $EQX it holds. Acts only with CRON_SECRET, BUYBACK_KEY and a mint found on chain;
// otherwise it answers with the reason and does nothing. EQX_PAUSED=1 stops it; EQX_DRY_RUN=1 simulates.
import { Connection } from "@solana/web3.js";
import { parseKey } from "../_keys.js";
import { buybackAndBurn } from "../_buyback.js";
import { rpcUrl, setup } from "../_setup.js";
import { makeStore } from "../_store.js";
import { alert, dryRun, logger, notReady, paused, unauthorized } from "../_cron.js";

export async function runBuyback(env = process.env, now = Date.now()) {
  if (paused(env)) return { acted: false, reason: "paused (EQX_PAUSED)" };
  const s = await setup(env, now);
  const why = notReady(s, "buyback", ["buyback", "mint"]);
  const store = makeStore(env);
  // a misconfiguration (a key and an override disagree) is worth an alert; "not launched yet" isn't
  if (why && s.issues.length) await alert(env, store, "buyback", `not running: ${why}`);
  if (why) return { acted: false, reason: why };
  const unlock = await store.lock("buyback", 10 * 60_000);
  if (!unlock) return { acted: false, reason: "another buyback run is in progress" };
  const events: object[] = [];
  const log = logger("buyback", events);
  try {
    const wallet = parseKey(env.BUYBACK_KEY || "", "BUYBACK_KEY");
    const live = !dryRun(env);
    const r = await buybackAndBurn({
      conn: new Connection(rpcUrl(env), "confirmed"), wallet, mint: s.mint, live, env, log,
      deadline: now + 150_000, maxClips: Number(env.BUYBACK_MAX_CLIPS || 6),
    });
    return { acted: live, result: r, events };
  } catch (e: any) {
    await alert(env, store, "buyback", `error: ${e?.message ?? e}`);
    throw e;
  } finally {
    await unlock();
  }
}

export default async function handler(req: any, res: any) {
  const denied = unauthorized(req, process.env);
  if (denied) return res.status(401).json({ acted: false, reason: denied });
  try {
    res.status(200).json(await runBuyback());
  } catch (e: any) {
    res.status(500).json({ acted: false, reason: `error: ${e?.message ?? e}` });
  }
}
