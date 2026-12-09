/**
 * cleanup_token is the canonical durable generation of cleanup ownership.
 *
 * The seven permanent proofs (owner decision D2, 2026-09-29):
 *   P1 the token is durably attached to the canonical services.service_id;
 *   P2 creation and cleanup contend on that one identity;
 *   P3 only the exact token holder performs destructive cleanup;
 *   P4 an old token cannot delete a later recreation's artifacts;
 *   P5 a same-token replay is idempotent;
 *   P6 an invented token fails closed;
 *   P7 lost cleanup outcomes resolve by authoritative token/state observation.
 */
import {test} from '../../src/test-helpers/tap.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {ReplicaHandler} from '../../src/node/replica-handler.js';
import {ReplicaStateMachine} from '../../src/node/replica-state-machine.js';
import {
  REPLICA_CLEANUP_ACQUIRE_OUTCOME,
  REPLICA_CLEANUP_ERROR_CODE,
  ReplicaCleanupTombstoneOwner,
} from '../../src/node/replica-cleanup-tombstone-owner.js';
import {
  removeReplicaCheckpointArtifactsForGeneration,
  resolveReplicaCheckpointsRoot,
} from '../../src/raft/snapshot-install.js';
import {
  pinCatchupInstallRoot,
  pinGenerationInProcess,
} from '../../src/raft/snapshot-retention.js';
import {
  createLifecycleServiceRow,
  createLifecycleStateStore,
} from '../test-helpers/lifecycle-state-store.js';

const SERVICES = 'services';
const NODE_ID = 'cleanup-node';
const PARTITION_ID = 'partition-1';

function initializeEnvironment() {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({});
  LoggingService.getInstance().initialize({level: 'error'});
}

function cleanupOwner(store, token, now = 100) {
  return new ReplicaCleanupTombstoneOwner({
    gateway: store.gateway,
    now: () => now,
    randomUUID: () => token,
  });
}

function acquireFor(owner, replicaId) {
  return owner.acquire({replicaId, partitionId: PARTITION_ID,
    nodeId: NODE_ID, reason: 'token-proof'});
}

function liveRow(replicaId, version) {
  return createLifecycleServiceRow({replicaId, status: 'active', version,
    partitionId: PARTITION_ID, nodeId: NODE_ID});
}

function storageFixture(t, replicaId, contents) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-token-'));
  t.teardown(() => fs.rmSync(dataDir, {recursive: true, force: true}));
  const dbDir = path.join(dataDir, 'partitions', PARTITION_ID);
  fs.mkdirSync(dbDir, {recursive: true});
  const dbPath = path.join(dbDir, `${replicaId}.db`);
  fs.writeFileSync(dbPath, contents);
  return {dataDir, dbPath};
}

function storageHandler(store, dataDir) {
  return new ReplicaHandler({
    nodeId: NODE_ID,
    dataDir,
    systemTableCache: store.cache,
    cdcIntegrationService: {},
    controlPlaneSystemTableGateway: store.gateway,
    replicaStateMachine: new ReplicaStateMachine({nodeId: NODE_ID,
      systemTableCache: store.cache,
      controlPlaneSystemTableGateway: store.gateway}),
    createPartitionService: async () => ({}),
    executorOutcomeEmitter: {emitOutcome: () => {}},
  });
}

