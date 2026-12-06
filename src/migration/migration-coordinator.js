import {randomUUID} from 'node:crypto';
import {TABLES} from '../constants/index.js';
import {readAffectedRowCount} from '../query/application-database-result.js';
import {renderTableDefinitionSql} from '../query/sql-table-definition.js';
import {sameSqliteIdentifier} from '../query/sqlite-identifier.js';
import {buildColumnMetadata} from '../query/table-creation-service-schema-derivation.js';
import {DurableWorkflowCoordinator} from '../workflow/durable-workflow-coordinator.js';
import {OperationLane} from '../workflow/operation-lane.js';
import {TimeoutPolicy} from '../workflow/timeout-policy.js';
import {WorkflowStepRunner} from '../workflow/workflow-step-runner.js';
import {createMigrationCatalogReferences} from './migration-catalog-references.js';
import {
  MIGRATION_OWN_STATE_READER,
  readOwnState,
  recordOwnCommit,
  storageUnavailableError,
} from './migration-own-state-read.js';
import {
  createMigrationCoordinatorLifecycleMethods,
} from './migration-coordinator-lifecycle-methods.js';
import {
  createMigrationCoordinatorStageMethods,
} from './migration-coordinator-stage-methods.js';
import {
  MIGRATION_CATALOG_STAMP_KEY,
  MIGRATION_COLUMN,
  MIGRATION_DEFAULT,
  MIGRATION_ERROR_CODE,
  MIGRATION_ERROR_MSG,
  MIGRATION_LOG_MSG,
  MIGRATION_PARTITION_OPERATION,
  MIGRATION_PARTITION_STATUSES,
  MIGRATION_STAGE_ORDER,
  MIGRATION_STATUS,
  MIGRATION_TERMINAL_STATUSES,
  MIGRATION_TYPE,
} from './migration-constants.js';

const LOCAL_STR_STRING = 'string';
const LOCAL_NUM_ZERO = 0;
const LOCAL_STR_EMPTY = '';
const LOCAL_NUM_ONE = 1;
const LOCAL_STR_FUNCTION = 'function';
const LOCAL_STR_SCHEMA_MIGRATION = 'schema-migration';
const LOCAL_STR_SCHEMA_MIGRATION_2 = 'schema_migration';
const LOCAL_STR_OBJECT = 'object';
const LOCAL_STR_MIGRATIONCOORDINATOR_REQUIRES_SQLCORE_QU = 'MigrationCoordinator requires sqlCore.queryExecutor';
const LOCAL_STR_18RRO = 'Migration alter SQL is required for dual-write stage';
const LOCAL_STR_1S5V1 = 'Partition ALTER TABLE failed';
const LOCAL_STR_1D25J = 'Invalid partition retry operation context';

const PARTITION_WRITE_DEFAULT_OPTIONS = Object.freeze({
  FOR_READ: false,
  PREFER_LEADER: true,
  PREFER_SAME_LATENCY_GROUP: false,
});

const PARTITION_READ_DEFAULT_OPTIONS = Object.freeze({
  FOR_READ: true,
  PREFER_LEADER: true,
  PREFER_SAME_LATENCY_GROUP: false,
});

const MIGRATION_STAGE_REASON = Object.freeze({
  INITIATE: 'migration_initiated',
  DUAL_WRITE_START: 'dual_write_start',
  DUAL_WRITE_COMPLETE: 'dual_write_complete',
  BACKFILL_START: 'backfill_start',
  BACKFILL_COMPLETE: 'backfill_complete',
  CUTOVER_PENDING: 'cutover_pending',
  CUTOVER_COMPLETE: 'cutover_complete',
  // A stage attempt that did not move the migration: the same-status
  // compare-and-set with its error.
  ATTEMPT: 'stage_attempt',
  FAILURE: 'migration_failed',
  // Settlement: FAILED from DUAL_WRITE, decided only by the dual-write stage
  // when every partition of the committed set refused the ALTER at apply.
  STEP_REFUSED_SETTLED: 'migration_step_refused_settled',
});

