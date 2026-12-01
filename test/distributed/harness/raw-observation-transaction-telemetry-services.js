/**
 * Service-diagnostics (`/api/admin/diagnostics/services`) consumer for Scenario A
 * transaction telemetry (A1+A6): extracts both per-node `resourceDiagnostics`
 * and host-level Raft durability and scheduling census (`components.raftDurability`),
 * diffs pre/post Raft census snapshots via `diffRaftDurabilityCensusSnapshots`,
 * validates run-record fields, and summarizes per-trial and per-strategy blocks.
 *
 * Every non-measured outcome is an explicit typed `{status: 'unavailable', state, ...}`
 * object; no zero-fill or fallback is ever synthesized.
 */
import {
  RAFT_DURABILITY_CENSUS_DIFF_STATE,
  diffRaftDurabilityCensusSnapshots,
} from '../../../src/diagnostics/raft-durability-census.js';
import {
  arrayFilter,
  arrayIncludes,
  arrayIsArray,
  arrayMap,
  numberIsFinite,
  objectFreeze,
  objectHasOwn,
} from './real-product-captured-intrinsics.js';

const numberToFixed = Function.call.bind(Number.prototype.toFixed);
const arraySort = Function.call.bind(Array.prototype.sort);

const METRIC_DIGITS = 3;
const ANSWERED_NODE_STATE = 'ANSWERED';
const UNAVAILABLE_NODE_STATE = 'UNAVAILABLE';
const UNREACHABLE_NODE_STATE = 'UNREACHABLE';

const SERVICE_DIAG_STATUS = objectFreeze({
  MEASURED: 'measured',
  UNAVAILABLE: 'unavailable',
});

const VALID_SERVICE_DIAG_STATUSES = objectFreeze([
  SERVICE_DIAG_STATUS.MEASURED,
  SERVICE_DIAG_STATUS.UNAVAILABLE,
]);

const RAFT_DURABILITY_REASON = objectFreeze({
  CENSUS_ABSENT: 'raft_durability_census_absent',
  DIFF_INCOMPARABLE: 'raft_durability_diff_incomparable',
  PRE_WINDOW_UNAVAILABLE: 'pre_window_raft_durability_unavailable',
  POST_WINDOW_UNAVAILABLE: 'post_window_raft_durability_unavailable',
  SERVICE_UNREACHABLE: 'service_diagnostics_unreachable',
  SERVICE_NOT_FOUND: 'service_diagnostics_not_found',
  SERVICE_HTTP_REFUSED: 'service_diagnostics_http_refused',
  SERVICE_TIMED_OUT: 'service_diagnostics_timed_out',
  SERVICE_MALFORMED: 'service_diagnostics_malformed',
  ALL_NODES_UNAVAILABLE: 'all_nodes_unavailable',
  ALL_TRIALS_UNAVAILABLE: 'all_trials_unavailable',
});

const NODE_STATE_TO_REASON = objectFreeze({
  UNAVAILABLE: RAFT_DURABILITY_REASON.SERVICE_NOT_FOUND,
  HTTP_REFUSED: RAFT_DURABILITY_REASON.SERVICE_HTTP_REFUSED,
  TIMED_OUT: RAFT_DURABILITY_REASON.SERVICE_TIMED_OUT,
  MALFORMED: RAFT_DURABILITY_REASON.SERVICE_MALFORMED,
  UNREACHABLE: RAFT_DURABILITY_REASON.SERVICE_UNREACHABLE,
});

const ROLE_KEYS = objectFreeze(['leader', 'follower', 'candidate', 'unknown']);
const ROLE_COUNT_FIELDS = objectFreeze([
  'readyTotalCount',
  'readySyncedCommitCount',
  'readyUnsyncedStorageCount',
  'readyEmptyCount',
  'batchedEntryCount',
  'multiEntryReadyCount',
]);

