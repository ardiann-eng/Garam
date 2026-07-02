# Meridian Implementation Log

Tanggal: 2026-06-23

File ini mencatat perubahan yang diterapkan untuk hardening dan optimasi Meridian Bot.

## 1. External Screening Sources

Tujuan: memperluas kandidat pool supaya bot tidak hanya bergantung pada Meteora Pool Discovery API, tetapi tetap menjaga semua kandidat melewati filter safety dan profitability yang sama.

### Implementasi

- Menambahkan candidate source eksternal di `tools/screening.js`.
- Source eksternal saat ini:
  - DexScreener token boosts, public endpoint, aktif default.
  - Birdeye token trending, siap digunakan jika `birdeyeApiKey` diisi dan `birdeyeTrendingEnabled=true`.
- Kandidat eksternal diproses dengan alur:
  1. Ambil token signal dari source eksternal.
  2. Deduplicate berdasarkan mint.
  3. Resolve mint ke pool DLMM Meteora via `dlmm.datapi.meteora.ag`.
  4. Refresh live pool metrics dari Meteora Pool Discovery.
  5. Merge ke kandidat discovery.
  6. Tetap lewat filter normal: TVL, volume, fee/active-TVL, organic score, quote whitelist, PVP guard, Rugcheck/RPC safety.

### Config Baru

Ditambahkan di `config.js`, `user-config.json`, dan `user-config.example.json`:

```json
"externalSourceMode": "merge",
"externalResolveLimit": 30,
"externalPoolMinTvl": 5000,
"birdeyeTrendingEnabled": false,
"birdeyeApiKey": "",
"birdeyeTrendingLimit": 25,
"dexscreenerBoostsEnabled": true,
"dexscreenerBoostsLimit": 20
```

Mode:

- `merge`: source eksternal menambah kandidat ke Pool Discovery utama.
- `only`: hanya pakai kandidat eksternal.
- `off`: matikan source eksternal.

### Logging Baru

Contoh log:

```text
[SCREENING] External screening sources merged: signals=20, meteora_pools=2
[SCREENING] External source refreshed live data: TOKEN-SOL - vol=12345 fee=12.34
[SCREENING] External source filtered: TOKEN-SOL (dexscreener_boosts) - holders unknown below minHolders 200
```

### Runtime Update

`update_config` sekarang mengenali key source screening:

```text
externalSourceMode
externalResolveLimit
externalPoolMinTvl
birdeyeTrendingEnabled
birdeyeApiKey
birdeyeTrendingLimit
dexscreenerBoostsEnabled
dexscreenerBoostsLimit
```

## 2. Token-2022 Safety Logic

Tujuan: tidak lagi blanket reject Token-2022, karena Meteora DLMM sudah support Token-2022, tetapi tetap reject extension yang bisa membahayakan LP.

### Implementasi

- Menambahkan `validateTokenExtensions(tokenInfo)` di `tools/screening.js`.
- Token-2022 diterima default jika extension aman.
- Hard reject jika terdeteksi:
  - Permanent Delegate aktif.
  - Transfer Fee lebih dari 0.
  - Transfer Hook.
  - Non-transferable.
  - Default Account State frozen.
  - Extension tersembunyi/berbahaya berbasis hook, delegate, freeze, atau lock.
- Confidential Transfer tidak langsung hard reject, tetapi di-flag ke metadata safety.
- Tetap hard reject jika mint authority atau freeze authority aktif.

### Logging

Contoh:

```text
[SCREENING] Token-2022 detected with safe extensions (metadataPointer, tokenMetadata) -> Accepted
[SCREENING] Token-2022 rejected: Permanent Delegate detected
[SCREENING] Token-2022 rejected: Transfer Fee >0 detected
```

## 3. Screening Threshold Pro LP

Config screening diperketat di `user-config.json`:

```json
"minTvl": 20000,
"minVolume": 2000,
"minOrganic": 60,
"minQuoteOrganic": 60,
"minFeeActiveTvlRatio": 0.05
```

Efek:

- Kandidat lebih sedikit, tetapi kualitas pool lebih ketat.
- Mengurangi pool sepi dengan fee printing lemah.
- Lebih cocok untuk paper/live LP selection yang risk-adjusted.

## 4. Dry Run Paper Trading

