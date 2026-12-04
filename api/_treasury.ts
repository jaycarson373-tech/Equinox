// Reads every Equinox wallet live: the Solana fee and buyback wallets, the token's supply (for burns),
// and the strategy desks on Hyperliquid and Lighter. Pure over an injected fetch, so it's testable.
import { marketOf } from "./_opps.js";

export type Chain = "solana" | "hyperliquid" | "lighter" | "drift" | "aster";
export type Role = "fees" | "buyback" | "strategy";
export type WalletSlot = {
  id: string; label: string; role: Role; chain: Chain; address: string;
  depositedUsd?: number; planned?: boolean; note?: string;
  route?: "sol" | "usdc"; routeShare?: number; solanaDeposit?: string;
  /** set when the address can't be trusted (a key and an override disagree); the wallet is shown as an error */
  issue?: string;
};
export type TreasuryConfig = {
  token: { symbol: string; name: string; mint: string; initialSupply: number; launchpad?: string; feeNote?: string; x?: string };
  profitSplit: { buybackBurnPct: number; compoundPct: number };
  claimedBeforeTrackingSol: number;
  wallets: WalletSlot[];
};
export type Position = {
  market: string; side: "long" | "short"; sizeUsd: number; pnlUsd: number;
  venue?: "Hyperliquid" | "Lighter"; mark?: number; liquidation?: number | null; fundingUsd?: number;
};
/** Both legs of one market, from the desks' positions. `hedged` when one is long and the other short. */
export type PairView = { market: string; legs: Position[]; hedged: boolean; fundingUsd: number; liqDistancePct: number | null; sizeUsd: number };
/** What the desk bot publishes about itself (BOT_STATUS_URL). Only live mode counts. */
export type BotStatus = {
  mode: "live" | "paper"; state: string; lastStepAt?: number; updatedAt?: number; actionNeeded: number;
  ledger?: { capitalUsd: number; depositedUsd: number; burnedUsd: number; compoundedUsd: number; byDesk: Record<string, number> };
};
export type WalletView = WalletSlot & {
  status: "live" | "not-set-up" | "planned" | "error";
  error?: string;
  sol?: number; usdc?: number; tokens?: number; // Solana wallets
  equityUsd?: number; fundingUsd?: number; positions?: Position[]; // desks
  fundingSinceMs?: number; fundingScope?: "12mo" | "open-legs";
  valueUsd: number;
  explorer?: string;
};
export type Treasury = {
  updatedAt: number;
  token: TreasuryConfig["token"] & { supply?: number; burned?: number; burnedPct?: number; priceUsd?: number };
  profitSplit: TreasuryConfig["profitSplit"];
  solUsd: number;
  desks: {
    equityUsd: number; depositedUsd: number; pnlUsd: number; fundingUsd: number; live: number; planned: number;
    /** where depositedUsd comes from: the bot's ledger (routed fees included) or config's depositedUsd */
    depositsFrom: "ledger" | "config"; burnedUsd: number;
  };
  pairs: PairView[];
  bot: BotStatus | null;
  wallets: WalletView[];
  /** what's still missing or inconsistent in the deployment's setup (public facts only) */
  setup?: { launched: boolean; issues: string[]; notes: string[] };
};

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const HL = "https://api.hyperliquid.xyz/info";
const LIGHTER = "https://mainnet.zklighter.elliot.ai/api/v1";
const SOLSCAN = "https://solscan.io/account/";
const isSolAddress = (a: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a);
const isEvmAddress = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

