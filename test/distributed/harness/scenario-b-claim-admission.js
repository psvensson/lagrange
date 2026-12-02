/**
 * Scenario B (`DECISION_THROUGHPUT`) semantic validation for claim admission.
 */
import {createHash} from 'node:crypto';
import {serializeJsonData} from '../../../src/utils/canonical-json-data.js';
import {
  OLTP_DATASET_VERIFICATION_STATUS,
  OLTP_RECONCILIATION_STATUS,
} from './benchmark-oltp-state-reconciliation.js';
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
  arrayMap,
  arraySome,
  objectFreeze,
  objectKeys,
} from './real-product-captured-intrinsics.js';
import {
  SCENARIO_B_TARGET_ID,
  getScenarioBConfiguration,
  isKnownScenarioBTargetId,
} from './scenario-b-configuration-registry.js';
import {SCENARIO_B_GRAPH_SHAPE_LADDER} from './scenario-b-risk-dataset.js';
import {
  SCENARIO_B_MAX_DECISION_BYTES,
  evaluateScenarioBRequestOracle,
} from './scenario-b-risk-oracle.js';
import {
  SCENARIO_B_SEMANTIC_PROFILE,
  SCENARIO_B_SEMANTIC_PROFILE_DIGEST,
  describeScenarioBWorkloadIdentity,
} from './scenario-b-run.js';
import {
  TABLE_TO_DATASET_KEY,
  computeExpectedDatasetVerification,
  hasGenuineOverlappingFanOutStageSpans,
} from './scenario-b-workload-adapters.js';

const arraySort = Function.call.bind(Array.prototype.sort);
const SHA256_PREFIXED_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const CONTAINER_ID_64_HEX_PATTERN = /^[0-9a-f]{64}$/u;
const SYNTHETIC_SLOT_CONTAINER_SUFFIX_PATTERN = /0{5,}\d+$/u;
const FIXTURE_HOST_ID_PATTERN = /^lab-host-\d+$/u;
const FIXTURE_BOOT_ID_PATTERN = /^boot-\d+$/u;
const FIXTURE_IMAGE_REF_PATTERN = /^example\/.*:fixture$/u;
const FIXTURE_REPO_DIGEST_PATTERN = /^example\//u;
const FIXTURE_REPORTED_VERSION_PATTERN = /^(?:0\.0\.0-fixture-|1\.0\.0-observed-)/u;
const COMPARATOR_IMAGE_TOKEN_PATTERN =
  /(?:^|\/|:|-)(?:postgres|postgresql|redis|valkey|tidb|tikv|pd|citus|yugabyte|yugabytedb|ignite)(?:$|\/|:|-|\d)/iu;
const COMPARATOR_VERSION_TOKEN_PATTERN =
  /\b(?:PostgreSQL|Redis|Valkey|TiDB|TiKV|Citus|YugabyteDB|Ignite)\b/iu;
const FIXTURE_GIT_COMMIT = 'a'.repeat(40);
const FIXTURE_DRIVER_SOURCE_SHA = 'b'.repeat(64);
const FIXTURE_MANIFEST_DIGEST = `sha256:${'c'.repeat(64)}`;

const EMULATED_DRIVER_PROVENANCES = objectFreeze([
  'fake-oltp-product-fixture',
  'sqlite-in-memory-contract-double',
  'in-process-compiled-service-harness',
]);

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

function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex');
}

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
    return {identity: null, config: null, reasons: [baseReasons.WORKLOAD_PROFILE_MISMATCH]};
  }
  if (!isKnownScenarioBTargetId(run.targetId)) {
    return {identity: null, config: null, reasons: [baseReasons.WORKLOAD_IDENTITY_MISMATCH]};
  }
  const config = getScenarioBConfiguration(run.targetId);
  let identity;
  try {
    identity = describeScenarioBWorkloadIdentity(plan.workload, run.subkind);
  } catch {
    return {identity: null, config, reasons: [baseReasons.WORKLOAD_IDENTITY_MISMATCH]};
  }
  const reasons = [];
  if (!identityDigestsMatchPlan(identity, plan)) {
    reasons.push(baseReasons.WORKLOAD_IDENTITY_MISMATCH);
  }
  reasons.push(...checkPlanProfilesAndCapacity(plan, run.observations, baseReasons));
  return {identity, config, reasons};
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