Tujuan: saat `dryRun=true`, bot bisa membuka posisi virtual seperti paper trade, bukan hanya skip deploy.

### Implementasi

- Menambahkan config:

```json
"paperTradingEnabled": true,
"paperLearningWeight": 0.35
```

- `deployPosition` membuat virtual paper position saat dry run.
- Paper position disimpan di state dan muncul di `/positions`.
- `closePosition` bisa menutup paper position.
- Close paper position tetap dicatat ke lessons/performance agar Darwin/learning bisa belajar tanpa modal live.
- Telegram notification deploy sekarang mendukung mode paper/dry-run.
- `paperRequiresWalletBalance` ditambahkan agar bot tidak membuka/mencari paper position baru saat wallet tidak punya saldo minimum.
- `maxPositions` di `user-config.json` disesuaikan menjadi `2`, sehingga dua posisi paper dianggap penuh sesuai ekspektasi operasional saat ini.

### Paper Balance Guard

Config:

```json
"maxPositions": 2,
"paperRequiresWalletBalance": true,
"minSolToOpen": 0.55
```

Perilaku baru:

- Jika `DRY_RUN=true`, `paperTradingEnabled=true`, dan `paperRequiresWalletBalance=true`, screening akan skip saat saldo SOL di bawah `minSolToOpen`.
- Guard ini berjalan sebelum fetch kandidat dan sebelum LLM screener dipanggil.
- Tujuannya mencegah bot terus screening/open paper position saat wallet kosong.

Log validasi:

```text
[CRON] Screening skipped — paper requires wallet balance (0.000 < 0.55 SOL)
Screening skipped — paper trading requires wallet balance (0.000 < 0.55 SOL).
```

## 5. Telegram Updates

Telegram sekarang menampilkan konteks paper trading:

- Deploy paper position akan diberi label paper.
- `/positions` menampilkan `[PAPER]`.
- `/close` untuk paper position tidak mengirim transaksi on-chain.
- Deploy notification membedakan live, dry-run, dan paper.
- `/pool` tanpa nomor sekarang memakai formatter deterministic, bukan jawaban bebas dari LLM.
- Output `/pool` dibuat lebih rapi dan mudah dipahami:
  - ringkasan jumlah posisi paper/live.
  - total nilai, total PnL, dan total fee.
  - status per posisi: sehat, fee rendah, atau di luar range.
  - range bin, active bin, PnL, fee, umur, dan aksi yang disarankan.
  - radar pool baru: jumlah discan, lolos, ditolak, external signals, external pools, dan breakdown reject.
- `/pool <n>` tetap tersedia untuk detail posisi tertentu.

Contoh struktur `/pool` baru:

```text
Ringkasan Pool Meridian

Posisi aktif: 2 (2 paper, 0 live)
Total nilai: $72.82 | PnL: +$0.03 | Fee: $0.03

Posisi Dipantau

1. HermesWorld-SOL [PAPER]
Status: Di luar range (10m)
Range: -513 -> -466 | Aktif: -464
PnL: +$0.02 (+0.05%) | Fee: $0.02
Fee/TVL 24j: 6.60% | Umur: 10m
Aksi: pantau dulu. Auto-check close setelah OOR mencapai 20m.

Radar Pool Baru
Discan: 2 | Lolos: 0 | Ditolak: 2
External: 20 signal -> 2 pool
Alasan tolak: Discovery 2
```

## 6. Validation

Command yang sudah dijalankan:

```bash
node --check tools/screening.js
node --check config.js
node --check tools/executor.js
node --check tools/definitions.js
node -e "JSON.parse(require('fs').readFileSync('user-config.json','utf8')); JSON.parse(require('fs').readFileSync('user-config.example.json','utf8')); console.log('json ok')"
node --input-type=module -e "import('./config.js').then(({config}) => console.log(JSON.stringify(config.screeningSources)))"
node --input-type=module -e "import('./tools/screening.js').then(() => console.log('screening import ok'))"
```

Dry scan read-only juga berhasil:

```text
[SCREENING] External screening sources merged: signals=20, meteora_pools=2
[SCREENING] External source filtered: drooling-SOL (dexscreener_boosts) - holders unknown below minHolders 200
```

