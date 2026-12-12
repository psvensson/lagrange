import {hasUncertifiedCatchup} from './partition-source-snapshot-checkpoint.js';
import {readParticipantCurrentStatus} from '../workflow/workflow-constants.js';
import {RECORD_CHANGE_REFUSAL} from './managed-workflow-record-store.js';
import {generationOf, storedTransitionOf} from './managed-workflow-record-bytes.js';
import {
  PARTITION_TRANSITION_METADATA_FIELD,
  PARTITION_TRANSITION_STATE,
  PRE_CUTOVER_MERGE_STATES,
  RESUME_TRIGGER,
  WORKFLOW_FAMILY,
} from './partition-constants.js';
import {
  SPLIT_ACK_CATCHUP_SATISFIED_STATUSES,
  SPLIT_PARTICIPANT_PREFIX,
} from './split-ack-constants.js';
import {
  MERGE_ACK_CATCHUP_SATISFIED_STATUSES,
  MERGE_ACK_FAILURE_STATUSES,
  buildMergeSourceParticipantKey,
} from './merge-ack-constants.js';
import {PRE_CUTOVER_SPLIT_STATES, cleanupRecord} from './managed-split-descriptor-cleanup.js';
import {mergeTargetCleanupRecord} from './managed-merge-target-cleanup.js';
/**
 * Owner contract:
 * Owner: a split/merge workflow owner resuming, from the durable record, a
 * whole-group retirement step nobody is driving (owner decision 2026-10-04:
 * the workflow owner owns completion of its own durable step). The step
 * state is already durable - the table's `tables` record (cutover active
 * with the source finished mirroring, or an aborted transition whose
 * never-authoritative targets still have partition rows) plus the frozen
 * member set and the positive answers on each retiring group's participant
 * (group-retirement-members.js) - so an owner that lost its in-memory
 * re-drive (restart) resumes it here.
 * Triggers (events): owner start (the records already in the local view),
 * and every `tables`-record change this owner observes (the view's
 * hydration after a restart, any later write). Ownership acquisition is the
 * workflow's existing durable claim (fence + lease, compare-and-swapped on
 * the record): only the claimant drives, and its fence is what the
 * replicas verify. Every exit of a resume that does not drive:
 *   a live FOREIGN lease (the claim refuses it without a write; the durable
 *   row is re-read after any refused claim) - one timer at THAT lease's
 *   expiry (the ownership protocol's own bound), logged once when armed and
 *   as a spent wait (one wait_bound_spent ERROR through the spent-wait
 *   reporter: what was awaited, the last observed owner and lease) when it
 *   fires on a still-retiring record;
 *   a refused claim with no live foreign lease on the re-read row (the
 *   record moved under the claim: e.g. a driver whose lease lapsed wrote
 *   progress) - ONE immediate re-claim (a change applied to the record at
 *   its turn), at most
 *   once per record version; if that is refused too, one WARN per record
 *   version naming the workflow, the record state and the claim result, and
 *   the next durable record change resumes it (no timer, never a loop);
 *   this owner already resuming or driving the workflow - nothing.
 * Prohibited: a missing row is never treated as completion; nothing here
 * decides retirement (group-retirement-evidence.js does) or completes a
 * step (the workflow's own finalize/teardown does).
 */
import {retiringWorkflowOf} from
  './group-retirement-evidence.js';
import {durableOwnershipClaimOf} from './managed-workflow-ownership-core.js';
import {
  readWaitClock,
  reportWaitBoundSpent,
} from '../logging/wait-bound-spent.js';

const TABLES_TABLE = 'tables';
const DELETE_OPERATION = 'DELETE';
const SETTLED_CLAIM_REFUSALS = Object.freeze(new Set([
  RECORD_CHANGE_REFUSAL.ATTEMPT_MISMATCH,
  RECORD_CHANGE_REFUSAL.TERMINAL,
  RECORD_CHANGE_REFUSAL.RECORD_GONE,
]));
function isAwaitedWorkflowWork(work, workflowId, attempt) {
  if (!work.retiring || work.workflowId !== workflowId) return false;
  return attempt === undefined || work.attempt === attempt;
}

