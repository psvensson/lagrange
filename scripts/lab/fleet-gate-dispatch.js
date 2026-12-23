// Fleet-only dispatch adapters for Lagrange gate owners:
// - static audits (serial-first barriers, priority heavy separation, impact->shards ordering,
//   verified file-size report relay)
// - post-push acceptance manifest commands (model-contracts, owner-debt-report-inputs,
//   golden-capability-guard-scenarios)
// - change-proof duplication and loopback 3-node MovieLens E2E
// - synchronous CLI bridge for synchronous gate seams (change-proof, predecessor bootstrap)

import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {resolvedCheckRange} from '../checks/changed-paths.js';
import {IMPORT_GRAPH_PATH} from '../checks/impact-proof-cone-constants.js';
import {PROOF_CHECKOUT_GENERATORS} from '../checks/proof-checkout-preparation.js';
import {THERMAL_SOURCE} from '../checks/wait-for-thermal-headroom.js';
import {METRIC_REPORTS} from '../metric-report-constants.js';
import {readCurrentMetricReport} from '../metric-report-provenance.js';
import {isDirectExecution} from '../entrypoint-identity.js';
import {FLEET_ATTEMPT_ENV, FLEET_PLAN_DIGEST_ENV} from './fleet-accounting.js';
import {runFleetJobWithBusyReroute, shouldRestWaveWorkerAfterTask} from './fleet-busy-reroute.js';
import {
  FLEET_REFUSAL_CODE,
  FLEET_SESSION_CACHE_ENV,
  FleetOnlyRefusalError,
  allowUnmeasurableWorkers,
  formatOutstandingObligations,
  isFleetOnlyMode,
} from './fleet-policy.js';
import {
  runFleetJob,
  runFleetJobWave,
  selectEligibleWorkers,
} from './fleet-job-runner.js';
import {
  DEFAULT_REMOTE_SETUP_MS,
  buildFleetSchedulerMachines,
  classifyFleetFileCosts,
  fleetMachineFitsCost,
  machineJobsOn,
  planFleetShards,
  runBatches,
  selectPreferredWorker,
} from './placement-batches.js';
import {preparePlacementTiming} from './placement-timing.js';
import {remoteWorkerJobsCap} from './process.js';
import {loadState} from './state.js';
import {prepareFleetSessionCached} from './worker-preparation.js';

const FILE_SIZE_REPORT_REL = METRIC_REPORTS.fileSize.reportPath;
const OWNER_DEBT_OUTPUT_REL = 'test-output/analysis/owner-debt-live-inventory.json';
const IMPORT_GRAPH_REL = IMPORT_GRAPH_PATH;
const REFRESH_IMPORT_GRAPH_ONLY_FLAG = '--refresh-import-graph-only';
const MOVIELENS_3NODE_SCRIPT = 'examples/service-data-affinity/run-movielens-3node-e2e.js';
const DUPLICATION_SCRIPT = 'scripts/check-duplication.js';
const AUDIT_IMPACT_CONTRACTS = 'audit:impact-contracts';
const AUDIT_SHARDS = 'audit:shards';
const AUDIT_SOURCE_OWNER_INDEX = 'audit:source-owner-index';
const IMPORT_GRAPH_AUDITS = Object.freeze(new Set([
  AUDIT_IMPACT_CONTRACTS,
  AUDIT_SHARDS,
  AUDIT_SOURCE_OWNER_INDEX,
]));
const AUDIT_FILE_SIZE_FROM_REPORT = 'audit:file-size:from-report';
const AUDIT_FILE_SIZE = 'audit:file-size';
const BRIDGE_SCRIPT = fileURLToPath(import.meta.url);
const NEWLINE = '\n';
const MS_PER_SECOND = 1000;
const DEFAULT_SINGLE_TIMEOUT_SECONDS = 900;
const UUID_PREFIX_LEN = 8;
const SHA_PREFIX_LEN = 12;
const CLI_PAYLOAD_ARG_INDEX = 3;
const EXIT_USAGE = 2;

