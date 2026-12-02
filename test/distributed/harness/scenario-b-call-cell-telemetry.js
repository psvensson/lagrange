/**
 * Canonical Scenario B window-aligned Call Cell + paired A6 Raft durability +
 * live partition placement telemetry collector (quests B-R3 / B-R2).
 *
 * Captures pre-window and post-window snapshots across `lagrange-node` roles
 * via `GET /api/admin/diagnostics/call-cells` and post-window live partition
 * placement via `GET /api/admin/diagnostics/partitions?view=placement`.
 *
 * Reuses the single canonical owners (`diffCallCellTelemetrySnapshots`,
 * `buildObservedPartitionPlacement`, `TABLE_TO_DATASET_KEY`) and surfaces
 * explicit typed unavailability on every missing, non-200, restarted, or
 * incomparable node; zero counters or placements are ever fabricated.
 */
import {
  CALL_CELL_COORDINATION_PHASE,
  CALL_CELL_TELEMETRY_AVAILABILITY,
  CALL_CELL_TELEMETRY_DIFF_STATE,
  diffCallCellTelemetrySnapshots,
} from '../../../src/diagnostics/call-cell-telemetry.js';
import {
  RAFT_DURABILITY_CENSUS_DIFF_STATE,
} from '../../../src/diagnostics/raft-durability-census.js';
import {
  DateConstructor,
  arrayFilter,
  arrayIncludes,
  arrayIsArray,
  arrayMap,
  arrayPush,
  dateNow,
  dateToISOString,
  numberIsFinite,
  numberIsSafeInteger,
  objectFreeze,
  objectHasOwn,
  objectKeys,
} from './real-product-captured-intrinsics.js';
import {
  buildObservedPartitionPlacement,
} from './scenario-b-dynamic-investigation-oracle.js';
import {TABLE_TO_DATASET_KEY} from './scenario-b-risk-oracle.js';

const arraySort = Function.call.bind(Array.prototype.sort);
const numberToFixed = Function.call.bind(Number.prototype.toFixed);
const objectValues = Object.values;

const TELEMETRY_SCHEMA_VERSION = 'scenario-b-window-aligned-telemetry/v1';
const CALL_CELL_ADMIN_PATH = '/api/admin/diagnostics/call-cells';
const PARTITION_PLACEMENT_ADMIN_PATH = '/api/admin/diagnostics/partitions?view=placement';
const DEFAULT_TELEMETRY_ADMIN_PORT = 8081;
const DEFAULT_TELEMETRY_TIMEOUT_MS = 5000;
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const METRIC_DIGITS = 3;

const SCENARIO_B_TELEMETRY_STATUS = objectFreeze({
  MEASURED: 'measured',
  UNAVAILABLE: 'unavailable',
});

const SCENARIO_B_TELEMETRY_NODE_STATE = objectFreeze({
  ANSWERED: 'ANSWERED',
  UNAVAILABLE: 'UNAVAILABLE',
  HTTP_REFUSED: 'HTTP_REFUSED',
  UNREACHABLE: 'UNREACHABLE',
  TIMED_OUT: 'TIMED_OUT',
  MALFORMED: 'MALFORMED',
});

const SCENARIO_B_TABLE_NAMES = objectFreeze(
  arrayMap(TABLE_TO_DATASET_KEY, ([sqlTable]) => sqlTable),
);

const COORDINATION_PHASES = objectFreeze(objectValues(CALL_CELL_COORDINATION_PHASE));

const INVOCATION_SCALAR_FIELDS = objectFreeze([
  'totalInvocations',
  'succeeded',
  'failed',
  'readyCellHits',
  'activationLeasesPublished',
  'bytesEmittedAsPartialsTotal',
  'selectedPartitionCountTotal',
]);

const INVOCATION_COUNT_HISTOGRAM_FIELDS = objectFreeze([
  'selectedPartitionCount',
  'peakConcurrentShardRuns',
  'bytesEmittedAsPartials',
]);

const INVOCATION_DURATION_HISTOGRAM_FIELDS = objectFreeze([
  'totalMs',
  'shardDispatchMs',
  'reduceMs',
]);

