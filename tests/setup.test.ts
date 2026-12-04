import { describe, it, expect } from "vitest";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { resolveSetup, type SetupDeps } from "../api/_setup";
import { memoryStore } from "../api/_store";
import { parseCreate, curveCreator, bondingCurveAddress } from "../api/_mint";
import { unitSignatures, hyperliquidSolDeposit } from "../api/_desks";
import { plan } from "../api/_route";
import type { TreasuryConfig } from "../api/_treasury";
import { createIx, curveAccount, fakeFetch, guardians, tx, unitAnswer, type Chain } from "./_chain";

const fee = Keypair.generate();
const buy = Keypair.generate();
const FEE = fee.publicKey.toBase58();
const MINT = Keypair.generate().publicKey.toBase58();
const HL = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
const UNIT_ADDR = Keypair.generate().publicKey.toBase58();
const LIGHTER_DEP = Keypair.generate().publicKey.toBase58();
const G = guardians();

const base = (): TreasuryConfig => ({
  token: { symbol: "EQX", name: "Equinox", mint: "", initialSupply: 1_000_000_000 },
  profitSplit: { buybackBurnPct: 70, compoundPct: 30 },
  claimedBeforeTrackingSol: 0,
  wallets: [
    { id: "fees", label: "Fee wallet", role: "fees", chain: "solana", address: "" },
    { id: "buyback", label: "Buyback", role: "buyback", chain: "solana", address: "" },
    { id: "desk-hl", label: "Desk A", role: "strategy", chain: "hyperliquid", address: "", route: "sol", routeShare: 50, solanaDeposit: "" },
    { id: "desk-lighter", label: "Desk B", role: "strategy", chain: "lighter", address: "", route: "usdc", routeShare: 50, solanaDeposit: "" },
    { id: "desk-c", label: "Desk C", role: "strategy", chain: "drift", address: "", planned: true },
  ],
});

/** The fee wallet's history: a funding transfer, then the launch, then a claim. */
function launched(extra: Partial<Chain> = {}, ix = createIx({ mint: MINT, user: FEE }), signer = [FEE]): Chain {
  return {
    sigs: { [FEE]: [{ signature: "claim1" }, { signature: "launch" }, { signature: "fund" }] },
    txs: { fund: tx([]), launch: tx([ix], 1_700_000_000, signer), claim1: tx([]) },
    accounts: { [bondingCurveAddress(MINT)]: curveAccount(FEE) },
    unit: { [HL]: unitAnswer(HL, UNIT_ADDR, G.slice(0, 2)) },
    bot: { mode: "paper", accounts: { hyperliquid: { address: HL }, lighter: { account_index: 42 } } },
    ...extra,
  };
}

const env = { FEE_KEY: bs58.encode(fee.secretKey), BUYBACK_KEY: JSON.stringify([...buy.secretKey]), SOLANA_RPC: "https://solana.test", BOT_STATUS_URL: "https://bot.test/status" };
const deps = (chain: Chain, over: Partial<SetupDeps> = {}): SetupDeps => ({ fetch: fakeFetch(chain), store: memoryStore(true), base: base(), rescanMs: 0, guardians: G, ...over });