const EXEC = Object.freeze({
  NPM: 'npm',
  NPM_RUN: 'run',
  NPM_SILENT: '-s',
  NODE: 'node',
  ESM_FLAG: '--input-type=module',
  EVAL_FLAG: '-e',
  UTF8: 'utf8',
  STDIO_INHERIT: 'inherit',
  FORCE_COLOR_OFF: '0',
  RETRY_ON: '1',
  EMPTY_JSON: '{}',
});
const NO_CACHE_METRIC_ENV = Object.freeze({
  LAGRANGE_METRIC_NO_SHARED_CACHE: '1',
  LAGRANGE_METRIC_NO_REUSE: '1',
});
const TLA_NO_DOWNLOAD_ENV = Object.freeze({LAGRANGE_TLA_NO_DOWNLOAD: '1'});
const STAGE = Object.freeze({
  STATIC: 'static-audits',
  STATIC_SERIAL: 'static-audits-serial',
  MANIFEST: 'postpush-manifest',
  CHANGE_PROOF: 'change-proof',
  PREDECESSOR: 'predecessor-base-proof',
  PROOF_CHECKOUT: 'proof-checkout-preparation',
});
const PREDECESSOR_MIN_TIMEOUT_S = 900;
const PREDECESSOR_MAX_TIMEOUT_S = 3600;
const PREDECESSOR_PER_FILE_S = 60;
const PREDECESSOR_LOAD_TIMEOUT_MULTIPLIER = 2;
const METRIC_ID_FILE_SIZE = 'fileSize';
const BUSY_NO_PEER_REASON = 'PROVEN_BUSY with no eligible peer remaining';
const UNCLAIMED_BATCH_REASON = 'unclaimed after fleet worker failure';
const MANIFEST_ID = Object.freeze({
  MODEL_CONTRACTS: 'model-contracts',
  OWNER_DEBT: 'owner-debt-report-inputs',
  GOLDEN_GUARDS: 'golden-capability-guard-scenarios',
});
const BRIDGE_MODE = Object.freeze({
  DUPLICATION: '--duplication',
  MOVIELENS: '--movielens-3node',
  PREDECESSOR: '--predecessor-base',
  PREPARE_PROOF_CHECKOUT: '--prepare-proof-checkout',
});
const BRIDGE_INVOCATION = Object.freeze({
  DUPLICATION: 'change-proof:duplication',
  MOVIELENS: 'change-proof:movielens-3node',
  PREPARE_PROOF_CHECKOUT: 'proof-checkout:import-graph',
});
const TOOL = Object.freeze({JAVA: 'java', PSQL: 'psql'});
const PRED_SECTIONS_REMOTE = '/var/tmp/pred-sections.ndjson';
const MSG = Object.freeze({
  NO_READY_WORKER: 'no ready fleet worker',
  NO_READY_WORKERS: 'no ready workers',
  NO_STATIC_WORKERS: 'no ready measured fleet worker available for static audits',
  UNPLACED_STATIC: 'static audits could not place all tasks on eligible fleet workers',
  AVOIDED_ALL: 'excluded by every ready worker avoid list',
  JOIN_COMMA: ', ',
  JOIN_SEMI: '; ',
});

const MANIFEST_FLEET_DIRECT_COMMANDS = Object.freeze(new Set([
  MANIFEST_ID.MODEL_CONTRACTS,
  MANIFEST_ID.OWNER_DEBT,
  MANIFEST_ID.GOLDEN_GUARDS,
]));

const MANIFEST_SPECS = Object.freeze({
  [MANIFEST_ID.MODEL_CONTRACTS]: Object.freeze({
    requirements: Object.freeze({
      tools: Object.freeze([TOOL.JAVA]),
      requireTlaJar: true,
      requireAlloy: true,
    }),
    relayArtifacts: Object.freeze([]),
    prepareImportGraph: false,
  }),
  [MANIFEST_ID.OWNER_DEBT]: Object.freeze({
    requirements: Object.freeze({}),
    relayArtifacts: Object.freeze([OWNER_DEBT_OUTPUT_REL, IMPORT_GRAPH_REL]),
    prepareImportGraph: false,
  }),
  [MANIFEST_ID.GOLDEN_GUARDS]: Object.freeze({
    requirements: Object.freeze({}),
    relayArtifacts: Object.freeze([]),
    prepareImportGraph: true,
  }),
});

const MOVIELENS_REQUIREMENTS = Object.freeze({
  tools: Object.freeze([TOOL.PSQL]),
  requireMovielens: true,
});

const PREDECESSOR_DRIVER_JS = [
  'import fs from "node:fs";',
  'import {pathToFileURL} from "node:url";',
  'const files = JSON.parse(process.argv[1]);',
  'const base = process.argv[2];',
  `const sectionsPath = "${PRED_SECTIONS_REMOTE}";`,
  'fs.writeFileSync(sectionsPath, "");',
  'const {predecessorIn} = await import(pathToFileURL("/var/tmp/predecessor/scripts/checks/proof-machinery.js").href);',
  'const loaded = await predecessorIn({directory: "/var/tmp/predecessor", root: process.cwd(), base, changedPaths: [], vanishedPaths: {}});',
  'if (loaded.problem) { console.error(loaded.problem); process.exit(1); }',
  'const sectionsEnv = loaded.predecessor.report.EXECUTION_SECTIONS_ENV;',
  'const status = loaded.predecessor.runFiles(files, {env: {...process.env, LAGRANGE_PLACEMENT: "local", LAGRANGE_LANE_JOBS_CAP: process.env.LAGRANGE_LANE_JOBS_CAP || "1", LAGRANGE_TEST_MACHINE_FACTOR: process.env.LAGRANGE_TEST_MACHINE_FACTOR || "1", [sectionsEnv]: sectionsPath}});',
  'process.exit(typeof status === "number" ? status : 1);',
].join(NEWLINE);

function isFleetDirectManifestCommand(commandId) {
  return MANIFEST_FLEET_DIRECT_COMMANDS.has(commandId);
}

