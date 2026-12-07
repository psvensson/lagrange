/**
 * TiDB + TiKV arm of the comparative benchmark on remote hosts: one PD, one
 * TiKV store per data host (three failure domains), one TiDB SQL server and
 * the pinned mysql readiness client the TiDB lifecycle owner reads with. The
 * readiness client is a lifecycle tool, never part of the measured topology:
 * it runs on the TiDB SQL host (never the load generator), is recorded as the
 * role `tidb-readiness-client`, and is stopped before measurement; a later
 * observation (stores, placement) starts it, reads, and stops it again.
 *
 * Readiness and placement are the existing owners', over ssh through the
 * remote docker provider: waitForTiDbReferenceSqlReady with the N-Up-stores
 * readiness SQL (tidb-reference-lifecycle.js) and, once the canonical tables
 * exist, waitForPhysicalTablePlacement (tidb-reference-physical-placement-
 * proof.js). Versions are TiDB's own report: tidb_version() and
 * INFORMATION_SCHEMA.CLUSTER_INFO per instance.
 */
import {
  TIDB_REFERENCE_DEFAULTS,
  buildTiDbReferenceReadinessSql,
  waitForTiDbReferenceSqlReady,
} from './tidb-reference-lifecycle.js';
import {
  buildTiDbPhysicalMysqlCommand,
  waitForPhysicalTablePlacement,
} from './tidb-reference-physical-placement-proof.js';
import {
  DateConstructor,
  arrayEvery,
  arrayFilter,
  arrayFind,
  arrayMap,
  dateNow,
  dateToISOString,
  numberIsFinite,
  objectHasOwn,
  stringSplit,
  stringToLowerCase,
  stringTrim,
} from './real-product-captured-intrinsics.js';
import {
  DEFAULT_POST_FAILURE_DIAGNOSTIC_DEADLINE_MS,
  DEFAULT_TIDB_OBSERVE_ROLES_DEADLINE_MS,
  DEFAULT_TIDB_PLACEMENT_DEADLINE_MS,
  DEPLOYMENT_FAILURE,
  PD_IMAGE_DEFAULT,
  READINESS_STATE,
  TIDB_IMAGE_DEFAULT,
  TIDB_SQL_CLIENT_IMAGE,
  TIKV_IMAGE_DEFAULT,
  deploymentFailure,
  requireCampaignId,
  resolveFormationWindow,
  resolveOperationWindow,
  resolveReadinessBudget,
  stripTransientExecutionOptions,
  withExplicitSignalOption,
} from './real-product-deployment-contract.js';
import {
  classifyStorage,
  inspectProducts,
  pinnedVersionPattern,
  runClassOf,
  verifyProductIdentity,
} from './real-product-identity.js';
import {
  describeExhaustedDeployment,
  describingReadinessExhaustion,
} from './real-product-exhausted-deployment.js';
import {pollReadiness, typedReadiness} from './real-product-readiness.js';
import {
  createRemoteDockerProvider,
  createTrackedSshRun,
  dockerRunDetached,
  httpFromHost,
} from './real-product-remote-shell.js';
import {
  bindEndpointToContainer,
} from './real-product-sql-clients.js';

const ROLE = Object.freeze({PD: 'pd', TIKV: 'tikv', TIDB: 'tidb',
  READINESS_CLIENT: 'tidb-readiness-client'});
const EXITED = 'exited';
const DATA_DIR = '/data';
const STORE_COUNT = 3;
const REPLICA_TARGET = 3;
const TOPOLOGY = Object.freeze({description: `1 PD + ${STORE_COUNT} TiKV stores + 1 TiDB server`,
  clientPath: 'direct-to-tidb'});