Hasil dry scan menunjukkan source eksternal berhasil menarik kandidat, tetapi kandidat tetap ditolak oleh threshold normal jika kualitasnya tidak cukup.

## 7. Connection & Runtime Diagnostics

Connection test yang sudah dilakukan:

```text
Meteora Pool Discovery: OK
DLMM Datapi Resolver: OK
DexScreener Boosts: OK
Birdeye API Key: belum dikonfigurasi
```

Detail hasil test:

```json
[
  {
    "name": "Meteora Pool Discovery",
    "ok": true,
    "result": {
      "total": 115131,
      "returned": 1
    }
  },
  {
    "name": "DLMM Datapi Resolver",
    "ok": true,
    "result": {
      "returned": 10
    }
  },
  {
    "name": "DexScreener Boosts",
    "ok": true,
    "result": {
      "returned": 30,
      "solana": 28
    }
  },
  {
    "name": "Birdeye API Key",
    "ok": false,
    "configured": false
  }
]
```

LLM diagnostic:

- Screening source, Rugcheck, RPC, dan Token-2022 validation berjalan.
- Error `401 Authentication Error, Invalid proxy server token` berasal dari provider LLM/proxy, bukan dari screening source.
- Provider `.env` saat itu:

```text
LLM_BASE_URL=https://ai.sumopod.com/v1
model=deepseek-v4-pro
result=401 invalid proxy server token
```

- Provider learning AI berhasil dites:

```text
learningAi provider: OK 200
model=mimo-v2.5-pro
```

Setelah LLM auth diperbaiki di runtime, log menunjukkan agent berhasil:

```text
[AGENT] Step 1/20
[deploy_position] HermesWorld-SOL
[AGENT] Final answer reached
Status: Posisi LP Dibuka
```

Catatan:

- `bigint: Failed to load bindings, pure JS will be used` masih muncul di stderr, tetapi ini warning dependency native binding, bukan fatal error.
- Bot tetap start, cron jalan, Telegram polling jalan, PnL poller hidup.

PM2 restart yang sudah dilakukan setelah perubahan:

```bash
pm2 restart meridian --update-env
```

Verifikasi runtime setelah restart:

```text
[STARTUP] DLMM LP Agent starting...
[STARTUP] Mode: DRY RUN
[CRON] Cycles started — management every 10m, screening every 30m
[TELEGRAM] Bot polling started
[PNL_TICK] poller alive
[SCREENING_SUMMARY] Scan funnel ...
```

## 8. Morning Briefing Screening Stats

Laporan pagi di `briefing.js` diperluas agar menjawab apakah bot bekerja dengan benar berdasarkan log 24 jam terakhir.

Tambahan isi laporan:

```text
Status Bot:
Bot aktif: N siklus screening tercatat.
Perhatian: N error screening/agent terdeteksi.

Ringkasan Screening:
Pool/Kandidat Discan: N
Lolos Final: N
Ditolak: N
External Signals: N
External Pool Resolved: N
Recon: X/Y lolos, Z ditolak
Breakdown Reject: discovery=N, safety=N, ...
```

Sumber data:

- `logs/agent-YYYY-MM-DD.log`
- Baris `[SCREENING_SUMMARY] Scan funnel`
- Baris `[SCREENING_SUMMARY] Recon funnel`
- Error `[CRON_ERROR] Screening cycle failed` dan `Agent loop error`

Validasi manual:

```bash
node --check briefing.js
node --input-type=module -e "import('./briefing.js').then(async ({generateBriefing}) => console.log((await generateBriefing()).replace(/<[^>]*>/g, '')))"
```

Contoh hasil saat dites:

```text
Bot aktif: 6 siklus screening tercatat.
Perhatian: 2 error screening/agent terdeteksi.
Pool/Kandidat Discan: 13
Lolos Final: 3
Ditolak: 10
External Signals: 60
External Pool Resolved: 6
Recon: 3/3 lolos, 0 ditolak
Breakdown Reject: discovery=7, safety=3
```

## 9. Paper Position PnL

Paper position sekarang menampilkan PnL yang bergerak, bukan selalu 0.

Perubahan di `tools/dlmm.js`:

