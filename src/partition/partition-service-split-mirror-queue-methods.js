import {authoritativeRecordOf} from './managed-workflow-record-store.js';
import {parseTablePartitionTransition} from './partition-transition-row.js';
import {
  PRIOR_BACKFILL_CUSTODY_ACTION,
  isStoppedSplitWorker,
  reconcileFailedMirrorCustody,
  resolvePriorBackfillCustodyDisposition,
} from './partition-mirror-custody-lifecycle.js';
import {WORKFLOW_FAMILY} from './partition-constants.js';
import {PARTICIPANT_ACK_RESULT} from '../workflow/workflow-constants.js';
import {PARTITION_SERVICE_SHARED} from './partition-service-shared.js';
import {
  GROUP_RETIREMENT_KIND,
  retiringSourceStatus,
} from './group-retirement-evidence.js';
import {SPLIT_ACK_STATUS, SPLIT_PARTICIPANT_PREFIX} from './split-ack-constants.js';
import {
  findDurableMirrorTransitionForService,
  certifiedSnapshotWatermarkIn,
} from './partition-mirror-replay-cursor.js';
import {
  acceptsSourceWork,
  beginSourceReplicationActivityForService,
  finishSourceReplicationActivityForService,
  startSplitReplicationHandleForService,
} from './partition-service-source-replication-start-methods.js';

function withRetiringSourceStatus(normalized, source) {
  return normalized && source.retiring ?
    {...normalized, retiringSourceStatus: source.participantStatus} :
    normalized;
}

const {
  PARTITION_SERVICE_DEFAULT,
  PARTITION_SERVICE_ERROR_MSG,
  PARTITION_SERVICE_LOG_MSG,
  PARTITION_TRANSITION_STATE,
  RaftRole,
  PARTITION_SPLIT_MIRROR_ORIGIN,
} = PARTITION_SERVICE_SHARED;

function isStoppedSplitSuperseded(service, previous, row, transition) {
  return service.isShutdown || service.role !== RaftRole.LEADER ||
      service.splitReplication !== previous || service.mergeReplication ||
      row?.table_id !== service.tableId || !transition;
}

function isSameSplitContinuation(service, previousMetadata, metadata) {
  return Number.isInteger(previousMetadata?.workflowFenceToken) &&
    Number.isInteger(metadata?.workflowFenceToken) &&
    metadata.workflowFenceToken >= previousMetadata.workflowFenceToken &&
    service.isSameSplitReplication(
      {...previousMetadata, workflowFenceToken: metadata.workflowFenceToken},
      metadata,
    );
}

function hasStoppedSplitLostCustody(service, previous, raw, metadata) {
  return !isSameSplitContinuation(service, previous.metadata, metadata) ||
      raw.mirrorExecutionEnded || !raw.mirrorCustodyGrants?.some((grant) =>
    grant.partitionId === service.partitionId &&
    grant.fence <= metadata.workflowFenceToken &&
    grant.acquired && !grant.release);
}

// The participant checkpoint can land before the phase advance. In either
// case replay starts at the committed cursor, including writes made while stopped.
function isStoppedSplitCheckpointUnresumable(raw, metadata) {
  const participant = raw.participants?.[SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION];
  return participant?.fenceToken !== metadata.workflowFenceToken ||
      (participant.status !== SPLIT_ACK_STATUS.CATCHUP_READY &&
       participant.status !== SPLIT_ACK_STATUS.CUTOVER_APPLIED) ||
      !Number.isSafeInteger(metadata.snapshotBarrierIndex) ||
      !Number.isSafeInteger(metadata.replayWatermarkIndex);
}

function isStoppedPreCatchupFailure(previous, transition, raw, metadata) {
  if (
    (previous.failedPhase !== PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING &&
      previous.failedPhase !== PARTITION_TRANSITION_STATE.SPLIT_CATCHUP) ||
    transition.state !== PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING
  ) {
    return false;
  }
  const participant = raw.participants?.[SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION];
  return participant?.fenceToken === metadata.workflowFenceToken && (
    participant.status === SPLIT_ACK_STATUS.SNAPSHOT_STARTED ||
    participant.status === SPLIT_ACK_STATUS.BACKFILL_PROGRESS
  );
}

