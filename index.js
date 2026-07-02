import "./envcrypt.js";
import cron from "node-cron";
import readline from "readline";
import path from "path";
import { fileURLToPath } from "url";
import { agentLoop } from "./agent.js";
import { log } from "./logger.js";
import { getMyPositions, closePosition, getActiveBin } from "./tools/dlmm.js";
import { getWalletBalances } from "./tools/wallet.js";
import { getTopCandidates, shouldExitByRsiMacd, shouldTriggerSafetyExit } from "./tools/screening.js";
import { config, reloadScreeningThresholds, computeDeployAmount } from "./config.js";
import { evolveThresholds, getPerformanceSummary } from "./lessons.js";
import { executeTool, registerCronRestarter } from "./tools/executor.js";
import {
  startPolling,
  stopPolling,
  sendMessage,
  sendMessageWithButtons,
  sendHTML,
  sendMarkdown,
  escapeHTML,
  editMessage,
  editMessageWithButtons,
  answerCallbackQuery,
  notifyOutOfRange,
  notifyFastScanner,
  isEnabled as telegramEnabled,
  createLiveMessage,
} from "./telegram.js";
import { generateBriefing } from "./briefing.js";
import { getLastBriefingDate, setLastBriefingDate, getTrackedPosition, getTrackedPositions, getPaperWalletSummary, setPositionInstruction, updatePnlAndCheckExits, queuePeakConfirmation, resolvePendingPeak, queueTrailingDropConfirmation, resolvePendingTrailingDrop, getLogicalPositionCount } from "./state.js";
import { getActiveStrategy } from "./strategy-library.js";
import { recordPositionSnapshot, recallForPool, addPoolNote, getRecentPoolAiAnalysis, recordPoolAiAnalysis } from "./pool-memory.js";
import { checkSmartWalletsOnPool } from "./smart-wallets.js";
import { getTokenNarrative, getTokenInfo } from "./tools/token.js";
import { stageSignals } from "./signal-tracker.js";
import { getWeightsSummary } from "./signal-weights.js";
import { bootstrapHiveMind, ensureAgentId, getHiveMindPullMode, isHiveMindEnabled, pullHiveMindLessons, pullHiveMindPresets, registerHiveMindAgent, startHiveMindBackgroundSync } from "./hivemind.js";
import { appendDecision } from "./decision-log.js";
import { scanFastScannerWatchlist, setFastScannerWatchlist } from "./tools/fast-scanner.js";

import { REPO_ROOT, repoPath } from "./repo-root.js";

const entrypointPath = process.env.pm_exec_path || process.argv[1];
const indexPath = fileURLToPath(import.meta.url);
const isMain = process.env.pm_id != null
  || (entrypointPath ? path.resolve(entrypointPath) === indexPath : false);

if (isMain) {
  log("startup", "DLMM LP Agent starting...");
  log("startup", `Repo: ${REPO_ROOT} | cwd: ${process.cwd()}${process.env.pm_id ? ` | PM2 id: ${process.env.pm_id}` : ""}`);
  if (path.resolve(process.cwd()) !== path.resolve(REPO_ROOT)) {
    log("startup_warn", `process.cwd() differs from repo root — use "npm run pm2:start" (not "pm2 start index.js" from another directory)`);
  }
  log("startup", `Mode: ${process.env.DRY_RUN === "true" ? "DRY RUN" : "LIVE"}`);
  log("startup", `Model: ${process.env.LLM_MODEL || "hermes-3-405b"}`);
  ensureAgentId();
  bootstrapHiveMind().catch((error) => log("hivemind_warn", `Bootstrap failed: ${error.message}`));
  startHiveMindBackgroundSync();
}

const TP_PCT = config.management.takeProfitPct;
const DEPLOY = config.management.deployAmountSol;

// ═══════════════════════════════════════════
//  CYCLE TIMERS
// ═══════════════════════════════════════════
const timers = {
  managementLastRun: null,
  screeningLastRun: null,
  fastScannerLastRun: null,
};

function nextRunIn(lastRun, intervalMin) {
  if (!lastRun) return intervalMin * 60;
  const elapsed = (Date.now() - lastRun) / 1000;
  return Math.max(0, intervalMin * 60 - elapsed);
}

function formatCountdown(seconds) {
  if (seconds <= 0) return "now";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function buildPrompt() {
  const mgmt = formatCountdown(nextRunIn(timers.managementLastRun, config.schedule.managementIntervalMin));
  const scrn = formatCountdown(nextRunIn(timers.screeningLastRun, config.schedule.screeningIntervalMin));
  const fast = config.fastScanner?.enabled
    ? ` | fast: ${formatCountdown(nextRunIn(timers.fastScannerLastRun, (config.fastScanner.pollIntervalSec ?? 30) / 60))}`
    : "";
  return `[manage: ${mgmt} | screen: ${scrn}${fast}]\n> `;
}

// ═══════════════════════════════════════════
//  CRON DEFINITIONS
// ═══════════════════════════════════════════
let _cronTasks = [];
let _managementBusy = false; // prevents overlapping management cycles
let _screeningBusy = false;  // prevents overlapping screening cycles
let _screeningLastTriggered = 0; // epoch ms — prevents management from spamming screening
let _pollTriggeredAt = 0; // epoch ms — cooldown for poller-triggered management
const _peakConfirmTimers = new Map();
const _trailingDropConfirmTimers = new Map();
const TRAILING_PEAK_CONFIRM_DELAY_MS = 15_000;
const TRAILING_PEAK_CONFIRM_TOLERANCE = 0.85;
const TRAILING_DROP_CONFIRM_DELAY_MS = 15_000;
const TRAILING_DROP_CONFIRM_TOLERANCE_PCT = 1.0;
let _fastScannerBusy = false;

/** Strip <think>...</think> reasoning blocks that some models leak into output */
function stripThink(text) {
  if (!text) return text;
  return text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}

function cleanScreeningReport(text) {
  const cleaned = stripThink(text);
  if (!cleaned) return cleaned;
  const markers = [
    "Laporan Screening",
    "Status Screening",
    "Posisi LP Dibuka",
    "Tidak Ada Deployment",
    "Tidak Ada Deploy",
  ];
  const idx = markers
    .map((marker) => cleaned.indexOf(marker))
    .filter((i) => i >= 0)
    .sort((a, b) => a - b)[0];
  return idx > 0 ? cleaned.slice(idx).trim() : cleaned.trim();
}

const AI_POOL_ANALYSIS_CACHE_HOURS = Math.max(0.25, Number(process.env.AI_POOL_ANALYSIS_CACHE_HOURS || 4));
const _telegramDuplicateSentAt = new Map();
let _suppressedNoCandidateCycles = 0;

function getCachedCandidateAnalyses(passing = []) {
  return passing.map(({ pool }) => ({
    pool,
    cache: getRecentPoolAiAnalysis(pool.pool, {
      pool,
      maxAgeHours: AI_POOL_ANALYSIS_CACHE_HOURS,
    }),
  }));
}

function formatCachedAiSkipReport(cachedAnalyses = []) {
  const lines = [
    "📌 Screening selesai tanpa panggilan AI.",
    "",
    "Semua kandidat yang lolos sudah dianalisis dalam cache terbaru dan metriknya belum berubah material.",
    "",
    "Kandidat cached:",
  ];
  for (const { pool, cache } of cachedAnalyses.slice(0, 5)) {
    lines.push(`- ${pool.name}: ${cache?.decision || "cached"} (${cache?.age_minutes ?? "?"}m lalu)`);
  }
  lines.push("", "Bot akan analisis ulang otomatis kalau cache kedaluwarsa atau metrik pool berubah signifikan.");
  return lines.join("\n");
}

function telegramNotifyConfig() {
  return config.telegramNotifications || {};
}

function normalizeNotifyKey(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/`[^`]+`/g, "")
    .replace(/[a-z0-9]{32,}/g, "<addr>")
    .replace(/\d+(\.\d+)?/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 260);
}

function isDuplicateTelegramEvent(key, cooldownMin = 90) {
  const now = Date.now();
  const last = _telegramDuplicateSentAt.get(key) || 0;
  const cooldownMs = Math.max(1, Number(cooldownMin || 90)) * 60_000;
  if (now - last < cooldownMs) return true;
  _telegramDuplicateSentAt.set(key, now);
  return false;
}

function isRoutineNoCandidateReport(text) {
  const report = String(text || "").toLowerCase();
  return report.includes("tidak ada kandidat") ||
    report.includes("no candidate") ||
    report.includes("semua pool tersaring") ||
    report.includes("screening selesai tanpa panggilan ai");
}

function isImportantScreeningReport(text) {
  const report = String(text || "").toLowerCase();
  return report.includes("posisi lp dibuka") ||
    report.includes("posisi baru berhasil dibuka") ||
    report.includes("screening cycle failed") ||
    report.includes("pre-check failed") ||
    report.includes("gagal") ||
    report.includes("error");
}

function getFirstListItem(block = "") {
  return String(block || "")
    .split("\n")
    .map((line) => line.replace(/^[-•]\s*/, "").trim())
    .filter(Boolean)[0];
}

function compactScreeningReport(text) {
  const raw = stripThink(text);
  const statusMatch = raw.match(/(?:\*\*)?Status(?:\*\*)?:\s*([^\n]+)/i);
  const nameMatch = raw.match(/(?:\*\*)?Nama(?:\*\*)?:\s*([^\n]+)/i);
  const topMatch = raw.match(/(?:\*\*)?Top(?:\*\*)?:\s*([^\n]+)/i);
  const poolMatch = raw.match(/\*\*(?:Pool Terpilih|Pool):\*\*[\s\S]*?\*\*Nama:\*\*\s*([^\n]+)/i) ||
    raw.match(/(?:\*\*)?Pool(?:\*\*)?:\s*([^\n]+)/i);
  const amountMatch = raw.match(/(?:\*\*)?(?:Modal|Investasi)(?:\*\*)?:\s*([^\n]+)/i);
  const rangeLineMatch = raw.match(/(?:\*\*)?Range(?:\*\*)?:\s*([^\n]+)/i);
  const rangeMatch = raw.match(/\*\*(?:Range LP|Rentang Harga):\*\*([\s\S]*?)(?:\n\n|\*\*Risiko|\*\*Keputusan|$)/i);
  const riskLineMatch = raw.match(/(?:\*\*)?Risk(?:\*\*)?:\s*([^\n]+)/i);
  const riskMatch = raw.match(/\*\*(?:Risiko(?: yang Dipantau)?|Catatan Risiko):\*\*([\s\S]*?)(?:\n\n|\*\*Keputusan|\*\*Aksi|$)/i);
  const decisionLineMatch = raw.match(/(?:\*\*)?Why(?:\*\*)?:\s*([^\n]+)/i);
  const rejectedLineMatch = raw.match(/(?:\*\*)?Rejected(?:\*\*)?:\s*([^\n]+)/i);
  const decisionMatch = raw.match(/\*\*(?:Keputusan Agent|Analisis Keputusan|Ringkasan Singkat):\*\*([\s\S]*?)(?:\n\n|\*\*Pool|\*\*Data|\*\*Kandidat|$)/i);
  const reasonMatch = raw.match(/(?:\*\*Alasan Utama Tidak Deploy:\*\*|❌ \*\*Alasan Tidak Deploy:\*\*|\*\*Alasan Tidak Deploy:\*\*)([\s\S]*?)(?:\n\n|\*\*Catatan|\*\*Kandidat|\*\*Langkah|$)/i);
  const nextLineMatch = raw.match(/(?:\*\*)?Next(?:\*\*)?:\s*([^\n]+)/i);
  const nextMatch = raw.match(/\*\*(?:Langkah Berikutnya|Aksi Berikutnya):\*\*([\s\S]*?)$/i);
  const firstReason = decisionLineMatch?.[1]?.trim() || getFirstListItem(reasonMatch?.[1]);
  const firstRisk = riskLineMatch?.[1]?.trim() || getFirstListItem(riskMatch?.[1]);
  const decision = String(decisionLineMatch?.[1] || decisionMatch?.[1] || "").replace(/\s+/g, " ").trim();
  const next = String(nextLineMatch?.[1] || nextMatch?.[1] || "").replace(/\s+/g, " ").trim();
  const status = statusMatch?.[1]?.trim() || "Tidak ada deployment";
  const deployed = /posisi lp dibuka|posisi baru berhasil|deploy berhasil/i.test(raw);
  const topName = (deployed ? poolMatch?.[1] : (topMatch?.[1] || nameMatch?.[1]))?.trim();

  if (deployed) {
    return [
      "🤖 **Meridian • Screening**",
      `✅ ${status}`,
      topName ? `${topName} dipilih untuk posisi LP.` : null,
      amountMatch ? `Modal: ${amountMatch[1].trim()}` : null,
      rangeLineMatch ? `Range: ${rangeLineMatch[1].trim()}` : rangeMatch ? `Range: ${getFirstListItem(rangeMatch[1]) || "lihat detail posisi"}` : null,
      decision ? decision.slice(0, 220) : null,
      firstRisk ? `Pantau: ${firstRisk.slice(0, 180)}` : "Pantau range, fee, dan kondisi on-chain.",
    ].filter(Boolean).join("\n");
  }


  return [
    "🤖 **Meridian • Screening**",
    `⛔ ${status}`,
    `${topName || "Tidak ada kandidat kuat"} jadi kandidat terkuat.`,
    firstReason ? firstReason.slice(0, 220) : null,
    firstRisk ? `Entry ditahan karena ${firstRisk.slice(0, 170)}` : "Entry ditahan karena reward belum cukup untuk menutup risiko LP.",
    rejectedLineMatch ? `Kandidat lain: ${rejectedLineMatch[1].trim().slice(0, 150)}` : null,
    next ? next.slice(0, 180) : "Tunggu cycle berikutnya atau cek /pool.",
  ].filter(Boolean).join("\n");
}

function compactNoDeployReport(text) {
  const raw = stripThink(text);
  const statusMatch = raw.match(/\*\*Status:\*\*\s*([^\n]+)/i);
  const nameMatch = raw.match(/\*\*Nama:\*\*\s*([^\n]+)/i);
  const reasonMatch = raw.match(/(?:\*\*Alasan Utama Tidak Deploy:\*\*|❌ \*\*Alasan Tidak Deploy:\*\*)([\s\S]*?)(?:\n\n|\*\*Catatan|\*\*Kandidat|\*\*Langkah|$)/i);
  const firstReason = reasonMatch?.[1]
    ?.split("\n")
    .map((line) => line.replace(/^[-•]\s*/, "").trim())
    .filter(Boolean)[0];
  return [
    "🤖 **Meridian Screening**",
    `Status: ${statusMatch?.[1]?.trim() || "Tidak ada deployment"}`,
    `Top: ${nameMatch?.[1]?.trim() || "Tidak ada kandidat kuat"}`,
    firstReason ? `Reason: ${firstReason.slice(0, 220)}` : null,
    "Next: tunggu cycle berikutnya atau cek /pool.",
  ].filter(Boolean).join("\n");
}

function prepareScreeningTelegramReport(report) {
  const cfg = telegramNotifyConfig();
  const text = cleanScreeningReport(report);
  const cooldown = cfg.duplicateCooldownMin ?? 90;
  const noCandidate = isRoutineNoCandidateReport(text);
  const important = isImportantScreeningReport(text);

  if (noCandidate && cfg.quietMode !== false && cfg.notifyNoCandidate !== true && !important) {
    _suppressedNoCandidateCycles += 1;
    const digestEvery = Math.max(0, Number(cfg.noCandidateDigestEvery ?? 5));
    if (digestEvery > 0 && _suppressedNoCandidateCycles % digestEvery === 0) {
      const digest = [
        "🤖 **Meridian Quiet Digest**",
        `${_suppressedNoCandidateCycles} routine screening result ditekan.`,
        "Status terbaru: belum ada kandidat yang layak.",
        "Detail tetap tercatat di audit log.",
      ].join("\n");
      const key = `screening_digest:${normalizeNotifyKey(digest)}`;
      if (!isDuplicateTelegramEvent(key, cooldown)) return { send: true, text: digest };
    }
    log("telegram_quiet", "Suppressed routine no-candidate screening notification");
    return { send: false, text };
  }

  if (text.includes("Screening selesai tanpa panggilan AI") && cfg.notifyAiSkipped !== true && cfg.quietMode !== false) {
    log("telegram_quiet", "Suppressed AI-cache screening notification");
    return { send: false, text };
  }

  const systemError = /screening cycle failed|pre-check failed|agent loop error/i.test(text);
  const shouldCompact = cfg.compactNoDeploy !== false &&
    !systemError &&
    /tidak ada deployment|tidak jadi deploy|tidak deploy|no deploy|posisi lp dibuka|posisi baru berhasil/i.test(text);
  const compact = shouldCompact
    ? compactScreeningReport(text)
    : text;
  const key = `screening:${normalizeNotifyKey(compact)}`;
  if (!important && isDuplicateTelegramEvent(key, cooldown)) {
    log("telegram_quiet", "Suppressed duplicate screening notification");
    return { send: false, text: compact };
  }
  if (!noCandidate) _suppressedNoCandidateCycles = 0;
  return { send: true, text: compact };
}

function isRoutineManagementReport(text) {
  const report = String(text || "").toLowerCase();
  return report.includes("tidak ada posisi terbuka") ||
    report.includes("semua posisi stabil") ||
    report.includes("no tool actions needed");
}

function prepareManagementTelegramReport(report) {
  const cfg = telegramNotifyConfig();
  const text = stripThink(report || "");
  if (cfg.quietMode !== false && cfg.notifyNoPositionManagement !== true && isRoutineManagementReport(text)) {
    log("telegram_quiet", "Suppressed routine management notification");
    return { send: false, text };
  }
  const key = `management:${normalizeNotifyKey(text)}`;
  if (isDuplicateTelegramEvent(key, cfg.duplicateCooldownMin ?? 90)) {
    log("telegram_quiet", "Suppressed duplicate management notification");
    return { send: false, text };
  }
  return { send: true, text };
}

function sanitizeUntrustedPromptText(text, maxLen = 500) {
  if (!text) return null;
  const cleaned = String(text)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[<>`]/g, "")
    .trim()
    .slice(0, maxLen);
  return cleaned ? JSON.stringify(cleaned) : null;
}

function shouldUsePnlRecheck() {
  return !config.api.lpAgentRelayEnabled;
}

function schedulePeakConfirmation(positionAddress) {
  if (!positionAddress || _peakConfirmTimers.has(positionAddress)) return;

  const timer = setTimeout(async () => {
    _peakConfirmTimers.delete(positionAddress);
    try {
      const result = await getMyPositions({ force: true, silent: true }).catch(() => null);
      const position = result?.positions?.find((p) => p.position === positionAddress);
      resolvePendingPeak(positionAddress, position?.pnl_pct ?? null, TRAILING_PEAK_CONFIRM_TOLERANCE);
    } catch (error) {
      log("state_warn", `Peak confirmation failed for ${positionAddress}: ${error.message}`);
    }
  }, TRAILING_PEAK_CONFIRM_DELAY_MS);

  _peakConfirmTimers.set(positionAddress, timer);
}

