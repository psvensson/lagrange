# S2 state - drain-slowdown diagnosis complete (2026-11-28)

Current S2 candidate snapshot: `0f87b1bf2f73dcd502163a3d0a0a556ff2891be9`. Worktree
`/mnt/data/peter/projects/.worktrees/main-green-s2b-20261128` (HEAD `8658283ea`) is byte-identical to
it, uncommitted. Experiment snapshots (NOT candidates, refs/snapshots only): base+probe `5ef1968ad529`,
i (candidate+probe) `0b25f623f624`, ii (V7 reverted) `cf38e2aaf416`, iii (V8 reverted) `5469407843a0`,
iv (F1/V1-V2/B3 reverted) `af0ea28aa126`.

## Question
Is the drain test (`test/convergence/dt-placement-owner-formation-drain.test.js`) slower on the S2
candidate than on its base, and if so which S2 change causes it?

## Verdict
**RESOLVED - NO S2 CPU REGRESSION.**
In-process interleaved V8 CPU profiling (`one-drain.mjs` under `node --cpu-prof`, 3x base `8658283ea` and
3x candidate `0f87b1bf2` interleaved inside a single `tools/heavy.sh` lock) proves that base and candidate
have identical performance (candidate mean wall `-1.21%`, user CPU `-1.32%`, V8 profile span `-0.92%`), and
that all 10 files changed by S2 together account for only **0.41% (base) / 0.34% (candidate)** of total
drain CPU time (`66.9 ms` vs `54.8 ms` per ~16.5 s drain, delta `-12.1 ms/drain`). No S2 code change is
needed; S2 (`0f87b1bf2f73dcd502163a3d0a0a556ff2891be9`) is cleared for integration.

## Task 1: `carinas-windows` inspection and cleanup (VERIFIED)
- Configured in `~/.config/lagrange/lab/inventory.json` (`peter@192.168.86.26`, 12 cores, 7.5 GiB RAM,
  WSL2 Ubuntu, `repoPath: /home/peter/projects/lagrange`, `thermal: unmeasurable`).
- Verified `/home/peter/projects/lagrange/test-output/placement-worktrees` and `refs/lagrange-placement/*`
  on `carinas-windows` were already empty and `~/.lab/machine.lock` was free (no `machine.holder.json`).
- Ran `/mnt/data/peter/projects/lagrange-oltp-perf-20261128/tools/lab-cleanup.sh peter@192.168.86.26 --apply`
  (which `tools/focused.mjs:158` had omitted because its cleanup target list only named `.32`, `.34`, `.41`):
  pruned 12 dangling Docker images, 6 unused volumes, 180.6 MB of build cache, and old harness branch
  `refs/heads/bench/product-1b021c220382` (keeping the newest 2: `product-863a93ea8c53` and
  `research-99d4e5d8c5bb`), freeing ~1 GiB (`924G` -> `925G` available).

## Task 2: In-process interleaved V8 CPU profile (`one-drain.mjs`, 3 pairs) (VERIFIED)

Setup:
- Exported clean base `8658283eac79cc3e264ba7759ff1046a1063f695` via `git archive` to `/tmp/s2-prof-base-8658283ea`
  (including tracked `vendor/raft-rs-wasm/pkg`) with `node_modules` symlinked from
  `/mnt/data/peter/projects/.worktrees/main-green-s2b-20261128/node_modules`.
- Ran 3 interleaved pairs (`base-1`, `cand-1`, `base-2`, `cand-2`, `base-3`, `cand-3`) under
  `tools/heavy.sh` with `node --cpu-prof`:
  - Profiles: `stage3/experiment/prof-base-valid/base-{1,2,3}.cpuprofile` and
    `stage3/experiment/prof-cand-valid/cand-{1,2,3}.cpuprofile`
  - Raw timings: `stage3/experiment/interleaved-runs.ndjson`
  - Profile diff report: `stage3/experiment/profile-diff-pairs.txt`
- Cleaned up `/tmp/s2-prof-base-8658283ea` after completion.

### Interleaved per-drain measurements (`runPlacementDrain(LOSING_ORDER)`)
| run | arm | wall ms | user CPU ms | V8 profile ms | frozen rounds | admissions | world ms |
|---|---|---:|---:|---:|---:|---:|---:|
| 1 | `base-1` (`8658283ea`) | 15,631 | 21,190 | 16,596 | 26 | 92 | 203 |
| 1 | `cand-1` (`0f87b1bf2`) | 15,145 | 21,283 | 15,792 | 26 | 92 | 203 |
| 2 | `base-2` (`8658283ea`) | 15,319 | 21,366 | 15,954 | 26 | 92 | 203 |
| 2 | `cand-2` (`0f87b1bf2`) | 15,592 | 21,128 | 16,697 | 26 | 92 | 203 |
| 3 | `base-3` (`8658283ea`) | 15,915 | 21,766 | 16,969 | 26 | 92 | 203 |
| 3 | `cand-3` (`0f87b1bf2`) | 15,560 | 21,061 | 16,574 | 26 | 92 | 203 |
| **Mean** | **Base** | **15,621.7** | **21,440.7** | **16,506.3** | **26** | **92** | **203** |
| **Mean** | **Candidate** | **15,432.3** | **21,157.3** | **16,354.3** | **26** | **92** | **203** |
| **Delta** | **Cand - Base** | **-189.3 (-1.21%)** | **-283.3 (-1.32%)** | **-152.0 (-0.92%)** | **0** | **0** | **0** |

