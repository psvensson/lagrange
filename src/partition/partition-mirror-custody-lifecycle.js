import {mayReopenSourceOnRelease} from './managed-workflow-mirror-custody-grants.js';
import {readSourceTransactionExclusion} from './partition-source-transaction-exclusion.js';
import {authoritativeRecordOf, acknowledgeMirrorCustodyRelease} from './managed-workflow-record-store.js';
import {parseTablePartitionTransition} from './partition-transition-row.js';
import {TABLES} from '../constants/tables.js';
import {endsSourceExecutionAttempt, PARTITION_TRANSITION_STATE, WORKFLOW_FAMILY} from './partition-constants.js';
import {canAssumeMirrorCustody, sameMirrorCustody} from './partition-mirror-custody-codec.js';
import {
  MERGE_ACK_CHECKPOINT_FIELD,
  MERGE_ACK_STATUS,
  buildMergeSourceParticipantKey,
} from './merge-ack-constants.js';
import {
  SPLIT_ACK_CHECKPOINT_FIELD,
  SPLIT_ACK_STATUS,
  SPLIT_PARTICIPANT_PREFIX,
} from './split-ack-constants.js';
import {
  readDurableMirrorRetentionCustodyIn, releaseSourceMirrorRetentionCustody,
} from './partition-mirror-effect-retention.js';
import {normalizeReplayCursor} from './partition-mirror-replay-cursor.js';

function terminalGrantForSource(row, partitionId) {
  const transition = parseTablePartitionTransition(row);
  if (!transition) return null;
  const metadata = transition.metadata;
  const grants = metadata.mirrorCustodyGrants?.filter((grant) =>
    grant.partitionId === partitionId &&
    (grant.release ||
    (metadata.mirrorExecutionEnded && endsSourceExecutionAttempt(transition.state))));
  if (!grants?.length) return null;
  const family = metadata.sourcePartitionId === partitionId ? WORKFLOW_FAMILY.SPLIT :
    metadata.sourcePartitionIds?.includes(partitionId) ? WORKFLOW_FAMILY.MERGE : null;
  return family ? {metadata, grants, family} : null;
}

const LOG_MIRROR_RELEASE_AWAITING_REDELIVERY = 'Source mirror release awaiting redelivery';

function mirrorWorkflowOwnerOf(service, family) {
  return family === WORKFLOW_FAMILY.SPLIT ? service.sqlQueryEngine?.managedSplitWorkflow :
    service.sqlQueryEngine?.managedMergeWorkflow;
}

// No grant of the record at the custody's fence, or a durable pin of this
// partition that names another custody.
function isGrantOutsideCustody(grant, fence, pin, metadata) {
  return !grant.grants.some((item) => item.fence === fence) ||
    (pin && !sameMirrorCustody(pin, metadata));
}

function isSourceCustodyReleaseBlocked(service, row, metadata, abortedSource) {
  const promotedSource = row.active_partition_version === metadata.targetPartitionVersion;
  return readSourceTransactionExclusion(service) && !abortedSource && !promotedSource;
}

async function releaseTerminalGrant(service, pin, family) {
  const owner = mirrorWorkflowOwnerOf(service, family);
  if (!owner) return;
  const row = await authoritativeRecordOf(owner, service.tableId);
  const grant = terminalGrantForSource(row, service.partitionId);
  if (row?.table_id !== service.tableId || grant?.family !== family) return;
  const fence = pin ? pin.workflowFenceToken : grant.grants[0].fence;
  const metadata = {...grant.metadata, workflowFenceToken: fence, family};
  if (isGrantOutsideCustody(grant, fence, pin, metadata)) return;
  const transition = parseTablePartitionTransition(row);
  const abortedSource = mayReopenSourceOnRelease(row, metadata, family, transition.state);
  if (isSourceCustodyReleaseBlocked(service, row, metadata, abortedSource)) return;
  const receipt = await releaseSourceMirrorRetentionCustody(service, metadata, {
    family, barrierIndex: pin?.barrierIndex ?? 0, reopenSource: abortedSource,
  });
  await acknowledgeMirrorCustodyRelease(owner, row, receipt);
  return true;
}

