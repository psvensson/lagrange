// Public entry: canAdmitRemoveUnderPass, resolveAdmissibleCandidateUnderPass.
// Required collaborators: the ReplicaPlacementOwner (its workflowOwner, ledgerPartitionService.db and its tenure checkpoint).
// Durable authority / commit point: none - read-only admissibility checks (plus workflowOwner's authoritative failed-create cleanup claim) before admission.
// Permitted post-commit work: none.
// Recovery / wake entry: none.
// Representative production tests: test/rebalancer/placement-owner-authority-await-points.test.js, test/rebalancer/replica-placement-owner-failed-create-cleanup.test.js.
//
// Whether a REMOVE candidate of a placement pass may be admitted now: the
// workflow owner's critical replica rows, the remove-safety projection and its
// simple voter-ready floor (operation-workflow-remove-safety-evaluator.js), or
// for FAILED_CREATE_CLEANUP the authoritative ledger create-operation lookup
// and workflowOwner.decideFailedCreateTargetCleanup. Every await is followed
// by the pass's tenure checkpoint: a pass whose tenure ended reads nothing
// further and admits nothing.
import {UNIFIED_SERVICE_TYPE} from '../constants/unified-service-lifecycle.js';
import {
  FOUNDING_STATE,
  readFoundingAnswer,
  readPlacementCensus,
} from '../partition/partition-placement-admission-decision.js';
import {sqliteConnectionState} from '../storage/sqlite-connection-state.js';
import {
  isTerminalFailedCreateOperationState,
  parseFailedCreateCleanupOperationId,
} from './failed-create-cleanup-token.js';
import {
  REMOVE_SAFETY_PROJECTION_STATE, buildRemoveSafetyProjectionInput, resolveRemoveSafetySimpleFloor,
} from './operation-workflow-remove-safety-evaluator.js';
import {ReplicaOperationField} from './replica-operation-constants.js';
import {OperationType, isTerminalReplicaOperationRecord} from './replica-operation-progress.js';
import {decodeReplicaOperationRow} from './replica-operation-repository-row-methods.js';
import {COPY_MOVE_TYPES} from './replica-placement-owner-capacity.js';
import {
  PLACEMENT_DEFICIT_KIND as KIND,
  PLACEMENT_MOVE_TYPE,
} from './replica-placement-owner-constants.js';
import {resolveGrowthPromoteCandidateUnderPass} from
  './replica-placement-owner-growth-promote.js';
import {PLACEMENT_PASS_CHECKPOINT as CHECKPOINT} from
  './replica-placement-owner-pass-observation.js';

const REMOVE_PRECONDITION = ReplicaOperationField.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION;
const FAILED_CREATE_OPS_SQL = 'SELECT * FROM replica_operations ' +
  'WHERE entity_type = ? AND entity_id = ? AND replica_id = ? ' +
  'AND target_node_id = ? AND type IN (?, ?) ' +
  'ORDER BY created_at DESC, operation_id DESC';

