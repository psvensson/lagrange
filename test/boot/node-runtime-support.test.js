import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';

import {
  NodeRuntimeSupportError,
  SUPPORTED_NODE_ENGINE,
  SUPPORTED_NODE_FLOOR,
  assertSupportedNodeRuntime,
  evaluateNodeRuntimeSupport,
  nodeVersionSatisfiesRange,
  parseNodeEngineRange,
  parseSemverTriplet,
} from '../../src/boot/node-runtime-support.js';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '../..');
const PACKAGE_JSON_PATH = path.join(PROJECT_ROOT, 'package.json');
const SEA_ENTRY_PATH = path.join(PROJECT_ROOT, 'src/sea-entry.js');
const INDEX_ENTRY_PATH = path.join(PROJECT_ROOT, 'src/index.js');
const ADMIN_CLI_ENTRY_PATH = path.join(PROJECT_ROOT, 'src/cli/bin/lagrange-admin.js');
const CHILD_TIMEOUT_MS = 15000;
const SIMULATED_UNSUPPORTED_CASES = Object.freeze([
  Object.freeze({label: 'v20.10.0', version: 'v20.10.0'}),
  Object.freeze({label: 'v21.7.3', version: 'v21.7.3'}),
  Object.freeze({label: 'v22.19.0', version: 'v22.19.0'}),
  Object.freeze({label: 'v23.0.0', version: 'v23.0.0'}),
  Object.freeze({label: 'v22.20.0-missing-thread-cpu', version: 'v22.20.0', dropThreadCpu: true}),
  Object.freeze({label: 'v22.20.0-missing-worker-cpu', version: 'v22.20.0', dropWorkerCpu: true}),
]);

test('SUPPORTED_NODE_ENGINE and SUPPORTED_NODE_FLOOR match package.json engines.node', () => {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8'));
  assert.equal(SUPPORTED_NODE_ENGINE, '>=22.20.0 <23.0.0');
  assert.equal(SUPPORTED_NODE_FLOOR, '22.20.0');
  assert.equal(
    pkg.engines?.node,
    SUPPORTED_NODE_ENGINE,
    'package.json engines.node must stay synchronized with SUPPORTED_NODE_ENGINE',
  );
  const parsed = parseNodeEngineRange(SUPPORTED_NODE_ENGINE);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.floor, SUPPORTED_NODE_FLOOR);
});

test('parseSemverTriplet parses strict semver triplets and rejects malformed inputs', () => {
  assert.deepEqual([...parseSemverTriplet('v22.20.0')], [22, 20, 0]);
  assert.deepEqual([...parseSemverTriplet('22.23.2')], [22, 23, 2]);
  assert.deepEqual([...parseSemverTriplet('  v22.21.1  ')], [22, 21, 1]);
  for (const invalid of ['', '22', 'v22.20', 'v 22.20.0', 'v22.20.0x', 'nonsense', null, 22]) {
    assert.equal(parseSemverTriplet(invalid), null, `expected null for ${JSON.stringify(invalid)}`);
  }
});

