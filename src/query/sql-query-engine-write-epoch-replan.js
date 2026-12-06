/**
 * Pre-execution stale-epoch and split-cutover write replanning owner.
 *
 * When a partition splits or retires while an autocommit SQL write is being
 * planned or enlisted, the partition or router may refuse the write BEFORE
 * execution with STALE_PARTITION_EPOCH, PARTITION_EPOCH_EVIDENCE_DEFERRED,
 * PRE_SUBMISSION_ROUTE_UNAVAILABLE, or TOPOLOGY_TRANSITION_ACTIVE.
 *
 * Unlike an ambiguous post-submission failure (OUTCOME_UNKNOWN / 08007), a
 * proven pre-execution refusal guarantees zero rows were committed under the
 * stale plan. Refreshing tables, partitions, and services from authoritative
 * leaders and re-running planning re-partitions multi-row writes cleanly across
 * the current partition epoch, sharing one caller deadline across all attempts.
 */
import {createTimeoutBudget, getRemainingBudgetMs} from '../control-plane/timeout-budget.js';
import {carriesSplitDescriptorIntent} from '../partition/partition-split-descriptor-command.js';
import {isWriteOutcomeUnknown} from '../partition/partition-write-kernel.js';
import {PARTICIPANT_TRANSACTION_FAILURE_CODE} from
  '../partition/partition-participant-transaction-constants.js';
import {COMMIT_POINT_REACHED_FIELD} from './distributed/distributed-transaction-commit-point.js';
import {QUERY_ERROR_CODE} from './query-constants.js';
import {
  QUERY_PARTITION_DELIVERY_PRE_SUBMISSION_ROUTE_UNAVAILABLE,
  isStatementWriteOutcomeUnknown,
} from './query-execution-budget.js';
import {METADATA_AUTHORITY_REFRESH_OUTCOME} from
  './sql-query-engine-metadata-authority-refresh.js';
import {foldSqliteIdentifier} from './sqlite-identifier.js';
import {
  resolveDeclaredPrimaryKeyColumns,
} from '../partition/partition-boundary-representation.js';

const MAX_WRITE_EPOCH_REPLAN_ATTEMPTS = 8;
const INITIAL_REPLAN_BACKOFF_MS = 50;
const MAX_REPLAN_BACKOFF_MS = 400;
const BACKOFF_GROWTH_BASE = 2;
const OBJECT_TYPE = 'object';
const NUMBER_TYPE = 'number';
const ROUTING_SIGNATURE_PART_SEP = ',';
const ROUTING_SIGNATURE_FIELD_SEP = '|';
const EMPTY_TEXT = '';

function isObjectRecord(value) {
  return value !== null && typeof value === OBJECT_TYPE;
}

function normalizeQueryOptions(queryOptions) {
  return isObjectRecord(queryOptions) ? queryOptions : {};
}

