import { describe, it, expect } from "vitest";
import { loadTreasury, loadClaims, solInflow, makeClients, type TreasuryConfig } from "../api/_treasury";

const FEE = "Fee1111111111111111111111111111111111111111";
const BUY = "Buy1111111111111111111111111111111111111111";
const MINT = "Mint111111111111111111111111111111111111111";
const HLA = "0x1111111111111111111111111111111111111111";

/** A fake network: Solana RPC methods, Hyperliquid info and Lighter account, keyed by request. */
function fakeFetch(opts: { sigs?: number } = {}) {
  const nSigs = opts.sigs ?? 3;
  const sigList = Array.from({ length: nSigs }, (_, i) => ({ signature: `s${i}`, err: i === 1 ? { x: 1 } : null }));
  const solana = (body: any): any => {
    const [a, b] = body.params ?? [];
    switch (body.method) {
      case "getBalance": return { value: a === FEE ? 2_500_000_000 : 1_000_000_000 };
      case "getTokenAccountsByOwner": {
        const amt = b.mint === MINT ? (a === BUY ? 1234 : 0) : a === FEE ? 50 : 0;
        return { value: [{ account: { data: { parsed: { info: { tokenAmount: { uiAmount: amt } } } } } }] };
      }
      case "getSignaturesForAddress": {
        const start = b.before ? sigList.findIndex((s) => s.signature === b.before) + 1 : 0;
        return sigList.slice(start, start + b.limit);
      }
      case "getTransaction": {
        const i = Number(String(a).slice(1));
        // every even tx pays the fee wallet 1 SOL; odd ones send 0.5 SOL out
        const pre = 10e9, post = i % 2 === 0 ? 11e9 : 9.5e9;
        return { meta: { err: null, preBalances: [5e9, pre], postBalances: [5e9, post] }, transaction: { message: { accountKeys: [{ pubkey: "Other" }, { pubkey: FEE }] } } };
      }
      case "getTokenSupply": return { value: { uiAmount: 900_000_000 } };
    }
    return null;
  };
  return async (url: string, init?: RequestInit): Promise<Response> => {
    const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.includes("solana")) {
      if (Array.isArray(body)) return ok(body.map((b: any) => ({ jsonrpc: "2.0", id: b.id, result: solana(b) })));
      return ok({ result: solana(body) });
    }
    if (url.includes("hyperliquid")) {
      if (body.type === "allMids") return ok({ SOL: "100" });
      if (body.type === "clearinghouseState" && !body.dex) return ok({ marginSummary: { accountValue: "520" }, assetPositions: [{ position: { coin: "NVDA", szi: "-2", positionValue: "360", unrealizedPnl: "-1.5" } }] });
      if (body.type === "clearinghouseState") return ok({ marginSummary: { accountValue: "10" }, assetPositions: [] });
      if (body.type === "spotClearinghouseState") return ok({ balances: [{ coin: "USDC", total: "5" }, { coin: "USOL", total: "0.5" }] });
      if (body.type === "userFunding") return ok([{ delta: { usdc: "1.25" } }, { delta: { usdc: "0.75" } }]);
    }
    if (url.includes("zklighter")) return ok({ accounts: [{ total_asset_value: "498", positions: [{ symbol: "NVDA", position: "2", sign: 1, position_value: "361", unrealized_pnl: "1.2" }] }] });
    if (url.includes("jup.ag")) return ok({ [MINT]: { usdPrice: 0.002 } });
    return new Response("no", { status: 404 });
  };
}

const cfg: TreasuryConfig = {
  token: { symbol: "EQX", name: "Equinox", mint: MINT, initialSupply: 1_000_000_000, launchpad: "pump.fun" },
  profitSplit: { buybackBurnPct: 70, compoundPct: 30 },
  claimedBeforeTrackingSol: 0.5,
  wallets: [
    { id: "fees", label: "Fee wallet", role: "fees", chain: "solana", address: FEE },
    { id: "buyback", label: "Buyback", role: "buyback", chain: "solana", address: BUY },
    { id: "hl", label: "Desk A", role: "strategy", chain: "hyperliquid", address: HLA, depositedUsd: 500 },
    { id: "li", label: "Desk B", role: "strategy", chain: "lighter", address: "42", depositedUsd: 500 },
    { id: "c", label: "Desk C", role: "strategy", chain: "drift", address: "", planned: true },
    { id: "empty", label: "Spare", role: "strategy", chain: "hyperliquid", address: "" },
  ],
};

describe("treasury", () => {
  it("reads every wallet and totals the desks", async () => {
    const t = await loadTreasury(cfg, fakeFetch(), "https://solana.test");
    const by = Object.fromEntries(t.wallets.map((w) => [w.id, w]));
    expect(by.fees.status).toBe("live");
    expect(by.fees.sol).toBe(2.5);
    expect(by.fees.usdc).toBe(50);
    expect(by.fees.valueUsd).toBe(300); // 2.5 SOL at $100 + 50 USDC
    expect(by.buyback.tokens).toBe(1234);
    expect(by.hl.equityUsd).toBe(585); // 520 main + 10 xyz + 5 spot USDC + 0.5 USOL at $100
    expect(by.hl.fundingUsd).toBe(2);
    expect(by.hl.positions).toEqual([{ market: "NVDA", side: "short", sizeUsd: 360, pnlUsd: -1.5 }]);
    expect(by.li.equityUsd).toBe(498);
    expect(by.li.positions?.[0].side).toBe("long");
    expect(by.c.status).toBe("planned");
    expect(by.empty.status).toBe("not-set-up");
    expect(t.desks).toMatchObject({ equityUsd: 1083, depositedUsd: 1000, pnlUsd: 83, fundingUsd: 2, live: 2, planned: 1 });
  });

  it("counts fee claims as inflows to the fee wallet, plus history before tracking", async () => {
    const t = await loadClaims(cfg, fakeFetch(), "https://solana.test");
    // txs s0 and s2 pay in 1 SOL each; s1 failed and is skipped; 0.5 SOL was recorded before tracking
    expect(t).toMatchObject({ sol: 2.5, transfers: 2, complete: true, usd: 250, tracking: true });
  });

  it("reports burns from the mint's supply and the live price", async () => {
    const t = await loadTreasury(cfg, fakeFetch(), "https://solana.test");
    expect(t.token.burned).toBe(100_000_000);
    expect(t.token.burnedPct).toBe(10);
    expect(t.token.priceUsd).toBe(0.002);
  });

  it("says the claim total is partial when the wallet has more history than it read", async () => {
    const c = makeClients(fakeFetch({ sigs: 250 }), "https://solana.test");
    const capped = await solInflow(c, FEE, 120);
    expect(capped.complete).toBe(false);
    const full = await solInflow(c, FEE, 300);
    expect(full.complete).toBe(true);
  });

  it("marks a wallet with a bad address as an error instead of failing the page", async () => {
    const t = await loadTreasury({ ...cfg, wallets: [{ id: "x", label: "X", role: "fees", chain: "solana", address: "0xnope" }] }, fakeFetch(), "https://solana.test");
    expect(t.wallets[0].status).toBe("error");
  });
});