test('P1+P2 the token lives on services.service_id and contends with creation',
  async (t) => {
    initializeEnvironment();
    const store = createLifecycleStateStore();
    const acquired = await acquireFor(cleanupOwner(store, 'token-a'), 'r1');
    t.equal(acquired.outcome, REPLICA_CLEANUP_ACQUIRE_OUTCOME.ACQUIRED);
    const durable = store.durable[SERVICES].get('r1');
    t.equal(durable.service_id, 'r1', 'P1 keyed by the canonical service_id');
    t.equal(durable.cleanup_token, 'token-a', 'P1 the token is durable');
    t.equal(acquired.authority.ownerToken, 'token-a');

    const contender = await acquireFor(cleanupOwner(store, 'token-b'), 'r1');
    t.equal(contender.outcome, REPLICA_CLEANUP_ACQUIRE_OUTCOME.OWNED,
      'P2 a second cleanup loses on the same identity');
    t.equal(store.durable[SERVICES].get('r1').cleanup_token, 'token-a');

    store.durable[SERVICES].set('r2', liveRow('r2', 300));
    const blocked = await acquireFor(cleanupOwner(store, 'token-c'), 'r2');
    t.equal(blocked.outcome, REPLICA_CLEANUP_ACQUIRE_OUTCOME.LIVE_GENERATION,
      'P2 a live generation on the identity blocks cleanup');
    t.equal(store.durable[SERVICES].get('r2').status, 'active');
  });

test('P3+P6 only the exact token holder deletes; an invented token fails closed',
  async (t) => {
    initializeEnvironment();
    const store = createLifecycleStateStore();
    const owner = cleanupOwner(store, 'token-real');
    const {authority} = await acquireFor(owner, 'r3');
    const invented = Object.freeze({...authority, ownerToken: 'invented'});
    const mutationsBefore = store.mutations.length;

    t.equal(await owner.requireCurrent(invented), false,
      'P6 an invented token is never current');
    t.equal(await owner.release(invented, {artifactsAbsent: true}), false,
      'P6 an invented token cannot release the tombstone');
    t.equal(store.mutations.length, mutationsBefore,
      'P6 no durable mutation is attempted');
    t.equal(store.durable[SERVICES].get('r3').cleanup_token, 'token-real');

    const {dataDir, dbPath} = storageFixture(t, 'r3', 'owned');
    await t.rejects(storageHandler(store, dataDir)
      .cleanupReplicaResources(PARTITION_ID, 'r3', invented),
    /ownership changed/u, 'P3 destructive cleanup revalidates the token');
    t.ok(fs.existsSync(dbPath), 'P3 storage survives a non-holder');
    t.equal(await owner.requireCurrent(authority), true,
      'P3 the exact holder remains current');
  });

test('P4+P5 an old token cannot touch a recreation; same-token replay is idempotent',
  async (t) => {
    initializeEnvironment();
    const store = createLifecycleStateStore();
    const oldOwner = cleanupOwner(store, 'token-old', 100);
    const {authority: oldAuthority} = await acquireFor(oldOwner, 'r4');
    t.equal(await oldOwner.release(oldAuthority, {artifactsAbsent: true}),
      true, 'the holder releases once storage is absent');
    const mutationsAfterRelease = store.mutations.length;
    t.equal(await oldOwner.release(oldAuthority, {artifactsAbsent: true}),
      false, 'P5 a replayed release reports nothing further to release');
    t.equal(store.mutations.length, mutationsAfterRelease,
      'P5 the replay submits no second destructive mutation');

    const newOwner = cleanupOwner(store, 'token-new', 200);
    const {authority: newAuthority} = await acquireFor(newOwner, 'r4');
    t.equal(await oldOwner.release(oldAuthority, {artifactsAbsent: true}),
      false, 'P4 the old token cannot release the later cleanup generation');
    t.equal(store.durable[SERVICES].get('r4').cleanup_token, 'token-new');
    const {dataDir, dbPath} = storageFixture(t, 'r4', 'recreated');
    await t.rejects(storageHandler(store, dataDir)
      .cleanupReplicaResources(PARTITION_ID, 'r4', oldAuthority),
    /ownership changed/u);
    t.ok(fs.existsSync(dbPath), 'P4 recreated artifacts survive the old token');
    t.equal(await newOwner.requireCurrent(newAuthority), true);
  });

