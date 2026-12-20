/**
 * The ONE call site of stream B1's canonical workload in the deployment and
 * campaign layer. B1's load-generator CLI
 *   node test/distributed/harness/run-benchmark-workload.js --manifest <json> --out <ndjson>
 * runs on the campaign's load-generator host from that host's checkout, which
 * must be at the harness commit the campaign header records. B1 loads the
 * canonical dataset through the canonical adapter, verifies it through the
 * product's public interface (product snapshot vs the generator's expected
 * snapshot, benchmark-oltp-state-reconciliation.js) and measures. This module
 * hands B1 the deployment's endpoint and credentials, returns B1's plan,
 * endpoint, dataset and harness identity as stream A composes them, and types
 * every non-success: a dispatch refusal
 * or non-execution, an endpoint B1 did not use, a plan that differs from the
 * frozen manifest, an unverified dataset (never measured as valid), and a
 * product that failed setup (`product-failure`: the record stays complete).
 *
 * The semantic gate ran before this call (comparative-benchmark-semantic-gate.js);
 * its record is placed in correctness.semanticGate.
 */
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  OLTP_DATASET_VERIFICATION_STATUS,
} from './benchmark-oltp-state-reconciliation.js';
import {BENCHMARK_RUN_STATUS} from './benchmark-scenario-a-run.js';
import {
  BENCHMARK_DISPATCH_STATUS,
  BENCHMARK_PROFILE_CLASS,
  BENCHMARK_WORKLOAD_PROFILE,
} from './benchmark-workload-dispatch.js';
import {BENCHMARK_SCENARIO} from './raw-observation-record.js';
import {TABLE_TO_DATASET_KEY} from './scenario-b-risk-oracle.js';
import {
  DateConstructor,
  arrayFilter,
  arrayIncludes,
  arrayIsArray,
  arrayJoin,
  arrayMap,
  dateNow,
  dateToISOString,
  numberIsFinite,
  numberIsInteger,
  numberIsSafeInteger,
  stringIncludes,
  stringLastIndexOf,
  stringReplace,
  stringSplit,
  stringTrim,
  toNumber,
} from './real-product-captured-intrinsics.js';
import {
  DEPLOYMENT_FAILURE,
  attachRemoteCommandAttribution,
  buildRemoteFailureDiagnostic,
  deploymentFailure,
  isDeploymentFailure,
  withExplicitSignalOption,
} from './real-product-deployment-contract.js';
import {
  retryOnSshTransportError,
  runDetachedRemoteProcess,
} from './real-product-remote-detached.js';
import {
  classifyRemoteCommandError,
  errorText,
  execWithStatus,
  shellQuote,
} from './real-product-remote-shell.js';

const LOAD_GENERATOR_CLI = 'test/distributed/harness/run-benchmark-workload.js';
// The load generator's checkout at the harness commit: a detached worktree of
// the host's checkout, under its ignored test-output, with the host's
// installed dependencies linked in.
const LOAD_GENERATOR_WORKTREE_PARENT = 'test-output/bench-worktrees';
const LOAD_GENERATOR_LINKED_DIR = 'node_modules';
const CHECKOUT_PREPARATION_TIMEOUT_MS = 10 * 60 * 1000;
const LOAD_GENERATOR_STDERR_TAIL_LINES = 80;
// The reference-client package (mysql2, the TiDB arm's driver) is installed in
// the worktree from its own lockfile with the host's npm, offline only, from the
// host's npm cache (owner decision D2): seeding that cache is provisioning
// (GCP: comparative-benchmark-provisioning.js; lab: the operator).
const REFERENCE_CLIENT_PREFIX = 'test/distributed/reference-client';
const DRIVER_INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
const DRIVER_INSTALL_OUTPUT_CHARS = 4000;
const DRIVER_INSTALL = Object.freeze({INSTALLED: 'installed', FAILED: 'failed'});
const TIDB_SYSTEM = 'tidb-tikv';
const PG_WIRE_ROLE = 'sys-postgres-wire';
const WORKTREE_CLOSURE = Object.freeze({COMPLETE: 'complete', INCOMPLETE: 'incomplete'});
const LOAD_GENERATOR_EXIT = Object.freeze({OK: 0, REFUSED: 2});
const INFRA_EXIT_CODES = Object.freeze([125, 126, 127]);
const REFUSED_RECORD_KIND = 'benchmark-dispatch-refused';
const WORKLOAD_SSH_REATTACHED_EVENT = 'workload-ssh-reattached';
const WORKLOAD_TIMEOUT_MS = 60 * 60 * 1000;
const SHA_PREFIX = /^sha256:/u;
const PRODUCT_FAILURE_STATUSES = Object.freeze([BENCHMARK_RUN_STATUS.SETUP_FAILED,
  BENCHMARK_RUN_STATUS.WARMUP_FAILED]);
const FAILURE = Object.freeze({
  DISPATCH_REFUSED: 'benchmark_dispatch_refused',
  NOT_EXECUTED: 'workload_not_executed',
  PLAN_MISMATCH: 'plan_mismatch',
  COMMIT_MISMATCH: 'load_generator_commit_mismatch',
  COMMIT_ABSENT: 'load_generator_commit_absent',
  DRIVER_MISSING: 'load_generator_driver_missing',
  EVIDENCE_MISSING: 'statement_evidence_missing',
  EVIDENCE_MISMATCH: 'statement_evidence_digest_mismatch',
  EVIDENCE_UNRETAINED: 'statement_evidence_unretained',
});
const RETAINED_FILE_ENCODING = 'retained-file';
const BASE64 = 'base64';
const SHA256 = 'sha256';
const HEX = 'hex';
const EXIT_OK = 0;
const OFFLINE_CACHE_INCOMPLETE = 'offline_cache_incomplete';
// npm's own words for a tarball the offline cache lacks (npm 10, ENOTCACHED).
const NOT_CACHED_MARK = 'failed: cache mode is \'only-if-cached\'';
const NOT_CACHED_TARBALL = /^.*request to (\S+) failed: cache mode is 'only-if-cached'.*$/u;

