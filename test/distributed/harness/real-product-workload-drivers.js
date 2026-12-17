// Comparative-benchmark workload driver: the one entry the campaign runner
// calls per run. It dispatches (target, scenario, subkind) to an enumerated
// business-operation family and executes the canonical workload through the
// shared owners, returning the `observations` and `correctness` parts of
// the raw observation record v2 (chain-design.md) plus the harness identity,
// plan identity and dataset verification. It emits no phase spans or byte
// counters it did not measure: only client-observed request boundaries.
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

import {
  BENCHMARK_DISPATCH_STATUS,
  BENCHMARK_OPERATION_FAMILY,
  resolveBenchmarkDispatch,
} from './benchmark-workload-dispatch.js';
import {
  executeScenarioARun,
} from './benchmark-scenario-a-run.js';
import {
  executeScenarioBRun,
} from './scenario-b-run.js';

const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayMap = Function.call.bind(Array.prototype.map);

const RECORD_KIND = 'benchmark-workload-run';
const SHA256 = 'sha256';
const HEX = 'hex';

const SCENARIO_B_FAMILIES = Object.freeze([
  BENCHMARK_OPERATION_FAMILY.SCENARIO_B_RISK_DECISION,
  BENCHMARK_OPERATION_FAMILY.SCENARIO_B_SMOKE,
  BENCHMARK_OPERATION_FAMILY.SCENARIO_B_RESEARCH,
]);

// The sources this driver executes, hashed into driverSourceSha256.
const DRIVER_SOURCES = Object.freeze([
  './real-product-workload-drivers.js',
  './run-benchmark-workload.js',
  './benchmark-workload-dispatch.js',
  './benchmark-scenario-a-run.js',
  './scenario-b-run.js',
  './scenario-b-call-cell-telemetry.js',
  './scenario-b-window-aligned-node-diagnostics.js',
  './scenario-b-transaction-window.js',
  './raw-observation-transaction-telemetry.js',
  './scenario-b-configuration-registry.js',
  './scenario-b-workload-adapters.js',
  './scenario-b-risk-dataset.js',
  './scenario-b-risk-oracle.js',
  './scenario-b-dynamic-investigation-dataset.js',
  './scenario-b-dynamic-investigation-oracle.js',
  '../../../examples/scenario-b-risk-decision/scenario-b-service-compiler.js',
  '../../../examples/scenario-b-risk-decision/scenario-b-service-deployment.js',
  '../../../src/service/artifact-payload-publish-client.js',
  '../../../examples/scenario-b-risk-decision/scenario-b-service-placement.js',
  '../../../examples/scenario-b-risk-decision/scenario-b-service-ingress.js',
  '../../../examples/scenario-b-risk-decision/lagrange.service.js',
  '../scenarios/tidb-scenario-b-decision-journey.js',
  './benchmark-operation-outcome.js',
  './benchmark-oltp-attempt-capture.js',
  './benchmark-oltp-state-reconciliation.js',
  './oltp-open-loop-step-owner.js',
  './oltp-paired-retry-owner.js',
  './oltp-error-classification.js',
  './oltp-baseline-transaction-executor.js',
  './oltp-baseline-workload.js',
  './oltp-baseline-dataset.js',
  './oltp-scenario-a-semantic-profile.js',
  './oltp-scenario-a-lagrange-public-pg-context.js',
  '../reference-client/lagrange-oltp-adapter.js',
  '../reference-client/postgresql-oltp-adapter.js',
  '../reference-client/tidb-oltp-adapter.js',
  '../reference-client/oltp-state-snapshot-shared.js',
  '../reference-client/lagrange-oltp-state-snapshot.js',
  '../reference-client/tidb-oltp-state-snapshot.js',
]);

function sha256Hex(value) {
  return createHash(SHA256).update(value).digest(HEX);
}

async function driverSourceIdentity() {
  const sources = await Promise.all(arrayMap(DRIVER_SOURCES, async (relative) => {
    const url = new URL(relative, import.meta.url);
    return Object.freeze({
      path: fileURLToPath(url),
      sha256: sha256Hex(await readFile(url)),
    });
  }));
  return Object.freeze({
    driverSourceSha256: sha256Hex(JSON.stringify(arrayMap(sources,
      ({sha256}, index) => [DRIVER_SOURCES[index], sha256]))),
    driverSources: Object.freeze(sources),
  });
}

function assertExecutedRequestPrerequisites(dispatch, request) {
  if (dispatch.status !== BENCHMARK_DISPATCH_STATUS.EXECUTED) return;
  if (!request.plan || typeof request.plan !== 'object') {
    throw new Error('benchmark run requires a plan');
  }
  if (typeof request.evidenceDir !== 'string' || request.evidenceDir === '') {
    throw new Error('benchmark run requires evidenceDir');
  }
}

async function executeBenchmarkWorkload(request = {}) {
  const dispatch = resolveBenchmarkDispatch(request);
  assertExecutedRequestPrerequisites(dispatch, request);
  const harness = await driverSourceIdentity();
  const base = {
    recordKind: RECORD_KIND,
    dispatch: Object.freeze({
      targetId: dispatch.targetId,
      system: dispatch.system,
      scenario: dispatch.scenario,
      subkind: dispatch.subkind,
      family: dispatch.family,
      status: dispatch.status,
      reason: dispatch.reason,
    }),
  };
  if (dispatch.status !== BENCHMARK_DISPATCH_STATUS.EXECUTED) {
    return Object.freeze({
      ...base,
      identity: Object.freeze({harness: Object.freeze({...harness, adapterIds: []})}),
      observations: null,
      correctness: null,
    });
  }
  const runInput = {
    dispatch,
    ...(Object.hasOwn(request, 'setupFailure') ? {setupFailure: request.setupFailure} :
      {connection: request.connection}),
    plan: request.plan,
    drivers: request.drivers,
    runtime: request.runtime,
    evidenceDir: request.evidenceDir,
    ...(Array.isArray(request.telemetryNodes) ? {telemetryNodes: request.telemetryNodes} : {}),
    ...(Array.isArray(request.telemetryNodeAddresses) ?
      {telemetryNodeAddresses: request.telemetryNodeAddresses} : {}),
  };
  const run = arrayIncludes(SCENARIO_B_FAMILIES, dispatch.family) ?
    await executeScenarioBRun(runInput) :
    await executeScenarioARun(runInput);
  return Object.freeze({
    ...base,
    identity: Object.freeze({harness: Object.freeze({...harness,
      adapterIds: Object.freeze([run.adapterId])})}),
    plan: run.plan,
    deployment: run.deployment,
    observations: run.observations,
    ...(run.windowAlignedTelemetry ?
      {windowAlignedTelemetry: run.windowAlignedTelemetry} : {}),
    ...(run.measurementProvenance ?
      {measurementProvenance: run.measurementProvenance} : {}),
    correctness: run.correctness,
    cleanup: run.cleanup,
  });
}

export {
  driverSourceIdentity as benchmarkDriverSourceIdentity,
  executeBenchmarkWorkload,
};
