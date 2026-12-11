import {
  QUERY_ERROR_CODE,
  QUERY_ERROR_MSG,
  QUERY_OPERATION,
} from '../query-constants.js';
import {
  TIMEOUT_BUDGET_DEFAULT,
  createTopLevelOperationBudget,
} from '../../control-plane/timeout-budget.js';
import {DurableWorkflowCoordinator} from '../../workflow/durable-workflow-coordinator.js';
import {
  COMMIT_MODE,
  isCanonicalTransactionEpoch,
  PARTICIPANT_SET_STATE,
  TRANSACTION_MODE,
} from '../../constants/index.js';
import {
  PARTICIPANT_RETRY_DEFAULT,
  RECOVERY_SWEEP_DEFAULT_INTERVAL_MS,
  TRANSACTION_ID_COLLISION_CODE,
  TRANSACTION_ID_MINT_ATTEMPTS,
  TRANSACTION_STATUS,
  WRITE_OPERATION_STATUS,
} from './distributed-transaction-coordinator-constants.js';
import {
  finalizeFailedTransactionSettlement,
  isInvalidExplicitTransactionId,
  resolveCommitCallTarget,
  resolveCommitSettlement,
  resolveMissingCommitResult,
  resolveMissingRollbackResult,
  resolveRollbackCallTarget,
  settleClosedSessionDecidedRollback,
  settleCommitCatchError,
  settleRedrivenRollbackResult,
  settleRollbackCatchError,
  settlementForUnresolved,
  shouldHandoffClosedDecidedRollback,
  transferDecidedTransactionToRecovery,
  withTransactionSettlement,
} from './distributed-transaction-settlement-outcome.js';
import {distributedTransactionRecoveryMethods} from
  './distributed-transaction-recovery.js';
import {redriveAuthoritativeRecovery} from
  './distributed-transaction-recovery-authority.js';
import {
  setTransactionStatus,
  getRemainingTransactionBudgetMs,
  isTransactionBudgetExceeded,
  hasTimeoutFailure,
  abortTimedOutTransaction,
  buildParticipantFailureResult,
  getPrepareParticipantKeys,
  getCommitParticipantKeys,
  getRollbackParticipantKeys,
  executeParticipantStage,
  executeParticipantOperationWithRetry,
  resolveParticipantCommitMiss,
  createTransactionTimeoutError,
  emitParticipantRetryDiagnostic,
  calculateParticipantRetryDelay,
} from './distributed-transaction-protocol.js';
import {
  distributedTransactionDecisionProtocolMethods,
  isUnregisteredReadOnlyTransaction,
} from './distributed-transaction-decision-protocol.js';
import {
  createEndedTransactionRecords,
  stampThrownCommitPoint,
  withCommitPoint,
} from './distributed-transaction-commit-point.js';
import {
  distributedTransactionRecordMethods,
  persistTransactionRecord,
  persistParticipants,
  persistParticipantRecord,
  persistWorkflowParticipant,
  persistWorkflowParticipantsBatch,
  createParticipantId,
  parseJsonArrayField,
  resolveFiniteNumberField,
  getOrderedParticipantIds,
  getOrderedParticipantDetails,
} from './distributed-transaction-records.js';
import {distributedTransactionParticipantSetMethods} from
  './distributed-transaction-participant-set.js';
import {distributedTransactionStatementMethods} from
  './distributed-transaction-statement.js';
import {createCoordinatorTelemetryStore, createTransactionTelemetry,
  distributedTransactionTelemetryReadMethods,
  noteTransactionRowMutation} from './distributed-transaction-telemetry.js';
import {TRANSACTION_OPERATION_KIND} from
  '../../diagnostics/transaction-telemetry-collection.js';
import {admitExpectedTransaction, STATEMENT_ADMISSION} from
  '../sql-query-engine-statement-admission.js';

const MAX_IN_MEMORY_WRITE_OPERATIONS = 64;


function positiveIntOptionOr(value, configured) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : configured;
}

function optionalHook(fn) {
  return fn ?? null;
}

/**
 * Distributed transaction coordinator with participant state persistence hooks.
 */
