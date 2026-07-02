import {
  Connection,
  Keypair,
  PublicKey,
  SystemInstruction,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  VersionedTransaction,
  ComputeBudgetProgram,
} from "@solana/web3.js";
import BN from "bn.js";
import bs58 from "bs58";
import { config, computeDeployAmount, MIN_SAFE_BINS_BELOW } from "../config.js";
import { log } from "../logger.js";
import {
  trackPosition,
  markOutOfRange,
  markInRange,
  recordClaim,
  recordClose,
  getTrackedPosition,
  getOpenPaperPositions,
  getPaperWalletSummary,
  debitPaperWallet,
  creditPaperWallet,
  minutesOutOfRange,
  syncOpenPositions,
  getDualGroupPositions,
  getDualGroupSiblings,
} from "../state.js";
import { recordPerformance } from "../lessons.js";
import { isBaseMintOnCooldown, isPoolOnCooldown } from "../pool-memory.js";
import { getWalletBalances, swapToken, normalizeMint } from "./wallet.js";
import { appendDecision } from "../decision-log.js";
import { agentMeridianJson, getAgentIdForRequests, getAgentMeridianHeaders } from "./agent-meridian.js";
import { getAndClearStagedSignals } from "../signal-tracker.js";
import { computePositions, fetchDlmmPnlForPool } from "./pnl.js";

// ─── Lazy SDK loader ───────────────────────────────────────────
// @meteora-ag/dlmm → @coral-xyz/anchor uses CJS directory imports
// that break in ESM on Node 24. Dynamic import defers loading until
// an actual on-chain call is needed (never triggered in dry-run).
let _DLMM = null;
let _StrategyType = null;
let _getBinIdFromPrice = null;
let _getPriceOfBinByBinId = null;
let _getBinArrayKeysCoverage = null;
let _getBinArrayIndexesCoverage = null;
let _deriveBinArrayBitmapExtension = null;
let _isOverflowDefaultBinArrayBitmap = null;
let _BIN_ARRAY_FEE = null;
let _BIN_ARRAY_BITMAP_FEE = null;

async function getDLMM() {
  if (!_DLMM) {
    const mod = await import("@meteora-ag/dlmm");
    _DLMM = mod.default;
    _StrategyType = mod.StrategyType;
    _getBinIdFromPrice = mod.default?.getBinIdFromPrice;
    _getPriceOfBinByBinId = mod.getPriceOfBinByBinId;
    _getBinArrayKeysCoverage = mod.getBinArrayKeysCoverage;
    _getBinArrayIndexesCoverage = mod.getBinArrayIndexesCoverage;
    _deriveBinArrayBitmapExtension = mod.deriveBinArrayBitmapExtension;
    _isOverflowDefaultBinArrayBitmap = mod.isOverflowDefaultBinArrayBitmap;
    _BIN_ARRAY_FEE = mod.BIN_ARRAY_FEE;
    _BIN_ARRAY_BITMAP_FEE = mod.BIN_ARRAY_BITMAP_FEE;
  }
  return {
    DLMM: _DLMM,
    StrategyType: _StrategyType,
    getBinIdFromPrice: _getBinIdFromPrice,
    getPriceOfBinByBinId: _getPriceOfBinByBinId,
    getBinArrayKeysCoverage: _getBinArrayKeysCoverage,
    getBinArrayIndexesCoverage: _getBinArrayIndexesCoverage,
    deriveBinArrayBitmapExtension: _deriveBinArrayBitmapExtension,
    isOverflowDefaultBinArrayBitmap: _isOverflowDefaultBinArrayBitmap,
    BIN_ARRAY_FEE: _BIN_ARRAY_FEE,
    BIN_ARRAY_BITMAP_FEE: _BIN_ARRAY_BITMAP_FEE,
  };
}

// ─── Lazy wallet/connection init ──────────────────────────────
// Avoids crashing on import when WALLET_PRIVATE_KEY is not yet set
// (e.g. during screening-only tests).
let _connection = null;
let _wallet = null;

function getConnection() {
  if (!_connection) {
    _connection = new Connection(process.env.RPC_URL, "confirmed");
  }
  return _connection;
}

function getWallet() {
  if (!_wallet) {
    if (!process.env.WALLET_PRIVATE_KEY) {
      throw new Error("WALLET_PRIVATE_KEY not set");
    }
    _wallet = Keypair.fromSecretKey(bs58.decode(process.env.WALLET_PRIVATE_KEY));
    log("init", `Wallet: ${_wallet.publicKey.toString()}`);
  }
  return _wallet;
}

function shouldUseLpAgentRelay() {
  return !!config.api.lpAgentRelayEnabled;
}

function shouldUseLpAgentRelayForDeploy() {
  // Zap-in relay is intentionally disabled; deploys use the local Meteora SDK path.
  return false;
}

function signSerializedTransaction(serialized, wallet) {
  const bytes = Buffer.from(serialized, "base64");
  try {
    const versioned = VersionedTransaction.deserialize(bytes);
    versioned.sign([wallet]);
    return Buffer.from(versioned.serialize()).toString("base64");
  } catch {
    const legacy = Transaction.from(bytes);
    legacy.partialSign(wallet);
    return legacy
      .serialize({ requireAllSignatures: false, verifySignatures: false })
      .toString("base64");
  }
}

function deserializeSignedTransaction(signedBase64) {
  const bytes = Buffer.from(signedBase64, "base64");
  try {
    return VersionedTransaction.deserialize(bytes);
  } catch {
    return Transaction.from(bytes);
  }
}

function getStaticAccountKeyStrings(tx) {
  if (tx instanceof VersionedTransaction) {
    return tx.message.staticAccountKeys.map((key) => key.toString());
  }
  return tx.compileMessage().accountKeys.map((key) => key.toString());
}

function getTransactionInstructions(tx) {
  if (!(tx instanceof VersionedTransaction)) return tx.instructions;

  const keys = tx.message.staticAccountKeys;
  return tx.message.compiledInstructions
    .map((ix) => {
      const programId = keys[ix.programIdIndex];
      if (!programId) return null;
      const indexes = ix.accountKeyIndexes || ix.accounts || [];
      const accounts = indexes
        .map((accountIndex) => keys[accountIndex])
        .filter(Boolean);
      return new TransactionInstruction({
        programId,
        keys: accounts.map((pubkey) => ({ pubkey, isSigner: false, isWritable: false })),
        data: Buffer.from(ix.data),
      });
    })
    .filter(Boolean);
}

function assertNoUnsafeSystemTransfer(tx, wallet, allowedDestinations = []) {
  const owner = wallet.publicKey.toString();
  const allowed = new Set(allowedDestinations.filter(Boolean).map(String));

  for (const ix of getTransactionInstructions(tx)) {
    if (!ix.programId.equals(SystemProgram.programId)) continue;

    let type = null;
    try {
      type = SystemInstruction.decodeInstructionType(ix);
    } catch {
      continue;
    }
    if (type !== "Transfer" && type !== "TransferWithSeed") continue;

    const decoded = type === "Transfer"
      ? SystemInstruction.decodeTransfer(ix)
      : SystemInstruction.decodeTransferWithSeed(ix);
    const source = decoded.fromPubkey?.toString();
    const destination = decoded.toPubkey?.toString();
    if (source === owner && !allowed.has(destination)) {
      throw new Error(
        `Relay transaction contains direct SOL transfer from owner to ${destination?.slice(0, 8) || "unknown"}.`,
      );
    }
  }
}

function signSerializedTransactions(serializedTxs, wallet) {
  return (serializedTxs || [])
    .filter((entry) => typeof entry === "string" && entry.length > 0)
    .map((entry) => signSerializedTransaction(entry, wallet));
}

async function signAndSimulateRelayTransactions(serializedTxs, wallet, {
  label,
  allowedDebitMints = [],
  allowedSystemTransferDestinations = [],
  maxSolLoss = 0.05,
  requiredStaticAccounts = [],
} = {}) {
  const signed = [];
  const owner = wallet.publicKey.toString();
  const allowedMints = new Set(allowedDebitMints.filter(Boolean).map(String));
  const maxLamportLoss = Math.floor(Number(maxSolLoss) * 1e9);

  for (const [index, serialized] of (serializedTxs || []).entries()) {
    if (typeof serialized !== "string" || serialized.length === 0) continue;

    const signedBase64 = signSerializedTransaction(serialized, wallet);
    const tx = deserializeSignedTransaction(signedBase64);
    assertNoUnsafeSystemTransfer(tx, wallet, allowedSystemTransferDestinations);
    const staticKeys = getStaticAccountKeyStrings(tx);
    for (const account of requiredStaticAccounts.filter(Boolean)) {
      if (!staticKeys.includes(String(account))) {
        throw new Error(`Relay ${label || "transaction"} ${index + 1} missing required account ${String(account).slice(0, 8)}.`);
      }
    }

    const ownerIndex = staticKeys.indexOf(owner);
    const simulation = await getConnection().simulateTransaction(tx, {
      sigVerify: false,
      replaceRecentBlockhash: false,
    });
    const value = simulation.value;
    if (value.err) {
      throw new Error(`Relay ${label || "transaction"} ${index + 1} simulation failed: ${JSON.stringify(value.err)}`);
    }

    if (ownerIndex >= 0 && value.preBalances?.[ownerIndex] != null && value.postBalances?.[ownerIndex] != null) {
      const lamportDelta = value.postBalances[ownerIndex] - value.preBalances[ownerIndex];
      if (lamportDelta < -maxLamportLoss) {
        throw new Error(
          `Relay ${label || "transaction"} ${index + 1} would debit ${(Math.abs(lamportDelta) / 1e9).toFixed(6)} SOL from owner.`,
        );
      }
    }

    const preByMint = new Map();
    for (const balance of value.preTokenBalances || []) {
      if (balance.owner !== owner) continue;
      preByMint.set(balance.mint, BigInt(balance.uiTokenAmount?.amount || "0"));
    }
    for (const balance of value.postTokenBalances || []) {
      if (balance.owner !== owner) continue;
      const preAmount = preByMint.get(balance.mint) ?? 0n;
      const postAmount = BigInt(balance.uiTokenAmount?.amount || "0");
      if (postAmount < preAmount && !allowedMints.has(balance.mint)) {
        throw new Error(
          `Relay ${label || "transaction"} ${index + 1} would debit unrelated token mint ${balance.mint}.`,
        );
      }
      preByMint.delete(balance.mint);
    }
    for (const [mint, preAmount] of preByMint) {
      if (preAmount > 0n && !allowedMints.has(mint)) {
        throw new Error(`Relay ${label || "transaction"} ${index + 1} would close/debit unrelated token mint ${mint}.`);
      }
    }

    signed.push(signedBase64);
  }

  return signed;
}

function normalizeExecutionSignatures(result) {
  const signatures = [];
  const seen = new Set();
  for (const value of []
    .concat(result?.signatures || [])
    .concat(result?.result?.txHashes || [])
    .concat(result?.result?.signatures || [])
    .concat(result?.result?.signature ? [result.result.signature] : [])) {
    if (typeof value !== "string" || !value) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    signatures.push(value);
  }
  return signatures;
}

const METEORA_INIT_BIN_ARRAY_DISCRIMINATOR = Buffer.from([35, 86, 19, 185, 78, 212, 75, 211]).toString("hex");
const METEORA_INIT_BITMAP_EXTENSION_DISCRIMINATOR = Buffer.from([47, 157, 226, 180, 12, 240, 33, 71]).toString("hex");

function getDlmmProgramId() {
  return new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
}

function formatSolFee(value) {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? number.toFixed(8).replace(/0+$/, "").replace(/\.$/, "") : "unknown";
}

async function assertRangeDoesNotRequireBinArrayInitialization(pool, minBinId, maxBinId) {
  const {
    getBinArrayKeysCoverage,
    getBinArrayIndexesCoverage,
    deriveBinArrayBitmapExtension,
    isOverflowDefaultBinArrayBitmap,
    BIN_ARRAY_FEE,
    BIN_ARRAY_BITMAP_FEE,
  } = await getDLMM();

  if (!getBinArrayKeysCoverage || !getBinArrayIndexesCoverage) {
    throw new Error("Cannot verify Meteora bin-array initialization risk; refusing deploy.");
  }

  const programId = getDlmmProgramId();
  const poolPubkey = new PublicKey(pool.pubkey?.toString?.() || pool.lbPair?.publicKey?.toString?.() || pool.lbPair?.pubkey?.toString?.());
  const lower = new BN(Math.min(minBinId, maxBinId));
  const upper = new BN(Math.max(minBinId, maxBinId));
  const indexes = getBinArrayIndexesCoverage(lower, upper);
  const keys = getBinArrayKeysCoverage(lower, upper, poolPubkey, programId);
  const accounts = await getConnection().getMultipleAccountsInfo(keys, "confirmed");
  const missing = accounts
    .map((account, index) => account ? null : {
      index: indexes[index]?.toString?.() ?? String(index),
      address: keys[index].toString(),
    })
    .filter(Boolean);

  if (missing.length > 0) {
    const totalFee = missing.length * Number(BIN_ARRAY_FEE ?? 0.07143744);
    const sample = missing.slice(0, 3).map((entry) => `${entry.index}:${entry.address.slice(0, 8)}`).join(", ");
    throw new Error(
      `Deploy skipped: selected range requires ${missing.length} missing Meteora bin-array initialization(s) ` +
      `(~${formatSolFee(totalFee)} SOL non-refundable pool rent; ${formatSolFee(BIN_ARRAY_FEE ?? 0.07143744)} SOL each). ` +
      `Missing indexes: ${sample}${missing.length > 3 ? ", ..." : ""}. Pick an already-initialized range/pool.`,
    );
  }

  if (deriveBinArrayBitmapExtension && isOverflowDefaultBinArrayBitmap) {
    const needsBitmapExtension = indexes.some((index) => isOverflowDefaultBinArrayBitmap(index));
    if (needsBitmapExtension) {
      const [bitmapExtension] = deriveBinArrayBitmapExtension(poolPubkey, programId);
      const account = await getConnection().getAccountInfo(bitmapExtension, "confirmed");
      if (!account) {
        throw new Error(
          `Deploy skipped: selected range requires Meteora bin-array bitmap extension initialization ` +
          `(~${formatSolFee(BIN_ARRAY_BITMAP_FEE ?? 0.01180416)} SOL non-refundable pool rent). Pick a closer initialized range/pool.`,
        );
      }
    }
  }
}

function assertNoInitializeBinArrayInstructions(serializedTxs) {
  const offenders = [];
  for (const serialized of serializedTxs || []) {
    if (typeof serialized !== "string" || serialized.length === 0) continue;
    for (const discriminator of getDlmmInstructionDiscriminators(serialized)) {
      if (discriminator === METEORA_INIT_BIN_ARRAY_DISCRIMINATOR) {
        offenders.push("initializeBinArray");
      } else if (discriminator === METEORA_INIT_BITMAP_EXTENSION_DISCRIMINATOR) {
        offenders.push("initializeBinArrayBitmapExtension");
      }
    }
  }
  if (offenders.length > 0) {
    throw new Error(
      `Deploy skipped: generated transaction includes Meteora ${[...new Set(offenders)].join(" / ")} ` +
      "instruction(s), which would charge non-refundable pool initialization rent.",
    );
  }
}

function getDlmmInstructionDiscriminators(serialized) {
  const bytes = Buffer.from(serialized, "base64");
  const dlmmProgramId = getDlmmProgramId().toString();
  try {
    const versioned = VersionedTransaction.deserialize(bytes);
    return versioned.message.compiledInstructions
      .map((ix) => {
        const programId = versioned.message.staticAccountKeys[ix.programIdIndex]?.toString();
        if (programId !== dlmmProgramId) return null;
        return Buffer.from(ix.data || []).subarray(0, 8).toString("hex");
      })
      .filter(Boolean);
  } catch {
    const legacy = Transaction.from(bytes);
    return legacy.instructions
      .map((ix) => ix.programId.toString() === dlmmProgramId ? Buffer.from(ix.data || []).subarray(0, 8).toString("hex") : null)
      .filter(Boolean);
  }
}

// ─── Pool Cache ────────────────────────────────────────────────
const poolCache = new Map();
const poolMetadataCache = new Map();

async function getPool(poolAddress) {
  const key = poolAddress.toString();
  if (!poolCache.has(key)) {
    const { DLMM } = await getDLMM();
    const pool = await DLMM.create(getConnection(), new PublicKey(poolAddress));
    poolCache.set(key, pool);
  }
  return poolCache.get(key);
}