- Nama pair paper tidak lagi menambahkan `[PAPER]` di data layer, sehingga Telegram tidak menampilkan `[PAPER] [PAPER]`.
- Paper PnL terdiri dari:
  - price impact konservatif untuk single-sided SOL bid-ask range.
  - estimasi fee accrual berdasarkan `initial_fee_tvl_24h` / `fee_tvl_ratio` secara pro-rata umur posisi.
- Field paper tambahan:
  - `paper_price_pnl_usd`
  - `paper_estimated_fees_usd`
  - `unclaimed_fees_usd`
  - `fee_per_tvl_24h`

Validasi manual:

```bash
node --check tools/dlmm.js
DRY_RUN=true node --input-type=module -e "import('./envcrypt.js').then(() => import('./tools/dlmm.js')).then(async ({getMyPositions}) => console.log(JSON.stringify((await getMyPositions({ force: true })).positions.map(p => ({ pair: p.pair, paper: p.paper, pnl_usd: p.pnl_usd, pnl_pct: p.pnl_pct, fees: p.unclaimed_fees_usd })), null, 2)))"
```

Contoh hasil:

```json
[
  {
    "pair": "HermesWorld-SOL",
    "paper": true,
    "pnl_usd": 0.015,
    "pnl_pct": 0.04,
    "fees": 0.015
  }
]
```

Catatan: ini tetap simulasi paper, bukan PnL live on-chain. Fee dihitung estimatif dan tidak memasukkan slippage, failed transaction, rent, atau actual fee share yang presisi.

## 10. Paper Wallet Ledger

Saldo paper sekarang punya ledger sendiri di `state.json`, terpisah dari saldo wallet real.

Masalah yang diperbaiki:

- Sebelumnya paper open terasa seperti memakai modal simulasi, tetapi paper close tidak mengembalikan saldo simulasi.
- Akibatnya user melihat posisi paper sudah ditutup, tetapi "saldo" simulasi tidak bertambah.

Perubahan:

- Menambahkan `paperWallet` di `state.json`.
- Menambahkan helper state:
  - `getPaperWalletSummary(initialBalanceSol)`
  - `debitPaperWallet(...)`
  - `creditPaperWallet(...)`
- Saat paper open:
  - saldo paper berkurang sebesar `amount_sol`.
  - `deployed_sol` bertambah.
  - event `open` masuk ledger.
- Saat paper close:
  - saldo paper bertambah sebesar principal + PnL simulasi.
  - `deployed_sol` berkurang.
  - realized PnL SOL/USD dicatat.
  - event `close` masuk ledger.
- Ledger lama direkonstruksi otomatis dari paper positions historis dan diurutkan berdasarkan timestamp.
- `/wallet` sekarang menampilkan saldo paper:

```text
Saldo Paper: 1.00065 SOL tersedia / 0 SOL deployed (Realized: +0.00065 SOL)
```

Config baru:

```json
"paperInitialBalanceSol": 1
```

Validasi:

```bash
node --input-type=module -e "import('./state.js').then(({getPaperWalletSummary}) => console.log(JSON.stringify(getPaperWalletSummary(1), null, 2)))"
```

Contoh ledger setelah rekonstruksi:

```json
{
  "initial_balance_sol": 1,
  "balance_sol": 0.9997,
  "deployed_sol": 0,
  "realized_pnl_sol": -0.0003,
  "opened_count": 2,
  "closed_count": 2
}
```

Catatan:

- Ini saldo simulasi, bukan saldo wallet on-chain.
- Close paper tidak dan tidak boleh menambah saldo real wallet.
- Guard screening paper sekarang memakai saldo paper saat mode paper aktif, bukan saldo SOL real.

## 11. Files Touched

File yang diubah/dibuat dalam rangkaian implementasi ini:

- `tools/screening.js`
  - External screening sources.
  - Token-2022 nuanced extension validation.
  - Screening summary stats.
- `config.js`
  - Config `screeningSources`.
  - Config `paper`.
  - Birdeye API key env mapping.
- `user-config.json`
  - Threshold pro LP.
  - Paper trading enabled.
  - External source config.
- `user-config.example.json`
  - Example config untuk paper trading dan external source.
- `tools/executor.js`
  - `update_config` support untuk paper, learning, dan external source keys.
  - Telegram deploy notification menerima `paper`/`dryRun`.
- `tools/definitions.js`
  - Tool definition update untuk config key baru.
