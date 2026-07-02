import { config } from "../config.js";
import { log } from "../logger.js";
import { isBlacklisted } from "../token-blacklist.js";
import { isBaseMintOnCooldown, isPoolOnCooldown } from "../pool-memory.js";
import { getPoolDetail } from "./screening.js";

const POOL_DISCOVERY_BASE = "https://pool-discovery-api.datapi.meteora.ag";
const _watchlist = new Map();
const _triggerCooldown = new Map();
let _scanTick = 0;
let _watchlistRefreshedAt = 0;

function num(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function positive(value) {
  const n = num(value);
  return n != null && n >= 0 ? n : null;
}

function median(values) {
  const valid = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!valid.length) return null;
  const mid = Math.floor(valid.length / 2);
  return valid.length % 2 ? valid[mid] : (valid[mid - 1] + valid[mid]) / 2;
}

function ratio(current, baseline) {
  if (!Number.isFinite(current) || !Number.isFinite(baseline) || baseline <= 0) return null;
  return current / baseline;
}

function poolAddress(pool) {
  return pool?.pool || pool?.pool_address || pool?.address || null;
}

function baseMint(pool) {
  return pool?.base?.mint || pool?.base_mint || pool?.token_x?.address || pool?.base_token_address || null;
}

function poolName(pool) {
  return pool?.name || `${pool?.base?.symbol || pool?.token_x?.symbol || "?"}/${pool?.quote?.symbol || pool?.token_y?.symbol || "?"}`;
}

function rawPoolToCandidate(raw, fallback = {}) {
  const address = poolAddress(raw) || poolAddress(fallback);
  return {
    ...fallback,
    pool: address,
    name: raw?.name || fallback?.name || poolName(raw),
    base: {
      ...(fallback?.base || {}),
      symbol: raw?.token_x?.symbol ?? fallback?.base?.symbol,
      mint: raw?.token_x?.address ?? fallback?.base?.mint ?? fallback?.base_mint,
    },
    quote: {
      ...(fallback?.quote || {}),
      symbol: raw?.token_y?.symbol ?? fallback?.quote?.symbol,
      mint: raw?.token_y?.address ?? fallback?.quote?.mint,
    },
    bin_step: num(raw?.dlmm_params?.bin_step) ?? fallback?.bin_step ?? null,
    base_fee: num(raw?.base_fee ?? raw?.fee_pct) ?? fallback?.base_fee ?? null,
    fee_pct: num(raw?.fee_pct) ?? fallback?.fee_pct ?? null,
    tvl: positive(raw?.tvl) ?? fallback?.tvl ?? null,
    active_tvl: positive(raw?.active_tvl) ?? fallback?.active_tvl ?? null,
    volume_window: positive(raw?.volume) ?? fallback?.volume_window ?? null,
    fee_window: positive(raw?.fee) ?? fallback?.fee_window ?? null,
    fee_active_tvl_ratio: num(raw?.fee_active_tvl_ratio) ?? fallback?.fee_active_tvl_ratio ?? fallback?.fee_tvl_ratio ?? null,
    volatility: num(raw?.volatility) ?? fallback?.volatility ?? null,
    organic_score: Math.round(num(raw?.token_x?.organic_score ?? raw?.base_token_organic_score) ?? fallback?.organic_score ?? 0),
    holders: num(raw?.base_token_holders ?? raw?.token_x?.holders) ?? fallback?.holders ?? null,
    mcap: positive(raw?.token_x?.market_cap ?? raw?.base_token_market_cap) ?? fallback?.mcap ?? null,
    token_age_hours: raw?.token_x?.created_at
      ? Math.floor((Date.now() - Number(raw.token_x.created_at)) / 3_600_000)
      : fallback?.token_age_hours ?? null,
    migration_age_hours: num(fallback?.migration_age_hours),
    dev: raw?.token_x?.dev || fallback?.dev || null,
  };
}

