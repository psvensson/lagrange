import {
  isSystemTablePartition,
} from '../bootstrap/system-partition-classification.js';
import {QUERY_EXECUTOR_SHARED} from './query-executor-shared.js';
import {
  isWriteOutcomeUnknown,
  pickTypedWriteAnswer,
} from '../partition/partition-write-kernel.js';
import {
  PARTICIPANT_TRANSACTION_BYTES,
} from '../partition/partition-participant-transaction-constants.js';
import {
  OWNER_FACT_UNAVAILABLE_REASON,
} from '../control-plane/control-plane-owner-fact-read-contract.js';
import {
  PARTITION_MEMBERSHIP_RECOVERY_ERROR,
} from '../partition/partition-membership-recovery-constants.js';
import {
  TRANSPORT_DELIVERY_OUTCOME_REASON_CODE,
  classifyThrownDeliveryError,
  deliveryTransportOf,
} from '../transport/transport-semantic-outcome.js';
import {
  ROUTER_RESPONSE_FRAME_OVERSIZED_ERROR_CODE,
} from '../transport/transport-error-codes.js';
import {QUERY_OPERATION} from './query-constants.js';
import {QUERY_RESULT_BUDGET_ERROR_CODE} from './query-result-budget.js';
import {
  UNKNOWN_OUTCOME_DECISION,
  isSettledParticipantStagingFailure,
} from './query-executor-unknown-outcome.js';

const {
  CONTROL_PLANE_WRITE_RETRY_DECISION_STATE,
  ERRORS,
  QUERY_ERROR_CODE,
  QUERY_ERROR_MSG,
  QUERY_EXECUTOR_LITERAL,
  QUERY_LOG_MSG,
  QUERY_RESPONSE_TYPE,
  QUERY_ROUTING_REPAIR_REASON,
  isRemovalFencedWriteFailure,
  normalizeParticipantRetryAfterMs,
  resolveParticipantBackpressureState,
} = QUERY_EXECUTOR_SHARED;

const LOCAL_NUM_PLANNING_REFRESH_MAX_ATTEMPTS = 30;
const LOCAL_STR_PLANNING_SNAPSHOT_REFRESH_PENDING =
  'planning_snapshot_refresh_pending';
const LOCAL_PLANNING_REFRESH_PENDING_CODES = Object.freeze([
  LOCAL_STR_PLANNING_SNAPSHOT_REFRESH_PENDING,
  'unavailable_stale',
  'committed_read_pending',
  'committed_read_failed',
  'serve_eligibility_unavailable',
]);
const ADDRESS_NODE_SEPARATOR = '/';
const UNBOUND_ROLLBACK_ENTRY_SUFFIX =
  `${PARTICIPANT_TRANSACTION_BYTES.IDENTITY_SEPARATOR}` +
  `${PARTICIPANT_TRANSACTION_BYTES.UNBOUND_ROLLBACK_ENTRY_SUFFIX}`;

// A candidate failure is a thrown router Error or one delivery reading (the
// partition's answer, or the transport outcome when undelivered); its text
// and code come from the thrown error's transport outcome or the reading.
function failureFactsOf(failure) {
  return failure instanceof Error ? classifyThrownDeliveryError(failure) : failure ?? {};
}

function normalizeOptionalQueryString(value, fallback = null) {
  return typeof value === QUERY_EXECUTOR_LITERAL.STRING_STRING &&
    value.length > 0 ?
    value :
    fallback;
}

function isDisconnectedOrReconnectingNode(executor, participantNodeId) {
  if (
    !normalizeOptionalQueryString(participantNodeId) ||
    typeof executor.messageRouter?.getConnectionState !==
      QUERY_EXECUTOR_LITERAL.STRING_FUNCTION
  ) {
    return false;
  }
  const connectionState = executor.messageRouter.getConnectionState(
    participantNodeId,
  );
  return (
    connectionState === QUERY_EXECUTOR_LITERAL.STRING_RECONNECTING ||
    connectionState === QUERY_EXECUTOR_LITERAL.STRING_DISCONNECTED
  );
}