const RESUME_LOG_MSG = Object.freeze({
  RESUMED: 'Group retirement resumed from the durable record by the ' +
    'workflow owner',
  AWAITING_LEASE: 'Group retirement resume awaits a foreign owner\'s ' +
    'live lease; re-scanning once at its expiry',
  CLAIM_REFUSED: 'Group retirement resume: ownership claim refused with ' +
    'no live foreign lease on the durable record; waiting for the next ' +
    'record change',
  FAILED: 'Group retirement resume failed; waiting for the next record ' +
    'change',
});
const AWAITED_FOREIGN_LEASE = 'foreign-lease-expiry';
// The wait for a foreign owner's live lease: spent when the lease expired
// with the record still retiring (that owner stopped driving it).
// ends-on: the foreign owner's workflow record leaves its retiring state
const FOREIGN_LEASE_WAIT = 'awaitForeignLease.leaseExpiresAt';

function resumeKey(workflowId, attempt) {
  return JSON.stringify([workflowId, attempt ?? null]);
}

/**
 * Attach the durable resume to one workflow owner.
 * @param {Object} owner - The split or merge workflow owner (its
 *   groupRetirementRedrive, resolveWorkflowState, recoverWorkflowState,
 *   parsePartitionTransition, getPartitionInfo, listTableInfos,
 *   observeSystemRows, workflowOwnerId, now, logger).
 * @param {Object} spec
 * @param {string} spec.family - WORKFLOW_FAMILY of this owner.
 * @param {Function} spec.claim - (workflowId) => claim result.
 * @param {Function} spec.finalize - (workflowId) => dissolution step.
 * @param {Function} spec.teardown - (workflowId, workflow) => teardown.
 * @param {Object} [spec.scheduler] - {setTimeout, clearTimeout}.
 * @return {Function} resume(tablesRow, trigger) => Promise.
 */
function preCutoverSplitWork(metadata) {
  if (metadata.splitSourceFailure) {
    return {retiring: true, family: WORKFLOW_FAMILY.SPLIT, workflowId: metadata.workflowId,
      retiringPartitionIds: [], attempt: metadata.workflowAttempt,
      failure: metadata.splitSourceFailure};
  }
  const sourceStatus = readParticipantCurrentStatus(
    metadata.participants?.[SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION]);
  return SPLIT_ACK_CATCHUP_SATISFIED_STATUSES.has(sourceStatus) ?
    {retiring: true, family: WORKFLOW_FAMILY.SPLIT, workflowId: metadata.workflowId,
      retiringPartitionIds: [], attempt: metadata.workflowAttempt, cutover: true} :
    null;
}

function splitWorkIn(row) {
  const record = storedTransitionOf(row);
  const metadata = record?.metadata;
  if (!metadata?.sourcePartitionId) return null;
  if (record.state === PARTITION_TRANSITION_STATE.FAILED) {
    const {pendingChildren, pendingSiblings, decisionFence} = cleanupRecord(metadata, row.table_id);
    return {retiring: pendingChildren.length + pendingSiblings.length > 0,
      family: WORKFLOW_FAMILY.SPLIT, aborted: true, workflowId: metadata.workflowId,
      attempt: metadata.workflowAttempt, decisionFence,
      retiringPartitionIds: [...pendingChildren, ...pendingSiblings], manifest: true};
  } else if (PRE_CUTOVER_SPLIT_STATES.has(record.state)) {
    return preCutoverSplitWork(metadata);
  }
  return null;
}

function preCutoverMergeWork(metadata) {
  const sourceStatuses = metadata.sourcePartitionIds.map((partitionId) =>
    readParticipantCurrentStatus(
      metadata.participants?.[buildMergeSourceParticipantKey(partitionId)]));
  const failureStatus = sourceStatuses.find((status) =>
    MERGE_ACK_FAILURE_STATUSES.has(status));
  if (failureStatus) {
    return {retiring: true, family: WORKFLOW_FAMILY.MERGE, workflowId: metadata.workflowId,
      retiringPartitionIds: [], attempt: metadata.workflowAttempt,
      mergeFailureStatus: failureStatus};
  }
  const allCaughtUp = metadata.sourcePartitionIds.length > 0 &&
    sourceStatuses.every((status) => MERGE_ACK_CATCHUP_SATISFIED_STATUSES.has(status));
  const uncertified = hasUncertifiedCatchup(metadata, WORKFLOW_FAMILY.MERGE,
    (key) => metadata.participants?.[key]);
  return allCaughtUp || uncertified ?
    {retiring: true, family: WORKFLOW_FAMILY.MERGE, workflowId: metadata.workflowId,
      retiringPartitionIds: [], attempt: metadata.workflowAttempt, cutover: true} :
    null;
}

