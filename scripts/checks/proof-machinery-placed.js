#!/usr/bin/env node

// Predecessor-staged distributed execution for proof-machinery ranges whose
// execution closure changed between `base` and `HEAD`.
//
// Security invariant ("a new gate must not authorize itself"):
// Zero bytes of the candidate's `run-classified-test-files.js`,
// `run-test-files.js`, `test-execution-report.js`, `placement-worker.js`,
// `test-resource-classification-prerequisites.js`, or
// `generate-global-owner-debt-inventory.js` execute on either the controller
// or any remote lab host. All planning, prerequisite probing, execution,
// worker supervision, and execution-report section writes are loaded strictly
// from `predDir` (extracted from `base`) and fail closed if absent.

import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {text as readStreamText} from 'node:stream/consumers';
import {fileURLToPath, pathToFileURL} from 'node:url';

import {
  PLACEMENT_CHILD_ENV,
  PLACEMENT_CHILD_VALUE,
  resolveControllerThermalCap,
  withControllerThermalLaneCap,
} from '../lab/placement-policy.js';
import {detectEfficiencyCores, wrapWithCpuAffinity} from '../lab/controller-affinity.js';
import {LANE_JOBS_CAP_ENV} from './test-resource-classification-constants.js';
import {assertExactPredecessorBaseSha} from '../lab/placement-predecessor-script.js';
import {placementDeps, runPlacedTestFiles} from '../lab/probe.js';
import {applyPlacementNiceLevel, killGroup} from '../lab/process.js';
import {subreaperPythonScript} from '../lab/subreaper-launch.js';
import {WORKER_STOP_PIPE_ENV} from '../test-dispatch-gate.js';
import {spawnGit} from './git-invocation.js';
import {gitProcessEnvironment} from './git-process-environment.js';

const UTF8 = 'utf8';
const NEWLINE = '\n';
const EXIT_SUCCESS = 0;
const EXIT_FAILURE = 1;
const STAMP_RADIX = 36;
const LINE_SPLIT = /\r?\n/u;
const REQUIRED_PRED_EXPORTS = Object.freeze({
  RUNNER: Object.freeze(['planClassifiedTestFiles', 'estimateFileCosts', 'lastResultsRoots']),
  PREREQUISITES: Object.freeze([
    'prepareSelectedObligations', 'isMachineWideRefusal', 'refusalsFor', 'reportRefusals',
  ]),
  REQUIREMENTS: Object.freeze(['PlacementRefusal']),
  REPORT: Object.freeze(['appendExecutionSection']),
});
const USAGE_ERROR = 'proof-machinery-placed: requires --base, --pred-dir, --root and --sha\n';
const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayMap = Function.call.bind(Array.prototype.map);
const stringSplit = Function.call.bind(String.prototype.split);
const stringIncludes = Function.call.bind(String.prototype.includes);
const stringTrim = Function.call.bind(String.prototype.trim);
const regExpTest = Function.call.bind(RegExp.prototype.test);
const DRIVER_FILE_PREFIX = 'predecessor-driver-';
const DRIVER_FILE_SUFFIX = '.mjs';
const LIST_FILE_PREFIX = 'predecessor-files-';
const LIST_FILE_SUFFIX = '.list';
const LOG_PARENT = path.join('test-output', 'placement');
const LEAF_RUNNER = 'scripts/run-test-files.js';
const CLASSIFIED_RUNNER = 'scripts/run-classified-test-files.js';
const PREREQUISITES_MODULE = 'scripts/checks/test-resource-classification-prerequisites.js';
const REQUIREMENTS_MODULE = 'scripts/checks/test-resource-classification-requirements.js';
const REPORT_MODULE = 'scripts/test-execution-report.js';
const DISPATCH_GATE_MODULE = 'scripts/test-dispatch-gate.js';
const ADMIT_FILE_TOKEN = 'dispatchGate.admitFile';
const ADMIT_BOUNDS_CHECK_TOKEN = 'nextFileIndex >= fileCount';
const SERIAL_REMOTE_LANE_CAP = 1;
const TAP_RESULTS_DIR = '.tap/test-results';
const TAP_RESULT_EXT = '.tap';
const TAP_GREEN_LINE = /^ok /mu;
const TAP_RED_LINE = /^not ok /mu;
const PREDECESSOR_ARCHIVE_PATHS = Object.freeze(['package.json', 'scripts', 'src']);
const OPTIONAL_ARCHIVE_PATHS = Object.freeze([
  'examples/service-data-affinity',
  'eslint.config.js',
]);
const GIT_LIST_TREE = Object.freeze(['ls-tree', '-r', '-z', '--name-only']);
const PATHSPEC_SEPARATOR = '--';
const CLI_FLAG = Object.freeze({
  BASE: '--base',
  PRED_DIR: '--pred-dir',
  ROOT: '--root',
  SHA: '--sha',
});
const STDIO_INHERIT = 'inherit';
const STDIO_IGNORE = 'ignore';
const STDIO_PIPE = 'pipe';
const STREAM_OUT = 'out';
const STREAM_ERR = 'err';
const CHILD_EVENT = Object.freeze({ERROR: 'error', EXIT: 'exit', CLOSE: 'close', DATA: 'data'});
const PLACEMENT_ENV = 'LAGRANGE_PLACEMENT';
const PLACEMENT_LOCAL = 'local';

