#!/usr/bin/env node

// Phase B runner. Drives TLC over the ActiveGate TLA+ spec in both
// configurations and emits *.model.report.json evidence artifacts alongside
// the fast-check reports, so the Phase C summarizer treats both checkers
// uniformly.
//
// Inverted expectations:
//   route config -> EventuallyConverged must HOLD  (TLC exit 0).
//   stall config -> EventuallyConverged must FAIL  (TLC reports the
//                   oscillation as a liveness counterexample, exit != 0).
// The script exits 0 only when both expectations are met. TLC is fetched on
// demand if tools/tla2tools.jar is absent (override with TLA_TOOLS_JAR).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {createHash, randomBytes} from 'node:crypto';
import {spawn, spawnSync} from 'node:child_process';
import https from 'node:https';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {CONFIGS} from './model-tlc-configs.js';
import {
  TLC_NO_ERROR_VERDICT,
  TLA_NO_DOWNLOAD_ENV,
  TLA_TOOLS_JAR_SHA256,
} from './model-tlc-constants.js';
import {deterministicTlcOutputTail} from './model-tlc-output-tail.js';
import {spawnGit} from './checks/git-invocation.js';
import {gitProcessEnvironment} from './checks/git-process-environment.js';
import {
  HEADROOM,
  THERMAL_REFUSAL_EXIT,
  THERMAL_SKIP_ENV,
  THERMAL_STATE,
  formatThermalOutcome,
  readThermalHeadroom,
  waitForThermalHeadroomAsync,
} from './checks/wait-for-thermal-headroom.js';
import {resolveThermalConcurrency} from './checks/thermal-watchdog.js';

const JAR_PATH = process.env.TLA_TOOLS_JAR ||
  path.resolve('tools', 'tla2tools.jar');
const JAR_URL =
  'https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar';
const REPORTS_DIR = path.resolve('test-output', 'reports');
const META_ROOT = path.resolve('test-output', 'tlc');
const CONTRACT_EVIDENCE_DIR =
  path.resolve('architecture', 'contracts', 'evidence');
const MODE_ARGUMENT = '--mode';
const INVOCATION_LOG_ENV = 'MODEL_TLC_INVOCATION_LOG';
const MAX_PARALLEL_TLC_WORKERS = 4;
const SERIAL_TLC_WORKERS = 1;
const JAVA_MAXIMUM_HEAP_FLAG = '-Xmx512m';
const IGNORE_STREAM_MODE = 'ignore';
const PIPE_STREAM_MODE = 'pipe';
const TLC_STREAM_MODES = Object.freeze([
  IGNORE_STREAM_MODE,
  PIPE_STREAM_MODE,
  PIPE_STREAM_MODE,
]);
const UTF_EIGHT_ENCODING = 'utf8';
const DATA_EVENT = 'data';
const ERROR_EVENT = 'error';
const CLOSE_EVENT = 'close';
const FINISH_EVENT = 'finish';
const DUPLICATE_MODE_PROBLEM =
  'model-tlc: --mode may be provided exactly once';
const MISSING_MODE_PROBLEM =
  'model-tlc: --mode requires one registered mode value';
const UNEXPECTED_ARGUMENT_PREFIX = 'model-tlc: unexpected argument: ';
const UNKNOWN_MODE_PREFIX = 'model-tlc: unknown registered mode: ';
const OPTION_PREFIX = '--';
const NEWLINE = '\n';
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const NO_REUSE_ENV = 'LAGRANGE_TLC_NO_REUSE';
const DISABLED_ENV_VALUE = '1';
const JAVA_BINARY = 'java';
const JAVA_VERSION_FLAG = '-version';
const GIT_COMMON_DIR_ARGS = Object.freeze(['rev-parse', '--git-common-dir']);
const TLC_RECEIPT_DIR = 'lagrange-tlc-receipts';
const TLC_RECEIPT_SCHEMA = 'tlc-evidence-receipt-v1';
const TLC_REPORT_SCHEMA_VERSION = 'active-gate-model-report-v1';
const TLC_REPORT_SOURCE = 'tlc';
const TLC_RUNNER_SCRIPTS = Object.freeze([
  'model-tlc.js',
  'model-tlc-configs.js',
  'model-tlc-tail-configs.js',
  'model-tlc-constants.js',
  'model-tlc-output-tail.js',
]);
const SCRIPTS_PREFIX = 'scripts';
const REGISTERED_CONFIG_IDS = new Set(CONFIGS.map((config) => config.id));
const DIGEST_ALGORITHM = 'sha256';
const HEX_ENCODING = 'hex';
const SORT_LOCALE = 'en';
const POSIX_SEPARATOR = '/';
const TLA_EXTENSION = '.tla';
const CFG_EXTENSION = '.cfg';
const JSON_EXTENSION = '.json';
const TEMP_EXTENSION = '.tmp';
const RANDOM_SUFFIX_BYTES = 6;
const JSON_INDENT = 2;
const ZERO_EXIT = 0;
const EMPTY_STRING = '';
const REUSED_RECEIPT_SUFFIX = ' (reused verified receipt)';
const MISSING_JAVA_VERSION_ERROR =
  'model-tlc: javaVersion is required to compute TLC input digest';
