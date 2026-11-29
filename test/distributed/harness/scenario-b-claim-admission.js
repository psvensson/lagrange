/**
 * Scenario B (`DECISION_THROUGHPUT`) semantic validation for claim admission.
 *
 * Rejects:
 * - Any model or local-oracle answer without real product execution
 * - Unawaited asynchronous calls / unresolved Promises
 * - Wrong intermediate stage digests or final decision mismatch against the
 *   independent oracle
 * - Serial execution falsely labelled as concurrent fan-out
 * - Responses whose actual serialized byte length exceeds 1024 bytes (1 KiB),
 *   regardless of self-reported `decisionBytes`
 * - Missing preload data (table rows or Valkey feature cache preload)
 * - Replayed warmup invocation / idempotency identities in measurement
 * - Claimed remote edge traffic or live movement without observed execution
 *   evidence
 * - Missing terminal requests or mutated read-only history tables
 */
import {serializeJsonData} from '../../../src/utils/canonical-json-data.js';
import {OLTP_RECONCILIATION_STATUS} from './benchmark-oltp-state-reconciliation.js';
import {OPERATION_OUTCOME} from './benchmark-operation-outcome.js';
import {BENCHMARK_RUN_STATUS} from './benchmark-scenario-a-run.js';
import {
  BENCHMARK_PROFILE_CLASS,
  isBenchmarkDispatchRefusal,
  resolveBenchmarkWorkloadProfile,
} from './benchmark-workload-dispatch.js';
import {OLTP_OPEN_LOOP_PROFILE} from './oltp-open-loop-step-owner.js';
import {OLTP_PAIRED_RETRY_POLICIES} from './oltp-paired-retry-owner.js';
import {
  arrayEvery,
  arrayFilter,
  arrayIncludes,
  arraySome,
  objectFreeze,
  objectKeys,
} from './real-product-captured-intrinsics.js';

const arraySort = Function.call.bind(Array.prototype.sort);
import {
  SCENARIO_B_GRAPH_SHAPE_LADDER,
} from './scenario-b-risk-dataset.js';
import {
  SCENARIO_B_MAX_DECISION_BYTES,
  evaluateScenarioBRequestOracle,
} from './scenario-b-risk-oracle.js';
import {
  SCENARIO_B_SEMANTIC_PROFILE,
  SCENARIO_B_SEMANTIC_PROFILE_DIGEST,
  describeScenarioBWorkloadIdentity,
} from './scenario-b-run.js';
import {TABLE_TO_DATASET_KEY} from './scenario-b-workload-adapters.js';

const SCENARIO_B_ADMISSION_REASON = objectFreeze({
  NO_PRODUCT_EXECUTION_OBSERVED: 'no-product-execution-observed',
  UNAWAITED_ASYNC_PROMISE: 'unawaited-async-promise',
  SCENARIO_B_STAGE_DIGEST_MISMATCH: 'scenario-b-stage-digest-mismatch',
  SCENARIO_B_ORACLE_MISMATCH: 'scenario-b-oracle-mismatch',
  SCENARIO_B_RESPONSE_OVER_1KIB: 'scenario-b-response-over-1kib',
  SERIAL_FAN_OUT_EXECUTION: 'serial-fan-out-execution',
  PRELOAD_DATA_MISSING: 'preload-data-missing',
  WARMUP_IDENTITY_REPLAYED: 'warmup-identity-replayed',
  UNOBSERVED_REMOTE_TRAFFIC_OR_MOVEMENT: 'unobserved-remote-traffic-or-movement',
  MISSING_TERMINAL_REQUESTS: 'missing-terminal-requests',
});

function isCanonical(value, expected) {
  return serializeJsonData(value, {sortKeys: true}) ===
    serializeJsonData(expected, {sortKeys: true});
}

function sortedCounts(counts) {
  return Object.fromEntries(
    arrayFilter(Object.entries(counts || {}).sort(), ([, n]) => n !== 0),
  );
}

function warmupMatchesPlan(planned, executed) {
  if (!planned || planned.operations === 0) {
    return executed === null || executed === undefined;
  }
  return Boolean(executed) &&
    executed.accounting?.offered === planned.operations &&
    executed.executedOperationsDigest === planned.digest;
}

function resolveProfileOrNull(run) {
  try {
    return resolveBenchmarkWorkloadProfile(run);
  } catch (err) {
    if (!isBenchmarkDispatchRefusal(err)) throw err;
    return null;
  }
}

function profileMatchesPlan(profile, plan) {
  if (!profile || profile.id !== plan.workloadProfileId ||
      profile.profileClass !== plan.profileClass) {
    return false;
  }
  return !profile.ownsWorkload || isCanonical(plan.workload, profile.workload);
}

