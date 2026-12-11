# Transition Record: controller-heavy-admission-and-thermal-guard

- Quest: `controller-heavy-admission-and-thermal-guard` (`class: fix`)
- Base commit: `7884d6d369d26e499315f06cc01f2b2ced31e9e3`
- Scope: Controller heavy-job mutual exclusion, fail-closed load and thermal admission, dual-NVMe hysteresis with live 5s watchdog, and wiring across `scripts/checks/run-static-audits.js`, `scripts/publish-head.js`, `scripts/solve/guards.js`, `scripts/solve/commands.js`, and `scripts/test-execution-retention.js`.
- Exclusions: Remote lab worker scheduling (`scripts/lab/probe.js` remote execution), production runtime under `src/`, and GitHub workflow files under `.github/workflows/`.

## 1. Producer and Consumer Symbols

### Producers (Single Authoritative Owners)
- `scripts/lab/controller-reservation.js`:
  - `CONTROLLER_RESERVATION_KIND` (`PUBLICATION`, `BENCHMARK`, `LANDING`, `STATIC_AUDITS`, `LOCAL_TESTS`)
  - `CONTROLLER_RESERVATION_OUTCOME` (`CLEAR`, `REFUSED`)
  - `CONTROLLER_WINDOW_TOKEN_ENV`, `CONTROLLER_RESERVATION_REFUSAL`, `CONTROLLER_RESERVATION_REFUSAL_EXIT`
  - `acquireExclusiveControllerLease(options)` / `acquireExclusiveControllerLeaseAsync(options)`
  - `acquireControllerReservation(options)` (retained for non-exclusive callers/tests; heavy-job owners consume the exclusive API)
  - `activeForeignReservation(options)`, `waitForControllerReservationClear(options)`, `waitForControllerReservationClearAsync(options)`
  - `formatReservationOutcome(result)`, `formatReservationReason(reservation)`, `resolveReservationDir(options)`
- `scripts/checks/wait-for-load-headroom.js`:
  - `LOAD_HEADROOM_OUTCOME` (`CLEAR`, `RESERVATION_REFUSED`, `THERMAL_REFUSED`, `LOAD_TIMEOUT`, `SKIPPED`)
  - `defaultLoadThreshold(cpuCount)`, `waitForLoadHeadroomSync(options)`
- `scripts/checks/wait-for-thermal-headroom.js`:
  - `THERMAL_THRESHOLDS` (`CPU_HOLD_C: 75`, `CPU_RESUME_C: 68`, `CPU_ABORT_C: 85`, `NVME_COMPOSITE_HOLD_C: 65`, `NVME_COMPOSITE_RESUME_C: 57`, `NVME_COMPOSITE_ABORT_C: 72`, `NVME_AUX_HOLD_C: 76`, `NVME_AUX_RESUME_C: 71`, `NVME_AUX_ABORT_C: 82`)
  - `HEADROOM`, `THERMAL_STATE`, `THERMAL_SOURCE`, `THERMAL_REFUSAL`, `THERMAL_REFUSAL_EXIT`, `THERMAL_REFUSAL_LINE`, `THERMAL_SKIP_ENV`
  - `readThermalHeadroom({sensors, sysRoot, preferSysfs})`, `isThermalCooled(reading)`, `isThermalCriticalAbort(reading)`, `criticalAbortReason(reading)`
  - `waitForThermalHeadroom(options)`, `waitForThermalHeadroomAsync(options)`, `formatThermalOutcome(result)`
- `scripts/checks/thermal-watchdog.js`:
  - `WATCHDOG_STATE` (`READY`, `HOLD`, `ABORTED`, `STOPPED`)
  - `WATCHDOG_ABORT_REASON` (`CRITICAL_TEMPERATURE`, `MAX_HOLD_EXCEEDED`)
  - `startThermalWatchdog(options)`, `resolveThermalConcurrency({reading, defaultMax, measuredMax})`, `terminateChildProcessGroup(child, options)`, `runSupervisedSync(command, args, spawnOptions, watchdogOptions)`

