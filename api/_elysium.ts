// The Elysium edition's public state, read live: the EquinoxFeeVault and BurnEngine on Elysium, $EQX's Montra
// market, every burn (the engine's Burned events, with explorer links) and the pipeline's ledger from the bot's
// /status (Relay request ids and transaction hashes). Plain JSON-RPC with fixed selectors (checked against the
// contracts in tests/elysium.test.ts), pure over an injected fetch so it's testable. Public addresses only.
import edJson from "../config/elysium.json" with { type: "json" };

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Env = Record<string, string | undefined>;

export type Edition = typeof edJson;
export const ELYSIUM = { chainId: 99901, rpc: "https://rpc.elysium.kinetiq.xyz", explorer: "https://elysium.kinetiq.xyz" } as const;
export const RELAY_STATUS = "https://relay.link/transaction/";
export const DEAD = "0x000000000000000000000000000000000000dead";

/** 4-byte selectors (`cast sig`) and event topics (`cast keccak`). */
export const SEL = {
  token: "0xfc0c546a", claimed: "0xe834a834", deskBalance: "0x33e72f48", released: "0x96132521", toBurn: "0x246ea64e",
  claimable: "0xaf38d757", operator: "0x570ca735", bridge: "0xe78cea92", releases: "0x913e10e9", owner: "0x8da5cb5b",
  funded: "0xf3a504f2", spent: "0x7ab71b7a", burned: "0x73f42561", runs: "0xb5b24fd4", lastRun: "0x6ba18f92",
  maxPerRun: "0x406d853c", cooldown: "0x787a08a6", staleAfter: "0xd2e9db49", maxReleasePerRun: "0x839ebf2c",
  releaseCooldown: "0x0e0250ba", schedule: "0xb0604a26", balanceOf: "0x70a08231", totalSupply: "0x18160ddd", lastRelease: "0x180b2607",
} as const;
export const TOPIC = {
  Burned: "0x23ff0e75edf108e3d0392d92e13e8c8a868ef19001bd49f9e94876dc46dff87f",
  Claimed: "0xd8138f8a3f377c5259ca548e70e4c2de94f129f5a11036a15b69513cba2b426a",
  Released: "0xb21fb52d5749b80f3182f8c6992236b5e5576681880914484d7f4c9b062e619e",
  FallbackBurn: "0xc4d53c7e54ca65e0ee35c758aa0e7e7cedccfd7625ef46cea78e5c703633f655",
} as const;

export const isEvm = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const ZERO = /^0x0{40}$/i;
const word = (hex: string, i = 0) => BigInt("0x" + (hex.slice(2 + 64 * i, 2 + 64 * (i + 1)) || "0"));
const addr = (hex: string) => "0x" + hex.slice(26, 66).toLowerCase();
export const hype = (wei: bigint) => Number(wei / 10n ** 12n) / 1e6;
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
export const explorerTx = (h: string) => `${ELYSIUM.explorer}/tx/${h}`;
export const explorerAddress = (a: string) => `${ELYSIUM.explorer}/address/${a}`;

export type Contracts = { vault: string; engine: string; deployBlock: number; token: string };

/** Contract addresses: config/elysium.json, or the server's env (which must agree when both are set). */
export function contracts(env: Env = {}, ed: Edition = edJson): Contracts & { issues: string[] } {
  const issues: string[] = [];
  const pick = (label: string, envVal?: string, cfgVal?: string) => {
    const e = isEvm(envVal) ? envVal.toLowerCase() : "", c = isEvm(cfgVal) ? cfgVal.toLowerCase() : "";
    if (e && c && e !== c) { issues.push(`${label}: the environment and config/elysium.json disagree`); return ""; }
    return e || c;
  };
  return {
    vault: pick("FeeVault", env.ELY_VAULT_ADDRESS, ed.contracts.feeVault),
    engine: pick("BurnEngine", env.ELY_BURN_ENGINE_ADDRESS, ed.contracts.burnEngine),
    token: pick("$EQX", env.EQX_TOKEN_ADDRESS, ed.token.address),
    deployBlock: num(env.ELY_FROM_BLOCK) || num(ed.contracts.deployBlock),
    issues,
  };
}

