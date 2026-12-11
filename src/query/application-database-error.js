import {types as utilTypes} from 'node:util';
import {BaseError} from '../utils/base-error.js';
import {
  APPLICATION_DATABASE_CALLBACK_RECOVERY_REASON,
  APPLICATION_DATABASE_ERROR_CODE,
  APPLICATION_DATABASE_ERROR_MSG,
  APPLICATION_DATABASE_FAILURE_PROVENANCE,
  APPLICATION_DATABASE_TRANSACTION_OUTCOME,
  APPLICATION_DATABASE_TRANSACTION_SETTLEMENT,
} from './application-database-constants.js';

const LOCAL_STR_APPLICATIONDATABASE = 'ApplicationDatabase';
const LOCAL_STR_QUERY = 'query';
const LOCAL_STR_OBJECT = 'object';
const LOCAL_STR_STRING = 'string';
const LOCAL_STR_VALUE = 'value';
const CORE_CONSTRUCTION_TOKEN = Symbol('coreApplicationDatabaseError');
const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const reflectApply = Reflect.apply;
const setHas = Set.prototype.has;
const weakMapGet = WeakMap.prototype.get;
const weakMapHas = WeakMap.prototype.has;
const weakMapSet = WeakMap.prototype.set;
const weakSetAdd = WeakSet.prototype.add;
const weakSetHas = WeakSet.prototype.has;
const {isProxy} = utilTypes;

const ERROR_OPTION_KEY = objectFreeze({
  CALLBACK_EXCEPTION: 'callbackException',
  CAUSE: 'cause',
  CODE: 'code',
  DEFERRED: 'deferred',
  HAS_CALLBACK_EXCEPTION: 'hasCallbackException',
  OPERATION: 'operation',
  PROVENANCE: 'provenance',
  RETRY_AFTER_MS: 'retryAfterMs',
  ROLLBACK_ERROR: 'rollbackError',
  STORAGE_RETRY_SAFE: 'storageRetrySafe',
  TRANSACTION_OUTCOME: 'transactionOutcome',
  TRANSACTION_SETTLEMENT: 'transactionSettlement',
});

const VALID_PROVENANCES = objectFreeze(
  new Set(Object.values(APPLICATION_DATABASE_FAILURE_PROVENANCE)),
);
const VALID_OUTCOMES = objectFreeze(
  new Set(Object.values(APPLICATION_DATABASE_TRANSACTION_OUTCOME)),
);
const VALID_SETTLEMENTS = objectFreeze(
  new Set(Object.values(APPLICATION_DATABASE_TRANSACTION_SETTLEMENT)),
);
const RUNTIME_NOT_STARTED_CODES = objectFreeze(new Set([
  APPLICATION_DATABASE_ERROR_CODE.RUNTIME_ACTIVE,
  APPLICATION_DATABASE_ERROR_CODE.RUNTIME_NOT_STARTED,
  APPLICATION_DATABASE_ERROR_CODE.RUNTIME_START_FAILED,
  APPLICATION_DATABASE_ERROR_CODE.RUNTIME_STOPPED,
  APPLICATION_DATABASE_ERROR_CODE.RUNTIME_STOP_TIMEOUT,
  APPLICATION_DATABASE_ERROR_CODE.SQL_CORE_UNAVAILABLE,
]));
const ADMISSION_NOT_STARTED_CODES = objectFreeze(new Set([
  APPLICATION_DATABASE_ERROR_CODE.APPLICATION_ID_REQUIRED,
  APPLICATION_DATABASE_ERROR_CODE.DIAGNOSTIC_STATEMENT_RESERVED,
  APPLICATION_DATABASE_ERROR_CODE.INVALID_ARGUMENT,
  APPLICATION_DATABASE_ERROR_CODE.TRANSACTION_CLOSED,
  APPLICATION_DATABASE_ERROR_CODE.TRANSACTION_CONTROL_RESERVED,
  APPLICATION_DATABASE_ERROR_CODE.TRANSACTION_NESTED,
]));