class DistributedTransactionCoordinator {
  constructor(options = {}) {
    this.beginParticipant = options.beginParticipant || (async () => {});
    this.prepareParticipant = options.prepareParticipant || (async () => {});
    this.commitParticipant = options.commitParticipant || (async () => {});
    this.rollbackParticipant = options.rollbackParticipant || (async () => {});
    this.persistTransaction = options.persistTransaction || (async () => {});
    this.persistParticipant = options.persistParticipant || (async () => {});
    this.persistParticipantsBatch = options.persistParticipantsBatch || null;
    this.hasBatchParticipantPersistence = Boolean(options.persistParticipantsBatch);
    this.persistTransactionParticipantSet = options.persistTransactionParticipantSet ||
      (async () => {});
    this.readTransactionRecoveryState = options.readTransactionRecoveryState || null;
    this.persistTransactionDecision =
      options.persistTransactionDecision || (async () => {});
    this.readTransactionDecision =
      typeof options.readTransactionDecision === 'function' ?
        options.readTransactionDecision :
        null;
    this.resolveParticipantCommitOutcome =
      typeof options.resolveParticipantCommitOutcome === 'function' ?
        options.resolveParticipantCommitOutcome :
        null;
    this.now = options.now || (() => Date.now());
    this.nextEpoch = Number.isFinite(options.initialEpoch) ?
      Math.floor(options.initialEpoch) :
      this.now();
    this.epochSource =
      options.epochSource ||
      (() => {
        this.nextEpoch += 1;
        return this.nextEpoch;
      });
    this.transactionBudgetMs = positiveIntOptionOr(
      options.transactionBudgetMs, TIMEOUT_BUDGET_DEFAULT.TRANSACTION_BUDGET_MS);
    this.participantRetryMaxRetries =
      Number.isFinite(options.participantRetryMaxRetries) &&
      options.participantRetryMaxRetries >= 0 ?
        Math.floor(options.participantRetryMaxRetries) :
        PARTICIPANT_RETRY_DEFAULT.MAX_RETRIES;
    this.participantRetryBaseDelayMs = positiveIntOptionOr(
      options.participantRetryBaseDelayMs, PARTICIPANT_RETRY_DEFAULT.BASE_DELAY_MS);
    this.participantRetryMaxDelayMs = positiveIntOptionOr(
      options.participantRetryMaxDelayMs, PARTICIPANT_RETRY_DEFAULT.MAX_DELAY_MS);
    this.sleep =
      options.sleep ||
      ((delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)));
    this.onParticipantRetry = options.onParticipantRetry || null;
    this.logger = options.logger || console;
    this.loadRecoveryStateForSweep = options.loadRecoveryStateForSweep || null;
    this.retainAdvancedTransactionReadback =
      typeof options.retainAdvancedTransactionReadback === 'function' ?
        options.retainAdvancedTransactionReadback :
        null;
    this.canPersistTransactionState = optionalHook(options.canPersistTransactionState);
    this.recoverySweepIntervalMs = positiveIntOptionOr(
      options.recoverySweepIntervalMs, RECOVERY_SWEEP_DEFAULT_INTERVAL_MS);
    this.recoverySweepTimer = null;
    this.recoverySweepInFlight = false;
    this.recoverySweepDeferredUntilMs = 0;
    this.recoverySweepDeferredAttempts = 0;
    this.promptRecoveryScheduled = false;
    this.promptRecoveryStopped = false;
    this.promptRecoveryImmediate = null;
    this.workflowCoordinator =
      options.workflowCoordinator ||
      new DurableWorkflowCoordinator({
        // The transaction row is inserted once, before any participant
        // work; every later write of it updates the existing row.
        persistWorkflow: async (workflow) => {
          noteTransactionRowMutation(workflow);
          await this.persistTransaction({
            transactionId: workflow.transactionId || workflow.workflowId,
            sessionId: workflow.sessionId || workflow.ownerKey,
            status: workflow.status,
            transactionEpoch: workflow.transactionEpoch,
            timeoutDeadline: workflow.timeoutDeadline,
            transactionMode: workflow.transactionMode,
            participantSetState: workflow.participantSetState,
            participantSetText: workflow.participantSetText,
            commitMode: workflow.commitMode,
            frozenParticipantCount: workflow.frozenParticipantCount,
            createdAt: workflow.createdAt,
            updatedAt: workflow.updatedAt,
          }, {insertOnce: workflow.transactionRowInserted !== true});
          workflow.transactionRowInserted = true;
        },
        // A participant row records a failure or a settled decision; a
        // participant's PREPARE evidence is carried by the decision record.
        persistParticipant: (participant) =>
          persistWorkflowParticipant(this, participant),
        persistParticipantsBatch: (participants) =>
          persistWorkflowParticipantsBatch(this, participants),
        now: this.now,
      });
    this.transactionsBySession = this.workflowCoordinator.workflowsByOwnerKey;
    // Each session's last ended transaction: a COMMIT that finds none reads
    // whether that transaction reached its commit point from here.
    this.endedTransactions = createEndedTransactionRecords();
    this.transactionOperationTailBySession = new Map();
    this.inFlightBeginsBySession = new Map();
    this.inFlightWriteOperationPersists = new Set();
    this.recoveredTransactionIds = new Set();
    this.transactionTelemetry = createCoordinatorTelemetryStore();
  }

  markInFlightBeginsClosed(sessionId) {
    const activeBegins = this.inFlightBeginsBySession.get(sessionId);
    if (!activeBegins) {
      return;
    }
    for (const beginState of activeBegins) {
      beginState.closed = true;
    }
  }

  /**
   * Whether the exact transaction currently remains under identifiable
   * coordinator recovery custody.
   * @param {?string} transactionId
   * @return {boolean}
   */
  hasRecoveryCustodyForTransaction(transactionId) {
    if (typeof transactionId !== 'string' || transactionId.length === 0) {
      return false;
    }
    const held = this.heldRecoveryObligation(transactionId);
    return held !== null &&
      this.recoveredTransactionIds.has(transactionId) &&
      this.transactionsBySession.get(held.sessionId) !== held;
  }

  /**
   * Transfer a decided non-terminal transaction to recovery custody and
   * request one single-flight prompt recovery pass. Idempotent.
   * @param {Object} tx
   * @return {boolean}
   */
  handoffDecidedTransactionToRecovery(tx) {
    return transferDecidedTransactionToRecovery(this, tx);
  }

  /**
   * Close a session: mark any in-flight BEGINs closed so they dispose on
   * completion, hand off any decided non-terminal transaction to recovery
   * custody, or roll back any active transaction held by the session.
   * @param {string} sessionId - Session ID.
   * @return {Promise<Object>} Rollback or recovery handoff settlement result.
   */
  async closeSession(sessionId) {
    this.markInFlightBeginsClosed(sessionId);
    return this.rollback(sessionId, {
      sessionClosed: true,
      relinquishSessionCustody: true,
    });
  }

  /**
   * Begin a distributed transaction for a session.
   * @param {string} sessionId - Session ID.
   * @param {Object} [options] - {transactionMode, timeoutDeadline}: a
   *   retried statement-autocommit attempt names its first attempt's
   *   deadline and keeps it (TX1 seam V: one end-to-end budget).
   * @return {Promise<Object>} Transaction begin result.
   */
  async begin(sessionId, options = {}) {
    const expectedTransactionId = options.expectedTransactionId ??
      this.transactionsBySession.get(sessionId)?.transactionId;
    const beginState = {closed: false};
    let activeBegins = this.inFlightBeginsBySession.get(sessionId);
    if (!activeBegins) {
      activeBegins = new Set();
      this.inFlightBeginsBySession.set(sessionId, activeBegins);
    }
    activeBegins.add(beginState);
    try {
      return await this.runTransactionOperation(sessionId, TRANSACTION_OPERATION_KIND.BEGIN,
        () => this.beginOwned(sessionId, {
          ...options,
          beginState,
          expectedTransactionId,
        }));
    } finally {
      activeBegins.delete(beginState);
      if (activeBegins.size === 0 &&
          this.inFlightBeginsBySession.get(sessionId) === activeBegins) {
        this.inFlightBeginsBySession.delete(sessionId);
      }
    }
  }

  async beginOwned(sessionId, options) {
    this.clearSettledCycleRollback?.(sessionId);
    const admission = admitExpectedTransaction(this, sessionId,
      options.expectedTransactionId);
    if (admission.state === STATEMENT_ADMISSION.REFUSED) return admission.failure;
    if (this.transactionsBySession.has(sessionId)) {
      return {
        success: false,
        error: QUERY_ERROR_MSG.TRANSACTION_ACTIVE,
        errorCode: QUERY_ERROR_CODE.TRANSACTION_ACTIVE,
      };
    }

    let transactionEpoch;
    try {
      transactionEpoch = this.epochSource();
    } catch (_err) {
      return {
        success: false,
        error: QUERY_ERROR_MSG.BEGIN_FAILED,
        errorCode: QUERY_ERROR_CODE.INTERNAL_ERROR,
      };
    }
    if (!isCanonicalTransactionEpoch(transactionEpoch)) {
      return {
        success: false,
        error: QUERY_ERROR_MSG.BEGIN_FAILED,
        errorCode: QUERY_ERROR_CODE.INTERNAL_ERROR,
      };
    }
    if (this.canPersistTransactionState !== null &&
        this.canPersistTransactionState() !== true) {
      return {
        success: false,
        error: QUERY_ERROR_MSG.TRANSACTION_STATE_PERSISTENCE_UNAVAILABLE,
        errorCode: QUERY_ERROR_CODE.TRANSACTION_STATE_PERSISTENCE_UNAVAILABLE,
      };
    }

    const timeoutBudget = createTopLevelOperationBudget({
      configuredBudgetMs: this.transactionBudgetMs,
      operationName: QUERY_OPERATION.TRANSACTION,
      now: this.now,
      startedAtMs: Number.isFinite(options.timeoutDeadline) ?
        options.timeoutDeadline - this.transactionBudgetMs : this.now(),
    });
    const transactionMode =
      options.transactionMode === TRANSACTION_MODE.AUTOCOMMIT ?
        TRANSACTION_MODE.AUTOCOMMIT :
        TRANSACTION_MODE.EXPLICIT;
    return this.registerDeferredTransaction(sessionId, {
      abortSignal: options.abortSignal,
      beginState: options.beginState,
      transactionEpoch,
      timeoutBudget,
      transactionMode,
    });
  }

  async disposeClosedSessionBegin(sessionId, transactionId, fields) {
    if (fields.beginState?.closed === true || fields.abortSignal?.aborted === true) {
      await this.rollbackOwned(sessionId, transactionId);
    }
  }

  mintUniqueLocalTransactionId(sessionId) {
    for (let attempt = 1; attempt <= TRANSACTION_ID_MINT_ATTEMPTS; attempt += 1) {
      const candidate = this.createTransactionId(sessionId);
      if (this.workflowCoordinator.getWorkflowById(candidate) === null) {
        return candidate;
      }
    }
    return null;
  }

  async registerDeferredTransaction(sessionId, fields) {
    const {transactionEpoch, timeoutBudget, transactionMode} = fields;
    const transactionId = this.mintUniqueLocalTransactionId(sessionId);
    if (transactionId === null) {
      return {
        success: false,
        error: QUERY_ERROR_MSG.BEGIN_FAILED,
        errorCode: TRANSACTION_ID_COLLISION_CODE,
      };
    }
    this.registerTransaction(sessionId, transactionId, {
      transactionEpoch,
      timeoutBudget,
      transactionMode,
    });
    await this.disposeClosedSessionBegin(sessionId, transactionId, fields);
    return {
      success: true,
      operation: QUERY_OPERATION.BEGIN_TRANSACTION,
      sessionId,
      transactionId,
      transactionEpoch,
      transactionMode,
    };
  }

  /**
   * Register the transaction in coordinator memory at BEGIN without writing a
   * sql_transactions row yet; durable insert-once persistence is fenced at the
   * first AUTHORITATIVE enlistment via ensureTransactionDurablyRegistered.
   * @param {string} sessionId - Session ID.
   * @param {string} transactionId - The minted identity.
   * @param {Object} fields - {transactionEpoch, timeoutBudget,
   *   transactionMode}.
   * @return {Object} The registered transaction workflow.
   * @private
   */
  registerTransaction(sessionId, transactionId, fields) {
    const {transactionEpoch, timeoutBudget, transactionMode} = fields;
    const now = this.now();
    const tx = {
      sessionId,
      ownerKey: sessionId,
      transactionId,
      workflowId: transactionId,
      transactionEpoch,
      timeoutBudget,
      timeoutDeadline: timeoutBudget.deadlineMs,
      status: TRANSACTION_STATUS.ACTIVE,
      transactionMode,
      participantSetState: PARTICIPANT_SET_STATE.OPEN,
      participantSetText: JSON.stringify([]),
      persistedParticipantSetText: JSON.stringify([]),
      commitMode: COMMIT_MODE.NOT_SELECTED,
      frozenParticipantCount: 0,
      participantSetFrozenAt: 0,
      decisionTrace: [],
      participants: new Map(),
      readOnlyParticipants: new Map(),
      writeOperations: [],
      transactionRowInserted: false,
      inFlightDurableRegistrationPromise: null,
      telemetry: createTransactionTelemetry(this, transactionId, sessionId, transactionEpoch),
      createdAt: now,
      updatedAt: now,
    };
    return this.workflowCoordinator.registerDeferredWorkflow(tx);
  }

  /**
   * Enlist partition participants and begin transaction on new participants.
   * @param {string} sessionId - Session ID.
   * @param {string[]} partitionIds - Target partition IDs.
   * @return {Promise<Object>} Enlistment result.
   */
  async enlistParticipants(
    sessionId,
    partitionIds,
    expectedTransactionId = this.transactionsBySession.get(sessionId)?.transactionId,
    options = {},
  ) {
    return this.runTransactionOperation(
      sessionId, TRANSACTION_OPERATION_KIND.WRITE,
      () => {
        const admission = admitExpectedTransaction(this, sessionId, expectedTransactionId);
        return admission.state === STATEMENT_ADMISSION.REFUSED ? admission.failure :
          this.enlistParticipantsOwned(
            sessionId,
            partitionIds,
            undefined,
            options,
          );
      },
    );
  }

  async recordWriteOperation(sessionId, operation) {
    const tx = this.transactionsBySession.get(sessionId);
    if (!tx) {
      return;
    }

    const now = this.now();
    const normalized = {
      operationId: operation.operationId,
      statementType: operation.statementType || QUERY_OPERATION.UPDATE,
      partitionIds: Array.isArray(operation.partitionIds) ?
        [...operation.partitionIds] :
        [],
      idempotencyKey: operation.idempotencyKey || operation.operationId,
      payloadHash: operation.payloadHash ?? null,
      status: WRITE_OPERATION_STATUS.PENDING,
      retryCount: 0,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
    if (tx.writeOperations.length >= MAX_IN_MEMORY_WRITE_OPERATIONS) {
      tx.writeOperations.shift();
    }
    tx.writeOperations.push(normalized);
    tx.updatedAt = now;
  }

  applyWriteOperationOutcome(operation, result, nowMs) {
    const succeeded = result?.success === true;
    const reportedError = typeof result?.error === 'string' && result.error.length > 0 ?
      result.error :
      QUERY_ERROR_MSG.DISTRIBUTED_PARTICIPANT_FAILURE;
    operation.status = succeeded ?
      WRITE_OPERATION_STATUS.SUCCEEDED :
      WRITE_OPERATION_STATUS.FAILED;
    operation.retryCount = Number.isInteger(result?.retryCount) ?
      result.retryCount :
      0;
    operation.lastError = succeeded ? null : reportedError;
    operation.updatedAt = nowMs;
  }

  async markWriteOperationResult(sessionId, operationId, result) {
    const tx = this.transactionsBySession.get(sessionId);
    if (!tx) return;
    let operation = null;
    for (let i = tx.writeOperations.length - 1; i >= 0; i -= 1) {
      if (tx.writeOperations[i].operationId === operationId) {
        operation = tx.writeOperations[i];
        break;
      }
    }
    if (!operation) return;
    this.applyWriteOperationOutcome(operation, result, this.now());
    tx.updatedAt = operation.updatedAt;
  }


  /**
   * Commit a distributed transaction across all enlisted participants.
   * @param {string} sessionId - Session ID.
   * @param {Object} [options] - {expectedTransactionId}: the COMMIT's own
   *   transaction, when the caller knows it. Without it the COMMIT is for the
   *   transaction the session began, if any; a recovered obligation's exact
   *   ID is answered by the recovery owner (in doubt), never adopted.
   * @return {Promise<Object>} Commit result.
   */
  async commit(sessionId, options = {}) {
    const {expectedTransactionId, ownedOptions} =
      resolveCommitCallTarget(this, sessionId, options);
    return this.runTransactionOperation(
      sessionId, TRANSACTION_OPERATION_KIND.COMMIT,
      () => this.commitOwned(sessionId, expectedTransactionId, ownedOptions),
    );
  }

  async commitOwned(sessionId, expectedTransactionId = null, options = {}) {
    const invalidExplicitId =
      isInvalidExplicitTransactionId(expectedTransactionId, options);
    const tx = invalidExplicitId ? null : this.transactionsBySession.get(sessionId);
    if (!tx || tx.transactionId !== expectedTransactionId) {
      return resolveMissingCommitResult(
        this, sessionId, expectedTransactionId, invalidExplicitId,
      );
    }
    // Not stamped with a commit point: the restored status is a progress
    // hint, so the held answer is outcome-unknown, never "not committed".
    const held = this.recoveryObligationStageRefusal(tx, QUERY_OPERATION.COMMIT);
    if (held) return withTransactionSettlement(held, settlementForUnresolved());
    let freezeInProgress = false;
    try {
      if (isUnregisteredReadOnlyTransaction(tx)) {
        const readOnlyResult = withCommitPoint(
          await this.completeUnregisteredReadOnlyCommit(tx), tx,
        );
        return resolveCommitSettlement(tx, this, readOnlyResult);
      }
      freezeInProgress = true;
      await this.freezeParticipantSet(tx);
      freezeInProgress = false;
      const result = withCommitPoint(await this.runCommitProtocol(tx), tx);
      return finalizeFailedTransactionSettlement(this, tx, result, options, true);
    } catch (error) {
      await settleCommitCatchError(
        this, sessionId, tx, error, options, freezeInProgress,
      );
      throw stampThrownCommitPoint(error, tx);
    }
  }

  /**
   * Roll back a distributed transaction across all enlisted participants.
   * @param {string} sessionId - Session ID.
   * @return {Promise<Object>} Rollback result.
   */
  async rollback(sessionId, options = {}) {
    if (options.sessionClosed === true) {
      this.markInFlightBeginsClosed(sessionId);
    }
    const {explicitExpectedId, capturedTransactionId, ownedOptions} =
      resolveRollbackCallTarget(this, sessionId, options);
    return this.runTransactionOperation(
      sessionId, TRANSACTION_OPERATION_KIND.ROLLBACK,
      () => {
        const currentTx = !explicitExpectedId && capturedTransactionId === null ?
          this.transactionsBySession.get(sessionId) :
          null;
        const targetId = currentTx ? currentTx.transactionId : capturedTransactionId;
        return this.rollbackOwned(sessionId, targetId, ownedOptions);
      },
    );
  }

  async rollbackOwned(sessionId, expectedTransactionId, options = {}) {
    const invalidExplicitId =
      isInvalidExplicitTransactionId(expectedTransactionId, options);
    const tx = invalidExplicitId ? null : this.transactionsBySession.get(sessionId);
    if (!tx || tx.transactionId !== expectedTransactionId) {
      return resolveMissingRollbackResult(
        this, sessionId, expectedTransactionId, invalidExplicitId,
      );
    }
    if (shouldHandoffClosedDecidedRollback(tx, options)) {
      return settleClosedSessionDecidedRollback(this, tx);
    }
    try {
      if (tx.recoveryDiscovered === true) {
        const redriven = await redriveAuthoritativeRecovery(this, tx, {
          allowLiveSessionRollback: true,
        });
        this.clearSettledCycleRollback?.(sessionId);
        return settleRedrivenRollbackResult(this, tx, redriven, options);
      }
      const result = await this.runRollbackProtocol(tx);
      return finalizeFailedTransactionSettlement(this, tx, result, options, false);
    } catch (error) {
      await settleRollbackCatchError(this, tx, error, options);
      throw error;
    }
  }

  getTransaction(sessionId) {
    const tx = this.transactionsBySession.get(sessionId);
    return tx ? this.transactionMetadataOf(tx) : null;
  }

  transactionMetadataOf(tx) {
    return {
      sessionId: tx.sessionId,
      transactionId: tx.transactionId,
      status: tx.status,
      transactionEpoch: tx.transactionEpoch,
      timeoutDeadline: tx.timeoutDeadline,
      transactionMode: tx.transactionMode,
      participantSetState: tx.participantSetState,
      commitMode: tx.commitMode,
      frozenParticipantCount: tx.frozenParticipantCount,
      participantSetFrozenAt: tx.participantSetFrozenAt,
      decisionTrace: tx.decisionTrace.map((entry) => ({...entry})),
      participants: this.getOrderedParticipantIds(tx),
      participantDetails: this.getOrderedParticipantDetails(tx),
      writeOperations: tx.writeOperations.map((operation) => ({...operation})),
      createdAt: tx.createdAt,
      updatedAt: tx.updatedAt,
    };
  }

  hasActiveTransaction(sessionId) {
    return this.transactionsBySession.has(sessionId);
  }

  async setTransactionStatus(tx, status, purpose) {
    return setTransactionStatus.call(this, tx, status, purpose);
  }

  getRemainingTransactionBudgetMs(tx) {
    return getRemainingTransactionBudgetMs.call(this, tx);
  }

  isTransactionBudgetExceeded(tx) {
    return isTransactionBudgetExceeded.call(this, tx);
  }

  hasTimeoutFailure(failedParticipants) {
    return hasTimeoutFailure.call(this, failedParticipants);
  }

  async abortTimedOutTransaction(tx, stage) {
    return abortTimedOutTransaction.call(this, tx, stage);
  }

  buildParticipantFailureResult(tx, operation, stage, failedParticipants) {
    return buildParticipantFailureResult.call(this, tx, operation, stage, failedParticipants);
  }

  getPrepareParticipantKeys(tx) {
    return getPrepareParticipantKeys.call(this, tx);
  }

  getCommitParticipantKeys(tx) {
    return getCommitParticipantKeys.call(this, tx);
  }

  getRollbackParticipantKeys(tx) {
    return getRollbackParticipantKeys.call(this, tx);
  }

  async executeParticipantStage(tx, transientStatus, successStatus, operation, options = {}) {
    return executeParticipantStage.call(
      this, tx, transientStatus, successStatus, operation, options);
  }

  async executeParticipantOperationWithRetry(tx, stage, partitionId, operation, options = {}) {
    return executeParticipantOperationWithRetry.call(
      this, tx, stage, partitionId, operation, options);
  }

  async resolveParticipantCommitMiss(tx, stage, partitionId, error) {
    return resolveParticipantCommitMiss.call(this, tx, stage, partitionId, error);
  }

  createTransactionTimeoutError() {
    return createTransactionTimeoutError.call(this);
  }

  emitParticipantRetryDiagnostic(diagnostic) {
    return emitParticipantRetryDiagnostic.call(this, diagnostic);
  }

  calculateParticipantRetryDelay(attempt) {
    return calculateParticipantRetryDelay.call(this, attempt);
  }

  persistTransactionRecord(tx) {
    return persistTransactionRecord.call(this, tx).then(() => {});
  }

  async persistParticipants(tx, partitionIds) {
    return persistParticipants.call(this, tx, partitionIds);
  }

  async persistParticipantRecord(tx, participant) {
    return persistParticipantRecord.call(this, tx, participant);
  }

  createParticipantId(transactionId, partitionId) {
    return createParticipantId.call(this, transactionId, partitionId);
  }

  parseJsonArrayField(value) {
    return parseJsonArrayField.call(this, value);
  }

  resolveFiniteNumberField(row, snakeKey, camelKey) {
    return resolveFiniteNumberField.call(this, row, snakeKey, camelKey);
  }

  getOrderedParticipantIds(tx) {
    if (!(tx?.readOnlyParticipants instanceof Map) || tx.readOnlyParticipants.size === 0) {
      return getOrderedParticipantIds.call(this, tx);
    }
    const ids = new Set(tx.participants.keys());
    for (const partitionId of tx.readOnlyParticipants.keys()) ids.add(partitionId);
    return Array.from(ids).sort();
  }

  getOrderedParticipantDetails(tx) {
    if (!(tx?.readOnlyParticipants instanceof Map) || tx.readOnlyParticipants.size === 0) {
      return getOrderedParticipantDetails.call(this, tx);
    }
    const details = new Map();
    for (const [partitionId, p] of tx.participants.entries()) details.set(partitionId, {...p});
    for (const [partitionId, p] of tx.readOnlyParticipants.entries()) {
      if (!details.has(partitionId)) details.set(partitionId, {...p});
    }
    return Array.from(details.values())
      .sort((left, right) => left.partitionId.localeCompare(right.partitionId));
  }
}

// The recovery and decision protocol owners act on the coordinator itself.
const {
  persistTransactionRecord: _persistTransactionRecord,
  persistParticipants: _persistParticipants,
  persistParticipantRecord: _persistParticipantRecord,
  ...remainingRecordMethods
} = distributedTransactionRecordMethods;
Object.assign(DistributedTransactionCoordinator.prototype,
  remainingRecordMethods,
  distributedTransactionRecoveryMethods,
  distributedTransactionParticipantSetMethods,
  distributedTransactionStatementMethods,
  distributedTransactionDecisionProtocolMethods,
  distributedTransactionTelemetryReadMethods);

export {
  DistributedTransactionCoordinator,
  TRANSACTION_STATUS,
  WRITE_OPERATION_STATUS,
};
