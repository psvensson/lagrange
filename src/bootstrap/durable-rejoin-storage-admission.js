import {ENTITY_TYPE} from '../constants/addresses.js';
import {
  COMMITTED_MEMBERSHIP_REFUSAL,
} from '../raft/raft-committed-membership-constants.js';
import {isConsensusInitRefusal} from '../raft/raft-operation-port.js';
import {isCatchupLearnerRaftRole} from '../raft/replica-voter-readiness.js';
import {ReplicaStatus} from '../rebalancer/replica-status.js';
import {
  claimLearnerDiskRejoin, isLearnerRetirementToken,
} from '../node/replica-learner-retirement-lifecycle.js';
import {observeAuthoritativeReplicaLifecycle} from
  '../node/replica-state-machine-lifecycle-observation.js';

const DURABLE_REJOIN_LIFECYCLE_AUTHORITY_MISSING_MSG =
  'Durable rejoin replica refused: lifecycle authority changed';
const DURABLE_REJOIN_LIFECYCLE_AUTHORITY_UNAVAILABLE_MSG =
  'Durable rejoin replica refused: lifecycle authority unavailable';
const DURABLE_REJOIN_REPLICA_AUTHORITATIVELY_GONE_MSG =
  'Durable rejoin replica skipped: authoritatively absent or terminal';
const DURABLE_REJOIN_RECORD_MISSING_MSG =
  'Durable rejoin replica refused: no durable consensus record (O4)';
const DURABLE_REJOIN_PLACEMENT_RETIREMENT_DISK_MSG =
  'Durable rejoin disk belongs to placement retirement';
const DURABLE_REJOIN_EXCLUDED_FENCED = 'DURABLE_REJOIN_EXCLUDED_FENCED';
const DURABLE_REJOIN_EXCLUDED_FENCED_MSG =
  'Durable rejoin replica excluded by local membership-recovery fence';
const DURABLE_REJOIN_PLACEMENT_RETIREMENT_OWNS_DISK =
  'DURABLE_REJOIN_PLACEMENT_RETIREMENT_OWNS_DISK';
const DURABLE_REJOIN_REPLICA_AUTHORITATIVELY_GONE =
  'DURABLE_REJOIN_REPLICA_AUTHORITATIVELY_GONE';
const DURABLE_REJOIN_LIFECYCLE_AUTHORITY_CHANGED =
  'DURABLE_REJOIN_LIFECYCLE_AUTHORITY_CHANGED';
const DURABLE_REJOIN_LIFECYCLE_AUTHORITY_UNAVAILABLE =
  'DURABLE_REJOIN_LIFECYCLE_AUTHORITY_UNAVAILABLE';
const MAX_AUTHORITY_OBSERVATION_ATTEMPTS = 20;
// ends-on: authoritative services-p1 replica lifecycle observation becomes available
const AUTHORITY_OBSERVATION_POLL_INTERVAL_MS = 250;

function isDurableRecordMissingRefusal(error) {
  return isConsensusInitRefusal(error, ENTITY_TYPE.PARTITION) &&
    error.consensus?.reason ===
      COMMITTED_MEMBERSHIP_REFUSAL.DURABLE_RECORD_MISSING;
}

function isAuthoritativelyGoneReplicaRow(row) {
  return row === null || row === undefined ||
    row.status === ReplicaStatus.REMOVED ||
    row.status === ReplicaStatus.FAILED;
}

function classifySkippedDurableRejoinError(error) {
  if (error?.code === DURABLE_REJOIN_PLACEMENT_RETIREMENT_OWNS_DISK) {
    return DURABLE_REJOIN_PLACEMENT_RETIREMENT_DISK_MSG;
  }
  if (error?.code === DURABLE_REJOIN_REPLICA_AUTHORITATIVELY_GONE) {
    return DURABLE_REJOIN_REPLICA_AUTHORITATIVELY_GONE_MSG;
  }
  if (error?.code === DURABLE_REJOIN_EXCLUDED_FENCED) {
    return DURABLE_REJOIN_EXCLUDED_FENCED_MSG;
  }
  return isDurableRecordMissingRefusal(error) ?
    DURABLE_REJOIN_RECORD_MISSING_MSG : null;
}

function buildExcludedFencedRejoinError(replicaId) {
  const error = new Error(
    `${DURABLE_REJOIN_EXCLUDED_FENCED_MSG}: ${replicaId}`,
  );
  error.code = DURABLE_REJOIN_EXCLUDED_FENCED;
  return error;
}

