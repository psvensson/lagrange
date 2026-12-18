import {createHash} from 'node:crypto';

import {CLAIM_KIND} from '../benchmark-claim-admission.js';
import {
  OLTP_DATASET_VERIFICATION_STATUS,
  OLTP_RECONCILIATION_STATUS,
} from '../benchmark-oltp-state-reconciliation.js';
import {
  OPERATION_OUTCOME,
  benchmarkOperationId,
  computeExecutedOperationsDigest,
  validateBenchmarkAccounting,
} from '../benchmark-operation-outcome.js';
import {BENCHMARK_RUN_STATUS} from '../benchmark-scenario-a-run.js';
import {
  BENCHMARK_PROFILE_CLASS,
  resolveBenchmarkWorkloadProfile,
} from '../benchmark-workload-dispatch.js';
import {OLTP_OPEN_LOOP_PROFILE} from '../oltp-open-loop-step-owner.js';
import {OLTP_PAIRED_RETRY_POLICY} from '../oltp-paired-retry-owner.js';
import {
  BENCHMARK_SCENARIO,
  CLOSURE_STATUS,
  EXECUTION_TARGET,
  RAW_OBSERVATION_SCHEMA,
  RAW_RECORD_TYPE,
  READINESS_STATE,
  STORAGE_KIND,
  computeRunObservationsDigest,
  validateCampaignHeader,
  validateRunRecord,
} from '../raw-observation-record.js';
import {
  SCENARIO_B_EXECUTION_MODE,
  SCENARIO_B_TARGET_ID,
} from '../scenario-b-configuration-registry.js';
import {evaluateScenarioBRequestOracle} from '../scenario-b-risk-oracle.js';
import {
  SCENARIO_B_SEMANTIC_PROFILE,
  SCENARIO_B_SEMANTIC_PROFILE_DIGEST,
  describeScenarioBWorkloadIdentity,
} from '../scenario-b-run.js';
import {computeExpectedDatasetVerification} from '../scenario-b-workload-adapters.js';

const arrayMap = Function.call.bind(Array.prototype.map);
const arraySlice = Function.call.bind(Array.prototype.slice);
const objectKeys = Object.keys;

const GENUINE_GIT_COMMIT = '8039e45f2ad8314239ed8c67c9883ebb8b47ec9f';
const GENUINE_MANIFEST_DIGEST =
  `sha256:${createHash('sha256').update('manifest-v2').digest('hex')}`;
const GENUINE_DRIVER_SOURCE_SHA256 =
  createHash('sha256').update('scenario-b-driver-source-v1').digest('hex');
const GENUINE_SWEEP_PLAN_DIGEST =
  `sha256:${createHash('sha256').update('scenario-b-sweep-plan-v1').digest('hex')}`;
const GENUINE_ARTIFACT_DIGEST =
  `sha256:${createHash('sha256').update('scenario-b-risk-wasm-v1').digest('hex')}`;
const GENUINE_SERVICE_MANIFEST_DIGEST =
  `sha256:${createHash('sha256').update('scenario-b-risk-manifest-v1').digest('hex')}`;
const GENUINE_RESPONSE_DIGEST =
  `sha256:${createHash('sha256').update('scenario-b-response-v1').digest('hex')}`;
const OBSERVED_TIMESTAMP_START = '2026-11-30T12:00:00.000Z';
const OBSERVED_TIMESTAMP_END = '2026-11-30T12:01:00.000Z';
const OBSERVED_DRIVER_PROVENANCE = 'pg-wire-http-service-v1';
const OBSERVED_ENDPOINT = '10.0.0.1:5432';
const DEFAULT_OFFERED_RATE_PER_SEC = 2000;
const PURE_OBSERVED_WORKLOAD = Object.freeze({
  profileId: 'smoke',
  seed: 20261030,
  workers: 2,
  warmupOperationsPerWorker: 1,
  measurementOperationsPerWorker: 4,
  targetGraphShape: 'fan-out',
});

function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex');
}