function isOutcomeLeaderUnavailable(executor, failure) {
  const outcome = failureFactsOf(failure);
  const errorMessage =
    typeof outcome.error === QUERY_EXECUTOR_LITERAL.STRING_STRING ?
      outcome.error :
      QUERY_EXECUTOR_LITERAL.STRING_VALUE;
  const errorCode =
    typeof outcome.errorCode === QUERY_EXECUTOR_LITERAL.STRING_STRING ?
      outcome.errorCode :
      null;
  return Boolean(executor.isLeaderUnavailable(errorMessage, errorCode));
}

function resolveRetryableLeaderFailureRetryAfterMs({
  executor,
  failure,
  forRead,
  participantNodeId,
}) {
  const explicitRetryAfterMs = normalizeParticipantRetryAfterMs(
    failure?.retryAfterMs,
  );
  if (explicitRetryAfterMs !== null) {
    return explicitRetryAfterMs;
  }
  if (
    forRead ||
    !isDisconnectedOrReconnectingNode(executor, participantNodeId) ||
    !isOutcomeLeaderUnavailable(executor, failure)
  ) {
    return null;
  }
  const reconnectIntervalMs = Number(
    executor.messageRouter?.reconnectIntervalMs,
  );
  return Number.isFinite(reconnectIntervalMs) && reconnectIntervalMs > 0 ?
    Math.floor(reconnectIntervalMs) :
    null;
}

function buildQueryPartitionCandidateFailureDetails({
  executor,
  failure,
  forRead,
  participantNodeId,
  participantAddress,
}) {
  return {
    // The failed answer's typed fields (its code, its entryId) travel with
    // it to the delivery's failure result.
    ...pickTypedWriteAnswer(failure),
    errorCode: failureFactsOf(failure).errorCode ?? null,
    ...(typeof failure?.refusalLayer === QUERY_EXECUTOR_LITERAL.STRING_STRING ?
      {refusalLayer: failure.refusalLayer} :
      {}),
    retryAfterMs: resolveRetryableLeaderFailureRetryAfterMs({
      executor,
      failure,
      forRead,
      participantNodeId,
    }),
    deferRetry: failure?.deferRetry,
    participantNodeId,
    participantAddress,
    backpressured: resolveParticipantBackpressureState(failure),
  };
}

function collectDeniedNodeCodes(deniedByNodeId) {
  const codes = new Set();
  for (const entry of Object.values(deniedByNodeId || {})) {
    for (const rawCode of entry?.reasonCodes || []) {
      const code =
        typeof rawCode === QUERY_EXECUTOR_LITERAL.STRING_STRING ?
          rawCode :
          typeof rawCode?.code === QUERY_EXECUTOR_LITERAL.STRING_STRING ?
            rawCode.code :
            null;
      if (code) {
        codes.add(code);
      }
    }
  }
  return [...codes];
}

function resolveNonEmptyDeniedByNodeId(routingSnapshot) {
  const deniedByNodeId = routingSnapshot?.deniedByNodeId;
  return deniedByNodeId &&
    typeof deniedByNodeId === 'object' &&
    Object.keys(deniedByNodeId).length > 0 ?
    deniedByNodeId :
    null;
}

function buildQueryPartitionRoutingDenialFailureDetails(routingSnapshot = null) {
  const deniedByNodeId = resolveNonEmptyDeniedByNodeId(routingSnapshot);
  const codes = deniedByNodeId ? collectDeniedNodeCodes(deniedByNodeId) : [];
  const details = {
    routingReasonCode: normalizeOptionalQueryString(
      routingSnapshot?.reasonCode,
      null,
    ),
    routingReadinessDimension: normalizeOptionalQueryString(
      routingSnapshot?.routingReadinessDimension,
      null,
    ),
  };
  if (codes.length > 0) {
    details.routingDenialReasonCodes = codes;
  }
  if (deniedByNodeId) {
    details.deniedByNodeId = deniedByNodeId;
  }
  return details;
}