test('parseNodeEngineRange and nodeVersionSatisfiesRange handle comparators, carets, OR branches, and invalid inputs', () => {
  const bounded = parseNodeEngineRange('>=22.20.0 <23.0.0');
  assert.equal(bounded.valid, true);
  assert.equal(bounded.floor, '22.20.0');
  assert.equal(nodeVersionSatisfiesRange('v22.20.0', '>=22.20.0 <23.0.0'), true);
  assert.equal(nodeVersionSatisfiesRange('v22.23.2', '>=22.20.0 <23.0.0'), true);
  assert.equal(nodeVersionSatisfiesRange('v22.19.9', '>=22.20.0 <23.0.0'), false);
  assert.equal(nodeVersionSatisfiesRange('v23.0.0', '>=22.20.0 <23.0.0'), false);
  assert.equal(nodeVersionSatisfiesRange('v24.12.0', '>=22.20.0 <23.0.0'), false);

  const caret = parseNodeEngineRange('^22.20.0');
  assert.equal(caret.valid, true);
  assert.equal(caret.floor, '22.20.0');
  assert.equal(nodeVersionSatisfiesRange('v22.20.0', '^22.20.0'), true);
  assert.equal(nodeVersionSatisfiesRange('v22.99.9', '^22.20.0'), true);
  assert.equal(nodeVersionSatisfiesRange('v22.19.9', '^22.20.0'), false);
  assert.equal(nodeVersionSatisfiesRange('v23.0.0', '^22.20.0'), false);

  const openFloor = parseNodeEngineRange('>=22.12.0');
  assert.equal(openFloor.valid, true);
  assert.equal(openFloor.floor, '22.12.0');
  assert.equal(nodeVersionSatisfiesRange('v22.12.0', '>=22.12.0'), true);
  assert.equal(nodeVersionSatisfiesRange('v23.0.0', '>=22.12.0'), true);
  assert.equal(nodeVersionSatisfiesRange('v22.11.9', '>=22.12.0'), false);

  const multiBranch = parseNodeEngineRange('>=22.20.0 <23.0.0 || >=24.12.0 <25.0.0');
  assert.equal(multiBranch.valid, true);
  assert.equal(multiBranch.floor, '22.20.0');
  assert.equal(
    nodeVersionSatisfiesRange('v22.20.0', '>=22.20.0 <23.0.0 || >=24.12.0 <25.0.0'),
    true,
  );
  assert.equal(
    nodeVersionSatisfiesRange('v24.12.0', '>=22.20.0 <23.0.0 || >=24.12.0 <25.0.0'),
    true,
  );
  assert.equal(
    nodeVersionSatisfiesRange('v22.19.0', '>=22.20.0 <23.0.0 || >=24.12.0 <25.0.0'),
    false,
  );
  assert.equal(
    nodeVersionSatisfiesRange('v23.0.0', '>=22.20.0 <23.0.0 || >=24.12.0 <25.0.0'),
    false,
  );
  assert.equal(
    nodeVersionSatisfiesRange('v24.11.9', '>=22.20.0 <23.0.0 || >=24.12.0 <25.0.0'),
    false,
  );
  assert.equal(
    nodeVersionSatisfiesRange('v25.0.0', '>=22.20.0 <23.0.0 || >=24.12.0 <25.0.0'),
    false,
  );

  for (const invalid of [
    '',
    '   ',
    '22',
    '>=22.20',
    'invalid',
    '<23.0.0',
    '>=22.20.0 || ',
    '>=23.0.0 <22.0.0',
    null,
    undefined,
    22,
  ]) {
    const parsed = parseNodeEngineRange(invalid);
    assert.equal(parsed.valid, false, `expected invalid for ${JSON.stringify(invalid)}`);
    assert.equal(parsed.floor, null);
    assert.equal(typeof parsed.reason, 'string');
    assert.ok(parsed.reason.length > 0);
    assert.equal(nodeVersionSatisfiesRange('v22.20.0', invalid), false);
  }
});