function buildObservedStageSpans(request, baseMs) {
  return [
    {
      stageName: 'account',
      entityId: request.accountId,
      slotIndex: 0,
      startedAtMs: baseMs + 1,
      endedAtMs: baseMs + 3,
      completedAtMs: baseMs + 3,
    },
    {
      stageName: 'merchant',
      entityId: request.merchantId,
      slotIndex: 0,
      startedAtMs: baseMs + 4,
      endedAtMs: baseMs + 12,
      completedAtMs: baseMs + 12,
    },
    {
      stageName: 'device',
      entityId: request.deviceId,
      slotIndex: 1,
      startedAtMs: baseMs + 5,
      endedAtMs: baseMs + 13,
      completedAtMs: baseMs + 13,
    },
    {
      stageName: 'related-account',
      entityId: request.relatedAccountId,
      slotIndex: 2,
      startedAtMs: baseMs + 6,
      endedAtMs: baseMs + 14,
      completedAtMs: baseMs + 14,
    },
  ];
}

function buildObservedMeasurementRequest(plannedOp, dataset, index, repetition) {
  const oracle = evaluateScenarioBRequestOracle(dataset, plannedOp);
  const startedMs = index * 20;
  const completedMs = startedMs + 15;
  const stageSpans = buildObservedStageSpans(plannedOp, startedMs);
  const serializedBytes = Buffer.byteLength(JSON.stringify(oracle), 'utf8');
  return {
    index,
    opId: benchmarkOperationId(plannedOp),
    operationKind: plannedOp.kind,
    intendedStartMs: startedMs,
    issuedAtMs: startedMs,
    executionStartedAtMs: startedMs,
    completedAtMs: completedMs,
    issueLagMs: 0,
    queueDelayMs: 0,
    latencyMs: completedMs - startedMs,
    outcome: OPERATION_OUTCOME.COMMITTED,
    failureClass: null,
    retries: 0,
    retryDelayMs: 0,
    effectSummary: {
      requestId: plannedOp.requestId,
      invocationId: plannedOp.invocationId,
      actualGraphShape: oracle.actualGraphShape,
      decision: oracle.decision,
      totalScoreBps: oracle.totalScoreBps,
      stageDigests: {...oracle.stageDigests},
      oracleDigest: oracle.oracleDigest,
      decisionBytes: serializedBytes,
      serializedResponseBytes: serializedBytes,
      executionMode: SCENARIO_B_EXECUTION_MODE.COLOCATED_COMPUTE_SERVICE,
      compiledServiceArtifactDigest: GENUINE_ARTIFACT_DIGEST,
      compiledServiceManifestDigest: GENUINE_SERVICE_MANIFEST_DIGEST,
      servicesInvoked: objectKeys(oracle.stageDigests),
      executedProductStatementsCount: 4,
      preloadVerified: true,
      fanOutConcurrent: true,
      fanOutMaxInFlight: 3,
      concurrencyMode: 'concurrent-fan-out',
      stageSpans,
      driverProvenance: OBSERVED_DRIVER_PROVENANCE,
    },
    endpoint: OBSERVED_ENDPOINT,
    serverConnectionId: 1,
    attempts: [{
      attemptNo: 1,
      startedMs,
      endedMs: completedMs,
      outcome: OPERATION_OUTCOME.COMMITTED,
      failureClass: null,
      sqlstate: null,
      errorCode: null,
      message: null,
      endpoint: OBSERVED_ENDPOINT,
      serverConnectionId: 1,
      commitSent: true,
      statements: [{sql: 'HTTP POST /risk/decision', receipt: {kind: 'http-response', statusCode: 200}}],
      responseDigest: GENUINE_RESPONSE_DIGEST,
      driverProvenance: OBSERVED_DRIVER_PROVENANCE,
    }],
    responseEvidence: {encoding: 'inline', sha256: sha256Hex(`resp-${repetition}-${index}`), bytes: serializedBytes},
  };
}

function buildObservedWarmupRecords(warmupOps, repetition) {
  return arrayMap(warmupOps, (op, idx) => ({
    index: idx,
    opId: benchmarkOperationId(op),
    operationKind: op.kind,
    intendedStartMs: idx * 10,
    issuedAtMs: idx * 10,
    executionStartedAtMs: idx * 10,
    completedAtMs: idx * 10 + 5,
    issueLagMs: 0,
    queueDelayMs: 0,
    latencyMs: 5,
    outcome: OPERATION_OUTCOME.COMMITTED,
    failureClass: null,
    retries: 0,
    retryDelayMs: 0,
    effectSummary: {
      requestId: op.requestId,
      invocationId: op.invocationId,
    },
    endpoint: OBSERVED_ENDPOINT,
    serverConnectionId: 1,
    attempts: [{
      attemptNo: 1,
      startedMs: idx * 10,
      endedMs: idx * 10 + 5,
      outcome: OPERATION_OUTCOME.COMMITTED,
      failureClass: null,
      sqlstate: null,
      errorCode: null,
      message: null,
      endpoint: OBSERVED_ENDPOINT,
      serverConnectionId: 1,
      commitSent: true,
      statements: null,
      responseDigest: GENUINE_RESPONSE_DIGEST,
    }],
    responseEvidence: {encoding: 'inline', sha256: sha256Hex(`warm-${repetition}-${idx}`), bytes: 1},
  }));
}

