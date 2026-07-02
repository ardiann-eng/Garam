import fs from "fs";
import { log } from "./logger.js";
import { repoPath } from "./repo-root.js";

const USER_CONFIG_PATH = repoPath("user-config.json");

const TOKEN = process.env.TELEGRAM_BOT_TOKEN || null;
const BASE  = TOKEN ? `https://api.telegram.org/bot${TOKEN}` : null;
const ALLOWED_USER_IDS = new Set(
  String(process.env.TELEGRAM_ALLOWED_USER_IDS || "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
);

let chatId = null;
let _offset  = 0;
let _polling = false;
let _liveMessageDepth = 0;
const _deferredNotifications = [];
let _warnedMissingChatId = false;
let _warnedMissingAllowedUsers = false;
let _lastGuardNotifyAt = 0; // throttle daily-loss-guard notifications

function nonEmptyChatId(value) {
  if (value == null) return null;
  const trimmed = String(value).trim();
  return trimmed || null;
}

// ─── chatId persistence ──────────────────────────────────────────
function resolveChatId() {
  const fromEnv = nonEmptyChatId(process.env.TELEGRAM_CHAT_ID);
  let fromConfig = null;
  try {
    if (fs.existsSync(USER_CONFIG_PATH)) {
      const cfg = JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8"));
      fromConfig = nonEmptyChatId(cfg.telegramChatId);
    }
  } catch (error) {
    log("telegram_warn", `Invalid user-config.json; chatId not loaded: ${error.message}`);
  }
  // user-config wins when set; otherwise fall back to .env
  const resolved = fromConfig || fromEnv || null;
  return resolved != null ? String(resolved) : null;
}

function loadChatId() {
  chatId = resolveChatId();
}

function saveChatId(id) {
  try {
    let cfg = fs.existsSync(USER_CONFIG_PATH)
      ? JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8"))
      : {};
    cfg.telegramChatId = id;
    fs.writeFileSync(USER_CONFIG_PATH, JSON.stringify(cfg, null, 2));
  } catch (e) {
    log("telegram_error", `Failed to persist chatId: ${e.message}`);
  }
}

loadChatId();

function isAuthorizedIncomingMessage(msg) {
  const incomingChatId = String(msg.chat?.id || "");
  const senderUserId = msg.from?.id != null ? String(msg.from.id) : null;
  const chatType = msg.chat?.type || "unknown";

  if (!chatId) {
    if (!_warnedMissingChatId) {
      log("telegram_warn", "Ignoring inbound Telegram messages because TELEGRAM_CHAT_ID / user-config.telegramChatId is not configured. Auto-registration is disabled for safety.");
      _warnedMissingChatId = true;
    }
    return false;
  }

  if (incomingChatId !== String(chatId)) return false;

  if (chatType !== "private" && ALLOWED_USER_IDS.size === 0) {
    if (!_warnedMissingAllowedUsers) {
      log("telegram_warn", "Ignoring group Telegram messages because TELEGRAM_ALLOWED_USER_IDS is not configured. Set explicit allowed user IDs for command/control.");
      _warnedMissingAllowedUsers = true;
    }
    return false;
  }

  if (ALLOWED_USER_IDS.size > 0) {
    if (!senderUserId || !ALLOWED_USER_IDS.has(senderUserId)) return false;
  }

  return true;
}

// ─── Core send ───────────────────────────────────────────────────
export function isEnabled() {
  return !!TOKEN;
}

async function postTelegram(method, body) {
  if (!TOKEN || !chatId) return null;
  try {
    const res = await fetch(`${BASE}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, ...body }),
    });
    if (!res.ok) {
      const err = await res.text();
      if (res.status === 401) {
        log("telegram_error", `${method} 401 Unauthorized — check TELEGRAM_BOT_TOKEN in .env (invalid, revoked, or encrypted without .envrypt key)`);
      } else {
        log("telegram_error", `${method} ${res.status}: ${err.slice(0, 200)}`);
      }
      return null;
    }
    return await res.json();
  } catch (e) {
    log("telegram_error", `${method} failed: ${e.message}`);
    return null;
  }
}

async function postTelegramRaw(method, body) {
  if (!TOKEN) return null;
  try {
    const res = await fetch(`${BASE}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const err = await res.text();
      if (res.status === 401) {
        log("telegram_error", `${method} 401 Unauthorized — check TELEGRAM_BOT_TOKEN in .env (invalid, revoked, or encrypted without .envrypt key)`);
      } else {
        log("telegram_error", `${method} ${res.status}: ${err.slice(0, 200)}`);
      }
      return null;
    }
    return await res.json();
  } catch (e) {
    log("telegram_error", `${method} failed: ${e.message}`);
    return null;
  }
}

export async function sendMessage(text) {
  if (!TOKEN || !chatId) return;
  return postTelegram("sendMessage", { text: String(text).slice(0, 4096) });
}

export async function sendMessageWithButtons(text, inlineKeyboard) {
  if (!TOKEN || !chatId) return;
  return postTelegram("sendMessage", {
    text: markdownToHTML(text).slice(0, 4096),
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: inlineKeyboard },
  });
}

