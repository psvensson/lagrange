import {
  ADDRESS,
  ENTITY_TYPE,
  HOST,
  NUM,
  PROTOCOL,
  STRING,
  TYPEOF,
} from './index.js';
import {
  LISTENER_PORT_DEFAULT,
  deriveTransportWebSocketAddress,
} from '../config/listener-port-model.js';

const CONNECTION_STATE = Object.freeze({
  DISCONNECTED: 'disconnected',
  CONNECTING: 'connecting',
  CONNECTED: 'connected',
  RECONNECTING: 'reconnecting',
  CLOSED: 'closed',
});

const ROUTER_MESSAGE_TYPE = Object.freeze({
  SERVICE_MESSAGE: 'service_message',
  // The consensus delivery class: a raft-rs envelope for a peer replica,
  // declared by the sending router. It is answered by nothing - no ACK and no
  // SERVICE_RESPONSE - because raft re-sends what a peer did not receive.
  CONSENSUS_ENVELOPE: 'consensus_envelope',
  SERVICE_RESPONSE: 'service_response',
  ACK: 'ack',
  IDENTIFY: 'identify',
  PING: 'ping',
  PONG: 'pong',
  JOIN_REQUEST: 'join_request',
  JOIN_RESPONSE: 'join_response',
  JOIN_COMPLETE: 'join_complete',
  JOIN_COMPLETE_ACK: 'join_complete_ack',
});

const TRANSPORT_CONFIG_KEY = Object.freeze({
  WS_HOST: 'transport.wsHost',
  MESSAGE_TIMEOUT_MS: 'transport.messageTimeoutMs',
  ACK_TIMEOUT_QUARANTINE_THRESHOLD:
    'transport.ackTimeoutQuarantineThreshold',
  ACK_TIMEOUT_QUARANTINE_LIVENESS_WINDOW_MS:
    'transport.ackTimeoutQuarantineLivenessWindowMs',
  PING_TIMEOUT_MS: 'transport.pingTimeoutMs',
  RECONNECT_INTERVAL_MS: 'transport.reconnectIntervalMs',
  RECONNECT_MAX_ATTEMPTS: 'transport.reconnectMaxAttempts',
  PING_INTERVAL_MS: 'transport.pingIntervalMs',
  PING_MAX_MISSED: 'transport.pingMaxMissed',
  RECONNECT_BACKOFF_MULTIPLIER: 'transport.reconnectBackoffMultiplier',
  OUTBOUND_QUEUE_MAX_CONCURRENT: 'transport.outboundQueueMaxConcurrent',
  OUTBOUND_QUEUE_MAX_PENDING: 'transport.outboundQueueMaxPending',
  OUTBOUND_QUEUE_CRITICAL_RESERVE: 'transport.outboundQueueCriticalReserve',
  OUTBOUND_QUEUE_READINESS_RESERVE: 'transport.outboundQueueReadinessReserve',
  OUTBOUND_QUEUE_READINESS_INFLIGHT_RESERVE:
    'transport.outboundQueueReadinessInflightReserve',
  CONNECTION_POOL_TTL_MS: 'transport.connectionPoolTtlMs',
  CONNECTION_POOL_CLEANUP_INTERVAL_MS: 'transport.connectionPoolCleanupIntervalMs',
});

const BULK_CHANNEL_KIB = 1024;
const BULK_CHANNEL_MIB = BULK_CHANNEL_KIB * BULK_CHANNEL_KIB;
const SERVICE_RESPONSE_MAX_FRAME_BYTES = NUM.FOUR * BULK_CHANNEL_MIB;
// Wire-safe serialized query result ceiling derived from
// SERVICE_RESPONSE_MAX_FRAME_BYTES (3 MiB = 75% of 4 MiB), leaving headroom
// for TypedRowSet wrapper JSON, escaping, and SERVICE_RESPONSE envelope fields
// so remote queries fail fast with BYTES_EXHAUSTED before constructing a >4 MiB
// frame that ServiceResponseWriter would discard.
const WIRE_SAFE_RESULT_MAX_BYTES =
  (SERVICE_RESPONSE_MAX_FRAME_BYTES / NUM.FOUR) * NUM.THREE;

