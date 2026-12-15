/** Exact admitted participants in the existing sql_transactions owner row.
 * Append-only while OPEN; the same exact-text CAS closes it before decisions.
 * NULL is unknown legacy authority, never an empty set. */
import {PARTICIPANT_SET_STATE} from '../../constants/index.js';
import {
  QUERY_ERROR_CODE,
  QUERY_ERROR_MSG,
} from '../query-constants.js';
import {
  isNonRetryableTopologyParticipantFailure,
} from '../sql-query-engine-participant-wire.js';
import {
  QUERY_PARTITION_DELIVERY_PRE_SUBMISSION_ROUTE_UNAVAILABLE,
} from '../query-execution-budget.js';
import {
  isTransactionIdCollision,
  participantIdOf,
  participantIdentityOf,
} from './distributed-transaction-identity.js';
import {buildFrozenTransactionDecision} from './distributed-transaction-commit-mode.js';
import {COMMIT_POINT_REACHED_FIELD} from './distributed-transaction-commit-point.js';
import {endTransaction} from './distributed-transaction-decision-protocol.js';
import {
  PARTICIPANT_ANSWER_DISPOSITION,
  PARTICIPANT_ANSWER_DISPOSITION_FIELD,
  PARTICIPANT_ENLISTMENT_MODE,
  PARTICIPANT_STATUS,
  TRANSACTION_ID_COLLISION_CODE,
  TRANSACTION_STATUS,
} from './distributed-transaction-coordinator-constants.js';
import {
  handTransactionStatusWritePurpose,
  noteMetadataMutation,
  noteMetadataPersistElapsed,
  noteSkippedParticipantSetMutation,
  noteTransactionSubPhase,
} from './distributed-transaction-telemetry.js';
import {
  TRANSACTION_METADATA_PERSIST_PURPOSE,
  TRANSACTION_SUB_PHASE,
} from '../../diagnostics/transaction-telemetry-collection.js';
import {readTelemetryClockMs} from '../../diagnostics/telemetry-histogram.js';

import {participantSetTextOf, readParticipantSet} from
  './distributed-transaction-participant-manifest.js';

const SETTLED_STATUS_REJECTED = 'rejected';

function isAdvancedRecoveryReadbackError(error) {
  const code = error?.code ?? error?.errorCode;
  return code === QUERY_ERROR_CODE.TRANSACTION_RECOVERY_INCOMPLETE &&
    Boolean(error?.advancedTransactionRow);
}

function errorCodeOf(error) {
  if (isTransactionIdCollision(error)) {
    return TRANSACTION_ID_COLLISION_CODE;
  }
  if (error?.code) {
    return error.code;
  }
  if (error?.errorCode) {
    return error.errorCode;
  }
  return QUERY_ERROR_CODE.TRANSACTION_STATE_PERSIST_FAILED;
}

function registrationFailureOf(error) {
  const errorMessage = error?.message;
  return {
    success: false,
    error: errorMessage ? errorMessage : QUERY_ERROR_MSG.TRANSACTION_STATE_PERSIST_FAILED,
    errorCode: errorCodeOf(error),
  };
}

function handoffAdvancedTransactionReadback(coordinator, transactionId, advancedRow) {
  if (coordinator.retainAdvancedTransactionReadback === null) return;
  try {
    coordinator.retainAdvancedTransactionReadback(advancedRow);
  } catch (recoveryError) {
    coordinator.logger?.warn?.(QUERY_ERROR_MSG.TRANSACTION_RECOVERY_INCOMPLETE,
      {transactionId, error: recoveryError?.message});
  }
}

async function abortFailedDeferredRegistration(coordinator, tx, error) {
  await coordinator.releaseReadOnlyParticipants(tx).catch(() => {});
  if (isAdvancedRecoveryReadbackError(error)) {
    tx.status = TRANSACTION_STATUS.FAILED;
    tx.updatedAt = coordinator.now();
    endTransaction(coordinator, tx, {recordEnded: false});
    handoffAdvancedTransactionReadback(coordinator, tx.transactionId, error.advancedTransactionRow);
    return;
  }
  tx.status = TRANSACTION_STATUS.ROLLED_BACK;
  tx.updatedAt = coordinator.now();
  tx[COMMIT_POINT_REACHED_FIELD] = false;
  endTransaction(coordinator, tx);
}