const MIGRATION_SQL = Object.freeze({
  SELECT_TABLE_BY_ID:
    `SELECT table_id, table_name, schema_definition FROM ${TABLES.TABLES} ` +
    'WHERE table_id = ? LIMIT 1',
  SELECT_TABLE_BY_NAME:
    `SELECT table_id, table_name, schema_definition FROM ${TABLES.TABLES} ` +
    'WHERE table_name = ? LIMIT 1',
  SELECT_MIGRATION_BY_ID:
    `SELECT * FROM ${TABLES.SCHEMA_MIGRATIONS} ` +
    'WHERE migration_id = ? LIMIT 1',
  // The one read an admission makes, after its claim answered no count of
  // one: its own row (a claim that committed) and the lane's holder.
  SELECT_CLAIM_OR_LANE_HOLDER:
    `SELECT * FROM ${TABLES.SCHEMA_MIGRATIONS} ` +
    'WHERE migration_id = ? OR active_lane_key = ?',
  // The table's committed partitions: read after the bind, while the
  // migration holds the table's transition record (no split or merge can
  // change the set).
  SELECT_PARTITIONS_BY_TABLE:
    `SELECT partition_id FROM ${TABLES.PARTITIONS} WHERE table_id = ?`,
  // The table's `tables` row: the base the occupancy's compare-and-set is
  // compared against (never decides anything itself).
  SELECT_TABLE_RECORD:
    `SELECT * FROM ${TABLES.TABLES} WHERE table_id = ?`,
  // The bind's certification: a committed write that applies only while the
  // catalog holds the migration's source bytes (count one).
  CERTIFY_TABLE_SOURCE:
    `UPDATE ${TABLES.TABLES} SET updated_at = updated_at ` +
    'WHERE table_id = ? AND schema_definition = ?',
  // The tables whose transition record a migration occupies.
  SELECT_MIGRATION_OCCUPIED_TABLES:
    `SELECT table_id, partition_transition_metadata FROM ${TABLES.TABLES} ` +
    'WHERE partition_transition_state = ?',
  SELECT_PARTITION_MIGRATIONS:
    `SELECT * FROM ${TABLES.SCHEMA_MIGRATION_PARTITIONS} ` +
    'WHERE migration_id = ? ORDER BY partition_id',
  SELECT_NON_TERMINAL_MIGRATIONS:
    `SELECT * FROM ${TABLES.SCHEMA_MIGRATIONS} ` +
    'WHERE status NOT IN (?, ?)',
  // The admission's claim of its table's lane: the row and the lane in one
  // statement. A held lane (or this migration's own committed row) skips the
  // row on every replica: count 0, decided by the claim's one read.
  INSERT_MIGRATION:
    `INSERT OR IGNORE INTO ${TABLES.SCHEMA_MIGRATIONS} ` +
    '(migration_id, table_id, table_name, migration_type, source_schema, target_schema, ' +
    'status, current_stage, error_message, created_at, updated_at, completed_at, ' +
    'active_lane_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  // A partition row of a bound migration; a repeat (the admission and the
  // PENDING stage, two advancers, a recovery) leaves the one row it finds,
  // decided at apply by the unique idx_schema_migration_partitions_identity.
  INSERT_PARTITION_MIGRATION:
    `INSERT OR IGNORE INTO ${TABLES.SCHEMA_MIGRATION_PARTITIONS} ` +
    '(migration_id, partition_id, status, backfill_cursor, retry_count, error_message, updated_at) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?)',
  // A stage transition is a compare-and-set on the status it was decided
  // from. It writes the lane with the status: a terminal status releases it
  // in the same statement (laneValueFor).
  UPDATE_MIGRATION_BY_ID:
    `UPDATE ${TABLES.SCHEMA_MIGRATIONS} ` +
    'SET status = ?, current_stage = ?, error_message = ?, updated_at = ?, completed_at = ?, ' +
    'active_lane_key = ? WHERE migration_id = ? AND status = ?',
  // A partition row's step is a compare-and-set on the status it was decided
  // from.
  UPDATE_PARTITION_MIGRATION_BY_PK:
    `UPDATE ${TABLES.SCHEMA_MIGRATION_PARTITIONS} ` +
    'SET status = ?, retry_count = ?, error_message = ?, updated_at = ? ' +
    'WHERE migration_id = ? AND partition_id = ? AND status = ?',
  // The cutover's one decision: a compare-and-set of the catalog on the
  // migration's source bytes. It writes the whole record the target builder
  // built: the schema and the partition key derived from it.
  UPDATE_TABLE_SCHEMA_FROM_SOURCE:
    `UPDATE ${TABLES.TABLES} ` +
    'SET schema_definition = ?, partition_key = ?, updated_at = ? ' +
    'WHERE table_id = ? AND schema_definition = ?',
  // The index rows of the table an admission is refused on when one names the
  // renamed or dropped column (a second durable record the cutover cannot
  // change in step); read by the route of the admission's table read.
  SELECT_TABLE_INDEX_COLUMNS:
    `SELECT index_name, column_names, is_global FROM ${TABLES.INDICES} WHERE table_id = ?`,
});

