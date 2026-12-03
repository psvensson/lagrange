import {NUM, SERVICE_READ_LOCALITY} from '../constants/index.js';

// Synchronous physical-owner observation of one exact retained creation.
const WASM_CREATION_CURRENT = Object.freeze({
  CURRENT: 'CURRENT', ABSENT: 'ABSENT', DIFFERENT: 'DIFFERENT', UNAVAILABLE: 'UNAVAILABLE',
});
// Physical finality does not discharge the original creation journal.
const WASM_CREATION_RETIREMENT_FINALITY = Object.freeze({
  FINAL: 'FINAL', UNRESOLVED: 'UNRESOLVED',
});

const WASM_SERVICE_SUBSYSTEM = Object.freeze({
  REPLICA: 'wasm-service-replica',
  EXECUTOR: 'wasm-service-executor',
  MODULE_MIRROR: 'wasm-service-module-mirror',
  PORT_ALLOCATOR: 'wasm-service-port-allocator',
  TIMER_MANAGER: 'wasm-service-timer-manager',
  SAFETY_INTERVAL: 'wasm-service-safety-interval',
  KV_STORE: 'wasm-service-kv-store',
  VALIDATOR: 'wasm-service-validator',
  LIFECYCLE: 'wasm-service-lifecycle',
  ENDPOINT_BUILDER: 'wasm-service-endpoint-builder',
});

const READ_CONSISTENCY_MODE = Object.freeze({
  LEADER_ONLY: 'leader_only',
  STRONG: 'strong',
  EVENTUAL: 'eventual',
});

const WRITE_CONSISTENCY_MODE = Object.freeze({
  STRONG: 'strong',
  ASYNC: 'async',
});

const TIMER_STATUS = Object.freeze({
  ACTIVE: 'active',
  FIRED: 'fired',
  CANCELLED: 'cancelled',
});

const RESERVED_KV_PREFIX = Object.freeze({
  TIMERS: '_timers/',
});

const DEFAULT_SAFETY_INTERVAL_MS = 500;

const DEFAULT_RESOURCE_BUDGET = Object.freeze({
  CPU_TIME_LIMIT_MS: 5000,
  MEMORY_LIMIT_BYTES: 67108864,
  SESSION_SIZE_LIMIT_BYTES: NUM.BYTES_PER_MIB,
  SERVICE_SIZE_LIMIT_BYTES: 104857600,
});

const WASM_SERVICE_ERROR_MSG = Object.freeze({
  HANDLER_FUNCTION_NOT_FOUND: 'Handler function not found in code table',
  HANDLER_LOOKUP_UNAVAILABLE:
    'Handler function lookup unavailable from code table',
  ODD_REPLICA_COUNT_REQUIRED:
    'Replica count must be an odd number >= 3',
  INVALID_CONSISTENCY_MODE: 'Invalid consistency mode',
  CPU_TIME_LIMIT_EXCEEDED: 'CPU time limit exceeded',
  MEMORY_LIMIT_EXCEEDED: 'Memory limit exceeded',
  SESSION_SIZE_LIMIT_EXCEEDED: 'Session context size limit exceeded',
  SERVICE_SIZE_LIMIT_EXCEEDED: 'Service total context size limit exceeded',
  SERVICE_NOT_READY: 'WASM service group is not ready',
  MISSING_DB_PATH: 'WASM service replica requires its durable database path',
  IN_MEMORY_DB_PATH_REFUSED:
    'WASM service replica refuses an in-memory consensus database',
  PEER_UNPLACED: 'WASM service peer has no services row placement',
  PROPOSAL_REFUSED: 'WASM service proposal refused by its consensus port',
  UNKNOWN_COMMITTED_COMMAND: 'WASM service committed an unknown command type',
  REPLICA_ID_REQUIRED: 'WASM service replica requires its replicaId',
  REPLICA_SET_REQUIRED:
    'WASM service replica requires its explicit founding replica set',
  REPLICA_SET_INVALID:
    'WASM service founding replica set must hold distinct replica ids',
  REPLICA_NOT_IN_SET:
    'WASM service replica is not a member of its founding replica set',
  PORT_ALLOCATOR_UNAVAILABLE:
    'WASM service port allocator has no owner on this node',
  MODULE_NOT_AVAILABLE: 'WASM module not available on any node',
  RUN_EXPORT_NOT_FOUND:
    'run_export function not found in module exports',
  RUN_EXPORT_NOT_CALLABLE:
    'run_export must be a callable function',
  HANDLER_INVOCATION_FAILED: 'Handler invocation failed',
  RUN_EXPORT_SIGNATURE_MISMATCH:
    'run_export signature does not match required runtime' +
    ' contract (2-3 params)',
  PORT_EXHAUSTED: 'No ports available for allocation',
  COMMAND_TYPE_REFUSED: 'WASM service command type refused',
  REPLICA_RETIRED:
    'WASM service replica instance is shut down or shutting down; ' +
    'a successor is a new replica',
  REPLICA_LIVE:
    'WASM service replica is live for this service; stop it before ' +
    'creating its successor',
  STOPPED_DURING_START:
    'WASM service replica was stopped while it was starting',
});

