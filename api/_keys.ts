// Secret keys, server-side only. FEE_KEY and BUYBACK_KEY are read from the environment by the crons and the
// CLI scripts. Everything else only ever sees the public address derived here; no secret is returned, logged
// or put in an error message. src/ never imports this file (tests/keys.test.ts checks).
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";

/** A Solana secret key: base58, or a JSON byte array as solana-keygen writes it. */
export function parseKey(raw: string, name = "BUYBACK_KEY"): Keypair {
  const s = (raw ?? "").trim();
  if (!s) throw new Error(`${name} is not set`);
  let bytes: Uint8Array;
  try {
    bytes = s.startsWith("[") ? Uint8Array.from(JSON.parse(s)) : bs58.decode(s);
  } catch {
    throw new Error(`${name} is neither base58 nor a JSON byte array`);
  }
  if (bytes.length !== 64) throw new Error(`${name} must be a 64-byte secret key`);
  try {
    return Keypair.fromSecretKey(bytes);
  } catch {
    throw new Error(`${name} is not a valid secret key`);
  }
}

export type KeyAddress = { address: string } | { error: string } | null;

/** The public address of a key in the environment: null when unset, an error (without the key) when unreadable. */
export function keyAddress(raw: string | undefined, name: string): KeyAddress {
  if (!raw || !raw.trim()) return null;
  try {
    return { address: parseKey(raw, name).publicKey.toBase58() };
  } catch (e: any) {
    return { error: String(e?.message ?? e) };
  }
}
