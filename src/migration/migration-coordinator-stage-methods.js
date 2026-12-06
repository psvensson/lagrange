import {
  readWaitClock,
  reportWaitBoundSpent,
} from '../logging/wait-bound-spent.js';
import {PRESSURE_WORK_CLASS} from '../control-plane/pressure-governor.js';
import {
  RECORD_CHANGE_OUTCOME,
  RECORD_CLEARED,
  RECORD_UNCHANGED,
  SCHEMA_MIGRATION_RECORD_STATE,
  applyRecordChange,
  refuseRecordChange,
} from '../partition/managed-workflow-record-store.js';
import {storedRecordOf, storedTransitionOf} from
  '../partition/managed-workflow-record-bytes.js';
import {RecordProjectedWorkflowCoordinator} from
  '../partition/managed-workflow-record-coordinator.js';
import {migrationAlterStepEntryId} from
  '../partition/partition-committed-statement-outcome-constants.js';
import {PARTITION_COMMITTED_COMMAND_OUTCOME} from '../partition/partition-service-constants.js';
import {MIGRATION_LOG_CODE} from './migration-constants.js';
import {isOwnStateUnavailable} from './migration-own-state-read.js';

const LOCAL_STR_CONSTRUCTOR = 'constructor';
const MIGRATION_CUTOVER_RETRY_WAIT = Object.freeze({
  wait: 'MIGRATION_DEFAULT.MAX_RETRY_COUNT',
  awaited: 'migration cutover catalog compare-and-set decided',
});
// What one cutover attempt observed of the catalog: the migration's decision
// (its compare-and-set applied, or the catalog carries its stamp), or a
// catalog holding neither its source bytes nor its stamp.
const CUTOVER_OBSERVATION = Object.freeze({
  DECIDED: 'decided',
  SOURCE_MISMATCH: 'source_mismatch',
});
const MIGRATION_PARTITION_RETRY_WAIT = Object.freeze({
  wait: 'MIGRATION_DEFAULT.MAX_RETRY_COUNT',
  awaited: 'partition migration operation succeeded',
});

// A step's answer that is its partition's committed refusal of the ALTER under
// the step's own key: recorded statement_failed at a log index. Any recorded
// failure counts: the key is burnt, so the step can never apply under it.
function isStepRefusedAtApply(answer, entryId) {
  return answer?.success === false && answer.committed === true &&
    answer.outcome === PARTITION_COMMITTED_COMMAND_OUTCOME.STATEMENT_FAILED &&
    Number.isSafeInteger(answer.logIndex) && answer.entryId === entryId;
}

const STEP_REFUSED_CAUSE = Object.freeze({CODE_SEPARATOR: ': ', PART_SEPARATOR: '; ',
  AT: '@', SPACE: ' '});

// The migration's own record-store owner of its occupancies of the tables'
// transition records (managed-workflow-record-store.js, record kinds): it
// decodes and encodes only SCHEMA_MIGRATION_RECORD_STATE, and writes only
// through the store's compare-and-swap over the engine's control-plane
// gateway.
const MIGRATION_RECORD = Object.freeze({
  OWNER_ID: 'schema-migration',
  OCCUPIED: 'record-occupied',
  MUTATION_OPTIONS: Object.freeze({workClass: PRESSURE_WORK_CLASS.READINESS}),
});

function createMigrationRecordOwner(coordinator) {
  const owner = {
    workflowOwnerId: MIGRATION_RECORD.OWNER_ID,
    logger: coordinator.logger,
    now: () => coordinator.now(),
    // Every change passes the row it was read from (readBase) or has its
    // lineage: the view is never a base.
    listTableInfos: () => [],
    getControlPlaneSystemTableGateway: () =>
      coordinator.sqlCore.getControlPlaneSystemTableGateway(),
    decodeWorkflowRecord(workflowId, row) {
      const transition = storedTransitionOf(row);
      if (transition?.state !== SCHEMA_MIGRATION_RECORD_STATE ||
          String(transition.metadata.workflowId) !== String(workflowId)) {
        return null;
      }
      return {workflowId: String(workflowId), ownerKey: String(workflowId),
        tableId: String(row.table_id), status: transition.state,
        step: transition.state, metadata: {...transition.metadata},
        participants: new Map()};
    },
    encodeWorkflowRecord(next) {
      return {data: {partition_transition_state: SCHEMA_MIGRATION_RECORD_STATE,
        partition_transition_metadata: JSON.stringify({workflowId: next.workflowId}),
        updated_at: coordinator.now()}, options: MIGRATION_RECORD.MUTATION_OPTIONS};
    },
    encodeWorkflowRecordClear() {
      return {data: {partition_transition_state: null,
        partition_transition_metadata: null, updated_at: coordinator.now()},
      options: MIGRATION_RECORD.MUTATION_OPTIONS};
    },
  };
  owner.workflowCoordinator = new RecordProjectedWorkflowCoordinator({owner,
    now: owner.now});
  return owner;
}

