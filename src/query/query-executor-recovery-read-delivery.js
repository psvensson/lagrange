import {deliveryTransportOf} from '../transport/transport-semantic-outcome.js';
import {RealTimeSource} from '../time/time-source.js';
import {readLowerStateField} from '../utils/state-field-read.js';
import {
  applySuccessfulCandidateAffinity,
  resolveRedirectParticipantNodeId,
  shouldAbortFailedRedirectResponse,
  shouldAbortRedirectedWriteFailure,
} from './query-executor-partition-failure.js';
import {
  isDeferredImplicitBeginCutoverPause,
} from './distributed/distributed-transaction-implicit-begin.js';
import {QUERY_EXECUTOR_SHARED} from './query-executor-shared.js';
import {UNKNOWN_OUTCOME_DECISION} from './query-executor-unknown-outcome.js';

const {
  CONTROL_PLANE_WRITE_RETRY_DECISION_STATE,
  ERRORS,
  QUERY_LOG_MSG,
} = QUERY_EXECUTOR_SHARED;

const RECOVERY_REDIRECT_REFUSED = Symbol('recovery redirect route is ineligible');
const ROUTING_PROBE_ELAPSED = Symbol('routing probe elapsed');
const READ_DELIVERY_CLOSED = 'Recovery read delivery closed';
const READ_ROUTE_SUPERSEDED_ERROR = 'Recovery read route superseded';
const READ_ROUTE_SUPERSEDED_CODE = 'READ_ROUTE_SUPERSEDED';
const EXECUTOR_SHUTDOWN = 'Query execution aborted: SQL query engine is shutting down';
const EXECUTOR_SHUTDOWN_CODE = 'QUERY_EXECUTOR_SHUTTING_DOWN';

const READ_COMPLETION_STATE = Object.freeze({
  ACCEPTED: 'accepted',
  BELOW_TERM_FLOOR: 'below_term_floor',
  DEADLINE_EXPIRED: 'deadline_expired',
  REJECTED_RESPONSE: 'rejected_response',
  ROUTE_SUPERSEDED: 'route_superseded',
});

const REDIRECT_STEP_ACTION = Object.freeze({
  BREAK: 'break',
  CONTINUE: 'continue',
  RETURN: 'return',
});

const ROUTE_SUPERSEDED_FAILURE = Object.freeze({
  error: READ_ROUTE_SUPERSEDED_ERROR,
  failureCode: READ_ROUTE_SUPERSEDED_CODE,
  success: false,
});

const DISCONNECTED_CONN_STATES = new Set(['closed', 'closing', 'disconnected']);

function executorShutdownError() {
  return Object.assign(new Error(EXECUTOR_SHUTDOWN), {code: EXECUTOR_SHUTDOWN_CODE});
}

function peerIdentityOf(router, nodeId) {
  if (!router || !nodeId) return null;
  const raw = nodeId === router.nodeId ?
    router.getLocalBootIncarnationIdentity?.() ?? null :
    router.getCurrentPrimaryConnectionBootIncarnation?.(nodeId) ?? null;
  if (!raw) return null;
  return raw.nodeId ? raw : {...raw, nodeId};
}

function readRouterNodeConnection(router, nodeId) {
  if (!router || !nodeId || nodeId === router.nodeId) return null;
  return router.nodeConnections instanceof Map ?
    router.nodeConnections.get(nodeId) ?? null : null;
}

function isNodeConnectionInactive(conn) {
  if (!conn || conn.authenticated === false) return true;
  const state = readLowerStateField(conn.state);
  return Boolean(state) && DISCONNECTED_CONN_STATES.has(state);
}

function resolvePeerSocket(conn) {
  return conn?.socket ?? conn?.ws ?? null;
}

function resolvePeerGeneration(conn) {
  return conn?.generation ?? conn?.connectionGeneration ?? null;
}