function identityDigestsMatchPlan(identity, plan) {
  return identity.datasetDigest === plan.datasetDigest &&
    identity.workloadPlanDigest === plan.workloadPlanDigest &&
    identity.measurementPlanDigest === plan.measurementPlanDigest &&
    identity.operationSliceDigest === plan.operationSliceDigest &&
    isCanonical(
      sortedCounts(identity.plannedOperationCounts),
      sortedCounts(plan.plannedOperationCounts),
    );
}

function checkPlanProfilesAndCapacity(plan, observations, baseReasons) {
  const reasons = [];
  if (plan.semanticProfileId !== SCENARIO_B_SEMANTIC_PROFILE.id ||
      plan.semanticProfileDigest !== SCENARIO_B_SEMANTIC_PROFILE_DIGEST) {
    reasons.push(baseReasons.SEMANTIC_PROFILE_MISMATCH);
  }
  if (!arraySome(OLTP_PAIRED_RETRY_POLICIES, (one) => one.id === plan.retryPolicyId) ||
      plan.openLoopProfileId !== OLTP_OPEN_LOOP_PROFILE.id) {
    reasons.push(baseReasons.NON_CANONICAL_WORKLOAD);
  }
  if (plan.profileClass === BENCHMARK_PROFILE_CLASS.CAPACITY) {
    if (plan.sweepPlanDigest === null) reasons.push(baseReasons.SWEEP_PLAN_MISSING);
    if (!warmupMatchesPlan(plan.warmup, observations.warmup)) {
      reasons.push(baseReasons.WARMUP_PLAN_MISMATCH);
    }
  }
  return reasons;
}

function checkScenarioBWorkloadAndPlan(run, baseReasons) {
  const plan = run.plan;
  const profile = resolveProfileOrNull(run);
  if (!profileMatchesPlan(profile, plan)) {
    return {identity: null, reasons: [baseReasons.WORKLOAD_PROFILE_MISMATCH]};
  }
  let identity;
  try {
    identity = describeScenarioBWorkloadIdentity(plan.workload, run.subkind);
  } catch {
    return {identity: null, reasons: [baseReasons.WORKLOAD_IDENTITY_MISMATCH]};
  }
  const reasons = [];
  if (!identityDigestsMatchPlan(identity, plan)) {
    reasons.push(baseReasons.WORKLOAD_IDENTITY_MISMATCH);
  }
  reasons.push(...checkPlanProfilesAndCapacity(plan, run.observations, baseReasons));
  return {identity, reasons};
}

function isModelOrOracleWithoutExecution(run) {
  if (run.timingSource === 'deterministic-contract-model' ||
      run.timingSource === 'local-oracle-plus-network-model') {
    return true;
  }
  const evKind = run.evidenceSource?.kind;
  if (evKind === 'contract-model-verification' ||
      evKind === 'local-oracle-plus-network-model') {
    return true;
  }
  const execPath = run.measurementProvenance?.executionPath;
  return execPath === 'none' || execPath === 'contract-model';
}

function observedTableRowsMatchDataset(observedRows, dataset) {
  if (!observedRows || typeof observedRows !== 'object') return false;
  return arrayEvery(TABLE_TO_DATASET_KEY, ([sqlTable, dsKey]) => {
    const expectedCount = dataset.tables[dsKey].length;
    return observedRows[sqlTable] === expectedCount && observedRows[sqlTable] > 0;
  });
}

function checkPreloadData(run, dataset) {
  const verification = run.deployment && run.deployment.dataset ?
    run.deployment.dataset.verification : null;
  const observedRows = verification ? verification.observedTableRows : null;
  const bVer = run.correctness ? run.correctness.scenarioBVerification : null;
  const preloadFlag = bVer ? bVer.preloadVerified : true;
  if (!observedTableRowsMatchDataset(observedRows, dataset) || preloadFlag === false) {
    return [SCENARIO_B_ADMISSION_REASON.PRELOAD_DATA_MISSING];
  }
  return [];
}

function checkReadOnlyHistoryFinalState(run, baseReasons) {
  const finalState = run.correctness ? run.correctness.finalState : null;
  if (!finalState) {
    return [baseReasons.FINAL_STATE_MISSING];
  }
  const beforeRows = finalState.before ? finalState.before.tableRows : null;
  const afterRows = finalState.after ? finalState.after.tableRows : null;
  if (finalState.status !== OLTP_RECONCILIATION_STATUS.RECONCILED ||
      !isCanonical(beforeRows, afterRows)) {
    return [baseReasons.FINAL_STATE_UNRECONCILED];
  }
  return [];
}

function checkPreloadAndReadOnlyHistory(run, identity, baseReasons) {
  return [
    ...checkPreloadData(run, identity.dataset),
    ...checkReadOnlyHistoryFinalState(run, baseReasons),
  ];
}

