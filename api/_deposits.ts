// Every deposit of routed fees, read from chain, for the bot's ledger (EQX_DEPOSITS_URL): SOL the fee wallet sent
// to Hyperliquid's Solana deposit address, and USDC it sent to Lighter's. Each is keyed by its transaction
// signature, so the bot books it exactly once, however often it reads this. Nothing is stored anywhere.
// A SOL deposit is valued at the open of Hyperliquid's hourly SOL candle it landed in (fixed once the hour starts).
import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { makeClients, type TreasuryConfig } from "./_treasury.js";
import { LIGHTER_MIN_USDC, USDC_MINT } from "./_route.js";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Clients = ReturnType<typeof makeClients>;

export type ChainDeposit = { id: string; t: number; desk: string; venue: "hyperliquid" | "lighter"; usd: number; sol?: number; usdc?: number; url: string };
export type Deposits = { updatedAt: number; tracking: boolean; complete: boolean; feeWallet: string | null; buyback: string | null; deposits: ChainDeposit[] };

const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

/** Signatures newest first, back to `sinceMs` (or the start of the address's history), at most `maxTx`. */
async function signatures(c: Clients, address: string, maxTx: number, sinceMs = 0) {
  const out: { signature: string; blockTime: number }[] = [];
  let before: string | undefined, seen = 0, complete = false;
  while (seen < maxTx && !complete) {
    const limit = Math.min(1000, maxTx - seen);
    const page: any[] = await c.rpc("getSignaturesForAddress", [address, { limit, ...(before ? { before } : {}) }]);
    if (!page?.length) { complete = true; break; }
    seen += page.length;
    for (const s of page) {
      if (sinceMs && num(s.blockTime) && num(s.blockTime) * 1000 < sinceMs) { complete = true; break; }
      if (!s.err) out.push({ signature: s.signature, blockTime: num(s.blockTime) });
    }
    before = page[page.length - 1].signature;
    if (page.length < limit) complete = true;
  }
  return { sigs: out, complete };
}

/** Parsed transfers in a transaction (top-level and inner) matching `pick`, summed. */
async function transfers(c: Clients, sigs: { signature: string; blockTime: number }[], pick: (ix: any) => number) {
  const out: { signature: string; t: number; amount: number }[] = [];
  const opts = { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" };
  let missing = 0;
  for (let i = 0; i < sigs.length; i += 50) {
    const txs = await c.rpcBatch(sigs.slice(i, i + 50).map((s) => ["getTransaction", [s.signature, opts]] as [string, unknown[]]));
    txs.forEach((tx: any, k: number) => {
      if (!tx) { missing++; return; }
      if (!tx.meta || tx.meta.err) return;
      const ixs = [...(tx.transaction?.message?.instructions ?? []), ...(tx.meta.innerInstructions ?? []).flatMap((x: any) => x.instructions ?? [])];
      const amount = ixs.reduce((a: number, ix: any) => a + pick(ix), 0);
      if (amount > 0) out.push({ signature: sigs[i + k].signature, t: (num(tx.blockTime) || sigs[i + k].blockTime) * 1000, amount });
    });
  }
  return { list: out, missing };
}

/** Opening price of each hourly SOL candle on Hyperliquid covering `times` (ms), keyed by the hour's start. */
export async function solHourOpens(c: Clients, times: number[]): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (!times.length) return out;
  const H = 3_600_000;
  const start = Math.floor(Math.min(...times) / H) * H, end = Math.max(...times);
  for (let from = start; from <= end; from += 5000 * H) {
    const rows: any[] = await c.hl({ type: "candleSnapshot", req: { coin: "SOL", interval: "1h", startTime: from, endTime: Math.min(end, from + 5000 * H - 1) } });
    for (const r of Array.isArray(rows) ? rows : []) if (num(r.o) > 0) out.set(num(r.t), num(r.o));
  }
  return out;
}

/** `since` (ms) limits the read to deposits from then on: the bot asks for the last few days, not all of history. */
export async function loadDeposits(cfg: TreasuryConfig, fetchImpl: Fetch, solanaRpc: string, opts: { now?: number; hlMinSol?: number; maxTx?: number; since?: number } = {}): Promise<Deposits> {
  const now = opts.now ?? Date.now();
  const c = makeClients(fetchImpl, solanaRpc);
  const fee = cfg.wallets.find((w) => w.role === "fees")?.address || null;
  const buyback = cfg.wallets.find((w) => w.role === "buyback")?.address || null;
  const empty: Deposits = { updatedAt: now, tracking: false, complete: true, feeWallet: fee, buyback, deposits: [] };
  if (!fee) return empty;
  const hlMin = opts.hlMinSol ?? 0.2;
  const deposits: ChainDeposit[] = [];
  let complete = true, tracking = false;
  const H = 3_600_000;

  for (const w of cfg.wallets) {
    if (w.role !== "strategy" || w.planned || !w.solanaDeposit) continue;
    let to: PublicKey;
    try { to = new PublicKey(w.solanaDeposit); } catch { continue; }
    if (w.chain === "hyperliquid") {
      tracking = true;
      // the Unit address is ours alone, so its history is short; only SOL sent by the fee wallet counts
      const s = await signatures(c, to.toBase58(), opts.maxTx ?? 5000, opts.since);
      const { list, missing } = await transfers(c, s.sigs, (ix) => {
        const p = ix?.parsed;
        return ix?.program === "system" && p?.type === "transfer" && p.info?.source === fee && p.info?.destination === to.toBase58() ? num(p.info.lamports) / 1e9 : 0;
      });
      complete &&= s.complete && !missing;
      const credited = list.filter((x) => x.amount + 1e-9 >= hlMin); // Unit doesn't credit less than its minimum
      const opens = await solHourOpens(c, credited.map((x) => x.t));
      for (const x of credited) {
        const px = opens.get(Math.floor(x.t / H) * H);
        if (!px) { complete = false; continue; } // no price yet: left out rather than valued wrong
        deposits.push({ id: x.signature, t: x.t, desk: w.id, venue: "hyperliquid", usd: Math.round(x.amount * px * 100) / 100, sol: x.amount, url: `https://solscan.io/tx/${x.signature}` });
      }
    }
    if (w.chain === "lighter") {
      tracking = true;
      const ata = getAssociatedTokenAddressSync(USDC_MINT, to, true).toBase58();
      const s = await signatures(c, ata, opts.maxTx ?? 5000, opts.since);
      const { list, missing } = await transfers(c, s.sigs, (ix) => {
        const p = ix?.parsed;
        if ((ix?.program !== "spl-token") || (p?.type !== "transferChecked" && p?.type !== "transfer") || p.info?.destination !== ata) return 0;
        if (p.info.authority !== fee && p.info.multisigAuthority !== fee) return 0;
        if (p.type === "transferChecked" && p.info.mint !== USDC_MINT.toBase58()) return 0;
        return p.info.tokenAmount ? num(p.info.tokenAmount.uiAmount) : num(p.info.amount) / 1e6;
      });
      complete &&= s.complete && !missing;
      for (const x of list) {
        if (x.amount < LIGHTER_MIN_USDC) continue;
        const id = deposits.some((d) => d.id === x.signature) ? `${x.signature}:${w.id}` : x.signature;
        deposits.push({ id, t: x.t, desk: w.id, venue: "lighter", usd: Math.round(x.amount * 100) / 100, usdc: x.amount, url: `https://solscan.io/tx/${x.signature}` });
      }
    }
  }
  deposits.sort((a, b) => a.t - b.t);
  return { updatedAt: now, tracking, complete, feeWallet: fee, buyback, deposits };
}
