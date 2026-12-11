/**
 * Receiver-side phase timings of Call Cell shard and reduce invocations
 * (quest scenario-b-warm-path-phase-telemetry): how long the executing node
 * spends admitting the dispatch (target assertion, health check, fences),
 * reading the shard input batch, and inside the runtime invoke, plus the
 * worker CPU the runtime reports for the export.
 *
 * Telemetry is a hint: the recorder reads the telemetry clock and writes one
 * bounded record into the composed CallCellTelemetryStore; nothing that
 * decides, routes, retries or persists reads it. Each export keeps fixed
 * counters and fixed-size histograms, so memory never grows with traffic.
 */

import {
  createTelemetryPhaseSection,
  readTelemetryClockMs,
  recordTelemetryPhaseDurations,
  snapshotTelemetryPhaseSection,
} from './telemetry-histogram.js';

const RUN_EXPORT = 'run';
const REDUCE_EXPORT = 'reduce';
const MICROSECONDS_PER_MS = 1000;

const CALL_CELL_RECEIVER_EXPORTS = Object.freeze([RUN_EXPORT, REDUCE_EXPORT]);

const CALL_CELL_RECEIVER_COUNTER_FIELDS = Object.freeze([
  'total',
  'succeeded',
  'failed',
]);

// admissionMs: handler entry to admitted (includes healthMs);
// inputReadMs: the shard input batch read (0 when the batch rode the message);
// invokeMs: ServiceRuntimeLifecycle.invoke, including any wait for a slot;
// totalMs: handler entry to handler exit; workerCpuMs: the worker's reported
// CPU delta for the export.
const CALL_CELL_RECEIVER_HISTOGRAM_FIELDS = Object.freeze([
  'admissionMs',
  'healthMs',
  'inputReadMs',
  'invokeMs',
  'totalMs',
  'workerCpuMs',
]);

const CALL_CELL_RECEIVER_PHASE = Object.freeze({
  ADMITTED: 'admittedAtMs',
  HEALTH_ENDED: 'healthEndedAtMs',
  HEALTH_STARTED: 'healthStartedAtMs',
  INPUT_READ: 'inputReadAtMs',
  INVOKED: 'invokedAtMs',
});

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function createCallCellReceiverPhaseState() {
  const state = {};
  for (const exportName of CALL_CELL_RECEIVER_EXPORTS) {
    state[exportName] = createTelemetryPhaseSection(
      CALL_CELL_RECEIVER_COUNTER_FIELDS, CALL_CELL_RECEIVER_HISTOGRAM_FIELDS,
    );
  }
  return state;
}

function recordCallCellReceiverPhasesIntoState(state, record) {
  if (!isPlainRecord(record) || !Object.hasOwn(state, record.exportName)) return;
  const section = state[record.exportName];
  section.total += 1;
  if (record.succeeded === true) {
    section.succeeded += 1;
  } else {
    section.failed += 1;
  }
  recordTelemetryPhaseDurations(section, CALL_CELL_RECEIVER_HISTOGRAM_FIELDS, record);
}

function snapshotCallCellReceiverPhases(state) {
  const snapshot = {};
  for (const exportName of CALL_CELL_RECEIVER_EXPORTS) {
    snapshot[exportName] = snapshotTelemetryPhaseSection(
      state[exportName],
      CALL_CELL_RECEIVER_COUNTER_FIELDS,
      CALL_CELL_RECEIVER_HISTOGRAM_FIELDS,
    );
  }
  return snapshot;
}

const UNSET_MS = -1;

const ZERO_MS = 0;

function elapsedBetween(fromMs, toMs) {
  return fromMs >= 0 && toMs >= 0 ? toMs - fromMs : null;
}

function workerCpuMsOf(cpuUs) {
  return cpuUs >= 0 && Number.isFinite(cpuUs) ? cpuUs / MICROSECONDS_PER_MS : null;
}

const NOOP_RECEIVER_PHASE_RECORDER = Object.freeze({
  fail() {},
  finish() {},
  fusedReduceWorkerCpuSink() {
    return undefined;
  },
  mark() {},
  markFusedReduceInvoked() {},
  markRunCompletedForFusedReduce() {},
  startFusedReduce() {},
  workerCpuSink() {
    return undefined;
  },
});

