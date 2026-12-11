/**
 * Canonical public outcome, provenance, and settlement projection for
 * `ApplicationDatabaseError`.
 *
 * Maps internal coordinator `transactionSettlement` facts and engine failure
 * shapes into Core-branded `ApplicationDatabaseError` instances while
 * scrubbing internal topology, enforcing fail-closed retry semantics, and
 * keeping callback-originated exceptions strictly isolated from engine
 * metadata.
 *
 * @module query/application-database-outcome
 */

import {types as utilTypes} from 'node:util';
import {PARTICIPANT_COMMIT_OUTCOME} from '../constants/index.js';
import {
  OWNER_FACT_UNAVAILABLE_REASON,
} from '../control-plane/control-plane-owner-fact-read-contract.js';
import {
  PARTICIPANT_TRANSACTION_FAILURE_CODE,
} from '../partition/partition-participant-transaction-constants.js';
import {
  PARTITION_MEMBERSHIP_RECOVERY_ERROR,
} from '../partition/partition-membership-recovery-constants.js';
import {ROUTER_MESSAGE_TIMEOUT_ERROR_CODE} from
  '../transport/transport-error-codes.js';
import {
  APPLICATION_DATABASE_ERROR_CODE,
  APPLICATION_DATABASE_ERROR_MSG,
  APPLICATION_DATABASE_FAILURE_PROVENANCE,
  APPLICATION_DATABASE_TRANSACTION_OUTCOME,
  APPLICATION_DATABASE_TRANSACTION_SETTLEMENT,
} from './application-database-constants.js';
import {
  createApplicationDatabaseError,
  isCoreBrandedApplicationDatabaseError,
} from './application-database-error.js';
import {
  projectEngineFailureCause,
  sanitizePublicEngineMessage,
} from './application-database-result.js';
import {COMMIT_POINT_REACHED_FIELD} from
  './distributed/distributed-transaction-commit-point.js';
import {
  TRANSACTION_SETTLEMENT_STATE,
  readTransactionSettlement,
} from './distributed/distributed-transaction-settlement-outcome.js';
import {QUERY_ERROR_CODE} from './query-constants.js';
import {isStatementWriteOutcomeUnknown} from './query-execution-budget.js';

const LOCAL_STR_BEGIN = 'begin';
const LOCAL_STR_COMMIT = 'commit';
const LOCAL_STR_ROLLBACK = 'rollback';
const LOCAL_STR_TRANSACTION = 'transaction';
const LOCAL_STR_STRING = 'string';
const LOCAL_STR_OBJECT = 'object';
const LOCAL_STR_FUNCTION = 'function';
const LOCAL_STR_VALUE = 'value';
const LOCAL_STR_STAGE = 'stage';
const LOCAL_STR_FAILURE_CODE = 'failureCode';
const LOCAL_STR_PARTICIPANT_FAILURES = 'participantFailures';
const LOCAL_STR_ROLLBACK_FAILED_PARTICIPANTS = 'rollbackFailedParticipants';
const ROLLBACK_FAILED_PUBLIC_MSG = 'Transaction rollback failed';
const NO_RETRY_AFTER_MS = null;

const FAILURE_METADATA_PROPERTY = Object.freeze({
  CODE: 'code',
  DEFERRED: 'deferred',
  DEFER_RETRY: 'deferRetry',
  ERROR: 'error',
  ERROR_CODE: 'errorCode',
  MESSAGE: 'message',
  RETRY_AFTER_MS: 'retryAfterMs',
  SUCCESS: 'success',
});

// Explicit total mapping from canonical coordinator outcome
// (`PARTICIPANT_COMMIT_OUTCOME`, uppercase) to public
// `APPLICATION_DATABASE_TRANSACTION_OUTCOME` (lowercase).
const PUBLIC_OUTCOME_BY_COORDINATOR_OUTCOME = Object.freeze({
  [PARTICIPANT_COMMIT_OUTCOME.NOT_COMMITTED]:
    APPLICATION_DATABASE_TRANSACTION_OUTCOME.NOT_COMMITTED,
  [PARTICIPANT_COMMIT_OUTCOME.COMMITTED]:
    APPLICATION_DATABASE_TRANSACTION_OUTCOME.COMMITTED,
  [PARTICIPANT_COMMIT_OUTCOME.UNKNOWN]:
    APPLICATION_DATABASE_TRANSACTION_OUTCOME.UNKNOWN,
});

