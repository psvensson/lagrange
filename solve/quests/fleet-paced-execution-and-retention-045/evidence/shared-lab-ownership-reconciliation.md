---
documentClass: evidence
---

# Shared Lab Ownership Reconciliation and Retained Integration Witnesses (2026-12-13)

This record persists the approved cross-repository ownership boundary between
`psvensson/lagrange`, `psvensson/harnessd`, and `psvensson/lagrange-lab`, the
disposition of `work/core-045-fleet-pacing-20261212` (`ee267b9d6`), and the
original live Harnessd/Lab integration witnesses.

## Ownership Boundary

- **`psvensson/lagrange`**: test selection, verification batching, assertions,
  proof applicability, continuation/retention of admitted evidence
  (`scripts/test-execution-{report,continuation,retention}.js`,
  `scripts/lab/placement-execution-report-relay.js`), and release acceptance.
- **`psvensson/harnessd`**: agent coordination, project association, execution
  request delivery, observation, cancellation control, artifact transport, and
  capability observation refresh (tracked in
  [harnessd#290](https://github.com/psvensson/harnessd/issues/290)).
- **`psvensson/lagrange-lab`**: physical host allocation, effective cgroup
  resource limits (`CPUQuota` including `100%`, `MemoryMax`, `TasksMax`,
  affinity / `stableAllocation`), thermal safety (`<= 80C` ceiling reconciled
  from Lab's `81C` default, proactive pacing, Windows/WSL2 sensor identity and
  freshness), commissioned Node 22 runtime, incremental/cached Git staging
  preserving proof ancestry, process containment, and physical cleanup (routed
  to [lagrange-lab#6043](https://github.com/psvensson/lagrange-lab/issues/6043)).

## Disposition of `work/core-045-fleet-pacing-20261212` (`ee267b9d6`)

- **Preserved, not integrated as a competing scheduler:** The original branch
  `work/core-045-fleet-pacing-20261212` (`ee267b9d6`) remains preserved in Git
  alongside its verbatim 6-machine empirical baseline in
  [`live-6-machine-empirical-report.md`](live-6-machine-empirical-report.md).
  The branch's competing scheduler (`fleet-scheduler.js`) and host policy store
  (`fleet-host-policy.js`) are **not** integrated into `main` so Lagrange never
  maintains a competing permanent physical scheduler or host policy store.
- **Extracted into `main` under Lagrange proof ownership:**
  - Atomic multi-round partial-section folding in
    `scripts/test-execution-retention.js` (`writeFileAtomic` + `continueRetained`
    folding `retained.partial` before removing `sections.ndjson`).
  - Canonical replay deduplication and explicit conflicting-duplicate rejection
    (`EXECUTION_REPORT_CONFLICTING_DUPLICATE`) in
    `scripts/lab/placement-execution-report-relay.js`.
- **Transitional direct-execution safety:** `worker-thermal-supervision-045`
  (`2d6623878`) is integrated as bounded transitional hardening for the existing
  direct execution route while hosts are incrementally commissioned under
  `lagrange-lab#6043`. One invocation retains one physical execution owner (no
  nested placement, double locking, or silent fallback after uncertain execution).

## Retained Original Harnessd/Lab Witnesses

Machine-readable witness record:
[`harnessd-lab-witnesses-5998-6015-6020.json`](harnessd-lab-witnesses-5998-6015-6020.json).

1. **Witness 1 (`#5998`, request `75e0bfbd-57f1-4e6c-83ef-fb7b39e6906b`):**
   Exact-source `dee0bcb70` (tree `d133bdf9a`) batch (`3` tests including native
   `better-sqlite3`, `npm ci` in `14s`) on `adams-gamla` with
   `LAGRANGE_PLACEMENT=local`. Terminal receipt: `OBSERVED_PASS`, `exitCode: 0`,
   `executionScopeClosed: true`, `thermalScopeClosed: true`,
   `containersClosed: true`. Original `witness1-sections.ndjson` (`2,165` bytes,
   `sha256: 3fb97fd41a70a7709e3aac28eed104f30bbc56e79fcd8c23b95c13929d8ac64f`)
   admitted by `executionReportProblems` with `problems: []` (`3/3`, `200`
   assertions, `0` retries).
2. **Witness 2 Part 1 (`#6015`, request `98695a10-3b18-4467-8096-2b63ae4dd036`,
   cancel `#6016` control `9628a9c7-1429-493c-acac-6d0b7d871e45`):** 35-file
   query batch cancelled mid-flight via Harnessd `work cancel`. Terminal
   receipt preserved faithfully as `OBSERVED_FAIL` / `reason: CANCELLED` /
   `workerExitCode: -15` (`executionScopeClosed: true`,
   `thermalScopeClosed: true`, `containersClosed: true`) - never rewritten as a
   pass. Lab captured `6,900` bytes of original partial
   `witness2-sections.ndjson`
   (`sha256: b08971742604787ae26e06db17f9bff4f05b3cb1480fd291c635659df3b98f75`),
   from which Lagrange `continuationPlan` retained `13` passed files and
   selected `22` interrupted outstanding obligations (`outcome: continue`,
   `0` failed).
3. **Witness 2 Part 2 (`#6020`, request `e2b48b62-c4f9-4a6a-8908-3f0732a57f70`):**
   Executed only the `22` outstanding files (`OBSERVED_PASS`, `exitCode: 0`,
   `executionScopeClosed: true`, `11,051` bytes,
   `sha256: 282e3079c57a2843e8928879c1a0927f4b1ef3ea1fdabaa9180fa79b935dddb6`).
   Composed via `continuedReportInput` and admitted by `executionReportProblems`
   with `problems: []`, `35/35` executed, `1,720` assertions, and
   `repeatedFiles: []`.