Run-to-run base noise range is `596 ms` wall (`3.8%`) and `576 ms` user CPU (`2.7%`).

### Self-time in all 10 S2-modified files (`profile-diff.mjs`, 3-drain sum out of 49,519 ms base / 49,062 ms cand)
| S2 changed file | Base 3-drain ms (per drain) | Cand 3-drain ms (per drain) | Delta 3-drain ms (per drain) | Share of drain CPU |
|---|---:|---:|---:|---:|
| `src/control-plane/membership-publication-coordinator-reads.js` | 46.0 ms (15.3 ms) | 36.5 ms (12.2 ms) | -9.5 ms (-3.2 ms) | 0.08% |
| `src/rebalancer/replica-placement-owner.js` | 152.5 ms (50.8 ms) | 126.7 ms (42.2 ms) | -25.8 ms (-8.6 ms) | 0.26% |
| `src/index-management/index-service-global-methods.js` | 0.0 ms (0.0 ms) | 1.2 ms (0.4 ms) | +1.2 ms (+0.4 ms) | <0.01% |
| `src/rebalancer/replica-placement-owner-constants.js` | 1.2 ms (0.4 ms) | 0.0 ms (0.0 ms) | -1.2 ms (-0.4 ms) | <0.01% |
| `src/rebalancer/replica-placement-owner-proposal-knowledge.js` | 1.1 ms (0.4 ms) | 0.0 ms (0.0 ms) | -1.1 ms (-0.4 ms) | <0.01% |
| Other 5 S2 files (`global-index-distributed-execution.js`, `managed-split-descriptor-cleanup.js`, `managed-workflow-record-changes.js`, `partition-mirror-custody-lifecycle.js`, `schema-provisioning-job-owner.js`) | 0.0 ms | 0.0 ms | 0.0 ms | 0.00% |
| **Total across all 10 changed files** | **200.8 ms (66.9 ms)** | **164.4 ms (54.8 ms)** | **-36.4 ms (-12.1 ms)** | **0.34%-0.41%** |

Key changed functions examined:
1. `selectLatestMembershipPublicationRows` (`membership-publication-coordinator-reads.js:128`): `13.7 ms` over 3 drains (`4.6 ms/drain`). It replaces both the inline loop in `readPlanningPublicationPairSync` (`12.6 ms` on base) and the `.map().filter().sort()` array allocations in `getLatestPublicationRow[Sync]` / `getLatestClusterPublication[Sync]` (`17.3 ms` on base), for a net saving of `-9.5 ms` over 3 drains.
2. `admitUntilStopped` + `admitOrderedCandidates` (`replica-placement-owner.js:722-753`): `6.8 ms` over 3 drains (`2.3 ms/drain`) on candidate vs `9.2 ms` (`3.1 ms/drain`) in `admitOrderedCandidates` on base (`0.015%` of total drain CPU). And as verified in `extracted.json`, the admission loop executes the exact same rounds (`26`), admissions (`92`), and stepped cadences on both base and candidate.

## Why the earlier lab runs on `carinas-windows` / `adams-gamla` appeared 3-7% slower
1. **Back-to-back ordering without thermal gating on WSL2 (`carinas-windows`)**: `carinas-windows` reports `thermal: unmeasurable (no sensors)` (`inventory.json:449`), so `wait-for-thermal-headroom.js` cannot wait for cooldown between runs. In every completed lab pair (`stage 2`, `s3 r1` on `adams-gamla`, `exp r1` on `carinas-windows`), `base` ran first from a cool host (e.g., `exp r1` `r1-base-a1` started at `15:15` after 45 minutes of idle time: `330.7 s`) and `candidate` ran immediately back-to-back with 0 s cooldown (`r1-i-a1` at `15:21..15:28`: `352.5 s`).
2. **Failed base attempts in `stage3/drain` rounds 2-4**: In `stage3/drain`, `2-base`, `3-base`, and `4-base` exited `97` in `< 1 s` before running any test, so `2-candidate` (`353.2 s`, `14:08..14:14`) and `3-candidate` (`353.7 s`, `14:16..14:22`) ran back-to-back as a continuous 12-minute load on `carinas-windows` (during which discovery's single-thread SHA-256 speed factor degraded from `x1.67` -> `x1.58` -> `x1.53` -> `x1.36`), while `5-base` (`338.9 s`) ran afterward once `speed` had recovered to `x1.68`.
