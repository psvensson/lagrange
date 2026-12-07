import {SIBLING_DESCRIPTOR_ACTION, isSiblingDescriptorReceiptFor} from './partition-sibling-descriptor-effect.js';
import {siblingIntent} from './managed-split-sibling-plan.js';
import {isSplitDescriptorReceiptFor} from './partition-split-descriptor-command.js';
// TABLES owns permission to supersede a failed split. PARTITIONS owns the
// terminal disposition of each descriptor command. The registration attempt
// identifies those commands across lease changes. The decision fence is the
// fence at which TABLES first committed FAILED and never follows a new lease.
import {
  PARTITION_TRANSITION_METADATA_FIELD,
  PARTITION_TRANSITION_STATE as STATE,
} from './partition-constants.js';
import {SPLIT_PARTICIPANT_PREFIX, SPLIT_ACK_FAILURE_STATUSES} from './split-ack-constants.js';

const PRE_CUTOVER_SPLIT_STATES = new Set([
  STATE.ADMISSION_PENDING, STATE.SPLIT_PREPARING, STATE.SPLIT_BACKFILLING,
  STATE.SPLIT_CATCHUP,
]);
const DESCRIPTOR_CLEANUP_PENDING = 'split-descriptor-cleanup-pending';
const SPLIT_FAILURE_PENDING = 'split-source-failure-pending';
const INVALID_CLEANUP_RECORD = 'split-descriptor-cleanup-record-invalid';
const FINALIZE_CHILD_ACTION = 'finalizeChild';

function invalidCleanupRecord(workflowId) {
  return Object.assign(new Error(`Invalid split descriptor cleanup record for ${workflowId}`),
    {code: INVALID_CLEANUP_RECORD});
}

function distinctIds(ids) {
  return Array.isArray(ids) && ids.every((id) => typeof id === 'string' && id.length > 0) &&
    new Set(ids).size === ids.length;
}

function isAscendingAttempts(attempts, maxAttempt) {
  if (!Array.isArray(attempts) || attempts.length === 0) return false;
  let previous = 0;
  for (const attempt of attempts) {
    if (!Number.isSafeInteger(attempt) || attempt <= previous || attempt > maxAttempt) {
      return false;
    }
    previous = attempt;
  }
  return true;
}

function childAttemptsOf(metadata, partitionId) {
  const maxAttempt = metadata?.[PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ATTEMPT];
  if (!Number.isSafeInteger(maxAttempt) || maxAttempt < 1) {
    throw invalidCleanupRecord(metadata?.workflowId);
  }
  const map = metadata.splitIssuedChildAttempts;
  if (map === undefined) {
    return [maxAttempt];
  }
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    throw invalidCleanupRecord(metadata?.workflowId);
  }
  const attempts = map[partitionId];
  if (!isAscendingAttempts(attempts, maxAttempt)) {
    throw invalidCleanupRecord(metadata?.workflowId);
  }
  return attempts;
}

function carriedSplitIssuedState(stored) {
  if (stored?.state === STATE.FAILED || !stored?.metadata?.sourcePartitionId) {
    return {
      splitIssuedChildren: [],
      splitIssuedChildAttempts: {},
      splitIssuedSiblings: [],
    };
  }
  const priorChildren = Array.isArray(stored.metadata.splitIssuedChildren) ?
    stored.metadata.splitIssuedChildren : [];
  const splitIssuedChildAttempts = {};
  for (const id of priorChildren) {
    splitIssuedChildAttempts[id] = [...childAttemptsOf(stored.metadata, id)];
  }
  const priorSiblings = Array.isArray(stored.metadata.splitIssuedSiblings) ?
    [...stored.metadata.splitIssuedSiblings] : [];
  return {
    splitIssuedChildren: [...priorChildren],
    splitIssuedChildAttempts,
    splitIssuedSiblings: priorSiblings,
  };
}

