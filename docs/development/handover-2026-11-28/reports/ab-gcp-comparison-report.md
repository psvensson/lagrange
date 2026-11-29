# Paired GCP Warm-Cluster A/B Benchmark Report (`ab-gcp-20261128`)

## 1. Executive Summary & Provenance

Both the **Integrated Performance Candidate (`bench/candidate-20261128`)** and the **Repaired Baseline Control (`bench/control-20261128`)** completed all 3 consecutive warm-cluster trials (`--execution-target gcp --profile research --trials 3 --strategies baseline`, 100 measured operations at 2.5 tx/s offered rate across 2 workers per trial, 300 measured operations per arm) on the same 6-VM `e2-standard-4` (`pd-ssd`, `us-central1-a`) GCP cluster with `exitCode: 0`, `stoppedReason: null`, `0` unresolved outcomes, `0` aborts, `0` transport failures, and `100%` T-B request-to-server telemetry join (`300 / 300` requests per arm, `pageCount: 3` per trial = 1 page per node).

| Provenance Field | Arm 1 — Repaired Baseline Control (`bench-gcp-control-20261128`) | Arm 2 — Integrated Performance Candidate (`bench-gcp-candidate-20261128`) |
| --- | --- | --- |
| **Product Commit** | `9fe9e47ba57aa649099d4a217f0d74b419a926dd` | `22b502ad77784f4c7b1ca9d082c6c86cbc9ac778` |
| **Expected / Booted Source Fingerprint** | `32ab997edd85cd33` | `c276426695031817` |
| **Harness Commit** | `82d82582840a6c68203f5157c4cfb29ff10a56ef` (clean) | `82d82582840a6c68203f5157c4cfb29ff10a56ef` (clean) |
| **Container Image Digest Ref** | `lagrange-exp@sha256:427bd3e1a9af2f3cb663e4cfc483588ba49266d171bf0c99170c4b114ae36c84` | `lagrange-exp@sha256:f9aadde33d75e5446585b7ced1915c3ec4f09478d5c42a10932cc8d724139f5d` |
| **RootFS Content Identity** | `sha256:eba928f8d42c09b88015aaad7826d1fb4e7b9e3d1d98a25bd67deec7630b43a4` | `sha256:259bf0684b8f38948bca4a50ad1c03712b5d86e868974b5fa277a1bb1c042542` |
| **Substrate** | `gcp-same-zone` (`us-central1-a`, `e2-standard-4`, 4 vCPU, 15.6 GB RAM, `pd-ssd`) | `gcp-same-zone` (`us-central1-a`, `e2-standard-4`, 4 vCPU, 15.6 GB RAM, `pd-ssd`) |
| **Data Hosts (Nodes 1..3)** | `10.128.0.29`, `10.128.0.26`, `10.128.0.30` | `10.128.0.29`, `10.128.0.26`, `10.128.0.30` |
| **Dedicated Load Generator Host** | `10.128.0.34` (`lagrange-bench-6`, Node `v22.23.5`) | `10.128.0.34` (`lagrange-bench-6`, Node `v22.23.5`) |
| **Inter-Node RTT (`atDeployment` / `before` / `after` median)** | `0.246 / 0.240 / 0.250 ms` (0% loss) | `0.260 / 0.235 / 0.225 ms` (0% loss) |
| **Trials Completed** | `3 / 3` (`exitCode: 0`) | `3 / 3` (`exitCode: 0`) |

---

## 2. Headline Strategy-Level A/B Comparison (3 Warm Trials Pooled, `baseline` Strategy)

