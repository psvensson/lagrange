// The committed-entry CDC hook and the committed CDC_DELIVERED application
// (TX1 design revision 10, section 8.3; receipt 8). Two things
// run here, both inside the application transaction of a committed entry
// (raft-rs-application-transaction-owner.js), on every replica alike:
//
// - recordCommittedOperationCdc: the CDC events of a committed participant
//   decision's data effects are built as of this commit, by the CDC
//   generator over the rows the operations just wrote, and recorded as owed
//   obligations in the ledger (partition-cdc-obligation-ledger.js) in the
//   SAME transaction as the rows, the per-operation outcomes, the row's move
//   to COMMITTED and the applied index. Nothing is emitted here: after the
//   commit the leader's CDC delivery owner drives the owed obligations. This
//   replaces the after-commit emission a crash could lose (design 8.3,
//   "Today").
// - applyCdcAcknowledgementCommand: a committed CDC_DELIVERED marks the owed
//   events it names delivered, idempotently, then reclaims the delivered
//   prefix into the ledger's compact progress (decision D1). Below that
//   prefix exact identity evidence is compacted, so a new exact-event ACK
//   refuses typed; the delivery lane separately reconciles its already-known
//   pending obligations against committed progress. An unknown retained
//   position or mismatched digest also refuses the whole command without a
//   write. The command moves
//   neither g nor any outcome row.
//
// It also composes the acknowledgement proposer for the delivery lane (see
// partition-cdc-obligation-delivery.js): a CDC_DELIVERED is proposed under
// its deterministic entryId through the write commit owner, exactly as a
// participant command is, and never parked by a reservation.

import {
  PARTITION_COMMITTED_COMMAND_OUTCOME as OUTCOME,
  PARTITION_SERVICE_EVENT,
  PARTITION_SERVICE_OPERATION as OPERATION,
} from './partition-service-constants.js';
import {
  partitionWriteLeadershipRefusalOf,
  startPartitionRaftWriteCommit,
} from './partition-service-raft-write-commit.js';
import {PARTITION_SPLIT_MIRROR_ORIGIN} from './partition-constants.js';
import {operationOutcomeKeyOf} from './partition-participant-transaction-bytes.js';
import {
  PARTITION_CDC_EVENT_BUILD_STATE,
  PARTITION_CDC_EVENT_SKIP_REASON,
  hasValidPartitionCdcRowPayload,
} from './partition-cdc-generator.js';
import {
  PARTITION_CDC_COMMAND_TYPES,
  PARTITION_CDC_OBLIGATION_FAILURE_CODE as CODE,
  PARTITION_CDC_OBLIGATION_LOG_MSG as LOG_MSG,
  PARTITION_CDC_OBLIGATION_MESSAGE as MESSAGE,
  PARTITION_CDC_OBLIGATION_REASON as REASON,
  PARTITION_CDC_OBLIGATION_STANDING as STANDING,
} from './partition-cdc-obligation-constants.js';
import {
  acknowledgedGroupsOf,
  cdcObligationEventKeyDigest,
  commitOwedEntryByteTallies,
  ensureCdcObligationLedger,
  insertCdcObligation,
  markCdcObligationDelivered,
  readCdcObligationProgress,
  readCdcObligationStanding,
  reclaimDeliveredCdcObligations,
  rollbackOwedEntryByteTallies,
} from './partition-cdc-obligation-ledger.js';
import {registerCdcAcknowledgementProposer} from
  './partition-cdc-obligation-delivery.js';
import {eventCdcSourceScope} from '../cdc/cdc-source-scope-evidence.js';
import {CDC_PIPELINE_METRIC} from '../constants/cdc-lifecycle-constants.js';
import {isTableCdcObligationRecorded} from '../cache/cdc-table-policy.js';
import {applyCommittedPartitionCdcEventToCache} from
  '../control-plane/control-plane-system-table-gateway-cache-reconciliation.js';

const FAILED_LOCAL_COMMITTED_CDC_APPLY =
  'Failed local committed CDC apply';

function resolveServiceWritableCache(service) {
  return service?.cdcIntegrationService?.cacheMutationTarget ||
    service?.systemTableCache ||
    null;
}

