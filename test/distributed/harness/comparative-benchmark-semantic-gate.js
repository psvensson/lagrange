/**
 * The Scenario A semantic-gate stage of a campaign run, before the measured
 * window: B1's PG-wire proof journey
 * (test/distributed/scenarios/scenario-a-semantic-proof-journey.js) runs
 * against the deployed arm, bound to the container that owns its endpoint,
 * with the two hooks only this layer can supply:
 * - beforeCase: Lagrange cannot drop tables in place, so every proof case
 *   after the first runs on a fresh formation of the arm (teardown of the
 *   campaign's containers, redeploy, readiness, identity, endpoint binding);
 *   PostgreSQL and TiDB reset through their adapters;
 * - restartProduct: `docker restart` of an eligible data-bearing replica
 *   container, its readiness contract again, identity re-inspected (new
 *   StartedAt and preserved storage mounts).
 * Proofs retain the exact deployment bindings on which they ran; re-forming
 * before measurement never rewrites prior proof bindings.
 * When `loadGeneratorHost` is supplied (as on GCP where data-host endpoints are
 * private VPC addresses), database proof operations execute from the load
 * generator over SSH while lifecycle hooks remain on the controller.
 */
import {Buffer} from 'node:buffer';
import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';

import {executePairedOltpTransactionWithRetry} from './oltp-paired-retry-owner.js';
import {
  OLTP_SCENARIO_A_DURABILITY_FAULT_EVIDENCE_CODES,
  OLTP_SCENARIO_A_DURABILITY_PROOF_IDS,
  buildScenarioADurabilityCase,
  evaluateScenarioADurabilityObservation,
} from './oltp-scenario-a-durability-case.js';
import {buildScenarioAPaymentCase} from './oltp-scenario-a-payment-case.js';
import {OLTP_SCENARIO_A_PROOF_CASES} from './oltp-scenario-a-proof-cases.js';
import {
  OLTP_SCENARIO_A_PROOF_FAILURE_KIND, buildScenarioASemanticGateEvidence,
} from './oltp-scenario-a-semantic-gate.js';
import {
  BENCHMARK_SCENARIO,
  buildCanonicalSemanticGateCaseRecord,
} from './raw-observation-record.js';
import {datasetResetEventMethod} from './raw-observation-research-fields.js';
import {
  DateConstructor, MapConstructor, arrayEvery, arrayFilter, arrayFind, arrayIncludes,
  arrayIsArray, arrayJoin, arrayMap, arrayPush, arraySome, dateNow, dateParse, dateToISOString,
  jsonParse, jsonStringify, mapGet, mapSet, numberIsFinite, numberIsInteger, objectFreeze,
  objectGetPrototypeOf, objectHasOwn, objectKeys, stringSplit, stringTrim, toNumber, toStringValue,
} from './real-product-captured-intrinsics.js';
import {
  DEPLOYMENT_FAILURE, READINESS_STATE, RUN_CLASS, STORAGE_KIND,
  deploymentFailure, withExplicitSignalOption,
} from './real-product-deployment-contract.js';
import {inspectProducts, runClassOf} from './real-product-identity.js';
import {
  createInFlightTracker, createTrackedSshRun, errorText, shellWord,
} from './real-product-remote-shell.js';
import {
  PGWIRE_OLTP_EXECUTION_PATH, PGWIRE_OLTP_NATIVE_LOCKING_READ_MODE, PGWIRE_OLTP_PROTOCOL,
  PGWIRE_OLTP_SNAPSHOT_LOCKING_READ_MODE, createLagrangeOltpAdapter,
} from '../reference-client/lagrange-oltp-adapter.js';
import {observeLagrangeDeliveryState} from '../reference-client/lagrange-delivery-observer.js';
import {
  observeLagrangeNewOrderContentionState,
} from '../reference-client/lagrange-new-order-contention-observer.js';
import {observeLagrangeOltpStateSnapshot} from '../reference-client/lagrange-oltp-state-snapshot.js';
import {observeLagrangePaymentState} from '../reference-client/lagrange-payment-observer.js';
import {
  induceLagrangeRetryableConflict,
} from '../reference-client/lagrange-retryable-conflict-probe.js';
import {runLagrangeVisibilityProbe} from '../reference-client/lagrange-visibility-probe.js';
import {OLTP_ADAPTER_KEEP_DATASET} from '../reference-client/oltp-adapter-contract.js';
import {createPostgreSqlOltpAdapter} from '../reference-client/postgresql-oltp-adapter.js';
import {
  TIDB_CASE_EXECUTORS, TIDB_DATABASE_BY_CASE, TIDB_EXECUTED_CASE_IDS,
  createTrackedMysqlConnectionFactory, dropTiDbDatabase, executeTiDbDurabilityAfter,
  executeTiDbDurabilityBefore, executeTiDbDurabilitySequence, mysqlConnectionFactoryOf,
} from './comparative-benchmark-tidb-cases.js';
import {executeProof as executeDeliveryProof} from '../scenarios/scenario-a-delivery-lagrange.js';
import {
  executeProof as executeFailureAtomicityProof,
} from '../scenarios/scenario-a-failure-atomicity-lagrange.js';
import {
  buildBasePayload, buildProofEvidence, createAndValidateAdapter,
} from '../scenarios/scenario-a-lagrange-shared.js';
import {
  executeProof as executeNewOrderContentionProof,
} from '../scenarios/scenario-a-new-order-contention-lagrange.js';
import {
  executeProof as executeOrderStatusProof,
} from '../scenarios/scenario-a-order-status-lagrange.js';
import {executeProof as executePaymentProof} from '../scenarios/scenario-a-payment-lagrange.js';
import {
  executeProof as executeRetryableConflictProof,
} from '../scenarios/scenario-a-retryable-conflict-lagrange.js';
import {
  executeProof as executeStockLevelProof,
} from '../scenarios/scenario-a-stock-level-lagrange.js';
import {
  executeProof as executeVisibilityProof,
} from '../scenarios/scenario-a-visibility-lagrange.js';

const SYSTEM = objectFreeze({
  LAGRANGE: 'lagrange', POSTGRESQL: 'postgresql', TIDB_TIKV: 'tidb-tikv',
});
const EVENT = objectFreeze({
  NOT_RUN: 'semantic-gate-not-run', RE_FORMATION: 're-formation',
  DATASET_RESET: 'dataset-reset', PRODUCT_RESTART: 'product-restart',
});
const REMOTE_ACTION = objectFreeze({
  PG_CASE: 'pg-case', PG_DURABILITY_BEFORE: 'pg-durability-before',
  PG_DURABILITY_AFTER: 'pg-durability-after', TIDB_CASE: 'tidb-case',
  TIDB_DURABILITY_BEFORE: 'tidb-durability-before',
  TIDB_DURABILITY_AFTER: 'tidb-durability-after',
  TIDB_DURABILITY_CLEANUP: 'tidb-durability-cleanup',
});
const RESTART_GRACE_SECONDS = 1;
const REMOTE_GATE_ACTION_TIMEOUT_MS = 15 * 60 * 1000;
const BEFORE_MEASUREMENT = 'before-measurement';
const DURABILITY_CASE_ID = 'durability';
const MAX_READINESS_DEPTH = 8;
const TIDB_SQL_READINESS_KEY_COUNT = 3;

const DATA_REPLICA_ROLES = objectFreeze([
  'lagrange-node', 'postgres-primary', 'postgres-standby', 'tikv',
]);
const ENDPOINT_ONLY_ROLES = objectFreeze(['tidb', 'pg-host-only', 'sys-postgres-wire']);
const RETAINED_OBLIGATIONS = objectFreeze(['committed_payment_rows', 'full_oltp_state_sha256']);
const STORAGE_CONTINUITY_PRESERVED = 'preserved';
const STORAGE_CONTINUITY_UNPRESERVED = 'unpreserved';
const LAGRANGE_NODE_ROLE = 'lagrange-node';
const TIKV_ROLE = 'tikv';

const PG_CASE_EXECUTORS = objectFreeze({
  'new-order-contention': executeNewOrderContentionProof,
  'visibility': executeVisibilityProof,
  'payment': executePaymentProof,
  'order-status': executeOrderStatusProof,
  'delivery': executeDeliveryProof,
  'stock-level': executeStockLevelProof,
  'failure-atomicity': executeFailureAtomicityProof,
  'retryable-conflict': executeRetryableConflictProof,
});

const REMOTE_GATE_SCRIPT = arrayJoin([
  'import {executeRemoteGateAction} from',
  '  "./test/distributed/harness/comparative-benchmark-semantic-gate.js";',
  'const req = JSON.parse(Buffer.from(process.argv[1], "base64").toString("utf8"));',
  'process.stdout.write(`${JSON.stringify(await executeRemoteGateAction(req))}\\n`);',
], ' ');

