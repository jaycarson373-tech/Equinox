// Claim & route: claims $EQX's pump.fun creator fees into the fee wallet, then sends them to the desks.
//
//   npm run route                    # dry run: shows the claimable fees and the plan, sends nothing
//   LIVE=1 npm run route             # claims, then routes for real
//
// Routes, set per desk in config/treasury.json (`route` and `solanaDeposit`):
//   "sol"  — Hyperliquid: SOL goes to the desk's Solana deposit address (Hyperliquid's Unit bridge, from
//            Deposit → SOL in the Hyperliquid app). It lands as USOL; the bot sells it for USDC.
//   "usdc" — Lighter: SOL is swapped to USDC on Jupiter, and USDC goes to the desk's Solana deposit address
//            (Lighter's universal deposit address, from Deposit → Solana → USDC in the Lighter app).
// Each desk gets `routeShare` percent of what's sent. Desks without a deposit address are skipped.
//
// Env (your machine or a server, never the site):
//   FEE_KEY        the fee wallet's secret key (base58 or JSON byte array); must match config's fee wallet
//   SOLANA_RPC     a keyed RPC (Helius etc.)
//   RESERVE_SOL    SOL kept in the fee wallet for fees (default 0.05)
//   MIN_SEND_SOL   don't route less than this in total (default 0.5)
//   SKIP_CLAIM=1   route what's already in the wallet without claiming
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, VersionedTransaction, LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseKey } from "./buyback-burn.js";

const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const JUP = "https://lite-api.jup.ag/swap/v1";

export type Desk = { id: string; label: string; route?: "sol" | "usdc"; routeShare?: number; solanaDeposit?: string; planned?: boolean };

/** Lamports per desk: `available` minus the reserve, split by routeShare among desks that can receive. */
export function plan(availableLamports: number, reserveSol: number, desks: Desk[]) {
  const ready = desks.filter((d) => !d.planned && d.route && d.solanaDeposit && (d.routeShare ?? 0) > 0);
  const total = Math.max(0, availableLamports - Math.round(reserveSol * LAMPORTS_PER_SOL));
  const shares = ready.reduce((a, d) => a + (d.routeShare ?? 0), 0);
  return ready.map((d) => ({ desk: d, lamports: shares ? Math.floor((total * (d.routeShare ?? 0)) / shares) : 0 }));
}

async function send(conn: Connection, tx: Transaction | VersionedTransaction, signer: Keypair) {
  let sig: string;
  if (tx instanceof VersionedTransaction) {
    tx.sign([signer]);
    sig = await conn.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
  } else {
    sig = await conn.sendTransaction(tx, [signer]);
  }
  const bh = await conn.getLatestBlockhash();
  await conn.confirmTransaction({ signature: sig, ...bh }, "confirmed");
  return sig;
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
  const wallet = parseKey(env.FEE_KEY || "");
  if (wallet.publicKey.toBase58() !== feeAddr) throw new Error(`FEE_KEY is ${wallet.publicKey.toBase58()}, not the configured fee wallet ${feeAddr}`);
  const live = env.LIVE === "1";
  const conn = new Connection(env.SOLANA_RPC || "https://api.mainnet-beta.solana.com", "confirmed");
  const log = (event: string, kw: object = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), event, live, ...kw }));

  // 1. Claim the creator fees from pump.fun (bonding curve and PumpSwap; pump.fun claims them all at once).
  if (env.SKIP_CLAIM !== "1") {
    const before = await conn.getBalance(wallet.publicKey);
    if (live) {
      const r = await fetch("https://pumpportal.fun/api/trade-local", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ publicKey: feeAddr, action: "collectCreatorFee", priorityFee: 0.000005, pool: "pump" }),
        signal: AbortSignal.timeout(20_000),
      });
      if (r.status !== 200) log("claim-skipped", { reason: `PumpPortal answered ${r.status}: ${(await r.text()).slice(0, 200)}` });
      else {
        const sig = await send(conn, VersionedTransaction.deserialize(new Uint8Array(await r.arrayBuffer())), wallet);
        const after = await conn.getBalance(wallet.publicKey);
        log("claimed", { signature: sig, sol: (after - before) / LAMPORTS_PER_SOL });
      }
    } else {
      log("would-claim", { via: "PumpPortal collectCreatorFee", wallet: feeAddr });
    }
  }

  // 2. Route to the desks.
  const balance = await conn.getBalance(wallet.publicKey);
  const desks: Desk[] = cfg.wallets.filter((w: any) => w.role === "strategy");
  const legs = plan(balance, Number(env.RESERVE_SOL ?? 0.05), desks);
  const totalSol = legs.reduce((a, l) => a + l.lamports, 0) / LAMPORTS_PER_SOL;
  if (!legs.length) return log("no-desk-ready", { hint: "set route, routeShare and solanaDeposit on a desk in config/treasury.json" });
  if (totalSol < Number(env.MIN_SEND_SOL ?? 0.5)) return log("below-minimum", { availableSol: totalSol });
  const solUsd = Number((await jup(`/quote?inputMint=${SOL_MINT}&outputMint=${USDC_MINT.toBase58()}&amount=${LAMPORTS_PER_SOL}&slippageBps=50`)).outAmount) / 1e6;

  for (const { desk, lamports } of legs) {
    const to = new PublicKey(desk.solanaDeposit!);
    if (desk.route === "sol") {
      log(live ? "sending-sol" : "would-send-sol", { desk: desk.label, sol: lamports / LAMPORTS_PER_SOL, usd: (lamports / LAMPORTS_PER_SOL) * solUsd, to: desk.solanaDeposit });
      if (live) {
        const sig = await send(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: to, lamports })), wallet);
        log("sent-sol", { desk: desk.label, signature: sig });
      }
    } else {
      const quote = await jup(`/quote?inputMint=${SOL_MINT}&outputMint=${USDC_MINT.toBase58()}&amount=${lamports}&slippageBps=100`);
      const usdc = Number(quote.outAmount) / 1e6;
      log(live ? "swapping" : "would-swap-and-send-usdc", { desk: desk.label, sol: lamports / LAMPORTS_PER_SOL, usdc, to: desk.solanaDeposit });
      if (!live) continue;
      if (usdc < 5) { log("skipped", { desk: desk.label, reason: "Lighter's minimum deposit is 5 USDC" }); continue; }
      const { swapTransaction } = await jup("/swap", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ quoteResponse: quote, userPublicKey: feeAddr, wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true, prioritizationFeeLamports: "auto" }),
      });
      const swapSig = await send(conn, VersionedTransaction.deserialize(Buffer.from(swapTransaction, "base64")), wallet);
      const fromAta = getAssociatedTokenAddressSync(USDC_MINT, wallet.publicKey);
      const bal = await conn.getTokenAccountBalance(fromAta);
      const amount = BigInt(bal.value.amount);
      const toAta = getAssociatedTokenAddressSync(USDC_MINT, to, true);
      const sig = await send(conn, new Transaction().add(
        createAssociatedTokenAccountIdempotentInstruction(wallet.publicKey, toAta, to, USDC_MINT),
        createTransferCheckedInstruction(fromAta, USDC_MINT, toAta, wallet.publicKey, amount, 6),
      ), wallet);
      log("sent-usdc", { desk: desk.label, usdc: Number(amount) / 1e6, swap: swapSig, signature: sig });
    }
  }
  log("record-it", { hint: `cd bot && python -m equinox_bot deposit ${Math.round(totalSol * solUsd)} "fees routed"`, usd: totalSol * solUsd });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(JSON.stringify({ event: "error", error: String(e?.message ?? e) })); process.exit(1); });
}