| Metric | Control (`bench-gcp-control-20261128`) | Candidate (`bench-gcp-candidate-20261128`) | Delta / Speedup |
| --- | --- | --- | --- |
| **Committed / Offered** | `295 / 300` (`98.33%`) | `296 / 300` (`98.67%`) | `+1` committed tx |
| **Mean Committed Goodput (`committedPerSec`)** | `0.494 tx/s` | `1.190 tx/s` | **+140.89% (2.41x higher)** |
| **Overall Execution Latency `p50 / p95 / p99`** (`n`) | `3153.10 / 9081.92 / 13419.78 ms` (`n=295`) | `1330.40 / 3976.91 / 5877.89 ms` (`n=296`) | **-57.81% p50 (2.37x) / -56.21% p95 (2.28x) / -56.20% p99 (2.28x)** |
| **`new_order` Execution Latency `p50 / p95 / p99`** (`n`) | `3911.24 / 10448.47 / 13419.78 ms` (`n=151`) | `1906.24 / 5291.48 / 5877.89 ms` (`n=152`) | **-51.26% p50 (2.05x) / -49.36% p95 (1.97x) / -56.20% p99 (2.28x)** |
| **`payment` Execution Latency `p50 / p95 / p99`** (`n`) | `2559.64 / 4522.98 / 4825.18 ms` (`n=105`) | `936.13 / 1616.72 / 1722.76 ms` (`n=105`) | **-63.43% p50 (2.73x) / -64.26% p95 (2.80x) / -64.30% p99 (2.80x)** |
| **`order_status` Execution Latency `p50 / p95 / p99`** (`n`) | `464.23 / 735.60 / 735.60 ms` (`n=9`) | `206.69 / 276.18 / 276.18 ms` (`n=9`) | **-55.48% p50 (2.25x) / -62.45% p95 (2.66x)** |
| **`delivery` Execution Latency `p50 / p95 / p99`** (`n`) | `3391.30 / 6302.67 / 6302.67 ms` (`n=15`) | `1073.15 / 2922.32 / 2922.32 ms` (`n=15`) | **-68.36% p50 (3.16x) / -53.63% p95 (2.16x)** |
| **`stock_level` Execution Latency `p50 / p95 / p99`** (`n`) | `541.86 / 1081.23 / 1081.23 ms` (`n=15`) | `162.91 / 468.68 / 468.68 ms` (`n=15`) | **-69.93% p50 (3.33x) / -56.65% p95 (2.31x)** |
| **End-to-End Latency `p50 / p95 / p99`** | `88287.52 / 168711.95 / 174079.60 ms` | `32496.90 / 60331.76 / 62992.01 ms` | **-63.19% p50 (2.72x) / -64.24% p95 (2.80x) / -63.81% p99 (2.76x)** |
| **Queue Wait (`endToEnd p50 - execution p50`)** | `85134.42 ms` | `31166.50 ms` | **-63.39% (-53967.92 ms)** |
| **Metadata Submissions / Committed Tx (`mean / p50 / p95`)** | `22.553 / 26 / 27` | `14.182 / 16 / 16` | **-37.12% mean (-8.371 entries/tx, -10 at p50)** |
| **Metadata Persist Time / Committed Tx (`meanTotalMs`)** | `2510.257 ms` | `847.892 ms` | **-66.22% (-1662.365 ms/tx, 2.96x faster)** |
| **Coordinator Write Bytes Delta / Trial (`mean`)** | `714.08 MB` (`714,084,352 B`) | `294.39 MB` (`294,389,077 B`) | **-58.77% (-419.70 MB disk writes/trial, 2.43x reduction)** |

---

## 3. Trial-by-Trial Latency, Goodput, Drain & Accounting Comparison