### Consumers
- `scripts/solve/guards.js`: `canonicalImportGraphProblem` consumes `waitForLoadHeadroomSync` and `LOAD_HEADROOM_OUTCOME`, refusing immediately on `RESERVATION_REFUSED` or `THERMAL_REFUSED` without spawning the import-graph verifier.
- `scripts/solve/commands.js`: `stageCandidate` acquires `acquireExclusiveControllerLease` (`LANDING`) and checks `waitForThermalHeadroom`, propagates `lease.env` into `refreshIntegrationMetadata`, `canonicalImportGraphProblem`, and `preCommitProblem`, and releases in `finally`.
- `scripts/test-execution-retention.js`: `controllerIsLoaded` consumes `waitForLoad` and `LOAD_HEADROOM_OUTCOME`, returning `true` on `RESERVATION_REFUSED`, `THERMAL_REFUSED`, or high load.
- `scripts/checks/run-static-audits.js`: `runStaticAudits` / `main` acquires `acquireExclusiveControllerLeaseAsync` (`STATIC_AUDITS`), checks `waitForThermalHeadroomAsync`, bounds worker concurrency via `resolveThermalConcurrency`, gates task dequeue via `startThermalWatchdog`, propagates `lease.env`, kills active child process groups on thermal abort, and exits `75` on admission or thermal refusal.
- `scripts/publish-head.js`: `publishExactHead` acquires `acquireExclusiveControllerLease` (`PUBLICATION`), verifies thermal headroom, executes `.githooks/pre-push` under live 5s thermal supervision via `runSupervisedSync` when using real `spawnSync`, propagates `lease.env`, and exits `75` on admission or thermal refusal.
- `scripts/checks/change-selection-constants.js` and `test/shards/impact-contracts.json`: register `scripts/checks/thermal-watchdog.js` in `PROOF_MACHINERY_RULES` (`test-runner`) and bind all owners and witness tests under contract `controller-heavy-admission-and-thermal-guard`.

## 2. Owner-Defined Shapes

- Exclusive lease acquisition result (`controller-reservation.js`):
  - Acquired or inherited: `{outcome: 'reservation-clear', inherited: boolean, token: string, env: {LAGRANGE_CONTROLLER_WINDOW_TOKEN: string}, leasePath: string|null, lockPath: string|null, record: LeaseRecord, waitedMs: number, reservation: null, reason: string, release: Function}`
  - Refused: `{outcome: 'reservation-refused', inherited: false, token: null, env: {}, leasePath: null, lockPath: null, record: null, waitedMs: number, reservation: LeaseRecord, reason: string, release: Function}`
- Load headroom result (`wait-for-load-headroom.js`):
  - `{outcome: LOAD_HEADROOM_OUTCOME.*, reserved: boolean, reservation: LeaseRecord|null, thermal: ThermalWaitResult|null, waitedMs: number, load: number|null, skipped: boolean}`
- Thermal reading (`wait-for-thermal-headroom.js`):
  - `{state: THERMAL_STATE.*, cpuCelsius: number|null, cpuSource: string, nvmeCompositeCelsius: number|null, nvmeCompositeSource: string, nvmeCelsius: number|null, nvmeSource: string, reason: string}`
- Thermal watchdog handle (`thermal-watchdog.js`):
  - `{stop: Function, state: Function, lastReading: Function, pollOnce: Function, waitUntilReady: Function}`

## 3. Identity and Generation

- Controller heavy-job ownership identity is the cryptographic random hex `token` (12 random bytes = 24 hex chars) paired with host PID incarnation `{pid, pidStartTime, pidNamespace, createdAt}` inspected via `scripts/solve/landing-lock.js` (`inspectPidIdentity`, `isLockStale`).
- Recycled PIDs, dead PIDs, mismatched PID namespaces, kernel threads, and corrupt records fail `isLockStale` and are reaped automatically without blocking live contenders.
- Re-entrancy is bound strictly to `env[LAGRANGE_CONTROLLER_WINDOW_TOKEN]` matching an active, non-stale lease record currently on disk in `leaseDir`. A stale, dead, or unknown token never grants re-entrancy.
- Release of `exclusive.lock` checks that the lockfile's recorded `token` matches the releasing holder's `token`, preventing an older handle from ever unlinking a successor holder's lock.

## 4. Ordering

- Exclusive admission ordering:
  1. Validate `kind` and `purpose`.
  2. Check re-entrant live lease match for `env[LAGRANGE_CONTROLLER_WINDOW_TOKEN]`.
  3. Check active foreign reservations and attempt atomic `fs.openSync(exclusive.lock, 'wx')` creation.
  4. If created, double-check foreign `.json` leases, then atomically write `pid-<pid>-<token>.json` via temp file + rename so all existing readers observe the holder immediately.
  5. If contended, reap stale/dead locks via `isLockStale`; wait boundedly up to `maxWaitMs`; if still held, emit canonical `controller-reservation-active` refusal and return `REFUSED`.
