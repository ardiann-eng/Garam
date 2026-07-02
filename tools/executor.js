import { discoverPools, getPoolDetail, getTopCandidates } from "./screening.js";
import {
  getActiveBin,
  deployPosition,
  deployDualSided,
  deployReboundPosition,
  getMyPositions,
  getWalletPositions,
  getPositionPnl,
  claimFees,
  closePosition,
  searchPools,
} from "./dlmm.js";
import { getWalletBalances, swapToken } from "./wallet.js";
import { studyTopLPers } from "./study.js";
import { addLesson, clearAllLessons, clearPerformance, removeLessonsByKeyword, getPerformanceHistory, pinLesson, unpinLesson, listLessons } from "../lessons.js";
import { setPositionInstruction, getPaperWalletSummary, getDualGroupSiblings, getTrackedPosition } from "../state.js";

import { getPoolMemory, addPoolNote } from "../pool-memory.js";
import { addStrategy, listStrategies, getStrategy, setActiveStrategy, removeStrategy } from "../strategy-library.js";
import { addToBlacklist, removeFromBlacklist, listBlacklist } from "../token-blacklist.js";
import { blockDev, unblockDev, listBlockedDevs } from "../dev-blocklist.js";
import { addSmartWallet, removeSmartWallet, listSmartWallets, checkSmartWalletsOnPool } from "../smart-wallets.js";
import { getTokenInfo, getTokenHolders, getTokenNarrative } from "./token.js";
import { config, reloadScreeningThresholds, MIN_SAFE_BINS_BELOW } from "../config.js";
import { getRecentDecisions } from "../decision-log.js";
import fs from "fs";
import { execSync, spawn } from "child_process";
import { REPO_ROOT, repoPath } from "../repo-root.js";
import { normalizeTimeframe, scaleScreeningToTimeframe } from "../screening-scales.js";

const USER_CONFIG_PATH = repoPath("user-config.json");
const POOL_DISCOVERY_BASE = "https://pool-discovery-api.datapi.meteora.ag";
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
import { log, logAction } from "../logger.js";
import { notifyDeploy, notifyClose, notifySwap, notifyClaim, notifyDailyLossGuard } from "../telegram.js";

function numberOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function evaluateDailyLossGuard() {
  if (!config.risk.dailyLossGuardEnabled) return { pass: true };

  const hours = Math.max(1, Number(config.risk.dailyLossGuardLookbackHours ?? 24));
  const minClosed = Math.max(1, Number(config.risk.dailyLossGuardMinClosedPositions ?? 2));
  const limitPct = Math.abs(Number(config.risk.dailyLossLimitPct ?? 15));
  if (!Number.isFinite(limitPct) || limitPct <= 0) return { pass: true };

  const history = getPerformanceHistory({ hours, limit: 200 });
  const positions = Array.isArray(history.positions) ? history.positions : [];
  if (positions.length < minClosed) return { pass: true };

  const closedPnlPct = positions.reduce((sum, p) => sum + (Number(p.pnl_pct) || 0), 0);
  if (closedPnlPct <= -limitPct) {
    notifyDailyLossGuard({ lossPct: closedPnlPct, limitPct, closes: positions.length, hours }).catch(() => {});
    return {
      pass: false,
      reason: `Daily loss guard: closed PnL sum ${closedPnlPct.toFixed(2)}% over ${positions.length} close(s) in ${hours}h is below -${limitPct}%. Pause deploys.`,
    };
  }

  return { pass: true };
}

function getVolatilityTimeframe(sourceTimeframe) {
  const source = String(sourceTimeframe || "").trim();
  const sourceMinutes = TIMEFRAME_MINUTES[source];
  const minMinutes = TIMEFRAME_MINUTES[MIN_VOLATILITY_TIMEFRAME];
  return sourceMinutes != null && sourceMinutes >= minMinutes ? source : MIN_VOLATILITY_TIMEFRAME;
}

function poolDetailTvl(pool) {
  return numberOrNull(pool?.tvl ?? pool?.active_tvl ?? pool?.liquidity);
}

function poolDetailBinStep(pool) {
  return numberOrNull(pool?.dlmm_params?.bin_step ?? pool?.pool_config?.bin_step);
}

function poolDetailFeeActiveTvlRatio(pool) {
  return numberOrNull(pool?.fee_active_tvl_ratio);
}

function poolDetailVolatility(pool) {
  return numberOrNull(pool?.volatility);
}

async function fetchFreshPoolDetail(poolAddress, timeframe = config.screening.timeframe || "5m") {
  const encodedTimeframe = encodeURIComponent(timeframe);
  const filter = encodeURIComponent(`pool_address=${poolAddress}`);
  const url = `${POOL_DISCOVERY_BASE}/pools?page_size=1&filter_by=${filter}&timeframe=${encodedTimeframe}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Pool Discovery API error: ${res.status} ${res.statusText}`);
  const data = await res.json();
  return (data?.data || [])[0] ?? null;
}

