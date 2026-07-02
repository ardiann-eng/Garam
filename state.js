/**
 * Persistent agent state — stored in state.json.
 *
 * Tracks position metadata that isn't available on-chain:
 * - When a position was deployed
 * - Strategy and bin config used
 * - When it first went out of range
 * - Actions taken (claims, rebalances)
 */

import fs from "fs";
import { log } from "./logger.js";
import { repoPath } from "./repo-root.js";

const STATE_FILE = repoPath("state.json");

const MAX_RECENT_EVENTS = 20;
const MAX_INSTRUCTION_LENGTH = 280;
const MAX_PAPER_LEDGER_EVENTS = 100;

function round6(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 1e6) / 1e6 : 0;
}

function round4(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 1e4) / 1e4 : 0;
}

function sanitizeStoredText(text, maxLen = MAX_INSTRUCTION_LENGTH) {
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
  if (!fs.existsSync(STATE_FILE)) {
    return { positions: {}, recentEvents: [], lastUpdated: null };
  }
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch (err) {
    log("state_error", `Failed to read state.json: ${err.message}`);
    return { positions: {}, lastUpdated: null };
  }
}

function save(state) {
  try {
    state.lastUpdated = new Date().toISOString();
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (err) {
    log("state_error", `Failed to write state.json: ${err.message}`);
  }
}

// ─── Position Registry ─────────────────────────────────────────

/**
 * Record a newly deployed position.
 */
export function trackPosition({
  position,
  pool,
  pool_name,
  base_mint = null,
  strategy,
  bin_range = {},
  amount_sol,
  amount_x = 0,
  active_bin,
  bin_step,
  volatility,
  fee_tvl_ratio,
  organic_score,
  initial_value_usd,
  signal_snapshot = null,
  entry_mcap = null,
  entry_tvl = null,
  entry_volume = null,
  entry_holders = null,
  special_mode = null,
  rebound_group_id = null,
  rebound_plan = null,
  dual_group_id = null,
  dual_leg = null, // "bid_ask" | "spot" — which leg of a dual-sided deploy
  paper = false,
  paper_entry_price = null,
  paper_current_price = null,
  paper_entry_active_bin = null,
}) {
  const state = load();
  state.positions[position] = {
    position,
    pool,
    pool_name,
    base_mint,
    paper: !!paper,
    strategy,
    bin_range,
    amount_sol,
    amount_x,
    active_bin_at_deploy: active_bin,
    bin_step,
    volatility,
    fee_tvl_ratio,
    initial_fee_tvl_24h: fee_tvl_ratio,
    organic_score,
    initial_value_usd,
    entry_mcap,
    entry_tvl,
    entry_volume,
    entry_holders,
    special_mode,
    rebound_group_id,
    rebound_plan,
    dual_group_id,
    dual_leg,
    paper_entry_price,
    paper_current_price,
    paper_entry_active_bin,
    signal_snapshot: signal_snapshot || null,
    deployed_at: new Date().toISOString(),
    out_of_range_since: null,
    last_claim_at: null,
    total_fees_claimed_usd: 0,
    rebalance_count: 0,
    closed: false,
    closed_at: null,
    notes: [],
    peak_pnl_pct: 0,
    peak_fee_per_tvl_24h: null,
    max_drawdown_pnl_pct: null,
    safety_exit_active: false,
    safety_exit_take_profit_pct: null,
    safety_exit_triggered_at: null,
    pending_peak_pnl_pct: null,
    pending_peak_started_at: null,
    pending_trailing_current_pnl_pct: null,
    pending_trailing_peak_pnl_pct: null,
    pending_trailing_drop_pct: null,
    pending_trailing_started_at: null,
    confirmed_trailing_exit_reason: null,
    confirmed_trailing_exit_until: null,
    trailing_active: false,
  };
  pushEvent(state, { action: "deploy", position, pool_name: pool_name || pool });
  save(state);
  log("state", `Tracked new position: ${position} in pool ${pool}`);
}

/**
 * Mark a position as out of range (sets timestamp on first detection).
 */
export function markOutOfRange(position_address) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return;
  if (!pos.out_of_range_since) {
    pos.out_of_range_since = new Date().toISOString();
    save(state);
    log("state", `Position ${position_address} marked out of range`);
  }
}

/**
 * Mark a position as back in range (clears OOR timestamp).
 */
export function markInRange(position_address) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return;
  if (pos.out_of_range_since) {
    pos.out_of_range_since = null;
    save(state);
    log("state", `Position ${position_address} back in range`);
  }
}

/**
 * How many minutes has a position been out of range?
 * Returns 0 if currently in range.
 */