async function persistDeferredTransactionRegistration(coordinator, tx) {
  handTransactionStatusWritePurpose(tx, TRANSACTION_METADATA_PERSIST_PURPOSE.REGISTRATION);
  try {
    await coordinator.workflowCoordinator.persistWorkflowState(tx.workflowId);
    return {success: true};
  } catch (error) {
    await abortFailedDeferredRegistration(coordinator, tx, error);
    return registrationFailureOf(error);
  }
}

async function settleAllOrThrow(promises) {
  const settled = await Promise.allSettled(promises);
  const rejected = settled.find(
    (entry) => entry.status === SETTLED_STATUS_REJECTED,
  );
  if (rejected) {
    throw rejected.reason;
  }
  return settled.map((entry) => entry.value);
}

function incompleteParticipantSet() {
  const error = new Error(QUERY_ERROR_MSG.TRANSACTION_RECOVERY_INCOMPLETE);
  error.errorCode = QUERY_ERROR_CODE.TRANSACTION_RECOVERY_INCOMPLETE;
  return error;
}

function readOnlyParticipantsOf(tx) {
  if (!(tx.readOnlyParticipants instanceof Map)) {
    tx.readOnlyParticipants = new Map();
  }
  return tx.readOnlyParticipants;
}

function normalizeObservedPartitionVersion(partitionVersion) {
  if (partitionVersion === null || partitionVersion === undefined) {
    return null;
  }
  const numeric = Number(partitionVersion);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}

function observedTableEpochsOf(tx) {
  if (!(tx.observedTableEpochs instanceof Map)) {
    tx.observedTableEpochs = new Map();
  }
  return tx.observedTableEpochs;
}

function recordObservedTableEpoch(tx, tableName, partitionVersion) {
  const normalized = normalizeObservedPartitionVersion(partitionVersion);
  if (!tx || typeof tableName !== 'string' || tableName.length === 0 ||
      normalized === null) {
    return null;
  }
  observedTableEpochsOf(tx).set(tableName, normalized);
  return normalized;
}

function validateObservedTableEpoch(tx, tableName, partitionVersion) {
  const observedVersion = normalizeObservedPartitionVersion(partitionVersion);
  if (!tx || typeof tableName !== 'string' || tableName.length === 0 ||
      observedVersion === null) {
    return {ok: true};
  }
  const epochs = tx.observedTableEpochs instanceof Map ? tx.observedTableEpochs : null;
  const expectedVersion = epochs?.has(tableName) ? epochs.get(tableName) : null;
  if (expectedVersion !== null && expectedVersion !== observedVersion) {
    return {ok: false, expectedVersion, observedVersion};
  }
  return {ok: true};
}

function buildStaleObservedTableEpochFailure(tableName, epochCheck) {
  return {
    success: false,
    errorCode: QUERY_ERROR_CODE.STALE_PARTITION_EPOCH,
    error: `Table ${tableName} partition epoch changed mid-transaction ` +
      `(${epochCheck.expectedVersion} -> ${epochCheck.observedVersion})`,
    tableName,
    expectedPartitionVersion: epochCheck.expectedVersion,
    observedPartitionVersion: epochCheck.observedVersion,
  };
}

function validateObservedTableEpochs(tx, entries) {
  if (!tx || !Array.isArray(entries) || entries.length === 0) {
    return null;
  }
  for (const [tableName, partitionVersion] of entries) {
    const check = validateObservedTableEpoch(tx, tableName, partitionVersion);
    if (!check.ok) {
      return buildStaleObservedTableEpochFailure(tableName, check);
    }
  }
  return null;
}

function recordObservedTableEpochs(tx, entries) {
  if (!tx || !Array.isArray(entries)) {
    return;
  }
  for (const [tableName, partitionVersion] of entries) {
    recordObservedTableEpoch(tx, tableName, partitionVersion);
  }
}

