import {SYSTEM_TABLE_NAME} from '../bootstrap/system-table-schemas-constants.js';
import {TIME_MS} from '../constants/time.js';
import {
  FORMATION_PUBLICATION_ID,
  FORMATION_PUBLICATION_KIND,
} from './membership-publication-formation-record.js';
import {CONTROL_PLANE_PUBLICATION_STATUS} from './publication-owner-constants.js';
import {
  PARTICIPANT_STATUS,
  TRANSACTION_STATUS,
  WRITE_OPERATION_STATUS,
} from '../query/distributed/distributed-transaction-coordinator-constants.js';
import {
  SCHEMA_PROVISIONING_JOB_STATUS,
} from '../query/schema-provisioning-job-constants.js';
import {WASM_OPERATION_STATE} from '../constants/wasm-meta.js';
import {RESERVATION_STATUS} from '../rebalancer/storage-capacity-constants.js';

const RETENTION_MINUTES_DEFAULT = 10;
const RETENTION_INITIAL_DELAY_SECONDS = 15;
const RETENTION_BATCH_LIMIT_DEFAULT = 100;
const RETENTION_MAX_SCAN_PAGES_DEFAULT = 4;
const RETENTION_PUBLICATION_EPOCHS_DEFAULT = 16;
const RETENTION_AUTHORITATIVE_READ_TIMEOUT_SECONDS = 5;

// ends-on: owner-fact authoritative read returns a witness or times out
const RETENTION_AUTHORITATIVE_READ_TIMEOUT_MS =
  RETENTION_AUTHORITATIVE_READ_TIMEOUT_SECONDS * TIME_MS.SECOND;

const OPERATIONAL_RETENTION_DEFAULT = Object.freeze({
  INTERVAL_MS: TIME_MS.MINUTE,
  INITIAL_DELAY_MS: RETENTION_INITIAL_DELAY_SECONDS * TIME_MS.SECOND,
  RETENTION_MS: RETENTION_MINUTES_DEFAULT * TIME_MS.MINUTE,
  BATCH_SIZE: RETENTION_BATCH_LIMIT_DEFAULT,
  MAX_SCAN_PAGES_PER_SWEEP: RETENTION_MAX_SCAN_PAGES_DEFAULT,
  PUBLICATION_RETAIN_EPOCHS: RETENTION_PUBLICATION_EPOCHS_DEFAULT,
  AUTHORITATIVE_READ_TIMEOUT_MS: RETENTION_AUTHORITATIVE_READ_TIMEOUT_MS,
});

// Parent `sql_transactions` MUST prune before its child tables
// (`sql_transaction_participants`, `sql_write_operations`) so participant rows
// stay durable for TX1 `isFullyTerminalTransactionRow` checks until the parent
// transaction row is deleted.
const RETENTION_TARGET_TABLES = Object.freeze([
  SYSTEM_TABLE_NAME.REPLICA_OPERATIONS,
  SYSTEM_TABLE_NAME.STORAGE_RESERVATIONS,
  SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS,
  SYSTEM_TABLE_NAME.SQL_TRANSACTIONS,
  SYSTEM_TABLE_NAME.SQL_TRANSACTION_PARTICIPANTS,
  SYSTEM_TABLE_NAME.SQL_WRITE_OPERATIONS,
  SYSTEM_TABLE_NAME.SCHEMA_OPERATIONS,
  SYSTEM_TABLE_NAME.SCHEMA_MIGRATION_PARTITIONS,
  SYSTEM_TABLE_NAME.WASM_OPERATIONS,
]);

const RETENTION_SWEEP_OUTCOME = Object.freeze({
  COMPLETED: 'completed',
  ALREADY_RUNNING: 'already_running',
  STOPPED: 'stopped',
});

const RETENTION_TABLE_OUTCOME = Object.freeze({
  PRUNED: 'pruned',
  NO_CANDIDATES: 'no_candidates',
  SKIPPED_NOT_LEADER: 'skipped_not_leader',
  SKIPPED_AUTHORITY_UNAVAILABLE: 'skipped_authority_unavailable',
  SKIPPED_STOPPED: 'skipped_stopped',
  FAILED: 'failed',
});

