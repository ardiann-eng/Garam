import fs from "fs";
import { REPO_ROOT, repoPath } from "./repo-root.js";
import { getScreeningDefaultsForTimeframe, normalizeTimeframe, scaleScreeningToTimeframe, TIMEFRAME_SCREENING_SCALES } from "./screening-scales.js";

export { REPO_ROOT, repoPath, getScreeningDefaultsForTimeframe, normalizeTimeframe, scaleScreeningToTimeframe, TIMEFRAME_SCREENING_SCALES };

const USER_CONFIG_PATH = repoPath("user-config.json");
const DEFAULT_HIVEMIND_URL = "https://api.agentmeridian.xyz";
const DEFAULT_AGENT_MERIDIAN_API_URL = "https://api.agentmeridian.xyz/api";
const DEFAULT_AGENT_MERIDIAN_PUBLIC_KEY = "bWVyaWRpYW4taXMtdGhlLWJlc3QtYWdlbnRz";
const DEFAULT_HIVEMIND_API_KEY = DEFAULT_AGENT_MERIDIAN_PUBLIC_KEY;

const u = fs.existsSync(USER_CONFIG_PATH)
  ? JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8"))
  : {};
export const MIN_SAFE_BINS_BELOW = 35;

function numericConfig(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

const legacyBinsBelow = numericConfig(u.binsBelow);
const configuredMinBinsBelow = numericConfig(u.minBinsBelow) ?? MIN_SAFE_BINS_BELOW;
const configuredMaxBinsBelow = numericConfig(u.maxBinsBelow)
  ?? (legacyBinsBelow != null ? Math.max(legacyBinsBelow, configuredMinBinsBelow) : 69);
const configuredDefaultBinsBelow = numericConfig(u.defaultBinsBelow) ?? legacyBinsBelow ?? configuredMaxBinsBelow;
const strategyMinBinsBelow = Math.max(MIN_SAFE_BINS_BELOW, Math.round(configuredMinBinsBelow));
const strategyMaxBinsBelow = Math.max(strategyMinBinsBelow, Math.round(configuredMaxBinsBelow));
const strategyDefaultBinsBelow = Math.max(
  strategyMinBinsBelow,
  Math.min(strategyMaxBinsBelow, Math.round(configuredDefaultBinsBelow)),
);

// Apply wallet/RPC from user-config if not already in env
if (u.rpcUrl)    process.env.RPC_URL            ||= u.rpcUrl;
if (u.walletKey) process.env.WALLET_PRIVATE_KEY ||= u.walletKey;
if (u.llmModel)  process.env.LLM_MODEL          ||= u.llmModel;
if (u.llmBaseUrl) process.env.LLM_BASE_URL      ||= u.llmBaseUrl;
if (u.llmApiKey)  process.env.LLM_API_KEY       ||= u.llmApiKey;
if (u.dryRun !== undefined) process.env.DRY_RUN ||= String(u.dryRun);
if (u.publicApiKey) process.env.PUBLIC_API_KEY ||= u.publicApiKey;
if (u.agentMeridianApiUrl) process.env.AGENT_MERIDIAN_API_URL ||= u.agentMeridianApiUrl;
if (u.telegramChatId) process.env.TELEGRAM_CHAT_ID ||= String(u.telegramChatId);
if (u.birdeyeApiKey) process.env.BIRDEYE_API_KEY ||= u.birdeyeApiKey;

const indicatorUserConfig = u.chartIndicators ?? {};
const exitLogicUserConfig = u.exitLogic ?? {};

// Optional standalone GMGN config file (mirrors user-config layering)
const GMGN_CONFIG_PATH = repoPath("gmgn-config.json");
const gmgnUserConfig = fs.existsSync(GMGN_CONFIG_PATH)
  ? JSON.parse(fs.readFileSync(GMGN_CONFIG_PATH, "utf8"))
  : {};
if (gmgnUserConfig.apiKey || u.gmgnApiKey) {
  process.env.GMGN_API_KEY ||= gmgnUserConfig.apiKey || u.gmgnApiKey;
}

function nonEmptyString(...values) {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

export const config = {
  // ─── Risk Limits ─────────────────────────
  risk: {
    maxPositions:    u.maxPositions    ?? 3,
    maxDeployAmount: u.maxDeployAmount ?? 50,
    dailyLossGuardEnabled: u.dailyLossGuardEnabled ?? false,
    dailyLossLimitPct: Number(u.dailyLossLimitPct ?? 15),
    dailyLossGuardLookbackHours: Number(u.dailyLossGuardLookbackHours ?? 24),
    dailyLossGuardMinClosedPositions: Number(u.dailyLossGuardMinClosedPositions ?? 2),
  },

  exitLogic: {
    rsiMacd: {
      enabled: exitLogicUserConfig.rsiMacd?.enabled ?? false,
      rsiThreshold: Number(exitLogicUserConfig.rsiMacd?.rsiThreshold ?? 70),
      useMacd: exitLogicUserConfig.rsiMacd?.useMacd ?? true,
      minPnlPct: Number(exitLogicUserConfig.rsiMacd?.minPnlPct ?? 0),
      requirePriorDrawdown: exitLogicUserConfig.rsiMacd?.requirePriorDrawdown ?? false,
      minPriorDrawdownPct: Number(exitLogicUserConfig.rsiMacd?.minPriorDrawdownPct ?? -5),
      minAgeMinutes: Number(exitLogicUserConfig.rsiMacd?.minAgeMinutes ?? 0),
    },
    safetyExit: {
      enabled: exitLogicUserConfig.safetyExit?.enabled ?? false,
      maxDrawdownTriggerPct: Number(exitLogicUserConfig.safetyExit?.maxDrawdownTriggerPct ?? -8),
      newTakeProfitPct: Number(exitLogicUserConfig.safetyExit?.newTakeProfitPct ?? 0),
      conservativeModeOnly: exitLogicUserConfig.safetyExit?.conservativeModeOnly ?? true,
      conservativeMode: exitLogicUserConfig.safetyExit?.conservativeMode ?? /^(safe|conservative)/i.test(String(u.preset || "")),
    },
  },

  // ─── Pool Screening Thresholds ───────────
  screening: {
    excludeHighSupplyConcentration: u.excludeHighSupplyConcentration ?? true,
    minFeeActiveTvlRatio: u.minFeeActiveTvlRatio ?? 0.05,
    minTvl:            u.minTvl            ?? 10_000,
    maxTvl:            u.maxTvl !== undefined ? u.maxTvl : 150_000,
    minVolume:         u.minVolume         ?? 500,
    minOrganic:        u.minOrganic        ?? 60,
    minQuoteOrganic:   u.minQuoteOrganic   ?? 60,
    minHolders:        u.minHolders        ?? 500,
    minMcap:           u.minMcap           ?? 150_000,
    maxMcap:           u.maxMcap           ?? 10_000_000,
    minBinStep:        u.minBinStep        ?? 80,
    maxBinStep:        u.maxBinStep        ?? 125,
    timeframe:         u.timeframe         ?? "5m",
    category:          u.category          ?? "trending",
    minTokenFeesSol:   u.minTokenFeesSol   ?? 30,  // global fees paid (priority+jito tips). below = bundled/scam
    useDiscordSignals: u.useDiscordSignals ?? false,
    discordSignalMode: u.discordSignalMode ?? "merge", // merge | only
    avoidPvpSymbols:   u.avoidPvpSymbols   ?? true, // avoid exact-symbol rivals with real active pools
    blockPvpSymbols:   u.blockPvpSymbols   ?? false, // hard-filter PVP rivals before the LLM sees them
    maxBotHoldersPct:  u.maxBotHoldersPct  ?? 30,  // max bot holder addresses % (Jupiter audit)
    maxTop10Pct:       u.maxTop10Pct       ?? 60,  // max top 10 holders concentration
    allowedLaunchpads: u.allowedLaunchpads ?? [],  // allow-list launchpads, [] = no allow-list
    blockedLaunchpads:  u.blockedLaunchpads  ?? [],  // e.g. ["letsbonk.fun", "pump.fun"]
    minTokenAgeHours:   u.minTokenAgeHours   ?? null, // null = no minimum
    maxTokenAgeHours:   u.maxTokenAgeHours   ?? null, // null = no maximum
    migratedPumpfunMode: u.migratedPumpfunMode ?? false,
    migratedPumpfunMaxMigrationAgeHours: u.migratedPumpfunMaxMigrationAgeHours ?? null,
    migratedPumpfunMinMigrationAgeMinutes: u.migratedPumpfunMinMigrationAgeMinutes ?? 30,
    migratedPumpfunUseTokenAgeFallback: u.migratedPumpfunUseTokenAgeFallback ?? false,
  },

  telegramNotifications: {
    quietMode: u.telegramQuietMode ?? true,
    notifyScreeningStart: u.telegramNotifyScreeningStart ?? false,
    notifyManagementStart: u.telegramNotifyManagementStart ?? false,
    notifyNoCandidate: u.telegramNotifyNoCandidate ?? false,
    notifyNoPositionManagement: u.telegramNotifyNoPositionManagement ?? false,
    notifyAiSkipped: u.telegramNotifyAiSkipped ?? false,
    duplicateCooldownMin: Number(u.telegramDuplicateCooldownMin ?? 90),
    noCandidateDigestEvery: Number(u.telegramNoCandidateDigestEvery ?? 5),
    compactNoDeploy: u.telegramCompactNoDeploy ?? true,
  },

  screeningSources: {
    externalSourceMode: u.externalSourceMode ?? "merge", // merge | only | off
    externalResolveLimit: Number(u.externalResolveLimit ?? 30),
    externalPoolMinTvl: Number(u.externalPoolMinTvl ?? 5_000),
    birdeyeTrendingEnabled: u.birdeyeTrendingEnabled ?? false,
    birdeyeApiKey: nonEmptyString(u.birdeyeApiKey, process.env.BIRDEYE_API_KEY),
    birdeyeTrendingLimit: Number(u.birdeyeTrendingLimit ?? 25),
    dexscreenerBoostsEnabled: u.dexscreenerBoostsEnabled ?? true,
    dexscreenerBoostsLimit: Number(u.dexscreenerBoostsLimit ?? 20),
  },

  // ─── Position Management ────────────────
  management: {
    minClaimAmount:        u.minClaimAmount        ?? 5,
    autoSwapAfterClaim:    u.autoSwapAfterClaim    ?? false,
    outOfRangeBinsToClose: u.outOfRangeBinsToClose ?? 10,
    outOfRangeWaitMinutes: u.outOfRangeWaitMinutes ?? 30,
    oorCooldownTriggerCount: u.oorCooldownTriggerCount ?? 3,
    oorCooldownHours:       u.oorCooldownHours       ?? 12,
    repeatDeployCooldownEnabled: u.repeatDeployCooldownEnabled ?? true,
    repeatDeployCooldownTriggerCount: u.repeatDeployCooldownTriggerCount ?? 3,
    repeatDeployCooldownHours: u.repeatDeployCooldownHours ?? 12,
    repeatDeployCooldownScope: u.repeatDeployCooldownScope ?? "token", // pool | token | both
    repeatDeployCooldownMinFeeEarnedPct: u.repeatDeployCooldownMinFeeEarnedPct ?? u.repeatDeployCooldownMinFeeYieldPct ?? 0,
    minVolumeToRebalance:  u.minVolumeToRebalance  ?? 1000,
    stopLossPct:           u.stopLossPct           ?? u.emergencyPriceDropPct ?? -50,
    takeProfitPct:         u.takeProfitPct         ?? u.takeProfitFeePct ?? 5,
    minFeePerTvl24h:       u.minFeePerTvl24h       ?? 7,
    minHoldMinutes:        u.minHoldMinutes        ?? 0,    // block all close rules (except stop loss) before this age
    oorProfitExtraWaitMinutes: Number(u.oorProfitExtraWaitMinutes ?? 5), // extra patience for profitable OOR-above positions
    minAgeBeforeYieldCheck: u.minAgeBeforeYieldCheck ?? 60, // minutes before low yield can trigger close
    fastOorProfitExitEnabled: u.fastOorProfitExitEnabled ?? false,
    fastOorProfitWaitMinutes: Number(u.fastOorProfitWaitMinutes ?? 10),
    fastOorProfitMinPnlPct: Number(u.fastOorProfitMinPnlPct ?? 2),
    dumpOorEmergencyEnabled: u.dumpOorEmergencyEnabled ?? false,
    dumpOorWaitMinutes: Number(u.dumpOorWaitMinutes ?? 5),
    dumpOorMaxLossPct: Number(u.dumpOorMaxLossPct ?? -5),
    feeDecayExitEnabled: u.feeDecayExitEnabled ?? false,
    feeDecayMinAgeMinutes: Number(u.feeDecayMinAgeMinutes ?? 30),
    feeDecayDropPct: Number(u.feeDecayDropPct ?? 50),
    feeDecayMinPeakFeePerTvl24h: Number(u.feeDecayMinPeakFeePerTvl24h ?? u.minFeePerTvl24h ?? 7),
    minSolToOpen:          u.minSolToOpen          ?? 0.55,
    deployAmountSol:       u.deployAmountSol       ?? 0.5,
    gasReserve:            u.gasReserve            ?? 0.2,
    positionSizePct:       u.positionSizePct       ?? 0.35,
    // Trailing take-profit
    trailingTakeProfit:    u.trailingTakeProfit    ?? true,
    trailingTriggerPct:    u.trailingTriggerPct    ?? 3,    // activate trailing at X% PnL
    trailingDropPct:       u.trailingDropPct       ?? 1.5,  // close when drops X% from peak
    pnlSanityMaxDiffPct:   u.pnlSanityMaxDiffPct   ?? 5,    // max allowed diff between reported and derived pnl % before ignoring a tick
    // SOL mode — positions, PnL, and balances reported in SOL instead of USD
    solMode:               u.solMode               ?? false,
  },

  // ─── Strategy Mapping ───────────────────
  strategy: {
    strategy:     u.strategy     ?? "bid_ask",
    minBinsBelow: strategyMinBinsBelow,
    maxBinsBelow: strategyMaxBinsBelow,
    defaultBinsBelow: strategyDefaultBinsBelow,
  },

  // ─── Dual-Sided Mode ─────────────────────
  // Deploys TWO positions per pool: one bid_ask (downside) + one spot (around active bin)
  // grouped under a shared dual_group_id so management treats them as one unit.
  // enabled: false | true | "auto"
  //   false → always single-sided bid_ask
  //   true  → always dual-sided
  //   "auto"→ decides per pool: volatility < autoMaxVolatility → dual, else → single bid_ask
  dualSided: {
    enabled: u.dualSidedEnabled ?? false,
    autoMaxVolatility: Number(u.dualSidedAutoMaxVolatility ?? 3),  // auto mode: dual if vol < this
    bidAskPct: Math.max(50, Math.min(70, Number(u.dualSidedBidAskPct ?? 60))),
    spotPct:   Math.max(30, Math.min(50, Number(u.dualSidedSpotPct ?? 40))),
    spotBinsAbove: Number(u.dualSidedSpotBinsAbove ?? 20),
    spotBinsBelow: Number(u.dualSidedSpotBinsBelow ?? 20),
    spotSwapRatio: Math.max(0.2, Math.min(0.8, Number(u.dualSidedSpotSwapRatio ?? 0.5))), // % of spot SOL swapped to token X
    paperSlippagePct: Number(u.dualSidedPaperSlippagePct ?? 1.0),  // simulated slippage for paper swaps
  },

  paper: {
    enabled: u.paperTradingEnabled ?? true,
    learningWeight: Number(u.paperLearningWeight ?? 0.35),
    requiresWalletBalance: u.paperRequiresWalletBalance ?? true,
    initialBalanceSol: Number(u.paperInitialBalanceSol ?? 1),
  },

  specialModes: {
    rebound: {
      enabled: u.specialModes?.rebound?.enabled ?? false,
      minDropPct: Number(u.specialModes?.rebound?.minDropPct ?? 35),
      maxDropPct: Number(u.specialModes?.rebound?.maxDropPct ?? 70),
      minVolume: Number(u.specialModes?.rebound?.minVolume ?? 5_000),
      minVolumeTrendRatio: Number(u.specialModes?.rebound?.minVolumeTrendRatio ?? 0.6),
      minLiquidityForRebound: Number(u.specialModes?.rebound?.minLiquidityForRebound ?? 15_000),
      minFeeActiveTvlRatio: Number(u.specialModes?.rebound?.minFeeActiveTvlRatio ?? 0.05),
      minHypeScore: Number(u.specialModes?.rebound?.minHypeScore ?? 20),
      requireExternalSignal: u.specialModes?.rebound?.requireExternalSignal ?? true,
      cooldownMinutes: Number(u.specialModes?.rebound?.cooldownMinutes ?? 180),
      maxPositionSizePct: Number(u.specialModes?.rebound?.maxPositionSizePct ?? 0.07),
      maxDeployAmountSol: Number(u.specialModes?.rebound?.maxDeployAmountSol ?? 0.5),
      bidAskAllocationPct: Number(u.specialModes?.rebound?.bidAskAllocationPct ?? 50),
      spotAllocationPct: Number(u.specialModes?.rebound?.spotAllocationPct ?? 50),
      upperRangePct: Number(u.specialModes?.rebound?.upperRangePct ?? 150),
      preferAthUpperRange: u.specialModes?.rebound?.preferAthUpperRange ?? true,
      stopLossPct: Number(u.specialModes?.rebound?.stopLossPct ?? -18),
      takeProfitPct: Number(u.specialModes?.rebound?.takeProfitPct ?? 25),
      maxHoldMinutes: Number(u.specialModes?.rebound?.maxHoldMinutes ?? 180),
      minOrganic: Number(u.specialModes?.rebound?.minOrganic ?? 50),
      maxTop10Pct: Number(u.specialModes?.rebound?.maxTop10Pct ?? 60),
      scoreBoost: Number(u.specialModes?.rebound?.scoreBoost ?? 1.15),
      dryRunOnly: u.specialModes?.rebound?.dryRunOnly ?? true,
      allowTwoPositionFallback: u.specialModes?.rebound?.allowTwoPositionFallback ?? true,
    },
  },

  // ─── Scheduling ─────────────────────────
  schedule: {
    managementIntervalMin:  u.managementIntervalMin  ?? 10,
    screeningIntervalMin:   u.screeningIntervalMin   ?? 30,
    healthCheckIntervalMin: u.healthCheckIntervalMin ?? 60,
  },

  // ─── LLM Settings ──────────────────────
  // Two-layer entry timing: slow screening builds a watchlist, this scanner
  // polls only that short list for 5m activity bursts.
  fastScanner: {
    enabled: u.fastScannerEnabled ?? false,
    autoDeploy: u.fastScannerAutoDeploy ?? true,
    timeframe: u.fastScannerTimeframe ?? "5m",
    pollIntervalSec: Number(u.fastScannerPollIntervalSec ?? 30),
    watchlistLimit: Number(u.fastScannerWatchlistLimit ?? 12),
    candidateLimit: Number(u.fastScannerCandidateLimit ?? 50),
    watchlistRefreshMin: Number(u.fastScannerWatchlistRefreshMin ?? 15),
    watchlistCategory: u.fastScannerWatchlistCategory ?? u.category ?? "trending",
    watchlistMinTvl: Number(u.fastScannerWatchlistMinTvl ?? 5_000),
    watchlistMaxTvl: u.fastScannerWatchlistMaxTvl ?? 500_000,
    watchlistMinVolume: Number(u.fastScannerWatchlistMinVolume ?? 500),
    watchlistMinOrganic: Number(u.fastScannerWatchlistMinOrganic ?? 45),
    watchlistMinQuoteOrganic: u.fastScannerWatchlistMinQuoteOrganic === null
      ? null
      : Number(u.fastScannerWatchlistMinQuoteOrganic ?? 60),
    watchlistMinHolders: Number(u.fastScannerWatchlistMinHolders ?? 50),
    watchlistMinMcap: Number(u.fastScannerWatchlistMinMcap ?? 50_000),
    watchlistMaxMcap: Number(u.fastScannerWatchlistMaxMcap ?? 50_000_000),
    watchlistMinBinStep: Number(u.fastScannerWatchlistMinBinStep ?? 10),
    watchlistMaxBinStep: Number(u.fastScannerWatchlistMaxBinStep ?? 125),
    watchlistMinFeeActiveTvlRatio: Number(u.fastScannerWatchlistMinFeeActiveTvlRatio ?? 0.02),
    rollingWindowSec: Number(u.fastScannerRollingWindowSec ?? 300),
    maxConcurrentRequests: Number(u.fastScannerMaxConcurrentRequests ?? 3),
    minSamples: Number(u.fastScannerMinSamples ?? 3),
    minVolume5mUsd: Number(u.fastScannerMinVolume5mUsd ?? Math.max(Number(u.minVolume ?? 0), 5_000)),
    volumeSpikeRatio: Number(u.fastScannerVolumeSpikeRatio ?? 1.8),
    minVolumeDeltaUsd: Number(u.fastScannerMinVolumeDeltaUsd ?? 1_000),
    minSwapCount5m: Number(u.fastScannerMinSwapCount5m ?? 10),
    swapCountSpikeRatio: Number(u.fastScannerSwapCountSpikeRatio ?? 1.4),
    minSwapCountDelta: Number(u.fastScannerMinSwapCountDelta ?? 4),
    buySellImbalanceRatio: Number(u.fastScannerBuySellImbalanceRatio ?? 1.2),
    minPriceChangePct: Number(u.fastScannerMinPriceChangePct ?? 0),
    minTriggerSignals: Number(u.fastScannerMinTriggerSignals ?? 2),
    requireVolumeSpike: u.fastScannerRequireVolumeSpike ?? true,
    triggerCooldownMin: Number(u.fastScannerTriggerCooldownMin ?? 60),
    logEveryTicks: Number(u.fastScannerLogEveryTicks ?? 10),
  },

  llm: {
    temperature: u.temperature ?? 0.373,
    maxTokens:   u.maxTokens   ?? 4096,
    maxSteps:    u.maxSteps    ?? 20,
    managementModel: u.managementModel ?? process.env.LLM_MODEL ?? "openrouter/healer-alpha",
    screeningModel:  u.screeningModel  ?? process.env.LLM_MODEL ?? "openrouter/hunter-alpha",
    generalModel:    u.generalModel    ?? process.env.LLM_MODEL ?? "openrouter/healer-alpha",
  },

  // ─── Darwinian Signal Weighting ───────
  darwin: {
    enabled:        u.darwinEnabled     ?? true,
    windowDays:     u.darwinWindowDays  ?? 60,
    recalcEvery:    u.darwinRecalcEvery ?? 5,    // recalc every N closes
    boostFactor:    u.darwinBoost       ?? 1.05,
    decayFactor:    u.darwinDecay       ?? 0.95,
    weightFloor:    u.darwinFloor       ?? 0.3,
    weightCeiling:  u.darwinCeiling     ?? 2.5,
    minSamples:     u.darwinMinSamples  ?? 10,
  },

  // Adaptive config tuning from closed-position performance.
  // Modes: off | suggest | apply_dry_run | apply_live
  autoTune: {
    enabled:       u.autoTuneEnabled       ?? true,
    mode:          u.autoTuneMode          ?? "suggest",
    minSamples:    u.autoTuneMinSamples    ?? 5,
    maxChangePct:  u.autoTuneMaxChangePct  ?? 0.15,
    recordSuggestions: u.autoTuneRecordSuggestions ?? true,
  },

  // ─── Common Token Mints ────────────────
  // Dedicated AI provider for learning / auto-tune analysis.
  // This is intentionally separate from the main manager/screener LLM.
  learningAi: {
    enabled: u.learningAiEnabled ?? false,
    baseUrl: nonEmptyString(u.learningAiBaseUrl, process.env.LEARNING_AI_BASE_URL),
    apiKey: nonEmptyString(u.learningAiApiKey, process.env.LEARNING_AI_API_KEY),
    model: nonEmptyString(u.learningAiModel, process.env.LEARNING_AI_MODEL, "mimo-v2.5-pro"),
  },

  tokens: {
    SOL:  "So11111111111111111111111111111111111111112",
    USDC: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    USDT: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
  },

  // ─── HiveMind ─────────────────────────
  hiveMind: {
    url: nonEmptyString(u.hiveMindUrl, DEFAULT_HIVEMIND_URL),
    apiKey: nonEmptyString(u.hiveMindApiKey, process.env.HIVEMIND_API_KEY, DEFAULT_HIVEMIND_API_KEY),
    agentId: u.agentId ?? null,
    pullMode: u.hiveMindPullMode ?? "auto",
  },

  api: {
    url: nonEmptyString(u.agentMeridianApiUrl, process.env.AGENT_MERIDIAN_API_URL, DEFAULT_AGENT_MERIDIAN_API_URL),
    publicApiKey: nonEmptyString(u.publicApiKey, process.env.PUBLIC_API_KEY, DEFAULT_AGENT_MERIDIAN_PUBLIC_KEY),
    lpAgentRelayEnabled: u.lpAgentRelayEnabled ?? false,
  },

  // ─── PnL fetcher / poller (public infra: RPC + Meteora deposits + Jupiter) ──
  pnl: {
    // Live position value comes from on-chain reads on this RPC.
    // Defaults to the public pump.helius endpoint so the aggressive poller
    // never burns the main RPC_URL or the LPAgent sponsor budget.
    rpcUrl: nonEmptyString(u.pnlRpcUrl, process.env.PNL_RPC_URL, "https://pump.helius-rpc.com"),
    source: nonEmptyString(u.pnlSource, "rpc"), // rpc | meteora (fallback-only)
    pollIntervalSec: Number(u.pnlPollIntervalSec ?? 3),
    depositCacheTtlSec: Number(u.pnlDepositCacheTtlSec ?? 300),
  },

  // ─── GMGN (fee source for minTokenFeesSol gate) ──────────────
  gmgn: {
    apiKey: nonEmptyString(gmgnUserConfig.apiKey, u.gmgnApiKey, process.env.GMGN_API_KEY),
    baseUrl: nonEmptyString(gmgnUserConfig.baseUrl, u.gmgnBaseUrl, "https://openapi.gmgn.ai"),
    requestDelayMs: Number(gmgnUserConfig.requestDelayMs ?? u.gmgnRequestDelayMs ?? 2500),
    maxRetries: Number(gmgnUserConfig.maxRetries ?? u.gmgnMaxRetries ?? 2),
    // gmgn = use GMGN total_fee for global_fees_sol; jupiter = legacy Jupiter fees
    feeSource: nonEmptyString(gmgnUserConfig.feeSource, u.gmgnFeeSource, "gmgn"),
  },

  jupiter: {
    // Internal Jupiter Ultra settings; override by env only, do not expose in user-config.
    apiKey: process.env.JUPITER_API_KEY ?? "",
    referralAccount:
      process.env.JUPITER_REFERRAL_ACCOUNT ??
      "9MzhDUnq3KxecyPzvhguQMMPbooXQ3VAoCMPDnoijwey",
    referralFeeBps: Number(
      process.env.JUPITER_REFERRAL_FEE_BPS ?? 50,
    ),
  },

  indicators: {
    enabled: indicatorUserConfig.enabled ?? false,
    entryPreset: indicatorUserConfig.entryPreset ?? "supertrend_break",
    exitPreset: indicatorUserConfig.exitPreset ?? "supertrend_break",
    rsiLength: indicatorUserConfig.rsiLength ?? 2,
    intervals: Array.isArray(indicatorUserConfig.intervals)
      ? indicatorUserConfig.intervals
      : ["5_MINUTE"],
    candles: indicatorUserConfig.candles ?? 298,
    rsiOversold: indicatorUserConfig.rsiOversold ?? 30,
    rsiOverbought: indicatorUserConfig.rsiOverbought ?? 80,
    requireAllIntervals: indicatorUserConfig.requireAllIntervals ?? false,
  },
};

/**
 * Compute the optimal deploy amount for a given wallet balance.
 * Scales position size with wallet growth (compounding).
 *
 * Formula: clamp(deployable × positionSizePct, floor=deployAmountSol, ceil=maxDeployAmount)
 *
 * Examples (defaults: gasReserve=0.2, positionSizePct=0.35, floor=0.5):
 *   0.8 SOL wallet → 0.6 SOL deploy  (floor)
 *   2.0 SOL wallet → 0.63 SOL deploy
 *   3.0 SOL wallet → 0.98 SOL deploy
 *   4.0 SOL wallet → 1.33 SOL deploy
 */
export function computeDeployAmount(walletSol) {
  const reserve  = config.management.gasReserve      ?? 0.2;
  const pct      = config.management.positionSizePct ?? 0.35;
  const floor    = config.management.deployAmountSol;
  const ceil     = config.risk.maxDeployAmount;
  const deployable = Math.max(0, walletSol - reserve);
  const dynamic    = deployable * pct;
  const result     = Math.min(ceil, Math.max(floor, dynamic));
  return parseFloat(result.toFixed(2));
}

/**
 * Reload user-config.json and apply updated screening thresholds to the
 * in-memory config object. Called after threshold evolution so the next
 * agent cycle uses the evolved values without a restart.
 */
export function reloadScreeningThresholds() {
  try {
    if (!fs.existsSync(USER_CONFIG_PATH)) return;
    const fresh = JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8"));
    const s = config.screening;
    if (fresh.minFeeActiveTvlRatio != null) s.minFeeActiveTvlRatio = fresh.minFeeActiveTvlRatio;
    if (fresh.minTokenFeesSol  != null) s.minTokenFeesSol  = fresh.minTokenFeesSol;
    if (fresh.maxTop10Pct      != null) s.maxTop10Pct      = fresh.maxTop10Pct;
    if (fresh.useDiscordSignals !== undefined) s.useDiscordSignals = fresh.useDiscordSignals;
    if (fresh.discordSignalMode != null) s.discordSignalMode = fresh.discordSignalMode;
    if (fresh.excludeHighSupplyConcentration !== undefined) s.excludeHighSupplyConcentration = fresh.excludeHighSupplyConcentration;
    if (fresh.minOrganic     != null) s.minOrganic     = fresh.minOrganic;
    if (fresh.minQuoteOrganic != null) s.minQuoteOrganic = fresh.minQuoteOrganic;
    if (fresh.minHolders     != null) s.minHolders     = fresh.minHolders;
    if (fresh.minMcap        != null) s.minMcap        = fresh.minMcap;
    if (fresh.maxMcap        != null) s.maxMcap        = fresh.maxMcap;
    if (fresh.minTvl         != null) s.minTvl         = fresh.minTvl;
    if (fresh.maxTvl         !== undefined) s.maxTvl   = fresh.maxTvl;
    if (fresh.minVolume      != null) s.minVolume      = fresh.minVolume;
    if (fresh.minBinStep     != null) s.minBinStep     = fresh.minBinStep;
    if (fresh.maxBinStep     != null) s.maxBinStep     = fresh.maxBinStep;
    if (fresh.timeframe         != null) s.timeframe         = fresh.timeframe;
    if (fresh.category          != null) s.category          = fresh.category;
    if (fresh.minTokenAgeHours  !== undefined) s.minTokenAgeHours = fresh.minTokenAgeHours;
    if (fresh.maxTokenAgeHours  !== undefined) s.maxTokenAgeHours = fresh.maxTokenAgeHours;
    if (fresh.avoidPvpSymbols   !== undefined) s.avoidPvpSymbols = fresh.avoidPvpSymbols;
    if (fresh.blockPvpSymbols   !== undefined) s.blockPvpSymbols = fresh.blockPvpSymbols;
    if (fresh.maxBotHoldersPct  != null) s.maxBotHoldersPct = fresh.maxBotHoldersPct;
    if (fresh.allowedLaunchpads !== undefined) s.allowedLaunchpads = fresh.allowedLaunchpads;
    if (fresh.blockedLaunchpads !== undefined) s.blockedLaunchpads = fresh.blockedLaunchpads;
    if (fresh.migratedPumpfunMode !== undefined) s.migratedPumpfunMode = fresh.migratedPumpfunMode;
    if (fresh.migratedPumpfunMaxMigrationAgeHours !== undefined) s.migratedPumpfunMaxMigrationAgeHours = fresh.migratedPumpfunMaxMigrationAgeHours;
    if (fresh.migratedPumpfunMinMigrationAgeMinutes !== undefined) s.migratedPumpfunMinMigrationAgeMinutes = fresh.migratedPumpfunMinMigrationAgeMinutes;
    if (fresh.migratedPumpfunUseTokenAgeFallback !== undefined) s.migratedPumpfunUseTokenAgeFallback = fresh.migratedPumpfunUseTokenAgeFallback;
    const minBinsBelow = numericConfig(fresh.minBinsBelow) ?? config.strategy.minBinsBelow;
    const maxBinsBelow = numericConfig(fresh.maxBinsBelow) ?? numericConfig(fresh.binsBelow) ?? config.strategy.maxBinsBelow;
    const defaultBinsBelow = numericConfig(fresh.defaultBinsBelow) ?? numericConfig(fresh.binsBelow) ?? config.strategy.defaultBinsBelow ?? maxBinsBelow;
    config.strategy.minBinsBelow = Math.max(MIN_SAFE_BINS_BELOW, Math.round(minBinsBelow));
    config.strategy.maxBinsBelow = Math.max(config.strategy.minBinsBelow, Math.round(maxBinsBelow));
    config.strategy.defaultBinsBelow = Math.max(
      config.strategy.minBinsBelow,
      Math.min(config.strategy.maxBinsBelow, Math.round(defaultBinsBelow)),
    );
  } catch { /* ignore */ }
}
