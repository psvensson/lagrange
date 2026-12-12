/**
 * Owner contract:
 * Owner: the workflow owner's completion of a whole-group retirement step
 * whose REMOVEs some members did not acknowledge (owner decision 2026-10-04:
 * the workflow owner owns completion of its own durable step; one owner, no
 * second mechanism). The step itself is the workflow's own (split/merge
 * dissolution, aborted child/target teardown) and completes only when every
 * member of its frozen set answered positively (group-retirement-members.js);
 * this owner only decides WHEN it is run again, and keeps the unacknowledged
 * members observable.
 * Triggers, events first - each only RE-RUNS the step, none completes it:
 *   FAILED_ACK      the step's own failed outcome re-runs it once at once
 *                   (a REMOVE lost in transit is re-delivered);
 *   NODE_READY      a nodes-row change showing a ready heartbeat for a node
 *                   that hosts an unacknowledged member re-runs it;
 *   NODE_DEPARTED   that node's row deleted (node removed) or rewritten
 *                   not-ready re-runs it (a re-check, never proof the member
 *                   is gone);
 *   MEMBER_ROW_CHANGED an unacknowledged member's services row written or
 *                   deleted re-runs it: a written row may give the member an
 *                   address; a deleted row is never proof the member is gone
 *                   (owner ruling 2026-10-04) - the member stays required
 *                   and listed;
 *   GROUP_LEADER    for a step whose membership could not be read (no
 *                   leader answered, or a configuration change was
 *                   pending), the group gaining a leader - its partitions
 *                   row's leader_node_id written (the canonical leader
 *                   publication; a partition services row never publishes
 *                   the leader role) - re-runs it;
 *   GROUP_ROW_CHANGED for such a step, any other services or partitions
 *                   row of its group (a hydrating view, a member's row
 *                   after a configuration change applied) re-runs it;
 *   OWNERSHIP       the owner's resume of the durable record on ownership
 *                   acquisition (owner start, a `tables` record change,
 *                   group-retirement-resume.js);
 *   RESUME          the durable record re-delivered to this owner (the
 *                   finished source re-delivers its acknowledgement on
 *                   leader activation: owner restart, ownership change) runs
 *                   the step through the workflow's own ack path;
 *   FALLBACK        a bounded exponential backoff, only for a node that no
 *                   event reports ready (only its own runs spend its bound;
 *                   an event-triggered re-run re-arms it at the current
 *                   delay); every fallback run logs a WARN
 *                   naming the workflow, the group and the unacknowledged
 *                   replicas, and when the bound is spent one
 *                   wait_bound_spent ERROR per entry (the spent-wait
 *                   reporter) - it never ends anything silently, and an
 *                   exhausted entry stays re-drivable by every event above;
 *   STALLED         a re-run that neither completed nor re-reported (it
 *                   returned early) arms the fallback with a WARN.
 * Acknowledgement is the member's COMPLETED answer only (its replica durably
 * retired; initiated and in-progress keep it listed, re-driven by its row
 * events): NOT_FOUND is not one - a node can answer it before its replicas
 * are registered at startup.
 * Canonical output: the step re-run; `unacknowledged()` - every tracked
 * workflow, group and unacknowledged replica, or the group's membership
 * marked unavailable (a lone un-notified survivor is listed here, never
 * silent). A member that never answers stays listed with its alarm: the
 * only future exit for it is an explicit durable operator retirement fact,
 * which does not exist yet.
 * Lease: while a workflow has an incomplete retirement tracked here, its
 * owner renews its ownership lease every third of the lease term (a
 * compare-and-swap on the record, managed-workflow-ownership-core.js): a
 * healthy owner driving a retirement longer than its lease is never
 * superseded mid-step; a dead owner renews nothing and loses the lease at
 * its expiry. A refused renewal is a lost workflow: this owner abandons it
 * (WARN). This timer is a renewal, never an exit: nothing completes on it
 * (ends-on: n/a period).
 * Prohibited: no step is completed here; a superseded owner (its evidence
 * refused for workflow or fence, its record write refused, its renewal
 * refused) stops re-driving.
 */

