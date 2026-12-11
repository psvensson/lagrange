import {types as utilTypes} from 'node:util';
import {
  APPLICATION_DATABASE_ERROR_CODE,
  APPLICATION_DATABASE_ERROR_MSG,
} from './application-database-constants.js';
import {
  copyResultPreservingLazyRows,
  readOwnOrLazyRows,
} from './sql-value-presentation.js';

// The public Application Database result and failure-cause shapes.
//
// SqlCore returns an INTERNAL result that carries the cluster's shape
// (partitions, read-authority witnesses, participant results, the distributed
// plan, HLC timestamps naming the serving node). The facade is the public
// boundary, so it projects that result to the one public shape an application
// sees: a frozen null-prototype `{rows, affectedRows}`. Row-level internals
// (`_partition_id`, ...) are already removed by SqlCore's owner projection
// (TableCreationService.stripPartitionDetails, applied in
// SqlCore.executeQuery); this module only copies the application's own row
// data. A raw error THROWN by SqlCore is likewise reduced to primitive
// `{code, message}` before it becomes an ApplicationDatabaseError cause.
//
// This module is also the ONE reader of a SqlCore result's affected-row
// count for every public SQL surface (the application facade here, the
// PostgreSQL wire command tags in src/runtime/pgwire-result-mapper.js). The
// engine's canonical count field is `affectedRows`; the partition's own
// `changes` and a client library's `rowCount` are not engine result fields.
// The reader keeps "no count" (null) distinct from zero rows: each surface
// decides what an absent count means for its statement, and a surface never
// learns the field name on its own.
//
// It is likewise the ONE owner of the executed statement kind a SqlCore
// result carries (`statementType`): SqlCore stamps the kind of the statement
// it actually executed (the parsed statement type it dispatched on, or the
// service lifecycle command), and a surface that must name the statement
// (the PostgreSQL wire command tag) reads that kind here, never the query
// text, which may begin with comments or a CTE.

const APPLICATION_DATABASE_RESULT_FIELD = Object.freeze({
  AFFECTED_ROWS: 'affectedRows',
  ROWS: 'rows',
  STATEMENT_TYPE: 'statementType',
});
const APPLICATION_DATABASE_CAUSE_FIELD = Object.freeze({
  CODE: 'code',
  MESSAGE: 'message',
});
const NO_AFFECTED_ROWS = 0;
const NO_AFFECTED_ROW_COUNT = null;
const NO_CAUSE_FIELD = null;
const UUID_PATTERN =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu;
const HOST_PORT_PATTERN =
  /\b(?:127\.0\.0\.1|localhost|\d{1,3}(?:\.\d{1,3}){3}):\d+\b/u;
const INTERNAL_LOCATOR_PATTERN =
  /\/partition\/|\b[a-z][a-z0-9_-]*-p\d+(?:-r\d+)?\b|application:[^:\s]+:[^\s]+|\b(?:node|replica|partition)[-_][a-z0-9_-]+\b|\b(?:partition|replica|node|leader|participant|peer|member|host)\s*(?:id)?\s*[:=]\s*\S+/iu;
const INTERNAL_TX_ID_PATTERN = /\btransaction\s+[0-9a-f]{16,}\b/iu;
const INTERNAL_PATH_PATTERN =
  /(?:^|\s)\/(?:home|mnt|tmp|var|etc|usr|opt)\/\S+/u;
const SANITIZED_PUBLIC_MESSAGE_BY_CODE = Object.freeze({
  [APPLICATION_DATABASE_ERROR_CODE.RUNTIME_START_FAILED]:
    APPLICATION_DATABASE_ERROR_MSG.RUNTIME_START_FAILED,
  [APPLICATION_DATABASE_ERROR_CODE.SQL_CORE_UNAVAILABLE]:
    APPLICATION_DATABASE_ERROR_MSG.SQL_CORE_UNAVAILABLE,
  [APPLICATION_DATABASE_ERROR_CODE.TRANSACTION_OUTCOME_UNKNOWN]:
    APPLICATION_DATABASE_ERROR_MSG.TRANSACTION_OUTCOME_UNKNOWN,
  DISTRIBUTED_PARTICIPANT_FAILURE:
    'Database operation failed due to transient storage unavailability',
  NO_TRANSACTION:
    'The active transaction is no longer held by the database',
  ROUTING_METADATA_UNAVAILABLE:
    'Database routing authority is temporarily unavailable',
  STALE_PARTITION_EPOCH:
    'Database operation aborted due to routing epoch change',
  TIMEOUT: 'Database operation timed out',
  TOPOLOGY_TRANSITION_ACTIVE:
    'Database operation deferred during storage topology transition',
  TRANSACTION_COMMIT_DECIDED:
    'Transaction commit was already decided and cannot be rolled back',
  TRANSACTION_CONFLICT: 'Transaction aborted due to conflict',
  TRANSACTION_DECISION_IN_DOUBT:
    APPLICATION_DATABASE_ERROR_MSG.TRANSACTION_OUTCOME_UNKNOWN,
  TRANSACTION_STATE_PERSISTENCE_UNAVAILABLE:
    'Database transaction state persistence is temporarily unavailable',
  WRITE_CONFLICT: 'Write conflict detected',
});
const regExpTest = RegExp.prototype.test;
const LOCAL_STR_OBJECT = 'object';
const LOCAL_STR_FUNCTION = 'function';
const LOCAL_STR_STRING = 'string';
const LOCAL_STR_VALUE = 'value';
const ArrayConstructor = Array;
const arrayIsArray = Array.isArray;
const numberIsSafeInteger = Number.isSafeInteger;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;
const reflectApply = Reflect.apply;
const {isProxy} = utilTypes;