// The tarballs npm reported missing from the offline cache, in its order.
function notCachedTarballs(output) {
  return arrayMap(arrayFilter(stringSplit(output, '\n'),
    (line) => stringIncludes(line, NOT_CACHED_MARK)),
  (line) => stringReplace(line, NOT_CACHED_TARBALL, '$1'));
}

function bareDigest(value) {
  return stringReplace(String(value ?? ''), SHA_PREFIX, '');
}

const SCENARIO_B_RISK_DECISION_ID = 'tidb-distributed-risk-decision';
const OWNED_WORKLOAD_PROFILE_IDS = Object.freeze(
  arrayMap(
    arrayFilter(Object.values(BENCHMARK_WORKLOAD_PROFILE), (profile) => profile.ownsWorkload),
    (profile) => profile.id,
  ),
);

function isScenarioBRun(run) {
  return run?.scenario === BENCHMARK_SCENARIO.B ||
    run?.scenario === SCENARIO_B_RISK_DECISION_ID;
}

function shouldOmitWorkloadFromRequest(plan) {
  if (typeof plan?.workloadProfileId === 'string' &&
      arrayIncludes(OWNED_WORKLOAD_PROFILE_IDS, plan.workloadProfileId)) {
    return true;
  }
  return plan?.profileClass === BENCHMARK_PROFILE_CLASS.SMOKE && !plan?.workload;
}

function tidbConnectionOf(deployment, endpoint, access) {
  const tidbRoles = arrayFilter(deployment?.roles ?? [], (r) => r?.role === 'tidb');
  const sqlEndpoints = tidbRoles.length > 1 ?
    arrayMap(tidbRoles, (r) => ({host: r.host, port: endpoint.port})) : null;
  return {endpoint, databaseName: access.database, ...(sqlEndpoints ? {sqlEndpoints} : {})};
}

function resolvedListenerPort(role, fallbackPort) {
  const port = toNumber(role?.port);
  return numberIsInteger(port) && port > 0 ? port : fallbackPort;
}

function lagrangeSqlEndpointsOf(deployment, endpoint) {
  const pgWireRoles = arrayFilter(
    deployment?.roles ?? [],
    (r) => r?.role === PG_WIRE_ROLE && Boolean(r.address || r.host),
  );
  if (pgWireRoles.length <= 1) return null;
  return arrayMap(pgWireRoles, (r) => ({
    host: r.address || r.host,
    port: resolvedListenerPort(r, endpoint.port),
  }));
}

function connectionOf(run, deployment) {
  const endpoint = {host: deployment.endpoint.host, port: deployment.endpoint.port};
  const access = deployment.access?.connection;
  if (!access) {
    throw deploymentFailure(DEPLOYMENT_FAILURE.WORKLOAD_FAILED,
      `deployment of ${run.targetId} carries no client credentials`);
  }
  if (run.system === TIDB_SYSTEM) return tidbConnectionOf(deployment, endpoint, access);
  const sqlEndpoints = lagrangeSqlEndpointsOf(deployment, endpoint);
  const lagrangeNodes = isScenarioBRun(run) ?
    arrayFilter(deployment?.roles ?? [], (r) => r?.role === 'lagrange-node') : [];
  const httpEndpoints = lagrangeNodes.length > 0 ?
    arrayMap(lagrangeNodes, (r) => ({host: r.address || r.host, port: 8080})) : null;
  return {
    endpoint,
    credentials: access,
    ...(sqlEndpoints ? {sqlEndpoints} : {}),
    ...(httpEndpoints ? {httpEndpoints} : {}),
  };
}

function roleNodeIdOf(r, address, idx) {
  for (const candidate of [r?.nodeId, r?.name, r?.containerId, address]) {
    if (typeof candidate === 'string' && candidate !== '') return candidate;
  }
  return `node-${idx + 1}`;
}

function isNonEmptyText(value) {
  return typeof value === 'string' && value !== '';
}

function hasValidCursorFenceTriple(entry) {
  return numberIsSafeInteger(entry.sinceSequence) && entry.sinceSequence >= 0 &&
    numberIsSafeInteger(entry.bootIncarnation) && entry.bootIncarnation > 0 &&
    numberIsSafeInteger(entry.telemetryEpoch) && entry.telemetryEpoch > 0;
}

function compactCursorStartAfter(preWindowCursor, role, address, uniqueAddress) {
  const nodes = uniqueAddress ? preWindowCursor?.nodes : null;
  if (!arrayIsArray(nodes)) return null;
  const matches = arrayFilter(nodes, (entry) => entry?.address === address);
  if (matches.length !== 1) return null;
  const entry = matches[0];
  if (entry?.state !== 'ANSWERED' || !isNonEmptyText(entry.nodeId)) return null;
  if (isNonEmptyText(role?.nodeId) && role.nodeId !== entry.nodeId) return null;
  if (!hasValidCursorFenceTriple(entry)) return null;
  return {
    nodeId: entry.nodeId, address, sinceSequence: entry.sinceSequence,
    bootIncarnation: entry.bootIncarnation, telemetryEpoch: entry.telemetryEpoch,
  };
}