function isProvenPreSubmissionBeginFailure(error) {
  return Boolean(
    error &&
    error.deliveryDisposition ===
      QUERY_PARTITION_DELIVERY_PRE_SUBMISSION_ROUTE_UNAVAILABLE,
  );
}

function isSafeToRemoveFailedVolatileParticipant(participant, error) {
  if (!participant || participant.status !== PARTICIPANT_STATUS.FAILED) {
    return false;
  }
  if (isNonRetryableTopologyParticipantFailure(error)) {
    return true;
  }
  return participant.beginDeliveryMayHaveReached !== true &&
    isProvenPreSubmissionBeginFailure(error);
}

function isDeferredParticipantBeginFailure(error) {
  if (isNonRetryableTopologyParticipantFailure(error)) {
    return false;
  }
  return Boolean(
    error &&
    (error[PARTICIPANT_ANSWER_DISPOSITION_FIELD] ===
      PARTICIPANT_ANSWER_DISPOSITION.DEFER ||
      error.deferRetry === true),
  );
}

function buildBeginRequestIdentity(tx, partitionId, options = null) {
  const identity = participantIdentityOf(tx, partitionId);
  const hasExtra = Boolean(
    options && (
      options.timeoutMs !== undefined ||
      options.timeoutBudget ||
      options.cancellationToken ||
      options.failFastOnEmptyNoHandlerRoute === true
    ),
  );
  if (!hasExtra) {
    return identity;
  }
  return {
    ...identity,
    ...(options.timeoutMs !== undefined ? {timeoutMs: options.timeoutMs} : {}),
    ...(options.timeoutBudget ? {timeoutBudget: options.timeoutBudget} : {}),
    ...(options.cancellationToken ? {cancellationToken: options.cancellationToken} : {}),
    ...(options.failFastOnEmptyNoHandlerRoute === true ?
      {failFastOnEmptyNoHandlerRoute: true} : {}),
  };
}

function recordBeginReached(participant) {
  if (participant) {
    participant.beginDeliveryMayHaveReached = true;
    participant.beginPreSubmissionUnreached = false;
  }
}

function recordBeginFailureReach(participant, error) {
  if (participant && !isProvenPreSubmissionBeginFailure(error)) {
    recordBeginReached(participant);
  }
}

async function beginParticipantWithDeferRetry(
  coordinator,
  tx,
  sessionId,
  partitionId,
  options = null,
  participant = null,
) {
  if (participant) {
    participant.beginPreSubmissionUnreached = false;
  }
  const invokeBegin = () => coordinator.beginParticipant(
    sessionId,
    partitionId,
    buildBeginRequestIdentity(tx, partitionId, options),
  );
  try {
    const answer = await invokeBegin();
    recordBeginReached(participant);
    return answer;
  } catch (error) {
    recordBeginFailureReach(participant, error);
    if (!isDeferredParticipantBeginFailure(error)) {
      throw error;
    }
    const invokeRetryBegin = participant ? async () => {
      try {
        const answer = await invokeBegin();
        recordBeginReached(participant);
        return answer;
      } catch (retryError) {
        recordBeginFailureReach(participant, retryError);
        throw retryError;
      }
    } : invokeBegin;
    return coordinator.executeParticipantOperationWithRetry(
      tx,
      PARTICIPANT_STATUS.ACTIVE,
      partitionId,
      invokeRetryBegin,
    );
  }
}