// The TABLES projection of the partition's table: only a wake hint. The
// record owner, which releaseTerminalGrant re-reads, decides every release.
function projectedTableRowOf(service) {
  return service.systemTableCache?.get?.(TABLES.TABLES, service.tableId);
}

export async function reconcileFailedMirrorCustody(service) {
  if (service.pendingFailedMirrorCustodyReconcile) {
    return service.pendingFailedMirrorCustodyReconcile;
  }
  const pin = readDurableMirrorRetentionCustodyIn(service.db);
  const row = projectedTableRowOf(service);
  const family = pin ? pin.family : terminalGrantForSource(row, service.partitionId)?.family;
  if (!family) return;
  const work = releaseTerminalGrant(service, pin, family).finally(() => {
    service.pendingFailedMirrorCustodyReconcile = null;
  });
  service.pendingFailedMirrorCustodyReconcile = work;
  return work;
}

// A failed local run can finish draining while its durable grant remains live.
export function isStoppedSplitWorker(handle) {
  return handle?.phase === PARTITION_TRANSITION_STATE.FAILED &&
    handle.backfillFailureEmitted !== true &&
    (handle.failedPhase === PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING ||
      handle.failedPhase === PARTITION_TRANSITION_STATE.SPLIT_CATCHUP ||
      handle.failedPhase === PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE) &&
    handle.terminal === true && handle.quiesced === true;
}

export function isStoppedMergeWorker(handle) {
  return handle?.phase === PARTITION_TRANSITION_STATE.FAILED &&
    (handle.failedPhase === PARTITION_TRANSITION_STATE.MERGE_CATCHUP ||
      handle.failedPhase === PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE) &&
    handle.terminal === true && handle.quiesced === true;
}

const PRIOR_BACKFILL_CUSTODY_ACTION = Object.freeze({
  PROCEED_BACKFILL: 'proceed_backfill',
  RESUME_FROM_AUTHORITATIVE: 'resume_from_authoritative',
  ABORT_BACKFILL: 'abort_backfill',
  ALREADY_FAILED: 'already_failed',
  STALE_OR_TERMINAL: 'stale_or_terminal',
  DEFER: 'defer',
});

