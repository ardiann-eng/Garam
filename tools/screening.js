import { Connection, PublicKey } from "@solana/web3.js";
import { config } from "../config.js";
import { isBlacklisted } from "../token-blacklist.js";
import { isDevBlocked, getBlockedDevs } from "../dev-blocklist.js";
import { log } from "../logger.js";
import { auditScreeningResult } from "../audit-log.js";
import { isBaseMintOnCooldown, isPoolOnCooldown } from "../pool-memory.js";
import { confirmIndicatorPreset, confirmRsiMacdExit } from "./chart-indicators.js";
import { getAgentMeridianBase, getAgentMeridianHeaders } from "./agent-meridian.js";
import { getTrackedPosition } from "../state.js";

let _connection = null;
let _screeningSourceSnapshotLogged = false;
let _screeningFilterSnapshotLogged = false;
function getConnection() {
  if (!_connection) {
    _connection = new Connection(process.env.RPC_URL || "https://api.mainnet-beta.solana.com", "confirmed");
  }
  return _connection;
}

const DATAPI_JUP = "https://datapi.jup.ag/v1";

const POOL_DISCOVERY_BASE = "https://pool-discovery-api.datapi.meteora.ag";
const DLMM_DATAPI_BASE = "https://dlmm.datapi.meteora.ag";
const BIRDEYE_TRENDING_URL = "https://public-api.birdeye.so/defi/token_trending";
const DEXSCREENER_BOOSTS_URL = "https://api.dexscreener.com/token-boosts/latest/v1";
const MIN_VOLATILITY_TIMEFRAME = "30m";
const TIMEFRAME_MINUTES = {
  "5m": 5,
  "30m": 30,
  "1h": 60,
  "2h": 120,
  "4h": 240,
  "12h": 720,
  "24h": 1440,
};

export async function shouldExitByRsiMacd(position) {
  const rsiMacd = config.exitLogic?.rsiMacd || {};
  if (!rsiMacd.enabled) {
    return { triggered: false, reason: "RSI+MACD exit disabled" };
  }

  const currentPnl = Number(position?.pnl_pct);
  const minPnlPct = Number(rsiMacd.minPnlPct ?? 0);
  if (!Number.isFinite(currentPnl) || currentPnl < minPnlPct) {
    return {
      triggered: false,
      reason: `RSI+MACD exit guarded: PnL ${Number.isFinite(currentPnl) ? currentPnl.toFixed(2) : "n/a"}% < min ${minPnlPct}%`,
    };
  }

  const minAgeMinutes = Number(rsiMacd.minAgeMinutes ?? 0);
  const ageMinutes = Number(position?.age_minutes);
  if (Number.isFinite(minAgeMinutes) && minAgeMinutes > 0 && Number.isFinite(ageMinutes) && ageMinutes < minAgeMinutes) {
    return {
      triggered: false,
      reason: `RSI+MACD exit guarded: age ${ageMinutes}m < min ${minAgeMinutes}m`,
    };
  }

  const tracked = getTrackedPosition(position?.position);
  if (rsiMacd.requirePriorDrawdown) {
    const maxDrawdown = Number(tracked?.max_drawdown_pnl_pct ?? currentPnl);
    const minPriorDrawdownPct = Number(rsiMacd.minPriorDrawdownPct ?? -5);
    if (!Number.isFinite(maxDrawdown) || maxDrawdown > minPriorDrawdownPct) {
      return {
        triggered: false,
        reason: `RSI+MACD exit guarded: max drawdown ${Number.isFinite(maxDrawdown) ? maxDrawdown.toFixed(2) : "n/a"}% has not reached ${minPriorDrawdownPct}%`,
      };
    }
  }

  const mint = position?.base_mint || position?.base?.mint;
  if (!mint) {
    return { triggered: false, reason: "RSI+MACD exit skipped: missing base mint" };
  }

  const confirmation = await confirmRsiMacdExit({
    mint,
    rsiThreshold: Number(rsiMacd.rsiThreshold ?? 70),
    useMacd: rsiMacd.useMacd !== false,
  });

  if (!confirmation.confirmed) {
    return {
      triggered: false,
      reason: confirmation.reason,
      confirmation,
    };
  }

  const confirmedInterval = confirmation.intervals?.find((entry) => entry.confirmed);
  const signal = confirmedInterval?.signal || null;
  return {
    triggered: true,
    reason: `RSI+MACD Rebound Exit: ${confirmedInterval?.reason || confirmation.reason}; guarded by PnL ${currentPnl.toFixed(2)}% >= ${minPnlPct}%`,
    signal,
    confirmation,
  };
}

export function shouldTriggerSafetyExit(position) {
  const safety = config.exitLogic?.safetyExit || {};
  const conservativeAllowed = !safety.conservativeModeOnly || !!safety.conservativeMode;
  if (!safety.enabled || !conservativeAllowed) {
    return {
      triggered: false,
      reason: safety.enabled ? "Safety Exit inactive outside conservative mode" : "Safety Exit disabled",
    };
  }

  const tracked = getTrackedPosition(position?.position);
  if (!tracked?.safety_exit_active) {
    return { triggered: false, reason: "Safety Exit not armed" };
  }

  const currentPnl = Number(position?.pnl_pct);
  const target = Number(tracked.safety_exit_take_profit_pct ?? safety.newTakeProfitPct ?? 0);
  if (!Number.isFinite(currentPnl) || currentPnl < target) {
    return {
      triggered: false,
      reason: `Safety Exit armed: waiting for PnL >= ${target}% (current ${Number.isFinite(currentPnl) ? currentPnl.toFixed(2) : "n/a"}%)`,
    };
  }

  const drawdown = Number(tracked.max_drawdown_pnl_pct ?? safety.maxDrawdownTriggerPct ?? 0);
  return {
    triggered: true,
    reason: `Safety Exit: Max Drawdown ${Number.isFinite(drawdown) ? drawdown.toFixed(2) : "n/a"}% -> TP ${target}%, current PnL ${currentPnl.toFixed(2)}%`,
    tracked,
  };
}
const PVP_SHORTLIST_LIMIT = 2;
const PVP_RIVAL_LIMIT = 2;
const PVP_MIN_ACTIVE_TVL = 5_000;
const PVP_MIN_HOLDERS = 500;
const PVP_MIN_GLOBAL_FEES_SOL = 30;

function normalizeSymbol(symbol) {
  return String(symbol || "").trim().toUpperCase();
}

function scoreCandidate(pool) {
  const feeTvl = Number(pool.fee_active_tvl_ratio || 0);
  const organic = Number(pool.organic_score || 0);
  const volume = Number(pool.volume_window || 0);
  const holders = Number(pool.holders || 0);
  const reboundBoost = pool.special_mode === "rebound"
    ? Number(config.specialModes?.rebound?.scoreBoost ?? 1.15)
    : 1;
  return (feeTvl * 1000 + organic * 10 + volume / 100 + holders / 100) * reboundBoost;
}

