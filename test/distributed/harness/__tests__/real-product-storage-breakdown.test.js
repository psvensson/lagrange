// Unit witness for the pre-teardown Lagrange physical-vs-logical storage
// breakdown collector (Wave 1.5 Track F): verifies exact OS + SQLite byte
// accounting, zero WAL/DB mutation, graceful {dbstatAvailable: false}
// reporting without faking numbers, typed {status: 'unavailable', reason}
// fail-soft behavior, and research/non-research wiring via
// buildPreTeardownDiagnosticsCollector and buildResearchSubstrateDeps.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import Database from 'better-sqlite3';

import {
  arrayEvery,
  arrayFind,
  arrayMap,
  stringIncludes,
  stringStartsWith,
} from '../real-product-captured-intrinsics.js';
import {
  buildPreTeardownDiagnosticsCollector,
  buildResearchSubstrateDeps,
} from '../comparative-benchmark-host-preparation.js';
import {
  STORAGE_BREAKDOWN_FILENAME,
  STORAGE_BREAKDOWN_STATUS,
  buildContainerProbeScript,
  collectLagrangeStorageBreakdown,
  inspectLagrangeDataDir,
} from '../real-product-storage-breakdown.js';

const stringPadEnd = Function.call.bind(String.prototype.padEnd);
const USER_ROW_COUNT = 120;
const USER_DELETE_FROM_ID = 20;
const USER_PAYLOAD_WIDTH = 240;
const CHECKPOINT_PAYLOAD_BYTES = 16_384;
const STAGING_PAYLOAD_BYTES = 8_192;
const SWEEPING_PAYLOAD_BYTES = 2_048;
const SWEEPING_META_TEXT = '{"generation":0}\n';
const TRANSFER_STAGING_BYTES = 4_096;
const CHECKPOINT_META_TEXT = '{"generation":1}\n';
const RAFT_LOG_ENTRY_1 = 'raft-cmd-alpha-001';
const RAFT_LOG_ENTRY_2 = 'raft-cmd-beta-002-utf8-€';
const RAFT_LOG_SYS_ENTRY = 'sys-raft-entry-1';
const EXPECTED_DATASET_LOGICAL_BYTES = 50_000;
const SHA256 = 'sha256';
const HEX = 'hex';

function createSqliteWalReplicaFixture(dbPath, {
  tableName,
  rowCount,
  deleteFromId,
  raftEntries,
}) {
  fs.mkdirSync(path.dirname(dbPath), {recursive: true});
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(
    `CREATE TABLE ${tableName} (id INTEGER PRIMARY KEY, body TEXT NOT NULL); ` +
    'CREATE TABLE _raft_rs_log (' +
    'group_id TEXT NOT NULL, log_index INTEGER NOT NULL, term INTEGER NOT NULL, ' +
    'entry_type INTEGER NOT NULL, data TEXT, PRIMARY KEY (group_id, log_index));',
  );
  const insertRow = db.prepare(`INSERT INTO ${tableName} (id, body) VALUES (?, ?)`);
  for (let i = 1; i <= rowCount; i += 1) {
    insertRow.run(i, stringPadEnd(`${tableName}-${i}-`, USER_PAYLOAD_WIDTH, 'x'));
  }
  if (deleteFromId !== null) {
    db.prepare(`DELETE FROM ${tableName} WHERE id >= ?`).run(deleteFromId);
  }
  const insertLog = db.prepare(
    'INSERT INTO _raft_rs_log (group_id, log_index, term, entry_type, data) ' +
    'VALUES (?, ?, ?, ?, ?)',
  );
  for (let i = 0; i < raftEntries.length; i += 1) {
    insertLog.run('group-1', i + 1, 1, 0, raftEntries[i]);
  }
  // Flush B-tree + freelist pages into main .db, then append one uncheckpointed
  // row so -wal and -shm remain non-empty while the writer connection stays open.
  db.pragma('wal_checkpoint(PASSIVE)');
  insertRow.run(rowCount + 1, 'live-uncheckpointed-wal-row');
  return db;
}

