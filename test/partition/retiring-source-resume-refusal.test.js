// A source partition whose group is ending never resumes its replication
// worker (owner decision 2026-10-04: a group retired by a durable cutover
// exits as a unit). Once the durable record shows the source participant
// finished mirroring (CLEANUP_COMPLETED / DISSOLUTION_FAILED /
// SOURCE_DISSOLVED for a split, SOURCE_MIRROR_REMOVED and after for a
// merge), the group's dissolution is under way: a survivor that becomes
// leader before its own REMOVE arrives must not re-run the snapshot,
// backfill and catch-up into children that are already authoritative - the
// orphaned-leader re-drive of formation run 3 (stale_fence, "Partition split
// transition metadata is required"). Its leader only re-delivers the
// finished acknowledgement (CLEANUP_COMPLETED / SOURCE_MIRROR_REMOVED) with
// the record's fence, so the workflow owner of this node resumes an
// unfinished dissolution (owner restart, ownership change); a dissolved
// source re-delivers nothing. A source still mirroring resumes as before
// (the control).
import {test} from 'node:test';
import assert from 'node:assert/strict';

import {
  PARTITION_TRANSITION_METADATA_FIELD,
  PARTITION_TRANSITION_STATE,
} from '../../src/partition/partition-constants.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {TABLES} from '../../src/constants/index.js';
import {CDCOperation, PartitionService} from '../../src/partition/partition-service.js';
import {
  MERGE_ACK_STATUS,
  buildMergeSourceParticipantKey,
} from '../../src/partition/merge-ack-constants.js';
import {
  SPLIT_ACK_CHECKPOINT_FIELD,
  SPLIT_ACK_STATUS,
  SPLIT_PARTICIPANT_PREFIX,
} from '../../src/partition/split-ack-constants.js';
import {turnChainValue} from '../../src/raft/raft-rs-turn-answer.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {restartOverCommittedCommands} from
  './partition-rs-raft-restart-fixture.js';
import {sourceMirrorReservationFixture} from
  './source-mirror-reservation-fixture.js';
import {resumeFixtureParticipantAdmission} from
  '../test-helpers/participant-transaction-fixture.js';
import {SOURCE_PIN_REFUSAL} from
  '../../src/partition/partition-committed-statement-outcome-constants.js';
import {replicateSourceMirrorRetentionCustody} from
  '../../src/partition/partition-mirror-effect-retention.js';

const PARTITION_ID = 'users-p1';
const FIELD = PARTITION_TRANSITION_METADATA_FIELD;

function transitionRow(state, metadata) {
  return {
    partition_transition_state: state,
    partition_transition_metadata: JSON.stringify({
      [FIELD.WORKFLOW_ID]: 'wf-1',
      [FIELD.WORKFLOW_ATTEMPT]: 1,
      [FIELD.WORKFLOW_FENCE_TOKEN]: 1,
      [FIELD.PRIMARY_KEY_COLUMN]: 'id',
      [FIELD.TARGET_PARTITION_VERSION]: 2,
      ...metadata,
    }),
  };
}

function resumeContext(row, base = {}) {
  const workerRuns = [];
  const redelivered = [];
  const context = Object.assign(base, {
    partitionId: PARTITION_ID,
    role: RAFT_ROLE.LEADER,
    splitReplication: null,
    mergeReplication: null,
    sqlQueryEngine: {
      managedSplitWorkflow: {
        reserveSourceMirrorCustody: sourceMirrorReservationFixture(),
      },
    },
    logger: {info() {}, warn() {}, error() {}, debug() {}},
    systemTableCache: {getAll: (table) => table === 'tables' ? [row] : []},
    runSplitReplicationWorkflow() {
      workerRuns.push('split');
      return Promise.resolve();
    },
    runMergeReplicationWorkflow() {
      workerRuns.push('merge');
      return Promise.resolve();
    },
    emitSplitSourceAck(metadata, status) {
      redelivered.push({status, fence: metadata.workflowFenceToken});
      return Promise.resolve({result: 'accepted'});
    },
    emitMergeSourceAck(metadata, status) {
      redelivered.push({status, fence: metadata.workflowFenceToken});
      return Promise.resolve({result: 'accepted'});
    },
  });
  return {context, workerRuns, redelivered};
}

const splitRow = (status, extra = {}) => transitionRow(
  PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE, {
    [FIELD.SOURCE_PARTITION_ID]: PARTITION_ID,
    [FIELD.TARGET_PARTITION_IDS]: ['users-p1-a', 'users-p1-b'],
    [FIELD.PARTICIPANTS]: {
      [SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION]: {status}},
    ...extra,
  });