function numeric(value) {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function isUsableVolatility(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0;
}

const _reboundTriggerMemory = new Map();

function positiveNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function numberOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function getReboundCooldownKey(pool) {
  return getPoolBaseMint(pool) || pool?.base?.mint || pool?.pool_address || pool?.pool || null;
}

function cleanupReboundMemory(cooldownMs) {
  const now = Date.now();
  for (const [key, timestamp] of _reboundTriggerMemory.entries()) {
    if (now - timestamp > cooldownMs) _reboundTriggerMemory.delete(key);
  }
}

function computeReboundHypeScore(pool) {
  let score = 0;
  if (pool?.external_signal) score += 25;
  if (pool?.discord_signal) score += 25;
  score += Math.min(25, Number(pool?.discord_signal_count || 0) * 5);
  score += Math.min(15, Number(pool?.external_source_score || 0) / 10);
  score += Math.min(20, Number(pool?.organic_score ?? pool?.base?.organic ?? 0) / 5);
  score += Math.min(15, Number(pool?.fee_active_tvl_ratio || 0) * 100);
  return Math.round(score);
}

export function shouldTriggerReboundMode(poolData, reboundConfig = config.specialModes?.rebound) {
  const r = reboundConfig || {};
  if (!r.enabled) return { triggered: false, reason: "rebound mode disabled" };

  const minDropPct = Math.max(0, Number(r.minDropPct ?? 35));
  const maxDropPct = Math.max(minDropPct, Number(r.maxDropPct ?? 70));
  const minVolume = Math.max(0, Number(r.minVolume ?? 5_000));
  const minLiquidity = Math.max(0, Number(r.minLiquidityForRebound ?? 15_000));
  const minFeeActiveTvlRatio = Math.max(0, Number(r.minFeeActiveTvlRatio ?? 0.05));
  const minVolumeTrendRatio = Math.max(0, Number(r.minVolumeTrendRatio ?? 0.6));
  const minHypeScore = Math.max(0, Number(r.minHypeScore ?? 20));
  const minOrganic = Math.max(0, Number(r.minOrganic ?? 50));
  const cooldownMs = Math.max(1, Number(r.cooldownMinutes ?? 180)) * 60_000;

  cleanupReboundMemory(cooldownMs);

  const priceChanges = [
    numberOrNull(poolData?.price_change_1h_pct),
    numberOrNull(poolData?.price_change_4h_pct),
    numberOrNull(poolData?.price_change_pct),
  ].filter((value) => value != null);
  const negativeChanges = priceChanges.filter((value) => value < 0);
  const worstDropPct = negativeChanges.length ? Math.min(...negativeChanges) : null;
  const dropAbs = worstDropPct == null ? null : Math.abs(worstDropPct);

  if (dropAbs == null) {
    return { triggered: false, reason: "missing 1h/4h price-drop data" };
  }
  if (dropAbs < minDropPct) {
    return { triggered: false, reason: `drop ${dropAbs.toFixed(1)}% below min ${minDropPct}%` };
  }
  if (dropAbs > maxDropPct) {
    return { triggered: false, reason: `drop ${dropAbs.toFixed(1)}% above max ${maxDropPct}%` };
  }

  const volume1h = positiveNumber(poolData?.volume_1h);
  const volume4h = positiveNumber(poolData?.volume_4h);
  const volumeWindow = positiveNumber(poolData?.volume_window);
  const liveVolume = volume1h ?? volumeWindow ?? 0;
  if (liveVolume < minVolume) {
    return { triggered: false, reason: `volume $${Math.round(liveVolume)} below min $${minVolume}` };
  }

  const volumeTrendRatio = volume1h != null && volume4h != null && volume4h > 0
    ? volume1h / (volume4h / 4)
    : null;
  if (volumeTrendRatio != null && volumeTrendRatio < minVolumeTrendRatio) {
    return {
      triggered: false,
      reason: `volume trend ${volumeTrendRatio.toFixed(2)}x below min ${minVolumeTrendRatio}x`,
    };
  }

  const tvl = positiveNumber(poolData?.tvl ?? poolData?.active_tvl);
  if (tvl == null || tvl < minLiquidity) {
    return { triggered: false, reason: `TVL $${Math.round(tvl ?? 0)} below rebound min $${minLiquidity}` };
  }

  const feeActiveTvlRatio = numberOrNull(poolData?.fee_active_tvl_ratio);
  if (feeActiveTvlRatio == null || feeActiveTvlRatio < minFeeActiveTvlRatio) {
    return {
      triggered: false,
      reason: `fee/TVL ${feeActiveTvlRatio ?? "unknown"} below rebound min ${minFeeActiveTvlRatio}`,
    };
  }

  const organic = numberOrNull(poolData?.organic_score ?? poolData?.base?.organic);
  if (organic != null && organic < minOrganic) {
    return { triggered: false, reason: `organic ${organic} below rebound min ${minOrganic}` };
  }

  const hasExternalSignal = Boolean(
    poolData?.external_signal ||
    poolData?.discord_signal ||
    Number(poolData?.discord_signal_count || 0) > 0 ||
    (Array.isArray(poolData?.external_sources) && poolData.external_sources.length > 0),
  );
  if (r.requireExternalSignal && !hasExternalSignal) {
    return { triggered: false, reason: "missing Discord/external hype signal" };
  }

  const hypeScore = computeReboundHypeScore(poolData);
  if (hypeScore < minHypeScore) {
    return { triggered: false, reason: `hype score ${hypeScore} below min ${minHypeScore}` };
  }

  const cooldownKey = getReboundCooldownKey(poolData);
  const lastTriggeredAt = cooldownKey ? _reboundTriggerMemory.get(cooldownKey) : null;
  if (lastTriggeredAt && Date.now() - lastTriggeredAt < cooldownMs) {
    const minutesLeft = Math.ceil((cooldownMs - (Date.now() - lastTriggeredAt)) / 60_000);
    return { triggered: false, reason: `rebound cooldown active (${minutesLeft}m left)` };
  }

  if (cooldownKey) _reboundTriggerMemory.set(cooldownKey, Date.now());

  return {
    triggered: true,
    mode: "rebound",
    reason: `drop ${worstDropPct.toFixed(1)}% with volume $${Math.round(liveVolume)} and hype score ${hypeScore}`,
    metrics: {
      drop_pct: Number(worstDropPct.toFixed(2)),
      drop_abs_pct: Number(dropAbs.toFixed(2)),
      price_change_1h_pct: numberOrNull(poolData?.price_change_1h_pct),
      price_change_4h_pct: numberOrNull(poolData?.price_change_4h_pct),
      volume_1h: volume1h,
      volume_4h: volume4h,
      volume_trend_ratio: volumeTrendRatio != null ? Number(volumeTrendRatio.toFixed(2)) : null,
      hype_score: hypeScore,
      tvl,
      fee_active_tvl_ratio: feeActiveTvlRatio,
    },
    deployHint: {
      tool: "deploy_rebound_position",
      strategy: "rebound_composite",
      bidAskAllocationPct: Number(r.bidAskAllocationPct ?? 50),
      spotAllocationPct: Number(r.spotAllocationPct ?? 50),
      upperRangePct: Number(r.upperRangePct ?? 150),
      stopLossPct: Number(r.stopLossPct ?? -18),
      takeProfitPct: Number(r.takeProfitPct ?? 25),
      maxHoldMinutes: Number(r.maxHoldMinutes ?? 180),
      dryRunOnly: r.dryRunOnly !== false,
    },
  };
}

function includesCaseInsensitive(values, value) {
  if (!Array.isArray(values) || values.length === 0 || !value) return false;
  const needle = String(value).toLowerCase();
  return values.some((entry) => String(entry).toLowerCase() === needle);
}

function incrementCounter(target, key, amount = 1) {
  if (!target || !key) return;
  target[key] = (target[key] || 0) + amount;
}

function countUniqueBaseMints(pools) {
  if (!Array.isArray(pools)) return 0;
  return new Set(pools.map(getPoolBaseMint).filter(Boolean)).size;
}

function mergeUniqueStrings(...values) {
  const out = [];
  const seen = new Set();
  for (const value of values.flat()) {
    if (!value) continue;
    const key = String(value).trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

function mergePoolCandidateMaps(primaryPools, extraPools) {
  const byPool = new Map();
  for (const pool of [...(primaryPools || []), ...(extraPools || [])]) {
    if (!pool?.pool_address) continue;
    const existing = byPool.get(pool.pool_address);
    if (!existing) {
      byPool.set(pool.pool_address, pool);
      continue;
    }
    byPool.set(pool.pool_address, {
      ...existing,
      ...pool,
      external_signal: Boolean(existing.external_signal || pool.external_signal),
      external_sources: mergeUniqueStrings(existing.external_sources, pool.external_sources),
      external_source_score: Math.max(
        Number(existing.external_source_score || 0),
        Number(pool.external_source_score || 0),
      ),
      external_source_rank: Math.min(
        Number(existing.external_source_rank || Number.MAX_SAFE_INTEGER),
        Number(pool.external_source_rank || Number.MAX_SAFE_INTEGER),
      ),
    });
  }
  return Array.from(byPool.values());
}

function formatScanStats(stats = {}) {
  const parts = [
    `api_total=${stats.api_total ?? "?"}`,
    `api_returned=${stats.api_returned ?? "?"}`,
    `tokens_returned=${stats.tokens_returned ?? "?"}`,
    `external_signals=${stats.external_signals ?? 0}`,
    `external_pools=${stats.external_pools ?? 0}`,
    `discovery_pass=${stats.discovery_passed ?? "?"}`,
    `discovery_reject=${stats.discovery_rejected ?? 0}`,
    `blacklist_reject=${stats.blacklist_rejected ?? 0}`,
    `bot_basic_pass=${stats.bot_basic_passed ?? "?"}`,
    `bot_basic_reject=${stats.bot_basic_rejected ?? 0}`,
    `pvp_reject=${stats.pvp_rejected ?? 0}`,
    `dev_reject=${stats.dev_rejected ?? 0}`,
    `indicator_reject=${stats.indicator_rejected ?? 0}`,
    `quote_reject=${stats.quote_rejected ?? 0}`,
    `concentration_reject=${stats.concentration_rejected ?? 0}`,
    `safety_reject=${stats.safety_rejected ?? 0}`,
    `rebound_trigger=${stats.rebound_triggered ?? 0}`,
    `rebound_reject=${stats.rebound_rejected ?? 0}`,
    `final_candidates=${stats.final_candidates ?? "?"}`,
  ];
  return parts.join(" | ");
}

function getPoolLaunchpad(pool) {
  const base = pool?.token_x || {};
  return base?.launchpad ||
    base?.launchpad_platform ||
    pool?.base_token_launchpad ||
    pool?.launchpad ||
    pool?.launchpad_platform ||
    null;
}

function isPumpfunLaunchpad(launchpad) {
  const value = String(launchpad || "").trim().toLowerCase().replace(/\s+/g, "");
  return value === "pump.fun" || value === "pumpfun" || value === "pump";
}

function getPoolCreatedAt(pool) {
  return numeric(
    pool?.pool_created_at ??
    pool?.created_at ??
    pool?.pair_created_at ??
    pool?.pairCreatedAt,
  );
}

function getMigrationCreatedAt(pool, s) {
  const poolCreatedAt = getPoolCreatedAt(pool);
  if (poolCreatedAt != null) {
    return {
      createdAt: poolCreatedAt,
      source: "pool_created_at",
      confidence: "high",
    };
  }

  if (s?.migratedPumpfunUseTokenAgeFallback) {
    const tokenCreatedAt = numeric(pool?.token_x?.created_at);
    if (tokenCreatedAt != null) {
      return {
        createdAt: tokenCreatedAt,
        source: "base_token_created_at",
        confidence: "low",
      };
    }
  }

  return {
    createdAt: null,
    source: null,
    confidence: "missing",
  };
}

function getMigratedPumpfunRejectReason(pool, s) {
  if (!s?.migratedPumpfunMode) return null;

  const launchpad = getPoolLaunchpad(pool);
  if (!launchpad && (pool?.external_signal || pool?.discord_signal)) {
    return "launchpad unknown is not trusted for migrated Pump.fun external/signal candidate";
  }
  if (launchpad && !isPumpfunLaunchpad(launchpad)) {
    return `launchpad ${launchpad || "unknown"} is not pump.fun`;
  }

  const migration = getMigrationCreatedAt(pool, s);
  if (migration.createdAt == null) {
    return "missing pool_created_at for migrated Pump.fun age check";
  }

  const maxHours = numeric(s.migratedPumpfunMaxMigrationAgeHours);
  if (maxHours != null) {
    const minCreatedAt = Date.now() - maxHours * 3_600_000;
    if (migration.createdAt < minCreatedAt) {
      const ageHours = (Date.now() - migration.createdAt) / 3_600_000;
      return `migration age ${ageHours.toFixed(2)}h above max ${maxHours}h (${migration.source})`;
    }
  }

  const minMinutes = numeric(s.migratedPumpfunMinMigrationAgeMinutes);
  if (minMinutes != null && minMinutes > 0) {
    const maxCreatedAt = Date.now() - minMinutes * 60_000;
    if (migration.createdAt > maxCreatedAt) {
      const ageMinutes = (Date.now() - migration.createdAt) / 60_000;
      return `migration age ${ageMinutes.toFixed(0)}m below min ${minMinutes}m (${migration.source})`;
    }
  }

  return null;
}

function getPoolBaseMint(pool) {
  return pool?.token_x?.address ||
    pool?.base_token_address ||
    pool?.base_mint ||
    pool?.base?.mint ||
    null;
}

function getVolatilityTimeframe(sourceTimeframe) {
  const source = String(sourceTimeframe || "").trim();
  const sourceMinutes = TIMEFRAME_MINUTES[source];
  const minMinutes = TIMEFRAME_MINUTES[MIN_VOLATILITY_TIMEFRAME];
  return sourceMinutes != null && sourceMinutes >= minMinutes ? source : MIN_VOLATILITY_TIMEFRAME;
}

function getRawPoolScreeningRejectReason(pool, s) {
  const base = pool?.token_x || {};
  const quote = pool?.token_y || {};
  const binStep = numeric(pool?.dlmm_params?.bin_step);
  const tvl = numeric(pool?.tvl ?? pool?.active_tvl);
  const feeActiveTvlRatio = numeric(pool?.fee_active_tvl_ratio);
  const volatility = numeric(pool?.volatility);
  const volume = numeric(pool?.volume);
  const holders = numeric(pool?.base_token_holders);
  const mcap = numeric(base?.market_cap);
  const baseOrganic = numeric(base?.organic_score);
  const quoteOrganic = numeric(quote?.organic_score);
  const launchpad = getPoolLaunchpad(pool);
  const createdAt = numeric(base?.created_at);

  if (s.excludeHighSupplyConcentration && pool?.base_token_has_high_supply_concentration === true) {
    return "base token has high supply concentration";
  }
  if (pool?.base_token_has_critical_warnings === true) return "base token has critical warnings";
  if (pool?.quote_token_has_critical_warnings === true) return "quote token has critical warnings";
  if (pool?.base_token_has_high_single_ownership === true) return "base token has high single ownership";
  if (pool?.pool_type && pool.pool_type !== "dlmm") return `pool_type ${pool.pool_type} is not dlmm`;
  const migratedPumpfunReject = getMigratedPumpfunRejectReason(pool, s);
  if (migratedPumpfunReject) return migratedPumpfunReject;

  if (mcap == null || mcap < s.minMcap) return `mcap ${mcap ?? "unknown"} below minMcap ${s.minMcap}`;
  if (mcap > s.maxMcap) return `mcap ${mcap} above maxMcap ${s.maxMcap}`;
  if (holders == null || holders < s.minHolders) return `holders ${holders ?? "unknown"} below minHolders ${s.minHolders}`;
  if (volume == null || volume < s.minVolume) return `volume ${volume ?? "unknown"} below minVolume ${s.minVolume}`;
  if (tvl == null || tvl < s.minTvl) return `TVL ${tvl ?? "unknown"} below minTvl ${s.minTvl}`;
  if (s.maxTvl != null && tvl > s.maxTvl) return `TVL ${tvl} above maxTvl ${s.maxTvl}`;
  if (binStep == null || binStep < s.minBinStep) return `bin_step ${binStep ?? "unknown"} below minBinStep ${s.minBinStep}`;
  if (binStep > s.maxBinStep) return `bin_step ${binStep} above maxBinStep ${s.maxBinStep}`;
  if (feeActiveTvlRatio == null || feeActiveTvlRatio < s.minFeeActiveTvlRatio) {
    return `fee/active-TVL ${feeActiveTvlRatio ?? "unknown"} below minFeeActiveTvlRatio ${s.minFeeActiveTvlRatio}`;
  }
  if (!isUsableVolatility(volatility)) {
    return `volatility ${volatility ?? "unknown"} is unusable`;
  }
  if (baseOrganic == null || baseOrganic < s.minOrganic) {
    return `base organic ${baseOrganic ?? "unknown"} below minOrganic ${s.minOrganic}`;
  }
  if (quoteOrganic == null || quoteOrganic < s.minQuoteOrganic) {
    return `quote organic ${quoteOrganic ?? "unknown"} below minQuoteOrganic ${s.minQuoteOrganic}`;
  }
  if (
    pool?.discord_signal &&
    Array.isArray(s.allowedLaunchpads) &&
    s.allowedLaunchpads.length > 0 &&
    launchpad &&
    !includesCaseInsensitive(s.allowedLaunchpads, launchpad)
  ) {
    return `launchpad ${launchpad} not in allow-list`;
  }
  if (includesCaseInsensitive(s.blockedLaunchpads, launchpad)) {
    return `blocked launchpad (${launchpad})`;
  }
  if (s.minTokenAgeHours != null) {
    const maxCreatedAt = Date.now() - s.minTokenAgeHours * 3_600_000;
    if (createdAt == null || createdAt > maxCreatedAt) return `token age below minTokenAgeHours ${s.minTokenAgeHours}`;
  }
  if (s.maxTokenAgeHours != null) {
    const minCreatedAt = Date.now() - s.maxTokenAgeHours * 3_600_000;
    if (createdAt == null || createdAt < minCreatedAt) return `token age above maxTokenAgeHours ${s.maxTokenAgeHours}`;
  }
  return null;
}

async function fetchDiscordSignalCandidates() {
  const res = await fetch(`${getAgentMeridianBase()}/signals/discord/candidates`, {
    headers: getAgentMeridianHeaders(),
  });
  if (!res.ok) throw new Error(`discord signal candidates ${res.status}`);
  const data = await res.json();
  return Array.isArray(data?.candidates) ? data.candidates : [];
}

async function fetchPoolDiscoveryPage({ page_size, filters, timeframe, category }) {
  const url = `${POOL_DISCOVERY_BASE}/pools?` +
    `page_size=${page_size}` +
    `&filter_by=${encodeURIComponent(filters)}` +
    `&timeframe=${timeframe}` +
    `&category=${category}`;

  const res = await fetch(url);

  if (!res.ok) {
    throw new Error(`Pool Discovery API error: ${res.status} ${res.statusText}`);
  }

  return res.json();
}

async function fetchPoolDiscoveryDetail({ poolAddress, timeframe }) {
  const url = `${POOL_DISCOVERY_BASE}/pools?` +
    `page_size=1` +
    `&filter_by=${encodeURIComponent(`pool_address=${poolAddress}`)}` +
    `&timeframe=${timeframe}`;

  const res = await fetch(url);

  if (!res.ok) {
    throw new Error(`Pool detail API error: ${res.status} ${res.statusText}`);
  }

  const data = await res.json();
  return (data.data || [])[0] ?? null;
}

async function applyVolatilityTimeframe(rawPools, sourceTimeframe) {
  if (!Array.isArray(rawPools) || rawPools.length === 0) return rawPools;
  const volatilityTimeframe = getVolatilityTimeframe(sourceTimeframe);

  // Tag primary-timeframe values on every pool before any overwrite
  for (const pool of rawPools) {
    if (!pool) continue;
    pool[`volume_${sourceTimeframe}`] = pool.volume ?? null;
    pool[`volatility_${sourceTimeframe}`] = pool.volatility ?? null;
    pool.volatility_timeframe = volatilityTimeframe;
  }

  if (sourceTimeframe === volatilityTimeframe) return rawPools;

  const uniquePoolAddresses = [...new Set(rawPools.map((pool) => pool?.pool_address).filter(Boolean))];
  const longResults = await Promise.allSettled(
    uniquePoolAddresses.map((poolAddress) =>
      fetchPoolDiscoveryDetail({ poolAddress, timeframe: volatilityTimeframe })
        .then((pool) => ({
          poolAddress,
          volatility: numeric(pool?.volatility),
          volume: numeric(pool?.volume),
        }))
    )
  );

  const metricsByPool = new Map();
  for (const result of longResults) {
    if (result.status !== "fulfilled") continue;
    metricsByPool.set(result.value.poolAddress, result.value);
  }

  for (const pool of rawPools) {
    if (!pool?.pool_address) continue;
    const metrics = metricsByPool.get(pool.pool_address);
    if (!metrics) continue;

    pool[`volume_${volatilityTimeframe}`] = metrics.volume;
    pool[`volatility_${volatilityTimeframe}`] = metrics.volatility;

    // Use longer-timeframe values as the canonical ones for filtering
    if (metrics.volatility != null) pool.volatility = metrics.volatility;
    if (metrics.volume != null) pool.volume = metrics.volume;
  }

  return rawPools;
}

async function enrichReboundTimeframes(pools) {
  const rebound = config.specialModes?.rebound;
  if (!rebound?.enabled || !Array.isArray(pools) || pools.length === 0) return;

  const results = await Promise.allSettled(
    pools.map(async (pool) => {
      if (!pool?.pool) return null;
      const [oneHour, fourHour] = await Promise.all([
        fetchPoolDiscoveryDetail({ poolAddress: pool.pool, timeframe: "1h" }).catch(() => null),
        fetchPoolDiscoveryDetail({ poolAddress: pool.pool, timeframe: "4h" }).catch(() => null),
      ]);
      return { pool, oneHour, fourHour };
    }),
  );

  for (const result of results) {
    if (result.status !== "fulfilled" || !result.value) continue;
    const { pool, oneHour, fourHour } = result.value;
    pool.price_change_1h_pct = fix(oneHour?.pool_price_change_pct, 2);
    pool.price_change_4h_pct = fix(fourHour?.pool_price_change_pct, 2);
    pool.volume_1h = round(oneHour?.volume);
    pool.volume_4h = round(fourHour?.volume);
    pool.rebound_volume_trend_ratio = pool.volume_1h != null && pool.volume_4h > 0
      ? fix(pool.volume_1h / (pool.volume_4h / 4), 2)
      : null;
  }
}

async function searchAssetsBySymbol(symbol) {
  const res = await fetch(`${DATAPI_JUP}/assets/search?query=${encodeURIComponent(symbol)}`);
  if (!res.ok) throw new Error(`assets/search ${res.status}`);
  const data = await res.json();
  return Array.isArray(data) ? data : [data];
}

function getScreeningSourceConfig() {
  const source = config.screeningSources || {};
  const birdeyeApiKey = source.birdeyeApiKey || process.env.BIRDEYE_API_KEY || null;
  return {
    mode: source.externalSourceMode || "merge",
    resolveLimit: Math.max(0, Number(source.externalResolveLimit ?? 30)),
    externalPoolMinTvl: Math.max(0, Number(source.externalPoolMinTvl ?? 5_000)),
    birdeyeTrendingEnabled: Boolean(source.birdeyeTrendingEnabled && birdeyeApiKey),
    birdeyeApiKey,
    birdeyeTrendingLimit: Math.max(0, Number(source.birdeyeTrendingLimit ?? 25)),
    dexscreenerBoostsEnabled: Boolean(source.dexscreenerBoostsEnabled),
    dexscreenerBoostsLimit: Math.max(0, Number(source.dexscreenerBoostsLimit ?? 20)),
  };
}

function logScreeningSourceSnapshot(sourceConfig) {
  if (_screeningSourceSnapshotLogged) return;
  _screeningSourceSnapshotLogged = true;
  log(
    "screening_sources",
    [
      `primary=meteora_pool_discovery(${POOL_DISCOVERY_BASE})`,
      `dlmm_resolve=${DLMM_DATAPI_BASE}`,
      `external_mode=${sourceConfig.mode}`,
      `dexscreener_boosts=${sourceConfig.dexscreenerBoostsEnabled ? "on" : "off"} limit=${sourceConfig.dexscreenerBoostsLimit}`,
      `birdeye_trending=${sourceConfig.birdeyeTrendingEnabled ? "on" : "off"} limit=${sourceConfig.birdeyeTrendingLimit}`,
      `discord_signals=${config.screening.useDiscordSignals ? config.screening.discordSignalMode : "off"}`,
      `jupiter_audit=${DATAPI_JUP}`,
      "rugcheck=api.rugcheck.xyz",
      `rpc=${process.env.RPC_URL || "https://api.mainnet-beta.solana.com"}`,
    ].join(" | "),
  );
}

function logScreeningFilterSnapshot(s) {
  if (_screeningFilterSnapshotLogged) return;
  _screeningFilterSnapshotLogged = true;
  log(
    "screening_filters",
    [
      `minTvl=${s.minTvl}`,
      `maxTvl=${s.maxTvl ?? "none"}`,
      `minVolume=${s.minVolume}`,
      `minOrganic=${s.minOrganic}`,
      `minHolders=${s.minHolders}`,
      `maxTop10Pct=${s.maxTop10Pct}`,
      `minFeeActiveTvlRatio=${s.minFeeActiveTvlRatio}`,
      `allowedLaunchpads=${Array.isArray(s.allowedLaunchpads) && s.allowedLaunchpads.length ? s.allowedLaunchpads.join(",") : "any"}`,
      `migratedPumpfun=${s.migratedPumpfunMode ? `${s.migratedPumpfunMinMigrationAgeMinutes ?? 0}m-${s.migratedPumpfunMaxMigrationAgeHours ?? "?"}h` : "off"}`,
    ].join(" | "),
  );
}

function normalizeSignalMint(value) {
  const mint = String(value || "").trim();
  try {
    return new PublicKey(mint).toBase58();
  } catch {
    return null;
  }
}

function unwrapListPayload(data, keys = []) {
  if (Array.isArray(data)) return data;
  for (const key of keys) {
    const value = data?.[key];
    if (Array.isArray(value)) return value;
  }
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.data?.tokens)) return data.data.tokens;
  if (Array.isArray(data?.data?.items)) return data.data.items;
  return [];
}

async function fetchBirdeyeTrendingSignals(sourceConfig) {
  if (!sourceConfig.birdeyeApiKey) {
    if (config.screeningSources?.birdeyeTrendingEnabled) {
      log("screening", "Birdeye trending skipped: missing BIRDEYE_API_KEY/birdeyeApiKey");
    }
    return [];
  }
  if (!sourceConfig.birdeyeTrendingEnabled || sourceConfig.birdeyeTrendingLimit <= 0) return [];

  const url = new URL(BIRDEYE_TRENDING_URL);
  url.searchParams.set("sort_by", "rank");
  url.searchParams.set("sort_type", "asc");
  url.searchParams.set("offset", "0");
  url.searchParams.set("limit", String(sourceConfig.birdeyeTrendingLimit));

  const res = await fetch(url, {
    headers: {
      "X-API-KEY": sourceConfig.birdeyeApiKey,
      "x-chain": "solana",
      accept: "application/json",
    },
  });
  if (!res.ok) throw new Error(`Birdeye trending ${res.status}`);
  const data = await res.json();
  const items = unwrapListPayload(data, ["tokens", "items"]);

  return items
    .map((item, index) => {
      const mint = normalizeSignalMint(
        item?.address ||
        item?.mint ||
        item?.tokenAddress ||
        item?.token_address,
      );
      if (!mint) return null;
      return {
        mint,
        source: "birdeye_trending",
        rank: Number(item?.rank ?? index + 1),
        score: Number(item?.liquidity ?? item?.volume24hUSD ?? item?.volume24h ?? item?.volume_24h ?? 0) || 0,
      };
    })
    .filter(Boolean);
}

async function fetchDexScreenerBoostSignals(sourceConfig) {
  if (!sourceConfig.dexscreenerBoostsEnabled || sourceConfig.dexscreenerBoostsLimit <= 0) return [];

  const res = await fetch(DEXSCREENER_BOOSTS_URL, {
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw new Error(`DexScreener boosts ${res.status}`);
  const data = await res.json();
  const items = unwrapListPayload(data, ["boosts", "pairs", "tokens"]);

  return items
    .filter((item) => String(item?.chainId || item?.chain || "").toLowerCase() === "solana")
    .slice(0, sourceConfig.dexscreenerBoostsLimit)
    .map((item, index) => {
      const mint = normalizeSignalMint(item?.tokenAddress || item?.baseToken?.address || item?.address);
      if (!mint) return null;
      return {
        mint,
        source: "dexscreener_boosts",
        rank: index + 1,
        score: Number(item?.amount ?? item?.totalAmount ?? 0) || 0,
      };
    })
    .filter(Boolean);
}

async function fetchMeteoraPoolsForExternalSignal(signal, sourceConfig) {
  const filter = `tvl>${sourceConfig.externalPoolMinTvl}`;
  const url = `${DLMM_DATAPI_BASE}/pools?query=${encodeURIComponent(signal.mint)}` +
    `&sort_by=${encodeURIComponent("tvl:desc")}` +
    `&filter_by=${encodeURIComponent(filter)}`;

  const res = await fetch(url);
  if (!res.ok) throw new Error(`external pool resolve ${res.status}`);
  const data = await res.json();
  const pools = Array.isArray(data?.data) ? data.data : [];

  return pools
    .map((pool) => ({
      ...pool,
      pool_address: pool?.pool_address || pool?.address || pool?.poolAddress,
    }))
    .filter((pool) => pool?.pool_address && (
      pool?.token_x?.address === signal.mint ||
      pool?.token_y?.address === signal.mint
    ))
    .slice(0, 2)
    .map((pool) => ({
      ...pool,
      external_signal: true,
      external_sources: mergeUniqueStrings(pool.external_sources, [signal.source]),
      external_source_rank: signal.rank || null,
      external_source_score: signal.score || 0,
    }));
}

async function fetchExternalSourcePools(timeframe) {
  const sourceConfig = getScreeningSourceConfig();
  logScreeningSourceSnapshot(sourceConfig);
  const disabled = sourceConfig.mode === "off" || sourceConfig.mode === false || sourceConfig.resolveLimit <= 0;
  if (disabled) return { pools: [], stats: { external_signals: 0, external_pools: 0 } };

  const settled = await Promise.allSettled([
    fetchBirdeyeTrendingSignals(sourceConfig),
    fetchDexScreenerBoostSignals(sourceConfig),
  ]);

  const signals = [];
  for (const result of settled) {
    if (result.status === "fulfilled") {
      signals.push(...result.value);
    } else {
      log("screening", `External source fetch failed: ${result.reason?.message || result.reason}`);
    }
  }

  const byMint = new Map();
  for (const signal of signals) {
    const existing = byMint.get(signal.mint);
    if (!existing) {
      byMint.set(signal.mint, {
        ...signal,
        sources: [signal.source],
      });
      continue;
    }
    existing.rank = Math.min(Number(existing.rank || Number.MAX_SAFE_INTEGER), Number(signal.rank || Number.MAX_SAFE_INTEGER));
    existing.score = Math.max(Number(existing.score || 0), Number(signal.score || 0));
    existing.source = existing.source || signal.source;
    existing.sources = mergeUniqueStrings(existing.sources, [signal.source]);
  }

  const uniqueSignals = Array.from(byMint.values())
    .sort((a, b) => Number(a.rank || 9999) - Number(b.rank || 9999))
    .slice(0, sourceConfig.resolveLimit);

  if (uniqueSignals.length === 0) {
    return { pools: [], stats: { external_signals: 0, external_pools: 0 } };
  }

  const resolved = await mapLimit(uniqueSignals, 3, async (signal) => {
    const pools = await fetchMeteoraPoolsForExternalSignal(signal, sourceConfig);
    return pools.map((pool) => ({
      ...pool,
      external_sources: mergeUniqueStrings(pool.external_sources, signal.sources),
    }));
  });
  const pools = mergePoolCandidateMaps([], resolved.flat());

  if (pools.length > 0) {
    await refreshExternalSourcePools(pools, timeframe);
    log("screening", `External screening sources merged: signals=${uniqueSignals.length}, meteora_pools=${pools.length}`);
  }

  return {
    pools,
    stats: {
      external_signals: uniqueSignals.length,
      external_pools: pools.length,
    },
  };
}

async function enrichDiscordSignalLaunchpads(rawPools) {
  const missing = rawPools.filter((pool) =>
    pool?.discord_signal &&
    !getPoolLaunchpad(pool) &&
    getPoolBaseMint(pool)
  );
  if (missing.length === 0) return;

  const uniqueMints = [...new Set(missing.map(getPoolBaseMint).filter(Boolean))];
  const results = await Promise.allSettled(
    uniqueMints.map(async (mint) => {
      const assets = await searchAssetsBySymbol(mint);
      const asset = assets.find((item) => item?.id === mint) || assets[0] || null;
      return { mint, asset };
    })
  );

  const byMint = new Map();
  for (const result of results) {
    if (result.status !== "fulfilled") continue;
    const launchpad = result.value.asset?.launchpad || result.value.asset?.launchpadPlatform || null;
    if (!launchpad) continue;
    byMint.set(result.value.mint, {
      launchpad,
      dev: result.value.asset?.dev || null,
      holderCount: numeric(result.value.asset?.holderCount),
      organicScore: numeric(result.value.asset?.organicScore),
      marketCap: numeric(result.value.asset?.mcap ?? result.value.asset?.fdv),
      createdAt: result.value.asset?.createdAt ? Date.parse(result.value.asset.createdAt) : null,
    });
  }

  for (const pool of missing) {
    const mint = getPoolBaseMint(pool);
    const asset = byMint.get(mint);
    if (!asset) continue;
    pool.token_x ||= {};
    pool.token_x.launchpad = asset.launchpad;
    pool.base_token_launchpad = asset.launchpad;
    if (asset.dev && !pool.token_x.dev) pool.token_x.dev = asset.dev;
    if (asset.holderCount != null && pool.base_token_holders == null) pool.base_token_holders = asset.holderCount;
    if (asset.organicScore != null && pool.token_x.organic_score == null) pool.token_x.organic_score = asset.organicScore;
    if (asset.marketCap != null && pool.token_x.market_cap == null) pool.token_x.market_cap = asset.marketCap;
    if (asset.createdAt != null && pool.token_x.created_at == null) pool.token_x.created_at = asset.createdAt;
    log("screening", `Discord signal launchpad enriched from Jupiter: ${pool.name || mint} — ${asset.launchpad}`);
  }
}

async function findRivalPool(mint) {
  const url = `https://dlmm.datapi.meteora.ag/pools?query=${encodeURIComponent(mint)}&sort_by=${encodeURIComponent("tvl:desc")}&filter_by=${encodeURIComponent(`tvl>${PVP_MIN_ACTIVE_TVL}`)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`rival pool search ${res.status}`);
  const data = await res.json();
  const pools = Array.isArray(data?.data) ? data.data : [];
  return pools.find((pool) => pool?.token_x?.address === mint || pool?.token_y?.address === mint) || null;
}

function normalizePct(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return n > 0 && n <= 1 ? n * 100 : n;
}

async function fetchTokenAuditConcentration(mint) {
  if (!mint) return null;
  const res = await fetch(`${DATAPI_JUP}/assets/search?query=${encodeURIComponent(mint)}`);
  if (!res.ok) throw new Error(`assets/search ${res.status}`);
  const data = await res.json();
  const token = (Array.isArray(data) ? data : [data]).find((item) => item?.id === mint) || data?.[0] || null;
  if (!token) return null;
  return {
    top10Pct: normalizePct(token?.audit?.topHoldersPercentage),
    botHoldersPct: normalizePct(token?.audit?.botHoldersPercentage),
    holders: numeric(token?.holderCount),
    organicScore: numeric(token?.organicScore),
  };
}

async function applyTokenAuditConcentrationGuard(eligible, filteredOut, stats) {
  const maxTop10Pct = numeric(config.screening.maxTop10Pct);
  const maxBotHoldersPct = numeric(config.screening.maxBotHoldersPct);
  const strictMissing = Boolean(config.screening.migratedPumpfunMode);
  if (
    (maxTop10Pct == null || maxTop10Pct <= 0) &&
    (maxBotHoldersPct == null || maxBotHoldersPct <= 0)
  ) {
    return eligible;
  }

  const results = await mapLimit(eligible, 3, async (pool) => {
    const mint = pool.base?.mint;
    try {
      const audit = await fetchTokenAuditConcentration(mint);
      pool.token_audit = {
        ...(pool.token_audit || {}),
        top10_pct: audit?.top10Pct ?? null,
        bot_holders_pct: audit?.botHoldersPct ?? null,
      };
      if (audit?.holders != null && pool.holders == null) pool.holders = audit.holders;
      if (audit?.organicScore != null && pool.organic_score == null) pool.organic_score = Math.round(audit.organicScore);

      if (maxTop10Pct != null && maxTop10Pct > 0) {
        if (audit?.top10Pct == null) {
          if (strictMissing) return { pool, pass: false, reason: "top10 concentration unavailable for migrated Pump.fun mode" };
        } else if (audit.top10Pct > maxTop10Pct) {
          return { pool, pass: false, reason: `top10 concentration ${audit.top10Pct.toFixed(2)}% above maxTop10Pct ${maxTop10Pct}%` };
        }
      }

      if (maxBotHoldersPct != null && maxBotHoldersPct > 0) {
        if (audit?.botHoldersPct != null && audit.botHoldersPct > maxBotHoldersPct) {
          return { pool, pass: false, reason: `bot holders ${audit.botHoldersPct.toFixed(2)}% above maxBotHoldersPct ${maxBotHoldersPct}%` };
        }
      }

      return { pool, pass: true };
    } catch (error) {
      if (strictMissing) return { pool, pass: false, reason: `token audit unavailable: ${error.message}` };
      log("screening_warn", `Token audit concentration unavailable for ${mint?.slice(0, 8) || "unknown"}: ${error.message}`);
      return { pool, pass: true };
    }
  });

  const passed = [];
  for (const result of results) {
    if (result.pass) {
      passed.push(result.pool);
      continue;
    }
    pushFilteredReason(filteredOut, result.pool, result.reason);
    log("screening", `Token audit filtered ${result.pool.name || result.pool.pool}: ${result.reason}`);
    incrementCounter(stats, "concentration_rejected");
  }
  return passed;
}

async function enrichPvpRisk(pools) {
  const shortlist = [...pools]
    .sort((a, b) => scoreCandidate(b) - scoreCandidate(a))
    .slice(0, PVP_SHORTLIST_LIMIT);

  if (shortlist.length === 0) return;

  const symbolCache = new Map();

  await Promise.all(shortlist.map(async (pool) => {
    const symbol = normalizeSymbol(pool.base?.symbol);
    const ownMint = pool.base?.mint;
    if (!symbol || !ownMint) return;

    let assets = symbolCache.get(symbol);
    if (!assets) {
      assets = await searchAssetsBySymbol(symbol).catch(() => []);
      symbolCache.set(symbol, assets);
    }

    const rivalAssets = assets
      .filter((asset) => normalizeSymbol(asset?.symbol) === symbol && asset?.id && asset.id !== ownMint)
      .sort((a, b) => Number(b?.liquidity || 0) - Number(a?.liquidity || 0))
      .slice(0, PVP_RIVAL_LIMIT);

    for (const rival of rivalAssets) {
      const rivalHolders = Number(rival?.holderCount || 0);
      const rivalFees = Number(rival?.fees || 0);
      if (rivalHolders < PVP_MIN_HOLDERS || rivalFees < PVP_MIN_GLOBAL_FEES_SOL) continue;

      const rivalPool = await findRivalPool(rival.id).catch(() => null);
      if (!rivalPool) continue;

      pool.is_pvp = true;
      pool.pvp_risk = "high";
      pool.pvp_symbol = pool.base?.symbol || symbol;
      pool.pvp_rival_name = rival?.name || pool.pvp_symbol;
      pool.pvp_rival_mint = rival.id;
      pool.pvp_rival_pool = rivalPool.address;
      pool.pvp_rival_tvl = round(Number(rivalPool.tvl || 0));
      pool.pvp_rival_holders = rivalHolders;
      pool.pvp_rival_fees = Number(rivalFees.toFixed(2));
      log("screening", `PVP guard: ${pool.name} has active rival ${pool.pvp_rival_name} (${rival.id.slice(0, 8)})`);
      break;
    }
  }));
}



/**
 * Refresh live metrics for discord-only signal pools.
 * Their discovery_pool is a snapshot from when the signal was captured — volume/volatility/fee
 * can be 0 even if the pool is active right now. We overwrite with fresh data from the
 * pool discovery API so filtering uses current numbers, not stale ones.
 */
async function refreshPoolsWithLiveData(pools, timeframe, label) {
  if (!pools.length) return;
  const FIELDS = ["volume", "fee", "active_tvl", "tvl", "volatility", "fee_active_tvl_ratio"];
  const results = await Promise.allSettled(
    pools.map((pool) =>
      fetchPoolDiscoveryDetail({ poolAddress: pool.pool_address, timeframe })
        .then((fresh) => ({ pool, fresh }))
    )
  );
  for (const result of results) {
    if (result.status !== "fulfilled" || !result.value.fresh) continue;
    const { pool, fresh } = result.value;
    for (const field of FIELDS) {
      const val = numeric(fresh[field]);
      if (val != null) pool[field] = val;
    }
    log("screening", `${label} refreshed live data: ${pool.name || pool.pool_address} - vol=${pool.volume?.toFixed(0)} fee=${pool.fee?.toFixed(2)}`);
  }
}

/**
 * Fetch pools from the Meteora Pool Discovery API.
 * Returns condensed data optimized for LLM consumption (saves tokens).
 */
export async function discoverPools({
  page_size = 50,
} = {}) {
  const s = config.screening;
  logScreeningFilterSnapshot(s);
  const filters = [
    "base_token_has_critical_warnings=false",
    "quote_token_has_critical_warnings=false",
    s.excludeHighSupplyConcentration ? "base_token_has_high_supply_concentration=false" : null,
    "base_token_has_high_single_ownership=false",
    "pool_type=dlmm",
    `base_token_market_cap>=${s.minMcap}`,
    `base_token_market_cap<=${s.maxMcap}`,
    `base_token_holders>=${s.minHolders}`,
    `volume>=${s.minVolume}`,
    `tvl>=${s.minTvl}`,
    s.maxTvl != null ? `tvl<=${s.maxTvl}` : null,
    `dlmm_bin_step>=${s.minBinStep}`,
    `dlmm_bin_step<=${s.maxBinStep}`,
    `fee_active_tvl_ratio>=${s.minFeeActiveTvlRatio}`,
    `base_token_organic_score>=${s.minOrganic}`,
    `quote_token_organic_score>=${s.minQuoteOrganic}`,
    s.minTokenAgeHours != null ? `base_token_created_at<=${Date.now() - s.minTokenAgeHours * 3_600_000}` : null,
    s.maxTokenAgeHours != null ? `base_token_created_at>=${Date.now() - s.maxTokenAgeHours * 3_600_000}` : null,
    s.migratedPumpfunMode ? "base_token_launchpad=[pump.fun]" : null,
    s.migratedPumpfunMode && s.migratedPumpfunMaxMigrationAgeHours != null
      ? `pool_created_at>=${Date.now() - Number(s.migratedPumpfunMaxMigrationAgeHours) * 3_600_000}`
      : null,
    s.migratedPumpfunMode && s.migratedPumpfunMinMigrationAgeMinutes != null && Number(s.migratedPumpfunMinMigrationAgeMinutes) > 0
      ? `pool_created_at<=${Date.now() - Number(s.migratedPumpfunMinMigrationAgeMinutes) * 60_000}`
      : null,
    Array.isArray(s.allowedLaunchpads) && s.allowedLaunchpads.length > 0
      ? `base_token_launchpad=[${s.allowedLaunchpads.join(",")}]`
      : null,
  ].filter(Boolean).join("&&");

  const data = await fetchPoolDiscoveryPage({
    page_size,
    filters,
    timeframe: s.timeframe,
    category: s.category,
  });

  let rawPools = Array.isArray(data.data) ? data.data : [];
  const stats = {
    api_total: Number.isFinite(Number(data.total)) ? Number(data.total) : rawPools.length,
    api_returned: rawPools.length,
    tokens_returned: countUniqueBaseMints(rawPools),
    external_signals: 0,
    external_pools: 0,
    discord_signals: 0,
    discovery_rejected: 0,
    discovery_passed: 0,
    blacklist_rejected: 0,
  };

  const externalSourceMode = config.screeningSources?.externalSourceMode || "merge";
  if (externalSourceMode !== "off") {
    const external = await fetchExternalSourcePools(s.timeframe).catch((error) => {
      log("screening", `External screening source fetch failed: ${error.message}`);
      return { pools: [], stats: { external_signals: 0, external_pools: 0 } };
    });
    stats.external_signals = external.stats.external_signals || 0;
    stats.external_pools = external.stats.external_pools || 0;
    if (externalSourceMode === "only") {
      rawPools = external.pools;
    } else if (external.pools.length > 0) {
      rawPools = mergePoolCandidateMaps(rawPools, external.pools);
    }
  }

  if (config.screening.useDiscordSignals) {
    const signalCandidates = await fetchDiscordSignalCandidates().catch((error) => {
      log("screening", `Discord signal fetch failed: ${error.message}`);
      return [];
    });
    stats.discord_signals = signalCandidates.length;
    const signalPools = signalCandidates
      .map((candidate) => {
        const discoveryPool = candidate.discovery_pool;
        if (!discoveryPool?.pool_address) return null;
        return {
          ...discoveryPool,
          discord_signal: true,
          discord_signal_count: candidate.source_count || 1,
          discord_signal_seen_count: candidate.seen_count || 1,
          discord_signal_first_seen_at: candidate.first_seen_at || null,
          discord_signal_last_seen_at: candidate.last_seen_at || null,
        };
      })
      .filter(Boolean);

    if (config.screening.discordSignalMode === "only") {
      rawPools = signalPools;
      // Refresh all signal pools with live data since discovery_pool is a stale snapshot
      await refreshDiscordOnlyPools(rawPools, s.timeframe);
    } else if (signalPools.length > 0) {
      const byPool = new Map(rawPools.map((pool) => [pool.pool_address, pool]));
      const discordOnlyPools = [];
      for (const signalPool of signalPools) {
        if (byPool.has(signalPool.pool_address)) {
          byPool.set(signalPool.pool_address, {
            ...byPool.get(signalPool.pool_address),
            discord_signal: true,
            discord_signal_count: signalPool.discord_signal_count,
            discord_signal_seen_count: signalPool.discord_signal_seen_count,
            discord_signal_first_seen_at: signalPool.discord_signal_first_seen_at,
            discord_signal_last_seen_at: signalPool.discord_signal_last_seen_at,
          });
        } else {
          byPool.set(signalPool.pool_address, signalPool);
          discordOnlyPools.push(signalPool);
        }
      }
      rawPools = Array.from(byPool.values());
      // Refresh discord-only pools with live data — their discovery_pool is a stale snapshot
      // so volume/volatility/fee may be 0 even when the pool is active right now
      if (discordOnlyPools.length > 0) {
        await refreshDiscordOnlyPools(discordOnlyPools, s.timeframe);
      }
    }
  }

  rawPools = await applyVolatilityTimeframe(rawPools, s.timeframe);
  await enrichDiscordSignalLaunchpads(rawPools);

  const filteredExamples = [];
  const thresholdedRawPools = rawPools.filter((pool) => {
    const reason = getRawPoolScreeningRejectReason(pool, s);
    if (!reason) return true;
    incrementCounter(stats, "discovery_rejected");
    filteredExamples.push({ name: pool.name || pool.pool_address || "unknown pool", reason });
    if (pool.discord_signal) log("screening", `Discord signal filtered: ${pool.name || pool.pool_address} — ${reason}`);
    if (pool.external_signal) {
      log("screening", `External source filtered: ${pool.name || pool.pool_address} (${(pool.external_sources || []).join(",")}) - ${reason}`);
    }
    return false;
  });

  stats.discovery_passed = thresholdedRawPools.length;

  const condensed = thresholdedRawPools.map(condensePool);

  // Hard-filter blacklisted tokens and blocked deployers (what pool discovery already gave us)
  let pools = condensed.filter((p) => {
    if (isBlacklisted(p.base?.mint)) {
      log("blacklist", `Filtered blacklisted token ${p.base?.symbol} (${p.base?.mint?.slice(0, 8)}) in pool ${p.name}`);
      return false;
    }
    if (p.dev && isDevBlocked(p.dev)) {
      log("dev_blocklist", `Filtered blocked deployer ${p.dev?.slice(0, 8)} token ${p.base?.symbol} in pool ${p.name}`);
      return false;
    }
    return true;
  });

  const filtered = condensed.length - pools.length;
  stats.blacklist_rejected += filtered;
  if (filtered > 0) log("blacklist", `Filtered ${filtered} pool(s) with blacklisted tokens/devs`);

  // If pool discovery didn't supply dev field, batch-fetch from Jupiter for any pools
  // where dev is null — but only if the dev blocklist is non-empty (avoid useless calls)
  const blockedDevs = getBlockedDevs();
  if (Object.keys(blockedDevs).length > 0) {
    const missingDev = pools.filter((p) => !p.dev && p.base?.mint);
    if (missingDev.length > 0) {
      const devResults = await Promise.allSettled(
        missingDev.map((p) =>
          fetch(`${DATAPI_JUP}/assets/search?query=${p.base.mint}`)
            .then((r) => r.ok ? r.json() : null)
            .then((d) => {
              const t = Array.isArray(d) ? d[0] : d;
              return { pool: p.pool, dev: t?.dev || null };
            })
            .catch(() => ({ pool: p.pool, dev: null }))
        )
      );
      const devMap = {};
      for (const r of devResults) {
        if (r.status === "fulfilled") devMap[r.value.pool] = r.value.dev;
      }
      const beforeDevFetchFilter = pools.length;
      pools = pools.filter((p) => {
        const dev = devMap[p.pool];
        if (dev) p.dev = dev; // enrich in-place
        if (dev && isDevBlocked(dev)) {
          log("dev_blocklist", `Filtered blocked deployer (jup) ${dev.slice(0, 8)} token ${p.base?.symbol}`);
          return false;
        }
        return true;
      });
      stats.blacklist_rejected += beforeDevFetchFilter - pools.length;
    }
  }

  return {
    total: data.total,
    pools,
    filtered_examples: filteredExamples,
    screening_stats: {
      ...stats,
      candidates_after_discovery: pools.length,
      tokens_after_discovery: countUniqueBaseMints(pools),
    },
  };
}

// ─── Production-Hardened Token Safety Verifier ─────────────────

const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPTo7g1";
const MIN_LP_LOCKED_PCT = parseInt(process.env.MIN_LP_LOCKED_PCT || "50", 10) || 50;
const MAX_RUGCHECK_SCORE = parseInt(process.env.MAX_RUGCHECK_SCORE || "2000", 10) || 2000;
const RUGCHECK_CONCURRENCY = parseInt(process.env.RUGCHECK_CONCURRENCY || "3", 10) || 3;
const TOKEN_SCREENING_CACHE_TTL_MS = parseInt(process.env.TOKEN_SCREENING_CACHE_TTL_MS || "300000", 10) || 300000;

// Dangerous risk keywords from Rugcheck risk array
const RUGCHECK_DANGEROUS_RISKS = [
  "freeze", "mint", "honeypot", "high ownership", "top holder", "rugged",
];

// Quote token whitelist — only allow stable/trusted quote tokens
const DEFAULT_ALLOWED_QUOTE_MINTS = [
  "So11111111111111111111111111111111111111112",   // wSOL
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
];
const ALLOWED_QUOTE_MINTS = new Set(
  process.env.ALLOWED_QUOTE_MINTS
    ? process.env.ALLOWED_QUOTE_MINTS.split(",").map((s) => s.trim()).filter(Boolean)
    : DEFAULT_ALLOWED_QUOTE_MINTS
);

// In-memory screening cache: mintAddress → { result, timestamp }
const _screeningCache = new Map();

/**
 * Normalize authority values to strict JS null or string.
 * Rugcheck and RPC return various representations of "no authority".
 */
function normalizeAuthority(value) {
  if (value === null || value === undefined) return null;
  const str = String(value).trim().toLowerCase();
  if (str === "" || str === "null" || str === "none" || str === "undefined" || str === "0") return null;
  return String(value).trim();
}

function normalizeExtensionName(extension) {
  return String(
    extension?.extension ||
    extension?.extensionType ||
    extension?.type ||
    extension?.name ||
    "",
  ).trim();
}

function extensionPayload(extension) {
  if (!extension || typeof extension !== "object") return {};
  return extension.state || extension.value || extension;
}

function numericExtensionValue(...values) {
  for (const value of values) {
    if (value == null) continue;
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

function isFrozenDefaultState(payload) {
  const state = String(
    payload?.state ||
    payload?.defaultAccountState ||
    payload?.accountState ||
    payload?.defaultState ||
    "",
  ).toLowerCase();
  return state.includes("frozen") || state === "1";
}

function getTransferFeeBasisPoints(payload) {
  const cfg = payload?.transferFeeConfig || payload;
  return Math.max(
    numericExtensionValue(
      cfg?.newerTransferFee?.transferFeeBasisPoints,
      cfg?.newerTransferFee?.basisPoints,
      cfg?.newerTransferFee?.feeBasisPoints,
    ),
    numericExtensionValue(
      cfg?.olderTransferFee?.transferFeeBasisPoints,
      cfg?.olderTransferFee?.basisPoints,
      cfg?.olderTransferFee?.feeBasisPoints,
    ),
    numericExtensionValue(
      cfg?.transferFeeBasisPoints,
      cfg?.basisPoints,
      cfg?.feeBasisPoints,
    ),
  );
}

function getTransferFeeMaximumFee(payload) {
  const cfg = payload?.transferFeeConfig || payload;
  return Math.max(
    numericExtensionValue(
      cfg?.newerTransferFee?.maximumFee,
      cfg?.newerTransferFee?.maxFee,
    ),
    numericExtensionValue(
      cfg?.olderTransferFee?.maximumFee,
      cfg?.olderTransferFee?.maxFee,
    ),
    numericExtensionValue(
      cfg?.maximumFee,
      cfg?.maxFee,
    ),
  );
}

function hasActivePermanentDelegate(payload) {
  return normalizeAuthority(
    payload?.delegate ||
    payload?.permanentDelegate ||
    payload?.authority,
  ) !== null;
}

async function refreshDiscordOnlyPools(pools, timeframe) {
  return refreshPoolsWithLiveData(pools, timeframe, "Discord signal");
}

async function refreshExternalSourcePools(pools, timeframe) {
  return refreshPoolsWithLiveData(pools, timeframe, "External source");
}

/**
 * Token-2022 is compatible with Meteora DLMM, so the right screening posture is
 * extension-aware instead of a blanket reject. We reject extensions that can
 * block exits, skim transfers, or route transfers through arbitrary programs.
 */
function validateTokenExtensions(tokenInfo = {}) {
  const extensions = Array.isArray(tokenInfo.extensions) ? tokenInfo.extensions : [];
  const safeExtensions = [];
  const flaggedExtensions = [];

  for (const extension of extensions) {
    const name = normalizeExtensionName(extension);
    if (!name) continue;
    const normalizedName = name.toLowerCase().replace(/[\s_-]/g, "");
    const payload = extensionPayload(extension);

    if (normalizedName === "permanentdelegate") {
      if (hasActivePermanentDelegate(payload)) {
        return {
          safe: false,
          reason: "Permanent Delegate detected",
          safeExtensions,
          flaggedExtensions,
        };
      }
      safeExtensions.push(`${name} (inactive)`);
      continue;
    }

    if (normalizedName === "transferfeeconfig" || normalizedName === "transferfee") {
      const feeBps = getTransferFeeBasisPoints(payload);
      const maximumFee = getTransferFeeMaximumFee(payload);
      if (feeBps > 0 || maximumFee > 0) {
        return {
          safe: false,
          reason: "Transfer Fee >0 detected",
          safeExtensions,
          flaggedExtensions,
        };
      }
      safeExtensions.push(`${name} (0 bps)`);
      continue;
    }

    if (normalizedName === "transferhook" || normalizedName === "transferhookprogram") {
      return {
        safe: false,
        reason: "Transfer Hook detected",
        safeExtensions,
        flaggedExtensions,
      };
    }

    if (normalizedName === "nontransferable") {
      return {
        safe: false,
        reason: "Non-transferable detected",
        safeExtensions,
        flaggedExtensions,
      };
    }

    if (normalizedName === "defaultaccountstate") {
      if (isFrozenDefaultState(payload)) {
        return {
          safe: false,
          reason: "Default Account State frozen",
          safeExtensions,
          flaggedExtensions,
        };
      }
      safeExtensions.push(`${name} (not frozen)`);
      continue;
    }

    if (normalizedName.includes("confidentialtransfer")) {
      flaggedExtensions.push(name);
      continue;
    }

    if (
      normalizedName.includes("hook") ||
      normalizedName.includes("delegate") ||
      normalizedName.includes("freeze") ||
      normalizedName.includes("lock")
    ) {
      return {
        safe: false,
        reason: `dangerous/hidden extension detected (${name})`,
        safeExtensions,
        flaggedExtensions,
      };
    }

    safeExtensions.push(name);
  }

  return {
    safe: true,
    reason: null,
    safeExtensions,
    flaggedExtensions,
  };
}

/**
 * Concurrency-limited parallel map.
 * Processes items in batches of `limit` to avoid rate-limiting RPC/API calls.
 */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let index = 0;
  async function worker() {
    while (index < items.length) {
      const i = index++;
      results[i] = await fn(items[i], i);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

/**
 * Production-hardened token safety checker.
 *
 * 1. Query Rugcheck API for enrichment (score, risks, LP locks)
 * 2. Query Solana RPC for authoritative authority + Token-2022 extension checks
 * 3. Fail-closed when RPC authority verification fails
 *
 * Returns an object with:
 * - freezeAuthority: string | null (null = safe)
 * - mintAuthority: string | null (null = safe)
 * - lpLockedPct: number (0-100)
 * - hasRugcheckData: boolean
 * - rugcheckScore: number | null
 * - dangerousRisks: string[] (matched risk keywords)
 * - tokenProgram: string ("spl-token", "spl-token-2022", or detected program)
 * - tokenExtensions: string[] safe Token-2022 extensions seen on the mint
 * - flaggedExtensions: string[] non-blocking Token-2022 extensions to surface to the agent
 * - rejectReason: string | null (non-null = should be rejected)
 */
async function checkRugcheckAndRPC(mintAddress) {
  // ─── Check Cache ─────────────────────────────────────────────
  const cached = _screeningCache.get(mintAddress);
  if (cached && (Date.now() - cached.timestamp) < TOKEN_SCREENING_CACHE_TTL_MS) {
    log("screening", `Cache hit for ${mintAddress.slice(0, 8)} (age: ${Math.round((Date.now() - cached.timestamp) / 1000)}s)`);
    return cached.result;
  }

  let freezeAuthority = "unknown";
  let mintAuthority = "unknown";
  let lpLockedPct = 0;
  let hasRugcheckData = false;
  let rugcheckScore = null;
  let dangerousRisks = [];
  let tokenProgram = "unknown";
  let tokenExtensions = [];
  let flaggedExtensions = [];
  let rejectReason = null;

  // ─── Step 1: Rugcheck API (enrichment, non-authoritative) ────
  try {
    const url = `https://api.rugcheck.xyz/v1/tokens/${mintAddress}/report`;
    const headers = {};
    if (process.env.RUGCHECK_API_KEY) {
      headers["X-API-KEY"] = process.env.RUGCHECK_API_KEY;
    }
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
    if (res.ok) {
      const data = await res.json();
      hasRugcheckData = true;

      // Extract authorities from Rugcheck (will be overridden by RPC below)
      freezeAuthority = normalizeAuthority(
        data.token?.freezeAuthority ?? data.freezeAuthority
      ) ?? "unknown";
      mintAuthority = normalizeAuthority(
        data.token?.mintAuthority ?? data.mintAuthority
      ) ?? "unknown";

      // Rugcheck score (lower is safer)
      if (data.score != null && Number.isFinite(Number(data.score))) {
        rugcheckScore = Number(data.score);
      }

      // Scan risk array for dangerous keywords
      if (Array.isArray(data.risks)) {
        for (const risk of data.risks) {
          const riskName = String(risk?.name || risk?.description || risk || "").toLowerCase();
          for (const keyword of RUGCHECK_DANGEROUS_RISKS) {
            if (riskName.includes(keyword)) {
              dangerousRisks.push(riskName);
              break;
            }
          }
        }
      }

      // Extract LP locked percentage
      if (Array.isArray(data.markets)) {
        for (const m of data.markets) {
          const lp = m.lp;
          if (lp) {
            const pct = lp.lpLockedPct ?? lp.lpLocked ?? lp.pct;
            if (pct != null) {
              let numPct = Number(pct);
              if (Number.isFinite(numPct)) {
                // Normalize: if value is 0-1 range, convert to percentage
                if (numPct > 0 && numPct <= 1) numPct = numPct * 100;
                if (numPct > lpLockedPct) lpLockedPct = numPct;
              }
            }
          }
        }
      }

      log("screening", `Rugcheck for ${mintAddress.slice(0, 8)}: score=${rugcheckScore}, freeze=${freezeAuthority}, mint=${mintAuthority}, lpLocked=${lpLockedPct}%, risks=${dangerousRisks.length}`);
    } else {
      log("screening_warn", `Rugcheck API returned ${res.status} for ${mintAddress.slice(0, 8)}`);
    }
  } catch (error) {
    log("screening_warn", `Rugcheck API failed for ${mintAddress.slice(0, 8)}: ${error.message}`);
  }

  // ─── Step 2: Solana RPC (authoritative, fail-closed) ─────────
  try {
    const conn = getConnection();
    const parsedInfo = await conn.getParsedAccountInfo(new PublicKey(mintAddress));
    const data = parsedInfo.value?.data;

    if (!data || !data.parsed) {
      rejectReason = `RPC returned unparseable data for mint ${mintAddress.slice(0, 8)}`;
    } else if (data.program === "spl-token-2022" || data.parsed?.info?.programId === TOKEN_2022_PROGRAM_ID) {
      tokenProgram = "spl-token-2022";
      if (data.parsed?.type !== "mint") {
        rejectReason = `unexpected Token-2022 account type: ${data.parsed?.type || "unknown"}`;
      } else {
        const info = data.parsed.info;
        freezeAuthority = normalizeAuthority(info.freezeAuthority);
        mintAuthority = normalizeAuthority(info.mintAuthority);
        const extensionCheck = validateTokenExtensions(info);
        tokenExtensions = extensionCheck.safeExtensions;
        flaggedExtensions = extensionCheck.flaggedExtensions;

        if (!extensionCheck.safe) {
          rejectReason = `Token-2022 rejected: ${extensionCheck.reason}`;
          log("screening", `Token-2022 rejected: ${extensionCheck.reason}`);
        } else {
          const extensionLabel = tokenExtensions.length > 0 ? tokenExtensions.join(", ") : "no extensions";
          const flagLabel = flaggedExtensions.length > 0 ? `; flagged=${flaggedExtensions.join(", ")}` : "";
          log("screening", `Token-2022 detected with safe extensions (${extensionLabel}) -> Accepted${flagLabel}`);
        }
        log("screening", `RPC verified ${mintAddress.slice(0, 8)}: freeze=${freezeAuthority}, mint=${mintAuthority}, program=${tokenProgram}`);
      }
    } else if (data.program === "spl-token" && data.parsed?.type === "mint") {
      tokenProgram = "spl-token";
      const info = data.parsed.info;
      freezeAuthority = normalizeAuthority(info.freezeAuthority);
      mintAuthority = normalizeAuthority(info.mintAuthority);
      log("screening", `RPC verified ${mintAddress.slice(0, 8)}: freeze=${freezeAuthority}, mint=${mintAuthority}, program=${tokenProgram}`);
    } else {
      rejectReason = `unexpected token program: ${data.program || "unknown"}`;
    }
  } catch (e) {
    // Fail-closed: if we can't verify via RPC, reject
    rejectReason = `RPC authority check failed: ${e.message}`;
    log("screening_warn", `RPC authority check failed for ${mintAddress.slice(0, 8)}: ${e.message}`);
  }

  // ─── Step 3: Apply rejection rules ───────────────────────────
  if (!rejectReason) {
    if (freezeAuthority !== null && freezeAuthority !== "unknown") {
      rejectReason = `freezeAuthority enabled (${freezeAuthority})`;
    } else if (mintAuthority !== null && mintAuthority !== "unknown") {
      rejectReason = `mintAuthority enabled (${mintAuthority})`;
    } else if (freezeAuthority === "unknown" || mintAuthority === "unknown") {
      rejectReason = `authority status unverified (freeze=${freezeAuthority}, mint=${mintAuthority})`;
    } else if (hasRugcheckData) {
      if (rugcheckScore != null && rugcheckScore > MAX_RUGCHECK_SCORE) {
        rejectReason = `rugcheck score ${rugcheckScore} exceeds max ${MAX_RUGCHECK_SCORE}`;
      } else if (dangerousRisks.length > 0) {
        rejectReason = `dangerous rugcheck risks: ${dangerousRisks.join(", ")}`;
      } else if (lpLockedPct < MIN_LP_LOCKED_PCT) {
        rejectReason = `LP locked ${lpLockedPct.toFixed(1)}% below min ${MIN_LP_LOCKED_PCT}%`;
      } else if (lpLockedPct < 80) {
        // Condition: if LP locked is low (under 80%), require rugcheckScore <= 500
        const maxScoreForLowLp = 500;
        if (rugcheckScore != null && rugcheckScore > maxScoreForLowLp) {
          rejectReason = `LP locked is low (${lpLockedPct.toFixed(1)}%) and rugcheck score ${rugcheckScore} exceeds ${maxScoreForLowLp}`;
        }
      }
    }
  }

  const result = {
    freezeAuthority,
    mintAuthority,
    lpLockedPct,
    hasRugcheckData,
    rugcheckScore,
    dangerousRisks,
    tokenProgram,
    tokenExtensions,
    flaggedExtensions,
    rejectReason,
  };

  // Cache the result
  _screeningCache.set(mintAddress, { result, timestamp: Date.now() });

  return result;
}

/**
 * Returns eligible pools for the agent to evaluate and pick from.
 * Hard filters applied in code, agent decides which to deploy into.
 */
export async function getTopCandidates({ limit = 10 } = {}) {
  const { config } = await import("../config.js");
  const discovery = await discoverPools({ page_size: 50 });
  const { pools } = discovery;
  const filteredOut = Array.isArray(discovery.filtered_examples) ? [...discovery.filtered_examples] : [];

  if (pools.length === 0) {
    const stats = {
      ...(discovery.screening_stats || {}),
      discovery_input: 0,
      bot_basic_rejected: 0,
      bot_basic_passed: 0,
      shortlist_trimmed: 0,
      pvp_rejected: 0,
      dev_rejected: 0,
      indicator_rejected: 0,
      quote_rejected: 0,
      concentration_rejected: 0,
      safety_rejected: 0,
      rebound_triggered: 0,
      rebound_rejected: 0,
      final_candidates: 0,
      final_tokens: 0,
    };
    log("screening_summary", `Scan funnel | ${formatScanStats(stats)} | final_tokens=0`);
    try {
      auditScreeningResult({
        source: "getTopCandidates",
        stats,
        candidates: [],
        filteredExamples: filteredOut,
      });
    } catch (error) {
      log("audit_warn", `Screening audit failed: ${error.message}`);
    }
    return {
      candidates: [],
      total_eligible: 0,
      total_screened: 0,
      filtered_examples: filteredOut.slice(0, 3),
      screening_stats: stats,
    };
  }

  // Exclude pools where the wallet already has an open position
  const { getMyPositions } = await import("./dlmm.js");
  const { positions } = await getMyPositions();
  const occupiedPools = new Set(positions.map((p) => p.pool));
  const occupiedMints = new Set(positions.map((p) => p.base_mint).filter(Boolean));
  const minTvl = Number(config.screening.minTvl ?? 0);
  const maxTvl = config.screening.maxTvl == null ? null : Number(config.screening.maxTvl);
  const minFeeActiveTvlRatio = Number(config.screening.minFeeActiveTvlRatio ?? 0);
  const stats = {
    ...(discovery.screening_stats || {}),
    discovery_input: pools.length,
    bot_basic_rejected: 0,
    bot_basic_passed: 0,
    shortlist_trimmed: 0,
    pvp_rejected: 0,
    dev_rejected: 0,
    indicator_rejected: 0,
    quote_rejected: 0,
    concentration_rejected: 0,
    safety_rejected: 0,
    rebound_triggered: 0,
    rebound_rejected: 0,
    final_candidates: 0,
  };

  const preSortedEligible = pools
    .filter((p) => {
      const tvl = Number(p.tvl ?? p.active_tvl ?? 0);
      if (Number.isFinite(minTvl) && minTvl > 0 && tvl < minTvl) {
        pushFilteredReason(filteredOut, p, `TVL $${tvl} below minTvl $${minTvl}`);
        return false;
      }
      if (Number.isFinite(maxTvl) && maxTvl > 0 && tvl > maxTvl) {
        pushFilteredReason(filteredOut, p, `TVL $${tvl} above maxTvl $${maxTvl}`);
        return false;
      }
      const feeActiveTvlRatio = Number(p.fee_active_tvl_ratio);
      if (Number.isFinite(minFeeActiveTvlRatio) && minFeeActiveTvlRatio > 0 && (!Number.isFinite(feeActiveTvlRatio) || feeActiveTvlRatio < minFeeActiveTvlRatio)) {
        pushFilteredReason(filteredOut, p, `fee/active-TVL ${Number.isFinite(feeActiveTvlRatio) ? feeActiveTvlRatio : "unknown"} below minFeeActiveTvlRatio ${minFeeActiveTvlRatio}`);
        return false;
      }
      if (!isUsableVolatility(p.volatility)) {
        pushFilteredReason(filteredOut, p, `volatility ${p.volatility ?? "unknown"} is unusable`);
        return false;
      }
      if (occupiedPools.has(p.pool)) {
        pushFilteredReason(filteredOut, p, "already have an open position in this pool");
        return false;
      }
      if (occupiedMints.has(p.base?.mint)) {
        pushFilteredReason(filteredOut, p, "already holding this base token in another pool");
        return false;
      }
      if (isPoolOnCooldown(p.pool)) {
        log("screening", `Filtered cooldown pool ${p.name} (${p.pool.slice(0, 8)})`);
        pushFilteredReason(filteredOut, p, "pool cooldown active");
        return false;
      }
      if (isBaseMintOnCooldown(p.base?.mint)) {
        log("screening", `Filtered cooldown token ${p.base?.symbol} (${p.base?.mint?.slice(0, 8)})`);
        pushFilteredReason(filteredOut, p, "token cooldown active");
        return false;
      }
      return true;
    })
    .sort((a, b) => scoreCandidate(b) - scoreCandidate(a));
  stats.bot_basic_rejected = pools.length - preSortedEligible.length;
  stats.bot_basic_passed = preSortedEligible.length;
  stats.shortlist_trimmed = Math.max(0, preSortedEligible.length - limit);

  const eligible = preSortedEligible.slice(0, limit);

  await enrichReboundTimeframes(eligible);
  if (config.specialModes?.rebound?.enabled && eligible.length > 0) {
    for (const pool of eligible) {
      const reboundSignal = shouldTriggerReboundMode(pool);
      pool.rebound_signal = reboundSignal;
      if (reboundSignal.triggered) {
        pool.special_mode = "rebound";
        pool.rebound_deploy_hint = reboundSignal.deployHint;
        stats.rebound_triggered += 1;
        log("rebound", `TRIGGER ${pool.name || pool.pool}: ${reboundSignal.reason}`);
      } else {
        stats.rebound_rejected += 1;
        log("rebound", `No trigger ${pool.name || pool.pool}: ${reboundSignal.reason}`);
      }
    }
  }

  if (config.screening.avoidPvpSymbols && eligible.length > 0) {
    await enrichPvpRisk(eligible);
    if (config.screening.blockPvpSymbols) {
      const before = eligible.length;
      const pvpRemoved = eligible.filter((p) => p.is_pvp);
      pvpRemoved.forEach((p) => pushFilteredReason(filteredOut, p, "PVP hard filter"));
      eligible.splice(0, eligible.length, ...eligible.filter((p) => !p.is_pvp));
      if (eligible.length < before) {
        const rejected = before - eligible.length;
        stats.pvp_rejected += rejected;
        log("screening", `PVP hard filter removed ${rejected} pool(s)`);
      }
    }
  }

  // Dev blocklist check — filter pools whose creator is on the blocklist
  if (eligible.length > 0) {
    const before = eligible.length;
    const filtered = eligible.filter((p) => {
      if (p.dev && isDevBlocked(p.dev)) {
        log("dev_blocklist", `Filtered blocked deployer ${p.dev.slice(0, 8)} token ${p.base?.symbol}`);
        pushFilteredReason(filteredOut, p, "blocked deployer");
        return false;
      }
      return true;
    });
    eligible.splice(0, eligible.length, ...filtered);
    if (eligible.length < before) {
      const rejected = before - eligible.length;
      stats.dev_rejected += rejected;
      log("dev_blocklist", `Filtered ${rejected} pool(s) via dev blocklist`);
    }
  }

  if (config.indicators.enabled && eligible.length > 0) {
    const confirmations = await Promise.all(
      eligible.map(async (pool) => {
        try {
          const confirmation = await confirmIndicatorPreset({
            mint: pool.base?.mint,
            side: "entry",
          });
          return { pool: pool.pool, confirmation };
        } catch (error) {
          return {
            pool: pool.pool,
            confirmation: {
              enabled: true,
              confirmed: true,
              skipped: true,
              reason: `Indicator confirmation unavailable: ${error.message}`,
              intervals: [],
            },
          };
        }
      }),
    );
    const confirmationByPool = new Map(confirmations.map((entry) => [entry.pool, entry.confirmation]));
    const before = eligible.length;
    const confirmedEligible = eligible.filter((pool) => {
      const confirmation = confirmationByPool.get(pool.pool);
      pool.indicator_confirmation = confirmation || null;
      if (!confirmation || confirmation.confirmed) return true;
      pushFilteredReason(filteredOut, pool, `indicator reject: ${confirmation.reason}`);
      log("screening", `Indicator rejected ${pool.name} (${pool.pool.slice(0, 8)}): ${confirmation.reason}`);
      return false;
    });
    eligible.splice(0, eligible.length, ...confirmedEligible);
    if (eligible.length < before) {
      const rejected = before - eligible.length;
      stats.indicator_rejected += rejected;
      log("screening", `Indicator confirmation removed ${rejected} candidate(s)`);
    }
  }

  // ─── Quote Token Whitelist ──────────────────────────────────
  if (eligible.length > 0) {
    const before = eligible.length;
    const quoteFiltered = eligible.filter((pool) => {
      const quoteMint = pool.quote?.mint;
      if (!quoteMint) return true; // no quote mint info → allow (discovery already filtered)
      if (ALLOWED_QUOTE_MINTS.has(quoteMint)) return true;
      log("screening", `Filtered ${pool.name} — quote mint ${quoteMint.slice(0, 8)}… not in whitelist`);
      pushFilteredReason(filteredOut, pool, `quote token ${pool.quote?.symbol || quoteMint.slice(0, 8)} not whitelisted`);
      return false;
    });
    eligible.splice(0, eligible.length, ...quoteFiltered);
    if (eligible.length < before) {
      const rejected = before - eligible.length;
      stats.quote_rejected += rejected;
      log("screening", `Quote mint whitelist removed ${rejected} candidate(s)`);
    }
  }

  // ─── Empty Mint Reject + Rugcheck/RPC Safety (Concurrent) ──
  if (eligible.length > 0) {
    const before = eligible.length;
    const concentrationEligible = await applyTokenAuditConcentrationGuard(eligible, filteredOut, stats);
    eligible.splice(0, eligible.length, ...concentrationEligible);
    if (eligible.length < before) {
      log("screening", `Token concentration guard removed ${before - eligible.length} candidate(s)`);
    }
  }

  if (eligible.length > 0) {
    const before = eligible.length;

    const results = await mapLimit(eligible, RUGCHECK_CONCURRENCY, async (pool) => {
      const mintAddress = pool.base?.mint;
      if (!mintAddress) {
        pushFilteredReason(filteredOut, pool, "missing base mint address");
        return { pool, pass: false, reason: "missing base mint" };
      }

      try {
        const check = await checkRugcheckAndRPC(mintAddress);
        if (check.rejectReason) {
          log("screening", `Filtered ${pool.name} (${mintAddress.slice(0, 8)}) — ${check.rejectReason}`);
          pushFilteredReason(filteredOut, pool, check.rejectReason);
          return { pool, pass: false, reason: check.rejectReason };
        }
        // Attach safety metadata to pool for LLM context
        pool.safety = {
          rugcheckScore: check.rugcheckScore,
          lpLockedPct: check.lpLockedPct,
          tokenProgram: check.tokenProgram,
          tokenExtensions: check.tokenExtensions || [],
          flaggedExtensions: check.flaggedExtensions || [],
          lowLpLocked: check.hasRugcheckData && check.lpLockedPct < 80,
          rugcheckUnreachable: !check.hasRugcheckData,
        };
        return { pool, pass: true };
      } catch (err) {
        // Fail-closed: if the checker itself throws, reject
        log("screening_warn", `Safety check crashed for ${pool.name}: ${err.message}`);
        pushFilteredReason(filteredOut, pool, `safety check error: ${err.message}`);
        return { pool, pass: false, reason: err.message };
      }
    });

    const verifiedEligible = results.filter((r) => r.pass).map((r) => {
      const pool = r.pool;
      let score = scoreCandidate(pool);
      if (pool.safety?.rugcheckUnreachable) {
        score *= 0.5;
      }
      pool.finalScore = score;
      return pool;
    });
    verifiedEligible.sort((a, b) => b.finalScore - a.finalScore);

    eligible.splice(0, eligible.length, ...verifiedEligible);
    if (eligible.length < before) {
      const rejected = before - eligible.length;
      stats.safety_rejected += rejected;
      log("screening", `Rugcheck/RPC safety filters removed ${rejected} candidate(s)`);
    }
  }

  stats.final_candidates = eligible.length;
  stats.final_tokens = countUniqueBaseMints(eligible);
  log("screening_summary", `Scan funnel | ${formatScanStats(stats)} | final_tokens=${stats.final_tokens}`);
  try {
    auditScreeningResult({
      source: "getTopCandidates",
      stats,
      candidates: eligible,
      filteredExamples: filteredOut,
    });
  } catch (error) {
    log("audit_warn", `Screening audit failed: ${error.message}`);
  }

  return {
    candidates: eligible,
    total_eligible: eligible.length,
    total_screened: pools.length,
    filtered_examples: filteredOut.slice(0, 3),
    screening_stats: stats,
  };
}

/**
 * Get full raw details for a specific pool.
 * Fetches top 50 pools from discovery API and finds the matching address.
 * Returns the full unfiltered API object (all fields, not condensed).
 */
export async function getPoolDetail({ pool_address, timeframe = "5m" }) {
  const pool = await fetchPoolDiscoveryDetail({ poolAddress: pool_address, timeframe });

  if (!pool) {
    throw new Error(`Pool ${pool_address} not found`);
  }

  return pool;
}

/**
 * Condense a pool object for LLM consumption.
 * Raw API returns ~100+ fields per pool. The LLM only needs ~20.
 */
function condensePool(p) {
  const migration = getMigrationCreatedAt(p, config.screening);
  return {
    pool: p.pool_address,
    name: p.name,
    base: {
      symbol: p.token_x?.symbol,
      mint: p.token_x?.address,
      organic: Math.round(p.token_x?.organic_score || 0),
      warnings: p.token_x?.warnings?.length || 0,
    },
    quote: {
      symbol: p.token_y?.symbol,
      mint: p.token_y?.address,
    },
    pool_type: p.pool_type,
    bin_step: p.dlmm_params?.bin_step || null,
    fee_pct: p.fee_pct,

    // Core metrics (the numbers that matter)
    tvl: round(p.tvl),
    active_tvl: round(p.active_tvl),
    fee_window: round(p.fee),
    volume_window: round(p.volume),
    fee_active_tvl_ratio: p.fee_active_tvl_ratio != null ? fix(p.fee_active_tvl_ratio, 4) : null,
    volatility: fix(p.volatility, 4),
    volatility_timeframe: p.volatility_timeframe || getVolatilityTimeframe(config.screening.timeframe),

    // Per-timeframe breakdown (populated when sourceTimeframe !== volatilityTimeframe)
    ...(p.volatility_timeframe && p.volatility_timeframe !== config.screening.timeframe ? {
      [`volume_${config.screening.timeframe}`]: round(p[`volume_${config.screening.timeframe}`] ?? null),
      [`volume_${p.volatility_timeframe}`]: round(p[`volume_${p.volatility_timeframe}`] ?? null),
      [`volatility_${config.screening.timeframe}`]: fix(p[`volatility_${config.screening.timeframe}`] ?? null, 4),
      [`volatility_${p.volatility_timeframe}`]: fix(p[`volatility_${p.volatility_timeframe}`] ?? null, 4),
    } : {}),

    // Token health
    holders: p.base_token_holders,
    mcap: round(p.token_x?.market_cap),
    organic_score: Math.round(p.token_x?.organic_score || 0),
    token_age_hours: p.token_x?.created_at
      ? Math.floor((Date.now() - p.token_x.created_at) / 3_600_000)
      : null,
    migration_age_hours: migration.createdAt != null
      ? fix((Date.now() - migration.createdAt) / 3_600_000, 2)
      : null,
    migration_age_source: migration.source,
    migration_age_confidence: migration.confidence,
    dev: p.token_x?.dev || null,
    launchpad: getPoolLaunchpad(p),

    // Position health
    active_positions: p.active_positions,
    active_pct: fix(p.active_positions_pct, 1),
    open_positions: p.open_positions,
    discord_signal: Boolean(p.discord_signal),
    discord_signal_count: p.discord_signal_count || 0,
    discord_signal_seen_count: p.discord_signal_seen_count || 0,
    discord_signal_last_seen_at: p.discord_signal_last_seen_at || null,
    external_signal: Boolean(p.external_signal),
    external_sources: Array.isArray(p.external_sources) ? p.external_sources : [],
    external_source_rank: p.external_source_rank || null,
    external_source_score: p.external_source_score || 0,

    // Price action
    price: p.pool_price,
    price_change_pct: fix(p.pool_price_change_pct, 1),
    price_trend: p.price_trend,
    min_price: p.min_price,
    max_price: p.max_price,

    // Activity trends
    volume_change_pct: fix(p.volume_change_pct, 1),
    fee_change_pct: fix(p.fee_change_pct, 1),
    swap_count: p.swap_count,
    unique_traders: p.unique_traders,
  };
}

function round(n) {
  return n != null ? Math.round(n) : null;
}

function fix(n, decimals) {
  const value = Number(n);
  return Number.isFinite(value) ? Number(value.toFixed(decimals)) : null;
}

function pushFilteredReason(list, pool, reason) {
  if (!list || !pool) return;
  list.push({
    name: pool.name || `${pool.base?.symbol || "?"}-${pool.quote?.symbol || "?"}`,
    reason,
  });
}