function mergeWorkIn(row) {
  const record = storedTransitionOf(row);
  const metadata = record?.metadata;
  if (!Array.isArray(metadata?.sourcePartitionIds)) return null;
  if (record.state === PARTITION_TRANSITION_STATE.FAILED) {
    const {pendingTargets, pendingSiblings = [], decisionFence} =
      mergeTargetCleanupRecord(metadata, row.table_id);
    return {retiring: pendingTargets.length + pendingSiblings.length > 0,
      family: WORKFLOW_FAMILY.MERGE, aborted: true,
      workflowId: metadata.workflowId, attempt: metadata.workflowAttempt, decisionFence,
      retiringPartitionIds: [...pendingSiblings, ...pendingTargets], manifest: true};
  } else if (PRE_CUTOVER_MERGE_STATES.has(record.state)) {
    return preCutoverMergeWork(metadata);
  }
  return null;
}

function manifestMatchesRetiring(family, workflow, retiring) {
  if (!retiring.manifest) return true;
  const cleanup = family === WORKFLOW_FAMILY.SPLIT ?
    workflow?.metadata?.splitDescriptorCleanup :
    workflow?.metadata?.mergeTargetCleanup;
  return workflow?.status === PARTITION_TRANSITION_STATE.FAILED &&
    workflow.metadata.workflowAttempt === retiring.attempt &&
    cleanup?.decisionFence === retiring.decisionFence;
}

