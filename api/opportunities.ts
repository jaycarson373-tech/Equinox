import { buildOpportunities, summarize } from "./_opps.js";
import { loadBenchmarks } from "./_bench.js";

const HL = "https://api.hyperliquid.xyz/info";
const LIGHTER = "https://mainnet.zklighter.elliot.ai/api/v1";

async function json(url: string, init?: RequestInit) {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(12_000) });
  if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}`);
  return r.json();
}

/** Live market-neutral opportunities on RWA perps. Cached at the edge for a minute. */
export async function loadOpportunities() {
  const [[meta, ctxs], funding, books, benchmarks] = await Promise.all([
    json(HL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "metaAndAssetCtxs", dex: "xyz" }) }),
    json(`${LIGHTER}/funding-rates`),
    json(`${LIGHTER}/orderBookDetails`),
    loadBenchmarks(),
  ]);
  const opportunities = buildOpportunities(meta, ctxs, funding.funding_rates ?? [], books.order_book_details ?? []);
  return { updatedAt: Date.now(), summary: summarize(opportunities), benchmarks, opportunities };
}

export default async function handler(_req: any, res: any) {
  try {
    const data = await loadOpportunities();
    res.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate=120");
    res.status(200).json(data);
  } catch (e: any) {
    res.status(502).json({ error: `Market data is unavailable right now (${e.message}).` });
  }
}