const RETENTION_LEADERSHIP_STATE = Object.freeze({
  LEADER: 'leader',
  NOT_LEADER: 'not_leader',
  UNAVAILABLE: 'unavailable',
});

const RETENTION_AUTHORITY_STATE = Object.freeze({
  READY: 'ready',
  UNAVAILABLE: 'unavailable',
});

const REPLICA_OPERATION_PRUNE_DECISION = Object.freeze({
  ELIGIBLE: 'eligible',
  PROTECTED_NON_TERMINAL: 'protected_non_terminal',
  PROTECTED_WITHIN_TTL: 'protected_within_ttl',
  PROTECTED_TARGET_CLAIM_KEY: 'protected_target_claim_key',
  PROTECTED_MEMBERSHIP_OBLIGATION: 'protected_membership_obligation',
  PROTECTED_UNCLOSED_CREATE_ADMISSION: 'protected_unclosed_create_admission',
  PROTECTED_CORRUPT_HISTORY: 'protected_corrupt_history',
  PROTECTED_LIVE_FOUNDER: 'protected_live_founder',
  PROTECTED_FOUNDER_AUTHORITY_UNAVAILABLE: 'protected_founder_authority_unavailable',
  PROTECTED_FAILED_CREATE_LIVE_SERVICE: 'protected_failed_create_live_service',
  PROTECTED_ACTIVE_TOMBSTONE: 'protected_active_tombstone',
  PROTECTED_SERVICES_AUTHORITY_UNAVAILABLE: 'protected_services_authority_unavailable',
});

const TERMINAL_RESERVATION_STATUS_LIST = Object.freeze([
  RESERVATION_STATUS.RELEASED,
  RESERVATION_STATUS.EXPIRED,
]);

const PRUNABLE_PUBLICATION_STATUS_LIST = Object.freeze([
  CONTROL_PLANE_PUBLICATION_STATUS.PUBLISHED,
  CONTROL_PLANE_PUBLICATION_STATUS.SUPERSEDED,
  CONTROL_PLANE_PUBLICATION_STATUS.ABANDONED,
]);

const PRUNABLE_PUBLICATION_STATUS_SET = Object.freeze(
  new Set(PRUNABLE_PUBLICATION_STATUS_LIST),
);

const PRUNABLE_TRANSACTION_STATUS_LIST = Object.freeze([
  TRANSACTION_STATUS.COMMITTED,
  TRANSACTION_STATUS.ROLLED_BACK,
]);

const PRUNABLE_PARTICIPANT_STATUS_LIST = Object.freeze([
  PARTICIPANT_STATUS.COMMITTED,
  PARTICIPANT_STATUS.ROLLED_BACK,
]);

const PRUNABLE_WRITE_OPERATION_STATUS_LIST = Object.freeze([
  WRITE_OPERATION_STATUS.SUCCEEDED,
  WRITE_OPERATION_STATUS.FAILED,
]);

const PRUNABLE_SCHEMA_OPERATION_STATUS_LIST = Object.freeze([
  SCHEMA_PROVISIONING_JOB_STATUS.SUCCEEDED,
  SCHEMA_PROVISIONING_JOB_STATUS.FAILED,
]);

const PRUNABLE_WASM_OPERATION_STATE_LIST = Object.freeze([
  WASM_OPERATION_STATE.COMPLETED,
  WASM_OPERATION_STATE.FAILED,
  WASM_OPERATION_STATE.CANCELLED,
]);

const OPERATIONAL_RETENTION_ERROR_MSG = Object.freeze({
  GATEWAY_REQUIRED:
    'OperationalSystemTableRetentionOwner requires controlPlaneSystemTableGateway',
});

const REPLICA_OPS_SELECT_COLUMNS =
  'SELECT operation_id, type, partition_id, entity_type, entity_id, ' +
  'replica_id, target_claim_key, workflow_step, status, completed_at, ' +
  'steps_history, create_admission_state, ' +
  'message_group_membership_lane_key, ' +
  'message_group_membership_obligation_state ' +
  `FROM ${SYSTEM_TABLE_NAME.REPLICA_OPERATIONS} ` +
  'WHERE completed_at IS NOT NULL AND completed_at <= ? ' +
  'AND target_claim_key IS NULL ' +
  'AND (message_group_membership_obligation_state IS NULL ' +
  'OR message_group_membership_obligation_state = ?) ' +
  'AND (create_admission_state IS NULL OR create_admission_state = ?) ';