export function minutesOutOfRange(position_address) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || !pos.out_of_range_since) return 0;
  const ms = Date.now() - new Date(pos.out_of_range_since).getTime();
  return Math.floor(ms / 60000);
}

/**
 * Record a fee claim event.
 */
export function recordClaim(position_address, fees_usd) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return;
  pos.last_claim_at = new Date().toISOString();
  pos.total_fees_claimed_usd = (pos.total_fees_claimed_usd || 0) + (fees_usd || 0);
  pos.notes.push(`Claimed ~$${fees_usd?.toFixed(2) || "?"} fees at ${pos.last_claim_at}`);
  save(state);
}

/**
 * Append to the recent events log (shown in every prompt).
 */
function pushEvent(state, event) {
  if (!state.recentEvents) state.recentEvents = [];
  state.recentEvents.push({ ts: new Date().toISOString(), ...event });
  if (state.recentEvents.length > MAX_RECENT_EVENTS) {
    state.recentEvents = state.recentEvents.slice(-MAX_RECENT_EVENTS);
  }
}

/**
 * Mark a position as closed.
 */
export function recordClose(position_address, reason, metrics = {}) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return;
  pos.closed = true;
  pos.closed_at = new Date().toISOString();
  if (metrics && typeof metrics === "object") {
    if (metrics.paper_closed_pnl_pct != null) pos.paper_closed_pnl_pct = metrics.paper_closed_pnl_pct;
    if (metrics.paper_closed_pnl_usd != null) pos.paper_closed_pnl_usd = metrics.paper_closed_pnl_usd;
    if (metrics.paper_closed_final_value_usd != null) pos.paper_closed_final_value_usd = metrics.paper_closed_final_value_usd;
  }
  pos.notes.push(`Closed at ${pos.closed_at}: ${reason}`);
  pushEvent(state, { action: "close", position: position_address, pool_name: pos.pool_name || pos.pool, reason });
  save(state);
  log("state", `Position ${position_address} marked closed: ${reason}`);
}

/**
 * Set a persistent instruction for a position (e.g. "hold until 5% profit").
 * Overwrites any previous instruction. Pass null to clear.
 */
export function setPositionInstruction(position_address, instruction) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos) return false;
  pos.instruction = sanitizeStoredText(instruction);
  save(state);
  log("state", `Position ${position_address} instruction set: ${pos.instruction}`);
  return true;
}

export function queuePeakConfirmation(position_address, candidatePnlPct, options = {}) {
  if (candidatePnlPct == null) return false;
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed) return false;

  const currentPeak = pos.peak_pnl_pct ?? 0;
  if (candidatePnlPct <= currentPeak) return false;

  if (options.immediate) {
    pos.peak_pnl_pct = candidatePnlPct;
    pos.pending_peak_pnl_pct = null;
    pos.pending_peak_started_at = null;
    save(state);
    log("state", `Position ${position_address} peak PnL accepted at ${candidatePnlPct.toFixed(2)}% from rpc poll`);
    return true;
  }

  const changed =
    pos.pending_peak_pnl_pct == null ||
    candidatePnlPct > pos.pending_peak_pnl_pct;

  if (!changed) return false;

  pos.pending_peak_pnl_pct = candidatePnlPct;
  pos.pending_peak_started_at = new Date().toISOString();
  save(state);
  log("state", `Position ${position_address} peak candidate ${candidatePnlPct.toFixed(2)}% queued for 15s confirmation`);
  return true;
}

export function resolvePendingPeak(position_address, currentPnlPct, toleranceRatio = 0.85) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed || pos.pending_peak_pnl_pct == null) return { confirmed: false, pending: false };

  const pendingPeak = pos.pending_peak_pnl_pct;
  pos.pending_peak_pnl_pct = null;
  pos.pending_peak_started_at = null;

  if (currentPnlPct != null && currentPnlPct >= pendingPeak * toleranceRatio) {
    pos.peak_pnl_pct = Math.max(pos.peak_pnl_pct ?? 0, pendingPeak, currentPnlPct);
    save(state);
    log("state", `Position ${position_address} peak PnL confirmed at ${pos.peak_pnl_pct.toFixed(2)}% after recheck`);
    return { confirmed: true, peak: pos.peak_pnl_pct };
  }

  save(state);
  log("state", `Position ${position_address} rejected pending peak ${pendingPeak.toFixed(2)}% after 15s recheck (current: ${currentPnlPct ?? "?"}%)`);
  return { confirmed: false, rejected: true, pendingPeak };
}

