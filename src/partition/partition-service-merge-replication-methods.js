import {reconcileFailedMirrorCustody} from './partition-mirror-custody-lifecycle.js';
import {ERRORS, SQL} from '../constants/index.js';
import {forwardSourceReplicationStart} from './managed-source-replication-start-delivery.js';
import {
  PARTICIPANT_ACK_FIELD,
  PARTICIPANT_ACK_RESULT,
} from '../workflow/workflow-constants.js';
import {
  PARTITION_SPLIT_MIRROR_ORIGIN,
  PARTITION_TRANSITION_STATE,
  WORKFLOW_FAMILY,
} from './partition-constants.js';
import {
  REPLICATION_FAILURE_REASON,
  assertSourceReplicationActive,
  createReplicationError,
} from './partition-replication-error.js';
import {
  assertMergeRoutingDescriptorEpochForService,
  isMergeCutoverActiveForService,
  isMergeTransitionAbortedForService,
  normalizeMergeTransitionMetadataForService,
  resolveLocalTableDescriptorForService,
  resolveMergeDescriptorEpochEvidenceForService,
} from './partition-service-merge-replication-state.js';
import {
  extractSplitMirrorIdentity,
  resolveSplitSnapshotBatchRowLimit,
} from './partition-split-routing.js';
import {
  SNAPSHOT_BATCH_MAX_BYTES,
  SNAPSHOT_FAMILY,
  buildSnapshotBatchEntryId,
  estimateSnapshotRowBytes,
  routeSnapshotBatchWithRetry,
} from './partition-snapshot-backfill-retry.js';
import {PARTITION_RAFT_ROLE} from './partition-constants.js';
import {
  PARTITION_SERVICE_DEFAULT,
  PARTITION_SERVICE_ERROR_MSG,
  PARTITION_SERVICE_LOG_MSG,
  PARTITION_SERVICE_MESSAGE_TYPE,
  PARTITION_SERVICE_SQL_FRAGMENT,
  PARTITION_SERVICE_TYPE,
} from './partition-service-constants.js';
import {
  MERGE_ACK_CHECKPOINT_FIELD,
  MERGE_ACK_STATUS,
  buildMergeSourceParticipantKey,
} from './merge-ack-constants.js';
import {
  buildReplayCursorCheckpoint,
  resolveSnapshotBarrierIndex,
} from './partition-mirror-replay-cursor.js';
import {reportMergeCutoverWaitSpent} from './merge-cutover-wait-report.js';
import {
  beginSourceReplicationActivityForService,
  finishSourceReplicationActivityForService,
} from './partition-service-source-replication-start-methods.js';

const LOCAL_STR_CONSTRUCTOR = 'constructor';
/**
 * Failure acknowledgement per local phase at the moment a merge
 * replication run fails. The owner aborts the merge fail-safe on any of
 * these before cutover.
 * @type {ReadonlyMap<string, string>}
 */
const MERGE_FAILURE_ACK_STATUS_BY_PHASE = Object.freeze(new Map([
  [
    PARTITION_TRANSITION_STATE.MERGE_BACKFILLING,
    MERGE_ACK_STATUS.BACKFILL_FAILED,
  ],
  [
    PARTITION_TRANSITION_STATE.MERGE_CATCHUP,
    MERGE_ACK_STATUS.BACKFILL_FAILED,
  ],
  [
    PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE,
    MERGE_ACK_STATUS.CUTOVER_FAILED,
  ],
]));


function mergeHandleAcceptsAfterWrite(owner, mergeReplication) {
  const metadata = mergeReplication?.metadata;
  return Boolean(metadata) &&
    metadata.sourcePartitionIds.includes(owner.partitionId) &&
    !mergeReplication.quiescing && !mergeReplication.quiesced &&
    mergeReplication.authorized === true;
}