const COORDINATION_WRITE_FIELDS = objectFreeze([
  'seedWrites',
  'leaseWrites',
  'publishPartialWrites',
  'publishFinalWrites',
  'reclaimWrites',
  'updateWitnessWrites',
  'releaseLeaseWrites',
  'totalWrites',
]);

const COORDINATION_READ_FIELDS = objectFreeze([
  'seedReads',
  'leaseReads',
  'publishPartialReads',
  'resolvePartialsReads',
  'readResultReads',
  'totalReads',
]);

const RAFT_ROLE_KEYS = objectFreeze(['leader', 'follower', 'candidate', 'unknown']);
const RAFT_GROUP_FIELDS = objectFreeze([
  'activeCountStart',
  'activeCountEnd',
  'openedTotal',
  'closedTotal',
]);
const RAFT_READY_FIELDS = objectFreeze([
  'totalCount',
  'syncedCommitCount',
  'unsyncedStorageCount',
  'emptyCount',
  'snapshotCount',
]);
const RAFT_SYNC_COUNT_FIELDS = objectFreeze([
  'commitCount',
  'failureCount',
  'batchedEntryCount',
  'multiEntryReadyCount',
]);
const RAFT_ROLE_COUNT_FIELDS = objectFreeze([
  'readyTotalCount',
  'readySyncedCommitCount',
  'readyUnsyncedStorageCount',
  'readyEmptyCount',
  'batchedEntryCount',
  'multiEntryReadyCount',
]);
const RAFT_PROPOSAL_FIELDS = objectFreeze([
  'turnCount',
  'batchedTurnCount',
  'submittedCount',
  'extraBatchedCount',
]);
const RAFT_INBOUND_FIELDS = objectFreeze([
  'drainTurnCount',
  'envelopesSteppedCount',
  'readiesDrainedCount',
  'queuedDepthSum',
]);
const RAFT_WAL_COUNT_FIELDS = objectFreeze([
  'count',
  'busyPages',
  'logPages',
  'checkpointedPages',
]);

function compareAsc(left, right) {
  return left < right ? -1 : (left > right ? 1 : 0);
}

function roundMs(value) {
  return value === null || !numberIsFinite(value) ?
    null : Number(numberToFixed(value, METRIC_DIGITS));
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !arrayIsArray(value);
}

function nonEmptyString(value, fallback) {
  return typeof value === 'string' && value !== '' ? value : fallback;
}

function isoFromClock(clock) {
  return dateToISOString(new DateConstructor(clock()));
}

async function defaultLocalFetchHttpJson({
  url,
  timeoutMs = DEFAULT_TELEMETRY_TIMEOUT_MS,
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {signal: controller.signal});
    let json = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    return {status: res.status, json};
  } catch (error) {
    return {
      status: null,
      json: null,
      timedOut: controller.signal.aborted,
      error: String(error?.message || error),
    };
  } finally {
    clearTimeout(timer);
  }
}

function resolveTelemetryRuntime(runtime = {}) {
  return {
    fetchHttpJson: typeof runtime?.fetchTelemetryHttpJson === 'function' ?
      runtime.fetchTelemetryHttpJson : defaultLocalFetchHttpJson,
    port: runtime?.telemetryPort ?? DEFAULT_TELEMETRY_ADMIN_PORT,
    timeoutMs: runtime?.telemetryTimeoutMs ?? DEFAULT_TELEMETRY_TIMEOUT_MS,
    clock: typeof runtime?.telemetryNow === 'function' ? runtime.telemetryNow : dateNow,
  };
}

function normalizeSingleTelemetryNode(entry, index) {
  if (typeof entry === 'string' && entry !== '') {
    return objectFreeze({nodeId: `node-${index + 1}`, address: entry});
  }
  if (!isPlainRecord(entry)) return null;
  const address = nonEmptyString(entry.address, nonEmptyString(entry.host, ''));
  if (address === '') return null;
  const nodeId = nonEmptyString(
    entry.nodeId,
    nonEmptyString(entry.name, nonEmptyString(entry.containerId, address)),
  );
  return objectFreeze({nodeId, address});
}

function normalizeTelemetryNodes(telemetryNodes) {
  if (!arrayIsArray(telemetryNodes) || telemetryNodes.length === 0) return [];
  const roles = [];
  for (let i = 0; i < telemetryNodes.length; i += 1) {
    const normalized = normalizeSingleTelemetryNode(telemetryNodes[i], i);
    if (normalized !== null) arrayPush(roles, normalized);
  }
  return roles;
}

