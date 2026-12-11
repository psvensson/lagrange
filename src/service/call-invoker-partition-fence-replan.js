/**
 * Bounded per-slot outer re-plan for pre-execution PARTITION_FENCE refusals in
 * CallCellInvoker.
 *
 * Consumes only the dispatcher's canonical CallPartitionTopology.resolveShardHost
 * view (R03, R11); never inspects the refusing receiver's diagnostic hint and
 * never re-sends an identical fence. Re-plans at most once per slot for a
 * leader-only move at equal partitionVersion and activePartitionVersion (NORMAL
 * state); epoch or state moves stop immediately and surface the typed refusal.
 */

import {reportWaitBoundSpent} from '../logging/wait-bound-spent.js';
import {
  CALL_CELL_ROUTE_ERROR_CODE,
  CALL_CELL_STALE_KIND,
  CallCellRoutingError,
} from './call-cell-routing-contract.js';

const ZERO = 0;
const ONE = 1;
const DEFAULT_PARTITION_VERSION = 1;
const MAX_PARTITION_FENCE_REPLANS = 1;
const PARTITION_STATE_NORMAL = 'NORMAL';

const REPLAN_CANDIDATE_OUTCOME = Object.freeze({
  EPOCH_OR_STATE_CHANGED: 'epoch_or_state_changed',
  MOVED_LEADER: 'moved_leader',
  UNAVAILABLE: 'unavailable',
  UNCHANGED: 'unchanged',
});

const REPLAN_STOP_REASON = Object.freeze({
  MISSING_HOST_OR_PARTITION: 'missing_host_or_partition',
  NONE: 'none',
  PARTITION_EPOCH_CHANGED: 'partition_epoch_changed',
  PARTITION_STATE_NOT_NORMAL: 'partition_state_not_normal',
});

const ROUTING_ERROR_OUTCOME_BY_CODE = new Map([
  [
    CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
    REPLAN_CANDIDATE_OUTCOME.UNAVAILABLE,
  ],
  [
    CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
    REPLAN_CANDIDATE_OUTCOME.EPOCH_OR_STATE_CHANGED,
  ],
]);

const PARTITION_FENCE_REPLAN_WAIT = Object.freeze({
  awaited:
    'canonical partition leader update in dispatcher routing view after ' +
    'PARTITION_FENCE refusal',
  wait: 'CALL_INVOKER_TOPOLOGY_RETRY_DEFAULT',
});

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > ZERO;
}

function isPartitionFenceRefusalRetryable(
  error,
  executionEvidence,
  signal,
  isShardFailurePreExecutionRetryable,
) {
  return error?.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE &&
    error?.staleKind === CALL_CELL_STALE_KIND.PARTITION_FENCE &&
    isShardFailurePreExecutionRetryable(error, executionEvidence, signal);
}

function isSlotEligibleForPartitionFenceReplan(request, loopState) {
  const pageIndex = request.pageRequest?.pageIndex;
  const isMidShardPage =
    (Number.isInteger(pageIndex) && pageIndex > ZERO) ||
    Boolean(request.pageRequest?.readViewId);
  return loopState.partitionFenceReplans < MAX_PARTITION_FENCE_REPLANS &&
    !isMidShardPage &&
    isNonEmptyString(request.shard?.hostTopology?.hostNodeId) &&
    isNonEmptyString(request.shard?.partitionId);
}

function canAttemptPartitionFenceReplan(
  error,
  request,
  loopState,
  executionEvidence,
  deps,
  isShardFailurePreExecutionRetryable,
) {
  return Boolean(deps.partitionTopology) &&
    isSlotEligibleForPartitionFenceReplan(request, loopState) &&
    isPartitionFenceRefusalRetryable(
      error,
      executionEvidence,
      request.signal,
      isShardFailurePreExecutionRetryable,
    );
}