async function runMergeBackfillPhase(owner, handle, metadata) {
  if (handle.phase !== PARTITION_TRANSITION_STATE.MERGE_BACKFILLING) return;
  handle.snapshotBarrierIndex = resolveSnapshotBarrierIndex(owner);
  handle.replayWatermarkIndex = handle.snapshotBarrierIndex;
  const snapshot = owner.openSplitSnapshotDatabase();
  try {
    await snapshot?.materialize?.({
      assertStillActive: () => assertSourceReplicationActive(
        owner, handle, WORKFLOW_FAMILY.MERGE, PARTITION_RAFT_ROLE.LEADER,
      ),
      yieldTurn: () => owner.yieldSplitBackfillTurn(),
    });
    await owner.backfillMergeSnapshot(snapshot, metadata);
  } finally {
    snapshot?.close?.();
  }
  handle.phase = PARTITION_TRANSITION_STATE.MERGE_CATCHUP;
}

async function runMergeCatchupPhase(owner, handle, metadata) {
  if (handle.phase !== PARTITION_TRANSITION_STATE.MERGE_CATCHUP) return;
  await owner.flushMergeReplicationQueue();
  const settledWatermark = handle.replayWatermarkIndex;

  const catchupAck = await owner.emitMergeSourceAck(
    metadata,
    MERGE_ACK_STATUS.CATCHUP_READY,
    buildReplayCursorCheckpoint(
      MERGE_ACK_CHECKPOINT_FIELD,
      handle.snapshotBarrierIndex,
      settledWatermark,
    ),
  );
  if (catchupAck?.mergeCutoverApplied !== true) {
    await owner.waitForMergeCutoverActivation(metadata);
  }
  handle.phase = PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE;
}

async function runMergeCutoverPhase(owner, handle, metadata) {
  if (handle.phase !==
      PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE) return;
  await owner.flushMergeReplicationQueue();
  const settledWatermark = handle.replayWatermarkIndex;
  await owner.emitMergeSourceAck(metadata, MERGE_ACK_STATUS.CUTOVER_APPLIED);
  const mirrorRemoved = await owner.emitMergeSourceAck(
    metadata,
    MERGE_ACK_STATUS.SOURCE_MIRROR_REMOVED,
    {
      [MERGE_ACK_CHECKPOINT_FIELD.SOURCE_MIRROR_REMOVED]: true,
      ...buildReplayCursorCheckpoint(
        MERGE_ACK_CHECKPOINT_FIELD,
        handle.snapshotBarrierIndex,
        settledWatermark,
      ),
    },
  );
  // This source can quiesce while the other source is still draining.
  // Only terminal dissolution can discharge the retained group obligation.
  handle.terminal = mirrorRemoved?.result === PARTICIPANT_ACK_RESULT.ACCEPTED ||
    mirrorRemoved?.result === PARTICIPANT_ACK_RESULT.DUPLICATE;
  if (!handle.terminal) {
    throw createReplicationError(
      WORKFLOW_FAMILY.MERGE,
      REPLICATION_FAILURE_REASON.CLEANUP_ACK_REJECTED,
      {ackResult: mirrorRemoved?.result ?? null},
    );
  }
  await reconcileFailedMirrorCustody(owner);
}

class PartitionServiceMergeReplicationMethods {
  /**
   * Normalize merge transition metadata for this source partition.
   * @param {Object|string|null} rawMetadata
   * @return {Object|null}
   * @private
   */
  normalizeMergeTransitionMetadata(rawMetadata) {
    return normalizeMergeTransitionMetadataForService(this, rawMetadata);
  }

