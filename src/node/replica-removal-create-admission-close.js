/**
 * Owner contract:
 * Owner: the replica removal's close of the CREATE admission of the exact
 * create generation its REMOVING intent will name (the census of
 * replica-create-lifecycle-close.js, owned by the create-admission owner).
 * Inputs: the replica handler (its create-admission owner and lifecycle state
 * machine); the generation {replicaId, createdAt, createAttemptToken}, read
 * from the authoritative lifecycle row (an ordinary REMOVE) or carried by the
 * exact FAILED precondition (a failed-create cleanup).
 * Canonical output: {closed: true, generation} - the generation every REMOVING
 * writer passes as closedCreateGeneration, on which alone the lifecycle owner
 * writes REMOVING - or {closed: false, deferral}, a typed retryable deferral
 * (CREATE_ADMISSION_CLOSE_DEFERRAL) answered before anything durable changed.
 * Ordering: this runs before the durable REMOVING row, the point of no
 * return from which the group's leader proposes RemoveNode. CLOSED is
 * terminal (claim, advance and retained takeover refuse it), so no step
 * after the consensus exit consults the census (pre-gate 219c27bfe: a census
 * read that timed out after the exit stranded six replicas in REMOVING).
 * Prohibited: no REMOVING intent for a generation whose admission is open; no
 * close of any generation but the one the intent names.
 */
import {SERVICE_TYPE} from '../constants/index.js';
import {GROUP_RETIREMENT_REASON} from
  '../partition/group-retirement-evidence.js';
import {raftRsLifecycleAdministration} from
  '../raft/raft-rs-lifecycle-administration.js';
import {REPLICA_CLEANUP_ACQUIRE_OUTCOME} from
  './replica-cleanup-tombstone-owner.js';
import {REPLICA_HANDLER_LOG_MSG} from './replica-handler-constants.js';
import {hasReplicaCreatePhysicalWorkerForReplica} from
  './replica-create-process-owner.js';
import {recordReplicaRemovalCompletion} from
  './replica-removal-completion-record.js';
import {leaveConsensus} from './replica-removal-consensus-exit.js';
import {
  CREATE_ADMISSION_CLOSE_DEFERRAL,
  createAdmissionCloseDeferred,
  removalRowDeleteDeferred,
} from './replica-removal-debt-errors.js';

const CLOSED_ADMISSION_STATE = 'CLOSED';

function closeDeferred(replicaId, reason, cause = null) {
  return Object.freeze({closed: false,
    deferral: createAdmissionCloseDeferred(replicaId, reason, cause)});
}

// The authoritative lifecycle row of the replica this node is about to
// retire: the exact generation its REMOVING intent will name.
function isRetiringGenerationRow(row, replicaId, partitionId, nodeId) {
  return row?.service_id === replicaId &&
    row.service_type === SERVICE_TYPE.PARTITION &&
    row.partition_id === partitionId && row.node_id === nodeId &&
    Number.isFinite(row.created_at);
}

/**
 * Close the CREATE admission of one exact create generation. A census that
 * does not answer, or an admission a live create worker still holds, is a
 * typed deferral.
 * @param {Object} handler - The ReplicaHandler.
 * @param {Object} generation - {replicaId, createdAt, createAttemptToken}.
 * @return {Promise<Object>} Frozen {closed: true, generation} or
 *   {closed: false, deferral}.
 */
async function closeRemovalCreateAdmission(handler, generation) {
  let closed;
  try {
    closed = await handler.getReplicaCreateAdmissionOwner()
      .closeForLifecycle(generation);
  } catch (error) {
    if (error?.deferRetry !== true) throw error;
    return closeDeferred(generation.replicaId,
      CREATE_ADMISSION_CLOSE_DEFERRAL.CENSUS_UNAVAILABLE, error);
  }
  if (closed !== true) {
    return closeDeferred(generation.replicaId,
      CREATE_ADMISSION_CLOSE_DEFERRAL.ADMISSION_HELD);
  }
  return Object.freeze({closed: true, generation: Object.freeze({
    replicaId: generation.replicaId,
    createdAt: generation.createdAt,
    createAttemptToken: generation.createAttemptToken ?? null,
  })});
}

async function verifyRowlessGroupRetirementCreateAdmissions(handler, replicaId) {
  const owner = handler.getReplicaCreateAdmissionOwner();
  if (hasReplicaCreatePhysicalWorkerForReplica(owner, replicaId)) {
    return closeDeferred(replicaId,
      CREATE_ADMISSION_CLOSE_DEFERRAL.ADMISSION_HELD);
  }
  let rows;
  try {
    rows = await owner.readReplicaAdmissions(replicaId);
  } catch (error) {
    if (error?.deferRetry !== true) throw error;
    return closeDeferred(replicaId,
      CREATE_ADMISSION_CLOSE_DEFERRAL.CENSUS_UNAVAILABLE, error);
  }
  const hasOpenAdmission = rows.some((row) =>
    row?.create_admission_state !== CLOSED_ADMISSION_STATE ||
    owner.activePhysicalWorkerOperationIds?.has(row?.operation_id));
  if (hasOpenAdmission || hasReplicaCreatePhysicalWorkerForReplica(owner, replicaId)) {
    return closeDeferred(replicaId,
      CREATE_ADMISSION_CLOSE_DEFERRAL.ADMISSION_HELD);
  }
  return Object.freeze({closed: true, rowlessGroupRetirement: true, generation: null});
}

