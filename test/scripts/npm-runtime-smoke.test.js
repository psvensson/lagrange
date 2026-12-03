import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';
import {verifyInstalledRuntime} from '../../scripts/npm-runtime-smoke.js';
import {buildNpmPackage, verifyInstalledPackage} from '../../scripts/release-npm-package.js';
import {scaleByMachineFactor} from '../../scripts/test-machine-factor.js';

const CHILD_PID = 987654;
const EXCESS_OUTPUT_BYTES = 32 * 1024 * 1024;
const BASE_SQL_TIMEOUT_MS = 60000;
const TEST_MACHINE_FACTOR = '1.7';
const SCALED_SQL_TIMEOUT_MS = Math.round(BASE_SQL_TIMEOUT_MS * Number(TEST_MACHINE_FACTOR));
const CUSTOM_SQL_TIMEOUT_MS = 77777;
const EXPECTED_MIN_QUERY_FRAMES = 9;
const CONSUMER_SOURCE_PATH = path.resolve(
  import.meta.dirname, '../../scripts/npm-runtime-smoke-consumer.js',
);
const SMOKE_MODULE_URL = pathToFileURL(
  path.resolve(import.meta.dirname, '../../scripts/npm-runtime-smoke.js'),
).href;
const WS_MODULE_URL = pathToFileURL(
  path.resolve(import.meta.dirname, '../../node_modules/ws/index.js'),
).href;

async function controlledChild(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-runtime-owner-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const log = path.join(directory, 'runtime.log');
  const child = Object.assign(new EventEmitter(), {
    pid: CHILD_PID, stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const launched = Promise.withResolvers();
  const operation = verifyInstalledRuntime(directory, path.join(directory, 'data'), log,
    (command, args, options) => {
      assert.equal(command, process.execPath);
      assert.equal(options.cwd, directory);
      assert.equal(options.detached, process.platform !== 'win32');
      launched.resolve({config: JSON.parse(args[1]), consumer: args[0]});
      return child;
    });
  const details = await launched.promise;
  return {child, operation, log, ...details};
}

function writeWitnesses(fixture) {
  fixture.child.stdout.write(fixture.config.startedMarker + '\n' +
    fixture.config.stoppedMarker + '\n');
}

function capturedBytes(file, stream) {
  const records = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  return Buffer.concat(records.filter((entry) => entry.stream === stream)
    .map((entry) => Buffer.from(entry.base64, 'base64')));
}

test('installed runtime process owner waits for close after exit and preserves raw output', async (t) => {
  const fixture = await controlledChild(t);
  writeWitnesses(fixture);
  let settled = false;
  fixture.operation.then(() => {
    settled = true;
  });
  fixture.child.emit('exit', 0, null);
  await Promise.resolve();
  assert.equal(settled, false);
  assert(fs.existsSync(fixture.consumer));
  fixture.child.emit('close', 0, null);
  await fixture.operation;
  assert.equal(fs.existsSync(fixture.consumer), false);
  assert.match(capturedBytes(fixture.log, 'stdout').toString('utf8'), /LAGRANGE_NPM_RUNTIME_STOPPED/);
});

test('installed runtime process owner rejects zero exit without actual lifecycle witnesses',
  async (t) => {
    const fixture = await controlledChild(t);
    const rejected = assert.rejects(fixture.operation, /lacks start\/stop witnesses/);
    fixture.child.emit('close', 0, null);
    await rejected;
  });

test('installed runtime process owner preserves startup failure even after an exit event', async (t) => {
  const fixture = await controlledChild(t);
  fixture.child.stderr.write('first runtime-start failure\n');
  const rejected = assert.rejects(fixture.operation, /first runtime-start failure/);
  fixture.child.emit('exit', 1, null);
  fixture.child.emit('close', 1, null);
  await rejected;
  assert.equal(capturedBytes(fixture.log, 'stderr').toString('utf8'), 'first runtime-start failure\n');
});

test('installed runtime output preserves split UTF8 bytes separately across interleaved streams',
  async (t) => {
    const fixture = await controlledChild(t);
    const stdout = Buffer.from('λ🙂\n');
    const stderr = Buffer.from('分割\n');
    for (let index = 0; index < Math.max(stdout.length, stderr.length); index += 1) {
      if (index < stdout.length) fixture.child.stdout.write(stdout.subarray(index, index + 1));
      if (index < stderr.length) fixture.child.stderr.write(stderr.subarray(index, index + 1));
    }
    writeWitnesses(fixture);
    fixture.child.emit('close', 0, null);
    await fixture.operation;
    assert.deepEqual(capturedBytes(fixture.log, 'stdout').subarray(0, stdout.length), stdout);
    assert.deepEqual(capturedBytes(fixture.log, 'stderr'), stderr);
  });

test('stderr lifecycle text cannot substitute for public stdout witnesses', async (t) => {
  const fixture = await controlledChild(t);
  fixture.child.stderr.write(fixture.config.startedMarker + '\n' +
    fixture.config.stoppedMarker + '\n');
  const rejected = assert.rejects(fixture.operation, /lacks start\/stop witnesses/);
  fixture.child.emit('close', 0, null);
  await rejected;
});

test('installed runtime process owner kills the complete process group at its deadline', async (t) => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const fixture = await controlledChild(t);
  const kills = [];
  t.mock.method(process, 'kill', (pid, signal) => {
    kills.push({pid, signal});
    fixture.child.emit('close', null, signal);
    return true;
  });
  const rejected = assert.rejects(fixture.operation, /deadline expired/);
  t.mock.timers.runAll();
  await rejected;
  assert.deepEqual(kills, [{pid: -CHILD_PID, signal: 'SIGKILL'}]);
});

test('installed runtime process owner bounds missing close after spawn failure', async (t) => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const fixture = await controlledChild(t);
  const kills = [];
  t.mock.method(process, 'kill', (pid) => {
    kills.push(pid); return true;
  });
  fixture.child.emit('error', new Error('spawn boundary failed'));
  const rejected = assert.rejects(fixture.operation, /did not close after kill/);
  t.mock.timers.runAll();
  t.mock.timers.runAll();
  await rejected;
  assert.deepEqual(kills, [-CHILD_PID]);
  assert.equal(fixture.child.stdout.destroyed, true);
  assert.equal(fixture.child.stderr.destroyed, true);
});