setInterval(() => poolCache.clear(), 5 * 60 * 1000);
setInterval(() => poolMetadataCache.clear(), 15 * 60 * 1000);

async function getPoolMetadata(poolAddress) {
  const key = String(poolAddress);
  if (poolMetadataCache.has(key)) {
    return poolMetadataCache.get(key);
  }

  try {
    const res = await fetch(`https://dlmm.datapi.meteora.ag/pools/${key}`);
    if (!res.ok) {
      throw new Error(`Pool metadata API ${res.status}`);
    }

    const data = await res.json();
    const tokenX = data?.token_x?.symbol || null;
    const tokenY = data?.token_y?.symbol || null;
    const pair = data?.name || (tokenX && tokenY ? `${tokenX}-${tokenY}` : null);
    const meta = {
      address: data?.address || key,
      name: pair,
      token_x_symbol: tokenX,
      token_y_symbol: tokenY,
    };
    poolMetadataCache.set(key, meta);
    return meta;
  } catch (error) {
    log("pool_meta_warn", `Pool metadata lookup failed for ${key.slice(0, 8)}: ${error.message}`);
    const fallback = { address: key, name: null, token_x_symbol: null, token_y_symbol: null };
    poolMetadataCache.set(key, fallback);
    return fallback;
  }
}

function isPaperTradingEnabled() {
  return process.env.DRY_RUN === "true" && config.paper?.enabled !== false;
}

function makePaperPositionAddress(poolAddress) {
  return `paper_${Date.now()}_${String(poolAddress).slice(0, 8)}`;
}

async function estimateInitialUsd(amountSol) {
  const wallet = await getWalletBalances().catch(() => null);
  const solPrice = Number(wallet?.sol_price || 0);
  return solPrice > 0 ? amountSol * solPrice : amountSol;
}

async function resolvePaperInitialUsd(initialValueUsd, amountSol, label = "deploy") {
  const estimated = await estimateInitialUsd(amountSol);
  const provided = Number(initialValueUsd);
  if (!Number.isFinite(provided) || provided <= 0) return estimated;

  const solAmount = Math.max(0, Number(amountSol) || 0);
  const estimateLooksUsd = Number.isFinite(estimated) && estimated > solAmount * 10;
  const maxReasonable = estimateLooksUsd
    ? estimated * 5
    : Math.max(estimated * 5, solAmount * 1000, 1);

  if (provided > maxReasonable) {
    log(
      "paper_warn",
      `Ignoring suspicious initial_value_usd=${provided} for ${label}; estimated position value=${estimated}. Use entry_tvl for pool TVL metadata.`,
    );
    return estimated;
  }

  return provided;
}

async function buildPaperPositionView(tracked) {
  const { getPriceOfBinByBinId } = await getDLMM();
  const pool = await getPool(tracked.pool);
  const activeBin = await pool.getActiveBin();
  const binStep = tracked.bin_step || pool.lbPair.binStep;
  const currentPrice = Number(getPriceOfBinByBinId(activeBin.binId, binStep).toString());
  const entryPrice = Number(tracked.paper_entry_price || tracked.entry_price || currentPrice);
  const lowerBin = tracked.bin_range?.min ?? null;
  const upperBin = tracked.bin_range?.max ?? null;
  const entryActiveBin = tracked.paper_entry_active_bin ?? tracked.active_bin_at_deploy ?? activeBin.binId;
  const binsBelow = Math.max(1, Number(tracked.bin_range?.bins_below ?? entryActiveBin - lowerBin ?? 1));
  const inRange = lowerBin != null && upperBin != null
    ? activeBin.binId >= lowerBin && activeBin.binId <= upperBin
    : true;

  const initialUsd = Number(tracked.initial_value_usd || 0);
  const downsideBinsMoved = Math.max(0, entryActiveBin - activeBin.binId);
  const exposure = Math.min(1, downsideBinsMoved / binsBelow);
  const rawPriceChangePct = entryPrice > 0 ? ((currentPrice - entryPrice) / entryPrice) * 100 : 0;
  const pricePnlPct = rawPriceChangePct < 0 ? rawPriceChangePct * exposure : 0;
  const ageMinutes = tracked.deployed_at
    ? Math.floor((Date.now() - new Date(tracked.deployed_at).getTime()) / 60000)
    : null;
  const feeRatio = Math.max(0, Number(tracked.initial_fee_tvl_24h ?? tracked.fee_tvl_ratio ?? 0));
  // Phase 3B: Use cumulative in-range minutes for accurate fee estimation
  const inRangeMinutes = tracked.cumulative_in_range_minutes ?? ageMinutes ?? 0;
  const estimatedFeesUsd = initialUsd * feeRatio * (inRangeMinutes / 1440);
  const pricePnlUsd = initialUsd * (pricePnlPct / 100);
  const pnlUsd = pricePnlUsd + estimatedFeesUsd;
  const pnlPct = initialUsd > 0 ? (pnlUsd / initialUsd) * 100 : 0;
  const totalValueUsd = Math.max(0, initialUsd + pricePnlUsd + estimatedFeesUsd);

  return {
    position: tracked.position,
    pool: tracked.pool,
    pair: tracked.pool_name || tracked.pool,
    base_mint: tracked.base_mint || null,
    lower_bin: lowerBin,
    upper_bin: upperBin,
    active_bin: activeBin.binId,
    in_range: inRange,
    unclaimed_fees_usd: roundNum(estimatedFeesUsd, 4),
    total_value_usd: roundNum(totalValueUsd, 4),
    total_value_true_usd: roundNum(totalValueUsd, 4),
    collected_fees_usd: tracked.total_fees_claimed_usd || 0,
    collected_fees_true_usd: tracked.total_fees_claimed_usd || 0,
    pnl_usd: roundNum(pnlUsd, 4),
    pnl_true_usd: roundNum(pnlUsd, 4),
    pnl_pct: roundNum(pnlPct, 2),
    pnl_pct_derived: roundNum(pnlPct, 2),
    pnl_pct_diff: 0,
    pnl_pct_suspicious: false,
    unclaimed_fees_true_usd: roundNum(estimatedFeesUsd, 4),
    fee_per_tvl_24h: roundNum(feeRatio * 100, 2),
    age_minutes: ageMinutes,
    minutes_out_of_range: minutesOutOfRange(tracked.position),
    instruction: tracked.instruction ?? null,
    paper: true,
    source: "paper",
    paper_entry_price: entryPrice,
    paper_current_price: currentPrice,
    paper_price_pnl_usd: roundNum(pricePnlUsd, 4),
    paper_estimated_fees_usd: roundNum(estimatedFeesUsd, 4),
  };
}

async function getPaperPositionViews() {
  if (config.paper?.enabled === false) return [];
  const paperPositions = getOpenPaperPositions();
  const results = await Promise.allSettled(paperPositions.map(buildPaperPositionView));
  return results
    .filter((result) => result.status === "fulfilled")
    .map((result) => result.value);
}

async function appendPaperPositions(result, includePaper = true) {
  if (!includePaper) return result;
  const paperPositions = await getPaperPositionViews().catch((error) => {
    log("positions_warn", `Paper position refresh failed: ${error.message}`);
    return [];
  });
  if (paperPositions.length === 0) return result;
  const livePositions = Array.isArray(result?.positions) ? result.positions : [];
  return {
    ...result,
    positions: [...livePositions, ...paperPositions],
    total_positions: livePositions.length + paperPositions.length,
    paper_positions: paperPositions.length,
  };
}

async function closePaperPosition(tracked, reason) {
  const snapshot = await buildPaperPositionView(tracked);
  recordClose(tracked.position, reason || "paper close", {
    paper_closed_pnl_pct: snapshot.pnl_pct,
    paper_closed_pnl_usd: snapshot.pnl_true_usd,
    paper_closed_final_value_usd: snapshot.total_value_true_usd,
  });
  const paperWallet = creditPaperWallet({
    position: tracked.position,
    pool_name: tracked.pool_name || tracked.pool,
    amount_sol: tracked.amount_sol,
    pnl_pct: snapshot.pnl_pct,
    pnl_usd: snapshot.pnl_true_usd,
    final_value_usd: snapshot.total_value_true_usd,
    initialBalanceSol: config.paper?.initialBalanceSol ?? 1,
  });

  const deployedAt = new Date(tracked.deployed_at).getTime();
  const minutesHeld = Math.max(0, Math.floor((Date.now() - deployedAt) / 60000));
  const minutesOOR = tracked.out_of_range_since
    ? Math.floor((Date.now() - new Date(tracked.out_of_range_since).getTime()) / 60000)
    : 0;

  await recordPerformance({
    position: tracked.position,
    pool: tracked.pool,
    pool_name: tracked.pool_name || tracked.pool,
    base_mint: tracked.base_mint || null,
    strategy: tracked.strategy,
    bin_range: tracked.bin_range,
    bin_step: tracked.bin_step || null,
    volatility: tracked.volatility ?? null,
    fee_tvl_ratio: tracked.fee_tvl_ratio || null,
    organic_score: tracked.organic_score || null,
    amount_sol: tracked.amount_sol,
    fees_earned_usd: 0,
    final_value_usd: snapshot.total_value_true_usd,
    initial_value_usd: tracked.initial_value_usd || snapshot.total_value_true_usd,
    minutes_in_range: Math.max(0, minutesHeld - minutesOOR),
    minutes_held: minutesHeld,
    close_reason: `[PAPER] ${reason || "paper close"}`,
    signal_snapshot: tracked.signal_snapshot || null,
    entry_mcap: tracked.entry_mcap ?? null,
    entry_tvl: tracked.entry_tvl ?? null,
    entry_volume: tracked.entry_volume ?? null,
    entry_holders: tracked.entry_holders ?? null,
    paper: true,
    learning_weight: config.paper?.learningWeight ?? 0.35,
  });

  appendDecision({
    type: "close",
    actor: "MANAGER",
    pool: tracked.pool,
    pool_name: tracked.pool_name || tracked.pool,
    position: tracked.position,
    summary: `Paper closed at ${snapshot.pnl_pct.toFixed(2)}%`,
    reason: reason || "paper close",
    risks: ["paper trade; no execution/slippage modeled"],
    metrics: {
      paper: true,
      pnl_pct: snapshot.pnl_pct,
      pnl_usd: snapshot.pnl_true_usd,
      initial_value_usd: tracked.initial_value_usd,
      final_value_usd: snapshot.total_value_true_usd,
    },
  });

  return {
    success: true,
    dry_run: true,
    paper: true,
    position: tracked.position,
    pool: tracked.pool,
    pool_name: tracked.pool_name,
    pnl_usd: snapshot.pnl_true_usd,
    pnl_pct: snapshot.pnl_pct,
    paper_wallet: paperWallet,
    message: "PAPER position closed and recorded for learning",
  };
}

// ─── Get Active Bin ────────────────────────────────────────────
export async function getActiveBin({ pool_address }) {
  pool_address = normalizeMint(pool_address);
  const pool = await getPool(pool_address);
  const activeBin = await pool.getActiveBin();

  return {
    binId: activeBin.binId,
    price: pool.fromPricePerLamport(Number(activeBin.price)),
    pricePerLamport: activeBin.price.toString(),
  };
}

// ─── Deploy Position ───────────────────────────────────────────
function computeReboundDeployAmount(walletSol, requestedAmount = null) {
  const r = config.specialModes?.rebound || {};
  if (requestedAmount != null) {
    const amount = Number(requestedAmount);
    return Number.isFinite(amount) && amount > 0 ? amount : 0;
  }
  const maxByPct = Math.max(0, Number(walletSol || 0) * Number(r.maxPositionSizePct ?? 0.07));
  const maxByConfig = Math.max(0, Number(r.maxDeployAmountSol ?? 0.5));
  const fallback = Math.max(0.01, Math.min(maxByConfig, maxByPct || maxByConfig));
  return Number(fallback.toFixed(4));
}

