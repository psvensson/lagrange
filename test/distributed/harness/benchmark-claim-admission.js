// Claim-specific admission (design note
// solve/quests/comparative-benchmark-evidence-repair/evidence/chain-design.md).
//
// Input: one advertised claim + the v2 run records + the campaign headers + the
// retained forensic (v1) records + the invalidation ledger. Output: one cell whose
// status is one of CLAIM_CELL_STATUS, with typed reasons, evidence pointers and
// metrics only for valid-observed and product-failure. Forensic records are never
// admitted; they only explain why a previously published value is withdrawn.
import {COMPARATIVE_PARITY_STATUS} from './comparative-efficiency-evidence-contract.js';
import {
  admitPartitionedNotExecutedRuns, isNotExecutedRun, partitionNotExecutedEntries,
} from './comparative-benchmark-campaign-fail-fast.js';
import {SCENARIO_B_ADMISSION_REASON, checkScenarioB} from './scenario-b-claim-admission.js';
import {
  getScenarioBConfiguration, isKnownScenarioBTargetId,
} from './scenario-b-configuration-registry.js';
import {resolveOltpBaselineConfig} from './oltp-baseline-workload.js';
import {OLTP_OPEN_LOOP_PROFILE} from './oltp-open-loop-step-owner.js';
import {OLTP_PAIRED_RETRY_POLICIES} from './oltp-paired-retry-owner.js';
import {isImageId} from './real-product-deployment-contract.js';
import {actualGitCommitOf, observedProductRevisionOf} from './real-product-identity.js';
import {
  CANONICAL_SCENARIO_A_CASE_PROOF_IDS, CANONICAL_SCENARIO_A_PROOF_IDS,
  OLTP_SCENARIO_A_SEMANTIC_GATE_STATUS as GATE_STATUS, OLTP_SCENARIO_A_PROOF_FAILURE_KIND,
  hasCanonicalScenarioACaseProofIds, hasExactCanonicalScenarioAProofIdSet,
  isCanonicalScenarioAProofId,
} from './oltp-scenario-a-semantic-gate.js';
import {
  OLTP_SCENARIO_A_SEMANTIC_PROFILES, hashScenarioASemanticProfile,
} from './oltp-scenario-a-semantic-profile.js';
import {
  OLTP_DATASET_VERIFICATION_STATUS, OLTP_RECONCILIATION_STATUS, reconcileOltpTableRows,
} from './benchmark-oltp-state-reconciliation.js';
import {
  FAILURE_CLASS, OPERATION_OUTCOME, computeExecutedOperationsDigest,
} from './benchmark-operation-outcome.js';
import {
  BENCHMARK_RUN_STATUS, describeBenchmarkWorkloadIdentity,
} from './benchmark-scenario-a-run.js';
import {
  BENCHMARK_PROFILE_CLASS, isBenchmarkDispatchRefusal, resolveBenchmarkWorkloadProfile,
} from './benchmark-workload-dispatch.js';
import {
  BENCHMARK_SCENARIO, CLOSURE_STATUS, DEPLOYMENT_EVENT_KIND, EXECUTION_TARGET, READINESS_STATE,
  TARGET_DURABILITY_CONTRACT, computeRawObservationRunDigest, computeRunObservationsDigest,
  hasDurabilityRestartEvidence, hasPositiveFaultTargetDeploymentJoin, isContentIdentity,
  isDurabilityProofCase, validateCampaignHeader, validateCanonicalDurabilityCaseRecord,
  validateCanonicalSemanticGateCaseRecord, validateRunRecord,
} from './raw-observation-record.js';
import {
  CAPACITY_BOUND_KIND, countsOnlyRunMetrics as countsOnly, deriveRunMetrics, dispersionByRate,
  evaluateCapacitySloAdmission, groupEntriesByCohort, matchesClaimRunSelection,
  sumRunAccountings as sumAccounting, verifyCrossArmCohortComparability,
} from './raw-observation-metrics.js';
import {serializeJsonData} from '../../../src/utils/canonical-json-data.js';
import {SCENARIO_OUTCOME} from './scenario-outcome.js';
import {readinessDenialOf} from './benchmark-readiness-denial.js';

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayFind = Function.call.bind(Array.prototype.find);
const arrayEvery = Function.call.bind(Array.prototype.every);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySome = Function.call.bind(Array.prototype.some);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const jsonStringify = JSON.stringify;

const CLAIM_CELL_STATUS = Object.freeze({
  VALID_OBSERVED: 'valid-observed',
  PRODUCT_FAILURE: 'product-failure',
  INVALID_MEASUREMENT: 'invalid-measurement',
  BLOCKED: 'blocked',
  UNSUPPORTED: 'unsupported',
  NOT_MEASURED: 'not-measured',
});

const METRIC_BEARING_STATUSES = Object.freeze([
  CLAIM_CELL_STATUS.VALID_OBSERVED,
  CLAIM_CELL_STATUS.PRODUCT_FAILURE,
]);

// Each claim kind needs its own observed record kind; throughput admission does
// not admit recovery, placement, freshness or survivability.
const CLAIM_KIND = Object.freeze({
  THROUGHPUT: 'throughput',
  DECISION_THROUGHPUT: 'decision-throughput',
  FRESHNESS: 'freshness',
  BACKFILL: 'backfill',
  RECOVERY: 'recovery',
  SCALEOUT: 'scaleout',
  PLACEMENT: 'placement',
  PARTITION_SWEEP: 'partition-sweep',
  RTT_SWEEP: 'rtt-sweep',
  WORKING_SET: 'working-set',
  MOVEMENT: 'movement',
  PHASE_BREAKDOWN: 'phase-breakdown',
});

// Claim kinds whose observation and admission path exist today.
const ADMISSIBLE_CLAIM_KINDS = Object.freeze([
  CLAIM_KIND.THROUGHPUT,
  CLAIM_KIND.DECISION_THROUGHPUT,
]);

// One reason vocabulary for admission cells and invalidation-ledger entries. A
// missing witness is named by its own reason code.
const ADMISSION_REASON = Object.freeze({
  ...SCENARIO_B_ADMISSION_REASON,
  NO_OBSERVATION: 'no-observation',
  FORENSIC_RECORD: 'forensic-record-not-admissible',
  CLAIM_KIND_NOT_OBSERVED: 'claim-kind-observation-missing',
  RAW_DIGEST_MISMATCH: 'raw-digest-mismatch',
  CAMPAIGN_HEADER_MISSING: 'campaign-header-missing',
  IDENTITY_MISSING: 'identity-missing',
  IDENTITY_MISMATCH: 'identity-mismatch',
  HARNESS_MISMATCH: 'harness-mismatch',
  CHECKOUT_DIRTY: 'checkout-dirty',
  IDENTITY_NOT_RUNNING: 'identity-not-running',
  IDENTITY_CHANGED_DURING_WINDOW: 'identity-changed-during-window',
  PRODUCT_IDENTITY_MISMATCH: 'product-identity-mismatch',
  PRODUCT_IDENTITY_UNVERIFIED: 'product-identity-unverified',
  CANDIDATE_IMAGE_IS_COMPARATOR_IMAGE: 'candidate-image-is-comparator-image',
  RESTART_DURING_WINDOW: 'restart-during-window',
  ENDPOINT_NOT_BOUND: 'endpoint-not-bound',
  LOAD_GENERATOR_ON_PRODUCT_HOST: 'load-generator-on-product-host',
  CLOSURE_INCOMPLETE: 'closure-incomplete',
  WRONG_DISPATCH_FAMILY: 'wrong-dispatch-family',
  NON_CANONICAL_WORKLOAD: 'non-canonical-workload',
  WORKLOAD_PROFILE_MISMATCH: 'workload-profile-mismatch',
  WORKLOAD_IDENTITY_MISMATCH: 'workload-identity-mismatch',
  EXECUTED_OPERATIONS_MISMATCH: 'executed-operations-mismatch',
  PLANNED_COUNTS_MISMATCH: 'planned-counts-mismatch',
  SEMANTIC_PROFILE_MISMATCH: 'semantic-profile-mismatch',
  READINESS_UNVERIFIED: 'readiness-unverified',
  READINESS_EXHAUSTED: 'readiness-exhausted',
  DATASET_UNVERIFIED: 'dataset-unverified',
  FINAL_STATE_MISSING: 'final-state-missing',
  FINAL_STATE_UNRECONCILED: 'final-state-unreconciled',
  UNRESOLVED_EFFECTS_OBSERVED: 'unresolved-effects-observed',
  CORRECTNESS_FAILURES_OBSERVED: 'correctness-failures-observed',
  SEMANTIC_GATE_MISSING: 'semantic-gate-missing',
  SEMANTIC_GATE_CLIENT_MISSING: 'semantic-gate-client-missing',
  SEMANTIC_GATE_NOT_PASSED: 'semantic-gate-not-passed',
  SEMANTIC_GATE_UNBOUND: 'semantic-gate-unbound',
  SEMANTIC_GATE_FAILED: 'semantic-gate-failed',
  SEMANTIC_GATE_INCOMPLETE: 'semantic-gate-incomplete',
  SWEEP_PLAN_MISSING: 'sweep-plan-missing',
  WARMUP_PLAN_MISMATCH: 'warmup-plan-mismatch',
  DATASET_PREPARATION_FAILED: 'dataset-preparation-failed',
  SETUP_HARNESS_FAULT: 'setup-harness-fault',
  WARMUP_FAILED: 'warmup-failed',
  WATCHDOG_STOPPED: 'watchdog-stopped',
  TOPOLOGY_MISMATCH: 'topology-mismatch',
  DELAY_OR_BYTE_FORMULA: 'delay-or-byte-formula',
  MIXED_CAMPAIGN: 'mixed-campaign',
  MIXED_PROFILE: 'mixed-profile',
  DUPLICATE_CLAIM: 'duplicate-claim',
  NO_ISSUED_OPERATIONS: 'no-issued-operations',
  NO_COMMITTED_OPERATIONS: 'no-committed-operations',
  INSUFFICIENT_SAMPLES: 'insufficient-samples',
  SMOKE_PROFILE: 'smoke-profile-no-capacity-claim',
  LABEL_NOT_OBSERVED: 'label-not-observed',
  COMPILED_RISK_SERVICE_MISSING: 'compiled-risk-service-missing',
  ASYNC_STREAM_CANNOT_SERVE_FRESH_READ: 'async-stream-cannot-serve-0ms-freshness',
  TIMEOUT_COUNTED_AS_SUCCESS: 'timeout-counted-as-success',
  HEALTH_SUBSTITUTE: 'health-substitute',
  UNVERIFIED_RESPONSE_ENVELOPE: 'unverified-response-envelope',
  CONSTANT_PHASE_OR_BYTE: 'constant-phase-or-byte',
  LABEL_HASH_IDENTITY: 'label-hash-identity',
  CLOSED_LOOP_THROUGHPUT: 'closed-loop-throughput',
  FRESHNESS_NOT_OBSERVED: 'freshness-not-observed',
  EMULATED_PRODUCT: 'emulated-product',
  LOCAL_ORACLE_NOT_COMPARISON_TARGET: 'local-oracle-not-comparison-target',
  FABRICATED_HISTORY_METRICS: 'fabricated-history-metrics',
  RESEARCH_PROFILE_NOT_ADMISSIBLE: 'research-profile-not-admissible',
  NOT_EXECUTED: 'not-executed',
});