const TRANSPORT_DEFAULT = Object.freeze({
  WS_PORT: LISTENER_PORT_DEFAULT.TRANSPORT_WEBSOCKET,
  WS_HOST: HOST.LOCALHOST,
  WS_PROTOCOL: PROTOCOL.WS,
  LOCAL_ADDRESS_PREFIX: 'ws-',
  // Per-peer and cross-peer byte bounds for the consensus delivery lane
  // (pending application batches + ws.bufferedAmount + new encoded batch).
  CONSENSUS_MAX_PEER_BUFFERED_BYTES: 8 * BULK_CHANNEL_MIB,
  CONSENSUS_MAX_TOTAL_BUFFERED_BYTES: 32 * BULK_CHANNEL_MIB,
  // Large consensus envelope pacing and headroom bounds. A 256 KiB raw
  // artifact_payload_chunks entry encodes to ~350 KiB JSON proposal and
  // ~467 KiB double-base64 wire frame; even a worst-case raft-rs follower
  // catch-up MsgAppend at DEFAULT_MAX_SIZE_PER_MSG (1 MiB raw) encodes to
  // ~1.34 MiB on the wire. Admitting at most one large in-flight frame above
  // the 256 KiB high-water mark with a 1.5 MiB per-peer large-envelope cap
  // keeps primary-socket occupancy strictly below the 1.75 MiB
  // SERVICE_RESPONSE_BUFFER_HIGH_WATER_BYTES mark so BACKGROUND control-plane
  // writes (service_revisions, service_packages), CRITICAL RPCs
  // (PARTICIPANT_RELEASE), and small Raft heartbeats retain dedicated headroom.
  // Single oversized frames on an idle socket (buffered == 0) still progress
  // up to CONSENSUS_MAX_PEER_BUFFERED_BYTES.
  CONSENSUS_LARGE_ENVELOPE_THRESHOLD_BYTES: 256 * BULK_CHANNEL_KIB,
  CONSENSUS_LARGE_ENVELOPE_HIGH_WATER_BYTES: 256 * BULK_CHANNEL_KIB,
  CONSENSUS_LARGE_ENVELOPE_MAX_PEER_BUFFERED_BYTES: 1536 * BULK_CHANNEL_KIB,
  CONSENSUS_LARGE_ENVELOPE_MAX_TOTAL_BUFFERED_BYTES: 8 * BULK_CHANNEL_MIB,
  // High-water mark and hard bounds for outbound SERVICE_RESPONSE frames on a
  // peer socket. Setting highWaterBytes to 1.75 MiB (< 8 MiB / 4) leaves
  // > 400 KiB of headroom above any single raft-rs DEFAULT_MAX_SIZE_PER_MSG
  // (~1.34 MiB wire) catch-up batch, keeping maxSocketBufferedBytes at 6 MiB
  // leaves >= 4.25 MiB of CRITICAL / READINESS headroom and >= 2 MiB of
  // dedicated per-peer Raft headroom below CONSENSUS_MAX_PEER_BUFFERED_BYTES
  // (8 MiB), keeping maxTotalSocketBufferedBytes at 24 MiB leaves >= 8 MiB of
  // dedicated cross-peer Raft headroom below CONSENSUS_MAX_TOTAL_BUFFERED_BYTES
  // (32 MiB), and 1.75 MiB high-water + 4 MiB max frame = 5.75 MiB <= 6 MiB < 8 MiB.
  SERVICE_RESPONSE_BUFFER_HIGH_WATER_BYTES: 1792 * BULK_CHANNEL_KIB,
  SERVICE_RESPONSE_MAX_SOCKET_BUFFERED_BYTES: 6 * BULK_CHANNEL_MIB,
  SERVICE_RESPONSE_MAX_TOTAL_SOCKET_BUFFERED_BYTES: 24 * BULK_CHANNEL_MIB,
  SERVICE_RESPONSE_MAX_FRAME_BYTES,
  WIRE_SAFE_RESULT_MAX_BYTES,
  SERVICE_RESPONSE_MAX_QUEUED_RESPONSES: 64,
  SERVICE_RESPONSE_MAX_QUEUED_BYTES: 4 * BULK_CHANNEL_MIB,
  SERVICE_RESPONSE_MAX_TOTAL_QUEUED_BYTES: 16 * BULK_CHANNEL_MIB,
  SERVICE_RESPONSE_MAX_DRAIN_BATCH_FRAMES: 32,
  SERVICE_RESPONSE_PRIORITY_FAIRNESS_BURST: NUM.EIGHT,
  SERVICE_RESPONSE_MAX_STALL_MS: 5000,
  SERVICE_RESPONSE_MAX_ERROR_TEXT_CHARS: 1024,
  // RFC 6455 maximum single WebSocket frame header overhead (2 base + 8
  // extended payload length + 4 masking key bytes).
  WS_MAX_FRAME_HEADER_BYTES: 14,
  SERVICE_RESPONSE_BACKPRESSURE_POLL_MS: 5,
  // ends-on: the peer acknowledges or answers the message
  MESSAGE_TIMEOUT_MS: 5000,
  ACK_TIMEOUT_QUARANTINE_THRESHOLD: 2,
  // Quarantine requires evidence the peer is DEAD, not merely slow: when any
  // inbound traffic (ACK or message) from the peer was seen within this
  // window, an ACK-timeout streak fails the individual messages but must not
  // sever the connection ("never break, only slow"). During formation all
  // joiners quarantined the alive-but-saturated seed — their only
  // control-plane path — within 1s of each other (closure record CL-007).
  // ends-on: n/a lookback
  ACK_TIMEOUT_QUARANTINE_LIVENESS_WINDOW_MS: 30000,
  // ends-on: the pinged peer returns a PONG
  PING_TIMEOUT_MS: 1000,
  RECONNECT_INTERVAL_MS: 1000,
  RECONNECT_MAX_ATTEMPTS: 10,
  PING_INTERVAL_MS: 30000,
  // Consecutive unanswered keepalive pings before a stale-but-open connection is
  // severed. A peer that restarts on a new address can leave a half-open socket
  // that never emits close; without this the peer's stored address is never
  // re-resolved and reconnect never fires. 2 tolerates a single transient miss.
  PING_MAX_MISSED: 2,
  RECONNECT_BACKOFF_MULTIPLIER: 1.5,
  OUTBOUND_QUEUE_CONCURRENCY: 32,
  OUTBOUND_QUEUE_MAX_PENDING: 64,
  OUTBOUND_QUEUE_CRITICAL_RESERVE: NUM.SIXTEEN,
  OUTBOUND_QUEUE_READINESS_RESERVE: 0,
  // READINESS in-flight overflow reserve: a small bounded number of readiness
  // (convergence/publication) reads may dispatch even when the queue is at its
  // concurrency limit, mirroring the critical source reserve. This breaks the
  // rolling-restart liveness loop where sustained CRITICAL recovery writes pin
  // inFlight at maxConcurrent and starve the convergence READS that would let a
  // node observe it has converged. Global default 0 keeps isolated unit tests'
  // concurrency assumptions; production opts in via the MessageRouter
  // constructor (see bootstrap/shared/message-router-setup.js). The bound is
  // deliberately much smaller than the pending readiness reserve so it does not
  // translate pending headroom into many extra concurrent sends.
  OUTBOUND_QUEUE_READINESS_INFLIGHT_RESERVE: 0,
  // Production node routers reserve outbound headroom so readiness/publication
  // reads survive CRITICAL recovery backpressure during rolling restart. The
  // global default above stays 0 so isolated queue-mechanics unit tests keep
  // their critical-capacity assumptions; production opts in explicitly via the
  // MessageRouter constructor (see bootstrap/shared/message-router-setup.js).
  PRODUCTION_OUTBOUND_QUEUE_READINESS_RESERVE: NUM.EIGHT,
  PRODUCTION_OUTBOUND_QUEUE_READINESS_INFLIGHT_RESERVE: 2,
  SHUTDOWN_WAIT_MS: 100,
  // ends-on: the RPC response arrives (unreachable: nothing in src/ calls rpcClient.call)
  RPC_TIMEOUT_MS: 30000,
  EMPTY: STRING.EMPTY,
  CONNECTION_POOL_TTL_MS: 300000, // 5 minutes
  CONNECTION_POOL_CLEANUP_INTERVAL_MS: 60000, // 1 minute
  // Backoff hint surfaced on outbound-queue backpressure errors so a shed
  // CRITICAL recovery handoff yields to the readiness reserve and retries with
  // a real delay instead of hammering the queue at the base cadence.
  OUTBOUND_QUEUE_BACKPRESSURE_RETRY_AFTER_MS: 500,
});