// Self-contained ESM shard driver executed under `base`'s placement-worker.js
// on remote lab hosts and inside a detached child on the controller. It loads
// ONLY `base`'s classified runner and leaf runner from `predDir` and runs them
// against the candidate checkout `wtDir`.
const PREDECESSOR_SHARD_DRIVER_SOURCE = [
  'import {spawnSync} from \'node:child_process\';',
  'import fs from \'node:fs\';',
  'import path from \'node:path\';',
  'import process from \'node:process\';',
  'import {pathToFileURL} from \'node:url\';',
  '',
  'const [predDir, wtDir, listFile] = process.argv.slice(2);',
  `const LEAF = ${JSON.stringify(LEAF_RUNNER)};`,
  `const SUBREAPER = ${JSON.stringify(subreaperPythonScript())};`,
  `const STOP_PIPE_ENV = ${JSON.stringify(WORKER_STOP_PIPE_ENV)};`,
  'const USE_SUBREAPER = process.platform === \'linux\' && process.ppid === 1 && ' +
    'Boolean(process.env[STOP_PIPE_ENV]);',
  'const leafPath = path.join(predDir, LEAF);',
  'const files = fs.readFileSync(listFile, \'utf8\')',
  '  .split(/\\r?\\n/u).map((line) => line.trim()).filter(Boolean);',
  'const runner = await import(',
  `  pathToFileURL(path.join(predDir, ${JSON.stringify(CLASSIFIED_RUNNER)})).href,`,
  ');',
  'const status = runner.runClassifiedTestFiles(files, {',
  '  root: wtDir,',
  '  env: process.env,',
  '  spawn: (command, args, options) => {',
  '    if (args[0] !== LEAF) throw new Error(`unexpected predecessor leaf: ${args[0]}`);',
  '    const leafArgs = [leafPath, ...args.slice(1)];',
  '    if (USE_SUBREAPER) {',
  '      return spawnSync(\'python3\', [\'-c\', SUBREAPER, command, ...leafArgs], options);',
  '    }',
  '    return spawnSync(command, leafArgs, options);',
  '  },',
  '  write: (text) => process.stdout.write(text),',
  '});',
  'process.exitCode = typeof status === \'number\' ? status : 1;',
  '',
].join(NEWLINE);

let localDriverSeq = 0;