// The gate stage's event for a system the chain has no gate client for
// (comparative-benchmark-semantic-gate.js EVENT.NOT_RUN).
const GATE_NOT_RUN_EVENT = 'semantic-gate-not-run';

// Reasons that explain a valid or product-failure cell without blocking admission.
const NON_BLOCKING_REASONS = Object.freeze([
  ADMISSION_REASON.SEMANTIC_GATE_FAILED,
  ADMISSION_REASON.SEMANTIC_GATE_INCOMPLETE,
  ADMISSION_REASON.UNRESOLVED_EFFECTS_OBSERVED,
]);

// A run that stopped before or during its window is a visible product failure,
// never a measurement and never hidden.
const STOPPED_RUN_REASON = Object.freeze({
  [BENCHMARK_RUN_STATUS.SETUP_FAILED]: ADMISSION_REASON.DATASET_PREPARATION_FAILED,
  [BENCHMARK_RUN_STATUS.WARMUP_FAILED]: ADMISSION_REASON.WARMUP_FAILED,
  [BENCHMARK_RUN_STATUS.SEED_UNVERIFIED]: ADMISSION_REASON.DATASET_UNVERIFIED,
  [BENCHMARK_RUN_STATUS.WATCHDOG_STOPPED]: ADMISSION_REASON.WATCHDOG_STOPPED,
});

const REASON_PREFIX = Object.freeze({
  RECORD_REJECTED: 'record-rejected:',
  INVALIDATED: 'invalidated:',
});

// Preregistered statistical sufficiency for capacity metrics (committedPerSec and
// latency quantiles). The paired sweep plan already requires an even repetition
// count >= 2 (oltp-paired-sweep-plan.js normalizeRepetitions); no existing owner
// fixed a minimum committed count, so this rule states it: nearest-rank p99 over
// fewer than 100 samples is the sample maximum, not a p99.
const SUFFICIENCY_RULE = Object.freeze({
  id: 'comparative-capacity-sufficiency-v1',
  minCommittedPerRun: 100,
  minRepetitionsPerRate: 2,
});

// One mapping table between the neighbouring vocabularies and the cell status.
// `null` means "not a cell status by itself: admission decides from the record".
const CELL_STATUS_MAPPING = Object.freeze({
  scenarioOutcome: Object.freeze({
    [SCENARIO_OUTCOME.PASSED]: null,
    [SCENARIO_OUTCOME.FAILED]: CLAIM_CELL_STATUS.INVALID_MEASUREMENT,
    [SCENARIO_OUTCOME.REFUSED]: CLAIM_CELL_STATUS.BLOCKED,
  }),
  comparativeParityStatus: Object.freeze({
    [COMPARATIVE_PARITY_STATUS.PASS]: null,
    [COMPARATIVE_PARITY_STATUS.FAIL]: CLAIM_CELL_STATUS.PRODUCT_FAILURE,
    [COMPARATIVE_PARITY_STATUS.NOT_MEASURED]: CLAIM_CELL_STATUS.NOT_MEASURED,
  }),
  // incomplete is admissible only for a smoke run (with a stated reason).
  semanticGateStatus: Object.freeze({
    [GATE_STATUS.PASSED]: null,
    [GATE_STATUS.FAILED]: CLAIM_CELL_STATUS.PRODUCT_FAILURE,
    [GATE_STATUS.INCOMPLETE]: CLAIM_CELL_STATUS.INVALID_MEASUREMENT,
  }),
  // Operation outcomes are accounting counts inside a cell, never a cell status.
  operationOutcome: Object.freeze(Object.fromEntries(
    arrayMap(Object.values(OPERATION_OUTCOME), (o) => [o, null]))),
});

const FORMULA_PATTERNS = Object.freeze([
  /stages\s*\*\s*oneWayMs/iu,
  /execMs\s*\+\s*stages/iu,
  /stages\s*\*\s*\d+/iu,
  /\d+\s*\*\s*stages/iu,
  /delayFormula|bytesFormula|hasDelayFormula/u,
]);
const WINDOW_BREAKING_EVENTS = Object.freeze([
  DEPLOYMENT_EVENT_KIND.RESTART,
  DEPLOYMENT_EVENT_KIND.IMAGE_CHANGE,
]);

function unique(values) {
  return [...new Set(values)].sort();
}

// ---- forensic records and the invalidation ledger ----

function invalidationsCovering(entry, invalidations) {
  return arrayFilter(invalidations, (inv) => {
    const scope = inv.scope;
    if (scope.file !== entry.file) return false;
    if (scope.campaignGitCommit !== null && scope.campaignGitCommit !== entry.campaignGitCommit) {
      return false;
    }
    return scope.receiptIds === 'all' || arrayIncludes(scope.receiptIds, entry.recordId);
  });
}

function invalidationReasons(covering) {
  const reasons = [];
  const defectIds = [];
  for (const inv of covering) {
    reasons.push(`${REASON_PREFIX.INVALIDATED}${inv.id}`, ...inv.reasons);
    defectIds.push(...inv.defectIds);
  }
  return {reasons, defectIds};
}

function forensicEvidence(claim, retainedReferences, invalidations) {
  const wanted = claim.forensicReceiptIds || [];
  const matched = arrayFilter(retainedReferences, (f) => arrayIncludes(wanted, f.recordId));
  const reasons = [];
  const defectIds = [];
  const pointers = arrayMap(matched, (f) => {
    const covering = invalidationsCovering({
      file: f.file, campaignGitCommit: f.campaignGitCommit, recordId: f.recordId,
    }, invalidations);
    const explained = invalidationReasons(covering);
    reasons.push(...explained.reasons);
    defectIds.push(...explained.defectIds);
    return {
      file: f.file,
      receiptId: f.recordId,
      rawObservationsDigest: f.rawObservationsDigest,
      invalidationIds: arrayMap(covering, (inv) => inv.id),
    };
  });
  return {pointers, reasons, defectIds};
}

// ---- v2 run checks ----

// Image ids the header pins for more than one product family: a comparator arm
// that runs the candidate's image (or the reverse) is not a comparison.
// Content pinned for two product families: a candidate image is a comparator's.
function sharedContentIdentities(pins) {
  const families = new Map();
  for (const pin of pins) {
    families.set(pin.contentIdentity,
      new Set([...(families.get(pin.contentIdentity) || []), pin.product]));
  }
  return new Set(arrayMap(arrayFilter([...families.entries()], ([, f]) => f.size > 1),
    ([contentIdentity]) => contentIdentity));
}

function hasContentIdentity(subject) {
  return isContentIdentity(subject?.contentIdentity);
}

function nonEmptyTextOrNull(value) {
  return typeof value === 'string' && value !== '' ? value : null;
}

function bootedSrcFingerprintOf(subject) {
  if (!subject || typeof subject !== 'object') return null;
  const boot = subject.bootProvenance;
  const raw = boot && typeof boot === 'object' ?
    boot.bootedSrcFingerprint : subject.bootedSrcFingerprint;
  return nonEmptyTextOrNull(raw);
}

function hasBootFingerprintMismatch(product, pin) {
  const pinFp = bootedSrcFingerprintOf(pin);
  const prodFp = bootedSrcFingerprintOf(product);
  if ((pinFp !== null || prodFp !== null) && pinFp !== prodFp) return true;
  const boot = product.bootProvenance;
  if (!boot || typeof boot !== 'object') return false;
  const expectedFp = nonEmptyTextOrNull(boot.expectedSrcFingerprint);
  if (expectedFp !== null && prodFp !== expectedFp) return true;
  return boot.srcFingerprintMatches === false;
}

