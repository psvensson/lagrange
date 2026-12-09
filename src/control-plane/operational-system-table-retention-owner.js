import {
  INITIAL_PARTITION_IDS,
  SYSTEM_TABLE_NAME,
} from '../bootstrap/system-table-schemas-constants.js';
import {resolveTimeSource} from '../time/time-source.js';
import {PRESSURE_WORK_CLASS} from './pressure-governor.js';
import {CONTROL_PLANE_READINESS_DIMENSION} from './control-plane-readiness-constants.js';
import {
  OWNER_FACT_STATE,
  ownerFactRows,
  readOwnerFact,
} from './control-plane-owner-fact-read.js';
import {
  OPERATIONAL_RETENTION_DEFAULT,
  OPERATIONAL_RETENTION_ERROR_CODE,
  OPERATIONAL_RETENTION_ERROR_MSG,
  OPERATIONAL_RETENTION_LOG_MSG,
  OPERATIONAL_RETENTION_SQL,
  RETENTION_AUTHORITY_STATE,
  RETENTION_LEADERSHIP_STATE,
  RETENTION_SWEEP_OUTCOME,
  RETENTION_TABLE_OUTCOME,
  RETENTION_TARGET_TABLES,
} from './operational-system-table-retention-constants.js';
import {
  buildRetentionTableOutcome,
  buildSqlPlaceholders,
} from './operational-system-table-retention-safety.js';
import {
  pruneControlPlanePublications,
  pruneReplicaOperations,
  pruneStorageReservations,
} from './operational-system-table-retention-cluster-pruners.js';
import {
  pruneSchemaMigrationPartitions,
  pruneSchemaOperations,
  pruneSqlTransactionParticipants,
  pruneSqlTransactions,
  pruneSqlWriteOperations,
  pruneWasmOperations,
} from './operational-system-table-retention-workload-pruners.js';

const ZERO_RAFT_POSITION = 0;
const SQL_OR_SEPARATOR = ' OR ';
const EMPTY_ERROR_DETAIL = 'Operational retention query failed';
const BACKGROUND_QUERY_OPTIONS = Object.freeze({
  workClass: PRESSURE_WORK_CLASS.BACKGROUND,
  allowCoalescing: false,
});

const TABLE_PRUNER_BY_TABLE = Object.freeze({
  [SYSTEM_TABLE_NAME.REPLICA_OPERATIONS]: pruneReplicaOperations,
  [SYSTEM_TABLE_NAME.STORAGE_RESERVATIONS]: pruneStorageReservations,
  [SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS]: pruneControlPlanePublications,
  [SYSTEM_TABLE_NAME.SQL_TRANSACTION_PARTICIPANTS]: pruneSqlTransactionParticipants,
  [SYSTEM_TABLE_NAME.SQL_WRITE_OPERATIONS]: pruneSqlWriteOperations,
  [SYSTEM_TABLE_NAME.SQL_TRANSACTIONS]: pruneSqlTransactions,
  [SYSTEM_TABLE_NAME.SCHEMA_OPERATIONS]: pruneSchemaOperations,
  [SYSTEM_TABLE_NAME.SCHEMA_MIGRATION_PARTITIONS]: pruneSchemaMigrationPartitions,
  [SYSTEM_TABLE_NAME.WASM_OPERATIONS]: pruneWasmOperations,
});

function normalizePositiveInteger(value, defaultValue, minimum = 1) {
  if (!Number.isFinite(value)) {
    return defaultValue;
  }
  const normalized = Math.floor(value);
  return normalized >= minimum ? normalized : defaultValue;
}

function normalizeNonNegativeInteger(value, defaultValue) {
  if (!Number.isFinite(value)) {
    return defaultValue;
  }
  const normalized = Math.floor(value);
  return normalized >= 0 ? normalized : defaultValue;
}

function createRetentionError(code, message, detail = null) {
  const error = new Error(message);
  error.code = code;
  if (detail !== null) {
    error.detail = detail;
  }
  return error;
}

function bindLeadershipResolver(options) {
  if (options.isTableWriteLeader) {
    return options.isTableWriteLeader;
  }
  const cdc = options.cdcIntegrationService;
  if (cdc) {
    return (tableName) => cdc.canWriteSystemTableLocally(tableName) === true;
  }
  return null;
}

function resolveTargetTables(options) {
  return Array.isArray(options.targetTables) && options.targetTables.length > 0 ?
    Object.freeze([...options.targetTables]) :
    RETENTION_TARGET_TABLES;
}

function initializeDeletedCounters(targetTables) {
  const counters = Object.create(null);
  for (const tableName of targetTables) {
    counters[tableName] = 0;
  }
  return counters;
}