function extractResponseBody(response) {
  if (!isPlainRecord(response)) return null;
  if (isPlainRecord(response.json)) return response.json;
  if (isPlainRecord(response.body)) return response.body;
  return null;
}

function isTimedOutResponse(response) {
  if (!isPlainRecord(response)) return false;
  return response.timedOut === true || response.httpTimedOut === true;
}

function classifyOkCallCellResponse(nodeId, address, body) {
  const availabilityState = body?.availability?.state;
  if (availabilityState === CALL_CELL_TELEMETRY_AVAILABILITY.MEASURED) {
    return objectFreeze({
      nodeId,
      address,
      state: SCENARIO_B_TELEMETRY_NODE_STATE.ANSWERED,
      httpStatus: HTTP_OK,
      snapshot: body,
    });
  }
  if (availabilityState === CALL_CELL_TELEMETRY_AVAILABILITY.UNAVAILABLE) {
    return objectFreeze({
      nodeId,
      address,
      state: SCENARIO_B_TELEMETRY_NODE_STATE.UNAVAILABLE,
      httpStatus: HTTP_OK,
      reason: nonEmptyString(body.availability?.reason, 'UNAVAILABLE'),
    });
  }
  return objectFreeze({
    nodeId,
    address,
    state: SCENARIO_B_TELEMETRY_NODE_STATE.MALFORMED,
    httpStatus: HTTP_OK,
    reason: 'MALFORMED_SNAPSHOT',
  });
}

function classifyCallCellResponse(role, response) {
  const status = response ? response.status : null;
  const body = extractResponseBody(response);
  const nodeId = nonEmptyString(body?.nodeId, role.nodeId);
  const address = role.address;
  if (status === HTTP_OK) {
    return classifyOkCallCellResponse(nodeId, address, body);
  }
  if (status === HTTP_NOT_FOUND) {
    return objectFreeze({
      nodeId,
      address,
      state: SCENARIO_B_TELEMETRY_NODE_STATE.UNAVAILABLE,
      httpStatus: HTTP_NOT_FOUND,
      reason: nonEmptyString(body?.availability?.reason, 'HTTP_NOT_FOUND'),
    });
  }
  if (numberIsSafeInteger(status)) {
    return objectFreeze({
      nodeId,
      address,
      state: SCENARIO_B_TELEMETRY_NODE_STATE.HTTP_REFUSED,
      httpStatus: status,
      reason: nonEmptyString(body?.reason, nonEmptyString(body?.error, `HTTP_${status}`)),
    });
  }
  if (isTimedOutResponse(response)) {
    return objectFreeze({
      nodeId,
      address,
      state: SCENARIO_B_TELEMETRY_NODE_STATE.TIMED_OUT,
      reason: 'TIMED_OUT',
    });
  }
  return objectFreeze({
    nodeId,
    address,
    state: SCENARIO_B_TELEMETRY_NODE_STATE.UNREACHABLE,
    error: nonEmptyString(response?.error, 'unreachable'),
  });
}

async function fetchCallCellSnapshotForRole(role, {fetchHttpJson, port, timeoutMs}) {
  const url = `http://${role.address}:${port}${CALL_CELL_ADMIN_PATH}`;
  try {
    const response = await fetchHttpJson({
      nodeId: role.nodeId,
      address: role.address,
      url,
      timeoutMs,
    });
    return classifyCallCellResponse(role, response);
  } catch (error) {
    return objectFreeze({
      nodeId: role.nodeId,
      address: role.address,
      state: SCENARIO_B_TELEMETRY_NODE_STATE.UNREACHABLE,
      error: String(error?.message || error),
    });
  }
}

/**
 * Capture pre-window Call Cell + paired A6 Raft durability baseline snapshots
 * in parallel across all Scenario B `lagrange-node` roles.
 *
 * @param {Array<string|Object>} telemetryNodes
 * @param {Object} [runtime]
 * @return {Promise<Object|null>}
 */