export async function deployReboundPosition({
  pool_address,
  amount_sol,
  amount_y,
  amount_x,
  pool_name,
  base_mint,
  bin_step,
  base_fee,
  volatility,
  fee_tvl_ratio,
  organic_score,
  initial_value_usd,
  entry_mcap,
  entry_tvl,
  entry_volume,
  entry_holders,
  rebound_signal,
  upper_range_pct,
  ath_price,
  max_price,
}) {
  const r = config.specialModes?.rebound || {};
  if (!r.enabled) {
    return { success: false, blocked: true, error: "Rebound Mode is disabled in config.specialModes.rebound." };
  }

  pool_address = normalizeMint(pool_address);
  if (isPoolOnCooldown(pool_address)) return { success: false, blocked: true, error: "Pool on cooldown." };

  const { StrategyType, getBinIdFromPrice, getPriceOfBinByBinId } = await getDLMM();
  const pool = await getPool(pool_address);
  const tokenXMint = pool.lbPair.tokenXMint.toString();
  const tokenYMint = pool.lbPair.tokenYMint.toString();
  if (isBaseMintOnCooldown(tokenXMint)) return { success: false, blocked: true, error: "Base token on cooldown." };

  const activeBin = await pool.getActiveBin();
  const actualBinStep = pool.lbPair.binStep;
  const activePrice = Number(getPriceOfBinByBinId(activeBin.binId, actualBinStep).toString());
  const configuredUpperPct = Number(upper_range_pct ?? r.upperRangePct ?? 150);
  const athCandidate = r.preferAthUpperRange ? Number(ath_price ?? max_price ?? 0) : 0;
  const upperTargetPrice = athCandidate > activePrice
    ? athCandidate
    : activePrice * (1 + Math.max(0, configuredUpperPct) / 100);
  const minBinId = activeBin.binId;
  const maxBinId = Math.max(
    minBinId + MIN_SAFE_BINS_BELOW,
    getBinIdFromPrice(upperTargetPrice, actualBinStep, false),
  );
  const totalBins = maxBinId - minBinId;
  const minPrice = Number(getPriceOfBinByBinId(minBinId, actualBinStep).toString());
  const maxPriceValue = Number(getPriceOfBinByBinId(maxBinId, actualBinStep).toString());
  const upsideCoveragePct = activePrice > 0 ? ((maxPriceValue - activePrice) / activePrice) * 100 : null;
  const totalWidthPct = minPrice > 0 ? ((maxPriceValue - minPrice) / minPrice) * 100 : null;
  const groupId = `rebound_${Date.now()}_${pool_address.slice(0, 8)}`;

  const balanceSource = process.env.DRY_RUN === "true" && config.paper?.enabled !== false
    ? getPaperWalletSummary(config.paper?.initialBalanceSol ?? 1)
    : await getWalletBalances();
  const walletSol = Number(balanceSource?.balance_sol ?? balanceSource?.sol ?? 0);
  const finalAmountY = Number(amount_y ?? amount_sol ?? computeReboundDeployAmount(walletSol));
  const finalAmountX = Number(amount_x ?? 0);
  const maxAllowed = Math.min(Number(r.maxDeployAmountSol ?? finalAmountY), Number(config.risk.maxDeployAmount ?? finalAmountY));

  if (!Number.isFinite(finalAmountY) || finalAmountY <= 0) {
    return { success: false, blocked: true, error: "Invalid rebound amount_y/amount_sol." };
  }
  if (finalAmountY > maxAllowed) {
    return { success: false, blocked: true, error: `Rebound amount ${finalAmountY} SOL exceeds cap ${maxAllowed} SOL.` };
  }

  const reboundPlan = {
    stopLossPct: Number(r.stopLossPct ?? -18),
    takeProfitPct: Number(r.takeProfitPct ?? 25),
    maxHoldMinutes: Number(r.maxHoldMinutes ?? 180),
    bidAskAllocationPct: Number(r.bidAskAllocationPct ?? 50),
    spotAllocationPct: Number(r.spotAllocationPct ?? 50),
    upperRangePct: configuredUpperPct,
    rebound_signal: rebound_signal || null,
  };

  if (process.env.DRY_RUN === "true") {
    if (isPaperTradingEnabled()) {
      const paperPosition = makePaperPositionAddress(pool_address);
      const paperInitialUsd = await resolvePaperInitialUsd(initial_value_usd, finalAmountY, "rebound deploy");
      const paperWallet = debitPaperWallet({
        position: paperPosition,
        pool_name,
        amount_sol: finalAmountY,
        initial_value_usd: paperInitialUsd,
        initialBalanceSol: config.paper?.initialBalanceSol ?? 1,
      });

      trackPosition({
        position: paperPosition,
        pool: pool_address,
        pool_name,
        base_mint: base_mint || tokenXMint,
        strategy: "rebound_composite",
        bin_range: { min: minBinId, max: maxBinId, active: activeBin.binId, bins_below: 0, bins_above: totalBins },
        bin_step: actualBinStep,
        volatility: volatility == null ? null : Number(volatility),
        fee_tvl_ratio,
        organic_score,
        amount_sol: finalAmountY,
        amount_x: finalAmountX,
        active_bin: activeBin.binId,
        initial_value_usd: paperInitialUsd,
        entry_mcap,
        entry_tvl,
        entry_volume,
        entry_holders,
        special_mode: "rebound",
        rebound_group_id: groupId,
        rebound_plan: reboundPlan,
        paper: true,
        paper_entry_price: activePrice,
        paper_current_price: activePrice,
        paper_entry_active_bin: activeBin.binId,
      });

      appendDecision({
        type: "deploy",
        actor: "SCREENER",
        pool: pool_address,
        pool_name,
        position: paperPosition,
        summary: `Paper opened rebound composite ${finalAmountY} SOL`,
        reason: `Rebound Mode: ${rebound_signal?.reason || "drop + volume trigger"}; BidAsk/Spot ${reboundPlan.bidAskAllocationPct}/${reboundPlan.spotAllocationPct}`,
        risks: [
          `stop-loss ${reboundPlan.stopLossPct}%`,
          `take-profit ${reboundPlan.takeProfitPct}%`,
          `time exit ${reboundPlan.maxHoldMinutes}m`,
          "paper trade; live swap/token inventory not simulated",
        ],
        metrics: {
          special_mode: "rebound",
          rebound_group_id: groupId,
          amount_sol: finalAmountY,
          active_bin: activeBin.binId,
          min_bin: minBinId,
          max_bin: maxBinId,
          upside_pct: upsideCoveragePct,
          width_pct: totalWidthPct,
        },
      });

      _positionsCacheAt = 0;
      log("rebound", `PAPER deploy ${pool_name || pool_address}: ${finalAmountY} SOL, range ${minBinId}->${maxBinId}, group=${groupId}`);
      return {
        success: true,
        dry_run: true,
        paper: true,
        position: paperPosition,
        pool: pool_address,
        pool_name,
        special_mode: "rebound",
        rebound_group_id: groupId,
        strategy: "rebound_composite",
        allocation: { bid_ask_pct: reboundPlan.bidAskAllocationPct, spot_pct: reboundPlan.spotAllocationPct },
        bin_range: { min: minBinId, max: maxBinId, active: activeBin.binId },
        price_range: { min: minPrice, max: maxPriceValue },
        range_coverage: { downside_pct: 0, upside_pct: upsideCoveragePct, width_pct: totalWidthPct, active_price: activePrice },
        risk: reboundPlan,
        amount_x: finalAmountX,
        amount_y: finalAmountY,
        paper_wallet: paperWallet,
        sdk_confirmation: "SDK exposes addLiquidityByStrategy for an existing position with strategyType per call; paper models BidAsk + Spot in one position.",
        message: "DRY RUN PAPER - rebound composite position opened in state.json",
      };
    }

    return {
      dry_run: true,
      would_deploy: {
        pool_address,
        special_mode: "rebound",
        amount_y: finalAmountY,
        amount_x: finalAmountX,
        min_bin: minBinId,
        max_bin: maxBinId,
        allocation: reboundPlan,
      },
      message: "DRY RUN - no transaction sent",
    };
  }

  if (r.dryRunOnly !== false) {
    return { success: false, blocked: true, error: "Rebound live deploy blocked by specialModes.rebound.dryRunOnly=true." };
  }
  if (!Number.isFinite(finalAmountX) || finalAmountX <= 0) {
    return {
      success: false,
      blocked: true,
      error: "Live rebound composite needs amount_x/base-token inventory. Buy/swap confirmation must be handled before deploy.",
      required_action: {
        buy_base_token: tokenXMint,
        quote_token: tokenYMint,
        reason: "Upside range above active bin cannot be safely created as SOL-only deploy.",
      },
    };
  }

  await assertRangeDoesNotRequireBinArrayInitialization(pool, minBinId, maxBinId);

  const wallet = getWallet();
  const newPosition = Keypair.generate();
  const mintInfo = await getConnection().getParsedAccountInfo(new PublicKey(tokenXMint));
  const decimals = mintInfo.value?.data?.parsed?.info?.decimals ?? 9;
  const bidAskPct = Math.max(0, Number(r.bidAskAllocationPct ?? 50));
  const spotPct = Math.max(0, Number(r.spotAllocationPct ?? 50));
  const totalPct = bidAskPct + spotPct || 100;
  const bidAskY = new BN(Math.floor(finalAmountY * (bidAskPct / totalPct) * 1e9));
  const spotY = new BN(Math.floor(finalAmountY * (spotPct / totalPct) * 1e9));
  const bidAskX = new BN(Math.floor(finalAmountX * (bidAskPct / totalPct) * Math.pow(10, decimals)));
  const spotX = new BN(Math.floor(finalAmountX * (spotPct / totalPct) * Math.pow(10, decimals)));
  const txHashes = [];

  const createTxs = await pool.createExtendedEmptyPosition(minBinId, maxBinId, newPosition.publicKey, wallet.publicKey);
  for (const [index, tx] of (Array.isArray(createTxs) ? createTxs : [createTxs]).entries()) {
    txHashes.push(await sendAndConfirmTransaction(getConnection(), tx, index === 0 ? [wallet, newPosition] : [wallet]));
  }

  const addLeg = async (label, totalXAmount, totalYAmount, strategyType) => {
    const addTxs = await pool.addLiquidityByStrategyChunkable({
      positionPubKey: newPosition.publicKey,
      user: wallet.publicKey,
      totalXAmount,
      totalYAmount,
      strategy: { minBinId, maxBinId, strategyType },
      slippage: 1000,
    });
    for (const tx of (Array.isArray(addTxs) ? addTxs : [addTxs])) {
      const hash = await sendAndConfirmTransaction(getConnection(), tx, [wallet]);
      txHashes.push(hash);
      log("rebound", `${label} add liquidity tx: ${hash}`);
    }
  };

  await addLeg("BidAsk", bidAskX, bidAskY, StrategyType.BidAsk);
  await addLeg("Spot", spotX, spotY, StrategyType.Spot);

  trackPosition({
    position: newPosition.publicKey.toString(),
    pool: pool_address,
    pool_name,
    base_mint: base_mint || tokenXMint,
    strategy: "rebound_composite",
    bin_range: { min: minBinId, max: maxBinId, active: activeBin.binId, bins_below: 0, bins_above: totalBins },
    bin_step: actualBinStep,
    volatility: volatility == null ? null : Number(volatility),
    fee_tvl_ratio,
    organic_score,
    amount_sol: finalAmountY,
    amount_x: finalAmountX,
    active_bin: activeBin.binId,
    initial_value_usd,
    entry_mcap,
    entry_tvl,
    entry_volume,
    entry_holders,
    special_mode: "rebound",
    rebound_group_id: groupId,
    rebound_plan: reboundPlan,
  });

  appendDecision({
    type: "deploy",
    actor: "SCREENER",
    pool: pool_address,
    pool_name,
    position: newPosition.publicKey.toString(),
    summary: `Live rebound composite deployed ${finalAmountY} SOL + ${finalAmountX} X`,
    reason: rebound_signal?.reason || "Rebound Mode trigger",
    metrics: { special_mode: "rebound", rebound_group_id: groupId, min_bin: minBinId, max_bin: maxBinId },
  });

  _positionsCacheAt = 0;
  return {
    success: true,
    position: newPosition.publicKey.toString(),
    pool: pool_address,
    pool_name,
    special_mode: "rebound",
    rebound_group_id: groupId,
    strategy: "rebound_composite",
    txs: txHashes,
    bin_range: { min: minBinId, max: maxBinId, active: activeBin.binId },
    price_range: { min: minPrice, max: maxPriceValue },
    range_coverage: { downside_pct: 0, upside_pct: upsideCoveragePct, width_pct: totalWidthPct, active_price: activePrice },
    risk: reboundPlan,
  };
}

// ─── Dual-Sided Deploy ──────────────────────────────────────────
// Deploys TWO positions per pool:
//   Leg 1: bid_ask (SOL only, downside — earns on dips)
//   Leg 2: spot (SOL + token X via pre-swap — earns both directions)
// Each position is a separate on-chain/paper position, grouped by dual_group_id.
export async function deployDualSided({
  pool_address,
  amount_sol,
  amount_y,
  // pass-through metadata for both legs
  pool_name,
  bin_step,
  base_fee,
  volatility,
  fee_tvl_ratio,
  organic_score,
  initial_value_usd,
  entry_mcap,
  entry_tvl,
  entry_volume,
  entry_holders,
  // bins for bid_ask leg (downside)
  bins_below,
}) {
  const ds = config.dualSided || {};

  const totalSol = Number(amount_y ?? amount_sol ?? 0);
  if (!Number.isFinite(totalSol) || totalSol <= 0) {
    return { success: false, blocked: true, error: "Invalid dual-sided amount: provide a positive amount_sol." };
  }

  const bidAskWeight = Math.max(50, Math.min(70, Number(ds.bidAskPct ?? 60)));
  const spotWeight = Math.max(30, Math.min(50, Number(ds.spotPct ?? 40)));
  const bidAskPct = bidAskWeight / (bidAskWeight + spotWeight);
  const spotPct = spotWeight / (bidAskWeight + spotWeight);
  const bidAskSol = Math.round(totalSol * bidAskPct * 100) / 100;
  const spotSolTotal = Math.round((totalSol - bidAskSol) * 100) / 100;

  if (bidAskSol <= 0 || spotSolTotal <= 0) {
    return { success: false, blocked: true, error: `Dual-sided split too small: bid_ask=${bidAskSol} spot=${spotSolTotal} SOL.` };
  }

  // Spot leg pre-swap: swap a portion of spot SOL → token X so bins_above are actually filled
  const swapRatio = ds.spotSwapRatio ?? 0.5;
  const swapSol = Math.round(spotSolTotal * swapRatio * 1e6) / 1e6;
  const spotRemainSol = Math.round((spotSolTotal - swapSol) * 1e6) / 1e6;

  const groupId = `dual_${Date.now()}_${pool_address.slice(0, 8)}`;
  const sharedMeta = {
    pool_address, pool_name, bin_step, base_fee, volatility,
    fee_tvl_ratio, organic_score,
    entry_mcap, entry_tvl, entry_volume, entry_holders,
  };

  // ── Resolve pool info for price data ──
  const { getPriceOfBinByBinId } = await getDLMM();
  const pool = await getPool(pool_address);
  const baseMint = pool.lbPair.tokenXMint.toString();
  const activeBin = await pool.getActiveBin();
  const actualBinStep = pool.lbPair.binStep;
  const activePrice = Number(getPriceOfBinByBinId(activeBin.binId, actualBinStep).toString());

  log("deploy", `🔀 Dual-sided deploy: ${totalSol} SOL → bid_ask ${bidAskSol} + spot ${spotSolTotal} (swap ${swapSol} SOL→${baseMint.slice(0, 8)}) | group=${groupId}`);

  // ── Pre-swap: SOL → token X for spot leg ──
  let tokenXAmount = 0;
  let preSwapInfo = null;

  if (process.env.DRY_RUN === "true" && isPaperTradingEnabled()) {
    // Paper: simulate swap using pool's active price + slippage
    const slippagePct = ds.paperSlippagePct ?? 1.0;
    // activePrice = token_X_per_token_Y (how much base token per 1 SOL-unit)
    // tokenX received = swapSol / activePrice (adjusted for slippage)
    const effectiveRate = activePrice * (1 + slippagePct / 100); // worse rate
    tokenXAmount = effectiveRate > 0 ? swapSol / effectiveRate : 0;
    preSwapInfo = {
      paper: true, sol_spent: swapSol, tokens_received: tokenXAmount,
      swap_rate: effectiveRate, slippage_pct: slippagePct,
    };
    log("deploy", `📝 Paper pre-swap: ${swapSol} SOL → ${tokenXAmount.toFixed(6)} token X (rate=${effectiveRate.toFixed(8)}, slip=${slippagePct}%)`);
  } else {
    // Live: actual Jupiter swap
    const swapRes = await swapToken({ input_mint: config.tokens.SOL, output_mint: baseMint, amount: swapSol });
    if (!swapRes?.success) {
      log("deploy", `❌ Dual-sided pre-swap failed: ${swapRes?.error || "unknown"}`);
      return { success: false, error: `Pre-swap SOL→token failed: ${swapRes?.error || "unknown"}`, group_id: groupId };
    }
    tokenXAmount = Number(swapRes.amount_out);
    preSwapInfo = {
      paper: false, sol_spent: swapSol, tokens_received: tokenXAmount,
      tx: swapRes.tx,
    };
    log("deploy", `✅ Pre-swap: ${swapSol} SOL → ${tokenXAmount} token X (tx=${swapRes.tx})`);
  }

  if (tokenXAmount <= 0) {
    log("deploy", `❌ Pre-swap returned 0 tokens — aborting dual-sided`);
    return { success: false, error: "Pre-swap returned 0 tokens", group_id: groupId };
  }

  // ── Leg 1: Bid-Ask (SOL only, downside) ──
  const bidAskResult = await deployPosition({
    ...sharedMeta,
    amount_y: bidAskSol,
    amount_x: 0,
    strategy: "bid_ask",
    bins_below: bins_below ?? config.strategy.defaultBinsBelow,
    bins_above: 0,
    initial_value_usd: initial_value_usd ? initial_value_usd * bidAskPct : undefined,
    _dual_group_id: groupId,
    _dual_leg: "bid_ask",
  });

  if (!bidAskResult?.success) {
    log("deploy", `❌ Dual bid_ask leg failed: ${bidAskResult?.error || "unknown"}`);
    return { success: false, error: `Bid-ask leg failed: ${bidAskResult?.error || "unknown"}`, group_id: groupId };
  }
  log("deploy", `✅ Dual bid_ask leg: ${bidAskResult.position}`);

  // ── Leg 2: Spot (SOL + token X, symmetric around active bin) ──
  const spotBinsBelow = ds.spotBinsBelow ?? 20;
  const spotBinsAbove = ds.spotBinsAbove ?? 20;

  const spotResult = await deployPosition({
    ...sharedMeta,
    amount_y: spotRemainSol,
    amount_x: tokenXAmount,
    strategy: "spot",
    bins_below: spotBinsBelow,
    bins_above: spotBinsAbove,
    initial_value_usd: initial_value_usd ? initial_value_usd * spotPct : undefined,
    _dual_group_id: groupId,
    _dual_leg: "spot",
    _pre_swap_info: preSwapInfo,
  });

  if (!spotResult?.success) {
    log("deploy", `⚠️ Dual spot leg failed: ${spotResult?.error || "unknown"} — bid_ask leg is live, pre-swapped tokens may need manual recovery`);
    return {
      success: true, partial: true, group_id: groupId,
      bid_ask: bidAskResult,
      spot: { success: false, error: spotResult?.error || "unknown" },
      pre_swap: preSwapInfo,
      message: "Dual-sided partial: bid_ask live, spot failed. Pre-swapped tokens may need manual swap back.",
    };
  }
  log("deploy", `✅ Dual spot leg: ${spotResult.position}`);

  return {
    success: true,
    group_id: groupId,
    bid_ask: bidAskResult,
    spot: spotResult,
    pre_swap: preSwapInfo,
    total_sol: totalSol,
    split: {
      bid_ask_sol: bidAskSol,
      spot_sol_y: spotRemainSol,
      spot_token_x: tokenXAmount,
      swap_sol: swapSol,
      bid_ask_pct: Number((bidAskPct * 100).toFixed(2)),
      spot_pct: Number((spotPct * 100).toFixed(2)),
    },
    message: `Dual-sided: ${bidAskSol} bid_ask + ${spotRemainSol} SOL/${tokenXAmount.toFixed(4)} tokenX spot | ${pool_name || pool_address.slice(0, 8)}`,
  };
}

