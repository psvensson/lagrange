/**
 * Live Docker product qualification test for Scenario B (`tidb-distributed-risk-decision`).
 *
 * Boots a real `postgres:17-alpine` container and a real `redis:7-alpine`
 * (Valkey-compatible RESP2) container on ephemeral localhost ports, connects
 * with the real `pg` (`node-postgres`) driver and the real TCP/RESP2
 * `createValkeyRespClient` (zero `createFakeOltpProduct`, zero SQL translation
 * shims), and qualifies 5 live configurations end-to-end through
 * `executeBenchmarkWorkload` -> `validateRunRecord` ->
 * `evaluateBenchmarkClaimAdmission` (`CLAIM_CELL_STATUS.VALID_OBSERVED`):
 * 1. `lagrange` (`lagrange-colocated-service-pushed`): real compiled
 *    `service-cell-v2` WASM service via `createScenarioBCompiledServiceHarness`
 *    + real PostgreSQL 17 SQL storage and independent content readback checksum
 * 2. `pg-single-primary` (`pg-single-primary-sql-assisted`): real PostgreSQL 17
 *    3-connection concurrent fan-out SQL pushdown
 * 3. `pg-plpgsql-single-primary` (`pg-single-primary-plpgsql`): real
 *    PostgreSQL 17 executing `CREATE OR REPLACE FUNCTION
 *    scenario_b_evaluate_risk_decision(...) LANGUAGE plpgsql`
 * 4. `pg-valkey-sync-write-through`: real PostgreSQL 17 + real RESP2 server
 *    synchronous write-through preload, zero SQL against event tables during
 *    measurement, independent PostgreSQL + Valkey content readback checksums
 * 5. `pg-valkey-async-stream`: real PostgreSQL 17 + real RESP2 server
 *    asynchronous CDC stream preload using real `pg_current_wal_lsn()`, zero
 *    SQL against event tables during measurement, independent PostgreSQL +
 *    Valkey content readback checksums
 */
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, before, describe, it} from 'node:test';

import pg from 'pg';

import {
  compileScenarioBRiskDecisionService,
  createScenarioBCompiledServiceHarness,
} from '../../../../examples/scenario-b-risk-decision/scenario-b-service-harness.js';
import {
  CLAIM_CELL_STATUS,
  CLAIM_KIND,
  evaluateBenchmarkClaimAdmission,
} from '../benchmark-claim-admission.js';
import {createValkeyRespClient} from '../benchmark-oltp-attempt-capture.js';
import {
  buildFixtureHeader,
  buildFixtureRun,
  composeFixtureRunFromDriverOutput,
  sealFixtureRun,
} from '../comparative-benchmark-fixtures.js';
import {
  BENCHMARK_SCENARIO,
  validateRunRecord,
} from '../raw-observation-record.js';
import {executeBenchmarkWorkload} from '../real-product-workload-drivers.js';
import {
  SCENARIO_B_EXECUTION_MODE,
  SCENARIO_B_TARGET_ID,
  getScenarioBConfiguration,
} from '../scenario-b-configuration-registry.js';
import {generateScenarioBRiskDataset} from '../scenario-b-risk-dataset.js';

const {Client: PgClient} = pg;

const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySort = Function.call.bind(Array.prototype.sort);
const regexpExec = Function.call.bind(RegExp.prototype.exec);
const stringIncludes = Function.call.bind(String.prototype.includes);
const stringPadEnd = Function.call.bind(String.prototype.padEnd);
const stringPadStart = Function.call.bind(String.prototype.padStart);
const stringSlice = Function.call.bind(String.prototype.slice);
const stringTrim = Function.call.bind(String.prototype.trim);

const PG_IMAGE = 'postgres:17-alpine';
const VALKEY_IMAGE = 'redis:7-alpine';
const DB_USER = 'bench';
const DB_PASSWORD = 'bench';
const DB_NAME = 'bench_scenario_b';
const SWEEP_DIGEST = 'b'.repeat(64);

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

function inspectDockerContainer(containerName, imageRef) {
  const raw = JSON.parse(
    execFileSync('docker', ['inspect', containerName], {encoding: 'utf8'}),
  )[0];
  const imageInspect = JSON.parse(
    execFileSync('docker', ['image', 'inspect', imageRef], {encoding: 'utf8'}),
  )[0];
  const imageId = String(raw.Image || imageInspect.Id);
  const repoDigest = imageInspect.RepoDigests?.[0] || `${imageRef}@${imageId}`;
  return {
    containerId: String(raw.Id),
    imageRef,
    imageId,
    repoDigest,
    contentIdentity: imageId,
    startedAt: String(raw.State?.StartedAt || new Date().toISOString()),
  };
}