function addNonEmptyString(set, val) {
  if (typeof val === 'string' && val !== '') set.add(val);
}

function addRecordIdentities(set, rec) {
  addNonEmptyString(set, rec?.opId);
  const eff = rec?.effectSummary;
  addNonEmptyString(set, eff?.requestId);
  addNonEmptyString(set, eff?.invocationId);
  addNonEmptyString(set, eff?.idempotencyKey);
}

function collectWarmupIdentities(warmup) {
  const ids = new Set();
  if (!warmup || typeof warmup !== 'object') return ids;
  for (const id of warmup.warmupInvocationIds || []) {
    addNonEmptyString(ids, id);
  }
  for (const rec of warmup.records || []) {
    addRecordIdentities(ids, rec);
  }
  return ids;
}

function requestOverlapsWarmupIds(req, warmupIds) {
  if (req?.phase === 'warmup') return true;
  const eff = req?.effectSummary;
  const candidates = [req?.opId, eff?.requestId, eff?.invocationId, eff?.idempotencyKey];
  return arraySome(candidates, (id) => typeof id === 'string' && id !== '' && warmupIds.has(id));
}

function checkWarmupIdentityIsolation(run) {
  if (run.correctness?.scenarioBVerification?.warmupDistinctFromMeasurement === false) {
    return [SCENARIO_B_ADMISSION_REASON.WARMUP_IDENTITY_REPLAYED];
  }
  const warmupIds = collectWarmupIdentities(run.observations?.warmup);
  const requests = run.observations?.requests || [];
  if (arraySome(requests, (req) => requestOverlapsWarmupIds(req, warmupIds))) {
    return [SCENARIO_B_ADMISSION_REASON.WARMUP_IDENTITY_REPLAYED];
  }
  return [];
}

function stageDigestsExactMatch(expectedDigests, observedDigests) {
  if (!expectedDigests || !observedDigests || typeof observedDigests !== 'object') {
    return false;
  }
  const expKeys = arraySort(objectKeys(expectedDigests));
  const obsKeys = arraySort(objectKeys(observedDigests));
  if (expKeys.length !== obsKeys.length) return false;
  return arrayEvery(
    expKeys,
    (k, i) => k === obsKeys[i] && expectedDigests[k] === observedDigests[k],
  );
}

function isSerialFanOut(effect) {
  if (effect.fanOutConcurrent === false ||
      effect.serialFanOut === true ||
      effect.concurrencyMode === 'serial' ||
      effect.concurrencyMode === 'sequential-stages') {
    return true;
  }
  return false;
}

function serializedDecisionBytesOf(effect) {
  const decisionPayload = {
    requestId: effect.requestId,
    actualGraphShape: effect.actualGraphShape,
    decision: effect.decision,
    totalScoreBps: effect.totalScoreBps,
    stageDigests: effect.stageDigests,
    oracleDigest: effect.oracleDigest,
  };
  return Math.max(
    Buffer.byteLength(JSON.stringify(decisionPayload), 'utf8'),
    Number(effect.serializedResponseBytes || 0),
    Number(effect.decisionBytes || 0),
  );
}

function checkEffectExecutionProvenance(req, effect, reasons, baseReasons) {
  if (!Number.isFinite(req.completedAtMs) ||
      effect.unawaitedPromise === true ||
      effect.promiseState === 'pending') {
    reasons.push(SCENARIO_B_ADMISSION_REASON.UNAWAITED_ASYNC_PROMISE);
  }
  if (effect.timingSource === 'deterministic-contract-model' ||
      effect.timingSource === 'local-oracle-plus-network-model') {
    reasons.push(
      baseReasons.LOCAL_ORACLE_NOT_COMPARISON_TARGET,
      SCENARIO_B_ADMISSION_REASON.NO_PRODUCT_EXECUTION_OBSERVED,
    );
  }
  if (typeof effect.executedProductStatementsCount === 'number' &&
      effect.executedProductStatementsCount <= 0) {
    reasons.push(SCENARIO_B_ADMISSION_REASON.NO_PRODUCT_EXECUTION_OBSERVED);
  }
  if (effect.preloadVerified === false) {
    reasons.push(SCENARIO_B_ADMISSION_REASON.PRELOAD_DATA_MISSING);
  }
}

function effectDecisionMatchesOracle(effect, expectedOracle, shapeFilter) {
  if (shapeFilter !== null && effect.actualGraphShape !== shapeFilter) return false;
  return effect.decision === expectedOracle.decision &&
    effect.totalScoreBps === expectedOracle.totalScoreBps &&
    effect.actualGraphShape === expectedOracle.actualGraphShape &&
    effect.oracleDigest === expectedOracle.oracleDigest;
}

