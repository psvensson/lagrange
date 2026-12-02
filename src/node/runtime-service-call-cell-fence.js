/**
 * Partition-topology fence re-assertion and bounded per-handler invocation
 * parameter fence for Call Cell execution on the target node.
 */

import {SYSTEM_TABLE_NAME} from
  '../bootstrap/system-table-schemas-constants.js';
import {
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
  CallCellRoutingError,
  parseCallInvocationIdentity,
} from '../service/call-cell-routing-contract.js';
import {
  createBoundedParameterFence,
} from '../service/call-invoker-retry-policy.js';

const PARTITION_STATE_NORMAL = 'NORMAL';
const CALL_CELL_FENCE_MESSAGE = Object.freeze({
  PARAMETER_RETRY_CONFLICT:
    'Call Cell retry or slot dispatch changed selector parameters under an ' +
    'existing invocation identity',
  PARTITION_FENCE_STALE:
    'Call Cell shard partition ownership or topology epoch moved after ' +
    'dispatch',
});

function lookupFenceTableByKey(cache, key) {
  if (!key) return null;
  return cache.get?.(SYSTEM_TABLE_NAME.TABLES, key) || null;
}

function matchesFenceTableRow(row, tableId, tableName) {
  if (!row) return false;
  return (Boolean(tableId) && row.table_id === tableId) ||
    (Boolean(tableName) && row.table_name === tableName);
}

function readFenceTableRow(cache, partitionRow) {
  if (!partitionRow || !cache) return null;
  const direct = lookupFenceTableByKey(cache, partitionRow.table_id) ||
    lookupFenceTableByKey(cache, partitionRow.table_name);
  if (direct) return direct;
  return cache.find?.(
    SYSTEM_TABLE_NAME.TABLES,
    (row) => matchesFenceTableRow(
      row, partitionRow.table_id, partitionRow.table_name,
    ),
  ) || null;
}

function resolveActivePartitionVersion(tableRow, fence) {
  if (tableRow && tableRow.active_partition_version !== undefined) {
    return Number(tableRow.active_partition_version);
  }
  return Number(fence.activePartitionVersion ?? 1);
}

function currentFenceShape(partitionRow, tableRow, fence) {
  return {
    activePartitionVersion: resolveActivePartitionVersion(tableRow, fence),
    hostNodeId: partitionRow?.leader_node_id ?? null,
    partitionRow,
    partitionState: String(
      partitionRow?.state ?? PARTITION_STATE_NORMAL,
    ).trim().toUpperCase(),
    partitionVersion: Number(partitionRow?.partition_version ?? 1),
  };
}

function readCurrentPartitionFence(handler, payload, fence) {
  const cache = handler.systemTableCache;
  const partitionRow = cache?.get?.(
    SYSTEM_TABLE_NAME.PARTITIONS, payload.partitionId) || null;
  return currentFenceShape(
    partitionRow, readFenceTableRow(cache, partitionRow), fence);
}

function partitionFenceIsStale(handler, fence, current) {
  return !current.partitionRow ||
    current.hostNodeId !== fence.hostNodeId ||
    fence.hostNodeId !== handler.nodeId ||
    current.partitionState !== PARTITION_STATE_NORMAL ||
    current.partitionVersion !== Number(fence.partitionVersion ?? 1) ||
    current.activePartitionVersion !==
      Number(fence.activePartitionVersion ?? 1);
}

function assertPartitionFenceCurrent(handler, payload) {
  const fence = payload?.partitionFence;
  if (!fence || typeof fence !== 'object') return;
  const current = readCurrentPartitionFence(handler, payload, fence);
  if (partitionFenceIsStale(handler, fence, current)) {
    throw new CallCellRoutingError(
      CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      `${CALL_CELL_FENCE_MESSAGE.PARTITION_FENCE_STALE}: ` +
        `${payload.partitionId}`,
      {
        classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
        preserveReplicaState: true,
      },
    );
  }
}

function getHandlerParameterFence(handler) {
  if (!handler._callCellParameterFence) {
    handler._callCellParameterFence = createBoundedParameterFence();
  }
  return handler._callCellParameterFence;
}

function acquireHandlerInvocationParameterFence(
  handler,
  securityContext,
  invocation,
  route,
  userArgumentsJson,
  verifiedParameters,
) {
  const fence = getHandlerParameterFence(handler);
  const {baseInvocationId} = parseCallInvocationIdentity(invocation.id);
  const key = `${securityContext.tenantId}:${baseInvocationId}`;
  const current = {
    arguments: userArgumentsJson,
    bindingVersionId: route.bindingVersionId ?? null,
    intentDigest: invocation.intentDigest,
    parametersDigest: verifiedParameters.parametersDigest,
  };
  const isEqual = (existing, candidate) =>
    existing.arguments === candidate.arguments &&
    existing.bindingVersionId === candidate.bindingVersionId &&
    existing.intentDigest === candidate.intentDigest &&
    existing.parametersDigest === candidate.parametersDigest;
  return fence.acquire(
    key,
    current,
    isEqual,
    () => new CallCellRoutingError(
      CALL_CELL_ROUTE_ERROR_CODE.INVALID_ARGUMENTS,
      CALL_CELL_FENCE_MESSAGE.PARAMETER_RETRY_CONFLICT,
    ),
  );
}

export {
  acquireHandlerInvocationParameterFence,
  assertPartitionFenceCurrent,
};