// Never re-run snapshot backfill in-place into partially populated children:
// concurrent DELETEs between the first snapshot barrier and a second snapshot
// would be resurrected as ghost rows. Emit BACKFILL_FAILED so ManagedSplitWorkflow
// aborts fail-safe, tears down dirty children, releases custody, and retries cleanly.
async function abortStoppedPreCatchupSplit(service, previous, metadata) {
  const ack = await service.emitSplitSourceAck(
    metadata,
    SPLIT_ACK_STATUS.BACKFILL_FAILED,
  );
  if (ack?.result === PARTICIPANT_ACK_RESULT.ACCEPTED ||
      ack?.result === PARTICIPANT_ACK_RESULT.DUPLICATE) {
    previous.backfillFailureEmitted = true;
  }
  return false;
}

async function resolveResumedSplitTransition(service, transition) {
  const disposition = await resolvePriorBackfillCustodyDisposition(service, {
    family: WORKFLOW_FAMILY.SPLIT,
    metadata: transition.metadata,
    phase: transition.state,
  });
  switch (disposition.action) {
  case PRIOR_BACKFILL_CUSTODY_ACTION.PROCEED_BACKFILL:
    return {proceed: true, phase: transition.state, metadata: transition.metadata};
  case PRIOR_BACKFILL_CUSTODY_ACTION.RESUME_FROM_AUTHORITATIVE:
    return {proceed: true, phase: disposition.phase, metadata: disposition.metadata};
  case PRIOR_BACKFILL_CUSTODY_ACTION.ABORT_BACKFILL:
    await service.emitSplitSourceAck(
      disposition.metadata, SPLIT_ACK_STATUS.BACKFILL_FAILED);
    await reconcileFailedMirrorCustody(service);
    return {proceed: false};
  case PRIOR_BACKFILL_CUSTODY_ACTION.DEFER:
    return {proceed: false};
  default:
    await reconcileFailedMirrorCustody(service);
    return {proceed: false};
  }
}

async function handleRetiringSplitSourceTransition(service, transition) {
  if (!transition.metadata.retiringSourceStatus) return false;
  if (transition.metadata.retiringSourceStatus !== SPLIT_ACK_STATUS.SOURCE_DISSOLVED) {
    await service.emitSplitSourceAck(
      transition.metadata, SPLIT_ACK_STATUS.CLEANUP_COMPLETED);
  }
  return true;
}

async function resumeStoppedSplit(service, previous) {
  const owner = service.sqlQueryEngine.managedSplitWorkflow;
  const row = await authoritativeRecordOf(owner, service.tableId);
  const transition = parseTablePartitionTransition(row);
  if (isStoppedSplitSuperseded(service, previous, row, transition)) return false;
  const raw = transition.metadata;
  const metadata = service.normalizeSplitTransitionMetadata(raw);
  if (hasStoppedSplitLostCustody(service, previous, raw, metadata)) return false;
  if (isStoppedPreCatchupFailure(previous, transition, raw, metadata)) {
    return abortStoppedPreCatchupSplit(service, previous, metadata);
  }
  if (isStoppedSplitCheckpointUnresumable(raw, metadata)) return false;
  const phase = transition.state === PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING ?
    PARTITION_TRANSITION_STATE.SPLIT_CATCHUP : transition.state;
  if (phase !== PARTITION_TRANSITION_STATE.SPLIT_CATCHUP &&
      phase !== PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE) return false;
  const handle = service.reconstructSplitExecutionState({phase, metadata});
  if (!handle) return false;
  handle.predecessors = {split: previous};
  await startSplitReplicationHandleForService(service, handle);
  return (await service.waitForSplitReplicationStart(handle, true)).success === true;
}

