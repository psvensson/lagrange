import {isPlacementOperationForPartition} from '../partition/partition-placement-admission-identity.js';
import {COMMITTED_MEMBERSHIP_READ_PURPOSE} from '../raft/raft-committed-membership-constants.js';
import {COMMITTED_REPLICA_ROLE, projectReplicaRole} from
  '../raft/raft-rs-committed-membership-read.js';
import {readCommittedMembershipStamp} from '../rebalancer/committed-membership-bootstrap-read.js';
import {
  canonicalPartitionFailedCreatePrecondition,
  canonicalVoterRetirement,
} from '../rebalancer/replica-placement-owner-admission-statement.js';
import {
  admitsPlacementFailedCreateCleanup,
  allowsUnscopedPlacementSourceRemoval,
  installsPlacementVoterRetirementGeneration,
} from './replica-handler-learner-retirement-authority.js';
import {ReplicaOperationField} from '../rebalancer/replica-operation-constants.js';
import {removalAuthorityDeferred} from './replica-removal-debt-errors.js';
import {learnerRetirementToken} from './replica-learner-retirement-lifecycle.js';
import {durableRowVersion, installAuthoritativeReplicaLifecycleSnapshot} from
  './replica-state-machine-lifecycle-observation.js';

const LEARNER_CLEANUP_AUTHORITY = Object.freeze({
  CLEARED: 'cleared',
  DEFERRED: 'deferred',
  GENERATION_CHANGED: 'generation_changed',
});

function rowNamesCleanupGeneration(row, handler, scope, request) {
  return row?.created_at === scope.replicaCreatedAt &&
    row.replica_id === request[ReplicaOperationField.REPLICA_ID] &&
    row.partition_id === request[ReplicaOperationField.PARTITION_ID] &&
    row.node_id === handler.nodeId &&
    row.cleanup_token === learnerRetirementToken(request[ReplicaOperationField.OPERATION_ID]);
}

async function observeClearedLearnerGeneration(handler, scope, request) {
  const replicaId = request[ReplicaOperationField.REPLICA_ID];
  if (scope?.nodeBootIncarnation !== handler.ownerIncarnation ||
      !Number.isSafeInteger(scope?.replicaCreatedAt) || scope.replicaCreatedAt <= 0) {
    return LEARNER_CLEANUP_AUTHORITY.GENERATION_CHANGED;
  }
  const observed = await handler.replicaStateMachine
    .observeAuthoritativeReplicaLifecycle(replicaId);
  if (observed?.available !== true) return LEARNER_CLEANUP_AUTHORITY.DEFERRED;
  if (!rowNamesCleanupGeneration(observed.row, handler, scope, request)) {
    return LEARNER_CLEANUP_AUTHORITY.GENERATION_CHANGED;
  }
  try {
    const stamp = await readCommittedMembershipStamp(handler,
      request[ReplicaOperationField.PARTITION_ID],
      {purpose: COMMITTED_MEMBERSHIP_READ_PURPOSE.RETIREMENT});
    if (projectReplicaRole(stamp, replicaId) !== COMMITTED_REPLICA_ROLE.ABSENT) {
      return LEARNER_CLEANUP_AUTHORITY.DEFERRED;
    }
    return await installAuthoritativeReplicaLifecycleSnapshot(handler.replicaStateMachine,
      observed.row, handler.nodeId, durableRowVersion(observed.row)) ?
      LEARNER_CLEANUP_AUTHORITY.CLEARED : LEARNER_CLEANUP_AUTHORITY.DEFERRED;
  } catch {
    return LEARNER_CLEANUP_AUTHORITY.DEFERRED;
  }
}

async function allowsPlacementFailedCreateCleanup(handler, {
  operationId, partitionId, replicaId, failedCreate,
}) {
  const parsed = canonicalPartitionFailedCreatePrecondition(
    failedCreate, {replicaId, targetNodeId: handler.nodeId}, partitionId,
  );
  return parsed !== null && admitsPlacementFailedCreateCleanup(handler, {
    operationId, partitionId, replicaId, targetNodeId: handler.nodeId, precondition: parsed,
  });
}

async function allowsPlacementVoterRetirement(handler, {
  operationId, partitionId, replicaId, voter,
}) {
  const parsed = canonicalVoterRetirement(voter);
  return parsed !== null && installsPlacementVoterRetirementGeneration(handler, {
    ...parsed, targetNodeId: handler.nodeId, replicaId, operationId, partitionId,
  });
}

