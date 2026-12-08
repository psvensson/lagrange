import {CONFIG_KEY} from '../config/config-constants.js';
import {NUM, TIME_MS, TABLES} from '../constants/index.js';

const QUERY_SUBSYSTEM = Object.freeze({
  SQL_QUERY_ENGINE: 'sql-query-engine',
  QUERY_EXECUTOR: 'query-executor',
  PARALLEL_QUERY_COORDINATOR: 'parallel-query-coordinator',
  STRAGGLER_DETECTOR: 'straggler-detector',
  SPECULATIVE_EXECUTOR: 'speculative-executor',
  PARTITION_RESOLVER: 'partition-resolver',
  TABLE_CREATION_SERVICE: 'table-creation-service',
});

const QUERY_STATUS = Object.freeze({
  PENDING: 'pending',
  RUNNING: 'running',
  COMPLETED: 'completed',
  FAILED: 'failed',
  TIMEOUT: 'timeout',
});

const QUERY_AST_TYPE = Object.freeze({
  SELECT: 'SELECT',
  INSERT: 'INSERT',
  UPDATE: 'UPDATE',
  DELETE: 'DELETE',
  TRUNCATE: 'TRUNCATE',
  CREATE_TABLE: 'CREATE_TABLE',
  ALTER_TABLE: 'ALTER_TABLE',
  CREATE_INDEX: 'CREATE_INDEX',
  DROP_INDEX: 'DROP_INDEX',
  BEGIN_TRANSACTION: 'BEGIN_TRANSACTION',
  COMMIT: 'COMMIT',
  ROLLBACK: 'ROLLBACK',
});

const QUERY_OPERATION = Object.freeze({
  INSERT: 'INSERT',
  UPDATE: 'UPDATE',
  DELETE: 'DELETE',
  TRUNCATE: 'TRUNCATE',
  CREATE_TABLE: 'CREATE_TABLE',
  ALTER_TABLE: 'ALTER_TABLE',
  CREATE_INDEX: 'CREATE_INDEX',
  DROP_INDEX: 'DROP_INDEX',
  BEGIN_TRANSACTION: 'BEGIN_TRANSACTION',
  COMMIT: 'COMMIT',
  ROLLBACK: 'ROLLBACK',
  PREPARE: 'PREPARE',
  TRANSACTION: 'TRANSACTION',
  TRANSACTION_OUTCOME: 'TRANSACTION_OUTCOME',
  BEGIN: 'BEGIN',
  EXPLAIN_DISTRIBUTED: 'EXPLAIN_DISTRIBUTED',
});

