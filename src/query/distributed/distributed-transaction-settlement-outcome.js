/**
 * Canonical coordinator settlement facts (`{outcome, settlement, storageRetrySafe}`)
 * derived strictly from authoritative coordinator state.
 * @module query/distributed/distributed-transaction-settlement-outcome
 */

import {types as utilTypes} from 'node:util';
import {
  PARTICIPANT_COMMIT_OUTCOME,
  PARTICIPANT_SET_STATE,
} from '../../constants/index.js';
import {
  PARTICIPANT_TRANSACTION_DECISION,
  PARTICIPANT_TRANSACTION_FAILURE_CODE,
  PARTICIPANT_TRANSACTION_REFUSAL_CAUSE,
} from '../../partition/partition-participant-transaction-constants.js';
import {
  PARTITION_MEMBERSHIP_RECOVERY_ERROR,
} from '../../partition/partition-membership-recovery-constants.js';
import {
  LOCKING_READ_ERROR_CODE,
  LOCKING_READ_ERROR_MSG,
  LOCKING_READ_SQL_STATE,
} from '../sql-locking-read-constants.js';
import {
  QUERY_ERROR_CODE,
  QUERY_ERROR_MSG,
  QUERY_OPERATION,
} from '../query-constants.js';
import {
  RECOVERY_SWEEP_LOG_MSG,
  TERMINAL_TRANSACTION_STATUS,
  TRANSACTION_RECOVERY_OWNER_KEY,
  TRANSACTION_STATUS,
} from './distributed-transaction-coordinator-constants.js';

const TRANSACTION_SETTLEMENT_FIELD = 'transactionSettlement';
const COMMIT_POINT_FIELD = 'commitPointReached';
const EXPECTED_TRANSACTION_ID_FIELD = 'expectedTransactionId';
const SETTLEMENT_PROP = Object.freeze({
  OUTCOME: 'outcome',
  SETTLEMENT: 'settlement',
  STORAGE_RETRY_SAFE: 'storageRetrySafe',
});
const SETTLEMENT_VALIDATION_ERROR_MSG = Object.freeze({
  STORAGE_RETRY_SAFE_TYPE: 'storageRetrySafe must be a boolean',
  STORAGE_RETRY_SAFE_OUTCOME:
    'storageRetrySafe cannot be true unless outcome is NOT_COMMITTED',
});
const LOCAL_STR_OBJECT = 'object';
const LOCAL_STR_FUNCTION = 'function';
const LOCAL_STR_STRING = 'string';
const LOCAL_STR_BOOLEAN = 'boolean';
const LOCAL_STR_VALUE = 'value';
const STALE_PARTITION_EPOCH_ABORT_MSG =
  'Transaction aborted due to stale partition epoch';
const TOPOLOGY_TRANSITION_ABORT_MSG =
  'Transaction aborted during active topology transition';

const TRANSACTION_SETTLEMENT_STATE = Object.freeze({
  NOT_STARTED: 'not_started',
  ROLLED_BACK: 'rolled_back',
  ABORT_DECIDED_CLEANUP_PENDING: 'abort_decided_cleanup_pending',
  COMMITTED: 'committed',
  UNRESOLVED: 'unresolved',
});

const VALID_OUTCOMES = Object.freeze(
  new Set(Object.values(PARTICIPANT_COMMIT_OUTCOME)),
);
const VALID_SETTLEMENTS = Object.freeze(
  new Set(Object.values(TRANSACTION_SETTLEMENT_STATE)),
);
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const reflectApply = Reflect.apply;
const setHas = Set.prototype.has;
const {isProxy} = utilTypes;

function isValidOutcome(value) {
  return typeof value === LOCAL_STR_STRING &&
    reflectApply(setHas, VALID_OUTCOMES, [value]);
}

function isValidSettlementState(value) {
  return typeof value === LOCAL_STR_STRING &&
    reflectApply(setHas, VALID_SETTLEMENTS, [value]);
}