function withIssuedSplitChildren(metadata, childIds, attempt) {
  const priorChildren = Array.isArray(metadata?.splitIssuedChildren) ?
    metadata.splitIssuedChildren : [];
  const splitIssuedChildren = [...priorChildren];
  const splitIssuedChildAttempts = {};
  for (const id of priorChildren) {
    splitIssuedChildAttempts[id] = [...childAttemptsOf(metadata, id)];
  }
  for (const id of childIds) {
    if (!splitIssuedChildren.includes(id)) {
      splitIssuedChildren.push(id);
    }
    const prior = splitIssuedChildAttempts[id] || [];
    splitIssuedChildAttempts[id] = prior.includes(attempt) ?
      prior : [...prior, attempt].sort((left, right) => left - right);
  }
  return {splitIssuedChildren, splitIssuedChildAttempts};
}

// Only the source partition's failure of a split before cutover authorizes
// failing that split.
function isPreCutoverSourceFailure(workflow, key, status) {
  return key === SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION &&
    SPLIT_ACK_FAILURE_STATUSES.has(status) && PRE_CUTOVER_SPLIT_STATES.has(workflow.status);
}

// The authorization such an acknowledgement carries.
function sourceFailureAuthorization(workflow, key, status, fence) {
  return {workflowId: workflow.workflowId, workflowAttempt: workflow.metadata.workflowAttempt,
    participantKey: key, status, fenceToken: fence};
}

function sameSourceFailure(left, right) {
  return Boolean(left && right && left.workflowId === right.workflowId &&
    left.workflowAttempt === right.workflowAttempt &&
    left.participantKey === right.participantKey &&
    left.fenceToken === right.fenceToken && left.status === right.status);
}

function childIntent(tableId, workflowId, workflowAttempt, partitionId) {
  return {action: FINALIZE_CHILD_ACTION, tableId, workflowId, workflowAttempt, partitionId};
}

function terminalSubjects(metadata, tableId) {
  if (!distinctIds(metadata.splitIssuedChildren) || !Array.isArray(metadata.splitIssuedSiblings)) {
    throw invalidCleanupRecord(metadata.workflowId);
  }
  const intents = new Map();
  for (const id of metadata.splitIssuedChildren) {
    const attempts = childAttemptsOf(metadata, id);
    intents.set(id, attempts.map((attempt) =>
      childIntent(tableId, metadata.workflowId, attempt, id)));
  }
  for (const subject of metadata.splitIssuedSiblings) {
    const intent = siblingIntent(tableId, metadata, subject,
      SIBLING_DESCRIPTOR_ACTION.FINALIZE);
    if (!intent || intents.has(intent.partitionId)) throw invalidCleanupRecord(metadata.workflowId);
    intents.set(intent.partitionId, [intent]);
  }
  if (intents.has(metadata.sourcePartitionId)) throw invalidCleanupRecord(metadata.workflowId);
  return intents;
}

function matchesTerminalReceipt(receipt, intent) {
  if (!intent) return false;
  return intent.action === SIBLING_DESCRIPTOR_ACTION.FINALIZE ?
    isSiblingDescriptorReceiptFor(receipt, intent) : isSplitDescriptorReceiptFor(receipt, intent);
}

function matchingTerminalIntent(subjects, partitionId, receipt) {
  const list = subjects.get(partitionId);
  if (!Array.isArray(list)) return null;
  for (const intent of list) {
    if (matchesTerminalReceipt(receipt, intent)) return intent;
  }
  return null;
}

// Whether the descriptor-cleanup manifest a FAILED split recorded does not fit
// this table and attempt.
function isMalformedCleanupManifest(manifest, metadata, tableId) {
  return !manifest || !Number.isSafeInteger(metadata.workflowAttempt) ||
    metadata.workflowAttempt < 1 ||
    manifest.tableId !== tableId || manifest.workflowAttempt !== metadata.workflowAttempt ||
    !Number.isSafeInteger(manifest.decisionFence) ||
    manifest.decisionFence < manifest.workflowAttempt ||
    !distinctIds(manifest.pendingChildren) || !distinctIds(manifest.pendingSiblings) ||
    !Array.isArray(manifest.receipts);
}