function scheduleTrailingDropConfirmation(positionAddress) {
  if (!positionAddress || _trailingDropConfirmTimers.has(positionAddress)) return;

  const timer = setTimeout(async () => {
    _trailingDropConfirmTimers.delete(positionAddress);
    try {
      const result = await getMyPositions({ force: true, silent: true }).catch(() => null);
      const position = result?.positions?.find((p) => p.position === positionAddress);
      const resolved = resolvePendingTrailingDrop(
        positionAddress,
        position?.pnl_pct ?? null,
        config.management.trailingDropPct,
        TRAILING_DROP_CONFIRM_TOLERANCE_PCT,
      );
      if (resolved?.confirmed) {
        log("state", `[Trailing recheck] Confirmed trailing exit for ${positionAddress} — triggering management`);
        runManagementCycle({ silent: true }).catch((e) => log("cron_error", `Trailing recheck management failed: ${e.message}`));
      }
    } catch (error) {
      log("state_warn", `Trailing drop confirmation failed for ${positionAddress}: ${error.message}`);
    }
  }, TRAILING_DROP_CONFIRM_DELAY_MS);

  _trailingDropConfirmTimers.set(positionAddress, timer);
}

async function runBriefing() {
  log("cron", "Starting morning briefing");
  try {
    const briefing = await generateBriefing();
    if (telegramEnabled()) {
      await sendHTML(briefing);
    }
    setLastBriefingDate();
  } catch (error) {
    log("cron_error", `Morning briefing failed: ${error.message}`);
  }
}

/**
 * If the agent restarted after the 1:00 AM UTC cron window,
 * fire the briefing immediately on startup so it's never skipped.
 */
async function maybeRunMissedBriefing() {
  const todayUtc = new Date().toISOString().slice(0, 10);
  const lastSent = getLastBriefingDate();

  if (lastSent === todayUtc) return; // already sent today

  // Only fire if it's past the scheduled time (1:00 AM UTC)
  const nowUtc = new Date();
  const briefingHourUtc = 1;
  if (nowUtc.getUTCHours() < briefingHourUtc) return; // too early, cron will handle it

  log("cron", `Missed briefing detected (last sent: ${lastSent || "never"}) — sending now`);
  await runBriefing();
}

function stopCronJobs() {
  for (const task of _cronTasks) task.stop();
  if (_cronTasks._pnlPollInterval) clearInterval(_cronTasks._pnlPollInterval);
  if (_cronTasks._fastScannerInterval) clearInterval(_cronTasks._fastScannerInterval);
  _cronTasks = [];
}

export async function runManagementCycle({ silent = false } = {}) {
  if (_managementBusy) return null;
  _managementBusy = true;
  timers.managementLastRun = Date.now();
  log("cron", "Starting management cycle");
  let mgmtReport = null;
  let positions = [];
  let liveMessage = null;
  const screeningCooldownMs = 5 * 60 * 1000;

  try {
    if (!silent && telegramEnabled() && telegramNotifyConfig().notifyManagementStart === true) {
      liveMessage = await createLiveMessage("🤖 Meridian • Management", "Memindai posisi terbuka...");
    }
    const livePositions = await getMyPositions({ force: true }).catch(() => null);
    positions = livePositions?.positions || [];

    if (positions.length === 0) {
      log("cron", "No open positions — triggering screening cycle");
      mgmtReport = "📭 Tidak ada posisi terbuka saat ini.\nMemulai siklus screening otomatis...";
      runScreeningCycle({ silent: true }).catch((e) => log("cron_error", `Triggered screening failed: ${e.message}`));
      return mgmtReport;
    }

    // Snapshot + load pool memory
    const positionData = positions.map((p) => {
      recordPositionSnapshot(p.pool, p);
      return { ...p, recall: recallForPool(p.pool) };
    });

    // JS trailing TP check
    const exitMap = new Map();
    for (const p of positionData) {
      if (
        !p.pnl_pct_suspicious &&
        queuePeakConfirmation(p.position, p.pnl_pct, { immediate: !shouldUsePnlRecheck() }) &&
        shouldUsePnlRecheck()
      ) {
        schedulePeakConfirmation(p.position);
      }
      const rsiMacdExit = await shouldExitByRsiMacd(p).catch((error) => ({
        triggered: false,
        reason: `RSI+MACD exit unavailable: ${error.message}`,
      }));
      if (rsiMacdExit.triggered) {
        exitMap.set(p.position, rsiMacdExit.reason);
        log("state", `Exit alert for ${p.pair}: ${rsiMacdExit.reason}`);
        continue;
      }

      const exit = updatePnlAndCheckExits(p.position, p, config.management, config.exitLogic);
      if (exit) {
        if (exit.action === "TRAILING_TP" && exit.needs_confirmation && shouldUsePnlRecheck()) {
          if (queueTrailingDropConfirmation(p.position, exit.peak_pnl_pct, exit.current_pnl_pct, config.management.trailingDropPct)) {
            scheduleTrailingDropConfirmation(p.position);
          }
          continue;
        }
        exitMap.set(p.position, exit.reason);
        log("state", `Exit alert for ${p.pair}: ${exit.reason}`);
        continue;
      }

      const safetyExit = shouldTriggerSafetyExit(p);
      if (safetyExit.triggered) {
        exitMap.set(p.position, safetyExit.reason);
        log("state", `Exit alert for ${p.pair}: ${safetyExit.reason}`);
      }
    }

    // ── Deterministic rule checks (no LLM) ──────────────────────────
    // action: CLOSE | CLAIM | STAY | INSTRUCTION (needs LLM)
    const actionMap = new Map();
    for (const p of positionData) {
      // Hard exit — highest priority
      if (exitMap.has(p.position)) {
        actionMap.set(p.position, { action: "CLOSE", rule: "exit", reason: exitMap.get(p.position) });
        continue;
      }
      // Instruction-set — pass to LLM, can't parse in JS
      if (p.instruction) {
        actionMap.set(p.position, { action: "INSTRUCTION" });
        continue;
      }

      const closeRule = getDeterministicCloseRule(p, config.management);
      if (closeRule) {
        actionMap.set(p.position, closeRule);
        continue;
      }
      // Claim rule
      if ((p.unclaimed_fees_usd ?? 0) >= config.management.minClaimAmount) {
        actionMap.set(p.position, { action: "CLAIM" });
        continue;
      }
      actionMap.set(p.position, { action: "STAY" });
    }

    // ── Build JS report ──────────────────────────────────────────────
    const totalValue = positionData.reduce((s, p) => s + (p.total_value_usd ?? 0), 0);
    const totalUnclaimed = positionData.reduce((s, p) => s + (p.unclaimed_fees_usd ?? 0), 0);

    const reportLines = positionData.map((p) => {
      const act = actionMap.get(p.position);
      const rangeStatus = p.in_range ? "🟢 Dalam Range" : `🔴 OOR ${p.minutes_out_of_range ?? 0}m`;
      const val = config.management.solMode ? `◎${p.total_value_usd ?? "?"}` : `$${p.total_value_usd ?? "?"}`;
      const unclaimed = config.management.solMode ? `◎${p.unclaimed_fees_usd ?? "?"}` : `$${p.unclaimed_fees_usd ?? "?"}`;
      let statusIcon = "🔹";
      let statusLabel = "Tidak ada aksi";
      if (act.action === "INSTRUCTION") { statusIcon = "📝"; statusLabel = "Evaluasi instruksi"; }
      else if (act.action === "CLOSE") { statusIcon = "🔴"; statusLabel = "Tutup posisi"; }
      else if (act.action === "CLAIM") { statusIcon = "💸"; statusLabel = "Claim fee"; }
      const lines = [
        `📌 ${p.pair}`,
        `   💰 ${val} • PnL ${p.pnl_pct ?? "?"}% • Fee ${unclaimed}`,
        `   ⏱️ ${p.age_minutes ?? "?"}m • Yield ${p.fee_per_tvl_24h ?? "?"}%/24h • ${rangeStatus}`,
        `   ${statusIcon} ${statusLabel}`,
      ];
      if (p.instruction) lines.push(`   📝 "${p.instruction}"`);
      if (act.action === "CLOSE" && act.rule === "exit") lines.push(`   ⚡ ${act.reason}`);
      if (act.action === "CLOSE" && act.rule && act.rule !== "exit") lines.push(`   ⚡ Rule ${act.rule}: ${act.reason}`);
      if (act.action === "CLAIM") lines.push(`   💸 Auto-claim fee`);
      return lines.join("\n");
    });

    const needsAction = [...actionMap.values()].filter(a => a.action !== "STAY");
    const actionSummary = needsAction.length > 0
      ? needsAction.map(a => a.action === "INSTRUCTION" ? "Evaluasi instruksi" : `${a.action === "CLOSE" ? "Tutup" : a.action === "CLAIM" ? "Claim" : a.action}${a.reason ? ` (${a.reason})` : ""}`).join(", ")
      : "Semua posisi stabil";

    const cur = config.management.solMode ? "◎" : "$";
    mgmtReport = reportLines.join("\n\n") +
      `\n\n📊 Ringkasan\n💼 ${positions.length} posisi • ${cur}${totalValue.toFixed(4)} total • ${cur}${totalUnclaimed.toFixed(4)} fee\n🔹 ${actionSummary}`;

    // ── Call LLM only if action needed ──────────────────────────────
    const actionPositions = positionData.filter(p => {
      const a = actionMap.get(p.position);
      return a.action !== "STAY";
    });

    if (actionPositions.length > 0) {
      log("cron", `Management: ${actionPositions.length} action(s) needed — invoking LLM [model: ${config.llm.managementModel}]`);

      if (!silent && telegramEnabled() && !liveMessage) {
        liveMessage = await createLiveMessage("🤖 Meridian • Management", `${actionPositions.length} posisi butuh aksi.`);
      }

      const actionBlocks = actionPositions.map((p) => {
        const act = actionMap.get(p.position);
        return [
          `POSITION: ${p.pair} (${p.position})`,
          `  pool: ${p.pool}`,
          `  action: ${act.action}${act.rule && act.rule !== "exit" ? ` — Rule ${act.rule}: ${act.reason}` : ""}${act.rule === "exit" ? ` — ⚡ Trailing TP: ${act.reason}` : ""}`,
          `  pnl_pct: ${p.pnl_pct}% | unclaimed_fees: ${cur}${p.unclaimed_fees_usd} | value: ${cur}${p.total_value_usd} | fee_per_tvl_24h: ${p.fee_per_tvl_24h ?? "?"}%`,
          `  bins: lower=${p.lower_bin} upper=${p.upper_bin} active=${p.active_bin} | oor_minutes: ${p.minutes_out_of_range ?? 0}`,
          p.instruction ? `  instruction: "${p.instruction}"` : null,
        ].filter(Boolean).join("\n");
      }).join("\n\n");

      const { content } = await agentLoop(`
MANAGEMENT ACTION REQUIRED — ${actionPositions.length} position(s)

${actionBlocks}

RULES:
- CLOSE: call close_position only — it handles fee claiming internally, do NOT call claim_fees first
- CLAIM: call claim_fees with position address
- INSTRUCTION: evaluate the instruction condition. If met → close_position. If not → HOLD, do nothing.
- ⚡ exit alerts: close immediately, no exceptions

Execute the required actions. Do NOT re-evaluate CLOSE/CLAIM — rules already applied. Just execute.
After executing, write a brief one-line result per position.
      `, config.llm.maxSteps, [], "MANAGER", config.llm.managementModel, 2048, {
        onToolStart: async ({ name }) => { await liveMessage?.toolStart(name); },
        onToolFinish: async ({ name, result, success }) => { await liveMessage?.toolFinish(name, result, success); },
      });

      mgmtReport += `\n\n${content}`;
    } else {
      log("cron", "Management: all positions STAY — skipping LLM");
      await liveMessage?.note("No tool actions needed.");
    }

    // Trigger screening after management
    const afterPositions = await getMyPositions({ force: true }).catch(() => null);
    const afterCount = afterPositions?.positions?.length ?? 0;
    if (afterCount < config.risk.maxPositions && Date.now() - _screeningLastTriggered > screeningCooldownMs) {
      log("cron", `Post-management: ${afterCount}/${config.risk.maxPositions} positions — triggering screening`);
      runScreeningCycle({ silent: true }).catch((e) => log("cron_error", `Triggered screening failed: ${e.message}`));
    }
  } catch (error) {
    log("cron_error", `Management cycle failed: ${error.message}`);
    mgmtReport = `Management cycle failed: ${error.message}`;
  } finally {
    _managementBusy = false;
    if (!silent && telegramEnabled()) {
      if (mgmtReport) {
        const prepared = prepareManagementTelegramReport(mgmtReport);
        if (!prepared.send) {
          log("telegram_quiet", "Management report not sent to Telegram");
          if (liveMessage) await liveMessage.finalize("Siklus management selesai. Detail dicatat di audit log.").catch(() => {});
        } else if (liveMessage) await liveMessage.finalize(prepared.text).catch(() => {});
        else sendMarkdown(`🤖 **Meridian • Manajemen**\n\n${prepared.text}`).catch(() => { });
      }
      for (const p of positions) {
        if (!p.in_range && p.minutes_out_of_range >= config.management.outOfRangeWaitMinutes) {
          notifyOutOfRange({ pair: p.pair, minutesOOR: p.minutes_out_of_range }).catch(() => { });
        }
      }
    }
  }
  return mgmtReport;
}