function hasPreExecutionEpochOrRouteCode(entry) {
  if (!isObjectRecord(entry)) return false;
  return entry.errorCode === QUERY_ERROR_CODE.STALE_PARTITION_EPOCH ||
    entry.errorCode === QUERY_ERROR_CODE.PARTITION_EPOCH_EVIDENCE_DEFERRED ||
    entry.deliveryDisposition === QUERY_PARTITION_DELIVERY_PRE_SUBMISSION_ROUTE_UNAVAILABLE ||
    entry.failureCode === PARTICIPANT_TRANSACTION_FAILURE_CODE.TOPOLOGY_TRANSITION_ACTIVE;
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

function isPreExecutionStaleWriteResult(result) {
  if (!result || result.success !== false) return false;
  if (isStatementWriteOutcomeUnknown(result) || hasAnyCommittedParticipantEvidence(result)) {
    return false;
  }
  const entries = participantEntriesOf(result);
  if (entries.some((entry) => entry?.committed === true || isWriteOutcomeUnknown(entry))) {
    return false;
  }
  return hasPreExecutionEpochOrRouteCode(result) ||
    entries.some(hasPreExecutionEpochOrRouteCode);
}

function isPreExecutionStaleWriteError(error) {
  if (!isObjectRecord(error)) return false;
  if (isWriteOutcomeUnknown(error) || error[COMMIT_POINT_REACHED_FIELD] === true) {
    return false;
  }
  return hasPreExecutionEpochOrRouteCode(error);
}

function isCancellationRequested(cancellationToken) {
  if (!isObjectRecord(cancellationToken)) return false;
  if (cancellationToken.isCancelled?.() === true) return true;
  if (cancellationToken.isCancellationRequested?.() === true) return true;
  return cancellationToken.cancelled === true || cancellationToken.aborted === true;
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

function tableRoutingSignatureOf(engine, tableName) {
  const tableInfo = engine.getTableInfo(tableName);
  const version = tableInfo ? engine.resolveWriteFencePartitionVersion(tableInfo) : null;
  const transition = tableInfo?.partition_transition_state ?? null;
  const routingCols = resolveDeclaredPrimaryKeyColumns(tableInfo)
    .map((col) => foldSqliteIdentifier(col))
    .join(ROUTING_SIGNATURE_PART_SEP);
  const partitions = engine.getTablePartitions(tableName) || [];
  const ids = partitions
    .map((partition) => partition?.partition_id ?? EMPTY_TEXT)
    .sort()
    .join(ROUTING_SIGNATURE_PART_SEP);
  return [version ?? EMPTY_TEXT, transition ?? EMPTY_TEXT, routingCols, ids]
    .join(ROUTING_SIGNATURE_FIELD_SEP);
}

function canReplanAttempt(attempt, opts, sharedBudget, nowFn) {
  if (attempt >= MAX_WRITE_EPOCH_REPLAN_ATTEMPTS) return false;
  if (isCancellationRequested(opts.cancellationToken)) return false;
  const remaining = remainingBudgetMsOf(sharedBudget, nowFn);
  return remaining === null || remaining > 0;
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

async function refreshAuthoritativeTableMetadata(engine, tableName, attemptOpts) {
  const result = await engine.refreshTableRoutingMetadataFromAuthority(tableName, attemptOpts);
  return result?.outcome !== METADATA_AUTHORITY_REFRESH_OUTCOME.ABSENT;
}

async function prepareMetadataForNextReplan(state, attempt) {
  const {engine, tableName, opts, sharedBudget, nowFn} = state;
  const beforeSig = tableRoutingSignatureOf(engine, tableName);
  const attemptOpts = buildAttemptQueryOptions(opts, sharedBudget, nowFn);
  const existsBefore = await refreshAuthoritativeTableMetadata(engine, tableName, attemptOpts);
  if (!existsBefore) return false;
  if (tableRoutingSignatureOf(engine, tableName) !== beforeSig) return true;
  const rawDelay = Math.min(
    MAX_REPLAN_BACKOFF_MS,
    INITIAL_REPLAN_BACKOFF_MS * (BACKOFF_GROWTH_BASE ** (attempt - 1)),
  );
  const remaining = remainingBudgetMsOf(sharedBudget, nowFn);
  const delayMs = remaining === null ? rawDelay : Math.min(rawDelay, remaining);
  if (delayMs <= 0) return false;
  const waited = await sleepWithCancellation(delayMs, engine.timeSource ?? null,
    opts.cancellationToken);
  if (!waited || isCancellationRequested(opts.cancellationToken)) return false;
  const nextOpts = buildAttemptQueryOptions(opts, sharedBudget, nowFn);
  return refreshAuthoritativeTableMetadata(engine, tableName, nextOpts);
}

async function shouldRetryStaleRoutingKeyCandidate(state, attempt, attemptOpts, error) {
  if (error?.staleRoutingKeyCandidate !== true || attempt !== 1) return false;
  if (!canReplanAttempt(attempt, state.opts, state.sharedBudget, state.nowFn)) return false;
  const beforeSig = tableRoutingSignatureOf(state.engine, state.tableName);
  const exists = await refreshAuthoritativeTableMetadata(
    state.engine, state.tableName, attemptOpts,
  );
  return exists && tableRoutingSignatureOf(state.engine, state.tableName) !== beforeSig;
}

async function executeReplanAttempt(state, attempt) {
  const {opts, sharedBudget, nowFn, runOnce} = state;
  const attemptOpts = buildAttemptQueryOptions(opts, sharedBudget, nowFn);
  let result;
  try {
    result = await runOnce(attemptOpts);
  } catch (error) {
    if (await shouldRetryStaleRoutingKeyCandidate(state, attempt, attemptOpts, error)) {
      return executeReplanAttempt(state, attempt + 1);
    }
    if (!isPreExecutionStaleWriteError(error) ||
        !canReplanAttempt(attempt, opts, sharedBudget, nowFn)) {
      throw error;
    }
    const ready = await prepareMetadataForNextReplan(state, attempt);
    if (!ready) throw error;
    return executeReplanAttempt(state, attempt + 1);
  }
  if (!isPreExecutionStaleWriteResult(result) ||
      !canReplanAttempt(attempt, opts, sharedBudget, nowFn)) {
    return result;
  }
  const ready = await prepareMetadataForNextReplan(state, attempt);
  if (!ready) return result;
  return executeReplanAttempt(state, attempt + 1);
}

/**
 * Execute an autocommit write statement, refreshing authoritative table routing
 * metadata and re-running planning whenever a proven pre-execution stale-epoch
 * or split-cutover refusal occurs.
 *
 * Explicit transactions, expected-transaction-bound writes, split-descriptor
 * commands, and any ambiguous or post-commit failures are NEVER replanned.
 *
 * @param {Object} engine - SQLQueryEngine instance.
 * @param {Object} context - {tableName, sessionId, queryOptions, runOnce}.
 * @return {Promise<Object>} Statement result.
 */
function executeAutocommitWriteWithEpochReplan(engine, context) {
  const {tableName, sessionId, queryOptions, runOnce} = context;
  const opts = normalizeQueryOptions(queryOptions);
  const hasExplicitTx = Boolean(engine.transactionCoordinator?.getTransaction?.(sessionId)) ||
    Boolean(opts.expectedTransactionId);
  if (hasExplicitTx || carriesSplitDescriptorIntent(opts)) {
    return runOnce(opts);
  }
  const nowFn = engine.nowFn;
  const startedAtMs = nowFn();
  const sharedBudget = readSharedDeadlineBudget(opts, startedAtMs, nowFn);
  return executeReplanAttempt({
    engine, tableName, opts, sharedBudget, nowFn, runOnce,
  }, 1);
}

export {
  executeAutocommitWriteWithEpochReplan,
};