test('P7 lost cleanup outcomes resolve by authoritative token observation',
  async (t) => {
    initializeEnvironment();
    const store = createLifecycleStateStore();
    store.setNextMutationBehavior({lostAcknowledgement: true});
    const owner = cleanupOwner(store, 'token-lost');
    const acquired = await acquireFor(owner, 'r5');
    t.equal(acquired.outcome, REPLICA_CLEANUP_ACQUIRE_OUTCOME.ACQUIRED,
      'durable acquire with a lost ack is recognised by its token');

    store.setNextMutationBehavior({unavailable: true});
    const notDurable = await acquireFor(cleanupOwner(store, 'token-x'), 'r6');
    t.equal(notDurable.authority, null, 'an unapplied acquire invents nothing');
    t.equal(store.durable[SERVICES].has('r6'), false);

    store.setNextMutationBehavior({unavailable: true});
    await t.rejects(owner.release(acquired.authority, {artifactsAbsent: true}),
      {code: REPLICA_CLEANUP_ERROR_CODE.CLEANUP_OWNER_DEFERRED},
      'an unapplied release with an unknown outcome stays owned debt');
    t.equal(store.durable[SERVICES].get('r5').cleanup_token, 'token-lost');

    store.setNextMutationBehavior({lostAcknowledgement: true});
    t.equal(await owner.release(acquired.authority, {artifactsAbsent: true}),
      true, 'a durable release with a lost ack resolves by observed absence');
    t.equal(store.durable[SERVICES].has('r5'), false);

    store.durable[SERVICES].set('r7', createLifecycleServiceRow({
      replicaId: 'r7', status: 'removing', version: 400,
      partitionId: PARTITION_ID, nodeId: NODE_ID}));
    store.setNextMutationBehavior({lostAcknowledgement: true});
    const takeover = await cleanupOwner(store, 'token-takeover', 500)
      .takeoverRemoving({
        replicaState: {serviceId: 'r7', partitionId: PARTITION_ID,
          nodeId: NODE_ID},
        durableVersionColumn: 'state_entered_at',
        durableVersion: 400,
      }, 'token-proof');
    t.equal(takeover.ownerToken, 'token-takeover',
      'a durable takeover with a lost ack is recognised by its token');
  });

function seedReplicaCheckpoints(dataDir, replicaId, options = {}) {
  const partitionDir = path.join(dataDir, 'partitions', PARTITION_ID);
  fs.mkdirSync(partitionDir, {recursive: true});
  const dbPath = path.join(partitionDir, `${replicaId}.db`);
  if (options.skipDbFiles !== true) {
    fs.writeFileSync(dbPath, 'replica-db-bytes');
    fs.writeFileSync(`${dbPath}-wal`, 'replica-wal-bytes');
    fs.writeFileSync(`${dbPath}-shm`, 'replica-shm-bytes');
  }
  const checkpointsRoot = resolveReplicaCheckpointsRoot(dbPath);
  for (const gen of options.generations ?? [100, 200]) {
    const genDir = path.join(checkpointsRoot, String(gen));
    fs.mkdirSync(genDir, {recursive: true});
    fs.writeFileSync(
      path.join(genDir, 'checkpoint.json'),
      JSON.stringify({lastIncludedIndex: gen, lastIncludedTerm: 1}),
    );
    fs.writeFileSync(path.join(genDir, 'payload.db'), `sealed-payload-${gen}`);
  }
  const transferGenDir = path.join(checkpointsRoot, 'transfer', '200');
  fs.mkdirSync(transferGenDir, {recursive: true});
  fs.writeFileSync(path.join(transferGenDir, 'staged.db'), 'transfer-staged');
  const stagingDir = path.join(checkpointsRoot, '.staging-deadbeef');
  fs.mkdirSync(stagingDir, {recursive: true});
  fs.writeFileSync(path.join(stagingDir, 'payload.db'), 'staging-payload');
  return {partitionDir, dbPath, checkpointsRoot};
}