export async function runScreeningCycle({ silent = false } = {}) {
  if (_screeningBusy) {
    log("cron", "Screening skipped — previous cycle still running");
    return null;
  }
  _screeningBusy = true; // set immediately — prevents TOCTOU race with concurrent callers
  _screeningLastTriggered = Date.now();

  // Hard guards — don't even run the agent if preconditions aren't met
  let prePositions, preBalance;
  let liveMessage = null;
  let screenReport = null;
  try {
    [prePositions, preBalance] = await Promise.all([getMyPositions({ force: true }), getWalletBalances()]);
    const logicalCount = config.dualSided?.enabled ? getLogicalPositionCount() : prePositions.total_positions;
    if (logicalCount >= config.risk.maxPositions) {
      log("cron", `Screening skipped — max positions reached (${logicalCount}/${config.risk.maxPositions}${config.dualSided?.enabled ? " logical" : ""})`);
      screenReport = `Screening skipped — max positions reached (${logicalCount}/${config.risk.maxPositions}).`;
      appendDecision({
        type: "skip",
        actor: "SCREENER",
        summary: "Screening skipped",
        reason: `Max positions reached (${logicalCount}/${config.risk.maxPositions})`,
      });
      _screeningBusy = false;
      return screenReport;
    }
    const minRequired = config.management.deployAmountSol + config.management.gasReserve;
    const isDryRun = process.env.DRY_RUN === "true";
    const paperRequiresBalance = isDryRun && config.paper?.enabled !== false && config.paper?.requiresWalletBalance !== false;
    const paperMinRequired = config.management.minSolToOpen ?? config.management.deployAmountSol ?? 0;
    const paperWallet = paperRequiresBalance ? getPaperWalletSummary(config.paper?.initialBalanceSol ?? 1) : null;
    if (paperRequiresBalance && paperWallet.balance_sol < paperMinRequired) {
      log("cron", `Screening skipped — paper wallet balance too low (${paperWallet.balance_sol.toFixed(3)} < ${paperMinRequired} SOL)`);
      screenReport = `Screening skipped — paper wallet balance too low (${paperWallet.balance_sol.toFixed(3)} < ${paperMinRequired} SOL).`;
      appendDecision({
        type: "skip",
        actor: "SCREENER",
        summary: "Screening skipped",
        reason: `Paper wallet balance too low (${paperWallet.balance_sol.toFixed(3)} < ${paperMinRequired} SOL)`,
      });
      _screeningBusy = false;
      return screenReport;
    }
    if (!isDryRun && preBalance.sol < minRequired) {
      log("cron", `Screening skipped — insufficient SOL (${preBalance.sol.toFixed(3)} < ${minRequired} needed for deploy + gas)`);
      screenReport = `Screening skipped — insufficient SOL (${preBalance.sol.toFixed(3)} < ${minRequired} needed for deploy + gas).`;
      appendDecision({
        type: "skip",
        actor: "SCREENER",
        summary: "Screening skipped",
        reason: `Insufficient SOL (${preBalance.sol.toFixed(3)} < ${minRequired})`,
      });
      _screeningBusy = false;
      return screenReport;
    }
  } catch (e) {
    log("cron_error", `Screening pre-check failed: ${e.message}`);
    screenReport = `Screening pre-check failed: ${e.message}`;
    _screeningBusy = false;
    return screenReport;
  }
  if (!silent && telegramEnabled() && telegramNotifyConfig().notifyScreeningStart === true) {
    liveMessage = await createLiveMessage("🤖 Meridian • Screening", "Agent sedang mencari pool DLMM yang layak untuk LP...");
  }
  timers.screeningLastRun = Date.now();
  log("cron", `Starting screening cycle [model: ${config.llm.screeningModel}]`);
  try {
    // Reuse pre-fetched balance — no extra RPC call needed
    const currentBalance = preBalance;
    const paperWallet = process.env.DRY_RUN === "true" && config.paper?.enabled !== false
      ? getPaperWalletSummary(config.paper?.initialBalanceSol ?? 1)
      : null;
    const deployBalanceSol = paperWallet ? paperWallet.balance_sol : currentBalance.sol;
    const deployAmount = computeDeployAmount(deployBalanceSol);
    log("cron", `Computed deploy amount: ${deployAmount} SOL (${paperWallet ? `paper wallet: ${deployBalanceSol} SOL` : `wallet: ${currentBalance.sol} SOL`})`);

    // Load active strategy
    const activeStrategy = getActiveStrategy();
    const deployStrategy = config.strategy.strategy;
    const strategyBlock = `DEPLOY STRATEGY: ${deployStrategy} (from config) | bins_above: 0 (FIXED — never change) | deposit: SOL only (amount_y, amount_x=0)`
      + (activeStrategy ? `\nSTRATEGY CONTEXT: ${activeStrategy.name} — entry: ${activeStrategy.entry?.condition || "n/a"} | exit: ${activeStrategy.exit?.notes || "n/a"} | best for: ${activeStrategy.best_for}` : "");

    // Fetch top candidates, then recon each sequentially with a small delay to avoid 429s
    const topCandidates = await getTopCandidates({ limit: 10 }).catch(() => null);
    const candidates = (topCandidates?.candidates || topCandidates?.pools || []).slice(0, 10);
    const earlyFilteredExamples = topCandidates?.filtered_examples || [];

    const allCandidates = [];
    for (const pool of candidates) {
      const mint = pool.base?.mint;
      const [smartWallets, narrative, tokenInfo] = await Promise.allSettled([
        checkSmartWalletsOnPool({ pool_address: pool.pool }),
        mint ? getTokenNarrative({ mint }) : Promise.resolve(null),
        mint ? getTokenInfo({ query: mint }) : Promise.resolve(null),
      ]);
      allCandidates.push({
        pool,
        sw: smartWallets.status === "fulfilled" ? smartWallets.value : null,
        n: narrative.status === "fulfilled" ? narrative.value : null,
        ti: tokenInfo.status === "fulfilled" ? tokenInfo.value?.results?.[0] : null,
        mem: recallForPool(pool.pool),
      });
      await new Promise(r => setTimeout(r, 150)); // avoid 429s
    }

    // Hard filters after token recon — block launchpads and excessive Jupiter bot holders
    const filteredOut = [];
    const passing = allCandidates.filter(({ pool, ti }) => {
      const launchpad = ti?.launchpad ?? null;
      if (launchpad && config.screening.allowedLaunchpads?.length > 0 && !config.screening.allowedLaunchpads.includes(launchpad)) {
        log("screening", `Skipping ${pool.name} — launchpad ${launchpad} not in allow-list`);
        filteredOut.push({ name: pool.name, reason: `launchpad ${launchpad} not in allow-list` });
        return false;
      }
      if (launchpad && config.screening.blockedLaunchpads.includes(launchpad)) {
        log("screening", `Skipping ${pool.name} — blocked launchpad (${launchpad})`);
        filteredOut.push({ name: pool.name, reason: `blocked launchpad (${launchpad})` });
        return false;
      }
      const botPct = ti?.audit?.bot_holders_pct;
      const maxBotHoldersPct = config.screening.maxBotHoldersPct;
      if (botPct != null && maxBotHoldersPct != null && botPct > maxBotHoldersPct) {
        log("screening", `Bot-holder filter: dropped ${pool.name} — bots ${botPct}% > ${maxBotHoldersPct}%`);
        filteredOut.push({ name: pool.name, reason: `bot holders ${botPct}% > ${maxBotHoldersPct}%` });
        return false;
      }
      return true;
    });
    log(
      "screening_summary",
      `Recon funnel | candidates_for_recon=${candidates.length} | recon_pass=${passing.length} | recon_reject=${filteredOut.length} | final_before_ai=${passing.length}`,
    );

    if (passing.length === 0) {
      const combined = filteredOut.length > 0 ? filteredOut : earlyFilteredExamples;
      const combinedExamples = combined.slice(0, 3)
        .map((entry) => `- ${entry.name}: ${entry.reason}`)
        .join("\n");
      log("ai_budget", "Skipped screening AI — no candidate passed deterministic/recon filters");
      screenReport = combinedExamples
        ? `📭 Tidak ada kandidat yang lolos filter.\n\n❌ Ditolak:\n${combinedExamples}`
        : `📭 Tidak ada kandidat yang memenuhi kriteria saat ini.\nSemua pool tersaring oleh filter launchpad atau kualitas holder.`;
      appendDecision({
        type: "no_deploy",
        actor: "SCREENER",
        summary: "No candidates available",
        reason: combinedExamples || "All candidates filtered before deploy",
        rejected: combined.slice(0, 5).map((entry) => `${entry.name}: ${entry.reason}`),
      });
      return screenReport;
    }

    if (passing.length === 1) {
      const skipReason = getLoneCandidateSkipReason(passing[0]);
      if (skipReason) {
        const candidateName = passing[0].pool?.name || "unknown";
        log("ai_budget", `Skipped screening AI — single candidate ${candidateName} failed deterministic lone-candidate rule: ${skipReason}`);
        screenReport = [
          "⛔ Tidak Jadi Deploy",
          "",
          "Siklus selesai tanpa entry yang valid.",
          "",
          `🏆 Kandidat terbaik: ${candidateName}`,
          "",
          `❌ Alasan: Hanya satu kandidat lolos filter, namun tidak layak deploy — ${skipReason}.`,
          "",
          `📋 Ditolak:`,
          `• ${candidateName}: ${skipReason}`,
        ].join("\n");
        appendDecision({
          type: "no_deploy",
          actor: "SCREENER",
          summary: "Single candidate skipped",
          reason: skipReason,
          pool: passing[0].pool?.pool,
          pool_name: candidateName,
        });
        return screenReport;
      }
    }

    const cachedAnalyses = getCachedCandidateAnalyses(passing);
    if (cachedAnalyses.length > 0 && cachedAnalyses.every((entry) => entry.cache)) {
      screenReport = formatCachedAiSkipReport(cachedAnalyses);
      log("ai_budget", `Skipped screening AI — ${cachedAnalyses.length} candidate(s) already analyzed within ${AI_POOL_ANALYSIS_CACHE_HOURS}h cache window`);
      appendDecision({
        type: "no_deploy",
        actor: "SCREENER",
        summary: "AI skipped by pool analysis cache",
        reason: `All ${cachedAnalyses.length} passing candidate(s) had fresh AI analysis cache`,
        rejected: cachedAnalyses.slice(0, 5).map(({ pool, cache }) => `${pool.name}: cached ${cache.age_minutes}m ago (${cache.decision})`),
        metrics: {
          ai_skipped: true,
          cache_hours: AI_POOL_ANALYSIS_CACHE_HOURS,
          cached_candidates: cachedAnalyses.length,
        },
      });
      return screenReport;
    }

    // Pre-fetch active_bin for all passing candidates in parallel
    const activeBinResults = await Promise.allSettled(
      passing.map(({ pool }) => getActiveBin({ pool_address: pool.pool }))
    );

    // Build compact candidate blocks
    const candidateBlocks = passing.map(({ pool, sw, n, ti, mem }, i) => {
      const botPct = ti?.audit?.bot_holders_pct ?? "?";
      const top10Pct = ti?.audit?.top_holders_pct ?? "?";
      const feesSol = ti?.global_fees_sol ?? "?";
      const launchpad = ti?.launchpad ?? null;
      const priceChange = ti?.stats_1h?.price_change;
      const netBuyers = ti?.stats_1h?.net_buyers;
      const activeBin = activeBinResults[i]?.status === "fulfilled" ? activeBinResults[i].value?.binId : null;

      const pvpLine = pool.is_pvp
        ? `  pvp: HIGH — rival ${pool.pvp_rival_name || pool.pvp_symbol} (${pool.pvp_rival_mint?.slice(0, 8)}...) has pool ${pool.pvp_rival_pool?.slice(0, 8)}..., tvl=$${pool.pvp_rival_tvl}, holders=${pool.pvp_rival_holders}, fees=${pool.pvp_rival_fees}SOL`
        : null;

      const safetyLine = pool.safety
        ? `  safety: score=${pool.safety.rugcheckScore ?? "unknown"}, lpLocked=${pool.safety.lpLockedPct != null ? `${pool.safety.lpLockedPct.toFixed(1)}%` : "unknown"}, program=${pool.safety.tokenProgram}${pool.safety.rugcheckUnreachable ? " (WARNING: Rugcheck unreachable - limit exposure to 50%)" : ""}${pool.safety.lowLpLocked ? " (WARNING: Low LP locking)" : ""}`
        : null;
      const reboundLine = pool.special_mode === "rebound" && pool.rebound_signal?.triggered
        ? `  special_mode: REBOUND - ${pool.rebound_signal.reason}; 1h=${pool.rebound_signal.metrics?.price_change_1h_pct ?? "?"}%, 4h=${pool.rebound_signal.metrics?.price_change_4h_pct ?? "?"}%, volTrend=${pool.rebound_signal.metrics?.volume_trend_ratio ?? "?"}x, hype=${pool.rebound_signal.metrics?.hype_score ?? "?"}; deploy_tool=deploy_rebound_position`
        : null;

      const block = [
        `POOL: ${pool.name} (${pool.pool})`,
        `  metrics: bin_step=${pool.bin_step}, fee_pct=${pool.fee_pct}%, fee_tvl=${pool.fee_active_tvl_ratio}, vol=$${pool.volume_window}, tvl=$${pool.tvl ?? pool.active_tvl}, volatility_${pool.volatility_timeframe || "30m"}=${pool.volatility}, mcap=$${pool.mcap}, organic=${pool.organic_score}${pool.token_age_hours != null ? `, age=${pool.token_age_hours}h` : ""}`,
        `  audit: top10=${top10Pct}%, bots=${botPct}%, fees=${feesSol}SOL${launchpad ? `, launchpad=${launchpad}` : ""}`,
        pvpLine,
        safetyLine,
        reboundLine,
        `  smart_wallets: ${sw?.in_pool?.length ?? 0} present${sw?.in_pool?.length ? ` → CONFIDENCE BOOST (${sw.in_pool.map(w => w.name).join(", ")})` : ""}`,
        activeBin != null ? `  active_bin: ${activeBin}` : null,
        priceChange != null ? `  1h: price${priceChange >= 0 ? "+" : ""}${priceChange}%, net_buyers=${netBuyers ?? "?"}` : null,
        n?.narrative ? `  narrative_untrusted: ${sanitizeUntrustedPromptText(n.narrative, 500)}` : `  narrative_untrusted: none`,
        mem ? `  memory_untrusted: ${sanitizeUntrustedPromptText(mem, 500)}` : null,
      ].filter(Boolean).join("\n");

      // Stage signals for Darwinian weighting — captured before LLM decides
      if (config.darwin?.enabled) {
        const baseMint = pool.base?.mint || pool.base_mint || ti?.mint || null;
        stageSignals(pool.pool, {
          base_mint:             baseMint,
          organic_score:         pool.organic_score         ?? null,
          fee_tvl_ratio:         pool.fee_active_tvl_ratio  ?? null,
          volume:                pool.volume_window         ?? null,
          mcap:                  pool.mcap                  ?? null,
          holder_count:          ti?.holders                ?? null,
          smart_wallets_present: (sw?.in_pool?.length ?? 0) > 0,
          narrative_quality:     n?.narrative ? "present" : "absent",
          volatility:            pool.volatility            ?? null,
        });
      }

      return block;
    });

    const weightsSummary = config.darwin?.enabled ? getWeightsSummary() : null;

    let deployAttempted = false;
    let deploySucceeded = false;
    if (!silent && telegramEnabled() && !liveMessage) {
      liveMessage = await createLiveMessage("🤖 Meridian • Screening", `${passing.length} kandidat lolos filter. Menjalankan AI...`);
    }
    const { content } = await agentLoop(`
SCREENING CYCLE
${strategyBlock}
Positions: ${prePositions.total_positions}/${config.risk.maxPositions} | SOL: ${deployBalanceSol.toFixed(3)}${paperWallet ? " paper" : ""} | Deploy: ${deployAmount} SOL

PRE-LOADED CANDIDATES (${passing.length} pools):
${candidateBlocks.join("\n\n")}

STEPS:
1. Decide if any candidate is actually worth deploying. One surviving candidate is not automatically good enough.
2. Pick the best candidate based on narrative quality, smart wallets, and pool metrics.
   Candidate bin_step is valid when it is within [${config.screening.minBinStep},${config.screening.maxBinStep}]. Do not apply stale bin_step ranges from older presets.
3. If a candidate has special_mode=REBOUND and rebound_signal.triggered=true, call deploy_rebound_position instead of deploy_position. Keep amount omitted unless you need a smaller amount; the tool applies Rebound caps. Pass rebound_signal, pool_name, base_mint, volatility, fee_tvl_ratio, organic_score, max_price when available.
4. Otherwise call deploy_position (active_bin is pre-fetched above — no need to call get_active_bin).
   bins_below = round(${config.strategy.minBinsBelow} + (candidate volatility/5)*(${config.strategy.maxBinsBelow - config.strategy.minBinsBelow})) clamped to [${config.strategy.minBinsBelow},${config.strategy.maxBinsBelow}].
   pass deploy_position.volatility = the candidate volatility value.
   Also pass pool_name, base_mint, fee_tvl_ratio, organic_score, top10_pct, migration_age_hours, entry_tvl, entry_volume, and entry_holders when available from the candidate.
   For single-side SOL deploys, do not invent upside:
   set amount_y only, keep amount_x = 0, keep bins_above = 0, and let the upper bin stay at the active bin.
5. Report in this exact format (use bold markdown tags for headers and bold list names, no horizontal lines, no tables, no pipe characters, translate all labels to Indonesian):
   🚀 **Posisi Baru Berhasil Dibuka**

   **Pasangan:** <pool name>
   **Kontrak Pool:** \`<pool address>\`

   💰 **Investasi:** <deploy amount> SOL (Strategi: <strategy> • Bin Aktif: <active_bin>)
   📊 **Rentang Harga:** <minPrice> → <maxPrice>
   📈 **Cakupan Rentang:** <downside %> Downside • <upside %> Upside (Total Lebar: <total width %>)

   📊 **Metrik Pasar:**
   • Fee/TVL: <x>%
   • Volume: $<x>
   • TVL: $<x>
   • Volatilitas: <x>
   • Skor Organik: <x>
   • Mcap: $<x>
   • Umur Token: <x> jam

   🛡️ **Hasil Audit & Kepercayaan:**
   • Top 10 Holder: <x>%
   • Holder Robot (Bots): <x>%
   • Biaya Dibayar (Fees): <x> SOL
   • Smart Wallet Terdeteksi: <names or none>

   💡 **Analisis Keputusan (Mengapa Layak Deploy):**
   <2-4 kalimat ringkas mengapa pool ini terpilih, risiko utamanya, dan mengapa ia lebih unggul dari opsi lainnya>

   IMPORTANT:
   - Do NOT calculate the range percentages yourself.
   - Use the actual deploy_position tool result:
     range_coverage.downside_pct
     range_coverage.upside_pct
     range_coverage.width_pct

6. If no pool qualifies, report in this exact format instead:
   ⛔ **Laporan Screening: Tidak Ada Deployment**

   Siklus screening selesai tanpa menemukan entri yang memenuhi kriteria kelayakan.

   🏆 **Kandidat Terkuat:** <name or none>

   ❌ **Alasan Tidak Deploy:**
   <2-4 kalimat penjelasan mengapa kandidat terbaik tidak layak atau mengapa pasar belum kondusif>

   📋 **Daftar Kandidat Lain yang Ditolak:**
   <daftar flat singkat nama kandidat dan alasan singkat mengapa ditolak>
FINAL REPORT FORMAT OVERRIDE:
Use this final format instead of any earlier report template in this prompt.

If deploy succeeds:
🤖 **Meridian • Screening**

✅ Posisi LP dibuka
<pool name> dipilih untuk posisi LP.
Modal: <deploy amount> SOL
Strategi: <strategy>; Bin: <active_bin>
Range: <downside %> downside; <total width %> total
<1 kalimat kenapa pool ini layak>
Pantau: <1 risiko utama yang harus dipantau>

If no pool qualifies:
🤖 **Meridian • Screening**

⛔ Tidak deploy
<kandidat terkuat atau Tidak ada> jadi kandidat terkuat.
<alasan paling penting dalam 1 kalimat, pakai angka utama bila ada>
Entry ditahan karena <risiko utama jika entry dipaksa>.
Kandidat lain: <maks 2 kandidat lain + alasan super singkat>
<aksi berikutnya dalam 1 kalimat>

STRICT OUTPUT RULES:
- Indonesian only.
- Speak as "Agent", not as an analyst explaining your thoughts.
- Do not write "The analysis is", "Let me", "I will", or hidden reasoning.
- No horizontal lines, no tables, no pipe characters.
- Keep the whole report under 9 short lines.
- Use natural short lines like the templates above.
- Do not use these labels: Why, Risk, Rejected, Next.
- Do not add extra sections.
      `, config.llm.maxSteps, [], "SCREENER", config.llm.screeningModel, 2048, {
        onToolStart: async ({ name }) => {
          if (name === "deploy_position" || name === "deploy_rebound_position") deployAttempted = true;
          await liveMessage?.toolStart(name);
        },
        onToolFinish: async ({ name, result, success }) => {
          if (name === "deploy_position" || name === "deploy_rebound_position") {
            deployAttempted = true;
            deploySucceeded = Boolean(success && result?.success !== false && !result?.error && !result?.blocked);
          }
          await liveMessage?.toolFinish(name, result, success);
        },
      });
    screenReport = content;
    for (const { pool } of passing) {
      recordPoolAiAnalysis(pool.pool, {
        pool_name: pool.name,
        pool,
        decision: deploySucceeded ? "deploy_attempted_or_opened" : "no_deploy",
        reason: deployAttempted && !deploySucceeded ? "deploy attempted but did not succeed" : (deploySucceeded ? "deploy succeeded" : "AI decided no deploy or no successful deploy"),
        summary: cleanScreeningReport(content).slice(0, 650),
        model: config.llm.screeningModel,
        maxAgeHours: AI_POOL_ANALYSIS_CACHE_HOURS,
      });
    }
    if (/⛔\s*NO DEPLOY/i.test(content)) {
      appendDecision({
        type: "no_deploy",
        actor: "SCREENER",
        summary: "LLM chose no deploy",
        reason: cleanScreeningReport(content).slice(0, 500),
      });
    } else if (!deploySucceeded) {
      appendDecision({
        type: "no_deploy",
        actor: "SCREENER",
        summary: deployAttempted ? "Deploy attempt did not succeed" : "No successful deploy in screening cycle",
        reason: cleanScreeningReport(content).slice(0, 500),
      });
    }
  } catch (error) {
    log("cron_error", `Screening cycle failed: ${error.message}`);
    screenReport = `Screening cycle failed: ${error.message}`;
  } finally {
    _screeningBusy = false;
    if (!silent && telegramEnabled()) {
      if (screenReport) {
        const prepared = prepareScreeningTelegramReport(screenReport);
        if (!prepared.send) {
          log("telegram_quiet", "Screening report not sent to Telegram");
          if (liveMessage) await liveMessage.finalize("Siklus screening selesai. Detail dicatat di audit log.").catch(() => {});
        } else {
          const finalText = /Meridian/i.test(prepared.text)
            ? prepared.text
            : `🔍 **Siklus Screening**\n\n${prepared.text}`;
          if (liveMessage) await liveMessage.finalize("Siklus screening selesai. Laporan dikirim terpisah.").catch(() => {});
          sendMarkdown(finalText).catch(() => { });
        }
      }
    }
  }
  return screenReport;
}
async function deployFastScannerSignal(signal) {
  const candidate = signal?.candidate;
  if (!candidate?.pool) return null;

  const [positionsResult, wallet] = await Promise.all([
    getMyPositions({ force: true }),
    getWalletBalances(),
  ]);
  const logicalCount = config.dualSided?.enabled ? getLogicalPositionCount() : positionsResult.total_positions;
  if (logicalCount >= config.risk.maxPositions) {
    log("fast_scanner", `Deploy skipped for ${candidate.name}: max positions reached (${logicalCount}/${config.risk.maxPositions})`);
    return null;
  }

  const isDryRun = process.env.DRY_RUN === "true";
  const paperWallet = isDryRun && config.paper?.enabled !== false
    ? getPaperWalletSummary(config.paper?.initialBalanceSol ?? 1)
    : null;
  const mode = paperWallet ? "PAPER" : isDryRun ? "DRY RUN" : "LIVE";
  const deployBalanceSol = paperWallet ? paperWallet.balance_sol : wallet.sol;
  const deployAmount = computeDeployAmount(deployBalanceSol);
  const minRequired = isDryRun
    ? (config.management.minSolToOpen ?? config.management.deployAmountSol ?? 0)
    : deployAmount + config.management.gasReserve;

  if (deployBalanceSol < minRequired) {
    log("fast_scanner", `Deploy skipped for ${candidate.name}: balance ${deployBalanceSol} SOL < required ${minRequired} SOL`);
    return null;
  }

  const binsBelow = computeBinsBelow(candidate.volatility);
  log("fast_scanner", `Deploy trigger accepted: ${candidate.name} | ${signal.reason} | amount=${deployAmount} SOL | bins=${binsBelow}`);

  const result = await executeTool("deploy_position", {
    pool_address: candidate.pool,
    amount_y: deployAmount,
    amount_x: 0,
    strategy: config.strategy.strategy,
    bins_below: binsBelow,
    bins_above: 0,
    pool_name: candidate.name,
    base_mint: candidate.base?.mint || candidate.base_mint || null,
    bin_step: candidate.bin_step,
    base_fee: candidate.base_fee,
    volatility: candidate.volatility,
    fee_tvl_ratio: candidate.fee_active_tvl_ratio ?? candidate.fee_tvl_ratio,
    organic_score: candidate.organic_score,
    entry_tvl: candidate.tvl ?? candidate.active_tvl ?? null,
    entry_volume: candidate.volume_window ?? candidate.volume ?? null,
    entry_holders: candidate.holders ?? null,
    _notify_source: "fast_scanner",
  });

  const success = result?.success !== false && !result?.error && !result?.blocked;
  appendDecision({
    type: success ? "deploy" : "no_deploy",
    actor: "FAST_SCANNER",
    pool: candidate.pool,
    pool_name: candidate.name,
    summary: success ? "Fast scanner triggered deploy" : "Fast scanner deploy blocked/failed",
    reason: signal.reason,
    metrics: {
      signals: signal.signals,
      volume5m_usd: signal.metrics?.volume5mUsd,
      volume_ratio: signal.metrics?.volumeRatio,
      swap_count: signal.metrics?.swapCount,
      swap_ratio: signal.metrics?.swapRatio,
      price_change_pct: signal.metrics?.priceChangePct,
      deploy_amount_sol: deployAmount,
      bins_below: binsBelow,
      result_error: result?.error || result?.reason || null,
    },
  });

  const outcomeReason = result?.error || result?.reason || null;
  const isGuardBlock = typeof outcomeReason === "string" && outcomeReason.toLowerCase().includes("daily loss guard");
  if (success) {
    notifyFastScanner({
      pair: candidate.name,
      mode,
      pool: candidate.pool,
      signals: signal.signals,
      metrics: signal.metrics,
      candidate,
      status: "deployed",
      amountSol: deployAmount,
      binsBelow,
      strategy: config.strategy.strategy,
      dualSided: !!(result?.group_id || result?.split),
    }).catch(() => {});
  } else if (!isGuardBlock) {
    // Daily-loss-guard blocks are reported separately by the guard notification.
    notifyFastScanner({
      pair: candidate.name,
      mode,
      pool: candidate.pool,
      signals: signal.signals,
      metrics: signal.metrics,
      candidate,
      status: "blocked",
      reason: outcomeReason,
    }).catch(() => {});
    log("fast_scanner_warn", `Deploy failed/blocked for ${candidate.name}: ${outcomeReason || "unknown"}`);
  }
  return result;
}

