// Fills in every public address the site and the crons need, so config/treasury.json needs no hand-editing:
//   fee and buyback wallets  <- the public keys of FEE_KEY and BUYBACK_KEY (server-only env)
//   $EQX mint                <- found on chain once the fee wallet launches it on pump.fun (api/_mint.ts)
//   desk accounts            <- the bot's /status, or HL_ACCOUNT_ADDRESS / LIGHTER_ACCOUNT_INDEX
//   desk deposit addresses   <- Unit for Hyperliquid; LIGHTER_SOLANA_DEPOSIT for Lighter
// Addresses in config/treasury.json (and EQX_MINT) still work as overrides; when an override and a derived value
// disagree, that wallet is flagged and nothing acts on it. Only public addresses ever leave this file.
import cfgJson from "../config/treasury.json" with { type: "json" };
import { keyAddress } from "./_keys.js";
import { UNIT_GUARDIANS, agree, botAccounts, hyperliquidSolDeposit, isEvmAddress, isSolAddress, type BotAccounts } from "./_desks.js";
import { detectMint } from "./_mint.js";
import { makeClients, type TreasuryConfig, type WalletSlot } from "./_treasury.js";
import { makeStore, type Store } from "./_store.js";

type Env = Record<string, string | undefined>;
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export type Scope = "fees" | "buyback" | "desk-hl" | "desk-lighter" | "mint";
export type Issue = { scope: Scope; message: string };
export type Setup = {
  /** treasury.json with every public address filled in */
  cfg: TreasuryConfig;
  /** "" until $EQX is launched */
  mint: string;
  /** the mint was found on chain as the fee wallet's pump.fun coin (the crons need this) */
  mintOnChain: boolean;
  /** FEE_KEY / BUYBACK_KEY are set, readable, and are the wallets shown */
  keys: { fee: boolean; buyback: boolean };
  issues: Issue[];
  notes: string[];
};

export const rpcUrl = (env: Env) => env.SOLANA_RPC || "https://api.mainnet-beta.solana.com";
const lastScan = new Map<string, number>();

export type SetupDeps = {
  fetch: Fetch; store: Store; base?: TreasuryConfig; now?: number;
  /** don't scan the fee wallet for the launch more often than this (default 60 s) */
  rescanMs?: number;
  /** Unit's guardian keys (tests swap in their own) */
  guardians?: typeof UNIT_GUARDIANS;
};

