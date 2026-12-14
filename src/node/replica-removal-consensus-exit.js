/**
 * Owner contract:
 * Owner: when a replica being removed leaves consensus (owner ruling F2,
 * 2026-09-26). One rule for every removal, REMOVE and REPLACE alike: a
 * replica being removed keeps participating in consensus - stepping, acking,
 * voting - until the committed configuration no longer names it, and only
 * then may its port retire. Its own RemoveNode commits in a configuration
 * that still counts it (in a two-voter group it cannot commit without its
 * ack), so a port retired earlier can cost the group its quorum.
 * Inputs: the replica's tracked partition service (its operation port: the
 * MEMBERSHIP_CHANGED and GATE_OPENED events and the committed-membership
 * witness read) and its replica identity.
 * Canonical output: a frozen {reason} (REPLICA_CONSENSUS_EXIT_REASON) once
 * the port may retire:
 *   REMOVAL_APPLIED    the replica's own applied configuration no longer
 *                      names it, read after its participation gate opened
 *                      (below the gate its absence is a lag, not a removal);
 *   GROUP_UNAVAILABLE  the port answers typed that the group is not
 *                      available to it (held, closed, retired);
 *   NO_CONSENSUS_PORT  the service has no port (no events) to participate
 *                      through;
 *   BACKSTOP           the bounded wait elapsed (a removal nobody proposed,
 *                      or an applied removal this replica never learned):
 *                      an ALARM, never a normal exit (owner decision
 *                      2026-10-04); the answer carries the last witness read
 *                      (lastObservation) and the caller logs it at ERROR;
 *   RELEASED           the caller released the wait (node shutdown);
 *   GROUP_RETIRED      never produced by this wait: the exit of a replica
 *                      whose whole group retired as a unit at a verified
 *                      durable workflow transition (amendment of ruling F2,
 *                      owner decision 2026-10-04; the caller never waits).
 * Prohibited: no services row is read as membership, and no removal kind is
 * told apart from another (a group retired as a unit never enters the wait).
 */
import {PARTITION_REPLICA_MEMBERSHIP_STATE} from
  '../partition/partition-replica-membership-constants.js';
import {readPartitionReplicaMembership} from
  '../partition/partition-service-raft-membership-administration.js';
import {COMMITTED_MEMBERSHIP_READ_PURPOSE} from
  '../raft/raft-committed-membership-constants.js';
import {RAFT_EVENT} from '../raft/raft-operation-port-constants.js';
import {COMMITTED_REPLICA_ROLE, projectReplicaRole} from
  '../raft/raft-rs-committed-membership-read.js';
import {readCommittedMembershipStamp} from
  '../rebalancer/committed-membership-bootstrap-read.js';
import {
  ReplicaOperationField,
  ReplicaOperationMessageType,
} from '../rebalancer/replica-operation-constants.js';
import {REPLICA_HANDLER_LOG_MSG} from './replica-handler-constants.js';
import {removalRowDeleteDeferred} from './replica-removal-debt-errors.js';
import {GROUP_RETIREMENT_REASON} from
  '../partition/group-retirement-evidence.js';

const REPLICA_CONSENSUS_EXIT_REASON = Object.freeze({
  LEADER_REMOVAL_COMMITTED: 'leader_removal_committed',
  REMOVAL_APPLIED: 'own-removal-applied',
  GROUP_UNAVAILABLE: 'consensus-group-unavailable',
  NO_CONSENSUS_PORT: 'no-consensus-port',
  BACKSTOP: 'removal-commit-backstop-elapsed',
  RELEASED: 'consensus-exit-wait-released',
  GROUP_RETIRED: GROUP_RETIREMENT_REASON,
});
// The events after which the replica's own configuration may no longer name
// it: an applied configuration change, and its gate opening (the read below
// the gate never counts an absence).
const EXIT_WAKE_EVENTS = Object.freeze([
  RAFT_EVENT.MEMBERSHIP_CHANGED,
  RAFT_EVENT.GATE_OPENED,
]);
const FUNCTION_TYPE = 'function';
const ABORT_EVENT = 'abort';
const REPLICA_HANDLER_TARGET_SUFFIX = '/service/replica-handler';
// ends-on: committed membership read observes replica ABSENT or node shuts down
const DEFAULT_UNTRACKED_VOTER_EXIT_TIMEOUT_MS = 2000;
// ends-on: next committed membership poll tick
const DEFAULT_UNTRACKED_VOTER_EXIT_POLL_MS = 100;
const CRITICAL_PRIORITY = 'critical';

/**
 * The exit one witness read of the replica's own configuration allows, or
 * null while the replica must keep participating.
 * @param {Object} observation - readPartitionReplicaMembership's answer.
 * @return {string|null} A REPLICA_CONSENSUS_EXIT_REASON, or null.
 */