export async function sendHTML(html) {
  if (!TOKEN || !chatId) return;
  return postTelegram("sendMessage", { text: html.slice(0, 4096), parse_mode: "HTML" });
}

export function escapeHTML(str) {
  if (str == null) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function markdownToHTML(md) {
  if (!md) return "";
  let html = escapeHTML(md);
  html = html.replace(/```(?:[a-zA-Z0-9]+)?\n([\s\S]*?)\n```/g, '<pre><code>$1</code></pre>');
  html = html.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  html = html.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  html = html.replace(/\*([^*]+)\*/g, '<i>$1</i>');
  return html;
}

export async function sendMarkdown(md) {
  if (!TOKEN || !chatId) return;
  return postTelegram("sendMessage", { text: markdownToHTML(md).slice(0, 4096), parse_mode: "HTML" });
}

export async function editMessage(text, messageId) {
  if (!TOKEN || !chatId || !messageId) return null;
  return postTelegram("editMessageText", {
    message_id: messageId,
    text: String(text).slice(0, 4096),
  });
}

export async function editMessageWithButtons(text, messageId, inlineKeyboard) {
  if (!TOKEN || !chatId || !messageId) return null;
  return postTelegram("editMessageText", {
    message_id: messageId,
    text: markdownToHTML(text).slice(0, 4096),
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: inlineKeyboard },
  });
}

export async function answerCallbackQuery(callbackQueryId, text = "") {
  if (!TOKEN || !callbackQueryId) return null;
  return postTelegramRaw("answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    ...(text ? { text: String(text).slice(0, 200) } : {}),
  });
}

export function hasActiveLiveMessage() {
  return _liveMessageDepth > 0;
}

function deferNotification(fn) {
  _deferredNotifications.push(fn);
}

async function flushDeferredNotifications() {
  if (_liveMessageDepth > 0 || _deferredNotifications.length === 0) return;
  const pending = _deferredNotifications.splice(0, _deferredNotifications.length);
  for (const fn of pending) {
    try {
      await fn();
    } catch (error) {
      log("telegram_warn", `Deferred notification failed: ${error.message}`);
    }
  }
}

