// Public entry: openParticipantSession, checkAndRecordSessionRowKey, classifyPartitionPrepareReservation, canAdvanceCommittedValidationText, inspectRetainedPreparedObligations, stagePreparedParticipantRowKeys, recordCommittedParticipantRowKeys, recordCommittedAutocommitRowKeys, discardParticipantSessions, resetParticipantRowKeyHistory, sweepParticipantTransactionHolds.
// Required collaborators: partition-participant-transaction-store.js and partition-write-footprint-contract.js.
// Durable authority / commit point: _participant_transactions, _partition_write_generation and _partition_write_generation_history in SQLite.
// Permitted post-commit work: volatile staging session lifecycle, hold sweep reporting, and settlement waiter notifications.
// Recovery / wake entry: hydrateDurablePreparedAndCommittedState on reopen and resetParticipantRowKeyHistory on afterRollback.
// Representative production tests: test/query/scenario-a-transaction-coordination-fast-path.test.js, test/partition/partition-participant-transaction-apply.test.js.
import {
  PARTICIPANT_CONCURRENCY_GRANULARITY, PARTICIPANT_READ_DEPENDENCY_SCOPE as READ_SCOPE,
  PARTICIPANT_TRANSACTION_LOG_MSG as LOG_MSG, PARTICIPANT_TRANSACTION_SESSION_PHASE as PHASE,
} from './partition-participant-transaction-constants.js';
import {operationsOf} from './partition-participant-transaction-bytes.js';
import {
  FAIL_CLOSED_READ_DEPENDENCY_SNAPSHOT, areGenerationRowsDisjointFromCandidate,
  attachSessionReadDependencyAccumulator, buildPreparedEntryFromFootprintAndValidation,
  buildStagedPreparedEntry, classifyTransactionFootprintConflict, collectPreparedContradictions,
  decodeParticipantValidationForPartition, doTransactionFootprintsConflict,
  getSessionReadDependencySnapshot, hasScopedCandidateFootprint, normalizeTransactionFootprint,
} from './partition-participant-read-dependencies.js';
import {
  isParticipantSessionPrepared, isPartitionReserved, readDurablePrepareGeneration,
  readOrReconstructGenerationHistoryRange, readPartitionWriteGeneration, readPartitionWriteOrigin,
  readPreparedParticipantIds, readPreparedParticipantRows, readTableFootprintMetadata,
  recordPartitionWriteGenerationFootprint,
} from './partition-participant-transaction-store.js';
import {hasLockingReadReservations} from './partition-locking-read-reservation.js';
import {hasDbTransactionReservations} from './partition-locking-read-store.js';
import {
  MAX_SCOPED_FOOTPRINT_TUPLES, extractStatementWriteFootprint,
} from './partition-write-footprint-contract.js';
import {
  UNSCOPED_CONFLICT_SENTINEL, doFootprintSetsOverlap, doesTokenOverlapFootprint,
} from './partition-footprint-span.js';
import {
  MAX_RETAINED_COMMITTED_GENERATIONS, addTokensToSet, areScopedGenerationsContiguous,
  deleteTokensFromSet, hasUnmodifiedFootprintSince, hydrateGenerationRows,
  pruneAndEvictRetainedHistory, recordCommittedFootprintGenerations,
  totalRetainedCommittedTokenCount,
} from './partition-row-key-generation-history.js';
import {
  enqueueBoundedRowKeyWaiter, hasRowKeyWaitForCycle, notifyFifoRowKeyWaiters,
} from './partition-row-key-waiters.js';

const SESSIONS = new WeakMap();
const PREPARED_HOLDS = new WeakMap();
const COMMITTED_ROW_KEY_GENERATIONS = new WeakMap();
const PREPARED_PARTICIPANT_ROW_KEYS = new WeakMap();
const SCOPED_COMMIT_GENERATIONS = new WeakMap();
const DEFAULT_CONFLICT_SETTLE_WAIT_MS = 15000; // ends-on: conflicting row-key holder settlement
const QUOTED_OR_COMMENT_SQL = /['"`[\]]|--|\/\*/u;
const REPLACE_OR_UPSERT_HEAD = /^\s*(?:REPLACE\b|INSERT\s+OR\s+REPLACE\b)/iu;
const INSERT_VALUES_HEAD = /^\s*INSERT\s+INTO\s+\w+\s*(?:\([^()]+\))?\s*VALUES\s*/iu;
const ON_CONFLICT_CLAUSE = /\bON\s+CONFLICT\b/iu;
const TUPLE_OPEN = '(';
const TUPLE_CLOSE = ')';
const TUPLE_SEP_CHARS = new Set([',', ' ', '\n', '\t', '\r']);

function exceedsScopedInsertTuples(sql, startIndex) {
  let depth = 0;
  let tuples = 0;
  for (let i = startIndex; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === TUPLE_OPEN) {
      if (depth === 0 && (tuples += 1) > MAX_SCOPED_FOOTPRINT_TUPLES) return true;
      depth += 1;
    } else if (ch === TUPLE_CLOSE) depth -= 1;
    else if (depth === 0 && !TUPLE_SEP_CHARS.has(ch)) return false;
  }
  return false;
}