  /**
   * Handle one failed merge replication run: mark the local handle FAILED
   * and emit the matching failure acknowledgement so the workflow owner
   * can abort the merge fail-safe BEFORE any cutover.
   * @param {Object} metadata - Normalized merge transition metadata.
   * @param {Error} error - Run failure.
   * @return {Promise<void>}
   * @private
   */
  async handleMergeReplicationRunFailure(metadata, error,
    mergeReplication = this.mergeReplication) {
    const failureAckStatus = this.resolveMergeFailureAckStatus();
    if (this.mergeReplication === mergeReplication) {
      mergeReplication.failedPhase = mergeReplication.phase;
      mergeReplication.lastError = error.message;
      mergeReplication.phase = PARTITION_TRANSITION_STATE.FAILED;
    }
    this.logger.error(PARTITION_SERVICE_LOG_MSG.MERGE_REPLICATION_FAILED, {
      partitionId: this.partitionId, error: error.message, failureAckStatus,
    });
    try {
      await this.emitMergeSourceAck(metadata, failureAckStatus);
    } catch (ackError) {
      this.logger.error(PARTITION_SERVICE_LOG_MSG.MERGE_REPLICATION_FAILURE_ACK_FAILED, {
        partitionId: this.partitionId, failureAckStatus,
        error: ackError?.message || ackError,
      });
    }
    await reconcileFailedMirrorCustody(this);
  }

  /**
   * Resolve the failure acknowledgement matching the local phase at the
   * moment the run failed.
   * @return {string} MERGE_ACK_STATUS failure value.
   * @private
   */
  resolveMergeFailureAckStatus() {
    return MERGE_FAILURE_ACK_STATUS_BY_PHASE.get(
      this.mergeReplication?.phase,
    ) || MERGE_ACK_STATUS.SNAPSHOT_FAILED;
  }

  /**
   * Forward one merge replication request to the current raft leader.
   * @param {Object} payload - Merge replication request.
   * @param {Object|string} transitionMetadata - Raw transition metadata.
   * @return {Promise<Object>} Leader response or a no-leader error.
   * @private
   */
  forwardStartMergeReplicationToLeader(payload, transitionMetadata) {
    let leaderAddress;
    try {
      leaderAddress = this.resolveLeaderAddress();
    } catch {
      // No live leader at a committed address: the typed retryable no-leader answer.
      return Promise.resolve({
        success: false,
        error: ERRORS.NO_LEADER_AVAILABLE_FOR_WRITE,
        retryable: true,
        deferRetry: true,
      });
    }
    if (this.transport) {
      // A forwarding hop answers with the leader's answer (or its refusal).
      return forwardSourceReplicationStart(this.transport, leaderAddress, {
        type: PARTITION_SERVICE_MESSAGE_TYPE.START_MERGE_REPLICATION,
        partitionId: payload?.partitionId || this.partitionId,
        tableId: payload?.tableId || this.tableId,
        tableName: payload?.tableName || this.tableName,
        transitionMetadata,
      });
    }
    return Promise.resolve({
      success: false,
      error: ERRORS.NO_LEADER_AVAILABLE_FOR_WRITE,
      retryable: true,
      deferRetry: true,
    });
  }

  /**
   * Run snapshot backfill, catch-up, cutover observation, and mirror
   * removal for the active merge on this source partition.
   * @return {Promise<void>}
   * @private
   */
  async runMergeReplicationWorkflow() {
    const mergeReplication = this.mergeReplication;
    const metadata = mergeReplication?.metadata || null;
    if (!metadata) {
      throw createReplicationError(WORKFLOW_FAMILY.MERGE,
        REPLICATION_FAILURE_REASON.TRANSITION_METADATA_MISSING);
    }
    if (!mergeReplication.authorized) {
      throw createReplicationError(WORKFLOW_FAMILY.MERGE,
        REPLICATION_FAILURE_REASON.START_AUTHORIZATION_REFUSED);
    }
    this.logger.info(PARTITION_SERVICE_LOG_MSG.MERGE_REPLICATION_STARTED, {
      partitionId: this.partitionId,
      targetPartitionId: metadata.targetPartitionId,
      targetPartitionVersion: metadata.targetPartitionVersion,
    });

    await runMergeBackfillPhase(this, mergeReplication, metadata);
    await runMergeCatchupPhase(this, mergeReplication, metadata);
    await runMergeCutoverPhase(this, mergeReplication, metadata);
    if (mergeReplication.phase ===
        PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE) {
      this.logger.info(
        PARTITION_SERVICE_LOG_MSG.MERGE_REPLICATION_COMPLETED,
        {
          partitionId: this.partitionId,
          targetPartitionId: metadata.targetPartitionId,
          targetPartitionVersion: metadata.targetPartitionVersion,
        },
      );
    }
  }