const JAR_OFFLINE_MISSING_PREFIX =
  'model-tlc: tla2tools.jar is missing and network download is disabled: ';
const JAR_CHECKSUM_MISMATCH_PREFIX =
  'model-tlc: tla2tools.jar SHA-256 checksum mismatch for ';
const JAR_FETCH_PREFIX = 'Fetching tla2tools.jar -> ';

function modeArgumentIndexes(argv) {
  const indexes = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === MODE_ARGUMENT) indexes.push(index);
  }
  return indexes;
}

function selectedModeValue(argv, modeIndex) {
  const mode = argv[modeIndex + 1];
  if (typeof mode !== 'string' || mode.length === 0 ||
      mode.startsWith(OPTION_PREFIX)) {
    throw new Error(MISSING_MODE_PROBLEM);
  }
  return mode;
}

export function selectTlcConfigs(argv, configs = CONFIGS) {
  const modeIndexes = modeArgumentIndexes(argv);
  if (modeIndexes.length === 0) {
    if (argv.length > 0) {
      throw new Error(`${UNEXPECTED_ARGUMENT_PREFIX}${argv[0]}`);
    }
    return configs;
  }
  if (modeIndexes.length > 1) throw new Error(DUPLICATE_MODE_PROBLEM);

  const modeIndex = modeIndexes[0];
  const mode = selectedModeValue(argv, modeIndex);
  if (modeIndex !== 0 || argv.length !== 2) {
    const unexpected = modeIndex === 0 ? argv[2] : argv[0];
    throw new Error(`${UNEXPECTED_ARGUMENT_PREFIX}${unexpected}`);
  }

  const selected = configs.filter((config) => config.mode === mode);
  if (selected.length !== 1) {
    throw new Error(`${UNKNOWN_MODE_PREFIX}${mode}`);
  }
  return selected;
}

function download(url, dest) {
  return new Promise((resolve, reject) => {
    const request = (target, redirects) => {
      if (redirects > 5) {
        reject(new Error('too many redirects fetching tla2tools.jar'));
        return;
      }
      https.get(target, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          request(res.headers.location, redirects + 1);
          return;
        }
        if (res.statusCode !== 200) {
          reject(new Error(`unexpected status ${res.statusCode} fetching jar`));
          return;
        }
        const out = fs.createWriteStream(dest);
        res.pipe(out);
        out.on(FINISH_EVENT, () => out.close(resolve));
        out.on(ERROR_EVENT, reject);
      }).on(ERROR_EVENT, reject);
    };
    request(url, 0);
  });
}

export async function ensureJar({jarPath = JAR_PATH, env = process.env} = {}) {
  const noDownload = env?.[TLA_NO_DOWNLOAD_ENV] === DISABLED_ENV_VALUE;
  if (fs.existsSync(jarPath)) {
    if (noDownload) {
      const actual = sha256(fs.readFileSync(jarPath));
      if (actual !== TLA_TOOLS_JAR_SHA256) {
        throw new Error(
          `${JAR_CHECKSUM_MISMATCH_PREFIX}${jarPath}: ` +
          `expected ${TLA_TOOLS_JAR_SHA256}, got ${actual}`,
        );
      }
    }
    return jarPath;
  }
  if (noDownload) {
    throw new Error(
      `${JAR_OFFLINE_MISSING_PREFIX}${jarPath} ` +
      `(${TLA_NO_DOWNLOAD_ENV}=${DISABLED_ENV_VALUE})`,
    );
  }
  fs.mkdirSync(path.dirname(jarPath), {recursive: true});
  process.stderr.write(`${JAR_FETCH_PREFIX}${jarPath}${NEWLINE}`);
  await download(JAR_URL, jarPath);
  return jarPath;
}

