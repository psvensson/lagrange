/**
 * Owner of per-shard retained read-view custody and local partition page reads
 * for Call-shard paged execution (Q3 / 0.4.1 physical custody repair).
 */

import {
  CUSTODY_STATE,
  POLICY_DOMAIN,
  endStorageIncarnationCustody,
  isIncarnationAdmissible,
  markCustodyCloseFailed,
  recordUnclosedReaderCustody,
  registerRetainedReaderCustody,
  resolveStorageIncarnation,
  unregisterRetainedReaderCustody,
} from '../storage/retained-read-view-custody.js';
import {
  applyOpenedSnapshotToView,
  buildViewRecord,
  closeReaderHandle,
  queryRowsFromRetainedView,
  recomputeRetainedByteTotals,
  resolvePrevTuple,
  toPagedCellBatch,
  validateReadBarrier,
} from './call-shard-read-view-accounting.js';
import {
  PAGED_CONSISTENCY_SCOPE,
  PAGED_EXECUTION_ERROR_CODE,
  buildKeysetPageCursor,
  createPagedRoutingError,
  measureAndVerifyPageRows,
  resolveDeterministicKeyColumns,
  sha256Hex,
} from './call-shard-read-view-cursor.js';
import {
  VIEW_ERROR_MSG,
  assertAcquisitionPreconditions,
  assertViewActive,
  isViewTimedOut,
  openFileSnapshotHandle,
  openQuerySnapshotHandle,
  resolveCheckTargetService,
  resolveEffectiveDeadline,
  resolveManagerLimits,
} from './call-shard-read-view-policies.js';
import {
  POOL_RETURN_OUTCOME,
  createShardReadViewReaderPool,
} from './call-shard-read-view-reader-pool.js';

const DEFAULT_PAGE_ROW_BOUND = 4096;
const DEFAULT_PAGE_BYTE_BOUND = 8388608;
const DEFAULT_ATTEMPT_ID = 'attempt-1';
const INVALIDATED_DEFAULT_REASON = 'invalidated';
const PARTITION_VERSION_CHANGED_REASON = 'partition_version_changed';
const STORAGE_INCARNATION_CHANGED_REASON = 'storage_incarnation_changed';
const VIEW_EXPIRED_REASON = 'view_expired';
const MANAGER_SHUTDOWN_REASON = 'manager_shutdown';
const CLOSE_MODE_RELEASE = 'release';
const CLOSE_MODE_INVALIDATE = 'invalidate';
const DEFAULT_CLOSE_FAILED_REASON = 'close_failed';
const MAX_TRACKED_EXPIRED_VIEW_IDS = 1024;