// Pure deterministic pre-check matching extractInsertFootprint's unscoped exits
// (OR REPLACE / ON CONFLICT / > MAX_SCOPED_FOOTPRINT_TUPLES rows) identically on
// leader and followers so bulk inserts skip full SQLParser AST allocation.
function isPlainUnscopedBulkInsert(sql) {
  if (typeof sql !== 'string' || QUOTED_OR_COMMENT_SQL.test(sql)) return false;
  if (REPLACE_OR_UPSERT_HEAD.test(sql)) return true;
  const head = INSERT_VALUES_HEAD.exec(sql);
  return Boolean(head) &&
    (ON_CONFLICT_CLAUSE.test(sql) || exceedsScopedInsertTuples(sql, head[0].length));
}

function committedMapsOf(service, create = false) {
  let pair = COMMITTED_ROW_KEY_GENERATIONS.get(service);
  if (pair === undefined && create) {
    pair = {rowKeys: new Map(), prefixSpans: new Map()};
    COMMITTED_ROW_KEY_GENERATIONS.set(service, pair);
  }
  return pair;
}

function perServiceMap(store, service) {
  let map = store.get(service);
  if (map === undefined) store.set(service, map = new Map());
  return map;
}

function perServiceSet(store, service) {
  let set = store.get(service);
  if (set === undefined) store.set(service, set = new Set());
  return set;
}

const resolveTablePkMetadata = (service) =>
  readTableFootprintMetadata(service?.db, service?.tableName);
const sessionsOf = (service) => perServiceMap(SESSIONS, service);
const isRowKeyConcurrencyEnabled = (service) =>
  service?.concurrencyGranularity === PARTICIPANT_CONCURRENCY_GRANULARITY.ROW_KEY;
const canAdmitConcurrentParticipantSession = (service) => isRowKeyConcurrencyEnabled(service);

function hasSessionTouchedWrites(session) {
  return (session?.touchedRowKeys instanceof Set && session.touchedRowKeys.size > 0) ||
    (session?.touchedPrefixSpans instanceof Set && session.touchedPrefixSpans.size > 0);
}
const sessionWriteFootprintOf = (session) => ({rowKeys: session.touchedRowKeys,
  prefixSpans: session.touchedPrefixSpans, hasUnscopedWrite: session.hasUnscopedWrite === true});
const hasSessionWriteFootprint = (other) => other.phase !== PHASE.DOOMED &&
  (other.hasUnscopedWrite === true || hasSessionTouchedWrites(other));
const hasPreparedEntryWriteFootprint = (entry) => Boolean(entry) && (entry.hasUnscopedWrite ===
  true || Boolean(entry.rowKeys?.size > 0) || Boolean(entry.prefixSpans?.size > 0));

function isRowKeyHeldByOtherPreparedParticipant(preparedMap, selfParticipantId, token) {
  for (const [otherId, entry] of preparedMap?.entries() ?? []) {
    if (otherId !== selfParticipantId && doesTokenOverlapFootprint(token, entry)) return true;
  }
  return false;
}

const sessionMatchesRowKey = (other, token) => other.phase !== PHASE.DOOMED &&
  doesTokenOverlapFootprint(token, sessionWriteFootprintOf(other));

function listActiveRowKeyHolders(service, session, rowKey) {
  const holders = [];
  for (const other of SESSIONS.get(service)?.values() ?? []) {
    if (other !== session && sessionMatchesRowKey(other, rowKey)) holders.push(other);
  }
  return holders;
}

function hasAnyPreparedWriteByOther(service, session) {
  const preparedMap = PREPARED_PARTICIPANT_ROW_KEYS.get(service);
  if (!preparedMap) return false;
  const selfId = session ? session.identity.participantId : null;
  for (const [otherId, entry] of preparedMap.entries()) {
    if (otherId !== selfId && hasPreparedEntryWriteFootprint(entry)) return true;
  }
  return false;
}

function hasRowKeyConflictWithOtherSession(service, session, token) {
  if (listActiveRowKeyHolders(service, session, token).length > 0) return true;
  return token === UNSCOPED_CONFLICT_SENTINEL ?
    hasAnyPreparedWriteByOther(service, session) :
    isRowKeyHeldByOtherPreparedParticipant(
      PREPARED_PARTICIPANT_ROW_KEYS.get(service), session?.identity?.participantId, token);
}

function isWaiterSessionClosed(service, session) {
  if (session === null || session === undefined) return false;
  return session.phase === PHASE.DOOMED ||
    sessionsOf(service).get(session.identity?.participantId) !== session;
}

function notifyRowKeySettlementWaiters(service) {
  notifyFifoRowKeyWaiters(service, {
    isSessionClosed: (session) => isWaiterSessionClosed(service, session),
    hasConflict: (session, rowKey) => hasRowKeyConflictWithOtherSession(service, session, rowKey),
    unscopedSentinel: UNSCOPED_CONFLICT_SENTINEL,
  });
}

function releaseEmptyWaiterSessionClaims(service, session) {
  if (!session || (Array.isArray(session.operations) && session.operations.length > 0)) return;
  let changed = false;
  if (session.touchedRowKeys instanceof Set && session.touchedRowKeys.size > 0) {
    session.touchedRowKeys.clear();
    changed = true;
  }
  if (session.touchedPrefixSpans instanceof Set && session.touchedPrefixSpans.size > 0) {
    session.touchedPrefixSpans.clear();
    changed = true;
  }
  if (session.hasUnscopedWrite === true) {
    session.hasUnscopedWrite = false;
    changed = true;
  }
  if (changed) notifyRowKeySettlementWaiters(service);
}