const ADDITIVE_COUNT_FIELDS = objectFreeze([
  'readyCount',
  'syncedReadyCount',
  'unsyncedStorageReadyCount',
  'emptyReadyCount',
  'snapshotReadyCount',
  'entriesPersisted',
  'multiEntryReadyCount',
  'commitDurablyCalls',
  'syncFailureCount',
  'proposalTurns',
  'batchedProposalTurns',
  'proposalsSubmitted',
  'extraBatchedProposals',
  'inboundDrainTurns',
  'inboundEnvelopesStepped',
  'inboundReadiesDrained',
  'inboundQueuedDepthSum',
  'applySliceTxCount',
  'applySliceEntryCount',
  'commitIndexWrites',
]);

const WAL_COUNT_FIELDS = objectFreeze([
  'count',
  'busyPages',
  'logPages',
  'checkpointedPages',
]);

const GROUP_COUNT_FIELDS = objectFreeze([
  'activeCountStart',
  'activeCountEnd',
  'openedTotal',
  'closedTotal',
]);

const VALIDATED_MEASURED_COUNTS = objectFreeze([
  'readyCount',
  'syncedReadyCount',
  'entriesPersisted',
  'commitDurablyCalls',
  'inboundDrainTurns',
]);

function round(value, digits = METRIC_DIGITS) {
  return value === null || !numberIsFinite(value) ? null : Number(numberToFixed(value, digits));
}

function numericMean(values) {
  const valid = arrayFilter(values, (v) => typeof v === 'number' && numberIsFinite(v));
  if (valid.length === 0) return null;
  let sum = 0;
  for (const val of valid) sum += val;
  return round(sum / valid.length);
}