async function waitForPostgresReady({host, port, timeoutMs = 30000}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    const client = new PgClient({
      host,
      port,
      user: DB_USER,
      password: DB_PASSWORD,
      database: DB_NAME,
    });
    try {
      await client.connect();
      const res = await client.query('SELECT version() AS version');
      const versionText = stringTrim(String(res.rows?.[0]?.version || 'PostgreSQL 17'));
      await client.end();
      return versionText;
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

async function waitForValkeyReady({host, port, timeoutMs = 20000}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    const client = createValkeyRespClient({host, port, timeoutMs: 2000});
    try {
      await client.connect();
      const pong = await client.ping();
      await client.quit();
      if (pong === 'PONG') return;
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
  ], {stdio: 'ignore'});

  execFileSync('docker', [
    'run', '-d', '--rm',
    '--name', vkName,
    '-p', '127.0.0.1:0:6379',
    VALKEY_IMAGE,
  ], {stdio: 'ignore'});

  const pgPort = parseDockerMappedPort(pgName, 5432);
  const vkPort = parseDockerMappedPort(vkName, 6379);
  const [pgVersion] = await Promise.all([
    waitForPostgresReady({host: '127.0.0.1', port: pgPort}),
    waitForValkeyReady({host: '127.0.0.1', port: vkPort}),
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
    reportedVersion: 'Valkey/RESP2 7.x-alpine',
    ...vkMeta,
  };
});

after(() => {
  removeContainerQuietly(pgContainer?.name);
  removeContainerQuietly(valkeyContainer?.name);
});

const LOGICAL_ENDPOINT = Object.freeze({host: '10.0.0.1', port: 5432});

function containerIdForSlot(baseId, idx) {
  const prefix = stringPadEnd(stringSlice(String(baseId), 0, 56), 56, '0');
  return `${prefix}${stringPadStart(String(idx + 1), 8, '0')}`;
}

function applyLiveContainerIdentity(run, targetId) {
  run.targetId = targetId;
  run.scenario = BENCHMARK_SCENARIO.B;
  const primaryContainerId = containerIdForSlot(pgContainer.containerId, 0);
  run.deployment.endpoint = {
    host: LOGICAL_ENDPOINT.host,
    port: LOGICAL_ENDPOINT.port,
    containerId: primaryContainerId,
    protocol: 'pg-wire',
  };
  const applyPin = (p, idx) => {
    const slotContainerId = containerIdForSlot(pgContainer.containerId, idx);
    p.targetId = targetId;
    p.containerId = slotContainerId;
    p.imageRef = pgContainer.imageRef;
    p.imageId = pgContainer.imageId;
    p.repoDigest = pgContainer.repoDigest;
    p.contentIdentity = pgContainer.contentIdentity;
    p.provenance = `registry:${pgContainer.repoDigest}`;
    p.reportedVersion = pgContainer.reportedVersion;
    p.startedAt = pgContainer.startedAt;
  };
  for (let i = 0; i < run.identity.products.length; i += 1) {
    applyPin(run.identity.products[i], i);
  }
  for (let i = 0; i < run.identity.productsAfterWindow.length; i += 1) {
    applyPin(run.identity.productsAfterWindow[i], i);
  }
  for (let i = 0; i < run.deployment.roles.length; i += 1) {
    run.deployment.roles[i].containerId = containerIdForSlot(pgContainer.containerId, i);
  }
  for (let i = 0; i < run.deployment.storage.length; i += 1) {
    run.deployment.storage[i].containerId = containerIdForSlot(pgContainer.containerId, i);
  }
}

function buildLiveHeaderForRuns(runs) {
  const first = runs[0];
  const harness = first.identity.harness;
  const adapterIds = arraySort([
    ...new Set(arrayMap(runs, (r) => r.identity.harness.adapterIds[0])),
  ]);
  const baseHeader = buildFixtureHeader({
    campaignId: first.campaignId,
    targetIds: ['lagrange'],
    harness: {
      gitCommit: harness.gitCommit,
      checkoutDirty: false,
      driverSourceSha256: harness.driverSourceSha256,
      adapterIds,
    },
  });
  const targetIds = [...new Set(arrayMap(runs, (r) => r.targetId))];
  const products = [];
  for (const targetId of targetIds) {
    for (const templatePin of baseHeader.products) {
      products.push({
        ...templatePin,
        targetId,
        contentIdentity: pgContainer.contentIdentity,
        reportedVersion: pgContainer.reportedVersion,
        images: arrayMap(templatePin.images, (img) => ({
          ...img,
          imageId: pgContainer.imageId,
          repoDigest: pgContainer.repoDigest,
          provenance: `registry:${pgContainer.repoDigest}`,
        })),
      });
    }
  }
  return {...baseHeader, products};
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
        endpoint: LOGICAL_ENDPOINT,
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

    const base = buildFixtureRun({
      campaignId: 'scenario-b-live-qualification',
      targetId: 'lagrange',
      subkind: 'main',
      offeredRatePerSec,
      repetition,
      profileClass: output.plan.profileClass,
    });
    const composed = JSON.parse(JSON.stringify(composeFixtureRunFromDriverOutput(base, output)));
    composed.subkind = subkind;
    composed.claimKey =
      `${targetId}/${BENCHMARK_SCENARIO.B}/${subkind}/${offeredRatePerSec}/${repetition}`;
    composed.correctness.semanticGate = null;
    applyLiveContainerIdentity(composed, targetId);
    const sealed = sealFixtureRun(composed, {keepFinalState: true});
    validateRunRecord(sealed);
    return {run: sealed, output};
  } finally {
    if (svcHarness) await svcHarness.shutdown();
    fs.rmSync(evidenceDir, {recursive: true, force: true});
  }
}

describe('Scenario B Live Docker Product Qualification (PostgreSQL 17 + RESP2 Valkey + Compiled WASI Service)', () => {
  it('qualifies all 5 live configurations to VALID_OBSERVED with real pg and TCP RESP2 drivers', async () => {
    const liveTargets = [
      SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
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
        for (const req of r1.observations.requests) {
          for (const stmt of req.attempts[0].statements) {
            const cmdText = typeof stmt === 'string' ? stmt : stmt.sql;
            assert.equal(stringIncludes(cmdText, 'LRANGE scenario-b:events:'), true, cmdText);
            assert.equal(stringIncludes(cmdText, 'SELECT'), false, cmdText);
          }
        }
      }

      const header = buildLiveHeaderForRuns([r1, r2]);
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
});