test('retired replica cleanup removes 2 sealed checkpoint generations, transfer/staging, ' +
  'empty checkpoints parent, and empty partition dir without touching sibling replicas',
async (t) => {
  initializeEnvironment();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckpt-retire-'));
  t.teardown(() => fs.rmSync(dataDir, {recursive: true, force: true}));

  const store = createLifecycleStateStore();
  const handler = storageHandler(store, dataDir);
  const retired = seedReplicaCheckpoints(dataDir, 'r-ckpt-1');
  const sibling = seedReplicaCheckpoints(dataDir, 'r-ckpt-sibling', {generations: [150]});

  const acquired1 = await acquireFor(cleanupOwner(store, 'tok-ckpt-1', 1000), 'r-ckpt-1');
  t.equal(acquired1.outcome, REPLICA_CLEANUP_ACQUIRE_OUTCOME.ACQUIRED);

  // Stale token and active catch-up install pin must fail closed without deleting checkpoints.
  const stale = Object.freeze({...acquired1.authority, ownerToken: 'stale-ckpt-tok'});
  await t.rejects(
    handler.cleanupReplicaResources(PARTITION_ID, 'r-ckpt-1', stale),
    /ownership changed/u,
    'stale cleanup token preserves sealed checkpoints',
  );
  t.equal(fs.existsSync(path.join(retired.checkpointsRoot, '100', 'payload.db')), true);

  const releasePin = pinCatchupInstallRoot(retired.checkpointsRoot);
  try {
    await t.rejects(
      handler.cleanupReplicaResources(PARTITION_ID, 'r-ckpt-1', acquired1.authority),
      /cleanup incomplete/u,
      'active catch-up install pin refuses cleanup before deleting db or checkpoints',
    );
    t.equal(fs.existsSync(retired.dbPath), true,
      'active catch-up install pin preserves replica.db');
    t.equal(fs.existsSync(`${retired.dbPath}-wal`), true,
      'active catch-up install pin preserves replica.db-wal');
    t.equal(fs.existsSync(`${retired.dbPath}-shm`), true,
      'active catch-up install pin preserves replica.db-shm');
    t.equal(fs.existsSync(path.join(retired.checkpointsRoot, '100', 'payload.db')), true,
      'active catch-up install pin preserves sealed checkpoints');
  } finally {
    releasePin();
  }

  const releaseGenPin = pinGenerationInProcess(retired.checkpointsRoot, 100);
  try {
    await t.rejects(
      handler.cleanupReplicaResources(PARTITION_ID, 'r-ckpt-1', acquired1.authority),
      /cleanup incomplete/u,
      'in-process generation pin refuses cleanup before deleting db or checkpoints',
    );
    t.equal(fs.existsSync(retired.dbPath), true,
      'in-process generation pin preserves replica.db');
    t.equal(fs.existsSync(`${retired.dbPath}-wal`), true,
      'in-process generation pin preserves replica.db-wal');
    t.equal(fs.existsSync(`${retired.dbPath}-shm`), true,
      'in-process generation pin preserves replica.db-shm');
    t.equal(fs.existsSync(path.join(retired.checkpointsRoot, '100', 'payload.db')), true,
      'in-process generation pin preserves sealed checkpoints');
  } finally {
    releaseGenPin();
  }

  await handler.cleanupReplicaResources(PARTITION_ID, 'r-ckpt-1', acquired1.authority);
  t.equal(fs.existsSync(retired.dbPath), false, 'retired db removed');
  t.equal(fs.existsSync(`${retired.dbPath}-wal`), false, 'retired wal removed');
  t.equal(fs.existsSync(retired.checkpointsRoot), false,
    'retired replica sealed checkpoint generations and root removed');
  t.equal(fs.existsSync(sibling.dbPath), true, 'sibling db untouched');
  t.equal(fs.existsSync(path.join(sibling.checkpointsRoot, '150', 'payload.db')), true,
    'sibling sealed checkpoint payload.db untouched');

  // Retiring the last replica in the partition removes checkpoints/ and partition dir too.
  const acquired2 = await acquireFor(cleanupOwner(store, 'tok-ckpt-2', 2000), 'r-ckpt-sibling');
  await handler.cleanupReplicaResources(PARTITION_ID, 'r-ckpt-sibling', acquired2.authority);
  t.equal(fs.existsSync(sibling.checkpointsRoot), false, 'last checkpointsRoot removed');
  t.equal(fs.existsSync(path.dirname(sibling.checkpointsRoot)), false,
    'empty checkpoints parent dir removed');
  t.equal(fs.existsSync(sibling.partitionDir), false,
    'empty partition dir removed once all sealed checkpoints are cleaned');
});