function createShardReadViewManager(options = {}) {
  const limits = resolveManagerLimits(options);
  const customCloseReader = options.closeReader ?? null;
  const activeViews = new Map();
  const unclosedViews = new Map();
  const openingViews = new Map();
  const expiredReapedViewIds = new Set();
  let viewCounter = 0;
  let reapedViewCount = 0;
  let closeFailureCount = 0;
  let isShutdown = false;
  let reaperTimer = null;
  const readerPool = createShardReadViewReaderPool({
    idleReaderTtlMs: limits.idleReaderTtlMs,
    maxIdleReaders: limits.maxIdleReaders,
    nowProvider: limits.nowProvider,
    onUnclosedEntry: () => {
      if (!isShutdown) {
        ensureReaperRunning();
      }
    },
  });

  function refreshTotals(observedWalBytesByDbPath = null) {
    return recomputeRetainedByteTotals(
      activeViews, unclosedViews, observedWalBytesByDbPath);
  }

  function hasRetainedWorkForReaper() {
    return activeViews.size > 0 || unclosedViews.size > 0 ||
      openingViews.size > 0 || readerPool.stats().unclosedCount > 0;
  }

  function maybeStopReaper() {
    if (reaperTimer && !hasRetainedWorkForReaper()) {
      clearInterval(reaperTimer);
      reaperTimer = null;
    }
  }

  function ensureReaperRunning() {
    if (isShutdown || reaperTimer || !Number.isFinite(limits.reapIntervalMs) ||
        limits.reapIntervalMs <= 0) {
      return;
    }
    reaperTimer = setInterval(() => {
      reapExpiredViews(limits.nowProvider());
    }, limits.reapIntervalMs);
    reaperTimer.unref?.();
  }

  function armReaperIfRetained() {
    if (hasRetainedWorkForReaper()) {
      ensureReaperRunning();
    }
  }

  function recordCloseFailure(view, closeResult, reason) {
    closeFailureCount += 1;
    view.custodyState = CUSTODY_STATE.CLOSING_FAILED;
    view.closeAttempts += 1;
    view.lastCloseError = closeResult.error ?
      String(closeResult.error.message) :
      DEFAULT_CLOSE_FAILED_REASON;
    view.fenced = true;
    view.invalidated = true;
    view.invalidationReason = reason;
    openingViews.delete(view.readViewId);
    activeViews.delete(view.readViewId);
    unclosedViews.set(view.readViewId, view);
    if (!markCustodyCloseFailed(view.readViewId, closeResult.error)) {
      recordUnclosedReaderCustody({
        closeHandler: (nextReason) => invalidateReadView(view.readViewId, nextReason),
        error: closeResult.error,
        incarnation: view.incarnation,
        policyDomain: view.policyDomain,
        viewId: view.readViewId,
      });
    }
    refreshTotals();
    if (unclosedViews.size > 0 && !isShutdown) {
      ensureReaperRunning();
    }
    return false;
  }

  function canReturnViewReaderToPool(view, mode) {
    if (mode !== CLOSE_MODE_RELEASE || customCloseReader !== null ||
        isShutdown || !view.readerDb || !view.incarnation?.dbPath ||
        view.custodyState !== CUSTODY_STATE.ACTIVE || !readerPool.canPool()) {
      return false;
    }
    const currentIncarnation = resolveStorageIncarnation(view.partitionServiceRef);
    return currentIncarnation.incarnationKey === view.incarnation.incarnationKey &&
      isIncarnationAdmissible(currentIncarnation);
  }

  function closeAndSettleView(view, mode, reason) {
    let settledInPool = false;
    if (canReturnViewReaderToPool(view, mode)) {
      const returnResult = readerPool.returnIdleReader(
        view.incarnation, view.readerDb, limits.nowProvider());
      settledInPool = returnResult.outcome === POOL_RETURN_OUTCOME.POOLED;
    }
    if (!settledInPool) {
      const closeResult = closeReaderHandle(view.readerDb, view, customCloseReader);
      if (!closeResult.closed) {
        return recordCloseFailure(view, closeResult, reason);
      }
    }
    view.custodyState = CUSTODY_STATE.CLOSED;
    view.readerDb = null;
    view.fenced = true;
    if (mode === CLOSE_MODE_RELEASE) {
      view.released = true;
    } else {
      view.invalidated = true;
      view.invalidationReason = reason;
    }
    openingViews.delete(view.readViewId);
    activeViews.delete(view.readViewId);
    unclosedViews.delete(view.readViewId);
    unregisterRetainedReaderCustody(view.readViewId);
    if (activeViews.size > 0 || unclosedViews.size > 0) {
      refreshTotals();
    }
    maybeStopReaper();
    return true;
  }

  function lookupManagedView(readViewId) {
    return activeViews.get(readViewId) ??
      unclosedViews.get(readViewId) ??
      openingViews.get(readViewId) ??
      null;
  }

  function releaseReadView(readViewId) {
    const view = lookupManagedView(readViewId);
    if (!view) return false;
    return closeAndSettleView(view, CLOSE_MODE_RELEASE, INVALIDATED_DEFAULT_REASON);
  }

  function invalidateReadView(readViewId, reason = INVALIDATED_DEFAULT_REASON) {
    const view = lookupManagedView(readViewId);
    if (!view) return false;
    return closeAndSettleView(view, CLOSE_MODE_INVALIDATE, reason);
  }

  function retryUnclosedViews(closedIds, failedIds) {
    for (const view of [...unclosedViews.values()]) {
      const mode = view.released ? CLOSE_MODE_RELEASE : CLOSE_MODE_INVALIDATE;
      if (closeAndSettleView(view, mode, view.invalidationReason)) {
        closedIds.push(view.readViewId);
      } else {
        failedIds.push(view.readViewId);
      }
    }
  }

  function trackExpiredViewId(readViewId) {
    if (expiredReapedViewIds.has(readViewId)) {
      return;
    }
    if (expiredReapedViewIds.size >= MAX_TRACKED_EXPIRED_VIEW_IDS) {
      const earliestEntry = expiredReapedViewIds.values().next().value;
      if (earliestEntry !== undefined) {
        expiredReapedViewIds.delete(earliestEntry);
      }
    }
    expiredReapedViewIds.add(readViewId);
  }

  function reapActiveViews(nowMs, closedIds, failedIds, excludeViewId = null) {
    for (const view of [...activeViews.values()]) {
      if (excludeViewId !== null && view.readViewId === excludeViewId) {
        continue;
      }
      const currentIncarnation = resolveStorageIncarnation(view.partitionServiceRef);
      const incarnationGone =
        currentIncarnation.incarnationKey !== view.incarnation.incarnationKey ||
        !isIncarnationAdmissible(currentIncarnation);
      if (isViewTimedOut(view, nowMs, limits) || incarnationGone) {
        const reason = incarnationGone ?
          STORAGE_INCARNATION_CHANGED_REASON :
          VIEW_EXPIRED_REASON;
        if (!incarnationGone) {
          trackExpiredViewId(view.readViewId);
        }
        reapedViewCount += 1;
        if (closeAndSettleView(view, CLOSE_MODE_INVALIDATE, reason)) {
          closedIds.push(view.readViewId);
        } else {
          failedIds.push(view.readViewId);
        }
      }
    }
  }

  function reapExpiredViewsInternal(nowMs, excludeViewId = null) {
    const closedIds = [];
    const failedIds = [];
    retryUnclosedViews(closedIds, failedIds);
    reapActiveViews(nowMs, closedIds, failedIds, excludeViewId);
    const poolReap = readerPool.reapExpired(nowMs);
    failedIds.push(...poolReap.failedIds);
    const totals = refreshTotals();
    maybeStopReaper();
    return {closedIds, failedIds, totals};
  }

  function reapExpiredViews(nowMs = limits.nowProvider()) {
    const {closedIds, failedIds} = reapExpiredViewsInternal(nowMs);
    return Object.freeze({closedIds, failedIds});
  }

  function releaseAttemptReadViews(invocationId, attemptId = null) {
    let releasedCount = 0;
    for (const collection of [activeViews, unclosedViews]) {
      for (const [viewId, view] of [...collection.entries()]) {
        if (view.invocationId === invocationId &&
            (attemptId === null || view.attemptId === attemptId) &&
            releaseReadView(viewId)) {
          releasedCount += 1;
        }
      }
    }
    return releasedCount;
  }

  function attachOpenedReaderCustody(viewRecord, readerDb, incarnation) {
    viewRecord.readerDb = readerDb;
    if (!isIncarnationAdmissible(incarnation)) {
      closeAndSettleView(
        viewRecord,
        CLOSE_MODE_INVALIDATE,
        STORAGE_INCARNATION_CHANGED_REASON,
      );
      throw createPagedRoutingError(
        PAGED_EXECUTION_ERROR_CODE.READ_VIEW_UNAVAILABLE,
        VIEW_ERROR_MSG.INCARNATION_ENDED,
      );
    }
    registerRetainedReaderCustody({
      closeHandler: (reason) => invalidateReadView(viewRecord.readViewId, reason),
      incarnation,
      policyDomain: POLICY_DOMAIN.QUERY_READ_VIEW,
      viewId: viewRecord.readViewId,
    });
  }

  function settleOpeningFailure(viewRecord, partitionService, err) {
    openingViews.delete(viewRecord.readViewId);
    if (viewRecord.custodyState === CUSTODY_STATE.ACTIVE && viewRecord.readerDb) {
      closeAndSettleView(viewRecord, CLOSE_MODE_INVALIDATE, err.message);
    }
    const currentIncarnation = resolveStorageIncarnation(partitionService);
    if (!isIncarnationAdmissible(currentIncarnation) ||
        viewRecord.custodyState !== CUSTODY_STATE.ACTIVE) {
      if (err.pagedCode === PAGED_EXECUTION_ERROR_CODE.READ_VIEW_UNAVAILABLE) {
        throw err;
      }
      if (!isIncarnationAdmissible(currentIncarnation)) {
        throw createPagedRoutingError(
          PAGED_EXECUTION_ERROR_CODE.READ_VIEW_UNAVAILABLE,
          VIEW_ERROR_MSG.INCARNATION_ENDED,
          {cause: err},
        );
      }
    }
    throw err;
  }

  function assertOpenedViewHealthyAndBounded(
    viewRecord, partitionService, observedWalBytesByDbPath = null,
  ) {
    const currentIncarnation = resolveStorageIncarnation(partitionService);
    if (viewRecord.custodyState !== CUSTODY_STATE.ACTIVE ||
        !isIncarnationAdmissible(currentIncarnation)) {
      if (viewRecord.custodyState === CUSTODY_STATE.ACTIVE) {
        closeAndSettleView(
          viewRecord,
          CLOSE_MODE_INVALIDATE,
          STORAGE_INCARNATION_CHANGED_REASON,
        );
      }
      throw createPagedRoutingError(
        PAGED_EXECUTION_ERROR_CODE.READ_VIEW_UNAVAILABLE,
        VIEW_ERROR_MSG.INCARNATION_ENDED,
      );
    }
    const postTotals = refreshTotals(observedWalBytesByDbPath);
    if (postTotals.totalObservedWalBytes > limits.maxRetainedWalBytes ||
        postTotals.totalPinnedBytes > limits.maxRetainedBytes) {
      closeAndSettleView(
        viewRecord,
        CLOSE_MODE_INVALIDATE,
        VIEW_ERROR_MSG.BYTE_LIMIT_REACHED,
      );
      throw createPagedRoutingError(
        PAGED_EXECUTION_ERROR_CODE.READ_VIEW_UNAVAILABLE,
        postTotals.totalObservedWalBytes > limits.maxRetainedWalBytes ?
          VIEW_ERROR_MSG.WAL_BYTE_LIMIT_REACHED :
          VIEW_ERROR_MSG.BYTE_LIMIT_REACHED,
      );
    }
  }

  function finalizeOpenedReadView(
    viewRecord, opened, partitionService, incarnation, preTotals, deferReaper,
  ) {
    openingViews.delete(viewRecord.readViewId);
    applyOpenedSnapshotToView(viewRecord, opened);
    if (!opened.readerDb && viewRecord.custodyState === CUSTODY_STATE.ACTIVE &&
        isIncarnationAdmissible(resolveStorageIncarnation(partitionService))) {
      registerRetainedReaderCustody({
        closeHandler: (reason) => invalidateReadView(viewRecord.readViewId, reason),
        incarnation,
        policyDomain: POLICY_DOMAIN.QUERY_READ_VIEW,
        viewId: viewRecord.readViewId,
      });
    }
    if (viewRecord.custodyState === CUSTODY_STATE.ACTIVE) {
      activeViews.set(viewRecord.readViewId, viewRecord);
    }
    let turnObservedWalBytes = null;
    if (!options.onSnapshotStage && incarnation.dbPath &&
        Number.isFinite(opened.observedWalBytes)) {
      turnObservedWalBytes = new Map(preTotals.walBytesByDbPath);
      turnObservedWalBytes.set(incarnation.dbPath, opened.observedWalBytes);
    }
    assertOpenedViewHealthyAndBounded(
      viewRecord, partitionService, turnObservedWalBytes);
    if (!deferReaper) {
      ensureReaperRunning();
    }
  }

  function resolveExpectedBarrierIdentity(partitionId, partitionService) {
    const expectedPartitionId =
      typeof partitionId === 'string' && partitionId.length > 0 ?
        partitionId :
        partitionService?.partitionId;
    return {
      expectedPartitionId,
      expectedReplicaId: partitionService?.replicaId,
    };
  }

  async function acquireReadView({
    invocationId, attemptId = DEFAULT_ATTEMPT_ID, partitionId,
    partitionVersion = 1, bindingVersionId = null, hostNodeId = null,
    partitionService, deadlineMs, statement, keyColumns, boundParameters = [],
    deferReaper = false, readBarrier = null,
  }) {
    const nowMs = limits.nowProvider();
    const {totals: preTotals} = reapExpiredViewsInternal(nowMs);
    const incarnation = resolveStorageIncarnation(partitionService);
    assertAcquisitionPreconditions({
      deadlineMs, incarnation, isShutdown, maxViews: limits.maxRetainedViews,
      nowMs, partitionService,
      retainedCount: activeViews.size + unclosedViews.size + openingViews.size,
    });
    const {expectedPartitionId, expectedReplicaId} =
      resolveExpectedBarrierIdentity(partitionId, partitionService);
    const certifiedReadBarrier = validateReadBarrier(
      readBarrier, expectedPartitionId, expectedReplicaId);
    viewCounter += 1;
    const readViewId =
      `rv:${PAGED_CONSISTENCY_SCOPE}:${invocationId}:` +
      `${attemptId}:${partitionId}:${viewCounter}`;
    const viewRecord = buildViewRecord({
      attemptId, bindingVersionId, certifiedReadBarrier, createdAtMs: nowMs,
      deadlineMs, hostNodeId, incarnation, invocationId, keyColumns,
      nativeHandleBytes: incarnation.dbPath ? limits.nativeHandleOverheadBytes : 0,
      partitionId, partitionService, partitionVersion, readViewId,
      readerDb: null, snapshotBufferBytes: 0, snapshotMeta: null, snapshotRows: null,
    });
    openingViews.set(readViewId, viewRecord);
    let opened;
    try {
      opened = incarnation.dbPath ?
        openFileSnapshotHandle({
          acquireReader: (targetIncarnation) =>
            readerPool.acquireReader(targetIncarnation, nowMs),
          incarnation, limits,
          onOpenedReader: (readerDb) =>
            attachOpenedReaderCustody(viewRecord, readerDb, incarnation),
          options, partitionId, readBarrier: certifiedReadBarrier, totals: preTotals,
        }) :
        await openQuerySnapshotHandle({
          boundParameters, deadlineMs, keyColumns, limits,
          partitionService, readBarrier: certifiedReadBarrier, statement, totals: preTotals,
        });
    } catch (err) {
      settleOpeningFailure(viewRecord, partitionService, err);
    }
    finalizeOpenedReadView(
      viewRecord, opened, partitionService, incarnation, preTotals, deferReaper);
    return viewRecord;
  }

  function assertHealthyReadView(view, request, nowMs = limits.nowProvider()) {
    assertViewActive(view);
    if (nowMs >= resolveEffectiveDeadline(request, view) ||
        isViewTimedOut(view, nowMs, limits)) {
      trackExpiredViewId(view.readViewId);
      invalidateReadView(view.readViewId, VIEW_EXPIRED_REASON);
      throw createPagedRoutingError(
        PAGED_EXECUTION_ERROR_CODE.READ_VIEW_EXPIRED,
        VIEW_ERROR_MSG.VIEW_EXPIRED,
      );
    }
    if (request.partitionVersion !== undefined &&
        Number(request.partitionVersion) !== Number(view.partitionVersion)) {
      invalidateReadView(view.readViewId, PARTITION_VERSION_CHANGED_REASON);
      throw createPagedRoutingError(
        PAGED_EXECUTION_ERROR_CODE.READ_VIEW_LOST,
        VIEW_ERROR_MSG.PARTITION_GEN_CHANGED,
      );
    }
    const currentIncarnation = resolveStorageIncarnation(
      resolveCheckTargetService(request, view),
    );
    if (currentIncarnation.incarnationKey !== view.incarnation.incarnationKey ||
        !isIncarnationAdmissible(currentIncarnation)) {
      invalidateReadView(view.readViewId, STORAGE_INCARNATION_CHANGED_REASON);
      throw createPagedRoutingError(
        PAGED_EXECUTION_ERROR_CODE.READ_VIEW_LOST,
        VIEW_ERROR_MSG.STORAGE_INCARNATION_CHANGED,
      );
    }
  }

  function maybeReapOtherViewsOnRead(nowMs, currentReadViewId) {
    if (activeViews.size > 1 || unclosedViews.size > 0 ||
        readerPool.stats().unclosedCount > 0) {
      reapExpiredViewsInternal(nowMs, currentReadViewId);
    }
  }

  function resolveActiveViewForPage(readViewId, request) {
    const nowMs = limits.nowProvider();
    const view = activeViews.get(readViewId);
    if (!view && expiredReapedViewIds.has(readViewId)) {
      reapExpiredViews(nowMs);
      throw createPagedRoutingError(
        PAGED_EXECUTION_ERROR_CODE.READ_VIEW_EXPIRED,
        VIEW_ERROR_MSG.VIEW_EXPIRED,
      );
    }
    assertHealthyReadView(view, request, nowMs);
    view.lastReadAtMs = nowMs;
    maybeReapOtherViewsOnRead(nowMs, view.readViewId);
    if (activeViews.get(view.readViewId) !== view) {
      throw createPagedRoutingError(
        PAGED_EXECUTION_ERROR_CODE.READ_VIEW_LOST,
        VIEW_ERROR_MSG.VIEW_LOST,
      );
    }
    assertViewActive(view);
    return view;
  }

  function readPage(request) {
    const {
      readViewId, statement, keyColumns,
      boundParameters = [], pageCursor = null, pageIndex = 0,
      pageRowBound = DEFAULT_PAGE_ROW_BOUND,
      pageByteBound = DEFAULT_PAGE_BYTE_BOUND,
    } = request;
    const view = resolveActiveViewForPage(readViewId, request);
    const resolvedKeys = Array.isArray(keyColumns) && keyColumns.length > 0 ?
      keyColumns : resolveDeterministicKeyColumns(statement);
    const prevTuple = resolvePrevTuple(
      pageCursor, pageIndex, resolvedKeys, readViewId);
    const {rows, hasMore} = queryRowsFromRetainedView(
      view, statement, resolvedKeys, boundParameters, prevTuple, pageRowBound);
    const {lastTuple, pageBytes} = measureAndVerifyPageRows(
      rows, resolvedKeys, prevTuple, pageByteBound);
    const nextCursor = rows.length > 0 ?
      buildKeysetPageCursor({
        keyColumns: resolvedKeys, lastKeyTuple: lastTuple, pageIndex, readViewId,
      }) : pageCursor;
    const batch = toPagedCellBatch(rows, pageRowBound);
    const inputDigest = sha256Hex(JSON.stringify({
      boundParameters, pageIndex, readViewId, rowCount: rows.length, rows,
    }));
    return Object.freeze({
      batch,
      pageMeta: Object.freeze({
        ...(view.certifiedReadBarrier ?
          {certifiedReadBarrier: view.certifiedReadBarrier} : {}),
        checkpointGeneration: view.checkpointGeneration,
        consistencyScope: PAGED_CONSISTENCY_SCOPE,
        hasMore,
        inputDigest,
        keyColumns: resolvedKeys,
        nextCursor,
        pageBytes,
        pageIndex,
        readViewId,
        rowCount: rows.length,
        schemaVersion: view.schemaVersion,
        snapshotAppliedIndex: view.snapshotAppliedIndex,
        snapshotTerm: view.snapshotTerm,
        storageIncarnationId: view.storageIncarnationId,
      }),
      rows,
    });
  }

  function stats() {
    const nowMs = limits.nowProvider();
    reapActiveViews(nowMs, [], []);
    readerPool.reapExpired(nowMs);
    maybeStopReaper();
    const totals = refreshTotals();
    return Object.freeze({
      activeViewCount: activeViews.size,
      closeFailureCount,
      readerPool: readerPool.stats(),
      reapedViewCount,
      reaperArmed: Boolean(reaperTimer),
      retainedViewCount: activeViews.size + unclosedViews.size,
      totalNativeHandleBytes: totals.totalNativeHandleBytes,
      totalObservedWalBytes: totals.totalObservedWalBytes,
      totalPinnedBytes: totals.totalPinnedBytes,
      totalSnapshotBufferBytes: totals.totalSnapshotBufferBytes,
      unclosedViewCount: unclosedViews.size,
    });
  }

  function shutdown() {
    isShutdown = true;
    if (reaperTimer) {
      clearInterval(reaperTimer);
      reaperTimer = null;
    }
    const closedIds = [];
    const failedIds = [];
    for (const view of [
      ...activeViews.values(),
      ...unclosedViews.values(),
      ...openingViews.values(),
    ]) {
      if (closeAndSettleView(view, CLOSE_MODE_INVALIDATE, MANAGER_SHUTDOWN_REASON)) {
        closedIds.push(view.readViewId);
      } else {
        failedIds.push(view.readViewId);
      }
    }
    const poolShutdown = readerPool.shutdown();
    failedIds.push(...poolShutdown.failedIds);
    return Object.freeze({
      closedIds: Object.freeze(closedIds),
      closedPooledReaderIds: poolShutdown.closedIds,
      failedIds: Object.freeze(failedIds),
      ok: failedIds.length === 0,
    });
  }

  return Object.freeze({
    acquireReadView,
    armReaperIfRetained,
    getCustodyRecord: (readViewId) =>
      activeViews.get(readViewId) || unclosedViews.get(readViewId) || null,
    getReadView: (readViewId) => activeViews.get(readViewId) || null,
    invalidateReadView,
    readPage,
    reapExpiredViews,
    releaseAttemptReadViews,
    releaseReadView,
    retireStorageIncarnation: (target, reason) =>
      endStorageIncarnationCustody(target, reason),
    shutdown,
    stats,
  });
}