- `tools/dlmm.js`
  - Dry-run paper open/close.
  - Paper PnL estimation.
  - Paper positions muncul di `getMyPositions`.
- `state.js`
  - State tracking untuk paper positions.
  - Paper wallet ledger debit/credit.
- `telegram.js`
  - Deploy notification membedakan paper/dry-run/live.
- `index.js`
  - Telegram `/positions`, `/pool`, `/close`, dan config display mendukung paper.
- `briefing.js`
  - Morning briefing membaca log 24 jam terakhir dan melaporkan scan/lolos/tolak/error.
- `MERIDIAN_IMPLEMENTATION_LOG.md`
  - Audit log perubahan.
- `SCREENING_FILTERS.md`
  - Dokumentasi filter screening.

Catatan: working tree sudah memiliki beberapa perubahan lain sebelum/dalam sesi ini (`lessons.js`, `package.json`, test files). Perubahan tersebut tidak direvert dan tidak dipaksa masuk ke scope selain yang relevan dengan Meridian learning/paper flow.

## 12. Catatan Strategi

- DexScreener boosts aktif default karena tidak butuh API key dan bagus sebagai source discovery tambahan.
- Birdeye trending siap dipakai, tetapi default off sampai API key tersedia.
- GMGN tetap dipakai sebagai fee/token enrichment sesuai integrasi existing. Untuk GMGN smart-money candidate source, sebaiknya ditambahkan setelah endpoint/API contract yang dipakai sudah pasti agar tidak membuat scanner rapuh.

## Risk Warning

Perubahan ini meningkatkan coverage discovery dan kualitas filtering, tetapi tidak menjamin profit. LP di pool baru tetap berisiko tinggi: rug pull, illiquidity, failed exits, impermanent loss, dan kondisi market yang berubah cepat. Gunakan paper trading/dry run sebelum live capital.

## 13. Telegram Command Simplification

Tujuan:

- Mengurangi command Telegram yang redundant.
- Membuat daily operation lebih mudah dipahami.
- Menyembunyikan command expert/legacy dari menu utama.
- Mencegah command berisiko berjalan karena salah klik.

Perubahan:

- `telegram.js`
  - Menu command Telegram dipangkas dari daftar panjang menjadi command inti:
    - `/help`
    - `/status`
    - `/pool`
    - `/screen`
    - `/deploy`
    - `/close`
    - `/settings`
    - `/briefing`
    - `/pause`
    - `/resume`

- `index.js`
  - `/help` sekarang menampilkan command harian saja.
  - `/help advanced` menampilkan command expert/legacy yang sengaja disembunyikan.
  - `/wallet` dinormalisasi menjadi alias `/status`.
  - `/positions` dinormalisasi menjadi alias `/pool`.
  - `/menu` dan `/configmenu` tetap menjadi alias `/settings`.
  - `/closeall` tidak lagi langsung menutup semua posisi.
  - `/closeall confirm` diperlukan untuk menutup semua posisi aktif.
  - `/stop` dinonaktifkan dari Telegram dan diarahkan ke PM2/terminal.

Command yang tetap tersedia tetapi disembunyikan dari menu utama:

- `/config`
- `/candidates`
- `/set <n> <instruksi>`
- `/setcfg <key> <value>`
- `/hive`
- `/hive pull`
- `/closeall confirm`

Alasan desain:

- `/status` menggantikan `/wallet` sebagai dashboard utama.
- `/pool` menggantikan `/positions` karena sudah mencakup overview posisi dan pool radar.
- `/screen` menggantikan kebutuhan user harian terhadap `/candidates`; `/candidates` hanya untuk cached view.
- `/settings` menjadi jalur utama config agar user tidak perlu mengingat key config manual.
- `/closeall` dan `/stop` diperlakukan sebagai command berisiko tinggi.

## 14. Compact Telegram Status

Tujuan:

- Membuat `/status` lebih ringkas seperti dashboard KARA.
- Menghapus detail yang kurang perlu dari status utama.
- Memisahkan status cepat dari detail posisi yang sekarang ada di `/pool`.

Perubahan:

