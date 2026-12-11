/**
 * Per-call cost attribution telemetry owner for Call Cell invocations and
 * replicated reduce coordination (quest scenario-b-call-path-cost-attribution,
 * B-R3).
 *
 * Pure in-memory monotonic counters, fixed-size base-2 histograms, and a
 * bounded rolling invocation ring with zero I/O. Mirrors A1
 * (`transaction-telemetry-collection.js`) and A6 (`raft-durability-census.js`):
 * nothing that decides, routes, retries, leases, or persists reads this owner.
 * Readers take non-mutating snapshots (including paired A6 Raft durability
 * snapshots/deltas) and diff them; counters never reset. An uncomposed store
 * surfaces explicit typed unavailability rather than fabricated zeros.
 */

import {
  TELEMETRY_HISTOGRAM_BUCKET_COUNT,
  boundTelemetryIdentifier,
  createTelemetryHistogram,
  readTelemetryClockMs,
  recordTelemetryHistogram,
  snapshotTelemetryHistogram,
  subtractTelemetryHistogramSnapshots,
  takeTelemetryEpoch,
} from './telemetry-histogram.js';
import {
  RAFT_DURABILITY_CENSUS_DIFF_STATE,
  diffRaftDurabilityCensusSnapshots,
  readRaftDurabilityCensusSnapshot,
} from './raft-durability-census.js';
import {
  CALL_CELL_RECEIVER_COUNTER_FIELDS,
  CALL_CELL_RECEIVER_EXPORTS,
  CALL_CELL_RECEIVER_HISTOGRAM_FIELDS,
  createCallCellReceiverPhaseState,
  recordCallCellReceiverPhasesIntoState,
  snapshotCallCellReceiverPhases,
} from './call-cell-receiver-phase-telemetry.js';
import {
  REQUEST_CELL_TELEMETRY_COUNTER_FIELDS,
  REQUEST_CELL_TELEMETRY_HISTOGRAM_FIELDS,
  createRequestCellTelemetryState,
  recordRequestCellInvocationIntoState,
  snapshotRequestCellTelemetry,
} from './request-cell-journal-telemetry.js';

const CALL_CELL_TELEMETRY_SCHEMA_VERSION = 1;
const CALL_CELL_TELEMETRY_ANSWER_MAX_BYTES = 2 * 1024 * 1024;
const CALL_CELL_TELEMETRY_DEFAULT_RING_CAPACITY = 256;
const CALL_CELL_TELEMETRY_MAX_RING_CAPACITY = 1024;
const CALL_CELL_TELEMETRY_MAX_FAILURE_CODES = 64;
const NO_FAILURE_CODE = 'none';
const OTHER_FAILURE_CODE = '__other__';
const UNTYPED_FAILURE_CODE = 'untyped';

const CALL_CELL_TELEMETRY_AVAILABILITY = Object.freeze({
  MEASURED: 'measured',
  UNAVAILABLE: 'unavailable',
});

const CALL_CELL_TELEMETRY_UNAVAILABLE_REASON = Object.freeze({
  NOT_COMPOSED: 'NOT_COMPOSED',
});

const CALL_CELL_TELEMETRY_DIFF_STATE = Object.freeze({
  COMPARABLE: 'COMPARABLE',
  INCOMPARABLE: 'INCOMPARABLE',
});

const CALL_CELL_TELEMETRY_DIFF_REASON = Object.freeze({
  COUNTER_REGRESSED: 'COUNTER_REGRESSED',
  EPOCH_MISMATCH: 'TELEMETRY_EPOCH_MISMATCH',
  HISTOGRAM_MISMATCH: 'HISTOGRAM_MISMATCH',
  INVALID_SNAPSHOT: 'INVALID_SNAPSHOT',
  SCHEMA_MISMATCH: 'SCHEMA_VERSION_MISMATCH',
  UNAVAILABLE: 'SNAPSHOT_UNAVAILABLE',
});

const CALL_CELL_COORDINATION_PHASE = Object.freeze({
  LEASE: 'lease',
  PUBLISH_FINAL: 'publishFinal',
  PUBLISH_PARTIAL: 'publishPartial',
  READ_RESULT: 'readResult',
  RECLAIM: 'reclaim',
  RELEASE_LEASE: 'releaseLease',
  RESOLVE_PARTIALS: 'resolvePartials',
  SEED: 'seed',
  UPDATE_WITNESS: 'updateWitness',
});