test('evaluateNodeRuntimeSupport enforces full Node 22.20+ <23.0.0 matrix and worker CPU APIs', () => {
  const refusedVersions = [
    'v20.10.0',
    'v21.7.3',
    'v22.12.0',
    'v22.18.0',
    'v22.19.0',
    'v23.0.0',
    'v23.11.0',
    'v24.0.0',
    'v24.6.0',
    'v24.12.0',
    'v25.0.0',
  ];
  for (const nodeVersion of refusedVersions) {
    const verdict = evaluateNodeRuntimeSupport({
      nodeVersion,
      hasThreadCpuUsage: true,
      hasWorkerCpuUsage: true,
    });
    assert.equal(verdict.supported, false, `${nodeVersion} must be refused`);
    assert.equal(verdict.code, 'ERR_UNSUPPORTED_NODE_RUNTIME');
    assert.equal(verdict.reason, 'version_out_of_range');
    assert.equal(verdict.supportedRange, SUPPORTED_NODE_ENGINE);
    assert.equal(verdict.floor, SUPPORTED_NODE_FLOOR);
  }

  for (const nodeVersion of ['v22.20.0', 'v22.21.1', 'v22.23.2']) {
    const ok = evaluateNodeRuntimeSupport({
      nodeVersion,
      hasThreadCpuUsage: true,
      hasWorkerCpuUsage: true,
    });
    assert.equal(ok.supported, true, `${nodeVersion} with APIs must be supported`);
    assert.equal(ok.code, null);
    assert.equal(ok.reason, null);
    assert.deepEqual([...ok.missingApis], []);

    const missingThread = evaluateNodeRuntimeSupport({
      nodeVersion,
      hasThreadCpuUsage: false,
      hasWorkerCpuUsage: true,
    });
    assert.equal(missingThread.supported, false);
    assert.equal(missingThread.code, 'ERR_UNSUPPORTED_NODE_RUNTIME');
    assert.equal(missingThread.reason, 'missing_required_apis');
    assert.deepEqual([...missingThread.missingApis], ['process.threadCpuUsage']);

    const missingWorker = evaluateNodeRuntimeSupport({
      nodeVersion,
      hasThreadCpuUsage: true,
      hasWorkerCpuUsage: false,
    });
    assert.equal(missingWorker.supported, false);
    assert.equal(missingWorker.code, 'ERR_UNSUPPORTED_NODE_RUNTIME');
    assert.equal(missingWorker.reason, 'missing_required_apis');
    assert.deepEqual([...missingWorker.missingApis], ['Worker.prototype.cpuUsage']);
  }

  const unparseable = evaluateNodeRuntimeSupport({
    nodeVersion: 'not-a-version',
    hasThreadCpuUsage: true,
    hasWorkerCpuUsage: true,
  });
  assert.equal(unparseable.supported, false);
  assert.equal(unparseable.code, 'ERR_UNSUPPORTED_NODE_RUNTIME');
  assert.equal(unparseable.reason, 'unparseable_node_version');
});

test('assertSupportedNodeRuntime accepts supported runtimes and throws actionable NodeRuntimeSupportError on refusal', () => {
  const live = assertSupportedNodeRuntime();
  assert.equal(live.supported, true);

  assert.throws(
    () => assertSupportedNodeRuntime({
      nodeVersion: 'v22.18.0',
      hasThreadCpuUsage: false,
      hasWorkerCpuUsage: false,
    }),
    (error) => {
      assert.ok(error instanceof NodeRuntimeSupportError);
      assert.equal(error.code, 'ERR_UNSUPPORTED_NODE_RUNTIME');
      assert.match(error.message, /ERR_UNSUPPORTED_NODE_RUNTIME/u);
      assert.match(error.message, /v22\.18\.0/u);
      assert.match(error.message, />=22\.20\.0 <23\.0\.0/u);
      assert.match(error.message, /process\.threadCpuUsage/u);
      assert.match(error.message, /Worker\.prototype\.cpuUsage/u);
      assert.match(error.message, /@napi-rs\/lzma/u);
      assert.match(error.message, /better-sqlite3@11/u);
      assert.match(error.message, /22\.20\.0/u);
      return true;
    },
  );
});

function runWithNode(nodeBinary, nodeArgs, scriptPath, args) {
  return spawnSync(nodeBinary, [...nodeArgs, scriptPath, ...args], {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
    timeout: CHILD_TIMEOUT_MS,
  });
}

function writeRuntimeOverridePreload(scratchRoot, spec) {
  const preloadPath = path.join(scratchRoot, `preload-${spec.label}.mjs`);
  const lines = [
    'import {Worker} from \'node:worker_threads\';',
    `Object.defineProperty(process, 'version', {value: ${JSON.stringify(spec.version)}, configurable: true});`,
  ];
  if (spec.dropThreadCpu) {
    lines.push('Object.defineProperty(process, \'threadCpuUsage\', {value: undefined, configurable: true});');
  }
  if (spec.dropWorkerCpu) {
    lines.push('Object.defineProperty(Worker.prototype, \'cpuUsage\', {value: undefined, configurable: true});');
  }
  fs.writeFileSync(preloadPath, `${lines.join('\n')}\n`, 'utf8');
  return `--import=${pathToFileURL(preloadPath).href}`;
}