function archivePathsForBase(root, base) {
  const paths = [...PREDECESSOR_ARCHIVE_PATHS];
  for (const optional of OPTIONAL_ARCHIVE_PATHS) {
    const listed = spawnGit([...GIT_LIST_TREE, base, PATHSPEC_SEPARATOR, optional],
      {cwd: root, encoding: UTF8, env: gitProcessEnvironment()});
    if (listed.status === EXIT_SUCCESS && stringTrim(String(listed.stdout ?? '')).length > 0) {
      paths.push(optional);
    }
  }
  return paths;
}

function exitOf(child) {
  return new Promise((resolve) => {
    child.on(CHILD_EVENT.ERROR, () => resolve(null));
    child.on(CHILD_EVENT.EXIT, (code) => resolve(code));
  });
}

function hasExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

function writeLocalShardInputs(root, files) {
  const workDir = path.join(root, LOG_PARENT);
  fs.mkdirSync(workDir, {recursive: true});
  localDriverSeq += 1;
  const stamp = `${process.pid}-${Date.now().toString(STAMP_RADIX)}-${localDriverSeq}`;
  const driverFile = path.join(workDir, `${DRIVER_FILE_PREFIX}${stamp}${DRIVER_FILE_SUFFIX}`);
  const listFile = path.join(workDir, `${LIST_FILE_PREFIX}${stamp}${LIST_FILE_SUFFIX}`);
  fs.writeFileSync(driverFile, PREDECESSOR_SHARD_DRIVER_SOURCE, UTF8);
  fs.writeFileSync(listFile, arrayJoin(files, NEWLINE) + NEWLINE, UTF8);
  return {driverFile, listFile};
}

function localChildEnv(env, laneJobsCap = null) {
  const base = {
    ...env,
    [PLACEMENT_ENV]: PLACEMENT_LOCAL,
    [PLACEMENT_CHILD_ENV]: PLACEMENT_CHILD_VALUE,
  };
  if (Number.isInteger(laneJobsCap) && laneJobsCap > 0) {
    return {...base, [LANE_JOBS_CAP_ENV]: String(laneJobsCap)};
  }
  return withControllerThermalLaneCap(base);
}

function streamChildLines(stream, channel, onLine) {
  let pending = '';
  stream.setEncoding(UTF8);
  stream.on(CHILD_EVENT.DATA, (chunk) => {
    pending += chunk;
    const parts = stringSplit(pending, LINE_SPLIT);
    pending = parts.pop() ?? '';
    for (let index = 0; index < parts.length; index += 1) onLine(channel, parts[index]);
  });
  stream.on(CHILD_EVENT.CLOSE, () => {
    if (pending.length > 0) onLine(channel, pending);
  });
}

function closeOf(child) {
  return new Promise((resolve) => {
    child.on(CHILD_EVENT.ERROR, () => resolve(null));
    child.on(CHILD_EVENT.CLOSE, (code) => resolve(code));
  });
}

function spawnPredecessorLocalChild({
  predDir, root, files, env, envOverrides = null, laneJobsCap = null,
  pinEfficiencyCores = false, onLine = null,
}) {
  const {driverFile, listFile} = writeLocalShardInputs(root, files);
  const rawArgs = [driverFile, predDir, root, listFile];
  const launch = pinEfficiencyCores ?
    wrapWithCpuAffinity(process.execPath, rawArgs, detectEfficiencyCores()) :
    {executable: process.execPath, argv: rawArgs};
  const out = onLine ? STDIO_PIPE : STDIO_INHERIT;
  const effectiveEnv = envOverrides ? {...env, ...envOverrides} : env;
  const child = spawn(launch.executable, launch.argv, {
    cwd: root,
    env: localChildEnv(effectiveEnv, laneJobsCap),
    stdio: [STDIO_IGNORE, out, out],
    detached: true,
  });
  applyPlacementNiceLevel(child);
  if (onLine) {
    streamChildLines(child.stdout, STREAM_OUT, onLine);
    streamChildLines(child.stderr, STREAM_ERR, onLine);
  }
  const cleanup = () => {
    fs.rmSync(driverFile, {force: true});
    fs.rmSync(listFile, {force: true});
  };
  return {
    done: (onLine ? closeOf(child) : exitOf(child)).then((status) => {
      cleanup();
      return status ?? EXIT_FAILURE;
    }),
    abort: () => {
      if (!hasExited(child)) killGroup(child);
      cleanup();
    },
    group: child.pid,
  };
}

