import {TRANSPORT_EVENT} from '../constants/transport.js';
import {ROUTER_MESSAGE_TIMEOUT_ERROR_CODE} from '../transport/transport-error-codes.js';
import {reportWaitBoundSpent} from '../logging/wait-bound-spent.js';
import {MESSAGE_GROUP_COMMAND_TYPE} from './constants.js';
import {proposeMessageGroupCommand} from './message-group-proposal-routing.js';
import {buildDeliveryEnvelope, classifyThrownDeliveryError, deliveryTransportOf,
  isDeferredTransportDeliveryOutcome, isDeliveredTransportDeliveryOutcome} from
  '../transport/transport-semantic-outcome.js';

const MESSAGE_GROUP_SERVICE_OUTBOUND_DISPATCH_RUNTIME_LITERAL = {
  CONSTRUCTOR: 'constructor',
};
const DIRECT_DELIVERY_RETRY_WAIT = Object.freeze({
  wait: 'MESSAGE_GROUP_RETRY_MAX_ATTEMPTS (direct delivery)',
  awaited: 'acknowledged direct transport delivery to the target service',
});

function isDeliveryTimeoutError(error, deliveryLifetime) {
  if (!error) {
    return false;
  }
  if (deliveryLifetime?.ownsTimeout?.(error) === true) {
    return true;
  }
  return error.code === ROUTER_MESSAGE_TIMEOUT_ERROR_CODE;
}

function isCallerAbortedDirectDelivery(signal, error, deliveryLifetime = null) {
  if (error?.hedgeSuperseded === true) {
    return true;
  }
  if (signal?.aborted !== true) {
    return false;
  }
  if (isDeliveryTimeoutError(signal.reason, deliveryLifetime) ||
      isDeliveryTimeoutError(error, deliveryLifetime)) {
    return false;
  }
  return true;
}

function logDirectOnlyFailure(
  logger,
  logMessage,
  fields,
  error,
  signal,
  deliveryLifetime = null,
) {
  const callerAborted = isCallerAbortedDirectDelivery(
    signal,
    error,
    deliveryLifetime,
  );
  const logLevel = error?.deferRetry === true || callerAborted ? 'debug' : 'error';
  logger[logLevel](logMessage, {
    ...fields,
    error: error.message,
    deferRetry: error?.deferRetry === true,
    callerAborted,
    retryAfterMs: Number.isFinite(error?.retryAfterMs) ? error.retryAfterMs : null,
  });
}

/**
 * Direct delivery spent its attempt budget without an acknowledgement:
 * one wait_bound_spent ERROR with the last failure. The caller then falls
 * back to the raft-persisted path or throws, unchanged.
 * @param {Object} service - The message-group replica.
 * @param {Object} messageEnvelope - The envelope (id, targetService,
 *   attempts, createdAt).
 * @param {number} maxAttempts - The attempt budget spent.
 * @param {Error|null} lastError - The last attempt's failure.
 * @return {void}
 */
function reportDirectDeliveryExhausted(
  service, messageEnvelope, maxAttempts, lastError) {
  reportWaitBoundSpent(service.logger, {
    ...DIRECT_DELIVERY_RETRY_WAIT,
    boundMs: null,
    elapsedMs: Number.isFinite(messageEnvelope.createdAt) ?
      service.now() - messageEnvelope.createdAt : null,
    lastObserved: {
      maxAttempts,
      envelopeAttempts: messageEnvelope.attempts,
      lastError: lastError?.message ?? null,
      lastErrorCode: lastError?.code ?? null,
      deferRetry: lastError?.deferRetry === true,
    },
    scope: {
      groupId: service.groupId ?? null,
      replicaId: service.replicaId ?? null,
      messageId: messageEnvelope.id,
      targetService: messageEnvelope.targetService,
    },
  });
}

function resolveDirectDeliveryContext(options) {
  const transportDeliveryOptions = options?.transportDeliveryOptions || null;
  return {
    transportDeliveryOptions,
    signal: transportDeliveryOptions?.signal,
    deliveryLifetime: transportDeliveryOptions?.deliveryLifetime ?? null,
  };
}

function resolveDirectDeliveryRetryConfig(service, options) {
  const maxAttempts =
    Number.isInteger(options?.maxAttempts) && options.maxAttempts > 0 ?
      options.maxAttempts :
      service.retryMaxAttempts;
  return {
    maxAttempts,
    disableRetryDelay: options?.disableRetryDelay === true,
    ...resolveDirectDeliveryContext(options),
  };
}

