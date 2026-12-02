// Owner of the raw observation record (design note
// solve/quests/comparative-benchmark-evidence-repair/evidence/chain-design.md).
//
// v2 is the only record publication may consume: one record per run, NDJSON,
// append-only. The validator throws on anything malformed and never coerces a
// missing or invalid value to zero. Lines of earlier schemas are kept only as
// retention envelopes; the forensic reader (raw-observation-forensic-reader.js)
// verifies them on the recomputation path and is never imported by publication.
//
// Decisions recorded with the coordinator (2026-11-01):
// - deployment.dataset is the product-content snapshot verification of
//   benchmark-oltp-state-reconciliation.js: the digest of the snapshot read back
//   from the product compared with the generator's expected digest, with the
//   per-table rows observed. It supersedes the design note's
//   {tables, keyCoverage, logicalChecksum}; there is no second accepted shape.
// - plan.warmup is the preregistered warm-up specification written before any
//   run ({operations, digest}: the planned warm-up operation count and the digest
//   of that slice; digest is null exactly when no warm-up is planned).
//   observations.warmup is what the driver executed. Admission refuses a capacity
//   cell whose executed warm-up differs from the planned one.
// - The campaign header pins, before any run, the product identity every target
//   role must run ({targetId, product, role, contentIdentity, reportedVersion,
//   images}) and lists every adapter the campaign's arms may use; admission
//   compares each run's inspected products with the pin by CONTENT identity (the
//   digest of the ordered RootFS diff_ids) and refuses content pinned for two
//   product families. Per-host image facts (image id, repo digest, image store,
//   provenance) differ across Docker image stores and are recorded, never
//   compared (coordinator decision 1, 2026-11-02).
// - A product's reportedVersion is text, or null with reportedVersionError
//   only on a run whose readiness was exhausted or whose run status is
//   setup-failed: the product never answered (decision 2).
// - plan.workloadProfileId and plan.workload name the executed workload profile
//   and configuration; admission recomputes the dataset, plan and slice digests
//   from the workload through the run owner's derivation.
import {digest, serializeJsonData} from '../../../src/utils/canonical-json-data.js';
import {
  FAILURE_CLASS,
  OPERATION_OUTCOME,
  validateBenchmarkAccounting,
} from './benchmark-operation-outcome.js';
import {OLTP_DATASET_VERIFICATION_STATUS} from './benchmark-oltp-state-reconciliation.js';
import {BENCHMARK_RUN_STATUS} from './benchmark-scenario-a-run.js';
import {BENCHMARK_PROFILE_CLASS} from './benchmark-workload-dispatch.js';
import {
  CANONICAL_SCENARIO_A_CASE_PROOF_IDS,
  CANONICAL_SCENARIO_A_PROOF_IDS,
  hasCanonicalScenarioACaseProofIds,
  hasExactCanonicalScenarioAProofIdSet,
  isCanonicalScenarioAProofId,
} from './oltp-scenario-a-semantic-gate.js';
// The storage vocabulary is the deployment contract's (one declaration).
import {
  loadGeneratorSharesProductHost, validateEvidenceCustody, validateResearchSessionRunFields,
  validateRoundTrip, validateStatementCatalog, validateSubstrate, validateTimeline,
} from './raw-observation-research-fields.js';
import {STORAGE_KIND} from './real-product-deployment-contract.js';

const arrayEvery = Function.call.bind(Array.prototype.every);
const arrayFind = Function.call.bind(Array.prototype.find);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySome = Function.call.bind(Array.prototype.some);
const stringSplit = Function.call.bind(String.prototype.split);
const stringTrim = Function.call.bind(String.prototype.trim);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const numberIsFinite = Number.isFinite;
const numberIsSafeInteger = Number.isSafeInteger;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectValues = Object.values;
const jsonParse = JSON.parse;
const jsonStringify = JSON.stringify;
const dateParse = Date.parse;

const RAW_OBSERVATION_SCHEMA = Object.freeze({V2: 'lagrange-raw-observation-v2'});
const RAW_RECORD_TYPE = Object.freeze({CAMPAIGN_HEADER: 'campaign-header', RUN: 'run'});
const EXECUTION_TARGET = Object.freeze({LAB: 'lab', GCP: 'gcp'});
const READINESS_STATE = Object.freeze({READY: 'ready', EXHAUSTED: 'exhausted'});
const NETWORK_SCOPE = Object.freeze({HOST_NIC_TOTAL: 'host-nic-total',
  ROUND_TRIP_ONLY: 'round-trip-only'});

// The enumerated business-operation families a run may claim (D11): a run whose
// scenario is not one of these is refused, never routed to a default family.
const BENCHMARK_SCENARIO = Object.freeze({A: 'scenarioA', B: 'scenarioB', C: 'scenarioC'});

// Outcome words and failure classes are owned by benchmark-operation-outcome.js.
// An unresolved request names why it is unresolved; null is refused.
const UNRESOLVED_FAILURE_CLASSES = Object.freeze([
  FAILURE_CLASS.AMBIGUOUS_COMMIT, FAILURE_CLASS.WATCHDOG_STOPPED,
]);

// Runs that ended before a measurement window: their requests are all unissued
// and they carry no window or executed-operations digest.
const RUNS_WITHOUT_WINDOW = Object.freeze([
  BENCHMARK_RUN_STATUS.SETUP_FAILED, BENCHMARK_RUN_STATUS.WARMUP_FAILED,
  BENCHMARK_RUN_STATUS.SEED_UNVERIFIED,
]);

const CLOSURE_STATUS = Object.freeze({COMPLETE: 'complete', INCOMPLETE: 'incomplete', KEPT: 'kept'});

// Deployment events that break a measurement window when they fall inside it.
const DEPLOYMENT_EVENT_KIND = Object.freeze({
  RESTART: 'restart', IMAGE_CHANGE: 'image-change',
  NETWORK_IMPAIRMENT_APPLIED: 'network-impairment-applied', LOCK_LOST: 'lock-lost',
});

const HEADER_FIELD = Object.freeze({
  RECORD_TYPE: 'recordType', SCHEMA_VERSION: 'schemaVersion', CAMPAIGN_ID: 'campaignId',
  STARTED_AT: 'startedAt', MANIFEST_DIGEST: 'manifestDigest', HARNESS: 'harness',
  EXECUTION_TARGET: 'executionTarget', PHYSICAL_HOSTS: 'physicalHosts', PRODUCTS: 'products',
});

// One pinned product identity of the campaign header: what a target's role must
// run, fixed before any run (the tag is informational; D18).
const PINNED_PRODUCT_FIELD = Object.freeze({
  TARGET_ID: 'targetId', PRODUCT: 'product', ROLE: 'role', CONTENT_IDENTITY: 'contentIdentity',
  REPORTED_VERSION: 'reportedVersion', IMAGES: 'images',
});

const RUN_FIELD = Object.freeze({
  RECORD_TYPE: 'recordType', SCHEMA_VERSION: 'schemaVersion', CAMPAIGN_ID: 'campaignId',
  RUN_ID: 'runId', CLAIM_KEY: 'claimKey', TARGET_ID: 'targetId', SCENARIO: 'scenario',
  SUBKIND: 'subkind', EXECUTION_TARGET: 'executionTarget', IDENTITY: 'identity', PLAN: 'plan',
  DEPLOYMENT: 'deployment', OBSERVATIONS: 'observations', CORRECTNESS: 'correctness',
  RAW_OBSERVATIONS_DIGEST: 'rawObservationsDigest',
});

const IDENTITY_FIELD = Object.freeze({
  HARNESS: 'harness',
  PRODUCTS: 'products',
  PRODUCTS_AFTER_WINDOW: 'productsAfterWindow',
  PUBLICATION: 'publication',
  GIT_COMMIT: 'gitCommit',
  CHECKOUT_DIRTY: 'checkoutDirty',
  DRIVER_SOURCE_SHA256: 'driverSourceSha256',
  ADAPTER_IDS: 'adapterIds',
});

const PRODUCT_FIELD = Object.freeze({
  ROLE: 'role',
  HOST: 'host',
  CONTAINER_ID: 'containerId',
  IMAGE_REF: 'imageRef',
  IMAGE_ID: 'imageId',
  REPO_DIGEST: 'repoDigest',
  STARTED_AT: 'startedAt',
  ENTRYPOINT: 'entrypoint',
  CMD: 'cmd',
  REPORTED_VERSION: 'reportedVersion',
  REPORTED_VERSION_ERROR: 'reportedVersionError',
  CONTENT_IDENTITY: 'contentIdentity',
  PROVENANCE: 'provenance',
});
// An image content identity: the digest real-product-identity.js
// contentIdentityOf derives from the ordered RootFS diff_ids. The one
// predicate every reader of a record or pin uses.
const CONTENT_IDENTITY_PATTERN = /^sha256:[0-9a-f]{64}$/u;

function isContentIdentity(value) {
  return typeof value === 'string' && CONTENT_IDENTITY_PATTERN.test(value);
}
const LOADED_PROVENANCE_PREFIX = 'loaded:';

const PLAN_FIELD = Object.freeze({
  MANIFEST_DIGEST: 'manifestDigest',
  DATASET_DIGEST: 'datasetDigest',
  WORKLOAD_PLAN_DIGEST: 'workloadPlanDigest',
  MEASUREMENT_PLAN_DIGEST: 'measurementPlanDigest',
  SEMANTIC_PROFILE_ID: 'semanticProfileId',
  SEMANTIC_PROFILE_DIGEST: 'semanticProfileDigest',
  RETRY_POLICY_ID: 'retryPolicyId',
  OPEN_LOOP_PROFILE_ID: 'openLoopProfileId',
  SWEEP_PLAN_DIGEST: 'sweepPlanDigest',
  OFFERED_RATE_PER_SEC: 'offeredRatePerSec',
  PROFILE_CLASS: 'profileClass',
  WORKLOAD_PROFILE_ID: 'workloadProfileId',
  WORKLOAD: 'workload',
  OPERATION_SLICE_DIGEST: 'operationSliceDigest',
  PLANNED_OPERATION_COUNTS: 'plannedOperationCounts',
  REPETITION: 'repetition',
  ORDER_INDEX: 'orderIndex',
  WARMUP: 'warmup',
});

