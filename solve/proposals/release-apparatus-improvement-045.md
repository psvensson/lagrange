# Bounded Release-Apparatus Improvement Proposal (v0.4.5+)

- **Status:** Proposal (persisted after `v0.4.4` publication; zero delay to `v0.4.4`)
- **Baseline audited:** `dee0bcb700d79db489044571a6c3a0cd1120ff71` (`v0.4.4`)
- **Constraints honored:** Uses the existing proof authority (`refs/lagrange-proofs/*`), existing observed receipt (`data/releases/<tag>.json`), and existing release owners. Introduces no second release ledger, no new orchestration daemon/service, and no indiscriminate additional testing.

---

## 1. Current Apparatus Baseline & Measured Gaps

| Owner | Current Role & Measured Gaps | Exact Anchor |
| --- | --- | --- |
| `.github/workflows/release.yml` (506 lines, 24 named steps) | Pre-tag `publishability` (L47-155) checks npm/OIDC/Docker scope only and builds/qualifies zero artifacts. Post-tag `release` (L156-472) builds and qualifies npm tarball, SEA binaries, Helm chart, `SHA256SUMS`, and Docker non-root SQL+restart harness AFTER tagging, then mutates npm, Docker (blind tag overwrite without remote digest check), GitHub Release (`--clobber` on rerun), and inline heredoc receipt. Manual `move-next` (L473-506) is sole reader of `NPM_TOKEN`. | `.github/workflows/release.yml` L13-506 |
| `.github/workflows/full-gate.yml` (245 lines) | `require_publishability` (L26-45) gates GCP proof wakeup on a green `release.yml` run for `release-publishability/*` at `$GITHUB_SHA`. | `.github/workflows/full-gate.yml` L26-45 |
| `scripts/proof-authority.js` (920 lines) | Durable Git-ref proof authority (`refs/lagrange-proofs/<proof-id>/<sha>`). Registers `release-full-v1` (`identityReuse: true`) and `corpus-full-v1` (`identityReuse: false`). Currently assumes all contracts use `lagrange-test-execution-report/v1` (L320-336, L645-679). | `scripts/proof-authority.js` L130-168, L320-336, L645-771 |
| `scripts/release-proof-identity.js` (210 lines) | Masks version literals in 5 version authorities (`package.json`, `package-lock.json`, `Chart.yaml`, `cli-constants.js`, `entrypoint.js`) and excludes `solve/`, `data/releases/`, `CHANGELOG.md` so `release-full-v1` reuses across rc-to-final version bumps. | `scripts/release-proof-identity.js` L58-68, L184-199 |
| `scripts/release-preflight.js` (458 lines) | Pure 6-check pre-tag gate (`clean_release_content`, `head_on_remote_main`, `durable_release_proof_for_exact_sha`, `versions_and_changelog_agree`, `tag_absent`, `npm_version_available`). Does not check artifact proof, Docker/GitHub state, or expose `prepare`/`status`/`publish`. | `scripts/release-preflight.js` L106-113, L251-413 |
| `scripts/release-npm-package.js` (798 lines; 2 below 800-line ceiling) | Owns `verify`, `publish`, `channel`, `classifyRegistryState` (L505-525), `observePublishedCandidate` (L603-620), `ActionAuthority` check (L622-646). On non-zero `npm publish` exit (5xx/timeout/lost-ack after commit), L688-698 throws `PUBLISH_FAILED` without reconciling live registry state; `ALREADY_PUBLISHED_MATCH` does not verify dist-tag alignment. | `scripts/release-npm-package.js` L505-719 |
| `scripts/release-docker-smoke.js` (799 lines; 1 below 800-line ceiling) | Canonical non-root `linux/amd64` SQL/tx/restart harness (`--mode local\|registry`, `computeRootFsDigest` L194-197, `verifyOciMetadata` L248+). | `scripts/release-docker-smoke.js` L194-250 |
| `scripts/release-notes.js` (375 lines) | Owns `check`, `notes`, `overview` from `CHANGELOG.md` and `docs/dockerhub-overview.md`. | `scripts/release-notes.js` L71-359 |
| `scripts/checks/release-publication-receipt.js` (363 lines) | Sole reader of `data/releases/<tag>.json`; validates `verifiedCandidate` digest formats and `registryDigest !== dockerImageId` (L126-152), `verifyDockerHubOverview` (L198-225), `nextLagsLatest` (L281-293), `--reobserve-next` (L305-319). | `scripts/checks/release-publication-receipt.js` L115-319 |
| `scripts/action-authority.js` (270 lines) | Already registers `PUBLISH_PACKAGE` (L60), `PUBLISH_RELEASE_TAG` (L61), `PUBLISH_CONTAINER_IMAGE` (L63), `CREATE_PUBLIC_RELEASE` (L64), `RECORD_PROOF` (L65). Docker and GitHub release actions are registered but not yet called by `release.yml`. | `scripts/action-authority.js` L54-66, L207-227 |
| `scripts/checks/apparatus-release-consolidation-budget.js` (796 lines) | Enforces `LOOSE_SCRIPTS <= 80` (202), `CHECKS_FILES <= 190` (218), `WORKFLOW_LINES <= 500` (4,124; `release.yml` alone is 506), `RELEASE_STEPS <= 12` (24), `workflowsWithoutConcurrency == 0`, `ciResourcesNotPlanDriven == 0` (`test/manifests/ci-resource-plan.json`), `artifacts published == 4/4`, `npm next lags latest == 0`. | `scripts/checks/apparatus-release-consolidation-budget.js` L67-78, L499-537, L687-743 |