function filterFleetMachines(machines, env = process.env) {
  if (!isFleetOnlyMode(env)) return machines;
  const allowUnmeasurable = allowUnmeasurableWorkers(env);
  return machines.filter((machine) => {
    if (machine.controller) return false;
    if (!allowUnmeasurable && machine.capability?.thermal !== THERMAL_SOURCE.MEASURED) {
      return false;
    }
    return true;
  });
}

function refuseFleetLocal(code, message, {outstanding = [], write} = {}) {
  const error = new FleetOnlyRefusalError(code, message, {outstanding});
  const text = `${formatOutstandingObligations(error)}${NEWLINE}`;
  if (typeof write === 'function') write(text);
  else process.stderr.write(text);
  return error.exitCode;
}

function buildStaticAuditCommand(task) {
  return {
    id: `${task.parentIndex}:${task.subIndex}:${task.scriptName}`,
    executable: EXEC.NPM,
    argv: [EXEC.NPM_RUN, EXEC.NPM_SILENT, task.scriptName, ...(task.extraArguments || [])],
  };
}

// Partition regular static audits across N workers while preserving:
// 1. import-graph consumers (impact-contracts -> shards, source-owner-index) on one worker
// 2. verified file-size report availability for audit:file-size:from-report
function partitionRegularAudits(regularTasks, workerCount, hasLocalFileSizeReport) {
  const ordered = [...regularTasks];
  const graphGroup = [
    ...ordered.filter((t) => t.scriptName === AUDIT_IMPACT_CONTRACTS),
    ...ordered.filter((t) => t.scriptName === AUDIT_SHARDS),
    ...ordered.filter((t) => t.scriptName === AUDIT_SOURCE_OWNER_INDEX),
  ];
  const graphSet = new Set(graphGroup);
  const bucketCount = Math.max(1, Math.min(workerCount, ordered.length));
  const buckets = Array.from({length: bucketCount}, () => []);
  let cursor = 0;
  if (graphGroup.length > 0) {
    buckets[0].push(...graphGroup);
    cursor = bucketCount > 1 ? 1 : 0;
  }
  for (const task of ordered) {
    if (graphSet.has(task)) continue;
    buckets[cursor % bucketCount].push(task);
    cursor += 1;
  }
  return buckets.filter((b) => b.length > 0).map((tasks, index) => {
    const needsFileSizeReport = tasks.some((t) => t.scriptName === AUDIT_FILE_SIZE_FROM_REPORT);
    const needsImportGraph = tasks.some((t) => IMPORT_GRAPH_AUDITS.has(t.scriptName));
    const commands = [];
    if (needsFileSizeReport && !hasLocalFileSizeReport) {
      commands.push({
        id: `prep-file-size-${index}`,
        executable: EXEC.NPM,
        argv: [EXEC.NPM_RUN, EXEC.NPM_SILENT, AUDIT_FILE_SIZE],
      });
    }
    for (const task of tasks) commands.push(buildStaticAuditCommand(task));
    return {
      id: `static-regular-batch-${index}`,
      stage: STAGE.STATIC,
      tasks,
      commands,
      prepareImportGraph: needsImportGraph,
      injectFiles: needsFileSizeReport && hasLocalFileSizeReport ? [FILE_SIZE_REPORT_REL] : [],
      relayArtifacts: needsFileSizeReport && !hasLocalFileSizeReport ? [FILE_SIZE_REPORT_REL] : [],
    };
  });
}

function collectStaticAuditWaveResults(allJobs, wave, subResultsByParent, fastFail) {
  for (const job of allJobs) {
    const outcome = wave.resultsByTaskId.get(job.id);
    const byCmdId = new Map((outcome?.results || []).map((r) => [r.id, r]));
    for (const task of job.tasks) {
      const r = byCmdId.get(`${task.parentIndex}:${task.subIndex}:${task.scriptName}`);
      if (!r) {
        if (!fastFail) {
          subResultsByParent[task.parentIndex][task.subIndex] = {
            scriptName: task.scriptName,
            exitCode: outcome?.exitCode || 1,
            output: outcome?.error ? `${outcome.error}${NEWLINE}` : '',
          };
        }
        continue;
      }
      subResultsByParent[task.parentIndex][task.subIndex] = {
        scriptName: task.scriptName,
        exitCode: outcome?.trackedMutationDetected ? 1 : r.exitCode,
        output: `${r.stdout || ''}${r.stderr || ''}`,
      };
    }
  }
}

function combineParentAuditResults(owed, subResultsByParent) {
  const completed = [];
  for (let i = 0; i < owed.length; i += 1) {
    const subs = subResultsByParent[i];
    if (!subs || subs.length === 0) continue;
    let exitCode = 0;
    let output = '';
    let allPresent = true;
    for (const sub of subs) {
      if (!sub) {
        allPresent = false;
        continue;
      }
      output += sub.output;
      if (sub.exitCode !== 0 && exitCode === 0) exitCode = sub.exitCode;
    }
    if (allPresent || output.length > 0) {
      completed.push({scriptName: owed[i], exitCode, output});
    }
  }
  return completed;
}

