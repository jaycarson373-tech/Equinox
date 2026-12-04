import { describe, it, expect, vi, afterEach } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { keyAddress, parseKey } from "../api/_keys";
import { unauthorized } from "../api/_cron";
import { bondingCurveAddress } from "../api/_mint";
import { createIx, curveAccount, fakeFetch, tx } from "./_chain";

const root = new URL("..", import.meta.url).pathname;
const walk = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? walk(join(dir, f)) : [join(dir, f)]));
const SECRET_NAMES = /FEE_KEY|BUYBACK_KEY|CRON_SECRET|HL_AGENT_KEY|LIGHTER_API_KEY|process\.env/;

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("keys stay on the server", () => {
  it("never names a key in the site's code, and imports nothing but types from api/", () => {
    for (const f of walk(join(root, "src"))) {
      const src = readFileSync(f, "utf8");
      expect(src, f).not.toMatch(SECRET_NAMES);
      for (const m of src.matchAll(/^import\s+(type\s+)?[^;]*?from\s+["']([^"']+)["']/gm)) {
        if (m[2].includes("/api/") || m[2].startsWith("../api")) expect(m[1], `${f} imports ${m[2]}`).toBe("type ");
      }
    }
  });

  it("never ships a key name in the built bundle", () => {
    const dist = join(root, "dist");
    if (!existsSync(dist)) return; // npm run build first; CI builds after testing
    for (const f of walk(dist).filter((x) => /\.(js|html|css|map)$/.test(x))) expect(readFileSync(f, "utf8"), f).not.toMatch(/FEE_KEY|BUYBACK_KEY|CRON_SECRET/);
  });

  it("derives the public address and never echoes the secret, even when it's malformed", () => {
    const k = Keypair.generate();
    const b58 = bs58.encode(k.secretKey);
    expect(keyAddress(b58, "FEE_KEY")).toEqual({ address: k.publicKey.toBase58() });
    expect(keyAddress(JSON.stringify([...k.secretKey]), "FEE_KEY")).toEqual({ address: k.publicKey.toBase58() });
    expect(keyAddress("", "FEE_KEY")).toBeNull();
    const bad = b58.slice(0, -3) + "0OI"; // not base58
    const r = keyAddress(bad, "FEE_KEY");
    expect(r).toHaveProperty("error");
    expect(JSON.stringify(r)).not.toContain(bad.slice(0, 20));
    expect(() => parseKey(b58.slice(0, 40), "FEE_KEY")).toThrow(/FEE_KEY must be a 64-byte/);
  });

  it("puts only public keys in API responses", async () => {
    const fee = Keypair.generate(), buy = Keypair.generate();
    const FEE = fee.publicKey.toBase58(), MINT = Keypair.generate().publicKey.toBase58();
    const HL = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
    const secrets = [bs58.encode(fee.secretKey), bs58.encode(buy.secretKey), JSON.stringify([...fee.secretKey]), JSON.stringify([...buy.secretKey])];
    vi.stubEnv("FEE_KEY", secrets[0]);
    vi.stubEnv("BUYBACK_KEY", secrets[3]);
    vi.stubEnv("CRON_SECRET", "cron-secret-value");
    vi.stubEnv("SOLANA_RPC", "https://solana.test");
    vi.stubEnv("BOT_STATUS_URL", "https://bot.test/status");
    vi.stubGlobal("fetch", fakeFetch({
      sigs: { [FEE]: [{ signature: "launch" }] }, txs: { launch: tx([createIx({ mint: MINT, user: FEE })], 1_700_000_000, [FEE]) },
      accounts: { [bondingCurveAddress(MINT)]: curveAccount(FEE) }, unit: {}, bot: { mode: "paper", accounts: { hyperliquid: { address: HL } } },
    }));
    const { treasury } = await import("../api/treasury");
    const { deposits } = await import("../api/deposits");
    const { claims } = await import("../api/claims");
    const { burns } = await import("../api/burns");
    for (const body of [await treasury(), await deposits(), await claims(), await burns()]) {
      const json = JSON.stringify(body);
      for (const s of [...secrets, "cron-secret-value"]) expect(json).not.toContain(s);
      expect(json).not.toMatch(/\[(\s*\d{1,3}\s*,){63}\s*\d{1,3}\s*\]/); // no 64-byte array anywhere
    }
    const t = await treasury();
    expect(t.wallets.find((w) => w.role === "fees")?.address).toBe(FEE);
    expect(t.wallets.find((w) => w.role === "buyback")?.address).toBe(buy.publicKey.toBase58());
    expect(t.token.mint).toBe(MINT);
    expect(t.setup?.launched).toBe(true);
  });
});

describe("cron auth", () => {
  it("refuses everything without CRON_SECRET, and anything but the exact bearer token", () => {
    expect(unauthorized({ headers: { authorization: "Bearer x" } }, {})).toMatch(/not set/);
    expect(unauthorized({ headers: {} }, { CRON_SECRET: "s3cret" })).toBe("unauthorized");
    expect(unauthorized({ headers: { authorization: "Bearer s3cre" } }, { CRON_SECRET: "s3cret" })).toBe("unauthorized");
    expect(unauthorized({ headers: { authorization: "s3cret" } }, { CRON_SECRET: "s3cret" })).toBe("unauthorized");
    expect(unauthorized({ headers: { authorization: "Bearer s3cret" } }, { CRON_SECRET: "s3cret" })).toBeNull();
  });
});