---

## 2. Design Proposal Across All 8 Requirements

### 2.1 Pre-Tag Release Preparation & Single-Build Verified Byte Retention (Requirements 1 & 2)

Move the complete non-mutating build and artifact qualification pipeline (currently post-tag in `.github/workflows/release.yml` L229-316) before tagging, reusing the existing `release-publishability/**` trigger (preserving `full-gate.yml` compatibility):

1. **Pre-tag `prepare` job (`push` to `release-publishability/<version>` on hosted `ubuntu-24.04`, zero external registry mutations):**
   - **Fast fail-first:** Run live `publishability` checks (npm registry reachability and version absence, npm OIDC claims for `release.yml`, Docker Hub `pull,push` token scope and `:<version>` absence, GitHub Release `v<version>` absence). Fails in <15s before installing dependencies or building Docker.
   - **Idempotent artifact reuse:** Query `proof-authority.js check release-artifact-v1 <sha>`. If `proven` AND the cited GitHub Actions candidate bundle is downloadable with matching `bundleSha256`, skip rebuild completely.
   - **Single-pass deterministic build & qualification (`BUILD_DATE=$(git show -s --format=%cI "$SHA")`):**
     1. Validate versions + changelog (`release-notes.js --mode check`) and render `release-notes.md` + `DOCKERHUB.md`.
     2. Build and verify npm tarball (`release-npm-package.js verify --git-head <sha>` -> `dist/npm/lagrange-server-<v>.tgz` + SHA-512 integrity).
     3. Build SEA bundles + binaries (`npm run build:bundle` -> `npm run build:sea` -> `dist/lagrange`, `dist/lagrange-cli` + smoke checks).
     4. Package Helm chart (`helm package charts/lagrange-node --destination dist/` -> `dist/lagrange-node-<v>.tgz`).
     5. Generate and verify `dist/SHA256SUMS` covering `[lagrange, lagrange-cli, lagrange-node-<v>.tgz, npm/lagrange-server-<v>.tgz]`.
     6. Build `linux/amd64` Docker image (`docker/build-push-action` with `load: true`, commit-anchored `BUILD_DATE`) and qualify via `release-docker-smoke.js --mode local --json` (capturing `imageId` and `rootFsDigest`).
     7. Export the exact qualified Docker image bytes via `docker save docker.io/psvensson/lagrange:<v> | gzip -n > dist/docker-image-<v>.tar.gz` (preserves bit-for-bit `imageId` and `RootFS.Layers` on `docker load` with zero external registry mutations).
   - **Content-addressed bundle retention & receipt ordering:**
     - Assemble `dist/release-candidate/` containing all 6 artifact files, `release-notes.md`, `DOCKERHUB.md`, and `artifact-manifest.json` (carrying exact SHA-512/SHA-256 of every file + `dockerImageId` + `dockerRootFsDigest` + `bundleSha256`).
     - Upload as one immutable GitHub Actions artifact `release-candidate-<sha>-<manifestSha256Short>` (`retention-days: 30`, `if-no-files-found: error`).
     - Record `refs/lagrange-proofs/release-artifact-v1/<sha>` ONLY AFTER upload succeeds, binding `{runId, artifactName, bundleSha256}` inside the durable Git proof object.