function isPeerConnectionSnapshot(value) {
  return Boolean(value) &&
    typeof value === 'object' &&
    typeof value.hadPrimaryIdentity === 'boolean' &&
    typeof value.hadNodeConnection === 'boolean';
}

function buildPeerSnapshotRecord(primaryPeer, activeConn, resolvedNodeId) {
  return Object.freeze({
    bootIncarnation: primaryPeer?.bootIncarnation ?? null,
    connectionId: primaryPeer?.connectionId ?? null,
    generation: resolvePeerGeneration(activeConn),
    hadNodeConnection: Boolean(activeConn),
    hadPrimaryIdentity: Boolean(primaryPeer),
    nodeId: resolvedNodeId,
    socket: resolvePeerSocket(activeConn),
  });
}

function capturePeerConnectionSnapshot(router, nodeId, draftPeer) {
  if (isPeerConnectionSnapshot(draftPeer)) return draftPeer;
  const primaryPeer = draftPeer !== undefined ? draftPeer : peerIdentityOf(router, nodeId);
  const resolvedNodeId = primaryPeer?.nodeId ?? nodeId ?? null;
  const rawConn = readRouterNodeConnection(router, resolvedNodeId);
  const activeConn = isNodeConnectionInactive(rawConn) ? null : rawConn;
  if (!primaryPeer && !activeConn) return null;
  return buildPeerSnapshotRecord(primaryPeer, activeConn, resolvedNodeId);
}

function matchesRoute(ticket, candidate) {
  if (!ticket?.serviceInfo || !candidate) return false;
  return ticket.address === candidate.address &&
    ticket.serviceInfo.nodeId === candidate.nodeId &&
    ticket.serviceInfo.replicaId === candidate.replicaId;
}

function matchesOptionalField(priorValue, currentValue) {
  return priorValue === null || priorValue === undefined || currentValue === priorValue;
}

function isPrimaryIdentityCurrent(router, prior) {
  const current = peerIdentityOf(router, prior.nodeId);
  return Boolean(current) &&
    (current.bootIncarnation ?? null) === (prior.bootIncarnation ?? null) &&
    (current.connectionId ?? null) === (prior.connectionId ?? null);
}

function isNodeConnectionCurrent(router, prior) {
  const currentConn = readRouterNodeConnection(router, prior.nodeId);
  if (isNodeConnectionInactive(currentConn)) return false;
  return matchesOptionalField(prior.generation, resolvePeerGeneration(currentConn)) &&
    matchesOptionalField(prior.socket, resolvePeerSocket(currentConn));
}

function isCurrentPeer(router, ticket) {
  const prior = ticket?.peer;
  if (!prior) return true; // The bounded cold-route attempt had no primary at submission.
  if (prior.hadPrimaryIdentity !== false && !isPrimaryIdentityCurrent(router, prior)) {
    return false;
  }
  if (prior.hadNodeConnection === true && !isNodeConnectionCurrent(router, prior)) {
    return false;
  }
  return true;
}

/**
 * One invocation owns its submissions and their replies. A routing probe
 * only lets that invocation inspect other eligible routes. The transport
 * retains each issued reply on its caller grant.
 * @param {Object} executor - Partition routing owner.
 * @param {Object} options - Original caller cancellation.
 * @return {Object} Per-invocation scope.
 */