test('installed runtime process owner refuses unbounded child output', async (t) => {
  const fixture = await controlledChild(t);
  t.mock.method(process, 'kill', () => {
    fixture.child.emit('close', null, 'SIGKILL');
    return true;
  });
  const rejected = assert.rejects(fixture.operation, /output limit exceeded/);
  fixture.child.stdout.write(Buffer.alloc(EXCESS_OUTPUT_BYTES));
  await rejected;
  assert.equal(fs.statSync(fixture.log).size, 0);
});

test('installed runtime process owner parses journey receipt and rejects malformed receipt JSON',
  async (t) => {
    const fixture = await controlledChild(t);
    const receipt = {
      embeddedStartStop: true,
      foregroundSqlCommitRollback: true,
      foregroundFreshClient: true,
      foregroundRestartReadback: true,
      nodeIdPersisted: true,
      invalidSqlRejected: true,
    };
    fixture.child.stdout.write(
      fixture.config.startedMarker + '\n' +
      fixture.config.journeyReceiptPrefix + JSON.stringify(receipt) + '\n' +
      fixture.config.stoppedMarker + '\n',
    );
    fixture.child.emit('close', 0, null);
    const parsed = await fixture.operation;
    assert.deepEqual(parsed, receipt);

    const bad = await controlledChild(t);
    bad.child.stdout.write(
      bad.config.startedMarker + '\n' +
      bad.config.journeyReceiptPrefix + '{not-json\n' +
      bad.config.stoppedMarker + '\n',
    );
    const rejected = assert.rejects(bad.operation, /malformed journey receipt/u);
    bad.child.emit('close', 0, null);
    await rejected;
  });

