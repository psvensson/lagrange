import {STATE_ABSENT, readStateField} from '../utils/state-field-read.js';
import {
  QUERY_ERROR_CODE,
  QUERY_ERROR_MSG,
} from '../query/query-constants.js';
import {isSystemTableName} from
  '../bootstrap/system-table-schema-shared-constants.js';
import {
  MIGRATION_ADMISSION_CLAIM,
  MIGRATION_ADVANCE_STAGE_NAME,
  MIGRATION_ERROR_CODE,
  MIGRATION_ERROR_MSG,
  MIGRATION_LOG_CODE,
} from './migration-constants.js';
import {TABLES} from '../constants/index.js';
import {
  MIGRATION_OWN_STATE_READER,
  isOwnStateUnavailable,
  readOwnState,
} from './migration-own-state-read.js';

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
    LOCAL_NUM_ONE,
    LOCAL_NUM_ZERO,
    LOCAL_STR_EMPTY,
    MIGRATION_COLUMN,
    MIGRATION_DEFAULT,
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
  } = deps;

  // Every claim was certified ignored and the lane then observed free: no
  // decision was observed.
  function admissionUnconfirmed(tableId) {
    return admissionError(MIGRATION_ERROR_CODE.ADMISSION_UNCONFIRMED,
      `${MIGRATION_ERROR_MSG.ADMISSION_UNCONFIRMED_PREFIX}${tableId}`, {retryable: true});
  }

  // The claim may have committed (or may still): the typed unknown naming its
  // migration id. Recovery advances it if it committed; the same request
  // retried reads it back as SAME_REQUEST.
  function admissionOutcomeUnknown(migrationId, cause) {
    return admissionError(MIGRATION_ERROR_CODE.ADMISSION_OUTCOME_UNKNOWN,
      `${MIGRATION_ERROR_MSG.ADMISSION_OUTCOME_UNKNOWN_PREFIX}${migrationId}`,
      {cause, migrationId, retryable: true});
  }

  // The stages of the advance loop: each names itself and lists the statuses
  // this advancer can itself have the migration in while it works there; its
  // failure is recorded on the migration only there (FAILED from PENDING, an
  // attempt record from any later status). The window after a stage returns
  // and before the next stage's first transition belongs to the stage being
  // entered: it adds that stage's entry status to the stage just run, and not
  // the entered stage's working status, which only another advancer can have
  // set. CUTOVER_PENDING is in no stage's statuses: the cutover records its own
  // attempts.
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
      MIGRATION_STATUS.BACKFILL_COMPLETE])}),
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

  // A stage failed after DUAL_WRITE: the exposed blocked condition, logged
  // with its stable code before its attempt record is written. Repeated
  // identical failures during recovery passes log at debug to avoid flooding
  // the replicated logs table while keeping the initial transition at error.
  function exposeStageAttemptFailed(logger, details, unchangedRecovery = false) {
    const log = unchangedRecovery ? logger.debug : logger.error;
    log.call(logger, MIGRATION_LOG_MSG.STAGE_ATTEMPT_FAILED, {
      code: MIGRATION_LOG_CODE.STAGE_ATTEMPT_FAILED,
      migration_id: details.migrationId,
      stage: details.stage,
      status: details.liveStatus,
      failure: describeAdvanceFailure(details.error),
    });
  }

  // The advance's failure could not be recorded because the migration could
  // not be read or its record (FAILED or the attempt) failed: typed, with the failure it could not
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

  function unavailableRecoveryOutcome(recoveredMigrationIds, refused, reason) {
    return {
      success: true,
      recovered: recoveredMigrationIds.length,
      migrationIds: recoveredMigrationIds,
      refused,
      unavailable: reason,
    };
  }

  const SKIPPED_MIGRATION_ROW = Object.freeze({recovered: false});

  class MigrationCoordinatorLifecycleMethods {
    async initiateMigration(tableId, alterSpec) {
      const normalizedTableId = String(tableId || '').trim();
      if (!normalizedTableId) {
        throw new Error('Migration tableId is required');
      }
      assertWritableMigrationTable(normalizedTableId);

      const tableMetadata = await this.resolveTableMetadata(normalizedTableId);
      if (!tableMetadata) {
        throw new Error(`Table not found for migration: ${normalizedTableId}`);
      }
      assertWritableMigrationTable(normalizedTableId, tableMetadata);

      // The exact catalog bytes read: the bind certifies them and the cutover
      // compares against them.
      const sourceSchema = String(tableMetadata.schema_definition || '{}');
      await this.assertSpecAgainstSource(sourceSchema, alterSpec, tableMetadata);
      const migrationId = this.generateMigrationId();
      const targetPayload = this.buildTargetSchema(sourceSchema, alterSpec, migrationId);
      const createdAt = this.now();
      const lanedTableId = String(tableMetadata.table_id);

      // The lane is this INSERT: no read of the lane precedes it.
      const admission = await this.claimMigrationLane({
        alterSpec: targetPayload.alterSpec,
        migrationId,
        sourceSchema,
        tableId: lanedTableId,
        params: [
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
          laneValueFor(MIGRATION_STATUS.PENDING, lanedTableId),
        ],
      });
      if (admission.disposition === MIGRATION_ADMISSION_CLAIM.SAME_REQUEST) {
        // The same request already holds the lane: answered with its id.
        return admission.migrationId;
      }

      const claimedRow = {created_at: createdAt, migration_id: migrationId,
        source_schema: sourceSchema, table_id: lanedTableId};
      const binding = await this.bindMigration(claimedRow);
      if (binding.refusal) {
        throw binding.refusal;
      }
      // Unbound (an unknown answer): the PENDING stage binds and records the
      // partitions.
      const partitionIds = binding.bound ?
        await this.recordMigrationPartitions(claimedRow) : [];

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

    /**
     * Claim the table's lane: the INSERT of the row with the lane, the one
     * decision (no read precedes it), decided by resolveAdmissionClaim; a lane
     * found held then released is claimed again under the same id, bounded.
     * @param {Object} claim - {migrationId, tableId, sourceSchema, alterSpec, params}.
     * @return {Promise<Object>} {disposition, migrationId}; or throws typed.
     */
    async claimMigrationLane(claim) {
      // A bounded re-claim (no timer): the lane was observed released.
      for (let attempt = LOCAL_NUM_ONE; attempt <= MIGRATION_DEFAULT.ADMISSION_CLAIM_ATTEMPTS;
        attempt += LOCAL_NUM_ONE) {
        let count = null;
        let claimError = null;
        try {
          count = readAffectedRowCount(
            await this.executeSql(MIGRATION_SQL.INSERT_MIGRATION, claim.params));
        } catch (error) {
          claimError = error;
        }
        const decided = await this.resolveAdmissionClaim(claim, count, claimError);
        if (decided.disposition !== MIGRATION_ADMISSION_CLAIM.LANE_FREE) {
          return decided;
        }
      }
      throw admissionUnconfirmed(claim.tableId);
    }

    /**
     * Decide one claim's answer. A count of one is the claim's own row. Any
     * other answer is decided by one read of the migration's own row and the
     * lane's holder: its own row (an answer lost after the apply, or a
     * re-delivery that met its own row) is OWN. Otherwise only a certified
     * zero (applied and ignored: it can never commit later) is decided by the
     * holder: the same request (table, source bytes, canonical change) is
     * SAME_REQUEST, any other holder the typed final conflict naming it, no
     * row LANE_FREE (the holder released meanwhile). A claim not certified
     * (it threw, or answered another count) may still commit and take the
     * lane: like an unanswered read, it is the typed unknown naming this
     * migration id, never a refusal.
     * @param {Object} claim - See claimMigrationLane.
     * @param {number|null} count - The claim's certified count (null if it threw).
     * @param {Error|null} claimError - The claim's failure, if it threw.
     * @return {Promise<Object>} {disposition, migrationId}
     */
    async resolveAdmissionClaim(claim, count, claimError) {
      if (count === LOCAL_NUM_ONE) {
        return {disposition: MIGRATION_ADMISSION_CLAIM.OWN, migrationId: claim.migrationId};
      }
      let rows = null;
      try {
        rows = await readOwnState(this, {tableName: TABLES.SCHEMA_MIGRATIONS,
          sql: MIGRATION_SQL.SELECT_CLAIM_OR_LANE_HOLDER,
          params: [claim.migrationId, claim.tableId],
          reader: MIGRATION_OWN_STATE_READER.LEADER_SERVED});
      } catch (readError) {
        throw admissionOutcomeUnknown(claim.migrationId, claimError ?? readError);
      }
      if (rows.some((row) => String(row.migration_id) === claim.migrationId)) {
        return {disposition: MIGRATION_ADMISSION_CLAIM.OWN, migrationId: claim.migrationId};
      }
      if (count !== LOCAL_NUM_ZERO) {
        // Not certified: its entry may still commit after this read.
        throw admissionOutcomeUnknown(claim.migrationId, claimError);
      }
      const holder = rows.find((row) =>
        String(row[MIGRATION_COLUMN.ACTIVE_LANE_KEY]) === claim.tableId);
      if (!holder) {
        return {disposition: MIGRATION_ADMISSION_CLAIM.LANE_FREE, migrationId: claim.migrationId};
      }
      const holderId = String(holder.migration_id);
      if (String(holder.source_schema) === claim.sourceSchema &&
          canonicalJson(this.resolveAlterSpecFromMigration(holder)) ===
            canonicalJson(claim.alterSpec)) {
        return {disposition: MIGRATION_ADMISSION_CLAIM.SAME_REQUEST, migrationId: holderId};
      }
      throw admissionError(MIGRATION_ERROR_CODE.ACTIVE_CONFLICT,
        `${MIGRATION_ERROR_MSG.ACTIVE_MIGRATION_CONFLICT_PREFIX}${claim.tableId} (${holderId})`,
        {activeMigrationId: holderId, retryable: false});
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
        // schema_migrations.status is NOT NULL.
        if (!MIGRATION_ROW_STATUSES.has(String(migrationRow.status))) {
          throw unsupportedRowStatusError(
            normalizedMigrationId, null, String(migrationRow.status));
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
                await this.executeCutoverStage(activeMigration, timeoutBudget, options);
                activeMigration = await this.getMigrationById(normalizedMigrationId);
              }
            } catch (error) {
              await this.markAdvanceFailed(normalizedMigrationId, error, advancingStage, options);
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

    // A stage of this advancer's advance failed. It is recorded on the
    // migration while the migration is in the statuses this advancer can
    // itself have set in that stage (the live status is the record's
    // decided-from status, and the compare-and-set holds it): FAILED from
    // PENDING, where no partition can have been changed; from any later
    // status an attempt record (the same status with the failure as its
    // error, exposed with its stable code), and the migration keeps its
    // identity and lane and is recovered forward. The one decline is proven
    // supersession: another advancer has moved the migration out of those
    // statuses, which is logged once with its code. A superseded transition is
    // no failure of the migration: this advancer stops, and a record that
    // misses its compare-and-set is the same logged decline. A migration that
    // cannot be read, or whose record fails, cannot be recorded: the advance
    // rejects with the typed unrecorded outcome and the failure as its cause.
    // (The advance loop's catch does not rethrow the stage's error after this
    // returns, so no failure is dropped silently.)
    async markAdvanceFailed(migrationId, error, advancingStage, options = {}) {
      // An unavailable read of its own state is no failure of the migration:
      // nothing is recorded and the pass ends with it.
      if (isOwnStateUnavailable(error)) {
        throw error;
      }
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
      const details = {
        error,
        liveStatus,
        migrationId,
        stage: advancingStage.name,
        recordedErrorMessage: latestMigration?.error_message ?? null,
        fromRecovery: options.fromRecovery === true,
      };
      if (!advancingStage.statuses.includes(liveStatus)) {
        warnAdvanceFailureNotRecorded(this.logger, details);
        return;
      }
      try {
        await this.recordAdvanceFailure(details);
      } catch (recordError) {
        if (!isStageTransitionSuperseded(recordError)) {
          throw unrecordedAdvanceFailure(migrationId, error, recordError);
        }
        // The row moved between the read and the write: the same decline,
        // logged with the status the record was decided from.
        warnAdvanceFailureNotRecorded(this.logger, details);
      }
    }

    // The record of a stage failure decided from `details.liveStatus`.
    // Skips redundant same-status writes when the committed error_message is
    // already identical, preventing self-retriggering APPLIED_PROGRESS loops.
    async recordAdvanceFailure(details) {
      const errorMessage = describeAdvanceFailure(details.error);
      if (this.isMonotonicStepAllowed(details.liveStatus, MIGRATION_STATUS.FAILED)) {
        await this.transitionMigrationStage(
          details.migrationId,
          MIGRATION_STATUS.FAILED,
          MIGRATION_STAGE_REASON.FAILURE,
          {decidedFromStatus: details.liveStatus, errorMessage},
        );
        return;
      }
      const unchanged = details.recordedErrorMessage !== undefined &&
        details.recordedErrorMessage === errorMessage;
      exposeStageAttemptFailed(this.logger, details, unchanged && details.fromRecovery === true);
      if (unchanged) {
        return;
      }
      await this.recordMigrationAttempt(details.migrationId, details.liveStatus, errorMessage);
    }

    // One pass of the driver: every non-terminal migration is advanced, read
    // from the record as the node hosting its leader serves it. A read
    // answered UNAVAILABLE (another node leads the record, or this leader
    // cannot vouch for its read point yet) ends the pass with no progress and
    // no failure: the next trigger of the record leader's node drives it.
    async recoverMigrations() {
      const recoveredMigrationIds = [];
      const refused = [];
      let progressed = false;
      let remainingNonTerminal = LOCAL_NUM_ZERO;
      try {
        await this.recoverMigrationRecords();
        const rows = await readOwnState(this, {tableName: TABLES.SCHEMA_MIGRATIONS,
          sql: MIGRATION_SQL.SELECT_NON_TERMINAL_MIGRATIONS,
          params: [MIGRATION_STATUS.COMPLETED, MIGRATION_STATUS.FAILED],
          reader: MIGRATION_OWN_STATE_READER.DRIVER});
        for (const row of rows) {
          const outcome = await this.recoverSingleMigrationRow(row, refused);
          if (!outcome.recovered) {
            continue;
          }
          if (outcome.moved) {
            progressed = true;
          }
          if (!outcome.terminal) {
            remainingNonTerminal += LOCAL_NUM_ONE;
          }
          recoveredMigrationIds.push(outcome.migrationId);
        }
      } catch (error) {
        if (!isOwnStateUnavailable(error)) {
          throw error;
        }
        this.logger.debug(MIGRATION_LOG_MSG.PASS_ENDED_UNAVAILABLE, {
          code: MIGRATION_LOG_CODE.PASS_ENDED_UNAVAILABLE, reason: error.reason});
        return unavailableRecoveryOutcome(recoveredMigrationIds, refused, error.reason);
      }

      return {
        success: true,
        recovered: recoveredMigrationIds.length,
        migrationIds: recoveredMigrationIds,
        refused,
        progressed,
        remainingNonTerminal,
      };
    }

    async recoverSingleMigrationRow(row, refused) {
      const migrationId = String(row.migration_id || LOCAL_STR_EMPTY);
      if (!migrationId) {
        return SKIPPED_MIGRATION_ROW;
      }
      // A row this version cannot have written is refused, exposed and named,
      // and never advanced; the other migrations are still recovered.
      const status = String(row.status);
      if (!MIGRATION_ROW_STATUSES.has(status)) {
        this.logger.error(MIGRATION_LOG_MSG.ROW_STATUS_UNSUPPORTED, {
          code: MIGRATION_ERROR_CODE.ROW_STATUS_UNSUPPORTED, migration_id: migrationId,
          status});
        refused.push({migrationId, status});
        return SKIPPED_MIGRATION_ROW;
      }
      await this.ensureWorkflowRegistered(row);
      const advanced = await this.advanceMigration(migrationId, {fromRecovery: true});
      // Operators see each recovery that moved a migration (one line); a pass
      // that changed nothing is not routine persisted output.
      const reached = readStateField(advanced?.status);
      const moved = reached !== STATE_ABSENT && reached !== status;
      const terminal = reached !== STATE_ABSENT && MIGRATION_TERMINAL_STATUSES.has(String(reached));
      const log = moved ? this.logger.info : this.logger.debug;
      log.call(this.logger, MIGRATION_LOG_MSG.MIGRATION_RECOVERED, {
        migration_id: migrationId, stage: status, reached});
      return {recovered: true, migrationId, moved, terminal};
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