function noPriorFloorForTable(tableName) {
  return Object.freeze({
    partitionId: INITIAL_PARTITION_IDS[tableName],
    index: ZERO_RAFT_POSITION,
    term: ZERO_RAFT_POSITION,
  });
}

function unrefTimerHandle(handle) {
  handle?.unref?.();
}

function countPropagatedDeleteRows(deleteResult) {
  return Number.isFinite(deleteResult?.partitionResult?.affectedRows) ?
    deleteResult.partitionResult.affectedRows :
    1;
}

function countQueryDeleteRows(deleteResult, selectedCount) {
  return Number.isFinite(deleteResult?.affectedRows) ?
    deleteResult.affectedRows :
    selectedCount;
}

/**
 * Leader-driven, bounded-batch operational system-table retention owner.
 *
 * Prunes settled operational rows across system tables exclusively on each
 * target table's live Raft leader, failing closed whenever cross-table
 * owner-fact authority cannot be established.
 */
class OperationalSystemTableRetentionOwner {
  constructor(options = {}) {
    this.gateway = options.controlPlaneSystemTableGateway ?? null;
    if (!this.gateway) {
      throw createRetentionError(
        OPERATIONAL_RETENTION_ERROR_CODE.GATEWAY_REQUIRED,
        OPERATIONAL_RETENTION_ERROR_MSG.GATEWAY_REQUIRED,
      );
    }
    this.leadershipResolver = bindLeadershipResolver(options);
    this.timeSource = resolveTimeSource(options);
    this.logger = options.logger ?? console;
    this.intervalMs = normalizePositiveInteger(
      options.intervalMs,
      OPERATIONAL_RETENTION_DEFAULT.INTERVAL_MS,
    );
    this.initialDelayMs = normalizeNonNegativeInteger(
      options.initialDelayMs,
      OPERATIONAL_RETENTION_DEFAULT.INITIAL_DELAY_MS,
    );
    this.retentionMs = normalizeNonNegativeInteger(
      options.retentionMs,
      OPERATIONAL_RETENTION_DEFAULT.RETENTION_MS,
    );
    this.batchSize = normalizePositiveInteger(
      options.batchSize,
      OPERATIONAL_RETENTION_DEFAULT.BATCH_SIZE,
    );
    this.maxScanPagesPerSweep = normalizePositiveInteger(
      options.maxScanPagesPerSweep,
      OPERATIONAL_RETENTION_DEFAULT.MAX_SCAN_PAGES_PER_SWEEP,
    );
    this.publicationRetainEpochs = normalizePositiveInteger(
      options.publicationRetainEpochs,
      OPERATIONAL_RETENTION_DEFAULT.PUBLICATION_RETAIN_EPOCHS,
    );
    this.authoritativeReadTimeoutMs = normalizePositiveInteger(
      options.authoritativeReadTimeoutMs,
      OPERATIONAL_RETENTION_DEFAULT.AUTHORITATIVE_READ_TIMEOUT_MS,
    );
    this.targetTables = resolveTargetTables(options);

    this.started = false;
    this.stopped = false;
    this.isSweeping = false;
    this.initialTimer = null;
    this.sweepTimer = null;
    this.replicaOpsCursor = null;
    this.migrationPartitionsCursor = null;
    this.sweepCount = 0;
    this.lastSweepAtMs = null;
    this.totalDeleted = 0;
    this.skippedAuthorityUnavailableCount = 0;
    this.deletedByTable = initializeDeletedCounters(this.targetTables);
  }

  start() {
    if (this.started && !this.stopped) {
      return;
    }
    this.stopped = false;
    this.started = true;
    const triggerSweep = () => {
      if (this.stopped) {
        return;
      }
      this.runSweep().catch((error) => {
        this.logger.warn(OPERATIONAL_RETENTION_LOG_MSG.SWEEP_FAILED, {
          error: error?.message ?? String(error),
        });
      });
    };
    this.initialTimer = this.timeSource.setTimeout(() => {
      this.initialTimer = null;
      triggerSweep();
    }, this.initialDelayMs);
    unrefTimerHandle(this.initialTimer);

    this.sweepTimer = this.timeSource.setInterval(triggerSweep, this.intervalMs);
    unrefTimerHandle(this.sweepTimer);

    this.logger.info?.(OPERATIONAL_RETENTION_LOG_MSG.STARTED, {
      intervalMs: this.intervalMs,
      retentionMs: this.retentionMs,
      batchSize: this.batchSize,
      publicationRetainEpochs: this.publicationRetainEpochs,
    });
  }