function createCoreErrorVault() {
  const brandedErrors = new WeakSet();
  const callbackExceptions = new WeakMap();
  return objectFreeze({
    brand(error, hasCallbackException, callbackException) {
      reflectApply(weakSetAdd, brandedErrors, [error]);
      if (hasCallbackException) {
        reflectApply(weakMapSet, callbackExceptions, [error, callbackException]);
      }
    },
    isBranded(value) {
      return (
        value !== null &&
        typeof value === LOCAL_STR_OBJECT &&
        !isProxy(value) &&
        reflectApply(weakSetHas, brandedErrors, [value])
      );
    },
    hasCallbackException(error) {
      return reflectApply(weakMapHas, callbackExceptions, [error]);
    },
    getCallbackException(error) {
      return reflectApply(weakMapGet, callbackExceptions, [error]);
    },
  });
}

const CORE_ERROR_VAULT = createCoreErrorVault();

function isValidEnumValue(validSet, value) {
  return typeof value === LOCAL_STR_STRING &&
    reflectApply(setHas, validSet, [value]);
}

const DEFAULT_RUNTIME_NOT_STARTED_METADATA = objectFreeze({
  provenance: APPLICATION_DATABASE_FAILURE_PROVENANCE.TRANSACTION_ADMISSION,
  transactionOutcome: APPLICATION_DATABASE_TRANSACTION_OUTCOME.NOT_COMMITTED,
  transactionSettlement:
    APPLICATION_DATABASE_TRANSACTION_SETTLEMENT.NOT_STARTED,
  storageRetrySafe: false,
});
const DEFAULT_ADMISSION_NOT_STARTED_METADATA = objectFreeze({
  provenance: APPLICATION_DATABASE_FAILURE_PROVENANCE.TRANSACTION_ADMISSION,
  transactionOutcome: APPLICATION_DATABASE_TRANSACTION_OUTCOME.NOT_COMMITTED,
  transactionSettlement:
    APPLICATION_DATABASE_TRANSACTION_SETTLEMENT.NOT_STARTED,
  storageRetrySafe: true,
});
const DEFAULT_UNKNOWN_ADMISSION_METADATA = objectFreeze({
  provenance: null,
  transactionOutcome: APPLICATION_DATABASE_TRANSACTION_OUTCOME.UNKNOWN,
  transactionSettlement: APPLICATION_DATABASE_TRANSACTION_SETTLEMENT.UNRESOLVED,
  storageRetrySafe: false,
});

function defaultAdmissionMetadataForCode(code) {
  let metadata = DEFAULT_UNKNOWN_ADMISSION_METADATA;
  if (reflectApply(setHas, RUNTIME_NOT_STARTED_CODES, [code])) {
    metadata = DEFAULT_RUNTIME_NOT_STARTED_METADATA;
  } else if (reflectApply(setHas, ADMISSION_NOT_STARTED_CODES, [code])) {
    metadata = DEFAULT_ADMISSION_NOT_STARTED_METADATA;
  }
  return metadata;
}

function pickEnumOption(rawValue, validSet, defaultValue, invalidDefault) {
  if (rawValue === undefined) return defaultValue;
  return isValidEnumValue(validSet, rawValue) ? rawValue : invalidDefault;
}

function readOwnData(source, property) {
  if (
    source === null ||
    typeof source !== LOCAL_STR_OBJECT ||
    isProxy(source)
  ) {
    return undefined;
  }
  const descriptor = objectGetOwnPropertyDescriptor(source, property);
  return descriptor && objectHasOwn(descriptor, LOCAL_STR_VALUE) ?
    descriptor.value :
    undefined;
}

