// Temporary: reports which server module fails to load on Vercel. Removed after the fix.
export default async function handler(_req: any, res: any) {
  const out: Record<string, string> = { node: process.version };
  for (const m of ["./_keys.js", "./_store.js", "./_desks.js", "./_mint.js", "./_treasury.js", "./_setup.js", "./_deposits.js", "./_route.js", "./_buyback.js", "./_cron.js", "./treasury.js"]) {
    try { await import(m); out[m] = "ok"; } catch (e: any) { out[m] = String(e?.stack || e).slice(0, 600); }
  }
  try { const t = await import("./treasury.js"); const r: any = { setHeader() { return r; }, status() { return r; }, json(b: any) { out.call = "json " + JSON.stringify(b).slice(0, 200); return r; }, send(b: any) { out.call = "send " + String(b).slice(0, 200); return r; }, end() { out.call = "end"; return r; } }; await t.default({ method: "GET", headers: {}, query: {} }, r); } catch (e: any) { out.callError = String(e?.stack || e).slice(0, 800); }
  res.status(200).json(out);
}