const DEPLOYMENT_FIELD = Object.freeze({
  HOSTS: 'hosts',
  ROLES: 'roles',
  STORAGE: 'storage',
  READINESS: 'readiness',
  DATASET: 'dataset',
  PLACEMENT: 'placement',
  ENDPOINT: 'endpoint',
  LOAD_GENERATOR: 'loadGenerator',
  EVENTS: 'events',
  CLOSURE: 'closure',
});

const OBSERVATIONS_FIELD = Object.freeze({
  REQUESTS: 'requests', ACCOUNTING: 'accounting', WINDOW: 'window', RESOURCES: 'resources',
  NETWORK: 'network', EXECUTED_OPERATIONS_DIGEST: 'executedOperationsDigest',
  RUN_STATUS: 'runStatus', STATEMENT_CATALOG: 'statementCatalog', SETUP: 'setup',
  COMPLETED_PER_SEC: 'completedPerSec', COMMITTED_PER_SEC: 'committedPerSec',
  TERMINAL_COMPLETED_PER_SEC: 'terminalCompletedPerSec',
  CONFLICT_EXHAUSTED_PER_SEC: 'conflictExhaustedPerSec',
  CONFLICT_EXHAUSTED_RATE: 'conflictExhaustedRate',
  RATE_DENOMINATORS: 'rateDenominators',
});
const CAPACITY_RATE_FIELDS = Object.freeze([
  OBSERVATIONS_FIELD.COMPLETED_PER_SEC, OBSERVATIONS_FIELD.COMMITTED_PER_SEC,
  OBSERVATIONS_FIELD.TERMINAL_COMPLETED_PER_SEC, OBSERVATIONS_FIELD.CONFLICT_EXHAUSTED_PER_SEC,
]);

const WINDOW_FIELD = Object.freeze({
  SCHEDULED_MS: 'scheduledMs', DRAIN_MS: 'drainMs', DRAIN_OVERRUN_MS: 'drainOverrunMs',
  STARTED_AT: 'startedAt', ENDED_AT: 'endedAt',
});

const REQUEST_FIELD = Object.freeze({
  OP_ID: 'opId',
  OPERATION_KIND: 'operationKind',
  INTENDED_START_MS: 'intendedStartMs',
  EFFECT_SUMMARY: 'effectSummary',
  OUTCOME: 'outcome',
  FAILURE_CLASS: 'failureClass',
  ATTEMPTS: 'attempts',
  RESPONSE_EVIDENCE: 'responseEvidence',
});

const ATTEMPT_FIELD = Object.freeze({
  ATTEMPT_NO: 'attemptNo',
  STARTED_MS: 'startedMs',
  ENDED_MS: 'endedMs',
  OUTCOME: 'outcome',
  SQLSTATE: 'sqlstate',
  ERROR_CODE: 'errorCode',
  RESPONSE_DIGEST: 'responseDigest',
  TIMELINE: 'timeline',
});

const CORRECTNESS_FIELD = Object.freeze({
  SEMANTIC_GATE: 'semanticGate',
  FINAL_STATE: 'finalState',
  STATUS: 'status',
  PASSED: 'passed',
  FAILED: 'failed',
  MISSING: 'missing',
  BINDING: 'binding',
  BEFORE: 'before',
  AFTER: 'after',
  TABLE_ROWS: 'tableRows',
});

// Typed rejection codes; admission reports them as `record-rejected:<code>`.
const RECORD_REJECTION = Object.freeze({
  NOT_AN_OBJECT: 'not-an-object',
  MISSING_FIELD: 'missing-field',
  INVALID_TEXT: 'invalid-text',
  INVALID_COUNT: 'invalid-count',
  INVALID_TIMING: 'invalid-timing',
  INVALID_ENUM: 'invalid-enum',
  DUPLICATE_OP_ID: 'duplicate-op-id',
  ACCOUNTING_MISMATCH: 'accounting-mismatch',
  ACCOUNTING_INVARIANT: 'accounting-invariant',
  CORRUPT_LINE: 'corrupt-line',
  DIGEST_MISMATCH: 'digest-mismatch',
  UNKNOWN_SCHEMA: 'unknown-schema',
  UNBOUND_FAULT_TARGET: 'unbound-fault-target',
  NON_CANONICAL_PROOF_IDS: 'non-canonical-proof-ids',
});

class RawObservationRecordError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = 'RawObservationRecordError';
    this.code = code;
  }
}

function reject(code, message) {
  throw new RawObservationRecordError(code, message);
}

function rejectSemanticGate(code, message) {
  const err = new RawObservationRecordError(code, message);
  err.semanticGateValidation = true;
  throw err;
}

function requireObject(value, at) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    reject(RECORD_REJECTION.MISSING_FIELD, `${at} must be an object`);
  }
  return value;
}

function requireArray(value, at) {
  if (!Array.isArray(value)) reject(RECORD_REJECTION.MISSING_FIELD, `${at} must be an array`);
  return value;
}

function requireText(value, at) {
  if (typeof value !== 'string' || stringTrim(value) === '') {
    reject(RECORD_REJECTION.INVALID_TEXT, `${at} must be a non-empty string`);
  }
  return value;
}

function requireCount(value, at) {
  if (typeof value !== 'number' || !numberIsSafeInteger(value) || value < 0) {
    reject(RECORD_REJECTION.INVALID_COUNT, `${at} must be a non-negative safe integer`);
  }
  return value;
}

function requireTiming(value, at) {
  if (typeof value !== 'number' || !numberIsFinite(value) || value < 0) {
    reject(RECORD_REJECTION.INVALID_TIMING, `${at} must be a finite non-negative number`);
  }
  return value;
}

function requireIsoTime(value, at) {
  requireText(value, at);
  if (!numberIsFinite(dateParse(value))) {
    reject(RECORD_REJECTION.INVALID_TIMING, `${at} must be an ISO timestamp`);
  }
  return value;
}

// What the research-field validators call back into: the validator's own checks.
const FIELD_CHECKS = Object.freeze({reject, requireArray, requireCount, requireIsoTime,
  requireObject, requireText, requireTiming, digestMismatch: RECORD_REJECTION.DIGEST_MISMATCH,
  invalidTiming: RECORD_REJECTION.INVALID_TIMING});

function requireEnum(value, allowed, at) {
  if (!arrayIncludes(allowed, value)) {
    reject(RECORD_REJECTION.INVALID_ENUM, `${at} must be one of ${allowed.join('|')}`);
  }
  return value;
}

function requireNullableObject(value, at) {
  if (value === null) return null;
  return requireObject(value, at);
}

// Harness identity: the checkout commit, whether the checkout was dirty, the
// digest of the executed driver sources (driverSourceIdentity of
// real-product-workload-drivers.js) and the adapters. On a campaign header
// adapterIds is the union over the campaign's arms; on a run it is that arm's.
function validateHarnessIdentity(harness, at) {
  requireObject(harness, at);
  requireText(harness[IDENTITY_FIELD.GIT_COMMIT], `${at}.gitCommit`);
  if (typeof harness[IDENTITY_FIELD.CHECKOUT_DIRTY] !== 'boolean') {
    reject(RECORD_REJECTION.MISSING_FIELD, `${at}.checkoutDirty must be a boolean`);
  }
  requireText(harness[IDENTITY_FIELD.DRIVER_SOURCE_SHA256], `${at}.driverSourceSha256`);
  const adapterIds = requireArray(harness[IDENTITY_FIELD.ADAPTER_IDS], `${at}.adapterIds`);
  adapterIds.forEach((id, idx) => requireText(id, `${at}.adapterIds[${idx}]`));
}

// The content identity, or none observed: admission reads a missing one as
// product-identity-unverified (never admitted), so the record keeps it visible.
function requireContentIdentity(value, at) {
  if (value === undefined || value === null) return null;
  if (!isContentIdentity(value)) {
    reject(RECORD_REJECTION.INVALID_TEXT, `${at} must be sha256:<64 hex>`);
  }
  return value;
}

// A version is the product's own text; null only with the reason it was not
// answered, and only where the run allows an unanswered product.
function validateReportedVersion(holder, at, unansweredAllowed) {
  const version = holder[PRODUCT_FIELD.REPORTED_VERSION];
  if (version === null && unansweredAllowed) {
    requireText(holder[PRODUCT_FIELD.REPORTED_VERSION_ERROR], `${at}.reportedVersionError`);
    return;
  }
  requireText(version, `${at}.reportedVersion`);
}

function validateProduct(product, at, unansweredAllowed) {
  requireObject(product, at);
  for (const field of [
    PRODUCT_FIELD.ROLE, PRODUCT_FIELD.HOST, PRODUCT_FIELD.CONTAINER_ID, PRODUCT_FIELD.IMAGE_REF,
    PRODUCT_FIELD.IMAGE_ID,
  ]) {
    requireText(product[field], `${at}.${field}`);
  }
  requireContentIdentity(product[PRODUCT_FIELD.CONTENT_IDENTITY], `${at}.contentIdentity`);
  // A docker-loaded copy carries no repo digest; its provenance says so.
  if (product[PRODUCT_FIELD.REPO_DIGEST] !== null ||
      !stringStartsWith(String(product[PRODUCT_FIELD.PROVENANCE] ?? ''),
        LOADED_PROVENANCE_PREFIX)) {
    requireText(product[PRODUCT_FIELD.REPO_DIGEST], `${at}.repoDigest`);
  }
  validateReportedVersion(product, at, unansweredAllowed);
  requireIsoTime(product[PRODUCT_FIELD.STARTED_AT], `${at}.startedAt`);
}

