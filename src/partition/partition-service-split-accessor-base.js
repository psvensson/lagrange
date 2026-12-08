import {PARTICIPANT_ACK_RESULT} from '../workflow/workflow-constants.js';
import {reconcileFailedMirrorCustody} from './partition-mirror-custody-lifecycle.js';
import {PARTITION_SERVICE_SHARED} from './partition-service-shared.js';
import {PartitionServiceCdcStreamBase} from './partition-service-cdc-stream-base.js';
import {
  createPartitionLocalServiceStatusRecord,
  assertPartitionLocalServiceStatusConformance,
  isPartitionLocalServiceStatusRecord,
} from './partition-local-service-status-contract.js';
import {partitionSizeRetryOptions} from './partition-service-write-path-helpers.js';
import {buildReplayCursorCheckpoint} from './partition-mirror-replay-cursor.js';
import {
  assertSplitRoutingDescriptorEpochForService,
  normalizeSplitTransitionMetadataForService,
  reconstructSplitExecutionStateForService,
  resolveSplitDescriptorEpochEvidenceForService,
} from './partition-service-split-replication-state.js';
import {classifyControlPlaneMutationResult} from
  '../control-plane/control-plane-mutation-outcome-classifier.js';
import {readLowerStateField} from '../utils/state-field-read.js';
import {
  measurePartitionLogicalDataSizeBytes,
  notifySplitEvaluationOnSizeGrowth,
} from './partition-service-size-cadence.js';
import {
  SNAPSHOT_BATCH_MAX_BYTES,
  estimateSnapshotRowBytes,
} from './partition-snapshot-backfill-retry.js';

const {
  CONTROL_PLANE_MUTATION_OPERATION, Database, PARTICIPANT_ACK_FIELD,
  PARTITION_SERVICE_DEFAULT, PARTITION_SERVICE_ERROR_MSG, PARTITION_SERVICE_EVENT,
  PARTITION_SERVICE_LITERAL, PARTITION_SERVICE_LOG_MSG, PARTITION_SERVICE_TYPE,
  PARTITION_TRANSITION_METADATA_FIELD, PARTITION_TRANSITION_STATE,
  PRESSURE_WORK_CLASS, RaftRole, SPLIT_ACK_CHECKPOINT_FIELD, SPLIT_ACK_STATUS,
  SPLIT_PARTICIPANT_PREFIX, TABLES, cloneSplitRoutingEntry,
  extractPartitionSplitRoutingKey, replayPartitionSplitEntry,
  resolvePartitionSplitSnapshotBatchRowLimit, resolvePartitionSplitTargetPartitionId,
  routePartitionSplitMirroredWrite, routePartitionSplitSnapshotBatch,
  runRetryableControlPlaneWrite,
} = PARTITION_SERVICE_SHARED;

const CONSENSUS_CORE_OK = 'core-ok';
const CONSENSUS_CORE_OK_UNDERSCORE = 'core_ok';
const CONSENSUS_CORE_REFUSED = 'core-refused';
const CONSENSUS_PORT_UNAVAILABLE = 'consensus-port-unavailable';
const CONSENSUS_STATUS_READ_THREW = 'consensus-status-read-threw';
const CONSENSUS_STATUS_UNAVAILABLE = 'consensus-status-unavailable';

function makeUnavailableConsensusAuthority(outcome, reason, nowMs, role = null, term = 0) {
  return {
    outcome, reason, available: false, hasQuorum: false,
    role, isLeader: false, term, observedAtMs: nowMs,
  };
}

function resolveNowMs(service, options) {
  if (Number.isFinite(options?.nowMs)) return options.nowMs;
  return service.timeSource?.now?.() ?? Date.now();
}

function readRaftStatusSafe(service) {
  if (service.initialized !== true || service.isShutdown === true || !service.raft) {
    return {ok: false, reason: CONSENSUS_PORT_UNAVAILABLE};
  }
  let snapshotRecord = false;
  let readThrew = false;
  try {
    snapshotRecord = service.raft.readStatus();
  } catch (_error) {
    readThrew = true;
  }
  return readThrew ?
    {ok: false, reason: CONSENSUS_STATUS_READ_THREW} :
    {ok: true, status: snapshotRecord};
}