const OUTBOUND_DELIVERY_PRIORITY = Object.freeze({
  CRITICAL: 'critical',
  READINESS: 'readiness',
  BACKGROUND: 'background',
});

const TRANSPORT_FORMAT = Object.freeze({
  buildWebSocketAddress: (host, port) =>
    `${TRANSPORT_DEFAULT.WS_PROTOCOL}${host}:${port}`,
  buildDefaultNodeAddress: (port) =>
    `${TRANSPORT_DEFAULT.WS_PROTOCOL}${TRANSPORT_DEFAULT.WS_HOST}:${port}`,
  buildLocalAddress: (nodeId) =>
    `${TRANSPORT_DEFAULT.LOCAL_ADDRESS_PREFIX}${nodeId}`,
});

/**
 * Normalize a node address to a WebSocket address.
 *
 * If the address already starts with ws:// or wss://, return it as-is.
 * If it is a bare host:port (REST API address), derive the WebSocket
 * address through the canonical listener-port model.
 * Returns null for addresses that cannot be normalized.
 *
 * @param {string} nodeAddress - Raw node address.
 * @return {string|null} WebSocket address or null.
 */
function normalizeToWebSocketAddress(nodeAddress) {
  return deriveTransportWebSocketAddress(nodeAddress);
}

const TRANSPORT_EVENT = Object.freeze({
  ABORT: 'abort',
  INITIALIZED: 'initialized',
  CONNECTION: 'connection',
  LISTENING: 'listening',
  ERROR: 'error',
  MESSAGE: 'message',
  CLOSE: 'close',
  OPEN: 'open',
  CONNECTION_ESTABLISHED: 'connectionEstablished',
  CONNECTION_CLOSED: 'connectionClosed',
  NODE_CONNECTED: 'nodeConnected',
  NODE_IDENTIFIED: 'nodeIdentified',
  PEER_IDENTIFIED: 'peerIdentified',
  SELF_DISCONNECT: 'selfDisconnect',
  TIMEOUT: 'timeout',
  RESPONSE: 'response',
  SHUTDOWN: 'shutdown',
  LATE_RESPONSE_HONORED: 'lateResponseHonored',
});

