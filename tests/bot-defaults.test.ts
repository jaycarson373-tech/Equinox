import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { BOT } from "../src/bot-defaults";

/** `name: type = value` defaults from the bot's Config dataclass. */
function pyDefaults(): Record<string, number> {
  const src = readFileSync(new URL("../bot/equinox_bot/config.py", import.meta.url), "utf8");
  const out: Record<string, number> = {};
  for (const m of src.matchAll(/^    (\w+): (?:float|int) = ([0-9_.]+)/gm)) out[m[1]] = Number(m[2].replace(/_/g, ""));
  return out;
}

describe("docs mirror the bot", () => {
  it("shows the same rules as bot/equinox_bot/config.py", () => {
    const py = pyDefaults();
    const pairs: [keyof typeof BOT, string, number][] = [
      ["minGap", "min_gap_apr", 1], ["exitGap", "exit_gap_apr", 1], ["exitConfirm", "exit_confirm", 1],
      ["exitConfirmMinutes", "exit_confirm_minutes", 1], ["smoothHours", "funding_smooth_hours", 1],
      ["minHistoryMinutes", "min_history_minutes", 1], ["maxPairs", "max_pairs", 1], ["maxPairUsd", "max_pair_usd", 1],
      ["minLiquidity", "min_liquidity_usd", 1], ["maxOiShare", "max_oi_share", 100], ["leverage", "leverage", 1],
      ["utilization", "utilization", 100], ["holdDays", "hold_days", 1], ["drift", "rebalance_drift", 100],
      ["liqBuffer", "liq_buffer", 100], ["distributeMin", "distribute_min_usd", 1], ["loopSeconds", "loop_seconds", 1],
      ["hlTakerBps", "hl_taker_bps", 1], ["lighterTakerBps", "lighter_taker_bps", 1], ["spreadBps", "spread_bps", 1],
    ];
    expect(Object.keys(BOT).sort()).toEqual(pairs.map((p) => p[0]).sort());
    for (const [ts, name, scale] of pairs) {
      expect(py[name], name).toBeDefined();
      expect(BOT[ts], `${ts} vs ${name}`).toBeCloseTo(py[name] * scale, 9);
    }
  });
});