- Load-gate ordering (`waitForLoadHeadroomSync`):
  1. Always wait/check foreign controller reservations first (never bypassed by `LAGRANGE_SKIP_LOAD_GATE=1`). If held past `maxWaitMs`, emit canonical `controller-reservation-active` refusal and return `RESERVATION_REFUSED`.
  2. Always check thermal headroom (`checkThermal`). If `HEADROOM.EXHAUSTED`, emit thermal refusal and return `THERMAL_REFUSED`.
  3. Only then honor `LAGRANGE_SKIP_LOAD_GATE=1` (returning `SKIPPED`), or poll 1-minute CPU load average while continuing to fail closed on newly arriving foreign reservations or thermal exhaustion.
- Thermal hysteresis ordering (`wait-for-thermal-headroom.js` and `thermal-watchdog.js`):
  - Initial `OK` proceeds immediately.
  - Entering `HOLD` (CPU >= 75C OR NVMe Composite >= 65C OR NVMe Sensor 2 >= 76C) requires cooling strictly to or below ALL resume thresholds (CPU <= 68C AND NVMe Composite <= 57C AND NVMe Sensor 2 <= 71C) before returning to `OK`/`READY`.
  - Critical abort (CPU >= 85C OR NVMe Composite >= 72C OR NVMe Sensor 2 >= 82C) or sustained hold exceeding `maxHoldMs` triggers immediate `onAbort` and child process group termination.

## 5. Absent Versus Unavailable

- No silent fallbacks or permissive defaults exist anywhere in this transition:
  - Deleted the reservation timeout-fallback (`controller still reserved ... - running the verify anyway`) from `wait-for-load-headroom.js`.
  - Contended exclusive lease exhaustion returns explicit `CONTROLLER_RESERVATION_OUTCOME.REFUSED` (exit `75`), never steals or runs concurrently.
  - Missing hardware sensors (e.g., hosted CI runners or WSL2 without `/sys/class/hwmon` / `sensors`) remain explicit typed `THERMAL_STATE.UNMEASURABLE` / `HEADROOM.UNMEASURABLE` (never silently coerced to 0C), allowing unmeasurable CI environments to proceed while keeping full concurrency defaults.
  - Malformed CLI wait-budget env overrides throw explicit errors rather than substituting silent defaults.

## 6. Durable Commit Point

- Exclusive controller admission becomes authoritative at the atomic POSIX `O_CREAT | O_EXCL` (`fs.openSync(exclusive.lock, 'wx')`) creation in `${LAB_LOCK_DIR:-$HOME/.lab}/controller-reservations/exclusive.lock`, followed immediately by atomic rename of `pid-<pid>-<token>.json`.
- A 0-byte `exclusive.lock` younger than the transient write grace window (`EMPTY_LOCK_GRACE_MS`) is treated as an in-flight acquisition and never prematurely unlinked by a racing contender.

## 7. Retained Obligations

- Every acquired exclusive lease is registered in `activeLeases` with shared `exit`, `SIGINT`, `SIGTERM`, and `SIGHUP` handlers (unless `registerSignalHandlers: false`), guaranteeing release of both the PID-scoped `.json` lease and token-matched `exclusive.lock`.
- Every `stageCandidate`, `publishExactHead`, and `runStaticAudits` caller releases its lease and stops its watchdog in `finally` (never calling `process.exit` directly inside `try` before `finally` runs).
- Child audit tasks in `run-static-audits.js` and the supervised `.githooks/pre-push` process in `publish-head.js` run in detached POSIX process groups so thermal aborts terminate the entire child tree cleanly without leaving orphaned background load.
- If a holder dies via `SIGKILL`, `isLockStale` reaps both its `exclusive.lock` and PID-scoped `.json` lease on the next reader or contender check.

## 8. Canonical Wake and Cleanup

- Watchdog waits (`waitUntilReady`) are resolved event-driven on the next `pollOnce` that observes `isThermalCooled(reading)`, on `onAbort`, on `stop()`, or via an optional `AbortSignal` (removing the abort listener on settle).
- The watchdog interval timer calls `.unref()` when idle (`waiters === 0`) so an unawaited watchdog never prevents process exit, and dynamically calls `.ref()` while any caller awaits `waitUntilReady()` (`waiters > 0`) so a process paused in `HOLD` with zero active child processes stays alive until cooling or `maxHoldMs` abort. The termination grace timer in `terminateChildProcessGroup` stays ref'd until child `exit`/`close` or `SIGKILL` escalation so forced termination is never abandoned on event-loop drain.
- Cancelling a wait (`stop()` or `AbortSignal`) wakes waiters without killing already-completed tasks; thermal abort transitions to `ABORTED`, terminates all active child process groups (`SIGTERM` -> `graceMs` -> `SIGKILL`), awaits termination, stops the watchdog, releases the controller lease, and exits with code `75`.
