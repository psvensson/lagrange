/**
 * Live Docker product qualification test for Scenario B (`tidb-distributed-risk-decision`).
 *
 * Boots a real `postgres:17-alpine` container (with `wal_level=logical` for
 * real `test_decoding` logical replication slot WAL CDC) and a real
 * `redis:7-alpine` (Valkey-compatible RESP2) container on ephemeral localhost
 * ports, connects with the real `pg` (`node-postgres`) driver and the real
 * TCP/RESP2 `createValkeyRespClient`, constructs genuine v2 campaign headers
 * and run records directly from observed host facts, git commit, and real
 * `docker inspect` / version queries (zero `buildFixtureHeader`,
 * `buildFixtureRun`, `containerIdForSlot`, or `applyLiveContainerIdentity`),
 * and proves:
 * 1. The 4 live single-primary PostgreSQL + Valkey configurations
 *    (`pg-single-primary`, `pg-plpgsql-single-primary`,
 *    `pg-valkey-sync-write-through`, `pg-valkey-async-stream` with real
 *    `test_decoding` WAL logical replication slot decoding) qualify to
 *    `CLAIM_CELL_STATUS.VALID_OBSERVED`.
 * 2. Attempting to qualify `lagrange` (`lagrange-3node`) against `pgContainer`
 *    or `createScenarioBCompiledServiceHarness` is rejected with
 *    `CLAIM_CELL_STATUS.INVALID_MEASUREMENT` (`CANDIDATE_IMAGE_IS_COMPARATOR_IMAGE`,
 *    `PRODUCT_IDENTITY_MISMATCH`, `EMULATED_PRODUCT`).
 */
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, before, describe, it} from 'node:test';

import pg from 'pg';

import {
  compileScenarioBRiskDecisionService,
  createScenarioBCompiledServiceHarness,
} from '../../../../examples/scenario-b-risk-decision/scenario-b-service-harness.js';
import {execGit} from '../../../../scripts/checks/git-invocation.js';
import {
  ADMISSION_REASON,
  CLAIM_CELL_STATUS,
  CLAIM_KIND,
  evaluateBenchmarkClaimAdmission,
} from '../benchmark-claim-admission.js';
import {createValkeyRespClient} from '../benchmark-oltp-attempt-capture.js';
import {
  BENCHMARK_SCENARIO,
  CLOSURE_STATUS,
  EXECUTION_TARGET,
  RAW_OBSERVATION_SCHEMA,
  RAW_RECORD_TYPE,
  READINESS_STATE,
  STORAGE_KIND,
  computeRunObservationsDigest,
  validateCampaignHeader,
  validateRunRecord,
} from '../raw-observation-record.js';
import {contentIdentityOf} from '../real-product-identity.js';
import {executeBenchmarkWorkload} from '../real-product-workload-drivers.js';
import {
  SCENARIO_B_EXECUTION_MODE,
  SCENARIO_B_TARGET_ID,
  getScenarioBConfiguration,
} from '../scenario-b-configuration-registry.js';
import {generateScenarioBRiskDataset} from '../scenario-b-risk-dataset.js';

const {Client: PgClient} = pg;

const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySort = Function.call.bind(Array.prototype.sort);
const regexpExec = Function.call.bind(RegExp.prototype.exec);
const stringIncludes = Function.call.bind(String.prototype.includes);
const stringTrim = Function.call.bind(String.prototype.trim);

const PG_IMAGE = 'postgres:17-alpine';
const VALKEY_IMAGE = 'redis:7-alpine';
const DB_USER = 'bench';
const DB_PASSWORD = 'bench';
const DB_NAME = 'bench_scenario_b';
const SWEEP_DIGEST = createHash('sha256').update('live-qual-sweep-v2').digest('hex');
const MANIFEST_DIGEST =
  `sha256:${createHash('sha256').update('live-qual-campaign-manifest-v2').digest('hex')}`;

const LIVE_SUFFICIENT_WORKLOAD = Object.freeze({
  profileId: 'smoke',
  seed: 20261030,
  workers: 2,
  warmupOperationsPerWorker: 2,
  measurementOperationsPerWorker: 50,
  targetGraphShape: 'fan-out',
});