function snapshotFileFingerprints(filePaths) {
  return arrayMap(filePaths, (filePath) => {
    const stat = fs.statSync(filePath);
    const digest = createHash(SHA256).update(fs.readFileSync(filePath)).digest(HEX);
    return {filePath, size: stat.size, mtimeMs: stat.mtimeMs, sha256: digest};
  });
}

function createTempLagrangeDataFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-storage-breakdown-'));
  const dataDir = path.join(root, 'data');
  const evidenceDir = path.join(root, 'evidence');
  fs.mkdirSync(dataDir, {recursive: true});
  fs.mkdirSync(evidenceDir, {recursive: true});

  const userDbPath = path.join(dataDir, 'partitions', 'tbl-orders-p1', 'tbl-orders-p1-r1.db');
  const sysDbPath = path.join(dataDir, 'partitions', 'services-p1', 'services-p1-r1.db');
  const openDbs = [
    createSqliteWalReplicaFixture(userDbPath, {
      tableName: 'orders',
      rowCount: USER_ROW_COUNT,
      deleteFromId: USER_DELETE_FROM_ID,
      raftEntries: [RAFT_LOG_ENTRY_1, RAFT_LOG_ENTRY_2],
    }),
    createSqliteWalReplicaFixture(sysDbPath, {
      tableName: 'services',
      rowCount: 12,
      deleteFromId: null,
      raftEntries: [RAFT_LOG_SYS_ENTRY],
    }),
  ];
  t.after(() => {
    for (const db of openDbs) db.close();
    fs.rmSync(root, {recursive: true, force: true});
  });

  const checkpointPayloadPath = path.join(
    dataDir, 'partitions', 'tbl-orders-p1', 'checkpoints', 'gen-1', 'payload.db',
  );
  const checkpointMetaPath = path.join(
    dataDir, 'partitions', 'tbl-orders-p1', 'checkpoints', 'gen-1', 'checkpoint.json',
  );
  const stagingPayloadPath = path.join(
    dataDir, 'partitions', 'tbl-orders-p1', 'checkpoints', '.staging-abc', 'payload.db',
  );
  const sweepingPayloadPath = path.join(
    dataDir, 'partitions', 'tbl-orders-p1', 'checkpoints', '.sweeping-7-deadbeef', 'payload.db',
  );
  const sweepingMetaPath = path.join(
    dataDir, 'partitions', 'tbl-orders-p1', 'checkpoints', '.sweeping-7-deadbeef', 'checkpoint.json',
  );
  const transferStagingPath = path.join(
    dataDir, 'partitions', 'tbl-orders-p1', 'checkpoints', 'transfer', '42', 'payload.staging',
  );
  fs.mkdirSync(path.dirname(checkpointPayloadPath), {recursive: true});
  fs.mkdirSync(path.dirname(stagingPayloadPath), {recursive: true});
  fs.mkdirSync(path.dirname(sweepingPayloadPath), {recursive: true});
  fs.mkdirSync(path.dirname(transferStagingPath), {recursive: true});
  fs.writeFileSync(checkpointPayloadPath, Buffer.alloc(CHECKPOINT_PAYLOAD_BYTES, 0x41));
  fs.writeFileSync(checkpointMetaPath, CHECKPOINT_META_TEXT);
  fs.writeFileSync(stagingPayloadPath, Buffer.alloc(STAGING_PAYLOAD_BYTES, 0x42));
  fs.writeFileSync(sweepingPayloadPath, Buffer.alloc(SWEEPING_PAYLOAD_BYTES, 0x44));
  fs.writeFileSync(sweepingMetaPath, SWEEPING_META_TEXT);
  fs.writeFileSync(transferStagingPath, Buffer.alloc(TRANSFER_STAGING_BYTES, 0x43));

  return {
    root,
    dataDir,
    evidenceDir,
    userDbPath,
    sysDbPath,
    durableWalAndDbFiles: [
      userDbPath, `${userDbPath}-wal`,
      sysDbPath, `${sysDbPath}-wal`,
    ],
  };
}

