/**
 * Bounded per-manager idle SQLite read-only reader pool for Call-shard
 * retained read views. Keyed strictly by storage `incarnation.incarnationKey`
 * and registered in `retained-read-view-custody.js` under
 * `POLICY_DOMAIN.IDLE_POOLED_QUERY_READER` so WAL truncation, replica unlink,
 * snapshot install, and incarnation retirement keep full custody invariants.
 */

import Database from 'better-sqlite3';
import {
  CUSTODY_STATE,
  POLICY_DOMAIN,
  isIncarnationAdmissible,
  markCustodyCloseFailed,
  recordUnclosedReaderCustody,
  registerRetainedReaderCustody,
  unregisterRetainedReaderCustody,
} from '../storage/retained-read-view-custody.js';
import {
  closeReaderHandle,
  rollbackReaderTransaction,
} from './call-shard-read-view-accounting.js';

const DEFAULT_MAX_IDLE_READERS = 32;
const DEFAULT_IDLE_READER_TTL_MS = 60000;
const MIN_TTL_SWEEP_DELAY_MS = 1;
const POOL_ENTRY_PREFIX = 'pool-rv';
const NO_INCARNATION_LABEL = 'inc';
const DEFAULT_CLOSE_FAILED_REASON = 'close_failed';
let nextPoolSeq = 0;

const POOL_RETURN_OUTCOME = Object.freeze({
  NOT_POOLABLE: 'not_poolable',
  POOLED: 'pooled',
  REGISTER_FAILED: 'register_failed',
  ROLLBACK_FAILED: 'rollback_failed',
});

const POOL_RETIRE_REASON = Object.freeze({
  CAPACITY_EVICTION: 'capacity_eviction',
  INCARNATION_INADMISSIBLE: 'incarnation_inadmissible',
  INVALID_HANDLE: 'invalid_handle',
  MANAGER_SHUTDOWN: 'manager_shutdown',
  TTL_EXPIRED: 'ttl_expired',
});

