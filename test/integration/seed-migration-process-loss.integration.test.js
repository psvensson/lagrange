/**
 * TX1 M1: SIGKILL a real seed with its SQLite handles open after a committed
 * two-participant transaction and after a schema migration's catalog decision
 * whose COMPLETED record is held. A separate process independently reads
 * coordinator, participant, effect, catalog and migration rows, reconstructs
 * the production transaction coordinator's immutable terminal state, and runs
 * the production cutover decider on the disk catalog.
 *
 * supersedes-sealed-properties (Quest migration-physical-step-after-supersession;
 * owner rulings 3 and 4 of OWNER-RULINGS-2026-12-05-set3): the two-participant
 * transaction was the migration cutover's BEGIN/COMMIT session, replaced by one
 * autocommit catalog compare-and-set. The transaction is now an explicit one on
 * the same seed engine (seed-migration-cutover-persisted.integration.test.js),
 * and the migration's process-loss hazard is the lost answer: the catalog holds
 * the migration's stamp, the migration row is still CUTOVER_PENDING, and the
 * decider must decide the cutover from the catalog alone (ruling 3).
 *
 * This is not a decision-before-fanout crash/replay or power-loss proof.
 */
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {flushCoverageBeforeKill} from '../../scripts/checks/census-pre-kill-flush.js';
import {
  MIGRATION_CATALOG_STAMP_KEY,
  MIGRATION_STATUS,
} from '../../src/migration/migration-constants.js';

const M1 = fileURLToPath(new URL('./seed-migration-cutover-persisted.integration.test.js',
  import.meta.url));
const DISK_READER = fileURLToPath(new URL('./helpers/tx1-migration-disk-reader.js',
  import.meta.url));
const RECOVERY_READER = fileURLToPath(new URL(
  './helpers/tx1-postkill-coordinator-reader.js', import.meta.url));
const CUTOVER_DECIDER = fileURLToPath(new URL(
  './helpers/migration-postkill-cutover-decider.js', import.meta.url));
// The marker's persisted observations (persistedSelections in the M1 file).
const OBSERVED = Object.freeze({CATALOG: 0, MIGRATION: 1, COUNT: 6});
const WAIT_MS = 150000;
const STEP_MS = 50;
const CHILD_OUTPUT_LIMIT = 128 * 1024;

function boundedAppend(old, chunk) {
  return (old + chunk).slice(-CHILD_OUTPUT_LIMIT);
}

async function markerBeforeExit(markerPath, exited) {
  const start = Date.now();
  while (Date.now() - start < WAIT_MS) {
    if (fs.existsSync(markerPath)) {
      return JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    }
    if (exited.value) {
      throw new Error('M1 child exited before durable marker: ' +
        JSON.stringify(exited.value));
    }
    await sleep(STEP_MS);
  }
  throw new Error('M1 child did not establish committed RF3 state within wait bound');
}