function resolveBoundedSettleWaitMs(service, timeoutMs) {
  const configured = service?.conflictSettleWaitMs;
  const capMs = Number.isFinite(configured) && configured > 0 ?
    Math.min(Math.floor(configured), DEFAULT_CONFLICT_SETTLE_WAIT_MS) :
    DEFAULT_CONFLICT_SETTLE_WAIT_MS;
  return Math.max(1, Math.min(Math.floor(timeoutMs), capMs));
}

function isWaitingSessionRebaseRefused(service, session) {
  if (session?.phase !== PHASE.ACTIVE) return false;
  const currentGen = readPartitionWriteGeneration(service.db);
  return currentGen !== session.generationBase &&
    !canSessionTolerateCommittedGenerations(service, session, currentGen);
}

function waitForConflictingRowKeyHolderToSettle(
  service, payload, rowKey, timeoutMs = DEFAULT_CONFLICT_SETTLE_WAIT_MS,
) {
  if (!isRowKeyConcurrencyEnabled(service) || !service.cdcIntegrationService ||
      typeof rowKey !== 'string' || rowKey.length === 0) {
    return Promise.resolve({waited: false, settled: false});
  }
  hydrateDurablePreparedAndCommittedState(service);
  const session = findParticipantSession(service, payload);
  if (!hasRowKeyConflictWithOtherSession(service, session, rowKey)) {
    return Promise.resolve({waited: false, settled: true});
  }
  releaseEmptyWaiterSessionClaims(service, session);
  const cyclePolicy = {
    isSessionClosed: (candidate) => isWaiterSessionClosed(service, candidate),
    listHolderSessions: listActiveRowKeyHolders,
  };
  if (session && hasSessionWriteFootprint(session) &&
      hasRowKeyWaitForCycle(service, session, rowKey, cyclePolicy)) {
    return Promise.resolve({waited: false, settled: false});
  }
  if (isWaitingSessionRebaseRefused(service, session)) {
    return Promise.resolve({waited: false, settled: false, rebaseRefused: true});
  }
  return enqueueBoundedRowKeyWaiter(
    service, session, rowKey, resolveBoundedSettleWaitMs(service, timeoutMs));
}

function findConflictingScopedToken(service, session, tokens) {
  for (let i = 0; i < tokens.length; i += 1) {
    if (hasRowKeyConflictWithOtherSession(service, session, tokens[i])) return tokens[i];
  }
  return null;
}

function recordScopedSessionFootprint(service, session, footprint) {
  const {rowKeys, prefixSpans} = footprint;
  const conflictingToken = findConflictingScopedToken(service, session, rowKeys) ??
    findConflictingScopedToken(service, session, prefixSpans);
  if (conflictingToken !== null) {
    return {conflict: true, rowKey: conflictingToken, alreadyTouchedInSession: false,
      scoped: true, addedRowKeys: [], addedPrefixSpans: [], setUnscopedWrite: false};
  }
  const alreadyTouchedInSession = session.hasUnscopedWrite === true ||
    doFootprintSetsOverlap(sessionWriteFootprintOf(session), footprint);
  const addedRowKeys = addTokensToSet(session.touchedRowKeys, rowKeys);
  const addedPrefixSpans = addTokensToSet(session.touchedPrefixSpans, prefixSpans);
  const firstToken = rowKeys.length > 0 ? rowKeys[0] : (prefixSpans[0] ?? null);
  return {conflict: false, rowKey: firstToken,
    alreadyTouchedInSession, scoped: true, addedRowKeys, addedPrefixSpans,
    setUnscopedWrite: false};
}

function recordUnscopedSessionFootprint(service, session) {
  const conflict = hasRowKeyConflictWithOtherSession(service, session, UNSCOPED_CONFLICT_SENTINEL);
  const priorUnscoped = Boolean(session.hasUnscopedWrite);
  if (!conflict) session.hasUnscopedWrite = true;
  return {conflict, rowKey: conflict ? UNSCOPED_CONFLICT_SENTINEL : null,
    alreadyTouchedInSession: false, scoped: false, addedRowKeys: [], addedPrefixSpans: [],
    setUnscopedWrite: !conflict && !priorUnscoped};
}

function revertSessionRowKeyCheck(service, session, rowKeyCheck) {
  if (!session || !rowKeyCheck || rowKeyCheck.conflict) return;
  let changed = false;
  if (rowKeyCheck.setUnscopedWrite === true) {
    session.hasUnscopedWrite = false;
    changed = true;
  }
  changed = deleteTokensFromSet(session.touchedRowKeys, rowKeyCheck.addedRowKeys) || changed;
  changed = deleteTokensFromSet(session.touchedPrefixSpans, rowKeyCheck.addedPrefixSpans) ||
    changed;
  if (changed) notifyRowKeySettlementWaiters(service);
}

function checkAndRecordSessionRowKey(service, session, params, sql = '', ast = null) {
  if (!isRowKeyConcurrencyEnabled(service)) {
    return {conflict: false, rowKey: null, alreadyTouchedInSession: false,
      scoped: false, addedRowKeys: [], addedPrefixSpans: [], setUnscopedWrite: false};
  }
  hydrateDurablePreparedAndCommittedState(service);
  const {pkCols, allCols, uniqueConstraintCols, hasUnscopedSchemaConstraints} =
    resolveTablePkMetadata(service);
  const footprint = extractStatementWriteFootprint({
    ast, sql, params: Array.isArray(params) ? params : [],
    pkCols, allCols, uniqueConstraintCols, hasUnscopedSchemaConstraints,
  });
  if (!footprint.scoped ||
      (footprint.rowKeys.length === 0 && footprint.prefixSpans.length === 0)) {
    return recordUnscopedSessionFootprint(service, session);
  }
  return recordScopedSessionFootprint(service, session, footprint);
}

