# Transition Record: publish-stage-thermal-concurrency-cap

- Quest: `publish-stage-thermal-concurrency-cap` (`class: fix`)
- Base commit: `46ae8813b1a54ca526e485c812031233f7c8cc95`
- Scope: Close the three remaining publish-pipeline thermal and concurrency gaps on measured hosts across `scripts/model-tlc.js`, `scripts/checks/acceptance-proof-manifest-runner.js`, and `scripts/publish-head.js`, plus unit witnesses and impact contract registration in `test/shards/impact-contracts.json`.
- Exclusions: Remote lab worker placement overrides (`scripts/lab/probe.js`), test-runner lane execution (`scripts/run-classified-test-files.js`), production runtime under `src/`, and GitHub workflow files under `.github/workflows/`.

## 1. Producer and Consumer Symbols

### Producers (Existing Single Authoritative Owners)
- `scripts/checks/wait-for-thermal-headroom.js`:
  - `HEADROOM` (`OK`, `UNMEASURABLE`, `EXHAUSTED`, `SKIPPED`)
  - `THERMAL_STATE` (`OK`, `HOLD`, `UNMEASURABLE`, `SKIPPED`)
  - `THERMAL_SKIP_ENV` (`LAGRANGE_SKIP_THERMAL_GATE`)
  - `THERMAL_REFUSAL_EXIT` (`75`)
  - `readThermalHeadroom({sensors, sysRoot, preferSysfs})`
  - `waitForThermalHeadroom(options)`
  - `waitForThermalHeadroomAsync(options)`
  - `formatThermalOutcome(result)`
- `scripts/checks/thermal-watchdog.js`:
  - `resolveThermalConcurrency({reading, defaultMax, measuredMax})`
- `scripts/checks/test-resource-classification-constants.js`:
  - `LANE_JOBS_CAP_ENV` (`LAGRANGE_LANE_JOBS_CAP`)

### Consumers (Modified in This Quest)
- `scripts/model-tlc.js`:
  - Exports `tlcWorkerCount(configCount, {env, reading, availableParallelism})` and `runSelectedTlcConfigs(selectedConfigs, {env, reading, waitForThermal, runConfig, cleanTrace, log})` alongside existing exports `selectTlcConfigs`, `tlcArguments`, and `renderTlcReport`.
  - Consumes `resolveThermalConcurrency`, `readThermalHeadroom({preferSysfs: true})`, `waitForThermalHeadroomAsync`, `HEADROOM`, `THERMAL_STATE`, `THERMAL_SKIP_ENV`, `THERMAL_REFUSAL_EXIT`, and `formatThermalOutcome`.
  - Caps measured hosts to `SERIAL_TLC_WORKERS` (`1`) concurrent TLC JVM while preserving `MAX_PARALLEL_TLC_WORKERS` (`4`) on unmeasurable CI or when `LAGRANGE_SKIP_THERMAL_GATE` is set, and awaits `waitForThermalHeadroomAsync` before every TLC config execution.
- `scripts/checks/acceptance-proof-manifest-runner.js`:
  - `runAcceptanceManifest(options)` consumes `waitForThermalHeadroom`, `readThermalHeadroom({preferSysfs: true})`, `HEADROOM`, `THERMAL_REFUSAL_EXIT`, and `formatThermalOutcome`.
  - Accepts optional `options.waitForThermal`; defaults to `defaultWaitForThermal` whenever `options.execute` is omitted (all production runs) and `null` when a unit test supplies a custom `options.execute` without `options.waitForThermal`.
  - Gates thermal headroom before every command in the manifest and stops fail-closed on `HEADROOM.EXHAUSTED`.
