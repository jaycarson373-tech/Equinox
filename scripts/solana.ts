// Shared by the fee router and the buyback: check a transaction someone else built (PumpPortal, Jupiter)
// before signing it, simulate it, and confirm it for real (a landed transaction can still have failed).
import {
  ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, Transaction, VersionedTransaction,
  type AddressLookupTableAccount, type BlockhashWithExpiryBlockHeight,
} from "@solana/web3.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID, NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";

export const PROGRAMS = {
  computeBudget: ComputeBudgetProgram.programId.toBase58(),
  system: SystemProgram.programId.toBase58(),
  token: TOKEN_PROGRAM_ID.toBase58(),
  token2022: TOKEN_2022_PROGRAM_ID.toBase58(),
  ata: ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
  jupiter: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
  pump: "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
  pumpAmm: "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA",
  pumpFees: "pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ",
};
const BASE = [PROGRAMS.computeBudget, PROGRAMS.system, PROGRAMS.token, PROGRAMS.token2022, PROGRAMS.ata];
/** Top-level programs a Jupiter swap may call. The route's own hops run inside Jupiter's program. */
export const JUPITER_PROGRAMS = new Set([...BASE, PROGRAMS.jupiter]);
/** Top-level programs PumpPortal's collectCreatorFee may call (bonding curve and PumpSwap vaults). */
export const CLAIM_PROGRAMS = new Set([...BASE, PROGRAMS.pump, PROGRAMS.pumpAmm, PROGRAMS.pumpFees]);

export type Resolved = { payer: string; signers: number; instructions: { program: string; accounts: string[]; data: Uint8Array }[] };

/** Every instruction with its program and account addresses, lookup tables resolved. */
export function resolve(tx: VersionedTransaction, tables: AddressLookupTableAccount[] = []): Resolved {
  const msg = tx.message;
  const keys = msg.getAccountKeys({ addressLookupTableAccounts: tables });
  const at = (i: number) => keys.get(i)!.toBase58();
  return {
    payer: at(0),
    signers: msg.header.numRequiredSignatures,
    instructions: msg.compiledInstructions.map((ix) => ({ program: at(ix.programIdIndex), accounts: ix.accountKeyIndexes.map(at), data: ix.data })),
  };
}

/**
 * Refuse a transaction that does anything beyond what we asked for: another fee payer or signer, a program
 * outside `programs`, a top-level SOL transfer to anyone but our own token accounts, or any top-level token
 * instruction other than wrapping/unwrapping our own SOL. Programs (Jupiter, pump) are then held to their
 * results by `simulateAndCheck`.
 */
export function checkTx(r: Resolved, wallet: PublicKey, programs: Set<string>, mints: PublicKey[]) {
  const me = wallet.toBase58();
  if (r.payer !== me) throw new Error(`transaction fee payer is ${r.payer}, not ${me}`);
  if (r.signers !== 1) throw new Error(`transaction wants ${r.signers} signers; only ours is expected`);
  const ours = new Set([me]);
  for (const m of [NATIVE_MINT, ...mints]) for (const prog of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) ours.add(getAssociatedTokenAddressSync(m, wallet, false, prog).toBase58());
  const mintSet = new Set([NATIVE_MINT, ...mints].map((m) => m.toBase58()));
  for (const ix of r.instructions) {
    if (!programs.has(ix.program)) throw new Error(`transaction calls an unexpected program ${ix.program}`);
    if (ix.program === PROGRAMS.system) {
      const kind = ix.data.length >= 4 ? new DataView(ix.data.buffer, ix.data.byteOffset, 4).getUint32(0, true) : -1;
      if (kind !== 2 || ix.accounts[0] !== me || !ours.has(ix.accounts[1])) throw new Error("transaction moves SOL somewhere other than our own accounts");
    }
    if (ix.program === PROGRAMS.token || ix.program === PROGRAMS.token2022) {
      const kind = ix.data[0];
      const ok = kind === 17 /* SyncNative */ || (kind === 9 /* CloseAccount */ && ix.accounts[1] === me && ix.accounts[2] === me);
      if (!ok || !ours.has(ix.accounts[0])) throw new Error(`transaction has an unexpected token instruction (${kind})`);
    }
    if (ix.program === PROGRAMS.ata) {
      // create / createIdempotent: [payer, ata, owner, mint, system, token program]
      if (ix.accounts[2] !== me || !mintSet.has(ix.accounts[3])) throw new Error("transaction creates a token account we didn't ask for");
    }
  }
}