function hasBootGitCommitMismatch(product, run) {
  const boot = product.bootProvenance;
  if (!boot || typeof boot !== 'object') return false;
  const bootCommit = nonEmptyTextOrNull(boot.gitCommit);
  return bootCommit !== null && bootCommit !== run.identity.harness.gitCommit;
}

function checkBootProvenanceAgainstPin(product, pin, run) {
  const reasons = [];
  if (hasBootFingerprintMismatch(product, pin)) {
    reasons.push(ADMISSION_REASON.PRODUCT_IDENTITY_MISMATCH);
  }
  if (hasBootGitCommitMismatch(product, run)) {
    reasons.push(ADMISSION_REASON.HARNESS_MISMATCH);
  }
  return reasons;
}

function isFixtureImageRef(imageRef) {
  return /^example\/.*:fixture$/u.test(String(imageRef || ''));
}

function isFixtureReportedVersion(version) {
  return /^0\.0\.0-fixture-/u.test(String(version || ''));
}

function isSyntheticProvenanceKind(kind) {
  return kind === 'fixture' || kind === 'emulated';
}

function hasEmulatedBooleanFlag(subject) {
  return Boolean(subject && (subject.emulated === true || subject.fixture === true));
}

function isEmulatedOrFixtureFlagged(product, run) {
  if (hasEmulatedBooleanFlag(product) || hasEmulatedBooleanFlag(run)) return true;
  if (/^(?:fixture|emulated|mock|synthetic):/iu.test(String(product.provenance || ''))) {
    return true;
  }
  return isSyntheticProvenanceKind(run.provenance?.kind) ||
    isSyntheticProvenanceKind(run.deployment?.provenance?.kind);
}

function isLocalOracleEvidence(product, run) {
  return run.evidenceSource?.kind === 'local-oracle-plus-network-model' ||
    /^local-oracle:/iu.test(String(product.provenance || ''));
}

function hasMismatchedProductProvenanceText(product) {
  const prov = nonEmptyTextOrNull(product.provenance);
  if (prov === null) return false;
  const expectedProv = product.repoDigest === null ?
    `loaded:${product.imageId}` : `registry:${product.repoDigest}`;
  return prov !== expectedProv;
}

function isClaimedPhysicalRun(run) {
  return run.executionTarget === EXECUTION_TARGET.GCP ||
    run.provenance?.executionClass === 'physical' ||
    run.deployment?.provenance?.executionClass === 'physical';
}

function hasInconsistentFixtureIdentity(product, run) {
  const hasVer = nonEmptyTextOrNull(product.reportedVersion) !== null;
  const fixtureImg = isFixtureImageRef(product.imageRef);
  const fixtureVer = isFixtureReportedVersion(product.reportedVersion);
  if (!fixtureImg && !fixtureVer) return false;
  return (hasVer && fixtureImg !== fixtureVer) || isClaimedPhysicalRun(run);
}

function checkProductProvenanceConsistency(product, run) {
  const reasons = [];
  if (isEmulatedOrFixtureFlagged(product, run) || hasInconsistentFixtureIdentity(product, run)) {
    reasons.push(ADMISSION_REASON.EMULATED_PRODUCT);
  }
  if (isLocalOracleEvidence(product, run)) {
    reasons.push(ADMISSION_REASON.LOCAL_ORACLE_NOT_COMPARISON_TARGET);
  }
  if (hasMismatchedProductProvenanceText(product)) {
    reasons.push(ADMISSION_REASON.PRODUCT_IDENTITY_MISMATCH);
  }
  return reasons;
}

// Every product the run inspected must run the content the campaign pinned for
// its target and role, and report the pinned version (null only where the pin
// recorded the product's unanswered version). Image id, repo digest, image
// store and provenance differ across Docker image stores: recorded, never
// compared (coordinator decision 1, 2026-11-02).
function checkPinnedProducts(run, pins) {
  const reasons = [];
  const shared = sharedContentIdentities(pins);
  for (const product of run.identity.products) {
    const pin = arrayFind(pins, (p) => p.targetId === run.targetId && p.role === product.role);
    if (!pin || !hasContentIdentity(pin) || !hasContentIdentity(product)) {
      reasons.push(ADMISSION_REASON.PRODUCT_IDENTITY_UNVERIFIED);
      continue;
    }
    if (pin.contentIdentity !== product.contentIdentity ||
        pin.reportedVersion !== product.reportedVersion) {
      reasons.push(ADMISSION_REASON.PRODUCT_IDENTITY_MISMATCH);
    }
    reasons.push(...checkBootProvenanceAgainstPin(product, pin, run));
    if (shared.has(product.contentIdentity)) {
      reasons.push(ADMISSION_REASON.CANDIDATE_IMAGE_IS_COMPARATOR_IMAGE);
    }
  }
  return reasons;
}

function loadGeneratorCheckoutCommit(run) {
  const checkout = run.deployment?.loadGenerator?.checkout;
  if (!checkout || typeof checkout !== 'object') return null;
  return nonEmptyTextOrNull(checkout.gitCommit) || nonEmptyTextOrNull(checkout.commit);
}

function matchesHeaderHarnessIdentity(run, header) {
  const harness = run.identity.harness;
  const lgCommit = loadGeneratorCheckoutCommit(run);
  return harness.gitCommit === header.harness.gitCommit &&
    (lgCommit === null || lgCommit === harness.gitCommit) &&
    harness.driverSourceSha256 === header.harness.driverSourceSha256 &&
    harness.adapterIds.length > 0 &&
    !arraySome(harness.adapterIds, (id) => !arrayIncludes(header.harness.adapterIds, id));
}

// Same harness: same commit and executed-driver digest as the campaign header,
// the run's adapters within the header's union over all arms, and neither
// checkout dirty (a dirty checkout is its own typed fact). The campaign itself
// (manifest, execution target) must match as well.
function checkIdentityAgainstHeader(run, header) {
  if (!header) return [ADMISSION_REASON.CAMPAIGN_HEADER_MISSING];
  try {
    validateCampaignHeader(header);
  } catch (err) {
    return [`${REASON_PREFIX.RECORD_REJECTED}${err.code}`];
  }
  const reasons = [];
  if (run.identity.harness.checkoutDirty !== false || header.harness.checkoutDirty !== false) {
    reasons.push(ADMISSION_REASON.CHECKOUT_DIRTY);
  }
  if (!matchesHeaderHarnessIdentity(run, header)) {
    reasons.push(ADMISSION_REASON.HARNESS_MISMATCH);
  }
  if (run.plan.manifestDigest !== header.manifestDigest ||
      run.executionTarget !== header.executionTarget) {
    reasons.push(ADMISSION_REASON.IDENTITY_MISMATCH);
  }
  return [...reasons, ...checkPinnedProducts(run, header.products)];
}

function productKey(product) {
  const fp = bootedSrcFingerprintOf(product) ?? '';
  return `${product.host}|${product.containerId}|${product.imageId}|${product.startedAt}|${fp}`;
}

function checkProducts(run) {
  const reasons = [];
  const running = new Set(arrayMap(run.deployment.roles, (r) => `${r.host}|${r.containerId}`));
  const after = new Set(arrayMap(run.identity.productsAfterWindow, productKey));
  for (const product of run.identity.products) {
    if (!isImageId(product.imageId) || !hasContentIdentity(product)) {
      reasons.push(ADMISSION_REASON.IDENTITY_MISSING);
    }
    if (!running.has(`${product.host}|${product.containerId}`)) {
      reasons.push(ADMISSION_REASON.IDENTITY_NOT_RUNNING);
    }
    if (!after.has(productKey(product))) {
      reasons.push(ADMISSION_REASON.IDENTITY_CHANGED_DURING_WINDOW);
    }
    reasons.push(...checkProductProvenanceConsistency(product, run));
  }
  if (run.identity.productsAfterWindow.length !== run.identity.products.length) {
    reasons.push(ADMISSION_REASON.IDENTITY_CHANGED_DURING_WINDOW);
  }
  return reasons;
}

function hasWindow(run) {
  return run.observations.runStatus === BENCHMARK_RUN_STATUS.COMPLETED ||
    run.observations.runStatus === BENCHMARK_RUN_STATUS.WATCHDOG_STOPPED;
}

// Counts keyed by operation kind, keys sorted, zero counts omitted, so a planned
// and an executed slice compare as one canonical value.
function sortedCounts(counts) {
  return Object.fromEntries(arrayFilter(Object.entries(counts).sort(),
    ([, n]) => n !== 0));
}

function kindCounts(requests) {
  const counts = Object.fromEntries(arrayMap([...new Set(arrayMap(requests,
    (r) => r.operationKind))], (kind) => [kind, 0]));
  for (const r of requests) counts[r.operationKind] += 1;
  return sortedCounts(counts);
}

function checkPlannedSlice(run) {
  const requests = run.observations.requests;
  const reasons = [];
  if (run.plan.operationSliceDigest !== run.observations.executedOperationsDigest) {
    reasons.push(ADMISSION_REASON.EXECUTED_OPERATIONS_MISMATCH);
  }
  if (jsonStringify(kindCounts(arrayFilter(requests,
    (r) => r.outcome !== OPERATION_OUTCOME.UNISSUED))) !==
      jsonStringify(sortedCounts(run.plan.plannedOperationCounts))) {
    reasons.push(ADMISSION_REASON.PLANNED_COUNTS_MISMATCH);
  }
  return reasons;
}

