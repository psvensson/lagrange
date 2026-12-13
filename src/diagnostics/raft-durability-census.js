/**
 * Bounded, zero-allocation host-level Raft durability and scheduling census
 * (quest scenario-a-raft-durability-and-scheduling-efficiency, A6).
 *
 * Pure in-memory monotonic counters and fixed-size histograms with zero
 * external or relative imports (preserves the restore-path import-closure
 * fence of raft-rs-runtime-owner.js and raft-rs-durable-store.js). Nothing
 * that decides, schedules, budgets, retries or persists reads this module.
 * Readers take snapshots and diff them; counters never reset.
 */

import {performance} from 'node:perf_hooks';

const CENSUS_SCHEMA_VERSION = 1;
const defaultDurabilityClock = () => performance.now();
let readDurabilityClock = defaultDurabilityClock;

/**
 * Monotonic millisecond clock used by Raft durability census sites.
 * Defaults to performance.now(); deterministic harnesses swap it through
 * configureSharedSyncSectionClock so Raft durability timing reads no ambient
 * time during simulation.
 * @return {number}
 */
function readRaftDurabilityClockMs() {
  return readDurabilityClock();
}

/**
 * Swap the Raft durability census clock; null restores performance.now.
 * Measurement only: no Raft or storage decision reads these stamps.
 * @param {Function|null} clock
 * @return {void}
 */
function configureRaftDurabilityClock(clock) {
  readDurabilityClock = clock ?? defaultDurabilityClock;
}
const CENSUS_EPOCH = 1;
const AVAILABILITY_MEASURED = 'measured';
const ROLE_KEY_LEADER = 'leader';
const ROLE_KEY_FOLLOWER = 'follower';
const ROLE_KEY_CANDIDATE = 'candidate';
const ROLE_KEY_UNKNOWN = 'unknown';
const ROLE_KEYS = Object.freeze([
  ROLE_KEY_LEADER,
  ROLE_KEY_FOLLOWER,
  ROLE_KEY_CANDIDATE,
  ROLE_KEY_UNKNOWN,
]);
const RAFT_STATE_FOLLOWER = 0;
const RAFT_STATE_CANDIDATE = 1;
const RAFT_STATE_LEADER = 2;
const RAFT_STATE_PRE_CANDIDATE = 3;
const RAFT_STATE_TO_BUCKET_KEY = Object.freeze({
  [RAFT_STATE_FOLLOWER]: ROLE_KEY_FOLLOWER,
  [RAFT_STATE_CANDIDATE]: ROLE_KEY_CANDIDATE,
  [RAFT_STATE_LEADER]: ROLE_KEY_LEADER,
  [RAFT_STATE_PRE_CANDIDATE]: ROLE_KEY_CANDIDATE,
});

// 2^k microseconds for k = 4..25 (16 us to 33.55 s) plus overflow (23 buckets),
// matching telemetry-histogram.js without importing event-loop-gap-watchdog.js.
const FIRST_DURATION_EXPONENT = 4;
const DURATION_HISTOGRAM_BUCKET_COUNT = 23;
const DURATION_OVERFLOW_INDEX = DURATION_HISTOGRAM_BUCKET_COUNT - 1;
const FIRST_DURATION_BOUND_US = 2 ** FIRST_DURATION_EXPONENT;
const LAST_DURATION_BOUND_US =
  2 ** (DURATION_OVERFLOW_INDEX - 1 + FIRST_DURATION_EXPONENT);
const MICROSECONDS_PER_MS = 1000;
const INT32_BITS = 32;

const ENTRIES_HISTOGRAM_UPPER_BOUNDS = Object.freeze([0, 1, 2, 4, 8, 16, 32, 64]);
const ENTRIES_HISTOGRAM_BUCKET_COUNT = ENTRIES_HISTOGRAM_UPPER_BOUNDS.length + 1;
const DEPTH_HISTOGRAM_UPPER_BOUNDS = Object.freeze([1, 2, 4, 8, 16, 32, 64]);
const DEPTH_HISTOGRAM_BUCKET_COUNT = DEPTH_HISTOGRAM_UPPER_BOUNDS.length + 1;

