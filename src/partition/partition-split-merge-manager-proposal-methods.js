/**
 * Outstanding durable split proposals: the manager is the one re-driver.
 *
 * A split that admission refuses (BLOCKED / DEFERRED) is already recorded
 * durably by the split workflow: a retryable split transition on the
 * tables row naming the source partition, with retry.attemptCount and
 * retry.nextAttemptAt. That record IS the request. The durable record does
 * not say who made it (an explicit engine.executeManagedSplit call or this
 * manager on a threshold), so:
 *  - a proposal THIS manager originated on the policy in this process
 *    lifetime is re-driven only through the policy: the threshold loop
 *    re-proposes it while it still qualifies, and it is not re-driven once
 *    its trigger is gone;
 *  - every other proposal (explicit, or the policy's from before a
 *    restart, which the record cannot tell apart) is re-driven regardless
 *    of the split thresholds. Telling those apart needs a durable origin
 *    marker (requestedBy: explicit|policy) in the transition metadata,
 *    which the split workflow (the record's writer) owns.
 * The re-drive:
 *  - when the record's own retry is due and this node leads the source
 *    (the workflow refuses an attempt before nextAttemptAt);
 *  - woken by the events that change it: the tables-row write of the
 *    proposal and the source partition's leader-row change (the table
 *    creation service's cache listener requests an evaluation), and, for
 *    a not-yet-due record, by the manager's deferred-retry scheduler at the
 *    record's nextAttemptAt;
 *  - at most OUTSTANDING_SPLIT_MAX_ATTEMPTS attempts; then the spent bound
 *    is reported once per workflow and the record stays as the visible
 *    durable state (no silent drop, no endless retry).
 * A record whose source the split owner refuses (a system-table partition;
 * only a direct call before that refusal can have written one) is never
 * selected: it is reported once per workflow and stays as the visible
 * durable custody, unwritten, uncleared and outside the split budget.
 */

import {reportWaitBoundSpent} from '../logging/wait-bound-spent.js';
import {QUERY_ERROR_MSG} from '../query/query-constants.js';
import {
  PARTITION_TRANSITION_METADATA_FIELD,
  PARTITION_TRANSITION_STATE,
  SPLIT_MERGE_DEFAULT,
  SPLIT_MERGE_LOG_MSG,
  SPLIT_MERGE_REASON,
} from './partition-constants.js';
import {
  isRetryableManagedSplitTransition,
  resolveManagedTransitionDeferral,
} from './managed-split-retry-policy.js';
import {WORKFLOW_CLAIM_RESULT} from '../workflow/workflow-constants.js';
import {refusesSplitSource} from './system-partition-split-refusal.js';

const LOCAL_STR_FUNCTION = 'function';
const LOCAL_STR_OBJECT = 'object';
const LOCAL_STR_CONSTRUCTOR = 'constructor';
const PRE_CUTOVER_SPLIT_STATES = Object.freeze(new Set([
  PARTITION_TRANSITION_STATE.ADMISSION_PENDING,
  PARTITION_TRANSITION_STATE.SPLIT_PREPARING,
]));

/**
 * Describe the outstanding durable split proposal one tables row carries,
 * if any: a retryable split transition (one source partition; a merge
 * names several) per the one retryable-transition classifier.
 * @param {Object} transition - Parsed {state, metadata} of the tables row.
 * @param {Object} context - {tableId, nowMs}.
 * @return {Object|null} Proposal descriptor (without localLeader).
 */
function shouldSkipPolicySplitRedrive(
  policySplitSources,
  partitionId,
  proposal,
  includePolicyContinuations,
  requirePersistedSplitPlan,
) {
  if (requirePersistedSplitPlan && proposal.hasPersistedSplitPlan !== true) {
    return true;
  }
  if (!policySplitSources.has(partitionId)) {
    return false;
  }
  return !(
    includePolicyContinuations &&
    proposal.hasPersistedSplitPlan === true
  );
}