export function queueTrailingDropConfirmation(position_address, peakPnlPct, currentPnlPct, trailingDropPct) {
  if (peakPnlPct == null || currentPnlPct == null || trailingDropPct == null) return false;
  const dropFromPeak = peakPnlPct - currentPnlPct;
  if (dropFromPeak < trailingDropPct) return false;

  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed) return false;

  const changed =
    pos.pending_trailing_current_pnl_pct == null ||
    currentPnlPct < pos.pending_trailing_current_pnl_pct ||
    dropFromPeak > (pos.pending_trailing_drop_pct ?? -Infinity);

  if (!changed) return false;

  pos.pending_trailing_peak_pnl_pct = peakPnlPct;
  pos.pending_trailing_current_pnl_pct = currentPnlPct;
  pos.pending_trailing_drop_pct = dropFromPeak;
  pos.pending_trailing_started_at = new Date().toISOString();
  save(state);
  log("state", `Position ${position_address} trailing drop candidate queued: peak ${peakPnlPct.toFixed(2)}% -> current ${currentPnlPct.toFixed(2)}%`);
  return true;
}

export function resolvePendingTrailingDrop(position_address, currentPnlPct, trailingDropPct, tolerancePct = 1.0) {
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed || pos.pending_trailing_current_pnl_pct == null || pos.pending_trailing_peak_pnl_pct == null) {
    return { confirmed: false, pending: false };
  }

  const pendingCurrent = pos.pending_trailing_current_pnl_pct;
  const pendingPeak = pos.pending_trailing_peak_pnl_pct;
  const pendingDrop = pos.pending_trailing_drop_pct ?? (pendingPeak - pendingCurrent);

  pos.pending_trailing_current_pnl_pct = null;
  pos.pending_trailing_peak_pnl_pct = null;
  pos.pending_trailing_drop_pct = null;
  pos.pending_trailing_started_at = null;

  const stillNearCrash = currentPnlPct != null && currentPnlPct <= pendingCurrent + tolerancePct;
  const stillDroppedEnough = currentPnlPct != null && (pendingPeak - currentPnlPct) >= trailingDropPct;

  if (stillNearCrash && stillDroppedEnough) {
    const reason = `Trailing TP: peak ${pendingPeak.toFixed(2)}% → current ${currentPnlPct.toFixed(2)}% (dropped ${(pendingPeak - currentPnlPct).toFixed(2)}% >= ${trailingDropPct}%)`;
    pos.confirmed_trailing_exit_reason = reason;
    pos.confirmed_trailing_exit_until = new Date(Date.now() + 30_000).toISOString();
    save(state);
    log("state", `Position ${position_address} trailing drop confirmed after recheck: pending drop ${pendingDrop.toFixed(2)}%, current ${currentPnlPct.toFixed(2)}%`);
    return { confirmed: true, reason };
  }

  save(state);
  log("state", `Position ${position_address} rejected trailing drop after 15s recheck (pending current: ${pendingCurrent.toFixed(2)}%, current: ${currentPnlPct ?? "?"}%)`);
  return { confirmed: false, rejected: true };
}

/**
 * Get all tracked positions (optionally filter open-only).
 */
export function getTrackedPositions(openOnly = false) {
  const state = load();
  const all = Object.values(state.positions);
  return openOnly ? all.filter((p) => !p.closed) : all;
}

