// Finds $EQX's mint from chain: the coin the fee wallet launched on pump.fun. It reads the fee wallet's history,
// oldest first, for a pump.fun `create` or `create_v2` instruction with the configured symbol whose `user` (the
// payer, a signer) is the fee wallet, in a transaction the fee wallet signed, then checks the coin's bonding curve
// on chain: its creator must be the fee wallet. Naming the fee wallet as `creator` isn't enough: anyone can do that
// in a coin of their own and mention the fee wallet in the transaction; only the fee wallet can sign as `user`.
// Before launch there is none and the site stays in its "launching soon" state.
import { PublicKey } from "@solana/web3.js";
import bs58 from "bs58";

type Rpc = (method: string, params: unknown[]) => Promise<any>;
type RpcBatch = (calls: [string, unknown[]][]) => Promise<any[]>;

export const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
// Anchor discriminators: sha256("global:create")[0..8], sha256("global:create_v2")[0..8], sha256("account:BondingCurve")[0..8]
const CREATE = [24, 30, 200, 40, 5, 28, 7, 119];
const CREATE_V2 = [214, 144, 76, 236, 95, 139, 49, 180];
const BONDING_CURVE = [23, 183, 248, 55, 96, 216, 172, 96];
const CURVE_CREATOR_OFFSET = 8 + 5 * 8 + 1; // discriminator, five u64 reserves, `complete`

const same = (a: Uint8Array, b: number[]) => b.every((x, i) => a[i] === x);

export type PumpCreate = { mint: string; user: string; creator: string; name: string; symbol: string; v2: boolean };

/** A pump.fun create instruction (accounts and data as jsonParsed returns an unparsed instruction), or null. */
export function parseCreate(ix: { programId?: string; accounts?: string[]; data?: string }): PumpCreate | null {
  if (ix?.programId !== PUMP_PROGRAM || !ix.data || !Array.isArray(ix.accounts)) return null;
  let d: Uint8Array;
  try { d = bs58.decode(ix.data); } catch { return null; }
  const v2 = same(d, CREATE_V2);
  if (!v2 && !same(d, CREATE)) return null;
  const view = new DataView(d.buffer, d.byteOffset, d.byteLength);
  let o = 8;
  const str = () => {
    const n = view.getUint32(o, true);
    if (n > 1000 || o + 4 + n > d.length) throw new Error("bad string");
    const s = new TextDecoder().decode(d.subarray(o + 4, o + 4 + n));
    o += 4 + n;
    return s;
  };
  try {
    const name = str(), symbol = str();
    str(); // uri
    if (o + 32 > d.length) return null;
    const creator = new PublicKey(d.subarray(o, o + 32)).toBase58();
    // accounts: create = [mint, mint_authority, bonding_curve, associated_bonding_curve, global, mpl_token_metadata, metadata, user, ...]
    //           create_v2 = [mint, mint_authority, bonding_curve, associated_bonding_curve, global, user, ...]
    const user = ix.accounts[v2 ? 5 : 7];
    const mint = ix.accounts[0];
    if (!mint || !user) return null;
    return { mint, user, creator, name, symbol, v2 };
  } catch {
    return null;
  }
}

export function bondingCurveAddress(mint: string): string {
  return PublicKey.findProgramAddressSync([Buffer.from("bonding-curve"), new PublicKey(mint).toBuffer()], new PublicKey(PUMP_PROGRAM))[0].toBase58();
}

/** The creator recorded in a bonding curve account (owner pump.fun, BondingCurve discriminator), or null. */
export function curveCreator(owner: string, data: Uint8Array): string | null {
  if (owner !== PUMP_PROGRAM || data.length < CURVE_CREATOR_OFFSET + 32 || !same(data, BONDING_CURVE)) return null;
  return new PublicKey(data.subarray(CURVE_CREATOR_OFFSET, CURVE_CREATOR_OFFSET + 32)).toBase58();
}

export type Detected = { mint: string | null; signature?: string; scanned: number; complete: boolean };

/**
 * The mint of the first coin with `symbol` that `feeWallet` launched on pump.fun and that pump.fun records it as
 * the creator of. Reads up to `maxTx` of the wallet's transactions (newest pages first, then checks oldest first).
 */
export async function detectMint(rpc: Rpc, rpcBatch: RpcBatch, feeWallet: string, symbol: string, maxTx = 20_000): Promise<Detected> {
  const sigs: string[] = [];
  let before: string | undefined, seen = 0, complete = false;
  while (seen < maxTx) {
    const limit = Math.min(1000, maxTx - seen);
    const page: any[] = await rpc("getSignaturesForAddress", [feeWallet, { limit, ...(before ? { before } : {}) }]);
    if (!page?.length) { complete = true; break; }
    seen += page.length;
    for (const s of page) if (!s.err) sigs.push(s.signature);
    before = page[page.length - 1].signature;
    if (page.length < limit) { complete = true; break; }
  }
  sigs.reverse(); // oldest first: the launch comes before the claims
  const opts = { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" };
  const want = symbol.trim().toUpperCase();
  for (let i = 0; i < sigs.length; i += 50) {
    const txs = await rpcBatch(sigs.slice(i, i + 50).map((s) => ["getTransaction", [s, opts]] as [string, unknown[]]));
    for (const [k, tx] of txs.entries()) {
      if (!tx?.meta || tx.meta.err) continue;
      const keys: any[] = tx.transaction?.message?.accountKeys ?? [];
      if (!keys.some((k) => typeof k === "object" && k?.pubkey === feeWallet && k.signer === true)) continue;
      const ixs = [...(tx.transaction?.message?.instructions ?? []), ...(tx.meta.innerInstructions ?? []).flatMap((x: any) => x.instructions ?? [])];
      for (const ix of ixs) {
        const c = parseCreate(ix);
        if (!c || c.user !== feeWallet || c.creator !== feeWallet) continue;
        if (want && c.symbol.trim().toUpperCase() !== want) continue;
        const acct = await rpc("getAccountInfo", [bondingCurveAddress(c.mint), { encoding: "base64", commitment: "confirmed" }]).catch(() => null);
        const v = acct?.value;
        if (!v) continue;
        const creator = curveCreator(String(v.owner), Buffer.from(v.data?.[0] ?? "", "base64"));
        if (creator === feeWallet) return { mint: c.mint, signature: sigs[i + k], scanned: sigs.length, complete };
      }
    }
  }
  return { mint: null, scanned: sigs.length, complete };
}
