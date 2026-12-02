import { describe, it, expect } from "vitest";
import { buildOpportunities, summarize, classify } from "../api/_opps";

const meta = { universe: [{ name: "xyz:GOLD" }, { name: "xyz:NVDA" }, { name: "xyz:SP500" }, { name: "xyz:JPY" }, { name: "xyz:TSLA" }] };
const ctxs = [
  { funding: "0.0000125", markPx: "2650", openInterest: "500" }, // 10.95%/yr
  { funding: "0.00005", markPx: "180", openInterest: "10000" }, // 43.8%/yr
  { funding: "0.00001", markPx: "6000", openInterest: "100" },
  { funding: "0.00001", markPx: "150", openInterest: "100" },
  { funding: "0.00001", markPx: "400", openInterest: "100" },
];
const funding = [
  { exchange: "lighter", symbol: "XAU", rate: 0.0003 }, // 8h basis -> 32.85%/yr
  { exchange: "lighter", symbol: "NVDA", rate: 0.0001 }, // 10.95%/yr
  { exchange: "lighter", symbol: "US500", rate: 0.0001 },
  { exchange: "binance", symbol: "TSLA", rate: 0.001 }, // not a DEX: ignored
];
const books = [
  { symbol: "XAU", market_type: "perp", status: "active", mark_price: "2652", open_interest: "400" },
  { symbol: "NVDA", market_type: "perp", status: "active", mark_price: "180.5", open_interest: "20000" },
  { symbol: "US500", market_type: "perp", status: "active", mark_price: "600", open_interest: "100" }, // 10x off: dropped
  { symbol: "TSLA", market_type: "perp", status: "active", mark_price: "400", open_interest: "100" },
];

describe("opportunities", () => {
  const opps = buildOpportunities(meta as any, ctxs, funding, books as any);
  it("matches renamed markets and ignores CEX funding", () => {
    expect(opps.map((o) => o.market).sort()).toEqual(["GOLD", "NVDA"]);
  });
  it("computes the funding gap and which side to short", () => {
    const nvda = opps.find((o) => o.market === "NVDA")!;
    expect(nvda.fundingGapApr).toBeCloseTo(32.85, 1);
    expect(nvda.shortVenue).toBe("Hyperliquid");
    const gold = opps.find((o) => o.market === "GOLD")!;
    expect(gold.shortVenue).toBe("Lighter");
    expect(gold.assetClass).toBe("Commodities");
  });
  it("computes the price gap in basis points and the rich side", () => {
    const nvda = opps.find((o) => o.market === "NVDA")!;
    expect(nvda.priceGapBps).toBeCloseTo(27.74, 1);
    expect(nvda.richVenue).toBe("Lighter");
  });
  it("drops pairs whose prices disagree too much to be the same market", () => {
    expect(opps.find((o) => o.market === "SP500")).toBeUndefined();
  });
  it("sorts by the biggest gap and summarizes", () => {
    expect(opps[0].fundingGapApr).toBeGreaterThanOrEqual(opps[1].fundingGapApr);
    const s = summarize(opps);
    expect(s.markets).toBe(2);
    expect(s.classes.Commodities).toBe(1);
  });
  it("classifies asset types", () => {
    expect(classify("EUR")).toBe("FX");
    expect(classify("XYZ100")).toBe("Indexes");
    expect(classify("TSLA")).toBe("Equities");
  });
});