const DIFF_STATE_COMPARABLE = 'COMPARABLE';
const DIFF_STATE_INCOMPARABLE = 'INCOMPARABLE';
const DIFF_REASON_INVALID_SNAPSHOT = 'INVALID_SNAPSHOT';
const DIFF_REASON_SCHEMA_MISMATCH = 'SCHEMA_VERSION_MISMATCH';
const DIFF_REASON_EPOCH_MISMATCH = 'CENSUS_EPOCH_MISMATCH';
const DIFF_REASON_COUNTER_REGRESSED = 'COUNTER_REGRESSED';
const DIFF_REASON_HISTOGRAM_MISMATCH = 'HISTOGRAM_MISMATCH';
const FIELD_COUNT = 'count';
const FIELD_SUM_MS = 'sumMs';
const FIELD_SUM = 'sum';

const RAFT_DURABILITY_CENSUS_DIFF_STATE = Object.freeze({
  COMPARABLE: DIFF_STATE_COMPARABLE,
  INCOMPARABLE: DIFF_STATE_INCOMPARABLE,
});

function createDurationHistogramState() {
  return {
    count: 0,
    sumMs: 0,
    bucketCounts: new Float64Array(DURATION_HISTOGRAM_BUCKET_COUNT),
  };
}

function createCountHistogramState(bucketCount) {
  return {
    count: 0,
    sum: 0,
    bucketCounts: new Float64Array(bucketCount),
  };
}

function createRoleBucketState() {
  return {
    readyTotalCount: 0,
    readySyncedCommitCount: 0,
    readyUnsyncedStorageCount: 0,
    readyCoalescedCommitCount: 0,
    readyEmptyCount: 0,
    batchedEntryCount: 0,
    multiEntryReadyCount: 0,
    totalSyncMs: 0,
  };
}

const state = {
  groups: {
    openedTotal: 0,
    closedTotal: 0,
  },
  readies: {
    totalCount: 0,
    syncedCommitCount: 0,
    unsyncedStorageCount: 0,
    coalescedCommitCount: 0,
    emptyCount: 0,
    snapshotCount: 0,
  },
  sync: {
    commitCount: 0,
    failureCount: 0,
    totalMs: 0,
    maxMs: 0,
    batchedEntryCount: 0,
    multiEntryReadyCount: 0,
    durationHistogram: createDurationHistogramState(),
    entriesPerSyncedReadyHistogram: createCountHistogramState(
      ENTRIES_HISTOGRAM_BUCKET_COUNT,
    ),
  },
  byRole: {
    [ROLE_KEY_LEADER]: createRoleBucketState(),
    [ROLE_KEY_FOLLOWER]: createRoleBucketState(),
    [ROLE_KEY_CANDIDATE]: createRoleBucketState(),
    [ROLE_KEY_UNKNOWN]: createRoleBucketState(),
  },
  proposals: {
    turnCount: 0,
    batchedTurnCount: 0,
    submittedCount: 0,
    extraBatchedCount: 0,
    maxBatchSize: 0,
    batchSizeHistogram: createCountHistogramState(DEPTH_HISTOGRAM_BUCKET_COUNT),
  },
  inbound: {
    drainTurnCount: 0,
    envelopesSteppedCount: 0,
    readiesDrainedCount: 0,
    queuedDepthSum: 0,
    maxQueuedDepth: 0,
    queuedDepthHistogram: createCountHistogramState(DEPTH_HISTOGRAM_BUCKET_COUNT),
  },
  applySlices: {
    txCount: 0,
    entryCount: 0,
    totalMs: 0,
    maxMs: 0,
  },
  commitIndexWrites: {
    count: 0,
  },
  walCheckpoints: {
    count: 0,
    totalMs: 0,
    maxMs: 0,
    busyPages: 0,
    logPages: 0,
    checkpointedPages: 0,
  },
};

