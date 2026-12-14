/**
 * Shared epoch-replan primitives for SQLQueryEngine autocommit writes and
 * SELECT execution across partition splits, merges, and source retirement.
 *
 * Centralizes shared caller deadline budgeting, routing-signature snapshots,
 * authoritative catalog refresh, bounded cancellation-aware backoff, and
 * typed epoch/transition vs pre-submission-route failure classification.
 */
import {createTimeoutBudget, getRemainingBudgetMs} from '../control-plane/timeout-budget.js';
import {isWriteOutcomeUnknown} from '../partition/partition-write-kernel.js';
import {PARTICIPANT_TRANSACTION_FAILURE_CODE} from
  '../partition/partition-participant-transaction-constants.js';
import {PARTITION_MEMBERSHIP_RECOVERY_ERROR} from
  '../partition/partition-membership-recovery-constants.js';
import {
  resolveDeclaredPrimaryKeyColumns,
} from '../partition/partition-boundary-representation.js';
import {COMMIT_POINT_REACHED_FIELD} from './distributed/distributed-transaction-commit-point.js';
import {QUERY_ERROR_CODE} from './query-constants.js';
import {
  QUERY_PARTITION_DELIVERY_PRE_SUBMISSION_ROUTE_UNAVAILABLE,
  isStatementWriteOutcomeUnknown,
} from './query-execution-budget.js';
import {METADATA_AUTHORITY_REFRESH_OUTCOME} from
  './sql-query-engine-metadata-authority-refresh.js';
import {foldSqliteIdentifier} from './sqlite-identifier.js';

const MAX_EPOCH_REPLAN_ATTEMPTS = 8;
const INITIAL_REPLAN_BACKOFF_MS = 50;
const MAX_REPLAN_BACKOFF_MS = 400;
const BACKOFF_GROWTH_BASE = 2;
const OBJECT_TYPE = 'object';
const NUMBER_TYPE = 'number';
const ROUTING_SIGNATURE_PART_SEP = ',';
const ROUTING_SIGNATURE_FIELD_SEP = '|';
const ROUTING_SIGNATURE_TABLE_SEP = ';';
const EMPTY_TEXT = '';

function isObjectRecord(value) {
  return value !== null && typeof value === OBJECT_TYPE;
}

function normalizeQueryOptions(queryOptions) {
  return isObjectRecord(queryOptions) ? queryOptions : {};
}

function isCancellationRequested(cancellationToken) {
  if (!isObjectRecord(cancellationToken)) return false;
  if (cancellationToken.isCancelled?.() === true) return true;
  if (cancellationToken.isCancellationRequested?.() === true) return true;
  return cancellationToken.cancelled === true || cancellationToken.aborted === true;
}

function hasDurableCommittedParticipant(result) {
  return Array.isArray(result?.participantResults) &&
    result.participantResults.some(
      (part) => part?.success === true && Boolean(part?.durableCommitWitness),
    );
}

function hasAnyCommittedParticipantEvidence(result) {
  return result?.committed === true ||
    result?.[COMMIT_POINT_REACHED_FIELD] === true ||
    hasDurableCommittedParticipant(result);
}

function participantEntriesOf(result) {
  if (Array.isArray(result?.participantFailures) && result.participantFailures.length > 0) {
    return result.participantFailures;
  }
  return result?.firstFailedParticipant ? [result.firstFailedParticipant] : [result];
}

function hasExplicitTopologyEpochRefusalCode(entry) {
  if (!isObjectRecord(entry)) return false;
  return entry.errorCode === QUERY_ERROR_CODE.STALE_PARTITION_EPOCH ||
    entry.errorCode === QUERY_ERROR_CODE.PARTITION_EPOCH_EVIDENCE_DEFERRED ||
    entry.errorCode === QUERY_ERROR_CODE.TOPOLOGY_TRANSITION_ACTIVE ||
    entry.failureCode === PARTICIPANT_TRANSACTION_FAILURE_CODE.TOPOLOGY_TRANSITION_ACTIVE ||
    entry.failureCode === PARTICIPANT_TRANSACTION_FAILURE_CODE.REMOVAL_FENCED ||
    entry.failureCode === PARTITION_MEMBERSHIP_RECOVERY_ERROR.RETIRED_MEMBER_FENCED;
}

function hasPreSubmissionRouteUnavailableDisposition(entry) {
  return isObjectRecord(entry) &&
    entry.deliveryDisposition === QUERY_PARTITION_DELIVERY_PRE_SUBMISSION_ROUTE_UNAVAILABLE;
}

function isEvidenceDeferredEntry(entry) {
  return isObjectRecord(entry) &&
    entry.errorCode === QUERY_ERROR_CODE.PARTITION_EPOCH_EVIDENCE_DEFERRED;
}

function isTransitionActiveEntry(entry) {
  return isObjectRecord(entry) &&
    (entry.errorCode === QUERY_ERROR_CODE.TOPOLOGY_TRANSITION_ACTIVE ||
      entry.failureCode === PARTICIPANT_TRANSACTION_FAILURE_CODE.TOPOLOGY_TRANSITION_ACTIVE);
}