async function closeRetiringGeneration(handler, replicaId, partitionId,
  groupRetirement = null) {
  const observation = await handler.replicaStateMachine
    .observeAuthoritativeReplicaLifecycle(replicaId);
  if (observation?.available !== true) {
    return closeDeferred(replicaId,
      CREATE_ADMISSION_CLOSE_DEFERRAL.LIFECYCLE_AUTHORITY_UNAVAILABLE);
  }
  const row = observation.row;
  if (row === null && groupRetirement?.retire === true) {
    return verifyRowlessGroupRetirementCreateAdmissions(handler, replicaId);
  }
  if (!isRetiringGenerationRow(row, replicaId, partitionId, handler.nodeId)) {
    return closeDeferred(replicaId,
      CREATE_ADMISSION_CLOSE_DEFERRAL.LIFECYCLE_ROW_ABSENT);
  }
  return closeRemovalCreateAdmission(handler, {
    replicaId,
    createdAt: row.created_at,
    createAttemptToken: row.create_attempt_token,
  });
}

/**
 * Close the CREATE admission of the generation this node's REMOVING intent
 * for one replica will name: the authoritative lifecycle row's. A deferral
 * is logged with its typed reason; the caller defers the REMOVE without a
 * durable row (its operation owner re-dispatches it).
 * @param {Object} handler - The ReplicaHandler.
 * @param {Object} context - {operationId, replicaId, partitionId, groupRetirement}.
 * @return {Promise<Object>} As closeRemovalCreateAdmission.
 */
async function closeRetiringGenerationCreateAdmission(handler,
  {operationId, replicaId, partitionId, groupRetirement = null}) {
  const closure = await closeRetiringGeneration(handler, replicaId,
    partitionId, groupRetirement);
  if (closure.closed !== true) {
    handler.logger.warn(REPLICA_HANDLER_LOG_MSG.REMOVE_CREATE_ADMISSION_DEFERRED,
      {operationId, replicaId, partitionId, nodeId: handler.nodeId,
        reason: closure.deferral.deferralReason,
        error: closure.deferral.message});
  }
  return closure;
}

async function acquireRowlessGroupRetirementCleanupAuthority(
  handler, replicaId, partitionId,
) {
  const owner = handler.getReplicaCleanupTombstoneOwner?.();
  if (!owner?.acquire) return Object.freeze({acquired: false});
  const acquired = await owner.acquire({
    replicaId,
    partitionId,
    nodeId: handler.nodeId,
    reason: GROUP_RETIREMENT_REASON,
  });
  if (acquired?.outcome !== REPLICA_CLEANUP_ACQUIRE_OUTCOME.ACQUIRED ||
      !acquired.authority) {
    return Object.freeze({acquired: false});
  }
  return Object.freeze({
    acquired: true,
    owner,
    cleanupAuthority: acquired.authority,
  });
}

async function cleanupAndReleaseRowlessGroupRetirement(
  handler, owner, cleanupAuthority, replicaId, partitionId, service, execution,
) {
  try {
    await handler.cleanupRemovedReplicaLocalRuntime(
      replicaId,
      partitionId,
      service,
      cleanupAuthority,
    );
    const current = await owner.requireCurrent(cleanupAuthority);
    const released = current &&
      await owner.release(cleanupAuthority, {artifactsAbsent: true});
    if (!released) {
      throw removalRowDeleteDeferred(replicaId);
    }
  } catch (error) {
    execution.cleanupError = error;
    handler.logger.warn(
      REPLICA_HANDLER_LOG_MSG.LOCAL_CLEANUP_RETRY_REQUIRED,
      {replicaId, partitionId, nodeId: handler.nodeId, error: error.message},
    );
    throw error;
  }
}

async function performRowlessGroupRetirement(
  handler, request, service, lifecycle, execution,
) {
  const {operationId, partitionId, replicaId} = request;
  const acquired = await acquireRowlessGroupRetirementCleanupAuthority(
    handler, replicaId, partitionId,
  );
  if (acquired.acquired !== true) {
    handler.deferReplicaRemovalWithoutDurableRow({
      operationId, replicaId, partitionId, service,
      removalLifecycleSnapshot: lifecycle,
    });
    return false;
  }
  const {owner, cleanupAuthority} = acquired;
  execution.retiringRowDurable = true;
  await leaveConsensus(handler, request, service);
  handler.throwIfShuttingDown();
  if (!await owner.requireCurrent(cleanupAuthority)) {
    throw removalRowDeleteDeferred(replicaId);
  }
  await raftRsLifecycleAdministration.retireReplica(
    replicaId,
    GROUP_RETIREMENT_REASON,
    {groupId: partitionId, runtime: service?.raft ?? null,
      evidence: request.groupRetirementEvidence},
  );
  handler.recordGroupRetiredTombstone({partitionId, replicaId,
    evidence: request.groupRetirementEvidence});
  await cleanupAndReleaseRowlessGroupRetirement(
    handler, owner, cleanupAuthority, replicaId, partitionId, service, execution,
  );
  handler.localServices.delete(replicaId);
  handler.localReplicas.delete(replicaId);
  recordReplicaRemovalCompletion(handler, {replicaId, partitionId,
    operationId, service: null});
  execution.serviceRowRemoved = true;
  return true;
}

export {
  closeRemovalCreateAdmission,
  closeRetiringGenerationCreateAdmission,
  performRowlessGroupRetirement,
};