function isConsensusOutcomeOk(status) {
  const outcome = typeof status?.outcome === 'string' ? status.outcome.toLowerCase() : null;
  return outcome === CONSENSUS_CORE_OK || outcome === CONSENSUS_CORE_OK_UNDERSCORE;
}

function makeRefusedAuthorityFromStatus(status, nowMs) {
  const statusOutcome = typeof status?.outcome === 'string' ?
    status.outcome : CONSENSUS_CORE_REFUSED;
  const statusReason = typeof status?.reason === 'string' ?
    status.reason : CONSENSUS_STATUS_UNAVAILABLE;
  const statusRole = readLowerStateField(status?.role);
  const statusTerm = Number.isInteger(status?.term) ? status.term : 0;
  return makeUnavailableConsensusAuthority(
    statusOutcome, statusReason, nowMs, statusRole, statusTerm,
  );
}

function extractConsensusStatusFields(status) {
  const voters = Array.isArray(status?.voters) ? status.voters : [];
  const confKey = typeof status.configurationKey === 'string' &&
    status.configurationKey.length > 0 ? status.configurationKey : null;
  const memGen = Number.isInteger(status.membershipGenerationIndex) ?
    status.membershipGenerationIndex : null;
  const lifeInc = typeof status.lifecycleIncarnation === 'string' ||
    Number.isInteger(status.lifecycleIncarnation) ? status.lifecycleIncarnation : null;
  return {
    role: readLowerStateField(status.role),
    term: Number.isInteger(status.term) ? status.term : 0,
    commitIndex: Number.isInteger(status.commitIndex) ? status.commitIndex : 0,
    appliedIndex: Number.isInteger(status.appliedIndex) ? status.appliedIndex : 0,
    confChangePending: Boolean(status.confChangePending),
    voters, configurationKey: confKey, membershipGenerationIndex: memGen,
    lifecycleIncarnation: lifeInc,
  };
}

function resolveConsensusLeadership(service, fields, statusLeaderId) {
  const isConsensusLeader = fields.role === RaftRole.LEADER &&
    !fields.confChangePending && fields.term > 0 &&
    fields.configurationKey !== null && fields.voters.length > 0;
  const isLeader = isConsensusLeader && service.role === fields.role &&
    service.isLeader === true;
  const leaderId = typeof statusLeaderId === 'string' ?
    statusLeaderId : (isLeader ? service.replicaId : null);
  return {isLeader, leaderId};
}


async function runSplitBackfillPhase(owner, handle, metadata) {
  if (handle.phase !== PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING) return;
  owner.seedSplitReplayCursorFromDurableLog(handle);
  const snapshot = owner.openSplitSnapshotDatabase();
  try {
    await owner.backfillSplitSnapshot(snapshot, metadata);
  } finally {
    snapshot?.close?.();
  }
  handle.phase = PARTITION_TRANSITION_STATE.SPLIT_CATCHUP;
}

async function runSplitCatchupPhase(owner, handle, metadata) {
  if (handle.phase !== PARTITION_TRANSITION_STATE.SPLIT_CATCHUP) return;
  await owner.flushSplitReplicationQueue();
  const settledWatermark = handle.replayWatermarkIndex;

  const cp = buildReplayCursorCheckpoint(
    SPLIT_ACK_CHECKPOINT_FIELD, handle.snapshotBarrierIndex, settledWatermark,
  );
  const ack = await owner.emitSplitSourceAck(metadata, SPLIT_ACK_STATUS.CATCHUP_READY, cp);
  if (ack?.splitCutoverApplied !== true) {
    throw new Error(PARTITION_SERVICE_ERROR_MSG.SPLIT_REPLICATION_STATE_REQUIRED);
  }
  handle.phase = PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE;
}

async function runSplitCutoverPhase(owner, handle, metadata) {
  if (handle.phase !== PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE) return;
  await owner.flushSplitReplicationQueue();
  const settledWatermark = handle.replayWatermarkIndex;
  const cp = buildReplayCursorCheckpoint(
    SPLIT_ACK_CHECKPOINT_FIELD, handle.snapshotBarrierIndex, settledWatermark,
  );
  const cleanupAck = await owner.emitSplitSourceAck(
    metadata, SPLIT_ACK_STATUS.CLEANUP_COMPLETED,
    {[SPLIT_ACK_CHECKPOINT_FIELD.SOURCE_MIRROR_REMOVED]: false, ...cp},
  );
  handle.terminal = cleanupAck?.splitSourceRetired === true;
  const accepted = cleanupAck?.result === PARTICIPANT_ACK_RESULT.ACCEPTED ||
    cleanupAck?.result === PARTICIPANT_ACK_RESULT.DUPLICATE;
  if (!accepted) throw new Error(PARTITION_SERVICE_ERROR_MSG.SPLIT_REPLICATION_STATE_REQUIRED);
  await reconcileFailedMirrorCustody(owner);
}