- `scripts/publish-head.js`:
  - Consumes `LANE_JOBS_CAP_ENV` from `scripts/checks/test-resource-classification-constants.js` and `resolveThermalConcurrency` from `scripts/checks/thermal-watchdog.js`.
  - `publishExactHead` forwards `thermal.reading` from its pre-gate `waitForThermalHeadroom` call to `gateExactHead(run, root, worktree, head, remoteBefore, args, reservation.env, thermal.reading)`.
  - `gateExactHead` sets `gateEnv[LANE_JOBS_CAP_ENV] = String(laneCap)` (`'2'`) only when `gateEnv[LANE_JOBS_CAP_ENV] === undefined` and `resolveThermalConcurrency({reading: thermalReading, defaultMax: 4, measuredMax: 2}) < 4`.
- `test/shards/impact-contracts.json`:
  - Registers `scripts/model-tlc.js` and `scripts/checks/acceptance-proof-manifest-runner.js` under `contracts["controller-heavy-admission-and-thermal-guard"].owners` and `coupledPairs["controller-heavy-admission-and-thermal-guard"].endpoints[1].owners`, with `test/scripts/model-tlc-mode-selection.test.js` and `test/scripts/acceptance-proof-manifest-runner.test.js` added to `tests` and `witnessTests`.

## 2. Owner-Defined Shapes

- Thermal reading and wait outcome remain solely owned by `scripts/checks/wait-for-thermal-headroom.js`:
  - Reading: `{state: THERMAL_STATE.*, cpuCelsius: number|null, cpuSource: string, nvmeCompositeCelsius: number|null, nvmeCompositeSource: string, nvmeCelsius: number|null, nvmeSource: string, reason: string}`
  - Wait outcome: `{outcome: HEADROOM.*, reading: Object, attempts: number, poll: number}`
- `scripts/model-tlc.js` thermal refusal error shape:
  - `Error` with `message = formatThermalOutcome(thermal)` and `exitCode = THERMAL_REFUSAL_EXIT` (`75`).
- `scripts/checks/acceptance-proof-manifest-runner.js` thermal refusal command record shape (`thermalRefusedCommand`):
  - `{id: string, status: 'FAIL', executable: string, argv: string[], timeoutMs: number, exitCode: 75, signal: null, startedAt: string, finishedAt: string, reasons: [formatThermalOutcome(thermalResult)], artifactBeforeIdentity: null, artifactIdentity: null}`.
- `scripts/publish-head.js` lane-cap environment contract:
  - `gateEnv[LANE_JOBS_CAP_ENV]` is `'2'` (positive integer string matching `LANE_JOBS_CAP_PATTERN` in `scripts/run-classified-test-files.js`) when measured and caller-unset; preserved verbatim when set by caller; omitted (`undefined`) when unmeasurable or skipped.

## 3. Identity and Generation

- No new durable identity or lease generation is introduced. Each publish gate continues to execute under the controller exclusive reservation token (`LAGRANGE_CONTROLLER_WINDOW_TOKEN`) owned by `scripts/lab/controller-reservation.js`.
- `LAGRANGE_LANE_JOBS_CAP` is scoped strictly to the controller's local gate environment: `scripts/lab/probe.js` overrides `LAGRANGE_LANE_JOBS_CAP` per remote lab host via `placementLaneCapScriptLines`, and `scripts/run-classified-test-files.js` (`laneEnv`) consumes and deletes `LAGRANGE_LANE_JOBS_CAP` before spawning child test files.

## 4. Ordering

