import { describe, it, expect } from "vitest";
import { plan } from "../scripts/claim-and-route";

const SOL = 1_000_000_000;
const hl = { id: "hl", label: "Desk A", route: "sol" as const, routeShare: 50, solanaDeposit: "UnitAddr1111111111111111111111111111111111" };
const li = { id: "li", label: "Desk B", route: "usdc" as const, routeShare: 50, solanaDeposit: "LighterUda111111111111111111111111111111111" };

describe("claim & route", () => {
  it("splits what's above the reserve between the desks by share", () => {
    const legs = plan(10 * SOL, 0.05, [hl, li]);
    expect(legs.map((l) => [l.desk.id, l.lamports])).toEqual([["hl", 4.975 * SOL], ["li", 4.975 * SOL]]);
  });

  it("sends everything to the only desk with a deposit address", () => {
    const legs = plan(2 * SOL, 0, [hl, { ...li, solanaDeposit: "" }, { id: "c", label: "Desk C", planned: true }]);
    expect(legs).toHaveLength(1);
    expect(legs[0].lamports).toBe(2 * SOL);
  });

  it("honours uneven shares and never spends the reserve", () => {
    const legs = plan(1 * SOL, 0.2, [{ ...hl, routeShare: 75 }, { ...li, routeShare: 25 }]);
    expect(legs.reduce((a, l) => a + l.lamports, 0)).toBeLessThanOrEqual(0.8 * SOL);
    expect(legs[0].lamports).toBe(0.6 * SOL);
    expect(plan(0.1 * SOL, 0.2, [hl])[0].lamports).toBe(0);
  });
});