export function tlcArguments(config, jar, metadir) {
  return [JAVA_MAXIMUM_HEAP_FLAG, '-cp', jar, 'tlc2.TLC', '-deadlock', '-metadir', metadir,
    '-config', config.cfg, config.module];
}

function runTlc(config) {
  const metadir = path.join(META_ROOT, config.id || config.mode);
  fs.mkdirSync(metadir, {recursive: true});
  return new Promise((resolve, reject) => {
    const child = spawn('java', tlcArguments(config, JAR_PATH, metadir), {stdio: TLC_STREAM_MODES});
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding(UTF_EIGHT_ENCODING);
    child.stderr.setEncoding(UTF_EIGHT_ENCODING);
    child.stdout.on(DATA_EVENT, (chunk) => {
      stdout += chunk;
    });
    child.stderr.on(DATA_EVENT, (chunk) => {
      stderr += chunk;
    });
    child.on(ERROR_EVENT, reject);
    child.on(CLOSE_EVENT, (code) => {
      resolve({exitCode: code, output: `${stdout}${stderr}`});
    });
  });
}

function cleanTraceArtifacts(modulePath) {
  const dir = path.dirname(modulePath);
  for (const entry of fs.readdirSync(dir)) {
    if (/_TTrace_.*\.(tla|bin)$/.test(entry)) {
      fs.rmSync(path.join(dir, entry), {force: true});
    }
  }
}

export function tlcWorkerCount(
  configCount,
  {env = process.env, reading = null, availableParallelism = os.availableParallelism()} = {},
) {
  if (env[INVOCATION_LOG_ENV] || configCount <= SERIAL_TLC_WORKERS) {
    return SERIAL_TLC_WORKERS;
  }
  const thermalReading = reading ?? (env[THERMAL_SKIP_ENV] ?
    {state: THERMAL_STATE.SKIPPED} : readThermalHeadroom({preferSysfs: true}));
  const thermalCap = resolveThermalConcurrency({
    reading: thermalReading,
    defaultMax: MAX_PARALLEL_TLC_WORKERS,
    measuredMax: SERIAL_TLC_WORKERS,
  });
  return Math.min(availableParallelism, thermalCap, configCount);
}

async function requireTlcThermalHeadroom({
  env = process.env,
  waitForThermal = waitForThermalHeadroomAsync,
  log = (line) => process.stderr.write(`${line}${NEWLINE}`),
} = {}) {
  const thermal = await waitForThermal({
    env,
    log,
    read: () => readThermalHeadroom({preferSysfs: true}),
  });
  if (thermal.outcome === HEADROOM.EXHAUSTED) {
    const error = new Error(formatThermalOutcome(thermal));
    error.exitCode = THERMAL_REFUSAL_EXIT;
    throw error;
  }
}

function groupConfigsByModuleDir(selectedConfigs) {
  const queues = new Map();
  for (let index = 0; index < selectedConfigs.length; index += 1) {
    const config = selectedConfigs[index];
    const dir = path.dirname(config.module);
    if (!queues.has(dir)) queues.set(dir, []);
    queues.get(dir).push({config, index});
  }
  return [...queues.values()];
}

export async function runSelectedTlcConfigs(selectedConfigs, {
  env = process.env,
  reading = null,
  waitForThermal = waitForThermalHeadroomAsync,
  runConfig = runTlc,
  cleanTrace = cleanTraceArtifacts,
  log = (line) => process.stderr.write(`${line}${NEWLINE}`),
} = {}) {
  const runs = new Array(selectedConfigs.length);
  const workerCount = tlcWorkerCount(selectedConfigs.length, {env, reading});
  const executeConfig = async (config, index) => {
    await requireTlcThermalHeadroom({env, waitForThermal, log});
    runs[index] = await runConfig(config);
    cleanTrace(config.module);
  };
  if (workerCount === SERIAL_TLC_WORKERS) {
    for (let index = 0; index < selectedConfigs.length; index += 1) {
      await executeConfig(selectedConfigs[index], index);
    }
    return runs;
  }
  const queues = groupConfigsByModuleDir(selectedConfigs);
  let nextQueue = 0;
  const runWorker = async () => {
    while (nextQueue < queues.length) {
      const queue = queues[nextQueue];
      nextQueue += 1;
      for (const {config, index} of queue) {
        await executeConfig(config, index);
      }
    }
  };
  await Promise.all(
    Array.from({length: Math.min(workerCount, queues.length)}, () => runWorker()),
  );
  return runs;
}