function attachGroupRetirementResume(owner, spec) {
  const scheduler = spec.scheduler || globalThis;
  // A failed split/merge owns its cleanup manifest even after descriptors
  // disappear. Before FAILED, a committed split source failure owns the abort.
  const workIn = (row) => {
    const manifestWork = spec.family === WORKFLOW_FAMILY.SPLIT ?
      splitWorkIn(row) :
      (spec.family === WORKFLOW_FAMILY.MERGE ? mergeWorkIn(row) : null);
    if (manifestWork) return manifestWork;
    const retiring = retiringWorkflowOf(row);
    if (!retiring.retiring) return retiring;
    const attempt = storedTransitionOf(row)?.metadata?.workflowAttempt;
    return attempt === undefined ? retiring : {...retiring, attempt};
  };
  const leaseWaits = new Map();
  const leaseWaitKeyByTable = new Map();
  const resuming = new Set();
  const refusedVersions = new Map();
  const reclaimedVersions = new Map();
  const resumedSemanticVersions = new Map();
  let stopped = false;
  let resume = null;
  // A resume that threw (a claim or recovery write failed) is never silent;
  // the next record change resumes it.
  const failed = (error) => owner.logger.warn(RESUME_LOG_MSG.FAILED,
    {error: error?.message || String(error)});
  const clearLeaseWaitKey = (key) => {
    const entry = leaseWaits.get(key);
    if (!entry) return;
    scheduler.clearTimeout(entry.timer);
    leaseWaits.delete(key);
    if (leaseWaitKeyByTable.get(entry.tableKey) === key) {
      leaseWaitKeyByTable.delete(entry.tableKey);
    }
  };
  const clearLeaseWaitForTable = (tableKey, keepKey = null) => {
    const existingKey = leaseWaitKeyByTable.get(tableKey);
    if (existingKey && existingKey !== keepKey) {
      clearLeaseWaitKey(existingKey);
    }
  };
  const awaitForeignLease = (workflowId, workflow, tablesRow, attempt) => {
    const key = resumeKey(workflowId, attempt);
    const tableKey = String(tablesRow?.table_id || '') || key;
    if (stopped || leaseWaits.has(key)) {
      return;
    }
    const latestWork = workIn(currentRecord(owner, tablesRow));
    if (!isAwaitedWorkflowWork(latestWork, workflowId, attempt)) {
      return;
    }
    clearLeaseWaitForTable(tableKey, key);
    const awaited = {ownerId: workflow.workflowOwnerId ?? null,
      leaseExpiresAt: Number(workflow.leaseExpiresAt)};
    owner.logger.info(RESUME_LOG_MSG.AWAITING_LEASE, {workflowId,
      ...awaited});
    const startedAtMs = readWaitClock(owner);
    const boundMs = awaited.leaseExpiresAt - startedAtMs;
    const timer = scheduler.setTimeout(() => {
      clearLeaseWaitKey(key);
      if (stopped) {
        return;
      }
      const record = currentRecord(owner, tablesRow);
      const currentWork = workIn(record);
      const last = durableOwnershipClaimOf(
        owner.parsePartitionTransition?.(record)?.metadata);
      const stillAwaitedWork = isAwaitedWorkflowWork(
        currentWork, workflowId, attempt);
      const leaseUnrenewed = !Number.isFinite(last.leaseExpiresAt) ||
        last.leaseExpiresAt <= readWaitClock(owner);
      if (stillAwaitedWork && leaseUnrenewed) {
        reportWaitBoundSpent(owner.logger, {
          wait: FOREIGN_LEASE_WAIT,
          awaited: AWAITED_FOREIGN_LEASE,
          boundMs,
          elapsedMs: readWaitClock(owner) - startedAtMs,
          lastObserved: () => ({...awaited, lastOwnerId: last.workflowOwnerId ?? null,
            lastLeaseExpiresAt: last.leaseExpiresAt ?? null,
            recordState: record?.partition_transition_state ?? null}),
          scope: {workflowId},
        });
      }
      resume(record, RESUME_TRIGGER.LEASE_EXPIRED).catch(failed);
    }, boundMs);
    timer?.unref?.();
    leaseWaits.set(key, {timer, tableKey});
    leaseWaitKeyByTable.set(tableKey, key);
  };
  const refusedClaim = (workflowId, claim, workflow, tablesRow) => {
    const version = recordVersionOf(tablesRow);
    if (refusedVersions.get(workflowId) === version) {
      return;
    }
    refusedVersions.set(workflowId, version);
    owner.logger.warn(RESUME_LOG_MSG.CLAIM_REFUSED, {workflowId,
      result: claim?.result ?? null,
      recordState: tablesRow?.partition_transition_state ?? null,
      ownerId: workflow?.workflowOwnerId ?? null,
      leaseExpiresAt: workflow?.leaseExpiresAt ?? null});
  };
  const claimed = async (workflowId, attempt) => {
    const key = resumeKey(workflowId, attempt);
    const claim = await spec.claim(workflowId, attempt);
    if (isAcceptedClaim(claim)) {
      clearLeaseWaitKey(key);
    }
    return claim;
  };
  const resolveDurableLeaseHolder = (workflowId, claim) => (
    holdsLiveForeignLease(owner, claim?.workflow) ?
      claim.workflow :
      owner.recoverWorkflowState(workflowId)
  );
  const syncLiveAttemptLease = async (workflowId, tablesRow, attempt) => {
    if (!spec.renew || lineageMatchesRow(owner, workflowId, tablesRow)) {
      return true;
    }
    const renewed = await spec.renew(workflowId, attempt);
    if (isAcceptedClaim(renewed)) return true;
    if (isSettledClaimRefusal(renewed)) return false;
    const durable = resolveDurableLeaseHolder(workflowId, renewed);
    if (holdsLiveForeignLease(owner, durable)) {
      awaitForeignLease(workflowId, durable, tablesRow, attempt);
      return false;
    }
    refusedClaim(workflowId, renewed, durable, currentRecord(owner, tablesRow));
    return false;
  };
  const attemptFreshClaim = async (workflowId, tablesRow, attempt) => {
    const claim = await claimed(workflowId, attempt);
    if (isAcceptedClaim(claim)) return {accepted: true, waitHandled: true, claim};
    if (isSettledClaimRefusal(claim)) return {accepted: false, waitHandled: true, claim};
    const durable = resolveDurableLeaseHolder(workflowId, claim);
    if (holdsLiveForeignLease(owner, durable)) {
      awaitForeignLease(workflowId, durable, tablesRow, attempt);
      return {accepted: false, waitHandled: true, claim, durable};
    }
    return {accepted: false, waitHandled: false, claim, durable};
  };
  // Whether this owner holds (or just claimed) the workflow; otherwise the
  // wait it took (a foreign lease's expiry, or the next record change).
  const holdOrClaim = async (workflowId, tablesRow, attempt) => {
    const observedRow = freshestRowOf(owner, workflowId, tablesRow);
    const observedTransition = storedTransitionOf(observedRow);
    if (observedTransition?.metadata?.workflowId !== workflowId) {
      return false;
    }
    const observedClaim = durableOwnershipClaimOf(observedTransition.metadata);
    if (holdsLiveForeignLease(owner, observedClaim)) {
      awaitForeignLease(workflowId, observedClaim, observedRow, attempt);
      return false;
    }
    const workflow = owner.resolveWorkflowState(workflowId);
    if (!workflow?.workflowId) return false;
    if (ownsLiveAttemptLease(owner, workflow, attempt)) {
      return syncLiveAttemptLease(workflowId, observedRow, attempt);
    }
    if (holdsLiveForeignLease(owner, workflow)) {
      awaitForeignLease(workflowId, workflow, observedRow, attempt);
      return false;
    }
    let outcome = await attemptFreshClaim(workflowId, observedRow, attempt);
    if (outcome.waitHandled) return outcome.accepted;
    const version = recordVersionOf(currentRecord(owner, observedRow));
    if (reclaimedVersions.get(workflowId) !== version) {
      reclaimedVersions.set(workflowId, version);
      outcome = await attemptFreshClaim(workflowId, observedRow, attempt);
      if (outcome.waitHandled) return outcome.accepted;
    }
    refusedClaim(workflowId, outcome.claim, outcome.durable, currentRecord(owner, observedRow));
    return false;
  };
  resume = async (tablesRow, trigger) => {
    if (stopped) {
      return false;
    }
    const retiring = workIn(tablesRow);
    const key = resumeKey(retiring.workflowId, retiring.attempt);
    const semanticKey = String(tablesRow?.table_id || '') || key;
    if (!retiring.retiring) {
      resumedSemanticVersions.delete(semanticKey);
      clearLeaseWaitForTable(semanticKey);
      return false;
    }
    clearLeaseWaitForTable(semanticKey, key);
    if (!isResumable(owner, spec.family, retiring) || resuming.has(key)) {
      return false;
    }
    const semanticVersion = semanticRecordFingerprintOf(tablesRow);
    if (isRedundantTrackedRecordChange(
      owner, trigger, retiring, resumedSemanticVersions.get(semanticKey), semanticVersion,
    )) {
      return false;
    }
    const workflowId = retiring.workflowId;
    resuming.add(key);
    try {
      if (!await holdOrClaim(workflowId, tablesRow, retiring.attempt)) {
        return false;
      }
      resumedSemanticVersions.set(
        semanticKey,
        semanticRecordFingerprintOf(freshestRowOf(owner, workflowId, tablesRow)),
      );
      owner.logger.warn(RESUME_LOG_MSG.RESUMED, {workflowId, trigger,
        retiringPartitionIds: retiring.retiringPartitionIds});
      const result = await owner.groupRetirementRedrive.exclusive(`resume:${workflowId}`, () => {
        const workflow = owner.resolveWorkflowState(workflowId);
        if (retiring.failure) return owner.abortSplitOnSourceFailure(workflowId, retiring.failure);
        if (retiring.mergeFailureStatus) {
          return owner.abortMergeOnSourceFailure(workflowId, retiring.mergeFailureStatus);
        }
        if (retiring.cutover) {
          return spec.cutover ? spec.cutover(workflowId) : false;
        }
        if (!manifestMatchesRetiring(spec.family, workflow, retiring)) return false;
        return retiring.aborted ? spec.teardown(workflowId, workflow) : spec.finalize(workflowId);
      }, {attempt: retiring.attempt});
      resumedSemanticVersions.set(
        semanticKey,
        semanticRecordFingerprintOf(freshestRowOf(owner, workflowId, tablesRow)),
      );
      return result;
    } finally {
      resuming.delete(key);
    }
  };
  const unsubscribe = owner.observeSystemRows?.((tableName, operation, row) => {
    if (!stopped && tableName === TABLES_TABLE && operation !== DELETE_OPERATION) {
      resume(row, RESUME_TRIGGER.RECORD_CHANGED).catch(failed);
    }
  }) || null;
  resume.stop = () => {
    stopped = true;
    unsubscribe?.();
    for (const entry of leaseWaits.values()) {
      scheduler.clearTimeout(entry.timer);
    }
    leaseWaits.clear();
    leaseWaitKeyByTable.clear();
    resumedSemanticVersions.clear();
  };
  // The owner-start scan reads the view; a view that cannot list its
  // records yet (construction before hydration) is a logged failure, and
  // the next record change resumes it.
  let startRecords = [];
  try {
    startRecords = owner.listTableInfos?.() || [];
  } catch (error) {
    failed(error);
  }
  for (const tableInfo of startRecords) {
    Promise.resolve()
      .then(() => resume(tableInfo, RESUME_TRIGGER.OWNER_START))
      .catch(failed);
  }
  return resume;
}

