---
audience: development
---

# Proposal: Wall-Clock Supersession of Comparative Readiness Bounds (2026-12-04)

Status: **EXPLICITLY APPROVED BY REPOSITORY OWNER AND IMPLEMENTED**
(2026-12-04 12:02 CET). Repository owner Peter Svensson explicitly authorized
superseding the sealed 2026-11-17 readiness contract under
`docs/steering/rules.md` R09 ("I explicitly authorize superseding the sealed
2026-11-17 readiness contract with the staged shared 240-second wall-clock
contract. Preserve equivalent stability requirements across all products,
existing correctness predicates, bounded operations and historical benchmark
results. Remove superseded production logic rather than maintaining two
execution paths. Record this message as explicit owner approval, replacing the
earlier inferred approval."). Implemented and verified on
`work/infra-gcp-custody-20261204` with all superseded production logic removed
and all historical benchmark results and receipts untouched (R09, R21).

## 1. Governance Scope and Non-Goals

Owner decision 2026-11-17 (recorded in
`test/distributed/harness/real-product-deployment-contract.js:81-98`) established
one shared readiness bound for every comparative arm (`DEFAULT_READINESS`):
`attempts: 120`, `stablePolls: 3`, `intervalMs: 1000`, and
`formationDeadlineMs: 240_000`. Under `docs/steering/rules.md` R09, sealed
acceptance criteria are never silently weakened, widened, or reread to fit an
outcome; any defect in the bound itself must be superseded explicitly with
recorded evidence and rationale.

Non-goals and custody invariants:

- **Historical evidence remains immutable (R09, R21).** The overnight `v0.4.3`
  GCP Scenario B run (`bench-gcp-043-scenario-b-20261203-r001`, commit
  `b46b64b90`) is preserved verbatim in
  `data/tidb-comparison/raw-observations.ndjson` with its original
  `setup-failed` / `readiness_exhausted` outcome. This proposal does not
  reclassify, edit, or delete that run.
- **No inflation of the 240-second formation wall-clock ceiling.** Every product
  remains bound to the exact same `formationDeadlineMs: 240_000` (4-minute)
  shared wall-clock formation limit.
- **Separate from product-side formation performance work.** Accelerating
  Lagrange system-table RF=3 replication during formation is tracked separately
  as product engineering work (not absorbed into harness tolerance).

## 2. Overnight Evidence and Substrate-Speed Inversion

In the overnight `v0.4.3` GCP Scenario B campaign
(`bench-gcp-043-scenario-b-20261203-r001`, commit `b46b64b90`,
`campaign-header.startedAt: 2026-12-03T22:13:44.386Z`,
`r001.execution.startedAt: 2026-12-03T22:13:44.387Z`,
`deployment.readiness.observedAt: 2026-12-03T22:17:31.987Z`), the Lagrange arm
terminated with `readiness_exhausted` in stage `lagrange-system-tables`
**before** the shared `240,000 ms` formation deadline expired:

- **Shared wall-clock deadline:** `240,000 ms`
  (`deadlineAtMs: 1796336264389` / `2026-12-03T22:17:44.389Z`; formation clock
  start `deadlineAtMs - 240,000 ms = 2026-12-03T22:13:44.389Z`).
- **Cumulative elapsed time at failure:** `227,598 ms` (`227.598 s`) on the
  formation clock (`227,600 ms` from `r001.execution.startedAt` to
  `deployment.readiness.observedAt`), leaving **`12,402 ms` (`12.402 s`)
  unused** on the `240,000 ms` formation clock (`227,598 + 12,402 = 240,000 ms`
  exact; `deadlineExpired: false`, `aborted: false`).
- **Earlier completed stages (all passed):**
  - `lagrange-node@10.166.0.55`: 54 attempts, `67,061 ms`
  - `lagrange-node@10.166.0.54`: 1 attempt, `190 ms`
  - `lagrange-node@10.166.0.56`: 1 attempt, `190 ms`
  - `lagrange-membership`: 1 attempt, `270 ms`
  - `lagrange-public-pg-wire`: 3 attempts, `4,395 ms`
  - `lagrange-partition-leaders`: 1 attempt, `603 ms`
- **Exhausted stage (`lagrange-system-tables`):**
  - Terminated at `120 / 120` attempts after `151,652 ms` (`151.652 s`)
    stage-local (`completedAttempts: 41`, `deniedAttempts: 41`,
    `readyAttempts: 0`, `productProbeFailureAttempts: 0`,
    `observerInfraAttempts: 0`, `stablePolls: 3`).
  - Sampling breakdown: `factsStride: 4`, **`factsDeferred: 79`** (79 of 120
    attempts = 65.8% were deferred non-observing ticks), `factsChecks: 40`
    (`12,692 ms`), `sqlBatches: 9` (`8,793 ms`).
  - Replication state at exhaustion:
    `spreadSummary: {rf3Partitions: 40, rf2Partitions: 0, rf1Partitions: 6}`
    (40 of 46 system partitions already at RF=3; 6 remaining:
    `service_instances-p1`, `service_timers-p1`, `service_packages-p1`,
    `service_revisions-p1`, `wasm_operations-p1`,
    `service_partition_access-p1`).

### Substrate-Speed Inversion Across Observed Runs

Comparing the overnight GCP run against the two committed home-lab runs exposes
a structural inversion: the per-stage `attempts: 120` counter gives **faster**
cloud substrates substantially **less** wall-clock formation time than slower
home-lab machines.

| Run / Artifact | Substrate | `lagrange-system-tables` Wall Time | Attempts Used | Mean Time / Attempt | Deferred Ticks (`factsDeferred`) | Facts / SQL Batches | Outcome |
| --- | --- | ---: | ---: | ---: | ---: | --- | --- |
| `bench-gcp-043-scenario-b-20261203-r001` (`b46b64b90`) | GCP (`europe-north1-a`) | `151,652 ms` (`151.65 s`) | `120 / 120` | `1.26 s` | `79` (65.8%) | `40` / `9` | **EXHAUSTED** (`12.40 s` deadline unused) |
| `bench-20261203T193934Z-62b323-r001` (`9221791bd`) | Home lab (3 hosts) | `141,421 ms` (`141.42 s`) | `82 / 120` | `1.72 s` | `52` (63.4%) | `27` / `9` | **PASSED** |
| `data/tidb-comparison/scenario-b-q3-lab-3node-qualification.json` (2026-12-01) | Home lab (3 hosts) | `224,523 ms` (`224.52 s`) | `78 / 120` | `2.88 s` | `48` (61.5%) | `25` / `11` | **PASSED** (`+72.87 s` more wall time than GCP) |

Why this happens mechanically:

1. Each `pollReadiness` iteration takes `intervalMs (1000 ms) + probe_latency`.
   On the home-lab Wi-Fi/LAN substrate, each iteration averaged `1.72-2.88 s`,
   giving 120 attempts an effective stage wall-clock span of `206-345 s` (so
   the shared `240 s` formation deadline was the real bound). On GCP's fast
   intra-zone network, each iteration averaged `1.26 s`, cutting 120 attempts
   off at `151.65 s` while `12.40 s` of the `240 s` wall-clock budget remained.
2. In `test/distributed/harness/real-product-lagrange-observations.js:402-427`
   and `847-881`, `clusterReady()` implements `UNDER_REPLICATION_FACTS_STRIDE = 4`
   by returning `{ready: false, deferredObservation: true, diagnostic: null}` on
   3 out of every 4 ticks while under-replicated. However:
   - `readinessOf()` calls `assertWatchedRolesRunning()` **before** invoking
     the stage probe on every tick. For 3 Lagrange nodes, the 79 deferred ticks
     still issued **237 SSH `docker inspect` calls** (360 total in the stage)
     even though `clusterReady()` performed zero cluster observation on those
     ticks.
   - `pollReadiness()` (`test/distributed/harness/real-product-readiness.js:310-321`)
     still increments `attempt` from `1` to `120` on `deferredObservation: true`,
     so 65.8% of the attempt budget is consumed by intentional wait ticks.

## 3. Cross-Product Asymmetry in Current Sealed Deployers

Although owner decision 2026-11-17 intended every arm to share one readiness
bound, inspecting the three production deployers shows that the attempt cap,
quiet window, and deferred-tick overhead are NOT applied symmetrically today:

| Concern | Lagrange (`real-product-deployer-lagrange.js`, `real-product-lagrange-observations.js`) | TiDB + TiKV (`real-product-deployer-tidb.js`, `tidb-reference-lifecycle.js`) | PostgreSQL (`real-product-deployer-postgres.js`) |
| --- | --- | --- | --- |
| Primary readiness loop | 7 sequential `pollReadiness` stages (`nodeReady` x3, `membership`, `publicPgWire`, `partitionLeaders`, `clusterReady`) | `pdReady` uses `pollReadiness`; primary SQL readiness (`waitForSqlReady`, `tidb-reference-lifecycle.js:596-630`) uses wall-clock `while (cfg.clock() < cfg.effectiveEndMs)` | `pollReadiness` across `serverReady`, `streamingReady`, `synchronousReady` |
| Effective wall-clock bound | `min(240,000 ms, sum of 120-attempt stage cutoffs)` | `formationDeadlineMs: 240,000 ms` (`waitForSqlReady` has **no** attempt cap) | `min(240,000 ms, 120-attempt stage cutoffs)` |
| Independent `attempts: 120` cutoff on main readiness | **Yes** (capped at `120` on `clusterReady`, even with `deadlineAtMs` remaining) | **No** on `waitForSqlReady` (wall-clock only; `attempts: 120` only on fast `pdReady`) | **Yes** (`120` per stage; single-primary typically finishes in < 5 attempts) |
| Quiet window (`stablePolls`) | **`3`** consecutive ready polls on `clusterReady` (`lagrange-system-tables`, `lagrange-canonical-tables-routable`) | **`1`** (`waitForSqlReady` returns on first `readyNow`; `pdReady` uses default `1`) | **`1`** (default `1` on `serverReady`, `streamingReady`, `synchronousReady`) |
| Deferred ticks consuming attempt cap | **Yes** (`UNDER_REPLICATION_FACTS_STRIDE = 4`, 65.8% of ticks deferred while running 3 SSH `docker inspect` calls per tick) | **No** | **No** |
| Post-load routability window | `DEFAULT_LAGRANGE_ROUTABLE_DEADLINE_MS: 900_000` plus redundant `ROUTABLE_ATTEMPTS = 900` (`real-product-deployer-lagrange.js:140,895,905`) | N/A | N/A |

Key takeaway: TiDB's primary SQL readiness loop is ALREADY pure wall-clock
bounded with no `attempts: 120` cutoff and `stablePolls: 1`, while Lagrange's
primary cluster readiness stage is doubly constrained by an SSH-latency-dependent
`120`-attempt counter (two-thirds burned on deferred wait ticks) and
`stablePolls: 3`.

## 4. Concrete Supersession Proposal

Supersede the readiness-bound portion of owner decision 2026-11-17 with a
single, substrate-invariant wall-clock readiness contract applied symmetrically
across all comparative arms:

1. **One authoritative shared wall-clock deadline (`formationDeadlineMs: 240_000`).**
   - Keep `formationDeadlineMs: 240_000` (4 minutes) unchanged across Lagrange,
     TiDB + TiKV, and PostgreSQL.
   - Make `deadlineAtMs` (derived from `formationDeadlineMs` at formation start
     or restart start) the single authoritative time bound for every sequential
     readiness stage of a formation.
2. **Remove the independent terminating `attempts: 120` cutoff for time-bounded
   formation.**
   - Update `pollReadiness` (`test/distributed/harness/real-product-readiness.js`)
     so that when a finite `deadlineAtMs` (or `deadlineMs`) is provided, polling
     continues until either the readiness predicate achieves `stablePolls`, the
     caller `signal` aborts, a terminal failure occurs, or `clock() >= deadlineAtMs`.
   - Fail closed if `pollReadiness` is called with NEITHER a finite wall-clock
     deadline NOR a positive integer `attempts` bound (preventing unbounded
     loops in unit tests or future callers).
   - Keep optional `attempts` ONLY for deterministic unit tests that omit
     `deadlineAtMs` / `deadlineMs`.
   - Apply the same rule to post-load canonical-table routability
     (`DEFAULT_LAGRANGE_ROUTABLE_DEADLINE_MS = 900_000`), removing the
     redundant `ROUTABLE_ATTEMPTS = 900` cap when `deadlineAtMs` is finite.
3. **Preserve all readiness predicates, safety cutoffs, and quiet-window rigor
   (with explicit `stablePolls` symmetry decision).**
   - Preserve every product's readiness predicate, bounded per-probe timeouts
     (always clamped to remaining `deadlineAtMs`), abort handling, watched-role
     crash detection, and write/readback probes unchanged.
   - **Recommended symmetry (`stablePolls: 3`):** Keep `stablePolls: 3` on
     Lagrange `clusterReady` and apply `stablePolls: 3` to the final cluster
     readiness stage of TiDB (`waitForSqlReady` / cluster SQL readiness) and
     PostgreSQL (`serverReady` on single-primary; `synchronousReady` on
     synchronous HA) so every arm passes the same 3-consecutive-poll stability
     requirement under the same `240_000 ms` deadline. (See Approval Question 2
     below for the minimal-diff alternative.)
4. **Replace attempt-burning `deferredObservation` ticks with bounded wall-clock
   cadence.**
   - In `clusterReady()` (`test/distributed/harness/real-product-lagrange-observations.js`),
     remove synthetic `deferredObservation: true` return ticks.
   - When `/api/admin/cluster/facts` reports `underReplicatedPartitionCount > 0`
     (and not yet due for a full system-table refresh), sleep once for the
     explicit bounded cadence interval (e.g. `4000 ms`, clamped to
     `deadlineAtMs - clock()` and abortable via `signal`) rather than waking
     every `1000 ms` to run 3 redundant SSH `docker inspect` calls and return a
     no-op tick.
   - Retain `assertWatchedRolesRunning()` on every real observation poll so
     crashed containers still fail fast with full container-exit diagnostics.
5. **Uniform stage and cumulative formation diagnostics across all arms.**
   - Record the following fields consistently on both ready outcomes and
     `readiness_exhausted` diagnostics across Lagrange, TiDB, and PostgreSQL:
     - `stageElapsedMs`
     - `formationElapsedMs`
     - `formationDeadlineMs`
     - `formationRemainingMs`
     - `completedAttempts`, `deniedAttempts`, `readyAttempts`,
       `productProbeFailureAttempts`, `observerInfraAttempts`
     - `deadlineExpired`, `aborted`, `observerInfrastructure`
6. **Clean provenance separation (R09, R21).**
   - Leave `bench-gcp-043-scenario-b-20261203` untouched in
     `data/tidb-comparison/raw-observations.ndjson`.
   - Record the supersession date (`2026-12-04` or approval date) in the
     comment header of `DEFAULT_READINESS` in
     `test/distributed/harness/real-product-deployment-contract.js` once
     approved.

### Alternatives Considered and Rejected

- **Alternative B: Raise `attempts` from `120` to `240` or `300`.** Rejected
  because an attempt counter still couples effective formation time to SSH/probe
  RTT, still leaves TiDB on wall-clock while Lagrange/PostgreSQL stay on
  attempt counts, and still wastes 237+ SSH `docker inspect` calls on deferred
  ticks.
- **Alternative C: Raise `formationDeadlineMs` above `240_000 ms`.** Rejected
  because widening the total wall-clock allowance would weaken the 2026-11-17
  formation ceiling before product-side formation acceleration is measured.
  Keeping `formationDeadlineMs: 240_000` preserves the exact 4-minute ceiling
  while removing substrate-speed distortion.

## 5. Implemented Scope (2026-12-04 12:02 CET Explicit Owner Authorization)

Production / contract owners updated under explicit owner authorization (all
superseded production paths removed; zero dual execution paths):

1. `test/distributed/harness/real-product-deployment-contract.js`
   - Updated `DEFAULT_READINESS` to record the explicit 2026-12-04 12:02 CET
     owner supersession of the 2026-11-17 per-stage 120-attempt cap
     (`attempts: null`, `stablePolls: 3`, `formationDeadlineMs: 240_000`,
     `timeoutMs: 240_000`).
2. `test/distributed/harness/real-product-readiness.js`
   - Made `pollReadiness` purely wall-clock bounded when `attempts` is `null`,
     failing closed if neither a finite deadline nor positive `attempts` is
     supplied; added bounded `nextPollDelayMs` sleep clamping; removed
     `deferredObservation` attempt-burning semantics; aligned wall-clock
     `observerInfrastructure` reachability; emitted uniform `stageElapsedMs`,
     `formationElapsedMs`, `formationDeadlineMs`, and `formationRemainingMs` on
     both `pollReadiness` and `typedReadiness`.
3. `test/distributed/harness/real-product-lagrange-observations.js`
   - Replaced `deferredObservation` stride ticks in `clusterReady()` with
     bounded, abortable wall-clock cadence (`nextPollDelayMs`) and periodic SQL
     refresh so wait intervals do not execute redundant 3x/sec SSH
     `docker inspect` calls.
4. `test/distributed/harness/real-product-deployer-lagrange.js`
   - Propagated `formationStartedAtMs` / `formationDeadlineMs` through `ctx`,
     `observePlacement`, and `awaitReady`, and removed `ROUTABLE_ATTEMPTS = 900`
     in favor of wall-clock `DEFAULT_LAGRANGE_ROUTABLE_DEADLINE_MS`.
5. `test/distributed/harness/real-product-deployer-tidb.js` and
   `test/distributed/harness/tidb-reference-lifecycle.js`
   - Enforced `stablePolls: 3` on final TiDB SQL readiness (initial formation
     and `awaitReady`), unified the 240,000 ms wall-clock timeout, and emitted
     matching `stageElapsedMs` / `formationElapsedMs` / `formationDeadlineMs` /
     `formationRemainingMs` diagnostics.
6. `test/distributed/harness/real-product-deployer-postgres.js`,
   `test/distributed/harness/scenario-b-cluster-deployers.js`, and
   `test/distributed/harness/comparative-benchmark-campaign-manifest.js`
   - Enforced `stablePolls: 3` on final cluster readiness across PostgreSQL
     (single-primary and sync HA) and Scenario B cluster deployers, removed
     synthetic `attempts` from `researchReadinessBudget`, and forwarded uniform
     formation timing fields.

Verification and regression test files updated/added:

1. `test/distributed/harness/__tests__/real-product-readiness-wall-clock-contract.test.js`
   - New dedicated suite covering fail-closed unbounded refusal, substrate-speed
     invariance (50 ms vs 2,000 ms probe RTT over the 240,000 ms window),
     Lagrange 4 s cadence without deferred SSH bursts, wall-clock
     `observerInfrastructure` attribution, and `stablePolls: 3` symmetry across
     TiDB and PostgreSQL (single-primary and sync HA).
2. `test/distributed/harness/__tests__/real-product-cluster-deployer-readiness.test.js`,
   `test/distributed/harness/__tests__/real-product-remote-shell-and-attribution.test.js`,
   `test/distributed/harness/__tests__/readiness-summary-and-history-accounting.test.js`,
   `test/distributed/harness/__tests__/oltp-research-substrate-ladder-stage2.test.js`,
   and `test/distributed/harness/__tests__/oltp-research-substrate-ladder-witnesses.js`
   - Updated contract assertions from the superseded 2026-11-17 120-attempt /
     deferred-tick model to the owner-approved 240,000 ms wall-clock and
     cadence contract.

## 6. Explicit Owner Authorization Record (2026-12-04 12:02 CET)

Explicit authorization granted by repository owner Peter Svensson on
2026-12-04 at 12:02 CET under `docs/steering/rules.md` R09 (replacing the
earlier inferred attribution):

1. **Supersede per-stage `attempts: 120` with shared wall-clock
   `formationDeadlineMs: 240_000`:** Explicitly authorized. Removed the
   independent `attempts: 120` cutoff for time-bounded readiness stages while
   keeping `formationDeadlineMs: 240_000` (and
   `DEFAULT_LAGRANGE_ROUTABLE_DEADLINE_MS: 900_000`) unchanged as an acceptance
   ceiling (not a performance target).
2. **`stablePolls: 3` symmetry across arms:** Explicitly authorized. Applies
   `stablePolls: 3` uniformly to the final cluster readiness stage across
   Lagrange, TiDB + TiKV, PostgreSQL, and Scenario B cluster deployers.
3. **Remove superseded `deferredObservation` stride-tick production logic:**
   Explicitly authorized. Removed `deferredObservation` attempt-burning ticks
   and their redundant 3x/sec SSH `docker inspect` calls in `clusterReady()` in
   favor of a single bounded, abortable `nextPollDelayMs` cadence (zero dual
   execution paths).
4. **Correctness predicates, bounded operations, and historical custody:**
   Unchanged correctness predicates across all arms; fail-closed validation on
   all poll intervals and unbounded readiness calls; zero rewriting of
   historical benchmark results or receipts (`bench-gcp-043-scenario-b-20261203`
   preserved verbatim in `data/tidb-comparison/raw-observations.ndjson`).