const QUERY_ERROR_CODE = Object.freeze({
  TABLE_NOT_FOUND: 'TABLE_NOT_FOUND',
  PARTITION_NOT_FOUND: 'PARTITION_NOT_FOUND',
  TRANSACTION_ACTIVE: 'TRANSACTION_ACTIVE',
  NO_TRANSACTION: 'NO_TRANSACTION',
  COMMIT_FAILED: 'COMMIT_FAILED',
  ROLLBACK_FAILED: 'ROLLBACK_FAILED',
  TRANSACTION_PARTICIPANTS_FROZEN: 'TRANSACTION_PARTICIPANTS_FROZEN',
  TRANSACTION_RECOVERY_INCOMPLETE: 'TRANSACTION_RECOVERY_INCOMPLETE',
  TRANSACTION_STATE_PERSIST_FAILED: 'TRANSACTION_STATE_PERSIST_FAILED',
  // An engine that cannot persist transaction state refuses an explicit
  // BEGIN and a multi-partition statement before any participant work
  // (TX1 seam S4b); DIRECT_AUTOCOMMIT statements never reach the
  // coordinator.
  TRANSACTION_STATE_PERSISTENCE_UNAVAILABLE:
    'TRANSACTION_STATE_PERSISTENCE_UNAVAILABLE',
  // The insert-once decision of a transaction is already recorded (TX1 seam
  // C): the writer that finds it reads the recorded decision and follows it.
  TRANSACTION_DECISION_RECORDED: 'TRANSACTION_DECISION_RECORDED',
  // Neither this coordinator's decision nor the one recorded first could be
  // established: nothing was fanned out, and recovery resolves it.
  TRANSACTION_DECISION_IN_DOUBT: 'TRANSACTION_DECISION_IN_DOUBT',
  // A participant refused the PREPARE durably because a committed write
  // applied on its partition between the transaction's BEGIN and its PREPARE
  // (TX1 design 3.2, limit L5): the transaction rolled back.
  TRANSACTION_CONFLICT: 'TRANSACTION_CONFLICT',
  WRITE_CONFLICT: 'WRITE_CONFLICT',
  // A ROLLBACK asked of a transaction whose COMMIT is already decided: the
  // decision stands and recovery completes it.
  TRANSACTION_COMMIT_DECIDED: 'TRANSACTION_COMMIT_DECIDED',
  PRIMARY_KEY_REQUIRED: 'PRIMARY_KEY_REQUIRED',
  TABLE_EXISTS: 'TABLE_EXISTS',
  SYSTEM_TABLE_NAME_RESERVED: 'SYSTEM_TABLE_NAME_RESERVED',
  TABLE_PARTITION_PROVISIONING_RETRYABLE:
    'TABLE_PARTITION_PROVISIONING_RETRYABLE',
  PROVISIONING_UNAVAILABLE: 'PROVISIONING_UNAVAILABLE',
  ROUTING_METADATA_UNAVAILABLE: 'ROUTING_METADATA_UNAVAILABLE',
  DISTRIBUTED_PARTICIPANT_FAILURE: 'DISTRIBUTED_PARTICIPANT_FAILURE',
  RUNTIME_ACCESS_DENIED: 'RUNTIME_ACCESS_DENIED',
  // A client-originated INSERT/UPDATE/DELETE on a system table (or a client
  // write whose target cannot be resolved): system tables are written only
  // by their owners. Nothing executes.
  SYSTEM_TABLE_WRITE_REFUSED: 'SYSTEM_TABLE_WRITE_REFUSED',
  SYNTAX_ERROR: 'SYNTAX_ERROR',
  // A query text holding more than one statement is refused whole (nothing
  // executes); an empty query text (only whitespace, `;` or comments) holds
  // no statement at all.
  MULTIPLE_STATEMENTS_UNSUPPORTED: 'MULTIPLE_STATEMENTS_UNSUPPORTED',
  EMPTY_STATEMENT: 'EMPTY_STATEMENT',
  // A statement form the engine cannot execute as written (INSERT ...
  // SELECT, RETURNING): refused, never run as a different statement.
  UNSUPPORTED_SQL_FEATURE: 'UNSUPPORTED_SQL_FEATURE',
  // A text that begins with a transaction keyword and is not one whole
  // transaction-control statement (`BEGIN\nINSERT ...`): nothing executes.
  TRANSACTION_CONTROL_SYNTAX_ERROR: 'TRANSACTION_CONTROL_SYNTAX_ERROR',
  TIMEOUT: 'TIMEOUT',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  // Write-path epoch fencing: the routed write carried an
  // expectedPartitionVersion that mismatches the locally authoritative
  // partition epoch (a withdrawn/superseded epoch must never accept
  // writes).
  STALE_PARTITION_EPOCH: 'STALE_PARTITION_EPOCH',
  // Write-path global-index catalog fencing: the routed write carried an
  // expectedActiveGlobalIndexSignature that mismatches the partition's local
  // TABLES.INDICES catalog (or the local catalog cache is unavailable).
  STALE_INDEX_CATALOG: 'STALE_INDEX_CATALOG',
  // Pre-cutover descriptor-epoch evidence gap: the write defers until
  // the evidence hydrates instead of failing open.
  PARTITION_EPOCH_EVIDENCE_DEFERRED: 'PARTITION_EPOCH_EVIDENCE_DEFERRED',
  LOCK_NOT_AVAILABLE: 'LOCK_NOT_AVAILABLE',
  TOPOLOGY_TRANSITION_ACTIVE: 'TOPOLOGY_TRANSITION_ACTIVE',
  QUERY_RESULT_ROWS_EXCEEDED: 'QUERY_RESULT_ROWS_EXCEEDED',
  QUERY_RESULT_SIZE_EXCEEDED: 'QUERY_RESULT_SIZE_EXCEEDED',
  QUERY_EXECUTION_DEADLINE_EXCEEDED: 'QUERY_EXECUTION_DEADLINE_EXCEEDED',
  QUERY_MERGE_MEMORY_EXHAUSTED: 'QUERY_MERGE_MEMORY_EXHAUSTED',
  QUERY_MERGE_INPUT_ROWS_EXCEEDED: 'QUERY_MERGE_INPUT_ROWS_EXCEEDED',
  QUERY_MERGE_PARTIAL_OVERFLOW: 'QUERY_MERGE_PARTIAL_OVERFLOW',
  QUERY_ENGINE_MISMATCH: 'QUERY_ENGINE_MISMATCH',
  INTEGER_PRECISION_UNREPRESENTABLE: 'INTEGER_PRECISION_UNREPRESENTABLE',
  FORMATION_PENDING: 'FORMATION_PENDING',
});