export function makeClients(fetchImpl: Fetch, solanaRpc: string) {
  const json = async (url: string, init?: RequestInit) => {
    const r = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(12_000) });
    if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}`);
    return r.json();
  };
  const rpc = async (method: string, params: unknown[]) => {
    const j = await json(solanaRpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    if (j.error) throw new Error(`Solana RPC: ${j.error.message ?? "error"}`);
    return j.result;
  };
  /** Many calls at once: one JSON-RPC batch request, or, where the RPC refuses batches (Helius' free plan
   *  does), the calls one by one, a few at a time. A call that errors comes back as null. */
  let batches = true;
  const rpcBatch = async (calls: [string, unknown[]][]) => {
    if (!calls.length) return [];
    if (batches) {
      try {
        const body = calls.map(([method, params], id) => ({ jsonrpc: "2.0", id, method, params }));
        const out: any[] = await json(solanaRpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        if (Array.isArray(out)) {
          const byId = new Map(out.map((r: any) => [r.id, r.error ? null : r.result]));
          return calls.map((_, i) => byId.get(i) ?? null);
        }
      } catch { /* fall back to single calls */ }
      batches = false;
    }
    const results: any[] = new Array(calls.length).fill(null);
    let next = 0;
    const worker = async () => {
      while (next < calls.length) {
        const i = next++;
        for (let attempt = 0; attempt < 3; attempt++) {
          try { results[i] = await rpc(calls[i][0], calls[i][1]); break; }
          catch (e: any) { if (!/429/.test(String(e?.message))) break; await new Promise((r) => setTimeout(r, 400 * (attempt + 1))); }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, calls.length) }, worker));
    return results;
  };
  const hl = (body: object) => json(HL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { json, rpc, rpcBatch, hl };
}
type Clients = ReturnType<typeof makeClients>;

/** SOL, USDC and token balances of a Solana wallet. */
export async function solanaBalances(c: Clients, address: string, mint: string) {
  const [bal, usdc, tok] = await Promise.all([
    c.rpc("getBalance", [address, { commitment: "confirmed" }]),
    c.rpc("getTokenAccountsByOwner", [address, { mint: USDC_MINT }, { encoding: "jsonParsed" }]),
    mint ? c.rpc("getTokenAccountsByOwner", [address, { mint }, { encoding: "jsonParsed" }]) : Promise.resolve({ value: [] }),
  ]);
  const sum = (r: any) => (r?.value ?? []).reduce((a: number, x: any) => a + num(x.account?.data?.parsed?.info?.tokenAmount?.uiAmount), 0);
  return { sol: num(bal?.value) / 1e9, usdc: sum(usdc), tokens: sum(tok) };
}

/**
 * SOL that has flowed into the fee wallet: the sum of every positive change in its SOL balance over its
 * recent transactions (claims of the trading fee, plus anything else sent to it). Outflows to the desks
 * are not subtracted. Pages back through its whole history, up to `maxTx` transactions; `complete` says
 * whether that covered all of it.
 */
export async function solInflow(c: Clients, address: string, maxTx = 5000) {
  let before: string | undefined;
  let seen = 0, ended = false;
  const sigs: string[] = [];
  while (seen < maxTx) {
    const limit = Math.min(100, maxTx - seen);
    const page: any[] = await c.rpc("getSignaturesForAddress", [address, { limit, ...(before ? { before } : {}) }]);
    if (!page?.length) { ended = true; break; }
    seen += page.length;
    for (const s of page) if (!s.err) sigs.push(s.signature);
    before = page[page.length - 1].signature;
    if (page.length < limit) { ended = true; break; } // the wallet has no older history
  }
  let sol = 0, transfers = 0;
  const opts = { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" };
  for (let i = 0; i < sigs.length; i += 50) {
    const txs = await c.rpcBatch(sigs.slice(i, i + 50).map((s) => ["getTransaction", [s, opts]] as [string, unknown[]]));
    for (const tx of txs) {
      if (!tx?.meta || tx.meta.err) continue;
      const keys: any[] = tx.transaction?.message?.accountKeys ?? [];
      const idx = keys.findIndex((k) => (typeof k === "string" ? k : k.pubkey) === address);
      if (idx < 0) continue;
      const delta = num(tx.meta.postBalances?.[idx]) - num(tx.meta.preBalances?.[idx]);
      if (delta > 0) { sol += delta / 1e9; transfers++; }
    }
  }
  return { sol, transfers, complete: ended };
}

/**
 * Funding received by a Hyperliquid account since `sinceMs`. userFunding returns at most 500 entries per call,
 * oldest first, so a long history read from the start would miss the recent ones. This walks back from `now`
 * in windows, halving a window that comes back full, and stops at `maxCalls`; `fromMs` says how far back
 * the total reaches (sinceMs when it's complete).
 */
export async function hyperliquidFunding(c: Clients, address: string, sinceMs: number, now: number, maxCalls = 16) {
  let end = now, span = 30 * 86_400_000, calls = 0, usd = 0;
  while (end > sinceMs && calls < maxCalls) {
    const start = Math.max(sinceMs, end - span);
    const rows = await c.hl({ type: "userFunding", user: address, startTime: start, endTime: end });
    calls++;
    const list: any[] = Array.isArray(rows) ? rows : [];
    if (list.length >= 500 && span > 3_600_000) { span = Math.max(3_600_000, Math.floor(span / 2)); continue; }
    usd += list.reduce((a: number, f: any) => a + num(f.delta?.usdc), 0);
    end = start - 1;
    if (list.length < 100) span = Math.min(span * 2, 180 * 86_400_000);
  }
  return { usd, fromMs: end > sinceMs ? end + 1 : sinceMs, complete: end <= sinceMs };
}

/** A Hyperliquid account: equity across the main and xyz perp books plus spot USDC, open positions,
 *  and funding received since `sinceMs`. */
export async function hyperliquidDesk(c: Clients, address: string, sinceMs: number, solUsd = 0, now = Date.now()) {
  const [main, xyz, spot, funding] = await Promise.all([
    c.hl({ type: "clearinghouseState", user: address }),
    c.hl({ type: "clearinghouseState", user: address, dex: "xyz" }).catch(() => null),
    c.hl({ type: "spotClearinghouseState", user: address }).catch(() => null),
    hyperliquidFunding(c, address, sinceMs, now).catch(() => null),
  ]);
  const positions: Position[] = [];
  for (const book of [main, xyz]) for (const p of book?.assetPositions ?? []) {
    const s = num(p.position?.szi);
    if (!s) continue;
    const size = Math.abs(num(p.position.positionValue));
    const liq = num(p.position.liquidationPx);
    positions.push({
      market: String(p.position.coin), side: s > 0 ? "long" : "short", sizeUsd: size, pnlUsd: num(p.position.unrealizedPnl),
      venue: "Hyperliquid", mark: size / Math.abs(s), liquidation: liq > 0 ? liq : null,
      fundingUsd: -num(p.position.cumFunding?.sinceOpen), // cumFunding counts funding paid
    });
  }
  const spotOf = (coin: string) => num((spot?.balances ?? []).find((b: any) => b.coin === coin)?.total);
  // spot USDC, plus SOL bridged in from Solana (USOL) that the bot hasn't sold for USDC yet
  const spotUsd = spotOf("USDC") + spotOf("USOL") * solUsd;
  const equityUsd = num(main?.marginSummary?.accountValue) + num(xyz?.marginSummary?.accountValue) + spotUsd;
  return {
    equityUsd, positions, fundingScope: "12mo" as const,
    ...(funding ? { fundingUsd: funding.usd, fundingSinceMs: funding.fromMs } : {}),
  };
}

/** A Lighter account by its L1 (Ethereum) address, or by its account index. Lighter's funding history needs
 *  the account's auth token, so funding here is what the open legs have earned (total_funding_paid_out). */
export async function lighterDesk(c: Clients, address: string) {
  const by = /^\d+$/.test(address) ? "index" : "l1_address";
  const body = await c.json(`${LIGHTER}/account?by=${by}&value=${address}`);
  const accounts: any[] = body?.accounts ?? [];
  let equityUsd = 0, fundingUsd = 0;
  const positions: Position[] = [];
  for (const a of accounts) {
    equityUsd += num(a.total_asset_value ?? a.collateral);
    for (const p of a.positions ?? []) {
      const size = num(p.position);
      if (!size) continue;
      const value = Math.abs(num(p.position_value));
      const liq = num(p.liquidation_price);
      const funding = -num(p.total_funding_paid_out);
      fundingUsd += funding;
      positions.push({
        market: String(p.symbol), side: num(p.sign) < 0 ? "short" : "long", sizeUsd: value, pnlUsd: num(p.unrealized_pnl),
        venue: "Lighter", mark: value / Math.abs(size), liquidation: liq > 0 ? liq : null, fundingUsd: funding,
      });
    }
  }
  if (!accounts.length) throw new Error("No Lighter account for this address yet");
  return { equityUsd, fundingUsd, fundingScope: "open-legs" as const, positions };
}

/** Group the desks' positions into pairs by market: both legs, funding earned, and the nearer liquidation. */
export function pairUp(wallets: WalletView[]): PairView[] {
  const by = new Map<string, Position[]>();
  for (const w of wallets) for (const p of w.positions ?? []) {
    if (!p.venue) continue;
    const m = marketOf(p.venue, p.market);
    by.set(m, [...(by.get(m) ?? []), p]);
  }
  return [...by.entries()].map(([market, legs]) => {
    const dists = legs.filter((l) => l.liquidation && l.mark).map((l) => (Math.abs(l.liquidation! - l.mark!) / l.mark!) * 100);
    return {
      market, legs,
      hedged: legs.length === 2 && new Set(legs.map((l) => l.side)).size === 2,
      fundingUsd: legs.reduce((a, l) => a + (l.fundingUsd ?? 0), 0),
      liqDistancePct: dists.length ? Math.min(...dists) : null,
      sizeUsd: Math.max(...legs.map((l) => l.sizeUsd)),
    };
  }).sort((a, b) => b.sizeUsd - a.sizeUsd);
}

/** The bot's status, if BOT_STATUS_URL is set and answers. Anything but a live bot is ignored for numbers. */
export async function loadBotStatus(c: Clients, url?: string): Promise<BotStatus | null> {
  if (!url) return null;
  try {
    const s = await c.json(url);
    const l = s?.ledger;
    return {
      mode: s?.mode === "live" ? "live" : "paper", state: String(s?.state ?? "unknown"),
      lastStepAt: num(s?.last_step_at) || undefined, updatedAt: num(s?.updated_at) || undefined,
      actionNeeded: Array.isArray(s?.action_needed) ? s.action_needed.length : 0,
      ...(l ? { ledger: { capitalUsd: num(l.capital_usd), depositedUsd: num(l.deposited_usd), burnedUsd: num(l.burned_usd), compoundedUsd: num(l.compounded_usd), byDesk: Object.fromEntries(Object.entries(l.by_desk ?? {}).map(([k, v]) => [k, num(v)])) } } : {}),
    };
  } catch {
    return null;
  }
}

export async function loadTreasury(cfg: TreasuryConfig, fetchImpl: Fetch, solanaRpc: string, now = Date.now(), botStatusUrl?: string): Promise<Treasury> {
  const c = makeClients(fetchImpl, solanaRpc);
  const [mids, botRaw] = await Promise.all([c.hl({ type: "allMids" }).catch(() => ({})), loadBotStatus(c, botStatusUrl)]);
  const bot = botRaw;
  const ledger = bot?.mode === "live" ? bot.ledger : undefined;
  const solUsd = num(mids?.SOL);
  const since = now - 365 * 86_400_000;

  const wallets: WalletView[] = await Promise.all(cfg.wallets.map(async (w): Promise<WalletView> => {
    const base: WalletView = { ...w, status: w.planned ? "planned" : "not-set-up", valueUsd: 0 };
    if (w.issue) return { ...base, status: "error", error: w.issue };
    if (w.planned && !w.address) return base;
    if (!w.address) return base;
    try {
      if (w.chain === "solana") {
        if (!isSolAddress(w.address)) throw new Error("Not a Solana address");
        const b = await solanaBalances(c, w.address, cfg.token.mint);
        return { ...base, ...b, status: "live", valueUsd: b.sol * solUsd + b.usdc, explorer: SOLSCAN + w.address };
      }
      if (w.chain === "hyperliquid") {
        if (!isEvmAddress(w.address)) throw new Error("Not an EVM address");
        const d = await hyperliquidDesk(c, w.address, since, solUsd, now);
        return { ...base, ...d, status: "live", valueUsd: d.equityUsd, explorer: `https://app.hyperliquid.xyz/explorer/address/${w.address}` };
      }
      if (w.chain === "lighter") {
        const d = await lighterDesk(c, w.address);
        return { ...base, ...d, status: "live", valueUsd: d.equityUsd, explorer: `https://app.lighter.xyz/explorer/accounts/${w.address}` };
      }
      return { ...base, status: "planned", error: "No reader for this venue yet" };
    } catch (e: any) {
      return { ...base, status: "error", error: String(e?.message ?? e) };
    }
  }));

  // Burns: the mint's supply falls when EQX is burned.
  const token: Treasury["token"] = { ...cfg.token };
  if (cfg.token.mint && isSolAddress(cfg.token.mint)) {
    try {
      const s = await c.rpc("getTokenSupply", [cfg.token.mint]);
      token.supply = num(s?.value?.uiAmount);
      token.burned = Math.max(0, cfg.token.initialSupply - token.supply);
      token.burnedPct = cfg.token.initialSupply ? (token.burned / cfg.token.initialSupply) * 100 : 0;
    } catch { /* supply stays unknown */ }
    try {
      const q = await c.json(`https://lite-api.jup.ag/price/v3?ids=${cfg.token.mint}`);
      token.priceUsd = num(q?.[cfg.token.mint]?.usdPrice) || undefined;
    } catch { /* price stays unknown */ }
  }

  // Deposits: the bot's ledger counts routed fees as they land; without it, config's depositedUsd.
  if (ledger) for (const w of wallets) if (w.role === "strategy" && w.id in ledger.byDesk) w.depositedUsd = ledger.byDesk[w.id];
  const desks = wallets.filter((w) => w.role === "strategy");
  const live = desks.filter((w) => w.status === "live");
  const equityUsd = live.reduce((a, w) => a + (w.equityUsd ?? 0), 0);
  const depositedUsd = ledger ? ledger.depositedUsd : live.reduce((a, w) => a + (w.depositedUsd ?? 0), 0);
  const burnedUsd = ledger?.burnedUsd ?? 0;
  return {
    updatedAt: now,
    token,
    profitSplit: cfg.profitSplit,
    solUsd,
    desks: {
      // profit already sent to the burn left the desks, so it counts back in
      equityUsd, depositedUsd, pnlUsd: equityUsd + burnedUsd - depositedUsd, burnedUsd,
      depositsFrom: ledger ? "ledger" : "config",
      fundingUsd: live.reduce((a, w) => a + (w.fundingUsd ?? 0), 0),
      live: live.length, planned: desks.filter((w) => w.status === "planned").length,
    },
    pairs: pairUp(live),
    bot,
    wallets,
  };
}

