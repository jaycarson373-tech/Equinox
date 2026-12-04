import { describe, it, expect } from "vitest";
import { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction, ComputeBudgetProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { NATIVE_MINT, createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction, createSyncNativeInstruction, createTransferInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { checkTx, resolve, verifySimulation, JUPITER_PROGRAMS, CLAIM_PROGRAMS, PROGRAMS } from "../scripts/solana";
import { clips, impactTooHigh } from "../scripts/buyback-burn";
import { agree } from "../api/_desks";
import { belowMinimum, journalLine } from "../scripts/claim-and-route";

const me = Keypair.generate().publicKey;
const mint = Keypair.generate().publicKey;
const bh = "11111111111111111111111111111111";
const build = (ixs: any[], payer = me) => new VersionedTransaction(new TransactionMessage({ payerKey: payer, recentBlockhash: bh, instructions: ixs }).compileToV0Message());
const jupIx = (accounts: PublicKey[] = []) => ({ programId: new PublicKey(PROGRAMS.jupiter), keys: accounts.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true })), data: Buffer.from([1, 2, 3]) });
const wsol = getAssociatedTokenAddressSync(NATIVE_MINT, me);

describe("checking a prebuilt transaction before signing", () => {
  it("accepts a normal Jupiter swap: budget, wrap, swap, unwrap", () => {
    const tx = build([
      ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }),
      createAssociatedTokenAccountIdempotentInstruction(me, wsol, me, NATIVE_MINT),
      SystemProgram.transfer({ fromPubkey: me, toPubkey: wsol, lamports: 1000 }),
      createSyncNativeInstruction(wsol),
      createAssociatedTokenAccountIdempotentInstruction(me, getAssociatedTokenAddressSync(mint, me), me, mint),
      jupIx([wsol]),
      createCloseAccountInstruction(wsol, me, me),
    ]);
    expect(() => checkTx(resolve(tx), me, JUPITER_PROGRAMS, [mint])).not.toThrow();
  });
  it("refuses SOL sent to someone else, a token transfer out, another payer, or a strange program", () => {
    const thief = Keypair.generate().publicKey;
    expect(() => checkTx(resolve(build([SystemProgram.transfer({ fromPubkey: me, toPubkey: thief, lamports: 1 })])), me, JUPITER_PROGRAMS, [mint])).toThrow(/other than our own/);
    expect(() => checkTx(resolve(build([createTransferInstruction(wsol, thief, me, 1)])), me, JUPITER_PROGRAMS, [mint])).toThrow(/token instruction/);
    expect(() => checkTx(resolve(build([jupIx()], thief)), me, JUPITER_PROGRAMS, [mint])).toThrow(/fee payer/);
    expect(() => checkTx(resolve(build([{ programId: thief, keys: [], data: Buffer.alloc(0) }])), me, JUPITER_PROGRAMS, [mint])).toThrow(/unexpected program/);
    expect(() => checkTx(resolve(build([jupIx()])), me, CLAIM_PROGRAMS, [])).toThrow(/unexpected program/);
    expect(() => checkTx(resolve(build([createAssociatedTokenAccountIdempotentInstruction(me, getAssociatedTokenAddressSync(mint, thief), thief, mint)])), me, JUPITER_PROGRAMS, [mint])).toThrow(/token account/);
  });
  it("holds a simulation to the SOL it may spend and the tokens it must deliver", () => {
    const acct = (amount: bigint) => { const b = Buffer.alloc(165); b.writeBigUInt64LE(amount, 64); return b; };
    const pre = [{ lamports: 10 * LAMPORTS_PER_SOL, data: Buffer.alloc(0) }, null];
    const ok = [{ lamports: 9 * LAMPORTS_PER_SOL - 5000, data: Buffer.alloc(0) }, { lamports: 2e6, data: acct(500n) }];
    expect(verifySimulation(pre, ok, { maxSolSpent: LAMPORTS_PER_SOL + 0.01 * LAMPORTS_PER_SOL, token: { account: me, minIncrease: 400n } }).gained).toBe(500n);
    expect(() => verifySimulation(pre, ok, { maxSolSpent: LAMPORTS_PER_SOL, token: { account: me, minIncrease: 400n } })).toThrow(/spends/);
    expect(() => verifySimulation(pre, ok, { maxSolSpent: 2 * LAMPORTS_PER_SOL, token: { account: me, minIncrease: 600n } })).toThrow(/under the/);
  });
});

describe("buyback limits", () => {
  it("splits the spend into clips", () => {
    expect(clips(1.2 * LAMPORTS_PER_SOL, 0.5)).toEqual([0.5, 0.5, 0.2].map((x) => Math.round(x * LAMPORTS_PER_SOL)));
    expect(clips(0, 0.5)).toEqual([]);
  });
  it("enforces the max price impact (Jupiter gives a fraction)", () => {
    expect(impactTooHigh("0.004", 1)).toBe(false);
    expect(impactTooHigh("0.02", 1)).toBe(true);
    expect(impactTooHigh(undefined, 1)).toBe(true);
  });
  it("takes a mint only when every source that names one agrees", () => {
    expect(agree("mint", [["EQX_MINT", undefined], ["config", "Mint1"]])).toEqual({ value: "Mint1", source: "config" });
    expect(agree("mint", [["EQX_MINT", "Mint1"], ["config", "Mint1"]])).toEqual({ value: "Mint1", source: "EQX_MINT" });
    expect(agree("mint", [["EQX_MINT", "Other"], ["config", "Mint1"]])).toMatchObject({ conflict: expect.stringMatching(/EQX_MINT says Other but config says Mint1/) });
    expect(agree("mint", [["EQX_MINT", ""], ["config", ""]])).toBeNull();
  });
});

describe("routing records only what landed", () => {
  it("checks each bridge's minimum", () => {
    expect(belowMinimum({ id: "hl", label: "A", route: "sol" }, 0.1 * LAMPORTS_PER_SOL, 0, 0.2)).toMatch(/Unit minimum/);
    expect(belowMinimum({ id: "hl", label: "A", route: "sol" }, 0.3 * LAMPORTS_PER_SOL, 0, 0.2)).toBeNull();
    expect(belowMinimum({ id: "li", label: "B", route: "usdc" }, LAMPORTS_PER_SOL, 4.9, 0.2)).toMatch(/5 USDC/);
  });
  it("writes a journal line the bot's ledger reads, keyed by signature", () => {
    const line = JSON.parse(journalLine({ id: "sig1", desk: "desk-hl", usd: 12.345, note: "fees routed" }, 1_700_000_000_000));
    expect(line).toEqual({ id: "sig1", t: 1_700_000_000, kind: "deposit", usd: 12.35, desk: "desk-hl", note: "fees routed", source: "route" });
  });
});