function validateProducts(products, at, unansweredAllowed) {
  requireArray(products, at);
  if (products.length === 0) reject(RECORD_REJECTION.MISSING_FIELD, `${at} must not be empty`);
  products.forEach((p, idx) => validateProduct(p, `${at}[${idx}]`, unansweredAllowed));
}

// The product never answered its version only where the run says it never
// became ready or never got past setup.
function productMayBeUnanswered(run) {
  return run?.deployment?.readiness?.state === READINESS_STATE.EXHAUSTED ||
    run?.observations?.runStatus === BENCHMARK_RUN_STATUS.SETUP_FAILED;
}

function validateIdentity(identity, unansweredAllowed) {
  requireObject(identity, RUN_FIELD.IDENTITY);
  validateHarnessIdentity(identity[IDENTITY_FIELD.HARNESS], 'identity.harness');
  validateProducts(identity[IDENTITY_FIELD.PRODUCTS], 'identity.products', unansweredAllowed);
  validateProducts(identity[IDENTITY_FIELD.PRODUCTS_AFTER_WINDOW], 'identity.productsAfterWindow',
    unansweredAllowed);
  if (!Object.hasOwn(identity, IDENTITY_FIELD.PUBLICATION)) {
    reject(RECORD_REJECTION.MISSING_FIELD, 'identity.publication must be present (null until set)');
  }
  requireNullableObject(identity[IDENTITY_FIELD.PUBLICATION], 'identity.publication');
}

function validatePlan(plan) {
  requireObject(plan, RUN_FIELD.PLAN);
  for (const field of [
    PLAN_FIELD.MANIFEST_DIGEST, PLAN_FIELD.DATASET_DIGEST, PLAN_FIELD.WORKLOAD_PLAN_DIGEST,
    PLAN_FIELD.MEASUREMENT_PLAN_DIGEST, PLAN_FIELD.SEMANTIC_PROFILE_ID,
    PLAN_FIELD.SEMANTIC_PROFILE_DIGEST, PLAN_FIELD.RETRY_POLICY_ID,
    PLAN_FIELD.OPEN_LOOP_PROFILE_ID, PLAN_FIELD.WORKLOAD_PROFILE_ID,
  ]) {
    requireText(plan[field], `plan.${field}`);
  }
  // The executed workload configuration; admission recomputes its identity.
  requireObject(plan[PLAN_FIELD.WORKLOAD], 'plan.workload');
  // A smoke run has no sweep plan; admission requires one for capacity runs.
  if (plan[PLAN_FIELD.SWEEP_PLAN_DIGEST] !== null) {
    requireText(plan[PLAN_FIELD.SWEEP_PLAN_DIGEST], 'plan.sweepPlanDigest');
  }
  requireTiming(plan[PLAN_FIELD.OFFERED_RATE_PER_SEC], 'plan.offeredRatePerSec');
  requireEnum(plan[PLAN_FIELD.PROFILE_CLASS], objectValues(BENCHMARK_PROFILE_CLASS),
    'plan.profileClass');
  requireText(plan[PLAN_FIELD.OPERATION_SLICE_DIGEST], 'plan.operationSliceDigest');
  const planned = requireObject(plan[PLAN_FIELD.PLANNED_OPERATION_COUNTS],
    'plan.plannedOperationCounts');
  for (const [kind, n] of Object.entries(planned)) {
    requireCount(n, `plan.plannedOperationCounts.${kind}`);
  }
  requireCount(plan[PLAN_FIELD.REPETITION], 'plan.repetition');
  requireCount(plan[PLAN_FIELD.ORDER_INDEX], 'plan.orderIndex');
  const warmup = requireObject(plan[PLAN_FIELD.WARMUP], 'plan.warmup');
  requireCount(warmup.operations, 'plan.warmup.operations');
  if (warmup.operations === 0) {
    if (warmup.digest !== null) {
      reject(RECORD_REJECTION.INVALID_TEXT, 'plan.warmup.digest must be null without warm-up');
    }
  } else {
    requireText(warmup.digest, 'plan.warmup.digest');
  }
}

function validateHosts(hosts, at) {
  requireArray(hosts, at).forEach((host, idx) => {
    requireObject(host, `${at}[${idx}]`);
    requireText(host.hostId, `${at}[${idx}].hostId`);
    requireText(host.ip, `${at}[${idx}].ip`);
    requireText(host.hostname, `${at}[${idx}].hostname`);
    requireText(host.bootId, `${at}[${idx}].bootId`);
    requireCount(host.cpus, `${at}[${idx}].cpus`);
    requireTiming(host.memGb, `${at}[${idx}].memGb`);
  });
}

function validateTableRows(rows, at) {
  requireObject(rows, at);
  for (const [table, n] of Object.entries(rows)) requireCount(n, `${at}.${table}`);
}

// Dataset evidence is the product-content snapshot verification of
// benchmark-oltp-state-reconciliation.js (verifyOltpLoadedDataset).
function validateDataset(dataset) {
  requireObject(dataset, 'deployment.dataset');
  requireText(dataset.resetMethod, 'deployment.dataset.resetMethod');
  const v = requireObject(dataset.verification, 'deployment.dataset.verification');
  requireEnum(v.status, objectValues(OLTP_DATASET_VERIFICATION_STATUS),
    'deployment.dataset.verification.status');
  requireText(v.method, 'deployment.dataset.verification.method');
  const streamingPreLoadFailure = v.status === OLTP_DATASET_VERIFICATION_STATUS.FAILED &&
    v.streaming === true && v.expectedLogicalChecksum === null;
  if (!streamingPreLoadFailure) {
    requireText(v.expectedLogicalChecksum, 'deployment.dataset.verification.expectedLogicalChecksum');
  }
  // Observed (and expected) table rows exist only when the loaded state was observed.
  if (v.status === OLTP_DATASET_VERIFICATION_STATUS.VERIFIED ||
      v.status === OLTP_DATASET_VERIFICATION_STATUS.MISMATCH) {
    validateTableRows(v.expectedTableRows, 'deployment.dataset.verification.expectedTableRows');
    requireText(v.observedLogicalChecksum,
      'deployment.dataset.verification.observedLogicalChecksum');
    validateTableRows(v.observedTableRows, 'deployment.dataset.verification.observedTableRows');
  }
}

// The client endpoint bound to its container. Only a deployment whose
// readiness was exhausted before the product named its client endpoint has
// none (null): its run never opened.
function validateEndpoint(deployment, readinessState) {
  const value = deployment[DEPLOYMENT_FIELD.ENDPOINT];
  if (value === null && readinessState === READINESS_STATE.EXHAUSTED) return;
  const endpoint = requireObject(value, 'deployment.endpoint');
  requireText(endpoint.host, 'deployment.endpoint.host');
  requireCount(endpoint.port, 'deployment.endpoint.port');
  requireText(endpoint.containerId, 'deployment.endpoint.containerId');
  requireText(endpoint.protocol, 'deployment.endpoint.protocol');
}

function validateEndpointAndLoadGenerator(deployment, readinessState) {
  validateEndpoint(deployment, readinessState);
  const generator = requireObject(deployment[DEPLOYMENT_FIELD.LOAD_GENERATOR],
    'deployment.loadGenerator');
  requireText(generator.host, 'deployment.loadGenerator.host');
  requireText(generator.nodeVersion, 'deployment.loadGenerator.nodeVersion');
  requireObject(generator.driverVersions, 'deployment.loadGenerator.driverVersions');
}

function validateEventsAndClosure(deployment) {
  requireArray(deployment[DEPLOYMENT_FIELD.EVENTS], 'deployment.events').forEach((e, idx) => {
    requireEnum(e.kind, objectValues(DEPLOYMENT_EVENT_KIND), `deployment.events[${idx}].kind`);
    requireIsoTime(e.at, `deployment.events[${idx}].at`);
  });
  const closure = requireObject(deployment[DEPLOYMENT_FIELD.CLOSURE], 'deployment.closure');
  requireEnum(closure.status, objectValues(CLOSURE_STATUS), 'deployment.closure.status');
  requireArray(closure.unclosed, 'deployment.closure.unclosed');
}

function validateDeployment(deployment) {
  requireObject(deployment, RUN_FIELD.DEPLOYMENT);
  validateHosts(deployment[DEPLOYMENT_FIELD.HOSTS], 'deployment.hosts');
  requireArray(deployment[DEPLOYMENT_FIELD.ROLES], 'deployment.roles').forEach((r, idx) => {
    requireText(r.role, `deployment.roles[${idx}].role`);
    requireText(r.host, `deployment.roles[${idx}].host`);
    requireText(r.containerId, `deployment.roles[${idx}].containerId`);
  });
  requireArray(deployment[DEPLOYMENT_FIELD.STORAGE], 'deployment.storage').forEach((s, idx) => {
    requireText(s.containerId, `deployment.storage[${idx}].containerId`);
    requireText(s.mount, `deployment.storage[${idx}].mount`);
    requireEnum(s.kind, objectValues(STORAGE_KIND), `deployment.storage[${idx}].kind`);
  });
  const readiness = requireObject(deployment[DEPLOYMENT_FIELD.READINESS], 'deployment.readiness');
  requireEnum(readiness.state, objectValues(READINESS_STATE), 'deployment.readiness.state');
  requireIsoTime(readiness.observedAt, 'deployment.readiness.observedAt');
  validateDataset(deployment[DEPLOYMENT_FIELD.DATASET]);
  validateEndpointAndLoadGenerator(deployment, readiness.state);
  validateEventsAndClosure(deployment);
  requireNullableObject(deployment[DEPLOYMENT_FIELD.PLACEMENT] ?? null, 'deployment.placement');
}