const STORAGE_RESERVATIONS_SELECT_BASE =
  'SELECT reservation_id, operation_id, status, updated_at, expires_at, released_at ' +
  `FROM ${SYSTEM_TABLE_NAME.STORAGE_RESERVATIONS} ` +
  'WHERE status IN (?, ?) AND updated_at <= ? ';

const SQL_TRANSACTIONS_SELECT_BASE =
  'SELECT transaction_id, status, commit_mode, participant_set_state, ' +
  'participant_set_text, frozen_participant_count, decision, decision_text, ' +
  'decision_digest, updated_at ' +
  `FROM ${SYSTEM_TABLE_NAME.SQL_TRANSACTIONS} ` +
  'WHERE status IN (?, ?) AND updated_at <= ? ';

const SQL_PARTICIPANTS_SELECT_BASE =
  'SELECT participant_id, transaction_id, status, updated_at ' +
  `FROM ${SYSTEM_TABLE_NAME.SQL_TRANSACTION_PARTICIPANTS} ` +
  'WHERE status IN (?, ?) AND updated_at <= ? ';

const SQL_WRITE_OPS_SELECT_BASE =
  'SELECT operation_id, transaction_id, status, updated_at ' +
  `FROM ${SYSTEM_TABLE_NAME.SQL_WRITE_OPERATIONS} ` +
  'WHERE status IN (?, ?) AND updated_at <= ? ';

const SCHEMA_OPS_SELECT_BASE =
  'SELECT job_id, status, table_name, table_identity_key, completed_at, updated_at ' +
  `FROM ${SYSTEM_TABLE_NAME.SCHEMA_OPERATIONS} ` +
  'WHERE status IN (?, ?) AND updated_at <= ? ' +
  'AND (completed_at IS NULL OR completed_at <= ?) ';