function metricFromRaw(raw, fallback = {}) {
  const buyVolume = positive(
    raw?.buy_volume ??
    raw?.volume_buy ??
    raw?.buy_volume_usd ??
    raw?.buyVolume ??
    raw?.buyVolumeUsd,
  );
  const sellVolume = positive(
    raw?.sell_volume ??
    raw?.volume_sell ??
    raw?.sell_volume_usd ??
    raw?.sellVolume ??
    raw?.sellVolumeUsd,
  );
  const buyCount = positive(raw?.buy_count ?? raw?.buys ?? raw?.buy_tx_count ?? raw?.buyTxCount);
  const sellCount = positive(raw?.sell_count ?? raw?.sells ?? raw?.sell_tx_count ?? raw?.sellTxCount);

  return {
    at: Date.now(),
    pool: poolAddress(raw) || poolAddress(fallback),
    name: raw?.name || fallback?.name || poolName(fallback),
    volume5mUsd: positive(raw?.volume ?? raw?.volume_5m ?? raw?.volume_window ?? fallback?.volume_window),
    fee5mUsd: positive(raw?.fee ?? raw?.fee_5m ?? raw?.fee_window ?? fallback?.fee_window),
    tvlUsd: positive(raw?.tvl ?? raw?.active_tvl ?? fallback?.tvl ?? fallback?.active_tvl),
    feeActiveTvlRatio: num(raw?.fee_active_tvl_ratio ?? fallback?.fee_active_tvl_ratio ?? fallback?.fee_tvl_ratio),
    volatility: num(raw?.volatility ?? fallback?.volatility),
    swapCount: positive(raw?.swap_count ?? raw?.swaps ?? raw?.tx_count ?? raw?.txCount),
    uniqueTraders: positive(raw?.unique_traders ?? raw?.traders),
    buyVolumeUsd: buyVolume,
    sellVolumeUsd: sellVolume,
    buyCount,
    sellCount,
    priceChangePct: num(raw?.pool_price_change_pct ?? raw?.price_change_pct ?? raw?.priceChangePct),
    volumeChangePct: num(raw?.volume_change_pct ?? raw?.volumeChangePct),
    feeChangePct: num(raw?.fee_change_pct ?? raw?.feeChangePct),
  };
}

function scannerConfig() {
  return config.fastScanner || {};
}

function watchlistThresholds() {
  const cfg = scannerConfig();
  const s = config.screening || {};
  const quoteOrganicRaw = Object.prototype.hasOwnProperty.call(cfg, "watchlistMinQuoteOrganic")
    ? cfg.watchlistMinQuoteOrganic
    : (s.minQuoteOrganic ?? 60);
  return {
    candidateLimit: Math.max(Number(cfg.watchlistLimit ?? 12), Number(cfg.candidateLimit ?? 50)),
    refreshMin: Math.max(1, Number(cfg.watchlistRefreshMin ?? 15)),
    minTvl: Number(cfg.watchlistMinTvl ?? 5_000),
    maxTvl: cfg.watchlistMaxTvl ?? s.maxTvl ?? null,
    minVolume: Number(cfg.watchlistMinVolume ?? 500),
    minOrganic: Number(cfg.watchlistMinOrganic ?? 45),
    minQuoteOrganic: quoteOrganicRaw == null ? null : Number(quoteOrganicRaw),
    minHolders: Number(cfg.watchlistMinHolders ?? 50),
    minMcap: Number(cfg.watchlistMinMcap ?? 50_000),
    maxMcap: Number(cfg.watchlistMaxMcap ?? 50_000_000),
    minBinStep: Number(cfg.watchlistMinBinStep ?? 10),
    maxBinStep: Number(cfg.watchlistMaxBinStep ?? 125),
    minFeeActiveTvlRatio: Number(cfg.watchlistMinFeeActiveTvlRatio ?? 0.02),
    timeframe: cfg.timeframe || s.timeframe || "5m",
    category: cfg.watchlistCategory || s.category || "trending",
  };
}

function scoreWatchlistPool(pool) {
  const feeTvl = Number(pool?.fee_active_tvl_ratio || 0);
  const volume = Number(pool?.volume || 0);
  const organic = Number(pool?.token_x?.organic_score || 0);
  const tvl = Number(pool?.active_tvl ?? pool?.tvl ?? 0);
  const swaps = Number(pool?.swap_count || 0);
  return feeTvl * 2000 + Math.log10(volume + 1) * 20 + organic + Math.log10(tvl + 1) * 10 + swaps;
}

