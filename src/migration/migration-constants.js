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
  // The claims one admission makes under its migration id: the second only
  // when the first found the lane held and its holder had released it by the
  // holder read.
  ADMISSION_CLAIM_ATTEMPTS: 2,
});

const MIGRATION_LOG_MSG = Object.freeze({
  STAGE_TRANSITION: 'Schema migration stage transition',
  MIGRATION_INITIATED: 'Schema migration initiated',
  MIGRATION_RECOVERED: 'Schema migration recovered',
  PARTITION_RETRY: 'Schema migration partition operation retry',
  CUTOVER_RETRY: 'Schema migration cutover retry',
  CUTOVER_SOURCE_MISMATCH: 'Schema migration cutover source not in the catalog',
  CUTOVER_TARGET_INVALID: 'Schema migration cutover target yields no partition key',
  ADVANCE_FAILURE_NOT_RECORDED: 'Schema migration advance failure not recorded',
  STAGE_ATTEMPT_FAILED: 'Schema migration stage attempt failed; the migration is recovered forward',
  ROW_STATUS_UNSUPPORTED: 'Schema migration row status not produced by this version; refused',
  RECORD_RELEASE_DEFERRED: 'Schema migration transition record not released; recovery releases it',
  PASS_ENDED_UNAVAILABLE: 'Schema migration pass ended: its own state is unavailable here',
});

const MIGRATION_LOG_CODE = Object.freeze({
  // A failure of the advance did not fail the migration because it was
  // outside the failing stage's statuses: moved on by another advancer, or
  // terminal.
  ADVANCE_FAILURE_NOT_RECORDED: 'MIGRATION_ADVANCE_FAILURE_NOT_RECORDED',
  // A stage failed after DUAL_WRITE: recorded as an attempt on the migration,
  // which keeps its status and its table's migration lane until COMPLETED.
  STAGE_ATTEMPT_FAILED: 'MIGRATION_STAGE_ATTEMPT_FAILED',
  // A terminal migration's occupancy of its table's transition record was
  // not cleared now: the next recovery clears it.
  RECORD_RELEASE_DEFERRED: 'MIGRATION_RECORD_RELEASE_DEFERRED',
  // A pass read the migration's own state as an owner fact and was answered
  // UNAVAILABLE (another node leads the record, or this leader cannot vouch
  // for its read point yet): no progress and no failure; the next trigger of
  // the record leader's node drives it.
  PASS_ENDED_UNAVAILABLE: 'MIGRATION_PASS_ENDED_UNAVAILABLE',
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
  // The stored target schema yields no partition key by CREATE's rule
  // (unreadable, no schema, no key columns): the cutover writes nothing and is
  // exposed (never FAILED); the partitions are altered, so the migration keeps
  // its lane, and every later advance derives again.
  CUTOVER_TARGET_INVALID: 'MIGRATION_CUTOVER_TARGET_INVALID',
  // Owner ruling 2 (no in-place upgrade): a persisted migration or partition
  // row whose status this version cannot produce (a status of an earlier
  // version) is refused, named, and never advanced.
  ROW_STATUS_UNSUPPORTED: 'MIGRATION_ROW_STATUS_UNSUPPORTED',
  // The table's lane is held by another migration (named), decided only on
  // a claim certified ignored (count zero): final.
  ACTIVE_CONFLICT: 'MIGRATION_ACTIVE_CONFLICT',
  // Every bounded claim was certified ignored and the lane then observed
  // released: nothing of this admission holds it; retryable.
  ADMISSION_UNCONFIRMED: 'MIGRATION_ADMISSION_UNCONFIRMED',
  // The claim (named by its migration id) may have committed or may still:
  // its answer was not certified and the read did not show its row, or the
  // read itself failed. Recovery advances it if it committed; retryable.
  ADMISSION_OUTCOME_UNKNOWN: 'MIGRATION_ADMISSION_OUTCOME_UNKNOWN',
  // The change cannot take effect on the bound source's columns: final.
  SPEC_INVALID_FOR_SOURCE: 'MIGRATION_SPEC_INVALID_FOR_SOURCE',
  // The catalog no longer holds the bytes the migration was planned from: it
  // is FAILED from PENDING; retryable (re-plan from the new catalog).
  SOURCE_SUPERSEDED: 'MIGRATION_SOURCE_SUPERSEDED',
  // A split or merge holds the table's transition record: the migration is
  // FAILED from PENDING; retryable.
  TOPOLOGY_IN_FLIGHT: 'MIGRATION_TOPOLOGY_IN_FLIGHT',
  // The migration's ALTER was refused at apply: a committed statement_failed
  // under its step key. On every partition of the committed set, collected in
  // one advance, it is the cause of FAILED from DUAL_WRITE (settlement); on
  // only some, an exposed attempt and the migration is held.
  STEP_REFUSED: 'MIGRATION_STEP_REFUSED',
  // A read of the migration's own state (its schema_migrations or
  // schema_migration_partitions rows) was answered UNAVAILABLE by the
  // owner-fact read (its typed reason in `reason`): never "not found", never
  // a failure of the migration; retryable.
  OWN_STATE_UNAVAILABLE: 'MIGRATION_OWN_STATE_UNAVAILABLE',
});