function extractOperationsRowKeyFootprint(service, operations) {
  if (!isRowKeyConcurrencyEnabled(service) || !Array.isArray(operations)) {
    return {scoped: false, rowKeys: new Set(), prefixSpans: new Set(), hasUnscopedWrite: true};
  }
  if (operations.length === 0) {
    return {scoped: true, rowKeys: new Set(), prefixSpans: new Set(), hasUnscopedWrite: false};
  }
  const pkMeta = resolveTablePkMetadata(service);
  const rowKeys = new Set();
  const prefixSpans = new Set();
  for (let i = 0; i < operations.length; i += 1) {
    const op = operations[i];
    const fp = extractStatementWriteFootprint({
      sql: op?.sql, params: Array.isArray(op?.params) ? op.params : [],
      typedParams: op?.typedParams, ...pkMeta,
    });
    if (!fp.scoped || (fp.rowKeys.length === 0 && fp.prefixSpans.length === 0)) {
      return {scoped: false, rowKeys: new Set(), prefixSpans: new Set(), hasUnscopedWrite: true};
    }
    addTokensToSet(rowKeys, fp.rowKeys);
    addTokensToSet(prefixSpans, fp.prefixSpans);
  }
  return {scoped: true, rowKeys, prefixSpans, hasUnscopedWrite: false};
}

function decodeParticipantValidationForService(service, validationText) {
  if (service?.db?.open !== true) return null;
  return decodeParticipantValidationForPartition({
    validationText,
    currentGeneration: readPartitionWriteGeneration(service.db),
    partitionId: service.partitionId,
    originIndex: readPartitionWriteOrigin(service.db)?.originIndex ?? null,
  });
}

function resolveExactValidationBaseGeneration(service, validationText) {
  return decodeParticipantValidationForService(service, validationText)?.baseGeneration ?? null;
}

function hydrateCommittedHistoryFromStore(service, minGen, currentGen) {
  const delta = currentGen - minGen;
  if (delta <= 0 || service?.db?.open !== true) return false;
  const rows = committedGenerationRows(service, minGen, currentGen);
  if (rows.length !== delta) return false;
  const committed = committedMapsOf(service, true);
  return hydrateGenerationRows(
    rows, minGen, perServiceSet(SCOPED_COMMIT_GENERATIONS, service),
    committed.rowKeys, committed.prefixSpans,
  );
}

function getOrBuildPreparedEntry(service, preparedMap, row) {
  let entry = preparedMap.get(row.participantId);
  if (entry) return entry;
  const opsFootprint = extractOperationsRowKeyFootprint(service, operationsOf(row.operationsText));
  const decodedValidation = decodeParticipantValidationForService(service, row.validationText);
  const baseGen = decodedValidation?.baseGeneration ?? 0;
  const prepareGen = Math.max(baseGen, readDurablePrepareGeneration(service.db, row.prepareIndex));
  entry = buildPreparedEntryFromFootprintAndValidation({
    opsFootprint, decodedValidation, baseGen, prepareGen});
  preparedMap.set(row.participantId, entry);
  return entry;
}

function hydrateDurablePreparedAndCommittedState(service) {
  if (!isRowKeyConcurrencyEnabled(service) || service?.db?.open !== true) return;
  const durableRows = readPreparedParticipantRows(service.db);
  if (durableRows.length === 0) return;
  const preparedMap = perServiceMap(PREPARED_PARTICIPANT_ROW_KEYS, service);
  const currentGen = readPartitionWriteGeneration(service.db);
  let minMissingBase = Infinity;
  for (const row of durableRows) {
    const entry = getOrBuildPreparedEntry(service, preparedMap, row);
    const verifiedFrom = Math.max(entry.generationBase, entry.validatedThroughGeneration);
    if (verifiedFrom < currentGen &&
        !areIntermediateGenerationsScoped(service, verifiedFrom, currentGen)) {
      minMissingBase = Math.min(minMissingBase, verifiedFrom);
    }
  }
  if (minMissingBase < Infinity) {
    hydrateCommittedHistoryFromStore(service, minMissingBase, currentGen);
  }
}

function classifyPartitionPrepareReservation(
  service, selfParticipantId, rowKeysOrFootprint, hasUnscopedWrite = false, readDependencies = null,
) {
  if (!isPartitionReserved(service.db)) return {reserved: false, readWriteConflict: false};
  if (!isRowKeyConcurrencyEnabled(service)) return {reserved: true, readWriteConflict: false};
  hydrateDurablePreparedAndCommittedState(service);
  const candidate = normalizeTransactionFootprint(
    rowKeysOrFootprint, hasUnscopedWrite, readDependencies);
  const preparedMap = PREPARED_PARTICIPANT_ROW_KEYS.get(service);
  let reserved = false;
  for (const otherId of readPreparedParticipantIds(service.db)) {
    if (otherId === selfParticipantId) continue;
    const res = classifyTransactionFootprintConflict(preparedMap?.get(otherId), candidate);
    if (res.readWriteConflict) return {reserved: true, readWriteConflict: true};
    reserved ||= res.conflict;
  }
  return {reserved, readWriteConflict: false};
}

