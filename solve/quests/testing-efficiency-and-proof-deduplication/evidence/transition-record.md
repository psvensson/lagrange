# Transition Record: Testing-Efficiency and Proof Deduplication

- **Quest:** `testing-efficiency-and-proof-deduplication`
- **Epic:** `apparatus-release-consolidation`
- **Base Commit:** `c62dd5981d78f33070fb3a041c4bddf303260bc5`
- **Date:** 2026-12-11

## 1. Affected Decisions and Canonical Owners
- **Publication manifest and consolidation budget:** `test/manifests/project-hardening-proof-postpush-manifest.json`, `scripts/checks/apparatus-release-consolidation-budget.js`.
- **Static audit range filtering:** `scripts/checks/run-static-audits.js`, `test/manifests/proof-obligations.json`.
- **Predecessor proof execution and admission:** `scripts/checks/proof-machinery.js`.
- **Metric report provenance and reuse:** `scripts/metric-report-provenance.js`, `scripts/check-{complexity,cognitive-complexity,unused-exports,circular-dependencies,file-size-thresholds,duplication}.js`.
- **TLA+ TLC model verification:** `scripts/model-tlc.js`.
- **Green cone retention and composition-aware merge delta proof:** `scripts/test-execution-retention.js`, `scripts/test-execution-delta.js`, `scripts/test-execution-continuation.js`.
- **Hosted CI structural analysis job:** `.github/workflows/ci.yml`.

## 2. Zero-Weakening and Fail-Closed Invariants
1. **No reduced proof obligations:** All 4 tests removed from `project-hardening-proof-postpush-manifest.json` (`focused-contracts`) remain required in `developer-smoke-proof-manifest.json` (executed by Stage `change-proof` on every non-inert push) and in `project-hardening-proof-manifest.json` / `project-hardening-proof-release-tail-manifest.json`. `duplicateFixedTestRuns` is tightened to fail on any overlap between postpush fixed commands and either `safety-spine.json` or `developer-smoke-proof-manifest.json`.
2. **Predecessor authority strictly preserved:** Predecessor lab placement activates ONLY when:
   - the candidate checkout is strictly clean at `sha` (`checkout.clean === true && checkout.head === sha && checkout.tree === treeOf(root, sha)`),
   - the extracted predecessor exports `runPlacedClassifiedTestFiles`,
   - EVERY file in the complete static import + spawn closure computed from the **extracted trusted predecessor directory** (never the candidate's import graph) plus `scripts/lab/**`, `package.json`, `package-lock.json`, and `.taprc` has the exact same `mode:type:oid` in `git ls-tree` at `base` and `sha`.
   - Any 1-byte difference, dirty tree, parse uncertainty, or missing export fails closed to local `predecessorLeaf(directory)`. Admission always executes through the extracted predecessor's `executionReportProblems`.
3. **Cryptographic exact-input metric & TLC reuse:**
   - Metric reports mirror full-scope `metric-report-provenance-v2` reports into bounded `<git-common-dir>/lagrange-metric-reports/<id>.json` (at most the 7 registered IDs). Existing invalid/stale local reports always return `null` (never bypassed by the mirror). Mirror hydration requires full live `captureMetricInputs` + `cycleInputsAreCurrent` + `reportDigest` match against the current checkout.
   - TLC receipts store in bounded `<git-common-dir>/lagrange-tlc-receipts/<config.id>.json` keyed by SHA-256 of every `.tla`/`.cfg` in the config's model directory, all `scripts/model-tlc*.js` scripts, `tools/tla2tools.jar` bytes, live Java version output, and full config expectation fields. Disabled under `MODEL_TLC_INVOCATION_LOG` or `LAGRANGE_TLC_NO_REUSE=1`. Any 1-byte drift runs TLC live.
4. **Green cone evidence separated from red continuation:**
   - `lagrange-corpus-continuation/` retains its exact existing red/interrupted contract (`execution-obligation-continuation.test.js` untouched).
   - Passing non-receipt-minting `cone` runs store a bounded copy in `<git-common-dir>/lagrange-cone-evidence/` (max 20 entries, 24h TTL, invalidated by `invalidateRetainedUnits`).
   - Multi-parent composition merge proof (`M = merge(P1, P2, ...)`) validates `evaluateOriginDelta(originSha -> M)` and `dependencyDigest` for every contributing parent, forces `safety-spine.json`, any parent-failed test, any cross-branch invalidated/observed/witness test, and `movielens-3node` to run fresh on `M`, and never mints exact-SHA whole-corpus receipts (`allowDelta: false` for `full-corpus` and `proof-authority`).
5. **Hosted CI trust boundary preserved:** `ci.yml` `gate` stays independent and never consumes local receipts. `analysis` drops only unused `helm`/`wasm-tools`/`postgresql-client` installs and adds `-- --range-aware` to `npm run test:static:from-reports` while preserving `wholeTree: true` audits and `LAGRANGE_CHECK_BASE` fail-closed semantics.

## 3. Disjoint Parallel Execution Tracks (Zero Overlapping Writable Files)
- **Track A:** `test/manifests/project-hardening-proof-postpush-manifest.json`, `scripts/checks/apparatus-release-consolidation-budget.js`, `scripts/checks/run-static-audits.js`, `.github/workflows/ci.yml`, `test/scripts/acceptance-proof-manifest-runner.test.js`, `test/scripts/apparatus-release-consolidation-budget.test.js`, `test/scripts/static-audit-input-triggers.test.js`.
- **Track B:** `scripts/checks/proof-machinery.js`, `scripts/checks/proof-machinery-execution-closure.js`, `scripts/checks/change-selection-constants.js`, `test/scripts/proof-machinery-placement.test.js`.
- **Track C:** `scripts/metric-report-provenance.js`, `scripts/check-{complexity,cognitive-complexity,unused-exports,circular-dependencies,file-size-thresholds,duplication}.js`, `scripts/model-tlc.js`, `test/scripts/metric-report-provenance.test.js`, `test/scripts/model-tlc-mode-selection.test.js`.
- **Track D:** `scripts/test-execution-retention.js`, `scripts/test-execution-delta.js`, `scripts/test-execution-continuation.js`, `test/scripts/delta-continuation-acceptance.test.js`, `test/scripts/execution-obligation-continuation.test.js`.

## 4. Required Verification and Adversarial Falsifiers
- All modified and impacted test suites executed on lab hosts (`adam-laptop`, `lenovo-laptop`, `adams-gamla`).
- Full 39/39 `npm run test:static` on `tv-dator`.
- Real measured before/after timings recorded in `receipt.json`.
- Independent adversarial review by a fresh read-only verifier inspecting all receipt-acceptance, predecessor-placement, and composition-merge paths.
- Predecessor-proved publication via `npm run publish` under `c62dd5981`.
