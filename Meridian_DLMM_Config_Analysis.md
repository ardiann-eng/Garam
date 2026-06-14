# Analisis Konfigurasi Meridian Bot (Solana DLMM Liquidity Agent)

> Catatan: ini analisis teknis & edukasi, **bukan saran finansial**. DLMM LP memikul impermanent loss, risk rug/honeypot, dan kerugian total. Selalu jalankan DRY RUN dulu dan mulai dengan modal yang sanggup hilang.

---

## 1. Evaluasi Per-Setting

### 🔴 Masalah Kritis (kontradiksi internal — wajib dibetulkan)

| Setting | Nilai Sekarang | Masalah |
|---|---|---|
| `deployAmountSol` vs `positionSizePct` | 0.5 SOL **dan** 35% | Dua mekanisme sizing yang saling tabrakan. Tentukan satu sumber kebenaran. Wallet 0 SOL → 35% dari 0 = 0. |
| `takeProfitPct` vs trailing | TP 10% tapi `trailingTriggerPct` 3% + `trailingDropPct` 1.5% | Trailing aktif di +3% lalu keluar saat turun 1.5% → posisi hampir **tidak pernah** sampai TP 10%. Trailing terlalu ketat = sering exit prematur saat noise. |
| `minMcap` vs `maxMcap` | min $50k / max $50jt | Range OK, tapi `maxTvl` $300k membatasi ke pool kecil. Token $50jt mcap dgn pool $300k = TVL tipis → slippage & manipulasi tinggi. |
| `minTokenFeesSol` 10 SOL vs `minTvl` $5k | — | Minta pool sudah hasilkan 10 SOL fee padahal TVL bisa cuma $5k. Filter ini saling bertentangan & akan membuang hampir semua kandidat. Terlalu agresif. |
| `gasReserve` 0.2 vs `deployAmount` 0.5 | — | Cadangan gas 40% dari deploy. Untuk multi-posisi (3) + reopen, 0.2 SOL bisa habis. |

### 🟠 Terlalu Agresif

- **`minBinStep` 80 / `maxBinStep` 125** — bin step 80–125 bps = 0.8%–1.25% per bin. Ini ranah token **sangat volatil**. Cocok bid_ask tapi IL besar.
- **`defaultBinsBelow` 69 (= maxBinsBelow)** — dengan bin step ~100bps, 69 bin = range ~55–85% satu sisi. Sangat lebar → fee capture encer, modal tersebar tipis.
- **`stopLossPct` -15%** asimetris dengan TP 10% — risk/reward negatif. Untuk fee-farming murni bisa OK, tapi sadari kalau IL + SL bisa makan fee berhari-hari.
- **`maxDeployAmount` 50 SOL** — plafon besar untuk akun baru. Turunkan saat fase awal.

### 🟡 Terlalu Konservatif / Lemah

- **`minFeeActiveTvlRatio` 0.02%** — terlalu rendah, nyaris bukan filter. Pool sehat DLMM biasanya >0.1–0.5%/hari.
- **`minVolume` $200** — sangat rendah; pool $200 volume tidak menghasilkan fee berarti.
- **`maxTop10Pct` 70%** — longgar; 70% di 10 wallet = risiko dump tinggi. 
- **`maxBotHoldersPct` 40%** — longgar untuk deteksi wash/bot.
- **CHART INDICATORS disabled** — entry timing buta. Aktifkan minimal untuk hindari masuk di puncak.

### 🟢 Sudah Wajar

- `maxPositions` 3, `minHolders` 200, `minOrganic`/`minQuoteOrganic` 40, `outOfRangeWaitMinutes` 20, `Darwin recalcEvery 5`, `managementInterval` 10m, `screeningInterval` 30m, `avoidPvpSymbols` true.

---

## 2. Tiga Preset (JSON Siap Pakai)