| Metric | Control Trial 1 (`r001`) | Control Trial 2 (`r002`) | Control Trial 3 (`r003`) | Candidate Trial 1 (`r001`) | Candidate Trial 2 (`r002`) | Candidate Trial 3 (`r003`) |
| --- | --- | --- | --- | --- | --- | --- |
| **Transition Kind** | `fresh-deployment` | `retained-process` | `retained-process` | `fresh-deployment` | `retained-process` | `retained-process` |
| **State / Failure Code** | `completed` / `null` | `completed` / `null` | `completed` / `null` | `completed` / `null` | `completed` / `null` | `completed` / `null` |
| **Committed / Offered** | `98 / 100` | `99 / 100` | `98 / 100` | `100 / 100` | `97 / 100` | `99 / 100` |
| **Total Attempts / Retryable Conflicts** | `130 / 32` | `132 / 33` | `134 / 36` | `136 / 36` | `137 / 40` | `133 / 34` |
| **Conflict Exhausted / Aborted / Unresolved** | `2 / 0 / 0` | `1 / 0 / 0` | `2 / 0 / 0` | `0 / 0 / 0` | `3 / 0 / 0` | `1 / 0 / 0` |
| **Transport Failures / Ambiguous Commits** | `0 / 0` | `0 / 0` | `0 / 0` | `0 / 0` | `0 / 0` | `0 / 0` |
| **Committed Goodput (`committedPerSec`)** | `0.505 tx/s` | `0.469 tx/s` | `0.507 tx/s` | `1.208 tx/s` | `1.141 tx/s` | `1.221 tx/s` |
| **Window / Drain (`windowMs` = `drainMs`)** | `193879.59 ms` | `211078.13 ms` | `193328.91 ms` | `82792.01 ms` | `85003.83 ms` | `81107.31 ms` |
| **Drain Overrun (`drainOverrunMs`)** | `173879.60 ms` | `191078.13 ms` | `173328.91 ms` | `62792.01 ms` | `65003.83 ms` | `61107.31 ms` |
| **Warmup Duration (`warmupSec`)** | `15.33 s` | `18.89 s` | `21.71 s` | `7.26 s` | `7.11 s` | `7.95 s` |
| **Overall Execution `p50 / p95 / p99` (ms)** | `2979.29 / 9081.92 / 13419.78` (`n=98`) | `3308.22 / 10906.45 / 13573.64` (`n=99`) | `3153.10 / 8912.95 / 10614.79` (`n=98`) | `1356.74 / 4492.30 / 5672.89` (`n=100`) | `1330.40 / 3869.77 / 5877.89` (`n=97`) | `1202.07 / 3976.91 / 5965.42` (`n=99`) |
| **`new_order` Execution `p50 / p95 / p99` (ms)** | `3553.31 / 10448.47 / 13419.78` (`n=50`) | `4352.00 / 11386.16 / 13573.64` (`n=51`) | `3911.24 / 10060.91 / 10614.79` (`n=50`) | `1961.83 / 5291.48 / 5861.70` (`n=52`) | `1697.61 / 5651.81 / 5877.89` (`n=49`) | `1906.24 / 4458.97 / 5965.42` (`n=51`) |
| **`payment` Execution `p50 / p95 / p99` (ms)** | `2601.90 / 4618.10 / 4637.86` (`n=35`) | `2528.11 / 4522.98 / 4854.23` (`n=35`) | `2559.64 / 4423.35 / 4825.18` (`n=35`) | `797.31 / 1616.72 / 1722.76` (`n=35`) | `986.77 / 1662.89 / 1972.75` (`n=35`) | `936.13 / 1407.24 / 1627.99` (`n=35`) |
| **End-to-End `p50 / p95 / p99` (ms)** | `88287.52 / 168711.95 / 174079.60` | `101673.05 / 185282.79 / 191278.13` | `83636.25 / 168191.69 / 173528.91` | `32496.90 / 59005.33 / 62992.01` | `33776.81 / 63352.73 / 65373.69` | `30289.83 / 60331.76 / 61611.35` |
| **Queue Wait at `p50` (`endToEnd - execution`)** | `85308.23 ms` | `98364.83 ms` | `80483.15 ms` | `31140.16 ms` | `32446.41 ms` | `29087.76 ms` |

---

## 4. Replicated Metadata Submissions & Persistence Time per Committed Transaction

### 4.1 Overall & By Purpose (Strategy-Level 3-Trial Mean and Per-Trial)