function validateAttemptTimings(attempts, at, catalogSize) {
  attempts.forEach((attempt, idx) => {
    requireObject(attempt, `${at}[${idx}]`);
    const started = requireTiming(attempt[ATTEMPT_FIELD.STARTED_MS], `${at}[${idx}].startedMs`);
    const ended = requireTiming(attempt[ATTEMPT_FIELD.ENDED_MS], `${at}[${idx}].endedMs`);
    if (ended < started) reject(RECORD_REJECTION.INVALID_TIMING, `${at}[${idx}] ends early`);
    requireText(attempt[ATTEMPT_FIELD.RESPONSE_DIGEST], `${at}[${idx}].responseDigest`);
    validateTimeline(FIELD_CHECKS, attempt[ATTEMPT_FIELD.TIMELINE] ?? [],
      `${at}[${idx}].timeline`, catalogSize);
  });
}

// Typed record-level checks; every other request invariant is owned by
// validateBenchmarkAccounting (benchmark-operation-outcome.js).
function validateRequests(requests, catalogSize = Infinity) {
  const seen = new Set();
  requests.forEach((request, idx) => {
    const at = `observations.requests[${idx}]`;
    requireObject(request, at);
    const opId = requireText(request[REQUEST_FIELD.OP_ID], `${at}.opId`);
    if (seen.has(opId)) reject(RECORD_REJECTION.DUPLICATE_OP_ID, `${at}.opId ${opId}`);
    seen.add(opId);
    requireTiming(request[REQUEST_FIELD.INTENDED_START_MS], `${at}.intendedStartMs`);
    validateAttemptTimings(requireArray(request[REQUEST_FIELD.ATTEMPTS], `${at}.attempts`),
      `${at}.attempts`, catalogSize);
    validateEvidenceCustody(FIELD_CHECKS, request[REQUEST_FIELD.RESPONSE_EVIDENCE],
      `${at}.custody`);
    if (request[REQUEST_FIELD.OUTCOME] === OPERATION_OUTCOME.UNRESOLVED) {
      requireEnum(request[REQUEST_FIELD.FAILURE_CLASS], UNRESOLVED_FAILURE_CLASSES,
        `${at}.failureClass`);
    }
  });
}

function recountAccounting(requests) {
  try {
    return validateBenchmarkAccounting(requests);
  } catch (err) {
    return reject(RECORD_REJECTION.ACCOUNTING_INVARIANT, err.message);
  }
}

function validateAccountingMatchesRequests(accounting, requests) {
  requireObject(accounting, 'observations.accounting');
  const recount = recountAccounting(requests);
  if (serializeJsonData(recount, {sortKeys: true}) !==
      serializeJsonData(accounting, {sortKeys: true})) {
    reject(RECORD_REJECTION.ACCOUNTING_MISMATCH,
      `observations.accounting ${jsonStringify(accounting)} != recount ${jsonStringify(recount)}`);
  }
}

function validateWindow(window) {
  requireObject(window, 'observations.window');
  requireTiming(window[WINDOW_FIELD.SCHEDULED_MS], 'observations.window.scheduledMs');
  requireTiming(window[WINDOW_FIELD.DRAIN_MS], 'observations.window.drainMs');
  requireTiming(window[WINDOW_FIELD.DRAIN_OVERRUN_MS], 'observations.window.drainOverrunMs');
  requireIsoTime(window[WINDOW_FIELD.STARTED_AT], 'observations.window.startedAt');
  requireIsoTime(window[WINDOW_FIELD.ENDED_AT], 'observations.window.endedAt');
}

function validateObservationRates(observations, profileClass) {
  const isSmoke = profileClass === BENCHMARK_PROFILE_CLASS.SMOKE;
  for (const field of CAPACITY_RATE_FIELDS) {
    if (observations[field] === undefined) continue;
    if (isSmoke) reject(RECORD_REJECTION.INVALID_TIMING, `smoke observations.${field} forbidden`);
    requireTiming(observations[field], `observations.${field}`);
  }
  const conflictRate = observations[OBSERVATIONS_FIELD.CONFLICT_EXHAUSTED_RATE];
  if (conflictRate !== undefined &&
      !(conflictRate === null && observations.accounting?.issued === 0)) {
    requireTiming(conflictRate, 'observations.conflictExhaustedRate');
  }
  if (observations[OBSERVATIONS_FIELD.RATE_DENOMINATORS] !== undefined) {
    requireObject(observations[OBSERVATIONS_FIELD.RATE_DENOMINATORS],
      'observations.rateDenominators');
  }
}

function validateObservations(observations, profileClass) {
  requireObject(observations, RUN_FIELD.OBSERVATIONS);
  const runStatus = requireEnum(observations[OBSERVATIONS_FIELD.RUN_STATUS],
    objectValues(BENCHMARK_RUN_STATUS), 'observations.runStatus');
  const requests = requireArray(observations[OBSERVATIONS_FIELD.REQUESTS],
    'observations.requests');
  const catalog = observations[OBSERVATIONS_FIELD.STATEMENT_CATALOG];
  if (catalog !== undefined) {
    validateStatementCatalog(FIELD_CHECKS, catalog, 'observations.statementCatalog');
  }
  validateRequests(requests, catalog?.length ?? Infinity);
  validateAccountingMatchesRequests(observations[OBSERVATIONS_FIELD.ACCOUNTING], requests);
  validateObservationRates(observations, profileClass);
  if (arrayIncludes(RUNS_WITHOUT_WINDOW, runStatus)) {
    if (observations.accounting.issued !== 0) {
      reject(RECORD_REJECTION.ACCOUNTING_INVARIANT, `${runStatus} run issued requests`);
    }
    if (runStatus === BENCHMARK_RUN_STATUS.SETUP_FAILED) {
      const setup = requireObject(observations[OBSERVATIONS_FIELD.SETUP], 'observations.setup');
      requireText(setup.failureClass, 'observations.setup.failureClass');
    }
    return;
  }
  validateWindow(observations[OBSERVATIONS_FIELD.WINDOW]);
  requireText(observations[OBSERVATIONS_FIELD.EXECUTED_OPERATIONS_DIGEST],
    'observations.executedOperationsDigest');
  requireNullableObject(observations[OBSERVATIONS_FIELD.RESOURCES] ?? null,
    'observations.resources');
  const network = requireNullableObject(observations[OBSERVATIONS_FIELD.NETWORK] ?? null,
    'observations.network');
  if (network) requireEnum(network.scope, objectValues(NETWORK_SCOPE), 'observations.network.scope');
  validateRoundTrip(FIELD_CHECKS, network?.roundTrip, 'observations.network.roundTrip');
  const wat = observations.windowAlignedTelemetry;
  if (wat !== undefined) {
    requireObject(wat, 'observations.windowAlignedTelemetry');
    requireEnum(wat.schemaVersion, ['scenario-b-window-aligned-telemetry/v1'],
      'observations.windowAlignedTelemetry.schemaVersion');
    requireIsoTime(wat.preCapturedAt, 'observations.windowAlignedTelemetry.preCapturedAt');
    requireIsoTime(wat.postCapturedAt, 'observations.windowAlignedTelemetry.postCapturedAt');
    requireEnum(requireObject(wat.callCellTelemetry,
      'observations.windowAlignedTelemetry.callCellTelemetry').status,
    ['measured', 'unavailable'], 'observations.windowAlignedTelemetry.callCellTelemetry.status');
    requireEnum(requireObject(wat.partitionPlacement,
      'observations.windowAlignedTelemetry.partitionPlacement').status,
    ['measured', 'unavailable'], 'observations.windowAlignedTelemetry.partitionPlacement.status');
  }
}

function validateCorrectness(correctness) {
  requireObject(correctness, RUN_FIELD.CORRECTNESS);
  const gate = requireNullableObject(correctness[CORRECTNESS_FIELD.SEMANTIC_GATE] ?? null,
    'correctness.semanticGate');
  if (gate) {
    requireText(gate[CORRECTNESS_FIELD.STATUS], 'correctness.semanticGate.status');
    for (const list of [CORRECTNESS_FIELD.PASSED, CORRECTNESS_FIELD.FAILED,
      CORRECTNESS_FIELD.MISSING]) {
      requireArray(gate[list], `correctness.semanticGate.${list}`);
    }
    requireNullableObject(gate[CORRECTNESS_FIELD.BINDING] ?? null,
      'correctness.semanticGate.binding');
  }
  const finalState = requireNullableObject(correctness[CORRECTNESS_FIELD.FINAL_STATE] ?? null,
    'correctness.finalState');
  if (finalState) {
    for (const side of [CORRECTNESS_FIELD.BEFORE, CORRECTNESS_FIELD.AFTER]) {
      const snapshot = requireObject(finalState[side], `correctness.finalState.${side}`);
      const rows = requireObject(snapshot[CORRECTNESS_FIELD.TABLE_ROWS],
        `correctness.finalState.${side}.tableRows`);
      for (const [table, n] of Object.entries(rows)) {
        requireCount(n, `correctness.finalState.${side}.tableRows.${table}`);
      }
    }
  }
}