- `index.js`
  - Formatter lama `/status` disimpan sebagai `formatWalletStatusLegacy`.
  - Formatter aktif `formatWalletStatus()` diganti ke format compact.
  - `/status` sekarang menampilkan:
    - Mode bot: `DRY RUN` atau `LIVE`.
    - Status automation: running/paused.
    - Real wallet SOL.
    - Paper wallet available.
    - Deploy next.
    - Open position count.
    - In-range / out-of-range count.
    - Readiness singkat: `Siap screening`, `Saldo kurang`, atau `Max posisi tercapai`.
  - Suffix lama yang mengarahkan user ke `/positions` dimatikan, karena `/positions` sudah digabung ke `/pool`.

Contoh format:

```text
🤖 Meridian Status • DRY RUN
🟢 Bot aktif • Automation running

Wallet
Real: 0 SOL
Paper: 0.9997 SOL available
Deploy next: 0.5 SOL

Position
Open: 0/2
Range: 0 in • 0 out
Status: Siap screening

Next: /pool atau /screen
```

## 15. Compact Telegram Pool View

Tujuan:

- Membuat `/pool` dan `/pool <n>` lebih ringkas seperti KARA style.
- Tetap mempertahankan informasi penting: status range, PnL, fee, range bin, umur, dan radar screening.
- Mengurangi teks panjang agar nyaman dibaca dari Telegram mobile.

Perubahan:

- `index.js`
  - Formatter lama `formatPoolOverview()` disimpan sebagai `formatPoolOverviewVerbose()`.
  - Formatter aktif `formatPoolOverview()` diganti ke format compact.
  - Menambahkan `formatPoolDetailCompact(pos, index)` untuk `/pool <n>`.
  - `/pool` sekarang menampilkan:
    - Jumlah posisi open, paper/live, in/out range.
    - Total value dan total PnL.
    - Satu blok pendek per posisi.
    - Radar screening singkat: scan/lolos/tolak dan kandidat top.
  - `/pool <n>` sekarang menampilkan detail posisi dalam format compact:
    - Status range.
    - Umur.
    - Fee/TVL.
    - Value, PnL, fee.
    - Range bin dan active bin.
    - Short pool/position address.

Contoh format `/pool`:

```text
🏊 Meridian Pools
2 open (2 paper, 0 live) • 1 in / 1 out
Value: $72.80 • PnL: +$0.03

1. HermesWorld-SOL [P] • OUT 10m
   +$0.02 (+0.05%) • Fee $0.00 • F/TVL 6.60%
   Bin -513→-466 | Aktif -464 | 10m

Radar
Scan: 1 • Lolos: 0 • Tolak: 1
Top: belum ada kandidat layak.
```

## 16. KARA-Style Audit Logs

Tujuan:

- Membuat log yang jelas untuk audit jangka panjang.
- Memisahkan log operasional harian dari audit data yang bisa dihitung ulang.
- Mencatat screening funnel, decision trail, dan outcome posisi secara konsisten.
- Membantu membedah kenapa sebuah coin/pool menghasilkan win atau loss.

File baru:

- `audit-log.js`

Output baru:

- `logs/audit-YYYY-MM-DD.jsonl`
  - Machine-readable.
  - Cocok untuk dihitung ulang, di-import ke spreadsheet, atau dianalisis otomatis.
- `logs/audit-YYYY-MM-DD.md`
  - Human-readable.
  - Format ringkas ala KARA supaya mudah dibaca manual.

Event audit yang ditambahkan:

### Screening Audit

Dipanggil dari `tools/screening.js` setelah `getTopCandidates()` selesai.

Mencatat:

- Jumlah pool/token yang discan.
- Jumlah kandidat lolos.
- Jumlah kandidat ditolak.
- External signals dan external pools.
- Breakdown reject:
  - discovery
  - blacklist
  - basic
  - pvp
  - dev
  - indicator
  - quote
  - safety
- Top candidates.
- Contoh kandidat yang ditolak beserta alasannya.

Contoh human log:

```text
## 2026-06-27T... - Screening Audit
- Source: getTopCandidates
- Scanned: 1 | Passed: 0 | Rejected: 1
- External: 18 signals -> 1 pools
- Reject breakdown: discovery=1
- Top: none
- Examples rejected: CATWIF-SOL: holders unknown below minHolders 200
```

### Decision Audit

