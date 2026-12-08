/**
 * Merge replication worker resumption for the source PartitionService:
 * after a source restart or leader transition, when the durable
 * transition row names this partition as a source of an in-flight
 * merge, reconstruct the execution state (catch-up deltas replay from
 * the durable Raft log behind the persisted watermark) and re-run the
 * worker. Reconstruction WITHOUT resumption is not recovery (mirrors
 * the split resumption in partition-service-split-mirror-queue-methods.js).
 */

import {RAFT_ROLE} from '../raft/constants.js';
import {
  PARTITION_TRANSITION_STATE,
  WORKFLOW_FAMILY,
} from './partition-constants.js';
import {
  PRIOR_BACKFILL_CUSTODY_ACTION,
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
import {MERGE_ACK_STATUS} from './merge-ack-constants.js';
import {
  findDurableMirrorTransitionForService,
  loadDurableDeltasBehindWatermark,
} from './partition-mirror-replay-cursor.js';
import {startMergeReplicationHandleForService} from
  './partition-service-source-replication-start-methods.js';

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
  async startOrResumeMergeReplicationFromDurable() {
    if (this.role !== RAFT_ROLE.LEADER ||
        this.mergeReplication ||
        this.splitReplication) {
      return Boolean(this.mergeReplication);
    }
    const transition = findDurableMirrorTransitionForService(this, {
      activeStates: [
        PARTITION_TRANSITION_STATE.MERGE_BACKFILLING,
        PARTITION_TRANSITION_STATE.MERGE_CATCHUP,
        PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE,
      ],
      matchesSource: (metadata) =>
        Array.isArray(metadata.sourcePartitionIds) &&
        metadata.sourcePartitionIds.includes(this.partitionId),
      normalizeMetadata: (rawMetadata) => {
        const normalized = this.normalizeMergeTransitionMetadata(rawMetadata);
        const source = retiringSourceStatus(GROUP_RETIREMENT_KIND.MERGE_SOURCE,
          rawMetadata, this.partitionId);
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
        await this.emitMergeSourceAck(transition.metadata,
          MERGE_ACK_STATUS.SOURCE_MIRROR_REMOVED);
      }
      return false;
    }
    const resolved = await resolveResumedMergeTransition(this, transition);
    if (!resolved.proceed) {
      return false;
    }
    // Seed the catch-up queue from the DURABLE Raft log behind the
    // persisted replay watermark (mirrors the split reconstruction).
    const replayedDeltas = loadDurableDeltasBehindWatermark(
      this,
      resolved.metadata.replayWatermarkIndex,
    );
    this.mergeReplication = {
      metadata: resolved.metadata,
      phase: resolved.phase,
      pendingEntries: replayedDeltas,
      flushPromise: null,
      startedAt: Date.now(),
      lastError: null,
      snapshotBarrierIndex: resolved.metadata.snapshotBarrierIndex,
      replayWatermarkIndex: resolved.metadata.replayWatermarkIndex,
    };
    this.logger.info(
      PARTITION_SERVICE_LOG_MSG.MERGE_REPLICATION_RECONSTRUCTED,
      {
        partitionId: this.partitionId,
        phase: resolved.phase,
        workflowId: resolved.metadata.workflowId,
      },
    );
    const response = await startMergeReplicationHandleForService(
      this, this.mergeReplication);
    return response.success === true;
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
