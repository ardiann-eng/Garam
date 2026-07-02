# Meridian Screening Filters

Dokumen ini merangkum filter screening Meridian Bot berdasarkan implementasi saat ini di `config.js`, `tools/screening.js`, dan `discord-listener/pre-checks.js`.

> Catatan: nilai config di bawah mengikuti `user-config.json` lokal saat dokumen ini dibuat. Secret seperti API key, wallet key, dan chat ID tidak dicantumkan.

## Screening Config Aktif

| Config | Nilai |
| --- | ---: |
| `timeframe` | `5m` |
| `category` | `trending` |
| `excludeHighSupplyConcentration` | `true` |
| `minTvl` | `20000` |
| `maxTvl` | `300000` |
| `minVolume` | `2000` |
| `minOrganic` | `60` |
| `minQuoteOrganic` | `60` |
| `minHolders` | `200` |
| `minMcap` | `150000` |
| `maxMcap` | `50000000` |
| `minBinStep` | `20` |
| `maxBinStep` | `100` |
| `minFeeActiveTvlRatio` | `0.05` |
| `minTokenFeesSol` | `2` |
| `useDiscordSignals` | `false` |
| `discordSignalMode` | `merge` |
| `avoidPvpSymbols` | `true` |
| `blockPvpSymbols` | `false` |
| `maxBotHoldersPct` | `35` |
| `maxTop10Pct` | `60` |
| `allowedLaunchpads` | `[]` |
| `blockedLaunchpads` | `[]` |
| `minTokenAgeHours` | `null` |
| `maxTokenAgeHours` | `null` |

## Filter Pool Discovery API

Filter ini dikirim ke Meteora Pool Discovery API sebelum kandidat diproses lebih lanjut:

| Filter | Sumber config | Fungsi |
| --- | --- | --- |
| `base_token_has_critical_warnings=false` | hardcoded | Reject base token dengan warning kritis |
| `quote_token_has_critical_warnings=false` | hardcoded | Reject quote token dengan warning kritis |
| `base_token_has_high_supply_concentration=false` | `excludeHighSupplyConcentration` | Reject supply concentration tinggi |
| `base_token_has_high_single_ownership=false` | hardcoded | Reject single ownership tinggi |
| `pool_type=dlmm` | hardcoded | Hanya Meteora DLMM pool |
| `base_token_market_cap>=minMcap` | `minMcap` | Minimum market cap |
| `base_token_market_cap<=maxMcap` | `maxMcap` | Maksimum market cap |
| `base_token_holders>=minHolders` | `minHolders` | Minimum holder count |
| `volume>=minVolume` | `minVolume` | Minimum volume pada `timeframe` |
| `tvl>=minTvl` | `minTvl` | Minimum TVL |
| `tvl<=maxTvl` | `maxTvl` | Maksimum TVL, jika tidak `null` |
| `dlmm_bin_step>=minBinStep` | `minBinStep` | Minimum bin step |
| `dlmm_bin_step<=maxBinStep` | `maxBinStep` | Maksimum bin step |
| `fee_active_tvl_ratio>=minFeeActiveTvlRatio` | `minFeeActiveTvlRatio` | Minimum fee/active TVL ratio |
| `base_token_organic_score>=minOrganic` | `minOrganic` | Minimum organic score base token |
| `quote_token_organic_score>=minQuoteOrganic` | `minQuoteOrganic` | Minimum organic score quote token |
| `base_token_created_at<=...` | `minTokenAgeHours` | Token harus cukup tua, jika diset |
| `base_token_created_at>=...` | `maxTokenAgeHours` | Token tidak boleh terlalu tua, jika diset |
| `base_token_launchpad=[...]` | `allowedLaunchpads` | Allow-list launchpad, jika diisi |

## Filter Internal Setelah Discovery

Setelah pool diterima dari API, Meridian masih menjalankan filter internal:

- Reject token yang ada di `token-blacklist.json`.
- Reject deployer yang ada di dev blocklist.
- Reject launchpad yang masuk `blockedLaunchpads`.
- Reject pool non-DLMM.
- Reject pool dengan volatility kosong, non-numeric, atau `<= 0`.
- Reject pool yang sudah punya open position.
- Reject base token yang sudah sedang di-hold di pool lain.
- Reject pool yang sedang cooldown.
- Reject base mint yang sedang cooldown.
- Reject quote token di luar whitelist.