// A retiring record of this owner's family that nobody here drives yet, and
// (aborted) whose targets still have partition rows.
function isResumable(owner, family, retiring) {
  if (!retiring.retiring || retiring.family !== family ||
      owner.groupRetirementRedrive.isDriving(retiring.workflowId, retiring.attempt)) {
    return false;
  }
  return retiring.manifest || !retiring.aborted || retiring.retiringPartitionIds.some((id) =>
    owner.getPartitionInfo(id));
}

function ownsLiveLease(owner, workflow) {
  return workflow.workflowOwnerId === owner.workflowOwnerId &&
    Number(workflow.leaseExpiresAt) > owner.now();
}

// This owner holds a live lease on the workflow, for the resumed attempt when
// one is named.
function ownsLiveAttemptLease(owner, workflow, attempt) {
  return ownsLiveLease(owner, workflow) &&
    (attempt === undefined || workflow.metadata?.workflowAttempt === attempt);
}

function isAcceptedClaim(claim) {
  return claim?.accepted === true;
}

// The claim was refused because the record is already terminal, gone, or
// belongs to another workflow attempt.
function isSettledClaimRefusal(claim) {
  return SETTLED_CLAIM_REFUSALS.has(claim?.result);
}

// Another incarnation holds a lease with a finite expiry still ahead.
function holdsLiveForeignLease(owner, workflow) {
  const expiresAt = Number(workflow?.leaseExpiresAt);
  return Boolean(workflow?.workflowOwnerId) &&
    workflow.workflowOwnerId !== owner.workflowOwnerId &&
    Number.isFinite(expiresAt) && expiresAt > owner.now();
}

