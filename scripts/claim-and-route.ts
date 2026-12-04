// Claim & route: claims $EQX's pump.fun creator fees into the fee wallet, then sends them to the desks.
//
//   npm run route                    # dry run: simulates the claim and the swaps, shows the plan, sends nothing
//   LIVE=1 npm run route             # claims, then routes for real
//
// Routes, set per desk in config/treasury.json (`route` and `solanaDeposit`):
//   "sol"  — Hyperliquid: SOL goes to the desk's Solana deposit address (Hyperliquid's Unit bridge, from
//            Deposit → SOL in the Hyperliquid app). It lands as USOL; the bot sells it for USDC.
//   "usdc" — Lighter: SOL is swapped to USDC on Jupiter, and USDC goes to the desk's Solana deposit address
//            (Lighter's universal deposit address, from Deposit → Solana → USDC in the Lighter app).
// Each desk gets `routeShare` percent of what's sent. Desks without a deposit address are skipped, and so is
// a leg below its bridge's minimum (it stays in the wallet for the next run).
//
// Every confirmed deposit is appended to the bot's journal (EQX_JOURNAL_PATH, default bot/journal.jsonl), keyed
// by its transaction signature, so the bot counts it as capital exactly once. Run this where the bot's journal
// lives, or run the `deposit ... --id <signature>` command it prints on the bot's server.
//
// Env (your machine or a server, never the site):
//   FEE_KEY              the fee wallet's secret key (base58 or JSON byte array); must match config's fee wallet
//   SOLANA_RPC           a keyed RPC (Helius etc.)
//   RESERVE_SOL          SOL kept in the fee wallet for fees (default 0.05)
//   MIN_SEND_SOL         don't route less than this in total (default 0.5)
//   HL_MIN_DEPOSIT_SOL   Unit's minimum SOL deposit to Hyperliquid (default 0.2; check the deposit screen)
//   SKIP_CLAIM=1         route what's already in the wallet without claiming
//   EQX_JOURNAL_PATH     where to record confirmed deposits for the bot
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, VersionedTransaction, LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseKey } from "./buyback-burn.js";
import { CLAIM_PROGRAMS, JUPITER_PROGRAMS, checkTx, lookupTables, resolve, sendAndConfirm, simulateAndCheck } from "./solana.js";

const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const JUP = "https://lite-api.jup.ag/swap/v1";
const LIGHTER_MIN_USDC = 5;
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