function digestedRunContent(run) {
  const {publication: _publication, ...identity} = run[RUN_FIELD.IDENTITY];
  return {
    observations: run[RUN_FIELD.OBSERVATIONS],
    correctness: run[RUN_FIELD.CORRECTNESS],
    deployment: run[RUN_FIELD.DEPLOYMENT],
    identity,
    plan: run[RUN_FIELD.PLAN],
  };
}

// sha256 over canonical JSON of observations + correctness + deployment + identity
// + plan. identity.publication is excluded: the publisher fills it after the run.
function computeRunObservationsDigest(run) {
  return digest(digestedRunContent(run));
}

const computeRawObservationRunDigest = computeRunObservationsDigest;

const SEMANTIC_GATE_CASE_STATUS = objectFreeze({
  PASSED: 'passed',
  FAILED: 'failed',
  ERRORED: 'errored',
  NOT_EXECUTED: 'not-executed',
  REFUSED: 'refused',
});

const SEMANTIC_GATE_FAILURE_KIND = objectFreeze({
  PRODUCT_ANOMALY: 'product_anomaly',
  EVIDENCE_INSUFFICIENT: 'evidence_insufficient',
  PROBE_INAPPLICABLE: 'probe_inapplicable',
});

const DURABILITY_CASE_IDS = objectFreeze([
  'durability',
  'scenario-a-durable-commit-v1',
]);

const DURABILITY_REQUIRED_PROOF_IDS = objectFreeze([
  'isolation:atomicCommitRequired',
  'isolation:successfulCommitDurable',
]);

const DURABILITY_FAULT_EVIDENCE_CODES = objectFreeze([
  'pg_host_only_fault_insufficient',
  'fault_incarnation_unchanged',
  'storage_continuity_invalid',
  'fault_evidence_missing',
]);

const DURABILITY_DATA_REPLICA_ROLES = objectFreeze([
  'lagrange-node',
  'postgres-primary',
  'postgres-standby',
  'tikv',
  'data-replica',
]);

const DURABILITY_ENDPOINT_ONLY_ROLES = objectFreeze([
  'tidb',
  'pg-host-only',
  'sys-postgres-wire',
]);

const DURABILITY_RETAINED_OBLIGATIONS = objectFreeze([
  'committed_payment_rows',
  'full_oltp_state_sha256',
]);

const TARGET_DURABILITY_CONTRACT = objectFreeze({
  'lagrange': objectFreeze({
    system: 'lagrange',
    allowedRoles: objectFreeze(['lagrange-node']),
  }),
  'pg-single-primary': objectFreeze({
    system: 'postgresql',
    allowedRoles: objectFreeze(['postgres-primary']),
  }),
  'pg-patroni-sync-ha-rf3': objectFreeze({
    system: 'postgresql',
    allowedRoles: objectFreeze(['postgres-primary', 'postgres-standby']),
  }),
  'tidb-tikv': objectFreeze({
    system: 'tidb-tikv',
    allowedRoles: objectFreeze(['tikv']),
  }),
});

const ARTIFACT_SHA256_PATTERN = /^[0-9a-f]{64}$/u;

function isPlainRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = objectGetPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function ownProp(record, key) {
  return isPlainRecord(record) && objectHasOwn(record, key) ? record[key] : undefined;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && stringTrim(value) !== '';
}

function isDurabilityProofCase(proofCase) {
  const caseId = ownProp(proofCase, 'caseId') ?? ownProp(proofCase, 'id');
  return arrayIncludes(DURABILITY_CASE_IDS, caseId);
}

function classifyCanonicalCaseFailure(caseId, failures) {
  const codes = Array.isArray(failures) ? failures : [];
  if (arrayIncludes(DURABILITY_CASE_IDS, caseId) && codes.length > 0 &&
      arrayEvery(codes, (code) => arrayIncludes(DURABILITY_FAULT_EVIDENCE_CODES, code))) {
    return SEMANTIC_GATE_FAILURE_KIND.EVIDENCE_INSUFFICIENT;
  }
  return SEMANTIC_GATE_FAILURE_KIND.PRODUCT_ANOMALY;
}

function hasAllRequiredStrings(items, required) {
  if (!Array.isArray(items)) return false;
  return arrayEvery(required, (req) => arrayIncludes(items, req));
}

function validatePassedProofRecord(proofRecord, expectedProofIds) {
  if (!isPlainRecord(proofRecord)) return false;
  if (ownProp(proofRecord, 'status') !== SEMANTIC_GATE_CASE_STATUS.PASSED) return false;
  if (!isNonEmptyString(ownProp(proofRecord, 'evidenceId')) ||
      !isNonEmptyString(ownProp(proofRecord, 'system'))) {
    return false;
  }
  const sha = ownProp(proofRecord, 'artifactSha256');
  if (typeof sha !== 'string' || !ARTIFACT_SHA256_PATTERN.test(sha)) return false;
  const recordProofIds = ownProp(proofRecord, 'proofIds');
  return Array.isArray(recordProofIds) &&
    recordProofIds.length > 0 &&
    recordProofIds.length === expectedProofIds.length &&
    new Set(recordProofIds).size === expectedProofIds.length &&
    arrayEvery(recordProofIds, isCanonicalScenarioAProofId) &&
    hasAllRequiredStrings(recordProofIds, expectedProofIds);
}

function validateFaultTargetShape(faultTarget, faultEvidence, reasons) {
  if (!isPlainRecord(faultTarget)) {
    reasons.push('pg_host_only_fault_insufficient');
    return null;
  }
  const nodeId = isNonEmptyString(ownProp(faultTarget, 'nodeId')) ?
    stringTrim(ownProp(faultTarget, 'nodeId')) : '';
  const role = isNonEmptyString(ownProp(faultTarget, 'role')) ?
    stringTrim(ownProp(faultTarget, 'role')) : '';
  const containerId = isNonEmptyString(ownProp(faultEvidence, 'containerId')) ?
    stringTrim(ownProp(faultEvidence, 'containerId')) : nodeId;
  const isDataReplica = ownProp(faultTarget, 'isDataReplica') === true &&
    arrayIncludes(DURABILITY_DATA_REPLICA_ROLES, role) &&
    !arrayIncludes(DURABILITY_ENDPOINT_ONLY_ROLES, role);
  const pgHostOnly = ownProp(faultTarget, 'pgHostOnly') === true;
  if (!nodeId || !role || !isDataReplica || pgHostOnly || containerId !== nodeId) {
    reasons.push('pg_host_only_fault_insufficient');
  }
  return {nodeId, role, containerId};
}

function validateTimestampOrder(startedAtBefore, startedAtAfter) {
  if (!isNonEmptyString(startedAtBefore) || !isNonEmptyString(startedAtAfter)) return false;
  const beforeText = stringTrim(startedAtBefore);
  const afterText = stringTrim(startedAtAfter);
  if (beforeText === afterText) return false;
  const beforeMs = dateParse(beforeText);
  const afterMs = dateParse(afterText);
  return numberIsFinite(beforeMs) && numberIsFinite(afterMs) && afterMs > beforeMs;
}

function validateFaultIncarnationFields(faultEvidence, nodeId, reasons) {
  const beforeInc = ownProp(faultEvidence, 'beforeIncarnation');
  const afterInc = ownProp(faultEvidence, 'afterIncarnation');
  if (!isNonEmptyString(beforeInc) || !isNonEmptyString(afterInc) ||
      stringTrim(beforeInc) === stringTrim(afterInc)) {
    reasons.push('fault_incarnation_unchanged');
    return;
  }
  const startedAtBefore = ownProp(faultEvidence, 'startedAtBefore');
  const startedAtAfter = ownProp(faultEvidence, 'startedAtAfter');
  const hasTimestamps = startedAtBefore !== undefined || startedAtAfter !== undefined;
  if (!hasTimestamps) return;
  if (!validateTimestampOrder(startedAtBefore, startedAtAfter)) {
    reasons.push('fault_incarnation_unchanged');
    return;
  }
  if (nodeId && (stringTrim(beforeInc) !== `${nodeId}:${stringTrim(startedAtBefore)}` ||
      stringTrim(afterInc) !== `${nodeId}:${stringTrim(startedAtAfter)}`)) {
    reasons.push('fault_incarnation_unchanged');
  }
}

function validateFaultContinuityAndHost(faultEvidence, reasons) {
  const host = ownProp(faultEvidence, 'host') ?? ownProp(ownProp(faultEvidence, 'faultTarget'), 'host');
  if (!isNonEmptyString(host)) {
    reasons.push('fault_evidence_missing');
  }
  const continuity = ownProp(faultEvidence, 'storageContinuity');
  const obligations = ownProp(faultEvidence, 'retainedObligations');
  if (continuity !== 'preserved' ||
      !hasAllRequiredStrings(obligations, DURABILITY_RETAINED_OBLIGATIONS)) {
    reasons.push('storage_continuity_invalid');
  }
  return isNonEmptyString(host) ? stringTrim(host) : '';
}

function listOrEmpty(value) {
  return Array.isArray(value) ? value : [];
}

function listContainsKeyValue(items, key, expected) {
  return items.length === 0 || arraySome(items, (entry) => ownProp(entry, key) === expected);
}

function checkRunHostMembership(host, run) {
  const deployment = ownProp(run, 'deployment');
  const identity = ownProp(run, 'identity');
  const loadGenHost = ownProp(ownProp(deployment, 'loadGenerator'), 'host');
  if (!host || (host === loadGenHost && !loadGeneratorSharesProductHost(run))) return false;
  const inRoles = listContainsKeyValue(listOrEmpty(ownProp(deployment, 'roles')), 'host', host);
  const inProducts = listContainsKeyValue(listOrEmpty(ownProp(identity, 'products')), 'host', host);
  const inHosts = listContainsKeyValue(listOrEmpty(ownProp(deployment, 'hosts')), 'ip', host);
  return inRoles && inProducts && inHosts;
}

