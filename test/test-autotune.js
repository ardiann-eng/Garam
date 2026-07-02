/**
 * Test adaptive auto-tune suggestions without writing lessons/config.
 * Run: node test/test-autotune.js
 */

import { adaptiveTuneThresholds } from "../lessons.js";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const cfg = {
  autoTune: {
    enabled: true,
    mode: "suggest",
    minSamples: 5,
    maxChangePct: 0.15,
    recordSuggestions: false,
  },
  screening: {
    minFeeActiveTvlRatio: 0.02,
    minVolume: 500,
    minOrganic: 45,
    minQuoteOrganic: 45,
    minHolders: 200,
    maxTop10Pct: 60,
    maxBotHoldersPct: 35,
  },
  strategy: {
    minBinsBelow: 35,
    defaultBinsBelow: 45,
    maxBinsBelow: 60,
  },
  management: {
    outOfRangeWaitMinutes: 20,
  },
};

const perf = [
  {
    pnl_pct: 4,
    pnl_usd: 2,
    fee_tvl_ratio: 0.08,
    organic_score: 62,
    fees_earned_usd: 2,
    initial_value_usd: 100,
    range_efficiency: 82,
    close_reason: "take profit",
  },
  {
    pnl_pct: -8,
    pnl_usd: -8,
    fee_tvl_ratio: 0.01,
    organic_score: 42,
    fees_earned_usd: 0.2,
    initial_value_usd: 100,
    range_efficiency: 25,
    close_reason: "out of range",
  },
  {
    pnl_pct: -6,
    pnl_usd: -6,
    fee_tvl_ratio: 0.012,
    organic_score: 41,
    fees_earned_usd: 0.1,
    initial_value_usd: 100,
    range_efficiency: 30,
    close_reason: "OOR",
  },
  {
    pnl_pct: -11,
    pnl_usd: -11,
    fee_tvl_ratio: 0.015,
    organic_score: 39,
    fees_earned_usd: 0.1,
    initial_value_usd: 100,
    range_efficiency: 68,
    close_reason: "stop loss",
  },
  {
    pnl_pct: -7,
    pnl_usd: -7,
    fee_tvl_ratio: 0.018,
    organic_score: 40,
    fees_earned_usd: 0.3,
    initial_value_usd: 100,
    range_efficiency: 72,
    close_reason: "price drop",
  },
];

const result = await adaptiveTuneThresholds(perf, cfg);

assert(result, "expected an auto-tune result");
assert(result.applied === false, "suggest mode must not apply changes");
assert(result.changes.defaultBinsBelow > cfg.strategy.defaultBinsBelow, "expected wider default bins after OOR losses");
assert(result.changes.maxBinsBelow > cfg.strategy.maxBinsBelow, "expected wider max bins after OOR losses");
assert(result.changes.minFeeActiveTvlRatio > cfg.screening.minFeeActiveTvlRatio, "expected higher fee/TVL floor after low-yield losses");
assert(result.changes.minVolume > cfg.screening.minVolume, "expected higher volume floor after low-yield losses");
assert(result.changes.minOrganic > cfg.screening.minOrganic, "expected higher organic floor after dump losses");
assert(result.changes.maxTop10Pct < cfg.screening.maxTop10Pct, "expected lower top-10 concentration tolerance");
assert(result.changes.defaultBinsBelow <= 52, "default bin change should stay bounded");
assert(result.changes.minVolume <= 575, "volume change should stay bounded");

console.log("Auto-tune test passed", result.changes);
