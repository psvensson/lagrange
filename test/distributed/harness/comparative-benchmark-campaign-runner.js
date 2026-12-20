/**
 * The comparative-benchmark campaign owner: runs a frozen manifest run by run
 * and appends one v2 raw-observation record per ATTEMPTED run after a
 * campaign header (append-only; earlier campaigns are never rewritten).
 *
 * Per run: deploy a fresh arm (typed failure -> recorded, never measured),
 * refuse an endpoint whose container is not a recorded role, hand the
 * deployment to the canonical workload call site, then re-inspect the
 * product containers - an absent, restarted or re-imaged container is an
 * event and fails the run - and tear down failure-safe, recording what could
 * not be closed. A campaign watchdog stops issuing at the deadline and
 * records the remaining runs as interrupted. Observations and correctness are
 * the workload owner's (stream B1); the record shape, its validator and digest
 * and admission are stream A's (deps.recordOwner, see
 * comparative-benchmark-record-owner.js). A completed run whose record A's
 * validator rejects is recorded as failed (`record_rejected`). Runs that did
 * not complete are appended too, with `execution` naming why; A's admission
 * reads them as non-valid.
 *
 * The campaign header pins each target's product identity (stream A's header
 * `products`) from the first deployment of that target the deployer
 * described (its running containers, inspected). Run records are held, in
 * order, until every target is pinned, then the header and the held records
 * are appended; a target that could not be pinned is named in the header's
 * `unpinnedTargets` with its failure. A campaign that pinned no target writes
 * nothing and fails (`campaign_products_unpinned`).
 *
 * A deployment whose readiness was exhausted and that the deployer described
 * (error.deployment) is recorded as the complete setup-failed product failure
 * it is: the canonical workload records every planned request unissued under
 * the deployer's setup failure. An exhaustion the deployer could not describe
 * is a failed run.
 */
import fs from 'node:fs';
import path from 'node:path';

import {BENCHMARK_PROFILE_CLASS} from './benchmark-workload-dispatch.js';
import {BENCHMARK_SCENARIO, CLOSURE_STATUS} from './raw-observation-record.js';
import {
  PRODUCT_QUIESCENCE_STATUS,
  STRATEGY_FAILURE_CODE,
  cleanupRetainedGroupDeployment,
  createDeploymentGroupState,
  createProductQuiescenceObserver,
  createTransactionTelemetryCollectors,
  createTrialStrategyApplicator,
  executeSettleStage,
  groupCampaignRuns,
  isStrategyFailure,
  requireStrategyApplicator,
  setGroupActiveDeployment,
  writeResearchSessionSummary,
} from './raw-observation-research-fields.js';
import {
  recordRetainedGroupEndCursor,
  takeRetainedGroupPriorCursor,
} from './raw-observation-transaction-telemetry-cursor.js';
import {DEFAULT_RAW_OBSERVATIONS_NDJSON_PATH} from './raw-observation-store.js';
import {resolveRunExitCode} from './scenario-outcome.js';
import {canonicalJson} from './comparative-benchmark-campaign-manifest.js';
import {
  arrayEvery,
  arrayFilter,
  arrayFind,
  arrayFlatMap,
  arrayIncludes,
  arrayMap,
  arraySome,
  dateNow,
  stringStartsWith,
} from './real-product-captured-intrinsics.js';
import {
  DEPLOYMENT_FAILURE,
  deploymentFailure,
  isDeploymentFailure,
} from './real-product-deployment-contract.js';
import {composeRunHarnessIdentity} from './comparative-benchmark-harness-identity.js';
import {
  COMMON_FORMATION_FAILURE_SKIP_CODE,
  INFRASTRUCTURE_SETUP_FAILURE_CLASS,
  INTERRUPTED_SETUP_FAILURE_CLASS,
  READINESS_SETUP_FAILURE_CLASS,
  RUN_STATE,
  buildNotExecutedAfterFormationFailure,
  classifySetupFailureClass,
  createCampaignFormationFailFastTracker,
  isInterruptedFailure,
  isObserverInfrastructureFailure,
  isTimedOutFailure,
  isTransportFailure,
} from './comparative-benchmark-campaign-fail-fast.js';
import {pinProductIdentity} from './comparative-benchmark-product-pins.js';
import {recordableScenarioBWindowTelemetry} from './scenario-b-window-aligned-node-diagnostics.js';
import {
  IDENTITY_EVENT_KIND,
  compareProductIdentity,
} from './real-product-identity.js';
import {errorText} from './real-product-remote-shell.js';

const RECORD_SCHEMA = 'lagrange-raw-observation-v2';
const RECORD_TYPE = Object.freeze({HEADER: 'campaign-header', RUN: 'run'});
// Run states whose record is complete and goes through A's validator.
const RECORDED_STATES = Object.freeze([RUN_STATE.COMPLETED, RUN_STATE.PRODUCT_FAILURE]);
// Harness events outside A's deployment-event vocabulary, kept apart from
// deployment.events so the record stays in A's shape.
const EVENT = Object.freeze({WATCHDOG_STOP: 'watchdog-stop', ROLE_CHANGED: 'role-changed',
  ROLE_OBSERVATION_FAILED: 'role-observation-failed',
  SEMANTIC_GATE_UNAVAILABLE: 'semantic-gate-unavailable',
  SESSION_STOPPED: 'session-stopped'});
const RECORD_REJECTED = 'record_rejected';
const PRODUCTS_UNPINNED = 'campaign_products_unpinned';
const DEPLOYMENT_EVENT_KINDS = Object.freeze([IDENTITY_EVENT_KIND.RESTART,
  IDENTITY_EVENT_KIND.IMAGE_CHANGE]);
const REFUSAL_PREFIX = 'refused_';
const UNCLASSIFIED = 'unclassified_failure';

function iso(ms) {
  return new Date(ms).toISOString();
}

function resolveFailureCode(error, interrupted) {
  if (isDeploymentFailure(error)) return error.code;
  return interrupted ? DEPLOYMENT_FAILURE.WATCHDOG_STOPPED : UNCLASSIFIED;
}

function readinessLastObservationOf(attempt) {
  const readiness = attempt?.deployment?.readiness;
  if (!readiness) return null;
  if (readiness.lastObservation !== undefined && readiness.lastObservation !== null) {
    return readiness.lastObservation;
  }
  return readiness.evidence?.lastObservation ?? null;
}

function lastObservationOf(error, attempt) {
  if (!error) return readinessLastObservationOf(attempt);
  if (error.lastObservation !== undefined && error.lastObservation !== null) {
    return error.lastObservation;
  }
  if (error.diagnostic && error.diagnostic.lastObservation !== undefined &&
      error.diagnostic.lastObservation !== null) {
    return error.diagnostic.lastObservation;
  }
  return readinessLastObservationOf(attempt);
}

function composeFailureDiagnostic(rawDiagnostic, semanticGate) {
  if (!semanticGate) return rawDiagnostic;
  if (rawDiagnostic && typeof rawDiagnostic === 'object') {
    return {...rawDiagnostic, semanticGate};
  }
  return {semanticGate};
}

function optionalProcessFailureFields(error) {
  const fields = {};
  if (!error) return fields;
  if (error.exitCode !== undefined && error.exitCode !== null) {
    fields.exitCode = error.exitCode;
  }
  if (typeof error.signal === 'string' && error.signal !== '') {
    fields.signal = error.signal;
  }
  if (error.killed === true) {
    fields.killed = true;
  }
  return fields;
}

function buildOptionalFailureFlags({
  failureClass,
  interrupted,
  timedOut,
  transportError,
  observerInfrastructure,
  lastObservation,
}) {
  const flags = {};
  if (failureClass) flags.failureClass = failureClass;
  if (interrupted) flags.aborted = true;
  if (timedOut) flags.timedOut = true;
  if (transportError) flags.transportError = true;
  if (observerInfrastructure) flags.observerInfrastructure = true;
  if (lastObservation !== null) flags.lastObservation = lastObservation;
  return flags;
}

function resolveErrorSemanticGate(error) {
  if (!error) return null;
  return error.semanticGate ?? error.attempt?.semanticGate ?? null;
}