// The lifecycle of one WasmServiceReplica instance (R07). An instance is
// single-use: shutdown is its end, and a successor is a new instance, as for
// partition and message-group replicas.
const WASM_SERVICE_REPLICA_STATE = Object.freeze({
  CREATED: 'created',
  STARTING: 'starting',
  READY: 'ready',
  STOPPING: 'stopping',
  CLEANUP_REQUIRED: 'cleanup-required',
  STOPPED: 'stopped',
});

// Typed refusals of the replica lifecycle.
const WASM_SERVICE_LIFECYCLE_REFUSAL = Object.freeze({
  // initialize/start of an instance whose shutdown has begun.
  REPLICA_RETIRED: 'wasm_service_replica_retired',
  // A replica is created over a starting or ready one for the same service.
  REPLICA_LIVE: 'wasm_service_replica_live',
  // The replica's stop began while its start awaited its initialization.
  STOPPED_DURING_START: 'wasm_service_replica_stopped_during_start',
  // The metadata grant answered PUBLISHED but the receiver-local record could
  // not durably record it: serving stays closed, the grant stays counted.
  LOCAL_GRANT_NOT_RECORDED: 'wasm_service_local_grant_not_recorded',
  // The local grant is durable but the leader effects could not be applied.
  SERVING_ENABLE_FAILED: 'wasm_service_serving_enable_failed',
  // The receiver-local record is RETIRED: the file never reopens.
  CREATION_RETIRED: 'wasm_service_creation_retired',
  // A retirement whose replica still holds open handles after a failed
  // shutdown: no tombstone can be trusted, so no metadata CLOSED follows.
  RETIREMENT_BLOCKED_CLEANUP_REQUIRED: 'wasm_service_retirement_blocked_cleanup_required',
});

// The intent a replica shutdown carries, captured synchronously at its
// STOPPING fence: an orderly stop (node teardown, plain stop) never retires
// the resource; only a retirement writes the receiver-local tombstone.
const WASM_SERVICE_SHUTDOWN_INTENT = Object.freeze({
  ORDERLY_STOP: 'orderly_stop',
  RETIRE_RESOURCE: 'retire_resource',
});

// The named no-failure state of a replica's startup/activity failure custody
// (R07): a failure slot holds this, never a raw null.
const WASM_SERVICE_NO_FAILURE = Object.freeze({failure: 'none'});

// The committed command vocabulary of a WASM service group's consensus log
// (design R4): the only types its committed apply dispatches.
const WASM_SERVICE_COMMAND_TYPE = Object.freeze({
  KV_SET: 'kv_set',
  KV_DELETE: 'kv_delete',
  KV_DELETE_SESSION: 'kv_delete_session',
  TIMER_STATE: 'timer_state',
});

const WASM_SERVICE_COMMAND_REFUSAL = Object.freeze({
  UNKNOWN_TYPE: 'wasm_service_command_type_unknown',
});

// Typed refusals of a replica's founding identity: its explicit replica set
// is the group's founding voters and is never inferred from one replica.
const WASM_SERVICE_FOUNDING_REFUSAL = Object.freeze({
  REPLICA_SET_REQUIRED: 'wasm_service_replica_set_required',
  REPLICA_SET_INVALID: 'wasm_service_replica_set_invalid',
  REPLICA_NOT_IN_SET: 'wasm_service_replica_not_in_set',
});

