/**
 * Data-affinity weights for a runtime service at TWO granularities
 * (service↔data affinity placement epic — the production A[s][p] join).
 *
 * Aggregates the CDC-propagated `service_partition_access` rows for one
 * service across nodes (staleness-bounded), then joins each accessed
 * partition to the placement coordinates the kernel scores:
 *   - NODE weights (the primary nearness coordinate): READ counts
 *     credit every node hosting an ACTIVE replica of the partition
 *     (local reads never leave the node); WRITE counts credit the
 *     partition LEADER's node. This is what "code moves to its data"
 *     means inside a single latency group.
 *   - GROUP weights (the coarse outer term for multi-latency-domain
 *     clusters): the same credits collapsed to the nodes' latency
 *     groups. Latency groups exist for CDC fan-out efficiency; for
 *     placement they only express "don't cross a latency domain", not
 *     within-domain nearness.
 * Weights are normalized so the best entry is 1 and the rest are
 * proportional — the shape `buildDataAffinityContext` expects on
 * `policy.dataAffinity.{groupWeights,nodeWeights}`. No fresh
 * attribution, or no joinable partitions, yields empty objects (the
 * DATA_AFFINITY dimension family then stays gated off).
 */

import {
  COLUMN,
  SERVICE_PARTITION_ACCESS_COL as SPA_COL,
  SERVICE_PARTITION_ACCESS_KIND,
  SERVICE_STATUS,
  SERVICE_TYPE,
  TABLES,
  UNIFIED_SERVICE_TYPE,
} from '../constants/index.js';
import {
  PLACEMENT_OWNER_DATA_AFFINITY_SCORE,
} from './placement-owner-constants.js';
import {isHealthyReplicaRecord} from './placement-owner-evidence.js';
import {
  runtimeServiceReplicaBelongsToEntity,
} from './runtime-service-replica-identity.js';

// Rows older than this are ignored: ~4 publish windows (publisher
// default 30s), so a departed or wedged node's stale counts age out of
// the matrix instead of steering placement forever.
const SERVICE_PARTITION_ACCESS_MAX_AGE_MS = 120000;
const CANONICAL_PUBLISH_WINDOW_MS = 30000;
const MIN_RATE_WINDOW_MS = 1000;
const MAX_SLIDING_WINDOWS_PER_NODE = 4;
const MAX_TRACKED_PUBLISHER_NODES = 1024;
const INITIAL_SWEEP_MIN_WINDOWS = 2;

function createServiceDataAffinityHistory(serviceId = '') {
  return {
    serviceId,
    byNode: new Map(),
  };
}

function parseAccessJson(row) {
  try {
    const parsed = JSON.parse(row?.[SPA_COL.ACCESS_JSON]);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ?
      parsed :
      {};
  } catch (_error) {
    return {};
  }
}

function readRowWindowDurationMs(row, maxAgeMs) {
  const publishedAt = Number(row?.[SPA_COL.PUBLISHED_AT]);
  const windowStartedAt = Number(row?.[SPA_COL.WINDOW_STARTED_AT]);
  if (
    Number.isFinite(publishedAt) &&
    Number.isFinite(windowStartedAt) &&
    publishedAt > windowStartedAt
  ) {
    return Math.min(publishedAt - windowStartedAt, maxAgeMs);
  }
  return 0;
}

function computeWindowRateScale(totalDurationMs) {
  return totalDurationMs >= MIN_RATE_WINDOW_MS ?
    CANONICAL_PUBLISH_WINDOW_MS / totalDurationMs :
    1;
}

// Coherent-cohort freshness: if at least one row for the service is within
// [nowMs - maxAgeMs], anchor the cohort window to min(newestPublishedAt, nowMs)
// - maxAgeMs so staggered 30s publishers from the same traffic burst stay
// together and expire atomically on idle cooldown (no torn-cliff skew).
function readFreshCohortRows(cache, serviceId, nowMs, maxAgeMs) {
  const serviceRows = cache.filter(
    TABLES.SERVICE_PARTITION_ACCESS,
    (row) =>
      row?.[SPA_COL.SERVICE_ID] === serviceId &&
      Number.isFinite(Number(row?.[SPA_COL.PUBLISHED_AT])),
  ) || [];
  const cutoffMs = nowMs - maxAgeMs;
  let newestPublishedAt = Number.NEGATIVE_INFINITY;
  for (const row of serviceRows) {
    const publishedAt = Number(row[SPA_COL.PUBLISHED_AT]);
    if (publishedAt >= cutoffMs && publishedAt > newestPublishedAt) {
      newestPublishedAt = publishedAt;
    }
  }
  if (!Number.isFinite(newestPublishedAt)) {
    return {rows: [], cohortCutoffMs: cutoffMs};
  }
  const cohortCutoffMs = Math.min(newestPublishedAt, nowMs) - maxAgeMs;
  const rows = serviceRows.filter(
    (row) => Number(row[SPA_COL.PUBLISHED_AT]) >= cohortCutoffMs,
  );
  return {rows, cohortCutoffMs};
}