const ADMISSION_PROVENANCE_CODES = Object.freeze(new Set([
  APPLICATION_DATABASE_ERROR_CODE.APPLICATION_ID_REQUIRED,
  APPLICATION_DATABASE_ERROR_CODE.DIAGNOSTIC_STATEMENT_RESERVED,
  APPLICATION_DATABASE_ERROR_CODE.INVALID_ARGUMENT,
  APPLICATION_DATABASE_ERROR_CODE.RUNTIME_ACTIVE,
  APPLICATION_DATABASE_ERROR_CODE.RUNTIME_NOT_STARTED,
  APPLICATION_DATABASE_ERROR_CODE.RUNTIME_START_FAILED,
  APPLICATION_DATABASE_ERROR_CODE.RUNTIME_STOPPED,
  APPLICATION_DATABASE_ERROR_CODE.RUNTIME_STOP_TIMEOUT,
  APPLICATION_DATABASE_ERROR_CODE.TRANSACTION_CLOSED,
  APPLICATION_DATABASE_ERROR_CODE.TRANSACTION_CONTROL_RESERVED,
  APPLICATION_DATABASE_ERROR_CODE.TRANSACTION_NESTED,
  QUERY_ERROR_CODE.MULTIPLE_STATEMENTS_UNSUPPORTED,
  QUERY_ERROR_CODE.RUNTIME_ACCESS_DENIED,
  QUERY_ERROR_CODE.SYSTEM_TABLE_NAME_RESERVED,
  QUERY_ERROR_CODE.SYSTEM_TABLE_WRITE_REFUSED,
  QUERY_ERROR_CODE.TRANSACTION_ACTIVE,
  QUERY_ERROR_CODE.TRANSACTION_CONTROL_SYNTAX_ERROR,
  QUERY_ERROR_CODE.UNSUPPORTED_SQL_FEATURE,
]));

const INFRASTRUCTURE_PROVENANCE_CODES = Object.freeze(new Set([
  APPLICATION_DATABASE_ERROR_CODE.SQL_CORE_UNAVAILABLE,
  QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE,
  QUERY_ERROR_CODE.FORMATION_PENDING,
  QUERY_ERROR_CODE.PARTITION_EPOCH_EVIDENCE_DEFERRED,
  QUERY_ERROR_CODE.PARTITION_NOT_FOUND,
  QUERY_ERROR_CODE.PROVISIONING_UNAVAILABLE,
  QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE,
  QUERY_ERROR_CODE.STALE_INDEX_CATALOG,
  QUERY_ERROR_CODE.STALE_PARTITION_EPOCH,
  QUERY_ERROR_CODE.TABLE_PARTITION_PROVISIONING_RETRYABLE,
  QUERY_ERROR_CODE.TIMEOUT,
  QUERY_ERROR_CODE.TOPOLOGY_TRANSITION_ACTIVE,
  QUERY_ERROR_CODE.TRANSACTION_RECOVERY_INCOMPLETE,
  QUERY_ERROR_CODE.TRANSACTION_STATE_PERSISTENCE_UNAVAILABLE,
  QUERY_ERROR_CODE.TRANSACTION_STATE_PERSIST_FAILED,
  PARTICIPANT_TRANSACTION_FAILURE_CODE.REMOVAL_FENCED,
  PARTICIPANT_TRANSACTION_FAILURE_CODE.TOPOLOGY_TRANSITION_ACTIVE,
  PARTITION_MEMBERSHIP_RECOVERY_ERROR.RETIRED_MEMBER_FENCED,
  ROUTER_MESSAGE_TIMEOUT_ERROR_CODE,
  ...Object.values(OWNER_FACT_UNAVAILABLE_REASON),
]));

const RUNTIME_UNAVAILABLE_CODES = Object.freeze(new Set([
  APPLICATION_DATABASE_ERROR_CODE.RUNTIME_ACTIVE,
  APPLICATION_DATABASE_ERROR_CODE.RUNTIME_NOT_STARTED,
  APPLICATION_DATABASE_ERROR_CODE.RUNTIME_START_FAILED,
  APPLICATION_DATABASE_ERROR_CODE.RUNTIME_STOPPED,
  APPLICATION_DATABASE_ERROR_CODE.RUNTIME_STOP_TIMEOUT,
  APPLICATION_DATABASE_ERROR_CODE.SQL_CORE_UNAVAILABLE,
]));