export async function main(env = process.env) {
  const cfg = JSON.parse(readFileSync(new URL("../config/treasury.json", import.meta.url), "utf8"));
  const feeAddr = String(cfg.wallets.find((w: any) => w.role === "fees")?.address || "");
  if (!feeAddr) throw new Error("Set the fee wallet's address in config/treasury.json first");
  const wallet: Keypair = parseKey(env.FEE_KEY || "");
  if (wallet.publicKey.toBase58() !== feeAddr) throw new Error(`FEE_KEY is ${wallet.publicKey.toBase58()}, not the configured fee wallet ${feeAddr}`);
  const live = env.LIVE === "1";
  const conn = new Connection(env.SOLANA_RPC || "https://api.mainnet-beta.solana.com", "confirmed");
  const log = (event: string, kw: object = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), event, live, ...kw }));
  const journal = env.EQX_JOURNAL_PATH || fileURLToPath(new URL("../bot/journal.jsonl", import.meta.url));
  const record = (d: Deposit) => {
    try {
      mkdirSync(dirname(journal), { recursive: true });
      appendFileSync(journal, journalLine(d));
      log("recorded", { journal, ...d });
    } catch (e: any) {
      log("record-failed", { error: String(e?.message ?? e), ...d });
    }
    log("record-it", { hint: `cd bot && python -m equinox_bot deposit ${d.usd.toFixed(2)} "${d.note}" --desk ${d.desk} --id ${d.id}`, note: "only needed where this journal isn't the bot's" });
  };

  // 1. Claim the creator fees from pump.fun (bonding curve and PumpSwap; pump.fun claims them all at once).
  if (env.SKIP_CLAIM !== "1") try {
    const r = await fetch("https://pumpportal.fun/api/trade-local", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ publicKey: feeAddr, action: "collectCreatorFee", priorityFee: 0.000005, pool: "pump" }),
      signal: AbortSignal.timeout(20_000),
    });
    if (r.status !== 200) log("claim-skipped", { reason: `PumpPortal answered ${r.status}: ${(await r.text()).slice(0, 200)}` });
    else {
      const tx = VersionedTransaction.deserialize(new Uint8Array(await r.arrayBuffer()));
      // a claim may only pay fees out of the wallet, never more
      checkTx(resolve(tx, await lookupTables(conn, tx)), wallet.publicKey, CLAIM_PROGRAMS, []);
      const sim = await simulateAndCheck(conn, tx, wallet.publicKey, { maxSolSpent: FEE_ALLOWANCE });
      log(live ? "claim-simulated" : "would-claim", { solIn: -sim.spentLamports / LAMPORTS_PER_SOL });
      if (live) {
        const before = await conn.getBalance(wallet.publicKey);
        const sig = await sendAndConfirm(conn, tx, wallet);
        const after = await conn.getBalance(wallet.publicKey);
        log("claimed", { signature: sig, sol: (after - before) / LAMPORTS_PER_SOL });
      }
    }
  } catch (e: any) {
    log("claim-failed", { error: String(e?.message ?? e), next: "routing what's already in the wallet" });
  }

  // 2. Route to the desks.
  const balance = await conn.getBalance(wallet.publicKey);
  const desks: Desk[] = cfg.wallets.filter((w: any) => w.role === "strategy");
  const legs = plan(balance, Number(env.RESERVE_SOL || 0.05), desks);
  const plannedSol = legs.reduce((a, l) => a + l.lamports, 0) / LAMPORTS_PER_SOL;
  if (!legs.length) return log("no-desk-ready", { hint: "set route, routeShare and solanaDeposit on a desk in config/treasury.json" });
  if (plannedSol < Number(env.MIN_SEND_SOL || 0.5)) return log("below-minimum", { availableSol: plannedSol });
  const solUsd = Number((await jup(`/quote?inputMint=${SOL_MINT}&outputMint=${USDC_MINT.toBase58()}&amount=${LAMPORTS_PER_SOL}&slippageBps=50`)).outAmount) / 1e6;
  const hlMin = Number(env.HL_MIN_DEPOSIT_SOL || 0.2);

  let sentUsd = 0, failed = 0;
  for (const { desk, lamports } of legs) {
    try {
      const to = new PublicKey(desk.solanaDeposit!);
      if (desk.route === "sol") {
        const skip = belowMinimum(desk, lamports, 0, hlMin);
        if (skip) { log("skipped", { desk: desk.label, reason: skip }); continue; }
        const usd = (lamports / LAMPORTS_PER_SOL) * solUsd;
        log(live ? "sending-sol" : "would-send-sol", { desk: desk.label, sol: lamports / LAMPORTS_PER_SOL, usd, to: desk.solanaDeposit });
        if (!live) continue;
        const sig = await sendAndConfirm(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: to, lamports })), wallet);
        log("sent-sol", { desk: desk.label, signature: sig });
        sentUsd += usd;
        record({ id: sig, desk: desk.id, usd, note: `fees routed: ${(lamports / LAMPORTS_PER_SOL).toFixed(4)} SOL to Hyperliquid` });
      } else {
        const quote = await jup(`/quote?inputMint=${SOL_MINT}&outputMint=${USDC_MINT.toBase58()}&amount=${lamports}&slippageBps=100`);
        const usdcOut = Number(quote.outAmount) / 1e6;
        const skip = belowMinimum(desk, lamports, usdcOut, hlMin);
        if (skip) { log("skipped", { desk: desk.label, reason: skip }); continue; }
        const { swapTransaction, lastValidBlockHeight } = await jup("/swap", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ quoteResponse: quote, userPublicKey: feeAddr, wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true, prioritizationFeeLamports: "auto" }),
        });
        const swap = VersionedTransaction.deserialize(Buffer.from(swapTransaction, "base64"));
        const fromAta = getAssociatedTokenAddressSync(USDC_MINT, wallet.publicKey);
        checkTx(resolve(swap, await lookupTables(conn, swap)), wallet.publicKey, JUPITER_PROGRAMS, [USDC_MINT]);
        await simulateAndCheck(conn, swap, wallet.publicKey, { maxSolSpent: lamports + FEE_ALLOWANCE, token: { account: fromAta, minIncrease: BigInt(quote.otherAmountThreshold) } });
        log(live ? "swapping" : "would-swap-and-send-usdc", { desk: desk.label, sol: lamports / LAMPORTS_PER_SOL, usdc: usdcOut, to: desk.solanaDeposit });
        if (!live) continue;
        const swapSig = await sendAndConfirm(conn, swap, wallet, lastValidBlockHeight);
        const amount = BigInt((await conn.getTokenAccountBalance(fromAta, "confirmed")).value.amount);
        const toAta = getAssociatedTokenAddressSync(USDC_MINT, to, true);
        const sig = await sendAndConfirm(conn, new Transaction().add(
          createAssociatedTokenAccountIdempotentInstruction(wallet.publicKey, toAta, to, USDC_MINT),
          createTransferCheckedInstruction(fromAta, USDC_MINT, toAta, wallet.publicKey, amount, 6),
        ), wallet);
        const usd = Number(amount) / 1e6;
        log("sent-usdc", { desk: desk.label, usdc: usd, swap: swapSig, signature: sig });
        sentUsd += usd;
        record({ id: sig, desk: desk.id, usd, note: `fees routed: ${usd.toFixed(2)} USDC to Lighter` });
      }
    } catch (e: any) {
      failed++;
      log("leg-failed", { desk: desk.label, error: String(e?.message ?? e) });
    }
  }
  log("routed", { usd: Math.round(sentUsd * 100) / 100, failedLegs: failed });
  if (failed) throw new Error(`${failed} leg(s) failed; confirmed legs above are recorded`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(JSON.stringify({ event: "error", error: String(e?.message ?? e) })); process.exit(1); });
}