function sanitizeMs(ms) {
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function sanitizeCount(value) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function durationBucketIndex(us) {
  if (us > LAST_DURATION_BOUND_US) return DURATION_OVERFLOW_INDEX;
  if (us <= FIRST_DURATION_BOUND_US) return 0;
  return INT32_BITS - Math.clz32(us - 1) - FIRST_DURATION_EXPONENT;
}

function recordDurationHistogram(histogram, ms) {
  const value = sanitizeMs(ms);
  histogram.count += 1;
  histogram.sumMs += value;
  const us = Math.ceil(value * MICROSECONDS_PER_MS);
  histogram.bucketCounts[durationBucketIndex(us)] += 1;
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

function roleBucketForRaftState(raftState) {
  const key = Object.hasOwn(RAFT_STATE_TO_BUCKET_KEY, raftState) ?
    RAFT_STATE_TO_BUCKET_KEY[raftState] :
    ROLE_KEY_UNKNOWN;
  return state.byRole[key];
}

function recordRaftGroupOpened() {
  state.groups.openedTotal += 1;
}

function recordRaftGroupClosed() {
  state.groups.closedTotal += 1;
}

function recordRaftSyncedCommit(durationMs, committed) {
  const elapsedMs = sanitizeMs(durationMs);
  state.sync.totalMs += elapsedMs;
  if (elapsedMs > state.sync.maxMs) state.sync.maxMs = elapsedMs;
  recordDurationHistogram(state.sync.durationHistogram, elapsedMs);
  if (committed) {
    state.sync.commitCount += 1;
  } else {
    state.sync.failureCount += 1;
  }
}

function recordRaftPersistReady({
  raftState,
  storageBearing,
  synced,
  snapshot,
  entriesCount,
  syncDurationMs,
  coalesced = false,
}) {
  const bucket = roleBucketForRaftState(raftState);
  state.readies.totalCount += 1;
  bucket.readyTotalCount += 1;
  if (snapshot) state.readies.snapshotCount += 1;
  if (!storageBearing) {
    state.readies.emptyCount += 1;
    bucket.readyEmptyCount += 1;
    return;
  }
  if (coalesced) {
    state.readies.coalescedCommitCount += 1;
    bucket.readyCoalescedCommitCount += 1;
    return;
  }
  if (!synced) {
    state.readies.unsyncedStorageCount += 1;
    bucket.readyUnsyncedStorageCount += 1;
    return;
  }
  const entries = sanitizeCount(entriesCount);
  const elapsedMs = sanitizeMs(syncDurationMs);
  state.readies.syncedCommitCount += 1;
  state.sync.batchedEntryCount += entries;
  if (entries > 1) state.sync.multiEntryReadyCount += 1;
  recordCountHistogram(
    state.sync.entriesPerSyncedReadyHistogram,
    ENTRIES_HISTOGRAM_UPPER_BOUNDS,
    entries,
  );
  bucket.readySyncedCommitCount += 1;
  bucket.batchedEntryCount += entries;
  if (entries > 1) bucket.multiEntryReadyCount += 1;
  bucket.totalSyncMs += elapsedMs;
}

function recordRaftCommitIndexWrite() {
  state.commitIndexWrites.count += 1;
}

function recordRaftProposalBatch(batchSize) {
  const size = sanitizeCount(batchSize);
  if (size <= 0) return;
  state.proposals.turnCount += 1;
  state.proposals.submittedCount += size;
  if (size > 1) {
    state.proposals.batchedTurnCount += 1;
    state.proposals.extraBatchedCount += size - 1;
  }
  if (size > state.proposals.maxBatchSize) state.proposals.maxBatchSize = size;
  recordCountHistogram(
    state.proposals.batchSizeHistogram,
    DEPTH_HISTOGRAM_UPPER_BOUNDS,
    size,
  );
}

function recordRaftInboundDrainTurn(queuedDepth) {
  const depth = sanitizeCount(queuedDepth);
  if (depth <= 0) return;
  state.inbound.drainTurnCount += 1;
  state.inbound.queuedDepthSum += depth;
  if (depth > state.inbound.maxQueuedDepth) state.inbound.maxQueuedDepth = depth;
  recordCountHistogram(
    state.inbound.queuedDepthHistogram,
    DEPTH_HISTOGRAM_UPPER_BOUNDS,
    depth,
  );
}

function recordRaftInboundEnvelopeStepped() {
  state.inbound.envelopesSteppedCount += 1;
}

function recordRaftInboundReady() {
  state.inbound.readiesDrainedCount += 1;
}

function recordRaftApplySlice(entryCount, durationMs) {
  const elapsedMs = sanitizeMs(durationMs);
  state.applySlices.txCount += 1;
  state.applySlices.entryCount += sanitizeCount(entryCount);
  state.applySlices.totalMs += elapsedMs;
  if (elapsedMs > state.applySlices.maxMs) state.applySlices.maxMs = elapsedMs;
}

function recordRaftWalCheckpoint({
  durationMs,
  busyPages,
  logPages,
  checkpointedPages,
}) {
  const elapsedMs = sanitizeMs(durationMs);
  state.walCheckpoints.count += 1;
  state.walCheckpoints.totalMs += elapsedMs;
  if (elapsedMs > state.walCheckpoints.maxMs) state.walCheckpoints.maxMs = elapsedMs;
  state.walCheckpoints.busyPages += sanitizeCount(busyPages);
  state.walCheckpoints.logPages += sanitizeCount(logPages);
  state.walCheckpoints.checkpointedPages += sanitizeCount(checkpointedPages);
}

function snapshotDurationHistogram(histogram) {
  return {
    count: histogram.count,
    sumMs: histogram.sumMs,
    bucketCounts: Array.from(histogram.bucketCounts),
  };
}

function snapshotCountHistogram(histogram) {
  return {
    count: histogram.count,
    sum: histogram.sum,
    bucketCounts: Array.from(histogram.bucketCounts),
  };
}

function snapshotRoleBucket(bucket) {
  return {
    readyTotalCount: bucket.readyTotalCount,
    readySyncedCommitCount: bucket.readySyncedCommitCount,
    readyUnsyncedStorageCount: bucket.readyUnsyncedStorageCount,
    readyCoalescedCommitCount: bucket.readyCoalescedCommitCount,
    readyEmptyCount: bucket.readyEmptyCount,
    batchedEntryCount: bucket.batchedEntryCount,
    multiEntryReadyCount: bucket.multiEntryReadyCount,
    totalSyncMs: bucket.totalSyncMs,
  };
}

/**
 * Pure, non-mutating, O(1) snapshot of the host Raft durability and
 * scheduling census.
 * @return {Object} Bounded census snapshot.
 */
function readRaftDurabilityCensusSnapshot() {
  const openedTotal = state.groups.openedTotal;
  const closedTotal = state.groups.closedTotal;
  return {
    schemaVersion: CENSUS_SCHEMA_VERSION,
    censusEpoch: CENSUS_EPOCH,
    availability: {state: AVAILABILITY_MEASURED},
    groups: {
      activeCount: Math.max(0, openedTotal - closedTotal),
      openedTotal,
      closedTotal,
    },
    readies: {...state.readies},
    sync: {
      commitCount: state.sync.commitCount,
      failureCount: state.sync.failureCount,
      totalMs: state.sync.totalMs,
      maxMs: state.sync.maxMs,
      batchedEntryCount: state.sync.batchedEntryCount,
      multiEntryReadyCount: state.sync.multiEntryReadyCount,
      durationHistogram: snapshotDurationHistogram(state.sync.durationHistogram),
      entriesPerSyncedReadyHistogram: snapshotCountHistogram(
        state.sync.entriesPerSyncedReadyHistogram,
      ),
    },
    byRole: {
      [ROLE_KEY_LEADER]: snapshotRoleBucket(state.byRole[ROLE_KEY_LEADER]),
      [ROLE_KEY_FOLLOWER]: snapshotRoleBucket(state.byRole[ROLE_KEY_FOLLOWER]),
      [ROLE_KEY_CANDIDATE]: snapshotRoleBucket(state.byRole[ROLE_KEY_CANDIDATE]),
      [ROLE_KEY_UNKNOWN]: snapshotRoleBucket(state.byRole[ROLE_KEY_UNKNOWN]),
    },
    proposals: {
      turnCount: state.proposals.turnCount,
      batchedTurnCount: state.proposals.batchedTurnCount,
      submittedCount: state.proposals.submittedCount,
      extraBatchedCount: state.proposals.extraBatchedCount,
      maxBatchSize: state.proposals.maxBatchSize,
      batchSizeHistogram: snapshotCountHistogram(state.proposals.batchSizeHistogram),
    },
    inbound: {
      drainTurnCount: state.inbound.drainTurnCount,
      envelopesSteppedCount: state.inbound.envelopesSteppedCount,
      readiesDrainedCount: state.inbound.readiesDrainedCount,
      queuedDepthSum: state.inbound.queuedDepthSum,
      maxQueuedDepth: state.inbound.maxQueuedDepth,
      queuedDepthHistogram: snapshotCountHistogram(state.inbound.queuedDepthHistogram),
    },
    applySlices: {...state.applySlices},
    commitIndexWrites: {...state.commitIndexWrites},
    walCheckpoints: {...state.walCheckpoints},
  };
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function incomparable(reason) {
  return {state: DIFF_STATE_INCOMPARABLE, reason};
}

const DIFF_STATUS_OK = 'OK';

function counterPairOutcome(after, before, invalidReason) {
  if (!Number.isFinite(after) || !Number.isFinite(before) || after < 0 || before < 0) {
    return invalidReason;
  }
  return after < before ? DIFF_REASON_COUNTER_REGRESSED : DIFF_STATUS_OK;
}

function diffScalarFields(laterObj, earlierObj, fields) {
  let outcome = !isPlainRecord(laterObj) || !isPlainRecord(earlierObj) ?
    DIFF_REASON_INVALID_SNAPSHOT : DIFF_STATUS_OK;
  const out = {};
  for (let index = 0; outcome === DIFF_STATUS_OK && index < fields.length; index += 1) {
    const field = fields[index];
    const after = laterObj[field];
    const before = earlierObj[field];
    outcome = counterPairOutcome(after, before, DIFF_REASON_INVALID_SNAPSHOT);
    if (outcome === DIFF_STATUS_OK) out[field] = after - before;
  }
  return outcome === DIFF_STATUS_OK ? {ok: true, value: out} : {ok: false, reason: outcome};
}

function isValidHistogramBuckets(histogram, expectedBuckets) {
  return isPlainRecord(histogram) &&
    Array.isArray(histogram.bucketCounts) &&
    histogram.bucketCounts.length === expectedBuckets;
}

function diffBucketCounts(laterBuckets, earlierBuckets, expectedBuckets) {
  let outcome = DIFF_STATUS_OK;
  const bucketCounts = new Array(expectedBuckets);
  for (let index = 0; outcome === DIFF_STATUS_OK && index < expectedBuckets; index += 1) {
    const after = laterBuckets[index];
    const before = earlierBuckets[index];
    outcome = counterPairOutcome(after, before, DIFF_REASON_HISTOGRAM_MISMATCH);
    if (outcome === DIFF_STATUS_OK) bucketCounts[index] = after - before;
  }
  return outcome === DIFF_STATUS_OK ?
    {ok: true, value: bucketCounts} : {ok: false, reason: outcome};
}

function diffHistogram(laterHist, earlierHist, expectedBuckets, sumField) {
  if (!isValidHistogramBuckets(laterHist, expectedBuckets) ||
      !isValidHistogramBuckets(earlierHist, expectedBuckets)) {
    return {ok: false, reason: DIFF_REASON_HISTOGRAM_MISMATCH};
  }
  const scalars = diffScalarFields(laterHist, earlierHist, [FIELD_COUNT, sumField]);
  if (!scalars.ok) return scalars;
  const buckets = diffBucketCounts(
    laterHist.bucketCounts, earlierHist.bucketCounts, expectedBuckets,
  );
  if (!buckets.ok) return buckets;
  return {ok: true, value: {...scalars.value, bucketCounts: buckets.value}};
}

const GROUP_MONOTONIC_FIELDS = Object.freeze(['openedTotal', 'closedTotal']);
const READY_FIELDS = Object.freeze([
  'totalCount', 'syncedCommitCount', 'unsyncedStorageCount',
  'coalescedCommitCount', 'emptyCount', 'snapshotCount',
]);
const SYNC_MONOTONIC_FIELDS = Object.freeze([
  'commitCount', 'failureCount', 'totalMs',
  'batchedEntryCount', 'multiEntryReadyCount',
]);
const ROLE_BUCKET_FIELDS = Object.freeze([
  'readyTotalCount', 'readySyncedCommitCount', 'readyUnsyncedStorageCount',
  'readyCoalescedCommitCount', 'readyEmptyCount', 'batchedEntryCount',
  'multiEntryReadyCount', 'totalSyncMs',
]);
const PROPOSAL_MONOTONIC_FIELDS = Object.freeze([
  'turnCount', 'batchedTurnCount', 'submittedCount', 'extraBatchedCount',
]);
const INBOUND_MONOTONIC_FIELDS = Object.freeze([
  'drainTurnCount', 'envelopesSteppedCount', 'readiesDrainedCount', 'queuedDepthSum',
]);
const APPLY_SLICE_MONOTONIC_FIELDS = Object.freeze(['txCount', 'entryCount', 'totalMs']);
const COMMIT_INDEX_FIELDS = Object.freeze(['count']);
const WAL_CHECKPOINT_MONOTONIC_FIELDS = Object.freeze([
  'count', 'totalMs', 'busyPages', 'logPages', 'checkpointedPages',
]);

function diffByRole(laterByRole, earlierByRole) {
  if (!isPlainRecord(laterByRole) || !isPlainRecord(earlierByRole)) {
    return {ok: false, reason: DIFF_REASON_INVALID_SNAPSHOT};
  }
  const out = {};
  for (const key of ROLE_KEYS) {
    const bucketDiff = diffScalarFields(
      laterByRole[key], earlierByRole[key], ROLE_BUCKET_FIELDS,
    );
    if (!bucketDiff.ok) return bucketDiff;
    out[key] = bucketDiff.value;
  }
  return {ok: true, value: out};
}

function validateComparableHeaders(later, earlier) {
  if (!isPlainRecord(later) || !isPlainRecord(earlier)) {
    return DIFF_REASON_INVALID_SNAPSHOT;
  }
  if (later.schemaVersion !== CENSUS_SCHEMA_VERSION ||
      earlier.schemaVersion !== CENSUS_SCHEMA_VERSION) {
    return DIFF_REASON_SCHEMA_MISMATCH;
  }
  if (!Number.isSafeInteger(later.censusEpoch) || later.censusEpoch <= 0 ||
      later.censusEpoch !== earlier.censusEpoch) {
    return DIFF_REASON_EPOCH_MISMATCH;
  }
  return null;
}

function diffGroupsSection(laterGroups, earlierGroups) {
  const scalars = diffScalarFields(laterGroups, earlierGroups, GROUP_MONOTONIC_FIELDS);
  if (!scalars.ok) return scalars;
  const activeStart = earlierGroups.activeCount;
  const activeEnd = laterGroups.activeCount;
  if (!Number.isSafeInteger(activeStart) || activeStart < 0 ||
      !Number.isSafeInteger(activeEnd) || activeEnd < 0) {
    return {ok: false, reason: DIFF_REASON_INVALID_SNAPSHOT};
  }
  return {
    ok: true,
    value: {activeCountStart: activeStart, activeCountEnd: activeEnd, ...scalars.value},
  };
}

function diffSyncSection(laterSync, earlierSync) {
  const scalars = diffScalarFields(laterSync, earlierSync, SYNC_MONOTONIC_FIELDS);
  if (!scalars.ok) return scalars;
  const durationHistogram = diffHistogram(
    laterSync.durationHistogram, earlierSync.durationHistogram,
    DURATION_HISTOGRAM_BUCKET_COUNT, FIELD_SUM_MS,
  );
  if (!durationHistogram.ok) return durationHistogram;
  const entriesPerSyncedReadyHistogram = diffHistogram(
    laterSync.entriesPerSyncedReadyHistogram,
    earlierSync.entriesPerSyncedReadyHistogram,
    ENTRIES_HISTOGRAM_BUCKET_COUNT, FIELD_SUM,
  );
  if (!entriesPerSyncedReadyHistogram.ok) return entriesPerSyncedReadyHistogram;
  return {
    ok: true,
    value: {
      ...scalars.value,
      durationHistogram: durationHistogram.value,
      entriesPerSyncedReadyHistogram: entriesPerSyncedReadyHistogram.value,
    },
  };
}

function diffSectionWithDepthHistogram(
  laterSection,
  earlierSection,
  fields,
  histogramField,
) {
  const scalars = diffScalarFields(laterSection, earlierSection, fields);
  if (!scalars.ok) return scalars;
  const histogram = diffHistogram(
    laterSection[histogramField], earlierSection[histogramField],
    DEPTH_HISTOGRAM_BUCKET_COUNT, FIELD_SUM,
  );
  if (!histogram.ok) return histogram;
  return {ok: true, value: {...scalars.value, [histogramField]: histogram.value}};
}

const BATCH_HISTOGRAM_FIELD = 'batchSizeHistogram';
const DEPTH_HISTOGRAM_FIELD = 'queuedDepthHistogram';

const SECTION_DIFF_BUILDERS = Object.freeze([
  ['groups', (later, earlier) => diffGroupsSection(later.groups, earlier.groups)],
  ['readies', (later, earlier) => diffScalarFields(later.readies, earlier.readies, READY_FIELDS)],
  ['sync', (later, earlier) => diffSyncSection(later.sync, earlier.sync)],
  ['byRole', (later, earlier) => diffByRole(later.byRole, earlier.byRole)],
  ['proposals', (later, earlier) => diffSectionWithDepthHistogram(
    later.proposals, earlier.proposals, PROPOSAL_MONOTONIC_FIELDS, BATCH_HISTOGRAM_FIELD,
  )],
  ['inbound', (later, earlier) => diffSectionWithDepthHistogram(
    later.inbound, earlier.inbound, INBOUND_MONOTONIC_FIELDS, DEPTH_HISTOGRAM_FIELD,
  )],
  ['applySlices', (later, earlier) => diffScalarFields(
    later.applySlices, earlier.applySlices, APPLY_SLICE_MONOTONIC_FIELDS,
  )],
  ['commitIndexWrites', (later, earlier) => diffScalarFields(
    later.commitIndexWrites, earlier.commitIndexWrites, COMMIT_INDEX_FIELDS,
  )],
  ['walCheckpoints', (later, earlier) => diffScalarFields(
    later.walCheckpoints, earlier.walCheckpoints, WAL_CHECKPOINT_MONOTONIC_FIELDS,
  )],
]);

/**
 * Compute the window delta between two snapshots of one census epoch.
 * Subtracts only cumulative monotonic counters and histograms; lifetime maxima
 * are intentionally omitted (window distribution bounds come from the diffed
 * histograms). Returns typed INCOMPARABLE on invalid, mismatched, or regressed
 * snapshots.
 * @param {Object} later
 * @param {Object} earlier
 * @return {Object}
 */
function diffRaftDurabilityCensusSnapshots(later, earlier) {
  const headerError = validateComparableHeaders(later, earlier);
  if (headerError !== null) return incomparable(headerError);
  const diff = {
    state: DIFF_STATE_COMPARABLE,
    schemaVersion: CENSUS_SCHEMA_VERSION,
    censusEpoch: later.censusEpoch,
  };
  for (const [sectionKey, builder] of SECTION_DIFF_BUILDERS) {
    const result = builder(later, earlier);
    if (!result.ok) return incomparable(result.reason);
    diff[sectionKey] = result.value;
  }
  return diff;
}

export {
  RAFT_DURABILITY_CENSUS_DIFF_STATE,
  configureRaftDurabilityClock,
  diffRaftDurabilityCensusSnapshots,
  readRaftDurabilityCensusSnapshot,
  readRaftDurabilityClockMs,
  recordRaftApplySlice,
  recordRaftCommitIndexWrite,
  recordRaftGroupClosed,
  recordRaftGroupOpened,
  recordRaftInboundDrainTurn,
  recordRaftInboundEnvelopeStepped,
  recordRaftInboundReady,
  recordRaftPersistReady,
  recordRaftProposalBatch,
  recordRaftSyncedCommit,
  recordRaftWalCheckpoint,
};
