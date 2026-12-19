// The identity of every operation the placement admission applier admits
// (quest replica-placement-admission-owner, design section 2.5 step 8): its
// operation_id is minted from the committed entry's apply index, unique by
// construction and identical on every replica, so it never collides with a
// retained terminal row; the new replica's replica_id is derived from that
// operation_id by the one digest rule (absorbed from the coordinator's
// REPLACE intent identity, which delegates here until it is deleted).
import {createHash} from 'node:crypto';
import {OperationType} from '../rebalancer/replica-operation-progress.js';
import {PLACEMENT_OPERATION_ID_PREFIX, PLACEMENT_OPERATION_ID_SEPARATOR} from
  '../rebalancer/replica-placement-owner-constants.js';

const REPLICA_ID_PREFIX = 'replace-replica-';
const HASH_ALGORITHM = 'sha256';
const HASH_ENCODING = 'hex';
const ID_DIGEST_LENGTH = 32;

/**
 * @param {string} partitionId - The admitted operation's partition_id.
 * @param {number} applyIndex - The committed entry's log index.
 * @param {number} ordinal - The row's position in the admitted set.
 * @return {string} pl-<partitionId>-<applyIndex>-<n>.
 */
function placementOperationIdOf(partitionId, applyIndex, ordinal) {
  return `${PLACEMENT_OPERATION_ID_PREFIX}${partitionId}` +
    `${PLACEMENT_OPERATION_ID_SEPARATOR}${applyIndex}` +
    `${PLACEMENT_OPERATION_ID_SEPARATOR}${ordinal}`;
}

function placementOperationPositionOf(operationId, partitionId) {
  if (typeof operationId !== 'string' || typeof partitionId !== 'string') return null;
  const prefix = `${PLACEMENT_OPERATION_ID_PREFIX}${partitionId}${PLACEMENT_OPERATION_ID_SEPARATOR}`;
  if (!operationId.startsWith(prefix)) return null;
  const [applyIndex, ordinal] = operationId.slice(prefix.length)
    .split(PLACEMENT_OPERATION_ID_SEPARATOR).map(Number);
  return Number.isSafeInteger(applyIndex) && applyIndex > 0 &&
    Number.isSafeInteger(ordinal) && ordinal >= 0 &&
    placementOperationIdOf(partitionId, applyIndex, ordinal) === operationId ?
    {index: applyIndex, ordinal} : null;
}

function isPlacementOperationForPartition(operationId, partitionId) {
  return placementOperationPositionOf(operationId, partitionId) !== null;
}

/**
 * The replica identity an operation creates, derived from its operation id.
 * @param {string} operationId - The operation id.
 * @return {string} The replica id.
 */
function placementReplicaIdOf(operationId) {
  return REPLICA_ID_PREFIX + createHash(HASH_ALGORITHM).update(operationId)
    .digest(HASH_ENCODING).slice(0, ID_DIGEST_LENGTH);
}

function isCanonicalRuntimeTarget(targetNodeId) {
  return typeof targetNodeId === 'string' && targetNodeId.length > 0 &&
    targetNodeId === targetNodeId.trim();
}

// Include terminal rows. A competing placement can both start and finish
// between the proposal's ledger observation and this command's apply.
const RUNTIME_TARGET_CLAIMS = 'runtimeTargetClaims';
// Explicit committed policy discriminator for disjoint-host concurrent
// RUNTIME_SERVICE ADDs. Historical commands without this key keep strict
// entity-serialized replay semantics (REFUSED / PARTITION_BUSY).
const RUNTIME_CONCURRENT_ADD_POLICY = 'runtimeConcurrentAddPolicy';
const RUNTIME_CONCURRENT_ADD_POLICY_DISJOINT_HOST = 'disjoint-host';
function runtimeTargetClaimsDigest(entityId, targetNodeId, rows) {
  const claims = rows.filter((row) => row.target_node_id === targetNodeId &&
    (row.type === OperationType.ADD || row.type === OperationType.REPLACE))
    .map((row) => JSON.stringify([row.operation_id, row.type, row.replica_id,
      row.workflow_step, row.status, row.completed_at])).sort();
  return createHash(HASH_ALGORITHM).update(JSON.stringify([entityId, targetNodeId, claims]))
    .digest(HASH_ENCODING);
}

export {
  RUNTIME_CONCURRENT_ADD_POLICY, RUNTIME_CONCURRENT_ADD_POLICY_DISJOINT_HOST,
  RUNTIME_TARGET_CLAIMS, isCanonicalRuntimeTarget, runtimeTargetClaimsDigest,
  isPlacementOperationForPartition, placementOperationIdOf,
  placementOperationPositionOf, placementReplicaIdOf,
};
