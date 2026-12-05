import {STATE_ABSENT, readStateField} from '../utils/state-field-read.js';
import {randomUUID} from 'node:crypto';
import {TABLES} from '../constants/index.js';
import {readAffectedRowCount} from '../query/application-database-result.js';
import {DurableWorkflowCoordinator} from '../workflow/durable-workflow-coordinator.js';
import {OperationLane} from '../workflow/operation-lane.js';
import {TimeoutPolicy} from '../workflow/timeout-policy.js';
import {WorkflowStepRunner} from '../workflow/workflow-step-runner.js';
import {
  createMigrationCoordinatorLifecycleMethods,
} from './migration-coordinator-lifecycle-methods.js';
import {
  createMigrationCoordinatorStageMethods,
} from './migration-coordinator-stage-methods.js';
import {
  MIGRATION_CANCELLABLE_STAGES,
  MIGRATION_COLUMN,
  MIGRATION_DEFAULT,
  MIGRATION_ERROR_CODE,
  MIGRATION_ERROR_MSG,
  MIGRATION_LOG_MSG,
  MIGRATION_PARTITION_OPERATION,
  MIGRATION_STAGE_ORDER,
  MIGRATION_STATUS,
  MIGRATION_TERMINAL_STATUSES,
  MIGRATION_TYPE,
} from './migration-constants.js';

const LOCAL_STR_STRING = 'string';
const LOCAL_NUM_ZERO = 0;
const LOCAL_STR_EMPTY = '';
const LOCAL_STR_DQUOTE = '"';
const LOCAL_STR_DQUOTE_DQUOTE = '""';
const LOCAL_STR_NUMBER = 'number';
const LOCAL_STR_BOOLEAN = 'boolean';
const LOCAL_NUM_ONE = 1;
const LOCAL_STR_FUNCTION = 'function';
const LOCAL_STR_SCHEMA_MIGRATION = 'schema-migration';
const LOCAL_STR_SCHEMA_MIGRATION_2 = 'schema_migration';
const LOCAL_STR_OBJECT = 'object';
const LOCAL_STR_MIGRATIONCOORDINATOR_REQUIRES_SQLCORE_QU = 'MigrationCoordinator requires sqlCore.queryExecutor';
const LOCAL_STR_18RRO = 'Migration alter SQL is required for dual-write stage';
const LOCAL_STR_1S5V1 = 'Partition ALTER TABLE failed';
const LOCAL_STR_1A9V5 = 'Missing migration_id for rollback';
const LOCAL_STR_1H4U6 = 'Partition rollback ALTER TABLE failed';
const LOCAL_STR_1D25J = 'Invalid partition retry operation context';
const LOCAL_STR_1UZWJ = 'Missing migration backfill context';
const LOCAL_STR_16VMA = 'Backfill scan failed';
const LOCAL_STR_9U4IH = 'Backfill update failed';
const LOCAL_STR_16VZX = 'Missing migration_id for cutover';
const LOCAL_STR_BEGIN = 'BEGIN';
const LOCAL_STR_COMMIT = 'COMMIT';
const LOCAL_STR_ROLLBACK = 'ROLLBACK';
const LOCAL_STR_15T8X = 'WHERE rowid > ? AND rowid <= ?';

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
  FAILURE: 'migration_failed',
  CANCELLING: 'migration_cancelling',
  CANCELLED: 'migration_cancelled',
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
  SELECT_MIGRATIONS_BY_TABLE:
    `SELECT migration_id, status, current_stage FROM ${TABLES.SCHEMA_MIGRATIONS} ` +
    'WHERE table_id = ?',
  SELECT_PARTITIONS_BY_TABLE:
    `SELECT partition_id FROM ${TABLES.PARTITIONS} WHERE table_id = ?`,
  SELECT_PARTITION_MIGRATIONS:
    `SELECT * FROM ${TABLES.SCHEMA_MIGRATION_PARTITIONS} ` +
    'WHERE migration_id = ? ORDER BY partition_id',
  SELECT_NON_TERMINAL_MIGRATIONS:
    `SELECT * FROM ${TABLES.SCHEMA_MIGRATIONS} ` +
    'WHERE status NOT IN (?, ?, ?)',
  INSERT_MIGRATION:
    `INSERT INTO ${TABLES.SCHEMA_MIGRATIONS} ` +
    '(migration_id, table_id, table_name, migration_type, source_schema, target_schema, ' +
    'status, current_stage, error_message, created_at, updated_at, completed_at) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  INSERT_PARTITION_MIGRATION:
    `INSERT INTO ${TABLES.SCHEMA_MIGRATION_PARTITIONS} ` +
    '(migration_id, partition_id, status, backfill_cursor, retry_count, error_message, updated_at) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?)',
  // A stage transition is a compare-and-set on the status it was decided from.
  UPDATE_MIGRATION_BY_ID:
    `UPDATE ${TABLES.SCHEMA_MIGRATIONS} ` +
    'SET status = ?, current_stage = ?, error_message = ?, updated_at = ?, completed_at = ? ' +
    'WHERE migration_id = ? AND status = ?',
  UPDATE_PARTITION_MIGRATION_BY_PK:
    `UPDATE ${TABLES.SCHEMA_MIGRATION_PARTITIONS} ` +
    'SET status = ?, backfill_cursor = ?, retry_count = ?, error_message = ?, updated_at = ? ' +
    'WHERE migration_id = ? AND partition_id = ?',
  UPDATE_TABLE_SCHEMA_BY_ID:
    `UPDATE ${TABLES.TABLES} ` +
    'SET schema_definition = ?, updated_at = ? WHERE table_id = ?',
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