test('startup orphan sweep discovers and deletes checkpoint-only retired replicas', async (t) => {
  initializeEnvironment();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckpt-sweep-'));
  t.teardown(() => fs.rmSync(dataDir, {recursive: true, force: true}));

  const store = createLifecycleStateStore();
  const seeded = seedReplicaCheckpoints(dataDir, 'r-ckpt-orphan', {
    skipDbFiles: true,
    generations: [50, 120],
  });
  t.equal(fs.existsSync(seeded.dbPath), false, 'setup: db already gone');
  t.equal(fs.existsSync(path.join(seeded.checkpointsRoot, '120', 'payload.db')), true,
    'setup: orphaned sealed checkpoint present on disk');

  const report = await storageHandler(store, dataDir).sweepRemovedReplicaCleanupDebt();
  t.equal(report.sweepCompleted, true);
  t.equal(report.candidates, 1, 'sweep discovered checkpoint-only orphan');
  t.equal(report.deleted, 1, 'sweep deleted checkpoint-only orphan');
  t.equal(report.failed, 0);
  t.equal(fs.existsSync(seeded.checkpointsRoot), false, 'orphaned checkpoints removed');
  t.equal(fs.existsSync(seeded.partitionDir), false, 'empty partition dir removed');
});

test('B2-2 TOCTOU: pin acquired during await beforeRemove aborts checkpoint deletion',
  async (t) => {
    initializeEnvironment();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckpt-toctou-'));
    t.teardown(() => fs.rmSync(dataDir, {recursive: true, force: true}));

    const seeded = seedReplicaCheckpoints(dataDir, 'r-ckpt-toctou', {generations: [100, 200]});
    let releaseMidFlightPin = null;
    try {
      const result = await removeReplicaCheckpointArtifactsForGeneration({
        checkpointsRoot: seeded.checkpointsRoot,
        replicaId: 'r-ckpt-toctou',
        replicaCreatedAt: null,
        attemptToken: null,
        beforeRemove: async () => {
          if (!releaseMidFlightPin) {
            releaseMidFlightPin = pinGenerationInProcess(seeded.checkpointsRoot, 100);
          }
        },
      });
      t.equal(result.allAbsent, false, 'mid-await pin causes fail-closed incomplete outcome');
      t.equal(
        result.outcomes.some((entry) => entry.outcome === 'checkpoint_generation_pinned'),
        true,
        'reports checkpoint_generation_pinned outcome',
      );
      t.equal(fs.existsSync(path.join(seeded.checkpointsRoot, '100', 'payload.db')), true,
        'generation 100 payload.db survives mid-await pin');
      t.equal(fs.existsSync(path.join(seeded.checkpointsRoot, '200', 'payload.db')), true,
        'generation 200 payload.db survives mid-await pin');
    } finally {
      releaseMidFlightPin?.();
    }
  });

