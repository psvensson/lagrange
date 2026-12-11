/**
 * Merge replication worker resumption for the source PartitionService:
 * after a source restart or leader transition, when the durable
 * transition row names this partition as a source of an in-flight
 * merge, reconstruct the execution state (catch-up deltas replay from
 * the durable Raft log behind the persisted watermark) and re-run the
 * worker. Reconstruction WITHOUT resumption is not recovery (mirrors
 * the split resumption in partition-service-split-mirror-queue-methods.js).
 */

import {authoritativeRecordOf} from './managed-workflow-record-store.js';
import {parseTablePartitionTransition} from './partition-transition-row.js';
import {RAFT_ROLE} from '../raft/constants.js';
import {
  PARTITION_TRANSITION_STATE,
  WORKFLOW_FAMILY,
} from './partition-constants.js';
import {
  PRIOR_BACKFILL_CUSTODY_ACTION,
  isStoppedMergeWorker,
  reconcileFailedMirrorCustody,
  resolvePriorBackfillCustodyDisposition,
} from './partition-mirror-custody-lifecycle.js';
import {
  PARTITION_SERVICE_LOG_MSG,
} from './partition-service-constants.js';
import {
  GROUP_RETIREMENT_KIND,
  retiringSourceStatus,
} from './group-retirement-evidence.js';
import {
  MERGE_ACK_STATUS,
  buildMergeSourceParticipantKey,
} from './merge-ack-constants.js';
import {
  findDurableMirrorTransitionForService,
  loadDurableDeltasBehindWatermark,
} from './partition-mirror-replay-cursor.js';
import {
  acceptsSourceWork,
  startMergeReplicationHandleForService,
} from './partition-service-source-replication-start-methods.js';

async function resolveResumedMergeTransition(service, transition) {
  const disposition = await resolvePriorBackfillCustodyDisposition(service, {
    family: WORKFLOW_FAMILY.MERGE,
    metadata: transition.metadata,
    phase: transition.state,
  });
  switch (disposition.action) {
  case PRIOR_BACKFILL_CUSTODY_ACTION.PROCEED_BACKFILL:
    return {proceed: true, phase: transition.state, metadata: transition.metadata};
  case PRIOR_BACKFILL_CUSTODY_ACTION.RESUME_FROM_AUTHORITATIVE:
    return {proceed: true, phase: disposition.phase, metadata: disposition.metadata};
  case PRIOR_BACKFILL_CUSTODY_ACTION.ABORT_BACKFILL:
    await service.emitMergeSourceAck(
      disposition.metadata, MERGE_ACK_STATUS.BACKFILL_FAILED);
    await reconcileFailedMirrorCustody(service);
    return {proceed: false};
  case PRIOR_BACKFILL_CUSTODY_ACTION.DEFER:
    return {proceed: false};
  default:
    await reconcileFailedMirrorCustody(service);
    return {proceed: false};
  }
}

function isStoppedMergeSuperseded(service, previous, row, transition) {
  return service.isShutdown || service.role !== RAFT_ROLE.LEADER ||
    service.mergeReplication !== previous || service.splitReplication ||
    row?.table_id !== service.tableId || !transition;
}

function isSameMergeContinuation(service, previousMetadata, metadata) {
  return Number.isInteger(previousMetadata?.workflowFenceToken) &&
    Number.isInteger(metadata?.workflowFenceToken) &&
    metadata.workflowFenceToken >= previousMetadata.workflowFenceToken &&
    service.isSameMergeReplication(
      {...previousMetadata, workflowFenceToken: metadata.workflowFenceToken},
      metadata,
    );
}

function hasStoppedMergeLostCustody(service, previous, raw, metadata) {
  return !isSameMergeContinuation(service, previous.metadata, metadata) ||
    raw.mirrorExecutionEnded || !raw.mirrorCustodyGrants?.some((grant) =>
    grant.partitionId === service.partitionId &&
    grant.fence <= metadata.workflowFenceToken &&
    grant.acquired && !grant.release);
}