function runPredecessorLocalSync({predDir, root, files, env}) {
  const {driverFile, listFile} = writeLocalShardInputs(root, files);
  try {
    const res = spawnSync(process.execPath, [driverFile, predDir, root, listFile], {
      cwd: root,
      env: localChildEnv(env),
      stdio: [STDIO_IGNORE, STDIO_INHERIT, STDIO_INHERIT],
    });
    return typeof res.status === 'number' ? res.status : EXIT_FAILURE;
  } finally {
    fs.rmSync(driverFile, {force: true});
    fs.rmSync(listFile, {force: true});
  }
}

async function importPredModule(predDir, relativePath, requiredExports) {
  const mod = await import(pathToFileURL(path.join(predDir, relativePath)).href);
  for (const name of requiredExports) {
    if (typeof mod[name] !== 'function') {
      throw new Error(`predecessor module ${relativePath} missing required export '${name}'`);
    }
  }
  return mod;
}

async function loadStrictPredecessorModules(predDir) {
  const [runner, prerequisites, requirements, report] = await Promise.all([
    importPredModule(predDir, CLASSIFIED_RUNNER, REQUIRED_PRED_EXPORTS.RUNNER),
    importPredModule(predDir, PREREQUISITES_MODULE, REQUIRED_PRED_EXPORTS.PREREQUISITES),
    importPredModule(predDir, REQUIREMENTS_MODULE, REQUIRED_PRED_EXPORTS.REQUIREMENTS),
    importPredModule(predDir, REPORT_MODULE, REQUIRED_PRED_EXPORTS.REPORT),
  ]);
  return {runner, prerequisites, requirements, report};
}

function withRequirements(costs, requires) {
  return arrayMap(costs, (cost) => ({...cost, requires: requires[cost.file] ?? []}));
}

/**
 * Execute `files` across the home-lab fleet using ONLY `base`'s extracted
 * machinery (`predDir` on controller, `git archive base` on each remote host)
 * against the clean candidate checkout at `root` (`sha`).
 * @param {string[]} files
 * @param {{base: string, predDir: string, root: string, sha: string,
 *   env?: Object, write?: Function, placement?: Object}} options
 * @return {Promise<number>}
 */
function predecessorNeedsSerialCap(predDir) {
  const gateFile = path.join(predDir, DISPATCH_GATE_MODULE);
  if (!fs.existsSync(gateFile)) return false;
  const source = fs.readFileSync(gateFile, UTF8);
  return stringIncludes(source, ADMIT_FILE_TOKEN) &&
    !stringIncludes(source, ADMIT_BOUNDS_CHECK_TOKEN);
}

function hasGreenTapResult(resultsRoots, file) {
  for (let index = 0; index < resultsRoots.length; index += 1) {
    const tapPath = path.join(resultsRoots[index], TAP_RESULTS_DIR, file + TAP_RESULT_EXT);
    if (!fs.existsSync(tapPath)) continue;
    const output = fs.readFileSync(tapPath, UTF8);
    return regExpTest(TAP_GREEN_LINE, output) && !regExpTest(TAP_RED_LINE, output);
  }
  return false;
}

function withRemoteSerialCap(discover, serialCap) {
  if (!serialCap) return discover;
  const capOne = (machine) => (machine.controller ? machine :
    {...machine, laneJobsCap: SERIAL_REMOTE_LANE_CAP});
  return async (sha) => {
    const fleet = await discover(sha);
    return {
      ...fleet,
      machines: arrayMap(fleet.machines ?? [], capOne),
      held: arrayMap(fleet.held ?? [], capOne),
    };
  };
}