async function runFastScannerTick({ pnlBusy = false } = {}) {
  if (!config.fastScanner?.enabled) return null;
  if (_fastScannerBusy || _managementBusy || _screeningBusy || busy || pnlBusy) return null;
  _fastScannerBusy = true;
  timers.fastScannerLastRun = Date.now();
  try {
    const scan = await scanFastScannerWatchlist();
    const trigger = scan?.triggered?.[0] || null;
    if (!trigger) return scan;
    if (config.fastScanner.autoDeploy === false) {
      log("fast_scanner", `Trigger observed but autoDeploy=false: ${trigger.name} | ${trigger.reason}`);
      return scan;
    }
    await deployFastScannerSignal(trigger);
    return scan;
  } catch (error) {
    log("fast_scanner_error", `Tick failed: ${error.message}`);
    return null;
  } finally {
    _fastScannerBusy = false;
  }
}

export function startCronJobs() {
  stopCronJobs(); // stop any running tasks before (re)starting

  const mgmtTask = cron.schedule(`*/${Math.max(1, config.schedule.managementIntervalMin)} * * * *`, async () => {
    if (_managementBusy) return;
    timers.managementLastRun = Date.now();
    await runManagementCycle();
  });

  const screenTask = cron.schedule(`*/${Math.max(1, config.schedule.screeningIntervalMin)} * * * *`, runScreeningCycle);

  const healthTask = cron.schedule(`0 * * * *`, async () => {
    if (_managementBusy) return;
    _managementBusy = true;
    log("cron", "Starting health check");
    try {
      await agentLoop(`
HEALTH CHECK

Summarize the current portfolio health, total fees earned, and performance of all open positions. Recommend any high-level adjustments if needed.
      `, config.llm.maxSteps, [], "MANAGER");
    } catch (error) {
      log("cron_error", `Health check failed: ${error.message}`);
    } finally {
      _managementBusy = false;
    }
  });

  // Morning Briefing at 8:00 AM UTC+7 (1:00 AM UTC)
  const briefingTask = cron.schedule(`0 1 * * *`, async () => {
    await runBriefing();
  }, { timezone: 'UTC' });

  // Every 6h — catch up if briefing was missed (agent restart, crash, etc.)
  const briefingWatchdog = cron.schedule(`0 */6 * * *`, async () => {
    await maybeRunMissedBriefing();
  }, { timezone: 'UTC' });

  // Lightweight PnL poller — updates trailing TP state between management cycles, no LLM.
  // Runs on public infra (RPC + Jupiter + Meteora deposits) so it can poll aggressively.
  const pnlPollMs = Math.max(1, Number(config.pnl.pollIntervalSec ?? 3)) * 1000;
  let _pnlPollBusy = false;
  const pnlPollInterval = setInterval(async () => {
    if (_managementBusy || _screeningBusy || _pnlPollBusy) return;
    if (getTrackedPositions(true).length === 0) return;
    _pnlPollBusy = true;
    try {
      const result = await getMyPositions({ force: true, silent: true }).catch(() => null);
      if (!result?.positions?.length) return;
      for (const p of result.positions) {
        if (
          !p.pnl_pct_suspicious &&
          queuePeakConfirmation(p.position, p.pnl_pct, { immediate: !shouldUsePnlRecheck() }) &&
          shouldUsePnlRecheck()
        ) {
          schedulePeakConfirmation(p.position);
        }
        const exit = updatePnlAndCheckExits(p.position, p, config.management, config.exitLogic);
        if (exit) {
          if (exit.action === "TRAILING_TP" && exit.needs_confirmation && shouldUsePnlRecheck()) {
            if (queueTrailingDropConfirmation(p.position, exit.peak_pnl_pct, exit.current_pnl_pct, config.management.trailingDropPct)) {
              scheduleTrailingDropConfirmation(p.position);
            }
            continue;
          }
          const cooldownMs = config.schedule.managementIntervalMin * 60 * 1000;
          const sinceLastTrigger = Date.now() - _pollTriggeredAt;
          if (sinceLastTrigger >= cooldownMs) {
            _pollTriggeredAt = Date.now();
            log("state", `[PnL poll] Exit alert: ${p.pair} — ${exit.reason} — triggering management`);
            runManagementCycle({ silent: true }).catch((e) => log("cron_error", `Poll-triggered management failed: ${e.message}`));
          } else {
            log("state", `[PnL poll] Exit alert: ${p.pair} — ${exit.reason} — cooldown (${Math.round((cooldownMs - sinceLastTrigger) / 1000)}s left)`);
          }
          break;
        }
        const closeRule = getDeterministicCloseRule(p, config.management);
        if (closeRule) {
          const cooldownMs = config.schedule.managementIntervalMin * 60 * 1000;
          const sinceLastTrigger = Date.now() - _pollTriggeredAt;
          if (sinceLastTrigger >= cooldownMs) {
            _pollTriggeredAt = Date.now();
            log("state", `[PnL poll] Deterministic close rule: ${p.pair} — Rule ${closeRule.rule}: ${closeRule.reason} — triggering management`);
            runManagementCycle({ silent: true }).catch((e) => log("cron_error", `Poll-triggered management failed: ${e.message}`));
          } else {
            log("state", `[PnL poll] Deterministic close rule: ${p.pair} — Rule ${closeRule.rule}: ${closeRule.reason} — cooldown (${Math.round((cooldownMs - sinceLastTrigger) / 1000)}s left)`);
          }
          break;
        }
      }
    } finally {
      _pnlPollBusy = false;
    }
  }, pnlPollMs);

  let fastScannerInterval = null;
  if (config.fastScanner?.enabled) {
    const fastScannerMs = Math.max(15, Number(config.fastScanner.pollIntervalSec ?? 30)) * 1000;
    fastScannerInterval = setInterval(() => {
      runFastScannerTick({ pnlBusy: _pnlPollBusy }).catch((e) => log("fast_scanner_error", `Interval failed: ${e.message}`));
    }, fastScannerMs);
    log(
      "fast_scanner",
      `Enabled - watchlist=${config.fastScanner.watchlistLimit}, poll=${Math.round(fastScannerMs / 1000)}s, window=${config.fastScanner.rollingWindowSec}s, autoDeploy=${config.fastScanner.autoDeploy !== false}`,
    );
  }

  _cronTasks = [mgmtTask, screenTask, healthTask, briefingTask, briefingWatchdog];
  // Store interval ref so stopCronJobs can clear it
  _cronTasks._pnlPollInterval = pnlPollInterval;
  _cronTasks._fastScannerInterval = fastScannerInterval;
  log("cron", `Cycles started — management every ${config.schedule.managementIntervalMin}m, screening every ${config.schedule.screeningIntervalMin}m`);
}

// ═══════════════════════════════════════════
//  GRACEFUL SHUTDOWN
// ═══════════════════════════════════════════
let _shuttingDown = false;