  /**
   * Emit a typed source-side merge acknowledgement to the workflow owner.
   * @param {Object} metadata - Normalized merge transition metadata.
   * @param {string} ackStatus - MERGE_ACK_STATUS value.
   * @param {Object} [checkpoint] - Optional checkpoint data.
   * @return {Promise<Object>} Acknowledgement result.
   * @private
   */
  async emitMergeSourceAck(metadata, ackStatus, checkpoint) {
    const mergeWorkflow = this.sqlQueryEngine?.managedMergeWorkflow;
    if (
      !mergeWorkflow ||
      typeof mergeWorkflow.acknowledgeMergeSourceParticipant !==
        PARTITION_SERVICE_TYPE.FUNCTION
    ) {
      throw new Error(
        PARTITION_SERVICE_ERROR_MSG.MERGE_REPLICATION_STATE_REQUIRED,
      );
    }
    const workflowId = metadata.workflowId;
    if (!workflowId) {
      throw new Error(
        PARTITION_SERVICE_ERROR_MSG.MERGE_REPLICATION_STATE_REQUIRED,
      );
    }
    const ack = {
      [PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY]:
        buildMergeSourceParticipantKey(this.partitionId),
      [PARTICIPANT_ACK_FIELD.STATUS]: ackStatus,
      [PARTICIPANT_ACK_FIELD.ACKNOWLEDGED_AT]: Date.now(),
    };
    // Every source ack carries the workflow fence epoch it was started
    // under (mirrors the split source); the owner rejects a superseded
    // epoch as STALE_FENCE.
    if (Number.isInteger(metadata.workflowFenceToken)) {
      ack[PARTICIPANT_ACK_FIELD.FENCE_TOKEN] = metadata.workflowFenceToken;
    }
    // The attempt it was started under (an ack of another attempt is stale).
    ack[PARTICIPANT_ACK_FIELD.ATTEMPT] = metadata.workflowAttempt ?? 0;
    if (checkpoint) {
      ack[PARTICIPANT_ACK_FIELD.CHECKPOINT] = checkpoint;
    }
    const result = await mergeWorkflow.acknowledgeMergeSourceParticipant(
      workflowId,
      ack,
      {metadata, tableId: this.tableId, tableName: this.tableName},
    );
    this.logger.info(PARTITION_SERVICE_LOG_MSG.MERGE_REPLICATION_ACK_EMITTED, {
      partitionId: this.partitionId,
      workflowId,
      ackStatus,
      result: result?.result,
    });
    return result;
  }

  /**
   * Build descriptor-epoch evidence for merge mirror routing.
   * @param {Object} metadata - Normalized merge transition metadata.
   * @return {Object|null} Descriptor epoch evidence.
   * @private
   */
  resolveMergeDescriptorEpochEvidence(metadata) {
    return resolveMergeDescriptorEpochEvidenceForService(this, metadata);
  }

  /**
   * Assert merge routing still matches the descriptor epoch visible in
   * system-table metadata.
   * @param {Object} metadata - Normalized merge transition metadata.
   * @return {Object|null} Descriptor epoch decision when evidence exists.
   * @private
   */
  assertMergeRoutingDescriptorEpoch(metadata) {
    return assertMergeRoutingDescriptorEpochForService(this, metadata);
  }