2. **Post-tag `publish` job (`push` of annotated `v*` tag on hosted `ubuntu-24.04`):**
   - Zero esbuild/SEA/Helm builds, zero `docker build`, zero local smoke reruns.
   - Resolves `release-full-v1` AND `release-artifact-v1` via `proof-authority.js`.
   - Downloads the exact bundle cited by `release-artifact-v1` (`gh run download <runId> -n <artifactName>`).
   - Re-hashes every downloaded byte against `release-artifact-v1`: npm tarball SHA-512, SEA binaries SHA-256, Helm chart SHA-256, `SHA256SUMS` + `sha256sum --check`, notes SHA-256, `docker-image-<v>.tar.gz` SHA-256, then `docker load` and asserts `docker image inspect '{{.Id}}' === receipt.artifacts.dockerImage.imageId` and `computeRootFsDigest(RootFS.Layers) === receipt.artifacts.dockerImage.rootFsDigest`.
   - If the bundle expired or any byte drifts: fail closed (`ARTIFACT_BYTES_UNAVAILABLE` / `ARTIFACT_DIGEST_MISMATCH`); never silently rebuild during `publish`.

### 2.2 Three Separated Proof & Prerequisite Layers (Requirement 3)

| Layer | Authority & Storage | Reuse Scope | Freshness |
| --- | --- | --- | --- |
| **1. Immutable Source Proof** (`corpus-full-v1`, `release-full-v1`) | `scripts/proof-authority.js` -> `refs/lagrange-proofs/{corpus-full-v1,release-full-v1}/<sha>` (+ `identity/<digest>` for `release-full-v1`) | `corpus-full-v1`: exact SHA only. `release-full-v1`: exact SHA or `release-proof-identity-v2` (version literals masked). | Immutable Git tag object validated from `lagrange-test-execution-report/v1`. |
| **2. Immutable Artifact Proof** (`release-artifact-v1`) | Same `scripts/proof-authority.js` -> `refs/lagrange-proofs/release-artifact-v1/<sha>` | **Exact SHA ONLY (`identityReuse: false`)** because artifacts embed literal `version`, `gitHead`, OCI labels, and binary digests. | Immutable Git tag object validated from `lagrange-release-artifact-report/v1` via `evidenceKind: 'artifact-manifest'`. |
| **3. Live Publication Prerequisites** (`publishability`) | Never stored as a proof receipt (`docs/development/durable-proof-receipts.md` L87-111). Evaluated live by `release-preflight.js status --live` / `prepare` / `publish`. | Never cached across runs. | Freshness-bound: live npm/Docker/GitHub state, OIDC claims, `versionsort.suffix=-` monotonicity. |

Minimal extension to `scripts/proof-authority.js`:
- Register `PROOF.RELEASE_ARTIFACT = 'release-artifact-v1'` in `CONTRACTS` with `{reuse: REUSE.IMMUTABLE_SHA, identityReuse: false, evidenceKind: EVIDENCE_KIND.ARTIFACT_MANIFEST, citableProofs: []}`.
- Existing contracts default to `evidenceKind: EVIDENCE_KIND.TEST_EXECUTION` (zero behavior change for `corpus-full-v1` and `release-full-v1`).
- Delegate `ARTIFACT_MANIFEST` validation to `scripts/release/artifact-proof-validator.js` (keeping `proof-authority.js` zero-external-dep and lean).
- Add 7th check `durable_artifact_proof_for_exact_sha` to `scripts/release-preflight.js` so tagging is blocked until both `release-full-v1` and `release-artifact-v1` are `PROVEN` for `HEAD`.

### 2.3 Resumable Publication via Registry State Reconciliation (Requirement 4)

Replace ad-hoc rerun behavior (`--clobber`, blind `docker push`, immediate throw on ambiguous `npm publish`) with a uniform 4-state reconciliation algebra across every channel (`ABSENT`, `MATCHES_CANDIDATE`, `CONFLICT`, `UNAVAILABLE`):