function hasCurrentFileSizeReport(root, reader = readCurrentMetricReport) {
  try {
    return Boolean(reader(root, METRIC_ID_FILE_SIZE));
  } catch {
    return false;
  }
}

function sessionCacheOptions(env) {
  return {sessionCachePath: env?.[FLEET_SESSION_CACHE_ENV] || null};
}

function dispatchIdentityFromEnv(env, attemptId = null, planDigest = null) {
  return {
    attemptId: attemptId || env?.[FLEET_ATTEMPT_ENV] || null,
    planDigest: planDigest || env?.[FLEET_PLAN_DIGEST_ENV] || null,
  };
}

async function runStaticAuditsOnFleet({
  root, env = process.env, owed, serialFirstScripts = [], heavyTasks = [],
  regularTasks = [], taskCounts = [], fastFail = false,
  log = (line) => process.stderr.write(`${line}${NEWLINE}`), call = undefined,
  contract = null, checkFileSizeReport = readCurrentMetricReport,
}) {
  const range = resolvedCheckRange(null, env, root);
  const session = await prepareFleetSessionCached({
    root, base: range.base, env, call, contract, ...sessionCacheOptions(env),
  });
  if (session.workers.length === 0) {
    throw new FleetOnlyRefusalError(
      FLEET_REFUSAL_CODE.NO_ELIGIBLE_HOST,
      MSG.NO_STATIC_WORKERS,
      {outstanding: owed.map((scriptName) => ({id: scriptName, reason: MSG.NO_READY_WORKER}))},
    );
  }
  const hostSummary = session.workers.map((w) => `${w.host}(${w.outcome})`).join(MSG.JOIN_COMMA);
  log(`[static-audits:fleet] prepared ${session.workers.length} worker(s): ${hostSummary}`);

  const subResultsByParent = taskCounts.map((count) => new Array(count));
  const checkBaseEnv = {
    ...NO_CACHE_METRIC_ENV,
    ...(range.base ? {LAGRANGE_CHECK_BASE: range.base} : {}),
  };
  const identity = dispatchIdentityFromEnv(env);
  const serialWorker = selectPreferredWorker(session.workers);

  for (const serialScript of serialFirstScripts) {
    const parentIndex = owed.indexOf(serialScript);
    if (parentIndex < 0) continue;
    const outcome = await runFleetJobWithBusyReroute({
      initialWorker: serialWorker, candidates: session.workers, runJob: runFleetJob,
      buildJobOptions: (worker, attemptNumber) => ({
        worker, root, sha: session.head, tree: session.tree, base: range.base,
        stage: STAGE.STATIC_SERIAL, invocationId: `static:${serialScript}`,
        commands: [{
          id: serialScript, executable: EXEC.NPM,
          argv: [EXEC.NPM_RUN, EXEC.NPM_SILENT, serialScript],
        }],
        env: checkBaseEnv, ledgerEnv: env, prepareImportGraph: false,
        attemptNumber, ...identity, call, contract,
      }),
      call, env, contract,
    });
    const cmdRes = outcome.results[0] ||
      {exitCode: outcome.exitCode || 1, stdout: '', stderr: outcome.error || ''};
    const serialResult = {
      scriptName: serialScript,
      exitCode: outcome.ok ? 0 : (cmdRes.exitCode || 1),
      output: `${cmdRes.stdout || ''}${cmdRes.stderr || ''}`,
    };
    subResultsByParent[parentIndex] = [serialResult];
    if (fastFail && serialResult.exitCode !== 0) return {results: [serialResult], session};
  }

  const needsFsReport = regularTasks.some((t) => t.scriptName === AUDIT_FILE_SIZE_FROM_REPORT);
  const hasFileSizeReport = needsFsReport && hasCurrentFileSizeReport(root, checkFileSizeReport);
  const heavyJobs = heavyTasks.map((task, idx) => ({
    id: `static-heavy-${idx}-${task.scriptName}`,
    stage: STAGE.STATIC,
    tasks: [task],
    commands: [buildStaticAuditCommand(task)],
    prepareImportGraph: false,
    env: checkBaseEnv,
    failFast: fastFail,
  }));
  const regularJobs = partitionRegularAudits(
    regularTasks, session.workers.length, hasFileSizeReport,
  ).map((job) => ({...job, env: checkBaseEnv, failFast: fastFail}));

  const allJobs = [...heavyJobs, ...regularJobs];
  const wave = await runFleetJobWave({
    workers: session.workers, controllerToolDigests: session.controllerToolDigests,
    tasks: allJobs, root, sha: session.head, tree: session.tree,
    base: range.base, failFast: fastFail, ...identity, env, call, contract,
  });
  if (wave.outstanding.length > 0) {
    throw new FleetOnlyRefusalError(
      FLEET_REFUSAL_CODE.NO_ELIGIBLE_HOST, MSG.UNPLACED_STATIC, {outstanding: wave.outstanding},
    );
  }
  collectStaticAuditWaveResults(allJobs, wave, subResultsByParent, fastFail);
  return {results: combineParentAuditResults(owed, subResultsByParent), session};
}