function consensusExitOf(observation) {
  if (observation.state === PARTITION_REPLICA_MEMBERSHIP_STATE.UNAVAILABLE) {
    return REPLICA_CONSENSUS_EXIT_REASON.GROUP_UNAVAILABLE;
  }
  if (observation.state === PARTITION_REPLICA_MEMBERSHIP_STATE.VOTER ||
      observation.gateOpen !== true) {
    return null;
  }
  return REPLICA_CONSENSUS_EXIT_REASON.REMOVAL_APPLIED;
}

/**
 * Wait until the replica being removed may retire its port.
 * @param {Object|null} service - The replica's tracked partition service.
 * @param {Object} options
 * @param {string} options.replicaId - The replica being removed.
 * @param {number} options.backstopMs - The bound on the wait.
 * @param {AbortSignal} [options.signal] - Releases the wait.
 * @return {Promise<Object>} Frozen {reason}.
 */
function awaitReplicaConsensusExit(service, {replicaId, backstopMs, signal}) {
  // The read itself goes through the partition's one witness read (which
  // answers UNAVAILABLE for a port without the committed read).
  const port = service?.raft;
  if (typeof port?.subscribe !== FUNCTION_TYPE) {
    return Promise.resolve(Object.freeze({
      reason: REPLICA_CONSENSUS_EXIT_REASON.NO_CONSENSUS_PORT}));
  }
  return new Promise((resolve) => {
    let settled = false;
    const unsubscribers = [];
    let timer = null;
    // The last witness read: on BACKSTOP it says why no exit event came.
    let lastObservation = null;
    const onAbort = () => finish(REPLICA_CONSENSUS_EXIT_REASON.RELEASED);
    function finish(reason) {
      if (settled) {
        return;
      }
      settled = true;
      for (const unsubscribe of unsubscribers) {
        unsubscribe();
      }
      clearTimeout(timer);
      signal?.removeEventListener?.(ABORT_EVENT, onAbort);
      resolve(Object.freeze(reason === REPLICA_CONSENSUS_EXIT_REASON.BACKSTOP ?
        {reason, lastObservation} : {reason}));
    }
    // A read outside the port's own drain (never re-entered from inside the
    // event that woke it); a read that throws means the port cannot answer.
    const check = () => queueMicrotask(() => {
      if (settled) {
        return;
      }
      readPartitionReplicaMembership(service, replicaId).then(
        (observation) => {
          lastObservation = Object.freeze({state: observation?.state ?? null,
            gateOpen: observation?.gateOpen ?? null});
          const reason = consensusExitOf(observation);
          if (reason !== null) {
            finish(reason);
          }
        },
        () => finish(REPLICA_CONSENSUS_EXIT_REASON.GROUP_UNAVAILABLE));
    });
    if (signal?.aborted) {
      finish(REPLICA_CONSENSUS_EXIT_REASON.RELEASED);
      return;
    }
    signal?.addEventListener?.(ABORT_EVENT, onAbort, {once: true});
    for (const eventName of EXIT_WAKE_EVENTS) {
      const unsubscribe = port.subscribe(eventName, check);
      if (typeof unsubscribe === FUNCTION_TYPE) {
        unsubscribers.push(unsubscribe);
      }
    }
    timer = setTimeout(
      () => finish(REPLICA_CONSENSUS_EXIT_REASON.BACKSTOP), backstopMs);
    timer.unref?.();
    check();
  });
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function resolveLeaderTargetFromStamp(stamp) {
  const leaderReplicaId = stamp?.leaderId;
  if (!isNonEmptyString(leaderReplicaId)) return null;
  const identities = stamp.identities;
  const nodeIds = stamp.nodeIds;
  if (!identities || !nodeIds) return null;
  const match = Object.entries(identities).find(([, id]) => id === leaderReplicaId);
  const leaderNodeId = match ? nodeIds[match[0]] : null;
  return isNonEmptyString(leaderNodeId) ? {leaderNodeId, leaderReplicaId} : null;
}

async function requestLeaderRetireUntrackedVoter(handler, stamp, partitionId, replicaId) {
  const leader = resolveLeaderTargetFromStamp(stamp);
  if (!leader || !handler.messageRouter) return;
  await handler.messageRouter.deliver(
    `${leader.leaderNodeId}${REPLICA_HANDLER_TARGET_SUFFIX}`,
    {
      [ReplicaOperationField.TYPE]: ReplicaOperationMessageType.RETIRE_REPLICA_PEER,
      [ReplicaOperationField.PARTITION_ID]: partitionId,
      [ReplicaOperationField.REPLICA_ID]: leader.leaderReplicaId,
      [ReplicaOperationField.SOURCE_REPLICA_ID]: replicaId,
    },
    {
      targetNodeId: leader.leaderNodeId,
      deliveryPriority: CRITICAL_PRIORITY,
      timeoutMs: DEFAULT_UNTRACKED_VOTER_EXIT_TIMEOUT_MS,
    },
  );
}

function sleepUntrackedExitPoll(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function resolvePositiveMs(value, defaultMs) {
  return Number.isFinite(value) && value > 0 ? value : defaultMs;
}

async function readCommittedStampForUntrackedExit(handler, request) {
  const {operationId, partitionId, replicaId} = request;
  let stamp = null;
  try {
    stamp = await readCommittedMembershipStamp(handler, partitionId, {
      purpose: COMMITTED_MEMBERSHIP_READ_PURPOSE.RETIREMENT,
    });
  } catch (error) {
    handler.logger?.debug?.(REPLICA_HANDLER_LOG_MSG.REMOVE_CONSENSUS_EXIT, {
      operationId, replicaId, partitionId, nodeId: handler.nodeId,
      error: error?.message ?? String(error),
    });
  }
  return stamp;
}

async function requestUntrackedVoterRetirement(handler, stamp, request) {
  const {operationId, partitionId, replicaId} = request;
  try {
    await requestLeaderRetireUntrackedVoter(handler, stamp, partitionId, replicaId);
  } catch (error) {
    handler.logger?.debug?.(REPLICA_HANDLER_LOG_MSG.REMOVE_CONSENSUS_EXIT, {
      operationId, replicaId, partitionId, nodeId: handler.nodeId,
      error: error?.message ?? String(error),
    });
  }
}

async function awaitUntrackedVoterConsensusExit(handler, request) {
  const {operationId, partitionId, replicaId} = request;
  const timeoutMs = resolvePositiveMs(
    handler.untrackedVoterConsensusExitTimeoutMs,
    DEFAULT_UNTRACKED_VOTER_EXIT_TIMEOUT_MS,
  );
  const pollMs = resolvePositiveMs(
    handler.untrackedVoterConsensusExitPollMs,
    DEFAULT_UNTRACKED_VOTER_EXIT_POLL_MS,
  );
  const deadlineMs = Date.now() + timeoutMs;
  let retireRequested = false;

  while (!handler.shuttingDown) {
    const stamp = await readCommittedStampForUntrackedExit(handler, request);
    if (stamp && projectReplicaRole(stamp, replicaId) === COMMITTED_REPLICA_ROLE.ABSENT) {
      const exit = Object.freeze({reason: REPLICA_CONSENSUS_EXIT_REASON.LEADER_REMOVAL_COMMITTED});
      handler.logger.info(REPLICA_HANDLER_LOG_MSG.REMOVE_CONSENSUS_EXIT, {
        operationId, replicaId, partitionId, nodeId: handler.nodeId, reason: exit.reason,
      });
      return exit;
    }
    if (stamp && !retireRequested) {
      retireRequested = true;
      await requestUntrackedVoterRetirement(handler, stamp, request);
      continue;
    }
    if (Date.now() >= deadlineMs) {
      throw removalRowDeleteDeferred(replicaId);
    }
    await sleepUntrackedExitPoll(Math.min(pollMs, Math.max(1, deadlineMs - Date.now())));
  }
  throw removalRowDeleteDeferred(replicaId);
}

/**
 * When the retiring replica leaves consensus. A replica of a group retired
 * as a unit (a verified group-retirement REMOVE, owner decision 2026-10-04)
 * leaves at once: its whole group ends at the durable workflow transition,
 * nobody proposes a conf change for it, and nothing commits in it again.
 * Every other removal keeps participating until its own removal applies
 * (ruling F2).
 * @param {Object} handler
 * @param {Object} request
 * @param {Object|null} service
 * @return {Promise<Object>} Frozen {reason}.
 */
function leaveConsensus(handler, request, service) {
  const {operationId, partitionId, replicaId} = request;
  if (request.groupRetirement?.retire === true) {
    const exit = Object.freeze({
      reason: REPLICA_CONSENSUS_EXIT_REASON.GROUP_RETIRED});
    handler.logger.info(REPLICA_HANDLER_LOG_MSG.REMOVE_CONSENSUS_EXIT, {
      operationId, replicaId, partitionId, nodeId: handler.nodeId,
      reason: exit.reason, groupRetirementKind: request.groupRetirement.kind,
    });
    return Promise.resolve(exit);
  }
  if (request.learnerRetirement !== undefined) {
    const exit = Object.freeze({reason: REPLICA_CONSENSUS_EXIT_REASON.LEADER_REMOVAL_COMMITTED});
    handler.logger.info(REPLICA_HANDLER_LOG_MSG.REMOVE_CONSENSUS_EXIT, {
      operationId, replicaId, partitionId, nodeId: handler.nodeId, reason: exit.reason,
    });
    return Promise.resolve(exit);
  }
  if (!service && request.voterRetirement !== undefined && handler?.messageRouter) {
    return awaitUntrackedVoterConsensusExit(handler, request);
  }
  return handler.awaitReplicaRemovalConsensusExit(service, {
    operationId,
    replicaId,
    partitionId,
  });
}

export {REPLICA_CONSENSUS_EXIT_REASON, awaitReplicaConsensusExit, leaveConsensus};