function failureOf(error, signal = null) {
  const interrupted = isInterruptedFailure(error, signal);
  const observerInfrastructure = !interrupted && isObserverInfrastructureFailure(error);
  const timedOut = !interrupted && isTimedOutFailure(error);
  const transportError = !interrupted && isTransportFailure(error);
  const isReadiness = error?.code === DEPLOYMENT_FAILURE.READINESS_EXHAUSTED;
  const failureClass = classifySetupFailureClass({
    interrupted,
    observerInfrastructure,
    isReadiness,
  });
  const lastObservation = lastObservationOf(error, error?.attempt);
  const semanticGate = resolveErrorSemanticGate(error);
  const diagnostic = composeFailureDiagnostic(error?.diagnostic ?? null, semanticGate);
  return {
    code: resolveFailureCode(error, interrupted),
    message: errorText(error),
    diagnostic,
    ...buildOptionalFailureFlags({
      failureClass,
      interrupted,
      timedOut,
      transportError,
      observerInfrastructure,
      lastObservation,
    }),
    ...optionalProcessFailureFields(error),
  };
}

// A product that never reached its own readiness contract (a typed
// readiness_exhausted with its denial codes) is a product failure of that arm:
// recorded, never skipped and never measured.
const PRODUCT_FAILURE_CODES = Object.freeze([DEPLOYMENT_FAILURE.READINESS_EXHAUSTED]);

function stateOfFailure(failure, attempt) {
  if (stringStartsWith(String(failure.code), REFUSAL_PREFIX)) return RUN_STATE.BLOCKED;
  if (failure.failureClass === INTERRUPTED_SETUP_FAILURE_CLASS ||
      failure.code === DEPLOYMENT_FAILURE.WATCHDOG_STOPPED ||
      failure.aborted === true) {
    return RUN_STATE.INTERRUPTED;
  }
  if (failure.failureClass === INFRASTRUCTURE_SETUP_FAILURE_CLASS) {
    return RUN_STATE.FAILED;
  }
  // A product failure names the product that failed: only a complete record.
  if (arrayIncludes(PRODUCT_FAILURE_CODES, failure.code)) {
    return attempt?.workload ? RUN_STATE.PRODUCT_FAILURE : RUN_STATE.FAILED;
  }
  return RUN_STATE.FAILED;
}

// A role's probe `address` is the endpoint's host on the campaign bridge (its `host` is the
// machine that runs it); elsewhere the two are the same.
function assertEndpointBound(deployment) {
  const containerId = deployment?.endpoint?.containerId;
  const bound = arraySome(deployment?.roles || [], (role) => role.containerId === containerId &&
    (role.address ?? role.host) === deployment.endpoint.host);
  if (!containerId || !bound) {
    throw deploymentFailure(DEPLOYMENT_FAILURE.ENDPOINT_UNBOUND,
      'the client endpoint is not owned by a recorded role container',
      {endpoint: deployment?.endpoint ?? null});
  }
}

function closureOf(closure) {
  if (!closure) return null;
  if (closure.status === CLOSURE_STATUS.KEPT) {
    return {status: CLOSURE_STATUS.KEPT, unclosed: closure.unclosed ?? []};
  }
  return {
    status: closure.complete ? CLOSURE_STATUS.COMPLETE : CLOSURE_STATUS.INCOMPLETE,
    removed: closure.removed,
    unclosed: closure.unclosed,
    error: closure.error ?? null,
    ...(closure.storageCleanup ? {storageCleanup: closure.storageCleanup} : {}),
  };
}

// The hosts the deployment's roles and the load generator ran on.
function deploymentHosts(header, deployment, workload) {
  const hostIps = new Set(arrayMap(deployment.roles, (role) => role.host));
  if (workload) hostIps.add(workload.loadGenerator.host);
  return arrayFilter(header.physicalHosts, (host) => hostIps.has(host.ip));
}

// The client endpoint: the deployer's binding with the endpoint the workload
// reports it used; an unopened run used none (an exhausted deployment may
// name none).
function recordedEndpoint(deployment, workload) {
  return workload?.endpoint ? {...deployment.endpoint, ...workload.endpoint} :
    deployment.endpoint;
}

// The workload's fields of the deployment record; an attempt that never
// reached the workload has none.
function workloadDeploymentFields(deployment, workload) {
  if (!workload) {
    return {dataset: null, placement: deployment.placement, loadGenerator: null};
  }
  return {dataset: workload.dataset,
    // Placement observed after the window, or the deployer's at readiness.
    placement: workload.placement === null ? deployment.placement : workload.placement,
    loadGenerator: workload.loadGenerator};
}

function recordedDeployment({attempt, header, events, closure, run = null}) {
  const deployment = attempt?.deployment;
  if (!deployment) return null;
  const workload = attempt.workload;
  return {targetId: deployment.targetId, topology: deployment.topology,
    hosts: deploymentHosts(header, deployment, workload),
    roles: deployment.roles, storage: deployment.storage, runClass: deployment.runClass,
    readiness: deployment.readiness, ...workloadDeploymentFields(deployment, workload),
    endpoint: recordedEndpoint(deployment, workload),
    accessEvidence: Object.hasOwn(deployment, 'accessEvidence') ?
      deployment.accessEvidence : null,
    events: arrayFilter(events, (event) => arrayIncludes(DEPLOYMENT_EVENT_KINDS, event.kind)),
    closure: closureOf(closure), roleObservations: attempt.roleObservations,
    ...(run?.deploymentGroup ? {deploymentGroup: run.deploymentGroup} : {}),
    ...(attempt?.placementEpoch !== undefined ? {placementEpoch: attempt.placementEpoch} : {})};
}

function recordRoleObservationFailure(events, error, phase, clock) {
  const eventRecord = {
    kind: EVENT.ROLE_OBSERVATION_FAILED,
    error: errorText(error),
    observedAt: iso(clock()),
  };
  if (phase) eventRecord.phase = phase;
  events.push(eventRecord);
}

function isAbortError(signal, error) {
  if (signal?.aborted) return true;
  return Boolean(error?.aborted);
}

async function observeRolesSafely(deployment, events, phase,
  {signal = null, deadlineAtMs = null, now = dateNow} = {}) {
  const clock = typeof now === 'function' ? now : dateNow;
  const observe = deployment?.operations?.observeRoles;
  if (typeof observe !== 'function') return null;
  try {
    const roles = await observe({signal, deadlineAtMs});
    return roles ?? null;
  } catch (error) {
    if (isAbortError(signal, error)) {
      throw error;
    }
    recordRoleObservationFailure(events, error, phase, clock);
    return null;
  }
}

function applySemanticGateErrorToAttempt(attempt, error) {
  if (!attempt) return;
  attempt.deployment = error?.deployment ?? attempt.deployment;
  attempt.semanticGate = error?.semanticGate ?? null;
}

function applySemanticGateStageToAttempt(attempt, staged, deployment) {
  if (!attempt) return;
  attempt.deployment = staged.deployment ?? deployment;
  attempt.semanticGate = staged.gate ?? null;
}

// The Scenario A pre-window semantic gate; Scenario B carries its own inline
// dataset verification and per-request deterministic oracle proof inside the
// workload runner and never runs Scenario A's TPC-C semantic gate.
async function semanticGateStage({run, manifest, deps, attempt = null, deployment, events,
  signal}) {
  if (run?.scenario === BENCHMARK_SCENARIO.B) {
    return {gate: null, deployment};
  }
  if (!deps.runSemanticGate) {
    events.push({kind: EVENT.SEMANTIC_GATE_UNAVAILABLE, at: iso(deps.now())});
    return {gate: null, deployment};
  }
  const deadlineAtMs = Number.isFinite(deps.deadlineAt) ? deps.deadlineAt : null;
  let staged;
  try {
    staged = await deps.runSemanticGate({
      run,
      manifest,
      deployment,
      signal,
      deadlineAtMs,
      deadlineAt: deadlineAtMs,
    });
  } catch (error) {
    events.push(...(error?.events || []));
    applySemanticGateErrorToAttempt(attempt, error);
    throw error;
  }
  events.push(...(staged.events || []));
  applySemanticGateStageToAttempt(attempt, staged, deployment);
  return staged;
}