| Purpose | Control Submissions / Committed Tx (`T1 / T2 / T3` -> **Mean**) | Candidate Submissions / Committed Tx (`T1 / T2 / T3` -> **Mean**) | Submission Delta | Control Persist Ms / Committed Tx (`T1 / T2 / T3` -> **Mean**) | Candidate Persist Ms / Committed Tx (`T1 / T2 / T3` -> **Mean**) | Persist Ms Delta |
| --- | --- | --- | --- | --- | --- | --- |
| **Total (All Purposes)** | `22.541 / 22.576 / 22.541` -> **22.553** (`p50=26, p95=27`) | `14.210 / 14.144 / 14.192` -> **14.182** (`p50=16, p95=16`) | **-8.371 (-37.12%)** | `2454.63 / 2644.62 / 2431.53` -> **2510.257 ms** | `795.86 / 894.31 / 853.51` -> **847.892 ms** | **-1662.365 ms (-66.22%)** |
| `registration` | `1.000 / 1.000 / 1.000` -> **1.000** | `1.000 / 1.000 / 1.000` -> **1.000** | `0.000` | `133.98 / 148.06 / 144.99` -> **142.346 ms** | `60.94 / 69.28 / 58.70` -> **62.976 ms** | **-79.370 ms (-55.76%)** |
| `participantAdmission` | `8.367 / 8.384 / 8.367` -> **8.373** | `4.200 / 4.175 / 4.192` -> **4.189** | **-4.184 (-49.97%)** | `819.76 / 892.80 / 817.19` -> **843.250 ms** | `191.76 / 200.57 / 206.88` -> **199.736 ms** | **-643.514 ms (-76.31%)** |
| `statementOutcome` | `0.969 / 0.970 / 0.969` -> **0.969** | `0.970 / 0.959 / 0.970` -> **0.966** | `-0.003` | `45.75 / 50.69 / 55.09` -> **50.508 ms** | `30.94 / 35.40 / 40.16` -> **35.497 ms** | **-15.011 ms (-29.72%)** |
| `manifestFreeze` | `1.000 / 1.000 / 1.000` -> **1.000** | `1.000 / 1.000 / 1.000` -> **1.000** | `0.000` | `92.69 / 102.14 / 94.18` -> **96.337 ms** | `48.53 / 66.78 / 63.13` -> **59.480 ms** | **-36.857 ms (-38.26%)** |
| `preparing` | `5.102 / 5.111 / 5.102` -> **5.105** | `0.920 / 0.918 / 0.919` -> **0.919** | **-4.186 (-82.00%)** | `486.76 / 551.85 / 526.33` -> **521.645 ms** | `35.40 / 44.07 / 42.49` -> **40.656 ms** | **-480.989 ms (-92.21%)** |
| `decisionAndCommitting` | `1.000 / 1.000 / 1.000` -> **1.000** | `1.000 / 1.000 / 1.000` -> **1.000** | `0.000` | `95.35 / 100.69 / 101.42` -> **99.154 ms** | `32.29 / 45.22 / 45.05` -> **40.854 ms** | **-58.300 ms (-58.80%)** |
| `settlement` | `5.102 / 5.111 / 5.102` -> **5.105** | `5.120 / 5.093 / 5.111` -> **5.108** | `+0.003` | `780.33 / 798.39 / 692.33` -> **757.015 ms** | `396.00 / 432.98 / 397.10` -> **408.694 ms** | **-348.321 ms (-46.01%)** |

### 4.2 Metadata & Server Timings By Operation Kind (3-Trial Strategy Summary)

