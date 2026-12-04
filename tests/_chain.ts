// A fake network for the setup, mint, deposit and cron tests: a Solana RPC over a few maps, Unit, the bot's
// status and Hyperliquid's SOL candles. Not a test file itself (vitest only runs *.test.ts).
import { createSign, generateKeyPairSync } from "node:crypto";
import { Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import { PUMP_PROGRAM, bondingCurveAddress } from "../api/_mint";

export const H = 3_600_000;
export type Sig = { signature: string; err?: unknown; blockTime?: number };

export function guardians(n = 3) {
  return Array.from({ length: n }, (_, i) => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
    const hex = "04" + Buffer.from(jwk.x, "base64url").toString("hex") + Buffer.from(jwk.y, "base64url").toString("hex");
    return { nodeId: `node-${i}`, publicKey: hex, privateKey };
  });
}

/** Unit's answer for a Solana deposit address, signed (legacy payload) by `signers`. */
export function unitAnswer(hl: string, address: string, signers: ReturnType<typeof guardians>) {
  const signatures: Record<string, string> = {};
  for (const g of signers) {
    const s = createSign("sha256");
    s.update(`${g.nodeId}:${[hl, "hyperliquid", "sol", address, "solana", "deposit"].join("-")}`);
    signatures[g.nodeId] = s.sign({ key: g.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64");
  }
  return { address, signatures, status: "OK" };
}

const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const str = (s: string) => Buffer.concat([u32(Buffer.byteLength(s)), Buffer.from(s)]);

/** A pump.fun create (or create_v2) instruction as jsonParsed shows an unparsed one. */
export function createIx(o: { mint: string; user: string; creator?: string; symbol?: string; v2?: boolean }) {
  const disc = o.v2 ? [214, 144, 76, 236, 95, 139, 49, 180] : [24, 30, 200, 40, 5, 28, 7, 119];
  const data = Buffer.concat([Buffer.from(disc), str("Equinox"), str(o.symbol ?? "EQX"), str("https://x/meta.json"), new PublicKey(o.creator ?? o.user).toBuffer(), ...(o.v2 ? [Buffer.from([0, 0, 0, 0])] : [])]);
  const filler = () => Keypair.generate().publicKey.toBase58();
  const accounts = o.v2
    ? [o.mint, filler(), bondingCurveAddress(o.mint), filler(), filler(), o.user, filler(), filler(), filler(), filler()]
    : [o.mint, filler(), bondingCurveAddress(o.mint), filler(), filler(), filler(), filler(), o.user, filler(), filler()];
  return { programId: PUMP_PROGRAM, accounts, data: bs58.encode(data) };
}

/** A bonding curve account owned by pump.fun recording `creator`. */
export function curveAccount(creator: string) {
  const d = Buffer.alloc(150);
  Buffer.from([23, 183, 248, 55, 96, 216, 172, 96]).copy(d, 0);
  new PublicKey(creator).toBuffer().copy(d, 49);
  return { owner: PUMP_PROGRAM, data: [d.toString("base64"), "base64"] };
}

export type Chain = {
  sigs: Record<string, Sig[]>;            // address -> newest first
  txs: Record<string, any>;               // signature -> jsonParsed transaction
  accounts: Record<string, any>;          // address -> account value
  balances?: Record<string, number>;
  unit?: Record<string, any>;             // hl address -> Unit answer
  bot?: any;                              // bot status body
  candles?: { t: number; o: string }[];
};

export function fakeFetch(chain: Chain, calls: string[] = []) {
  const rpc = (body: any): any => {
    const [a, b] = body.params ?? [];
    switch (body.method) {
      case "getSignaturesForAddress": {
        const list = chain.sigs[a] ?? [];
        const start = b?.before ? list.findIndex((s) => s.signature === b.before) + 1 : 0;
        return list.slice(start, start + (b?.limit ?? 1000)).map((s) => ({ err: null, blockTime: 1_700_000_000, ...s }));
      }
      case "getTransaction": return chain.txs[a] ?? null;
      case "getAccountInfo": return { value: chain.accounts[a] ?? null };
      case "getBalance": return { value: chain.balances?.[a] ?? 0 };
      case "getTokenAccountsByOwner": return { value: [] };
      case "getTokenSupply": return { value: { uiAmount: 1_000_000_000, decimals: 6 } };
    }
    return null;
  };
  return async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push(url);
    const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.includes("hyperunit")) {
      const hl = url.split("/").pop()!;
      const a = chain.unit?.[hl];
      return a ? ok(a) : new Response('{"error":"invalid request"}', { status: 400 });
    }
    if (url.includes("solana")) return ok(Array.isArray(body) ? body.map((x: any) => ({ jsonrpc: "2.0", id: x.id, result: rpc(x) })) : { result: rpc(body) });
    if (url.includes("bot.test")) return chain.bot ? ok(chain.bot) : new Response("down", { status: 503 });
    if (url.includes("hyperliquid")) {
      if (body.type === "candleSnapshot") return ok((chain.candles ?? []).filter((c) => c.t >= Math.floor(body.req.startTime / H) * H && c.t <= body.req.endTime));
      if (body.type === "allMids") return ok({ SOL: "100" });
      return ok({});
    }
    if (url.includes("zklighter")) return ok({ accounts: [] });
    if (url.includes("jup.ag")) return ok({});
    return new Response("no", { status: 404 });
  };
}

/** A parsed transaction holding `instructions` (top level). */
export const tx = (instructions: any[], blockTime = 1_700_000_000, signers: string[] = []) => ({ blockTime, meta: { err: null, innerInstructions: [] }, transaction: { message: { accountKeys: signers.map((pubkey) => ({ pubkey, signer: true, writable: true })), instructions } } });