// A failure past deployment keeps the attempt (and its deployment) in the record.
async function withAttempt(attempt, step) {
  try {
    return await step();
  } catch (error) {
    throw Object.assign(error, {attempt});
  }
}

function throwIfWorkloadFailed(workloadFailure, attempt) {
  if (!workloadFailure) return;
  const err = deploymentFailure(workloadFailure.code, workloadFailure.message,
    workloadFailure.diagnostic ?? null);
  err.aborted = Boolean(workloadFailure.aborted);
  err.deadlineExpired = Boolean(workloadFailure.deadlineExpired);
  err.timedOut = Boolean(workloadFailure.timedOut);
  err.transportError = Boolean(workloadFailure.transportError);
  err.observerInfrastructure = Boolean(workloadFailure.observerInfrastructure);
  if (workloadFailure.exitCode !== undefined) err.exitCode = workloadFailure.exitCode;
  if (workloadFailure.signal !== undefined) err.signal = workloadFailure.signal;
  if (workloadFailure.killed !== undefined) err.killed = workloadFailure.killed;
  err.lastObservation = workloadFailure.lastObservation ?? null;
  throw Object.assign(err, {attempt});
}

function recordRoleChangeIfNeeded(events, rolesBefore, rolesAfter, nowFn) {
  if (rolesBefore && rolesAfter && canonicalJson(rolesBefore) !== canonicalJson(rolesAfter)) {
    events.push({kind: EVENT.ROLE_CHANGED, before: rolesBefore, after: rolesAfter,
      observedAt: iso(nowFn())});
  }
}

const GATE_PASSED = 'passed';
const ROUND_TRIP_ONLY_SCOPE = 'round-trip-only';
const RESEARCH_GATE_REFUSAL = 'refused_research_requires_passed_gate';

// Speed of a build that fails its proofs is not information: a research run
// measures nothing unless the semantic gate passed (owner ruling 21).
function requirePassedGateForResearch(manifest, gate, run = null) {
  if (manifest.plan.profileClass !== BENCHMARK_PROFILE_CLASS.RESEARCH ||
      run?.scenario === BENCHMARK_SCENARIO.B ||
      gate?.status === GATE_PASSED) return;
  throw deploymentFailure(RESEARCH_GATE_REFUSAL,
    `a research run needs a passed semantic gate, the gate is ${gate?.status ?? 'absent'}`,
    {gateStatus: gate?.status ?? null});
}

// The round trip measured right after the containers started, before the readiness wait.
async function deploymentRoundTripOf(deps, run, groupState = null) {
  const atDeployment = (await deps.deploymentRoundTrip?.(run)) ??
    groupState?.roundTripAtDeployment ?? null;
  return atDeployment ? {atDeployment} : {};
}

const FIRST_TRIAL_INDEX = 1;
const CONTAINER_ABSENT_EVENT = 'container-absent';
const VERIFIED_DATASET_STATUS = 'verified';
const RECONCILED_FINAL_STATE_STATUS = 'reconciled';
const STOP_REASON = Object.freeze({
  PRODUCT_CHANGED: 'product_changed',
  UNRESOLVED_REQUESTS: 'unresolved_requests',
  AMBIGUOUS_COMMITS: 'ambiguous_commits',
  TRANSPORT_FAILURE: 'transport_failure',
  SEED_UNVERIFIED: 'seed_unverified',
  FINAL_STATE_UNRECONCILED: 'final_state_unreconciled',
});

async function storeGroupDeploymentBaseline(groupState, attempt, deps, run) {
  if (!groupState) return;
  groupState.readyAfterMs = attempt.readyAfterMs;
  groupState.semanticGate = attempt.semanticGate;
  groupState.baselineProducts = structuredClone(attempt.deployment?.identity?.products ?? []);
  groupState.roundTripAtDeployment = (await deps.deploymentRoundTrip?.(run)) ?? null;
}

async function openGroupDeployment({run, manifest, deps, groupState, events, signal,
  deadlineAtMs, stage = null}) {
  requireStrategyApplicator({
    run,
    trialIndex: run.trialIndex ?? FIRST_TRIAL_INDEX,
    deps,
  });
  const formationStartedMs = deps.now();
  let deployed;
  try {
    deployed = await deps.deployRun(run, {signal, deadlineAtMs});
  } catch (error) {
    if (stage) stage.formationDeployFailed = true;
    throw error;
  }
  setGroupActiveDeployment(groupState, deployed, run);
  const attempt = {
    deployment: deployed,
    readyAfterMs: null,
    workload: null,
    semanticGate: null,
    productsAfter: null,
    roleObservations: null,
    settle: null,
    ...(groupState?.isSessionGroup ? {placementEpoch: groupState.placementEpoch} : {}),
  };
  attempt.readyAfterMs = readyAfterMsOf(attempt.deployment, deps.now() - formationStartedMs);
  await withAttempt(attempt, () => assertEndpointBound(attempt.deployment));
  const staged = await withAttempt(attempt, () => semanticGateStage({run, manifest, deps,
    attempt, deployment: attempt.deployment, events, signal}));
  attempt.deployment = staged.deployment;
  attempt.semanticGate = staged.gate ?? null;
  setGroupActiveDeployment(groupState, attempt.deployment);
  assertEndpointBound(attempt.deployment);
  await withAttempt(attempt, () =>
    requirePassedGateForResearch(manifest, attempt.semanticGate, run));
  await storeGroupDeploymentBaseline(groupState, attempt, deps, run);
  return attempt;
}

function retainGroupDeploymentAttempt(groupState) {
  return {
    deployment: {
      ...groupState.deployment,
      identity: {
        ...groupState.deployment.identity,
        products: structuredClone(groupState.baselineProducts),
      },
    },
    readyAfterMs: groupState.readyAfterMs,
    workload: null,
    semanticGate: groupState.semanticGate,
    productsAfter: null,
    roleObservations: null,
    settle: null,
    placementEpoch: groupState.placementEpoch,
  };
}

function advancePlacementEpochIfChanged(groupState, attempt, events, beforeRoles, afterRoles,
  nowFn) {
  if (!beforeRoles || !afterRoles) return;
  if (canonicalJson(beforeRoles) === canonicalJson(afterRoles)) return;
  if (groupState) {
    groupState.placementEpoch += 1;
    attempt.placementEpoch = groupState.placementEpoch;
  }
  recordRoleChangeIfNeeded(events, beforeRoles, afterRoles, nowFn);
}

async function measureRoundTripIfConfigured(research, deps, deployment, signal) {
  if (!research || typeof deps.measureRoundTrip !== 'function') return null;
  return deps.measureRoundTrip({deployment, signal});
}

function isNonLagrangeSystem(run) {
  return Boolean(run?.system && run.system !== 'lagrange');
}

async function captureTelemetryCursorIfConfigured(research, deps, context) {
  if (!research || isNonLagrangeSystem(context?.run) ||
      typeof deps.captureTransactionTelemetryCursor !== 'function') return null;
  return deps.captureTransactionTelemetryCursor(context);
}

async function attachResearchTransactionTelemetry({
  research, attempt, deps, run, manifest, deployment, preWindowCursor, signal, deadlineAtMs,
  groupState = null,
}) {
  if (!research || isNonLagrangeSystem(run) ||
      typeof deps.collectTransactionTelemetryWindow !== 'function') return;
  const windowAlignedTelemetry = attempt?.workload?.windowAlignedTelemetry ?? null;
  const transactionTelemetry = await withAttempt(attempt, () =>
    deps.collectTransactionTelemetryWindow({
      run, manifest, deployment, preWindowCursor,
      requireScenarioBCutoff: run.scenario === BENCHMARK_SCENARIO.B,
      windowAlignedTelemetry, signal, deadlineAtMs,
    }));
  const persistedTelemetry = recordRetainedGroupEndCursor(
    groupState, attempt, transactionTelemetry,
  );
  if (!persistedTelemetry || !attempt?.workload?.observations) return;
  attempt.workload.observations = {
    ...attempt.workload.observations, transactionTelemetry: persistedTelemetry,
  };
}