function matchesRestoreGeneration(row, authority) {
  return Number.isSafeInteger(authority?.replicaCreatedAt) && row?.created_at ===
    authority.replicaCreatedAt && row.service_id === authority.replicaId &&
    row.partition_id === authority.partitionId && row.node_id === authority.nodeId;
}

function rowMatchesRestoreAuthority(row, authority) {
  if (!matchesRestoreGeneration(row, authority) || !Number.isFinite(authority.durableVersion)) {
    return false;
  }
  const expected = {
    service_type: authority.serviceType,
    status: authority.status,
    [authority.durableVersionColumn]: authority.durableVersion,
  };
  return Object.entries(expected).every(([field, value]) =>
    row?.[field] === value);
}

async function claimRestoreGeneration(stateMachine, row) {
  return isCatchupLearnerRaftRole(row.raft_role) ?
    claimLearnerDiskRejoin(stateMachine, row) : true;
}

async function pollAvailableReplicaLifecycle(
  replicaStateMachine,
  replicaId,
  remainingAttempts,
  pollIntervalMs,
) {
  const observation = await observeAuthoritativeReplicaLifecycle(
    replicaStateMachine,
    replicaId,
  );
  if (observation?.available === true || remainingAttempts <= 1) {
    return observation;
  }
  if (pollIntervalMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
  return pollAvailableReplicaLifecycle(
    replicaStateMachine,
    replicaId,
    remainingAttempts - 1,
    pollIntervalMs,
  );
}

async function observeAvailableReplicaLifecycle(replicaStateMachine, replicaId, options) {
  const maxAttempts = Number.isSafeInteger(options?.maxAuthorityObservationAttempts) &&
      options.maxAuthorityObservationAttempts > 0 ?
    options.maxAuthorityObservationAttempts :
    MAX_AUTHORITY_OBSERVATION_ATTEMPTS;
  const pollIntervalMs = Number.isFinite(options?.authorityObservationPollIntervalMs) &&
      options.authorityObservationPollIntervalMs >= 0 ?
    options.authorityObservationPollIntervalMs :
    AUTHORITY_OBSERVATION_POLL_INTERVAL_MS;
  return pollAvailableReplicaLifecycle(
    replicaStateMachine,
    replicaId,
    maxAttempts,
    pollIntervalMs,
  );
}

async function assertDurableRejoinStorageAdmission(
  replicaStateMachine,
  options,
) {
  if (options.restoringExistingReplica !== true) return;
  const observation = await observeAvailableReplicaLifecycle(
    replicaStateMachine,
    options.replicaId,
    options,
  );
  if (observation?.available !== true) {
    const unavailableError = new Error(
      `${DURABLE_REJOIN_LIFECYCLE_AUTHORITY_UNAVAILABLE_MSG}: ${options.replicaId}`,
    );
    unavailableError.code = DURABLE_REJOIN_LIFECYCLE_AUTHORITY_UNAVAILABLE;
    unavailableError.deferRetry = true;
    throw unavailableError;
  }
  const retirementOwnsDisk =
    matchesRestoreGeneration(observation.row, options.lifecycleAuthority) &&
    isLearnerRetirementToken(observation.row.cleanup_token);
  if (!retirementOwnsDisk &&
      rowMatchesRestoreAuthority(observation.row, options.lifecycleAuthority) &&
      await claimRestoreGeneration(replicaStateMachine, observation.row)) {
    return;
  }
  const authoritativelyGone =
    !retirementOwnsDisk && isAuthoritativelyGoneReplicaRow(observation.row);
  const error = new Error(
    `${authoritativelyGone ?
      DURABLE_REJOIN_REPLICA_AUTHORITATIVELY_GONE_MSG :
      DURABLE_REJOIN_LIFECYCLE_AUTHORITY_MISSING_MSG}: ${options.replicaId}`,
  );
  error.code = retirementOwnsDisk ?
    DURABLE_REJOIN_PLACEMENT_RETIREMENT_OWNS_DISK :
    (authoritativelyGone ?
      DURABLE_REJOIN_REPLICA_AUTHORITATIVELY_GONE :
      DURABLE_REJOIN_LIFECYCLE_AUTHORITY_CHANGED);
  error.deferRetry = !authoritativelyGone;
  throw error;
}

export {
  DURABLE_REJOIN_LIFECYCLE_AUTHORITY_UNAVAILABLE,
  DURABLE_REJOIN_PLACEMENT_RETIREMENT_OWNS_DISK,
  DURABLE_REJOIN_REPLICA_AUTHORITATIVELY_GONE,
  assertDurableRejoinStorageAdmission,
  buildExcludedFencedRejoinError,
  classifySkippedDurableRejoinError,
};