function resolveOneOutstandingSplitRedrive(
  manager,
  proposal,
  listedPartitionIds,
  includePolicyContinuations,
  requirePersistedSplitPlan,
) {
  const partitionId = proposal?.partitionId;
  if (!partitionId || proposal.localLeader !== true) {
    return null;
  }
  if (refusesSplitSource(partitionId)) {
    manager.reportRefusedOutstandingSplitProposal(proposal);
    return null;
  }
  if (manager.isOutstandingSplitProposalSpent(proposal)) {
    manager.reportOutstandingSplitProposalSpent(proposal);
    return null;
  }
  if (proposal.retryDue !== true) {
    manager.scheduleDeferredManagedSplitRetry(partitionId, {
      retry: {nextAttemptAt: proposal.nextAttemptAt},
    });
    return null;
  }
  if (
    !listedPartitionIds.has(partitionId) ||
    shouldSkipPolicySplitRedrive(
      manager.policySplitSources,
      partitionId,
      proposal,
      includePolicyContinuations,
      requirePersistedSplitPlan,
    )
  ) {
    return null;
  }
  manager.logger.info(SPLIT_MERGE_LOG_MSG.OUTSTANDING_SPLIT_REDRIVEN, {
    partitionId,
    workflowId: proposal.workflowId || null,
    state: proposal.state || null,
    attemptCount: Number(proposal.attemptCount) || 0,
    reason: SPLIT_MERGE_REASON.OUTSTANDING_SPLIT_PROPOSAL,
  });
  return partitionId;
}

function hasPersistedSplitPlanMetadata(metadata) {
  const rawSplitKey = metadata?.[PARTITION_TRANSITION_METADATA_FIELD.SPLIT_KEY];
  const targetIds =
    metadata?.[PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_IDS];
  const validTargets = Array.isArray(targetIds) &&
    targetIds.length === 2 &&
    Boolean(targetIds[0]) &&
    Boolean(targetIds[1]);
  return rawSplitKey !== null && rawSplitKey !== undefined && validTargets;
}

function resolveProposalBlockingReasons(metadata) {
  const admission = metadata[PARTITION_TRANSITION_METADATA_FIELD.ADMISSION];
  return Array.isArray(admission?.blockingReasons) ?
    [...admission.blockingReasons] :
    [];
}

function isAbandonablePreCutoverMetadata(metadata) {
  if (!metadata || typeof metadata !== LOCAL_STR_OBJECT) {
    return false;
  }
  if (metadata.splitSourceFailure) {
    return false;
  }
  return !Array.isArray(metadata.mirrorCustodyGrants) ||
    metadata.mirrorCustodyGrants.length === 0;
}

function isOwnedByLocalWorkflow(metadata, localWorkflowOwnerId) {
  const recordOwnerId = String(
    metadata[PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_OWNER_ID] || '',
  );
  return Boolean(
    localWorkflowOwnerId && recordOwnerId &&
    recordOwnerId === localWorkflowOwnerId,
  );
}

function resolveActiveForeignLeaseExpiresAt(metadata, nowMs, localWorkflowOwnerId) {
  if (isOwnedByLocalWorkflow(metadata, localWorkflowOwnerId)) {
    return NaN;
  }
  const leaseExpiresAt = Number(
    metadata[PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_LEASE_EXPIRES_AT],
  );
  return Number.isFinite(leaseExpiresAt) && leaseExpiresAt > nowMs ?
    leaseExpiresAt :
    NaN;
}

function resolveTransitionStateName(transition) {
  return String(transition?.state || transition?.transitionState || '');
}

function resolveForeignPreCutoverDeferral(transition, context) {
  const nowMs = context?.nowMs;
  if (!PRE_CUTOVER_SPLIT_STATES.has(resolveTransitionStateName(transition)) ||
      !Number.isFinite(nowMs) ||
      !isAbandonablePreCutoverMetadata(transition?.metadata)) {
    return null;
  }
  const leaseExpiresAt = resolveActiveForeignLeaseExpiresAt(
    transition.metadata, nowMs, String(context?.localWorkflowOwnerId || ''));
  if (!Number.isFinite(leaseExpiresAt)) {
    return null;
  }
  return Object.freeze({
    reason: WORKFLOW_CLAIM_RESULT.ACTIVE_OWNER,
    nextAttemptAt: new Date(leaseExpiresAt).toISOString(),
  });
}

function resolveProposalSchedule(transition, retry, context) {
  const deferral = resolveManagedTransitionDeferral(transition, {
    nowMs: context?.nowMs,
    tableId: context?.tableId ?? null,
    localWorkflowOwnerId: context?.localWorkflowOwnerId ?? null,
  }) || resolveForeignPreCutoverDeferral(transition, context);
  const deferred = deferral !== null;
  return {
    nextAttemptAt: deferred ? deferral.nextAttemptAt : (retry.nextAttemptAt || null),
    retryDue: !deferred && resolveProposalRetryDue(retry.nextAttemptAt, context?.nowMs),
    deferralReason: deferred ? deferral.reason : null,
  };
}