async function attachResearchRoundTrips({research, attempt, deps, run, groupState,
  roundTripBefore, deployment, signal}) {
  if (!research || typeof deps.measureRoundTrip !== 'function') return;
  const after = await withAttempt(attempt, () => deps.measureRoundTrip({deployment, signal}));
  const atDep = await deploymentRoundTripOf(deps, run, groupState);
  attempt.workload.observations = {
    ...attempt.workload.observations,
    network: {
      scope: ROUND_TRIP_ONLY_SCOPE,
      roundTrip: {...atDep, before: roundTripBefore, after},
    },
  };
}

async function verifyProductsAndRolesAfterWindow({attempt, groupState, deployment, rolesBefore,
  deps, events, signal, deadlineAtMs}) {
  attempt.productsAfter = await withAttempt(attempt, () => deps.inspectProducts(deployment));
  const baselineProducts = groupState ?
    groupState.baselineProducts : deployment.identity.products;
  const identityEvents = compareProductIdentity(baselineProducts,
    attempt.productsAfter, iso(deps.now()));
  events.push(...identityEvents);
  const rolesAfter = await withAttempt(attempt, () => observeRolesSafely(deployment, events,
    'after-window', {signal, deadlineAtMs, now: deps.now}));
  attempt.roleObservations = {before: rolesBefore, after: rolesAfter};
  advancePlacementEpochIfChanged(groupState, attempt, events, rolesBefore, rolesAfter, deps.now);
  if (groupState && rolesAfter) groupState.previousRolesAfter = rolesAfter;
  if (identityEvents.length > 0) {
    throw Object.assign(deploymentFailure(DEPLOYMENT_FAILURE.PRODUCT_CHANGED,
      'product containers changed across the measured window', {events: identityEvents}),
    {attempt});
  }
}

function extractScenarioBServiceDeployDetail(workload) {
  const detail = workload?.observations?.setupPhases?.byName?.service_definitions_deployed?.detail;
  if (!detail || typeof detail !== 'object') return null;
  const hasBindings = Array.isArray(detail.bindings) && detail.bindings.length > 0;
  return hasBindings || detail.artifactDigest ? detail : null;
}
function cloneScenarioBServiceManifest(detail) {
  return structuredClone({
    artifactDigest: detail.artifactDigest ?? null, manifestDigest: detail.manifestDigest ?? null,
    packageId: detail.packageId ?? null, serviceNames: detail.serviceNames ?? [],
    services: detail.services ?? [], bindings: detail.bindings ?? [],
  });
}
function captureScenarioBServiceManifest(groupState, run, workload) {
  if (!groupState?.isSessionGroup || run?.scenario !== BENCHMARK_SCENARIO.B ||
      groupState.scenarioBServiceManifest) return;
  const detail = extractScenarioBServiceDeployDetail(workload);
  if (detail) groupState.scenarioBServiceManifest = cloneScenarioBServiceManifest(detail);
}

async function measureRun({run, trialIndex = FIRST_TRIAL_INDEX, groupState = null, manifest, deps,
  events, signal, stage = null}) {
  const deadlineAtMs = deps.deadlineAt ?? null;
  const attempt = groupState?.deployment ?
    retainGroupDeploymentAttempt(groupState) :
    await openGroupDeployment({run, manifest, deps, groupState, events, signal,
      deadlineAtMs, stage});
  const deployment = attempt.deployment;
  attempt.settle = await withAttempt(attempt, () => executeSettleStage({
    run, manifest, deployment, trialIndex, groupState, deps, events, signal, deadlineAtMs,
  }));
  const rolesBefore = await withAttempt(attempt, () => observeRolesSafely(deployment, events,
    'before-window', {signal, deadlineAtMs, now: deps.now}));
  advancePlacementEpochIfChanged(groupState, attempt, events, groupState?.previousRolesAfter,
    rolesBefore, deps.now);
  const research = manifest.plan.profileClass === BENCHMARK_PROFILE_CLASS.RESEARCH;
  const roundTripBefore = await withAttempt(attempt, () =>
    measureRoundTripIfConfigured(research, deps, deployment, signal));
  const priorCursor = takeRetainedGroupPriorCursor(groupState);
  const preWindowCursor = await withAttempt(attempt, () => captureTelemetryCursorIfConfigured(
    research, deps, {run, manifest, deployment, signal, deadlineAtMs,
      ...(priorCursor ? {priorCursor} : {})},
  ));
  attempt.workload = await withAttempt(attempt, () => deps.executeWorkloadRun({
    run, manifest, deployment, signal, deadlineAtMs, semanticGate: attempt.semanticGate,
    ...(preWindowCursor ? {preWindowCursor} : {}), ...(groupState ? {groupState} : {}),
  }));
  captureScenarioBServiceManifest(groupState, run, attempt.workload);
  await attachResearchTransactionTelemetry({
    research, attempt, deps, run, manifest, deployment, preWindowCursor, signal, deadlineAtMs,
    groupState,
  });
  await attachResearchRoundTrips({
    research, attempt, deps, run, groupState, roundTripBefore, deployment, signal,
  });
  events.push(...(attempt.workload.events || []));
  await verifyProductsAndRolesAfterWindow({
    attempt, groupState, deployment, rolesBefore, deps, events, signal, deadlineAtMs,
  });
  throwIfWorkloadFailed(attempt.workload.failure, attempt);
  if (signal.aborted) {
    throw Object.assign(deploymentFailure(DEPLOYMENT_FAILURE.WATCHDOG_STOPPED,
      'campaign watchdog stopped issuing during the run'), {attempt});
  }
  return attempt;
}

async function teardownSafely(deps, run, deployment) {
  try {
    return await deps.teardownRun(run, deployment);
  } catch (error) {
    return {complete: false, removed: [], unclosed: [], error: errorText(error)};
  }
}

// The frozen manifest's preregistered plan (warm-up spec included), then the
// plan identity the workload executed, as stream A composes them.
function recordedPlan(run, manifest, workload, attempt = null) {
  const strategy = attempt?.settle?.strategy ?? run.strategy ?? null;
  return {...manifest.plan, manifestDigest: manifest.manifestDigest,
    offeredRatePerSec: run.offeredRatePerSec, repetition: run.repetition,
    orderIndex: run.orderIndex,
    ...(run.workload ? {workload: run.workload} : {}),
    ...(run.scheduledDecisions !== undefined ? {scheduledDecisions: run.scheduledDecisions} : {}),
    ...(run.deploymentGroup ? {
      deploymentGroup: run.deploymentGroup,
      trialIndex: run.trialIndex,
      trialCount: run.trialCount,
      freshDeployment: run.freshDeployment,
    } : {}),
    ...(strategy ? {strategy} : {}),
    ...(workload?.plan || {})};
}

function recordedIdentity(run, header, attempt) {
  return {harness: composeRunHarnessIdentity({header: header.harness, system: run.system,
    reported: attempt?.workload ? attempt.workload.harness : null}),
  products: attempt?.deployment ? attempt.deployment.identity.products : null,
  productsAfterWindow: attempt?.productsAfter ?? null, publication: null};
}

// Only a run that reached the workload has a complete record to validate; a
// complete record A's validator rejects is a failed run.
function validatedRecord(record, recordOwner, attempt) {
  if (!arrayIncludes(RECORDED_STATES, record.execution.state) || !attempt?.workload) {
    return record;
  }
  try {
    recordOwner.validateRunRecord(record);
  } catch (error) {
    record.execution = {...record.execution, state: RUN_STATE.FAILED,
      failure: {code: RECORD_REJECTED, message: errorText(error),
        diagnostic: {rejection: error?.code ?? null}}};
  }
  return record;
}

function resolveRecordCorrectness(workload, attempt) {
  const gate = attempt?.semanticGate ?? null;
  if (workload) {
    if (!workload.correctness) {
      return gate ? {status: 'fail', semanticGate: gate, finalState: null} : null;
    }
    if (!workload.correctness.semanticGate && gate) {
      return {...workload.correctness, semanticGate: gate};
    }
    return workload.correctness;
  }
  if (!gate) return null;
  return {
    status: gate.status === 'passed' ? 'pass' : 'fail',
    semanticGate: gate,
    finalState: null,
  };
}

