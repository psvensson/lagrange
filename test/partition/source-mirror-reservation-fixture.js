import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {resumeFixtureParticipantAdmission} from '../test-helpers/participant-transaction-fixture.js';
import {WORKFLOW_FAMILY} from '../../src/partition/partition-constants.js';
import {MIRROR_CUSTODY_FORMAT} from
  '../../src/partition/partition-committed-statement-outcome-constants.js';
import {MERGE_ACK_CHECKPOINT_FIELD} from '../../src/partition/merge-ack-constants.js';
import {SPLIT_ACK_CHECKPOINT_FIELD} from '../../src/partition/split-ack-constants.js';
import {certifySourceTransactionExclusion} from
  '../../src/partition/partition-source-transaction-exclusion.js';
import {openParticipantTransactionStore} from
  '../../src/partition/partition-participant-transaction-store.js';
import {replicateSourceMirrorRetentionCustody} from
  '../../src/partition/partition-mirror-effect-retention.js';
import {certifiedCatchupCheckpoint, resolveSnapshotBarrierIndex} from
  '../../src/partition/partition-mirror-replay-cursor.js';
import {formAdmittedGroup} from './partition-admitted-group-fixture.js';
// Transport/partition witnesses can inject an acknowledgement outcome while
// reserving on the ordinary managed-workflow coordinator and SQLite CDC store.
import {openRecordStore, parsePartitionTransition, readAuthoritativelyFrom} from './workflow-record-sqlite-world.js';
import {buildWorkflow} from './managed-split-workflow-test-helpers.js';
import {buildMergeWorkflow} from './managed-merge-workflow-test-helpers.js';
import {registerFromRecordAsRead} from './workflow-record-test-support.js';

export function sourceMirrorReservationFixture() {
  const records = new Map();
  return async (family, partitionId, metadata, tableId, tableName) => {
    const key = JSON.stringify([tableId, family, metadata.workflowId, metadata.workflowAttempt]);
    let owner = records.get(key);
    if (!owner) {
      const ids = metadata.sourcePartitionIds ?? [metadata.sourcePartitionId];
      const store = openRecordStore({tableId, tableName,
        partitions: ids.map((id) => ({partition_id: id}))});
      // Registration derives the attempt and initial fence from this generation.
      store.db.prepare('UPDATE tables SET partition_transition_generation = ? WHERE table_id = ?')
        .run(metadata.workflowAttempt - 1, tableId);
      const build = family === 'split' ? buildWorkflow : buildMergeWorkflow;
      owner = build({cdcIntegrationService: store.cdcFor('source-owner'),
        getTableInfo: store.tablesRow, listTableInfos: () => [store.tablesRow()],
        getPartitionInfo: store.partitionRow, parsePartitionTransition,
        groupRetirementScheduler: {setTimeout() {}, clearTimeout() {}}}).workflow;
      readAuthoritativelyFrom(owner, store);
      await registerFromRecordAsRead(owner, {workflowId: metadata.workflowId,
        partitionId, ownerKey: partitionId, tableId, tableName,
        status: family === 'split' ? 'split_backfilling' : 'merge_backfilling',
        metadata: family === 'merge' ? {...metadata, targetPartitionIds: [metadata.targetPartitionId]} : metadata});
      records.set(key, owner);
    }
    return owner.reserveSourceMirrorCustody(family, partitionId, metadata, tableId, tableName);
  };
}

export async function admittedMirrorSource(t, partitionId, columns) {
  const group = await formAdmittedGroup({partitionId, members: [[partitionId + '-r1', 'n1']],
    tempPrefix: 'source-mirror-', budgetMs: 5000,
    serviceOptions: {tableId: 'tbl-users', tableName: 'users', schema: {columns}}});
  t.teardown(() => group.dispose());
  await resumeFixtureParticipantAdmission(group.services[0]);
  return group.services[0];
}

export async function certifyMirrorFixtureSource(service, metadata, family) {
  const barrierIndex = resolveSnapshotBarrierIndex(service) ?? 0;
  return replicateSourceMirrorRetentionCustody(service, metadata, {family, barrierIndex});
}

export function sourceReadyCheckpoint(service, metadata, family, snapshotBarrierIndex,
  replayWatermarkIndex = snapshotBarrierIndex) {
  const field = family === WORKFLOW_FAMILY.SPLIT ? SPLIT_ACK_CHECKPOINT_FIELD :
    MERGE_ACK_CHECKPOINT_FIELD;
  return certifiedCatchupCheckpoint(service,
    {metadata, snapshotBarrierIndex, replayWatermarkIndex}, family, field);
}

// Workflow-owner tests omit source transport and consensus. Model the winning
// source apply with the real SQLite certificate and acknowledgement builders.
export function fixtureSourceReadyCheckpoint(partitionId, metadata, family) {
  const db = new Database(':memory:');
  try {
    openParticipantTransactionStore(db);
    const source = {partitionId, db};
    const custody = {
      format: MIRROR_CUSTODY_FORMAT,
      family,
      workflowId: metadata.workflowId,
      workflowAttempt: metadata.workflowAttempt,
      workflowFenceToken: metadata.workflowFenceToken,
      targetPartitionVersion: metadata.targetPartitionVersion,
      barrierIndex: 1,
    };
    const coordinate = {index: 2, term: 1, command: {custody}};
    const certificate = db.transaction(() =>
      certifySourceTransactionExclusion(source, coordinate, null))();
    assert.equal(certificate.pinIndex, coordinate.index);
    return sourceReadyCheckpoint(source, metadata, family, coordinate.index);
  } finally {
    db.close();
  }
}

export function fixtureSplitReadyCheckpoint(metadata) {
  return fixtureSourceReadyCheckpoint(metadata.sourcePartitionId, metadata, WORKFLOW_FAMILY.SPLIT);
}