// One durable record version: its serialized transition metadata (every
// write of the record changes it).
function recordVersionOf(tablesRow) {
  return String(tablesRow?.partition_transition_metadata ?? '');
}

function lineageMatchesRow(owner, workflowId, tablesRow) {
  const lineage = owner.workflowRecordLineages?.get?.(workflowId);
  return Boolean(lineage) &&
    recordVersionOf(lineage) === recordVersionOf(tablesRow) &&
    String(lineage.partition_transition_state ?? '') ===
      String(tablesRow?.partition_transition_state ?? '');
}

// Semantic record fingerprint excluding workflowLeaseExpiresAt so an owner's
// own lease renewal write does not self-trigger an infinite RECORD_CHANGED
// feedback loop on an exhausted tracked retirement entry.
function semanticRecordFingerprintOf(tablesRow) {
  const raw = recordVersionOf(tablesRow);
  const prefix = `${String(tablesRow?.partition_transition_state ?? '')}|` +
    `${String(tablesRow?.active_partition_version ?? '')}|` +
    `${String(tablesRow?.pending_partition_version ?? '')}|`;
  if (!raw) {
    return prefix;
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      delete parsed[PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_LEASE_EXPIRES_AT];
      return prefix + JSON.stringify(parsed);
    }
  } catch {
    return prefix + raw;
  }
  return prefix + raw;
}

function isRedundantTrackedRecordChange(
  owner, trigger, retiring, lastSemanticVersion, currentSemanticVersion,
) {
  if (trigger !== RESUME_TRIGGER.RECORD_CHANGED ||
      lastSemanticVersion !== currentSemanticVersion) {
    return false;
  }
  if (owner.groupRetirementRedrive?.tracks?.(retiring.workflowId, retiring.attempt) === true) {
    return true;
  }
  const workflow = owner.resolveWorkflowState?.(retiring.workflowId);
  return Boolean(workflow?.workflowId) &&
    ownsLiveAttemptLease(owner, workflow, retiring.attempt);
}

function currentRecord(owner, tablesRow) {
  const tableId = String(tablesRow?.table_id || '');
  return (owner.listTableInfos?.() || []).find((row) =>
    String(row?.table_id || '') === tableId) || tablesRow;
}

function freshestRowOf(owner, workflowId, tablesRow) {
  const candidates = [
    owner.workflowRecordLineages?.get?.(workflowId) || null,
    currentRecord(owner, tablesRow),
    tablesRow,
  ].filter(Boolean);
  let best = candidates[0] || tablesRow;
  for (let i = 1; i < candidates.length; i += 1) {
    if (generationOf(candidates[i]) > generationOf(best)) {
      best = candidates[i];
    }
  }
  return best;
}

export {attachGroupRetirementResume};
