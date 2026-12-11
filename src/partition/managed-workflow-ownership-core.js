/**
 * Shared durable workflow-ownership claim core for the split and merge
 * workflow owners. Both owners run the identical claim math — terminal
 * refusal when the workflow is gone, renew keeps the current fence,
 * fresh claim bumps it, the lease rides the coordinator's claim — and
 * differ only in the log message constants their renew paths throw.
 */

import {
  classifySystemPartition,
} from '../bootstrap/system-partition-classification.js';
import {
  CONTROL_PLANE_READINESS_DIMENSION,
} from '../control-plane/control-plane-readiness-constants.js';
import {
  RECORD_CHANGE_OUTCOME,
  WORKFLOW_CLAIM_RESULT,
} from '../workflow/workflow-constants.js';
import {
  PARTITION_TRANSITION_METADATA_FIELD,
  RESUME_TRIGGER,
} from './partition-constants.js';

const WORKFLOW_RECORD_NOT_HELD = 'Workflow record not held by this owner ' +
  'at apply time; the irreversible step is refused for ';

/**
 * Stamp the durable ownership claim triple (fence token, owner id,
 * lease expiry) onto one transition metadata object, clearing the
 * fields when the workflow carries no value. Both workflow owners
 * serialize the identical triple — the tables transition row carries
 * the fencing state without a schema change.
 * @param {Object} metadata - Transition metadata (mutated).
 * @param {Object} workflow - Workflow state.
 * @return {Object} The same metadata object.
 */
function stampOwnershipClaimMetadata(metadata, workflow) {
  if (Number.isInteger(workflow.fenceToken)) {
    metadata[PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_FENCE_TOKEN] =
      workflow.fenceToken;
  } else {
    delete metadata[
      PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_FENCE_TOKEN
    ];
  }
  if (workflow.workflowOwnerId) {
    metadata[PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_OWNER_ID] =
      workflow.workflowOwnerId;
  } else {
    delete metadata[PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_OWNER_ID];
  }
  if (Number.isFinite(workflow.leaseExpiresAt)) {
    metadata[
      PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_LEASE_EXPIRES_AT
    ] = workflow.leaseExpiresAt;
  } else {
    delete metadata[
      PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_LEASE_EXPIRES_AT
    ];
  }
  return metadata;
}

/**
 * The durable ownership claim triple one transition metadata object
 * carries (the inverse of stampOwnershipClaimMetadata): what a recovered or
 * resynced workflow must hold, or the fenced-transition and claim CAS
 * witness a row the durable record never had. A field the record does not
 * carry well-formed is undefined.
 * @param {Object|null} metadata - Durable transition metadata.
 * @return {{fenceToken: (number|undefined), workflowOwnerId: *,
 *   leaseExpiresAt: (number|undefined)}}
 */
function durableOwnershipClaimOf(metadata) {
  const fenceToken =
    metadata?.[PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_FENCE_TOKEN];
  const leaseExpiresAt = metadata?.[
    PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_LEASE_EXPIRES_AT];
  return {
    fenceToken: Number.isInteger(fenceToken) ? fenceToken : undefined,
    workflowOwnerId:
      metadata?.[PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_OWNER_ID],
    leaseExpiresAt: Number.isFinite(leaseExpiresAt) ?
      Number(leaseExpiresAt) : undefined,
  };
}

/**
 * Claim (or renew) durable ownership of one workflow through the
 * coordinator: a change of the record (managed-workflow-record-changes.js).
 * Renew keeps the fence this owner holds; a fresh claim takes the record's
 * own fence plus one. The fence and lease are computed from the record at
 * the change's turn, never from the in-memory copy.
 * @param {Object} owner - Workflow owner (coordinator).
 * @param {string} workflowId - Workflow to claim.
 * @param {Object} [options]
 * @param {boolean} [options.renew=false] - Renew the live lease.
 * @return {Promise<Object>} Coordinator claim outcome.
 */
function claimWorkflowOwnershipCore(owner, workflowId, options = {}) {
  return owner.workflowCoordinator.claimWorkflow(workflowId,
    {renew: options.renew === true, attempt: options.attempt});
}

/**
 * Renew the ownership lease and return the fence/owner identity the
 * enclosing step's transition must carry. Claim loss throws with the
 * owner's OWNERSHIP_LOST message — the step must not proceed without
 * ownership.
 * @param {Object} owner - Workflow owner (coordinator, identity, now).
 * @param {string} workflowId - Workflow to renew.
 * @param {string} ownershipLostMessage - Owner's OWNERSHIP_LOST log msg.
 * @return {Promise<Object>} {fenceToken, ownerId}.
 */