export function makeRpc(fetchImpl: Fetch, url: string) {
  let id = 0;
  const call = async (method: string, params: unknown[]) => {
    const r = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), signal: AbortSignal.timeout(12_000) });
    if (!r.ok) throw new Error(`Elysium RPC answered ${r.status}`);
    const j: any = await r.json();
    if (j.error) throw new Error(`Elysium RPC: ${j.error.message ?? "error"}`);
    return j.result;
  };
  const eth = (to: string, data: string) => call("eth_call", [{ to, data }, "latest"]) as Promise<string>;
  return { call, eth, balance: async (a: string) => BigInt(await call("eth_getBalance", [a, "latest"])) };
}
type Rpc = ReturnType<typeof makeRpc>;

export type Burn = { tx: string; block: number; t: number | null; hypeIn: number; tokens: number; url: string };
export type LedgerStep = { step: string; state: string; leg: string | null; asset: string | null; amount: string | null; txHash: string | null; relayRequest: string | null; t: number; url: string | null; relayUrl: string | null; detail: Record<string, unknown> };
export type ElysiumState = {
  updatedAt: number;
  deployed: boolean;
  launched: boolean;
  chain: typeof ELYSIUM;
  contracts: Contracts;
  hypeUsd: number;
  token: { symbol: string; name: string; address: string; priceUsd: number | null; marketCapUsd: number | null; holders: number | null; volume24hUsd: number | null; supply: number | null; burnedToDead: number | null; burnedPct: number | null; montraUrl: string | null };
  vault: null | { claimed: number; deskBalance: number; released: number; toBurn: number; claimable: number; releases: number; operator: string; bridge: string; owner: string; maxReleasePerRun: number; releaseCooldownS: number; staleAfterS: number; nextReleaseAt: number | null; fallbackAt: number | null };
  engine: null | { balance: number; funded: number; spent: number; burned: number; runs: number; operator: string; maxPerRun: number; cooldownS: number; staleAfterS: number };
  wallets: { id: string; label: string; role: string; address: string; hype: number | null; url: string; note: string }[];
  burns: Burn[];
  burnsComplete: boolean;
  pipeline: null | { mode: string; lastTick: any; inflight: number; steps: LedgerStep[]; summary: Record<string, string | number> };
  issues: string[];
};

async function readVault(rpc: Rpc, v: string) {
  const r = Object.fromEntries(await Promise.all((["token", "claimed", "deskBalance", "released", "toBurn", "claimable", "releases", "operator", "bridge", "owner", "maxReleasePerRun", "releaseCooldown", "staleAfter", "schedule"] as const)
    .map(async (k) => [k, await rpc.eth(v, SEL[k])])));
  const sched = r.schedule as string;
  return {
    token: addr(r.token), claimed: hype(word(r.claimed)), deskBalance: hype(word(r.deskBalance)), released: hype(word(r.released)), toBurn: hype(word(r.toBurn)),
    claimable: hype(word(r.claimable)), releases: Number(word(r.releases)), operator: addr(r.operator), bridge: addr(r.bridge), owner: addr(r.owner),
    maxReleasePerRun: hype(word(r.maxReleasePerRun)), releaseCooldownS: Number(word(r.releaseCooldown)), staleAfterS: Number(word(r.staleAfter)),
    nextReleaseAt: Number(word(sched, 0)) * 1000 || null, fallbackAt: Number(word(sched, 1)) * 1000 || null,
  };
}

async function readEngine(rpc: Rpc, e: string) {
  const r = Object.fromEntries(await Promise.all((["token", "funded", "spent", "burned", "runs", "operator", "maxPerRun", "cooldown", "staleAfter"] as const)
    .map(async (k) => [k, await rpc.eth(e, SEL[k])])));
  return {
    token: addr(r.token), balance: hype(await rpc.balance(e)), funded: hype(word(r.funded)), spent: hype(word(r.spent)), burned: hype(word(r.burned)),
    runs: Number(word(r.runs)), operator: addr(r.operator), maxPerRun: hype(word(r.maxPerRun)), cooldownS: Number(word(r.cooldown)), staleAfterS: Number(word(r.staleAfter)),
  };
}

