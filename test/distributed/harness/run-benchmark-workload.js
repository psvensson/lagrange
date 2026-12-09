#!/usr/bin/env node
// Load-generator CLI for one comparative-benchmark run. It executes on a
// provisioned lab/GCP worker from a repository checkout at the recorded
// harness commit (never inside a product image):
//
//   node test/distributed/harness/run-benchmark-workload.js \
//     --manifest <run-request.json> --out <records.ndjson> \
//     [--status-file <status.json> --run-token <hex>]
//
// The manifest is the executeBenchmarkWorkload request (targetId, system,
// scenario, subkind, connection, plan, evidenceDir). One NDJSON record is
// written atomically to --out. Exit 0: executed or a typed non-execution
// (blocked / unsupported); exit 2: typed dispatch refusal; exit 1: harness error.
import {mkdir, open, readFile, rename, rm} from 'node:fs/promises';
import {hostname} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {execGit} from '../../../scripts/checks/git-invocation.js';

import {
  isBenchmarkDispatchRefusal,
} from './benchmark-workload-dispatch.js';
import {
  executeBenchmarkWorkload,
} from './real-product-workload-drivers.js';
import {nativeClientVersions} from '../reference-client/native-clients.js';

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayMap = Function.call.bind(Array.prototype.map);
const stringSplit = Function.call.bind(String.prototype.split);
const stringTrim = Function.call.bind(String.prototype.trim);

const EXIT = Object.freeze({OK: 0, HARNESS_ERROR: 1, REFUSED: 2});
const FLAG = Object.freeze({
  MANIFEST: '--manifest',
  OUT: '--out',
  TELEMETRY_NODES: '--telemetry-nodes',
  STATUS_FILE: '--status-file',
  RUN_TOKEN: '--run-token',
});
const KNOWN_FLAGS = Object.freeze(new Set(Object.values(FLAG)));
const STATUS_PHASE = Object.freeze({
  STARTING: 'starting',
  EXECUTING: 'executing',
  WRITING_OUTPUT: 'writing-output',
  COMPLETED: 'completed',
  REFUSED: 'refused',
  FAILED: 'failed',
});
const RUN_TOKEN_PATTERN = /^[0-9a-f]{16,128}$/u;
const STATUS_HEARTBEAT_INTERVAL_MS = 5_000;
const ATOMIC_FILE_MODE = 0o644;
const TERMINATION_SIGNALS = Object.freeze(['SIGTERM', 'SIGINT']);
const SIGNAL_EXIT_CODE = Object.freeze({SIGINT: 130, SIGTERM: 143});
const REFUSED_RECORD_KIND = 'benchmark-dispatch-refused';

let atomicWriteSeq = 0;

function parseTelemetryNodes(raw) {
  if (typeof raw !== 'string' || stringTrim(raw) === '') return [];
  return arrayFilter(
    arrayMap(stringSplit(raw, ','), (part) => stringTrim(part)),
    (part) => part !== '',
  );
}

function validateStatusFlags(args) {
  const hasStatusFile = Boolean(args[FLAG.STATUS_FILE]);
  const hasRunToken = Boolean(args[FLAG.RUN_TOKEN]);
  if (hasStatusFile !== hasRunToken) {
    throw new Error(`${FLAG.STATUS_FILE} and ${FLAG.RUN_TOKEN} must be supplied together`);
  }
  if (hasRunToken && !RUN_TOKEN_PATTERN.test(args[FLAG.RUN_TOKEN])) {
    throw new Error(`${FLAG.RUN_TOKEN} must be a lowercase hex string`);
  }
}

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    if (!KNOWN_FLAGS.has(flag)) {
      throw new Error(`unknown argument ${flag}`);
    }
    const value = argv[index + 1];
    if (!value) throw new Error(`${flag} requires a value`);
    args[flag] = value;
  }
  if (!args[FLAG.MANIFEST] || !args[FLAG.OUT]) {
    throw new Error(
      'usage: run-benchmark-workload.js --manifest <json> --out <ndjson> ' +
      '[--status-file <json> --run-token <hex>]',
    );
  }
  validateStatusFlags(args);
  return args;
}

