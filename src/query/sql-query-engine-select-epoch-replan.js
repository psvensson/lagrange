/**
 * Canonical stale-epoch and split-retirement SELECT replanning owner.
 *
 * Handles autocommit SELECTs (including point lookups, multi-partition fanouts,
 * range-ordered LIMIT scans, JOINs, and two-stage GSI reads) and explicit
 * transaction SELECTs:
 *
 * - Autocommit SELECT: on explicit epoch/transition refusal or proven
 *   pre-submission route unavailability where authoritative catalog refresh
 *   proves topology changed or a transition is active, discards all partial
 *   generation-V results completely and replans the full statement within the
 *   caller's single shared deadline budget.
 * - Pristine explicit transaction (first non-locking SELECT before any prior
 *   participant, read, write, or durable registration): cleans up attempt-local
 *   unbegun read handles, refreshes topology, preserves exact
 *   (transactionId, transactionEpoch), and safely replans onto V+1.
 * - Non-pristine explicit transaction (prior read/write participant) or locking
 *   read (SELECT ... FOR UPDATE): NEVER silently replans across generations;
 *   cleans up only newly-opened attempt-local volatile handles, refreshes
 *   routing cache to V+1, and returns a documented typed retry/deferral outcome
 *   (STALE_PARTITION_EPOCH / TOPOLOGY_TRANSITION_ACTIVE /
 *   PARTITION_EPOCH_EVIDENCE_DEFERRED with deferRetry: true).
 * - Negative control: when authoritative refresh shows UNCHANGED topology and
 *   NO active transition (with no explicit epoch/transition code), returns the
 *   original failure immediately without spinning or upgrading to retryable.
 * - Ambiguous outcome guard: OUTCOME_UNKNOWN / commitPointReached failures are
 *   NEVER replayed or rewritten.
 */
import {getGlobalIndexDatasetName} from '../index-management/global-index-dataset-manager.js';
import {collectAllBaseTableNames} from './distributed/distributed-select-fanout-soundness.js';
import {QUERY_ERROR_CODE, QUERY_ERROR_MSG, QUERY_OPERATION} from './query-constants.js';
import {isLockingReadAst} from './sql-locking-read-execution.js';
import {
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
  sleepWithCancellation,
  tablesEpochOrPartitionsSignatureOf,
  tablesRoutingSignatureOf,
} from './sql-query-engine-epoch-replan-shared.js';

const SELECT_REPLAN_ACTION = Object.freeze({
  RETURN: 'return',
  RETRY: 'retry',
});
const LOCAL_STR_STRING = 'string';

function readGlobalIndexesForTable(indexService, tableName) {
  const coordinator = indexService.globalIndexCoordinator;
  if (coordinator?.getIndexesForTable) {
    return coordinator.getIndexesForTable(tableName) || [];
  }
  return [];
}

function collectDatasetsForTable(engine, indexService, tableName, datasets) {
  for (const idx of readGlobalIndexesForTable(indexService, tableName)) {
    if (!idx?.indexName) continue;
    const datasetName = getGlobalIndexDatasetName(tableName, idx.indexName);
    if (engine.getTableInfo?.(datasetName)) {
      datasets.push(datasetName);
    }
  }
}

function collectGlobalIndexDatasetsForTables(engine, baseTables) {
  const indexService = engine?.indexService;
  if (!indexService) return [];
  const datasets = [];
  for (const tableName of baseTables) {
    collectDatasetsForTable(engine, indexService, tableName, datasets);
  }
  return datasets;
}

function resolveAffectedSelectTableNames(engine, ast) {
  const baseTables = collectAllBaseTableNames(ast).filter(
    (name) => typeof name === LOCAL_STR_STRING && name.length > 0 && !engine.isSystemTable?.(name),
  );
  if (baseTables.length === 0) return [];
  const gsiDatasets = collectGlobalIndexDatasetsForTables(engine, baseTables);
  return Array.from(new Set([...baseTables, ...gsiDatasets]));
}

function settleOutcome(outcome) {
  if (outcome.threw) throw outcome.error;
  return outcome.value;
}

function resolveExplicitTxEpochErrorCode({classification, epochChanged, transitionActive}) {
  if (classification.evidenceDeferred) {
    return QUERY_ERROR_CODE.PARTITION_EPOCH_EVIDENCE_DEFERRED;
  }
  if (!epochChanged && (classification.transitionActive || transitionActive)) {
    return QUERY_ERROR_CODE.TOPOLOGY_TRANSITION_ACTIVE;
  }
  return QUERY_ERROR_CODE.STALE_PARTITION_EPOCH;
}

function resolveFailureMessage(failure) {
  if (typeof failure?.error === LOCAL_STR_STRING && failure.error.length > 0) {
    return failure.error;
  }
  if (typeof failure?.message === LOCAL_STR_STRING && failure.message.length > 0) {
    return failure.message;
  }
  return QUERY_ERROR_MSG.DISTRIBUTED_PARTICIPANT_FAILURE;
}