function buildPaperWalletFromPositions(state, initialBalanceSol = 1) {
  const wallet = {
    version: 2,
    initial_balance_sol: round6(initialBalanceSol),
    balance_sol: round6(initialBalanceSol),
    deployed_sol: 0,
    realized_pnl_sol: 0,
    realized_pnl_usd: 0,
    opened_count: 0,
    closed_count: 0,
    ledger: [],
  };

  const events = [];
  for (const pos of Object.values(state.positions || {}).filter((p) => p.paper)) {
    const amountSol = Number(pos.amount_sol || 0);
    if (!Number.isFinite(amountSol) || amountSol <= 0) continue;
    events.push({ type: "open", ts: pos.deployed_at || new Date().toISOString(), pos, amountSol });
    if (pos.closed) {
      events.push({ type: "close", ts: pos.closed_at || new Date().toISOString(), pos, amountSol });
    }
  }
  events.sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime());

  for (const event of events) {
    const { pos, amountSol } = event;
    if (event.type === "open") {
      wallet.balance_sol = round6(wallet.balance_sol - amountSol);
      wallet.opened_count += 1;
      wallet.ledger.push({
        ts: event.ts,
        type: "open",
        position: pos.position,
        pool_name: pos.pool_name || pos.pool,
        amount_sol: round6(amountSol),
        balance_sol: wallet.balance_sol,
      });
      continue;
    }

    const pnlPct = Number(pos.paper_closed_pnl_pct ?? pos.peak_pnl_pct ?? 0);
    const finalSol = round6(amountSol * (1 + (Number.isFinite(pnlPct) ? pnlPct : 0) / 100));
    const pnlSol = round6(finalSol - amountSol);
    const pnlUsd = Number(pos.paper_closed_pnl_usd ?? pos.paper_estimated_pnl_usd ?? 0);
    wallet.balance_sol = round6(wallet.balance_sol + finalSol);
    wallet.realized_pnl_sol = round6(wallet.realized_pnl_sol + pnlSol);
    wallet.realized_pnl_usd = round4(wallet.realized_pnl_usd + (Number.isFinite(pnlUsd) ? pnlUsd : 0));
    wallet.closed_count += 1;
    wallet.ledger.push({
      ts: event.ts,
      type: "close",
      position: pos.position,
      pool_name: pos.pool_name || pos.pool,
      amount_sol: round6(finalSol),
      pnl_sol: pnlSol,
      pnl_pct: Number.isFinite(pnlPct) ? round4(pnlPct) : 0,
      balance_sol: wallet.balance_sol,
    });
  }

  wallet.deployed_sol = round6(Object.values(state.positions || {})
    .filter((p) => p.paper && !p.closed)
    .reduce((sum, p) => sum + (Number(p.amount_sol) || 0), 0));

  wallet.ledger = wallet.ledger.slice(-MAX_PAPER_LEDGER_EVENTS);
  return wallet;
}

function ensurePaperWallet(state, initialBalanceSol = 1) {
  if (!state.paperWallet || Number(state.paperWallet.version || 0) < 2) {
    state.paperWallet = buildPaperWalletFromPositions(state, initialBalanceSol);
  }
  state.paperWallet.version ||= 2;
  state.paperWallet.ledger ||= [];
  state.paperWallet.balance_sol = round6(state.paperWallet.balance_sol ?? initialBalanceSol);
  state.paperWallet.deployed_sol = round6(state.paperWallet.deployed_sol ?? 0);
  state.paperWallet.realized_pnl_sol = round6(state.paperWallet.realized_pnl_sol ?? 0);
  state.paperWallet.realized_pnl_usd = round4(state.paperWallet.realized_pnl_usd ?? 0);
  state.paperWallet.opened_count = Number(state.paperWallet.opened_count || 0);
  state.paperWallet.closed_count = Number(state.paperWallet.closed_count || 0);
  return state.paperWallet;
}

export function getPaperWalletSummary(initialBalanceSol = 1) {
  const state = load();
  const wallet = ensurePaperWallet(state, initialBalanceSol);
  save(state);
  return {
    initial_balance_sol: wallet.initial_balance_sol,
    balance_sol: wallet.balance_sol,
    deployed_sol: wallet.deployed_sol,
    realized_pnl_sol: wallet.realized_pnl_sol,
    realized_pnl_usd: wallet.realized_pnl_usd,
    opened_count: wallet.opened_count,
    closed_count: wallet.closed_count,
    ledger: [...(wallet.ledger || [])],
  };
}

export function debitPaperWallet({ position, pool_name, amount_sol, initial_value_usd = null, initialBalanceSol = 1 }) {
  const state = load();
  const wallet = ensurePaperWallet(state, initialBalanceSol);
  if ((wallet.ledger || []).some((event) => event.type === "open" && event.position === position)) {
    return getPaperWalletSummary(initialBalanceSol);
  }

  const amount = round6(amount_sol);
  if (amount <= 0) throw new Error("paper debit amount must be positive");
  if (wallet.balance_sol + 1e-9 < amount) {
    throw new Error(`paper wallet balance ${wallet.balance_sol} SOL is below deploy amount ${amount} SOL`);
  }

  wallet.balance_sol = round6(wallet.balance_sol - amount);
  wallet.deployed_sol = round6(wallet.deployed_sol + amount);
  wallet.opened_count += 1;
  wallet.ledger.push({
    ts: new Date().toISOString(),
    type: "open",
    position,
    pool_name,
    amount_sol: amount,
    initial_value_usd: initial_value_usd != null ? round4(initial_value_usd) : null,
    balance_sol: wallet.balance_sol,
    deployed_sol: wallet.deployed_sol,
  });
  wallet.ledger = wallet.ledger.slice(-MAX_PAPER_LEDGER_EVENTS);
  save(state);
  log("state", `Paper wallet debit ${amount} SOL for ${pool_name || position}; balance=${wallet.balance_sol} SOL`);
  return getPaperWalletSummary(initialBalanceSol);
}

