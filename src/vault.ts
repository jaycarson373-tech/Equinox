import { createPublicClient, createWalletClient, custom, http, parseAbi, type Address } from "viem";
import { elysium, RPC_URL, VAULT, VAULT_BLOCK } from "./config.js";
import type { Wallet } from "./wallet.js";

export const vaultAbi = parseAbi([
  "function asset() view returns (address)",
  "function decimals() view returns (uint8)",
  "function totalAssets() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function idle() view returns (uint256)",
  "function deployedValue() view returns (uint256)",
  "function pricePerShare() view returns (uint256)",
  "function instantLiquidity() view returns (uint256)",
  "function depositCap() view returns (uint256)",
  "function depositsPaused() view returns (bool)",
  "function lastReport() view returns (uint256)",
  "function custody() view returns (address)",
  "function strategist() view returns (address)",
  "function queueLength() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function convertToAssets(uint256) view returns (uint256)",
  "function convertToShares(uint256) view returns (uint256)",
  "function deposit(uint256 assets, address receiver) returns (uint256)",
  "function redeem(uint256 shares, address receiver) returns (uint256)",
  "function requestRedeem(uint256 shares) returns (uint256)",
  "event ValueReported(uint256 deployedValue, uint256 totalAssets, uint256 pricePerShare)",
  "error Paused()",
  "error TooSmall()",
  "error CapReached()",
  "error InsufficientBuffer()",
  "error InsufficientBalance()",
  "error NotYourRequest()",
]);
const erc20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
]);

export const client = createPublicClient({ chain: elysium, transport: http(RPC_URL) });
export const vaultLive = () => !!VAULT;
const V = () => VAULT as Address;
const read = (functionName: any, args: any[] = []) => client.readContract({ address: V(), abi: vaultAbi, functionName, args } as any) as Promise<any>;

export type VaultState = {
  decimals: number;
  totalAssets: bigint;
  idle: bigint;
  deployed: bigint;
  price: bigint;
  instant: bigint;
  cap: bigint;
  paused: boolean;
  lastReport: number;
  custody: string;
  queue: bigint;
  asset: string;
  apy7d: number | null; // from the change in share price over the last 7 days of reports
};

export async function vaultState(): Promise<VaultState | null> {
  if (!vaultLive()) return null;
  const [decimals, totalAssets, idle, deployed, price, instant, cap, paused, lastReport, custody, queue, asset] = await Promise.all([
    read("decimals"), read("totalAssets"), read("idle"), read("deployedValue"), read("pricePerShare"), read("instantLiquidity"),
    read("depositCap"), read("depositsPaused"), read("lastReport"), read("custody"), read("queueLength"), read("asset"),
  ]);
  return { decimals: Number(decimals), totalAssets, idle, deployed, price, instant, cap, paused, lastReport: Number(lastReport), custody, queue, asset, apy7d: await apy7d(price, Number(decimals)) };
}

/** Share price after every value report, oldest first (the last 120 reports). */
export async function navHistory(): Promise<{ t: number; price: number }[]> {
  if (!vaultLive()) return [];
  try {
    const latest = await client.getBlockNumber();
    const logs: any[] = (await client.getLogs({ address: V(), event: vaultAbi.find((x: any) => x.name === "ValueReported") as any, fromBlock: VAULT_BLOCK, toBlock: latest })).slice(-120);
    const d = Number(await read("decimals"));
    const blocks = await Promise.all(logs.map((l) => client.getBlock({ blockNumber: l.blockNumber })));
    return logs.map((l, i) => ({ t: Number(blocks[i].timestamp), price: Number(l.args.pricePerShare) / 10 ** d }));
  } catch {
    return [];
  }
}

async function apy7d(now: bigint, decimals: number) {
  const h = await navHistory();
  if (h.length < 2) return null;
  const end = h[h.length - 1].t;
  const base = [...h].reverse().find((p) => p.t <= end - 7 * 86400) ?? h[0];
  const days = (end - base.t) / 86400;
  if (days < 1) return null;
  return (Math.pow(Number(now) / 10 ** decimals / base.price, 365 / days) - 1) * 100;
}

export async function position(account: string) {
  if (!vaultLive()) return null;
  const st = await vaultState();
  const shares: bigint = await read("balanceOf", [account]);
  const value: bigint = shares ? await read("convertToAssets", [shares]) : 0n;
  const usdc: bigint = await client.readContract({ address: st!.asset as Address, abi: erc20, functionName: "balanceOf", args: [account as Address] });
  return { shares, value, usdc };
}

function wallet(w: Wallet, account: string) {
  return createWalletClient({ account: account as Address, chain: elysium, transport: custom(w.provider) });
}
async function send(w: Wallet, account: string, req: any) {
  const { request } = await client.simulateContract({ account: account as Address, ...req });
  const hash = await wallet(w, account).writeContract(request as any);
  const r = await client.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw Error("The transaction reverted. Nothing moved.");
  return hash;
}

export async function deposit(w: Wallet, account: string, assets: bigint, onStep: (s: string) => void) {
  const st = await vaultState();
  const usdc = st!.asset as Address;
  const allowance = await client.readContract({ address: usdc, abi: erc20, functionName: "allowance", args: [account as Address, V()] });
  if (allowance < assets) {
    onStep("Approve USDC in your wallet");
    await send(w, account, { address: usdc, abi: erc20, functionName: "approve", args: [V(), assets] });
  }
  onStep("Confirm the deposit in your wallet");
  return send(w, account, { address: V(), abi: vaultAbi, functionName: "deposit", args: [assets, account as Address] });
}

export async function redeem(w: Wallet, account: string, shares: bigint, queue: boolean) {
  return queue
    ? send(w, account, { address: V(), abi: vaultAbi, functionName: "requestRedeem", args: [shares] })
    : send(w, account, { address: V(), abi: vaultAbi, functionName: "redeem", args: [shares, account as Address] });
}
