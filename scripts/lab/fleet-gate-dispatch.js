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
import {
  MAX_BUSY_QUEUE_WAIT_MS,
  MAX_BUSY_RETRIES_PER_TASK,
  NATIVE_FAILURE_CLASS,
  classifyNativeFailure,
} from './fleet-native-contract.js';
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
import {OBSERVE_SCOPE, observeNativeFleet} from './harnessd.js';
import {
  DEFAULT_REMOTE_SETUP_MS,
  buildFleetSchedulerMachines,
  classifyFleetFileCosts,
  machineFitsCost,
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
const METRIC_ID_FILE_SIZE = 'fileSize';
const OCC_FREE = 'FREE';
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
// 1. audit:impact-contracts before audit:shards on the same worker
// 2. verified file-size report availability for audit:file-size:from-report
function partitionRegularAudits(regularTasks, workerCount, hasLocalFileSizeReport) {
  const ordered = [...regularTasks];
  const impactIdx = ordered.findIndex((t) => t.scriptName === AUDIT_IMPACT_CONTRACTS);
  const shardsIdx = ordered.findIndex((t) => t.scriptName === AUDIT_SHARDS);
  const pairedGroup = (impactIdx >= 0 && shardsIdx >= 0) ?
    [ordered[impactIdx], ordered[shardsIdx]] : null;
  const bucketCount = Math.max(1, Math.min(workerCount, ordered.length));
  const buckets = Array.from({length: bucketCount}, () => []);
  let cursor = 0;
  if (pairedGroup) {
    buckets[0].push(...pairedGroup);
    cursor = bucketCount > 1 ? 1 : 0;
  }
  for (const task of ordered) {
    if (pairedGroup && (task === pairedGroup[0] || task === pairedGroup[1])) continue;
    buckets[cursor % bucketCount].push(task);
    cursor += 1;
  }
  return buckets.filter((b) => b.length > 0).map((tasks, index) => {
    const needsFileSizeReport = tasks.some((t) => t.scriptName === AUDIT_FILE_SIZE_FROM_REPORT);
    const needsImportGraph = tasks.some(
      (t) => t.scriptName === AUDIT_IMPACT_CONTRACTS || t.scriptName === AUDIT_SHARDS,
    );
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
  checkFileSizeReport = readCurrentMetricReport,
}) {
  const range = resolvedCheckRange(null, env, root);
  const session = await prepareFleetSessionCached({
    root, base: range.base, env, call, ...sessionCacheOptions(env),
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
  const checkBaseEnv = range.base ? {LAGRANGE_CHECK_BASE: range.base} : {};
  const identity = dispatchIdentityFromEnv(env);
  const serialWorker = selectPreferredWorker(session.workers);

  for (const serialScript of serialFirstScripts) {
    const parentIndex = owed.indexOf(serialScript);
    if (parentIndex < 0) continue;
    const outcome = await runFleetJob({
      worker: serialWorker, root, sha: session.head, tree: session.tree,
      base: range.base, stage: STAGE.STATIC_SERIAL, invocationId: `static:${serialScript}`,
      commands: [{
        id: serialScript, executable: EXEC.NPM, argv: [EXEC.NPM_RUN, EXEC.NPM_SILENT, serialScript],
      }],
      env: checkBaseEnv, ledgerEnv: env, prepareImportGraph: false, ...identity, call,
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
    base: range.base, failFast: fastFail, ...identity, env, call,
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
  root, env = process.env, command, timeoutMs = null, call = undefined,
}) {
  const spec = manifestCommandRequirements(command.id);
  if (!spec) return null;
  const range = resolvedCheckRange(null, env, root);
  const session = await prepareFleetSessionCached({
    root, base: range.base, env, call, ...sessionCacheOptions(env),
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
  const chosen = selectPreferredWorker(eligible, {
    preferHighHeadroom: command.id === MANIFEST_ID.MODEL_CONTRACTS,
  });
  const relayArtifacts = command.id === MANIFEST_ID.OWNER_DEBT &&
    Array.isArray(command.argv) && command.argv.includes(REFRESH_IMPORT_GRAPH_ONLY_FLAG) ?
    [IMPORT_GRAPH_REL] : [...spec.relayArtifacts];
  const outcome = await runFleetJob({
    worker: chosen, root, sha: session.head, tree: session.tree, base: range.base,
    stage: STAGE.MANIFEST, invocationId: `manifest:${command.id}`,
    commands: [{
      id: command.id, executable: command.executable, argv: command.argv, timeoutMs: effectiveMs,
    }],
    env: {
      FORCE_COLOR: EXEC.FORCE_COLOR_OFF,
      ...(range.base ? {LAGRANGE_CHECK_BASE: range.base} : {}),
      ...(env.LAGRANGE_RETRY_FAILED_ONCE ?
        {LAGRANGE_RETRY_FAILED_ONCE: env.LAGRANGE_RETRY_FAILED_ONCE} : {}),
    },
    prepareImportGraph: spec.prepareImportGraph,
    relayArtifacts,
    timeoutSeconds: Math.ceil(effectiveMs / MS_PER_SECOND),
    ...dispatchIdentityFromEnv(env), ledgerEnv: env, call,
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
  prepareImportGraph = false, call = undefined,
}) {
  const range = resolvedCheckRange(null, env, root);
  const session = await prepareFleetSessionCached({
    root, base: range.base, env, call, ...sessionCacheOptions(env),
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
  const chosen = selectPreferredWorker(eligible, {
    preferHighHeadroom: Boolean(requirements.requireMovielens),
  });
  const outcome = await runFleetJob({
    worker: chosen, root, sha: session.head, tree: session.tree, base: range.base,
    stage, invocationId, commands: [{id: invocationId, executable, argv}],
    env: range.base ? {LAGRANGE_CHECK_BASE: range.base} : {},
    prepareImportGraph, timeoutSeconds, ...dispatchIdentityFromEnv(env), ledgerEnv: env, call,
  });
  const r = outcome.results[0];
  if (r?.stdout) process.stdout.write(r.stdout);
  if (r?.stderr) process.stderr.write(r.stderr);
  if (!outcome.ok && outcome.error) process.stderr.write(`${outcome.error}${NEWLINE}`);
  return outcome.ok ? 0 : (outcome.exitCode || 1);
}

function isProvenBusyOutcome(outcome) {
  if (!outcome || outcome.ok) return false;
  if (outcome.failureClass === NATIVE_FAILURE_CLASS.PROVEN_BUSY &&
      outcome.busyVerified === true) {
    return true;
  }
  return classifyNativeFailure({
    envelope: outcome.envelope ?? null,
    terminal: outcome.terminal ?? null,
    error: outcome.error ? {message: outcome.error} : null,
  }).kind === NATIVE_FAILURE_CLASS.PROVEN_BUSY;
}

async function pickPredecessorBusyPeer(
  machines, files, byFile, tried, {call, env, contract = null},
) {
  const eligible = machines.filter((m) =>
    !tried.has(m.name) && files.every((file) => machineFitsCost(m, byFile.get(file))));
  if (eligible.length === 0) return null;
  try {
    const live = await observeNativeFleet({call, env, contract});
    const byHost = new Map(live.hosts.map((h) => [h.host, h]));
    const ready = eligible.filter((m) => {
      const h = byHost.get(m.name);
      return h && h.scope === OBSERVE_SCOPE.MEASURED && h.eligible;
    });
    const free = ready.filter((m) => byHost.get(m.name)?.occupancy?.state === OCC_FREE);
    return selectPreferredWorker(free.length > 0 ? free : ready);
  } catch {
    return null;
  }
}

async function runProofCheckoutPreparationOnFleet({
  root, env = process.env, call = undefined,
}) {
  const range = resolvedCheckRange(null, env, root);
  const session = await prepareFleetSessionCached({
    root, base: range.base, env, call, ...sessionCacheOptions(env),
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
  const chosen = selectPreferredWorker(session.workers);
  const outcome = await runFleetJob({
    worker: chosen, root, sha: session.head, tree: session.tree, base: range.base,
    stage: STAGE.PROOF_CHECKOUT, invocationId: BRIDGE_INVOCATION.PREPARE_PROOF_CHECKOUT,
    commands, env: range.base ? {LAGRANGE_CHECK_BASE: range.base} : {},
    relayArtifacts: [IMPORT_GRAPH_REL],
    timeoutSeconds: DEFAULT_SINGLE_TIMEOUT_SECONDS,
    ...dispatchIdentityFromEnv(env), ledgerEnv: env, call,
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

function buildPredecessorBatchSpec(ctx, machine, files) {
  const seq = (ctx.hostBatchSeq.get(machine.name) || 0) + 1;
  ctx.hostBatchSeq.set(machine.name, seq);
  const invId = seq === 1 ? `predecessor-base-${machine.name}` :
    `predecessor-base-${machine.name}-b${seq}`;
  const jobsCap = remoteWorkerJobsCap(machine) ?? 1;
  const machineFactor = machine.factor ?? 1;
  const uid = randomUUID().slice(0, UUID_PREFIX_LEN);
  const relayFile = path.join(
    os.tmpdir(),
    `lagrange-pred-${machine.name}-${seq}-${process.pid}-${uid}.ndjson`,
  );
  ctx.tmpRelays.push(relayFile);
  ctx.write(
    `[predecessor-fleet] dispatching intact base ${ctx.shortBase} on ${machine.name}: ` +
    `${files.length} test(s) (jobsCap=${jobsCap}, factor=${machineFactor})`,
  );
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
      LAGRANGE_CHECK_BASE: ctx.predecessorBase,
      LAGRANGE_RETRY_FAILED_ONCE: ctx.env.LAGRANGE_RETRY_FAILED_ONCE || EXEC.RETRY_ON,
      LAGRANGE_LANE_JOBS_CAP: String(jobsCap),
      LAGRANGE_TEST_MACHINE_FACTOR: String(machineFactor),
    },
    prepareImportGraph: true, extractPredecessorBase: true,
    relayArtifacts: [PRED_SECTIONS_REMOTE],
    artifactDestinations: {[PRED_SECTIONS_REMOTE]: relayFile},
    timeoutSeconds: Math.max(
      PREDECESSOR_MIN_TIMEOUT_S,
      Math.min(PREDECESSOR_MAX_TIMEOUT_S, files.length * PREDECESSOR_PER_FILE_S),
    ),
    ...ctx.identity, ledgerEnv: ctx.env, call: ctx.call, contract: ctx.contract,
  };
}

async function dispatchPredecessorBatch(ctx, machine, files, tried, busyRetries, startedAtMs) {
  const outcome = await runFleetJob(buildPredecessorBatchSpec(ctx, machine, files));
  if (isProvenBusyOutcome(outcome)) {
    tried.add(machine.name);
    const underCap = busyRetries < MAX_BUSY_RETRIES_PER_TASK &&
      (Date.now() - startedAtMs) < MAX_BUSY_QUEUE_WAIT_MS;
    const peer = underCap ? await pickPredecessorBusyPeer(
      ctx.machines, files, ctx.byFile, tried,
      {call: ctx.call, env: ctx.env, contract: ctx.contract},
    ) : null;
    if (peer) {
      return dispatchPredecessorBatch(ctx, peer, files, tried, busyRetries + 1, startedAtMs);
    }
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
    tmpRelays: [], unprovedOutstanding: [], hostBatchSeq: new Map(), firstFailedExit: 0,
  };
  try {
    const pending = await runBatches({
      shards, costs, fits: machineFitsCost, jobsOn: machineJobsOn,
      setupMs: DEFAULT_REMOTE_SETUP_MS,
      run: (batch) => dispatchPredecessorBatch(
        ctx, batch.machine, batch.files, new Set(), 0, Date.now(),
      ),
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