// Every attempt that reached a connection names the deployment's endpoint. An
// attempt the run watchdog closed has no answer and records no endpoint.
function attemptsBoundTo(request, endpointText) {
  return arrayEvery(request.attempts, (a) => (a.closedByWatchdog === true ?
    a.endpoint === null : a.endpoint === endpointText));
}

// The endpoint is a recorded role's container and every attempt used it. A
// deployment exhausted before naming its endpoint (the validator admits null
// only then) is bound only while no request was issued.
function endpointBound(run) {
  const endpoint = run.deployment.endpoint;
  const requests = run.observations.requests;
  if (endpoint === null) {
    return !arraySome(requests, (r) => r.outcome !== OPERATION_OUTCOME.UNISSUED);
  }
  const endpointText = `${endpoint.host}:${endpoint.port}`;
  return arraySome(run.deployment.roles, (r) =>
    r.containerId === endpoint.containerId && r.host === endpoint.host) &&
    !arraySome(requests, (r) => !attemptsBoundTo(r, endpointText));
}

function checkExecution(run) {
  const reasons = [];
  const deployment = run.deployment;
  if (!endpointBound(run)) reasons.push(ADMISSION_REASON.ENDPOINT_NOT_BOUND);
  if (arraySome(deployment.roles, (r) => r.host === deployment.loadGenerator.host)) {
    reasons.push(ADMISSION_REASON.LOAD_GENERATOR_ON_PRODUCT_HOST);
  }
  if (arraySome(deployment.events, (e) => arrayIncludes(WINDOW_BREAKING_EVENTS, e.kind))) {
    reasons.push(ADMISSION_REASON.RESTART_DURING_WINDOW);
  }
  if (deployment.closure.status !== CLOSURE_STATUS.COMPLETE) {
    reasons.push(ADMISSION_REASON.CLOSURE_INCOMPLETE);
  }
  if (run.observations.runStatus === BENCHMARK_RUN_STATUS.SETUP_FAILED &&
      (run.observations.setup.failureClass === FAILURE_CLASS.HARNESS_FAULT ||
       run.observations.setup.failureClass === 'infrastructure_error')) {
    reasons.push(ADMISSION_REASON.SETUP_HARNESS_FAULT);
  }
  if (!hasWindow(run)) return reasons;
  if (computeExecutedOperationsDigest(run.observations.requests) !==
      run.observations.executedOperationsDigest) {
    reasons.push(ADMISSION_REASON.EXECUTED_OPERATIONS_MISMATCH);
  }
  if (run.observations.runStatus === BENCHMARK_RUN_STATUS.COMPLETED) {
    reasons.push(...checkPlannedSlice(run));
  }
  return reasons;
}

// The scale of the executed workload, by the workload owner's own resolution.
function workloadScaleOf(run) {
  return resolveOltpBaselineConfig(run.plan.workload).scale;
}

// Final-state reconciliation (model challenge amendment 1): the reconciliation
// owner's verdict, recomputed from the record's row counts and requests, must be
// the verdict the run recorded, and either exact or within what the unresolved
// requests could have applied (a note). A record the owner cannot reconcile
// (a row or effect that is not a count) is unreconciled.
function checkFinalState(run) {
  const finalState = run.correctness.finalState;
  if (!finalState) return [ADMISSION_REASON.FINAL_STATE_MISSING];
  let verdict;
  try {
    verdict = reconcileOltpTableRows(run.observations.requests, finalState.before.tableRows,
      finalState.after.tableRows, workloadScaleOf(run));
  } catch {
    return [ADMISSION_REASON.FINAL_STATE_UNRECONCILED];
  }
  if (verdict.status !== finalState.status) return [ADMISSION_REASON.FINAL_STATE_UNRECONCILED];
  if (verdict.status === OLTP_RECONCILIATION_STATUS.RECONCILED) return [];
  return verdict.status === OLTP_RECONCILIATION_STATUS.UNRESOLVED_EFFECTS_OBSERVED ?
    [ADMISSION_REASON.UNRESOLVED_EFFECTS_OBSERVED] :
    [ADMISSION_REASON.FINAL_STATE_UNRECONCILED];
}

function createDeploymentBindingMatcher(run) {
  const endpoint = run.deployment.endpoint;
  const product = arrayFind(run.identity.products,
    (p) => p.containerId === endpoint.containerId);
  const expectedEndpoint = `${endpoint.host}:${endpoint.port}`;
  const productImageId = product?.imageId;
  return (b) => Boolean(b) &&
    b.campaignId === run.campaignId &&
    b.containerId === endpoint.containerId &&
    b.imageId === productImageId &&
    b.endpoint === expectedEndpoint;
}

function gateCaseBindingsHold(cases, matches) {
  if (!Array.isArray(cases)) return true;
  for (const c of cases) {
    if (c.binding && !matches(c.binding)) return false;
  }
  return true;
}

function gateBindingHolds(run, binding, gate = null) {
  if (!binding) return false;
  const matches = createDeploymentBindingMatcher(run);
  if (!matches(binding)) return false;
  const checkedGate = gate || run.correctness?.semanticGate;
  if (!checkedGate) return true;
  if (Array.isArray(checkedGate.bindings) && !arrayEvery(checkedGate.bindings, matches)) {
    return false;
  }
  return gateCaseBindingsHold(checkedGate.cases, matches);
}

const DURABILITY_PROOF_ID_SET = Object.freeze([
  'isolation:atomicCommitRequired',
  'isolation:successfulCommitDurable',
]);

function claimsDurabilityProofIdsInPassed(gate) {
  return Array.isArray(gate.passed) &&
    arraySome(gate.passed, (id) => arrayIncludes(DURABILITY_PROOF_ID_SET, id));
}

function isMissingRequiredCasesOnPassedGate(gate) {
  const missingCases = !Array.isArray(gate.cases) || gate.cases.length === 0;
  return missingCases &&
    (gate.status === GATE_STATUS.PASSED || claimsDurabilityProofIdsInPassed(gate));
}

function isPlainRecordObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isAdmissibleAwardedCase(proofCase, run = null) {
  return validateCanonicalSemanticGateCaseRecord(proofCase, run).valid;
}

function awardedProofIds(gate, run = null) {
  if (!gate) return [];
  if (!Array.isArray(gate.cases)) {
    if (isMissingRequiredCasesOnPassedGate(gate)) return [];
    return Array.isArray(gate.passed) ? [...gate.passed].sort() : [];
  }
  const passedIds = new Set();
  for (const c of gate.cases) {
    if (!isAdmissibleAwardedCase(c, run)) continue;
    for (const id of c.proofIds || []) {
      if (isCanonicalScenarioAProofId(id)) passedIds.add(id);
    }
  }
  return [...passedIds].sort();
}

// Capacity runs need a passed gate; a smoke run may carry an incomplete gate,
// which the cell then states. A gate whose proofs are not bound to this run's
// deployment is refused.
// The gate's per-case failure kinds as detail reasons (coordinator decision 4,
// 2026-11-02): `semantic-gate-failed:<case>` for a product anomaly,
// `semantic-gate-incomplete:<case>:<kind>` for evidence not obtained or a
// probe that does not apply. They explain the gate status; they never decide it.
function gateCaseReasons(gate) {
  const kinds = Array.isArray(gate.failureKinds) ? gate.failureKinds : [];
  const anomaly = OLTP_SCENARIO_A_PROOF_FAILURE_KIND.PRODUCT_ANOMALY;
  return arrayMap(kinds, (entry) => (entry.kind === anomaly ?
    `${ADMISSION_REASON.SEMANTIC_GATE_FAILED}:${entry.caseId}` :
    `${ADMISSION_REASON.SEMANTIC_GATE_INCOMPLETE}:${entry.caseId}:${entry.kind}`));
}

function missingSemanticGateReasons(run) {
  // The chain has no gate client for this system (the gate stage said so):
  // the claim is unsupported, naming the missing client (decision 1,
  // 2026-11-02); a gate record that is simply absent stays missing.
  const notRun = arrayFind(run.harnessEvents || [],
    (event) => event.kind === GATE_NOT_RUN_EVENT && typeof event.missingClient === 'string');
  return [notRun ? `${ADMISSION_REASON.SEMANTIC_GATE_CLIENT_MISSING}:${notRun.missingClient}` :
    ADMISSION_REASON.SEMANTIC_GATE_MISSING];
}

function gateCasesRequireBlockingReason(gate, run = null) {
  if (!Array.isArray(gate.cases)) return false;
  return arraySome(gate.cases, (c) =>
    c.status === 'not-executed' ||
    c.status === 'skipped' ||
    (isDurabilityProofCase(c) && !hasDurabilityRestartEvidence(c, run)));
}

function gateCasesHaveUnboundTarget(gate, run) {
  const expectedSystem = TARGET_DURABILITY_CONTRACT[run?.targetId]?.system ?? null;
  if (expectedSystem !== null && typeof gate.system === 'string' &&
      gate.system !== expectedSystem) {
    return true;
  }
  if (!Array.isArray(gate.cases)) return false;
  return arraySome(gate.cases, (c) => {
    if (isDurabilityProofCase(c) &&
        (isClaimedPassedStatus(c?.status) || isPlainRecordObject(c?.faultEvidence?.faultTarget)) &&
        isPlainRecordObject(c?.faultEvidence) &&
        !hasPositiveFaultTargetDeploymentJoin(c, run)) {
      return true;
    }
    const verdict = validateCanonicalSemanticGateCaseRecord(c, run);
    return arrayIncludes(verdict.reasons, 'durability_fault_target_unbound') ||
      arrayIncludes(verdict.reasons, 'case_proof_system_mismatch');
  });
}