| Operation Kind | Arm | Joined Samples | `metadataSubmissionsMean` | `metadataPersistTotalMsMean` | `commitRunMsMean` | `serverTotalMs` (`mean / p50 / p95`) |
| --- | --- | --- | --- | --- | --- | --- |
| **`new_order`** | Control | `155` | `21.542` (`21.53 / 22.02 / 21.08`) | `2472.891 ms` (`2432.0 / 2698.8 / 2287.8`) | `989.215 ms` | `3032.457 / 2925.614 / 4595.060 ms` |
| **`new_order`** | Candidate | `155` | `13.652` (`13.40 / 13.67 / 13.89`) (**-36.63%**) | `772.356 ms` (`688.2 / 816.3 / 812.5`) (**-68.77%**) | `434.782 ms` (**-56.05%**) | `1218.000 / 1168.309 / 2045.486 ms` (**-59.83% mean**) |
| **`payment`** | Control | `105` | `19.019` (`20.74 / 18.66 / 17.66`) | `2116.974 ms` (`2317.2 / 2165.0 / 1868.7`) | `884.774 ms` | `2729.208 / 2695.015 / 5006.620 ms` |
| **`payment`** | Candidate | `105` | `12.276` (`13.03 / 11.97 / 11.83`) (**-35.45%**) | `668.006 ms` (`663.4 / 702.3 / 638.3`) (**-68.45%**) | `405.534 ms` (**-54.17%**) | `1108.085 / 1089.292 / 1993.450 ms` (**-59.40% mean**) |
| **`order_status`** | Control | `9` | `14.444` | `1626.063 ms` | `691.439 ms` | `2196.861 / 2453.043 / 3216.187 ms` |
| **`order_status`** | Candidate | `9` | `10.667` (**-26.15%**) | `666.883 ms` (**-58.99%**) | `457.048 ms` (**-33.90%**) | `880.790 / 1053.009 / 1110.444 ms` (**-59.91% mean**) |
| **`delivery`** | Control | `15` | `18.000` | `1863.829 ms` | `782.881 ms` | `2708.090 / 2695.610 / 3693.838 ms` |
| **`delivery`** | Candidate | `15` | `12.000` (**-33.33%**) | `822.617 ms` (**-55.86%**) | `546.492 ms` (**-30.20%**) | `1152.691 / 1146.879 / 2194.678 ms` (**-57.44% mean**) |
| **`stock_level`** | Control | `15` | `16.733` | `1985.979 ms` | `826.285 ms` | `2597.579 / 2654.379 / 4301.336 ms` |
| **`stock_level`** | Candidate | `15` | `10.133` (**-39.44%**) | `630.629 ms` (**-68.25%**) | `290.432 ms` (**-64.85%**) | `1102.186 / 1105.942 / 1493.061 ms` (**-57.57% mean**) |

---

## 5. Phase & COMMIT Sub-Phase Decomposition

### 5.1 Statement Phase Timings (`phaseTimingsMs`, 3-Trial Strategy Summary & Per-Trial)

| Phase | Control `samples` | Control `runMs` (`mean / p50 / p95`) | Control Per-Trial `runMs` Mean (`T1 / T2 / T3`) | Candidate `samples` | Candidate `runMs` (`mean / p50 / p95`) | Candidate Per-Trial `runMs` Mean (`T1 / T2 / T3`) | Delta (`mean / p50 / p95`) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **`BEGIN`** | `396` | `138.824 / 110.580 / 300.582 ms` | `133.29 / 149.77 / 133.42 ms` | `406` | `60.177 / 35.585 / 181.476 ms` | `59.75 / 63.12 / 57.66 ms` | **-56.65% mean / -67.82% p50 / -39.63% p95** |
| **`READ`** | `3934` | `13.705 / 3.243 / 64.027 ms` | `13.71 / 14.84 / 12.56 ms` | `3851` | `7.695 / 2.849 / 31.951 ms` | `8.34 / 7.08 / 7.67 ms` | **-43.85% mean / -12.15% p50 / -50.10% p95** |
| **`WRITE`** | `4630` | `112.019 / 12.732 / 426.704 ms` | `105.60 / 114.42 / 116.05 ms` | `4546` | `38.664 / 4.869 / 159.961 ms` | `39.35 / 40.18 / 36.47 ms` | **-65.48% mean / -61.76% p50 / -62.51% p95** |
| **`COMMIT`** | `296` | `910.302 / 887.877 / 1448.158 ms` | `901.50 / 957.84 / 871.57 ms` | `296` | `440.374 / 424.894 / 882.084 ms` | `397.65 / 481.24 / 442.23 ms` | **-51.62% mean / -52.15% p50 / -39.09% p95** |
| **`ROLLBACK`** | `99` | `685.205 / 650.463 / 1105.273 ms` | `650.77 / 748.49 / 656.36 ms` | `106` | `321.578 / 253.562 / 668.258 ms` | `330.01 / 321.47 / 313.26 ms` | **-53.07% mean / -61.02% p50 / -39.54% p95** |

*(Note: `waitBehindOtherWorkMs` across all phases in both arms was `0.005–0.009 ms` mean / `0.005–0.007 ms` p50.)*

### 5.2 COMMIT Sub-Phase Timings (`commitSubPhaseTimingsMs`, 3-Trial Strategy Summary & Per-Trial)