async function fetchFastWatchlistPools() {
  const t = watchlistThresholds();
  const filters = [
    "base_token_has_critical_warnings=false",
    "quote_token_has_critical_warnings=false",
    config.screening?.excludeHighSupplyConcentration !== false ? "base_token_has_high_supply_concentration=false" : null,
    "pool_type=dlmm",
    Number.isFinite(t.minMcap) ? `base_token_market_cap>=${t.minMcap}` : null,
    Number.isFinite(t.maxMcap) ? `base_token_market_cap<=${t.maxMcap}` : null,
    Number.isFinite(t.minHolders) ? `base_token_holders>=${t.minHolders}` : null,
    Number.isFinite(t.minVolume) ? `volume>=${t.minVolume}` : null,
    Number.isFinite(t.minTvl) ? `tvl>=${t.minTvl}` : null,
    t.maxTvl != null && Number.isFinite(Number(t.maxTvl)) ? `tvl<=${Number(t.maxTvl)}` : null,
    Number.isFinite(t.minBinStep) ? `dlmm_bin_step>=${t.minBinStep}` : null,
    Number.isFinite(t.maxBinStep) ? `dlmm_bin_step<=${t.maxBinStep}` : null,
    Number.isFinite(t.minFeeActiveTvlRatio) ? `fee_active_tvl_ratio>=${t.minFeeActiveTvlRatio}` : null,
    Number.isFinite(t.minOrganic) ? `base_token_organic_score>=${t.minOrganic}` : null,
    Number.isFinite(t.minQuoteOrganic) ? `quote_token_organic_score>=${t.minQuoteOrganic}` : null,
  ].filter(Boolean).join("&&");

  const url = `${POOL_DISCOVERY_BASE}/pools?` +
    `page_size=${encodeURIComponent(t.candidateLimit)}` +
    `&filter_by=${encodeURIComponent(filters)}` +
    `&timeframe=${encodeURIComponent(t.timeframe)}` +
    `&category=${encodeURIComponent(t.category)}`;

  const res = await fetch(url);
  if (!res.ok) throw new Error(`fast watchlist discovery ${res.status} ${res.statusText}`);
  const data = await res.json();
  const pools = Array.isArray(data?.data) ? data.data : [];
  return pools
    .filter((pool) => {
      const address = pool?.pool_address;
      const mint = baseMint(pool);
      if (!address || !mint) return false;
      if (isBlacklisted(mint)) return false;
      if (isPoolOnCooldown(address) || isBaseMintOnCooldown(mint)) return false;
      return true;
    })
    .sort((a, b) => scoreWatchlistPool(b) - scoreWatchlistPool(a))
    .map((pool) => rawPoolToCandidate(pool));
}

export async function refreshFastScannerWatchlist({ force = false } = {}) {
  const cfg = scannerConfig();
  if (!cfg.enabled) return { refreshed: false, reason: "fast scanner disabled" };
  const refreshMs = watchlistThresholds().refreshMin * 60_000;
  if (!force && _watchlistRefreshedAt && Date.now() - _watchlistRefreshedAt < refreshMs) {
    return { refreshed: false, reason: "watchlist fresh", count: _watchlist.size };
  }

  const candidates = await fetchFastWatchlistPools();
  setFastScannerWatchlist(candidates);
  _watchlistRefreshedAt = Date.now();
  log("fast_scanner", `Discovery watchlist refreshed: ${_watchlist.size}/${candidates.length} pool(s)`);
  return { refreshed: true, count: _watchlist.size };
}

export function setFastScannerWatchlist(candidates = []) {
  const cfg = scannerConfig();
  const limit = Math.max(1, Number(cfg.watchlistLimit ?? 12));
  const next = new Map();

  for (const candidate of (Array.isArray(candidates) ? candidates : []).slice(0, limit)) {
    const address = poolAddress(candidate);
    if (!address || next.has(address)) continue;
    const existing = _watchlist.get(address);
    next.set(address, {
      candidate,
      addedAt: existing?.addedAt ?? Date.now(),
      samples: existing?.samples ?? [],
      lastDetail: existing?.lastDetail ?? null,
      lastError: null,
    });
  }

  _watchlist.clear();
  for (const [address, entry] of next.entries()) _watchlist.set(address, entry);
  if (cfg.enabled && _watchlist.size > 0) {
    log("fast_scanner", `Watchlist refreshed: ${_watchlist.size} pool(s)`);
  }
}

