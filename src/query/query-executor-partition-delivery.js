import {QUERY_EXECUTOR_SHARED} from './query-executor-shared.js';
import {QueryExecutorBase} from './query-executor-base.js';
import {
  QUERY_PARTITION_DELIVERY_PRE_SUBMISSION_ROUTE_UNAVAILABLE,
  buildPartitionExecutionFailureResult,
} from './query-execution-budget.js';
import {createPartitionAttemptBudget} from './query-executor-partition-attempt-budget.js';
import {
  createPartitionCandidateDeliveryState,
  createPartitionCandidateEligibility,
  createPartitionTargetRetryTracker,
  notifyHedgeDeliveryObserver,
  resolveEffectiveLeaderRetryDelayMs,
  shouldDeferTargetWithRemainingDelay,
} from './query-executor-partition-candidate-state.js';
import {
  createRecoveryReadDelivery,
  executePartitionLeaderRedirectAttempt,
  ROUTING_PROBE_ELAPSED,
} from './query-executor-recovery-read-delivery.js';
import {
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
  settleUnresolvedCaughtWriteError,
  shouldBreakForPublishedLeaderReadRefusal,
} from './query-executor-partition-failure.js';
import {resolvePartitionExecutionBuilders} from './query-executor-partition-request-builders.js';
import {
  publishedLeaderGapOf,
} from '../control-plane/control-plane-owner-fact-read-contract.js';
import {resolvePartitionTableId} from '../bootstrap/system-partition-classification.js';
import {SYSTEM_TABLE_NAME} from '../bootstrap/system-table-schemas-constants.js';
import {
  UNKNOWN_OUTCOME_DECISION,
  createUnknownOutcomeRedelivery,
  withWriteEntryIdentity,
} from './query-executor-unknown-outcome.js';
import {
  classifyThrownDeliveryError,
  deliveryTransportOf,
} from '../transport/transport-semantic-outcome.js';
import {
  DEADLINE_EXPIRED_COMPLETION_CODE,
  READ_COMPLETION_STATE,
  REDIRECT_STEP_ACTION,
  createInvocationTermFloorTracker,
  shouldRetainTermFloorFailure,
} from './query-executor-self-leader-term-floor.js';
import {PARTITION_WRITE_LEADERSHIP_REFUSAL} from '../partition/partition-service-constants.js';
import {PARTITION_ROUTE_UNAVAILABLE_FAILURE_CODE} from '../partition/partition-write-kernel.js';
import {
  acquireParticipantImplicitBeginLease,
  resolveDeliveryResponseRetryDecision,
  resolveNextReadAttemptLimit,
} from './distributed/distributed-transaction-implicit-begin.js';
import * as deliveryTelemetry from './query-executor-delivery-telemetry.js';

const {
  CONTROL_PLANE_WRITE_RETRY_DECISION_STATE, CONTROL_PLANE_READ_LEADER_MODE,
  ERRORS, LOG_MSG, QUERY_ERROR_CODE, QUERY_ERROR_MSG,
  QUERY_EXECUTOR_ROUTING_OPTION_FIELD, QUERY_LOG_MSG, QUERY_RESPONSE_TYPE,
  normalizeParticipantFailureString,
} = QUERY_EXECUTOR_SHARED;

const CONSOLE_ONLY_ERROR_LEVEL = 'error';
const EXECUTE_ON_PARTITION_BOOLEAN_ARGS_ERR =
  'executeOnPartition requires boolean preferLeader and allowBroadcast before deliveryOptions';

function isBooleanOrOmitted(value) {
  return value === undefined || typeof value === 'boolean';
}

function assertExecuteOnPartitionBooleanFlags(forRead, preferLeader, preferSameLatencyGroup) {
  if (!isBooleanOrOmitted(forRead) || !isBooleanOrOmitted(preferLeader) ||
      !isBooleanOrOmitted(preferSameLatencyGroup)) {
    throw new TypeError(EXECUTE_ON_PARTITION_BOOLEAN_ARGS_ERR);
  }
}

function shouldRequireCanonicalLeader(executionOptions) {
  return executionOptions?.requireLeader === true ||
    executionOptions?.strictRouteCurrency === true ||
    executionOptions?.readAuthority?.leaderMode === CONTROL_PLANE_READ_LEADER_MODE.REQUIRED;
}

function isParticipantStagingWriteDelivery(forRead, executionOptions) {
  return !forRead && Boolean(executionOptions?.transactionIdentity) &&
    !executionOptions?.buildRequest;
}