async function allowsUnscopedOrFailedCreateRemoval(handler, context) {
  if (!isPlacementOperationForPartition(context.operationId, context.partitionId)) return true;
  if (context.failedCreate !== undefined) {
    return allowsPlacementFailedCreateCleanup(handler, context);
  }
  return allowsUnscopedPlacementSourceRemoval(handler, context);
}

async function checkPlacementRemovalGeneration(handler, request) {
  const learner = request[ReplicaOperationField.LEARNER_RETIREMENT];
  const voter = request[ReplicaOperationField.VOTER_RETIREMENT];
  const failedCreate = request[ReplicaOperationField.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION];
  const context = {
    operationId: request[ReplicaOperationField.OPERATION_ID],
    partitionId: request[ReplicaOperationField.PARTITION_ID],
    replicaId: request[ReplicaOperationField.REPLICA_ID],
    operationType: request[ReplicaOperationField.OPERATION_TYPE],
    voter,
    failedCreate,
  };
  if (learner === undefined && voter === undefined &&
      await allowsUnscopedOrFailedCreateRemoval(handler, context)) return null;
  if (learner !== undefined && voter === undefined && failedCreate === undefined &&
      await observeClearedLearnerGeneration(handler, learner, request) ===
      LEARNER_CLEANUP_AUTHORITY.CLEARED) return null;
  if (voter !== undefined && learner === undefined && failedCreate === undefined &&
      await allowsPlacementVoterRetirement(handler, context)) return null;
  return handler.answerFailedCreateCleanupDeferred({
    operationId: context.operationId,
    partitionId: context.partitionId,
    replicaId: context.replicaId,
    deferral: removalAuthorityDeferred(context.replicaId),
  });
}

function isVoterOnlyRemovalRequest(request) {
  return request?.[ReplicaOperationField.VOTER_RETIREMENT] !== undefined &&
    request?.[ReplicaOperationField.LEARNER_RETIREMENT] === undefined &&
    request?.[ReplicaOperationField.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION] === undefined;
}

async function resolveUntrackedPlacementVoterRemoval(handler, request) {
  if (!isVoterOnlyRemovalRequest(request)) return null;
  const operationId = request[ReplicaOperationField.OPERATION_ID];
  const partitionId = request[ReplicaOperationField.PARTITION_ID];
  const replicaId = request[ReplicaOperationField.REPLICA_ID];
  const stateMachine = handler.replicaStateMachine;
  const observation = stateMachine?.observeAuthoritativeReplicaLifecycle ?
    await stateMachine.observeAuthoritativeReplicaLifecycle(replicaId) : null;
  if (observation?.available !== true) {
    return {
      response: handler.answerFailedCreateCleanupDeferred({
        operationId,
        partitionId,
        replicaId,
        deferral: removalAuthorityDeferred(replicaId),
      }),
      replica: null,
    };
  }
  const row = observation.row;
  if (row === null) return null;
  const blocked = await checkPlacementRemovalGeneration(handler, request);
  if (blocked !== null) return {response: blocked, replica: null};
  return {
    response: null,
    replica: {
      replicaId,
      partitionId: row.partition_id,
      status: row.status,
      service: null,
    },
    placementChecked: true,
  };
}

async function resolveRemoveTargetReplica(
  handler,
  request,
  failedCreateCleanupPrecondition,
) {
  const replicaId = request?.[ReplicaOperationField.REPLICA_ID];
  const tracked = handler.getLocalReplica(replicaId);
  if (tracked) {
    return {replica: tracked, response: null, placementChecked: false};
  }
  const untrackedGroup = await handler.answerUntrackedGroupMemberRemoval(request);
  if (untrackedGroup) {
    return {replica: null, response: untrackedGroup, placementChecked: false};
  }
  const untrackedVoter = await resolveUntrackedPlacementVoterRemoval(handler, request);
  if (untrackedVoter) {
    return untrackedVoter;
  }
  return {
    replica: null,
    response: handler.answerMissingRemoveReplica(
      null,
      failedCreateCleanupPrecondition,
      replicaId,
    ),
    placementChecked: false,
  };
}

export {checkPlacementRemovalGeneration, resolveRemoveTargetReplica};