const arrayIsArray = Array.isArray;
const numberIsFinite = Number.isFinite;
const numberIsSafeInteger = Number.isSafeInteger;
const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const reflectApply = Reflect.apply;
const setHas = Set.prototype.has;
const {isNativeError, isProxy} = utilTypes;

function readOwnData(source, property) {
  if (
    source === null ||
    (typeof source !== LOCAL_STR_OBJECT && typeof source !== LOCAL_STR_FUNCTION) ||
    isProxy(source)
  ) {
    return undefined;
  }
  const descriptor = objectGetOwnPropertyDescriptor(source, property);
  return descriptor && objectHasOwn(descriptor, LOCAL_STR_VALUE) ?
    descriptor.value :
    undefined;
}

function readFirstOwnString(source, primaryKey, secondaryKey) {
  const first = readOwnData(source, primaryKey);
  if (typeof first === LOCAL_STR_STRING && first.length > 0) {
    return first;
  }
  const second = readOwnData(source, secondaryKey);
  if (typeof second === LOCAL_STR_STRING && second.length > 0) {
    return second;
  }
  return null;
}

function resolveRetryAfterMs(source) {
  const retryAfterMs = readOwnData(
    source,
    FAILURE_METADATA_PROPERTY.RETRY_AFTER_MS,
  );
  if (
    !numberIsFinite(retryAfterMs) ||
    !numberIsSafeInteger(retryAfterMs) ||
    retryAfterMs < 0
  ) {
    return NO_RETRY_AFTER_MS;
  }
  return objectIs(retryAfterMs, -0) ? 0 : retryAfterMs;
}

function mapCoordinatorSettlementToPublic(settlement) {
  if (!settlement) return null;
  const transactionOutcome =
    PUBLIC_OUTCOME_BY_COORDINATOR_OUTCOME[settlement.outcome];
  if (!transactionOutcome) return null;
  return objectFreeze({
    transactionOutcome,
    transactionSettlement: settlement.settlement,
    storageRetrySafe:
      settlement.storageRetrySafe === true &&
      transactionOutcome === APPLICATION_DATABASE_TRANSACTION_OUTCOME.NOT_COMMITTED,
  });
}

function classifyEngineFailureProvenance(code, operation, isUnknownOutcome) {
  if (
    isUnknownOutcome ||
    code === APPLICATION_DATABASE_ERROR_CODE.TRANSACTION_OUTCOME_UNKNOWN ||
    code === QUERY_ERROR_CODE.TRANSACTION_DECISION_IN_DOUBT ||
    code === QUERY_ERROR_CODE.TRANSACTION_COMMIT_DECIDED
  ) {
    return APPLICATION_DATABASE_FAILURE_PROVENANCE.AMBIGUOUS_OUTCOME;
  }
  if (operation === LOCAL_STR_ROLLBACK) {
    return APPLICATION_DATABASE_FAILURE_PROVENANCE.ROLLBACK_FAILURE;
  }
  if (
    reflectApply(setHas, ADMISSION_PROVENANCE_CODES, [code]) ||
    (operation === LOCAL_STR_BEGIN && code === QUERY_ERROR_CODE.NO_TRANSACTION)
  ) {
    return APPLICATION_DATABASE_FAILURE_PROVENANCE.TRANSACTION_ADMISSION;
  }
  if (reflectApply(setHas, INFRASTRUCTURE_PROVENANCE_CODES, [code])) {
    return APPLICATION_DATABASE_FAILURE_PROVENANCE.INFRASTRUCTURE_AUTHORITY;
  }
  return APPLICATION_DATABASE_FAILURE_PROVENANCE.SQL_STATEMENT;
}

function isCommitOutcomeUnknown(source, operation) {
  if (operation !== LOCAL_STR_COMMIT) return false;
  const settlement = readTransactionSettlement(source);
  if (settlement !== null) {
    return settlement.outcome !== PARTICIPANT_COMMIT_OUTCOME.NOT_COMMITTED;
  }
  return readOwnData(source, COMMIT_POINT_REACHED_FIELD) !== false;
}

