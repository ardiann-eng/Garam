# Implementation Plan: Aggressive 1 SOL Compounding Strategy

## Context

User punya 1 SOL, mau compound agresif. Screening sudah bagus (5/6 profit). Masalah: **exit terlalu cepat + single-sided only** → hold 19 menit rata-rata, $0 fee earned, semua OOR dalam menit pertama.

**Root cause**: `tools/dlmm.js:1042` hard-blocks `amount_x > 0` → semua strategy single-sided SOL downside only. Plus Rule 3 instant-close saat pump above range tanpa sabar.

## Phase 1: Config — TIDAK DIUBAH

User sudah happy dengan config saat ini. Screening filters dan sizing tetap.

---

## Phase 2: Smart Exit Logic (code changes)

### A. Minimum Hold Time Guard
**File**: `index.js:getDeterministicCloseRule` (~1249)

Tambah di awal function — block ALL close rules (kecuali stop loss) sebelum minHoldMinutes:

```js
const minHoldMinutes = managementConfig.minHoldMinutes ?? 0;
if (minHoldMinutes > 0 && (position.age_minutes ?? 0) < minHoldMinutes) {
  if (!pnlSuspect && position.pnl_pct != null && position.pnl_pct <= managementConfig.stopLossPct) {
    return { action: "CLOSE", rule: 1, reason: "stop loss" };
  }
  return null; // Hold — too young
}
```

Config key baru: `"minHoldMinutes": 5`
Tambah ke CONFIG_MAP di `tools/executor.js` agar bisa di-update via tool/Telegram.

### B. OOR-Above Patience untuk Profitable Positions
**File**: `index.js:getDeterministicCloseRule` Rule 3 (~1269-1275)

Saat ini Rule 3 close **instant** jika `active_bin > upper_bin + outOfRangeBinsToClose`. Ini yang bikin 4/6 trades close dalam menit.

Ubah: kalau profitable DAN OOR above, tunggu `oorProfitExtraWaitMinutes` dulu. Token mungkin retrace.

```js
if (position.active_bin > position.upper_bin + managementConfig.outOfRangeBinsToClose) {
  if (!pnlSuspect && position.pnl_pct != null && position.pnl_pct > 0) {
    const extraWait = managementConfig.oorProfitExtraWaitMinutes ?? 5;
    if ((position.minutes_out_of_range ?? 0) < extraWait) return null;
  }
  return { action: "CLOSE", rule: 3, reason: `pumped far above range (waited ${position.minutes_out_of_range ?? 0}m)` };
}
```

Config key baru: `"oorProfitExtraWaitMinutes": 5`
Tambah ke CONFIG_MAP di `tools/executor.js`.

---

## Phase 3: Paper PnL Accuracy Fix

### File: `tools/dlmm.js:buildPaperPositionView` (~479-482)

**Problem**: Paper accrues fees even when OOR. Line 480-481 uses `ageMinutes` (total age), bukan time in-range. Ini bikin paper results misleading.

**Fix**: Track `cumulative_in_range_minutes` di state, increment only when `inRange === true`.

#### A. `state.js` — track in-range time
Di `markInRange` / `markOutOfRange` (atau di PnL poller), jika position `inRange`:
```js
pos.cumulative_in_range_minutes = (pos.cumulative_in_range_minutes ?? 0) + pollIntervalMinutes;
```

#### B. `tools/dlmm.js:buildPaperPositionView` — use tracked in-range time
```js
const inRangeMinutes = tracked.cumulative_in_range_minutes ?? ageMinutes;
const estimatedFeesUsd = initialUsd * feeRatio * (inRangeMinutes / 1440);
```

---

## Phase 4: Dual-Sided Spot Mode (game changer)

**Goal**: Deploy liquidity **kedua sisi** harga → earn fee dari swap dua arah. Infrastruktur sudah 90% ready (close, auto-swap, wide-range path semua sudah support dual amounts).

### Flow

```
Deploy 0.3 SOL (dualSidedSpotEnabled: true, ratio: 0.4)
  │
  ├─ 1. Hitung split: 0.12 SOL → token X, 0.18 SOL tetap
  │
  ├─ 2. Live mode: swapToken(SOL → baseMint, 0.12)
  │    Paper mode: simulate swap (deduct 0.12 SOL, estimate tokens received
  │                 via current price, apply 0.5% slippage estimate)
  │
  ├─ 3. Deploy spot strategy:
  │    • bins_below = defaultBinsBelow (dari config, e.g. 38)
  │    • bins_above = bins_below (symmetric)
  │    • totalXAmount = received tokens
  │    • totalYAmount = remaining SOL (0.18)
  │    • strategyType = Spot
  │
  ├─ 4. Track position with dual_sided: true, amount_x, paper_swap_price
  │
  └─ 5. On close:
       • Live: removeLiquidity (already returns both X+Y) → auto-swap X→SOL (existing)
       • Paper: credit paper wallet with PnL from both sides
```