  stop() {
    this.stopped = true;
    this.started = false;
    if (this.initialTimer !== null) {
      this.timeSource.clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.sweepTimer !== null) {
      this.timeSource.clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.replicaOpsCursor = null;
    this.migrationPartitionsCursor = null;
    this.logger.info?.(OPERATIONAL_RETENTION_LOG_MSG.STOPPED);
  }

  shutdown() {
    this.stop();
  }

  resolveTableLeadership(tableName) {
    if (!this.leadershipResolver) {
      return RETENTION_LEADERSHIP_STATE.UNAVAILABLE;
    }
    try {
      return this.leadershipResolver(tableName) === true ?
        RETENTION_LEADERSHIP_STATE.LEADER :
        RETENTION_LEADERSHIP_STATE.NOT_LEADER;
    } catch (error) {
      this.logger.warn(OPERATIONAL_RETENTION_LOG_MSG.TABLE_PRUNE_FAILED, {
        tableName,
        error: error?.message ?? String(error),
      });
      return RETENTION_LEADERSHIP_STATE.UNAVAILABLE;
    }
  }

  isLeaderAndActive(tableName) {
    return !this.stopped &&
      this.resolveTableLeadership(tableName) === RETENTION_LEADERSHIP_STATE.LEADER;
  }

  async runSweep() {
    if (this.stopped) {
      return Object.freeze({
        outcome: RETENTION_SWEEP_OUTCOME.STOPPED,
        totalDeleted: 0,
        tables: Object.freeze({}),
      });
    }
    if (this.isSweeping) {
      return Object.freeze({
        outcome: RETENTION_SWEEP_OUTCOME.ALREADY_RUNNING,
        totalDeleted: 0,
        tables: Object.freeze({}),
      });
    }
    this.isSweeping = true;
    const sweepStartedAt = this.timeSource.now();
    const tableResults = {};
    let sweepDeleted = 0;

    try {
      for (const tableName of this.targetTables) {
        if (this.stopped) {
          tableResults[tableName] = buildRetentionTableOutcome(
            tableName,
            RETENTION_TABLE_OUTCOME.SKIPPED_STOPPED,
          );
          break;
        }
        const tableResult = await this.pruneTable(tableName, sweepStartedAt);
        tableResults[tableName] = tableResult;
        sweepDeleted += tableResult.deleted;
      }
      this.sweepCount += 1;
      this.lastSweepAtMs = this.timeSource.now();
      this.totalDeleted += sweepDeleted;
      return Object.freeze({
        outcome: this.stopped ?
          RETENTION_SWEEP_OUTCOME.STOPPED :
          RETENTION_SWEEP_OUTCOME.COMPLETED,
        totalDeleted: sweepDeleted,
        durationMs: this.lastSweepAtMs - sweepStartedAt,
        tables: Object.freeze(tableResults),
      });
    } finally {
      this.isSweeping = false;
    }
  }

  recordTablePruneOutcome(tableName, result) {
    if (result.deleted > 0) {
      this.deletedByTable[tableName] =
        (this.deletedByTable[tableName] ?? 0) + result.deleted;
      this.logger.info?.(OPERATIONAL_RETENTION_LOG_MSG.TABLE_PRUNED, {
        tableName,
        deleted: result.deleted,
      });
    }
    if (result.outcome === RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE) {
      this.skippedAuthorityUnavailableCount += 1;
    }
    return result;
  }

  async pruneTable(tableName, nowMs = this.timeSource.now()) {
    if (this.stopped) {
      return buildRetentionTableOutcome(
        tableName,
        RETENTION_TABLE_OUTCOME.SKIPPED_STOPPED,
      );
    }
    if (this.resolveTableLeadership(tableName) !== RETENTION_LEADERSHIP_STATE.LEADER) {
      return buildRetentionTableOutcome(
        tableName,
        RETENTION_TABLE_OUTCOME.SKIPPED_NOT_LEADER,
      );
    }
    const pruner = TABLE_PRUNER_BY_TABLE[tableName];
    if (!pruner) {
      return buildRetentionTableOutcome(
        tableName,
        RETENTION_TABLE_OUTCOME.NO_CANDIDATES,
      );
    }
    try {
      const result = await pruner(this, nowMs - this.retentionMs);
      return this.recordTablePruneOutcome(tableName, result);
    } catch (error) {
      const message = error?.message ?? String(error);
      this.logger.warn(OPERATIONAL_RETENTION_LOG_MSG.TABLE_PRUNE_FAILED, {
        tableName,
        error: message,
      });
      return buildRetentionTableOutcome(tableName, RETENTION_TABLE_OUTCOME.FAILED, 0, {
        error: message,
      });
    }
  }

  async readOwnerFactTable(tableName, sql, params = []) {
    const answer = await readOwnerFact(
      (targetTable, statement, values, readOptions) =>
        this.gateway.readAuthoritativeRows(targetTable, statement, values, {
          ...readOptions,
          workClass: PRESSURE_WORK_CLASS.BACKGROUND,
        }),
      {
        tableName,
        sql,
        params,
        floor: noPriorFloorForTable(tableName),
        deadline: {timeoutMs: this.authoritativeReadTimeoutMs},
        routingReadinessDimension:
          CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_WRITABLE,
      },
    );
    if (answer.state !== OWNER_FACT_STATE.READY) {
      return {
        state: RETENTION_AUTHORITY_STATE.UNAVAILABLE,
        rows: [],
        error: answer.reason ?? EMPTY_ERROR_DETAIL,
      };
    }
    return {
      state: RETENTION_AUTHORITY_STATE.READY,
      rows: ownerFactRows(answer),
      error: null,
    };
  }

  async deletePropagatedRowsBounded(tableName, whereClauses) {
    let deleted = 0;
    for (const whereClause of whereClauses) {
      if (!this.isLeaderAndActive(tableName)) {
        break;
      }
      const deleteResult = await this.gateway.deleteSystemTableRow(
        tableName,
        whereClause,
        BACKGROUND_QUERY_OPTIONS,
      );
      if (deleteResult?.success !== true) {
        throw createRetentionError(
          OPERATIONAL_RETENTION_ERROR_CODE.DELETE_FAILED,
          deleteResult?.error ?? EMPTY_ERROR_DETAIL,
          {tableName, whereClause},
        );
      }
      deleted += countPropagatedDeleteRows(deleteResult);
    }
    return deleted;
  }

  async deleteNonPropagatedBySingleKey(tableName, keyColumn, keyValues) {
    if (keyValues.length === 0 || !this.isLeaderAndActive(tableName)) {
      return 0;
    }
    const sql = `DELETE FROM ${tableName} WHERE ${keyColumn} ` +
      `IN (${buildSqlPlaceholders(keyValues.length)})`;
    const deleteResult = await this.gateway.executeQuery(
      sql,
      keyValues,
      BACKGROUND_QUERY_OPTIONS,
    );
    if (deleteResult?.success !== true) {
      throw createRetentionError(
        OPERATIONAL_RETENTION_ERROR_CODE.DELETE_FAILED,
        deleteResult?.error ?? EMPTY_ERROR_DETAIL,
        {tableName, count: keyValues.length},
      );
    }
    return countQueryDeleteRows(deleteResult, keyValues.length);
  }

  async deleteNonPropagatedMigrationPartitions(rows) {
    const tableName = SYSTEM_TABLE_NAME.SCHEMA_MIGRATION_PARTITIONS;
    if (rows.length === 0 || !this.isLeaderAndActive(tableName)) {
      return 0;
    }
    const predicates = rows.map(
      () => OPERATIONAL_RETENTION_SQL.MIGRATION_PARTITION_KEY_PREDICATE,
    );
    const params = [];
    for (const row of rows) {
      params.push(row.migration_id, row.partition_id);
    }
    const sql = `DELETE FROM ${tableName} WHERE ${predicates.join(SQL_OR_SEPARATOR)}`;
    const deleteResult = await this.gateway.executeQuery(
      sql,
      params,
      BACKGROUND_QUERY_OPTIONS,
    );
    if (deleteResult?.success !== true) {
      throw createRetentionError(
        OPERATIONAL_RETENTION_ERROR_CODE.DELETE_FAILED,
        deleteResult?.error ?? EMPTY_ERROR_DETAIL,
        {tableName, count: rows.length},
      );
    }
    return countQueryDeleteRows(deleteResult, rows.length);
  }

  getStats() {
    return Object.freeze({
      started: this.started,
      stopped: this.stopped,
      isSweeping: this.isSweeping,
      intervalMs: this.intervalMs,
      retentionMs: this.retentionMs,
      batchSize: this.batchSize,
      publicationRetainEpochs: this.publicationRetainEpochs,
      sweepCount: this.sweepCount,
      lastSweepAtMs: this.lastSweepAtMs,
      totalDeleted: this.totalDeleted,
      skippedAuthorityUnavailableCount: this.skippedAuthorityUnavailableCount,
      deletedByTable: Object.freeze({...this.deletedByTable}),
    });
  }
}

export {
  OPERATIONAL_RETENTION_DEFAULT,
  OperationalSystemTableRetentionOwner,
  RETENTION_SWEEP_OUTCOME,
  RETENTION_TABLE_OUTCOME,
};