export type Claims = { updatedAt: number; sol: number; usd: number; transfers: number; complete: boolean; tracking: boolean };

/** Total trading fees claimed: inflows to the fee wallet, plus anything recorded before tracking began.
 *  Slower than the balances (it reads the wallet's history), so it has its own endpoint and a longer cache. */
export async function loadClaims(cfg: TreasuryConfig, fetchImpl: Fetch, solanaRpc: string, now = Date.now()): Promise<Claims> {
  const c = makeClients(fetchImpl, solanaRpc);
  const solUsd = num((await c.hl({ type: "allMids" }).catch(() => ({})))?.SOL);
  const fee = cfg.wallets.find((w) => w.role === "fees" && w.address && isSolAddress(w.address));
  let r = { sol: 0, transfers: 0, complete: true };
  if (fee) r = await solInflow(c, fee.address);
  const sol = r.sol + cfg.claimedBeforeTrackingSol;
  return { updatedAt: now, sol, usd: sol * solUsd, transfers: r.transfers, complete: r.complete, tracking: !!fee };
}

export type HistoryPoint = { t: number; pnlUsd: number };
export type History = { updatedAt: number; points: HistoryPoint[]; sources: string[] };

/** Several cumulative P&L series ([ms, usd] points) summed at the end of each day. A series counts as 0
 *  before its first point (the account didn't trade yet) and holds its last value after it. */