function validatePendingMembers(subjects, childSet, manifest, workflowId) {
  for (const id of manifest.pendingChildren) {
    if (!childSet.has(id)) throw invalidCleanupRecord(workflowId);
  }
  for (const id of manifest.pendingSiblings) {
    const list = subjects.get(id);
    if (!list || list[0].action !== SIBLING_DESCRIPTOR_ACTION.FINALIZE) {
      throw invalidCleanupRecord(workflowId);
    }
  }
}

function consumeManifestReceipts(subjects, receipts, workflowId) {
  const owed = new Map([...subjects.entries()].map(([id, list]) => [id, [...list]]));
  for (const receipt of receipts) {
    const list = owed.get(receipt?.partitionId);
    const matchedIndex = list ?
      list.findIndex((intent) => matchesTerminalReceipt(receipt, intent)) : -1;
    if (matchedIndex === -1) throw invalidCleanupRecord(workflowId);
    list.splice(matchedIndex, 1);
  }
  return owed;
}

function assertPendingMatchesOwed(owed, childSet, manifest, workflowId) {
  const pendingChildSet = new Set(manifest.pendingChildren);
  const pendingSiblingSet = new Set(manifest.pendingSiblings);
  for (const [id, remainingIntents] of owed) {
    const isPending = childSet.has(id) ? pendingChildSet.has(id) : pendingSiblingSet.has(id);
    if (isPending !== (remainingIntents.length > 0)) {
      throw invalidCleanupRecord(workflowId);
    }
  }
}

function cleanupRecord(metadata, tableId) {
  const manifest = metadata.splitDescriptorCleanup;
  if (isMalformedCleanupManifest(manifest, metadata, tableId)) {
    throw invalidCleanupRecord(metadata.workflowId);
  }
  const subjects = terminalSubjects(metadata, tableId);
  const childSet = new Set(metadata.splitIssuedChildren);
  validatePendingMembers(subjects, childSet, manifest, metadata.workflowId);
  const owed = consumeManifestReceipts(subjects, manifest.receipts, metadata.workflowId);
  assertPendingMatchesOwed(owed, childSet, manifest, metadata.workflowId);
  return manifest;
}

function pendingChildAttempts(metadata, tableId, partitionId) {
  const manifest = cleanupRecord(metadata, tableId);
  const intents = terminalSubjects(metadata, tableId).get(partitionId) || [];
  return intents
    .filter((intent) => !manifest.receipts.some((receipt) =>
      matchesTerminalReceipt(receipt, intent)))
    .map((intent) => intent.workflowAttempt);
}

function splitCleanupRefusal(state, metadata, tableId) {
  if (!metadata?.sourcePartitionId) return null;
  if (state !== STATE.FAILED) return metadata.splitSourceFailure ? SPLIT_FAILURE_PENDING : null;
  const {pendingChildren, pendingSiblings} = cleanupRecord(metadata, tableId);
  const hasPending = pendingChildren.length > 0 || pendingSiblings.length > 0;
  return hasPending ? DESCRIPTOR_CLEANUP_PENDING : null;
}

// Applied to every record change entering FAILED, including execution errors
// before the source worker starts. Every authorized child might have been issued.
function withSplitCleanupDecision(current, next) {
  if (!current?.metadata?.sourcePartitionId || current.status === STATE.FAILED ||
      next.status !== STATE.FAILED) return next;
  const issued = current.metadata.splitIssuedChildren;
  terminalSubjects(current.metadata, current.tableId);
  return {...next, metadata: {...next.metadata, splitDescriptorCleanup: {
    tableId: current.tableId, workflowAttempt: current.metadata.workflowAttempt,
    decisionFence: current.fenceToken,
    pendingChildren: [...issued],
    pendingSiblings: current.metadata.splitIssuedSiblings.map((item) => item.partitionId),
    receipts: [],
  }}};
}

export {
  PRE_CUTOVER_SPLIT_STATES, SPLIT_FAILURE_PENDING, carriedSplitIssuedState,
  childIntent, cleanupRecord, isPreCutoverSourceFailure,
  matchingTerminalIntent, matchesTerminalReceipt, pendingChildAttempts,
  sameSourceFailure, sourceFailureAuthorization, splitCleanupRefusal,
  terminalSubjects, withIssuedSplitChildren, withSplitCleanupDecision,
};