function createRecoveryReadDelivery(executor, options = {}) {
  const router = executor.messageRouter;
  const clock = router?.timeSource || new RealTimeSource();
  const close = new AbortController();
  const sources = [close.signal, executor.partitionReadShutdownController.signal];
  if (options.signal) sources.push(options.signal);
  const signal = globalThis.AbortSignal.any(sources);
  const unsubscribe = options.cancellationToken?.onCancel?.((reason) => {
    close.abort(new Error(reason));
  });
  const pending = new Map();
  const issued = new Map();
  function cancelSupersededRoute(address, record) {
    pending.delete(address);
    record.controller.abort(new Error(READ_ROUTE_SUPERSEDED_ERROR));
  }

  function currentIn(ticket, candidates) {
    return candidates.some((candidate) => matchesRoute(ticket, candidate)) &&
      isCurrentPeer(router, ticket);
  }

  function isPendingTicketCurrent(ticket, candidates) {
    if (ticket.isRedirect && ticket.hadRoutableTarget === false) {
      return Boolean(ticket.originTicket) &&
        isCurrentPeer(router, ticket) &&
        currentIn(ticket.originTicket, candidates);
    }
    return currentIn(ticket, candidates);
  }

  function reconcile(candidates) {
    for (const [address, record] of pending) {
      if (!isPendingTicketCurrent(record.ticket, candidates)) {
        cancelSupersededRoute(address, record);
      }
    }
  }

  function canSelect(candidate, mayRetry) {
    if (mayRetry || pending.has(candidate.address)) return true;
    const previous = issued.get(candidate.address);
    return !previous || !currentIn(previous, [candidate]);
  }

  function start(ticket, admission) {
    const {address, serviceInfo} = ticket;
    const existing = pending.get(address);
    if (existing && currentIn(existing.ticket, [serviceInfo])) return existing.completion;
    if (existing) cancelSupersededRoute(address, existing);
    const controller = new AbortController();
    const deliverySignal = globalThis.AbortSignal.any([signal, controller.signal]);
    const {ticket: boundTicket, completion: reply} = admission.submit(
      ticket, ticket.submit, deliverySignal);
    const completion = reply.then((delivery) => ({ticket: boundTicket, delivery}),
      (error) => ({ticket: boundTicket, error}));
    pending.set(address, {controller, ticket: boundTicket, completion, probed: false});
    issued.set(address, {address, serviceInfo, peer: boundTicket.peer});
    return completion;
  }

  async function select(ticket, admission, candidateQueue, probeMs) {
    signal.throwIfAborted();
    start(ticket, admission);
    let timer;
    const events = candidateQueue.flatMap(({address}) => {
      const record = pending.get(address);
      return record ? [record.completion] : [];
    });
    if (probeMs !== null) {
      events.push(new Promise((resolve) => {
        timer = clock.setTimeout(() => resolve(ROUTING_PROBE_ELAPSED), probeMs);
      }));
    }
    try {
      const selected = await Promise.race(events);
      signal.throwIfAborted();
      if (selected === ROUTING_PROBE_ELAPSED) {
        pending.get(ticket.address).probed = true;
      } else {
        pending.delete(selected.ticket.address);
      }
      return selected;
    } finally {
      if (timer !== undefined) clock.clearTimeout(timer);
    }
  }

  return {
    select,
    reconcile,
    currentIn,
    hasPending: () => pending.size > 0,
    canSelect,
    wasProbed: (candidate) => pending.get(candidate.address)?.probed === true,
    hasUnstarted: (candidates, mayRetry) => candidates.some((candidate) =>
      !pending.has(candidate.address) && canSelect(candidate, mayRetry)),
    throwIfAborted: () => signal.throwIfAborted(),
    async redirect({origin, address, request, admission, submit,
      resolveRoutes, redirectCandidate, unseenRedirectCandidate, allowUnseenRedirect}) {
      if (address === origin?.address) return RECOVERY_REDIRECT_REFUSED;
      const initial = resolveRoutes();
      if (!currentIn(origin, initial.candidates)) return RECOVERY_REDIRECT_REFUSED;
      const routableTarget = redirectCandidate(address, initial);
      const target = routableTarget ||
        (allowUnseenRedirect === true && unseenRedirectCandidate ?
          unseenRedirectCandidate(address, origin.address, initial) : null);
      if (!target) return RECOVERY_REDIRECT_REFUSED;
      const result = await start({
        address,
        hadRoutableTarget: Boolean(routableTarget),
        isRedirect: true,
        originTicket: origin,
        request,
        serviceInfo: target,
        submit,
      }, admission);
      signal.throwIfAborted();
      pending.delete(address);
      return {
        delivery: result.delivery,
        error: result.error ?? null,
        ticket: result.ticket,
      };
    },
    dispose() {
      close.abort(new Error(READ_DELIVERY_CLOSED));
      unsubscribe?.();
      pending.clear();
      issued.clear();
    },
  };
}