function pruneRetainedRowKeyHistory(service) {
  if (!service) return;
  hydrateDurablePreparedAndCommittedState(service);
  const committed = committedMapsOf(service);
  pruneAndEvictRetainedHistory({sessions: SESSIONS.get(service),
    preparedMap: PREPARED_PARTICIPANT_ROW_KEYS.get(service),
    scopedGens: SCOPED_COMMIT_GENERATIONS.get(service),
    committedGenMap: committed?.rowKeys, committedSpanMap: committed?.prefixSpans});
}

function getRetainedRowKeyHistoryStats(service) {
  const committed = committedMapsOf(service);
  return {scopedGenerationCount: SCOPED_COMMIT_GENERATIONS.get(service)?.size ?? 0,
    committedRowKeyCount: totalRetainedCommittedTokenCount(
      committed?.rowKeys, committed?.prefixSpans),
    preparedParticipantCount: PREPARED_PARTICIPANT_ROW_KEYS.get(service)?.size ?? 0};
}

function resolvePreparedBaseGeneration(service, participantId, existing, validationText) {
  if (typeof existing?.generationBase === 'number') return existing.generationBase;
  return SESSIONS.get(service)?.get(participantId)?.generationBase ??
    resolveExactValidationBaseGeneration(service, validationText) ?? 0;
}

const resolvePreparedCurrentGeneration = (service, baseGen, validationText) =>
  validationText !== null && service.db?.open === true ?
    readPartitionWriteGeneration(service.db) : baseGen;

function stagePreparedParticipantRowKeys(
  service, participantId, touchedFootprint, hasUnscopedWrite = false,
  validationText = null, readDeps = null,
) {
  if (!service || !participantId || !(touchedFootprint?.rowKeys instanceof Set) ||
      !(touchedFootprint.prefixSpans instanceof Set)) return;
  const preparedMap = perServiceMap(PREPARED_PARTICIPANT_ROW_KEYS, service);
  const existing = preparedMap.get(participantId);
  const baseGen = resolvePreparedBaseGeneration(service, participantId, existing, validationText);
  const currentGen = resolvePreparedCurrentGeneration(service, baseGen, validationText);
  const session = SESSIONS.get(service)?.get(participantId);
  preparedMap.set(participantId, buildStagedPreparedEntry({touchedFootprint, hasUnscopedWrite,
    baseGen, currentGen, existing, validationText, readDeps, session}));
}

function clearPreparedParticipantRowKeys(service, participantId) {
  if (!service || !participantId) return;
  PREPARED_PARTICIPANT_ROW_KEYS.get(service)?.delete(participantId);
  pruneRetainedRowKeyHistory(service);
  notifyRowKeySettlementWaiters(service);
}

const isScopedPreparedEntry = (entry) => Boolean(entry && !entry.hasUnscopedWrite &&
  (entry.rowKeys.size > 0 || entry.prefixSpans.size > 0));
const hasInMemoryRowKeyDemand = (service) => (SESSIONS.get(service)?.size ?? 0) > 0 ||
  (PREPARED_PARTICIPANT_ROW_KEYS.get(service)?.size ?? 0) > 0 || isPartitionReserved(service.db);

function persistGenerationFootprint(service, generation, scoped, footprint, skipUnscoped) {
  if (service.db?.open !== true || (!scoped && skipUnscoped)) return;
  const fp = scoped ? {scoped: true, hasUnscopedWrite: false,
    rowKeys: footprint.rowKeys, prefixSpans: footprint.prefixSpans} : null;
  recordPartitionWriteGenerationFootprint(service.db, generation, fp);
}

function recordGenerationFootprintAndNotify(
  service, generation, scoped, footprint, alreadyRecordedUnscoped = false,
) {
  persistGenerationFootprint(service, generation, scoped, footprint, alreadyRecordedUnscoped);
  const demand = hasInMemoryRowKeyDemand(service);
  if (scoped && demand) {
    const committed = committedMapsOf(service, true);
    recordCommittedFootprintGenerations(generation, perServiceSet(SCOPED_COMMIT_GENERATIONS,
      service), committed.rowKeys, committed.prefixSpans, footprint);
  }
  if (demand || SCOPED_COMMIT_GENERATIONS.get(service)?.size > 0) {
    pruneRetainedRowKeyHistory(service);
  }
  if (service.rowKeyWaiters?.size > 0) notifyRowKeySettlementWaiters(service);
}

function recordCommittedParticipantRowKeys(service, participantId, generation) {
  if (!service || !participantId) return;
  const preparedMap = PREPARED_PARTICIPANT_ROW_KEYS.get(service);
  const entry = preparedMap?.get(participantId);
  preparedMap?.delete(participantId);
  recordGenerationFootprintAndNotify(service, generation, isScopedPreparedEntry(entry), entry);
}

function areIntermediateGenerationsScoped(service, fromGen, toGen) {
  return areScopedGenerationsContiguous(SCOPED_COMMIT_GENERATIONS.get(service), fromGen, toGen);
}

const isSessionSchemaCurrent = (service, session) =>
  typeof session?.schemaVersionBase !== 'number' ||
  resolveTablePkMetadata(service).schemaVersion === session.schemaVersionBase;