| COMMIT Sub-Phase | Control `samples` | Control `mean / p50 / p95` (ms) | Control Per-Trial Mean (`T1 / T2 / T3`) | Candidate `samples` | Candidate `mean / p50 / p95` (ms) | Candidate Per-Trial Mean (`T1 / T2 / T3`) | Delta (`mean / p50 / p95`) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **`FREEZE`** | `296` | `96.622 / 74.904 / 220.596` | `92.80 / 102.53 / 94.54` | `296` | `59.849 / 46.929 / 153.510` | `48.93 / 67.14 / 63.48` | **-38.06% mean / -37.35% p50 / -30.41% p95** |
| **`PREPARE_FANOUT`** | `272` | `243.608 / 235.559 / 421.603` | `230.07 / 252.81 / 247.94` | `272` | `81.639 / 73.189 / 194.156` | `65.43 / 94.99 / 84.49` | **-66.49% mean / -68.93% p50 / -53.95% p95** |
| **`PREPARED_STATUS`** | `271` | `79.915 / 61.830 / 202.035` | `74.80 / 92.49 / 72.46` | `272` | `44.721 / 28.485 / 127.361` | `38.60 / 48.31 / 47.26` | **-44.04% mean / -53.93% p50 / -36.96% p95** |
| **`DECISION`** | `296` | `99.069 / 76.663 / 211.530` | `95.07 / 100.71 / 101.43` | `296` | `40.868 / 23.265 / 139.508` | `32.31 / 45.23 / 45.07` | **-58.75% mean / -69.65% p50 / -34.05% p95** |
| **`COMMIT_FANOUT`** | `271` | `309.707 / 298.821 / 497.331` | `312.51 / 328.07 / 288.54` | `272` | `169.591 / 141.899 / 370.739` | `159.53 / 185.41 / 163.84` | **-45.24% mean / -52.51% p50 / -25.45% p95** |
| **`SETTLEMENT`** | `296` | `132.748 / 114.646 / 297.968` | `146.59 / 135.44 / 116.21` | `296` | `67.581 / 37.644 / 193.154` | `73.83 / 67.11 / 61.81` | **-49.09% mean / -67.16% p50 / -35.18% p95** |
| **`commitUnattributedMs`** | `296` | `0.164 / 0.115 / 0.231` | `0.126 / 0.201 / 0.165` | `296` | `0.152 / 0.101 / 0.210` | `0.118 / 0.166 / 0.171` | `-7.32% mean` (`~0.15 ms`) |

---

## 6. Event Loop, CPU, Disk Write & T-B Observer Overhead Diagnostics

### 6.1 Coordinator & Cluster Resource Diagnostics

| Metric | Control (`T1 / T2 / T3` -> **Mean**) | Candidate (`T1 / T2 / T3` -> **Mean**) | Delta |
| --- | --- | --- | --- |
| **Coordinator Node ID** | `00000000-0000-4000-8000-000000000003` | `00000000-0000-4000-8000-000000000003` | Same node (`lagrange-bench-3`) |
| **Coordinator `eventLoopDelayMs`** | `11.87 / 13.11 / 11.43` -> **12.137 ms** (`p50=11.87`) | `6.37 / 5.76 / 5.84` -> **5.990 ms** (`p50=5.84`) | **-50.65% (-6.147 ms, 2.03x lower)** |
| **Cluster Mean `eventLoopDelayMs`** | `8.743 / 9.153 / 9.643` -> **9.180 ms** | `4.780 / 4.777 / 4.600` -> **4.719 ms** | **-48.59% (-4.461 ms, 1.95x lower)** |
| **Coordinator `eventLoopUtilizationPercent`** | `87.94% / 88.06% / 86.23%` -> **87.410%** | `86.61% / 82.00% / 81.87%` -> **83.493%** | **-3.917 pct pts** (at 2.41x higher throughput!) |
| **Cluster Mean `eventLoopUtilizationPercent`** | `80.37% / 79.77% / 83.57%` -> **81.236%** | `74.19% / 73.36% / 72.72%` -> **73.423%** | **-7.813 pct pts** |
| **Coordinator `mainThreadCpuPercent`** | `73.43% / 71.35% / 70.47%` -> **71.750%** | `78.86% / 71.75% / 71.95%` -> **74.187%** | `+2.437 pct pts` |
| **Coordinator `writeBytesDelta` per Trial** | `713.38 / 724.21 / 704.67 MB` -> **714.08 MB** | `293.99 / 291.94 / 297.23 MB` -> **294.39 MB** | **-58.77% (-419.70 MB/trial, 2.43x reduction)** |
| **Coordinator `writeBytesPerSec`** | `2.93 / 2.76 / 2.85 MB/s` -> **2.85 MB/s** | `2.35 / 2.38 / 2.48 MB/s` -> **2.40 MB/s** | **-15.56%** (despite 2.41x higher tx/s!) |