function resolveRecordFailureClass(failure, state) {
  if (failure?.failureClass) return failure.failureClass;
  return state === RUN_STATE.INTERRUPTED ? INTERRUPTED_SETUP_FAILURE_CLASS : null;
}

function resolveRecordLastObservation(failure, deployment) {
  if (failure?.lastObservation !== undefined && failure?.lastObservation !== null) {
    return failure.lastObservation;
  }
  return deployment?.readiness?.lastObservation ??
    deployment?.readiness?.evidence?.lastObservation ?? null;
}

function optionalTopLevelRunStatusFields({
  failureClass,
  timedOut,
  lastObservation,
  recordedClosure,
}) {
  return {
    ...(failureClass ? {failureClass} : {}),
    ...(timedOut ? {timedOut: true} : {}),
    ...(lastObservation !== null ? {lastObservation} : {}),
    ...(recordedClosure ? {cleanup: recordedClosure} : {}),
  };
}

/**
 * Start the round-trip matrix of the moment the containers are up, beside the readiness wait:
 * returns at once (the deployer's next step is its first readiness poll) and the run record
 * awaits the result. A failed measurement is a typed `unavailable` entry, never a throw.
 * @param {Map} store run id to the pending (then settled) matrix
 * @param {string} runId
 * @param {Function} measure async, resolves the matrix {startedAt, endedAt, entries}
 */
function beginDeploymentRoundTrip(store, runId, measure) {
  store.set(runId, (async () => {
    try {
      const matrix = await measure();
      return {...matrix, durationMs: Date.parse(matrix.endedAt) - Date.parse(matrix.startedAt)};
    } catch (error) {
      return {unavailable: errorText(error)};
    }
  })());
}

// The time from the containers started to the readiness owner's verdict when the deployer
// stated both; else the time the deployment call took.
function readyAfterMsOf(deployment, callMs) {
  const times = deployment?.formationTimes;
  const started = Date.parse(times?.containersStartedAt);
  const ready = Date.parse(times?.readyObservedAt);
  return Number.isFinite(started) && Number.isFinite(ready) ? ready - started : callMs;
}

function extractFormationStages(evidence) {
  const stages = {};
  for (const [name, stage] of Object.entries(evidence ?? {})) {
    const one = Array.isArray(stage) ? stage[stage.length - 1] : stage;
    if (one?.timeToReadyMs !== undefined) {
      stages[name] = {
        component: one.component,
        observedAt: one.observedAt,
        timeToReadyMs: one.timeToReadyMs,
      };
    }
  }
  return stages;
}

// The facts needed to read the formation time honestly: the clock the deployer stated and the
// moments each readiness stage reported ready.
function formationFacts(deployment) {
  const times = deployment?.formationTimes ?? {};
  const stages = extractFormationStages(deployment?.readiness?.evidence);
  return {containersStartedAt: times.containersStartedAt ?? null,
    firstPollAt: times.firstPollAt ?? null, readyObservedAt: times.readyObservedAt ?? null,
    pollIntervalMs: times.pollIntervalMs ?? null, stages,
    ...(deployment?.formationPlacementWindow ?
      {placementWindow: deployment.formationPlacementWindow} : {})};
}

// A research run that never reached its window still keeps what the network looked like
// at deployment: the matrix joins the (unissued) observations of a failed setup.
function withDeploymentRoundTrip(observations, atDeployment) {
  if (!atDeployment || observations?.network?.roundTrip?.atDeployment) return observations;
  const network = observations?.network ?? {scope: ROUND_TRIP_ONLY_SCOPE};
  return {...observations, network: {...network,
    roundTrip: {...network.roundTrip, atDeployment}}};
}

const REVISION_LABEL = 'org.opencontainers.image.revision';
const FULL_COMMIT_LABEL = /^[0-9a-f]{40}$/u;

function resolveNodeRevisionLabel(node) {
  const label = node?.imageLabels?.[REVISION_LABEL] ?? null;
  const available = FULL_COMMIT_LABEL.test(label ?? '');
  return {revisionLabel: available ? label : null, revisionLabelAvailable: available};
}

// The product source a research run declared, beside what its containers booted and the image
// said about itself: a label that is not a full commit id is recorded as not available.
function recordedProduct(header, deployment) {
  if (!header.product) return {};
  const node = arrayFind(deployment?.identity?.products ?? [], (one) => one.bootProvenance);
  return {product: {declaredCommit: header.product.declaredCommit,
    harnessCommit: header.product.harnessCommit,
    sourceFingerprintExpected: header.product.sourceFingerprintExpected,
    sourceFingerprintBooted: node?.bootProvenance?.bootedSrcFingerprint ?? null,
    ...resolveNodeRevisionLabel(node)}};
}

function withSettleAndDeploymentRoundTrip(observations, atDeployment, settle) {
  const withRtt = withDeploymentRoundTrip(observations, atDeployment);
  if (!settle || !withRtt) return withRtt;
  return {...withRtt, settle};
}

function optionalSessionRecordFields(_run, attempt, sessionStop) {
  const settle = attempt?.settle ?? null;
  const strategy = settle?.strategy ?? null;
  return {
    ...(settle ? {settle} : {}),
    ...(strategy ? {strategy} : {}),
    ...(sessionStop ? {sessionStop} : {}),
  };
}

function optionalFormationAndDiagnostics(manifest, attempt, diagnostics) {
  const waitSec = manifest.plan.formationWaitSeconds;
  const formation = waitSec === undefined ? null : {
    declaredWaitSeconds: waitSec,
    deadlineMs: waitSec * 1000,
    readyAfterMs: attempt?.readyAfterMs ?? null,
    ...formationFacts(attempt?.deployment),
  };
  return {
    ...(formation ? {formation} : {}),
    ...(diagnostics ? {diagnostics} : {}),
  };
}

function buildExecutionSection({state, failure, failureClass, timedOut, startedAt, endedAt}) {
  return {
    state,
    failure,
    ...(failureClass ? {failureClass} : {}),
    ...(timedOut ? {timedOut: true} : {}),
    startedAt,
    endedAt,
  };
}

function optionalRunHeaderAndProvenance(header, attempt, workload) {
  return {
    ...(header.substrate ? {substrate: header.substrate} : {}),
    ...recordedProduct(header, attempt ? attempt.deployment : null),
    ...(workload?.measurementProvenance ?
      {measurementProvenance: workload.measurementProvenance} : {}),
  };
}

function buildRecordedObservations(workload, roundTripAtDeployment, attempt) {
  const base = withSettleAndDeploymentRoundTrip(
    workload ? workload.observations : null,
    roundTripAtDeployment,
    attempt ? attempt.settle : null,
  );
  const telemetry = workload?.windowAlignedTelemetry;
  if (!base || telemetry?.schemaVersion !== 'scenario-b-window-aligned-telemetry/v1') return base;
  return {...base, windowAlignedTelemetry: recordableScenarioBWindowTelemetry(telemetry)};
}

function runRecord(input) {
  const {run, manifest, header, state, failure, attempt, events, closure,
    startedAt, endedAt, recordOwner, roundTripAtDeployment = null, diagnostics = null,
    sessionStop = null} = input;
  const workload = attempt ? attempt.workload : null;
  const deployment = recordedDeployment({attempt, header, events, closure, run});
  const failureClass = resolveRecordFailureClass(failure, state);
  const timedOut = Boolean(failure?.timedOut === true);
  const lastObservation = resolveRecordLastObservation(failure, deployment);
  const recordedClosure = deployment ? deployment.closure : closureOf(closure);
  const record = {recordType: RECORD_TYPE.RUN, schemaVersion: RECORD_SCHEMA,
    campaignId: manifest.campaignId, runId: run.runId, claimKey: run.claimKey,
    targetId: run.targetId, scenario: run.scenario, subkind: run.subkind,
    executionTarget: header.executionTarget,
    ...optionalRunHeaderAndProvenance(header, attempt, workload),
    ...optionalTopLevelRunStatusFields({failureClass, timedOut, lastObservation, recordedClosure}),
    ...optionalSessionRecordFields(run, attempt, sessionStop),
    execution: buildExecutionSection({state, failure, failureClass, timedOut, startedAt, endedAt}),
    identity: recordedIdentity(run, header, attempt),
    plan: recordedPlan(run, manifest, workload, attempt),
    deployment,
    observations: buildRecordedObservations(workload, roundTripAtDeployment, attempt),
    correctness: resolveRecordCorrectness(workload, attempt),
    ...optionalFormationAndDiagnostics(manifest, attempt, diagnostics),
    harnessEvents: arrayFilter(events,
      (event) => !arrayIncludes(DEPLOYMENT_EVENT_KINDS, event.kind))};
  record.rawObservationsDigest = recordOwner.computeRunObservationsDigest(record);
  return validatedRecord(record, recordOwner, attempt);
}