function applySingleCommittedEventToCache(service, writableCache, event, timestamp) {
  if (!event?.cdcEvent) {
    return;
  }
  try {
    applyCommittedPartitionCdcEventToCache(
      writableCache,
      {
        ...event.cdcEvent,
        sourceLogIndex: event.logIndex,
        sourceOrdinal: event.ordinal,
        eventKey: event.eventKey,
        entryId: event.entryId,
      },
      timestamp,
    );
  } catch (err) {
    service?.logger?.debug?.(FAILED_LOCAL_COMMITTED_CDC_APPLY, {
      error: err?.message,
    });
  }
}

function applyCommittedEventsToPartitionState(service, events) {
  const writableCache = resolveServiceWritableCache(service);
  if (!writableCache) {
    return;
  }
  const timestamp = service?.timeSource?.now?.() ?? Date.now();
  for (const event of events) {
    applySingleCommittedEventToCache(service, writableCache, event, timestamp);
  }
}

/**
 * @param {*} type - A command's type.
 * @return {boolean} Whether it is this owner's committed command.
 */
function isCdcCommandType(type) {
  return PARTITION_CDC_COMMAND_TYPES.includes(type);
}

// --- the committed-entry CDC hook ---

// Whether a committed write on this partition owes a CDC obligation at all:
// the policy owner's recording rule over the table the partition holds
// (owner decision D2). It is a pure function of code and the partition's
// table identity, so every replica records the same rows at the same entry;
// no event is built and no row is read for a table that owes nothing.
function partitionOwesCdc(service) {
  return isTableCdcObligationRecorded(service.tableName);
}

function partitionHasTransientCdcSubscribers(service) {
  return !partitionOwesCdc(service) && !service.isShutdown &&
    (service.cdcSubscribers?.size ?? 0) > 0;
}

// The write entry the CDC generator reads one applied operation as: the
// operation's statement and params, the decision's stamp (its HLC is the
// event's timestamp, part of the command bytes) and the operation's result.
function operationEntryOf(command, operation, result) {
  return {
    type: OPERATION.QUERY,
    sql: operation.sql,
    params: operation.params,
    entryId: operation.entryId,
    sessionId: command.sessionId,
    timestamp: command.timestamp,
    proposedBy: command.proposedBy,
    proposedAt: command.proposedAt,
    changes: result?.changes,
    ...(Array.isArray(result?.affectedRows) ? {affectedRows: result.affectedRows} : {}),
  };
}

function builtEventsOf(built) {
  if (Array.isArray(built?.cdcEvents) && built.cdcEvents.length > 0) {
    return built.cdcEvents;
  }
  return built?.cdcEvent ? [built.cdcEvent] : [];
}

function assertBuiltCdcObligationValid(service, built) {
  if (built.state === PARTITION_CDC_EVENT_BUILD_STATE.SKIPPED) {
    if (built.reasonCode === PARTITION_CDC_EVENT_SKIP_REASON.INCOMPLETE_ROW_PAYLOAD) {
      throw new Error(
        `Committed CDC obligation for table ${service.tableName} is missing required row payload identity`,
      );
    }
    return false;
  }
  if (built.state !== PARTITION_CDC_EVENT_BUILD_STATE.BUILT) {
    return false;
  }
  const events = builtEventsOf(built);
  if (events.length === 0 || events.some((event) =>
    !hasValidPartitionCdcRowPayload(event?.tableName, event?.data))) {
    throw new Error(
      `Committed CDC obligation for table ${service.tableName} is missing required row payload identity`,
    );
  }
  return true;
}

function obligationEventRowOf({eventKey, logIndex, term, ordinal, entryId, cdcEvent, sourceScope}) {
  return Object.freeze({
    eventKey,
    logIndex,
    term,
    ordinal,
    entryId,
    cdcEvent,
    eventJson: JSON.stringify({
      ...cdcEvent,
      ...(sourceScope === null ? {} : {sourceScope}),
    }),
  });
}

function flattenCapturedObligationEvents(events) {
  if (!Array.isArray(events) || events.length === 0) {
    return [];
  }
  if (!events.some((event) => Array.isArray(event?.additionalEvents) &&
      event.additionalEvents.length > 0)) {
    return events;
  }
  const flattened = [];
  let minNextOrdinal = 0;
  for (const event of events) {
    const {additionalEvents, ...primary} = event;
    const primaryOrdinal = Number.isInteger(primary.ordinal) ?
      Math.max(primary.ordinal, minNextOrdinal) :
      minNextOrdinal;
    flattened.push(primaryOrdinal === primary.ordinal ?
      Object.freeze(primary) :
      Object.freeze({...primary, ordinal: primaryOrdinal}));
    minNextOrdinal = primaryOrdinal + 1;
    if (Array.isArray(additionalEvents)) {
      for (const extra of additionalEvents) {
        const extraOrdinal = Number.isInteger(extra.ordinal) ?
          Math.max(extra.ordinal, minNextOrdinal) :
          minNextOrdinal;
        flattened.push(extraOrdinal === extra.ordinal ?
          extra :
          Object.freeze({...extra, ordinal: extraOrdinal}));
        minNextOrdinal = extraOrdinal + 1;
      }
    }
  }
  return flattened;
}