function resolveNoCandidateErrorMessage({
  forRead,
  hasRoutableService,
  hasPartitionRecord,
  isFinalWriteAttempt,
}) {
  if (forRead) {
    return QUERY_ERROR_MSG.PARTITION_SERVICE_NOT_FOUND;
  }
  if (hasRoutableService) {
    return ERRORS.NO_LEADER_AVAILABLE_FOR_WRITE;
  }
  return hasPartitionRecord && !isFinalWriteAttempt ?
    ERRORS.PARTITION_SERVICE_NOT_FOUND :
    QUERY_ERROR_MSG.PARTITION_SERVICE_NOT_FOUND;
}

function hasPlanningRefreshPendingDenial(routingSnapshot) {
  return Object.values(routingSnapshot?.deniedByNodeId || {}).some((entry) =>
    Array.isArray(entry?.reasonCodes) &&
    entry.reasonCodes.some((code) =>
      LOCAL_PLANNING_REFRESH_PENDING_CODES.includes(String(code?.code ?? code)),
    ),
  );
}

function clearPinnedCandidateAddress(
  executor,
  executionOptions,
  partitionId,
  address,
) {
  if (
    executor.getSessionPartitionAddress(
      executionOptions.sessionId,
      partitionId,
    ) === address
  ) {
    executor.clearSessionPartitionAddress(
      executionOptions.sessionId,
      partitionId,
    );
  }
}

function applySuccessfulCandidateAffinity(
  executor,
  executionOptions,
  partitionId,
  address,
  forRead,
) {
  executor.clearTemporarilyUnroutableAddress(partitionId, address);
  if (executionOptions.clearSessionPartitionAffinityOnSuccess === true) {
    executor.clearSessionPartitionAddress(
      executionOptions.sessionId,
      partitionId,
    );
  } else if (!forRead || Boolean(executionOptions?.transactionIdentity)) {
    executor.setSessionPartitionAddress(
      executionOptions.sessionId,
      partitionId,
      address,
    );
  }
}

function resolveRedirectParticipantNodeId(leaderAddress, fallbackNodeId) {
  return typeof leaderAddress === QUERY_EXECUTOR_LITERAL.STRING_STRING &&
    leaderAddress.includes(ADDRESS_NODE_SEPARATOR) ?
    leaderAddress.split(ADDRESS_NODE_SEPARATOR)[0] || fallbackNodeId :
    fallbackNodeId;
}

function hasNonEmptyWriteEntryId(executionOptions) {
  return typeof executionOptions?.entryId === QUERY_EXECUTOR_LITERAL.STRING_STRING &&
    executionOptions.entryId.length > 0;
}

function settleUnresolvedCaughtWriteError({
  executor,
  forRead,
  executionOptions,
  errorMessage,
  error,
  serviceInfo,
  address,
  recordCandidateFailure,
  widenWriteCandidate,
  buildFailureResult,
}) {
  if (hasNonEmptyWriteEntryId(executionOptions)) {
    recordCandidateFailure(errorMessage, error, serviceInfo?.nodeId, address);
    widenWriteCandidate(address);
    return null;
  }
  return buildFailureResult(
    errorMessage,
    buildQueryPartitionCandidateFailureDetails({
      executor,
      failure: error,
      forRead,
      participantNodeId: serviceInfo?.nodeId,
      participantAddress: address,
    }),
  );
}

function isUnredirectedPublishedLeaderReadRefusal(response, delivery = null) {
  if (response?.leaderAddress) return false;
  const failureCode = response?.failureCode ?? null;
  if (failureCode === OWNER_FACT_UNAVAILABLE_REASON.NOT_LEADER ||
      failureCode === PARTITION_MEMBERSHIP_RECOVERY_ERROR.RETIRED_MEMBER_FENCED) {
    return true;
  }
  return delivery !== null &&
    deliveryTransportOf(delivery).reasonCode ===
      TRANSPORT_DELIVERY_OUTCOME_REASON_CODE.NO_HANDLER;
}

