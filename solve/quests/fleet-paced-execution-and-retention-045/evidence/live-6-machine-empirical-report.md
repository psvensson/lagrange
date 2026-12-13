# Live 6-Machine Paced Fleet Execution Evidence (v0.4.4 Candidate `8a45f551d`)

Measured across all 6 home-lab machines during the exact-SHA `8a45f551df9518422959b4d3c7c38432b026c2b3` qualification
(`corpus-full-v1` receipt `6cb4e7b7129e567b330a98bae8f639408cce3b2c`, `release-full-v1` receipt `45c6b1c5f4561e8ef664b7db4850c8c1ba4b4aa7`),
with zero modifications to the frozen v0.4.4 candidate, its tests, or its proof semantics.

## Verified Sustainable Per-Host Pacing Envelopes (<= 80C CPU Ceiling)

| Host | OS Control | Concurrency Cap | Peak Measured CPU | Empirical Files/Hr (Paced) | Notes |
| --- | --- | --- | --- | --- | --- |
| `controller` | `systemd-run --user --scope` + `taskset -c 0,12,13` | `jobs=2` | 68C (500ms 80C hard watchdog) | ~2,700-3,600 | 1 P-core + 2 E-cores eliminated E-core TAP timeout |
| `carinas-windows` | `systemd-run --user --scope` + `taskset -c 0-7` (WSL2) | `jobs=4` | ~48C (Win32 ThermalZoneInformation) | ~1,200-2,700 | Owner-authorized; 389/389 + 175/175 + 41/41 + 33/33 + 26/26 |
| `adams-gamla` | `systemd-run --user --scope -p CPUQuota=100%` | `jobs=1` | 65C (vs 78C uncapped) | ~170-1,020 | Sustained 30m mixed bootstrap/integration at 44-65C |
| `tv-dator` | `systemd-run --user --scope` + `taskset -c 0` | `jobs=1` | 74C steady (76C proactive stop vs 85C uncapped) | ~960-1,220 | 50/50 + 45/45 at <=74C; proactive stop flushed 100% |
| `lenovo-laptop` | `systemd-run --user --scope -p CPUQuota=100%` | `jobs=1` | 74C (vs 81C uncapped) | ~570 | 10/10 + 10/10 + 50/50 PASS before Wi-Fi sleep |
| `adam-laptop` | `systemd-run --user --scope -p CPUQuota=50%` | `jobs=1` | 70C (vs 85C uncapped) | ~295 | 28/28 PASS at max 70C CPU / 25C NVMe before Wi-Fi sleep |

## Recorded External Paced Batches (All Post-Clean Verified `holder=FREE wt=CLEAN`)

