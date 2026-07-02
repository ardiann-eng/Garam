/**
 * Agent learning system.
 *
 * After each position closes, performance is analyzed and lessons are
 * derived. These lessons are injected into the system prompt so the
 * agent avoids repeating mistakes and doubles down on what works.
 */

import fs from "fs";
import OpenAI from "openai";
import { jsonrepair } from "jsonrepair";
import { log } from "./logger.js";
import { auditPositionClose } from "./audit-log.js";
import { getSharedLessonsForPrompt, pushHiveLesson, pushHivePerformanceEvent } from "./hivemind.js";
import { repoPath } from "./repo-root.js";
import { isEnabled as telegramEnabled, sendMarkdown } from "./telegram.js";

const USER_CONFIG_PATH = repoPath("user-config.json");

const LESSONS_FILE = repoPath("lessons.json");
const MIN_EVOLVE_POSITIONS = 5;   // don't evolve until we have real data
const MAX_CHANGE_PER_STEP  = 0.20; // never shift a threshold more than 20% at once
const PERFORMANCE_SIGNAL_FIELDS = [
  "organic_score",
  "fee_tvl_ratio",
  "volume",
  "mcap",
  "holder_count",
  "smart_wallets_present",
  "narrative_quality",
  "study_win_rate",
  "hive_consensus",
  "volatility",
  "entry_mcap",
  "entry_tvl",
  "entry_volume",
];
const MAX_MANUAL_LESSON_LENGTH = 400;

