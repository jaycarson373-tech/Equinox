// Claim & route, shared by `npm run route` and the hourly cron (api/cron/route.ts): claims $EQX's pump.fun creator
// fees into the fee wallet, then sends them to the desks.
//   "sol"  - Hyperliquid: SOL goes to the desk's Solana deposit address (Unit). It lands as USOL; the bot sells it.
//   "usdc" - Lighter: SOL is swapped to USDC on Jupiter, and USDC goes to Lighter's Solana deposit address.
// Each desk gets `routeShare` percent of what's above the reserve. A desk without a deposit address is skipped and
// its share goes to the others; a leg below its bridge's minimum stays in the wallet for the next run.
// Every amount is worked out from the wallet's balance at that moment, so a retried or repeated run only sends
// what's still there and never touches the reserve.
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, VersionedTransaction, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { CLAIM_PROGRAMS, JUPITER_PROGRAMS, checkTx, lookupTables, resolve, sendAndConfirm, simulateAndCheck } from "./_solana.js";

type Env = Record<string, string | undefined>;
export type Log = (event: string, kw?: object) => void;

const SOL_MINT = "So11111111111111111111111111111111111111112";
export const USDC_MINT = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const JUP = "https://lite-api.jup.ag/swap/v1";
export const LIGHTER_MIN_USDC = 5;
const FEE_ALLOWANCE = 0.01 * LAMPORTS_PER_SOL;

export type Desk = { id: string; label: string; route?: "sol" | "usdc"; routeShare?: number; solanaDeposit?: string; planned?: boolean };

/** Lamports per desk: `available` minus the reserve, split by routeShare among desks that can receive. */
export function plan(availableLamports: number, reserveSol: number, desks: Desk[]) {
  const ready = desks.filter((d) => !d.planned && d.route && d.solanaDeposit && (d.routeShare ?? 0) > 0);
  const total = Math.max(0, availableLamports - Math.round(reserveSol * LAMPORTS_PER_SOL));
  const shares = ready.reduce((a, d) => a + (d.routeShare ?? 0), 0);
  return ready.map((d) => ({ desk: d, lamports: shares ? Math.floor((total * (d.routeShare ?? 0)) / shares) : 0 }));
}

/** Why a leg can't be sent (below its bridge's minimum), or null when it can. */
export function belowMinimum(desk: Desk, lamports: number, usdcOut: number, hlMinSol: number): string | null {
  if (desk.route === "sol" && lamports / LAMPORTS_PER_SOL < hlMinSol) return `Hyperliquid's Unit minimum deposit is ${hlMinSol} SOL`;
  if (desk.route === "usdc" && usdcOut < LIGHTER_MIN_USDC) return `Lighter's minimum deposit is ${LIGHTER_MIN_USDC} USDC`;
  return null;
}

export type Deposit = { id: string; desk: string; usd: number; note: string };

/** One journal line per confirmed deposit, in the shape the bot's ledger reads (id = transaction signature). */
export function journalLine(d: Deposit, now = Date.now()) {
  return JSON.stringify({ id: d.id, t: Math.floor(now / 1000), kind: "deposit", usd: Math.round(d.usd * 100) / 100, desk: d.desk, note: d.note, source: "route" }) + "\n";
}

async function jup(path: string, init?: RequestInit) {
  const r = await fetch(`${JUP}${path}`, { ...init, signal: AbortSignal.timeout(20_000) });
  const j = await r.json();
  if (!r.ok || j.error) throw new Error(`Jupiter: ${j.error ?? r.status}`);
  return j;
}

export type RouteOptions = {
  conn: Connection; wallet: Keypair; desks: Desk[]; live: boolean; env: Env; log: Log;
  /** called for every confirmed deposit (the CLI writes the bot's journal; the cron leaves it to /api/deposits) */
  record?: (d: Deposit) => void;
  /** stop starting new steps after this time (ms since epoch) */
  deadline?: number;
};
export type RouteResult = { claimed: boolean; sentUsd: number; failedLegs: number; deposits: Deposit[]; stopped?: string };