const WASM_SERVICE_LOG_MSG = Object.freeze({
  REPLICA_CREATED: 'WASM service replica created',
  REPLICA_STARTED: 'WASM service replica started',
  REPLICA_STOPPED: 'WASM service replica stopped',
  CREATION_PUBLISHED: 'WASM creation resource granted and serving locally',
  CREATION_RETIRED: 'WASM creation resource retired locally',
  CREATION_WAKE_UNDELIVERED: 'WASM creation wake not delivered to its consumer',
  CREATION_WAKE_REJECTED: 'WASM creation wake consumer rejected the wake',
  BECAME_LEADER: 'WASM service replica became leader',
  LOST_LEADERSHIP: 'WASM service replica lost leadership',
  TIMER_CREATED: 'Timer created',
  TIMER_CANCELLED: 'Timer cancelled',
  TIMER_FIRED: 'Timer fired',
  TIMER_RECONSTRUCTED: 'Active timers reconstructed on leader election',
  TIMER_SKIPPED_NON_ACTIVE: 'Skipped non-active timer during reconstruction',
  SAFETY_INTERVAL_BROADCAST: 'Safety interval state broadcast',
  SAFETY_INTERVAL_UPDATED: 'Safety interval leader state updated',
  READ_FORWARDED_TO_LEADER: 'Read forwarded to leader',
  READ_SERVED_LOCALLY: 'Read served from local replica',
  KV_WRITE_APPLIED: 'KV store write applied',
  KV_DELETE_APPLIED: 'KV store delete applied',
  SESSION_DELETED: 'Session context deleted',
  MODULE_PULLED: 'WASM module pulled from peer',
  MODULE_CACHED: 'WASM module cached locally',
  MODULE_VERSION_UPDATED: 'WASM module version updated',
  PORT_ALLOCATED: 'Communication port allocated',
  PORT_RELEASED: 'Communication port released',
  ENDPOINT_REGISTERED: 'Service endpoint registered',
  ENDPOINT_REMOVED: 'Service endpoint removed',
  HANDLER_EXECUTED: 'Handler function executed',
  HANDLER_EXECUTION_FAILED: 'Handler function execution failed',
  DEFINITION_VALIDATED: 'Service definition validated',
  DEFINITION_REJECTED: 'Service definition rejected',
  ENTRY_COMMITTED: 'Raft entry committed and applied',
  WRITE_REJECTED_SIZE_LIMIT: 'Write rejected due to size limit',
  ASYNC_PROPOSAL_FAILED: 'Async WASM service write proposal failed',
  PERSIST_ROLE_FAILED: 'Failed to persist WASM service replica role',
  PERSIST_LEADER_FAILED: 'Failed to persist WASM service leader node',
});

// A committed value crosses the consensus log as base64 text: the proposal
// codec is JSON, which a Buffer does not survive.
const WASM_SERVICE_VALUE_ENCODING = Object.freeze({
  BASE64: 'base64',
});

const WASM_SERVICE_EXECUTOR_TYPE = 'wasm_service';

const SQL_ENGINE_PROFILE = Object.freeze({
  SUBSYSTEM: 'sql-engine-profile',
  DEFAULT_READ_CONSISTENCY: 'leader_only',
  DEFAULT_WRITE_CONSISTENCY: 'strong',
});

const WASM_SERVICE_PROTOCOL = Object.freeze({
  WEBSOCKET: 'websocket',
  POSTGRESQL: 'postgresql',
});

const WASM_SERVICE_HEALTH_STATUS = Object.freeze({
  HEALTHY: 'healthy',
  UNHEALTHY: 'unhealthy',
});

const WASM_SERVICE_DEFINITION_STATUS = Object.freeze({
  ACTIVE: 'active',
  INACTIVE: 'inactive',
});

const DEFAULT_PORT_RANGE_START = 30000;
const DEFAULT_PORT_RANGE_END = 39999;

const WASM_SERVICE_DEFAULT = Object.freeze({
  REPLICA_COUNT: NUM.THREE,
  SAFETY_INTERVAL_MS: DEFAULT_SAFETY_INTERVAL_MS,
  READ_CONSISTENCY: READ_CONSISTENCY_MODE.STRONG,
  WRITE_CONSISTENCY: WRITE_CONSISTENCY_MODE.STRONG,
  READ_LOCALITY: SERVICE_READ_LOCALITY.ANY,
  PROTOCOL: WASM_SERVICE_PROTOCOL.WEBSOCKET,
  PORT_RANGE_START: DEFAULT_PORT_RANGE_START,
  PORT_RANGE_END: DEFAULT_PORT_RANGE_END,
});

export {
  WASM_CREATION_CURRENT,
  WASM_CREATION_RETIREMENT_FINALITY,
  WASM_SERVICE_SUBSYSTEM,
  READ_CONSISTENCY_MODE,
  WRITE_CONSISTENCY_MODE,
  TIMER_STATUS,
  RESERVED_KV_PREFIX,
  DEFAULT_SAFETY_INTERVAL_MS,
  DEFAULT_RESOURCE_BUDGET,
  WASM_SERVICE_ERROR_MSG,
  WASM_SERVICE_COMMAND_TYPE,
  WASM_SERVICE_COMMAND_REFUSAL,
  WASM_SERVICE_FOUNDING_REFUSAL,
  WASM_SERVICE_LIFECYCLE_REFUSAL,
  WASM_SERVICE_NO_FAILURE,
  WASM_SERVICE_SHUTDOWN_INTENT,
  WASM_SERVICE_LOG_MSG,
  WASM_SERVICE_REPLICA_STATE,
  WASM_SERVICE_VALUE_ENCODING,
  WASM_SERVICE_EXECUTOR_TYPE,
  SQL_ENGINE_PROFILE,
  WASM_SERVICE_PROTOCOL,
  WASM_SERVICE_HEALTH_STATUS,
  WASM_SERVICE_DEFINITION_STATUS,
  WASM_SERVICE_DEFAULT,
};