/**
 * Capture one operation before a later operation can replace its row version.
 * This is synchronous application work; no subscriber or after-commit effect
 * is scheduled until all operations and their application transaction succeed.
 * @param {Object} service - The partition.
 * @param {Object} committed - The exact committed decision.
 * @param {Object} applied - {operation, result, ordinal}.
 * @return {Object|null} Immutable owed row, or no event for a no-op.
 */
function captureCommittedOperationCdc(service, committed, {operation, result, ordinal}) {
  if (!partitionOwesCdc(service)) {
    if (!partitionHasTransientCdcSubscribers(service)) return null;
    return Object.freeze({
      transientEntry: {
        ...operationEntryOf(committed.command, operation, result),
        logIndex: committed.index,
        term: committed.term,
      },
    });
  }
  const {command, index, term} = committed;
  const built = service.syncCDCGeneratorDependencies().buildEvents(
    operationEntryOf(command, operation, result),
    {suppressNoOpWrite: true, sourceReplica: command.proposedBy});
  if (!assertBuiltCdcObligationValid(service, built)) {
    return null;
  }
  const sourceScope = eventCdcSourceScope(service);
  const baseEventKey = operationOutcomeKeyOf(command.participantId, ordinal);
  const events = builtEventsOf(built);
  const primary = obligationEventRowOf({
    eventKey: baseEventKey,
    logIndex: index,
    term,
    ordinal,
    entryId: command.entryId,
    cdcEvent: events[0],
    sourceScope,
  });
  if (events.length === 1) {
    return primary;
  }
  const additionalEvents = Object.freeze(events.slice(1).map((cdcEvent, idx) =>
    obligationEventRowOf({
      eventKey: `${baseEventKey}:${idx + 1}`,
      logIndex: index,
      term,
      ordinal: ordinal + idx + 1,
      entryId: command.entryId,
      cdcEvent,
      sourceScope,
    })));
  return Object.freeze({...primary, additionalEvents});
}

/**
 * Record an ordinary statement's notification at its own committed position.
 * Physical snapshot rows transfer state and are not new logical mutations.
 * @param {Object} service - The partition.
 * @param {Object} committed - {command, index, term, afterCommit}.
 * @param {Object} applied - {entryKey, result}.
 * @return {number} Number of notifications retained.
 */
function recordCommittedStatementCdc(service, committed, {entryKey, result}) {
  const {command, index, term} = committed;
  if (command.splitMirrorOrigin === PARTITION_SPLIT_MIRROR_ORIGIN.SNAPSHOT) return 0;
  if (!partitionOwesCdc(service)) {
    if (partitionHasTransientCdcSubscribers(service)) {
      committed.afterCommit(() => {
        if (!service.isShutdown && (service.cdcSubscribers?.size ?? 0) > 0) {
          service.trackPendingCDCEvent(
            service.generateCDCEvent({
              ...command,
              changes: result.changes,
              ...(Array.isArray(result?.affectedRows) ? {affectedRows: result.affectedRows} : {}),
              logIndex: index,
              term,
            }).catch(() => {}));
        }
      });
    }
    return 0;
  }
  const built = service.syncCDCGeneratorDependencies().buildEvents(
    {
      ...command,
      changes: result.changes,
      ...(Array.isArray(result?.affectedRows) ? {affectedRows: result.affectedRows} : {}),
    },
    {suppressNoOpWrite: true, sourceReplica: command.proposedBy});
  if (!assertBuiltCdcObligationValid(service, built)) return 0;
  const sourceScope = eventCdcSourceScope(service);
  const obligationEvents = builtEventsOf(built).map((cdcEvent, ordinal) =>
    obligationEventRowOf({
      eventKey: ordinal === 0 ? entryKey : `${entryKey}:${ordinal}`,
      logIndex: index,
      term,
      ordinal,
      entryId: command.entryId,
      cdcEvent,
      sourceScope,
    }));
  return recordCommittedOperationCdc(service, committed, obligationEvents);
}