function validateCommittedDecisionRequest({req, plannedOp, dataset, claim, reasons, baseReasons}) {
  const effect = req.effectSummary;
  if (!Array.isArray(req.attempts) || req.attempts.length === 0 ||
      !effect || typeof effect !== 'object') {
    reasons.push(SCENARIO_B_ADMISSION_REASON.NO_PRODUCT_EXECUTION_OBSERVED);
    return;
  }
  checkEffectExecutionProvenance(req, effect, reasons, baseReasons);
  const expectedOracle = evaluateScenarioBRequestOracle(dataset, plannedOp);
  if (!stageDigestsExactMatch(expectedOracle.stageDigests, effect.stageDigests)) {
    reasons.push(SCENARIO_B_ADMISSION_REASON.SCENARIO_B_STAGE_DIGEST_MISMATCH);
  }
  const shapeFilter = arrayIncludes(SCENARIO_B_GRAPH_SHAPE_LADDER, claim?.subkind) ?
    claim.subkind : null;
  if (!effectDecisionMatchesOracle(effect, expectedOracle, shapeFilter)) {
    reasons.push(SCENARIO_B_ADMISSION_REASON.SCENARIO_B_ORACLE_MISMATCH);
  }
  if (serializedDecisionBytesOf(effect) > SCENARIO_B_MAX_DECISION_BYTES) {
    reasons.push(SCENARIO_B_ADMISSION_REASON.SCENARIO_B_RESPONSE_OVER_1KIB);
  }
  if (expectedOracle.actualGraphShape === 'fan-out' && isSerialFanOut(effect)) {
    reasons.push(SCENARIO_B_ADMISSION_REASON.SERIAL_FAN_OUT_EXECUTION);
  }
}

function checkRemoteTrafficAndMovementEvidence(run) {
  const reasons = [];
  const bVer = run.correctness?.scenarioBVerification;
  const prov = run.measurementProvenance;
  if (bVer?.remoteTrafficClaimed === true &&
      (prov?.wireBytesSource === 'not-measured' || bVer.edgeCountersObserved === false)) {
    reasons.push(SCENARIO_B_ADMISSION_REASON.UNOBSERVED_REMOTE_TRAFFIC_OR_MOVEMENT);
  }
  if (bVer?.movementClaimed === true &&
      (prov?.movementSource === 'not-measured' || bVer.movementSamplesObserved === false)) {
    reasons.push(SCENARIO_B_ADMISSION_REASON.UNOBSERVED_REMOTE_TRAFFIC_OR_MOVEMENT);
  }
  return reasons;
}

function checkScenarioBRequests(run, identity, claim, baseReasons) {
  const reasons = [];
  const requests = run.observations?.requests || [];
  const plannedOps = identity.measurementOperations;
  if (requests.length !== plannedOps.length) {
    reasons.push(SCENARIO_B_ADMISSION_REASON.MISSING_TERMINAL_REQUESTS);
    return reasons;
  }
  const terminalOutcomes = [
    OPERATION_OUTCOME.COMMITTED,
    OPERATION_OUTCOME.TERMINAL_FAILURE,
    OPERATION_OUTCOME.UNRESOLVED,
  ];
  for (let i = 0; i < requests.length; i += 1) {
    const req = requests[i];
    if (!arrayIncludes(terminalOutcomes, req.outcome)) {
      reasons.push(SCENARIO_B_ADMISSION_REASON.MISSING_TERMINAL_REQUESTS);
      continue;
    }
    if (req.outcome === OPERATION_OUTCOME.COMMITTED) {
      validateCommittedDecisionRequest({
        req,
        plannedOp: plannedOps[i],
        dataset: identity.dataset,
        claim,
        reasons,
        baseReasons,
      });
    }
  }
  return reasons;
}

function checkScenarioB(run, claim, baseReasons) {
  const reasons = [];
  if (isModelOrOracleWithoutExecution(run)) {
    reasons.push(
      baseReasons.LOCAL_ORACLE_NOT_COMPARISON_TARGET,
      SCENARIO_B_ADMISSION_REASON.NO_PRODUCT_EXECUTION_OBSERVED,
    );
  }
  const {identity, reasons: planReasons} = checkScenarioBWorkloadAndPlan(run, baseReasons);
  reasons.push(...planReasons);
  if (!identity) return reasons;

  if (run.observations.runStatus === BENCHMARK_RUN_STATUS.COMPLETED) {
    reasons.push(
      ...checkPreloadAndReadOnlyHistory(run, identity, baseReasons),
      ...checkWarmupIdentityIsolation(run),
      ...checkRemoteTrafficAndMovementEvidence(run),
      ...checkScenarioBRequests(run, identity, claim, baseReasons),
    );
  }
  return reasons;
}

export {
  SCENARIO_B_ADMISSION_REASON,
  checkScenarioB,
};
