import {reportWaitBoundSpent} from '../logging/wait-bound-spent.js';
import {MESSAGE_ROUTER_SHARED} from './message-router-shared.js';
import {
  buildRecentPeerLivenessEvidence,
} from './message-router-peer-liveness.js';

const {
  CONNECTION_CLOSE_DISPOSITION,
  ConnectionState,
  MESSAGE_ROUTER_LITERAL,
  RECONNECT_DISPOSITION,
  ROUTER_CONNECTION_CLOSED_ERROR_CODE,
  ROUTER_ERROR_MSG,
  ROUTER_LOG_MSG,
  RouterMessageType,
  TRANSPORT_EVENT,
  TRANSPORT_NUM,
  TRANSPORT_TYPEOF,
  WebSocket,
  uuidv4,
} = MESSAGE_ROUTER_SHARED;

const RECONNECT_ATTEMPTS_WAIT = Object.freeze({
  wait: 'RECONNECT_MAX_ATTEMPTS',
  awaited: 'outbound connection to the node re-established',
});
const KEEPALIVE_PONG_WAIT = Object.freeze({
  wait: 'PING_TIMEOUT_MS x pingMaxMissed (keepalive)',
  awaited: 'keepalive PONG from the connected node',
});

/**
 * The reconnect loop spent its attempt budget: one wait_bound_spent ERROR
 * with the attempts and the connection's last state and address.
 * @param {Object} router - The message router.
 * @param {Object} connectionInfo - The connection record.
 * @return {void}
 */
function reportReconnectAttemptsSpent(router, connectionInfo) {
  reportWaitBoundSpent(router.logger, {
    ...RECONNECT_ATTEMPTS_WAIT,
    boundMs: null,
    elapsedMs: null,
    lastObserved: {
      attempts: connectionInfo.reconnectAttempts,
      maxAttempts: router.reconnectMaxAttempts,
      state: connectionInfo.state ?? null,
      address: connectionInfo.address || connectionInfo.configuredAddress ||
        null,
    },
    scope: {
      nodeId: router.nodeId ?? null,
      targetNodeId: connectionInfo.nodeId,
      connectionId: connectionInfo.connectionId ?? null,
    },
    subject: connectionInfo.nodeId,
  });
}

/**
 * The keepalive spent pingMaxMissed pong bounds in a row and no recent
 * inbound traffic answered for the node, so the socket is severed: one
 * wait_bound_spent ERROR per node. A keepalive answered alive by recent
 * inbound traffic is not a spent wait (it logs at INFO and keeps the
 * connection), so it never reaches here.
 * @param {Object} router - The message router.
 * @param {Object} connectionInfo - The connection record.
 * @return {void}
 */
function reportKeepalivePongSpent(router, connectionInfo) {
  reportWaitBoundSpent(router.logger, {
    ...KEEPALIVE_PONG_WAIT,
    boundMs: router.pingTimeoutMs * router.pingMaxMissed,
    elapsedMs: null,
    lastObserved: {
      missedPings: connectionInfo.missedPings,
      answeredAliveByRecentInbound: false,
      severed: true,
    },
    scope: {
      nodeId: router.nodeId ?? null,
      targetNodeId: connectionInfo.nodeId,
      connectionId: connectionInfo.connectionId ?? null,
    },
    subject: connectionInfo.nodeId,
  });
}

/**
 * The declared reconnect schedule: attempt n waits reconnectIntervalMs x
 * reconnectBackoffMultiplier^(n-1) for the first reconnectMaxAttempts
 * attempts; every later attempt waits as long as the last of those - the
 * cap (1000 ms x 1.5^9 = 38443 ms by default). Only a member peer is dialed
 * past reconnectMaxAttempts (resolveReconnectDisposition), so the cap is the
 * cadence at which a member that stays unreachable is dialed, never faster.
 * @param {Object} router - The message router.
 * @param {number} attempt - The attempt about to be scheduled (1-based).
 * @return {number} Its delay in milliseconds.
 */
function reconnectDelayMs(router, attempt) {
  const step = Math.min(attempt, router.reconnectMaxAttempts) - TRANSPORT_NUM.ONE;
  return router.reconnectIntervalMs *
    Math.pow(router.reconnectBackoffMultiplier, step);
}

function isStaleCloseEvent(connection, expectedConnectionId, expectedWs) {
  if (!connection) {
    return false;
  }
  if (expectedConnectionId && connection.connectionId !== expectedConnectionId) {
    return true;
  }
  return Boolean(expectedWs && connection.ws !== expectedWs);
}

function clearConnectionWriter(router, staleWs) {
  if (staleWs) {
    router.serviceResponseWriter.clear(staleWs);
  }
}

