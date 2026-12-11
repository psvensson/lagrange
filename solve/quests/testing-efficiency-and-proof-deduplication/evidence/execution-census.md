# Execution Census: Six-Layer Lagrange Proof and Qualification Cost (2026-12-11)

- **Quest:** `testing-efficiency-and-proof-deduplication`
- **Epic:** `apparatus-release-consolidation`
- **Baseline HEAD:** `c62dd5981d78f33070fb3a041c4bddf303260bc5`
- **Corpus inventory at baseline:** 3,082 tests (2,696 unit, 142 integration, 237 bootstrap, 4 packaging, 3 convergence-probe)
- **Measured sources:** 2026-12-11 local Quest, review, `npm run publish`, GitHub Actions (`48793205684`, `48785569079`, `48774328311`, `48736218379`), single-host 7-node `w32@50x256` qualification (`qual7-qual-w32-c62dd5981`), and 3-physical-machine lab gate (`lab-3node-gate-c62dd5981`).

---

## Executive Summary

Across a single Quest-to-main-to-qualified lifecycle on 2026-12-11, wall-clock execution totaled roughly 1.5 to 2.5 hours per merged batch, with 55% to 70% attributable to repeated execution over identical bytes/digests or artificially serialized controller runs:

| Layer | Measured 2026-12-11 Wall Time | Dominant Measured Redundancy |
| --- | --- | --- |
| 1. Original Quest Tests | ~15-20 min (`appdb` dev/witness runs across 16 lab dispatches) | Passing witness tests are not retained for exact committed candidate reuse; `solve land` already runs 0 tests. |
| 2. Independent Review (`quest-review`) | 44m 32s static alone across 4 `test:static` runs on `tv-dator` (9m 30s to 12m 10s each) | Provenance-sealed metric reports produced during Quest/review are never reused in fresh publish worktrees; `--chain` disables `proof-obligations.json` skipping. |
| 3. Static Audits | `test:static`: 7m 35s-12m 10s (`tv-dator`); `pre-push` static: 63-205s; `postpush` stage 1: 28-49s; CI `analysis`: 445-466s | Whole-tree metric analyzers (`madge` 23-109s, `unused-exports` 16-51s, `complexity` 20-35s, `cognitive` 15-25s, `file-size` 2-3s) recompute from zero in fresh worktrees despite `metric-report-provenance-v2` live input seals; `--chain` forces all 39 audits even on docs-only pushes. |
| 4. Publication (`npm run publish`) | `thermal-cap`: 11m 56s; `P0+P1`: 28m 01s (22 thermal holds); `W1-W4`: 30m 54s fail + 32m 35s pass; `AppDB`: 18m 01s fail + 25m 18s pass (`c62dd5981`) | (a) Predecessor mode (`proof-machinery.js:204`) forces controller-only serial execution (28-32 min for 413-598 tests vs 14 min lab-placed for 945 tests); (b) Stage 2 `focused-contracts` repeats 4/4 tests verbatim from `developer-smoke-proof-manifest.json`; (c) Stage 3 `model-contracts` spawns 57 serial TLC JVMs (~54s of 57.5s) on every publish even when zero `.tla`/`.cfg`/runner/JAR inputs changed; (d) merged branches re-run disjoint already-proven tests from scratch because green cone reports are deleted on `status === 0`. |
| 5. Hosted CI (`.github/workflows/ci.yml`) | `P0+P1` (`48793205684`): 50m 20s; `thermal-cap` (`48785569079`): 18m 57s; `controller-heavy` (`48774328311`): 25m 24s; docs-only (`48736218379`): 13m 26s | `analysis` installs unused `helm`, `wasm-tools`, and `postgresql-client` (32-42s/push) and runs all 39 `test:static:from-reports` audits (135-155s) even on docs-only commits where `LAGRANGE_CHECK_BASE` proves non-JS scope. |
| 6. Local Qualification | Single-host 7-node focused `w32`: 9m 10s (formation 225.2s + setup + measure); 3-physical-machine lab gate (`w8, w16, w32` retained): 25m 33s | Retained points execute 3 streaming dataset readback scans per point (`verifyDataset` 23.5-28.0s + `beforeSnapshot` + `afterSnapshot`), though `beforeSnapshot` preserves warmup-vs-measurement fault isolation when warmup runs. Deterministic commit `BUILD_DATE` already eliminated redundant Docker image rebuild/ship on `c62dd5981`. |

---

## Layer-by-Layer Evidence and Distinct vs Redundant Classification

