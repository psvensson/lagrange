// Mirror-effect retention lifecycle tests (quest
// raft-rs-single-path-partition-cutover, mirror retention), split by subject
// from committed-statement-outcome.test.js; shared fixtures in
// committed-statement-outcome-fixture.js.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import Database from 'better-sqlite3';

import {admitCommittedCommand, PARTITION_COMMITTED_COMMAND_ORIGIN} from
  '../../src/partition/partition-committed-command-admission.js';
import {sourceMirrorReservationFixture} from './source-mirror-reservation-fixture.js';
import {
  pruneCompactedStatementOutcomeEffectsIn,
  readMirrorReplayCommandsIn,
  releaseSourceMirrorRetentionCustody,
  replicateSourceMirrorRetentionCustody,
} from '../../src/partition/partition-mirror-effect-retention.js';
import {decodeMirrorCustodyRow} from '../../src/partition/partition-mirror-custody-codec.js';
import {formAdmittedGroup} from './partition-admitted-group-fixture.js';
import {
  GROUP_BUDGET_MS,
  TEMP_PREFIX,
  TEST_TIMEOUT_MS,
  mirrorCustodyAt,
  partitionOptions,
  pinnedCustodyCommand,
  quietEnvironment,
  resetEnvironment,
  withPartition,
} from './committed-statement-outcome-fixture.js';
import {startPartitionRaftWriteCommit} from
  '../../src/partition/partition-service-raft-write-commit.js';
import {
  openGroupWriteAdmission,
  settleGroupLeader,
  transferGroupLeadership,
} from './partition-group-raft-controls.js';
import {PartitionService} from '../../src/partition/partition-service.js';
import {
  PARTITION_COMMITTED_COMMAND_OUTCOME,
  PARTITION_SERVICE_OPERATION,
} from '../../src/partition/partition-service-constants.js';
import {
  MIRROR_CUSTODY_FORMAT,
  MIRROR_RETENTION_BARRIER_ENTRY_KEY,
  MIRROR_RETENTION_BARRIER_KIND,
  PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL,
} from '../../src/partition/partition-committed-statement-outcome-constants.js';
import {
  committedStatementEntryKey,
  createCommittedStatementOutcomeTable,
  readCommittedStatementOutcome,
  readDurableMirrorRetentionCustodyIn,
  recordCommittedStatementOutcome,
} from '../../src/partition/partition-committed-statement-outcome.js';
import {
  admitPartitionStatement,
} from '../../src/partition/partition-statement-admission.js';
import {PARTITION_STATEMENT_PATH} from
  '../../src/partition/partition-statement-admission-constants.js';
import {
  PARTICIPANT_CONCURRENCY_GRANULARITY,
} from '../../src/partition/partition-participant-transaction-constants.js';
import {
  getRetainedRowKeyHistoryStats,
} from '../../src/partition/partition-participant-transaction-session.js';
import {
  noteExcludedRecoveryServiceReplica,
} from '../../src/partition/partition-membership-recovery-store.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {encodeTypedParams, encodeTypedRowSet} from '../../src/query/sql-value-codec.js';
import {
  createPartitionSnapshotCadence,
  RAFT_SNAPSHOT_CADENCE_OUTCOME,
} from '../../src/partition/partition-snapshot-cadence.js';
import {
  RAFT_CHECKPOINT_VALIDATION_OUTCOME,
} from '../../src/raft/snapshot-checkpoint-constants.js';
import {readCheckpoint} from '../../src/raft/snapshot-checkpoint-store.js';
import {
  requestSnapshotInstall, resolveReplicaCheckpointsRoot,
} from '../../src/raft/snapshot-install.js';
import {RAFT_SNAPSHOT_INSTALL_OUTCOME} from '../../src/raft/snapshot-install-constants.js';
import {reconcileFailedMirrorCustody} from '../../src/partition/partition-mirror-custody-lifecycle.js';
import {loadDurableDeltasBehindWatermark} from '../../src/partition/partition-mirror-replay-cursor.js';
import {replaySplitEntry} from '../../src/partition/partition-split-routing.js';
import {RaftRsDurableStore} from '../../src/raft/raft-rs-durable-store.js';
import {withFoundingStamp} from './partition-founding-stamp.js';
import {
  resumeFixtureParticipantAdmission,
  resumeFixtureParticipantGroupAdmission,
} from '../test-helpers/participant-transaction-fixture.js';
import {turnChainValue} from '../../src/raft/raft-rs-turn-answer.js';

// One field of the durable custody a partition holds (undefined with none).
const PINNED_BULK_WRITE_THRESHOLD = 256;
function assertDurableCustodyField(db, field, expected, message) {
  assert.equal(readDurableMirrorRetentionCustodyIn(db)?.[field], expected, message);
}

test('durable split effects: committed writes retain canonical affectedRows and ' +
  'changes across restart for trim(?), zero-row no-ops, and multi-child mutations',
{timeout: TEST_TIMEOUT_MS}, async () => {
  const tableName = 'durable_split_rows';
  await withPartition('split-durable-effects', async ({open}) => {
    const partition = await open();
    const seed = async (key, value, entryId) => partition.applyWrite({
      type: PARTITION_SERVICE_OPERATION.INSERT,
      sql: `INSERT INTO ${tableName} (group_id, representative_node_id) VALUES (?, ?)`,
      params: [key, value], entryId,
    });
    assert.equal((await seed('\tA\t', 'node-left', 'entry-seed-left')).success, true);
    const seedZ = await seed('Z', 'node-right', 'entry-seed-right');
    assert.equal(seedZ.success, true);
    const watermarkIndex = seedZ.logIndex;
    await replicateSourceMirrorRetentionCustody(partition, {
      workflowId: 'wf-durable-split-effects',
      workflowAttempt: 1,
      workflowFenceToken: 1,
      targetPartitionVersion: 2,
    }, {family: 'split', barrierIndex: watermarkIndex});

    const deleteTrim = await partition.applyWrite({
      type: PARTITION_SERVICE_OPERATION.DELETE,
      sql: `DELETE FROM ${tableName} WHERE group_id = trim(?)`,
      params: ['\tA\t'],
      entryId: 'entry-delete-trim',
    });
    assert.equal(deleteTrim.success, true);
    assert.equal(deleteTrim.changes, 1);

    const noOpDeleteTrim = await partition.applyWrite({
      type: PARTITION_SERVICE_OPERATION.DELETE,
      sql: `DELETE FROM ${tableName} WHERE group_id = trim(?)`,
      params: ['\tA\t'],
      entryId: 'entry-noop-trim',
    });
    assert.equal(noOpDeleteTrim.success, true);
    assert.equal(noOpDeleteTrim.changes, 0);

    const multiChildInsert = await partition.applyWrite({
      type: PARTITION_SERVICE_OPERATION.INSERT,
      sql:
        `INSERT INTO ${tableName} (group_id, representative_node_id) ` +
        'VALUES (?, ?), (?, ?)',
      params: ['B', 'node-b', 'Y', 'node-y'],
      entryId: 'entry-multi-child-insert',
    });
    assert.equal(multiChildInsert.success, true);
    assert.equal(multiChildInsert.changes, 2);

    await partition.shutdown();

    const recovered = await open();
    const deleteOutcome = readCommittedStatementOutcome(
      recovered,
      recovered.getCommittedEntryKey({entryId: 'entry-delete-trim'}),
    );
    assert.equal(deleteOutcome.changes, 1);
    assert.equal(deleteOutcome.mutationKind, PARTITION_SERVICE_OPERATION.DELETE);
    assert.equal(deleteOutcome.affectedRows?.length, 1);
    assert.equal(deleteOutcome.affectedRows[0].group_id, '\tA\t');

    const noOpOutcome = readCommittedStatementOutcome(
      recovered,
      recovered.getCommittedEntryKey({entryId: 'entry-noop-trim'}),
    );
    assert.equal(noOpOutcome.changes, 0);
    assert.deepEqual(noOpOutcome.affectedRows, []);

    const deltas = loadDurableDeltasBehindWatermark(recovered, watermarkIndex);
    assert.equal(deltas.length, 3);
    assert.equal(deltas[0].entryId, 'entry-delete-trim');
    assert.equal(deltas[0].changes, 1);
    assert.equal(deltas[0].mutationKind, PARTITION_SERVICE_OPERATION.DELETE);
    assert.equal(deltas[0].affectedRows?.[0]?.group_id, '\tA\t');
    assert.equal(deltas[1].entryId, 'entry-noop-trim');
    assert.equal(deltas[1].changes, 0);
    assert.deepEqual(deltas[1].affectedRows, []);
    assert.equal(deltas[2].entryId, 'entry-multi-child-insert');
    assert.equal(deltas[2].changes, 2);
    assert.equal(deltas[2].mutationKind, PARTITION_SERVICE_OPERATION.INSERT);
    assert.equal(deltas[2].affectedRows?.length, 2);

    const mirrored = [];
    const metadata = {
      primaryKeyColumn: 'group_id',
      splitKey: 'M',
      targetPartitionIds: ['rep-left', 'rep-right'],
    };
    const queryExecutor = {
      async executeOnPartition(partitionId, sql, params, _r, _w, _tx, options) {
        mirrored.push({partitionId, sql, params, entryId: options?.entryId});
        return {success: true};
      },
    };
    for (const delta of deltas) {
      await replaySplitEntry(delta, metadata, {
        tableName,
        queryExecutor,
      });
    }
    assert.deepEqual(
      mirrored.map((item) => ({
        partitionId: item.partitionId,
        entryId: item.entryId,
      })),
      [
        {partitionId: 'rep-left', entryId: 'entry-delete-trim'},
        {partitionId: 'rep-left', entryId: 'entry-multi-child-insert'},
        {partitionId: 'rep-right', entryId: 'entry-multi-child-insert'},
      ],
      'post-restart recovery mirrors trim(?), skips the zero-row no-op, and ' +
      'projects the multi-child mutation to both children',
    );
  }, {tableName, tableId: tableName});
});