const FAMILY_BACKFILL_CONFIG = Object.freeze({
  [WORKFLOW_FAMILY.SPLIT]: Object.freeze({
    backfillingState: PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING,
    catchupState: PARTITION_TRANSITION_STATE.SPLIT_CATCHUP,
    cutoverState: PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
    activeStates: Object.freeze(new Set([
      PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING,
      PARTITION_TRANSITION_STATE.SPLIT_CATCHUP,
      PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
    ])),
    checkpointField: SPLIT_ACK_CHECKPOINT_FIELD,
    startedStatuses: Object.freeze(new Set([
      SPLIT_ACK_STATUS.SNAPSHOT_STARTED,
      SPLIT_ACK_STATUS.BACKFILL_PROGRESS,
    ])),
    failedStatuses: Object.freeze(new Set([
      SPLIT_ACK_STATUS.SNAPSHOT_FAILED,
      SPLIT_ACK_STATUS.BACKFILL_FAILED,
    ])),
    catchupStatuses: Object.freeze(new Set([
      SPLIT_ACK_STATUS.CATCHUP_READY,
      SPLIT_ACK_STATUS.CUTOVER_APPLIED,
    ])),
    retiringOrTerminalStatuses: Object.freeze(new Set([
      SPLIT_ACK_STATUS.CLEANUP_COMPLETED,
      SPLIT_ACK_STATUS.SOURCE_DISSOLVED,
      SPLIT_ACK_STATUS.DISSOLUTION_FAILED,
      SPLIT_ACK_STATUS.CUTOVER_FAILED,
      SPLIT_ACK_STATUS.CLEANUP_FAILED,
    ])),
    participantKeyOf: () => SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION,
    normalizeMetadata: (service, raw) => service.normalizeSplitTransitionMetadata(raw),
    matchesSource: (service, meta) => meta.sourcePartitionId === service.partitionId,
  }),
  [WORKFLOW_FAMILY.MERGE]: Object.freeze({
    backfillingState: PARTITION_TRANSITION_STATE.MERGE_BACKFILLING,
    catchupState: PARTITION_TRANSITION_STATE.MERGE_CATCHUP,
    cutoverState: PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE,
    activeStates: Object.freeze(new Set([
      PARTITION_TRANSITION_STATE.MERGE_BACKFILLING,
      PARTITION_TRANSITION_STATE.MERGE_CATCHUP,
      PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE,
    ])),
    checkpointField: MERGE_ACK_CHECKPOINT_FIELD,
    startedStatuses: Object.freeze(new Set([
      MERGE_ACK_STATUS.SNAPSHOT_STARTED,
      MERGE_ACK_STATUS.BACKFILL_PROGRESS,
    ])),
    failedStatuses: Object.freeze(new Set([
      MERGE_ACK_STATUS.SNAPSHOT_FAILED,
      MERGE_ACK_STATUS.BACKFILL_FAILED,
    ])),
    catchupStatuses: Object.freeze(new Set([
      MERGE_ACK_STATUS.CATCHUP_READY,
      MERGE_ACK_STATUS.CUTOVER_APPLIED,
    ])),
    retiringOrTerminalStatuses: Object.freeze(new Set([
      MERGE_ACK_STATUS.SOURCE_MIRROR_REMOVED,
      MERGE_ACK_STATUS.SOURCE_DISSOLVED,
      MERGE_ACK_STATUS.DISSOLUTION_FAILED,
      MERGE_ACK_STATUS.CUTOVER_FAILED,
    ])),
    participantKeyOf: (service) => buildMergeSourceParticipantKey(service.partitionId),
    normalizeMetadata: (service, raw) => service.normalizeMergeTransitionMetadata(raw),
    matchesSource: (service, meta) =>
      Array.isArray(meta.sourcePartitionIds) &&
      meta.sourcePartitionIds.includes(service.partitionId),
  }),
});

const TYPE_OBJECT = 'object';

function workflowFencesMatch(requestedMetadata, authMetadata) {
  const reqFence = requestedMetadata?.workflowFenceToken;
  const authFence = authMetadata?.workflowFenceToken;
  if (Number.isInteger(reqFence) && Number.isInteger(authFence)) {
    return reqFence === authFence;
  }
  return true;
}

function matchesAuthoritativeBackfillRow(
  service, config, row, authTransition, authMetadata, requestedMetadata,
) {
  if (row?.table_id !== service.tableId ||
      !authTransition ||
      !config.activeStates.has(authTransition.state) ||
      !authMetadata ||
      authTransition.metadata?.mirrorExecutionEnded === true) {
    return false;
  }
  return config.matchesSource(service, authMetadata) &&
    authMetadata.workflowId === requestedMetadata.workflowId &&
    authMetadata.workflowAttempt === requestedMetadata.workflowAttempt &&
    workflowFencesMatch(requestedMetadata, authMetadata);
}

function extractAuthoritativeCursor(participant, authMetadata, checkpointField) {
  if (participant?.checkpoint && typeof participant.checkpoint === TYPE_OBJECT) {
    const fromParticipant = normalizeReplayCursor(
      participant.checkpoint, checkpointField);
    if (fromParticipant.replayWatermarkIndex !== null) {
      return fromParticipant;
    }
  }
  return {
    snapshotBarrierIndex: authMetadata.snapshotBarrierIndex,
    replayWatermarkIndex: authMetadata.replayWatermarkIndex,
  };
}