export async function deployPosition({
  pool_address,
  amount_sol, // legacy: will be used as amount_y if amount_y is not provided
  amount_x,
  amount_y,
  strategy,
  bins_below,
  bins_above,
  downside_pct,
  upside_pct,
  // optional pool metadata for learning (passed by agent when available)
  pool_name,
  bin_step,
  base_fee,
  volatility,
  fee_tvl_ratio,
  organic_score,
  initial_value_usd,
  // entry market conditions (injected by executor safety checks)
  entry_mcap,
  entry_tvl,
  entry_volume,
  entry_holders,
  // dual-sided internal params (set by deployDualSided, not by LLM)
  _dual_group_id = null,
  _dual_leg = null,
  _pre_swap_info = null,
}) {
  pool_address = normalizeMint(pool_address);
  const activeStrategy = strategy || config.strategy.strategy;
  let activeBinsBelow = bins_below ?? config.strategy.defaultBinsBelow ?? config.strategy.minBinsBelow;
  let activeBinsAbove = bins_above ?? 0;
  const parsedVolatility = volatility == null ? null : Number(volatility);
  const normalizedVolatility = parsedVolatility != null && Number.isFinite(parsedVolatility) ? parsedVolatility : null;

  if (volatility != null && (normalizedVolatility == null || normalizedVolatility <= 0)) {
    throw new Error(`Invalid volatility ${volatility} — refusing deploy because the volatility feed is unusable.`);
  }

  if (isPoolOnCooldown(pool_address)) {
    log("deploy", `Pool ${pool_address.slice(0, 8)} is on cooldown — skipping`);
    return { success: false, error: "Pool on cooldown — was recently closed with a cooldown reason. Try a different pool." };
  }

  const { StrategyType, getBinIdFromPrice, getPriceOfBinByBinId } = await getDLMM();
  const pool = await getPool(pool_address);
  const baseMint = pool.lbPair.tokenXMint.toString();
  if (isBaseMintOnCooldown(baseMint)) {
    log("deploy", `Base mint ${baseMint.slice(0, 8)} is on cooldown — skipping deploy for pool ${pool_address.slice(0, 8)}`);
    return { success: false, error: "Token on cooldown — recently closed out-of-range too many times. Try a different token." };
  }
  const activeBin = await pool.getActiveBin();
  const actualBinStep = pool.lbPair.binStep;
  const activePrice = Number(getPriceOfBinByBinId(activeBin.binId, actualBinStep).toString());

  if (downside_pct != null || upside_pct != null) {
    const downsidePct = Math.max(0, Number(downside_pct ?? 0));
    const upsidePct = Math.max(0, Number(upside_pct ?? 0));

    if (!Number.isFinite(downsidePct) || !Number.isFinite(upsidePct)) {
      throw new Error("downside_pct and upside_pct must be valid numbers.");
    }
    if (downsidePct >= 100) {
      throw new Error("downside_pct must be less than 100.");
    }

    const lowerTargetPrice = activePrice * (1 - downsidePct / 100);
    const upperTargetPrice = activePrice * (1 + upsidePct / 100);
    const lowerBinId = getBinIdFromPrice(lowerTargetPrice, actualBinStep, true);
    const upperBinId = getBinIdFromPrice(upperTargetPrice, actualBinStep, false);

    activeBinsBelow = Math.max(0, activeBin.binId - lowerBinId);
    activeBinsAbove = Math.max(0, upperBinId - activeBin.binId);
  }

  const strategyMap = {
    spot: StrategyType.Spot,
    curve: StrategyType.Curve,
    bid_ask: StrategyType.BidAsk,
  };

  const strategyType = strategyMap[activeStrategy];
  if (strategyType === undefined) {
    throw new Error(`Invalid strategy: ${activeStrategy}. Use spot, curve, or bid_ask.`);
  }

  // Calculate amounts
  // If no explicit SOL amount is provided, fall back to the configured dynamic deploy size.
  const fallbackAmountY =
    amount_y == null && amount_sol == null
      ? computeDeployAmount((await getWalletBalances()).sol)
      : 0;
  const finalAmountY = Number(amount_y ?? amount_sol ?? fallbackAmountY);
  const finalAmountX = Number(amount_x ?? 0);
  const isDualLeg = _dual_group_id != null;
  const isDualSpotLeg = isDualLeg && _dual_leg === "spot";
  if (!Number.isFinite(finalAmountY) || !Number.isFinite(finalAmountX) || finalAmountY < 0 || finalAmountX < 0) {
    throw new Error("Invalid deploy amount: amount_x and amount_y must be valid non-negative numbers.");
  }
  if (finalAmountX > 0 && !isDualSpotLeg) {
    throw new Error("Unsupported deploy amount: this agent only supports single-side SOL deploys. Use amount_y/amount_sol and keep amount_x=0.");
  }
  if (finalAmountX > 0 && activeStrategy !== "spot") {
    throw new Error("Dual-sided token-X liquidity is only supported for the internal spot leg.");
  }
  if (finalAmountY <= 0) {
    throw new Error("Invalid deploy amount: provide a positive amount_y/amount_sol.");
  }
  const isSingleSidedSol = finalAmountX <= 0 && finalAmountY > 0;
  const positionCostSol = finalAmountY + (isDualSpotLeg ? Number(_pre_swap_info?.sol_spent ?? 0) : 0);
  // Allow bins_above for dual-sided spot legs — SDK distributes SOL across full range in Spot mode
  if (isSingleSidedSol && !isDualLeg && (Number(bins_above ?? 0) > 0 || Number(upside_pct ?? 0) > 0)) {
    throw new Error(
      "Single-side SOL deploy cannot use bins_above or upside_pct. Use amount_y with bins_below only; the upper bin is the SDK active bin.",
    );
  }
  if (isSingleSidedSol && !isDualLeg) {
    activeBinsAbove = 0;
  }
  activeBinsBelow = Number(activeBinsBelow);
  activeBinsAbove = Number(activeBinsAbove);
  if (!Number.isFinite(activeBinsBelow) || !Number.isFinite(activeBinsAbove)) {
    throw new Error("Invalid bin range: bins_below and bins_above must be valid numbers.");
  }
  if (activeBinsBelow < 0 || activeBinsAbove < 0) {
    throw new Error("Invalid bin range: bins_below and bins_above cannot be negative.");
  }
  if (!Number.isInteger(activeBinsBelow) || !Number.isInteger(activeBinsAbove)) {
    throw new Error("Invalid bin range: bins_below and bins_above must be whole-bin integers.");
  }
  const minBinsBelow = Math.max(MIN_SAFE_BINS_BELOW, Number(config.strategy.minBinsBelow ?? MIN_SAFE_BINS_BELOW));
  let totalBins = activeBinsBelow + activeBinsAbove;
  if (isDualSpotLeg && totalBins < minBinsBelow) {
    const deficit = minBinsBelow - totalBins;
    const addBelow = Math.ceil(deficit / 2);
    const addAbove = deficit - addBelow;
    activeBinsBelow += addBelow;
    activeBinsAbove += addAbove;
    totalBins = activeBinsBelow + activeBinsAbove;
    log("deploy", `Dual spot range widened to ${totalBins} bins (${activeBinsBelow} below / ${activeBinsAbove} above) to satisfy min ${minBinsBelow}`);
  }
  if (totalBins < minBinsBelow) {
    throw new Error(
      `Invalid deploy range: total bins ${totalBins} is below minimum ${minBinsBelow}. Refusing 1-bin/tiny-range deploy.`,
    );
  }

  const isWideRange = totalBins > 69;
  const minBinId = activeBin.binId - activeBinsBelow;
  // For dual-sided spot legs, extend above active bin even with SOL-only deploy
  const maxBinId = (isSingleSidedSol && !isDualLeg) ? activeBin.binId : activeBin.binId + activeBinsAbove;

  if (minBinId > maxBinId) {
    throw new Error(`Invalid bin range: ${minBinId} -> ${maxBinId}`);
  }
  if (isSingleSidedSol && !isDualLeg && maxBinId !== activeBin.binId) {
    throw new Error(
      `Single-side SOL deploy must end at the SDK active bin. Expected ${activeBin.binId}, got ${maxBinId}.`,
    );
  }

  const minPrice = Number(getPriceOfBinByBinId(minBinId, actualBinStep).toString());
  const maxPrice = Number(getPriceOfBinByBinId(maxBinId, actualBinStep).toString());
  const downsideCoveragePct = activePrice > 0 ? ((activePrice - minPrice) / activePrice) * 100 : null;
  const upsideCoveragePct = activePrice > 0 ? ((maxPrice - activePrice) / activePrice) * 100 : null;
  const totalWidthPct = minPrice > 0 ? ((maxPrice - minPrice) / minPrice) * 100 : null;

  // Read base fee directly from pool - baseFactor * binStep / 10^6 gives fee in %
  const baseFactor = pool.lbPair.parameters?.baseFactor ?? 0;
  const actualBaseFee = base_fee ?? (baseFactor > 0 ? parseFloat((baseFactor * actualBinStep / 1e6 * 100).toFixed(4)) : null);

  if (process.env.DRY_RUN === "true") {
    if (isPaperTradingEnabled()) {
      const paperPosition = makePaperPositionAddress(pool_address);
      const signalSnapshot = config.darwin?.enabled
        ? getAndClearStagedSignals(pool_address, baseMint)
        : null;
      const paperInitialUsd = await resolvePaperInitialUsd(initial_value_usd, positionCostSol, "deploy position");
      const paperWallet = debitPaperWallet({
        position: paperPosition,
        pool_name,
        amount_sol: positionCostSol,
        initial_value_usd: paperInitialUsd,
        initialBalanceSol: config.paper?.initialBalanceSol ?? 1,
      });

      trackPosition({
        position: paperPosition,
        pool: pool_address,
        pool_name,
        base_mint: baseMint,
        strategy: activeStrategy,
        bin_range: { min: minBinId, max: maxBinId, active: activeBin.binId, bins_below: activeBinsBelow, bins_above: activeBinsAbove },
        bin_step: actualBinStep,
        volatility: normalizedVolatility,
        fee_tvl_ratio,
        organic_score,
        amount_sol: positionCostSol,
        amount_x: finalAmountX,
        active_bin: activeBin.binId,
        initial_value_usd: paperInitialUsd,
        signal_snapshot: signalSnapshot,
        entry_mcap,
        entry_tvl,
        entry_volume,
        entry_holders,
        dual_group_id: _dual_group_id,
        dual_leg: _dual_leg,
        paper: true,
        paper_entry_price: activePrice,
        paper_current_price: activePrice,
        paper_entry_active_bin: activeBin.binId,
      });

      appendDecision({
        type: "deploy",
        actor: "SCREENER",
        pool: pool_address,
        pool_name,
        position: paperPosition,
        summary: `Paper opened ${positionCostSol} SOL with ${activeStrategy}`,
        reason: `DRY_RUN paper range ${minBinId}->${maxBinId} around active bin ${activeBin.binId}`,
        risks: ["paper trade; no transaction, slippage, rent, or failed-tx risk modeled"],
        metrics: {
          paper: true,
          amount_sol: positionCostSol,
          amount_y: finalAmountY,
          amount_x: finalAmountX,
          strategy: activeStrategy,
          active_bin: activeBin.binId,
          min_bin: minBinId,
          max_bin: maxBinId,
          entry_price: activePrice,
          paper_wallet_balance_sol: paperWallet.balance_sol,
        },
      });

      _positionsCacheAt = 0;
      return {
        success: true,
        dry_run: true,
        paper: true,
        position: paperPosition,
        pool: pool_address,
        pool_name,
        bin_range: { min: minBinId, max: maxBinId, active: activeBin.binId },
        price_range: { min: minPrice, max: maxPrice },
        range_coverage: {
          downside_pct: downsideCoveragePct,
          upside_pct: upsideCoveragePct,
          width_pct: totalWidthPct,
          active_price: activePrice,
        },
        bin_step: actualBinStep,
        base_fee: actualBaseFee,
        strategy: activeStrategy,
        wide_range: isWideRange,
        amount_x: finalAmountX,
        amount_y: finalAmountY,
        paper_wallet: paperWallet,
        message: "DRY RUN PAPER - virtual position opened in state.json",
      };
    }

    return {
      dry_run: true,
      would_deploy: {
        pool_address,
        strategy: activeStrategy,
        bins_below: activeBinsBelow,
        bins_above: activeBinsAbove,
        downside_pct: downside_pct ?? null,
        upside_pct: upside_pct ?? null,
        amount_x: finalAmountX,
        amount_y: finalAmountY,
        wide_range: isWideRange,
      },
      message: "DRY RUN — no transaction sent",
    };
  }

  await assertRangeDoesNotRequireBinArrayInitialization(pool, minBinId, maxBinId);


  const totalYLamports = new BN(Math.floor(finalAmountY * 1e9));
  // Token X amount uses mint decimals when available, falling back to 9.
  let totalXLamports = new BN(0);
  if (finalAmountX > 0) {
    const mintInfo = await getConnection().getParsedAccountInfo(new PublicKey(pool.lbPair.tokenXMint));
    const decimals = mintInfo.value?.data?.parsed?.info?.decimals ?? 9;
    totalXLamports = new BN(Math.floor(finalAmountX * Math.pow(10, decimals)));
  }

  if (shouldUseLpAgentRelayForDeploy()) {
    try {
      const wallet = getWallet();
      log(
        "deploy",
        `Relay deploy via Agent Meridian: ${pool_address} activeBin ${activeBin.binId} bins ${minBinId}->${maxBinId} amountY=${finalAmountY}`,
      );
      const order = await agentMeridianJson("/execution/zap-in/order", {
        method: "POST",
        headers: getAgentMeridianHeaders({ json: true }),
        body: JSON.stringify({
          agentId: getAgentIdForRequests(),
          idempotencyKey: `deploy:${pool_address}:${minBinId}:${maxBinId}:${finalAmountY}:${finalAmountX}`,
          poolId: pool_address,
          owner: wallet.publicKey.toString(),
          strategy: activeStrategy === "spot" ? "Spot" : "BidAsk",
          inputSOL: finalAmountY,
          amountY: finalAmountY,
          amountX: finalAmountX,
          percentX: finalAmountX > 0 && finalAmountY > 0 ? 0.5 : 0,
          fromBinId: minBinId,
          toBinId: maxBinId,
          slippageBps: 500,
          provider: "JUPITER_ULTRA",
        }),
      });

      const addLiquidityUnsigned = order?.order?.transactions?.addLiquidity || [];
      const swapUnsigned = order?.order?.transactions?.swap || [];
      if (addLiquidityUnsigned.length + swapUnsigned.length === 0) {
        throw new Error("LPAgent order returned no transactions. Check the pool address, deploy amount, and selected range.");
      }
      assertNoInitializeBinArrayInstructions(addLiquidityUnsigned);

      const addLiquidity = signSerializedTransactions(addLiquidityUnsigned, wallet);
      const swap = signSerializedTransactions(swapUnsigned, wallet);
      const submit = await agentMeridianJson("/execution/zap-in/submit", {
        method: "POST",
        headers: getAgentMeridianHeaders({ json: true }),
        body: JSON.stringify({
          requestId: order.requestId,
          lastValidBlockHeight: order?.order?.lastValidBlockHeight,
          transactions: {
            addLiquidity,
            swap,
          },
          meta: {
            pool: pool_address,
            strategy: activeStrategy,
          },
        }),
      });

      await new Promise((resolve) => setTimeout(resolve, 5000));
      _positionsCacheAt = 0;
      const refreshed = await getMyPositions({ force: true, silent: true }).catch(() => null);
      const matching = refreshed?.positions?.find(
        (position) => position.pool === pool_address && position.lower_bin === minBinId && position.upper_bin === maxBinId,
      ) || refreshed?.positions?.find((position) => position.pool === pool_address);

      const positionAddress = matching?.position || null;
      if (positionAddress) {
        const signalSnapshot = config.darwin?.enabled
          ? getAndClearStagedSignals(pool_address, baseMint)
          : null;
        trackPosition({
          position: positionAddress,
          pool: pool_address,
          pool_name,
          strategy: activeStrategy,
          bin_range: { min: minBinId, max: maxBinId, bins_below: activeBinsBelow, bins_above: activeBinsAbove },
          bin_step,
          volatility: normalizedVolatility,
          fee_tvl_ratio,
          organic_score,
          amount_sol: positionCostSol,
          amount_x: finalAmountX,
          active_bin: activeBin.binId,
          initial_value_usd,
          signal_snapshot: signalSnapshot,
          entry_mcap,
          entry_tvl,
          entry_volume,
          entry_holders,
          dual_group_id: _dual_group_id,
          dual_leg: _dual_leg,
        });
      }

      appendDecision({
        type: "deploy",
        actor: "SCREENER",
        pool: pool_address,
        pool_name,
        position: positionAddress,
        summary: `Relay deployed ${positionCostSol} SOL with ${activeStrategy}`,
        reason: `Chosen range ${minBinId}→${maxBinId} around active bin ${activeBin.binId}`,
        risks: [
          normalizedVolatility != null ? `volatility ${normalizedVolatility}` : null,
          fee_tvl_ratio != null ? `fee/TVL ${fee_tvl_ratio}%` : null,
        ].filter(Boolean),
        metrics: {
          amount_sol: positionCostSol,
          amount_y: finalAmountY,
          amount_x: finalAmountX,
          strategy: activeStrategy,
          active_bin: activeBin.binId,
          min_bin: minBinId,
          max_bin: maxBinId,
          downside_pct: downside_pct ?? downsideCoveragePct,
          upside_pct: upside_pct ?? upsideCoveragePct,
        },
      });

      return {
        success: true,
        relay: true,
        request_id: order.requestId,
        position: positionAddress,
        pool: pool_address,
        pool_name,
        bin_range: { min: minBinId, max: maxBinId, active: activeBin.binId },
        price_range: { min: minPrice, max: maxPrice },
        range_coverage: {
          downside_pct: downsideCoveragePct,
          upside_pct: upsideCoveragePct,
          width_pct: totalWidthPct,
          active_price: activePrice,
        },
        bin_step: actualBinStep,
        base_fee: actualBaseFee,
        strategy: activeStrategy,
        wide_range: isWideRange,
        amount_x: finalAmountX,
        amount_y: finalAmountY,
        txs: normalizeExecutionSignatures(submit),
      };
    } catch (error) {
      log("deploy_error", `Relay deploy failed: ${error.message}`);
      return { success: false, error: error.message };
    }
  }

  const wallet = getWallet();
  const newPosition = Keypair.generate();

  log("deploy", `Pool: ${pool_address}`);
  log("deploy", `Strategy: ${activeStrategy}, Bins: ${minBinId} to ${maxBinId} (${totalBins} bins${isWideRange ? " — WIDE RANGE" : ""})`);
  log("deploy", `Amount: ${finalAmountX} X, ${finalAmountY} Y`);
  log("deploy", `Position: ${newPosition.publicKey.toString()}`);

  try {
    const txHashes = [];

    if (isWideRange) {
      // ── Wide Range Path (>69 bins) ─────────────────────────────────
      // Solana limits inner instruction realloc to 10240 bytes, so we can't create
      // a large position in a single initializePosition ix.
      // Solution: createExtendedEmptyPosition (returns Transaction | Transaction[]),
      //           then addLiquidityByStrategyChunkable (returns Transaction[]).

      // Phase 1: Create empty position (may be multiple txs)
      const createTxs = await pool.createExtendedEmptyPosition(
        minBinId,
        maxBinId,
        newPosition.publicKey,
        wallet.publicKey,
      );
      const createTxArray = Array.isArray(createTxs) ? createTxs : [createTxs];
      for (let i = 0; i < createTxArray.length; i++) {
        const signers = i === 0 ? [wallet, newPosition] : [wallet];
        const txHash = await sendAndConfirmTransaction(getConnection(), createTxArray[i], signers);
        txHashes.push(txHash);
        log("deploy", `Create tx ${i + 1}/${createTxArray.length}: ${txHash}`);
      }

      // Phase 2: Add liquidity (may be multiple txs)
      const addTxs = await pool.addLiquidityByStrategyChunkable({
        positionPubKey: newPosition.publicKey,
        user: wallet.publicKey,
        totalXAmount: totalXLamports,
        totalYAmount: totalYLamports,
        strategy: { minBinId, maxBinId, strategyType },
        slippage: 10, // 10%
      });
      const addTxArray = Array.isArray(addTxs) ? addTxs : [addTxs];
      for (let i = 0; i < addTxArray.length; i++) {
        const txHash = await sendAndConfirmTransaction(getConnection(), addTxArray[i], [wallet]);
        txHashes.push(txHash);
        log("deploy", `Add liquidity tx ${i + 1}/${addTxArray.length}: ${txHash}`);
      }
    } else {
      // ── Standard Path (≤69 bins) ─────────────────────────────────
      const tx = await pool.initializePositionAndAddLiquidityByStrategy({
        positionPubKey: newPosition.publicKey,
        user: wallet.publicKey,
        totalXAmount: totalXLamports,
        totalYAmount: totalYLamports,
        strategy: { maxBinId, minBinId, strategyType },
        slippage: 1000, // 10% in bps
      });
      const txHash = await sendAndConfirmTransaction(getConnection(), tx, [wallet, newPosition]);
      txHashes.push(txHash);
    }

    log("deploy", `SUCCESS — ${txHashes.length} tx(s): ${txHashes[0]}`);

    _positionsCacheAt = 0;
    const signalSnapshot = config.darwin?.enabled
      ? getAndClearStagedSignals(pool_address, baseMint)
      : null;
    trackPosition({
      position: newPosition.publicKey.toString(),
      pool: pool_address,
      pool_name,
      strategy: activeStrategy,
      bin_range: { min: minBinId, max: maxBinId, bins_below: activeBinsBelow, bins_above: activeBinsAbove },
      bin_step,
      volatility: normalizedVolatility,
      fee_tvl_ratio,
      organic_score,
      amount_sol: positionCostSol,
      amount_x: finalAmountX,
      active_bin: activeBin.binId,
      initial_value_usd,
      signal_snapshot: signalSnapshot,
      entry_mcap,
      entry_tvl,
      entry_volume,
      entry_holders,
      dual_group_id: _dual_group_id,
      dual_leg: _dual_leg,
    });

    appendDecision({
      type: "deploy",
      actor: "SCREENER",
      pool: pool_address,
      pool_name,
      position: newPosition.publicKey.toString(),
      summary: `Deployed ${positionCostSol} SOL with ${activeStrategy}`,
      reason: `Chosen range ${minBinId}→${maxBinId} around active bin ${activeBin.binId}`,
      risks: [
        normalizedVolatility != null ? `volatility ${normalizedVolatility}` : null,
        fee_tvl_ratio != null ? `fee/TVL ${fee_tvl_ratio}%` : null,
      ].filter(Boolean),
      metrics: {
        amount_sol: positionCostSol,
        amount_y: finalAmountY,
        amount_x: finalAmountX,
        strategy: activeStrategy,
        active_bin: activeBin.binId,
        min_bin: minBinId,
        max_bin: maxBinId,
        downside_pct: downside_pct ?? null,
        upside_pct: upside_pct ?? null,
      },
    });

    return {
      success: true,
      position: newPosition.publicKey.toString(),
      pool: pool_address,
      pool_name,
      bin_range: { min: minBinId, max: maxBinId, active: activeBin.binId },
      price_range: { min: minPrice, max: maxPrice },
      range_coverage: {
        downside_pct: downsideCoveragePct,
        upside_pct: upsideCoveragePct,
        width_pct: totalWidthPct,
        active_price: activePrice,
      },
      bin_step: actualBinStep,
      base_fee: actualBaseFee,
      strategy: activeStrategy,
      wide_range: isWideRange,
      amount_x: finalAmountX,
      amount_y: finalAmountY,
      txs: txHashes,
    };
  } catch (error) {
    log("deploy_error", error.message);
    return { success: false, error: error.message };
  }
}

