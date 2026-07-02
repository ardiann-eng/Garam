import fs from "fs";
import path from "path";
import { log } from "./logger.js";
import { repoPath } from "./repo-root.js";

const LOG_DIR = repoPath("logs");

function ensureLogDir() {
  if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
}

function round(value, digits = 2) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

function compact(value, maxLen = 180) {
  if (value == null) return null;
  const text = String(value).replace(/\s+/g, " ").trim();
  return text.length > maxLen ? `${text.slice(0, maxLen - 3)}...` : text;
}

function short(value, chars = 8) {
  const text = String(value || "");
  return text.length > chars ? `${text.slice(0, chars)}...` : text || null;
}

function datePart(ts) {
  return ts.split("T")[0];
}

function appendJsonl(ts, entry) {
  ensureLogDir();
  const file = path.join(LOG_DIR, `audit-${datePart(ts)}.jsonl`);
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
}

function appendMarkdown(ts, lines) {
  ensureLogDir();
  const file = path.join(LOG_DIR, `audit-${datePart(ts)}.md`);
  fs.appendFileSync(file, `${lines.filter(Boolean).join("\n")}\n\n`);
}

function rejectBreakdown(stats = {}) {
  const parts = [
    ["discovery", stats.discovery_rejected],
    ["blacklist", stats.blacklist_rejected],
    ["basic", stats.bot_basic_rejected],
    ["pvp", stats.pvp_rejected],
    ["dev", stats.dev_rejected],
    ["indicator", stats.indicator_rejected],
    ["quote", stats.quote_rejected],
    ["safety", stats.safety_rejected],
  ].filter(([, value]) => Number(value) > 0);
  return Object.fromEntries(parts.map(([key, value]) => [key, Number(value)]));
}

function totalRejected(stats = {}) {
  return Object.values(rejectBreakdown(stats)).reduce((sum, value) => sum + value, 0);
}

function topCandidateSummary(candidates = []) {
  return candidates.slice(0, 3).map((pool) => ({
    name: pool.name || pool.pool_name || null,
    pool: pool.pool || pool.pool_address || null,
    fee_active_tvl_ratio: round(pool.fee_active_tvl_ratio ?? pool.fee_tvl_ratio, 4),
    volume_window: round(pool.volume_window ?? pool.volume_24h, 2),
    tvl: round(pool.tvl ?? pool.active_tvl, 2),
    organic_score: round(pool.organic_score, 2),
    volatility: round(pool.volatility, 4),
  }));
}

function classifyOutcome(pnlUsd, pnlPct) {
  if (pnlUsd > 0 || pnlPct > 0) return "WIN";
  if (pnlUsd < 0 || pnlPct < 0) return "LOSS";
  return "BREAKEVEN";
}

function loadPerformanceWithCurrent(current) {
  const file = repoPath("lessons.json");
  let records = [];
  if (fs.existsSync(file)) {
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      records = Array.isArray(data.performance) ? data.performance : [];
    } catch {
      records = [];
    }
  }
  return [...records, current].filter(Boolean);
}

function performanceSummary(records = []) {
  const wins = records.filter((p) => Number(p.pnl_usd || 0) > 0 || Number(p.pnl_pct || 0) > 0);
  const losses = records.filter((p) => Number(p.pnl_usd || 0) < 0 || Number(p.pnl_pct || 0) < 0);
  const breakeven = records.length - wins.length - losses.length;
  const totalPnlUsd = records.reduce((sum, p) => sum + (Number(p.pnl_usd) || 0), 0);
  return {
    total_closed: records.length,
    wins: wins.length,
    losses: losses.length,
    breakeven,
    win_rate_pct: records.length ? round((wins.length / records.length) * 100, 2) : 0,
    total_pnl_usd: round(totalPnlUsd, 2),
  };
}