export function creditPaperWallet({ position, pool_name, amount_sol, pnl_pct = 0, pnl_usd = 0, final_value_usd = null, initialBalanceSol = 1 }) {
  const state = load();
  const wallet = ensurePaperWallet(state, initialBalanceSol);
  if ((wallet.ledger || []).some((event) => event.type === "close" && event.position === position)) {
    return getPaperWalletSummary(initialBalanceSol);
  }

  const amount = round6(amount_sol);
  const pct = Number(pnl_pct);
  const finalSol = round6(amount * (1 + (Number.isFinite(pct) ? pct : 0) / 100));
  const pnlSol = round6(finalSol - amount);
  const usd = Number(pnl_usd);

  wallet.balance_sol = round6(wallet.balance_sol + finalSol);
  wallet.deployed_sol = round6(Math.max(0, wallet.deployed_sol - amount));
  wallet.realized_pnl_sol = round6(wallet.realized_pnl_sol + pnlSol);
  wallet.realized_pnl_usd = round4(wallet.realized_pnl_usd + (Number.isFinite(usd) ? usd : 0));
  wallet.closed_count += 1;
  wallet.ledger.push({
    ts: new Date().toISOString(),
    type: "close",
    position,
    pool_name,
    amount_sol: finalSol,
    principal_sol: amount,
    pnl_sol: pnlSol,
    pnl_usd: Number.isFinite(usd) ? round4(usd) : 0,
    pnl_pct: Number.isFinite(pct) ? round4(pct) : 0,
    final_value_usd: final_value_usd != null ? round4(final_value_usd) : null,
    balance_sol: wallet.balance_sol,
    deployed_sol: wallet.deployed_sol,
  });
  wallet.ledger = wallet.ledger.slice(-MAX_PAPER_LEDGER_EVENTS);
  save(state);
  log("state", `Paper wallet credit ${finalSol} SOL for ${pool_name || position}; balance=${wallet.balance_sol} SOL`);
  return getPaperWalletSummary(initialBalanceSol);
}

export function getOpenPaperPositions() {
  return getTrackedPositions(true).filter((p) => p.paper);
}

/**
 * Get a single tracked position.
 */
export function getTrackedPosition(position_address) {
  const state = load();
  return state.positions[position_address] || null;
}

/**
 * Get all open positions that share the same dual_group_id.
 */
export function getDualGroupPositions(dual_group_id) {
  if (!dual_group_id) return [];
  return getTrackedPositions(true).filter((p) => p.dual_group_id === dual_group_id);
}

/**
 * Check if a position is part of a dual-sided group.
 */
export function isDualGroupMember(position_address) {
  const pos = getTrackedPosition(position_address);
  return pos?.dual_group_id != null;
}

/**
 * Get the sibling position(s) in the same dual group.
 */
export function getDualGroupSiblings(position_address) {
  const pos = getTrackedPosition(position_address);
  if (!pos?.dual_group_id) return [];
  return getDualGroupPositions(pos.dual_group_id).filter((p) => p.position !== position_address);
}

/**
 * Count logical positions (dual groups count as 1).
 */
export function getLogicalPositionCount() {
  const open = getTrackedPositions(true);
  const dualGroups = new Set();
  let count = 0;
  for (const p of open) {
    if (p.dual_group_id) {
      if (!dualGroups.has(p.dual_group_id)) {
        dualGroups.add(p.dual_group_id);
        count++;
      }
    } else {
      count++;
    }
  }
  return count;
}

/**
 * Summarize state for the agent system prompt.
 */
export function getStateSummary() {
  const state = load();
  const open = Object.values(state.positions).filter((p) => !p.closed);
  const closed = Object.values(state.positions).filter((p) => p.closed);
  const totalFeesClaimed = Object.values(state.positions)
    .reduce((sum, p) => sum + (p.total_fees_claimed_usd || 0), 0);

  return {
    open_positions: open.length,
    closed_positions: closed.length,
    total_fees_claimed_usd: Math.round(totalFeesClaimed * 100) / 100,
    positions: open.map((p) => ({
      position: p.position,
      pool: p.pool,
      paper: !!p.paper,
      strategy: p.strategy,
      deployed_at: p.deployed_at,
      out_of_range_since: p.out_of_range_since,
      minutes_out_of_range: minutesOutOfRange(p.position),
      total_fees_claimed_usd: p.total_fees_claimed_usd,
      initial_fee_tvl_24h: p.initial_fee_tvl_24h,
      rebalance_count: p.rebalance_count,
      instruction: p.instruction || null,
      dual_group_id: p.dual_group_id || null,
      dual_leg: p.dual_leg || null,
    })),
    last_updated: state.lastUpdated,
    recent_events: (state.recentEvents || []).slice(-10),
  };
}

