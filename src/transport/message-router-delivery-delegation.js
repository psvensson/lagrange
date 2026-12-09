import {
  deliver,
  deliverLocal,
  deliverRemote,
  getConnectedNodes,
  getConnectionState,
  getConnectionHandoffDiagnostics,
  hasSelfConnection,
  isRegistered,
  getRegisteredAddresses,
  resolveRecoverableDeliveryError,
  sendMessage,
  sendRaw,
} from './message-router-delivery-behaviors.js';
import {
  consensusDeliveryStats,
  deliverConsensusEnvelope,
  dropAllPendingConsensusBatches,
  dropPendingConsensusBatchForClosedNode,
  dropPendingConsensusBatchForConnection,
  receiveConsensusEnvelope,
} from './message-router-consensus-delivery.js';
import {pingNode} from './message-router-peer-liveness.js';
import {
  armReconnectAfterConnectFailure,
  buildColdReconnectBudgetFailure,
  buildConnectionClosedError,
  buildDeferredDeliveryFailure,
  buildReconnectInProgressFailure,
  clearReconnectAddressSuppression,
  ensureNodeConnection,
  ensureReconnectOwnerConnection,
  getReconnectAddressSuppressionKey,
  hasScheduledReconnect,
  isReconnectAddressSuppressed,
  pruneReconnectAddressSuppressions,
  quarantineConnectionAfterAckTimeout,
  refreshReconnectAuthority,
  resolveCanonicalReconnectAddress,
  resolveNodeAddressForDelivery,
  resolveReconnectAddressCandidates,
  resolveReconnectAddresses,
  resolveReconnectRetryAfterMs,
  scheduleRetiredSocketTermination,
  shouldDeferColdReconnectForDeliveryBudget,
  shouldSuppressReconnectAddress,
  suppressReconnectAddress,
  tryDeliverAfterReconnect,
} from './message-router-reconnect-behaviors.js';

/**
 * Delivery and reconnect delegation surface for the message router: thin
 * instance-method wrappers that forward to the free-function delivery and
 * reconnect behavior modules, binding `this` as the router instance.
 */
class MessageRouterDeliveryDelegation {
  async deliverLocal(targetAddress, messageId, payload, correlationId, options = {}) {
    return deliverLocal(
      this,
      targetAddress,
      messageId,
      payload,
      correlationId,
      options,
    );
  }

  async deliver(targetAddress, message, options = {}) {
    return deliver(
      this,
      targetAddress,
      message,
      options,
    );
  }

  deliverConsensusEnvelope(targetAddress, envelope) {
    return deliverConsensusEnvelope(this, targetAddress, envelope);
  }

  receiveConsensusEnvelope(frame, delivery = null, ws = null) {
    return receiveConsensusEnvelope(this, frame, delivery, ws);
  }

  getConsensusDeliveryStats() {
    return consensusDeliveryStats(this);
  }

  dropPendingConsensusBatchForConnection(connection) {
    return dropPendingConsensusBatchForConnection(this, connection);
  }

  dropPendingConsensusBatchForClosedNode(nodeId, connection = null) {
    return dropPendingConsensusBatchForClosedNode(this, nodeId, connection);
  }

  dropAllPendingConsensusBatches() {
    return dropAllPendingConsensusBatches(this);
  }

  async deliverRemote(
    targetAddress,
    messageId,
    payload,
    targetNodeId,
    correlationId,
    options = {},
  ) {
    return deliverRemote(
      this,
      targetAddress,
      messageId,
      payload,
      targetNodeId,
      correlationId,
      options,
    );
  }

  resolveNodeAddressForDelivery(targetNodeId) {
    return resolveNodeAddressForDelivery(this, targetNodeId);
  }

  resolveCanonicalReconnectAddress(targetNodeId, fallbackAddress = null) {
    return resolveCanonicalReconnectAddress(this, targetNodeId, fallbackAddress);
  }

  refreshReconnectAuthority(connectionInfo, fallbackAddress = null) {
    return refreshReconnectAuthority(this, connectionInfo, fallbackAddress);
  }

  hasScheduledReconnect(connectionInfo) {
    return hasScheduledReconnect(this, connectionInfo);
  }

  resolveReconnectRetryAfterMs(connectionInfo) {
    return resolveReconnectRetryAfterMs(this, connectionInfo);
  }

  buildConnectionClosedError(targetNodeId, options = {}) {
    return buildConnectionClosedError(this, targetNodeId, options);
  }

  buildReconnectInProgressFailure(targetNodeId, messageId, correlationId) {
    return buildReconnectInProgressFailure(
      this,
      targetNodeId,
      messageId,
      correlationId,
    );
  }

  async resolveRecoverableDeliveryError({
    error,
    targetNodeId,
    targetAddress,
    messageId,
    payload,
    correlationId,
    deliveryTimeoutMs = null,
    options = {},
  }) {
    return resolveRecoverableDeliveryError(this, {
      error,
      targetNodeId,
      targetAddress,
      messageId,
      payload,
      correlationId,
      deliveryTimeoutMs,
      options,
    });
  }

