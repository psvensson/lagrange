import {WORKFLOW_FAMILY} from './partition-constants.js';
import {validMirrorCustody} from './partition-mirror-custody-codec.js';
import {buildMergeSourceParticipantKey, MERGE_ACK_CATCHUP_SATISFIED_STATUSES} from
  './merge-ack-constants.js';
import {SPLIT_PARTICIPANT_PREFIX, SPLIT_ACK_CATCHUP_SATISFIED_STATUSES} from
  './split-ack-constants.js';

const positive = (value) => Number.isSafeInteger(value) && value > 0;

function captureCoordinatesCoverPin(checkpoint, proof, custody) {
  return positive(proof.pinTerm) && positive(proof.pinIndex) &&
    custody.barrierIndex < proof.pinIndex && positive(checkpoint.snapshotBarrierIndex) &&
    proof.pinIndex <= checkpoint.snapshotBarrierIndex &&
    positive(checkpoint.replayWatermarkIndex) &&
    checkpoint.snapshotBarrierIndex <= checkpoint.replayWatermarkIndex;
}

// A higher-fence takeover preserves a previously accepted snapshot on the
// same attempt. Its original applied PIN coordinate never changes.
function certifiedCapture(checkpoint, metadata, family, source) {
  const proof = checkpoint?.sourceTransactionExclusion;
  const custody = proof?.custody;
  return validMirrorCustody(custody ?? null) && proof.partitionId === source &&
    custody.family === family && custody.workflowId === metadata.workflowId &&
    custody.workflowAttempt === metadata.workflowAttempt &&
    custody.targetPartitionVersion === metadata.targetPartitionVersion &&
    custody.workflowFenceToken <= metadata.workflowFenceToken &&
    captureCoordinatesCoverPin(checkpoint, proof, custody);
}

// Pre-cutover READY is irreversible authority only with that source's own
// certified image. A missing participant is handled by the ordinary readiness
// check. A persisted READY with no proof requires the pre-cutover abort path.
export function hasUncertifiedCatchup(metadata, family, participantFor) {
  const split = family === WORKFLOW_FAMILY.SPLIT;
  const sources = split ? [metadata.sourcePartitionId] : metadata.sourcePartitionIds;
  const ready = split ? SPLIT_ACK_CATCHUP_SATISFIED_STATUSES : MERGE_ACK_CATCHUP_SATISFIED_STATUSES;
  return Array.isArray(sources) && sources.some((source) => {
    const key = split ? SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION :
      buildMergeSourceParticipantKey(source);
    const participant = participantFor(key);
    return ready.has(participant?.status) &&
      !certifiedCapture(participant.checkpoint, metadata, family, source);
  });
}

export function workflowHasUncertifiedCatchup(workflow, family) {
  return workflow.participants instanceof Map &&
    hasUncertifiedCatchup(workflow.metadata, family, (key) => workflow.participants.get(key));
}