async function refreshPublishedLeaderForRead({
  executor, partitionId, routingSnapshot, serviceInfo, routingReadinessDimension,
  getRemainingExecutionBudgetMs, resolveAttemptCandidates, attemptedAddresses, refreshState,
}) {
  if (refreshState.awaited || refreshState.allowed !== true) return false;
  refreshState.awaited = true;
  const remainingMs = getRemainingExecutionBudgetMs();
  if (remainingMs !== null && remainingMs <= 0) return false;
  const refreshed = await executor.refreshRoutingMetadataOverlay(routingSnapshot, {
    partitionId,
    participantNodeId: serviceInfo?.nodeId || null,
    routingReadinessDimension,
    requireAuthoritativeOwnerRpc: true,
    queryTimeoutMs: remainingMs,
    refreshReason: QUERY_ROUTING_REPAIR_REASON.NO_HANDLER_STALE_SERVICE,
  });
  if (refreshed !== true) return false;
  const nextResolution = resolveAttemptCandidates();
  return nextResolution.routingSnapshot?.canonicalLeaderNodeId !==
      routingSnapshot?.canonicalLeaderNodeId ||
    nextResolution.candidates.some((candidate) =>
      candidate?.address && !attemptedAddresses.has(candidate.address));
}

function createPublishedLeaderRefreshState(
  forRead, requireCanonicalLeader, executionOptions,
) {
  return {
    awaited: false,
    allowed: forRead && requireCanonicalLeader &&
      executionOptions?.allowPublishedLeaderRefresh !== false,
  };
}

function resolveNoHandlerCandidateOptions(forRead, requireCanonicalLeader) {
  return forRead && requireCanonicalLeader ?
    {allowCandidateWidening: false, skipRoutingRepair: true} :
    {};
}

function isThrownNoHandlerFailure(executor, errorMessage, error) {
  return executor.isNoHandlerFailure(errorMessage) ||
    classifyThrownDeliveryError(error).reasonCode ===
      TRANSPORT_DELIVERY_OUTCOME_REASON_CODE.NO_HANDLER;
}

async function handleNoHandlerOrFencedReply({
  delivery, candidateState, serviceInfo, address, response,
  forRead, requireCanonicalLeader, recordCandidateFailure,
  tryRefreshPublishedLeader, widenWriteCandidate,
}) {
  const noHandler = deliveryTransportOf(delivery).reasonCode ===
    TRANSPORT_DELIVERY_OUTCOME_REASON_CODE.NO_HANDLER;
  if (!noHandler && !isRemovalFencedWriteFailure(response)) {
    return {handled: false, noHandler: false, shouldBreak: false};
  }
  const repairOptions = resolveNoHandlerCandidateOptions(forRead, requireCanonicalLeader);
  const defaultError = noHandler ?
    `${ERRORS.NO_HANDLER_FOR_ADDRESS} ${address}` : ERRORS.QUERY_FAILED;
  const errorMessage = response.error || defaultError;
  if (noHandler) {
    await candidateState.handleNoHandlerCandidate(serviceInfo, address, repairOptions);
  } else {
    await candidateState.handleRemovalFencedCandidate(serviceInfo, address, repairOptions);
  }
  recordCandidateFailure(errorMessage, response, serviceInfo?.nodeId, address);
  if (forRead && requireCanonicalLeader) {
    return {handled: true, noHandler, shouldBreak: await tryRefreshPublishedLeader(serviceInfo)};
  }
  widenWriteCandidate(address);
  return {handled: true, noHandler, shouldBreak: false};
}

async function handleNoHandlerThrownError({
  candidateState, serviceInfo, address, errorMessage, error,
  forRead, requireCanonicalLeader, isLeaderPinnedDelivery, candidateIndex,
  executionOptions, executor, partitionId, recordCandidateFailure, tryRefreshPublishedLeader,
}) {
  await candidateState.handleNoHandlerCandidate(
    serviceInfo, address, resolveNoHandlerCandidateOptions(forRead, requireCanonicalLeader),
  );
  recordCandidateFailure(errorMessage, error, serviceInfo?.nodeId, address);
  if (forRead && requireCanonicalLeader) {
    return await tryRefreshPublishedLeader(serviceInfo);
  }
  const nodeId = serviceInfo?.nodeId || null;
  candidateState.queueLeaderRecoveryCandidates(candidateIndex, nodeId);
  if (isLeaderPinnedDelivery) {
    clearPinnedCandidateAddress(executor, executionOptions, partitionId, address);
    candidateState.queueLeaderRecoveryCandidates(candidateIndex, nodeId);
  }
  return false;
}

