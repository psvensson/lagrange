/**
 * End-to-end empty-directory first-hour Hono developer onboarding replay proof.
 *
 * Exercises the exact documented developer journey from an empty directory
 * through the real CLI (`src/sea-entry.js`), real ComponentizeJS build (~13.3 MiB
 * WASM component), real single-node source server over live authenticated
 * PG-wire (bounded 256 KiB chunked `PUBLISH SERVICE ARTIFACT $1`), receipt-only
 * `service deploy` with server-derived non-default tenant (`postgres`) identity,
 * achieved readiness via `service inspect`, real authenticated Basic HTTP
 * invocation, live v0.1.0 -> v0.1.1 update at the same endpoint, negative wire
 * controls (>16 MiB `08P01` + retired single-blob rejection), and clean
 * `service remove` + server shutdown.
 */

import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

import pg from 'pg';

import {
  deriveTenantPackageId,
} from '../../src/control-plane/owners/service-install-catalog-contract.js';
import {PG_ERROR_CODE} from '../../src/runtime/pgwire-protocol-constants.js';
import {normalizeExternalServiceManifest} from
  '../../src/service/external-service-manifest.js';
import {ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES} from
  '../../src/service/artifact-payload-store-contract.js';
import {createPortAllocator} from '../../src/test-helpers/port-allocator.js';
import {scaleByMachineFactor} from '../../scripts/test-machine-factor.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const CLI_ENTRYPOINT = path.join(REPO_ROOT, 'src', 'sea-entry.js');
const REPO_NODE_MODULES = path.join(REPO_ROOT, 'node_modules');

const TEST_TIMEOUT_MS = 360_000;
const WAIT_TIMEOUT_MS = scaleByMachineFactor(120_000);
const POLL_INTERVAL_MS = 500;
const CLI_TIMEOUT_MS = scaleByMachineFactor(120_000);
const SERVER_SHUTDOWN_TIMEOUT_MS = 15_000;
const MIN_REAL_COMPONENT_BYTES = 1_048_576;
const OVERSIZED_PGWIRE_BYTES = 17 * 1024 * 1024;

const SERVICE_NAME = 'amounts';
const VERSION_V1 = '0.1.0';
const VERSION_V2 = '0.1.1';
const PG_USER = 'evaluator';
const PG_DATABASE = 'postgres';
const DEFAULT_TENANT = 'default';
const LOOPBACK_HOST = '127.0.0.1';
const SUMMARY_PATH = '/amounts/summary';
const HTTP_STATUS_OK = 200;
const HTTP_STATUS_BAD_REQUEST = 400;

const ports = createPortAllocator(import.meta.url);

async function runCli(args, {cwd, env = process.env, timeout = CLI_TIMEOUT_MS}) {
  const {stderr, stdout} = await execFileAsync(
    process.execPath,
    [CLI_ENTRYPOINT, ...args],
    {cwd, env, maxBuffer: 16 * 1024 * 1024, timeout},
  );
  return {stderr, stdout};
}

async function runNpmTest(cwd) {
  const {stderr, stdout} = await execFileAsync(
    'npm',
    ['test'],
    {cwd, env: process.env, maxBuffer: 8 * 1024 * 1024, timeout: CLI_TIMEOUT_MS},
  );
  return {stderr, stdout};
}

function parseLastJsonLine(stdout) {
  const lines = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  assert.ok(lines.length > 0, 'expected JSON output, got empty stdout');
  return JSON.parse(lines.at(-1));
}

