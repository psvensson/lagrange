/**
 * Request Cell invocation-journal timings (quest
 * scenario-b-warm-path-phase-telemetry): the claim INSERT, the driver run,
 * the settlement UPDATE and the whole durable-fence invocation, plus whether
 * the request reached its executing node from a local or a forwarding
 * ingress.
 *
 * Telemetry is a hint: the timing object lives with one in-flight invocation,
 * reads only the telemetry clock, and hands one bounded record to the sink
 * when the invocation settles. Nothing that decides, retries or persists reads
 * it. The store section keeps fixed counters and fixed-size histograms.
 */

import {
  createTelemetryPhaseSection,
  readTelemetryClockMs,
  recordTelemetryPhaseDurations,
  snapshotTelemetryPhaseSection,
} from './telemetry-histogram.js';

const RECORD_KIND = Object.freeze({
  CLAIMED: 'claimed',
  JOINED: 'joined',
});

// Each phase names the timing field it fills; the two settlement phases
// both fill settleUpdateMs and say which UPDATE ran (FAILED covers the FAILED
// and CANCELLED settlements).
const REQUEST_CELL_JOURNAL_PHASE = Object.freeze({
  CLAIM_INSERT: 'claimInsertMs',
  DRIVER: 'driverMs',
  SETTLE_COMPLETED: 'completed',
  SETTLE_FAILED: 'failed',
});

const REQUEST_CELL_INGRESS = Object.freeze({
  FORWARDED: 'forwarded',
  LOCAL: 'local',
  UNKNOWN: 'unknown',
});

// claimedInvocations ran the journal path on this node; joinedInFlight
// attached to an invocation already in flight here and wrote nothing.
// failedSettlements count the FAILED and CANCELLED settlement UPDATEs.
// ingress* classify every recorded delivery by its sending node.
const REQUEST_CELL_TELEMETRY_COUNTER_FIELDS = Object.freeze([
  'claimedInvocations',
  'joinedInFlight',
  'completedSettlements',
  'failedSettlements',
  'ingressLocal',
  'ingressForwarded',
  'ingressUnknown',
]);

const REQUEST_CELL_TELEMETRY_HISTOGRAM_FIELDS = Object.freeze([
  'claimInsertMs',
  'driverMs',
  'settleUpdateMs',
  'totalMs',
]);

const SETTLEMENT_COUNTER = Object.freeze({
  [REQUEST_CELL_JOURNAL_PHASE.SETTLE_COMPLETED]: 'completedSettlements',
  [REQUEST_CELL_JOURNAL_PHASE.SETTLE_FAILED]: 'failedSettlements',
});

const INGRESS_COUNTER = Object.freeze({
  [REQUEST_CELL_INGRESS.FORWARDED]: 'ingressForwarded',
  [REQUEST_CELL_INGRESS.LOCAL]: 'ingressLocal',
  [REQUEST_CELL_INGRESS.UNKNOWN]: 'ingressUnknown',
});

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function createRequestCellTelemetryState() {
  return createTelemetryPhaseSection(
    REQUEST_CELL_TELEMETRY_COUNTER_FIELDS, REQUEST_CELL_TELEMETRY_HISTOGRAM_FIELDS,
  );
}

function recordClaimedInvocation(section, record) {
  section.claimedInvocations += 1;
  if (Object.hasOwn(SETTLEMENT_COUNTER, record.settlement)) {
    section[SETTLEMENT_COUNTER[record.settlement]] += 1;
  }
  recordTelemetryPhaseDurations(section, REQUEST_CELL_TELEMETRY_HISTOGRAM_FIELDS, record);
}

function recordRequestCellInvocationIntoState(section, record) {
  if (!isPlainRecord(record)) return;
  if (record.kind === RECORD_KIND.CLAIMED) {
    recordClaimedInvocation(section, record);
  } else if (record.kind === RECORD_KIND.JOINED) {
    section.joinedInFlight += 1;
  } else {
    return;
  }
  const ingress = Object.hasOwn(INGRESS_COUNTER, record.ingress) ?
    record.ingress : REQUEST_CELL_INGRESS.UNKNOWN;
  section[INGRESS_COUNTER[ingress]] += 1;
}

