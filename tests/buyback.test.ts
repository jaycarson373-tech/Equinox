import { describe, it, expect } from "vitest";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { parseKey, spendable } from "../scripts/buyback-burn";

describe("buyback & burn", () => {
  it("reads a secret key in base58 or as a JSON byte array", () => {
    const k = Keypair.generate();
    expect(parseKey(bs58.encode(k.secretKey)).publicKey.toBase58()).toBe(k.publicKey.toBase58());
    expect(parseKey(JSON.stringify([...k.secretKey])).publicKey.toBase58()).toBe(k.publicKey.toBase58());
    expect(() => parseKey("")).toThrow(/not set/);
    expect(() => parseKey("[1,2,3]")).toThrow(/64-byte/);
  });

  it("never spends the SOL kept back for fees", () => {
    expect(spendable(1_000_000_000, 0.02)).toBe(980_000_000);
    expect(spendable(1_000_000_000, 0.02, 0.5)).toBe(500_000_000);
    expect(spendable(1_000_000_000, 0.02, 5)).toBe(980_000_000);
    expect(spendable(10_000_000, 0.02)).toBe(0);
  });
});