function manifestCommandRequirements(commandId) {
  return Object.hasOwn(MANIFEST_SPECS, commandId) ? MANIFEST_SPECS[commandId] : null;
}

async function runManifestCommandOnFleet({
  root, env = process.env, command, timeoutMs = null, call = undefined, contract = null,
}) {
  const spec = manifestCommandRequirements(command.id);
  if (!spec) return null;
  const range = resolvedCheckRange(null, env, root);
  const session = await prepareFleetSessionCached({
    root, base: range.base, env, call, contract, ...sessionCacheOptions(env),
  });
  const {eligible, rejected} = selectEligibleWorkers(
    session.workers, spec.requirements, session.controllerToolDigests,
  );
  if (eligible.length === 0) {
    const detail = rejected.map((r) => `${r.host}: ${r.reason}`).join(MSG.JOIN_SEMI) ||
      MSG.NO_READY_WORKERS;
    const err = new FleetOnlyRefusalError(
      FLEET_REFUSAL_CODE.TOOL_MISSING,
      `manifest command ${command.id} has no eligible fleet worker (${detail})`,
      {outstanding: [{id: command.id, reason: detail}]},
    );
    return {
      status: 1, signal: null, stdout: '',
      stderr: `${formatOutstandingObligations(err)}${NEWLINE}`, error: null,
    };
  }
  const effectiveMs = timeoutMs || command.timeoutMs;
  const preferHighHeadroom = command.id === MANIFEST_ID.MODEL_CONTRACTS ||
    command.id === MANIFEST_ID.GOLDEN_GUARDS;
  const chosen = selectPreferredWorker(eligible, {preferHighHeadroom});
  const relayArtifacts = command.id === MANIFEST_ID.OWNER_DEBT &&
    Array.isArray(command.argv) && command.argv.includes(REFRESH_IMPORT_GRAPH_ONLY_FLAG) ?
    [IMPORT_GRAPH_REL] : [...spec.relayArtifacts];
  const jobEnv = {
    FORCE_COLOR: EXEC.FORCE_COLOR_OFF,
    ...(command.id === MANIFEST_ID.MODEL_CONTRACTS ? TLA_NO_DOWNLOAD_ENV : {}),
    ...(range.base ? {LAGRANGE_CHECK_BASE: range.base} : {}),
    ...(env.LAGRANGE_RETRY_FAILED_ONCE ?
      {LAGRANGE_RETRY_FAILED_ONCE: env.LAGRANGE_RETRY_FAILED_ONCE} : {}),
  };
  const identity = dispatchIdentityFromEnv(env);
  const outcome = await runFleetJobWithBusyReroute({
    initialWorker: chosen, candidates: eligible, runJob: runFleetJob, preferHighHeadroom,
    buildJobOptions: (worker, attemptNumber) => ({
      worker, root, sha: session.head, tree: session.tree, base: range.base,
      stage: STAGE.MANIFEST, invocationId: `manifest:${command.id}`,
      commands: [{
        id: command.id, executable: command.executable, argv: command.argv, timeoutMs: effectiveMs,
      }],
      env: jobEnv, prepareImportGraph: spec.prepareImportGraph, relayArtifacts,
      timeoutSeconds: Math.ceil(effectiveMs / MS_PER_SECOND),
      attemptNumber, ...identity, ledgerEnv: env, call, contract,
    }),
    call, env, contract,
  });
  const r = outcome.results[0];
  const errTail = !outcome.ok && outcome.error ? `${NEWLINE}${outcome.error}${NEWLINE}` : '';
  return {
    status: outcome.ok ? 0 : (outcome.exitCode || 1),
    signal: r?.signal || null,
    stdout: r?.stdout || '',
    stderr: `${r?.stderr || ''}${errTail}`,
    error: null,
  };
}