test('B2-3: concurrent checkpointsRoot ENOENT never masks failed dbPath removal',
  async (t) => {
    initializeEnvironment();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckpt-enoent-'));
    t.teardown(() => fs.rmSync(dataDir, {recursive: true, force: true}));

    const store = createLifecycleStateStore();
    const handler = storageHandler(store, dataDir);
    const seeded = seedReplicaCheckpoints(dataDir, 'r-enoent-mask', {
      skipDbFiles: true,
      generations: [100],
    });
    // Make dbPath an un-unlinkable directory so removeReplicaStorageArtifacts
    // records allAbsent: false with dbPath genuinely still on disk.
    fs.mkdirSync(seeded.dbPath, {recursive: true});
    fs.writeFileSync(path.join(seeded.dbPath, 'lock'), 'held');

    const acquired = await acquireFor(cleanupOwner(store, 'tok-enoent-1', 3000), 'r-enoent-mask');
    t.equal(acquired.outcome, REPLICA_CLEANUP_ACQUIRE_OUTCOME.ACQUIRED);

    const owner = handler.getReplicaCleanupTombstoneOwner();
    const origRequireCurrent = owner.requireCurrent.bind(owner);
    let callCount = 0;
    owner.requireCurrent = async (authority) => {
      callCount += 1;
      // Calls 1-2: preflight + pre-storage; call 3: dbPath unlink; call 4: first
      // checkpoint generation beforeRemove -> delete checkpointsRoot concurrently
      // so fs.readdirSync(checkpointsRoot) observes ENOENT on the next step.
      if (callCount === 4 && fs.existsSync(seeded.checkpointsRoot)) {
        fs.rmSync(seeded.checkpointsRoot, {recursive: true, force: true});
      }
      return origRequireCurrent(authority);
    };

    await t.rejects(
      handler.cleanupReplicaResources(PARTITION_ID, 'r-enoent-mask', acquired.authority),
      /cleanup incomplete/u,
      'concurrent checkpointsRoot ENOENT must NOT mask failed dbPath unlink',
    );
    t.equal(fs.existsSync(seeded.dbPath), true, 'unremoved dbPath still observed on disk');
  });

test('A3.4: sweep ignores concurrent ENOENT on checkpoints parent dir but fails closed on EACCES',
  async (t) => {
    initializeEnvironment();
    const {sweepRemovedReplicaCleanupDebt} = await import(
      '../../src/node/replica-handler-removed-cleanup-sweep.js'
    );
    const {REPLICA_HANDLER_LOG_MSG} = await import(
      '../../src/node/replica-handler-constants.js'
    );
    const {STORAGE_DEFAULT} = await import('../../src/storage/storage-constants.js');
    const {SYSTEM_TABLE_NAME} = await import(
      '../../src/bootstrap/system-table-schemas-constants.js'
    );
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckpt-parent-enoent-'));
    t.teardown(() => fs.rmSync(dataDir, {recursive: true, force: true}));

    const store = createLifecycleStateStore();
    const seeded = seedReplicaCheckpoints(dataDir, 'r-orphan-db', {generations: [10]});
    const checkpointsParent = path.dirname(seeded.checkpointsRoot);
    fs.rmSync(checkpointsParent, {recursive: true, force: true});

    const enoentFs = {
      ...fs,
      readdirSync(targetPath, opts) {
        if (targetPath === checkpointsParent) {
          throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
        }
        return fs.readdirSync(targetPath, opts);
      },
    };
    const enoentReport = await sweepRemovedReplicaCleanupDebt(
      storageHandler(store, dataDir),
      {fs: enoentFs, path, REPLICA_HANDLER_LOG_MSG, STORAGE_DEFAULT, SYSTEM_TABLE_NAME},
    );
    t.equal(enoentReport.sweepCompleted, true, 'ENOENT on checkpoints parent does not abort sweep');
    t.equal(enoentReport.deleted, 1, 'orphan replica db still cleaned up');

    const seeded2 = seedReplicaCheckpoints(dataDir, 'r-orphan-eacces', {generations: [10]});
    const checkpointsParent2 = path.dirname(seeded2.checkpointsRoot);
    const eaccesFs = {
      ...fs,
      readdirSync(targetPath, opts) {
        if (targetPath === checkpointsParent2) {
          throw Object.assign(new Error('EACCES'), {code: 'EACCES'});
        }
        return fs.readdirSync(targetPath, opts);
      },
    };
    const eaccesReport = await sweepRemovedReplicaCleanupDebt(
      storageHandler(store, dataDir),
      {fs: eaccesFs, path, REPLICA_HANDLER_LOG_MSG, STORAGE_DEFAULT, SYSTEM_TABLE_NAME},
    );
    t.equal(eaccesReport.sweepCompleted, false, 'EACCES on checkpoints parent fails closed');
    t.equal(fs.existsSync(seeded2.dbPath), true, 'files untouched when sweep fails closed');
  });