function resolveFailureTableName(failure, affectedTables) {
  if (typeof failure?.tableName === LOCAL_STR_STRING && failure.tableName.length > 0) {
    return failure.tableName;
  }
  return affectedTables[0] || null;
}

function copyExplicitTxDiagnostics(target, failure, affectedTables) {
  const tableName = resolveFailureTableName(failure, affectedTables);
  if (tableName) target.tableName = tableName;
  if (!failure) return;
  if (Array.isArray(failure.participantFailures)) {
    target.participantFailures = failure.participantFailures;
  }
  if (failure.firstFailedParticipant) {
    target.firstFailedParticipant = failure.firstFailedParticipant;
  }
  if (Array.isArray(failure.failedPartitions)) {
    target.failedPartitions = failure.failedPartitions;
  }
  if (failure.partitionId) target.partitionId = failure.partitionId;
}

function buildTypedExplicitTxEpochFailure({
  failure, classification, epochChanged, transitionActive, affectedTables,
}) {
  const response = {
    success: false,
    operation: QUERY_OPERATION.SELECT,
    error: resolveFailureMessage(failure),
    errorCode: resolveExplicitTxEpochErrorCode({
      classification, epochChanged, transitionActive,
    }),
    deferRetry: true,
  };
  copyExplicitTxDiagnostics(response, failure, affectedTables);
  return response;
}

async function waitBackoffAndRefreshTables(state, attempt) {
  const {engine, affectedTables, opts, sharedBudget, nowFn} = state;
  const delayMs = computeReplanBackoffDelayMs(attempt, sharedBudget, nowFn);
  if (delayMs <= 0) return false;
  const waited = await sleepWithCancellation(
    delayMs, engine.timeSource ?? null, opts.cancellationToken,
  );
  if (!waited || isCancellationRequested(opts.cancellationToken)) return false;
  const nextOpts = buildAttemptQueryOptions(opts, sharedBudget, nowFn);
  return refreshAllAuthoritativeTables(engine, affectedTables, nextOpts);
}

function isUnusableSelectRefreshSummary(refreshSummary, classification) {
  if (refreshSummary.anyAbsent) return true;
  const routingUnavailableOnly = classification.routingMetadataUnavailable &&
    !classification.explicitEpochCode;
  return routingUnavailableOnly && !refreshSummary.allFound;
}

async function handleExplicitTxFailure(
  state, attempt, outcome, classification, plannedSig, plannedEpochSig,
) {
  const {
    engine, affectedTables, opts, sharedBudget, nowFn,
    transactionRead, pristineBefore, beforeReadOnlyKeys,
  } = state;
  await transactionRead?.releaseAttemptReadOnlyParticipants?.(beforeReadOnlyKeys);
  const refreshOpts = buildAttemptQueryOptions(opts, sharedBudget, nowFn);
  const refreshSummary = await refreshAllAuthoritativeTablesOutcome(
    engine, affectedTables, refreshOpts,
  );
  if (isUnusableSelectRefreshSummary(refreshSummary, classification)) {
    return {action: SELECT_REPLAN_ACTION.RETURN, value: settleOutcome(outcome)};
  }
  const afterSig = tablesRoutingSignatureOf(engine, affectedTables);
  const afterEpochSig = tablesEpochOrPartitionsSignatureOf(engine, affectedTables);
  const topologyChanged = afterSig !== plannedSig;
  const epochChanged = afterEpochSig !== plannedEpochSig;
  const transitionActive = hasAnyActiveTopologyTransition(engine, affectedTables);
  const provenTransition = classification.explicitEpochCode || topologyChanged || transitionActive;
  if (!provenTransition) {
    return {action: SELECT_REPLAN_ACTION.RETURN, value: settleOutcome(outcome)};
  }
  const canReplanPristine = pristineBefore &&
    canReplanAttempt(attempt, opts, sharedBudget, nowFn);
  if (canReplanPristine) {
    const ready = epochChanged ? true : await waitBackoffAndRefreshTables(state, attempt);
    if (ready) return {action: SELECT_REPLAN_ACTION.RETRY};
  }
  return {
    action: SELECT_REPLAN_ACTION.RETURN,
    value: buildTypedExplicitTxEpochFailure({
      failure: outcome.threw ? outcome.error : outcome.value,
      classification,
      epochChanged,
      transitionActive,
      affectedTables,
    }),
  };
}