const isSessionValidationWindowValid = (service, session, fromGen, toGen, schemaVer) =>
  Boolean(session) && Number.isSafeInteger(fromGen) && Number.isSafeInteger(toGen) &&
  toGen >= fromGen && isSessionSchemaCurrent(service, session) &&
  (schemaVer === null || session.lastValidatedSchemaVersion === null ||
    schemaVer === session.lastValidatedSchemaVersion);
const isSessionReadEmpty = (session) =>
  session.readScope === READ_SCOPE.NONE ||
  (session.hasUnscopedRead !== true &&
    (session.readKeyCount ?? 0) === 0 &&
    (session.readPrefixSpanCount ?? 0) === 0);

function hasUnmodifiedSessionFootprintSince(service, fromGen, rowKeys, prefixSpans) {
  const committed = committedMapsOf(service);
  return hasUnmodifiedFootprintSince(
    fromGen, rowKeys, prefixSpans, committed?.rowKeys, committed?.prefixSpans);
}

function areSessionReadsCurrentThrough(service, session, fromGen, toGen) {
  if (session.generationBase === toGen) return true;
  if (session.hasUnscopedRead === true) return false;
  if (isSessionReadEmpty(session)) return true;
  const readBase = Number.isSafeInteger(session.generationBase) ?
    Math.min(fromGen, session.generationBase) : fromGen;
  return areIntermediateGenerationsScoped(service, readBase, toGen) &&
    hasUnmodifiedSessionFootprintSince(
      service, readBase, session.readRowKeys, session.readPrefixSpans);
}

const areSessionWritesUnmodifiedSince = (service, session, fromGen, toGen) =>
  isRowKeyConcurrencyEnabled(service) && session.hasUnscopedWrite !== true &&
  session.stagedLockClaims?.hasUnscopedWrite !== true &&
  areIntermediateGenerationsScoped(service, fromGen, toGen) &&
  hasUnmodifiedSessionFootprintSince(
    service, fromGen, session.touchedRowKeys, session.touchedPrefixSpans) &&
  hasUnmodifiedSessionFootprintSince(
    service, fromGen, session.stagedLockClaims?.rowKeys, session.stagedLockClaims?.prefixSpans);

function canAdvanceSessionValidation(
  service, session, fromGen = session?.lastValidatedGeneration, toGen, schemaVer = null,
) {
  if (!isSessionValidationWindowValid(service, session, fromGen, toGen, schemaVer) ||
      !areSessionReadsCurrentThrough(service, session, fromGen, toGen)) return false;
  return toGen === fromGen || areSessionWritesUnmodifiedSince(service, session, fromGen, toGen);
}

function hasPreparedConflictForSession(service, session) {
  if (!session) return false;
  hydrateDurablePreparedAndCommittedState(service);
  const preparedMap = PREPARED_PARTICIPANT_ROW_KEYS.get(service);
  if (!preparedMap || preparedMap.size === 0) return false;
  const selfId = session.identity?.participantId;
  const candidate = normalizeTransactionFootprint(
    sessionWriteFootprintOf(session),
    session.hasUnscopedWrite,
    getSessionReadDependencySnapshot(session),
  );
  for (const [otherId, entry] of preparedMap.entries()) {
    if (otherId !== selfId && doTransactionFootprintsConflict(entry, candidate)) return true;
  }
  return false;
}

function ensureBoundedCommittedHistoryForSession(service, session, targetGeneration) {
  hydrateDurablePreparedAndCommittedState(service);
  const delta = targetGeneration - session.generationBase;
  if (delta > 0 && delta <= MAX_RETAINED_COMMITTED_GENERATIONS &&
      !areIntermediateGenerationsScoped(service, session.generationBase, targetGeneration)) {
    hydrateCommittedHistoryFromStore(service, session.generationBase, targetGeneration);
  }
}

const isSessionFootprintUnmodified = (service, session, targetGeneration, hasTouched) =>
  areIntermediateGenerationsScoped(service, session.generationBase, targetGeneration) &&
  hasUnmodifiedSessionFootprintSince(
    service, session.generationBase, session.readRowKeys, session.readPrefixSpans) &&
  (!hasTouched || hasUnmodifiedSessionFootprintSince(
    service, session.generationBase, session.touchedRowKeys, session.touchedPrefixSpans));

function canSessionTolerateCommittedGenerations(service, session, targetGeneration) {
  if (!session || session.hasUnscopedRead === true || !isSessionSchemaCurrent(service, session)) {
    return false;
  }
  const hasOps = Array.isArray(session.operations) && session.operations.length > 0;
  if (hasOps && session.hasUnscopedWrite === true) return false;
  const hasTouched = hasSessionTouchedWrites(session);
  if (!hasOps && !hasTouched && isSessionReadEmpty(session)) return true;
  if (!isRowKeyConcurrencyEnabled(service)) return false;
  ensureBoundedCommittedHistoryForSession(service, session, targetGeneration);
  return isSessionFootprintUnmodified(service, session, targetGeneration, hasTouched);
}

function canAdvanceRowKeySessionGeneration(service, session, targetGeneration) {
  return session?.hasUnscopedWrite !== true && hasSessionTouchedWrites(session) &&
    canSessionTolerateCommittedGenerations(service, session, targetGeneration) &&
    !hasPreparedConflictForSession(service, session);
}

function canRebaseEmptyWaitingSession(service, session, targetGeneration) {
  if (!canSessionTolerateCommittedGenerations(service, session, targetGeneration)) return false;
  hydrateDurablePreparedAndCommittedState(service);
  return !hasPreparedConflictForSession(service, session);
}