const QUERY_ERROR_MSG = Object.freeze({
  FORMATION_PENDING:
    'Cluster formation is not yet FORMED; user DDL and data writes are refused until the declared host target latches',
  SYSTEM_TABLE_NAME_RESERVED:
    'System table names are reserved for their bootstrap owners',
  SYSTEM_TABLE_WRITE_REFUSED:
    'System tables are written only by their owners; ' +
    'client SQL may not insert, update or delete them',
  UNSUPPORTED_STATEMENT_PREFIX: 'Unsupported statement type: ',
  MULTIPLE_STATEMENTS_UNSUPPORTED:
    'multiple statements in one query are not supported; ' +
    'send them separately',
  TABLE_NOT_FOUND_PREFIX: 'Table not found: ',
  QUERY_TIMEOUT: 'Query timeout',
  QUERY_TIMED_OUT: 'Query timed out',
  QUERY_EXECUTION_FAILED: 'Query execution failed without a reported error',
  MESSAGE_ROUTER_UNAVAILABLE: 'Message router not available',
  PARTITION_SERVICE_NOT_FOUND: 'Partition service not found',
  QUERY_ROUTING_FAILED: 'Query routing failed',
  SYSTEM_CACHE_NOT_AVAILABLE: 'System cache not available for table',
  SYSTEM_CACHE_UNSUPPORTED: 'System cache does not support filter or getAll',
  NO_ACTIVE_SERVICE_FOR_PARTITION: 'No active service found for partition',
  TRANSACTION_ACTIVE: 'Transaction already active for this session',
  WRITE_CONFLICT: 'Write conflict detected',
  NO_TRANSACTION_COMMIT: 'No active transaction to commit',
  NO_TRANSACTION_ROLLBACK: 'No active transaction to rollback',
  NO_ACTIVE_TRANSACTION: 'No active transaction',
  EXPECTED_TRANSACTION_NOT_HELD_PREFIX: 'transaction ',
  EXPECTED_TRANSACTION_NOT_HELD_SUFFIX:
    ' is no longer active on the server (it was rolled back, e.g. its ' +
    'transaction budget expired); the statement was not executed',
  INSERT_SELECT_UNSUPPORTED: 'INSERT ... SELECT is not supported',
  RETURNING_UNSUPPORTED: 'RETURNING is not supported',
  NON_LITERAL_DEFAULT_UNSUPPORTED:
    'Non-literal or nondeterministic column DEFAULT expressions are not ' +
    'supported in replicated schema definitions; use a constant literal DEFAULT',
  ON_CONFLICT_DO_UPDATE_UNSUPPORTED:
    'INSERT ... ON CONFLICT DO UPDATE is not supported; use ON CONFLICT DO NOTHING or a separate UPDATE',
  TRANSACTION_MODE_UNSUPPORTED_PREFIX: 'transaction mode ',
  TRANSACTION_MODE_UNSUPPORTED_SUFFIX:
    ' is not supported (the engine does not provide or enforce it; only ' +
    'READ WRITE is accepted); nothing was executed',
  TRANSACTION_CONTROL_SYNTAX_ERROR:
    'syntax error: a transaction-control statement must be the whole ' +
    'statement (BEGIN | START TRANSACTION [READ WRITE], COMMIT | END | ' +
    'ROLLBACK | ABORT [WORK | TRANSACTION]); nothing was executed',
  TRANSACTION_PARTICIPANTS_FROZEN:
    'Transaction participant set is frozen',
  TRANSACTION_RECOVERY_INCOMPLETE:
    'Transaction recovery state is incomplete or incompatible',
  TRANSACTION_STATE_PERSIST_FAILED:
    'Distributed transaction state persistence failed',
  TRANSACTION_STATE_PERSISTENCE_UNAVAILABLE:
    'Distributed transaction state cannot be persisted by this engine; ' +
    'the transaction was not started',
  TRANSACTION_DECISION_RECORDED:
    'Distributed transaction decision is already recorded',
  TRANSACTION_DECISION_IN_DOUBT:
    'Distributed transaction decision could not be established; its ' +
    'outcome is decided by recovery',
  TRANSACTION_CONFLICT:
    'Transaction conflict: a committed write applied on a participant ' +
    'partition after the transaction began; the transaction rolled back',
  TRANSACTION_COMMIT_DECIDED:
    'Transaction COMMIT is already decided; it cannot be rolled back',
  PARTICIPANT_ANSWER_UNTYPED:
    'Participant answered without the typed outcome the transaction ' +
    'protocol requires',
  COMMIT_FAILED: 'Commit failed',
  ROLLBACK_FAILED: 'Rollback failed',
  PREPARE_FAILED: 'Prepare failed',
  BEGIN_FAILED: 'Failed to begin transaction',
  QUERY_TIMEOUT_AFTER_PREFIX: 'Query timeout after ',
  QUERY_TIMEOUT_AFTER_SUFFIX: 'ms',
  PARTITION_NOT_FOUND: 'Partition not found',
  SERVICE_EXECUTE_UNSUPPORTED: 'Service does not support executeQuery',
  MAX_CONNECTIONS_PREFIX: 'Query would exceed max concurrent connections: ',
  RESULT_BUFFER_LIMIT_PREFIX: 'Result buffer exceeds limit: ',
  PRIMARY_KEY_REQUIRED: 'An INSERT row must carry its primary key to route to one partition',
  PRIMARY_KEY_REQUIRED_PREFIX: 'Table \'',
  PRIMARY_KEY_REQUIRED_SUFFIX: '\' must have a PRIMARY KEY defined',
  PRIMARY_KEY_REQUIRED_DETAIL:
    'User tables require a PRIMARY KEY for partition key derivation.',
  TABLE_EXISTS_PREFIX: 'Table \'',
  TABLE_EXISTS_SUFFIX: '\' already exists',
  DISTRIBUTED_PARTICIPANT_FAILURE:
    'Distributed operation failed due to participant failures',
  RUNTIME_ACCESS_DENIED:
    'Runtime service table access is not authorized',
  EXPLAIN_DISTRIBUTED_REQUIRES_STATEMENT:
    'EXPLAIN DISTRIBUTED requires a SQL statement',
  MIGRATION_PIPELINE_UNAVAILABLE:
    'ALTER TABLE requires a configured migration pipeline',
  TABLE_PARTITION_PROVISION_COORDINATOR_REQUIRED:
    'Table partition provisioning requires a rebalance coordinator',
  TABLE_PARTITION_PROVISION_PARTITION_ID_REQUIRED:
    'Table partition provisioning requires partitionId',
  TABLE_PARTITION_METADATA_TIMEOUT_PREFIX:
    'Timed out waiting for table partition metadata for partition ',
  TABLE_PARTITION_SERVICE_METADATA_TIMEOUT_PREFIX:
    'Timed out waiting for partition service metadata for replica ',
  TABLE_PARTITION_ROUTING_TIMEOUT_PREFIX:
    'Timed out waiting for routable partition service for partition ',
  TABLE_PARTITION_LEADER_TIMEOUT_PREFIX:
    'Timed out waiting for partition leader service for partition ',
  TABLE_PARTITION_PROVISION_DEADLINE_EXHAUSTED:
    'Table partition provisioning deadline exhausted before target admission',
  TABLE_PARTITION_PROVISION_INSUFFICIENT_TARGETS_PREFIX:
    'Unable to satisfy minimum routable provisioning cohort for partition ',
  TABLE_PARTITION_PROVISION_DISPATCH_FAILED:
    'Failed to dispatch initial table partition replica creation',
  TABLE_PARTITION_PROVISION_ABORTED_PRE_DISPATCH:
    'Aborted provisional replica operations before initial partition dispatch',
  MISSING_JOIN_PLAN:
    'Missing canonical join partition plan',
  TABLE_SPLIT_ALREADY_IN_PROGRESS:
    'Table already has a partition split transition in progress',
  TABLE_SPLIT_OVERLAPPING_TRANSITION_SUFFIX:
    ': key range overlaps a persisted in-flight transition',
  TABLE_SPLIT_PRIMARY_KEY_REQUIRED:
    'Partition split orchestration requires a single-column partition key',
  TABLE_SPLIT_REPLICATION_POLICY_UNDECLARED:
    'Managed partition split requires a declared replication policy on the ' +
    'source partition row',
  TABLE_SPLIT_PARTITION_NOT_FOUND:
    'Partition split source partition metadata not found',
  TABLE_SPLIT_SYSTEM_PARTITION:
    'Managed partition split refused for system-table partition',
  TABLE_SPLIT_TABLE_NOT_FOUND:
    'Partition split table metadata not found',
  TABLE_SPLIT_LEADER_REQUIRED:
    'Managed partition split must be initiated by the source partition leader',
  TABLE_SPLIT_TRANSACTION_COORDINATOR_REQUIRED:
    'Managed partition split requires DistributedTransactionCoordinator for atomic partition metadata insertion',
  TABLE_SPLIT_START_FAILED:
    'Failed to start partition split replication on source partition',
  TABLE_SPLIT_INVALID_PHASE_TRANSITION:
    'Invalid split phase transition: phase not in owner-managed set',
  TABLE_SPLIT_WORKFLOW_NOT_FOUND:
    'Split workflow not found for phase advancement',
  TABLE_SPLIT_TRANSITION_PERSIST_UNAVAILABLE:
    'Split transition persistence unavailable: durable control-plane ' +
    'write path not ready',
  TABLE_SPLIT_EPOCH_PERSIST_EFFECT_FAILED:
    'Split epoch-changing tables update did not take effect: durable ' +
    'control-plane write path not ready',
});