function createFakeLagrangeBinSource(wsModuleUrl) {
  return [
    '#!/usr/bin/env node',
    'import fs from \'node:fs\';',
    'import http from \'node:http\';',
    'import path from \'node:path\';',
    `import wsPkg from ${JSON.stringify(wsModuleUrl)};`,
    'const {WebSocketServer} = wsPkg;',
    'if (!process.env.NODE_HOST_ID) process.exit(2);',
    'const dataDir = process.argv[process.argv.indexOf(\'--data-dir\') + 1];',
    'const idPath = path.join(dataDir, \'node-id.txt\');',
    'const rowsPath = path.join(dataDir, \'rows.json\');',
    'const nodeId = process.env.NODE_ID || fs.readFileSync(idPath, \'utf8\').trim();',
    'fs.writeFileSync(idPath, nodeId, \'utf8\');',
    'if (!fs.existsSync(rowsPath)) fs.writeFileSync(rowsPath, \'[]\', \'utf8\');',
    'const txBuffers = new Map();',
    'const httpServer = http.createServer((req, res) => {',
    '  res.setHeader(\'content-type\', \'application/json\');',
    '  if (req.url === \'/readyz\') { res.end(JSON.stringify({ready: true})); return; }',
    '  if (req.url === \'/health\') { res.end(JSON.stringify({ready: true, nodeId})); return; }',
    '  res.statusCode = 404; res.end(\'{}\');',
    '});',
    'const wss = new WebSocketServer({host: \'127.0.0.1\', port: Number(process.env.ADMIN_WS_PORT)});',
    'wss.on(\'connection\', (ws) => {',
    '  ws.send(JSON.stringify({type: \'cache_dump\', nodeId}));',
    '  ws.on(\'message\', (raw) => {',
    '    const frame = JSON.parse(String(raw));',
    '    fs.appendFileSync(process.env.FRAMES_LOG, JSON.stringify(frame) + \'\\n\');',
    '    const {sql, queryId} = frame;',
    '    if (sql.includes(\'nonexistent_npm_smoke_table\')) {',
    '      ws.send(JSON.stringify({type: \'error\', queryId, errorCode: \'TABLE_NOT_FOUND\'}));',
    '      return;',
    '    }',
    '    if (sql === \'BEGIN\') { txBuffers.set(queryId, []); }',
    '    else if (sql.startsWith(\'INSERT INTO npm_smoke\')) {',
    '      const m = /VALUES \\((\\d+), \'([^\']+)\'\\)/u.exec(sql);',
    '      txBuffers.get(queryId).push({id: Number(m[1]), value: m[2]});',
    '      ws.send(JSON.stringify({type: \'query_result\', queryId, affectedRows: 1}));',
    '      return;',
    '    } else if (sql === \'COMMIT\') {',
    '      const rows = JSON.parse(fs.readFileSync(rowsPath, \'utf8\'));',
    '      rows.push(...(txBuffers.get(queryId) || []));',
    '      fs.writeFileSync(rowsPath, JSON.stringify(rows), \'utf8\');',
    '      txBuffers.delete(queryId);',
    '    } else if (sql === \'ROLLBACK\') { txBuffers.delete(queryId); }',
    '    else if (sql.startsWith(\'SELECT id, value FROM npm_smoke\')) {',
    '      const results = JSON.parse(fs.readFileSync(rowsPath, \'utf8\'));',
    '      ws.send(JSON.stringify({type: \'query_result\', queryId, results}));',
    '      return;',
    '    }',
    '    ws.send(JSON.stringify({type: \'query_result\', queryId, success: true}));',
    '  });',
    '});',
    'wss.once(\'listening\', () => {',
    '  httpServer.listen(Number(process.env.REST_API_PORT), \'127.0.0.1\');',
    '});',
    'process.on(\'SIGINT\', () => {',
    '  wss.close(() => httpServer.close(() => process.exit(0)));',
    '});',
  ].join('\n');
}

function setupStubConsumerDir(t, embeddedBody) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-consumer-unit-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const pkgDir = path.join(dir, 'node_modules', 'lagrange-server');
  fs.mkdirSync(pkgDir, {recursive: true});
  fs.writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({name: 'lagrange-server', type: 'module', main: 'index.js'}),
  );
  fs.writeFileSync(path.join(pkgDir, 'index.js'), embeddedBody);
  const consumerPath = path.join(dir, '.lagrange-runtime-smoke.mjs');
  fs.copyFileSync(CONSUMER_SOURCE_PATH, consumerPath);
  return {dir, consumerPath};
}

test('verifyInstalledRuntime passes machine-factor-scaled sqlTimeoutMs in consumer config',
  async (t) => {
    const fixture = await controlledChild(t);
    assert.equal(Number.isSafeInteger(fixture.config.sqlTimeoutMs), true);
    assert.equal(fixture.config.sqlTimeoutMs, scaleByMachineFactor(BASE_SQL_TIMEOUT_MS));
    writeWitnesses(fixture);
    fixture.child.emit('close', 0, null);
    await fixture.operation;

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-factor-check-'));
    t.after(() => fs.rmSync(tempRoot, {recursive: true, force: true}));
    const probeScript = [
      'import {EventEmitter} from \'node:events\';',
      'import {PassThrough} from \'node:stream\';',
      `import {buildIsolatedConsumerEnv, verifyInstalledRuntime} from ${JSON.stringify(SMOKE_MODULE_URL)};`,
      `const root = ${JSON.stringify(tempRoot)};`,
      'const isolatedEnv = buildIsolatedConsumerEnv(root);',
      'let captured = null;',
      'const child = Object.assign(new EventEmitter(), {pid: 1, stdout: new PassThrough(), stderr: new PassThrough()});',
      'const op = verifyInstalledRuntime(root, root + \'/data\', root + \'/run.log\', (_cmd, args, opts) => {',
      '  const cfg = JSON.parse(args[1]);',
      '  captured = {sqlTimeoutMs: cfg.sqlTimeoutMs, hasFactorInEnv: \'LAGRANGE_TEST_MACHINE_FACTOR\' in opts.env};',
      '  queueMicrotask(() => {',
      '    child.stdout.write(cfg.startedMarker + \'\\n\' + cfg.stoppedMarker + \'\\n\');',
      '    child.emit(\'close\', 0, null);',
      '  });',
      '  return child;',
      '}, isolatedEnv);',
      'await op;',
      'process.stdout.write(JSON.stringify(captured));',
    ].join('\n');
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', probeScript], {
      encoding: 'utf8',
      env: {...process.env, LAGRANGE_TEST_MACHINE_FACTOR: TEST_MACHINE_FACTOR},
    });
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.sqlTimeoutMs, SCALED_SQL_TIMEOUT_MS);
    assert.equal(parsed.hasFactorInEnv, false);
  });