function resolveDirectRedirectTarget({
  address,
  invocation,
  origin,
  participantNodeId,
  redirectCandidate,
}) {
  const initial = invocation.shouldRefreshRoutesOnCompletion() ?
    invocation.resolveRoutes() :
    invocation.getLatestRoutes();
  const target = redirectCandidate && initial?.routingSnapshot ?
    redirectCandidate(address, initial) :
    null;
  if (invocation.requiresCanonicalRouteCurrency() &&
      (!target || !invocation.isTicketRouteCurrent(origin, initial))) {
    return null;
  }
  return {
    hadRoutableTarget: Boolean(target),
    serviceInfo: target || {address, nodeId: participantNodeId, replicaId: null},
  };
}

async function deliverLeaderRedirect({
  readDelivery,
  invocation,
  origin,
  address,
  participantNodeId = null,
  request,
  admission,
  submit,
  redirectCandidate,
  unseenRedirectCandidate = null,
}) {
  if (readDelivery) {
    return readDelivery.redirect({
      origin,
      address,
      request,
      admission,
      submit,
      resolveRoutes: () => invocation.resolveRoutes(),
      redirectCandidate,
      unseenRedirectCandidate,
      allowUnseenRedirect: invocation.allowsUnseenRedirectTarget?.() === true,
    });
  }
  const resolvedTarget = resolveDirectRedirectTarget({
    address,
    invocation,
    origin,
    participantNodeId,
    redirectCandidate,
  });
  if (!resolvedTarget) {
    return RECOVERY_REDIRECT_REFUSED;
  }
  const {ticket, completion} = admission.submit({
    address,
    hadRoutableTarget: resolvedTarget.hadRoutableTarget,
    isRedirect: true,
    originTicket: origin,
    request,
    serviceInfo: resolvedTarget.serviceInfo,
  }, submit);
  return {delivery: await completion, ticket};
}

function resolveRedirectFailureMessage(redirectResponse) {
  if (redirectResponse?.error) {
    return redirectResponse.error;
  }
  return ERRORS.QUERY_FAILED;
}

function maybeWidenRedirectWriteCandidate(
  context, redirectFailureMessage, redirectResponse, redirectUnknownDecision,
) {
  const {executor, isLeaderPinnedDelivery, response, widenWriteCandidate} = context;
  if (redirectUnknownDecision === UNKNOWN_OUTCOME_DECISION.REDELIVER ||
      (isLeaderPinnedDelivery &&
       executor.isLeaderUnavailable(redirectFailureMessage, redirectResponse?.errorCode))) {
    widenWriteCandidate(response.leaderAddress);
  }
}

function resolveContinuedRedirectStep(
  context, redirectFailureMessage, redirectResponse, redirectUnknownDecision, transport,
) {
  const {
    candidateIndex, executionOptions, executor, followRetryDecision, forRead, partitionId, response,
  } = context;
  if (isDeferredImplicitBeginCutoverPause(executionOptions, redirectResponse)) {
    return {action: REDIRECT_STEP_ACTION.BREAK, extendReadAttempts: forRead === true};
  }
  const redirectRetryDecision = executor.resolveControlPlaneWriteRetryDecision(
    partitionId, redirectResponse, forRead, transport);
  if (redirectRetryDecision.state !== CONTROL_PLANE_WRITE_RETRY_DECISION_STATE.NONE) {
    return followRetryDecision(redirectRetryDecision, response.leaderAddress) ?
      {action: REDIRECT_STEP_ACTION.BREAK} :
      {action: REDIRECT_STEP_ACTION.CONTINUE, candidateIndex};
  } else if (shouldAbortRedirectedWriteFailure({
    executor, forRead, redirectFailureMessage, redirectResponse,
    redirectRetryDecision, redirectUnknownDecision, transport,
  })) {
    return {action: REDIRECT_STEP_ACTION.RETURN, useLastFailure: true};
  } else {
    maybeWidenRedirectWriteCandidate(
      context, redirectFailureMessage, redirectResponse, redirectUnknownDecision,
    );
    return {action: REDIRECT_STEP_ACTION.CONTINUE, candidateIndex};
  }
}

