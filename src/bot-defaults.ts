// The desk's rules as the docs page shows them. These mirror the defaults in bot/equinox_bot/config.py;
// tests/bot-defaults.test.ts fails if the two ever disagree.
export const BOT = {
  minGap: 15, exitGap: 3, exitConfirm: 3, exitConfirmMinutes: 120, smoothHours: 8, minHistoryMinutes: 60,
  maxPairs: 5, maxPairUsd: 25_000, minLiquidity: 250_000, maxOiShare: 2,
  leverage: 3, utilization: 60, holdDays: 7, drift: 5, liqBuffer: 15, distributeMin: 50, loopSeconds: 60,
  hlTakerBps: 9, lighterTakerBps: 0, spreadBps: 4,
};