function buildTelemetryNodeEntry(role, idx, address, startAfter) {
  if (startAfter) return {nodeId: startAfter.nodeId, address, startAfter};
  const hasExplicitId = isNonEmptyText(role?.nodeId);
  return {
    nodeId: roleNodeIdOf(role, address, idx), address,
    ...(!hasExplicitId ? {syntheticNodeId: true} : {}),
  };
}

function appendRoleTelemetryNode(
  r,
  idx,
  telemetryNodes,
  telemetryNodeAddresses,
  preWindowCursor,
  uniqueAddress,
) {
  const address = r?.address ?? r?.host ?? '';
  if (!isNonEmptyText(address)) return;
  const startAfter = compactCursorStartAfter(preWindowCursor, r, address, uniqueAddress);
  telemetryNodes.push(buildTelemetryNodeEntry(r, idx, address, startAfter));
  if (!arrayIncludes(telemetryNodeAddresses, address)) {
    telemetryNodeAddresses.push(address);
  }
}

function telemetryNodesOf(run, manifest, deployment, setupFailure, preWindowCursor = null) {
  const collectTelemetry =
    manifest?.plan?.profileClass === BENCHMARK_PROFILE_CLASS.RESEARCH ||
    isScenarioBRun(run);
  if (setupFailure || !collectTelemetry) {
    return {telemetryNodes: [], telemetryNodeAddresses: []};
  }
  const roles = arrayFilter(deployment?.roles ?? [], (r) => r?.role === 'lagrange-node');
  const telemetryNodes = [];
  const telemetryNodeAddresses = [];
  roles.forEach((r, idx) => {
    const address = r?.address ?? r?.host ?? '';
    const uniqueAddress = arrayFilter(
      roles, (cand) => (cand?.address ?? cand?.host ?? '') === address,
    ).length === 1;
    appendRoleTelemetryNode(
      r, idx, telemetryNodes, telemetryNodeAddresses, preWindowCursor, uniqueAddress,
    );
  });
  return {telemetryNodes, telemetryNodeAddresses};
}

function resolveRetainedDeploymentContext(run, groupState = null, explicitRetained = null) {
  if (explicitRetained !== null && explicitRetained !== undefined) return explicitRetained;
  if (!isScenarioBRun(run)) return null;
  if (!run.deploymentGroup && run.freshDeployment !== false) return null;
  const enabled = run.freshDeployment === false;
  return {
    enabled,
    trialIndex: Number.isInteger(run.trialIndex) ? run.trialIndex : 1,
    expectedServiceManifest: enabled ? (groupState?.scenarioBServiceManifest ?? null) : null,
  };
}

function buildWorkloadRequestPlan(run, manifest, retainedDeployment) {
  const effectiveWorkload = run.workload ?? manifest.plan.workload;
  return {
    offeredRatePerSec: run.offeredRatePerSec, repetition: run.repetition,
    orderIndex: run.orderIndex,
    ...(run.runId ? {runId: run.runId} : {}),
    ...(Number.isInteger(run.trialIndex) ? {trialIndex: run.trialIndex} : {}),
    sweepPlanSha256: manifest.plan.sweepPlanDigest ?
      bareDigest(manifest.plan.sweepPlanDigest) : null,
    // Profiles whose workloadProfileId owns its workload omit workload here;
    // capacity, research and non-owning profiles take the run's or manifest's.
    ...(shouldOmitWorkloadFromRequest(manifest.plan) ? {} : {workload: effectiveWorkload}),
    ...(retainedDeployment ? {retainedDeployment} : {}),
  };
}

/**
 * The B1 request for one manifest run against one deployment. A run whose
 * deployment never became ready carries the deployer's setup failure and no
 * connection: B1 records it unopened.
 */
function workloadRequestOf({
  run, manifest, deployment, preWindowCursor = null, evidenceDir, setupFailure = null,
  retainedDeployment = null,
}) {
  const {telemetryNodes, telemetryNodeAddresses} = telemetryNodesOf(
    run, manifest, deployment, setupFailure, preWindowCursor,
  );
  return {
    targetId: run.targetId, system: run.system, scenario: run.scenario,
    subkind: run.workloadSubkind,
    ...(setupFailure ? {setupFailure} : {connection: connectionOf(run, deployment)}),
    ...(telemetryNodes.length > 0 ? {telemetryNodes, telemetryNodeAddresses} : {}),
    ...(retainedDeployment ? {retainedDeployment} : {}),
    plan: buildWorkloadRequestPlan(run, manifest, retainedDeployment),
    evidenceDir,
  };
}

function resolveRunTarget(request, runOrOpts) {
  if (runOrOpts?.runId) return runOrOpts;
  if (runOrOpts?.targetId) return runOrOpts;
  return request?.run || request || {};
}

function extractCallerOptions(runOrOpts, perRunOpts) {
  if (runOrOpts?.runId || runOrOpts?.targetId) {
    return perRunOpts || {};
  }
  return runOrOpts || {};
}

function resolveRunTimeoutMs(deadlineAtMs, clock, workloadTimeoutMs = WORKLOAD_TIMEOUT_MS) {
  if (!numberIsFinite(deadlineAtMs)) return workloadTimeoutMs;
  const remaining = deadlineAtMs - clock();
  return Math.max(1, Math.min(workloadTimeoutMs, remaining));
}

function resolveSettleFunction(callOpts, defaultSettle, opts) {
  if (typeof callOpts?.settleInFlight === 'function') return callOpts.settleInFlight;
  if (typeof defaultSettle === 'function') return defaultSettle;
  if (typeof opts?.settleInFlight === 'function') return opts.settleInFlight;
  return null;
}

