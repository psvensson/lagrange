/**
 * Partition-topology fence re-assertion and bounded per-handler invocation
 * parameter fence for Call Cell execution on the target node.
 */

import {
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
  CALL_CELL_STALE_KIND,
  CallCellRoutingError,
  parseCallInvocationIdentity,
} from '../service/call-cell-routing-contract.js';
import {
  createBoundedParameterFence,
} from '../service/call-invoker-retry-policy.js';

const PARTITION_STATE_NORMAL = 'NORMAL';
const CALL_CELL_FENCE_DIAGNOSTIC = Object.freeze({
  ABSENT: 'none',
  PARTITION_ROW_MISSING: 'partition_row_missing',
});
const CALL_CELL_FENCE_MESSAGE = Object.freeze({
  PARAMETER_RETRY_CONFLICT:
    'Call Cell retry or slot dispatch changed selector parameters under an ' +
    'existing invocation identity',
  PARTITION_FENCE_STALE:
    'Call Cell shard partition ownership or topology epoch moved after ' +
    'dispatch',
});

function currentFenceShape(partitionRow, hostNodeId, activePartitionVersion) {
  return {
    activePartitionVersion,
    hostNodeId,
    partitionRow,
    partitionState: String(
      partitionRow?.state ?? PARTITION_STATE_NORMAL,
    ).trim().toUpperCase(),
    partitionVersion: Number(partitionRow?.partition_version ?? 1),
  };
}

function readFenceTableInfo(engine, partitionRow) {
  if (!partitionRow) return null;
  const tableRef = partitionRow.table_name || partitionRow.table_id;
  return tableRef ? engine.getTableInfo(tableRef) || null : null;
}

function readCurrentPartitionFence(handler, payload) {
  const engine = handler?.cdcIntegrationService?.sqlQueryEngine;
  const queryExecutor = engine?.queryExecutor;
  if (!queryExecutor) {
    return currentFenceShape(null, null, null);
  }
  const partitionRow =
    queryExecutor.getPartitionRecord(payload.partitionId) || null;
  const leaderState =
    queryExecutor.getCanonicalPartitionLeaderRoutingState(payload.partitionId);
  const tableRow = readFenceTableInfo(engine, partitionRow);
  return currentFenceShape(
    partitionRow,
    leaderState?.canonicalLeaderNodeId ?? null,
    engine.resolveActivePartitionVersion(tableRow),
  );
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

function formatFenceMismatchDetail(handler, fence, current) {
  if (!current.partitionRow) {
    return CALL_CELL_FENCE_DIAGNOSTIC.PARTITION_ROW_MISSING;
  }
  const absent = CALL_CELL_FENCE_DIAGNOSTIC.ABSENT;
  return `host=${current.hostNodeId ?? absent} fenceHost=${fence.hostNodeId ?? absent} ` +
    `node=${handler.nodeId ?? absent} state=${current.partitionState} ` +
    `ver=${current.partitionVersion}/${current.activePartitionVersion ?? absent} ` +
    `fenceVer=${fence.partitionVersion ?? 1}/${fence.activePartitionVersion ?? 1}`;
}

function assertPartitionFenceCurrent(handler, payload) {
  const fence = payload?.partitionFence;
  if (!fence || typeof fence !== 'object') return;
  const current = readCurrentPartitionFence(handler, payload);
  if (partitionFenceIsStale(handler, fence, current)) {
    throw new CallCellRoutingError(
      CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      `${CALL_CELL_FENCE_MESSAGE.PARTITION_FENCE_STALE}: ` +
        `${payload.partitionId} (${formatFenceMismatchDetail(handler, fence, current)})`,
      {
        classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
        preserveReplicaState: true,
        staleKind: CALL_CELL_STALE_KIND.PARTITION_FENCE,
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