function isStoppedMergeCheckpointUnresumable(service, raw, metadata) {
  const participant = raw.participants?.[buildMergeSourceParticipantKey(service.partitionId)];
  return participant?.fenceToken !== metadata.workflowFenceToken ||
    (participant.status !== MERGE_ACK_STATUS.CATCHUP_READY &&
      participant.status !== MERGE_ACK_STATUS.CUTOVER_APPLIED) ||
    !Number.isSafeInteger(metadata.snapshotBarrierIndex) ||
    !Number.isSafeInteger(metadata.replayWatermarkIndex);
}

async function resumeStoppedMerge(service, previous) {
  const owner = service.sqlQueryEngine?.managedMergeWorkflow;
  if (!owner) return false;
  const row = await authoritativeRecordOf(owner, service.tableId);
  const transition = parseTablePartitionTransition(row);
  if (isStoppedMergeSuperseded(service, previous, row, transition)) return false;
  const raw = transition.metadata;
  const metadata = service.normalizeMergeTransitionMetadata(raw);
  if (hasStoppedMergeLostCustody(service, previous, raw, metadata)) return false;
  if (isStoppedMergeCheckpointUnresumable(service, raw, metadata)) return false;
  const phase = transition.state === PARTITION_TRANSITION_STATE.MERGE_BACKFILLING ?
    PARTITION_TRANSITION_STATE.MERGE_CATCHUP : transition.state;
  if (phase !== PARTITION_TRANSITION_STATE.MERGE_CATCHUP &&
      phase !== PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE) return false;
  const replayedDeltas = loadDurableDeltasBehindWatermark(
    service,
    metadata.replayWatermarkIndex,
  );
  const handle = {
    metadata,
    phase,
    pendingEntries: replayedDeltas,
    flushPromise: null,
    startedAt: Date.now(),
    lastError: null,
    snapshotBarrierIndex: metadata.snapshotBarrierIndex,
    replayWatermarkIndex: metadata.replayWatermarkIndex,
    predecessors: {merge: previous},
  };
  service.mergeReplication = handle;
  service.logger.info(
    PARTITION_SERVICE_LOG_MSG.MERGE_REPLICATION_RECONSTRUCTED,
    {partitionId: service.partitionId, phase, workflowId: metadata.workflowId},
  );
  await startMergeReplicationHandleForService(service, handle);
  return (await service.waitForMergeReplicationStart(handle, true)).success === true;
}

function canStartDurableMergeResume(service) {
  return !service.isShutdown && service.role === RAFT_ROLE.LEADER &&
    !service.splitReplication && !service.mergeReplication;
}