async function shouldBreakForPublishedLeaderReadRefusal({
  requireCanonicalLeader, response, delivery, serviceInfo, tryRefreshPublishedLeader,
}) {
  if (!requireCanonicalLeader || !isUnredirectedPublishedLeaderReadRefusal(response, delivery)) {
    return false;
  }
  return await tryRefreshPublishedLeader(serviceInfo);
}

function isDeterministicNonRetryableReadErrorCode(errorCode) {
  return errorCode === ROUTER_RESPONSE_FRAME_OVERSIZED_ERROR_CODE ||
    errorCode === QUERY_RESULT_BUDGET_ERROR_CODE.BYTES_EXHAUSTED ||
    errorCode === QUERY_ERROR_CODE.STALE_PARTITION_EPOCH;
}

function isMemberRemovalFencedFailure(failure, failureFacts) {
  return failure?.failureCode === PARTITION_MEMBERSHIP_RECOVERY_ERROR.RETIRED_MEMBER_FENCED ||
    failureFacts?.failureCode === PARTITION_MEMBERSHIP_RECOVERY_ERROR.RETIRED_MEMBER_FENCED;
}

// Deterministic payload/frame size refusals and settled participant staging
// refusals fail identically across retry rounds; abort read delivery on the
// first answer. Replica-local RETIRED_MEMBER_FENCED stays eligible for
// published-leader refresh and surviving-replica failover.
function isDeterministicNonRetryableReadFailure(failure, delivery = null) {
  const transportErrorCode = delivery ?
    deliveryTransportOf(delivery).errorCode :
    null;
  const failureFacts = failureFactsOf(failure);
  const failureErrorCode = failureFacts.errorCode ?? null;
  if (isDeterministicNonRetryableReadErrorCode(transportErrorCode) ||
      isDeterministicNonRetryableReadErrorCode(failureErrorCode)) {
    return true;
  }
  if (isWriteOutcomeUnknown(failure) || isWriteOutcomeUnknown(failureFacts) ||
      isMemberRemovalFencedFailure(failure, failureFacts)) {
    return false;
  }
  return isSettledParticipantStagingFailure(failure) ||
    isSettledParticipantStagingFailure(failureFacts);
}

function shouldAbortFailedRedirectResponse(
  forRead,
  redirectUnknownDecision,
  unresolvableDecision,
  redirectResponse,
  transport,
) {
  if (redirectUnknownDecision === unresolvableDecision) {
    return true;
  }
  return forRead && (
    isDeterministicNonRetryableReadFailure(redirectResponse) ||
    isDeterministicNonRetryableReadErrorCode(transport?.errorCode)
  );
}

function isChainedLeaderRedirectResponse(response) {
  return response?.redirect === QUERY_RESPONSE_TYPE.LEADER_REDIRECT &&
    Boolean(response?.leaderAddress);
}

function shouldAbortRedirectedWriteFailure({
  executor,
  forRead,
  redirectFailureMessage,
  redirectResponse,
  redirectRetryDecision,
  redirectUnknownDecision,
  transport,
}) {
  if (forRead ||
      redirectRetryDecision.state !== CONTROL_PLANE_WRITE_RETRY_DECISION_STATE.NONE ||
      redirectUnknownDecision !== UNKNOWN_OUTCOME_DECISION.NONE) {
    return false;
  }
  if (transport?.reasonCode === TRANSPORT_DELIVERY_OUTCOME_REASON_CODE.NO_HANDLER ||
      isChainedLeaderRedirectResponse(redirectResponse)) {
    return false;
  }
  if (isSettledParticipantStagingFailure(redirectResponse)) {
    return true;
  }
  return !executor.isLeaderUnavailable(
    redirectFailureMessage,
    redirectResponse?.errorCode,
  );
}

function resolveCaughtDeliveryErrorMessage(error) {
  return typeof error?.message === QUERY_EXECUTOR_LITERAL.STRING_STRING &&
    error.message.length > 0 ?
    error.message :
    ERRORS.QUERY_FAILED;
}