  getReconnectAddressSuppressionKey(targetNodeId, address) {
    return getReconnectAddressSuppressionKey(this, targetNodeId, address);
  }

  pruneReconnectAddressSuppressions(nowMs = this.timeSource.now()) {
    return pruneReconnectAddressSuppressions(this, nowMs);
  }

  isReconnectAddressSuppressed(targetNodeId, address) {
    return isReconnectAddressSuppressed(this, targetNodeId, address);
  }

  suppressReconnectAddress(targetNodeId, address) {
    return suppressReconnectAddress(this, targetNodeId, address);
  }

  clearReconnectAddressSuppression(targetNodeId, address) {
    return clearReconnectAddressSuppression(
      this,
      targetNodeId,
      address,
    );
  }

  shouldSuppressReconnectAddress(error) {
    return shouldSuppressReconnectAddress(this, error);
  }

  resolveReconnectAddresses(targetNodeId, preferredAddress = null) {
    return resolveReconnectAddresses(this, targetNodeId, preferredAddress);
  }

  resolveReconnectAddressCandidates(targetNodeId, preferredAddress = null) {
    return resolveReconnectAddressCandidates(
      this,
      targetNodeId,
      preferredAddress,
    );
  }

  ensureReconnectOwnerConnection(targetNodeId, preferredAddress = null) {
    return ensureReconnectOwnerConnection(this, targetNodeId, preferredAddress);
  }

  armReconnectAfterConnectFailure(targetNodeId, preferredAddress = null) {
    return armReconnectAfterConnectFailure(
      this,
      targetNodeId,
      preferredAddress,
    );
  }

  shouldDeferColdReconnectForDeliveryBudget(remainingMs) {
    return shouldDeferColdReconnectForDeliveryBudget(this, remainingMs);
  }

  buildColdReconnectBudgetFailure(
    targetNodeId,
    reconnectAddress,
    messageId,
    correlationId,
  ) {
    return buildColdReconnectBudgetFailure(
      this,
      targetNodeId,
      reconnectAddress,
      messageId,
      correlationId,
    );
  }

  async ensureNodeConnection(targetNodeId, address, connectBudgetMs) {
    return ensureNodeConnection(this, targetNodeId, address, connectBudgetMs);
  }

  async tryDeliverAfterReconnect(
    reconnectAddress,
    targetAddress,
    messageId,
    payload,
    targetNodeId,
    correlationId,
    timeoutMs = null,
    options = {},
  ) {
    return tryDeliverAfterReconnect(
      this,
      reconnectAddress,
      targetAddress,
      messageId,
      payload,
      targetNodeId,
      correlationId,
      timeoutMs,
      options,
    );
  }

  scheduleRetiredSocketTermination(staleWs) {
    return scheduleRetiredSocketTermination(this, staleWs);
  }

  quarantineConnectionAfterAckTimeout(
    targetNodeId,
    connection,
    messageId,
    targetAddress,
  ) {
    return quarantineConnectionAfterAckTimeout(
      this,
      targetNodeId,
      connection,
      messageId,
      targetAddress,
    );
  }

  buildDeferredDeliveryFailure(messageId, correlationId, error, options = {}) {
    return buildDeferredDeliveryFailure(
      this,
      messageId,
      correlationId,
      error,
      options,
    );
  }

  sendMessage(
    connection,
    targetAddress,
    messageId,
    payload,
    targetNodeId,
    correlationId,
    timeoutMs = null,
    options = {},
  ) {
    return sendMessage(
      this,
      connection,
      targetAddress,
      messageId,
      payload,
      targetNodeId,
      correlationId,
      timeoutMs,
      options,
    );
  }

  sendRaw(ws, message, options = undefined) {
    return sendRaw(this, ws, message, options);
  }

  isRegistered(address) {
    return isRegistered(this, address);
  }

  getRegisteredAddresses() {
    return getRegisteredAddresses(this);
  }

  getConnectionState(nodeId) {
    return getConnectionState(this, nodeId);
  }

  getConnectionHandoffDiagnostics(nodeId) {
    return getConnectionHandoffDiagnostics(this, nodeId);
  }

  async pingNode(nodeId, timeoutMs = null) {
    return pingNode(this, nodeId, timeoutMs);
  }

  getConnectedNodes() {
    return getConnectedNodes(this);
  }

  hasSelfConnection() {
    return hasSelfConnection(this);
  }
}

function defineMessageRouterDeliveryDelegation(serviceClass) {
  Object.defineProperties(
    serviceClass.prototype,
    Object.fromEntries(
      Object.entries(
        Object.getOwnPropertyDescriptors(
          MessageRouterDeliveryDelegation.prototype,
        ),
      ).filter(([name]) => name !== 'constructor'),
    ),
  );
}

export {defineMessageRouterDeliveryDelegation};