async function assertCheckoutAtHarnessCommit({sshRun, host, cd, effectiveOpts, timeoutMs,
  harnessCommit}) {
  const commit = stringTrim(String(await sshRun(host.ip, effectiveOpts,
    `${cd} && git rev-parse HEAD`, timeoutMs)));
  if (commit !== harnessCommit) {
    throw deploymentFailure(FAILURE.COMMIT_MISMATCH, `load generator ${host.ip} checkout ` +
      `is at ${commit}, the campaign records ${harnessCommit}`, {commit, harnessCommit});
  }
}

async function stageLoadGeneratorRequest({sshRun, host, cd, effectiveOpts, timeoutMs,
  dir, request}) {
  const encoded = Buffer.from(JSON.stringify(request), 'utf8').toString('base64');
  const target = `${dir}/request.json`;
  const tmpTarget = `${dir}/request.json.tmp`;
  await sshRun(host.ip, effectiveOpts, `${cd} && mkdir -p ${shellQuote(dir)} && printf %s ` +
    `${shellQuote(encoded)} | base64 -d > ${shellQuote(tmpTarget)} && ` +
    `mv -f ${shellQuote(tmpTarget)} ${shellQuote(target)}`, timeoutMs);
}

async function runLoadGeneratorCliProcess({sshRun, host, cd, effectiveOpts, timeoutMs,
  deadlineAtMs, signal, dir, clock, detachedOpts}) {
  const detached = await runDetachedRemoteProcess({
    sshRun, host, effectiveOpts, dir, cliPath: LOAD_GENERATOR_CLI,
    args: ['--manifest', `${dir}/request.json`, '--out', `${dir}/records.ndjson`],
    timeoutMs, deadlineAtMs, signal, now: clock, ...detachedOpts,
  });
  const retryOpts = {signal, deadlineAtMs: detached.deadlineAtMs, host, now: clock,
    maxDisconnectWindowMs: detachedOpts.maxDisconnectWindowMs, sleep: detachedOpts.sleep,
    reconnectStats: detached.reconnectStats};
  const readRemote = (cmd) => retryOnSshTransportError(({controlTimeoutMs}) =>
    sshRun(host.ip, {...effectiveOpts, timeoutMs: controlTimeoutMs}, cmd, controlTimeoutMs),
  retryOpts);
  if (!arrayIncludes(Object.values(LOAD_GENERATOR_EXIT), detached.exitCode)) {
    const stderr = String(await readRemote(
      `${cd} && tail -n ${LOAD_GENERATOR_STDERR_TAIL_LINES} ${shellQuote(`${dir}/stderr.log`)}`));
    const infra = arrayIncludes(INFRA_EXIT_CODES, detached.exitCode);
    const failure = deploymentFailure(DEPLOYMENT_FAILURE.WORKLOAD_FAILED,
      `load generator exited ${detached.exitCode}`,
      {exitCode: detached.exitCode, stdout: '', stderr, lastStatus: detached.lastStatus,
        pgid: detached.pgid, reconnectStats: detached.reconnectStats,
        ...(infra ? {observerInfrastructure: true} : {})});
    failure.exitCode = detached.exitCode;
    if (infra) failure.observerInfrastructure = true;
    throw failure;
  }
  const rawRecord = String(await readRemote(
    `${cd} && tail -n 1 ${shellQuote(`${dir}/records.ndjson`)}`));
  return {record: JSON.parse(rawRecord), detached, retryOpts};
}

function retainedEvidenceRequests(record) {
  const {warmup, requests} = record.observations ?? {};
  const seen = new Set();
  const retained = [];
  for (const request of [...(warmup?.records ?? []), ...(requests ?? [])]) {
    if (request?.responseEvidence?.encoding !== RETAINED_FILE_ENCODING) continue;
    if (seen.has(request)) continue;
    seen.add(request);
    retained.push(request);
  }
  return retained;
}

// The retained statement file of one request, read from the load generator,
// verified against the digest and size the load generator recorded, and kept
// in the campaign evidence beside the raw record. A missing or different file
// is a typed evidence failure; the request's statements are never lost silently.
async function fetchRetainedEvidence({sshRun, host, cd, effectiveOpts, timeoutMs, request,
  retryOpts}) {
  const evidence = request.responseEvidence;
  const effectiveRetry = retryOpts || {signal: effectiveOpts?.signal ?? null, timeoutMs, host};
  const result = await retryOnSshTransportError(
    ({controlTimeoutMs}) => execWithStatus(sshRun, host.ip, effectiveOpts,
      `${cd} && base64 -w0 ${shellQuote(evidence.path)}`, controlTimeoutMs),
    effectiveRetry,
  );
  if (result.exitCode !== EXIT_OK) {
    throw deploymentFailure(FAILURE.EVIDENCE_MISSING,
      `statement evidence ${evidence.path} of ${request.opId} is not on ${host.ip}`,
      {path: evidence.path, opId: request.opId, exitCode: result.exitCode});
  }
  const payload = Buffer.from(stringTrim(result.stdout), BASE64);
  const digest = createHash(SHA256).update(payload).digest(HEX);
  if (digest !== evidence.sha256 || payload.length !== evidence.bytes) {
    throw deploymentFailure(FAILURE.EVIDENCE_MISMATCH,
      `statement evidence ${evidence.path} of ${request.opId} differs from its recorded digest`,
      {path: evidence.path, opId: request.opId, expected: evidence.sha256, observed: digest});
  }
  return payload;
}