async function validateDeployPoolThresholds(args) {
  let detail;
  try {
    detail = await fetchFreshPoolDetail(args.pool_address);
    if (!detail) throw new Error(`Pool ${args.pool_address} not found`);
  } catch (error) {
    return {
      pass: false,
      reason: `Could not verify pool screening thresholds before deploy: ${error.message}`,
    };
  }

  const tvl = poolDetailTvl(detail);
  const s = config.screening || {};
  if (detail?.base_token_has_critical_warnings === true) {
    return { pass: false, reason: "Pool base token has critical warnings." };
  }
  if (detail?.quote_token_has_critical_warnings === true) {
    return { pass: false, reason: "Pool quote token has critical warnings." };
  }
  if (s.excludeHighSupplyConcentration && detail?.base_token_has_high_supply_concentration === true) {
    return { pass: false, reason: "Pool base token has high supply concentration." };
  }
  if (detail?.base_token_has_high_single_ownership === true) {
    return { pass: false, reason: "Pool base token has high single ownership." };
  }
  if (detail?.pool_type && detail.pool_type !== "dlmm") {
    return { pass: false, reason: `Pool type ${detail.pool_type} is not dlmm.` };
  }

  const volume = numberOrNull(detail?.volume);
  const minVolume = numberOrNull(s.minVolume);
  if (minVolume != null && minVolume > 0 && (volume == null || volume < minVolume)) {
    return {
      pass: false,
      reason: `Pool volume $${volume ?? "unknown"} is below configured minVolume $${minVolume}.`,
    };
  }

  const holders = numberOrNull(detail?.base_token_holders ?? detail?.token_x?.holders);
  const minHolders = numberOrNull(s.minHolders);
  if (minHolders != null && minHolders > 0 && (holders == null || holders < minHolders)) {
    return {
      pass: false,
      reason: `Pool holders ${holders ?? "unknown"} is below configured minHolders ${minHolders}.`,
    };
  }

  const mcap = numberOrNull(detail?.token_x?.market_cap ?? detail?.base_token_market_cap);
  const minMcap = numberOrNull(s.minMcap);
  const maxMcap = numberOrNull(s.maxMcap);
  if (minMcap != null && minMcap > 0 && (mcap == null || mcap < minMcap)) {
    return {
      pass: false,
      reason: `Pool market cap $${mcap ?? "unknown"} is below configured minMcap $${minMcap}.`,
    };
  }
  if (maxMcap != null && maxMcap > 0 && mcap != null && mcap > maxMcap) {
    return {
      pass: false,
      reason: `Pool market cap $${mcap} is above configured maxMcap $${maxMcap}.`,
    };
  }

  const baseOrganic = numberOrNull(detail?.token_x?.organic_score ?? detail?.base_token_organic_score);
  const minOrganic = numberOrNull(s.minOrganic);
  if (minOrganic != null && minOrganic > 0 && (baseOrganic == null || baseOrganic < minOrganic)) {
    return {
      pass: false,
      reason: `Pool base organic ${baseOrganic ?? "unknown"} is below configured minOrganic ${minOrganic}.`,
    };
  }

  const quoteOrganic = numberOrNull(detail?.token_y?.organic_score ?? detail?.quote_token_organic_score);
  const minQuoteOrganic = numberOrNull(s.minQuoteOrganic);
  if (minQuoteOrganic != null && minQuoteOrganic > 0 && (quoteOrganic == null || quoteOrganic < minQuoteOrganic)) {
    return {
      pass: false,
      reason: `Pool quote organic ${quoteOrganic ?? "unknown"} is below configured minQuoteOrganic ${minQuoteOrganic}.`,
    };
  }

  const minTvl = numberOrNull(config.screening.minTvl);
  const maxTvl = numberOrNull(config.screening.maxTvl);
  if (tvl == null) {
    return {
      pass: false,
      reason: "Could not verify pool TVL before deploy.",
    };
  }
  if (minTvl != null && minTvl > 0 && tvl < minTvl) {
    return {
      pass: false,
      reason: `Pool TVL $${tvl} is below configured minTvl $${minTvl}.`,
    };
  }
  if (maxTvl != null && maxTvl > 0 && tvl > maxTvl) {
    return {
      pass: false,
      reason: `Pool TVL $${tvl} is above configured maxTvl $${maxTvl}.`,
    };
  }

  const feeActiveTvlRatio = poolDetailFeeActiveTvlRatio(detail);
  const minFeeActiveTvlRatio = numberOrNull(config.screening.minFeeActiveTvlRatio);
  if (
    minFeeActiveTvlRatio != null &&
    minFeeActiveTvlRatio > 0 &&
    (feeActiveTvlRatio == null || feeActiveTvlRatio < minFeeActiveTvlRatio)
  ) {
    return {
      pass: false,
      reason: `Pool fee/active-TVL ${feeActiveTvlRatio ?? "unknown"}% is below configured minFeeActiveTvlRatio ${minFeeActiveTvlRatio}%.`,
    };
  }

  const volatilityTimeframe = getVolatilityTimeframe(config.screening.timeframe || "5m");
  let volatilityDetail = detail;
  if ((config.screening.timeframe || "5m") !== volatilityTimeframe) {
    try {
      volatilityDetail = await fetchFreshPoolDetail(args.pool_address, volatilityTimeframe);
    } catch (error) {
      return {
        pass: false,
        reason: `Could not verify pool ${volatilityTimeframe} volatility before deploy: ${error.message}`,
      };
    }
  }

  const volatility = poolDetailVolatility(volatilityDetail);
  if (volatility == null || volatility <= 0) {
    return {
      pass: false,
      reason: `Pool ${volatilityTimeframe} volatility ${volatility ?? "unknown"} is unusable. Refusing deploy.`,
    };
  }

  const actualBinStep = poolDetailBinStep(detail);
  const minStep = numberOrNull(config.screening.minBinStep);
  const maxStep = numberOrNull(config.screening.maxBinStep);
  if (actualBinStep != null && minStep != null && actualBinStep < minStep) {
    return {
      pass: false,
      reason: `Pool bin_step ${actualBinStep} is below configured minBinStep ${minStep}.`,
    };
  }
  if (actualBinStep != null && maxStep != null && actualBinStep > maxStep) {
    return {
      pass: false,
      reason: `Pool bin_step ${actualBinStep} is above configured maxBinStep ${maxStep}.`,
    };
  }

  const baseMint = detail?.token_x?.address || detail?.base_token_address || null;
  const poolCreatedAt = numberOrNull(detail?.pool_created_at);
  const entryMarketData = {
    entry_mcap: numberOrNull(detail?.token_x?.market_cap ?? detail?.base_token_market_cap),
    entry_tvl: tvl,
    entry_volume: numberOrNull(detail?.volume),
    entry_holders: numberOrNull(detail?.base_token_holders ?? detail?.token_x?.holders),
    organic_score: numberOrNull(detail?.token_x?.organic_score ?? detail?.base_token_organic_score),
    migration_age_hours: poolCreatedAt != null ? (Date.now() - poolCreatedAt) / 3_600_000 : null,
  };

  return { pass: true, entryMarketData };
}

// Registered by index.js so update_config can restart cron jobs when intervals change
let _cronRestarter = null;
export function registerCronRestarter(fn) { _cronRestarter = fn; }

function coerceBoolean(value, key) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
  }
  throw new Error(`${key} must be true or false`);
}

function coerceFiniteNumber(value, key) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`${key} must be a finite number`);
  return n;
}

function coerceString(value, key) {
  if (typeof value !== "string") throw new Error(`${key} must be a string`);
  return value.trim();
}

function coerceStringArray(value, key) {
  if (!Array.isArray(value)) throw new Error(`${key} must be an array of strings`);
  return value.map((entry) => coerceString(entry, key)).filter(Boolean);
}

function normalizeConfigValue(key, value) {
  const booleanKeys = new Set([
    "excludeHighSupplyConcentration",
    "useDiscordSignals",
    "avoidPvpSymbols",
    "blockPvpSymbols",
    "autoSwapAfterClaim",
    "trailingTakeProfit",
    "solMode",
    "darwinEnabled",
    "lpAgentRelayEnabled",
    "autoTuneEnabled",
    "autoTuneRecordSuggestions",
    "learningAiEnabled",
    "paperTradingEnabled",
    "paperRequiresWalletBalance",
    "birdeyeTrendingEnabled",
    "dexscreenerBoostsEnabled",
    "fastScannerEnabled",
    "fastScannerAutoDeploy",
    "fastScannerRequireVolumeSpike",
    "rsiMacdExitEnabled",
    "rsiMacdUseMacd",
    "rsiMacdRequirePriorDrawdown",
    "safetyExitEnabled",
    "safetyExitConservativeModeOnly",
    "safetyExitConservativeMode",
  ]);
  const arrayKeys = new Set(["allowedLaunchpads", "blockedLaunchpads"]);
  const stringKeys = new Set([
    "timeframe",
    "category",
    "discordSignalMode",
    "strategy",
    "managementModel",
    "screeningModel",
    "generalModel",
    "hiveMindUrl",
    "hiveMindApiKey",
    "agentId",
    "hiveMindPullMode",
    "publicApiKey",
    "agentMeridianApiUrl",
    "pnlSource",
    "pnlRpcUrl",
    "gmgnFeeSource",
    "gmgnApiKey",
    "autoTuneMode",
    "learningAiBaseUrl",
    "learningAiApiKey",
    "learningAiModel",
    "paperLearningWeight",
    "externalSourceMode",
    "birdeyeApiKey",
    "fastScannerTimeframe",
    "fastScannerWatchlistCategory",
  ]);
  if (value === null) return null;
  if (booleanKeys.has(key)) return coerceBoolean(value, key);
  if (arrayKeys.has(key)) return coerceStringArray(value, key);
  if (stringKeys.has(key)) return coerceString(value, key);
  return coerceFiniteNumber(value, key);
}