function resolveCatchupResumptionDisposition({
  config, custody, authTransition, authMetadata, participant,
}) {
  const cursor = extractAuthoritativeCursor(
    participant, authMetadata, config.checkpointField);
  if (!Number.isSafeInteger(cursor.replayWatermarkIndex) ||
      cursor.replayWatermarkIndex < 1) {
    return {
      action: PRIOR_BACKFILL_CUSTODY_ACTION.STALE_OR_TERMINAL,
      metadata: authMetadata,
    };
  }
  const resumedPhase = authTransition.state === config.cutoverState ?
    config.cutoverState : config.catchupState;
  const snapshotBarrierIndex = Number.isSafeInteger(cursor.snapshotBarrierIndex) ?
    cursor.snapshotBarrierIndex : custody.barrierIndex;
  return {
    action: PRIOR_BACKFILL_CUSTODY_ACTION.RESUME_FROM_AUTHORITATIVE,
    phase: resumedPhase,
    metadata: {
      ...authMetadata,
      snapshotBarrierIndex,
      replayWatermarkIndex: cursor.replayWatermarkIndex,
    },
  };
}

function classifyAuthoritativeBackfillDisposition({
  config, custody, requestedMetadata, authTransition, authMetadata, participant,
}) {
  const status = participant?.status;
  if (config.failedStatuses.has(status)) {
    return {action: PRIOR_BACKFILL_CUSTODY_ACTION.ALREADY_FAILED, metadata: authMetadata};
  }
  if (config.retiringOrTerminalStatuses.has(status)) {
    return {action: PRIOR_BACKFILL_CUSTODY_ACTION.STALE_OR_TERMINAL, metadata: authMetadata};
  }
  if (config.catchupStatuses.has(status) ||
      authTransition.state === config.catchupState ||
      authTransition.state === config.cutoverState) {
    return resolveCatchupResumptionDisposition({
      config, custody, authTransition, authMetadata, participant,
    });
  }
  if (config.startedStatuses.has(status) &&
      custody.workflowFenceToken === requestedMetadata.workflowFenceToken) {
    return {action: PRIOR_BACKFILL_CUSTODY_ACTION.ABORT_BACKFILL, metadata: authMetadata};
  }
  return {action: PRIOR_BACKFILL_CUSTODY_ACTION.PROCEED_BACKFILL, metadata: authMetadata};
}

/**
 * Single authoritative decision owner whenever a source partition is about to
 * launch SPLIT_BACKFILLING or MERGE_BACKFILLING (either via durable recovery
 * resumption or an inbound START_*_REPLICATION RPC) while committed local
 * MIRROR_RETENTION_CUSTODY for (family, workflowId, workflowAttempt) already
 * exists on disk. Never trusts systemTableCache participant status: always
 * queries the authoritative workflow record owner and fails closed (DEFER)
 * when the owner or record is unavailable.
 * @param {Object} service - Source PartitionService.
 * @param {Object} request
 * @param {string} request.family - WORKFLOW_FAMILY.SPLIT or WORKFLOW_FAMILY.MERGE.
 * @param {Object} request.metadata - Normalized transition metadata.
 * @param {string} request.phase - Candidate transition phase.
 * @return {Promise<Object>} Explicit PRIOR_BACKFILL_CUSTODY_ACTION disposition.
 */
export async function resolvePriorBackfillCustodyDisposition(
  service, {family, metadata, phase},
) {
  const config = FAMILY_BACKFILL_CONFIG[family];
  if (!config || phase !== config.backfillingState) {
    return {action: PRIOR_BACKFILL_CUSTODY_ACTION.PROCEED_BACKFILL};
  }
  const custody = readDurableMirrorRetentionCustodyIn(service.db);
  if (!custody || !canAssumeMirrorCustody(custody, {...metadata, family})) {
    return {action: PRIOR_BACKFILL_CUSTODY_ACTION.PROCEED_BACKFILL};
  }
  const owner = mirrorWorkflowOwnerOf(service, family);
  if (!owner) {
    return {action: PRIOR_BACKFILL_CUSTODY_ACTION.DEFER};
  }
  const row = await authoritativeRecordOf(owner, service.tableId);
  if (row === undefined) {
    return {action: PRIOR_BACKFILL_CUSTODY_ACTION.DEFER};
  }
  const authTransition = parseTablePartitionTransition(row);
  const authMetadata = authTransition ?
    config.normalizeMetadata(service, authTransition.metadata) : null;
  if (!matchesAuthoritativeBackfillRow(
    service, config, row, authTransition, authMetadata, metadata)) {
    return {action: PRIOR_BACKFILL_CUSTODY_ACTION.STALE_OR_TERMINAL};
  }
  const participant =
    authTransition.metadata.participants?.[config.participantKeyOf(service)];
  return classifyAuthoritativeBackfillDisposition({
    config, custody, requestedMetadata: metadata,
    authTransition, authMetadata, participant,
  });
}