async function runSingleCommandOnFleet({
  root, env = process.env, stage, invocationId, executable, argv,
  requirements = {}, timeoutSeconds = DEFAULT_SINGLE_TIMEOUT_SECONDS,
  prepareImportGraph = false, extraEnv = {}, call = undefined, contract = null,
}) {
  const range = resolvedCheckRange(null, env, root);
  const session = await prepareFleetSessionCached({
    root, base: range.base, env, call, contract, ...sessionCacheOptions(env),
  });
  const {eligible, rejected} = selectEligibleWorkers(
    session.workers, requirements, session.controllerToolDigests,
  );
  if (eligible.length === 0) {
    const detail = rejected.map((r) => `${r.host}: ${r.reason}`).join(MSG.JOIN_SEMI) ||
      MSG.NO_READY_WORKERS;
    const err = new FleetOnlyRefusalError(
      FLEET_REFUSAL_CODE.NO_ELIGIBLE_HOST,
      `${invocationId} has no eligible fleet worker (${detail})`,
      {outstanding: [{id: invocationId, reason: detail}]},
    );
    process.stderr.write(`${formatOutstandingObligations(err)}${NEWLINE}`);
    return 1;
  }
  const preferHighHeadroom = Boolean(requirements.requireMovielens);
  const chosen = selectPreferredWorker(eligible, {preferHighHeadroom});
  const identity = dispatchIdentityFromEnv(env);
  const outcome = await runFleetJobWithBusyReroute({
    initialWorker: chosen, candidates: eligible, runJob: runFleetJob, preferHighHeadroom,
    buildJobOptions: (worker, attemptNumber) => ({
      worker, root, sha: session.head, tree: session.tree, base: range.base,
      stage, invocationId, commands: [{id: invocationId, executable, argv}],
      env: {...extraEnv, ...(range.base ? {LAGRANGE_CHECK_BASE: range.base} : {})},
      prepareImportGraph, timeoutSeconds, attemptNumber, ...identity, ledgerEnv: env,
      call, contract,
    }),
    call, env, contract,
  });
  const r = outcome.results[0];
  if (r?.stdout) process.stdout.write(r.stdout);
  if (r?.stderr) process.stderr.write(r.stderr);
  if (!outcome.ok && outcome.error) process.stderr.write(`${outcome.error}${NEWLINE}`);
  return outcome.ok ? 0 : (outcome.exitCode || 1);
}

async function runProofCheckoutPreparationOnFleet({
  root, env = process.env, call = undefined, contract = null,
}) {
  const range = resolvedCheckRange(null, env, root);
  const session = await prepareFleetSessionCached({
    root, base: range.base, env, call, contract, ...sessionCacheOptions(env),
  });
  if (session.workers.length === 0) {
    const err = new FleetOnlyRefusalError(
      FLEET_REFUSAL_CODE.NO_ELIGIBLE_HOST,
      MSG.NO_READY_WORKERS,
      {outstanding: [{id: BRIDGE_INVOCATION.PREPARE_PROOF_CHECKOUT, reason: MSG.NO_READY_WORKERS}]},
    );
    process.stderr.write(`${formatOutstandingObligations(err)}${NEWLINE}`);
    return 1;
  }
  const commands = PROOF_CHECKOUT_GENERATORS
    .filter((gen) => fs.existsSync(path.join(root, gen.producer)))
    .map((gen) => ({id: gen.name, executable: EXEC.NODE, argv: [gen.producer, ...gen.args]}));
  if (commands.length === 0) return 0;
  const chosen = selectPreferredWorker(session.workers, {preferHighHeadroom: true});
  const identity = dispatchIdentityFromEnv(env);
  const outcome = await runFleetJobWithBusyReroute({
    initialWorker: chosen, candidates: session.workers, runJob: runFleetJob,
    preferHighHeadroom: true,
    buildJobOptions: (worker, attemptNumber) => ({
      worker, root, sha: session.head, tree: session.tree, base: range.base,
      stage: STAGE.PROOF_CHECKOUT, invocationId: BRIDGE_INVOCATION.PREPARE_PROOF_CHECKOUT,
      commands, env: range.base ? {LAGRANGE_CHECK_BASE: range.base} : {},
      relayArtifacts: [IMPORT_GRAPH_REL],
      timeoutSeconds: DEFAULT_SINGLE_TIMEOUT_SECONDS,
      attemptNumber, ...identity, ledgerEnv: env, call, contract,
    }),
    call, env, contract,
  });
  if (!outcome.ok && outcome.error) process.stderr.write(`${outcome.error}${NEWLINE}`);
  return outcome.ok ? 0 : (outcome.exitCode || 1);
}

function safePrepareTiming(root, env, files, sha, now) {
  try {
    return preparePlacementTiming({root, env, files, sha, jobsOn: machineJobsOn, now});
  } catch {
    return null;
  }
}