export function combineHistory(series: [number, number][][], day = 86_400_000): HistoryPoint[] {
  const sorted = series.map((s) => [...s].sort((a, b) => a[0] - b[0])).filter((s) => s.length);
  if (!sorted.length) return [];
  const first = Math.min(...sorted.map((s) => s[0][0]));
  const last = Math.max(...sorted.map((s) => s[s.length - 1][0]));
  const out: HistoryPoint[] = [];
  const idx = sorted.map(() => -1);
  for (let t = Math.floor(first / day) * day + day - 1; ; t += day) {
    const at = Math.min(t, last);
    let sum = 0;
    sorted.forEach((s, k) => {
      while (idx[k] + 1 < s.length && s[idx[k] + 1][0] <= at) idx[k]++;
      if (idx[k] >= 0) sum += s[idx[k]][1];
    });
    out.push({ t: at, pnlUsd: sum });
    if (t >= last) break;
  }
  return out;
}

/** Desk P&L over time: Hyperliquid's `portfolio` (all-time P&L history) plus Lighter's daily P&L, per live desk.
 *  P&L, not equity, so deposits of routed fees don't show up as growth. */
export async function loadHistory(cfg: TreasuryConfig, fetchImpl: Fetch, now = Date.now()): Promise<History> {
  const c = makeClients(fetchImpl, "");
  const series: [number, number][][] = [];
  const sources: string[] = [];
  for (const w of cfg.wallets) {
    if (w.role !== "strategy" || w.planned || !w.address) continue;
    try {
      if (w.chain === "hyperliquid" && isEvmAddress(w.address)) {
        const p: any[] = await c.hl({ type: "portfolio", user: w.address });
        const all = (Array.isArray(p) ? p : []).find((x) => x?.[0] === "allTime")?.[1];
        const pts = (all?.pnlHistory ?? []).map((x: any) => [num(x[0]), num(x[1])] as [number, number]);
        if (pts.length) { series.push(pts); sources.push(w.label); }
      }
      if (w.chain === "lighter") {
        const by = /^\d+$/.test(w.address) ? "index" : "l1_address";
        const end = Math.floor(now / 1000), start = end - 365 * 86_400;
        const body = await c.json(`${LIGHTER}/pnl?by=${by}&value=${w.address}&resolution=1d&start_timestamp=${start}&end_timestamp=${end}&count_back=365`);
        const pts = (body?.pnl ?? []).map((x: any) => [num(x.timestamp) * 1000, num(x.trade_pnl)] as [number, number]);
        if (pts.length) { series.push(pts); sources.push(w.label); }
      }
    } catch { /* a desk that can't be read is left out and not named in `sources` */ }
  }
  return { updatedAt: now, points: combineHistory(series), sources };
}