/**
 * Connection-close handling and reconnect scheduling for the message router:
 * decide a close disposition (shutdown / retired / self-disconnect / reconnect),
 * drain pending work for the failed node, and drive the backoff-jittered
 * reconnect attempt loop plus the per-connection ping keepalive.
 */
class MessageRouterConnectionCloseReconnect {
  /**
   * Handle connection close.
   * Self-disconnection is treated as a fatal error (no reconnection).
   * Requirements: 2.1
   * @param {string} nodeId - Node ID.
   * @param {string|null} expectedConnectionId - Optional stale-close fence.
   * @param {WebSocket|null} expectedWs - Optional stale-socket close fence.
   * @private
   */
  handleConnectionClose(nodeId, expectedConnectionId = null, expectedWs = null) {
    const connection = this.nodeConnections.get(nodeId);
    if (isStaleCloseEvent(connection, expectedConnectionId, expectedWs)) {
      this.logger.debug(
        MESSAGE_ROUTER_LITERAL.STRING_IGNORING_STALE_CONNECTION_CLOSE_EVENT,
        {
          nodeId,
          expectedConnectionId,
          actualConnectionId: connection.connectionId,
        },
      );
      return;
    }
    if (connection) {
      this.logger.info(ROUTER_LOG_MSG.CONNECTION_CLOSED, {
        nodeId,
        connectionId: connection.connectionId,
        isSelfConnection: connection.isSelfConnection,
      });
      const staleWs = connection.ws;
      connection.ws = null;
      clearConnectionWriter(this, staleWs);
      connection.bootIncarnation = TRANSPORT_NUM.ZERO;
      this.clearPingInterval(connection);
      this.dropPendingConsensusBatchForClosedNode(nodeId, connection);
      const disconnectError = Object.assign(
        new Error(ROUTER_ERROR_MSG.connectionClosed(nodeId)),
        {code: ROUTER_CONNECTION_CLOSED_ERROR_CODE},
      );
      this.failOutboundQueue(nodeId, disconnectError);
      this.failPendingMessagesForNode(nodeId, disconnectError);
      this.failPendingResponsesForNode(nodeId, disconnectError);
      this.emit(TRANSPORT_EVENT.CONNECTION_CLOSED, {
        nodeId,
      });
      const closeDisposition =
        this.resolveConnectionCloseDisposition(connection);
      connection.state = closeDisposition.state;
      if (closeDisposition.kind === CONNECTION_CLOSE_DISPOSITION.SHUTDOWN) {
        return;
      }
      if (closeDisposition.kind === CONNECTION_CLOSE_DISPOSITION.RETIRED) {
        return;
      }
      if (
        closeDisposition.kind === CONNECTION_CLOSE_DISPOSITION.SELF_DISCONNECT
      ) {
        this.logger.error(ROUTER_LOG_MSG.SELF_CONNECTION_LOST, {
          nodeId,
          connectionId: connection.connectionId,
        });
        this.emit(TRANSPORT_EVENT.SELF_DISCONNECT, {
          nodeId,
        });
        return;
      }
      if (closeDisposition.kind === CONNECTION_CLOSE_DISPOSITION.RECONNECT) {
        if (connection.isIncoming === true) {
          // A re-established connection is an outbound dial to the peer's
          // remembered address, so this record is now an outbound reconnect
          // owner rather than an inbound connection.
          connection.isIncoming = false;
        }
        this.scheduleReconnect(connection);
      }
    }
  }
  resolveConnectionCloseDisposition(connection) {
    let kind = CONNECTION_CLOSE_DISPOSITION.NO_ACTION;
    let state = ConnectionState.DISCONNECTED;
    if (this.isShuttingDown) {
      kind = CONNECTION_CLOSE_DISPOSITION.SHUTDOWN;
    } else if (connection.retired) {
      kind = CONNECTION_CLOSE_DISPOSITION.RETIRED;
      state = ConnectionState.CLOSED;
    } else if (connection.isSelfConnection) {
      kind = CONNECTION_CLOSE_DISPOSITION.SELF_DISCONNECT;
    } else if (connection.address) {
      // Schedule a reconnect on close for any non-self peer with a remembered
      // dial address — including a closed INBOUND connection. Otherwise an
      // inbound-only record (e.g. after a rolling restart) closes into a
      // lingering DISCONNECTED state with no reconnect, control-plane handoffs
      // to that node time out forever, and publication never drains. The
      // deterministic resolveIncomingConnectionAdoption tie-break dedups if the
      // peer also dials in.
      kind = CONNECTION_CLOSE_DISPOSITION.RECONNECT;
    }
    return {
      kind,
      state,
    };
  }
  /**
   * Schedule reconnection attempt.
   * @param {Object} connectionInfo - Connection information.
   * @private
   */
  scheduleReconnect(connectionInfo) {
    if (this.isShuttingDown) {
      return;
    }
    const reconnectDisposition =
      this.resolveReconnectDisposition(connectionInfo);
    if (reconnectDisposition.state) {
      connectionInfo.state = reconnectDisposition.state;
    }
    if (reconnectDisposition.kind === RECONNECT_DISPOSITION.RETIRE) {
      this.retireConnection(connectionInfo);
      return;
    }
    if (reconnectDisposition.kind === RECONNECT_DISPOSITION.PENDING) {
      return;
    }
    if (
      reconnectDisposition.kind === RECONNECT_DISPOSITION.MAX_ATTEMPTS_REACHED
    ) {
      reportReconnectAttemptsSpent(this, connectionInfo);
      return;
    }
    connectionInfo.reconnectAttempts += TRANSPORT_NUM.ONE;
    const delay = reconnectDelayMs(this, connectionInfo.reconnectAttempts);
    connectionInfo.reconnectDueAt = this.timeSource.now() + delay;
    this.logger.debug(ROUTER_LOG_MSG.SCHEDULING_RECONNECT, {
      nodeId: connectionInfo.nodeId,
      attempt: connectionInfo.reconnectAttempts,
      delayMs: delay,
    });
    connectionInfo.reconnectTimeout = this.timeSource.setTimeout(() => {
      connectionInfo.reconnectTimeout = null;
      connectionInfo.reconnectDueAt = null;
      if (connectionInfo.retired || !this.isCurrentConnection(connectionInfo)) {
        this.retireConnection(connectionInfo);
        connectionInfo.state = ConnectionState.CLOSED;
        return;
      }
      const connectionPromise = (async () => {
        try {
          this.refreshReconnectAuthority(
            connectionInfo,
            connectionInfo.address || connectionInfo.configuredAddress,
          );
          if ((!connectionInfo.address || connectionInfo.address.length === TRANSPORT_NUM.ZERO) &&
              typeof connectionInfo.configuredAddress === TRANSPORT_TYPEOF.STRING &&
              connectionInfo.configuredAddress.length > TRANSPORT_NUM.ZERO) {
            connectionInfo.address = connectionInfo.configuredAddress;
          }
          await this.establishConnection(connectionInfo);
          return connectionInfo.state === ConnectionState.CONNECTED ? connectionInfo : null;
        } catch (error) {
          this.logger.error(ROUTER_LOG_MSG.RECONNECT_FAILED, {
            nodeId: connectionInfo.nodeId,
            error: error.message,
          });
          if (this.isShuttingDown) {
            return null;
          }
          this.scheduleReconnect(connectionInfo);
          return null;
        } finally {
          this.pendingNodeConnections.delete(connectionInfo.nodeId);
          this.recordPendingNodeConnectionSnapshot();
        }
      })();
      this.pendingNodeConnections.set(connectionInfo.nodeId, connectionPromise);
      this.recordPendingNodeConnectionSnapshot();
    }, delay);
    if (
      typeof connectionInfo.reconnectTimeout?.unref ===
      MESSAGE_ROUTER_LITERAL.STRING_FUNCTION
    ) {
      connectionInfo.reconnectTimeout.unref();
    }
  }
  resolveReconnectDisposition(connectionInfo) {
    let kind = RECONNECT_DISPOSITION.SCHEDULE;
    let state = ConnectionState.RECONNECTING;
    if (connectionInfo.retired || !this.isCurrentConnection(connectionInfo)) {
      kind = RECONNECT_DISPOSITION.RETIRE;
      state = ConnectionState.CLOSED;
    } else if (connectionInfo.reconnectTimeout) {
      kind = RECONNECT_DISPOSITION.PENDING;
      state = ConnectionState.RECONNECTING;
    // A member peer is dialed for as long as it stays one, at the capped
    // cadence (reconnectDelayMs): raft envelopes never dial (the consensus
    // delivery class), so this schedule is what re-joins two live members
    // after an outage longer than its bounded attempts. Both ends of a closed
    // connection own one; the simultaneous-dial resolution
    // (resolveIncomingConnectionAdoption, establishConnection's live-wins
    // check) keeps one connection. A peer that is not, or no longer, a member
    // stops after reconnectMaxAttempts, reported as a spent wait.
    } else if (connectionInfo.reconnectAttempts >= this.reconnectMaxAttempts &&
        !this.connectionAuthorityOwner.isConnectionMember(connectionInfo.nodeId)) {
      kind = RECONNECT_DISPOSITION.MAX_ATTEMPTS_REACHED;
      state = ConnectionState.CLOSED;
    }
    return {
      kind,
      state,
    };
  }
  /**
   * Start ping interval for connection.
   * @param {Object} connectionInfo - Connection information.
   * @private
   */
  startPingInterval(connectionInfo) {
    // Idempotent: an adopted inbound connection may be armed here and the same
    // record can be re-armed after a reconnect; never leak a prior interval.
    this.clearPingInterval(connectionInfo);
    connectionInfo.missedPings = TRANSPORT_NUM.ZERO;
    connectionInfo.pingInterval = this.timeSource.setInterval(() => {
      if (
        !connectionInfo.ws ||
        connectionInfo.ws.readyState !== WebSocket.OPEN
      ) {
        return;
      }
      // Each keepalive ping carries a pingId and arms a pong deadline. A live
      // peer echoes the pingId (see inbound PONG handler), which clears the
      // deadline and resets missedPings. Silence accumulates missed pings so a
      // half-open socket to a departed/relocated peer is severed rather than
      // pinned forever (the peer may have restarted on a new address).
      const pingId = uuidv4();
      const timeout = this.timeSource.setTimeout(() => {
        this.pendingPings.delete(pingId);
        this.recordMissedKeepalivePing(connectionInfo);
      }, this.pingTimeoutMs);
      if (
        typeof timeout.unref === MESSAGE_ROUTER_LITERAL.STRING_FUNCTION
      ) {
        timeout.unref();
      }
      this.pendingPings.set(pingId, {
        timeout,
        resolve: () => {
          connectionInfo.missedPings = TRANSPORT_NUM.ZERO;
        },
      });
      // Track the outstanding keepalive so clearPingInterval can cancel it on
      // close (interval >> timeout, so only one is outstanding at a time).
      connectionInfo.keepalivePongTimer = timeout;
      connectionInfo.keepalivePingId = pingId;
      this.sendRaw(connectionInfo.ws, {
        type: RouterMessageType.PING,
        pingId,
        timestamp: this.timeSource.now(),
      });
    }, this.pingIntervalMs);
    // unref keeps a HOST timer from holding the event loop open. Every other
    // timer in this owner already guards it; a handle from a non-host time
    // source has no event loop to release and offers no unref.
    if (
      typeof connectionInfo.pingInterval?.unref ===
        MESSAGE_ROUTER_LITERAL.STRING_FUNCTION
    ) {
      connectionInfo.pingInterval.unref();
    }
  }
  /**
   * Account an unanswered keepalive ping and sever the connection once the
   * peer has missed pingMaxMissed consecutive pings. Severing terminates the
   * stale socket, whose close event drives handleConnectionClose ->
   * scheduleReconnect, which re-resolves the peer's current address.
   * @param {Object} connectionInfo - Connection information.
   * @private
   */
  recordMissedKeepalivePing(connectionInfo) {
    if (
      this.isShuttingDown ||
      !this.isCurrentConnection(connectionInfo) ||
      !connectionInfo.ws ||
      connectionInfo.state !== ConnectionState.CONNECTED
    ) {
      return;
    }
    connectionInfo.missedPings =
      (connectionInfo.missedPings ?? TRANSPORT_NUM.ZERO) + TRANSPORT_NUM.ONE;
    if (connectionInfo.missedPings < this.pingMaxMissed) {
      return;
    }
    const livenessWindowMs = this.ackTimeoutQuarantineLivenessWindowMs;
    const lastInboundAt = this.getNodeInboundActivityAt(
      connectionInfo.nodeId,
    );
    const livenessEvidence = buildRecentPeerLivenessEvidence(
      lastInboundAt,
      livenessWindowMs,
      this.timeSource.now(),
    );
    if (livenessEvidence.recent) {
      this.logger.info(ROUTER_LOG_MSG.CONNECTION_PING_TIMEOUT_SKIPPED_ALIVE, {
        nodeId: connectionInfo.nodeId,
        connectionId: connectionInfo.connectionId,
        missedPings: connectionInfo.missedPings,
        lastInboundAgoMs: livenessEvidence.lastInboundAgoMs,
        livenessWindowMs,
      });
      connectionInfo.missedPings = TRANSPORT_NUM.ZERO;
      return;
    }
    reportKeepalivePongSpent(this, connectionInfo);
    connectionInfo.missedPings = TRANSPORT_NUM.ZERO;
    const staleWs = connectionInfo.ws;
    if (
      typeof staleWs.terminate === MESSAGE_ROUTER_LITERAL.STRING_FUNCTION
    ) {
      staleWs.terminate();
    } else if (
      typeof staleWs.close === MESSAGE_ROUTER_LITERAL.STRING_FUNCTION
    ) {
      staleWs.close();
    }
  }
}

function defineMessageRouterConnectionCloseReconnect(serviceClass) {
  Object.defineProperties(
    serviceClass.prototype,
    Object.fromEntries(
      Object.entries(
        Object.getOwnPropertyDescriptors(
          MessageRouterConnectionCloseReconnect.prototype,
        ),
      ).filter(([name]) => name !== 'constructor'),
    ),
  );
}

export {defineMessageRouterConnectionCloseReconnect};