async function captureScenarioBPreWindowTelemetry(telemetryNodes, runtime = {}) {
  const roles = normalizeTelemetryNodes(telemetryNodes);
  if (roles.length === 0) return null;
  const rt = resolveTelemetryRuntime(runtime);
  const startedAtMs = rt.clock();
  const preMeasurementNodes = await Promise.all(
    arrayMap(roles, (role) => fetchCallCellSnapshotForRole(role, rt)),
  );
  const preWindowCaptureElapsedMs = roundMs(Math.max(0, rt.clock() - startedAtMs)) ?? 0;
  return objectFreeze({
    capturedAt: isoFromClock(rt.clock),
    preWindowCaptureElapsedMs,
    roles: objectFreeze(roles),
    preMeasurementNodes: objectFreeze(preMeasurementNodes),
  });
}

function hasBootIncarnationMismatch(preSnapshot, postSnapshot) {
  const pre = preSnapshot.bootIncarnation;
  const post = postSnapshot.bootIncarnation;
  if (pre === undefined && post === undefined) return false;
  return pre !== post;
}

function firstNonEmptyString(values, fallback) {
  for (const value of values) {
    if (typeof value === 'string' && value !== '') return value;
  }
  return fallback;
}

function resolveNodeState(node) {
  return node && typeof node.state === 'string' ?
    node.state : SCENARIO_B_TELEMETRY_NODE_STATE.UNREACHABLE;
}

function buildUnavailableNodeDelta(role, preNode, postNode, diffReason = null) {
  const pre = preNode || {};
  const post = postNode || {};
  const nodeId = firstNonEmptyString([post.nodeId, pre.nodeId], role.nodeId);
  const reason = firstNonEmptyString(
    [diffReason, post.reason, pre.reason, post.error, pre.error],
    'unavailable',
  );
  return objectFreeze({
    nodeId,
    address: role.address,
    comparable: false,
    preState: resolveNodeState(preNode),
    postState: resolveNodeState(postNode),
    reason,
  });
}

function pairNodeTelemetryWindow(role, preNode, postNode) {
  const bothAnswered = preNode?.state === SCENARIO_B_TELEMETRY_NODE_STATE.ANSWERED &&
    postNode?.state === SCENARIO_B_TELEMETRY_NODE_STATE.ANSWERED;
  if (!bothAnswered) {
    return {comparable: false, entry: buildUnavailableNodeDelta(role, preNode, postNode)};
  }
  if (hasBootIncarnationMismatch(preNode.snapshot, postNode.snapshot)) {
    return {
      comparable: false,
      entry: buildUnavailableNodeDelta(role, preNode, postNode, 'BOOT_INCARNATION_MISMATCH'),
    };
  }
  const diff = diffCallCellTelemetrySnapshots(postNode.snapshot, preNode.snapshot);
  if (diff.state !== CALL_CELL_TELEMETRY_DIFF_STATE.COMPARABLE) {
    return {
      comparable: false,
      entry: buildUnavailableNodeDelta(role, preNode, postNode, diff.reason),
    };
  }
  return {
    comparable: true,
    entry: objectFreeze({
      nodeId: postNode.nodeId,
      address: postNode.address,
      state: SCENARIO_B_TELEMETRY_NODE_STATE.ANSWERED,
      comparable: true,
      bootIncarnation: postNode.snapshot.bootIncarnation ?? null,
      telemetryEpoch: diff.telemetryEpoch,
      invocations: diff.invocations,
      coordination: diff.coordination,
      raftDurability: diff.raftDurability,
    }),
  };
}

function sumNumericField(records, field) {
  let total = 0;
  for (const record of records) {
    const value = record?.[field];
    if (numberIsFinite(value)) total += value;
  }
  return total;
}

function sumScalarFieldSet(records, fields) {
  const out = {};
  for (const field of fields) {
    out[field] = sumNumericField(records, field);
  }
  return out;
}

function sumBucketCounts(histograms) {
  const firstBuckets = histograms[0]?.bucketCounts;
  const bucketLength = arrayIsArray(firstBuckets) ? firstBuckets.length : 0;
  const summed = new Array(bucketLength).fill(0);
  for (const hist of histograms) {
    const buckets = hist?.bucketCounts;
    if (!arrayIsArray(buckets)) continue;
    for (let i = 0; i < bucketLength && i < buckets.length; i += 1) {
      if (numberIsFinite(buckets[i])) summed[i] += buckets[i];
    }
  }
  return objectFreeze(summed);
}