const CALL_CELL_COORDINATION_OP = Object.freeze({
  READ: 'read',
  WRITE: 'write',
});

const COORDINATION_PHASES = Object.freeze(Object.values(CALL_CELL_COORDINATION_PHASE));

const PARTITION_COUNT_UPPER_BOUNDS = Object.freeze([0, 1, 2, 4, 8, 16, 32, 64, 128]);
const CONCURRENCY_UPPER_BOUNDS = Object.freeze([0, 1, 2, 4, 8, 16, 32, 64]);
const PARTIAL_BYTES_UPPER_BOUNDS = Object.freeze([
  0, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216,
]);

const WRITE_COUNTER_BY_PHASE = Object.freeze({
  [CALL_CELL_COORDINATION_PHASE.SEED]: 'seedWrites',
  [CALL_CELL_COORDINATION_PHASE.LEASE]: 'leaseWrites',
  [CALL_CELL_COORDINATION_PHASE.PUBLISH_PARTIAL]: 'publishPartialWrites',
  [CALL_CELL_COORDINATION_PHASE.PUBLISH_FINAL]: 'publishFinalWrites',
  [CALL_CELL_COORDINATION_PHASE.RECLAIM]: 'reclaimWrites',
  [CALL_CELL_COORDINATION_PHASE.UPDATE_WITNESS]: 'updateWitnessWrites',
  [CALL_CELL_COORDINATION_PHASE.RELEASE_LEASE]: 'releaseLeaseWrites',
});

const READ_COUNTER_BY_PHASE = Object.freeze({
  [CALL_CELL_COORDINATION_PHASE.SEED]: 'seedReads',
  [CALL_CELL_COORDINATION_PHASE.LEASE]: 'leaseReads',
  [CALL_CELL_COORDINATION_PHASE.PUBLISH_PARTIAL]: 'publishPartialReads',
  [CALL_CELL_COORDINATION_PHASE.RESOLVE_PARTIALS]: 'resolvePartialsReads',
  [CALL_CELL_COORDINATION_PHASE.READ_RESULT]: 'readResultReads',
});

const INVOCATION_SCALAR_FIELDS = Object.freeze([
  'totalInvocations',
  'succeeded',
  'failed',
  'readyCellHits',
  'activationLeasesPublished',
  'bytesEmittedAsPartialsTotal',
  'selectedPartitionCountTotal',
]);

const COORDINATION_WRITE_FIELDS = Object.freeze([
  'seedWrites',
  'leaseWrites',
  'publishPartialWrites',
  'publishFinalWrites',
  'reclaimWrites',
  'updateWitnessWrites',
  'releaseLeaseWrites',
  'totalWrites',
]);

const COORDINATION_READ_FIELDS = Object.freeze([
  'seedReads',
  'leaseReads',
  'publishPartialReads',
  'resolvePartialsReads',
  'readResultReads',
  'totalReads',
]);

const INVOCATION_DURATION_HISTOGRAM_FIELDS = Object.freeze([
  'totalMs',
  'shardDispatchMs',
  'reduceMs',
]);

const INVOCATION_COUNT_HISTOGRAM_SPECS = Object.freeze([
  Object.freeze({field: 'selectedPartitionCount', buckets: PARTITION_COUNT_UPPER_BOUNDS.length + 1}),
  Object.freeze({field: 'peakConcurrentShardRuns', buckets: CONCURRENCY_UPPER_BOUNDS.length + 1}),
  Object.freeze({field: 'bytesEmittedAsPartials', buckets: PARTIAL_BYTES_UPPER_BOUNDS.length + 1}),
]);

const DIFF_OK = 'OK';
const FIELD_COUNT = 'count';
const FIELD_SUM = 'sum';
const FIELD_SUM_MS = 'sumMs';