function computeDirectDeliveryBackoffDelayMs(service, attempt) {
  const baseDelay = Math.min(
    service.retryInitialDelayMs *
      Math.pow(service.retryBackoffMultiplier, attempt - 1),
    service.retryMaxDelayMs,
  );
  const jitter = baseDelay * service.retryJitterFactor * Math.random();
  return baseDelay + jitter;
}

function isTerminalDirectDeliveryOutcome(outcome) {
  return isDeliveredTransportDeliveryOutcome(outcome) ||
    isDeferredTransportDeliveryOutcome(outcome);
}

function assertDirectDeliveryTransportAvailable(
  service,
  messageId,
  targetService,
  literals,
) {
  if (service.transport) {
    return;
  }
  service.logger.error(
    literals.WEBSOCKET_TRANSPORT_NOT_AVAILABLE_FOR_MESSAGE_DELIVERY,
    {
      messageId,
      targetService,
      groupId: service.groupId,
    },
  );
  throw new Error(literals.WEBSOCKET_TRANSPORT_REQUIRED_BUT_NOT_AVAILABLE);
}

function bindDirectOnlyMessageRetirement(pendingMessages, messageId, signal) {
  const retire = () => pendingMessages.delete(messageId);
  if (!signal) {
    return retire;
  }
  if (signal.aborted) {
    retire();
  }
  signal.addEventListener(TRANSPORT_EVENT.ABORT, retire, {once: true});
  return () => {
    signal.removeEventListener(TRANSPORT_EVENT.ABORT, retire);
    retire();
  };
}