function interpret(config, run) {
  const noError = run.output.includes(TLC_NO_ERROR_VERDICT);
  const temporalViolated =
    /Temporal propert(?:y|ies)\b[\s\S]*violated/iu.test(run.output);
  const expectedFailureObserved = !config.expectConverged &&
    typeof config.expectedFailurePattern === 'string' &&
    run.output.includes(config.expectedFailurePattern);
  const converged = noError && !temporalViolated;
  const livenessHolds = converged;
  const expectationMet = config.expectConverged ?
    converged :
    !converged && expectedFailureObserved;
  return {
    converged,
    expectedFailureObserved,
    temporalViolated,
    livenessHolds,
    expectationMet,
  };
}

function buildTlcReport(config, run, verdict) {
  return {
    schemaVersion: TLC_REPORT_SCHEMA_VERSION,
    modelReport: true,
    source: TLC_REPORT_SOURCE,
    mode: config.mode,
    scenario: config.scenario,
    owner: config.owner,
    boundary: config.boundary,
    module: path.relative(process.cwd(), config.module),
    config: path.relative(process.cwd(), config.cfg),
    converged: verdict.converged,
    residual: verdict.converged ? 0 : 1,
    frontierCount: verdict.converged ? 0 : 1,
    livenessHolds: verdict.livenessHolds,
    expectConverged: config.expectConverged,
    expectedFailurePattern: config.expectedFailurePattern || null,
    expectedFailureObserved: verdict.expectedFailureObserved,
    expectationMet: verdict.expectationMet,
    temporalViolated: verdict.temporalViolated,
    exitCode: run.exitCode,
    outputTail: deterministicTlcOutputTail(run.output, verdict.converged),
  };
}

// The single report-rendering surface: one TLC run in, the complete report
// object out. Two runs with the same model outcome render byte-identical
// JSON (the tail owner strips every run-dependent line), which is what keeps
// the versioned evidence copies stable across re-runs.
export function renderTlcReport(config, run) {
  const verdict = interpret(config, run);
  return {verdict, report: buildTlcReport(config, run, verdict)};
}

function sha256(value) {
  return createHash(DIGEST_ALGORITHM).update(value).digest(HEX_ENCODING);
}

function normalizeRelativePath(root, filePath) {
  return path.relative(root, filePath).split(path.sep).join(POSIX_SEPARATOR);
}

function collectModelInputEntries(root, config) {
  const files = new Set([path.resolve(config.module), path.resolve(config.cfg)]);
  const moduleDir = path.dirname(path.resolve(config.module));
  for (const entry of fs.readdirSync(moduleDir, {withFileTypes: true})) {
    if (!entry.name.endsWith(TLA_EXTENSION) && !entry.name.endsWith(CFG_EXTENSION)) {
      continue;
    }
    const fullPath = path.join(moduleDir, entry.name);
    if (fs.statSync(fullPath).isFile()) {
      files.add(fullPath);
    }
  }
  return [...files]
    .map((filePath) => [
      normalizeRelativePath(root, filePath),
      sha256(fs.readFileSync(filePath)),
    ])
    .sort(([left], [right]) => left.localeCompare(right, SORT_LOCALE));
}

function collectRunnerScriptEntries(scriptsDir) {
  return TLC_RUNNER_SCRIPTS.map((name) => [
    `${SCRIPTS_PREFIX}${POSIX_SEPARATOR}${name}`,
    sha256(fs.readFileSync(path.join(scriptsDir, name))),
  ]);
}

export function computeTlcInputDigest(
  config,
  {root = process.cwd(), jarPath = JAR_PATH, javaVersion, scriptsDir = SCRIPT_DIR} = {},
) {
  if (typeof javaVersion !== 'string' || javaVersion.length === 0) {
    throw new Error(MISSING_JAVA_VERSION_ERROR);
  }
  const payload = {
    schema: TLC_RECEIPT_SCHEMA,
    modelFiles: collectModelInputEntries(root, config),
    runnerScripts: collectRunnerScriptEntries(scriptsDir),
    jarDigest: sha256(fs.readFileSync(jarPath)),
    javaVersion,
    contract: {
      id: config.id,
      mode: config.mode,
      scenario: config.scenario,
      owner: config.owner,
      boundary: config.boundary,
      expectConverged: config.expectConverged,
      expectedFailurePattern: config.expectedFailurePattern || null,
      report: config.report,
      module: normalizeRelativePath(root, config.module),
      cfg: normalizeRelativePath(root, config.cfg),
    },
  };
  return sha256(JSON.stringify(payload));
}