function isRoutingMetadataUnavailableEntry(entry) {
  return isObjectRecord(entry) &&
    (entry.errorCode === QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE ||
      entry.code === QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE);
}

function hasUnknownOrCommittedOutcome(failure, entries) {
  if (isStatementWriteOutcomeUnknown(failure) || isWriteOutcomeUnknown(failure) ||
      hasAnyCommittedParticipantEvidence(failure)) {
    return true;
  }
  return entries.some(
    (entry) => entry?.committed === true || isWriteOutcomeUnknown(entry) ||
      entry?.[COMMIT_POINT_REACHED_FIELD] === true,
  );
}

function classifyEpochReplanFailure(failure) {
  if (!isObjectRecord(failure)) {
    return {
      eligible: false,
      explicitEpochCode: false,
      preSubmissionRouteOnly: false,
      routingMetadataUnavailable: false,
      evidenceDeferred: false,
      transitionActive: false,
    };
  }
  const entries = participantEntriesOf(failure);
  if (hasUnknownOrCommittedOutcome(failure, entries)) {
    return {
      eligible: false,
      explicitEpochCode: false,
      preSubmissionRouteOnly: false,
      routingMetadataUnavailable: false,
      evidenceDeferred: false,
      transitionActive: false,
    };
  }
  const all = [failure, ...entries];
  const explicitEpochCode = all.some(hasExplicitTopologyEpochRefusalCode);
  const preSubmissionRoute = all.some(hasPreSubmissionRouteUnavailableDisposition);
  const routingMetadataUnavailable = all.some(isRoutingMetadataUnavailableEntry);
  return {
    eligible: explicitEpochCode || preSubmissionRoute || routingMetadataUnavailable,
    explicitEpochCode,
    preSubmissionRouteOnly: !explicitEpochCode && !routingMetadataUnavailable && preSubmissionRoute,
    routingMetadataUnavailable,
    evidenceDeferred: all.some(isEvidenceDeferredEntry),
    transitionActive: all.some(isTransitionActiveEntry),
  };
}

function collectDeadlineCandidatesMs(opts, startedAtMs, parentRemaining) {
  const candidates = [];
  if (parentRemaining !== null) {
    candidates.push(parentRemaining);
  }
  const rawDeadline = opts.deadlineAtMs ?? opts.deadlineMs;
  if (typeof rawDeadline === NUMBER_TYPE && Number.isFinite(rawDeadline)) {
    candidates.push(Math.max(0, Math.floor(rawDeadline - startedAtMs)));
  }
  const rawTimeout = opts.timeoutMs ?? opts.queryTimeoutMs;
  if (typeof rawTimeout === NUMBER_TYPE && Number.isFinite(rawTimeout) && rawTimeout > 0) {
    candidates.push(Math.floor(rawTimeout));
  }
  return candidates;
}

function readSharedDeadlineBudget(opts, startedAtMs, nowFn) {
  const parentBudget = isObjectRecord(opts.timeoutBudget) ? opts.timeoutBudget : null;
  const parentRemaining = parentBudget ? getRemainingBudgetMs(parentBudget, {now: nowFn}) : null;
  const candidates = collectDeadlineCandidatesMs(opts, startedAtMs, parentRemaining);
  if (candidates.length === 0) return null;
  const effectiveMs = Math.max(0, Math.min(...candidates));
  if (parentBudget !== null && effectiveMs >= parentRemaining) {
    return parentBudget;
  }
  return createTimeoutBudget({
    configuredBudgetMs: effectiveMs,
    startedAtMs,
    now: nowFn,
  });
}

function remainingBudgetMsOf(sharedBudget, nowFn) {
  if (sharedBudget === null) return null;
  const remaining = getRemainingBudgetMs(sharedBudget, {now: nowFn});
  return Number.isFinite(remaining) ? Math.max(0, Math.floor(remaining)) : 0;
}

function buildAttemptQueryOptions(opts, sharedBudget, nowFn) {
  if (sharedBudget === null) return opts;
  const remaining = remainingBudgetMsOf(sharedBudget, nowFn);
  return {
    ...opts,
    timeoutBudget: sharedBudget,
    ...(opts.timeoutMs !== undefined ? {timeoutMs: remaining} : {}),
    ...(opts.queryTimeoutMs !== undefined ? {queryTimeoutMs: remaining} : {}),
  };
}

function tableEpochAndPartitionsSignatureOf(engine, tableName) {
  const tableInfo = engine.getTableInfo(tableName);
  const version = tableInfo ? engine.resolveWriteFencePartitionVersion(tableInfo) : null;
  const routingCols = resolveDeclaredPrimaryKeyColumns(tableInfo)
    .map((col) => foldSqliteIdentifier(col))
    .join(ROUTING_SIGNATURE_PART_SEP);
  const partitions = engine.getTablePartitions(tableName) || [];
  const ids = partitions
    .map((partition) => partition?.partition_id ?? EMPTY_TEXT)
    .sort()
    .join(ROUTING_SIGNATURE_PART_SEP);
  return [version ?? EMPTY_TEXT, routingCols, ids].join(ROUTING_SIGNATURE_FIELD_SEP);
}