function isFixtureDigestForTarget(product, targetId) {
  const candidates = [String(targetId || ''), 'lagrange'];
  return arraySome(candidates, (t) => {
    const imgDigest = `sha256:${sha256Hex(`image:${t}`)}`;
    const contentDigest = `sha256:${sha256Hex(`content:${t}`)}`;
    return product?.imageId === imgDigest || product?.contentIdentity === contentDigest;
  });
}

function isProductEntryFixtureFlagged(p, targetId) {
  if (!p || p.emulated === true || p.fixture === true) return true;
  if (FIXTURE_IMAGE_REF_PATTERN.test(String(p.imageRef || ''))) return true;
  if (FIXTURE_REPO_DIGEST_PATTERN.test(String(p.repoDigest || ''))) return true;
  if (FIXTURE_REPORTED_VERSION_PATTERN.test(String(p.reportedVersion || ''))) return true;
  return isFixtureDigestForTarget(p, targetId);
}

function hasFixtureProductIdentity(run) {
  const products = [
    ...(run.identity?.products || []),
    ...(run.identity?.productsAfterWindow || []),
  ];
  return arraySome(products, (p) => isProductEntryFixtureFlagged(p, run.targetId));
}

function hasFixtureHarnessOrHostIdentity(run) {
  const harness = run.identity?.harness;
  if (harness?.gitCommit === FIXTURE_GIT_COMMIT ||
      harness?.driverSourceSha256 === FIXTURE_DRIVER_SOURCE_SHA ||
      run.plan?.manifestDigest === FIXTURE_MANIFEST_DIGEST) {
    return true;
  }
  const hosts = run.deployment?.hosts || [];
  return arraySome(
    hosts,
    (h) =>
      FIXTURE_HOST_ID_PATTERN.test(String(h?.hostId || '')) ||
      FIXTURE_BOOT_ID_PATTERN.test(String(h?.bootId || '')),
  );
}

function isInvalidSingleContainerId(entry) {
  const cid = String(entry?.containerId || '');
  return !CONTAINER_ID_64_HEX_PATTERN.test(cid) ||
    SYNTHETIC_SLOT_CONTAINER_SUFFIX_PATTERN.test(cid);
}

function hasDuplicateValues(items) {
  return new Set(items).size !== items.length;
}

function hasInvalidOrSyntheticContainerIds(run) {
  const roles = run.deployment?.roles || [];
  const products = run.identity?.products || [];
  const afterProducts = run.identity?.productsAfterWindow || [];
  const allEntries = [...roles, ...products, ...afterProducts];
  if (allEntries.length === 0 || arraySome(allEntries, isInvalidSingleContainerId)) {
    return true;
  }
  const nodeRoles = arrayFilter(roles, (r) => r.role !== 'sys-postgres-wire');
  const roleCids = arrayMap(nodeRoles, (r) => r.containerId);
  const productCids = arrayMap(products, (p) => p.containerId);
  if (hasDuplicateValues(roleCids) || hasDuplicateValues(productCids)) return true;
  return hasDuplicateValues(arrayMap(productCids, (cid) => String(cid).slice(0, 48)));
}

function isEmulatedProvenanceObject(obj) {
  if (!obj) return false;
  return Boolean(
    obj.emulatedProduct === true ||
    arrayIncludes(EMULATED_DRIVER_PROVENANCES, obj.driverProvenance) ||
    obj.harnessSubstrate === 'compiled-runtime-integration-benchmark' ||
    obj.executionPath === 'emulated-product-fixture',
  );
}

function isRequestEmulated(req) {
  if (isEmulatedProvenanceObject(req?.effectSummary)) return true;
  return arraySome(req?.attempts || [], isEmulatedProvenanceObject);
}

function hasFakeDriverOrEmulatedFlag(run) {
  if (isEmulatedProvenanceObject(run.correctness?.scenarioBVerification)) return true;
  if (isEmulatedProvenanceObject(run.measurementProvenance)) return true;
  return arraySome(run.observations?.requests || [], isRequestEmulated);
}

