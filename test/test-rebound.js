import assert from "assert";
import { shouldTriggerReboundMode } from "../tools/screening.js";

const cfg = {
  enabled: true,
  minDropPct: 35,
  maxDropPct: 70,
  minVolume: 5000,
  minVolumeTrendRatio: 0.6,
  minLiquidityForRebound: 15000,
  minFeeActiveTvlRatio: 0.05,
  minHypeScore: 20,
  requireExternalSignal: true,
  cooldownMinutes: 180,
  bidAskAllocationPct: 50,
  spotAllocationPct: 50,
  upperRangePct: 150,
  stopLossPct: -18,
  takeProfitPct: 25,
  maxHoldMinutes: 180,
  minOrganic: 50,
  dryRunOnly: true,
};

function pool(overrides = {}) {
  return {
    pool: `pool_${Math.random().toString(16).slice(2)}`,
    base: { mint: `mint_${Math.random().toString(16).slice(2)}`, organic: 65 },
    price_change_1h_pct: -42,
    price_change_4h_pct: -51,
    volume_1h: 9000,
    volume_4h: 28000,
    tvl: 25000,
    fee_active_tvl_ratio: 0.08,
    organic_score: 65,
    external_signal: true,
    external_source_score: 120,
    ...overrides,
  };
}

assert.equal(shouldTriggerReboundMode(pool(), cfg).triggered, true, "valid rebound setup should trigger");
assert.equal(shouldTriggerReboundMode(pool({ price_change_1h_pct: -10, price_change_4h_pct: -12 }), cfg).triggered, false, "small drop should not trigger");
assert.equal(shouldTriggerReboundMode(pool({ price_change_1h_pct: -82, price_change_4h_pct: -85 }), cfg).triggered, false, "over-deep dump should not trigger");
assert.equal(shouldTriggerReboundMode(pool({ volume_1h: 2000 }), cfg).triggered, false, "low volume should not trigger");
assert.equal(shouldTriggerReboundMode(pool({ volume_1h: 3000, volume_4h: 40000 }), cfg).triggered, false, "declining volume trend should not trigger");
assert.equal(shouldTriggerReboundMode(pool({ tvl: 10000 }), cfg).triggered, false, "low liquidity should not trigger");
assert.equal(shouldTriggerReboundMode(pool({ external_signal: false, external_source_score: 0 }), cfg).triggered, false, "missing hype/social signal should not trigger");

console.log("Rebound detector tests passed");