/**
 * Retain captured payloads in the same application transaction and schedule
 * their delivery only after it commits. A rolled-back operation batch never
 * calls this function or leaves an observable effect behind.
 * @param {Object} service - The partition.
 * @param {Object} committed - {command, index, afterCommit}.
 * @param {Array<Object>} events - The successfully captured obligation rows.
 * @return {number} Number of obligations recorded.
 */
function recordCommittedOperationCdc(service, committed, events) {
  const {command, index} = committed;
  const resolvedEvents = flattenCapturedObligationEvents(events);
  if (!partitionOwesCdc(service)) {
    if (resolvedEvents.length > 0) {
      committed.afterCommit(() => {
        if (service.isShutdown || (service.cdcSubscribers?.size ?? 0) === 0) {
          return;
        }
        for (const event of resolvedEvents) {
          const entry = event.transientEntry ?? event;
          service.trackPendingCDCEvent(
            service.generateCDCEvent(entry).catch(() => {}));
        }
      });
    }
    return 0;
  }
  const recorded = resolvedEvents.length;
  if (recorded === 0) {
    return recorded;
  }
  ensureCdcObligationLedger(service.db);
  for (const event of resolvedEvents) insertCdcObligation(service.db, event);
  committed.afterCommit(() => {
    applyCommittedEventsToPartitionState(service, resolvedEvents);
    for (let ordinal = 0; ordinal < recorded; ordinal += 1) {
      service.cdcPipelineMetrics.increment(CDC_PIPELINE_METRIC.EVENTS_GENERATED);
    }
    service.logger.debug(LOG_MSG.RECORDED, {
      partitionId: service.partitionId,
      entryId: command.entryId,
      logIndex: index,
      obligations: recorded,
    });
    if (service.isLeader && !service.isShutdown) {
      service.trackPendingCDCEvent(
        service.cdcDelivery.driveCdcObligations(REASON.COMMITTED_ENTRY));
    }
  });
  return recorded;
}

// --- the committed CDC_DELIVERED ---

function answerProposer(service, committed, answer) {
  const {command} = committed;
  committed.afterCommit(() => service.resolveCommittedWrite(command.entryId, {
    partitionId: service.partitionId,
    entryId: command.entryId,
    ...answer,
  }));
}

// Consumed without a write, alike on every replica. Compacted evidence is a
// normal reconciliation boundary; an invalid retained identity is an alarm.
function refuseAcknowledgement(service, committed, failureCode, fields = {}) {
  const diagnostic = {
    partitionId: service.partitionId,
    entryId: committed.command.entryId,
    failureCode,
    ...fields,
  };
  if (failureCode === CODE.IDENTITY_COMPACTED) {
    service.logger.debug(LOG_MSG.ACKNOWLEDGEMENT_IDENTITY_COMPACTED, diagnostic);
  } else {
    service.logger.error(LOG_MSG.ACKNOWLEDGEMENT_ALARM, diagnostic);
  }
  answerProposer(service, committed, {
    success: false,
    error: `${MESSAGE.COMMAND_REFUSED}${MESSAGE.CODE_SEPARATOR}${failureCode}`,
    failureCode,
    ...fields,
  });
  return OUTCOME.RECORDED_ONLY;
}

// Every positional member is judged before any row moves. Exact identity
// requires a retained row at that position with the named fixed-size digest.
// Compacted progress proves delivery of actual obligations, never that this
// supplied identity existed; it requires the delivery owner's reconciliation.
// The UNIQUE position constraint makes resolution deterministic; no caller-sized
// durable ID enters the ACK.
function acknowledgementJudgementOf(service, groups) {
  const owed = [];
  const deliveredEarlier = [];
  for (const group of groups) {
    for (const event of group.events) {
      const {standing, row} = readCdcObligationStanding(service.db,
        {logIndex: group.logIndex, ordinal: event.ordinal});
      if (standing === STANDING.RECLAIMED) {
        return {refusal: {failureCode: CODE.IDENTITY_COMPACTED,
          logIndex: group.logIndex, ordinal: event.ordinal}};
      }
      if (standing === STANDING.UNKNOWN) {
        return {refusal: {failureCode: CODE.UNKNOWN_EVENT, logIndex: group.logIndex,
          ordinal: event.ordinal, positionMatches: 0}};
      }
      if (cdcObligationEventKeyDigest(row.eventKey) !== event.eventKeyDigest) {
        return {refusal: {failureCode: CODE.POSITION_MISMATCH,
          logIndex: group.logIndex, ordinal: event.ordinal}};
      }
      (standing === STANDING.DELIVERED ? deliveredEarlier : owed).push(row.eventKey);
    }
  }
  return {owed, alreadyDelivered: deliveredEarlier};
}

