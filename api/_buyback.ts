// Buyback & burn, shared by `npm run buyback` and the hourly cron (api/cron/buyback.ts): spends the buyback wallet's
// SOL above a reserve on $EQX through Jupiter, in clips, then burns every $EQX the wallet holds.
// Every Jupiter transaction is checked before signing: our wallet is the only signer, only the expected programs
// are called, and a simulation must spend no more SOL than the clip (plus fees) and deliver at least the quote's
// minimum $EQX to our own token account. Each clip is sized from the balance at that moment, so a repeated or
// overlapping run never spends the reserve, and whatever was bought is burned on this run or the next.
import { Connection, Keypair, PublicKey, Transaction, VersionedTransaction, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { createBurnCheckedInstruction, getAccount, getAssociatedTokenAddressSync, getMint, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { JUPITER_PROGRAMS, checkTx, lookupTables, resolve, sendAndConfirm, simulateAndCheck } from "./_solana.js";

type Env = Record<string, string | undefined>;
type Log = (event: string, kw?: object) => void;

const SOL_MINT = "So11111111111111111111111111111111111111112";
const JUP = "https://lite-api.jup.ag/swap/v1";
const FEE_ALLOWANCE = 0.01 * LAMPORTS_PER_SOL; // network fees, priority fee and a new token account's rent

/** Lamports to spend: the requested amount, capped so `reserve` always stays behind. */
export function spendable(balanceLamports: number, reserveSol: number, requestSol?: number): number {
  const free = balanceLamports - Math.round(reserveSol * LAMPORTS_PER_SOL);
  const want = requestSol === undefined ? free : Math.round(requestSol * LAMPORTS_PER_SOL);
  return Math.max(0, Math.min(free, want));
}

/** Split a spend into clips of at most `clipSol`, so one swap never moves a thin pool by much. */
export function clips(lamports: number, clipSol: number): number[] {
  const size = Math.max(1, Math.round(clipSol * LAMPORTS_PER_SOL));
  const out: number[] = [];
  for (let left = lamports; left > 0; left -= size) out.push(Math.min(size, left));
  return out;
}

/** Jupiter's priceImpactPct is a fraction (0.01 = 1%). Read it that way: if it were ever a percent, this only gets stricter. */
export function impactTooHigh(priceImpactPct: unknown, maxPct: number): boolean {
  const f = Number(priceImpactPct);
  return !Number.isFinite(f) || f * 100 > maxPct;
}

async function jup(path: string, init?: RequestInit) {
  const r = await fetch(`${JUP}${path}`, { ...init, signal: AbortSignal.timeout(20_000) });
  const j = await r.json();
  if (!r.ok || j.error) throw new Error(`Jupiter: ${j.error ?? r.status}`);
  return j;
}

export type BuybackOptions = {
  conn: Connection; wallet: Keypair; mint: string; live: boolean; env: Env; log: Log;
  /** stop starting new clips after this time (ms since epoch); the burn still runs */
  deadline?: number;
  /** at most this many clips per run */
  maxClips?: number;
};
export type BuybackResult = { swaps: string[]; burned: number; burnSignature?: string; stopped?: string };

export async function buybackAndBurn(o: BuybackOptions): Promise<BuybackResult> {
  const { conn, wallet, live, env, log } = o;
  const me = wallet.publicKey;
  const out: BuybackResult = { swaps: [], burned: 0 };
  const slippage = Number(env.SLIPPAGE_BPS || 100);
  const maxImpact = Number(env.MAX_PRICE_IMPACT_PCT || 1);
  const delay = Number(env.CLIP_DELAY_S ?? 20);
  const reserveSol = Number(env.BUYBACK_RESERVE_SOL || env.RESERVE_SOL || 0.02);

  const mintKey = new PublicKey(o.mint);
  const info = await conn.getAccountInfo(mintKey);
  if (!info) throw new Error("Mint not found");
  const program = info.owner.equals(TOKEN_2022_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
  const ata = getAssociatedTokenAddressSync(mintKey, me, false, program);

  // 1. Swap SOL for $EQX, in clips.
  const balance = await conn.getBalance(me);
  const lamports = spendable(balance, reserveSol, env.SPEND_SOL ? Number(env.SPEND_SOL) : undefined);
  if (lamports <= 0) log("nothing-to-spend", { balanceSol: balance / LAMPORTS_PER_SOL });
  let parts = clips(lamports, Number(env.CLIP_SOL || 0.5));
  if (o.maxClips && parts.length > o.maxClips) parts = parts.slice(0, o.maxClips);
  for (const [i, planned] of parts.entries()) {
    if (o.deadline && Date.now() > o.deadline) { out.stopped = "out of time; the rest is spent on the next run"; log("stopped", { reason: out.stopped }); break; }
    const clip = live ? Math.min(planned, spendable(await conn.getBalance(me), reserveSol)) : planned;
    if (clip <= 0) { out.stopped = "nothing left above the reserve"; break; }
    const quote = await jup(`/quote?inputMint=${SOL_MINT}&outputMint=${o.mint}&amount=${clip}&slippageBps=${slippage}`);
    log("quote", { clip: i + 1, of: parts.length, spendSol: clip / LAMPORTS_PER_SOL, outAmount: quote.outAmount, minOut: quote.otherAmountThreshold, priceImpactPct: quote.priceImpactPct });
    if (impactTooHigh(quote.priceImpactPct, maxImpact)) {
      out.stopped = `price impact above ${maxImpact}%; the rest stays in the wallet for a later run`;
      log("stopped", { reason: out.stopped });
      break;
    }
    const { swapTransaction, lastValidBlockHeight } = await jup("/swap", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ quoteResponse: quote, userPublicKey: me.toBase58(), wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true, prioritizationFeeLamports: "auto" }),
    });
    const tx = VersionedTransaction.deserialize(Buffer.from(swapTransaction, "base64"));
    checkTx(resolve(tx, await lookupTables(conn, tx)), me, JUPITER_PROGRAMS, [mintKey]);
    const sim = await simulateAndCheck(conn, tx, me, { maxSolSpent: clip + FEE_ALLOWANCE, token: { account: ata, minIncrease: BigInt(quote.otherAmountThreshold) } });
    log(live ? "simulated" : "would-swap", { clip: i + 1, simulatedTokens: String(sim.gained) });
    if (!live) continue;
    const sig = await sendAndConfirm(conn, tx, wallet, lastValidBlockHeight);
    out.swaps.push(sig);
    log("swapped", { clip: i + 1, signature: sig });
    if (i < parts.length - 1 && delay > 0) await new Promise((r) => setTimeout(r, delay * 1000));
  }

  // 2. Burn every $EQX the wallet holds (classic SPL or Token-2022, whichever the mint uses).
  const { decimals } = await getMint(conn, mintKey, "confirmed", program);
  const accounts = await conn.getTokenAccountsByOwner(me, { mint: mintKey, programId: program });
  let burned = 0n;
  const tx = new Transaction();
  for (const a of accounts.value) {
    const acct = await getAccount(conn, a.pubkey, "confirmed", program);
    if (acct.amount === 0n) continue;
    tx.add(createBurnCheckedInstruction(a.pubkey, mintKey, me, acct.amount, decimals, [], program));
    burned += acct.amount;
  }
  const ui = Number(burned) / 10 ** decimals;
  if (!burned) { log("nothing-to-burn"); return out; }
  if (!live) { log("would-burn", { tokens: ui }); return out; }
  out.burnSignature = await sendAndConfirm(conn, tx, wallet);
  out.burned = ui;
  log("burned", { tokens: ui, signature: out.burnSignature });
  return out;
}
