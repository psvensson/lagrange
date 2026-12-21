---
audience: development
documentClass: current
---

# Release process

Lagrange releases are cut from an annotated `v*` git tag on `main`. CI runs on
[GitHub](https://github.com/psvensson/lagrange) via **GitHub Actions**
(`.github/workflows/`).

While the major version is `0`, releases are **experimental / alpha** and carry
no backward-compatibility guarantee (see `CHANGELOG.md`).

## Pipeline overview

| Trigger | Workflow | What runs |
| --- | --- | --- |
| PR / push to `main` | `.github/workflows/ci.yml` (`gate` and `node-floor` jobs) | GitHub-hosted CI runs the Tier 1 daily merge gate (`npm run check:daily`: fast static checks, changed-file and 1-hop/observer tests, developer-smoke contracts, safety spine, changed-source interaction witnesses, and a live local 3-node MovieLens E2E run for non-inert ranges) plus three structural regression ratchets (`test:complexity`, `test:unused:ratchet`, `audit:file-size`). Valid append-only research archive pushes take the `research_archive_only` fast path without minting product proof. A change to the proof machinery is proved under its predecessor at the range's base; no change requires the whole corpus merely because of what it touches ([`solver-quests.md`](docs/steering/workflow-guidelines/solver-quests.md)). In parallel, the `node-floor` job pins Node.js `22.20.0` to verify runtime support gating, WASI worker CPU enforcement, and the WASM scaffold build at the declared engines floor. |
| Push to `main` | `.github/workflows/ci.yml` (`analysis` job) | Whole-repository structural analysis (`test:owner-debt:prepare` -> `test:static:from-reports` -> `model:contracts`, over the three sealed ratchet reports and validated import graph handed over from `gate`), as its own job after a green non-archive `gate` job, with job-level `continue-on-error`. **Not** a required check: structural debt on `main` is work to schedule, not a reason unrelated changes cannot land. |
| Manual only | `.github/workflows/formation-health.yml` | `npm run health:formation -- --gcp --trend trend-data/trend.ndjson` (the checkout of the data branch): the MovieLens formation-only phase with one node per GCP VM, its formation verdict appended to the trend on the branch `data/formation-health` (never on main) and uploaded with the node logs. A signal, never a gate. **Coverage gap (owner ruling 2026-12-05):** the nightly schedule that ran this was retired after failing persistently; the branch `data/formation-health` and its trend are retained as historical evidence. Until the native nightly is commissioned, nothing scheduled runs a formation check. The nightly `physical` phase (five independent machines, [`home-lab.md`](docs/development/home-lab.md)) is the phase that will cover it. |
| Push of `release-publishability/**` | `.github/workflows/release.yml` (`prepare` job, 45m) | GitHub-hosted, non-mutating pre-tag preparation (`scripts/release-preflight.js prepare --live`). Checks live npm package/version state, GitHub OIDC claims for npm trusted publishing, and Docker Hub pull+push credential scope fail-first, then builds and qualifies the entire candidate bundle once using a commit-anchored `BUILD_DATE` (release notes, rendered `DOCKERHUB.md`, npm tarball + isolated consumer runtime smoke, SEA binaries, Helm chart, `SHA256SUMS`, and `linux/amd64` non-root Docker image + smoke via `scripts/release-docker-smoke.js`, archived via `docker save`), uploads the 30-day GitHub Actions bundle artifact, and records the permanent `refs/lagrange-proofs/release-artifact-v1/<sha>` receipt. Performs zero external registry mutations. |
| Manual / `release-proof/**` branch | `.github/workflows/full-gate.yml` | The fallback when no local machine can prove the release (step 4 proves it locally first). Requires a green `release-publishability/**` run for the exact SHA, then asks the durable proof authority whether `release-full-v1` already proves that SHA. If yes, GCP is not woken and the proof is reused. If not, the controlled GCP runner executes the complete release proof once; after success a separate GitHub-hosted recorder persists the proof receipt. |
| Manual only | `.github/workflows/full-corpus-canary.yml` | The whole behavioural corpus on a hosted runner, dispatched by hand only (`--force`). Normal `npm run publish` does not auto-spawn a detached remainder-corpus run; broad runs are explicit (Tier 2 nightly runs, `npm run publish -- --post-merge <sha>`, `LAGRANGE_PUSH_FULL_CORPUS=1`, or manual dispatch of `full-corpus-canary.yml` / `full-gate.yml`). |
| Push of a `v*` tag | `.github/workflows/release.yml` (`release` / `publish` job, 30m) | Never rebuilds post-tag and never reruns `check:release` or `test:ci`. Verifies the annotated tag targets an exact `origin/main` ancestor matching `package.json`, checks **both** durable proofs (`release-full-v1` and `release-artifact-v1`), downloads the pre-staged Actions bundle artifact, byte-verifies every file plus `DOCKERHUB.md` and the loaded Docker OCI `Id`/`RootFS`, enforces pre-mutation and point-of-mutation stable version ordering across all channels (git tags, npm, Docker `:latest`, GitHub `releases/latest`), and reconciles channels idempotently via `scripts/release-preflight.js publish` (npm -> Docker Hub + overview -> GitHub Releases -> `release-receipt.json` uploaded to the GitHub Release). |

A reviewed main commit can pass integration with its complete scoped proof.
Only the proof authority can establish `corpus-full-v1` for that exact SHA.
Release qualification may consume this receipt for the behavioural corpus.
Its static checks, models, installed-artifact requirements, applicable
physical claims and freshness checks retain their own evidence obligations.

The durable proof design is specified in
[`docs/development/durable-proof-receipts.md`](docs/development/durable-proof-receipts.md).

## Release exit

A head may be tagged when, and only when, **nine checks** hold.
`npm run release:preflight` (pinned to read-only `node scripts/release-preflight.js status`;
pass `--` before flags such as `npm run release:preflight -- --offline`) evaluates all nine
and prints the two tag commands only when every check passes; it never tags, prepares, or publishes.

1. `clean_release_content`: the release content is clean (porcelain status
   outside `solve/`).
2. `head_on_remote_main`: `HEAD` is on `origin/main` history.
3. `durable_release_proof_for_exact_sha`: the proof authority reports a valid
   durable `release-full-v1` receipt for this exact 40-character commit SHA
   (or registered release-content identity), surfacing `passed-qualified`
   effective verdicts and first-failure summaries when retry qualifications
   exist.
4. `versions_and_changelog_agree`: every version literal agrees (`package.json`,
   top-level and root package in `package-lock.json`, `CLI_VERSION`,
   `ENTRYPOINT_VERSION`, Helm chart `version` and `appVersion`) and
   `CHANGELOG.md` carries a non-empty, dated section for the version (and
   renders `docs/dockerhub-overview.md` cleanly).
5. `tag_absent`: no local or remote tag exists for the version yet.
6. `npm_version_available`: the target version is not yet published on npm
   (`lagrange-server`).
7. `durable_artifact_proof_for_exact_sha`: the proof authority reports a valid
   durable `release-artifact-v1` receipt for this exact 40-character commit SHA
   produced by pre-tag `prepare`.
8. `candidate_bundle_available_and_verified`: the 30-day GitHub Actions
   candidate bundle artifact cited by `release-artifact-v1` is still retained
   (not missing or expired), downloads into a disposable temp directory, and
   passes full manifest and on-disk byte verification via
   `scripts/release/bundle-availability.js`.
9. `release_version_ordering`: pre-tag ordering check covering git tags and npm
   only (`scripts/release/channel-ordering.js`); fails closed when npm metadata
   is offline or unavailable. Post-tag publication
   (`node scripts/release-preflight.js publish`) additionally enforces
   Docker Hub `:latest`, GitHub `releases/latest`, canonical GitHub transport
   and `gh` host/repository, `lagrange-server` package identity, remote
   annotated tag identity, peeled commit, and `origin/main` ancestry.

Workflow history is **not** proof authority. A remembered green run, a branch
name, an Actions status, or a local report cannot substitute for the durable
receipts (`release-full-v1` and `release-artifact-v1`). The workflow or local
owner that establishes a missing proof records the receipt once; all later
consumers ask the same authority.

Everything after the tag consumes the already-established source and artifact
proofs without rebuilding. The tag workflow downloads the staged candidate
bundle, byte-verifies every artifact and Docker OCI identity, checks
freshness-bound channel ordering and state across all channels, and reconciles
publication through `scripts/release-preflight.js publish`. Five-node formation
timing is a measured number quoted in the notes from the formation health trend
(below), never a release gate.

## Cutting a release

Landing velocity is several commits a day, so releases are small and frequent
instead of frozen. A patch release for one fix follows the same steps.

1. **Keep notes under `[Unreleased]`** as work lands; `test:fast` refuses an
   empty `[Unreleased]` while `package.json`'s version is uncut.
2. **Cut the version in one commit.** Re-head the `[Unreleased]` items as
   `## [x.y.z] — YYYY-MM-DD` with today's date and refresh the compare/tag
   links; bump `package.json` and the root package in `package-lock.json`,
   `version` and `appVersion` in `charts/lagrange-node/Chart.yaml`, and the
   `--version` literals in `src/cli/cli-constants.js` and
   `src/constants/entrypoint.js` (kept as literals so the SEA binary, which
   has no `package.json` on disk, reports the right version; the guard in
   `test/release/version-single-source.test.js` enforces agreement); quote
   the current `npm run health:formation -- --summary --fetch` line in the notes.
   Keep the _Known limitations_ section honest about convergence (below).
3. **Land it through the ordinary publish gate (`npm run publish`), then
   prepare the candidate bundle.** Normal `npm run publish` runs the local
   exact-candidate gate and pushes to `main` without auto-spawning a detached
   remainder-corpus run (broad runs are explicit: Tier 2 nightly runs,
   `npm run publish -- --post-merge <sha>`, `LAGRANGE_PUSH_FULL_CORPUS=1`, or
   manual `full-corpus-canary.yml` / `full-gate.yml`). Next, push
   `release-publishability/<version>` pointing at that exact `main` SHA: the
   `prepare` job in `.github/workflows/release.yml` checks live npm/OIDC/Docker
   publishability, builds and qualifies the entire candidate bundle once,
   uploads the 30-day Actions artifact, and records
   `refs/lagrange-proofs/release-artifact-v1/<sha>`.
4. **Establish or reuse the release proof - locally.** The corpus is never
   run remotely while a local alternative exists (owner rule, 2026-09-18).
   Prove the exact SHA on the local machines, where the corpus is placed across
   the lab, and record the receipt. If an explicit local corpus run is already
   active, let it finish first so two heavy runs never share the controller:
   ```sh
   node scripts/checks/wait-for-thermal-headroom.js \
     && node scripts/checks/push-gate-corpus-worktree.js --gate <sha> --run sh -c \
       'npm run check:release && node scripts/proof-authority.js record release-full-v1 <sha> --report test-output/reports/execution-report.json'
   ```
   The `&&` is the point: a red proof must never be recorded. The receipt is
   recorded inside the exact checkout from the execution report written there;
   the authority refuses a missing, partial, or failing report. Under
   `semanticsVersion: 2` (`scripts/proof-authority.js` and
   `scripts/release-proof-obligations.js`), `release-full-v1` and
   `corpus-full-v1` admit retry-qualified passes as `passed-qualified` receipts
   (never disguised as clean `passed`), propagate inherited retry
   qualifications from any cited `corpus-full-v1` receipt onto the release
   receipt, display the effective verdict in preflight, and preserve links to
   the first failures.
   `full-gate` then finds `release-full-v1` recorded and exits without waking
   GCP. Only when no local machine can run the proof, run `full-gate` for that
   exact SHA (manual dispatch or a `release-proof/**` ref): GCP runs the proof
   once and the hosted recorder stores the receipt after success.
5. **Preflight, then tag:**
   ```sh
   npm run release:preflight
   git tag -a vx.y.z -m "lagrange-server x.y.z" <sha>
   git push origin vx.y.z
   ```
   `npm run release:preflight` verifies all 9 pre-tag checks (including
   unexpired, byte-verified candidate bundle availability and pre-tag Git+npm
   ordering) before printing the tag commands. `release.yml` consumes both
   durable receipts (`release-full-v1` and `release-artifact-v1`) and downloads
   the pre-staged bundle with **zero rebuilds** post-tag.
   `node scripts/release-preflight.js publish --authorize-version <v> --sha <40-char-sha> --bundle-dir <dir>`
   (the sole explicit full-release Node CLI used by `.github/workflows/release.yml`;
   mutating npm publication aliases `publish:npm` and `release:publish` and the
   direct `release-npm-package.js publish` path are retired so npm cannot strip
   pre-separator flags into silent live publication, `npm run release:preflight`
   is pinned strictly to read-only `status`, pre-tag preparation remains on
   `node scripts/release-preflight.js prepare ...`, and `npm run package:npm`
   retains non-mutating build, inspect, and consumer verification) validates all
   CLI arguments and `npm_config_*` intent guards before work, enforces
   `ActionAuthority`, binds the canonical GitHub Git transport URL, `gh`
   `github.com` host/repository, `lagrange-server` package identity, remote
   annotated tag, peeled commit, `origin/main` ancestry, checked-out
   `package.json` version, both proofs, verified bundle, and any existing remote
   or local receipt in Phase 0 before the first write, revalidates completed
   prerequisites and targets at every mutation boundary, enforces monotonic
   version ordering across git tags, npm, Docker `:latest`, and GitHub
   `releases/latest`, reconciles channels idempotently without replaying
   completed channels, and validates live final channel state plus remote
   `release-receipt.json` pointer consistency and confirmation before
   materializing local receipt JSON. Because npm, Docker Hub, and GitHub
   Releases are independent external systems, no cross-system atomicity is
   claimed across them; boundary revalidation stops downstream writes if an
   upstream channel drifts, and recovery re-reconciles idempotently.
   Docker Hub repository overview updates (`PATCH`) are **best-effort**, run
   only when a stable image mutation (`:<version>` or `:latest`) occurred, are
   separate from channel completion, and an interrupted or failed overview
   `PATCH` is not retried unconditionally on resume.
6. **Partial-publication and expired-bundle recovery:**
   `scripts/release/channel-reconciler.js` models each channel in four states
   (`ABSENT`, `MATCHES_CANDIDATE`, `CONFLICT`, `UNAVAILABLE`) and idempotently
   resumes exact verified candidate matches across npm, Docker Hub, GitHub
   Releases, and receipts (including ambiguous-response reconciliation when a
   publish call fails after the registry already accepted the exact candidate).
   Never move an immutable `v*` tag. A forward patch release on a new commit is
   required whenever:
   - any channel reports a `CONFLICT` (conflicting content, commit, or asset);
   - the source itself is defective; or
   - the 30-day GitHub Actions bundle cited by an immutable
     `refs/lagrange-proofs/release-artifact-v1/<sha>` has expired or its bytes
     are unavailable (prepare a fresh candidate on a new commit rather than
     trying to rewrite the immutable proof ref).
7. **Docker Hub overview updates itself and is verified.**
   [`docs/dockerhub-overview.md`](docs/dockerhub-overview.md) is a template:
   `prepare` renders it into the staged bundle as `DOCKERHUB.md` with a
   generated per-release "Release notes" section (from `CHANGELOG.md`) filtered
   to start at the target release version, and the `release` job updates the
   repository description and verifies the rendered file via
   `node scripts/checks/release-publication-receipt.js --dockerhub-overview-file "$BUNDLE_DIR/DOCKERHUB.md"`,
   confirming that it is non-empty, contains the target release version heading,
   and does not leak newer changelog sections. Manual fallback if needed:
   `npm run release:notes -- --mode overview --version x.y.z` and paste the
   output. Edit the template whenever user-facing container behavior changes;
   never hand-edit between the `RELEASE-NOTES` markers.


### Receipt storage and the `next` dist-tag

The tag publication workflow writes the observed publication receipt and
uploads it as `release-receipt.json` on the GitHub Release (it does **not**
automatically commit `data/releases/<tag>.json` back to `main`). When a local
receipt copy is needed for follow-up accounting, record or update it explicitly
rather than expecting `release.yml` to push to `main`.

Moving the npm `next` dist-tag onto a newly published stable release remains an
explicit operator policy decision (owner decision 2026-09-13): trusted
publishing authenticates `publish` only, and keeping a long-lived npm write
token out of automatic publication paths is preferred over automatic `next`
updates. Leave `next` untouched until the operator decides to move it. When you
do move `next` explicitly, either run locally:

```sh
npm dist-tag add lagrange-server@<version> next
```

or dispatch the manual `move-next` job in `.github/workflows/release.yml`
("Run workflow", input `move_next_to` = `<version>`, and `otp` when 2FA is
enforced), which is the sole reader of `NPM_TOKEN` and refuses to move `next`
below `latest`. If you maintain a local `data/releases/v<version>.json`
receipt, re-observe dist-tags with
`node scripts/checks/release-publication-receipt.js --reobserve-next`.

## Proof once per exact SHA

The release-wide content and candidate-artifact proofs share one semantic owner:
`scripts/proof-authority.js`.

Registered permanent contracts are `release-full-v1`, `corpus-full-v1`, and
`release-artifact-v1`. Each durable key is the pair:

```text
(<proof-id>, <exact 40-character commit SHA>)
```

A successful receipt is stored outside normal source history under:

```text
refs/lagrange-proofs/<proof-id>/<sha>
```

For example: `refs/lagrange-proofs/release-full-v1/<sha>` and
`refs/lagrange-proofs/release-artifact-v1/<sha>`.

The ref points to an annotated Git object that targets the proven commit and
contains the versioned receipt (`passed` or `passed-qualified` with
`semanticsVersion: 2` inherited retry-qualification metadata for test proofs,
or the verified artifact manifest digest for `release-artifact-v1`). This makes
the fact independent of the workflow or host that happened to establish it and
independent of GitHub Actions log retention (note: the 30-day Actions bundle
bytes referenced by `release-artifact-v1` are still checked for availability
and byte integrity by `release-preflight.js` before tagging).

Any consumer can ask:

```sh
node scripts/proof-authority.js check release-full-v1 <sha>
node scripts/proof-authority.js check release-artifact-v1 <sha>
```

Exit status `0` means proven and reusable, `1` means authoritatively unproven,
and `2` means the authority is unavailable or stored evidence is malformed.
Only `proven` permits reuse. `npm run check:release` routes through the same
proof-aware runner, so a previously proven SHA skips the expensive work even
when invoked from a different process or machine.

The proof contract is part of identity. If a future release policy deliberately
strengthens the meaning of a proof in a way that must invalidate old receipts,
introduce a new versioned contract (such as `release-full-v2`); never
reinterpret an existing contract.

### What is not cached forever

A proof receipt is permanent only when truth is a property of immutable content.
External facts can change while the SHA stays identical. Therefore the following
remain freshness-bound checks and may legitimately run more than once:

- npm registry reachability and candidate-version availability;
- npm trusted-publisher/OIDC configuration;
- Docker Hub credential validity and push scope;
- current availability or policy of another external service.

This distinction is deliberate. "Proof once" must not become "a credential
worked once, therefore it works forever."

## Formation health

Five-node cold formation is a standing signal, not a release gate.

- `npm run check:formation` runs the MovieLens demo's formation-only phase
  with five local node processes and fails unless the formation verdict is
  PASS and the seed's unexplained event-loop blocked time inside the
  formation window stays within the hardware-relative budget
  (`LAGRANGE_TEST_MACHINE_FACTOR`). Run it before landing a control-plane
  change (readiness, rebalancer, membership, raft, transport).
- `npm run health:formation -- --gcp --trend <file>` runs the same phase with
  one node per GCP VM and appends one record to that file. The record's home is
  the branch `data/formation-health` (file `trend.ndjson`), not the main tree:
  `npm run health:formation -- --summary --fetch` fetches that branch and prints
  the recent records and the pass rate; without `--fetch` it reads the local
  `origin/data/formation-health` ref and reports `unavailable` when it is absent.
  The `formation-health.yml` workflow (manual dispatch only; its nightly schedule is retired,
  see the pipeline table) runs it on the GCP runner,
  pushes the record to the data branch and uploads the report, the trend and the
  node logs.
- Every live demo report carries `formationVerdict`: the seed's event-loop
  gaps inside the formation window with the hottest tagged sites, the
  ready-lease settle waits and their unready sets, the last observed
  critical spread gap and in-flight count, the schema-admission end state
  and an ordered causal chain. A red run explains itself without log
  forensics.
- None of these is certification evidence, and each says so in its output:
  they run on one machine or one node per VM without a host-level placement
  requirement and never require real publication convergence (startup admits
  nodes with publication convergence not claimed). Formation acceptance that
  a release note or a quest calls certified is a `certified: true` verdict
  from a `--certify <sha>` distributed harness run: five nodes on five
  distinct machines, real publication convergence observed after formation,
  voters at target, the host-spread gate in the host unit, every spent wait
  classified against the bounded-wait census, and the exact clean commit
  (`test/distributed/README.local.md`, "Certification").

## Convergence: what the release does and does not promise

This is the one property a distributed release must be candid about.

- **Safety is a hard floor, never relaxed.** Every certified run holds the
  safety invariants (no corruption, no unexpected node exit, no blind/stale
  oracle reads).
- **Bounded-time convergence is not guaranteed.** Rolling-restart convergence is
  statistical: the honest bar is a Wilson-95 lower bound over a fixed-code
  window of at least 15 runs
  (`docs/convergence-donewhen-metric.md`), not "converges by time T".
- **Eventual stabilization is proven** for the sole residual head via a
  monotone Φ-fixpoint over the real rebalancer kernel
  (`test/convergence/dt-priority-recovery-followup-stabilization-phi.test.js`).
  The residual is bounded *latency* of a proven-convergent loop, not
  non-termination.

Do not gate ordinary pushes on the statistical convergence rate — it is
satisfiable or violable by variance alone and would make CI flaky. Track it as a
trend and promote only through the sealed Wilson-bar rule.

## GitHub repository configuration

Publication and publication preflight use GitHub-hosted `ubuntu-24.04` runners.
Configure these values under **Settings → Secrets and variables → Actions**:

- repository variable `DOCKERHUB_USERNAME`: the Docker Hub account that owns
  `psvensson/lagrange`;
- repository secret `DOCKERHUB_TOKEN`: a Docker Hub personal access token with
  Read/Write permission.

The npm package is public and named `lagrange-server`. npm trusted publishing is
bound to owner `psvensson`, repository `lagrange`, and workflow `release.yml`.
The workflow keeps `id-token: write`; npm receives the GitHub-hosted OIDC
identity at publication time. The fast publishability job verifies the
available OIDC claims before GCP proof work begins. The actual npm-side trusted
publisher decision occurs at publish time, so npm publication remains the first
mutating release operation after the tag.

The full proof runner itself retains `contents: read`. Only the separate hosted
proof-recorder job needs `contents: write`, and it writes through
`ProofAuthority` after the gate has succeeded. Receipt recording is a registered
standing action in `ActionAuthority`; it does not grant permission to rewrite an
existing receipt or invent a different proof identity.

The tag publication job requests `contents: write` for GitHub release assets and
`id-token: write` for npm trusted publishing. Ordinary CI, repository health,
and the self-hosted full-proof execution receive no Docker Hub or npm publishing
credentials.