function checkEmulatedOrFixtureProduct(run, baseReasons) {
  const reasons = [];
  const hasFixtureHarnessOrHost = hasFixtureHarnessOrHostIdentity(run);
  const hasBadContainers = hasInvalidOrSyntheticContainerIds(run);
  const hasFixtureProd = hasFixtureProductIdentity(run);
  const hasEmulatedDriver = hasFakeDriverOrEmulatedFlag(run);

  if (hasFixtureHarnessOrHost || hasBadContainers || hasFixtureProd || hasEmulatedDriver) {
    reasons.push(
      baseReasons.EMULATED_PRODUCT,
      SCENARIO_B_ADMISSION_REASON.NO_PRODUCT_EXECUTION_OBSERVED,
    );
  }
  if (hasFixtureHarnessOrHost) reasons.push(baseReasons.HARNESS_MISMATCH);
  if (hasBadContainers || hasFixtureProd) reasons.push(baseReasons.PRODUCT_IDENTITY_MISMATCH);
  return reasons;
}

const ROLE_ENGINE_ALIGNMENT_VALIDATORS = objectFreeze({
  'postgres-primary': (_img, ver) => /PostgreSQL/iu.test(ver),
  'postgres-standby': (_img, ver) => /PostgreSQL/iu.test(ver),
  'valkey-cache': (img, ver) =>
    /(?:valkey|redis)/iu.test(`${img} ${ver}`) && !/PostgreSQL/iu.test(ver),
  'tidb': (img, ver) => /tidb/iu.test(`${img} ${ver}`) && !/PostgreSQL/iu.test(ver),
  'tikv': (img, ver) => /tikv/iu.test(`${img} ${ver}`) && !/PostgreSQL/iu.test(ver),
  'pd': (img, ver) =>
    /(?:^|\/|:|-|\b)(?:pd|pd-server)(?:$|\/|:|-|\b|\d)/iu.test(`${img} ${ver}`) &&
    !/PostgreSQL/iu.test(ver),
  'citus-coordinator': (img, ver) =>
    /citus/iu.test(`${img} ${ver}`) && /PostgreSQL/iu.test(ver),
  'citus-worker': (img, ver) =>
    /citus/iu.test(`${img} ${ver}`) && /PostgreSQL/iu.test(ver),
  'citus': (img, ver) =>
    /citus/iu.test(`${img} ${ver}`) && /PostgreSQL/iu.test(ver),
  'yugabyted-node': (img, ver) => /(?:yugabyte|-yb-)/iu.test(`${img} ${ver}`),
  'yugabytedb': (img, ver) => /(?:yugabyte|-yb-)/iu.test(`${img} ${ver}`),
  'ignite3-node': (img, ver) => /ignite/iu.test(`${img} ${ver}`) && !/PostgreSQL/iu.test(ver),
  'ignite': (img, ver) => /ignite/iu.test(`${img} ${ver}`) && !/PostgreSQL/iu.test(ver),
});

function isLagrangeComparatorImage(imgText, verText) {
  return COMPARATOR_IMAGE_TOKEN_PATTERN.test(imgText) ||
    COMPARATOR_VERSION_TOKEN_PATTERN.test(verText);
}

function productImageAndVersionText(product) {
  return {
    role: String(product?.role || ''),
    imgText: `${product?.imageRef || ''} ${product?.repoDigest || ''}`,
    verText: String(product?.reportedVersion || ''),
  };
}

function checkProductRoleEngineAlignment(product, baseReasons, reasons) {
  const {role, imgText, verText} = productImageAndVersionText(product);
  if (role === 'lagrange-node') {
    if (isLagrangeComparatorImage(imgText, verText)) {
      reasons.push(
        baseReasons.CANDIDATE_IMAGE_IS_COMPARATOR_IMAGE,
        baseReasons.PRODUCT_IDENTITY_MISMATCH,
      );
    }
    return;
  }
  const validator = Object.hasOwn(ROLE_ENGINE_ALIGNMENT_VALIDATORS, role) ?
    ROLE_ENGINE_ALIGNMENT_VALIDATORS[role] : null;
  if (validator && !validator(imgText, verText)) {
    reasons.push(baseReasons.PRODUCT_IDENTITY_MISMATCH);
  }
}

