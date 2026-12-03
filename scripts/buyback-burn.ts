// Buyback & burn: spends the buyback wallet's SOL on EQX through Jupiter, then burns every EQX it holds.
//
//   npm run buyback                    # dry run: prints the quote, sends nothing
//   LIVE=1 npm run buyback             # swaps and burns for real
//
// Env (server or your machine only, never the site):
//   BUYBACK_KEY      the buyback wallet's secret key: base58, or a JSON byte array as solana-keygen writes it
//   SOLANA_RPC       a keyed RPC (Helius etc.); the public one works but is slow and rate-limited
//   SPEND_SOL        SOL to spend (default: everything above RESERVE_SOL)
//   RESERVE_SOL      SOL always kept for fees (default 0.02)
//   SLIPPAGE_BPS     max slippage on the swap (default 300 = 3%)
//
// The wallet must match the buyback address in config/treasury.json, so a wrong key can't spend the wrong wallet.
import { Connection, Keypair, PublicKey, Transaction, VersionedTransaction, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { createBurnCheckedInstruction, getAccount, getMint, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import bs58 from "bs58";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SOL_MINT = "So11111111111111111111111111111111111111112";
const JUP = "https://lite-api.jup.ag/swap/v1";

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

async function jup(path: string, init?: RequestInit) {
  const r = await fetch(`${JUP}${path}`, { ...init, signal: AbortSignal.timeout(20_000) });
  const j = await r.json();
  if (!r.ok || j.error) throw new Error(`Jupiter: ${j.error ?? r.status}`);
  return j;
}

export async function main(env = process.env) {
  const cfg = JSON.parse(readFileSync(new URL("../config/treasury.json", import.meta.url), "utf8"));
  const mint = String(env.EQX_MINT || cfg.token.mint || "");
  const expected = String(cfg.wallets.find((w: any) => w.role === "buyback")?.address || "");
  if (!mint) throw new Error("Set token.mint in config/treasury.json (or EQX_MINT)");
  if (!expected) throw new Error("Set the buyback wallet's address in config/treasury.json first");
  const wallet = parseKey(env.BUYBACK_KEY || "");
  if (wallet.publicKey.toBase58() !== expected) throw new Error(`BUYBACK_KEY is ${wallet.publicKey.toBase58()}, not the configured buyback wallet ${expected}`);
  const live = env.LIVE === "1";
  const conn = new Connection(env.SOLANA_RPC || "https://api.mainnet-beta.solana.com", "confirmed");
  const log = (event: string, kw: object = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), event, live, ...kw }));

  // 1. Swap SOL for EQX.
  const balance = await conn.getBalance(wallet.publicKey);
  const lamports = spendable(balance, Number(env.RESERVE_SOL ?? 0.02), env.SPEND_SOL ? Number(env.SPEND_SOL) : undefined);
  if (lamports > 0) {
    const quote = await jup(`/quote?inputMint=${SOL_MINT}&outputMint=${mint}&amount=${lamports}&slippageBps=${Number(env.SLIPPAGE_BPS ?? 300)}`);
    log("quote", { spendSol: lamports / LAMPORTS_PER_SOL, outAmount: quote.outAmount, priceImpactPct: quote.priceImpactPct });
    if (live) {
      const { swapTransaction } = await jup("/swap", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ quoteResponse: quote, userPublicKey: wallet.publicKey.toBase58(), wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true, prioritizationFeeLamports: "auto" }),
      });
      const tx = VersionedTransaction.deserialize(Buffer.from(swapTransaction, "base64"));
      tx.sign([wallet]);
      const sig = await conn.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
      const bh = await conn.getLatestBlockhash();
      await conn.confirmTransaction({ signature: sig, ...bh }, "confirmed");
      log("swapped", { signature: sig });
    }
  } else {
    log("nothing-to-spend", { balanceSol: balance / LAMPORTS_PER_SOL });
  }

  // 2. Burn every EQX the wallet holds (classic SPL or Token-2022, whichever the mint uses).
  const mintKey = new PublicKey(mint);
  const info = await conn.getAccountInfo(mintKey);
  if (!info) throw new Error("Mint not found");
  const program = info.owner.equals(TOKEN_2022_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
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
  const sig = await conn.sendTransaction(tx, [wallet]);
  const bh = await conn.getLatestBlockhash();
  await conn.confirmTransaction({ signature: sig, ...bh }, "confirmed");
  log("burned", { tokens: ui, signature: sig });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(JSON.stringify({ event: "error", error: String(e?.message ?? e) })); process.exit(1); });
}
