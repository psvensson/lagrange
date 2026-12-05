import {readStateField} from '../utils/state-field-read.js';
import {
  QUERY_ERROR_CODE,
  QUERY_ERROR_MSG,
} from '../query/query-constants.js';
import {isSystemTableName} from
  '../bootstrap/system-table-schema-shared-constants.js';
import {
  MIGRATION_ADVANCE_STAGE_NAME,
  MIGRATION_ERROR_CODE,
  MIGRATION_ERROR_MSG,
  MIGRATION_LOG_CODE,
} from './migration-constants.js';

const LOCAL_STR_CONSTRUCTOR = 'constructor';

function assertWritableMigrationTable(tableId, tableMetadata = null) {
  if (isSystemTableName(tableId) ||
      isSystemTableName(tableMetadata?.table_name) ||
      isSystemTableName(tableMetadata?.table_id)) {
    const error = new Error(QUERY_ERROR_MSG.SYSTEM_TABLE_WRITE_REFUSED);
    error.code = QUERY_ERROR_CODE.SYSTEM_TABLE_WRITE_REFUSED;
    throw error;
  }
}

function createMigrationCoordinatorLifecycleMethods(deps = {}) {
  const {
    LOCAL_NUM_ZERO,
    LOCAL_STR_EMPTY,
    MIGRATION_CANCELLABLE_STAGES,
    MIGRATION_LOG_MSG,
    MIGRATION_SQL,
    MIGRATION_STAGE_REASON,
    MIGRATION_STATUS,
    MIGRATION_TERMINAL_STATUSES,
    TABLES,
    isStageTransitionSuperseded,
    resolvePartitionIdList,
  } = deps;

  // The stages of the advance loop: each names itself and lists the statuses
  // this advancer can itself have the migration in while it works there; its
  // failure may fail the migration only there. The window after a stage
  // returns and before the next stage's first transition belongs to the stage
  // being entered: it adds that stage's entry status to the stage just run, and
  // not the entered stage's working status, which only another advancer can
  // have set.
  const STAGE_NAME = MIGRATION_ADVANCE_STAGE_NAME;
  const ADVANCE_STAGE = Object.freeze({
    NONE: Object.freeze({name: STAGE_NAME.NONE, statuses: Object.freeze([])}),
    DUAL_WRITE: Object.freeze({name: STAGE_NAME.DUAL_WRITE, statuses: Object.freeze([
      MIGRATION_STATUS.PENDING, MIGRATION_STATUS.DUAL_WRITE])}),
    DUAL_WRITE_TO_BACKFILL: Object.freeze({name: STAGE_NAME.DUAL_WRITE_TO_BACKFILL,
      statuses: Object.freeze([MIGRATION_STATUS.PENDING, MIGRATION_STATUS.DUAL_WRITE,
        MIGRATION_STATUS.DUAL_WRITE_COMPLETE])}),
    BACKFILL: Object.freeze({name: STAGE_NAME.BACKFILL, statuses: Object.freeze([
      MIGRATION_STATUS.DUAL_WRITE_COMPLETE, MIGRATION_STATUS.BACKFILL])}),
    BACKFILL_TO_CUTOVER: Object.freeze({name: STAGE_NAME.BACKFILL_TO_CUTOVER,
      statuses: Object.freeze([MIGRATION_STATUS.DUAL_WRITE_COMPLETE,
        MIGRATION_STATUS.BACKFILL, MIGRATION_STATUS.BACKFILL_COMPLETE])}),
    CUTOVER: Object.freeze({name: STAGE_NAME.CUTOVER, statuses: Object.freeze([
      MIGRATION_STATUS.BACKFILL_COMPLETE, MIGRATION_STATUS.CUTOVER_PENDING])}),
  });

  // The failure's own message; a thrown value that is not an Error is its string.
  function describeAdvanceFailure(error) {
    return error instanceof Error ? error.message : String(error);
  }

  // The failure a stage raised did not fail the migration because another
  // advancer had moved it out of the stage's statuses: say so, once, with the
  // stable code, the stage, the live status and the failure's text.
  function warnAdvanceFailureNotRecorded(logger, details) {
    logger.warn(MIGRATION_LOG_MSG.ADVANCE_FAILURE_NOT_RECORDED, {
      code: MIGRATION_LOG_CODE.ADVANCE_FAILURE_NOT_RECORDED,
      migration_id: details.migrationId,
      stage: details.stage,
      live_status: details.liveStatus,
      failure: describeAdvanceFailure(details.error),
    });
  }

  // The advance's failure could not be recorded because the migration could
  // not be read or the FAILED write failed: typed, with the failure it could not
  // record as the cause and the read or write error's text in the message.
  function unrecordedAdvanceFailure(migrationId, failure, recordingError) {
    const error = new Error(
      `${MIGRATION_ERROR_MSG.ADVANCE_FAILURE_UNRECORDED_PREFIX}` +
      `${migrationId}: ${describeAdvanceFailure(recordingError)}`,
      {cause: failure},
    );
    error.code = MIGRATION_ERROR_CODE.ADVANCE_FAILURE_UNRECORDED;
    return error;
  }

  class MigrationCoordinatorLifecycleMethods {
    async initiateMigration(tableId, alterSpec) {
      const normalizedTableId = String(tableId || '').trim();
      if (!normalizedTableId) {
        throw new Error('Migration tableId is required');
      }
      assertWritableMigrationTable(normalizedTableId);

      const activeMigration = await this.findActiveMigrationByTableId(
        normalizedTableId,
      );
      if (activeMigration) {
        throw new Error(
          `${MIGRATION_ERROR_MSG.ACTIVE_MIGRATION_CONFLICT_PREFIX}` +
          `${activeMigration.migration_id}`,
        );
      }

      const tableMetadata = await this.resolveTableMetadata(normalizedTableId);
      if (!tableMetadata) {
        throw new Error(`Table not found for migration: ${normalizedTableId}`);
      }
      assertWritableMigrationTable(normalizedTableId, tableMetadata);

      const sourceSchema = String(tableMetadata.schema_definition || '{}');
      const targetPayload = this.buildTargetSchema(sourceSchema, alterSpec);
      const migrationId = this.generateMigrationId();
      const createdAt = this.now();

      await this.executeSql(
        MIGRATION_SQL.INSERT_MIGRATION,
        [
          migrationId,
          tableMetadata.table_id,
          tableMetadata.table_name,
          alterSpec.migrationType,
          sourceSchema,
          JSON.stringify(targetPayload),
          MIGRATION_STATUS.PENDING,
          MIGRATION_STATUS.PENDING,
          null,
          createdAt,
          createdAt,
          null,
        ],
      );

      const partitionRowsFromCache =
        typeof this.systemTableCache.filter === 'function' ?
          this.systemTableCache.filter(TABLES.PARTITIONS, (row) =>
            String(row?.table_id || '') === String(tableMetadata.table_id || ''),
          ) :
          [];
      let partitionIds = resolvePartitionIdList(partitionRowsFromCache);
      if (partitionIds.length === LOCAL_NUM_ZERO) {
        const partitionQueryResult = await this.executeReadSql(
          MIGRATION_SQL.SELECT_PARTITIONS_BY_TABLE,
          [tableMetadata.table_id],
        );
        partitionIds = resolvePartitionIdList(partitionQueryResult.rows);
      }

      for (const partitionId of partitionIds) {
        await this.executeSql(
          MIGRATION_SQL.INSERT_PARTITION_MIGRATION,
          [
            migrationId,
            partitionId,
            MIGRATION_STATUS.PENDING,
            null,
            LOCAL_NUM_ZERO,
            null,
            createdAt,
          ],
        );
      }

      await this.workflowCoordinator.registerWorkflow({
        workflowId: migrationId,
        ownerKey: migrationId,
        step: MIGRATION_STATUS.PENDING,
        status: MIGRATION_STATUS.PENDING,
        tableId: tableMetadata.table_id,
        tableName: tableMetadata.table_name,
        metadata: {
          migrationType: alterSpec.migrationType,
        },
        createdAt,
        updatedAt: createdAt,
        transitionHistory: [],
      });

      this.logger.info(MIGRATION_LOG_MSG.MIGRATION_INITIATED, {
        migration_id: migrationId,
        table_id: tableMetadata.table_id,
        table_name: tableMetadata.table_name,
        migration_type: alterSpec.migrationType,
        partition_count: partitionIds.length,
      });

      return migrationId;
    }

    async advanceMigration(migrationId, options = {}) {
      const normalizedMigrationId = String(migrationId || '').trim();
      if (!normalizedMigrationId) {
        throw new Error(`${MIGRATION_ERROR_MSG.MIGRATION_NOT_FOUND}: ${migrationId}`);
      }

      if (this.inflightByMigrationId.has(normalizedMigrationId)) {
        return this.inflightByMigrationId.get(normalizedMigrationId);
      }

      const executionPromise = (async () => {
        const migrationRow = await this.getMigrationById(normalizedMigrationId);
        if (!migrationRow) {
          throw new Error(`${MIGRATION_ERROR_MSG.MIGRATION_NOT_FOUND}: ${migrationId}`);
        }
        await this.ensureWorkflowRegistered(migrationRow);

        return this.workflowStepRunner.runStep({
          workflowId: normalizedMigrationId,
          ownerKey: normalizedMigrationId,
          stepName: 'advance_migration',
          timeoutBudget: options.timeoutBudget || null,
          execute: async ({timeoutBudget}) => {
            let activeMigration = await this.getMigrationById(normalizedMigrationId);
            if (!activeMigration) {
              throw new Error(
                `${MIGRATION_ERROR_MSG.MIGRATION_NOT_FOUND}: ${normalizedMigrationId}`,
              );
            }

            // schema_migrations.status is NOT NULL.
            if (MIGRATION_TERMINAL_STATUSES.has(String(activeMigration.status))) {
              return {
                result: {
                  migrationId: normalizedMigrationId,
                  status: activeMigration.status,
                },
              };
            }
            if (String(activeMigration.status) === MIGRATION_STATUS.CANCELLING) {
              return {
                result: {
                  migrationId: normalizedMigrationId,
                  status: activeMigration.status,
                },
              };
            }

            let advancingStage = ADVANCE_STAGE.NONE;
            try {
              if (activeMigration.status === MIGRATION_STATUS.PENDING ||
                  activeMigration.status === MIGRATION_STATUS.DUAL_WRITE) {
                advancingStage = ADVANCE_STAGE.DUAL_WRITE;
                await this.executeDualWriteStage(activeMigration, timeoutBudget);
                advancingStage = ADVANCE_STAGE.DUAL_WRITE_TO_BACKFILL;
                activeMigration = await this.getMigrationById(normalizedMigrationId);
              }

              if (activeMigration?.status === MIGRATION_STATUS.DUAL_WRITE_COMPLETE ||
                  activeMigration?.status === MIGRATION_STATUS.BACKFILL) {
                advancingStage = ADVANCE_STAGE.BACKFILL;
                await this.executeBackfillStage(activeMigration, timeoutBudget);
                advancingStage = ADVANCE_STAGE.BACKFILL_TO_CUTOVER;
                activeMigration = await this.getMigrationById(normalizedMigrationId);
              }

              if (activeMigration?.status === MIGRATION_STATUS.BACKFILL_COMPLETE ||
                  activeMigration?.status === MIGRATION_STATUS.CUTOVER_PENDING) {
                advancingStage = ADVANCE_STAGE.CUTOVER;
                await this.executeCutoverStage(activeMigration, timeoutBudget);
                activeMigration = await this.getMigrationById(normalizedMigrationId);
              }
            } catch (error) {
              await this.markAdvanceFailed(normalizedMigrationId, error, advancingStage);
              activeMigration = await this.getMigrationById(normalizedMigrationId);
            }

            return {
              result: {
                migrationId: normalizedMigrationId,
                status: readStateField(activeMigration?.status),
              },
            };
          },
        });
      })()
        .finally(() => {
          this.inflightByMigrationId.delete(normalizedMigrationId);
        });

      this.inflightByMigrationId.set(normalizedMigrationId, executionPromise);
      return executionPromise;
    }

    // A stage of this advancer's advance failed. The migration is FAILED
    // while it is in the statuses this advancer can itself have set in that
    // stage (the live status is the transition's decided-from status, and the
    // compare-and-set holds it). The one decline is proven supersession:
    // another advancer has moved the migration out of those statuses, which is
    // logged once with its code. A superseded transition is no failure of the
    // migration: this advancer stops, and a FAILED write that misses its
    // compare-and-set is the same logged decline. A migration that cannot be
    // read, or whose FAILED write fails, cannot be failed: the advance rejects
    // with the typed unrecorded outcome and the failure as its cause. (The
    // advance loop's catch does not rethrow the stage's error after this
    // returns, so no failure is dropped silently.)
    async markAdvanceFailed(migrationId, error, advancingStage) {
      if (isStageTransitionSuperseded(error)) {
        // The stage's own transition lost its compare-and-set: the same
        // decline, with no status read (live_status is null).
        warnAdvanceFailureNotRecorded(this.logger, {
          error, liveStatus: null, migrationId, stage: advancingStage.name});
        return;
      }
      let latestMigration = null;
      try {
        latestMigration = await this.getMigrationById(migrationId);
      } catch (readError) {
        throw unrecordedAdvanceFailure(migrationId, error, readError);
      }
      const liveStatus = latestMigration ? String(latestMigration.status) : null;
      if (!advancingStage.statuses.includes(liveStatus)) {
        warnAdvanceFailureNotRecorded(this.logger, {
          error, liveStatus, migrationId, stage: advancingStage.name});
        return;
      }
      try {
        await this.transitionMigrationStage(
          migrationId,
          MIGRATION_STATUS.FAILED,
          MIGRATION_STAGE_REASON.FAILURE,
          {
            decidedFromStatus: liveStatus,
            errorMessage: describeAdvanceFailure(error),
          },
        );
      } catch (transitionError) {
        if (!isStageTransitionSuperseded(transitionError)) {
          throw unrecordedAdvanceFailure(migrationId, error, transitionError);
        }
        // The row moved between the read and the write: the same decline,
        // logged with the status the write was decided from.
        warnAdvanceFailureNotRecorded(this.logger, {
          error, liveStatus, migrationId, stage: advancingStage.name});
      }
    }

    async cancelMigration(migrationId) {
      const normalizedMigrationId = String(migrationId || '').trim();
      if (!normalizedMigrationId) {
        throw new Error(`${MIGRATION_ERROR_MSG.MIGRATION_NOT_FOUND}: ${migrationId}`);
      }

      const migrationRow = await this.getMigrationById(normalizedMigrationId);
      if (!migrationRow) {
        throw new Error(`${MIGRATION_ERROR_MSG.MIGRATION_NOT_FOUND}: ${normalizedMigrationId}`);
      }
      // migrations.current_stage is NOT NULL
      // (system-table-workflow-schema-definitions.js).
      const currentStage = migrationRow.current_stage;
      if (!MIGRATION_CANCELLABLE_STAGES.has(currentStage)) {
        throw new Error(`${MIGRATION_ERROR_MSG.NOT_CANCELLABLE_PREFIX}${currentStage}`);
      }

      this.cancellationRequestedByMigrationId.add(normalizedMigrationId);
      try {
        await this.transitionMigrationStage(
          normalizedMigrationId,
          MIGRATION_STATUS.CANCELLING,
          MIGRATION_STAGE_REASON.CANCELLING,
          {decidedFromStatus: String(migrationRow.status)},
        );

        if (this.inflightByMigrationId.has(normalizedMigrationId)) {
          await this.inflightByMigrationId.get(normalizedMigrationId);
        }

        const latestMigrationRow = await this.getMigrationById(normalizedMigrationId);
        if (!latestMigrationRow) {
          throw new Error(
            `${MIGRATION_ERROR_MSG.MIGRATION_NOT_FOUND}: ${normalizedMigrationId}`,
          );
        }
        await this.rollbackMigration(latestMigrationRow);
        await this.transitionMigrationStage(
          normalizedMigrationId,
          MIGRATION_STATUS.CANCELLED,
          MIGRATION_STAGE_REASON.CANCELLED,
          {
            decidedFromStatus: MIGRATION_STATUS.CANCELLING,
            errorMessage: null,
            completedAt: this.now(),
          },
        );
        this.logger.info(MIGRATION_LOG_MSG.MIGRATION_CANCELLED, {
          migration_id: normalizedMigrationId,
        });
        return {
          success: true,
          migrationId: normalizedMigrationId,
          status: MIGRATION_STATUS.CANCELLED,
        };
      } finally {
        this.cancellationRequestedByMigrationId.delete(normalizedMigrationId);
      }
    }

    async recoverMigrations() {
      const result = await this.executeReadSql(
        MIGRATION_SQL.SELECT_NON_TERMINAL_MIGRATIONS,
        [
          MIGRATION_STATUS.COMPLETED,
          MIGRATION_STATUS.CANCELLED,
          MIGRATION_STATUS.FAILED,
        ],
      );
      const rows = result.rows;
      const recoveredMigrationIds = [];

      for (const row of rows) {
        const migrationId = String(row.migration_id || LOCAL_STR_EMPTY);
        if (!migrationId) {
          continue;
        }
        await this.ensureWorkflowRegistered(row);
        this.logger.info(MIGRATION_LOG_MSG.MIGRATION_RECOVERED, {
          migration_id: migrationId,
          stage: row.current_stage || row.status,
        });
        await this.advanceMigration(migrationId);
        recoveredMigrationIds.push(migrationId);
      }

      return {
        success: true,
        recovered: recoveredMigrationIds.length,
        migrationIds: recoveredMigrationIds,
      };
    }
  }

  return Object.fromEntries(
    Object.getOwnPropertyNames(MigrationCoordinatorLifecycleMethods.prototype)
      .filter((methodName) => methodName !== LOCAL_STR_CONSTRUCTOR)
      .map((methodName) => [
        methodName,
        MigrationCoordinatorLifecycleMethods.prototype[methodName],
      ]),
  );
}

export {createMigrationCoordinatorLifecycleMethods};