const POSITIONS_CACHE_TTL = 5 * 60_000; // 5 minutes

let _positionsCache = null;
let _positionsCacheAt = 0;
let _positionsInflight = null; // deduplicates concurrent calls
const LPAGENT_API = "https://api.lpagent.io/open-api/v1";

async function fetchLpAgentOpenPositions(walletAddress) {
  if (!process.env.LPAGENT_API_KEY) return {};

  const url = `${LPAGENT_API}/lp-positions/opening?owner=${walletAddress}`;
  try {
    const res = await fetch(url, {
      headers: {
        "x-api-key": process.env.LPAGENT_API_KEY,
      },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      log("lpagent_api", `HTTP ${res.status} for owner ${walletAddress.slice(0, 8)}: ${body.slice(0, 160)}`);
      return {};
    }
    const data = await res.json();
    const positions = data?.data || [];
    const byAddress = {};
    for (const p of positions) {
      const addr = p.position || p.id || p.tokenId;
      if (addr) byAddress[addr] = p;
    }
    return byAddress;
  } catch (e) {
    log("lpagent_api", `Fetch error for owner ${walletAddress.slice(0, 8)}: ${e.message}`);
    return {};
  }
}

// ─── Get Position PnL (Meteora API) ─────────────────────────────
export async function getPositionPnl({ pool_address, position_address }) {
  pool_address = normalizeMint(pool_address);
  position_address = normalizeMint(position_address);
  const walletAddress = getWallet().publicKey.toString();
  // Prefer the public-infra path (RPC + Jupiter + Meteora deposits) used by getMyPositions.
  if (config.pnl.source === "rpc") {
    try {
      const payload = await getMyPositions({ force: true, silent: true });
      const p = payload?.positions?.find((position) => position.position === position_address);
      if (p) {
        return {
          pnl_usd: p.pnl_usd,
          pnl_pct: p.pnl_pct,
          current_value_usd: p.total_value_usd,
          unclaimed_fee_usd: p.unclaimed_fees_usd,
          all_time_fees_usd: p.collected_fees_usd,
          fee_per_tvl_24h: p.fee_per_tvl_24h,
          in_range: p.in_range,
          lower_bin: p.lower_bin,
          upper_bin: p.upper_bin,
          active_bin: p.active_bin,
          age_minutes: p.age_minutes,
        };
      }
    } catch (error) {
      log("pnl_warn", `RPC PnL lookup failed; falling back to direct Meteora PnL path: ${error.message}`);
    }
  }
  try {
    const byAddress = await fetchDlmmPnlForPool(pool_address, walletAddress);
    const p = byAddress[position_address];
    if (!p) return { error: "Position not found in PnL API" };

    const solMode = config.management.solMode;
    const unclaimedValue = solMode
      ? safeNum(p.unrealizedPnl?.unclaimedFeeTokenX?.amountSol) + safeNum(p.unrealizedPnl?.unclaimedFeeTokenY?.amountSol)
      : safeNum(p.unrealizedPnl?.unclaimedFeeTokenX?.usd) + safeNum(p.unrealizedPnl?.unclaimedFeeTokenY?.usd);
    const currentValue = solMode
      ? safeNum(p.unrealizedPnl?.balancesSol)
      : safeNum(p.unrealizedPnl?.balances);
    const reportedPnlPct = solMode
      ? maybeNum(p.pnlSolPctChange)
      : maybeNum(p.pnlPctChange);
    const derivedPnlPct = deriveOpenPnlPct(p, solMode);
    return {
      pnl_usd:           roundNum(solMode ? p.pnlSol : p.pnlUsd, 4),
      pnl_pct:           roundNum(reportedPnlPct ?? derivedPnlPct ?? 0, 2),
      current_value_usd: roundNum(currentValue, 4),
      unclaimed_fee_usd: roundNum(unclaimedValue, 4),
      all_time_fees_usd: roundNum(solMode ? p.allTimeFees?.total?.sol : p.allTimeFees?.total?.usd, 4),
      fee_per_tvl_24h:   Math.round(parseFloat(p.feePerTvl24h || 0) * 100) / 100,
      in_range:    !p.isOutOfRange,
      lower_bin:   p.lowerBinId      ?? null,
      upper_bin:   p.upperBinId      ?? null,
      active_bin:  p.poolActiveBinId ?? null,
      age_minutes: p.createdAt ? Math.floor((Date.now() - p.createdAt * 1000) / 60000) : null,
    };
  } catch (error) {
    log("pnl_error", error.message);
    return { error: error.message };
  }
}

function safeNum(value) {
  const n = parseFloat(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function maybeNum(value) {
  if (value == null || value === "") return null;
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : null;
}

function roundNum(value, decimals = 4) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const factor = 10 ** decimals;
  return Math.round(n * factor) / factor;
}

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
];

function resolvePerformanceSignalSnapshot({ poolAddress, baseMint, tracked }) {
  const staged = config.darwin?.enabled
    ? getAndClearStagedSignals(poolAddress, baseMint)
    : null;
  const snapshot = {
    ...(staged || {}),
    ...(tracked?.signal_snapshot || {}),
  };

  if (baseMint && snapshot.base_mint == null) snapshot.base_mint = baseMint;
  for (const field of PERFORMANCE_SIGNAL_FIELDS) {
    if (snapshot[field] == null && tracked?.[field] != null) {
      snapshot[field] = tracked[field];
    }
  }

  return Object.values(snapshot).some((value) => value != null) ? snapshot : null;
}

function getClosedPnlValue(posEntry, solMode = false) {
  return solMode
    ? maybeNum(posEntry?.pnlSol) ?? maybeNum(posEntry?.pnl?.valueNative) ?? 0
    : maybeNum(posEntry?.pnlUsd) ?? maybeNum(posEntry?.pnl?.value) ?? 0;
}

function getClosedPnlPct(posEntry, solMode = false) {
  const reported = solMode
    ? maybeNum(posEntry?.pnlSolPctChange) ?? maybeNum(posEntry?.pnl?.percentNative)
    : maybeNum(posEntry?.pnlPctChange) ?? maybeNum(posEntry?.pnl?.percent);
  if (reported != null) return reported;

  const pnl = getClosedPnlValue(posEntry, solMode);
  const deposit = solMode
    ? maybeNum(posEntry?.allTimeDeposits?.total?.sol)
    : maybeNum(posEntry?.allTimeDeposits?.total?.usd);
  return deposit && deposit > 0 ? (pnl / deposit) * 100 : 0;
}

function deriveOpenPnlPct(binData, solMode = false) {
  if (!binData) return null;

  const deposit = solMode
    ? safeNum(binData.allTimeDeposits?.total?.sol)
    : safeNum(binData.allTimeDeposits?.total?.usd);
  if (deposit <= 0) return null;

  const balances = solMode
    ? safeNum(binData.unrealizedPnl?.balancesSol)
    : safeNum(binData.unrealizedPnl?.balances);
  const unclaimedFees = solMode
    ? safeNum(binData.unrealizedPnl?.unclaimedFeeTokenX?.amountSol) + safeNum(binData.unrealizedPnl?.unclaimedFeeTokenY?.amountSol)
    : safeNum(binData.unrealizedPnl?.unclaimedFeeTokenX?.usd) + safeNum(binData.unrealizedPnl?.unclaimedFeeTokenY?.usd);
  const withdrawals = solMode
    ? safeNum(binData.allTimeWithdrawals?.total?.sol)
    : safeNum(binData.allTimeWithdrawals?.total?.usd);
  const fees = solMode
    ? safeNum(binData.allTimeFees?.total?.sol)
    : safeNum(binData.allTimeFees?.total?.usd);

  const pnl = balances + unclaimedFees + withdrawals + fees - deposit;
  return (pnl / deposit) * 100;
}

function deriveLpAgentPnlPct(lpData, solMode = false) {
  if (!lpData) return null;
  const deposit = solMode ? safeNum(lpData.inputNative) : safeNum(lpData.inputValue);
  if (deposit <= 0) return null;

  const currentValue = solMode ? safeNum(lpData.valueNative) : safeNum(lpData.value);
  const unclaimedFees = solMode ? safeNum(lpData.unCollectedFeeNative) : safeNum(lpData.unCollectedFee);
  const pnl = currentValue + unclaimedFees - deposit;
  return (pnl / deposit) * 100;
}

async function fetchRawOpenPositionsFromMeridian({ walletAddress, agentId }) {
  const search = new URLSearchParams({
    owner: walletAddress,
    agentId: agentId || "agent-local",
  });
  const payload = await agentMeridianJson(`/positions/open/raw?${search.toString()}`, {
    headers: getAgentMeridianHeaders(),
    retry: {
      maxElapsedMs: 30_000,
      perAttemptTimeoutMs: 10_000,
    },
  });
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  const byPosition = {};
  for (const row of rows) {
    const addr = row?.position || row?.id || row?.tokenId;
    if (addr) byPosition[addr] = row;
  }
  return {
    ...payload,
    data: rows,
    byPosition,
  };
}

// ─── Get My Positions ──────────────────────────────────────────
export async function getMyPositions({ force = false, silent = false, wallet_address = null } = {}) {
  let walletOverride = null;
  try {
    walletOverride = wallet_address ? new PublicKey(wallet_address).toString() : null;
  } catch {
    return { wallet: wallet_address || null, total_positions: 0, positions: [], error: "Invalid wallet address" };
  }

  const useLocalWallet = !walletOverride;
  if (useLocalWallet && !force && _positionsCache && Date.now() - _positionsCacheAt < POSITIONS_CACHE_TTL) {
    return _positionsCache;
  }
  if (useLocalWallet && _positionsInflight) return _positionsInflight;

  let walletAddress;
  try {
    walletAddress = walletOverride || getWallet().publicKey.toString();
  } catch {
    return { wallet: null, total_positions: 0, positions: [], error: "Wallet not configured" };
  }

  const loadPositions = async () => { try {
    // ── Primary path: public infra (on-chain RPC + Jupiter + Meteora deposits) ──
    // No LPAgent / agentmeridian dependency, so the poller runs aggressively on
    // fully public resources. Falls through to the Meteora-API path on any error.
    if (config.pnl.source === "rpc") {
      try {
        if (!silent) log("positions", `Computing PnL from RPC (${config.pnl.rpcUrl})...`);
        const rpcResult = await computePositions(walletAddress);
        const result = await appendPaperPositions(rpcResult, useLocalWallet);
        if (useLocalWallet) {
          syncOpenPositions(rpcResult.positions.map((p) => p.position));
          _positionsCache = result;
          _positionsCacheAt = Date.now();
        }
        return result;
      } catch (error) {
        log("positions_warn", `RPC PnL path failed; falling back to Meteora portfolio API: ${error.message}`);
      }
    }

    // ── Fallback path: Meteora portfolio + /pnl APIs (no LPAgent) ──
    if (!silent) log("positions", "Fetching portfolio via Meteora portfolio API...");
    const portfolioUrl = `https://dlmm.datapi.meteora.ag/portfolio/open?user=${walletAddress}`;
    const res = await fetch(portfolioUrl);
    if (!res.ok) throw new Error(`Portfolio API ${res.status}: ${await res.text().catch(() => "")}`);
    const portfolio = await res.json();

    const pools = portfolio.pools || [];
    log("positions", `Found ${pools.length} pool(s) with open positions`);

    // Fetch bin data (lowerBinId, upperBinId, poolActiveBinId) for all pools in parallel
    // Needed for rules 3 & 4 (active_bin vs upper_bin comparison)
    const binDataByPool = {};
    const pnlMaps = await Promise.all(pools.map(pool => fetchDlmmPnlForPool(pool.poolAddress, walletAddress)));
    pools.forEach((pool, i) => { binDataByPool[pool.poolAddress] = pnlMaps[i]; });
    const lpAgentByPosition = {}; // LPAgent removed — Meteora binData only

    const positions = [];
    for (const pool of pools) {
      for (const positionAddress of (pool.listPositions || [])) {
        const tracked = getTrackedPosition(positionAddress);
        const isOOR = pool.outOfRange || pool.positionsOutOfRange?.includes(positionAddress);

        if (isOOR) markOutOfRange(positionAddress);
        else markInRange(positionAddress);

        // Bin data: from supplemental PnL call (OOR) or tracked state (in-range)
        const binData = binDataByPool[pool.poolAddress]?.[positionAddress];
        if (!binData) {
          log("positions_warn", `PnL API missing data for ${positionAddress.slice(0, 8)} in pool ${pool.poolAddress.slice(0, 8)} — using portfolio only for open-position discovery`);
        }
        const lowerBin  = binData?.lowerBinId      ?? tracked?.bin_range?.min ?? null;
        const upperBin  = binData?.upperBinId      ?? tracked?.bin_range?.max ?? null;
        const activeBin = binData?.poolActiveBinId ?? tracked?.bin_range?.active ?? null;
        const lpData = lpAgentByPosition[positionAddress] || null;

        const ageFromState = tracked?.deployed_at
          ? Math.floor((Date.now() - new Date(tracked.deployed_at).getTime()) / 60000)
          : null;
        const reportedPnlPct = lpData
          ? parseFloat(config.management.solMode ? (lpData.pnl?.percentNative || 0) : (lpData.pnl?.percent || 0))
          : binData
            ? parseFloat(config.management.solMode ? (binData.pnlSolPctChange || 0) : (binData.pnlPctChange || 0))
            : null;
        const derivedPnlPct = lpData
          ? deriveLpAgentPnlPct(lpData, config.management.solMode)
          : binData
            ? deriveOpenPnlPct(binData, config.management.solMode)
            : null;
        const pnlPctDiff = reportedPnlPct != null && derivedPnlPct != null
          ? Math.abs(reportedPnlPct - derivedPnlPct)
          : null;
        const pnlPctSuspicious = pnlPctDiff != null && pnlPctDiff > (config.management.pnlSanityMaxDiffPct ?? 5);
        if (pnlPctSuspicious) {
          log("positions_warn", `Suspicious pnl_pct for ${positionAddress.slice(0, 8)}: reported=${reportedPnlPct.toFixed(2)} derived=${derivedPnlPct.toFixed(2)} diff=${pnlPctDiff.toFixed(2)}`);
        }

        positions.push({
          position:           positionAddress,
          pool:               pool.poolAddress,
          pair:               tracked?.pool_name || `${pool.tokenX}/${pool.tokenY}`,
          base_mint:          pool.tokenXMint,
          lower_bin:          lowerBin,
          upper_bin:          upperBin,
          active_bin:         activeBin,
          in_range:           binData ? !binData.isOutOfRange : !isOOR,
          unclaimed_fees_usd: lpData
            ? Math.round((
                config.management.solMode
                  ? safeNum(lpData.unCollectedFeeNative)
                  : safeNum(lpData.unCollectedFee)
              ) * 10000) / 10000
            : binData
            ? Math.round((
                config.management.solMode
                  ? parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenX?.amountSol || 0) + parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenY?.amountSol || 0)
                  : parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenX?.usd || 0) + parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenY?.usd || 0)
              ) * 10000) / 10000
            : null,
          total_value_usd:    lpData
            ? Math.round((
                config.management.solMode
                  ? safeNum(lpData.valueNative)
                  : safeNum(lpData.value)
              ) * 10000) / 10000
            : binData
            ? Math.round((
                config.management.solMode
                  ? parseFloat(binData.unrealizedPnl?.balancesSol || 0)
                  : parseFloat(binData.unrealizedPnl?.balances || 0)
              ) * 10000) / 10000
            : null,
          // Always-USD fields for internal accounting and lesson recording.
          total_value_true_usd: lpData
            ? Math.round(safeNum(lpData.value) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(binData.unrealizedPnl?.balances || 0) * 10000) / 10000
            : null,
          collected_fees_usd: lpData
            ? Math.round((
                config.management.solMode
                  ? safeNum(lpData.collectedFeeNative)
                  : safeNum(lpData.collectedFee)
              ) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(config.management.solMode ? (binData.allTimeFees?.total?.sol || 0) : (binData.allTimeFees?.total?.usd || 0)) * 10000) / 10000
            : null,
          collected_fees_true_usd: lpData
            ? Math.round(safeNum(lpData.collectedFee) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(binData.allTimeFees?.total?.usd || 0) * 10000) / 10000
            : null,
          pnl_usd:            lpData
            ? Math.round((
                config.management.solMode
                  ? safeNum(lpData.pnl?.valueNative)
                  : safeNum(lpData.pnl?.value)
              ) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(config.management.solMode ? (binData.pnlSol || 0) : (binData.pnlUsd || 0)) * 10000) / 10000
            : null,
          pnl_true_usd:       lpData
            ? Math.round(safeNum(lpData.pnl?.value) * 10000) / 10000
            : binData
            ? Math.round(parseFloat(binData.pnlUsd || 0) * 10000) / 10000
            : null,
          pnl_pct:            (lpData || binData)
            ? Math.round(reportedPnlPct * 100) / 100
            : null,
          pnl_pct_derived:    derivedPnlPct != null ? Math.round(derivedPnlPct * 100) / 100 : null,
          pnl_pct_diff:       pnlPctDiff != null ? Math.round(pnlPctDiff * 100) / 100 : null,
          pnl_pct_suspicious: !!pnlPctSuspicious,
          unclaimed_fees_true_usd: lpData
            ? Math.round(safeNum(lpData.unCollectedFee) * 10000) / 10000
            : binData
            ? Math.round((parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenX?.usd || 0) + parseFloat(binData.unrealizedPnl?.unclaimedFeeTokenY?.usd || 0)) * 10000) / 10000
            : null,
          fee_per_tvl_24h:    binData
            ? Math.round(parseFloat(binData.feePerTvl24h || 0) * 100) / 100
            : null,
          age_minutes:        binData?.createdAt ? Math.floor((Date.now() - binData.createdAt * 1000) / 60000) : ageFromState,
          minutes_out_of_range: minutesOutOfRange(positionAddress),
          instruction:        tracked?.instruction ?? null,
        });
      }
    }

    const result = await appendPaperPositions({
      wallet: walletAddress,
      total_positions: positions.length,
      positions,
      source: "meteora",
    }, useLocalWallet);
    if (useLocalWallet) {
      syncOpenPositions(positions.map(p => p.position));
      _positionsCache = result;
      _positionsCacheAt = Date.now();
    }
    return result;
  } catch (error) {
    log("positions_error", `Portfolio fetch failed: ${error.stack || error.message}`);
    return { wallet: walletAddress, total_positions: 0, positions: [], error: error.message };
  } finally {
    if (useLocalWallet) _positionsInflight = null;
  }
  };

  if (useLocalWallet) {
    _positionsInflight = loadPositions();
    return _positionsInflight;
  }

  return loadPositions();
}