test('durable custody refuses scalar, unversioned and incomplete identities', () => {
  const custody = {format: MIRROR_CUSTODY_FORMAT, barrierIndex: 8, family: 'split',
    workflowId: 'split-1', workflowAttempt: 1, workflowFenceToken: 3, targetPartitionVersion: 2};
  const decode = (value) => decodeMirrorCustodyRow({entry_key: '__mirror_retention_barrier__',
    log_index: 0, mutation_kind: 'PINNED', typed_effects_json: JSON.stringify(value)});
  assert.deepEqual(decode(custody), custody);
  const origin = PARTITION_COMMITTED_COMMAND_ORIGIN.MIRROR_RETENTION_OWNER;
  for (const action of ['PIN', 'RELEASE']) {
    const command = {type: PARTITION_SERVICE_OPERATION.MIRROR_RETENTION_CUSTODY,
      action, entryId: 'custody-test', partitionId: 'orders-p1', custody,
      timestamp: '1', proposedBy: 'orders-p1-r1', proposedAt: 1};
    assert.equal(admitCommittedCommand(command, {origin}).admitted, true);
    for (const [field, value] of Object.entries({mirrorRetentionBarrierIndex: 8,
      mirrorRetentionRelease: true, mirrorRetentionCustody: custody})) {
      const refusal = admitCommittedCommand({...command, [field]: value}, {origin});
      assert.equal(refusal.admitted, false);
      assert.equal(refusal.code, 'mirror_retention_custody_bytes_invalid');
    }
  }
  for (const invalid of [8, {...custody, format: undefined}, {...custody, barrierIndex: '8'},
    {...custody, workflowFenceToken: null}, {...custody, workflowAttempt: -1}]) {
    assert.throws(() => decode(invalid), {code: 'mirror_retention_custody_bytes_invalid'});
  }
});

test('a custody command with a field outside its pinned form is malformed: refused at ' +
  'admission and never applied', {timeout: TEST_TIMEOUT_MS}, async () => {
  const partitionId = 'custody-unknown-field';
  const custody = {format: MIRROR_CUSTODY_FORMAT, barrierIndex: 0, family: 'split',
    workflowId: 'split-orders', workflowAttempt: 1, workflowFenceToken: 1, targetPartitionVersion: 2};
  const pinned = {type: PARTITION_SERVICE_OPERATION.MIRROR_RETENTION_CUSTODY, action: 'PIN',
    entryId: 'custody-pin', partitionId, custody, timestamp: '1', proposedBy: 'other-replica',
    proposedAt: 1};
  const origin = PARTITION_COMMITTED_COMMAND_ORIGIN.MIRROR_RETENTION_OWNER;
  // Any field outside the pinned form, the three retired custody field names
  // included, is an ordinary unknown field.
  const unknownFields = ['unknownField', 'mirrorRetentionBarrierIndex', 'mirrorRetentionRelease',
    'mirrorRetentionCustody'];
  assert.equal(admitCommittedCommand(pinned, {origin}).admitted, true, 'the pinned form');
  for (const field of unknownFields) {
    const refusal = admitCommittedCommand({...pinned, [field]: 1}, {origin});
    assert.equal(refusal.admitted, false, `${field} is refused before consensus`);
    assert.equal(refusal.code, 'mirror_retention_custody_bytes_invalid', field);
  }
  // Proposed straight through the port, past admission: the application
  // leaves every malformed form unapplied and applies the pinned one.
  await withPartition(partitionId, async ({open}) => {
    const service = await open();
    for (const field of unknownFields) {
      await turnChainValue(service.raft.propose(
        {...pinned, entryId: `custody-${field}`, [field]: 1}));
      assert.equal(readDurableMirrorRetentionCustodyIn(service.db), null,
        `the command carrying ${field} holds no custody`);
    }
    await turnChainValue(service.raft.propose(pinned));
    assert.notEqual(readDurableMirrorRetentionCustodyIn(service.db), null,
      'the pinned command acquires custody');
  });
});

test('a pinned custody command for another partition holds no custody on this one',
  {timeout: TEST_TIMEOUT_MS}, async () => {
    const partitionId = 'custody-other-partition';
    await withPartition(partitionId, async ({open}) => {
      const service = await open();
      await turnChainValue(service.raft.propose(
        pinnedCustodyCommand(`${partitionId}-elsewhere`, 'custody-elsewhere', 1)));
      assert.equal(readDurableMirrorRetentionCustodyIn(service.db), null,
        'a command naming another partition is not applied here');
    });
  });

// A malformed committed custody command is consumed without applying; the
// custody owner's own proposal path (the write kernel, then consensus) gets
// success false for it, and its caller throws COMMITMENT_UNCONFIRMED on any
// answer but success. The group then still applies a well-formed PIN.
async function assertProposerAnsweredFalseThenUsable(partitionId, malformedForm) {
  await withPartition(partitionId, async ({open}) => {
    const service = await open();
    const own = (entryId) => pinnedCustodyCommand(partitionId, entryId, 1, service.replicaId);
    const commit = (entry) => startPartitionRaftWriteCommit(service, {entry,
      phaseTimings: null, applyStartMs: service.timeSource.now()});
    const answer = await commit(malformedForm(own('custody-malformed')));
    assert.equal(answer?.success, false, 'the proposer is answered success false');
    assert.equal(readDurableMirrorRetentionCustodyIn(service.db), null, 'no custody');
    const next = await commit(own('custody-pinned'));
    assert.equal(next?.success, true, 'a following well-formed PIN is applied');
    assert.notEqual(readDurableMirrorRetentionCustodyIn(service.db), null,
      'and the group holds its custody');
  });
}

test('a committed custody command with an invalid identity answers its proposer with ' +
  'success false and leaves the group usable', {timeout: TEST_TIMEOUT_MS}, async () => {
  await assertProposerAnsweredFalseThenUsable('custody-proposer-invalid',
    (command) => ({...command, custody: {...mirrorCustodyAt(1), workflowAttempt: 0}}));
});

