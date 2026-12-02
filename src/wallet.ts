import type { EIP1193Provider } from "viem";
import { elysium, RPC_URL, EXPLORER } from "./config.js";

/** An EVM browser wallet (MetaMask, Rabby, OKX, …) found through EIP-6963, or window.ethereum. */
export type Wallet = { id: string; name: string; icon: string; provider: EIP1193Provider };

const found = new Map<string, Wallet>();
const listeners = new Set<() => void>();
const CHAIN_HEX = `0x${elysium.id.toString(16)}`;

function announce(e: Event) {
  const d = (e as CustomEvent).detail;
  if (!d?.info?.uuid || !d.provider) return;
  found.set(d.info.uuid, { id: d.info.uuid, name: d.info.name, icon: d.info.icon, provider: d.provider });
  listeners.forEach((fn) => fn());
}
if (typeof window !== "undefined") {
  window.addEventListener("eip6963:announceProvider", announce);
  window.dispatchEvent(new Event("eip6963:requestProvider"));
}

export function wallets(): Wallet[] {
  const list = [...found.values()];
  const injected = typeof window !== "undefined" ? (window as any).ethereum : undefined;
  if (!list.length && injected) list.push({ id: "injected", name: "Browser wallet", icon: "/favicon.svg", provider: injected });
  return list;
}
export function watchWallets(fn: () => void) {
  listeners.add(fn);
  if (typeof window !== "undefined") window.dispatchEvent(new Event("eip6963:requestProvider"));
  return () => void listeners.delete(fn);
}

/** Make sure the wallet is on Elysium, adding the network if the wallet doesn't know it yet. */
export async function ensureElysium(w: Wallet) {
  const current = (await w.provider.request({ method: "eth_chainId" })) as string;
  if (current?.toLowerCase() === CHAIN_HEX) return;
  try {
    await w.provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: CHAIN_HEX }] });
  } catch (e: any) {
    if (e?.code !== 4902 && !/unrecognized|not added|unknown chain/i.test(e?.message || "")) throw e;
    await w.provider.request({
      method: "wallet_addEthereumChain",
      params: [{ chainId: CHAIN_HEX, chainName: "Elysium", nativeCurrency: elysium.nativeCurrency, rpcUrls: [RPC_URL], blockExplorerUrls: [EXPLORER] }],
    });
  }
}

export async function connect(w: Wallet) {
  const accounts = (await w.provider.request({ method: "eth_requestAccounts" })) as string[];
  if (!accounts?.length) throw Error("The wallet didn't share an account.");
  await ensureElysium(w);
  return { address: accounts[0] };
}

/** Calls `fn` when the wallet's account or network changes. */
export function onWalletChange(w: Wallet, fn: (accounts: string[]) => void) {
  const p = w.provider as any;
  const onAccounts = (a: string[]) => fn(a);
  const onChain = () => p.request({ method: "eth_accounts" }).then(fn).catch(() => {});
  p.on?.("accountsChanged", onAccounts);
  p.on?.("chainChanged", onChain);
  return () => {
    p.removeListener?.("accountsChanged", onAccounts);
    p.removeListener?.("chainChanged", onChain);
  };
}

/** Wallet errors in plain words. */
export function walletError(e: any) {
  const shown = e?.shortMessage || e?.message || String(e);
  // Search everything viem gives us, including the decoded custom error name.
  let name = "";
  for (let c = e; c && !name; c = c.cause) name = c?.data?.errorName || "";
  const m = [shown, e?.message, name].filter(Boolean).join(" ");
  if (e?.code === 4001 || /user rejected|denied|rejected the request/i.test(m)) return "You declined in your wallet. Nothing was sent.";
  if (/insufficient funds/i.test(m)) return "Not enough funds in this wallet for this and gas.";
  if (/Slippage/.test(m)) return "The price moved. Try again.";
  if (/Expired/.test(m)) return "The quote expired. Get a fresh quote.";
  if (/CapReached/.test(m)) return "The vault is full right now. Try a smaller amount, or come back when the cap is raised.";
  if (/TooSmall/.test(m)) return "The minimum deposit is 10 USDC.";
  if (/InsufficientBuffer/.test(m)) return "Not enough cash for an instant redemption. Your request can join the queue instead.";
  if (/InsufficientBalance/.test(m)) return "You don't have that many shares.";
  if (/Paused/.test(m)) return "Deposits are paused right now. Redemptions still work.";
  return shown.split("\n")[0];
}
