// Buyback & burn: spends the buyback wallet's SOL on EQX through Jupiter, then burns every EQX it holds.
//
//   npm run buyback                    # dry run: quotes and simulates each clip, sends nothing
//   LIVE=1 npm run buyback             # swaps and burns for real
//
// Env (server or your machine only, never the site):
//   BUYBACK_KEY           the buyback wallet's secret key: base58, or a JSON byte array as solana-keygen writes it
//   SOLANA_RPC            a keyed RPC (Helius etc.); the public one works but is slow and rate-limited
//   SPEND_SOL             SOL to spend (default: everything above RESERVE_SOL)
//   RESERVE_SOL           SOL always kept for fees (default 0.02)
//   SLIPPAGE_BPS          max slippage on each swap (default 100 = 1%)
//   MAX_PRICE_IMPACT_PCT  skip a clip whose quote moves the price more than this (default 1)
//   CLIP_SOL              spend at most this much SOL per swap (default 0.5)
//   CLIP_DELAY_S          seconds between clips (default 20)
//
// The wallet must match the buyback address in config/treasury.json, so a wrong key can't spend the wrong wallet,
// and the mint is always config's token.mint. Every Jupiter transaction is checked before signing: our wallet is
// the only signer, only the expected programs are called, and a simulation must spend no more SOL than the clip
// (plus fees) and deliver at least the quote's minimum EQX to our own token account.
import { Connection, Keypair, PublicKey, Transaction, VersionedTransaction, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { createBurnCheckedInstruction, getAccount, getAssociatedTokenAddressSync, getMint, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import bs58 from "bs58";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { JUPITER_PROGRAMS, checkTx, lookupTables, resolve, sendAndConfirm, simulateAndCheck } from "./solana.js";

const SOL_MINT = "So11111111111111111111111111111111111111112";
const JUP = "https://lite-api.jup.ag/swap/v1";
const FEE_ALLOWANCE = 0.01 * LAMPORTS_PER_SOL; // network fees, priority fee and a new token account's rent

export function parseKey(raw: string): Keypair {
  const s = raw.trim();
  if (!s) throw new Error("BUYBACK_KEY is not set");
  const bytes = s.startsWith("[") ? Uint8Array.from(JSON.parse(s)) : bs58.decode(s);
  if (bytes.length !== 64) throw new Error("BUYBACK_KEY must be a 64-byte secret key");
  return Keypair.fromSecretKey(bytes);
}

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

/** The mint always comes from config; an EQX_MINT that disagrees is refused rather than used. */
export function resolveMint(configMint: string, envMint?: string): string {
  if (!configMint) throw new Error("Set token.mint in config/treasury.json");
  if (envMint && envMint !== configMint) throw new Error(`EQX_MINT ${envMint} doesn't match config's token.mint ${configMint}`);
  return configMint;
}

async function jup(path: string, init?: RequestInit) {
  const r = await fetch(`${JUP}${path}`, { ...init, signal: AbortSignal.timeout(20_000) });
  const j = await r.json();
  if (!r.ok || j.error) throw new Error(`Jupiter: ${j.error ?? r.status}`);
  return j;
}

export async function main(env = process.env) {
  const cfg = JSON.parse(readFileSync(new URL("../config/treasury.json", import.meta.url), "utf8"));
  const mint = resolveMint(String(cfg.token.mint || ""), env.EQX_MINT);
  const expected = String(cfg.wallets.find((w: any) => w.role === "buyback")?.address || "");
  if (!expected) throw new Error("Set the buyback wallet's address in config/treasury.json first");
  const wallet = parseKey(env.BUYBACK_KEY || "");
  if (wallet.publicKey.toBase58() !== expected) throw new Error(`BUYBACK_KEY is ${wallet.publicKey.toBase58()}, not the configured buyback wallet ${expected}`);
  const live = env.LIVE === "1";
  const conn = new Connection(env.SOLANA_RPC || "https://api.mainnet-beta.solana.com", "confirmed");
  const log = (event: string, kw: object = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), event, live, ...kw }));
  const slippage = Number(env.SLIPPAGE_BPS || 100);
  const maxImpact = Number(env.MAX_PRICE_IMPACT_PCT || 1);
  const delay = Number(env.CLIP_DELAY_S ?? 20);

  const mintKey = new PublicKey(mint);
  const info = await conn.getAccountInfo(mintKey);
  if (!info) throw new Error("Mint not found");
  const program = info.owner.equals(TOKEN_2022_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
  const ata = getAssociatedTokenAddressSync(mintKey, wallet.publicKey, false, program);

  // 1. Swap SOL for EQX, in clips.
  const balance = await conn.getBalance(wallet.publicKey);
  const lamports = spendable(balance, Number(env.RESERVE_SOL || 0.02), env.SPEND_SOL ? Number(env.SPEND_SOL) : undefined);
  if (lamports <= 0) log("nothing-to-spend", { balanceSol: balance / LAMPORTS_PER_SOL });
  const parts = clips(lamports, Number(env.CLIP_SOL || 0.5));
  for (const [i, clip] of parts.entries()) {
    const quote = await jup(`/quote?inputMint=${SOL_MINT}&outputMint=${mint}&amount=${clip}&slippageBps=${slippage}`);
    log("quote", { clip: i + 1, of: parts.length, spendSol: clip / LAMPORTS_PER_SOL, outAmount: quote.outAmount, minOut: quote.otherAmountThreshold, priceImpactPct: quote.priceImpactPct });
    if (impactTooHigh(quote.priceImpactPct, maxImpact)) {
      log("stopped", { reason: `price impact above ${maxImpact}%; the rest stays in the wallet for a later run` });
      break;
    }
    const { swapTransaction, lastValidBlockHeight } = await jup("/swap", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ quoteResponse: quote, userPublicKey: wallet.publicKey.toBase58(), wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true, prioritizationFeeLamports: "auto" }),
    });
    const tx = VersionedTransaction.deserialize(Buffer.from(swapTransaction, "base64"));
    checkTx(resolve(tx, await lookupTables(conn, tx)), wallet.publicKey, JUPITER_PROGRAMS, [mintKey]);
    const sim = await simulateAndCheck(conn, tx, wallet.publicKey, { maxSolSpent: clip + FEE_ALLOWANCE, token: { account: ata, minIncrease: BigInt(quote.otherAmountThreshold) } });
    log(live ? "simulated" : "would-swap", { clip: i + 1, simulatedTokens: String(sim.gained) });
    if (!live) continue;
    const sig = await sendAndConfirm(conn, tx, wallet, lastValidBlockHeight);
    log("swapped", { clip: i + 1, signature: sig });
    if (i < parts.length - 1 && delay > 0) await new Promise((r) => setTimeout(r, delay * 1000));
  }

  // 2. Burn every EQX the wallet holds (classic SPL or Token-2022, whichever the mint uses).
  const { decimals } = await getMint(conn, mintKey, "confirmed", program);
  const accounts = await conn.getTokenAccountsByOwner(wallet.publicKey, { mint: mintKey, programId: program });
  let burned = 0n;
  const tx = new Transaction();
  for (const a of accounts.value) {
    const acct = await getAccount(conn, a.pubkey, "confirmed", program);
    if (acct.amount === 0n) continue;
    tx.add(createBurnCheckedInstruction(a.pubkey, mintKey, wallet.publicKey, acct.amount, decimals, [], program));
    burned += acct.amount;
  }
  const ui = Number(burned) / 10 ** decimals;
  if (!burned) return log("nothing-to-burn");
  if (!live) return log("would-burn", { tokens: ui });
  const sig = await sendAndConfirm(conn, tx, wallet);
  log("burned", { tokens: ui, signature: sig });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(JSON.stringify({ event: "error", error: String(e?.message ?? e) })); process.exit(1); });
}