Dipanggil dari `decision-log.js` setiap `appendDecision()`.

Mencatat:

- Tipe keputusan:
  - deploy
  - close
  - no_deploy
  - skip
  - note
- Actor:
  - SCREENER
  - MANAGER
  - GENERAL
- Pool/position terkait.
- Summary.
- Reason.
- Rejected candidates jika ada.
- Metrics dan risks.

### Position Close Audit

Dipanggil dari `lessons.js` saat `recordPerformance()` berjalan setelah posisi ditutup.

Mencatat:

- Outcome:
  - WIN
  - LOSS
  - BREAKEVEN
- Paper/live.
- Pool/coin.
- PnL USD dan PnL persen.
- Fee earned.
- Initial/final value.
- Minutes held.
- Range efficiency.
- Close reason.
- Entry metrics:
  - fee/TVL
  - organic score
  - volatility
  - market cap
  - TVL
  - volume
  - holders
- Exit metrics:
  - market cap
  - TVL
  - volume
- Running stats:
  - total closed
  - win count
  - loss count
  - breakeven count
  - win rate
  - total PnL

Loss analysis otomatis:

- `position_value_change`
  - Apakah nilai posisi turun sebelum fee.
- `fee_capture`
  - Apakah fee cukup untuk mengimbangi loss.
- `range_efficiency`
  - Apakah posisi terlalu sering out-of-range.
- `market_cap_change`
  - Apakah market cap turun saat posisi aktif.
- `volume_change`
  - Apakah volume melemah dan fee printing turun.
- `tvl_change`
  - Apakah likuiditas keluar dari pool.

Primary loss causes yang bisa muncul:

- `stop_loss`
- `out_of_range`
- `low_yield`
- `poor_range_fit`
- `weak_fee_capture`
- `price_or_il_drag`

Contoh human log:

```text
## 2026-06-27T... - Position Close Audit
- Coin/Pool: HermesWorld-SOL (PAPER)
- Outcome: LOSS | PnL: -$0.05 (-0.15%) | Fees: $0
- Running stats: closed=2 win=1 loss=1 breakeven=0 winrate=50% totalPnL=-$0.02
- Held: 12m | Range efficiency: 42% | Reason: [PAPER] low yield
- Entry: fee/TVL=0.06% organic=61 vol=24000 tvl=35000
- Loss causes: weak_fee_capture, price_or_il_drag
- Components: position_value_change: Nilai posisi turun sebelum fee. | fee_capture: Tidak ada fee berarti posisi tidak mencetak yield.
```

Catatan:

- Audit JSONL sengaja tidak menggantikan `agent-YYYY-MM-DD.log`; ini layer tambahan.
- `agent-YYYY-MM-DD.log` tetap dipakai untuk runtime/debug.
- `audit-YYYY-MM-DD.jsonl` dipakai untuk analisis performa dan future reporting.

## 17. AI Cost Saver: Deterministic Gate + Pool Analysis Cache

Tujuan:

- Menghemat penggunaan API key AI.
- Menghindari analisis AI berulang untuk pool yang sama.
- Membuat bot tetap jalan deterministic walaupun AI tidak dipanggil.

Perubahan:

- `index.js`
  - Menambahkan explicit AI budget gate di `runScreeningCycle()`.
  - AI screening sekarang dilewati jika:
    - Tidak ada kandidat yang lolos deterministic/recon filters.
    - Hanya ada satu kandidat tetapi gagal lone-candidate rule.
    - Semua kandidat yang lolos sudah punya AI analysis cache valid.
  - Menambahkan log:
    - `[AI_BUDGET] Skipped screening AI — no candidate passed deterministic/recon filters`
    - `[AI_BUDGET] Skipped screening AI — single candidate ... failed deterministic lone-candidate rule`
    - `[AI_BUDGET] Skipped screening AI — N candidate(s) already analyzed within 4h cache window`
  - Jika AI tetap dipanggil, hasil analisisnya disimpan ke pool memory.

- `pool-memory.js`
  - Menambahkan `getRecentPoolAiAnalysis(poolAddress, options)`.
  - Menambahkan `recordPoolAiAnalysis(poolAddress, data)`.
  - Cache default: 4 jam.
  - Cache invalid otomatis jika metrik pool berubah material:
    - Fee/TVL berubah >= 0.03.
    - Volume berubah >= 75%.
    - TVL berubah >= 50%.
    - Organic score berubah >= 12 poin.
    - Volatility berubah >= 1.5.