function isRecordObject(value) {
  return value !== null && typeof value === 'object' && !arrayIsArray(value);
}

function isPlainRecordObject(value) {
  if (!isRecordObject(value)) return false;
  const proto = objectGetPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function ownField(record, key) {
  return isRecordObject(record) && typeof key === 'string' && objectHasOwn(record, key) ?
    record[key] : undefined;
}

function isNonBlankText(value) {
  return typeof value === 'string' && stringTrim(value) !== '';
}

function copyArray(items) {
  if (!arrayIsArray(items)) return [];
  const out = [];
  for (let index = 0; index < items.length; index += 1) {
    arrayPush(out, items[index]);
  }
  return out;
}

function connectionOf(deployment) {
  const endpoint = ownField(deployment, 'endpoint');
  const access = ownField(deployment, 'access');
  return {
    endpoint: {host: ownField(endpoint, 'host'), port: ownField(endpoint, 'port')},
    credentials: ownField(access, 'connection') ?? null,
  };
}

function bindingOf(manifest, deployment) {
  const endpoint = ownField(deployment, 'endpoint');
  const identity = ownField(deployment, 'identity');
  const rawProducts = ownField(identity, 'products');
  const products = arrayIsArray(rawProducts) ? rawProducts : [];
  const containerId = ownField(endpoint, 'containerId');
  const product = arrayFind(products, (one) => ownField(one, 'containerId') === containerId);
  return {
    campaignId: ownField(manifest, 'campaignId'),
    containerId,
    imageId: ownField(product, 'imageId') ?? null,
    endpoint: `${ownField(endpoint, 'host')}:${ownField(endpoint, 'port')}`,
  };
}

// Durability is provable only where every data directory survives its
// container: the storage the identity owner classes as publishable.
function hasPersistentStorage(deployment) {
  const rawStorage = ownField(deployment, 'storage');
  const storage = arrayIsArray(rawStorage) ? rawStorage : [];
  return runClassOf(storage) === RUN_CLASS.PUBLISHABLE;
}

function productRoleOf(product) {
  const role = ownField(product, 'role');
  return typeof role === 'string' ? stringTrim(role) : '';
}

function incarnationSnapshotOfProduct(product) {
  const rawContainerId = ownField(product, 'containerId');
  const rawStartedAt = ownField(product, 'startedAt');
  const containerId = typeof rawContainerId === 'string' ? stringTrim(rawContainerId) : '';
  const startedAt = typeof rawStartedAt === 'string' ? stringTrim(rawStartedAt) : '';
  if (!containerId || !startedAt) {
    return {incarnation: null, startedAtMs: NaN};
  }
  const startedAtMs = dateParse(startedAt);
  if (!numberIsFinite(startedAtMs)) {
    return {incarnation: null, startedAtMs: NaN};
  }
  return {incarnation: `${containerId}:${startedAt}`, startedAtMs};
}

function resolveIncarnationPair(beforeProduct, afterProduct) {
  const before = incarnationSnapshotOfProduct(beforeProduct);
  const after = incarnationSnapshotOfProduct(afterProduct);
  if (!before.incarnation || !after.incarnation) {
    return {beforeIncarnation: before.incarnation, afterIncarnation: null};
  }
  if (!(after.startedAtMs > before.startedAtMs)) {
    return {beforeIncarnation: before.incarnation, afterIncarnation: before.incarnation};
  }
  return {beforeIncarnation: before.incarnation, afterIncarnation: after.incarnation};
}

function hasMatchingBindMount(product, storageEntry) {
  const mounts = ownField(product, 'mounts');
  if (!arrayIsArray(mounts)) return false;
  for (let index = 0; index < mounts.length; index += 1) {
    if (!objectHasOwn(mounts, index)) continue;
    const mount = mounts[index];
    if (ownField(mount, 'type') === 'bind' &&
        ownField(mount, 'destination') === storageEntry.mount &&
        ownField(mount, 'source') === storageEntry.source) {
      return true;
    }
  }
  return false;
}

function findHostVolumeEntry(deployment, targetContainerId) {
  if (!hasPersistentStorage(deployment)) return null;
  const rawStorage = ownField(deployment, 'storage');
  const storageEntries = arrayIsArray(rawStorage) ? rawStorage : [];
  const entry = arrayFind(storageEntries,
    (item) => ownField(item, 'containerId') === targetContainerId);
  if (ownField(entry, 'kind') !== STORAGE_KIND.HOST_VOLUME) return null;
  const rawSource = ownField(entry, 'source');
  const rawMount = ownField(entry, 'mount');
  const source = typeof rawSource === 'string' ? stringTrim(rawSource) : '';
  const mountPath = typeof rawMount === 'string' ? stringTrim(rawMount) : '';
  return source && mountPath ? {source, mount: mountPath} : null;
}

function observeStorageContinuity(deployment, targetContainerId, beforeProduct, afterProduct) {
  const storageEntry = findHostVolumeEntry(deployment, targetContainerId);
  if (!storageEntry) return STORAGE_CONTINUITY_UNPRESERVED;
  if (arrayIsArray(ownField(beforeProduct, 'mounts')) &&
      !hasMatchingBindMount(beforeProduct, storageEntry)) {
    return STORAGE_CONTINUITY_UNPRESERVED;
  }
  return hasMatchingBindMount(afterProduct, storageEntry) ?
    STORAGE_CONTINUITY_PRESERVED : STORAGE_CONTINUITY_UNPRESERVED;
}

function isTiDbSqlReadinessLeaf(record, keys) {
  if (keys.length !== TIDB_SQL_READINESS_KEY_COUNT) return false;
  const attempts = ownField(record, 'attempts');
  const sql = ownField(record, 'sql');
  const clientContainerId = ownField(record, 'clientContainerId');
  return numberIsInteger(attempts) && attempts >= 1 &&
    isNonBlankText(sql) && isNonBlankText(clientContainerId);
}

function isExplicitReadinessLeafSatisfied(record, hasState, hasReady) {
  const stateOk = !hasState || record.state === READINESS_STATE.READY;
  const readyOk = !hasReady || record.ready === true;
  return stateOk && readyOk;
}

function isReadinessArraySatisfied(items, depth) {
  if (items.length === 0) return false;
  for (let index = 0; index < items.length; index += 1) {
    if (!objectHasOwn(items, index)) return false;
    if (!isReadinessSatisfiedAtDepth(items[index], depth + 1)) return false;
  }
  return true;
}

function isReadinessSatisfiedAtDepth(readiness, depth) {
  if (depth > MAX_READINESS_DEPTH) return false;
  if (arrayIsArray(readiness)) return isReadinessArraySatisfied(readiness, depth);
  if (!isPlainRecordObject(readiness)) return false;
  const keys = objectKeys(readiness);
  if (keys.length === 0) return false;
  const hasState = objectHasOwn(readiness, 'state');
  const hasReady = objectHasOwn(readiness, 'ready');
  if (hasState || hasReady) {
    return isExplicitReadinessLeafSatisfied(readiness, hasState, hasReady);
  }
  if (isTiDbSqlReadinessLeaf(readiness, keys)) return true;
  for (let index = 0; index < keys.length; index += 1) {
    if (!isReadinessSatisfiedAtDepth(readiness[keys[index]], depth + 1)) return false;
  }
  return true;
}

function isReadinessSatisfied(readiness) {
  return isReadinessSatisfiedAtDepth(readiness, 0);
}

/**
 * Derive canonical durability fault evidence from the observed deployment,
 * restarted container identity before and after restart, and post-restart
 * readiness evidence.
 *
 * @param {{deployment: Object, target: {host: string, containerId: string},
 *   beforeProduct: Object|null, afterProduct: Object|null,
 *   readiness: Object|null}} input
 * @return {Object}
 */
function buildObservedFaultEvidence({deployment, target, beforeProduct, afterProduct, readiness}) {
  const observedRole = productRoleOf(beforeProduct);
  const rawTargetContainerId = ownField(target, 'containerId');
  const nodeId = typeof rawTargetContainerId === 'string' ?
    stringTrim(rawTargetContainerId) : '';
  const rawHost = ownField(target, 'host') ?? ownField(beforeProduct, 'host');
  const host = typeof rawHost === 'string' ? stringTrim(rawHost) : '';
  const startedAtBefore = ownField(beforeProduct, 'startedAt') ?? null;
  const startedAtAfter = ownField(afterProduct, 'startedAt') ?? null;
  const isDataReplica = arrayIncludes(DATA_REPLICA_ROLES, observedRole);
  const pgHostOnly = arrayIncludes(ENDPOINT_ONLY_ROLES, observedRole);
  const {beforeIncarnation, afterIncarnation} = resolveIncarnationPair(beforeProduct, afterProduct);
  const storageContinuity = observeStorageContinuity(
    deployment, nodeId, beforeProduct, afterProduct);
  const retainedObligations = storageContinuity === STORAGE_CONTINUITY_PRESERVED &&
    isReadinessSatisfied(readiness) ? RETAINED_OBLIGATIONS : objectFreeze([]);
  return objectFreeze({
    ...(nodeId ? {containerId: nodeId} : {}),
    ...(host ? {host} : {}),
    ...(startedAtBefore !== null ? {startedAtBefore} : {}),
    ...(startedAtAfter !== null ? {startedAtAfter} : {}),
    faultTarget: objectFreeze({
      nodeId,
      role: observedRole,
      isDataReplica,
      pgHostOnly,
    }),
    beforeIncarnation,
    afterIncarnation,
    storageContinuity,
    retainedObligations,
  });
}

// Readiness is judged whole (every key ready); a restart's address moves are a record.
function splitRestartReadiness({addressChanges, ...readiness}) {
  return {readiness, addressChanges};
}

function normalizeRestartRequest(request) {
  return {
    targetContainerId: ownField(request, 'targetContainerId'),
    targetRole: ownField(request, 'targetRole'),
    context: ownField(request, 'context'),
  };
}

function selectTargetByOverride(products, request) {
  const rawId = ownField(request, 'targetContainerId');
  const requestedId = typeof rawId === 'string' ? stringTrim(rawId) : '';
  if (requestedId) {
    const byId = arrayFind(products, (one) => ownField(one, 'containerId') === requestedId);
    if (!byId) throw new Error(`durability restart target container ${requestedId} not found`);
    return {host: ownField(byId, 'host'), containerId: ownField(byId, 'containerId')};
  }
  const rawRole = ownField(request, 'targetRole');
  const requestedRole = typeof rawRole === 'string' ? stringTrim(rawRole) : '';
  if (requestedRole) {
    const byRole = arrayFind(products, (one) => productRoleOf(one) === requestedRole);
    if (!byRole) throw new Error(`durability restart target role ${requestedRole} not found`);
    return {host: ownField(byRole, 'host'), containerId: ownField(byRole, 'containerId')};
  }
  return null;
}

function selectDurabilityFaultTarget(system, deployment, request) {
  const identity = ownField(deployment, 'identity');
  const rawProducts = ownField(identity, 'products');
  const products = arrayIsArray(rawProducts) ? rawProducts : [];
  const explicit = selectTargetByOverride(products, request);
  if (explicit) return explicit;
  if (system === SYSTEM.TIDB_TIKV) {
    const tikv = arrayFind(products, (one) => productRoleOf(one) === TIKV_ROLE);
    if (tikv) return {host: ownField(tikv, 'host'), containerId: ownField(tikv, 'containerId')};
  }
  const endpoint = ownField(deployment, 'endpoint');
  const endpointContainerId = ownField(endpoint, 'containerId');
  if (system === SYSTEM.LAGRANGE) {
    const nonEndpointReplica = arrayFind(
      products,
      (one) =>
        productRoleOf(one) === LAGRANGE_NODE_ROLE &&
        ownField(one, 'containerId') !== endpointContainerId,
    );
    if (nonEndpointReplica) {
      return {
        host: ownField(nonEndpointReplica, 'host'),
        containerId: ownField(nonEndpointReplica, 'containerId'),
      };
    }
  }
  return {host: ownField(endpoint, 'host'), containerId: endpointContainerId};
}

function preserveReportedIdentity(inspected, previousByContainer) {
  const prev = mapGet(previousByContainer, ownField(inspected, 'containerId'));
  if (!prev) return inspected;
  const reportedVersion = ownField(prev, 'reportedVersion') ?? null;
  const bootProvenance = ownField(prev, 'bootProvenance');
  return {
    ...inspected,
    reportedVersion,
    ...(reportedVersion === null ?
      {reportedVersionError: ownField(prev, 'reportedVersionError') ?? null} : {}),
    ...(bootProvenance !== undefined ? {bootProvenance} : {}),
  };
}

async function persistGateArtifact(evidenceDir, fileName, payload) {
  if (!evidenceDir) return null;
  await mkdir(evidenceDir, {recursive: true});
  const outputPath = path.join(evidenceDir, fileName);
  await writeFile(outputPath, `${jsonStringify(payload, null, 2)}\n`, 'utf8');
  return outputPath;
}

function resolveGateDeadlineAtMs({deadlineAtMs, deadlineAt, run, manifest, opts} = {}) {
  const candidates = [
    deadlineAtMs, deadlineAt, ownField(run, 'deadlineAtMs'), ownField(run, 'deadlineAt'),
    ownField(manifest, 'deadlineAtMs'), ownField(manifest, 'deadlineAt'),
    ownField(opts, 'deadlineAtMs'), ownField(opts, 'deadlineAt'),
  ];
  for (let index = 0; index < candidates.length; index += 1) {
    if (numberIsFinite(candidates[index])) return candidates[index];
  }
  return null;
}

function isGateAbortError(error, signal = null) {
  return Boolean(
    error?.code === DEPLOYMENT_FAILURE.WATCHDOG_STOPPED || error?.aborted === true ||
    error?.diagnostic?.aborted === true || error?.name === 'AbortError' || signal?.aborted === true,
  );
}

function resolveGateClock(nowFn) {
  return typeof nowFn === 'function' ? nowFn : dateNow;
}

function formatGateStageLabel(stage, caseId) {
  return caseId ? `${stage}:${caseId}` : stage;
}

function normalizeGateActiveInput(gateControl) {
  const source = gateControl || {};
  return {
    signal: source.signal ?? null, deadlineAtMs: source.deadlineAtMs ?? null,
    targetId: source.targetId ?? null, stage: source.stage ?? 'semantic-gate',
    caseId: source.caseId ?? null, nowFn: source.nowFn ?? dateNow,
  };
}

function assertSemanticGateActive(gateControl = {}) {
  const {signal, deadlineAtMs, targetId, stage, caseId, nowFn} =
    normalizeGateActiveInput(gateControl);
  const clock = resolveGateClock(nowFn);
  const aborted = Boolean(signal?.aborted);
  const deadlineExpired = numberIsFinite(deadlineAtMs) && clock() >= deadlineAtMs;
  if (!aborted && !deadlineExpired) return;
  const err = deploymentFailure(
    DEPLOYMENT_FAILURE.WATCHDOG_STOPPED,
    `Campaign watchdog or deadline stopped semantic gate (${formatGateStageLabel(stage, caseId)})`,
    {targetId, stage, caseId, failureClass: 'interrupted', aborted: true, deadlineExpired},
  );
  err.aborted = true;
  err.failureClass = 'interrupted';
  throw err;
}

function awaitWithGateSignal(promiseOrFn, gateControl = {}) {
  assertSemanticGateActive(gateControl);
  const rawPromise = typeof promiseOrFn === 'function' ?
    Promise.resolve().then(promiseOrFn) : Promise.resolve(promiseOrFn);
  const promise = typeof gateControl?.trackInFlight === 'function' ?
    gateControl.trackInFlight(rawPromise) : rawPromise;
  promise.catch(() => {});
  const signal = gateControl?.signal ?? null;
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      try {
        assertSemanticGateActive(gateControl);
      } catch (abortErr) {
        reject(abortErr);
      }
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, {once: true});
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function normalizeRemoteGateControl(gateControl) {
  const {
    signal = null, deadlineAtMs = null, nowFn = dateNow, targetId = null,
    stage = 'remote-gate-action', caseId = null, trackInFlight = null, settleInFlight = null,
  } = gateControl || {};
  return {
    signal, deadlineAtMs, nowFn, targetId, stage, caseId, trackInFlight, settleInFlight,
  };
}

function buildRemoteGateCallOptions(opts, signal, remainingMs, effectiveTimeoutMs) {
  if (signal === null && remainingMs === null) return opts;
  return {...(opts || {}), ...(signal ? {signal} : {}), timeoutMs: effectiveTimeoutMs};
}

function resolveRemoteNodeBinary(host) {
  const rawNodePath = ownField(host, 'nodePath');
  return typeof rawNodePath === 'string' && rawNodePath !== '' ? rawNodePath : 'node';
}

function parseLastNonEmptyJsonLine(rawStdout) {
  const stdout = stringTrim(toStringValue(rawStdout));
  const lines = arrayFilter(stringSplit(stdout, '\n'), (line) => stringTrim(line) !== '');
  return jsonParse(lines[lines.length - 1]);
}

async function runRemoteNodeJson(sshRun, opts, host, script, payload, gateControl = {}) {
  const activeControl = normalizeRemoteGateControl(gateControl);
  assertSemanticGateActive(activeControl);
  const clock = resolveGateClock(activeControl.nowFn);
  const remainingMs = numberIsFinite(activeControl.deadlineAtMs) ?
    activeControl.deadlineAtMs - clock() : null;
  if (remainingMs !== null && remainingMs <= 0) assertSemanticGateActive(activeControl);
  const effectiveTimeoutMs = remainingMs !== null ?
    Math.max(1, Math.min(REMOTE_GATE_ACTION_TIMEOUT_MS, Math.floor(remainingMs))) :
    REMOTE_GATE_ACTION_TIMEOUT_MS;
  const callOpts = buildRemoteGateCallOptions(
    opts, activeControl.signal, remainingMs, effectiveTimeoutMs,
  );
  const nodeBinary = resolveRemoteNodeBinary(host);
  const encoded = Buffer.from(jsonStringify(payload), 'utf8').toString('base64');
  const command = `cd ${shellWord(ownField(host, 'repoPath'))} && ${shellWord(nodeBinary)} ` +
    `--input-type=module -e ${shellWord(script)} ${shellWord(encoded)}`;
  let rawStdout;
  try {
    rawStdout = await awaitWithGateSignal(
      Promise.resolve().then(() =>
        sshRun(ownField(host, 'ip'), callOpts, command, effectiveTimeoutMs)),
      activeControl,
    );
  } catch (error) {
    assertSemanticGateActive(activeControl);
    if (isGateAbortError(error, activeControl.signal)) {
      assertSemanticGateActive({...activeControl, signal: {aborted: true}});
    }
    throw error;
  }
  assertSemanticGateActive(activeControl);
  return parseLastNonEmptyJsonLine(rawStdout);
}

function classifyCaseFailure(caseId, failures) {
  const codes = arrayIsArray(failures) ? failures : [];
  if (caseId === DURABILITY_CASE_ID && codes.length > 0 &&
      arrayEvery(codes, (code) =>
        arrayIncludes(OLTP_SCENARIO_A_DURABILITY_FAULT_EVIDENCE_CODES, code))) {
    return OLTP_SCENARIO_A_PROOF_FAILURE_KIND.EVIDENCE_INSUFFICIENT;
  }
  return OLTP_SCENARIO_A_PROOF_FAILURE_KIND.PRODUCT_ANOMALY;
}

function pgWireContextOf(req) {
  const lockingReadMode = req.system === SYSTEM.LAGRANGE ?
    PGWIRE_OLTP_SNAPSHOT_LOCKING_READ_MODE : PGWIRE_OLTP_NATIVE_LOCKING_READ_MODE;
  return {
    system: req.system,
    endpoint: req.connection.endpoint,
    connection: req.connection.credentials,
    binding: req.binding,
    serviceEndpoint: null,
    admission: null,
    runtimePreflight: null,
    publicExecutionContract: {
      protocol: PGWIRE_OLTP_PROTOCOL,
      executionPath: PGWIRE_OLTP_EXECUTION_PATH,
      lockingReadMode,
    },
  };
}

function pgAdapterFactoryOf(system, createPgClient) {
  const baseFactory = system === SYSTEM.LAGRANGE ?
    createLagrangeOltpAdapter : createPostgreSqlOltpAdapter;
  if (!createPgClient) return baseFactory;
  return (adapterOptions) => baseFactory({...adapterOptions, createClient: createPgClient});
}

async function closePgAdapterQuietly(adapter, diagnostics) {
  if (!adapter) return;
  try {
    await adapter.close(OLTP_ADAPTER_KEEP_DATASET);
  } catch (error) {
    arrayPush(diagnostics, errorText(error));
  }
}

function pgCaseObserverOptions(createPgClient) {
  if (!createPgClient) return {};
  return {
    observeDelivery: (opts) => observeLagrangeDeliveryState({
      ...opts, createClient: createPgClient,
    }),
    observeState: (opts) => observeLagrangeNewOrderContentionState({
      ...opts, createClient: createPgClient,
    }),
    observeSnapshot: (opts) => observeLagrangeOltpStateSnapshot({
      ...opts, createClient: createPgClient,
    }),
    observePayment: (opts) => observeLagrangePaymentState({
      ...opts, createClient: createPgClient,
    }),
    induceConflict: (opts) => induceLagrangeRetryableConflict({
      ...opts, createClient: createPgClient,
    }),
    runProbe: (opts) => runLagrangeVisibilityProbe({
      ...opts, createClient: createPgClient,
    }),
  };
}

async function executeRemotePgCase(req, overrides) {
  const caseId = ownField(req, 'caseId');
  const executor = ownField(PG_CASE_EXECUTORS, caseId);
  if (!executor) throw new Error(`unknown remote PG Scenario A case ${caseId}`);
  const context = pgWireContextOf(req);
  const createAdapter = pgAdapterFactoryOf(req.system, overrides.createPgClient);
  const cleanupDiagnostics = [];
  let adapter = null;
  try {
    const outcome = await executor({
      context, cluster: null,
      options: {
        createAdapter, prepareContext: async () => context,
        persistentStorage: req.persistentStorage,
        ...pgCaseObserverOptions(overrides.createPgClient),
      },
    });
    adapter = outcome.adapter;
    const evidence = buildProofEvidence(outcome);
    return {
      evaluation: outcome.evaluation, proofRecord: evidence.proofRecord, evidence,
      datasetPrepared: true, resetOutcome: adapter?.schemaProvisioning ?? null,
    };
  } finally {
    await closePgAdapterQuietly(adapter, cleanupDiagnostics);
  }
}

async function executeRemotePgDurabilityBefore(req, overrides) {
  const context = pgWireContextOf(req);
  const createAdapter = pgAdapterFactoryOf(req.system, overrides.createPgClient);
  const definition = buildScenarioADurabilityCase();
  const payment = buildScenarioAPaymentCase();
  const adapter = await createAndValidateAdapter({
    createAdapter, context, workload: definition.identity.workload,
    expectedDatasetSha256: definition.identity.datasetSha256, proofCaseId: DURABILITY_CASE_ID,
  });
  const cleanupDiagnostics = [];
  try {
    const retryOutcome = await executePairedOltpTransactionWithRetry({
      executeAttempt: () => adapter.executeTransaction(definition.identity.operation),
    });
    const clientOpt = overrides.createPgClient ? {createClient: overrides.createPgClient} : {};
    const paymentBeforeRestart = await observeLagrangePaymentState({
      endpoint: context.endpoint, connection: context.connection,
      operation: payment.identity.operation, ...clientOpt,
    });
    const stateBeforeRestart = await observeLagrangeOltpStateSnapshot({
      endpoint: context.endpoint, connection: context.connection, ...clientOpt,
    });
    return {
      paidCents: toNumber(retryOutcome.result?.paidCents), retryEvidence: retryOutcome.evidence,
      paymentBeforeRestart, stateBeforeRestart, datasetPrepared: true,
      resetOutcome: adapter?.schemaProvisioning ?? null,
    };
  } finally {
    await closePgAdapterQuietly(adapter, cleanupDiagnostics);
  }
}

async function executeRemotePgDurabilityAfter(req, overrides) {
  const context = pgWireContextOf(req);
  const definition = buildScenarioADurabilityCase();
  const payment = buildScenarioAPaymentCase();
  const clientOpt = overrides.createPgClient ? {createClient: overrides.createPgClient} : {};
  const paymentAfterRestart = await observeLagrangePaymentState({
    endpoint: context.endpoint, connection: context.connection,
    operation: payment.identity.operation, ...clientOpt,
  });
  const stateAfterRestart = await observeLagrangeOltpStateSnapshot({
    endpoint: context.endpoint, connection: context.connection, ...clientOpt,
  });
  const paymentObservation = objectFreeze({
    paidCents: req.before.paidCents, ...paymentAfterRestart,
  });
  const evaluation = evaluateScenarioADurabilityObservation({
    commitAcknowledged: true, paymentObservation,
    stateBeforeRestartSha256: req.before.stateBeforeRestart.stateSha256,
    stateAfterRestartSha256: stateAfterRestart.stateSha256, faultEvidence: req.faultEvidence,
  });
  const payload = buildBasePayload({
    evidenceId: `${req.system}-scenario-a-durability`, definition, adapter: null, context,
    extra: {
      operation: definition.identity.operation, retryEvidence: req.before.retryEvidence ?? null,
      paymentBeforeRestart: req.before.paymentBeforeRestart, paymentAfterRestart,
      stateBeforeRestartSha256: req.before.stateBeforeRestart.stateSha256,
      stateAfterRestartSha256: stateAfterRestart.stateSha256, faultEvidence: req.faultEvidence,
      evaluation,
    },
  });
  const evidence = buildProofEvidence({
    payload, proofIds: OLTP_SCENARIO_A_DURABILITY_PROOF_IDS, evaluation,
  });
  return {evaluation, proofRecord: evidence.proofRecord, evidence};
}

async function executeRemoteTiDbCase(req, overrides) {
  const caseId = ownField(req, 'caseId');
  const executor = ownField(TIDB_CASE_EXECUTORS, caseId);
  if (!executor) throw new Error(`unknown remote TiDB Scenario A case ${caseId}`);
  return executor({
    connection: req.connection, binding: req.binding,
    createMysqlConnection: ownField(overrides, 'createMysqlConnection') ?? null,
  });
}

async function executeRemoteTiDbDurabilityCleanup(req, overrides) {
  const createConnection = mysqlConnectionFactoryOf(
    req.connection, ownField(overrides, 'createMysqlConnection') ?? null,
  );
  await dropTiDbDatabase(
    req.connection.endpoint, TIDB_DATABASE_BY_CASE[DURABILITY_CASE_ID], createConnection,
  );
  return {cleanedUp: true};
}

const REMOTE_ACTION_HANDLERS = objectFreeze({
  [REMOTE_ACTION.PG_CASE]: executeRemotePgCase,
  [REMOTE_ACTION.PG_DURABILITY_BEFORE]: executeRemotePgDurabilityBefore,
  [REMOTE_ACTION.PG_DURABILITY_AFTER]: executeRemotePgDurabilityAfter,
  [REMOTE_ACTION.TIDB_CASE]: executeRemoteTiDbCase,
  [REMOTE_ACTION.TIDB_DURABILITY_BEFORE]: (req, overrides) => executeTiDbDurabilityBefore({
    connection: req.connection,
    createMysqlConnection: ownField(overrides, 'createMysqlConnection') ?? null,
  }),
  [REMOTE_ACTION.TIDB_DURABILITY_AFTER]: (req, overrides) => executeTiDbDurabilityAfter({
    connection: req.connection,
    binding: req.binding,
    before: req.before,
    faultEvidence: req.faultEvidence,
    createMysqlConnection: ownField(overrides, 'createMysqlConnection') ?? null,
  }),
  [REMOTE_ACTION.TIDB_DURABILITY_CLEANUP]: executeRemoteTiDbDurabilityCleanup,
});

/**
 * Execute one load-generator-side semantic-gate action for PG-wire or TiDB.
 *
 * @param {Object} req
 * @param {{createPgClient?: Function|null,
 *   createMysqlConnection?: Function|null}} [overrides]
 * @return {Promise<Object>}
 */
async function executeRemoteGateAction(req, overrides = {}) {
  const action = ownField(req, 'action');
  const handler = ownField(REMOTE_ACTION_HANDLERS, action);
  if (!handler) {
    throw new Error(`unknown remote semantic-gate action ${jsonStringify(action)}`);
  }
  return handler(req, overrides);
}

function durabilityPreconditionResult(proofCase, persistentStorage, restartProduct, binding) {
  if (proofCase.id !== DURABILITY_CASE_ID) return null;
  if (persistentStorage === false) {
    return buildCanonicalSemanticGateCaseRecord({
      proofCase, binding, status: 'failed',
      failureKind: OLTP_SCENARIO_A_PROOF_FAILURE_KIND.PROBE_INAPPLICABLE,
      failureReasons: ['durability_requires_persistent_storage'],
    });
  }
  if (!restartProduct) {
    return buildCanonicalSemanticGateCaseRecord({
      proofCase, binding, status: 'not-executed', reason: 'caller-supplied-no-restart-capability',
    });
  }
  return null;
}

function withCaseExecutionTiming(caseRecord, startedAtMs, endedAtMs) {
  if (!isRecordObject(caseRecord) || !numberIsFinite(startedAtMs) || !numberIsFinite(endedAtMs)) {
    return caseRecord;
  }
  return objectFreeze({
    ...caseRecord,
    startedAt: dateToISOString(new DateConstructor(startedAtMs)),
    endedAt: dateToISOString(new DateConstructor(endedAtMs)),
    durationMs: Math.max(0, endedAtMs - startedAtMs),
  });
}

async function recordCaseOutcome({result, proofCase, system, outcome, evidenceDir}) {
  const evidencePath = await persistGateArtifact(
    evidenceDir, `scenario-a-${proofCase.id}-${system}.json`, outcome.evidence,
  );
  return buildCanonicalSemanticGateCaseRecord({
    proofCase, binding: result.binding, outcome, evidencePath,
    classifyFailure: classifyCaseFailure,
    ...(result.cleanupError !== undefined ? {cleanupError: result.cleanupError} : {}),
  });
}

async function recordCaseError({result, proofCase, system, error, evidenceDir}) {
  const baseErrored = buildCanonicalSemanticGateCaseRecord({
    proofCase, binding: result.binding, status: 'errored', error: errorText(error),
    failureKind: OLTP_SCENARIO_A_PROOF_FAILURE_KIND.EVIDENCE_INSUFFICIENT,
    failureReasons: ['case_errored'],
    ...(result.cleanupError !== undefined ? {cleanupError: result.cleanupError} : {}),
  });
  const evidencePath = await persistGateArtifact(
    evidenceDir, `scenario-a-${proofCase.id}-${system}.json`, baseErrored,
  );
  return evidencePath === null ?
    baseErrored : buildCanonicalSemanticGateCaseRecord({...baseErrored, proofCase, evidencePath});
}

function notifyCaseDatasetPrepared(onCaseDatasetPrepared, caseId, outcome) {
  if (typeof onCaseDatasetPrepared === 'function') {
    onCaseDatasetPrepared({caseId, resetOutcome: outcome?.resetOutcome ?? null});
  }
}

async function runRemotePgWireDurabilityCase({proofCase, system, connection, binding,
  restartProduct, sshRun, opts, loadGeneratorHost, caseControl, onCaseDatasetPrepared}) {
  const before = await runRemoteNodeJson(sshRun, opts, loadGeneratorHost, REMOTE_GATE_SCRIPT,
    {action: REMOTE_ACTION.PG_DURABILITY_BEFORE, system, connection, binding},
    {...caseControl, stage: 'durability-before'});
  notifyCaseDatasetPrepared(onCaseDatasetPrepared, proofCase.id, before);
  assertSemanticGateActive({...caseControl, stage: 'durability-restart'});
  const faultEvidence = await awaitWithGateSignal(
    () => restartProduct({
      context: {system, endpoint: connection.endpoint, connection: connection.credentials,
        binding},
    }),
    {...caseControl, stage: 'durability-restart'},
  );
  assertSemanticGateActive({...caseControl, stage: 'durability-after'});
  return runRemoteNodeJson(sshRun, opts, loadGeneratorHost, REMOTE_GATE_SCRIPT,
    {action: REMOTE_ACTION.PG_DURABILITY_AFTER, system, connection, binding, before,
      faultEvidence},
    {...caseControl, stage: 'durability-after'});
}

function attachPartialSemanticGateOnError(error, system, cases) {
  if (cases.length > 0 && error && typeof error === 'object') {
    error.semanticGate = error.semanticGate ?? summarizeCasesToGate(system, copyArray(cases));
  }
}

async function runRemotePgWireCase({proofCase, system, connection, binding, persistentStorage,
  restartProduct, evidenceDir, sshRun, opts, loadGeneratorHost, gateControl = {},
  onCaseDatasetPrepared = null}) {
  const caseControl = {...gateControl, stage: 'run-case', caseId: proofCase.id};
  assertSemanticGateActive(caseControl);
  const precondition = durabilityPreconditionResult(
    proofCase, persistentStorage, restartProduct, binding);
  if (precondition) return precondition;
  const clock = resolveGateClock(caseControl.nowFn);
  const startedAtMs = clock();
  const result = {caseId: proofCase.id, proofIds: proofCase.proofIds, binding};
  let recorded;
  try {
    let outcome;
    if (proofCase.id === DURABILITY_CASE_ID) {
      outcome = await runRemotePgWireDurabilityCase({
        proofCase, system, connection, binding, restartProduct, sshRun, opts, loadGeneratorHost,
        caseControl, onCaseDatasetPrepared,
      });
    } else {
      outcome = await runRemoteNodeJson(sshRun, opts, loadGeneratorHost, REMOTE_GATE_SCRIPT,
        {action: REMOTE_ACTION.PG_CASE, caseId: proofCase.id, system, connection, binding,
          persistentStorage},
        caseControl);
      notifyCaseDatasetPrepared(onCaseDatasetPrepared, proofCase.id, outcome);
    }
    assertSemanticGateActive({...caseControl, stage: 'after-case'});
    recorded = await recordCaseOutcome({result, proofCase, system, outcome, evidenceDir});
  } catch (error) {
    if (isGateAbortError(error, caseControl.signal)) {
      assertSemanticGateActive(caseControl);
      throw error;
    }
    assertSemanticGateActive(caseControl);
    recorded = await recordCaseError({result, proofCase, system, error, evidenceDir});
  }
  assertSemanticGateActive({...caseControl, stage: 'after-case'});
  return withCaseExecutionTiming(recorded, startedAtMs, clock());
}

function summarizeCasesToGate(system, cases) {
  const bindings = [];
  for (let index = 0; index < cases.length; index += 1) {
    const entry = cases[index];
    const encodedBinding = jsonStringify(entry.binding);
    if (!arraySome(bindings, (seen) => jsonStringify(seen) === encodedBinding)) {
      arrayPush(bindings, entry.binding);
    }
  }
  const proofs = arrayMap(arrayFilter(cases, (entry) => entry.proofRecord &&
    (entry.status === 'passed' ||
      entry.failureKind === OLTP_SCENARIO_A_PROOF_FAILURE_KIND.PRODUCT_ANOMALY)),
  (entry) => entry.proofRecord);
  const failureKinds = arrayMap(arrayFilter(cases, (entry) => entry.failureKind),
    (entry) => ({caseId: entry.caseId, kind: entry.failureKind,
      reasons: copyArray(entry.failureReasons)}));
  const gate = buildScenarioASemanticGateEvidence({systems: [system], proofs});
  const summary = gate.systems[system];
  const status = summary.failedProofIds.length > 0 ? 'failed' :
    (summary.missingProofIds.length > 0 ? 'incomplete' : 'passed');
  return objectFreeze({
    system, status, passed: summary.passedProofIds, failed: summary.failedProofIds,
    missing: summary.missingProofIds, binding: bindings.length === 1 ? bindings[0] : null,
    bindings: objectFreeze(bindings), semanticProfileId: gate.semanticProfileId,
    semanticProfileSha256: gate.semanticProfileSha256,
    semanticGateEvidenceSha256: gate.semanticGateEvidenceSha256,
    failureKinds: objectFreeze(failureKinds), cases: objectFreeze(cases),
  });
}

async function runRemotePgWireSemanticGate({system, connection, binding, evidenceDir, beforeCase,
  restartProduct, persistentStorage, sshRun, opts, loadGeneratorHost, gateControl = null,
  onCaseDatasetPrepared = null}) {
  let target = {connection, binding};
  const cases = [];
  try {
    for (let index = 0; index < OLTP_SCENARIO_A_PROOF_CASES.length; index += 1) {
      const proofCase = OLTP_SCENARIO_A_PROOF_CASES[index];
      assertSemanticGateActive({...(gateControl || {}), stage: 'before-case', caseId: proofCase.id});
      target = await advanceCaseTarget(beforeCase, proofCase.id, target, gateControl);
      assertSemanticGateActive({...(gateControl || {}), stage: 'case-start', caseId: proofCase.id});
      arrayPush(cases, await runRemotePgWireCase({
        proofCase, system, connection: target.connection, binding: target.binding,
        persistentStorage, restartProduct, evidenceDir, sshRun, opts, loadGeneratorHost,
        gateControl, onCaseDatasetPrepared,
      }));
      assertSemanticGateActive({...(gateControl || {}), stage: 'case-complete',
        caseId: proofCase.id});
    }
    return summarizeCasesToGate(system, cases);
  } catch (error) {
    attachPartialSemanticGateOnError(error, system, cases);
    throw error;
  }
}

async function executeTiDbCaseOutcome({proofCase, connection, binding, restartProduct, sshRun, opts,
  loadGeneratorHost, createMysqlConnection, rawCreateMysqlConnection, result, gateControl,
  onCaseDatasetPrepared}) {
  if (proofCase.id === DURABILITY_CASE_ID) {
    return executeTiDbDurabilitySequence({
      connection, binding, restartProduct, sshRun, opts, loadGeneratorHost,
      createMysqlConnection, rawCreateMysqlConnection, result, gateControl,
      onCaseDatasetPrepared, runRemoteNodeJson, remoteGateScript: REMOTE_GATE_SCRIPT,
      beforeAction: REMOTE_ACTION.TIDB_DURABILITY_BEFORE,
      afterAction: REMOTE_ACTION.TIDB_DURABILITY_AFTER,
      cleanupAction: REMOTE_ACTION.TIDB_DURABILITY_CLEANUP,
      assertSemanticGateActive, awaitWithGateSignal,
    });
  }
  if (loadGeneratorHost) {
    const outcome = await runRemoteNodeJson(sshRun, opts, loadGeneratorHost, REMOTE_GATE_SCRIPT,
      {action: REMOTE_ACTION.TIDB_CASE, caseId: proofCase.id, connection, binding},
      {...(gateControl || {}), stage: 'remote-case', caseId: proofCase.id});
    onCaseDatasetPrepared?.({caseId: proofCase.id});
    return outcome;
  }
  const outcome = await awaitWithGateSignal(
    () => TIDB_CASE_EXECUTORS[proofCase.id]({connection, binding, createMysqlConnection}),
    {...(gateControl || {}), stage: 'case-execute', caseId: proofCase.id},
  );
  onCaseDatasetPrepared?.({caseId: proofCase.id});
  return outcome;
}

async function runTiDbExecutedCase({proofCase, connection, binding, persistentStorage,
  restartProduct, evidenceDir, sshRun, opts, loadGeneratorHost, createMysqlConnection,
  rawCreateMysqlConnection = createMysqlConnection, gateControl = null,
  onCaseDatasetPrepared = null}) {
  const baseControl = gateControl || {};
  assertSemanticGateActive({...baseControl, stage: 'case-start', caseId: proofCase.id});
  const precondition = durabilityPreconditionResult(
    proofCase, persistentStorage, restartProduct, binding);
  if (precondition) return precondition;
  const clock = resolveGateClock(baseControl.nowFn);
  const startedAtMs = clock();
  const result = {caseId: proofCase.id, proofIds: proofCase.proofIds, binding};
  try {
    const outcome = await executeTiDbCaseOutcome({
      proofCase, connection, binding, restartProduct, sshRun, opts, loadGeneratorHost,
      createMysqlConnection, rawCreateMysqlConnection, result, gateControl, onCaseDatasetPrepared,
    });
    assertSemanticGateActive({...baseControl, stage: 'case-complete', caseId: proofCase.id});
    return withCaseExecutionTiming(await recordCaseOutcome({
      result, proofCase, system: SYSTEM.TIDB_TIKV, outcome, evidenceDir,
    }), startedAtMs, clock());
  } catch (error) {
    assertSemanticGateActive({...baseControl, stage: 'case-error', caseId: proofCase.id});
    if (isGateAbortError(error, gateControl?.signal)) throw error;
    return withCaseExecutionTiming(await recordCaseError({
      result, proofCase, system: SYSTEM.TIDB_TIKV, error, evidenceDir,
    }), startedAtMs, clock());
  }
}

async function advanceCaseTarget(beforeCase, caseId, current, gateControl = null) {
  if (!beforeCase) return current;
  const rebound = await awaitWithGateSignal(
    () => beforeCase({caseId}),
    {...(gateControl || {}), stage: 'before-case', caseId},
  );
  return rebound ? {connection: rebound.connection, binding: rebound.binding} : current;
}

function buildTiDbGateControl(input, inFlightTracker) {
  const nowFn = resolveGateClock(input.now);
  const baseGateControl = input.gateControl || {
    signal: input.signal ?? input.opts?.signal ?? null,
    deadlineAtMs: resolveGateDeadlineAtMs({
      deadlineAtMs: input.deadlineAtMs ?? input.opts?.deadlineAtMs,
      deadlineAt: input.deadlineAt ?? input.opts?.deadlineAt,
    }),
    nowFn,
    targetId: input.targetId ?? SYSTEM.TIDB_TIKV,
  };
  const trackInFlight = typeof baseGateControl.trackInFlight === 'function' ?
    (promiseOrFn) => baseGateControl.trackInFlight(inFlightTracker.trackInFlight(promiseOrFn)) :
    inFlightTracker.trackInFlight;
  const settleInFlight = async () => {
    await inFlightTracker.settleInFlight();
    if (typeof baseGateControl.settleInFlight === 'function') {
      await baseGateControl.settleInFlight();
    }
  };
  return {...baseGateControl, trackInFlight, settleInFlight};
}

function buildTiDbExecutedCaseCallArgs(input, proofCase, target, trackedCreateMysqlConnection,
  rawCreateMysqlConnection, gateControl) {
  return {
    proofCase, connection: target.connection, binding: target.binding,
    persistentStorage: Boolean(input.persistentStorage),
    restartProduct: input.restartProduct || null, evidenceDir: input.evidenceDir || null,
    sshRun: input.sshRun || null, opts: input.opts || {},
    loadGeneratorHost: input.loadGeneratorHost || null,
    createMysqlConnection: trackedCreateMysqlConnection, rawCreateMysqlConnection,
    gateControl, onCaseDatasetPrepared: input.onCaseDatasetPrepared || null,
  };
}

/**
 * Run the TiDB Scenario A semantic gate over the canonical case contracts.
 */
async function runTiDbSemanticGate(input) {
  const inFlightTracker = createInFlightTracker();
  const gateControl = buildTiDbGateControl(input, inFlightTracker);
  const rawCreateMysqlConnection = input.createMysqlConnection || null;
  const trackedCreateMysqlConnection = createTrackedMysqlConnectionFactory(
    rawCreateMysqlConnection, gateControl, {assertSemanticGateActive, awaitWithGateSignal},
  );
  let target = {connection: input.connection, binding: input.binding};
  const cases = [];
  const executedCaseIds = input.executedCaseIds || TIDB_EXECUTED_CASE_IDS;
  try {
    for (let index = 0; index < OLTP_SCENARIO_A_PROOF_CASES.length; index += 1) {
      const proofCase = OLTP_SCENARIO_A_PROOF_CASES[index];
      assertSemanticGateActive({...gateControl, stage: 'before-case', caseId: proofCase.id});
      if (!arrayIncludes(executedCaseIds, proofCase.id)) {
        arrayPush(cases, buildCanonicalSemanticGateCaseRecord({
          proofCase,
          binding: target.binding,
          status: 'not-executed',
          reason: 'not-executed-in-tidb-gate-probe',
        }));
        continue;
      }
      target = await advanceCaseTarget(input.beforeCase, proofCase.id, target, gateControl);
      assertSemanticGateActive({...gateControl, stage: 'case-start', caseId: proofCase.id});
      arrayPush(cases, await runTiDbExecutedCase(buildTiDbExecutedCaseCallArgs(
        input, proofCase, target, trackedCreateMysqlConnection, rawCreateMysqlConnection,
        gateControl,
      )));
      assertSemanticGateActive({...gateControl, stage: 'case-complete', caseId: proofCase.id});
    }
    return summarizeCasesToGate(SYSTEM.TIDB_TIKV, cases);
  } catch (error) {
    attachPartialSemanticGateOnError(error, SYSTEM.TIDB_TIKV, cases);
    throw error;
  } finally {
    await gateControl.settleInFlight();
  }
}

function indexProductsByContainer(products) {
  const byContainer = new MapConstructor();
  if (!arrayIsArray(products)) return byContainer;
  for (let index = 0; index < products.length; index += 1) {
    const product = products[index];
    mapSet(byContainer, ownField(product, 'containerId'), product);
  }
  return byContainer;
}

function isSupportedSemanticGateSystem(system) {
  return system === SYSTEM.LAGRANGE || system === SYSTEM.POSTGRESQL ||
    system === SYSTEM.TIDB_TIKV;
}

function hasOuterDatasetReset(run) {
  return typeof run.resetDataset === 'function' ||
    Boolean(run.adapter && typeof run.adapter.resetDataset === 'function');
}

function assignProvisioningResetTimings(event, provisioning) {
  if (!isRecordObject(provisioning)) return event;
  if (provisioning.resetStartedAt) event.startedAt = provisioning.resetStartedAt;
  if (provisioning.resetEndedAt) event.endedAt = provisioning.resetEndedAt;
  if (numberIsFinite(provisioning.resetDurationMs)) {
    event.durationMs = provisioning.resetDurationMs;
  }
  if (numberIsFinite(provisioning.seedLoadDurationMs)) {
    event.seedLoadDurationMs = provisioning.seedLoadDurationMs;
  }
  return event;
}

function resolveCanonicalResetProvisioning(adapter, resetOutcome) {
  if (resetOutcome !== null && resetOutcome !== undefined) {
    if (!isRecordObject(resetOutcome)) {
      throw new TypeError(
        `dataset-reset event requires a canonical provisioning object, got ${typeof resetOutcome}`,
      );
    }
    return resetOutcome;
  }
  const adapterProvisioning = ownField(adapter, 'schemaProvisioning');
  return isRecordObject(adapterProvisioning) ? adapterProvisioning : null;
}

function buildPreparedCaseDatasetResetEvent({caseId, adapter, resetOutcome, at}) {
  const provisioning = resolveCanonicalResetProvisioning(adapter, resetOutcome);
  return assignProvisioningResetTimings({
    kind: EVENT.DATASET_RESET,
    at: provisioning?.resetEndedAt ?? at(),
    caseId,
    method: datasetResetEventMethod([resetOutcome, adapter]),
  }, provisioning);
}

async function dispatchStageSemanticGate({
  run, gateArgs, gateControl, tidbJourney, journey, trackedSshRun, opts, loadGeneratorHost,
  createMysqlConnection,
}) {
  if (run.system === SYSTEM.TIDB_TIKV) {
    return tidbJourney ?
      awaitWithGateSignal(() => tidbJourney(gateArgs), gateControl) :
      runTiDbSemanticGate({
        ...gateArgs, sshRun: trackedSshRun, opts, loadGeneratorHost, createMysqlConnection,
      });
  }
  if (loadGeneratorHost) {
    return runRemotePgWireSemanticGate({
      ...gateArgs, sshRun: trackedSshRun, opts, loadGeneratorHost,
    });
  }
  return awaitWithGateSignal(() => journey(gateArgs), gateControl);
}

function firstDefined(a, b, c) {
  if (a !== undefined && a !== null) return a;
  if (b !== undefined && b !== null) return b;
  return c !== undefined && c !== null ? c : null;
}

function resolveStageExecutionControls({
  run, signal, stageSignal, opts, deadlineAtMs, stageDeadlineAtMs, deadlineAt, stageDeadlineAt,
}) {
  const effectiveSignal = firstDefined(signal, stageSignal, opts?.signal);
  const effectiveDeadlineAtMs = resolveGateDeadlineAtMs({
    deadlineAtMs: firstDefined(deadlineAtMs, stageDeadlineAtMs, opts?.deadlineAtMs),
    deadlineAt: firstDefined(deadlineAt, stageDeadlineAt, opts?.deadlineAt),
  });
  const targetId = firstDefined(run.targetId, run.system, null);
  return {effectiveSignal, effectiveDeadlineAtMs, targetId};
}

function attachStageErrorContext(error, events, current, gate) {
  if (error && typeof error === 'object') {
    error.events = copyArray(events);
    error.deployment = current;
    error.semanticGate = error.semanticGate ?? gate ?? null;
  }
}

async function performStageDatasetReset({run, current, manifest, caseId, resetControl}) {
  if (typeof run.resetDataset === 'function') {
    return {outcome: await awaitWithGateSignal(() => run.resetDataset({
      caseId, connection: connectionOf(current), binding: bindingOf(manifest, current),
    }), resetControl)};
  }
  if (run.adapter && typeof run.adapter.resetDataset === 'function') {
    return {outcome: await awaitWithGateSignal(() => run.adapter.resetDataset({caseId}),
      resetControl)};
  }
  return null;
}

function createStageProductRestarter({
  run, current, gateControl, effectiveDeadlineAtMs, effectiveSignal, now, opts, trackedSshRun,
  events, at,
}) {
  const stepOpts = () => {
    const timeoutMs = numberIsFinite(effectiveDeadlineAtMs) ?
      Math.max(1, effectiveDeadlineAtMs - now()) : undefined;
    return {
      timeoutMs,
      opts: withExplicitSignalOption({
        ...opts, ...(timeoutMs !== undefined ? {timeoutMs} : {}),
      }, effectiveSignal),
    };
  };
  return async (request = {}) => {
    assertSemanticGateActive({...gateControl, stage: 'product-restart'});
    const normalizedRequest = normalizeRestartRequest(request);
    const target = selectDurabilityFaultTarget(run.system, current, normalizedRequest);
    const beforeProduct = arrayFind(current.identity.products,
      (one) => ownField(one, 'containerId') === target.containerId) ?? null;
    const beforeStartedAt = ownField(beforeProduct, 'startedAt') ?? null;
    const restartedAt = at();
    const restartStep = stepOpts();
    await awaitWithGateSignal(
      () => trackedSshRun(
        target.host, restartStep.opts,
        `docker restart -t ${RESTART_GRACE_SECONDS} ${shellWord(target.containerId)}`,
        restartStep.timeoutMs,
      ),
      {...gateControl, stage: 'product-restart'},
    );
    const awaitReadyControl = {...gateControl, stage: 'product-restart-await-ready'};
    assertSemanticGateActive(awaitReadyControl);
    const {readiness, addressChanges} = splitRestartReadiness(await awaitWithGateSignal(
      () => current.operations.awaitReady({
        signal: effectiveSignal, deadlineAtMs: effectiveDeadlineAtMs,
      }),
      awaitReadyControl,
    ));
    const inspectControl = {...gateControl, stage: 'product-restart-inspect'};
    assertSemanticGateActive(inspectControl);
    const inspectStep = stepOpts();
    const previousByContainer = indexProductsByContainer(current.identity.products);
    current.identity.products = arrayMap(
      await awaitWithGateSignal(
        () => inspectProducts({
          sshRun: trackedSshRun, opts: inspectStep.opts, roles: current.identity.products,
        }),
        inspectControl,
      ),
      (one) => preserveReportedIdentity(one, previousByContainer),
    );
    const afterProduct = arrayFind(current.identity.products,
      (one) => ownField(one, 'containerId') === target.containerId) ?? null;
    const afterStartedAt = ownField(afterProduct, 'startedAt') ?? null;
    const faultEvidence = buildObservedFaultEvidence({
      deployment: current, target, beforeProduct, afterProduct, readiness,
    });
    arrayPush(events, {
      kind: EVENT.PRODUCT_RESTART, at: restartedAt, containerId: target.containerId,
      host: target.host, role: faultEvidence.faultTarget.role,
      ...(addressChanges === undefined ? {} : {addressChanges}),
      startedAtBefore: beforeStartedAt, startedAtAfter: afterStartedAt,
    });
    return objectFreeze({
      containerId: target.containerId, host: target.host, restartedAt, readyAt: at(),
      startedAtBefore: beforeStartedAt, startedAtAfter: afterStartedAt, readiness,
      ...faultEvidence,
    });
  };
}

function attachStageCaseTimings(gate, caseStartsById, caseEndsById, fallbackStartMs,
  fallbackEndMs) {
  if (!isRecordObject(gate) || !arrayIsArray(gate.cases)) return gate;
  const timedCases = arrayMap(gate.cases, (entry) => {
    if (!isRecordObject(entry) || ownField(entry, 'startedAt') !== undefined) return entry;
    const status = ownField(entry, 'status');
    if (status === 'not-executed' || status === 'skipped') return entry;
    const caseId = ownField(entry, 'caseId');
    const startMs = mapGet(caseStartsById, caseId) ?? fallbackStartMs;
    const endMs = mapGet(caseEndsById, caseId) ?? fallbackEndMs;
    return withCaseExecutionTiming(entry, startMs, endMs);
  });
  return objectFreeze({...gate, cases: objectFreeze(timedCases)});
}

/**
 * Create the Scenario A semantic-gate execution stage for a campaign run.
 */
function createSemanticGateStage({journey, tidbJourney = null, _redeploy, sshRun, opts,
  evidenceDirOf, loadGeneratorHost = null, createMysqlConnection = null, now = dateNow,
  signal: stageSignal = null, deadlineAtMs: stageDeadlineAtMs = undefined,
  deadlineAt: stageDeadlineAt = undefined}) {
  return async (stageRequest) => {
    const {run, manifest, deployment} = stageRequest;
    const {effectiveSignal, effectiveDeadlineAtMs, targetId} = resolveStageExecutionControls({
      run, signal: stageRequest.signal, stageSignal, opts,
      deadlineAtMs: stageRequest.deadlineAtMs, stageDeadlineAtMs,
      deadlineAt: stageRequest.deadlineAt, stageDeadlineAt,
    });
    const inFlightTracker = createInFlightTracker();
    const {trackedSshRun, settleInFlight: settleTrackedSsh} =
      createTrackedSshRun(sshRun, effectiveSignal);
    const settleStageInFlight = async () => {
      await inFlightTracker.settleInFlight();
      await settleTrackedSsh();
    };
    const gateControl = {
      signal: effectiveSignal, deadlineAtMs: effectiveDeadlineAtMs, nowFn: now, targetId,
      trackInFlight: inFlightTracker.trackInFlight, settleInFlight: settleStageInFlight,
    };
    assertSemanticGateActive({...gateControl, stage: 'start'});
    if (run?.scenario === BENCHMARK_SCENARIO.B) {
      return {gate: null, deployment, events: []};
    }
    const evidenceDir = evidenceDirOf(run);
    const at = () => dateToISOString(new DateConstructor(now()));
    if (!isSupportedSemanticGateSystem(run.system)) {
      return {
        gate: null, deployment,
        events: [{
          kind: EVENT.NOT_RUN, at: at(), missingClient: run.system,
          reason: `the chain has no semantic-gate client for ${run.system}`,
        }],
      };
    }
    const events = [];
    const current = deployment;
    const caseStartsById = new MapConstructor();
    const caseEndsById = new MapConstructor();
    let activeCaseId = null;
    let casesStarted = 0;
    let preparedCases = 0;
    const hasOuterReset = hasOuterDatasetReset(run);
    const reset = async (caseId) => {
      const resetControl = {...gateControl, stage: 'dataset-reset', caseId};
      assertSemanticGateActive(resetControl);
      const resetStartedAt = at();
      const reset = await performStageDatasetReset({
        run, current, manifest, caseId, resetControl,
      });
      if (reset === null) return;
      assertSemanticGateActive(resetControl);
      const resetEndedAt = at();
      arrayPush(events, {
        kind: EVENT.DATASET_RESET,
        at: resetEndedAt,
        startedAt: resetStartedAt,
        endedAt: resetEndedAt,
        caseId,
        method: datasetResetEventMethod([reset.outcome, run.adapter]),
      });
    };
    const onCaseDatasetPrepared = ({caseId, adapter, resetOutcome}) => {
      preparedCases += 1;
      if (!hasOuterReset && preparedCases > 1) {
        arrayPush(
          events,
          buildPreparedCaseDatasetResetEvent({
            caseId, adapter, resetOutcome, at,
          }),
        );
      }
    };
    const beforeCase = async ({caseId}) => {
      assertSemanticGateActive({...gateControl, stage: 'before-case', caseId});
      if (activeCaseId !== null) mapSet(caseEndsById, activeCaseId, now());
      casesStarted += 1;
      if (casesStarted > 1) await reset(caseId);
      activeCaseId = caseId;
      mapSet(caseStartsById, caseId, now());
      return casesStarted === 1 ?
        null : {connection: connectionOf(current), binding: bindingOf(manifest, current)};
    };
    const restartProduct = createStageProductRestarter({
      run, current, gateControl, effectiveDeadlineAtMs, effectiveSignal, now, opts,
      trackedSshRun, events, at,
    });
    const gateArgs = {
      system: run.system, connection: connectionOf(current), binding: bindingOf(manifest, current),
      evidenceDir, beforeCase, restartProduct, persistentStorage: hasPersistentStorage(current),
      signal: effectiveSignal, deadlineAtMs: effectiveDeadlineAtMs, now,
      targetId: gateControl.targetId, gateControl, trackInFlight: inFlightTracker.trackInFlight,
      settleInFlight: settleStageInFlight, onCaseDatasetPrepared,
      ...(run.executedCaseIds ? {executedCaseIds: run.executedCaseIds} : {}),
    };
    let gate = null;
    try {
      const fallbackStartMs = now();
      gate = await dispatchStageSemanticGate({
        run, gateArgs, gateControl, tidbJourney, journey, trackedSshRun, opts, loadGeneratorHost,
        createMysqlConnection,
      });
      const fallbackEndMs = now();
      if (activeCaseId !== null) mapSet(caseEndsById, activeCaseId, fallbackEndMs);
      gate = attachStageCaseTimings(
        gate, caseStartsById, caseEndsById, fallbackStartMs, fallbackEndMs,
      );
      assertSemanticGateActive({...gateControl, stage: 'complete'});
      if (run.system === SYSTEM.LAGRANGE && hasOuterReset) await reset(BEFORE_MEASUREMENT);
      return {gate, deployment: current, events};
    } catch (error) {
      attachStageErrorContext(error, events, current, gate);
      throw error;
    } finally {
      await settleStageInFlight();
    }
  };
}

export {
  TIDB_CASE_EXECUTORS,
  TIDB_EXECUTED_CASE_IDS,
  buildObservedFaultEvidence,
  splitRestartReadiness,
  createSemanticGateStage,
  executeRemoteGateAction,
  runTiDbSemanticGate,
};