// How one admission's claim of its table's lane was decided.
const MIGRATION_ADMISSION_CLAIM = Object.freeze({
  // The claim's own insert, or its re-delivery, holds the lane.
  OWN: 'own',
  // The lane is held by the same request (same table, source bytes, change).
  SAME_REQUEST: 'same-request',
  // No row holds the lane any more (its holder was released meanwhile): the
  // claim is made again.
  LANE_FREE: 'lane-free',
});

const MIGRATION_ERROR_MSG = Object.freeze({
  SQL_CORE_REQUIRED: 'MigrationCoordinator requires sqlCore',
  SYSTEM_TABLE_CACHE_REQUIRED: 'MigrationCoordinator requires systemTableCache',
  MIGRATION_NOT_FOUND: 'Migration not found',
  ACTIVE_MIGRATION_CONFLICT_PREFIX: 'Active migration already exists for table: ',
  ADMISSION_UNCONFIRMED_PREFIX: 'Migration admission found the lane released twice; not admitted: ',
  ADMISSION_OUTCOME_UNKNOWN_PREFIX: 'Migration admission outcome unknown (the claim may have committed): ',
  SPEC_INVALID_FOR_SOURCE_PREFIX: 'Migration change cannot take effect on the source columns: ',
  SOURCE_SUPERSEDED_PREFIX: 'Migration source is no longer the catalog\'s: ',
  TOPOLOGY_IN_FLIGHT_PREFIX: 'A split or merge holds the table\'s transition record: ',
  UNSUPPORTED_MIGRATION_TYPE_PREFIX: 'Unsupported migration type: ',
  INVALID_STAGE_TRANSITION_PREFIX: 'Invalid migration stage transition: ',
  RETRY_EXHAUSTED: 'Migration retry budget exhausted',
  READ_UNAVAILABLE: 'Migration metadata read unavailable',
  STAGE_TRANSITION_SUPERSEDED_PREFIX: 'Migration stage moved by another advancer: ',
  ADVANCE_FAILURE_UNRECORDED_PREFIX: 'Migration advance failure could not be recorded: ',
  DECIDED_FROM_STATUS_REQUIRED: 'A migration stage transition names the status it was decided from: ',
  CUTOVER_NOT_APPLIED_PREFIX: 'Migration cutover catalog compare-and-set not applied: ',
  CUTOVER_SOURCE_MISMATCH_PREFIX: 'Migration cutover source bytes are not in the catalog: ',
  CUTOVER_TARGET_INVALID_PREFIX: 'Migration cutover target schema yields no partition key: ',
});

// Why a RENAME or DROP is refused at admission: the catalog part that names
// the column and cannot be rewritten in the cutover's one compare-and-set,
// and what the user can do instead.
const MIGRATION_CATALOG_REFERENCE = Object.freeze({
  KEY: 'it is a primary key (partition key) column; create a new table ' +
    'without it and copy the rows',
  UNIQUE: 'it is named by a UNIQUE constraint; create a new table without ' +
    'the constraint and copy the rows',
  CHECK: 'it is named in a CHECK expression; create a new table with the ' +
    'CHECK rewritten and copy the rows',
  INDEX_PREFIX: 'it is named by index ',
  INDEX_REMEDY: '; DROP INDEX, alter the column, then CREATE INDEX on the new name',
  GLOBAL_INDEX_DATASET: 'the table is a global index\'s own table; drop the ' +
    'index and create it again on the altered base table',
});

// The table-constraint types a catalog schema_definition records.
const MIGRATION_TABLE_CONSTRAINT_TYPE = Object.freeze({
  CHECK: 'CHECK',
  PRIMARY_KEY: 'PRIMARY_KEY',
  UNIQUE: 'UNIQUE',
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
  ACTIVE_LANE_KEY: 'active_lane_key',
});

const MIGRATION_PARTITION_OPERATION = Object.freeze({
  ALTER_TABLE: 'alter_table',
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
  MIGRATION_ADMISSION_CLAIM,
  MIGRATION_ERROR_CODE,
  MIGRATION_ERROR_MSG,
  MIGRATION_CATALOG_REFERENCE,
  MIGRATION_CATALOG_STAMP_KEY,
  MIGRATION_COLUMN,
  MIGRATION_PARTITION_OPERATION,
  MIGRATION_TABLE_CONSTRAINT_TYPE,
};