function isLeaderPinnedPartitionDelivery(forRead, executionOptions) {
  return !forRead || Boolean(executionOptions?.transactionIdentity);
}

function hasExpiredAttemptBudget(attemptBudgetMs) {
  return attemptBudgetMs !== null && attemptBudgetMs <= 0;
}

function buildTimeoutDetailsOf(lastFailureDetails) {
  return lastFailureDetails?.errorCode ? lastFailureDetails :
    {...(lastFailureDetails || {}), errorCode: QUERY_ERROR_CODE.TIMEOUT};
}

function buildRoutingCallOptions(executionOptions, allowReadinessAuthoritativeRefresh) {
  return {
    allowReadinessAuthoritativeRefresh,
    requireLeader: executionOptions?.requireLeader === true,
    [QUERY_EXECUTOR_ROUTING_OPTION_FIELD.POST_ADMISSION_SETTLEMENT]:
      executionOptions?.postAdmissionSettlement === true,
    [QUERY_EXECUTOR_ROUTING_OPTION_FIELD.READ_AUTHORITY]: executionOptions?.readAuthority || null,
    recoveryCandidateSelectionKey: executionOptions.recoveryCandidateSelectionKey,
    transactionIdentity: executionOptions?.transactionIdentity || null,
  };
}

function canAwaitDeniedRoutingRepair(
  serviceCandidates, ownerHadCandidates, awaitedRoutingRepair, routingSnapshot,
) {
  return serviceCandidates.length === 0 && !ownerHadCandidates &&
    (!awaitedRoutingRepair || hasPlanningRefreshPendingDenial(routingSnapshot));
}

function buildPreSubmissionRoutingFailureDetails(
  routingSnapshot, forRead, hasPartitionRecord, isSuperseded, hasRoutableService,
  priorFailureDetails = null,
) {
  if (QUERY_EXECUTOR_SHARED.isRemovalFencedWriteFailure(priorFailureDetails)) {
    return priorFailureDetails;
  }
  const details = buildQueryPartitionRoutingDenialFailureDetails(routingSnapshot);
  if (forRead || !hasPartitionRecord || isSuperseded) return details;
  return {
    ...details,
    failureCode: hasRoutableService ?
      PARTITION_WRITE_LEADERSHIP_REFUSAL.NOT_LEADER :
      PARTITION_ROUTE_UNAVAILABLE_FAILURE_CODE,
  };
}

function logQueryRoutingFailure(logger, partitionId, address, error) {
  const context = {partitionId, address, error};
  if (resolvePartitionTableId({partitionId}) === SYSTEM_TABLE_NAME.LOGS &&
      logger?.logConsoleOnly) {
    logger.logConsoleOnly(CONSOLE_ONLY_ERROR_LEVEL, QUERY_LOG_MSG.QUERY_ROUTING_FAILED, context);
  } else {
    logger.error(QUERY_LOG_MSG.QUERY_ROUTING_FAILED, context);
  }
}