function snapshotRequestCellTelemetry(section) {
  return snapshotTelemetryPhaseSection(
    section, REQUEST_CELL_TELEMETRY_COUNTER_FIELDS, REQUEST_CELL_TELEMETRY_HISTOGRAM_FIELDS,
  );
}

function classifyRequestCellIngress(executingNodeId, sourceNodeId) {
  if (!isNonEmptyString(executingNodeId) || !isNonEmptyString(sourceNodeId)) {
    return REQUEST_CELL_INGRESS.UNKNOWN;
  }
  return sourceNodeId === executingNodeId ?
    REQUEST_CELL_INGRESS.LOCAL : REQUEST_CELL_INGRESS.FORWARDED;
}

/**
 * The sink the executing node hands its invocation owner, or null when no
 * store is composed.
 * @param {Object|null} store - The node's CallCellTelemetryStore.
 * @param {string|null} executingNodeId
 * @param {string|null} sourceNodeId - The node the delivery came from.
 * @return {Function|null}
 */
function createRequestCellJournalTelemetrySink(store, executingNodeId, sourceNodeId) {
  if (!store) return null;
  const ingress = classifyRequestCellIngress(executingNodeId, sourceNodeId);
  return (record) => store.recordRequestCellInvocation({...record, ingress});
}

/**
 * The timing of one claimed invocation: the owner reads `clock()` before a
 * phase and calls `note(phase, startedAtMs)` after it, then `finish()` once
 * when the invocation settles.
 */
class RequestCellJournalTiming {
  #sink;
  #startedAtMs;
  #fields = {claimInsertMs: null, driverMs: null, settlement: null, settleUpdateMs: null};

  constructor(sink) {
    this.#sink = sink;
    this.#startedAtMs = readTelemetryClockMs();
  }

  clock() {
    return readTelemetryClockMs();
  }

  /**
   * @param {string} phase - One of REQUEST_CELL_JOURNAL_PHASE.
   * @param {number} startedAtMs - From clock().
   * @return {number} Now, so the next phase can start where this one ended.
   */
  note(phase, startedAtMs) {
    const nowMs = readTelemetryClockMs();
    if (Object.hasOwn(SETTLEMENT_COUNTER, phase)) {
      this.#fields.settlement = phase;
      this.#fields.settleUpdateMs = nowMs - startedAtMs;
    } else {
      this.#fields[phase] = nowMs - startedAtMs;
    }
    return nowMs;
  }

  finish() {
    this.#sink({
      ...this.#fields,
      kind: RECORD_KIND.CLAIMED,
      totalMs: readTelemetryClockMs() - this.#startedAtMs,
    });
  }
}

const NOOP_REQUEST_CELL_JOURNAL_TIMING = Object.freeze({
  clock() {
    return 0;
  },
  finish() {},
  note() {
    return 0;
  },
});

/**
 * @param {Function|null|undefined} sink
 * @return {Object} Active timing recorder, or a no-op recorder when absent.
 */
function startRequestCellJournalTiming(sink) {
  if (!sink) return NOOP_REQUEST_CELL_JOURNAL_TIMING;
  return new RequestCellJournalTiming(sink);
}

/** @param {Function|null|undefined} sink */
function noteRequestCellInvocationJoined(sink) {
  if (sink) sink({kind: RECORD_KIND.JOINED});
}

export {
  REQUEST_CELL_JOURNAL_PHASE,
  REQUEST_CELL_TELEMETRY_COUNTER_FIELDS,
  REQUEST_CELL_TELEMETRY_HISTOGRAM_FIELDS,
  createRequestCellJournalTelemetrySink,
  createRequestCellTelemetryState,
  noteRequestCellInvocationJoined,
  recordRequestCellInvocationIntoState,
  snapshotRequestCellTelemetry,
  startRequestCellJournalTiming,
};
