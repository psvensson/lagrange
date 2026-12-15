/**
 * PgWire result-to-wire mapping helpers.
 *
 * @module runtime/pgwire-result-mapper
 */

import {PARTICIPANT_COMMIT_OUTCOME} from '../constants/index.js';
import {
  OWNER_FACT_UNAVAILABLE_REASON,
} from '../control-plane/control-plane-owner-fact-read-contract.js';
import {OWNER_CONTRACT_STATE} from
  '../control-plane/owner-contract-outcome.js';
import {
  readAffectedRowCount,
  readExecutedStatementType,
} from '../query/application-database-result.js';
import {AST_TYPE} from '../query/parser-constants.js';
import {QUERY_ERROR_CODE, QUERY_OPERATION} from '../query/query-constants.js';
import {isStatementWriteOutcomeUnknown} from
  '../query/query-execution-budget.js';
import {COMMIT_POINT_REACHED_FIELD} from
  '../query/distributed/distributed-transaction-commit-point.js';
import {readTransactionSettlement} from
  '../query/distributed/distributed-transaction-settlement-outcome.js';
import {
  PARTICIPANT_TRANSACTION_FAILURE_CODE,
} from '../partition/partition-participant-transaction-constants.js';
import {
  PARTITION_MEMBERSHIP_RECOVERY_ERROR,
} from '../partition/partition-membership-recovery-constants.js';
import {isPrepareWriteConflictFailure} from
  '../query/distributed/transaction-participant-error-projection.js';
import {ROUTER_MESSAGE_TIMEOUT_ERROR_CODE} from
  '../transport/transport-error-codes.js';
import {SERVICE_LIFECYCLE_SQL_COMMAND} from
  '../query/service-lifecycle-sql-contract.js';
import {PG_ERROR_CODE} from './pgwire-protocol-constants.js';

const LOCAL_STR_INSERT = 'INSERT';
const LOCAL_STR_UPDATE = 'UPDATE';
const LOCAL_STR_DELETE = 'DELETE';
const LOCAL_STR_STRING = 'string';
const LOCAL_STR_OBJECT = 'object';
const LOCAL_STR_COLUMN = 'column';
const LOCAL_STR_SCHEMA_PROVISIONING_ACTIVE =
  'Schema provisioning remains active';
const LOCAL_STR_UNAVAILABLE = 'unavailable';
const NO_WIRE_ERROR_DETAIL = null;

// A DML result that carries no affected-row count has no truthful
// PostgreSQL command tag (the protocol has no "unknown count" tag), so the
// mapper refuses it as an internal error instead of reporting zero rows.
// Likewise a result that names no statement kind the wire can tag: the tag
// is never guessed from the query text (a write may begin with a comment or
// a CTE), so an untaggable result is refused, never answered `OK`.
const PGWIRE_RESULT_MAPPER_ERROR = Object.freeze({
  MISSING_AFFECTED_ROW_COUNT: 'PGWIRE_MISSING_AFFECTED_ROW_COUNT',
  MISSING_AFFECTED_ROW_COUNT_MESSAGE:
    ' completed without an affected-row count in the engine result; ' +
    'no truthful command tag can be reported',
  UNKNOWN_STATEMENT_TYPE: 'PGWIRE_UNKNOWN_STATEMENT_TYPE',
  UNKNOWN_STATEMENT_TYPE_MESSAGE:
    'the engine result names no statement kind the PostgreSQL wire can ' +
    'tag; no truthful command tag can be reported (statement kind: ',
  UNKNOWN_STATEMENT_TYPE_MESSAGE_END: ')',
});

/**
 * The affected-row count of a DML result, read by the one result-count owner.
 *
 * @param {Object} result - SqlCore result.
 * @param {string} command - INSERT, UPDATE or DELETE.
 * @return {number} The engine-reported count.
 * @throws {Error} code PGWIRE_MISSING_AFFECTED_ROW_COUNT, sqlState XX000,
 *   when the result carries no count (never read as zero rows).
 */