function withTimeout(promise, ms) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function shutdown(signal) {
  if (_shuttingDown) {
    log("shutdown", `Received ${signal} while shutdown is already in progress.`);
    return;
  }
  _shuttingDown = true;

  log("shutdown", `Received ${signal}. Shutting down...`);
  stopPolling();
  stopCronJobs();

  const positions = await withTimeout(
    getMyPositions({ force: true, silent: true }).catch((error) => {
      log("shutdown", `Position snapshot failed during shutdown: ${error.message}`);
      return null;
    }),
    5000
  );
  if (positions) {
    log("shutdown", `Open positions at shutdown: ${positions.total_positions}`);
  } else {
    log("shutdown", "Open position snapshot skipped during shutdown timeout");
  }
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

// ═══════════════════════════════════════════
//  FORMAT CANDIDATES TABLE
// ═══════════════════════════════════════════
function formatCandidates(candidates) {
  if (!candidates.length) return "  No eligible pools found right now.";

  const lines = candidates.map((p, i) => {
    const name = (p.name || "unknown").padEnd(20);
    const ftvl = `${p.fee_active_tvl_ratio ?? p.fee_tvl_ratio}%`.padStart(8);
    const vol = `$${((p.volume_window || 0) / 1000).toFixed(1)}k`.padStart(8);
    const active = `${p.active_pct}%`.padStart(6);
    const org = String(p.organic_score).padStart(4);
    return `  [${i + 1}]  ${name}  fee/aTVL:${ftvl}  vol:${vol}  in-range:${active}  organic:${org}`;
  });

  return [
    "  #   pool                  fee/aTVL     vol    in-range  organic",
    "  " + "─".repeat(68),
    ...lines,
  ].join("\n");
}

function getDeterministicCloseRule(position, managementConfig) {
  const tracked = getTrackedPosition(position.position);
  const pnlSuspect = (() => {
    // Couldn't-price-this-tick flag (e.g. Jupiter outage) — never act on PnL rules.
    if (position.pnl_pct_suspicious) return true;
    if (position.pnl_pct == null) return false;
    if (position.pnl_pct > -90) return false;
    if (tracked?.amount_sol && (position.total_value_usd ?? 0) > 0.01) {
      log("cron_warn", `Suspect PnL for ${position.pair}: ${position.pnl_pct}% but position still has value — skipping PnL rules`);
      return true;
    }
    return false;
  })();

  // Phase 2A: minHoldMinutes guard - block all close rules except stop loss
  const minHoldMinutes = managementConfig.minHoldMinutes ?? 0;
  if (minHoldMinutes > 0 && (position.age_minutes ?? 0) < minHoldMinutes) {
    if (!pnlSuspect && position.pnl_pct != null && position.pnl_pct <= managementConfig.stopLossPct) {
      return { action: "CLOSE", rule: 1, reason: "stop loss" };
    }
    return null; // Hold — too young
  }

  if (!pnlSuspect && position.pnl_pct != null && position.pnl_pct <= managementConfig.stopLossPct) {
    return { action: "CLOSE", rule: 1, reason: "stop loss" };
  }
  if (!pnlSuspect && position.pnl_pct != null && position.pnl_pct >= managementConfig.takeProfitPct) {
    return { action: "CLOSE", rule: 2, reason: "take profit" };
  }
  // Phase 2B: Rule 3 with patience for profitable OOR-above positions
  if (
    position.active_bin != null &&
    position.upper_bin != null &&
    position.active_bin > position.upper_bin + managementConfig.outOfRangeBinsToClose
  ) {
    if (!pnlSuspect && position.pnl_pct != null && position.pnl_pct > 0) {
      const extraWait = managementConfig.oorProfitExtraWaitMinutes ?? 5;
      if ((position.minutes_out_of_range ?? 0) < extraWait) return null;
    }
    return { action: "CLOSE", rule: 3, reason: `pumped far above range (waited ${position.minutes_out_of_range ?? 0}m)` };
  }
  if (
    managementConfig.fastOorProfitExitEnabled &&
    !pnlSuspect &&
    position.active_bin != null &&
    position.upper_bin != null &&
    position.active_bin > position.upper_bin &&
    position.pnl_pct != null &&
    position.pnl_pct >= (managementConfig.fastOorProfitMinPnlPct ?? 0) &&
    (position.minutes_out_of_range ?? 0) >= (managementConfig.fastOorProfitWaitMinutes ?? managementConfig.outOfRangeWaitMinutes)
  ) {
    return { action: "CLOSE", rule: "fast_oor_profit", reason: "fast OOR profit exit" };
  }
  if (
    managementConfig.dumpOorEmergencyEnabled &&
    !pnlSuspect &&
    position.active_bin != null &&
    position.lower_bin != null &&
    position.active_bin < position.lower_bin &&
    position.pnl_pct != null &&
    position.pnl_pct <= (managementConfig.dumpOorMaxLossPct ?? managementConfig.stopLossPct) &&
    (position.minutes_out_of_range ?? 0) >= (managementConfig.dumpOorWaitMinutes ?? 0)
  ) {
    return { action: "CLOSE", rule: "dump_oor_emergency", reason: "dump OOR emergency" };
  }
  if (
    position.active_bin != null &&
    position.upper_bin != null &&
    position.active_bin > position.upper_bin &&
    (position.minutes_out_of_range ?? 0) >= managementConfig.outOfRangeWaitMinutes
  ) {
    return { action: "CLOSE", rule: 4, reason: "OOR" };
  }
  const currentFeePerTvl = Number(position.fee_per_tvl_24h);
  const peakFeePerTvl = Number(tracked?.peak_fee_per_tvl_24h);
  if (
    managementConfig.feeDecayExitEnabled &&
    Number.isFinite(currentFeePerTvl) &&
    Number.isFinite(peakFeePerTvl) &&
    peakFeePerTvl >= (managementConfig.feeDecayMinPeakFeePerTvl24h ?? managementConfig.minFeePerTvl24h ?? 0) &&
    currentFeePerTvl <= peakFeePerTvl * (1 - ((managementConfig.feeDecayDropPct ?? 50) / 100)) &&
    (position.age_minutes ?? 0) >= (managementConfig.feeDecayMinAgeMinutes ?? managementConfig.minAgeBeforeYieldCheck ?? 60)
  ) {
    return { action: "CLOSE", rule: "fee_decay", reason: "fee decay" };
  }
  if (
    position.fee_per_tvl_24h != null &&
    position.fee_per_tvl_24h < managementConfig.minFeePerTvl24h &&
    (position.age_minutes ?? 0) >= (managementConfig.minAgeBeforeYieldCheck ?? 60)
  ) {
    return { action: "CLOSE", rule: 5, reason: "low yield" };
  }
  return null;
}

// ═══════════════════════════════════════════
//  INTERACTIVE REPL
// ═══════════════════════════════════════════
const isTTY = process.stdin.isTTY;
let cronStarted = false;
let busy = false;
const _telegramQueue = []; // queued messages received while agent was busy
const sessionHistory = []; // persists conversation across REPL turns
const MAX_HISTORY = 20;    // keep last 20 messages (10 exchanges)
let _ttyInterface = null;
let _latestCandidates = [];
let _latestCandidatesAt = null;

function setLatestCandidates(candidates = []) {
  _latestCandidates = Array.isArray(candidates) ? candidates : [];
  _latestCandidatesAt = new Date().toISOString();
  setFastScannerWatchlist(_latestCandidates);
}

function getLatestCandidatesMeta() {
  return {
    candidates: _latestCandidates,
    count: _latestCandidates.length,
    updatedAt: _latestCandidatesAt,
  };
}

function describeLatestCandidates(limit = 5) {
  if (!_latestCandidates.length) return "Tidak ada kandidat tersimpan. Jalankan /screen terlebih dahulu.";
  const lines = _latestCandidates.slice(0, limit).map((pool, i) => {
    const feeTvl = pool.fee_active_tvl_ratio ?? pool.fee_tvl_ratio ?? "?";
    const vol = pool.volume_window ?? pool.volume_24h ?? "?";
    const active = pool.active_pct ?? "?";
    const organic = pool.organic_score ?? "?";
    return `${i + 1}. **${pool.name}**\n   • Fee/aTVL: ${feeTvl}%\n   • Volume: $${vol}\n   • In-Range: ${active}%\n   • Skor Organik: ${organic}`;
  });
  const age = _latestCandidatesAt ? new Date(_latestCandidatesAt).toLocaleString("id-ID", { hour12: false }) : "tidak diketahui";
  return `📋 **Kandidat Terkini (${_latestCandidates.length})** — diperbarui ${age}\n\n${lines.join("\n\n")}`;
}

function formatWalletStatusLegacy(wallet, positions) {
  const paperWallet = getPaperWalletSummary(config.paper?.initialBalanceSol ?? 1);
  const usePaperBalance = process.env.DRY_RUN === "true" && config.paper?.enabled !== false;
  const deployAmount = computeDeployAmount(usePaperBalance ? paperWallet.balance_sol : wallet.sol);
  const hive = isHiveMindEnabled() ? "aktif" : "nonaktif";
  return [
    `💳 **Saldo Dompet:** ${wallet.sol} SOL (~$${wallet.sol_usd})`,
    `🧪 **Saldo Paper:** ${paperWallet.balance_sol} SOL tersedia / ${paperWallet.deployed_sol} SOL deployed (Realized: ${paperWallet.realized_pnl_sol >= 0 ? "+" : ""}${paperWallet.realized_pnl_sol} SOL)`,
    `🏷️ **Harga SOL:** $${wallet.sol_price}`,
    `📂 **Posisi Terbuka:** ${positions.total_positions}/${config.risk.maxPositions}`,
    `🚀 **Alokasi Deploy Berikutnya:** ${deployAmount} SOL`,
    `🛡️ **Mode Simulasi (Dry Run):** ${process.env.DRY_RUN === "true" ? "Ya" : "Tidak"}`,
    `🧠 **HiveMind:** ${hive}`,
  ].join("\n");
}

function formatWalletStatus(wallet, positions) {
  const paperWallet = getPaperWalletSummary(config.paper?.initialBalanceSol ?? 1);
  const usePaperBalance = process.env.DRY_RUN === "true" && config.paper?.enabled !== false;
  const deployBalance = usePaperBalance ? paperWallet.balance_sol : wallet.sol;
  const deployAmount = computeDeployAmount(deployBalance);
  const list = Array.isArray(positions?.positions) ? positions.positions : [];
  const open = Number(positions?.total_positions ?? list.length) || 0;
  const inRange = list.filter((p) => p.in_range).length;
  const outRange = list.filter((p) => !p.in_range).length;
  const maxPositions = Number(config.risk.maxPositions ?? 0) || 0;
  const minOpen = Number(config.management.minSolToOpen ?? config.management.deployAmountSol ?? 0) || 0;
  const mode = process.env.DRY_RUN === "true" ? "DRY RUN" : "LIVE";
  const automation = cronStarted ? "Automation running" : "Automation paused";
  const garamAutomation = cronStarted ? "RUNNING" : "PAUSED";
  const garamReady = open >= maxPositions ? "FULL" : deployBalance < minOpen ? "LOW BAL" : "READY";
  return [
    "💎 **GARAM AGENT**",
    `${mode} • ${garamAutomation} • ${garamReady}`,
    "",
    `Wallet: ${wallet.sol} SOL real • ${paperWallet.balance_sol} SOL paper`,
    `Next deploy: ${deployAmount.toFixed(2)} SOL`,
    "",
    `Positions: ${open}/${maxPositions} open • ${inRange} in / ${outRange} out`,
    `Config: Single Side SOL • Pump.fun • ${fmtCompactUsd(config.screening.minTvl)}/${fmtCompactUsd(config.screening.minVolume)} • Top10 ${config.screening.maxTop10Pct}%`,
    "",
    "Next: /pool • /screen",
  ].join("\n");
  const deployReady = open >= maxPositions
    ? "Max posisi tercapai"
    : deployBalance < minOpen
      ? "Saldo kurang"
      : "Siap screening";

  return [
    `🤖 **Meridian Status • ${mode}**`,
    `🟢 Bot aktif • ${automation}`,
    "",
    "**Wallet**",
    `Real: ${wallet.sol} SOL`,
    `Paper: ${paperWallet.balance_sol} SOL available`,
    `Deploy next: ${deployAmount} SOL`,
    "",
    "**Position**",
    `Open: ${open}/${maxPositions}`,
    `Range: ${inRange} in • ${outRange} out`,
    `Status: ${deployReady}`,
    "",
    "Next: /pool atau /screen",
  ].join("\n");
}

function formatConfigSnapshot() {
  return [
    "⚙️ **Konfigurasi Sistem Aktif**",
    "",
    `• **Strategi:** ${config.strategy.strategy} (Bins Below: ${config.strategy.minBinsBelow}-${config.strategy.maxBinsBelow}, Default: ${config.strategy.defaultBinsBelow})`,
    `• **Paper Trading:** ${config.paper?.enabled ? "Aktif" : "Nonaktif"} (Learning weight: ${config.paper?.learningWeight ?? 0.35}, Require balance: ${config.paper?.requiresWalletBalance !== false ? "Ya" : "Tidak"})`,
    `• **Alokasi Deploy:** ${config.management.deployAmountSol} SOL (Gas Reserve: ${config.management.gasReserve} SOL, Maks Posisi: ${config.risk.maxPositions})`,
    `• **Batas Resiko:** SL ${config.management.stopLossPct}% / TP ${config.management.takeProfitPct}%`,
    `• **Trailing TP:** ${config.management.trailingTakeProfit ? "Aktif" : "Nonaktif"} (Trigger: ${config.management.trailingTriggerPct}%, Drop: ${config.management.trailingDropPct}%)`,
    `• **OOR (Out of Range):** Tunggu ${config.management.outOfRangeWaitMinutes}m | Cooldown: ${config.management.oorCooldownTriggerCount}x / ${config.management.oorCooldownHours}j`,
    `• **Redeploy Cooldown:** ${config.management.repeatDeployCooldownEnabled ? "Aktif" : "Nonaktif"} (${config.management.repeatDeployCooldownTriggerCount}x / ${config.management.repeatDeployCooldownHours}j | Min fee: ${config.management.repeatDeployCooldownMinFeeEarnedPct}%)`,
    `• **Yield Floor:** ${config.management.minFeePerTvl24h}% per 24j (Min umur: ${config.management.minAgeBeforeYieldCheck}m)`,
    `• **Screening:** Kategori ${config.screening.category} (${config.screening.timeframe}) | TVL: $${config.screening.minTvl}-$${config.screening.maxTvl}`,
    `• **Interval:** Kelola ${config.schedule.managementIntervalMin}m / Screening ${config.schedule.screeningIntervalMin}m`,
    `• **HiveMind:** ${isHiveMindEnabled() ? `Aktif (${config.hiveMind.agentId || "Tanpa ID"})` : "Nonaktif"}`,
  ].join("\n");
}

function shortAddress(value, chars = 8) {
  const text = String(value || "");
  if (text.length <= chars) return text || "?";
  return `${text.slice(0, chars)}...`;
}

function fmtMoney(value, cur = "$", digits = 2) {
  const n = Number(value);
  if (!Number.isFinite(n)) return `${cur}?`;
  return `${cur}${n.toFixed(digits)}`;
}

function fmtSignedMoney(value, cur = "$") {
  const n = Number(value);
  if (!Number.isFinite(n)) return `${cur}?`;
  const sign = n >= 0 ? "+" : "-";
  return `${sign}${cur}${Math.abs(n).toFixed(2)}`;
}

function fmtSignedPct(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "?";
  return `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;
}

function fmtCompactUsd(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "$?";
  if (Math.abs(n) >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (Math.abs(n) >= 1_000) return `$${(n / 1_000).toFixed(1)}k`;
  return `$${n.toFixed(0)}`;
}

function fmtMinutes(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "?";
  if (n < 60) return `${Math.max(0, Math.floor(n))}m`;
  const hours = Math.floor(n / 60);
  const minutes = Math.floor(n % 60);
  return minutes > 0 ? `${hours}j ${minutes}m` : `${hours}j`;
}

function positionHealthLabel(position) {
  if (!position.in_range) {
    const minutes = Number(position.minutes_out_of_range || 0);
    return `⚠️ Di luar range (${fmtMinutes(minutes)})`;
  }
  const feeTvl = Number(position.fee_per_tvl_24h);
  if (Number.isFinite(feeTvl) && feeTvl < Number(config.management.minFeePerTvl24h ?? 0)) {
    return "🟡 Dalam range, fee masih rendah";
  }
  return "🟢 Sehat, masih dalam range";
}

function positionActionHint(position) {
  if (!position.in_range) {
    const minutes = Number(position.minutes_out_of_range || 0);
    const wait = Number(config.management.outOfRangeWaitMinutes ?? 0);
    if (minutes >= wait) {
      return `Aksi: sudah melewati batas OOR ${wait}m. Siap dievaluasi untuk close/rebalance.`;
    }
    return `Aksi: pantau dulu. Auto-check close setelah OOR mencapai ${wait}m.`;
  }

  const age = Number(position.age_minutes || 0);
  const minAge = Number(config.management.minAgeBeforeYieldCheck ?? 0);
  const feeTvl = Number(position.fee_per_tvl_24h);
  const minFee = Number(config.management.minFeePerTvl24h ?? 0);
  if (Number.isFinite(feeTvl) && feeTvl < minFee && age < minAge) {
    return `Aksi: tunggu sampai umur ${minAge}m sebelum yield dinilai.`;
  }
  if (Number.isFinite(feeTvl) && feeTvl < minFee) {
    return `Aksi: fee/TVL di bawah target ${minFee}%. Pantau untuk close jika tetap lemah.`;
  }
  return "Aksi: biarkan jalan dan kumpulkan fee.";
}

function getScreeningRejectTotal(stats = {}) {
  return [
    "discovery_rejected",
    "blacklist_rejected",
    "bot_basic_rejected",
    "pvp_rejected",
    "dev_rejected",
    "indicator_rejected",
    "quote_rejected",
    "safety_rejected",
  ].reduce((sum, key) => sum + (Number(stats[key]) || 0), 0);
}

function getScreeningRejectBreakdown(stats = {}) {
  return [
    ["Discovery", stats.discovery_rejected],
    ["Blacklist", stats.blacklist_rejected],
    ["Basic", stats.bot_basic_rejected],
    ["PVP", stats.pvp_rejected],
    ["Dev", stats.dev_rejected],
    ["Indicator", stats.indicator_rejected],
    ["Quote", stats.quote_rejected],
    ["Safety", stats.safety_rejected],
  ]
    .filter(([, value]) => Number(value) > 0)
    .map(([label, value]) => `${label} ${value}`)
    .join(", ");
}

function formatPoolOverviewVerbose({ positionsResult, candidatesResult, candidatesError }) {
  const positions = Array.isArray(positionsResult?.positions) ? positionsResult.positions : [];
  const cur = config.management.solMode ? "◎" : "$";
  const totalValue = positions.reduce((sum, p) => sum + (Number(p.total_value_usd) || 0), 0);
  const totalPnl = positions.reduce((sum, p) => sum + (Number(p.pnl_usd) || 0), 0);
  const totalFees = positions.reduce((sum, p) => sum + (Number(p.unclaimed_fees_usd) || 0), 0);
  const paperCount = positions.filter((p) => p.paper).length;
  const liveCount = positions.length - paperCount;

  const lines = [
    "🏊 **Ringkasan Pool Meridian**",
    "",
    `**Posisi aktif:** ${positions.length} (${paperCount} paper, ${liveCount} live)`,
    `**Total nilai:** ${fmtMoney(totalValue, cur)} | **PnL:** ${fmtSignedMoney(totalPnl, cur)} | **Fee:** ${fmtMoney(totalFees, cur)}`,
    "",
    "**Posisi Dipantau**",
  ];

  if (positions.length === 0) {
    lines.push("Belum ada posisi terbuka.");
  } else {
    for (const [index, p] of positions.entries()) {
      const mode = p.paper ? "PAPER" : "LIVE";
      const feeTvl = Number.isFinite(Number(p.fee_per_tvl_24h)) ? `${Number(p.fee_per_tvl_24h).toFixed(2)}%` : "?";
      lines.push(
        "",
        `**${index + 1}. ${p.pair || "Pool"}** [${mode}]`,
        `Status: ${positionHealthLabel(p)}`,
        `Pool: \`${shortAddress(p.pool)}\``,
        `Range: ${p.lower_bin ?? "?"} → ${p.upper_bin ?? "?"} | Aktif: ${p.active_bin ?? "?"}`,
        `PnL: ${fmtSignedMoney(p.pnl_usd, cur)} (${fmtSignedPct(p.pnl_pct)}) | Fee: ${fmtMoney(p.unclaimed_fees_usd ?? 0, cur)}`,
        `Fee/TVL 24j: ${feeTvl} | Umur: ${fmtMinutes(p.age_minutes)}`,
        positionActionHint(p),
      );
    }
  }

  lines.push("", "**Radar Pool Baru**");

  if (candidatesError) {
    lines.push(`Screening kandidat belum bisa dibaca: ${candidatesError}`);
  } else {
    const candidates = Array.isArray(candidatesResult?.candidates) ? candidatesResult.candidates : [];
    const stats = candidatesResult?.screening_stats || {};
    const scanned = (Number(stats.api_returned) || 0) + (Number(stats.external_pools) || 0);
    const finalCandidates = Number(stats.final_candidates ?? candidates.length) || 0;
    const rejected = getScreeningRejectTotal(stats);
    const breakdown = getScreeningRejectBreakdown(stats);

    lines.push(
      `Discan: ${scanned} | Lolos: ${finalCandidates} | Ditolak: ${rejected}`,
      `External: ${Number(stats.external_signals || 0)} signal → ${Number(stats.external_pools || 0)} pool`,
    );
    if (breakdown) lines.push(`Alasan tolak: ${breakdown}`);

    if (candidates.length === 0) {
      const examples = Array.isArray(candidatesResult?.filtered_examples) ? candidatesResult.filtered_examples : [];
      lines.push("Belum ada kandidat baru yang cukup kuat untuk dievaluasi deploy.");
      if (examples.length > 0) {
        lines.push("Contoh yang ditolak:");
        for (const item of examples.slice(0, 2)) {
          lines.push(`- ${item.name || "Pool"}: ${item.reason || "tidak lolos filter"}`);
        }
      }
    } else {
      lines.push("Kandidat terbaik saat ini:");
      for (const [index, pool] of candidates.slice(0, 3).entries()) {
        lines.push(
          `${index + 1}. **${pool.name || "Pool"}** — Fee/TVL ${pool.fee_active_tvl_ratio ?? "?"}% | Vol ${fmtCompactUsd(pool.volume_window)} | TVL ${fmtCompactUsd(pool.tvl ?? pool.active_tvl)} | Organic ${pool.organic_score ?? "?"}`,
        );
      }
    }
  }

  lines.push(
    "",
    "**Kesimpulan Agent**",
    positions.some((p) => !p.in_range)
      ? "Ada posisi di luar range, tetapi keputusan close tetap mengikuti batas waktu OOR dan filter yield."
      : "Posisi yang ada masih layak dipantau. Tidak ada aksi manual wajib saat ini.",
    "",
    "Perintah cepat: `/pool <n>` detail posisi, `/close <n>` tutup posisi, `/screen` cari kandidat baru.",
  );

  return lines.join("\n");
}

function formatPoolOverview({ positionsResult, candidatesResult, candidatesError }) {
  const positions = Array.isArray(positionsResult?.positions) ? positionsResult.positions : [];
  const cur = config.management.solMode ? "◎" : "$";
  const totalValue = positions.reduce((sum, p) => sum + (Number(p.total_value_usd) || 0), 0);
  const totalPnl = positions.reduce((sum, p) => sum + (Number(p.pnl_usd) || 0), 0);
  const paperCount = positions.filter((p) => p.paper).length;
  const liveCount = positions.length - paperCount;
  const inRange = positions.filter((p) => p.in_range).length;
  const outRange = positions.length - inRange;

  const lines = [
    "🏊 **Meridian Pools**",
    `${positions.length} open (${paperCount} paper, ${liveCount} live) • ${inRange} in / ${outRange} out`,
    `Value: ${fmtMoney(totalValue, cur)} • PnL: ${fmtSignedMoney(totalPnl, cur)}`,
    "",
  ];

  if (positions.length === 0) {
    lines.push("No open position.");
  } else {
    for (const [index, p] of positions.entries()) {
      const mode = p.paper ? "P" : "L";
      const range = p.in_range ? "IN" : `OUT ${fmtMinutes(p.minutes_out_of_range)}`;
      const feeTvl = Number.isFinite(Number(p.fee_per_tvl_24h)) ? `${Number(p.fee_per_tvl_24h).toFixed(2)}%` : "?";
      lines.push(
        `${index + 1}. **${p.pair || "Pool"}** [${mode}] • ${range}`,
        `   ${fmtSignedMoney(p.pnl_usd, cur)} (${fmtSignedPct(p.pnl_pct)}) • Fee ${fmtMoney(p.unclaimed_fees_usd ?? 0, cur)} • F/TVL ${feeTvl}`,
        `   Bin ${p.lower_bin ?? "?"}→${p.upper_bin ?? "?"} | Aktif ${p.active_bin ?? "?"} | ${fmtMinutes(p.age_minutes)}`,
      );
    }
  }

  lines.push("", "**Radar**");
  if (candidatesError) {
    lines.push(`Screening error: ${candidatesError}`);
  } else {
    const candidates = Array.isArray(candidatesResult?.candidates) ? candidatesResult.candidates : [];
    const stats = candidatesResult?.screening_stats || {};
    const scanned = (Number(stats.api_returned) || 0) + (Number(stats.external_pools) || 0);
    const passed = Number(stats.final_candidates ?? candidates.length) || 0;
    const rejected = getScreeningRejectTotal(stats);
    lines.push(`Scan: ${scanned} • Lolos: ${passed} • Tolak: ${rejected}`);
    if (candidates.length > 0) {
      const top = candidates[0];
      lines.push(`Top: ${top.name || "Pool"} • Fee/TVL ${top.fee_active_tvl_ratio ?? "?"}% • Vol ${fmtCompactUsd(top.volume_window)}`);
    } else {
      lines.push("Top: belum ada kandidat layak.");
    }
  }

  const action = outRange > 0
    ? "Next: cek `/pool <n>` untuk posisi OUT, atau `/close <n>` jika perlu."
    : "Next: `/pool <n>` detail • `/screen` cari kandidat.";
  lines.push("", action);

  return lines.join("\n");
}

function meteoraPoolUrl(poolAddress) {
  return poolAddress ? `https://app.meteora.ag/dlmm/${encodeURIComponent(poolAddress)}` : null;
}

function dexscreenerSolanaUrl(address) {
  return address ? `https://dexscreener.com/solana/${encodeURIComponent(address)}` : null;
}