const OPERATIONAL_RETENTION_SQL = Object.freeze({
  SELECT_REPLICA_OPS_BY_IDS_PREFIX:
    'SELECT operation_id, type, workflow_step, status, completed_at ' +
    `FROM ${SYSTEM_TABLE_NAME.REPLICA_OPERATIONS} WHERE operation_id IN (`,
  SELECT_SQL_TRANSACTIONS_BY_IDS_PREFIX:
    'SELECT transaction_id ' +
    `FROM ${SYSTEM_TABLE_NAME.SQL_TRANSACTIONS} WHERE transaction_id IN (`,
  SELECT_SQL_PARTICIPANTS_BY_TX_IDS_PREFIX:
    'SELECT transaction_id, participant_id, partition_id, status ' +
    `FROM ${SYSTEM_TABLE_NAME.SQL_TRANSACTION_PARTICIPANTS} WHERE transaction_id IN (`,
  SELECT_SQL_WRITE_OPS_BY_TX_IDS_PREFIX:
    'SELECT transaction_id, operation_id, status ' +
    `FROM ${SYSTEM_TABLE_NAME.SQL_WRITE_OPERATIONS} WHERE transaction_id IN (`,
  SELECT_SCHEMA_MIGRATIONS_BY_IDS_PREFIX:
    'SELECT migration_id, status, completed_at, updated_at, active_lane_key ' +
    `FROM ${SYSTEM_TABLE_NAME.SCHEMA_MIGRATIONS} WHERE migration_id IN (`,
  MIGRATION_PARTITION_KEY_PREDICATE: '(migration_id = ? AND partition_id = ?)',
  SQL_CLOSING_PAREN: ')',
  SELECT_REPLICA_OPS_INITIAL:
    `${REPLICA_OPS_SELECT_COLUMNS}ORDER BY completed_at ASC, operation_id ASC LIMIT ?`,
  SELECT_REPLICA_OPS_AFTER_CURSOR:
    `${REPLICA_OPS_SELECT_COLUMNS}` +
    'AND (completed_at > ? OR (completed_at = ? AND operation_id > ?)) ' +
    'ORDER BY completed_at ASC, operation_id ASC LIMIT ?',
  SELECT_LIVE_PARTITION_IDS:
    `SELECT partition_id FROM ${SYSTEM_TABLE_NAME.PARTITIONS}`,
  SELECT_LIVE_SERVICE_REFS:
    'SELECT service_id, service_type, replica_id, status, cleanup_token ' +
    `FROM ${SYSTEM_TABLE_NAME.SERVICES}`,
  SELECT_INDICES_STATE:
    'SELECT table_name, index_name, is_global, state ' +
    `FROM ${SYSTEM_TABLE_NAME.INDICES}`,
  SELECT_STORAGE_RESERVATIONS_INITIAL:
    `${STORAGE_RESERVATIONS_SELECT_BASE}ORDER BY updated_at ASC, reservation_id ASC LIMIT ?`,
  SELECT_STORAGE_RESERVATIONS_AFTER_CURSOR:
    `${STORAGE_RESERVATIONS_SELECT_BASE}` +
    'AND (updated_at > ? OR (updated_at = ? AND reservation_id > ?)) ' +
    'ORDER BY updated_at ASC, reservation_id ASC LIMIT ?',
  SELECT_PUBLICATION_KINDS:
    `SELECT DISTINCT publication_kind FROM ${SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS} ` +
    'WHERE publication_id != ? AND publication_kind != ?',
  SELECT_TOP_PUBLICATIONS_FOR_KIND:
    'SELECT publication_id, publication_epoch, status ' +
    `FROM ${SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS} ` +
    'WHERE publication_kind = ? AND publication_id != ? ' +
    'ORDER BY publication_epoch DESC, publication_id DESC LIMIT ?',
  SELECT_LATEST_PUBLISHED_FOR_KIND:
    'SELECT publication_id, publication_epoch ' +
    `FROM ${SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS} ` +
    'WHERE publication_kind = ? AND publication_id != ? AND status = ? ' +
    'ORDER BY publication_epoch DESC, publication_id DESC LIMIT 1',
  SELECT_OLDER_PUBLICATIONS_FOR_KIND:
    'SELECT publication_id, publication_kind, publication_epoch, status, updated_at ' +
    `FROM ${SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS} ` +
    'WHERE publication_kind = ? AND publication_id != ? AND publication_id != ? ' +
    'AND publication_epoch < ? AND status IN (?, ?, ?) ' +
    'ORDER BY publication_epoch ASC, publication_id ASC LIMIT ?',
  SELECT_SQL_TRANSACTIONS_INITIAL:
    `${SQL_TRANSACTIONS_SELECT_BASE}ORDER BY updated_at ASC, transaction_id ASC LIMIT ?`,
  SELECT_SQL_TRANSACTIONS_AFTER_CURSOR:
    `${SQL_TRANSACTIONS_SELECT_BASE}` +
    'AND (updated_at > ? OR (updated_at = ? AND transaction_id > ?)) ' +
    'ORDER BY updated_at ASC, transaction_id ASC LIMIT ?',
  SELECT_SQL_TRANSACTION_PARTICIPANTS_INITIAL:
    `${SQL_PARTICIPANTS_SELECT_BASE}ORDER BY updated_at ASC, participant_id ASC LIMIT ?`,
  SELECT_SQL_TRANSACTION_PARTICIPANTS_AFTER_CURSOR:
    `${SQL_PARTICIPANTS_SELECT_BASE}` +
    'AND (updated_at > ? OR (updated_at = ? AND participant_id > ?)) ' +
    'ORDER BY updated_at ASC, participant_id ASC LIMIT ?',
  SELECT_SQL_WRITE_OPERATIONS_INITIAL:
    `${SQL_WRITE_OPS_SELECT_BASE}ORDER BY updated_at ASC, operation_id ASC LIMIT ?`,
  SELECT_SQL_WRITE_OPERATIONS_AFTER_CURSOR:
    `${SQL_WRITE_OPS_SELECT_BASE}` +
    'AND (updated_at > ? OR (updated_at = ? AND operation_id > ?)) ' +
    'ORDER BY updated_at ASC, operation_id ASC LIMIT ?',
  SELECT_SCHEMA_OPERATIONS_INITIAL:
    `${SCHEMA_OPS_SELECT_BASE}ORDER BY updated_at ASC, job_id ASC LIMIT ?`,
  SELECT_SCHEMA_OPERATIONS_AFTER_CURSOR:
    `${SCHEMA_OPS_SELECT_BASE}` +
    'AND (updated_at > ? OR (updated_at = ? AND job_id > ?)) ' +
    'ORDER BY updated_at ASC, job_id ASC LIMIT ?',
  SELECT_SCHEMA_MIGRATION_PARTITIONS:
    'SELECT migration_id, partition_id, status, updated_at ' +
    `FROM ${SYSTEM_TABLE_NAME.SCHEMA_MIGRATION_PARTITIONS} ` +
    'WHERE updated_at <= ? ' +
    'ORDER BY updated_at ASC, migration_id ASC, partition_id ASC LIMIT ?',
  SELECT_SCHEMA_MIGRATION_PARTITIONS_AFTER_CURSOR:
    'SELECT migration_id, partition_id, status, updated_at ' +
    `FROM ${SYSTEM_TABLE_NAME.SCHEMA_MIGRATION_PARTITIONS} ` +
    'WHERE updated_at <= ? ' +
    'AND (updated_at > ? OR (updated_at = ? AND (migration_id > ? ' +
    'OR (migration_id = ? AND partition_id > ?)))) ' +
    'ORDER BY updated_at ASC, migration_id ASC, partition_id ASC LIMIT ?',
  SELECT_WASM_OPERATIONS:
    'SELECT operation_id, state, updated_at ' +
    `FROM ${SYSTEM_TABLE_NAME.WASM_OPERATIONS} ` +
    'WHERE state IN (?, ?, ?) AND updated_at <= ? ' +
    'ORDER BY updated_at ASC, operation_id ASC LIMIT ?',
});