function runSerializedContainerProbeLocally(dataDir) {
  const script = buildContainerProbeScript();
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: {...process.env, LAGRANGE_STORAGE_BREAKDOWN_DIR: dataDir},
  });
  assert.equal(res.status, 0, `serialized probe exited ${res.status}: ${res.stderr}`);
  return res.stdout;
}

test('collectLagrangeStorageBreakdown accounts exact OS + SQLite bytes without mutating WAL/DB files and records typed unavailable nodes', async (t) => {
  const fixture = createTempLagrangeDataFixture(t);
  const beforeFingerprints = snapshotFileFingerprints(fixture.durableWalAndDbFiles);

  const expectedReplicaDbBytes =
    fs.statSync(fixture.userDbPath).size + fs.statSync(fixture.sysDbPath).size;
  const expectedWalBytes =
    fs.statSync(`${fixture.userDbPath}-wal`).size + fs.statSync(`${fixture.sysDbPath}-wal`).size;
  const expectedShmBytes =
    fs.statSync(`${fixture.userDbPath}-shm`).size + fs.statSync(`${fixture.sysDbPath}-shm`).size;
  const expectedRaftLogBytes =
    Buffer.byteLength(RAFT_LOG_ENTRY_1) +
    Buffer.byteLength(RAFT_LOG_ENTRY_2) +
    Buffer.byteLength(RAFT_LOG_SYS_ENTRY);

  const commandsSeen = [];
  const sshRun = async (host, _opts, command) => {
    commandsSeen.push({host, command});
    if (host === '10.0.0.2') {
      throw new Error('Error response from daemon: container dead-cid is not running');
    }
    return runSerializedContainerProbeLocally(fixture.dataDir);
  };

  const summary = await collectLagrangeStorageBreakdown({
    containers: [
      {host: '10.0.0.1', containerId: 'cid-node-1', role: 'lagrange-node', name: 'lagrange-1'},
      {host: '10.0.0.2', containerId: 'cid-node-2', role: 'lagrange-node', name: 'lagrange-2'},
      {host: '10.0.0.3', containerId: 'cid-pg-1', role: 'postgres', name: 'pg-1'},
    ],
    runId: 'run-storage-01',
    evidenceDir: fixture.evidenceDir,
    sshRun,
    opts: {},
    dataset: {tableLogicalBytes: {orders: 35_000, accounts: 15_000}},
  });

  // Zero WAL / DB mutation across live open SQLite databases.
  const afterFingerprints = snapshotFileFingerprints(fixture.durableWalAndDbFiles);
  assert.deepEqual(afterFingerprints, beforeFingerprints);

  // Non-Lagrange containers are ignored; only the two lagrange-node containers are probed.
  assert.equal(commandsSeen.length, 2);
  for (const {command} of commandsSeen) {
    assert.match(command, /^docker exec -e LAGRANGE_STORAGE_BREAKDOWN_DIR=\/data /u);
    assert.match(command, /\/nodejs\/bin\/node --input-type=module -e '/u);
  }
  assert.equal(summary.status, STORAGE_BREAKDOWN_STATUS.COLLECTED);
  assert.equal(summary.collectedNodeCount, 1);
  assert.equal(summary.unavailableNodeCount, 1);

  // Exact OS physical breakdown.
  const {totals} = summary;
  assert.equal(totals.replicaDbBytes, expectedReplicaDbBytes);
  assert.equal(totals.walBytes, expectedWalBytes);
  assert.equal(totals.shmBytes, expectedShmBytes);
  assert.equal(totals.checkpointPayloadBytes, CHECKPOINT_PAYLOAD_BYTES);
  assert.equal(totals.checkpointGenerationCount, 1);
  assert.equal(
    totals.checkpointStagingBytes,
    STAGING_PAYLOAD_BYTES +
      SWEEPING_PAYLOAD_BYTES +
      Buffer.byteLength(SWEEPING_META_TEXT) +
      TRANSFER_STAGING_BYTES,
  );
  assert.equal(totals.otherBytes, Buffer.byteLength(CHECKPOINT_META_TEXT));
  assert.equal(
    totals.totalPhysicalBytes,
    totals.replicaDbBytes + totals.walBytes + totals.shmBytes +
      totals.checkpointPayloadBytes + totals.checkpointStagingBytes + totals.otherBytes,
  );

  // Exact SQLite internal breakdown.
  assert.equal(totals.sqliteAllocatedBytes, expectedReplicaDbBytes);
  assert.ok(totals.sqliteFreelistBytes > 0, 'deleted user rows must appear in sqliteFreelistBytes');
  assert.equal(totals.raftLogRowCount, 3);
  assert.equal(totals.raftLogBytes, expectedRaftLogBytes);
  assert.equal(totals.dbstatAvailable, true);
  assert.ok(totals.userTablesBytes > 0);
  assert.ok(totals.raftLogPagesBytes > 0);
  assert.ok(totals.internalMetaBytes > 0);

  // Logical-to-physical ratio from dataset.tableLogicalBytes.
  assert.equal(summary.datasetLogicalBytes, EXPECTED_DATASET_LOGICAL_BYTES);
  assert.equal(
    summary.logicalToPhysicalRatio,
    Number((EXPECTED_DATASET_LOGICAL_BYTES / totals.totalPhysicalBytes).toFixed(6)),
  );
  assert.equal(
    summary.physicalToLogicalRatio,
    Number((totals.totalPhysicalBytes / EXPECTED_DATASET_LOGICAL_BYTES).toFixed(4)),
  );

  // Per-node partition counts + explicit typed unavailable entry for stopped container.
  assert.equal(summary.nodes.length, 2);
  assert.deepEqual(summary.nodes[0].partitions, {
    totalDirs: 2,
    systemDirs: 1,
    userDirs: 1,
    totalReplicaDbs: 2,
    systemReplicaDbs: 1,
    userReplicaDbs: 1,
  });
  assert.equal(summary.nodes[1].status, STORAGE_BREAKDOWN_STATUS.UNAVAILABLE);
  assert.match(summary.nodes[1].reason, /is not running/u);

  // Full per-node JSON artifact persisted with exact sha256 and topFiles/databases.
  assert.equal(summary.path, path.join('run-storage-01', STORAGE_BREAKDOWN_FILENAME));
  const artifactAbsPath = path.join(fixture.evidenceDir, summary.path);
  const rawArtifact = fs.readFileSync(artifactAbsPath, 'utf8');
  assert.equal(summary.bytes, Buffer.byteLength(rawArtifact));
  assert.equal(summary.sha256, createHash(SHA256).update(rawArtifact).digest(HEX));
  const artifact = JSON.parse(rawArtifact);
  assert.equal(artifact.nodes[0].databases.length, 2);
  assert.ok(artifact.nodes[0].topFiles.length > 0);
  assert.ok(artifact.nodes[0].topFiles[0].bytes >= artifact.nodes[0].topFiles.at(-1).bytes);
});

test('inspectLagrangeDataDir reports {dbstatAvailable: false} cleanly without faking numbers when SQLite lacks dbstat', (t) => {
  const fixture = createTempLagrangeDataFixture(t);
  class NoDbstatDatabase {
    constructor(filePath, options) {
      this.inner = new Database(filePath, options);
    }
    pragma(sql, options) {
      return this.inner.pragma(sql, options);
    }
    prepare(sql) {
      if (stringIncludes(sql, 'dbstat')) {
        throw new Error('no such table: dbstat');
      }
      return this.inner.prepare(sql);
    }
    close() {
      this.inner.close();
    }
  }

  const report = inspectLagrangeDataDir(fixture.dataDir, {
    fsMod: fs,
    pathMod: path,
    DatabaseCtor: NoDbstatDatabase,
  });
  assert.equal(report.status, STORAGE_BREAKDOWN_STATUS.COLLECTED);
  assert.equal(report.sqlite.dbstatAvailable, false);
  assert.equal(report.sqlite.userTablesBytes, null);
  assert.equal(report.sqlite.raftLogPagesBytes, null);
  assert.equal(report.sqlite.internalMetaBytes, null);
  assert.ok(report.sqlite.sqliteAllocatedBytes > 0);
  assert.ok(report.sqlite.sqliteFreelistBytes > 0);
  assert.equal(report.sqlite.raftLogRowCount, 3);
  assert.ok(report.sqlite.raftLogBytes > 0);
  assert.ok(arrayEvery(
    report.databases,
    (db) => db.dbstatAvailable === false && /no such table: dbstat/u.test(db.dbstatError),
  ));
});

test('collectLagrangeStorageBreakdown fails soft with typed unavailable when all probes fail or no Lagrange containers exist', async (t) => {
  const fixture = createTempLagrangeDataFixture(t);
  const allFailed = await collectLagrangeStorageBreakdown({
    containers: [{host: '10.0.0.9', containerId: 'cid-gone', role: 'lagrange-node'}],
    runId: 'run-all-failed',
    evidenceDir: fixture.evidenceDir,
    sshRun: async () => {
      throw new Error('ssh connection refused');
    },
    opts: {},
  });
  assert.equal(allFailed.status, STORAGE_BREAKDOWN_STATUS.UNAVAILABLE);
  assert.equal(allFailed.reason, 'all_lagrange_node_storage_probes_unavailable');
  assert.equal(allFailed.collectedNodeCount, 0);
  assert.equal(allFailed.unavailableNodeCount, 1);
  assert.equal(allFailed.totals, null);
  assert.match(allFailed.nodes[0].reason, /ssh connection refused/u);

  const noContainers = await collectLagrangeStorageBreakdown({
    containers: [],
    runId: 'run-empty',
    evidenceDir: fixture.evidenceDir,
    sshRun: async () => {
      throw new Error('must not be called');
    },
    opts: {},
  });
  assert.equal(noContainers.status, STORAGE_BREAKDOWN_STATUS.UNAVAILABLE);
  assert.equal(noContainers.reason, 'no_lagrange_containers_in_deployment');
  assert.deepEqual(noContainers.nodes, []);
});

test('pre-teardown collector wires storageBreakdown for both research and non-research Lagrange runs while staying null on non-Lagrange non-research runs', async (t) => {
  const fixture = createTempLagrangeDataFixture(t);
  const sshRun = async (_host, _opts, command) => {
    if (stringStartsWith(command, 'docker logs ')) return 'boot ok\n';
    return runSerializedContainerProbeLocally(fixture.dataDir);
  };
  const deployment = {
    roles: [{host: '10.0.0.1', containerId: 'cid-1234567890ab', role: 'lagrange-node'}],
  };

  // Non-research Lagrange run: collects storageBreakdown without nodeLogs.
  const nonResearchCollector = buildPreTeardownDiagnosticsCollector({
    includeNodeLogs: false,
    evidenceDir: fixture.evidenceDir,
    sshRun,
    opts: {},
    datasetOfRun: () => ({tableLogicalBytes: {orders: EXPECTED_DATASET_LOGICAL_BYTES}}),
  });
  const nonResearchDiag = await nonResearchCollector({
    run: {runId: 'run-smoke-lagrange', targetId: 'lagrange', system: 'lagrange'},
    deployment,
  });
  assert.equal(nonResearchDiag.nodeLogs, undefined);
  assert.equal(nonResearchDiag.storageBreakdown.status, STORAGE_BREAKDOWN_STATUS.COLLECTED);
  assert.equal(
    nonResearchDiag.storageBreakdown.datasetLogicalBytes,
    EXPECTED_DATASET_LOGICAL_BYTES,
  );

  // Non-research PostgreSQL run: returns null (no inapplicable Lagrange probes).
  const pgDiag = await nonResearchCollector({
    run: {runId: 'run-smoke-pg', targetId: 'pg-single-primary', system: 'postgresql'},
    deployment: {roles: [{host: '10.0.0.1', containerId: 'cid-pg', role: 'postgres'}]},
  });
  assert.equal(pgDiag, null);

  // Research Lagrange run: buildResearchSubstrateDeps collects BOTH nodeLogs and storageBreakdown.
  const researchDeps = buildResearchSubstrateDeps({
    substrate: {kind: 'lab-multi-host'},
    roundTrip: async () => null,
    atDeployment: new Map(),
    sshRun,
    opts: {},
    client: {ip: '10.0.0.9'},
    manifest: {campaignId: 'camp-test'},
    evidenceDir: fixture.evidenceDir,
    datasetOfRun: () => ({tableLogicalBytes: {orders: EXPECTED_DATASET_LOGICAL_BYTES}}),
  });
  const researchDiag = await researchDeps.collectNodeLogs({
    run: {runId: 'run-research-lagrange', targetId: 'lagrange-7node-rf3', system: 'lagrange'},
    deployment,
  });
  assert.equal(researchDiag.nodeLogs.length, 1);
  assert.equal(researchDiag.storageBreakdown.status, STORAGE_BREAKDOWN_STATUS.COLLECTED);
  assert.equal(
    researchDiag.storageBreakdown.datasetLogicalBytes,
    EXPECTED_DATASET_LOGICAL_BYTES,
  );
});

test('Finding 3 regression: closed WAL DB in 0555 read-only dir inspects cleanly with zero -shm/-wal sidecar creation, and orphan -wal without -shm is skipped read-only', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-ro-closed-wal-'));
  const dataDir = path.join(root, 'data');
  const closedPartDir = path.join(dataDir, 'partitions', 'tbl-closed-p1');
  const orphanWalPartDir = path.join(dataDir, 'partitions', 'tbl-orphan-p1');
  fs.mkdirSync(closedPartDir, {recursive: true});
  fs.mkdirSync(orphanWalPartDir, {recursive: true});
  t.after(() => {
    fs.chmodSync(closedPartDir, 0o755);
    fs.chmodSync(orphanWalPartDir, 0o755);
    fs.rmSync(root, {recursive: true, force: true});
  });

  // 1. Create a WAL-mode DB with deleted rows (freelist) + _raft_rs_log, then close cleanly
  // so -wal/-shm are gone while the on-disk .db retains WAL header bytes (18=2, 19=2).
  const closedDbPath = path.join(closedPartDir, 'tbl-closed-p1-r1.db');
  const closedWriter = createSqliteWalReplicaFixture(closedDbPath, {
    tableName: 'orders',
    rowCount: 60,
    deleteFromId: 15,
    raftEntries: [RAFT_LOG_ENTRY_1],
  });
  closedWriter.close();
  assert.deepEqual(fs.readdirSync(closedPartDir), ['tbl-closed-p1-r1.db']);
  const closedBefore = snapshotFileFingerprints([closedDbPath]);

  // 2. Create a DB + uncheckpointed -wal WITHOUT -shm.
  const orphanDbPath = path.join(orphanWalPartDir, 'tbl-orphan-p1-r1.db');
  const orphanWriter = createSqliteWalReplicaFixture(orphanDbPath, {
    tableName: 'orders',
    rowCount: 10,
    deleteFromId: null,
    raftEntries: [RAFT_LOG_SYS_ENTRY],
  });
  const walBackup = fs.readFileSync(`${orphanDbPath}-wal`);
  orphanWriter.close();
  fs.writeFileSync(`${orphanDbPath}-wal`, walBackup);
  assert.deepEqual(
    fs.readdirSync(orphanWalPartDir).sort(),
    ['tbl-orphan-p1-r1.db', 'tbl-orphan-p1-r1.db-wal'],
  );

  // Lock both directories read-only (0555) so any sidecar creation would fail or mutate.
  fs.chmodSync(closedPartDir, 0o555);
  fs.chmodSync(orphanWalPartDir, 0o555);

  const rawJson = runSerializedContainerProbeLocally(dataDir);
  const report = JSON.parse(rawJson);

  // Zero -shm or -wal sidecars created in either directory; closed .db bit-for-bit unchanged.
  assert.deepEqual(fs.readdirSync(closedPartDir), ['tbl-closed-p1-r1.db']);
  assert.deepEqual(
    fs.readdirSync(orphanWalPartDir).sort(),
    ['tbl-orphan-p1-r1.db', 'tbl-orphan-p1-r1.db-wal'],
  );
  assert.deepEqual(snapshotFileFingerprints([closedDbPath]), closedBefore);

  assert.equal(report.status, STORAGE_BREAKDOWN_STATUS.COLLECTED);
  assert.equal(report.sqlite.dbCount, 1);
  assert.equal(report.sqlite.unreadableDbCount, 1);
  assert.ok(report.sqlite.sqliteAllocatedBytes > 0);
  assert.ok(report.sqlite.sqliteFreelistBytes > 0);
  assert.equal(report.sqlite.raftLogRowCount, 1);
  assert.equal(report.sqlite.raftLogBytes, Buffer.byteLength(RAFT_LOG_ENTRY_1));
  assert.equal(report.sqlite.dbstatAvailable, true);
  assert.ok(report.sqlite.userTablesBytes > 0);
  assert.ok(report.sqlite.raftLogPagesBytes > 0);

  const orphanDbReport = arrayFind(
    report.databases, (d) => stringIncludes(d.path, 'tbl-orphan-p1'),
  );
  assert.equal(orphanDbReport.status, STORAGE_BREAKDOWN_STATUS.UNAVAILABLE);
  assert.equal(orphanDbReport.reason, 'wal_without_shm_readonly_skip');
});