function buildPoolOverviewKeyboard({ positionsResult, candidatesResult }) {
  const rows = [];
  const positions = Array.isArray(positionsResult?.positions) ? positionsResult.positions : [];
  for (const [index, pos] of positions.slice(0, 2).entries()) {
    const url = meteoraPoolUrl(pos.pool);
    if (url) rows.push([{ text: `Pool #${index + 1}`, url }]);
  }

  const candidates = Array.isArray(candidatesResult?.candidates) ? candidatesResult.candidates : [];
  const top = candidates[0];
  if (top) {
    const row = [];
    const poolUrl = meteoraPoolUrl(top.pool);
    const tokenUrl = dexscreenerSolanaUrl(top.base?.mint);
    if (poolUrl) row.push({ text: "Top Pool", url: poolUrl });
    if (tokenUrl) row.push({ text: "Top Coin", url: tokenUrl });
    if (row.length) rows.push(row);
  }

  return rows;
}

function buildPoolDetailKeyboard(pos) {
  const row = [];
  const poolUrl = meteoraPoolUrl(pos?.pool);
  const tokenUrl = dexscreenerSolanaUrl(pos?.base_mint);
  if (poolUrl) row.push({ text: "Open Pool", url: poolUrl });
  if (tokenUrl) row.push({ text: "Open Coin", url: tokenUrl });
  return row.length ? [row] : [];
}

function formatPoolDetailCompact(pos, index) {
  const cur = config.management.solMode ? "◎" : "$";
  const mode = pos.paper ? "PAPER" : "LIVE";
  const rangeStatus = pos.in_range ? "IN RANGE" : `OUT ${fmtMinutes(pos.minutes_out_of_range)}`;
  const feeTvl = Number.isFinite(Number(pos.fee_per_tvl_24h)) ? `${Number(pos.fee_per_tvl_24h).toFixed(2)}%` : "?";
  return [
    `🔎 **Pool #${index + 1} • ${pos.pair}** [${mode}]`,
    `${rangeStatus} • ${fmtMinutes(pos.age_minutes)} • Fee/TVL ${feeTvl}`,
    "",
    `Value: ${fmtMoney(pos.total_value_usd ?? 0, cur)} • PnL: ${fmtSignedMoney(pos.pnl_usd, cur)} (${fmtSignedPct(pos.pnl_pct)})`,
    `Fee: ${fmtMoney(pos.unclaimed_fees_usd ?? 0, cur)}`,
    `Range: ${pos.lower_bin ?? "?"} → ${pos.upper_bin ?? "?"} | Aktif: ${pos.active_bin ?? "?"}`,
    `Pool: \`${shortAddress(pos.pool, 10)}\` • Pos: \`${shortAddress(pos.position, 10)}\``,
    pos.instruction ? `Note: "${escapeHTML(pos.instruction)}"` : null,
    "",
    pos.in_range ? "Next: monitor / close only if yield weak." : "Next: monitor OOR timer atau `/close <n>` jika perlu.",
  ].filter(Boolean).join("\n");
}

function parseConfigValue(raw) {
  const value = String(raw ?? "").trim();
  if (!value.length) return "";
  if (/^(true|false)$/i.test(value)) return value.toLowerCase() === "true";
  if (/^null$/i.test(value)) return null;
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  if ((value.startsWith("[") && value.endsWith("]")) || (value.startsWith("{") && value.endsWith("}"))) {
    return JSON.parse(value);
  }
  return value;
}

function settingValue(key) {
  const values = {
    solMode: config.management.solMode,
    lpAgentRelayEnabled: config.api.lpAgentRelayEnabled,
    chartIndicatorsEnabled: config.indicators.enabled,
    trailingTakeProfit: config.management.trailingTakeProfit,
    useDiscordSignals: config.screening.useDiscordSignals,
    blockPvpSymbols: config.screening.blockPvpSymbols,
    strategy: config.strategy.strategy,
    minBinsBelow: config.strategy.minBinsBelow,
    maxBinsBelow: config.strategy.maxBinsBelow,
    defaultBinsBelow: config.strategy.defaultBinsBelow,
    deployAmountSol: config.management.deployAmountSol,
    gasReserve: config.management.gasReserve,
    maxPositions: config.risk.maxPositions,
    maxDeployAmount: config.risk.maxDeployAmount,
    takeProfitPct: config.management.takeProfitPct,
    stopLossPct: config.management.stopLossPct,
    trailingTriggerPct: config.management.trailingTriggerPct,
    trailingDropPct: config.management.trailingDropPct,
    repeatDeployCooldownEnabled: config.management.repeatDeployCooldownEnabled,
    repeatDeployCooldownTriggerCount: config.management.repeatDeployCooldownTriggerCount,
    repeatDeployCooldownHours: config.management.repeatDeployCooldownHours,
    repeatDeployCooldownMinFeeEarnedPct: config.management.repeatDeployCooldownMinFeeEarnedPct,
    managementIntervalMin: config.schedule.managementIntervalMin,
    screeningIntervalMin: config.schedule.screeningIntervalMin,
    indicatorEntryPreset: config.indicators.entryPreset,
    indicatorExitPreset: config.indicators.exitPreset,
    rsiLength: config.indicators.rsiLength,
    indicatorIntervals: config.indicators.intervals,
    requireAllIntervals: config.indicators.requireAllIntervals,
  };
  return values[key];
}

function fmtSettingValue(value) {
  if (Array.isArray(value)) return value.join(",");
  if (typeof value === "boolean") return value ? "on" : "off";
  return String(value);
}

function settingButton(label, data) {
  return { text: label, callback_data: data };
}

function toggleButton(key, label) {
  return settingButton(`${label}: ${fmtSettingValue(settingValue(key))}`, `cfg:toggle:${key}`);
}

function stepButtons(key, label, step, { digits = 2 } = {}) {
  const value = Number(settingValue(key));
  const shown = Number.isFinite(value) ? value.toFixed(digits).replace(/\.?0+$/, "") : "?";
  return [
    settingButton(`- ${label}`, `cfg:step:${key}:${-step}`),
    settingButton(`${label}: ${shown}`, `cfg:noop`),
    settingButton(`+ ${label}`, `cfg:step:${key}:${step}`),
  ];
}

function renderSettingsMenu(page = "main") {
  const title = page === "main" ? "🤖 Menu Pengaturan" : `⚙️ Pengaturan: ${page}`;
  const summary = [
    `**${title}**`,
    "",
    `• **Mode Denominasi:** ${config.management.solMode ? "SOL" : "USD"}`,
    `• **Relay API:** ${config.api.lpAgentRelayEnabled ? "Aktif" : "Nonaktif"}`,
    `• **Strategi:** ${config.strategy.strategy} (Bin: ${config.strategy.minBinsBelow}-${config.strategy.maxBinsBelow}, Deploy: ${config.management.deployAmountSol} SOL)`,
    `• **TP/SL:** TP ${config.management.takeProfitPct}% / SL ${config.management.stopLossPct}% (Trailing: ${config.management.trailingTakeProfit ? "Aktif" : "Nonaktif"})`,
    `• **Indikator:** ${config.indicators.enabled ? "Aktif" : "Nonaktif"} (Entry: ${config.indicators.entryPreset}, TF: ${fmtSettingValue(config.indicators.intervals)})`,
  ].join("\n");

  const nav = [
    [
      settingButton("Main", "cfg:page:main"),
      settingButton("Risk", "cfg:page:risk"),
      settingButton("Screen", "cfg:page:screen"),
      settingButton("Indicators", "cfg:page:indicators"),
    ],
  ];

  const footer = [
    [
      settingButton("Refresh", `cfg:page:${page}`),
      settingButton("Close", "cfg:close"),
    ],
  ];

  let rows;
  if (page === "risk") {
    rows = [
      stepButtons("deployAmountSol", "Deploy", 0.1),
      stepButtons("gasReserve", "Gas", 0.05),
      stepButtons("maxPositions", "Max pos", 1, { digits: 0 }),
      stepButtons("maxDeployAmount", "Max SOL", 1, { digits: 0 }),
      stepButtons("takeProfitPct", "TP %", 1, { digits: 0 }),
      stepButtons("stopLossPct", "SL %", 5, { digits: 0 }),
      [toggleButton("trailingTakeProfit", "Trailing TP")],
      stepButtons("trailingTriggerPct", "Trail trigger", 0.5, { digits: 1 }),
      stepButtons("trailingDropPct", "Trail drop", 0.5, { digits: 1 }),
      [toggleButton("repeatDeployCooldownEnabled", "Repeat cooldown")],
      stepButtons("repeatDeployCooldownTriggerCount", "Repeat count", 1, { digits: 0 }),
      stepButtons("repeatDeployCooldownHours", "Repeat hrs", 1, { digits: 0 }),
      stepButtons("repeatDeployCooldownMinFeeEarnedPct", "Fee earned %", 0.1, { digits: 1 }),
    ];
  } else if (page === "screen") {
    rows = [
      [toggleButton("useDiscordSignals", "Discord signals"), toggleButton("blockPvpSymbols", "PVP hard block")],
      [
        settingButton(`Strategy: spot`, "cfg:set:strategy:spot"),
        settingButton(`Strategy: bid_ask`, "cfg:set:strategy:bid_ask"),
      ],
      stepButtons("minBinsBelow", "Min bins", 1, { digits: 0 }),
      stepButtons("maxBinsBelow", "Max bins", 1, { digits: 0 }),
      stepButtons("defaultBinsBelow", "Default bins", 1, { digits: 0 }),
      stepButtons("managementIntervalMin", "Manage min", 1, { digits: 0 }),
      stepButtons("screeningIntervalMin", "Screen min", 5, { digits: 0 }),
    ];
  } else if (page === "indicators") {
    rows = [
      [toggleButton("chartIndicatorsEnabled", "Chart indicators"), toggleButton("requireAllIntervals", "Require all TF")],
      [
        settingButton("TF: 5m", "cfg:set:indicatorIntervals:5_MINUTE"),
        settingButton("TF: 15m", "cfg:set:indicatorIntervals:15_MINUTE"),
        settingButton("TF: both", "cfg:set:indicatorIntervals:both"),
      ],
      [
        settingButton("Entry: ST", "cfg:set:indicatorEntryPreset:supertrend_break"),
        settingButton("Entry: RSI", "cfg:set:indicatorEntryPreset:rsi_reversal"),
        settingButton("Entry: ST/RSI", "cfg:set:indicatorEntryPreset:supertrend_or_rsi"),
      ],
      [
        settingButton("Exit: ST", "cfg:set:indicatorExitPreset:supertrend_break"),
        settingButton("Exit: RSI", "cfg:set:indicatorExitPreset:rsi_reversal"),
        settingButton("Exit: BB+RSI", "cfg:set:indicatorExitPreset:bb_plus_rsi"),
      ],
      stepButtons("rsiLength", "RSI len", 1, { digits: 0 }),
    ];
  } else {
    rows = [
      [toggleButton("solMode", "SOL mode"), toggleButton("lpAgentRelayEnabled", "LPAgent relay")],
      [toggleButton("chartIndicatorsEnabled", "Chart indicators"), toggleButton("trailingTakeProfit", "Trailing TP")],
      [
        settingButton("Risk / deploy", "cfg:page:risk"),
        settingButton("Screening", "cfg:page:screen"),
      ],
      [
        settingButton("Indicators", "cfg:page:indicators"),
        settingButton("Show config", "cfg:show"),
      ],
    ];
  }

  return { text: summary, keyboard: [...nav, ...rows, ...footer] };
}

async function showSettingsMenu({ messageId = null, page = "main" } = {}) {
  const menu = renderSettingsMenu(page);
  if (messageId) {
    await editMessageWithButtons(menu.text, messageId, menu.keyboard);
  } else {
    await sendMessageWithButtons(menu.text, menu.keyboard);
  }
}

function normalizeMenuValue(key, raw) {
  if (key === "indicatorIntervals") {
    if (raw === "both") return ["5_MINUTE", "15_MINUTE"];
    return [raw];
  }
  return parseConfigValue(raw);
}

async function applySettingsMenuCallback(msg) {
  const data = msg.callbackData || msg.text || "";
  const parts = data.split(":");
  const action = parts[1];
  let page = "main";

  if (action === "noop") {
    await answerCallbackQuery(msg.callbackQueryId);
    return;
  }
  if (action === "close") {
    await answerCallbackQuery(msg.callbackQueryId, "Closed");
    await editMessage("Settings menu closed.", msg.messageId);
    return;
  }
  if (action === "show") {
    await answerCallbackQuery(msg.callbackQueryId);
    await editMessageWithButtons(formatConfigSnapshot(), msg.messageId, [[settingButton("Back", "cfg:page:main")]]);
    return;
  }
  if (action === "page") {
    page = parts[2] || "main";
    await answerCallbackQuery(msg.callbackQueryId);
    await showSettingsMenu({ messageId: msg.messageId, page });
    return;
  }

  const key = parts[2];
  let value;
  if (action === "toggle") {
    value = !Boolean(settingValue(key));
  } else if (action === "step") {
    const current = Number(settingValue(key));
    const delta = Number(parts[3]);
    if (!Number.isFinite(current) || !Number.isFinite(delta)) {
      await answerCallbackQuery(msg.callbackQueryId, "Invalid setting");
      return;
    }
    value = Number((current + delta).toFixed(4));
    if (key === "maxPositions") value = Math.max(1, Math.round(value));
    if (key === "rsiLength") value = Math.max(2, Math.round(value));
    if (key === "repeatDeployCooldownTriggerCount") value = Math.max(1, Math.round(value));
    if (key === "repeatDeployCooldownHours") value = Math.max(0, Math.round(value));
    if (key === "repeatDeployCooldownMinFeeEarnedPct") value = Math.max(0, value);
    if (["minBinsBelow", "maxBinsBelow", "defaultBinsBelow"].includes(key)) value = Math.max(35, Math.round(value));
    if (["deployAmountSol", "gasReserve", "maxDeployAmount"].includes(key)) value = Math.max(0, value);
  } else if (action === "set") {
    value = normalizeMenuValue(key, parts.slice(3).join(":"));
  } else {
    await answerCallbackQuery(msg.callbackQueryId, "Unknown action");
    return;
  }

  const result = await executeTool("update_config", {
    changes: { [key]: value },
    reason: "Telegram settings menu",
  });
  if (!result?.success) {
    await answerCallbackQuery(msg.callbackQueryId, "Config update failed");
    return;
  }
  page = key.startsWith("indicator") || key === "chartIndicatorsEnabled" || key === "rsiLength" || key === "requireAllIntervals"
    ? "indicators"
    : ["useDiscordSignals", "blockPvpSymbols", "strategy", "minBinsBelow", "maxBinsBelow", "defaultBinsBelow", "managementIntervalMin", "screeningIntervalMin"].includes(key)
      ? "screen"
      : "risk";
  await answerCallbackQuery(msg.callbackQueryId, `Updated ${key}`);
  await showSettingsMenu({ messageId: msg.messageId, page });
}

function formatHelpTextLegacy() {
  return [
    "🤖 **Panduan Perintah Meridian Bot**",
    "",
    "💳 **Informasi & Status:**",
    "• /status — Ringkasan saldo dompet & posisi aktif",
    "• /wallet — Rincian saldo & alokasi deploy berikutnya",
    "• /config — Menampilkan konfigurasi aktif saat ini",
    "• /briefing — Laporan kinerja harian (24 jam terakhir)",
    "• /help — Menampilkan panduan perintah ini",
    "",
    "📊 **Manajemen Posisi:**",
    "• /positions — Daftar seluruh posisi aktif",
    "• /pool `<n>` — Rincian lengkap posisi tertentu",
    "• /close `<n>` — Menutup posisi tertentu",
    "• /closeall — Menutup seluruh posisi aktif",
    "• /set `<n>` `<instruksi>` — Mengatur instruksi khusus pada posisi",
    "",
    "🔍 **Screening & Deployment:**",
    "• /screen — Melakukan penyaringan ulang kandidat pool",
    "• /candidates — Menampilkan daftar kandidat tersimpan",
    "• /deploy `<n>` — Membuka posisi pada kandidat terpilih",
    "",
    "⚙️ **Sistem & Sinkronisasi:**",
    "• /settings — Menu tombol konfigurasi umum",
    "• /setcfg `<kunci>` `<nilai>` — Memperbarui nilai konfigurasi",
    "• /hive — Status sinkronisasi HiveMind",
    "• /hive pull — Sinkronisasi manual HiveMind sekarang",
    "• /pause — Menangguhkan siklus otomatis",
    "• /resume — Menjalankan kembali siklus otomatis",
    "• /stop — Mematikan bot/agen secara aman",
  ].join("\n");
}

function formatHelpText({ advanced = false } = {}) {
  if (advanced) {
    return [
      "**Meridian Bot - Advanced Commands**",
      "",
      "Command ini disembunyikan dari menu utama agar daily operation tetap simpel.",
      "",
      "**Legacy aliases:**",
      "- `/wallet` -> sama dengan `/status`",
      "- `/positions` -> sama dengan `/pool`",
      "- `/menu` / `/configmenu` -> sama dengan `/settings`",
      "",
      "**Expert tools:**",
      "- `/config` - snapshot konfigurasi aktif",
      "- `/candidates` - tampilkan kandidat cached tanpa refresh",
      "- `/set <n> <instruksi>` - catatan khusus untuk posisi",
      "- `/setcfg <key> <value>` - update config langsung",
      "- `/hive` - status HiveMind",
      "- `/hive pull` - sync HiveMind manual",
      "- `/closeall confirm` - tutup semua posisi dengan konfirmasi eksplisit",
      "",
      "`/stop` dimatikan dari Telegram. Gunakan PM2/terminal untuk shutdown bot.",
    ].join("\n");
  }

  return [
    "**Meridian Bot - Command Guide**",
    "",
    "**Daily commands:**",
    "- `/status` - dashboard saldo, paper wallet, posisi, dan mode bot",
    "- `/pool` - overview posisi aktif + pool radar",
    "- `/pool <n>` - detail posisi tertentu",
    "- `/screen` - refresh kandidat pool dan tampilkan hasil screening",
    "- `/deploy <n>` - buka posisi dari kandidat hasil `/screen`",
    "- `/close <n>` - tutup satu posisi",
    "- `/settings` - menu tombol konfigurasi umum",
    "- `/briefing` - laporan 24 jam terakhir",
    "- `/pause` - pause siklus otomatis",
    "- `/resume` - jalankan lagi siklus otomatis",
    "",
    "Gunakan `/help advanced` untuk command expert/legacy yang sengaja disembunyikan.",
  ].join("\n");
}