function tableRoutingSignatureOf(engine, tableName) {
  const tableInfo = engine.getTableInfo(tableName);
  const transition = tableInfo?.partition_transition_state ?? null;
  return [transition ?? EMPTY_TEXT, tableEpochAndPartitionsSignatureOf(engine, tableName)]
    .join(ROUTING_SIGNATURE_FIELD_SEP);
}

function tablesEpochOrPartitionsSignatureOf(engine, tableNames) {
  return tableNames
    .map((tableName) => `${tableName}=${tableEpochAndPartitionsSignatureOf(engine, tableName)}`)
    .join(ROUTING_SIGNATURE_TABLE_SEP);
}

function tablesRoutingSignatureOf(engine, tableNames) {
  return tableNames
    .map((tableName) => `${tableName}=${tableRoutingSignatureOf(engine, tableName)}`)
    .join(ROUTING_SIGNATURE_TABLE_SEP);
}

function hasAnyActiveTopologyTransition(engine, tableNames) {
  return tableNames.some((tableName) => {
    const state = engine.getTableInfo?.(tableName)?.partition_transition_state;
    return typeof state === 'string' && state.length > 0;
  });
}

function canReplanAttempt(
  attempt, opts, sharedBudget, nowFn, maxAttempts = MAX_EPOCH_REPLAN_ATTEMPTS,
) {
  if (attempt >= maxAttempts) return false;
  if (isCancellationRequested(opts.cancellationToken)) return false;
  const remaining = remainingBudgetMsOf(sharedBudget, nowFn);
  return remaining === null || remaining > 0;
}

function computeReplanBackoffDelayMs(attempt, sharedBudget, nowFn) {
  const rawDelay = Math.min(
    MAX_REPLAN_BACKOFF_MS,
    INITIAL_REPLAN_BACKOFF_MS * (BACKOFF_GROWTH_BASE ** (attempt - 1)),
  );
  const remaining = remainingBudgetMsOf(sharedBudget, nowFn);
  return remaining === null ? rawDelay : Math.min(rawDelay, remaining);
}

function sleepWithCancellation(delayMs, timeSource, cancellationToken) {
  if (isCancellationRequested(cancellationToken)) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    let unsubscribe = null;
    const finish = (completed) => {
      if (settled) return;
      settled = true;
      unsubscribe?.();
      resolve(completed);
    };
    const timer = timeSource ?
      timeSource.setTimeout(() => finish(true), delayMs) :
      setTimeout(() => finish(true), delayMs);
    unsubscribe = cancellationToken?.onCancel?.(() => {
      if (timeSource) {
        timeSource.clearTimeout(timer);
      } else {
        clearTimeout(timer);
      }
      finish(false);
    }) ?? null;
  });
}

async function refreshAuthoritativeTableMetadataOutcome(engine, tableName, attemptOpts) {
  const result = await engine.refreshTableRoutingMetadataFromAuthority(tableName, attemptOpts);
  return result?.outcome ? result.outcome : METADATA_AUTHORITY_REFRESH_OUTCOME.FOUND;
}

async function refreshAuthoritativeTableMetadata(engine, tableName, attemptOpts) {
  const outcome = await refreshAuthoritativeTableMetadataOutcome(engine, tableName, attemptOpts);
  return outcome !== METADATA_AUTHORITY_REFRESH_OUTCOME.ABSENT;
}

async function refreshAllAuthoritativeTablesOutcome(engine, tableNames, attemptOpts) {
  const outcomes = await Promise.all(
    tableNames.map((tableName) =>
      refreshAuthoritativeTableMetadataOutcome(engine, tableName, attemptOpts),
    ),
  );
  return {
    allFound: outcomes.every((outcome) => outcome === METADATA_AUTHORITY_REFRESH_OUTCOME.FOUND),
    anyAbsent: outcomes.some((outcome) => outcome === METADATA_AUTHORITY_REFRESH_OUTCOME.ABSENT),
  };
}

async function refreshAllAuthoritativeTables(engine, tableNames, attemptOpts) {
  const summary = await refreshAllAuthoritativeTablesOutcome(engine, tableNames, attemptOpts);
  return !summary.anyAbsent;
}

export {
  buildAttemptQueryOptions,
  canReplanAttempt,
  classifyEpochReplanFailure,
  computeReplanBackoffDelayMs,
  hasAnyActiveTopologyTransition,
  isCancellationRequested,
  normalizeQueryOptions,
  readSharedDeadlineBudget,
  refreshAllAuthoritativeTables,
  refreshAllAuthoritativeTablesOutcome,
  refreshAuthoritativeTableMetadata,
  refreshAuthoritativeTableMetadataOutcome,
  sleepWithCancellation,
  tableRoutingSignatureOf,
  tablesEpochOrPartitionsSignatureOf,
  tablesRoutingSignatureOf,
};