function isClaimedPassedStatus(status) {
  return status === 'passed' || status === 'executed';
}

function isPassedAndValidCase(c, run) {
  return isClaimedPassedStatus(c.status) && validateCanonicalSemanticGateCaseRecord(c, run).valid;
}

function hasNonEmptyArray(value) {
  return Array.isArray(value) && value.length > 0;
}

function hasInvalidClaimedPassedCase(cases, run) {
  return arraySome(cases, (c) => isClaimedPassedStatus(c.status) && !isPassedAndValidCase(c, run));
}

function isWellFormedProofEntry(proof) {
  if (!isPlainRecordObject(proof) || !Array.isArray(proof.proofIds)) return false;
  return proof.proofIds.length > 0 &&
    new Set(proof.proofIds).size === proof.proofIds.length &&
    arrayEvery(proof.proofIds, isCanonicalScenarioAProofId);
}

function collectPassedProofsFromArray(proofs) {
  const seenPassed = new Set();
  for (const proof of proofs) {
    if (!isWellFormedProofEntry(proof)) return null;
    if (proof.status !== GATE_STATUS.PASSED) continue;
    for (const id of proof.proofIds) {
      if (seenPassed.has(id)) return null;
      seenPassed.add(id);
    }
  }
  return [...seenPassed].sort();
}

function hasInvalidProofsArray(gate, awarded) {
  if (!Array.isArray(gate.proofs)) return false;
  if (gate.status === GATE_STATUS.PASSED && gate.proofs.length === 0) return true;
  const sortedPassed = collectPassedProofsFromArray(gate.proofs);
  if (!sortedPassed) return true;
  if (!hasNonEmptyArray(gate.cases) && gate.status !== GATE_STATUS.PASSED) return false;
  const expected = hasNonEmptyArray(gate.cases) ? awarded : CANONICAL_SCENARIO_A_PROOF_IDS;
  return sortedPassed.length !== expected.length ||
    arraySome(sortedPassed, (id, idx) => id !== expected[idx]);
}

function hasNonCanonicalCaseProofMapping(cases) {
  const seenCaseIds = new Set();
  for (const c of cases) {
    if (!isPlainRecordObject(c)) return true;
    const caseId = c.caseId ?? c.id;
    if (typeof caseId !== 'string' || seenCaseIds.has(caseId) ||
        !Object.hasOwn(CANONICAL_SCENARIO_A_CASE_PROOF_IDS, caseId)) {
      return true;
    }
    seenCaseIds.add(caseId);
    if (!hasCanonicalScenarioACaseProofIds(caseId, c.proofIds)) return true;
    if (isPlainRecordObject(c.proofRecord) &&
        !hasCanonicalScenarioACaseProofIds(caseId, c.proofRecord.proofIds)) {
      return true;
    }
  }
  return false;
}

function recomputeCaseProofCoverage(cases, awarded) {
  const passedSet = new Set(awarded);
  const failedSet = new Set();
  const anomaly = OLTP_SCENARIO_A_PROOF_FAILURE_KIND.PRODUCT_ANOMALY;
  for (const c of cases) {
    if (!isPlainRecordObject(c)) continue;
    if (c.status !== GATE_STATUS.PASSED && c.failureKind === anomaly &&
        isPlainRecordObject(c.proofRecord)) {
      for (const id of c.proofIds || []) {
        if (isCanonicalScenarioAProofId(id) && !passedSet.has(id)) failedSet.add(id);
      }
    }
  }
  const failed = [...failedSet].sort();
  const missing = arrayFilter(
    CANONICAL_SCENARIO_A_PROOF_IDS,
    (id) => !passedSet.has(id) && !failedSet.has(id),
  );
  return {passed: awarded, failed, missing};
}

function sortedProofListMatches(actual, expectedSorted) {
  if (!Array.isArray(actual)) return false;
  if (actual.length !== expectedSorted.length) return false;
  if (new Set(actual).size !== expectedSorted.length) return false;
  if (!arrayEvery(actual, isCanonicalScenarioAProofId)) return false;
  const sorted = [...actual].sort();
  return arrayEvery(sorted, (id, idx) => id === expectedSorted[idx]);
}

function countFieldMatches(countValue, expectedLength) {
  return countValue === undefined || countValue === expectedLength;
}

function summaryDisagreesWithRecomputedCoverage(gate, coverage) {
  if (!sortedProofListMatches(gate.passed, coverage.passed)) return true;
  if (Array.isArray(gate.failed) && !sortedProofListMatches(gate.failed, coverage.failed)) {
    return true;
  }
  if (Array.isArray(gate.missing) && !sortedProofListMatches(gate.missing, coverage.missing)) {
    return true;
  }
  return !countFieldMatches(gate.passedCount, coverage.passed.length) ||
    !countFieldMatches(gate.failedCount, coverage.failed.length) ||
    !countFieldMatches(gate.missingCount, coverage.missing.length);
}

function passedGateHasCompleteCanonicalAward(gate, awarded, run) {
  const allCasesPassed = arraySome(gate.cases, isDurabilityProofCase) &&
    arrayEvery(gate.cases, (c) => isPassedAndValidCase(c, run));
  return allCasesPassed &&
    !hasNonEmptyArray(gate.failed) &&
    !hasNonEmptyArray(gate.missing) &&
    hasExactCanonicalScenarioAProofIdSet(awarded) &&
    hasExactCanonicalScenarioAProofIdSet(gate.passed);
}

function gateCasesHaveInconsistentSummary(gate, run) {
  if (isMissingRequiredCasesOnPassedGate(gate)) return true;
  const awarded = awardedProofIds(gate, run);
  if (hasInvalidProofsArray(gate, awarded)) return true;
  if (!hasNonEmptyArray(gate.cases)) return false;
  if (hasNonCanonicalCaseProofMapping(gate.cases) ||
      hasInvalidClaimedPassedCase(gate.cases, run)) {
    return true;
  }
  const coverage = recomputeCaseProofCoverage(gate.cases, awarded);
  if (summaryDisagreesWithRecomputedCoverage(gate, coverage)) return true;
  return gate.status === GATE_STATUS.PASSED &&
    !passedGateHasCompleteCanonicalAward(gate, awarded, run);
}

function checkGateProfileMatch(gate, run) {
  const plan = run?.plan;
  if (!plan) return [];
  const idMismatch = typeof gate.semanticProfileId === 'string' &&
    gate.semanticProfileId !== plan.semanticProfileId;
  const shaMismatch = typeof gate.semanticProfileSha256 === 'string' &&
    gate.semanticProfileSha256 !== plan.semanticProfileDigest;
  return idMismatch || shaMismatch ? [ADMISSION_REASON.SEMANTIC_PROFILE_MISMATCH] : [];
}

function nonPassedSemanticGateReason(gate, profileClass) {
  const isIncompleteSmoke = gate.status === GATE_STATUS.INCOMPLETE &&
    profileClass === BENCHMARK_PROFILE_CLASS.SMOKE;
  return isIncompleteSmoke ?
    ADMISSION_REASON.SEMANTIC_GATE_INCOMPLETE :
    ADMISSION_REASON.SEMANTIC_GATE_NOT_PASSED;
}

function checkSemanticGate(run) {
  const gate = run.correctness.semanticGate;
  if (!gate) return missingSemanticGateReasons(run);
  const profileReasons = checkGateProfileMatch(gate, run);
  if (!gateBindingHolds(run, gate.binding, gate)) {
    return [...profileReasons, ADMISSION_REASON.SEMANTIC_GATE_UNBOUND];
  }
  const details = gateCaseReasons(gate);
  const unbound = gateCasesHaveUnboundTarget(gate, run);
  const inconsistent = gateCasesHaveInconsistentSummary(gate, run);
  if (unbound || inconsistent) {
    return [
      ...profileReasons,
      ...(unbound ? [ADMISSION_REASON.SEMANTIC_GATE_UNBOUND] : []),
      ADMISSION_REASON.SEMANTIC_GATE_NOT_PASSED,
      ADMISSION_REASON.SEMANTIC_GATE_INCOMPLETE,
      ...details,
    ];
  }
  if (gateCasesRequireBlockingReason(gate, run)) {
    return [
      ...profileReasons,
      run.plan?.profileClass === BENCHMARK_PROFILE_CLASS.SMOKE ?
        ADMISSION_REASON.SEMANTIC_GATE_INCOMPLETE :
        ADMISSION_REASON.SEMANTIC_GATE_NOT_PASSED,
      ...details,
    ];
  }
  if (gate.status === GATE_STATUS.PASSED) return profileReasons;
  if (gate.status === GATE_STATUS.FAILED) {
    return [...profileReasons, ADMISSION_REASON.SEMANTIC_GATE_FAILED, ...details];
  }
  return [
    ...profileReasons,
    nonPassedSemanticGateReason(gate, run.plan.profileClass),
    ...details,
  ];
}

// A detail reason explains its base reason and blocks exactly when it does.
function isNonBlockingReason(reason) {
  if (arrayIncludes(NON_BLOCKING_REASONS, reason)) return true;
  return arraySome([ADMISSION_REASON.SEMANTIC_GATE_FAILED,
    ADMISSION_REASON.SEMANTIC_GATE_INCOMPLETE], (base) =>
    stringStartsWith(String(reason), `${base}:`));
}