// Map tool names to implementations
const toolMap = {
  discover_pools: discoverPools,
  get_top_candidates: getTopCandidates,
  get_pool_detail: getPoolDetail,
  get_position_pnl: getPositionPnl,
  get_active_bin: getActiveBin,
  deploy_position: deployPosition,
  deploy_rebound_position: deployReboundPosition,
  get_my_positions: getMyPositions,
  get_wallet_positions: getWalletPositions,
  search_pools: searchPools,
  get_token_info: getTokenInfo,
  get_token_holders: getTokenHolders,
  get_token_narrative: getTokenNarrative,
  add_smart_wallet: addSmartWallet,
  remove_smart_wallet: removeSmartWallet,
  list_smart_wallets: listSmartWallets,
  check_smart_wallets_on_pool: checkSmartWalletsOnPool,
  claim_fees: claimFees,
  close_position: closePosition,
  get_wallet_balance: getWalletBalances,
  swap_token: swapToken,
  get_top_lpers: studyTopLPers,
  study_top_lpers: studyTopLPers,
  set_position_note: ({ position_address, instruction }) => {
    const ok = setPositionInstruction(position_address, instruction || null);
    if (!ok) return { error: `Position ${position_address} not found in state` };
    return { saved: true, position: position_address, instruction: instruction || null };
  },
  self_update: async () => {
    try {
      const result = execSync("git pull", { cwd: REPO_ROOT, encoding: "utf8" }).trim();
      if (result.includes("Already up to date")) {
        return { success: true, updated: false, message: "Already up to date — no restart needed." };
      }
      // Delay restart so this tool response (and Telegram message) gets sent first
      setTimeout(() => {
        if (!process.env.pm_id) {
          const child = spawn(process.execPath, process.argv.slice(1), {
            detached: true,
            stdio: "inherit",
            cwd: REPO_ROOT,
          });
          child.unref();
        }
        process.exit(0);
      }, 3000);
      const restartMode = process.env.pm_id
        ? "PM2 detected — exiting in 3s so PM2 can restart the managed process."
        : "Restarting in 3s...";
      return { success: true, updated: true, message: `Updated! ${restartMode}\n${result}` };
    } catch (e) {
      return { success: false, error: e.message };
    }
  },
  get_performance_history: getPerformanceHistory,
  get_recent_decisions: ({ limit } = {}) => ({ decisions: getRecentDecisions(limit || 6) }),
  add_strategy:        addStrategy,
  list_strategies:     listStrategies,
  get_strategy:        getStrategy,
  set_active_strategy: setActiveStrategy,
  remove_strategy:     removeStrategy,
  get_pool_memory: getPoolMemory,
  add_pool_note: addPoolNote,
  add_to_blacklist: addToBlacklist,
  remove_from_blacklist: removeFromBlacklist,
  list_blacklist: listBlacklist,
  block_deployer: blockDev,
  unblock_deployer: unblockDev,
  list_blocked_deployers: listBlockedDevs,
  add_lesson: ({ rule, tags, pinned, role }) => {
    addLesson(rule, tags || [], { pinned: !!pinned, role: role || null });
    return { saved: true, rule, pinned: !!pinned, role: role || "all" };
  },
  pin_lesson:   ({ id }) => pinLesson(id),
  unpin_lesson: ({ id }) => unpinLesson(id),
  list_lessons: ({ role, pinned, tag, limit } = {}) => listLessons({ role, pinned, tag, limit }),
  clear_lessons: ({ mode, keyword }) => {
    if (mode === "all") {
      const n = clearAllLessons();
      log("lessons", `Cleared all ${n} lessons`);
      return { cleared: n, mode: "all" };
    }
    if (mode === "performance") {
      const n = clearPerformance();
      log("lessons", `Cleared ${n} performance records`);
      return { cleared: n, mode: "performance" };
    }
    if (mode === "keyword") {
      if (!keyword) return { error: "keyword required for mode=keyword" };
      const n = removeLessonsByKeyword(keyword);
      log("lessons", `Cleared ${n} lessons matching "${keyword}"`);
      return { cleared: n, mode: "keyword", keyword };
    }
    return { error: "invalid mode" };
  },
  update_config: ({ changes, reason = "" }) => {
    // Flat key → config section mapping (covers everything in config.js)
    const CONFIG_MAP = {
      // screening
      minFeeActiveTvlRatio: ["screening", "minFeeActiveTvlRatio"],
      excludeHighSupplyConcentration: ["screening", "excludeHighSupplyConcentration"],
      minTvl: ["screening", "minTvl"],
      maxTvl: ["screening", "maxTvl"],
      minVolume: ["screening", "minVolume"],
      minOrganic: ["screening", "minOrganic"],
      minQuoteOrganic: ["screening", "minQuoteOrganic"],
      minHolders: ["screening", "minHolders"],
      minMcap: ["screening", "minMcap"],
      maxMcap: ["screening", "maxMcap"],
      minBinStep: ["screening", "minBinStep"],
      maxBinStep: ["screening", "maxBinStep"],
      timeframe: ["screening", "timeframe"],
      category: ["screening", "category"],
      minTokenFeesSol: ["screening", "minTokenFeesSol"],
      useDiscordSignals: ["screening", "useDiscordSignals"],
      discordSignalMode: ["screening", "discordSignalMode"],
      avoidPvpSymbols: ["screening", "avoidPvpSymbols"],
      blockPvpSymbols: ["screening", "blockPvpSymbols"],
      maxBotHoldersPct: ["screening", "maxBotHoldersPct"],
      maxTop10Pct: ["screening", "maxTop10Pct"],
      allowedLaunchpads: ["screening", "allowedLaunchpads"],
      blockedLaunchpads: ["screening", "blockedLaunchpads"],
      minTokenAgeHours: ["screening", "minTokenAgeHours"],
      maxTokenAgeHours: ["screening", "maxTokenAgeHours"],
      migratedPumpfunMode: ["screening", "migratedPumpfunMode"],
      migratedPumpfunMaxMigrationAgeHours: ["screening", "migratedPumpfunMaxMigrationAgeHours"],
      migratedPumpfunMinMigrationAgeMinutes: ["screening", "migratedPumpfunMinMigrationAgeMinutes"],
      migratedPumpfunUseTokenAgeFallback: ["screening", "migratedPumpfunUseTokenAgeFallback"],
      externalSourceMode: ["screeningSources", "externalSourceMode", ["externalSourceMode"]],
      externalResolveLimit: ["screeningSources", "externalResolveLimit", ["externalResolveLimit"]],
      externalPoolMinTvl: ["screeningSources", "externalPoolMinTvl", ["externalPoolMinTvl"]],
      birdeyeTrendingEnabled: ["screeningSources", "birdeyeTrendingEnabled", ["birdeyeTrendingEnabled"]],
      birdeyeApiKey: ["screeningSources", "birdeyeApiKey", ["birdeyeApiKey"]],
      birdeyeTrendingLimit: ["screeningSources", "birdeyeTrendingLimit", ["birdeyeTrendingLimit"]],
      dexscreenerBoostsEnabled: ["screeningSources", "dexscreenerBoostsEnabled", ["dexscreenerBoostsEnabled"]],
      dexscreenerBoostsLimit: ["screeningSources", "dexscreenerBoostsLimit", ["dexscreenerBoostsLimit"]],
      minFeePerTvl24h: ["management", "minFeePerTvl24h"],
      // management
      minClaimAmount: ["management", "minClaimAmount"],
      autoSwapAfterClaim: ["management", "autoSwapAfterClaim"],
      outOfRangeBinsToClose: ["management", "outOfRangeBinsToClose"],
      outOfRangeWaitMinutes: ["management", "outOfRangeWaitMinutes"],
      fastOorProfitExitEnabled: ["management", "fastOorProfitExitEnabled"],
      fastOorProfitWaitMinutes: ["management", "fastOorProfitWaitMinutes"],
      fastOorProfitMinPnlPct: ["management", "fastOorProfitMinPnlPct"],
      dumpOorEmergencyEnabled: ["management", "dumpOorEmergencyEnabled"],
      dumpOorWaitMinutes: ["management", "dumpOorWaitMinutes"],
      dumpOorMaxLossPct: ["management", "dumpOorMaxLossPct"],
      feeDecayExitEnabled: ["management", "feeDecayExitEnabled"],
      feeDecayMinAgeMinutes: ["management", "feeDecayMinAgeMinutes"],
      feeDecayDropPct: ["management", "feeDecayDropPct"],
      feeDecayMinPeakFeePerTvl24h: ["management", "feeDecayMinPeakFeePerTvl24h"],
      oorCooldownTriggerCount: ["management", "oorCooldownTriggerCount"],
      oorCooldownHours: ["management", "oorCooldownHours"],
      repeatDeployCooldownEnabled: ["management", "repeatDeployCooldownEnabled"],
      repeatDeployCooldownTriggerCount: ["management", "repeatDeployCooldownTriggerCount"],
      repeatDeployCooldownHours: ["management", "repeatDeployCooldownHours"],
      repeatDeployCooldownScope: ["management", "repeatDeployCooldownScope"],
      repeatDeployCooldownMinFeeEarnedPct: ["management", "repeatDeployCooldownMinFeeEarnedPct"],
      minVolumeToRebalance: ["management", "minVolumeToRebalance"],
      stopLossPct: ["management", "stopLossPct"],
      takeProfitPct: ["management", "takeProfitPct"],
      takeProfitFeePct: ["management", "takeProfitPct"],
      trailingTakeProfit: ["management", "trailingTakeProfit"],
      trailingTriggerPct: ["management", "trailingTriggerPct"],
      trailingDropPct: ["management", "trailingDropPct"],
      minHoldMinutes: ["management", "minHoldMinutes"],
      oorProfitExtraWaitMinutes: ["management", "oorProfitExtraWaitMinutes"],
      pnlSanityMaxDiffPct: ["management", "pnlSanityMaxDiffPct"],
      solMode: ["management", "solMode"],
      minSolToOpen: ["management", "minSolToOpen"],
      deployAmountSol: ["management", "deployAmountSol"],
      gasReserve: ["management", "gasReserve"],
      positionSizePct: ["management", "positionSizePct"],
      minAgeBeforeYieldCheck: ["management", "minAgeBeforeYieldCheck"],
      // risk
      maxPositions: ["risk", "maxPositions"],
      maxDeployAmount: ["risk", "maxDeployAmount"],
      dailyLossGuardEnabled: ["risk", "dailyLossGuardEnabled"],
      dailyLossLimitPct: ["risk", "dailyLossLimitPct"],
      dailyLossGuardLookbackHours: ["risk", "dailyLossGuardLookbackHours"],
      dailyLossGuardMinClosedPositions: ["risk", "dailyLossGuardMinClosedPositions"],
      // schedule
      managementIntervalMin: ["schedule", "managementIntervalMin"],
      screeningIntervalMin: ["schedule", "screeningIntervalMin"],
      healthCheckIntervalMin: ["schedule", "healthCheckIntervalMin"],
      // fast scanner
      fastScannerEnabled: ["fastScanner", "enabled", ["fastScannerEnabled"]],
      fastScannerAutoDeploy: ["fastScanner", "autoDeploy", ["fastScannerAutoDeploy"]],
      fastScannerTimeframe: ["fastScanner", "timeframe", ["fastScannerTimeframe"]],
      fastScannerPollIntervalSec: ["fastScanner", "pollIntervalSec", ["fastScannerPollIntervalSec"]],
      fastScannerWatchlistLimit: ["fastScanner", "watchlistLimit", ["fastScannerWatchlistLimit"]],
      fastScannerCandidateLimit: ["fastScanner", "candidateLimit", ["fastScannerCandidateLimit"]],
      fastScannerWatchlistRefreshMin: ["fastScanner", "watchlistRefreshMin", ["fastScannerWatchlistRefreshMin"]],
      fastScannerWatchlistCategory: ["fastScanner", "watchlistCategory", ["fastScannerWatchlistCategory"]],
      fastScannerWatchlistMinTvl: ["fastScanner", "watchlistMinTvl", ["fastScannerWatchlistMinTvl"]],
      fastScannerWatchlistMaxTvl: ["fastScanner", "watchlistMaxTvl", ["fastScannerWatchlistMaxTvl"]],
      fastScannerWatchlistMinVolume: ["fastScanner", "watchlistMinVolume", ["fastScannerWatchlistMinVolume"]],
      fastScannerWatchlistMinOrganic: ["fastScanner", "watchlistMinOrganic", ["fastScannerWatchlistMinOrganic"]],
      fastScannerWatchlistMinQuoteOrganic: ["fastScanner", "watchlistMinQuoteOrganic", ["fastScannerWatchlistMinQuoteOrganic"]],
      fastScannerWatchlistMinHolders: ["fastScanner", "watchlistMinHolders", ["fastScannerWatchlistMinHolders"]],
      fastScannerWatchlistMinMcap: ["fastScanner", "watchlistMinMcap", ["fastScannerWatchlistMinMcap"]],
      fastScannerWatchlistMaxMcap: ["fastScanner", "watchlistMaxMcap", ["fastScannerWatchlistMaxMcap"]],
      fastScannerWatchlistMinBinStep: ["fastScanner", "watchlistMinBinStep", ["fastScannerWatchlistMinBinStep"]],
      fastScannerWatchlistMaxBinStep: ["fastScanner", "watchlistMaxBinStep", ["fastScannerWatchlistMaxBinStep"]],
      fastScannerWatchlistMinFeeActiveTvlRatio: ["fastScanner", "watchlistMinFeeActiveTvlRatio", ["fastScannerWatchlistMinFeeActiveTvlRatio"]],
      fastScannerRollingWindowSec: ["fastScanner", "rollingWindowSec", ["fastScannerRollingWindowSec"]],
      fastScannerMaxConcurrentRequests: ["fastScanner", "maxConcurrentRequests", ["fastScannerMaxConcurrentRequests"]],
      fastScannerMinSamples: ["fastScanner", "minSamples", ["fastScannerMinSamples"]],
      fastScannerMinVolume5mUsd: ["fastScanner", "minVolume5mUsd", ["fastScannerMinVolume5mUsd"]],
      fastScannerVolumeSpikeRatio: ["fastScanner", "volumeSpikeRatio", ["fastScannerVolumeSpikeRatio"]],
      fastScannerMinVolumeDeltaUsd: ["fastScanner", "minVolumeDeltaUsd", ["fastScannerMinVolumeDeltaUsd"]],
      fastScannerMinSwapCount5m: ["fastScanner", "minSwapCount5m", ["fastScannerMinSwapCount5m"]],
      fastScannerSwapCountSpikeRatio: ["fastScanner", "swapCountSpikeRatio", ["fastScannerSwapCountSpikeRatio"]],
      fastScannerMinSwapCountDelta: ["fastScanner", "minSwapCountDelta", ["fastScannerMinSwapCountDelta"]],
      fastScannerBuySellImbalanceRatio: ["fastScanner", "buySellImbalanceRatio", ["fastScannerBuySellImbalanceRatio"]],
      fastScannerMinPriceChangePct: ["fastScanner", "minPriceChangePct", ["fastScannerMinPriceChangePct"]],
      fastScannerMinTriggerSignals: ["fastScanner", "minTriggerSignals", ["fastScannerMinTriggerSignals"]],
      fastScannerRequireVolumeSpike: ["fastScanner", "requireVolumeSpike", ["fastScannerRequireVolumeSpike"]],
      fastScannerTriggerCooldownMin: ["fastScanner", "triggerCooldownMin", ["fastScannerTriggerCooldownMin"]],
      fastScannerLogEveryTicks: ["fastScanner", "logEveryTicks", ["fastScannerLogEveryTicks"]],
      telegramQuietMode: ["telegramNotifications", "quietMode", ["telegramQuietMode"]],
      telegramNotifyScreeningStart: ["telegramNotifications", "notifyScreeningStart", ["telegramNotifyScreeningStart"]],
      telegramNotifyManagementStart: ["telegramNotifications", "notifyManagementStart", ["telegramNotifyManagementStart"]],
      telegramNotifyNoCandidate: ["telegramNotifications", "notifyNoCandidate", ["telegramNotifyNoCandidate"]],
      telegramNotifyNoPositionManagement: ["telegramNotifications", "notifyNoPositionManagement", ["telegramNotifyNoPositionManagement"]],
      telegramNotifyAiSkipped: ["telegramNotifications", "notifyAiSkipped", ["telegramNotifyAiSkipped"]],
      telegramDuplicateCooldownMin: ["telegramNotifications", "duplicateCooldownMin", ["telegramDuplicateCooldownMin"]],
      telegramNoCandidateDigestEvery: ["telegramNotifications", "noCandidateDigestEvery", ["telegramNoCandidateDigestEvery"]],
      telegramCompactNoDeploy: ["telegramNotifications", "compactNoDeploy", ["telegramCompactNoDeploy"]],
      // models
      managementModel: ["llm", "managementModel"],
      screeningModel: ["llm", "screeningModel"],
      generalModel: ["llm", "generalModel"],
      temperature: ["llm", "temperature"],
      maxTokens: ["llm", "maxTokens"],
      maxSteps: ["llm", "maxSteps"],
      // strategy
      strategy: ["strategy", "strategy"],
      binsBelow: ["strategy", "maxBinsBelow", ["maxBinsBelow"]],
      minBinsBelow: ["strategy", "minBinsBelow"],
      maxBinsBelow: ["strategy", "maxBinsBelow"],
      defaultBinsBelow: ["strategy", "defaultBinsBelow"],
      // hivemind
      hiveMindUrl: ["hiveMind", "url"],
      hiveMindApiKey: ["hiveMind", "apiKey"],
      agentId: ["hiveMind", "agentId"],
      hiveMindPullMode: ["hiveMind", "pullMode"],
      // meridian api / relay
      publicApiKey: ["api", "publicApiKey"],
      agentMeridianApiUrl: ["api", "url"],
      lpAgentRelayEnabled: ["api", "lpAgentRelayEnabled"],
      // pnl fetcher / poller
      pnlSource: ["pnl", "source", ["pnlSource"]],
      pnlRpcUrl: ["pnl", "rpcUrl", ["pnlRpcUrl"]],
      pnlPollIntervalSec: ["pnl", "pollIntervalSec", ["pnlPollIntervalSec"]],
      pnlDepositCacheTtlSec: ["pnl", "depositCacheTtlSec", ["pnlDepositCacheTtlSec"]],
      // gmgn fee source
      gmgnFeeSource: ["gmgn", "feeSource", ["gmgnFeeSource"]],
      gmgnApiKey: ["gmgn", "apiKey", ["gmgnApiKey"]],
      // chart indicators
      chartIndicatorsEnabled: ["indicators", "enabled", ["chartIndicators", "enabled"]],
      indicatorEntryPreset: ["indicators", "entryPreset", ["chartIndicators", "entryPreset"]],
      indicatorExitPreset: ["indicators", "exitPreset", ["chartIndicators", "exitPreset"]],
      rsiLength: ["indicators", "rsiLength", ["chartIndicators", "rsiLength"]],
      indicatorIntervals: ["indicators", "intervals", ["chartIndicators", "intervals"]],
      indicatorCandles: ["indicators", "candles", ["chartIndicators", "candles"]],
      rsiOversold: ["indicators", "rsiOversold", ["chartIndicators", "rsiOversold"]],
      rsiOverbought: ["indicators", "rsiOverbought", ["chartIndicators", "rsiOverbought"]],
      requireAllIntervals: ["indicators", "requireAllIntervals", ["chartIndicators", "requireAllIntervals"]],
      // exit logic
      rsiMacdExitEnabled: ["exitLogic", "rsiMacd", "enabled", ["exitLogic", "rsiMacd", "enabled"]],
      rsiMacdExitThreshold: ["exitLogic", "rsiMacd", "rsiThreshold", ["exitLogic", "rsiMacd", "rsiThreshold"]],
      rsiMacdUseMacd: ["exitLogic", "rsiMacd", "useMacd", ["exitLogic", "rsiMacd", "useMacd"]],
      rsiMacdMinPnlPct: ["exitLogic", "rsiMacd", "minPnlPct", ["exitLogic", "rsiMacd", "minPnlPct"]],
      rsiMacdRequirePriorDrawdown: ["exitLogic", "rsiMacd", "requirePriorDrawdown", ["exitLogic", "rsiMacd", "requirePriorDrawdown"]],
      rsiMacdMinPriorDrawdownPct: ["exitLogic", "rsiMacd", "minPriorDrawdownPct", ["exitLogic", "rsiMacd", "minPriorDrawdownPct"]],
      rsiMacdMinAgeMinutes: ["exitLogic", "rsiMacd", "minAgeMinutes", ["exitLogic", "rsiMacd", "minAgeMinutes"]],
      safetyExitEnabled: ["exitLogic", "safetyExit", "enabled", ["exitLogic", "safetyExit", "enabled"]],
      safetyExitMaxDrawdownTriggerPct: ["exitLogic", "safetyExit", "maxDrawdownTriggerPct", ["exitLogic", "safetyExit", "maxDrawdownTriggerPct"]],
      safetyExitNewTakeProfitPct: ["exitLogic", "safetyExit", "newTakeProfitPct", ["exitLogic", "safetyExit", "newTakeProfitPct"]],
      safetyExitConservativeModeOnly: ["exitLogic", "safetyExit", "conservativeModeOnly", ["exitLogic", "safetyExit", "conservativeModeOnly"]],
      safetyExitConservativeMode: ["exitLogic", "safetyExit", "conservativeMode", ["exitLogic", "safetyExit", "conservativeMode"]],
      // adaptive auto-tune
      autoTuneEnabled: ["autoTune", "enabled", ["autoTuneEnabled"]],
      autoTuneMode: ["autoTune", "mode", ["autoTuneMode"]],
      autoTuneMinSamples: ["autoTune", "minSamples", ["autoTuneMinSamples"]],
      autoTuneMaxChangePct: ["autoTune", "maxChangePct", ["autoTuneMaxChangePct"]],
      autoTuneRecordSuggestions: ["autoTune", "recordSuggestions", ["autoTuneRecordSuggestions"]],
      learningAiEnabled: ["learningAi", "enabled", ["learningAiEnabled"]],
      learningAiBaseUrl: ["learningAi", "baseUrl", ["learningAiBaseUrl"]],
      learningAiApiKey: ["learningAi", "apiKey", ["learningAiApiKey"]],
      learningAiModel: ["learningAi", "model", ["learningAiModel"]],
      // dual-sided mode
      dualSidedEnabled: ["dualSided", "enabled", ["dualSidedEnabled"]],
      dualSidedAutoMaxVolatility: ["dualSided", "autoMaxVolatility", ["dualSidedAutoMaxVolatility"]],
      dualSidedBidAskPct: ["dualSided", "bidAskPct", ["dualSidedBidAskPct"]],
      dualSidedSpotPct: ["dualSided", "spotPct", ["dualSidedSpotPct"]],
      dualSidedSpotBinsAbove: ["dualSided", "spotBinsAbove", ["dualSidedSpotBinsAbove"]],
      dualSidedSpotBinsBelow: ["dualSided", "spotBinsBelow", ["dualSidedSpotBinsBelow"]],
      dualSidedSpotSwapRatio: ["dualSided", "spotSwapRatio", ["dualSidedSpotSwapRatio"]],
      dualSidedPaperSlippagePct: ["dualSided", "paperSlippagePct", ["dualSidedPaperSlippagePct"]],
      paperTradingEnabled: ["paper", "enabled", ["paperTradingEnabled"]],
      paperLearningWeight: ["paper", "learningWeight", ["paperLearningWeight"]],
      paperRequiresWalletBalance: ["paper", "requiresWalletBalance", ["paperRequiresWalletBalance"]],
      paperInitialBalanceSol: ["paper", "initialBalanceSol", ["paperInitialBalanceSol"]],
    };

    const applied = {};
    const unknown = [];

    // Build case-insensitive lookup
    const CONFIG_MAP_LOWER = Object.fromEntries(
      Object.entries(CONFIG_MAP).map(([k, v]) => [k.toLowerCase(), [k, v]])
    );

    if (!changes || typeof changes !== "object" || Array.isArray(changes)) {
      return { success: false, error: "changes must be an object", reason };
    }

    const STRATEGY_BIN_KEYS = new Set(["binsBelow", "minBinsBelow", "maxBinsBelow", "defaultBinsBelow"]);
    for (const [key, val] of Object.entries(changes)) {
      const match = CONFIG_MAP[key] ? [key, CONFIG_MAP[key]] : CONFIG_MAP_LOWER[key.toLowerCase()];
      if (!match) { unknown.push(key); continue; }
      try {
        let normalizedVal = val;
        if (STRATEGY_BIN_KEYS.has(match[0])) {
          const numericVal = Number(val);
          if (!Number.isFinite(numericVal)) {
            throw new Error(`${match[0]} must be a finite number`);
          }
          normalizedVal = Math.max(MIN_SAFE_BINS_BELOW, Math.round(numericVal));
        } else {
          normalizedVal = normalizeConfigValue(match[0], val);
        }
        applied[match[0]] = normalizedVal;
      } catch (error) {
        return { success: false, error: error.message, key: match[0], reason };
      }
    }

    if (Object.keys(applied).length === 0) {
      log("config", `update_config failed — unknown keys: ${JSON.stringify(unknown)}, raw changes: ${JSON.stringify(changes)}`);
      return { success: false, unknown, reason };
    }

    let userConfig = {};
    if (fs.existsSync(USER_CONFIG_PATH)) {
      try {
        userConfig = JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8"));
      } catch (error) {
        return { success: false, error: `Invalid user-config.json: ${error.message}`, reason };
      }
    }

    // Auto-scale fee/volume when timeframe changes (unless user set them explicitly in same call).
    if (applied.timeframe != null && applied.minFeeActiveTvlRatio == null && applied.minVolume == null) {
      const tf = normalizeTimeframe(applied.timeframe);
      applied.timeframe = tf;
      const scaled = scaleScreeningToTimeframe(tf);
      applied.minFeeActiveTvlRatio = scaled.minFeeActiveTvlRatio;
      applied.minVolume = scaled.minVolume;
      applied._timeframeScaled = true;
      log("config", `timeframe ${tf} → auto-scaled minFeeActiveTvlRatio=${scaled.minFeeActiveTvlRatio}, minVolume=${scaled.minVolume}`);
    }

    // Apply to live config immediately after the persisted config is known-good.
    for (const [key, val] of Object.entries(applied)) {
      if (key.startsWith("_")) continue;
      const mapEntry = CONFIG_MAP[key];
      const livePath = Array.isArray(mapEntry.at(-1)) ? mapEntry.slice(0, -1) : mapEntry.slice(0, 2);
      let target = config;
      for (const part of livePath.slice(0, -1)) {
        if (!target[part] || typeof target[part] !== "object" || Array.isArray(target[part])) {
          target[part] = {};
        }
        target = target[part];
      }
      const field = livePath[livePath.length - 1];
      const before = target[field];
      target[field] = val;
      log("config", `update_config: config.${livePath.join(".")} ${before} -> ${val} (verify: ${target[field]})`);
    }
    if (
      applied.binsBelow != null ||
      applied.minBinsBelow != null ||
      applied.maxBinsBelow != null ||
      applied.defaultBinsBelow != null
    ) {
      config.strategy.minBinsBelow = Math.max(MIN_SAFE_BINS_BELOW, Math.round(Number(config.strategy.minBinsBelow ?? MIN_SAFE_BINS_BELOW)));
      config.strategy.maxBinsBelow = Math.max(config.strategy.minBinsBelow, Math.round(Number(config.strategy.maxBinsBelow ?? config.strategy.minBinsBelow)));
      config.strategy.defaultBinsBelow = Math.max(
        config.strategy.minBinsBelow,
        Math.min(
          config.strategy.maxBinsBelow,
          Math.round(Number(config.strategy.defaultBinsBelow ?? config.strategy.maxBinsBelow)),
        ),
      );
    }

    for (const [key, val] of Object.entries(applied)) {
      if (key.startsWith("_")) continue;
      const mapEntry = CONFIG_MAP[key] || [];
      const persistPath = Array.isArray(mapEntry.at(-1)) ? mapEntry.at(-1) : null;
      if (Array.isArray(persistPath) && persistPath.length > 0) {
        let target = userConfig;
        for (const part of persistPath.slice(0, -1)) {
          if (!target[part] || typeof target[part] !== "object" || Array.isArray(target[part])) {
            target[part] = {};
          }
          target = target[part];
        }
        target[persistPath[persistPath.length - 1]] = val;
      } else {
        userConfig[key] = val;
      }
    }
    userConfig._lastAgentTune = new Date().toISOString();
    fs.writeFileSync(USER_CONFIG_PATH, JSON.stringify(userConfig, null, 2));

    // Restart cron jobs if intervals changed
    const fastScannerChanged = Object.keys(applied).some((key) => key.startsWith("fastScanner"));
    const intervalChanged = applied.managementIntervalMin != null || applied.screeningIntervalMin != null || applied.pnlPollIntervalSec != null || fastScannerChanged;
    if (intervalChanged && _cronRestarter) {
      _cronRestarter();
      log("config", `Cron restarted — management: ${config.schedule.managementIntervalMin}m, screening: ${config.schedule.screeningIntervalMin}m, pnlPoll: ${config.pnl.pollIntervalSec}s`);
    }

    // Skip repeated volatility-driven interval changes; they are operational tuning, not reusable lessons.
    const lessonsKeys = Object.keys(applied).filter(
      k => !k.startsWith("_") && k !== "managementIntervalMin" && k !== "screeningIntervalMin"
    );
    if (lessonsKeys.length > 0) {
      const summary = lessonsKeys.map(k => `${k}=${applied[k]}`).join(", ");
      addLesson(`[SELF-TUNED] Changed ${summary} — ${reason}`, ["self_tune", "config_change"]);
    }

    log("config", `Agent self-tuned: ${JSON.stringify(applied)} — ${reason}`);
    return { success: true, applied, unknown, reason };
  },
};