// The occupancy of an empty record by one migration; its own occupancy is
// already the postcondition; any other record refuses.
function occupyChange(migrationId) {
  return (workflow, stored) => {
    if (workflow) {
      return RECORD_UNCHANGED;
    }
    if (stored.state !== null || stored.metadata !== null) {
      return refuseRecordChange(MIGRATION_RECORD.OCCUPIED, {state: stored.state});
    }
    return {workflowId: migrationId, status: SCHEMA_MIGRATION_RECORD_STATE,
      metadata: {workflowId: migrationId}, participants: new Map()};
  };
}

// The release of one migration's occupancy (nothing when it holds none).
function releaseChange(workflow) {
  return workflow ? RECORD_CLEARED : RECORD_UNCHANGED;
}

// A bind write whose answer was not observed: the migration stays PENDING,
// unbound, and carries the cause.
function bindUnknown(cause) {
  return {cause, unknown: true};
}

// A release that threw: its failure, logged as the deferred release's outcome.
function releaseFailureOf(error) {
  return error instanceof Error ? error.message : String(error);
}

// Record a partition step failure only when retry_count or error_message changed.
async function recordPartitionFailureIfChanged(
  coordinator, partitionRow, recorded, nextCount, error,
) {
  const retryCount = Math.max(nextCount, recorded.retryCount);
  const errorMessage = error?.message || null;
  if (retryCount === recorded.retryCount && errorMessage === recorded.errorMessage) {
    return retryCount;
  }
  await coordinator.recordPartitionMigrationStep(
    partitionRow, String(partitionRow.status), {errorMessage, retryCount});
  recorded.retryCount = retryCount;
  recorded.errorMessage = errorMessage;
  return retryCount;
}

// Every retry of a migration step failed: the retry bound is spent.
function reportMigrationRetrySpent(coordinator, waitSite, spent) {
  reportWaitBoundSpent(coordinator.logger, {...waitSite, ...spent});
}