function hasEqualRoutingEpoch(candidate, refusedTopology) {
  const candidateVer = Number(
    candidate.partitionVersion ?? DEFAULT_PARTITION_VERSION,
  );
  const candidateActiveVer = Number(
    candidate.activePartitionVersion ?? DEFAULT_PARTITION_VERSION,
  );
  const refusedVer = Number(
    refusedTopology.partitionVersion ?? DEFAULT_PARTITION_VERSION,
  );
  const refusedActiveVer = Number(
    refusedTopology.activePartitionVersion ?? DEFAULT_PARTITION_VERSION,
  );
  return Number.isFinite(candidateVer) &&
    Number.isFinite(candidateActiveVer) &&
    Number.isFinite(refusedVer) &&
    Number.isFinite(refusedActiveVer) &&
    candidateVer === refusedVer &&
    candidateActiveVer === refusedActiveVer &&
    candidateVer === candidateActiveVer;
}

function resolveCandidateStopReason(candidate, refusedTopology) {
  if (!candidate || typeof candidate !== 'object' ||
      !isNonEmptyString(candidate.hostNodeId) ||
      candidate.partitionId !== refusedTopology.partitionId) {
    return REPLAN_STOP_REASON.MISSING_HOST_OR_PARTITION;
  }
  if (candidate.partitionState !== undefined &&
      String(candidate.partitionState).trim().toUpperCase() !==
        PARTITION_STATE_NORMAL) {
    return REPLAN_STOP_REASON.PARTITION_STATE_NOT_NORMAL;
  }
  if (!hasEqualRoutingEpoch(candidate, refusedTopology)) {
    return REPLAN_STOP_REASON.PARTITION_EPOCH_CHANGED;
  }
  return REPLAN_STOP_REASON.NONE;
}

function classifyPartitionFenceCandidate(candidate, refusedTopology) {
  const stopReason = resolveCandidateStopReason(candidate, refusedTopology);
  let decision;
  if (stopReason !== REPLAN_STOP_REASON.NONE) {
    decision = {
      outcome: REPLAN_CANDIDATE_OUTCOME.EPOCH_OR_STATE_CHANGED,
      reason: stopReason,
    };
  } else if (candidate.hostNodeId === refusedTopology.hostNodeId) {
    decision = {
      observedHostNodeId: candidate.hostNodeId,
      outcome: REPLAN_CANDIDATE_OUTCOME.UNCHANGED,
    };
  } else {
    decision = {
      outcome: REPLAN_CANDIDATE_OUTCOME.MOVED_LEADER,
      topology: candidate,
    };
  }
  return decision;
}

function resolveCandidateOutcome(partitionTopology, shard, refusedTopology) {
  try {
    const candidate = partitionTopology.resolveShardHost(
      shard.tableName,
      shard.partitionId,
    );
    return classifyPartitionFenceCandidate(candidate, refusedTopology);
  } catch (resolveError) {
    const mappedOutcome = resolveError instanceof CallCellRoutingError ?
      ROUTING_ERROR_OUTCOME_BY_CODE.get(resolveError.code) :
      undefined;
    if (mappedOutcome !== undefined) {
      return {code: resolveError.code, outcome: mappedOutcome};
    }
    throw resolveError;
  }
}

function reportPartitionFenceWaitSpent({
  deps,
  lastObservation,
  loopState,
  maxWaits,
  refusedTopology,
  request,
  retryIntervalMs,
  waitCount,
  waitStartedAtMs,
}) {
  const nowMs = deps.now();
  const remainingWindowMs = Math.max(
    ZERO,
    loopState.activationDeadline - waitStartedAtMs,
  );
  reportWaitBoundSpent(deps.logger, {
    ...PARTITION_FENCE_REPLAN_WAIT,
    boundMs: Math.min(maxWaits * retryIntervalMs, remainingWindowMs),
    elapsedMs: Math.max(ZERO, nowMs - waitStartedAtMs),
    lastObserved: {
      lastOutcome: lastObservation.outcome,
      ...(lastObservation.code ?
        {lastResolveCode: lastObservation.code} :
        {}),
      ...(lastObservation.observedHostNodeId ?
        {observedHostNodeId: lastObservation.observedHostNodeId} :
        {}),
      refusedHostNodeId: refusedTopology.hostNodeId,
      waitsCompleted: waitCount,
    },
    scope: () => ({
      invocationId: request.invocationId,
      partitionId: request.shard.partitionId,
      refusedHostNodeId: refusedTopology.hostNodeId,
    }),
    subject: request.shard.partitionId,
  });
}