const QUERY_LOG_MSG = Object.freeze({
  EXECUTING_DISTRIBUTED_SELECT: 'Executing distributed SELECT',
  EXECUTING_CROSS_PARTITION_JOIN: 'Executing cross-partition JOIN',
  EXECUTING_SQL_QUERY: 'Executing SQL query',
  QUERY_ADMISSION_DEFERRED: 'Query admission deferred',
  QUERY_ADMISSION_REJECTED: 'Query admission rejected',
  QUERY_EXECUTION_FAILED: 'Query execution failed',
  DISTRIBUTED_WRITE_PARTICIPANT_FAILURES:
    'Distributed write failed due to participant failures',
  RESOLVED_PARTITIONS_SELECT: 'Resolved partitions for SELECT',
  ROUTING_INSERT: 'Routing INSERT to partitions',
  ROUTING_UPDATE: 'Routing UPDATE to partitions',
  ROUTING_DELETE: 'Routing DELETE to partitions',
  STATEMENT_CONFLICT_RETRY:
    'Statement-autocommit attempt retried after a definitive participant ' +
    'conflict',
  STATEMENT_CONFLICT_RETRY_STOPPED:
    'Statement-autocommit conflict answered: its retry bound is spent',
  BEGIN_TRANSACTION: 'BEGIN TRANSACTION',
  COMMIT: 'COMMIT',
  ROLLBACK: 'ROLLBACK',
  ROUTING_QUERY_TO_PARTITION: 'Routing query to partition service',
  MESSAGE_ROUTER_UNAVAILABLE: 'Message router not available',
  NO_SERVICE_FOR_PARTITION: 'No service found for partition',
  QUERY_ROUTING_FAILED: 'Query routing failed',
  NO_HANDLER_FOR_PARTITION: 'No handler registered for partition service',
  READ_CANDIDATE_TRANSIENT_FAILURE:
    'Read candidate failed with transient error, trying next',
  SYSTEM_CACHE_FILTER_UNSUPPORTED: 'System cache does not support filter',
  NO_ACTIVE_SERVICE_FOR_PARTITION: 'No active service found for partition',
  PARTITION_ROUTING_CANDIDATES_FILTERED:
    'Partition routing candidates filtered by readiness',
  NO_LEADER_SERVICE_FOR_PARTITION: 'No leader service found for partition',
  CANONICAL_LEADER_METADATA_MISSING_FOR_PARTITION:
    'Canonical partition leader metadata missing',
  CANONICAL_LEADER_SERVICE_MISSING_FOR_PARTITION:
    'Canonical partition leader service missing',
  NO_PARTITIONS_FOR_TABLE: 'No partitions available for table',
  NO_KEY_CONDITIONS: 'No key conditions, using scatter-gather',
  RESOLVED_PARTITIONS: 'Resolved partitions for query',
  NO_PARTITION_FOR_KEY: 'No partition found for key',
  PARALLEL_QUERY_START: 'Starting parallel query execution',
  PARALLEL_QUERY_FAILED: 'Parallel query execution failed',
  STRAGGLER_DETECTED: 'Slow partition detected (straggler)',
  NO_ALTERNATIVE_REPLICAS: 'No alternative replicas for speculative execution',
  SPECULATIVE_EXEC_START: 'Starting speculative execution for straggler',
  SPECULATIVE_EXEC_FAILED: 'Speculative execution failed',
  HEDGE_LOSER_RESULT_DISCARDED:
    'Hedged partition attempt lost the race; result discarded',
  HEDGE_PRIMARY_ATTEMPT_REJECTED:
    'Primary partition attempt rejected unexpectedly during hedged fan-out',
  TABLE_CREATE_START: 'Creating table',
  TABLE_EXISTS_SKIP: 'Table already exists, skipping creation',
  TABLE_CREATED_SUCCESS: 'Table created successfully',
  TABLE_PARTITION_PROVISION_START: 'Provisioning initial table partition replica',
  TABLE_PARTITION_PROVISION_SUCCESS: 'Initial table partition provisioning completed',
  TABLE_PARTITION_PROVISION_FAILED: 'Initial table partition provisioning failed',
  TABLE_PARTITION_TARGET_NODE_REJECTED:
    'Provisioning target node rejected during operation planning',
  TABLE_PARTITION_PROVISION_INSUFFICIENT_TARGETS:
    'Insufficient admissible provisioning targets for initial table partition',
  TABLE_PARTITION_PROVISION_ABORT_PENDING:
    'Aborting provisional table partition operations before dispatch',
  TABLE_PARTITION_PROVISION_ABORT_FAILED:
    'Failed to abort provisional table partition operation',
  TABLE_PARTITION_TARGET_NODE_WAIT_TIMEOUT:
    'Provisioning target-node convergence timed out',
  TABLE_SPLIT_MERGE_EVAL_FAILED:
    'Split/merge evaluation after table create failed',
  TABLE_POLICY_CHANGE_TRIGGER_SPLIT_EVAL:
    'Table policy update triggered split/merge evaluation',
  TABLE_PARTITION_SIZE_CHANGE_TRIGGER_SPLIT_EVAL:
    'Partition size update triggered split/merge evaluation',
  TABLE_SPLIT_START: 'Starting managed partition split',
  TABLE_SPLIT_PREPARED: 'Prepared managed partition split',
  FOLLOWING_LEADER_REDIRECT: 'Following leader redirect',
  WRITE_OP_PERSIST_FAILED:
    'Non-transactional write operation persistence failed',
  DISTRIBUTED_TX_RECOVERY_REPLAY_FAILED:
    'Distributed transaction recovery replay failed',
  SCHEMA_PROVISIONING_RECOVERY_DEFERRED:
    'Durable schema provisioning recovery deferred',
  INIT_LOGGER_FAILED: 'initLogger failed',
});

