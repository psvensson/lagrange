/**
 * Guard test for the WASM-first `lagrange service init` scaffold
 * (service-init-wasm-first-scaffold).
 *
 * The default scaffold is a code-first WASM project that goes green
 * through the real compiler pipeline: its handler unit-tests on the
 * host with fake call/emit collaborators (no WASM), `generate` compiles
 * its lagrange.service.js into the generated entry and the deterministic
 * .lagrange/deployment records through the real normalizer/validators,
 * and `build` componentizes the entry against the real toolchain into a
 * loadable component. The public init command exposes this one code-first
 * authoring model; provider-specific scaffolds are not CLI alternatives.
 */
import {mkdtemp, readFile, readdir, rm} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {test} from '../../src/test-helpers/tap.js';

import {
  createWasmServiceProject,
} from '../../src/cli/service-wasm-scaffold.js';
import {
  runServiceCommand,
} from '../../src/cli/service-command-router.js';
import {
  normalizeServiceSource,
} from '../../src/service/service-source-contract.js';
import {
  buildDeploymentRecords,
} from '../../src/service/service-deployment-record-generator.js';
import {
  emitServiceEntry,
} from '../../src/service/service-entry-generator.js';
import {
  componentizeService,
} from '../../src/service/service-component-build.js';

const TOOLCHAIN_TIMEOUT_MS = 300000;
const SUCCESS_EXIT_CODE = 0;
const PLACEHOLDER_ARTIFACT = Object.freeze({
  digest: `sha256:${'0'.repeat(64)}`,
  ref: 'placeholder.invalid/pending-build:0',
  sizeBytes: 0,
});

async function makeTempRoot(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'lagrange-wasm-init-'));
  t.teardown(() => rm(root, {recursive: true, force: true}));
  return root;
}

async function listFiles(root, prefix = '') {
  const entries = await readdir(path.join(root, prefix), {
    withFileTypes: true,
  });
  const nested = await Promise.all(entries.map(async (entry) => {
    const relative = path.join(prefix, entry.name);
    return entry.isDirectory() ? listFiles(root, relative) : [relative];
  }));
  return nested.flat().sort();
}

test('the WASM scaffold vendors the authoring library and authors a ' +
  'one-route, one-operation service', async (t) => {
  const root = await makeTempRoot(t);
  const target = path.join(root, 'amounts-service');
  const result = createWasmServiceProject(target);
  assert.equal(result.name, 'amounts-service');

  const files = await listFiles(target);
  for (const expected of [
    'authoring/define-service.js',
    'authoring/distributed-operation.js',
    'authoring/request-handler.js',
    'authoring/sql-template.js',
    'lagrange.service.js',
    'package.json',
    'README.md',
    'src/handler.js',
    'test/handler.test.js',
  ]) {
    assert.ok(files.includes(expected), `missing ${expected}`);
  }

  // The vendored authoring library is byte-identical to the repo source
  // apart from the scaffold's @ts-nocheck exemption header (vendored
  // infrastructure is not the developer's checkJs surface).
  for (const module of [
    'define-service.js',
    'distributed-operation.js',
    'request-handler.js',
    'sql-template.js',
  ]) {
    const vendored = await readFile(
      path.join(target, 'authoring', module), 'utf8');
    const source = await readFile(
      new URL(`../../src/authoring/${module}`, import.meta.url), 'utf8');
    assert.equal(vendored, `// @ts-nocheck\n${source}`,
      `authoring/${module} drifted`);
  }

  // The service module declares exactly one route and one operation via
  // the vendored library (the real normalizer proves the shape).
  const normalized = await normalizeServiceSource(
    path.join(target, 'lagrange.service.js'));
  assert.equal(normalized.status, 'accepted',
    JSON.stringify(normalized.errors));
  assert.deepEqual(
    normalized.ir.handlers.map((handler) => handler.id), ['amountSummary']);
  assert.deepEqual(
    normalized.ir.operations.map((operation) => operation.id),
    ['summarizeAmounts']);

  const pkg = JSON.parse(await readFile(path.join(target, 'package.json'), 'utf8'));
  assert.equal(pkg.engines?.node, '>=22.20.0 <23.0.0');
  assert.deepEqual(pkg.scripts, {
    build: 'lagrange service generate . && lagrange service build .',
    deploy: 'lagrange service deploy .',
    generate: 'lagrange service generate .',
    test: 'node --test',
  });
});