function requireAffectedRowCount(result, command) {
  const count = readAffectedRowCount(result);
  if (count !== null) return count;
  const error = new Error(
    command + PGWIRE_RESULT_MAPPER_ERROR.MISSING_AFFECTED_ROW_COUNT_MESSAGE,
  );
  error.code = PGWIRE_RESULT_MAPPER_ERROR.MISSING_AFFECTED_ROW_COUNT;
  error.sqlState = PG_ERROR_CODE.INTERNAL_ERROR;
  throw error;
}

const fixedTag = (tag) => () => tag;

function resolveSelectCommandTagRowCount(result) {
  if (Array.isArray(result?.rawRows)) {
    return result.rawRows.length;
  }
  return Array.isArray(result?.rows) ? result.rows.length : 0;
}

// Executed statement kind (the engine's parsed statement type, the service
// lifecycle command, or the EXPLAIN DISTRIBUTED operation) -> the
// CommandComplete tag. DML and SELECT carry their counts; every other kind
// is named by its own statement. Kinds the engine refuses to execute
// (DROP TABLE) never reach the mapper.
const COMMAND_TAG_BY_STATEMENT_TYPE = new Map([
  [AST_TYPE.SELECT, (result) =>
    `SELECT ${resolveSelectCommandTagRowCount(result)}`],
  [AST_TYPE.INSERT, (result) =>
    `INSERT 0 ${requireAffectedRowCount(result, LOCAL_STR_INSERT)}`],
  [AST_TYPE.UPDATE, (result) =>
    `UPDATE ${requireAffectedRowCount(result, LOCAL_STR_UPDATE)}`],
  [AST_TYPE.DELETE, (result) =>
    `DELETE ${requireAffectedRowCount(result, LOCAL_STR_DELETE)}`],
  [AST_TYPE.TRUNCATE, fixedTag('TRUNCATE TABLE')],
  [AST_TYPE.CREATE_TABLE, fixedTag('CREATE TABLE')],
  [AST_TYPE.ALTER_TABLE, fixedTag('ALTER TABLE')],
  [AST_TYPE.CREATE_INDEX, fixedTag('CREATE INDEX')],
  [AST_TYPE.DROP_INDEX, fixedTag('DROP INDEX')],
  [AST_TYPE.BEGIN_TRANSACTION, fixedTag('BEGIN')],
  [AST_TYPE.COMMIT, fixedTag('COMMIT')],
  [AST_TYPE.ROLLBACK, fixedTag('ROLLBACK')],
  [QUERY_OPERATION.EXPLAIN_DISTRIBUTED, fixedTag('EXPLAIN')],
  [SERVICE_LIFECYCLE_SQL_COMMAND.CALL_BINDING, fixedTag('CALL')],
  [SERVICE_LIFECYCLE_SQL_COMMAND.CONFIGURE_ACCESS,
    fixedTag('CONFIGURE SERVICE ACCESS')],
  [SERVICE_LIFECYCLE_SQL_COMMAND.CREATE_BINDING, fixedTag('CREATE BINDING')],
  [SERVICE_LIFECYCLE_SQL_COMMAND.INSTALL, fixedTag('INSTALL SERVICE')],
  [SERVICE_LIFECYCLE_SQL_COMMAND.PUBLISH_ARTIFACT,
    fixedTag('PUBLISH SERVICE ARTIFACT')],
  [SERVICE_LIFECYCLE_SQL_COMMAND.UPGRADE, fixedTag('UPGRADE SERVICE')],
  [SERVICE_LIFECYCLE_SQL_COMMAND.REMOVE, fixedTag('REMOVE SERVICE')],
  [SERVICE_LIFECYCLE_SQL_COMMAND.SHOW_ALL, fixedTag('SHOW')],
  [SERVICE_LIFECYCLE_SQL_COMMAND.SHOW_ONE, fixedTag('SHOW')],
]);

