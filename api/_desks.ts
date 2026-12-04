// Where the desks are and where their fees go, without hand-editing config:
//   - the bot's /status publishes its public Hyperliquid address and Lighter account index (BOT_STATUS_URL);
//   - Hyperliquid's Solana deposit address comes from Unit (Hyperliquid's Solana bridge), and is only used when
//     at least two of Unit's three guardians signed it (their public keys are in Unit's docs);
//   - Lighter's API offers deposit addresses for EVM chains only (GET /api/v1/deposit/networks lists no Solana),
//     so its Solana USDC deposit address is LIGHTER_SOLANA_DEPOSIT, or config's solanaDeposit. Without it, all
//     fees go to Hyperliquid.
import { createPublicKey, verify } from "node:crypto";
import { PublicKey } from "@solana/web3.js";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export const UNIT_API = "https://api.hyperunit.xyz";
/** Unit's mainnet guardians (docs.hyperunit.xyz, Developers -> API -> Generate Address -> Guardian Signatures). */
export const UNIT_GUARDIANS: { nodeId: string; publicKey: string }[] = [
  { nodeId: "unit-node", publicKey: "04dc6f89f921dc816aa69b687be1fcc3cc1d48912629abc2c9964e807422e1047e0435cb5ba0fa53cb9a57a9c610b4e872a0a2caedda78c4f85ebafcca93524061" },
  { nodeId: "hl-node", publicKey: "048633ea6ab7e40cdacf37d1340057e84bb9810de0687af78d031e9b07b65ad4ab379180ab55075f5c2ebb96dab30d2c2fab49d5635845327b6a3c27d20ba4755b" },
  { nodeId: "field-node", publicKey: "04ae2ab20787f816ea5d13f36c4c4f7e196e29e867086f3ce818abb73077a237f841b33ada5be71b83f4af29f333dedc5411ca4016bd52ab657db2896ef374ce99" },
];
const UNIT_THRESHOLD = 2;

export const isSolAddress = (a: string) => { try { return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a) && !!new PublicKey(a); } catch { return false; } };
export const isEvmAddress = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);

function guardianKey(hex: string) {
  const b = Buffer.from(hex, "hex");
  if (b.length !== 65 || b[0] !== 4) throw new Error("bad guardian key");
  return createPublicKey({ key: { kty: "EC", crv: "P-256", x: b.subarray(1, 33).toString("base64url"), y: b.subarray(33).toString("base64url") }, format: "jwk" });
}

/** How many guardians signed that `address` is the Solana deposit address for SOL to `hlAddress` on Hyperliquid. */
export function unitSignatures(signatures: Record<string, string>, hlAddress: string, address: string, guardians = UNIT_GUARDIANS): number {
  let ok = 0;
  for (const g of guardians) {
    const sig = signatures?.[g.nodeId];
    if (typeof sig !== "string") continue;
    const raw = Buffer.from(sig, "base64");
    if (raw.length !== 64) continue;
    const key = guardianKey(g.publicKey);
    const payloads = [hlAddress, hlAddress.toLowerCase()].flatMap((dst) => [
      `${g.nodeId}:${[dst, "hyperliquid", "sol", address, "solana", "deposit"].join("-")}`,
      `${g.nodeId}:${["user", "solana", "hyperliquid", dst, address].join("-")}`,
    ]);
    if (payloads.some((p) => { try { return verify("sha256", Buffer.from(p), { key, dsaEncoding: "ieee-p1363" }, raw); } catch { return false; } })) ok++;
  }
  return ok;
}

/** Hyperliquid's Solana deposit address for `hlAddress`, from Unit, checked against the guardians' signatures. */
export async function hyperliquidSolDeposit(fetchImpl: Fetch, hlAddress: string, guardians = UNIT_GUARDIANS): Promise<string> {
  if (!isEvmAddress(hlAddress)) throw new Error("not a Hyperliquid address");
  const r = await fetchImpl(`${UNIT_API}/gen/solana/hyperliquid/sol/${hlAddress}`, { signal: AbortSignal.timeout(12_000) });
  if (!r.ok) throw new Error(`Unit answered ${r.status}`);
  const j: any = await r.json();
  const address = String(j?.address ?? "");
  if (!isSolAddress(address)) throw new Error("Unit returned no Solana address");
  const n = unitSignatures(j?.signatures ?? {}, hlAddress, address, guardians);
  if (n < UNIT_THRESHOLD) throw new Error(`Unit's deposit address has ${n} valid guardian signatures; ${UNIT_THRESHOLD} needed`);
  return address;
}

export type BotAccounts = { hlAddress?: string; lighterIndex?: string; lighterL1?: string };

/** The public desk accounts the bot publishes in its status. Anything malformed is ignored. */
export function botAccounts(status: any): BotAccounts {
  const a = status?.accounts ?? {};
  const out: BotAccounts = {};
  const hl = String(a?.hyperliquid?.address ?? "");
  if (isEvmAddress(hl)) out.hlAddress = hl.toLowerCase();
  const idx = a?.lighter?.account_index;
  if (idx !== undefined && idx !== null && /^\d+$/.test(String(idx))) out.lighterIndex = String(idx);
  const l1 = String(a?.lighter?.l1_address ?? "");
  if (isEvmAddress(l1)) out.lighterL1 = l1.toLowerCase();
  return out;
}

export type Pick = { value: string; source: string } | { conflict: string } | null;

/** One value from several sources that must agree (compared by `norm`). */
export function agree(label: string, candidates: [source: string, value: string | undefined][], norm = (s: string) => s): Pick {
  const set = candidates.filter((c): c is [string, string] => !!c[1] && !!c[1].trim()).map(([s, v]) => [s, v.trim()] as [string, string]);
  if (!set.length) return null;
  const first = set[0];
  const other = set.find(([, v]) => norm(v) !== norm(first[1]));
  if (other) return { conflict: `${label}: ${first[0]} says ${first[1]} but ${other[0]} says ${other[1]}` };
  return { value: first[1], source: first[0] };
}