function resolveTlcReceiptsDir(root) {
  try {
    const result = spawnGit(GIT_COMMON_DIR_ARGS, {
      cwd: root,
      encoding: UTF_EIGHT_ENCODING,
      env: gitProcessEnvironment(),
    });
    if (result.error || result.status !== ZERO_EXIT) return null;
    const output = String(result.stdout || EMPTY_STRING).trim();
    if (!output) return null;
    return path.join(path.resolve(root, output), TLC_RECEIPT_DIR);
  } catch {
    return null;
  }
}

function readLiveJavaVersion() {
  const result = spawnSync(JAVA_BINARY, [JAVA_VERSION_FLAG], {
    encoding: UTF_EIGHT_ENCODING,
  });
  if (result.error || result.status !== ZERO_EXIT) return null;
  const combined = `${result.stdout || EMPTY_STRING}${result.stderr || EMPTY_STRING}`.trim();
  return combined.length > 0 ? combined : null;
}

function createTlcReuseContext(root, jarPath, env = process.env) {
  if (env[INVOCATION_LOG_ENV] || env[NO_REUSE_ENV] === DISABLED_ENV_VALUE) {
    return null;
  }
  const receiptsDir = resolveTlcReceiptsDir(root);
  if (!receiptsDir) return null;
  const javaVersion = readLiveJavaVersion();
  if (!javaVersion) return null;
  return {root, jarPath, javaVersion, receiptsDir, scriptsDir: SCRIPT_DIR};
}

function receiptPathForConfig(receiptsDir, config) {
  if (!receiptsDir || !REGISTERED_CONFIG_IDS.has(config.id)) return null;
  return path.join(receiptsDir, `${config.id}${JSON_EXTENSION}`);
}

function hasPassingReceiptVerdict(verdict, report) {
  if (!verdict || typeof verdict !== 'object') return false;
  if (!report || typeof report !== 'object') return false;
  return verdict.expectationMet === true && report.expectationMet === true;
}

function matchesReceiptOutcome(verdict, report, config) {
  const expectedPattern = config.expectedFailurePattern || null;
  const expectedFailureSatisfied =
    config.expectConverged || report.expectedFailureObserved === true;
  const expectedFields = [
    [verdict.converged, report.converged],
    [verdict.livenessHolds, report.livenessHolds],
    [verdict.temporalViolated, report.temporalViolated],
    [verdict.expectedFailureObserved, report.expectedFailureObserved],
    [report.schemaVersion, TLC_REPORT_SCHEMA_VERSION],
    [report.source, TLC_REPORT_SOURCE],
    [report.mode, config.mode],
    [report.owner, config.owner],
    [report.boundary, config.boundary],
    [report.scenario, config.scenario],
    [report.expectConverged, config.expectConverged],
    [report.converged, config.expectConverged],
    [report.expectedFailurePattern, expectedPattern],
    [expectedFailureSatisfied, true],
  ];
  return expectedFields.every(([actual, expected]) => actual === expected);
}

function readVerifiedTlcReceipt(receiptPath, config, inputDigest) {
  if (!receiptPath) return null;
  let receipt;
  try {
    receipt = JSON.parse(fs.readFileSync(receiptPath, UTF_EIGHT_ENCODING));
  } catch {
    return null;
  }
  if (!receipt || typeof receipt !== 'object' ||
      receipt.schema !== TLC_RECEIPT_SCHEMA ||
      receipt.id !== config.id ||
      receipt.inputDigest !== inputDigest) {
    return null;
  }
  if (!hasPassingReceiptVerdict(receipt.verdict, receipt.report) ||
      !matchesReceiptOutcome(receipt.verdict, receipt.report, config)) {
    return null;
  }
  if (receipt.reportDigest !== sha256(JSON.stringify(receipt.report))) {
    return null;
  }
  return {verdict: receipt.verdict, report: receipt.report};
}

