const MIGRATION_STATUS = Object.freeze({
  PENDING: 'pending',
  DUAL_WRITE: 'dual_write',
  DUAL_WRITE_COMPLETE: 'dual_write_complete',
  BACKFILL: 'backfill',
  BACKFILL_COMPLETE: 'backfill_complete',
  CUTOVER_PENDING: 'cutover_pending',
  COMPLETED: 'completed',
  FAILED: 'failed',
});

const MIGRATION_TYPE = Object.freeze({
  ADD_COLUMN: 'add_column',
  DROP_COLUMN: 'drop_column',
  RENAME_COLUMN: 'rename_column',
  ALTER_COLUMN_TYPE: 'alter_column_type',
});

const MIGRATION_STAGE_ORDER = Object.freeze([
  MIGRATION_STATUS.PENDING,
  MIGRATION_STATUS.DUAL_WRITE,
  MIGRATION_STATUS.DUAL_WRITE_COMPLETE,
  MIGRATION_STATUS.BACKFILL,
  MIGRATION_STATUS.BACKFILL_COMPLETE,
  MIGRATION_STATUS.CUTOVER_PENDING,
  MIGRATION_STATUS.COMPLETED,
]);

const MIGRATION_TERMINAL_STATUSES = Object.freeze(new Set([
  MIGRATION_STATUS.COMPLETED,
  MIGRATION_STATUS.FAILED,
]));

// The statuses a partition record is written with: admission's PENDING and
// the step's DUAL_WRITE.
const MIGRATION_PARTITION_STATUSES = Object.freeze(new Set([
  MIGRATION_STATUS.PENDING,
  MIGRATION_STATUS.DUAL_WRITE,
]));

const MIGRATION_DEFAULT = Object.freeze({
  MAX_RETRY_COUNT: 3,
  RETRY_BASE_DELAY_MS: 100,
  RETRY_MAX_DELAY_MS: 5000,
  // ends-on: the partition migration SQL statement returns
  TIMEOUT_BUDGET_MS: 300000,
});

const MIGRATION_LOG_MSG = Object.freeze({
  STAGE_TRANSITION: 'Schema migration stage transition',
  MIGRATION_INITIATED: 'Schema migration initiated',
  MIGRATION_RECOVERED: 'Schema migration recovered',
  PARTITION_RETRY: 'Schema migration partition operation retry',
  CUTOVER_RETRY: 'Schema migration cutover retry',
  CUTOVER_SOURCE_MISMATCH: 'Schema migration cutover source not in the catalog',
  ADVANCE_FAILURE_NOT_RECORDED: 'Schema migration advance failure not recorded',
  STAGE_ATTEMPT_FAILED: 'Schema migration stage attempt failed; the migration is recovered forward',
  ROW_STATUS_UNSUPPORTED: 'Schema migration row status not produced by this version; refused',
});

const MIGRATION_LOG_CODE = Object.freeze({
  // A failure of the advance did not fail the migration because it was
  // outside the failing stage's statuses: moved on by another advancer, or
  // terminal.
  ADVANCE_FAILURE_NOT_RECORDED: 'MIGRATION_ADVANCE_FAILURE_NOT_RECORDED',
  // A stage failed after DUAL_WRITE: recorded as an attempt on the migration,
  // which keeps its status and its table's migration lane until COMPLETED.
  STAGE_ATTEMPT_FAILED: 'MIGRATION_STAGE_ATTEMPT_FAILED',
});

// The names of the advance loop's stages and of the windows between them, as
// logged when a failure of the advance is not recorded.
const MIGRATION_ADVANCE_STAGE_NAME = Object.freeze({
  NONE: 'none',
  DUAL_WRITE: 'dual_write',
  DUAL_WRITE_TO_BACKFILL: 'dual_write_to_backfill',
  BACKFILL: 'backfill',
  BACKFILL_TO_CUTOVER: 'backfill_to_cutover',
  CUTOVER: 'cutover',
});