const QUERY_ROUTING_DIAGNOSTIC_REASON = Object.freeze({
  OK: 'ok',
  NO_SERVICE_ROWS: 'no_service_rows',
  NO_ACTIVE_ADDRESSED_SERVICES: 'no_active_addressed_services',
  ALL_SERVICES_FILTERED_BY_READINESS:
    'all_services_filtered_by_readiness',
  SERVICE_INACTIVE: 'service_inactive',
  SERVICE_ADDRESS_MISSING: 'service_address_missing',
  READINESS_UNAVAILABLE: 'readiness_unavailable',
  NODE_NOT_ELIGIBLE: 'node_not_eligible',
  SERVE_ELIGIBILITY_UNAVAILABLE: 'serve_eligibility_unavailable',
});

const QUERY_ROUTING_REPAIR_REASON = Object.freeze({
  NO_HANDLER_STALE_SERVICE: 'no_handler_stale_service',
});

/**
 * Cross-partition JOIN pushdown limits. When the distinct main-side
 * join-key value set is at most JOIN_KEY_PUSHDOWN_MAX_VALUES, the
 * join-table fetch carries a parameter-bound `joinKey IN (...)`
 * semi-filter; larger key sets skip the semi-filter and keep only the
 * WHERE-conjunct and projection pushdown.
 */