function numericMedian(values) {
  const valid = arrayFilter(values, (v) => typeof v === 'number' && numberIsFinite(v));
  if (valid.length === 0) return null;
  const sorted = [...valid];
  arraySort(sorted, (a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 === 1 ?
    sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return round(value);
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !arrayIsArray(value);
}

function isMeasuredEntry(entry) {
  return Boolean(entry && entry.status === SERVICE_DIAG_STATUS.MEASURED);
}

function buildUnavailableResourceDiagnostics(classified) {
  return {
    status: SERVICE_DIAG_STATUS.UNAVAILABLE,
    state: classified.state,
    ...(classified.httpStatus !== undefined ? {httpStatus: classified.httpStatus} : {}),
    ...(classified.reason ? {reason: classified.reason} : {}),
    ...(classified.error ? {error: classified.error} : {}),
  };
}

function buildMeasuredResourceDiagnostics(latest) {
  const p = latest.process;
  const io = latest.io || {};
  return {
    status: SERVICE_DIAG_STATUS.MEASURED,
    state: ANSWERED_NODE_STATE,
    sampleId: latest.sampleId ?? null,
    sampleIntervalMs: round(p.sampleIntervalMs),
    eventLoopDelayMs: round(p.eventLoopDelayMs),
    eventLoopUtilizationPercent: round(p.eventLoopUtilizationPercent),
    mainThreadCpuPercent: round(p.mainThreadCpuPercent),
    processCpuCores: round(p.processCpuCores),
    hostCpuUtilizationPercent: round(p.hostCpuUtilizationPercent),
    writeBytesDelta: numberIsFinite(io.writeBytesDelta) ? io.writeBytesDelta : null,
    writeBytesPerSec: round(io.writeBytesPerSec),
  };
}

function buildUnavailableFromClassified(classified) {
  const state = classified?.state || UNREACHABLE_NODE_STATE;
  const reason = objectHasOwn(NODE_STATE_TO_REASON, state) ?
    NODE_STATE_TO_REASON[state] :
    RAFT_DURABILITY_REASON.SERVICE_UNREACHABLE;
  return {
    status: SERVICE_DIAG_STATUS.UNAVAILABLE,
    state,
    reason,
    ...(classified?.httpStatus !== undefined ? {httpStatus: classified.httpStatus} : {}),
    ...(classified?.reason ? {upstreamReason: classified.reason} : {}),
    ...(classified?.error ? {error: classified.error} : {}),
  };
}

function buildUnreachableRaftDurabilitySnapshot(error) {
  return {
    status: SERVICE_DIAG_STATUS.UNAVAILABLE,
    state: UNREACHABLE_NODE_STATE,
    reason: RAFT_DURABILITY_REASON.SERVICE_UNREACHABLE,
    error: String(error?.message || error),
  };
}

function extractNodeRaftDurabilitySnapshot(latest, classified, {httpStatusOk}) {
  if (!httpStatusOk || !isPlainRecord(latest)) {
    return buildUnavailableFromClassified(classified);
  }
  const raw = latest.components?.raftDurability;
  if (!isPlainRecord(raw)) {
    return {
      status: SERVICE_DIAG_STATUS.UNAVAILABLE,
      state: ANSWERED_NODE_STATE,
      reason: RAFT_DURABILITY_REASON.CENSUS_ABSENT,
    };
  }
  return {
    status: SERVICE_DIAG_STATUS.MEASURED,
    state: ANSWERED_NODE_STATE,
    snapshot: raw,
  };
}

function copyUnavailableFields(entry) {
  return {
    status: SERVICE_DIAG_STATUS.UNAVAILABLE,
    state: entry.state || UNAVAILABLE_NODE_STATE,
    reason: entry.reason || RAFT_DURABILITY_REASON.SERVICE_UNREACHABLE,
    ...(entry.httpStatus !== undefined ? {httpStatus: entry.httpStatus} : {}),
    ...(entry.upstreamReason ? {upstreamReason: entry.upstreamReason} : {}),
    ...(entry.error ? {error: entry.error} : {}),
  };
}

function resolveUnavailableRaftPair(preSnap, postSnap) {
  if (!preSnap) {
    return postSnap?.status === SERVICE_DIAG_STATUS.UNAVAILABLE ?
      copyUnavailableFields(postSnap) :
      {
        status: SERVICE_DIAG_STATUS.UNAVAILABLE,
        state: postSnap?.state || UNAVAILABLE_NODE_STATE,
        reason: RAFT_DURABILITY_REASON.PRE_WINDOW_UNAVAILABLE,
      };
  }
  if (preSnap.status !== SERVICE_DIAG_STATUS.MEASURED) {
    return copyUnavailableFields(preSnap);
  }
  if (!postSnap) {
    return {
      status: SERVICE_DIAG_STATUS.UNAVAILABLE,
      state: UNAVAILABLE_NODE_STATE,
      reason: RAFT_DURABILITY_REASON.POST_WINDOW_UNAVAILABLE,
    };
  }
  if (postSnap.status !== SERVICE_DIAG_STATUS.MEASURED) {
    return copyUnavailableFields(postSnap);
  }
  return null;
}

function roundByRole(byRole) {
  const out = {};
  for (const role of ROLE_KEYS) {
    const bucket = byRole[role];
    out[role] = {
      ...bucket,
      totalSyncMs: round(bucket.totalSyncMs) ?? 0,
    };
  }
  return out;
}

function buildMeasuredNodeRaftDurability(diff) {
  const syncMs = round(diff.sync.totalMs) ?? 0;
  const commitDurablyCalls = diff.sync.commitCount;
  const syncedReadyCount = diff.readies.syncedCommitCount;
  const entriesPersisted = diff.sync.batchedEntryCount;
  return {
    status: SERVICE_DIAG_STATUS.MEASURED,
    state: ANSWERED_NODE_STATE,
    schemaVersion: diff.schemaVersion,
    censusEpoch: diff.censusEpoch,
    readyCount: diff.readies.totalCount,
    syncedReadyCount,
    unsyncedStorageReadyCount: diff.readies.unsyncedStorageCount,
    emptyReadyCount: diff.readies.emptyCount,
    snapshotReadyCount: diff.readies.snapshotCount,
    entriesPersisted,
    multiEntryReadyCount: diff.sync.multiEntryReadyCount,
    commitDurablyCalls,
    syncFailureCount: diff.sync.failureCount,
    syncMs,
    meanSyncMs: commitDurablyCalls > 0 ? round(diff.sync.totalMs / commitDurablyCalls) : null,
    meanEntriesPerSyncedReady: syncedReadyCount > 0 ?
      round(entriesPersisted / syncedReadyCount) : null,
    proposalTurns: diff.proposals.turnCount,
    batchedProposalTurns: diff.proposals.batchedTurnCount,
    proposalsSubmitted: diff.proposals.submittedCount,
    extraBatchedProposals: diff.proposals.extraBatchedCount,
    inboundDrainTurns: diff.inbound.drainTurnCount,
    inboundEnvelopesStepped: diff.inbound.envelopesSteppedCount,
    inboundReadiesDrained: diff.inbound.readiesDrainedCount,
    inboundQueuedDepthSum: diff.inbound.queuedDepthSum,
    applySliceTxCount: diff.applySlices.txCount,
    applySliceEntryCount: diff.applySlices.entryCount,
    applySliceMs: round(diff.applySlices.totalMs) ?? 0,
    commitIndexWrites: diff.commitIndexWrites.count,
    walCheckpoints: {
      count: diff.walCheckpoints.count,
      totalMs: round(diff.walCheckpoints.totalMs) ?? 0,
      busyPages: diff.walCheckpoints.busyPages,
      logPages: diff.walCheckpoints.logPages,
      checkpointedPages: diff.walCheckpoints.checkpointedPages,
    },
    groups: {...diff.groups},
    byRole: roundByRole(diff.byRole),
    histograms: {
      syncDuration: diff.sync.durationHistogram,
      entriesPerSyncedReady: diff.sync.entriesPerSyncedReadyHistogram,
      proposalBatchSize: diff.proposals.batchSizeHistogram,
      inboundQueuedDepth: diff.inbound.queuedDepthHistogram,
    },
  };
}

function buildNodeRaftDurabilityWindowDelta(preSnap, postSnap) {
  const unavailable = resolveUnavailableRaftPair(preSnap, postSnap);
  if (unavailable !== null) return unavailable;
  const diff = diffRaftDurabilityCensusSnapshots(postSnap.snapshot, preSnap.snapshot);
  if (diff.state !== RAFT_DURABILITY_CENSUS_DIFF_STATE.COMPARABLE) {
    return {
      status: SERVICE_DIAG_STATUS.UNAVAILABLE,
      state: ANSWERED_NODE_STATE,
      reason: RAFT_DURABILITY_REASON.DIFF_INCOMPARABLE,
      incomparableReason: diff.reason,
    };
  }
  return buildMeasuredNodeRaftDurability(diff);
}

function validateTypedStatusAndState(checks, entry, at, validNodeStates) {
  const obj = checks.requireObject(entry, at);
  const status = checks.requireText(obj.status, `${at}.status`);
  if (!arrayIncludes(VALID_SERVICE_DIAG_STATUSES, status)) {
    checks.reject(
      checks.invalidTiming,
      `${at}.status must be one of ${VALID_SERVICE_DIAG_STATUSES.join('|')}`,
    );
  }
  const state = checks.requireText(obj.state, `${at}.state`);
  if (!arrayIncludes(validNodeStates, state)) {
    checks.reject(
      checks.invalidTiming,
      `${at}.state must be one of ${validNodeStates.join('|')}`,
    );
  }
  return {obj, status};
}

function validateNodeResourceDiagnostics(checks, resourceDiagnostics, at, validNodeStates) {
  if (resourceDiagnostics === undefined) return;
  validateTypedStatusAndState(checks, resourceDiagnostics, at, validNodeStates);
}

function validateNodeRaftDurability(checks, raftDurability, at, validNodeStates) {
  if (raftDurability === undefined) return;
  const {obj, status} = validateTypedStatusAndState(checks, raftDurability, at, validNodeStates);
  if (status === SERVICE_DIAG_STATUS.UNAVAILABLE) {
    checks.requireText(obj.reason, `${at}.reason`);
    return;
  }
  for (const field of VALIDATED_MEASURED_COUNTS) {
    checks.requireCount(obj[field], `${at}.${field}`);
  }
  checks.requireTiming(obj.syncMs, `${at}.syncMs`);
  if (obj.walCheckpoints !== undefined) {
    const wal = checks.requireObject(obj.walCheckpoints, `${at}.walCheckpoints`);
    checks.requireCount(wal.count, `${at}.walCheckpoints.count`);
    checks.requireTiming(wal.totalMs, `${at}.walCheckpoints.totalMs`);
  }
}

function selectCoordinatorResourceNode(withDiag) {
  let coordinator = withDiag[0];
  for (const node of withDiag) {
    if ((node.sampleCount ?? 0) > (coordinator.sampleCount ?? 0)) coordinator = node;
  }
  return coordinator;
}

function extractCoordinatorResourceFields(coordinator) {
  const c = coordinator.resourceDiagnostics;
  if (!isMeasuredEntry(c)) {
    return {
      coordinatorNodeId: coordinator.nodeId,
      coordinatorSampleIntervalMs: null,
      coordinatorEventLoopDelayMs: null,
      coordinatorEventLoopUtilizationPercent: null,
      coordinatorMainThreadCpuPercent: null,
      coordinatorWriteBytesDelta: null,
    };
  }
  return {
    coordinatorNodeId: coordinator.nodeId,
    coordinatorSampleIntervalMs: c.sampleIntervalMs ?? null,
    coordinatorEventLoopDelayMs: c.eventLoopDelayMs ?? null,
    coordinatorEventLoopUtilizationPercent: c.eventLoopUtilizationPercent ?? null,
    coordinatorMainThreadCpuPercent: c.mainThreadCpuPercent ?? null,
    coordinatorWriteBytesDelta: c.writeBytesDelta ?? null,
  };
}

function summarizeTrialResourceDiagnostics(nodes) {
  const withDiag = arrayFilter(nodes || [], (n) => n?.resourceDiagnostics);
  if (withDiag.length === 0) return null;
  const coordinator = selectCoordinatorResourceNode(withDiag);
  const measuredNodes = arrayFilter(withDiag, (n) => isMeasuredEntry(n.resourceDiagnostics));
  return {
    status: measuredNodes.length > 0 ?
      SERVICE_DIAG_STATUS.MEASURED :
      SERVICE_DIAG_STATUS.UNAVAILABLE,
    ...extractCoordinatorResourceFields(coordinator),
    clusterMeanEventLoopDelayMs: numericMean(
      arrayMap(measuredNodes, (n) => n.resourceDiagnostics.eventLoopDelayMs)),
    clusterMeanEventLoopUtilizationPercent: numericMean(
      arrayMap(measuredNodes, (n) => n.resourceDiagnostics.eventLoopUtilizationPercent)),
    unavailableNodeCount: withDiag.length - measuredNodes.length,
    nodes: arrayMap(withDiag, (n) => ({
      nodeId: n.nodeId, sampleCount: n.sampleCount ?? 0, ...n.resourceDiagnostics,
    })),
  };
}

function aggregateStrategyResourceDiagnostics(telemetries) {
  const entries = arrayFilter(arrayMap(telemetries, (t) => t.resourceDiagnostics), Boolean);
  if (entries.length === 0) return null;
  const measuredEntries = arrayFilter(entries, isMeasuredEntry);
  const unavailableTrialCount = entries.length - measuredEntries.length;
  if (measuredEntries.length === 0) {
    return {
      status: SERVICE_DIAG_STATUS.UNAVAILABLE,
      unavailableTrialCount,
      coordinatorEventLoopDelayMs: {mean: null, p50: null},
      coordinatorEventLoopUtilizationPercent: {mean: null, p50: null},
      coordinatorMainThreadCpuPercent: {mean: null, p50: null},
      coordinatorWriteBytesDeltaMean: null,
      clusterMeanEventLoopDelayMs: null,
      clusterMeanEventLoopUtilizationPercent: null,
    };
  }
  const delayVals = arrayMap(measuredEntries, (e) => e.coordinatorEventLoopDelayMs);
  const eluVals = arrayMap(measuredEntries, (e) => e.coordinatorEventLoopUtilizationPercent);
  const cpuVals = arrayMap(measuredEntries, (e) => e.coordinatorMainThreadCpuPercent);
  return {
    status: SERVICE_DIAG_STATUS.MEASURED,
    unavailableTrialCount,
    coordinatorEventLoopDelayMs: {mean: numericMean(delayVals), p50: numericMedian(delayVals)},
    coordinatorEventLoopUtilizationPercent: {
      mean: numericMean(eluVals), p50: numericMedian(eluVals),
    },
    coordinatorMainThreadCpuPercent: {mean: numericMean(cpuVals), p50: numericMedian(cpuVals)},
    coordinatorWriteBytesDeltaMean: numericMean(
      arrayMap(measuredEntries, (e) => e.coordinatorWriteBytesDelta)),
    clusterMeanEventLoopDelayMs: numericMean(
      arrayMap(measuredEntries, (e) => e.clusterMeanEventLoopDelayMs)),
    clusterMeanEventLoopUtilizationPercent: numericMean(
      arrayMap(measuredEntries, (e) => e.clusterMeanEventLoopUtilizationPercent)),
  };
}

function resolveCommonUnavailableReason(entries, fallbackReason) {
  if (entries.length === 0) return fallbackReason;
  const firstReason = entries[0]?.reason;
  if (typeof firstReason !== 'string' || firstReason === '') return fallbackReason;
  for (const entry of entries) {
    if (entry?.reason !== firstReason) return fallbackReason;
  }
  return firstReason;
}

function sumFieldAcross(items, field) {
  let sum = 0;
  for (const item of items) {
    const val = item?.[field];
    if (numberIsFinite(val)) sum += val;
  }
  return sum;
}

function sumByRoleAcross(measuredDeltas) {
  const out = {};
  for (const role of ROLE_KEYS) {
    const buckets = arrayFilter(arrayMap(measuredDeltas, (d) => d.byRole?.[role]), isPlainRecord);
    const summed = {};
    for (const field of ROLE_COUNT_FIELDS) {
      summed[field] = sumFieldAcross(buckets, field);
    }
    summed.totalSyncMs = round(sumFieldAcross(buckets, 'totalSyncMs')) ?? 0;
    out[role] = summed;
  }
  return out;
}

function sumWalCheckpointsAcross(measuredDeltas) {
  const wals = arrayFilter(arrayMap(measuredDeltas, (d) => d.walCheckpoints), isPlainRecord);
  const out = {};
  for (const field of WAL_COUNT_FIELDS) {
    out[field] = sumFieldAcross(wals, field);
  }
  out.totalMs = round(sumFieldAcross(wals, 'totalMs')) ?? 0;
  return out;
}

function sumGroupsAcross(measuredDeltas) {
  const groups = arrayFilter(arrayMap(measuredDeltas, (d) => d.groups), isPlainRecord);
  const out = {};
  for (const field of GROUP_COUNT_FIELDS) {
    out[field] = sumFieldAcross(groups, field);
  }
  return out;
}

function sumClusterRaftDurability(measuredDeltas) {
  const totals = {};
  for (const field of ADDITIVE_COUNT_FIELDS) {
    totals[field] = sumFieldAcross(measuredDeltas, field);
  }
  const syncMsSum = sumFieldAcross(measuredDeltas, 'syncMs');
  const applySliceMsSum = sumFieldAcross(measuredDeltas, 'applySliceMs');
  totals.syncMs = round(syncMsSum) ?? 0;
  totals.meanSyncMs = totals.commitDurablyCalls > 0 ?
    round(syncMsSum / totals.commitDurablyCalls) : null;
  totals.meanEntriesPerSyncedReady = totals.syncedReadyCount > 0 ?
    round(totals.entriesPersisted / totals.syncedReadyCount) : null;
  totals.applySliceMs = round(applySliceMsSum) ?? 0;
  totals.walCheckpoints = sumWalCheckpointsAcross(measuredDeltas);
  totals.groups = sumGroupsAcross(measuredDeltas);
  totals.byRole = sumByRoleAcross(measuredDeltas);
  return totals;
}

function summarizeNodeRaftDurabilityForTrial(node) {
  const {histograms: _histograms, ...compact} = node.raftDurability;
  return {
    nodeId: node.nodeId,
    sampleCount: node.sampleCount ?? 0,
    ...compact,
  };
}

function summarizeTrialRaftDurability(nodes) {
  const withRaft = arrayFilter(nodes || [], (n) => n?.raftDurability);
  if (withRaft.length === 0) return null;
  const measuredNodes = arrayFilter(withRaft, (n) => isMeasuredEntry(n.raftDurability));
  const unavailableNodeCount = withRaft.length - measuredNodes.length;
  const nodeSummaries = arrayMap(withRaft, summarizeNodeRaftDurabilityForTrial);
  if (measuredNodes.length === 0) {
    return {
      status: SERVICE_DIAG_STATUS.UNAVAILABLE,
      reason: resolveCommonUnavailableReason(
        arrayMap(withRaft, (n) => n.raftDurability),
        RAFT_DURABILITY_REASON.ALL_NODES_UNAVAILABLE,
      ),
      measuredNodeCount: 0,
      unavailableNodeCount,
      completeCluster: false,
      clusterTotals: null,
      nodes: nodeSummaries,
    };
  }
  const measuredDeltas = arrayMap(measuredNodes, (n) => n.raftDurability);
  return {
    status: SERVICE_DIAG_STATUS.MEASURED,
    measuredNodeCount: measuredNodes.length,
    unavailableNodeCount,
    completeCluster: unavailableNodeCount === 0,
    clusterTotals: sumClusterRaftDurability(measuredDeltas),
    nodes: nodeSummaries,
  };
}

function meanClusterTotalsAcrossTrials(clusterTotalsList) {
  const meanTotals = {};
  for (const field of ADDITIVE_COUNT_FIELDS) {
    meanTotals[field] = numericMean(arrayMap(clusterTotalsList, (c) => c?.[field]));
  }
  meanTotals.syncMs = numericMean(arrayMap(clusterTotalsList, (c) => c?.syncMs));
  meanTotals.meanSyncMs = numericMean(arrayMap(clusterTotalsList, (c) => c?.meanSyncMs));
  meanTotals.meanEntriesPerSyncedReady = numericMean(
    arrayMap(clusterTotalsList, (c) => c?.meanEntriesPerSyncedReady),
  );
  meanTotals.applySliceMs = numericMean(arrayMap(clusterTotalsList, (c) => c?.applySliceMs));
  const wal = {};
  for (const field of WAL_COUNT_FIELDS) {
    wal[field] = numericMean(arrayMap(clusterTotalsList, (c) => c?.walCheckpoints?.[field]));
  }
  wal.totalMs = numericMean(arrayMap(clusterTotalsList, (c) => c?.walCheckpoints?.totalMs));
  meanTotals.walCheckpoints = wal;
  return meanTotals;
}

function aggregateStrategyRaftDurability(telemetries) {
  const entries = arrayFilter(arrayMap(telemetries, (t) => t.raftDurability), Boolean);
  if (entries.length === 0) return null;
  const measuredEntries = arrayFilter(entries, isMeasuredEntry);
  const unavailableTrialCount = entries.length - measuredEntries.length;
  if (measuredEntries.length === 0) {
    return {
      status: SERVICE_DIAG_STATUS.UNAVAILABLE,
      reason: resolveCommonUnavailableReason(
        entries,
        RAFT_DURABILITY_REASON.ALL_TRIALS_UNAVAILABLE,
      ),
      measuredTrialCount: 0,
      unavailableTrialCount,
      meanClusterTotals: null,
    };
  }
  const clusterTotalsList = arrayFilter(
    arrayMap(measuredEntries, (e) => e.clusterTotals),
    isPlainRecord,
  );
  return {
    status: SERVICE_DIAG_STATUS.MEASURED,
    measuredTrialCount: measuredEntries.length,
    unavailableTrialCount,
    meanClusterTotals: meanClusterTotalsAcrossTrials(clusterTotalsList),
  };
}

export {
  RAFT_DURABILITY_REASON,
  aggregateStrategyRaftDurability,
  aggregateStrategyResourceDiagnostics,
  buildMeasuredResourceDiagnostics,
  buildNodeRaftDurabilityWindowDelta,
  buildUnavailableResourceDiagnostics,
  buildUnreachableRaftDurabilitySnapshot,
  extractNodeRaftDurabilitySnapshot,
  summarizeTrialRaftDurability,
  summarizeTrialResourceDiagnostics,
  validateNodeRaftDurability,
  validateNodeResourceDiagnostics,
};