function isInspectableObject(value) {
  return value !== null &&
    (typeof value === LOCAL_STR_OBJECT || typeof value === LOCAL_STR_FUNCTION) &&
    !isProxy(value);
}

function readOwnDataValue(source, property) {
  if (!isInspectableObject(source)) return undefined;
  const descriptor = objectGetOwnPropertyDescriptor(source, property);
  return descriptor && objectHasOwn(descriptor, LOCAL_STR_VALUE) ?
    descriptor.value :
    undefined;
}

function defineDataProperty(target, key, value) {
  reflectApply(objectDefineProperty, Object, [target, key, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  }]);
}

function projectRow(row) {
  if (!isInspectableObject(row)) return row;
  const projected = {};
  const keys = objectKeys(row);
  for (let index = 0; index < keys.length; index++) {
    const descriptor = objectGetOwnPropertyDescriptor(row, keys[index]);
    if (descriptor && objectHasOwn(descriptor, LOCAL_STR_VALUE)) {
      defineDataProperty(projected, keys[index], descriptor.value);
    }
  }
  return projected;
}

function projectRows(result) {
  const rows = readOwnOrLazyRows(result);
  if (!arrayIsArray(rows) || isProxy(rows)) return new ArrayConstructor(0);
  const projected = new ArrayConstructor(rows.length);
  for (let index = 0; index < rows.length; index++) {
    defineDataProperty(projected, index, projectRow(rows[index]));
  }
  return projected;
}

/**
 * Read the affected-row count a SqlCore result reports.
 * @param {Object} result - SqlCore result.
 * @return {?number} The non-negative safe-integer count, or null when the
 *   result carries no readable count (absent is never read as zero rows).
 */
function readAffectedRowCount(result) {
  const affectedRows = readOwnDataValue(
    result,
    APPLICATION_DATABASE_RESULT_FIELD.AFFECTED_ROWS,
  );
  return isAffectedRowCount(affectedRows) ?
    affectedRows + NO_AFFECTED_ROWS :
    NO_AFFECTED_ROW_COUNT;
}

/**
 * Stamp the kind of the statement SqlCore executed on its result.
 * @param {Object} result - SqlCore result.
 * @param {string} statementType - The executed statement kind (a parsed
 *   statement type, or a service lifecycle command).
 * @return {Object} A copy of the result carrying the kind; a non-object
 *   result is returned unchanged.
 */
function withExecutedStatementType(result, statementType) {
  if (result === null || typeof result !== LOCAL_STR_OBJECT) return result;
  const copy = copyResultPreservingLazyRows(result);
  defineDataProperty(
    copy,
    APPLICATION_DATABASE_RESULT_FIELD.STATEMENT_TYPE,
    statementType,
  );
  return copy;
}

/**
 * Read the kind of the statement a SqlCore result reports it executed.
 * @param {Object} result - SqlCore result.
 * @return {?string} The executed statement kind, or null when the result
 *   carries none (never guessed from the query text).
 */
function readExecutedStatementType(result) {
  const statementType = readOwnDataValue(
    result,
    APPLICATION_DATABASE_RESULT_FIELD.STATEMENT_TYPE,
  );
  return typeof statementType === LOCAL_STR_STRING && statementType.length > 0 ?
    statementType :
    null;
}

function isAffectedRowCount(value) {
  return numberIsSafeInteger(value) && value >= NO_AFFECTED_ROWS;
}