/**
 * Derive the CommandComplete tag from the statement kind the engine
 * executed (never from the query text).
 *
 * @param {Object} result - SqlCore result carrying its executed
 *   statement kind.
 * @return {string} PG command tag.
 * @throws {Error} code PGWIRE_UNKNOWN_STATEMENT_TYPE (sqlState XX000) when
 *   the result names no taggable statement kind; code
 *   PGWIRE_MISSING_AFFECTED_ROW_COUNT when a DML result carries no count.
 */
function deriveCommandTag(result) {
  const statementType = readExecutedStatementType(result);
  const tagFor = COMMAND_TAG_BY_STATEMENT_TYPE.get(statementType);
  if (tagFor) return tagFor(result);
  const error = new Error(
    PGWIRE_RESULT_MAPPER_ERROR.UNKNOWN_STATEMENT_TYPE_MESSAGE +
      String(statementType) +
      PGWIRE_RESULT_MAPPER_ERROR.UNKNOWN_STATEMENT_TYPE_MESSAGE_END,
  );
  error.code = PGWIRE_RESULT_MAPPER_ERROR.UNKNOWN_STATEMENT_TYPE;
  error.sqlState = PG_ERROR_CODE.INTERNAL_ERROR;
  throw error;
}

// Engine refusal codes that name a PostgreSQL condition of their own.
const SQLSTATE_BY_ENGINE_ERROR_CODE = new Map([
  [QUERY_ERROR_CODE.MULTIPLE_STATEMENTS_UNSUPPORTED,
    PG_ERROR_CODE.FEATURE_NOT_SUPPORTED],
  [QUERY_ERROR_CODE.UNSUPPORTED_SQL_FEATURE,
    PG_ERROR_CODE.FEATURE_NOT_SUPPORTED],
  [QUERY_ERROR_CODE.TRANSACTION_CONTROL_SYNTAX_ERROR,
    PG_ERROR_CODE.SYNTAX_ERROR],
  [QUERY_ERROR_CODE.SYSTEM_TABLE_WRITE_REFUSED,
    PG_ERROR_CODE.INSUFFICIENT_PRIVILEGE],
  [QUERY_ERROR_CODE.SYSTEM_TABLE_NAME_RESERVED,
    PG_ERROR_CODE.INSUFFICIENT_PRIVILEGE],
  [QUERY_ERROR_CODE.NO_TRANSACTION,
    PG_ERROR_CODE.NO_ACTIVE_SQL_TRANSACTION],
  [QUERY_ERROR_CODE.LOCK_NOT_AVAILABLE,
    PG_ERROR_CODE.LOCK_NOT_AVAILABLE],
  [QUERY_ERROR_CODE.TOPOLOGY_TRANSITION_ACTIVE,
    PG_ERROR_CODE.LOCK_NOT_AVAILABLE],
  [PARTICIPANT_TRANSACTION_FAILURE_CODE.TOPOLOGY_TRANSITION_ACTIVE,
    PG_ERROR_CODE.LOCK_NOT_AVAILABLE],
  [QUERY_ERROR_CODE.STALE_PARTITION_EPOCH,
    PG_ERROR_CODE.SERIALIZATION_FAILURE],
  [PARTICIPANT_TRANSACTION_FAILURE_CODE.REMOVAL_FENCED,
    PG_ERROR_CODE.SERIALIZATION_FAILURE],
  [PARTITION_MEMBERSHIP_RECOVERY_ERROR.RETIRED_MEMBER_FENCED,
    PG_ERROR_CODE.SERIALIZATION_FAILURE],
  [QUERY_ERROR_CODE.PROVISIONING_UNAVAILABLE,
    PG_ERROR_CODE.CANNOT_CONNECT_NOW],
  [QUERY_ERROR_CODE.TABLE_PARTITION_PROVISIONING_RETRYABLE,
    PG_ERROR_CODE.CANNOT_CONNECT_NOW],
  [QUERY_ERROR_CODE.PARTITION_EPOCH_EVIDENCE_DEFERRED,
    PG_ERROR_CODE.CANNOT_CONNECT_NOW],
  [QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE,
    PG_ERROR_CODE.CANNOT_CONNECT_NOW],
  [QUERY_ERROR_CODE.FORMATION_PENDING,
    PG_ERROR_CODE.CANNOT_CONNECT_NOW],
  [OWNER_FACT_UNAVAILABLE_REASON.NOT_LEADER,
    PG_ERROR_CODE.CANNOT_CONNECT_NOW],
  [OWNER_FACT_UNAVAILABLE_REASON.APPLY_BEHIND_COMMIT,
    PG_ERROR_CODE.CANNOT_CONNECT_NOW],
  [OWNER_FACT_UNAVAILABLE_REASON.ELECTION_LOG_NOT_APPLIED,
    PG_ERROR_CODE.CANNOT_CONNECT_NOW],
  [OWNER_FACT_UNAVAILABLE_REASON.BELOW_INDEX_FLOOR,
    PG_ERROR_CODE.CANNOT_CONNECT_NOW],
  [OWNER_FACT_UNAVAILABLE_REASON.BELOW_TERM_FLOOR,
    PG_ERROR_CODE.CANNOT_CONNECT_NOW],
  [OWNER_FACT_UNAVAILABLE_REASON.PUBLISHED_LEADER_UNUSABLE,
    PG_ERROR_CODE.CANNOT_CONNECT_NOW],
  [OWNER_FACT_UNAVAILABLE_REASON.READ_FAILED,
    PG_ERROR_CODE.CANNOT_CONNECT_NOW],
  [OWNER_FACT_UNAVAILABLE_REASON.UNEXPECTED_SERVING_REPLICA,
    PG_ERROR_CODE.CANNOT_CONNECT_NOW],
  [OWNER_FACT_UNAVAILABLE_REASON.QUORUM_UNAVAILABLE,
    PG_ERROR_CODE.CANNOT_CONNECT_NOW],
  [OWNER_FACT_UNAVAILABLE_REASON.BELOW_READ_INDEX_BARRIER,
    PG_ERROR_CODE.CANNOT_CONNECT_NOW],
  [OWNER_FACT_UNAVAILABLE_REASON.READ_CANCELLED,
    PG_ERROR_CODE.QUERY_CANCELED],
  [QUERY_ERROR_CODE.TRANSACTION_CONFLICT,
    PG_ERROR_CODE.SERIALIZATION_FAILURE],
  [QUERY_ERROR_CODE.WRITE_CONFLICT,
    PG_ERROR_CODE.SERIALIZATION_FAILURE],
  [PARTICIPANT_TRANSACTION_FAILURE_CODE.NOT_ACTIVE,
    PG_ERROR_CODE.SERIALIZATION_FAILURE],
  [QUERY_ERROR_CODE.TRANSACTION_DECISION_IN_DOUBT,
    PG_ERROR_CODE.TRANSACTION_RESOLUTION_UNKNOWN],
  [QUERY_ERROR_CODE.TIMEOUT,
    PG_ERROR_CODE.TRANSACTION_TIMEOUT],
  [ROUTER_MESSAGE_TIMEOUT_ERROR_CODE,
    PG_ERROR_CODE.TRANSACTION_TIMEOUT],
]);