  /**
   * Copy the source snapshot into the merged target partition using
   * idempotent upserts. All rows of this source's range fan in to the
   * single merged target.
   * @param {Database|Object} snapshotDb - Snapshot handle.
   * @param {Object} metadata - Normalized merge metadata.
   * @return {Promise<void>}
   * @private
   */
  async backfillMergeSnapshot(snapshotDb, metadata) {
    const handle = this.mergeReplication || null;
    const columns = snapshotDb.prepare(`PRAGMA table_info(${this.tableName})`)
      .all().map((column) => column.name);
    const statement = snapshotDb.prepare(
      `SELECT * FROM ${this.tableName} ORDER BY ${metadata.primaryKeyColumn}`,
    );
    const rows =
      statement && typeof statement.iterate === PARTITION_SERVICE_TYPE.FUNCTION ?
        statement.iterate() :
        (statement && typeof statement.all === PARTITION_SERVICE_TYPE.FUNCTION ?
          statement.all() : []);
    const batchSize = resolveSplitSnapshotBatchRowLimit(
      columns, this.splitSnapshotBackfillYieldEveryRows,
    );
    let batch = [];
    let batchBytes = 0;
    let batchSequence = 0;
    for (const row of rows) {
      batch.push(row);
      batchBytes += estimateSnapshotRowBytes(row, columns);
      if (batch.length === batchSize || batchBytes >= SNAPSHOT_BATCH_MAX_BYTES) {
        await this.applyMergeSnapshotBatch(batch, columns, metadata, batchSequence, handle);
        batchSequence += 1;
        batch = [];
        batchBytes = 0;
      }
      if (batch.length === 0 && this.splitSnapshotBackfillYieldEveryRows > 0) {
        await this.yieldSplitBackfillTurn();
      }
    }
    if (batch.length > 0) {
      await this.applyMergeSnapshotBatch(batch, columns, metadata, batchSequence, handle);
    }
  }

  /**
   * Apply one bounded snapshot batch to the merged target partition as a
   * single multi-row INSERT OR REPLACE, asserting the descriptor epoch
   * once per batch (mirrors the split snapshot batch path).
   * @param {Array<Object>} rows - Source rows in primary-key order.
   * @param {Array<string>} columns - Column list.
   * @param {Object} metadata - Merge metadata.
   * @param {number} [batchSequence=0] - Deterministic batch ordinal.
   * @param {Object|null} [handle=null] - Active merge handle.
   * @return {Promise<void>}
   * @private
   */
  async applyMergeSnapshotBatch(
    rows,
    columns,
    metadata,
    batchSequence = 0,
    handle = null,
  ) {
    const activeHandle = handle || this.mergeReplication || null;
    const assertStillActive = () => {
      assertSourceReplicationActive(
        this, activeHandle, WORKFLOW_FAMILY.MERGE, PARTITION_RAFT_ROLE.LEADER,
      );
    };
    const joinedColumns = columns.join(
      PARTITION_SERVICE_SQL_FRAGMENT.COMMA_SPACE,
    );
    const placeholders = columns
      .map(() => PARTITION_SERVICE_SQL_FRAGMENT.QUESTION_MARK)
      .join(PARTITION_SERVICE_SQL_FRAGMENT.COMMA_SPACE);
    const values = rows
      .map(() => `(${placeholders})`)
      .join(PARTITION_SERVICE_SQL_FRAGMENT.COMMA_SPACE);
    const sql =
      `${SQL.INSERT_OR_REPLACE_INTO} ${this.tableName} (${joinedColumns}) ` +
      `${SQL.VALUES} ${values}`;
    const params = rows.flatMap(
      (row) => columns.map((column) => row[column]),
    );
    const entryId = buildSnapshotBatchEntryId({
      family: SNAPSHOT_FAMILY.MERGE,
      metadata,
      sourcePartitionId: this.partitionId,
      targetPartitionId: metadata.targetPartitionId,
      batchSequence,
      offset: 0,
      sql,
      params,
    });
    await routeSnapshotBatchWithRetry(
      () => this.routeMergeMirroredWrite(metadata, sql, params, {
        entryId,
        splitMirrorOrigin: PARTITION_SPLIT_MIRROR_ORIGIN.SNAPSHOT,
        snapshotTargetPartitionVersion: metadata.targetPartitionVersion,
      }),
      {
        carriesEntryId: Boolean(entryId),
        timeSource: this.timeSource,
        assertStillActive,
        assertDescriptorEpoch: () => this.assertMergeRoutingDescriptorEpoch(metadata),
      },
    );
  }