Quote token whitelist default:

| Token | Mint |
| --- | --- |
| wSOL | `So11111111111111111111111111111111111111112` |
| USDC | `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` |
| USDT | `Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB` |

Whitelist quote token bisa dioverride via environment variable `ALLOWED_QUOTE_MINTS`.

## Safety Filter Rugcheck dan RPC

Safety gate berjalan untuk setiap kandidat final sebelum dikirim ke agent:

| Filter | Default / sumber | Efek |
| --- | --- | --- |
| Token-2022 program | RPC parsed mint | Accepted by default jika extensions aman untuk DLMM |
| Permanent Delegate | Token-2022 extension | Reject |
| Transfer Fee `> 0` | Token-2022 extension | Reject |
| Transfer Hook | Token-2022 extension | Reject |
| Non-transferable | Token-2022 extension | Reject |
| Default Account State frozen | Token-2022 extension | Reject |
| Confidential Transfer | Token-2022 extension | Flag ke agent, tidak reject otomatis |
| dangerous/hidden hook-like extension | Token-2022 extension | Reject |
| RPC mint parse gagal | hardcoded | Reject fail-closed |
| `freezeAuthority` aktif | RPC | Reject |
| `mintAuthority` aktif | RPC | Reject |
| authority status unknown | RPC/Rugcheck | Reject |
| `rugcheckScore > MAX_RUGCHECK_SCORE` | env default `2000` | Reject |
| dangerous Rugcheck risks | hardcoded keywords | Reject |
| `lpLockedPct < MIN_LP_LOCKED_PCT` | env default `50` | Reject |
| `lpLockedPct < 80` dan score `> 500` | hardcoded | Reject |

Token-2022 nuance:

- Meteora DLMM sudah support Token-2022, jadi bot tidak lagi blanket reject semua Token-2022.
- Extension seperti `MetadataPointer` atau metadata-only extension bisa diterima.
- Extension yang bisa menghambat exit, mengambil transfer fee, atau mengarahkan transfer melalui arbitrary program tetap di-hard-reject.
- Hasil validasi Token-2022 disimpan di `pool.safety.tokenExtensions` dan `pool.safety.flaggedExtensions`.

Dangerous Rugcheck keywords:

- `freeze`
- `mint`
- `honeypot`
- `high ownership`
- `top holder`
- `rugged`

Related env:

| Env | Default | Fungsi |
| --- | ---: | --- |
| `MIN_LP_LOCKED_PCT` | `50` | Minimum LP locked percentage |
| `MAX_RUGCHECK_SCORE` | `2000` | Maksimum Rugcheck risk score |
| `RUGCHECK_CONCURRENCY` | `3` | Jumlah parallel safety checks |
| `TOKEN_SCREENING_CACHE_TTL_MS` | `300000` | Cache safety result per mint |

## PVP Symbol Filter

Jika `avoidPvpSymbols=true`, Meridian mengecek token rival dengan symbol yang sama.

Konstanta PVP risk:

| Konstanta | Nilai |
| --- | ---: |
| `PVP_SHORTLIST_LIMIT` | `2` |
| `PVP_RIVAL_LIMIT` | `2` |
| `PVP_MIN_ACTIVE_TVL` | `5000` |
| `PVP_MIN_HOLDERS` | `500` |
| `PVP_MIN_GLOBAL_FEES_SOL` | `30` |

Behavior:

- Jika `avoidPvpSymbols=true` dan `blockPvpSymbols=false`, kandidat hanya diberi flag/context PVP untuk agent.
- Jika `blockPvpSymbols=true`, kandidat PVP di-hard-filter sebelum agent memilih pool.

## Indicator Confirmation

Saat ini `chartIndicators.enabled=false`, jadi filter indikator belum aktif.

Jika diaktifkan, kandidat harus lolos confirmation dari preset entry:

| Config | Nilai saat ini |
| --- | --- |
| `entryPreset` | `supertrend_break` |
| `exitPreset` | `supertrend_break` |
| `rsiLength` | `2` |
| `intervals` | `["5_MINUTE"]` |
| `candles` | `298` |
| `rsiOversold` | `30` |
| `rsiOverbought` | `80` |
| `requireAllIntervals` | `false` |

## Discord Signal Pre-Checks

Jika Discord listener digunakan, signal melewati pipeline ini sebelum masuk queue:

| Stage | Filter |
| --- | --- |
| Dedup | Reject address yang terlihat dalam 10 menit terakhir |
| Blacklist | Reject token di `token-blacklist.json` |
| Pool resolution | Harus bisa resolve ke Meteora DLMM pool |
| Rugcheck | Reject token rugged, score terlalu tinggi, atau top 10 holders terlalu terkonsentrasi |
| Deployer blacklist | Reject creator/deployer yang diblokir |
| Fees check | Reject jika global fees `< minTokenFeesSol` |

Catatan: pre-check Discord lebih longgar pada beberapa error eksternal. Jika Rugcheck atau fees API error, pre-check bisa pass dengan warning.

## Candidate Scoring

Kandidat yang lolos filter disortir dengan formula:

```js
fee_active_tvl_ratio * 1000
  + organic_score * 10
  + volume_window / 100
  + holders / 100
```

Implikasi:

- `fee_active_tvl_ratio` sangat dominan.
- `organic_score` tetap penting.
- `volume` dan `holders` berperan sebagai pembeda tambahan.
- Jika Rugcheck tidak reachable tapi RPC aman, final score dikalikan `0.5`.

## Timeframe-Scaled Defaults

Repo juga punya helper default threshold per timeframe di `screening-scales.js`:

| Timeframe | `minFeeActiveTvlRatio` | `minVolume` |
| --- | ---: | ---: |
| `5m` | `0.02` | `500` |
| `30m` | `0.15` | `1000` |
| `1h` | `0.2` | `10000` |
| `2h` | `0.4` | `20000` |
| `4h` | `0.4` | `2000` |
| `12h` | `1.5` | `60000` |
| `24h` | `2.0` | `10000` |

Untuk volatility, bot memakai minimal timeframe `30m`. Jika screening `timeframe` lebih pendek dari `30m`, metric volatility/volume untuk filter akan direfresh memakai `30m`.

## Risk Notes

Config saat ini sudah lebih selektif untuk mencari pool dengan fee printing dan kualitas token yang lebih sehat:

- `minOrganic=60`
- `minHolders=200`
- `minBinStep=20`
- `minTokenFeesSol=2`
- `maxMcap=50000000`
- `minVolume=2000`
- `minFeeActiveTvlRatio=0.05`
- `minTvl=20000`

Pros:

- Kandidat lebih aktif dan tidak terlalu sepi.
- Fee/active TVL lebih kuat untuk expected LP profitability.
- Organic score kembali ke baseline Meridian yang lebih sehat.
- TVL minimum lebih mature dibanding threshold degen awal.

Cons:

- Kandidat akan lebih sedikit.
- Beberapa early opportunity bisa terlewat.
- `minTokenFeesSol=2` masih relatif longgar untuk membedakan organic traction vs low-quality launch.
- `blockPvpSymbols=false` berarti kandidat PVP masih bisa dipilih agent.

Untuk live capital, pertimbangkan staging:

- Mulai dari `dryRun=true`.
- Naikkan `minTokenFeesSol` setelah melihat hit-rate.
- Gunakan `blockPvpSymbols=true` jika banyak symbol clone masuk.
- Pertimbangkan `minTokenAgeHours` jika ingin menghindari pool terlalu baru.
- Jaga `maxPositions`, `deployAmountSol`, stop-loss, dan trailing take-profit tetap konservatif.

## Risk Warning

Filter screening hanya mengurangi probabilitas masuk pool buruk, bukan jaminan profit. DLMM LP tetap punya risiko impermanent loss, adverse selection, rug pull, API/RPC failure, smart contract risk, dan market manipulation. Semua keputusan deployment harus dianggap probabilistik, data-dependent, dan high risk.