function hasRequiredRoleCounts(requiredContainerRoles, deploymentRoles, products) {
  return arrayEvery(requiredContainerRoles, (reqRole) => {
    const depCount = arrayFilter(deploymentRoles, (r) => r.role === reqRole.role).length;
    const prodCount = arrayFilter(products, (p) => p.role === reqRole.role).length;
    return depCount === reqRole.count && prodCount === reqRole.count;
  });
}

function checkRoleAndEngineConsistency(run, config, baseReasons) {
  if (!config) return [];
  const reasons = [];
  const mandatoryRoles = config.resourceAccounting?.mandatoryRoles || [];
  const allowedRoleNames = new Set(arrayMap(mandatoryRoles, (r) => r.role));
  const requiredContainerRoles = arrayFilter(
    mandatoryRoles,
    (r) => r.role !== 'app-risk-coordinator',
  );
  const deploymentRoles = run.deployment?.roles || [];
  const products = run.identity?.products || [];

  if (!hasRequiredRoleCounts(requiredContainerRoles, deploymentRoles, products)) {
    reasons.push(baseReasons.PRODUCT_IDENTITY_MISMATCH, baseReasons.TOPOLOGY_MISMATCH);
  }
  const isLagrangeTarget = allowedRoleNames.has('lagrange-node');
  const nodeProductCids = new Set(arrayMap(
    arrayFilter(products, (p) => p.role === 'lagrange-node'),
    (p) => p.containerId,
  ));
  const isUnexpectedDeploymentRole = (r) => {
    if (allowedRoleNames.has(r.role)) return false;
    return !(
      isLagrangeTarget &&
      r.role === 'sys-postgres-wire' &&
      nodeProductCids.has(r.containerId)
    );
  };
  if (arraySome(deploymentRoles, isUnexpectedDeploymentRole) ||
      arraySome(products, (p) => !allowedRoleNames.has(p.role))) {
    reasons.push(baseReasons.PRODUCT_IDENTITY_MISMATCH);
  }
  for (const product of products) {
    checkProductRoleEngineAlignment(product, baseReasons, reasons);
  }
  return reasons;
}

const STREAMING_VERIFICATION_CACHE = new Map();

function expectedRowCountForTable(dataset, sqlTable, dsKey) {
  if (dataset?.materialized === false) {
    return dataset.expectedTableRowCounts?.[sqlTable] ?? dataset.tableRowCounts?.[sqlTable];
  }
  return dataset?.tables?.[dsKey]?.length;
}

function observedTableRowsMatchDataset(observedRows, dataset) {
  if (!observedRows || typeof observedRows !== 'object') return false;
  return arrayEvery(TABLE_TO_DATASET_KEY, ([sqlTable, dsKey]) => {
    const expectedCount = expectedRowCountForTable(dataset, sqlTable, dsKey);
    return typeof expectedCount === 'number' &&
      observedRows[sqlTable] === expectedCount &&
      observedRows[sqlTable] > 0;
  });
}

function isAsyncCdcVerificationValid(verification, dataset, targetId) {
  if (targetId !== SCENARIO_B_TARGET_ID.PG_VALKEY_ASYNC_STREAM) return true;
  return (
    verification.cdcSlotPlugin === 'test_decoding' &&
    typeof verification.cdcDecodedChanges === 'number' &&
    verification.cdcDecodedChanges >= dataset.tableStats.totalEventRows &&
    verification.cdcDecodedChanges > 0 &&
    typeof verification.cdcStartLsn === 'string' &&
    verification.cdcStartLsn.length > 0 &&
    typeof verification.cdcEndLsn === 'string' &&
    verification.cdcEndLsn.length > 0 &&
    verification.cdcStartLsn !== verification.cdcEndLsn
  );
}

function isDatasetVerificationReadbackValid(verification, expectedVer, requiresValkey) {
  if (!verification) return false;
  const baseValid =
    verification.status === OLTP_DATASET_VERIFICATION_STATUS.VERIFIED &&
    verification.checksumSource === 'observed-storage-readback' &&
    verification.observedLogicalChecksum === expectedVer.expectedLogicalChecksum &&
    verification.expectedLogicalChecksum === expectedVer.expectedLogicalChecksum;
  if (!baseValid) return false;
  if (!requiresValkey) return true;
  return (
    verification.observedValkeyLogicalChecksum === expectedVer.expectedValkeyLogicalChecksum &&
    verification.expectedValkeyLogicalChecksum === expectedVer.expectedValkeyLogicalChecksum
  );
}