function sumCountHistograms(histograms) {
  return objectFreeze({
    count: sumNumericField(histograms, 'count'),
    sum: sumNumericField(histograms, 'sum'),
    bucketCounts: sumBucketCounts(histograms),
  });
}

function sumDurationHistograms(histograms) {
  return objectFreeze({
    count: sumNumericField(histograms, 'count'),
    sumMs: roundMs(sumNumericField(histograms, 'sumMs')) ?? 0,
    bucketCounts: sumBucketCounts(histograms),
  });
}

function mergeFailedByCode(invocationsList) {
  const counts = {};
  for (const inv of invocationsList) {
    const map = inv?.failedByCode;
    if (!isPlainRecord(map)) continue;
    for (const code of objectKeys(map)) {
      const value = map[code];
      if (!numberIsFinite(value) || value <= 0) continue;
      counts[code] = (objectHasOwn(counts, code) ? counts[code] : 0) + value;
    }
  }
  const sorted = {};
  for (const code of arraySort(objectKeys(counts), compareAsc)) {
    sorted[code] = counts[code];
  }
  return objectFreeze(sorted);
}

function aggregateClusterInvocations(comparableNodes) {
  const invocationsList = arrayMap(comparableNodes, (node) => node.invocations);
  const scalars = sumScalarFieldSet(invocationsList, INVOCATION_SCALAR_FIELDS);
  const histograms = {};
  for (const field of INVOCATION_COUNT_HISTOGRAM_FIELDS) {
    histograms[field] = sumCountHistograms(
      arrayMap(invocationsList, (inv) => inv.histograms[field]),
    );
  }
  for (const field of INVOCATION_DURATION_HISTOGRAM_FIELDS) {
    histograms[field] = sumDurationHistograms(
      arrayMap(invocationsList, (inv) => inv.histograms[field]),
    );
  }
  return objectFreeze({
    ...scalars,
    failedByCode: mergeFailedByCode(invocationsList),
    histograms: objectFreeze(histograms),
  });
}

function aggregateClusterCoordination(comparableNodes) {
  const coordList = arrayMap(comparableNodes, (node) => node.coordination);
  const writes = objectFreeze(
    sumScalarFieldSet(arrayMap(coordList, (c) => c.writes), COORDINATION_WRITE_FIELDS),
  );
  const reads = objectFreeze(
    sumScalarFieldSet(arrayMap(coordList, (c) => c.reads), COORDINATION_READ_FIELDS),
  );
  const phaseLatencyMs = {};
  for (const phase of COORDINATION_PHASES) {
    phaseLatencyMs[phase] = sumDurationHistograms(
      arrayMap(coordList, (c) => c.phaseLatencyMs[phase]),
    );
  }
  return objectFreeze({
    writes,
    reads,
    phaseLatencyMs: objectFreeze(phaseLatencyMs),
  });
}

function aggregateRaftByRole(raftDiffs) {
  const byRole = {};
  for (const roleKey of RAFT_ROLE_KEYS) {
    const buckets = arrayMap(raftDiffs, (d) => d.byRole[roleKey]);
    const counts = sumScalarFieldSet(buckets, RAFT_ROLE_COUNT_FIELDS);
    byRole[roleKey] = objectFreeze({
      ...counts,
      totalSyncMs: roundMs(sumNumericField(buckets, 'totalSyncMs')) ?? 0,
    });
  }
  return objectFreeze(byRole);
}

function aggregateRaftSync(raftDiffs, syncedCommitCount) {
  const syncRecords = arrayMap(raftDiffs, (d) => d.sync);
  const counts = sumScalarFieldSet(syncRecords, RAFT_SYNC_COUNT_FIELDS);
  const rawTotalMs = sumNumericField(syncRecords, 'totalMs');
  return objectFreeze({
    ...counts,
    totalMs: roundMs(rawTotalMs) ?? 0,
    meanSyncMs: counts.commitCount > 0 ? roundMs(rawTotalMs / counts.commitCount) : null,
    meanEntriesPerSyncedReady: syncedCommitCount > 0 ?
      roundMs(counts.batchedEntryCount / syncedCommitCount) : null,
    durationHistogram: sumDurationHistograms(
      arrayMap(syncRecords, (s) => s.durationHistogram),
    ),
    entriesPerSyncedReadyHistogram: sumCountHistograms(
      arrayMap(syncRecords, (s) => s.entriesPerSyncedReadyHistogram),
    ),
  });
}