test('the scaffolded distributed operation emits shard-disjoint partials ' +
  'and filters by accountId across multiple partitions', async (t) => {
  const root = await makeTempRoot(t);
  const target = path.join(root, 'amounts-service');
  createWasmServiceProject(target);

  const serviceModule = await import(
    pathToFileURL(path.join(target, 'lagrange.service.js')).href
  );
  const operation = serviceModule.default.operations.summarizeAmounts;
  const emittedPartials = [];
  const emit = (key, value) => {
    emittedPartials.push([key, value]);
  };

  const shardOneOutcome = operation.run(
    [
      {account_id: 7, amount_cents: 250, id: 1},
      {account_id: 8, amount_cents: 999, id: 2},
    ],
    {accountId: 7},
    {emit},
  );
  const shardTwoOutcome = operation.run(
    [
      {account_id: 7, amount_cents: 400, id: 101},
      {account_id: 7, amount_cents: 150, id: 102},
    ],
    {accountId: 7},
    {emit},
  );

  assert.deepEqual(shardOneOutcome, {matched: 1, scanned: 2});
  assert.deepEqual(shardTwoOutcome, {matched: 2, scanned: 2});
  const keys = emittedPartials.map(([key]) => key);
  assert.equal(new Set(keys).size, keys.length,
    'emitted partial keys must be disjoint across partition shards');
  assert.deepEqual(emittedPartials, [
    ['count:1', 1],
    ['total:1', 250],
    ['count:101', 2],
    ['total:101', 550],
  ]);

  const reduced = operation.reduce(emittedPartials, {accountId: 7});
  assert.deepEqual(reduced, {
    accountId: 7,
    contributingShards: 2,
    totalCents: 800,
    transactions: 3,
  });
});

test('the scaffolded handler unit-tests green with fake collaborators ' +
  '(no WASM toolchain)', async (t) => {
  const root = await makeTempRoot(t);
  const target = path.join(root, 'amounts-service');
  createWasmServiceProject(target);
  const run = spawnSync(process.execPath, ['--test'], {
    cwd: target,
    encoding: 'utf8',
  });
  assert.equal(run.status, SUCCESS_EXIT_CODE,
    `${run.stdout}\n${run.stderr}`);
});

test('the scaffold goes green through generate and build against the ' +
  'real compiler toolchain',
{timeout: TOOLCHAIN_TIMEOUT_MS},
async (t) => {
  const root = await makeTempRoot(t);
  const target = path.join(root, 'amounts-service');
  createWasmServiceProject(target);

  // generate: real normalizer + entry emitter + record generator.
  const normalized = await normalizeServiceSource(
    path.join(target, 'lagrange.service.js'));
  assert.equal(normalized.status, 'accepted');
  const entry = await emitServiceEntry({
    moduleSpecifier: './lagrange.service.js',
    outputPath: path.join(target, 'generated-entry.js'),
  });
  assert.ok(entry.bytes > 0);
  const records = buildDeploymentRecords({
    artifact: {...PLACEHOLDER_ARTIFACT},
    ir: normalized.ir,
  });
  assert.equal(records.status, 'accepted', JSON.stringify(records.errors));
  const bindingNames = records.records.bindings
    .map((binding) => binding.name).sort();
  assert.deepEqual(bindingNames, [
    'amounts-service--call--summarize-amounts',
    'amounts-service--request--amount-summary',
  ]);

  // build: real ComponentizeJS over the generated entry (the vendored
  // authoring graph resolves inside the wizer sandbox).
  const {component} = await componentizeService({
    sourcePath: entry.outputPath,
  });
  assert.ok(component.byteLength > 0,
    'componentize must produce a non-empty component');
});

test('init exposes one code-first authoring model', async (t) => {
  const root = await makeTempRoot(t);
  const serviceDir = path.join(root, 'service');

  const created = runInitThroughRouter(['init', serviceDir]);
  assert.equal(await created.pending, SUCCESS_EXIT_CODE, created.stderr);
  assert.match(created.stdout, /Created service project/);
  assert.ok((await listFiles(serviceDir)).includes('lagrange.service.js'));

  const providerSpecific = runInitThroughRouter([
    'init',
    path.join(root, 'provider-specific'),
    '--oci',
  ]);
  assert.notEqual(await providerSpecific.pending, SUCCESS_EXIT_CODE);
  assert.match(providerSpecific.stderr, /usage|unknown option/iu);
});

test('help documents one project-owned service workflow', async () => {
  const help = captureHelp();
  assert.match(help, /init <directory>/);
  assert.doesNotMatch(help, /--oci/);
  assert.match(help, /Create a code-first service project/);
  assert.match(help, /deploy <project-directory> --idempotency-key <key>/);
  assert.doesNotMatch(help, /--layout/);
});

function runInitThroughRouter(args) {
  return captureRouterIo(() => runServiceCommand(args));
}

function captureHelp() {
  return captureRouterIo(() => runServiceCommand(['--help'])).stdout;
}

function captureRouterIo(fn) {
  const stdoutWrite = process.stdout.write;
  const stderrWrite = process.stderr.write;
  let stdout = '';
  let stderr = '';
  process.stdout.write = (chunk) => {
    stdout += String(chunk);
    return true;
  };
  process.stderr.write = (chunk) => {
    stderr += String(chunk);
    return true;
  };
  try {
    const pending = fn();
    return {pending, stdout, stderr};
  } finally {
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
  }
}