function createTypingIndicator() {
  if (!TOKEN || !chatId) {
    return { stop() {} };
  }

  let stopped = false;
  let timer = null;

  async function tick() {
    if (stopped) return;
    await postTelegram("sendChatAction", { action: "typing" });
    timer = setTimeout(() => {
      tick().catch(() => null);
    }, 4000);
  }

  tick().catch(() => null);

  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

function toolLabel(name) {
  const labels = {
    get_pool_memory: "Baca riwayat pool",
    get_token_info: "Cek kualitas token",
    get_token_narrative: "Baca narasi token",
    get_token_holders: "Cek sebaran holder",
    get_top_candidates: "Cari kandidat pool",
    get_pool_detail: "Cek detail pool",
    get_active_bin: "Cek harga aktif",
    deploy_position: "Buka posisi LP",
    close_position: "Tutup posisi LP",
    claim_fees: "Ambil fee",
    swap_token: "Tukar token",
    update_config: "Update konfigurasi",
    get_my_positions: "Cek posisi aktif",
    get_wallet_balance: "Cek saldo wallet",
    check_smart_wallets_on_pool: "Cek smart wallet",
    study_top_lpers: "Pelajari LP terbaik",
    get_top_lpers: "Cari LP terbaik",
    search_pools: "Cari pool",
    discover_pools: "Temukan pool",
  };
  return labels[name] || name.replace(/_/g, " ");
}

function summarizeToolResult(name, result) {
  if (!result) return "";
  if (result.error) return result.error;
  if (result.reason && result.blocked) return result.reason;
  switch (name) {
    case "deploy_position":
      return result.position ? `posisi ${String(result.position).slice(0, 8)}...` : "terkirim";
    case "close_position":
      return result.success ? "tertutup" : (result.reason || "gagal");
    case "claim_fees":
      return result.claimed_amount != null ? `claim ${result.claimed_amount}` : "selesai";
    case "update_config":
      return Object.keys(result.applied || {}).join(", ") || "diupdate";
    case "get_top_candidates":
      return `${result.candidates?.length ?? 0} kandidat`;
    case "get_my_positions":
      return `${result.total_positions ?? result.positions?.length ?? 0} posisi`;
    case "get_wallet_balance":
      return `${result.sol ?? "?"} SOL`;
    case "study_top_lpers":
    case "get_top_lpers":
      return `${result.lpers?.length ?? 0} LP`;
    default:
      return result.success === false ? "gagal" : "selesai";
  }
}

export async function createLiveMessage(title, intro = "Starting...") {
  if (!TOKEN || !chatId) return null;
  const typing = createTypingIndicator();

  const state = {
    title: markdownToHTML(title),
    intro: markdownToHTML(intro),
    toolLines: [],
    footer: "",
    messageId: null,
    flushTimer: null,
    flushPromise: null,
    flushRequested: false,
  };

  function render() {
    const sections = [state.title];
    if (state.intro) sections.push(state.intro);
    if (state.toolLines.length > 0) sections.push(state.toolLines.join("\n"));
    if (state.footer) sections.push(state.footer);
    return sections.join("\n\n").slice(0, 4096);
  }

  async function flushNow() {
    state.flushTimer = null;
    state.flushRequested = false;
    const text = render();
    if (!state.messageId) {
      const sent = await postTelegram("sendMessage", { text: text.slice(0, 4096), parse_mode: "HTML" });
      state.messageId = sent?.result?.message_id ?? null;
      return;
    }
    await postTelegram("editMessageText", {
      message_id: state.messageId,
      text: text.slice(0, 4096),
      parse_mode: "HTML",
    });
  }

  function scheduleFlush(delay = 300) {
    if (state.flushTimer) {
      state.flushRequested = true;
      return;
    }
    state.flushTimer = setTimeout(() => {
      state.flushPromise = flushNow().catch(() => null);
    }, delay);
  }

  async function upsertToolLine(name, icon, suffix = "") {
    const label = escapeHTML(toolLabel(name));
    const line = `${icon} <b>${label}</b>${suffix ? ` — ${escapeHTML(suffix)}` : ""}`;
    const idx = state.toolLines.findIndex((entry) => entry.includes(`<b>${label}</b>`));
    if (idx >= 0) state.toolLines[idx] = line;
    else state.toolLines.push(line);
    scheduleFlush();
  }

  _liveMessageDepth += 1;
  await flushNow();

  return {
    async toolStart(name) {
      await upsertToolLine(name, "⏳", "proses...");
    },
    async toolFinish(name, result, success) {
      const icon = success ? "✅" : "❌";
      const summary = summarizeToolResult(name, result);
      await upsertToolLine(name, icon, summary ? `${summary}` : "selesai");
    },
    async note(text) {
      state.intro = markdownToHTML(text);
      scheduleFlush();
    },
    async finalize(finalText) {
      if (state.flushTimer) {
        clearTimeout(state.flushTimer);
        state.flushTimer = null;
      }
      if (state.flushPromise) await state.flushPromise;
      state.footer = markdownToHTML(finalText);
      await flushNow();
      _liveMessageDepth = Math.max(0, _liveMessageDepth - 1);
      typing.stop();
      await flushDeferredNotifications();
    },
    async fail(errorText) {
      if (state.flushTimer) {
        clearTimeout(state.flushTimer);
        state.flushTimer = null;
      }
      if (state.flushPromise) await state.flushPromise;
      state.footer = `❌ <b>Gagal:</b> ${escapeHTML(errorText)}`;
      await flushNow();
      _liveMessageDepth = Math.max(0, _liveMessageDepth - 1);
      typing.stop();
      await flushDeferredNotifications();
    },
  };
}


// ─── Long polling ────────────────────────────────────────────────
async function poll(onMessage) {
  while (_polling) {
    try {
      const res = await fetch(
        `${BASE}/getUpdates?offset=${_offset}&timeout=30`,
        { signal: AbortSignal.timeout(35_000) }
      );
      if (!res.ok) { await sleep(5000); continue; }
      const data = await res.json();
      for (const update of data.result || []) {
        _offset = update.update_id + 1;
        const callback = update.callback_query;
        if (callback?.data && callback?.message) {
          const callbackMsg = {
            chat: callback.message.chat,
            from: callback.from,
            text: callback.data,
          };
          if (!isAuthorizedIncomingMessage(callbackMsg)) continue;
          await onMessage({
            ...callbackMsg,
            isCallback: true,
            callbackQueryId: callback.id,
            callbackData: callback.data,
            messageId: callback.message.message_id,
          });
          continue;
        }
        const msg = update.message;
        if (!msg?.text) continue;
        if (!isAuthorizedIncomingMessage(msg)) continue;
        await onMessage(msg);
      }
    } catch (e) {
      if (!e.message?.includes("aborted")) {
        log("telegram_error", `Poll error: ${e.message}`);
      }
      await sleep(5000);
    }
  }
}

const BOT_COMMANDS = [
  { command: "help",     description: "Show the clean command guide" },
  { command: "status",   description: "Dashboard: wallet, paper balance, positions" },
  { command: "pool",     description: "Position overview and pool radar" },
  { command: "screen",   description: "Refresh pool candidates" },
  { command: "deploy",   description: "Open candidate by index" },
  { command: "close",    description: "Close one position by index" },
  { command: "settings", description: "Button menu for common config" },
  { command: "briefing", description: "24h performance and screening report" },
  { command: "pause",    description: "Pause automatic cycles" },
  { command: "resume",   description: "Resume automatic cycles" },
];

async function registerCommands() {
  if (!BASE) return;
  try {
    await fetch(`${BASE}/setMyCommands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commands: BOT_COMMANDS }),
    });
    log("telegram", "Bot commands registered");
  } catch (e) {
    log("telegram_warn", `Failed to register bot commands: ${e.message}`);
  }
}

export function startPolling(onMessage) {
  if (!TOKEN) return;
  loadChatId();
  if (!chatId) {
    log("telegram_warn", "TELEGRAM_CHAT_ID not set in .env or user-config.telegramChatId — outbound notifications and inbound control disabled until configured.");
  }
  _polling = true;
  poll(onMessage); // fire-and-forget
  registerCommands();
  log("telegram", "Bot polling started");
}

export function stopPolling() {
  _polling = false;
}

// ─── Notification helpers ────────────────────────────────────────
async function sendGaramOpenNotification({
  pair,
  amountSol,
  position,
  tx,
  pool,
  binRange,
  rangeCoverage,
  paper = false,
  dryRun = false,
  tvl,
  volume,
  organic,
  holders,
  top10Pct,
  migrationAgeHours,
}) {
  const isDryRun = paper || dryRun || (!position && !tx);
  const mode = paper ? "PAPER" : isDryRun ? "DRY RUN" : "LIVE";
  const rangeText = binRange
    ? `${binRange.bins_below ?? "?"} bins ↓ / ${binRange.bins_above ?? 0} ↑`
    : rangeCoverage
      ? `${fmtPct(rangeCoverage.downside_pct)} ↓ / ${fmtPct(rangeCoverage.upside_pct)} ↑`
      : null;
  const txStatus = tx
    ? `On-chain tx <code>${shortCode(tx, 12)}</code>`
    : isDryRun
      ? "Paper ledger updated - no real tx"
      : "Tx pending";
  const lines = [
    "🟢 <b>GARAM AI AGENT</b>",
    "<b>LP POSITION OPENED</b>",
    "",
    `<code>${mode}</code> • <b>${escapeHTML(pair || "Pool")}</b>`,
    "Action: Open single-side SOL liquidity",
    `Size: <b>${fmtSol(amountSol)} SOL</b> • Strategy: Single Side SOL`,
  ];
  if (rangeText) lines.push(`Range: ${rangeText}`);

  const market = [
    tvl != null ? `TVL ${fmtUsdCompact(tvl)}` : null,
    volume != null ? `Vol ${fmtUsdCompact(volume)}` : null,
  ].filter(Boolean);
  if (market.length) lines.push("", "<b>Market</b>", market.join(" • "));

  const quality = [
    organic != null ? `Org ${fmtNumberCompact(organic)}` : null,
    holders != null ? `Holders ${fmtNumberCompact(holders)}` : null,
    top10Pct != null ? `Top10 ${fmtPct(top10Pct)}` : null,
  ].filter(Boolean);
  if (quality.length) lines.push("<b>Quality</b>", quality.join(" • "));
  if (migrationAgeHours != null) lines.push(`Age: Migration ${fmtHours(migrationAgeHours)}`);

  lines.push("");
  lines.push("<b>Execution</b>");
  lines.push(`Status: ${txStatus}`);
  if (position) lines.push(`Position: <code>${shortCode(position, paper ? 18 : 10)}</code>`);
  if (pool) lines.push(`Pool: <code>${shortCode(pool, 10)}</code>`);

  await sendHTML(lines.join("\n"));
}

export async function notifyDeploy({ pair, amountSol, position, tx, priceRange, rangeCoverage, binStep, baseFee, paper = false, dryRun = false, pool, binRange, tvl, volume, organic, holders, top10Pct, migrationAgeHours }) {
  return sendGaramOpenNotification({
    pair,
    amountSol,
    position,
    tx,
    pool,
    binRange,
    rangeCoverage,
    paper,
    dryRun,
    tvl,
    volume,
    organic,
    holders,
    top10Pct,
    migrationAgeHours,
  });
  if (hasActiveLiveMessage()) return;
  const isDryRun = paper || dryRun || (!position && !tx);
  const lines = [];
  lines.push(paper ? "PAPER <b>Paper Position Dibuka</b>" : isDryRun ? "SIM <b>Simulasi Deploy</b>" : "LIVE <b>Posisi Baru Dibuka</b>");
  lines.push("");
  lines.push(`📌 <b>Pasangan:</b> ${pair}`);
  lines.push(`💰 <b>Alokasi:</b> ${amountSol} SOL`);
  if (priceRange) {
    const pMin = priceRange.min < 0.0001 ? priceRange.min.toExponential(3) : priceRange.min.toFixed(6);
    const pMax = priceRange.max < 0.0001 ? priceRange.max.toExponential(3) : priceRange.max.toFixed(6);
    lines.push(`📊 <b>Rentang Harga:</b> ${pMin} → ${pMax}`);
  }
  if (rangeCoverage) {
    lines.push(`📈 <b>Cakupan Rentang:</b> ${fmtPct(rangeCoverage.downside_pct)} Downside • ${fmtPct(rangeCoverage.upside_pct)} Upside (Total Lebar: ${fmtPct(rangeCoverage.width_pct)})`);
  }
  if (binStep || baseFee) {
    lines.push(`⚙️ <b>Bin Step:</b> ${binStep ?? "?"} • <b>Fee:</b> ${baseFee != null ? baseFee + "%" : "?"}`);
  }
  if (position) lines.push(`🔗 <b>Posisi:</b> <code>${position.slice(0, 8)}...</code>`);
  if (tx) lines.push(`⛓️ <b>Transaksi:</b> <code>${tx.slice(0, 16)}...</code>`);
  if (isDryRun) lines.push("\n<i>Mode simulasi / paper trade - tidak ada transaksi real</i>");
  await sendHTML(lines.join("\n"));
}

export async function notifyClose({ pair, pnlUsd, pnlPct, cascade = false, leg = null, reason = null }) {
  if (hasActiveLiveMessage()) return;
  const sign = pnlUsd >= 0 ? "+" : "";
  const isDryRun = process.env.DRY_RUN === "true";
  const pnlText = `${sign}$${(pnlUsd ?? 0).toFixed(2)} (${sign}${(pnlPct ?? 0).toFixed(2)}%)`;

  if (cascade) {
    const lines = [
      "🔗 <b>GARAM AI · CASCADE CLOSE</b>",
      `Mode ${isDryRun ? "PAPER" : "LIVE"} — <b>${escapeHTML(pair)}</b>`,
      "",
      "<b>Ringkasan</b>",
      `• Leg: ${escapeHTML(leg || "sibling")} (dual-sided)`,
      "• Sebab: leg pasangan ditutup, grup ikut ditutup",
      `• PnL leg: ${pnlText}`,
    ];
    if (reason) lines.push(`• Detail: ${escapeHTML(String(reason).slice(0, 160))}`);
    await sendHTML(lines.join("\n"));
    return;
  }

  const pnlIcon = (pnlUsd ?? 0) >= 0 ? "💚" : "🔴";
  const headerEmoji = isDryRun ? "🟡" : "🔒";
  const label = isDryRun ? "Simulasi Tutup" : "Posisi Ditutup";
  const lines = [
    `${headerEmoji} <b>${label}</b>`,
    "",
    `📌 <b>Pasangan:</b> ${escapeHTML(pair)}`,
    `${pnlIcon} <b>PnL:</b> ${pnlText}`,
  ];
  if (reason) lines.push(`📝 <i>${escapeHTML(String(reason).slice(0, 120))}</i>`);
  if (isDryRun) lines.push("\n🛡️ <i>Mode simulasi — tidak ada transaksi real</i>");
  await sendHTML(lines.join("\n"));
}

export async function notifySwap({ inputSymbol, outputSymbol, amountIn, amountOut, tx, context = null }) {
  if (hasActiveLiveMessage()) return;
  const lines = ["🔄 <b>Token Diswap</b>"];
  if (context) lines.push(`<i>${escapeHTML(context)}</i>`);
  lines.push(
    "",
    `📥 <b>Masuk:</b> ${amountIn ?? "?"} ${escapeHTML(inputSymbol || "?")}`,
    `📤 <b>Keluar:</b> ${amountOut ?? "?"} ${escapeHTML(outputSymbol || "?")}`,
  );
  if (tx) lines.push(`⛓️ <b>Transaksi:</b> <code>${shortCode(tx, 16)}</code>`);
  await sendHTML(lines.join("\n"));
}

export async function notifyOutOfRange({ pair, minutesOOR }) {
  if (hasActiveLiveMessage()) return;
  await sendHTML(
    `⚠️ <b>Posisi Di Luar Range</b>\n\n` +
    `📌 <b>Pasangan:</b> ${pair}\n` +
    `⏱️ <b>Durasi OOR:</b> ${minutesOOR} menit`
  );
}

// ─── Fee claim report ────────────────────────────────────────────
export async function notifyClaim({ pair, amountUsd, tx, position, pool, paper = false, dryRun = false }) {
  if (hasActiveLiveMessage()) return;
  const isSim = paper || dryRun || process.env.DRY_RUN === "true";
  const usd = Number(amountUsd);
  const lines = [
    "💰 <b>GARAM AI · CLAIM FEE</b>",
    `Mode ${isSim ? "PAPER" : "LIVE"} — <b>${escapeHTML(pair || "Pool")}</b>`,
    "",
    "<b>Ringkasan</b>",
    "• Status: fee berhasil di-claim",
    `• Nilai fee: ${Number.isFinite(usd) && usd > 0 ? `~$${usd.toFixed(2)}` : "dihitung on-chain"}`,
  ];
  if (position) lines.push(`• Posisi: <code>${shortCode(position, 12)}</code>`);
  if (pool) lines.push(`• Pool: <code>${shortCode(pool, 12)}</code>`);
  lines.push(`• Eksekusi: ${tx ? `tx <code>${shortCode(tx, 14)}</code>` : isSim ? "paper ledger (tanpa tx real)" : "tx pending"}`);
  await sendHTML(lines.join("\n"));
}

// ─── Fast scanner momentum + outcome report ──────────────────────
function fastMetricLine(current, baseline, ratio, delta, { usd = false, decimals = 0 } = {}) {
  const fmt = usd ? fmtUsdCompact : fmtNumberCompact;
  const parts = [];
  if (Number.isFinite(Number(baseline))) parts.push(`baseline ${fmt(baseline)}`);
  if (Number.isFinite(Number(ratio))) parts.push(`${Number(ratio).toFixed(1)}x`);
  if (Number.isFinite(Number(delta))) parts.push(`${delta >= 0 ? "+" : ""}${usd ? fmtUsdCompact(delta) : fmtNumberCompact(delta)}`);
  const cur = current != null ? fmt(current) : "?";
  return parts.length ? `${cur} (${parts.join(" · ")})` : cur;
}

export async function notifyFastScanner({ pair, mode = "PAPER", pool, signals = [], metrics = {}, candidate = {}, status, reason, amountSol, binsBelow, strategy, dualSided = false }) {
  const lines = [
    "🛰️ <b>GARAM AI · FAST SCANNER</b>",
    `Mode ${escapeHTML(mode)} — <b>${escapeHTML(pair || "Pool")}</b>${dualSided ? " · dual-sided" : ""}`,
    "",
    "<b>Momentum (window 5m)</b>",
  ];
  if (signals?.length) lines.push(`• Sinyal: ${escapeHTML(signals.join(", "))}`);
  if (metrics?.volume5mUsd != null) {
    lines.push(`• Volume: ${fastMetricLine(metrics.volume5mUsd, metrics.volumeBaselineUsd, metrics.volumeRatio, metrics.volumeDeltaUsd, { usd: true })}`);
  }
  if (metrics?.swapCount != null) {
    lines.push(`• Swaps: ${fastMetricLine(metrics.swapCount, metrics.swapBaseline, metrics.swapRatio, metrics.swapDelta)}`);
  }
  if (Number.isFinite(Number(metrics?.priceChangePct))) lines.push(`• Harga: ${fmtPct(metrics.priceChangePct)}`);
  const flow = [];
  if (metrics?.buyVolumeUsd != null && metrics?.sellVolumeUsd != null) flow.push(`buy ${fmtUsdCompact(metrics.buyVolumeUsd)} / sell ${fmtUsdCompact(metrics.sellVolumeUsd)}`);
  if (metrics?.buyCount != null && metrics?.sellCount != null) flow.push(`${fmtNumberCompact(metrics.buyCount)}b / ${fmtNumberCompact(metrics.sellCount)}s`);
  if (flow.length) lines.push(`• Order flow: ${flow.join(" · ")}`);

  const q1 = [];
  if (candidate?.tvl != null) q1.push(`TVL ${fmtUsdCompact(candidate.tvl)}`);
  if (candidate?.mcap != null) q1.push(`MCap ${fmtUsdCompact(candidate.mcap)}`);
  if (candidate?.holders != null) q1.push(`Holders ${fmtNumberCompact(candidate.holders)}`);
  const q2 = [];
  if (candidate?.organic_score != null) q2.push(`Organic ${fmtNumberCompact(candidate.organic_score)}`);
  if (candidate?.bin_step != null) q2.push(`Bin ${candidate.bin_step}`);
  if (candidate?.base_fee != null) q2.push(`Fee ${candidate.base_fee}%`);
  if (candidate?.volatility != null) q2.push(`Vol ${Number(candidate.volatility).toFixed(2)}`);
  if (q1.length || q2.length) {
    lines.push("", "<b>Kualitas pool</b>");
    if (q1.length) lines.push(`• ${q1.join(" · ")}`);
    if (q2.length) lines.push(`• ${q2.join(" · ")}`);
  }

  lines.push("");
  if (status === "deployed") {
    lines.push("<b>Aksi — DEPLOY</b>");
    lines.push(`• Alokasi: ${fmtSol(amountSol)} SOL${binsBelow != null ? ` · ${binsBelow} bins ↓` : ""}`);
    lines.push(`• Strategi: ${escapeHTML(strategy || (dualSided ? "bid_ask + spot" : "bid_ask"))}${dualSided ? " (60/40)" : ""}`);
    if (pool) lines.push(`• Pool: <code>${shortCode(pool, 12)}</code>`);
  } else if (status === "blocked") {
    lines.push("<b>Aksi — DITOLAK SAFETY GATE</b>");
    if (reason) lines.push(`• Alasan: ${escapeHTML(String(reason).slice(0, 180))}`);
    if (pool) lines.push(`• Pool: <code>${shortCode(pool, 12)}</code>`);
  } else {
    lines.push("<b>Aksi — SKIP</b>");
    if (reason) lines.push(`• Alasan: ${escapeHTML(String(reason).slice(0, 160))}`);
  }
  await sendHTML(lines.join("\n"));
}

// ─── Daily loss guard tripped (throttled 60m) ────────────────────
export async function notifyDailyLossGuard({ lossPct, limitPct, closes, hours }) {
  if (hasActiveLiveMessage()) return;
  const now = Date.now();
  if (now - _lastGuardNotifyAt < 60 * 60 * 1000) return;
  _lastGuardNotifyAt = now;
  const lines = [
    "🛡️ <b>GARAM AI · LOSS GUARD</b>",
    "",
    "<b>Status</b>",
    "• Deploy dibekukan sementara (proteksi modal)",
    "",
    "<b>Detail</b>",
    `• Akumulasi loss ${hours ?? 24}j: <b>${fmtPct(lossPct)}</b>`,
    `• Batas guard: ${fmtPct(-Math.abs(Number(limitPct) || 0))}`,
    `• Sampel: ${closes ?? "?"} posisi tertutup dalam ${hours ?? 24} jam`,
    "• Auto-resume saat akumulasi loss kembali di atas batas",
  ];
  await sendHTML(lines.join("\n"));
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function fmtPct(value) {
  const n = Number(value);
  return Number.isFinite(n) ? `${n.toFixed(2)}%` : "?";
}

function fmtSol(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(2).replace(/\.00$/, "") : "?";
}

function fmtNumberCompact(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "?";
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}m`;
  if (Math.abs(n) >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return n.toFixed(Number.isInteger(n) ? 0 : 1);
}

function fmtUsdCompact(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "$?";
  return `$${fmtNumberCompact(n)}`;
}

function fmtHours(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "?";
  return `${n.toFixed(1).replace(/\.0$/, "")}h`;
}

function shortCode(value, keep = 10) {
  const s = String(value || "");
  if (s.length <= keep + 3) return s;
  return `${s.slice(0, keep)}...`;
}