function addScaledPartitionCounts(countsByPartition, parsedCounts, scale) {
  for (const [partitionId, counts] of Object.entries(parsedCounts)) {
    const entry = countsByPartition.get(partitionId) || {
      [SERVICE_PARTITION_ACCESS_KIND.READ]: 0,
      [SERVICE_PARTITION_ACCESS_KIND.WRITE]: 0,
    };
    for (const kind of Object.values(SERVICE_PARTITION_ACCESS_KIND)) {
      const count = counts?.[kind];
      if (Number.isFinite(count) && count > 0) {
        entry[kind] += count * scale;
      }
    }
    countsByPartition.set(partitionId, entry);
  }
}

function readPublisherKey(row, index) {
  const nodeId = row?.[SPA_COL.NODE_ID];
  if (typeof nodeId === 'string' && nodeId.length > 0) {
    return nodeId;
  }
  const accessId = row?.[SPA_COL.ACCESS_ID];
  if (typeof accessId === 'string' && accessId.length > 0) {
    return accessId;
  }
  return `row-${index}`;
}

function ingestRowIntoHistory(history, row, index, cohortCutoffMs, maxAgeMs) {
  const key = readPublisherKey(row, index);
  const publishedAt = Number(row[SPA_COL.PUBLISHED_AT]);
  const rawJson = String(row?.[SPA_COL.ACCESS_JSON] || '');
  const durationMs = readRowWindowDurationMs(row, maxAgeMs);
  const existing = history.byNode.get(key) || [];
  const last = existing[existing.length - 1];
  if (!last || publishedAt > last.publishedAt) {
    existing.push({
      publishedAt,
      durationMs,
      rawJson,
      counts: parseAccessJson(row),
    });
  } else if (publishedAt === last.publishedAt && rawJson !== last.rawJson) {
    existing[existing.length - 1] = {
      publishedAt,
      durationMs,
      rawJson,
      counts: parseAccessJson(row),
    };
  }
  const retained = existing
    .filter((entry) => entry.publishedAt >= cohortCutoffMs)
    .slice(-MAX_SLIDING_WINDOWS_PER_NODE);
  if (!history.byNode.has(key) &&
      history.byNode.size >= MAX_TRACKED_PUBLISHER_NODES) {
    const oldestKey = history.byNode.keys().next().value;
    if (oldestKey !== undefined) {
      history.byNode.delete(oldestKey);
    }
  }
  history.byNode.set(key, retained);
}

function aggregateSlidingHistoryCounts(history, cohortCutoffMs) {
  const countsByPartition = new Map();
  const publishingNodeIds = new Set();
  let maxWindowsObserved = 0;
  for (const [nodeId, entries] of history.byNode.entries()) {
    const freshEntries = entries.filter(
      (entry) => entry.publishedAt >= cohortCutoffMs,
    );
    if (freshEntries.length === 0) {
      history.byNode.delete(nodeId);
      continue;
    }
    history.byNode.set(nodeId, freshEntries);
    publishingNodeIds.add(nodeId);
    if (freshEntries.length > maxWindowsObserved) {
      maxWindowsObserved = freshEntries.length;
    }
    let totalDurationMs = 0;
    for (const entry of freshEntries) {
      totalDurationMs += entry.durationMs;
    }
    const scale = computeWindowRateScale(totalDurationMs);
    for (const entry of freshEntries) {
      addScaledPartitionCounts(countsByPartition, entry.counts, scale);
    }
  }
  return {countsByPartition, publishingNodeIds, maxWindowsObserved};
}

function sumFreshPartitionCounts(cache, serviceId, nowMs, maxAgeMs, history) {
  const {rows, cohortCutoffMs} = readFreshCohortRows(
    cache, serviceId, nowMs, maxAgeMs,
  );
  if (history && typeof history === 'object' && history.byNode instanceof Map) {
    if (history.serviceId !== serviceId || rows.length === 0) {
      history.serviceId = serviceId;
      history.byNode.clear();
    }
    if (rows.length === 0) {
      return {
        countsByPartition: new Map(),
        publishingNodeIds: new Set(),
        maxWindowsObserved: 0,
      };
    }
    rows.forEach((row, index) => {
      ingestRowIntoHistory(history, row, index, cohortCutoffMs, maxAgeMs);
    });
    return aggregateSlidingHistoryCounts(history, cohortCutoffMs);
  }
  const countsByPartition = new Map();
  const publishingNodeIds = new Set();
  rows.forEach((row, index) => {
    publishingNodeIds.add(readPublisherKey(row, index));
    const scale = computeWindowRateScale(
      readRowWindowDurationMs(row, maxAgeMs),
    );
    addScaledPartitionCounts(countsByPartition, parseAccessJson(row), scale);
  });
  return {
    countsByPartition,
    publishingNodeIds,
    maxWindowsObserved: rows.length > 0 ? 1 : 0,
  };
}

