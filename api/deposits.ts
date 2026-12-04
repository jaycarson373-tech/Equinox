import { loadDeposits } from "./_deposits.js";
import { rpcUrl, setup } from "./_setup.js";

/** Routed fees that reached the desks' deposit addresses, read from chain. The bot reads this (EQX_DEPOSITS_URL)
 *  and books each deposit once, by signature. Also names the buyback wallet, for its distribution alerts. */
export async function deposits(since?: number) {
  return loadDeposits((await setup()).cfg, fetch, rpcUrl(process.env), { hlMinSol: Number(process.env.HL_MIN_DEPOSIT_SOL || 0.2), since });
}

export default async function handler(req: any, res: any) {
  try {
    const since = Number(req?.query?.since);
    const data = await deposits(Number.isFinite(since) && since > 0 ? since : undefined);
    res.setHeader("Cache-Control", "s-maxage=30");
    res.status(200).json(data);
  } catch (e: any) {
    res.status(502).json({ error: `Deposit history is unavailable right now (${e.message}).` });
  }
}