function watchdogFor(deps) {
  const controller = new AbortController();
  if (!Number.isFinite(deps.deadlineAt)) return {controller, clear: () => {}};
  const timer = setTimeout(() => controller.abort(),
    Math.max(0, deps.deadlineAt - deps.now()));
  timer.unref?.();
  return {controller, clear: () => clearTimeout(timer)};
}

// A deployment whose readiness was exhausted, as the deployer described it:
// the canonical workload records the run unopened (every planned request
// unissued) under the deployer's setup failure, and the containers are
// inspected again like after any window.
async function unmeasuredAttempt({run, manifest, deps, events, error, signal}) {
  const deployment = error.deployment;
  const interrupted = isInterruptedFailure(error, signal);
  const observerInfrastructure = !interrupted && isObserverInfrastructureFailure(error);
  let failureClass = READINESS_SETUP_FAILURE_CLASS;
  if (interrupted) {
    failureClass = INTERRUPTED_SETUP_FAILURE_CLASS;
  } else if (observerInfrastructure) {
    failureClass = INFRASTRUCTURE_SETUP_FAILURE_CLASS;
  }
  const lastObservation = lastObservationOf(error, {deployment});
  const timedOut = !interrupted && isTimedOutFailure(error);
  const setupCode = isDeploymentFailure(error) ? error.code :
    (interrupted ? DEPLOYMENT_FAILURE.WATCHDOG_STOPPED : DEPLOYMENT_FAILURE.READINESS_EXHAUSTED);
  const attempt = {deployment, workload: null, productsAfter: null, roleObservations: null};
  attempt.workload = await withAttempt(attempt, () => deps.executeWorkloadRun({run, manifest,
    deployment, signal: null, semanticGate: null,
    setupFailure: {failureClass, sqlState: null,
      code: setupCode, message: errorText(error),
      ...(interrupted ? {aborted: true} : {}),
      ...(timedOut ? {timedOut: true} : {}),
      ...(lastObservation !== null ? {lastObservation} : {})}}));
  events.push(...(attempt.workload.events || []));
  attempt.productsAfter = await withAttempt(attempt, () => deps.inspectProducts(deployment));
  events.push(...compareProductIdentity(deployment.identity.products, attempt.productsAfter,
    iso(deps.now())));
  return attempt;
}

function hasCampaignAttempt(error) {
  return Boolean(error?.attempt && typeof error.attempt === 'object');
}

function isDescribedExhaustion(error) {
  return Boolean(error?.deployment) &&
    !hasCampaignAttempt(error) &&
    !isObserverInfrastructureFailure(error) &&
    (error?.code === DEPLOYMENT_FAILURE.READINESS_EXHAUSTED ||
      error?.code === DEPLOYMENT_FAILURE.WATCHDOG_STOPPED ||
      error?.aborted === true);
}

function buildEmptyDeploymentAttempt(error) {
  if (!error?.deployment) return null;
  return {
    deployment: error.deployment,
    workload: null,
    semanticGate: error?.semanticGate ?? null,
    productsAfter: null,
    roleObservations: null,
  };
}

// Measure the run, or record the deployer's described readiness exhaustion;
// any failure keeps the attempt it reached.
async function settleAttempt({run, trialIndex = FIRST_TRIAL_INDEX, groupState = null, manifest,
  deps, events, signal, failFast = null}) {
  const stage = {formationDeployFailed: false};
  try {
    return {
      attempt: await measureRun({run, trialIndex, groupState, manifest, deps, events, signal,
        stage}),
      failure: null,
    };
  } catch (error) {
    if (isStrategyFailure(error)) throw error;
    const failure = failureOf(error, signal);
    failFast?.recordIfCommonFormationFailure({
      run, error, failure, signal, formationDeployFailed: stage.formationDeployFailed,
    });
    if (failure.aborted) {
      events.push({kind: EVENT.WATCHDOG_STOP, observedAt: iso(deps.now())});
    }
    if (!isDescribedExhaustion(error)) {
      const recordedAttempt = hasCampaignAttempt(error) ?
        error.attempt :
        buildEmptyDeploymentAttempt(error);
      return {attempt: recordedAttempt, failure};
    }
    try {
      return {attempt: await unmeasuredAttempt({run, manifest, deps, events, error, signal}),
        failure};
    } catch (unrecorded) {
      const fallbackAttempt = hasCampaignAttempt(unrecorded) ?
        unrecorded.attempt :
        buildEmptyDeploymentAttempt(error);
      return {attempt: fallbackAttempt, failure};
    }
  }
}

function outcomeOfAttempt(attempt, failure) {
  if (failure) return {state: stateOfFailure(failure, attempt), failure};
  const productFailure = attempt.workload.productFailure;
  if (!productFailure) return {state: RUN_STATE.COMPLETED, failure: null};
  return {state: RUN_STATE.PRODUCT_FAILURE, failure: {code: 'product_failure',
    message: `product ${productFailure.runStatus}`, diagnostic: productFailure}};
}

function deadlinePassed(deps, watchdog) {
  return watchdog.controller.signal.aborted ||
    (Number.isFinite(deps.deadlineAt) && deps.now() >= deps.deadlineAt);
}

function hasIdentityChangeEvents(events) {
  return arraySome(events, (e) => arrayIncludes(DEPLOYMENT_EVENT_KINDS, e.kind) ||
    e.kind === CONTAINER_ABSENT_EVENT);
}

function checkAccountingStopReason(accounting) {
  if (!accounting) return null;
  if ((accounting.unresolved ?? 0) > 0) return STOP_REASON.UNRESOLVED_REQUESTS;
  if ((accounting.ambiguousCommits ?? 0) > 0) return STOP_REASON.AMBIGUOUS_COMMITS;
  if ((accounting.terminalFailures?.transport_failure ?? 0) > 0) {
    return STOP_REASON.TRANSPORT_FAILURE;
  }
  return null;
}

function extractDatasetVerificationStatus(attempt) {
  const dataset = attempt?.workload?.dataset || attempt?.deployment?.dataset;
  return dataset?.verification?.status;
}

function checkVerificationAndReconciliationStopReason(attempt) {
  const verificationStatus = extractDatasetVerificationStatus(attempt);
  if (verificationStatus !== undefined && verificationStatus !== VERIFIED_DATASET_STATUS) {
    return STOP_REASON.SEED_UNVERIFIED;
  }
  const finalState = attempt?.workload?.correctness?.finalState;
  if (finalState && finalState.status !== undefined &&
      finalState.status !== RECONCILED_FINAL_STATE_STATUS) {
    return STOP_REASON.FINAL_STATE_UNRECONCILED;
  }
  return null;
}

function evaluateTrialStopRule({outcome, attempt, events}) {
  if (hasIdentityChangeEvents(events) ||
      outcome.failure?.code === DEPLOYMENT_FAILURE.PRODUCT_CHANGED) {
    return STOP_REASON.PRODUCT_CHANGED;
  }
  if (outcome.state !== RUN_STATE.COMPLETED) {
    return outcome.failure?.code ?? outcome.state;
  }
  const accountingStop = checkAccountingStopReason(attempt?.workload?.observations?.accounting);
  if (accountingStop) return accountingStop;
  return checkVerificationAndReconciliationStopReason(attempt);
}