function isPreloadDataComplete(run, dataset, expectedVer, config) {
  const verification = run.deployment?.dataset?.verification;
  if (!verification) return false;
  if (run.correctness?.scenarioBVerification?.preloadVerified !== true) return false;
  if (!observedTableRowsMatchDataset(verification.observedTableRows, dataset)) return false;
  if (!isAsyncCdcVerificationValid(verification, dataset, run.targetId)) return false;
  const requiresValkey = Boolean(config?.adapters?.requiresCachePreloadVerification);
  return isDatasetVerificationReadbackValid(verification, expectedVer, requiresValkey);
}

function checkPreloadData(run, dataset, expectedVer, config) {
  return isPreloadDataComplete(run, dataset, expectedVer, config) ?
    [] : [SCENARIO_B_ADMISSION_REASON.PRELOAD_DATA_MISSING];
}

function snapshotChecksumMatchesExpected(snapshot, expectedVer, requiresValkey) {
  if (!snapshot || typeof snapshot !== 'object') return false;
  if (snapshot.checksumSource !== 'observed-storage-readback') return false;
  if (typeof snapshot.corruptedRowCount === 'number' && snapshot.corruptedRowCount > 0) {
    return false;
  }
  if (snapshot.logicalChecksum !== expectedVer.expectedLogicalChecksum) return false;
  return !requiresValkey ||
    snapshot.valkeyLogicalChecksum === expectedVer.expectedValkeyLogicalChecksum;
}

function isReconciledFinalStateValid(finalState, expectedVer, requiresValkey) {
  const before = finalState.before;
  const after = finalState.after;
  return Boolean(
    finalState.status === OLTP_RECONCILIATION_STATUS.RECONCILED &&
    isCanonical(before?.tableRows ?? null, after?.tableRows ?? null) &&
    snapshotChecksumMatchesExpected(before, expectedVer, requiresValkey) &&
    snapshotChecksumMatchesExpected(after, expectedVer, requiresValkey),
  );
}

function checkReadOnlyHistoryFinalState(run, expectedVer, config, baseReasons) {
  const finalState = run.correctness?.finalState ?? null;
  if (!finalState) return [baseReasons.FINAL_STATE_MISSING];
  const requiresValkey = Boolean(config?.adapters?.requiresCachePreloadVerification);
  return isReconciledFinalStateValid(finalState, expectedVer, requiresValkey) ?
    [] : [baseReasons.FINAL_STATE_UNRECONCILED];
}

function resolveAdmissionExpectedVerification(dataset) {
  if (dataset?.materialized !== false) {
    return computeExpectedDatasetVerification(dataset);
  }
  const cacheKey = String(dataset.datasetSha256 || '');
  if (cacheKey && STREAMING_VERIFICATION_CACHE.has(cacheKey)) {
    return STREAMING_VERIFICATION_CACHE.get(cacheKey);
  }
  const streamingVer = dataset.computeStreamingVerification();
  const expectedVer = objectFreeze({
    expectedTableRows: streamingVer.tableRowCounts,
    expectedLogicalChecksum: streamingVer.datasetDigest,
    expectedValkeyLogicalChecksum: null,
    streaming: true,
  });
  if (cacheKey) STREAMING_VERIFICATION_CACHE.set(cacheKey, expectedVer);
  return expectedVer;
}