async function runDeterministicScreen(limit = 5) {
  const top = await getTopCandidates({ limit });
  const candidates = (top?.candidates || top?.pools || []).slice(0, limit);
  setLatestCandidates(candidates);
  if (candidates.length > 0) {
    const lines = candidates.map((pool, i) => {
      const feeTvl = pool.fee_active_tvl_ratio ?? pool.fee_tvl_ratio ?? "?";
      const vol = pool.volume_window ?? pool.volume_24h ?? "?";
      return `${i + 1}. **${pool.name}**\n   • Address: \`${pool.pool}\`\n   • Fee/aTVL: ${feeTvl}%\n   • Volume: $${vol}\n   • Skor Organik: ${pool.organic_score ?? "?"}`;
    });
    return `📋 **Hasil Screening Kandidat (${candidates.length})**\n\n${lines.join("\n\n")}`;
  }
  const examples = (top?.filtered_examples || []).slice(0, 3)
    .map((entry) => `• **${entry.name}**: ${entry.reason}`)
    .join("\n");
  return examples
    ? `📭 **Tidak ada kandidat lolos screening saat ini.**\n\n**Alasan Penyaringan:**\n${examples}`
    : "📭 **Tidak ada kandidat yang tersedia saat ini.**";
}

async function deployLatestCandidate(index) {
  const candidate = _latestCandidates[index];
  if (!candidate) {
    throw new Error("Invalid candidate index. Run /screen first.");
  }
  if (_latestCandidates.length === 1) {
    const mint = candidate.base?.mint || candidate.base_mint || null;
    const [smartWallets, narrative, tokenInfo] = await Promise.allSettled([
      checkSmartWalletsOnPool({ pool_address: candidate.pool }),
      mint ? getTokenNarrative({ mint }) : Promise.resolve(null),
      mint ? getTokenInfo({ query: mint }) : Promise.resolve(null),
    ]);
    const context = {
      pool: candidate,
      sw: smartWallets.status === "fulfilled" ? smartWallets.value : null,
      n: narrative.status === "fulfilled" ? narrative.value : null,
      ti: tokenInfo.status === "fulfilled" ? tokenInfo.value?.results?.[0] : null,
    };
    const skipReason = getLoneCandidateSkipReason(context);
    if (skipReason) {
      appendDecision({
        type: "no_deploy",
        actor: "SCREENER",
        summary: "Single cached candidate skipped",
        reason: skipReason,
        pool: candidate.pool,
        pool_name: candidate.name,
      });
      throw new Error(`NO DEPLOY: only cached candidate ${candidate.name} is not worth deploying — ${skipReason}`);
    }
  }
  const wallet = await getWalletBalances();
  const paperWallet = process.env.DRY_RUN === "true" && config.paper?.enabled !== false
    ? getPaperWalletSummary(config.paper?.initialBalanceSol ?? 1)
    : null;
  const deployAmount = computeDeployAmount(paperWallet ? paperWallet.balance_sol : wallet.sol);
  const binsBelow = computeBinsBelow(candidate.volatility);
  const result = await executeTool("deploy_position", {
    pool_address: candidate.pool,
    amount_y: deployAmount,
    strategy: config.strategy.strategy,
    bins_below: binsBelow,
    bins_above: 0,
    pool_name: candidate.name,
    base_mint: candidate.base?.mint || candidate.base_mint || null,
    bin_step: candidate.bin_step,
    base_fee: candidate.base_fee,
    volatility: candidate.volatility,
    fee_tvl_ratio: candidate.fee_active_tvl_ratio ?? candidate.fee_tvl_ratio,
    organic_score: candidate.organic_score,
    entry_tvl: candidate.tvl ?? candidate.active_tvl ?? null,
    entry_volume: candidate.volume_window ?? candidate.volume ?? null,
    entry_holders: candidate.holders ?? null,
  });
  if (result?.success === false || result?.error) {
    throw new Error(result.error || "Deploy failed");
  }
  return { result, candidate, deployAmount, binsBelow };
}

function appendHistory(userMsg, assistantMsg) {
  sessionHistory.push({ role: "user", content: userMsg });
  sessionHistory.push({ role: "assistant", content: assistantMsg });
  // Trim to last MAX_HISTORY messages
  if (sessionHistory.length > MAX_HISTORY) {
    sessionHistory.splice(0, sessionHistory.length - MAX_HISTORY);
  }
}

function refreshPrompt() {
  if (!_ttyInterface) return;
  _ttyInterface.setPrompt(buildPrompt());
  _ttyInterface.prompt(true);
}

async function drainTelegramQueue() {
  while (_telegramQueue.length > 0 && !_managementBusy && !_screeningBusy && !busy) {
    const queued = _telegramQueue.shift();
    await telegramHandler(queued);
  }
}

async function telegramHandler(msg) {
  let text = msg?.text?.trim();
  if (!text) return;
  if (text === "/wallet") text = "/status";
  if (text === "/positions") text = "/pool";
  if (msg?.isCallback && text.startsWith("cfg:")) {
    try {
      await applySettingsMenuCallback(msg);
    } catch (e) {
      await answerCallbackQuery(msg.callbackQueryId, e.message).catch(() => {});
    }
    return;
  }
  if (text === "/settings" || text === "/menu" || text === "/configmenu") {
    await showSettingsMenu().catch((e) => sendMarkdown(`❌ **Gagal memuat pengaturan:** \`${escapeHTML(e.message)}\``).catch(() => {}));
    return;
  }

  const isWriteCommand = 
    text.startsWith("/close") ||
    text.startsWith("/deploy") ||
    text.startsWith("/set ") ||
    text.startsWith("/setcfg") ||
    text === "/screen" ||
    text === "/hive pull" ||
    (!text.startsWith("/") && text.length > 0);

  if (isWriteCommand && (_managementBusy || _screeningBusy || busy)) {
    if (_telegramQueue.length < 5) {
      _telegramQueue.push(msg);
      sendMarkdown(`⏳ **Permintaan Masuk Antrean** (${_telegramQueue.length}/5 dalam antrean):\n"${escapeHTML(text.slice(0, 60))}"`).catch(() => {});
    } else {
      sendMarkdown("⚠️ **Antrean Penuh** (maksimal 5 pesan). Mohon tunggu hingga sistem selesai memproses permintaan sebelumnya.").catch(() => {});
    }
    return;
  }

  if (text === "/briefing") {
    try {
      const briefing = await generateBriefing();
      await sendHTML(briefing);
    } catch (e) {
      await sendMarkdown(`❌ **Kesalahan:** \`${escapeHTML(e.message)}\``).catch(() => {});
    }
    return;
  }

  if (text === "/help" || text === "/help advanced") {
    await sendMarkdown(formatHelpText({ advanced: text === "/help advanced" })).catch(() => {});
    return;
  }

  if (text === "/status") {
    try {
      const [wallet, positions] = await Promise.all([getWalletBalances(), getMyPositions({ force: true })]);
      const suffix = false && text === "/status" && positions.total_positions
        ? `\n\n💡 Gunakan /positions untuk melihat daftar posisi dengan nomor.`
        : "";
      await sendMarkdown(`${formatWalletStatus(wallet, positions)}${suffix}`).catch(() => {});
    } catch (e) {
      await sendMarkdown(`❌ **Kesalahan:** \`${escapeHTML(e.message)}\``).catch(() => {});
    }
    return;
  }

  if (text === "/config") {
    await sendMarkdown(formatConfigSnapshot()).catch(() => {});
    return;
  }

  if (text === "/positions") {
    try {
      const { positions, total_positions } = await getMyPositions({ force: true });
      if (total_positions === 0) { await sendMarkdown("📭 **Tidak ada posisi terbuka saat ini.**"); return; }
      const cur = config.management.solMode ? "◎" : "$";
      const lines = positions.map((p, i) => {
        const pnlSign = p.pnl_usd >= 0 ? "+" : "-";
        const pnlUsdVal = Math.abs(p.pnl_usd).toFixed(2);
        const feesVal = (p.unclaimed_fees_usd ?? 0).toFixed(2);
        const age = p.age_minutes != null ? `${p.age_minutes}m` : "?";
        const rangeStatus = p.in_range ? "🟢 In Range" : "⚠️ Out of Range";
        const mode = p.paper ? " [PAPER]" : "";
        return `${i + 1}. **${p.pair}${mode}**\n` +
               `   • Nilai: ${cur}${p.total_value_usd.toFixed(2)}\n` +
               `   • PnL: ${pnlSign}${cur}${pnlUsdVal} (${pnlSign}${p.pnl_pct.toFixed(2)}%)\n` +
               `   • Fee Terkumpul: ${cur}${feesVal}\n` +
               `   • Umur: ${age} • Status: ${rangeStatus}`;
      });
      await sendMarkdown(
        `📊 **Daftar Posisi Terbuka (${total_positions})**\n\n` +
        `${lines.join("\n\n")}\n\n` +
        `💡 Gunakan \`/pool <n>\` untuk melihat rincian.\n` +
        `💡 Gunakan \`/close <n>\` untuk menutup posisi.\n` +
        `💡 Gunakan \`/set <n> <instruksi>\` untuk mengatur instruksi khusus.`
      ).catch(() => {});
    } catch (e) { await sendMarkdown(`❌ **Kesalahan:** \`${escapeHTML(e.message)}\``).catch(() => {}); }
    return;
  }

  if (text === "/pool") {
    try {
      const [positionsSettled, candidatesSettled] = await Promise.allSettled([
        getMyPositions({ force: true }),
        getTopCandidates({ limit: 3 }),
      ]);
      const positionsResult = positionsSettled.status === "fulfilled"
        ? positionsSettled.value
        : { positions: [], total_positions: 0 };
      const candidatesResult = candidatesSettled.status === "fulfilled" ? candidatesSettled.value : null;
      const candidatesError = candidatesSettled.status === "rejected" ? candidatesSettled.reason?.message || String(candidatesSettled.reason) : null;
      if (candidatesResult?.candidates) setLatestCandidates(candidatesResult.candidates);
      const overviewText = formatPoolOverview({ positionsResult, candidatesResult, candidatesError });
      const keyboard = buildPoolOverviewKeyboard({ positionsResult, candidatesResult });
      if (keyboard.length > 0) {
        await sendMessageWithButtons(overviewText, keyboard).catch(() => {});
      } else {
        await sendMarkdown(overviewText).catch(() => {});
      }
    } catch (e) {
      await sendMarkdown(`âŒ **Kesalahan:** \`${escapeHTML(e.message)}\``).catch(() => {});
    }
    return;
  }

  const poolMatch = text.match(/^\/pool\s+(\d+)$/i);
  if (poolMatch) {
    try {
      const idx = parseInt(poolMatch[1]) - 1;
      const { positions } = await getMyPositions({ force: true });
      if (idx < 0 || idx >= positions.length) { await sendMarkdown("⚠️ **Nomor posisi tidak valid.** Gunakan perintah /positions terlebih dahulu."); return; }
      const pos = positions[idx];
      const cur = config.management.solMode ? "◎" : "$";
      const pnlSign = (pos.pnl_pct ?? 0) >= 0 ? "+" : "";
      const modeLine = pos.paper ? "- **Mode:** PAPER / simulasi dry-run" : null;
      const detailText = formatPoolDetailCompact(pos, idx);
      const keyboard = buildPoolDetailKeyboard(pos);
      if (keyboard.length > 0) {
        await sendMessageWithButtons(detailText, keyboard);
      } else {
        await sendMarkdown(detailText);
      }
      return;
      await sendMarkdown([
        `🔍 **Detail Posisi #${idx + 1}: ${pos.pair}**`,
        "",
        modeLine,
        `• **Alamat Pool:** \`${pos.pool}\``,
        `• **Alamat Posisi:** \`${pos.position}\``,
        `• **Rentang Bin:** ${pos.lower_bin} → ${pos.upper_bin} (Bin Aktif: ${pos.active_bin})`,
        `• **Nilai Posisi:** ${cur}${(pos.total_value_usd ?? 0).toFixed(2)}`,
        `• **Akumulasi Fee:** ${cur}${(pos.unclaimed_fees_usd ?? 0).toFixed(2)}`,
        `• **PnL Saat Ini:** ${pnlSign}${(pos.pnl_pct ?? 0).toFixed(2)}%`,
        `• **Umur Posisi:** ${pos.age_minutes ?? "?"} menit`,
        `• **Status Range:** ${pos.in_range ? "🟢 Dalam Range" : `⚠️ Di Luar Range (${pos.minutes_out_of_range ?? 0} menit)`}`,
        pos.instruction ? `• **Instruksi Khusus:** "${escapeHTML(pos.instruction)}"` : null,
      ].filter(Boolean).join("\n"));
    } catch (e) {
      await sendMarkdown(`❌ **Kesalahan:** \`${escapeHTML(e.message)}\``).catch(() => {});
    }
    return;
  }

  const closeMatch = text.match(/^\/close\s+(\d+)$/i);
  if (closeMatch) {
    try {
      const idx = parseInt(closeMatch[1]) - 1;
      const { positions } = await getMyPositions({ force: true });
      if (idx < 0 || idx >= positions.length) { await sendMarkdown("⚠️ **Nomor posisi tidak valid.** Gunakan perintah /positions terlebih dahulu."); return; }
      const pos = positions[idx];
      await sendMarkdown(`⏳ **Menutup posisi ${pos.pair}...**`);
      const result = await closePosition({ position_address: pos.position });
      const cur = config.management.solMode ? "◎" : "$";
      if (result.success) {
        const closeTxs = result.close_txs?.length ? result.close_txs : result.txs;
        const closeTxLabel = result.paper ? "PAPER close (tidak ada transaksi)" : `\`${closeTxs?.[0] || "n/a"}\``;
        const claimNote = result.claim_txs?.length ? `\n• **Transaksi Klaim Fee:** \`${result.claim_txs.join(", ")}\`` : "";
        const paperWalletNote = result.paper && result.paper_wallet
          ? `\n🧪 **Saldo Paper:** ${result.paper_wallet.balance_sol} SOL tersedia / ${result.paper_wallet.deployed_sol} SOL deployed`
          : "";
        await sendMarkdown(
          `🔒 **Posisi Berhasil Ditutup**\n\n` +
          `📌 **Pasangan:** ${pos.pair}\n` +
          `📈 **PnL Akhir:** ${cur}${result.pnl_usd?.toFixed(2) ?? "?"} (${(result.pnl_pct ?? 0).toFixed(2)}%)\n` +
          `⛓️ **Transaksi Tutup:** ${closeTxLabel}${claimNote}${paperWalletNote}`
        );
      } else {
        await sendMarkdown(`❌ **Gagal menutup posisi:** \`${result.error || JSON.stringify(result)}\``);
      }
    } catch (e) { await sendMarkdown(`❌ **Kesalahan:** \`${escapeHTML(e.message)}\``).catch(() => {}); }
    return;
  }

  if (text === "/closeall") {
    await sendMarkdown([
      "**Konfirmasi Diperlukan**",
      "",
      "`/closeall` tidak langsung dieksekusi agar tidak menutup semua posisi tanpa sengaja.",
      "Kirim `/closeall confirm` kalau benar-benar ingin menutup semua posisi aktif.",
    ].join("\n")).catch(() => {});
    return;
  }

  if (text === "/closeall confirm") {
    try {
      const { positions } = await getMyPositions({ force: true });
      if (!positions.length) { await sendMarkdown("📭 **Tidak ada posisi terbuka saat ini.**"); return; }
      await sendMarkdown(`⏳ **Menutup seluruh posisi aktif (${positions.length} posisi)...**`);
      const results = [];
      for (const pos of positions) {
        try {
          const result = await closePosition({ position_address: pos.position });
          results.push(`• **${pos.pair}**: ${result.success ? "Berhasil ditutup" : `Gagal (${result.error || "unknown"})`}`);
        } catch (error) {
          results.push(`• **${pos.pair}**: Gagal (${error.message})`);
        }
      }
      await sendMarkdown(`🔒 **Hasil Penutupan Massal:**\n\n${results.join("\n")}`).catch(() => {});
    } catch (e) {
      await sendMarkdown(`❌ **Kesalahan:** \`${escapeHTML(e.message)}\``).catch(() => {});
    }
    return;
  }

  const setMatch = text.match(/^\/set\s+(\d+)\s+(.+)$/i);
  if (setMatch) {
    try {
      const idx = parseInt(setMatch[1]) - 1;
      const note = setMatch[2].trim();
      const { positions } = await getMyPositions({ force: true });
      if (idx < 0 || idx >= positions.length) { await sendMarkdown("⚠️ **Nomor posisi tidak valid.** Gunakan perintah /positions terlebih dahulu."); return; }
      const pos = positions[idx];
      setPositionInstruction(pos.position, note);
      await sendMarkdown(`✅ **Instruksi Khusus Disimpan**\n\n📌 **Pasangan:** ${pos.pair}\n📝 **Instruksi:** "${escapeHTML(note)}"`);
    } catch (e) { await sendMarkdown(`❌ **Kesalahan:** \`${escapeHTML(e.message)}\``).catch(() => {}); }
    return;
  }

  const setCfgMatch = text.match(/^\/setcfg\s+([A-Za-z0-9_]+)\s+(.+)$/i);
  if (setCfgMatch) {
    try {
      const key = setCfgMatch[1];
      const value = parseConfigValue(setCfgMatch[2]);
      const result = await executeTool("update_config", {
        changes: { [key]: value },
        reason: "Telegram slash command /setcfg",
      });
      if (!result?.success) {
        await sendMarkdown(`❌ **Gagal memperbarui konfigurasi.**\nKunci tidak dikenal: \`${(result?.unknown || []).join(", ") || "none"}\``).catch(() => {});
        return;
      }
      await sendMarkdown(`✅ **Konfigurasi Diperbarui**\n\n⚙️ \`${key}\` = \`${JSON.stringify(value)}\``).catch(() => {});
    } catch (e) {
      await sendMarkdown(`❌ **Kesalahan:** \`${escapeHTML(e.message)}\``).catch(() => {});
    }
    return;
  }

  if (text === "/screen") {
    try {
      await sendMarkdown(await runDeterministicScreen(5)).catch(() => {});
    } catch (e) {
      await sendMarkdown(`❌ **Kesalahan:** \`${escapeHTML(e.message)}\``).catch(() => {});
    }
    return;
  }

  if (text === "/candidates") {
    await sendMarkdown(describeLatestCandidates(5)).catch(() => {});
    return;
  }

  const deployMatch = text.match(/^\/deploy\s+(\d+)$/i);
  if (deployMatch) {
    try {
      const idx = parseInt(deployMatch[1]) - 1;
      const { candidate, result, deployAmount, binsBelow } = await deployLatestCandidate(idx);
      const coverage = result.range_coverage
        ? `Downside: ${fmtPct(result.range_coverage.downside_pct)} • Upside: ${fmtPct(result.range_coverage.upside_pct)}`
        : `Strategi: ${config.strategy.strategy} (Bins Below: ${binsBelow})`;
      await sendMarkdown([
        `🚀 **Posisi Baru Berhasil Dibuka**`,
        "",
        `📌 **Pasangan:** ${candidate.name}`,
        `💳 **Alokasi:** ${deployAmount} SOL`,
        `📈 **Rentang Cakupan:** ${coverage}`,
        `🔗 **Alamat Posisi:** \`${result.position || "n/a"}\``,
        result.txs?.length ? `⛓️ **Transaksi:** \`${result.txs[0]}\`` : null,
      ].filter(Boolean).join("\n")).catch(() => {});
    } catch (e) {
      await sendMarkdown(`❌ **Kesalahan:** \`${escapeHTML(e.message)}\``).catch(() => {});
    }
    return;
  }

  if (text === "/pause") {
    stopCronJobs();
    cronStarted = false;
    await sendMarkdown("⏸ **Siklus Otomatis Ditangguhkan.** Kontrol manual Telegram tetap aktif. Gunakan /resume untuk mengaktifkan kembali.").catch(() => {});
    return;
  }

  if (text === "/resume") {
    if (!cronStarted) {
      cronStarted = true;
      timers.managementLastRun = Date.now();
      timers.screeningLastRun = Date.now();
      startCronJobs();
      await sendMarkdown("▶️ **Siklus Otomatis Dijalankan Kembali.**").catch(() => {});
    } else {
      await sendMarkdown("⚠️ **Siklus otomatis sudah berjalan.**").catch(() => {});
    }
    return;
  }

  if (text === "/stop") {
    await sendMarkdown([
      "**Command Dinonaktifkan**",
      "",
      "`/stop` tidak tersedia dari Telegram agar bot tidak mati karena salah klik.",
      "Gunakan PM2/terminal untuk shutdown: `pm2 stop meridian`.",
    ].join("\n")).catch(() => {});
    return;
  }

  if (text === "/hive" || text === "/hive pull") {
    try {
      const enabled = isHiveMindEnabled();
      const agentId = ensureAgentId();
      if (!enabled) {
        await sendMarkdown(`🧠 **HiveMind:** Nonaktif\n🆔 **Agent ID:** \`${agentId}\`\n💡 Atur \`hiveMindApiKey\` di konfigurasi untuk menyambungkan.`).catch(() => {});
        return;
      }
      const isManualPull = text === "/hive pull";
      const pullMode = getHiveMindPullMode();
      const [registerResult, lessons, presets] = await Promise.all([
        registerHiveMindAgent({ reason: isManualPull ? "telegram_pull" : "telegram_status" }),
        (pullMode === "auto" || isManualPull) ? pullHiveMindLessons(12) : Promise.resolve(null),
        (pullMode === "auto" || isManualPull) ? pullHiveMindPresets() : Promise.resolve(null),
      ]);
      await sendMarkdown([
        "🧠 **Status Koneksi HiveMind**",
        "",
        `• **Status:** Tersambung`,
        `• **Agent ID:** \`${agentId}\``,
        `• **Endpoint:** \`${config.hiveMind.url}\``,
        `• **Mode Sinkronisasi:** \`${pullMode}\``,
        `• **Pendaftaran Agen:** ${registerResult ? "✅ Berhasil" : "⚠️ Peringatan"}`,
        `• **Pembelajaran Bersama (Lessons):** ${Array.isArray(lessons) ? lessons.length : (pullMode === "manual" ? "manual" : 0)}`,
        `• **Preset Aktif:** ${Array.isArray(presets) ? presets.length : (pullMode === "manual" ? "manual" : 0)}`,
        isManualPull ? "\n✨ **Sinkronisasi manual berhasil diselesaikan.**" : null,
      ].filter(Boolean).join("\n")).catch(() => {});
    } catch (e) {
      await sendMarkdown(`❌ **Kesalahan HiveMind:** \`${escapeHTML(e.message)}\``).catch(() => {});
    }
    return;
  }

  busy = true;
  let liveMessage = null;
  try {
    log("telegram", `Incoming: ${text}`);
    const hasCloseIntent = /\bclose\b|\bsell\b|\bexit\b|\bwithdraw\b/i.test(text);
    const isDeployRequest = !hasCloseIntent && /\bdeploy\b|\bopen position\b|\blp into\b|\badd liquidity\b/i.test(text);
    const agentRole = isDeployRequest ? "SCREENER" : "GENERAL";
    const agentModel = agentRole === "SCREENER" ? config.llm.screeningModel : config.llm.generalModel;
    liveMessage = await createLiveMessage("🤖 Live Update", `Request: ${text.slice(0, 240)}`);
    const { content } = await agentLoop(text, config.llm.maxSteps, sessionHistory, agentRole, agentModel, null, {
      interactive: true,
      onToolStart: async ({ name }) => { await liveMessage?.toolStart(name); },
      onToolFinish: async ({ name, result, success }) => { await liveMessage?.toolFinish(name, result, success); },
    });
    appendHistory(text, content);
    if (liveMessage) await liveMessage.finalize(stripThink(content));
    else await sendMarkdown(stripThink(content));
  } catch (e) {
    if (liveMessage) await liveMessage.fail(e.message).catch(() => {});
    else await sendMarkdown(`❌ **Kesalahan:** \`${escapeHTML(e.message)}\``).catch(() => {});
  } finally {
    busy = false;
    refreshPrompt();
    drainTelegramQueue().catch(() => {});
  }
}