// The executed warm-up (observations.warmup) must be the preregistered one
// (plan.warmup): same operation count and the same executed slice digest.
function warmupMatchesPlan(planned, executed) {
  if (planned.operations === 0) return executed === null || executed === undefined;
  return Boolean(executed) && executed.accounting.offered === planned.operations &&
    executed.executedOperationsDigest === planned.digest;
}

const workloadIdentities = new Map();

// The canonical identity of the recorded workload, derived once per distinct
// workload by the run owner's own derivation.
function workloadIdentityOf(workload) {
  const key = serializeJsonData(workload, {sortKeys: true});
  if (!workloadIdentities.has(key)) {
    workloadIdentities.set(key, describeBenchmarkWorkloadIdentity(workload));
  }
  return workloadIdentities.get(key);
}

function isCanonical(value, expected) {
  return serializeJsonData(value, {sortKeys: true}) ===
    serializeJsonData(expected, {sortKeys: true});
}

// The named profile of the run's (scenario, subkind) from the dispatch owner, or
// null when the family executes no profile.
function workloadProfileOf(run) {
  try {
    return resolveBenchmarkWorkloadProfile(run);
  } catch (err) {
    if (!isBenchmarkDispatchRefusal(err)) throw err;
    return null;
  }
}

// The run executed the named profile of its (scenario, subkind) with that
// profile's class, and its plan digests are the ones its workload derives to.
function checkWorkload(run) {
  const plan = run.plan;
  const profile = workloadProfileOf(run);
  if (!profile || profile.id !== plan.workloadProfileId ||
      profile.profileClass !== plan.profileClass ||
      (profile.ownsWorkload && !isCanonical(plan.workload, profile.workload))) {
    return [ADMISSION_REASON.WORKLOAD_PROFILE_MISMATCH];
  }
  let identity;
  try {
    identity = workloadIdentityOf(plan.workload);
  } catch {
    // A recorded workload the owner cannot derive is not the canonical workload.
    return [ADMISSION_REASON.WORKLOAD_IDENTITY_MISMATCH];
  }
  const same = identity.datasetDigest === plan.datasetDigest &&
    identity.workloadPlanDigest === plan.workloadPlanDigest &&
    identity.measurementPlanDigest === plan.measurementPlanDigest &&
    identity.operationSliceDigest === plan.operationSliceDigest &&
    isCanonical(sortedCounts(identity.plannedOperationCounts),
      sortedCounts(plan.plannedOperationCounts));
  return same ? [] : [ADMISSION_REASON.WORKLOAD_IDENTITY_MISMATCH];
}

function checkScenarioA(run) {
  const plan = run.plan;
  const reasons = [...checkWorkload(run)];
  // A record is read under the registered profile it was made under (v1 runs
  // stay v1; coordinator decision R09): its digest and its retry policy must
  // be that profile's own.
  const profile = arrayFind(OLTP_SCENARIO_A_SEMANTIC_PROFILES,
    (one) => one.id === plan.semanticProfileId);
  if (!profile || plan.semanticProfileDigest !== hashScenarioASemanticProfile(profile)) {
    reasons.push(ADMISSION_REASON.SEMANTIC_PROFILE_MISMATCH);
  }
  if (!arraySome(OLTP_PAIRED_RETRY_POLICIES, (one) => one.id === plan.retryPolicyId) ||
      (profile && profile.retryPolicyId !== plan.retryPolicyId) ||
      plan.openLoopProfileId !== OLTP_OPEN_LOOP_PROFILE.id) {
    reasons.push(ADMISSION_REASON.NON_CANONICAL_WORKLOAD);
  }
  if (plan.profileClass === BENCHMARK_PROFILE_CLASS.CAPACITY) {
    if (plan.sweepPlanDigest === null) reasons.push(ADMISSION_REASON.SWEEP_PLAN_MISSING);
    if (!warmupMatchesPlan(plan.warmup, run.observations.warmup)) {
      reasons.push(ADMISSION_REASON.WARMUP_PLAN_MISMATCH);
    }
  }
  // A run stopped before its window has no gate verdict or final state to check;
  // it is published as the product failure it is.
  if (run.observations.runStatus === BENCHMARK_RUN_STATUS.COMPLETED) {
    reasons.push(...checkSemanticGate(run), ...checkFinalState(run));
  }
  return reasons;
}

function checkDeployment(run, claim) {
  const deployment = run.deployment;
  const reasons = [];
  // An exhausted readiness is the product failure of a run that never measured;
  // a run that measured on an unready deployment is not a measurement.
  if (deployment.readiness.state !== READINESS_STATE.READY &&
      !isReadinessExhaustedRun(run)) {
    reasons.push(ADMISSION_REASON.READINESS_UNVERIFIED);
  }
  const v = deployment.dataset.verification;
  if (run.observations.runStatus !== BENCHMARK_RUN_STATUS.SETUP_FAILED &&
      (v.status !== OLTP_DATASET_VERIFICATION_STATUS.VERIFIED ||
      v.observedLogicalChecksum !== v.expectedLogicalChecksum ||
      jsonStringify(v.observedTableRows) !== jsonStringify(v.expectedTableRows))) {
    reasons.push(ADMISSION_REASON.DATASET_UNVERIFIED);
  }
  // A role names its host by address (as every deployer records it); hostId
  // is the lab inventory name.
  const hostsByIp = new Map(arrayMap(deployment.hosts, (h) => [h.ip, h]));
  const roleHosts = arrayMap(deployment.roles, (r) => hostsByIp.get(r.host));
  const distinctMachines = new Set(arrayMap(arrayFilter(roleHosts, Boolean), (h) => h.bootId));
  // An arm whose readiness was exhausted never reached its planned topology:
  // the deployer stops starting nodes at the first that never became ready,
  // and the readiness denial names it (D36). It is the readiness-exhausted
  // product failure, never a topology mismatch.
  if (!isReadinessExhaustedRun(run) && (arraySome(roleHosts, (h) => !h) ||
      distinctMachines.size < claim.minDistinctHosts)) {
    reasons.push(ADMISSION_REASON.TOPOLOGY_MISMATCH);
  }
  const declared = jsonStringify({plan: run.plan, deployment});
  if (arraySome(FORMULA_PATTERNS, (p) => p.test(declared))) {
    reasons.push(ADMISSION_REASON.DELAY_OR_BYTE_FORMULA);
  }
  return reasons;
}

function isReadinessExhaustedRun(run) {
  return run.deployment.readiness.state === READINESS_STATE.EXHAUSTED &&
    run.observations.runStatus === BENCHMARK_RUN_STATUS.SETUP_FAILED;
}

function checkClaimRequiredIdentity(run, claim) {
  const requiredRevision = claim.requiredRevision ?? null;
  const requiredVersion = claim.requiredVersion ?? null;
  const products = run.identity?.products || [];
  const revisionMismatch = requiredRevision !== null &&
    (products.length === 0 ||
      arraySome(products, (p) => actualGitCommitOf(p) !== requiredRevision));
  const versionMismatch = requiredVersion !== null &&
    (products.length === 0 || arraySome(products, (p) => p.reportedVersion !== requiredVersion));
  return revisionMismatch || versionMismatch ? [ADMISSION_REASON.PRODUCT_IDENTITY_MISMATCH] : [];
}

// A research record is never admissible, whatever else holds or fails.
function isResearchRun(run) {
  return run?.plan?.profileClass === BENCHMARK_PROFILE_CLASS.RESEARCH ||
    run?.subkind === BENCHMARK_PROFILE_CLASS.RESEARCH;
}

function checkValidatedRunDetails(run, claim, context) {
  const reasons = [];
  if (computeRunObservationsDigest(run) !== run.rawObservationsDigest) {
    reasons.push(ADMISSION_REASON.RAW_DIGEST_MISMATCH);
  }
  const header = context.campaignHeaders.get(run.campaignId) || null;
  reasons.push(...checkIdentityAgainstHeader(run, header),
    ...checkClaimRequiredIdentity(run, claim), ...checkProducts(run), ...checkExecution(run));
  if (hasWindow(run) && run.observations.accounting.issued === 0) {
    reasons.push(ADMISSION_REASON.NO_ISSUED_OPERATIONS);
  }
  if (run.scenario !== claim.scenario) reasons.push(ADMISSION_REASON.WRONG_DISPATCH_FAMILY);
  if (claim.scenario === BENCHMARK_SCENARIO.A) reasons.push(...checkScenarioA(run));
  if (claim.scenario === BENCHMARK_SCENARIO.B) {
    reasons.push(...checkScenarioB(run, claim, ADMISSION_REASON));
  }
  reasons.push(...checkDeployment(run, claim));
  return reasons;
}

function checkRun(entry, claim, context) {
  const run = entry.run;
  const reasons = isResearchRun(run) ? [ADMISSION_REASON.RESEARCH_PROFILE_NOT_ADMISSIBLE] : [];
  if (isNotExecutedRun(run)) return [...reasons, ADMISSION_REASON.NOT_EXECUTED];
  try {
    validateRunRecord(run);
  } catch (err) {
    reasons.push(`${REASON_PREFIX.RECORD_REJECTED}${err.code || 'invalid'}`);
    if (!err.semanticGateValidation) return reasons;
  }
  return [...reasons, ...checkValidatedRunDetails(run, claim, context)];
}