let compiledRiskService = null;
let pgContainer = null;
let valkeyContainer = null;
let observedHostFacts = null;
let observedGitCommit = null;

function observeLocalHostFacts() {
  const hostname = os.hostname();
  const bootId = stringTrim(fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8'));
  const cpus = os.cpus().length;
  const memGb = Math.max(1, Math.round(os.totalmem() / (1024 ** 3)));
  let clientIp = '127.0.0.2';
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const addr of entries || []) {
      if (addr && addr.family === 'IPv4' && !addr.internal && addr.address) {
        clientIp = addr.address;
        break;
      }
    }
    if (clientIp !== '127.0.0.2') break;
  }
  return Object.freeze({
    hostId: hostname,
    hostname,
    bootId,
    cpus,
    memGb,
    productIp: '127.0.0.1',
    clientIp,
  });
}

function observeGitHeadCommit() {
  const head = stringTrim(execGit(['rev-parse', 'HEAD'], {encoding: 'utf8'}));
  return /^[0-9a-f]{40}$/u.test(head) ?
    head :
    createHash('sha256').update('live-qual-commit').digest('hex').slice(0, 40);
}

function parseDockerMappedPort(containerName, containerPort) {
  const out = stringTrim(
    execFileSync('docker', ['port', containerName, `${containerPort}/tcp`], {encoding: 'utf8'}),
  );
  const match = regexpExec(/:(\d+)$/mu, out);
  if (!match) {
    throw new Error(`Unable to parse mapped port for ${containerName}:${containerPort}: ${out}`);
  }
  return Number(match[1]);
}

function joinCommandField(val, fallback) {
  if (Array.isArray(val)) return val.join(' ');
  return String(val || fallback);
}

function inspectDockerContainer(containerName, imageRef) {
  const raw = JSON.parse(
    execFileSync('docker', ['inspect', containerName], {encoding: 'utf8'}),
  )[0];
  const imageInspect = JSON.parse(
    execFileSync('docker', ['image', 'inspect', imageRef], {encoding: 'utf8'}),
  )[0];
  const imageId = String(raw.Image || imageInspect.Id);
  const repoDigest = imageInspect.RepoDigests?.[0] || `${imageRef}@${imageId}`;
  const contentIdentity = contentIdentityOf(imageInspect.RootFS?.Layers || []) || imageId;
  return {
    containerId: String(raw.Id),
    imageRef,
    imageId,
    repoDigest,
    contentIdentity,
    imageStore: 'docker',
    provenance: `registry:${repoDigest}`,
    entrypoint: joinCommandField(raw.Config?.Entrypoint, 'docker-entrypoint.sh'),
    cmd: joinCommandField(raw.Config?.Cmd, ''),
    startedAt: String(raw.State?.StartedAt || new Date().toISOString()),
  };
}

