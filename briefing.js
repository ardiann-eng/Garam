import fs from "fs";
import path from "path";
import { log } from "./logger.js";
import { getPerformanceSummary } from "./lessons.js";
import { repoPath } from "./repo-root.js";

const STATE_FILE = repoPath("state.json");
const LESSONS_FILE = repoPath("lessons.json");
const LOG_DIR = repoPath("logs");

export async function generateBriefing() {
  const state = loadJson(STATE_FILE) || { positions: {}, recentEvents: [] };
  const lessonsData = loadJson(LESSONS_FILE) || { lessons: [], performance: [] };

  const now = new Date();
  const last24h = new Date(now.getTime() - 24 * 60 * 60 * 1000);

  // 1. Positions Activity
  const allPositions = Object.values(state.positions || {});
  const openedLast24h = allPositions.filter(p => new Date(p.deployed_at) > last24h);
  const closedLast24h = allPositions.filter(p => p.closed && new Date(p.closed_at) > last24h);

  // 2. Performance Activity (from performance log)
  const perfLast24h = (lessonsData.performance || []).filter(p => new Date(p.recorded_at) > last24h);
  const totalPnLUsd = perfLast24h.reduce((sum, p) => sum + (p.pnl_usd || 0), 0);
  const totalFeesUsd = perfLast24h.reduce((sum, p) => sum + (p.fees_earned_usd || 0), 0);

  // 3. Lessons Learned
  const lessonsLast24h = (lessonsData.lessons || []).filter(l => new Date(l.created_at) > last24h);

  // 4. Current State
  const openPositions = allPositions.filter(p => !p.closed);
  const perfSummary = getPerformanceSummary();
  const screeningSummary = getScreeningSummary(last24h, now);

  // 5. Format Message
  const lines = [
    "☀️ <b>Laporan Pagi Meridian</b> (24 Jam Terakhir)",
    "",
    "<b>Status Bot:</b>",
    screeningSummary.cycles > 0
      ? `Bot aktif: ${screeningSummary.cycles} siklus screening tercatat.`
      : "Bot belum mencatat siklus screening dalam 24 jam terakhir.",
    screeningSummary.screeningErrors > 0
      ? `Perhatian: ${screeningSummary.screeningErrors} error screening/agent terdeteksi.`
      : "Tidak ada error screening/agent besar yang tercatat.",
    "",
    "<b>Ringkasan Screening:</b>",
    `Pool/Kandidat Discan: ${screeningSummary.scanned}`,
    `Lolos Final: ${screeningSummary.finalCandidates}`,
    `Ditolak: ${screeningSummary.rejected}`,
    `External Signals: ${screeningSummary.externalSignals}`,
    `External Pool Resolved: ${screeningSummary.externalPools}`,
    screeningSummary.reconCycles > 0
      ? `Recon: ${screeningSummary.reconPass}/${screeningSummary.candidatesForRecon} lolos, ${screeningSummary.reconReject} ditolak`
      : "Recon: tidak ada kandidat masuk recon.",
    screeningSummary.rejectBreakdown.length > 0
      ? `Breakdown Reject: ${screeningSummary.rejectBreakdown.join(", ")}`
      : "Breakdown Reject: tidak ada reject tercatat.",
    "",
    "<b>Aktivitas Posisi:</b>",
    `📥 Posisi Dibuka: ${openedLast24h.length}`,
    `📤 Posisi Ditutup: ${closedLast24h.length}`,
    "",
    "<b>Kinerja Keuangan:</b>",
    `💰 Net PnL: ${totalPnLUsd >= 0 ? "+" : ""}$${totalPnLUsd.toFixed(2)}`,
    `💎 Fee Terkumpul: $${totalFeesUsd.toFixed(2)}`,
    perfLast24h.length > 0
      ? `📈 Win Rate (24 Jam): ${Math.round((perfLast24h.filter(p => p.pnl_usd > 0).length / perfLast24h.length) * 100)}%`
      : "📈 Win Rate (24 Jam): N/A",
    "",
    "<b>Pembelajaran Sistem (Lessons Learned):</b>",
    lessonsLast24h.length > 0
      ? lessonsLast24h.map(l => `• ${l.rule}`).join("\n")
      : "• Tidak ada pembelajaran baru yang tercatat dalam 24 jam terakhir.",
    "",
    "<b>Status Portofolio Saat Ini:</b>",
    `📂 Posisi Terbuka: ${openPositions.length}`,
    perfSummary
      ? `📊 Total PnL (All-time): $${perfSummary.total_pnl_usd.toFixed(2)} (Win Rate: ${perfSummary.win_rate_pct}%)`
      : ""
  ].filter(Boolean);

  return lines.join("\n");
}