const QUERY_JOIN_PUSHDOWN = Object.freeze({
  JOIN_KEY_PUSHDOWN_MAX_VALUES: NUM.THOUSAND,
});

const QUERY_MESSAGE_TYPE = Object.freeze({
  QUERY: 'QUERY',
});

const QUERY_RESPONSE_TYPE = Object.freeze({
  LEADER_REDIRECT: 'LEADER_REDIRECT',
});

const QUERY_JOIN_TYPE = Object.freeze({
  INNER: 'INNER',
  LEFT: 'LEFT',
  LEFT_OUTER: 'LEFT OUTER',
  RIGHT: 'RIGHT',
  RIGHT_OUTER: 'RIGHT OUTER',
});

const QUERY_AST_NODE = Object.freeze({
  BINARY: 'binary',
  COLUMN_REF: 'column_ref',
  AGGREGATE: 'aggregate',
  STAR: 'star',
  UNARY: 'unary',
  IN: 'in',
  BETWEEN: 'between',
  LIKE: 'like',
  PARAMETER: 'parameter',
});

const QUERY_OPERATOR = Object.freeze({
  AND: 'AND',
  OR: 'OR',
  EQUALS: '=',
  LESS_THAN: '<',
  LESS_THAN_OR_EQUAL: '<=',
  GREATER_THAN: '>',
  GREATER_THAN_OR_EQUAL: '>=',
});

