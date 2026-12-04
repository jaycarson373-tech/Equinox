// Finds market-neutral trades on real-world-asset perps across two perp DEXes:
// Hyperliquid's HIP-3 "xyz" exchange and Lighter. Pure functions, so they're testable.

export type AssetClass = "Equities" | "Commodities" | "FX" | "Indexes";
export type Venue = "Hyperliquid" | "Lighter";
export type Opportunity = {
  market: string;
  assetClass: AssetClass;
  hlSymbol: string;
  lighterSymbol: string;
  hlFundingApr: number; // % a year, positive = longs pay shorts
  lighterFundingApr: number;
  fundingGapApr: number; // % a year earned by shorting the higher-funding venue and longing the other
  shortVenue: Venue; // short here (receives more funding)
  longVenue: Venue;
  priceGapBps: number; // (richer - cheaper) / mid, in basis points
  richVenue: Venue; // sell here for the price-gap trade
  hlPrice: number;
  lighterPrice: number;
  liquidityUsd: number; // smaller of the two venues' open interest
};

/** Hyperliquid xyz names that differ on Lighter. Same-name stocks need no entry. */
const RENAMES: Record<string, string> = {
  GOLD: "XAU",
  SILVER: "XAG",
  PLATINUM: "XPT",
  PALLADIUM: "XPD",
  COPPER: "XCU",
  CL: "WTI",
  SP500: "US500",
  XYZ100: "US100",
  EUR: "EURUSD",
  SMSN: "SAMSUNGUSD",
  HYUNDAI: "HYUNDAIUSD",
  SKHX: "SKHYNIXUSD",
};
const LIGHTER_TO_MARKET: Record<string, string> = Object.fromEntries(Object.entries(RENAMES).map(([k, v]) => [v, k]));

/** The market a venue's symbol belongs to: Hyperliquid "xyz:GOLD" and Lighter "XAU" are both "GOLD". */
export function marketOf(venue: Venue, symbol: string): string {
  return venue === "Hyperliquid" ? symbol.replace(/^xyz:/, "") : LIGHTER_TO_MARKET[symbol] ?? symbol;
}

const COMMODITIES = new Set(["GOLD", "SILVER", "PLATINUM", "PALLADIUM", "COPPER", "CL", "BRENTOIL", "NATGAS"]);
const FX = new Set(["EUR"]);
const INDEXES = new Set(["SP500", "XYZ100", "EWY"]);

export function classify(base: string): AssetClass {
  if (COMMODITIES.has(base)) return "Commodities";
  if (FX.has(base)) return "FX";
  if (INDEXES.has(base)) return "Indexes";
  return "Equities";
}

type HlMeta = { universe: { name: string }[] };
type HlCtx = { funding: string; markPx: string; openInterest: string };
type LighterFunding = { exchange: string; symbol: string; rate: number }[];
type LighterBook = { symbol: string; market_type: string; status: string; mark_price?: string | number; last_trade_price?: string | number; open_interest?: string | number };

export function buildOpportunities(hlMeta: HlMeta, hlCtxs: HlCtx[], lighterFunding: LighterFunding, lighterBooks: LighterBook[]): Opportunity[] {
  // Lighter's public funding feed quotes every venue on an 8-hour basis.
  const lFund = new Map(lighterFunding.filter((r) => r.exchange === "lighter").map((r) => [r.symbol, r.rate / 8]));
  const lBook = new Map(lighterBooks.filter((b) => b.market_type === "perp" && b.status === "active").map((b) => [b.symbol, b]));
  const out: Opportunity[] = [];
  hlMeta.universe.forEach((u, i) => {
    const base = u.name.replace(/^xyz:/, "");
    const ls = RENAMES[base] ?? base;
    const book = lBook.get(ls);
    const lh = lFund.get(ls);
    const ctx = hlCtxs[i];
    if (!book || lh === undefined || !ctx) return;
    const hlPrice = Number(ctx.markPx);
    const lighterPrice = Number(book.mark_price ?? book.last_trade_price);
    if (!(hlPrice > 0) || !(lighterPrice > 0)) return;
    const mid = (hlPrice + lighterPrice) / 2;
    // Drop pairs that aren't really the same market (different contract size or a wrong match).
    if (Math.abs(hlPrice - lighterPrice) / mid > 0.03) return;
    const hlH = Number(ctx.funding);
    const hlApr = hlH * 8760 * 100;
    const lApr = lh * 8760 * 100;
    const hlHigher = hlApr >= lApr;
    const hlOi = Number(ctx.openInterest) * hlPrice;
    const lOi = Number(book.open_interest ?? 0) * lighterPrice;
    out.push({
      market: base,
      assetClass: classify(base),
      hlSymbol: u.name,
      lighterSymbol: ls,
      hlFundingApr: round(hlApr),
      lighterFundingApr: round(lApr),
      fundingGapApr: round(Math.abs(hlApr - lApr)),
      shortVenue: hlHigher ? "Hyperliquid" : "Lighter",
      longVenue: hlHigher ? "Lighter" : "Hyperliquid",
      priceGapBps: round((Math.abs(hlPrice - lighterPrice) / mid) * 10_000),
      richVenue: hlPrice >= lighterPrice ? "Hyperliquid" : "Lighter",
      hlPrice,
      lighterPrice,
      liquidityUsd: Math.round(Math.min(hlOi, lOi)),
    });
  });
  return out.sort((a, b) => b.fundingGapApr - a.fundingGapApr);
}

export function summarize(opps: Opportunity[]) {
  const by = (c: AssetClass) => opps.filter((o) => o.assetClass === c).length;
  const deep = opps.filter((o) => o.liquidityUsd >= 250_000);
  const top = deep.slice(0, 5);
  return {
    markets: opps.length,
    classes: { Equities: by("Equities"), Commodities: by("Commodities"), FX: by("FX"), Indexes: by("Indexes") },
    // Average funding gap across the five best liquid pairs: what a diversified book could target now.
    topFiveGapApr: top.length ? round(top.reduce((s, o) => s + o.fundingGapApr, 0) / top.length) : 0,
  };
}

const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