const HANDLER_READ_VIEW_MANAGERS = new WeakMap();

function getHandlerReadViewManager(handler) {
  if (handler?.readViewManager) return handler.readViewManager;
  let mgr = HANDLER_READ_VIEW_MANAGERS.get(handler);
  if (!mgr) {
    mgr = createShardReadViewManager();
    HANDLER_READ_VIEW_MANAGERS.set(handler, mgr);
  }
  return mgr;
}

function resolvePageReadBounds(pageRequest, invocation) {
  return {
    pageByteBound: pageRequest.pageByteBound ??
      invocation?.callCell?.batchByteBound ?? DEFAULT_PAGE_BYTE_BOUND,
    pageRowBound: pageRequest.pageRowBound ??
      invocation?.callCell?.batchRowBound ?? DEFAULT_PAGE_ROW_BOUND,
  };
}

async function ensureHandlerReadViewId({
  mgr, pageRequest, keyColumns, route, boundParameters, deferReaper,
  invocation, handler, payload, partitionService, partitionVersion,
}) {
  if (pageRequest.readViewId) return pageRequest.readViewId;
  if ((pageRequest.pageIndex ?? 0) > 0) {
    throw createPagedRoutingError(
      PAGED_EXECUTION_ERROR_CODE.READ_VIEW_LOST,
      VIEW_ERROR_MSG.MISSING_READ_VIEW_ID,
    );
  }
  const view = await mgr.acquireReadView({
    attemptId: pageRequest.attemptId || DEFAULT_ATTEMPT_ID,
    bindingVersionId: route.bindingVersionId ?? null,
    boundParameters,
    deadlineMs: invocation.deadlineMs,
    deferReaper,
    hostNodeId: handler.nodeId ?? null,
    invocationId: invocation.id,
    keyColumns,
    partitionId: payload.partitionId,
    partitionService,
    partitionVersion,
    statement: route.statement,
  });
  return view.readViewId;
}