function isUnboundRollbackSettlement(executionOptions) {
  if (!executionOptions || typeof executionOptions !== 'object') {
    return false;
  }
  if (executionOptions.unboundRollback === true) {
    return true;
  }
  if (normalizeOptionalQueryString(executionOptions.decisionDigest) !== null) {
    return false;
  }
  if (executionOptions.transactionOperation === QUERY_OPERATION.ROLLBACK) {
    return true;
  }
  const entryId = normalizeOptionalQueryString(executionOptions.entryId);
  return entryId !== null && entryId.endsWith(UNBOUND_ROLLBACK_ENTRY_SUFFIX);
}

function shouldBoundNoHandlerSelectBeginWrite(
  executionOptions, sawNoHandler, deliveryMayHaveReachedHandler, isSettlement, partitionId,
) {
  return executionOptions?.failFastOnEmptyNoHandlerRoute === true &&
    sawNoHandler &&
    !deliveryMayHaveReachedHandler &&
    !isSettlement &&
    !isSystemTablePartition({partitionId});
}

function canRetryEmptyWriteCandidates({
  attempt, maxAttempts, hasRoutableService, hasPartitionRecord, isSuperseded,
  sawNoHandler, deliveryMayHaveReachedHandler, readRetryLimit, partitionId, executionOptions,
}) {
  const isSettlement = executionOptions?.postAdmissionSettlement === true;
  if (isSuperseded && (!isSettlement || isUnboundRollbackSettlement(executionOptions))) {
    return false;
  }
  const shouldBound = shouldBoundNoHandlerSelectBeginWrite(
    executionOptions, sawNoHandler, deliveryMayHaveReachedHandler, isSettlement, partitionId,
  );
  const effectiveMax = shouldBound ?
    Math.min(maxAttempts, readRetryLimit) : maxAttempts;
  return attempt < effectiveMax && (hasRoutableService || hasPartitionRecord);
}

function canRetryEmptyReadCandidates(
  attempt, currentMaxAttempts, hasPartitionRecord, isSuperseded,
) {
  return !isSuperseded && hasPartitionRecord && attempt < currentMaxAttempts;
}

function resolveReadPlanningMaxAttempts(routingSnapshot, currentMaxAttempts) {
  return hasPlanningRefreshPendingDenial(routingSnapshot) &&
    currentMaxAttempts < LOCAL_NUM_PLANNING_REFRESH_MAX_ATTEMPTS ?
    LOCAL_NUM_PLANNING_REFRESH_MAX_ATTEMPTS : currentMaxAttempts;
}

function logNoWriteServiceForPartition(
  executor, hasRoutableService, partitionId, attempt, routingSnapshot,
) {
  if (hasRoutableService) {
    executor.logger.warn(QUERY_LOG_MSG.NO_LEADER_SERVICE_FOR_PARTITION, {
      partitionId, attempts: attempt,
    });
  } else {
    executor.logNoServiceForPartition(partitionId, routingSnapshot);
  }
}

export {
  applySuccessfulCandidateAffinity,
  buildQueryPartitionCandidateFailureDetails,
  buildQueryPartitionRoutingDenialFailureDetails,
  canRetryEmptyReadCandidates,
  canRetryEmptyWriteCandidates,
  clearPinnedCandidateAddress,
  createPublishedLeaderRefreshState,
  handleNoHandlerOrFencedReply,
  handleNoHandlerThrownError,
  hasPlanningRefreshPendingDenial,
  isDeterministicNonRetryableReadFailure,
  isThrownNoHandlerFailure,
  logNoWriteServiceForPartition,
  refreshPublishedLeaderForRead,
  resolveCaughtDeliveryErrorMessage,
  resolveNoCandidateErrorMessage,
  resolveReadPlanningMaxAttempts,
  resolveRedirectParticipantNodeId,
  settleUnresolvedCaughtWriteError,
  shouldAbortFailedRedirectResponse,
  shouldAbortRedirectedWriteFailure,
  shouldBreakForPublishedLeaderReadRefusal,
};