function isAutocommitWriteOutcomeUnknown(source, autocommit) {
  if (!autocommit) return false;
  const settlement = readTransactionSettlement(source);
  if (settlement !== null) {
    return settlement.outcome === PARTICIPANT_COMMIT_OUTCOME.UNKNOWN;
  }
  if (readOwnData(source, COMMIT_POINT_REACHED_FIELD) === true) {
    return true;
  }
  const code = readFirstOwnString(
    source,
    FAILURE_METADATA_PROPERTY.ERROR_CODE,
    FAILURE_METADATA_PROPERTY.CODE,
  );
  if (code === QUERY_ERROR_CODE.TRANSACTION_DECISION_IN_DOUBT) {
    return true;
  }
  return isStatementWriteOutcomeUnknown({
    failureCode: readOwnData(source, LOCAL_STR_FAILURE_CODE),
    participantFailures: readOwnData(source, LOCAL_STR_PARTICIPANT_FAILURES),
  });
}

function createOutcomeUnknownError(source, operation, cause) {
  const code = readFirstOwnString(
    source,
    FAILURE_METADATA_PROPERTY.ERROR_CODE,
    FAILURE_METADATA_PROPERTY.CODE,
  );
  const rawMessage = readFirstOwnString(
    source,
    FAILURE_METADATA_PROPERTY.ERROR,
    FAILURE_METADATA_PROPERTY.MESSAGE,
  );
  const rawStage = readOwnData(source, LOCAL_STR_STAGE);
  const engineCause = objectCreate(null);
  engineCause.code = code;
  engineCause.message = rawMessage === null ?
    null :
    sanitizePublicEngineMessage(code, rawMessage);
  engineCause.stage = typeof rawStage === LOCAL_STR_STRING && rawStage.length > 0 ?
    rawStage :
    null;
  objectFreeze(engineCause);
  return createApplicationDatabaseError(
    APPLICATION_DATABASE_ERROR_CODE.TRANSACTION_OUTCOME_UNKNOWN,
    APPLICATION_DATABASE_ERROR_MSG.TRANSACTION_OUTCOME_UNKNOWN,
    {
      cause: cause ?? engineCause,
      deferred: false,
      operation,
      retryAfterMs: NO_RETRY_AFTER_MS,
      provenance: APPLICATION_DATABASE_FAILURE_PROVENANCE.AMBIGUOUS_OUTCOME,
      transactionOutcome: APPLICATION_DATABASE_TRANSACTION_OUTCOME.UNKNOWN,
      transactionSettlement:
        APPLICATION_DATABASE_TRANSACTION_SETTLEMENT.UNRESOLVED,
      storageRetrySafe: false,
    },
  );
}

function buildCommitRollbackFailureError(publicSettlement) {
  return createApplicationDatabaseError(
    QUERY_ERROR_CODE.ROLLBACK_FAILED,
    ROLLBACK_FAILED_PUBLIC_MSG,
    {
      cause: null,
      deferred: false,
      operation: LOCAL_STR_ROLLBACK,
      retryAfterMs: NO_RETRY_AFTER_MS,
      provenance: APPLICATION_DATABASE_FAILURE_PROVENANCE.ROLLBACK_FAILURE,
      transactionOutcome: publicSettlement.transactionOutcome,
      transactionSettlement: publicSettlement.transactionSettlement,
      storageRetrySafe: publicSettlement.storageRetrySafe,
    },
  );
}

function hasNonEmptyRollbackFailures(source) {
  const failures = readOwnData(source, LOCAL_STR_ROLLBACK_FAILED_PARTICIPANTS);
  return arrayIsArray(failures) && !isProxy(failures) && failures.length > 0;
}

function resolveCommitFailureWithoutSettlement(rollbackFailed) {
  if (rollbackFailed) {
    const unresolved = {
      transactionOutcome: APPLICATION_DATABASE_TRANSACTION_OUTCOME.UNKNOWN,
      transactionSettlement:
        APPLICATION_DATABASE_TRANSACTION_SETTLEMENT.UNRESOLVED,
      storageRetrySafe: false,
    };
    return {
      ...unresolved,
      rollbackError: buildCommitRollbackFailureError(unresolved),
      clearDeferred: true,
      untypedAutocommitThrow: false,
    };
  }
  return {
    transactionOutcome: APPLICATION_DATABASE_TRANSACTION_OUTCOME.NOT_COMMITTED,
    transactionSettlement:
      APPLICATION_DATABASE_TRANSACTION_SETTLEMENT.ROLLED_BACK,
    storageRetrySafe: true,
    rollbackError: null,
    clearDeferred: false,
    untypedAutocommitThrow: false,
  };
}