import {SERVICE_TYPE} from '../constants/index.js';
import {ReplicaStatus} from '../rebalancer/replica-operation-progress.js';
import {readLowerStateField} from '../utils/state-field-read.js';
import {wasNodeRecordReadyWhenWritten} from '../node/node-readiness-policy.js';
import {RECORD_CHANGE_REFUSAL} from './managed-workflow-record-store.js';
import {claimWorkflowOwnershipCore} from './managed-workflow-ownership-core.js';
import {
  isRetryableManagedSplitExecutionFailure,
} from './managed-split-retry-policy.js';
import {
  readWaitClock,
  reportWaitBoundSpent,
} from '../logging/wait-bound-spent.js';

const REDRIVE_TRIGGER = Object.freeze({
  FAILED_ACK: 'failed-ack',
  NODE_READY: 'node-ready',
  NODE_DEPARTED: 'node-departed',
  MEMBER_ROW_CHANGED: 'member-row-changed',
  GROUP_ROW_CHANGED: 'group-row-changed',
  GROUP_LEADER: 'group-leader',
  FALLBACK: 'fallback-backoff',
});

const REDRIVE_LOG_MSG = Object.freeze({
  INCOMPLETE: 'Group retirement incomplete: replicas did not acknowledge ' +
    'their REMOVE; the workflow owner re-drives them',
  FALLBACK: 'Group retirement re-driven by the fallback backoff: no event ' +
    'reported the unacknowledged replicas\' nodes ready',
  SUPERSEDED: 'Group retirement re-drive stopped: this owner\'s evidence ' +
    'was refused as superseded',
  STALLED: 'Group retirement re-run returned without completing or ' +
    'reporting; the fallback is armed',
  RENEWAL_REFUSED: 'Group retirement re-drive stopped: this owner\'s lease ' +
    'renewal was refused (another owner holds the workflow record)',
  RENEWAL_FAILED: 'Group retirement lease renewal did not answer; retrying ' +
    'at the next renewal interval',
});
// The ownership lease renewal: a recurring period, never an exit.
// ends-on: n/a period
const LEASE_RENEWALS_PER_TERM = 3;
const RENEWAL_UNCONFIRMED = 'Workflow lease renewal not confirmed for ';

const REDRIVE_DEFAULT = Object.freeze({
  BACKOFF_BASE_MS: 1000,
  BACKOFF_MAX_MS: 30000,
  FALLBACK_ATTEMPTS: 8,
});
// The fallback's spent bound (one report per entry; the entry stays tracked
// and re-drivable by every event).
const REDRIVE_FALLBACK_WAIT = Object.freeze({
  wait: 'REDRIVE_DEFAULT.FALLBACK_ATTEMPTS',
  awaited: 'every unacknowledged replica of the retiring group answered ' +
    'COMPLETED to its REMOVE',
});

const NODES_TABLE = 'nodes';
const SERVICES_TABLE = 'services';
const PARTITIONS_TABLE = 'partitions';
const TABLES_TABLE = 'tables';
const DELETE_OPERATION = 'DELETE';
const REMOVAL_IN_PROGRESS_REFUSAL = 'group-retirement-removal-in-progress';

function allUnacknowledgedRemovalsInProgress(unacknowledged) {
  return Array.isArray(unacknowledged) &&
    unacknowledged.length > 0 &&
    unacknowledged.every((member) => member?.refusal === REMOVAL_IN_PROGRESS_REFUSAL);
}

function isAsyncGroupRemovalInProgressError(error) {
  return error?.superseded !== true &&
    error?.membershipUnavailable !== true &&
    !error?.acknowledgementRefused &&
    allUnacknowledgedRemovalsInProgress(error?.unacknowledged);
}

function isInProgressRemovingServiceRow(operation, row) {
  return operation !== DELETE_OPERATION &&
    row?.service_type === SERVICE_TYPE.PARTITION &&
    readLowerStateField(row?.status) === ReplicaStatus.REMOVING;
}