const EMPTY_PARTICIPANT_LIST = Object.freeze([]);

function rawParticipantArray(error) {
  return Array.isArray(error?.participantFailures) ?
    error.participantFailures.filter(
      (entry) => entry && typeof entry === LOCAL_STR_OBJECT,
    ) :
    EMPTY_PARTICIPANT_LIST;
}

function failureEntriesOf(failure) {
  const entries = rawParticipantArray(failure);
  return failure?.firstFailedParticipant &&
    typeof failure.firstFailedParticipant === LOCAL_STR_OBJECT ?
    [failure.firstFailedParticipant, ...entries] :
    entries;
}

function hasConflictFailure(failure) {
  return isPrepareWriteConflictFailure(failure) ||
    failureEntriesOf(failure).some(isPrepareWriteConflictFailure);
}

function lookupMappedSqlState(entry) {
  return SQLSTATE_BY_ENGINE_ERROR_CODE.get(entry?.errorCode) ??
    SQLSTATE_BY_ENGINE_ERROR_CODE.get(entry?.code) ??
    SQLSTATE_BY_ENGINE_ERROR_CODE.get(entry?.failureCode);
}

function resolveParticipantEntrySqlState(failure) {
  for (const entry of failureEntriesOf(failure)) {
    const mapped = lookupMappedSqlState(entry);
    if (mapped) return mapped;
  }
  return PG_ERROR_CODE.INTERNAL_ERROR;
}