function assertUnsupportedEntrypointBehavior(label, nodeBinary, nodeArgs, scratchRoot) {
  for (const [caseLabel, entryPath, args] of [
    ['sea-entry --version', SEA_ENTRY_PATH, ['--version']],
    ['sea-entry --help', SEA_ENTRY_PATH, ['--help']],
    ['sea-entry service --help', SEA_ENTRY_PATH, ['service', '--help']],
    ['sea-entry service init --help', SEA_ENTRY_PATH, ['service', 'init', '--help']],
    ['index --version', INDEX_ENTRY_PATH, ['--version']],
    ['index --help', INDEX_ENTRY_PATH, ['--help']],
    ['lagrange-admin --version', ADMIN_CLI_ENTRY_PATH, ['--version']],
    ['lagrange-admin --help', ADMIN_CLI_ENTRY_PATH, ['--help']],
  ]) {
    const ok = runWithNode(nodeBinary, nodeArgs, entryPath, args);
    assert.equal(
      ok.status,
      0,
      `${label} ${caseLabel} must exit 0 (got ${ok.status}): ${ok.stderr}`,
    );
  }

  const scaffoldTarget = path.join(scratchRoot, `svc-${label.replace(/[^a-zA-Z0-9_-]/gu, '-')}`);
  for (const [caseLabel, entryPath, args] of [
    ['sea-entry service init', SEA_ENTRY_PATH, ['service', 'init', scaffoldTarget]],
    ['sea-entry service build -v bypass', SEA_ENTRY_PATH, ['service', 'build', '.', '-v']],
    ['sea-entry service publish --help bypass', SEA_ENTRY_PATH, ['service', 'publish', '.', '--help']],
    ['sea-entry daemon', SEA_ENTRY_PATH, []],
    ['index daemon', INDEX_ENTRY_PATH, []],
    ['lagrange-admin', ADMIN_CLI_ENTRY_PATH, []],
  ]) {
    const refused = runWithNode(nodeBinary, nodeArgs, entryPath, args);
    assert.notEqual(refused.status, 0, `${label} ${caseLabel} must exit non-zero`);
    assert.match(
      refused.stderr,
      /ERR_UNSUPPORTED_NODE_RUNTIME/u,
      `${label} ${caseLabel} stderr must include ERR_UNSUPPORTED_NODE_RUNTIME: ${refused.stderr}`,
    );
    assert.match(
      refused.stderr,
      />=22\.20\.0 <23\.0\.0/u,
      `${label} ${caseLabel} stderr must include supported range: ${refused.stderr}`,
    );
  }
  assert.equal(
    fs.existsSync(scaffoldTarget),
    false,
    `${label}: refused service init must not create target directory`,
  );
}

function discoverUnsupportedNvmBinaries() {
  const nvmDir = process.env.NVM_DIR;
  if (!nvmDir) return [];
  const versionsDir = path.join(nvmDir, 'versions', 'node');
  if (!fs.existsSync(versionsDir)) return [];
  const matches = [];
  for (const entry of fs.readdirSync(versionsDir).sort()) {
    const parsed = parseSemverTriplet(entry);
    if (!parsed || parsed[0] < 20 || nodeVersionSatisfiesRange(entry, SUPPORTED_NODE_ENGINE)) {
      continue;
    }
    const binaryPath = path.join(versionsDir, entry, 'bin', 'node');
    if (fs.existsSync(binaryPath)) {
      matches.push({label: `nvm-${entry}`, path: binaryPath});
      if (matches.length >= 2) break;
    }
  }
  return matches;
}

test('deterministic child-process refusal under unsupported runtimes while preserving --version and --help', (t) => {
  const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-node-support-'));
  t.after(() => fs.rmSync(scratchRoot, {recursive: true, force: true}));

  for (const spec of SIMULATED_UNSUPPORTED_CASES) {
    const importArg = writeRuntimeOverridePreload(scratchRoot, spec);
    assertUnsupportedEntrypointBehavior(spec.label, process.execPath, [importArg], scratchRoot);
  }

  for (const runtime of discoverUnsupportedNvmBinaries()) {
    assertUnsupportedEntrypointBehavior(runtime.label, runtime.path, [], scratchRoot);
  }
});