describe("addresses from keys, chain and the bot", () => {
  it("fills in every address with only the keys, the bot's status and the launch on chain", async () => {
    const s = await resolveSetup(env, deps(launched()));
    const by = Object.fromEntries(s.cfg.wallets.map((w) => [w.id, w]));
    expect(by.fees.address).toBe(FEE);
    expect(by.buyback.address).toBe(buy.publicKey.toBase58());
    expect(s.keys).toEqual({ fee: true, buyback: true });
    expect(by["desk-hl"]).toMatchObject({ address: HL, solanaDeposit: UNIT_ADDR });
    expect(by["desk-lighter"]).toMatchObject({ address: "42", solanaDeposit: "" });
    expect(s.mint).toBe(MINT);
    expect(s.mintOnChain).toBe(true);
    expect(s.cfg.token.mint).toBe(MINT);
    expect(s.issues).toEqual([]);
    expect(s.notes.join(" ")).toMatch(/fees go 100% to Hyperliquid/);
    // with no Lighter address, every lamport above the reserve goes to Hyperliquid
    const legs = plan(10e9, 0.05, s.cfg.wallets.filter((w) => w.role === "strategy"));
    expect(legs.map((l) => [l.desk.id, l.lamports])).toEqual([["desk-hl", 9.95e9]]);
  });

  it("is in the launching-soon state until the fee wallet launches $EQX", async () => {
    const s = await resolveSetup(env, deps(launched({ sigs: { [FEE]: [{ signature: "fund" }] } })));
    expect(s.mint).toBe("");
    expect(s.mintOnChain).toBe(false);
  });

  it("finds a create_v2 launch", async () => {
    const v2 = await resolveSetup(env, deps(launched({}, createIx({ mint: MINT, user: FEE, v2: true }))));
    expect(v2.mint).toBe(MINT);
  });

  it("ignores a coin someone else launched naming the fee wallet as creator (a fake $EQX)", async () => {
    const other = Keypair.generate().publicKey.toBase58();
    // their coin, their signature; the fee wallet is only mentioned, and pump.fun records it as creator
    const named = await resolveSetup(env, deps(launched({}, createIx({ mint: MINT, user: other, creator: FEE }), [other])));
    expect(named.mint).toBe("");
    // even with the fee wallet as `user`, a transaction it didn't sign doesn't count
    const unsigned = await resolveSetup(env, deps(launched({}, createIx({ mint: MINT, user: FEE }), [other])));
    expect(unsigned.mint).toBe("");
  });

  it("ignores a coin with another symbol, and one whose bonding curve names someone else", async () => {
    const test = await resolveSetup(env, deps(launched({}, createIx({ mint: MINT, user: FEE, symbol: "TEST" }))));
    expect(test.mint).toBe("");
    const chain = launched();
    chain.accounts[bondingCurveAddress(MINT)] = curveAccount(Keypair.generate().publicKey.toBase58());
    expect((await resolveSetup(env, deps(chain))).mint).toBe("");
  });

  it("keeps overrides working, and refuses one that disagrees", async () => {
    const pinned = await resolveSetup({ ...env, EQX_MINT: MINT }, deps(launched()));
    expect(pinned).toMatchObject({ mint: MINT, mintOnChain: true, issues: [] });
    const wrong = await resolveSetup({ ...env, EQX_MINT: Keypair.generate().publicKey.toBase58() }, deps(launched()));
    expect(wrong.mint).toBe("");
    expect(wrong.issues[0]).toMatchObject({ scope: "mint", message: expect.stringMatching(/fee wallet launched/) });

    const cfg = base();
    cfg.wallets[0].address = Keypair.generate().publicKey.toBase58();
    const s = await resolveSetup(env, deps(launched(), { base: cfg }));
    expect(s.keys.fee).toBe(false);
    expect(s.cfg.wallets[0]).toMatchObject({ address: "", issue: expect.stringMatching(/FEE_KEY says .* but config\/treasury.json says/) });
    expect(s.issues.map((i) => i.scope)).toContain("fees");
  });

  it("pins desks with env, flags a pin that disagrees with the bot, and takes Lighter's deposit from env", async () => {
    const s = await resolveSetup({ ...env, HL_ACCOUNT_ADDRESS: "0x1111111111111111111111111111111111111111" }, deps(launched()));
    expect(s.issues.find((i) => i.scope === "desk-hl")?.message).toMatch(/HL_ACCOUNT_ADDRESS says .* but the bot's status says/);
    expect(s.cfg.wallets.find((w) => w.id === "desk-hl")).toMatchObject({ address: "", solanaDeposit: "" });
    const li = await resolveSetup({ ...env, LIGHTER_SOLANA_DEPOSIT: LIGHTER_DEP, LIGHTER_ACCOUNT_INDEX: "42" }, deps(launched()));
    expect(li.cfg.wallets.find((w) => w.id === "desk-lighter")).toMatchObject({ address: "42", solanaDeposit: LIGHTER_DEP });
    expect(li.notes).toEqual([]);
    expect(plan(10e9, 0, li.cfg.wallets.filter((w) => w.role === "strategy")).map((l) => l.lamports)).toEqual([5e9, 5e9]);
  });

  it("uses Unit's deposit address only when two guardians signed it", async () => {
    const one = launched({ unit: { [HL]: unitAnswer(HL, UNIT_ADDR, G.slice(0, 1)) } });
    const s = await resolveSetup(env, deps(one));
    expect(s.cfg.wallets.find((w) => w.id === "desk-hl")?.solanaDeposit).toBe("");
    expect(s.issues.find((i) => i.scope === "desk-hl")?.message).toMatch(/1 valid guardian signatures/);
    // signatures over another address don't vouch for this one
    const swapped = { ...unitAnswer(HL, UNIT_ADDR, G), address: LIGHTER_DEP };
    await expect(hyperliquidSolDeposit(fakeFetch(launched({ unit: { [HL]: swapped } })), HL, G)).rejects.toThrow(/0 valid/);
    expect(unitSignatures(unitAnswer(HL, UNIT_ADDR, G).signatures, HL, UNIT_ADDR, G)).toBe(3);
    // a config override that disagrees with Unit is refused
    const cfg = base();
    cfg.wallets[2].solanaDeposit = LIGHTER_DEP;
    const bad = await resolveSetup(env, deps(launched(), { base: cfg }));
    expect(bad.cfg.wallets[2].solanaDeposit).toBe("");
    expect(bad.issues.find((i) => i.scope === "desk-hl")?.message).toMatch(/config\/treasury.json says .* but Unit says/);
  });

  it("caches what it found, so a cold start reads it from the store instead of chain", async () => {
    const store = memoryStore(true);
    await resolveSetup(env, deps(launched(), { store }));
    const calls: string[] = [];
    const s = await resolveSetup(env, { ...deps({ sigs: {}, txs: {}, accounts: {}, bot: launched().bot }, { store }), fetch: fakeFetch({ sigs: {}, txs: {}, accounts: {}, bot: launched().bot }, calls) });
    expect(s.mint).toBe(MINT);
    expect(s.cfg.wallets[2].solanaDeposit).toBe(UNIT_ADDR);
    expect(calls.some((u) => u.includes("hyperunit"))).toBe(false);
  });
});

describe("reading pump.fun accounts", () => {
  it("parses create and create_v2, and rejects other instructions", () => {
    const u = Keypair.generate().publicKey.toBase58();
    expect(parseCreate(createIx({ mint: MINT, user: u }))).toMatchObject({ mint: MINT, user: u, creator: u, symbol: "EQX", v2: false });
    expect(parseCreate(createIx({ mint: MINT, user: u, v2: true }))).toMatchObject({ mint: MINT, user: u, v2: true });
    expect(parseCreate({ ...createIx({ mint: MINT, user: u }), programId: "11111111111111111111111111111111" })).toBeNull();
    expect(parseCreate({ ...createIx({ mint: MINT, user: u }), data: bs58.encode(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9])) })).toBeNull();
  });
  it("reads the creator from a bonding curve owned by pump.fun only", () => {
    const acct = curveAccount(FEE);
    const data = Buffer.from(acct.data[0], "base64");
    expect(curveCreator(acct.owner, data)).toBe(FEE);
    expect(curveCreator("11111111111111111111111111111111", data)).toBeNull();
  });
});