| Batch | Host | Control | Planned | Passed | Failed | Elapsed (s) | Max CPU (C) | Thermal Stop | Proof Custody |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| `batch-adam-28` | `adam-laptop` | `quota:50, jobs=1` | 28 | 28 | 0 | 342.8 | 70 | no | clean (`problems: []`) |
| `batch-gamla-153` | `adams-gamla` | `quota:100, jobs=1` | 153 | 152 | 1 | 812.2 | 65 | no | partial/retried (152 admitted) |
| `batch-lenovo-10` | `lenovo-laptop` | `quota:100, jobs=1` | 10 | 10 | 0 | 191.8 | 71 | no | clean (`problems: []`) |
| `batch-lenovo-50` | `lenovo-laptop` | `quota:100, jobs=1` | 50 | 50 | 0 | 317.3 | 74 | no | clean (`problems: []`) |
| `batch-tv-160` | `tv-dator` | `affinity:0-1, jobs=1` | 160 | 32 | 0 | 138.7 | 77 | yes (flushed) | partial/retried (32 admitted) |
| `batch-tv-50` | `tv-dator` | `affinity:0, jobs=1` | 50 | 50 | 0 | 187.4 | 74 | no | clean (`problems: []`) |
| `pilot-adam-laptop-q100` | `adam-laptop` | `quota:100, jobs=1` | 10 | 0 | 0 | 2.6 | 78 | yes (flushed) | partial/retried (0 admitted) |
| `pilot-adam-laptop-q75` | `adam-laptop` | `quota:75, jobs=1` | 10 | 0 | 0 | 8.6 | 78 | yes (flushed) | partial/retried (0 admitted) |
| `pilot-adams-gamla` | `adams-gamla` | `quota:100, jobs=1` | 10 | 10 | 0 | 35.2 | 49 | no | clean (`problems: []`) |
| `pilot-lenovo-laptop` | `lenovo-laptop` | `quota:100, jobs=1` | 10 | 10 | 0 | 143.6 | 70 | no | clean (`problems: []`) |
| `pilot-tv-dator` | `tv-dator` | `affinity:0-3, jobs=2` | 15 | 0 | 0 | 4.6 | 76 | yes (flushed) | partial/retried (0 admitted) |
| `pilot-tv-dator-2core` | `tv-dator` | `affinity:0-1, jobs=1` | 15 | 15 | 0 | 45.0 | 74 | no | clean (`problems: []`) |
| `wave2-adams-gamla` | `adams-gamla` | `quota:100, jobs=1` | 98 | 83 | 1 | 1814.3 | 65 | no | partial/retried (83 admitted) |
| `wave2-carinas-tail` | `carinas-windows` | `affinity:0-7, jobs=4` | 175 | 175 | 0 | 230.4 | 0 | no | clean (`problems: []`) |
| `wave2-tv-dator` | `tv-dator` | `affinity:0, jobs=1` | 99 | 13 | 0 | 162.7 | 76 | yes (flushed) | partial/retried (13 admitted) |
| `wave2b-tv-dator` | `tv-dator` | `affinity:0, jobs=1` | 45 | 45 | 0 | 132.9 | 74 | no | clean (`problems: []`) |
| `wave2c-carinas-overflow` | `carinas-windows` | `affinity:0-7, jobs=4` | 41 | 41 | 0 | 553.4 | 0 | no | clean (`problems: []`) |
| `wave3-tv-from-adam` | `tv-dator` | `affinity:0, jobs=1` | 36 | 0 | 0 | 4.6 | 76 | yes (flushed) | partial/retried (0 admitted) |
| `wave3-tv-from-adam-2` | `tv-dator` | `affinity:0, jobs=1` | 36 | 3 | 0 | 28.6 | 76 | yes (flushed) | partial/retried (3 admitted) |
| `wave4-carinas-bootint` | `carinas-windows` | `affinity:0-7, jobs=4` | 33 | 33 | 0 | 576.0 | 0 | no | clean (`problems: []`) |

## Measured Fleet Efficiency & Bottleneck Findings (Motivating v0.4.5 Permanent Apparatus)

- **Total corpus verified:** 3,090 / 3,090 files, 123,190 assertions, admitted into exact-SHA `corpus-full-v1` (`6cb4e7b7129e567b330a98bae8f639408cce3b2c`).
- **Exact-corpus reuse in `release-full-v1`:** `planned: 0`, `reusedProofs: [corpus-full-v1@6cb4e7b7]`, completed in 8m45s without repeating any of the 3,090 corpus tests.
- **Repeated test work:** 182 files (5.9% of 3,090) were re-executed in Round 2 solely because two ad-hoc boundary batches overlapped Round 0 by 7+1 files (`test-execution-continuation.js` `RUN_OUTSIDE` invariant). The permanent v0.4.5 `fleet-scheduler.js` eliminates this completely via bounded, strictly disjoint batch assignment.
- **Setup overhead observed:** Creating and transferring a 355 MB full git bundle over Wi-Fi took ~3-5 minutes when temporary refs were pruned between batches (`git update-ref -d`). The permanent v0.4.5 checkout/ref reuse retains prepared worktrees and dependencies across batches, cutting per-batch setup to <2s.
- **Thermal downtime & recovery:** Worker-local proactive stops at 75-77C preserved 100% of completed sections (`batch-tv-160`: 32/32 flushed; `wave2-tv-dator`: 13/13 flushed; `wave3-tv-from-adam-2`: 3/3 flushed), cooled to <=58C within ~60-90s, and re-admitted cleanly without ever interrupting `controller`, `carinas-windows`, or `adams-gamla`.
- **Wi-Fi disconnect resilience:** When `lenovo-laptop` and `adam-laptop` dropped off Wi-Fi mid-campaign (`exit 255`), their 101 unassigned files were immediately reassigned to wired hosts without stalling the fleet.