class CallCellReceiverPhaseRecorder {
  #exportName;
  #failed = false;
  #fusedReduceFailed = false;
  #fusedReduceInvokedAtMs = UNSET_MS;
  #fusedReduceStartedAtMs = UNSET_MS;
  #fusedReduceWorkerCpuUs = UNSET_MS;
  #marks = {
    admittedAtMs: UNSET_MS,
    healthEndedAtMs: UNSET_MS,
    healthStartedAtMs: UNSET_MS,
    inputReadAtMs: UNSET_MS,
    invokedAtMs: UNSET_MS,
  };
  #runCompletedAtMs = UNSET_MS;
  #startedAtMs;
  #store;
  #workerCpuUs = UNSET_MS;

  constructor(store, exportName) {
    this.#exportName = exportName;
    this.#startedAtMs = readTelemetryClockMs();
    this.#store = store;
  }

  mark(phase) {
    if (phase === CALL_CELL_RECEIVER_PHASE.INVOKED && this.#runCompletedAtMs >= 0) {
      if (this.#fusedReduceStartedAtMs >= 0 && this.#fusedReduceInvokedAtMs < 0) {
        this.#fusedReduceInvokedAtMs = readTelemetryClockMs();
      }
      return;
    }
    this.#marks[phase] = readTelemetryClockMs();
  }

  markRunCompletedForFusedReduce() {
    const now = readTelemetryClockMs();
    this.#runCompletedAtMs = now;
    this.#marks.invokedAtMs = now;
  }

  startFusedReduce() {
    this.#fusedReduceStartedAtMs = readTelemetryClockMs();
  }

  markFusedReduceInvoked() {
    this.#fusedReduceInvokedAtMs = readTelemetryClockMs();
  }

  fail() {
    if (this.#fusedReduceStartedAtMs >= 0) {
      this.#fusedReduceFailed = true;
      return;
    }
    this.#failed = true;
  }

  workerCpuSink() {
    return (cpuDeltaUs) => {
      this.#workerCpuUs = cpuDeltaUs;
    };
  }

  fusedReduceWorkerCpuSink() {
    return (cpuDeltaUs) => {
      this.#fusedReduceWorkerCpuUs = cpuDeltaUs;
    };
  }

  finish() {
    const m = this.#marks;
    const finishedAtMs = readTelemetryClockMs();
    const runEndedAtMs = this.#runCompletedAtMs >= 0 && !this.#failed ?
      this.#runCompletedAtMs :
      finishedAtMs;
    this.#store.recordReceiverPhases({
      admissionMs: elapsedBetween(this.#startedAtMs, m.admittedAtMs),
      exportName: this.#exportName,
      healthMs: elapsedBetween(m.healthStartedAtMs, m.healthEndedAtMs),
      inputReadMs: elapsedBetween(m.admittedAtMs, m.inputReadAtMs),
      invokeMs: elapsedBetween(m.inputReadAtMs, m.invokedAtMs),
      succeeded: !this.#failed,
      totalMs: runEndedAtMs - this.#startedAtMs,
      workerCpuMs: workerCpuMsOf(this.#workerCpuUs),
    });
    if (this.#fusedReduceStartedAtMs >= 0) {
      const reduceInvokeEndMs = this.#fusedReduceInvokedAtMs >= 0 ?
        this.#fusedReduceInvokedAtMs :
        finishedAtMs;
      this.#store.recordReceiverPhases({
        admissionMs: ZERO_MS,
        exportName: REDUCE_EXPORT,
        healthMs: ZERO_MS,
        inputReadMs: ZERO_MS,
        invokeMs: elapsedBetween(this.#fusedReduceStartedAtMs, reduceInvokeEndMs),
        succeeded: !this.#fusedReduceFailed,
        totalMs: finishedAtMs - this.#fusedReduceStartedAtMs,
        workerCpuMs: workerCpuMsOf(this.#fusedReduceWorkerCpuUs),
      });
    }
  }
}

/**
 * Start timing one receiver invocation, or return the no-op recorder when no
 * store is composed.
 * @param {Object|null} store - The node's CallCellTelemetryStore.
 * @param {string|undefined} rawExportName - The dispatched export; an absent
 *   export is the run export, as the receiver treats it.
 * @return {Object}
 */
function startCallCellReceiverPhases(store, rawExportName) {
  if (!store) return NOOP_RECEIVER_PHASE_RECORDER;
  const exportName = rawExportName === REDUCE_EXPORT ? REDUCE_EXPORT : RUN_EXPORT;
  return new CallCellReceiverPhaseRecorder(store, exportName);
}

/**
 * @param {Object} phases
 * @param {string} phase - One of CALL_CELL_RECEIVER_PHASE.
 */
function markCallCellReceiverPhase(phases, phase) {
  phases.mark(phase);
}

/** @param {Object} phases */
function markCallCellReceiverFailed(phases) {
  phases.fail();
}

/**
 * The callback the runtime calls with the worker's CPU delta, or undefined
 * when nothing is timed.
 * @param {Object|null} phases
 * @return {Function|undefined}
 */
function callCellReceiverWorkerCpuSink(phases) {
  return phases ? phases.workerCpuSink() : undefined;
}

function callCellReceiverFusedReduceHooks(phases) {
  if (!phases) return Object.freeze({});
  const onWorkerCpuDeltaUs = phases.fusedReduceWorkerCpuSink();
  return Object.freeze({
    onFusedReduceInvoked: () => phases.markFusedReduceInvoked(),
    onFusedReduceStarted: () => phases.startFusedReduce(),
    onRunCompleted: () => phases.markRunCompletedForFusedReduce(),
    ...(onWorkerCpuDeltaUs ? {onWorkerCpuDeltaUs} : {}),
  });
}

/**
 * Write the invocation's one record into the store.
 * @param {Object} phases
 */
function finishCallCellReceiverPhases(phases) {
  phases.finish();
}

export {
  CALL_CELL_RECEIVER_COUNTER_FIELDS,
  CALL_CELL_RECEIVER_EXPORTS,
  CALL_CELL_RECEIVER_HISTOGRAM_FIELDS,
  CALL_CELL_RECEIVER_PHASE,
  callCellReceiverFusedReduceHooks,
  callCellReceiverWorkerCpuSink,
  createCallCellReceiverPhaseState,
  finishCallCellReceiverPhases,
  markCallCellReceiverFailed,
  markCallCellReceiverPhase,
  recordCallCellReceiverPhasesIntoState,
  snapshotCallCellReceiverPhases,
  startCallCellReceiverPhases,
};