function checkPreloadAndReadOnlyHistory(run, identity, config, baseReasons) {
  const expectedVer = resolveAdmissionExpectedVerification(identity.dataset);
  return [
    ...checkPreloadData(run, identity.dataset, expectedVer, config),
    ...checkReadOnlyHistoryFinalState(run, expectedVer, config, baseReasons),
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
  for (const id of warmup.warmupInvocationIds || []) addNonEmptyString(ids, id);
  for (const rec of warmup.records || []) addRecordIdentities(ids, rec);
  return ids;
}

function requestOverlapsWarmupIds(req, warmupIds) {
  if (req?.phase === 'warmup') return true;
  const eff = req?.effectSummary;
  const candidates = [req?.opId, eff?.requestId, eff?.invocationId, eff?.idempotencyKey];
  return arraySome(candidates, (id) => typeof id === 'string' && id !== '' && warmupIds.has(id));
}

function isWarmupEvidenceSufficient(run, warmupIds) {
  if (run.correctness?.scenarioBVerification?.warmupDistinctFromMeasurement !== true) {
    return false;
  }
  const plannedWarmupCount = Number(run.plan?.warmup?.operations ?? 0);
  return plannedWarmupCount <= 0 || warmupIds.size >= plannedWarmupCount;
}

function checkWarmupIdentityIsolation(run) {
  const warmupIds = collectWarmupIdentities(run.observations?.warmup);
  if (!isWarmupEvidenceSufficient(run, warmupIds)) {
    return [SCENARIO_B_ADMISSION_REASON.WARMUP_IDENTITY_REPLAYED];
  }
  const requests = run.observations?.requests || [];
  return arraySome(requests, (req) => requestOverlapsWarmupIds(req, warmupIds)) ?
    [SCENARIO_B_ADMISSION_REASON.WARMUP_IDENTITY_REPLAYED] : [];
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

function isSerialFanOut(effect, req) {
  if (effect.fanOutConcurrent !== true ||
      effect.serialFanOut === true ||
      effect.concurrencyMode !== 'concurrent-fan-out') {
    return true;
  }
  return !hasGenuineOverlappingFanOutStageSpans(effect.stageSpans, {
    executionMode: effect.executionMode,
    outerStartedAtMs: req?.executionStartedAtMs,
    outerEndedAtMs: req?.completedAtMs,
  });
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

function checkCompiledServiceEffectProvenance(effect, config, expectedStageCount, reasons, base) {
  if (config?.adapters?.requiresCompiledServiceInstall !== true) return;
  const hasArtifactDigest = SHA256_PREFIXED_PATTERN.test(
    String(effect.compiledServiceArtifactDigest || ''),
  );
  const hasManifestDigest = SHA256_PREFIXED_PATTERN.test(
    String(effect.compiledServiceManifestDigest || ''),
  );
  const hasServices = Array.isArray(effect.servicesInvoked) &&
    effect.servicesInvoked.length === expectedStageCount;
  if (!hasArtifactDigest || !hasManifestDigest || !hasServices) {
    reasons.push(
      base.COMPILED_RISK_SERVICE_MISSING,
      SCENARIO_B_ADMISSION_REASON.NO_PRODUCT_EXECUTION_OBSERVED,
    );
  }
}

function hasPositiveStatementCount(effect) {
  return typeof effect.executedProductStatementsCount === 'number' &&
    Number.isFinite(effect.executedProductStatementsCount) &&
    effect.executedProductStatementsCount > 0;
}

function isModelTimingSource(timingSource) {
  return timingSource === 'deterministic-contract-model' ||
    timingSource === 'local-oracle-plus-network-model';
}

function checkEffectPromiseAndOrigin(req, effect, reasons, baseReasons) {
  if (!Number.isFinite(req.completedAtMs) ||
      effect.unawaitedPromise === true ||
      effect.promiseState === 'pending') {
    reasons.push(SCENARIO_B_ADMISSION_REASON.UNAWAITED_ASYNC_PROMISE);
  }
  if (isEmulatedProvenanceObject(effect)) {
    reasons.push(
      baseReasons.EMULATED_PRODUCT,
      SCENARIO_B_ADMISSION_REASON.NO_PRODUCT_EXECUTION_OBSERVED,
    );
  }
  if (isModelTimingSource(effect.timingSource)) {
    reasons.push(
      baseReasons.LOCAL_ORACLE_NOT_COMPARISON_TARGET,
      SCENARIO_B_ADMISSION_REASON.NO_PRODUCT_EXECUTION_OBSERVED,
    );
  }
}

function checkEffectExecutionProvenance({
  req, effect, config, expectedStageCount, reasons, baseReasons,
}) {
  checkEffectPromiseAndOrigin(req, effect, reasons, baseReasons);
  if (!config || effect.executionMode !== config.executionMode) {
    reasons.push(SCENARIO_B_ADMISSION_REASON.NO_PRODUCT_EXECUTION_OBSERVED);
  }
  checkCompiledServiceEffectProvenance(
    effect, config, expectedStageCount, reasons, baseReasons,
  );
  if (!hasPositiveStatementCount(effect)) {
    reasons.push(SCENARIO_B_ADMISSION_REASON.NO_PRODUCT_EXECUTION_OBSERVED);
  }
  if (effect.preloadVerified !== true) {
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

function validateCommittedDecisionRequest({
  req, plannedOp, dataset, config, claim, reasons, baseReasons,
}) {
  const effect = req.effectSummary;
  if (!Array.isArray(req.attempts) || req.attempts.length === 0 ||
      !effect || typeof effect !== 'object') {
    reasons.push(SCENARIO_B_ADMISSION_REASON.NO_PRODUCT_EXECUTION_OBSERVED);
    return;
  }
  const expectedOracle = evaluateScenarioBRequestOracle(dataset, plannedOp);
  const expectedStageCount = objectKeys(expectedOracle.stageDigests).length;
  checkEffectExecutionProvenance({
    req, effect, config, expectedStageCount, reasons, baseReasons,
  });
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
  if (expectedOracle.actualGraphShape === 'fan-out' && isSerialFanOut(effect, req)) {
    reasons.push(SCENARIO_B_ADMISSION_REASON.SERIAL_FAN_OUT_EXECUTION);
  }
}

function requiresRemoteTrafficEvidence(run, claim) {
  const bVer = run.correctness?.scenarioBVerification;
  const subkind = String(claim?.subkind || run.subkind || '');
  return bVer?.remoteTrafficClaimed === true ||
    claim?.claimKind === 'rtt-sweep' ||
    /^rtt-/u.test(subkind);
}

function requiresMovementEvidence(run, claim) {
  const bVer = run.correctness?.scenarioBVerification;
  const subkind = String(claim?.subkind || run.subkind || '');
  return bVer?.movementClaimed === true ||
    claim?.claimKind === 'movement' ||
    /^(?:move-|during-move|pre-move|post-move)/u.test(subkind);
}

function checkRemoteTrafficAndMovementEvidence(run, claim) {
  const reasons = [];
  const bVer = run.correctness?.scenarioBVerification;
  const prov = run.measurementProvenance;
  if (requiresRemoteTrafficEvidence(run, claim)) {
    const hasPositiveTrafficEvidence =
      prov?.wireBytesSource === 'measured-transport-counters' &&
      bVer?.edgeCountersObserved === true;
    if (!hasPositiveTrafficEvidence) {
      reasons.push(SCENARIO_B_ADMISSION_REASON.UNOBSERVED_REMOTE_TRAFFIC_OR_MOVEMENT);
    }
  }
  if (requiresMovementEvidence(run, claim)) {
    const hasPositiveMovementEvidence =
      prov?.movementSource === 'live-partition-move' &&
      bVer?.movementSamplesObserved === true;
    if (!hasPositiveMovementEvidence) {
      reasons.push(SCENARIO_B_ADMISSION_REASON.UNOBSERVED_REMOTE_TRAFFIC_OR_MOVEMENT);
    }
  }
  return reasons;
}

function checkScenarioBRequests(run, identity, config, claim, baseReasons) {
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
        req, plannedOp: plannedOps[i], dataset: identity.dataset,
        config, claim, reasons, baseReasons,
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
  reasons.push(...checkEmulatedOrFixtureProduct(run, baseReasons));
  const {identity, config, reasons: planReasons} = checkScenarioBWorkloadAndPlan(run, baseReasons);
  reasons.push(...planReasons);
  if (config) reasons.push(...checkRoleAndEngineConsistency(run, config, baseReasons));
  if (!identity) return reasons;

  if (run.observations.runStatus === BENCHMARK_RUN_STATUS.COMPLETED) {
    reasons.push(
      ...checkPreloadAndReadOnlyHistory(run, identity, config, baseReasons),
      ...checkWarmupIdentityIsolation(run),
      ...checkRemoteTrafficAndMovementEvidence(run, claim),
      ...checkScenarioBRequests(run, identity, config, claim, baseReasons),
    );
  }
  return reasons;
}

export {
  SCENARIO_B_ADMISSION_REASON,
  checkScenarioB,
};