// ─── Get Positions for Any Wallet ─────────────────────────────
export async function getWalletPositions({ wallet_address }) {
  try {
    const DLMM_PROGRAM = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");

    const accounts = await getConnection().getProgramAccounts(DLMM_PROGRAM, {
      filters: [{ memcmp: { offset: 40, bytes: new PublicKey(wallet_address).toBase58() } }],
    });

    if (accounts.length === 0) {
      return { wallet: wallet_address, total_positions: 0, positions: [] };
    }

    const raw = accounts.map((acc) => ({
      position: acc.pubkey.toBase58(),
      pool: new PublicKey(acc.account.data.slice(8, 40)).toBase58(),
    }));

    // Enrich with PnL API
    const uniquePools = [...new Set(raw.map((r) => r.pool))];
    const pnlMaps = await Promise.all(uniquePools.map((pool) => fetchDlmmPnlForPool(pool, wallet_address)));
    const pnlByPool = {};
    uniquePools.forEach((pool, i) => { pnlByPool[pool] = pnlMaps[i]; });

    const positions = raw.map((r) => {
      const p = pnlByPool[r.pool]?.[r.position] || null;
      const solMode = config.management.solMode;
      const unclaimedValue = p
        ? solMode
          ? safeNum(p.unrealizedPnl?.unclaimedFeeTokenX?.amountSol) + safeNum(p.unrealizedPnl?.unclaimedFeeTokenY?.amountSol)
          : safeNum(p.unrealizedPnl?.unclaimedFeeTokenX?.usd) + safeNum(p.unrealizedPnl?.unclaimedFeeTokenY?.usd)
        : 0;
      const currentValue = p
        ? solMode
          ? safeNum(p.unrealizedPnl?.balancesSol)
          : safeNum(p.unrealizedPnl?.balances)
        : 0;
      const reportedPnlPct = p
        ? solMode
          ? maybeNum(p.pnlSolPctChange)
          : maybeNum(p.pnlPctChange)
        : null;
      const derivedPnlPct = p ? deriveOpenPnlPct(p, solMode) : null;

      return {
        position:           r.position,
        pool:               r.pool,
        lower_bin:          p?.lowerBinId      ?? null,
        upper_bin:          p?.upperBinId      ?? null,
        active_bin:         p?.poolActiveBinId ?? null,
        in_range:           p ? !p.isOutOfRange : null,
        unclaimed_fees_usd: roundNum(unclaimedValue, 4),
        total_value_usd:    roundNum(currentValue, 4),
        pnl_usd:            roundNum(p ? (solMode ? p.pnlSol : p.pnlUsd) : 0, 4),
        pnl_pct:            roundNum(reportedPnlPct ?? derivedPnlPct ?? 0, 2),
        age_minutes:        p?.createdAt ? Math.floor((Date.now() - p.createdAt * 1000) / 60000) : null,
      };
    });

    return { wallet: wallet_address, total_positions: positions.length, positions };
  } catch (error) {
    log("wallet_positions_error", error.message);
    return { wallet: wallet_address, total_positions: 0, positions: [], error: error.message };
  }
}

// ─── Search Pools by Query ─────────────────────────────────────
export async function searchPools({ query, limit = 10 }) {
  const url = `https://dlmm.datapi.meteora.ag/pools?query=${encodeURIComponent(query)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Pool search API error: ${res.status} ${res.statusText}`);
  const data = await res.json();
  const pools = (Array.isArray(data) ? data : data.data || []).slice(0, limit);
  return {
    query,
    total: pools.length,
    pools: pools.map((p) => ({
      pool: p.address || p.pool_address,
      name: p.name,
      bin_step: p.bin_step ?? p.dlmm_params?.bin_step,
      fee_pct: p.base_fee_percentage ?? p.fee_pct,
      tvl: p.liquidity,
      volume_24h: p.trade_volume_24h,
      token_x: { symbol: p.mint_x_symbol ?? p.token_x?.symbol, mint: p.mint_x ?? p.token_x?.address },
      token_y: { symbol: p.mint_y_symbol ?? p.token_y?.symbol, mint: p.mint_y ?? p.token_y?.address },
    })),
  };
}

// ─── Dynamic Priority Fees & Jito Bundle Sender (Production-Hardened) ─────

const COMPUTE_BUDGET_PROGRAM_ID = "ComputeBudget111111111111111111111111111111";

/**
 * Remove all existing ComputeBudgetProgram instructions from a legacy Transaction.
 * This prevents duplicate compute budget instructions when we prepend our own.
 */
function stripComputeBudgetInstructions(transaction) {
  transaction.instructions = transaction.instructions.filter(
    (ix) => ix.programId.toBase58() !== COMPUTE_BUDGET_PROGRAM_ID
  );
}

/**
 * Extract all unique account keys from a legacy Transaction's instructions.
 * Used for Helius priority fee estimation to get accurate per-account fees.
 */
function extractAccountKeys(transaction) {
  const keys = new Set();
  for (const ix of transaction.instructions) {
    keys.add(ix.programId.toBase58());
    for (const meta of ix.keys) {
      keys.add(meta.pubkey.toBase58());
    }
  }
  return [...keys];
}

/**
 * Fetch dynamic priority fee from Helius RPC.
 * Optionally includes account keys for more accurate estimation.
 * Clamps result between 10,000 and 1,000,000 microLamports/CU.
 */
async function getDynamicPriorityFee(connection, accountKeys = []) {
  const fallback = parseInt(process.env.PRIORITY_FEE_MICROLAMPORTS || "50000", 10) || 50000;
  try {
    const url = process.env.RPC_URL || connection.rpcEndpoint || connection._rpcEndpoint;
    const params = [{ options: { recommended: true } }];
    if (accountKeys.length > 0) {
      params[0].accountKeys = accountKeys;
    }
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "helius-fee",
        method: "getPriorityFeeEstimate",
        params,
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const json = await response.json();
    if (json.error) throw new Error(json.error.message || JSON.stringify(json.error));
    const fee = json.result?.priorityFeeEstimate;
    if (fee != null && Number.isFinite(fee)) {
      const parsedFee = Math.round(fee);
      const clampedFee = Math.min(Math.max(parsedFee, 10000), 1000000);
      log("priority_fee", `Dynamic priority fee: ${clampedFee} µLamports/CU (Helius recommended: ${parsedFee}, accounts: ${accountKeys.length})`);
      return clampedFee;
    }
  } catch (e) {
    log("priority_fee_warn", `Failed to get dynamic priority fee: ${e.message}. Using fallback ${fallback} µLamports/CU.`);
  }
  return fallback;
}

/**
 * Extract signature from a signed transaction (legacy or versioned).
 */
function getTxSignature(tx) {
  if (tx instanceof VersionedTransaction) {
    return tx.signatures?.[0] ? bs58.encode(tx.signatures[0]) : null;
  }
  const sigBuffer = tx.signature || (tx.signatures && tx.signatures[0] && tx.signatures[0].signature);
  return sigBuffer ? bs58.encode(sigBuffer) : null;
}

// Deduplicated Jito tip accounts (unique, verified addresses)
const JITO_TIP_ACCOUNTS = [
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4bVqkfRtQ3NurdFp2LHTDso",
  "Cw8CFyM9KHt8GMA3b1cGRbE2gEZFdDBze9v1jfRqkaFY",
  "ADaUMid9yfUytqMBgopwjb2DTLSbKMfaSxPAFnLzJRQi",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
  "ADuUkR4vqLGMrBfyKAvUvXnoZ8htVxoYFAmZ7MaB6qyS",
  "DttWaMuVvTiDuNxVRCjEkng4PGjXMSHLAbEa4VkGenah",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
];