function sleep(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function parseJsonSafe(value, fallback) {
  if (typeof value !== LOCAL_STR_STRING || value.length === LOCAL_NUM_ZERO) {
    return fallback;
  }
  try {
    return JSON.parse(value);
  } catch (_error) {
    return fallback;
  }
}

function cloneJson(value) {
  if (value === null || value === undefined) {
    return value;
  }
  return JSON.parse(JSON.stringify(value));
}

function normalizeInteger(value, fallback = LOCAL_NUM_ZERO) {
  return Number.isFinite(value) ?
    Math.floor(value) :
    fallback;
}

function resolvePartitionIdList(rows) {
  if (!Array.isArray(rows)) {
    return [];
  }
  return rows
    .map((row) => String(row?.[MIGRATION_COLUMN.PARTITION_ID] || LOCAL_STR_EMPTY).trim())
    .filter((partitionId) => partitionId.length > LOCAL_NUM_ZERO);
}

// Whether an error is the typed outcome of a stage transition that another
// advancer superseded (the advancer stops; the migration is not FAILED).
function isStageTransitionSuperseded(error) {
  return error?.code === MIGRATION_ERROR_CODE.STAGE_TRANSITION_SUPERSEDED;
}

function mapStageIndex(status) {
  return MIGRATION_STAGE_ORDER.indexOf(status);
}

// The statuses this version writes on a migration row.
const MIGRATION_ROW_STATUSES = Object.freeze(new Set(Object.values(MIGRATION_STATUS)));

// The typed refusal of a persisted row whose status this version cannot
// produce: it names the migration, the partition for a partition record, and
// the status.
function unsupportedRowStatusError(migrationId, partitionId, status) {
  const row = partitionId === null ? migrationId : `${migrationId} ${partitionId}`;
  const error = new Error(`${MIGRATION_ERROR_CODE.ROW_STATUS_UNSUPPORTED}: ${row} ${status}`);
  error.code = MIGRATION_ERROR_CODE.ROW_STATUS_UNSUPPORTED;
  return error;
}

// The lane a migration row holds in `status`: its table's while it is not
// terminal, none once it is.
function laneValueFor(status, tableId) {
  return MIGRATION_TERMINAL_STATUSES.has(String(status)) ? null : String(tableId);
}

// A value's JSON with object keys sorted: the canonical form two requests'
// changes are compared in.
const JSON_MEMBER_SEPARATOR = ',';
function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(JSON_MEMBER_SEPARATOR)}]`;
  }
  if (value && typeof value === LOCAL_STR_OBJECT) {
    return `{${Object.keys(value).sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(JSON_MEMBER_SEPARATOR)}}`;
  }
  return JSON.stringify(value ?? null);
}

function admissionError(code, message, details = {}) {
  return Object.assign(new Error(message), {code, ...details});
}

// A migration is admitted only if its target schema renders with the one
// table renderer every founder opens a partition with; the refusal names the
// renderer's reason. The rendered name is only quoted: whether a schema
// renders depends on its columns alone.
function assertTargetRenders(targetSchema, operation) {
  try {
    renderTableDefinitionSql(LOCAL_STR_EMPTY, targetSchema);
  } catch (error) {
    throw admissionError(MIGRATION_ERROR_CODE.SPEC_INVALID_FOR_SOURCE,
      `${MIGRATION_ERROR_MSG.SPEC_INVALID_FOR_SOURCE_PREFIX}` +
      `${operation.migrationType} ${operation.columnName}: ${error.message}`,
      {cause: error, retryable: false});
  }
}

const {
  catalogReferenceRefusal, derivedPartitionKey, indexReferenceBlocking, renamedConstraints,
  renamedNames, sourceReferenceBlocking, targetPartitionKey,
} = createMigrationCatalogReferences({admissionError, parseJsonSafe});

const MIGRATION_COORDINATOR_LIFECYCLE_METHODS =
  createMigrationCoordinatorLifecycleMethods({
    LOCAL_NUM_ONE,
    LOCAL_NUM_ZERO,
    LOCAL_STR_EMPTY,
    MIGRATION_COLUMN,
    MIGRATION_DEFAULT,
    MIGRATION_ERROR_MSG,
    MIGRATION_LOG_MSG,
    MIGRATION_ROW_STATUSES,
    MIGRATION_SQL,
    MIGRATION_STAGE_REASON,
    MIGRATION_STATUS,
    MIGRATION_TERMINAL_STATUSES,
    admissionError,
    canonicalJson,
    isStageTransitionSuperseded,
    laneValueFor,
    readAffectedRowCount,
    unsupportedRowStatusError,
  });

const MIGRATION_COORDINATOR_STAGE_METHODS =
  createMigrationCoordinatorStageMethods({
    LOCAL_NUM_ONE,
    LOCAL_NUM_ZERO,
    LOCAL_STR_18RRO,
    LOCAL_STR_1D25J,
    LOCAL_STR_1S5V1,
    MIGRATION_CATALOG_STAMP_KEY,
    MIGRATION_COLUMN,
    MIGRATION_DEFAULT,
    MIGRATION_ERROR_CODE,
    MIGRATION_ERROR_MSG,
    MIGRATION_LOG_MSG,
    MIGRATION_PARTITION_OPERATION,
    MIGRATION_PARTITION_STATUSES,
    MIGRATION_SQL,
    MIGRATION_STAGE_REASON,
    MIGRATION_STATUS,
    MIGRATION_TERMINAL_STATUSES,
    derivedPartitionKey,
    isStageTransitionSuperseded,
    mapStageIndex,
    normalizeInteger,
    parseJsonSafe,
    readAffectedRowCount,
    resolvePartitionIdList,
    sleep,
    unsupportedRowStatusError,
  });

class MigrationCoordinator {
  constructor(options = {}) {
    this.sqlCore = options.sqlCore || null;
    if (!this.sqlCore || typeof this.sqlCore.executeQuery !== LOCAL_STR_FUNCTION) {
      throw new Error(MIGRATION_ERROR_MSG.SQL_CORE_REQUIRED);
    }

    this.systemTableCache = options.systemTableCache || null;
    if (!this.systemTableCache) {
      throw new Error(MIGRATION_ERROR_MSG.SYSTEM_TABLE_CACHE_REQUIRED);
    }

    this.logger = options.logger || console;
    this.now = typeof options.now === LOCAL_STR_FUNCTION ?
      options.now :
      () => Date.now();
    this.workflowCoordinator = options.workflowCoordinator ||
      new DurableWorkflowCoordinator({now: this.now});

    this.migrationOperationLane = new OperationLane({
      name: LOCAL_STR_SCHEMA_MIGRATION,
      workflowCoordinator: this.workflowCoordinator,
      ownerKeyFactory: ({migrationId, ownerKey}) =>
        String(ownerKey || migrationId || LOCAL_STR_EMPTY),
    });
    this.migrationTimeoutPolicy = new TimeoutPolicy({
      operationName: LOCAL_STR_SCHEMA_MIGRATION_2,
      configuredBudgetMs: MIGRATION_DEFAULT.TIMEOUT_BUDGET_MS,
      now: this.now,
    });
    this.workflowStepRunner = new WorkflowStepRunner({
      workflowCoordinator: this.workflowCoordinator,
      operationLane: this.migrationOperationLane,
      timeoutPolicy: this.migrationTimeoutPolicy,
      now: this.now,
    });

    this.inflightByMigrationId = new Map();
    // partitionId -> {partitionId, index, term}: this coordinator's own last
    // committed write there, the floor of its reads of its own state.
    this.ownCommitFloors = new Map();
  }

  async resolveTableMetadata(tableIdOrName) {
    const normalized = String(tableIdOrName || '');
    if (!normalized) {
      return null;
    }

    const byId = await this.executeReadSql(
      MIGRATION_SQL.SELECT_TABLE_BY_ID,
      [normalized],
      {},
    );
    if (byId.rows.length > LOCAL_NUM_ZERO) {
      return byId.rows[LOCAL_NUM_ZERO];
    }

    const byName = await this.executeReadSql(
      MIGRATION_SQL.SELECT_TABLE_BY_NAME,
      [normalized],
      {},
    );
    return byName.rows[LOCAL_NUM_ZERO] || null;
  }

  // The driver's read of the migration's row (the record leader's node only).
  async getMigrationById(migrationId) {
    const rows = await readOwnState(this, {tableName: TABLES.SCHEMA_MIGRATIONS,
      sql: MIGRATION_SQL.SELECT_MIGRATION_BY_ID, params: [migrationId],
      reader: MIGRATION_OWN_STATE_READER.DRIVER});
    return rows[LOCAL_NUM_ZERO] || null;
  }

  // The driver's read of the migration's partition rows: another raft group,
  // served by its leader.
  async getPartitionMigrationRows(migrationId) {
    return readOwnState(this, {tableName: TABLES.SCHEMA_MIGRATION_PARTITIONS,
      sql: MIGRATION_SQL.SELECT_PARTITION_MIGRATIONS, params: [migrationId],
      reader: MIGRATION_OWN_STATE_READER.LEADER_SERVED});
  }

  async executeReadSql(sql, params = [], options = {}) {
    const result = await this.executeSql(sql, params, options);
    if (!Array.isArray(result.rows)) {
      const error = new Error(MIGRATION_ERROR_MSG.READ_UNAVAILABLE);
      error.code = MIGRATION_ERROR_CODE.STORAGE_UNAVAILABLE;
      error.retryable = true;
      throw error;
    }
    return result;
  }

  async executeSql(sql, params = [], options = {}) {
    const result = await this.sqlCore.executeQuery(sql, params, options);
    if (result?.success !== true) {
      throw storageUnavailableError(result);
    }
    recordOwnCommit(this, result);
    return result;
  }

  async ensureWorkflowRegistered(migrationRow) {
    const migrationId = String(migrationRow?.migration_id || '');
    if (!migrationId) {
      return null;
    }

    const existing = this.workflowCoordinator.getWorkflowById(migrationId);
    if (existing) {
      return existing;
    }

    return this.workflowCoordinator.registerWorkflow({
      workflowId: migrationId,
      ownerKey: migrationId,
      step: migrationRow.current_stage || migrationRow.status,
      status: migrationRow.status,
      tableId: migrationRow.table_id,
      tableName: migrationRow.table_name,
      metadata: {
        migrationType: migrationRow.migration_type,
      },
      createdAt: normalizeInteger(migrationRow.created_at, this.now()),
      updatedAt: normalizeInteger(migrationRow.updated_at, this.now()),
      transitionHistory: [],
    });
  }

  generateMigrationId() {
    return randomUUID();
  }

  isMonotonicStepAllowed(previousStatus, nextStatus, reason = null) {
    const normalizedPrevious = String(previousStatus || '');
    const normalizedNext = String(nextStatus || '');

    if (normalizedPrevious === normalizedNext) {
      return true;
    }

    // FAILED from PENDING: every partition ALTER is issued after its issuer's
    // PENDING -> DUAL_WRITE applied, so a FAILED decided from PENDING that
    // applies leaves no partition changed. FAILED from DUAL_WRITE only for the
    // settlement reason (owner direction 2026-12-05 set 6, instruction 4):
    // every partition of the committed set refused the ALTER at apply, so no
    // partition changed either. Any other failure from DUAL_WRITE on is an
    // attempt record and the migration is recovered forward.
    if (normalizedNext === MIGRATION_STATUS.FAILED) {
      return normalizedPrevious === MIGRATION_STATUS.PENDING ||
        (normalizedPrevious === MIGRATION_STATUS.DUAL_WRITE &&
          reason === MIGRATION_STAGE_REASON.STEP_REFUSED_SETTLED);
    }

    const previousIndex = mapStageIndex(normalizedPrevious);
    const nextIndex = mapStageIndex(normalizedNext);
    if (previousIndex < LOCAL_NUM_ZERO || nextIndex < LOCAL_NUM_ZERO) {
      return false;
    }
    return nextIndex > previousIndex;
  }

  /**
   * The change against the bound source, before the claim: ADD of a column
   * the source has, DROP / RENAME / ALTER TYPE of one it lacks, RENAME onto a
   * name it has; and a RENAME or DROP of a column a catalog part names that
   * the cutover cannot rewrite in its one compare-and-set (a CHECK text; for
   * DROP the key or a UNIQUE constraint; an index row of the table), and any
   * change of a global index's own table: refused, typed, final; no row or
   * lane written. The index rows are read by the admission's table-read
   * route; that read unavailable is its retryable refusal. Every other
   * refusal (types, dialect) is the storage engine's, settled by the migration
   * settlement rule. A CREATE INDEX racing the ALTER is not excluded here.
   * @param {string} sourceSchemaDefinition - The bound source bytes.
   * @param {Object} alterSpec
   * @param {Object} tableMetadata - The tables row admission read.
   * @return {Promise<void>}
   */
  async assertSpecAgainstSource(sourceSchemaDefinition, alterSpec, tableMetadata) {
    const sourceSchema = parseJsonSafe(sourceSchemaDefinition, {}) || {};
    const sourceColumns = Array.isArray(sourceSchema.columns) ? sourceSchema.columns : [];
    const hasColumn = (name) => sourceColumns.some((c) => sameSqliteIdentifier(c?.name, name));
    const operation = alterSpec || {};
    const adds = operation.migrationType === MIGRATION_TYPE.ADD_COLUMN;
    const renamesOntoExisting = operation.migrationType === MIGRATION_TYPE.RENAME_COLUMN &&
      hasColumn(operation.newColumnName);
    if (adds === hasColumn(operation.columnName) || renamesOntoExisting) {
      throw admissionError(MIGRATION_ERROR_CODE.SPEC_INVALID_FOR_SOURCE,
        `${MIGRATION_ERROR_MSG.SPEC_INVALID_FOR_SOURCE_PREFIX}` +
        `${operation.migrationType} ${operation.columnName}` +
        `${renamesOntoExisting ? ` -> ${operation.newColumnName}` : LOCAL_STR_EMPTY}`,
        {retryable: false});
    }
    const reason = sourceReferenceBlocking(sourceSchema, operation) ??
      await this.readIndexReferenceBlocking(sourceSchema, operation, tableMetadata);
    if (reason) {
      throw catalogReferenceRefusal(operation, reason);
    }
  }

  // The table's index row naming a renamed or dropped column (the reason
  // text), or null; read only for a RENAME or DROP.
  async readIndexReferenceBlocking(sourceSchema, operation, tableMetadata) {
    if (operation.migrationType !== MIGRATION_TYPE.RENAME_COLUMN &&
        operation.migrationType !== MIGRATION_TYPE.DROP_COLUMN) {
      return null;
    }
    const read = await this.executeReadSql(MIGRATION_SQL.SELECT_TABLE_INDEX_COLUMNS,
      [tableMetadata?.table_id], {});
    return indexReferenceBlocking(read.rows, sourceSchema, operation);
  }

  // The target catalog bytes carry the migration's stamp, replacing the
  // predecessor's: a catalog that went back to byte-identical columns (ADD x,
  // then DROP x) still differs from every earlier version. The target is the
  // whole post-cutover record: the schema and the partition key derived from
  // its key columns as CREATE TABLE derives it; a RENAME rewrites every name
  // the schema keeps of the column (admission refuses the rest).
  buildTargetSchema(sourceSchemaDefinition, alterSpec, migrationId) {
    const sourceSchema = parseJsonSafe(sourceSchemaDefinition, {});
    const sourceColumns = Array.isArray(sourceSchema?.columns) ?
      sourceSchema.columns.map((column) => ({...column})) :
      [];
    const nextSchema = {
      ...sourceSchema,
      columns: sourceColumns,
      [MIGRATION_CATALOG_STAMP_KEY]: migrationId,
    };

    const operation = alterSpec || {};
    if (operation.migrationType === MIGRATION_TYPE.ADD_COLUMN) {
      // CREATE TABLE's own column metadata for the same definition.
      nextSchema.columns.push(buildColumnMetadata(operation.columnDefinition));
    } else if (operation.migrationType === MIGRATION_TYPE.DROP_COLUMN) {
      nextSchema.columns = nextSchema.columns.filter(
        (column) => !sameSqliteIdentifier(column.name, operation.columnName),
      );
    } else if (operation.migrationType === MIGRATION_TYPE.RENAME_COLUMN) {
      nextSchema.columns = nextSchema.columns.map((column) => {
        if (!sameSqliteIdentifier(column.name, operation.columnName)) {
          return column;
        }
        return {
          ...column,
          name: operation.newColumnName,
        };
      });
      if (Array.isArray(sourceSchema?.primaryKey)) {
        nextSchema.primaryKey = renamedNames(sourceSchema.primaryKey, operation);
      }
      if (Array.isArray(sourceSchema?.tableConstraints)) {
        nextSchema.tableConstraints =
          renamedConstraints(sourceSchema.tableConstraints, operation);
      }
    } else if (operation.migrationType === MIGRATION_TYPE.ALTER_COLUMN_TYPE) {
      nextSchema.columns = nextSchema.columns.map((column) => {
        if (!sameSqliteIdentifier(column.name, operation.columnName)) {
          return column;
        }
        return {
          ...column,
          type: operation.dataType,
        };
      });
    }

    // Admission builds the target before the lane claim and any partition step,
    // so an unrenderable or keyless target is refused before either.
    assertTargetRenders(nextSchema, operation);
    targetPartitionKey(nextSchema, operation);
    return {
      schema: nextSchema,
      alterSpec: cloneJson(operation),
    };
  }

  resolveAlterSpecFromMigration(migrationRow) {
    const targetPayload = parseJsonSafe(migrationRow?.target_schema, {});
    const alterSpec = targetPayload?.alterSpec || null;
    if (alterSpec && typeof alterSpec === LOCAL_STR_OBJECT) {
      return alterSpec;
    }
    return {
      migrationType: migrationRow?.migration_type || null,
      sql: null,
    };
  }

  // A stage transition is a compare-and-set on `options.decidedFromStatus`:
  // the status the calling advancer decided the transition from, which no
  // read made here replaces. The monotonic check is made against it; the
  // UPDATE applies only while the migration is still in it.
  async transitionMigrationStage(migrationId, nextStage, reason, options = {}) {
    const previousStage = options.decidedFromStatus;
    if (!previousStage) {
      throw new Error(
        `${MIGRATION_ERROR_MSG.DECIDED_FROM_STATUS_REQUIRED}${migrationId} -> ${nextStage}`,
      );
    }
    const migrationRow = await this.getMigrationById(migrationId);
    if (!migrationRow) {
      throw new Error(`${MIGRATION_ERROR_MSG.MIGRATION_NOT_FOUND}: ${migrationId}`);
    }

    if (!this.isMonotonicStepAllowed(previousStage, nextStage, reason)) {
      throw new Error(
        `${MIGRATION_ERROR_MSG.INVALID_STAGE_TRANSITION_PREFIX}` +
        `${previousStage} -> ${nextStage}`,
      );
    }

    await this.ensureWorkflowRegistered(migrationRow);
    await this.workflowCoordinator.transitionStep(
      migrationId,
      {
        nextStep: nextStage,
        reason,
        metadata: {
          previous_stage: previousStage,
          next_stage: nextStage,
          reason,
          timestamp: this.now(),
        },
      },
      {
        status: nextStage,
      },
    );

    const updatedAt = this.now();
    const completedAt = options.completedAt !== undefined ?
      options.completedAt :
      (nextStage === MIGRATION_STATUS.COMPLETED ? updatedAt : null);
    const errorMessage = Object.prototype.hasOwnProperty.call(
      options,
      'errorMessage',
    ) ? options.errorMessage : null;

    const written = await this.executeSql(
      MIGRATION_SQL.UPDATE_MIGRATION_BY_ID,
      [
        nextStage,
        nextStage,
        errorMessage,
        updatedAt,
        completedAt,
        laneValueFor(nextStage, migrationRow[MIGRATION_COLUMN.TABLE_ID]),
        migrationId,
        previousStage,
      ],
    );
    if (readAffectedRowCount(written) !== LOCAL_NUM_ONE) {
      await this.resolveUnappliedStageTransition(migrationId, previousStage, nextStage);
    }
    if (MIGRATION_TERMINAL_STATUSES.has(String(nextStage))) {
      // Terminal: the lane was released in the UPDATE; the table's
      // transition record is released after it.
      await this.releaseMigrationRecord(migrationRow);
    }

    // An attempt record keeps the status: no progress to persist a line for.
    const log = previousStage === nextStage ? this.logger.debug : this.logger.info;
    log.call(this.logger, MIGRATION_LOG_MSG.STAGE_TRANSITION, {
      migration_id: migrationId,
      previous_stage: previousStage,
      next_stage: nextStage,
      reason,
    });
  }

  // A transition that applied no row (or answered no count, which is not an
  // observation) is decided by the migration's row: the same transition
  // already made by another advancer is done; anything else is superseded.
  async resolveUnappliedStageTransition(migrationId, previousStage, nextStage) {
    const observed = await this.getMigrationById(migrationId);
    if (String(observed?.[MIGRATION_COLUMN.STATUS]) === String(nextStage)) {
      return;
    }
    const error = new Error(
      `${MIGRATION_ERROR_MSG.STAGE_TRANSITION_SUPERSEDED_PREFIX}` +
      `${migrationId} ${previousStage} -> ${nextStage}`,
    );
    error.code = MIGRATION_ERROR_CODE.STAGE_TRANSITION_SUPERSEDED;
    throw error;
  }

  // A partition row's step is a compare-and-set on the row the advancer
  // decided it from (`decidedFromRow`, its snapshot, never a fresh read): the
  // next status (the same status for an attempt record, with its count and
  // error) applies only while the row still holds the decided-from status. A
  // write that applied no row is decided by the row: the same status already
  // there is done; anything else is the typed superseded outcome, which is no
  // progress and is not retried.
  async recordPartitionMigrationStep(decidedFromRow, nextStatus, attempt) {
    const migrationId = String(decidedFromRow.migration_id);
    const partitionId = String(decidedFromRow.partition_id);
    // schema_migration_partitions.status is NOT NULL.
    const decidedFromStatus = String(decidedFromRow.status);
    if (!this.isMonotonicStepAllowed(decidedFromStatus, nextStatus)) {
      throw new Error(
        `${MIGRATION_ERROR_MSG.INVALID_STAGE_TRANSITION_PREFIX}` +
        `${partitionId} ${decidedFromStatus} -> ${nextStatus}`,
      );
    }
    const written = await this.executeSql(
      MIGRATION_SQL.UPDATE_PARTITION_MIGRATION_BY_PK,
      [
        nextStatus,
        attempt.retryCount,
        attempt.errorMessage,
        this.now(),
        migrationId,
        partitionId,
        decidedFromStatus,
      ],
    );
    if (readAffectedRowCount(written) === LOCAL_NUM_ONE) {
      return;
    }
    const observed = await this.getPartitionMigrationRow(migrationId, partitionId);
    if (String(observed?.[MIGRATION_COLUMN.STATUS]) === String(nextStatus)) {
      return;
    }
    const error = new Error(
      `${MIGRATION_ERROR_MSG.STAGE_TRANSITION_SUPERSEDED_PREFIX}` +
      `${migrationId} ${partitionId} ${decidedFromStatus} -> ${nextStatus}`,
    );
    error.code = MIGRATION_ERROR_CODE.STAGE_TRANSITION_SUPERSEDED;
    throw error;
  }

  async getPartitionMigrationRow(migrationId, partitionId) {
    const rows = await this.getPartitionMigrationRows(migrationId);
    return rows.find((row) => String(row.partition_id) === String(partitionId)) || null;
  }

  async executePartitionSql(partitionId, sql, params = [], options = {}) {
    const queryExecutor = this.sqlCore?.queryExecutor || null;
    if (!queryExecutor || typeof queryExecutor.executeOnPartition !== LOCAL_STR_FUNCTION) {
      throw new Error(LOCAL_STR_MIGRATIONCOORDINATOR_REQUIRES_SQLCORE_QU);
    }

    const forRead = options.forRead === true;
    const defaultOptions = forRead ?
      PARTITION_READ_DEFAULT_OPTIONS :
      PARTITION_WRITE_DEFAULT_OPTIONS;
    return queryExecutor.executeOnPartition(
      partitionId,
      sql,
      params,
      defaultOptions.FOR_READ,
      defaultOptions.PREFER_LEADER,
      defaultOptions.PREFER_SAME_LATENCY_GROUP,
      options.executionOptions || {},
    );
  }

  buildExponentialBackoffDelay(retryCount) {
    const boundedRetryCount = Math.max(0, normalizeInteger(retryCount, 0));
    const delay = MIGRATION_DEFAULT.RETRY_BASE_DELAY_MS *
      (2 ** boundedRetryCount);
    return Math.min(delay, MIGRATION_DEFAULT.RETRY_MAX_DELAY_MS);
  }
}

Object.assign(
  MigrationCoordinator.prototype,
  MIGRATION_COORDINATOR_LIFECYCLE_METHODS,
  MIGRATION_COORDINATOR_STAGE_METHODS,
);

export {
  MIGRATION_STAGE_REASON,
  MIGRATION_SQL,
  MigrationCoordinator,
  normalizeInteger,
  parseJsonSafe,
  resolvePartitionIdList,
  sleep,
};