function loadJson(file) {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    log("briefing_error", `Failed to read ${file}: ${err.message}`);
    return null;
  }
}

function getScreeningSummary(fromDate, toDate) {
  const summary = {
    cycles: 0,
    reconCycles: 0,
    scanned: 0,
    finalCandidates: 0,
    rejected: 0,
    externalSignals: 0,
    externalPools: 0,
    candidatesForRecon: 0,
    reconPass: 0,
    reconReject: 0,
    screeningErrors: 0,
    rejects: {
      discovery: 0,
      blacklist: 0,
      botBasic: 0,
      pvp: 0,
      dev: 0,
      indicator: 0,
      quote: 0,
      safety: 0,
    },
  };

  for (const line of readLogLinesBetween(fromDate, toDate)) {
    if (line.includes("[CRON_ERROR] Screening cycle failed") || line.includes("Agent loop error")) {
      summary.screeningErrors += 1;
    }

    if (line.includes("[SCREENING_SUMMARY] Scan funnel")) {
      const values = parseKeyValues(line);
      summary.cycles += 1;
      summary.scanned += num(values.api_returned) + num(values.external_pools);
      summary.finalCandidates += num(values.final_candidates);
      summary.externalSignals += num(values.external_signals);
      summary.externalPools += num(values.external_pools);
      summary.rejects.discovery += num(values.discovery_reject);
      summary.rejects.blacklist += num(values.blacklist_reject);
      summary.rejects.botBasic += num(values.bot_basic_reject);
      summary.rejects.pvp += num(values.pvp_reject);
      summary.rejects.dev += num(values.dev_reject);
      summary.rejects.indicator += num(values.indicator_reject);
      summary.rejects.quote += num(values.quote_reject);
      summary.rejects.safety += num(values.safety_reject);
    }

    if (line.includes("[SCREENING_SUMMARY] Recon funnel")) {
      const values = parseKeyValues(line);
      summary.reconCycles += 1;
      summary.candidatesForRecon += num(values.candidates_for_recon);
      summary.reconPass += num(values.recon_pass);
      summary.reconReject += num(values.recon_reject);
    }
  }

  summary.rejected = Object.values(summary.rejects).reduce((sum, value) => sum + value, 0) + summary.reconReject;
  summary.rejectBreakdown = [
    ["discovery", summary.rejects.discovery],
    ["blacklist", summary.rejects.blacklist],
    ["bot_basic", summary.rejects.botBasic],
    ["pvp", summary.rejects.pvp],
    ["dev", summary.rejects.dev],
    ["indicator", summary.rejects.indicator],
    ["quote", summary.rejects.quote],
    ["safety", summary.rejects.safety],
    ["recon", summary.reconReject],
  ]
    .filter(([, value]) => value > 0)
    .map(([label, value]) => `${label}=${value}`);

  return summary;
}

function readLogLinesBetween(fromDate, toDate) {
  const lines = [];
  for (const file of logFilesForRange(fromDate, toDate)) {
    if (!fs.existsSync(file)) continue;
    const content = fs.readFileSync(file, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const timestamp = parseLogTimestamp(line);
      if (!timestamp || timestamp < fromDate || timestamp > toDate) continue;
      lines.push(line);
    }
  }
  return lines;
}

function logFilesForRange(fromDate, toDate) {
  const files = new Set();
  for (let t = startOfUtcDay(fromDate).getTime(); t <= toDate.getTime(); t += 24 * 60 * 60 * 1000) {
    const date = new Date(t).toISOString().slice(0, 10);
    files.add(path.join(LOG_DIR, `agent-${date}.log`));
  }
  return [...files];
}

function startOfUtcDay(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function parseLogTimestamp(line) {
  const match = String(line || "").match(/^\[([^\]]+)\]/);
  if (!match) return null;
  const date = new Date(match[1]);
  return Number.isNaN(date.getTime()) ? null : date;
}

function parseKeyValues(line) {
  const out = {};
  for (const match of String(line || "").matchAll(/([a-zA-Z0-9_]+)=([^|\s]+)/g)) {
    out[match[1]] = match[2];
  }
  return out;
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}
