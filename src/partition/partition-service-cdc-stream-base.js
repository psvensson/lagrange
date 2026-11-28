import {PARTITION_SERVICE_SHARED} from './partition-service-shared.js';
import {PartitionServiceWriteMetricsBase} from './partition-service-write-metrics-base.js';
import {reportWaitBoundSpent} from '../logging/wait-bound-spent.js';
import {
  startPartitionSizeCadence, stopPartitionSizeCadence,
} from './partition-service-size-cadence.js';
import {
  buildPendingProposal, cdcSqlPreview, classifyQuerySqlMutation,
} from './partition-service-write-path-helpers.js';
import {
  PARTITION_WRITE_RELEASE_CAUSE,
  buildReleasedPendingWriteAnswer,
} from './partition-write-kernel.js';
import {PROPOSAL_QUEUE_PROPOSAL_STATE} from './proposal-queue-constants.js';
import {releaseJoinedWriteOfEndedTenure} from './partition-service-raft-write-commit.js';
import {committedStatementEntryKey, pendingOwnerDigestOf} from './partition-committed-statement-outcome.js';
import {descriptorRefusal, isSplitDescriptorDigestCollision, SPLIT_DESCRIPTOR_ERROR} from
  './partition-split-descriptor-command.js';
import {isTableCdcObligationRecorded} from '../cache/cdc-table-policy.js';

const {
  CDC_LIFECYCLE_LOG_MSG,
  CDC_PIPELINE_METRIC,
  CONTROL_PLANE_PARTITION_IDS,
  PARTITION_CDC_EVENT_BUILD_STATE,
  PARTITION_SERVICE_DB,
  PARTITION_SERVICE_DEFAULT,
  PARTITION_SERVICE_ERROR_MSG,
  PARTITION_SERVICE_EVENT,
  PARTITION_SERVICE_LITERAL,
  PARTITION_SERVICE_LOG_MSG,
  PARTITION_SERVICE_OPERATION,
  PARTITION_SERVICE_TYPE,
  PARTITION_SERVICE_VALUE,
  PARTITION_SPLIT_MIRROR_ORIGIN,
  SYSTEM_TABLE_NAME,
  TABLES,
  fs,
} = PARTITION_SERVICE_SHARED;

const COMMIT_DEADLINE_WAIT = Object.freeze({
  wait: 'PARTITION_SERVICE_DEFAULT.PENDING_REQUEST_TIMEOUT_MS',
  awaited: 'consensus commit of one admitted partition write',
});
const KNOWN_PROPOSAL_STATES = new Set(
  Object.values(PROPOSAL_QUEUE_PROPOSAL_STATE));
const UNRECOGNIZED_PROPOSAL_STATE = 'unrecognized_proposal_state';

// What the queue knew of a released write, log-safe: its proposal state
// name; anything else by type and serialized size, never by value (no row
// data in an ERROR line).
function describeReleasedProposal(proposal) {
  if (proposal == null || KNOWN_PROPOSAL_STATES.has(proposal)) {
    return proposal ?? null;
  }
  return {
    state: UNRECOGNIZED_PROPOSAL_STATE,
    type: typeof proposal?.type === 'string' ? proposal.type : typeof proposal,
    serializedChars: JSON.stringify(proposal)?.length ?? null,
  };
}

/**
 * Report a spent commit deadline for one pending write.
 * @param {Object} service - Partition service.
 * @param {Object} pending - {entryId, proposal, logIndex} from the queue.
 * @param {Object} deadline - {timeoutMs, startedAtMs} on the replica clock.
 * @private
 */
function reportCommitDeadlineSpent(service, pending, deadline) {
  reportWaitBoundSpent(service.logger, {
    ...COMMIT_DEADLINE_WAIT,
    boundMs: deadline.timeoutMs,
    elapsedMs: service.timeSource.now() - deadline.startedAtMs,
    // Observer: a throw here can never skip the queue's release.
    lastObserved: () => ({
      proposal: describeReleasedProposal(pending.proposal),
      logIndex: pending.logIndex,
      role: service.role, // set in the PartitionService constructor
      pendingCommitCount: service.proposalQueue?.size ?? null,
    }),
    scope: {partitionId: service.partitionId, entryId: pending.entryId},
  });
}

