/**
 * The source mirror custody grants a split or merge workflow record owes
 * (`metadata.mirrorCustodyGrants`): which record change answers must keep
 * them, and when a source's committed release receipt discharges one. Pure
 * decisions over decoded records; managed-workflow-record-store.js applies
 * them at the record's turn.
 */
import {MIRROR_RETENTION_CUSTODY_ACTION} from './partition-committed-statement-outcome-constants.js';
import {
  PARTITION_TRANSITION_METADATA_FIELD,
  PARTITION_TRANSITION_STATE,
  WORKFLOW_FAMILY,
  endsSourceExecutionAttempt,
} from './partition-constants.js';
import {
  buildMergeSourceParticipantKey, MERGE_PARTICIPANT_KEY_SEPARATOR,
  MERGE_PARTICIPANT_PREFIX,
} from './merge-ack-constants.js';
import {SPLIT_PARTICIPANT_PREFIX} from './split-ack-constants.js';
import {
  PARTICIPANT_STATUS_NOT_YET_ACKNOWLEDGED,
  readParticipantCurrentStatus,
} from '../workflow/workflow-constants.js';
import {validMirrorCustody} from './partition-mirror-custody-codec.js';
import {generationOf, storedRecordOf} from './managed-workflow-record-bytes.js';

const MIRROR_RELEASE_ACK_ERROR = Object.freeze({
  MISMATCH_MESSAGE: 'Mirror release acknowledgement does not match terminal workflow',
  UNRESOLVED_MESSAGE: 'Committed mirror release awaiting workflow acknowledgement',
  UNRESOLVED_CODE: 'MIRROR_RELEASE_ACK_UNCONFIRMED',
});

// Why a committed release could not be acknowledged on the record yet.
const MIRROR_RELEASE_UNRESOLVED = Object.freeze({
  ROW_UNAVAILABLE: 'authoritative-row-unavailable',
  GENERATION_BEHIND: 'authoritative-generation-behind',
  WORKFLOW_IDENTITY_CHANGED: 'workflow-identity-changed',
  RELEASE_AUTHORIZATION_CHANGED: 'release-authorization-changed',
  CONDITIONAL_WRITE_UNCONFIRMED: 'conditional-write-unconfirmed',
});

// The grant a release receipt names: its source partition at its fence.
function isGrantOfReceipt(grant, {partitionId, custody}) {
  return grant.partitionId === partitionId && grant.fence === custody.workflowFenceToken;
}

// A grant may be released once the owner marked it, or once its source
// execution attempt ended.
function isReleaseAuthorized(grant, metadata, state) {
  return grant.release || (metadata.mirrorExecutionEnded && endsSourceExecutionAttempt(state));
}

// A reservation can reach the source before its STARTED acknowledgement. An
// ended pre-start attempt cannot send a first batch, even if its PIN reply
// arrives later. Prove the full source cohort from the retained TABLES record.
function endedBeforeSourceStart(metadata, family, state) {
  const canceled = state === PARTITION_TRANSITION_STATE.DEFERRED ||
    state === PARTITION_TRANSITION_STATE.BLOCKED;
  if (!canceled ||
      metadata.mirrorExecutionEnded !== true || !metadata.mirrorCustodyGrants?.length) return false;
  const split = family === WORKFLOW_FAMILY.SPLIT;
  const sources = split ? [metadata.sourcePartitionId] : metadata.sourcePartitionIds;
  if (!Array.isArray(sources) || (!split && sources.length !== 2) ||
      new Set(sources).size !== sources.length) return false;
  return metadata.mirrorCustodyGrants.every((grant) => grant.acquired === false &&
    sources.includes(grant.partitionId)) && sources.every((id) => {
    if (typeof id !== 'string' || id.length === 0) return false;
    const key = split ? SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION :
      buildMergeSourceParticipantKey(id);
    const row = metadata.participants?.[key];
    return row?.workflowId === metadata.workflowId && row.partitionId === id &&
      row.participantKey === key && row.status === PARTICIPANT_STATUS_NOT_YET_ACKNOWLEDGED;
  });
}