/**
 * Check all exit conditions for a position (trailing TP, stop loss, OOR, low yield).
 * Updates peak_pnl_pct, trailing_active, and OOR state.
 * @param {string} position_address
 * @param {object} positionData - fields from getMyPositions: pnl_pct, in_range, fee_per_tvl_24h
 * @param {object} mgmtConfig
 * Returns { action, reason } or null if no exit needed.
 */
export function updatePnlAndCheckExits(position_address, positionData, mgmtConfig, exitLogicConfig = {}) {
  const {
    pnl_pct: currentPnlPct,
    pnl_pct_suspicious,
    in_range,
    fee_per_tvl_24h,
    active_bin,
    lower_bin,
    upper_bin,
    minutes_out_of_range,
  } = positionData;
  const state = load();
  const pos = state.positions[position_address];
  if (!pos || pos.closed) return null;
  const reboundPlan = pos.special_mode === "rebound" ? (pos.rebound_plan || {}) : null;
  const stopLossPct = reboundPlan?.stopLossPct ?? mgmtConfig.stopLossPct;
  const takeProfitPct = reboundPlan?.takeProfitPct ?? mgmtConfig.takeProfitPct;
  const maxHoldMinutes = reboundPlan?.maxHoldMinutes;

  if (pos.confirmed_trailing_exit_until) {
    if (new Date(pos.confirmed_trailing_exit_until).getTime() > Date.now() && pos.confirmed_trailing_exit_reason) {
      const reason = pos.confirmed_trailing_exit_reason;
      pos.confirmed_trailing_exit_reason = null;
      pos.confirmed_trailing_exit_until = null;
      save(state);
      return { action: "TRAILING_TP", reason, confirmed_recheck: true };
    }
    pos.confirmed_trailing_exit_reason = null;
    pos.confirmed_trailing_exit_until = null;
  }

  let changed = false;

  // Activate trailing TP once trigger threshold is reached
  if (mgmtConfig.trailingTakeProfit && !pos.trailing_active && (pos.peak_pnl_pct ?? 0) >= mgmtConfig.trailingTriggerPct) {
    pos.trailing_active = true;
    changed = true;
    log("state", `Position ${position_address} trailing TP activated (confirmed peak: ${pos.peak_pnl_pct}%)`);
  }

  // Update OOR state
  if (in_range === false && !pos.out_of_range_since) {
    pos.out_of_range_since = new Date().toISOString();
    changed = true;
    log("state", `Position ${position_address} marked out of range`);
  } else if (in_range === true && pos.out_of_range_since) {
    pos.out_of_range_since = null;
    changed = true;
    log("state", `Position ${position_address} back in range`);
  }

  // Phase 3A: Track cumulative in-range minutes for accurate paper PnL
  if (in_range === true) {
    // Increment by poll interval (default 3 sec = 0.05 min)
    const pollIntervalMin = 0.05; // 3 seconds default poll
    pos.cumulative_in_range_minutes = (pos.cumulative_in_range_minutes ?? 0) + pollIntervalMin;
    changed = true;
  }

  const currentFeePerTvl = Number(fee_per_tvl_24h);
  if (Number.isFinite(currentFeePerTvl)) {
    const peakFee = Number(pos.peak_fee_per_tvl_24h);
    if (!Number.isFinite(peakFee) || currentFeePerTvl > peakFee) {
      pos.peak_fee_per_tvl_24h = currentFeePerTvl;
      changed = true;
    }
  }

  const safetyConfig = exitLogicConfig?.safetyExit || {};
  const safetyEnabled = !!safetyConfig.enabled &&
    (!safetyConfig.conservativeModeOnly || !!safetyConfig.conservativeMode);
  if (!pnl_pct_suspicious && currentPnlPct != null) {
    const currentDrawdown = Number(currentPnlPct);
    const maxDrawdown = Number(pos.max_drawdown_pnl_pct);
    if (!Number.isFinite(maxDrawdown) || currentDrawdown < maxDrawdown) {
      pos.max_drawdown_pnl_pct = currentDrawdown;
      changed = true;
    }

    if (
      safetyEnabled &&
      !pos.safety_exit_active &&
      currentDrawdown <= Number(safetyConfig.maxDrawdownTriggerPct ?? -8)
    ) {
      pos.safety_exit_active = true;
      pos.safety_exit_take_profit_pct = Number(safetyConfig.newTakeProfitPct ?? 0);
      pos.safety_exit_triggered_at = new Date().toISOString();
      changed = true;
      log("state", `Safety Exit triggered: Max Drawdown ${currentDrawdown.toFixed(2)}% -> changing TP to ${pos.safety_exit_take_profit_pct}%`);
    }
  }

  if (changed) save(state);

  if (
    safetyEnabled &&
    pos.safety_exit_active &&
    !pnl_pct_suspicious &&
    currentPnlPct != null &&
    currentPnlPct >= Number(pos.safety_exit_take_profit_pct ?? safetyConfig.newTakeProfitPct ?? 0)
  ) {
    const drawdown = Number(pos.max_drawdown_pnl_pct ?? currentPnlPct);
    const target = Number(pos.safety_exit_take_profit_pct ?? safetyConfig.newTakeProfitPct ?? 0);
    return {
      action: "SAFETY_EXIT",
      reason: `Safety Exit: Max Drawdown ${drawdown.toFixed(2)}% -> TP ${target}%, current PnL ${currentPnlPct.toFixed(2)}%`,
    };
  }

  // ── Stop loss ──────────────────────────────────────────────────
  if (!pnl_pct_suspicious && currentPnlPct != null && stopLossPct != null && currentPnlPct <= stopLossPct) {
    return {
      action: "STOP_LOSS",
      reason: `${reboundPlan ? "Rebound " : ""}Stop loss: PnL ${currentPnlPct.toFixed(2)}% <= ${stopLossPct}%`,
    };
  }

  if (!pnl_pct_suspicious && currentPnlPct != null && takeProfitPct != null && reboundPlan && currentPnlPct >= takeProfitPct) {
    return {
      action: "TAKE_PROFIT",
      reason: `Rebound take profit: PnL ${currentPnlPct.toFixed(2)}% >= ${takeProfitPct}%`,
    };
  }

  if (reboundPlan && maxHoldMinutes != null && pos.deployed_at) {
    const ageMinutes = Math.floor((Date.now() - new Date(pos.deployed_at).getTime()) / 60000);
    if (ageMinutes >= maxHoldMinutes) {
      return {
        action: "TIME_EXIT",
        reason: `Rebound time exit: held ${ageMinutes}m >= ${maxHoldMinutes}m`,
      };
    }
  }

  // ── Trailing TP ────────────────────────────────────────────────
  if (!pnl_pct_suspicious && pos.trailing_active) {
    const dropFromPeak = pos.peak_pnl_pct - currentPnlPct;
    if (dropFromPeak >= mgmtConfig.trailingDropPct) {
      return {
        action: "TRAILING_TP",
        reason: `Trailing TP: peak ${pos.peak_pnl_pct.toFixed(2)}% → current ${currentPnlPct.toFixed(2)}% (dropped ${dropFromPeak.toFixed(2)}% >= ${mgmtConfig.trailingDropPct}%)`,
        needs_confirmation: true,
        peak_pnl_pct: pos.peak_pnl_pct,
        current_pnl_pct: currentPnlPct,
        drop_from_peak_pct: dropFromPeak,
      };
    }
  }

  // ── Out of range too long ──────────────────────────────────────
  const activeBin = Number(active_bin);
  const lowerBin = Number(lower_bin);
  const upperBin = Number(upper_bin);
  const minutesOORFromPosition = Number(minutes_out_of_range);
  const minutesOOR = Number.isFinite(minutesOORFromPosition)
    ? minutesOORFromPosition
    : pos.out_of_range_since
      ? Math.floor((Date.now() - new Date(pos.out_of_range_since).getTime()) / 60000)
      : 0;

  if (
    mgmtConfig.fastOorProfitExitEnabled &&
    !pnl_pct_suspicious &&
    Number.isFinite(activeBin) &&
    Number.isFinite(upperBin) &&
    activeBin > upperBin &&
    currentPnlPct != null &&
    currentPnlPct >= (mgmtConfig.fastOorProfitMinPnlPct ?? 0) &&
    minutesOOR >= (mgmtConfig.fastOorProfitWaitMinutes ?? mgmtConfig.outOfRangeWaitMinutes)
  ) {
    return {
      action: "FAST_OOR_PROFIT",
      reason: `Fast OOR profit exit: active bin ${activeBin} > upper ${upperBin}, PnL ${currentPnlPct.toFixed(2)}%, OOR ${minutesOOR}m`,
    };
  }

  if (
    mgmtConfig.dumpOorEmergencyEnabled &&
    !pnl_pct_suspicious &&
    Number.isFinite(activeBin) &&
    Number.isFinite(lowerBin) &&
    activeBin < lowerBin &&
    currentPnlPct != null &&
    currentPnlPct <= (mgmtConfig.dumpOorMaxLossPct ?? mgmtConfig.stopLossPct) &&
    minutesOOR >= (mgmtConfig.dumpOorWaitMinutes ?? 0)
  ) {
    return {
      action: "DUMP_OOR_EMERGENCY",
      reason: `Dump OOR emergency: active bin ${activeBin} < lower ${lowerBin}, PnL ${currentPnlPct.toFixed(2)}%, OOR ${minutesOOR}m`,
    };
  }

  if (pos.out_of_range_since) {
    if (minutesOOR >= mgmtConfig.outOfRangeWaitMinutes) {
      return {
        action: "OUT_OF_RANGE",
        reason: `Out of range for ${minutesOOR}m (limit: ${mgmtConfig.outOfRangeWaitMinutes}m)`,
      };
    }
  }

  // ── Low yield (only after position has had time to accumulate fees) ───
  const { age_minutes } = positionData;
  const peakFeePerTvl = Number(pos.peak_fee_per_tvl_24h);
  if (
    mgmtConfig.feeDecayExitEnabled &&
    Number.isFinite(currentFeePerTvl) &&
    Number.isFinite(peakFeePerTvl) &&
    peakFeePerTvl >= (mgmtConfig.feeDecayMinPeakFeePerTvl24h ?? mgmtConfig.minFeePerTvl24h ?? 0) &&
    currentFeePerTvl <= peakFeePerTvl * (1 - ((mgmtConfig.feeDecayDropPct ?? 50) / 100)) &&
    (age_minutes == null || age_minutes >= (mgmtConfig.feeDecayMinAgeMinutes ?? mgmtConfig.minAgeBeforeYieldCheck ?? 60))
  ) {
    return {
      action: "FEE_DECAY",
      reason: `Fee decay: fee/TVL ${currentFeePerTvl.toFixed(2)}% dropped from peak ${peakFeePerTvl.toFixed(2)}% by >= ${mgmtConfig.feeDecayDropPct ?? 50}%`,
    };
  }

  const minAgeForYieldCheck = mgmtConfig.minAgeBeforeYieldCheck ?? 60;
  if (
    fee_per_tvl_24h != null &&
    mgmtConfig.minFeePerTvl24h != null &&
    fee_per_tvl_24h < mgmtConfig.minFeePerTvl24h &&
    (age_minutes == null || age_minutes >= minAgeForYieldCheck)
  ) {
    return {
      action: "LOW_YIELD",
      reason: `Low yield: fee/TVL ${fee_per_tvl_24h.toFixed(2)}% < min ${mgmtConfig.minFeePerTvl24h}% (age: ${age_minutes ?? "?"}m)`,
    };
  }

  return null;
}