function resolveAccessedTableHolderNodeIds(cache, countsByPartition) {
  const accessedTableIds = new Set();
  for (const partitionId of countsByPartition.keys()) {
    const partitionRow = cache.get(TABLES.PARTITIONS, partitionId);
    const tableId = partitionRow?.[COLUMN.TABLE_ID];
    if (typeof tableId === 'string' && tableId.length > 0) {
      accessedTableIds.add(tableId);
    }
  }
  if (accessedTableIds.size === 0) {
    return new Set();
  }
  const tablePartitions = cache.filter(
    TABLES.PARTITIONS,
    (row) => accessedTableIds.has(row?.[COLUMN.TABLE_ID]),
  ) || [];
  const tablePartitionIds = new Set(
    tablePartitions
      .map((row) => row?.[COLUMN.PARTITION_ID])
      .filter(Boolean),
  );
  if (tablePartitionIds.size === 0) {
    return new Set();
  }
  const replicaRows = cache.filter(
    TABLES.SERVICES,
    (service) =>
      service?.[COLUMN.SERVICE_TYPE] === SERVICE_TYPE.PARTITION &&
      service?.[COLUMN.STATUS] === SERVICE_STATUS.ACTIVE &&
      tablePartitionIds.has(service?.[COLUMN.PARTITION_ID]) &&
      service?.[COLUMN.NODE_ID],
  ) || [];
  return new Set(replicaRows.map((row) => row[COLUMN.NODE_ID]));
}

// During the very first staggered publish sweep (before any publisher has
// completed >= 2 windows), avoid evicting a healthy incumbent that hosts
// active partitions of the accessed table(s) solely because its own first 30s
// flush has not arrived yet.
function isAwaitingInitialIncumbentFlush({
  cache,
  countsByPartition,
  nodeWeights,
  incumbentNodeIds,
  publishingNodeIds,
  maxWindowsObserved,
}) {
  if (
    maxWindowsObserved >= INITIAL_SWEEP_MIN_WINDOWS ||
    !Array.isArray(incumbentNodeIds) ||
    incumbentNodeIds.length === 0 ||
    countsByPartition.size === 0
  ) {
    return false;
  }
  const retentionMargin =
    PLACEMENT_OWNER_DATA_AFFINITY_SCORE.INCUMBENT_MOVEMENT_COST /
    PLACEMENT_OWNER_DATA_AFFINITY_SCORE.NODE_AFFINITY_WEIGHT;
  const atRiskUnpublished = incumbentNodeIds.filter(
    (nodeId) =>
      (nodeWeights[nodeId] || 0) < 1 - retentionMargin &&
      !publishingNodeIds.has(nodeId),
  );
  if (atRiskUnpublished.length === 0) {
    return false;
  }
  const tableHolderNodeIds = resolveAccessedTableHolderNodeIds(
    cache,
    countsByPartition,
  );
  return atRiskUnpublished.some((nodeId) => tableHolderNodeIds.has(nodeId));
}

function resolveNodeGroupId(cache, nodeId) {
  if (!nodeId) {
    return null;
  }
  const nodeRow = cache.get(TABLES.NODES, nodeId);
  return nodeRow?.[COLUMN.LATENCY_GROUP_ID] || null;
}

function resolvePartitionReplicaNodeIds(cache, partitionId) {
  const replicaRows = cache.filter(
    TABLES.SERVICES,
    (service) =>
      service?.[COLUMN.PARTITION_ID] === partitionId &&
      service?.[COLUMN.SERVICE_TYPE] === SERVICE_TYPE.PARTITION &&
      service?.[COLUMN.STATUS] === SERVICE_STATUS.ACTIVE &&
      service?.[COLUMN.NODE_ID],
  ) || [];
  const nodeIds = new Set();
  for (const replica of replicaRows) {
    nodeIds.add(replica[COLUMN.NODE_ID]);
  }
  return nodeIds;
}

function resolvePartitionLeaderNodeId(cache, partitionId) {
  const partitionRow = cache.get(TABLES.PARTITIONS, partitionId);
  return partitionRow?.[COLUMN.LEADER_NODE_ID] || null;
}