for (const [status, redelivers] of [
  [SPLIT_ACK_STATUS.CLEANUP_COMPLETED, true],
  [SPLIT_ACK_STATUS.DISSOLUTION_FAILED, true],
  [SPLIT_ACK_STATUS.SOURCE_DISSOLVED, false],
]) {
  test(`a split source whose participant reads ${status} never resumes`,
    async () => {
      const proto = PartitionService.prototype;
      const {context, workerRuns, redelivered} = resumeContext(
        splitRow(status), {
          normalizeSplitTransitionMetadata:
          proto.normalizeSplitTransitionMetadata,
        });
      const resumed = await proto.startOrResumeSplitReplicationFromDurable
        .call(context);
      assert.equal(resumed, false, 'no worker is resumed');
      assert.equal(context.splitReplication, null, 'nothing reconstructed');
      assert.deepEqual(workerRuns, [], 'the replication worker never runs');
      assert.deepEqual(redelivered, redelivers ?
        [{status: SPLIT_ACK_STATUS.CLEANUP_COMPLETED, fence: 1}] : [],
      'only the finished acknowledgement is re-delivered, with the ' +
        'record\'s fence (none once dissolved)');
    });
}

test('control: a split source still mirroring at the cutover resumes',
  async () => {
    const source = await restartOverCommittedCommands({
      partitionId: PARTITION_ID, nodeId: 'n1', tableId: 'users', tableName: 'users',
      systemTableCache: new SystemTableCache(),
      schema: {columns: [{name: 'id', type: 'TEXT', primaryKey: true}]},
    }, [{entryId: 'cutover-barrier', type: 'INSERT',
      sql: 'INSERT INTO users (id) VALUES (?)', params: ['a']}]);
    try {
      const service = source.restarted;
      service.startElection();
      await turnChainValue(service.raft.campaign());
      assert.equal(service.raft.readStatus().role, RAFT_ROLE.LEADER);
      const metadata = JSON.parse(splitRow(SPLIT_ACK_STATUS.CUTOVER_APPLIED)
        .partition_transition_metadata);
      const pin = () => replicateSourceMirrorRetentionCustody(service, metadata, {
        family: 'split', barrierIndex: source.committed[0].index,
      });
      await assert.rejects(pin(), {sourcePinRefusal: SOURCE_PIN_REFUSAL.BUILD});
      await resumeFixtureParticipantAdmission(service);
      const {pinIndex} = await pin();
      const row = splitRow(SPLIT_ACK_STATUS.CUTOVER_APPLIED, {
        [FIELD.SOURCE_CHECKPOINT]: {
          [SPLIT_ACK_CHECKPOINT_FIELD.SNAPSHOT_BARRIER_INDEX]: pinIndex,
          [SPLIT_ACK_CHECKPOINT_FIELD.REPLAY_WATERMARK_INDEX]: pinIndex,
        },
      });
      const {context, workerRuns} = resumeContext(row);
      service.sqlQueryEngine = context.sqlQueryEngine;
      service.systemTableCache.applySystemTableChange(TABLES.TABLES, CDCOperation.INSERT,
        {table_id: 'users', ...row});
      service.runSplitReplicationWorkflow = context.runSplitReplicationWorkflow;
      service.emitSplitSourceAck = context.emitSplitSourceAck;
      const resumed = await service.startOrResumeSplitReplicationFromDurable();
      assert.equal(resumed, true, 'the worker resumes');
      assert.deepEqual(workerRuns, ['split']);
    } finally {
      await source.dispose();
    }
  });

for (const status of [
  MERGE_ACK_STATUS.SOURCE_MIRROR_REMOVED,
  MERGE_ACK_STATUS.DISSOLUTION_FAILED,
]) {
  test(`a merge source whose participant reads ${status} never resumes`,
    async () => {
      const proto = PartitionService.prototype;
      const row = transitionRow(PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE,
        {
          [FIELD.SOURCE_PARTITION_IDS]: [PARTITION_ID, 'users-p2'],
          [FIELD.TARGET_PARTITION_IDS]: ['users-merged'],
          [FIELD.PARTICIPANTS]: {
            [buildMergeSourceParticipantKey(PARTITION_ID)]: {status}},
        });
      const {context, workerRuns, redelivered} = resumeContext(row, {
        normalizeMergeTransitionMetadata:
          proto.normalizeMergeTransitionMetadata,
      });
      const resumed = await proto.startOrResumeMergeReplicationFromDurable
        .call(context);
      assert.equal(resumed, false, 'no worker is resumed');
      assert.equal(context.mergeReplication, null, 'nothing reconstructed');
      assert.deepEqual(workerRuns, [], 'the replication worker never runs');
      assert.deepEqual(redelivered,
        [{status: MERGE_ACK_STATUS.SOURCE_MIRROR_REMOVED, fence: 1}],
        'only mirror-removed is re-delivered, with the record\'s fence');
    });
}