function handleFailedRedirectResponse(context, redirectAddress,
  redirectParticipantNodeId, redirectResponse, redirectUnknownDecision, transport) {
  const {candidateState, forRead, recordCandidateFailure} = context;
  candidateState.markAttemptedAddress?.(redirectAddress);
  const redirectFailureMessage = resolveRedirectFailureMessage(redirectResponse);
  recordCandidateFailure(
    redirectFailureMessage, redirectResponse, redirectParticipantNodeId, redirectAddress);
  if (shouldAbortFailedRedirectResponse(
    forRead,
    redirectUnknownDecision,
    UNKNOWN_OUTCOME_DECISION.UNRESOLVABLE,
    redirectResponse,
    transport,
  )) {
    return {action: REDIRECT_STEP_ACTION.RETURN, useLastFailure: true};
  }
  return resolveContinuedRedirectStep(
    context, redirectFailureMessage, redirectResponse, redirectUnknownDecision, transport,
  );
}

// A write redirect whose target is cooling down yields to the next candidate
// that can be tried at once.
function shouldYieldCoolingRedirect(context, redirectAddress) {
  const {attemptedAddresses, candidateIndex, candidateQueue, readDelivery, targetRetryTracker} =
    context;
  if (!readDelivery &&
      targetRetryTracker.getRemainingDelayMs(redirectAddress) > 0) {
    if (targetRetryTracker.hasImmediateCandidateAfter(
      candidateQueue, candidateIndex, attemptedAddresses,
    )) {
      return true;
    }
  }
  return false;
}

// The redirect target accepted the delivery: its cooldown ends and the
// accepted, sealed result is the attempt's answer.
function acceptedRedirectStep(context, redirectAddress, redirectCompletion) {
  const {
    executionOptions, executor, forRead, invocation, partitionId, targetRetryTracker,
  } = context;
  targetRetryTracker?.clearTarget(redirectAddress);
  applySuccessfulCandidateAffinity(
    executor, executionOptions, partitionId, redirectAddress, forRead);
  return {
    action: REDIRECT_STEP_ACTION.RETURN,
    result: invocation.finalizeAcceptedResult(redirectCompletion.completedResult),
  };
}