function describeOutstandingSplitProposal(transition, context) {
  const partitionId = resolveOutstandingSplitSourceId(transition, context);
  if (!partitionId) {
    return null;
  }
  const metadata = transition.metadata;
  const retry = metadata[PARTITION_TRANSITION_METADATA_FIELD.RETRY] || {};
  const schedule = resolveProposalSchedule(transition, retry, context);
  return {
    partitionId,
    tableId: context.tableId || null,
    workflowId:
      metadata[PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ID] || null,
    state: transition.state,
    attemptCount: Number(retry.attemptCount) || 0,
    ...schedule,
    hasPersistedSplitPlan: hasPersistedSplitPlanMetadata(metadata),
    blockingReasons: resolveProposalBlockingReasons(metadata),
  };
}

/**
 * The source partition id of a retryable split transition (or a foreign-leased
 * abandonable pre-cutover split transition awaiting lease expiry), else null.
 * @param {Object|null} transition - Parsed {state, metadata}.
 * @param {Object|null} [context=null] - {nowMs, localWorkflowOwnerId}.
 * @return {string|null}
 */
function resolveOutstandingSplitSourceId(transition, context = null) {
  const metadata = transition?.metadata;
  if (!metadata || typeof metadata !== LOCAL_STR_OBJECT) {
    return null;
  }
  const nowMs = context?.nowMs ?? null;
  if (!isRetryableManagedSplitTransition(transition, nowMs) &&
      resolveForeignPreCutoverDeferral(transition, context) === null) {
    return null;
  }
  const partitionId =
    metadata[PARTITION_TRANSITION_METADATA_FIELD.SOURCE_PARTITION_ID];
  return partitionId ? String(partitionId) : null;
}

/**
 * Whether a proposal's retry is due. A record without a parseable schedule
 * is due.
 * @param {string|undefined} nextAttemptAt - Persisted schedule.
 * @param {number} nowMs - Clock reading.
 * @return {boolean}
 */
function resolveProposalRetryDue(nextAttemptAt, nowMs) {
  const nextAttemptAtMs = Date.parse(String(nextAttemptAt || ''));
  return !Number.isFinite(nextAttemptAtMs) || nextAttemptAtMs <= nowMs;
}

const OUTSTANDING_SPLIT_PROPOSAL_WAIT = Object.freeze({
  wait: 'outstanding_split_proposal_attempts',
  awaited: 'split admission of the outstanding durable split proposal',
});

class PartitionSplitMergeManagerProposalMethods {
  /**
   * Load the outstanding durable split proposals.
   * @return {Promise<Array<Object>>} Proposal descriptors.
   * @private
   */
  async loadOutstandingSplitProposals() {
    if (typeof this.listOutstandingSplitProposals !== LOCAL_STR_FUNCTION) {
      return [];
    }
    const proposals = await this.listOutstandingSplitProposals();
    return Array.isArray(proposals) ? proposals : [];
  }

  /**
   * Whether one proposal has spent its attempt bound.
   * @param {Object} proposal - Proposal descriptor.
   * @return {boolean}
   * @private
   */
  isOutstandingSplitProposalSpent(proposal) {
    return Number(proposal?.attemptCount) >=
      SPLIT_MERGE_DEFAULT.OUTSTANDING_SPLIT_MAX_ATTEMPTS;
  }

  /**
   * Report one spent proposal (folded per workflow by the reporter).
   * @param {Object} proposal - Proposal descriptor.
   * @return {void}
   * @private
   */
  reportOutstandingSplitProposalSpent(proposal) {
    reportWaitBoundSpent(this.logger, {
      ...OUTSTANDING_SPLIT_PROPOSAL_WAIT,
      boundMs: null,
      subject: proposal.workflowId || proposal.partitionId,
      lastObserved: () => ({
        state: proposal.state || null,
        attemptCount: Number(proposal.attemptCount) || 0,
        maxAttempts: SPLIT_MERGE_DEFAULT.OUTSTANDING_SPLIT_MAX_ATTEMPTS,
        blockingReasons: Array.isArray(proposal.blockingReasons) ?
          proposal.blockingReasons :
          [],
        nextAttemptAt: proposal.nextAttemptAt || null,
      }),
      scope: {
        nodeId: this.nodeId,
        partitionId: proposal.partitionId,
        tableId: proposal.tableId || null,
        workflowId: proposal.workflowId || null,
      },
    });
  }