function sanitizeLessonText(text, maxLen = MAX_MANUAL_LESSON_LENGTH) {
  if (text == null) return null;
  const cleaned = String(text)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[<>`]/g, "")
    .trim()
    .slice(0, maxLen);
  return cleaned || null;
}

function load() {
  if (!fs.existsSync(LESSONS_FILE)) {
    return { lessons: [], performance: [] };
  }
  try {
    return JSON.parse(fs.readFileSync(LESSONS_FILE, "utf8"));
  } catch {
    return { lessons: [], performance: [] };
  }
}

function save(data) {
  fs.writeFileSync(LESSONS_FILE, JSON.stringify(data, null, 2));
}

function buildSignalSnapshot(perf) {
  const snapshot = { ...(perf.signal_snapshot || {}) };
  if (perf.base_mint && snapshot.base_mint == null) snapshot.base_mint = perf.base_mint;
  for (const field of PERFORMANCE_SIGNAL_FIELDS) {
    if (snapshot[field] == null && perf[field] != null) {
      snapshot[field] = perf[field];
    }
  }
  return Object.values(snapshot).some((value) => value != null) ? snapshot : null;
}

// ─── Record Position Performance ──────────────────────────────

/**
 * Call this when a position closes. Captures performance data and
 * derives a lesson if the outcome was notably good or bad.
 *
 * @param {Object} perf
 * @param {string} perf.position       - Position address
 * @param {string} perf.pool           - Pool address
 * @param {string} perf.pool_name      - Pool name (e.g. "Mustard-SOL")
 * @param {string} perf.strategy       - "spot" | "curve" | "bid_ask"
 * @param {number} perf.bin_range      - Bin range used
 * @param {number} perf.bin_step       - Pool bin step
 * @param {number} perf.volatility     - Pool volatility at deploy time
 * @param {number} perf.fee_tvl_ratio  - fee/TVL ratio at deploy time
 * @param {number} perf.organic_score  - Token organic score at deploy time
 * @param {number} perf.amount_sol     - Amount deployed
 * @param {number} perf.fees_earned_usd - Total fees earned
 * @param {number} perf.final_value_usd - Value when closed
 * @param {number} perf.initial_value_usd - Value when opened
 * @param {number} perf.minutes_in_range  - Total minutes position was in range
 * @param {number} perf.minutes_held      - Total minutes position was held
 * @param {string} perf.close_reason   - Why it was closed
 */
export async function recordPerformance(perf) {
  const data = load();

  // Guard against unit-mixed records where a SOL-sized final value is
  // accidentally written into a USD field (e.g. final_value_usd = 2 for a 2 SOL close).
  const suspiciousUnitMix =
    Number.isFinite(perf.initial_value_usd) &&
    Number.isFinite(perf.final_value_usd) &&
    Number.isFinite(perf.amount_sol) &&
    perf.initial_value_usd >= 20 &&
    perf.amount_sol >= 0.25 &&
    perf.final_value_usd > 0 &&
    perf.final_value_usd <= perf.amount_sol * 2;

  if (suspiciousUnitMix) {
    log("lessons_warn", `Skipped suspicious performance record for ${perf.pool_name || perf.pool}: initial=${perf.initial_value_usd}, final=${perf.final_value_usd}, amount_sol=${perf.amount_sol}`);
    return;
  }

  const pnl_usd = (perf.final_value_usd + perf.fees_earned_usd) - perf.initial_value_usd;
  const pnl_pct = perf.initial_value_usd > 0
    ? (pnl_usd / perf.initial_value_usd) * 100
    : 0;
  const range_efficiency = perf.minutes_held > 0
    ? (perf.minutes_in_range / perf.minutes_held) * 100
    : 0;

  const closeReasonText = String(perf.close_reason || "").toLowerCase();
  const suspiciousAbsurdClosedPnl =
    Number.isFinite(pnl_pct) &&
    perf.initial_value_usd >= 20 &&
    pnl_pct <= -90 &&
    !closeReasonText.includes("stop loss");

  if (suspiciousAbsurdClosedPnl) {
    log("lessons_warn", `Skipped absurd closed PnL record for ${perf.pool_name || perf.pool}: pnl_pct=${pnl_pct.toFixed(2)} reason=${perf.close_reason}`);
    return;
  }

  const signalSnapshot = buildSignalSnapshot(perf);
  const entry = {
    ...perf,
    signal_snapshot: signalSnapshot,
    pnl_usd: Math.round(pnl_usd * 100) / 100,
    pnl_pct: Math.round(pnl_pct * 100) / 100,
    range_efficiency: Math.round(range_efficiency * 10) / 10,
    recorded_at: new Date().toISOString(),
  };

  try {
    auditPositionClose(entry);
  } catch (error) {
    log("audit_warn", `Position close audit failed for ${perf.pool_name || perf.pool}: ${error.message}`);
  }

  data.performance.push(entry);

  // Derive and store a lesson
  const lesson = derivLesson(entry);
  if (lesson) {
    data.lessons.push(lesson);
    log("lessons", `New lesson: ${lesson.rule}`);
  }

  save(data);
  if (lesson) {
    void pushHiveLesson(lesson);
  }

  // Update pool-level memory
  if (perf.pool) {
    const { recordPoolDeploy } = await import("./pool-memory.js");
    recordPoolDeploy(perf.pool, {
      pool_name: perf.pool_name,
      base_mint: perf.base_mint,
      deployed_at: perf.deployed_at,
      closed_at: entry.recorded_at,
      pnl_pct: entry.pnl_pct,
      pnl_usd: entry.pnl_usd,
      range_efficiency: entry.range_efficiency,
      minutes_held: perf.minutes_held,
      fees_earned_usd: perf.fees_earned_usd,
      fees_earned_sol: perf.fees_earned_sol,
      fee_earned_pct: perf.initial_value_usd > 0 ? ((perf.fees_earned_usd || 0) / perf.initial_value_usd) * 100 : null,
      close_reason: perf.close_reason,
      strategy: perf.strategy,
      volatility: perf.volatility,
      entry_mcap: perf.entry_mcap,
      entry_tvl: perf.entry_tvl,
      entry_volume: perf.entry_volume,
      exit_mcap: perf.exit_mcap,
      exit_tvl: perf.exit_tvl,
      exit_volume: perf.exit_volume,
    });
  }

  // Evolve thresholds every few closed positions.
  if (data.performance.length % MIN_EVOLVE_POSITIONS === 0) {
    const { config, reloadScreeningThresholds } = await import("./config.js");
    const result = await adaptiveTuneThresholds(data.performance, config);
    if (result?.changes && Object.keys(result.changes).length > 0) {
      if (result.applied) {
        reloadScreeningThresholds();
        log("evolve", `Auto-tune applied thresholds: ${JSON.stringify(result.changes)}`);
      } else {
        log("evolve", `Auto-tune suggested thresholds: ${JSON.stringify(result.changes)}`);
      }
      void notifyAutoTuneToTelegram(result, config, data.performance);
    }

    // Darwinian signal weight recalculation
    if (config.darwin?.enabled) {
      const { recalculateWeights } = await import("./signal-weights.js");
      const wResult = recalculateWeights(data.performance, config);
      if (wResult.changes.length > 0) {
        log("evolve", `Darwin: adjusted ${wResult.changes.length} signal weight(s)`);
      }
    }
  }

  void pushHivePerformanceEvent({
    ...entry,
    base_mint: perf.base_mint || null,
    fees_earned_sol: perf.fees_earned_sol || 0,
    eventId: `close:${perf.position}:${entry.recorded_at}`,
  });

}

/**
 * Derive a lesson from a closed position's performance.
 * Only generates a lesson if the outcome was clearly good or bad.
 */
function derivLesson(perf) {
  const tags = [];
  const feeYieldPct = perf.initial_value_usd > 0
    ? ((perf.fees_earned_usd || 0) / perf.initial_value_usd) * 100
    : 0;

  // Categorize outcome
  const outcome = perf.pnl_pct >= 5 ? "good"
    : (perf.pnl_pct >= 0 && feeYieldPct >= 2) ? "good"
    : perf.pnl_pct >= 0 ? "neutral"
    : perf.pnl_pct >= -5 ? "poor"
    : "bad";

  if (outcome === "neutral") return null; // nothing interesting to learn

  // Build context description with entry/exit market conditions
  const fmtNum = (n) => n == null ? "?" : n >= 1_000_000 ? `${(n/1_000_000).toFixed(1)}M` : n >= 1_000 ? `${(n/1_000).toFixed(0)}K` : String(Math.round(n));
  const contextParts = [
    `${perf.pool_name}`,
    `strategy=${perf.strategy}`,
    `bin_step=${perf.bin_step}`,
    `volatility=${perf.volatility}`,
    `fee_tvl_ratio=${perf.fee_tvl_ratio}`,
    `organic=${perf.organic_score}`,
    `bin_range=${typeof perf.bin_range === 'object' ? JSON.stringify(perf.bin_range) : perf.bin_range}`,
  ];
  if (perf.entry_mcap != null || perf.entry_tvl != null || perf.entry_volume != null) {
    contextParts.push(`entry(mcap=${fmtNum(perf.entry_mcap)}, tvl=${fmtNum(perf.entry_tvl)}, vol=${fmtNum(perf.entry_volume)})`);
  }
  if (perf.exit_mcap != null || perf.exit_tvl != null || perf.exit_volume != null) {
    contextParts.push(`exit(mcap=${fmtNum(perf.exit_mcap)}, tvl=${fmtNum(perf.exit_tvl)}, vol=${fmtNum(perf.exit_volume)})`);
  }
  const context = contextParts.join(", ");

  let rule = "";

  if (outcome === "good" || outcome === "bad") {
    if (perf.range_efficiency < 30 && outcome === "bad") {
      rule = `AVOID: ${perf.pool_name}-type pools (volatility=${perf.volatility}, bin_step=${perf.bin_step}) with strategy="${perf.strategy}" — went OOR ${100 - perf.range_efficiency}% of the time. Consider wider bin_range or bid_ask strategy.`;
      tags.push("oor", perf.strategy, `volatility_${Math.round(perf.volatility)}`);
    } else if (perf.range_efficiency > 80 && outcome === "good") {
      const entryNote = perf.entry_mcap != null ? ` Entry: mcap=${fmtNum(perf.entry_mcap)}, tvl=${fmtNum(perf.entry_tvl)}, vol=${fmtNum(perf.entry_volume)}.` : "";
      rule = `PREFER: ${perf.pool_name}-type pools (volatility=${perf.volatility}, bin_step=${perf.bin_step}) with strategy="${perf.strategy}" — ${perf.range_efficiency}% in-range efficiency, PnL +${perf.pnl_pct}%.${entryNote}`;
      tags.push("efficient", perf.strategy);
    } else if (outcome === "bad" && perf.close_reason?.includes("volume")) {
      rule = `AVOID: Pools with fee_tvl_ratio=${perf.fee_tvl_ratio} that showed volume collapse — fees evaporated quickly. Minimum sustained volume check needed before deploying.`;
      tags.push("volume_collapse");
    } else if (outcome === "good") {
      rule = `WORKED: ${context} → PnL +${perf.pnl_pct}%, range efficiency ${perf.range_efficiency}%.`;
      tags.push("worked");
    } else {
      rule = `FAILED: ${context} → PnL ${perf.pnl_pct}%, range efficiency ${perf.range_efficiency}%. Reason: ${perf.close_reason}.`;
      tags.push("failed");
    }
  }

  if (!rule) return null;

  const closeReasonText = String(perf.close_reason || "").toLowerCase();
  const positiveEvidence =
    feeYieldPct >= 1 ||
    (perf.fees_earned_usd || 0) >= 3 ||
    perf.pnl_pct >= 3;
  const negativeEvidence =
    perf.pnl_pct <= -5 ||
    perf.range_efficiency <= 30 ||
    closeReasonText.includes("out of range") ||
    closeReasonText.includes("oor") ||
    closeReasonText.includes("low yield") ||
    closeReasonText.includes("volume");

  let confidence = 0.35;
  if (outcome === "good") {
    confidence = positiveEvidence ? 0.82 : 0.22;
  } else if (outcome === "bad") {
    confidence = negativeEvidence ? 0.88 : 0.45;
  } else if (outcome === "poor") {
    confidence = negativeEvidence ? 0.68 : 0.32;
  }

  return {
    id: Date.now(),
    rule,
    tags,
    outcome,
    sourceType: "performance",
    confidence: Math.round(confidence * 100) / 100,
    context,
    pnl_pct: perf.pnl_pct,
    fees_earned_usd: perf.fees_earned_usd,
    initial_value_usd: perf.initial_value_usd,
    range_efficiency: perf.range_efficiency,
    close_reason: perf.close_reason,
    pool: perf.pool,
    entry_mcap: perf.entry_mcap ?? null,
    entry_tvl: perf.entry_tvl ?? null,
    entry_volume: perf.entry_volume ?? null,
    exit_mcap: perf.exit_mcap ?? null,
    exit_tvl: perf.exit_tvl ?? null,
    exit_volume: perf.exit_volume ?? null,
    created_at: new Date().toISOString(),
  };
}

// ─── Adaptive Threshold Evolution ──────────────────────────────

const AUTOTUNE_LIMITS = {
  minFeeActiveTvlRatio: { min: 0.01, max: 5 },
  minVolume: { min: 200, max: 100_000 },
  minOrganic: { min: 35, max: 85 },
  minQuoteOrganic: { min: 35, max: 85 },
  minHolders: { min: 100, max: 2_000 },
  maxTop10Pct: { min: 35, max: 70 },
  maxBotHoldersPct: { min: 20, max: 45 },
  defaultBinsBelow: { min: 35, max: 90 },
  maxBinsBelow: { min: 35, max: 100 },
  outOfRangeWaitMinutes: { min: 10, max: 60 },
};

const AUTOTUNE_APPLY_MAP = {
  minFeeActiveTvlRatio: ["screening", "minFeeActiveTvlRatio"],
  minVolume: ["screening", "minVolume"],
  minOrganic: ["screening", "minOrganic"],
  minQuoteOrganic: ["screening", "minQuoteOrganic"],
  minHolders: ["screening", "minHolders"],
  maxTop10Pct: ["screening", "maxTop10Pct"],
  maxBotHoldersPct: ["screening", "maxBotHoldersPct"],
  defaultBinsBelow: ["strategy", "defaultBinsBelow"],
  maxBinsBelow: ["strategy", "maxBinsBelow"],
  outOfRangeWaitMinutes: ["management", "outOfRangeWaitMinutes"],
};

function isOorCloseReason(reason) {
  const text = String(reason || "").toLowerCase();
  return text.includes("out of range") || text.includes("oor") || text.includes("pumped far above range");
}

function isLowYieldCloseReason(reason) {
  const text = String(reason || "").toLowerCase();
  return text.includes("low yield") || text.includes("fee") || text.includes("yield");
}

function isDumpCloseReason(reason) {
  const text = String(reason || "").toLowerCase();
  return text.includes("stop loss") || text.includes("dump") || text.includes("rug") || text.includes("price drop");
}

function feeYieldPct(perf) {
  const initial = Number(perf.initial_value_usd ?? 0);
  if (!Number.isFinite(initial) || initial <= 0) return 0;
  return ((Number(perf.fees_earned_usd ?? 0) || 0) / initial) * 100;
}

function persistAutoTuneChanges(changes, positionsAtEvolution) {
  let userConfig = {};
  if (fs.existsSync(USER_CONFIG_PATH)) {
    try { userConfig = JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8")); } catch { /* ignore */ }
  }
  Object.assign(userConfig, changes);
  userConfig._lastAutoTune = new Date().toISOString();
  userConfig._positionsAtAutoTune = positionsAtEvolution;
  fs.writeFileSync(USER_CONFIG_PATH, JSON.stringify(userConfig, null, 2));
}

function applyAutoTuneChanges(config, changes) {
  for (const [key, value] of Object.entries(changes)) {
    const target = AUTOTUNE_APPLY_MAP[key];
    if (!target) continue;
    const [section, field] = target;
    if (!config[section]) continue;
    config[section][field] = value;
  }
  if (changes.defaultBinsBelow != null || changes.maxBinsBelow != null) {
    config.strategy.maxBinsBelow = Math.max(config.strategy.minBinsBelow, config.strategy.maxBinsBelow);
    config.strategy.defaultBinsBelow = Math.max(
      config.strategy.minBinsBelow,
      Math.min(config.strategy.maxBinsBelow, config.strategy.defaultBinsBelow),
    );
  }
}

function pushTuneProposal(changes, rationale, key, current, target, reason, options = {}) {
  if (!isFiniteNum(current) || !isFiniteNum(target)) return;
  const limits = AUTOTUNE_LIMITS[key] || {};
  const maxChangePct = options.maxChangePct ?? MAX_CHANGE_PER_STEP;
  const bounded = clamp(nudge(current, target, maxChangePct), limits.min ?? -Infinity, limits.max ?? Infinity);
  const next = options.integer ? Math.round(bounded) : Number(bounded.toFixed(options.decimals ?? 2));
  if (next === current) return;
  changes[key] = next;
  rationale[key] = `${reason} (${current} -> ${next})`;
}

const AUTOTUNE_INTEGER_KEYS = new Set([
  "minVolume",
  "minOrganic",
  "minQuoteOrganic",
  "minHolders",
  "maxTop10Pct",
  "maxBotHoldersPct",
  "defaultBinsBelow",
  "maxBinsBelow",
  "outOfRangeWaitMinutes",
]);

function getTuneCurrentValue(config, key) {
  const target = AUTOTUNE_APPLY_MAP[key];
  if (!target) return null;
  const [section, field] = target;
  const value = config?.[section]?.[field];
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseJsonObjectFromText(text) {
  if (!text) return null;
  const raw = String(text).replace(/```(?:json)?/gi, "").replace(/```/g, "").trim();
  const first = raw.indexOf("{");
  const last = raw.lastIndexOf("}");
  if (first < 0 || last <= first) return null;
  try {
    return JSON.parse(jsonrepair(raw.slice(first, last + 1)));
  } catch {
    return null;
  }
}

function sanitizePerfForLearningAi(perfData) {
  return perfData.slice(-12).map((p) => ({
    pool_name: p.pool_name || null,
    pnl_pct: p.pnl_pct ?? null,
    close_reason: p.close_reason || null,
    range_efficiency: p.range_efficiency ?? null,
    fee_yield_pct: Number(feeYieldPct(p).toFixed(2)),
    fee_tvl_ratio: p.fee_tvl_ratio ?? null,
    organic_score: p.organic_score ?? null,
    volatility: p.volatility ?? null,
    bin_step: p.bin_step ?? null,
    entry_tvl: p.entry_tvl ?? null,
    entry_volume: p.entry_volume ?? null,
    entry_mcap: p.entry_mcap ?? null,
    minutes_held: p.minutes_held ?? null,
  }));
}

async function buildLearningAiTuneProposal(perfData, config, localChanges, localRationale) {
  const provider = config.learningAi;
  if (!provider?.enabled || !provider.baseUrl || !provider.apiKey || !provider.model) return null;

  const currentConfig = Object.fromEntries(
    Object.keys(AUTOTUNE_LIMITS).map((key) => [key, getTuneCurrentValue(config, key)])
  );
  const allowedKeys = Object.keys(AUTOTUNE_LIMITS);

  const client = new OpenAI({
    baseURL: provider.baseUrl,
    apiKey: provider.apiKey,
    timeout: 60_000,
  });

  const response = await client.chat.completions.create({
    model: provider.model,
    temperature: 0.1,
    max_tokens: 1800,
    messages: [
      {
        role: "user",
        content: [
          "Kamu adalah AI Learning Meridian untuk auto-tune bot Meteora DLMM.",
          "Tugasmu: analisis closed-position performance dan usulkan perubahan config kecil untuk mode dry-run.",
          "JANGAN menjamin profit. JANGAN mengubah key selain allowlist.",
          "Balas JSON murni saja, tanpa markdown dan tanpa penjelasan di luar JSON.",
          "Schema wajib, pakai nama key asli dari allowlist:",
          '{"changes":{"minVolume":575},"rationale":{"minVolume":"Volume terlalu rendah pada posisi loss terakhir."}}',
          "",
          "Aturan guardrail yang harus kamu hormati:",
          "- Usulkan hanya key allowlist.",
          "- Perubahan harus konservatif dan berbasis pola data, bukan satu trade saja.",
          "- Jika tidak yakin, balas changes kosong.",
          "- Untuk OOR berulang: boleh usulkan defaultBinsBelow, maxBinsBelow, outOfRangeWaitMinutes.",
          "- Untuk low yield: boleh usulkan minFeeActiveTvlRatio, minVolume.",
          "- Untuk dump/SL: boleh usulkan minOrganic, minQuoteOrganic, minHolders, maxTop10Pct, maxBotHoldersPct.",
          "",
          "ALLOWLIST:",
          JSON.stringify(allowedKeys),
          "",
          "CURRENT_CONFIG:",
          JSON.stringify(currentConfig),
          "",
          "LOCAL_BASELINE_PROPOSAL:",
          JSON.stringify({ changes: localChanges, rationale: localRationale }),
          "",
          "RECENT_PERFORMANCE:",
          JSON.stringify(sanitizePerfForLearningAi(perfData)),
        ].join("\n"),
      },
    ],
  });

  const message = response.choices?.[0]?.message || {};
  const content = String(message.content || message.reasoning_content || "").trim();
  const parsed = parseJsonObjectFromText(content);
  if (!parsed || typeof parsed !== "object") return null;
  return {
    changes: parsed.changes && typeof parsed.changes === "object" ? parsed.changes : {},
    rationale: parsed.rationale && typeof parsed.rationale === "object" ? parsed.rationale : {},
    raw: content,
  };
}

function mergeLearningAiTuneProposal(proposal, config, changes, rationale, maxChangePct) {
  const accepted = {};
  const confirmed = {};
  const rejected = {};
  if (!proposal?.changes || typeof proposal.changes !== "object") {
    return { accepted, confirmed, rejected };
  }

  for (const [key, targetRaw] of Object.entries(proposal.changes)) {
    if (!AUTOTUNE_LIMITS[key]) {
      rejected[key] = "key not allowed";
      continue;
    }
    const current = getTuneCurrentValue(config, key);
    const target = Number(targetRaw);
    if (!Number.isFinite(current) || !Number.isFinite(target)) {
      rejected[key] = "non numeric value";
      continue;
    }

    const before = changes[key];
    const reason = proposal.rationale?.[key] || "AI learning melihat pola performa yang perlu disesuaikan";
    pushTuneProposal(changes, rationale, key, current, target, `AI Learning: ${reason}`, {
      maxChangePct,
      integer: AUTOTUNE_INTEGER_KEYS.has(key),
      decimals: key === "minFeeActiveTvlRatio" ? 3 : 2,
    });

    if (changes[key] !== before) accepted[key] = changes[key];
    else if (before !== undefined) confirmed[key] = changes[key];
    else rejected[key] = "no bounded change";
  }

  return { accepted, confirmed, rejected };
}

/**
 * Safer adaptive tuner used by the live close hook. In "suggest" mode it only
 * records recommendations as lessons; apply modes persist bounded config edits.
 */
export async function adaptiveTuneThresholds(perfData, config) {
  const autoTune = config.autoTune || {};
  const mode = String(autoTune.mode || "suggest").toLowerCase();
  if (!autoTune.enabled || mode === "off") return null;

  const minSamples = Math.max(1, Number(autoTune.minSamples ?? MIN_EVOLVE_POSITIONS));
  if (!perfData || perfData.length < minSamples) return null;

  const maxChangePct = clamp(Number(autoTune.maxChangePct ?? MAX_CHANGE_PER_STEP), 0.02, 0.25);
  const recent = perfData.slice(-Math.max(minSamples, Math.min(20, perfData.length)));
  const winners = recent.filter((p) => p.pnl_pct > 0);
  const losers = recent.filter((p) => p.pnl_pct < 0);
  if (winners.length < 1 && losers.length < 2) return null;

  const changes = {};
  const rationale = {};
  const propose = (key, current, target, reason, options = {}) =>
    pushTuneProposal(changes, rationale, key, current, target, reason, { ...options, maxChangePct });

  const oorLosses = losers.filter((p) => isOorCloseReason(p.close_reason) || Number(p.range_efficiency ?? 100) < 40);
  const lowYieldLosses = losers.filter((p) => isLowYieldCloseReason(p.close_reason) || feeYieldPct(p) < 1);
  const dumpLosses = losers.filter((p) => isDumpCloseReason(p.close_reason) || ((p.pnl_pct ?? 0) <= -5 && !oorLosses.includes(p)));

  if (oorLosses.length >= 2) {
    const currentDefault = Number(config.strategy.defaultBinsBelow ?? config.strategy.minBinsBelow);
    const currentMax = Number(config.strategy.maxBinsBelow ?? currentDefault);
    const currentWait = Number(config.management.outOfRangeWaitMinutes ?? 20);
    propose("defaultBinsBelow", currentDefault, currentDefault + 5, `${oorLosses.length}/${recent.length} recent closes were OOR or low range-efficiency`, { integer: true });
    propose("maxBinsBelow", currentMax, Math.max(currentMax + 5, currentDefault + 5), "Widening max bins after repeated OOR losses", { integer: true });
    propose("outOfRangeWaitMinutes", currentWait, currentWait + 5, "Give volatile pools more time before forced OOR close", { integer: true });
  }

  if (lowYieldLosses.length >= 2) {
    propose("minFeeActiveTvlRatio", Number(config.screening.minFeeActiveTvlRatio), Number(config.screening.minFeeActiveTvlRatio) * 1.2, `${lowYieldLosses.length}/${recent.length} recent losses had weak fee yield`, { decimals: 3 });
    propose("minVolume", Number(config.screening.minVolume), Number(config.screening.minVolume) * 1.2, "Raise activity floor after low-yield losses", { integer: true });
  }

  if (dumpLosses.length >= 2) {
    propose("minOrganic", Number(config.screening.minOrganic), Number(config.screening.minOrganic) + 5, `${dumpLosses.length}/${recent.length} recent losses looked like dump or stop-loss events`, { integer: true });
    propose("minQuoteOrganic", Number(config.screening.minQuoteOrganic), Number(config.screening.minQuoteOrganic) + 5, "Require cleaner quote-side organic score after dump losses", { integer: true });
    propose("minHolders", Number(config.screening.minHolders), Number(config.screening.minHolders) + 50, "Raise holder floor after dump losses", { integer: true });
    propose("maxTop10Pct", Number(config.screening.maxTop10Pct), Number(config.screening.maxTop10Pct) - 5, "Reduce whale concentration tolerance after dump losses", { integer: true });
    propose("maxBotHoldersPct", Number(config.screening.maxBotHoldersPct), Number(config.screening.maxBotHoldersPct) - 3, "Reduce bot-holder tolerance after dump losses", { integer: true });
  }

  const winnerFees = winners.map((p) => p.fee_tvl_ratio).filter(isFiniteNum);
  const loserFees = losers.map((p) => p.fee_tvl_ratio).filter(isFiniteNum);
  if (winnerFees.length >= 2 && loserFees.length >= 2) {
    const minWinnerFee = Math.min(...winnerFees);
    const avgLoserFee = avg(loserFees);
    const current = Number(config.screening.minFeeActiveTvlRatio);
    if (minWinnerFee > avgLoserFee && minWinnerFee > current * 1.15) {
      propose("minFeeActiveTvlRatio", current, minWinnerFee * 0.85, "Recent winners had stronger fee/TVL than losers", { decimals: 3 });
    }
  }

  const winnerOrganics = winners.map((p) => p.organic_score).filter(isFiniteNum);
  const loserOrganics = losers.map((p) => p.organic_score).filter(isFiniteNum);
  if (winnerOrganics.length >= 2 && loserOrganics.length >= 2) {
    const avgWinnerOrganic = avg(winnerOrganics);
    const avgLoserOrganic = avg(loserOrganics);
    if (avgWinnerOrganic - avgLoserOrganic >= 8) {
      propose("minOrganic", Number(config.screening.minOrganic), Math.min(...winnerOrganics) - 2, `Recent winners had cleaner organic score (${avgWinnerOrganic.toFixed(0)} vs ${avgLoserOrganic.toFixed(0)})`, { integer: true });
    }
  }

  let learningAiResult = null;
  try {
    const proposal = await buildLearningAiTuneProposal(perfData, config, changes, rationale);
    if (proposal) {
      learningAiResult = mergeLearningAiTuneProposal(proposal, config, changes, rationale, maxChangePct);
      log("learning_ai", `Tune proposal accepted=${JSON.stringify(learningAiResult.accepted)} confirmed=${JSON.stringify(learningAiResult.confirmed)} rejected=${JSON.stringify(learningAiResult.rejected)}`);
    }
  } catch (error) {
    log("learning_ai_warn", `Learning AI tune proposal failed: ${error.message}`);
  }

  if (Object.keys(changes).length === 0) return { changes: {}, rationale: {}, applied: false, mode };

  const shouldApply = mode === "apply_live" || (mode === "apply_dry_run" && process.env.DRY_RUN === "true");
  if (shouldApply) {
    persistAutoTuneChanges(changes, perfData.length);
    applyAutoTuneChanges(config, changes);
  }

  if (shouldApply || autoTune.recordSuggestions !== false) {
    const data = load();
    data.lessons.push({
      id: Date.now(),
      rule: `[AUTO-TUNE ${shouldApply ? "APPLIED" : "SUGGESTED"} @ ${perfData.length} positions] ${Object.entries(changes).map(([k, v]) => `${k}=${v}`).join(", ")} - ${Object.values(rationale).join("; ")}`,
      tags: ["evolution", "config_change", shouldApply ? "applied" : "suggested"],
      outcome: "manual",
      sourceType: "config_change",
      created_at: new Date().toISOString(),
    });
    save(data);
  }

  return { changes, rationale, applied: shouldApply, mode, learningAi: learningAiResult };
}

const AUTOTUNE_LABELS = {
  minFeeActiveTvlRatio: "Minimal Fee/TVL",
  minVolume: "Minimal Volume",
  minOrganic: "Minimal Skor Organik",
  minQuoteOrganic: "Minimal Skor Organik Quote",
  minHolders: "Minimal Holder",
  maxTop10Pct: "Maks Top 10 Holder",
  maxBotHoldersPct: "Maks Holder Bot",
  defaultBinsBelow: "Default Range Bawah",
  maxBinsBelow: "Maks Range Bawah",
  outOfRangeWaitMinutes: "Waktu Tunggu Out-of-Range",
};

function formatTuneChanges(changes) {
  return Object.entries(changes)
    .map(([key, value]) => `- ${AUTOTUNE_LABELS[key] || key}: ${value}`)
    .join("\n");
}

function summarizeLearningContext(perfData) {
  const recent = perfData.slice(-10);
  const wins = recent.filter((p) => p.pnl_pct > 0).length;
  const losses = recent.filter((p) => p.pnl_pct < 0).length;
  const oor = recent.filter((p) => isOorCloseReason(p.close_reason) || Number(p.range_efficiency ?? 100) < 40).length;
  const lowYield = recent.filter((p) => isLowYieldCloseReason(p.close_reason) || feeYieldPct(p) < 1).length;
  const dump = recent.filter((p) => isDumpCloseReason(p.close_reason) || Number(p.pnl_pct ?? 0) <= -5).length;
  return {
    sample: recent.length,
    wins,
    losses,
    oor,
    lowYield,
    dump,
  };
}

function formatDeterministicLearningReport(result, config, perfData) {
  const context = summarizeLearningContext(perfData);
  const status = result.applied
    ? (result.mode === "apply_live" ? "Config Live Diubah" : "Config Dry-Run Diubah")
    : "Saran Config Baru";
  const modeNote = result.mode === "apply_live"
    ? "Mode live aktif. Perubahan ini memengaruhi keputusan bot dengan modal nyata."
    : "Mode dry-run/saran. Perubahan ini belum menyentuh live capital.";
  const reasons = Object.values(result.rationale || {})
    .slice(0, 4)
    .map((reason) => `- ${reason}`)
    .join("\n");
  const aiAccepted = Object.keys(result.learningAi?.accepted || {});
  const aiConfirmed = Object.keys(result.learningAi?.confirmed || {});

  return [
    "**Laporan AI Learning Meridian**",
    "",
    `**Status:** ${status}`,
    "",
    "**Ringkasan Singkat:**",
    `Agent menganalisis ${context.sample} posisi terakhir: ${context.wins} profit dan ${context.losses} loss. Perubahan dibuat untuk mengurangi pola loss yang mulai berulang.`,
    "",
    "**Perubahan Config:**",
    formatTuneChanges(result.changes),
    "",
    "**Alasan Learning:**",
    reasons || "- Belum ada alasan rinci.",
    "",
    "**Sumber Analisis:**",
    aiAccepted.length
      ? `Rule lokal + AI Learning (${aiAccepted.map((key) => AUTOTUNE_LABELS[key] || key).join(", ")}).`
      : aiConfirmed.length
        ? `Rule lokal, dikonfirmasi AI Learning (${aiConfirmed.map((key) => AUTOTUNE_LABELS[key] || key).join(", ")}).`
      : "Rule lokal dengan guardrail risiko.",
    "",
    "**Dampak Untuk User Awam:**",
    "Bot akan menyesuaikan filter pool atau range LP berdasarkan pengalaman posisi sebelumnya. Tujuannya bukan menjamin profit, tapi mengurangi pengulangan pola yang merugikan.",
    "",
    "**Mode Saat Ini:**",
    `${result.mode} - ${modeNote}`,
    "",
    "**Batas Risiko:**",
    `Perubahan maksimal per siklus: ${Math.round((config.autoTune?.maxChangePct ?? MAX_CHANGE_PER_STEP) * 100)}%. Minimal sampel: ${config.autoTune?.minSamples ?? MIN_EVOLVE_POSITIONS} posisi.`,
  ].join("\n");
}

async function buildLearningAiReport(result, config, perfData) {
  const provider = config.learningAi;
  if (!provider?.enabled || !provider.baseUrl || !provider.apiKey || !provider.model) return null;

  const client = new OpenAI({
    baseURL: provider.baseUrl,
    apiKey: provider.apiKey,
    timeout: 60_000,
  });

  const context = summarizeLearningContext(perfData);
  const response = await client.chat.completions.create({
    model: provider.model,
    temperature: 0.2,
    max_tokens: 700,
    messages: [
      {
        role: "user",
        content: [
          "Buat laporan Telegram berbahasa Indonesia untuk user awam LP.",
          "Kamu adalah AI Learning Meridian. Jangan campur bahasa Inggris kecuali istilah umum DeFi seperti LP, fee, dry-run.",
          "Jangan pakai tabel. Jangan bahas proses berpikir. Jangan menjanjikan profit.",
          "Gunakan format ini:",
          "**Laporan AI Learning Meridian**",
          "",
          "**Status:** <status>",
          "",
          "**Ringkasan Singkat:**",
          "<2 kalimat>",
          "",
          "**Perubahan Config:**",
          "- <nama>: <nilai>",
          "",
          "**Alasan Learning:**",
          "- <alasan awam>",
          "",
          "**Sumber Analisis:**",
          "<rule lokal saja atau rule lokal + AI Learning>",
          "",
          "**Dampak Untuk User Awam:**",
          "<2 kalimat>",
          "",
          "**Mode Saat Ini:**",
          "<mode dan artinya>",
          "",
          "DATA:",
          JSON.stringify({
            status: result.applied ? "applied" : "suggested",
            mode: result.mode,
            changes: result.changes,
            rationale: result.rationale,
            learningAi: result.learningAi || null,
            recentPerformance: context,
            maxChangePct: config.autoTune?.maxChangePct,
            minSamples: config.autoTune?.minSamples,
          }),
        ].join("\n"),
      },
    ],
  });

  const content = response.choices?.[0]?.message?.content?.trim();
  if (!content) return null;
  return content.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}

async function notifyAutoTuneToTelegram(result, config, perfData) {
  if (!telegramEnabled()) return;
  try {
    let report = null;
    try {
      report = await buildLearningAiReport(result, config, perfData);
    } catch (error) {
      log("learning_ai_warn", `Learning AI Telegram report failed: ${error.message}`);
    }
    await sendMarkdown(report || formatDeterministicLearningReport(result, config, perfData));
  } catch (error) {
    log("telegram_warn", `Auto-tune Telegram notification failed: ${error.message}`);
  }
}

/**
 * Analyze closed position performance and evolve screening thresholds.
 * Writes changes to user-config.json and returns a summary.
 *
 * @param {Array}  perfData - Array of performance records (from lessons.json)
 * @param {Object} config   - Live config object (mutated in place)
 * @returns {{ changes: Object, rationale: Object } | null}
 */
export function evolveThresholds(perfData, config) {
  if (!perfData || perfData.length < MIN_EVOLVE_POSITIONS) return null;

  const winners = perfData.filter((p) => p.pnl_pct > 0);
  const losers  = perfData.filter((p) => p.pnl_pct < -5);

  // Need at least some signal in both directions before adjusting
  const hasSignal = winners.length >= 2 || losers.length >= 2;
  if (!hasSignal) return null;

  const changes   = {};
  const rationale = {};

  // ── 1. minFeeActiveTvlRatio ────────────────────────────────────
  // Raise the floor if low-fee pools consistently underperform.
  {
    const winnerFees = winners.map((p) => p.fee_tvl_ratio).filter(isFiniteNum);
    const loserFees  = losers.map((p) => p.fee_tvl_ratio).filter(isFiniteNum);
    const current    = config.screening.minFeeActiveTvlRatio;

    if (winnerFees.length >= 2) {
      // Minimum fee/TVL among winners — we know pools below this don't work for us
      const minWinnerFee = Math.min(...winnerFees);
      if (minWinnerFee > current * 1.2) {
        const target  = minWinnerFee * 0.85; // stay slightly below min winner
        const newVal  = clamp(nudge(current, target, MAX_CHANGE_PER_STEP), 0.05, 10.0);
        const rounded = Number(newVal.toFixed(2));
        if (rounded > current) {
          changes.minFeeActiveTvlRatio = rounded;
          rationale.minFeeActiveTvlRatio = `Lowest winner fee_tvl=${minWinnerFee.toFixed(2)} — raised floor from ${current} → ${rounded}`;
        }
      }
    }

    if (loserFees.length >= 2) {
      // If losers all had high fee/TVL, that's noise (pumps then crash) — don't raise min
      // But if losers had low fee/TVL, raise min
      const maxLoserFee = Math.max(...loserFees);
      if (maxLoserFee < current * 1.5 && winnerFees.length > 0) {
        const minWinnerFee = Math.min(...winnerFees);
        if (minWinnerFee > maxLoserFee) {
          const target  = maxLoserFee * 1.2;
          const newVal  = clamp(nudge(current, target, MAX_CHANGE_PER_STEP), 0.05, 10.0);
          const rounded = Number(newVal.toFixed(2));
          if (rounded > current && !changes.minFeeActiveTvlRatio) {
            changes.minFeeActiveTvlRatio = rounded;
            rationale.minFeeActiveTvlRatio = `Losers had fee_tvl<=${maxLoserFee.toFixed(2)}, winners higher — raised floor from ${current} → ${rounded}`;
          }
        }
      }
    }
  }

  // ── 2. minOrganic ─────────────────────────────────────────────
  // Raise organic floor if low-organic tokens consistently failed.
  {
    const loserOrganics  = losers.map((p) => p.organic_score).filter(isFiniteNum);
    const winnerOrganics = winners.map((p) => p.organic_score).filter(isFiniteNum);
    const current        = config.screening.minOrganic;

    if (loserOrganics.length >= 2 && winnerOrganics.length >= 1) {
      const avgLoserOrganic  = avg(loserOrganics);
      const avgWinnerOrganic = avg(winnerOrganics);
      // Only raise if there's a clear gap (winners consistently more organic)
      if (avgWinnerOrganic - avgLoserOrganic >= 10) {
        // Set floor just below worst winner
        const minWinnerOrganic = Math.min(...winnerOrganics);
        const target = Math.max(minWinnerOrganic - 3, current);
        const newVal = clamp(Math.round(nudge(current, target, MAX_CHANGE_PER_STEP)), 60, 90);
        if (newVal > current) {
          changes.minOrganic = newVal;
          rationale.minOrganic = `Winner avg organic ${avgWinnerOrganic.toFixed(0)} vs loser avg ${avgLoserOrganic.toFixed(0)} — raised from ${current} → ${newVal}`;
        }
      }
    }
  }

  if (Object.keys(changes).length === 0) return { changes: {}, rationale: {} };

  // ── Persist changes to user-config.json ───────────────────────
  let userConfig = {};
  if (fs.existsSync(USER_CONFIG_PATH)) {
    try { userConfig = JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8")); } catch { /* ignore */ }
  }

  Object.assign(userConfig, changes);
  userConfig._lastEvolved = new Date().toISOString();
  userConfig._positionsAtEvolution = perfData.length;

  fs.writeFileSync(USER_CONFIG_PATH, JSON.stringify(userConfig, null, 2));

  // Apply to live config object immediately
  const s = config.screening;
  if (changes.minFeeActiveTvlRatio != null) s.minFeeActiveTvlRatio = changes.minFeeActiveTvlRatio;
  if (changes.minOrganic       != null) s.minOrganic       = changes.minOrganic;

  // Log a lesson summarizing the evolution
  const data = load();
  data.lessons.push({
    id: Date.now(),
    rule: `[AUTO-EVOLVED @ ${perfData.length} positions] ${Object.entries(changes).map(([k, v]) => `${k}=${v}`).join(", ")} — ${Object.values(rationale).join("; ")}`,
    tags: ["evolution", "config_change"],
    outcome: "manual",
    created_at: new Date().toISOString(),
  });
  save(data);

  return { changes, rationale };
}

// ─── Helpers ───────────────────────────────────────────────────

function isFiniteNum(n) {
  return typeof n === "number" && isFinite(n);
}

function avg(arr) {
  return arr.reduce((s, x) => s + x, 0) / arr.length;
}

function percentile(arr, p) {
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

/** Move current toward target by at most maxChange fraction. */
function nudge(current, target, maxChange) {
  const delta = target - current;
  const maxDelta = current * maxChange;
  if (Math.abs(delta) <= maxDelta) return target;
  return current + Math.sign(delta) * maxDelta;
}

// ─── Manual Lessons ────────────────────────────────────────────

/**
 * Add a manual lesson (e.g. from operator observation).
 *
 * @param {string}   rule
 * @param {string[]} tags
 * @param {Object}   opts
 * @param {boolean}  opts.pinned - Always inject regardless of cap
 * @param {string}   opts.role   - "SCREENER" | "MANAGER" | "GENERAL" | null (all roles)
 */
export function addLesson(rule, tags = [], { pinned = false, role = null } = {}) {
  const safeRule = sanitizeLessonText(rule);
  if (!safeRule) return;
  const data = load();
  const lesson = {
    id: Date.now(),
    rule: safeRule,
    tags,
    outcome: "manual",
    sourceType: tags.includes("self_tune") || tags.includes("config_change") ? "config_change" : "manual",
    pinned: !!pinned,
    role: role || null,
    created_at: new Date().toISOString(),
  };
  data.lessons.push(lesson);
  save(data);
  log("lessons", `Manual lesson added${pinned ? " [PINNED]" : ""}${role ? ` [${role}]` : ""}: ${safeRule}`);
  void pushHiveLesson(lesson);
}

/**
 * Pin a lesson by ID — pinned lessons are always injected regardless of cap.
 */
export function pinLesson(id) {
  const data = load();
  const lesson = data.lessons.find((l) => l.id === id);
  if (!lesson) return { found: false };
  lesson.pinned = true;
  save(data);
  log("lessons", `Pinned lesson ${id}: ${lesson.rule.slice(0, 60)}`);
  return { found: true, pinned: true, id, rule: lesson.rule };
}

/**
 * Unpin a lesson by ID.
 */
export function unpinLesson(id) {
  const data = load();
  const lesson = data.lessons.find((l) => l.id === id);
  if (!lesson) return { found: false };
  lesson.pinned = false;
  save(data);
  return { found: true, pinned: false, id, rule: lesson.rule };
}

/**
 * List lessons with optional filters — for agent browsing via Telegram.
 */
export function listLessons({ role = null, pinned = null, tag = null, limit = 30 } = {}) {
  const data = load();
  let lessons = [...data.lessons];

  if (pinned !== null) lessons = lessons.filter((l) => !!l.pinned === pinned);
  if (role)            lessons = lessons.filter((l) => !l.role || l.role === role);
  if (tag)             lessons = lessons.filter((l) => l.tags?.includes(tag));

  return {
    total: lessons.length,
    lessons: lessons.slice(-limit).map((l) => ({
      id: l.id,
      rule: l.rule.slice(0, 120),
      tags: l.tags,
      outcome: l.outcome,
      pinned: !!l.pinned,
      role: l.role || "all",
      created_at: l.created_at?.slice(0, 10),
    })),
  };
}

/**
 * Remove lessons matching a keyword in their rule text (case-insensitive).
 */
export function removeLessonsByKeyword(keyword) {
  const data = load();
  const before = data.lessons.length;
  const kw = keyword.toLowerCase();
  data.lessons = data.lessons.filter((l) => !l.rule.toLowerCase().includes(kw));
  save(data);
  return before - data.lessons.length;
}

/**
 * Clear ALL lessons (keeps performance data).
 */
export function clearAllLessons() {
  const data = load();
  const count = data.lessons.length;
  data.lessons = [];
  save(data);
  return count;
}

/**
 * Clear ALL performance records.
 */
export function clearPerformance() {
  const data = load();
  const count = data.performance.length;
  data.performance = [];
  save(data);
  return count;
}

// ─── Lesson Retrieval ──────────────────────────────────────────

// Tags that map to each agent role — used for role-aware lesson injection
const ROLE_TAGS = {
  SCREENER: ["screening", "narrative", "strategy", "deployment", "token", "volume", "entry", "bundler", "holders", "organic"],
  MANAGER:  ["management", "risk", "oor", "fees", "position", "hold", "close", "pnl", "rebalance", "claim"],
  GENERAL:  [], // all lessons
};

/**
 * Get lessons formatted for injection into the system prompt.
 * Structured injection with three tiers:
 *   1. Pinned        — always injected, up to PINNED_CAP
 *   2. Role-matched  — lessons tagged for this agentType, up to ROLE_CAP
 *   3. Recent        — fill remaining slots up to RECENT_CAP
 *
 * @param {Object} opts
 * @param {string} [opts.agentType]  - "SCREENER" | "MANAGER" | "GENERAL"
 * @param {number} [opts.maxLessons] - Override total cap (default 35)
 */
export function getLessonsForPrompt(opts = {}) {
  // Support legacy call signature: getLessonsForPrompt(20)
  if (typeof opts === "number") opts = { maxLessons: opts };

  const { agentType = "GENERAL", maxLessons } = opts;

  const data = load();
  if (data.lessons.length === 0) return null;

  // Smaller caps for automated cycles — they don't need the full lesson history
  const isAutoCycle = agentType === "SCREENER" || agentType === "MANAGER";
  const PINNED_CAP  = isAutoCycle ? 5  : 10;
  const ROLE_CAP    = isAutoCycle ? 6  : 15;
  const RECENT_CAP  = maxLessons ?? (isAutoCycle ? 10 : 35);

  const outcomePriority = { bad: 0, poor: 1, failed: 1, good: 2, worked: 2, manual: 1, neutral: 3, evolution: 2 };
  const byPriority = (a, b) => (outcomePriority[a.outcome] ?? 3) - (outcomePriority[b.outcome] ?? 3);

  // ── Tier 1: Pinned ──────────────────────────────────────────────
  // Respect role even for pinned lessons — a pinned SCREENER lesson shouldn't pollute MANAGER
  const pinned = data.lessons
    .filter((l) => l.pinned && (!l.role || l.role === agentType || agentType === "GENERAL"))
    .sort(byPriority)
    .slice(0, PINNED_CAP);

  const usedIds = new Set(pinned.map((l) => l.id));

  // ── Tier 2: Role-matched ────────────────────────────────────────
  const roleTags = ROLE_TAGS[agentType] || [];
  const roleMatched = data.lessons
    .filter((l) => {
      if (usedIds.has(l.id)) return false;
      // Include if: lesson has no role restriction OR matches this role
      const roleOk = !l.role || l.role === agentType || agentType === "GENERAL";
      // Include if: lesson has role-relevant tags OR no tags (general)
      const tagOk  = roleTags.length === 0 || !l.tags?.length || l.tags.some((t) => roleTags.includes(t));
      return roleOk && tagOk;
    })
    .sort(byPriority)
    .slice(0, ROLE_CAP);

  roleMatched.forEach((l) => usedIds.add(l.id));

  // ── Tier 3: Recent fill ─────────────────────────────────────────
  const remainingBudget = RECENT_CAP - pinned.length - roleMatched.length;
  const recent = remainingBudget > 0
    ? data.lessons
        .filter((l) => !usedIds.has(l.id))
        .sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""))
        .slice(0, remainingBudget)
    : [];

  const selected = [...pinned, ...roleMatched, ...recent];
  const shared = getSharedLessonsForPrompt({
    agentType,
    maxLessons: isAutoCycle ? 4 : 6,
  });
  if (selected.length === 0 && !shared) return null;

  const sections = [];
  if (pinned.length)      sections.push(`── PINNED (${pinned.length}) ──\n` + fmt(pinned));
  if (roleMatched.length) sections.push(`── ${agentType} (${roleMatched.length}) ──\n` + fmt(roleMatched));
  if (recent.length)      sections.push(`── RECENT (${recent.length}) ──\n` + fmt(recent));
  if (shared)             sections.push(`── HIVEMIND ──\n${shared}`);

  return sections.join("\n\n");
}

function fmt(lessons) {
  return lessons.map((l) => {
    const date = l.created_at ? l.created_at.slice(0, 16).replace("T", " ") : "unknown";
    const pin  = l.pinned ? "📌 " : "";
    return `${pin}[${l.outcome.toUpperCase()}] [${date}] ${l.rule}`;
  }).join("\n");
}

/**
 * Get individual performance records filtered by time window.
 * Tool handler: get_performance_history
 *
 * @param {Object} opts
 * @param {number} [opts.hours=24]   - How many hours back to look
 * @param {number} [opts.limit=50]   - Max records to return
 */
export function getPerformanceHistory({ hours = 24, limit = 50 } = {}) {
  const data = load();
  const p = data.performance;

  if (p.length === 0) return { positions: [], count: 0, hours };

  const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();

  const filtered = p
    .filter((r) => r.recorded_at >= cutoff)
    .slice(-limit)
    .map((r) => ({
      pool_name: r.pool_name,
      pool: r.pool,
      strategy: r.strategy,
      pnl_usd: r.pnl_usd,
      pnl_pct: r.pnl_pct,
      fees_earned_usd: r.fees_earned_usd,
      range_efficiency: r.range_efficiency,
      minutes_held: r.minutes_held,
      close_reason: r.close_reason,
      closed_at: r.recorded_at,
    }));

  const totalPnl = filtered.reduce((s, r) => s + (r.pnl_usd ?? 0), 0);
  const wins = filtered.filter((r) => r.pnl_usd > 0).length;

  return {
    hours,
    count: filtered.length,
    total_pnl_usd: Math.round(totalPnl * 100) / 100,
    win_rate_pct: filtered.length > 0 ? Math.round((wins / filtered.length) * 100) : null,
    positions: filtered,
  };
}

/**
 * Get performance stats summary.
 */
export function getPerformanceSummary() {
  const data = load();
  const p = data.performance;

  if (p.length === 0) return null;

  const totalPnl = p.reduce((s, x) => s + x.pnl_usd, 0);
  const avgPnlPct = p.reduce((s, x) => s + x.pnl_pct, 0) / p.length;
  const avgRangeEfficiency = p.reduce((s, x) => s + x.range_efficiency, 0) / p.length;
  const wins = p.filter((x) => x.pnl_usd > 0).length;

  return {
    total_positions_closed: p.length,
    total_pnl_usd: Math.round(totalPnl * 100) / 100,
    avg_pnl_pct: Math.round(avgPnlPct * 100) / 100,
    avg_range_efficiency_pct: Math.round(avgRangeEfficiency * 10) / 10,
    win_rate_pct: Math.round((wins / p.length) * 100),
    total_lessons: data.lessons.length,
  };
}