function mayReopenSourceOnRelease(row, metadata, family, state) {
  const active = row.active_partition_version;
  if (!Number.isSafeInteger(active) || active < 1 ||
      active + 1 !== metadata.targetPartitionVersion) return false;
  if (state === PARTITION_TRANSITION_STATE.FAILED) return row.pending_partition_version === null;
  return (row.pending_partition_version === null ||
      row.pending_partition_version === metadata.targetPartitionVersion) &&
    endedBeforeSourceStart(metadata, family, state);
}

function isReleaseActionForState(action, custody, metadata, state) {
  return action === MIRROR_RETENTION_CUSTODY_ACTION.RELEASE ||
    (action === MIRROR_RETENTION_CUSTODY_ACTION.ABORT_RELEASE &&
      (state === PARTITION_TRANSITION_STATE.FAILED ||
        endedBeforeSourceStart(metadata, custody?.family, state)));
}

/**
 * Whether a committed release receipt does not match the terminal workflow
 * record it is acknowledged on.
 * @param {Object} receipt - {partitionId, custody, action, logIndex}.
 * @param {Object} metadata - The record's decoded metadata.
 * @param {string|null} state - The record's state.
 * @return {boolean}
 */
function releaseReceiptMismatches(receipt, metadata, state) {
  const {partitionId, custody, action, logIndex} = receipt;
  return !isReleaseActionForState(action, custody, metadata, state) ||
      !validMirrorCustody(custody) ||
      !(BigInt(logIndex) > 0n) ||
      custody.workflowId !== metadata.workflowId ||
      custody.workflowAttempt !== metadata.workflowAttempt ||
      custody.targetPartitionVersion !== metadata.targetPartitionVersion ||
      !(custody.family === WORKFLOW_FAMILY.SPLIT ? metadata.sourcePartitionId === partitionId :
        metadata.sourcePartitionIds?.includes(partitionId)) ||
      !metadata.mirrorCustodyGrants?.some((grant) =>
        isGrantOfReceipt(grant, receipt) && isReleaseAuthorized(grant, metadata, state));
}

// A change answer that drops an owed grant, or weakens its acquired or
// release mark, while the source's ACK races (the answer is a record).
function dropsOwedGrant(priorMetadata, answer) {
  const grants = priorMetadata?.mirrorCustodyGrants;
  return grants?.length && grants.some((owed) => !answer.metadata?.mirrorCustodyGrants?.some(
    (grant) => grant.partitionId === owed.partitionId && grant.fence === owed.fence &&
      (!owed.acquired || grant.acquired) && (!owed.release || grant.release)));
}

// A change answer that would turn the ended attempt back into executable work.
function reopensEndedAttempt(priorMetadata, answer) {
  return priorMetadata?.mirrorExecutionEnded &&
    answer.metadata?.workflowAttempt === priorMetadata.workflowAttempt &&
    !endsSourceExecutionAttempt(answer.status);
}

// A change answer that ends the source execution attempt while grants are owed.
function endsAttemptOwingGrants(priorMetadata, answer) {
  return priorMetadata?.mirrorCustodyGrants?.length && endsSourceExecutionAttempt(answer.status);
}

// A scheduled retry registers a fresh attempt. The old source's grant stays
// addressable even if the retry is due before RELEASE commits.
function withEndedMirrorExecution(answer) {
  return {...answer, metadata: {...answer.metadata, mirrorExecutionEnded: true}};
}

const MERGE_SOURCE_KEY_PREFIX =
  MERGE_PARTICIPANT_PREFIX.SOURCE_PARTITION + MERGE_PARTICIPANT_KEY_SEPARATOR;

function isSourceParticipantKey(key) {
  return key === SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION ||
    key.startsWith(MERGE_SOURCE_KEY_PREFIX);
}

function hasStartedSourceParticipant(participants) {
  if (!(participants instanceof Map)) return false;
  for (const [key, participant] of participants) {
    if (isSourceParticipantKey(key) &&
        readParticipantCurrentStatus(participant) !== PARTICIPANT_STATUS_NOT_YET_ACKNOWLEDGED) {
      return true;
    }
  }
  return false;
}