function buildStoppedAfterTrialRecord({run, manifest, header, deps, stopped}) {
  const startedAt = iso(deps.now());
  const code = `stopped_after_trial_${stopped.trialIndex}:${stopped.reason}`;
  const events = [{
    kind: EVENT.SESSION_STOPPED,
    stoppedAfterTrialIndex: stopped.trialIndex,
    reason: stopped.reason,
    observedAt: startedAt,
  }];
  const failure = {
    code,
    reason: stopped.reason,
    stoppedAfterTrialIndex: stopped.trialIndex,
    stoppedAfterRunId: stopped.runId,
    message: `session stopped after trial ${stopped.trialIndex}: ${stopped.reason}`,
    diagnostic: {
      stoppedAfterTrialIndex: stopped.trialIndex,
      stoppedAfterRunId: stopped.runId,
      reason: stopped.reason,
    },
  };
  return {
    attempt: null,
    record: runRecord({
      run,
      manifest,
      header,
      recordOwner: deps.recordOwner,
      state: RUN_STATE.INTERRUPTED,
      failure,
      attempt: null,
      events,
      closure: null,
      startedAt,
      endedAt: startedAt,
    }),
  };
}

function resolveActiveGroupDeployment(attempt, groupState) {
  if (attempt?.deployment) return attempt.deployment;
  if (!groupState) return null;
  return groupState.activeDeployment ?? groupState.deployment ?? null;
}

async function closeGroupDeployment({deps, run, attempt, groupState}) {
  const activeDeployment = resolveActiveGroupDeployment(attempt, groupState);
  const diagnostics = deps.collectNodeLogs ?
    await deps.collectNodeLogs({run, deployment: activeDeployment}) : null;
  const roundTripAtDeployment = (await deps.deploymentRoundTrip?.(run)) ??
    groupState?.roundTripAtDeployment ?? null;
  const closure = await teardownSafely(deps, run, activeDeployment);
  setGroupActiveDeployment(groupState, null, null);
  return {diagnostics, roundTripAtDeployment, closure};
}

async function finalizeSessionTrial({run, trialIndex, trialCount, groupState, manifest, header,
  deps, events, attempt, outcome, startedAt}) {
  const stopReason = evaluateTrialStopRule({outcome, attempt, events});
  if (stopReason !== null) {
    groupState.stopped = {trialIndex, runId: run.runId, reason: stopReason};
    const {diagnostics, roundTripAtDeployment, closure} =
      await closeGroupDeployment({deps, run, attempt, groupState});
    const sessionStop = {stopped: true, trialIndex, reason: stopReason};
    const record = runRecord({run, manifest, header, events, closure, attempt, ...outcome,
      recordOwner: deps.recordOwner, startedAt, endedAt: iso(deps.now()),
      roundTripAtDeployment, diagnostics, sessionStop});
    groupState.previousRecord = record;
    return {attempt, record};
  }
  if (trialIndex < trialCount) {
    const roundTripAtDeployment = (await deps.deploymentRoundTrip?.(run)) ??
      groupState.roundTripAtDeployment ?? null;
    const closure = {status: CLOSURE_STATUS.KEPT, unclosed: []};
    const record = runRecord({run, manifest, header, events, closure, attempt, ...outcome,
      recordOwner: deps.recordOwner, startedAt, endedAt: iso(deps.now()),
      roundTripAtDeployment});
    groupState.previousRecord = record;
    return {attempt, record};
  }
  const {diagnostics, roundTripAtDeployment, closure} =
    await closeGroupDeployment({deps, run, attempt, groupState});
  const record = runRecord({run, manifest, header, events, closure, attempt, ...outcome,
    recordOwner: deps.recordOwner, startedAt, endedAt: iso(deps.now()),
    roundTripAtDeployment, diagnostics});
  groupState.previousRecord = record;
  return {attempt, record};
}

async function buildDeadlineExpiredAttemptResult({run, groupState, manifest, header, deps,
  watchdog, events, startedAt}) {
  watchdog.controller.abort();
  events.push({kind: EVENT.WATCHDOG_STOP, observedAt: startedAt});
  const activeDeployment = resolveActiveGroupDeployment(null, groupState);
  const closure = activeDeployment ?
    await teardownSafely(deps, run, activeDeployment) : null;
  setGroupActiveDeployment(groupState, null, null);
  return {
    attempt: null,
    record: runRecord({
      run,
      manifest,
      header,
      recordOwner: deps.recordOwner,
      state: RUN_STATE.INTERRUPTED,
      failure: {
        code: DEPLOYMENT_FAILURE.WATCHDOG_STOPPED,
        message: 'campaign deadline passed before the run was issued',
        diagnostic: null,
      },
      attempt: null,
      events,
      closure,
      startedAt,
      endedAt: startedAt,
    }),
  };
}

function buildNotExecutedDependencyRecord({run, manifest, header, deps, cause}) {
  const startedAt = iso(deps.now());
  const {state, failure, events} = buildNotExecutedAfterFormationFailure({run, cause, startedAt});
  return {
    attempt: cause.observedProducts ?
      {deployment: {identity: {products: cause.observedProducts}}} : null,
    record: runRecord({
      run, manifest, header, recordOwner: deps.recordOwner, state, failure,
      attempt: null, events, closure: null, startedAt, endedAt: startedAt,
    }),
  };
}

function resolvePreExecutionSkipResult({run, groupState, manifest, header, deps, failFast}) {
  const dependencyFailure = failFast ? failFast.getFailureForRun(run) : null;
  if (dependencyFailure) {
    return buildNotExecutedDependencyRecord({run, manifest, header, deps,
      cause: dependencyFailure});
  }
  if (groupState?.stopped) {
    return buildStoppedAfterTrialRecord({run, manifest, header, deps,
      stopped: groupState.stopped});
  }
  return null;
}

async function attemptRun({run, trialIndex = FIRST_TRIAL_INDEX, trialCount = FIRST_TRIAL_INDEX,
  groupState = null, manifest, header, deps, watchdog, failFast = null}) {
  const skipped = resolvePreExecutionSkipResult({run, groupState, manifest, header, deps,
    failFast});
  if (skipped) return skipped;
  const events = [];
  const startedAt = iso(deps.now());
  if (deadlinePassed(deps, watchdog)) {
    return buildDeadlineExpiredAttemptResult({
      run, groupState, manifest, header, deps, watchdog, events, startedAt,
    });
  }
  const {attempt, failure} = await settleAttempt({run, trialIndex, groupState, manifest, deps,
    events, signal: watchdog.controller.signal, failFast});
  const outcome = outcomeOfAttempt(attempt, failure);
  if (groupState?.isSessionGroup) {
    return finalizeSessionTrial({run, trialIndex, trialCount, groupState, manifest, header, deps,
      events, attempt, outcome, startedAt});
  }
  const {diagnostics, roundTripAtDeployment, closure} =
    await closeGroupDeployment({deps, run, attempt, groupState});
  return {attempt, record: runRecord({run, manifest, header, events, closure, attempt,
    ...outcome, recordOwner: deps.recordOwner, startedAt, endedAt: iso(deps.now()),
    roundTripAtDeployment, diagnostics})};
}

function buildAttemptedSummaryEntry(run, record) {
  const closureStatus = record.deployment?.closure?.status ?? record.cleanup?.status;
  return {
    runId: run.runId,
    claimKey: run.claimKey,
    targetId: run.targetId,
    state: record.execution.state,
    failureCode: record.execution.failure?.code ?? null,
    closureComplete: closureStatus === CLOSURE_STATUS.COMPLETE,
  };
}