export {PRIOR_BACKFILL_CUSTODY_ACTION};

function preCutoverFamilyOf(service, transition) {
  const metadata = transition?.metadata;
  const state = transition?.state;
  if (!metadata) return null;
  if (metadata.sourcePartitionId === service.partitionId &&
      (state === PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING ||
        state === PARTITION_TRANSITION_STATE.SPLIT_CATCHUP)) {
    return WORKFLOW_FAMILY.SPLIT;
  }
  if (Array.isArray(metadata.sourcePartitionIds) &&
      metadata.sourcePartitionIds.includes(service.partitionId) &&
      (state === PARTITION_TRANSITION_STATE.MERGE_BACKFILLING ||
        state === PARTITION_TRANSITION_STATE.MERGE_CATCHUP)) {
    return WORKFLOW_FAMILY.MERGE;
  }
  return null;
}

function holdsLiveForeignWorkflowLease(owner, metadata) {
  const foreignOwner = Boolean(metadata.workflowOwnerId) &&
    Boolean(owner?.workflowOwnerId) &&
    metadata.workflowOwnerId !== owner.workflowOwnerId;
  const leaseExpiresAt = Number(metadata.workflowLeaseExpiresAt);
  const now = owner?.now?.() ?? Date.now();
  return foreignOwner && Number.isFinite(leaseExpiresAt) && leaseExpiresAt > now;
}

// While a live foreign workflow owner holds a pre-cutover workflow and this
// source has already recorded CATCHUP_READY, wait for CDC cutover or lease
// expiry rather than spinning the stopped worker on every cadence tick.
function isAwaitingForeignCutover(service, transition) {
  const family = preCutoverFamilyOf(service, transition);
  if (!family) return false;
  const metadata = transition.metadata;
  const config = FAMILY_BACKFILL_CONFIG[family];
  const participant = metadata.participants?.[config.participantKeyOf(service)];
  return config.catchupStatuses.has(participant?.status) &&
    holdsLiveForeignWorkflowLease(mirrorWorkflowOwnerOf(service, family), metadata);
}

// No mirror worker runs here (stopped split/merge workers count as none) while
// the record still grants this partition live custody at or below the workflow
// fence (monotonic fence takeover within the same attempt preserves custody).
function isLiveCustodyUnworked(service, transition) {
  const metadata = transition?.metadata;
  return (!service.splitReplication || isStoppedSplitWorker(service.splitReplication)) &&
    (!service.mergeReplication || isStoppedMergeWorker(service.mergeReplication)) &&
    Number.isInteger(metadata?.workflowFenceToken) &&
    metadata.mirrorCustodyGrants?.some((grant) => grant.partitionId === service.partitionId &&
      grant.fence <= metadata.workflowFenceToken && !grant.release) &&
    !metadata.mirrorExecutionEnded &&
    !isAwaitingForeignCutover(service, transition);
}

// A terminal row is held by the record owner until all grants have a durable
// release acknowledgement. Its projection is only a wake hint.
export function redriveFailedMirrorRelease(service) {
  if (!service.isLeader || service.isShutdown ||
      service.pendingFailedMirrorCustodyReconcile) {
    return;
  }
  const row = projectedTableRowOf(service);
  if (!terminalGrantForSource(row, service.partitionId)) {
    const transition = parseTablePartitionTransition(row);
    if (isLiveCustodyUnworked(service, transition)) {
      service.resumeDurableMirrorReplicationWorkers();
    }
    return;
  }
  reconcileFailedMirrorCustody(service).catch((error) => service.logger.warn(
    LOG_MIRROR_RELEASE_AWAITING_REDELIVERY, {partitionId: service.partitionId, error},
  ));
}