async function applyV2PolicyEdits(amountsDir) {
  const servicePath = path.join(amountsDir, 'lagrange.service.js');
  const testPath = path.join(amountsDir, 'test', 'amounts.test.js');
  const origService = await readFile(servicePath, 'utf8');
  let nextService = origService.replace(
    'const VERSION = \'0.1.0\';',
    'const VERSION = \'0.1.1\';',
  );
  nextService = nextService.replace(
    '      totalCents,\n      transactions,\n    };',
    '      needsReview: totalCents > 4000,\n      totalCents,\n      transactions,\n    };',
  );
  const validationPattern =
    / {2}const rawAccountId = body\.accountId \?\? null;[\s\S]*? {2}const summary = await c\.env\.lagrange\.call/u;
  assert.match(nextService, validationPattern);
  nextService = nextService.replace(
    validationPattern,
    '  const accountId = body.accountId;\n' +
    '  if (!Number.isSafeInteger(accountId) || accountId < 0) {\n' +
    '    return c.json({error: \'invalid_account_id\'}, 400);\n' +
    '  }\n' +
    '  const summary = await c.env.lagrange.call',
  );
  assert.notEqual(nextService, origService);
  await writeFile(servicePath, nextService, 'utf8');

  const origTest = await readFile(testPath, 'utf8');
  let nextTest = origTest.replace(
    'assert.deepEqual(await response.json(), summary);',
    'assert.deepEqual(await response.json(), {\n' +
    '      ...summary,\n' +
    '      needsReview: summary.totalCents > 4000,\n' +
    '    });',
  );
  nextTest = nextTest.replace(
    '    [\'{"accountId":-1}\', \'invalid_account_id\'],',
    '    [\'{"accountId":-1}\', \'invalid_account_id\'],\n' +
    '    [\'{}\', \'invalid_account_id\'],',
  );
  assert.notEqual(nextTest, origTest);
  await writeFile(testPath, nextTest, 'utf8');
}

async function waitFor(label, predicate, serverProc, getServerLogs) {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  let lastDetail = null;
  while (Date.now() < deadline) {
    if (serverProc && serverProc.exitCode !== null) {
      throw new Error(
        `server exited prematurely (${serverProc.exitCode}) while waiting for ` +
        `${label}:\n${getServerLogs()}`,
      );
    }
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      lastDetail = error.message;
    }
    await delay(POLL_INTERVAL_MS);
  }
  throw new Error(
    `timed out waiting for ${label} (last: ${lastDetail}):\n${getServerLogs()}`,
  );
}

async function startSourceServer({
  adminWebSocketPort,
  dataDir,
  password,
  restApiPort,
  transportWebSocketPort,
}) {
  const logs = [];
  const child = spawn(
    process.execPath,
    [CLI_ENTRYPOINT, '--data-dir', dataDir],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        ADMIN_WS_HOST: LOOPBACK_HOST,
        ADMIN_WS_PORT: String(adminWebSocketPort),
        NODE_HOST_ID: 'onboarding-host',
        PARTITION_DEFAULT_REPLICA_COUNT: '1',
        PGWIRE_AUTH_DATABASE: PG_DATABASE,
        PGWIRE_AUTH_PASSWORD: password,
        PGWIRE_AUTH_USER: PG_USER,
        REST_API_PORT: String(restApiPort),
        TRANSPORT_WS_HOST: LOOPBACK_HOST,
        TRANSPORT_WS_PORT: String(transportWebSocketPort),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const capture = (chunk) => {
    logs.push(chunk.toString('utf8'));
    if (logs.length > 200) logs.shift();
  };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);
  const getLogs = () => logs.join('').slice(-6000);

  await waitFor('server /readyz', async () => {
    const res = await fetch(`http://${LOOPBACK_HOST}:${restApiPort}/readyz`);
    return res.status === HTTP_STATUS_OK;
  }, child, getLogs);

  return {child, getLogs};
}

async function stopSourceServer(child) {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGINT');
  const winner = await Promise.race([
    exited.then(() => 'exited'),
    delay(SERVER_SHUTDOWN_TIMEOUT_MS).then(() => 'timeout'),
  ]);
  if (winner === 'timeout' && child.exitCode === null) {
    child.kill('SIGKILL');
    await exited;
  }
}

async function scalePgWireListener(adminWebSocketPort, pgPort) {
  const res = await fetch(
    `http://${LOOPBACK_HOST}:${adminWebSocketPort}/api/admin/services/sys-postgres-wire/scale`,
    {
      body: JSON.stringify({
        replicaCount: 1,
        runtimeConfig: {
          authMode: 'password',
          host: LOOPBACK_HOST,
          portRangeEnd: pgPort,
          portRangeStart: pgPort,
          tlsMode: 'disable',
        },
      }),
      headers: {'content-type': 'application/json'},
      method: 'POST',
    },
  );
  const body = await res.text();
  assert.equal(res.status, HTTP_STATUS_OK, `scale pgwire failed: ${body}`);
}