### Files to modify (5 files):

#### A. `config.js` — new config keys + CONFIG_MAP wiring

**Config defaults** (add to config construction, ~line 100):
```js
dualSided: {
  enabled: u.dualSidedEnabled ?? false,
  swapRatio: clamp(Number(u.dualSidedSwapRatio ?? 0.4), 0.1, 0.5),
  slippageEstimatePct: Number(u.dualSidedSlippageEstimatePct ?? 0.5),
},
```

**User-config keys**: `dualSidedEnabled`, `dualSidedSwapRatio`, `dualSidedSlippageEstimatePct`

#### B. `tools/executor.js` — CONFIG_MAP + safety checks

**CONFIG_MAP entries** (add near line ~540):
```js
dualSidedEnabled: ["dualSided", "enabled", ["dualSidedEnabled"]],
dualSidedSwapRatio: ["dualSided", "swapRatio", ["dualSidedSwapRatio"]],
dualSidedSlippageEstimatePct: ["dualSided", "slippageEstimatePct", ["dualSidedSlippageEstimatePct"]],
```

**Safety check update** (`runSafetyChecks` case `deploy_position`, ~line 903):
- Jika `dualSidedEnabled && strategy === "spot"`:
  - Required balance = `deployAmountY * (1 + swapRatio) + gasReserve` (karena swap mengambil extra SOL)
  - Tapi sebenarnya `deployAmountY` sudah termasuk total, jadi cukup check `deployAmountY + gasReserve` (split terjadi di dalam deployPosition)

#### C. `tools/dlmm.js:deployPosition` (~line 1031-1078) — CORE CHANGE

**Step 1**: Setelah `finalAmountY` dihitung (~line 1037), tambah dual-sided logic:

```js
const isDualSided = config.dualSided?.enabled && activeStrategy === "spot";
let preSwapResult = null;

if (isDualSided) {
  const ratio = config.dualSided.swapRatio ?? 0.4;
  const swapSol = finalAmountY * ratio;
  const remainSol = finalAmountY - swapSol;

  if (process.env.DRY_RUN === "true" && isPaperTradingEnabled()) {
    // Paper: simulate swap using current price + slippage
    const slippage = config.dualSided.slippageEstimatePct ?? 0.5;
    const effectivePrice = activePrice * (1 + slippage / 100); // worse price
    const tokensReceived = (swapSol * SOL_PRICE_USD) / effectivePrice;
    // SOL_PRICE_USD from estimateInitialUsd or pool data
    preSwapResult = {
      paper: true,
      sol_spent: swapSol,
      tokens_received: tokensReceived,
      swap_price: effectivePrice,
      slippage_pct: slippage,
    };
  } else {
    // Live: actual Jupiter swap
    const swapRes = await swapToken({
      input_mint: config.tokens.SOL,
      output_mint: baseMint,
      amount: swapSol,
    });
    if (!swapRes?.success) {
      return { success: false, blocked: true, error: `Pre-deploy swap failed: ${swapRes?.error || "unknown"}` };
    }
    preSwapResult = {
      paper: false,
      sol_spent: swapSol,
      tokens_received: Number(swapRes.amount_out),
      tx: swapRes.tx,
    };
  }

  finalAmountX = preSwapResult.tokens_received;
  finalAmountY = remainSol;
  activeBinsAbove = activeBinsBelow; // symmetric range
}
```

**Step 2**: Modify validation (~line 1042-1055):

```js
// Replace the hard block with conditional
if (finalAmountX > 0 && !isDualSided) {
  throw new Error("Unsupported: single-side deploys only. Enable dualSidedEnabled for spot dual-side.");
}

const isSingleSidedSol = !isDualSided && finalAmountX <= 0 && finalAmountY > 0;
```

**Step 3**: Update `maxBinId` calculation (~line 1078):
```js
const maxBinId = isSingleSidedSol ? activeBin.binId : activeBin.binId + activeBinsAbove;
```
Already correct — jika `isSingleSidedSol = false`, maxBinId includes upside bins.

**Step 4**: Paper tracking — tambah fields ke `trackPosition` call (~line 1114):
```js
trackPosition({
  // ... existing fields ...
  dual_sided: isDualSided,
  amount_x: finalAmountX,           // token X amount
  paper_swap_price: preSwapResult?.swap_price ?? null,
  paper_swap_sol_spent: preSwapResult?.sol_spent ?? null,
  paper_swap_slippage_pct: preSwapResult?.slippage_pct ?? null,
});
```