/**
 * Pure (zero-WASM, zero-SQLite) synthetic driver-output builder for Scenario B
 * claim-admission, role-alignment, provenance and negative-control contract tests.
 * @param {{repetition?: number, subkind?: string, workload?: Object}} [options]
 * @return {{run: Object, header: Object}}
 */
export function buildPureObservedScenarioBRecord(options = {}) {
  const repetition = options.repetition ?? 1;
  const subkind = options.subkind ?? 'fan-out';
  const workload = options.workload ?? PURE_OBSERVED_WORKLOAD;
  const identity = describeScenarioBWorkloadIdentity(workload, subkind);
  const profile = resolveBenchmarkWorkloadProfile({scenario: BENCHMARK_SCENARIO.B, subkind});
  const expectedDataset = computeExpectedDatasetVerification(identity.dataset);
  const warmupRequests = buildObservedWarmupRecords(identity.warmupOperations, repetition);
  const requests = arrayMap(
    identity.measurementOperations,
    (op, idx) => buildObservedMeasurementRequest(op, identity.dataset, idx, repetition),
  );
  const warmupDigest = computeExecutedOperationsDigest(warmupRequests);
  const warmupAccounting = JSON.parse(JSON.stringify(validateBenchmarkAccounting(warmupRequests)));
  const driverOutput = {
    identity: {
      harness: {
        driverSourceSha256: GENUINE_DRIVER_SOURCE_SHA256,
        adapterIds: ['lagrange-http-service-v1'],
      },
    },
    plan: {
      datasetDigest: identity.datasetDigest,
      workloadPlanDigest: identity.workloadPlanDigest,
      measurementPlanDigest: identity.measurementPlanDigest,
      workloadProfileId: profile.id,
      workload: {...workload},
      semanticProfileId: SCENARIO_B_SEMANTIC_PROFILE.id,
      semanticProfileDigest: SCENARIO_B_SEMANTIC_PROFILE_DIGEST,
      retryPolicyId: OLTP_PAIRED_RETRY_POLICY.id,
      openLoopProfileId: OLTP_OPEN_LOOP_PROFILE.id,
      sweepPlanDigest: GENUINE_SWEEP_PLAN_DIGEST,
      offeredRatePerSec: DEFAULT_OFFERED_RATE_PER_SEC,
      profileClass: BENCHMARK_PROFILE_CLASS.CAPACITY,
      operationSliceDigest: identity.operationSliceDigest,
      plannedOperationCounts: {...identity.plannedOperationCounts},
      repetition,
      orderIndex: repetition - 1,
      warmup: {operations: warmupRequests.length, digest: warmupDigest},
    },
    deployment: {
      dataset: {
        resetMethod: 'created-and-loaded',
        verification: {
          status: OLTP_DATASET_VERIFICATION_STATUS.VERIFIED,
          method: 'scenario-b-dataset-snapshot-v1',
          checksumSource: 'observed-storage-readback',
          expectedLogicalChecksum: expectedDataset.expectedLogicalChecksum,
          observedLogicalChecksum: expectedDataset.expectedLogicalChecksum,
          expectedTableRows: {...expectedDataset.expectedTableRows},
          observedTableRows: {...expectedDataset.expectedTableRows},
          expectedRowCounts: {...expectedDataset.expectedTableRows},
          observedRowCounts: {...expectedDataset.expectedTableRows},
        },
      },
    },
    observations: {
      runStatus: BENCHMARK_RUN_STATUS.COMPLETED,
      setup: null,
      warmup: {
        accounting: warmupAccounting,
        executedOperationsDigest: warmupDigest,
        warmupInvocationIds: arrayMap(warmupRequests, (req) => req.effectSummary.invocationId),
        records: warmupRequests,
      },
      requests,
      accounting: JSON.parse(JSON.stringify(validateBenchmarkAccounting(requests))),
      executedOperationsDigest: computeExecutedOperationsDigest(requests),
      window: {
        scheduledMs: requests.length * 20,
        drainMs: requests.length * 20 + 15,
        drainOverrunMs: 15,
        startedAt: OBSERVED_TIMESTAMP_START,
        endedAt: OBSERVED_TIMESTAMP_END,
      },
      resources: null,
      network: null,
    },
    correctness: {
      semanticGate: null,
      finalState: {
        status: OLTP_RECONCILIATION_STATUS.RECONCILED,
        before: {
          checksumSource: 'observed-storage-readback',
          tableRows: {...expectedDataset.expectedTableRows},
          logicalChecksum: expectedDataset.expectedLogicalChecksum,
        },
        after: {
          checksumSource: 'observed-storage-readback',
          tableRows: {...expectedDataset.expectedTableRows},
          logicalChecksum: expectedDataset.expectedLogicalChecksum,
        },
      },
      scenarioBVerification: {
        status: 'verified',
        preloadVerified: true,
        warmupDistinctFromMeasurement: true,
        emulatedProduct: false,
        driverProvenance: OBSERVED_DRIVER_PROVENANCE,
        oracleVerifiedCount: requests.length,
        movementClaimed: false,
        remoteTrafficClaimed: false,
      },
    },
  };
  return buildGenuineObservedLagrangeRecord(driverOutput, repetition);
}