### Layer 1: Original Quest Tests
- **Owners:** `scripts/solve/commands.js`, `scripts/run-quest-proof.js`.
- **Measured runs (`application-database-transaction-outcome-contract`):**
  - Round 1 authoring/debugging: 9 lab dispatches totaling ~9m 42s (34s-1m 46s each).
  - Post-review-fix verification: 7 lab dispatches totaling ~10m 26s (27s-2m 57s each).
  - `solve land`: 16s, executes 0 tests (metadata refresh + import graph verification + `pre-commit`).
- **Distinct property:** Red-on-revert and negative-control witnesses prove test sensitivity.
- **Redundant property:** Exact-tree passing cone runs are discarded when `status === 0` (`scripts/test-execution-retention.js:579-582`), preventing branch/merge composition reuse.

### Layer 2: Independent Adversarial Review (`quest-review`)
- **Owners:** `.agents/skills/quest-review/SKILL.md`, `scripts/solve/candidate-review.js`.
- **Measured runs:** Four `test:static` executions on `tv-dator` for `appdb` (11m 31s, 12m 10s, 9m 30s, 11m 21s = 44m 32s); four for `W1-W4` (9m 21s, 11m 41s, 9m 12s, 7m 35s = 37m 49s).
- **Distinct property:** Independent code reading, adversarial live probes, and SHA-256 candidate binding.
- **Redundant property:** Whole-tree metric reports sealed by `metric-report-provenance-v2` are discarded on worktree teardown instead of mirrored for exact-input verification in subsequent local stages.

### Layer 3: Static Audits (39 Audits Across 6 Execution Surfaces)
- **Measured breakdown (local and CI):**
  - `test:unused` / `test:unused:push` (Knip files): 17-38s.
  - `test:unused:prod` (Knip prod deps): 10-18s.
  - `test:unused:ratchet` (Knip exports): 16-51s local / 24-34s CI.
  - `test:deps` (dependency-cruiser): 6-10s.
  - `audit:file-size`: 1.4-3s.
  - `test:complexity` (ESLint): 20-35s local / 33-45s CI.
  - `test:complexity:cognitive` (ESLint): 15-25s.
  - `test:cycles` (Madge): 23-109s local / 43-45s CI.
  - `test:duplication` (`src+scripts` + `test`): 120-180s local / 212-244s CI.
  - `lint` + `lint:scripts`: 30-60s whole-tree vs 1-2s pushed-range cached.
  - 19 cheap structural audits + 9 guideline audits + 3 whole-tree greps: 25-50s total.
- **Root causes of repetition:**
  1. `scripts/checks/run-static-audits.js:628-633` sets `maySkip = false` whenever `--chain` is used, ignoring `proof-obligations.json` even when `LAGRANGE_CHECK_BASE` is set (causing docs-only commit `7884d6d36` to run all 39 audits in CI `analysis` for 135s).
  2. `scripts/metric-report-provenance.js:62-79` only reads `<checkout>/test-output/analysis/<file>.json`, so throwaway publish worktrees recompute `file-size`, `cycles`, `unused-exports`, `complexity`, and `cognitive` from zero even when an exact byte-identical input seal was already computed on the same host.

### Layer 4: Publication Stages (`npm run publish` / `.githooks/pre-push` / `project-hardening-proof-postpush`)
- **Measured runs:**
  - `f4382815a` (thermal-cap, 83 tests, predecessor): 11m 56s.
  - `9a2452258` (P0+P1, 413 tests, predecessor): 28m 01s (22 thermal holds on controller).
  - `0ee024c65` fail + `ed8b1fa7e` pass (W1-W4, 598 tests, predecessor): 30m 54s + 32m 35s = 63m 29s.
  - `fd5a8ad94` fail (AppDB, 945 tests, lab-placed 5 hosts): 18m 01s.
  - `c62dd5981` pass (AppDB, 945 tests, lab-placed): 25m 18s (6/6 PASS, peak 78C CPU).
- **Exact four repeated test files in `test/manifests/project-hardening-proof-postpush-manifest.json:28-46`:**
  1. `test/release/release-pipeline-proof-reuse.test.js` (21ms local / 202ms placed)
  2. `test/admin/admin-websocket-external-bind-policy.test.js` (485ms local / 1,195ms placed)
  3. `test/runtime/pgwire-protocol-ordering.test.js` (164ms local / 279ms placed)
  4. `test/compatibility/pgwire-client-compat.test.js` (1,001ms local / 2,274ms placed)
  - All 4 appear verbatim in `test/manifests/developer-smoke-proof-manifest.json:21-24`, which Stage 6 (`push-gate-change-proof.js` -> `selectDailyProofPlan`) unconditionally runs on every non-inert push (confirmed in `fd5a8ad94` stdout: 2.1s in Stage 2 + 3.95s CPU in Stage 6).
  - `scripts/checks/apparatus-release-consolidation-budget.js:415-425` (`duplicateFixedTestRuns`) only checked `focused-contracts` against `safety-spine.json`, missing the `developer-smoke-proof-manifest.json` overlap.