const TIDB_LAYOUT_3VM = Object.freeze({
  targetId: 'tidb-tikv',
  requiredHostCount: 3,
  pdHostIndex: 0,
  tikvHostIndices: Object.freeze([0, 1, 2]),
  tidbHostIndices: Object.freeze([0]),
  replicaTarget: REPLICA_TARGET,
  topology: TOPOLOGY,
});
const TIDB_LAYOUT_7VM = Object.freeze({
  targetId: 'tidb-tikv-7vm-rf3',
  requiredHostCount: 7,
  pdHostIndex: 0,
  tikvHostIndices: Object.freeze([2, 3, 4, 5, 6]),
  tidbHostIndices: Object.freeze([0, 1]),
  replicaTarget: REPLICA_TARGET,
  topology: Object.freeze({
    description: '1 PD + 5 TiKV stores + 2 TiDB servers (7 VMs, RF=3)',
    clientPath: 'direct-to-tidb',
  }),
});
const DEFAULT_DATABASE = 'lagrange_tidb_oltp';
const PLACEMENT_TABLE = 'stock';
const TAG = /:v?(\d+\.\d+\.\d+)$/u;
// Bounded lifetime of the client container (R13): the campaign's own budget.
const SQL_CLIENT_LIFETIME_SECONDS = 6 * 60 * 60;
const DEFAULT_TIDB_OP_TIMEOUT_MS = 10000;
const P = TIDB_REFERENCE_DEFAULTS;
const TIKV_STATUS_PORT = 20180;

function storageArgs(opts, campaignId, label) {
  return opts.storageRoot ? ['-v', `${opts.storageRoot}/${campaignId}/${label}:${DATA_DIR}`] :
    [];
}

function versionPatternOf(image) {
  return pinnedVersionPattern(image, TAG, (version) =>
    new RegExp(`(^|[^\\d])${stringSplit(version, '.').join('\\.')}([^\\d]|$)`, 'u'));
}

async function start(ctx, role, host, ordinal, image, dockerArgs, commandArgs) {
  const started = await dockerRunDetached({sshRun: ctx.sshRun, opts: ctx.opts, host,
    campaignId: ctx.campaignId, role, ordinal, image, dockerArgs, commandArgs});
  ctx.hostByContainer.set(started.containerId, host);
  return {role, host, containerId: started.containerId};
}

function pdReady(ctx, pdHost) {
  return pollReadiness({
    component: 'tidb-pd',
    attempts: ctx.budget.attempts ?? null,
    intervalMs: ctx.budget.intervalMs,
    sleep: ctx.sleep,
    now: ctx.now,
    signal: ctx.signal ?? null,
    deadlineAtMs: ctx.deadlineAtMs ?? null,
    deadlineMs: ctx.deadlineMs ?? null,
    formationStartedAtMs: ctx.formationStartedAtMs ?? null,
    formationDeadlineMs: ctx.formationDeadlineMs ?? null,
    probe: async (pollContext) => {
      const hasPollSignal = Boolean(pollContext && objectHasOwn(pollContext, 'signal'));
      const signal = hasPollSignal ? pollContext.signal : ctx.signal;
      const timeoutMs = numberIsFinite(pollContext?.remainingMs) ?
        Math.max(1, Math.min(DEFAULT_TIDB_OP_TIMEOUT_MS, pollContext.remainingMs)) :
        DEFAULT_TIDB_OP_TIMEOUT_MS;
      const answer = await httpFromHost({
        sshRun: ctx.sshRun,
        opts: ctx.opts,
        from: ctx.clientIp,
        url: `http://${pdHost}:${P.pdClientPort}/pd/api/v1/health`,
        signal,
        timeoutMs,
      });
      return {
        ready: Array.isArray(answer.json) && answer.json.length > 0 &&
          arrayEvery(answer.json, (member) => member.health === true),
        diagnostic: answer,
      };
    },
  });
}

function readinessClientCommand(ctx, verb, callOpts = ctx.opts) {
  return ctx.sshRun(
    ctx.sqlClient.host,
    callOpts,
    `${verb} ${ctx.sqlClient.containerId}`,
    callOpts?.timeoutMs,
  );
}

function remainingOpTimeoutMs(ctx, maxMs = DEFAULT_TIDB_OP_TIMEOUT_MS) {
  if (!numberIsFinite(ctx.deadlineAtMs)) return maxMs;
  const clock = typeof ctx.now === 'function' ? ctx.now : dateNow;
  const remaining = Math.floor(ctx.deadlineAtMs - clock());
  return Math.max(1, Math.min(maxMs, remaining));
}