function resolveAutocommitFailureSettlement(source, code, sourceCode, thrownFromCore) {
  const untypedAutocommitThrow =
    thrownFromCore &&
    sourceCode === null &&
    readOwnData(source, COMMIT_POINT_REACHED_FIELD) !== false;
  if (untypedAutocommitThrow) {
    return {
      transactionOutcome: APPLICATION_DATABASE_TRANSACTION_OUTCOME.UNKNOWN,
      transactionSettlement:
        APPLICATION_DATABASE_TRANSACTION_SETTLEMENT.UNRESOLVED,
      storageRetrySafe: false,
      rollbackError: null,
      clearDeferred: true,
      untypedAutocommitThrow: true,
    };
  }
  const storageRetrySafe = !reflectApply(
    setHas,
    RUNTIME_UNAVAILABLE_CODES,
    [code],
  );
  return {
    transactionOutcome: APPLICATION_DATABASE_TRANSACTION_OUTCOME.NOT_COMMITTED,
    transactionSettlement:
      APPLICATION_DATABASE_TRANSACTION_SETTLEMENT.NOT_STARTED,
    storageRetrySafe,
    rollbackError: null,
    clearDeferred: !storageRetrySafe,
    untypedAutocommitThrow: false,
  };
}

function resolveQueryFailureSettlement({
  source,
  operation,
  code,
  sourceCode,
  autocommit,
  thrownFromCore,
}) {
  const publicSettlement = mapCoordinatorSettlementToPublic(
    readTransactionSettlement(source),
  );
  const rollbackFailed =
    operation === LOCAL_STR_COMMIT && hasNonEmptyRollbackFailures(source);
  if (publicSettlement !== null) {
    return {
      ...publicSettlement,
      rollbackError: rollbackFailed ?
        buildCommitRollbackFailureError(publicSettlement) :
        null,
      clearDeferred:
        rollbackFailed || publicSettlement.storageRetrySafe !== true,
      untypedAutocommitThrow: false,
    };
  }
  if (operation === LOCAL_STR_COMMIT) {
    return resolveCommitFailureWithoutSettlement(rollbackFailed);
  }
  if (operation === LOCAL_STR_BEGIN) {
    const storageRetrySafe = !reflectApply(
      setHas,
      RUNTIME_UNAVAILABLE_CODES,
      [code],
    );
    return {
      transactionOutcome: APPLICATION_DATABASE_TRANSACTION_OUTCOME.NOT_COMMITTED,
      transactionSettlement:
        APPLICATION_DATABASE_TRANSACTION_SETTLEMENT.NOT_STARTED,
      storageRetrySafe,
      rollbackError: null,
      clearDeferred: !storageRetrySafe,
      untypedAutocommitThrow: false,
    };
  }
  if (autocommit) {
    return resolveAutocommitFailureSettlement(
      source, code, sourceCode, thrownFromCore,
    );
  }
  return {
    transactionOutcome: APPLICATION_DATABASE_TRANSACTION_OUTCOME.UNKNOWN,
    transactionSettlement:
      APPLICATION_DATABASE_TRANSACTION_SETTLEMENT.UNRESOLVED,
    storageRetrySafe: false,
    rollbackError: null,
    clearDeferred: false,
    untypedAutocommitThrow: false,
  };
}

function resolveSourceDeferred(source, clearDeferred) {
  if (clearDeferred) return false;
  return readOwnData(source, FAILURE_METADATA_PROPERTY.DEFER_RETRY) === true ||
    readOwnData(source, FAILURE_METADATA_PROPERTY.DEFERRED) === true;
}