async function renewWorkflowOwnershipCore(
  owner,
  workflowId,
  ownershipLostMessage,
  attempt,
) {
  const claim = await claimWorkflowOwnershipCore(owner, workflowId, {
    renew: true, attempt,
  });
  if (claim.accepted !== true) {
    const cause = claim.cause ?? undefined;
    throw Object.assign(
      new Error(
        ownershipLostMessage +
        ` (${workflowId}: ${String(
          claim.result || WORKFLOW_CLAIM_RESULT.UNKNOWN,
        )})`,
        cause !== undefined ? {cause} : undefined,
      ),
      {
        recordChangeOutcome: claim.outcome ?? null,
        superseded: claim.outcome === RECORD_CHANGE_OUTCOME.SUPERSEDED,
      },
    );
  }
  return {
    fenceToken: claim.workflow.fenceToken,
    ownerId: claim.workflow.workflowOwnerId,
  };
}

/**
 * Register a workflow whose FIRST durable write is its ownership claim
 * (claim before register, owner ruling 2026-10-05): the registration is a
 * change applied only while the record is still exactly the row the caller
 * derived it from; a live foreign lease writes nothing; a record moved since
 * the read registers nothing (typed refusal).
 * @param {Object} owner - Workflow owner (workflowCoordinator).
 * @param {Object} record - The registration record.
 * @param {Object|null} tableInfo - The table's `tables` row as read.
 * @return {Promise<Object>} {workflow} or {refusal, ...}.
 */
function registerWorkflowWithClaim(owner, record, tableInfo) {
  return owner.workflowCoordinator.registerWorkflowFromRead(record,
    tableInfo, {revalidate: (registration, storedRow) =>
      owner.registrationInputsRefusal(registration, storedRow)});
}

/**
 * Prove, at apply time, that this owner still holds the workflow's record in
 * one of `states` before an irreversible effect (a retirement pass's first
 * record write and REMOVE, a retired group's partitions row deleted): a
 * renewal change whose precondition is this owner at its fence with the
 * RECORD in one of `states`. Another owner's claim, another fence, a moved
 * record or a state outside `states` refuses (typed, superseded) - and the
 * renewal keeps the lease alive for the effect that follows.
 * @param {Object} owner - Workflow owner.
 * @param {string} workflowId
 * @param {ReadonlySet<string>|null} [states] - Record states the effect
 *   needs (null: any).
 * @return {Promise<void>} Throws {superseded: true} on refusal.
 */
async function assertWorkflowRecordHeld(owner, workflowId, states = null, attempt) {
  const workflow = owner.workflowCoordinator.getWorkflowById(workflowId);
  if (!workflow || workflow.workflowOwnerId !== owner.workflowOwnerId) {
    throw Object.assign(new Error(WORKFLOW_RECORD_NOT_HELD + workflowId), {
      recordChangeOutcome: null,
      superseded: true,
      unacknowledged: [],
      acknowledgedReplicaIds: [],
    });
  }
  const claim = await owner.workflowCoordinator.claimWorkflow(workflowId,
    {renew: true, requireStates: states, attempt});
  if (claim?.accepted !== true) {
    const unconfirmed = claim?.outcome === RECORD_CHANGE_OUTCOME.UNCONFIRMED;
    const cause = claim?.cause ?? undefined;
    throw Object.assign(
      new Error(WORKFLOW_RECORD_NOT_HELD + workflowId,
        cause !== undefined ? {cause} : undefined),
      {
        recordChangeOutcome: claim?.outcome ?? null,
        superseded: !unconfirmed,
        unacknowledged: [],
        acknowledgedReplicaIds: [],
      },
    );
  }
}

/**
 * Canonical routing readiness dimension for managed split/merge workflows:
 * user-table partitions consume committed-epoch SERVE_ELIGIBLE (ServeEligibilityOwner);
 * system-table partitions retain CONTROL_PLANE_RECOVERY_ELIGIBLE.
 * @param {string} partitionId
 * @return {string}
 */
function resolvePartitionWorkflowRoutingReadinessDimension(partitionId) {
  return classifySystemPartition({partitionId}).systemTable ?
    CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE :
    CONTROL_PLANE_READINESS_DIMENSION.SERVE_ELIGIBLE;
}

function readWorkflowRoutablePartitionServiceNodeIds(sqlQueryEngine, partitionId) {
  return sqlQueryEngine.getRoutablePartitionServiceNodeIds(
    partitionId,
    resolvePartitionWorkflowRoutingReadinessDimension(partitionId),
  ) || [];
}