function hasUnknownTransactionOutcome(
  failure,
  allowStatementWriteOutcomeUnknown = true,
) {
  if (
    allowStatementWriteOutcomeUnknown &&
    isStatementWriteOutcomeUnknown(failure)
  ) {
    return true;
  }
  if (failure?.errorCode === QUERY_ERROR_CODE.TRANSACTION_DECISION_IN_DOUBT) {
    return true;
  }
  if (failure?.[COMMIT_POINT_REACHED_FIELD] === true) return true;
  const settlement = readTransactionSettlement(failure);
  return settlement !== null &&
    settlement.outcome === PARTICIPANT_COMMIT_OUTCOME.UNKNOWN;
}

function forbidsSerializationRetrySqlState(failure) {
  const settlement = readTransactionSettlement(failure);
  return settlement !== null && settlement.storageRetrySafe === false;
}

function resolveKnownFailureSqlState(failure) {
  let sqlState;
  if (typeof failure?.sqlState === LOCAL_STR_STRING) {
    sqlState = failure.sqlState;
  } else if (hasConflictFailure(failure)) {
    sqlState = PG_ERROR_CODE.SERIALIZATION_FAILURE;
  } else {
    sqlState = lookupMappedSqlState(failure) ??
      resolveParticipantEntrySqlState(failure);
  }
  return sqlState;
}

/**
 * The SQLSTATE an ErrorResponse carries for a failure: 08007 whenever
 * transaction resolution is unknown, else the failure's own sqlState, else
 * the PostgreSQL condition its engine error code, failureCode, or participant
 * failures name (never mapping a storage-retry-unsafe failure to 40001),
 * else XX000.
 *
 * @param {Object} failure - Thrown error or failed SqlCore result fields.
 * @param {Object} [options] - Optional resolution flags.
 * @param {boolean} [options.allowStatementWriteOutcomeUnknown=true] - False
 *   for in-block statement errors where resolveFailedStatementOutcome already
 *   classified the block as FAILED rather than transaction-resolution-unknown.
 * @return {string} SQLSTATE.
 */
function resolveFailureSqlState(failure, options = undefined) {
  const allowStatementWriteOutcomeUnknown =
    options?.allowStatementWriteOutcomeUnknown !== false;
  if (hasUnknownTransactionOutcome(failure, allowStatementWriteOutcomeUnknown)) {
    return PG_ERROR_CODE.TRANSACTION_RESOLUTION_UNKNOWN;
  }
  const candidate = resolveKnownFailureSqlState(failure);
  return candidate === PG_ERROR_CODE.SERIALIZATION_FAILURE &&
      forbidsSerializationRetrySqlState(failure) ?
    PG_ERROR_CODE.INTERNAL_ERROR :
    candidate;
}

function extractParticipantFailureWireDetail(error) {
  const participantFailures = rawParticipantArray(error);
  let firstFailedParticipant = NO_WIRE_ERROR_DETAIL;
  if (
    error?.firstFailedParticipant &&
    typeof error.firstFailedParticipant === LOCAL_STR_OBJECT
  ) {
    firstFailedParticipant = error.firstFailedParticipant;
  } else if (participantFailures.length > 0) {
    firstFailedParticipant = participantFailures[0];
  }
  if (firstFailedParticipant === NO_WIRE_ERROR_DETAIL) {
    return NO_WIRE_ERROR_DETAIL;
  }
  return {
    participantFailuresOmittedCount: Math.max(
      0,
      participantFailures.length - 1,
    ),
    firstFailedParticipant,
  };
}