### PRESET A — SAFE (modal kecil, prioritas modal terjaga)
```json
{
  "risk": { "maxPositions": 2, "maxDeployAmount": 5 },
  "screening": {
    "minFeeActiveTvlRatio": 0.15,
    "minTvl": 30000,
    "maxTvl": 300000,
    "minVolume": 20000,
    "minOrganic": 60,
    "minQuoteOrganic": 60,
    "minHolders": 500,
    "minMcap": 500000,
    "maxMcap": 50000000,
    "minBinStep": 20,
    "maxBinStep": 60,
    "minTokenFeesSol": 5,
    "maxBotHoldersPct": 25,
    "maxTop10Pct": 45,
    "avoidPvpSymbols": true,
    "blockPvpSymbols": true,
    "timeframe": "15m",
    "category": "trending"
  },
  "management": {
    "deployAmountSol": 0.5,
    "positionSizePct": 0,
    "gasReserve": 0.3,
    "stopLossPct": -8,
    "takeProfitPct": 15,
    "trailingTakeProfit": true,
    "trailingTriggerPct": 8,
    "trailingDropPct": 3,
    "outOfRangeWaitMinutes": 15,
    "minFeePerTvl24h": 8,
    "minAgeBeforeYieldCheck": "60m",
    "minClaimAmount": 5,
    "solMode": false
  },
  "strategy": { "strategy": "spot", "minBinsBelow": 20, "maxBinsBelow": 40, "defaultBinsBelow": 30 },
  "schedule": { "managementInterval": "10m", "screeningInterval": "30m" },
  "chartIndicators": { "enabled": true }
}
```

### PRESET B — MODERATE (seimbang fee vs risiko)
```json
{
  "risk": { "maxPositions": 3, "maxDeployAmount": 15 },
  "screening": {
    "minFeeActiveTvlRatio": 0.1,
    "minTvl": 15000,
    "maxTvl": 300000,
    "minVolume": 10000,
    "minOrganic": 50,
    "minQuoteOrganic": 50,
    "minHolders": 350,
    "minMcap": 250000,
    "maxMcap": 50000000,
    "minBinStep": 40,
    "maxBinStep": 100,
    "minTokenFeesSol": 5,
    "maxBotHoldersPct": 30,
    "maxTop10Pct": 55,
    "avoidPvpSymbols": true,
    "blockPvpSymbols": false,
    "timeframe": "5m",
    "category": "trending"
  },
  "management": {
    "deployAmountSol": 0.75,
    "positionSizePct": 0,
    "gasReserve": 0.3,
    "stopLossPct": -12,
    "takeProfitPct": 20,
    "trailingTakeProfit": true,
    "trailingTriggerPct": 10,
    "trailingDropPct": 4,
    "outOfRangeWaitMinutes": 20,
    "minFeePerTvl24h": 6,
    "minAgeBeforeYieldCheck": "30m",
    "minClaimAmount": 4,
    "solMode": false
  },
  "strategy": { "strategy": "bid_ask", "minBinsBelow": 30, "maxBinsBelow": 55, "defaultBinsBelow": 45 },
  "schedule": { "managementInterval": "10m", "screeningInterval": "30m" },
  "chartIndicators": { "enabled": true }
}
```