export function getFastScannerWatchlist() {
  return [..._watchlist.entries()].map(([pool, entry]) => ({
    pool,
    name: entry.candidate?.name || pool,
    samples: entry.samples.length,
    added_at: new Date(entry.addedAt).toISOString(),
    last_error: entry.lastError,
  }));
}

function evaluateTrigger(entry, latest) {
  const cfg = scannerConfig();
  const minSamples = Math.max(2, Number(cfg.minSamples ?? 3));
  if (entry.samples.length < minSamples) {
    return { triggered: false, reason: `warming up (${entry.samples.length}/${minSamples} samples)` };
  }

  const previous = entry.samples.slice(0, -1);
  const volumeBaseline = median(previous.map((sample) => sample.volume5mUsd));
  const swapBaseline = median(previous.map((sample) => sample.swapCount));
  const minVolume5mUsd = Math.max(0, Number(cfg.minVolume5mUsd ?? Math.max(Number(config.screening?.minVolume ?? 0), 5_000)));
  const minSwapCount5m = Math.max(0, Number(cfg.minSwapCount5m ?? 10));
  const volumeSpikeRatio = Math.max(1, Number(cfg.volumeSpikeRatio ?? 1.8));
  const swapCountSpikeRatio = Math.max(1, Number(cfg.swapCountSpikeRatio ?? 1.4));
  const minVolumeDeltaUsd = Math.max(0, Number(cfg.minVolumeDeltaUsd ?? 1_000));
  const minSwapCountDelta = Math.max(0, Number(cfg.minSwapCountDelta ?? 4));
  const minTriggerSignals = Math.max(1, Number(cfg.minTriggerSignals ?? 2));
  const buySellImbalanceRatio = Math.max(1, Number(cfg.buySellImbalanceRatio ?? 1.2));
  const minPriceChangePct = Number(cfg.minPriceChangePct ?? 0);

  const volumeRatio = ratio(latest.volume5mUsd, volumeBaseline);
  const volumeDelta = Number.isFinite(latest.volume5mUsd) && Number.isFinite(volumeBaseline)
    ? latest.volume5mUsd - volumeBaseline
    : null;
  const swapRatio = ratio(latest.swapCount, swapBaseline);
  const swapDelta = Number.isFinite(latest.swapCount) && Number.isFinite(swapBaseline)
    ? latest.swapCount - swapBaseline
    : null;

  const signals = [];
  const rejects = [];

  const volumeSpikeOk = volumeRatio != null
    ? volumeRatio >= volumeSpikeRatio
    : (volumeBaseline == null || volumeBaseline <= 0) && latest.volume5mUsd >= minVolumeDeltaUsd;
  const volumeSpike =
    latest.volume5mUsd != null &&
    latest.volume5mUsd >= minVolume5mUsd &&
    volumeSpikeOk &&
    (volumeDelta == null || volumeDelta >= minVolumeDeltaUsd);
  if (volumeSpike) signals.push(volumeRatio != null ? `volume ${volumeRatio.toFixed(2)}x` : "volume from zero");
  else rejects.push(`volume ${Math.round(latest.volume5mUsd ?? 0)} vs baseline ${Math.round(volumeBaseline ?? 0)}`);

  const swapSpikeOk = swapRatio != null
    ? swapRatio >= swapCountSpikeRatio
    : (swapBaseline == null || swapBaseline <= 0) && latest.swapCount >= minSwapCountDelta;
  const swapSpike =
    latest.swapCount != null &&
    latest.swapCount >= minSwapCount5m &&
    swapSpikeOk &&
    (swapDelta == null || swapDelta >= minSwapCountDelta);
  if (swapSpike) signals.push(swapRatio != null ? `swaps ${swapRatio.toFixed(2)}x` : "swaps from zero");

  const buyVolumePressure =
    latest.buyVolumeUsd != null &&
    latest.sellVolumeUsd != null &&
    latest.buyVolumeUsd > 0 &&
    latest.buyVolumeUsd >= Math.max(1, latest.sellVolumeUsd) * buySellImbalanceRatio;
  const buyCountPressure =
    latest.buyCount != null &&
    latest.sellCount != null &&
    latest.buyCount > 0 &&
    latest.buyCount >= Math.max(1, latest.sellCount) * buySellImbalanceRatio;
  if (buyVolumePressure) signals.push(`buy volume ${buySellImbalanceRatio.toFixed(2)}x+`);
  if (buyCountPressure) signals.push(`buy count ${buySellImbalanceRatio.toFixed(2)}x+`);

  const priceMomentum = Number.isFinite(latest.priceChangePct) && latest.priceChangePct >= minPriceChangePct;
  if (priceMomentum) signals.push(`price ${latest.priceChangePct.toFixed(2)}%`);

  if (cfg.requireVolumeSpike !== false && !volumeSpike) {
    return { triggered: false, reason: `volume spike required; ${rejects[0]}`, signals, metrics: latest };
  }
  if (signals.length < minTriggerSignals) {
    return {
      triggered: false,
      reason: `only ${signals.length}/${minTriggerSignals} signal(s): ${signals.join(", ") || "none"}`,
      signals,
      metrics: latest,
    };
  }

  const cooldownMs = Math.max(1, Number(cfg.triggerCooldownMin ?? 60)) * 60_000;
  const lastTriggerAt = _triggerCooldown.get(latest.pool) || 0;
  if (Date.now() - lastTriggerAt < cooldownMs) {
    return {
      triggered: false,
      reason: `cooldown ${Math.ceil((cooldownMs - (Date.now() - lastTriggerAt)) / 60_000)}m`,
      signals,
      metrics: latest,
    };
  }

  _triggerCooldown.set(latest.pool, Date.now());
  return {
    triggered: true,
    reason: signals.join(", "),
    signals,
    metrics: {
      ...latest,
      volumeBaselineUsd: volumeBaseline,
      volumeRatio,
      volumeDeltaUsd: volumeDelta,
      swapBaseline,
      swapRatio,
      swapDelta,
    },
  };
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function scanFastScannerWatchlist() {
  const cfg = scannerConfig();
  if (!cfg.enabled) return { enabled: false, scanned: 0, triggered: [] };
  await refreshFastScannerWatchlist({ force: _watchlist.size === 0 }).catch((error) => {
    log("fast_scanner_warn", `Watchlist discovery refresh failed: ${error.message}`);
  });
  const entries = [..._watchlist.entries()];
  if (!entries.length) return { enabled: true, scanned: 0, triggered: [] };

  _scanTick += 1;
  const timeframe = cfg.timeframe || "5m";
  const windowMs = Math.max(30, Number(cfg.rollingWindowSec ?? 300)) * 1000;
  const concurrency = Math.max(1, Number(cfg.maxConcurrentRequests ?? 3));
  const triggered = [];
  let errors = 0;

  await mapLimit(entries, concurrency, async ([address, entry]) => {
    try {
      const raw = await getPoolDetail({ pool_address: address, timeframe });
      if (!raw) throw new Error("pool detail not found");
      const latest = metricFromRaw(raw, entry.candidate);
      const cutoff = Date.now() - windowMs;
      entry.samples = [...entry.samples.filter((sample) => sample.at >= cutoff), latest];
      entry.lastDetail = raw;
      entry.lastError = null;

      const verdict = evaluateTrigger(entry, latest);
      if (verdict.triggered) {
        const candidate = rawPoolToCandidate(raw, entry.candidate);
        triggered.push({
          pool: address,
          name: candidate.name,
          candidate,
          reason: verdict.reason,
          signals: verdict.signals,
          metrics: verdict.metrics,
        });
        log("fast_scanner", `TRIGGER ${candidate.name || address}: ${verdict.reason}`);
      }
    } catch (error) {
      errors += 1;
      entry.lastError = error.message;
      log("fast_scanner_warn", `${address.slice(0, 8)} scan failed: ${error.message}`);
    }
  });

  const logEveryTicks = Math.max(1, Number(cfg.logEveryTicks ?? 10));
  if (_scanTick % logEveryTicks === 1 || triggered.length > 0 || errors > 0) {
    log(
      "fast_scanner",
      `tick #${_scanTick}: scanned=${entries.length}, triggered=${triggered.length}, errors=${errors}, samples=${entries.map(([, e]) => e.samples.length).join("/")}`,
    );
  }

  return {
    enabled: true,
    scanned: entries.length,
    triggered,
    errors,
    watchlist: getFastScannerWatchlist(),
  };
}