  /**
   * Route one mirrored merge write to the merged target partition.
   * @param {Object} metadata - Merge metadata.
   * @param {string} sql - SQL statement.
   * @param {Array} params - Statement parameters.
   * @param {Object} [options] - Mirrored write identity/routing options.
   * @return {Promise<void>}
   * @private
   */
  async routeMergeMirroredWrite(metadata, sql, params, options = {}) {
    return this.routeSplitMirroredWrite(
      metadata.targetPartitionId,
      sql,
      params,
      options,
    );
  }

  /**
   * Enqueue one merge delta under the queue bound: the durable replay
   * source is the Raft log, so the in-memory array only holds
   * post-snapshot live writes; at capacity the write path applies
   * backpressure.
   * @param {Object} mergeReplication - Active merge replication handle.
   * @param {Object} entry - Applied source write entry.
   * @return {void}
   * @private
   */
  enqueueMergeDeltaBounded(mergeReplication, entry) {
    if (mergeReplication.pendingEntries.length >=
        PARTITION_SERVICE_DEFAULT.MIRROR_DELTA_QUEUE_CAPACITY) {
      throw new Error(
        PARTITION_SERVICE_ERROR_MSG.MIRROR_DELTA_QUEUE_AT_CAPACITY,
      );
    }
    mergeReplication.pendingEntries.push(this.cloneSplitEntry(entry));
  }

  /**
   * Handle source-partition writes while a merge is in progress.
   * Backfilling/catch-up queues ordered deltas; cutover-active mirrors
   * immediately. Mirror-origin-tagged entries are skipped to prevent loops.
   * @param {Object} entry - Applied source write entry.
   * @return {Promise<void>}
   * @private
   */
  async handleMergeReplicationAfterWrite(entry) {
    const mergeReplication = this.mergeReplication;
    if (!mergeHandleAcceptsAfterWrite(this, mergeReplication)) {
      return;
    }
    const activity = beginSourceReplicationActivityForService(
      this, mergeReplication);
    if (!activity) return;
    try {
      if (entry.splitMirrorOrigin) {
        return;
      }
      if (
        mergeReplication.phase ===
          PARTITION_TRANSITION_STATE.MERGE_BACKFILLING ||
        mergeReplication.phase === PARTITION_TRANSITION_STATE.MERGE_CATCHUP
      ) {
        this.enqueueMergeDeltaBounded(mergeReplication, entry);
        return;
      }
      if (mergeReplication.phase === PARTITION_TRANSITION_STATE.FAILED) {
        // Fail closed, loudly: an acknowledged write is never silently
        // dropped from mirroring after a run failure — it is retained in the
        // queue for the aborted-merge diagnosis trail.
        this.enqueueMergeDeltaBounded(mergeReplication, entry);
        this.logger.warn(
          PARTITION_SERVICE_LOG_MSG
            .MERGE_REPLICATION_WRITE_RETAINED_AFTER_FAILURE,
          {
            partitionId: this.partitionId,
            pendingEntries: mergeReplication.pendingEntries.length,
            lastError: mergeReplication.lastError,
          },
        );
        return;
      }
      if (
        mergeReplication.phase !==
          PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE
      ) {
        return;
      }
      await this.mirrorCutoverActiveMergeWrite(entry, mergeReplication);
    } finally {
      finishSourceReplicationActivityForService(
        this, mergeReplication, activity);
    }
  }