/**
 * Production-hardened sendAndConfirmTransaction.
 *
 * Features:
 * - VersionedTransaction detection → explicit error
 * - Signer validation (non-empty array, fee payer preservation)
 * - Strip existing ComputeBudget instructions to avoid duplicates
 * - Env-configurable compute unit limit and skip preflight
 * - Account-key-based Helius dynamic fee estimation
 * - Jito bundle with base64 encoding and tip clamping
 * - No-tip fallback: rebuilds tx without tip when Jito fails
 * - Clean timeout error on blockhash expiry
 */
async function sendAndConfirmTransaction(connection, transaction, signers, options) {
  // ─── Type Validation ───────────────────────────────────────────
  if (transaction instanceof VersionedTransaction) {
    throw new Error(
      "VersionedTransaction is not supported by this sendAndConfirmTransaction wrapper. " +
      "VersionedTransaction cannot have ComputeBudget instructions injected safely without " +
      "decompiling Address Lookup Tables. Use a VersionedTransaction-compatible dispatcher."
    );
  }
  if (!(transaction instanceof Transaction)) {
    throw new Error(
      `sendAndConfirmTransaction received unexpected type: ${typeof transaction}. ` +
      `Expected a legacy Transaction instance.`
    );
  }

  // ─── Signer Validation ─────────────────────────────────────────
  if (!Array.isArray(signers) || signers.length === 0) {
    throw new Error("sendAndConfirmTransaction requires at least one signer.");
  }
  for (let i = 0; i < signers.length; i++) {
    if (!signers[i]?.publicKey || typeof signers[i].publicKey.toBase58 !== "function") {
      throw new Error(`signers[${i}] is not a valid Keypair (missing publicKey).`);
    }
  }

  // ─── Strip Existing Compute Budget Instructions ────────────────
  stripComputeBudgetInstructions(transaction);

  // ─── Extract Account Keys for Fee Estimation ───────────────────
  const accountKeys = extractAccountKeys(transaction);
  const microLamports = await getDynamicPriorityFee(connection, accountKeys);
  const computeUnitLimit = parseInt(process.env.COMPUTE_UNIT_LIMIT || "600000", 10) || 600000;

  // ─── Jito Configuration ────────────────────────────────────────
  const jitoEnabled = process.env.JITO_TIPPING_ENABLED === "true";
  const jitoFallbackToRpc = process.env.JITO_FALLBACK_TO_RPC !== "false"; // default true
  const jitoMaxTipSol = parseFloat(process.env.JITO_MAX_TIP_SOL || "0.01");
  const jitoTipSolRaw = parseFloat(process.env.JITO_TIP_AMOUNT_SOL || "0.001");
  const jitoTipSol = Math.min(Math.max(jitoTipSolRaw, 0), jitoMaxTipSol);

  // ─── Preserve Fee Payer ────────────────────────────────────────
  const feePayer = transaction.feePayer || signers[0].publicKey;

  const isDryRun = process.env.DRY_RUN === "true";
  const skipPreflight = process.env.SKIP_PREFLIGHT
    ? process.env.SKIP_PREFLIGHT !== "false"
    : !isDryRun;

  /**
   * Build a fresh Transaction with compute budget + optional Jito tip.
   * Returns { tx, tipped } where `tipped` indicates if a Jito tip was included.
   */
  async function buildTx(includeTip) {
    const tx = new Transaction();
    // Prepend compute budget instructions at the beginning
    tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnitLimit }));
    tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: Math.round(microLamports) }));

    let tipped = false;
    if (includeTip && jitoEnabled && jitoTipSol > 0) {
      const tipAccount = JITO_TIP_ACCOUNTS[Math.floor(Math.random() * JITO_TIP_ACCOUNTS.length)];
      const tipAmountLamports = Math.floor(jitoTipSol * 1e9);
      log("jito", `Adding Jito tip: ${jitoTipSol} SOL (clamped max ${jitoMaxTipSol}) → ${tipAccount.slice(0, 8)}…`);
      tx.add(SystemProgram.transfer({
        fromPubkey: feePayer,
        toPubkey: new PublicKey(tipAccount),
        lamports: tipAmountLamports,
      }));
      tipped = true;
    }

    // Append original instructions (compute budget already stripped)
    tx.add(...transaction.instructions);

    const latestBlockhash = await connection.getLatestBlockhash("confirmed");
    tx.recentBlockhash = latestBlockhash.blockhash;
    tx.feePayer = feePayer;
    tx.sign(...signers);

    return { tx, tipped, latestBlockhash };
  }

  // ─── Attempt 1: Jito Bundle (if enabled) ───────────────────────
  if (jitoEnabled && jitoTipSol > 0) {
    try {
      const { tx: tippedTx, latestBlockhash } = await buildTx(true);
      const serialized = tippedTx.serialize();
      const txBase64 = Buffer.from(serialized).toString("base64");
      const signature = getTxSignature(tippedTx);

      log("jito", `Sending via Jito Bundle (sig: ${signature?.slice(0, 12)}…)`);

      const response = await fetch("https://mainnet.block-engine.jito.wtf/api/v1/bundles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "sendBundle",
          params: [[txBase64], { encoding: "base64" }],
        }),
        signal: AbortSignal.timeout(10000),
      });

      if (!response.ok) {
        throw new Error(`Jito HTTP ${response.status}`);
      }

      const resJson = await response.json();
      if (resJson.error) {
        throw new Error(`Jito RPC: ${JSON.stringify(resJson.error)}`);
      }

      log("jito", `Bundle accepted. ID: ${resJson.result}. Confirming…`);

      const confirmation = await connection.confirmTransaction({
        signature,
        blockhash: latestBlockhash.blockhash,
        lastValidBlockHeight: latestBlockhash.lastValidBlockHeight,
      }, "confirmed");

      if (confirmation.value.err) {
        throw new Error(`Jito tx failed on-chain: ${JSON.stringify(confirmation.value.err)}`);
      }

      log("jito", `✓ Confirmed via Jito! Signature: ${signature}`);
      return signature;
    } catch (e) {
      if (!jitoFallbackToRpc) {
        throw new Error(`Jito bundle failed and JITO_FALLBACK_TO_RPC=false: ${e.message}`);
      }
      log("jito_warn", `Jito bundle failed: ${e.message}. Rebuilding tx WITHOUT tip for RPC fallback…`);
    }
  }

  // ─── Attempt 2: Standard RPC (no Jito tip) ─────────────────────
  const { tx: rpcTx, latestBlockhash } = await buildTx(false);
  const serialized = rpcTx.serialize();
  const signature = getTxSignature(rpcTx);

  log("rpc", `Sending via RPC (fee: ${microLamports} µLamports/CU, CU: ${computeUnitLimit}, preflight: ${!skipPreflight}, sig: ${signature?.slice(0, 12)}…)`);

  const txHash = await connection.sendRawTransaction(serialized, {
    skipPreflight,
    maxRetries: 3,
  });

  const confirmation = await connection.confirmTransaction({
    signature: txHash,
    blockhash: latestBlockhash.blockhash,
    lastValidBlockHeight: latestBlockhash.lastValidBlockHeight,
  }, "confirmed");

  if (confirmation.value.err) {
    throw new Error(`Transaction failed on-chain: ${JSON.stringify(confirmation.value.err)}`);
  }

  log("rpc", `✓ Confirmed via RPC! Signature: ${txHash}`);
  return txHash;
}

// ─── Claim Fees ────────────────────────────────────────────────
export async function claimFees({ position_address }) {
  position_address = normalizeMint(position_address);
  if (process.env.DRY_RUN === "true") {
    return { dry_run: true, would_claim: position_address, message: "DRY RUN — no transaction sent" };
  }

  const tracked = getTrackedPosition(position_address);
  if (tracked?.closed) {
    return { success: false, error: "Position already closed — fees were claimed during close" };
  }

  try {
    log("claim", `Claiming fees for position: ${position_address}`);
    const wallet = getWallet();
    const poolAddress = await lookupPoolForPosition(position_address, wallet.publicKey.toString());
    // Clear cached pool so SDK loads fresh position fee state
    poolCache.delete(poolAddress.toString());
    const pool = await getPool(poolAddress);

    const positionData = await pool.getPosition(new PublicKey(position_address));
    const txs = await pool.claimSwapFee({
      owner: wallet.publicKey,
      position: positionData,
    });

    if (!txs || txs.length === 0) {
      return { success: false, error: "No fees to claim — transaction is empty" };
    }

    const txHashes = [];
    for (const tx of txs) {
      const txHash = await sendAndConfirmTransaction(getConnection(), tx, [wallet]);
      txHashes.push(txHash);
    }
    log("claim", `SUCCESS txs: ${txHashes.join(", ")}`);
    _positionsCacheAt = 0; // invalidate cache after claim
    recordClaim(position_address);

    return { success: true, position: position_address, txs: txHashes, base_mint: pool.lbPair.tokenXMint.toString() };
  } catch (error) {
    log("claim_error", error.message);
    return { success: false, error: error.message };
  }
}