function translateQueryFailure(
  source,
  operation,
  cause = null,
  autocommit = false,
  thrownFromCore = false,
) {
  if (isCoreBrandedApplicationDatabaseError(source)) {
    return source;
  }
  if (
    isCommitOutcomeUnknown(source, operation) ||
    isAutocommitWriteOutcomeUnknown(source, autocommit)
  ) {
    return createOutcomeUnknownError(source, operation, cause);
  }
  const sourceCode = readFirstOwnString(
    source,
    FAILURE_METADATA_PROPERTY.ERROR_CODE,
    FAILURE_METADATA_PROPERTY.CODE,
  );
  const sourceMessage = readFirstOwnString(
    source,
    FAILURE_METADATA_PROPERTY.ERROR,
    FAILURE_METADATA_PROPERTY.MESSAGE,
  );
  const code = sourceCode ?? APPLICATION_DATABASE_ERROR_CODE.QUERY_FAILED;
  const rawMessage = sourceMessage ?? APPLICATION_DATABASE_ERROR_MSG.QUERY_FAILED;
  const message = sanitizePublicEngineMessage(code, rawMessage);
  const resolved = resolveQueryFailureSettlement({
    source,
    operation,
    code,
    sourceCode,
    autocommit,
    thrownFromCore,
  });
  const provenance = resolved.untypedAutocommitThrow ?
    APPLICATION_DATABASE_FAILURE_PROVENANCE.AMBIGUOUS_OUTCOME :
    classifyEngineFailureProvenance(
      code,
      operation,
      autocommit &&
        resolved.transactionOutcome ===
          APPLICATION_DATABASE_TRANSACTION_OUTCOME.UNKNOWN,
    );
  return createApplicationDatabaseError(code, message, {
    cause,
    deferred: resolveSourceDeferred(source, resolved.clearDeferred),
    operation,
    retryAfterMs: resolved.clearDeferred ?
      NO_RETRY_AFTER_MS :
      resolveRetryAfterMs(source),
    rollbackError: resolved.rollbackError,
    provenance,
    transactionOutcome: resolved.transactionOutcome,
    transactionSettlement: resolved.transactionSettlement,
    storageRetrySafe: resolved.storageRetrySafe,
  });
}

function safeCallbackMessage(callbackRawError) {
  if (
    callbackRawError !== null &&
    typeof callbackRawError === LOCAL_STR_OBJECT &&
    !isProxy(callbackRawError) &&
    isNativeError(callbackRawError)
  ) {
    const ownMessage = readOwnData(
      callbackRawError,
      FAILURE_METADATA_PROPERTY.MESSAGE,
    );
    if (typeof ownMessage === LOCAL_STR_STRING && ownMessage.length > 0) {
      return ownMessage;
    }
  }
  return APPLICATION_DATABASE_ERROR_MSG.QUERY_FAILED;
}

function translateRollbackFailure(rollbackSource, wasThrown, publicSettlement) {
  if (isCoreBrandedApplicationDatabaseError(rollbackSource)) {
    return rollbackSource;
  }
  const sourceCode = readFirstOwnString(
    rollbackSource,
    FAILURE_METADATA_PROPERTY.ERROR_CODE,
    FAILURE_METADATA_PROPERTY.CODE,
  );
  const sourceMessage = readFirstOwnString(
    rollbackSource,
    FAILURE_METADATA_PROPERTY.ERROR,
    FAILURE_METADATA_PROPERTY.MESSAGE,
  );
  const code = sourceCode ?? QUERY_ERROR_CODE.ROLLBACK_FAILED;
  const message = sanitizePublicEngineMessage(
    code,
    sourceMessage ?? ROLLBACK_FAILED_PUBLIC_MSG,
  );
  const effectiveSettlement = publicSettlement ?? {
    transactionOutcome: APPLICATION_DATABASE_TRANSACTION_OUTCOME.UNKNOWN,
    transactionSettlement:
      APPLICATION_DATABASE_TRANSACTION_SETTLEMENT.UNRESOLVED,
    storageRetrySafe: false,
  };
  const provenance =
    code === QUERY_ERROR_CODE.TRANSACTION_DECISION_IN_DOUBT ||
    code === QUERY_ERROR_CODE.TRANSACTION_COMMIT_DECIDED ?
      APPLICATION_DATABASE_FAILURE_PROVENANCE.AMBIGUOUS_OUTCOME :
      APPLICATION_DATABASE_FAILURE_PROVENANCE.ROLLBACK_FAILURE;
  return createApplicationDatabaseError(code, message, {
    cause: wasThrown ? projectEngineFailureCause(rollbackSource) : null,
    deferred: false,
    operation: LOCAL_STR_ROLLBACK,
    retryAfterMs: NO_RETRY_AFTER_MS,
    provenance,
    transactionOutcome: effectiveSettlement.transactionOutcome,
    transactionSettlement: effectiveSettlement.transactionSettlement,
    storageRetrySafe: effectiveSettlement.storageRetrySafe,
  });
}