const TRANSPORT_SUBSYSTEM = Object.freeze({
  ROUTER: 'message-router',
  RPC: 'rpc-client',
});

const ROUTER_VALID_ENTITY_TYPES = Object.freeze([
  ENTITY_TYPE.MESSAGE_GROUP,
  ENTITY_TYPE.PARTITION,
  ENTITY_TYPE.LIFECYCLE,
  ENTITY_TYPE.SERVICE,
  ENTITY_TYPE.BOOTSTRAP,
  ENTITY_TYPE.WASM_SERVICE,
]);

const ROUTER_EXPECTED_ENTITY_TYPES = Object.freeze([
  ENTITY_TYPE.MESSAGE_GROUP,
  ENTITY_TYPE.PARTITION,
  ENTITY_TYPE.LIFECYCLE,
  ENTITY_TYPE.SERVICE,
  ENTITY_TYPE.BOOTSTRAP,
  ENTITY_TYPE.WASM_SERVICE,
]);

const ROUTER_ADDRESS = Object.freeze({
  SEPARATOR: ADDRESS.SEPARATOR,
  SERVICE_ID: 'router',
  buildSourceAddress: (nodeId) =>
    `${nodeId}${ADDRESS.SEPARATOR}${ROUTER_ADDRESS.SERVICE_ID}`,
});

