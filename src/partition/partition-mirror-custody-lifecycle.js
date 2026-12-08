import {authoritativeRecordOf, acknowledgeMirrorCustodyRelease} from './managed-workflow-record-store.js';
import {parseTablePartitionTransition} from './partition-transition-row.js';
import {TABLES} from '../constants/tables.js';
import {endsSourceExecutionAttempt, PARTITION_TRANSITION_STATE, WORKFLOW_FAMILY} from './partition-constants.js';
import {canAssumeMirrorCustody, sameMirrorCustody} from './partition-mirror-custody-codec.js';
import {
  MERGE_ACK_STATUS,
  buildMergeSourceParticipantKey,
} from './merge-ack-constants.js';
import {
  SPLIT_ACK_STATUS,
  SPLIT_PARTICIPANT_PREFIX,
} from './split-ack-constants.js';
import {
  readDurableMirrorRetentionCustodyIn, releaseSourceMirrorRetentionCustody,
} from './partition-mirror-effect-retention.js';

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

async function releaseTerminalGrant(service, pin, family) {
  const owner = mirrorWorkflowOwnerOf(service, family);
  if (!owner) return;
  const row = await authoritativeRecordOf(owner, service.tableId);
  const grant = terminalGrantForSource(row, service.partitionId);
  if (row?.table_id !== service.tableId || grant?.family !== family) return;
  const fence = pin ? pin.workflowFenceToken : grant.grants[0].fence;
  const metadata = {...grant.metadata, workflowFenceToken: fence, family};
  if (isGrantOutsideCustody(grant, fence, pin, metadata)) return;
  const receipt = await releaseSourceMirrorRetentionCustody(service, metadata, {
    family, barrierIndex: pin?.barrierIndex ?? 0,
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

// No mirror worker runs here (a stopped split worker counts as none) while the
// record still grants this partition live custody at the workflow's fence.
function isLiveCustodyUnworked(service, metadata) {
  return (!service.splitReplication || isStoppedSplitWorker(service.splitReplication)) &&
    !service.mergeReplication &&
    metadata?.mirrorCustodyGrants?.some((grant) => grant.partitionId === service.partitionId &&
      grant.fence === metadata.workflowFenceToken && !grant.release) &&
    !metadata.mirrorExecutionEnded;
}

const PRE_CATCHUP_PRIOR_BACKFILL = Object.freeze({
  NONE: 'none',
  ABORT_BACKFILL: 'abort_backfill',
  ALREADY_FAILED: 'already_failed',
  DEFER: 'defer',
});

function classifyPreCatchupParticipantStatus(status, family) {
  const startedStatuses = family === WORKFLOW_FAMILY.SPLIT ?
    [SPLIT_ACK_STATUS.SNAPSHOT_STARTED, SPLIT_ACK_STATUS.BACKFILL_PROGRESS] :
    [MERGE_ACK_STATUS.SNAPSHOT_STARTED, MERGE_ACK_STATUS.BACKFILL_PROGRESS];
  if (startedStatuses.includes(status)) {
    return PRE_CATCHUP_PRIOR_BACKFILL.ABORT_BACKFILL;
  }
  const failedStatuses = family === WORKFLOW_FAMILY.SPLIT ?
    [SPLIT_ACK_STATUS.SNAPSHOT_FAILED, SPLIT_ACK_STATUS.BACKFILL_FAILED] :
    [MERGE_ACK_STATUS.SNAPSHOT_FAILED, MERGE_ACK_STATUS.BACKFILL_FAILED];
  if (failedStatuses.includes(status)) {
    return PRE_CATCHUP_PRIOR_BACKFILL.ALREADY_FAILED;
  }
  return PRE_CATCHUP_PRIOR_BACKFILL.NONE;
}

async function resolveAuthoritativePreCatchupStatus(service, family, participantKey) {
  const owner = mirrorWorkflowOwnerOf(service, family);
  if (!owner) {
    return PRE_CATCHUP_PRIOR_BACKFILL.NONE;
  }
  const row = await authoritativeRecordOf(owner, service.tableId);
  if (row === undefined) {
    return PRE_CATCHUP_PRIOR_BACKFILL.DEFER;
  }
  const authoritativeStatus =
    parseTablePartitionTransition(row)?.metadata?.participants?.[participantKey]?.status;
  return authoritativeStatus ?
    classifyPreCatchupParticipantStatus(authoritativeStatus, family) :
    PRE_CATCHUP_PRIOR_BACKFILL.NONE;
}

function isPreCatchupBackfillingWithCustody(service, transition, family) {
  const backfillingState = family === WORKFLOW_FAMILY.SPLIT ?
    PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING :
    PARTITION_TRANSITION_STATE.MERGE_BACKFILLING;
  if (transition.state !== backfillingState ||
      transition.metadata.replayWatermarkIndex !== null) {
    return false;
  }
  const custody = readDurableMirrorRetentionCustodyIn(service.db);
  return Boolean(custody && canAssumeMirrorCustody(custody, {...transition.metadata, family}));
}

/**
 * Guard leader failover / process restart mid-SPLIT_BACKFILLING or
 * mid-MERGE_BACKFILLING: when this source Raft group already committed
 * mirror retention custody for (family, workflowId, workflowAttempt) and
 * durable participant state shows SNAPSHOT_STARTED/BACKFILL_PROGRESS without
 * a CATCHUP_READY replay watermark, never re-run snapshot backfill into
 * dirty targets — emit BACKFILL_FAILED so the owner aborts fail-safe and
 * tears down dirty targets cleanly.
 * @param {Object} service - Source PartitionService.
 * @param {Object} transition - Result from findDurableMirrorTransitionForService.
 * @param {string} family - WORKFLOW_FAMILY.SPLIT or WORKFLOW_FAMILY.MERGE.
 * @return {Promise<string>} A PRE_CATCHUP_PRIOR_BACKFILL outcome.
 */
export async function resolvePreCatchupPriorBackfill(service, transition, family) {
  if (!isPreCatchupBackfillingWithCustody(service, transition, family)) {
    return PRE_CATCHUP_PRIOR_BACKFILL.NONE;
  }
  const participantKey = family === WORKFLOW_FAMILY.SPLIT ?
    SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION :
    buildMergeSourceParticipantKey(service.partitionId);
  const cachedStatus = transition.rawMetadata?.participants?.[participantKey]?.status;
  if (cachedStatus) {
    return classifyPreCatchupParticipantStatus(cachedStatus, family);
  }
  return resolveAuthoritativePreCatchupStatus(service, family, participantKey);
}

export {PRE_CATCHUP_PRIOR_BACKFILL};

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
    const metadata = transition?.metadata;
    if (isLiveCustodyUnworked(service, metadata)) {
      service.resumeDurableMirrorReplicationWorkers();
    }
    return;
  }
  reconcileFailedMirrorCustody(service).catch((error) => service.logger.warn(
    LOG_MIRROR_RELEASE_AWAITING_REDELIVERY, {partitionId: service.partitionId, error},
  ));
}
