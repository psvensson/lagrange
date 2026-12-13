// Public entry: resolveGrowthPromoteCandidateUnderPass.
// Required collaborators: ReplicaPlacementOwner (workflowOwner, ledgerPartitionService.db, checkpoint).
// Durable authority / commit point: none - read-only committed Raft membership resolution and unchanged-refusal gate before PLACEMENT_ADMIT.
// Permitted post-commit work: none.
// Recovery / wake entry: none (re-evaluated from committed Raft membership on each placement pass).
// Representative production tests: test/rebalancer/post-restart-convergence-progress.test.js.
import {COLUMN, SERVICE_STATUS} from '../constants/index.js';
import {UNIFIED_SERVICE_TYPE} from '../constants/unified-service-lifecycle.js';
import {WORKFLOW_STEP} from '../constants/workflow.js';
import {
  RAFT_MEMBERSHIP_CHANGE_REFUSAL,
} from '../raft/raft-operation-port-constants.js';
import {sqliteConnectionState} from '../storage/sqlite-connection-state.js';
import {readLowerStateField} from '../utils/state-field-read.js';
import {
  COMMITTED_MEMBERSHIP_READ_STATE,
  readCommittedMembershipStampAnswer,
} from './committed-membership-bootstrap-read.js';
import {readGrowthPromotionCohortFromRow} from './growth-promotion-subject.js';
import {ReplicaOperationField} from './replica-operation-constants.js';
import {OperationType} from './replica-operation-progress.js';
import {PLACEMENT_PASS_CHECKPOINT as CHECKPOINT} from
  './replica-placement-owner-pass-observation.js';
import {resolveVoterTarget} from './replica-placement-owner-order.js';
import {ReplicaStatus, getOperationMetadataString} from './replica-status.js';
import {memoizedParseStepsHistoryString} from './steps-history-parse-memo.js';

const PARITY_DIVISOR = 2;
const ODD_PARITY_REMAINDER = 1;
const ONE_PROMOTE_TARGET = 1;
const TWO_PROMOTE_TARGETS = 2;
const EXPECTED_BASE_CONFIG = ReplicaOperationField.EXPECTED_BASE_CONFIG;
const NON_RETRYABLE_GROWTH_REFUSALS = Object.freeze(new Set([
  readLowerStateField(RAFT_MEMBERSHIP_CHANGE_REFUSAL.PROMOTION_WOULD_BE_EVEN),
  readLowerStateField(RAFT_MEMBERSHIP_CHANGE_REFUSAL.NOT_LEARNER),
]));
const LATEST_FAILED_GROWTH_PROMOTE_SQL =
  'SELECT operation_id, type, entity_type, entity_id, partition_id, ' +
  'replica_id, source_replica_id, error_message, steps_history ' +
  'FROM replica_operations ' +
  'WHERE entity_type = ? AND entity_id = ? AND type = ? ' +
  'AND workflow_step = ? AND status = ? AND completed_at IS NOT NULL ' +
  'ORDER BY completed_at DESC, operation_id DESC LIMIT 1';

function readNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readRowReplicaId(row) {
  return readNonEmptyString(row?.[COLUMN.REPLICA_ID]) ??
    readNonEmptyString(row?.[COLUMN.SERVICE_ID]);
}

function buildServiceRowByReplicaId(serviceRows) {
  const byReplicaId = new Map();
  for (const row of serviceRows || []) {
    const replicaId = readRowReplicaId(row);
    if (replicaId !== null && !byReplicaId.has(replicaId)) {
      byReplicaId.set(replicaId, row);
    }
  }
  return byReplicaId;
}

function resolveCommittedPeerNodeId(stamp, peerId, serviceRowsByReplicaId) {
  const committedNodeId = readNonEmptyString(stamp?.nodeIds?.[peerId]);
  if (committedNodeId !== null) return committedNodeId;
  const replicaId = readNonEmptyString(stamp?.identities?.[peerId]);
  if (replicaId === null) return null;
  return readNonEmptyString(serviceRowsByReplicaId.get(replicaId)?.[COLUMN.NODE_ID]);
}