// IDENTIFY frame `channel` markers. A bulk-channel IDENTIFY is forked out of
// the primary identification path AFTER the external-admission gate and
// BEFORE any router record mutation: the socket is handed to the bulk
// transfer channel registry and never rekeys, evicts, or reconnect-fights the
// primary per-peer connection (quest raft-snapshot-bulk-transfer, S3).
const ROUTER_IDENTIFY_CHANNEL = Object.freeze({
  BULK: 'bulk',
});

// Bulk transfer channel defaults (byte-denominated controls; the channel
// never touches the primary router outbound queues or their reserves).
const BULK_TRANSFER_CHANNEL_DEFAULT = Object.freeze({
  MAX_PENDING_SENDS: 8,
  TOKEN_BUCKET_BYTES_PER_SECOND: 8 * BULK_CHANNEL_MIB,
  TOKEN_BUCKET_CAPACITY_BYTES: 2 * BULK_CHANNEL_MIB,
  // One 1 MiB chunk plus the length-prefixed chunk-frame header allowance
  // (mirrors RAFT_SNAPSHOT_TRANSFER_MAX_FRAME_BYTES without a cross-owner
  // import); ws@8 supports per-client maxPayload on the dial.
  MAX_PAYLOAD_BYTES: BULK_CHANNEL_MIB + BULK_CHANNEL_KIB,
});

// Additive `bulkChannel` section of MessageRouter.getStats() when no bulk
// registry is attached: the pressure governor's BULK partition reads these
// fields, so the shape stays present (typed zero-state, never undefined).
const BULK_CHANNEL_EMPTY_STATS = Object.freeze({
  pendingRequests: 0,
  inFlightBytes: 0,
  tokenDepth: 0,
  maxPendingRequests: 0,
  saturatedPeerCount: 0,
});

const TRANSPORT_ERROR_MSG = Object.freeze({
  HANDLER_MUST_BE_FUNCTION: 'Handler must be a function',
  MESSAGE_NOT_ACKNOWLEDGED: 'Message not acknowledged',
  MESSAGE_TIMEOUT: 'Message timeout',
});

