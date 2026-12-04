import { describe, it, expect, vi, afterEach } from "vitest";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { bondingCurveAddress } from "../api/_mint";
import { createIx, curveAccount, fakeFetch, tx, type Chain } from "./_chain";

afterEach(() => { vi.unstubAllGlobals(); });

const fee = Keypair.generate(), buy = Keypair.generate();
const FEE = fee.publicKey.toBase58(), MINT = Keypair.generate().publicKey.toBase58();
const base = { SOLANA_RPC: "https://solana.test", CRON_SECRET: "s" };
const beforeLaunch: Chain = { sigs: { [FEE]: [{ signature: "fund" }] }, txs: { fund: tx([]) }, accounts: {} };
const afterLaunch: Chain = {
  sigs: { [FEE]: [{ signature: "launch" }] }, txs: { launch: tx([createIx({ mint: MINT, user: FEE })], 1_700_000_000, [FEE]) },
  accounts: { [bondingCurveAddress(MINT)]: curveAccount(FEE) },
};
// each call gets its own `now`, 61 s apart, so neither the setup cache nor the launch-scan throttle carries over between cases
let clock = 1_900_000_000_000;
const now = () => (clock += 61_000);

describe("crons do nothing until they can act", () => {
  it("answers 401 without the secret and touches nothing", async () => {
    const { default: route } = await import("../api/cron/route");
    const spy = vi.fn();
    vi.stubGlobal("fetch", spy);
    const res = { code: 0, body: null as any, status(c: number) { this.code = c; return this; }, json(b: any) { this.body = b; return this; } };
    await route({ headers: { authorization: "Bearer wrong" } }, res);
    expect(res.code).toBe(401);
    expect(spy).not.toHaveBeenCalled();
  });

  it("stops on EQX_PAUSED, without keys, and before launch, with a reason", async () => {
    const { runRoute } = await import("../api/cron/route");
    const { runBuyback } = await import("../api/cron/buyback");
    vi.stubGlobal("fetch", fakeFetch(beforeLaunch));
    expect(await runRoute({ ...base, EQX_PAUSED: "1", FEE_KEY: bs58.encode(fee.secretKey) }, now())).toEqual({ acted: false, reason: "paused (EQX_PAUSED)" });
    expect(await runBuyback({ ...base, EQX_PAUSED: "1" }, now())).toEqual({ acted: false, reason: "paused (EQX_PAUSED)" });
    expect(await runRoute(base, now())).toEqual({ acted: false, reason: "FEE_KEY is not set" });
    expect(await runBuyback({ ...base, FEE_KEY: bs58.encode(fee.secretKey) }, now())).toEqual({ acted: false, reason: "BUYBACK_KEY is not set" });
    const keys = { ...base, FEE_KEY: bs58.encode(fee.secretKey), BUYBACK_KEY: bs58.encode(buy.secretKey) };
    expect(await runBuyback(keys, now())).toEqual({ acted: false, reason: "$EQX isn't launched yet" });
    expect(await runRoute(keys, now())).toEqual({ acted: false, reason: "$EQX isn't launched yet" });
  });

  it("after launch, the route still waits for Hyperliquid's deposit address, and a mismatched key is refused", async () => {
    const { runRoute } = await import("../api/cron/route");
    const { runBuyback } = await import("../api/cron/buyback");
    vi.stubGlobal("fetch", fakeFetch(afterLaunch));
    const keys = { ...base, FEE_KEY: bs58.encode(fee.secretKey), BUYBACK_KEY: bs58.encode(buy.secretKey) };
    expect((await runRoute(keys, now())).reason).toMatch(/Hyperliquid's deposit address isn't known yet/);
    // EQX_MINT that disagrees with the launch on chain blocks the buyback
    const r = await runBuyback({ ...keys, EQX_MINT: Keypair.generate().publicKey.toBase58() }, now());
    expect(r).toMatchObject({ acted: false, reason: expect.stringMatching(/fee wallet launched/) });
  });
});