function checkRunSet(entries) {
  const reasons = [];
  const runs = arrayMap(entries, (e) => e.run || {});
  if (new Set(arrayMap(runs, (r) => r.campaignId)).size > 1) {
    reasons.push(ADMISSION_REASON.MIXED_CAMPAIGN);
  }
  const profileKey = (r) => jsonStringify([r.plan?.semanticProfileId, r.plan?.profileClass,
    r.plan?.datasetDigest, r.plan?.workloadPlanDigest, r.plan?.measurementPlanDigest,
    r.plan?.sweepPlanDigest]);
  if (new Set(arrayMap(runs, profileKey)).size > 1) reasons.push(ADMISSION_REASON.MIXED_PROFILE);
  if (new Set(arrayMap(runs, (r) => r.claimKey)).size < runs.length) {
    reasons.push(ADMISSION_REASON.DUPLICATE_CLAIM);
  }
  return reasons;
}

// ---- metrics and sufficiency ----

function isSufficient(runMetrics) {
  if (arraySome(runMetrics, (m) => m.accounting.committed < SUFFICIENCY_RULE.minCommittedPerRun)) {
    return false;
  }
  const repsByRate = new Map();
  for (const m of runMetrics) {
    const reps = repsByRate.get(m.offeredRatePerSec) || new Set();
    reps.add(m.repetition);
    repsByRate.set(m.offeredRatePerSec, reps);
  }
  return !arraySome([...repsByRate.values()],
    (reps) => reps.size < SUFFICIENCY_RULE.minRepetitionsPerRate);
}

function buildCell(claim, status, {reasons = [], defectIds = [], evidence, metrics = null}) {
  return {
    claimKey: claim.claimKey,
    claimKind: claim.claimKind,
    status,
    reasons: unique(reasons),
    defectIds: unique(defectIds),
    evidence,
    metrics: arrayIncludes(METRIC_BEARING_STATUSES, status) ? metrics : null,
  };
}

function failureReasons(entries, accounting) {
  const reasons = [];
  for (const e of entries) {
    const stopped = isReadinessExhaustedRun(e.run) ? ADMISSION_REASON.READINESS_EXHAUSTED :
      STOPPED_RUN_REASON[e.run.observations.runStatus];
    if (stopped) reasons.push(stopped);
    if (e.run.correctness.semanticGate?.status === GATE_STATUS.FAILED) {
      reasons.push(ADMISSION_REASON.SEMANTIC_GATE_FAILED);
    }
  }
  if (accounting.committed === 0) reasons.push(ADMISSION_REASON.NO_COMMITTED_OPERATIONS);
  // A well-formed answer with the wrong content violates the workload contract:
  // the run is the product failure it observed, never a valid measurement.
  if (accounting.terminalFailures[FAILURE_CLASS.CORRECTNESS_FAILURE] > 0) {
    reasons.push(ADMISSION_REASON.CORRECTNESS_FAILURES_OBSERVED);
  }
  return reasons;
}

function observedProductVersionOf(products) {
  if (!Array.isArray(products)) return null;
  for (const product of products) {
    const ver = nonEmptyTextOrNull(product?.reportedVersion);
    if (ver !== null && !isFixtureReportedVersion(ver)) return ver;
  }
  return null;
}

function deriveObservedIdentity(entries) {
  const firstRun = entries[0]?.run;
  const products = firstRun?.identity?.products;
  return {
    reportedVersion: observedProductVersionOf(products),
    productRevision: observedProductRevisionOf(products),
    harnessGitCommit: nonEmptyTextOrNull(firstRun?.identity?.harness?.gitCommit),
  };
}

function admittedCell(claim, entries, evidence, defectIds, notes) {
  const runMetrics = arrayMap(entries, (e) => deriveRunMetrics(e.run));
  const accounting = sumAccounting(runMetrics);
  const profileClass = entries[0].run.plan.profileClass;
  const observedIdentity = deriveObservedIdentity(entries);
  const setupFailures = arrayMap(arrayFilter(entries, (e) => e.run.observations.setup),
    (e) => ({runId: e.run.runId, ...e.run.observations.setup,
      ...(isReadinessExhaustedRun(e.run) ? {readinessDenial: readinessDenialOf(e.run)} : {})}));
  const counts = {profileClass, sufficiencyRuleId: SUFFICIENCY_RULE.id, observedIdentity,
    accounting, runs: arrayMap(runMetrics, countsOnly), setupFailures, capacity: null};
  const failed = failureReasons(entries, accounting);
  if (failed.length > 0) {
    return buildCell(claim, CLAIM_CELL_STATUS.PRODUCT_FAILURE,
      {reasons: [...failed, ...notes], defectIds, evidence, metrics: counts});
  }
  if (profileClass === BENCHMARK_PROFILE_CLASS.SMOKE) {
    return buildCell(claim, CLAIM_CELL_STATUS.VALID_OBSERVED, {
      reasons: [ADMISSION_REASON.SMOKE_PROFILE, ...notes], defectIds, evidence, metrics: counts,
    });
  }
  if (!isSufficient(runMetrics)) {
    return buildCell(claim, CLAIM_CELL_STATUS.VALID_OBSERVED, {
      reasons: [ADMISSION_REASON.INSUFFICIENT_SAMPLES, ...notes], defectIds, evidence,
      metrics: counts,
    });
  }
  const sloAdmission = evaluateCapacitySloAdmission(entries, runMetrics);
  return buildCell(claim, CLAIM_CELL_STATUS.VALID_OBSERVED, {
    reasons: notes,
    defectIds,
    evidence,
    metrics: {
      ...counts,
      runs: runMetrics,
      capacity: {
        byRate: dispersionByRate(runMetrics),
        sloEligible: sloAdmission.sloEligible,
        capacityBoundKind: sloAdmission.capacityBoundKind,
        sloEvaluation: sloAdmission.sloEvaluation,
      },
    },
  });
}

function cellWithoutLiveRuns(claim, forensic, extra) {
  const evidence = {
    runIds: extra.runIds, rawObservationsDigests: extra.digests, forensic: forensic.pointers,
  };
  const reasons = [...forensic.reasons, ...extra.reasons];
  const defectIds = [...forensic.defectIds, ...extra.defectIds];
  if (claim.declared) {
    return buildCell(claim, claim.declared.status,
      {reasons: [claim.declared.reason, ...reasons], defectIds, evidence});
  }
  if (forensic.pointers.length > 0 || extra.runIds.length > 0) {
    const forensicReason = forensic.pointers.length > 0 ? [ADMISSION_REASON.FORENSIC_RECORD] : [];
    return buildCell(claim, CLAIM_CELL_STATUS.INVALID_MEASUREMENT,
      {reasons: [...forensicReason, ...reasons], defectIds, evidence});
  }
  return buildCell(claim, CLAIM_CELL_STATUS.NOT_MEASURED,
    {reasons: [ADMISSION_REASON.NO_OBSERVATION], evidence});
}

function partitionByLedger(entries, campaignHeaders, invalidations) {
  const live = [];
  const invalidated = {runIds: [], digests: [], reasons: [], defectIds: []};
  for (const entry of entries) {
    const header = campaignHeaders.get(entry.run?.campaignId);
    const covering = invalidationsCovering({
      file: entry.file, campaignGitCommit: header?.harness?.gitCommit ?? null,
      recordId: entry.run?.runId,
    }, invalidations);
    if (covering.length === 0) {
      live.push(entry);
      continue;
    }
    const explained = invalidationReasons(covering);
    invalidated.runIds.push(entry.run.runId);
    invalidated.digests.push(entry.run.rawObservationsDigest);
    invalidated.reasons.push(...explained.reasons);
    invalidated.defectIds.push(...explained.defectIds);
  }
  return {live, invalidated};
}

function isCompleteComparableCohortRecord(cohortRecord) {
  const cell = cohortRecord.cell;
  if (cell.status !== CLAIM_CELL_STATUS.VALID_OBSERVED) return false;
  if (arrayIncludes(cell.reasons, ADMISSION_REASON.INSUFFICIENT_SAMPLES)) return false;
  return !cohortRecord.crossArmComparability || cohortRecord.crossArmComparability.comparable;
}

function resolveComparatorMinHosts(targetId, fallback) {
  if (isKnownScenarioBTargetId(targetId)) {
    return getScenarioBConfiguration(targetId).minDistinctHosts;
  }
  return targetId === 'lagrange-4node-rf3' ? 4 : fallback;
}

function verifyComparatorArmAdmission({
  claim, group, liveCampaignEntries, campaignHeaders, retainedReferences, invalidations, comp,
}) {
  for (const targetId of arrayFilter(comp.observedTargets, (t) => t !== claim.targetId)) {
    const armCell = admitClaimSingleCohort({
      claim: {
        ...claim, targetId, declared: null, requiredVersion: null, requiredRevision: null,
        minDistinctHosts: resolveComparatorMinHosts(targetId, claim.minDistinctHosts),
        campaignId: group.campaignId, profileId: group.profileId,
        cohortKey: group.cohortKey, cohortMode: null,
      },
      runs: liveCampaignEntries, campaignHeaders, retainedReferences, invalidations,
    });
    if (armCell.status !== CLAIM_CELL_STATUS.VALID_OBSERVED ||
        arrayIncludes(armCell.reasons, ADMISSION_REASON.INSUFFICIENT_SAMPLES)) {
      return {...comp, comparable: false,
        reasons: unique([...comp.reasons, 'comparator_arm_not_admitted'])};
    }
  }
  return comp;
}