- **Exact `model:contracts` breakdown (measured live on `c62dd5981`):**
  - `model:contract-records`: 73ms (validates `runtimeBindings.path` in `src/` - MUST remain live on every run).
  - `model:invariants`: 72ms; `model:decision-tables`: 107ms; `model:statecharts`: 104ms; `model:owner-traces`: 69ms; `model:alloy`: 2,558ms; `model:active-gate`: 525ms.
  - `model:tlc`: ~54,000ms (57 serial TLC JVMs on measured hosts = 94% of Stage 3's 57.5-57.8s). `model-tlc.js` reads ONLY `models/**/*.tla`, `models/**/*.cfg`, `scripts/model-tlc*.js`, `tools/tla2tools.jar`, and Java version - zero `src/` or `test/` reads!
- **Predecessor proof mode bottleneck (`scripts/checks/proof-machinery.js:204`):**
  - Any edit to `test/shards/impact-contracts.json`, `daily-change-selection.js`, `ci.yml`, or `project-hardening-proof-postpush-manifest.json` forces `provePredecessor` to execute `modules[MODULE.RUNNER].runClassifiedTestFiles(...)` locally on the controller alone (28-32 min for 413-598 tests) even when zero bytes changed in the execution, placement, relay, thermal, or report closure!

### Layer 5: Hosted CI (`.github/workflows/ci.yml`)
- **Measured runs (2026-12-11):**
  - `48793205684` (`9a2452258`): `gate` 40m 58s + `analysis` 9m 16s = 50m 20s.
  - `48785569079` (`f4382815a`): `gate` 9m 31s + `analysis` 9m 18s = 18m 57s.
  - `48774328311` (`46ae8813b`): `gate` 15m 25s + `analysis` 9m 52s = 25m 24s.
  - `48736218379` (`7884d6d36`, docs-only 7 `.md` files): `gate` 3m 49s + `analysis` 9m 29s = 13m 26s.
- **Distinct property (MUST KEEP):** Clean Ubuntu 24.04 GitHub-hosted trust boundary for `gate`. Never skip `gate` using local receipts.
- **Pure redundancy in `analysis`:**
  1. Installs `helm`, `wasm-tools`, and `postgresql-client` (32-42s/push + external download flake risk) despite running zero Helm, Wasm, or PGWire tests (`analysis` needs only `ripgrep`, `jq`, `default-jre-headless`, `curl`).
  2. Runs all 39 `test:static:from-reports` audits (135-155s) even on docs-only commits instead of honoring `proof-obligations.json` via `--range-aware` against the exact `LAGRANGE_CHECK_BASE` handed over from `gate`.

### Layer 6: Local Qualification
- **Measured runs on exact published `c62dd5981`:**
  - Focused 7-node `w32@50x256` on `tv-dator`: 9m 10s total (7-node formation 225.2s; 256/256 committed, 0 errors, 256/256 oracle verified, 11.68 req/s, 99.6% ingressLocal). Omitting separate `w8`/`w16` sweeps on single-host saved ~8-10 min while preserving 7-node topology/admission/colocation coverage.
  - Mandatory 3-physical-machine lab gate (`adam-laptop`, `lenovo-laptop`, `tv-dator` + `adams-gamla` loadgen, retained `w8@10x64`, `w16@25x128`, `w32@50x256`): 25m 33s total (`r001` load+verify 72.8s, layout 653.6s, cells 72.6s; `r002` retained verify 23.5s, layout 98ms, cells 62ms; `r003` retained verify 28.0s, layout 93ms, cells 125ms; all 3 points 100% oracle verified, 0 errors).
  - **7-logical-on-3-physical lab feasibility audit (`subagent:8964f013`):** Lagrange runtime already supports 3+2+2 packing with truthful `NODE_HOST_ID` and `FORMATION_DECLARED_HOST_COUNT=3`, but 7 harness seams currently enforce 1-node-per-host and 23.8% intra-host loopback hops bypass `tc netem`; therefore it cannot silently substitute for 1-per-host 3-node baselines or 7-distinct-VM capacity/RTT claims and remains deferred to its own dedicated harness Quest if ever desired.
  - **Retained Scenario B snapshot note:** `beforeSnapshot` runs after warmup and distinguishes warmup corruption from measurement corruption; keeping `beforeSnapshot` intact preserves that diagnostic boundary.