  /**
   * Report one outstanding split record whose source the split owner
   * refuses, once per workflow: the record is held as visible custody.
   * @param {Object} proposal - Proposal descriptor.
   * @return {void}
   * @private
   */
  reportRefusedOutstandingSplitProposal(proposal) {
    const subject = proposal.workflowId || proposal.partitionId;
    if (this.reportedRefusedSplitSubjects.has(subject)) {
      return;
    }
    this.reportedRefusedSplitSubjects.add(subject);
    this.logger.warn(SPLIT_MERGE_LOG_MSG.OUTSTANDING_SPLIT_REFUSED, {
      partitionId: proposal.partitionId,
      tableId: proposal.tableId || null,
      workflowId: proposal.workflowId || null,
      state: proposal.state || null,
      reason: QUERY_ERROR_MSG.TABLE_SPLIT_SYSTEM_PARTITION,
    });
  }

  /**
   * Resolve the source partitions this evaluation re-drives.
   * @param {Array<Object>} proposals - Outstanding proposals.
   * @param {Set<string>} listedPartitionIds - Partitions this evaluation
   *   lists (local leaders, retry due).
   * @return {string[]} Source partition ids to re-drive.
   * @private
   */
  resolveOutstandingSplitRedrives(proposals, listedPartitionIds, options = {}) {
    this.forgetUnlistedPolicySplitSources(listedPartitionIds);
    const includePolicyContinuations =
      options?.includePolicyContinuations === true;
    const requirePersistedSplitPlan =
      options?.requirePersistedSplitPlan === true;
    const redrives = [];
    for (const proposal of proposals) {
      const partitionId = resolveOneOutstandingSplitRedrive(
        this,
        proposal,
        listedPartitionIds,
        includePolicyContinuations,
        requirePersistedSplitPlan,
      );
      if (partitionId) {
        redrives.push(partitionId);
      }
    }
    const maxPerEvaluation = Number(this.maxAutoExecuteSplitsPerEvaluation);
    if (
      !this.isShutdown &&
      Number.isFinite(maxPerEvaluation) &&
      maxPerEvaluation > 0 &&
      redrives.length > maxPerEvaluation
    ) {
      this.requestEvaluation?.({
        reasonCode: SPLIT_MERGE_REASON.OUTSTANDING_SPLIT_PROPOSAL,
        partitionIds: redrives.slice(maxPerEvaluation),
      });
    }
    return redrives;
  }

  /**
   * Request an immediate coalesced re-drive evaluation for outstanding durable
   * split proposals (e.g., on leader election or post-abort clearance).
   * @param {Object} [context={}] - Additional evaluation context.
   * @return {void}
   */
  requestOutstandingSplitProposalRedrive(context = {}) {
    if (this.isShutdown) {
      return;
    }
    this.requestEvaluation?.({
      reasonCode: SPLIT_MERGE_REASON.OUTSTANDING_SPLIT_PROPOSAL,
      ...context,
    });
  }

  /**
   * Record the split candidates this evaluation proposed on the policy.
   * @param {string[]} partitionIds - Policy split candidates.
   * @return {void}
   * @private
   */
  notePolicySplitSources(partitionIds) {
    for (const partitionId of partitionIds) {
      this.policySplitSources.add(partitionId);
    }
  }

  /**
   * Forget policy split sources this node no longer lists (split done,
   * dissolved, or no longer led here): the set is bounded by the listed
   * partitions.
   * @param {Set<string>} listedPartitionIds - Partitions listed now.
   * @return {void}
   * @private
   */
  forgetUnlistedPolicySplitSources(listedPartitionIds) {
    for (const partitionId of this.policySplitSources) {
      if (!listedPartitionIds.has(partitionId)) {
        this.policySplitSources.delete(partitionId);
      }
    }
  }
}

function createPartitionSplitMergeManagerProposalMethods() {
  const methods = {};
  const names = Object.getOwnPropertyNames(
    PartitionSplitMergeManagerProposalMethods.prototype,
  );
  for (const name of names) {
    if (name !== LOCAL_STR_CONSTRUCTOR) {
      methods[name] = PartitionSplitMergeManagerProposalMethods.prototype[name];
    }
  }
  return methods;
}

export {
  createPartitionSplitMergeManagerProposalMethods,
  describeOutstandingSplitProposal,
};