// Stop the readiness client and observe that it exited: the record says so
// from the container's own state, never by assumption.
async function stopReadinessClient(ctx) {
  const clock = typeof ctx.now === 'function' ? ctx.now : dateNow;
  const hasDeadline = numberIsFinite(ctx.deadlineAtMs);
  const remainingStop = hasDeadline ?
    Math.floor(ctx.deadlineAtMs - clock()) : DEFAULT_TIDB_OP_TIMEOUT_MS;
  const stopTimeoutMs = remainingStop > 0 ?
    Math.max(1, Math.min(DEFAULT_TIDB_OP_TIMEOUT_MS, remainingStop)) :
    DEFAULT_TIDB_OP_TIMEOUT_MS;
  const cleanOpts = stripTransientExecutionOptions(ctx.opts);
  const stopOpts = withExplicitSignalOption({...cleanOpts, timeoutMs: stopTimeoutMs}, null);
  await readinessClientCommand(ctx, 'docker stop -t 0', stopOpts);
  const remainingInspect = hasDeadline ?
    Math.floor(ctx.deadlineAtMs - clock()) : DEFAULT_TIDB_OP_TIMEOUT_MS;
  const inspectTimeoutMs = remainingInspect > 0 ?
    Math.max(1, Math.min(DEFAULT_TIDB_OP_TIMEOUT_MS, remainingInspect)) :
    DEFAULT_TIDB_OP_TIMEOUT_MS;
  const inspected = await ctx.provider.inspectContainer(
    ctx.sqlClient.containerId,
    {signal: null, timeoutMs: inspectTimeoutMs},
  );
  if (inspected?.State?.Status !== EXITED) {
    throw deploymentFailure(DEPLOYMENT_FAILURE.DEPLOYMENT_COMMAND_FAILED,
      `TiDB readiness client ${ctx.sqlClient.containerId} did not exit ` +
      `(${inspected?.State?.Status})`, {containerId: ctx.sqlClient.containerId});
  }
  return {
    imageId: inspected.Image ?? null,
    observedAt: dateToISOString(new DateConstructor(clock())),
  };
}

// A read after deployment: the readiness client runs only for its duration.
async function withReadinessClient(ctx, read) {
  const clock = typeof ctx.now === 'function' ? ctx.now : dateNow;
  if (ctx.signal?.aborted) {
    const err = new Error('TiDB readiness client operation aborted');
    err.aborted = true;
    throw err;
  }
  if (numberIsFinite(ctx.deadlineAtMs) && clock() >= ctx.deadlineAtMs) {
    const err = new Error('TiDB readiness client operation deadline expired');
    err.deadlineExpired = true;
    throw err;
  }
  const startTimeoutMs = remainingOpTimeoutMs(ctx, DEFAULT_TIDB_OP_TIMEOUT_MS);
  const hasCtxSignal = objectHasOwn(ctx, 'signal');
  const cleanOpts = stripTransientExecutionOptions(ctx.opts);
  const startOpts = withExplicitSignalOption(
    {...cleanOpts, timeoutMs: startTimeoutMs},
    hasCtxSignal ? ctx.signal : undefined,
  );
  await readinessClientCommand(ctx, 'docker start', startOpts);
  try {
    return await read();
  } finally {
    await ctx.settleInFlight?.();
    await stopReadinessClient(ctx);
  }
}

function resolveSqlSignal(ctx, callOptions) {
  if (callOptions && objectHasOwn(callOptions, 'signal')) return callOptions.signal;
  return objectHasOwn(ctx, 'signal') ? ctx.signal : undefined;
}

function assertSqlOperationActive(ctx, signal, clock) {
  if (signal?.aborted) {
    const err = new Error('TiDB SQL operation aborted');
    err.aborted = true;
    throw err;
  }
  if (numberIsFinite(ctx.deadlineAtMs) && clock() >= ctx.deadlineAtMs) {
    const err = new Error('TiDB SQL operation deadline expired');
    err.deadlineExpired = true;
    throw err;
  }
}