// ─── Briefing Tracking ─────────────────────────────────────────

/**
 * Get the date (YYYY-MM-DD UTC) when the last briefing was sent.
 */
export function getLastBriefingDate() {
  const state = load();
  return state._lastBriefingDate || null;
}

/**
 * Record that the briefing was sent today.
 */
export function setLastBriefingDate() {
  const state = load();
  state._lastBriefingDate = new Date().toISOString().slice(0, 10); // YYYY-MM-DD UTC
  save(state);
}

/**
 * Reconcile local state with actual on-chain positions.
 * Marks any local open positions as closed if they are not in the on-chain list.
 */
const SYNC_GRACE_MS = 5 * 60_000; // don't auto-close positions deployed < 5 min ago

export function syncOpenPositions(active_addresses) {
  const state = load();
  const activeSet = new Set(active_addresses);
  let changed = false;

  for (const posId in state.positions) {
    const pos = state.positions[posId];
    if (pos.closed || activeSet.has(posId)) continue;
    if (pos.paper) continue;

    // Grace period: newly deployed positions may not be indexed yet
    const deployedAt = pos.deployed_at ? new Date(pos.deployed_at).getTime() : 0;
    if (Date.now() - deployedAt < SYNC_GRACE_MS) {
      log("state", `Position ${posId} not on-chain yet — within grace period, skipping auto-close`);
      continue;
    }

    pos.closed = true;
    pos.closed_at = new Date().toISOString();
    pos.notes.push(`Auto-closed during state sync (not found on-chain)`);
    changed = true;
    log("state", `Position ${posId} auto-closed (missing from on-chain data)`);
  }

  if (changed) save(state);
}