export async function resolveSetup(env: Env, deps: SetupDeps): Promise<Setup> {
  const cfg: TreasuryConfig = structuredClone(deps.base ?? (cfgJson as TreasuryConfig));
  const now = deps.now ?? Date.now();
  const issues: Issue[] = [];
  const notes: string[] = [];
  const keys = { fee: false, buyback: false };
  const flag = (w: WalletSlot | undefined, scope: Scope, message: string) => {
    issues.push({ scope, message });
    if (w) { w.address = ""; w.issue = message; }
  };

  // 1. Solana wallets from their keys.
  for (const [role, name, scope] of [["fees", "FEE_KEY", "fees"], ["buyback", "BUYBACK_KEY", "buyback"]] as const) {
    const w = cfg.wallets.find((x) => x.role === role);
    const k = keyAddress(env[name], name);
    if (k && "error" in k) issues.push({ scope, message: k.error });
    const p = agree(`${w?.label ?? role} address`, [[name, k && "address" in k ? k.address : undefined], ["config/treasury.json", w?.address]]);
    if (!w) continue;
    if (p && "conflict" in p) flag(w, scope, p.conflict);
    else {
      w.address = p?.value ?? "";
      if (k && "address" in k && p) keys[role === "fees" ? "fee" : "buyback"] = true;
    }
  }

  // 2. Desk accounts from the bot's status (or env pins), deposit addresses from Unit and env.
  let bot: BotAccounts = {};
  if (env.BOT_STATUS_URL) {
    try {
      const r = await deps.fetch(env.BOT_STATUS_URL, { signal: AbortSignal.timeout(8_000) });
      if (r.ok) bot = botAccounts(await r.json());
    } catch { /* the bot is down: desks fall back to env pins and config */ }
  }
  const lower = (s: string) => s.toLowerCase();
  for (const w of cfg.wallets) {
    if (w.role !== "strategy" || w.planned) continue;
    if (w.chain === "hyperliquid") {
      const p = agree("Hyperliquid account", [["HL_ACCOUNT_ADDRESS", env.HL_ACCOUNT_ADDRESS], ["config/treasury.json", w.address], ["the bot's status", bot.hlAddress]], lower);
      if (p && "conflict" in p) { flag(w, "desk-hl", p.conflict); w.solanaDeposit = ""; continue; }
      w.address = p?.value ?? "";
      let unit: string | undefined;
      if (w.address && isEvmAddress(w.address)) {
        const key = `unit-sol-${w.address.toLowerCase()}`;
        unit = (await deps.store.get<string>(key)) ?? undefined;
        if (!unit) {
          try {
            unit = await hyperliquidSolDeposit(deps.fetch, w.address, deps.guardians);
            await deps.store.set(key, unit);
          } catch (e: any) {
            if (!w.solanaDeposit) issues.push({ scope: "desk-hl", message: `Hyperliquid's Solana deposit address isn't available yet: ${e?.message ?? e}` });
          }
        }
      }
      const d = agree("Hyperliquid Solana deposit address", [["config/treasury.json", w.solanaDeposit], ["Unit", unit]]);
      if (d && "conflict" in d) { issues.push({ scope: "desk-hl", message: d.conflict }); w.solanaDeposit = ""; }
      else w.solanaDeposit = d?.value ?? "";
    }
    if (w.chain === "lighter") {
      const cfgIdx = /^\d+$/.test(w.address) ? w.address : undefined;
      const cfgL1 = isEvmAddress(w.address) ? w.address : undefined;
      const idx = agree("Lighter account index", [["LIGHTER_ACCOUNT_INDEX", env.LIGHTER_ACCOUNT_INDEX], ["config/treasury.json", cfgIdx], ["the bot's status", bot.lighterIndex]]);
      const l1 = agree("Lighter L1 address", [["config/treasury.json", cfgL1], ["the bot's status", bot.lighterL1]], lower);
      const bad = [idx, l1].find((x) => x && "conflict" in x) as { conflict: string } | undefined;
      if (bad) { flag(w, "desk-lighter", bad.conflict); w.solanaDeposit = ""; continue; }
      if (idx && "value" in idx && !/^\d+$/.test(idx.value)) { flag(w, "desk-lighter", "LIGHTER_ACCOUNT_INDEX must be a number"); continue; }
      w.address = (idx && "value" in idx ? idx.value : l1 && "value" in l1 ? l1.value : "") || w.address;
      const d = agree("Lighter Solana deposit address", [["LIGHTER_SOLANA_DEPOSIT", env.LIGHTER_SOLANA_DEPOSIT], ["config/treasury.json", w.solanaDeposit]]);
      if (d && "conflict" in d) { issues.push({ scope: "desk-lighter", message: d.conflict }); w.solanaDeposit = ""; }
      else if (d && !isSolAddress(d.value)) { issues.push({ scope: "desk-lighter", message: `${d.source}: not a Solana address` }); w.solanaDeposit = ""; }
      else w.solanaDeposit = d?.value ?? "";
      if (!w.solanaDeposit) notes.push("Lighter has no Solana deposit address (set LIGHTER_SOLANA_DEPOSIT); fees go 100% to Hyperliquid");
    }
  }

  // 3. The mint: found on chain, with EQX_MINT and token.mint as overrides that must agree with it.
  const override = agree("$EQX mint", [["EQX_MINT", env.EQX_MINT], ["config/treasury.json", cfg.token.mint]]);
  const fee = cfg.wallets.find((x) => x.role === "fees")?.address ?? "";
  let detected: string | undefined;
  if (fee && isSolAddress(fee)) {
    const key = `mint-${fee}`;
    detected = (await deps.store.get<string>(key)) ?? undefined;
    if (!detected && now - (lastScan.get(fee) ?? 0) >= (deps.rescanMs ?? 60_000)) {
      lastScan.set(fee, now);
      try {
        const c = makeClients(deps.fetch, rpcUrl(env));
        const found = await detectMint(c.rpc, c.rpcBatch, fee, cfg.token.symbol);
        if (found.mint) { detected = found.mint; await deps.store.set(key, found.mint); }
      } catch (e: any) {
        notes.push(`Couldn't scan the fee wallet for the $EQX launch: ${e?.message ?? e}`);
      }
    }
  }
  let mint = "";
  if (override && "conflict" in override) issues.push({ scope: "mint", message: override.conflict });
  else if (detected && override && override.value !== detected) issues.push({ scope: "mint", message: `${override.source} says the mint is ${override.value}, but the fee wallet launched ${detected}` });
  else mint = detected ?? override?.value ?? "";
  if (mint && !isSolAddress(mint)) { issues.push({ scope: "mint", message: "the mint is not a Solana address" }); mint = ""; }
  cfg.token.mint = mint;

  return { cfg, mint, mintOnChain: !!detected && mint === detected, keys, issues, notes };
}

let memo: { at: number; value: Promise<Setup> } | null = null;

/** The setup for this deployment, from process.env, cached for 30 s per instance. */
export function setup(env: Env = process.env, now = Date.now()): Promise<Setup> {
  if (memo && now - memo.at < 30_000) return memo.value;
  const value = resolveSetup(env, { fetch, store: makeStore(env), now });
  memo = { at: now, value };
  value.catch(() => { memo = null; });
  return value;
}