async function bringEvidenceIntoCampaign({record, runId, campaignEvidenceDir, fetchContext}) {
  const requests = retainedEvidenceRequests(record);
  if (requests.length === 0) return;
  if (typeof campaignEvidenceDir !== 'string' || campaignEvidenceDir === '') {
    throw deploymentFailure(FAILURE.EVIDENCE_UNRETAINED,
      `${requests.length} requests retain statement files and no campaign evidence ` +
      'directory takes custody of them', {runId});
  }
  const directory = path.join(campaignEvidenceDir, runId);
  fs.mkdirSync(directory, {recursive: true});
  for (const request of requests) {
    const payload = await fetchRetainedEvidence({...fetchContext, request});
    const relative = path.join(runId, `${request.responseEvidence.sha256}.json`);
    fs.writeFileSync(path.join(campaignEvidenceDir, relative), payload);
    request.responseEvidence = {...request.responseEvidence,
      custody: {path: relative, sha256: request.responseEvidence.sha256,
        bytes: payload.length}};
  }
}

function resolveDetachedCallOptions(defaults, callOpts) {
  return {
    pollIntervalMs: callOpts.pollIntervalMs ?? defaults.pollIntervalMs,
    maxDisconnectWindowMs: callOpts.maxDisconnectWindowMs ?? defaults.maxDisconnectWindowMs,
    sleep: callOpts.sleep ?? defaults.sleep,
  };
}

function emitReattachedEventIfNeeded({onEvent, host, run, detached, clock}) {
  const stats = detached.reconnectStats;
  if (typeof onEvent !== 'function' || !stats || stats.disconnectCount <= 0) return;
  onEvent({
    kind: WORKLOAD_SSH_REATTACHED_EVENT, host: host.ip, runId: run.runId ?? null,
    pgid: detached.pgid, disconnectCount: stats.disconnectCount,
    reconnectCount: stats.reconnectCount, totalDisconnectMs: stats.totalDisconnectMs,
    observedAt: dateToISOString(new DateConstructor(clock())),
  });
}

/**
 * Run B1's load-generator CLI on the load-generator host, from its checkout,
 * after proving that checkout is at the harness commit.
 */
function createRemoteWorkloadRunner(config) {
  const {sshRun, opts, host, harnessCommit, campaignId} = config;
  const campaignEvidenceDir = config.campaignEvidenceDir ?? null;
  const clock = typeof config.now === 'function' ? config.now : dateNow;
  const settleInFlight = config.settleInFlight ?? null;
  const workloadTimeoutMs = config.workloadTimeoutMs ?? WORKLOAD_TIMEOUT_MS;
  const runnerOnEvent = typeof config.onEvent === 'function' ? config.onEvent : null;
  const detachedDefaults = {pollIntervalMs: config.pollIntervalMs,
    maxDisconnectWindowMs: config.maxDisconnectWindowMs, sleep: config.sleep};
  const cd = `cd ${shellQuote(host.repoPath)}`;
  return async (request, runOrOpts = {}, perRunOpts = {}) => {
    const run = resolveRunTarget(request, runOrOpts);
    const callOpts = extractCallerOptions(runOrOpts, perRunOpts);
    const signal = callOpts.signal ?? runOrOpts?.signal ?? null;
    const deadlineAtMs = callOpts.deadlineAtMs ?? runOrOpts?.deadlineAtMs ?? null;
    const settle = resolveSettleFunction(callOpts, settleInFlight, opts);
    const effectiveOpts = withExplicitSignalOption(opts, signal);
    const timeoutMs = resolveRunTimeoutMs(deadlineAtMs, clock, workloadTimeoutMs);
    const detachedOpts = resolveDetachedCallOptions(detachedDefaults, callOpts);
    const onEvent = typeof callOpts.onEvent === 'function' ? callOpts.onEvent : runnerOnEvent;
    try {
      if (request.system === TIDB_SYSTEM) refuseWithoutDrivers(host);
      await assertCheckoutAtHarnessCommit({sshRun, host, cd, effectiveOpts, timeoutMs,
        harnessCommit});
      const dir = `test-output/bench/${campaignId}/${run.runId}`;
      await stageLoadGeneratorRequest({sshRun, host, cd, effectiveOpts, timeoutMs, dir, request});
      const {record, detached, retryOpts} = await runLoadGeneratorCliProcess({
        sshRun, host, cd, effectiveOpts, timeoutMs, deadlineAtMs, signal, dir, clock, detachedOpts,
      });
      await bringEvidenceIntoCampaign({record, runId: run.runId, campaignEvidenceDir,
        fetchContext: {sshRun, host, cd, effectiveOpts, timeoutMs, retryOpts}});
      emitReattachedEventIfNeeded({onEvent, host, run, detached, clock});
      return record;
    } finally {
      if (settle) await settle();
    }
  };
}

/**
 * The load generator's checkout at the harness commit. A lab host's shared
 * checkout stays at whatever commit it was provisioned with (and may carry
 * local edits); it is never moved. The CLI runs from a throwaway detached
 * worktree of it at the harness commit, which the checkout must already hold:
 * an absent commit refuses the campaign (load_generator_commit_absent) before
 * any worktree exists, and nothing is fetched from any remote. The host's
 * installed dependencies are linked in; `release` removes it and
 * answers the closure: {status: 'complete'} or {status: 'incomplete', error}
 * (a removal failure is recorded, never swallowed). A failed preparation
 * leaves with its cause and the closure of the removal it attempted
 * (error.loadGeneratorWorktree). A worktree not at the harness commit refuses
 * the campaign.
 * @return {Promise<{host: Object, release: Function}>} host with repoPath at
 *   the worktree
 */