// The answer a committed write resolves with: the pending fields, the
// committed result's fields, and the pending log index when the result has none.
function committedWriteAnswerOf(pending, result) {
  const resolvedResult = {
    ...(pending.result && typeof pending.result === 'object' ? pending.result : {}),
    ...(result && typeof result === 'object' ? result : {}),
  };
  if (!Number.isFinite(resolvedResult.logIndex) && Number.isFinite(pending.logIndex)) {
    resolvedResult.logIndex = pending.logIndex;
  }
  return resolvedResult;
}

class PartitionServiceCdcStreamBase extends PartitionServiceWriteMetricsBase {
  /**
   * With no subscriber attached, an event for a bufferable table is held
   * for the first subscriber and any other event is dropped; both outcomes
   * are counted and logged.
   * @param {Object} cdcEvent
   * @param {string} tableName
   * @return {void}
   * @private
   */
  bufferCDCEventWithoutSubscribers(cdcEvent, tableName) {
    if (!isTableCdcObligationRecorded(tableName)) {
      return;
    }
    const buffered = this.cdcEventBuffer.buffer(cdcEvent);
    if (buffered) {
      this.cdcPipelineMetrics.increment(CDC_PIPELINE_METRIC.EVENTS_BUFFERED);
      this.logger.warn(CDC_LIFECYCLE_LOG_MSG.EVENT_BUFFERED, {
        tableName,
        operation: cdcEvent.operation,
        partitionId: this.partitionId,
      });
    } else {
      this.cdcPipelineMetrics.increment(CDC_PIPELINE_METRIC.EVENTS_DROPPED);
      this.logger.warn(CDC_LIFECYCLE_LOG_MSG.NO_SUBSCRIBERS_NO_BUFFER, {
        tableName,
        operation: cdcEvent.operation,
        partitionId: this.partitionId,
      });
    }
  }
  /**
   * Whether an event for this table has nobody to go to: no subscriber, and
   * not a table whose events are held for the first one.
   * @param {string} tableName
   * @return {boolean}
   * @private
   */
  cdcEventHasNoAudience(tableName) {
    return this.cdcSubscribers.size === 0 &&
      !isTableCdcObligationRecorded(tableName);
  }
  stampGeneratedCDCEvents(rawEvents) {
    const events = Object.freeze(rawEvents.map((cdcEvent) => ({
      ...cdcEvent, sequenceNumber: this.nextCDCEventSequenceNumber(),
    })));
    for (let i = 0; i < events.length; i += 1) {
      this.cdcPipelineMetrics.increment(CDC_PIPELINE_METRIC.EVENTS_GENERATED);
    }
    return events;
  }
  bufferCDCEventBatchForRetry(events, reason) {
    for (const cdcEvent of events) this.bufferCDCEventForRetry(cdcEvent, reason);
  }
  bufferCDCEventBatchWithoutSubscribers(events, tableName) {
    for (const cdcEvent of events) this.bufferCDCEventWithoutSubscribers(cdcEvent, tableName);
  }
  logGeneratedCDCEvents(events) {
    for (const cdcEvent of events) {
      this.logger.debug(PARTITION_SERVICE_LOG_MSG.GENERATED_CDC_EVENT, {
        partitionId: this.partitionId, operation: cdcEvent.operation,
        tableName: cdcEvent.tableName, dataKeys: Object.keys(cdcEvent.data),
        subscriberCount: this.cdcSubscribers.size,
      });
    }
  }
  async deliverCDCEventBatchToSubscribers(events, tableName) {
    const subscriberSnapshot = [...this.cdcSubscribers];
    let deliveredCount = 0;
    let deliveryFailureCount = 0;
    for (const subscriber of subscriberSnapshot) {
      try {
        await this.deliverCDCEventToSubscriber(subscriber, events);
        deliveredCount++;
      } catch (error) {
        deliveryFailureCount++;
        this.cdcPipelineMetrics.increment(CDC_PIPELINE_METRIC.DELIVERY_FAILURES);
        this.logger.error(PARTITION_SERVICE_ERROR_MSG.CDC_DELIVERY_FAILED, {
          partitionId: this.partitionId, tableName, operation: events[0].operation,
          error: error.message,
        });
      }
    }
    return {deliveredCount, deliveryFailureCount};
  }
  /**
   * Generate a CDC event for a write operation.
   * @param {Object} entry - Write entry.
   * @return {Promise<void>}
   * @private
   */
  async generateCDCEvent(entry) {
    if (this.isShutdown || entry?.splitMirrorOrigin === PARTITION_SPLIT_MIRROR_ORIGIN.SNAPSHOT) {
      return;
    }
    this.logger.debug(PARTITION_SERVICE_LOG_MSG.GENERATE_CDC_EVENT_CALLED, {
      partitionId: this.partitionId, entryType: entry.type, sql: cdcSqlPreview(entry),
      subscriberCount: this.cdcSubscribers.size,
    });
    const buildResult = this.syncCDCGeneratorDependencies().buildEvents(entry, {
      suppressNoOpWrite: true,
    });
    if (buildResult.state !== PARTITION_CDC_EVENT_BUILD_STATE.BUILT ||
        buildResult.cdcEvents.length === 0) {
      return;
    }
    const tableName = buildResult.cdcEvents[0].tableName;
    if (this.cdcEventHasNoAudience(tableName)) {
      this.logger.debug(PARTITION_SERVICE_LOG_MSG.NO_CDC_SUBSCRIBERS, {
        partitionId: this.partitionId, tableName,
      });
      return;
    }
    const events = this.stampGeneratedCDCEvents(buildResult.cdcEvents);
    if (this.cdcSubscribers.size > 0 && this.cdcEventBuffer.hasEvents()) {
      this.bufferCDCEventBatchForRetry(events, PARTITION_SERVICE_LITERAL.BUFFERED_BACKLOG_PRESENT);
      return;
    }
    if (this.cdcSubscribers.size === 0) {
      this.bufferCDCEventBatchWithoutSubscribers(events, tableName);
      return;
    }
    this.logGeneratedCDCEvents(events);
    const {deliveredCount, deliveryFailureCount} =
      await this.deliverCDCEventBatchToSubscribers(events, tableName);
    if (deliveryFailureCount > 0) {
      this.bufferCDCEventBatchForRetry(
        events, PARTITION_SERVICE_LITERAL.SUBSCRIBER_DELIVERY_FAILED,
      );
      return;
    }
    this.logger.debug(PARTITION_SERVICE_LOG_MSG.CDC_DELIVERY_COMPLETE, {
      partitionId: this.partitionId, deliveredCount, subscriberCount: this.cdcSubscribers.size,
    });
    for (const cdcEvent of events) {
      this.cdcPipelineMetrics.increment(CDC_PIPELINE_METRIC.EVENTS_DELIVERED);
      this.emit(PARTITION_SERVICE_EVENT.CDC_EVENT, cdcEvent);
    }
  }
  /**
   * Track fire-and-forget CDC delivery so shutdown can await it.
   * @param {Promise<*>} promise
   * @return {Promise<*>}
   */
  trackPendingCDCEvent(promise) {
    if (!promise || typeof promise.finally !== 'function') {
      return promise;
    }
    this.pendingCDCEventDeliveries.add(promise);
    promise.finally(() => {
      this.pendingCDCEventDeliveries.delete(promise);
    });
    return promise;
  }
  /**
   * Resolve the canonical mutation type for one write entry.
   * Raw SQL queries are normalized to INSERT/UPDATE/DELETE/UPSERT when
   * possible so leader-local CDC and split-trigger paths agree on intent.
   * @param {Object} entry
   * @return {string|null}
   * @private
   */
  resolveWriteMutationType(entry) {
    let entryType = entry?.type || null;
    if (
      entryType === PARTITION_SERVICE_OPERATION.QUERY &&
      typeof entry?.sql === 'string'
    ) {
      entryType = classifyQuerySqlMutation(entry.sql) || entryType;
    }
    switch (entryType) {
    case PARTITION_SERVICE_OPERATION.INSERT:
    case PARTITION_SERVICE_OPERATION.UPDATE:
    case PARTITION_SERVICE_OPERATION.UPSERT:
    case PARTITION_SERVICE_OPERATION.DELETE:
      return entryType;
    default:
      return null;
    }
  }
  syncCDCGeneratorDependencies() {
    this.cdcGenerator.partitionId = this.partitionId;
    this.cdcGenerator.replicaId = this.replicaId;
    this.cdcGenerator.tableName = this.tableName;
    this.cdcGenerator.db = this.db;
    this.cdcGenerator.logger = this.logger;
    return this.cdcGenerator;
  }
  /**
   * Request split evaluation from the canonical local owner after a
   * successful user-table write. Partition leaders own split signals because
   * only they can evaluate live traffic for their source partition.
   * @param {Object} entry
   * @return {void}
   * @private
   */
  requestManagedSplitEvaluationAfterWrite(entry) {
    const splitManager =
      this.sqlQueryEngine?.partitionSplitMergeManager || null;
    if (
      !this.isLeader ||
      !splitManager ||
      typeof splitManager.requestEvaluation !== PARTITION_SERVICE_TYPE.FUNCTION
    ) {
      return;
    }
    if (
      CONTROL_PLANE_PARTITION_IDS.has(this.partitionId) ||
      Object.values(SYSTEM_TABLE_NAME).includes(this.tableName)
    ) {
      return;
    }
    if (!this.resolveWriteMutationType(entry)) {
      return;
    }
    const nowMs = this.timeSource.now();
    if (
      nowMs - this.lastManagedSplitWriteActivityAtMs <
      this.managedSplitWriteActivityDebounceMs
    ) {
      return;
    }
    this.lastManagedSplitWriteActivityAtMs = nowMs;
    splitManager.requestEvaluation({
      reasonCode: PARTITION_SERVICE_LITERAL.WRITE_ACTIVITY,
      tableName: this.tableName,
      partitionId: this.partitionId,
      partitionIds: [this.partitionId],
    });
  }
  // A pending commit is registered only for a write the admission owner
  // admitted, so its entryId is a non-empty string.
  waitForCommittedWrite(entryId, options = {}) {
    const timeoutMs =
      Number.isFinite(options?.timeoutMs) && options.timeoutMs > 0 ?
        Math.floor(options.timeoutMs) :
        PARTITION_SERVICE_DEFAULT.PENDING_REQUEST_TIMEOUT_MS;
    let resolvePending = null;
    let rejectPending = null;
    const commitPromise = new Promise((resolve, reject) => {
      resolvePending = resolve;
      rejectPending = reject;
    });
    // The commit deadline is this replica's, on this replica's clock. A
    // write still pending at it is released with the write kernel's typed
    // answer: one handed to consensus may still commit, so its outcome is not
    // known here; one never handed to it was not proposed.
    const startedAtMs = this.timeSource.now();
    const timeoutId = this.timeSource.setTimeout(() => {
      this.proposalQueue.releaseEntry(entryId, (pending) => {
        reportCommitDeadlineSpent(this, pending, {timeoutMs, startedAtMs});
        return buildReleasedPendingWriteAnswer(pending, this.partitionId, {
          cause: PARTITION_WRITE_RELEASE_CAUSE.COMMIT_DEADLINE_EXCEEDED,
          deadlineMs: timeoutMs,
        });
      });
    }, timeoutMs);
    try {
      this.proposalQueue.enqueue(entryId, buildPendingProposal({
        options, resolve: resolvePending, reject: rejectPending, timeoutId,
      }), options.admissionClass);
    } catch (error) {
      this.timeSource.clearTimeout(timeoutId);
      throw error;
    }
    return commitPromise;
  }
  setPendingCommittedWriteResult(entryId, result) {
    const pending = this.proposalQueue.get(entryId);
    if (!pending) {
      return false;
    }
    pending.result =
      result && typeof result === 'object' ? {...result} : null;
    return true;
  }
  // The answer a caller joins for a write pending under entryId. A join is a
  // hand-over of that write (the write kernel's tenure fence): one registered
  // under a tenure that has ended and not yet handed to consensus is released
  // first, and the caller registers its own write.
  getPendingCommittedWriteOutcome(entryId) {
    if (releaseJoinedWriteOfEndedTenure(this, entryId)) {
      // Released: its answer is its own caller's, no longer joinable.
      this.pendingWriteOutcomes.delete(entryId);
    }
    return this.pendingWriteOutcomes.get(entryId) || null;
  }
  // The pending registration under entryId (compared by identity: a write
  // registered again under the same entryId is another one), or null.
  pendingCommittedWriteOf(entryId) {
    return this.proposalQueue.get(entryId) ?? null;
  }
  // Where the write pending under entryId stands with consensus (a
  // PROPOSAL_QUEUE_PROPOSAL_STATE), or null once released or answered.
  committedWriteProposalOf(entryId) {
    return this.proposalQueue.proposalStateOf(entryId);
  }
  setPendingCommittedWriteOutcome(entryId, outcomePromise) {
    if (
      typeof entryId !== 'string' ||
      entryId.length === 0 ||
      !outcomePromise
    ) {
      return false;
    }
    this.pendingWriteOutcomes.set(entryId, outcomePromise);
    const clearOwnedOutcome = () => {
      if (this.pendingWriteOutcomes.get(entryId) === outcomePromise) {
        this.pendingWriteOutcomes.delete(entryId);
      }
    };
    outcomePromise.then(clearOwnedOutcome, clearOwnedOutcome);
    return true;
  }
  resolveCommittedWrite(entryId, result = null, commandDigest = null) {
    const pending = this.proposalQueue.get(entryId);
    if (!pending) {
      return false;
    }
    // A previous leader's committed entry may arrive ahead of the entry of
    // this local waiter. It settles its own effect, never the other's success.
    if (result?.success === true) {
      const pendingDigest = pendingOwnerDigestOf(this, this.pendingWriteOutcomes.get(entryId));
      if (isSplitDescriptorDigestCollision(pendingDigest, commandDigest)) {
        return this.proposalQueue.resolve(entryId,
          descriptorRefusal(SPLIT_DESCRIPTOR_ERROR.COLLISION));
      }
    }
    return this.proposalQueue.resolve(entryId, committedWriteAnswerOf(pending, result));
  }
  rejectCommittedWrite(entryId, error) {
    if (typeof entryId !== 'string' || entryId.length === 0) {
      return false;
    }
    return this.proposalQueue.reject(entryId, error);
  }
  // The one release of every pending write (this replica stops leading, or
  // shuts down): each is answered by answerOf from what the proposal queue
  // knew of it.
  releasePendingCommittedWrites(answerOf) {
    this.proposalQueue.release(answerOf);
  }
  // The release of one pending write whose leadership tenure ended before it
  // was handed to consensus (the write kernel's tenure fence), answered as
  // each write of the release above; false when it was no longer pending.
  releasePendingCommittedWrite(entryId, answerOf) {
    return this.proposalQueue.releaseEntry(entryId, answerOf);
  }
  // Where a pending write stands with consensus (a
  // PROPOSAL_QUEUE_PROPOSAL_STATE); false once it was released or answered.
  markCommittedWriteProposal(entryId, proposal) {
    return this.proposalQueue.markProposal(entryId, proposal);
  }
  /**
   * Build a stable key for identifying a committed write entry replay.
   * @param {Object} command - Write command.
   * @return {string|null} Stable key or null when unavailable.
   * @private
   */
  getCommittedEntryKey(command) {
    return committedStatementEntryKey(command);
  }
  /**
   * Extract data from INSERT SQL by querying the inserted row.
   * Delegates to partition-sql-parser.js.
   * @param {string} sql - INSERT SQL statement.
   * @param {string} tableName - Table name.
   * @return {Object} Extracted data or empty object.
   * @private
   */
  extractInsertDataFromSQL(sql, tableName) {
    return this.syncCDCGeneratorDependencies().extractInsertDataFromSQL(
      sql,
      tableName,
    );
  }
  /**
   * Extract data from UPDATE SQL by querying the updated row.
   * Delegates to partition-sql-parser.js.
   * @param {string} sql - UPDATE SQL statement.
   * @param {string} tableName - Table name.
   * @return {Object} Extracted data or empty object.
   * @private
   */
  extractUpdateDataFromSQL(sql, tableName) {
    return this.syncCDCGeneratorDependencies().extractUpdateDataFromSQL(
      sql,
      tableName,
    );
  }
  /**
   * Extract data from DELETE SQL.
   * Delegates to partition-sql-parser.js.
   * @param {string} sql - DELETE SQL statement.
   * @return {Object} Extracted data or empty object.
   * @private
   */
  extractDeleteDataFromSQL(sql) {
    return this.syncCDCGeneratorDependencies().extractDeleteDataFromSQL(sql);
  }
  /**
   * Extract data from parameterized SQL.
   * Delegates to partition-sql-parser.js.
   * @param {string} sql - SQL statement with ? placeholders.
   * @param {Array} params - Parameter values.
   * @param {string} tableName - Table name.
   * @param {string} operationType - INSERT, UPDATE, or DELETE.
   * @return {Object} Extracted data or empty object.
   * @private
   */
  extractDataFromParameterizedSQL(sql, params, tableName, operationType) {
    return this.syncCDCGeneratorDependencies().extractDataFromParameterizedSQL(
      sql,
      params,
      tableName,
      operationType,
    );
  }
  /**
   * Fetch the stored row after an UPDATE so CDC emits canonical data.
   * @param {string} tableName - Table name.
   * @param {Object} whereClause - WHERE clause values for the updated row.
   * @return {Object|null} Canonical row or null when unavailable.
   * @private
   */
  fetchUpdatedCDCRow(tableName, whereClause) {
    return this.syncCDCGeneratorDependencies().fetchUpdatedRow(
      tableName,
      whereClause,
    );
  }
  /**
   * Parse values from SQL VALUES clause.
   * Delegates to partition-sql-parser.js.
   * @param {string} valuesStr - Values string.
   * @return {Array} Parsed values.
   * @private
   */
  parseValuesFromSQL(valuesStr) {
    return this.syncCDCGeneratorDependencies().parseValuesFromSQL(valuesStr);
  }
  /**
   * Parse a single value from SQL.
   * Delegates to partition-sql-parser.js.
   * @param {string} val - Value string.
   * @return {*} Parsed value.
   * @private
   */
  parseValue(val) {
    return this.syncCDCGeneratorDependencies().parseValue(val);
  }
  /**
   * Allocate next CDC event sequence number.
   * Delegates to partition-cdc-delivery.js.
   * @return {number} Monotonic sequence number.
   * @private
   */
  nextCDCEventSequenceNumber() {
    return this.cdcDelivery.nextCDCEventSequenceNumber();
  }
  /**
   * Buffer one CDC event for retry and schedule replay when possible.
   * Delegates to partition-cdc-delivery.js.
   * @param {Object} cdcEvent - Event payload.
   * @param {string} reason - Buffering reason.
   * @return {boolean} True when buffered, false when dropped.
   * @private
   */
  bufferCDCEventForRetry(cdcEvent, reason) {
    return this.cdcDelivery.bufferCDCEventForRetry(cdcEvent, reason);
  }
  /**
   * Schedule buffered CDC replay with bounded backoff.
   * Delegates to partition-cdc-delivery.js.
   * @param {string} reason - Trigger reason.
   * @private
   */
  scheduleBufferedCDCReplay(reason) {
    this.cdcDelivery.scheduleBufferedCDCReplay(reason);
  }
  /**
   * Replay buffered CDC events to current subscribers.
   * Delegates to partition-cdc-delivery.js.
   * @param {string} reason - Trigger reason.
   * @return {Promise<void>}
   * @private
   */
  async flushBufferedCDCEvents(reason) {
    return this.cdcDelivery.flushBufferedCDCEvents(reason);
  }
  /**
   * Resolve a stable subscriber identifier.
   * Delegates to partition-cdc-delivery.js.
   * @param {Function|Object} subscriber - Subscriber.
   * @param {Object} options - Subscription options.
   * @return {string} Stable subscriber identifier.
   * @private
   */
  resolveCDCSubscriberId(subscriber, options = {}) {
    return this.cdcDelivery.resolveCDCSubscriberId(subscriber, options);
  }
  /**
   * Deliver one vector of CDC events to a subscriber callback/object.
   * Delegates to partition-cdc-delivery.js.
   * @param {Function|Object} subscriber - Subscriber callback/object.
   * @param {Array<Object>} events - A dense, ordered, frozen vector of one
   *   table and one partition.
   * @return {Promise<*>} The subscriber's answer.
   * @private
   */
  async deliverCDCEventToSubscriber(subscriber, events) {
    return this.cdcDelivery.deliverCDCEventToSubscriber(subscriber, events);
  }
  /**
   * Create a wrapper that enriches stream metadata for one subscriber.
   * Delegates to partition-cdc-delivery.js.
   * @param {Function|Object} subscriber - Target subscriber.
   * @param {Object} subscriptionState - Mutable state for this subscriber.
   * @return {Function} Wrapper callback.
   * @private
   */
  buildCDCSubscriberWrapper(subscriber, subscriptionState) {
    return this.cdcDelivery.buildCDCSubscriberWrapper(
      subscriber,
      subscriptionState,
    );
  }
  /**
   * Subscribe to CDC with explicit handshake acknowledgment and catch-up.
   * Delegates to partition-cdc-delivery.js.
   * @param {Function|Object} subscriber - Subscriber function or object.
   * @param {Object} [options] - Handshake options.
   * @param {string} [options.subscriberId] - Stable subscriber identifier.
   * @return {Promise<Object>} Handshake acknowledgment.
   */
  async subscribeToCDCWithHandshake(subscriber, options = {}) {
    return this.cdcDelivery.subscribeToCDCWithHandshake(subscriber, options);
  }
  /**
   * Subscribe to CDC events from this partition.
   * Delegates to partition-cdc-delivery.js.
   * @param {Function|Object} subscriber - Subscriber function or object.
   */
  subscribeToCDC(subscriber) {
    this.cdcDelivery.subscribeToCDC(subscriber);
  }
  /**
   * Unsubscribe from CDC events.
   * Delegates to partition-cdc-delivery.js.
   * @param {Function|Object} subscriber - Subscriber to remove.
   */
  unsubscribeFromCDC(subscriber) {
    this.cdcDelivery.unsubscribeFromCDC(subscriber);
  }
  /**
   * Get CDC subscription diagnostics for this partition.
   * Delegates to partition-cdc-delivery.js.
   * @return {Object} CDC subscription diagnostics.
   */
  getCDCSubscriptionDiagnostics() {
    return this.cdcDelivery.getCDCSubscriptionDiagnostics();
  }
  /**
   * Calculate the partition size using SQLite pragmas.
   * @return {Promise<number>} Size in bytes.
   */
  async calculatePartitionSize() {
    if (!this.db) {
      return 0;
    }
    try {
      const pageCount = this.db.pragma(PARTITION_SERVICE_DB.PRAGMA_PAGE_COUNT, {
        simple: true,
      });
      const pageSize = this.db.pragma(PARTITION_SERVICE_DB.PRAGMA_PAGE_SIZE, {
        simple: true,
      });
      const pragmaSizeBytes = pageCount * pageSize;
      if (
        this.dbPath === PARTITION_SERVICE_DEFAULT.MEMORY_DB_PATH ||
        CONTROL_PLANE_PARTITION_IDS.has(this.partitionId)
      ) {
        return pragmaSizeBytes;
      }
      return Math.max(pragmaSizeBytes, this.calculateOnDiskPartitionSize());
    } catch (error) {
      this.logger.error(PARTITION_SERVICE_ERROR_MSG.PARTITION_SIZE_FAILED, {
        partitionId: this.partitionId,
        error: error.message,
      });
      return 0;
    }
  }
  calculateOnDiskPartitionSize() {
    if (
      typeof this.dbPath !== 'string' ||
      this.dbPath.length === 0 ||
      this.dbPath === PARTITION_SERVICE_DEFAULT.MEMORY_DB_PATH
    ) {
      return 0;
    }
    let totalSizeBytes = 0;
    for (const candidatePath of [this.dbPath, `${this.dbPath}-wal`]) {
      try {
        totalSizeBytes += fs.statSync(candidatePath).size;
      } catch (error) {
        if (error?.code !== PARTITION_SERVICE_LITERAL.ENOENT) {
          throw error;
        }
      }
    }
    return totalSizeBytes;
  }
  /**
   * Update the partition size and emit event.
   * @return {Promise<void>}
   */
  async updatePartitionSize() {
    try {
      const sizeBytes = await this.calculatePartitionSize();
      this.sizeBytes = sizeBytes;
      this.lastSizeUpdate = this.timeSource.now();
      this.logger.debug(PARTITION_SERVICE_LOG_MSG.PARTITION_SIZE_UPDATED, {
        partitionId: this.partitionId,
        sizeBytes,
        sizeMB: (
          sizeBytes / PARTITION_SERVICE_VALUE.SIZE_BYTES_DIVISOR
        ).toFixed(PARTITION_SERVICE_VALUE.SIZE_MB_PRECISION),
      });
      this.emit(PARTITION_SERVICE_EVENT.SIZE_UPDATED, {
        partitionId: this.partitionId,
        sizeBytes,
        timestamp: this.lastSizeUpdate,
      });
      await this.persistPartitionSize(sizeBytes);
    } catch (error) {
      this.logger.error(
        PARTITION_SERVICE_ERROR_MSG.PARTITION_SIZE_UPDATE_FAILED,
        {partitionId: this.partitionId, error: error.message},
      );
    }
  }
  /**
   * Schedule an asynchronous size update (debounced).
   * @private
   */
  scheduleSizeUpdate() {
    if (this.isSystemTable === true || this.tableName === TABLES.PARTITIONS) {
      return;
    }
    if (this.sizeUpdatePending) {
      return;
    }
    const timeSinceLastUpdate = this.timeSource.now() - this.lastSizeUpdate;
    if (timeSinceLastUpdate < this.sizeUpdateDebounceMs) {
      return;
    }
    this.sizeUpdatePending = true;
    // The debounced update is this replica's next turn. A replica that owns
    // a clock takes it from there - hosted replicas do, exactly as the peer
    // reconciliation hop and the commit scheduler already do; otherwise
    // setImmediate stays, because a zero-delay timer is a DIFFERENT
    // event-loop phase and swapping one for the other would change
    // production's ordering, not just its substrate.
    const hop = async () => {
      try {
        await this.updatePartitionSize();
      } finally {
        this.sizeUpdatePending = false;
      }
    };
    if (this.providedTimeSource) {
      this.providedTimeSource.setTimeout(hop, 0);
      return;
    }
    setImmediate(hop);
  }
  /**
   * Start periodic size updates.
   * @private
   */
  startPeriodicSizeUpdates() {
    startPartitionSizeCadence(this);
  }
  /**
   * Stop periodic size updates.
   * @private
   */
  stopPeriodicSizeUpdates() {
    stopPartitionSizeCadence(this);
  }
}

export {PartitionServiceCdcStreamBase};