// An asynchronous completion belongs to the decision that started it. Lease
// reads and durable writes always receive the actual workflow ID separately.
function retirementKey(key, attempt) {
  return JSON.stringify([key, attempt ?? null]);
}

function fieldsOf(entry) {
  return {workflowId: entry.workflowId, partitionId: entry.partitionId,
    unacknowledgedReplicaIds: entry.unacknowledged.map((member) =>
      member.replicaId),
    membershipUnavailable: entry.membershipUnavailable};
}

function isDescriptorObligationOnly(entry) {
  return entry.unacknowledged.length === 0 && !entry.membershipUnavailable;
}

/**
 * The workflow owner's re-drive of an incomplete group retirement.
 */
class GroupRetirementRedrive {
  /**
   * @param {Object} options
   * @param {Object} options.logger
   * @param {Function} [options.observeSystemRows] - (listener(tableName,
   *   operation, row)) => unsubscribe; delivers system-row changes.
   * @param {Function} [options.isNodeRowReady] - (row) => boolean.
   * @param {Object} [options.scheduler] - {setTimeout, clearTimeout}.
   * @param {Function} [options.renew] - async (workflowId) => whether this
   *   owner still holds the workflow (its lease renewed).
   * @param {number} [options.leaseMs] - The ownership lease term.
   * @param {Object} [options.leaseScheduler] - {setTimeout, clearTimeout}
   *   of the lease renewal (default: scheduler).
   */
  constructor({logger, observeSystemRows = null,
    isNodeRowReady = () => false, scheduler = globalThis, renew = null,
    leaseMs = null, leaseScheduler = null}) {
    this.logger = logger;
    this.observeSystemRows = observeSystemRows;
    this.isNodeRowReady = isNodeRowReady;
    this.scheduler = scheduler;
    this.leaseScheduler = leaseScheduler || scheduler;
    this.renew = renew;
    this.renewIntervalMs = Number.isFinite(leaseMs) && leaseMs > 0 ?
      Math.floor(leaseMs / LEASE_RENEWALS_PER_TERM) : null;
    this.entries = new Map();
    this.renewals = new Map();
    this.deferredChecks = new Map();
    this.unsubscribe = null;
    this.inFlight = new Map();
  }

  /**
   * Run one step exclusively per key: a call while it runs schedules exactly
   * one more run after it (a trigger is never lost, never doubled).
   * @param {string} key
   * @param {Function} step - async () => *.
   * @return {Promise<*>}
   */
  exclusive(key, step, {terminal = () => false, attempt} = {}) {
    const scopedKey = retirementKey(key, attempt);
    const running = this.inFlight.get(scopedKey);
    if (running) {
      running.again = true;
      return running.promise;
    }
    const slot = {key, attempt, again: false, promise: null};
    slot.promise = (async () => {
      try {
        let result = await step();
        while (slot.again && !terminal(result)) {
          slot.again = false;
          result = await step();
        }
        return result;
      } finally {
        this.inFlight.delete(scopedKey);
        this.releaseIdleRenewals();
      }
    })();
    this.inFlight.set(scopedKey, slot);
    return slot.promise;
  }