Behavior baru:

- Kalau pool yang sama muncul berulang dengan kondisi mirip, bot tidak memanggil AI lagi.
- Kalau fee/volume/TVL berubah besar, bot menganggap kondisi baru dan AI boleh dipanggil ulang.
- Cache tersimpan di `pool-memory.json` pada field `ai_analysis`.

Contoh output skip AI:

```text
📌 Screening selesai tanpa panggilan AI.

Semua kandidat yang lolos sudah dianalisis dalam cache terbaru dan metriknya belum berubah material.

Kandidat cached:
- GYM-SOL: no_deploy (42m lalu)

Bot akan analisis ulang otomatis kalau cache kedaluwarsa atau metrik pool berubah signifikan.
```

Catatan:

- Ini mengimplementasikan hemat AI nomor 1 dan nomor 5.
- Masalah spam Telegram akan ditangani terpisah dengan notification policy agar bot tidak terlalu cerewet tetapi tetap mengirim event penting.

## 18. Telegram Anti-Spam Notification Policy

Tujuan:

- Mengurangi spam Telegram dari routine screening dan management cycle.
- Menjaga event penting tetap terkirim.
- Membuat no-deploy report lebih compact.
- Menekan duplicate alert yang sama berulang.

Perubahan:

- `config.js`
  - Menambahkan `telegramNotifications`:
    - `telegramQuietMode` default `true`.
    - `telegramNotifyScreeningStart` default `false`.
    - `telegramNotifyManagementStart` default `false`.
    - `telegramNotifyNoCandidate` default `false`.
    - `telegramNotifyNoPositionManagement` default `false`.
    - `telegramNotifyAiSkipped` default `false`.
    - `telegramDuplicateCooldownMin` default `90`.
    - `telegramNoCandidateDigestEvery` default `5`.
    - `telegramCompactNoDeploy` default `true`.

- `index.js`
  - Menambahkan notification policy helper:
    - `prepareScreeningTelegramReport()`
    - `prepareManagementTelegramReport()`
    - duplicate suppression berbasis normalized message key.
    - quiet digest untuk no-candidate cycle.
    - compact no-deploy report.
  - Screening tidak lagi membuat live Telegram message di awal cycle secara default.
  - Screening baru membuat live message jika AI benar-benar dipanggil.
  - Management tidak lagi membuat live Telegram message di awal cycle secara default.
  - Management baru membuat live message jika ada posisi yang butuh aksi.
  - Jika management menemukan 0 posisi, trigger screening berjalan dengan `silent: true`.
  - Post-management screening juga berjalan dengan `silent: true`.
  - Routine no-candidate screening tidak dikirim ke Telegram, tapi tetap tercatat di log dan audit.
  - AI-cache skip notification tidak dikirim ke Telegram secara default.
  - No-deploy AI report dibuat compact jika tetap perlu dikirim.

- `tools/executor.js`
  - Menambahkan config keys Telegram anti-spam ke `update_config`.

- `tools/definitions.js`
  - Menambahkan daftar key Telegram ke tool definition.

- `user-config.example.json`
  - Menambahkan default anti-spam config.

Behavior baru:

- Tidak ada chat berulang:
  - `Tidak ada posisi terbuka`.
  - `Tidak ada kandidat yang lolos filter`.
  - `screening selesai tanpa panggilan AI`.
- Telegram tetap kirim event penting:
  - posisi dibuka.
  - posisi ditutup.
  - posisi OOR.
  - action management close/claim.
  - error penting.
  - no-deploy AI report yang bukan duplicate, dalam format compact.

Contoh compact no-deploy:

```text
🤖 Meridian Screening
Status: Tidak Ada Deployment
Top: GYM-SOL
Reason: Fee/TVL live on-chain di bawah ambang minimum.
Next: tunggu cycle berikutnya atau cek /pool.
```

Command config opsional:

```text
/setcfg telegramQuietMode true
/setcfg telegramNotifyNoCandidate false
/setcfg telegramDuplicateCooldownMin 90
/setcfg telegramNoCandidateDigestEvery 5
```