/**
 * Apply one committed CDC_DELIVERED inside its application transaction:
 * every owed event it names is marked delivered at this entry's position;
 * one already delivered and retained is left as it is (a replay is idempotent);
 * then the delivered prefix is reclaimed into compact progress. Compacted
 * identity evidence, another partition, an unknown retained position or a
 * wrong digest refuses the whole command, typed, without a write.
 * @param {Object} service - The partition.
 * @param {Object} committed - {command, index, term, afterCommit,
 *   afterRollback}.
 * @return {string} A PARTITION_COMMITTED_COMMAND_OUTCOME: APPLIED when a
 *   flag moved, REPLAYED when every named event was already delivered,
 *   RECORDED_ONLY when refused.
 */
function applyCdcAcknowledgementCommand(service, committed) {
  const {command, index, term} = committed;
  committed.afterCommit(() => service.emit(
    PARTITION_SERVICE_EVENT.ENTRY_COMMITTED,
    {partitionId: service.partitionId, command}));
  if (command.partitionId !== service.partitionId) {
    return refuseAcknowledgement(service, committed, CODE.IDENTITY_MISMATCH);
  }
  const groups = acknowledgedGroupsOf(command);
  if (groups === null) {
    return refuseAcknowledgement(service, committed, CODE.BYTES_INVALID);
  }
  const judged = acknowledgementJudgementOf(service, groups);
  if (judged.refusal) {
    return refuseAcknowledgement(service, committed,
      judged.refusal.failureCode, judged.refusal);
  }
  committed.afterRollback(() => rollbackOwedEntryByteTallies(service.db));
  for (const eventKey of judged.owed) {
    markCdcObligationDelivered(service.db, eventKey, {index, term});
  }
  const reclaimed = reclaimDeliveredCdcObligations(service.db, {index, term});
  const settled = [...judged.owed, ...judged.alreadyDelivered];
  const progress = readCdcObligationProgress(service.db);
  committed.afterCommit(() => {
    commitOwedEntryByteTallies(service.db);
    service.cdcDelivery.settleAcknowledgedObligations(settled, progress);
    service.logger.debug(LOG_MSG.ACKNOWLEDGEMENT_APPLIED, {
      partitionId: service.partitionId,
      entryId: command.entryId,
      logIndex: index,
      delivered: judged.owed.length,
      alreadyDelivered: judged.alreadyDelivered.length,
      reclaimed,
    });
  });
  answerProposer(service, committed, {
    success: true,
    delivered: judged.owed.length,
    alreadyDelivered: judged.alreadyDelivered.length,
    reclaimed,
    logIndex: index,
    ...(judged.owed.length === 0 ? {idempotent: true} : {}),
  });
  return judged.owed.length === 0 ? OUTCOME.REPLAYED : OUTCOME.APPLIED;
}

// --- the acknowledgement proposer (the delivery lane's) ---

// A CDC_DELIVERED is proposed on the leader, under its deterministic entryId,
// through the write commit owner (a retry of the same batch joins its pending
// answer); a replica that may not propose answers the write kernel's typed
// leadership refusal and proposes nothing.
async function proposeCdcAcknowledgement(service, command) {
  const refusal = partitionWriteLeadershipRefusalOf(service);
  if (refusal !== null) {
    return refusal;
  }
  const pending = service.getPendingCommittedWriteOutcome(command.entryId);
  if (pending !== null) {
    return pending;
  }
  return startPartitionRaftWriteCommit(service, {
    entry: command,
    phaseTimings: null,
    applyStartMs: service.timeSource.now(),
  });
}

registerCdcAcknowledgementProposer(proposeCdcAcknowledgement);

export {
  applyCdcAcknowledgementCommand,
  captureCommittedOperationCdc,
  isCdcCommandType,
  proposeCdcAcknowledgement,
  recordCommittedOperationCdc,
  recordCommittedStatementCdc,
};