// Whether any source partition on this attempt has already acquired mirror
// custody or acknowledged a source execution status (SNAPSHOT_STARTED+). Once
// true, provisioned targets may contain mirrored rows and must be torn down via
// FAILED rather than reused across a DEFERRED/BLOCKED retry.
function hasSourceExecutionStartedOnRecord(workflow) {
  const grants = workflow?.metadata?.mirrorCustodyGrants;
  if (Array.isArray(grants) && grants.some((grant) => grant?.acquired === true)) {
    return true;
  }
  return hasStartedSourceParticipant(workflow?.participants);
}

function promoteStartedExecutionDeferral(workflow, status, delta, incident) {
  const isDeferral = status === PARTITION_TRANSITION_STATE.DEFERRED ||
    status === PARTITION_TRANSITION_STATE.BLOCKED;
  if (!isDeferral || !hasSourceExecutionStartedOnRecord(workflow)) {
    return {status, delta};
  }
  const failureField = PARTITION_TRANSITION_METADATA_FIELD.FAILURE;
  const existingFailure = delta?.[failureField];
  const failure = existingFailure && typeof existingFailure === 'object' ?
    {...existingFailure, retryable: true} :
    {message: incident?.reason || status, retryable: true};
  return {
    status: PARTITION_TRANSITION_STATE.FAILED,
    delta: {...(delta || {}), [failureField]: failure},
  };
}

// One release attempt on `base` (the store's attempt `attempt` of at most
// `maxAttempts`): why it cannot be decided, the receipt's grant already gone
// (`done`), or the record without that grant.
function releaseAttemptOf(base, row, receipt, attempt, maxAttempts) {
  const {custody} = receipt;
  if (!base) return {unresolved: MIRROR_RELEASE_UNRESOLVED.ROW_UNAVAILABLE};
  if (generationOf(base) < generationOf(row)) {
    return {unresolved: MIRROR_RELEASE_UNRESOLVED.GENERATION_BEHIND};
  }
  const current = storedRecordOf(base);
  if (current.workflowId !== custody.workflowId ||
      current.metadata.workflowAttempt !== custody.workflowAttempt ||
      current.metadata.targetPartitionVersion !== custody.targetPartitionVersion) {
    return {unresolved: MIRROR_RELEASE_UNRESOLVED.WORKFLOW_IDENTITY_CHANGED};
  }
  const grant = current.metadata.mirrorCustodyGrants.find((item) =>
    isGrantOfReceipt(item, receipt));
  if (!grant) return {done: true};
  if (!isReleaseAuthorized(grant, current.metadata, current.state)) {
    return {unresolved: MIRROR_RELEASE_UNRESOLVED.RELEASE_AUTHORIZATION_CHANGED};
  }
  if (attempt === maxAttempts) {
    return {unresolved: MIRROR_RELEASE_UNRESOLVED.CONDITIONAL_WRITE_UNCONFIRMED};
  }
  const remaining = current.metadata.mirrorCustodyGrants.filter((item) =>
    !isGrantOfReceipt(item, receipt));
  return {current, remaining};
}

/**
 * The typed error of a committed release the record could not acknowledge.
 * @param {Object} receipt - {partitionId, custody}.
 * @param {string} reason - MIRROR_RELEASE_UNRESOLVED.
 * @param {Object|undefined} observation - The last attempt's observation.
 * @return {Error}
 */
function mirrorReleaseUnresolvedError({partitionId, custody}, reason, observation) {
  return Object.assign(new Error(MIRROR_RELEASE_ACK_ERROR.UNRESOLVED_MESSAGE, {
    cause: observation?.cause,
  }), {
    code: MIRROR_RELEASE_ACK_ERROR.UNRESOLVED_CODE, partitionId, workflowId: custody.workflowId,
    workflowAttempt: custody.workflowAttempt, fence: custody.workflowFenceToken,
    reason, observation,
  });
}

export {
  MIRROR_RELEASE_ACK_ERROR,
  MIRROR_RELEASE_UNRESOLVED,
  dropsOwedGrant,
  endsAttemptOwingGrants,
  mirrorReleaseUnresolvedError, mayReopenSourceOnRelease,
  promoteStartedExecutionDeferral,
  releaseAttemptOf,
  releaseReceiptMismatches,
  reopensEndedAttempt,
  withEndedMirrorExecution,
};