/**
 * Wrap a Scenario B driver output as a genuine 3-node observed Lagrange record
 * + matching campaign header for admission tests.
 * @param {Object} driverOutput
 * @param {number} repetition
 * @return {{run: Object, header: Object}}
 */
export function buildGenuineObservedLagrangeRecord(driverOutput, repetition) {
  const campaignId = 'scenario-b-observed-campaign';
  const targetId = SCENARIO_B_TARGET_ID.LAGRANGE_3NODE;
  const subkind = 'fan-out';
  const offeredRatePerSec = driverOutput.plan.offeredRatePerSec;
  const hosts = [
    {hostId: 'node-alpha', ip: '10.0.0.1', hostname: 'node-alpha.lan',
      bootId: '54c210e2-81a9-4c9a-9c56-101010101001', cpus: 8, memGb: 32},
    {hostId: 'node-beta', ip: '10.0.0.2', hostname: 'node-beta.lan',
      bootId: '54c210e2-81a9-4c9a-9c56-101010101002', cpus: 8, memGb: 32},
    {hostId: 'node-gamma', ip: '10.0.0.3', hostname: 'node-gamma.lan',
      bootId: '54c210e2-81a9-4c9a-9c56-101010101003', cpus: 8, memGb: 32},
    {hostId: 'controller-lg', ip: '10.0.0.9', hostname: 'controller.lan',
      bootId: '54c210e2-81a9-4c9a-9c56-101010101009', cpus: 8, memGb: 32},
  ];
  const imageId = `sha256:${sha256Hex('lagrange-0.4.2-image-id')}`;
  const contentIdentity = `sha256:${sha256Hex('lagrange-0.4.2-rootfs-layers')}`;
  const repoDigest = `ghcr.io/lagrange/lagrange@sha256:${sha256Hex('lagrange-0.4.2-manifest')}`;
  const products = arrayMap(arraySlice(hosts, 0, 3), (h, idx) => ({
    role: 'lagrange-node', host: h.ip,
    containerId: sha256Hex(`lagrange-container-node-${idx + 1}`),
    imageRef: 'ghcr.io/lagrange/lagrange:0.4.2',
    imageId, repoDigest, contentIdentity, imageStore: 'docker',
    provenance: `registry:${repoDigest}`, reportedVersion: 'Lagrange 0.4.2',
    entrypoint: 'lagrange-server', cmd: 'serve', startedAt: OBSERVED_TIMESTAMP_START,
  }));
  const observations = structuredClone(driverOutput.observations);
  for (const req of observations.requests) {
    delete req.effectSummary.emulatedProduct;
    req.effectSummary.driverProvenance = OBSERVED_DRIVER_PROVENANCE;
    for (const att of req.attempts) {
      delete att.emulatedProduct;
      att.driverProvenance = OBSERVED_DRIVER_PROVENANCE;
    }
  }
  const correctness = structuredClone(driverOutput.correctness);
  correctness.semanticGate = null;
  correctness.scenarioBVerification.emulatedProduct = false;
  correctness.scenarioBVerification.driverProvenance = OBSERVED_DRIVER_PROVENANCE;
  correctness.scenarioBVerification.status = 'verified';

  const run = {
    recordType: RAW_RECORD_TYPE.RUN,
    schemaVersion: RAW_OBSERVATION_SCHEMA.V2,
    campaignId,
    runId: `${campaignId}-${targetId}-${subkind}-${offeredRatePerSec}-${repetition}`,
    claimKey: `${targetId}/${BENCHMARK_SCENARIO.B}/${subkind}/${offeredRatePerSec}/${repetition}`,
    targetId, scenario: BENCHMARK_SCENARIO.B, subkind,
    executionTarget: EXECUTION_TARGET.LAB,
    identity: {
      harness: {
        gitCommit: GENUINE_GIT_COMMIT, checkoutDirty: false,
        driverSourceSha256: driverOutput.identity.harness.driverSourceSha256,
        adapterIds: [...driverOutput.identity.harness.adapterIds],
      },
      products,
      productsAfterWindow: structuredClone(products),
      publication: null,
    },
    plan: {...driverOutput.plan, manifestDigest: GENUINE_MANIFEST_DIGEST},
    deployment: {
      hosts,
      roles: arrayMap(products, (p) => ({role: p.role, host: p.host, containerId: p.containerId})),
      storage: arrayMap(products, (p) => ({
        containerId: p.containerId, mount: '/data', kind: STORAGE_KIND.HOST_VOLUME,
      })),
      readiness: {state: READINESS_STATE.READY, observedAt: OBSERVED_TIMESTAMP_START, evidence: {}},
      dataset: driverOutput.deployment.dataset,
      placement: null,
      endpoint: {
        host: products[0].host, port: 5432, containerId: products[0].containerId, protocol: 'pg-wire',
      },
      loadGenerator: {host: hosts[3].ip, nodeVersion: process.version, driverVersions: {pg: '8.13.0'}},
      events: [],
      closure: {status: CLOSURE_STATUS.COMPLETE, unclosed: []},
    },
    measurementProvenance: {
      executionPath: 'live-product-wire', emulatedProduct: false,
      driverProvenance: OBSERVED_DRIVER_PROVENANCE,
      wireBytesSource: 'not-measured', movementSource: 'not-measured',
    },
    observations, correctness, rawObservationsDigest: '',
  };
  run.rawObservationsDigest = computeRunObservationsDigest(run);
  validateRunRecord(run);
  const header = {
    recordType: RAW_RECORD_TYPE.CAMPAIGN_HEADER,
    schemaVersion: RAW_OBSERVATION_SCHEMA.V2,
    campaignId,
    startedAt: OBSERVED_TIMESTAMP_START,
    manifestDigest: GENUINE_MANIFEST_DIGEST,
    harness: {...run.identity.harness},
    executionTarget: EXECUTION_TARGET.LAB,
    physicalHosts: hosts,
    products: [{
      targetId, product: 'lagrange', role: 'lagrange-node',
      contentIdentity, reportedVersion: 'Lagrange 0.4.2',
      images: arrayMap(products, (p) => ({
        host: p.host, imageId: p.imageId, repoDigest: p.repoDigest,
        imageStore: p.imageStore, provenance: p.provenance,
      })),
    }],
  };
  validateCampaignHeader(header);
  return {run, header};
}

/**
 * Build a DECISION_THROUGHPUT Scenario B claim descriptor.
 * @param {string} targetId
 * @param {string} [subkind]
 * @param {number} [minDistinctHosts]
 * @return {Object}
 */
export function buildScenarioBClaim(targetId, subkind = 'fan-out', minDistinctHosts = 1) {
  return {
    claimKey: `${targetId}/${BENCHMARK_SCENARIO.B}/${subkind}`,
    targetId, scenario: BENCHMARK_SCENARIO.B, subkind,
    claimKind: CLAIM_KIND.DECISION_THROUGHPUT, minDistinctHosts,
    forensicReceiptIds: [], declared: null,
  };
}