function analyzePositionComponents(perf = {}) {
  const initial = Number(perf.initial_value_usd);
  const final = Number(perf.final_value_usd);
  const fees = Number(perf.fees_earned_usd || 0);
  const pnl = Number(perf.pnl_usd);
  const feeYieldPct = Number.isFinite(initial) && initial > 0 ? (fees / initial) * 100 : null;
  const valueMoveUsd = Number.isFinite(final) && Number.isFinite(initial) ? final - initial : null;
  const rangeEfficiency = Number(perf.range_efficiency);
  const reason = String(perf.close_reason || "").toLowerCase();
  const components = [];

  if (Number.isFinite(valueMoveUsd)) {
    components.push({
      component: "position_value_change",
      impact_usd: round(valueMoveUsd, 2),
      note: valueMoveUsd < 0 ? "Nilai posisi turun sebelum fee." : "Nilai posisi naik sebelum fee.",
    });
  }

  if (Number.isFinite(fees)) {
    components.push({
      component: "fee_capture",
      impact_usd: round(fees, 2),
      impact_pct: round(feeYieldPct, 3),
      note: fees > 0 ? "Fee membantu menahan/menambah PnL." : "Tidak ada fee berarti posisi tidak mencetak yield.",
    });
  }

  if (Number.isFinite(rangeEfficiency)) {
    components.push({
      component: "range_efficiency",
      value_pct: round(rangeEfficiency, 1),
      note: rangeEfficiency < 40
        ? "Banyak waktu di luar range; fee capture melemah."
        : rangeEfficiency < 70
          ? "Range cukup sering tidak optimal."
          : "Range relatif efisien.",
    });
  }

  const entryMcap = Number(perf.entry_mcap);
  const exitMcap = Number(perf.exit_mcap);
  if (Number.isFinite(entryMcap) && Number.isFinite(exitMcap) && entryMcap > 0) {
    const changePct = ((exitMcap - entryMcap) / entryMcap) * 100;
    components.push({
      component: "market_cap_change",
      value_pct: round(changePct, 2),
      note: changePct < -10 ? "Market cap turun signifikan saat posisi aktif." : "Market cap tidak menjadi penyebab loss utama.",
    });
  }

  const entryVolume = Number(perf.entry_volume);
  const exitVolume = Number(perf.exit_volume);
  if (Number.isFinite(entryVolume) && Number.isFinite(exitVolume) && entryVolume > 0) {
    const changePct = ((exitVolume - entryVolume) / entryVolume) * 100;
    components.push({
      component: "volume_change",
      value_pct: round(changePct, 2),
      note: changePct < -40 ? "Volume melemah tajam; fee printing ikut turun." : "Volume tidak turun tajam.",
    });
  }

  const entryTvl = Number(perf.entry_tvl);
  const exitTvl = Number(perf.exit_tvl);
  if (Number.isFinite(entryTvl) && Number.isFinite(exitTvl) && entryTvl > 0) {
    const changePct = ((exitTvl - entryTvl) / entryTvl) * 100;
    components.push({
      component: "tvl_change",
      value_pct: round(changePct, 2),
      note: changePct < -30 ? "TVL keluar; pool menjadi lebih rapuh." : "TVL tidak menjadi red flag besar.",
    });
  }

  const primaryCauses = [];
  if (reason.includes("stop loss")) primaryCauses.push("stop_loss");
  if (reason.includes("oor") || reason.includes("out of range")) primaryCauses.push("out_of_range");
  if (reason.includes("low yield")) primaryCauses.push("low_yield");
  if (Number.isFinite(rangeEfficiency) && rangeEfficiency < 40) primaryCauses.push("poor_range_fit");
  if (Number.isFinite(feeYieldPct) && feeYieldPct < 0.2 && pnl <= 0) primaryCauses.push("weak_fee_capture");
  if (Number.isFinite(valueMoveUsd) && valueMoveUsd < 0 && Math.abs(valueMoveUsd) > Math.max(fees, 0)) {
    primaryCauses.push("price_or_il_drag");
  }

  return {
    primary_causes: [...new Set(primaryCauses)],
    components,
  };
}

export function auditScreeningResult({ source = "screening", stats = {}, candidates = [], filteredExamples = [] } = {}) {
  const ts = new Date().toISOString();
  const scanned = Number(stats.api_returned || 0) + Number(stats.external_pools || 0);
  const passed = Number(stats.final_candidates ?? candidates.length) || 0;
  const rejected = totalRejected(stats);
  const breakdown = rejectBreakdown(stats);
  const top = topCandidateSummary(candidates);
  const entry = {
    ts,
    event: "screening_result",
    source,
    scanned,
    passed,
    rejected,
    external_signals: Number(stats.external_signals || 0),
    external_pools: Number(stats.external_pools || 0),
    reject_breakdown: breakdown,
    top_candidates: top,
    filtered_examples: filteredExamples.slice(0, 5).map((item) => ({
      name: item.name || null,
      reason: compact(item.reason, 220),
    })),
  };

  appendJsonl(ts, entry);
  appendMarkdown(ts, [
    `## ${ts} - Screening Audit`,
    `- Source: ${source}`,
    `- Scanned: ${scanned} | Passed: ${passed} | Rejected: ${rejected}`,
    `- External: ${entry.external_signals} signals -> ${entry.external_pools} pools`,
    `- Reject breakdown: ${Object.entries(breakdown).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}`,
    top.length ? `- Top: ${top.map((p) => `${p.name || short(p.pool)} fee/TVL=${p.fee_active_tvl_ratio ?? "?"}% vol=${p.volume_window ?? "?"}`).join(" | ")}` : "- Top: none",
    entry.filtered_examples.length ? `- Examples rejected: ${entry.filtered_examples.map((e) => `${e.name}: ${e.reason}`).join(" | ")}` : null,
  ]);
  log("audit", `SCREENING | scanned=${scanned} passed=${passed} rejected=${rejected} | external=${entry.external_signals}->${entry.external_pools}`);
  return entry;
}