- Publish pipeline stage progression on a measured controller host:
  1. `scripts/publish-head.js` acquires the exclusive `PUBLICATION` lease and completes `waitForThermalHeadroom`.
  2. `gateExactHead` evaluates `resolveThermalConcurrency` against `thermal.reading` and injects `LAGRANGE_LANE_JOBS_CAP='2'` if unset and measured before preparing and launching `.githooks/pre-push` under `runSupervisedSync`.
  3. `scripts/checks/acceptance-proof-manifest-runner.js` validates the manifest, then before every command (`static-analysis-postpush`, `focused-contracts`, `model-contracts`, `owner-debt-report-inputs`, `golden-capability-guard-scenarios`, `change-proof`) runs `waitForThermalHeadroom` with sysfs-first polling and hysteresis cooldown.
  4. On `HEADROOM.EXHAUSTED`, `runAcceptanceManifest` immediately records that command as `FAIL` (`exitCode: 75`, `artifactIdentity: null`), sets `stopped = true`, never spawns that command, and records all remaining commands as `NOT_RUN` without polling further.
  5. During `model-contracts`, `scripts/model-tlc.js` resolves `tlcWorkerCount` (1 JVM on measured hosts, up to 4 on unmeasurable/skipped hosts) and awaits `waitForThermalHeadroomAsync` before every TLC config invocation, throwing with `exitCode = 75` before spawning Java if `HEADROOM.EXHAUSTED`.

## 5. Absent Versus Unavailable

- Missing host sensors remain typed `THERMAL_STATE.UNMEASURABLE` / `HEADROOM.UNMEASURABLE` (never coerced to a temperature):
  - `tlcWorkerCount` keeps full `Math.min(availableParallelism, 4, configCount)` parallelism on unmeasurable CI runners and when `LAGRANGE_SKIP_THERMAL_GATE=1`.
  - `gateExactHead` omits `LAGRANGE_LANE_JOBS_CAP` on unmeasurable or skipped hosts.
- When measured thermal headroom is exhausted (`HEADROOM.EXHAUSTED`), all three consumers fail closed with `THERMAL_REFUSAL_EXIT` (`75`) and `formatThermalOutcome(result)` without spawning the gated command or JVM.
- An explicit caller `LAGRANGE_LANE_JOBS_CAP` (including invalid values) is never overwritten by `publish-head.js`, preserving fail-closed validation in `scripts/run-classified-test-files.js`.

## 6. Durable Commit Point

- No durable state store mutation is added by this Quest. Acceptance reports are written by `writeAcceptanceReport` only after `runAcceptanceManifest` returns, preserving the exact `FAIL` (`exitCode: 75`) and `NOT_RUN` command records for diagnosis.

## 7. Retained Obligations

- Refusing a manifest command before execution skips `execute` and leaves `artifactIdentity: null`; both `renderRunSummary` (`scripts/run-project-hardening-acceptance.js`) and `retainGateDiagnostics` (`scripts/publish-head.js`) handle null `artifactIdentity` cleanly without throwing.
- Refusing a TLC config before `runTlc` spawns no Java child process and writes no partial `*.model.report.json` or `architecture/contracts/evidence/` file because report writes occur only after `runSelectedTlcConfigs` completes.
- `scripts/publish-head.js` releases its exclusive controller reservation and cleans up its temporary gate worktree in `finally` on all outcomes including exit-75 thermal refusal.

## 8. Canonical Wake and Cleanup

- Both `waitForThermalHeadroom` (synchronous bounded poll in `acceptance-proof-manifest-runner.js`) and `waitForThermalHeadroomAsync` (asynchronous bounded poll in `model-tlc.js`) wake only when all measured thermal sensors cool within the hysteresis resume thresholds owned by `scripts/checks/wait-for-thermal-headroom.js` or when the bounded poll budget exhausts.
- On `HEADROOM.EXHAUSTED`:
  - `scripts/model-tlc.js` rejects `runSelectedTlcConfigs`, prints `err.message` (`thermal: thermal-headroom-exhausted ...`) on stderr in direct CLI mode, and exits cleanly with status `75`.
  - `scripts/checks/acceptance-proof-manifest-runner.js` prints `formatThermalOutcome(result)` on stderr in production mode, marks the refused command `FAIL` (`exitCode: 75`) and remaining commands `NOT_RUN`, and returns `report.passed = false`.
  - `scripts/publish-head.js` inherits `.githooks/pre-push` failure / watchdog exit `75`, retains gate diagnostics, releases the controller lease, and removes the temporary gate worktree.