async function handleAutocommitFailure(state, attempt, outcome, classification, plannedSig) {
  const {engine, affectedTables, opts, sharedBudget, nowFn} = state;
  if (!canReplanAttempt(attempt, opts, sharedBudget, nowFn)) {
    return {action: SELECT_REPLAN_ACTION.RETURN, value: settleOutcome(outcome)};
  }
  const refreshOpts = buildAttemptQueryOptions(opts, sharedBudget, nowFn);
  const routingUnavailableOnly = classification.routingMetadataUnavailable &&
    !classification.explicitEpochCode;
  const refreshSummary = await refreshAllAuthoritativeTablesOutcome(
    engine, affectedTables, refreshOpts,
  );
  if (refreshSummary.anyAbsent || (routingUnavailableOnly && !refreshSummary.allFound)) {
    return {action: SELECT_REPLAN_ACTION.RETURN, value: settleOutcome(outcome)};
  }
  const afterSig = tablesRoutingSignatureOf(engine, affectedTables);
  if (afterSig !== plannedSig) {
    return {action: SELECT_REPLAN_ACTION.RETRY};
  }
  const transitionActive = hasAnyActiveTopologyTransition(engine, affectedTables);
  if ((classification.preSubmissionRouteOnly || routingUnavailableOnly) && !transitionActive) {
    return {action: SELECT_REPLAN_ACTION.RETURN, value: settleOutcome(outcome)};
  }
  const ready = await waitBackoffAndRefreshTables(state, attempt);
  return ready ?
    {action: SELECT_REPLAN_ACTION.RETRY} :
    {action: SELECT_REPLAN_ACTION.RETURN, value: settleOutcome(outcome)};
}

async function resolveSelectFailureDecision(state, attempt, outcome, plannedSig, plannedEpochSig) {
  const failure = outcome.threw ? outcome.error : outcome.value;
  const classification = classifyEpochReplanFailure(failure);
  if (!classification.eligible) {
    return {action: SELECT_REPLAN_ACTION.RETURN, value: settleOutcome(outcome)};
  }
  return state.isExplicitTx ?
    handleExplicitTxFailure(
      state, attempt, outcome, classification, plannedSig, plannedEpochSig,
    ) :
    handleAutocommitFailure(state, attempt, outcome, classification, plannedSig);
}

async function executeSelectReplanAttempt(state, attempt) {
  const {engine, affectedTables, opts, sharedBudget, nowFn, isExplicitTx, runOnce} = state;
  const plannedSig = tablesRoutingSignatureOf(engine, affectedTables);
  const plannedEpochSig = isExplicitTx ?
    tablesEpochOrPartitionsSignatureOf(engine, affectedTables) : null;
  const attemptOpts = buildAttemptQueryOptions(opts, sharedBudget, nowFn);
  let outcome;
  try {
    const value = await runOnce(attemptOpts);
    if (value?.success === true) return value;
    outcome = {threw: false, value};
  } catch (error) {
    const decision = await resolveSelectFailureDecision(
      state, attempt, {threw: true, error}, plannedSig, plannedEpochSig,
    );
    if (decision.action === SELECT_REPLAN_ACTION.RETRY) {
      return executeSelectReplanAttempt(state, attempt + 1);
    }
    return decision.value;
  }
  const decision = await resolveSelectFailureDecision(
    state, attempt, outcome, plannedSig, plannedEpochSig,
  );
  if (decision.action === SELECT_REPLAN_ACTION.RETRY) {
    return executeSelectReplanAttempt(state, attempt + 1);
  }
  return decision.value;
}

/**
 * Execute one SELECT statement with canonical stale-epoch and split-retirement
 * replanning (autocommit & pristine explicit tx) or typed retryable refusal
 * (non-pristine explicit tx / locking read).
 *
 * @param {Object} engine - SQLQueryEngine instance.
 * @param {Object} context - {ast, queryOptions, transactionRead, runOnce}.
 * @return {Promise<Object>} Statement result.
 */
function executeSelectWithEpochReplan(engine, context) {
  const {ast, queryOptions, transactionRead = null, runOnce} = context;
  const opts = normalizeQueryOptions(queryOptions);
  const affectedTables = resolveAffectedSelectTableNames(engine, ast);
  if (affectedTables.length === 0) {
    return runOnce(opts);
  }
  const isExplicitTx = Boolean(transactionRead) || Boolean(opts.expectedTransactionId);
  const nowFn = engine.nowFn;
  const startedAtMs = nowFn();
  const sharedBudget = readSharedDeadlineBudget(opts, startedAtMs, nowFn);
  const pristineBefore = isExplicitTx &&
    Boolean(transactionRead?.isPristineBeforeRead?.()) &&
    !isLockingReadAst(ast);
  const beforeReadOnlyKeys = isExplicitTx ?
    (transactionRead?.snapshotReadOnlyParticipantKeys?.() ?? new Set()) :
    new Set();
  return executeSelectReplanAttempt({
    engine,
    affectedTables,
    opts,
    sharedBudget,
    nowFn,
    isExplicitTx,
    transactionRead,
    pristineBefore,
    beforeReadOnlyKeys,
    runOnce,
  }, 1);
}

export {executeSelectWithEpochReplan};