async function sql(ctx, endpoint, statement, callOptions = undefined) {
  const clock = typeof ctx.now === 'function' ? ctx.now : dateNow;
  const effectiveSignal = resolveSqlSignal(ctx, callOptions);
  assertSqlOperationActive(ctx, effectiveSignal, clock);
  const maxMs = remainingOpTimeoutMs(ctx, DEFAULT_TIDB_OP_TIMEOUT_MS);
  const timeoutMs = numberIsFinite(callOptions?.timeoutMs) ?
    Math.max(1, Math.min(maxMs, Math.floor(callOptions.timeoutMs))) : maxMs;
  const boundedOptions = withExplicitSignalOption(
    {...(callOptions || {}), timeoutMs},
    effectiveSignal,
  );
  const result = await ctx.provider.execInContainer(ctx.sqlClient.containerId,
    buildTiDbPhysicalMysqlCommand(endpoint, statement), boundedOptions);
  assertSqlOperationActive(ctx, effectiveSignal, clock);
  if (result.exitCode !== 0) throw new Error(`mysql exited ${result.exitCode}`);
  return result.stdout;
}

// A version the product answered; an empty answer is no version (null with why).
function reportedVersionOf(answer, source) {
  const version = stringTrim(String(answer));
  return version === '' ?
    {reportedVersion: null, reportedVersionError: `${source} answered no version`} :
    {reportedVersion: version, reportedVersionError: null};
}

async function reportedVersions(ctx, endpoint, products) {
  const rows = arrayMap(arrayFilter(stringSplit(await sql(ctx, endpoint,
    'SELECT TYPE, INSTANCE, VERSION FROM INFORMATION_SCHEMA.CLUSTER_INFO'), '\n'), Boolean),
  (line) => stringSplit(line, '\t'));
  for (const product of products) {
    if (product.role === ROLE.TIDB) {
      const tidbEndpoint = {host: product.host, port: endpoint.port};
      const release = await sql(ctx, tidbEndpoint, 'SELECT tidb_version()');
      Object.assign(product, reportedVersionOf(release, 'SELECT tidb_version()'));
      continue;
    }
    const row = arrayFind(rows, ([type, instance]) => stringToLowerCase(type) ===
      product.role && stringSplit(instance, ':')[0] === product.host);
    Object.assign(product, row === undefined ?
      {reportedVersion: null, reportedVersionError: 'CLUSTER_INFO lists no such instance'} :
      reportedVersionOf(row[2], 'CLUSTER_INFO.VERSION'));
  }
  return products;
}

async function observeStores(ctx, endpoint) {
  return sql(ctx, endpoint, 'SELECT STORE_ID, ADDRESS, STORE_STATE_NAME FROM ' +
    'INFORMATION_SCHEMA.TIKV_STORE_STATUS ORDER BY STORE_ID');
}

function resolveTiDbClock(now, nowFn, opts) {
  if (typeof nowFn === 'function') return nowFn;
  if (typeof now === 'function') return now;
  if (typeof opts?.nowFn === 'function') return opts.nowFn;
  if (typeof opts?.now === 'function') return opts.now;
  return dateNow;
}

function resolveOpTimeoutMs(opts, budget, window, hasCallerDeadline) {
  const windowMs = numberIsFinite(window.deadlineMs) ? window.deadlineMs : budget.timeoutMs;
  if (hasCallerDeadline) return windowMs;
  const hasExplicitTimeout = numberIsFinite(opts?.readiness?.timeoutMs);
  const hasFormationOverride = numberIsFinite(opts?.readiness?.formationDeadlineMs);
  return hasExplicitTimeout && !hasFormationOverride ?
    Math.min(budget.timeoutMs, windowMs) : windowMs;
}

function buildTiDbFormationCtx({sshRun, opts, clientIp, sleep, clock, campaignId, signal,
  deadlineAtMs, deadlineMs}) {
  const hostByContainer = new Map();
  const budget = resolveReadinessBudget(opts);
  const window = resolveFormationWindow({clock, budget, opts, signal, deadlineAtMs,
    deadlineMs});
  const {trackedSshRun, settleInFlight} = createTrackedSshRun(sshRun, window.signal);
  return {
    sshRun: trackedSshRun,
    settleInFlight,
    opts,
    clientIp,
    sleep,
    now: clock,
    signal: window.signal,
    deadlineAtMs: window.deadlineAtMs,
    deadlineMs: window.deadlineMs,
    formationStartedAtMs: window.startedAtMs,
    formationDeadlineMs: window.deadlineMs,
    campaignId,
    budget,
    hostByContainer,
    provider: createRemoteDockerProvider({
      sshRun: trackedSshRun,
      opts,
      hostOf: (containerId) => hostByContainer.get(containerId),
    }),
  };
}