function createPgConfig(pgPort, password) {
  return {
    connectionTimeoutMillis: 3_000,
    database: PG_DATABASE,
    host: LOOPBACK_HOST,
    password,
    port: pgPort,
    ssl: false,
    user: PG_USER,
  };
}

async function seedAccountActivityOverPgWire(pgConfig, serverProc, getLogs) {
  await waitFor('PG-wire listener ready', async () => {
    const probe = new pg.Client(pgConfig);
    try {
      await probe.connect();
      await probe.query('SELECT 1');
      return true;
    } finally {
      await probe.end().catch(() => {});
    }
  }, serverProc, getLogs);

  const client = new pg.Client(pgConfig);
  await client.connect();
  try {
    await client.query(
      'CREATE TABLE account_activity (' +
      'id INTEGER PRIMARY KEY, account_id INTEGER, amount_cents INTEGER)',
    );
    await client.query(
      'INSERT INTO account_activity (id, account_id, amount_cents) VALUES ' +
      '(1, 101, 1500), (2, 202, 4200), (3, 101, 2000), (4, 101, 500)',
    );
    const readback = await client.query(
      'SELECT account_id, COUNT(*) AS tx_count, SUM(amount_cents) AS total_cents ' +
      'FROM account_activity GROUP BY account_id ORDER BY account_id',
    );
    assert.equal(readback.rows.length, 2);
    assert.equal(Number(readback.rows[0].account_id), 101);
    assert.equal(Number(readback.rows[0].tx_count), 3);
    assert.equal(Number(readback.rows[0].total_cents), 4000);
    assert.equal(Number(readback.rows[1].account_id), 202);
    assert.equal(Number(readback.rows[1].tx_count), 1);
    assert.equal(Number(readback.rows[1].total_cents), 4200);
  } finally {
    await client.end();
  }
}

async function assertNegativeWireControls(pgConfig, artifactDigest) {
  // 1. >16 MiB PG-wire frame fails closed with SQLSTATE 08P01.
  const oversizedClient = new pg.Client(pgConfig);
  oversizedClient.on('error', () => {});
  await oversizedClient.connect();
  try {
    const giantParam = JSON.stringify({
      action: 'chunk',
      chunk_bytes: 'A'.repeat(OVERSIZED_PGWIRE_BYTES),
    });
    await assert.rejects(
      () => oversizedClient.query('PUBLISH SERVICE ARTIFACT $1', [giantParam]),
      (err) => err.code === PG_ERROR_CODE.PROTOCOL_VIOLATION,
      'PG-wire frame > 16 MiB must fail with 08P01',
    );
  } finally {
    await oversizedClient.end().catch(() => {});
  }

  // 2. Single-blob {artifact_digest, bytes} payload fails closed.
  const singleBlobClient = new pg.Client(pgConfig);
  await singleBlobClient.connect();
  try {
    await assert.rejects(
      () => singleBlobClient.query('PUBLISH SERVICE ARTIFACT $1', [
        JSON.stringify({
          artifact_digest: artifactDigest,
          bytes: Buffer.from('single-blob-disallowed').toString('base64'),
          media_type: 'application/wasm',
        }),
      ]),
      (err) => err instanceof Error && err.message.length > 0,
      'single-blob {artifact_digest, bytes} must fail closed',
    );
  } finally {
    await singleBlobClient.end();
  }
}

async function postSummary(restApiPort, password, body) {
  const auth = `Basic ${Buffer.from(`${PG_USER}:${password}`, 'utf8').toString('base64')}`;
  const res = await fetch(`http://${LOOPBACK_HOST}:${restApiPort}${SUMMARY_PATH}`, {
    body: JSON.stringify(body),
    headers: {
      'authorization': auth,
      'content-type': 'application/json',
    },
    method: 'POST',
  });
  const text = await res.text();
  return {body: JSON.parse(text), status: res.status};
}