async function writeFileAtomically(filePath, content) {
  await mkdir(path.dirname(filePath), {recursive: true});
  atomicWriteSeq += 1;
  const tmpPath = `${filePath}.tmp.${process.pid}.${atomicWriteSeq}`;
  let handle = null;
  try {
    handle = await open(tmpPath, 'w', ATOMIC_FILE_MODE);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(tmpPath, filePath);
  } catch (error) {
    if (handle !== null) {
      await handle.close().catch(() => null);
    }
    await rm(tmpPath, {force: true}).catch(() => null);
    throw error;
  }
}

function createNoopStatusReporter() {
  return {
    setPhase: async () => {},
    startHeartbeat: () => {},
    stopHeartbeat: () => {},
    finish: async () => {},
    installSignalHandlers: () => () => {},
  };
}

function createStatusReporter(statusFile, runToken) {
  if (!statusFile) return createNoopStatusReporter();
  const startedAt = new Date().toISOString();
  let phase = STATUS_PHASE.STARTING;
  let heartbeatSeq = 0;
  let sealed = false;
  let heartbeatTimer = null;
  let chain = Promise.resolve();

  const buildSnapshot = ({nextPhase, exitCode = null, signal = null, error = null}) => ({
    runToken,
    pid: process.pid,
    phase: nextPhase,
    heartbeatSeq,
    startedAt,
    updatedAt: new Date().toISOString(),
    exitCode,
    signal,
    error,
  });

  const enqueueWrite = (snapshot) => {
    const payload = `${JSON.stringify(snapshot)}\n`;
    chain = chain.then(
      () => writeFileAtomically(statusFile, payload),
      () => writeFileAtomically(statusFile, payload),
    );
    return chain;
  };

  const stopHeartbeat = () => {
    if (heartbeatTimer === null) return;
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  };

  const setPhase = (nextPhase) => {
    if (sealed) return chain;
    phase = nextPhase;
    return enqueueWrite(buildSnapshot({nextPhase}));
  };

  const startHeartbeat = () => {
    stopHeartbeat();
    heartbeatTimer = setInterval(() => {
      if (sealed) return;
      heartbeatSeq += 1;
      enqueueWrite(buildSnapshot({nextPhase: phase})).catch(() => null);
    }, STATUS_HEARTBEAT_INTERVAL_MS);
    heartbeatTimer.unref?.();
  };

  const finish = ({phase: finalPhase, exitCode, signal = null, error = null}) => {
    if (sealed) return chain;
    sealed = true;
    stopHeartbeat();
    phase = finalPhase;
    return enqueueWrite(buildSnapshot({nextPhase: finalPhase, exitCode, signal, error}));
  };

  const installSignalHandlers = () => {
    const handlers = [];
    const removeAll = () => {
      for (const [sig, fn] of handlers) process.off(sig, fn);
      handlers.length = 0;
    };
    for (const sig of TERMINATION_SIGNALS) {
      const fn = () => {
        removeAll();
        const sigCode = SIGNAL_EXIT_CODE[sig];
        finish({
          phase: STATUS_PHASE.FAILED,
          exitCode: sigCode,
          signal: sig,
          error: `terminated by ${sig}`,
        }).catch(() => null).finally(() => {
          process.exit(sigCode);
        });
      };
      process.on(sig, fn);
      handlers.push([sig, fn]);
    }
    return removeAll;
  };

  return {setPhase, startHeartbeat, stopHeartbeat, finish, installSignalHandlers};
}

const CHECKOUT_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