async function resumeMergeReplicationFromDurable(service) {
  const transition = findDurableMirrorTransitionForService(service, {
    activeStates: [
      PARTITION_TRANSITION_STATE.MERGE_BACKFILLING,
      PARTITION_TRANSITION_STATE.MERGE_CATCHUP,
      PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE,
    ],
    matchesSource: (metadata) =>
      Array.isArray(metadata.sourcePartitionIds) &&
      metadata.sourcePartitionIds.includes(service.partitionId),
    normalizeMetadata: (rawMetadata) => {
      const normalized = service.normalizeMergeTransitionMetadata(rawMetadata);
      const source = retiringSourceStatus(GROUP_RETIREMENT_KIND.MERGE_SOURCE,
        rawMetadata, service.partitionId);
      return normalized && source.retiring ? {...normalized,
        retiringSourceStatus: source.participantStatus} : normalized;
    },
  });
  if (!transition) {
    return false;
  }
  // A source that already finished mirroring is ending with its group
  // (group-retirement-evidence.js): nothing of it resumes. Its leader only
  // re-delivers mirror-removed, so the workflow owner of this node resumes
  // an unfinished dissolution from the durable record.
  if (transition.metadata.retiringSourceStatus) {
    if (transition.metadata.retiringSourceStatus !==
        MERGE_ACK_STATUS.SOURCE_DISSOLVED) {
      await service.emitMergeSourceAck(transition.metadata,
        MERGE_ACK_STATUS.SOURCE_MIRROR_REMOVED);
    }
    return false;
  }
  if (!canStartDurableMergeResume(service)) {
    return false;
  }
  const resolved = await resolveResumedMergeTransition(service, transition);
  if (!resolved.proceed || !canStartDurableMergeResume(service)) {
    return false;
  }
  // Seed the catch-up queue from the DURABLE Raft log behind the
  // persisted replay watermark (mirrors the split reconstruction).
  const replayedDeltas = loadDurableDeltasBehindWatermark(
    service,
    resolved.metadata.replayWatermarkIndex,
  );
  service.mergeReplication = {
    metadata: resolved.metadata,
    phase: resolved.phase,
    pendingEntries: replayedDeltas,
    flushPromise: null,
    startedAt: Date.now(),
    lastError: null,
    snapshotBarrierIndex: resolved.metadata.snapshotBarrierIndex,
    replayWatermarkIndex: resolved.metadata.replayWatermarkIndex,
  };
  service.logger.info(
    PARTITION_SERVICE_LOG_MSG.MERGE_REPLICATION_RECONSTRUCTED,
    {
      partitionId: service.partitionId,
      phase: resolved.phase,
      workflowId: resolved.metadata.workflowId,
    },
  );
  const response = await startMergeReplicationHandleForService(
    service, service.mergeReplication);
  return response.success === true;
}

class PartitionServiceMergeReplicationResumptionMethods {
  /**
   * Start-or-resume the merge replication worker after a source restart
   * or leader transition: when the durable transition row names this
   * partition as a source of an in-flight merge, reconstruct the
   * execution state (catch-up deltas replay from the durable Raft log
   * behind the persisted watermark) and re-run the worker (mirrors
   * startOrResumeSplitReplicationFromDurable).
   * @return {Promise<boolean>} True when a worker is running.
   * @private
   */
  startOrResumeMergeReplicationFromDurable() {
    if (this.isShutdown || this.role !== RAFT_ROLE.LEADER || this.splitReplication) {
      return Promise.resolve(false);
    }
    const previous = this.mergeReplication;
    if (previous) {
      if (isStoppedMergeWorker(previous)) {
        previous.resumePromise ??= resumeStoppedMerge(this, previous)
          .finally(() => {
            previous.resumePromise = null;
          });
        return previous.resumePromise;
      }
      if (!acceptsSourceWork(previous)) return Promise.resolve(false);
      return this.waitForMergeReplicationStart(previous, true)
        .then((response) => response.success === true);
    }
    if (this.pendingMergeReplicationResumePromise) {
      return this.pendingMergeReplicationResumePromise;
    }
    const resumePromise = resumeMergeReplicationFromDurable(this)
      .finally(() => {
        if (this.pendingMergeReplicationResumePromise === resumePromise) {
          this.pendingMergeReplicationResumePromise = null;
        }
      });
    this.pendingMergeReplicationResumePromise = resumePromise;
    return resumePromise;
  }
}

const LOCAL_STR_CONSTRUCTOR = 'constructor';

/**
 * Mixin factory mirroring the assembly pattern used by the other
 * PartitionService method modules.
 * @return {Object<string, Function>}
 */
function createPartitionServiceMergeReplicationResumptionMethods() {
  const methods = {};
  for (const name of Object.getOwnPropertyNames(
    PartitionServiceMergeReplicationResumptionMethods.prototype,
  )) {
    if (name === LOCAL_STR_CONSTRUCTOR) {
      continue;
    }
    methods[name] =
      PartitionServiceMergeReplicationResumptionMethods.prototype[name];
  }
  return methods;
}

export {createPartitionServiceMergeReplicationResumptionMethods};