function buildTransactionSettlement({outcome, settlement, storageRetrySafe}) {
  if (!isValidOutcome(outcome)) {
    throw new TypeError(`Invalid transaction settlement outcome: ${String(outcome)}`);
  }
  if (!isValidSettlementState(settlement)) {
    throw new TypeError(`Invalid transaction settlement state: ${String(settlement)}`);
  }
  if (typeof storageRetrySafe !== LOCAL_STR_BOOLEAN) {
    throw new TypeError(SETTLEMENT_VALIDATION_ERROR_MSG.STORAGE_RETRY_SAFE_TYPE);
  }
  if (storageRetrySafe === true &&
      outcome !== PARTICIPANT_COMMIT_OUTCOME.NOT_COMMITTED) {
    throw new TypeError(
      SETTLEMENT_VALIDATION_ERROR_MSG.STORAGE_RETRY_SAFE_OUTCOME,
    );
  }
  return objectFreeze({outcome, settlement, storageRetrySafe});
}

const SETTLEMENT_ROLLED_BACK = buildTransactionSettlement({
  outcome: PARTICIPANT_COMMIT_OUTCOME.NOT_COMMITTED,
  settlement: TRANSACTION_SETTLEMENT_STATE.ROLLED_BACK,
  storageRetrySafe: true,
});
const SETTLEMENT_ABORT_DECIDED_CLEANUP_PENDING = buildTransactionSettlement({
  outcome: PARTICIPANT_COMMIT_OUTCOME.NOT_COMMITTED,
  settlement: TRANSACTION_SETTLEMENT_STATE.ABORT_DECIDED_CLEANUP_PENDING,
  storageRetrySafe: true,
});
const SETTLEMENT_COMMITTED = buildTransactionSettlement({
  outcome: PARTICIPANT_COMMIT_OUTCOME.COMMITTED,
  settlement: TRANSACTION_SETTLEMENT_STATE.COMMITTED,
  storageRetrySafe: false,
});
const SETTLEMENT_UNRESOLVED = buildTransactionSettlement({
  outcome: PARTICIPANT_COMMIT_OUTCOME.UNKNOWN,
  settlement: TRANSACTION_SETTLEMENT_STATE.UNRESOLVED,
  storageRetrySafe: false,
});

function settlementForRolledBack() {
  return SETTLEMENT_ROLLED_BACK;
}

function settlementForCommitted() {
  return SETTLEMENT_COMMITTED;
}

function settlementForUnresolved() {
  return SETTLEMENT_UNRESOLVED;
}

function isNonEmptyString(value) {
  return typeof value === LOCAL_STR_STRING && value.length > 0;
}

function hasDurableRollbackDecision(tx) {
  const decision = tx?.decision;
  return Boolean(
    tx &&
    typeof tx === LOCAL_STR_OBJECT &&
    isNonEmptyString(tx.transactionId) &&
    decision &&
    decision.decision === PARTICIPANT_TRANSACTION_DECISION.ROLLBACK &&
    isNonEmptyString(decision.decisionDigest) &&
    decision.transactionId === tx.transactionId,
  );
}

function settlementForAbortDecidedCleanupPending(tx, coordinator) {
  if (
    !hasDurableRollbackDecision(tx) ||
    tx.participantSetState !== PARTICIPANT_SET_STATE.FROZEN ||
    tx.status !== TRANSACTION_STATUS.ROLLING_BACK ||
    tx[COMMIT_POINT_FIELD] === true ||
    coordinator?.hasRecoveryCustodyForTransaction?.(tx.transactionId) !== true
  ) {
    return SETTLEMENT_UNRESOLVED;
  }
  return SETTLEMENT_ABORT_DECIDED_CLEANUP_PENDING;
}