async function executePartitionLeaderRedirectAttempt(context) {
  const {
    activeTicket, address, attemptBudget, attemptedAddresses,
    buildDeadlineSpentFailureResult, buildLastFailureResult, buildRequest,
    buildRouterDeliveryOptions, candidateEligibility, candidateIndex, candidateQueue,
    candidateState, executionOptions, executor, invocation,
    markRecoverySubmission, params, partitionId,
    readDelivery, recordCandidateFailure, response, serviceInfo, sql,
    targetRetryTracker,
  } = context;
  executor.logger.debug(QUERY_LOG_MSG.FOLLOWING_LEADER_REDIRECT, {
    fromAddress: address, leaderAddress: response.leaderAddress, partitionId,
  });
  const redirectAddress = response.leaderAddress;
  if (shouldYieldCoolingRedirect(context, redirectAddress)) {
    return {action: REDIRECT_STEP_ACTION.CONTINUE};
  }
  const admission = await invocation.prepareSubmission(redirectAddress,
    targetRetryTracker, () => buildRouterDeliveryOptions(
      candidateQueue, candidateIndex, attemptedAddresses));
  if (admission === null) {
    return {action: REDIRECT_STEP_ACTION.RETURN, result: buildDeadlineSpentFailureResult()};
  }
  const redirectedFromAddress = address;
  const redirectParticipantNodeId = resolveRedirectParticipantNodeId(
    redirectAddress, serviceInfo?.nodeId);
  const redirectRequest = buildRequest({
    address: redirectAddress, executionOptions, leaderAddress: redirectAddress,
    params, partitionId, redirectedFromAddress, sql,
  });
  const nextServiceInfo = {nodeId: redirectParticipantNodeId, address: redirectAddress};
  context.onRedirectTargetSelected?.(redirectAddress, nextServiceInfo);
  const redirectOutcome = await deliverLeaderRedirect({
    address: redirectAddress, invocation,
    origin: activeTicket, participantNodeId: redirectParticipantNodeId, readDelivery,
    redirectCandidate: candidateEligibility.redirectCandidate,
    unseenRedirectCandidate: candidateEligibility.unseenRedirectCandidate,
    request: redirectRequest,
    admission, submit: markRecoverySubmission,
  });
  if (redirectOutcome === RECOVERY_REDIRECT_REFUSED) {
    recordCandidateFailure(
      READ_ROUTE_SUPERSEDED_ERROR, ROUTE_SUPERSEDED_FAILURE,
      redirectParticipantNodeId, redirectAddress);
    return {
      action: REDIRECT_STEP_ACTION.CONTINUE, address: redirectAddress,
      serviceInfo: nextServiceInfo, shouldRecheckRoutes: Boolean(readDelivery),
    };
  }
  const redirectDelivery = redirectOutcome.delivery;
  const redirectCompletion = invocation.completeDelivery({
    delivery: redirectDelivery,
    error: redirectOutcome.error ?? null,
    redirectedFromAddress,
    ticket: redirectOutcome.ticket,
  });
  if (redirectCompletion.state === READ_COMPLETION_STATE.DEADLINE_EXPIRED) {
    attemptBudget.reportDeadlineSpentBeforeAttempt();
    return {action: REDIRECT_STEP_ACTION.RETURN, result: buildDeadlineSpentFailureResult()};
  }
  if (redirectCompletion.state === READ_COMPLETION_STATE.ROUTE_SUPERSEDED) {
    recordCandidateFailure(
      redirectCompletion.response.error, redirectCompletion.response,
      redirectParticipantNodeId, redirectAddress);
    return {
      action: REDIRECT_STEP_ACTION.CONTINUE, address: redirectAddress,
      serviceInfo: nextServiceInfo, shouldRecheckRoutes: Boolean(readDelivery),
    };
  }
  if (redirectCompletion.settledFailure) {
    return {action: REDIRECT_STEP_ACTION.RETURN, result: redirectCompletion.settledFailure};
  }
  if (redirectCompletion.accepted) {
    return acceptedRedirectStep(context, redirectAddress, redirectCompletion);
  }
  const unknownDecision = context.unknownOutcome.observeAnswer(redirectCompletion.response);
  await candidateState.handleRedirectTransportNoHandler(
    redirectDelivery, nextServiceInfo, redirectAddress, candidateIndex,
    redirectCompletion.response);
  const failureStep = handleFailedRedirectResponse(
    context, redirectAddress, redirectParticipantNodeId, redirectCompletion.response,
    unknownDecision,
    deliveryTransportOf(redirectDelivery));
  return {
    ...failureStep, address: redirectAddress,
    ...(failureStep.useLastFailure ? {result: buildLastFailureResult()} : {}),
    serviceInfo: nextServiceInfo,
  };
}

export {
  READ_COMPLETION_STATE,
  READ_ROUTE_SUPERSEDED_CODE,
  REDIRECT_STEP_ACTION,
  ROUTE_SUPERSEDED_FAILURE,
  ROUTING_PROBE_ELAPSED,
  capturePeerConnectionSnapshot,
  createRecoveryReadDelivery,
  executePartitionLeaderRedirectAttempt,
  executorShutdownError,
  isCurrentPeer,
  matchesRoute,
};