function canStartDurableSplitResume(service) {
  return !service.isShutdown && service.role === RaftRole.LEADER &&
    !service.mergeReplication && !service.splitReplication;
}

async function resumeSplitReplicationFromDurable(service) {
  const transition = findDurableMirrorTransitionForService(service, {
    activeStates: [
      PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING,
      PARTITION_TRANSITION_STATE.SPLIT_CATCHUP,
      PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
    ],
    matchesSource: (metadata) =>
      metadata.sourcePartitionId === service.partitionId,
    normalizeMetadata: (rawMetadata) => withRetiringSourceStatus(
      service.normalizeSplitTransitionMetadata(rawMetadata),
      retiringSourceStatus(GROUP_RETIREMENT_KIND.SPLIT_SOURCE, rawMetadata,
        service.partitionId)),
  });
  if (!transition) {
    return false;
  }
  // A source that already finished mirroring is ending with its group
  // (group-retirement-evidence.js): nothing of it resumes. Its leader only
  // re-delivers the finished acknowledgement, so the workflow owner of
  // this node resumes an unfinished dissolution from the durable record
  // (the DISSOLUTION_FAILED -> CLEANUP_COMPLETED edge, or a duplicate
  // CLEANUP_COMPLETED after an owner restart mid-dissolution).
  if (await handleRetiringSplitSourceTransition(service, transition)) {
    return false;
  }
  if (!canStartDurableSplitResume(service)) {
    return false;
  }
  const resolved = await resolveResumedSplitTransition(service, transition);
  if (!resolved.proceed || !canStartDurableSplitResume(service)) {
    return false;
  }
  const reconstructed = service.reconstructSplitExecutionState({
    phase: resolved.phase,
    metadata: resolved.metadata,
  });
  if (!reconstructed) {
    return false;
  }
  const response = await startSplitReplicationHandleForService(
    service, reconstructed);
  return response.success === true;
}

const LOCAL_STR_CONSTRUCTOR = 'constructor';

/**
 * Split mirror queue/flush methods for PartitionService.
 *
 * Owner boundary: the source partition leader owns the ordered delta
 * queue behind an in-flight split; these methods decide when a live
 * write mirrors directly versus queues behind undelivered entries, and
 * expose the in-flight drain as a joinable promise so concurrent
 * flushers await the SAME drain instead of returning early.
 */
class PartitionServiceSplitMirrorQueueMethods {
  async handleSplitReplicationAfterWrite(entry) {
    const handle = this.splitReplication;
    if (!handle?.metadata ||
        this.partitionId !== handle.metadata.sourcePartitionId ||
        handle.quiescing || handle.quiesced || handle.authorized !== true) {
      return;
    }
    const activity = beginSourceReplicationActivityForService(this, handle);
    if (!activity) return;
    try {
      if (entry.splitMirrorOrigin === PARTITION_SPLIT_MIRROR_ORIGIN.TARGET) {
        return;
      }
      if (handle.phase === PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING ||
          handle.phase === PARTITION_TRANSITION_STATE.SPLIT_CATCHUP) {
        this.enqueueSplitDeltaBounded(handle, entry);
      } else if (handle.phase ===
          PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE) {
        await this.mirrorCutoverActiveSplitWrite(entry, handle);
      }
    } finally {
      finishSourceReplicationActivityForService(this, handle, activity);
    }
  }

  /**
   * Seed the durable replay cursor on an active split handle from the
   * source partition's Raft log: every entry up to and including the
   * barrier index is covered by the snapshot backfill, so the replay
   * watermark starts there and a restarted source replays from the
   * durable log.
   * @param {Object} splitReplication - Active split replication handle.
   * @return {void}
   * @private
   */
  seedSplitReplayCursorFromDurableLog(splitReplication, snapshot) {
    splitReplication.snapshotBarrierIndex =
      certifiedSnapshotWatermarkIn(snapshot, this.partitionId, splitReplication.metadata,
        WORKFLOW_FAMILY.SPLIT);
    splitReplication.replayWatermarkIndex =
      splitReplication.snapshotBarrierIndex;
  }

