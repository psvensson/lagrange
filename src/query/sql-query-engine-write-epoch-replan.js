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
import {carriesSplitDescriptorIntent} from '../partition/partition-split-descriptor-command.js';
import {hasCompleteTablePartitions} from '../partition/partition-routing-completeness.js';
import {METADATA_AUTHORITY_REFRESH_OUTCOME} from
  './sql-query-engine-metadata-authority-refresh.js';
import {
  buildAttemptQueryOptions,
  canReplanAttempt,
  classifyEpochReplanFailure,
  computeReplanBackoffDelayMs,
  hasAnyActiveTopologyTransition,
  isCancellationRequested,
  normalizeQueryOptions,
  readSharedDeadlineBudget,
  refreshAuthoritativeTableMetadata,
  refreshAuthoritativeTableMetadataOutcome,
  sleepWithCancellation,
  tableRoutingSignatureOf,
} from './sql-query-engine-epoch-replan-shared.js';

function classifyPreExecutionStaleWrite(outcome, isResult) {
  if (isResult && (!outcome || outcome.success !== false)) {
    return null;
  }
  const classification = classifyEpochReplanFailure(outcome);
  return classification.eligible ? classification : null;
}

function isRoutingUnavailableOnly(classification) {
  return Boolean(classification?.routingMetadataUnavailable && !classification.explicitEpochCode);
}

function shouldStopRoutingUnavailableReplan(engine, tableName, classification, beforeSig) {
  if (!isRoutingUnavailableOnly(classification)) return false;
  if (tableRoutingSignatureOf(engine, tableName) !== beforeSig) return false;
  if (hasAnyActiveTopologyTransition(engine, [tableName])) return false;
  return hasCompleteTablePartitions(engine, tableName);
}

function shouldContinueAfterBackoffRefresh(
  engine, tableName, beforeSig, nextOutcome, classification,
) {
  if (nextOutcome === METADATA_AUTHORITY_REFRESH_OUTCOME.ABSENT) return false;
  if (!isRoutingUnavailableOnly(classification)) return true;
  return nextOutcome === METADATA_AUTHORITY_REFRESH_OUTCOME.FOUND &&
    (tableRoutingSignatureOf(engine, tableName) !== beforeSig ||
      hasAnyActiveTopologyTransition(engine, [tableName]));
}

async function prepareMetadataForNextReplan(state, attempt, classification) {
  const {engine, tableName, opts, sharedBudget, nowFn} = state;
  const beforeSig = tableRoutingSignatureOf(engine, tableName);
  const attemptOpts = buildAttemptQueryOptions(opts, sharedBudget, nowFn);
  const outcome = await refreshAuthoritativeTableMetadataOutcome(engine, tableName, attemptOpts);
  if (outcome === METADATA_AUTHORITY_REFRESH_OUTCOME.ABSENT) return false;
  if (isRoutingUnavailableOnly(classification) &&
      outcome === METADATA_AUTHORITY_REFRESH_OUTCOME.UNAVAILABLE) {
    return false;
  }
  if (tableRoutingSignatureOf(engine, tableName) !== beforeSig) return true;
  if (shouldStopRoutingUnavailableReplan(engine, tableName, classification, beforeSig)) {
    return false;
  }
  const delayMs = computeReplanBackoffDelayMs(attempt, sharedBudget, nowFn);
  if (delayMs <= 0) return false;
  const waited = await sleepWithCancellation(
    delayMs, engine.timeSource ?? null, opts.cancellationToken,
  );
  if (!waited || isCancellationRequested(opts.cancellationToken)) return false;
  const nextOpts = buildAttemptQueryOptions(opts, sharedBudget, nowFn);
  const nextOutcome = await refreshAuthoritativeTableMetadataOutcome(engine, tableName, nextOpts);
  return shouldContinueAfterBackoffRefresh(
    engine, tableName, beforeSig, nextOutcome, classification,
  );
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
    const classification = classifyPreExecutionStaleWrite(error, false);
    if (!classification || !canReplanAttempt(attempt, opts, sharedBudget, nowFn)) {
      throw error;
    }
    const ready = await prepareMetadataForNextReplan(state, attempt, classification);
    if (!ready) throw error;
    return executeReplanAttempt(state, attempt + 1);
  }
  const classification = classifyPreExecutionStaleWrite(result, true);
  if (!classification || !canReplanAttempt(attempt, opts, sharedBudget, nowFn)) {
    return result;
  }
  const ready = await prepareMetadataForNextReplan(state, attempt, classification);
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
