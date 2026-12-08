import { describe, it, expect } from "vitest";
import { keccak_256 } from "@noble/hashes/sha3";
import { SEL, TOPIC, contracts, loadElysium, pipelineFromStatus, readBurns, makeRpc, hype } from "../api/_elysium";
import ed from "../config/elysium.json";

const hex = (b: Uint8Array) => "0x" + Buffer.from(b).toString("hex");
const sig = (s: string) => hex(keccak_256(s)).slice(0, 10);
const VAULT = "0x" + "aa".repeat(20), ENGINE = "0x" + "bb".repeat(20), TOKEN = "0x" + "cc".repeat(20);
const BRIDGE = "0x" + "dd".repeat(20), OP = "0x" + "ee".repeat(20);
const w = (n: bigint | number) => BigInt(n).toString(16).padStart(64, "0");
const a = (x: string) => x.slice(2).padStart(64, "0");
const E = 10n ** 18n;

describe("selectors and topics", () => {
  it("match the contracts' signatures", () => {
    for (const [name, s] of Object.entries(SEL)) expect(s, name).toBe(sig(name === "balanceOf" ? "balanceOf(address)" : `${name}()`));
    expect(TOPIC.Burned).toBe(hex(keccak_256("Burned(address,uint256,uint256)")));
    expect(TOPIC.Claimed).toBe(hex(keccak_256("Claimed(address,uint256)")));
    expect(TOPIC.Released).toBe(hex(keccak_256("Released(address,uint256)")));
    expect(TOPIC.FallbackBurn).toBe(hex(keccak_256("FallbackBurn(address,uint256)")));
  });
});

describe("contracts", () => {
  it("come from config or env, and must agree", () => {
    expect(contracts({}).vault).toBe(ed.contracts.feeVault.toLowerCase());
    const base = { ...ed, contracts: { ...ed.contracts, feeVault: VAULT } };
    expect(contracts({ ELY_VAULT_ADDRESS: VAULT.toUpperCase().replace("0X", "0x") }, base).issues).toEqual([]);
    const c = contracts({ ELY_VAULT_ADDRESS: "0x" + "01".repeat(20) }, base);
    expect(c.vault).toBe("");
    expect(c.issues[0]).toMatch(/disagree/);
  });
  it("the repo config is Elysium + Montra and holds no secret", () => {
    expect(ed.chain.id).toBe(99901);
    expect(ed.montra.hook).toBe("0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec");
    expect(JSON.stringify(ed).toLowerCase()).not.toMatch(/key|secret|private/);
  });
});

/** An Elysium RPC, Montra and Hyperliquid in memory. */
function fakeFetch(opts: { burns?: number } = {}) {
  const calls: string[] = [];
  const views: Record<string, string> = {
    [VAULT + SEL.token]: a(TOKEN), [VAULT + SEL.claimed]: w(12n * E), [VAULT + SEL.deskBalance]: w(2n * E), [VAULT + SEL.released]: w(10n * E),
    [VAULT + SEL.toBurn]: w(0), [VAULT + SEL.claimable]: w(E / 2n), [VAULT + SEL.releases]: w(2), [VAULT + SEL.operator]: a(OP),
    [VAULT + SEL.bridge]: a(BRIDGE), [VAULT + SEL.owner]: a(OP), [VAULT + SEL.maxReleasePerRun]: w(50n * E), [VAULT + SEL.releaseCooldown]: w(3600),
    [VAULT + SEL.staleAfter]: w(604800), [VAULT + SEL.schedule]: w(1_800_000_000) + w(1_800_600_000),
    [ENGINE + SEL.token]: a(TOKEN), [ENGINE + SEL.funded]: w(3n * E), [ENGINE + SEL.spent]: w(3n * E), [ENGINE + SEL.burned]: w(4_200_000n * E),
    [ENGINE + SEL.runs]: w(1), [ENGINE + SEL.operator]: a(OP), [ENGINE + SEL.maxPerRun]: w(25n * E), [ENGINE + SEL.cooldown]: w(3600), [ENGINE + SEL.staleAfter]: w(86400),
    [TOKEN + SEL.totalSupply]: w(1_000_000_000n * E), [TOKEN + SEL.balanceOf + a("0x000000000000000000000000000000000000dead")]: w(4_200_000n * E),
  };
  const f = async (url: string, init?: RequestInit): Promise<Response> => {
    const ok = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    if (url.includes("montramarkets")) return ok({ token: { priceUsd: 0.0002, marketCapUsd: 200000, holders: 321, volume24hUsd: 50000 } });
    if (url.includes("hyperliquid")) return ok({ HYPE: "57.5" });
    if (url.includes("bot.example")) return ok({ elysium: { mode: "live", inflight: 0, summary: { burned_tokens: "1" }, steps: [
      { step: "bridge", state: "confirmed", leg: "hyperliquid", asset: "HYPE", amount: "2500000000000000000", tx_hash: "0x" + "12".repeat(32), relay_request: "0x" + "34".repeat(32), t: 1, detail: { usd: 140 } },
      { step: "bogus", state: "x", tx_hash: "not-a-hash", relay_request: "<script>", t: 2 },
    ] } });
    const body = JSON.parse(String(init?.body));
    calls.push(body.method);
    const res = (result: unknown) => ok({ jsonrpc: "2.0", id: body.id, result });
    switch (body.method) {
      case "eth_call": {
        const k = body.params[0].to.toLowerCase() + body.params[0].data;
        if (!(k in views)) return ok({ jsonrpc: "2.0", id: body.id, error: { message: "execution reverted" } });
        return res("0x" + views[k]);
      }
      case "eth_getBalance": return res("0x" + w(E));
      case "eth_blockNumber": return res("0x" + (120_000).toString(16));
      case "eth_getLogs": {
        const from = parseInt(body.params[0].fromBlock, 16), to = parseInt(body.params[0].toBlock, 16);
        const logs = Array.from({ length: opts.burns ?? 1 }, (_, i) => 100_000 + i).filter((b) => b >= from && b <= to)
          .map((b) => ({ transactionHash: "0x" + w(b), blockNumber: "0x" + b.toString(16), data: "0x" + w(3n * E) + w(4_200_000n * E), topics: [TOPIC.Burned] }));
        return res(logs);
      }
      case "eth_getBlockByNumber": return res({ timestamp: "0x" + (1_800_000_000).toString(16) });
    }
    return ok({ jsonrpc: "2.0", id: body.id, error: { message: "unexpected" } });
  };
  return { f, calls };
}