  /**
   * Mirror one live write while the cutover is active. While older queued
   * entries remain undelivered (or a flush is draining), the new write
   * routes through the queue so source order is preserved; direct replay
   * happens only on an empty, idle queue.
   * @param {Object} entry - Applied source write entry.
   * @param {Object} mergeReplication - Active merge replication handle.
   * @return {Promise<void>}
   * @private
   */
  async mirrorCutoverActiveMergeWrite(entry, mergeReplication) {
    if (mergeReplication.pendingEntries.length > 0 ||
        mergeReplication.flushPromise !== null) {
      this.enqueueMergeDeltaBounded(mergeReplication, entry);
      await this.drainMergeReplicationQueueQuietly(mergeReplication);
      return;
    }
    try {
      await this.replayMergeEntry(entry, mergeReplication.metadata);
    } catch (error) {
      this.enqueueMergeDeltaBounded(mergeReplication, entry);
      mergeReplication.lastError = error.message;
      this.logger.warn(
        PARTITION_SERVICE_LOG_MSG.MERGE_REPLICATION_MIRROR_FAILED,
        {partitionId: this.partitionId, error: error.message},
      );
      await this.drainMergeReplicationQueueQuietly(mergeReplication);
    }
  }

  /**
   * Drain the merge queue, recording (not throwing) delivery failures so
   * the write ack path is never poisoned by a transient mirror error.
   * @param {Object} mergeReplication - Active merge replication handle.
   * @return {Promise<void>}
   * @private
   */
  async drainMergeReplicationQueueQuietly(mergeReplication) {
    try {
      await this.flushMergeReplicationQueue();
    } catch (flushError) {
      mergeReplication.lastError = flushError.message;
      this.logger.warn(
        PARTITION_SERVICE_LOG_MSG.MERGE_REPLICATION_MIRROR_FAILED,
        {partitionId: this.partitionId, error: flushError.message},
      );
    }
  }

  /**
   * Flush queued post-snapshot merge deltas in source order. The
   * in-flight flush is exposed as a joinable promise so concurrent
   * callers await the SAME drain instead of returning while entries
   * remain queued.
   * @return {Promise<void>}
   * @private
   */
  flushMergeReplicationQueue() {
    const mergeReplication = this.mergeReplication;
    if (!mergeReplication) {
      return Promise.resolve();
    }
    if (mergeReplication.flushPromise !== null) {
      return mergeReplication.flushPromise;
    }
    const flushPromise = this.drainMergeReplicationQueue(mergeReplication)
      .finally(() => {
        if (mergeReplication.flushPromise === flushPromise) {
          mergeReplication.flushPromise = null;
        }
      });
    mergeReplication.flushPromise = flushPromise;
    return flushPromise;
  }

  /**
   * Drain queued merge entries in source order, re-queueing the head
   * entry on failure so ordering is preserved for the next flush.
   * @param {Object} mergeReplication - Active merge replication handle.
   * @return {Promise<void>}
   * @private
   */
  async drainMergeReplicationQueue(mergeReplication) {
    while (mergeReplication.pendingEntries.length > 0) {
      const entry = mergeReplication.pendingEntries.shift();
      try {
        await this.replayMergeEntry(entry, mergeReplication.metadata);
      } catch (error) {
        mergeReplication.pendingEntries.unshift(entry);
        throw error;
      }
      // Advance the durable replay watermark behind each delivered
      // delta (mirrors the split drain).
      if (Number.isSafeInteger(entry.logIndex) && entry.logIndex > 0) {
        mergeReplication.replayWatermarkIndex = Math.max(
          Number(mergeReplication.replayWatermarkIndex) || 0,
          entry.logIndex,
        );
      }
    }
  }