  /**
   * Record that a step left members unacknowledged, and arm its triggers.
   * @param {Object} report
   * @param {string} report.workflowId
   * @param {string} report.partitionId - The retiring group.
   * @param {Array<Object>} report.unacknowledged - [{replicaId, nodeId}].
   * @param {boolean} [report.superseded] - The evidence was refused as
   *   superseded (workflow or fence): stop re-driving.
   * @param {boolean} [report.membershipUnavailable] - The group's frozen
   *   member set could not be established (its committed configuration was
   *   not readable): the step waits for its group's rows to change.
   * @param {Function} report.redrive - async () => re-runs the step.
   */
  report({workflowId, partitionId, attempt, unacknowledged, superseded = false,
    membershipUnavailable = false, redrive}) {
    const key = retirementKey([workflowId, partitionId], attempt);
    const fields = {workflowId, partitionId,
      unacknowledgedReplicaIds: unacknowledged.map((member) =>
        member.replicaId), membershipUnavailable};
    if (superseded) {
      this.settle(workflowId, partitionId, attempt);
      this.logger.warn(REDRIVE_LOG_MSG.SUPERSEDED, fields);
      return;
    }
    const entry = this.entries.get(key) ||
      {key, workflowId, partitionId, attempt, attempts: 0, fallbackRuns: 0,
        timer: null, exhausted: false, startedAtMs: readWaitClock(null)};
    entry.unacknowledged = unacknowledged;
    entry.membershipUnavailable = membershipUnavailable;
    entry.redrive = redrive;
    entry.attempts += 1;
    this.entries.set(key, entry);
    this.logger.warn(REDRIVE_LOG_MSG.INCOMPLETE,
      {...fields, attempt: entry.attempts});
    this.subscribeNodeRows();
    if (entry.attempts === 1 && !allUnacknowledgedRemovalsInProgress(unacknowledged)) {
      this.armRenewal(workflowId, attempt);
      this.run(entry, REDRIVE_TRIGGER.FAILED_ACK);
      return;
    }
    this.armFallback(entry);
    if (this.needsLeaseRenewal(workflowId, attempt)) {
      this.armRenewal(workflowId, attempt);
    } else {
      this.releaseRenewalIfIdle(workflowId, attempt);
    }
  }

  /**
   * The step completed: forget it.
   * @param {string} workflowId
   * @param {string} partitionId
   */
  settle(workflowId, partitionId, attempt) {
    const key = retirementKey([workflowId, partitionId], attempt);
    const entry = this.entries.get(key);
    if (entry) {
      this.scheduler.clearTimeout(entry.timer);
      this.entries.delete(key);
    }
    this.releaseIfIdle(workflowId, attempt);
  }

  /**
   * This owner lost the workflow (its record write or lease renewal was
   * refused): forget every tracked retirement of it - it stops re-driving.
   * @param {string} workflowId
   */
  abandon(workflowId) {
    this.clearDeferredCheck(workflowId);
    const attempts = new Set([...this.entries.values()].filter(
      (entry) => entry.workflowId === workflowId).map((entry) => entry.attempt));
    for (const attempt of attempts) this.abandonAttempt(workflowId, attempt);
  }

  abandonAttempt(workflowId, attempt) {
    this.clearDeferredCheck(workflowId, attempt);
    for (const entry of [...this.entries.values()]) {
      if (entry.workflowId === workflowId && entry.attempt === attempt) {
        this.scheduler.clearTimeout(entry.timer);
        this.entries.delete(entry.key);
      }
    }
    this.releaseIfIdle(workflowId, attempt);
  }

  scheduleDeferredCheck(workflowId, check, {delaysMs, attempt} = {}) {
    if (!workflowId || !Array.isArray(delaysMs) || delaysMs.length === 0) return;
    const key = retirementKey(workflowId, attempt);
    const existing = this.deferredChecks.get(key);
    if (existing?.timer) return;
    const step = existing ? existing.step : 0;
    if (step >= delaysMs.length) {
      this.deferredChecks.delete(key);
      return;
    }
    const record = existing || {workflowId, attempt, step: 0, timer: null};
    record.step = step + 1;
    record.timer = this.scheduler.setTimeout(() => {
      record.timer = null;
      if (this.deferredChecks.get(key) !== record) return;
      Promise.resolve().then(() => check()).catch(() => {});
    }, delaysMs[step]);
    record.timer?.unref?.();
    this.deferredChecks.set(key, record);
  }

  clearDeferredCheck(workflowId, attempt) {
    if (!workflowId) return;
    for (const [key, record] of [...this.deferredChecks.entries()]) {
      if (record.workflowId === workflowId &&
          (attempt === undefined || record.attempt === attempt)) {
        this.scheduler.clearTimeout(record.timer);
        this.deferredChecks.delete(key);
      }
    }
  }