function resolveCommittedVoterHosts(stamp, serviceRowsByReplicaId, eligibility) {
  const voterHosts = new Set();
  for (const peerId of stamp.voters || []) {
    const nodeId = resolveCommittedPeerNodeId(stamp, peerId, serviceRowsByReplicaId);
    if (nodeId === null) continue;
    const hostId = eligibility.declaredHosts.get(nodeId);
    if (hostId !== undefined) voterHosts.add(hostId);
  }
  return voterHosts;
}

function isCaughtUpActiveServiceRow(row) {
  if (!row) return false;
  return readLowerStateField(row[COLUMN.STATUS]) === SERVICE_STATUS.ACTIVE &&
    row.caught_up !== false && row.caughtUp !== false;
}

function collectCommittedLearnerReplicaIds(stamp) {
  const learnerReplicaIds = new Set();
  for (const peerId of stamp.learners || []) {
    const replicaId = readNonEmptyString(stamp.identities?.[peerId]);
    if (replicaId !== null) learnerReplicaIds.add(replicaId);
  }
  return learnerReplicaIds;
}

function selectPromotableCommittedLearners(
  stamp,
  serviceRows,
  serviceRowsByReplicaId,
  eligibility,
) {
  const voterHosts = resolveCommittedVoterHosts(stamp, serviceRowsByReplicaId, eligibility);
  const committedLearners = collectCommittedLearnerReplicaIds(stamp);
  const seenHosts = new Set();
  const seenReplicas = new Set();
  const promotable = [];
  for (const row of serviceRows || []) {
    const replicaId = readRowReplicaId(row);
    if (replicaId === null || !committedLearners.has(replicaId) || seenReplicas.has(replicaId)) {
      continue;
    }
    if (!isCaughtUpActiveServiceRow(row)) continue;
    const nodeId = readNonEmptyString(row[COLUMN.NODE_ID]);
    const hostId = nodeId === null ? undefined : eligibility.hostOfNode.get(nodeId);
    if (hostId === undefined || voterHosts.has(hostId) || seenHosts.has(hostId)) continue;
    seenHosts.add(hostId);
    seenReplicas.add(replicaId);
    promotable.push({replicaId, nodeId});
  }
  return promotable;
}

function sameReplicaCohort(left, right) {
  return Array.isArray(left) && Array.isArray(right) &&
    left.length === right.length &&
    left.every((id, index) => id === right[index]);
}

function isBlockedByUnchangedGrowthRefusal(
  ledgerPartitionService,
  partitionId,
  expectedBaseConfig,
  promoteReplicaIds,
) {
  const db = ledgerPartitionService?.db;
  if (!db || db.open !== true || expectedBaseConfig === null) return false;
  const latest = sqliteConnectionState(db)
    .statement(LATEST_FAILED_GROWTH_PROMOTE_SQL)
    .get(
      UNIFIED_SERVICE_TYPE.PARTITION,
      partitionId,
      OperationType.GROWTH_PROMOTE,
      WORKFLOW_STEP.FAILED,
      ReplicaStatus.FAILED,
    );
  if (!latest) return false;
  if (!NON_RETRYABLE_GROWTH_REFUSALS.has(readLowerStateField(latest.error_message))) {
    return false;
  }
  const history = typeof latest.steps_history === 'string' && latest.steps_history.length > 0 ?
    memoizedParseStepsHistoryString(latest.steps_history) : [];
  const refusedConfig = getOperationMetadataString(history, EXPECTED_BASE_CONFIG);
  if (refusedConfig !== expectedBaseConfig) return false;
  const refusedCohort = readGrowthPromotionCohortFromRow(latest, history);
  return sameReplicaCohort(refusedCohort, promoteReplicaIds);
}