function resolvePrimarySpec(primaryFailure, isCallbackOrigin, callbackRawError) {
  if (isCallbackOrigin) {
    return {
      code: APPLICATION_DATABASE_ERROR_CODE.QUERY_FAILED,
      message: safeCallbackMessage(callbackRawError),
      operation: LOCAL_STR_TRANSACTION,
      provenance: APPLICATION_DATABASE_FAILURE_PROVENANCE.APPLICATION_CALLBACK,
      deferred: false,
      retryAfterMs: NO_RETRY_AFTER_MS,
      successCause: callbackRawError,
      failureCause: callbackRawError,
    };
  }
  const primaryError = isCoreBrandedApplicationDatabaseError(primaryFailure) ?
    primaryFailure :
    translateQueryFailure(primaryFailure, LOCAL_STR_TRANSACTION, null, false, false);
  return {
    code: primaryError.code,
    message: primaryError.message,
    operation: primaryError.operation,
    provenance:
      primaryError.provenance ??
      classifyEngineFailureProvenance(
        primaryError.code,
        primaryError.operation,
        false,
      ),
    deferred: primaryError.deferred === true,
    retryAfterMs: primaryError.retryAfterMs,
    successCause: primaryError.cause,
    failureCause: primaryError,
  };
}

function isAlreadyRolledBackNoTransactionResult(rollbackResult, settlement) {
  return Boolean(
    readFirstOwnString(
      rollbackResult,
      FAILURE_METADATA_PROPERTY.ERROR_CODE,
      FAILURE_METADATA_PROPERTY.CODE,
    ) === QUERY_ERROR_CODE.NO_TRANSACTION &&
    settlement !== null &&
    settlement.outcome === PARTICIPANT_COMMIT_OUTCOME.NOT_COMMITTED &&
    settlement.settlement === TRANSACTION_SETTLEMENT_STATE.ROLLED_BACK &&
    settlement.storageRetrySafe === true,
  );
}

function isRollbackCleanlyCompleted(rollbackResult, rollbackThrown) {
  if (rollbackThrown !== null && rollbackThrown !== undefined) {
    return false;
  }
  const settlement = readTransactionSettlement(rollbackResult);
  if (readOwnData(rollbackResult, FAILURE_METADATA_PROPERTY.SUCCESS) === true) {
    return settlement === null ||
      settlement.outcome === PARTICIPANT_COMMIT_OUTCOME.NOT_COMMITTED;
  }
  return isAlreadyRolledBackNoTransactionResult(rollbackResult, settlement);
}

function isProvenPendingCleanupSettlement(publicSettlement) {
  return Boolean(
    publicSettlement !== null &&
    publicSettlement.transactionSettlement ===
      APPLICATION_DATABASE_TRANSACTION_SETTLEMENT.ABORT_DECIDED_CLEANUP_PENDING &&
    publicSettlement.transactionOutcome ===
      APPLICATION_DATABASE_TRANSACTION_OUTCOME.NOT_COMMITTED &&
    publicSettlement.storageRetrySafe === true,
  );
}

function callbackVaultOptions(isCallbackOrigin, callbackRawError) {
  return {
    hasCallbackException: isCallbackOrigin,
    callbackException: isCallbackOrigin ? callbackRawError : undefined,
  };
}