/** Every Burned event of the engine since its deploy block, newest first, in block windows the RPC accepts. */
export async function readBurns(rpc: Rpc, engine: string, fromBlock: number, window = 50_000, maxWindows = 60): Promise<{ burns: Burn[]; complete: boolean }> {
  const head = Number(BigInt(await rpc.call("eth_blockNumber", [])));
  const burns: Burn[] = [];
  let to = head, windows = 0;
  while (to >= fromBlock && windows < maxWindows) {
    const from = Math.max(fromBlock, to - window + 1);
    const logs: any[] = await rpc.call("eth_getLogs", [{ address: engine, topics: [TOPIC.Burned], fromBlock: "0x" + from.toString(16), toBlock: "0x" + to.toString(16) }]);
    for (const l of logs ?? []) {
      burns.push({ tx: l.transactionHash, block: Number(BigInt(l.blockNumber)), t: null, hypeIn: hype(word(l.data, 0)), tokens: hype(word(l.data, 1)), url: explorerTx(l.transactionHash) });
    }
    to = from - 1;
    windows++;
  }
  const blocks = [...new Set(burns.map((b) => b.block))].slice(0, 100);
  const times = new Map(await Promise.all(blocks.map(async (b) => [b, num((await rpc.call("eth_getBlockByNumber", ["0x" + b.toString(16), false]))?.timestamp) * 1000] as const)));
  for (const b of burns) b.t = times.get(b.block) || null;
  burns.sort((a, b) => b.block - a.block);
  return { burns, complete: to < fromBlock };
}

/** The pipeline's public ledger from the bot's /status (`elysium` section). Dry-run rows are never published. */
export function pipelineFromStatus(s: any): ElysiumState["pipeline"] {
  const e = s?.elysium;
  if (!e || !Array.isArray(e.steps)) return null;
  const steps: LedgerStep[] = e.steps.filter((x: any) => x && typeof x.step === "string").slice(0, 60).map((x: any) => ({
    step: String(x.step), state: String(x.state), leg: x.leg ?? null, asset: x.asset ?? null, amount: x.amount ?? null,
    txHash: /^0x[0-9a-fA-F]{64}$/.test(x.tx_hash ?? "") ? x.tx_hash : null,
    relayRequest: /^0x[0-9a-fA-F]{64}$/.test(x.relay_request ?? "") ? x.relay_request : null,
    t: num(x.t), url: /^0x[0-9a-fA-F]{64}$/.test(x.tx_hash ?? "") ? explorerTx(x.tx_hash) : null,
    relayUrl: /^0x[0-9a-fA-F]{64}$/.test(x.relay_request ?? "") ? RELAY_STATUS + x.relay_request : null,
    detail: typeof x.detail === "object" && x.detail ? x.detail : {},
  }));
  return { mode: e.mode === "live" ? "live" : "dry-run", lastTick: e.last_tick ?? null, inflight: num(e.inflight), steps, summary: e.summary ?? {} };
}