const ROUTER_LOG_MSG = Object.freeze({
  INITIALIZING: 'Initializing MessageRouter',
  INVALID_ADDRESS: 'Invalid target address',
  SENDING_MESSAGE: 'Sending message',
  SELF_CONNECTION_FAILED: 'Failed to establish self-connection',
  WS_SERVER_LISTENING: 'MessageRouter WebSocket server listening',
  WS_SERVER_ERROR: 'MessageRouter WebSocket server error',
  INCOMING_CONNECTION: 'Incoming WebSocket connection',
  WS_CONNECTION_ERROR: 'WebSocket connection error',
  SELF_CONNECTION_START: 'Establishing self-connection',
  ALREADY_CONNECTED: 'Already connected to node',
  CONNECTING: 'Connecting to node',
  CONNECTED: 'Connected to node',
  WS_ERROR: 'WebSocket error',
  MESSAGE_RECEIVED: 'Received message',
  MESSAGE_UNKNOWN: 'Unknown message type',
  MESSAGE_PARSE_FAILED: 'Failed to parse message',
  IDENTIFICATION_MISSING_FIELDS: 'Identification missing required fields',
  FAILED_CLOSE_UNIDENTIFIED: 'Failed to close unidentified connection',
  IDENTIFICATION_RECEIVED: 'Received identification from remote node',
  FAILED_TERMINATE_EXISTING: 'Failed to terminate existing connection',
  REKEYED_CONNECTION: 'Re-keyed incoming connection to node ID',
  KEEP_ORIGINAL_CONNECTION: 'Keeping incoming connection under original ID',
  IDENTIFICATION_STALE_BOOT_INCARNATION:
    'Refusing identification from stale boot incarnation',
  SELF_CONNECTION_ALREADY_REGISTERED: 'self-connection already registered',
  SERVICE_MESSAGE_HANDLING: 'Handling service message',
  SERVICE_RESPONSE_RECEIVED: 'Received service response',
  SERVICE_RESPONSE_NO_PENDING: 'No pending service response request',
  SERVICE_RESPONSE_ERROR: 'Service response indicated error',
  SERVICE_RESPONSE_SENT: 'Service response sent',
  SERVICE_RESPONSE_FRAME_OVERSIZED:
    'Service response frame exceeded max byte limit',
  SERVICE_RESPONSE_SOCKET_RESET:
    'Resetting slow peer socket for service response writer',
  SERVICE_RESPONSE_SELF_SOCKET_RESET:
    'Service response writer limit reached on self-connection',
  MESSAGE_NOT_ACKED: 'Message not acknowledged',
  CONNECTION_CLOSED: 'Connection closed',
  SELF_CONNECTION_LOST: 'Self-connection lost - fatal error',
  NO_SELF_CONNECTION: 'No self-connection available for local delivery',
  MAX_RECONNECTS_REACHED: 'Max reconnection attempts reached',
  SCHEDULING_RECONNECT: 'Scheduling reconnection',
  RECONNECT_FAILED: 'Reconnection failed',
  // A keepalive that missed pingMaxMissed pongs in a row while the peer sent
  // inbound traffic within the liveness window: the connection is kept.
  CONNECTION_PING_TIMEOUT_SKIPPED_ALIVE:
    'Keepalive pongs missed, connection kept: recent inbound traffic shows the peer alive',
  // pingNode's pong did not arrive in time, but inbound traffic from the
  // node within the liveness window answers it reachable.
  PING_TIMEOUT_SATISFIED_BY_INBOUND:
    'Ping timed out; recent inbound traffic from the node answers it reachable',
  RECONNECT_BEFORE_DELIVERY_FAILED:
    'Failed to reconnect target node before delivery',
  HANDLER_REGISTERED: 'Registered handler',
  HANDLER_UNREGISTERED: 'Unregistered handler',
  NO_TARGET_CONNECTION: 'No connection to target node for message delivery',
  SHUTTING_DOWN: 'Shutting down MessageRouter',
  JOIN_REQUEST_RECEIVED: 'Join request received',
  JOIN_RESPONSE_SENT: 'Join response sent',
  JOIN_REQUEST_FAILED: 'Failed to process join request',
  JOIN_COMPLETE_RECEIVED: 'Join complete received',
  JOIN_COMPLETE_ACK_SENT: 'Join complete acknowledgment sent',
  JOIN_COMPLETE_FAILED: 'Failed to process join complete message',
  CONSENSUS_ENVELOPE_REFUSED:
    'Consensus envelope refused by the receiving router',
  CONSENSUS_SEND_REFUSED:
    'Consensus envelope refused by the sending router',
  BULK_CHANNEL_ADOPTED: 'Adopted identified bulk-channel socket',
  BULK_CHANNEL_NO_REGISTRY:
    'Closing bulk-channel socket: no bulk channel registry attached',
});

