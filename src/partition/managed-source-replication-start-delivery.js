import {
  ROUTER_CONNECTION_CLOSED_ERROR_CODE,
  ROUTER_HANDLER_FAILED_ERROR_CODE,
  ROUTER_MESSAGE_TIMEOUT_ERROR_CODE,
  ROUTER_RESPONSE_FRAME_OVERSIZED_ERROR_CODE,
  WEBSOCKET_CONNECT_TIMEOUT_ERROR_CODE,
} from '../transport/transport-error-codes.js';
import {
  QUERY_ERROR_CODE,
  QUERY_ROUTING_DIAGNOSTIC_REASON,
} from '../query/query-constants.js';
import {deliveryTransportOf, deliveryAnswerOf,
  TRANSPORT_DELIVERY_OUTCOME_REASON_CODE,
  classifyThrownDeliveryError,
  isDeferredTransportDeliveryOutcome,
  isDeliveredTransportDeliveryOutcome,
} from '../transport/transport-semantic-outcome.js';

const SOURCE_START_OUTCOME = Object.freeze({ANSWER_UNKNOWN: 'source_start_answer_unknown'});
const SOURCE_START_DELIVERY_FAILED = 'Source replication START delivery failed';
const SOURCE_REPLICATION_START_ERROR_CODE = Object.freeze({
  DEPENDENCY_UNAVAILABLE: 'SOURCE_REPLICATION_START_DEPENDENCY_UNAVAILABLE',
  SHUTTING_DOWN: 'SOURCE_REPLICATION_START_SHUTTING_DOWN',
});
const LOCAL_STR_STRING = 'string';
const LOCAL_STR_NONE = 'none';

function deliveryAnswerMayBeLost(error) {
  const outcome = error?.deliveryOutcome ||
    classifyThrownDeliveryError(error);
  if (outcome.recoverableBeforeSend === true) {
    return false;
  }
  return outcome.reasonCode ===
      TRANSPORT_DELIVERY_OUTCOME_REASON_CODE.MESSAGE_TIMEOUT ||
    outcome.reasonCode ===
      TRANSPORT_DELIVERY_OUTCOME_REASON_CODE.CONNECTION_CLOSED ||
    outcome.errorCode === ROUTER_CONNECTION_CLOSED_ERROR_CODE ||
    outcome.errorCode === ROUTER_MESSAGE_TIMEOUT_ERROR_CODE;
}

function isRetryableTransportOutcome(outcome) {
  if (!outcome || typeof outcome !== 'object') {
    return false;
  }
  return outcome.noHandler === true ||
    outcome.deferRetry === true ||
    outcome.recoverableBeforeSend === true ||
    isDeferredTransportDeliveryOutcome(outcome) ||
    outcome.reasonCode ===
      TRANSPORT_DELIVERY_OUTCOME_REASON_CODE.WEBSOCKET_CONNECT_TIMEOUT ||
    outcome.errorCode === WEBSOCKET_CONNECT_TIMEOUT_ERROR_CODE;
}

function isDeterministicNonRetryableTransportOutcome(outcome) {
  if (!outcome || typeof outcome !== 'object') {
    return false;
  }
  return outcome.errorCode === ROUTER_HANDLER_FAILED_ERROR_CODE ||
    outcome.errorCode === ROUTER_RESPONSE_FRAME_OVERSIZED_ERROR_CODE ||
    outcome.reasonCode ===
      TRANSPORT_DELIVERY_OUTCOME_REASON_CODE.HANDLER_FAILED ||
    outcome.reasonCode ===
      TRANSPORT_DELIVERY_OUTCOME_REASON_CODE.RESPONSE_FRAME_OVERSIZED;
}

function resolveStartDeliveryRetryableFlag(
  error,
  answerMayBeLost,
  retryableTransport,
  outcome,
) {
  if (answerMayBeLost || retryableTransport) {
    return true;
  }
  if (isDeterministicNonRetryableTransportOutcome(outcome)) {
    return false;
  }
  return error.retryable;
}