// The harness checkout the load generator executes, read through the one
// git invocation owner: its commit and whether its tree is clean. A dirty
// checkout is a typed identity fact (`dirty: true`): the executed code is
// not the recorded commit, so the run cannot be valid-observed.
function observedCheckout() {
  try {
    const gitCommit = stringTrim(execGit(['rev-parse', 'HEAD'],
      {cwd: CHECKOUT_ROOT, encoding: 'utf8'}));
    const porcelain = execGit(['status', '--porcelain', '--untracked-files=all'],
      {cwd: CHECKOUT_ROOT, encoding: 'utf8'});
    const changedPaths = arrayFilter(stringSplit(porcelain, '\n'), (line) => line !== '');
    return {
      root: CHECKOUT_ROOT,
      gitCommit,
      dirty: changedPaths.length > 0,
      changedPaths,
      error: null,
    };
  } catch (error) {
    return {root: CHECKOUT_ROOT, gitCommit: null, dirty: null, changedPaths: null,
      error: String(error?.message || error)};
  }
}

function loadGeneratorIdentity() {
  return Object.freeze({
    hostname: hostname(),
    nodeVersion: process.version,
    checkout: Object.freeze(observedCheckout()),
    // Resolved from the reference-client package, where mysql2 is installed.
    nativeClients: Object.freeze(nativeClientVersions()),
  });
}

function applyCliTelemetryNodes(request, args) {
  const cliTelemetryNodes = parseTelemetryNodes(
    args[FLAG.TELEMETRY_NODES] ?? process.env.LAG_BENCH_TELEMETRY_NODES ?? '',
  );
  if (cliTelemetryNodes.length > 0 &&
      !Array.isArray(request.telemetryNodes) &&
      !Array.isArray(request.telemetryNodeAddresses)) {
    request.telemetryNodeAddresses = cliTelemetryNodes;
  }
}

async function executeAndCaptureRecord(request, loadGenerator) {
  try {
    return {
      record: {...await executeBenchmarkWorkload(request), loadGenerator},
      exitCode: EXIT.OK,
    };
  } catch (error) {
    if (!isBenchmarkDispatchRefusal(error)) throw error;
    return {
      record: {recordKind: REFUSED_RECORD_KIND, dispatch: error.dispatch,
        reason: error.message, loadGenerator},
      exitCode: EXIT.REFUSED,
    };
  }
}

async function main(argv) {
  const args = parseArgs(argv);
  const reporter = createStatusReporter(args[FLAG.STATUS_FILE], args[FLAG.RUN_TOKEN]);
  const removeSignalHandlers = reporter.installSignalHandlers();
  try {
    await reporter.setPhase(STATUS_PHASE.STARTING);
    const request = JSON.parse(await readFile(args[FLAG.MANIFEST], 'utf8'));
    applyCliTelemetryNodes(request, args);
    const loadGenerator = loadGeneratorIdentity();
    await reporter.setPhase(STATUS_PHASE.EXECUTING);
    reporter.startHeartbeat();
    const {record, exitCode} = await executeAndCaptureRecord(request, loadGenerator);
    reporter.stopHeartbeat();
    await reporter.setPhase(STATUS_PHASE.WRITING_OUTPUT);
    await writeFileAtomically(args[FLAG.OUT], `${JSON.stringify(record)}\n`);
    const finalPhase = exitCode === EXIT.REFUSED ?
      STATUS_PHASE.REFUSED : STATUS_PHASE.COMPLETED;
    await reporter.finish({phase: finalPhase, exitCode});
    return exitCode;
  } catch (error) {
    await reporter.finish({
      phase: STATUS_PHASE.FAILED,
      exitCode: EXIT.HARNESS_ERROR,
      error: String(error?.message || error),
    }).catch(() => null);
    throw error;
  } finally {
    reporter.stopHeartbeat();
    removeSignalHandlers();
  }
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
}, (error) => {
  process.stderr.write(`run-benchmark-workload: ${error?.stack || error}\n`);
  process.exitCode = EXIT.HARNESS_ERROR;
});