function aggregateClusterRaftTotals(raftDiffs) {
  const groups = objectFreeze(
    sumScalarFieldSet(arrayMap(raftDiffs, (d) => d.groups), RAFT_GROUP_FIELDS),
  );
  const readies = objectFreeze(
    sumScalarFieldSet(arrayMap(raftDiffs, (d) => d.readies), RAFT_READY_FIELDS),
  );
  const sync = aggregateRaftSync(raftDiffs, readies.syncedCommitCount);
  const proposalRecords = arrayMap(raftDiffs, (d) => d.proposals);
  const proposals = objectFreeze({
    ...sumScalarFieldSet(proposalRecords, RAFT_PROPOSAL_FIELDS),
    batchSizeHistogram: sumCountHistograms(
      arrayMap(proposalRecords, (p) => p.batchSizeHistogram),
    ),
  });
  const inboundRecords = arrayMap(raftDiffs, (d) => d.inbound);
  const inbound = objectFreeze({
    ...sumScalarFieldSet(inboundRecords, RAFT_INBOUND_FIELDS),
    queuedDepthHistogram: sumCountHistograms(
      arrayMap(inboundRecords, (i) => i.queuedDepthHistogram),
    ),
  });
  const applyRecords = arrayMap(raftDiffs, (d) => d.applySlices);
  const applySlices = objectFreeze({
    txCount: sumNumericField(applyRecords, 'txCount'),
    entryCount: sumNumericField(applyRecords, 'entryCount'),
    totalMs: roundMs(sumNumericField(applyRecords, 'totalMs')) ?? 0,
  });
  const commitIndexWrites = objectFreeze({
    count: sumNumericField(arrayMap(raftDiffs, (d) => d.commitIndexWrites), 'count'),
  });
  const walRecords = arrayMap(raftDiffs, (d) => d.walCheckpoints);
  const walCheckpoints = objectFreeze({
    ...sumScalarFieldSet(walRecords, RAFT_WAL_COUNT_FIELDS),
    totalMs: roundMs(sumNumericField(walRecords, 'totalMs')) ?? 0,
  });
  return objectFreeze({
    groups,
    readies,
    sync,
    byRole: aggregateRaftByRole(raftDiffs),
    proposals,
    inbound,
    applySlices,
    commitIndexWrites,
    walCheckpoints,
  });
}

function summarizeClusterRaftDurability(comparableNodes, unavailableNodes, totalNodeCount) {
  const comparableRaftDiffs = [];
  const raftUnavailableNodes = arrayMap(unavailableNodes, (u) => objectFreeze({
    nodeId: u.nodeId,
    address: u.address,
    reason: u.reason,
  }));
  for (const node of comparableNodes) {
    if (node.raftDurability?.state === RAFT_DURABILITY_CENSUS_DIFF_STATE.COMPARABLE) {
      arrayPush(comparableRaftDiffs, node.raftDurability);
    } else {
      arrayPush(raftUnavailableNodes, objectFreeze({
        nodeId: node.nodeId,
        address: node.address,
        reason: node.raftDurability?.reason ?? 'raft_durability_incomparable',
      }));
    }
  }
  const measured = comparableRaftDiffs.length > 0;
  return objectFreeze({
    status: measured ?
      SCENARIO_B_TELEMETRY_STATUS.MEASURED :
      SCENARIO_B_TELEMETRY_STATUS.UNAVAILABLE,
    complete: comparableRaftDiffs.length === totalNodeCount,
    comparableNodeCount: comparableRaftDiffs.length,
    totalNodeCount,
    ...(measured ? {} : {
      reason: raftUnavailableNodes[0]?.reason || 'no_comparable_raft_durability_nodes',
    }),
    clusterTotals: measured ? aggregateClusterRaftTotals(comparableRaftDiffs) : null,
    unavailableNodes: objectFreeze(raftUnavailableNodes),
  });
}