async function executeLocalShardPageRead({
  handler, partitionService, payload, route, invocation, boundParameters,
}) {
  const pageRequest = payload.pageRequest;
  const mgr = getHandlerReadViewManager(handler);
  const keyColumns = resolveDeterministicKeyColumns(route.statement, {
    pageKey: pageRequest.pageKey ?? route.pageKey,
  });
  const partitionVersion = Number(
    payload?.partitionFence?.partitionVersion ?? 1);
  const acquiredHere = !pageRequest.readViewId;
  const willReleaseFinal = pageRequest.releaseOnFinalPage !== false;
  const deferReaper = acquiredHere && willReleaseFinal;
  const readViewId = await ensureHandlerReadViewId({
    boundParameters, deferReaper, handler, invocation, keyColumns,
    mgr, pageRequest, partitionService, partitionVersion, payload, route,
  });
  try {
    const {pageByteBound, pageRowBound} = resolvePageReadBounds(
      pageRequest, invocation);
    const pageResult = mgr.readPage({
      boundParameters,
      deadlineMs: invocation.deadlineMs,
      keyColumns,
      pageByteBound,
      pageCursor: pageRequest.pageCursor ?? null,
      pageIndex: pageRequest.pageIndex ?? 0,
      pageRowBound,
      partitionService,
      partitionVersion,
      readViewId,
      statement: route.statement,
    });
    if (!pageResult.pageMeta.hasMore && willReleaseFinal) {
      mgr.releaseReadView(readViewId);
    }
    return pageResult;
  } finally {
    if (deferReaper) {
      mgr.armReaperIfRetained();
    }
  }
}

export {
  createShardReadViewManager,
  executeLocalShardPageRead,
};