function buildDurablePreparedRowFootprint(service, row) {
  const opsFp = extractOperationsRowKeyFootprint(service, operationsOf(row.operationsText));
  const decoded = decodeParticipantValidationForService(service, row.validationText);
  const readDeps = decoded === null ?
    FAIL_CLOSED_READ_DEPENDENCY_SNAPSHOT : decoded.readDependencies;
  return normalizeTransactionFootprint({rowKeys: opsFp.rowKeys, prefixSpans: opsFp.prefixSpans},
    Boolean(opsFp.hasUnscopedWrite) || decoded === null, readDeps);
}

function inspectRetainedPreparedObligations(service) {
  if (service?.db?.open !== true) return collectPreparedContradictions([]);
  return collectPreparedContradictions(readPreparedParticipantRows(service.db).map((row) => ({
    participantId: row.participantId, fp: buildDurablePreparedRowFootprint(service, row)})));
}

function committedGenerationRows(service, baseGen, currentGen) {
  return readOrReconstructGenerationHistoryRange(service.db, baseGen, currentGen,
    (opsText) => extractOperationsRowKeyFootprint(service, operationsOf(opsText)));
}

function sessionReadDependenciesCurrent(service, session, generation) {
  if (session.generationBase === generation || isSessionReadEmpty(session)) return true;
  if (session.hasUnscopedRead || !isSessionSchemaCurrent(service, session)) return false;
  const rows = committedGenerationRows(service, session.generationBase, generation);
  return rows.length === generation - session.generationBase &&
    areGenerationRowsDisjointFromCandidate(
      rows, session.generationBase, getSessionReadDependencySnapshot(session));
}

function canAdvanceCommittedValidationText(service, validationText, operationsFootprint) {
  hydrateDurablePreparedAndCommittedState(service);
  const decoded = decodeParticipantValidationForService(service, validationText);
  if (decoded === null) return false;
  const baseGen = decoded.baseGeneration;
  const currentGen = readPartitionWriteGeneration(service.db);
  if (baseGen < 0 || baseGen > currentGen) return false;
  if (baseGen === currentGen) return true;
  if (!isRowKeyConcurrencyEnabled(service) ||
      !hasScopedCandidateFootprint(operationsFootprint, decoded)) return false;
  const candidate = normalizeTransactionFootprint(
    operationsFootprint, operationsFootprint.hasUnscopedWrite, decoded.readDependencies);
  const rows = committedGenerationRows(service, baseGen, currentGen);
  if (rows.length !== currentGen - baseGen) return false;
  hydrateCommittedHistoryFromStore(service, baseGen, currentGen);
  return areGenerationRowsDisjointFromCandidate(rows, baseGen, candidate);
}

function recordCommittedAutocommitRowKeys(service, command, generation) {
  if (!isRowKeyConcurrencyEnabled(service) || !command?.sql) return;
  if (isPlainUnscopedBulkInsert(command.sql)) {
    recordGenerationFootprintAndNotify(service, generation, false, null, true);
    return;
  }
  const opsFp = extractOperationsRowKeyFootprint(service, [command]);
  const scoped = Boolean(opsFp.scoped && !opsFp.hasUnscopedWrite &&
    (opsFp.rowKeys.size > 0 || opsFp.prefixSpans.size > 0));
  recordGenerationFootprintAndNotify(service, generation, scoped, opsFp, true);
}

function resetParticipantRowKeyHistory(service) {
  if (!service) return;
  PREPARED_PARTICIPANT_ROW_KEYS.get(service)?.clear();
  SCOPED_COMMIT_GENERATIONS.get(service)?.clear();
  const committed = committedMapsOf(service);
  committed?.rowKeys.clear();
  committed?.prefixSpans.clear();
  hydrateDurablePreparedAndCommittedState(service);
}

function reconcilePreparedParticipantRowKeys(service) {
  if (service?.db?.open !== true) return;
  const preparedMap = PREPARED_PARTICIPANT_ROW_KEYS.get(service);
  const durablePrepared = new Set(readPreparedParticipantIds(service.db));
  if (preparedMap) {
    for (const id of [...preparedMap.keys()]) if (!durablePrepared.has(id)) preparedMap.delete(id);
  }
  hydrateDurablePreparedAndCommittedState(service);
}

function openParticipantSession(service, identity, base) {
  hydrateDurablePreparedAndCommittedState(service);
  const schemaVersionBase = resolveTablePkMetadata(service).schemaVersion;
  const session = {
    identity: Object.freeze({...identity}), operations: [], encodedOperations: [],
    compiledOperations: [], stagedResultsByEntryId: new Map(),
    touchedRowKeys: new Set(), touchedPrefixSpans: new Set(), hasUnscopedWrite: false,
    stagedLockClaims: {rowKeys: new Set(), prefixSpans: new Set(), hasUnscopedWrite: false},
    bytes: 0, generationBase: base.generationBase, lastValidatedGeneration: base.generationBase,
    lastValidatedSchemaVersion: null, schemaVersionBase, originIndex: base.originIndex,
    startedAt: service.timeSource.now(), phase: PHASE.ACTIVE, sealed: null,
    inFlight: false, doomCode: null,
  };
  attachSessionReadDependencyAccumulator(session);
  sessionsOf(service).set(identity.participantId, session);
  return session;
}