test('a committed custody command with a field outside its pinned form answers its ' +
  'proposer with success false and leaves the group usable',
{timeout: TEST_TIMEOUT_MS}, async () => {
  await assertProposerAnsweredFalseThenUsable('custody-proposer-unknown-field',
    (command) => ({...command, unknownField: 1}));
});

test(
  'L9-RETENTION-2: complete source retention lifecycle on the same partition covers ' +
    'refused start, pre-cutover abort release, no-DML acquisition across held catch-up ' +
    'and leadership transfer, snapshot custody preservation and compacted boundary ' +
    'reporting, and post-completion steady-state retirement',
  {timeout: TEST_TIMEOUT_MS * 3},
  async () => {
    quietEnvironment();
    const partitionId = 'outcome-follower-stale-cache';
    const userTableName = 'user_orders';
    const userTableSchema = Object.freeze({
      columns: [
        {name: 'group_id', type: 'TEXT', primaryKey: true},
        {name: 'representative_node_id', type: 'TEXT'},
      ],
    });
    const members = [
      [`${partitionId}-r1`, 'node-1'],
      [`${partitionId}-r2`, 'node-2'],
      [`${partitionId}-r3`, 'node-3'],
    ];
    const group = await formAdmittedGroup({
      partitionId, members, tempPrefix: TEMP_PREFIX, budgetMs: GROUP_BUDGET_MS,
      serviceOptions: {
        ...partitionOptions(partitionId, null),
        tableId: userTableName, tableName: userTableName, schema: userTableSchema,
      },
    });
    await openGroupWriteAdmission(group, group.services[0]);
    const childDir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEMP_PREFIX}children-`));
    const childServices = [];
    const openChildPartition = async (childPartitionId) => {
      const child = new PartitionService(withFoundingStamp({
        ...partitionOptions(childPartitionId, path.join(childDir, `${childPartitionId}.sqlite`)),
        tableId: userTableName, tableName: userTableName, schema: userTableSchema,
      }));
      childServices.push(child);
      await child.initialize();
      await resumeFixtureParticipantAdmission(child);
      return child;
    };

    try {
      const [initialLeader, follower] = group.services;
      let thirdReplica = group.services[2];
      const membershipGenerationEpoch = Number(
        RaftRsDurableStore.readDurableRecordIn(initialLeader.db, partitionId)
          .membershipGenerationIndex,
      );
      for (const svc of group.services) {
        svc.systemTableCache.applySystemTableChange('control_plane_publications', 'INSERT', {
          publication_id: `pub-${partitionId}`, status: 'PUBLISHED',
          publication_epoch: membershipGenerationEpoch,
        });
        svc.systemTableCache.applySystemTableChange('tables', 'INSERT', {
          table_id: userTableName, table_name: userTableName, active_partition_version: 1,
          pending_partition_version: null, partition_transition_state: 'active',
          partition_transition_metadata: null,
        });
        svc.systemTableCache.applySystemTableChange('partitions', 'INSERT', {
          partition_id: partitionId, table_name: userTableName, replica_count: 3,
        });
      }

      let releaseRefusedAuth;
      const refusedAuthGate = new Promise((resolve) => {
        releaseRefusedAuth = resolve;
      });
      initialLeader.sqlQueryEngine = {
        managedSplitWorkflow: {
          async reserveSourceMirrorCustody() {
            await refusedAuthGate;
            return false;
          },
        },
      };
      const refusedMeta = {
        workflowId: 'wf-split-refused-start', workflowAttempt: 1, workflowFenceToken: 1,
        primaryKeyColumn: 'group_id', sourcePartitionId: partitionId, splitKey: 'M',
        targetPartitionIds: ['orders-left', 'orders-right'], targetPartitionVersion: 2,
      };
      const refusedStartPromise = initialLeader.handleStartSplitReplication({
        partitionId, tableId: userTableName, tableName: userTableName,
        transitionMetadata: refusedMeta,
      });
      const seedWrite = await initialLeader.applyWrite({
        type: PARTITION_SERVICE_OPERATION.INSERT,
        sql: `INSERT INTO ${userTableName} (group_id, representative_node_id) VALUES (?, ?)`,
        params: ['A-seed', 'node-0'], entryId: 'entry-follower-stale-seed',
      });
      assert.equal(seedWrite.success, true);
      releaseRefusedAuth();
      assert.equal((await refusedStartPromise).success, false);
      assert.equal(readDurableMirrorRetentionCustodyIn(initialLeader.db), null);

      const abortedMeta = {
        ...refusedMeta, workflowId: 'wf-split-aborted-pre-cutover', workflowAttempt: 2, workflowFenceToken: 2,
      };
      initialLeader.sqlQueryEngine = {
        queryExecutor: {
          async executeOnPartition() {
            return {success: true};
          },
        },
        managedSplitWorkflow: {
          reserveSourceMirrorCustody: sourceMirrorReservationFixture(),
          async acknowledgeSourceParticipant(_wfId, ack) {
            if (ack.status === 'snapshot_started') return {result: 'accepted'};
            throw new Error('simulated backfill/catchup pre-cutover failure');
          },
        },
      };
      const occupied = [];
      const queue = initialLeader.proposalQueue;
      while (queue.size < queue.capacityFor('ordinary')) {
        const id = `retention-pressure-${occupied.length}`;
        queue.enqueue(id, {resolve() {}, reject() {}});
        occupied.push(id);
      }
      try {
        await assert.rejects(initialLeader.handleStartSplitReplication({
          partitionId, tableId: userTableName, tableName: userTableName,
          transitionMetadata: abortedMeta,
        }), /custody commitment unconfirmed/u);
        assert.equal(initialLeader.splitReplication, null);
        assert.ok(group.services.every((svc) =>
          readDurableMirrorRetentionCustodyIn(svc.db) === null));
      } finally {
        for (const id of occupied) queue.resolve(id, {});
      }
      assert.equal((await initialLeader.handleStartSplitReplication({
        partitionId, tableId: userTableName, tableName: userTableName,
        transitionMetadata: abortedMeta,
      })).success, true);
      await initialLeader.splitReplicationRun;
      initialLeader.systemTableCache.applySystemTableChange('tables', 'UPDATE', {
        table_id: userTableName, table_name: userTableName, active_partition_version: 1,
        pending_partition_version: null, partition_transition_state: 'failed',
        partition_transition_metadata: JSON.stringify(abortedMeta),
      });
      for (let i = 1; i <= PINNED_BULK_WRITE_THRESHOLD + 40; i += 1) {
        const w = await initialLeader.applyWrite({
          type: PARTITION_SERVICE_OPERATION.UPDATE,
          sql: `UPDATE ${userTableName} SET representative_node_id = ? WHERE group_id = ?`,
          params: [`node-abort-${i}`, 'A-seed'], entryId: `entry-after-abort-${i}`,
        });
        assert.equal(w.success, true);
      }
      assertDurableCustodyField(initialLeader.db, 'workflowId',
        abortedMeta.workflowId, 'an uncertain acknowledgement retains protection');
      const countPositiveEffectsSql =
        'SELECT COUNT(*) AS count FROM _partition_statement_outcome_effects WHERE log_index > 0';
      assert.ok(initialLeader.db.prepare(countPositiveEffectsSql).get().count >
        PINNED_BULK_WRITE_THRESHOLD);
      let terminalMetadata = {...abortedMeta, mirrorExecutionEnded: true, mirrorCustodyGrants: [
        {partitionId, fence: abortedMeta.workflowFenceToken + 1},
      ]};
      const terminalRow = () => ({table_id: userTableName, active_partition_version: 1, partition_transition_state: 'failed',
        pending_partition_version: null, partition_transition_generation: 7,
        partition_transition_metadata: JSON.stringify(terminalMetadata)});
      const releaseOwner = initialLeader.sqlQueryEngine.managedSplitWorkflow;
      releaseOwner.readAuthoritativeWorkflowRecord = async () => terminalRow();
      await reconcileFailedMirrorCustody(initialLeader);
      assertDurableCustodyField(initialLeader.db, 'workflowFenceToken',
        abortedMeta.workflowFenceToken);
      terminalMetadata.mirrorCustodyGrants = [{partitionId, fence: abortedMeta.workflowFenceToken}];
      let allowAck = false;
      releaseOwner.getControlPlaneSystemTableGateway = () => ({
        async updateSystemTableRow(_table, where, data) {
          if (!allowAck ||
              where.partition_transition_metadata !== terminalRow().partition_transition_metadata) {
            return {affectedRows: 0};
          }
          terminalMetadata = JSON.parse(data.partition_transition_metadata);
          return {affectedRows: 1};
        },
      });
      await assert.rejects(reconcileFailedMirrorCustody(initialLeader),
        {code: 'MIRROR_RELEASE_ACK_UNCONFIRMED'});
      assert.equal(readDurableMirrorRetentionCustodyIn(initialLeader.db), null);
      assert.equal(terminalMetadata.mirrorCustodyGrants.length, 1);
      // The release committed before its control-plane acknowledgement. Reopen a
      // follower on disk and move leadership there while the grant is retained.
      const releaseIndex = initialLeader.raft.readStatus().appliedIndex;
      assert.ok(await group.waitFor(() =>
        thirdReplica.raft.readStatus().appliedIndex >= releaseIndex));
      await thirdReplica.shutdown();
      thirdReplica = await group.reopen(2);
      await transferGroupLeadership(group, initialLeader, thirdReplica);
      await settleGroupLeader(group, thirdReplica);
      await resumeFixtureParticipantGroupAdmission(group.services, group.waitFor);
      thirdReplica.sqlQueryEngine = {managedSplitWorkflow: releaseOwner};
      assert.equal(readDurableMirrorRetentionCustodyIn(thirdReplica.db), null);
      await assert.rejects(replicateSourceMirrorRetentionCustody(thirdReplica, abortedMeta,
        {family: 'split', barrierIndex: 0}), /custody commitment unconfirmed/u);
      thirdReplica.systemTableCache.applySystemTableChange('tables', 'UPDATE', terminalRow());
      allowAck = true;
      await reconcileFailedMirrorCustody(thirdReplica);
      assert.deepEqual(terminalMetadata.mirrorCustodyGrants, []);
      await transferGroupLeadership(group, thirdReplica, initialLeader);
      await settleGroupLeader(group, initialLeader);
      assert.ok(await group.waitFor(() =>
        group.services.every((service) => !service.splitReplication)),
      'committed release retires the failed handle on the former leader before participant admission');
      await resumeFixtureParticipantGroupAdmission(group.services, group.waitFor);
      assert.equal((await initialLeader.applyWrite({
        type: PARTITION_SERVICE_OPERATION.UPDATE,
        sql: `UPDATE ${userTableName} SET representative_node_id = ? WHERE group_id = ?`,
        params: ['node-0', 'A-seed'], entryId: 'entry-reset-seed-after-abort',
      })).success, true);

      const leftChild = await openChildPartition('orders-left');
      const rightChild = await openChildPartition('orders-right');
      const childById = new Map([['orders-left', leftChild], ['orders-right', rightChild]]);
      const activeMeta = {
        ...refusedMeta, workflowId: 'wf-split-no-dml-held-catchup', workflowAttempt: 3, workflowFenceToken: 3,
      };
      for (const targetId of ['orders-left', 'orders-right']) {
        initialLeader.systemTableCache.applySystemTableChange('partitions', 'INSERT', {
          partition_id: targetId, table_name: userTableName, partition_version: 2,
        });
      }
      initialLeader.systemTableCache.applySystemTableChange('tables', 'UPDATE', {
        table_id: userTableName, table_name: userTableName, active_partition_version: 1,
        pending_partition_version: 2, partition_transition_state: 'split_backfilling',
        partition_transition_metadata: JSON.stringify(activeMeta),
      });
      let heldCheckpoint = null;
      initialLeader.sqlQueryEngine = {
        queryExecutor: {
          async executeOnPartition(targetPartitionId, sql, params, _r, _w, _tx, options) {
            return childById.get(targetPartitionId).applyWrite({
              type: PARTITION_SERVICE_OPERATION.QUERY, sql, params, entryId: options?.entryId,
            });
          },
        },
        managedSplitWorkflow: {
          reserveSourceMirrorCustody: sourceMirrorReservationFixture(),
          async acknowledgeSourceParticipant(_wfId, ack) {
            if (ack.status === 'snapshot_started') return {result: 'accepted'};
            if (ack.status === 'catchup_ready') {
              heldCheckpoint = ack.checkpoint;
              throw new Error('cutover failed after checkpoint acceptance');
            }
            return {result: 'accepted', splitSourceRetired: true};
          },
        },
      };
      assert.equal((await initialLeader.handleStartSplitReplication({
        partitionId, tableId: userTableName, tableName: userTableName,
        transitionMetadata: activeMeta,
      })).success, true);
      await initialLeader.splitReplicationRun;
      assert.ok(heldCheckpoint, 'CATCHUP_READY checkpoint recorded with zero DML during backfill');
      const heldBarrierIndex = readDurableMirrorRetentionCustodyIn(initialLeader.db).barrierIndex;
      assert.ok(heldBarrierIndex <= heldCheckpoint.replayWatermarkIndex);
      const leaderAppliedBeforeTransfer = initialLeader.raft.readStatus().appliedIndex;
      assert.equal(
        await group.waitFor(() => group.services.every((svc) =>
          svc.raft.readStatus().appliedIndex >= leaderAppliedBeforeTransfer &&
          readDurableMirrorRetentionCustodyIn(svc.db)?.workflowId === activeMeta.workflowId &&
          readDurableMirrorRetentionCustodyIn(svc.db)?.barrierIndex === heldBarrierIndex)),
        true,
      );

      const childQueryExecutor = initialLeader.sqlQueryEngine.queryExecutor;
      initialLeader.systemTableCache.applySystemTableChange('tables', 'UPDATE', {
        table_id: userTableName, table_name: userTableName, active_partition_version: 1,
        pending_partition_version: null, partition_transition_state: 'active',
        partition_transition_metadata: null,
      });
      await transferGroupLeadership(group, initialLeader, follower);
      await settleGroupLeader(group, follower);
      await initialLeader.shutdown();
      const reopenedSource = await group.reopen(0);
      assertDurableCustodyField(reopenedSource.db, 'workflowId',
        activeMeta.workflowId, 'loss of the volatile worker preserves the committed obligation');
      await resumeFixtureParticipantGroupAdmission(group.services, group.waitFor);
      assert.equal(
        follower.systemTableCache.get('tables', userTableName)?.partition_transition_state,
        'active',
      );

      assert.equal((await follower.applyWrite({
        type: PARTITION_SERVICE_OPERATION.INSERT,
        sql: `INSERT INTO ${userTableName} (group_id, representative_node_id) VALUES (?, ?), (?, ?)`,
        params: ['B-early', 'node-1', 'Z-early', 'node-1'], entryId: 'entry-follower-stale-1',
      })).success, true);
      assert.equal((await follower.applyWrite({
        type: PARTITION_SERVICE_OPERATION.UPDATE,
        sql: `UPDATE ${userTableName} SET representative_node_id = ? WHERE representative_node_id = ?`,
        params: ['node-2', 'node-1'], entryId: 'entry-follower-stale-broad-update',
      })).success, true);
      assert.equal((await follower.applyWrite({
        type: PARTITION_SERVICE_OPERATION.DELETE,
        sql: `DELETE FROM ${userTableName} WHERE group_id = trim(?)`,
        params: [' Z-early '], entryId: 'entry-follower-stale-trim-delete',
      })).success, true);

      const postBarrierBulkCount = PINNED_BULK_WRITE_THRESHOLD + 50;
      for (let i = 1; i <= postBarrierBulkCount; i += 1) {
        assert.equal((await follower.applyWrite({
          type: PARTITION_SERVICE_OPERATION.INSERT,
          sql: `INSERT INTO ${userTableName} (group_id, representative_node_id) VALUES (?, ?)`,
          params: [`N-bulk-${String(i).padStart(4, '0')}`, 'node-bulk'],
          entryId: `entry-follower-bulk-${i}`,
        })).success, true);
      }

      const activeCadence = createPartitionSnapshotCadence({service: follower, entryThreshold: 1});
      const activeTick = await activeCadence.tick(Date.now());
      assert.equal(activeTick.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.COMPACTED,
        [activeTick.detail, activeTick.cause, activeTick.stack].filter(Boolean).join('\n'));
      assert.ok(activeTick.checkpointedIndex > heldBarrierIndex);
      assert.equal(activeTick.compactedIndex, heldBarrierIndex);
      assert.equal(activeTick.compactedUpToIndex, heldBarrierIndex);
      assert.equal(
        readCheckpoint({checkpointDir: activeTick.creation.checkpointDir}).outcome,
        RAFT_CHECKPOINT_VALIDATION_OUTCOME.VALID,
      );

      const thirdDbPath = group.dbFileOf(members[2]);
      const thirdCheckpointsRoot = resolveReplicaCheckpointsRoot(thirdDbPath);
      fs.mkdirSync(thirdCheckpointsRoot, {recursive: true});
      fs.cpSync(
        activeTick.creation.checkpointDir,
        path.join(thirdCheckpointsRoot, String(activeTick.checkpointedIndex)),
        {recursive: true},
      );
      await thirdReplica.shutdown();
      const installOutcome = await requestSnapshotInstall({
        replicaDbPath: thirdDbPath, checkpointsRoot: thirdCheckpointsRoot,
        generationIndex: activeTick.checkpointedIndex,
        expectedIdentity: activeTick.creation.descriptor,
        expectedReplicaIdentity: thirdReplica.replicaId,
      });
      assert.equal(installOutcome.outcome, RAFT_SNAPSHOT_INSTALL_OUTCOME.INSTALLED);
      const installed = await group.reopen(2);
      assertDurableCustodyField(installed.db, 'workflowId',
        activeMeta.workflowId);
      assert.ok(installed.db.prepare(countPositiveEffectsSql).get().count > postBarrierBulkCount);
      await transferGroupLeadership(group, follower, installed);
      await settleGroupLeader(group, installed);
      await resumeFixtureParticipantGroupAdmission(group.services, group.waitFor);
      assert.equal((await installed.applyWrite({
        type: PARTITION_SERVICE_OPERATION.INSERT,
        sql: `INSERT INTO ${userTableName} (group_id, representative_node_id) VALUES (?, ?)`,
        params: ['Z-post-install', 'node-installed'], entryId: 'entry-post-install',
      })).success, true);

      for (const targetId of ['orders-left', 'orders-right']) {
        installed.systemTableCache.applySystemTableChange('partitions', 'INSERT', {
          partition_id: targetId, table_name: userTableName, partition_version: 2,
        });
      }
      const splitMetadataWithCheckpoint = {...activeMeta, sourceCheckpoint: heldCheckpoint};
      installed.systemTableCache.applySystemTableChange('tables', 'UPDATE', {
        table_id: userTableName, table_name: userTableName,
        active_partition_version: 1, pending_partition_version: 2,
        partition_transition_state: 'split_catchup',
        partition_transition_metadata: JSON.stringify(splitMetadataWithCheckpoint),
      });
      installed.sqlQueryEngine = {
        queryExecutor: childQueryExecutor,
        managedSplitWorkflow: {
          reserveSourceMirrorCustody: sourceMirrorReservationFixture(),
          readAuthoritativeWorkflowRecord: async () => ({...terminalRow(),
            active_partition_version: 2, partition_transition_state: 'split_cutover_active',
            partition_transition_metadata: JSON.stringify(terminalMetadata)}),
          getControlPlaneSystemTableGateway: releaseOwner.getControlPlaneSystemTableGateway,
          async acknowledgeSourceParticipant(_workflowId, ack) {
            if (ack.status === 'cleanup_completed') {
              terminalMetadata = {...activeMeta, mirrorCustodyGrants: [
                {partitionId, fence: activeMeta.workflowFenceToken, acquired: true, release: true},
              ]};
            }
            return {
              result: 'accepted',
              splitCutoverApplied: ack.status === 'catchup_ready',
              splitSourceRetired: ack.status === 'cleanup_completed',
              terminalCustody: {...activeMeta, family: 'split'},
            };
          },
        },
      };
      assert.equal(await installed.startOrResumeSplitReplicationFromDurable(), true);
      await installed.splitReplicationRun;

      const selectChildRowsSql =
        `SELECT group_id, representative_node_id FROM ${userTableName} ORDER BY group_id`;
      const leftRows = leftChild.db.prepare(selectChildRowsSql).all();
      const rightRows = rightChild.db.prepare(selectChildRowsSql).all();
      assert.deepEqual(leftRows, [
        {group_id: 'A-seed', representative_node_id: 'node-0'},
        {group_id: 'B-early', representative_node_id: 'node-2'},
      ]);
      assert.equal(rightRows.some((r) => r.group_id === 'Z-early'), false);
      assert.equal(rightRows.length, postBarrierBulkCount + 1);
      assert.ok(rightRows.some((r) => r.group_id === 'Z-post-install'));
      assert.equal(readDurableMirrorRetentionCustodyIn(installed.db), null);
      assert.equal(installed.db.prepare(countPositiveEffectsSql).get().count, 0);
    } finally {
      for (const child of childServices) await child.shutdown();
      fs.rmSync(childDir, {recursive: true, force: true});
      await group.dispose();
      resetEnvironment();
    }
  },
);

const GATING_USER_TABLE = 'merchant_events';
const GATING_USER_SCHEMA = Object.freeze({
  columns: [
    {name: 'id', type: 'TEXT', primaryKey: true},
    {name: 'payload', type: 'TEXT'},
  ],
});
const GATING_BULK_ROWS_PER_BATCH = 70;
const GATING_CUSTODY_META = Object.freeze({
  workflowId: 'wf-gating-regression',
  workflowAttempt: 1,
  workflowFenceToken: 1,
  targetPartitionVersion: 2,
});

function buildMultiRowInsert(tableName, startIndex, rowCount) {
  const placeholders = [];
  const params = [];
  for (let i = 0; i < rowCount; i += 1) {
    placeholders.push('(?, ?)');
    params.push(`k-${String(startIndex + i).padStart(4, '0')}`, `payload-${startIndex + i}`);
  }
  return {
    sql: `INSERT INTO ${tableName} (id, payload) VALUES ${placeholders.join(', ')}`,
    params,
  };
}

function spyDbPrepare(db) {
  const preparedSqls = [];
  const originalPrepare = db.prepare.bind(db);
  db.prepare = function wrappedPrepare(sql) {
    preparedSqls.push(String(sql));
    return originalPrepare(sql);
  };
  return {
    preparedSqls,
    restore() {
      db.prepare = originalPrepare;
    },
  };
}

function effectsTableExists(db) {
  return db.prepare(
    'SELECT 1 FROM sqlite_master WHERE type = \'table\' AND name = ?',
  ).get(PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.TABLE) !== undefined;
}

test('unpinned steady-state user-table bulk writes skip RETURNING *, never create ' +
  '_partition_statement_outcome_effects, and run zero per-statement custody scans',
{timeout: TEST_TIMEOUT_MS}, async () => {
  quietEnvironment();
  const partitionId = 'gating-unpinned-group';
  const members = [
    [`${partitionId}-r1`, 'node-1'],
    [`${partitionId}-r2`, 'node-2'],
    [`${partitionId}-r3`, 'node-3'],
  ];
  const group = await formAdmittedGroup({
    partitionId,
    members,
    tempPrefix: TEMP_PREFIX,
    budgetMs: GROUP_BUDGET_MS,
    serviceOptions: {
      ...partitionOptions(partitionId, null),
      tableId: GATING_USER_TABLE,
      tableName: GATING_USER_TABLE,
      schema: GATING_USER_SCHEMA,
    },
  });
  await openGroupWriteAdmission(group, group.services[0]);
  try {
    const [leader, follower1, follower2] = group.services;
    const warmup = await leader.applyWrite({
      type: PARTITION_SERVICE_OPERATION.INSERT,
      sql: `INSERT INTO ${GATING_USER_TABLE} (id, payload) VALUES (?, ?)`,
      params: ['k-warmup', 'warm'],
      entryId: 'entry-warmup',
    });
    assert.equal(warmup.success, true);
    assert.equal(await group.waitFor(() => group.services.every((svc) =>
      svc.raft.readStatus().appliedIndex >= warmup.logIndex)), true);

    const spies = group.services.map((svc) => spyDbPrepare(svc.db));
    let lastLogIndex = warmup.logIndex;
    try {
      for (let batch = 0; batch < 5; batch += 1) {
        const {sql, params} = buildMultiRowInsert(
          GATING_USER_TABLE, batch * GATING_BULK_ROWS_PER_BATCH, GATING_BULK_ROWS_PER_BATCH,
        );
        const res = await leader.applyWrite({
          type: PARTITION_SERVICE_OPERATION.INSERT,
          sql,
          params,
          entryId: `entry-bulk-${batch}`,
        });
        assert.equal(res.success, true);
        assert.equal(res.changes, GATING_BULK_ROWS_PER_BATCH);
        assert.equal(res.typedEffects, undefined);
        assert.equal(res.affectedRows, undefined);
        assert.ok(res.lastInsertRowid !== null && res.lastInsertRowid !== undefined);
        lastLogIndex = res.logIndex;
      }
      const upd = await leader.applyWrite({
        type: PARTITION_SERVICE_OPERATION.UPDATE,
        sql: `UPDATE ${GATING_USER_TABLE} SET payload = ? WHERE id = ?`,
        params: ['updated', 'k-0000'],
        entryId: 'entry-steady-update',
      });
      assert.equal(upd.success, true);
      assert.equal(upd.changes, 1);
      assert.equal(upd.lastInsertRowid, null);
      assert.equal(upd.typedEffects, undefined);
      assert.equal(upd.affectedRows, undefined);
      lastLogIndex = upd.logIndex;

      assert.equal(await group.waitFor(() => group.services.every((svc) =>
        svc.raft.readStatus().appliedIndex >= lastLogIndex)), true);
    } finally {
      for (const spy of spies) spy.restore();
    }

    for (let idx = 0; idx < group.services.length; idx += 1) {
      const svc = group.services[idx];
      const prepared = spies[idx].preparedSqls;
      assert.equal(
        prepared.some((sql) => /\bRETURNING\b/iu.test(sql)),
        false,
        `replica ${idx} must never prepare RETURNING * during unpinned bulk load`,
      );
      assert.equal(
        prepared.some((sql) => sql.includes(PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.TABLE)),
        false,
        `replica ${idx} must run zero per-statement effects-table queries when unpinned`,
      );
      assert.equal(
        effectsTableExists(svc.db),
        false,
        `replica ${idx} must not create _partition_statement_outcome_effects when unpinned`,
      );
      const requiredCount = svc.db.prepare(
        'SELECT COUNT(*) AS n FROM _partition_statement_outcomes WHERE mirror_effect_required = 1',
      ).get().n;
      assert.equal(requiredCount, 0);
      assert.equal(
        svc.db.prepare(`SELECT COUNT(*) AS n FROM ${GATING_USER_TABLE}`).get().n,
        1 + 5 * GATING_BULK_ROWS_PER_BATCH,
      );
    }
    const selectOutcomes =
      'SELECT entry_key, outcome, mirror_effect_required ' +
      'FROM _partition_statement_outcomes ORDER BY log_index';
    assert.deepEqual(
      leader.db.prepare(selectOutcomes).all(),
      follower1.db.prepare(selectOutcomes).all(),
    );
    assert.deepEqual(
      leader.db.prepare(selectOutcomes).all(),
      follower2.db.prepare(selectOutcomes).all(),
    );
  } finally {
    await group.dispose();
    resetEnvironment();
  }
});

test('PIN immediately enables compact mirror capture without unneeded affectedRows ' +
  'materialization, replays across restart, and RELEASE disables capture and prunes effects',
{timeout: TEST_TIMEOUT_MS}, async () => {
  await withPartition('gating-pin-release', async ({open}) => {
    const partition = await open();
    const prePin = await partition.applyWrite({
      type: PARTITION_SERVICE_OPERATION.INSERT,
      sql: `INSERT INTO ${GATING_USER_TABLE} (id, payload) VALUES (?, ?)`,
      params: ['a-pre', 'pre-pin'],
      entryId: 'entry-pre-pin',
    });
    assert.equal(prePin.success, true);
    assert.equal(effectsTableExists(partition.db), false);

    const barrierIndex = prePin.logIndex;
    await replicateSourceMirrorRetentionCustody(partition, GATING_CUSTODY_META, {
      family: 'split',
      barrierIndex,
    });
    assert.equal(readDurableMirrorRetentionCustodyIn(partition.db)?.barrierIndex, barrierIndex);

    const pinnedAdmission = admitPartitionStatement(
      partition,
      `INSERT INTO ${GATING_USER_TABLE} (id, payload) VALUES (?, ?)`,
      ['b-check', 'v'],
      PARTITION_STATEMENT_PATH.COMMITTED,
    );
    assert.equal(pinnedAdmission.admitted, true);
    assert.ok(pinnedAdmission.returningPrepared !== null);
    assert.equal(pinnedAdmission.captureTypedEffects, true);
    assert.equal(pinnedAdmission.captureMaterializedRows, false);

    const rawParams = ['b-pinned', 'pinned-val'];
    const pinnedInsert = await partition.applyWrite({
      type: PARTITION_SERVICE_OPERATION.INSERT,
      sql: `INSERT INTO ${GATING_USER_TABLE} (id, payload) VALUES (?, ?)`,
      params: rawParams,
      typedParams: encodeTypedParams(rawParams),
      entryId: 'entry-pinned-insert',
    });
    assert.equal(pinnedInsert.success, true);
    assert.equal(pinnedInsert.changes, 1);
    assert.ok(pinnedInsert.typedEffects);
    assert.equal(pinnedInsert.affectedRows, undefined);

    const storedRow = partition.db.prepare(
      'SELECT typed_effects_json FROM _partition_statement_outcome_effects WHERE entry_key = ?',
    ).get(committedStatementEntryKey({entryId: 'entry-pinned-insert'}));
    const parsedRecord = JSON.parse(storedRow.typed_effects_json);
    assert.ok(parsedRecord.typedEffects);
    assert.ok(parsedRecord.command.typedParams);
    assert.equal(Object.hasOwn(parsedRecord.command, 'params'), false);
    assert.equal(Object.hasOwn(parsedRecord.command, 'proposedBy'), false);

    const pinnedDelete = await partition.applyWrite({
      type: PARTITION_SERVICE_OPERATION.DELETE,
      sql: `DELETE FROM ${GATING_USER_TABLE} WHERE id = ?`,
      params: ['a-pre'],
      entryId: 'entry-pinned-delete',
    });
    assert.equal(pinnedDelete.success, true);

    await partition.shutdown();
    const reopened = await open();
    assert.equal(readDurableMirrorRetentionCustodyIn(reopened.db)?.barrierIndex, barrierIndex);
    const deltas = loadDurableDeltasBehindWatermark(reopened, barrierIndex);
    assert.deepEqual(
      deltas.map((d) => d.entryId),
      ['entry-pinned-insert', 'entry-pinned-delete'],
    );
    const mirrored = [];
    for (const delta of deltas) {
      await replaySplitEntry(delta, {
        primaryKeyColumn: 'id',
        splitKey: 'm',
        targetPartitionIds: ['left-child', 'right-child'],
      }, {
        tableName: GATING_USER_TABLE,
        queryExecutor: {
          async executeOnPartition(targetId, _sql, _params, _r, _w, _tx, opts) {
            mirrored.push({targetId, entryId: opts?.entryId});
            return {success: true};
          },
        },
      });
    }
    assert.deepEqual(mirrored, [
      {targetId: 'left-child', entryId: 'entry-pinned-insert'},
      {targetId: 'left-child', entryId: 'entry-pinned-delete'},
    ]);

    await releaseSourceMirrorRetentionCustody(reopened, GATING_CUSTODY_META, {
      family: 'split',
      barrierIndex,
    });
    assert.equal(readDurableMirrorRetentionCustodyIn(reopened.db), null);
    assert.equal(reopened.db.prepare(
      'SELECT COUNT(*) AS n FROM _partition_statement_outcome_effects WHERE log_index > 0',
    ).get().n, 0);

    const spy = spyDbPrepare(reopened.db);
    try {
      const postRelease = await reopened.applyWrite({
        type: PARTITION_SERVICE_OPERATION.INSERT,
        sql: `INSERT INTO ${GATING_USER_TABLE} (id, payload) VALUES (?, ?)`,
        params: ['z-post-release', 'after'],
        entryId: 'entry-post-release',
      });
      assert.equal(postRelease.success, true);
      assert.equal(postRelease.typedEffects, undefined);
      assert.equal(postRelease.affectedRows, undefined);
    } finally {
      spy.restore();
    }
    assert.equal(spy.preparedSqls.some((sql) => /\bRETURNING\b/iu.test(sql)), false);
    assert.equal(reopened.db.prepare(
      'SELECT COUNT(*) AS n FROM _partition_statement_outcome_effects WHERE log_index > 0',
    ).get().n, 0);
  }, {tableName: GATING_USER_TABLE, tableId: GATING_USER_TABLE, schema: GATING_USER_SCHEMA});
});

test('transient CDC subscribers and services excluded-recovery protection still receive exact ' +
  'materialized affectedRows without writing _partition_statement_outcome_effects',
{timeout: TEST_TIMEOUT_MS}, async () => {
  await withPartition('gating-cdc-and-services', async ({open}) => {
    const partition = await open();
    const received = [];
    const sub = (events) => received.push(...events);
    partition.subscribeToCDC(sub);

    const admissionWithSub = admitPartitionStatement(
      partition,
      `INSERT INTO ${GATING_USER_TABLE} (id, payload) VALUES (?, ?)`,
      ['cdc-1', 'v1'],
      PARTITION_STATEMENT_PATH.COMMITTED,
    );
    assert.equal(admissionWithSub.captureMaterializedRows, true);
    assert.equal(admissionWithSub.captureTypedEffects, false);

    const writeRes = await partition.applyWrite({
      type: PARTITION_SERVICE_OPERATION.INSERT,
      sql: `INSERT INTO ${GATING_USER_TABLE} (id, payload) VALUES (?, ?)`,
      params: ['cdc-1', 'v1'],
      entryId: 'entry-cdc-sub-1',
    });
    assert.equal(writeRes.success, true);
    assert.deepEqual(writeRes.affectedRows, [{id: 'cdc-1', payload: 'v1'}]);
    assert.equal(writeRes.typedEffects, undefined);
    assert.equal(effectsTableExists(partition.db), false);
    await partition.flushPendingCDCEvents?.();
    assert.equal(received.length, 1);
    assert.equal(received[0].data.id, 'cdc-1');

    partition.unsubscribeFromCDC(sub);
    const admissionNoSub = admitPartitionStatement(
      partition,
      `INSERT INTO ${GATING_USER_TABLE} (id, payload) VALUES (?, ?)`,
      ['cdc-2', 'v2'],
      PARTITION_STATEMENT_PATH.COMMITTED,
    );
    assert.equal(admissionNoSub.returningPrepared, null);
    assert.equal(admissionNoSub.captureMaterializedRows, false);
    assert.equal(admissionNoSub.captureTypedEffects, false);
  }, {tableName: GATING_USER_TABLE, tableId: GATING_USER_TABLE, schema: GATING_USER_SCHEMA});

  const servicesSchema = Object.freeze({
    columns: [
      {name: 'service_id', type: 'TEXT', primaryKey: true},
      {name: 'created_at', type: 'INTEGER'},
      {name: 'status', type: 'TEXT'},
    ],
  });
  await withPartition('gating-services-protect', async ({open}) => {
    const partition = await open();
    noteExcludedRecoveryServiceReplica('excluded-r1', 1000, partition);
    const refused = await partition.applyWrite({
      type: PARTITION_SERVICE_OPERATION.INSERT,
      sql: 'INSERT INTO services (service_id, created_at, status) VALUES (?, ?, ?)',
      params: ['excluded-r1', 1000, 'active'],
      entryId: 'entry-excluded-service',
    });
    assert.equal(refused.success, false);
    assert.equal(refused.refusalLayer, 'excluded_recovery_service_replica');
    assert.equal(effectsTableExists(partition.db), false);
  }, {tableName: 'services', tableId: 'services', schema: servicesSchema});
});

test('pruneCompactedStatementOutcomeEffectsIn prunes effects while preserving ' +
  '_partition_statement_outcomes (entry: and txop: rows) and compactMirrorReplayCommand ' +
  'preserves params when typedParams is undefined or null',
() => {
  const db = new Database(':memory:');
  try {
    createCommittedStatementOutcomeTable(db);
    db.exec(PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.CREATE_TABLE);
    db.exec(PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.CREATE_LOG_INDEX_IDX);
    db.prepare(PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.UPSERT_RETENTION_BARRIER).run(
      MIRROR_RETENTION_BARRIER_ENTRY_KEY,
      MIRROR_RETENTION_BARRIER_KIND,
      JSON.stringify({
        format: MIRROR_CUSTODY_FORMAT,
        barrierIndex: 30,
        workflowId: 'wf-prune-preserve',
        workflowAttempt: 1,
        workflowFenceToken: 1,
        targetPartitionVersion: 2,
        family: 'split',
      }),
    );
    const service = {db, tableName: GATING_USER_TABLE};
    const typedEffects = encodeTypedRowSet(['id'], [[1n]]);
    const sql = `INSERT INTO ${GATING_USER_TABLE} (id, payload) VALUES (?, ?)`;

    db.transaction(() => {
      recordCommittedStatementOutcome(service, {
        entryKey: 'entry:pre-barrier',
        outcome: PARTITION_COMMITTED_COMMAND_OUTCOME.APPLIED,
        index: 10,
        term: 1,
        result: {changes: 1, lastInsertRowid: 10},
      });
      recordCommittedStatementOutcome(service, {
        entryKey: 'txop:tx-1:0',
        outcome: PARTITION_COMMITTED_COMMAND_OUTCOME.APPLIED,
        index: 12,
        term: 1,
        result: {changes: 1, lastInsertRowid: 12},
      });
      recordCommittedStatementOutcome(service, {
        entryKey: 'entry:owner-15',
        outcome: PARTITION_COMMITTED_COMMAND_OUTCOME.APPLIED,
        index: 15,
        term: 1,
        result: {changes: 1, lastInsertRowid: null},
        ownerResultText: '{"ok":true}',
        commandDigest: 'a'.repeat(64),
      });
      // Seed an older retained effect below the barrier (log_index 20).
      db.prepare(PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.INSERT).run(
        'entry:stale-effect-20',
        20,
        PARTITION_SERVICE_OPERATION.INSERT,
        JSON.stringify({typedEffects, command: {type: PARTITION_SERVICE_OPERATION.INSERT,
          entryId: 'stale-effect-20', sql, params: [20, 'old']}}),
      );
      // Record pinned post-barrier outcomes with undefined, null, and defined typedParams.
      recordCommittedStatementOutcome(service, {
        entryKey: 'entry:undef-typed',
        outcome: PARTITION_COMMITTED_COMMAND_OUTCOME.APPLIED,
        index: 35,
        term: 1,
        result: {changes: 1, lastInsertRowid: 35,
          mutationKind: PARTITION_SERVICE_OPERATION.INSERT, typedEffects},
        command: {type: PARTITION_SERVICE_OPERATION.INSERT, entryId: 'undef-typed', sql,
          typedParams: undefined, params: [1], timestamp: '999'},
      });
      recordCommittedStatementOutcome(service, {
        entryKey: 'entry:null-typed',
        outcome: PARTITION_COMMITTED_COMMAND_OUTCOME.APPLIED,
        index: 36,
        term: 1,
        result: {changes: 1, lastInsertRowid: 36,
          mutationKind: PARTITION_SERVICE_OPERATION.INSERT, typedEffects},
        command: {type: PARTITION_SERVICE_OPERATION.INSERT, entryId: 'null-typed', sql,
          typedParams: null, params: [2]},
      });
      recordCommittedStatementOutcome(service, {
        entryKey: 'entry:real-typed',
        outcome: PARTITION_COMMITTED_COMMAND_OUTCOME.APPLIED,
        index: 37,
        term: 1,
        result: {changes: 1, lastInsertRowid: 37,
          mutationKind: PARTITION_SERVICE_OPERATION.INSERT, typedEffects},
        command: {type: PARTITION_SERVICE_OPERATION.INSERT, entryId: 'real-typed', sql,
          typedParams: encodeTypedParams([3, 'v']), params: [3, 'v']},
      });
    })();

    // Compaction at 100n prunes stale effect <= barrierIndex (20) while keeping pinned effects
    // (35..37) and leaving EVERY _partition_statement_outcomes row (entry:, txop:, owner) intact.
    pruneCompactedStatementOutcomeEffectsIn(db, 100n);
    const replayed = readMirrorReplayCommandsIn(db, 0);
    assert.deepEqual(replayed.map((r) => r.index), [35, 36, 37]);
    assert.deepEqual(replayed[0].command.params, [1]);
    assert.equal(Object.hasOwn(replayed[0].command, 'typedParams'), false);
    assert.equal(Object.hasOwn(replayed[0].command, 'timestamp'), false);
    assert.deepEqual(replayed[1].command.params, [2]);
    assert.equal(Object.hasOwn(replayed[1].command, 'typedParams'), false);
    assert.equal(Object.hasOwn(replayed[2].command, 'params'), false);
    assert.deepEqual(replayed[2].command.typedParams, encodeTypedParams([3, 'v']));

    for (const key of [
      'entry:pre-barrier', 'txop:tx-1:0', 'entry:owner-15',
      'entry:undef-typed', 'entry:null-typed', 'entry:real-typed',
    ]) {
      assert.equal(readCommittedStatementOutcome(service, key).state, 'settled',
        `expected ${key} to survive effect pruning`);
    }
  } finally {
    db.close();
  }

  // Without an active pin, pruning removes all effects <= compactedIndex while preserving
  // every _partition_statement_outcomes row (entry: and txop:).
  const unpinnedDb = new Database(':memory:');
  try {
    createCommittedStatementOutcomeTable(unpinnedDb);
    unpinnedDb.exec(PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.CREATE_TABLE);
    unpinnedDb.exec(PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.CREATE_LOG_INDEX_IDX);
    const svc = {db: unpinnedDb, tableName: GATING_USER_TABLE};
    const typedEffects = encodeTypedRowSet(['id'], [[1n]]);
    unpinnedDb.transaction(() => {
      for (const [entryKey, idx] of [['entry:sql-1', 1], ['txop:tx-2:0', 2], ['entry:sql-3', 3]]) {
        recordCommittedStatementOutcome(svc, {
          entryKey,
          outcome: PARTITION_COMMITTED_COMMAND_OUTCOME.APPLIED,
          index: idx,
          term: 1,
          result: {changes: 1, lastInsertRowid: idx},
        });
        unpinnedDb.prepare(PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.INSERT).run(
          entryKey,
          idx,
          PARTITION_SERVICE_OPERATION.INSERT,
          JSON.stringify({typedEffects, command: {type: PARTITION_SERVICE_OPERATION.INSERT,
            entryId: entryKey, sql: 'INSERT INTO t VALUES (1)', params: [1]}}),
        );
      }
    })();
    pruneCompactedStatementOutcomeEffectsIn(unpinnedDb, 100n);
    assert.equal(unpinnedDb.prepare(
      'SELECT COUNT(*) AS n FROM _partition_statement_outcome_effects WHERE log_index > 0',
    ).get().n, 0);
    for (const key of ['entry:sql-1', 'txop:tx-2:0', 'entry:sql-3']) {
      assert.equal(readCommittedStatementOutcome(svc, key).state, 'settled');
    }
  } finally {
    unpinnedDb.close();
  }
});

test('autocommit row-key history skips SQLParser for >64-row bulk INSERT and OR REPLACE while ' +
  'preserving exact deterministic generation history for scoped and literal-bearing writes',
{timeout: TEST_TIMEOUT_MS}, async () => {
  await withPartition('gating-autocommit-footprint', async ({open}) => {
    const partition = await open();
    let parseCalls = 0;
    const originalParse = SQLParser.prototype.parse;
    SQLParser.prototype.parse = function wrappedParse(...args) {
      parseCalls += 1;
      return originalParse.apply(this, args);
    };
    try {
      const bulk = buildMultiRowInsert(GATING_USER_TABLE, 0, GATING_BULK_ROWS_PER_BATCH);
      const bulkRes = await partition.applyWrite({
        type: PARTITION_SERVICE_OPERATION.INSERT,
        sql: bulk.sql,
        params: bulk.params,
        entryId: 'entry-bulk-70',
      });
      assert.equal(bulkRes.success, true);

      const upsertRes = await partition.applyWrite({
        type: PARTITION_SERVICE_OPERATION.UPSERT,
        sql: `INSERT OR REPLACE INTO ${GATING_USER_TABLE} (id, payload) VALUES (?, ?)`,
        params: ['k-0000', 'replaced'],
        entryId: 'entry-or-replace',
      });
      assert.equal(upsertRes.success, true);
      assert.equal(parseCalls, 0);

      const singleRes = await partition.applyWrite({
        type: PARTITION_SERVICE_OPERATION.INSERT,
        sql: `INSERT INTO ${GATING_USER_TABLE} (id, payload) VALUES (?, ?)`,
        params: ['k-scoped-1', 'val'],
        entryId: 'entry-scoped-1',
      });
      assert.equal(singleRes.success, true);
      assert.ok(parseCalls >= 1);
      assert.deepEqual(getRetainedRowKeyHistoryStats(partition), {
        scopedGenerationCount: 0,
        committedRowKeyCount: 0,
        preparedParticipantCount: 0,
      });

      const parensLiteral = Array.from(
        {length: GATING_BULK_ROWS_PER_BATCH}, (_, i) => `(${i})`,
      ).join(',');
      const litRes = await partition.applyWrite({
        type: PARTITION_SERVICE_OPERATION.INSERT,
        sql: `INSERT INTO ${GATING_USER_TABLE} (id, payload) VALUES ('k-lit', '${parensLiteral}')`,
        params: [],
        entryId: 'entry-literal-parens',
      });
      assert.equal(litRes.success, true);

      const historyRows = partition.db.prepare(
        'SELECT generation, scoped, row_keys_text FROM _partition_write_generation_history ' +
        'ORDER BY generation',
      ).all();
      const tail = historyRows.slice(-4);
      assert.deepEqual(tail.map((row) => row.scoped), [0, 0, 1, 1]);
      assert.ok(tail[2].row_keys_text.includes('k-scoped-1'));
      assert.ok(tail[3].row_keys_text.includes('k-lit'));
    } finally {
      SQLParser.prototype.parse = originalParse;
    }
  }, {
    tableName: GATING_USER_TABLE,
    tableId: GATING_USER_TABLE,
    schema: GATING_USER_SCHEMA,
    concurrencyGranularity: PARTICIPANT_CONCURRENCY_GRANULARITY.ROW_KEY,
  });
});