function evaluateSingleCohort({
  claim, group, campaignHeaders, retainedReferences, invalidations, allCampaignRuns,
}) {
  const cell = admitClaimSingleCohort({
    claim: {...claim, campaignId: group.campaignId, profileId: group.profileId,
      cohortKey: group.cohortKey, cohortMode: null},
    runs: group.entries, campaignHeaders, retainedReferences, invalidations,
  });
  const header = campaignHeaders?.get(group.campaignId) ?? null;
  let crossArmComparability = null;
  if (allCampaignRuns) {
    const cohortRuns = arrayFilter(allCampaignRuns,
      (e) => e.run?.campaignId === group.campaignId && e.run?.subkind === claim.subkind);
    const {live, invalidated} = partitionByLedger(cohortRuns, campaignHeaders, invalidations);
    const comp = verifyCrossArmCohortComparability({
      campaignId: group.campaignId, runs: live, header, invalidatedRunIds: invalidated.runIds,
    });
    crossArmComparability = comp.comparable ? verifyComparatorArmAdmission({
      claim, group, liveCampaignEntries: live, campaignHeaders, retainedReferences,
      invalidations, comp,
    }) : comp;
  }
  const record = {
    cohortKey: group.cohortKey, campaignId: group.campaignId, profileId: group.profileId,
    profileClass: group.profileClass, startedAt: group.startedAt, crossArmComparability, cell,
  };
  return {...record, completeComparable: isCompleteComparableCohortRecord(record)};
}

function admitClaimCohorts({
  claim, runs, campaignHeaders, retainedReferences = [], invalidations = [], allCampaignRuns = null,
}) {
  const entries = arrayFilter(runs, (e) => matchesClaimRunSelection(e, claim, campaignHeaders));
  const groups = groupEntriesByCohort(entries, campaignHeaders);
  const cohorts = arrayMap(groups, (group) => evaluateSingleCohort({
    claim, group, campaignHeaders, retainedReferences, invalidations, allCampaignRuns,
  }));
  const newestAttemptedCohort = cohorts.length > 0 ? cohorts[cohorts.length - 1] : null;
  const completeComparable = arrayFilter(cohorts, (c) => c.completeComparable);
  const lastCompleteComparableCohort = completeComparable.length > 0 ?
    completeComparable[completeComparable.length - 1] : null;
  return {claimKey: claim.claimKey, cohorts, newestAttemptedCohort, lastCompleteComparableCohort};
}

function admitClaimSingleCohort({claim, runs, campaignHeaders, retainedReferences, invalidations}) {
  const forensic = forensicEvidence(claim, retainedReferences, invalidations);
  const entries = arrayFilter(runs, (e) => matchesClaimRunSelection(e, claim, campaignHeaders));
  const {live, invalidated} = partitionByLedger(entries, campaignHeaders, invalidations);
  if (live.length === 0) return cellWithoutLiveRuns(claim, forensic, invalidated);
  const {executed, notExecuted, notExecutedRunIds} = partitionNotExecutedEntries(live);
  const semanticProofIds = unique(arrayMap(live,
    (e) => awardedProofIds(e.run?.correctness?.semanticGate, e.run)).flat());
  const evidence = {
    runIds: arrayMap(live, (e) => e.run.runId),
    rawObservationsDigests: arrayMap(live, (e) => e.run.rawObservationsDigest),
    invalidatedRunIds: invalidated.runIds, forensic: forensic.pointers, semanticProofIds,
    ...(notExecutedRunIds.length > 0 ? {notExecutedRunIds} : {}),
  };
  const defectIds = [...forensic.defectIds, ...invalidated.defectIds];
  if (!arrayIncludes(ADMISSIBLE_CLAIM_KINDS, claim.claimKind)) {
    return buildCell(claim, CLAIM_CELL_STATUS.NOT_MEASURED,
      {reasons: [ADMISSION_REASON.CLAIM_KIND_NOT_OBSERVED], defectIds, evidence});
  }
  const setReasons = checkRunSet(live);
  if (notExecuted.length > 0) {
    return admitPartitionedNotExecutedRuns({
      claim, executed, notExecuted, evidence, defectIds, setReasons,
      checkEntry: (entry) => checkRun(entry, claim, {campaignHeaders}),
      isNonBlockingReason, buildCell, admittedCell, statuses: CLAIM_CELL_STATUS,
      semanticGateFailedReason: ADMISSION_REASON.SEMANTIC_GATE_FAILED,
    });
  }
  const reasons = [...setReasons];
  for (const entry of live) reasons.push(...checkRun(entry, claim, {campaignHeaders}));
  const clientMissing = arrayFilter(unique(reasons), (r) => stringStartsWith(String(r),
    `${ADMISSION_REASON.SEMANTIC_GATE_CLIENT_MISSING}:`));
  if (clientMissing.length > 0 && !arraySome(reasons, (r) => !isNonBlockingReason(r) &&
      !arrayIncludes(clientMissing, r))) {
    return buildCell(claim, CLAIM_CELL_STATUS.UNSUPPORTED,
      {reasons: clientMissing, defectIds, evidence});
  }
  if (arraySome(reasons, (r) => !isNonBlockingReason(r))) {
    return buildCell(claim, CLAIM_CELL_STATUS.INVALID_MEASUREMENT, {reasons, defectIds, evidence});
  }
  const notes = arrayFilter(unique(reasons), (r) => r !== ADMISSION_REASON.SEMANTIC_GATE_FAILED);
  return admittedCell(claim, live, evidence, defectIds, notes);
}

function mergeInvalidatedEvidence(activeCell, invalidated) {
  const prevInv = activeCell.evidence?.invalidatedRunIds ?? [];
  const evidence = activeCell.evidence ?
    {...activeCell.evidence, invalidatedRunIds: unique([...prevInv, ...invalidated.runIds])} :
    activeCell.evidence;
  const defectIds = unique([...(activeCell.defectIds ?? []), ...invalidated.defectIds]);
  return {...activeCell, evidence, defectIds};
}

function admitClaimCoexisting(input) {
  const entries = arrayFilter(input.runs,
    (e) => matchesClaimRunSelection(e, input.claim, input.campaignHeaders));
  const {live, invalidated} = partitionByLedger(
    entries, input.campaignHeaders, input.invalidations,
  );
  if (live.length === 0) return admitClaimSingleCohort(input);
  const liveGroups = groupEntriesByCohort(live, input.campaignHeaders);
  if (liveGroups.length <= 1 && input.claim?.cohortMode !== 'coexist') {
    return admitClaimSingleCohort(input);
  }
  const cohorts = arrayMap(liveGroups, (group) => evaluateSingleCohort({
    claim: input.claim, group, campaignHeaders: input.campaignHeaders,
    retainedReferences: input.retainedReferences, invalidations: input.invalidations,
    allCampaignRuns: input.allCampaignRuns,
  }));
  const newestAttemptedCohort = cohorts[cohorts.length - 1] ?? null;
  const comparable = arrayFilter(cohorts, (c) => c.completeComparable);
  const lastCompleteComparableCohort = comparable[comparable.length - 1] ?? null;
  const preferred = lastCompleteComparableCohort ?? newestAttemptedCohort;
  const activeCell = preferred ? preferred.cell : admitClaimSingleCohort(input);
  return {
    ...mergeInvalidatedEvidence(activeCell, invalidated),
    cohorts, newestAttemptedCohort, lastCompleteComparableCohort,
  };
}

function admitClaim(input) {
  const normalized = {
    claim: input.claim, runs: input.runs, campaignHeaders: input.campaignHeaders,
    retainedReferences: input.retainedReferences ?? [],
    invalidations: input.invalidations ?? [], allCampaignRuns: input.allCampaignRuns ?? null,
  };
  return (input.cohortMode ?? input.claim?.cohortMode ?? null) === 'coexist' ?
    admitClaimCoexisting(normalized) : admitClaimSingleCohort(normalized);
}

function campaignOutcomeOfCells(cells) {
  const statuses = arrayMap(cells, (c) => c.status);
  if (arraySome(statuses, (s) => s === CLAIM_CELL_STATUS.INVALID_MEASUREMENT ||
    s === CLAIM_CELL_STATUS.PRODUCT_FAILURE)) {
    return SCENARIO_OUTCOME.FAILED;
  }
  const valid = arraySome(statuses, (s) => s === CLAIM_CELL_STATUS.VALID_OBSERVED);
  const onlyDeclaredOthers = !arraySome(statuses, (s) => s === CLAIM_CELL_STATUS.NOT_MEASURED);
  return valid && onlyDeclaredOthers ? SCENARIO_OUTCOME.PASSED : SCENARIO_OUTCOME.REFUSED;
}

export {
  ADMISSIBLE_CLAIM_KINDS, ADMISSION_REASON, CAPACITY_BOUND_KIND, CELL_STATUS_MAPPING,
  CLAIM_CELL_STATUS, CLAIM_KIND, METRIC_BEARING_STATUSES, REASON_PREFIX, SUFFICIENCY_RULE,
  admitClaim, admitClaim as evaluateBenchmarkClaimAdmission, admitClaimCohorts,
  awardedProofIds, campaignOutcomeOfCells, checkRunSet, checkSemanticGate,
  computeRawObservationRunDigest, gateBindingHolds, validateCanonicalDurabilityCaseRecord,
  validateCanonicalSemanticGateCaseRecord, verifyCrossArmCohortComparability,
};
