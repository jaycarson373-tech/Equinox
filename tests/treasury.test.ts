import { describe, it, expect } from "vitest";
import { loadTreasury, loadClaims, loadBurns, loadHistory, combineHistory, hyperliquidFunding, solInflow, makeClients, type TreasuryConfig } from "../api/_treasury";

const FEE = "Fee1111111111111111111111111111111111111111";
const BUY = "Buy1111111111111111111111111111111111111111";
const MINT = "Mint111111111111111111111111111111111111111";
const HLA = "0x1111111111111111111111111111111111111111";

/** A fake network: Solana RPC methods, Hyperliquid info and Lighter account, keyed by request. */
const NOW = 1_800_000_000_000;
const H = 3_600_000;

function fakeFetch(opts: { sigs?: number; funding?: { time: number; delta: { usdc: string } }[]; bot?: object } = {}) {
  const nSigs = opts.sigs ?? 3;
  const fundingRows = opts.funding ?? [{ time: NOW - 10 * H, delta: { usdc: "1.25" } }, { time: NOW - 2 * H, delta: { usdc: "0.75" } }];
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
        if (a === BUY) return b.before ? [] : [0, 1, 2].map((n) => ({ signature: `burn${n}`, err: null, blockTime: 1_700_000_000 + n }));
        const start = b.before ? sigList.findIndex((s) => s.signature === b.before) + 1 : 0;
        return sigList.slice(start, start + b.limit);
      }
      case "getTransaction": {
        if (String(a).startsWith("burn")) {
          const n = Number(String(a).slice(4));
          return { blockTime: 1_700_000_000 + n, meta: { err: null, innerInstructions: [] }, transaction: { message: { accountKeys: [], instructions: [
            n % 2 === 0 ? { parsed: { type: "burnChecked", info: { mint: MINT, authority: BUY, tokenAmount: { uiAmount: 1000 } } } } : { parsed: { type: "transfer", info: {} } },
          ] } } };
        }
        const i = Number(String(a).slice(1));
        // every even tx pays the fee wallet 1 SOL; odd ones send 0.5 SOL out
        const pre = 10e9, post = i % 2 === 0 ? 11e9 : 9.5e9;
        return { meta: { err: null, preBalances: [5e9, pre], postBalances: [5e9, post] }, transaction: { message: { accountKeys: [{ pubkey: "Other" }, { pubkey: FEE }] } } };
      }
      case "getTokenSupply": return { value: { uiAmount: 900_000_000, decimals: 6 } };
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
      if (body.type === "clearinghouseState" && !body.dex) return ok({ marginSummary: { accountValue: "520" }, assetPositions: [] });
      if (body.type === "clearinghouseState") return ok({ marginSummary: { accountValue: "10" }, assetPositions: [{ position: { coin: "xyz:NVDA", szi: "-2", positionValue: "360", unrealizedPnl: "-1.5", liquidationPx: "234", cumFunding: { sinceOpen: "-0.4" } } }] });
      if (body.type === "spotClearinghouseState") return ok({ balances: [{ coin: "USDC", total: "5" }, { coin: "USOL", total: "0.5" }] });
      if (body.type === "userFunding") return ok(fundingRows.filter((f) => f.time >= body.startTime && f.time <= (body.endTime ?? Infinity)).slice(0, 500));
      if (body.type === "portfolio") return ok([["day", { pnlHistory: [] }], ["allTime", { pnlHistory: [[NOW - 2 * 86_400_000, "0"], [NOW - 86_400_000, "5"], [NOW, "7"]] }]]);
    }
    if (url.includes("zklighter") && url.includes("/pnl")) return ok({ pnl: [{ timestamp: (NOW - 86_400_000) / 1000, trade_pnl: 2 }, { timestamp: NOW / 1000, trade_pnl: 3 }] });
    if (url.includes("zklighter")) return ok({ accounts: [{ total_asset_value: "498", positions: [{ symbol: "NVDA", position: "2", sign: 1, position_value: "361", unrealized_pnl: "1.2", liquidation_price: "120", total_funding_paid_out: "0.1" }] }] });
    if (url.includes("bot.test")) return opts.bot ? ok(opts.bot) : new Response("down", { status: 503 });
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
    const t = await loadTreasury(cfg, fakeFetch(), "https://solana.test", NOW);
    const by = Object.fromEntries(t.wallets.map((w) => [w.id, w]));
    expect(by.fees.status).toBe("live");
    expect(by.fees.sol).toBe(2.5);
    expect(by.fees.usdc).toBe(50);
    expect(by.fees.valueUsd).toBe(300); // 2.5 SOL at $100 + 50 USDC
    expect(by.buyback.tokens).toBe(1234);
    expect(by.hl.equityUsd).toBe(585); // 520 main + 10 xyz + 5 spot USDC + 0.5 USOL at $100
    expect(by.hl.fundingUsd).toBe(2);
    expect(by.hl.positions).toEqual([{ market: "xyz:NVDA", side: "short", sizeUsd: 360, pnlUsd: -1.5, venue: "Hyperliquid", mark: 180, liquidation: 234, fundingUsd: 0.4 }]);
    expect(by.li.equityUsd).toBe(498);
    expect(by.li.positions?.[0].side).toBe("long");
    expect(by.li.fundingUsd).toBe(-0.1);                     // Lighter: what the open legs earned
    expect(by.c.status).toBe("planned");
    expect(by.empty.status).toBe("not-set-up");
    expect(t.desks).toMatchObject({ equityUsd: 1083, depositedUsd: 1000, pnlUsd: 83, live: 2, planned: 1, depositsFrom: "config" });
    expect(t.desks.fundingUsd).toBeCloseTo(1.9);
    expect(t.bot).toBeNull();
    // one pair across both desks, matched by market, with both legs, funding and the nearer liquidation
    expect(t.pairs).toHaveLength(1);
    expect(t.pairs[0]).toMatchObject({ market: "NVDA", hedged: true, sizeUsd: 361, liqDistancePct: 30 });
    expect(t.pairs[0].fundingUsd).toBeCloseTo(0.3);
  });

  it("counts routed fees as deposits, not profit, when the bot's ledger is there", async () => {
    const bot = { mode: "live", state: "running", last_step_at: NOW - 60_000, action_needed: [{}], ledger: { capital_usd: 1030, deposited_usd: 1060, burned_usd: 70, compounded_usd: 30, by_desk: { hl: 560, li: 500 } } };
    const t = await loadTreasury(cfg, fakeFetch({ bot }), "https://solana.test", NOW, "https://bot.test/status");
    // equity 1083 + 70 already burned - 1060 deposited (1000 by hand + 60 routed)
    expect(t.desks).toMatchObject({ depositedUsd: 1060, pnlUsd: 93, burnedUsd: 70, depositsFrom: "ledger" });
    expect(t.wallets.find((w) => w.id === "hl")?.depositedUsd).toBe(560);
    expect(t.bot).toMatchObject({ mode: "live", state: "running", lastStepAt: NOW - 60_000, actionNeeded: 1 });
    const paper = await loadTreasury(cfg, fakeFetch({ bot: { ...bot, mode: "paper" } }), "https://solana.test", NOW, "https://bot.test/status");
    expect(paper.desks.depositsFrom).toBe("config");             // paper numbers never reach the site's P&L
    const down = await loadTreasury(cfg, fakeFetch(), "https://solana.test", NOW, "https://bot.test/status");
    expect(down.bot).toBeNull();
  });

  it("pages Hyperliquid funding back from today, so recent entries are always in", async () => {
    // 1,200 hourly entries: more than one 500-entry page
    const funding = Array.from({ length: 1200 }, (_, i) => ({ time: NOW - (i + 1) * H, delta: { usdc: i < 24 ? "1" : "0.01" } }));
    const c = makeClients(fakeFetch({ funding }), "https://solana.test");
    const f = await hyperliquidFunding(c, HLA, NOW - 365 * 86_400_000, NOW);
    expect(f.complete).toBe(true);
    expect(f.usd).toBeCloseTo(24 + 1176 * 0.01, 6);
    const capped = await hyperliquidFunding(c, HLA, NOW - 365 * 86_400_000, NOW, 2);
    expect(capped.complete).toBe(false);
    expect(capped.usd).toBeGreaterThanOrEqual(24);               // the last day is in even when capped
    expect(capped.fromMs).toBeGreaterThan(NOW - 365 * 86_400_000);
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

  it("reads every claim, past 300 transactions", async () => {
    const c = makeClients(fakeFetch({ sigs: 450 }), "https://solana.test");
    const r = await solInflow(c, FEE);
    expect(r.complete).toBe(true);
    expect(r.transfers).toBe(225);
  });

  it("lists burns of the mint by the buyback wallet, with Solscan links", async () => {
    const b = await loadBurns(cfg, fakeFetch(), "https://solana.test", NOW);
    expect(b.tracking).toBe(true);
    expect(b.burns.map((x) => x.signature)).toEqual(["burn2", "burn0"]);
    expect(b.totalTokens).toBe(2000);
    expect(b.burns[0].url).toBe("https://solscan.io/tx/burn2");
    const none = await loadBurns({ ...cfg, token: { ...cfg.token, mint: "" } }, fakeFetch(), "https://solana.test", NOW);
    expect(none).toMatchObject({ tracking: false, burns: [] });
  });

  it("builds a daily P&L history from both desks", async () => {
    const h = await loadHistory(cfg, fakeFetch(), NOW);
    expect(h.sources).toEqual(["Desk A", "Desk B"]);
    expect(h.points.map((p) => p.pnlUsd)).toEqual([0, 7, 10]);
    expect(combineHistory([])).toEqual([]);
    expect(combineHistory([[[0, 1], [3 * 86_400_000, 4]]]).map((p) => p.pnlUsd)).toEqual([1, 1, 1, 4]);
  });

  it("marks a wallet with a bad address as an error instead of failing the page", async () => {
    const t = await loadTreasury({ ...cfg, wallets: [{ id: "x", label: "X", role: "fees", chain: "solana", address: "0xnope" }] }, fakeFetch(), "https://solana.test");
    expect(t.wallets[0].status).toBe("error");
  });
});