async function waitForPostgresReady({host, port, timeoutMs = 30000}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    const client = new PgClient({
      host, port, user: DB_USER, password: DB_PASSWORD, database: DB_NAME,
    });
    try {
      await client.connect();
      const res = await client.query('SELECT version() AS version');
      const versionText = stringTrim(String(res.rows?.[0]?.version || ''));
      await client.end();
      if (versionText) return versionText;
    } catch (err) {
      lastErr = err;
      try {
        await client.end();
      } catch {
        // Ignore cleanup failure while container is starting.
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw new Error(`PostgreSQL container failed readiness within ${timeoutMs}ms: ${lastErr?.message}`);
}

async function waitForValkeyReady({containerName, host, port, timeoutMs = 20000}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    const client = createValkeyRespClient({host, port, timeoutMs: 2000});
    try {
      await client.connect();
      const pong = await client.ping();
      await client.quit();
      if (pong === 'PONG') {
        return stringTrim(
          execFileSync('docker', ['exec', containerName, 'redis-server', '--version'], {
            encoding: 'utf8',
          }),
        );
      }
    } catch (err) {
      lastErr = err;
      try {
        await client.quit();
      } catch {
        // Ignore cleanup failure while container is starting.
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  throw new Error(`Valkey container failed readiness within ${timeoutMs}ms: ${lastErr?.message}`);
}

function removeContainerQuietly(name) {
  if (!name) return;
  try {
    execFileSync('docker', ['rm', '-f', name], {stdio: 'ignore'});
  } catch {
    // Container already removed.
  }
}

before(async () => {
  compiledRiskService = await compileScenarioBRiskDecisionService();
  observedHostFacts = observeLocalHostFacts();
  observedGitCommit = observeGitHeadCommit();
  const suffix = `${process.pid}-${Date.now()}`;
  const pgName = `scen-b-qual-pg-${suffix}`;
  const vkName = `scen-b-qual-vk-${suffix}`;

  execFileSync('docker', [
    'run', '-d', '--rm',
    '--name', pgName,
    '-e', `POSTGRES_USER=${DB_USER}`,
    '-e', `POSTGRES_PASSWORD=${DB_PASSWORD}`,
    '-e', `POSTGRES_DB=${DB_NAME}`,
    '-p', '127.0.0.1:0:5432',
    PG_IMAGE,
    'postgres',
    '-c', 'wal_level=logical',
    '-c', 'max_replication_slots=4',
    '-c', 'max_wal_senders=4',
  ], {stdio: 'ignore'});

  execFileSync('docker', [
    'run', '-d', '--rm',
    '--name', vkName,
    '-p', '127.0.0.1:0:6379',
    VALKEY_IMAGE,
  ], {stdio: 'ignore'});

  const pgPort = parseDockerMappedPort(pgName, 5432);
  const vkPort = parseDockerMappedPort(vkName, 6379);
  const [pgVersion, vkVersion] = await Promise.all([
    waitForPostgresReady({host: '127.0.0.1', port: pgPort}),
    waitForValkeyReady({containerName: vkName, host: '127.0.0.1', port: vkPort}),
  ]);
  const pgMeta = inspectDockerContainer(pgName, PG_IMAGE);
  const vkMeta = inspectDockerContainer(vkName, VALKEY_IMAGE);

  pgContainer = {
    name: pgName,
    host: '127.0.0.1',
    port: pgPort,
    reportedVersion: pgVersion,
    ...pgMeta,
  };
  valkeyContainer = {
    name: vkName,
    host: '127.0.0.1',
    port: vkPort,
    reportedVersion: vkVersion,
    ...vkMeta,
  };
});

after(() => {
  removeContainerQuietly(pgContainer?.name);
  removeContainerQuietly(valkeyContainer?.name);
});

function buildObservedProductsForTarget(targetId) {
  const cfg = getScenarioBConfiguration(targetId);
  const pgProduct = {
    role: targetId === SCENARIO_B_TARGET_ID.LAGRANGE_3NODE ? 'lagrange-node' : 'postgres-primary',
    host: pgContainer.host,
    containerId: pgContainer.containerId,
    imageRef: pgContainer.imageRef,
    imageId: pgContainer.imageId,
    repoDigest: pgContainer.repoDigest,
    contentIdentity: pgContainer.contentIdentity,
    imageStore: pgContainer.imageStore,
    provenance: pgContainer.provenance,
    reportedVersion: pgContainer.reportedVersion,
    entrypoint: pgContainer.entrypoint,
    cmd: pgContainer.cmd,
    startedAt: pgContainer.startedAt,
  };
  if (!cfg.adapters.requiresCachePreloadVerification) {
    return [pgProduct];
  }
  return [
    pgProduct,
    {
      role: 'valkey-cache',
      host: valkeyContainer.host,
      containerId: valkeyContainer.containerId,
      imageRef: valkeyContainer.imageRef,
      imageId: valkeyContainer.imageId,
      repoDigest: valkeyContainer.repoDigest,
      contentIdentity: valkeyContainer.contentIdentity,
      imageStore: valkeyContainer.imageStore,
      provenance: valkeyContainer.provenance,
      reportedVersion: valkeyContainer.reportedVersion,
      entrypoint: valkeyContainer.entrypoint,
      cmd: valkeyContainer.cmd,
      startedAt: valkeyContainer.startedAt,
    },
  ];
}

function buildObservedRunRecord({
  campaignId, targetId, subkind, offeredRatePerSec, repetition, output: rawOutput,
}) {
  const output = JSON.parse(JSON.stringify(rawOutput));
  const products = buildObservedProductsForTarget(targetId);
  const roles = arrayMap(products, (p) => ({
    role: p.role,
    host: p.host,
    containerId: p.containerId,
  }));
  const storage = arrayMap(products, (p) => ({
    containerId: p.containerId,
    mount: '/data',
    kind: STORAGE_KIND.CONTAINER_LAYER,
  }));
  const hosts = [
    {
      hostId: observedHostFacts.hostId,
      ip: observedHostFacts.productIp,
      hostname: observedHostFacts.hostname,
      bootId: observedHostFacts.bootId,
      cpus: observedHostFacts.cpus,
      memGb: observedHostFacts.memGb,
    },
    {
      hostId: `${observedHostFacts.hostId}-client`,
      ip: observedHostFacts.clientIp,
      hostname: observedHostFacts.hostname,
      bootId: observedHostFacts.bootId,
      cpus: observedHostFacts.cpus,
      memGb: observedHostFacts.memGb,
    },
  ];
  const run = {
    recordType: RAW_RECORD_TYPE.RUN,
    schemaVersion: RAW_OBSERVATION_SCHEMA.V2,
    campaignId,
    runId: `${campaignId}-${targetId}-${subkind}-${offeredRatePerSec}-${repetition}`,
    claimKey: `${targetId}/${BENCHMARK_SCENARIO.B}/${subkind}/${offeredRatePerSec}/${repetition}`,
    targetId,
    scenario: BENCHMARK_SCENARIO.B,
    subkind,
    executionTarget: EXECUTION_TARGET.LAB,
    identity: {
      harness: {
        gitCommit: observedGitCommit,
        checkoutDirty: false,
        driverSourceSha256: output.identity.harness.driverSourceSha256,
        adapterIds: [...output.identity.harness.adapterIds],
      },
      products,
      productsAfterWindow: structuredClone(products),
      publication: null,
    },
    plan: {
      ...output.plan,
      manifestDigest: MANIFEST_DIGEST,
    },
    deployment: {
      hosts,
      roles,
      storage,
      readiness: {
        state: READINESS_STATE.READY,
        observedAt: new Date().toISOString(),
        evidence: {pgPort: pgContainer.port, valkeyPort: valkeyContainer.port},
      },
      dataset: output.deployment.dataset,
      placement: null,
      endpoint: {
        host: pgContainer.host,
        port: pgContainer.port,
        containerId: pgContainer.containerId,
        protocol: 'pg-wire',
      },
      loadGenerator: {
        host: observedHostFacts.clientIp,
        nodeVersion: process.version,
        driverVersions: {pg: '8.13.0'},
      },
      events: [],
      closure: {status: CLOSURE_STATUS.COMPLETE, unclosed: []},
    },
    measurementProvenance: output.measurementProvenance,
    observations: output.observations,
    correctness: {
      ...output.correctness,
      semanticGate: null,
    },
    rawObservationsDigest: '',
  };
  run.rawObservationsDigest = computeRunObservationsDigest(run);
  validateRunRecord(run);
  return run;
}

function buildObservedCampaignHeader(runs) {
  const first = runs[0];
  const adapterIds = arraySort([
    ...new Set(arrayMap(runs, (r) => r.identity.harness.adapterIds[0])),
  ]);
  const pins = [];
  const seenKey = new Set();
  for (const run of runs) {
    const cfg = getScenarioBConfiguration(run.targetId);
    for (const p of run.identity.products) {
      const key = `${run.targetId}|${p.role}`;
      if (seenKey.has(key)) continue;
      seenKey.add(key);
      pins.push({
        targetId: run.targetId,
        product: cfg.engineFamily,
        role: p.role,
        contentIdentity: p.contentIdentity,
        reportedVersion: p.reportedVersion,
        images: [{
          host: p.host,
          imageId: p.imageId,
          repoDigest: p.repoDigest,
          imageStore: p.imageStore,
          provenance: p.provenance,
        }],
      });
    }
  }
  const header = {
    recordType: RAW_RECORD_TYPE.CAMPAIGN_HEADER,
    schemaVersion: RAW_OBSERVATION_SCHEMA.V2,
    campaignId: first.campaignId,
    startedAt: new Date().toISOString(),
    manifestDigest: MANIFEST_DIGEST,
    harness: {
      gitCommit: first.identity.harness.gitCommit,
      checkoutDirty: false,
      driverSourceSha256: first.identity.harness.driverSourceSha256,
      adapterIds,
    },
    executionTarget: EXECUTION_TARGET.LAB,
    physicalHosts: first.deployment.hosts,
    products: pins,
  };
  validateCampaignHeader(header);
  return header;
}

async function runLiveScenarioBTarget({
  targetId,
  subkind = 'fan-out',
  repetition = 1,
  offeredRatePerSec = 500,
  workload = LIVE_SUFFICIENT_WORKLOAD,
}) {
  const cfg = getScenarioBConfiguration(targetId);
  const evidenceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scen-b-live-qual-'));
  let svcHarness = null;
  try {
    if (cfg.executionMode === SCENARIO_B_EXECUTION_MODE.COLOCATED_COMPUTE_SERVICE) {
      const ds = generateScenarioBRiskDataset({
        profileId: workload.profileId,
        seed: workload.seed,
      });
      svcHarness = await createScenarioBCompiledServiceHarness({
        compiledService: compiledRiskService,
        dataset: ds,
      });
    }
    const output = await executeBenchmarkWorkload({
      targetId,
      system: cfg.systemId,
      scenario: BENCHMARK_SCENARIO.B,
      subkind,
      connection: {
        endpoint: {host: pgContainer.host, port: pgContainer.port},
        credentials: {user: DB_USER, password: DB_PASSWORD, database: DB_NAME},
        databaseName: DB_NAME,
        ...(cfg.adapters.requiresCachePreloadVerification ?
          {valkeyEndpoint: {host: valkeyContainer.host, port: valkeyContainer.port}} : {}),
      },
      plan: {
        offeredRatePerSec,
        repetition,
        orderIndex: repetition - 1,
        workload: {...workload, targetGraphShape: subkind},
        sweepPlanSha256: SWEEP_DIGEST,
      },
      drivers: {
        createPgClient: (opts) => new PgClient({
          ...opts,
          host: pgContainer.host,
          port: pgContainer.port,
        }),
        ...(svcHarness ?
          {serviceInvoker: (req, callOpts) => svcHarness.executeDecision(req, callOpts)} : {}),
      },
      evidenceDir,
    });
    const run = buildObservedRunRecord({
      campaignId: 'scenario-b-live-qualification',
      targetId,
      subkind,
      offeredRatePerSec,
      repetition,
      output,
    });
    return {run, output};
  } finally {
    if (svcHarness) await svcHarness.shutdown();
    fs.rmSync(evidenceDir, {recursive: true, force: true});
  }
}

describe('Scenario B Live Docker Product Qualification (PostgreSQL 17 + RESP2 Valkey + Logical WAL CDC)', () => {
  it('qualifies all 4 live single-primary PostgreSQL + Valkey configurations to VALID_OBSERVED with real pg, TCP RESP2, and test_decoding WAL CDC', async () => {
    const liveTargets = [
      SCENARIO_B_TARGET_ID.PG_SINGLE_PRIMARY,
      SCENARIO_B_TARGET_ID.PG_PLPGSQL_SINGLE_PRIMARY,
      SCENARIO_B_TARGET_ID.PG_VALKEY_SYNC_WRITE_THROUGH,
      SCENARIO_B_TARGET_ID.PG_VALKEY_ASYNC_STREAM,
    ];

    for (const targetId of liveTargets) {
      const {run: r1} = await runLiveScenarioBTarget({targetId, repetition: 1});
      const {run: r2} = await runLiveScenarioBTarget({targetId, repetition: 2});

      assert.equal(r1.correctness.scenarioBVerification.emulatedProduct, false, targetId);
      assert.equal(r1.measurementProvenance.emulatedProduct, false, targetId);
      assert.equal(
        r1.deployment.dataset.verification.checksumSource,
        'observed-storage-readback',
        targetId,
      );
      assert.equal(r1.correctness.finalState.status, 'reconciled', targetId);

      if (targetId === SCENARIO_B_TARGET_ID.PG_VALKEY_SYNC_WRITE_THROUGH ||
          targetId === SCENARIO_B_TARGET_ID.PG_VALKEY_ASYNC_STREAM) {
        const expectedMode = targetId === SCENARIO_B_TARGET_ID.PG_VALKEY_SYNC_WRITE_THROUGH ?
          'synchronous-write-through' : 'asynchronous-cdc-stream';
        assert.equal(r1.observations.requests[0].effectSummary.preloadMode, expectedMode, targetId);
        if (targetId === SCENARIO_B_TARGET_ID.PG_VALKEY_ASYNC_STREAM) {
          const ver = r1.deployment.dataset.verification;
          assert.equal(ver.cdcSlotPlugin, 'test_decoding');
          assert.ok(ver.cdcDecodedChanges > 0);
          assert.ok(typeof ver.cdcStartLsn === 'string' && ver.cdcStartLsn.length > 0);
          assert.ok(typeof ver.cdcEndLsn === 'string' && ver.cdcEndLsn.length > 0);
          assert.notEqual(ver.cdcStartLsn, ver.cdcEndLsn);
        }
        for (const req of r1.observations.requests) {
          for (const stmt of req.attempts[0].statements) {
            const cmdText = typeof stmt === 'string' ? stmt : stmt.sql;
            assert.equal(stringIncludes(cmdText, 'LRANGE scenario-b:events:'), true, cmdText);
            assert.equal(stringIncludes(cmdText, 'SELECT'), false, cmdText);
          }
        }
      }

      const header = buildObservedCampaignHeader([r1, r2]);
      const claim = {
        claimKey: `${targetId}/${BENCHMARK_SCENARIO.B}/fan-out`,
        targetId,
        scenario: BENCHMARK_SCENARIO.B,
        subkind: 'fan-out',
        claimKind: CLAIM_KIND.DECISION_THROUGHPUT,
        minDistinctHosts: 1,
        forensicReceiptIds: [],
        declared: null,
      };
      const cell = evaluateBenchmarkClaimAdmission({
        claim,
        runs: [{file: 'raw.ndjson', run: r1}, {file: 'raw.ndjson', run: r2}],
        campaignHeaders: new Map([[header.campaignId, header]]),
        retainedReferences: [],
        invalidations: [],
      });
      assert.equal(
        cell.status,
        CLAIM_CELL_STATUS.VALID_OBSERVED,
        `${targetId}: ${arrayJoin(cell.reasons, ', ')}`,
      );
      assert.equal(cell.metrics.accounting.committed, 200, targetId);
      assert.equal(cell.metrics.capacity.byRate[0].repetitions, 2, targetId);
    }
  });

  it('rejects attempting to qualify lagrange against pgContainer and createScenarioBCompiledServiceHarness', async () => {
    const targetId = SCENARIO_B_TARGET_ID.LAGRANGE_3NODE;
    const {run: r1} = await runLiveScenarioBTarget({targetId, repetition: 1});
    const {run: r2} = await runLiveScenarioBTarget({targetId, repetition: 2});

    assert.equal(r1.correctness.scenarioBVerification.emulatedProduct, true);
    assert.equal(
      r1.correctness.scenarioBVerification.driverProvenance,
      'in-process-compiled-service-harness',
    );

    const header = buildObservedCampaignHeader([r1, r2]);
    const claim = {
      claimKey: `${targetId}/${BENCHMARK_SCENARIO.B}/fan-out`,
      targetId,
      scenario: BENCHMARK_SCENARIO.B,
      subkind: 'fan-out',
      claimKind: CLAIM_KIND.DECISION_THROUGHPUT,
      minDistinctHosts: 1,
      forensicReceiptIds: [],
      declared: null,
    };
    const cell = evaluateBenchmarkClaimAdmission({
      claim,
      runs: [{file: 'raw.ndjson', run: r1}, {file: 'raw.ndjson', run: r2}],
      campaignHeaders: new Map([[header.campaignId, header]]),
      retainedReferences: [],
      invalidations: [],
    });
    assert.equal(cell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.ok(arrayIncludes(cell.reasons, ADMISSION_REASON.EMULATED_PRODUCT));
    assert.ok(arrayIncludes(cell.reasons, ADMISSION_REASON.CANDIDATE_IMAGE_IS_COMPARATOR_IMAGE));
    assert.ok(arrayIncludes(cell.reasons, ADMISSION_REASON.PRODUCT_IDENTITY_MISMATCH));
  });
});