// Why ServiceResponseWriter reset a peer socket to enforce hard memory and
// liveness bounds without wedging the router or starving Raft consensus.
const SERVICE_RESPONSE_WRITER_RESET_REASON = Object.freeze({
  QUEUE_LENGTH_EXCEEDED: 'queue_length_exceeded',
  QUEUE_BYTES_EXCEEDED: 'queue_bytes_exceeded',
  TOTAL_QUEUED_BYTES_EXCEEDED: 'total_queued_bytes_exceeded',
  TOTAL_SOCKET_BUFFERED_BYTES_EXCEEDED: 'total_socket_buffered_bytes_exceeded',
  STALL_TIMEOUT: 'stall_timeout',
  SOCKET_WRITE_FAILED: 'socket_write_failed',
});

// Why a sending router refused or dropped an unsent consensus envelope or
// batch before writing it to the peer's socket.
const CONSENSUS_SEND_REFUSAL = Object.freeze({
  SHUTDOWN: 'shutdown',
  INVALID_ADDRESS: 'invalid-address',
  NO_CONNECTION: 'no-connection',
  CONNECTION_CLOSED: 'connection-closed',
  CONNECTION_REPLACED: 'connection-replaced',
  PEER_BUFFER_EXCEEDED: 'peer-buffer-exceeded',
  TOTAL_BUFFER_EXCEEDED: 'total-buffer-exceeded',
});

// Why a receiving router took no step for a consensus envelope: the record
// stays with the receiver, since nothing is answered to the sender.
const CONSENSUS_RECEIPT_REFUSAL = Object.freeze({
  MALFORMED_ENVELOPE: 'malformed-envelope',
  NO_HANDLER: 'no-handler',
  HANDLER_FAILED: 'handler-failed',
});

const ROUTER_ERROR_MSG = Object.freeze({
  invalidAddressFormat: (address) =>
    `Invalid address format: ${address}. ` +
    'Expected format: nodeId/entityType/entityId where entityType is one of: ' +
    `${ROUTER_EXPECTED_ENTITY_TYPES.join(', ')}`,
  noConnectionToNode: (nodeId) => `No connection to node ${nodeId}`,
  connectionClosed: (nodeId) => `Connection to node ${nodeId} closed`,
  selfConnectionFailed: (message) => `Self-connection failed: ${message}`,
  noHandlerForAddress: (address) => `No handler registered for address ${address}`,
  addressInUse: (port) => `Address in use: in-process port ${port}`,
  QUERY_MESSAGE_GROUP_TRANSPORT_REQUIRED:
    'Query/data-plane message-group transport is not configured',
  PENDING_RESPONSE_TIMEOUT: 'Pending response timeout',
  SHUTDOWN: 'Router shutdown',
  outboundQueueBackpressured: (nodeId, maxPending) =>
    `Outbound queue for node ${nodeId} is saturated ` +
    `(maxPending=${maxPending})`,
  consensusPeerBufferExceeded: (nodeId, bufferedBytes, maxBytes) =>
    `Consensus buffer for node ${nodeId} exceeded ` +
    `(bufferedBytes=${bufferedBytes}, maxBytes=${maxBytes})`,
  consensusTotalBufferExceeded: (nodeId, totalBytes, maxBytes) =>
    `Total consensus buffer exceeded for node ${nodeId} ` +
    `(totalBytes=${totalBytes}, maxBytes=${maxBytes})`,
  consensusConnectionReplaced: (nodeId) =>
    `Connection incarnation to node ${nodeId} was replaced before batch flush`,
  serviceResponseFrameOversized: (byteLength, maxFrameBytes) =>
    `Service response frame size ${byteLength} bytes exceeds max limit ` +
    `${maxFrameBytes} bytes`,
});

