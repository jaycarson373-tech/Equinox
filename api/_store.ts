// A small key-value cache for facts that never change once found (the $EQX mint, a desk's deposit address) and
// a lock so two cron runs never overlap. Vercel Blob when BLOB_READ_WRITE_TOKEN is set, else this instance's
// memory (facts are found again after a cold start; the lock then only covers one instance). Only public data
// is ever stored: addresses and timestamps.
export type Store = {
  kind: "blob" | "memory";
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown): Promise<void>;
  /** Take the lock, or null when someone holds it. A lock older than `ttlMs` is stale and taken over. */
  lock(key: string, ttlMs: number): Promise<null | (() => Promise<void>)>;
};

const sharedMem = new Map<string, unknown>();
const sharedLocks = new Map<string, number>();

/** This instance's memory. Shared across requests (that's the cache); `fresh` gives a private one (tests). */
export function memoryStore(fresh = false): Store {
  const mem = fresh ? new Map<string, unknown>() : sharedMem;
  const memLocks = fresh ? new Map<string, number>() : sharedLocks;
  return {
    kind: "memory",
    async get<T>(key: string) { return (mem.has(key) ? mem.get(key) : null) as T | null; },
    async set(key, value) { mem.set(key, value); },
    async lock(key, ttlMs) {
      const now = Date.now();
      const held = memLocks.get(key);
      if (held && now - held < ttlMs) return null;
      memLocks.set(key, now);
      return async () => { if (memLocks.get(key) === now) memLocks.delete(key); };
    },
  };
}

function blobStore(token: string): Store {
  const path = (key: string) => `equinox/${key}.json`;
  const blob = () => import("@vercel/blob");
  const local = memoryStore(); // this instance's copy, so Blob is read once per cold start
  return {
    kind: "blob",
    async get<T>(key: string) {
      const hit = await local.get<T>(key);
      if (hit !== null) return hit;
      try {
        const { head } = await blob();
        const h = await head(path(key), { token });
        const r = await fetch(h.url, { signal: AbortSignal.timeout(8_000) });
        if (!r.ok) return null;
        const v = (await r.json()) as T;
        await local.set(key, v);
        return v;
      } catch {
        return null; // not stored yet, or Blob unreachable: callers look it up again
      }
    },
    async set(key, value) {
      await local.set(key, value);
      try {
        const { put } = await blob();
        await put(path(key), JSON.stringify(value), { access: "public", token, addRandomSuffix: false, allowOverwrite: true, contentType: "application/json" });
      } catch { /* kept in memory; Blob is a cache, not the source of truth */ }
    },
    async lock(key, ttlMs) {
      const { put, head, del } = await blob();
      const p = `equinox/locks/${key}.json`;
      const take = async () => {
        // allowOverwrite: false makes the create atomic: it fails when the lock exists
        await put(p, JSON.stringify({ at: Date.now() }), { access: "public", token, addRandomSuffix: false, allowOverwrite: false, contentType: "application/json" });
      };
      try {
        await take();
      } catch {
        try {
          const h = await head(p, { token });
          if (Date.now() - new Date(h.uploadedAt).getTime() < ttlMs) return null;
          await del(p, { token });
          await take();
        } catch {
          return null;
        }
      }
      return async () => { try { await del(p, { token }); } catch { /* expires by ttl */ } };
    },
  };
}

export function makeStore(env: Record<string, string | undefined> = process.env): Store {
  const token = env.BLOB_READ_WRITE_TOKEN?.trim();
  return token ? blobStore(token) : memoryStore();
}