function accumulateAffinityScores(cache, countsByPartition) {
  const scoreByNode = new Map();
  const scoreByGroup = new Map();
  const addScore = (map, key, score) => {
    if (key && score > 0) {
      map.set(key, (map.get(key) || 0) + score);
    }
  };
  const creditNode = (nodeId, score) => {
    addScore(scoreByNode, nodeId, score);
    addScore(scoreByGroup, resolveNodeGroupId(cache, nodeId), score);
  };
  for (const [partitionId, counts] of countsByPartition) {
    const readCount = counts[SERVICE_PARTITION_ACCESS_KIND.READ];
    if (readCount > 0) {
      for (const nodeId of
        resolvePartitionReplicaNodeIds(cache, partitionId)) {
        creditNode(nodeId, readCount);
      }
    }
    creditNode(
      resolvePartitionLeaderNodeId(cache, partitionId),
      counts[SERVICE_PARTITION_ACCESS_KIND.WRITE],
    );
  }
  return {scoreByNode, scoreByGroup};
}

function normalizeScores(scoreByKey) {
  let maxScore = 0;
  for (const score of scoreByKey.values()) {
    maxScore = Math.max(maxScore, score);
  }
  if (maxScore <= 0) {
    return {};
  }
  const weights = {};
  for (const [key, score] of scoreByKey) {
    weights[key] = score / maxScore;
  }
  return weights;
}

function resolveHealthyRuntimeServiceIncumbentNodeIds(cache, serviceId) {
  const replicaRows = cache.filter(
    TABLES.SERVICES,
    (service) =>
      service?.[COLUMN.SERVICE_TYPE] === UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE &&
      runtimeServiceReplicaBelongsToEntity(
        service?.[COLUMN.SERVICE_ID],
        serviceId,
      ) &&
      isHealthyReplicaRecord(service),
  ) || [];
  return [...new Set(replicaRows.map((row) => row[COLUMN.NODE_ID]))];
}

/**
 * Build normalized affinity weights for a service at both placement
 * granularities.
 * @param {Object} options
 * @param {Object} options.systemTableCache - Node-local system cache.
 * @param {string} options.serviceId - Runtime service id.
 * @param {number} options.nowMs - Current time (injectable).
 * @param {number} [options.maxAgeMs] - Attribution staleness bound.
 * @param {Object} [options.history] - Optional per-rebalancer sliding-window
 *   history created by `createServiceDataAffinityHistory`.
 * @param {boolean} [options.guardInitialIncumbentFlush] - When true, flags
 *   partial first-sweep attribution while active table-holding incumbents
 *   have not yet had a publish cycle.
 * @return {{nodeWeights: Object, groupWeights: Object,
 *   awaitingInitialIncumbentFlush?: boolean}} weights in (0..1] keyed by
 *   nodeId / latencyGroupId; both empty when no fresh joinable attribution
 *   exists.
 */
function buildServiceDataAffinityWeights(options = {}) {
  const cache = options.systemTableCache;
  const serviceId = options.serviceId;
  if (!cache || typeof cache.filter !== 'function' ||
      typeof cache.get !== 'function' || !serviceId) {
    return {
      nodeWeights: {},
      groupWeights: {},
      awaitingInitialIncumbentFlush: false,
    };
  }
  const maxAgeMs =
    Number.isFinite(options.maxAgeMs) && options.maxAgeMs > 0 ?
      options.maxAgeMs :
      SERVICE_PARTITION_ACCESS_MAX_AGE_MS;
  const {
    countsByPartition,
    publishingNodeIds,
    maxWindowsObserved,
  } = sumFreshPartitionCounts(
    cache,
    serviceId,
    options.nowMs,
    maxAgeMs,
    options.history,
  );
  const {scoreByNode, scoreByGroup} =
    accumulateAffinityScores(cache, countsByPartition);
  const nodeWeights = normalizeScores(scoreByNode);
  const groupWeights = normalizeScores(scoreByGroup);
  const awaitingInitialIncumbentFlush =
    options.guardInitialIncumbentFlush === true &&
    isAwaitingInitialIncumbentFlush({
      cache,
      countsByPartition,
      nodeWeights,
      incumbentNodeIds: resolveHealthyRuntimeServiceIncumbentNodeIds(
        cache,
        serviceId,
      ),
      publishingNodeIds,
      maxWindowsObserved,
    });
  return {
    nodeWeights,
    groupWeights,
    awaitingInitialIncumbentFlush,
  };
}

/**
 * Group-weights-only view (kept for the group-granular callers/tests).
 * @param {Object} options - Same as buildServiceDataAffinityWeights.
 * @return {Object} `{latencyGroupId: weight in (0..1]}`.
 */
function buildServiceDataAffinityGroupWeights(options = {}) {
  return buildServiceDataAffinityWeights(options).groupWeights;
}

export {
  buildServiceDataAffinityGroupWeights,
  buildServiceDataAffinityWeights,
  createServiceDataAffinityHistory,
};