function buildCallCellTelemetrySummary(roles, preMeasurementNodes, postMeasurementNodes) {
  const comparableNodes = [];
  const unavailableNodes = [];
  const perNode = [];
  for (let i = 0; i < roles.length; i += 1) {
    const paired = pairNodeTelemetryWindow(
      roles[i],
      preMeasurementNodes?.[i] ?? null,
      postMeasurementNodes[i] ?? null,
    );
    arrayPush(perNode, paired.entry);
    if (paired.comparable) {
      arrayPush(comparableNodes, paired.entry);
    } else {
      arrayPush(unavailableNodes, paired.entry);
    }
  }
  const measured = comparableNodes.length > 0;
  const clusterDelta = measured ? objectFreeze({
    invocations: aggregateClusterInvocations(comparableNodes),
    coordination: aggregateClusterCoordination(comparableNodes),
    raftDurability: summarizeClusterRaftDurability(
      comparableNodes, unavailableNodes, roles.length,
    ),
  }) : null;
  return objectFreeze({
    status: measured ?
      SCENARIO_B_TELEMETRY_STATUS.MEASURED :
      SCENARIO_B_TELEMETRY_STATUS.UNAVAILABLE,
    complete: comparableNodes.length === roles.length,
    comparableNodeCount: comparableNodes.length,
    totalNodeCount: roles.length,
    ...(measured ? {} : {reason: unavailableNodes[0]?.reason || 'no_comparable_nodes'}),
    clusterDelta,
    perNode: objectFreeze(perNode),
    unavailableNodes: objectFreeze(unavailableNodes),
  });
}

function collectScenarioBPartitionStats(scenarioBPartitions) {
  const nodesSet = new Set();
  const partitionsSet = new Set();
  const partitionCountByTable = {};
  const leadersSetByTable = {};
  for (const tableName of SCENARIO_B_TABLE_NAMES) {
    partitionCountByTable[tableName] = 0;
    leadersSetByTable[tableName] = new Set();
  }
  for (const partition of scenarioBPartitions) {
    const tableName = partition.tableName;
    partitionCountByTable[tableName] += 1;
    if (typeof partition.partitionId === 'string' && partition.partitionId !== '') {
      partitionsSet.add(partition.partitionId);
    }
    if (typeof partition.leaderNodeId === 'string' && partition.leaderNodeId !== '') {
      nodesSet.add(partition.leaderNodeId);
      leadersSetByTable[tableName].add(partition.leaderNodeId);
    }
  }
  return {nodesSet, partitionsSet, partitionCountByTable, leadersSetByTable};
}

function finalizePartitionLeadersAndMin(partitionCountByTable, leadersSetByTable) {
  const partitionLeadersByTable = {};
  let minPartitionsPerTable = Infinity;
  for (const tableName of SCENARIO_B_TABLE_NAMES) {
    const count = partitionCountByTable[tableName];
    if (count < minPartitionsPerTable) minPartitionsPerTable = count;
    partitionLeadersByTable[tableName] = objectFreeze(
      arraySort([...leadersSetByTable[tableName]], compareAsc),
    );
  }
  return {
    partitionLeadersByTable: objectFreeze(partitionLeadersByTable),
    minPartitionsPerTable: numberIsFinite(minPartitionsPerTable) ? minPartitionsPerTable : 0,
  };
}

function extractScenarioBPlacementFromBody(body, observedFromNode) {
  const partitionsById = body?.partitionsById;
  if (!isPlainRecord(partitionsById)) {
    return {ok: false, reason: 'malformed_partition_placement'};
  }
  const scenarioBPartitions = arrayFilter(
    objectValues(partitionsById),
    (p) => isPlainRecord(p) && arrayIncludes(SCENARIO_B_TABLE_NAMES, p.tableName),
  );
  if (scenarioBPartitions.length === 0) {
    return {ok: false, reason: 'no_scenario_b_partitions_observed'};
  }
  const {nodesSet, partitionsSet, partitionCountByTable, leadersSetByTable} =
    collectScenarioBPartitionStats(scenarioBPartitions);
  const distinctNodesEngaged = arraySort([...nodesSet], compareAsc);
  const distinctPartitionsTouched = arraySort([...partitionsSet], compareAsc);
  if (distinctNodesEngaged.length === 0 || distinctPartitionsTouched.length === 0) {
    return {ok: false, reason: 'no_partition_leaders_observed'};
  }
  const {partitionLeadersByTable, minPartitionsPerTable} =
    finalizePartitionLeadersAndMin(partitionCountByTable, leadersSetByTable);
  const observedPartitionPlacement = buildObservedPartitionPlacement({
    distinctNodesEngaged,
    distinctPartitionsTouched,
    partitionLeadersByTable,
  });
  return {
    ok: true,
    value: objectFreeze({
      status: SCENARIO_B_TELEMETRY_STATUS.MEASURED,
      source: PARTITION_PLACEMENT_ADMIN_PATH,
      observedFromNode,
      observedPartitionPlacement,
      partitionCountByTable: objectFreeze(partitionCountByTable),
      minPartitionsPerTable,
      totalScenarioBPartitions: scenarioBPartitions.length,
    }),
  };
}