function resolveLeaderTargetNodeId(stamp, serviceRowsByReplicaId, defaultTargetNodeId) {
  const leaderReplicaId = readNonEmptyString(stamp.leaderId);
  if (leaderReplicaId !== null) {
    for (const [peerId, replicaId] of Object.entries(stamp.identities || {})) {
      if (replicaId === leaderReplicaId) {
        const nodeId = resolveCommittedPeerNodeId(stamp, peerId, serviceRowsByReplicaId);
        if (nodeId !== null) return nodeId;
      }
    }
  }
  return defaultTargetNodeId;
}

function resolveCommittedGrowthNeed(stamp, input, nodeInput) {
  if ((stamp.votersOutgoing || []).length > 0) return null;
  const committedVoterCount = Array.isArray(stamp.voters) ? stamp.voters.length : 0;
  const voterTarget = resolveVoterTarget(
    input.replicationFactor,
    nodeInput.eligibility.eligibleHostIds.size,
  );
  if (committedVoterCount === 0 || committedVoterCount >= voterTarget) return null;
  const neededForNextOdd = committedVoterCount % PARITY_DIVISOR === ODD_PARITY_REMAINDER ?
    TWO_PROMOTE_TARGETS : ONE_PROMOTE_TARGET;
  return committedVoterCount + neededForNextOdd > voterTarget ? null : neededForNextOdd;
}

function buildResolvedGrowthCandidate(
  owner,
  candidate,
  input,
  nodeInput,
  stamp,
) {
  const neededForNextOdd = resolveCommittedGrowthNeed(stamp, input, nodeInput);
  if (neededForNextOdd === null) return null;
  const serviceRows = input.serviceRows || [];
  const serviceRowsByReplicaId = buildServiceRowByReplicaId(serviceRows);
  const promotable = selectPromotableCommittedLearners(
    stamp, serviceRows, serviceRowsByReplicaId, nodeInput.eligibility,
  );
  if (promotable.length < neededForNextOdd) return null;
  const toPromote = promotable.slice(0, neededForNextOdd);
  const promoteReplicaIds = Object.freeze(toPromote.map((entry) => entry.replicaId));
  const expectedBaseConfig = readNonEmptyString(stamp.configurationKey);
  if (isBlockedByUnchangedGrowthRefusal(
    owner.ledgerPartitionService,
    candidate.partitionId,
    expectedBaseConfig,
    promoteReplicaIds,
  )) {
    return null;
  }
  const targetNodeId = resolveLeaderTargetNodeId(
    stamp, serviceRowsByReplicaId, candidate.move.targetNodeId,
  );
  return Object.freeze({
    ...candidate,
    move: Object.freeze({
      ...candidate.move,
      targetNodeId,
      replicaId: toPromote[0].replicaId,
      sourceReplicaId: toPromote[1]?.replicaId ?? null,
      promoteReplicaIds,
      ...(expectedBaseConfig === null ? {} : {[EXPECTED_BASE_CONFIG]: expectedBaseConfig}),
    }),
  });
}

async function resolveGrowthPromoteCandidateUnderPass(
  owner,
  candidate,
  pass,
  inputsByPartition,
  nodeInput,
) {
  const {workflowOwner} = owner;
  if (!workflowOwner) return null;
  const input = inputsByPartition?.get(candidate.partitionId);
  if (!input) return null;
  const membershipAnswer = await readCommittedMembershipStampAnswer(
    workflowOwner,
    candidate.partitionId,
    {firstNodeId: candidate.move.targetNodeId},
  );
  if (!owner.checkpoint(pass, CHECKPOINT.AFTER_GROWTH_MEMBERSHIP)) return null;
  if (membershipAnswer.state !== COMMITTED_MEMBERSHIP_READ_STATE.READY) return null;
  return buildResolvedGrowthCandidate(
    owner,
    candidate,
    input,
    nodeInput,
    membershipAnswer.stamp,
  );
}

export {resolveGrowthPromoteCandidateUnderPass};