function describeTiDbFailure({sshRun, clock, ctx, postFailureOpts, formed, failure, layout}) {
  const postFailureWindow = resolveOperationWindow({
    clock,
    defaultDeadlineMs: DEFAULT_POST_FAILURE_DIAGNOSTIC_DEADLINE_MS,
    callerSignal: null,
  });
  const postFailureCtx = {
    ...ctx,
    sshRun,
    opts: postFailureOpts,
    signal: null,
    deadlineAtMs: postFailureWindow.deadlineAtMs,
    provider: createRemoteDockerProvider({
      sshRun,
      opts: postFailureOpts,
      hostOf: (containerId) => ctx.hostByContainer.get(containerId),
    }),
  };
  return describeExhaustedDeployment({
    targetId: layout.targetId,
    topology: layout.topology,
    sshRun,
    opts: postFailureOpts,
    roles: [...formed.roles],
    endpoint: formed.endpoint,
    dataDir: DATA_DIR,
    deadlineAtMs: postFailureWindow.deadlineAtMs,
    now: clock,
    readVersions: (products) => reportedVersions(postFailureCtx, formed.endpoint, products),
    failure,
  });
}

function resolveTiDbLayout(layout) {
  return layout ?? TIDB_LAYOUT_3VM;
}

/**
 * @param {{hosts: Array<string>, clientIp: string, sshRun: Function,
 *   opts: Object, campaignId: string, sleep: Function, signal?: AbortSignal|null,
 *   deadlineAtMs?: number|null, deadlineMs?: number|null,
 *   now?: Function, nowFn?: Function, layout?: Object}} input
 * @return {Promise<Object>}
 */
async function deployTiDbCluster({hosts, clientIp, sshRun, opts = {}, campaignId, sleep,
  signal = null, deadlineAtMs = null, deadlineMs = null, now, nowFn, layout = null}) {
  requireCampaignId(campaignId);
  const resolvedLayout = resolveTiDbLayout(layout);
  if (hosts.length < resolvedLayout.requiredHostCount) {
    throw new Error(
      `TiDB arm ${resolvedLayout.targetId} needs ${resolvedLayout.requiredHostCount} ` +
        `data hosts, got ${hosts.length}`,
    );
  }
  const clock = resolveTiDbClock(now, nowFn, opts);
  const ctx = buildTiDbFormationCtx({sshRun, opts, clientIp, sleep, clock, campaignId, signal,
    deadlineAtMs, deadlineMs});
  const postFailureOpts = withExplicitSignalOption(stripTransientExecutionOptions(opts), null);
  const images = {pd: opts.pdImage || PD_IMAGE_DEFAULT, tikv: opts.tikvImage || TIKV_IMAGE_DEFAULT,
    tidb: opts.tidbImage || TIDB_IMAGE_DEFAULT};
  const formed = {roles: [], endpoint: null};
  try {
    return await describingReadinessExhaustion(
      async () => {
        try {
          return await formTiDbCluster({
            ctx, rawSshRun: sshRun, hosts, images, formed, layout: resolvedLayout,
          });
        } finally {
          await ctx.settleInFlight();
        }
      },
      (failure) => describeTiDbFailure({
        sshRun, clock, ctx, postFailureOpts, formed, failure, layout: resolvedLayout,
      }),
    );
  } finally {
    await ctx.settleInFlight();
  }
}

