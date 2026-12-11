import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import {types as utilTypes} from 'node:util';
import {promiseHooks} from 'node:v8';
import {
  APPLICATION_DATABASE_ERROR_CODE,
  APPLICATION_DATABASE_ERROR_MSG,
  APPLICATION_DATABASE_TRANSACTION_STATE,
} from './application-database-constants.js';
import {createApplicationDatabaseError} from './application-database-error.js';
import {
  buildTransactionAbortError,
  translateQueryFailure,
} from './application-database-outcome.js';
import {
  snapshotApplicationDatabaseOpenOptions,
  snapshotParams,
  snapshotSql,
} from './application-database-input.js';
import {createApplicationRuntimeGeneration} from
  './application-runtime-generation.js';
import {createApplicationDatabaseExecutionOptions} from
  './application-database-statement-policy.js';
import {
  projectApplicationDatabaseResult,
  projectEngineFailureCause,
} from './application-database-result.js';
import {projectTransactionParticipantFailure} from
  './distributed/transaction-participant-error-projection.js';
import {turnFromForeignAnswer} from '../raft/raft-rs-turn-answer.js';

const LOCAL_STR_BEGIN = 'BEGIN';
const LOCAL_STR_COMMIT = 'COMMIT';
const LOCAL_STR_ROLLBACK = 'ROLLBACK';
const LOCAL_STR_STRING = 'string';
const LOCAL_STR_BEGIN_OPERATION = 'begin';
const LOCAL_STR_COMMIT_OPERATION = 'commit';
const LOCAL_STR_QUERY_OPERATION = 'query';
const LOCAL_STR_VALUE = 'value';
const LOCAL_STR_TRANSACTION_ID = 'transactionId';
const LOCAL_STR_FAILURE_CODE = 'failureCode';
const LOCAL_STR_PARTICIPANT_FAILURES = 'participantFailures';
const LOCAL_STR_FIRST_FAILED_PARTICIPANT = 'firstFailedParticipant';
const FAILURE_METADATA_PROPERTY = Object.freeze({
  ERROR_CODE: 'errorCode',
  SUCCESS: 'success',
});
const PromiseConstructor = Promise;
const ArrayConstructor = Array;
const WeakSetConstructor = WeakSet;
const createPromiseHook = promiseHooks.createHook;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const promiseReject = Promise.reject;
const promiseResolve = Promise.resolve;
const promiseThen = Promise.prototype.then;
const queueMicrotaskFunction = queueMicrotask;
const reflectApply = Reflect.apply;
const weakSetAdd = WeakSet.prototype.add;
const weakSetHas = WeakSet.prototype.has;
const {isProxy} = utilTypes;
const CALLBACK_SETTLEMENT_STATE = objectFreeze({
  INACTIVE: 'inactive',
  PENDING: 'pending',
  SETTLED: 'settled',
  UNKNOWN: 'unknown',
});

function isInspectableObject(source) {
  return source !== null &&
    (typeof source === 'object' || typeof source === 'function') &&
    !isProxy(source);
}

function readOwnData(source, property) {
  if (!isInspectableObject(source)) {
    return undefined;
  }
  const descriptor = objectGetOwnPropertyDescriptor(source, property);
  return descriptor && objectHasOwn(descriptor, LOCAL_STR_VALUE) ?
    descriptor.value :
    undefined;
}

function projectOwnParticipantFailure(result) {
  if (
    !isInspectableObject(result) ||
    readOwnData(result, FAILURE_METADATA_PROPERTY.SUCCESS) !== false
  ) {
    return result;
  }
  if (
    !objectHasOwn(result, FAILURE_METADATA_PROPERTY.ERROR_CODE) &&
    !objectHasOwn(result, LOCAL_STR_FAILURE_CODE) &&
    !objectHasOwn(result, LOCAL_STR_PARTICIPANT_FAILURES) &&
    !objectHasOwn(result, LOCAL_STR_FIRST_FAILED_PARTICIPANT)
  ) {
    return result;
  }
  return projectTransactionParticipantFailure(result);
}

async function executeCanonical(sqlCore, sql, params, options, operation,
  project = projectApplicationDatabaseResult, autocommit = false) {
  let result;
  try {
    result = await sqlCore.executeQuery(sql, params, options);
  } catch (thrown) {
    throw translateQueryFailure(
      thrown,
      operation,
      projectEngineFailureCause(thrown),
      autocommit,
      true,
    );
  }
  if (readOwnData(result, FAILURE_METADATA_PROPERTY.SUCCESS) !== true) {
    throw translateQueryFailure(
      projectOwnParticipantFailure(result),
      operation,
      null,
      autocommit,
      false,
    );
  }
  return project(result);
}