### 6.2 T-B Observer Overhead & Join Completeness

| Observer Metric | Control (`T1 / T2 / T3` -> **Strategy Mean/Sum**) | Candidate (`T1 / T2 / T3` -> **Strategy Mean/Sum**) |
| --- | --- | --- |
| **`preWindowCaptureElapsedMs`** | `897 / 1373 / 1525 ms` -> **1265.000 ms** mean | `911 / 1411 / 1528 ms` -> **1283.333 ms** mean |
| **`collectionElapsedMs`** | `926 / 1074 / 978 ms` -> **992.667 ms** mean | `1142 / 1066 / 1058 ms` -> **1088.667 ms** mean |
| **`totalAnswerBuildMs`** | `50.800 / 89.270 / 117.322 ms` -> **85.797 ms** mean | `46.635 / 77.554 / 94.854 ms` -> **73.014 ms** mean |
| **`pageCount` (across 3 nodes)** | `3 / 3 / 3` (`1` page per node per trial) | `3 / 3 / 3` (`1` page per node per trial) |
| **`totalObservationCountDelta`** | `49165 / 50123 / 48204` -> **147,492** total (`121.127` obs/sample) | `41124 / 40021 / 40306` -> **121,451** total (`104.575` obs/sample) |
| **`totalServerSamples` (`warmup + measurement`)** | `143 (13+130) / 145 (13+132) / 147 (13+134)` -> **435** (`39+396`) | `149 (13+136) / 150 (13+137) / 146 (13+133)` -> **445** (`39+406`) |
| **`joinedRequests` / `unmatchedRequests`** | `100/0`, `100/0`, `100/0` -> **300 / 0 (100% joined)** | `100/0`, `100/0`, `100/0` -> **300 / 0 (100% joined)** |

---

## 7. Artifact Locations & GCP Teardown Verification

- **Artifact Directory**: `/mnt/data/peter/projects/lagrange-oltp-perf-20261128/gcp/ab-gcp-20261128/`
  - VM Lifetime Verification: `/mnt/data/peter/projects/lagrange-oltp-perf-20261128/gcp/ab-gcp-20261128/vm-lifetime-verification.json`
  - Candidate Campaign Summary & Raw Observations: `/mnt/data/peter/projects/lagrange-oltp-perf-20261128/gcp/ab-gcp-20261128/bench-gcp-candidate-20261128/comparative-campaign-bench-gcp-candidate-20261128.json`, `/mnt/data/peter/projects/lagrange-oltp-perf-20261128/gcp/ab-gcp-20261128/bench-gcp-candidate-20261128/raw-observations.ndjson`
  - Control Campaign Summary & Raw Observations: `/mnt/data/peter/projects/lagrange-oltp-perf-20261128/gcp/ab-gcp-20261128/bench-gcp-control-20261128/comparative-campaign-bench-gcp-control-20261128.json`, `/mnt/data/peter/projects/lagrange-oltp-perf-20261128/gcp/ab-gcp-20261128/bench-gcp-control-20261128/raw-observations.ndjson`
  - Teardown Log: `/mnt/data/peter/projects/lagrange-oltp-perf-20261128/gcp/ab-gcp-20261128/teardown.log`
- **GCP Teardown Verification (`something-2e584`)**:
  - `lagrange-bench-1..6` instances: **0 remaining** (all 6 deleted)
  - `lagrange-bench-1..6` persistent disks: **0 remaining** (all 6 deleted)
  - `lagrange-bench-internal` firewall rule: **0 remaining** (deleted)