async function executeDeploymentGroup({group, manifest, header, deps, watchdog, log, records,
  attempted, failFast = null}) {
  const groupState = createDeploymentGroupState(group);
  let currentRun = group.runs[0] ?? null;
  let caughtError = null;
  try {
    for (let idx = 0; idx < group.runs.length; idx += 1) {
      const run = group.runs[idx];
      currentRun = run;
      groupState.activeRun = run;
      const trialIndex = run.trialIndex ?? (idx + 1);
      const trialCount = run.trialCount ?? groupState.trialCount;
      const {attempt, record} = await attemptRun({run, trialIndex, trialCount, groupState,
        manifest, header, deps, watchdog, failFast});
      // Appended as soon as the header is pinned: an interrupted campaign keeps its runs.
      await log.append(run, attempt, record);
      if (typeof deps.onRunComplete === 'function') {
        await deps.onRunComplete(record, {run, attempt, trialIndex, trialCount, groupState});
      }
      records.push(record);
      attempted.push(buildAttemptedSummaryEntry(run, record));
    }
  } catch (error) {
    caughtError = error;
    throw error;
  } finally {
    await cleanupRetainedGroupDeployment({
      groupState,
      run: currentRun,
      deps,
      closureOf,
      caughtError,
    });
  }
}

const RESEARCH_STORE_REFUSAL = 'refused_research_store_is_published_store';
const UTF8_LINE_END = '\n';

function isInsideDirectory(target, directory) {
  const relative = path.relative(directory, target);
  return relative !== '' && !stringStartsWith(relative, '..') && !path.isAbsolute(relative);
}

const COMPARATIVE_EVIDENCE_ROOT = 'test-output/bench';

/**
 * Where a campaign keeps the statement evidence it takes custody of: a research
 * campaign beside its raw record in the session directory, every other
 * campaign in its campaign evidence directory. Never inside the published store.
 * @param {{rootDir: string, profileClass: string, rawObservationsPath: string,
 *   campaignId: string}} input
 * @return {string} the absolute evidence root; custody paths are relative to it
 */
function campaignEvidenceDirOf({rootDir, profileClass, rawObservationsPath, campaignId}) {
  return profileClass === BENCHMARK_PROFILE_CLASS.RESEARCH ?
    path.dirname(path.resolve(rootDir, rawObservationsPath)) :
    path.resolve(rootDir, COMPARATIVE_EVIDENCE_ROOT, campaignId);
}

/**
 * The one record writer of a campaign: appends JSON lines to the raw
 * observation file. A research campaign never writes into the published store
 * (the file or any file under its directory), whatever path spelling names it.
 * @param {{rootDir: string, file: string, profileClass: string}} input
 * @return {{appendRecords: Function}}
 */
function createCampaignRecordWriter({rootDir, file, profileClass}) {
  const target = path.resolve(rootDir, file);
  const storeFile = path.resolve(rootDir, DEFAULT_RAW_OBSERVATIONS_NDJSON_PATH);
  if (profileClass === BENCHMARK_PROFILE_CLASS.RESEARCH &&
      (target === storeFile || isInsideDirectory(target, path.dirname(storeFile)))) {
    throw deploymentFailure(RESEARCH_STORE_REFUSAL,
      `a research campaign never writes to the published store: ${file}`, {file});
  }
  return {
    async appendRecords(records) {
      fs.mkdirSync(path.dirname(target), {recursive: true});
      fs.appendFileSync(target,
        `${arrayMap(records, (record) => JSON.stringify(record)).join(UTF8_LINE_END)}` +
        UTF8_LINE_END);
    },
  };
}

/**
 * The campaign's append-only log: run records are held until every target's
 * product identity is pinned from its first described deployment, then the
 * header and the held records are appended in order.
 */
function createCampaignLog({manifest, header, deps}) {
  const pins = new Map();
  const unpinned = new Map();
  const held = [];
  const headerRecord = {recordType: RECORD_TYPE.HEADER, schemaVersion: RECORD_SCHEMA,
    campaignId: manifest.campaignId, startedAt: iso(deps.now()),
    manifestDigest: manifest.manifestDigest, comparable: manifest.comparable, manifest,
    harness: header.harness, executionTarget: header.executionTarget,
    physicalHosts: header.physicalHosts, ...(header.substrate ? {substrate: header.substrate} : {}),
    ...(header.product ? {product: header.product} : {}),
    products: null, unpinnedTargets: null};
  const research = manifest.plan.profileClass === BENCHMARK_PROFILE_CLASS.RESEARCH;
  let written = false;

  function pin(run, deployment) {
    if (pins.has(run.targetId) || !deployment) return;
    try {
      pins.set(run.targetId, pinProductIdentity({targetId: run.targetId, product: run.system,
        products: deployment.identity.products}));
      unpinned.delete(run.targetId);
    } catch (error) {
      unpinned.set(run.targetId, failureOf(error));
    }
  }

  async function writeHeader() {
    // A research campaign keeps its raw record whatever pinned: the unpinned
    // targets are listed with their failure (a comparative campaign writes nothing).
    if (pins.size === 0 && !research) {
      // Nothing is written, so each attempted run's own outcome travels in
      // the refusal: the operator's only evidence of what happened.
      throw deploymentFailure(PRODUCTS_UNPINNED,
        'no target of the campaign could pin its product identity',
        {unpinned: Object.fromEntries(unpinned), runs: arrayMap(held, (record) => ({
          runId: record.runId, targetId: record.targetId, state: record.execution.state,
          failure: record.execution.failure}))});
    }
    headerRecord.products = arrayFlatMap(arrayFilter(manifest.targets,
      (targetId) => pins.has(targetId)), (targetId) => pins.get(targetId));
    headerRecord.unpinnedTargets = arrayMap(arrayFilter(manifest.targets,
      (targetId) => !pins.has(targetId)), (targetId) => ({targetId,
      failure: unpinned.get(targetId) ?? {code: 'not_deployed',
        message: 'no deployment of the target was described', diagnostic: null}}));
    deps.recordOwner.validateCampaignHeader(headerRecord);
    await deps.appendRecords([headerRecord, ...held]);
    written = true;
  }

  return {
    header: headerRecord,
    async append(run, attempt, record) {
      pin(run, attempt?.deployment);
      if (written) return deps.appendRecords([record]);
      held.push(record);
      const allPinned = arrayEvery(manifest.targets, (targetId) => pins.has(targetId));
      if (research || allPinned) await writeHeader();
      return undefined;
    },
    async close() {
      if (!written) await writeHeader();
    },
  };
}

/**
 * @param {{manifest: Object, header: Object, deps: Object}} input deps:
 *   deployRun, executeWorkloadRun, inspectProducts, teardownRun,
 *   appendRecords, now, deadlineAt
 * @return {Promise<Object>} the campaign summary (every attempted run)
 */
async function runComparativeCampaign({manifest, header, deps}) {
  const log = createCampaignLog({manifest, header, deps});
  const records = [];
  const watchdog = watchdogFor(deps);
  const attempted = [];
  const failFast = createCampaignFormationFailFastTracker({manifest, header,
    dependencyContext: deps?.formationDependencyContext ?? null,
    sessionStatePath: deps?.formationFailFastStatePath ?? null});
  try {
    const groups = groupCampaignRuns(manifest.runs);
    for (const group of groups) {
      await executeDeploymentGroup({
        group, manifest, header, deps, watchdog, log, records, attempted, failFast,
      });
    }
  } finally {
    watchdog.clear();
  }
  await log.close();
  const states = arrayMap(attempted, (entry) => entry.state);
  return {campaignId: manifest.campaignId, manifestDigest: manifest.manifestDigest,
    header: log.header, records, attempted,
    exitCode: resolveRunExitCode({
      hasFailures: arraySome(states, (state) => state === RUN_STATE.FAILED ||
        state === RUN_STATE.INTERRUPTED || state === RUN_STATE.PRODUCT_FAILURE ||
        state === RUN_STATE.NOT_EXECUTED),
      hasRefusals: arrayIncludes(states, RUN_STATE.BLOCKED)})};
}

export {
  COMMON_FORMATION_FAILURE_SKIP_CODE,
  PRODUCT_QUIESCENCE_STATUS,
  RUN_STATE,
  STRATEGY_FAILURE_CODE,
  beginDeploymentRoundTrip,
  campaignEvidenceDirOf,
  createCampaignRecordWriter,
  createProductQuiescenceObserver,
  createTransactionTelemetryCollectors,
  createTrialStrategyApplicator,
  isStrategyFailure,
  runComparativeCampaign,
  writeResearchSessionSummary,
};