async function enlistReadOnlyParticipants(coordinator, tx, sessionId, requested, options = {}) {
  const readOnlyMap = readOnlyParticipantsOf(tx);
  const volatileTargets = requested.filter(
    (partitionId) => !tx.participants.has(partitionId),
  );
  const now = coordinator.now();
  const newlyAddedKeys = new Set();
  for (const partitionId of volatileTargets) {
    if (!readOnlyMap.has(partitionId)) {
      newlyAddedKeys.add(partitionId);
      readOnlyMap.set(partitionId, {
        workflowId: tx.workflowId,
        transactionId: tx.transactionId,
        participantId: participantIdOf(tx.transactionId, partitionId),
        participantKey: partitionId,
        partitionId,
        status: PARTICIPANT_STATUS.FAILED,
        readOnly: true,
        beginDeliveryMayHaveReached: false,
        beginPreSubmissionUnreached: false,
        inFlightImplicitBegin: null,
        createdAt: now,
        updatedAt: now,
      });
    }
  }
  const newlyEnlisted = volatileTargets.filter(
    (partitionId) => readOnlyMap.get(partitionId)?.status !== PARTICIPANT_STATUS.ACTIVE,
  );
  if (options?.deferBeginToStatement === true) {
    tx.updatedAt = coordinator.now();
    return {
      success: true,
      participants: coordinator.getOrderedParticipantIds(tx),
      newlyEnlisted,
    };
  }
  const errorsByPartition = new Map();
  try {
    await settleAllOrThrow(newlyEnlisted.map(async (partitionId) => {
      const participant = readOnlyMap.get(partitionId);
      try {
        await beginParticipantWithDeferRetry(
          coordinator, tx, sessionId, partitionId, options, participant,
        );
      } catch (error) {
        errorsByPartition.set(partitionId, error);
        throw error;
      }
      if (participant) {
        participant.status = PARTICIPANT_STATUS.ACTIVE;
        participant.updatedAt = coordinator.now();
      }
    }));
  } catch (error) {
    for (const partitionId of newlyAddedKeys) {
      const participant = readOnlyMap.get(partitionId);
      const partitionError = errorsByPartition.get(partitionId);
      if (isSafeToRemoveFailedVolatileParticipant(participant, partitionError)) {
        readOnlyMap.delete(partitionId);
      }
    }
    throw error;
  }
  tx.updatedAt = coordinator.now();
  return {success: true, participants: coordinator.getOrderedParticipantIds(tx),
    newlyEnlisted};
}

function collectPromotedActiveParticipants(tx, requested) {
  if (!(tx.readOnlyParticipants instanceof Map)) return [];
  const promoted = [];
  for (const partitionId of requested) {
    const volatileParticipant = tx.readOnlyParticipants.get(partitionId);
    if (!volatileParticipant) continue;
    tx.readOnlyParticipants.delete(partitionId);
    const participant = tx.participants.get(partitionId);
    if (participant && volatileParticipant.inFlightImplicitBegin) {
      participant.inFlightImplicitBegin = volatileParticipant.inFlightImplicitBegin;
    }
    if (participant && volatileParticipant.beginDeliveryMayHaveReached === true) {
      participant.beginDeliveryMayHaveReached = true;
      participant.beginPreSubmissionUnreached = false;
    }
    if (
      participant &&
      volatileParticipant.status === PARTICIPANT_STATUS.ACTIVE
    ) {
      participant.status = PARTICIPANT_STATUS.ACTIVE;
      participant.beginDeliveryMayHaveReached = true;
      participant.beginPreSubmissionUnreached = false;
      promoted.push(participant);
    }
  }
  return promoted;
}

function markParticipantsBegun(participants, now) {
  for (const participant of participants) {
    participant.status = PARTICIPANT_STATUS.ACTIVE;
    participant.beginDeliveryMayHaveReached = true;
    participant.beginPreSubmissionUnreached = false;
    participant.lastError = null;
    participant.updatedAt = now;
  }
}

function shouldPersistParticipantSetBeforePrepare(tx, options) {
  if (options?.durableBeforePrepare === true) {
    tx.hasDurablePrePrepareObligation = true;
    return true;
  }
  return tx.hasDurablePrePrepareObligation === true;
}

function registerAdmittedParticipantEntries(tx, pairs, now) {
  for (const [participantId, partitionId] of pairs) {
    if (!tx.participants.has(partitionId)) {
      tx.participants.set(partitionId, {
        workflowId: tx.workflowId,
        transactionId: tx.transactionId,
        participantId,
        participantKey: partitionId,
        partitionId,
        status: PARTICIPANT_STATUS.FAILED,
        beginDeliveryMayHaveReached: false,
        beginPreSubmissionUnreached: false,
        inFlightImplicitBegin: null,
        createdAt: now,
        updatedAt: now,
      });
    }
  }
}