function writeTlcReceiptAtomic(receiptPath, config, inputDigest, rendered) {
  if (!receiptPath) return;
  const {verdict, report} = rendered;
  if (verdict.expectationMet !== true || report.expectationMet !== true) return;
  const receipt = {
    schema: TLC_RECEIPT_SCHEMA,
    id: config.id,
    inputDigest,
    reportDigest: sha256(JSON.stringify(report)),
    verdict,
    report,
  };
  const serialized = `${JSON.stringify(receipt, null, JSON_INDENT)}${NEWLINE}`;
  const suffix = randomBytes(RANDOM_SUFFIX_BYTES).toString(HEX_ENCODING);
  const temporary = `${receiptPath}.${process.pid}.${suffix}${TEMP_EXTENSION}`;
  try {
    fs.mkdirSync(path.dirname(receiptPath), {recursive: true});
    fs.writeFileSync(temporary, serialized);
    fs.renameSync(temporary, receiptPath);
  } catch {
    fs.rmSync(temporary, {force: true});
  }
}

function tryComputeTlcInputDigest(config, reuseContext) {
  if (!reuseContext) return null;
  try {
    return computeTlcInputDigest(config, reuseContext);
  } catch {
    return null;
  }
}

async function resolveSelectedTlcOutcomes(selectedConfigs, reuseContext) {
  const outcomes = new Array(selectedConfigs.length);
  const pending = [];
  for (let index = 0; index < selectedConfigs.length; index += 1) {
    const config = selectedConfigs[index];
    const inputDigest = tryComputeTlcInputDigest(config, reuseContext);
    const receiptPath = receiptPathForConfig(reuseContext?.receiptsDir, config);
    const cached = inputDigest ?
      readVerifiedTlcReceipt(receiptPath, config, inputDigest) :
      null;
    if (cached) {
      outcomes[index] = {...cached, reused: true};
    } else {
      pending.push({config, index, inputDigest, receiptPath});
    }
  }
  if (pending.length === 0) return outcomes;
  const runs = await runSelectedTlcConfigs(pending.map((item) => item.config));
  for (let offset = 0; offset < pending.length; offset += 1) {
    const {config, index, inputDigest, receiptPath} = pending[offset];
    const rendered = renderTlcReport(config, runs[offset]);
    outcomes[index] = {...rendered, reused: false};
    const currentDigest = inputDigest ?
      tryComputeTlcInputDigest(config, reuseContext) :
      null;
    if (inputDigest && currentDigest === inputDigest) {
      writeTlcReceiptAtomic(receiptPath, config, inputDigest, rendered);
    }
  }
  return outcomes;
}

function writeTlcEvidence(config, report, verdict, reused) {
  const target = path.join(REPORTS_DIR, config.report);
  const serialized = `${JSON.stringify(report, null, JSON_INDENT)}${NEWLINE}`;
  fs.writeFileSync(target, serialized);
  // Contract records cite versioned evidence copies (system-contract
  // validation requires them in fresh checkouts); refresh any that exist
  // so a re-run can never leave stale evidence behind.
  const evidenceTarget = path.join(CONTRACT_EVIDENCE_DIR, config.report);
  if (fs.existsSync(evidenceTarget)) {
    fs.writeFileSync(evidenceTarget, serialized);
  }
  const rel = path.relative(process.cwd(), target);
  const suffix = reused ? REUSED_RECEIPT_SUFFIX : EMPTY_STRING;
  console.log(
    `  ${config.mode}: converged=${verdict.converged} ` +
    `expect=${config.expectConverged} met=${verdict.expectationMet} -> ${rel}${suffix}`,
  );
}

async function main(argv = process.argv.slice(2)) {
  const selectedConfigs = selectTlcConfigs(argv);
  await ensureJar();
  fs.mkdirSync(REPORTS_DIR, {recursive: true});

  const reuseContext = createTlcReuseContext(process.cwd(), JAR_PATH);
  const outcomes = await resolveSelectedTlcOutcomes(selectedConfigs, reuseContext);
  let allMet = true;
  for (let index = 0; index < selectedConfigs.length; index += 1) {
    const config = selectedConfigs[index];
    const {verdict, report, reused} = outcomes[index];
    writeTlcEvidence(config, report, verdict, reused);
    if (!verdict.expectationMet) allMet = false;
  }

  if (!allMet) {
    console.error('TLC expectations not met.');
    process.exit(1);
  }
  console.log('TLC confirms expected route and forbidden-shape outcomes.');
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
}

if (isDirectRun()) {
  main().catch((err) => {
    const isThermalRefusal = err?.exitCode === THERMAL_REFUSAL_EXIT;
    console.error(isThermalRefusal ? err.message : (err?.stack || String(err)));
    process.exit(Number.isInteger(err?.exitCode) ? err.exitCode : 1);
  });
}