export type Burn = { signature: string; t: number; tokens: number; url: string };
export type Burns = { updatedAt: number; burns: Burn[]; totalTokens: number; complete: boolean; tracking: boolean };

/** Every burn of the $EQX mint signed by the buyback wallet, read from its transaction history. */
export async function loadBurns(cfg: TreasuryConfig, fetchImpl: Fetch, solanaRpc: string, now = Date.now(), maxTx = 3000): Promise<Burns> {
  const c = makeClients(fetchImpl, solanaRpc);
  const wallet = cfg.wallets.find((w) => w.role === "buyback" && w.address && isSolAddress(w.address))?.address;
  const mint = cfg.token.mint;
  if (!wallet || !mint || !isSolAddress(mint)) return { updatedAt: now, burns: [], totalTokens: 0, complete: true, tracking: false };
  const supply = await c.rpc("getTokenSupply", [mint]).catch(() => null);
  const decimals = num(supply?.value?.decimals);
  let before: string | undefined, seen = 0, complete = false;
  const sigs: { signature: string; blockTime: number }[] = [];
  while (seen < maxTx) {
    const limit = Math.min(1000, maxTx - seen);
    const page: any[] = await c.rpc("getSignaturesForAddress", [wallet, { limit, ...(before ? { before } : {}) }]);
    if (!page?.length) { complete = true; break; }
    seen += page.length;
    for (const s of page) if (!s.err) sigs.push({ signature: s.signature, blockTime: num(s.blockTime) });
    before = page[page.length - 1].signature;
    if (page.length < limit) { complete = true; break; }
  }
  const burns: Burn[] = [];
  const opts = { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" };
  for (let i = 0; i < sigs.length; i += 50) {
    const txs = await c.rpcBatch(sigs.slice(i, i + 50).map((s) => ["getTransaction", [s.signature, opts]] as [string, unknown[]]));
    txs.forEach((tx: any, k: number) => {
      if (!tx?.meta || tx.meta.err) return;
      const ixs = [...(tx.transaction?.message?.instructions ?? []), ...(tx.meta.innerInstructions ?? []).flatMap((x: any) => x.instructions ?? [])];
      let tokens = 0;
      for (const ix of ixs) {
        const p = ix?.parsed;
        if (!p || (p.type !== "burn" && p.type !== "burnChecked") || p.info?.mint !== mint) continue;
        if (p.info.authority && p.info.authority !== wallet) continue;
        tokens += p.info.tokenAmount ? num(p.info.tokenAmount.uiAmount) : num(p.info.amount) / 10 ** decimals;
      }
      const s = sigs[i + k];
      if (tokens > 0) burns.push({ signature: s.signature, t: (num(tx.blockTime) || s.blockTime) * 1000, tokens, url: `https://solscan.io/tx/${s.signature}` });
    });
  }
  burns.sort((a, b) => b.t - a.t);
  return { updatedAt: now, burns, totalTokens: burns.reduce((a, b) => a + b.tokens, 0), complete, tracking: true };
}