async function prepareLoadGeneratorCheckout({sshRun, opts, host, harnessCommit, campaignId}) {
  const repo = host.repoPath;
  const worktree = `${repo}/${LOAD_GENERATOR_WORKTREE_PARENT}/${campaignId}`;
  const release = async () => {
    try {
      await sshRun(host.ip, opts, `cd ${shellQuote(repo)} && ` +
        `git worktree remove --force ${shellQuote(worktree)} && git worktree prune`);
      return {status: WORKTREE_CLOSURE.COMPLETE, error: null};
    } catch (error) {
      return {status: WORKTREE_CLOSURE.INCOMPLETE, error: errorText(error)};
    }
  };
  await requireHarnessCommit({sshRun, opts, host, harnessCommit});
  let head;
  try {
    head = stringTrim(String(await sshRun(host.ip, opts, [
      `cd ${shellQuote(repo)}`,
      `git worktree add --detach --quiet ${shellQuote(worktree)} ${shellQuote(harnessCommit)}`,
      `ln -s ${shellQuote(`${repo}/${LOAD_GENERATOR_LINKED_DIR}`)} ` +
        shellQuote(`${worktree}/${LOAD_GENERATOR_LINKED_DIR}`),
      `git -C ${shellQuote(worktree)} rev-parse HEAD`,
    ].join(' && '), CHECKOUT_PREPARATION_TIMEOUT_MS)));
  } catch (error) {
    throw Object.assign(error, {loadGeneratorWorktree: await release()});
  }
  if (head !== harnessCommit) {
    throw Object.assign(deploymentFailure(FAILURE.COMMIT_MISMATCH, `load generator ${host.ip} ` +
      `worktree is at ${head}, the campaign records ${harnessCommit}`,
    {commit: head, harnessCommit}), {loadGeneratorWorktree: await release()});
  }
  const driverInstall = await installReferenceClient({sshRun, opts, host, worktree});
  return {host: {...host, repoPath: worktree, driverInstall}, release};
}

// The harness commit must already be in the load generator's checkout; its
// absence is a typed refusal naming what is missing, never a fetch.
async function requireHarnessCommit({sshRun, opts, host, harnessCommit}) {
  const probe = await execWithStatus(sshRun, host.ip, opts, `cd ${shellQuote(host.repoPath)} && ` +
    `git cat-file -e ${shellQuote(`${harnessCommit}^{commit}`)} 2>&1`);
  if (probe.exitCode === 0) return;
  throw deploymentFailure(FAILURE.COMMIT_ABSENT, `load generator ${host.ip} checkout ` +
    `${host.repoPath} does not hold the harness commit ${harnessCommit}; place it there ` +
    'before the campaign (it is never fetched)', {repoPath: host.repoPath, harnessCommit,
    exitCode: probe.exitCode, output: probe.stdout});
}

// The host's npm sits beside the node the lab recorded for it.
function npmPathPrefix(nodePath) {
  const at = stringLastIndexOf(String(nodePath), '/');
  return at > 0 ? `PATH=${shellQuote(String(nodePath).slice(0, at))}:"$PATH" ` : '';
}

async function installReferenceClient({sshRun, opts, host, worktree}) {
  const result = await execWithStatus(sshRun, host.ip, opts, `cd ${shellQuote(worktree)} && ` +
    `${npmPathPrefix(host.nodePath)}npm ci --offline --prefix ${REFERENCE_CLIENT_PREFIX} ` +
    '--ignore-scripts 2>&1', DRIVER_INSTALL_TIMEOUT_MS);
  const full = String(result.stdout ?? '');
  const output = full.slice(-DRIVER_INSTALL_OUTPUT_CHARS);
  return {status: result.exitCode === 0 ? DRIVER_INSTALL.INSTALLED : DRIVER_INSTALL.FAILED,
    exitCode: result.exitCode, output,
    missing: notCachedTarballs(full)};
}

// The TiDB arm needs the reference-client drivers the worktree installed: a
// failed install or none recorded refuses it, fail-closed.
function refuseWithoutDrivers(host) {
  const install = host.driverInstall;
  if (install?.status === DRIVER_INSTALL.INSTALLED) return;
  if (!install) {
    throw deploymentFailure(FAILURE.DRIVER_MISSING, `load generator ${host.ip} has no ` +
      'record of installing the reference-client drivers', {reason: 'install_not_recorded'});
  }
  if (install.missing.length > 0) {
    throw deploymentFailure(FAILURE.DRIVER_MISSING, `load generator ${host.ip} offline npm ` +
      `cache lacks ${arrayJoin(install.missing, ', ')}; seed the cache before the campaign`,
    {reason: OFFLINE_CACHE_INCOMPLETE, missing: install.missing, output: install.output});
  }
  throw deploymentFailure(FAILURE.DRIVER_MISSING, `load generator ${host.ip} could not ` +
    `install the reference-client drivers (npm ci exit ${install.exitCode})`,
  {reason: 'install_failed', output: install.output});
}

function planFailure(manifest, b1Plan) {
  if (!b1Plan) return 'the workload returned no plan identity';
  if (bareDigest(b1Plan.datasetDigest) !== bareDigest(manifest.plan.datasetDigest)) {
    return `dataset digest ${b1Plan.datasetDigest} != manifest ${manifest.plan.datasetDigest}`;
  }
  if (b1Plan.profileClass !== manifest.plan.profileClass) {
    return `profile class ${b1Plan.profileClass} != manifest ${manifest.plan.profileClass}`;
  }
  return null;
}