describe("loadElysium", () => {
  const edDeployed = { ...ed, contracts: { ...ed.contracts, feeVault: VAULT, burnEngine: ENGINE, deployBlock: 90_000 } };

  it("before deploy: no contracts, no RPC reads, nothing invented", async () => {
    const { f, calls } = fakeFetch();
    const s = await loadElysium(f, {}, 1, { ...ed, contracts: { ...ed.contracts, feeVault: "", burnEngine: "" } });
    expect(s.deployed).toBe(false);
    expect(s.launched).toBe(false);
    expect(s.vault).toBeNull();
    expect(s.burns).toEqual([]);
    expect(s.wallets).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("reads the vault, the engine, $EQX, every burn and the pipeline ledger", async () => {
    const { f } = fakeFetch();
    const s = await loadElysium(f, { BOT_STATUS_URL: "https://bot.example/status" }, 1, edDeployed);
    expect(s.deployed && s.launched).toBe(true);
    expect(s.token.address).toBe(TOKEN);
    expect(s.vault).toMatchObject({ claimed: 12, deskBalance: 2, released: 10, claimable: 0.5, releases: 2, bridge: BRIDGE, operator: OP, maxReleasePerRun: 50 });
    expect(s.engine).toMatchObject({ spent: 3, runs: 1, burned: 4_200_000, maxPerRun: 25 });
    expect(s.token).toMatchObject({ burnedToDead: 4_200_000, burnedPct: 0.42, holders: 321, montraUrl: `https://montramarkets.xyz/token/${TOKEN}` });
    expect(s.burns).toHaveLength(1);
    expect(s.burns[0]).toMatchObject({ hypeIn: 3, tokens: 4_200_000, t: 1_800_000_000_000, url: expect.stringMatching(/^https:\/\/elysium\.kinetiq\.xyz\/tx\/0x/) });
    expect(s.wallets.map((x) => x.id)).toEqual(["vault", "engine", "bridge", "operator"]);
    expect(s.hypeUsd).toBe(57.5);
    expect(s.pipeline?.mode).toBe("live");
    expect(s.pipeline?.steps[0]).toMatchObject({ url: expect.stringContaining("/tx/0x1212"), relayUrl: "https://relay.link/transaction/0x" + "34".repeat(32) });
    expect(s.pipeline?.steps[1]).toMatchObject({ txHash: null, relayRequest: null, url: null, relayUrl: null });
    expect(s.issues).toEqual([]);
  });

  it("flags a config token that isn't the vault's coin", async () => {
    const { f } = fakeFetch();
    const s = await loadElysium(f, {}, 1, { ...edDeployed, token: { ...ed.token, address: "0x" + "01".repeat(20) } });
    expect(s.issues[0]).toMatch(/vault launched/);
    expect(s.token.address).toBe(TOKEN);
  });
});

describe("readBurns", () => {
  it("walks back from the head in windows and reports completeness", async () => {
    const { f } = fakeFetch({ burns: 3 });
    const rpc = makeRpc(f, "https://rpc");
    const all = await readBurns(rpc, ENGINE, 90_000, 10_000);
    expect(all.complete).toBe(true);
    expect(all.burns.map((b) => b.block)).toEqual([100_002, 100_001, 100_000]);
    const part = await readBurns(rpc, ENGINE, 0, 10_000, 2);
    expect(part.complete).toBe(false);
    expect(hype(10n ** 18n * 3n / 2n)).toBe(1.5);
  });
});

describe("pipelineFromStatus", () => {
  it("is null without an elysium section", () => {
    expect(pipelineFromStatus({ mode: "live" })).toBeNull();
    expect(pipelineFromStatus(null)).toBeNull();
    expect(pipelineFromStatus({ elysium: { mode: "weird", steps: [] } })?.mode).toBe("dry-run");
  });
});