export async function lookupTables(conn: Connection, tx: VersionedTransaction) {
  const out: AddressLookupTableAccount[] = [];
  for (const l of tx.message.addressTableLookups) {
    const t = (await conn.getAddressLookupTable(l.accountKey)).value;
    if (!t) throw new Error(`lookup table ${l.accountKey.toBase58()} not found`);
    out.push(t);
  }
  return out;
}

/** Token amount in a raw SPL (or Token-2022) account, 0 when it doesn't exist. */
export function tokenAmount(data: Buffer | null | undefined): bigint {
  return data && data.length >= 72 ? data.readBigUInt64LE(64) : 0n;
}

export type Expect = { maxSolSpent: number; token?: { account: PublicKey; minIncrease: bigint } };

/** Simulate, then hold the result to what we expect: at most `maxSolSpent` lamports out of the wallet,
 *  and at least `minIncrease` more of the token in our account. */
export async function simulateAndCheck(conn: Connection, tx: VersionedTransaction, wallet: PublicKey, expect: Expect) {
  const addrs = [wallet, ...(expect.token ? [expect.token.account] : [])];
  const pre = await conn.getMultipleAccountsInfo(addrs, "confirmed");
  const sim = await conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", accounts: { encoding: "base64", addresses: addrs.map((a) => a.toBase58()) } });
  if (sim.value.err) throw new Error(`simulation failed: ${JSON.stringify(sim.value.err)} ${(sim.value.logs ?? []).slice(-3).join(" | ")}`);
  const post = sim.value.accounts ?? [];
  return verifySimulation(pre.map((a) => a && { lamports: a.lamports, data: a.data }),
    post.map((a) => a && { lamports: a.lamports, data: Buffer.from(a.data[0], "base64") }), expect);
}

type Snap = { lamports: number; data: Buffer } | null;
export function verifySimulation(pre: Snap[], post: Snap[], expect: Expect) {
  const spent = (pre[0]?.lamports ?? 0) - (post[0]?.lamports ?? 0);
  if (spent > expect.maxSolSpent) throw new Error(`simulation spends ${spent} lamports, more than the ${expect.maxSolSpent} expected`);
  let gained = 0n;
  if (expect.token) {
    gained = tokenAmount(post[1]?.data) - tokenAmount(pre[1]?.data);
    if (gained < expect.token.minIncrease) throw new Error(`simulation delivers ${gained} token units, under the ${expect.token.minIncrease} minimum`);
  }
  return { spentLamports: spent, gained };
}

/** Wait for the transaction and throw if it failed on chain. */
export async function confirmOrThrow(conn: Connection, signature: string, bh: BlockhashWithExpiryBlockHeight) {
  const res = await conn.confirmTransaction({ signature, ...bh }, "confirmed");
  if (res.value.err) throw new Error(`transaction ${signature} failed: ${JSON.stringify(res.value.err)}`);
  return signature;
}

/** Sign, send and confirm. A legacy transaction gets a fresh blockhash; a prebuilt one keeps its own. */
export async function sendAndConfirm(conn: Connection, tx: Transaction | VersionedTransaction, signer: Keypair, lastValidBlockHeight?: number) {
  if (tx instanceof VersionedTransaction) {
    const bh = { blockhash: tx.message.recentBlockhash, lastValidBlockHeight: lastValidBlockHeight ?? (await conn.getLatestBlockhash()).lastValidBlockHeight };
    tx.sign([signer]);
    const sig = await conn.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
    return confirmOrThrow(conn, sig, bh);
  }
  const bh = await conn.getLatestBlockhash();
  tx.recentBlockhash = bh.blockhash;
  tx.feePayer = signer.publicKey;
  tx.sign(signer);
  const sig = await conn.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
  return confirmOrThrow(conn, sig, bh);
}