function checkMatchedRoleBinding(matchedRole, role, host) {
  if (!isPlainRecord(matchedRole)) return false;
  return ownProp(matchedRole, 'host') === host && ownProp(matchedRole, 'role') === role;
}

function checkMatchedProductBinding(matchedProduct, role, host) {
  if (!isPlainRecord(matchedProduct)) return false;
  return ownProp(matchedProduct, 'host') === host && ownProp(matchedProduct, 'role') === role;
}

function checkMatchedStorageBinding(matchedStorage, role, host) {
  if (!isPlainRecord(matchedStorage)) return false;
  if (ownProp(matchedStorage, 'kind') !== STORAGE_KIND.HOST_VOLUME) return false;
  const storageHost = ownProp(matchedStorage, 'host');
  if (storageHost !== undefined && storageHost !== host) return false;
  const storageRole = ownProp(matchedStorage, 'role');
  return storageRole === undefined || storageRole === role;
}

function checkProductListsContainTarget(nodeId, role, host, deployment, identity) {
  const depProducts = listOrEmpty(ownProp(deployment, 'products'));
  const idProducts = listOrEmpty(ownProp(identity, 'products'));
  if (depProducts.length === 0 && idProducts.length === 0) return false;
  for (const list of [depProducts, idProducts]) {
    if (list.length === 0) continue;
    const matched = arrayFind(list, (p) => ownProp(p, 'containerId') === nodeId);
    if (!checkMatchedProductBinding(matched, role, host)) return false;
  }
  return true;
}

function checkContainerBindingsInRun(nodeId, role, host, run) {
  if (!isNonEmptyString(nodeId) || !isNonEmptyString(role) || !isNonEmptyString(host)) {
    return false;
  }
  const deployment = ownProp(run, 'deployment');
  const identity = ownProp(run, 'identity');
  const roles = listOrEmpty(ownProp(deployment, 'roles'));
  const storage = listOrEmpty(ownProp(deployment, 'storage'));
  if (roles.length === 0 || storage.length === 0) return false;
  const matchedRole = arrayFind(roles, (r) => ownProp(r, 'containerId') === nodeId);
  if (!checkMatchedRoleBinding(matchedRole, role, host)) return false;
  if (!checkProductListsContainTarget(nodeId, role, host, deployment, identity)) {
    return false;
  }
  const matchedStorage = arrayFind(storage, (s) => ownProp(s, 'containerId') === nodeId);
  return checkMatchedStorageBinding(matchedStorage, role, host);
}

function trimmedOrEmpty(value) {
  return isNonEmptyString(value) ? stringTrim(value) : '';
}

function extractFaultTargetCoordinates(proofCase) {
  const faultEvidence = ownProp(proofCase, 'faultEvidence');
  const faultTarget = ownProp(faultEvidence, 'faultTarget');
  if (!isPlainRecord(faultEvidence) || !isPlainRecord(faultTarget)) return null;
  const nodeId = trimmedOrEmpty(ownProp(faultTarget, 'nodeId'));
  const role = trimmedOrEmpty(ownProp(faultTarget, 'role'));
  const containerId = trimmedOrEmpty(ownProp(faultEvidence, 'containerId')) || nodeId;
  const host = trimmedOrEmpty(ownProp(faultEvidence, 'host') ?? ownProp(faultTarget, 'host'));
  if (!nodeId || !role || !host || containerId !== nodeId) return null;
  return {nodeId, role, host};
}

function hasPositiveFaultTargetDeploymentJoin(proofCase, run) {
  if (!isPlainRecord(proofCase) || !isPlainRecord(run)) return false;
  const coords = extractFaultTargetCoordinates(proofCase);
  if (!coords) return false;
  return checkRunHostMembership(coords.host, run) &&
    checkContainerBindingsInRun(coords.nodeId, coords.role, coords.host, run);
}

function matchesTargetDurabilityContract(contract, targetInfo, proofSystem, gateSystem) {
  if (!contract) return true;
  if (!targetInfo || !arrayIncludes(contract.allowedRoles, targetInfo.role)) return false;
  if (proofSystem !== contract.system) return false;
  return !isNonEmptyString(gateSystem) || gateSystem === contract.system;
}

function validateDurabilityRunBinding({proofCase, targetInfo, host, run, reasons}) {
  if (!isPlainRecord(run)) return;
  const contract = ownProp(TARGET_DURABILITY_CONTRACT, run.targetId);
  const proofSystem = ownProp(ownProp(proofCase, 'proofRecord'), 'system');
  const gateSystem = ownProp(ownProp(ownProp(run, 'correctness'), 'semanticGate'), 'system');
  const nodeId = ownProp(targetInfo, 'nodeId');
  const role = ownProp(targetInfo, 'role');
  if (!matchesTargetDurabilityContract(contract, targetInfo, proofSystem, gateSystem) ||
      !checkRunHostMembership(host, run) ||
      !checkContainerBindingsInRun(nodeId, role, host, run)) {
    reasons.push('durability_fault_target_unbound');
  }
}

function hasCaseFailureMetadata(proofCase) {
  const failureKind = ownProp(proofCase, 'failureKind');
  const failureReasons = ownProp(proofCase, 'failureReasons');
  const err = ownProp(proofCase, 'error');
  const reason = ownProp(proofCase, 'reason');
  return Boolean(failureKind || err || reason ||
    (Array.isArray(failureReasons) && failureReasons.length > 0));
}

function validateDurabilityFaultEvidence(proofCase, run = null, reasons = []) {
  const faultEvidence = ownProp(proofCase, 'faultEvidence');
  if (!isPlainRecord(faultEvidence)) {
    reasons.push('fault_evidence_missing');
    return objectFreeze({valid: false, reasons: objectFreeze(reasons)});
  }
  const targetInfo = validateFaultTargetShape(
    ownProp(faultEvidence, 'faultTarget'), faultEvidence, reasons,
  );
  const nodeId = ownProp(targetInfo, 'nodeId') || '';
  validateFaultIncarnationFields(faultEvidence, nodeId, reasons);
  const host = validateFaultContinuityAndHost(faultEvidence, reasons);
  validateDurabilityRunBinding({proofCase, targetInfo, host, run, reasons});
  return objectFreeze({
    valid: reasons.length === 0,
    reasons: objectFreeze(reasons),
  });
}

function validateCanonicalDurabilityCaseRecord(proofCase, run = null) {
  const reasons = [];
  if (!isPlainRecord(proofCase) || !isDurabilityProofCase(proofCase)) {
    return objectFreeze({valid: false, reasons: objectFreeze(['not_a_durability_case'])});
  }
  if (ownProp(proofCase, 'status') !== SEMANTIC_GATE_CASE_STATUS.PASSED ||
      hasCaseFailureMetadata(proofCase)) {
    reasons.push('durability_case_not_passed');
  }
  const caseId = ownProp(proofCase, 'caseId') ?? ownProp(proofCase, 'id');
  if (!hasCanonicalScenarioACaseProofIds(caseId, ownProp(proofCase, 'proofIds')) ||
      !validatePassedProofRecord(ownProp(proofCase, 'proofRecord'), DURABILITY_REQUIRED_PROOF_IDS)) {
    reasons.push('durability_proof_record_invalid');
  }
  return validateDurabilityFaultEvidence(proofCase, run, reasons);
}

function hasDurabilityRestartEvidence(proofCase, run = null) {
  if (!isPlainRecord(proofCase) || !isDurabilityProofCase(proofCase)) return false;
  return validateDurabilityFaultEvidence(proofCase, run, []).valid;
}

function hasValidNonDurabilityProofStatus(proofCase, proofIds) {
  return ownProp(proofCase, 'status') === SEMANTIC_GATE_CASE_STATUS.PASSED &&
    !hasCaseFailureMetadata(proofCase) &&
    validatePassedProofRecord(ownProp(proofCase, 'proofRecord'), listOrEmpty(proofIds));
}

function checkNonDurabilitySystemMatch(proofCase, run, reasons) {
  const contract = isPlainRecord(run) ? ownProp(TARGET_DURABILITY_CONTRACT, run.targetId) : null;
  const proofSystem = ownProp(ownProp(proofCase, 'proofRecord'), 'system');
  if (contract && proofSystem !== contract.system) {
    reasons.push('case_proof_system_mismatch');
  }
}

function validateCanonicalSemanticGateCaseRecord(proofCase, run = null) {
  if (!isPlainRecord(proofCase)) {
    return objectFreeze({valid: false, reasons: objectFreeze(['case_not_an_object'])});
  }
  if (isDurabilityProofCase(proofCase)) {
    return validateCanonicalDurabilityCaseRecord(proofCase, run);
  }
  const reasons = [];
  const caseId = ownProp(proofCase, 'caseId') ?? ownProp(proofCase, 'id');
  const proofIds = ownProp(proofCase, 'proofIds');
  if (!isNonEmptyString(caseId) || !Array.isArray(proofIds) || proofIds.length === 0) {
    reasons.push('case_identity_missing');
  } else if (!hasCanonicalScenarioACaseProofIds(caseId, proofIds)) {
    reasons.push('case_proof_ids_non_canonical');
  }
  const expectedProofIds = isNonEmptyString(caseId) ?
    ownProp(CANONICAL_SCENARIO_A_CASE_PROOF_IDS, caseId) ?? listOrEmpty(proofIds) :
    listOrEmpty(proofIds);
  if (!hasValidNonDurabilityProofStatus(proofCase, expectedProofIds)) {
    reasons.push('case_proof_record_not_passed');
  }
  checkNonDurabilitySystemMatch(proofCase, run, reasons);
  return objectFreeze({
    valid: reasons.length === 0,
    reasons: objectFreeze(reasons),
  });
}