class PartitionServiceSplitAccessorBase extends PartitionServiceCdcStreamBase {
  getSize() {
    return this.sizeBytes;
  }
  getSplitDataSize() {
    if (this.logicalDataSizeMeasurement === null && this.db) {
      this.splitDataSizeBytes = measurePartitionLogicalDataSizeBytes(this);
    }
    return this.splitDataSizeBytes;
  }
  maybeNotifySplitEvaluationOnLogicalSizeGrowth(splitDataSizeBytes) {
    if (!this.isLeader || !(splitDataSizeBytes > 0)) {
      return;
    }
    const term = this.raft?.readStatus?.()?.term ?? 0;
    const previous = this.notifiedSplitDataSize;
    if (
      previous &&
      previous.term === term &&
      splitDataSizeBytes <= previous.splitDataSizeBytes
    ) {
      return;
    }
    this.notifiedSplitDataSize = {term, splitDataSizeBytes};
    notifySplitEvaluationOnSizeGrowth(this);
  }
  /**
   * Persist leader-owned size_bytes updates into the partitions system table.
   * Deduplicates against the size the last committed write answered for the
   * current leader term, never against the projection.
   * @param {number} sizeBytes - Latest measured size.
   * @return {Promise<void>}
   * @private
   */
  async persistPartitionSize(sizeBytes) {
    if (!this.canPersistPartitionSize()) {
      return;
    }
    const {term} = this.raft.readStatus();
    const kept = this.committedPartitionSize;
    if (kept?.term === term && kept.sizeBytes === sizeBytes) return;
    try {
      const answer = await this.submitPartitionSizeMutation(sizeBytes);
      if (classifyControlPlaneMutationResult(answer).applied) {
        this.recordAppliedPartitionSize(term, sizeBytes, kept);
      }
    } catch (error) {
      this.logger.warn(
        PARTITION_SERVICE_LOG_MSG.SPLIT_REPLICATION_SIZE_PERSIST_FAILED,
        {partitionId: this.partitionId, sizeBytes, error: error.message},
      );
    }
  }
  canPersistPartitionSize() {
    return this.isSystemTable !== true &&
      this.tableName !== TABLES.PARTITIONS &&
      Boolean(this.isLeader) &&
      Boolean(this.systemTableCache) &&
      Boolean(this.cdcIntegrationService) &&
      this.isPartitionsLeaderAvailable();
  }
  recordAppliedPartitionSize(term, sizeBytes) {
    this.committedPartitionSize = {term, sizeBytes};
  }
  /**
   * Submit the retryable size_bytes mutation through the control-plane gateway.
   * @param {number} sizeBytes - Latest measured size.
   * @return {Promise<void>}
   * @private
   */
  async submitPartitionSizeMutation(sizeBytes) {
    const gateway = this.controlPlaneSystemTableGateway;
    const result = await runRetryableControlPlaneWrite(
      (attemptIdentity) =>
        gateway.submitMutation(
          {
            operation: CONTROL_PLANE_MUTATION_OPERATION.UPDATE,
            tableName: TABLES.PARTITIONS,
            whereClause: {partition_id: this.partitionId},
            data: {size_bytes: sizeBytes, updated_at: this.timeSource.now()},
          },
          {
            workClass: PRESSURE_WORK_CLASS.BACKGROUND,
            deliveryPriority: 'background',
            coalescingKey: `partitions:size:${this.partitionId}`,
            ...attemptIdentity,
          },
        ),
      partitionSizeRetryOptions(this.timeSource, {
        logger: this.logger,
        scope: {partitionId: this.partitionId, tableName: TABLES.PARTITIONS},
      }),
    );
    if (result?.success === false) {
      throw new Error(result.error || result.message ||
        PARTITION_SERVICE_LITERAL.SIZE_PERSISTENCE_FAILED);
    }
    return result;
  }
  /**
   * Normalize split transition metadata from table/control-plane payloads.
   * @param {Object|string|null} rawMetadata - Metadata payload.
   * @return {Object|null} Normalized metadata.
   * @private
   */
  normalizeSplitTransitionMetadata(rawMetadata) {
    return normalizeSplitTransitionMetadataForService(this, rawMetadata);
  }
  /**
   * Build descriptor-epoch evidence for split mirror routing when the
   * system-table cache can see the table and target partition rows.
   * @param {Object} metadata - Normalized split transition metadata.
   * @return {Object|null} Descriptor epoch evidence.
   * @private
   */
  resolveSplitDescriptorEpochEvidence(metadata) {
    return resolveSplitDescriptorEpochEvidenceForService(this, metadata);
  }
  /**
   * Assert split routing still matches the descriptor epoch visible in
   * system-table metadata.
   * @param {Object} metadata - Normalized split transition metadata.
   * @return {Object|null} Descriptor epoch decision when evidence exists.
   * @private
   */
  assertSplitRoutingDescriptorEpoch(metadata) {
    return assertSplitRoutingDescriptorEpochForService(this, metadata);
  }
  /**
   * Reconstruct the transient split execution handle from durable workflow state.
   * @param {Object} durableState - Durable workflow state ({phase, metadata}).
   * @return {Object|null} Reconstructed transient execution handle or null.
   */
  reconstructSplitExecutionState(durableState) {
    return reconstructSplitExecutionStateForService(this, durableState);
  }
  /**
   * Run snapshot backfill and queued-delta catch-up for the active split.
   * @return {Promise<void>}
   * @private
   */
  async runSplitReplicationWorkflow() {
    const splitReplication = this.splitReplication;
    const metadata = splitReplication?.metadata || null;
    if (!metadata || !splitReplication.authorized) {
      throw new Error(
        PARTITION_SERVICE_ERROR_MSG.SPLIT_REPLICATION_STATE_REQUIRED,
      );
    }
    this.logger.info(PARTITION_SERVICE_LOG_MSG.SPLIT_REPLICATION_STARTED, {
      partitionId: this.partitionId, targetPartitionIds: metadata.targetPartitionIds,
      targetPartitionVersion: metadata.targetPartitionVersion,
    });

    await runSplitBackfillPhase(this, splitReplication, metadata);
    await runSplitCatchupPhase(this, splitReplication, metadata);
    await runSplitCutoverPhase(this, splitReplication, metadata);
    if (splitReplication.phase === PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE) {
      this.logger.info(PARTITION_SERVICE_LOG_MSG.SPLIT_REPLICATION_COMPLETED, {
        partitionId: this.partitionId, targetPartitionIds: metadata.targetPartitionIds,
        targetPartitionVersion: metadata.targetPartitionVersion,
      });
    }
  }
  /**
   * Emit a typed source-side split acknowledgement to the workflow owner.
   *
   * Builds a canonical PARTICIPANT_ACK_FIELD payload and routes it
   * through ManagedSplitWorkflow.acknowledgeSourceParticipant so the
   * durable workflow coordinator persists participant state.
   *
   * @param {Object} metadata - Normalized split transition metadata.
   * @param {string} ackStatus - SPLIT_ACK_STATUS value.
   * @param {Object} [checkpoint] - Optional checkpoint data.
   * @return {Promise<Object>} Acknowledgement result.
   * @private
   */
  async emitSplitSourceAck(metadata, ackStatus, checkpoint) {
    const splitWorkflow = this.sqlQueryEngine?.managedSplitWorkflow;
    if (
      !splitWorkflow ||
      typeof splitWorkflow.acknowledgeSourceParticipant !== PARTITION_SERVICE_TYPE.FUNCTION ||
      !metadata.workflowId
    ) {
      throw new Error(PARTITION_SERVICE_ERROR_MSG.SPLIT_REPLICATION_STATE_REQUIRED);
    }
    const ack = {
      [PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY]: SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION,
      [PARTICIPANT_ACK_FIELD.STATUS]: ackStatus,
      [PARTICIPANT_ACK_FIELD.ACKNOWLEDGED_AT]: Date.now(),
      [PARTICIPANT_ACK_FIELD.ATTEMPT]: metadata.workflowAttempt ?? 0,
    };
    if (Number.isInteger(metadata.workflowFenceToken)) {
      ack[PARTICIPANT_ACK_FIELD.FENCE_TOKEN] = metadata.workflowFenceToken;
    }
    if (checkpoint) ack[PARTICIPANT_ACK_FIELD.CHECKPOINT] = checkpoint;
    const result = await splitWorkflow.acknowledgeSourceParticipant(
      metadata.workflowId, ack, {metadata, tableId: this.tableId, tableName: this.tableName},
    );
    this.logger.info(PARTITION_SERVICE_LOG_MSG.SPLIT_REPLICATION_ACK_EMITTED, {
      partitionId: this.partitionId,
      workflowId: metadata.workflowId,
      ackStatus,
      result: result?.result,
    });
    return result;
  }
  /**
   * Open a snapshot reader pinned to the current source-partition state.
   * Falls back to the live connection for in-memory test databases.
   * @return {Database|Object} Snapshot database handle.
   * @private
   */
  openSplitSnapshotDatabase() {
    if (!this.dbPath || this.dbPath === PARTITION_SERVICE_DEFAULT.MEMORY_DB_PATH) {
      return {prepare: (...args) => this.db.prepare(...args), close() {}};
    }
    const snapshotDb = new Database(this.dbPath, {readonly: true, fileMustExist: true});
    snapshotDb.exec(PARTITION_SERVICE_LITERAL.BEGIN);
    return snapshotDb;
  }
  /**
   * Yield one event-loop turn during source snapshot backfill so a split does
   * not monopolize unrelated partitions on the same node.
   * @return {Promise<void>}
   * @private
   */
  async yieldSplitBackfillTurn() {
    await new Promise((resolve) => {
      if (typeof setImmediate === 'function') {
        setImmediate(resolve);
        return;
      }
      setTimeout(resolve, 0);
    });
  }
  /**
   * Create a row iterator for split snapshot backfill.
   * Prefer iterate() so large source snapshots are streamed.
   * @param {Database|Object} snapshotDb - Snapshot handle.
   * @param {Object} metadata - Normalized split metadata.
   * @return {Iterable<Object>}
   * @private
   */
  createSplitSnapshotRowIterator(snapshotDb, metadata) {
    const sql = `SELECT * FROM ${this.tableName} ORDER BY ${metadata.primaryKeyColumn}`;
    const statement = snapshotDb.prepare(sql);
    if (statement && typeof statement.iterate === 'function') {
      return statement.iterate();
    }
    if (statement && typeof statement.all === 'function') {
      return statement.all();
    }
    return [];
  }
  /**
   * Copy the source snapshot into child partitions using idempotent upserts.
   * @param {Database|Object} snapshotDb - Snapshot handle.
   * @param {Object} metadata - Normalized split metadata.
   * @return {Promise<void>}
   * @private
   */
  assertSplitBackfillActive(handle) {
    if (this.isShutdown === true ||
        (this.initialized === true && this.role !== RaftRole.LEADER) ||
        (handle && (handle.quiesced === true || handle.terminal === true))) {
      throw new Error(PARTITION_SERVICE_ERROR_MSG.SPLIT_REPLICATION_STATE_REQUIRED);
    }
  }
  async backfillSplitSnapshot(snapshotDb, metadata) {
    const handle = this.splitReplication || null;
    const columns = snapshotDb.prepare(`PRAGMA table_info(${this.tableName})`).all()
      .map((column) => column.name);
    const rows = this.createSplitSnapshotRowIterator(snapshotDb, metadata);
    const batchSize = resolvePartitionSplitSnapshotBatchRowLimit(
      columns, this.splitSnapshotBackfillYieldEveryRows,
    );
    let batch = [];
    let batchBytes = 0;
    let batchSequence = 0;
    for (const row of rows) {
      batch.push(row);
      batchBytes += estimateSnapshotRowBytes(row, columns);
      if (batch.length === batchSize || batchBytes >= SNAPSHOT_BATCH_MAX_BYTES) {
        this.assertSplitBackfillActive(handle);
        await this.applySplitSnapshotBatch(batch, columns, metadata, batchSequence);
        batchSequence += 1;
        batch = [];
        batchBytes = 0;
      }
      if (batch.length === 0 && this.splitSnapshotBackfillYieldEveryRows > 0) {
        await this.yieldSplitBackfillTurn();
      }
    }
    if (batch.length > 0) {
      this.assertSplitBackfillActive(handle);
      await this.applySplitSnapshotBatch(batch, columns, metadata, batchSequence);
    }
  }
  async applySplitSnapshotBatch(rows, columns, metadata, batchSequence = 0) {
    await this.routeSplitSnapshotBatch(rows, columns, metadata, batchSequence);
  }
  async routeSplitSnapshotBatch(rows, columns, metadata, batchSequence = 0) {
    const handle = this.splitReplication || null;
    return routePartitionSplitSnapshotBatch(rows, columns, metadata, {
      queryExecutor: this.sqlQueryEngine?.queryExecutor || null,
      tableName: this.tableName,
      batchSequence,
      assertStillActive: () => this.assertSplitBackfillActive(handle),
      resolveDescriptorEpochEvidence: () =>
        this.resolveSplitDescriptorEpochEvidence(metadata),
    });
  }
  /**
   * Update table metadata so routing flips to the new partition version.
   * @param {Object} metadata - Split metadata.
   * @return {Promise<void>}
   * @private
   */
  async markSplitCutoverActive(metadata) {
    const splitWorkflow = this.sqlQueryEngine?.managedSplitWorkflow;
    if (
      !splitWorkflow ||
      typeof splitWorkflow.advanceSplitPhase !== 'function' ||
      !metadata.workflowId
    ) {
      throw new Error(PARTITION_SERVICE_ERROR_MSG.SPLIT_REPLICATION_STATE_REQUIRED);
    }
    await splitWorkflow.advanceSplitPhase(
      metadata.workflowId,
      PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
      {[PARTITION_TRANSITION_METADATA_FIELD.CUTOVER_APPLIED_AT]: Date.now()},
    );
    this.logger.info(PARTITION_SERVICE_LOG_MSG.SPLIT_REPLICATION_CUTOVER_UPDATED, {
      partitionId: this.partitionId,
      tableId: this.tableId,
      targetPartitionVersion: metadata.targetPartitionVersion,
      targetPartitionIds: metadata.targetPartitionIds,
    });
  }
  /**
   * Clone a write entry before placing it in the split catch-up queue.
   * @param {Object} entry - Applied write entry.
   * @return {Object} Safe queued copy.
   * @private
   */
  cloneSplitEntry(entry) {
    return cloneSplitRoutingEntry(entry);
  }
  /**
   * Replay one queued source write against the correct child partition.
   * @param {Object} entry - Applied source write entry.
   * @param {Object} metadata - Split metadata.
   * @return {Promise<void>}
   * @private
   */
  async replaySplitEntry(entry, metadata) {
    await replayPartitionSplitEntry(entry, metadata, {
      queryExecutor: this.sqlQueryEngine?.queryExecutor || null,
      tableName: this.tableName,
      descriptorEpochEvidence:
        this.resolveSplitDescriptorEpochEvidence(metadata),
    });
  }
  /**
   * Route one mirrored write through the standard partition query path.
   * @param {string} partitionId - Child partition ID.
   * @param {string} sql - SQL statement.
   * @param {Array} params - Statement parameters.
   * @param {Object} [options] - Mirrored write identity/routing options.
   * @return {Promise<void>}
   * @private
   */
  async routeSplitMirroredWrite(partitionId, sql, params, options = {}) {
    return routePartitionSplitMirroredWrite(partitionId, sql, params, {
      queryExecutor: this.sqlQueryEngine?.queryExecutor || null,
      ...options,
    });
  }
  /**
   * Resolve the child partition ID for one partition-key value.
   * @param {*} value - Primary-key value.
   * @param {Object} metadata - Split metadata.
   * @return {string} Target child partition ID.
   * @private
   */
  resolveSplitTargetPartitionId(value, metadata) {
    return resolvePartitionSplitTargetPartitionId(value, metadata);
  }
  /**
   * Extract the partition routing key from an applied write entry.
   * @param {Object} entry - Applied source write entry.
   * @param {string} primaryKeyColumn - Partition key column.
   * @return {*} Routing key.
   * @private
   */
  extractSplitRoutingKey(entry, primaryKeyColumn) {
    return extractPartitionSplitRoutingKey(entry, primaryKeyColumn, {
      tableName: this.tableName,
    });
  }
  /**
   * Get the partition key range.
   * @return {Object} Key range {start, end}.
   */
  getKeyRange() {
    return {...this.keyRange};
  }
  /**
   * Set the partition key range.
   * @param {Object} keyRange - New key range {start, end}.
   */
  setKeyRange(keyRange) {
    this.keyRange = {...keyRange};
    this.emit(PARTITION_SERVICE_EVENT.KEY_RANGE_CHANGED, {
      partitionId: this.partitionId,
      keyRange: this.keyRange,
    });
  }
  /**
   * Check if a key falls within this partition's range.
   * @param {*} key - Key to check.
   * @return {boolean} True if key is in range.
   */
  isKeyInRange(key) {
    const {start, end} = this.keyRange;
    if (start === null && end === null) return true;
    if (start === null) return key < end;
    if (end === null) return key >= start;
    return key >= start && key < end;
  }
  /**
   * Check if this replica is the leader.
   * @return {boolean} True if leader.
   */
  isLeaderReplica() {
    return this.role === RaftRole.LEADER;
  }
  /**
   * Get the current leader ID.
   * @return {string|null} Leader replica ID.
   */
  getLeaderId() {
    return this.leaderId;
  }
  /**
   * Get the current Raft role.
   * @return {string} Current role.
   */
  getRole() {
    return this.role;
  }
  /**
   * Get the current term, as the consensus port's readStatus reports it.
   * @return {number} Current term; 0 while no port is up or its status is
   *   not synchronously readable.
   */
  getCurrentTerm() {
    return this.resolveCurrentTermSafe() ?? 0;
  }
  /**
   * Get the partition state.
   * @return {string} Partition state.
   */
  getState() {
    return this.state;
  }
  /**
   * Read the canonical partition consensus operation authority contract
   * directly from the native consensus port. Never falls back to table rows,
   * diagnostic cache projections, or unverified hand-set replica roles.
   *
   * @param {Object} [options]
   * @param {number} [options.nowMs]
   * @return {Object}
   */
  readPartitionConsensusAuthority(options = {}) {
    const nowMs = resolveNowMs(this, options);
    const read = readRaftStatusSafe(this);
    if (!read.ok) {
      return makeUnavailableConsensusAuthority(CONSENSUS_CORE_REFUSED, read.reason, nowMs);
    }
    const {status} = read;
    if (!isConsensusOutcomeOk(status)) {
      return makeRefusedAuthorityFromStatus(status, nowMs);
    }
    const fields = extractConsensusStatusFields(status);
    const {isLeader, leaderId} = resolveConsensusLeadership(this, fields, status.leaderId);
    return {
      outcome: CONSENSUS_CORE_OK, available: true,
      partitionId: this.partitionId, replicaId: this.replicaId, nodeId: this.nodeId,
      role: fields.role, isLeader, leaderId,
      term: fields.term, commitIndex: fields.commitIndex, appliedIndex: fields.appliedIndex,
      configurationKey: fields.configurationKey,
      membershipGenerationIndex: fields.membershipGenerationIndex,
      lifecycleIncarnation: fields.lifecycleIncarnation,
      voters: fields.voters, voterCount: fields.voters.length,
      confChangePending: fields.confChangePending,
      hasQuorum: isLeader, observedAtMs: nowMs,
    };
  }
  /**
   * Get service status.
   * @return {import('./partition-local-service-status-contract.js').PartitionLocalServiceStatusRecord} Service status.
   */
  getStatus() {
    return createPartitionLocalServiceStatusRecord({
      partitionId: this.partitionId, tableId: this.tableId, tableName: this.tableName,
      replicaId: this.replicaId, nodeId: this.nodeId, role: this.role,
      isLeader: this.isLeader, leaderId: this.leaderId, term: this.getCurrentTerm(),
      state: this.state, keyRange: this.keyRange, sizeBytes: this.sizeBytes,
      replicaCount: this.replicaIds.length, cdcSubscribers: this.cdcSubscribers.size,
      initialized: this.initialized,
    });
  }
  /**
   * Set the system table cache for the rebalancer.
   * Called after cache hydration is complete.
   * @param {Object} systemTableCache - Read-only system table cache.
   */
  setSystemTableCache(systemTableCache) {
    this.systemTableCache = systemTableCache;
    if (this.rebalanceCoordinator) this.rebalanceCoordinator.systemTableCache = systemTableCache;
    this.maybeInitializeRebalancer();
  }
  /**
   * Set the CDC integration service for system table writes.
   * Called after cache hydration is complete.
   * Required for rebalancer to delete service rows after REMOVE_REPLICA.
   * @param {Object} cdcIntegrationService - CDC integration service.
   */
  setCdcIntegrationService(cdcIntegrationService) {
    this.cdcIntegrationService = cdcIntegrationService;
    if (this.rebalanceCoordinator) {
      this.rebalanceCoordinator.cdcIntegrationService = cdcIntegrationService;
    }
    this.maybeInitializeRebalancer();
    this.flushRoleUpdate().catch((error) => {
      this.logger.warn(PARTITION_SERVICE_ERROR_MSG.PERSIST_ROLE_AFTER_CDC_FAILED, {
        partitionId: this.partitionId, replicaId: this.replicaId, error: error.message,
      });
    });
    this.flushLeaderNodeUpdate().catch((error) => {
      this.logger.warn(PARTITION_SERVICE_ERROR_MSG.PERSIST_LEADER_AFTER_CDC_FAILED, {
        partitionId: this.partitionId, replicaId: this.replicaId, error: error.message,
      });
    });
  }
  /**
   * Set table policy service for rebalancing decisions.
   * @param {Object} tablePolicyService - Table policy service instance.
   */
  setTablePolicyService(tablePolicyService) {
    this.tablePolicyService = tablePolicyService;
    if (this.rebalanceCoordinator) {
      this.rebalanceCoordinator.tablePolicyService = tablePolicyService;
    }
    this.maybeInitializeRebalancer();
  }
  /**
   * Set rebalance coordinator for partition rebalancing.
   * Allows partitions to bind to the shared control-plane coordinator.
   * @param {Object} rebalanceCoordinator - Rebalance coordinator.
   */
  setRebalanceCoordinator(rebalanceCoordinator) {
    if (!rebalanceCoordinator) return;
    this.rebindCoordinator(rebalanceCoordinator);
  }
  /**
   * Canonical rebind API for coordinator replacement.
   *
   * This is the single path for updating the coordinator reference,
   * re-running the ledger placement-owner attach, and emitting a
   * diagnostic log. All coordinator replacement MUST route here.
   *
   * Validates: Requirements 7.2, 7.3
   * Design: D8.2, D8.3
   *
   * @param {Object} newCoordinator - The new coordinator instance.
   */
  rebindCoordinator(newCoordinator) {
    const previousCoordinator = this.rebalanceCoordinator;
    const hadPrevious = !!previousCoordinator;
    const isReplacement = hadPrevious && previousCoordinator !== newCoordinator;
    const shouldShutdownPrevious = this.ownsRebalanceCoordinator &&
      isReplacement &&
      typeof previousCoordinator.shutdown === PARTITION_SERVICE_TYPE.FUNCTION;
    this.rebalanceCoordinator = newCoordinator;
    this.ownsRebalanceCoordinator = false;
    this.logger.info(PARTITION_SERVICE_LOG_MSG.COORDINATOR_REBOUND, {
      partitionId: this.partitionId, replicaId: this.replicaId, hadPrevious, isReplacement,
    });
    if (shouldShutdownPrevious) {
      previousCoordinator.shutdown().catch((error) => {
        this.logger.warn(
          PARTITION_SERVICE_ERROR_MSG.REBALANCE_COORDINATOR_SHUTDOWN_FAILED,
          {partitionId: this.partitionId, replicaId: this.replicaId, error: error.message},
        );
      });
    }
    this.maybeInitializeRebalancer();
  }
  /**
   * Set SQL query engine for rebalancer operations.
   * @param {Object} sqlQueryEngine - SQL query engine instance.
   */
  setSqlQueryEngine(sqlQueryEngine) {
    this.sqlQueryEngine = sqlQueryEngine;
    if (this.rebalanceCoordinator) {
      this.rebalanceCoordinator.sqlQueryEngine = sqlQueryEngine;
      const bundle = this.buildRebalancerDependencyBundle();
      if (
        bundle &&
        typeof this.rebalanceCoordinator.syncOwnerDependencies ===
          PARTITION_SERVICE_TYPE.FUNCTION
      ) {
        this.rebalanceCoordinator.syncOwnerDependencies(bundle);
      }
    }
    this.maybeInitializeRebalancer();
  }
}
export {
  PartitionServiceSplitAccessorBase,
  assertPartitionLocalServiceStatusConformance,
  createPartitionLocalServiceStatusRecord,
  isPartitionLocalServiceStatusRecord,
};