// Tools that modify on-chain state (need extra safety checks)
const WRITE_TOOLS = new Set([
  "deploy_position",
  "deploy_rebound_position",
  "claim_fees",
  "close_position",
  "swap_token",
]);
const PROTECTED_TOOLS = new Set([
  ...WRITE_TOOLS,
  "self_update",
]);

/**
 * Execute a tool call with safety checks and logging.
 */
export async function executeTool(name, args) {
  const startTime = Date.now();

  // Strip model artifacts like "<|channel|>commentary" appended to tool names
  name = name.replace(/<.*$/, "").trim();

  // ─── Validate tool exists ─────────────────
  const fn = toolMap[name];
  if (!fn) {
    const error = `Unknown tool: ${name}`;
    log("error", error);
    return { error };
  }

  // ─── Pre-execution safety checks ──────────
  if (PROTECTED_TOOLS.has(name)) {
    const safetyCheck = await runSafetyChecks(name, args);
    if (!safetyCheck.pass) {
      log("safety_block", `${name} blocked: ${safetyCheck.reason}`);
      return {
        blocked: true,
        reason: safetyCheck.reason,
      };
    }
  }

  // ─── Dual-sided routing: deploy_position → deployDualSided when enabled/auto ──
  if (name === "deploy_position") {
    const dsMode = config.dualSided?.enabled;
    if (dsMode === true) {
      log("executor", `🔀 Dual-sided mode=true — routing to deployDualSided`);
      name = "deploy_dual_sided";
    } else if (dsMode === "auto") {
      const vol = Number(args.volatility ?? 0);
      const maxVol = config.dualSided.autoMaxVolatility ?? 3;
      if (vol > 0 && vol < maxVol) {
        log("executor", `🔀 Dual-sided auto: volatility ${vol.toFixed(2)} < ${maxVol} → dual-sided`);
        name = "deploy_dual_sided";
      } else {
        log("executor", `📊 Dual-sided auto: volatility ${vol.toFixed(2)} >= ${maxVol} → single bid_ask`);
      }
    }
  }

  // ─── Execute ──────────────────────────────
  try {
    const actualFn = (name === "deploy_dual_sided") ? deployDualSided : fn;
    const result = await actualFn(args);
    const duration = Date.now() - startTime;
    const success = result?.success !== false && !result?.error;

    logAction({
      tool: name,
      args,
      result: summarizeResult(result),
      duration_ms: duration,
      success,
    });

    if (success) {
      if (name === "swap_token" && result.tx) {
        notifySwap({ inputSymbol: args.input_mint?.slice(0, 8), outputSymbol: args.output_mint === "So11111111111111111111111111111111111111112" || args.output_mint === "SOL" ? "SOL" : args.output_mint?.slice(0, 8), amountIn: result.amount_in, amountOut: result.amount_out, tx: result.tx }).catch(() => {});
      } else if (name === "deploy_position" || name === "deploy_rebound_position" || name === "deploy_dual_sided") {
        // Fast scanner sends its own richer momentum+outcome report — skip the standard deploy card.
        if (args._notify_source !== "fast_scanner") notifyDeploy({
          pair: result.pool_name || args.pool_name || args.pool_address?.slice(0, 8),
          amountSol: result.amount_y ?? args.amount_y ?? args.amount_sol ?? 0,
          position: result.position,
          tx: result.txs?.[0] ?? result.tx,
          pool: result.pool || args.pool_address,
          binRange: result.bin_range ? {
            ...result.bin_range,
            bins_below: result.bin_range.bins_below ?? (
              result.bin_range.active != null && result.bin_range.min != null
                ? Math.max(0, Number(result.bin_range.active) - Number(result.bin_range.min))
                : undefined
            ),
            bins_above: result.bin_range.bins_above ?? (
              result.bin_range.active != null && result.bin_range.max != null
                ? Math.max(0, Number(result.bin_range.max) - Number(result.bin_range.active))
                : 0
            ),
          } : null,
          priceRange: result.price_range,
          rangeCoverage: result.range_coverage,
          binStep: result.bin_step,
          baseFee: result.base_fee,
          paper: !!result.paper,
          dryRun: !!result.dry_run,
          tvl: args.entry_tvl,
          volume: args.entry_volume,
          organic: result.organic_score ?? args.organic_score,
          holders: args.entry_holders,
          top10Pct: args.top10_pct ?? args.top10Pct,
          migrationAgeHours: args.migration_age_hours ?? args.migrationAgeHours,
        }).catch(() => {});
      } else if (name === "close_position") {
        notifyClose({ pair: result.pool_name || args.position_address?.slice(0, 8), pnlUsd: result.pnl_usd ?? 0, pnlPct: result.pnl_pct ?? 0 }).catch(() => {});
        // Note low-yield closes in pool memory so screener avoids redeploying
        if (args.reason && args.reason.toLowerCase().includes("yield")) {
          const poolAddr = result.pool || args.pool_address;
          if (poolAddr) addPoolNote({ pool_address: poolAddr, note: `Closed: low yield (fee/TVL below threshold) at ${new Date().toISOString().slice(0,10)}` }).catch?.(() => {});
        }
        // Auto-swap base token back to SOL unless user said to hold
        if (!args.skip_swap && result.base_mint) {
          try {
            const balances = await getWalletBalances({});
            const token = balances.tokens?.find(t => t.mint === result.base_mint);
            if (token && token.usd >= 0.10) {
              log("executor", `Auto-swapping ${token.symbol || result.base_mint.slice(0, 8)} ($${token.usd.toFixed(2)}) back to SOL`);
              const swapResult = await swapToken({ input_mint: result.base_mint, output_mint: "SOL", amount: token.balance });
              // Tell the model the swap already happened so it doesn't call swap_token again
              result.auto_swapped = true;
              result.auto_swap_note = `Base token already auto-swapped back to SOL (${token.symbol || result.base_mint.slice(0, 8)} → SOL). Do NOT call swap_token again.`;
              if (swapResult?.amount_out) result.sol_received = swapResult.amount_out;
              if (swapResult?.success && swapResult.tx) {
                notifySwap({ inputSymbol: token.symbol || result.base_mint.slice(0, 8), outputSymbol: "SOL", amountIn: token.balance, amountOut: swapResult.amount_out, tx: swapResult.tx, context: "Auto swap setelah close" }).catch(() => {});
              }
            }
          } catch (e) {
            log("executor_warn", `Auto-swap after close failed: ${e.message}`);
          }
        }
        // Dual-sided cascade: when one leg closes, close its sibling(s) too
        const closedPos = getTrackedPosition(args.position_address);
        if (closedPos?.dual_group_id) {
          const siblings = getDualGroupSiblings(args.position_address);
          for (const sib of siblings) {
            if (sib.closed) continue;
            log("executor", `🔀 Dual-sided cascade: closing sibling ${sib.dual_leg} leg ${sib.position.slice(0, 12)} (group ${closedPos.dual_group_id})`);
            try {
              const sibRes = await closePosition({ position_address: sib.position, reason: `Dual-sided cascade: ${closedPos.dual_leg} leg closed (${args.reason || "unknown"})` });
              notifyClose({
                pair: sibRes?.pool_name || sib.pool_name || sib.position.slice(0, 8),
                pnlUsd: sibRes?.pnl_usd ?? 0,
                pnlPct: sibRes?.pnl_pct ?? 0,
                cascade: true,
                leg: sib.dual_leg,
              }).catch(() => {});
            } catch (e) {
              log("executor_warn", `Dual cascade close failed for ${sib.position}: ${e.message}`);
            }
          }
          result.dual_cascade_closed = siblings.filter(s => !s.closed).map(s => s.position);
        }
      } else if (name === "claim_fees") {
        const claimedPos = getTrackedPosition(args.position_address);
        notifyClaim({
          pair: result.pool_name || claimedPos?.pool_name || args.position_address?.slice(0, 8),
          tx: result.txs?.[0] ?? result.tx,
          position: args.position_address,
          pool: result.pool || claimedPos?.pool,
          paper: !!claimedPos?.paper,
          dryRun: !!result.dry_run,
        }).catch(() => {});
        if (config.management.autoSwapAfterClaim && result.base_mint) {
          try {
            const balances = await getWalletBalances({});
            const token = balances.tokens?.find(t => t.mint === result.base_mint);
            if (token && token.usd >= 0.10) {
              log("executor", `Auto-swapping claimed ${token.symbol || result.base_mint.slice(0, 8)} ($${token.usd.toFixed(2)}) back to SOL`);
              const swapResult = await swapToken({ input_mint: result.base_mint, output_mint: "SOL", amount: token.balance });
              if (swapResult?.success && swapResult.tx) {
                notifySwap({ inputSymbol: token.symbol || result.base_mint.slice(0, 8), outputSymbol: "SOL", amountIn: token.balance, amountOut: swapResult.amount_out, tx: swapResult.tx, context: "Auto swap setelah claim" }).catch(() => {});
              }
            }
          } catch (e) {
            log("executor_warn", `Auto-swap after claim failed: ${e.message}`);
          }
        }
      }
    }

    return result;
  } catch (error) {
    const duration = Date.now() - startTime;

    logAction({
      tool: name,
      args,
      error: error.message,
      duration_ms: duration,
      success: false,
    });

    // Return error to LLM so it can decide what to do
    return {
      error: error.message,
      tool: name,
    };
  }
}