test('Finding 4 regression: malformed probe payloads and unexpected collector errors never throw or block teardown', async (t) => {
  const fixture = createTempLagrangeDataFixture(t);
  const malformedSummary = await collectLagrangeStorageBreakdown({
    containers: [
      {host: '10.0.0.1', containerId: 'cid-missing-fields', role: 'lagrange-node'},
      {host: '10.0.0.2', containerId: 'cid-bad-types', role: 'lagrange-node'},
    ],
    runId: 'run-malformed-payload',
    evidenceDir: fixture.evidenceDir,
    sshRun: async (host) => (host === '10.0.0.1' ?
      '{"status":"collected"}' :
      '{"status":"collected","physical":{"totalBytes":"bad"},"sqlite":{},"partitions":{}}'),
    opts: {},
  });
  assert.equal(malformedSummary.status, STORAGE_BREAKDOWN_STATUS.UNAVAILABLE);
  assert.equal(malformedSummary.reason, 'all_lagrange_node_storage_probes_unavailable');
  assert.equal(malformedSummary.collectedNodeCount, 0);
  assert.equal(malformedSummary.unavailableNodeCount, 2);
  assert.equal(malformedSummary.nodes[0].reason, 'storage_breakdown_probe_malformed_payload');
  assert.equal(malformedSummary.nodes[1].reason, 'storage_breakdown_probe_malformed_payload');

  // Unexpected synchronous throw from a malformed input object is caught fail-softly.
  const hostileInput = {};
  Object.defineProperty(hostileInput, 'containers', {
    get() {
      throw new Error('unexpected_getter_boom');
    },
  });
  const caughtSummary = await collectLagrangeStorageBreakdown(hostileInput);
  assert.equal(caughtSummary.status, STORAGE_BREAKDOWN_STATUS.UNAVAILABLE);
  assert.match(caughtSummary.reason, /storage_breakdown_collector_failed: unexpected_getter_boom/u);
  assert.deepEqual(caughtSummary.nodes, []);
});
