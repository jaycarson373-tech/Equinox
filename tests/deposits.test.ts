import { describe, it, expect } from "vitest";
import { Keypair, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { loadDeposits } from "../api/_deposits";
import { USDC_MINT } from "../api/_route";
import type { TreasuryConfig } from "../api/_treasury";
import { H, fakeFetch, tx, type Chain } from "./_chain";

const FEE = Keypair.generate().publicKey.toBase58();
const BUY = Keypair.generate().publicKey.toBase58();
const UNIT = Keypair.generate().publicKey.toBase58();
const LIGHTER = Keypair.generate().publicKey.toBase58();
const ATA = getAssociatedTokenAddressSync(USDC_MINT, Keypair.generate().publicKey).toBase58();
const LATA = getAssociatedTokenAddressSync(USDC_MINT, new PublicKey(LIGHTER), true).toBase58();
const T0 = 1_800_000_000_000;
const sig = (n: number) => `sig${n}`;

const cfg: TreasuryConfig = {
  token: { symbol: "EQX", name: "Equinox", mint: "", initialSupply: 1e9 },
  profitSplit: { buybackBurnPct: 70, compoundPct: 30 },
  claimedBeforeTrackingSol: 0,
  wallets: [
    { id: "fees", label: "Fee wallet", role: "fees", chain: "solana", address: FEE },
    { id: "buyback", label: "Buyback", role: "buyback", chain: "solana", address: BUY },
    { id: "desk-hl", label: "Desk A", role: "strategy", chain: "hyperliquid", address: "0x1", route: "sol", routeShare: 50, solanaDeposit: UNIT },
    { id: "desk-lighter", label: "Desk B", role: "strategy", chain: "lighter", address: "42", route: "usdc", routeShare: 50, solanaDeposit: LIGHTER },
  ],
};

const solTo = (from: string, to: string, sol: number) => ({ program: "system", parsed: { type: "transfer", info: { source: from, destination: to, lamports: sol * 1e9 } } });
const usdcTo = (authority: string, dest: string, usdc: number) => ({ program: "spl-token", parsed: { type: "transferChecked", info: { source: ATA, destination: dest, authority, mint: USDC_MINT.toBase58(), tokenAmount: { uiAmount: usdc } } } });

function chain(): Chain {
  const [a, b, c, d, e, f] = [1, 2, 3, 4, 5, 6].map(sig);
  return {
    sigs: {
      [UNIT]: [{ signature: c, blockTime: (T0 + 2 * H) / 1000 }, { signature: a, blockTime: (T0 + 10 * 60_000) / 1000 }, { signature: b, blockTime: T0 / 1000 }],
      [LATA]: [{ signature: e, blockTime: (T0 + 4 * H) / 1000 }, { signature: d, blockTime: (T0 + 3 * H) / 1000 }, { signature: f, err: { x: 1 }, blockTime: T0 / 1000 }],
    },
    txs: {
      [a]: tx([solTo(FEE, UNIT, 1.5)], (T0 + 10 * 60_000) / 1000),                       // counts: 1.5 SOL at $150
      [b]: tx([solTo(Keypair.generate().publicKey.toBase58(), UNIT, 3)], T0 / 1000),        // someone else: not routed fees
      [c]: tx([solTo(FEE, UNIT, 0.1)], (T0 + 2 * H) / 1000),                                // under Unit's minimum: never credited
      [d]: tx([usdcTo(FEE, LATA, 120.5)], (T0 + 3 * H) / 1000),                             // counts
      [e]: tx([usdcTo(FEE, LATA, 4)], (T0 + 4 * H) / 1000),                                 // under Lighter's 5 USDC
    },
    accounts: {},
    candles: [{ t: T0, o: "150" }, { t: T0 + H, o: "160" }, { t: T0 + 2 * H, o: "170" }],
  };
}

describe("deposits for the bot, from chain", () => {
  it("lists what the fee wallet sent to each desk's deposit address, keyed by signature and valued once", async () => {
    const d = await loadDeposits(cfg, fakeFetch(chain()), "https://solana.test", { now: T0 + 5 * H });
    expect(d).toMatchObject({ tracking: true, complete: true, feeWallet: FEE, buyback: BUY });
    expect(d.deposits.map((x) => [x.id, x.desk, x.usd])).toEqual([[sig(1), "desk-hl", 225], [sig(4), "desk-lighter", 120.5]]);
    expect(d.deposits[0]).toMatchObject({ venue: "hyperliquid", sol: 1.5, url: `https://solscan.io/tx/${sig(1)}` });
    // the same answer every time: the bot books each id once and the value never moves
    const again = await loadDeposits(cfg, fakeFetch(chain()), "https://solana.test", { now: T0 + 9 * H });
    expect(again.deposits).toEqual(d.deposits);
  });

  it("leaves a deposit out rather than guess its price, and says the list is incomplete", async () => {
    const c = chain();
    c.candles = [];
    const d = await loadDeposits(cfg, fakeFetch(c), "https://solana.test");
    expect(d.complete).toBe(false);
    expect(d.deposits.map((x) => x.desk)).toEqual(["desk-lighter"]);
  });

  it("tracks nothing before the fee wallet is known", async () => {
    const none = await loadDeposits({ ...cfg, wallets: cfg.wallets.map((w) => (w.role === "fees" ? { ...w, address: "" } : w)) }, fakeFetch(chain()), "https://solana.test");
    expect(none).toMatchObject({ tracking: false, deposits: [] });
  });
});

describe("reading only recent deposits", () => {
  it("stops at `since`, so the bot's regular reads stay small", async () => {
    const calls: string[] = [];
    const d = await loadDeposits(cfg, fakeFetch(chain(), calls), "https://solana.test", { since: T0 + 3 * H - 1 });
    expect(d.complete).toBe(true);
    expect(d.deposits.map((x) => x.desk)).toEqual(["desk-lighter"]);
  });
});