function findParticipantSession(service, {transactionId, participantId}) {
  if (!participantId) return null;
  const session = SESSIONS.get(service)?.get(participantId) ?? null;
  return session?.identity.transactionId === transactionId ? session : null;
}

function participantSessionNamed(service, sessionId) {
  for (const session of SESSIONS.get(service)?.values() ?? []) {
    if (session.identity.sessionId === sessionId) return session;
  }
  return null;
}
const participantRoutingSessionCollision = (service, sessionId) =>
  typeof sessionId === 'string' && sessionId.length > 0 &&
  (participantSessionNamed(service, sessionId) !== null ||
    isParticipantSessionPrepared(service.db, sessionId));
const listActiveParticipantSessions = (service) => SESSIONS.get(service)?.values() ?? [];
const hasParticipantSession = (service) => (SESSIONS.get(service)?.size ?? 0) > 0;
const participantTransactionActive = (s) => hasParticipantSession(s) || isPartitionReserved(s.db);

function endParticipantSession(service, session) {
  const sessions = SESSIONS.get(service);
  if (sessions?.get(session.identity.participantId) !== session) return;
  sessions.delete(session.identity.participantId);
  pruneRetainedRowKeyHistory(service);
  notifyRowKeySettlementWaiters(service);
}
function discardParticipantSessions(service) {
  const sessions = SESSIONS.get(service);
  if (sessions !== undefined && sessions.size > 0) {
    service.logger.info(LOG_MSG.SESSIONS_DISCARDED, {
      partitionId: service.partitionId, sessionCount: sessions.size});
    sessions.clear();
  }
  reconcilePreparedParticipantRowKeys(service);
  pruneRetainedRowKeyHistory(service);
  notifyRowKeySettlementWaiters(service);
}

// Discard sessions held past holdTimeoutMs (design 4, hold sweep); in-flight PREPARE owns deadline.
function sweepExpiredParticipantSessions(service, nowMs, holdTimeoutMs) {
  const sessions = SESSIONS.get(service);
  let discarded = 0;
  for (const session of [...(sessions?.values() ?? [])]) {
    if (!session.inFlight && nowMs - session.startedAt >= holdTimeoutMs) {
      const txId = session.identity?.transactionId;
      if (hasLockingReadReservations(txId) ||
          hasDbTransactionReservations(service.db, txId, service.partitionId)) continue;
      sessions?.delete(session.identity.participantId);
      discarded += 1;
      service.logger.info(LOG_MSG.SESSION_EXPIRED, {
        partitionId: service.partitionId, transactionId: session.identity.transactionId,
        phase: session.phase, heldMs: nowMs - session.startedAt});
    }
  }
  if (discarded > 0) {
    reconcilePreparedParticipantRowKeys(service);
    pruneRetainedRowKeyHistory(service);
    notifyRowKeySettlementWaiters(service);
  }
  return discarded;
}

// Report a PREPARED row held past the hold window, once (design 8.4).
function reportHeldPreparedRows(service, nowMs, holdTimeoutMs) {
  const prepared = new Set(readPreparedParticipantIds(service.db));
  const holds = perServiceMap(PREPARED_HOLDS, service);
  for (const id of [...holds.keys()]) if (!prepared.has(id)) holds.delete(id);
  for (const participantId of prepared) {
    const hold = holds.get(participantId) ?? {firstSeenMs: nowMs, reported: false};
    holds.set(participantId, hold);
    if (!hold.reported && nowMs - hold.firstSeenMs >= holdTimeoutMs) {
      hold.reported = true;
      service.logger.warn(LOG_MSG.PREPARED_HELD, {partitionId: service.partitionId,
        participantId, heldMs: nowMs - hold.firstSeenMs});
    }
  }
}

function sweepParticipantTransactionHolds(service, nowMs) {
  if (service.db?.open !== true) return 0;
  const holdTimeoutMs = service.preparedStateHoldTimeoutMs;
  try {
    reportHeldPreparedRows(service, nowMs, holdTimeoutMs);
  } catch (holdReadError) {
    service.logger.warn(LOG_MSG.PREPARED_HOLD_READ_FAILED, {
      partitionId: service.partitionId, error: holdReadError?.message});
  }
  return sweepExpiredParticipantSessions(service, nowMs, holdTimeoutMs);
}

export {
  canAdmitConcurrentParticipantSession, canAdvanceCommittedValidationText,
  canAdvanceRowKeySessionGeneration, canAdvanceSessionValidation, canRebaseEmptyWaitingSession,
  checkAndRecordSessionRowKey, classifyPartitionPrepareReservation, clearPreparedParticipantRowKeys,
  discardParticipantSessions, endParticipantSession, extractOperationsRowKeyFootprint,
  sessionReadDependenciesCurrent, findParticipantSession, getRetainedRowKeyHistoryStats,
  hasParticipantSession, inspectRetainedPreparedObligations, isRowKeyConcurrencyEnabled,
  listActiveParticipantSessions, notifyRowKeySettlementWaiters, openParticipantSession,
  participantRoutingSessionCollision, participantTransactionActive,
  recordCommittedAutocommitRowKeys, recordCommittedParticipantRowKeys,
  resetParticipantRowKeyHistory, revertSessionRowKeyCheck, stagePreparedParticipantRowKeys,
  sweepParticipantTransactionHolds, waitForConflictingRowKeyHolderToSettle,
};