async function waitForInspectVersionReady(cliEnv, cwd, expectedVersion, serverProc, getLogs) {
  return waitFor(`service inspect ${SERVICE_NAME} (${expectedVersion})`, async () => {
    const {stdout} = await runCli(['service', 'inspect', SERVICE_NAME], {cwd, env: cliEnv});
    const inspected = parseLastJsonLine(stdout);
    if (inspected.ready === true && inspected.row?.version === expectedVersion) {
      return inspected;
    }
    return null;
  }, serverProc, getLogs);
}

async function prepareReceiptOnlyDir(targetDir, sourceProjectDir) {
  await mkdir(path.join(targetDir, '.lagrange'), {recursive: true});
  await copyFile(
    path.join(sourceProjectDir, '.lagrange', 'publish-receipt.json'),
    path.join(targetDir, '.lagrange', 'publish-receipt.json'),
  );
  const entries = await readdir(path.join(targetDir, '.lagrange'));
  assert.deepEqual(entries, ['publish-receipt.json']);
}

describe('first-hour Hono onboarding empty-directory replay', () => {
  it('scaffolds, builds, publishes in bounded 256 KiB chunks, deploys v0.1.0 ' +
    'and updates to v0.1.1 over live PG-wire + Basic HTTP, and removes cleanly',
  {timeout: TEST_TIMEOUT_MS},
  async (t) => {
    const evalRoot = await mkdtemp(path.join(tmpdir(), 'lagrange-first-hour-replay-'));
    const amountsDir = path.join(evalRoot, SERVICE_NAME);
    const amountsOriginalDir = path.join(evalRoot, 'amounts-original');
    const receiptOnlyV1Dir = path.join(evalRoot, 'receipt-only-v1');
    const receiptOnlyV2Dir = path.join(evalRoot, 'receipt-only-v2');
    const nodeDataDir = path.join(evalRoot, 'node-data');
    let serverProc = null;

    try {
      // Share repo node_modules at evalRoot so the fresh Hono scaffold resolves
      // pinned hono cleanly offline while keeping amounts/ itself pristine.
      await symlink(REPO_NODE_MODULES, path.join(evalRoot, 'node_modules'), 'dir');

      // 1. Scaffold v0.1.0 from empty directory, test, generate, and build.
      await runCli(['service', 'init', SERVICE_NAME, '--framework', 'hono'], {cwd: evalRoot});
      await runNpmTest(amountsDir);
      await runCli(['service', 'generate', '.'], {cwd: amountsDir});
      const buildV1 = parseLastJsonLine(
        (await runCli(['service', 'build', '.'], {cwd: amountsDir})).stdout,
      );
      const v1WasmSize = (await stat(path.join(amountsDir, '.lagrange', 'component.wasm'))).size;
      assert.ok(
        v1WasmSize > MIN_REAL_COMPONENT_BYTES,
        `expected real >1 MiB Hono component, got ${v1WasmSize} bytes`,
      );
      const expectedV1Chunks = Math.ceil(
        v1WasmSize / ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES,
      );
      assert.ok(expectedV1Chunks >= 2, `expected multi-chunk upload, got ${expectedV1Chunks}`);

      // Save v0.1.0 .lagrange build output before applying v0.1.1 edits.
      await mkdir(amountsOriginalDir, {recursive: true});
      await cp(
        path.join(amountsDir, '.lagrange'),
        path.join(amountsOriginalDir, '.lagrange'),
        {recursive: true},
      );

      // 2. Apply v0.1.1 edits, test, generate, and build.
      await applyV2PolicyEdits(amountsDir);
      await runNpmTest(amountsDir);
      await runCli(['service', 'generate', '.'], {cwd: amountsDir});
      const buildV2 = parseLastJsonLine(
        (await runCli(['service', 'build', '.'], {cwd: amountsDir})).stdout,
      );
      assert.notEqual(buildV2.digest, buildV1.digest);

      // 3. Boot real single-node source server, scale PG-wire, seed fixture.
      const {adminWebSocketPort, restApiPort, transportWebSocketPort} =
        ports.getListenerPorts();
      const pgPort = ports.getPort();
      const password = randomUUID();
      const server = await startSourceServer({
        adminWebSocketPort,
        dataDir: nodeDataDir,
        password,
        restApiPort,
        transportWebSocketPort,
      });
      serverProc = server.child;
      await scalePgWireListener(adminWebSocketPort, pgPort);

      const pgConfig = createPgConfig(pgPort, password);
      await seedAccountActivityOverPgWire(pgConfig, serverProc, server.getLogs);

      // 4. Negative wire controls: >16 MiB -> 08P01 & single-blob rejected.
      await assertNegativeWireControls(pgConfig, buildV1.digest);

      const cliEnv = {
        ...process.env,
        PGCONNECT_TIMEOUT: '5',
        PGDATABASE: PG_DATABASE,
        PGHOST: LOOPBACK_HOST,
        PGPASSWORD: password,
        PGPORT: String(pgPort),
        PGUSER: PG_USER,
      };

      // 5. Real bounded chunked `service publish` v0.1.0 over live PG-wire.
      const publishV1Summary = parseLastJsonLine(
        (await runCli(['service', 'publish', amountsOriginalDir], {
          cwd: evalRoot,
          env: cliEnv,
        })).stdout,
      );
      assert.equal(publishV1Summary.alreadySealed, false);
      assert.equal(publishV1Summary.chunkCount, expectedV1Chunks);
      assert.equal(publishV1Summary.tenantId, PG_DATABASE);

      const publishV1Replay = parseLastJsonLine(
        (await runCli(['service', 'publish', amountsOriginalDir], {
          cwd: evalRoot,
          env: cliEnv,
        })).stdout,
      );
      assert.equal(publishV1Replay.alreadySealed, true);
      assert.equal(publishV1Replay.chunkCount, expectedV1Chunks);
      assert.equal(publishV1Replay.tenantId, PG_DATABASE);
      assert.equal(publishV1Replay.packageId, publishV1Summary.packageId);

      const receiptV1 = JSON.parse(await readFile(
        path.join(amountsOriginalDir, '.lagrange', 'publish-receipt.json'),
        'utf8',
      ));
      const normalizedV1 = normalizeExternalServiceManifest(receiptV1.manifest).manifest;
      const expectedV1PackageId = deriveTenantPackageId(normalizedV1, PG_DATABASE);
      const wrongDefaultV1PackageId = deriveTenantPackageId(normalizedV1, DEFAULT_TENANT);
      assert.equal(receiptV1.tenantId, PG_DATABASE);
      assert.equal(receiptV1.packageId, expectedV1PackageId);
      assert.equal(publishV1Summary.packageId, receiptV1.packageId);
      assert.notEqual(receiptV1.packageId, wrongDefaultV1PackageId);
      assert.ok(receiptV1.payloadDigest.startsWith('sha256:'));
      assert.ok(receiptV1.manifestDigest.startsWith('sha256:'));

      // 6. Deploy v0.1.0 from a receipt-only directory and await readiness.
      await prepareReceiptOnlyDir(receiptOnlyV1Dir, amountsOriginalDir);
      const deployV1 = parseLastJsonLine(
        (await runCli(
          ['service', 'deploy', receiptOnlyV1Dir, '--idempotency-key', 'amounts-0.1.0'],
          {cwd: evalRoot, env: cliEnv},
        )).stdout,
      );
      assert.equal(deployV1.packageId, receiptV1.packageId);
      const inspectV1 = await waitForInspectVersionReady(
        cliEnv, evalRoot, VERSION_V1, serverProc, server.getLogs,
      );
      assert.equal(inspectV1.ready, true);
      assert.equal(inspectV1.row.version, VERSION_V1);

      // 7. Authenticated HTTP Basic invocation of v0.1.0.
      const v1Acct101 = await postSummary(restApiPort, password, {accountId: 101});
      assert.equal(v1Acct101.status, HTTP_STATUS_OK, JSON.stringify(v1Acct101));
      assert.equal(v1Acct101.body.accountId, 101);
      assert.equal(v1Acct101.body.transactions, 3);
      assert.equal(v1Acct101.body.totalCents, 4000);

      const v1Acct202 = await postSummary(restApiPort, password, {accountId: 202});
      assert.equal(v1Acct202.status, HTTP_STATUS_OK, JSON.stringify(v1Acct202));
      assert.equal(v1Acct202.body.accountId, 202);
      assert.equal(v1Acct202.body.transactions, 1);
      assert.equal(v1Acct202.body.totalCents, 4200);

      // 8. Real bounded chunked publish + receipt-only deploy of v0.1.1.
      const publishV2Summary = parseLastJsonLine(
        (await runCli(['service', 'publish', amountsDir], {
          cwd: evalRoot,
          env: cliEnv,
        })).stdout,
      );
      assert.equal(publishV2Summary.tenantId, PG_DATABASE);
      assert.ok(publishV2Summary.chunkCount >= 2);

      const receiptV2 = JSON.parse(await readFile(
        path.join(amountsDir, '.lagrange', 'publish-receipt.json'),
        'utf8',
      ));
      const normalizedV2 = normalizeExternalServiceManifest(receiptV2.manifest).manifest;
      assert.equal(receiptV2.tenantId, PG_DATABASE);
      assert.equal(receiptV2.packageId, deriveTenantPackageId(normalizedV2, PG_DATABASE));
      assert.notEqual(receiptV2.packageId, receiptV1.packageId);

      await prepareReceiptOnlyDir(receiptOnlyV2Dir, amountsDir);
      const deployV2 = parseLastJsonLine(
        (await runCli(
          ['service', 'deploy', receiptOnlyV2Dir, '--idempotency-key', 'amounts-0.1.1'],
          {cwd: evalRoot, env: cliEnv},
        )).stdout,
      );
      assert.equal(deployV2.packageId, receiptV2.packageId);
      const inspectV2 = await waitForInspectVersionReady(
        cliEnv, evalRoot, VERSION_V2, serverProc, server.getLogs,
      );
      assert.equal(inspectV2.ready, true);
      assert.equal(inspectV2.row.version, VERSION_V2);

      // 9. Authenticated HTTP Basic invocation of v0.1.1 at the same endpoint.
      const v2Acct202 = await postSummary(restApiPort, password, {accountId: 202});
      assert.equal(v2Acct202.status, HTTP_STATUS_OK, JSON.stringify(v2Acct202));
      assert.equal(v2Acct202.body.accountId, 202);
      assert.equal(v2Acct202.body.transactions, 1);
      assert.equal(v2Acct202.body.totalCents, 4200);
      assert.equal(v2Acct202.body.needsReview, true);

      const v2Acct101 = await postSummary(restApiPort, password, {accountId: 101});
      assert.equal(v2Acct101.status, HTTP_STATUS_OK, JSON.stringify(v2Acct101));
      assert.equal(v2Acct101.body.needsReview, false);

      const v2Empty = await postSummary(restApiPort, password, {});
      assert.equal(v2Empty.status, HTTP_STATUS_BAD_REQUEST, JSON.stringify(v2Empty));
      assert.deepEqual(v2Empty.body, {error: 'invalid_account_id'});

      // 10. Clean `service remove` via live CLI.
      const removed = parseLastJsonLine(
        (await runCli(
          ['service', 'remove', SERVICE_NAME, '--idempotency-key', 'amounts-remove'],
          {cwd: evalRoot, env: cliEnv},
        )).stdout,
      );
      assert.equal(removed.rows.length, 1);
      assert.equal(removed.rows[0].service_name, SERVICE_NAME);
      assert.equal(removed.rows[0].desired_state, 'removed');

      const v2WasmSize = (await stat(path.join(amountsDir, '.lagrange', 'component.wasm'))).size;
      t.diagnostic(JSON.stringify({
        tenantId: receiptV1.tenantId,
        v1ChunkCount: publishV1Summary.chunkCount,
        v1DeployPackageId: deployV1.packageId,
        v1PackageId: receiptV1.packageId,
        v1ReplayAlreadySealed: publishV1Replay.alreadySealed,
        v1WasmBytes: v1WasmSize,
        v2ChunkCount: publishV2Summary.chunkCount,
        v2DeployPackageId: deployV2.packageId,
        v2PackageId: receiptV2.packageId,
        v2WasmBytes: v2WasmSize,
      }));
    } finally {
      await stopSourceServer(serverProc);
      await rm(evalRoot, {force: true, recursive: true});
    }
  });
});