function sanitizeMs(value) {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function sanitizeCount(value) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveRingCapacity(requested) {
  if (!Number.isSafeInteger(requested) || requested <= 0) {
    return CALL_CELL_TELEMETRY_DEFAULT_RING_CAPACITY;
  }
  return Math.min(requested, CALL_CELL_TELEMETRY_MAX_RING_CAPACITY);
}

function createCountHistogram(bucketCount) {
  return {
    count: 0,
    sum: 0,
    bucketCounts: new Float64Array(bucketCount),
  };
}

function countBucketIndex(upperBounds, value) {
  for (let index = 0; index < upperBounds.length; index += 1) {
    if (value <= upperBounds[index]) return index;
  }
  return upperBounds.length;
}

function recordCountHistogram(histogram, upperBounds, value) {
  const count = sanitizeCount(value);
  histogram.count += 1;
  histogram.sum += count;
  histogram.bucketCounts[countBucketIndex(upperBounds, count)] += 1;
}

function snapshotCountHistogram(histogram) {
  return {
    count: histogram.count,
    sum: histogram.sum,
    bucketCounts: Array.from(histogram.bucketCounts),
  };
}

function createRecentRing(capacity) {
  return {
    capacity,
    slots: new Array(capacity),
    lastSequence: 0,
  };
}

function pushRecentRing(ring, entry) {
  const slot = ring.lastSequence % ring.capacity;
  ring.lastSequence += 1;
  ring.slots[slot] = {sequence: ring.lastSequence, ...entry};
  return ring.lastSequence;
}

function snapshotRecentRing(ring) {
  const firstRetained = Math.max(1, ring.lastSequence - ring.capacity + 1);
  const entries = [];
  for (let sequence = firstRetained; sequence <= ring.lastSequence; sequence += 1) {
    entries.push({...ring.slots[(sequence - 1) % ring.capacity]});
  }
  return {
    capacity: ring.capacity,
    lastSequence: ring.lastSequence,
    droppedCount: Math.max(0, ring.lastSequence - ring.capacity),
    entries,
  };
}

function normalizeFailureCode(rawCode) {
  if (rawCode === undefined || rawCode === null || rawCode === '' ||
      rawCode === NO_FAILURE_CODE) {
    return NO_FAILURE_CODE;
  }
  if (typeof rawCode !== 'string') return UNTYPED_FAILURE_CODE;
  return boundTelemetryIdentifier(rawCode).value;
}

function recordFailureCode(failedByCode, code) {
  if (Object.hasOwn(failedByCode, code)) {
    failedByCode[code] += 1;
    return;
  }
  if (Object.keys(failedByCode).length >= CALL_CELL_TELEMETRY_MAX_FAILURE_CODES) {
    failedByCode[OTHER_FAILURE_CODE] = (failedByCode[OTHER_FAILURE_CODE] || 0) + 1;
    return;
  }
  failedByCode[code] = 1;
}

function createPhaseLatencyHistograms() {
  const histograms = {};
  for (const phase of COORDINATION_PHASES) {
    histograms[phase] = createTelemetryHistogram();
  }
  return histograms;
}

function snapshotPhaseLatencyHistograms(histograms) {
  const snapshot = {};
  for (const phase of COORDINATION_PHASES) {
    snapshot[phase] = snapshotTelemetryHistogram(histograms[phase]);
  }
  return snapshot;
}

function createInitialStoreState(ringCapacity) {
  return {
    telemetryEpoch: takeTelemetryEpoch(),
    invocations: {
      totalInvocations: 0,
      succeeded: 0,
      failed: 0,
      failedByCode: Object.create(null),
      readyCellHits: 0,
      activationLeasesPublished: 0,
      bytesEmittedAsPartialsTotal: 0,
      selectedPartitionCountTotal: 0,
      histograms: {
        selectedPartitionCount: createCountHistogram(PARTITION_COUNT_UPPER_BOUNDS.length + 1),
        peakConcurrentShardRuns: createCountHistogram(CONCURRENCY_UPPER_BOUNDS.length + 1),
        bytesEmittedAsPartials: createCountHistogram(PARTIAL_BYTES_UPPER_BOUNDS.length + 1),
        totalMs: createTelemetryHistogram(),
        shardDispatchMs: createTelemetryHistogram(),
        reduceMs: createTelemetryHistogram(),
      },
    },
    coordination: {
      writes: {
        seedWrites: 0,
        leaseWrites: 0,
        publishPartialWrites: 0,
        publishFinalWrites: 0,
        reclaimWrites: 0,
        updateWitnessWrites: 0,
        releaseLeaseWrites: 0,
        totalWrites: 0,
      },
      reads: {
        seedReads: 0,
        leaseReads: 0,
        publishPartialReads: 0,
        resolvePartialsReads: 0,
        readResultReads: 0,
        totalReads: 0,
      },
      phaseLatencyMs: createPhaseLatencyHistograms(),
    },
    recentInvocations: createRecentRing(ringCapacity),
    receiverPhases: createCallCellReceiverPhaseState(),
    requestCells: createRequestCellTelemetryState(),
  };
}

function buildInvocationSnapshot(invocations) {
  const failedByCode = {};
  for (const key of Object.keys(invocations.failedByCode).sort()) {
    failedByCode[key] = invocations.failedByCode[key];
  }
  return {
    totalInvocations: invocations.totalInvocations,
    succeeded: invocations.succeeded,
    failed: invocations.failed,
    failedByCode,
    readyCellHits: invocations.readyCellHits,
    activationLeasesPublished: invocations.activationLeasesPublished,
    bytesEmittedAsPartialsTotal: invocations.bytesEmittedAsPartialsTotal,
    selectedPartitionCountTotal: invocations.selectedPartitionCountTotal,
    histograms: {
      selectedPartitionCount: snapshotCountHistogram(invocations.histograms.selectedPartitionCount),
      peakConcurrentShardRuns: snapshotCountHistogram(
        invocations.histograms.peakConcurrentShardRuns,
      ),
      bytesEmittedAsPartials: snapshotCountHistogram(invocations.histograms.bytesEmittedAsPartials),
      totalMs: snapshotTelemetryHistogram(invocations.histograms.totalMs),
      shardDispatchMs: snapshotTelemetryHistogram(invocations.histograms.shardDispatchMs),
      reduceMs: snapshotTelemetryHistogram(invocations.histograms.reduceMs),
    },
  };
}

function buildCoordinationSnapshot(coordination) {
  return {
    writes: {...coordination.writes},
    reads: {...coordination.reads},
    phaseLatencyMs: snapshotPhaseLatencyHistograms(coordination.phaseLatencyMs),
  };
}

function recordInvocationIntoState(state, record) {
  if (!isPlainRecord(record)) return;
  const inv = state.invocations;
  const failureCode = normalizeFailureCode(record.failureCode);
  const succeeded = failureCode === NO_FAILURE_CODE;
  const selectedPartitionCount = sanitizeCount(record.selectedPartitionCount);
  const peakConcurrentShardRuns = sanitizeCount(record.peakConcurrentShardRuns);
  const configuredConcurrency = sanitizeCount(record.configuredConcurrency);
  const readyCellHits = sanitizeCount(record.readyCellHits);
  const activationLeasesPublished = sanitizeCount(record.activationLeasesPublished);
  const bytesEmittedAsPartials = sanitizeCount(record.bytesEmittedAsPartials);
  const shardDispatchMs = sanitizeMs(record.shardDispatchMs);
  const reduceMs = sanitizeMs(record.reduceMs);
  const totalMs = sanitizeMs(record.totalMs);

  inv.totalInvocations += 1;
  if (succeeded) {
    inv.succeeded += 1;
  } else {
    inv.failed += 1;
    recordFailureCode(inv.failedByCode, failureCode);
  }
  inv.readyCellHits += readyCellHits;
  inv.activationLeasesPublished += activationLeasesPublished;
  inv.bytesEmittedAsPartialsTotal += bytesEmittedAsPartials;
  inv.selectedPartitionCountTotal += selectedPartitionCount;

  recordCountHistogram(
    inv.histograms.selectedPartitionCount,
    PARTITION_COUNT_UPPER_BOUNDS,
    selectedPartitionCount,
  );
  recordCountHistogram(
    inv.histograms.peakConcurrentShardRuns,
    CONCURRENCY_UPPER_BOUNDS,
    peakConcurrentShardRuns,
  );
  recordCountHistogram(
    inv.histograms.bytesEmittedAsPartials,
    PARTIAL_BYTES_UPPER_BOUNDS,
    bytesEmittedAsPartials,
  );
  recordTelemetryHistogram(inv.histograms.totalMs, totalMs);
  recordTelemetryHistogram(inv.histograms.shardDispatchMs, shardDispatchMs);
  recordTelemetryHistogram(inv.histograms.reduceMs, reduceMs);

  pushRecentRing(state.recentInvocations, {
    recordedAtMonotonicMs: readTelemetryClockMs(),
    failureCode,
    succeeded,
    selectedPartitionCount,
    peakConcurrentShardRuns,
    configuredConcurrency,
    readyCellHits,
    activationLeasesPublished,
    bytesEmittedAsPartials,
    totalMs,
    shardDispatchMs,
    reduceMs,
  });
}

function recordCoordinationIntoState(state, metric) {
  if (!isPlainRecord(metric)) return;
  const phase = metric.phase;
  const op = metric.op;
  const durationMs = sanitizeMs(metric.durationMs);
  if (op === CALL_CELL_COORDINATION_OP.WRITE) {
    state.coordination.writes.totalWrites += 1;
    const counterKey = WRITE_COUNTER_BY_PHASE[phase];
    if (counterKey !== undefined) state.coordination.writes[counterKey] += 1;
  } else if (op === CALL_CELL_COORDINATION_OP.READ) {
    state.coordination.reads.totalReads += 1;
    const counterKey = READ_COUNTER_BY_PHASE[phase];
    if (counterKey !== undefined) state.coordination.reads[counterKey] += 1;
  }
  const phaseHist = state.coordination.phaseLatencyMs[phase];
  if (phaseHist !== undefined) {
    recordTelemetryHistogram(phaseHist, durationMs);
  }
}

class CallCellTelemetryStore {
  #state;

  constructor(options = {}) {
    this.#state = createInitialStoreState(resolveRingCapacity(options?.ringCapacity));
    this.telemetryEpoch = this.#state.telemetryEpoch;
    Object.freeze(this);
  }

  recordInvocation(record) {
    recordInvocationIntoState(this.#state, record);
  }

  recordCoordinationMetric(metric) {
    recordCoordinationIntoState(this.#state, metric);
  }

  recordReceiverPhases(record) {
    recordCallCellReceiverPhasesIntoState(this.#state.receiverPhases, record);
  }

  recordRequestCellInvocation(record) {
    recordRequestCellInvocationIntoState(this.#state.requestCells, record);
  }

  snapshot(snapshotOptions) {
    return readCallCellTelemetryStateSnapshot(this.#state, snapshotOptions);
  }
}

/**
 * Create a bounded, zero-I/O Call Cell telemetry store.
 *
 * @param {Object} [options]
 * @param {number} [options.ringCapacity]
 * @return {CallCellTelemetryStore}
 */
function createCallCellTelemetryStore(options = {}) {
  return new CallCellTelemetryStore(options);
}

function unavailableCallCellTelemetrySnapshot(
  reason = CALL_CELL_TELEMETRY_UNAVAILABLE_REASON.NOT_COMPOSED,
) {
  return {
    schemaVersion: CALL_CELL_TELEMETRY_SCHEMA_VERSION,
    availability: {
      state: CALL_CELL_TELEMETRY_AVAILABILITY.UNAVAILABLE,
      reason,
    },
  };
}

function readCallCellTelemetryStateSnapshot(state, options = {}) {
  const includeRaftDurability = options?.includeRaftDurability !== false;
  let raftDurability = null;
  if (includeRaftDurability) {
    const current = readRaftDurabilityCensusSnapshot();
    raftDurability = options?.raftDurabilityBaseline ?
      {
        current,
        delta: diffRaftDurabilityCensusSnapshots(current, options.raftDurabilityBaseline),
      } :
      {current};
  }
  return {
    schemaVersion: CALL_CELL_TELEMETRY_SCHEMA_VERSION,
    telemetryEpoch: state.telemetryEpoch,
    availability: {state: CALL_CELL_TELEMETRY_AVAILABILITY.MEASURED},
    invocations: buildInvocationSnapshot(state.invocations),
    coordination: buildCoordinationSnapshot(state.coordination),
    recentInvocations: snapshotRecentRing(state.recentInvocations),
    receiverPhases: snapshotCallCellReceiverPhases(state.receiverPhases),
    requestCells: snapshotRequestCellTelemetry(state.requestCells),
    ...(raftDurability === null ? {} : {raftDurability}),
  };
}

/**
 * Pure, non-mutating snapshot of a Call Cell telemetry store paired with the
 * host A6 Raft durability census (and optional delta from a prior A6 baseline).
 * Returns explicit typed `unavailable` when `store` is absent.
 *
 * @param {Object|null|undefined} store
 * @param {Object} [options]
 * @param {boolean} [options.includeRaftDurability=true]
 * @param {Object|null} [options.raftDurabilityBaseline=null]
 * @return {Object}
 */
function readCallCellTelemetrySnapshot(store, options = {}) {
  if (!(store instanceof CallCellTelemetryStore)) {
    return unavailableCallCellTelemetrySnapshot(
      CALL_CELL_TELEMETRY_UNAVAILABLE_REASON.NOT_COMPOSED,
    );
  }
  return store.snapshot(options);
}

// --- Snapshot diffing --------------------------------------------------------

function incomparable(reason) {
  return {state: CALL_CELL_TELEMETRY_DIFF_STATE.INCOMPARABLE, reason};
}

function counterPairOutcome(after, before, invalidReason) {
  if (!Number.isFinite(after) || !Number.isFinite(before) || after < 0 || before < 0) {
    return invalidReason;
  }
  return after < before ? CALL_CELL_TELEMETRY_DIFF_REASON.COUNTER_REGRESSED : DIFF_OK;
}

function diffScalarFields(laterObj, earlierObj, fields) {
  let outcome = !isPlainRecord(laterObj) || !isPlainRecord(earlierObj) ?
    CALL_CELL_TELEMETRY_DIFF_REASON.INVALID_SNAPSHOT : DIFF_OK;
  const out = {};
  for (let index = 0; outcome === DIFF_OK && index < fields.length; index += 1) {
    const field = fields[index];
    outcome = counterPairOutcome(
      laterObj[field], earlierObj[field], CALL_CELL_TELEMETRY_DIFF_REASON.INVALID_SNAPSHOT,
    );
    if (outcome === DIFF_OK) out[field] = laterObj[field] - earlierObj[field];
  }
  return outcome === DIFF_OK ? {ok: true, value: out} : {ok: false, reason: outcome};
}

function diffFailureCodeMap(laterMap, earlierMap) {
  let outcome = !isPlainRecord(laterMap) || !isPlainRecord(earlierMap) ?
    CALL_CELL_TELEMETRY_DIFF_REASON.INVALID_SNAPSHOT : DIFF_OK;
  const out = {};
  const keys = outcome === DIFF_OK ?
    [...new Set([...Object.keys(earlierMap), ...Object.keys(laterMap)])].sort() : [];
  for (let index = 0; outcome === DIFF_OK && index < keys.length; index += 1) {
    const key = keys[index];
    const after = Object.hasOwn(laterMap, key) ? laterMap[key] : 0;
    const before = Object.hasOwn(earlierMap, key) ? earlierMap[key] : 0;
    outcome = counterPairOutcome(
      after, before, CALL_CELL_TELEMETRY_DIFF_REASON.INVALID_SNAPSHOT,
    );
    if (outcome === DIFF_OK && after - before > 0) out[key] = after - before;
  }
  return outcome === DIFF_OK ? {ok: true, value: out} : {ok: false, reason: outcome};
}

function isValidHistogram(histogram, expectedBuckets) {
  return isPlainRecord(histogram) &&
    Array.isArray(histogram.bucketCounts) &&
    histogram.bucketCounts.length === expectedBuckets;
}

function diffBucketCounts(laterBuckets, earlierBuckets, expectedBuckets) {
  let outcome = DIFF_OK;
  const bucketCounts = new Array(expectedBuckets);
  for (let index = 0; outcome === DIFF_OK && index < expectedBuckets; index += 1) {
    const after = laterBuckets[index];
    const before = earlierBuckets[index];
    outcome = counterPairOutcome(
      after, before, CALL_CELL_TELEMETRY_DIFF_REASON.HISTOGRAM_MISMATCH,
    );
    if (outcome === DIFF_OK) bucketCounts[index] = after - before;
  }
  return outcome === DIFF_OK ? {ok: true, value: bucketCounts} : {ok: false, reason: outcome};
}

function diffCountHistogram(laterHist, earlierHist, expectedBuckets) {
  const outcome = !isValidHistogram(laterHist, expectedBuckets) ||
      !isValidHistogram(earlierHist, expectedBuckets) ?
    CALL_CELL_TELEMETRY_DIFF_REASON.HISTOGRAM_MISMATCH : DIFF_OK;
  const scalars = outcome === DIFF_OK ?
    diffScalarFields(laterHist, earlierHist, [FIELD_COUNT, FIELD_SUM]) :
    {ok: false, reason: outcome};
  const buckets = scalars.ok ?
    diffBucketCounts(laterHist.bucketCounts, earlierHist.bucketCounts, expectedBuckets) :
    scalars;
  return buckets.ok ?
    {ok: true, value: {...scalars.value, bucketCounts: buckets.value}} :
    buckets;
}

function diffDurationHistogram(laterHist, earlierHist) {
  const outcome = !isValidHistogram(laterHist, TELEMETRY_HISTOGRAM_BUCKET_COUNT) ||
      !isValidHistogram(earlierHist, TELEMETRY_HISTOGRAM_BUCKET_COUNT) ?
    CALL_CELL_TELEMETRY_DIFF_REASON.HISTOGRAM_MISMATCH : DIFF_OK;
  const scalars = outcome === DIFF_OK ?
    diffScalarFields(laterHist, earlierHist, [FIELD_COUNT, FIELD_SUM_MS]) :
    {ok: false, reason: outcome};
  const buckets = scalars.ok ?
    diffBucketCounts(
      laterHist.bucketCounts, earlierHist.bucketCounts, TELEMETRY_HISTOGRAM_BUCKET_COUNT,
    ) :
    scalars;
  return buckets.ok ?
    {ok: true, value: subtractTelemetryHistogramSnapshots(laterHist, earlierHist)} :
    buckets;
}

function diffInvocationsSection(laterInv, earlierInv) {
  const scalars = diffScalarFields(laterInv, earlierInv, INVOCATION_SCALAR_FIELDS);
  if (!scalars.ok) return scalars;
  const failedByCode = diffFailureCodeMap(laterInv.failedByCode, earlierInv.failedByCode);
  if (!failedByCode.ok) return failedByCode;
  const histograms = {};
  for (const {field, buckets} of INVOCATION_COUNT_HISTOGRAM_SPECS) {
    const diff = diffCountHistogram(
      laterInv.histograms?.[field], earlierInv.histograms?.[field], buckets,
    );
    if (!diff.ok) return diff;
    histograms[field] = diff.value;
  }
  for (const field of INVOCATION_DURATION_HISTOGRAM_FIELDS) {
    const diff = diffDurationHistogram(
      laterInv.histograms?.[field], earlierInv.histograms?.[field],
    );
    if (!diff.ok) return diff;
    histograms[field] = diff.value;
  }
  return {ok: true, value: {...scalars.value, failedByCode: failedByCode.value, histograms}};
}

function diffPhaseLatencyHistograms(laterPhases, earlierPhases) {
  const phaseLatencyMs = {};
  for (const phase of COORDINATION_PHASES) {
    const diff = diffDurationHistogram(laterPhases?.[phase], earlierPhases?.[phase]);
    if (!diff.ok) return diff;
    phaseLatencyMs[phase] = diff.value;
  }
  return {ok: true, value: phaseLatencyMs};
}

function diffCoordinationSection(laterCoord, earlierCoord) {
  const writes = diffScalarFields(laterCoord?.writes, earlierCoord?.writes,
    COORDINATION_WRITE_FIELDS);
  if (!writes.ok) return writes;
  const reads = diffScalarFields(laterCoord?.reads, earlierCoord?.reads,
    COORDINATION_READ_FIELDS);
  if (!reads.ok) return reads;
  const phaseLatencyMs = diffPhaseLatencyHistograms(
    laterCoord?.phaseLatencyMs, earlierCoord?.phaseLatencyMs,
  );
  if (!phaseLatencyMs.ok) return phaseLatencyMs;
  return {ok: true, value: {writes: writes.value, reads: reads.value,
    phaseLatencyMs: phaseLatencyMs.value}};
}

function diffPhaseSection(laterSection, earlierSection, counterFields, histogramFields) {
  const counters = diffScalarFields(laterSection, earlierSection, counterFields);
  if (!counters.ok) return counters;
  const histograms = {};
  for (const field of histogramFields) {
    const diff = diffDurationHistogram(
      laterSection.histograms?.[field], earlierSection.histograms?.[field],
    );
    if (!diff.ok) return diff;
    histograms[field] = diff.value;
  }
  return {ok: true, value: {...counters.value, histograms}};
}

// The receiver and request Cell sections diff on their own: a snapshot from a
// node that predates them leaves the section incomparable, not the window.
function diffReceiverPhasesSection(laterPhases, earlierPhases) {
  if (!isPlainRecord(laterPhases) || !isPlainRecord(earlierPhases)) {
    return incomparable(CALL_CELL_TELEMETRY_DIFF_REASON.UNAVAILABLE);
  }
  const delta = {state: CALL_CELL_TELEMETRY_DIFF_STATE.COMPARABLE};
  for (const exportName of CALL_CELL_RECEIVER_EXPORTS) {
    const diff = diffPhaseSection(laterPhases[exportName], earlierPhases[exportName],
      CALL_CELL_RECEIVER_COUNTER_FIELDS, CALL_CELL_RECEIVER_HISTOGRAM_FIELDS);
    if (!diff.ok) return incomparable(diff.reason);
    delta[exportName] = diff.value;
  }
  return delta;
}

function diffRequestCellsSection(laterCells, earlierCells) {
  if (!isPlainRecord(laterCells) || !isPlainRecord(earlierCells)) {
    return incomparable(CALL_CELL_TELEMETRY_DIFF_REASON.UNAVAILABLE);
  }
  const diff = diffPhaseSection(laterCells, earlierCells,
    REQUEST_CELL_TELEMETRY_COUNTER_FIELDS, REQUEST_CELL_TELEMETRY_HISTOGRAM_FIELDS);
  return diff.ok ?
    {state: CALL_CELL_TELEMETRY_DIFF_STATE.COMPARABLE, ...diff.value} :
    incomparable(diff.reason);
}

function validateComparableSnapshots(later, earlier) {
  if (!isPlainRecord(later) || !isPlainRecord(earlier)) {
    return CALL_CELL_TELEMETRY_DIFF_REASON.INVALID_SNAPSHOT;
  }
  if (later.availability?.state !== CALL_CELL_TELEMETRY_AVAILABILITY.MEASURED ||
      earlier.availability?.state !== CALL_CELL_TELEMETRY_AVAILABILITY.MEASURED) {
    return CALL_CELL_TELEMETRY_DIFF_REASON.UNAVAILABLE;
  }
  if (later.schemaVersion !== CALL_CELL_TELEMETRY_SCHEMA_VERSION ||
      earlier.schemaVersion !== CALL_CELL_TELEMETRY_SCHEMA_VERSION) {
    return CALL_CELL_TELEMETRY_DIFF_REASON.SCHEMA_MISMATCH;
  }
  if (!Number.isSafeInteger(later.telemetryEpoch) || later.telemetryEpoch <= 0 ||
      later.telemetryEpoch !== earlier.telemetryEpoch) {
    return CALL_CELL_TELEMETRY_DIFF_REASON.EPOCH_MISMATCH;
  }
  return null;
}

/**
 * Compute the window delta between two Call Cell telemetry snapshots of the
 * same telemetry epoch, paired with the A6 Raft durability census delta when
 * both snapshots carry `raftDurability.current`.
 *
 * @param {Object} later
 * @param {Object} earlier
 * @return {Object}
 */
function diffCallCellTelemetrySnapshots(later, earlier) {
  const headerError = validateComparableSnapshots(later, earlier);
  if (headerError !== null) return incomparable(headerError);
  const invocations = diffInvocationsSection(later.invocations, earlier.invocations);
  if (!invocations.ok) return incomparable(invocations.reason);
  const coordination = diffCoordinationSection(later.coordination, earlier.coordination);
  if (!coordination.ok) return incomparable(coordination.reason);
  const hasRaft = Boolean(later.raftDurability?.current && earlier.raftDurability?.current);
  const raftDurability = hasRaft ?
    diffRaftDurabilityCensusSnapshots(later.raftDurability.current,
      earlier.raftDurability.current) :
    {state: RAFT_DURABILITY_CENSUS_DIFF_STATE.INCOMPARABLE,
      reason: CALL_CELL_TELEMETRY_DIFF_REASON.UNAVAILABLE};
  return {
    state: CALL_CELL_TELEMETRY_DIFF_STATE.COMPARABLE,
    schemaVersion: CALL_CELL_TELEMETRY_SCHEMA_VERSION,
    telemetryEpoch: later.telemetryEpoch,
    invocations: invocations.value,
    coordination: coordination.value,
    raftDurability,
    receiverPhases: diffReceiverPhasesSection(later.receiverPhases, earlier.receiverPhases),
    requestCells: diffRequestCellsSection(later.requestCells, earlier.requestCells),
  };
}

export {
  CALL_CELL_COORDINATION_OP,
  CALL_CELL_COORDINATION_PHASE,
  CALL_CELL_TELEMETRY_ANSWER_MAX_BYTES,
  CALL_CELL_TELEMETRY_AVAILABILITY,
  CALL_CELL_TELEMETRY_DIFF_STATE,
  CALL_CELL_TELEMETRY_SCHEMA_VERSION,
  CALL_CELL_TELEMETRY_UNAVAILABLE_REASON,
  createCallCellTelemetryStore,
  diffCallCellTelemetrySnapshots,
  readCallCellTelemetrySnapshot,
  unavailableCallCellTelemetrySnapshot,
};