const OPERATIONAL_RETENTION_LOG_MSG = Object.freeze({
  STARTED: 'OperationalSystemTableRetentionOwner started',
  STOPPED: 'OperationalSystemTableRetentionOwner stopped',
  SWEEP_FAILED: 'OperationalSystemTableRetentionOwner sweep failed',
  TABLE_PRUNE_FAILED: 'OperationalSystemTableRetentionOwner table prune failed',
  TABLE_PRUNED: 'OperationalSystemTableRetentionOwner pruned operational rows',
  AUTHORITY_UNAVAILABLE:
    'OperationalSystemTableRetentionOwner skipped pruning: authoritative state unavailable',
});

const OPERATIONAL_RETENTION_ERROR_CODE = Object.freeze({
  GATEWAY_REQUIRED: 'OPERATIONAL_RETENTION_GATEWAY_REQUIRED',
  QUERY_FAILED: 'OPERATIONAL_RETENTION_QUERY_FAILED',
  DELETE_FAILED: 'OPERATIONAL_RETENTION_DELETE_FAILED',
});

export {
  FORMATION_PUBLICATION_ID,
  FORMATION_PUBLICATION_KIND,
  OPERATIONAL_RETENTION_DEFAULT,
  OPERATIONAL_RETENTION_ERROR_CODE,
  OPERATIONAL_RETENTION_ERROR_MSG,
  OPERATIONAL_RETENTION_LOG_MSG,
  OPERATIONAL_RETENTION_SQL,
  PRUNABLE_PARTICIPANT_STATUS_LIST,
  PRUNABLE_PUBLICATION_STATUS_LIST,
  PRUNABLE_PUBLICATION_STATUS_SET,
  PRUNABLE_SCHEMA_OPERATION_STATUS_LIST,
  PRUNABLE_TRANSACTION_STATUS_LIST,
  PRUNABLE_WASM_OPERATION_STATE_LIST,
  PRUNABLE_WRITE_OPERATION_STATUS_LIST,
  REPLICA_OPERATION_PRUNE_DECISION,
  RETENTION_AUTHORITY_STATE,
  RETENTION_LEADERSHIP_STATE,
  RETENTION_SWEEP_OUTCOME,
  RETENTION_TABLE_OUTCOME,
  RETENTION_TARGET_TABLES,
  TERMINAL_RESERVATION_STATUS_LIST,
};