// The endpoint B1 used must be the deployment's; an unopened run used none.
function endpointProblem(record, deployment, unopened) {
  const used = record.deployment.endpoint;
  if (unopened) return used === null ? null : {used};
  return used && used.host === deployment.endpoint.host &&
    Number(used.port) === Number(deployment.endpoint.port) ? null : {used};
}

// What B1's answer means for the run, checked in order: the endpoint, a
// product failure B1 observed, the plan, the dataset, the watchdog.
function outcomeOf(record, manifest, deployment, unopened) {
  const dataset = record.deployment.dataset;
  const endpoint = endpointProblem(record, deployment, unopened);
  if (endpoint) {
    return {dataset, failure: {code: DEPLOYMENT_FAILURE.ENDPOINT_UNBOUND,
      message: 'the workload did not use the deployment endpoint', diagnostic: endpoint}};
  }
  const runStatus = record.observations.runStatus;
  if (arrayIncludes(PRODUCT_FAILURE_STATUSES, runStatus)) {
    return {dataset, productFailure: {runStatus, setup: record.observations.setup}};
  }
  return {dataset, failure: measuredFailure(record, manifest, runStatus)};
}

function measuredFailure(record, manifest, runStatus) {
  const planProblem = planFailure(manifest, record.plan);
  if (planProblem) return {code: FAILURE.PLAN_MISMATCH, message: planProblem};
  const verification = record.deployment.dataset.verification;
  if (verification.status !== OLTP_DATASET_VERIFICATION_STATUS.VERIFIED) {
    return {code: DEPLOYMENT_FAILURE.DATASET_UNVERIFIED,
      message: `loaded dataset ${verification.status}`, diagnostic: verification};
  }
  if (runStatus === BENCHMARK_RUN_STATUS.WATCHDOG_STOPPED) {
    return {code: DEPLOYMENT_FAILURE.WATCHDOG_STOPPED,
      message: 'the workload watchdog stopped issuing'};
  }
  return null;
}

function productHostsOf(deployment) {
  return [...new Set(arrayMap(deployment.roles, (role) => role.host))];
}

async function workloadRecord(runWorkload, request, run, callOpts = {}) {
  try {
    return await runWorkload(request, run, callOpts);
  } catch (error) {
    if (isDeploymentFailure(error)) throw error;
    const classified = classifyRemoteCommandError(error);
    const code = classified.aborted || callOpts?.signal?.aborted ?
      DEPLOYMENT_FAILURE.WATCHDOG_STOPPED :
      DEPLOYMENT_FAILURE.WORKLOAD_FAILED;
    const failure = deploymentFailure(code,
      `canonical workload failed: ${classified.message}`,
      buildRemoteFailureDiagnostic(classified));
    throw attachRemoteCommandAttribution(failure, classified, error);
  }
}

// B1's record from the load generator; refusals and non-executions are typed.
async function executedRecord(runWorkload, request, run, callOpts = {}) {
  const record = await workloadRecord(runWorkload, request, run, callOpts);
  if (record.recordKind === REFUSED_RECORD_KIND) {
    throw deploymentFailure(FAILURE.DISPATCH_REFUSED, record.reason, record.dispatch);
  }
  if (record.dispatch.status !== BENCHMARK_DISPATCH_STATUS.EXECUTED) {
    throw deploymentFailure(FAILURE.NOT_EXECUTED, 'workload dispatch ' +
      `${record.dispatch.status}: ${record.dispatch.reason}`, record.dispatch);
  }
  return record;
}

function shouldObservePlacement(deployment, outcome, unopened) {
  if (unopened) return false;
  if (outcome?.productFailure || outcome?.failure) return false;
  return typeof deployment?.operations?.observePlacement === 'function';
}

const ATTRIBUTION_FLAG_KEYS = Object.freeze([
  'deadlineExpired',
  'timedOut',
  'transportError',
  'observerInfrastructure',
]);

function assignErrorFlagFields(target, error, classified, signal) {
  const errObj = error ?? {};
  target.aborted = Boolean(errObj.aborted || classified.aborted || signal?.aborted);
  for (const key of ATTRIBUTION_FLAG_KEYS) {
    target[key] = Boolean(errObj[key] || classified[key]);
  }
}

function assignErrorProcessFields(target, error, classified) {
  if (classified.exitCode !== null) target.exitCode = classified.exitCode;
  if (classified.signal !== null) target.signal = classified.signal;
  if (classified.killed) target.killed = true;
  target.lastObservation = error?.lastObservation ?? null;
}

function assignErrorAttribution(target, error, signal) {
  const classified = classifyRemoteCommandError(error);
  assignErrorFlagFields(target, error, classified, signal);
  assignErrorProcessFields(target, error, classified);
}

function recordPlacementFailure(outcome, error, signal) {
  const failure = outcome.failure || {
    code: isDeploymentFailure(error) ? error.code : DEPLOYMENT_FAILURE.WORKLOAD_FAILED,
    message: `placement after the window: ${errorText(error)}`,
    diagnostic: error?.diagnostic ?? null,
  };
  assignErrorAttribution(failure, error, signal);
  outcome.failure = failure;
}