  shutdown() {
    for (const entry of this.entries.values()) {
      this.scheduler.clearTimeout(entry.timer);
    }
    this.entries.clear();
    for (const record of this.deferredChecks.values()) {
      this.scheduler.clearTimeout(record.timer);
    }
    this.deferredChecks.clear();
    for (const record of this.renewals.values()) {
      this.leaseScheduler.clearTimeout(record.timer);
    }
    this.renewals.clear();
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
  }

  /** @private */
  clearRenewal(key) {
    const record = this.renewals.get(key);
    if (!record) return;
    this.leaseScheduler.clearTimeout(record.timer);
    this.renewals.delete(key);
  }

  /** @private */
  releaseRenewalIfIdle(workflowId, attempt) {
    const key = retirementKey(workflowId, attempt);
    if (!this.needsLeaseRenewal(workflowId, attempt)) {
      this.clearRenewal(key);
    }
  }

  /** @private */
  releaseIdleRenewals() {
    for (const [key, record] of [...this.renewals.entries()]) {
      if (!this.needsLeaseRenewal(record.workflowId, record.attempt)) {
        this.clearRenewal(key);
      }
    }
  }

  /** @private */
  releaseIfIdle(workflowId, attempt) {
    this.releaseRenewalIfIdle(workflowId, attempt);
    if (this.entries.size === 0 && this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
  }

  /** @private */
  tracks(workflowId, attempt) {
    return [...this.entries.values()].some((entry) =>
      entry.workflowId === workflowId && entry.attempt === attempt);
  }

  /** @private */
  needsLeaseRenewal(workflowId, attempt) {
    return [...this.entries.values()].some((entry) =>
      entry.workflowId === workflowId && entry.attempt === attempt &&
      (!entry.exhausted || isDescriptorObligationOnly(entry))) ||
      [...this.inFlight.values()].some((slot) => slot.attempt === attempt &&
        (slot.key === workflowId || slot.key.startsWith(`${workflowId}:`)));
  }

  /**
   * Renew the workflow's lease every third of its term while a retirement of
   * it is actively driven (or descriptor-only and waiting for TABLES
   * availability). Once member-retirement fallback attempts are exhausted and
   * no pass is in flight, renewal stops so another node can cleanly take over
   * on lease expiry.
   * @private
   */
  armRenewal(workflowId, attempt) {
    const key = retirementKey(workflowId, attempt);
    if (typeof this.renew !== 'function' || this.renewIntervalMs === null ||
        this.renewals.has(key) || !this.needsLeaseRenewal(workflowId, attempt)) {
      return;
    }
    const timer = this.leaseScheduler.setTimeout(() => {
      this.renewals.delete(key);
      if (!this.needsLeaseRenewal(workflowId, attempt)) {
        return;
      }
      Promise.resolve().then(() => this.renew(workflowId, attempt)).then((held) => {
        if (held === true) {
          this.armRenewal(workflowId, attempt);
          for (const entry of [...this.entries.values()]) {
            if (entry.workflowId === workflowId && entry.attempt === attempt &&
                entry.exhausted && !entry.timer &&
                isDescriptorObligationOnly(entry)) {
              this.run(entry, REDRIVE_TRIGGER.FALLBACK);
            }
          }
          return;
        }
        this.logger.warn(REDRIVE_LOG_MSG.RENEWAL_REFUSED, {workflowId});
        this.abandonAttempt(workflowId, attempt);
      }, (error) => {
        this.logger.warn(REDRIVE_LOG_MSG.RENEWAL_FAILED, {workflowId,
          error: error?.message || String(error)});
        this.armRenewal(workflowId, attempt);
      });
    }, this.renewIntervalMs);
    timer?.unref?.();
    this.renewals.set(key, {timer, workflowId, attempt});
  }

  /**
   * @return {Array<Object>} Every incomplete retirement:
   *   {workflowId, partitionId, unacknowledgedReplicaIds,
   *   membershipUnavailable, attempts}.
   */
  unacknowledged() {
    return [...this.entries.values()].map((entry) => Object.freeze({
      ...fieldsOf(entry),
      attempts: entry.attempts,
    }));
  }

  /** @private */
  run(entry, trigger) {
    this.scheduler.clearTimeout(entry.timer);
    entry.timer = null;
    entry.lastTrigger = trigger;
    const reported = entry.attempts;
    Promise.resolve().then(() => {
      if (this.entries.get(entry.key) === entry) return entry.redrive(trigger);
    }).catch((error) => {
      this.logger.warn(REDRIVE_LOG_MSG.INCOMPLETE, {
        workflowId: entry.workflowId, partitionId: entry.partitionId,
        trigger, error: error?.message || String(error)});
    }).then(() => this.armIfStalled(entry, reported));
  }

  /**
   * A re-run that neither settled nor re-reported returned early: the entry
   * would otherwise wait silently for events only.
   * @private
   */
  armIfStalled(entry, reported) {
    if (this.entries.get(entry.key) !== entry || entry.attempts !== reported ||
        entry.timer) {
      return;
    }
    entry.attempts += 1;
    this.logger.warn(REDRIVE_LOG_MSG.STALLED, fieldsOf(entry));
    this.armFallback(entry);
  }

  /** @private */
  armFallback(entry) {
    // Only the fallback's own runs spend its bound: a re-run an event
    // triggered re-arms it at the current backoff, so a stream of row events
    // never exhausts the timer left for a node no event reports ready.
    const fallbackRuns = entry.fallbackRuns;
    if (fallbackRuns >= REDRIVE_DEFAULT.FALLBACK_ATTEMPTS) {
      // Once per entry; it stays tracked and re-drivable by every event.
      if (!entry.exhausted) {
        entry.exhausted = true;
        reportWaitBoundSpent(this.logger, {
          ...REDRIVE_FALLBACK_WAIT,
          boundMs: null,
          elapsedMs: readWaitClock(null) - entry.startedAtMs,
          lastObserved: () => ({...fieldsOf(entry), fallbackRuns,
            attemptLimit: REDRIVE_DEFAULT.FALLBACK_ATTEMPTS,
            attempts: entry.attempts, lastTrigger: entry.lastTrigger ?? null}),
          scope: {workflowId: entry.workflowId,
            partitionId: entry.partitionId},
        });
      }
      this.releaseRenewalIfIdle(entry.workflowId, entry.attempt);
      return;
    }
    const delayMs = Math.min(REDRIVE_DEFAULT.BACKOFF_MAX_MS,
      REDRIVE_DEFAULT.BACKOFF_BASE_MS * (2 ** fallbackRuns));
    this.scheduler.clearTimeout(entry.timer);
    entry.timer = this.scheduler.setTimeout(() => {
      entry.fallbackRuns += 1;
      this.logger.warn(REDRIVE_LOG_MSG.FALLBACK, {...fieldsOf(entry),
        delayMs});
      this.run(entry, REDRIVE_TRIGGER.FALLBACK);
    }, delayMs);
    entry.timer?.unref?.();
  }

  /**
   * Whether this owner is running or tracking a step of the workflow.
   * @param {string} workflowId
   * @return {boolean}
   */
  isDriving(workflowId, attempt) {
    return [...this.entries.values()].some((entry) =>
      entry.attempt === attempt && entry.workflowId === workflowId &&
      !entry.exhausted) ||
      [...this.inFlight.values()].some((slot) => slot.attempt === attempt &&
        (slot.key === workflowId || slot.key.startsWith(`${workflowId}:`)));
  }

  /** @private */
  subscribeNodeRows() {
    if (this.unsubscribe || typeof this.observeSystemRows !== 'function') {
      return;
    }
    this.unsubscribe = this.observeSystemRows((tableName, operation, row) =>
      this.onSystemRow(tableName, operation, row)) || null;
  }

  /** @private */
  onSystemRow(tableName, operation, row) {
    const trigger = this.triggerOf(tableName, operation, row);
    if (!trigger) {
      return;
    }
    for (const entry of [...this.entries.values()]) {
      if (entryMatchesRow(entry, tableName, operation, row, trigger)) {
        this.run(entry, trigger);
      }
    }
  }

  /** @private */
  triggerOf(tableName, operation, row) {
    if (tableName === NODES_TABLE) {
      if (operation === DELETE_OPERATION) {
        return REDRIVE_TRIGGER.NODE_DEPARTED;
      }
      return this.isNodeRowReady(row) ? REDRIVE_TRIGGER.NODE_READY :
        REDRIVE_TRIGGER.NODE_DEPARTED;
    }
    if (announcesLeader(tableName, row)) {
      return REDRIVE_TRIGGER.GROUP_LEADER;
    }
    if (tableName === SERVICES_TABLE) {
      return REDRIVE_TRIGGER.MEMBER_ROW_CHANGED;
    }
    return tableName === PARTITIONS_TABLE ?
      REDRIVE_TRIGGER.GROUP_ROW_CHANGED : null;
  }
}

// Whether a row announces its group's leader: the partitions row's canonical
// leader publication (leader_node_id).
function announcesLeader(tableName, row) {
  return tableName === PARTITIONS_TABLE &&
    String(row?.leader_node_id || '').length > 0;
}

// Whether one system-row change concerns an entry: the node or services row
// of one of its unacknowledged members, or - its membership unavailable - a
// services or partitions row of its group.
function entryMatchesRow(entry, tableName, operation, row, trigger = null) {
  if (isDescriptorObligationOnly(entry)) {
    return tableName === NODES_TABLE || tableName === PARTITIONS_TABLE ||
      tableName === SERVICES_TABLE;
  }
  const groupRow = String(row?.partition_id ?? '') === entry.partitionId;
  if (tableName === NODES_TABLE) {
    return entry.unacknowledged.some((member) =>
      member.nodeId === String(row?.node_id || '') &&
      !(trigger === REDRIVE_TRIGGER.NODE_READY &&
        member.refusal === REMOVAL_IN_PROGRESS_REFUSAL));
  }
  if (tableName === PARTITIONS_TABLE) {
    return entry.membershipUnavailable && groupRow;
  }
  return (entry.membershipUnavailable && groupRow) ||
    entry.unacknowledged.some((member) =>
      member.replicaId === String(row?.replica_id ?? row?.service_id ?? '') &&
      !(member.refusal === REMOVAL_IN_PROGRESS_REFUSAL &&
        isInProgressRemovingServiceRow(operation, row)));
}

const OBSERVED_TABLES = Object.freeze(new Set([NODES_TABLE, SERVICES_TABLE,
  PARTITIONS_TABLE, TABLES_TABLE]));

/**
 * Deliver every nodes-, services-, partitions- and tables-row change of a
 * system-table cache to `listener`.
 * @param {Object|null} cache - The runtime's system-table cache.
 * @param {Function} listener - (tableName, operation, row) => void.
 * @return {Function|null} Unsubscribe, or null when there is no cache.
 */
function observeSystemRows(cache, listener) {
  if (typeof cache?.onCacheChange !== 'function') {
    return null;
  }
  const onChange = (tableName, operation, row) => {
    if (OBSERVED_TABLES.has(tableName)) {
      listener(tableName, operation, row);
    }
  };
  cache.onCacheChange(onChange);
  return () => cache.offCacheChange?.(onChange);
}

/**
 * The re-drive of one workflow owner, observing node readiness through the
 * owner's topology (`observeNodeRows`), a node-row being ready when it
 * encoded a ready heartbeat at write time.
 * @param {Object} workflow - The workflow owner.
 * @param {Object} options - Its constructor options
 *   (groupRetirementScheduler, groupRetirementLeaseScheduler: {setTimeout,
 *   clearTimeout}).
 * @return {GroupRetirementRedrive}
 */
function createGroupRetirementRedrive(workflow, options) {
  return options.groupRetirementRedrive || new GroupRetirementRedrive({
    logger: workflow.logger,
    observeSystemRows: (listener) => workflow.observeSystemRows(listener),
    isNodeRowReady: (row) => wasNodeRecordReadyWhenWritten(row),
    scheduler: options.groupRetirementScheduler || globalThis,
    renew: (workflowId, attempt) => renewHeldWorkflowLease(workflow, workflowId, attempt),
    leaseMs: workflow.workflowLeaseMs,
    leaseScheduler: options.groupRetirementLeaseScheduler || null,
  });
}

/**
 * Renew the lease of a workflow this owner holds in memory (a
 * compare-and-swap on its record); false when it does not hold it.
 * @param {Object} owner - The workflow owner.
 * @param {string} workflowId
 * @return {Promise<boolean>}
 */
async function renewHeldWorkflowLease(owner, workflowId, attempt) {
  const live = owner.workflowCoordinator?.getWorkflowById?.(workflowId);
  if (!live || live.workflowOwnerId !== owner.workflowOwnerId) {
    return false;
  }
  const claim = await claimWorkflowOwnershipCore(owner, workflowId,
    {renew: true, attempt});
  if (claim?.accepted === true) {
    return true;
  }
  if (claim?.result === RECORD_CHANGE_REFUSAL.ATTEMPT_MISMATCH) return false;
  // A refusal that did not relinquish the workflow (an unconfirmed outcome:
  // nothing was decided) is retried, not a loss.
  if (owner.workflowCoordinator.getWorkflowById(workflowId)) {
    throw new Error(RENEWAL_UNCONFIRMED + workflowId);
  }
  return false;
}

function hasUnacknowledgedMembers(error) {
  return Array.isArray(error?.unacknowledged) && error.unacknowledged.length > 0;
}

/**
 * Canonical predicate deciding whether a retirement or fail-safe abort step
 * failure should enter GroupRetirementRedrive.
 * Superseded failures always report so GroupRetirementRedrive settles cleanly.
 * Otherwise only incomplete member retirements, unavailable membership,
 * refused owner-outcome acknowledgements, or retryable execution failures
 * enter redrive; non-retryable failures never enter an infinite redrive loop.
 * @param {*} error
 * @return {boolean}
 */
function shouldReportRetirementRedrive(error) {
  if (error?.superseded === true) {
    return true;
  }
  return hasUnacknowledgedMembers(error) ||
    error?.membershipUnavailable === true ||
    Boolean(error?.acknowledgementRefused) ||
    isRetryableManagedSplitExecutionFailure(error);
}

function normalizeErrorArray(value) {
  return Array.isArray(value) ? value : [];
}

function buildRetirementRedriveReport({
  workflowId,
  partitionId,
  attempt,
  error,
  redrive,
}) {
  const report = {
    workflowId,
    partitionId,
    unacknowledged: normalizeErrorArray(error?.unacknowledged),
    acknowledgedReplicaIds: normalizeErrorArray(error?.acknowledgedReplicaIds),
    superseded: error?.superseded === true,
    membershipUnavailable: error?.membershipUnavailable === true,
    acknowledgementRefused: Boolean(error?.acknowledgementRefused),
    redrive,
  };
  if (attempt !== undefined) {
    report.attempt = attempt;
  }
  return report;
}

/**
 * Report a retirement or abort failure to GroupRetirementRedrive only when it
 * satisfies shouldReportRetirementRedrive; non-retryable failures settle any
 * prior tracked entry and do not schedule redrive.
 * @param {Object|null|undefined} groupRetirementRedrive
 * @param {Object} options
 * @return {boolean} True when reported to groupRetirementRedrive.
 */
function reportGroupRetirementFailure(groupRetirementRedrive, options) {
  if (!groupRetirementRedrive?.report) {
    return false;
  }
  if (!shouldReportRetirementRedrive(options.error)) {
    groupRetirementRedrive.settle?.(
      options.workflowId, options.partitionId, options.attempt,
    );
    return false;
  }
  groupRetirementRedrive.report(buildRetirementRedriveReport(options));
  return true;
}

export {
  createGroupRetirementRedrive,
  isAsyncGroupRemovalInProgressError,
  observeSystemRows,
  reportGroupRetirementFailure,
};