test('TX1 M1: SIGKILL with RF3 SQLite handles open, then read and reconstruct ' +
  'the exact coordinator decision, participants and both effects from real disk, and ' +
  'decide the migration whose COMPLETED record was lost from its stamped disk catalog',
{timeout: 185000}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tx1-m1-sigkill-'));
  const markerPath = path.join(root, 'prekill.json');
  let stdout = '';
  let stderr = '';
  let marker = null;
  const exited = {value: null};
  const child = spawn(process.execPath, [M1], {
    env: {...process.env, LAGRANGE_TX1_M1_KILL_MARKER_PATH: markerPath,
      LAGRANGE_RETRY_FAILED_ONCE: '0'},
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (buffer) => {
    stdout = boundedAppend(stdout, buffer.toString());
  });
  child.stderr.on('data', (buffer) => {
    stderr = boundedAppend(stderr, buffer.toString());
  });
  const completion = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      exited.value = {code, signal};
      resolve(exited.value);
    });
  });
  try {
    marker = await markerBeforeExit(markerPath, exited);
    assert.equal(marker.schemaVersion, 1);
    assert.equal(marker.kind, 'TX1_M1_PRE_KILL');
    assert.equal(marker.pid, child.pid, 'marker identifies the killed process');
    assert.equal(marker.pendingOpenHandles, OBSERVED.COUNT,
      'no orderly close preceded the checkpoint');
    assert.equal(marker.requests.length, OBSERVED.COUNT);
    assert.equal(new Set(marker.requests.map((request) => request.dbPath)).size,
      OBSERVED.COUNT);
    assert.equal(marker.persistedDecision.status, 'COMMITTED');
    assert.equal(marker.persistedDecision.frozenParticipantCount, 2);
    assert.equal(marker.coordinatorRestarted, false);
    assert.ok(marker.requests.every((request) =>
      request.dbPath.startsWith(marker.dataDir + path.sep)));
    flushCoverageBeforeKill(child.pid, 'SIGKILL');
    assert.equal(child.kill('SIGKILL'), true, 'must kill the live seed process');
    const death = await completion;
    assert.equal(death.signal, 'SIGKILL', 'the child must not exit gracefully');
    assert.equal(death.code, null);

    const reader = spawnSync(process.execPath, [DISK_READER], {
      input: JSON.stringify(marker.requests), encoding: 'utf8', timeout: 15000,
      maxBuffer: 2 * 1024 * 1024,
    });
    assert.equal(reader.error, undefined, reader.stderr);
    assert.equal(reader.signal, null);
    assert.equal(reader.status, 0, reader.stderr);
    const diskRows = JSON.parse(reader.stdout);
    assert.deepEqual(diskRows, marker.expectedDiskRows,
      'the new process must read WAL/disk, not memory from the killed seed');

    // The lost answer on disk: the catalog carries the migration's stamp and
    // the migration row was never recorded COMPLETED (nor FAILED).
    const [catalogRow] = diskRows[OBSERVED.CATALOG].rows;
    const [migrationRow] = diskRows[OBSERVED.MIGRATION].rows;
    assert.deepEqual({
      stamp: JSON.parse(catalogRow.schema_definition)[MIGRATION_CATALOG_STAMP_KEY],
      status: migrationRow.status, completedAt: migrationRow.completed_at},
    {stamp: marker.migrationId, status: MIGRATION_STATUS.CUTOVER_PENDING, completedAt: null},
    'the killed seed left the catalog decided and its COMPLETED record unwritten');
    const decider = spawnSync(process.execPath, [CUTOVER_DECIDER], {
      input: JSON.stringify({catalogRequest: marker.requests[OBSERVED.CATALOG], migrationRow}),
      encoding: 'utf8', timeout: 15000, maxBuffer: 2 * 1024 * 1024,
    });
    assert.equal(decider.error, undefined, decider.stderr);
    assert.equal(decider.status, 0, decider.stderr);
    assert.deepEqual(JSON.parse(decider.stdout),
      {observation: 'decided', refusal: null, refusedWrites: 1, diskReads: 1},
      'the production decider decides the cutover from the disk catalog alone');

    assert.equal(marker.recoveryRequests.length, 3,
      'three coordinator tables with one distinct replica file each');
    const recoveryDisk = spawnSync(process.execPath, [DISK_READER], {
      input: JSON.stringify(marker.recoveryRequests), encoding: 'utf8',
      timeout: 15000, maxBuffer: 2 * 1024 * 1024,
    });
    assert.equal(recoveryDisk.error, undefined, recoveryDisk.stderr);
    assert.equal(recoveryDisk.status, 0, recoveryDisk.stderr);
    const observations = JSON.parse(recoveryDisk.stdout);
    assert.deepEqual(observations, marker.expectedRecoveryRows,
      'all coordinator replicas retain the same rows after kill');

    const payload = {};
    for (let index = 0; index < marker.recoveryRequests.length; index += 1) {
      payload[marker.recoveryRequests[index].tableName] = observations[index].rows;
    }
    const recovery = spawnSync(process.execPath, [RECOVERY_READER], {
      input: JSON.stringify({transactionId: marker.transactionId, payload}),
      encoding: 'utf8', timeout: 15000, maxBuffer: 2 * 1024 * 1024,
    });
    assert.equal(recovery.error, undefined, recovery.stderr);
    assert.equal(recovery.status, 0, recovery.stderr);
    const rebuilt = JSON.parse(recovery.stdout);
    assert.equal(rebuilt.status, 'COMMITTED');
    assert.equal(rebuilt.participants, 2);
    assert.equal(rebuilt.readOnlyRecovery, true);
    assert.equal(rebuilt.replayAttempted, false,
      'a read-only reconstruction cannot pretend to complete COMMIT fanout');
    t.diagnostic(JSON.stringify({kind: 'TX1_M1_SIGKILL_DISK_DURABILITY',
      killedPid: marker.pid, transactionId: marker.transactionId,
      distinctReplicaFiles: marker.requests.length,
      killedWithOpenHandles: marker.pendingOpenHandles,
      committedDecisionRecovered: true, coordinatorReconstructed: true,
      migrationId: marker.migrationId, migrationDecidedFromDiskCatalog: true,
      replayAttempted: false, coordinatorRestarted: false,
      limits: 'post-decision SIGKILL, no interrupted-fanout or physical-host proof'}));
  } catch (error) {
    t.diagnostic(JSON.stringify({error: error.message,
      m1ChildStdoutTail: stdout.slice(-4000),
      m1ChildStderrTail: stderr.slice(-4000)}));
    throw error;
  } finally {
    if (exited.value === null) {
      flushCoverageBeforeKill(child.pid, 'SIGKILL');
      child.kill('SIGKILL');
      await completion;
    }
    if (marker?.dataDir) {
      fs.rmSync(marker.dataDir, {recursive: true, force: true});
    }
    fs.rmSync(root, {recursive: true, force: true});
  }
});