class QueryExecutorPartitionDelivery extends QueryExecutorBase {
  participantRequestTelemetry = deliveryTelemetry.createParticipantRequestTelemetryStore();
  async executeOnPartition(
    partitionId, sql, params, forRead, preferLeader, preferSameLatencyGroup, deliveryOptions = {},
  ) {
    assertExecuteOnPartitionBooleanFlags(forRead, preferLeader, preferSameLatencyGroup);
    const implicitBeginLease = await acquireParticipantImplicitBeginLease(
      deliveryOptions, partitionId);
    const executionOptions = withWriteEntryIdentity(
      implicitBeginLease.applyToOptions(deliveryOptions), forRead);
    const resolveNowMs = () => (this.nowFn ? this.nowFn() : this.timeSource.now());
    const isParticipantStagingWrite = isParticipantStagingWriteDelivery(forRead, executionOptions);
    const unknownOutcome = createUnknownOutcomeRedelivery({
      entryId: executionOptions?.entryId ?? null,
      forRead, isParticipantStagingWrite, now: resolveNowMs,
    });
    const cancellationToken = executionOptions?.cancellationToken || null;
    const failedTable = normalizeParticipantFailureString(executionOptions?.tableName);
    const routingReadinessDimension = executionOptions.routingReadinessDimension ||
      this.defaultRoutingReadinessDimension;
    const allowReadinessAuthoritativeRefresh =
      this.shouldAllowRoutingAuthoritativeRefresh(executionOptions);
    const requireCanonicalLeader = shouldRequireCanonicalLeader(executionOptions);
    const isLeaderPinnedDelivery = isLeaderPinnedPartitionDelivery(forRead, executionOptions);
    let readDelivery = null;
    const requestRecord = deliveryTelemetry.begin(partitionId, forRead);
    let deliveryMayHaveReachedHandler = false;
    const settle = (result) => {
      implicitBeginLease.settle(result, {deliveryMayHaveReachedHandler});
      return deliveryTelemetry.settle(this, requestRecord, result);
    };
    let pendingWrite = false;
    try {
      const attemptBudget = createPartitionAttemptBudget({
        executor: this, partitionId, forRead, executionOptions,
        routingReadinessDimension, cancellationToken,
      });
      this.throwIfCancelled(cancellationToken);
      readDelivery = attemptBudget.retainsRecoveryReadResponse ?
        createRecoveryReadDelivery(this, executionOptions) : null;
      const buildFailureResult = (errorMessage, details = {}) =>
        unknownOutcome.finish(buildPartitionExecutionFailureResult({
          partitionId, failedTable, errorMessage, details,
        }), this.logger);
      const {
        buildRouterDeliveryOptions, getRemainingExecutionBudgetMs,
        recoveryReadProbeMs, waitForRetryBudget,
      } = attemptBudget;
      let sawNoHandler = false;
      const buildPreSubmissionRouteFailureResult = (errorMessage, details = {}) => {
        const failureResult = buildFailureResult(errorMessage, details);
        return deliveryMayHaveReachedHandler ? failureResult : {
          ...failureResult,
          deliveryDisposition: QUERY_PARTITION_DELIVERY_PRE_SUBMISSION_ROUTE_UNAVAILABLE,
        };
      };

      if (!this.messageRouter) {
        this.logger.error(QUERY_LOG_MSG.MESSAGE_ROUTER_UNAVAILABLE, {partitionId});
        return settle({...buildFailureResult(QUERY_ERROR_MSG.MESSAGE_ROUTER_UNAVAILABLE)});
      }
      if (!this.systemCache) {
        this.logger.error(LOG_MSG.SYSTEM_CACHE_NOT_AVAILABLE, {partitionId});
        return settle({...buildFailureResult(ERRORS.SYSTEM_CACHE_NOT_AVAILABLE)});
      }
      // Writes have one retry authority: the absolute execution deadline built
      // above. An independent attempt ceiling can expire first and turn a
      // recoverable routing gap into a permanent client-visible failure. Reads
      // retain their bounded candidate-probing policy.
      const maxAttempts = forRead ? this.getReadRetryAttemptLimit() : Number.MAX_SAFE_INTEGER;
      let currentMaxAttempts = maxAttempts;
      let lastError = null;
      let lastFailureDetails = null;
      let awaitedRoutingRepair = false;
      const runtimeRoutingRepairState = {awaited: false};
      const publishedLeaderRefreshState = createPublishedLeaderRefreshState(
        forRead, requireCanonicalLeader, executionOptions);
      let lastAttempt = 0;
      attemptBudget.observeSpent(() => ({
        attempts: lastAttempt, lastError,
        lastErrorCode: lastFailureDetails?.errorCode ?? null,
        lastParticipantNodeId: lastFailureDetails?.participantNodeId ?? null,
        awaitedRoutingRepair,
      }));
      const {buildRequest, buildSuccessResult, isSuccessfulResponse} =
        resolvePartitionExecutionBuilders({executionOptions, forRead, params, partitionId, sql});
      const buildLastFailureResult = () => ({
        ...buildFailureResult(lastError || ERRORS.QUERY_FAILED, lastFailureDetails),
      });
      const buildDeadlineSpentFailureResult = () => ({
        ...buildFailureResult(
          lastError || QUERY_ERROR_MSG.QUERY_TIMEOUT,
          buildTimeoutDetailsOf(lastFailureDetails),
        ),
      });
      const targetRetryTracker = createPartitionTargetRetryTracker({
        now: resolveNowMs, defaultRetryDelayMs: this.leaderRetryDelayMs, waitForRetryBudget,
      });
      // An unresolved write's re-deliveries back off (the redelivery owner).
      const waitForLeaderRetryBudget = async () => {
        const retryDelayMs = resolveEffectiveLeaderRetryDelayMs(
          this.leaderRetryDelayMs, unknownOutcome, targetRetryTracker, lastFailureDetails,
        );
        const ok = await waitForRetryBudget(retryDelayMs);
        targetRetryTracker.creditElapsedWaitMs(retryDelayMs);
        return ok;
      };
      const buildTimeoutFailure = () => buildPreSubmissionRouteFailureResult(
        lastError || QUERY_ERROR_MSG.QUERY_TIMEOUT, buildTimeoutDetailsOf(lastFailureDetails),
      );
      const returnReadAttemptsSpent = () => {
        attemptBudget.reportReadAttemptsSpent(currentMaxAttempts);
        return buildPreSubmissionRouteFailureResult(
          lastError || ERRORS.QUERY_FAILED, lastFailureDetails,
        );
      };
      const candidateEligibility = createPartitionCandidateEligibility(
        this, partitionId, executionOptions);
      const routingCallOptions = buildRoutingCallOptions(
        executionOptions, allowReadinessAuthoritativeRefresh);
      const resolveRawAttemptCandidates = () => candidateEligibility.resolve(
        this.resolvePartitionServiceCandidates(
          partitionId, forRead, preferLeader, preferSameLatencyGroup, routingReadinessDimension,
          routingCallOptions,
        ), Boolean(readDelivery), requireCanonicalLeader);
      const invocation = createInvocationTermFloorTracker(this, partitionId, {
        onWriteSubmission: (ticket) => {
          executionOptions.onWriteSubmitted?.((error) => {
            if (pendingWrite) unknownOutcome.observeLostAnswer(error);
            return buildFailureResult(error.message, error);
          });
          pendingWrite = true;
          unknownOutcome.recordDelivery(ticket.request?.entryId);
        },
        onWriteReply: (delivery) => {
          pendingWrite = false;
          unknownOutcome.observeTransport(deliveryTransportOf(delivery));
        },
        finishCommittedFailure: (answer, ticket) => buildFailureResult(answer.error, {
          ...answer,
          participantAddress: ticket.address,
          participantNodeId: ticket.serviceInfo?.nodeId,
        }),
        buildSuccessResult,
        cancellationToken,
        candidateEligibility,
        executionOptions,
        forRead,
        getRemainingExecutionBudgetMs,
        isSuccessfulResponse,
        readDelivery,
        requireCanonicalLeader,
        resolveCandidates: resolveRawAttemptCandidates,
      });
      const resolveAttemptCandidates = () => invocation.resolveRoutes();
      let shouldRecheckRoutes = false;
      for (let attempt = 1;
        attempt <= currentMaxAttempts || shouldRecheckRoutes || readDelivery?.hasPending();
        attempt++) {
        shouldRecheckRoutes = false;
        lastAttempt = attempt;
        invocation.throwIfAborted();
        const attemptBudgetMs = getRemainingExecutionBudgetMs();
        if (hasExpiredAttemptBudget(attemptBudgetMs)) {
          attemptBudget.reportDeadlineSpentBeforeAttempt();
          return settle(buildDeadlineSpentFailureResult());
        }
        let {candidates: serviceCandidates, routingSnapshot, ownerHadCandidates} =
          resolveAttemptCandidates();
        readDelivery?.reconcile(serviceCandidates);
        if (
          canAwaitDeniedRoutingRepair(
            serviceCandidates, ownerHadCandidates, awaitedRoutingRepair, routingSnapshot) &&
          (await this.maybeAwaitDeniedPartitionRoutingRepair(routingSnapshot, {
            allowReadinessAuthoritativeRefresh,
            requireAuthoritativeOwnerRpc: publishedLeaderRefreshState.allowed,
            timeoutMs: getRemainingExecutionBudgetMs(),
            timeoutBudget: executionOptions?.timeoutBudget || null,
            cancellationToken,
            signal: executionOptions?.signal || null,
          }))
        ) {
          awaitedRoutingRepair = true;
          this.throwIfCancelled(cancellationToken);
          ({candidates: serviceCandidates, routingSnapshot} = resolveAttemptCandidates());
          readDelivery?.reconcile(serviceCandidates);
        }
        if (!readDelivery) {
          ({candidates: serviceCandidates} = candidateEligibility.prioritize(
            {candidates: serviceCandidates, routingSnapshot}, requireCanonicalLeader));
        }
        if (serviceCandidates.length === 0) {
          const hasRoutableService = routingSnapshot.routableServiceCount > 0;
          const hasPartitionRecord = this.hasPartitionRecord(partitionId);
          const isSuperseded =
            this.isPartitionExplicitlySupersededInCache(partitionId);
          lastFailureDetails = buildPreSubmissionRoutingFailureDetails(
            routingSnapshot, forRead, hasPartitionRecord, isSuperseded, hasRoutableService,
            lastFailureDetails,
          );
          if (!forRead) {
            const canRetryWrite = canRetryEmptyWriteCandidates({
              attempt, maxAttempts, hasRoutableService, hasPartitionRecord, isSuperseded,
              sawNoHandler, deliveryMayHaveReachedHandler,
              readRetryLimit: this.getReadRetryAttemptLimit(), partitionId, executionOptions,
            });
            lastError = resolveNoCandidateErrorMessage({
              forRead: false, hasRoutableService, hasPartitionRecord,
              isFinalWriteAttempt: !canRetryWrite,
            });
            if (canRetryWrite) {
              if (!(await waitForRetryBudget(this.leaderRetryDelayMs))) {
                return settle(buildTimeoutFailure());
              }
              continue;
            }
            logNoWriteServiceForPartition(
              this, hasRoutableService, partitionId, attempt, routingSnapshot);
            return settle(buildPreSubmissionRouteFailureResult(lastError, lastFailureDetails));
          }
          lastError = QUERY_ERROR_MSG.PARTITION_SERVICE_NOT_FOUND;
          currentMaxAttempts = resolveReadPlanningMaxAttempts(routingSnapshot, currentMaxAttempts);
          if (canRetryEmptyReadCandidates(
            attempt, currentMaxAttempts, hasPartitionRecord, isSuperseded,
          )) {
            if (!(await waitForRetryBudget(this.leaderRetryDelayMs))) {
              return settle(buildTimeoutFailure());
            }
            continue;
          }
          this.logNoServiceForPartition(partitionId, routingSnapshot);
          return settle({...buildPreSubmissionRouteFailureResult(lastError, lastFailureDetails),
            ...publishedLeaderGapOf(requireCanonicalLeader, routingSnapshot)});
        }
        const candidateState = createPartitionCandidateDeliveryState({
          allowReadinessAuthoritativeRefresh,
          candidateQueue: [...serviceCandidates],
          candidateEligibility,
          inspectEligibleCandidates: Boolean(readDelivery),
          executionOptions,
          executor: this,
          forRead,
          partitionId,
          preferLeader,
          preferSameLatencyGroup,
          routingReadinessDimension,
          routingSnapshot,
          runtimeRoutingRepairState,
        });
        const {attemptedAddresses, candidateQueue} = candidateState;
        const recordCandidateFailure = (
          errorMessage, failure, participantNodeId, participantAddress,
        ) => {
          if (shouldRetainTermFloorFailure(lastFailureDetails, failure)) return;
          lastError = errorMessage;
          const nextDetails = buildQueryPartitionCandidateFailureDetails({
            executor: this, failure, forRead, participantNodeId, participantAddress,
          });
          targetRetryTracker.recordTargetFailure(participantAddress, nextDetails);
          lastFailureDetails = targetRetryTracker.mergeFailureRetryDetails(
            lastFailureDetails,
            nextDetails,
          );
        };
        let submittedRecoveryRead = false;
        let inspectedRecoveryRead = false;
        const markRecoverySubmission = () => {
          submittedRecoveryRead = true;
        };
        for (let candidateIndex = 0; candidateIndex < candidateQueue.length; candidateIndex++) {
          let serviceInfo = candidateQueue[candidateIndex];
          let address = serviceInfo?.address;
          const tryRefreshPublishedLeader = async (candidateInfo) => {
            const changed = await refreshPublishedLeaderForRead({
              executor: this,
              partitionId,
              routingSnapshot: candidateState.getRoutingSnapshot(),
              serviceInfo: candidateInfo,
              routingReadinessDimension,
              getRemainingExecutionBudgetMs,
              resolveAttemptCandidates,
              attemptedAddresses,
              refreshState: publishedLeaderRefreshState,
            });
            if (changed) shouldRecheckRoutes = true;
            return changed;
          };
          const widenWriteCandidate = (candidateAddress = address) => {
            if (forRead && requireCanonicalLeader) return;
            clearPinnedCandidateAddress(
              this,
              executionOptions,
              partitionId,
              candidateAddress,
            );
            candidateState.queueLeaderRecoveryCandidates(
              candidateIndex,
              serviceInfo?.nodeId || null,
            );
          };
          const followRetryDecision = (decision, candidateAddress = address) => {
            if (decision.state ===
              CONTROL_PLANE_WRITE_RETRY_DECISION_STATE.DEFER_PARTITION_RETRY) {
              return true;
            }
            widenWriteCandidate(candidateAddress);
            return false;
          };
          if (candidateState.shouldSkipCandidateDelivery(serviceInfo, address)) continue;
          if (shouldDeferTargetWithRemainingDelay(
            readDelivery, targetRetryTracker, candidateState, candidateIndex, serviceInfo, address,
          )) continue;
          const mayRetry = attempt <= currentMaxAttempts;
          if (readDelivery && !readDelivery.canSelect(serviceInfo, mayRetry)) continue;
          const moreUnstarted = readDelivery?.hasUnstarted(
            candidateQueue.slice(candidateIndex + 1), mayRetry);
          if (moreUnstarted && readDelivery.wasProbed(serviceInfo)) continue;
          candidateState.markAttemptedAddress(address);
          const priorAttemptMayHaveReachedHandler = deliveryMayHaveReachedHandler;
          const observeSubmission = () => {
            markRecoverySubmission();
            deliveryMayHaveReachedHandler = true;
            notifyHedgeDeliveryObserver(executionOptions, partitionId, serviceInfo,
              address, serviceCandidates.length);
            this.logger.debug(QUERY_LOG_MSG.ROUTING_QUERY_TO_PARTITION, {partitionId, address});
          };
          try {
            invocation.throwIfAborted();
            let request = buildRequest({
              partitionId, address, sql, params, executionOptions,
            });
            deliveryTelemetry.noteSubmission(requestRecord, request);
            const admission = await invocation.prepareSubmission(
              address, targetRetryTracker, () => buildRouterDeliveryOptions(
                candidateQueue, candidateIndex, attemptedAddresses),
            );
            if (admission === null) return settle(buildDeadlineSpentFailureResult());
            let delivery;
            let activeTicket;
            let deliveryError = null;
            if (readDelivery) {
              const ticket = {address, request, serviceInfo, submit: observeSubmission};
              // Another candidate's wait can outlive the inspection that nominated this route.
              const eligibleAtSubmit = inspectedRecoveryRead ?
                resolveAttemptCandidates().candidates : candidateQueue;
              if (inspectedRecoveryRead) readDelivery.reconcile(eligibleAtSubmit);
              if (!readDelivery.currentIn(ticket, eligibleAtSubmit)) break;
              inspectedRecoveryRead = true;
              const selected = await readDelivery.select(ticket, admission, eligibleAtSubmit,
                recoveryReadProbeMs(admission.routerOptions, serviceInfo));
              if (selected === ROUTING_PROBE_ELAPSED) {
                shouldRecheckRoutes = true;
                if (!moreUnstarted) break;
                continue;
              }
              activeTicket = selected.ticket;
              ({address, request, serviceInfo} = activeTicket);
              delivery = selected.delivery;
              deliveryError = selected.error ?? null;
            } else {
              const submission = admission.submit({request, serviceInfo}, observeSubmission);
              activeTicket = submission.ticket;
              delivery = await submission.completion;
            }
            const completion = invocation.completeDelivery({
              ticket: activeTicket,
              delivery,
              error: deliveryError,
            });
            if (completion.state === READ_COMPLETION_STATE.DEADLINE_EXPIRED) {
              attemptBudget.reportDeadlineSpentBeforeAttempt();
              return settle(buildDeadlineSpentFailureResult());
            }
            if (completion.state === READ_COMPLETION_STATE.ROUTE_SUPERSEDED) {
              recordCandidateFailure(
                completion.response.error,
                completion.response,
                serviceInfo?.nodeId,
                address,
              );
              if (readDelivery) shouldRecheckRoutes = true;
              continue;
            }
            if (completion.settledFailure) return settle(completion.settledFailure);
            if (completion.accepted) {
              targetRetryTracker.clearTarget(address);
              applySuccessfulCandidateAffinity(
                this,
                executionOptions,
                partitionId,
                address,
                forRead,
              );
              return settle(invocation.finalizeAcceptedResult(completion.completedResult));
            }
            const {response} = completion;

            // Handle leader redirect response - immediately retry with provided address
            if (
              response.redirect === QUERY_RESPONSE_TYPE.LEADER_REDIRECT &&
              response.leaderAddress
            ) {
              const redirectStep = await executePartitionLeaderRedirectAttempt({
                activeTicket,
                address,
                attemptBudget,
                attemptedAddresses,
                buildDeadlineSpentFailureResult,
                buildLastFailureResult,
                buildRequest,
                buildRouterDeliveryOptions,
                candidateEligibility,
                candidateIndex,
                candidateQueue,
                candidateState,
                executionOptions,
                executor: this,
                followRetryDecision,
                forRead,
                invocation,
                isLeaderPinnedDelivery,
                markRecoverySubmission,
                onRedirectTargetSelected: (nextAddress, nextInfo) => {
                  address = nextAddress;
                  serviceInfo = nextInfo;
                },
                params,
                partitionId,
                readDelivery,
                recordCandidateFailure,
                response,
                serviceInfo,
                sql,
                targetRetryTracker,
                unknownOutcome,
                widenWriteCandidate,
              });
              if (redirectStep.address) address = redirectStep.address;
              if (redirectStep.serviceInfo) serviceInfo = redirectStep.serviceInfo;
              if (redirectStep.shouldRecheckRoutes) shouldRecheckRoutes = true;
              if (redirectStep.action === REDIRECT_STEP_ACTION.RETURN) {
                return settle(redirectStep.result);
              }
              if (redirectStep.action === REDIRECT_STEP_ACTION.BREAK) {
                currentMaxAttempts = resolveNextReadAttemptLimit(
                  currentMaxAttempts, attempt, redirectStep);
                break;
              }
              continue;
            }
            // An answer whose outcome is not known: re-delivered under the same
            // entryId until it is settled (the one re-delivery owner), never
            // routed again without that identity.
            const unknownDecision = unknownOutcome.observeAnswer(response);
            if (unknownDecision === UNKNOWN_OUTCOME_DECISION.UNRESOLVABLE) {
              recordCandidateFailure(
                response.error || ERRORS.QUERY_FAILED,
                response,
                serviceInfo?.nodeId,
                address,
              );
              return settle(buildLastFailureResult());
            }
            const quarantined = await handleNoHandlerOrFencedReply({
              delivery, candidateState, serviceInfo, address, response,
              forRead, requireCanonicalLeader, recordCandidateFailure,
              tryRefreshPublishedLeader, widenWriteCandidate,
            });
            if (quarantined.handled) {
              if (quarantined.noHandler) {
                deliveryMayHaveReachedHandler = priorAttemptMayHaveReachedHandler;
                sawNoHandler = true;
              }
              if (quarantined.shouldBreak) break;
              continue;
            }
            const errorMessage = response.error || ERRORS.QUERY_FAILED;
            const controlPlaneWriteRetryDecision = resolveDeliveryResponseRetryDecision(
              this, partitionId, response, errorMessage, forRead, deliveryTransportOf(delivery),
              executionOptions, CONTROL_PLANE_WRITE_RETRY_DECISION_STATE.DEFER_PARTITION_RETRY,
            );
            if (controlPlaneWriteRetryDecision.state !==
                CONTROL_PLANE_WRITE_RETRY_DECISION_STATE.NONE) {
              recordCandidateFailure(errorMessage, response, serviceInfo?.nodeId, address);
              currentMaxAttempts = resolveNextReadAttemptLimit(
                currentMaxAttempts, attempt, controlPlaneWriteRetryDecision);
              if (followRetryDecision(controlPlaneWriteRetryDecision)) break;
              continue;
            }
            if (isLeaderPinnedDelivery &&
                this.isLeaderUnavailable(errorMessage, response?.errorCode)) {
              recordCandidateFailure(errorMessage, response, serviceInfo?.nodeId, address);
              widenWriteCandidate(address);
              continue;
            }
            if (unknownDecision === UNKNOWN_OUTCOME_DECISION.REDELIVER) {
              recordCandidateFailure(errorMessage, response, serviceInfo?.nodeId, address);
              widenWriteCandidate(address);
              continue;
            }

            // §1.12: For reads, treat transient failures as reasons to try
            // the next candidate, except deterministic payload/frame refusals.
            if (forRead) {
              recordCandidateFailure(errorMessage, response, serviceInfo?.nodeId, address);
              if (isDeterministicNonRetryableReadFailure(response, delivery)) {
                return settle(buildLastFailureResult());
              }
              this.logger.debug(QUERY_LOG_MSG.READ_CANDIDATE_TRANSIENT_FAILURE,
                {partitionId, address});
              if (await shouldBreakForPublishedLeaderReadRefusal({
                requireCanonicalLeader, response, delivery, serviceInfo,
                tryRefreshPublishedLeader,
              })) break;
              continue;
            }
            return settle({
              ...buildFailureResult(
                errorMessage,
                buildQueryPartitionCandidateFailureDetails({
                  executor: this,
                  failure: response,
                  forRead,
                  participantNodeId: serviceInfo?.nodeId,
                  participantAddress: address,
                }),
              ),
            });
          } catch (error) {
            const errorMessage = resolveCaughtDeliveryErrorMessage(error);
            if (pendingWrite) {
              pendingWrite = false;
              if (!this.isNoHandlerFailure(errorMessage)) {
                unknownOutcome.observeLostAnswer(error);
              }
            }
            invocation.throwIfAborted();
            if (error?.code === DEADLINE_EXPIRED_COMPLETION_CODE) {
              return settle(buildDeadlineSpentFailureResult());
            }
            if (unknownOutcome.observeAnswer(null) === UNKNOWN_OUTCOME_DECISION.UNRESOLVABLE) {
              recordCandidateFailure(errorMessage, error, serviceInfo?.nodeId, address);
              return settle(buildLastFailureResult());
            }
            if (isThrownNoHandlerFailure(this, errorMessage, error)) {
              deliveryMayHaveReachedHandler = priorAttemptMayHaveReachedHandler;
              sawNoHandler = true;
              const shouldRefreshBreak = await handleNoHandlerThrownError({
                candidateState, serviceInfo, address, errorMessage, error,
                forRead, requireCanonicalLeader, isLeaderPinnedDelivery,
                candidateIndex, executionOptions, executor: this, partitionId,
                recordCandidateFailure, tryRefreshPublishedLeader,
              });
              if (shouldRefreshBreak) break;
              continue;
            }
            const controlPlaneWriteRetryDecision =
              this.resolveControlPlaneWriteRetryDecision(partitionId, error, forRead);
            if (controlPlaneWriteRetryDecision.state !==
                CONTROL_PLANE_WRITE_RETRY_DECISION_STATE.NONE) {
              recordCandidateFailure(errorMessage, error, serviceInfo?.nodeId, address);
              if (followRetryDecision(controlPlaneWriteRetryDecision)) break;
              continue;
            }
            const thrownErrCode = classifyThrownDeliveryError(error).errorCode;
            if (isLeaderPinnedDelivery && this.isLeaderUnavailable(errorMessage, thrownErrCode)) {
              recordCandidateFailure(errorMessage, error, serviceInfo?.nodeId, address);
              widenWriteCandidate(address);
              continue;
            }

            // §1.12: For reads, catch transient transport errors and try the
            // next candidate, except deterministic payload/frame refusals.
            if (forRead) {
              recordCandidateFailure(errorMessage, error, serviceInfo?.nodeId, address);
              if (isDeterministicNonRetryableReadFailure(error)) {
                return settle(buildLastFailureResult());
              }
              this.logger.debug(QUERY_LOG_MSG.READ_CANDIDATE_TRANSIENT_FAILURE,
                {partitionId, address, error: errorMessage});
              continue;
            }
            logQueryRoutingFailure(this.logger, partitionId, address, errorMessage);
            if (unknownOutcome.isUnresolved()) {
              const unresolvedResult = settleUnresolvedCaughtWriteError({
                executor: this, forRead, executionOptions, errorMessage, error,
                serviceInfo, address, recordCandidateFailure,
                widenWriteCandidate, buildFailureResult,
              });
              if (unresolvedResult === null) continue;
              return settle(unresolvedResult);
            }
            throw error;
          }
        }
        // A pending-only pass may repeat only after awaiting a reply or probe.
        if (!inspectedRecoveryRead) readDelivery?.reconcile([]);
        if (inspectedRecoveryRead && !submittedRecoveryRead) attempt -= 1;
        if (shouldRecheckRoutes || readDelivery?.hasPending()) continue;
        if (attempt < currentMaxAttempts && !(await waitForLeaderRetryBudget())) {
          return settle(buildDeadlineSpentFailureResult());
        }
      }
      return settle(returnReadAttemptsSpent());
    } catch (error) {
      if (unknownOutcome.isUnresolved()) {
        return settle(unknownOutcome.finish(buildPartitionExecutionFailureResult({
          partitionId, failedTable, errorMessage: error.message, details: error,
        }), this.logger));
      }
      implicitBeginLease.settleThrown(error, {deliveryMayHaveReachedHandler});
      throw deliveryTelemetry.settleThrown(this, requestRecord, error);
    } finally {
      implicitBeginLease.releaseIfUnsettled();
      readDelivery?.dispose();
    }
  }
}
export {QueryExecutorPartitionDelivery};