export async function runPredecessorStagedPlacedFiles(files, {
  base, predDir, root, sha, env = process.env,
  write = (line) => process.stdout.write(`${line}${NEWLINE}`),
  placement = {},
}) {
  assertExactPredecessorBaseSha(base);
  const {runner, prerequisites, requirements, report} =
    await loadStrictPredecessorModules(predDir);
  const prepared = prerequisites.prepareSelectedObligations(files, {root});
  const wide = arrayFilter(prepared.refusals, prerequisites.isMachineWideRefusal);
  if (wide.length > 0) {
    return prerequisites.reportRefusals((text) => process.stdout.write(text), wide);
  }
  const predecessor = {
    base,
    archivePaths: archivePathsForBase(root, base),
    driverSource: PREDECESSOR_SHARD_DRIVER_SOURCE,
    serialCap: predecessorNeedsSerialCap(predDir),
  };
  const runLocal = (planned) => {
    const refused = prerequisites.refusalsFor(prepared.refusals, planned);
    return refused.length > 0 ?
      prerequisites.reportRefusals((text) => process.stdout.write(text), refused) :
      runPredecessorLocalSync({predDir, root, files: planned, env});
  };
  const runLocalChild = (planned, childOptions = {}) => {
    const refused = prerequisites.refusalsFor(prepared.refusals, planned);
    if (refused.length > 0) {
      return {done: Promise.resolve(
        prerequisites.reportRefusals((text) => process.stdout.write(text), refused),
      )};
    }
    return spawnPredecessorLocalChild({
      predDir, root, files: planned, env,
      envOverrides: childOptions.env ?? null,
      laneJobsCap: childOptions.laneJobsCap ?? null,
      pinEfficiencyCores: Boolean(childOptions.pinEfficiencyCores),
      onLine: childOptions.onLine ?? null,
    });
  };
  const controllerCap = resolveControllerThermalCap({env});
  const baseDeps = placementDeps({
    root,
    env,
    controllerCap,
    controllerCapability: prepared.capability,
    planCosts: (planned) => withRequirements(
      runner.estimateFileCosts(
        runner.planClassifiedTestFiles(root, planned),
        runner.lastResultsRoots(root),
      ),
      prepared.requires,
    ),
    runLocal,
    lastGreen: (file) => hasGreenTapResult(runner.lastResultsRoots(root), file),
    predecessor,
  });
  const merged = {
    ...baseDeps,
    commitAt: () => sha,
    runLocalChild,
    appendExecutionSection: report.appendExecutionSection,
    write,
    ...placement,
  };
  merged.discover = withRemoteSerialCap(merged.discover, predecessor.serialCap);
  try {
    return await runPlacedTestFiles(files, merged);
  } catch (error) {
    if (!(error instanceof requirements.PlacementRefusal)) throw error;
    return prerequisites.reportRefusals((text) => process.stdout.write(text), error.refusals);
  }
}

function parseCliArgs(argv) {
  const parsed = {};
  for (let index = 0; index + 1 < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === CLI_FLAG.BASE) parsed.base = value;
    else if (flag === CLI_FLAG.PRED_DIR) parsed.predDir = value;
    else if (flag === CLI_FLAG.ROOT) parsed.root = value;
    else if (flag === CLI_FLAG.SHA) parsed.sha = value;
  }
  return parsed;
}

async function main() {
  const {base, predDir, root, sha} = parseCliArgs(process.argv.slice(2));
  if (!base || !predDir || !root || !sha) {
    process.stderr.write(USAGE_ERROR);
    process.exitCode = EXIT_FAILURE;
    return;
  }
  const rawLines = stringSplit(await readStreamText(process.stdin), LINE_SPLIT);
  const files = arrayFilter(arrayMap(rawLines, (line) => stringTrim(line)), Boolean);
  if (files.length === 0) {
    process.exitCode = EXIT_SUCCESS;
    return;
  }
  process.exitCode = await runPredecessorStagedPlacedFiles(files, {base, predDir, root, sha});
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}

export {PREDECESSOR_SHARD_DRIVER_SOURCE};