function createMigrationCoordinatorStageMethods(deps = {}) {
  const {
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
  } = deps;

  // The migration a catalog version names as its producer, or null.
  function readCatalogStamp(schemaDefinition) {
    return parseJsonSafe(schemaDefinition, null)?.[MIGRATION_CATALOG_STAMP_KEY] ?? null;
  }

  // The record the cutover writes: stored target schema + derived partition key.
  function cutoverTargetOf(migrationRow) {
    const schema = parseJsonSafe(migrationRow.target_schema, null)?.schema;
    try {
      return {schema, partitionKey: derivedPartitionKey(schema)};
    } catch (cause) {
      const error = new Error(`${MIGRATION_ERROR_CODE.CUTOVER_TARGET_INVALID}: ` +
        `${MIGRATION_ERROR_MSG.CUTOVER_TARGET_INVALID_PREFIX}` +
        `${migrationRow.migration_id}: ${cause.message}`, {cause});
      error.code = MIGRATION_ERROR_CODE.CUTOVER_TARGET_INVALID;
      throw error;
    }
  }

  // A superseded transition or unavailable own-state read ends the step.
  function rethrowEndOfAdvance(error) {
    if (isStageTransitionSuperseded(error) || isOwnStateUnavailable(error)) {
      throw error;
    }
  }

  // A partition record this version cannot have written is refused before
  // any partition statement (owner ruling 2).
  function refuseUnsupportedPartitionRecord(migrationId, partitionRows) {
    const unsupported = partitionRows.find((row) =>
      !MIGRATION_PARTITION_STATUSES.has(String(row.status)));
    if (unsupported) {
      throw unsupportedRowStatusError(
        migrationId, String(unsupported.partition_id), String(unsupported.status));
    }
  }

  // The settlement predicate (owner direction 2026-12-05 set 6, instruction
  // 4): a non-empty committed partition set every row of which is still
  // pending and was answered, in this advance, the committed refusal under its
  // own step key. Anything else keeps recovery custody.
  function refusedOnEveryPartition(migrationId, partitionRows, answers) {
    return partitionRows.length > LOCAL_NUM_ZERO && partitionRows.every((row) =>
      String(row.status) === MIGRATION_STATUS.PENDING &&
      isStepRefusedAtApply(answers.get(String(row.partition_id)),
        migrationAlterStepEntryId(migrationId, String(row.partition_id))));
  }

  // The typed cause: each refusal collected, at its partition and log index.
  function stepRefusedCause(migrationId, answers) {
    const parts = [];
    for (const [partitionId, answer] of answers) {
      if (isStepRefusedAtApply(answer, migrationAlterStepEntryId(migrationId, partitionId))) {
        parts.push([`${partitionId}${STEP_REFUSED_CAUSE.AT}${answer.logIndex}`,
          answer.failureCode, answer.error].filter(Boolean).join(STEP_REFUSED_CAUSE.SPACE));
      }
    }
    return parts.length === LOCAL_NUM_ZERO ? null : MIGRATION_ERROR_CODE.STEP_REFUSED +
      STEP_REFUSED_CAUSE.CODE_SEPARATOR + parts.join(STEP_REFUSED_CAUSE.PART_SEPARATOR);
  }

  function bindRefusal(code, message, migrationId) {
    return Object.assign(new Error(message), {code, migrationId, retryable: true});
  }

  class MigrationCoordinatorStageMethods {
    // This coordinator's record-store owner of its occupancies.
    migrationRecordOwner() {
      this.tableRecordOwner ??= createMigrationRecordOwner(this);
      return this.tableRecordOwner;
    }

    /**
     * Bind a PENDING migration before any physical step, by two committed
     * writes on its table's `tables` row: the certification (the catalog
     * still holds the source bytes, which carry the previous migration's
     * stamp: its generation) and then the occupancy of the table's
     * transition record through the record store (no split or merge holds
     * or can register it). Called by the admission after its claim and by
     * the PENDING stage. The lane makes the certified source stable from the
     * claim on, so a record already holding this migration's occupancy was
     * certified before it. A certification of zero or a refused occupancy
     * is FAILED from PENDING (lane and record released) with the typed
     * refusal; an unknown answer leaves the migration PENDING, unbound.
     * @param {Object} migrationRow - {migration_id, table_id, source_schema}.
     * @return {Promise<Object>} {bound: true} | {refusal} | {unknown: true, cause}.
     */
    async bindMigration(migrationRow) {
      const migrationId = String(migrationRow.migration_id);
      const tableId = String(migrationRow.table_id);
      const tableRow = (await this.executeReadSql(MIGRATION_SQL.SELECT_TABLE_RECORD,
        [tableId])).rows[LOCAL_NUM_ZERO] ?? null;
      if (storedRecordOf(tableRow).workflowId !== migrationId) {
        let count = null;
        try {
          count = readAffectedRowCount(await this.executeSql(
            MIGRATION_SQL.CERTIFY_TABLE_SOURCE, [tableId, migrationRow.source_schema]));
        } catch (error) {
          return bindUnknown(error);
        }
        if (count === LOCAL_NUM_ZERO) {
          return this.refuseBind(migrationRow, MIGRATION_ERROR_CODE.SOURCE_SUPERSEDED,
            `${MIGRATION_ERROR_MSG.SOURCE_SUPERSEDED_PREFIX}${migrationId}`);
        }
        if (count !== LOCAL_NUM_ONE) {
          return bindUnknown(count);
        }
      }
      const write = await applyRecordChange(this.migrationRecordOwner(), migrationId,
        occupyChange(migrationId), {tableId, readBase: tableRow});
      if (write.accepted) {
        return {bound: true};
      }
      if (write.outcome === RECORD_CHANGE_OUTCOME.UNCONFIRMED) {
        return bindUnknown(write.outcome);
      }
      return this.refuseBind(migrationRow, MIGRATION_ERROR_CODE.TOPOLOGY_IN_FLIGHT,
        `${MIGRATION_ERROR_MSG.TOPOLOGY_IN_FLIGHT_PREFIX}${migrationId} ` +
        `(${write.refusal?.reason}: ${JSON.stringify(write.refusal?.details)})`);
    }

    // A bind refused on a committed fact: FAILED from PENDING (no physical
    // step has run), which releases the lane and the record.
    async refuseBind(migrationRow, code, message) {
      const migrationId = String(migrationRow.migration_id);
      await this.transitionMigrationStage(migrationId, MIGRATION_STATUS.FAILED,
        MIGRATION_STAGE_REASON.FAILURE,
        {decidedFromStatus: MIGRATION_STATUS.PENDING, errorMessage: `${code}: ${message}`});
      return {refusal: bindRefusal(code, message, migrationId)};
    }

    /**
     * Release a terminal migration's occupancy of its table's transition
     * record (after its terminal status: a record held a little longer only
     * delays a split). Not released now is logged with its code; the next
     * recovery releases it (recoverMigrationRecords).
     * @param {Object} migrationRow - {migration_id, table_id}.
     * @return {Promise<void>}
     */
    async releaseMigrationRecord(migrationRow) {
      const migrationId = String(migrationRow.migration_id);
      const tableId = String(migrationRow.table_id);
      const outcome = await this.recordReleaseOutcome(migrationId, tableId);
      if (outcome !== RECORD_CHANGE_OUTCOME.ACCEPTED &&
          outcome !== RECORD_CHANGE_OUTCOME.ALREADY_APPLIED) {
        this.logger.warn(MIGRATION_LOG_MSG.RECORD_RELEASE_DEFERRED, {
          code: MIGRATION_LOG_CODE.RECORD_RELEASE_DEFERRED,
          migration_id: migrationId, table_id: tableId, outcome});
      }
    }

    // The record-store outcome of one release (its failure, if it threw).
    async recordReleaseOutcome(migrationId, tableId) {
      try {
        const tableRow = (await this.executeReadSql(MIGRATION_SQL.SELECT_TABLE_RECORD,
          [tableId])).rows[LOCAL_NUM_ZERO] ?? null;
        return (await applyRecordChange(this.migrationRecordOwner(), migrationId,
          releaseChange, {tableId, readBase: tableRow})).outcome;
      } catch (error) {
        return releaseFailureOf(error);
      }
    }

    // Recovery of the records: every occupancy whose migration is terminal
    // (terminal is permanent) is released.
    async recoverMigrationRecords() {
      const occupied = await this.executeReadSql(
        MIGRATION_SQL.SELECT_MIGRATION_OCCUPIED_TABLES, [SCHEMA_MIGRATION_RECORD_STATE]);
      for (const row of occupied.rows) {
        const migrationId = String(parseJsonSafe(row.partition_transition_metadata,
          {})?.workflowId);
        const migration = await this.getMigrationById(migrationId);
        if (MIGRATION_TERMINAL_STATUSES.has(String(migration?.status))) {
          await this.releaseMigrationRecord({migration_id: migrationId,
            table_id: row.table_id});
        }
      }
    }

    // The partition rows of a bound migration, from the table's committed
    // partitions (stable while the migration holds the record); a repeat
    // leaves the rows it finds.
    async recordMigrationPartitions(migrationRow) {
      const partitions = await this.executeReadSql(MIGRATION_SQL.SELECT_PARTITIONS_BY_TABLE,
        [migrationRow.table_id]);
      const partitionIds = resolvePartitionIdList(partitions.rows);
      for (const partitionId of partitionIds) {
        await this.executeSql(MIGRATION_SQL.INSERT_PARTITION_MIGRATION, [
          migrationRow.migration_id, partitionId, MIGRATION_STATUS.PENDING, null,
          LOCAL_NUM_ZERO, null, migrationRow.created_at]);
      }
      return partitionIds;
    }

    // A migration past PENDING has started DUAL_WRITE. A PENDING one starts
    // it only bound, with its partition rows recorded.
    async dualWriteStarted(migrationRow, migrationId) {
      // schema_migrations.status is NOT NULL.
      if (String(migrationRow[MIGRATION_COLUMN.STATUS]) !== MIGRATION_STATUS.PENDING) {
        return true;
      }
      const binding = await this.bindMigration(migrationRow);
      if (!binding.bound) {
        return false;
      }
      await this.recordMigrationPartitions(migrationRow);
      await this.transitionMigrationStage(
        migrationId,
        MIGRATION_STATUS.DUAL_WRITE,
        MIGRATION_STAGE_REASON.DUAL_WRITE_START,
        {decidedFromStatus: MIGRATION_STATUS.PENDING},
      );
      return true;
    }

    async executeDualWriteStage(migrationRow, timeoutBudget) {
      if (!migrationRow) {
        return;
      }

      const migrationId = String(migrationRow.migration_id || '');
      if (!migrationId) {
        return;
      }

      if (!(await this.dualWriteStarted(migrationRow, migrationId))) {
        // Refused (now FAILED from PENDING) or unknown (still PENDING): no
        // physical step.
        return;
      }

      const activeMigrationRow = await this.getMigrationById(migrationId);
      const alterSpec = this.resolveAlterSpecFromMigration(activeMigrationRow);
      const alterSql = String(alterSpec?.sql || '').trim();
      if (!alterSql) {
        throw new Error(LOCAL_STR_18RRO);
      }

      const partitionRows = await this.getPartitionMigrationRows(migrationId);
      refuseUnsupportedPartitionRecord(migrationId, partitionRows);
      const answers = await this.deliverDualWriteSteps(migrationId, alterSql, partitionRows,
        timeoutBudget);
      if (refusedOnEveryPartition(migrationId, partitionRows, answers)) {
        // Settlement: the lane is released in this transition's UPDATE.
        await this.transitionMigrationStage(migrationId, MIGRATION_STATUS.FAILED,
          MIGRATION_STAGE_REASON.STEP_REFUSED_SETTLED,
          {decidedFromStatus: MIGRATION_STATUS.DUAL_WRITE,
            errorMessage: stepRefusedCause(migrationId, answers)});
        return;
      }
      const refusedOnSome = stepRefusedCause(migrationId, answers);
      if (refusedOnSome !== null) {
        // Refused on only some partitions (or not on every one in this
        // advance): the migration is held, and this is its exposed attempt.
        throw Object.assign(new Error(refusedOnSome),
          {code: MIGRATION_ERROR_CODE.STEP_REFUSED, migrationId});
      }

      const refreshedPartitionRows = await this.getPartitionMigrationRows(migrationId);
      const allInDualWrite = refreshedPartitionRows.every((row) =>
        String(row.status) === MIGRATION_STATUS.DUAL_WRITE);
      if (allInDualWrite) {
        await this.transitionMigrationStage(
          migrationId,
          MIGRATION_STATUS.DUAL_WRITE_COMPLETE,
          MIGRATION_STAGE_REASON.DUAL_WRITE_COMPLETE,
          {decidedFromStatus: MIGRATION_STATUS.DUAL_WRITE},
        );
      }
    }

    // The ALTER step on every partition row below DUAL_WRITE, under the step's
    // one key. The answers of this advance, by partition: an applied step is
    // recorded on its row; a committed refusal under the key is returned and
    // never retried (the key is burnt: a retry only replays it); any other
    // failure is retried within the bound and then thrown.
    async deliverDualWriteSteps(migrationId, alterSql, partitionRows, timeoutBudget) {
      const answers = new Map();
      const dualWriteStageIndex = mapStageIndex(MIGRATION_STATUS.DUAL_WRITE);
      for (const partitionRow of partitionRows) {
        const partitionId = String(partitionRow.partition_id || '');
        // schema_migration_partitions.status is NOT NULL.
        if (!partitionId || mapStageIndex(String(partitionRow.status)) >= dualWriteStageIndex) {
          continue;
        }
        const entryId = migrationAlterStepEntryId(migrationId, partitionId);
        answers.set(partitionId, await this.runPartitionOperationWithRetry({
          partitionRow,
          timeoutBudget,
          operation: async (_childTimeoutBudget) => {
            const result = await this.executePartitionSql(partitionId, alterSql, [], {
              forRead: false,
              executionOptions: {migrationOperation: MIGRATION_PARTITION_OPERATION.ALTER_TABLE,
                migrationId, entryId},
            });
            if (isStepRefusedAtApply(result, entryId)) {
              return result;
            }
            if (result?.success !== true) {
              throw new Error(result?.error || LOCAL_STR_1S5V1);
            }
            await this.recordPartitionMigrationStep(partitionRow, MIGRATION_STATUS.DUAL_WRITE, {
              errorMessage: null,
              retryCount: normalizeInteger(partitionRow.retry_count, LOCAL_NUM_ZERO),
            });
            return result;
          },
        }));
      }
      return answers;
    }

    // The backfill stage writes no row. The partition ALTER is the user's own
    // statement, DEFAULT included, so it already gives every pre-existing row
    // the new column's value; a backfill write could only overwrite a value a
    // user wrote. The stage is its two transitions.
    async executeBackfillStage(migrationRow, _timeoutBudget) {
      if (!migrationRow) {
        return;
      }
      const migrationId = String(migrationRow.migration_id || '');
      if (!migrationId) {
        return;
      }

      if (String(migrationRow.status) === MIGRATION_STATUS.DUAL_WRITE_COMPLETE) {
        await this.transitionMigrationStage(
          migrationId,
          MIGRATION_STATUS.BACKFILL,
          MIGRATION_STAGE_REASON.BACKFILL_START,
          {decidedFromStatus: MIGRATION_STATUS.DUAL_WRITE_COMPLETE},
        );
      }

      await this.transitionMigrationStage(
        migrationId,
        MIGRATION_STATUS.BACKFILL_COMPLETE,
        MIGRATION_STAGE_REASON.BACKFILL_COMPLETE,
        {decidedFromStatus: MIGRATION_STATUS.BACKFILL},
      );
    }

    async ensureCutoverPending(migrationRow, migrationId) {
      if (String(migrationRow.status) === MIGRATION_STATUS.BACKFILL_COMPLETE) {
        await this.transitionMigrationStage(
          migrationId,
          MIGRATION_STATUS.CUTOVER_PENDING,
          MIGRATION_STAGE_REASON.CUTOVER_PENDING,
          {decidedFromStatus: MIGRATION_STATUS.BACKFILL_COMPLETE},
        );
      }
    }

    async executeCutoverStage(migrationRow, _timeoutBudget, options = {}) {
      const migrationId = String(migrationRow?.migration_id || '');
      if (!migrationId) {
        return;
      }
      await this.ensureCutoverPending(migrationRow, migrationId);

      // The cutover reads only the migration's immutable fields (table,
      // source and target bytes); every failure from here on is retried and
      // recorded as an attempt, never FAILED. A target yielding no partition
      // key is refused before any write and exposed, not retried.
      let lastError = null;
      const fromRecovery = options.fromRecovery === true;
      const retryStartedAtMs = readWaitClock(this);
      for (let attempt = LOCAL_NUM_ZERO; attempt <= MIGRATION_DEFAULT.MAX_RETRY_COUNT; attempt++) {
        try {
          const observation = await this.cutoverCatalog(migrationRow);
          if (observation === CUTOVER_OBSERVATION.SOURCE_MISMATCH) {
            await this.exposeCutoverSourceMismatch(migrationRow, fromRecovery);
            return;
          }
          // COMPLETED is the record of the decision this advancer observed.
          await this.transitionMigrationStage(
            migrationId, MIGRATION_STATUS.COMPLETED, MIGRATION_STAGE_REASON.CUTOVER_COMPLETE,
            {completedAt: this.now(), decidedFromStatus: MIGRATION_STATUS.CUTOVER_PENDING,
              errorMessage: null});
          return;
        } catch (error) {
          rethrowEndOfAdvance(error);
          if (error.code === MIGRATION_ERROR_CODE.CUTOVER_TARGET_INVALID) {
            await this.exposeCutoverTargetInvalid(migrationRow, error, fromRecovery);
            return;
          }
          lastError = error;
          if (attempt >= MIGRATION_DEFAULT.MAX_RETRY_COUNT) break;
          const delayMs = this.buildExponentialBackoffDelay(attempt);
          this.logger.debug(MIGRATION_LOG_MSG.CUTOVER_RETRY, {
            migration_id: migrationId, retry_count: attempt + LOCAL_NUM_ONE,
            delay_ms: delayMs, error: error?.message || null});
          await sleep(delayMs);
        }
      }
      await this.recordSpentCutoverRetries(migrationRow, lastError, retryStartedAtMs);
    }

    // Report exhausted cutover retries (folded by migration subject) and record
    // the attempt only when it differs from the migration's persisted state.
    async recordSpentCutoverRetries(migrationRow, lastError, retryStartedAtMs) {
      const migrationId = String(migrationRow.migration_id);
      const lastErrorMessage = lastError?.message || null;
      reportMigrationRetrySpent(this, MIGRATION_CUTOVER_RETRY_WAIT, {
        boundMs: null, elapsedMs: this.now() - retryStartedAtMs,
        lastObserved: () => ({
          attempts: MIGRATION_DEFAULT.MAX_RETRY_COUNT + LOCAL_NUM_ONE,
          lastError: lastErrorMessage}),
        scope: {migrationId}, subject: migrationId});
      const nextErrorMessage = lastErrorMessage || MIGRATION_ERROR_MSG.RETRY_EXHAUSTED;
      const unchanged = String(migrationRow.status) === MIGRATION_STATUS.CUTOVER_PENDING &&
        (migrationRow.error_message ?? null) === nextErrorMessage;
      if (!unchanged) {
        await this.recordMigrationAttempt(
          migrationId, MIGRATION_STATUS.CUTOVER_PENDING, nextErrorMessage);
      }
    }

    // The cutover's one decision: an autocommit compare-and-set of the
    // catalog from the migration's source bytes (exactly as read at
    // admission) to its target record (bytes which carry its stamp, and the
    // partition key derived from them). One applied row is the decision
    // observed; any other answer is decided by the catalog.
    async cutoverCatalog(migrationRow) {
      // The target is derived, and the write's values are built, before the
      // try: a target refused typed propagates unchanged and nothing here is
      // taken for a lost write answer.
      const target = cutoverTargetOf(migrationRow);
      const writeValues = [
        JSON.stringify(target.schema),
        target.partitionKey,
        this.now(),
        migrationRow.table_id,
        migrationRow.source_schema,
      ];
      let written = null;
      let writeError = null;
      try {
        written = await this.executeSql(
          MIGRATION_SQL.UPDATE_TABLE_SCHEMA_FROM_SOURCE,
          writeValues,
        );
      } catch (error) {
        writeError = error;
      }
      if (readAffectedRowCount(written) === LOCAL_NUM_ONE) {
        return CUTOVER_OBSERVATION.DECIDED;
      }
      return this.resolveUncertainCutover(migrationRow, writeError);
    }

    // A cutover write that answered no count of one (a lost answer, a refusal
    // or a guard that missed) is decided by re-reading the catalog. The
    // catalog moves only by these compare-and-sets, so it carries this
    // migration's stamp only if this migration's cutover applied: a stale read
    // can show an older version, which costs a retry or an exposed attempt,
    // never a COMPLETED without the decision.
    async resolveUncertainCutover(migrationRow, writeError) {
      const migrationId = String(migrationRow.migration_id);
      const read = await this.executeReadSql(
        MIGRATION_SQL.SELECT_TABLE_BY_ID,
        [migrationRow.table_id],
      );
      const catalogBytes = read.rows[LOCAL_NUM_ZERO]?.schema_definition ?? null;
      if (readCatalogStamp(catalogBytes) === migrationId) {
        return CUTOVER_OBSERVATION.DECIDED;
      }
      if (catalogBytes === migrationRow.source_schema) {
        throw writeError ||
          new Error(`${MIGRATION_ERROR_MSG.CUTOVER_NOT_APPLIED_PREFIX}${migrationId}`);
      }
      return CUTOVER_OBSERVATION.SOURCE_MISMATCH;
    }

    async exposeCutoverCondition(migrationRow, details) {
      const migrationId = String(migrationRow.migration_id);
      const unchanged = String(migrationRow.status) === MIGRATION_STATUS.CUTOVER_PENDING &&
        (migrationRow.error_message ?? null) === details.errorMessage;
      const log = unchanged && details.fromRecovery ? this.logger.debug : this.logger.error;
      log.call(this.logger, details.logMsg, {
        code: details.code,
        migration_id: migrationId,
        table_id: migrationRow.table_id,
        ...details.extraFields,
      });
      if (!unchanged) {
        await this.recordMigrationAttempt(
          migrationId, MIGRATION_STATUS.CUTOVER_PENDING, details.errorMessage);
      }
    }

    async exposeCutoverSourceMismatch(migrationRow, fromRecovery = false) {
      const migrationId = String(migrationRow.migration_id);
      await this.exposeCutoverCondition(migrationRow, {
        logMsg: MIGRATION_LOG_MSG.CUTOVER_SOURCE_MISMATCH,
        code: MIGRATION_ERROR_CODE.CUTOVER_SOURCE_MISMATCH,
        errorMessage: `${MIGRATION_ERROR_CODE.CUTOVER_SOURCE_MISMATCH}: ` +
          `${MIGRATION_ERROR_MSG.CUTOVER_SOURCE_MISMATCH_PREFIX}${migrationId}`,
        fromRecovery,
      });
    }

    async exposeCutoverTargetInvalid(migrationRow, error, fromRecovery = false) {
      await this.exposeCutoverCondition(migrationRow, {
        logMsg: MIGRATION_LOG_MSG.CUTOVER_TARGET_INVALID,
        code: MIGRATION_ERROR_CODE.CUTOVER_TARGET_INVALID,
        errorMessage: error.message,
        extraFields: {failure: error.message},
        fromRecovery,
      });
    }

    // A stage attempt that did not move the migration (a cutover that did
    // not decide, a stage that failed after DUAL_WRITE) is recorded on the
    // migration: the same-status compare-and-set from `status` with its
    // error, overwriting the previous attempt's. The migration keeps its
    // identity and is recovered forward.
    async recordMigrationAttempt(migrationId, status, errorMessage) {
      await this.transitionMigrationStage(
        migrationId,
        status,
        MIGRATION_STAGE_REASON.ATTEMPT,
        {decidedFromStatus: status, errorMessage},
      );
    }

    // A partition step decided from `options.partitionRow` (the advancer's
    // snapshot of the row), retried within the bound. A failed attempt is
    // recorded on the row under the same compare-and-set, keeping its status:
    // a failure is never the step's progress. A superseded write ends the
    // step for this advancer and is not retried.
    async runPartitionOperationWithRetry(options = {}) {
      const {operation, partitionRow} = options;
      if (!partitionRow || typeof operation !== 'function') {
        throw new Error(LOCAL_STR_1D25J);
      }
      // schema_migration_partitions' primary key (migration_id, partition_id).
      const migrationId = String(partitionRow.migration_id);
      const partitionId = String(partitionRow.partition_id);
      const recorded = {
        retryCount: normalizeInteger(partitionRow.retry_count, LOCAL_NUM_ZERO),
        errorMessage: partitionRow.error_message ?? null,
      };

      let lastError = null;
      const retryStartedAtMs = readWaitClock(this);
      for (let attempt = LOCAL_NUM_ZERO; attempt <= MIGRATION_DEFAULT.MAX_RETRY_COUNT; attempt++) {
        const childBudget = this.migrationTimeoutPolicy.allocateOrThrow({
          timeoutBudget: options.timeoutBudget || null,
          nestedOperation: `partition_${partitionId}_attempt_${attempt}`,
        });
        try {
          return await operation(childBudget);
        } catch (error) {
          rethrowEndOfAdvance(error);
          lastError = error;
          const retryCount = await recordPartitionFailureIfChanged(
            this, partitionRow, recorded, attempt + LOCAL_NUM_ONE, error);
          if (attempt >= MIGRATION_DEFAULT.MAX_RETRY_COUNT) {
            break;
          }
          const delayMs = this.buildExponentialBackoffDelay(attempt);
          // A retry inside a pass changes no state: not persisted output.
          this.logger.debug(MIGRATION_LOG_MSG.PARTITION_RETRY, {
            migration_id: migrationId,
            partition_id: partitionId,
            retry_count: retryCount,
            delay_ms: delayMs,
            error: error?.message || null,
          });
          await sleep(delayMs);
        }
      }

      reportMigrationRetrySpent(this, MIGRATION_PARTITION_RETRY_WAIT, {
        boundMs: null,
        elapsedMs: this.now() - retryStartedAtMs,
        lastObserved: {
          attempts: MIGRATION_DEFAULT.MAX_RETRY_COUNT + LOCAL_NUM_ONE,
          lastError: lastError?.message || null,
        },
        scope: {migrationId, partitionId},
        subject: `${migrationId}:${partitionId}`,
      });
      throw lastError || new Error(MIGRATION_ERROR_MSG.RETRY_EXHAUSTED);
    }
  }

  return Object.fromEntries(
    Object.getOwnPropertyNames(MigrationCoordinatorStageMethods.prototype)
      .filter((methodName) => methodName !== LOCAL_STR_CONSTRUCTOR)
      .map((methodName) => [
        methodName,
        MigrationCoordinatorStageMethods.prototype[methodName],
      ]),
  );
}

export {createMigrationCoordinatorStageMethods};