function createMessageGroupServiceOutboundDispatchRuntimeMethods(deps = {}) {
  const {
    DIRECT_ONLY_MESSAGE_TYPES,
    MESSAGE_DELIVERY_MODE,
    MESSAGE_GROUP_SERVICE_LITERAL,
    MessageStatus,
    QUERY_MESSAGE_TYPE,
    buildDirectDeliveryError,
    normalizeMessageDeliveryMode,
    resolveTransportDeliveryOptions,
    uuidv4,
  } = deps;

  class MessageGroupServiceOutboundDispatchRuntimeMethods {
    async sendMessage(targetService, message, options = {}) {
      if (!this.initialized) {
        throw new Error(
          MESSAGE_GROUP_SERVICE_LITERAL.MESSAGEGROUPSERVICE_NOT_INITIALIZED,
        );
      }
      const messageId = uuidv4();
      const timestamp = this.hlcClock.now();
      const messageEnvelope = {
        id: messageId,
        sourceReplica: this.replicaId,
        sourceGroup: this.groupId,
        targetService,
        payload: message,
        timestamp: timestamp.toString(),
        status: MessageStatus.PENDING,
        attempts: 0,
        createdAt: this.now(),
      };
      this.logger.debug(MESSAGE_GROUP_SERVICE_LITERAL.SENDING_MESSAGE, {
        messageId,
        targetService,
        groupId: this.groupId,
      });
      // Track pending message
      this.pendingMessages.set(messageId, messageEnvelope);
      const deliveryMode = this.resolveMessageDeliveryMode(
        targetService,
        message,
        options,
      );
      const transportDeliveryOptions = resolveTransportDeliveryOptions(
        targetService,
        options?.transportDeliveryOptions || null,
        {
          payload: message,
          sourceGroup: this.groupId,
          sourceReplica: this.replicaId,
        },
      );
      if (deliveryMode === MESSAGE_DELIVERY_MODE.DIRECT_ONLY) {
        return this.deliverDirectOnlyMessage(messageEnvelope, {
          transportDeliveryOptions,
        });
      }
      // Simultaneous delivery and persistence (non-blocking)
      const deliveryPromise = this.attemptDirectDelivery(messageEnvelope, {
        transportDeliveryOptions,
      });
      const persistPromise = this.persistToRaftLog(messageEnvelope);
      try {
        // Wait for delivery to complete - we need the result for ACK extraction
        // Persistence happens in parallel but we prioritize delivery result
        const [deliveryResult, _persistResult] = await Promise.all([
          deliveryPromise,
          persistPromise,
        ]);
        if (isDeliveredTransportDeliveryOutcome(deliveryTransportOf(deliveryResult))) {
          // Direct delivery succeeded
          messageEnvelope.status = MessageStatus.DELIVERED;
          this.logger.debug(
            MESSAGE_GROUP_SERVICE_LITERAL.MESSAGE_DELIVERED_DIRECTLY,
            {
              messageId,
              targetService,
            },
          );
          // MG's own record carries the router's delivery envelope; it never
          // spreads the transport outcome or the answer into itself.
          return {
            messageId,
            status: MessageStatus.DELIVERED,
            deliveryType: MESSAGE_GROUP_SERVICE_LITERAL.DIRECT,
            delivery: deliveryResult,
          };
        }
        this.logger.debug(
          MESSAGE_GROUP_SERVICE_LITERAL.MESSAGE_PERSISTED_TO_RAFT_LOG_DELIVERY_FAILED,
          {
            messageId,
            targetService,
          },
        );
        return {
          messageId,
          status: MessageStatus.PENDING,
          deliveryType: MESSAGE_GROUP_SERVICE_LITERAL.PERSISTED,
        };
      } catch (error) {
        this.logger.error(
          MESSAGE_GROUP_SERVICE_LITERAL.FAILED_TO_SEND_MESSAGE,
          {
            messageId,
            targetService,
            error: error.message,
          },
        );
        messageEnvelope.status = MessageStatus.FAILED;
        throw error;
      }
    }
    /**
     * Attempt direct delivery to target service.
     * Throws error if transport is unavailable (defense in depth).
     * @param {Object} messageEnvelope - Message envelope.
     * @param {Object} options
     * @param {number} [options.maxAttempts]
     * @param {boolean} [options.disableRetryDelay]
     * @return {Promise<Object>} Delivery result.
     * @private
     */
    async attemptDirectDelivery(messageEnvelope, options = {}) {
      const {id: messageId, targetService, payload} = messageEnvelope;
      // Transport is guaranteed to exist (validated in constructor)
      // but we still check at runtime for defense in depth
      assertDirectDeliveryTransportAvailable(
        this,
        messageId,
        targetService,
        MESSAGE_GROUP_SERVICE_LITERAL,
      );
      let lastError = null;
      let lastDelivery = null;
      const {
        maxAttempts,
        disableRetryDelay,
        transportDeliveryOptions,
        signal,
        deliveryLifetime,
      } = resolveDirectDeliveryRetryConfig(this, options);
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (isCallerAbortedDirectDelivery(signal, lastError, deliveryLifetime)) {
          break;
        }
        messageEnvelope.attempts++;
        try {
          // Calculate delay with exponential backoff and jitter
          if (!disableRetryDelay && attempt > 0) {
            await this.sleep(
              computeDirectDeliveryBackoffDelayMs(this, attempt),
            );
          }
          // Attempt delivery via transport
          const deliveryOptions = resolveTransportDeliveryOptions(
            targetService,
            transportDeliveryOptions,
            {
              payload,
              sourceGroup: this.groupId,
              sourceReplica: this.replicaId,
            },
          );
          const delivery = await this.transport.deliver(
            targetService,
            {
              messageId,
              payload,
              sourceGroup: this.groupId,
              sourceReplica: this.replicaId,
            },
            deliveryOptions,
          );
          // The transport outcome decides; MG does not interpret the answer.
          if (isTerminalDirectDeliveryOutcome(deliveryTransportOf(delivery))) {
            return delivery;
          }
          lastDelivery = delivery;
          lastError = buildDirectDeliveryError(delivery,
            MESSAGE_GROUP_SERVICE_LITERAL.MESSAGE_DELIVERY_NOT_ACKNOWLEDGED);
        } catch (error) {
          lastError = error;
          lastDelivery = buildDeliveryEnvelope(classifyThrownDeliveryError(error));
          this.logger.debug(
            MESSAGE_GROUP_SERVICE_LITERAL.DELIVERY_ATTEMPT_FAILED,
            {
              messageId,
              targetService,
              attempt: attempt + 1,
              error: error.message,
            },
          );
          if (isCallerAbortedDirectDelivery(signal, error, deliveryLifetime)) {
            break;
          }
        }
      }
      if (!isCallerAbortedDirectDelivery(signal, lastError, deliveryLifetime)) {
        reportDirectDeliveryExhausted(
          this, messageEnvelope, maxAttempts, lastError);
      }
      return lastDelivery;
    }
    /**
     * Determine whether payload should use fast non-durable query delivery.
     * @param {Object} payload
     * @return {boolean}
     * @private
     */
    isQueryDeliveryPayload(payload) {
      return Boolean(
        payload &&
        typeof payload === 'object' &&
        payload.type === QUERY_MESSAGE_TYPE.QUERY,
      );
    }
    /**
     * Determine whether payload is an idempotent control-plane message that
     * should use direct delivery without duplicate Raft durability.
     * @param {Object} payload
     * @return {boolean}
     * @private
     */
    isDirectOnlyControlPlanePayload(payload) {
      return Boolean(
        payload &&
        typeof payload === 'object' &&
        DIRECT_ONLY_MESSAGE_TYPES.has(payload.type),
      );
    }
    /**
     * Resolve the canonical delivery mode for one outbound message.
     * @param {string} _targetService
     * @param {Object} payload
     * @param {Object} [options]
     * @return {string}
     * @private
     */
    resolveMessageDeliveryMode(_targetService, payload, options = {}) {
      const explicitMode = normalizeMessageDeliveryMode(options?.deliveryMode);
      if (explicitMode !== MESSAGE_DELIVERY_MODE.AUTO) {
        return explicitMode;
      }
      if (
        this.isQueryDeliveryPayload(payload) ||
        this.isDirectOnlyControlPlanePayload(payload)
      ) {
        return MESSAGE_DELIVERY_MODE.DIRECT_ONLY;
      }
      return MESSAGE_DELIVERY_MODE.DIRECT_WITH_RAFT_DURABILITY;
    }
    /**
     * Send one message through the fast direct-only path.
     * @param {Object} messageEnvelope
     * @return {Promise<Object>}
     * @private
     */
    async deliverDirectOnlyMessage(messageEnvelope, options = {}) {
      const {id: messageId, targetService, payload} = messageEnvelope;
      const failureDescription = this.isQueryDeliveryPayload(payload) ?
        'Query message delivery failed' :
        'Message delivery failed';
      // The local router grant can retire before raw ingress settles.
      // Its signal retires only this direct-only envelope, not the handler.
      const {transportDeliveryOptions, signal, deliveryLifetime} =
        resolveDirectDeliveryContext(options);
      const cleanupRetirement = bindDirectOnlyMessageRetirement(
        this.pendingMessages,
        messageId,
        signal,
      );
      try {
        const deliveryResult = await this.attemptDirectDelivery(
          messageEnvelope,
          {
            maxAttempts: 1,
            disableRetryDelay: true,
            transportDeliveryOptions,
          },
        );
        if (!isDeliveredTransportDeliveryOutcome(deliveryTransportOf(deliveryResult))) {
          // Only this direct-only invocation has exactly one transport attempt
          // and no parallel durable admission. Its outcome remains intact.
          throw buildDirectDeliveryError(deliveryResult, failureDescription);
        }
        messageEnvelope.status = MessageStatus.DELIVERED;
        return {
          messageId,
          status: MessageStatus.DELIVERED,
          deliveryType: MESSAGE_GROUP_SERVICE_LITERAL.DIRECT,
          delivery: deliveryResult,
        };
      } catch (error) {
        logDirectOnlyFailure(
          this.logger,
          MESSAGE_GROUP_SERVICE_LITERAL.FAILED_TO_SEND_MESSAGE,
          {messageId, targetService},
          error,
          signal,
          deliveryLifetime,
        );
        messageEnvelope.status = MessageStatus.FAILED;
        throw error;
      } finally {
        cleanupRetirement();
      }
    }
    /**
     * Persist message to the group's consensus log through this replica's
     * port while it leads.
     * Note: Does not wait for commit - fire and forget for performance.
     * @param {Object} messageEnvelope - Message envelope.
     * @return {Promise<Object>} Persistence result.
     * @private
     */
    async persistToRaftLog(messageEnvelope) {
      const command = {
        type: MESSAGE_GROUP_COMMAND_TYPE.MESSAGE,
        message: messageEnvelope,
      };
      const entry = this.operationLedger.appendEntry({...command});
      if (this.isCurrentRaftLeader()) {
        // Fire and forget - don't wait for commit; the committed entry
        // reaches every replica through its committed-entry application.
        proposeMessageGroupCommand(this, command).catch((error) => {
          this.logger.debug(
            MESSAGE_GROUP_SERVICE_LITERAL.RAFT_COMMAND_FAILED,
            {
              messageId: messageEnvelope.id,
              error: error.message,
            },
          );
        });
      }
      return {
        success: true,
        index: entry.index,
        term: entry.term,
      };
    }
  }

  return MessageGroupServiceOutboundDispatchRuntimeMethods;
}

function defineMessageGroupServiceOutboundDispatchRuntimeMethods(
  prototype,
  deps = {},
) {
  const MessageGroupServiceOutboundDispatchRuntimeMethods =
    createMessageGroupServiceOutboundDispatchRuntimeMethods(deps);
  const descriptors = Object.getOwnPropertyDescriptors(
    MessageGroupServiceOutboundDispatchRuntimeMethods.prototype,
  );
  delete descriptors[
    MESSAGE_GROUP_SERVICE_OUTBOUND_DISPATCH_RUNTIME_LITERAL.CONSTRUCTOR
  ];
  Object.defineProperties(prototype, descriptors);
}

export {defineMessageGroupServiceOutboundDispatchRuntimeMethods};