function resolveCoreFields(code, safeOptions) {
  const defaults = defaultAdmissionMetadataForCode(code);
  const provenance = pickEnumOption(
    readOwnData(safeOptions, ERROR_OPTION_KEY.PROVENANCE),
    VALID_PROVENANCES,
    defaults.provenance,
    null,
  );
  const transactionOutcome = pickEnumOption(
    readOwnData(safeOptions, ERROR_OPTION_KEY.TRANSACTION_OUTCOME),
    VALID_OUTCOMES,
    defaults.transactionOutcome,
    APPLICATION_DATABASE_TRANSACTION_OUTCOME.UNKNOWN,
  );
  const transactionSettlement = pickEnumOption(
    readOwnData(safeOptions, ERROR_OPTION_KEY.TRANSACTION_SETTLEMENT),
    VALID_SETTLEMENTS,
    defaults.transactionSettlement,
    APPLICATION_DATABASE_TRANSACTION_SETTLEMENT.UNRESOLVED,
  );
  const rawRetrySafe = readOwnData(
    safeOptions,
    ERROR_OPTION_KEY.STORAGE_RETRY_SAFE,
  );
  const requestedRetrySafe = rawRetrySafe === undefined ?
    defaults.storageRetrySafe :
    rawRetrySafe === true;
  const storageRetrySafe = requestedRetrySafe &&
    transactionOutcome === APPLICATION_DATABASE_TRANSACTION_OUTCOME.NOT_COMMITTED;
  return {
    provenance,
    transactionOutcome,
    transactionSettlement,
    storageRetrySafe,
  };
}

function nonEmptyStringOr(value, defaultValue) {
  return typeof value === LOCAL_STR_STRING && value.length > 0 ?
    value :
    defaultValue;
}

function assignOutcomeFields(target, isCore, code, safeOptions) {
  if (isCore) {
    const fields = resolveCoreFields(code, safeOptions);
    target.provenance = fields.provenance;
    target.transactionOutcome = fields.transactionOutcome;
    target.transactionSettlement = fields.transactionSettlement;
    target.storageRetrySafe = fields.storageRetrySafe;
    CORE_ERROR_VAULT.brand(
      target,
      readOwnData(safeOptions, ERROR_OPTION_KEY.HAS_CALLBACK_EXCEPTION) === true,
      readOwnData(safeOptions, ERROR_OPTION_KEY.CALLBACK_EXCEPTION),
    );
    return;
  }
  target.provenance = null;
  target.transactionOutcome = APPLICATION_DATABASE_TRANSACTION_OUTCOME.UNKNOWN;
  target.transactionSettlement =
    APPLICATION_DATABASE_TRANSACTION_SETTLEMENT.UNRESOLVED;
  target.storageRetrySafe = false;
}

class ApplicationDatabaseError extends BaseError {
  constructor(message, options = objectCreate(null), coreToken = null) {
    const isCore = coreToken === CORE_CONSTRUCTION_TOKEN;
    const operation = nonEmptyStringOr(
      readOwnData(options, ERROR_OPTION_KEY.OPERATION),
      LOCAL_STR_QUERY,
    );
    super(message, {
      cause: readOwnData(options, ERROR_OPTION_KEY.CAUSE),
      context: objectFreeze({
        component: LOCAL_STR_APPLICATIONDATABASE,
        operation,
      }),
    });
    const code = nonEmptyStringOr(
      readOwnData(options, ERROR_OPTION_KEY.CODE),
      APPLICATION_DATABASE_ERROR_CODE.QUERY_FAILED,
    );
    this.code = code;
    this.deferred = readOwnData(options, ERROR_OPTION_KEY.DEFERRED) === true;
    this.operation = operation;
    this.retryAfterMs =
      readOwnData(options, ERROR_OPTION_KEY.RETRY_AFTER_MS) ?? null;
    this.rollbackError =
      readOwnData(options, ERROR_OPTION_KEY.ROLLBACK_ERROR) || null;
    assignOutcomeFields(this, isCore, code, options);
    objectFreeze(this);
  }

  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      operation: this.operation,
      provenance: this.provenance,
      transactionOutcome: this.transactionOutcome,
      transactionSettlement: this.transactionSettlement,
      storageRetrySafe: this.storageRetrySafe,
      deferred: this.deferred,
      retryAfterMs: this.retryAfterMs,
      rollbackError: isCoreBrandedApplicationDatabaseError(this.rollbackError) ?
        this.rollbackError.toJSON() :
        null,
      context: this.context,
    };
  }
}

function isCoreBrandedApplicationDatabaseError(value) {
  return CORE_ERROR_VAULT.isBranded(value);
}