export function auditDecision(decision = {}) {
  const ts = new Date().toISOString();
  const entry = {
    ts,
    event: "decision",
    decision_id: decision.id || null,
    type: decision.type || "note",
    actor: decision.actor || "GENERAL",
    pool: decision.pool || null,
    pool_name: decision.pool_name || null,
    position: decision.position || null,
    summary: compact(decision.summary, 260),
    reason: compact(decision.reason, 500),
    risks: Array.isArray(decision.risks) ? decision.risks : [],
    rejected: Array.isArray(decision.rejected) ? decision.rejected : [],
    metrics: decision.metrics || {},
  };
  appendJsonl(ts, entry);
  appendMarkdown(ts, [
    `## ${ts} - Decision Audit`,
    `- Type: ${entry.type} | Actor: ${entry.actor}`,
    `- Pool: ${entry.pool_name || short(entry.pool) || "n/a"} | Position: ${short(entry.position) || "n/a"}`,
    entry.summary ? `- Summary: ${entry.summary}` : null,
    entry.reason ? `- Reason: ${entry.reason}` : null,
    entry.rejected.length ? `- Rejected: ${entry.rejected.join(" | ")}` : null,
  ]);
  return entry;
}

export function auditPositionClose(perf = {}) {
  const ts = new Date().toISOString();
  const pnlUsd = Number(perf.pnl_usd || 0);
  const pnlPct = Number(perf.pnl_pct || 0);
  const outcome = classifyOutcome(pnlUsd, pnlPct);
  const analysis = analyzePositionComponents(perf);
  const aggregate = performanceSummary(loadPerformanceWithCurrent(perf));
  const entry = {
    ts,
    event: "position_close",
    outcome,
    paper: Boolean(perf.paper),
    pool: perf.pool || null,
    pool_name: perf.pool_name || null,
    base_mint: perf.base_mint || null,
    position: perf.position || null,
    pnl_usd: round(pnlUsd, 2),
    pnl_pct: round(pnlPct, 2),
    fees_earned_usd: round(perf.fees_earned_usd || 0, 2),
    initial_value_usd: round(perf.initial_value_usd, 2),
    final_value_usd: round(perf.final_value_usd, 2),
    minutes_held: round(perf.minutes_held, 0),
    range_efficiency: round(perf.range_efficiency, 1),
    close_reason: compact(perf.close_reason, 220),
    aggregate,
    strategy: perf.strategy || null,
    bin_range: perf.bin_range ?? null,
    bin_step: perf.bin_step ?? null,
    entry_metrics: {
      fee_tvl_ratio: round(perf.fee_tvl_ratio, 4),
      organic_score: round(perf.organic_score, 2),
      volatility: round(perf.volatility, 4),
      mcap: round(perf.entry_mcap, 2),
      tvl: round(perf.entry_tvl, 2),
      volume: round(perf.entry_volume, 2),
      holders: round(perf.entry_holders, 0),
    },
    exit_metrics: {
      mcap: round(perf.exit_mcap, 2),
      tvl: round(perf.exit_tvl, 2),
      volume: round(perf.exit_volume, 2),
    },
    loss_analysis: outcome === "LOSS" ? analysis : null,
    win_notes: outcome === "WIN" ? analysis.components : null,
  };

  appendJsonl(ts, entry);
  appendMarkdown(ts, [
    `## ${ts} - Position Close Audit`,
    `- Coin/Pool: ${entry.pool_name || short(entry.pool) || "unknown"} ${entry.paper ? "(PAPER)" : "(LIVE)"}`,
    `- Outcome: ${outcome} | PnL: ${entry.pnl_usd >= 0 ? "+" : ""}$${entry.pnl_usd} (${entry.pnl_pct >= 0 ? "+" : ""}${entry.pnl_pct}%) | Fees: $${entry.fees_earned_usd}`,
    `- Running stats: closed=${aggregate.total_closed} win=${aggregate.wins} loss=${aggregate.losses} breakeven=${aggregate.breakeven} winrate=${aggregate.win_rate_pct}% totalPnL=$${aggregate.total_pnl_usd}`,
    `- Held: ${entry.minutes_held}m | Range efficiency: ${entry.range_efficiency ?? "?"}% | Reason: ${entry.close_reason || "n/a"}`,
    `- Entry: fee/TVL=${entry.entry_metrics.fee_tvl_ratio ?? "?"}% organic=${entry.entry_metrics.organic_score ?? "?"} vol=${entry.entry_metrics.volume ?? "?"} tvl=${entry.entry_metrics.tvl ?? "?"}`,
    outcome === "LOSS" ? `- Loss causes: ${analysis.primary_causes.join(", ") || "unclassified"}` : null,
    outcome === "LOSS" ? `- Components: ${analysis.components.map((c) => `${c.component}: ${c.note}`).join(" | ")}` : null,
  ]);
  log("audit", `CLOSE | ${entry.pool_name || short(entry.pool)} | ${outcome} | pnl=$${entry.pnl_usd} (${entry.pnl_pct}%) | closed=${aggregate.total_closed} win=${aggregate.wins} loss=${aggregate.losses} | causes=${analysis.primary_causes.join(",") || "none"}`);
  return entry;
}