/**
 * Sum the affected-row counts of a statement's answered parts (partition
 * answers, participant results). A part whose count is absent or not a
 * count leaves the statement's count unknown: the sum is null, never a
 * total that reads the missing part as zero rows (or guesses it).
 * @param {Array<*>} counts - One count per answered part.
 * @return {?number} The total, or null when any part's count is unknown.
 */
function sumAffectedRowCounts(counts) {
  let total = NO_AFFECTED_ROWS;
  for (let index = 0; index < counts.length; index++) {
    if (!isAffectedRowCount(counts[index])) return NO_AFFECTED_ROW_COUNT;
    total += counts[index];
  }
  return total;
}

/**
 * The result field carrying a statement's affected-row count: present with
 * a known count, absent (so every reader sees "no count") with an unknown
 * one.
 * @param {?number} count - The count, or null when unknown.
 * @return {Object} `{affectedRows: count}` or `{}`.
 */
function affectedRowsField(count) {
  return count === NO_AFFECTED_ROW_COUNT ?
    {} :
    {[APPLICATION_DATABASE_RESULT_FIELD.AFFECTED_ROWS]: count};
}

function projectAffectedRows(result) {
  const affectedRows = readAffectedRowCount(result);
  return affectedRows === NO_AFFECTED_ROW_COUNT ?
    NO_AFFECTED_ROWS :
    affectedRows;
}

/**
 * Project a successful SqlCore result to the public result shape.
 * `rows` is the statement's row data (an empty array when the statement
 * produced none); `affectedRows` is the engine-reported mutation count, or 0
 * when the statement reported none (reads, DDL).
 * @param {Object} result - SqlCore result with `success: true`.
 * @return {Readonly<{rows: Object[], affectedRows: number}>}
 */
function projectApplicationDatabaseResult(result) {
  const projected = objectCreate(null);
  projected.affectedRows = projectAffectedRows(result);
  projected.rows = projectRows(result);
  return objectFreeze(projected);
}

function containsInternalTopologyToken(message) {
  return (
    reflectApply(regExpTest, UUID_PATTERN, [message]) ||
    reflectApply(regExpTest, HOST_PORT_PATTERN, [message]) ||
    reflectApply(regExpTest, INTERNAL_LOCATOR_PATTERN, [message]) ||
    reflectApply(regExpTest, INTERNAL_TX_ID_PATTERN, [message]) ||
    reflectApply(regExpTest, INTERNAL_PATH_PATTERN, [message])
  );
}

/**
 * Scrub topology locators, internal node/partition/replica/session IDs, and
 * host paths from public engine error messages while preserving clean SQL and
 * application-visible diagnostic messages.
 * @param {?string} code
 * @param {?string} rawMessage
 * @return {?string}
 */
function sanitizePublicEngineMessage(code, rawMessage) {
  if (typeof rawMessage !== LOCAL_STR_STRING || rawMessage.length === 0) {
    return rawMessage;
  }
  if (!containsInternalTopologyToken(rawMessage)) {
    return rawMessage;
  }
  const fixed = typeof code === LOCAL_STR_STRING ?
    SANITIZED_PUBLIC_MESSAGE_BY_CODE[code] :
    undefined;
  return fixed ?? APPLICATION_DATABASE_ERROR_MSG.QUERY_FAILED;
}

function readCauseString(source, property) {
  const value = readOwnDataValue(source, property);
  return typeof value === LOCAL_STR_STRING && value.length > 0 ?
    value :
    NO_CAUSE_FIELD;
}

/**
 * Reduce a value THROWN by SqlCore to the primitive cause an application may
 * see. Nothing else of the engine error (stack, participant, node, partition
 * or address fields, nested causes) crosses the public boundary.
 * @param {*} thrown
 * @return {Readonly<{code: ?string, message: ?string}>}
 */
function projectEngineFailureCause(thrown) {
  const cause = objectCreate(null);
  const code = readCauseString(thrown, APPLICATION_DATABASE_CAUSE_FIELD.CODE);
  const rawMessage = readCauseString(
    thrown,
    APPLICATION_DATABASE_CAUSE_FIELD.MESSAGE,
  );
  cause.code = code;
  cause.message = rawMessage === NO_CAUSE_FIELD ?
    NO_CAUSE_FIELD :
    sanitizePublicEngineMessage(code, rawMessage);
  return objectFreeze(cause);
}

export {
  affectedRowsField,
  sumAffectedRowCounts,
  projectApplicationDatabaseResult,
  projectEngineFailureCause,
  readAffectedRowCount,
  readExecutedStatementType,
  sanitizePublicEngineMessage,
  withExecutedStatementType,
};