export async function claimAndRoute(o: RouteOptions): Promise<RouteResult> {
  const { conn, wallet, desks, live, env, log } = o;
  const me = wallet.publicKey;
  const out: RouteResult = { claimed: false, sentUsd: 0, failedLegs: 0, deposits: [] };
  const reserve = Math.round(Number(env.ROUTE_RESERVE_SOL || env.RESERVE_SOL || 0.05) * LAMPORTS_PER_SOL);

  // 1. Claim the creator fees from pump.fun (bonding curve and PumpSwap; pump.fun claims them all at once).
  if (env.SKIP_CLAIM !== "1") try {
    const r = await fetch("https://pumpportal.fun/api/trade-local", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ publicKey: me.toBase58(), action: "collectCreatorFee", priorityFee: 0.000005, pool: "pump" }),
      signal: AbortSignal.timeout(20_000),
    });
    if (r.status !== 200) log("claim-skipped", { reason: `PumpPortal answered ${r.status}: ${(await r.text()).slice(0, 200)}` });
    else {
      const tx = VersionedTransaction.deserialize(new Uint8Array(await r.arrayBuffer()));
      // a claim may only pay fees out of the wallet, never more
      checkTx(resolve(tx, await lookupTables(conn, tx)), me, CLAIM_PROGRAMS, []);
      const sim = await simulateAndCheck(conn, tx, me, { maxSolSpent: FEE_ALLOWANCE });
      log(live ? "claim-simulated" : "would-claim", { solIn: -sim.spentLamports / LAMPORTS_PER_SOL });
      if (live) {
        const before = await conn.getBalance(me);
        const sig = await sendAndConfirm(conn, tx, wallet);
        const after = await conn.getBalance(me);
        out.claimed = true;
        log("claimed", { signature: sig, sol: (after - before) / LAMPORTS_PER_SOL });
      }
    }
  } catch (e: any) {
    log("claim-failed", { error: String(e?.message ?? e), next: "routing what's already in the wallet" });
  }

  // 2. Route to the desks.
  const balance = await conn.getBalance(me);
  const legs = plan(balance, reserve / LAMPORTS_PER_SOL, desks);
  const plannedSol = legs.reduce((a, l) => a + l.lamports, 0) / LAMPORTS_PER_SOL;
  if (!legs.length) { log("no-desk-ready", { hint: "no desk has a Solana deposit address yet" }); out.stopped = "no desk has a deposit address"; return out; }
  if (plannedSol < Number(env.MIN_SEND_SOL || 0.5)) { log("below-minimum", { availableSol: plannedSol }); out.stopped = `${plannedSol.toFixed(4)} SOL to route, under MIN_SEND_SOL`; return out; }
  const solUsd = Number((await jup(`/quote?inputMint=${SOL_MINT}&outputMint=${USDC_MINT.toBase58()}&amount=${LAMPORTS_PER_SOL}&slippageBps=50`)).outAmount) / 1e6;
  const hlMin = Number(env.HL_MIN_DEPOSIT_SOL || 0.2);
  const fromAta = getAssociatedTokenAddressSync(USDC_MINT, me);
  /** What's left to send right now: never the reserve, whatever ran before. */
  const free = async () => Math.max(0, (await conn.getBalance(me)) - reserve - FEE_ALLOWANCE);
  const record = (d: Deposit) => { out.deposits.push(d); o.record?.(d); };

  for (const leg of legs) {
    const { desk } = leg;
    if (o.deadline && Date.now() > o.deadline) { out.stopped = "out of time; the rest goes on the next run"; log("stopped", { reason: out.stopped }); break; }
    try {
      const to = new PublicKey(desk.solanaDeposit!);
      const lamports = live ? Math.min(leg.lamports, await free()) : leg.lamports;
      if (desk.route === "sol") {
        const skip = belowMinimum(desk, lamports, 0, hlMin);
        if (skip) { log("skipped", { desk: desk.label, reason: skip }); continue; }
        const usd = (lamports / LAMPORTS_PER_SOL) * solUsd;
        log(live ? "sending-sol" : "would-send-sol", { desk: desk.label, sol: lamports / LAMPORTS_PER_SOL, usd, to: desk.solanaDeposit });
        if (!live) continue;
        const sig = await sendAndConfirm(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: me, toPubkey: to, lamports })), wallet);
        log("sent-sol", { desk: desk.label, signature: sig });
        out.sentUsd += usd;
        record({ id: sig, desk: desk.id, usd, note: `fees routed: ${(lamports / LAMPORTS_PER_SOL).toFixed(4)} SOL to Hyperliquid` });
      } else {
        // USDC left over from an earlier run (swapped, not yet sent) goes along with this leg
        const leftover = await conn.getTokenAccountBalance(fromAta, "confirmed").then((b) => Number(b.value.amount) / 1e6).catch(() => 0);
        const quote = lamports > 0 ? await jup(`/quote?inputMint=${SOL_MINT}&outputMint=${USDC_MINT.toBase58()}&amount=${lamports}&slippageBps=100`) : null;
        const usdcOut = quote ? Number(quote.outAmount) / 1e6 : 0;
        const skip = belowMinimum(desk, lamports, usdcOut + leftover, hlMin);
        if (skip) { log("skipped", { desk: desk.label, reason: skip }); continue; }
        log(live ? "swapping" : "would-swap-and-send-usdc", { desk: desk.label, sol: lamports / LAMPORTS_PER_SOL, usdc: usdcOut, leftoverUsdc: leftover, to: desk.solanaDeposit });
        if (quote && usdcOut > 0) {
          const { swapTransaction, lastValidBlockHeight } = await jup("/swap", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ quoteResponse: quote, userPublicKey: me.toBase58(), wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true, prioritizationFeeLamports: "auto" }),
          });
          const swap = VersionedTransaction.deserialize(Buffer.from(swapTransaction, "base64"));
          checkTx(resolve(swap, await lookupTables(conn, swap)), me, JUPITER_PROGRAMS, [USDC_MINT]);
          await simulateAndCheck(conn, swap, me, { maxSolSpent: lamports + FEE_ALLOWANCE, token: { account: fromAta, minIncrease: BigInt(quote.otherAmountThreshold) } });
          if (!live) continue;
          const swapSig = await sendAndConfirm(conn, swap, wallet, lastValidBlockHeight);
          log("swapped", { desk: desk.label, signature: swapSig });
        } else if (!live) continue;
        const amount = BigInt((await conn.getTokenAccountBalance(fromAta, "confirmed")).value.amount);
        if (Number(amount) / 1e6 < LIGHTER_MIN_USDC) { log("skipped", { desk: desk.label, reason: `only ${Number(amount) / 1e6} USDC to send` }); continue; }
        const toAta = getAssociatedTokenAddressSync(USDC_MINT, to, true);
        const sig = await sendAndConfirm(conn, new Transaction().add(
          createAssociatedTokenAccountIdempotentInstruction(me, toAta, to, USDC_MINT),
          createTransferCheckedInstruction(fromAta, USDC_MINT, toAta, me, amount, 6),
        ), wallet);
        const usd = Number(amount) / 1e6;
        log("sent-usdc", { desk: desk.label, usdc: usd, signature: sig });
        out.sentUsd += usd;
        record({ id: sig, desk: desk.id, usd, note: `fees routed: ${usd.toFixed(2)} USDC to Lighter` });
      }
    } catch (e: any) {
      out.failedLegs++;
      log("leg-failed", { desk: desk.label, error: String(e?.message ?? e) });
    }
  }
  out.sentUsd = Math.round(out.sentUsd * 100) / 100;
  log("routed", { usd: out.sentUsd, failedLegs: out.failedLegs });
  return out;
}