async function startTiDbServersAndWaitReady({
  ctx, hosts, images, pdHost, roles, tidbHostIndices, storeCount, budget,
}) {
  const tidbRoles = [];
  for (let idx = 0; idx < tidbHostIndices.length; idx += 1) {
    const tidbHost = hosts[tidbHostIndices[idx]];
    const tidb = await start(ctx, ROLE.TIDB, tidbHost, idx + 1, images.tidb, [],
      ['--store=tikv', `--path=${pdHost}:${P.pdClientPort}`, '--host=0.0.0.0',
        `-P=${P.tidbPort}`, `--status=${P.tidbStatusPort}`]);
    roles.push(tidb);
    tidbRoles.push(tidb);
  }
  const primaryTidb = tidbRoles[0];
  ctx.sqlClient = await start(ctx, ROLE.READINESS_CLIENT, primaryTidb.host, 1,
    TIDB_SQL_CLIENT_IMAGE, ['--entrypoint', 'sleep'], [String(SQL_CLIENT_LIFETIME_SECONDS)]);
  const endpoints = arrayMap(tidbRoles, (role) => ({host: role.host, port: P.tidbPort}));
  const sqlReady = async (readyCtx = ctx, readyTimeoutMs = budget.timeoutMs) => {
    const stages = [];
    for (const ep of endpoints) {
      stages.push(await typedReadiness(`tidb-sql-${storeCount}-up-stores`, () =>
        waitForTiDbReferenceSqlReady(readyCtx.provider, readyCtx.sqlClient.containerId, ep, {
          timeoutMs: readyTimeoutMs,
          pollIntervalMs: budget.pollIntervalMs,
          stablePolls: budget.stablePolls,
          sleep: readyCtx.sleep,
          signal: readyCtx.signal ?? null,
          deadlineAtMs: readyCtx.deadlineAtMs ?? null,
          formationStartedAtMs: readyCtx.formationStartedAtMs ?? null,
          formationDeadlineMs: readyCtx.formationDeadlineMs ?? null,
          now: readyCtx.now,
          readinessSql: buildTiDbReferenceReadinessSql(storeCount),
          watchedContainers: arrayMap(roles, (role) => ({role: role.role,
            containerId: role.containerId})),
        })));
    }
    if (endpoints.length === 1) return stages[0];
    return arrayMap(stages, (stage, idx) => ({
      ...stage,
      endpoint: `${endpoints[idx].host}:${endpoints[idx].port}`,
    }));
  };
  return {primaryTidb, endpoints, sqlReady};
}

async function bindTiDbEndpoints({ctx, endpoints, roles}) {
  const bindings = [];
  for (const ep of endpoints) {
    const bindRemainingMs = numberIsFinite(ctx.deadlineAtMs) ?
      Math.max(0, ctx.deadlineAtMs - ctx.now()) : undefined;
    bindings.push(await bindEndpointToContainer({
      sshRun: ctx.sshRun,
      opts: ctx.opts,
      campaignId: ctx.campaignId,
      endpoint: ep,
      candidates: arrayFilter(roles, (role) => role.host === ep.host),
      signal: ctx.signal,
      timeoutMs: bindRemainingMs,
      settleInFlight: ctx.settleInFlight,
    }));
  }
  return bindings;
}