function projectBeginTransactionId(result) {
  const transactionId = readOwnData(result, LOCAL_STR_TRANSACTION_ID);
  return typeof transactionId === LOCAL_STR_STRING ? transactionId : null;
}

function createSessionId(applicationId) {
  return `application:${applicationId}:${randomUUID()}`;
}

function validateTransactionCallback(callback, inheritedRecord) {
  if (typeof callback !== 'function') {
    throw createApplicationDatabaseError(
      APPLICATION_DATABASE_ERROR_CODE.INVALID_ARGUMENT,
      APPLICATION_DATABASE_ERROR_MSG.CALLBACK_REQUIRED,
    );
  }
  if (
    inheritedRecord &&
    inheritedRecord.state !== APPLICATION_DATABASE_TRANSACTION_STATE.CLOSED
  ) {
    throw createApplicationDatabaseError(
      APPLICATION_DATABASE_ERROR_CODE.TRANSACTION_NESTED,
      APPLICATION_DATABASE_ERROR_MSG.TRANSACTION_NESTED,
    );
  }
}

async function rollbackAndThrow(sqlCore, record, controlOptions, abortSpec) {
  record.state = APPLICATION_DATABASE_TRANSACTION_STATE.ROLLING_BACK;
  let rollbackResult = null;
  let rollbackThrown = null;
  try {
    rollbackResult = await sqlCore.executeQuery(
      LOCAL_STR_ROLLBACK,
      [],
      controlOptions,
    );
  } catch (thrown) {
    rollbackThrown = thrown;
  }
  throw buildTransactionAbortError({
    primaryFailure: abortSpec.primaryFailure,
    isCallbackOrigin: abortSpec.isCallbackOrigin,
    callbackRawError: abortSpec.callbackRawError,
    rollbackResult,
    rollbackThrown,
  });
}

function closeCallbackAdmission(record) {
  if (record.state === APPLICATION_DATABASE_TRANSACTION_STATE.OPEN) {
    record.state = APPLICATION_DATABASE_TRANSACTION_STATE.DRAINING;
  }
  record.callbackSettlementState = CALLBACK_SETTLEMENT_STATE.SETTLED;
  const closedError = createApplicationDatabaseError(
    APPLICATION_DATABASE_ERROR_CODE.TRANSACTION_CLOSED,
    APPLICATION_DATABASE_ERROR_MSG.TRANSACTION_CLOSED,
  );
  const admissions = takeDeferredAdmissions(record);
  for (let index = 0; index < admissions.length; index++) {
    admissions[index].reject(closedError);
  }
}

function defineArrayValue(target, index, value) {
  reflectApply(objectDefineProperty, Object, [target, index, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  }]);
}

function takeDeferredAdmissions(record) {
  const source = record.deferredAdmissions;
  const admissions = new ArrayConstructor(source.length);
  for (let index = 0; index < source.length; index++) {
    defineArrayValue(admissions, index, source[index]);
  }
  source.length = 0;
  return admissions;
}

function admitDeferredQueries(record) {
  if (record.callbackSettlementState !== CALLBACK_SETTLEMENT_STATE.UNKNOWN) {
    return;
  }
  record.callbackSettlementState = CALLBACK_SETTLEMENT_STATE.PENDING;
  const admissions = takeDeferredAdmissions(record);
  for (let index = 0; index < admissions.length; index++) {
    admissions[index].admit();
  }
}

function createCallbackSettlementOwner(record) {
  const settledPromises = new WeakSetConstructor();
  let targetPromise = null;
  let disabled = false;
  let disableHook = null;

  function disable() {
    if (disabled) return;
    disabled = true;
    reflectApply(disableHook, undefined, []);
  }

  function close() {
    closeCallbackAdmission(record);
    disable();
  }

  function closeObservedSettlement() {
    admitDeferredQueries(record);
    close();
  }

  disableHook = reflectApply(createPromiseHook, promiseHooks, [{
    settled(promise) {
      reflectApply(weakSetAdd, settledPromises, [promise]);
      if (promise === targetPromise) closeObservedSettlement();
    },
  }]);

  function observe(invoke) {
    try {
      // A user callback's result has an unknown shape: the foreign-answer
      // adapter names it once, as a settled or pending turn.
      const settlement = turnFromForeignAnswer(invoke());
      if (settlement.settled) {
        close();
        return settlement;
      }
      targetPromise = settlement.pending;
      if (reflectApply(weakSetHas, settledPromises, [targetPromise])) {
        close();
        return settlement;
      }
      record.callbackSettlementState = CALLBACK_SETTLEMENT_STATE.UNKNOWN;
      reflectApply(promiseThen, targetPromise, [close, close]);
      queueMicrotaskFunction(() => admitDeferredQueries(record));
      return settlement;
    } catch (error) {
      close();
      throw error;
    }
  }

  return objectFreeze({close, observe});
}