const RPC_LOG_MSG = Object.freeze({
  CALL_INITIATED: 'RPC call initiated',
  TIMEOUT: 'RPC timeout',
  SEND_FAILED: 'RPC send failed',
  NO_PENDING: 'No pending request for correlation ID',
  RESPONSE_RECEIVED: 'RPC response received',
  REQUEST_CANCELLED: 'RPC request cancelled',
  SHUTTING_DOWN: 'Shutting down RPC client',
});

const RPC_ERROR_MSG = Object.freeze({
  NO_MESSAGE_GROUP: 'RPCClient: No message group service configured',
  timeout: (timeoutMs) => `RPC timeout after ${timeoutMs}ms`,
  cancelled: (reason) => `RPC cancelled: ${reason}`,
  SHUTDOWN: 'RPC client shutdown',
});

const RPC_DEFAULT = Object.freeze({
  TIMEOUT_MS: TRANSPORT_DEFAULT.RPC_TIMEOUT_MS,
  CANCEL_REASON: 'Cancelled',
});

const TRANSPORT_TYPEOF = Object.freeze({
  FUNCTION: TYPEOF.FUNCTION,
  OBJECT: TYPEOF.OBJECT,
  STRING: TYPEOF.STRING,
});

const TRANSPORT_NUM = Object.freeze({
  ZERO: 0,
  ONE: 1,
  TWO: 2,
  THREE: NUM.THREE,
  FOUR: NUM.FOUR,
  FIVE: NUM.FIVE,
  SIX: NUM.SIX,
  EIGHT: NUM.EIGHT,
});

const TRANSPORT_METRIC = Object.freeze({
  DELIVER_SUCCESS_SAMPLE_EVERY: NUM.TWO_HUNDRED_FIFTY_SIX,
  DELIVER_FAULT_SAMPLE_EVERY: NUM.TWO_HUNDRED_FIFTY_SIX,
  DELIVER_SLOW_THRESHOLD_MS: 25,
  DELIVER_QUEUE_BACKPRESSURE_THRESHOLD: NUM.THIRTY,
  DELIVER_QUEUE_CHANGE_THRESHOLD: NUM.SIXTEEN,
});

const TRANSPORT_METRIC_TRIGGER = Object.freeze({
  SAMPLE: 'sample',
  SLOW: 'slow',
  BACKPRESSURE: 'backpressure',
  QUEUE_DRAINED: 'queue_drained',
  FAULT: 'fault',
});

export {
  BULK_CHANNEL_EMPTY_STATS,
  BULK_TRANSFER_CHANNEL_DEFAULT,
  CONNECTION_STATE,
  CONSENSUS_RECEIPT_REFUSAL,
  CONSENSUS_SEND_REFUSAL,
  OUTBOUND_DELIVERY_PRIORITY,
  ROUTER_IDENTIFY_CHANNEL,
  ROUTER_MESSAGE_TYPE,
  ROUTER_VALID_ENTITY_TYPES,
  ROUTER_EXPECTED_ENTITY_TYPES,
  ROUTER_ADDRESS,
  ROUTER_LOG_MSG,
  ROUTER_ERROR_MSG,
  SERVICE_RESPONSE_WRITER_RESET_REASON,
  TRANSPORT_CONFIG_KEY,
  TRANSPORT_DEFAULT,
  TRANSPORT_EVENT,
  TRANSPORT_FORMAT,
  TRANSPORT_METRIC,
  TRANSPORT_METRIC_TRIGGER,
  TRANSPORT_ERROR_MSG,
  TRANSPORT_NUM,
  TRANSPORT_SUBSYSTEM,
  TRANSPORT_TYPEOF,
  WIRE_SAFE_RESULT_MAX_BYTES,
  RPC_DEFAULT,
  RPC_LOG_MSG,
  RPC_ERROR_MSG,
  normalizeToWebSocketAddress,
};