function classifySourceReplicationStartDeliveryError(error) {
  if (!error) {
    return error;
  }
  const answerMayBeLost =
    sourceReplicationStartAnswerMayBeLost(error) || deliveryAnswerMayBeLost(error);
  if (answerMayBeLost) {
    error.sourceStartOutcome = SOURCE_START_OUTCOME.ANSWER_UNKNOWN;
  }
  const outcome = answerMayBeLost ?
    null :
    (error.deliveryOutcome || classifyThrownDeliveryError(error));
  const retryableTransport = !answerMayBeLost && isRetryableTransportOutcome(outcome);
  const retryable = resolveStartDeliveryRetryableFlag(
    error,
    answerMayBeLost,
    retryableTransport,
    outcome,
  );
  if (retryable !== undefined) {
    error.retryable = retryable;
  }
  return error;
}

function isNonEmptyString(value) {
  return typeof value === LOCAL_STR_STRING && value.length > 0;
}

function pickRoutingSnapshotReasonCode(routingSnapshot) {
  const primaryReason = routingSnapshot?.reasonCode;
  if (isNonEmptyString(primaryReason) && primaryReason !== QUERY_ROUTING_DIAGNOSTIC_REASON.OK) {
    return primaryReason;
  }
  const gapReason = routingSnapshot?.canonicalLeaderRoutingGapState;
  if (isNonEmptyString(gapReason) && gapReason !== LOCAL_STR_NONE) {
    return gapReason;
  }
  return QUERY_ROUTING_DIAGNOSTIC_REASON.NO_ACTIVE_ADDRESSED_SERVICES;
}

function formatDiagnosticError(error) {
  return error?.message || String(error);
}

function resolveSourceRoutingUnavailableReason(queryExecutor, partitionId) {
  const result = {
    reasonCode: QUERY_ROUTING_DIAGNOSTIC_REASON.NO_ACTIVE_ADDRESSED_SERVICES,
    routingSummary: null,
    routingSnapshotError: null,
  };
  let routingSnapshot = null;
  try {
    routingSnapshot = queryExecutor.getPartitionRoutingSnapshot?.(partitionId) || null;
  } catch (error) {
    result.routingSnapshotError = formatDiagnosticError(error);
  }
  result.reasonCode = pickRoutingSnapshotReasonCode(routingSnapshot);
  if (routingSnapshot) {
    try {
      result.routingSummary =
        queryExecutor.summarizePartitionRoutingSnapshot?.(routingSnapshot) || null;
    } catch (error) {
      result.routingSnapshotError = formatDiagnosticError(error);
    }
  }
  return result;
}

function buildSourceRoutingUnavailableError(queryExecutor, partitionId, errorMessage) {
  const {reasonCode, routingSummary, routingSnapshotError} =
    resolveSourceRoutingUnavailableReason(queryExecutor, partitionId);
  const error = new Error(`${errorMessage}: ${partitionId} (${reasonCode})`);
  error.code = QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE;
  error.reasonCode = reasonCode;
  error.partitionId = partitionId;
  error.retryable = true;
  error.deferRetry = true;
  if (routingSummary) {
    error.routingSnapshot = routingSummary;
  }
  if (routingSnapshotError) {
    error.routingSnapshotError = routingSnapshotError;
  }
  return error;
}

function buildNonRetryableStartDependencyError(errorMessage, code) {
  return Object.assign(new Error(errorMessage), {
    code,
    retryable: false,
  });
}

function copyStartRefusalCodes(error, delivered, refusal, transport) {
  const refusalCode = delivered ? refusal.code : transport.errorCode;
  if (isNonEmptyString(refusalCode)) {
    error.code = refusalCode;
  }
  if (isNonEmptyString(refusal.reasonCode)) {
    error.reasonCode = refusal.reasonCode;
  }
  if (isNonEmptyString(refusal.recordChangeOutcome)) {
    error.recordChangeOutcome = refusal.recordChangeOutcome;
  }
}

function buildStartRefusalError(transport, answer, delivered, errorMessage) {
  // A refusal is the handler's answer when delivered, else the transport's.
  const refusal = delivered ? answer : transport;
  const error = new Error(refusal.error || errorMessage);
  error.retryable = delivered ?
    refusal.deferRetry === true || refusal.retryable === true :
    isRetryableTransportOutcome(transport);
  error.deliveryOutcome = transport;
  error.deferRetry = refusal.deferRetry === true;
  error.retryAfterMs = refusal.retryAfterMs;
  copyStartRefusalCodes(error, delivered, refusal, transport);
  if (delivered && sourceReplicationStartAnswerMayBeLost(answer)) {
    error.sourceStartOutcome = SOURCE_START_OUTCOME.ANSWER_UNKNOWN;
  }
  return error;
}