| Channel | Authoritative Registry Read | `MATCHES_CANDIDATE` (idempotent skip) | `CONFLICT` (fail closed, zero overwrite) | Ambiguous Mutation (5xx / timeout / lost ack) |
| --- | --- | --- | --- | --- |
| **npm** (`lagrange-server@<v>`) | `GET https://registry.npmjs.org/lagrange-server` (`no-store`) | Repo URL matches + `dist.integrity === sha512` + `gitHead === sha` + `dist.attestations` present + `dist-tags[intendedTag] === v` (version match with missing dist-tag emits typed `PUBLISHED_CHANNEL_PENDING`, never republishes). | `OCCUPIED_FOREIGN`, `VERSION_CONTENT_CONFLICT`, `VERSION_COMMIT_CONFLICT`, or missing provenance attestation. | On non-zero `npm publish` exit (excluding deterministic `AUTH_UNAVAILABLE` / `OWNERSHIP_DENIED`), run post-error `observePublishedCandidate`: match -> `PUBLISHED_MATCH_AFTER_AMBIGUOUS_RESPONSE`; absent -> retryable `PUBLISH_FAILED`; conflict -> fail closed. |
| **Docker Hub** (`psvensson/lagrange:<v>` + `:latest`) | Registry v2 manifest (`GET /v2/.../manifests/<v>`) + config blob (`GET /v2/.../blobs/<configDigest>`) via Bearer token. | Remote `manifest.config.digest === dockerImageId` AND `computeRootFsDigest(config.rootfs.diff_ids) === dockerRootFsDigest` AND OCI labels (`version`, `revision`) match. Reuse observed remote `manifest.digest`. For `:latest` (stable only): skip if `:latest` digest === `:<v>` digest. | Remote `:<v>` exists with different `config.digest`, `rootFsDigest`, or OCI labels -> `DOCKER_TAG_CONFLICT` (never overwrite `:<v>` or move `:latest`). | On 5xx/timeout/disconnect during `docker push`: re-query remote manifest+config before failing; converge cleanly if matched. |
| **GitHub Releases** (`v<v>` + 5 assets) | `GET /repos/{repo}/releases/tags/v<v>` (and drafts by tag) + asset SHA-256 verification. | Release targets `sha`, `prerelease` matches channel, and every present asset SHA-256 equals `candidate.assets[name].sha256`. Create as `--draft`, upload only missing assets (no `--clobber`), verify all 5, then finalize `--draft=false`. | Any existing remote asset has SHA-256 mismatch (`GITHUB_RELEASE_ASSET_CONFLICT`) or wrong commit SHA -> fail closed, never `--clobber`. | On 5xx/timeout during create/upload/edit: re-query release & asset SHA-256s; reuse verified uploads, upload missing assets, finalize draft. |
| **Receipt** (`release-receipt.json` + `data/releases/v<v>.json`) | Re-read all 4 channels from registries + inspect existing receipt asset / committed file. | Observed receipt matches `sha`, `version`, `verifiedCandidate`, `releaseFullProofObject`, `releaseArtifactProofObject`, and all 4 channels published. | Existing receipt disagrees on `sha` or `verifiedCandidate` -> `RECEIPT_CONFLICT` (fail closed). | Pure idempotent re-observation from live registries; safe to re-run unlimited times. |

### 2.4 Interruption, Ambiguity & Resume Boundary Matrix (Requirement 5)

All publication orchestration accepts injected adapters `{npm, docker, github, proofAuthority, artifactStore, actionAuthority, receiptStore, onBoundary}` so deterministic boundary-injection tests in `test/scripts/release-publish-reconcile.test.js` exercise every failure boundary with zero live network calls:

| Boundary | Injected Fault | First-Run Verdict | Resume Verdict (`publish` rerun) |
| --- | --- | --- | --- |
| **B0** | Corrupted or missing candidate bundle byte | Fail closed (`ARTIFACT_DIGEST_MISMATCH` / `ARTIFACT_BYTES_UNAVAILABLE`), 0 mutations | Re-verifies; stays fail closed if still bad |
| **B1a** | Kill immediately after npm publish succeeds | Non-zero at Docker boundary | Skips npm (`MATCHES_CANDIDATE`), completes Docker + GH Release + receipt |
| **B1b** | Ambiguous npm 503/timeout where npm committed exact candidate | Post-error reconcile detects `PUBLISHED_MATCH_AFTER_AMBIGUOUS_RESPONSE` and continues | Never double-publishes; proceeds directly to Docker + GH + receipt |
| **B1c** | Ambiguous npm 503/timeout where npm did NOT commit | Post-error reconcile sees `ABSENT` -> retryable `PUBLISH_FAILED` | Sees `ABSENT` and executes `npm publish` cleanly |
| **B1d** | Conflicting npm version already present | Fail closed (`VERSION_CONTENT_CONFLICT` / `VERSION_COMMIT_CONFLICT`) | Stays fail closed; zero Docker or GH mutations |
| **B2a** | Kill after Docker `:<v>` push, before `:latest` | Non-zero before `:latest` | Skips npm and `:<v>`, pushes `:latest`, completes GH Release + receipt |
| **B2b** | Ambiguous Docker 502/disconnect where `:<v>` committed | Post-error reconcile matches remote `config.digest` + `rootFsDigest` -> converges | Reuses remote manifest digest, finishes `:latest` + GH + receipt |
| **B2c** | Conflicting Docker `:<v>` on registry | Fail closed (`DOCKER_TAG_CONFLICT`) | Never overwrites `:<v>` or `:latest`; GH Release untouched |
| **B3a** | Kill mid GitHub Release (draft created, 2/5 assets uploaded) | Non-zero mid-upload | Verifies SHA-256 of 2 existing assets (no `--clobber`), uploads 3 remaining, finalizes `--draft=false` |
| **B3b** | Ambiguous GitHub 5xx/timeout where upload/finalize committed | Post-error reconcile verifies SHA-256 / release state -> converges | Skips verified assets, completes remaining steps |
| **B3c** | Conflicting GitHub asset (SHA-256 mismatch) | Fail closed (`GITHUB_RELEASE_ASSET_CONFLICT`) | Refuses `--clobber` and refuses `--draft=false` |
| **B4a** | Kill after GH Release finalized, before receipt upload/commit | Non-zero at receipt step | Skips all 3 registry mutations, re-observes registries, writes receipt |
| **B4b** | Rerun after receipt already matches all 4 channels | Exit 0 (`ALREADY_PUBLISHED_COMPLETE`) | Pure idempotent no-op, zero external mutations |
| **B4c** | Existing committed receipt disagrees on `sha` or `verifiedCandidate` | Fail closed (`RECEIPT_CONFLICT`) | Refuses overwrite |

### 2.5 Consolidated `prepare` / `status` / `publish` Interface & Budget Impact (Requirement 6)

No new loose files in `scripts/` (`LOOSE_SCRIPTS` stays 202), no new files in `scripts/checks/` (`CHECKS_FILES` stays 218), and all modules stay well below the 800-line `audit:file-size` limit (protecting `release-npm-package.js` at 798 lines and `release-docker-smoke.js` at 799 lines):

- **Unified CLI on existing `scripts/release-preflight.js`:**
  - `node scripts/release-preflight.js [status] [--live] [--json] [--remote <r>] [--offline]` (backwards-compatible default for `npm run release:preflight`, reporting source proof, artifact proof, and live publishability/reconciliation).
  - `node scripts/release-preflight.js prepare [--stage-dir <dir>] [--record-proof] [--json]` (orchestrates existing owners: `release-notes.js`, `release-npm-package.js verify`, SEA/Helm builds, `SHA256SUMS`, Docker build + `release-docker-smoke.js --mode local`, `docker save`, candidate manifest, `proof-authority.js record release-artifact-v1`).
  - `node scripts/release-preflight.js publish --authorize-version <v> [--bundle-dir <dir>] [--json]` (checks `release-full-v1` + `release-artifact-v1`, verifies bundle bytes, runs live publishability + `ActionAuthority`, reconciles/publishes all channels, writes observed receipt via `release-publication-receipt.js`).
- **3 focused internal modules under `scripts/release/` (~150-250 lines each):**
  - `scripts/release/artifact-proof-validator.js`
  - `scripts/release/candidate-bundle.js`
  - `scripts/release/channel-reconciler.js`
- **Direct budget improvements in `apparatus-release-consolidation-budget.js`:**
  - `release.yml named steps`: **24 -> 12 / 12 (MET)** (`prepare`: 7 steps, `release`: 3 steps, `move-next`: 2 steps).
  - `.github/workflows/release.yml` lines: **506 -> ~190 lines** (~315 lines removed by replacing inline heredocs with `release-preflight.js prepare/publish`).
  - `test/manifests/ci-resource-plan.json`: updated to cover `release.yml/prepare`, `release.yml/release`, `release.yml/move-next` (`ciResourcesNotPlanDriven` remains 0).