const MIGRATION_ERROR_CODE = Object.freeze({
  STORAGE_UNAVAILABLE: 'MIGRATION_STORAGE_UNAVAILABLE',
  STAGE_TRANSITION_SUPERSEDED: 'MIGRATION_STAGE_TRANSITION_SUPERSEDED',
  ADVANCE_FAILURE_UNRECORDED: 'MIGRATION_ADVANCE_FAILURE_UNRECORDED',
  // The catalog holds neither the migration's source bytes nor its stamp: the
  // cutover cannot be decided and is exposed (never FAILED), and every later
  // advance compares again.
  CUTOVER_SOURCE_MISMATCH: 'MIGRATION_CUTOVER_SOURCE_MISMATCH',
  // Owner ruling 2 (no in-place upgrade): a persisted migration or partition
  // row whose status this version cannot produce (a status of an earlier
  // version) is refused, named, and never advanced.
  ROW_STATUS_UNSUPPORTED: 'MIGRATION_ROW_STATUS_UNSUPPORTED',
});

const MIGRATION_ERROR_MSG = Object.freeze({
  SQL_CORE_REQUIRED: 'MigrationCoordinator requires sqlCore',
  SYSTEM_TABLE_CACHE_REQUIRED: 'MigrationCoordinator requires systemTableCache',
  MIGRATION_NOT_FOUND: 'Migration not found',
  ACTIVE_MIGRATION_CONFLICT_PREFIX: 'Active migration already exists for table: ',
  UNSUPPORTED_MIGRATION_TYPE_PREFIX: 'Unsupported migration type: ',
  INVALID_STAGE_TRANSITION_PREFIX: 'Invalid migration stage transition: ',
  RETRY_EXHAUSTED: 'Migration retry budget exhausted',
  READ_UNAVAILABLE: 'Migration metadata read unavailable',
  STAGE_TRANSITION_SUPERSEDED_PREFIX: 'Migration stage moved by another advancer: ',
  ADVANCE_FAILURE_UNRECORDED_PREFIX: 'Migration advance failure could not be recorded: ',
  DECIDED_FROM_STATUS_REQUIRED: 'A migration stage transition names the status it was decided from: ',
  CUTOVER_NOT_APPLIED_PREFIX: 'Migration cutover catalog compare-and-set not applied: ',
  CUTOVER_SOURCE_MISMATCH_PREFIX: 'Migration cutover source bytes are not in the catalog: ',
});

// The key of the catalog stamp: every schema_definition a migration's cutover
// writes names the migration that produced it, so the source bytes a later
// migration compares against carry the identity of their producer.
const MIGRATION_CATALOG_STAMP_KEY = 'schemaMigrationId';

const MIGRATION_COLUMN = Object.freeze({
  MIGRATION_ID: 'migration_id',
  TABLE_ID: 'table_id',
  TABLE_NAME: 'table_name',
  MIGRATION_TYPE: 'migration_type',
  SOURCE_SCHEMA: 'source_schema',
  TARGET_SCHEMA: 'target_schema',
  STATUS: 'status',
  CURRENT_STAGE: 'current_stage',
  ERROR_MESSAGE: 'error_message',
  CREATED_AT: 'created_at',
  UPDATED_AT: 'updated_at',
  COMPLETED_AT: 'completed_at',
  PARTITION_ID: 'partition_id',
});

const MIGRATION_PARTITION_OPERATION = Object.freeze({
  ALTER_TABLE: 'alter_table',
});

// The identity of one migration step on one partition: the entry id every
// delivery of that step proposes under, so a repeat settles to the first
// committed outcome on the partition's committed-statement outcome owner.
const MIGRATION_STEP_ENTRY_ID_PREFIX = 'schema-migration';

const MIGRATION_STEP_OPERATION = Object.freeze({
  ALTER: 'alter',
});

export {
  MIGRATION_STATUS,
  MIGRATION_TYPE,
  MIGRATION_STAGE_ORDER,
  MIGRATION_TERMINAL_STATUSES,
  MIGRATION_PARTITION_STATUSES,
  MIGRATION_DEFAULT,
  MIGRATION_LOG_MSG,
  MIGRATION_LOG_CODE,
  MIGRATION_ADVANCE_STAGE_NAME,
  MIGRATION_ERROR_CODE,
  MIGRATION_ERROR_MSG,
  MIGRATION_CATALOG_STAMP_KEY,
  MIGRATION_COLUMN,
  MIGRATION_PARTITION_OPERATION,
  MIGRATION_STEP_ENTRY_ID_PREFIX,
  MIGRATION_STEP_OPERATION,
};