const QUERY_SORT_DIRECTION = Object.freeze({
  DESC: 'DESC',
});

const QUERY_SESSION = Object.freeze({
  DEFAULT: 'default',
});

const SQL_PARSE_CACHE = Object.freeze({
  DEFAULT_MAX_SIZE: NUM.THOUSAND,
});

/**
 * System tables excluded from non-transactional write tracking.
 * This path is observability-only and would otherwise amplify control-plane
 * churn by emitting extra sql_write_operations rows for every system write.
 * User-table writes remain tracked.
 */
const WRITE_TRACKING_EXCLUDED_TABLES = Object.freeze(new Set([
  ...Object.values(TABLES),
]));

// Canonical config keys used by query subsystem components.
const QUERY_CONFIG_KEY = Object.freeze({
  QUERY_TIMEOUT_MS: CONFIG_KEY.QUERY_TIMEOUT_MS,
  LEADER_RETRY_DELAY_MS: CONFIG_KEY.QUERY_LEADER_RETRY_DELAY_MS,
  READ_RETRY_ATTEMPTS: CONFIG_KEY.QUERY_READ_RETRY_ATTEMPTS,

  COORDINATOR_MAX_PARALLEL_PARTITIONS:
    CONFIG_KEY.QUERY_COORDINATOR_MAX_PARALLEL_PARTITIONS,
  COORDINATOR_MAX_CONCURRENT_CONNECTIONS:
    CONFIG_KEY.QUERY_COORDINATOR_MAX_CONCURRENT_CONNECTIONS,
  COORDINATOR_MAX_RESULT_BUFFER_BYTES:
    CONFIG_KEY.QUERY_COORDINATOR_MAX_RESULT_BUFFER_BYTES,
  COORDINATOR_QUERY_TIMEOUT_MS: CONFIG_KEY.QUERY_COORDINATOR_QUERY_TIMEOUT_MS,
  COORDINATOR_STRAGGLER_THRESHOLD_MULTIPLIER:
    CONFIG_KEY.QUERY_COORDINATOR_STRAGGLER_THRESHOLD_MULTIPLIER,
  COORDINATOR_SPECULATIVE_EXECUTION_ENABLED:
    CONFIG_KEY.QUERY_COORDINATOR_SPECULATIVE_EXECUTION_ENABLED,
  COORDINATOR_SPECULATIVE_EXECUTION_DELAY_MS:
    CONFIG_KEY.QUERY_COORDINATOR_SPECULATIVE_EXECUTION_DELAY_MS,
});