function repairWorkflowPartitionRouting(sqlQueryEngine, partitionId, options = {}) {
  return sqlQueryEngine.maybeAwaitPartitionRoutingRepair(
    partitionId,
    resolvePartitionWorkflowRoutingReadinessDimension(partitionId),
    options,
  );
}

/**
 * Perform one bounded routing repair when initial source-quorum observation
 * falls below minimumRoutableCount, then re-read source routability. Never
 * grants admission when the repaired observation remains below quorum.
 * @param {Object} owner - Split or merge workflow owner.
 * @param {string[]} partitionIds - Source partition IDs.
 * @param {number} minimumRoutableCount - Required routable source replicas.
 * @param {string[]} currentNodeIds - Initial observed routable node IDs.
 * @param {Object} [repairOptions] - Timeout/cancellation options.
 * @return {Promise<string[]>}
 */
async function resolveRepairedSourceRoutableNodeIds(
  owner,
  partitionIds,
  minimumRoutableCount,
  currentNodeIds,
  repairOptions = {},
) {
  if (currentNodeIds.length >= minimumRoutableCount) {
    return currentNodeIds;
  }
  const collected = new Set();
  for (const sourcePartitionId of partitionIds) {
    const existing = owner.getRoutablePartitionServiceNodeIds(sourcePartitionId);
    if (existing.length < minimumRoutableCount) {
      await owner.repairPartitionRouting(sourcePartitionId, {
        ...repairOptions,
        minimumRoutableCount,
      });
    }
    for (const nodeId of owner.getRoutablePartitionServiceNodeIds(sourcePartitionId)) {
      collected.add(nodeId);
    }
  }
  return owner.normalizeNodeIdList([...collected]);
}

/**
 * Whether the workflow's durable record currently names another process as its
 * workflow owner (meaning this node must delegate owner-side reactions through
 * durable resume rather than calling owner-fenced mutations directly).
 * @param {Object} owner - Local workflow owner.
 * @param {Object|null} workflow - Resolved workflow projection.
 * @return {boolean}
 */
function isForeignWorkflowOwner(owner, workflow) {
  return Boolean(
    workflow &&
    typeof workflow === 'object' &&
    workflow.workflowOwnerId &&
    owner?.workflowOwnerId &&
    workflow.workflowOwnerId !== owner.workflowOwnerId,
  );
}

function transitionGenerationOf(row) {
  const value = Number(row?.partition_transition_generation);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function workflowTableIdOf(owner, workflowId, priorWorkflow) {
  const resolved = owner.resolveWorkflowState?.(workflowId);
  const workflow = resolved?.tableId ? resolved : priorWorkflow;
  return String(workflow?.tableId || '');
}

function pickFresherRow(lineage, viewRow) {
  if (!lineage || !viewRow) {
    return lineage || viewRow;
  }
  return transitionGenerationOf(viewRow) > transitionGenerationOf(lineage) ?
    viewRow : lineage;
}

function selectFreshestWorkflowRow(owner, workflowId, priorWorkflow) {
  const tableId = workflowTableIdOf(owner, workflowId, priorWorkflow);
  const lineage = owner.workflowRecordLineages?.get?.(workflowId) || null;
  const viewRow = tableId ? owner.getTableInfo?.(tableId) || null : null;
  return pickFresherRow(lineage, viewRow);
}

/**
 * Hand a foreign-owned workflow record to this owner's durable resume so a
 * live foreign lease arms one bounded expiry wait (zero writes) while an
 * expired lease is claimed and driven on a new fence.
 * @param {Object} owner - Local workflow owner.
 * @param {string} workflowId
 * @param {Object|null} [priorWorkflow=null]
 * @return {Promise<boolean>} True when resume drove the step to completion.
 */
async function delegateForeignWorkflowToResume(
  owner,
  workflowId,
  priorWorkflow = null,
) {
  if (!owner?.resumeGroupRetirement) {
    return false;
  }
  const row = selectFreshestWorkflowRow(owner, workflowId, priorWorkflow);
  if (!row) {
    return false;
  }
  return Boolean(
    await owner.resumeGroupRetirement(row, RESUME_TRIGGER.RECORD_CHANGED),
  );
}

export {
  assertWorkflowRecordHeld,
  claimWorkflowOwnershipCore,
  delegateForeignWorkflowToResume,
  durableOwnershipClaimOf,
  isForeignWorkflowOwner,
  readWorkflowRoutablePartitionServiceNodeIds,
  registerWorkflowWithClaim,
  renewWorkflowOwnershipCore,
  repairWorkflowPartitionRouting,
  resolvePartitionWorkflowRoutingReadinessDimension,
  resolveRepairedSourceRoutableNodeIds,
  stampOwnershipClaimMetadata,
};