async function formTiDbCluster({ctx, rawSshRun, hosts, images, formed, layout}) {
  const {sshRun, opts, campaignId, budget} = ctx;
  const roles = formed.roles;
  const pdHost = hosts[layout.pdHostIndex];
  const pd = await start(ctx, ROLE.PD, pdHost, 1, images.pd,
    storageArgs(opts, campaignId, 'pd'),
    ['--name=pd', `--data-dir=${DATA_DIR}`, `--client-urls=http://0.0.0.0:${P.pdClientPort}`,
      `--peer-urls=http://0.0.0.0:${P.pdPeerPort}`,
      `--advertise-client-urls=http://${pdHost}:${P.pdClientPort}`,
      `--advertise-peer-urls=http://${pdHost}:${P.pdPeerPort}`,
      `--initial-cluster=pd=http://${pdHost}:${P.pdPeerPort}`]);
  roles.push(pd);
  const pdReadiness = await pdReady(ctx, pdHost);
  const tikvHosts = arrayMap(layout.tikvHostIndices, (hostIdx) => hosts[hostIdx]);
  for (let index = 0; index < tikvHosts.length; index += 1) {
    const tikvHost = tikvHosts[index];
    roles.push(await start(ctx, ROLE.TIKV, tikvHost, index + 1, images.tikv,
      [...storageArgs(opts, campaignId, `tikv-${index + 1}`),
        '--ulimit', `nofile=${P.tikvNofileLimit}:${P.tikvNofileLimit}`],
      [`--addr=0.0.0.0:${P.tikvPort}`, `--advertise-addr=${tikvHost}:${P.tikvPort}`,
        `--status-addr=0.0.0.0:${TIKV_STATUS_PORT}`, `--pd=${pdHost}:${P.pdClientPort}`,
        `--data-dir=${DATA_DIR}`]));
  }
  const {primaryTidb, endpoints, sqlReady} = await startTiDbServersAndWaitReady({
    ctx, hosts, images, pdHost, roles, tidbHostIndices: layout.tidbHostIndices,
    storeCount: tikvHosts.length, budget,
  });
  formed.endpoint = {protocol: 'mysql', host: primaryTidb.host, port: P.tidbPort,
    containerId: primaryTidb.containerId, binding: null};
  const endpoint = endpoints[0];
  const sqlReadiness = await sqlReady(ctx);
  const products = await reportedVersions(ctx, endpoint,
    await inspectProducts({
      sshRun,
      opts,
      roles,
      signal: ctx.signal,
      deadlineAtMs: ctx.deadlineAtMs,
      now: ctx.now,
    }));
  verifyProductIdentity(products, {
    [ROLE.PD]: {imageRef: images.pd, versionPattern: versionPatternOf(images.pd)},
    [ROLE.TIKV]: {imageRef: images.tikv, versionPattern: versionPatternOf(images.tikv)},
    [ROLE.TIDB]: {imageRef: images.tidb, versionPattern: versionPatternOf(images.tidb)},
  });
  const bindings = await bindTiDbEndpoints({ctx, endpoints, roles});
  const binding = bindings[0];
  const storage = arrayMap(arrayFilter(products, (product) => product.role !== ROLE.TIDB),
    (product) => classifyStorage(product, DATA_DIR));
  const databaseName = opts.tidbDatabase || DEFAULT_DATABASE;
  const expectedTikvAddresses = arrayMap(tikvHosts, (host) => `${host}:${P.tikvPort}`);
  const runPlacement = (opCtx, placementTimeoutMs = budget.timeoutMs, requiredTables = null) => {
    const tableSelection = requiredTables !== null && requiredTables !== undefined ?
      {tableNames: requiredTables} : {tableName: PLACEMENT_TABLE};
    return typedReadiness('tidb-physical-placement', () =>
      waitForPhysicalTablePlacement({provider: opCtx.provider,
        clientContainerId: opCtx.sqlClient.containerId, endpoint,
        replicaTarget: layout.replicaTarget,
        expectedAddresses: expectedTikvAddresses,
        databaseName, ...tableSelection, timeoutMs: placementTimeoutMs,
        pollIntervalMs: budget.pollIntervalMs,
        signal: opCtx.signal ?? null,
        deadlineAtMs: opCtx.deadlineAtMs ?? null,
        now: opCtx.now}));
  };
  const stopped = await stopReadinessClient(ctx);
  const cleanOpts = stripTransientExecutionOptions(opts);
  const postTracker = createTrackedSshRun(rawSshRun, null);
  const postBaseCtx = {
    sshRun: postTracker.trackedSshRun,
    settleInFlight: postTracker.settleInFlight,
    opts: cleanOpts,
    clientIp: ctx.clientIp,
    sleep: ctx.sleep,
    now: ctx.now,
    signal: null,
    deadlineAtMs: null,
    campaignId,
    budget,
    hostByContainer: ctx.hostByContainer,
    sqlClient: ctx.sqlClient,
    provider: createRemoteDockerProvider({
      sshRun: postTracker.trackedSshRun,
      opts: cleanOpts,
      hostOf: (containerId) => ctx.hostByContainer.get(containerId),
    }),
  };
  const readinessClient = {...ctx.sqlClient, imageRef: TIDB_SQL_CLIENT_IMAGE,
    imageId: stopped.imageId, measured: false, stateBeforeMeasurement: EXITED,
    stoppedAt: stopped.observedAt};
  return {
    targetId: layout.targetId,
    topology: layout.topology,
    roles: [...roles, readinessClient], storage, runClass: runClassOf(storage),
    readiness: {state: READINESS_STATE.READY,
      observedAt: dateToISOString(new DateConstructor(ctx.now())),
      evidence: {pd: pdReadiness, sql: sqlReadiness}},
    identity: {products},
    placement: null,
    endpoint: {
      protocol: 'mysql', ...endpoint, containerId: binding.containerId, binding,
      ...(bindings.length > 1 ? {additionalBindings: bindings.slice(1)} : {}),
    },
    access: {connection: {user: 'root', database: databaseName}},
    operations: {
      awaitReady: async ({signal: readySignal, deadlineAtMs: readyDeadlineAtMs,
        deadlineMs: readyDeadlineMs} = {}) => {
        const window = resolveOperationWindow({
          clock: postBaseCtx.now,
          defaultDeadlineMs: budget.formationDeadlineMs,
          callerDeadlineAtMs: readyDeadlineAtMs,
          callerDeadlineMs: readyDeadlineMs,
          callerSignal: readySignal,
        });
        const readyCtx = {
          ...postBaseCtx,
          signal: window.signal ?? null,
          deadlineAtMs: window.deadlineAtMs,
          deadlineMs: window.deadlineMs,
          formationStartedAtMs: window.startedAtMs,
          formationDeadlineMs: window.deadlineMs,
        };
        const readyTimeoutMs = resolveOpTimeoutMs(
          opts,
          budget,
          window,
          readyDeadlineAtMs !== undefined || readyDeadlineMs !== undefined,
        );
        try {
          return await typedReadiness('tidb-readiness', () =>
            withReadinessClient(readyCtx, async () => ({
              pd: await pdReady(readyCtx, pdHost),
              sql: await sqlReady(readyCtx, readyTimeoutMs),
            })));
        } finally {
          await postBaseCtx.settleInFlight();
        }
      },
      observePlacement: async ({signal: opSignal, deadlineAtMs: opDeadlineAtMs,
        deadlineMs: opDeadlineMs, requiredTables = null} = {}) => {
        const window = resolveOperationWindow({
          clock: postBaseCtx.now,
          defaultDeadlineMs: DEFAULT_TIDB_PLACEMENT_DEADLINE_MS,
          callerDeadlineAtMs: opDeadlineAtMs,
          callerDeadlineMs: opDeadlineMs,
          callerSignal: opSignal,
        });
        const opCtx = {
          ...postBaseCtx,
          signal: window.signal ?? null,
          deadlineAtMs: window.deadlineAtMs,
        };
        const placementTimeoutMs = resolveOpTimeoutMs(
          opts,
          budget,
          window,
          opDeadlineAtMs !== undefined || opDeadlineMs !== undefined,
        );
        try {
          return await typedReadiness('tidb-physical-placement', () =>
            withReadinessClient(opCtx, async () => ({
              observedAt: dateToISOString(new DateConstructor(opCtx.now())),
              source: 'tidb-reference-physical-placement-proof',
              ...(await runPlacement(opCtx, placementTimeoutMs, requiredTables)),
            })));
        } finally {
          await postBaseCtx.settleInFlight();
        }
      },
      observeRoles: async ({signal: opSignal, deadlineAtMs: opDeadlineAtMs,
        deadlineMs: opDeadlineMs} = {}) => {
        const window = resolveOperationWindow({
          clock: postBaseCtx.now,
          defaultDeadlineMs: DEFAULT_TIDB_OBSERVE_ROLES_DEADLINE_MS,
          callerDeadlineAtMs: opDeadlineAtMs,
          callerDeadlineMs: opDeadlineMs,
          callerSignal: opSignal,
        });
        const opCtx = {
          ...postBaseCtx,
          signal: window.signal ?? null,
          deadlineAtMs: window.deadlineAtMs,
        };
        try {
          return await withReadinessClient(opCtx, async () => ({
            stores: await observeStores(opCtx, endpoint),
          }));
        } finally {
          await postBaseCtx.settleInFlight();
        }
      },
    },
  };
}

export {TIDB_LAYOUT_7VM, deployTiDbCluster};