function applyReplannedHostTopology(request, loopState, nextTopology) {
  request.shard.hostTopology = nextTopology;
  loopState.partitionFenceReplans += ONE;
  loopState.publishedActivationLease = false;
  loopState.nextLeaseRefreshAtMs = Number.NEGATIVE_INFINITY;
}

async function runPartitionFenceReplanPoll(state, waitCount) {
  const {
    deps,
    error,
    executionEvidence,
    loopState,
    policy,
    refusedTopology,
    request,
    waitStartedAtMs,
  } = state;
  const resolved = resolveCandidateOutcome(
    deps.partitionTopology,
    request.shard,
    refusedTopology,
  );
  if (resolved.outcome === REPLAN_CANDIDATE_OUTCOME.MOVED_LEADER) {
    applyReplannedHostTopology(request, loopState, resolved.topology);
    return true;
  }
  if (resolved.outcome === REPLAN_CANDIDATE_OUTCOME.EPOCH_OR_STATE_CHANGED) {
    return false;
  }
  if (waitCount >= policy.maxWaits ||
      deps.now() + policy.retryIntervalMs > loopState.activationDeadline) {
    reportPartitionFenceWaitSpent({
      deps,
      lastObservation: resolved,
      loopState,
      maxWaits: policy.maxWaits,
      refusedTopology,
      request,
      retryIntervalMs: policy.retryIntervalMs,
      waitCount,
      waitStartedAtMs,
    });
    return false;
  }
  await policy.sleepAbortable(policy.retryIntervalMs, request.signal);
  if (executionEvidence?.failed) {
    throw error;
  }
  policy.assertNotExpiredOrAborted(request.deadlineMs, request.signal, deps.now);
  return runPartitionFenceReplanPoll(state, waitCount + ONE);
}

/**
 * Attempt one bounded per-slot outer re-plan after a pre-execution
 * PARTITION_FENCE refusal. Returns true only when the dispatcher's own view
 * resolved a different canonical leader at the same routing epoch (and updates
 * request.shard.hostTopology plus loopState for re-dispatch).
 *
 * @param {Error} error Refusal surfaced by the previous shard attempt.
 * @param {Object} request Slot dispatch request (request.shard is updated).
 * @param {Object} loopState Per-slot dispatch retry state.
 * @param {Object} executionEvidence Invocation-level execution evidence.
 * @param {Object} deps Invoker collaborators (partitionTopology, now, logger).
 * @param {Object} policy Shared retry-policy primitives and wait bounds.
 * @return {Promise<boolean>} True if the slot re-planned and must re-dispatch.
 */
async function tryReplanPartitionFenceShard(
  error,
  request,
  loopState,
  executionEvidence,
  deps,
  policy,
) {
  if (!canAttemptPartitionFenceReplan(
    error,
    request,
    loopState,
    executionEvidence,
    deps,
    policy.isShardFailurePreExecutionRetryable,
  )) {
    return false;
  }
  return runPartitionFenceReplanPoll({
    deps,
    error,
    executionEvidence,
    loopState,
    policy,
    refusedTopology: request.shard.hostTopology,
    request,
    waitStartedAtMs: deps.now(),
  }, ZERO);
}

export {
  tryReplanPartitionFenceShard,
};