// Placement after the window, from the deployer's own observation; an unopened
// or already-failed run (no window, or setup/workload failed) observes none.
async function placementAfterWindow(deployment, outcome,
  {signal = null, deadlineAtMs = null, unopened = false, requiredTables = null} = {}) {
  if (!shouldObservePlacement(deployment, outcome, unopened)) {
    return null;
  }
  try {
    return await deployment.operations.observePlacement({
      signal,
      deadlineAtMs,
      ...(requiredTables ? {requiredTables} : {}),
    });
  } catch (error) {
    recordPlacementFailure(outcome, error, signal);
    return null;
  }
}

// The load generator as recorded: the host's facts and what B1 reported of
// the process that ran the workload.
async function recordedLoadGenerator({describeLoadGenerator, clientHost, productHosts,
  generator}) {
  return {...await describeLoadGenerator(), host: clientHost, productHosts,
    notProductHost: !arrayIncludes(productHosts, clientHost), nodeVersion: generator.nodeVersion,
    driverVersions: generator.nativeClients, checkout: generator.checkout,
    reportedHostname: generator.hostname};
}

function optionalRecordProvenanceFields(record) {
  return {
    ...(record.windowAlignedTelemetry ?
      {windowAlignedTelemetry: record.windowAlignedTelemetry} : {}),
    ...(record.measurementProvenance ?
      {measurementProvenance: record.measurementProvenance} : {}),
  };
}

function buildWorkloadCallOptions({signal, deadlineAtMs, onEvent, detachedDefaults, callParams}) {
  const detachedOpts = resolveDetachedCallOptions(detachedDefaults, callParams);
  return {
    signal, deadlineAtMs, onEvent,
    ...(detachedOpts.pollIntervalMs !== undefined ?
      {pollIntervalMs: detachedOpts.pollIntervalMs} : {}),
    ...(detachedOpts.maxDisconnectWindowMs !== undefined ?
      {maxDisconnectWindowMs: detachedOpts.maxDisconnectWindowMs} : {}),
    ...(detachedOpts.sleep !== undefined ? {sleep: detachedOpts.sleep} : {}),
  };
}

function normalizeExecuteParams(params) {
  return {
    run: params.run, manifest: params.manifest, deployment: params.deployment,
    semanticGate: params.semanticGate ?? null, setupFailure: params.setupFailure ?? null,
    preWindowCursor: params.preWindowCursor ?? null,
    groupState: params.groupState ?? null, retainedDeployment: params.retainedDeployment ?? null,
    signal: params.signal ?? null, deadlineAtMs: params.deadlineAtMs ?? null,
  };
}

/**
 * @param {{runWorkload: Function, describeLoadGenerator: Function,
 *   clientHost: string, colocationAllowed?: boolean, evidenceDirOf?: Function,
 *   pollIntervalMs?: number, maxDisconnectWindowMs?: number, sleep?: Function}} input
 * @return {Function} executeWorkloadRun({run, manifest, deployment,
 *   semanticGate, setupFailure?}): setupFailure runs the deployment unopened
 */
function createWorkloadRunExecutor(input) {
  const {runWorkload, describeLoadGenerator, clientHost} = input;
  const colocationAllowed = input.colocationAllowed ?? false;
  const evidenceDirOf = input.evidenceDirOf ?? ((run) => `test-output/bench/${run.runId}`);
  const detachedDefaults = {pollIntervalMs: input.pollIntervalMs,
    maxDisconnectWindowMs: input.maxDisconnectWindowMs, sleep: input.sleep};
  return async (params) => {
    const {
      run, manifest, deployment, semanticGate, setupFailure, preWindowCursor, groupState,
      retainedDeployment, signal, deadlineAtMs,
    } = normalizeExecuteParams(params);
    const productHosts = productHostsOf(deployment);
    if (!colocationAllowed && arrayIncludes(productHosts, clientHost)) {
      throw deploymentFailure(DEPLOYMENT_FAILURE.LOAD_GENERATOR_COLOCATED,
        `load generator ${clientHost} is a product host of ${run.targetId}`, {productHosts});
    }
    const unopened = setupFailure !== null;
    const resolvedRetained = resolveRetainedDeploymentContext(run, groupState, retainedDeployment);
    const events = [];
    const callOpts = buildWorkloadCallOptions({
      signal, deadlineAtMs, onEvent: (event) => events.push(event),
      detachedDefaults, callParams: params,
    });
    const record = await executedRecord(runWorkload, workloadRequestOf({run, manifest,
      deployment, preWindowCursor, evidenceDir: evidenceDirOf(run), setupFailure,
      retainedDeployment: resolvedRetained}), run, callOpts);
    const outcome = outcomeOf(record, manifest, deployment, unopened);
    const requiredTables = isScenarioBRun(run) ?
      arrayMap(TABLE_TO_DATASET_KEY, ([tableName]) => tableName) : null;
    const placement = await placementAfterWindow(deployment, outcome,
      {signal, deadlineAtMs, unopened, requiredTables});
    return {
      observations: record.observations,
      correctness: {...record.correctness, semanticGate},
      plan: record.plan,
      endpoint: record.deployment.endpoint,
      harness: record.identity.harness,
      dataset: outcome.dataset,
      placement,
      loadGenerator: await recordedLoadGenerator({describeLoadGenerator, clientHost,
        productHosts, generator: record.loadGenerator}),
      ...optionalRecordProvenanceFields(record),
      cleanup: record.cleanup,
      events,
      failure: outcome.failure ?? null,
      productFailure: outcome.productFailure ?? null,
    };
  };
}

export {
  DRIVER_INSTALL,
  REFERENCE_CLIENT_PREFIX,
  createRemoteWorkloadRunner,
  createWorkloadRunExecutor,
  installReferenceClient,
  npmPathPrefix,
  prepareLoadGeneratorCheckout,
};