function buildPredecessorBatchSpec(ctx, machine, files, invId, attemptNumber, loadMs = 0) {
  const jobsCap = remoteWorkerJobsCap(machine) ?? 1;
  const machineFactor = machine.factor ?? 1;
  const uid = randomUUID().slice(0, UUID_PREFIX_LEN);
  const relayFile = path.join(
    os.tmpdir(),
    `lagrange-pred-${invId}-a${attemptNumber}-${process.pid}-${uid}.ndjson`,
  );
  ctx.tmpRelays.push(relayFile);
  const loadTimeoutS = Number.isFinite(loadMs) && loadMs > 0 ?
    Math.ceil((loadMs * PREDECESSOR_LOAD_TIMEOUT_MULTIPLIER) / MS_PER_SECOND) : 0;
  ctx.write(
    `[predecessor-fleet] dispatching intact base ${ctx.shortBase} on ${machine.name} ` +
    `(${invId} attempt ${attemptNumber}): ${files.length} test(s) ` +
    `(jobsCap=${jobsCap}, factor=${machineFactor})`,
  );
  const rawTimeoutS = Math.max(files.length * PREDECESSOR_PER_FILE_S, loadTimeoutS);
  return {
    worker: machine.worker, root: ctx.checkoutRoot, sha: ctx.sha, tree: ctx.tree,
    base: ctx.predecessorBase, stage: STAGE.PREDECESSOR, invocationId: invId, files,
    commands: [{
      id: invId, executable: EXEC.NODE,
      argv: [
        EXEC.ESM_FLAG, EXEC.EVAL_FLAG, PREDECESSOR_DRIVER_JS,
        JSON.stringify(files), ctx.predecessorBase,
      ],
    }],
    env: {
      LAGRANGE_RETRY_FAILED_ONCE: ctx.env.LAGRANGE_RETRY_FAILED_ONCE || EXEC.RETRY_ON,
      LAGRANGE_LANE_JOBS_CAP: String(jobsCap),
      LAGRANGE_TEST_MACHINE_FACTOR: String(machineFactor),
    },
    prepareImportGraph: true, extractPredecessorBase: true,
    relayArtifacts: [PRED_SECTIONS_REMOTE],
    artifactDestinations: {[PRED_SECTIONS_REMOTE]: relayFile},
    timeoutSeconds: Math.max(
      PREDECESSOR_MIN_TIMEOUT_S,
      Math.min(PREDECESSOR_MAX_TIMEOUT_S, rawTimeoutS),
    ),
    attemptNumber, ...ctx.identity, ledgerEnv: ctx.env, call: ctx.call, contract: ctx.contract,
  };
}

async function dispatchPredecessorBatch(ctx, machine, files, loadMs = 0) {
  ctx.batchSeq += 1;
  const invId = `predecessor-base-batch-${ctx.batchSeq}`;
  const candidates = ctx.machines.filter((m) =>
    files.every((file) => fleetMachineFitsCost(m, ctx.byFile.get(file))));
  const outcome = await runFleetJobWithBusyReroute({
    initialWorker: machine, candidates, runJob: runFleetJob,
    buildJobOptions: (targetMachine, attemptNumber) =>
      buildPredecessorBatchSpec(ctx, targetMachine, files, invId, attemptNumber, loadMs),
    call: ctx.call, env: ctx.env, contract: ctx.contract,
  });
  if (outcome.exhaustedBusy) {
    for (const file of files) {
      ctx.unprovedOutstanding.push({file, reason: BUSY_NO_PEER_REASON});
    }
    return false;
  }
  if (!outcome.ok && ctx.firstFailedExit === 0) ctx.firstFailedExit = outcome.exitCode || 1;
  return outcome.confirmedClosed === true && !outcome.transportError;
}

function appendRelayedSections(tmpRelays, roundSectionsPath) {
  for (const relayFile of tmpRelays) {
    if (!fs.existsSync(relayFile)) continue;
    const text = fs.readFileSync(relayFile, EXEC.UTF8);
    if (text.trim().length > 0) fs.appendFileSync(roundSectionsPath, text);
  }
}

async function runBaseOwnedPredecessorOnFleet({
  predecessorBase, tests, checkoutRoot, roundSectionsPath, sha, tree = null,
  env = process.env, write = (line) => process.stderr.write(`${line}${NEWLINE}`),
  call = undefined, planDigest = null, attemptId = null, planCosts = null,
  state = null, now = Date.now, contract = null,
}) {
  const session = await prepareFleetSessionCached({
    root: checkoutRoot, sha, base: predecessorBase, env, call, state, contract,
    ...sessionCacheOptions(env),
  });
  const machines = buildFleetSchedulerMachines(session.workers, state || await loadState(), env);
  if (machines.length === 0) {
    throw new FleetOnlyRefusalError(
      FLEET_REFUSAL_CODE.PREDECESSOR_CLOSURE_UNPLACEABLE,
      `no eligible fleet worker available for base-owned predecessor proof at ${predecessorBase}`,
      {outstanding: tests.map((file) => ({file, reason: MSG.NO_READY_WORKER}))},
    );
  }
  const costs = classifyFleetFileCosts(checkoutRoot, tests, {planCosts});
  const timing = safePrepareTiming(checkoutRoot, env, tests, sha, now);
  const {shards, outstanding} = planFleetShards(costs, machines, {
    setupMs: DEFAULT_REMOTE_SETUP_MS, costOn: timing?.costOn,
  });
  if (outstanding.length > 0) {
    throw new FleetOnlyRefusalError(
      FLEET_REFUSAL_CODE.PREDECESSOR_CLOSURE_UNPLACEABLE,
      `base-owned predecessor proof has ${outstanding.length} unplaceable test(s)`,
      {outstanding},
    );
  }
  const ctx = {
    predecessorBase, checkoutRoot, sha, tree, env, write, call, contract, machines,
    byFile: new Map(costs.map((cost) => [cost.file, cost])),
    identity: dispatchIdentityFromEnv(env, attemptId, planDigest),
    shortBase: predecessorBase.slice(0, SHA_PREFIX_LEN),
    tmpRelays: [], unprovedOutstanding: [], batchSeq: 0, firstFailedExit: 0,
  };
  try {
    const pending = await runBatches({
      shards, costs, fits: fleetMachineFitsCost, jobsOn: machineJobsOn,
      setupMs: DEFAULT_REMOTE_SETUP_MS,
      run: (batch) => dispatchPredecessorBatch(ctx, batch.machine, batch.files, batch.loadMs),
      shouldRest: ({machine, activeMachines, remainingBatches}) => shouldRestWaveWorkerAfterTask({
        worker: machine, activeWorkers: activeMachines, remainingTasks: remainingBatches,
        workerMatches: (m, b) => b.files.every((f) => fleetMachineFitsCost(m, ctx.byFile.get(f))),
        call: ctx.call, env: ctx.env, contract: ctx.contract,
      }),
      cancelled: () => false,
    });
    for (const file of pending) {
      ctx.unprovedOutstanding.push({file, reason: UNCLAIMED_BATCH_REASON});
    }
    if (ctx.unprovedOutstanding.length > 0) {
      throw new FleetOnlyRefusalError(
        FLEET_REFUSAL_CODE.HOST_LOST_NO_PEER,
        `base-owned predecessor proof left ${ctx.unprovedOutstanding.length} test(s) unproved`,
        {outstanding: ctx.unprovedOutstanding},
      );
    }
    appendRelayedSections(ctx.tmpRelays, roundSectionsPath);
  } finally {
    for (const relayFile of ctx.tmpRelays) fs.rmSync(relayFile, {force: true});
  }
  return ctx.firstFailedExit;
}