  /**
   * Replay one queued source write against the merged target partition.
   * Merge fan-in needs no key routing: every source write goes to the
   * single merged target.
   * @param {Object} entry - Applied source write entry.
   * @param {Object} metadata - Merge metadata.
   * @return {Promise<void>}
   * @private
   */
  async replayMergeEntry(entry, metadata) {
    this.assertMergeRoutingDescriptorEpoch(metadata);
    await this.routeMergeMirroredWrite(
      metadata,
      entry.sql,
      entry.params || [],
      extractSplitMirrorIdentity(entry),
    );
  }

  /**
   * Wait for the workflow owner's durable merge cutover to become visible
   * in the local system-table cache. Owner decides; this source observes.
   * @param {Object} metadata - Merge metadata.
   * @return {Promise<void>}
   * @private
   */
  async waitForMergeCutoverActivation(metadata) {
    const intervalMs = PARTITION_SERVICE_DEFAULT.MERGE_CUTOVER_WAIT_INTERVAL_MS;
    const timeoutMs = PARTITION_SERVICE_DEFAULT.MERGE_CUTOVER_WAIT_TIMEOUT_MS;
    const startedAtMs = Date.now();
    const deadline = startedAtMs + timeoutMs;
    let polls = 0;
    while (Date.now() < deadline) {
      polls += 1;
      if (this.isShutdown) {
        throw new Error(
          PARTITION_SERVICE_ERROR_MSG.MERGE_CUTOVER_WAIT_TIMEOUT,
        );
      }
      if (this.isMergeCutoverActive(metadata)) {
        this.logger.info(
          PARTITION_SERVICE_LOG_MSG.MERGE_REPLICATION_CUTOVER_OBSERVED,
          {
            partitionId: this.partitionId,
            targetPartitionVersion: metadata.targetPartitionVersion,
          },
        );
        return;
      }
      if (this.mergeReplication?.terminal === true || this.isMergeTransitionAborted()) {
        // The owner aborted the merge fail-safe (peer source failure):
        // stop waiting immediately instead of polling to timeout.
        throw new Error(
          PARTITION_SERVICE_ERROR_MSG.MERGE_CUTOVER_WAIT_ABORTED,
        );
      }
      // Awaited sleep: intentionally NOT unref'd — an unref'd awaited
      // timer lets the event loop drain mid-wait. Shutdown-awareness is
      // handled by the isShutdown check at the top of each iteration.
      await new Promise((resolve) => {
        setTimeout(resolve, intervalMs);
      });
    }
    reportMergeCutoverWaitSpent(this, metadata, {startedAtMs, polls});
    throw new Error(PARTITION_SERVICE_ERROR_MSG.MERGE_CUTOVER_WAIT_TIMEOUT);
  }

  /**
   * Resolve whether the durable transition observed locally is an
   * aborted (FAILED) merge.
   * @return {boolean}
   * @private
   */
  isMergeTransitionAborted() {
    return isMergeTransitionAbortedForService(this);
  }

  /**
   * Resolve the local system-table cache's tables row for this
   * partition's table.
   * @return {Object|null}
   * @private
   */
  resolveLocalTableDescriptor() {
    return resolveLocalTableDescriptorForService(this);
  }

  /**
   * Resolve whether the durable merge cutover is visible locally.
   * @param {Object} metadata - Merge metadata.
   * @return {boolean}
   * @private
   */
  isMergeCutoverActive(metadata) {
    return isMergeCutoverActiveForService(this, metadata);
  }
}

function createPartitionServiceMergeReplicationMethods() {
  const methods = {};
  const prototypeNames = Object.getOwnPropertyNames(
    PartitionServiceMergeReplicationMethods.prototype,
  );
  for (const name of prototypeNames) {
    if (name !== LOCAL_STR_CONSTRUCTOR) {
      methods[name] =
        PartitionServiceMergeReplicationMethods.prototype[name];
    }
  }
  return methods;
}

export {
  createPartitionServiceMergeReplicationMethods,
};