function createApplicationDatabaseFacade(options) {
  const {applicationId, generation, sqlCore} = options;
  const transactionContext = new AsyncLocalStorage();

  function executeSessionQuery(sql, params, sessionId) {
    const sqlSnapshot = snapshotSql(sql);
    const paramsSnapshot = snapshotParams(params);
    return executeCanonical(
      sqlCore,
      sqlSnapshot,
      paramsSnapshot,
      createApplicationDatabaseExecutionOptions(sessionId),
      LOCAL_STR_QUERY_OPERATION,
      projectApplicationDatabaseResult,
      true,
    );
  }

  function enqueueTransactionQuery(record, sqlSnapshot, paramsSnapshot) {
    const statement = reflectApply(promiseThen, record.tail, [async () => {
      if (record.firstStatementFailure) throw record.firstStatementFailure;
      if (record.hasCallbackFailure) {
        throw createApplicationDatabaseError(
          APPLICATION_DATABASE_ERROR_CODE.TRANSACTION_CLOSED,
          APPLICATION_DATABASE_ERROR_MSG.TRANSACTION_CLOSED,
        );
      }
      try {
        return await executeCanonical(
          sqlCore,
          sqlSnapshot,
          paramsSnapshot,
          createApplicationDatabaseExecutionOptions(record.sessionId, false,
            record.transactionId),
          LOCAL_STR_QUERY_OPERATION,
        );
      } catch (error) {
        record.firstStatementFailure ||= error;
        throw error;
      }
    }]);
    record.tail = reflectApply(promiseThen, statement, [
      undefined,
      () => undefined,
    ]);
    return statement;
  }

  function deferTransactionQuery(record, sql, params) {
    let sqlSnapshot;
    let paramsSnapshot;
    let validationError = null;
    try {
      sqlSnapshot = snapshotSql(sql);
      paramsSnapshot = snapshotParams(params);
    } catch (error) {
      validationError = error;
    }
    let resolveAdmission;
    let rejectAdmission;
    const pending = new PromiseConstructor((resolve, reject) => {
      resolveAdmission = resolve;
      rejectAdmission = reject;
    });
    defineArrayValue(
      record.deferredAdmissions,
      record.deferredAdmissions.length,
      objectFreeze({
        admit() {
          if (validationError) {
            record.firstStatementFailure ||= validationError;
            rejectAdmission(validationError);
            return;
          }
          const statement = enqueueTransactionQuery(
            record,
            sqlSnapshot,
            paramsSnapshot,
          );
          reflectApply(promiseThen, statement, [
            resolveAdmission,
            rejectAdmission,
          ]);
        },
        reject: rejectAdmission,
      }),
    );
    return pending;
  }

  function queryInTransaction(record, sql, params) {
    if (record.state !== APPLICATION_DATABASE_TRANSACTION_STATE.OPEN) {
      return reflectApply(promiseReject, PromiseConstructor, [
        createApplicationDatabaseError(
          APPLICATION_DATABASE_ERROR_CODE.TRANSACTION_CLOSED,
          APPLICATION_DATABASE_ERROR_MSG.TRANSACTION_CLOSED,
        ),
      ]);
    }
    if (
      record.callbackSettlementState === CALLBACK_SETTLEMENT_STATE.UNKNOWN
    ) {
      return deferTransactionQuery(record, sql, params);
    }
    let sqlSnapshot;
    let paramsSnapshot;
    try {
      sqlSnapshot = snapshotSql(sql);
      paramsSnapshot = snapshotParams(params);
    } catch (error) {
      record.firstStatementFailure ||= error;
      return reflectApply(promiseReject, PromiseConstructor, [error]);
    }
    return enqueueTransactionQuery(record, sqlSnapshot, paramsSnapshot);
  }

  async function query(sql, params = []) {
    const activeRecord = transactionContext.getStore();
    if (
      activeRecord &&
      activeRecord.state !== APPLICATION_DATABASE_TRANSACTION_STATE.CLOSED
    ) {
      return queryInTransaction(activeRecord, sql, params);
    }
    const release = generation.acquire();
    try {
      return await executeSessionQuery(sql, params, createSessionId(applicationId));
    } finally {
      release();
    }
  }

  async function transaction(callback) {
    const inheritedRecord = transactionContext.getStore();
    validateTransactionCallback(callback, inheritedRecord);

    const release = generation.acquire();
    const record = {
      callbackFailure: undefined,
      callbackSettlementState: CALLBACK_SETTLEMENT_STATE.INACTIVE,
      deferredAdmissions: [],
      firstStatementFailure: null,
      hasCallbackFailure: false,
      sessionId: createSessionId(applicationId),
      state: APPLICATION_DATABASE_TRANSACTION_STATE.OPEN,
      tail: reflectApply(promiseResolve, PromiseConstructor, []),
      transactionId: null,
    };
    const beginControlOptions = createApplicationDatabaseExecutionOptions(
      record.sessionId,
      true,
    );
    try {
      record.transactionId = await executeCanonical(
        sqlCore,
        LOCAL_STR_BEGIN,
        [],
        beginControlOptions,
        LOCAL_STR_BEGIN_OPERATION,
        projectBeginTransactionId,
      );
      const txControlOptions = createApplicationDatabaseExecutionOptions(
        record.sessionId,
        true,
        record.transactionId,
      );
      try {
        let callbackResult;
        try {
          const settlementOwner = createCallbackSettlementOwner(record);
          const settlement = settlementOwner.observe(() =>
            transactionContext.run(
              record,
              () => reflectApply(callback, undefined, [objectFreeze({
                query: (sql, params = []) =>
                  queryInTransaction(record, sql, params),
              })]),
            ));
          callbackResult = settlement.settled ? settlement.result :
            await settlement.pending;
          settlementOwner.close();
        } catch (error) {
          record.hasCallbackFailure = true;
          record.callbackFailure = error;
        }

        record.state = APPLICATION_DATABASE_TRANSACTION_STATE.DRAINING;
        await record.tail;
        if (record.firstStatementFailure) {
          await rollbackAndThrow(sqlCore, record, txControlOptions, {
            primaryFailure: record.firstStatementFailure,
            isCallbackOrigin: false,
            callbackRawError: undefined,
          });
        }
        if (record.hasCallbackFailure) {
          await rollbackAndThrow(sqlCore, record, txControlOptions, {
            primaryFailure: null,
            isCallbackOrigin: true,
            callbackRawError: record.callbackFailure,
          });
        }

        record.state = APPLICATION_DATABASE_TRANSACTION_STATE.COMMITTING;
        await executeCanonical(
          sqlCore,
          LOCAL_STR_COMMIT,
          [],
          txControlOptions,
          LOCAL_STR_COMMIT_OPERATION,
        );
        return callbackResult;
      } catch (error) {
        if (
          record.state === APPLICATION_DATABASE_TRANSACTION_STATE.COMMITTING ||
          record.state === APPLICATION_DATABASE_TRANSACTION_STATE.ROLLING_BACK
        ) {
          throw error;
        }
        await rollbackAndThrow(sqlCore, record, txControlOptions, {
          primaryFailure: error,
          isCallbackOrigin: false,
          callbackRawError: undefined,
        });
        throw error;
      }
    } finally {
      record.state = APPLICATION_DATABASE_TRANSACTION_STATE.CLOSED;
      release();
    }
  }

  return objectFreeze({query, transaction});
}

function createBoundApplicationDatabaseRuntime(sqlCore) {
  if (!sqlCore || typeof sqlCore.executeQuery !== 'function') {
    throw createApplicationDatabaseError(
      APPLICATION_DATABASE_ERROR_CODE.SQL_CORE_UNAVAILABLE,
      APPLICATION_DATABASE_ERROR_MSG.SQL_CORE_UNAVAILABLE,
    );
  }
  const generation = createApplicationRuntimeGeneration();
  return objectFreeze({
    close: generation.closeAdmission,
    openApplicationDatabase(options) {
      return createApplicationDatabaseFacade({
        applicationId: snapshotApplicationDatabaseOpenOptions(options),
        generation,
        sqlCore,
      });
    },
  });
}

export {createBoundApplicationDatabaseRuntime};