function invokeFleetBridgeSync(mode, payload, {cwd, env}) {
  const res = spawnSync(
    process.execPath,
    [BRIDGE_SCRIPT, mode, JSON.stringify(payload)],
    {cwd, env, stdio: EXEC.STDIO_INHERIT},
  );
  return typeof res.status === 'number' ? res.status : 1;
}

function runDuplicationOnFleetSync({root, env = process.env}) {
  return invokeFleetBridgeSync(BRIDGE_MODE.DUPLICATION, {root}, {cwd: root, env});
}

function runMovielens3NodeE2eOnFleetSync({root, env = process.env}) {
  return invokeFleetBridgeSync(BRIDGE_MODE.MOVIELENS, {root}, {cwd: root, env});
}

function runBaseOwnedPredecessorOnFleetSync({
  predecessorBase, tests, checkoutRoot, roundSectionsPath, sha, tree, env = process.env,
}) {
  return invokeFleetBridgeSync(BRIDGE_MODE.PREDECESSOR, {
    predecessorBase, tests, checkoutRoot, roundSectionsPath, sha, tree,
  }, {cwd: checkoutRoot, env});
}

if (isDirectExecution(import.meta.url, process.argv[1])) {
  const mode = process.argv[2];
  const payload = JSON.parse(process.argv[CLI_PAYLOAD_ARG_INDEX] || EXEC.EMPTY_JSON);
  if (mode === BRIDGE_MODE.DUPLICATION) {
    process.exitCode = await runSingleCommandOnFleet({
      root: payload.root || process.cwd(),
      stage: STAGE.CHANGE_PROOF,
      invocationId: BRIDGE_INVOCATION.DUPLICATION,
      executable: EXEC.NODE,
      argv: [DUPLICATION_SCRIPT],
      requirements: {},
      extraEnv: NO_CACHE_METRIC_ENV,
    });
  } else if (mode === BRIDGE_MODE.MOVIELENS) {
    process.exitCode = await runSingleCommandOnFleet({
      root: payload.root || process.cwd(),
      stage: STAGE.CHANGE_PROOF,
      invocationId: BRIDGE_INVOCATION.MOVIELENS,
      executable: EXEC.NODE,
      argv: [MOVIELENS_3NODE_SCRIPT],
      requirements: MOVIELENS_REQUIREMENTS,
    });
  } else if (mode === BRIDGE_MODE.PREPARE_PROOF_CHECKOUT) {
    process.exitCode = await runProofCheckoutPreparationOnFleet({
      root: payload.root || process.cwd(),
      env: process.env,
    });
  } else if (mode === BRIDGE_MODE.PREDECESSOR) {
    try {
      process.exitCode = await runBaseOwnedPredecessorOnFleet({...payload, env: process.env});
    } catch (error) {
      process.stderr.write(`${formatOutstandingObligations(error)}${NEWLINE}`);
      process.exitCode = 1;
    }
  } else {
    process.stderr.write(`unknown fleet-gate-dispatch bridge mode: ${mode}${NEWLINE}`);
    process.exitCode = EXIT_USAGE;
  }
}

export {
  filterFleetMachines,
  isFleetDirectManifestCommand,
  manifestCommandRequirements,
  partitionRegularAudits,
  refuseFleetLocal,
  runBaseOwnedPredecessorOnFleet,
  runBaseOwnedPredecessorOnFleetSync,
  runDuplicationOnFleetSync,
  runManifestCommandOnFleet,
  runMovielens3NodeE2eOnFleetSync,
  runStaticAuditsOnFleet,
  selectPreferredWorker,
};