function assignOptionalCaseFields(result, input) {
  if (ownProp(input, 'deploymentObservation') !== undefined) {
    result.deploymentObservation = input.deploymentObservation;
  }
  if (ownProp(input, 'observedEndpoint') !== undefined) {
    result.observedEndpoint = input.observedEndpoint;
  }
  if (ownProp(input, 'evidencePath') !== undefined) {
    result.evidencePath = input.evidencePath;
  }
  if (ownProp(input, 'cleanupError') !== undefined) {
    result.cleanupError = input.cleanupError;
  }
}

function extractExecutedCaseArtifacts(input) {
  const outcome = ownProp(input, 'outcome');
  const evaluation = ownProp(input, 'evaluation') ?? ownProp(outcome, 'evaluation');
  const evidence = ownProp(input, 'evidence') ?? ownProp(outcome, 'evidence');
  const proofRecord = ownProp(input, 'proofRecord') ?? ownProp(outcome, 'proofRecord') ??
    ownProp(evidence, 'proofRecord');
  const faultEvidence = ownProp(input, 'faultEvidence') !== undefined ?
    input.faultEvidence : ownProp(evidence, 'faultEvidence');
  return {evaluation, proofRecord, faultEvidence};
}

function resolveExecutedCaseFailureReasons(evaluation, durReasons) {
  const evalFailures = listOrEmpty(ownProp(evaluation, 'failures'));
  if (evalFailures.length > 0) return [...evalFailures];
  return durReasons.length > 0 ? [...durReasons] : ['proof_validation_failed'];
}

function attachExecutedProofAndFault(result, caseId, proofRecord, faultEvidence) {
  if (isPlainRecord(proofRecord)) {
    result.proofRecord = proofRecord;
  }
  if (arrayIncludes(DURABILITY_CASE_IDS, caseId) && isPlainRecord(faultEvidence)) {
    result.faultEvidence = faultEvidence;
  }
}

function applyExecutedCaseOutcome(result, caseId, input) {
  const {evaluation, proofRecord, faultEvidence} = extractExecutedCaseArtifacts(input);
  const classify = typeof input.classifyFailure === 'function' ?
    input.classifyFailure : classifyCanonicalCaseFailure;
  const evalPassed = Boolean(ownProp(evaluation, 'passed'));
  const candidate = {...result, status: SEMANTIC_GATE_CASE_STATUS.PASSED};
  attachExecutedProofAndFault(candidate, caseId, proofRecord, faultEvidence);
  const isDur = arrayIncludes(DURABILITY_CASE_IDS, caseId);
  const durValidation = isDur && evalPassed ?
    validateCanonicalDurabilityCaseRecord(candidate) : {valid: true, reasons: []};
  const passed = evalPassed && durValidation.valid &&
    validatePassedProofRecord(proofRecord, result.proofIds);
  result.status = passed ? SEMANTIC_GATE_CASE_STATUS.PASSED : SEMANTIC_GATE_CASE_STATUS.FAILED;
  if (!passed) {
    const rawFailures = resolveExecutedCaseFailureReasons(evaluation, durValidation.reasons);
    result.failureReasons = rawFailures;
    result.failureKind = classify(caseId, rawFailures);
  }
  attachExecutedProofAndFault(result, caseId, proofRecord, faultEvidence);
}

function formatCaseErrorText(rawError) {
  if (typeof rawError === 'string') return rawError;
  return String(ownProp(rawError, 'message') || rawError);
}

function resolveFailureReasonsOrDefault(input, fallback) {
  const raw = ownProp(input, 'failureReasons');
  return Array.isArray(raw) ? [...raw] : fallback;
}

function applyNonExecutedCaseOutcome(result, explicitStatus, input) {
  if (explicitStatus === SEMANTIC_GATE_CASE_STATUS.NOT_EXECUTED ||
      explicitStatus === SEMANTIC_GATE_CASE_STATUS.REFUSED) {
    result.status = explicitStatus;
    result.reason = ownProp(input, 'reason');
    return;
  }
  const failureKind = ownProp(input, 'failureKind') ??
    SEMANTIC_GATE_FAILURE_KIND.EVIDENCE_INSUFFICIENT;
  if (explicitStatus === SEMANTIC_GATE_CASE_STATUS.ERRORED ||
      ownProp(input, 'error') !== undefined) {
    result.status = SEMANTIC_GATE_CASE_STATUS.ERRORED;
    result.error = formatCaseErrorText(ownProp(input, 'error'));
    result.failureKind = failureKind;
    result.failureReasons = resolveFailureReasonsOrDefault(input, ['case_errored']);
    return;
  }
  result.status = SEMANTIC_GATE_CASE_STATUS.FAILED;
  result.failureKind = failureKind;
  result.failureReasons = resolveFailureReasonsOrDefault(input, []);
}

function buildCanonicalSemanticGateCaseRecord(input = {}) {
  const proofCase = ownProp(input, 'proofCase');
  const caseId = ownProp(proofCase, 'id') ?? ownProp(input, 'caseId');
  const rawProofIds = ownProp(proofCase, 'proofIds') ?? ownProp(input, 'proofIds');
  const result = {
    caseId,
    proofIds: [...listOrEmpty(rawProofIds)],
    binding: ownProp(input, 'binding') ?? null,
  };
  if (ownProp(input, 'outcome') !== undefined || ownProp(input, 'evaluation') !== undefined) {
    applyExecutedCaseOutcome(result, caseId, input);
  } else {
    applyNonExecutedCaseOutcome(result, ownProp(input, 'status'), input);
  }
  assignOptionalCaseFields(result, input);
  return objectFreeze(result);
}

function buildClaimKey({targetId, scenario, subkind, offeredRatePerSec, repetition}) {
  return `${targetId}/${scenario}/${subkind}/${offeredRatePerSec}/${repetition}`;
}

function hasValidProofListEntry(proof) {
  if (!isPlainRecord(proof)) return false;
  const ids = ownProp(proof, 'proofIds');
  return Array.isArray(ids) && ids.length > 0 &&
    new Set(ids).size === ids.length &&
    arrayEvery(ids, isCanonicalScenarioAProofId);
}

function validateGateCaseProofIdsOnRecord(proofCase) {
  if (!isPlainRecord(proofCase)) {
    rejectSemanticGate(RECORD_REJECTION.MISSING_FIELD, 'semanticGate case must be an object');
  }
  const caseId = ownProp(proofCase, 'caseId') ?? ownProp(proofCase, 'id');
  const proofIds = ownProp(proofCase, 'proofIds');
  if (Array.isArray(proofIds) && proofIds.length > 0 &&
      !hasCanonicalScenarioACaseProofIds(caseId, proofIds)) {
    rejectSemanticGate(
      RECORD_REJECTION.NON_CANONICAL_PROOF_IDS,
      `semanticGate case ${String(caseId)} carries non-canonical proofIds`,
    );
  }
  const proofRecord = ownProp(proofCase, 'proofRecord');
  if (isPlainRecord(proofRecord) && Array.isArray(ownProp(proofRecord, 'proofIds')) &&
      !hasCanonicalScenarioACaseProofIds(caseId, proofRecord.proofIds)) {
    rejectSemanticGate(
      RECORD_REJECTION.NON_CANONICAL_PROOF_IDS,
      `semanticGate case ${String(caseId)} proofRecord carries non-canonical proofIds`,
    );
  }
}

function isGateBoundToRunEndpoint(gate, run) {
  const binding = ownProp(gate, 'binding');
  const endpoint = ownProp(ownProp(run, 'deployment'), 'endpoint');
  if (!isPlainRecord(binding) || !isPlainRecord(endpoint)) return false;
  return ownProp(binding, 'containerId') === ownProp(endpoint, 'containerId');
}

function validatePassedDurabilityCaseOnRecord(proofCase, run) {
  if (!isDurabilityProofCase(proofCase) ||
      ownProp(proofCase, 'status') !== SEMANTIC_GATE_CASE_STATUS.PASSED) {
    return;
  }
  if (!hasPositiveFaultTargetDeploymentJoin(proofCase, run)) {
    rejectSemanticGate(
      RECORD_REJECTION.UNBOUND_FAULT_TARGET,
      'durability faultEvidence target does not exist in deployment roles/products/storage',
    );
  }
  const durVerdict = validateCanonicalDurabilityCaseRecord(proofCase, run);
  if (!durVerdict.valid) {
    rejectSemanticGate(RECORD_REJECTION.UNBOUND_FAULT_TARGET, durVerdict.reasons.join(', '));
  }
}

function validatePassedGateSummaryProofSet(gate) {
  if (ownProp(gate, 'status') !== SEMANTIC_GATE_CASE_STATUS.PASSED) return;
  const passedIds = ownProp(gate, 'passed');
  if (!Array.isArray(passedIds) || passedIds.length !== CANONICAL_SCENARIO_A_PROOF_IDS.length ||
      !hasExactCanonicalScenarioAProofIdSet(passedIds)) {
    rejectSemanticGate(
      RECORD_REJECTION.NON_CANONICAL_PROOF_IDS,
      'correctness.semanticGate.passed does not match canonical Scenario A proof ID set',
    );
  }
}