### 2.6 Post-Tag Minimization & Controlled Channel Promotion (Requirement 7)

1. **Post-tag runtime reduction:** Moving build and local qualification into pre-tag `prepare` cuts post-tag `release` from ~15-20 min of build/test risk to ~1-3 min of pure byte verification + reconciled publishing (plus npm provenance indexing).
2. **npm OIDC / 2FA constraint on channel promotion (`RELEASE.md` L159-164, L287-293):**
   - npm Trusted Publishing (OIDC) authenticates `npm publish --provenance` ONLY. Moving an npm dist-tag (`npm dist-tag add`) cannot use OIDC and requires `NPM_TOKEN` + 2FA OTP.
   - Publishing a final version (`X.Y.Z`) early under a staged npm tag and later promoting it to `latest` would forfeit keyless OIDC on every release.
   - **Recommended two-tier channel promotion preserving keyless OIDC:**
     1. Pre-tag zero-mutation staging (`prepare` on `release-publishability/<v>`) qualifies exact bytes and mints `release-artifact-v1`.
     2. Optional live-registry prerelease staging (`v<X.Y.Z>-rc.N`) publishes to npm `@next` (keyless OIDC + provenance), Docker `:<X.Y.Z>-rc.N` (no `:latest`), and GitHub Pre-release (`--prerelease --latest=false`). Promoting `rc.N -> X.Y.Z` reuses `release-full-v1` via `identityReuse: true` without rerunning the corpus; only `prepare` runs once for `X.Y.Z`.
     3. Intra-publish staged-before-pointer-flip on `v<X.Y.Z>`: npm publishes verified bytes directly to `@latest` via keyless OIDC; Docker pushes immutable `:<X.Y.Z>` first and promotes `:latest` only after remote manifest+config digest verification; GitHub creates `--draft`, verifies all 5 asset SHA-256s, and flips `--draft=false --latest` only after all assets match.
     4. Post-publish `next` alignment remains manual `workflow_dispatch` (`move-next`, sole reader of `NPM_TOKEN` + `otp`) followed by `release-publication-receipt.js --reobserve-next`.

### 2.7 Authorization, Serialization, Provenance & Proof Preservation (Requirement 8)

- **Operator authorization (`scripts/action-authority.js`):** Tag push remains explicit operator authorization (`PUBLISH_RELEASE_TAG`); `publish` enforces `ActionAuthority` on all three mutating channels (`PUBLISH_PACKAGE`, `PUBLISH_CONTAINER_IMAGE`, `CREATE_PUBLIC_RELEASE`); `release-artifact-v1` uses standing `RECORD_PROOF`; `NPM_TOKEN` remains isolated strictly to manual `move-next` (`permissions: {}`).
- **Serialized publication:** Preserves workflow-level `release-${{ github.sha }}` and job-level `release-publish` (`cancel-in-progress: false`).
- **Provenance:** Preserves `publishConfig.provenance: true`, keyless OIDC on `ubuntu-24.04` (`id-token: write`), OCI label verification, `SHA256SUMS` + `release-receipt.json`, and 40-char SHA-pinned GitHub Actions.
- **Proof contracts:** `corpus-full-v1` and `release-full-v1` semantics remain untouched; `release.yml` never runs `check:release` or `test:ci`.

---

## 3. Explicit Non-Goals

1. No second release ledger or mutable state file (proof state stays in `refs/lagrange-proofs/*`, publication progress is reconciled from live registries, observed truth stays in `data/releases/v<version>.json`).
2. No new orchestration daemon, webhook service, or self-hosted publishing runner.
3. No automatic npm `next` dist-tag mutation in CI and no exposure of `NPM_TOKEN` to `prepare` or `publish`.
4. No weakening of `corpus-full-v1` or `release-full-v1`, and no `identityReuse` for `release-artifact-v1`.
5. No silent rebuild fallback during `publish` if candidate bytes are missing or drifted.
6. No tag movement, tag deletion, or `--clobber` overwrite of conflicting published artifacts.
7. No indiscriminate extra tests or rerunning the behavioral corpus during `prepare`/`publish`.
8. No new loose scripts in `scripts/` or new files in `scripts/checks/`.