/**
 * Extract the structured PG-wire ErrorResponse detail payload for an engine
 * error. Preserves explicit `error.detail`, projects distributed participant
 * failure summaries (`participantFailuresOmittedCount` and
 * `firstFailedParticipant`), or forwards structured `error.details`.
 *
 * @param {Object} error - Thrown error or failed SqlCore result fields.
 * @return {string|Object|null} ErrorResponse detail value, or null.
 */
function extractWireErrorDetail(error) {
  if (error?.detail !== undefined && error?.detail !== null) {
    return error.detail;
  }
  const participantDetail = extractParticipantFailureWireDetail(error);
  if (participantDetail !== NO_WIRE_ERROR_DETAIL) {
    return participantDetail;
  }
  if (error?.details && typeof error.details === LOCAL_STR_OBJECT) {
    return error.details;
  }
  return NO_WIRE_ERROR_DETAIL;
}

/**
 * Raise a retryable PostgreSQL 55P03 error when a schema provisioning job
 * remains pending or its request deadline expires while active.
 *
 * @param {Object} result - SqlCore execution result.
 */
function throwIfProvisioningDeadlineExpired(result) {
  const provisioningRemainsActive =
    result?.provisioningDeadlineExpired === true ||
    result?.contractState === OWNER_CONTRACT_STATE.PENDING;
  if (!provisioningRemainsActive || typeof result?.jobId !== LOCAL_STR_STRING) {
    return;
  }
  const error = new Error(LOCAL_STR_SCHEMA_PROVISIONING_ACTIVE);
  error.sqlState = PG_ERROR_CODE.LOCK_NOT_AVAILABLE;
  error.detail = {
    provisioning_job_id: result.jobId,
    retry_after_ms:
      Number.isSafeInteger(result.retryAfterMs) && result.retryAfterMs > 0 ?
        result.retryAfterMs :
        LOCAL_STR_UNAVAILABLE,
  };
  throw error;
}

/**
 * Whether a failed SqlCore result is the engine's "the query text holds no
 * statement" answer (PostgreSQL answers it with EmptyQueryResponse).
 *
 * @param {Object} result - SqlCore result.
 * @return {boolean}
 */
function isEmptyStatementResult(result) {
  return result?.success === false &&
    result?.errorCode === QUERY_ERROR_CODE.EMPTY_STATEMENT;
}

function normalizeColumnDescriptor(col) {
  if (typeof col === LOCAL_STR_STRING) {
    return {name: col};
  }
  return {
    ...col,
    name: col.name || LOCAL_STR_COLUMN,
  };
}

/**
 * Extract column descriptors from a SqlCore result.
 *
 * @param {Object} result - SqlCore result.
 * @return {Array<Object>}
 */
function extractColumns(result) {
  if (Array.isArray(result?.columnDescriptors)) {
    return result.columnDescriptors.map(normalizeColumnDescriptor);
  }
  if (Array.isArray(result?.columns)) {
    return result.columns.map(normalizeColumnDescriptor);
  }
  if (Array.isArray(result?.rows) && result.rows.length > 0) {
    return Object.keys(result.rows[0]).map((k) => ({name: k}));
  }
  return [];
}

/**
 * Extract row values from a SqlCore result row.
 *
 * @param {Object} row - Single result row.
 * @param {Array<{name: string}>} columns - Column descriptors.
 * @return {Array<string|null>}
 */
function extractRowValues(row, columns) {
  if (Array.isArray(row)) return row.map((v) => v ?? null);
  return columns.map((c) => {
    const v = row[c.name];
    return v === undefined ? null : v;
  });
}

export {
  deriveCommandTag,
  extractColumns,
  extractRowValues,
  extractWireErrorDetail,
  isEmptyStatementResult,
  resolveFailureSqlState,
  throwIfProvisioningDeadlineExpired,
};