export async function loadElysium(fetchImpl: Fetch, env: Env = {}, now = Date.now(), ed: Edition = edJson): Promise<ElysiumState> {
  const k = contracts(env, ed);
  const issues = [...k.issues];
  const rpc = makeRpc(fetchImpl, env.ELY_RPC_URL || ed.chain.rpc || ELYSIUM.rpc);
  const json = async (url: string, init?: RequestInit) => {
    const r = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}`);
    return r.json();
  };
  const [mids, status] = await Promise.all([
    json("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "allMids" }) }).catch(() => ({})),
    env.BOT_STATUS_URL ? json(env.BOT_STATUS_URL).catch(() => null) : Promise.resolve(null),
  ]);
  const hypeUsd = num((mids as any)?.HYPE);
  const deployed = isEvm(k.vault) && isEvm(k.engine);
  let vault: ElysiumState["vault"] = null, engine: ElysiumState["engine"] = null;
  let token = k.token;
  if (deployed) {
    try {
      const [v, e] = await Promise.all([readVault(rpc, k.vault), readEngine(rpc, k.engine)]);
      const { token: vt, ...vRest } = v;
      const { token: et, ...eRest } = e;
      vault = vRest; engine = eRest;
      if (!ZERO.test(vt)) {
        if (token && token !== vt) issues.push(`config says $EQX is ${token}, but the vault launched ${vt}`);
        token = vt;
        if (et !== vt) issues.push("the BurnEngine is bound to a different coin than the vault");
      }
    } catch (err: any) {
      issues.push(`Elysium contracts can't be read right now: ${err?.message ?? err}`);
    }
  }
  const launched = isEvm(token) && !ZERO.test(token);
  const t: ElysiumState["token"] = { symbol: ed.token.symbol, name: ed.token.name, address: launched ? token : "", priceUsd: null, marketCapUsd: null, holders: null, volume24hUsd: null, supply: null, burnedToDead: null, burnedPct: null, montraUrl: launched ? `${ed.montra.app}/token/${token}` : null };
  let burns: Burn[] = [], burnsComplete = true;
  if (launched) {
    await Promise.all([
      json(`${ed.montra.api}/tokens/${token}`).then((m: any) => {
        const x = m?.token ?? m;
        t.priceUsd = num(x?.priceUsd) || null; t.marketCapUsd = num(x?.marketCapUsd) || null; t.holders = num(x?.holders) || null;
        t.volume24hUsd = num(x?.volume24hUsd) || null;
      }).catch(() => { /* market data stays unknown */ }),
      (async () => {
        const [supply, dead] = await Promise.all([rpc.eth(token, SEL.totalSupply), rpc.eth(token, SEL.balanceOf + DEAD.slice(2).padStart(64, "0"))]);
        t.supply = hype(word(supply)); t.burnedToDead = hype(word(dead));
        t.burnedPct = t.supply ? (t.burnedToDead / t.supply) * 100 : null;
      })().catch(() => { /* supply stays unknown */ }),
      deployed ? readBurns(rpc, k.engine, k.deployBlock || 0).then((b) => { burns = b.burns; burnsComplete = b.complete; }).catch((err) => { issues.push(`burn history unavailable: ${err?.message ?? err}`); burnsComplete = false; }) : Promise.resolve(),
    ]);
  }
  const pipeline = pipelineFromStatus(status);
  const wallets: ElysiumState["wallets"] = [];
  if (deployed) {
    const list: [string, string, string, string, string][] = [
      ["vault", "Fee vault", "contract", k.vault, "Montra pays $EQX's creator fee here, locked at launch. Releases only to the bridge wallet, capped and cooled down."],
      ["engine", "Burn engine", "contract", k.engine, "Desk profit comes home here as HYPE. It can only buy $EQX on Montra and send it to 0x…dEaD."],
      ...(vault ? [["bridge", "Bridge wallet", "operator", vault.bridge, "Operator hot wallet. Sends released fees through Relay and funds the burn engine with returned profit."] as [string, string, string, string, string],
        ["operator", "Operator", "operator", vault.operator, "Calls claim, release and burn. Holds gas only. Can't withdraw from the vault or the engine."] as [string, string, string, string, string]] : []),
    ];
    for (const [id, label, role, address, note] of list) {
      let bal: number | null = null;
      try { bal = hype(await rpc.balance(address)); } catch { /* unknown */ }
      wallets.push({ id, label, role, address, hype: bal, url: explorerAddress(address), note });
    }
  }
  return { updatedAt: now, deployed, launched, chain: ELYSIUM, contracts: { vault: k.vault, engine: k.engine, deployBlock: k.deployBlock, token: launched ? token : "" }, hypeUsd, token: t, vault, engine, wallets, burns, burnsComplete, pipeline, issues };
}
