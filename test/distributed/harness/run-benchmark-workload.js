#!/usr/bin/env node
// Load-generator CLI for one comparative-benchmark run. It executes on a
// provisioned lab/GCP worker from a repository checkout at the recorded
// harness commit (never inside a product image):
//
//   node test/distributed/harness/run-benchmark-workload.js \
//     --manifest <run-request.json> --out <records.ndjson>
//
// The manifest is the executeBenchmarkWorkload request (targetId, system,
// scenario, subkind, connection, plan, evidenceDir). One NDJSON record is
// appended to --out. Exit 0: executed or a typed non-execution (blocked /
// unsupported); exit 2: typed dispatch refusal; exit 1: harness error.
import {appendFile, readFile} from 'node:fs/promises';
import {hostname} from 'node:os';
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
});
const REFUSED_RECORD_KIND = 'benchmark-dispatch-refused';

function parseTelemetryNodes(raw) {
  if (typeof raw !== 'string' || stringTrim(raw) === '') return [];
  return arrayFilter(
    arrayMap(stringSplit(raw, ','), (part) => stringTrim(part)),
    (part) => part !== '',
  );
}

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    if (flag !== FLAG.MANIFEST && flag !== FLAG.OUT && flag !== FLAG.TELEMETRY_NODES) {
      throw new Error(`unknown argument ${flag}`);
    }
    const value = argv[index + 1];
    if (!value) throw new Error(`${flag} requires a value`);
    args[flag] = value;
  }
  if (!args[FLAG.MANIFEST] || !args[FLAG.OUT]) {
    throw new Error('usage: run-benchmark-workload.js --manifest <json> --out <ndjson>');
  }
  return args;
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

async function main(argv) {
  const args = parseArgs(argv);
  const request = JSON.parse(await readFile(args[FLAG.MANIFEST], 'utf8'));
  const cliTelemetryNodes = parseTelemetryNodes(
    args[FLAG.TELEMETRY_NODES] ?? process.env.LAG_BENCH_TELEMETRY_NODES ?? '',
  );
  if (cliTelemetryNodes.length > 0 &&
      !Array.isArray(request.telemetryNodes) &&
      !Array.isArray(request.telemetryNodeAddresses)) {
    request.telemetryNodeAddresses = cliTelemetryNodes;
  }
  const loadGenerator = loadGeneratorIdentity();
  let record;
  let exitCode = EXIT.OK;
  try {
    record = {...await executeBenchmarkWorkload(request), loadGenerator};
  } catch (error) {
    if (!isBenchmarkDispatchRefusal(error)) throw error;
    record = {recordKind: REFUSED_RECORD_KIND, dispatch: error.dispatch,
      reason: error.message, loadGenerator};
    exitCode = EXIT.REFUSED;
  }
  await appendFile(args[FLAG.OUT], `${JSON.stringify(record)}\n`);
  return exitCode;
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
}, (error) => {
  process.stderr.write(`run-benchmark-workload: ${error?.stack || error}\n`);
  process.exitCode = EXIT.HARNESS_ERROR;
});