**Step 5**: Paper wallet debit — debit FULL original amount (before split):
```js
debitPaperWallet({
  amount_sol: isDualSided ? (finalAmountY + preSwapResult.sol_spent) : finalAmountY,
  // ... rest same
});
```

#### D. `tools/dlmm.js:buildPaperPositionView` (~line 456-520) — Dual-sided PnL model

Setelah `inRange` check (~line 469), tambah dual-sided branch:

```js
if (tracked.dual_sided && tracked.amount_x > 0) {
  // Dual-sided PnL: track both token X value change + SOL side
  const tokenXValueAtEntry = (tracked.paper_swap_sol_spent ?? 0) * solPriceUsd;
  const tokenXCurrentValue = tracked.amount_x * currentPrice; // current market value
  const tokenXPnlUsd = tokenXCurrentValue - tokenXValueAtEntry;

  // SOL side: same downside exposure model as before
  const solSideInitialUsd = initialUsd - tokenXValueAtEntry;
  const solPricePnlUsd = solSideInitialUsd * (pricePnlPct / 100);

  // Fee earning: dual-sided earns fees in BOTH directions
  // When in-range: full fee rate. When OOR: partial (one side still earns)
  const feeMultiplier = inRange ? 1.0 : 0.3; // OOR still earns ~30% from one side
  const inRangeMin = tracked.cumulative_in_range_minutes ?? ageMinutes;
  const estimatedFeesUsd = initialUsd * feeRatio * (inRangeMin / 1440) * feeMultiplier;

  pnlUsd = tokenXPnlUsd + solPricePnlUsd + estimatedFeesUsd;
  pnlPct = initialUsd > 0 ? (pnlUsd / initialUsd) * 100 : 0;
  totalValueUsd = Math.max(0, initialUsd + pnlUsd);
}
```

Juga tambah return fields:
```js
paper_dual_sided: !!tracked.dual_sided,
paper_token_x_value_usd: tokenXCurrentValue ?? null,
```

#### E. `tools/dlmm.js:closePaperPosition` — credit full PnL

Saat close paper dual-sided position, credit kembali:
```js
const totalSolBack = tracked.amount_sol; // original total SOL deployed
const pnlPct = position.pnl_pct;
creditPaperWallet({
  position: tracked.position,
  pool_name: tracked.pool_name,
  amount_sol: totalSolBack,
  pnl_pct: pnlPct,
  pnl_usd: position.pnl_usd,
});
```

Ini sudah existing pattern — `closePaperPosition` sudah call `creditPaperWallet`. Hanya perlu pastikan `amount_sol` yang di-credit adalah **total original** (SOL + yang di-swap), bukan hanya remaining SOL.

#### F. `prompt.js` — SCREENER prompt update

Di `buildSystemPrompt` untuk SCREENER (~line 104), tambah conditional:
```js
if (config.dualSided?.enabled) {
  lines.push(`DUAL-SIDED MODE ACTIVE: Bot auto-swaps ${Math.round((config.dualSided.swapRatio ?? 0.4) * 100)}% SOL to token X before deploy. Strategy forced to 'spot'. bins_above = bins_below (symmetric range). You still call deploy_position normally — pre-swap is automatic.`);
}
```

---

## Execution Order

1. **Phase 2A** — minHoldMinutes guard (10 min, `index.js`)
2. **Phase 2B** — OOR patience for profitable positions (10 min, `index.js`)
3. **Phase 3** — Paper PnL accuracy: track `cumulative_in_range_minutes` (15 min, `state.js` + `dlmm.js`)
4. **Phase 4** — Dual-sided spot (45 min, `config.js` + `dlmm.js` + `executor.js` + `prompt.js`)
5. **Syntax check** — `npm run test:syntax`

---

## Expected Impact

| Metric | Sekarang | Phase 2-3 | + Phase 4 (dual-sided) |
|---|---|---|---|
| Avg hold time | 19 min | 30-60 min | 30-60 min |
| Fee earned/trade | $0.00 | $0.05-0.20 | **$0.50-2.00** |
| Rule 3 instant close | 4/6 trades | 0-1/6 | 0-1/6 |
| Fee direction | downside only | downside only | **both directions** |
| Range efficiency | ~20% | ~50% | **~70%** |

---

## Verification

1. `npm run test:syntax` — no parse errors
2. `npm run dev` → paper trade 5+ posisi
3. Cek: dual-sided positions punya `dual_sided: true` di state.json
4. Cek: paper swap deducted correctly dari paper wallet
5. Cek: fee earned > $0 per trade (karena dual-sided)
6. Cek: Rule 3 tidak fire sebelum minHoldMinutes
7. Cek: OOR profitable positions mendapat extra wait time