  /**
   * Enqueue one split delta under the queue bound: the durable replay
   * source is the Raft log, so the in-memory array only holds
   * post-snapshot live writes; at capacity the write path applies
   * backpressure.
   * @param {Object} splitReplication - Active split replication handle.
   * @param {Object} entry - Applied source write entry.
   * @return {void}
   * @private
   */
  enqueueSplitDeltaBounded(splitReplication, entry) {
    if (splitReplication.pendingEntries.length >=
        PARTITION_SERVICE_DEFAULT.MIRROR_DELTA_QUEUE_CAPACITY) {
      throw new Error(
        PARTITION_SERVICE_ERROR_MSG.MIRROR_DELTA_QUEUE_AT_CAPACITY,
      );
    }
    splitReplication.pendingEntries.push(this.cloneSplitEntry(entry));
  }

  /**
   * Resume any durable split/merge mirror replication workers this
   * source partition owns after a restart or leader transition. Each
   * resumer is a no-op unless the durable transition row names this
   * partition as the source of an in-flight transition and no worker is
   * already live; failures are logged, never thrown into the leader
   * activation path.
   * @return {void}
   * @private
   */
  resumeDurableMirrorReplicationWorkers() {
    const resumers = [
      () => reconcileFailedMirrorCustody(this),
      this.startOrResumeSplitReplicationFromDurable,
      this.startOrResumeMergeReplicationFromDurable,
    ];
    for (const resume of resumers) {
      if (typeof resume !== 'function') {
        continue;
      }
      Promise.resolve()
        .then(() => resume.call(this))
        .catch((error) => {
          this.logger.warn(
            PARTITION_SERVICE_LOG_MSG.MIRROR_REPLICATION_RESUME_FAILED,
            {partitionId: this.partitionId, error: error.message},
          );
        });
    }
  }

  /**
   * Start-or-resume the split replication worker after a source restart
   * or leader transition: when the durable transition row names this
   * partition as the source of an in-flight split, reconstruct the
   * execution state (catch-up deltas replay from the durable Raft log
   * behind the persisted watermark) and re-run the worker.
   * Reconstruction WITHOUT resumption is not recovery.
   * @return {Promise<boolean>} True when a worker is running.
   * @private
   */
  startOrResumeSplitReplicationFromDurable() {
    if (this.isShutdown || this.role !== RaftRole.LEADER || this.mergeReplication) {
      return Promise.resolve(false);
    }
    const previous = this.splitReplication;
    if (previous) {
      if (isStoppedSplitWorker(previous)) {
        previous.resumePromise ??= resumeStoppedSplit(this, previous)
          .finally(() => {
            previous.resumePromise = null;
          });
        return previous.resumePromise;
      }
      if (!acceptsSourceWork(previous)) return Promise.resolve(false);
      return this.waitForSplitReplicationStart(previous, true)
        .then((response) => response.success === true);
    }
    if (this.pendingSplitReplicationResumePromise) {
      return this.pendingSplitReplicationResumePromise;
    }
    const resumePromise = resumeSplitReplicationFromDurable(this)
      .finally(() => {
        if (this.pendingSplitReplicationResumePromise === resumePromise) {
          this.pendingSplitReplicationResumePromise = null;
        }
      });
    this.pendingSplitReplicationResumePromise = resumePromise;
    return resumePromise;
  }

