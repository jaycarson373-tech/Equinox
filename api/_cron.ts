// Shared by the crons: CRON_SECRET auth (Vercel sends it as "Authorization: Bearer <CRON_SECRET>"), the
// EQX_PAUSED kill switch, a lock so runs never overlap, and a JSON log line per event.
import { timingSafeEqual } from "node:crypto";
import type { Setup } from "./_setup.js";
import type { Store } from "./_store.js";

type Env = Record<string, string | undefined>;

/** Null when the request carries the cron secret; otherwise why not. Without CRON_SECRET nothing is allowed. */
export function unauthorized(req: { headers?: Record<string, string | string[] | undefined> }, env: Env): string | null {
  const secret = env.CRON_SECRET ?? "";
  if (!secret.trim()) return "CRON_SECRET is not set";
  const h = req.headers?.authorization ?? req.headers?.Authorization;
  const got = Buffer.from(String(Array.isArray(h) ? h[0] : h ?? ""));
  const want = Buffer.from(`Bearer ${secret}`);
  return got.length === want.length && timingSafeEqual(got, want) ? null : "unauthorized";
}

export const paused = (env: Env) => ["1", "true", "yes", "on"].includes(String(env.EQX_PAUSED ?? "").trim().toLowerCase());
export const dryRun = (env: Env) => ["1", "true", "yes", "on"].includes(String(env.EQX_DRY_RUN ?? "").trim().toLowerCase());

/** Why a cron can't act yet, or null when it can. */
export function notReady(s: Setup, need: "fee" | "buyback", scopes: string[]): string | null {
  const blocking = s.issues.filter((i) => scopes.includes(i.scope));
  if (blocking.length) return blocking.map((i) => i.message).join("; ");
  if (!s.keys[need]) return `${need === "fee" ? "FEE_KEY" : "BUYBACK_KEY"} is not set`;
  if (!s.mintOnChain) return s.mint ? "the mint isn't the fee wallet's pump.fun launch" : "$EQX isn't launched yet";
  return null;
}

export function logger(job: string, events: object[]) {
  return (event: string, kw: object = {}) => {
    const line = { t: new Date().toISOString(), job, event, ...kw };
    events.push(line);
    console.log(JSON.stringify(line));
  };
}

/** Post to ALERT_WEBHOOK_URL (Discord or Slack webhook, or Telegram's sendMessage with ALERT_CHAT_ID), the same
 *  body the bot sends. The same message goes out at most once every 6 hours. Never throws. */
export async function alert(env: Env, store: Store, job: string, message: string, fetchImpl = fetch) {
  const url = env.ALERT_WEBHOOK_URL?.trim();
  if (!url) return false;
  const key = `alert-${job}-${message.slice(0, 80).replace(/[^\w-]/g, "_")}`;
  try {
    const last = await store.get<number>(key);
    if (last && Date.now() - last < 6 * 3_600_000) return false;
    await store.set(key, Date.now());
    const text = `Equinox ${job}: ${message}`.slice(0, 1800);
    await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: text, text, ...(env.ALERT_CHAT_ID ? { chat_id: env.ALERT_CHAT_ID } : {}) }), signal: AbortSignal.timeout(5_000) });
    return true;
  } catch {
    return false;
  }
}