function resolveMaxIdleReaders(value) {
  if (value === undefined) {
    return DEFAULT_MAX_IDLE_READERS;
  }
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function resolveIdleReaderTtlMs(value) {
  if (value === undefined) {
    return DEFAULT_IDLE_READER_TTL_MS;
  }
  if (value === Number.POSITIVE_INFINITY ||
      (Number.isFinite(value) && value > 0)) {
    return value;
  }
  return 0;
}

function createShardReadViewReaderPool(options = {}) {
  nextPoolSeq += 1;
  const poolId = nextPoolSeq;
  const maxIdleReaders = resolveMaxIdleReaders(options.maxIdleReaders);
  const idleReaderTtlMs = resolveIdleReaderTtlMs(options.idleReaderTtlMs);
  const nowProvider = options.nowProvider ?? (() => Date.now());
  const onUnclosedEntry = options.onUnclosedEntry ?? null;
  const idleEntries = new Map();
  const byIncarnation = new Map();
  const unclosedEntries = new Map();
  let entrySeq = 0;
  let openCount = 0;
  let hitCount = 0;
  let missCount = 0;
  let evictionCount = 0;
  let closeFailureCount = 0;
  let ttlTimer = null;
  let isShutdown = false;

  function isTtlEnabled() {
    return Number.isFinite(idleReaderTtlMs) && idleReaderTtlMs > 0;
  }

  function isTtlPoolable() {
    return idleReaderTtlMs === Number.POSITIVE_INFINITY || isTtlEnabled();
  }

  function canPool() {
    return !isShutdown &&
      Number.isFinite(maxIdleReaders) &&
      maxIdleReaders > 0 &&
      isTtlPoolable();
  }

  function isEntryExpired(entry, nowMs) {
    return isTtlEnabled() && nowMs - entry.idleSinceMs >= idleReaderTtlMs;
  }

  function removeFromPoolIndexes(entry) {
    idleEntries.delete(entry.poolEntryId);
    const bucket = byIncarnation.get(entry.incarnationKey);
    if (!bucket) return;
    const idx = bucket.indexOf(entry);
    if (idx !== -1) {
      bucket.splice(idx, 1);
    }
    if (bucket.length === 0) {
      byIncarnation.delete(entry.incarnationKey);
    }
  }

  function closeIdleEntry(entry, reason) {
    if (entry.leased === true || entry.custodyState === CUSTODY_STATE.CLOSED) {
      removeFromPoolIndexes(entry);
      unregisterRetainedReaderCustody(entry.poolEntryId);
      return true;
    }
    removeFromPoolIndexes(entry);
    const closeResult = closeReaderHandle(entry.readerDb, entry, null);
    if (!closeResult.closed) {
      closeFailureCount += 1;
      entry.custodyState = CUSTODY_STATE.CLOSING_FAILED;
      entry.invalidationReason = reason;
      entry.lastCloseError = closeResult.error ?
        String(closeResult.error.message) :
        DEFAULT_CLOSE_FAILED_REASON;
      unclosedEntries.set(entry.poolEntryId, entry);
      if (!markCustodyCloseFailed(entry.poolEntryId, closeResult.error)) {
        recordUnclosedReaderCustody({
          closeHandler: (nextReason) => closeIdleEntry(entry, nextReason),
          error: closeResult.error,
          incarnation: entry.incarnation,
          policyDomain: POLICY_DOMAIN.IDLE_POOLED_QUERY_READER,
          readerDb: entry.readerDb,
          viewId: entry.poolEntryId,
        });
      }
      onUnclosedEntry?.();
      return false;
    }
    entry.custodyState = CUSTODY_STATE.CLOSED;
    entry.readerDb = null;
    unclosedEntries.delete(entry.poolEntryId);
    unregisterRetainedReaderCustody(entry.poolEntryId);
    return true;
  }

  function retryUnclosedEntries(closedIds, failedIds) {
    for (const entry of [...unclosedEntries.values()]) {
      if (closeIdleEntry(entry, entry.invalidationReason)) {
        closedIds.push(entry.poolEntryId);
      } else {
        failedIds.push(entry.poolEntryId);
      }
    }
  }

  function resolveEntryRetireReason(entry, nowMs) {
    if (!isIncarnationAdmissible(entry.incarnation)) {
      return POOL_RETIRE_REASON.INCARNATION_INADMISSIBLE;
    }
    if (!entry.readerDb || entry.readerDb.open !== true ||
        entry.readerDb.inTransaction === true) {
      return POOL_RETIRE_REASON.INVALID_HANDLE;
    }
    if (isEntryExpired(entry, nowMs)) {
      return POOL_RETIRE_REASON.TTL_EXPIRED;
    }
    return null;
  }

  function reapExpired(nowMs = nowProvider()) {
    const closedIds = [];
    const failedIds = [];
    retryUnclosedEntries(closedIds, failedIds);
    for (const entry of [...idleEntries.values()]) {
      const reason = resolveEntryRetireReason(entry, nowMs);
      if (!reason) continue;
      if (closeIdleEntry(entry, reason)) {
        closedIds.push(entry.poolEntryId);
      } else {
        failedIds.push(entry.poolEntryId);
      }
    }
    return Object.freeze({closedIds, failedIds});
  }

  function runTtlSweep() {
    ttlTimer = null;
    if (isShutdown) return;
    const nowMs = nowProvider();
    reapExpired(nowMs);
    if (idleEntries.size > 0) {
      ensureTtlTimer(nowMs);
    }
  }

  function ensureTtlTimer(nowMs) {
    if (isShutdown || ttlTimer || !isTtlEnabled() || idleEntries.size === 0) {
      return;
    }
    const oldest = idleEntries.values().next().value;
    if (!oldest) return;
    const delayMs = Math.max(
      MIN_TTL_SWEEP_DELAY_MS,
      oldest.idleSinceMs + idleReaderTtlMs - nowMs,
    );
    ttlTimer = setTimeout(runTtlSweep, delayMs);
    ttlTimer.unref?.();
  }

  function ensureIdleCapacity(nowMs) {
    if (idleEntries.size + unclosedEntries.size >= maxIdleReaders) {
      reapExpired(nowMs);
    }
    while (idleEntries.size + unclosedEntries.size >= maxIdleReaders) {
      const oldest = idleEntries.values().next().value;
      if (!oldest) break;
      evictionCount += 1;
      closeIdleEntry(oldest, POOL_RETIRE_REASON.CAPACITY_EVICTION);
    }
    return idleEntries.size + unclosedEntries.size < maxIdleReaders;
  }

  function acquireReader(incarnation, nowMs = nowProvider()) {
    const bucket = byIncarnation.get(incarnation.incarnationKey);
    while (bucket && bucket.length > 0) {
      const entry = bucket.pop();
      if (bucket.length === 0) {
        byIncarnation.delete(incarnation.incarnationKey);
      }
      idleEntries.delete(entry.poolEntryId);
      const retireReason = resolveEntryRetireReason(entry, nowMs);
      if (retireReason) {
        closeIdleEntry(entry, retireReason);
        continue;
      }
      entry.leased = true;
      unregisterRetainedReaderCustody(entry.poolEntryId);
      const readerDb = entry.readerDb;
      entry.readerDb = null;
      hitCount += 1;
      return readerDb;
    }
    missCount += 1;
    const readerDb = new Database(incarnation.dbPath, {readonly: true});
    openCount += 1;
    return readerDb;
  }

  function isHandlePoolable(incarnation, readerDb) {
    return canPool() &&
      Boolean(incarnation?.dbPath) &&
      isIncarnationAdmissible(incarnation) &&
      Boolean(readerDb) &&
      readerDb.open === true;
  }

  function tryRollbackForPool(readerDb) {
    if (readerDb.inTransaction !== true) {
      return null;
    }
    let rollbackError = null;
    try {
      rollbackReaderTransaction(readerDb);
    } catch (error) {
      rollbackError = error;
    }
    return rollbackError;
  }

  function buildIdlePoolEntry(incarnation, readerDb, nowMs) {
    entrySeq += 1;
    const label = incarnation.storageIncarnationId ?? NO_INCARNATION_LABEL;
    const poolEntryId = `${POOL_ENTRY_PREFIX}:${poolId}:${label}:${entrySeq}`;
    return {
      custodyState: CUSTODY_STATE.ACTIVE,
      dbPath: incarnation.dbPath,
      idleSinceMs: nowMs,
      incarnation,
      incarnationKey: incarnation.incarnationKey,
      invalidationReason: POOL_RETIRE_REASON.INVALID_HANDLE,
      lastCloseError: null,
      leased: false,
      poolEntryId,
      readerDb,
    };
  }

  function tryRegisterIdleEntry(entry) {
    let registerError = null;
    try {
      registerRetainedReaderCustody({
        closeHandler: (reason) => closeIdleEntry(entry, reason),
        incarnation: entry.incarnation,
        policyDomain: POLICY_DOMAIN.IDLE_POOLED_QUERY_READER,
        readerDb: entry.readerDb,
        viewId: entry.poolEntryId,
      });
    } catch (error) {
      registerError = error;
    }
    return registerError;
  }

  function insertIdleEntry(entry, nowMs) {
    idleEntries.set(entry.poolEntryId, entry);
    let bucket = byIncarnation.get(entry.incarnationKey);
    if (!bucket) {
      bucket = [];
      byIncarnation.set(entry.incarnationKey, bucket);
    }
    bucket.push(entry);
    ensureTtlTimer(nowMs);
  }

  function returnIdleReader(incarnation, readerDb, nowMs = nowProvider()) {
    if (!isHandlePoolable(incarnation, readerDb)) {
      return {error: null, outcome: POOL_RETURN_OUTCOME.NOT_POOLABLE};
    }
    const rollbackError = tryRollbackForPool(readerDb);
    if (rollbackError) {
      return {error: rollbackError, outcome: POOL_RETURN_OUTCOME.ROLLBACK_FAILED};
    }
    if (readerDb.open !== true || readerDb.inTransaction === true ||
        !ensureIdleCapacity(nowMs)) {
      return {error: null, outcome: POOL_RETURN_OUTCOME.NOT_POOLABLE};
    }
    const entry = buildIdlePoolEntry(incarnation, readerDb, nowMs);
    const registerError = tryRegisterIdleEntry(entry);
    if (registerError) {
      return {error: registerError, outcome: POOL_RETURN_OUTCOME.REGISTER_FAILED};
    }
    insertIdleEntry(entry, nowMs);
    return {error: null, outcome: POOL_RETURN_OUTCOME.POOLED};
  }

  function shutdown() {
    isShutdown = true;
    if (ttlTimer) {
      clearTimeout(ttlTimer);
      ttlTimer = null;
    }
    const closedIds = [];
    const failedIds = [];
    for (const entry of [
      ...idleEntries.values(),
      ...unclosedEntries.values(),
    ]) {
      if (closeIdleEntry(entry, POOL_RETIRE_REASON.MANAGER_SHUTDOWN)) {
        closedIds.push(entry.poolEntryId);
      } else {
        failedIds.push(entry.poolEntryId);
      }
    }
    return Object.freeze({
      closedIds: Object.freeze(closedIds),
      failedIds: Object.freeze(failedIds),
      ok: failedIds.length === 0,
    });
  }

  function stats() {
    return Object.freeze({
      closeFailureCount,
      evictionCount,
      hitCount,
      idleCount: idleEntries.size,
      maxIdleReaders,
      missCount,
      openCount,
      unclosedCount: unclosedEntries.size,
    });
  }

  return Object.freeze({
    acquireReader,
    canPool,
    reapExpired,
    returnIdleReader,
    shutdown,
    stats,
  });
}

export {
  POOL_RETURN_OUTCOME,
  createShardReadViewReaderPool,
  resolveIdleReaderTtlMs,
  resolveMaxIdleReaders,
};