  /**
   * Mirror one live write while the cutover is active. While older queued
   * entries remain undelivered (or a flush is draining), the new write
   * routes through the queue so source order is preserved; direct replay
   * happens only on an empty, idle queue (same guard as merge).
   * @param {Object} entry - Applied source write entry.
   * @param {Object} splitReplication - Active split replication handle.
   * @return {Promise<void>}
   * @private
   */
  async mirrorCutoverActiveSplitWrite(entry, splitReplication) {
    if (splitReplication.pendingEntries.length > 0 ||
        splitReplication.flushPromise !== null) {
      splitReplication.pendingEntries.push(this.cloneSplitEntry(entry));
      await this.drainSplitReplicationQueueQuietly(splitReplication);
      return;
    }
    try {
      await this.replaySplitEntry(entry, splitReplication.metadata);
      if (Number.isSafeInteger(entry.logIndex) && entry.logIndex > 0) {
        splitReplication.replayWatermarkIndex = Math.max(
          Number(splitReplication.replayWatermarkIndex) || 0,
          entry.logIndex,
        );
      }
    } catch (error) {
      splitReplication.pendingEntries.push(this.cloneSplitEntry(entry));
      splitReplication.lastError = error.message;
      this.logger.warn(
        PARTITION_SERVICE_LOG_MSG.SPLIT_REPLICATION_MIRROR_FAILED,
        {partitionId: this.partitionId, error: error.message},
      );
      await this.drainSplitReplicationQueueQuietly(splitReplication);
    }
  }
  /**
   * Drain the split queue, recording (not throwing) delivery failures so
   * the write ack path is never poisoned by a transient mirror error.
   * @param {Object} splitReplication - Active split replication handle.
   * @return {Promise<void>}
   * @private
   */
  async drainSplitReplicationQueueQuietly(splitReplication) {
    try {
      await this.flushSplitReplicationQueue();
    } catch (flushError) {
      splitReplication.lastError = flushError.message;
      this.logger.warn(
        PARTITION_SERVICE_LOG_MSG.SPLIT_REPLICATION_MIRROR_FAILED,
        {partitionId: this.partitionId, error: flushError.message},
      );
    }
  }
  /**
   * Flush queued post-snapshot deltas in source order. The in-flight
   * flush is exposed as a joinable promise so concurrent callers await
   * the SAME drain instead of returning while entries remain queued.
   * @return {Promise<void>}
   * @private
   */
  flushSplitReplicationQueue() {
    const splitReplication = this.splitReplication;
    if (!splitReplication) {
      return Promise.resolve();
    }
    if (splitReplication.flushPromise !== null) {
      return splitReplication.flushPromise;
    }
    const flushPromise = this.drainSplitReplicationQueue(splitReplication)
      .finally(() => {
        if (splitReplication.flushPromise === flushPromise) {
          splitReplication.flushPromise = null;
        }
      });
    splitReplication.flushPromise = flushPromise;
    return flushPromise;
  }
  /**
   * Drain queued entries in source order, re-queueing the head entry on
   * failure so ordering is preserved for the next flush attempt.
   * @param {Object} splitReplication - Active split replication handle.
   * @return {Promise<void>}
   * @private
   */
  async drainSplitReplicationQueue(splitReplication) {
    while (splitReplication.pendingEntries.length > 0) {
      const entry = splitReplication.pendingEntries.shift();
      try {
        await this.replaySplitEntry(entry, splitReplication.metadata);
      } catch (error) {
        splitReplication.pendingEntries.unshift(entry);
        throw error;
      }
      // Advance the durable replay watermark behind each delivered
      // delta; the next cursor checkpoint persists it so a restarted
      // source resumes from the Raft log instead of the volatile queue.
      if (Number.isSafeInteger(entry.logIndex) && entry.logIndex > 0) {
        splitReplication.replayWatermarkIndex = Math.max(
          Number(splitReplication.replayWatermarkIndex) || 0,
          entry.logIndex,
        );
      }
    }
  }
}

function createPartitionServiceSplitMirrorQueueMethods() {
  const methods = {};
  const prototypeNames = Object.getOwnPropertyNames(
    PartitionServiceSplitMirrorQueueMethods.prototype,
  );
  for (const name of prototypeNames) {
    if (name !== LOCAL_STR_CONSTRUCTOR) {
      methods[name] =
        PartitionServiceSplitMirrorQueueMethods.prototype[name];
    }
  }
  return methods;
}

export {createPartitionServiceSplitMirrorQueueMethods};