function failureReasonFromPlacementResponse(response) {
  const status = response ? response.status : null;
  if (status === HTTP_NOT_FOUND) return 'HTTP_NOT_FOUND';
  if (numberIsSafeInteger(status) && status !== HTTP_OK) return `HTTP_${status}`;
  if (isTimedOutResponse(response)) return 'TIMED_OUT';
  return nonEmptyString(response?.error, 'partition_placement_unavailable');
}

async function fetchPlacementFromRole(role, {fetchHttpJson, port, timeoutMs}) {
  const url = `http://${role.address}:${port}${PARTITION_PLACEMENT_ADMIN_PATH}`;
  let response;
  try {
    response = await fetchHttpJson({
      nodeId: role.nodeId,
      address: role.address,
      url,
      timeoutMs,
    });
  } catch (error) {
    return {ok: false, reason: String(error?.message || error)};
  }
  const status = response ? response.status : null;
  const body = extractResponseBody(response);
  if (status !== HTTP_OK || !body) {
    return {ok: false, reason: failureReasonFromPlacementResponse(response)};
  }
  return extractScenarioBPlacementFromBody(body, nonEmptyString(body.nodeId, role.nodeId));
}

async function capturePostWindowPartitionPlacement(roles, rt) {
  let lastReason = 'partition_placement_unavailable';
  for (const role of roles) {
    const attempt = await fetchPlacementFromRole(role, rt);
    if (attempt.ok) return attempt.value;
    lastReason = attempt.reason;
  }
  return objectFreeze({
    status: SCENARIO_B_TELEMETRY_STATUS.UNAVAILABLE,
    source: PARTITION_PLACEMENT_ADMIN_PATH,
    reason: lastReason,
  });
}

/**
 * Capture post-window Call Cell + paired A6 Raft durability deltas and live
 * Scenario B partition placement against a prior `captureScenarioBPreWindowTelemetry`
 * baseline.
 *
 * @param {Object|null} preCapture
 * @param {Object} [runtime]
 * @return {Promise<Object|null>}
 */
async function captureScenarioBPostWindowTelemetry(preCapture, runtime = {}) {
  if (!preCapture || !arrayIsArray(preCapture.roles) || preCapture.roles.length === 0) {
    return null;
  }
  const rt = resolveTelemetryRuntime(runtime);
  const startedAtMs = rt.clock();
  const postMeasurementNodes = await Promise.all(
    arrayMap(preCapture.roles, (role) => fetchCallCellSnapshotForRole(role, rt)),
  );
  const callCellTelemetry = buildCallCellTelemetrySummary(
    preCapture.roles,
    preCapture.preMeasurementNodes,
    postMeasurementNodes,
  );
  const partitionPlacement = await capturePostWindowPartitionPlacement(preCapture.roles, rt);
  const postWindowCaptureElapsedMs = roundMs(Math.max(0, rt.clock() - startedAtMs)) ?? 0;
  return objectFreeze({
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    preCapturedAt: preCapture.capturedAt,
    postCapturedAt: isoFromClock(rt.clock),
    preWindowCaptureElapsedMs: preCapture.preWindowCaptureElapsedMs,
    postWindowCaptureElapsedMs,
    callCellTelemetry,
    partitionPlacement,
  });
}

export {
  SCENARIO_B_TELEMETRY_NODE_STATE,
  SCENARIO_B_TELEMETRY_STATUS,
  captureScenarioBPostWindowTelemetry,
  captureScenarioBPreWindowTelemetry,
};