function validateRunSemanticGateEvidence(run) {
  const gate = ownProp(ownProp(run, RUN_FIELD.CORRECTNESS), CORRECTNESS_FIELD.SEMANTIC_GATE);
  if (!isPlainRecord(gate)) return;
  const proofs = ownProp(gate, 'proofs');
  if (Array.isArray(proofs) && !arrayEvery(proofs, hasValidProofListEntry)) {
    rejectSemanticGate(
      RECORD_REJECTION.NON_CANONICAL_PROOF_IDS,
      'correctness.semanticGate.proofs contains non-canonical proofIds',
    );
  }
  const boundToRun = isGateBoundToRunEndpoint(gate, run);
  const isPassedGate = ownProp(gate, 'status') === SEMANTIC_GATE_CASE_STATUS.PASSED;
  const cases = ownProp(gate, 'cases');
  if (!Array.isArray(cases) || cases.length === 0) {
    if (isPassedGate && boundToRun) {
      rejectSemanticGate(
        RECORD_REJECTION.MISSING_FIELD,
        'passed correctness.semanticGate requires non-empty canonical cases',
      );
    }
    return;
  }
  for (const proofCase of cases) {
    validateGateCaseProofIdsOnRecord(proofCase);
    if (boundToRun) validatePassedDurabilityCaseOnRecord(proofCase, run);
  }
  if (boundToRun) validatePassedGateSummaryProofSet(gate);
}

function validateRunRecord(run) {
  if (!run || typeof run !== 'object') reject(RECORD_REJECTION.NOT_AN_OBJECT, 'run record');
  requireEnum(run[RUN_FIELD.RECORD_TYPE], [RAW_RECORD_TYPE.RUN], 'recordType');
  requireEnum(run[RUN_FIELD.SCHEMA_VERSION], [RAW_OBSERVATION_SCHEMA.V2], 'schemaVersion');
  for (const field of [RUN_FIELD.CAMPAIGN_ID, RUN_FIELD.RUN_ID, RUN_FIELD.CLAIM_KEY,
    RUN_FIELD.TARGET_ID, RUN_FIELD.SUBKIND]) {
    requireText(run[field], field);
  }
  requireEnum(run[RUN_FIELD.SCENARIO], objectValues(BENCHMARK_SCENARIO), 'scenario');
  requireEnum(run[RUN_FIELD.EXECUTION_TARGET], objectValues(EXECUTION_TARGET), 'executionTarget');
  validateIdentity(run[RUN_FIELD.IDENTITY], productMayBeUnanswered(run));
  validatePlan(run[RUN_FIELD.PLAN]);
  validateDeployment(run[RUN_FIELD.DEPLOYMENT]);
  validateObservations(run[RUN_FIELD.OBSERVATIONS], run[RUN_FIELD.PLAN]?.profileClass);
  validateCorrectness(run[RUN_FIELD.CORRECTNESS]);
  const expectedKey = buildClaimKey({
    targetId: run.targetId, scenario: run.scenario, subkind: run.subkind,
    offeredRatePerSec: run.plan.offeredRatePerSec, repetition: run.plan.repetition,
  });
  if (run[RUN_FIELD.CLAIM_KEY] !== expectedKey) {
    reject(RECORD_REJECTION.INVALID_TEXT, `claimKey ${run.claimKey} != ${expectedKey}`);
  }
  requireText(run[RUN_FIELD.RAW_OBSERVATIONS_DIGEST], RUN_FIELD.RAW_OBSERVATIONS_DIGEST);
  validateResearchSessionRunFields(FIELD_CHECKS, run);
  validateRunSemanticGateEvidence(run);
  return run;
}

function validateCampaignHeader(header) {
  requireObject(header, 'campaign header');
  requireEnum(header[HEADER_FIELD.RECORD_TYPE], [RAW_RECORD_TYPE.CAMPAIGN_HEADER], 'recordType');
  requireEnum(header[HEADER_FIELD.SCHEMA_VERSION], [RAW_OBSERVATION_SCHEMA.V2], 'schemaVersion');
  requireText(header[HEADER_FIELD.CAMPAIGN_ID], 'campaignId');
  requireIsoTime(header[HEADER_FIELD.STARTED_AT], 'startedAt');
  requireText(header[HEADER_FIELD.MANIFEST_DIGEST], 'manifestDigest');
  validateHarnessIdentity(header[HEADER_FIELD.HARNESS], 'harness');
  requireEnum(header[HEADER_FIELD.EXECUTION_TARGET], objectValues(EXECUTION_TARGET),
    'executionTarget');
  validateHosts(header[HEADER_FIELD.PHYSICAL_HOSTS], 'physicalHosts');
  validateSubstrate(FIELD_CHECKS, header.substrate, 'substrate');
  const pinned = requireArray(header[HEADER_FIELD.PRODUCTS], 'products');
  // A research header may pin nothing when it lists the unpinned targets.
  const research = header.manifest?.plan?.profileClass === BENCHMARK_PROFILE_CLASS.RESEARCH;
  if (pinned.length === 0 && !(research && header.unpinnedTargets?.length > 0)) {
    reject(RECORD_REJECTION.MISSING_FIELD, 'products must not be empty');
  }
  const keys = new Set();
  pinned.forEach((pin, idx) => {
    const at = `products[${idx}]`;
    requireObject(pin, at);
    for (const field of [PINNED_PRODUCT_FIELD.TARGET_ID, PINNED_PRODUCT_FIELD.PRODUCT,
      PINNED_PRODUCT_FIELD.ROLE]) {
      requireText(pin[field], `${at}.${field}`);
    }
    requireContentIdentity(pin[PINNED_PRODUCT_FIELD.CONTENT_IDENTITY], `${at}.contentIdentity`);
    validateReportedVersion(pin, at, true);
    requireArray(pin[PINNED_PRODUCT_FIELD.IMAGES], `${at}.images`).forEach((image, n) => {
      requireObject(image, `${at}.images[${n}]`);
      requireText(image.host, `${at}.images[${n}].host`);
      requireText(image.imageId, `${at}.images[${n}].imageId`);
    });
    const key = `${pin.targetId}|${pin.role}`;
    if (keys.has(key)) reject(RECORD_REJECTION.INVALID_TEXT, `products pins ${key} twice`);
    keys.add(key);
  });
  return header;
}

// ---- retained (non-admissible) lines ----
//
// A raw observation file may hold lines of an earlier schema (the retained
// forensic campaigns). Publication never interprets them: it keeps only the
// retention envelope (record id, stored digest, the campaign commit of the
// preceding retained campaign header) so a withdrawn claim can name the record
// and its invalidation. Reading and verifying those lines is the forensic
// reader's job (raw-observation-forensic-reader.js), reachable only from the
// recomputation path.

function parseLine(line, file, lineNo) {
  try {
    return jsonParse(line);
  } catch (err) {
    return reject(RECORD_REJECTION.CORRUPT_LINE, `${file}:${lineNo} is not JSON: ${err.message}`);
  }
}

function retainLine(parsed, file, lineNo, out) {
  if (parsed?.recordType === RAW_RECORD_TYPE.CAMPAIGN_HEADER) {
    out.retainedCampaignCommit = requireText(parsed.gitCommit, `${file}:${lineNo} gitCommit`);
    return;
  }
  out.retainedReferences.push(Object.freeze({
    file,
    campaignGitCommit: out.retainedCampaignCommit,
    recordId: requireText(parsed?.receiptId, `${file}:${lineNo} receiptId`),
    rawObservationsDigest: requireText(parsed?.rawObservationsDigest,
      `${file}:${lineNo} rawObservationsDigest`),
  }));
}

function classifyLine(parsed, file, lineNo, out) {
  if (parsed?.schemaVersion !== RAW_OBSERVATION_SCHEMA.V2) {
    retainLine(parsed, file, lineNo, out);
  } else if (parsed.recordType === RAW_RECORD_TYPE.CAMPAIGN_HEADER) {
    out.campaignHeaders.push(parsed);
  } else if (parsed.recordType === RAW_RECORD_TYPE.RUN) {
    out.runs.push(parsed);
  } else {
    reject(RECORD_REJECTION.UNKNOWN_SCHEMA, `${file}:${lineNo} recordType ${parsed.recordType}`);
  }
}

// Splits a raw observation file into v2 campaign headers and runs, plus the
// retention envelopes of non-admissible lines. v2 runs are returned unvalidated:
// admission validates each one so a malformed run becomes a typed invalid cell
// instead of hiding its neighbours.
function parseRawObservationText(text, file) {
  const out = {campaignHeaders: [], runs: [], retainedReferences: [],
    retainedCampaignCommit: null};
  const lines = arrayMap(stringSplit(text, '\n'), (l) => stringTrim(l));
  lines.forEach((line, idx) => {
    if (line !== '') classifyLine(parseLine(line, file, idx + 1), file, idx + 1, out);
  });
  return {campaignHeaders: out.campaignHeaders, runs: out.runs,
    retainedReferences: out.retainedReferences};
}

export {
  isContentIdentity,
  BENCHMARK_SCENARIO,
  CLOSURE_STATUS,
  DEPLOYMENT_EVENT_KIND,
  EXECUTION_TARGET,
  RAW_OBSERVATION_SCHEMA,
  RAW_RECORD_TYPE,
  READINESS_STATE,
  RECORD_REJECTION,
  STORAGE_KIND,
  TARGET_DURABILITY_CONTRACT,
  buildCanonicalSemanticGateCaseRecord,
  buildClaimKey,
  computeRawObservationRunDigest,
  computeRunObservationsDigest,
  hasDurabilityRestartEvidence,
  hasPositiveFaultTargetDeploymentJoin,
  isDurabilityProofCase,
  parseRawObservationText,
  validateCampaignHeader,
  validateCanonicalDurabilityCaseRecord,
  validateCanonicalSemanticGateCaseRecord,
  validateRunRecord as validateRawObservationRecord,
  validateRunRecord,
};
