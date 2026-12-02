import { defineChain, type Address } from "viem";

const env = import.meta.env;
export const RPC_URL: string = env.VITE_ELYSIUM_RPC || "https://rpc.elysium.kinetiq.xyz";
export const EXPLORER = "https://elysium.kinetiq.xyz/explorer";
/** The deployed EquinoxVault. Empty until it is deployed. */
export const VAULT = (env.VITE_VAULT_ADDRESS || "") as Address | "";
export const VAULT_BLOCK = BigInt(env.VITE_VAULT_BLOCK || "0");
export const elysium = defineChain({
  id: 99901,
  name: "Elysium",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: "Elysium Explorer", url: EXPLORER } },
});
export const explorerAddress = (a: string) => `${EXPLORER}/address/${a}`;