### PRESET C — RECOMMENDED (config yang aku sarankan untuk start)
```json
{
  "risk": { "maxPositions": 3, "maxDeployAmount": 10 },
  "screening": {
    "minFeeActiveTvlRatio": 0.12,
    "minTvl": 20000,
    "maxTvl": 300000,
    "minVolume": 15000,
    "minOrganic": 55,
    "minQuoteOrganic": 55,
    "minHolders": 400,
    "minMcap": 300000,
    "maxMcap": 50000000,
    "minBinStep": 30,
    "maxBinStep": 80,
    "minTokenFeesSol": 5,
    "maxBotHoldersPct": 28,
    "maxTop10Pct": 50,
    "avoidPvpSymbols": true,
    "blockPvpSymbols": true,
    "allowedLaunchpads": [],
    "blockedLaunchpads": [],
    "useDiscordSignals": false,
    "timeframe": "5m",
    "category": "trending"
  },
  "management": {
    "deployAmountSol": 0.75,
    "positionSizePct": 0,
    "gasReserve": 0.3,
    "stopLossPct": -10,
    "takeProfitPct": 18,
    "trailingTakeProfit": true,
    "trailingTriggerPct": 9,
    "trailingDropPct": 3.5,
    "outOfRangeWaitMinutes": 20,
    "minFeePerTvl24h": 7,
    "minAgeBeforeYieldCheck": "45m",
    "minClaimAmount": 4,
    "solMode": false
  },
  "strategy": { "strategy": "bid_ask", "minBinsBelow": 30, "maxBinsBelow": 55, "defaultBinsBelow": 40 },
  "schedule": { "managementInterval": "10m", "screeningInterval": "30m" },
  "darwin": { "enabled": true, "recalcEvery": 5 },
  "chartIndicators": { "enabled": true }
}
```

---

## 3. Priority Actions Sebelum Go Live (wallet masih 0 SOL)

1. **Tetap DRY RUN = true** minimal 3–7 hari setelah pasang preset baru. Verifikasi screening benar-benar memunculkan kandidat (bukan 0 hasil karena filter kontradiktif).
2. **Perbaiki kontradiksi sizing dulu**: pilih `deployAmountSol` (fixed) **atau** `positionSizePct`, set yang lain ke 0/null. Rekomendasi: fixed `deployAmountSol` saat awal.
3. **Fund wallet bertahap**: mulai 2–3 SOL, bukan 50. Pastikan `gasReserve` 0.3 SOL selalu tersisa untuk fee tx & rebalance.
4. **Cek log screening di DRY RUN**: kalau hasil 0 kandidat → longgarkan `minTokenFeesSol` / `minVolume` dulu (ini biang filter terlalu ketat).
5. **Aktifkan `chartIndicators`** agar entry tidak buta di puncak.
6. **Set alert Telegram** untuk: open posisi, SL hit, out-of-range, claim fee. (chat ID 7667519263 sudah aktif.)
7. **Live test kecil**: 1 posisi `maxPositions:1`, deploy 0.3–0.5 SOL, amati 24–48 jam sebelum naikkan.
8. **Amankan kunci**: pastikan private key wallet & SumoPod/HiveMind key tidak ter-commit / tersebar.

---

## 4. Ringkasan Alasan Perubahan Utama

| Perubahan | Alasan |
|---|---|
| `minVolume` $200 → $10k–20k | $200 volume tak hasilkan fee; butuh pool aktif nyata. |
| `minFeeActiveTvlRatio` 0.02% → 0.1–0.15% | Filter asli nyaris tak menyaring; angka sehat DLMM jauh lebih tinggi. |
| `maxTop10Pct` 70% → 45–55% | Kurangi risiko dump dari whale terkonsentrasi. |
| `maxBotHoldersPct` 40% → 25–30% | Buang pool dengan holder palsu/bot. |
| Bin step 80–125 → 30–80 | Bin step ekstrem = IL besar; turunkan ke rentang lebih stabil tapi tetap fee-rich. |
| `binsBelow` 69 → 40–55 | 69 bin terlalu lebar, fee encer; konsentrasikan modal. |
| Trailing 3%/1.5% → 9%/3.5% | Trailing asli terlalu ketat → exit prematur. Beri ruang napas. |
| TP 10% → 18% & SL -15% → -10% | Perbaiki risk/reward jadi lebih simetris/positif. |
| `maxDeployAmount` 50 → 10 SOL | Plafon realistis untuk akun baru, batasi blast radius. |
| `blockPvpSymbols` false → true (Safe/Rec) | Hindari token PvP yang sering predator. |