/**
 * Require a source START response that reached and completed its registered
 * handler. A router ACK is transport evidence only: noHandler means the
 * target dropped the message before durable START authorization.
 *
 * @param {Object} delivery - MessageRouter delivery envelope.
 * @param {string} errorMessage - Operation-specific error text.
 * @return {Object|null} The delivered START answer.
 * @throws {Error} When no handler processed START or it refused execution.
 */
function requireProcessedSourceReplicationStart(delivery, errorMessage) {
  const transport = deliveryTransportOf(delivery);
  const answer = deliveryAnswerOf(delivery);
  const delivered = isDeliveredTransportDeliveryOutcome(transport);
  if (delivered && answer?.success !== false) {
    return answer;
  }
  throw buildStartRefusalError(transport, answer, delivered, errorMessage);
}

async function deliverProcessedSourceReplicationStart(
  messageRouter,
  address,
  message,
  errorMessage,
) {
  try {
    const response = await messageRouter.deliver(address, message);
    return requireProcessedSourceReplicationStart(response, errorMessage);
  } catch (error) {
    throw classifySourceReplicationStartDeliveryError(error);
  }
}

function isStartDependencyShuttingDown(shuttingDown, queryExecutor) {
  return shuttingDown === true || queryExecutor?.isShuttingDownRequested?.() === true;
}

async function deliverSourceReplicationStartToPartition({
  queryExecutor,
  messageRouter,
  partitionId,
  message,
  errorMessage,
  shuttingDown = false,
}) {
  if (isStartDependencyShuttingDown(shuttingDown, queryExecutor)) {
    throw buildNonRetryableStartDependencyError(
      errorMessage,
      SOURCE_REPLICATION_START_ERROR_CODE.SHUTTING_DOWN,
    );
  }
  if (!queryExecutor || !messageRouter) {
    throw buildNonRetryableStartDependencyError(
      errorMessage,
      SOURCE_REPLICATION_START_ERROR_CODE.DEPENDENCY_UNAVAILABLE,
    );
  }
  const serviceInfo = queryExecutor.findPartitionService(partitionId);
  if (!isNonEmptyString(serviceInfo?.address)) {
    throw buildSourceRoutingUnavailableError(
      queryExecutor,
      partitionId,
      errorMessage,
    );
  }
  return deliverProcessedSourceReplicationStart(
    messageRouter,
    serviceInfo.address,
    message,
    errorMessage,
  );
}

function sourceReplicationStartAnswerMayBeLost(error) {
  return error?.sourceStartOutcome === SOURCE_START_OUTCOME.ANSWER_UNKNOWN;
}

// START owns uncertainty about its authorization, across any number of hops.
// The forwarding router still owns only its own hop's transport. Reuse the
// same START delivery/classification path and carry only the domain obligation.
async function forwardSourceReplicationStart(messageRouter, address, message) {
  try {
    return await deliverProcessedSourceReplicationStart(
      messageRouter, address, message, SOURCE_START_DELIVERY_FAILED);
  } catch (error) {
    return {success: false, error: error.message, retryable: error.retryable === true,
      deferRetry: error.deferRetry === true, retryAfterMs: error.retryAfterMs,
      ...(isNonEmptyString(error.code) ? {code: error.code} : {}),
      ...(isNonEmptyString(error.reasonCode) ? {reasonCode: error.reasonCode} : {}),
      ...(isNonEmptyString(error.recordChangeOutcome) ?
        {recordChangeOutcome: error.recordChangeOutcome} : {}),
      ...(sourceReplicationStartAnswerMayBeLost(error) ?
        {sourceStartOutcome: SOURCE_START_OUTCOME.ANSWER_UNKNOWN} : {})};
  }
}

// Both managed workflows use this one continuation decision. A failed hop
// cannot erase a START authorization whose answer is still unknown.
async function startSourceReplicationWithConfirmation({start, isRetryable, confirm}) {
  try {
    await start();
  } catch (error) {
    if (!sourceReplicationStartAnswerMayBeLost(error) || !isRetryable(error) ||
        !await confirm()) throw error;
  }
}

export {
  SOURCE_REPLICATION_START_ERROR_CODE,
  SOURCE_START_OUTCOME,
  deliverProcessedSourceReplicationStart,
  deliverSourceReplicationStartToPartition,
  forwardSourceReplicationStart,
  startSourceReplicationWithConfirmation,
  sourceReplicationStartAnswerMayBeLost,
};