function quoteIdentifier(identifier) {
  return `"${String(identifier || LOCAL_STR_EMPTY).replaceAll(LOCAL_STR_DQUOTE, LOCAL_STR_DQUOTE_DQUOTE)}"`;
}

function normalizeInteger(value, fallback = LOCAL_NUM_ZERO) {
  return Number.isFinite(value) ?
    Math.floor(value) :
    fallback;
}

function formatBackfillCursor(value) {
  if (!Number.isFinite(value)) {
    return null;
  }
  return String(Math.floor(value));
}

function parseBackfillCursor(value) {
  const parsed = Number.parseInt(String(value || ''), 10);
  if (!Number.isFinite(parsed) || parsed < LOCAL_NUM_ZERO) {
    return LOCAL_NUM_ZERO;
  }
  return parsed;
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

function resolveDefaultLiteral(value) {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === LOCAL_STR_NUMBER) {
    return value;
  }
  if (typeof value === LOCAL_STR_BOOLEAN) {
    return value ? LOCAL_NUM_ONE : LOCAL_NUM_ZERO;
  }
  return String(value);
}

const MIGRATION_COORDINATOR_LIFECYCLE_METHODS =
  createMigrationCoordinatorLifecycleMethods({
    LOCAL_NUM_ZERO,
    LOCAL_STR_EMPTY,
    MIGRATION_CANCELLABLE_STAGES,
    MIGRATION_ERROR_MSG,
    MIGRATION_LOG_MSG,
    MIGRATION_SQL,
    MIGRATION_STAGE_REASON,
    MIGRATION_STATUS,
    MIGRATION_TERMINAL_STATUSES,
    TABLES,
    isStageTransitionSuperseded,
    resolvePartitionIdList,
  });