const QUERY_DEFAULTS = Object.freeze({
  // ends-on: a partition delivery succeeds or the rows come back
  QUERY_TIMEOUT_MS: TIME_MS.SECOND * NUM.TEN * NUM.THREE,
  LEADER_RETRY_DELAY_MS: NUM.FIVE * NUM.TEN,
  READ_RETRY_ATTEMPTS: NUM.THREE,
  NO_SERVICE_WARN_THROTTLE_MS: TIME_MS.SECOND * NUM.FIVE,
  CONTROL_PLANE_NO_HANDLER_ADDRESS_QUARANTINE_MS:
    TIME_MS.SECOND * NUM.TEN * NUM.THREE,
  // ends-on: the new table partition is provisioned and routable
  TABLE_CREATE_PROVISION_TIMEOUT_MS: TIME_MS.SECOND * NUM.TEN * NUM.THREE,
  TABLE_CREATE_PROVISION_POLL_INTERVAL_MS: NUM.FIVE * NUM.TEN,
  // ends-on: enough target nodes admit the required replicas
  TABLE_CREATE_TARGET_NODE_CONVERGENCE_TIMEOUT_MS: TIME_MS.SECOND,

  COORDINATOR_MAX_PARALLEL_PARTITIONS: NUM.EIGHT,
  COORDINATOR_MAX_CONCURRENT_CONNECTIONS: NUM.THOUSAND * NUM.TEN,
  COORDINATOR_MAX_RESULT_BUFFER_BYTES: NUM.BYTES_PER_MIB * NUM.BYTES_PER_KIB,
  // ends-on: every partition result of the fan-out chunk arrives
  COORDINATOR_QUERY_TIMEOUT_MS: TIME_MS.SECOND * NUM.TEN * NUM.THREE,
  COORDINATOR_STRAGGLER_THRESHOLD_MULTIPLIER: 2,
  COORDINATOR_SPECULATIVE_EXECUTION_DELAY_MS: NUM.TEN * NUM.TEN,
  // Absolute per-request floor for the straggler-hedge trigger. The
  // relative trigger (median latency x straggler multiplier) is
  // chunk-relative and collapses toward zero on fast fan-outs; the floor
  // keeps hedging from firing on ordinary latency jitter.
  COORDINATOR_HEDGE_MIN_STRAGGLER_THRESHOLD_MS: NUM.HUNDRED,
  // Bulk-scan payload gates and tail concurrency cap for straggler hedging.
  // Hedging is meant for latency-tail point/small queries, never for
  // duplicating multi-hundred-kilobyte streaming/full-partition scans.
  COORDINATOR_HEDGE_MAX_MEAN_ROWS: NUM.HUNDRED,
  COORDINATOR_HEDGE_MAX_MEAN_BYTES: 65536,
  COORDINATOR_HEDGE_MAX_CONCURRENT_CAP: 2,
});

export {
  QUERY_AST_TYPE,
  QUERY_AST_NODE,
  QUERY_CONFIG_KEY,
  QUERY_DEFAULTS,
  QUERY_ERROR_CODE,
  QUERY_ERROR_MSG,
  QUERY_JOIN_TYPE,
  QUERY_LOG_MSG,
  QUERY_MESSAGE_TYPE,
  QUERY_OPERATION,
  QUERY_OPERATOR,
  QUERY_RESPONSE_TYPE,
  QUERY_ROUTING_DIAGNOSTIC_REASON,
  QUERY_ROUTING_REPAIR_REASON,
  QUERY_JOIN_PUSHDOWN,
  QUERY_SESSION,
  QUERY_STATUS,
  QUERY_SUBSYSTEM,
  QUERY_SORT_DIRECTION,
  SQL_PARSE_CACHE,
  WRITE_TRACKING_EXCLUDED_TABLES,
};