function fmtPct(value) {
  const n = Number(value);
  return Number.isFinite(n) ? `${n.toFixed(2)}%` : "?";
}

function getLoneCandidateSkipReason({ pool, sw, n, ti } = {}) {
  if (!pool) return "missing candidate data";
  const smartWalletCount = Math.max(sw?.in_pool?.length ?? 0, Number(pool.gmgn_smart_wallets ?? 0) || 0);
  const tokenInfo = ti || {};
  const hasNarrative = !!n?.narrative;
  const globalFeesSol = Number(tokenInfo.global_fees_sol ?? pool.gmgn_total_fee_sol);
  const top10Pct = Number(tokenInfo.audit?.top_holders_pct ?? pool.gmgn_token_info_top10_pct ?? pool.gmgn_top10_holder_pct);
  const botPct = Number(tokenInfo.audit?.bot_holders_pct ?? pool.gmgn_bot_degen_pct);
  if (pool.is_pvp && smartWalletCount === 0) return "PVP symbol conflict and no smart-wallet confirmation";
  if (Number.isFinite(globalFeesSol) && globalFeesSol < config.screening.minTokenFeesSol) {
    return `token fees ${globalFeesSol} SOL below minimum ${config.screening.minTokenFeesSol} SOL`;
  }
  if (Number.isFinite(top10Pct) && top10Pct > config.screening.maxTop10Pct) {
    return `top10 concentration ${top10Pct}% above maximum ${config.screening.maxTop10Pct}%`;
  }
  if (Number.isFinite(botPct) && botPct > config.screening.maxBotHoldersPct) {
    return `bot holders ${botPct}% above maximum ${config.screening.maxBotHoldersPct}%`;
  }
  if (!hasNarrative && smartWalletCount === 0) return "only candidate has no narrative and no smart-wallet confirmation";
  return null;
}

function computeBinsBelow(volatility) {
  const parsedVolatility = Number(volatility);
  if (!Number.isFinite(parsedVolatility) || parsedVolatility <= 0) {
    throw new Error(`Invalid volatility ${volatility ?? "unknown"} — refusing volatility-scaled deploy.`);
  }
  const lo = config.strategy.minBinsBelow;
  const hi = config.strategy.maxBinsBelow;
  return Math.max(lo, Math.min(hi, Math.round(lo + (parsedVolatility / 5) * (hi - lo))));
}

// Register restarter — when update_config changes intervals, running cron jobs get replaced
registerCronRestarter(() => { if (cronStarted) startCronJobs(); });

if (isMain && isTTY) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: buildPrompt(),
  });
  _ttyInterface = rl;

  // Update prompt countdown every 10 seconds
  setInterval(() => {
    if (!busy) {
      rl.setPrompt(buildPrompt());
      rl.prompt(true); // true = preserve current line
    }
  }, 10_000);

  function launchCron() {
    if (!cronStarted) {
      cronStarted = true;
      // Seed timers so countdown starts from now
      timers.managementLastRun = Date.now();
      timers.screeningLastRun = Date.now();
      startCronJobs();
      console.log("Autonomous cycles are now running.\n");
      rl.setPrompt(buildPrompt());
      rl.prompt(true);
    }
  }

  async function runBusy(fn) {
    if (busy) { console.log("Agent is busy, please wait..."); rl.prompt(); return; }
    busy = true; rl.pause();
    try { await fn(); }
    catch (e) { console.error(`Error: ${e.message}`); }
    finally { busy = false; rl.setPrompt(buildPrompt()); rl.resume(); rl.prompt(); }
  }

  // ── Startup: show wallet + top candidates ──
  console.log(`
╔═══════════════════════════════════════════╗
║         DLMM LP Agent — Ready             ║
╚═══════════════════════════════════════════╝
`);

  console.log("Fetching wallet and top pool candidates...\n");
  log("startup", "Initial data pull | wallet=Solana RPC + Jupiter pricing | positions=RPC PnL path + Meteora portfolio fallback + paper state | candidates=Meteora Pool Discovery + external sources + Jupiter audit + Rugcheck/RPC safety");
  log(
    "startup",
    `Screening config | timeframe=${config.screening.timeframe} category=${config.screening.category} migratedPumpfun=${config.screening.migratedPumpfunMode ? "on" : "off"} externalMode=${config.screeningSources?.externalSourceMode || "merge"} dryRun=${process.env.DRY_RUN === "true"}`,
  );

  busy = true;
  try {
    const [wallet, positions, { candidates, total_eligible, total_screened }] = await Promise.all([
      getWalletBalances(),
      getMyPositions({ force: true }),
      getTopCandidates({ limit: 5 }),
    ]);

    setLatestCandidates(candidates);

    console.log(`Wallet:    ${wallet.sol} SOL  ($${wallet.sol_usd})  |  SOL price: $${wallet.sol_price}`);
    console.log(`Positions: ${positions.total_positions} open\n`);

    if (positions.total_positions > 0) {
      console.log("Open positions:");
      for (const p of positions.positions) {
        const status = p.in_range ? "in-range ✓" : "OUT OF RANGE ⚠";
        console.log(`  ${p.pair.padEnd(16)} ${status}  fees: $${p.unclaimed_fees_usd}`);
      }
      console.log();
    }

    console.log(`Top pools (${total_eligible} eligible from ${total_screened} screened):\n`);
    console.log(formatCandidates(candidates));

  } catch (e) {
    console.error(`Startup fetch failed: ${e.message}`);
  } finally {
    busy = false;
  }

  // Always start autonomous cycles on launch
  launchCron();
  maybeRunMissedBriefing().catch(() => { });

  startPolling(telegramHandler);

  console.log(`
Commands:
  1 / 2 / 3 ...  Deploy ${DEPLOY} SOL into that pool
  auto           Let the agent pick and deploy automatically
  /status        Refresh wallet + positions
  /candidates    Refresh top pool list
  /briefing      Show morning briefing (last 24h)
  /learn         Study top LPers from the best current pool and save lessons
  /learn <addr>  Study top LPers from a specific pool address
  /thresholds    Show current screening thresholds + performance stats
  /evolve        Manually trigger threshold evolution from performance data
  /stop          Shut down
`);

  rl.prompt();

  rl.on("line", async (line) => {
    const input = line.trim();
    if (!input) { rl.prompt(); return; }

    // ── Number pick: deploy into pool N ─────
    const pick = parseInt(input);
    const latest = getLatestCandidatesMeta().candidates;
    if (!isNaN(pick) && pick >= 1 && pick <= latest.length) {
      await runBusy(async () => {
        const pool = latest[pick - 1];
        console.log(`\nDeploying ${DEPLOY} SOL into ${pool.name}...\n`);
        const { content: reply } = await agentLoop(
          `Deploy ${DEPLOY} SOL into pool ${pool.pool} (${pool.name}). Call get_active_bin first then deploy_position. Report result.`,
          config.llm.maxSteps,
          [],
          "SCREENER"
        );
        console.log(`\n${reply}\n`);
        launchCron();
      });
      return;
    }

    // ── auto: agent picks and deploys ───────
    if (input.toLowerCase() === "auto") {
      await runBusy(async () => {
        console.log("\nAgent is picking and deploying...\n");
        const { content: reply } = await agentLoop(
          `get_top_candidates and deploy only if a candidate is clearly worth it. If there is only one weak candidate, report NO DEPLOY. For a valid deploy, use amount_y=${DEPLOY}, amount_x=0, bins_above=0, and bins_below from positive volatility. Execute now, don't ask.`,
          config.llm.maxSteps,
          [],
          "SCREENER"
        );
        console.log(`\n${reply}\n`);
        launchCron();
      });
      return;
    }

    // ── go: start cron without deploying ────
    if (input.toLowerCase() === "go") {
      launchCron();
      rl.prompt();
      return;
    }

    // ── Slash commands ───────────────────────
    if (input === "/stop") { await shutdown("user command"); return; }

    if (input === "/status") {
      await runBusy(async () => {
        const [wallet, positions] = await Promise.all([getWalletBalances(), getMyPositions({ force: true })]);
        console.log(`\nWallet: ${wallet.sol} SOL  ($${wallet.sol_usd})`);
        console.log(`Positions: ${positions.total_positions}`);
        for (const p of positions.positions) {
          const status = p.in_range ? "in-range ✓" : "OUT OF RANGE ⚠";
          console.log(`  ${p.pair.padEnd(16)} ${status}  fees: ${config.management.solMode ? "◎" : "$"}${p.unclaimed_fees_usd}`);
        }
        console.log();
      });
      return;
    }

    if (input === "/briefing") {
      await runBusy(async () => {
        const briefing = await generateBriefing();
        console.log(`\n${briefing.replace(/<[^>]*>/g, "")}\n`);
      });
      return;
    }

    if (input === "/candidates") {
      await runBusy(async () => {
        const { candidates, total_eligible, total_screened } = await getTopCandidates({ limit: 5 });
        setLatestCandidates(candidates);
        console.log(`\nTop pools (${total_eligible} eligible from ${total_screened} screened):\n`);
        console.log(formatCandidates(candidates));
        console.log();
      });
      return;
    }

    if (input === "/thresholds") {
      const s = config.screening;
      console.log("\nCurrent screening thresholds:");
      console.log(`  minFeeActiveTvlRatio: ${s.minFeeActiveTvlRatio}`);
      console.log(`  minOrganic:           ${s.minOrganic}`);
      console.log(`  minHolders:           ${s.minHolders}`);
      console.log(`  minTvl:               ${s.minTvl}`);
      console.log(`  maxTvl:               ${s.maxTvl}`);
      console.log(`  minVolume:            ${s.minVolume}`);
      console.log(`  minTokenFeesSol:      ${s.minTokenFeesSol}`);
      console.log(`  maxBotHoldersPct:     ${s.maxBotHoldersPct}`);
      console.log(`  maxTop10Pct:          ${s.maxTop10Pct}`);
      console.log(`  timeframe:            ${s.timeframe}`);
      const perf = getPerformanceSummary();
      if (perf) {
        console.log(`\n  Based on ${perf.total_positions_closed} closed positions`);
        console.log(`  Win rate: ${perf.win_rate_pct}%  |  Avg PnL: ${perf.avg_pnl_pct}%`);
      } else {
        console.log("\n  No closed positions yet — thresholds are preset defaults.");
      }
      console.log();
      rl.prompt();
      return;
    }

    if (input.startsWith("/learn")) {
      await runBusy(async () => {
        const parts = input.split(" ");
        const poolArg = parts[1] || null;

        let poolsToStudy = [];

        if (poolArg) {
          poolsToStudy = [{ pool: poolArg, name: poolArg }];
        } else {
          // Fetch top 10 candidates across all eligible pools
          console.log("\nFetching top pool candidates to study...\n");
          const { candidates } = await getTopCandidates({ limit: 10 });
          if (!candidates.length) {
            console.log("No eligible pools found to study.\n");
            return;
          }
          poolsToStudy = candidates.map((c) => ({ pool: c.pool, name: c.name }));
        }

        console.log(`\nStudying top LPers across ${poolsToStudy.length} pools...\n`);
        for (const p of poolsToStudy) console.log(`  • ${p.name || p.pool}`);
        console.log();

        const poolList = poolsToStudy
          .map((p, i) => `${i + 1}. ${p.name} (${p.pool})`)
          .join("\n");

        const { content: reply } = await agentLoop(
          `Study top LPers across these ${poolsToStudy.length} pools by calling study_top_lpers for each:

${poolList}

For each pool, call study_top_lpers then move to the next. After studying all pools:
1. Identify patterns that appear across multiple pools (hold time, scalping vs holding, win rates).
2. Note pool-specific patterns where behaviour differs significantly.
3. Derive 4-8 concrete, actionable lessons using add_lesson. Prioritize cross-pool patterns — they're more reliable.
4. Summarize what you learned.

Focus on: hold duration, entry/exit timing, what win rates look like, whether scalpers or holders dominate.`,
          config.llm.maxSteps,
          [],
          "GENERAL"
        );
        console.log(`\n${reply}\n`);
      });
      return;
    }

    if (input === "/evolve") {
      await runBusy(async () => {
        const perf = getPerformanceSummary();
        if (!perf || perf.total_positions_closed < 5) {
          const needed = 5 - (perf?.total_positions_closed || 0);
          console.log(`\nNeed at least 5 closed positions to evolve. ${needed} more needed.\n`);
          return;
        }
        const fs = await import("fs");
        const lessonsData = JSON.parse(fs.default.readFileSync(repoPath("lessons.json"), "utf8"));
        const result = evolveThresholds(lessonsData.performance, config);
        if (!result || Object.keys(result.changes).length === 0) {
          console.log("\nNo threshold changes needed — current settings already match performance data.\n");
        } else {
          reloadScreeningThresholds();
          console.log("\nThresholds evolved:");
          for (const [key, val] of Object.entries(result.changes)) {
            console.log(`  ${key}: ${result.rationale[key]}`);
          }
          console.log("\nSaved to user-config.json. Applied immediately.\n");
        }
      });
      return;
    }

    // ── Free-form chat ───────────────────────
    await runBusy(async () => {
      log("user", input);
      const { content } = await agentLoop(input, config.llm.maxSteps, sessionHistory, "GENERAL", config.llm.generalModel, null, { interactive: true });
      appendHistory(input, content);
      console.log(`\n${content}\n`);
    });
  });

  rl.on("close", () => shutdown("stdin closed"));

} else if (isMain) {
  // Non-TTY: start immediately
  log("startup", "Non-TTY mode — starting cron cycles immediately.");
  startCronJobs();
  maybeRunMissedBriefing().catch(() => { });
  startPolling(telegramHandler);
  (async () => {
    try {
      await runScreeningCycle({ silent: false });
    } catch (e) {
      log("startup_error", e.message);
    }
  })();
}