test('npm-runtime-smoke-consumer rejects missing or invalid sqlTimeoutMs without fallback', (t) => {
  const {dir, consumerPath} = setupStubConsumerDir(
    t,
    'export function createEmbeddedLagrange() { throw new Error(\'must not start embedded runtime\'); }\n',
  );
  const dataDir = path.join(dir, 'data');
  const invalidConfigs = [
    {dataDir},
    {dataDir, sqlTimeoutMs: 0},
    {dataDir, sqlTimeoutMs: -1},
    {dataDir, sqlTimeoutMs: 1.5},
    {dataDir, sqlTimeoutMs: '60000'},
    {dataDir, sqlTimeoutMs: null},
  ];
  for (const cfg of invalidConfigs) {
    const result = spawnSync(process.execPath, [consumerPath, JSON.stringify(cfg)], {
      cwd: dir, encoding: 'utf8',
    });
    assert.notEqual(result.status, 0, `expected failure for ${JSON.stringify(cfg)}`);
    assert.match(result.stderr, /sqlTimeoutMs must be a positive safe integer/u);
    assert.doesNotMatch(result.stderr, /must not start embedded runtime/u);
  }
});

test('npm-runtime-smoke-consumer sends sqlTimeoutMs as timeoutMs on every admin WS query frame',
  (t) => {
    const {dir, consumerPath} = setupStubConsumerDir(
      t,
      'export function createEmbeddedLagrange() { return {async start() {}, async stop() {}}; }\n',
    );
    const binDir = path.join(dir, 'node_modules', '.bin');
    fs.mkdirSync(binDir, {recursive: true});
    const fakeBinPath = path.join(binDir, 'lagrange');
    fs.writeFileSync(fakeBinPath, createFakeLagrangeBinSource(WS_MODULE_URL), {mode: 0o755});
    const framesLog = path.join(dir, 'frames.ndjson');
    const cfg = {
      dataDir: path.join(dir, 'embedded-data'),
      startedMarker: 'LAGRANGE_NPM_RUNTIME_STARTED',
      stoppedMarker: 'LAGRANGE_NPM_RUNTIME_STOPPED',
      journeyReceiptPrefix: 'LAGRANGE_NPM_JOURNEY_RECEIPT=',
      sqlTimeoutMs: CUSTOM_SQL_TIMEOUT_MS,
    };
    const result = spawnSync(process.execPath, [consumerPath, JSON.stringify(cfg)], {
      cwd: dir,
      encoding: 'utf8',
      env: {...process.env, FRAMES_LOG: framesLog},
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /LAGRANGE_NPM_RUNTIME_STARTED/u);
    assert.match(result.stdout, /LAGRANGE_NPM_RUNTIME_STOPPED/u);
    const frames = fs.readFileSync(framesLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.ok(frames.length >= EXPECTED_MIN_QUERY_FRAMES, `got ${frames.length} frames`);
    for (const frame of frames) {
      assert.equal(frame.type, 'query');
      assert.equal(frame.timeoutMs, CUSTOM_SQL_TIMEOUT_MS);
    }
  });

test('npm package and installed runtime harnesses refuse before acting under passive probes',
  async () => {
    const previous = process.env.LAGRANGE_PROBE;
    process.env.LAGRANGE_PROBE = '1';
    try {
      await assert.rejects(buildNpmPackage(), /refused under LAGRANGE_PROBE=1/);
      await assert.rejects(verifyInstalledPackage({}), /refused under LAGRANGE_PROBE=1/);
      await assert.rejects(verifyInstalledRuntime('/absent', '/absent/data', '/absent/log'),
        /refused under LAGRANGE_PROBE=1/);
    } finally {
      if (previous === undefined) delete process.env.LAGRANGE_PROBE;
      else process.env.LAGRANGE_PROBE = previous;
    }
  });