function compareText(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/**
 * A REMOVE candidate's admissibility under the pass's tenure.
 * @param {Object} owner - The ReplicaPlacementOwner.
 * @param {Object} candidate - The REMOVE candidate.
 * @param {Object} pass - The pass record (its custody).
 * @return {Promise<boolean>} Whether it may be admitted now.
 */
async function canAdmitRemoveUnderPass(owner, candidate, pass) {
  const {workflowOwner} = owner;
  if (!workflowOwner) return false;
  const operation = {
    type: OperationType.REMOVE,
    partitionId: candidate.partitionId,
    entityType: UNIFIED_SERVICE_TYPE.PARTITION,
    entityId: candidate.partitionId,
    replicaId: candidate.move.replicaId,
    targetNodeId: candidate.move.targetNodeId,
  };
  const rows = await workflowOwner.getCriticalReplicaRowsForSafety(candidate.partitionId);
  if (!owner.checkpoint(pass, CHECKPOINT.AFTER_REMOVE_ROWS)) return false;
  if (!Array.isArray(rows) || rows.length === 0) return false;
  const projection = await buildRemoveSafetyProjectionInput(workflowOwner, operation, rows);
  if (!owner.checkpoint(pass, CHECKPOINT.AFTER_REMOVE_PROJECTION)) return false;
  if (projection.state !== REMOVE_SAFETY_PROJECTION_STATE.READY) return false;
  const floor = await resolveRemoveSafetySimpleFloor(workflowOwner, operation,
    projection.projectedVoterReadyRows);
  return owner.checkpoint(pass, CHECKPOINT.AFTER_REMOVE_FLOOR) && floor.floorSatisfied === true;
}

function orderedEligibleFailedCreateRows(candidate, inputsByPartition, nodeInput) {
  const replicaRows = inputsByPartition?.get(candidate.partitionId)?.replicaRows ?? [];
  const hostOfNode = nodeInput?.eligibility?.hostOfNode;
  const readyRows = replicaRows
    .filter((row) => row.failedCreate === true && hostOfNode?.has(row.nodeId))
    .sort((left, right) => compareText(left.replicaId, right.replicaId));
  const startIdx = readyRows.findIndex((row) => row.replicaId === candidate.move.replicaId);
  return startIdx <= 0 ? readyRows :
    [...readyRows.slice(startIdx), ...readyRows.slice(0, startIdx)];
}

function readCreateOperationsForFailedReplica(ledgerPartitionService, partitionId, row) {
  const db = ledgerPartitionService?.db;
  if (!db || db.open === false) return null;
  return sqliteConnectionState(db).statement(FAILED_CREATE_OPS_SQL).all(
    UNIFIED_SERVICE_TYPE.PARTITION,
    partitionId,
    row.replicaId,
    row.nodeId,
    OperationType.ADD,
    OperationType.REPLACE,
  );
}

function selectTerminalFailedCreateOperation(opRows, cleanupToken) {
  if (!Array.isArray(opRows) || opRows.length === 0) return null;
  const terminalFailed = [];
  for (const opRow of opRows) {
    if (opRow.completed_at === null) return null;
    const decoded = decodeReplicaOperationRow(opRow);
    if (!isTerminalReplicaOperationRecord(decoded)) return null;
    if (isTerminalFailedCreateOperationState(decoded)) terminalFailed.push(decoded);
  }
  if (terminalFailed.length === 0) return null;
  const claimedOpId = parseFailedCreateCleanupOperationId(cleanupToken);
  if (claimedOpId !== null) {
    const matched = terminalFailed.find((op) => op.operationId === claimedOpId);
    if (matched) return matched;
  }
  return terminalFailed[0];
}

function isPartitionUnfoundedInLedger(ledgerPartitionService, partitionId) {
  const db = ledgerPartitionService?.db;
  if (!db || db.open === false) return false;
  const census = readPlacementCensus(db);
  return readFoundingAnswer(census, {
    partitionId,
    entityType: UNIFIED_SERVICE_TYPE.PARTITION,
    entityId: partitionId,
  }).state === FOUNDING_STATE.UNFOUNDED;
}

function createUnfoundedLedgerMemo(ledgerPartitionService, partitionId) {
  let cached = null;
  return () => {
    if (cached === null) cached = isPartitionUnfoundedInLedger(ledgerPartitionService, partitionId);
    return cached;
  };
}

function rowSatisfiesFailedCreateLedgerGate(row, partitionCleanupOnly, isUnfounded) {
  return (row.requiresUnfoundedLedger !== true && !partitionCleanupOnly) || isUnfounded();
}

async function resolveFailedCreateCleanupCandidateUnderPass(
  owner, candidate, pass, inputsByPartition, nodeInput,
) {
  const {workflowOwner} = owner;
  if (!workflowOwner) return null;
  const partitionCleanupOnly = inputsByPartition?.get(candidate.partitionId)?.cleanupOnly === true;
  const isUnfounded = createUnfoundedLedgerMemo(
    owner.ledgerPartitionService, candidate.partitionId,
  );
  const rows = orderedEligibleFailedCreateRows(candidate, inputsByPartition, nodeInput);
  for (const row of rows) {
    if (!rowSatisfiesFailedCreateLedgerGate(row, partitionCleanupOnly, isUnfounded)) continue;
    const opRows = readCreateOperationsForFailedReplica(
      owner.ledgerPartitionService, candidate.partitionId, row,
    );
    const operation = selectTerminalFailedCreateOperation(opRows, row.cleanupToken);
    if (operation === null) continue;
    const decision = await workflowOwner.decideFailedCreateTargetCleanup(operation);
    if (!owner.checkpoint(pass, CHECKPOINT.AFTER_FAILED_CREATE_CLEANUP)) return null;
    if (decision?.cleanupEligible === true && decision.lifecyclePrecondition) {
      return Object.freeze({
        ...candidate,
        move: Object.freeze({
          ...candidate.move,
          targetNodeId: row.nodeId,
          replicaId: row.replicaId,
          [REMOVE_PRECONDITION]: decision.lifecyclePrecondition,
        }),
      });
    }
  }
  return null;
}

async function resolveAdmissibleCandidateUnderPass(owner, candidate, context, dispositions) {
  const {inputsByPartition, repairWaitingSourceNodeIds, nodeInput,
    occupancy, budgetSnapshot, pass} = context;
  const admissible = await owner.isCandidateAdmissibleNow(
    candidate, repairWaitingSourceNodeIds, occupancy, pass, budgetSnapshot,
  );
  if (!admissible) {
    if (!COPY_MOVE_TYPES.has(candidate.move.type)) {
      pass.decisionDiagnostics?.disposition(candidate.partitionId, dispositions.REMOVE_DENIED);
    }
    return null;
  }
  let resolved = candidate;
  if (candidate.deficitKind === KIND.FAILED_CREATE_CLEANUP) {
    resolved = await resolveFailedCreateCleanupCandidateUnderPass(
      owner, candidate, pass, inputsByPartition, nodeInput,
    );
  } else if (candidate.move.type === PLACEMENT_MOVE_TYPE.GROWTH_PROMOTE) {
    resolved = await resolveGrowthPromoteCandidateUnderPass(
      owner, candidate, pass, inputsByPartition, nodeInput,
    );
  }
  if (resolved === null) {
    pass.decisionDiagnostics?.disposition(
      candidate.partitionId,
      pass.stale ? dispositions.TENURE_ENDED : dispositions.REMOVE_DENIED,
    );
    return null;
  }
  if (!owner.checkpoint(pass, CHECKPOINT.AFTER_ADMISSIBILITY)) {
    pass.decisionDiagnostics?.disposition(candidate.partitionId, dispositions.TENURE_ENDED);
    return null;
  }
  return resolved;
}

export {canAdmitRemoveUnderPass, resolveAdmissibleCandidateUnderPass};