// ─── Close Position ────────────────────────────────────────────
export async function closePosition({ position_address, reason }) {
  position_address = normalizeMint(position_address);
  const tracked = getTrackedPosition(position_address);
  if (tracked?.paper) {
    return closePaperPosition(tracked, reason || "paper close");
  }
  if (process.env.DRY_RUN === "true") {
    return { dry_run: true, would_close: position_address, message: "DRY RUN — no transaction sent" };
  }

  try {
    log("close", `Closing position: ${position_address}`);
    const wallet = getWallet();
    const poolAddress = await lookupPoolForPosition(position_address, wallet.publicKey.toString());
    const poolMeta = await getPoolMetadata(poolAddress);
    if (shouldUseLpAgentRelay()) {
      let relaySubmitted = false;
      try {
      const pool = await getPool(poolAddress);
      const relayAllowedDebitMints = [
        pool.lbPair.tokenXMint.toString(),
        pool.lbPair.tokenYMint.toString(),
        config.tokens.SOL,
      ];
      const livePositions = await getMyPositions({ force: true, silent: true });
      const livePosition = livePositions?.positions?.find((position) => position.position === position_address);
      const closeFromBinId = livePosition?.lower_bin ?? tracked?.bin_range?.min ?? -887272;
      const closeToBinId = livePosition?.upper_bin ?? tracked?.bin_range?.max ?? 887272;
      const closeOutput = "allToken1";

      const order = await agentMeridianJson("/execution/zap-out/order", {
        method: "POST",
        headers: getAgentMeridianHeaders({ json: true }),
        body: JSON.stringify({
          agentId: getAgentIdForRequests(),
          idempotencyKey: `close:${position_address}:10000`,
          positionId: position_address,
          owner: wallet.publicKey.toString(),
          bps: 10000,
          slippageBps: 5000,
          output: closeOutput,
          provider: "OKX",
          type: "meteora",
          fromBinId: closeFromBinId,
          toBinId: closeToBinId,
        }),
      });

      const closeUnsigned = order?.order?.transactions?.close || [];
      const swapUnsigned = order?.order?.transactions?.swap || [];
      if (closeUnsigned.length + swapUnsigned.length === 0) {
        throw new Error("LPAgent close order returned no transactions. Check the position, selected output, and relay order response.");
      }

      const closeSigned = await signAndSimulateRelayTransactions(closeUnsigned, wallet, {
        label: "zap-out close",
        allowedDebitMints: relayAllowedDebitMints,
        maxSolLoss: 0.05,
        requiredStaticAccounts: [wallet.publicKey.toString(), position_address],
      });
      const swapSigned = await signAndSimulateRelayTransactions(swapUnsigned, wallet, {
        label: "zap-out swap",
        allowedDebitMints: relayAllowedDebitMints,
        maxSolLoss: 0.05,
        requiredStaticAccounts: [wallet.publicKey.toString()],
      });

      relaySubmitted = true;
      const submit = await agentMeridianJson("/execution/zap-out/submit", {
        method: "POST",
        headers: getAgentMeridianHeaders({ json: true }),
        body: JSON.stringify({
          requestId: order.requestId,
          lastValidBlockHeight: order?.order?.lastValidBlockHeight,
          transactions: {
            close: closeSigned,
            swap: swapSigned,
          },
        }),
      });

      const claimTxHashes = [];
      const closeTxHashes = normalizeExecutionSignatures(submit);
      const txHashes = [...claimTxHashes, ...closeTxHashes];

      await new Promise((resolve) => setTimeout(resolve, 5000));
      _positionsCacheAt = 0;

      let closedConfirmed = false;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const refreshed = await getMyPositions({ force: true, silent: true });
          const stillOpen = refreshed?.positions?.some((p) => p.position === position_address);
          if (!stillOpen) {
            closedConfirmed = true;
            break;
          }
          log("close_warn", `Relay close still appears open after submit (attempt ${attempt + 1}/4)`);
        } catch (e) {
          log("close_warn", `Relay close verification failed (attempt ${attempt + 1}/4): ${e.message}`);
        }
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 3000));
      }

      if (!closedConfirmed) {
        return {
          success: false,
          error: "Close submit succeeded but position still appears open after verification window",
          position: position_address,
          pool: poolAddress,
          close_txs: closeTxHashes,
          txs: txHashes,
        };
      }

      recordClose(position_address, reason || "agent decision");

      if (tracked) {
        const deployedAt = new Date(tracked.deployed_at).getTime();
        const minutesHeld = Math.floor((Date.now() - deployedAt) / 60000);
        let minutesOOR = 0;
        if (tracked.out_of_range_since) {
          minutesOOR = Math.floor((Date.now() - new Date(tracked.out_of_range_since).getTime()) / 60000);
        }

        let pnlUsd = 0;
        let pnlTrueUsd = 0;
        let pnlPct = 0;
        let finalValueUsd = 0;
        let initialUsd = 0;
        let feesUsd = tracked.total_fees_claimed_usd || 0;
        try {
          const closedUrl = `https://dlmm.datapi.meteora.ag/positions/${poolAddress}/pnl?user=${wallet.publicKey.toString()}&status=closed&pageSize=50&page=1`;
          for (let attempt = 0; attempt < 6; attempt++) {
            const res = await fetch(closedUrl);
            if (res.ok) {
              const data = await res.json();
              const posEntry = (data.positions || []).find((entry) => entry.positionAddress === position_address);
              if (posEntry) {
                pnlTrueUsd = safeNum(posEntry.pnlUsd);
                pnlUsd = config.management.solMode ? getClosedPnlValue(posEntry, true) : pnlTrueUsd;
                pnlPct = getClosedPnlPct(posEntry, config.management.solMode);
                finalValueUsd = parseFloat(posEntry.allTimeWithdrawals?.total?.usd || 0);
                initialUsd = parseFloat(posEntry.allTimeDeposits?.total?.usd || 0);
                feesUsd = parseFloat(posEntry.allTimeFees?.total?.usd || 0) || feesUsd;
                break;
              }
            }
            if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 5000));
          }
        } catch (e) {
          log("close_warn", `Relay closed PnL fetch failed: ${e.message}`);
        }

        const closeBaseMint = livePosition?.base_mint || pool.lbPair.tokenXMint.toString();
        const signalSnapshot = resolvePerformanceSignalSnapshot({
          poolAddress,
          baseMint: closeBaseMint,
          tracked,
        });

        let exitMarket = {};
        try {
          const { default: fetch } = await import("node-fetch").catch(() => ({ default: globalThis.fetch }));
          const exitDetail = await fetch(`https://pool-discovery-api.datapi.meteora.ag/pools?page_size=1&filter_by=${encodeURIComponent(`pool_address=${poolAddress}`)}&timeframe=${encodeURIComponent(config.screening?.timeframe || "5m")}`).then(r => r.json()).catch(() => null);
          const ep = exitDetail?.data?.[0];
          if (ep) {
            exitMarket = {
              exit_mcap: parseFloat(ep?.token_x?.market_cap) || null,
              exit_tvl: parseFloat(ep?.tvl ?? ep?.active_tvl) || null,
              exit_volume: parseFloat(ep?.volume) || null,
            };
          }
        } catch { /* non-blocking */ }

        await recordPerformance({
          position: position_address,
          pool: poolAddress,
          pool_name: tracked.pool_name || poolMeta.name || poolAddress.slice(0, 8),
          base_mint: closeBaseMint,
          strategy: tracked.strategy,
          bin_range: tracked.bin_range,
          bin_step: tracked.bin_step || null,
          volatility: tracked.volatility ?? null,
          fee_tvl_ratio: tracked.fee_tvl_ratio || null,
          organic_score: tracked.organic_score || null,
          amount_sol: tracked.amount_sol,
          fees_earned_usd: feesUsd,
          final_value_usd: finalValueUsd,
          initial_value_usd: initialUsd,
          minutes_in_range: minutesHeld - minutesOOR,
          minutes_held: minutesHeld,
          close_reason: reason || "agent decision",
          signal_snapshot: signalSnapshot,
          entry_mcap: tracked.entry_mcap ?? null,
          entry_tvl: tracked.entry_tvl ?? null,
          entry_volume: tracked.entry_volume ?? null,
          entry_holders: tracked.entry_holders ?? null,
          ...exitMarket,
        });

        appendDecision({
          type: "close",
          actor: "MANAGER",
          pool: poolAddress,
          pool_name: tracked.pool_name || poolMeta.name || poolAddress.slice(0, 8),
          position: position_address,
          summary: `Relay closed at ${pnlPct.toFixed(2)}%`,
          reason: reason || "agent decision",
          risks: [
            minutesOOR > 0 ? `out of range ${minutesOOR}m` : null,
            tracked.volatility != null ? `volatility ${tracked.volatility}` : null,
          ].filter(Boolean),
          metrics: {
            pnl_usd: pnlUsd,
            pnl_pct: pnlPct,
            fees_usd: feesUsd,
            minutes_held: minutesHeld,
          },
        });

        return {
          success: true,
          relay: true,
          request_id: order.requestId,
          position: position_address,
          pool: poolAddress,
          pool_name: tracked.pool_name || poolMeta.name || null,
          claim_txs: claimTxHashes,
          close_txs: closeTxHashes,
          txs: txHashes,
          pnl_usd: pnlUsd,
          pnl_pct: pnlPct,
          base_mint: closeBaseMint,
        };
      }

      appendDecision({
        type: "close",
        actor: "MANAGER",
        pool: poolAddress,
        pool_name: poolMeta.name || poolAddress.slice(0, 8),
        position: position_address,
        summary: "Relay closed position",
        reason: reason || "agent decision",
        metrics: {},
      });

      return {
        success: true,
        relay: true,
        request_id: order.requestId,
        position: position_address,
        pool: poolAddress,
        pool_name: poolMeta.name || null,
        claim_txs: claimTxHashes,
        close_txs: closeTxHashes,
        txs: txHashes,
        base_mint: livePosition?.base_mint || null,
      };
      } catch (relayError) {
        if (relaySubmitted) throw relayError;
        log("close_warn", `Relay zap-out failed before submit; falling back to local close + Jupiter autoswap: ${relayError.message}`);
      }
    }

    // Clear cached pool so SDK loads fresh position fee state
    poolCache.delete(poolAddress.toString());
    const pool = await getPool(poolAddress);

    const positionPubKey = new PublicKey(position_address);
    const claimTxHashes = [];
    const closeTxHashes = [];

    // ─── Step 1: Claim Fees (to clear account state) ───────────
    const recentlyClaimed = tracked?.last_claim_at && (Date.now() - new Date(tracked.last_claim_at).getTime()) < 60_000;
    try {
      if (recentlyClaimed) {
        log("close", `Step 1: Skipping claim — fees already claimed ${Math.round((Date.now() - new Date(tracked.last_claim_at).getTime()) / 1000)}s ago`);
      } else {
        log("close", `Step 1: Claiming fees for ${position_address}`);
        const positionData = await pool.getPosition(positionPubKey);
        const claimTxs = await pool.claimSwapFee({
          owner: wallet.publicKey,
          position: positionData,
        });
        if (claimTxs && claimTxs.length > 0) {
          for (const tx of claimTxs) {
            const claimHash = await sendAndConfirmTransaction(getConnection(), tx, [wallet]);
            claimTxHashes.push(claimHash);
          }
          log("close", `Step 1 OK (claim only): ${claimTxHashes.join(", ")}`);
        }
      }
    } catch (e) {
      log("close_warn", `Step 1 (Claim) failed or nothing to claim: ${e.message}`);
    }

    // ─── Step 2: Remove Liquidity & Close ──────────────────────
    let hasLiquidity = false;
    let closeFromBinId = -887272;
    let closeToBinId = 887272;
    try {
      const positionDataForClose = await pool.getPosition(positionPubKey);
      const processed = positionDataForClose?.positionData;
      if (processed) {
        closeFromBinId = processed.lowerBinId ?? closeFromBinId;
        closeToBinId = processed.upperBinId ?? closeToBinId;
        const bins = Array.isArray(processed.positionBinData) ? processed.positionBinData : [];
        hasLiquidity = bins.some((bin) => new BN(bin.positionLiquidity || "0").gt(new BN(0)));
      }
    } catch (e) {
      log("close_warn", `Could not check liquidity state: ${e.message}`);
    }

    if (hasLiquidity) {
      log("close", `Step 2: Removing liquidity and closing account`);
      const closeTx = await pool.removeLiquidity({
        user: wallet.publicKey,
        position: positionPubKey,
        fromBinId: closeFromBinId,
        toBinId: closeToBinId,
        bps: new BN(10000),
        shouldClaimAndClose: true,
      });

      for (const tx of Array.isArray(closeTx) ? closeTx : [closeTx]) {
        const txHash = await sendAndConfirmTransaction(getConnection(), tx, [wallet]);
        closeTxHashes.push(txHash);
      }
    } else {
      log("close", `Step 2: No position liquidity detected, closing account`);
      const closeTx = await pool.closePosition({
        owner: wallet.publicKey,
        position: { publicKey: positionPubKey },
      });
      const txHash = await sendAndConfirmTransaction(getConnection(), closeTx, [wallet]);
      closeTxHashes.push(txHash);
    }
    const txHashes = [...claimTxHashes, ...closeTxHashes];
    log("close", `Step 2 OK (close only): ${closeTxHashes.join(", ") || "none"}`);
    log("close", `SUCCESS txs: ${txHashes.join(", ")}`);
    // Wait for RPC to reflect withdrawn balances before returning — prevents
    // agent from seeing zero balance when attempting post-close swap
    await new Promise(r => setTimeout(r, 5000));
    _positionsCacheAt = 0;

    let closedConfirmed = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const refreshed = await getMyPositions({ force: true, silent: true });
        const stillOpen = refreshed?.positions?.some((p) => p.position === position_address);
        if (!stillOpen) {
          closedConfirmed = true;
          break;
        }
        log("close_warn", `Position ${position_address} still appears open after close txs (attempt ${attempt + 1}/4)`);
      } catch (e) {
        log("close_warn", `Close verification failed (attempt ${attempt + 1}/4): ${e.message}`);
      }
      if (attempt < 3) await new Promise((r) => setTimeout(r, 3000));
    }

    if (!closedConfirmed) {
      return {
        success: false,
        error: "Close transactions sent but position still appears open after verification window",
        position: position_address,
        pool: poolAddress,
        claim_txs: claimTxHashes,
        close_txs: closeTxHashes,
        txs: txHashes,
      };
    }

    recordClose(position_address, reason || "agent decision");

    // Record performance for learning
    if (tracked) {
      const deployedAt = new Date(tracked.deployed_at).getTime();
      const minutesHeld = Math.floor((Date.now() - deployedAt) / 60000);

      let minutesOOR = 0;
      if (tracked.out_of_range_since) {
        minutesOOR = Math.floor((Date.now() - new Date(tracked.out_of_range_since).getTime()) / 60000);
      }

      const shouldRejectClosedPnl = (pct, closeReasonText) => {
        if (!Number.isFinite(pct)) return false;
        const reasonText = String(closeReasonText || "").toLowerCase();
        const stopLossTriggered = reasonText.includes("stop loss");
        // Meteora sometimes briefly reports absurd closed pnl while the record is settling.
        // Trust legitimate stop-loss disasters, but reject obviously unsettled outliers otherwise.
        return !stopLossTriggered && pct <= -90;
      };

      // Fetch closed PnL from API — authoritative source after withdrawal settles
      let pnlUsd = 0;
      let pnlTrueUsd = 0;
      let pnlPct = 0;
      let finalValueUsd = 0;
      let initialUsd = 0;
      let feesUsd = tracked.total_fees_claimed_usd || 0;
      try {
        const closedUrl = `https://dlmm.datapi.meteora.ag/positions/${poolAddress}/pnl?user=${wallet.publicKey.toString()}&status=closed&pageSize=50&page=1`;
        for (let attempt = 0; attempt < 6; attempt++) {
          const res = await fetch(closedUrl);
          if (res.ok) {
            const data = await res.json();
            const posEntry = (data.positions || []).find(p => p.positionAddress === position_address);
            if (posEntry) {
              const nextPnlUsd = safeNum(posEntry.pnlUsd);
              const nextPnlValue = config.management.solMode ? getClosedPnlValue(posEntry, true) : nextPnlUsd;
              const nextPnlPct = getClosedPnlPct(posEntry, config.management.solMode);
              const nextFinalValueUsd = parseFloat(posEntry.allTimeWithdrawals?.total?.usd || 0);
              const nextInitialUsd = parseFloat(posEntry.allTimeDeposits?.total?.usd || 0);
              const nextFeesUsd = parseFloat(posEntry.allTimeFees?.total?.usd || 0) || feesUsd;

              if (shouldRejectClosedPnl(nextPnlPct, reason || tracked?.close_reason)) {
                log("close_warn", `Rejected unsettled closed PnL for ${position_address.slice(0, 8)} on attempt ${attempt + 1}/6: ${nextPnlPct.toFixed(2)}%`);
              } else {
                pnlTrueUsd    = nextPnlUsd;
                pnlUsd        = nextPnlValue;
                pnlPct        = nextPnlPct;
                finalValueUsd = nextFinalValueUsd;
                initialUsd    = nextInitialUsd;
                feesUsd       = nextFeesUsd;
                log("close", `Closed PnL from API: pnl=${pnlUsd.toFixed(2)} ${config.management.solMode ? "SOL" : "USD"} (${pnlPct.toFixed(2)}%), withdrawn=${finalValueUsd.toFixed(2)} USD, deposited=${initialUsd.toFixed(2)} USD`);
                break;
              }
            } else {
              log("close_warn", `Position not found in status=closed response (attempt ${attempt + 1}/6) — may still be settling`);
            }
          }
          if (attempt < 5) await new Promise((r) => setTimeout(r, 5000));
        }
      } catch (e) {
        log("close_warn", `Closed PnL fetch failed: ${e.message}`);
      }
      // Fallback to pre-close cache snapshot if closed API had no data
      if (finalValueUsd === 0) {
        const cachedPos = _positionsCache?.positions?.find(p => p.position === position_address);
        if (cachedPos) {
          pnlTrueUsd    = cachedPos.pnl_true_usd ?? (config.management.solMode ? 0 : cachedPos.pnl_usd) ?? 0;
          pnlUsd        = config.management.solMode ? (cachedPos.pnl_usd ?? 0) : pnlTrueUsd;
          pnlPct        = cachedPos.pnl_pct   ?? 0;
          feesUsd       = (cachedPos.collected_fees_true_usd || 0) + (cachedPos.unclaimed_fees_true_usd || 0);
          initialUsd    = tracked.initial_value_usd || 0;
          if (initialUsd > 0) {
            // Keep fallback internally consistent using USD-only cached metrics.
            finalValueUsd = Math.max(0, initialUsd + pnlTrueUsd - feesUsd);
            if (!config.management.solMode) pnlPct = (pnlTrueUsd / initialUsd) * 100;
          } else {
            finalValueUsd = cachedPos.total_value_true_usd ?? cachedPos.total_value_usd ?? 0;
            initialUsd = Math.max(0, finalValueUsd + feesUsd - pnlTrueUsd);
          }
          log("close_warn", `Using cached pnl fallback because closed API has not settled yet`);
        }
      }

      const closeBaseMint = pool.lbPair.tokenXMint.toString();
      const signalSnapshot = resolvePerformanceSignalSnapshot({
        poolAddress,
        baseMint: closeBaseMint,
        tracked,
      });

      let exitMarket = {};
      try {
        const exitDetail = await fetch(`https://pool-discovery-api.datapi.meteora.ag/pools?page_size=1&filter_by=${encodeURIComponent(`pool_address=${poolAddress}`)}&timeframe=${encodeURIComponent(config.screening?.timeframe || "5m")}`).then(r => r.json()).catch(() => null);
        const ep = exitDetail?.data?.[0];
        if (ep) {
          exitMarket = {
            exit_mcap: parseFloat(ep?.token_x?.market_cap) || null,
            exit_tvl: parseFloat(ep?.tvl ?? ep?.active_tvl) || null,
            exit_volume: parseFloat(ep?.volume) || null,
          };
        }
      } catch { /* non-blocking */ }

      await recordPerformance({
        position: position_address,
        pool: poolAddress,
        pool_name: tracked.pool_name || poolMeta.name || poolAddress.slice(0, 8),
        base_mint: closeBaseMint,
        strategy: tracked.strategy,
        bin_range: tracked.bin_range,
        bin_step: tracked.bin_step || null,
        volatility: tracked.volatility ?? null,
        fee_tvl_ratio: tracked.fee_tvl_ratio || null,
        organic_score: tracked.organic_score || null,
        amount_sol: tracked.amount_sol,
        fees_earned_usd: feesUsd,
        final_value_usd: finalValueUsd,
        initial_value_usd: initialUsd,
        minutes_in_range: minutesHeld - minutesOOR,
        minutes_held: minutesHeld,
        close_reason: reason || "agent decision",
        signal_snapshot: signalSnapshot,
        entry_mcap: tracked.entry_mcap ?? null,
        entry_tvl: tracked.entry_tvl ?? null,
        entry_volume: tracked.entry_volume ?? null,
        entry_holders: tracked.entry_holders ?? null,
        ...exitMarket,
      });

      appendDecision({
        type: "close",
        actor: "MANAGER",
        pool: poolAddress,
        pool_name: tracked.pool_name || poolMeta.name || poolAddress.slice(0, 8),
        position: position_address,
        summary: `Closed at ${pnlPct.toFixed(2)}%`,
        reason: reason || "agent decision",
        risks: [
          minutesOOR > 0 ? `out of range ${minutesOOR}m` : null,
          tracked.volatility != null ? `volatility ${tracked.volatility}` : null,
        ].filter(Boolean),
        metrics: {
          pnl_usd: pnlUsd,
          pnl_pct: pnlPct,
          fees_usd: feesUsd,
          minutes_held: minutesHeld,
        },
      });

      return {
        success: true,
        position: position_address,
        pool: poolAddress,
        pool_name: tracked.pool_name || poolMeta.name || null,
        claim_txs: claimTxHashes,
        close_txs: closeTxHashes,
        txs: txHashes,
        pnl_usd: pnlUsd,
        pnl_pct: pnlPct,
        base_mint: closeBaseMint,
      };
    }

    appendDecision({
      type: "close",
      actor: "MANAGER",
      pool: poolAddress,
      pool_name: poolMeta.name || poolAddress.slice(0, 8),
      position: position_address,
      summary: "Closed position",
      reason: reason || "agent decision",
      metrics: {},
    });

    return {
      success: true,
      position: position_address,
      pool: poolAddress,
      pool_name: poolMeta.name || null,
      claim_txs: claimTxHashes,
      close_txs: closeTxHashes,
      txs: txHashes,
      base_mint: pool.lbPair.tokenXMint.toString(),
    };
  } catch (error) {
    log("close_error", error.message);
    return { success: false, error: error.message };
  }
}

// ─── Helpers ──────────────────────────────────────────────────
async function lookupPoolForPosition(position_address, walletAddress) {
  // Check state registry first (fast path)
  const tracked = getTrackedPosition(position_address);
  if (tracked?.pool) return tracked.pool;

  // Check in-memory positions cache
  const cached = _positionsCache?.positions?.find((p) => p.position === position_address);
  if (cached?.pool) return cached.pool;

  // SDK scan (last resort)
  const { DLMM } = await getDLMM();
  const allPositions = await DLMM.getAllLbPairPositionsByUser(
    getConnection(),
    new PublicKey(walletAddress)
  );

  for (const [lbPairKey, positionData] of Object.entries(allPositions)) {
    for (const pos of positionData.lbPairPositionsData || []) {
      if (pos.publicKey.toString() === position_address) return lbPairKey;
    }
  }

  throw new Error(`Position ${position_address} not found in open positions`);
}