function readStrictOwnData(source, property) {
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

/**
 * Strict own-data reader for `transactionSettlement`. Rejects proxies,
 * getters, invalid enums, and contradictory storageRetrySafe claims.
 * @param {*} source
 * @return {Readonly<{outcome: string, settlement: string, storageRetrySafe: boolean}>|null}
 */
function readTransactionSettlement(source) {
  const raw = readStrictOwnData(source, TRANSACTION_SETTLEMENT_FIELD);
  if (raw === null || typeof raw !== LOCAL_STR_OBJECT || isProxy(raw)) {
    return null;
  }
  const outcome = readStrictOwnData(raw, SETTLEMENT_PROP.OUTCOME);
  const settlement = readStrictOwnData(raw, SETTLEMENT_PROP.SETTLEMENT);
  const storageRetrySafe = readStrictOwnData(
    raw,
    SETTLEMENT_PROP.STORAGE_RETRY_SAFE,
  );
  if (
    !isValidOutcome(outcome) ||
    !isValidSettlementState(settlement) ||
    typeof storageRetrySafe !== LOCAL_STR_BOOLEAN
  ) {
    return null;
  }
  if (storageRetrySafe === true &&
      outcome !== PARTICIPANT_COMMIT_OUTCOME.NOT_COMMITTED) {
    return null;
  }
  return objectFreeze({outcome, settlement, storageRetrySafe});
}

function isValidSettlementObject(settlement) {
  return Boolean(
    settlement &&
    typeof settlement === LOCAL_STR_OBJECT &&
    isValidOutcome(settlement.outcome) &&
    isValidSettlementState(settlement.settlement) &&
    typeof settlement.storageRetrySafe === LOCAL_STR_BOOLEAN,
  );
}

/**
 * Attach a canonical settlement fact to a coordinator result object.
 * @param {*} result
 * @param {Object} settlement
 * @return {*}
 */
function withTransactionSettlement(result, settlement) {
  if (result === null || typeof result !== LOCAL_STR_OBJECT) {
    return result;
  }
  const canonical = isValidSettlementObject(settlement) ?
    settlement :
    SETTLEMENT_UNRESOLVED;
  return {...result, [TRANSACTION_SETTLEMENT_FIELD]: canonical};
}

function resolveRollbackSettlement(tx, coordinator, result) {
  if (result?.success === true) {
    return withTransactionSettlement(result, SETTLEMENT_ROLLED_BACK);
  }
  if (
    result?.errorCode === QUERY_ERROR_CODE.TRANSACTION_COMMIT_DECIDED ||
    tx?.decision?.decision === PARTICIPANT_TRANSACTION_DECISION.COMMIT
  ) {
    return withTransactionSettlement(result, SETTLEMENT_COMMITTED);
  }
  if (tx?.decision?.decision === PARTICIPANT_TRANSACTION_DECISION.ROLLBACK) {
    return withTransactionSettlement(
      result,
      settlementForAbortDecidedCleanupPending(tx, coordinator),
    );
  }
  return withTransactionSettlement(result, SETTLEMENT_UNRESOLVED);
}

function isCommitOutcomeUnresolved(tx, result) {
  return !tx ||
    Boolean(result &&
      result.errorCode === QUERY_ERROR_CODE.TRANSACTION_DECISION_IN_DOUBT) ||
    tx[COMMIT_POINT_FIELD] === true ||
    tx.status === TRANSACTION_STATUS.COMMITTING;
}

function selectFailedCommitSettlement(tx, coordinator, result) {
  let settlement = SETTLEMENT_UNRESOLVED;
  if (isCommitOutcomeUnresolved(tx, result)) {
    settlement = SETTLEMENT_UNRESOLVED;
  } else if (tx.status === TRANSACTION_STATUS.COMMITTED) {
    settlement = SETTLEMENT_COMMITTED;
  } else if (
    tx.status === TRANSACTION_STATUS.ROLLED_BACK &&
    tx.recoveryDiscovered !== true
  ) {
    settlement = SETTLEMENT_ROLLED_BACK;
  } else if (
    tx.decision &&
    tx.decision.decision === PARTICIPANT_TRANSACTION_DECISION.ROLLBACK
  ) {
    settlement = settlementForAbortDecidedCleanupPending(tx, coordinator);
  }
  return settlement;
}

function resolveCommitSettlement(tx, coordinator, result) {
  const settlement = result && result.success === true ?
    SETTLEMENT_COMMITTED :
    selectFailedCommitSettlement(tx, coordinator, result);
  return withTransactionSettlement(result, settlement);
}

function isTopologyTransitionParticipantFailure(entry) {
  return Boolean(
    entry &&
    (entry.failureCode ===
        PARTICIPANT_TRANSACTION_FAILURE_CODE.TOPOLOGY_TRANSITION_ACTIVE ||
      entry.errorCode === QUERY_ERROR_CODE.TOPOLOGY_TRANSITION_ACTIVE),
  );
}

function isStaleEpochOrFencedParticipantFailure(entry) {
  return Boolean(
    entry &&
    (entry.errorCode === QUERY_ERROR_CODE.STALE_PARTITION_EPOCH ||
      entry.failureCode === PARTICIPANT_TRANSACTION_FAILURE_CODE.REMOVAL_FENCED ||
      entry.failureCode ===
        PARTITION_MEMBERSHIP_RECOVERY_ERROR.RETIRED_MEMBER_FENCED ||
      entry.errorCode ===
        PARTITION_MEMBERSHIP_RECOVERY_ERROR.RETIRED_MEMBER_FENCED),
  );
}

function isConflictOrLostSessionParticipantFailure(entry) {
  return Boolean(
    entry &&
    (entry.refusalCause === PARTICIPANT_TRANSACTION_REFUSAL_CAUSE.CONFLICT ||
      entry.failureCode === PARTICIPANT_TRANSACTION_FAILURE_CODE.NOT_ACTIVE),
  );
}

/**
 * Classify a pre-commit PREPARE failure whose ROLLBACK was decided.
 * @param {Object|null} preparation
 * @return {Object}
 */
function classifyRolledBackCommitFailure(preparation) {
  if (preparation?.timedOut === true) {
    return {
      errorCode: QUERY_ERROR_CODE.TIMEOUT,
      error: QUERY_ERROR_MSG.QUERY_TIMEOUT,
    };
  }
  const failed = Array.isArray(preparation?.failedParticipants) ?
    preparation.failedParticipants :
    [];
  if (failed.some((entry) =>
    entry.refusalCause === PARTICIPANT_TRANSACTION_REFUSAL_CAUSE.LOCK_CONFLICT)) {
    return {
      errorCode: LOCKING_READ_ERROR_CODE.LOCK_NOT_AVAILABLE,
      code: LOCKING_READ_ERROR_CODE.LOCK_NOT_AVAILABLE,
      sqlState: LOCKING_READ_SQL_STATE.LOCK_NOT_AVAILABLE,
      conflict: true,
      retryable: true,
      error: LOCKING_READ_ERROR_MSG.LOCK_CONFLICT,
    };
  }
  if (failed.some(isTopologyTransitionParticipantFailure)) {
    return {
      errorCode: QUERY_ERROR_CODE.TOPOLOGY_TRANSITION_ACTIVE,
      error: TOPOLOGY_TRANSITION_ABORT_MSG,
    };
  }
  if (failed.some(isStaleEpochOrFencedParticipantFailure)) {
    return {
      errorCode: QUERY_ERROR_CODE.STALE_PARTITION_EPOCH,
      error: STALE_PARTITION_EPOCH_ABORT_MSG,
    };
  }
  if (failed.some(isConflictOrLostSessionParticipantFailure)) {
    return {
      errorCode: QUERY_ERROR_CODE.TRANSACTION_CONFLICT,
      error: QUERY_ERROR_MSG.TRANSACTION_CONFLICT,
    };
  }
  return {
    errorCode: QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE,
    error: QUERY_ERROR_MSG.DISTRIBUTED_PARTICIPANT_FAILURE,
  };
}

/**
 * Transfer an already-decided non-terminal transaction onto the existing
 * recovery custody owner and trigger one single-flight prompt recovery pass.
 * Idempotent when called repeatedly.
 * @param {Object} coordinator
 * @param {Object} tx
 * @return {boolean}
 */
function transferDecidedTransactionToRecovery(coordinator, tx) {
  if (!tx || !tx.decision || TERMINAL_TRANSACTION_STATUS.has(tx.status)) {
    return false;
  }
  if (coordinator.transactionsBySession.get(tx.sessionId) === tx) {
    coordinator.transactionsBySession.delete(tx.sessionId);
  }
  tx.ownerKey = TRANSACTION_RECOVERY_OWNER_KEY;
  tx.recoveryDiscovered = true;
  coordinator.recoveredTransactionIds.add(tx.transactionId);
  coordinator.requestPromptRecoveryPass();
  return true;
}

/**
 * Single-flight, bounded, event-driven trigger into the existing recovery
 * sweep owner (no new scheduler or polling loop).
 * @param {Object} coordinator
 * @return {boolean} True when a pass was scheduled, false when coalesced or stopped.
 */
function schedulePromptRecoverySweep(coordinator) {
  if (
    !coordinator ||
    coordinator.promptRecoveryStopped === true ||
    coordinator.promptRecoveryScheduled === true ||
    coordinator.recoverySweepInFlight === true ||
    coordinator.isRecoverySweepDeferred?.() === true
  ) {
    return false;
  }
  coordinator.promptRecoveryScheduled = true;
  const immediate = setImmediate(() => {
    coordinator.promptRecoveryScheduled = false;
    coordinator.promptRecoveryImmediate = null;
    if (coordinator.promptRecoveryStopped === true) {
      return;
    }
    void coordinator.runRecoverySweep().catch((error) => {
      coordinator.logger?.error?.(RECOVERY_SWEEP_LOG_MSG, {
        error: error?.message || String(error),
      });
    });
  });
  immediate.unref?.();
  coordinator.promptRecoveryImmediate = immediate;
  return true;
}

function resolveMissingCommitResult(
  coordinator, sessionId, expectedTransactionId, invalidExplicitId,
) {
  if (invalidExplicitId) {
    return withTransactionSettlement({
      success: false,
      error: QUERY_ERROR_MSG.NO_TRANSACTION_COMMIT,
      errorCode: QUERY_ERROR_CODE.NO_TRANSACTION,
    }, SETTLEMENT_UNRESOLVED);
  }
  const obligation = coordinator.recoveryObligationAnswer(
    expectedTransactionId,
    QUERY_OPERATION.COMMIT,
  );
  if (obligation) {
    return withTransactionSettlement(obligation, SETTLEMENT_UNRESOLVED);
  }
  const ended = coordinator.endedTransactions.commitPointFor(
    sessionId,
    expectedTransactionId,
  );
  const endedFields = {};
  if (ended.transactionId !== undefined) {
    endedFields.transactionId = ended.transactionId;
  }
  if (ended[COMMIT_POINT_FIELD] !== undefined) {
    endedFields[COMMIT_POINT_FIELD] = ended[COMMIT_POINT_FIELD];
  }
  const settlement =
    ended[COMMIT_POINT_FIELD] === false &&
    ended.settlement === TRANSACTION_SETTLEMENT_STATE.ROLLED_BACK ?
      SETTLEMENT_ROLLED_BACK :
      SETTLEMENT_UNRESOLVED;
  return withTransactionSettlement({
    success: false,
    error: QUERY_ERROR_MSG.NO_TRANSACTION_COMMIT,
    errorCode: QUERY_ERROR_CODE.NO_TRANSACTION,
    ...endedFields,
  }, settlement);
}

function resolveMissingRollbackResult(
  coordinator, sessionId, expectedTransactionId, invalidExplicitId,
) {
  if (invalidExplicitId) {
    return withTransactionSettlement({
      success: false,
      error: QUERY_ERROR_MSG.NO_TRANSACTION_ROLLBACK,
      errorCode: QUERY_ERROR_CODE.NO_TRANSACTION,
    }, SETTLEMENT_UNRESOLVED);
  }
  const settledCycleRollback = coordinator.consumeSettledCycleRollback?.(
    sessionId,
    expectedTransactionId,
  );
  if (settledCycleRollback) {
    return withTransactionSettlement(
      settledCycleRollback,
      SETTLEMENT_ROLLED_BACK,
    );
  }
  const heldTx = coordinator.heldRecoveryObligation(expectedTransactionId);
  if (heldTx) {
    const refusal = coordinator.recoveryObligationStageRefusal(
      heldTx,
      QUERY_OPERATION.ROLLBACK,
    );
    const settlement =
      heldTx.decision?.decision === PARTICIPANT_TRANSACTION_DECISION.ROLLBACK ?
        settlementForAbortDecidedCleanupPending(heldTx, coordinator) :
        SETTLEMENT_UNRESOLVED;
    return withTransactionSettlement(refusal, settlement);
  }
  if (typeof expectedTransactionId === LOCAL_STR_STRING &&
      expectedTransactionId.length > 0) {
    const ended = coordinator.endedTransactions.commitPointFor(
      sessionId,
      expectedTransactionId,
    );
    if (
      ended.transactionId === expectedTransactionId &&
      ended[COMMIT_POINT_FIELD] === false &&
      ended.settlement === TRANSACTION_SETTLEMENT_STATE.ROLLED_BACK
    ) {
      return withTransactionSettlement({
        success: false,
        error: QUERY_ERROR_MSG.NO_TRANSACTION_ROLLBACK,
        errorCode: QUERY_ERROR_CODE.NO_TRANSACTION,
        transactionId: expectedTransactionId,
        [COMMIT_POINT_FIELD]: false,
      }, SETTLEMENT_ROLLED_BACK);
    }
  }
  return withTransactionSettlement({
    success: false,
    error: QUERY_ERROR_MSG.NO_TRANSACTION_ROLLBACK,
    errorCode: QUERY_ERROR_CODE.NO_TRANSACTION,
  }, SETTLEMENT_UNRESOLVED);
}

function isPreCommitActiveFreezeCandidate(coordinator, sessionId, tx) {
  return Boolean(
    tx &&
    tx.recoveryDiscovered !== true &&
    !tx.decision &&
    tx.status === TRANSACTION_STATUS.ACTIVE &&
    tx[COMMIT_POINT_FIELD] !== true &&
    coordinator.transactionsBySession.get(sessionId) === tx,
  );
}

function retainUncertainFreezeForRecovery(coordinator, tx, options) {
  if (tx?.recoveryDiscovered !== true) return;
  if (tx.decision && !TERMINAL_TRANSACTION_STATUS.has(tx.status)) {
    coordinator.handoffDecidedTransactionToRecovery(tx);
    return;
  }
  if (options.relinquishSessionCustody === true) {
    if (coordinator.transactionsBySession.get(tx.sessionId) === tx) {
      coordinator.transactionsBySession.delete(tx.sessionId);
    }
    tx.ownerKey = TRANSACTION_RECOVERY_OWNER_KEY;
    coordinator.recoveredTransactionIds.add(tx.transactionId);
    coordinator.requestPromptRecoveryPass();
  }
}

function stampErrorSettlement(error, settlement) {
  if (error && typeof error === LOCAL_STR_OBJECT) {
    error[TRANSACTION_SETTLEMENT_FIELD] = settlement;
  }
}

const SETTLEMENT_NOT_COMMITTED_UNRESOLVED = Object.freeze({
  outcome: PARTICIPANT_COMMIT_OUTCOME.NOT_COMMITTED,
  settlement: TRANSACTION_SETTLEMENT_STATE.UNRESOLVED,
  storageRetrySafe: false,
});

function isLocallyOriginatedPrePrepareFreezeFailure(tx) {
  return Boolean(
    tx &&
    tx.recoveredFromPersistedState !== true &&
    !tx.decision &&
    tx.status === TRANSACTION_STATUS.ACTIVE &&
    tx[COMMIT_POINT_FIELD] !== true,
  );
}

async function releaseReadOnlyIfLocallyOwned(coordinator, tx) {
  if (tx?.recoveryDiscovered !== true) {
    await coordinator.releaseReadOnlyParticipants(tx).catch(() => {});
  }
}

async function settleFailedCommitFreeze(coordinator, sessionId, tx, error, options = {}) {
  if (isPreCommitActiveFreezeCandidate(coordinator, sessionId, tx)) {
    let settlement = SETTLEMENT_UNRESOLVED;
    try {
      const rbResult = await coordinator.runRollbackProtocol(tx);
      const settled = finalizeFailedTransactionSettlement(
        coordinator, tx, rbResult, options, false,
      );
      settlement = settled[TRANSACTION_SETTLEMENT_FIELD];
    } catch (_rollbackError) {
      await releaseReadOnlyIfLocallyOwned(coordinator, tx);
      settlement = SETTLEMENT_UNRESOLVED;
    }
    stampErrorSettlement(error, settlement);
    return;
  }
  await releaseReadOnlyIfLocallyOwned(coordinator, tx);
  retainUncertainFreezeForRecovery(coordinator, tx, options);
  const failedFreezeSettlement = isLocallyOriginatedPrePrepareFreezeFailure(tx) ?
    SETTLEMENT_NOT_COMMITTED_UNRESOLVED :
    SETTLEMENT_UNRESOLVED;
  stampErrorSettlement(error, failedFreezeSettlement);
}

function hasExplicitExpectedTransactionId(options) {
  return Boolean(
    options &&
    typeof options === LOCAL_STR_OBJECT &&
    objectHasOwn(options, EXPECTED_TRANSACTION_ID_FIELD) &&
    options.expectedTransactionId !== undefined,
  );
}

function isInvalidExplicitTransactionId(expectedTransactionId, options) {
  return options?.explicitExpectedId === true &&
    (typeof expectedTransactionId !== LOCAL_STR_STRING ||
      expectedTransactionId.length === 0);
}

function resolveCommitCallTarget(coordinator, sessionId, options = {}) {
  const explicitExpectedId = hasExplicitExpectedTransactionId(options);
  const activeTx = explicitExpectedId ?
    null :
    coordinator.transactionsBySession.get(sessionId);
  return {
    expectedTransactionId: explicitExpectedId ?
      options.expectedTransactionId :
      (activeTx ? activeTx.transactionId : null),
    ownedOptions: {
      explicitExpectedId,
      relinquishSessionCustody: options.relinquishSessionCustody === true,
    },
  };
}

function resolveRollbackCallTarget(coordinator, sessionId, options = {}) {
  const explicitExpectedId = hasExplicitExpectedTransactionId(options);
  const capturedTx = explicitExpectedId ?
    null :
    coordinator.transactionsBySession.get(sessionId);
  return {
    explicitExpectedId,
    capturedTransactionId: explicitExpectedId ?
      options.expectedTransactionId :
      (capturedTx ? capturedTx.transactionId : null),
    ownedOptions: {
      explicitExpectedId,
      sessionClosed: options.sessionClosed === true,
      relinquishSessionCustody: options.relinquishSessionCustody === true,
    },
  };
}

function handoffIfRelinquishingDecided(coordinator, tx, options) {
  if (
    options?.relinquishSessionCustody === true &&
    tx?.decision &&
    !TERMINAL_TRANSACTION_STATUS.has(tx.status)
  ) {
    coordinator.handoffDecidedTransactionToRecovery(tx);
  }
}

function finalizeFailedTransactionSettlement(coordinator, tx, result, options, isCommit) {
  if (result?.success !== true) {
    handoffIfRelinquishingDecided(coordinator, tx, options);
  }
  return isCommit ?
    resolveCommitSettlement(tx, coordinator, result) :
    resolveRollbackSettlement(tx, coordinator, result);
}

async function settleCommitCatchError(
  coordinator, sessionId, tx, error, options, freezeInProgress,
) {
  if (freezeInProgress) {
    await settleFailedCommitFreeze(coordinator, sessionId, tx, error, options);
    return;
  }
  await releaseReadOnlyIfLocallyOwned(coordinator, tx);
  handoffIfRelinquishingDecided(coordinator, tx, options);
  if (error && typeof error === LOCAL_STR_OBJECT &&
      !(TRANSACTION_SETTLEMENT_FIELD in error)) {
    error[TRANSACTION_SETTLEMENT_FIELD] = SETTLEMENT_UNRESOLVED;
  }
}

async function settleRollbackCatchError(coordinator, tx, error, options = {}) {
  await releaseReadOnlyIfLocallyOwned(coordinator, tx);
  if (options?.relinquishSessionCustody === true) {
    handoffIfRelinquishingDecided(coordinator, tx, options);
    retainUncertainFreezeForRecovery(coordinator, tx, options);
  }
  stampErrorSettlement(error, SETTLEMENT_UNRESOLVED);
}

function settleClosedSessionDecidedRollback(coordinator, tx) {
  coordinator.handoffDecidedTransactionToRecovery(tx);
  const settlement =
    tx.decision.decision === PARTICIPANT_TRANSACTION_DECISION.ROLLBACK ?
      settlementForAbortDecidedCleanupPending(tx, coordinator) :
      SETTLEMENT_UNRESOLVED;
  return withTransactionSettlement({
    success: false,
    operation: QUERY_OPERATION.ROLLBACK,
    transactionId: tx.transactionId,
    error: QUERY_ERROR_MSG.TRANSACTION_DECISION_IN_DOUBT,
    errorCode: QUERY_ERROR_CODE.TRANSACTION_DECISION_IN_DOUBT,
  }, settlement);
}

function shouldHandoffClosedDecidedRollback(tx, options) {
  return Boolean(
    options &&
    options.sessionClosed === true &&
    tx &&
    tx.decision &&
    !TERMINAL_TRANSACTION_STATUS.has(tx.status),
  );
}

function buildUnsettledRedrivenRollbackResult(coordinator, tx, options) {
  handoffIfRelinquishingDecided(coordinator, tx, options);
  if (options?.relinquishSessionCustody === true) {
    retainUncertainFreezeForRecovery(coordinator, tx, options);
  }
  const stageRefusal = coordinator.recoveryObligationStageRefusal(
    tx,
    QUERY_OPERATION.ROLLBACK,
  );
  const base = stageRefusal !== null ?
    stageRefusal :
    {...coordinator.buildDecisionInDoubtResult(tx), operation: QUERY_OPERATION.ROLLBACK};
  const settlement =
    tx.decision?.decision === PARTICIPANT_TRANSACTION_DECISION.ROLLBACK ?
      settlementForAbortDecidedCleanupPending(tx, coordinator) :
      SETTLEMENT_UNRESOLVED;
  return withTransactionSettlement(base, settlement);
}

function settleRedrivenRollbackResult(coordinator, tx, redriven, options = {}) {
  let outcome;
  if (
    redriven.path === QUERY_OPERATION.COMMIT ||
    tx.decision?.decision === PARTICIPANT_TRANSACTION_DECISION.COMMIT
  ) {
    handoffIfRelinquishingDecided(coordinator, tx, options);
    outcome = withTransactionSettlement({
      success: false,
      operation: QUERY_OPERATION.ROLLBACK,
      transactionId: tx.transactionId,
      errorCode: QUERY_ERROR_CODE.TRANSACTION_COMMIT_DECIDED,
      error: QUERY_ERROR_MSG.TRANSACTION_COMMIT_DECIDED,
    }, SETTLEMENT_COMMITTED);
  } else if (
    redriven.path === QUERY_OPERATION.ROLLBACK &&
    redriven.result?.success === true
  ) {
    outcome = withTransactionSettlement(redriven.result, SETTLEMENT_ROLLED_BACK);
  } else {
    outcome = buildUnsettledRedrivenRollbackResult(coordinator, tx, options);
  }
  return outcome;
}

export {
  TRANSACTION_SETTLEMENT_FIELD,
  TRANSACTION_SETTLEMENT_STATE,
  classifyRolledBackCommitFailure,
  finalizeFailedTransactionSettlement,
  isInvalidExplicitTransactionId,
  readTransactionSettlement,
  resolveCommitCallTarget,
  resolveCommitSettlement,
  resolveMissingCommitResult,
  resolveMissingRollbackResult,
  resolveRollbackCallTarget,
  resolveRollbackSettlement,
  schedulePromptRecoverySweep,
  settleClosedSessionDecidedRollback,
  settleCommitCatchError,
  settleRedrivenRollbackResult,
  settleRollbackCatchError,
  settlementForCommitted,
  settlementForRolledBack,
  settlementForUnresolved,
  shouldHandoffClosedDecidedRollback,
  transferDecidedTransactionToRecovery,
  withTransactionSettlement,
};