/**
 * Run safety checks before executing write operations.
 */
async function runSafetyChecks(name, args) {
  switch (name) {
    case "deploy_rebound_position": {
      const r = config.specialModes?.rebound || {};
      if (!r.enabled) {
        return { pass: false, reason: "Rebound Mode is disabled. Set specialModes.rebound.enabled=true first." };
      }
      if (process.env.DRY_RUN !== "true" && r.dryRunOnly !== false) {
        return { pass: false, reason: "Rebound live deploy blocked by specialModes.rebound.dryRunOnly=true." };
      }

      const dailyLossGuard = evaluateDailyLossGuard();
      if (!dailyLossGuard.pass) return dailyLossGuard;

      const poolThresholds = await validateDeployPoolThresholds(args);
      if (!poolThresholds.pass) return poolThresholds;
      if (poolThresholds.entryMarketData) Object.assign(args, poolThresholds.entryMarketData);

      const tvl = numberOrNull(args.entry_tvl);
      const minLiquidity = Number(r.minLiquidityForRebound ?? 15_000);
      if (tvl != null && tvl < minLiquidity) {
        return { pass: false, reason: `Rebound TVL $${tvl} below minLiquidityForRebound $${minLiquidity}.` };
      }

      const balanceSource = process.env.DRY_RUN === "true" && config.paper?.enabled !== false
        ? getPaperWalletSummary(config.paper?.initialBalanceSol ?? 1)
        : await getWalletBalances();
      const walletSol = Number(balanceSource?.balance_sol ?? balanceSource?.sol ?? 0);
      const maxByPct = walletSol * Number(r.maxPositionSizePct ?? 0.07);
      const defaultAmountY = Math.max(0.01, Math.min(Number(r.maxDeployAmountSol ?? 0.5), maxByPct || Number(r.maxDeployAmountSol ?? 0.5)));
      const amountY = Number(args.amount_y ?? args.amount_sol ?? defaultAmountY);
      if (!Number.isFinite(amountY) || amountY <= 0) {
        return { pass: false, reason: "Must provide a positive rebound SOL amount." };
      }
      const maxAllowed = Math.min(Number(r.maxDeployAmountSol ?? amountY), Number(config.risk.maxDeployAmount ?? amountY));
      if (amountY > maxAllowed) {
        return { pass: false, reason: `Rebound amount ${amountY} SOL exceeds cap ${maxAllowed} SOL.` };
      }
      if (Number.isFinite(maxByPct) && maxByPct > 0 && amountY > maxByPct) {
        return {
          pass: false,
          reason: `Rebound amount ${amountY} SOL exceeds maxPositionSizePct cap ${maxByPct.toFixed(4)} SOL.`,
        };
      }

      const positions = await getMyPositions({ force: true });
      if (positions.total_positions >= config.risk.maxPositions) {
        return { pass: false, reason: `Max positions (${config.risk.maxPositions}) reached. Close a position first.` };
      }
      if (positions.positions.some((p) => p.pool === args.pool_address)) {
        return { pass: false, reason: `Already have an open position in pool ${args.pool_address}.` };
      }
      if (args.base_mint && positions.positions.some((p) => p.base_mint === args.base_mint)) {
        return { pass: false, reason: `Already holding base token ${args.base_mint} in another pool.` };
      }

      return { pass: true };
    }

    case "deploy_position": {
      const dailyLossGuard = evaluateDailyLossGuard();
      if (!dailyLossGuard.pass) return dailyLossGuard;

      const poolThresholds = await validateDeployPoolThresholds(args);
      if (!poolThresholds.pass) return poolThresholds;
      if (poolThresholds.entryMarketData) Object.assign(args, poolThresholds.entryMarketData);

      // Reject pools with bin_step out of configured range
      const minStep = config.screening.minBinStep;
      const maxStep = config.screening.maxBinStep;
      if (args.bin_step != null && (args.bin_step < minStep || args.bin_step > maxStep)) {
        return {
          pass: false,
          reason: `bin_step ${args.bin_step} is outside the allowed range of [${minStep}-${maxStep}].`,
        };
      }

      const deployAmountY = Number(args.amount_y ?? args.amount_sol ?? 0);
      const deployAmountX = Number(args.amount_x ?? 0);
      if (Number.isFinite(deployAmountX) && deployAmountX > 0) {
        return {
          pass: false,
          reason: "This agent only supports single-side SOL deploys. Use amount_y/amount_sol and keep amount_x=0.",
        };
      }
      const requestedBinsBelow = Number(args.bins_below ?? config.strategy.defaultBinsBelow ?? config.strategy.minBinsBelow);
      const requestedBinsAbove = Number(args.bins_above ?? 0);
      const minBinsBelow = Math.max(MIN_SAFE_BINS_BELOW, Number(config.strategy.minBinsBelow ?? MIN_SAFE_BINS_BELOW));
      const isSingleSidedSol = deployAmountY > 0 && deployAmountX <= 0;
      const isDualLeg = args._dual_group_id != null;
      const requestedTotalBins = requestedBinsBelow + requestedBinsAbove;
      const requestedVolatility = args.volatility == null ? null : Number(args.volatility);
      if (args.volatility != null && (!Number.isFinite(requestedVolatility) || requestedVolatility <= 0)) {
        return {
          pass: false,
          reason: `volatility ${args.volatility} is invalid. Refusing deploy because the volatility feed is unusable.`,
        };
      }
      if (
        args.downside_pct == null &&
        args.upside_pct == null &&
        (
          !Number.isFinite(requestedBinsBelow) ||
          !Number.isFinite(requestedBinsAbove) ||
          !Number.isInteger(requestedBinsBelow) ||
          !Number.isInteger(requestedBinsAbove) ||
          requestedBinsBelow < 0 ||
          requestedBinsAbove < 0 ||
          requestedTotalBins < minBinsBelow
        )
      ) {
        return {
          pass: false,
          reason: `deploy range ${requestedTotalBins} total bins is below minimum ${minBinsBelow}. Refusing 1-bin/tiny-range deploy.`,
        };
      }
      if (
        isSingleSidedSol &&
        args.downside_pct == null &&
        (!Number.isFinite(requestedBinsBelow) || !Number.isInteger(requestedBinsBelow) || requestedBinsBelow < minBinsBelow)
      ) {
        return {
          pass: false,
          reason: `bins_below ${args.bins_below ?? "missing"} is below minimum ${minBinsBelow}. Refusing 1-bin/tiny-range deploy.`,
        };
      }
      if (
        isSingleSidedSol &&
        !isDualLeg &&
        args.upside_pct == null &&
        (!Number.isFinite(requestedBinsAbove) || !Number.isInteger(requestedBinsAbove) || requestedBinsAbove !== 0)
      ) {
        return {
          pass: false,
          reason: "Single-side SOL deploy must use bins_above=0.",
        };
      }

      // Check position count limit + duplicate pool guard — force fresh scan to avoid stale cache
      const positions = await getMyPositions({ force: true });
      // For maxPositions: count dual groups as 1 logical position
      let logicalPositionCount = positions.total_positions;
      if (config.dualSided?.enabled) {
        const dualGroups = new Set();
        for (const p of positions.positions) {
          const tracked = getTrackedPosition(p.position);
          if (tracked?.dual_group_id) dualGroups.add(tracked.dual_group_id);
        }
        // Each dual group has 2 positions but counts as 1 logical
        logicalPositionCount = positions.total_positions - dualGroups.size;
      }
      if (logicalPositionCount >= config.risk.maxPositions) {
        return {
          pass: false,
          reason: `Max positions (${config.risk.maxPositions}) reached (${logicalPositionCount} logical). Close a position first.`,
        };
      }
      const alreadyInPool = positions.positions.some(
        (p) => p.pool === args.pool_address
      );
      // Allow same-pool deploy for the second leg of a dual-sided deploy
      if (alreadyInPool && !isDualLeg) {
        return {
          pass: false,
          reason: `Already have an open position in pool ${args.pool_address}. Cannot open duplicate.`,
        };
      }

      // Block same base token across different pools (skip for dual legs — same pool same token)
      if (args.base_mint && !isDualLeg) {
        const alreadyHasMint = positions.positions.some(
          (p) => p.base_mint === args.base_mint
        );
        if (alreadyHasMint) {
          return {
            pass: false,
            reason: `Already holding base token ${args.base_mint} in another pool. One position per token only.`,
          };
        }
      }

      // Check amount limits
      const amountY = deployAmountY;
      if (!Number.isFinite(amountY) || amountY <= 0) {
        return {
          pass: false,
          reason: `Must provide a positive SOL amount (amount_y).`,
        };
      }

      const minDeploy = Math.max(0.1, config.management.deployAmountSol);
      if (amountY < minDeploy) {
        return {
          pass: false,
          reason: `Amount ${amountY} SOL is below the minimum deploy amount (${minDeploy} SOL). Use at least ${minDeploy} SOL.`,
        };
      }
      if (amountY > config.risk.maxDeployAmount) {
        return {
          pass: false,
          reason: `SOL amount ${amountY} exceeds maximum allowed per position (${config.risk.maxDeployAmount}).`,
        };
      }

      // Check SOL balance
      if (process.env.DRY_RUN !== "true") {
        const balance = await getWalletBalances();
        const gasReserve = config.management.gasReserve;
        const minRequired = amountY + gasReserve;
        if (balance.sol < minRequired) {
          return {
            pass: false,
            reason: `Insufficient SOL: have ${balance.sol} SOL, need ${minRequired} SOL (${amountY} deploy + ${gasReserve} gas reserve).`,
          };
        }
      }

      return { pass: true };
    }

    case "swap_token": {
      // Basic check — prevent swapping when DRY_RUN is true
      // (handled inside swapToken itself, but belt-and-suspenders)
      return { pass: true };
    }

    case "self_update": {
      if (process.env.ALLOW_SELF_UPDATE !== "true") {
        return {
          pass: false,
          reason: "self_update is disabled by default. Set ALLOW_SELF_UPDATE=true locally if you really want to enable it.",
        };
      }
      if (!process.stdin.isTTY) {
        return {
          pass: false,
          reason: "self_update is only allowed from a local interactive TTY session, not from Telegram or background automation.",
        };
      }
      return { pass: true };
    }

    default:
      return { pass: true };
  }
}

/**
 * Summarize a result for logging (truncate large responses).
 */
function summarizeResult(result) {
  const str = JSON.stringify(result);
  if (str.length > 1000) {
    return str.slice(0, 1000) + "...(truncated)";
  }
  return result;
}