function shouldAdvanceFrozenSetToPreparing(coordinator, tx, participantCount, options) {
  if (options?.advanceToPreparing === false || tx.recoveryDiscovered === true) {
    return false;
  }
  if (tx.decision || participantCount === 0 || tx.status !== TRANSACTION_STATUS.ACTIVE) {
    return false;
  }
  return !coordinator.isTransactionBudgetExceeded?.(tx);
}

const distributedTransactionParticipantSetMethods = {
  async ensureTransactionDurablyRegistered(tx) {
    if (tx.transactionRowInserted === true) {
      return {success: true};
    }
    if (tx.inFlightDurableRegistrationPromise) {
      return tx.inFlightDurableRegistrationPromise;
    }
    const registrationPromise = persistDeferredTransactionRegistration(this, tx);
    tx.inFlightDurableRegistrationPromise = registrationPromise;
    try {
      return await registrationPromise;
    } finally {
      if (tx.inFlightDurableRegistrationPromise === registrationPromise) {
        tx.inFlightDurableRegistrationPromise = null;
      }
    }
  },

  async persistAdmittedParticipantSet(tx, intended) {
    const purpose = intended?.participantSetState === PARTICIPANT_SET_STATE.FROZEN ?
      TRANSACTION_METADATA_PERSIST_PURPOSE.MANIFEST_FREEZE :
      TRANSACTION_METADATA_PERSIST_PURPOSE.PARTICIPANT_ADMISSION;
    const previousText = tx.persistedParticipantSetText ?? tx.participantSetText;
    const startedAtMs = readTelemetryClockMs();
    try {
      noteMetadataMutation(tx, purpose);
      await this.persistTransactionParticipantSet(
        intended,
        previousText,
      );
      tx.persistedParticipantSetText = intended.participantSetText;
      noteMetadataPersistElapsed(this, tx, purpose, readTelemetryClockMs() - startedAtMs);
    } catch (error) {
      noteMetadataPersistElapsed(this, tx, purpose, readTelemetryClockMs() - startedAtMs);
      // Another admission/freeze or a lost answer may own the row. Keep this
      // exact ID on the existing authoritative recovery path, never old bytes.
      tx.recoveryDiscovered = true;
      this.recoveredTransactionIds.add(tx.transactionId);
      throw error;
    }
  },

  async retainParticipantSet(tx, partitionIds, options = {}) {
    const persistNow = shouldPersistParticipantSetBeforePrepare(tx, options);
    const prior = readParticipantSet(tx.transactionId, tx.participantSetText);
    if (!prior) throw incompleteParticipantSet();
    const text = participantSetTextOf(tx.transactionId,
      [...prior.map((pair) => pair[1]), ...partitionIds]);
    if (text === tx.participantSetText) {
      noteSkippedParticipantSetMutation(tx);
    }
    const persistedPrior = tx.persistedParticipantSetText ?? tx.participantSetText;
    if (persistNow && text !== persistedPrior) {
      await this.persistAdmittedParticipantSet(tx, {...tx, participantSetText: text});
    }
    tx.participantSetText = text;
    if (persistNow) {
      tx.persistedParticipantSetText = text;
    }
    const pairs = readParticipantSet(tx.transactionId, text);
    // Under PO-1, ordinary write participants are admitted in coordinator
    // memory and persisted once when freezeParticipantSet closes the manifest
    // before PREPARE. Participants that acquire a durable pre-PREPARE
    // obligation (Condition C2: locking-read reservation) persist before
    // acquiring that obligation.
    registerAdmittedParticipantEntries(tx, pairs, this.now());
  },

  async freezeParticipantSet(tx, options = {}) {
    const freezeStartedAtMs = readTelemetryClockMs();
    const pairs = readParticipantSet(tx.transactionId, tx.participantSetText);
    if (!pairs || pairs.length !== tx.participants.size ||
        pairs.some((pair) => !tx.participants.has(pair[1]))) {
      throw incompleteParticipantSet();
    }
    if (tx.participantSetState === PARTICIPANT_SET_STATE.FROZEN) {
      return;
    }
    const decidedAt = this.now();
    const baseFrozen = buildFrozenTransactionDecision({
      transactionMode: tx.transactionMode,
      participantCount: pairs.length,
      decidedAt,
    });
    const frozen = shouldAdvanceFrozenSetToPreparing(this, tx, pairs.length, options) ?
      {...baseFrozen, status: TRANSACTION_STATUS.PREPARING, updatedAt: decidedAt} :
      baseFrozen;
    await this.persistAdmittedParticipantSet(tx, {...tx, ...frozen});
    Object.assign(tx, frozen);
    noteTransactionSubPhase(this, tx, TRANSACTION_SUB_PHASE.FREEZE, freezeStartedAtMs);
  },

  async enlistParticipantsOwned(
    sessionId,
    partitionIds,
    enlistmentMode = PARTICIPANT_ENLISTMENT_MODE.AUTHORITATIVE,
    options = {},
  ) {
    const tx = this.transactionsBySession.get(sessionId);
    if (!tx) {
      return {success: false, error: QUERY_ERROR_MSG.NO_ACTIVE_TRANSACTION,
        errorCode: QUERY_ERROR_CODE.NO_TRANSACTION};
    }
    const held = this.recoveryObligationStageRefusal(tx, null);
    if (held) return held;
    if (tx.participantSetState !== PARTICIPANT_SET_STATE.OPEN) {
      return {success: false, error: QUERY_ERROR_MSG.TRANSACTION_PARTICIPANTS_FROZEN,
        errorCode: QUERY_ERROR_CODE.TRANSACTION_PARTICIPANTS_FROZEN};
    }
    const requested = Array.from(new Set(partitionIds || []));
    if (enlistmentMode === PARTICIPANT_ENLISTMENT_MODE.VOLATILE_READ) {
      return enlistReadOnlyParticipants(this, tx, sessionId, requested, options);
    }
    const registered = await this.ensureTransactionDurablyRegistered(tx);
    if (registered.success !== true) {
      return registered;
    }
    await this.retainParticipantSet(tx, requested, options);
    const begun = collectPromotedActiveParticipants(tx, requested);
    const newlyEnlisted = requested.filter((partitionId) =>
      tx.participants.get(partitionId)?.status !== PARTICIPANT_STATUS.ACTIVE);
    if (options?.deferBeginToStatement === true) {
      markParticipantsBegun(begun, this.now());
      tx.updatedAt = this.now();
      return {
        success: true,
        participants: this.getOrderedParticipantIds(tx),
        newlyEnlisted,
      };
    }
    await settleAllOrThrow(newlyEnlisted.map(async (partitionId) => {
      const participant = tx.participants.get(partitionId);
      try {
        await beginParticipantWithDeferRetry(
          this,
          tx,
          sessionId,
          partitionId,
          options,
          participant,
        );
      } catch (error) {
        if (participant?.status === PARTICIPANT_STATUS.FAILED &&
            participant.beginDeliveryMayHaveReached !== true &&
            isProvenPreSubmissionBeginFailure(error)) {
          participant.beginPreSubmissionUnreached = true;
        }
        throw error;
      }
      begun.push(participant);
    }));
    // The begin gate: a participant begun in this transaction is never
    // begun again (a second BEGIN after its leader lost the session would
    // open an empty one and drop the writes staged before). The durable
    // manifest above is the admitted set; no participant row is written
    // before a participant stage.
    markParticipantsBegun(begun, this.now());
    tx.updatedAt = this.now();
    return {
      success: true,
      participants: this.getOrderedParticipantIds(tx),
      newlyEnlisted,
    };
  },
};

export {
  distributedTransactionParticipantSetMethods,
  incompleteParticipantSet,
  isProvenPreSubmissionBeginFailure,
  isSafeToRemoveFailedVolatileParticipant,
  participantSetTextOf,
  readParticipantSet,
  recordObservedTableEpochs,
  validateObservedTableEpochs,
};