function buildFailedRollbackAbortError({
  primary,
  isCallbackOrigin,
  callbackRawError,
  rollbackError,
  publicSettlement,
}) {
  const vault = callbackVaultOptions(isCallbackOrigin, callbackRawError);
  if (isProvenPendingCleanupSettlement(publicSettlement)) {
    return createApplicationDatabaseError(primary.code, primary.message, {
      cause: primary.failureCause,
      deferred: false,
      operation: primary.operation,
      retryAfterMs: NO_RETRY_AFTER_MS,
      rollbackError,
      provenance: primary.provenance,
      transactionOutcome:
        APPLICATION_DATABASE_TRANSACTION_OUTCOME.NOT_COMMITTED,
      transactionSettlement:
        APPLICATION_DATABASE_TRANSACTION_SETTLEMENT.ABORT_DECIDED_CLEANUP_PENDING,
      storageRetrySafe: true,
      ...vault,
    });
  }
  if (
    rollbackError.code === QUERY_ERROR_CODE.TRANSACTION_COMMIT_DECIDED ||
    publicSettlement?.transactionOutcome ===
      APPLICATION_DATABASE_TRANSACTION_OUTCOME.COMMITTED
  ) {
    return createApplicationDatabaseError(
      QUERY_ERROR_CODE.TRANSACTION_COMMIT_DECIDED,
      rollbackError.message,
      {
        cause: primary.failureCause,
        deferred: false,
        operation: primary.operation,
        retryAfterMs: NO_RETRY_AFTER_MS,
        rollbackError,
        provenance: APPLICATION_DATABASE_FAILURE_PROVENANCE.AMBIGUOUS_OUTCOME,
        transactionOutcome: APPLICATION_DATABASE_TRANSACTION_OUTCOME.COMMITTED,
        transactionSettlement:
          APPLICATION_DATABASE_TRANSACTION_SETTLEMENT.COMMITTED,
        storageRetrySafe: false,
        ...vault,
      },
    );
  }
  const unresolvedProvenance =
    rollbackError.code === QUERY_ERROR_CODE.TRANSACTION_DECISION_IN_DOUBT ?
      APPLICATION_DATABASE_FAILURE_PROVENANCE.AMBIGUOUS_OUTCOME :
      APPLICATION_DATABASE_FAILURE_PROVENANCE.ROLLBACK_FAILURE;
  return createApplicationDatabaseError(primary.code, primary.message, {
    cause: primary.failureCause,
    deferred: false,
    operation: primary.operation,
    retryAfterMs: NO_RETRY_AFTER_MS,
    rollbackError,
    provenance: unresolvedProvenance,
    transactionOutcome: APPLICATION_DATABASE_TRANSACTION_OUTCOME.UNKNOWN,
    transactionSettlement:
      APPLICATION_DATABASE_TRANSACTION_SETTLEMENT.UNRESOLVED,
    storageRetrySafe: false,
    ...vault,
  });
}

/**
 * Construct the final Core-branded `ApplicationDatabaseError` after rolling
 * back a failed explicit transaction (E1 & E2).
 * @param {Object} input
 * @return {ApplicationDatabaseError}
 */
function buildTransactionAbortError({
  primaryFailure,
  isCallbackOrigin,
  callbackRawError,
  rollbackResult,
  rollbackThrown,
}) {
  const primary = resolvePrimarySpec(
    primaryFailure,
    isCallbackOrigin,
    callbackRawError,
  );
  if (isRollbackCleanlyCompleted(rollbackResult, rollbackThrown)) {
    return createApplicationDatabaseError(primary.code, primary.message, {
      cause: primary.successCause,
      deferred: isCallbackOrigin ? false : primary.deferred,
      operation: primary.operation,
      retryAfterMs: isCallbackOrigin ? NO_RETRY_AFTER_MS : primary.retryAfterMs,
      rollbackError: null,
      provenance: primary.provenance,
      transactionOutcome:
        APPLICATION_DATABASE_TRANSACTION_OUTCOME.NOT_COMMITTED,
      transactionSettlement:
        APPLICATION_DATABASE_TRANSACTION_SETTLEMENT.ROLLED_BACK,
      storageRetrySafe: true,
      ...callbackVaultOptions(isCallbackOrigin, callbackRawError),
    });
  }
  const wasThrown = rollbackThrown !== null && rollbackThrown !== undefined;
  const rollbackSource = wasThrown ? rollbackThrown : rollbackResult;
  const publicSettlement = mapCoordinatorSettlementToPublic(
    readTransactionSettlement(rollbackSource),
  );
  const rollbackError = translateRollbackFailure(
    rollbackSource,
    wasThrown,
    publicSettlement,
  );
  return buildFailedRollbackAbortError({
    primary,
    isCallbackOrigin,
    callbackRawError,
    rollbackError,
    publicSettlement,
  });
}

export {
  buildTransactionAbortError,
  translateQueryFailure,
};