const MIGRATION_COORDINATOR_STAGE_METHODS =
  createMigrationCoordinatorStageMethods({
    LOCAL_NUM_ONE,
    LOCAL_NUM_ZERO,
    LOCAL_STR_15T8X,
    LOCAL_STR_16VMA,
    LOCAL_STR_16VZX,
    LOCAL_STR_18RRO,
    LOCAL_STR_1A9V5,
    LOCAL_STR_1D25J,
    LOCAL_STR_1H4U6,
    LOCAL_STR_1S5V1,
    LOCAL_STR_1UZWJ,
    LOCAL_STR_9U4IH,
    LOCAL_STR_BEGIN,
    LOCAL_STR_COMMIT,
    LOCAL_STR_EMPTY,
    LOCAL_STR_NUMBER,
    LOCAL_STR_ROLLBACK,
    MIGRATION_COLUMN,
    MIGRATION_DEFAULT,
    MIGRATION_ERROR_MSG,
    MIGRATION_LOG_MSG,
    MIGRATION_PARTITION_OPERATION,
    MIGRATION_SQL,
    MIGRATION_STAGE_REASON,
    MIGRATION_STATUS,
    MIGRATION_TERMINAL_STATUSES,
    MIGRATION_TYPE,
    formatBackfillCursor,
    isStageTransitionSuperseded,
    mapStageIndex,
    normalizeInteger,
    parseBackfillCursor,
    parseJsonSafe,
    quoteIdentifier,
    resolveDefaultLiteral,
    sleep,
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

    this.transactionCoordinator = options.transactionCoordinator || null;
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
    this.cancellationRequestedByMigrationId = new Set();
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

  async findActiveMigrationByTableId(tableId) {
    const result = await this.executeReadSql(
      MIGRATION_SQL.SELECT_MIGRATIONS_BY_TABLE,
      [tableId],
      {},
    );
    return result.rows.find((row) => {
      // schema_migrations.status is NOT NULL.
      return !MIGRATION_TERMINAL_STATUSES.has(String(row.status));
    }) || null;
  }

  async hasActiveMigrationForTable(tableId) {
    const activeMigration = await this.findActiveMigrationByTableId(tableId);
    return activeMigration !== null;
  }

  async getMigrationById(migrationId) {
    const result = await this.executeReadSql(
      MIGRATION_SQL.SELECT_MIGRATION_BY_ID,
      [migrationId],
      {},
    );
    return result.rows[LOCAL_NUM_ZERO] || null;
  }

  async getPartitionMigrationRows(migrationId) {
    const result = await this.executeReadSql(
      MIGRATION_SQL.SELECT_PARTITION_MIGRATIONS,
      [migrationId],
      {},
    );
    return result.rows;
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
      const detail =
        typeof result?.error === LOCAL_STR_STRING && result.error.length > 0 ?
          result.error :
          MIGRATION_ERROR_MSG.READ_UNAVAILABLE;
      const error = new Error(detail);
      error.code = MIGRATION_ERROR_CODE.STORAGE_UNAVAILABLE;
      if (typeof result?.errorCode === LOCAL_STR_STRING) {
        error.sourceErrorCode = result.errorCode;
      }
      error.retryable = true;
      throw error;
    }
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

  isMonotonicTransitionAllowed(previousStatus, nextStatus) {
    const normalizedPrevious = String(previousStatus || '');
    const normalizedNext = String(nextStatus || '');

    if (normalizedPrevious === normalizedNext) {
      return true;
    }

    if (normalizedNext === MIGRATION_STATUS.FAILED ||
        normalizedNext === MIGRATION_STATUS.CANCELLING) {
      return !MIGRATION_TERMINAL_STATUSES.has(normalizedPrevious);
    }

    if (normalizedPrevious === MIGRATION_STATUS.CANCELLING &&
        normalizedNext === MIGRATION_STATUS.CANCELLED) {
      return true;
    }

    const previousIndex = mapStageIndex(normalizedPrevious);
    const nextIndex = mapStageIndex(normalizedNext);
    if (previousIndex < LOCAL_NUM_ZERO || nextIndex < LOCAL_NUM_ZERO) {
      return false;
    }
    return nextIndex > previousIndex;
  }

  buildTargetSchema(sourceSchemaDefinition, alterSpec) {
    const sourceSchema = parseJsonSafe(sourceSchemaDefinition, {});
    const sourceColumns = Array.isArray(sourceSchema?.columns) ?
      sourceSchema.columns.map((column) => ({...column})) :
      [];
    const nextSchema = {
      ...sourceSchema,
      columns: sourceColumns,
    };

    const operation = alterSpec || {};
    if (operation.migrationType === MIGRATION_TYPE.ADD_COLUMN) {
      nextSchema.columns.push({
        name: operation.columnName,
        type: operation.dataType,
        default: operation.defaultValue ?? null,
      });
    } else if (operation.migrationType === MIGRATION_TYPE.DROP_COLUMN) {
      nextSchema.columns = nextSchema.columns.filter(
        (column) => column.name !== operation.columnName,
      );
    } else if (operation.migrationType === MIGRATION_TYPE.RENAME_COLUMN) {
      nextSchema.columns = nextSchema.columns.map((column) => {
        if (column.name !== operation.columnName) {
          return column;
        }
        return {
          ...column,
          name: operation.newColumnName,
        };
      });
    } else if (operation.migrationType === MIGRATION_TYPE.ALTER_COLUMN_TYPE) {
      nextSchema.columns = nextSchema.columns.map((column) => {
        if (column.name !== operation.columnName) {
          return column;
        }
        return {
          ...column,
          type: operation.dataType,
        };
      });
    }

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

    if (!this.isMonotonicTransitionAllowed(previousStage, nextStage)) {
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
        migrationId,
        previousStage,
      ],
    );
    if (readAffectedRowCount(written) !== LOCAL_NUM_ONE) {
      await this.resolveUnappliedStageTransition(migrationId, previousStage, nextStage);
    }

    this.logger.info(MIGRATION_LOG_MSG.STAGE_TRANSITION, {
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

  async updatePartitionMigration(migrationId, partitionId, updates = {}) {
    const row = await this.getPartitionMigrationRow(migrationId, partitionId);
    if (!row) {
      // No partition migration row: the update by primary key has nothing
      // to change, and no status is invented for it.
      return;
    }
    // An update without a status keeps the row's (NOT NULL) status.
    const requestedStatus = readStateField(updates.status);
    const status = requestedStatus === STATE_ABSENT ? row.status : requestedStatus;
    const backfillCursor = Object.prototype.hasOwnProperty.call(
      updates,
      'backfill_cursor',
    ) ? updates.backfill_cursor : (row.backfill_cursor || null);
    const retryCount = Object.prototype.hasOwnProperty.call(
      updates,
      'retry_count',
    ) ? updates.retry_count : normalizeInteger(row.retry_count, 0);
    const errorMessage = Object.prototype.hasOwnProperty.call(
      updates,
      'error_message',
    ) ? updates.error_message : (row.error_message || null);

    await this.executeSql(
      MIGRATION_SQL.UPDATE_PARTITION_MIGRATION_BY_PK,
      [
        status,
        backfillCursor,
        retryCount,
        errorMessage,
        this.now(),
        migrationId,
        partitionId,
      ],
    );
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

  shouldStopForCancellation(migrationId) {
    return this.cancellationRequestedByMigrationId.has(String(migrationId || LOCAL_STR_EMPTY));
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
  formatBackfillCursor,
  normalizeInteger,
  parseBackfillCursor,
  parseJsonSafe,
  quoteIdentifier,
  resolveDefaultLiteral,
  resolvePartitionIdList,
  sleep,
};