function createApplicationDatabaseError(
  code,
  message,
  options = objectCreate(null),
) {
  const errorOptions = objectCreate(null);
  errorOptions.code = code;
  errorOptions.cause = readOwnData(options, ERROR_OPTION_KEY.CAUSE);
  errorOptions.deferred = readOwnData(options, ERROR_OPTION_KEY.DEFERRED);
  errorOptions.operation = readOwnData(options, ERROR_OPTION_KEY.OPERATION);
  errorOptions.retryAfterMs =
    readOwnData(options, ERROR_OPTION_KEY.RETRY_AFTER_MS);
  errorOptions.rollbackError =
    readOwnData(options, ERROR_OPTION_KEY.ROLLBACK_ERROR);
  errorOptions.provenance = readOwnData(options, ERROR_OPTION_KEY.PROVENANCE);
  errorOptions.transactionOutcome =
    readOwnData(options, ERROR_OPTION_KEY.TRANSACTION_OUTCOME);
  errorOptions.transactionSettlement =
    readOwnData(options, ERROR_OPTION_KEY.TRANSACTION_SETTLEMENT);
  errorOptions.storageRetrySafe =
    readOwnData(options, ERROR_OPTION_KEY.STORAGE_RETRY_SAFE);
  errorOptions.hasCallbackException =
    readOwnData(options, ERROR_OPTION_KEY.HAS_CALLBACK_EXCEPTION) === true;
  errorOptions.callbackException =
    readOwnData(options, ERROR_OPTION_KEY.CALLBACK_EXCEPTION);
  return new ApplicationDatabaseError(
    message || APPLICATION_DATABASE_ERROR_MSG.QUERY_FAILED,
    errorOptions,
    CORE_CONSTRUCTION_TOKEN,
  );
}

function makeCallbackRecoveryRefusal(reason) {
  const refusal = objectCreate(null);
  refusal.recovered = false;
  refusal.reason = reason;
  return objectFreeze(refusal);
}

/**
 * Recover the original application callback exception from a Core-branded
 * `ApplicationDatabaseError`. Succeeds ONLY when the error is Core-branded,
 * has `provenance === 'application_callback'`, `rollbackError === null`,
 * `transactionOutcome === 'not_committed'`, and
 * `transactionSettlement === 'rolled_back'`.
 * @param {*} error
 * @return {Readonly<{recovered: true, error: *}|{recovered: false, reason: string}>}
 */
function recoverApplicationCallbackError(error) {
  if (!isCoreBrandedApplicationDatabaseError(error)) {
    return makeCallbackRecoveryRefusal(
      APPLICATION_DATABASE_CALLBACK_RECOVERY_REASON.NOT_CORE_ERROR,
    );
  }
  const hasCallback = CORE_ERROR_VAULT.hasCallbackException(error);
  const isCallbackProvenance =
    error.provenance ===
    APPLICATION_DATABASE_FAILURE_PROVENANCE.APPLICATION_CALLBACK;
  if (!isCallbackProvenance && !hasCallback) {
    return makeCallbackRecoveryRefusal(
      APPLICATION_DATABASE_CALLBACK_RECOVERY_REASON.NOT_CALLBACK_FAILURE,
    );
  }
  if (error.rollbackError !== null) {
    return makeCallbackRecoveryRefusal(
      APPLICATION_DATABASE_CALLBACK_RECOVERY_REASON.UNRESOLVED_ROLLBACK_FAILURE,
    );
  }
  if (!isCallbackProvenance || !hasCallback) {
    return makeCallbackRecoveryRefusal(
      APPLICATION_DATABASE_CALLBACK_RECOVERY_REASON.NOT_CALLBACK_FAILURE,
    );
  }
  if (
    error.transactionOutcome !==
      APPLICATION_DATABASE_TRANSACTION_OUTCOME.NOT_COMMITTED ||
    error.transactionSettlement !==
      APPLICATION_DATABASE_TRANSACTION_SETTLEMENT.ROLLED_BACK
  ) {
    return makeCallbackRecoveryRefusal(
      APPLICATION_DATABASE_CALLBACK_RECOVERY_REASON.ROLLBACK_NOT_COMPLETED,
    );
  }
  const recovered = objectCreate(null);
  recovered.recovered = true;
  recovered.error = CORE_ERROR_VAULT.getCallbackException(error);
  return objectFreeze(recovered);
}

export {
  ApplicationDatabaseError,
  createApplicationDatabaseError,
  isCoreBrandedApplicationDatabaseError,
  recoverApplicationCallbackError,
};
