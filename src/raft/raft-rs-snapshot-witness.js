// Durable snapshot witness and proof-gated committed-prefix compaction for
// `RaftRsDurableStore` (SN1 / F5). Persists the folded `maxCommittedHlc`
// witness inside `_raft_rs_snapshot.data` (canonical base64 JSON) and removes
// compacted `_raft_rs_log` rows in a single SYNCED SQLite transaction.

import {sqliteConnectionState} from '../storage/sqlite-connection-state.js';
import {RAFT_COMPACTION_OUTCOME} from './compaction-policy.js';
import {
  RAFT_RS_COMMIT_DURABILITY,
  RAFT_RS_MAX_HLC_COLUMNS,
  RAFT_RS_PERSISTENCE_ADMISSION,
  RAFT_RS_SCHEMA_SQL,
  RAFT_RS_SQL,
  RAFT_RS_TABLE,
} from './raft-rs-durable-store-constants.js';
import {decodeCommittedProposal} from './raft-rs-proposal-codec.js';
import {RAFT_RS_ENTRY_TYPE} from './raft-rs-ready-loop-constants.js';

const BASE64_ENCODING = 'base64';
const UTF8_ENCODING = 'utf8';
const NO_COMMITTED_HLC = '0';
const ZERO_TERM_TEXT = '0';
const DECIMAL_DIGITS = /^[1-9]\d*$/u;
const MAX_SAFE_POSITION = BigInt(Number.MAX_SAFE_INTEGER);
const HLC_SEPARATOR = '-';
const HLC_MIN_PARTS = 3;
const HLC_NODE_ID_START = 2;
const HLC_RADIX = 10;
// The committed fact `_raft_rs_snapshot.snapshot_index` per group, held by the
// connection's cache. putSnapshot, the one writer of that row (compaction, an
// installed or staged snapshot, a Ready's snapshot), forgets it.
const SNAPSHOT_INDEX_FACT = 'raft-rs-snapshot-index';
const APPLIED_MAX_HLC_FACT = 'raft-rs-applied-max-hlc';
const HAS_MAX_HLC_COLUMNS_FACT = 'raft-rs-has-max-hlc-columns';
const DEFAULT_COMPACTION_DELETE_CHUNK_SIZE = 2000;
const FUNCTION_TYPE = 'function';
const COMPACTED_EFFECTS_PRUNE_REQUIRED =
  'raft-rs compaction requires the caller\'s compacted-effects prune';
function refusal(outcome) {
  return Object.freeze({outcome, changed: false});
}

function requireCompactionCallback(callback, message) {
  if (typeof callback !== FUNCTION_TYPE) {
    throw new TypeError(message);
  }
  return callback;
}

/**
 * The prune a compaction caller must supply: it removes the caller's retained
 * effects at or below the compacted index inside the compaction transaction,
 * so this store never loads the module that owns those effects. Missing, it
 * is a programming error at entry, never a skipped prune.
 * @param {Function} pruneCompactedEffectsIn - `(db, compactedIndex) => void`.
 * @return {Function} The same function.
 */
function requireCompactedEffectsPrune(pruneCompactedEffectsIn) {
  return requireCompactionCallback(pruneCompactedEffectsIn, COMPACTED_EFFECTS_PRUNE_REQUIRED);
}

function parseCompactionTargetIndex(toIndex) {
  if (typeof toIndex === 'number') {
    if (!Number.isSafeInteger(toIndex) || toIndex <= 0) {
      return null;
    }
    return BigInt(toIndex);
  }
  if (typeof toIndex === 'string' && DECIMAL_DIGITS.test(toIndex)) {
    const parsed = BigInt(toIndex);
    return parsed <= MAX_SAFE_POSITION ? parsed : null;
  }
  return null;
}

/**
 * Encode the compacted HLC witness as canonical base64 JSON for
 * `_raft_rs_snapshot.data`.
 * @param {string|null|undefined} maxCommittedHlc - HLC timestamp string.
 * @return {string|null} Canonical base64 payload, or null when absent/zero.
 */
function encodeSnapshotWitnessData(maxCommittedHlc) {
  if (typeof maxCommittedHlc !== 'string' ||
      maxCommittedHlc.length === 0 ||
      maxCommittedHlc === NO_COMMITTED_HLC) {
    return null;
  }
  return Buffer.from(
    JSON.stringify({maxCommittedHlc}),
    UTF8_ENCODING,
  ).toString(BASE64_ENCODING);
}

function decodeSnapshotWitnessMaxHlc(rawData) {
  if (typeof rawData !== 'string' || rawData.length === 0) {
    return null;
  }
  try {
    const jsonText = Buffer.from(rawData, BASE64_ENCODING)
      .toString(UTF8_ENCODING);
    const parsed = JSON.parse(jsonText);
    const hlc = parsed?.maxCommittedHlc;
    return typeof hlc === 'string' && hlc.length > 0 &&
      hlc !== NO_COMMITTED_HLC ? hlc : null;
  } catch {
    return null;
  }
}

/**
 * Read the compacted `maxCommittedHlc` witness from `_raft_rs_snapshot`
 * without running DDL.
 * @param {Object} db - Open better-sqlite3 database.
 * @param {string} groupId - Raft group identifier.
 * @return {string|null} Max committed HLC string, or null when none exists.
 */
function readCompactedMaxHlcIn(db, groupId) {
  if (!db || !db.open) {
    return null;
  }
  const statements = sqliteConnectionState(db);
  const {present} = statements.statement(RAFT_RS_SQL.COUNT_SNAPSHOT_TABLE).get();
  if (present === 0) {
    return null;
  }
  const row = statements.statement(RAFT_RS_SQL.SELECT_SNAPSHOT_DATA).get(groupId);
  return decodeSnapshotWitnessMaxHlc(row?.data);
}

function deriveSnapshotIndex(db, groupId) {
  const statements = sqliteConnectionState(db);
  const {present} = statements.statement(RAFT_RS_SQL.COUNT_SNAPSHOT_TABLE).get();
  if (present === 0) {
    return 0n;
  }
  const row = statements.exactStatement(RAFT_RS_SQL.SELECT_SNAPSHOT_INDEX)
    .get(groupId);
  return row ? BigInt(row.snapshot_index) : 0n;
}

/**
 * The durable `_raft_rs_snapshot.snapshot_index` for `groupId`, read without
 * running DDL. Read from storage once per connection and after each snapshot
 * write, from memory otherwise: the per-turn compaction check reads it.
 * @param {Object} db - Open better-sqlite3 database.
 * @param {string} groupId - Raft group identifier.
 * @return {bigint} Snapshot index (`0n` when absent).
 */
function readSnapshotIndexIn(db, groupId) {
  if (!db || !db.open) {
    return 0n;
  }
  return sqliteConnectionState(db).committedFact(SNAPSHOT_INDEX_FACT, groupId,
    () => deriveSnapshotIndex(db, groupId));
}

/**
 * Forget the held snapshot index of `groupId`: called by the writer of its
 * `_raft_rs_snapshot` row at each write.
 * @param {Object} db - The connection the row was written on.
 * @param {string} groupId - Raft group identifier.
 */
function forgetSnapshotIndexIn(db, groupId) {
  sqliteConnectionState(db).forgetFact(SNAPSHOT_INDEX_FACT, groupId);
}

function hasAppliedMaxHlcColumns(db) {
  if (!db || !db.open) {
    return false;
  }
  const statements = sqliteConnectionState(db);
  return statements.schemaVersionedFact(
    HAS_MAX_HLC_COLUMNS_FACT,
    RAFT_RS_TABLE.APPLIED_STATE,
    statements.schemaVersion(),
    () => {
      const {present} = statements.statement(
        RAFT_RS_SQL.COUNT_APPLIED_STATE_TABLE).get();
      if (present === 0) {
        return false;
      }
      const columns = new Set(statements.statement(
        RAFT_RS_SQL.SELECT_APPLIED_STATE_COLUMNS).all().map(({name}) => name));
      return columns.has(RAFT_RS_MAX_HLC_COLUMNS.MAX_COMMITTED_HLC) &&
        columns.has(RAFT_RS_MAX_HLC_COLUMNS.MAX_HLC_INDEX);
    },
  );
}

function deriveAppliedMaxHlc(db, groupId) {
  const row = sqliteConnectionState(db)
    .exactStatement(RAFT_RS_SQL.SELECT_APPLIED_MAX_HLC)
    .get(groupId);
  if (!row) {
    return null;
  }
  return Object.freeze({
    appliedIndex: BigInt(row.applied_index),
    maxCommittedHlc: typeof row.max_committed_hlc === 'string' &&
        row.max_committed_hlc.length > 0 ?
      row.max_committed_hlc :
      null,
    maxHlcIndex: BigInt(row.max_hlc_index),
  });
}

function readAppliedMaxHlcIn(db, groupId) {
  if (!db || !db.open || !hasAppliedMaxHlcColumns(db)) {
    return null;
  }
  return sqliteConnectionState(db).committedFact(
    APPLIED_MAX_HLC_FACT,
    groupId,
    () => deriveAppliedMaxHlc(db, groupId),
  );
}

function forgetAppliedMaxHlcIn(db, groupId) {
  sqliteConnectionState(db).forgetFact(APPLIED_MAX_HLC_FACT, groupId);
}

function parseCandidateHlc(candidate) {
  if (typeof candidate !== 'string' || candidate.length === 0) {
    return null;
  }
  const parts = candidate.split(HLC_SEPARATOR);
  if (parts.length < HLC_MIN_PARTS) {
    return null;
  }
  const physical = Number.parseInt(parts[0], HLC_RADIX);
  const logical = Number.parseInt(parts[1], HLC_RADIX);
  if (Number.isNaN(physical) || Number.isNaN(logical)) {
    return null;
  }
  const nodeId = parts.slice(HLC_NODE_ID_START).join(HLC_SEPARATOR);
  return {
    physical,
    logical,
    nodeId,
    text: `${physical}${HLC_SEPARATOR}${logical}${HLC_SEPARATOR}${nodeId}`,
  };
}

function compareParsedHlc(left, right) {
  if (left.physical !== right.physical) {
    return left.physical - right.physical;
  }
  if (left.logical !== right.logical) {
    return left.logical - right.logical;
  }
  return left.nodeId.localeCompare(right.nodeId);
}

function foldCandidateHlc(currentMax, candidate) {
  const parsed = parseCandidateHlc(candidate);
  if (!parsed) {
    return currentMax;
  }
  return currentMax === null || compareParsedHlc(parsed, currentMax) > 0 ?
    parsed :
    currentMax;
}

function extractLogRowHlc(row) {
  if (Number(row.entry_type) !== RAFT_RS_ENTRY_TYPE.NORMAL ||
      typeof row.data !== 'string' ||
      row.data.length === 0) {
    return null;
  }
  try {
    const bytes = Buffer.from(row.data, BASE64_ENCODING);
    if (bytes.length === 0) {
      return null;
    }
    const command = decodeCommittedProposal(bytes);
    return command?.timestamp ?? null;
  } catch {
    return null;
  }
}

function foldDecodedCommandsMaxHlc(decodedEntries) {
  let max = null;
  for (const decoded of decodedEntries) {
    if (decoded !== null && decoded.decodeError === null) {
      max = foldCandidateHlc(max, decoded.command?.timestamp ?? null);
    }
  }
  return max === null ? null : max.text;
}

function foldLogRangeMaxHlcIn(db, groupId, afterIndex, upToIndex, initialMax) {
  if (upToIndex <= afterIndex || !db || !db.open) {
    return initialMax;
  }
  const statements = sqliteConnectionState(db);
  const logPresent = statements.statement(RAFT_RS_SCHEMA_SQL.SELECT_TABLE_PRESENT)
    .get(RAFT_RS_TABLE.LOG) !== undefined;
  if (!logPresent) {
    return initialMax;
  }
  let max = initialMax;
  const iterator = statements
    .exactStatement(RAFT_RS_SQL.SELECT_LOG_ENTRIES_RANGE)
    .iterate(groupId, afterIndex, upToIndex);
  for (const row of iterator) {
    max = foldCandidateHlc(max, extractLogRowHlc(row));
  }
  return max;
}

function foldAppliedDeltaWithHint(db, groupId, prevMaxHlcIndex, exactAppliedIndex, sliceHint, max) {
  const hintApplies = sliceHint !== null &&
    sliceHint.groupId === groupId &&
    sliceHint.tailIndex === exactAppliedIndex &&
    sliceHint.prevAppliedIndex >= prevMaxHlcIndex;
  if (!hintApplies) {
    return foldLogRangeMaxHlcIn(db, groupId, prevMaxHlcIndex, exactAppliedIndex, max);
  }
  const beforeSlice = sliceHint.prevAppliedIndex > prevMaxHlcIndex ?
    foldLogRangeMaxHlcIn(db, groupId, prevMaxHlcIndex, sliceHint.prevAppliedIndex, max) :
    max;
  return foldCandidateHlc(beforeSlice, sliceHint.sliceMaxHlc);
}

function resolveAppliedMaxHlcUpdate(db, groupId, exactAppliedIndex, sliceHint) {
  const current = readAppliedMaxHlcIn(db, groupId);
  const prevMaxHlcIndex = current?.maxHlcIndex ?? 0n;
  let max = foldCandidateHlc(null, current?.maxCommittedHlc);
  if (prevMaxHlcIndex === 0n) {
    max = foldCandidateHlc(max, readCompactedMaxHlcIn(db, groupId));
  }
  if (exactAppliedIndex <= prevMaxHlcIndex) {
    return {
      maxCommittedHlc: max === null ? null : max.text,
      maxHlcIndex: prevMaxHlcIndex,
    };
  }
  max = foldAppliedDeltaWithHint(
    db, groupId, prevMaxHlcIndex, exactAppliedIndex, sliceHint, max);
  return {
    maxCommittedHlc: max === null ? null : max.text,
    maxHlcIndex: exactAppliedIndex,
  };
}

function syncSnapshotMaxHlcIn(db, groupId, exactSnapshotIndex, rawSnapshotData) {
  forgetAppliedMaxHlcIn(db, groupId);
  if (!hasAppliedMaxHlcColumns(db)) {
    return;
  }
  const current = deriveAppliedMaxHlc(db, groupId);
  if (current === null) {
    return;
  }
  const snapHlc = decodeSnapshotWitnessMaxHlc(rawSnapshotData);
  let max = foldCandidateHlc(null, current.maxCommittedHlc);
  max = foldCandidateHlc(max, snapHlc);
  const nextMaxText = max === null ? null : max.text;
  const nextIndex = exactSnapshotIndex > current.maxHlcIndex ?
    exactSnapshotIndex :
    current.maxHlcIndex;
  if (nextMaxText === current.maxCommittedHlc && nextIndex === current.maxHlcIndex) {
    return;
  }
  sqliteConnectionState(db).runNonApplication(
    RAFT_RS_SQL.UPDATE_APPLIED_MAX_HLC, nextMaxText, nextIndex, groupId);
  forgetAppliedMaxHlcIn(db, groupId);
}

function readAppliedIndexForHlc(db, groupId) {
  if (!db || !db.open) {
    return 0n;
  }
  const statements = sqliteConnectionState(db);
  const {present} = statements.statement(
    RAFT_RS_SQL.COUNT_APPLIED_STATE_TABLE).get();
  if (present === 0) {
    return 0n;
  }
  const row = statements.exactStatement(RAFT_RS_SQL.SELECT_APPLIED_STATE)
    .get(groupId);
  return row ? BigInt(row.applied_index) : 0n;
}

function resolveCommittedMaxHlcIn(db, groupId, targetIndex = null, seedMaxHlc = null) {
  let max = foldCandidateHlc(null, readCompactedMaxHlcIn(db, groupId));
  max = foldCandidateHlc(max, seedMaxHlc);
  const applied = readAppliedMaxHlcIn(db, groupId);
  const effectiveTarget = targetIndex !== null ?
    BigInt(targetIndex) :
    (applied !== null ? applied.appliedIndex : readAppliedIndexForHlc(db, groupId));
  if (applied !== null && applied.maxHlcIndex >= effectiveTarget) {
    max = foldCandidateHlc(max, applied.maxCommittedHlc);
    return max === null ? NO_COMMITTED_HLC : max.text;
  }
  if (applied !== null) {
    max = foldCandidateHlc(max, applied.maxCommittedHlc);
  }
  const scanStart = applied?.maxHlcIndex ?? 0n;
  max = foldLogRangeMaxHlcIn(db, groupId, scanStart, effectiveTarget, max);
  return max === null ? NO_COMMITTED_HLC : max.text;
}

function foldCompactedPrefixMaxHlc(db, groupId, exactToIndex, seedMaxHlc) {
  return resolveCommittedMaxHlcIn(db, groupId, exactToIndex, seedMaxHlc);
}

function resolveSnapshotGeneration(record, exactToIndex, explicitGeneration) {
  if (explicitGeneration !== undefined && explicitGeneration !== null) {
    return String(explicitGeneration);
  }
  const currentGeneration = BigInt(record.membershipGenerationIndex);
  return currentGeneration <= exactToIndex ?
    record.membershipGenerationIndex :
    null;
}

function validateCompactionBounds(record, exactToIndex, options) {
  const currentSnapshotIndex = record.snapshot?.metadata?.index ?
    BigInt(record.snapshot.metadata.index) :
    0n;
  if (exactToIndex <= currentSnapshotIndex) {
    return refusal(RAFT_COMPACTION_OUTCOME.ALREADY_COMPACTED);
  }
  const appliedIndex = BigInt(record.appliedIndex);
  const commitIndex = BigInt(record.hardState?.commit ?? '0');
  const retentionFloor = options.retentionFloorIndex !== undefined &&
    options.retentionFloorIndex !== null ?
    BigInt(options.retentionFloorIndex) :
    appliedIndex;
  if (exactToIndex > appliedIndex ||
      exactToIndex > commitIndex ||
      exactToIndex > retentionFloor) {
    return refusal(RAFT_COMPACTION_OUTCOME.BEYOND_COMMITTED_REFUSAL);
  }
  return null;
}

/**
 * Atomically advance `_raft_rs_snapshot` to `toIndex`, fold `maxCommittedHlc`
 * across all deleted prefix entries, and delete `_raft_rs_log` rows at or
 * below `toIndex` in one SYNCED SQLite transaction.
 * @param {Object} store - `RaftRsDurableStore` instance.
 * @param {string} groupId - Raft group identifier.
 * @param {Object} [options] - Compaction parameters.
 * @param {Function} pruneCompactedEffectsIn - The caller's prune of its
 *   retained effects through the compacted index (required).
 * @return {Object} Frozen typed compaction outcome.
 */
function readLogTable(read) {
  try {
    return read();
  } catch (error) {
    throw Object.assign(new Error(String(error?.message || error),
      {cause: error}), {code: error?.code, table: RAFT_RS_TABLE.LOG});
  }
}

function hasLogEntryIn(db, groupId) {
  return readLogTable(() => sqliteConnectionState(db)
    .exactStatement(RAFT_RS_SQL.SELECT_LOG_ENTRY_EXISTS)
    .get(groupId) !== undefined);
}

function hasCompactedLogRowsIn(db, groupId, upToIndex = null) {
  if (!db || !db.open) {
    return false;
  }
  const target = upToIndex !== null && upToIndex !== undefined ?
    BigInt(upToIndex) :
    readSnapshotIndexIn(db, groupId);
  if (target <= 0n) {
    return false;
  }
  return readLogTable(() => sqliteConnectionState(db)
    .exactStatement(RAFT_RS_SQL.SELECT_COMPACTED_LOG_ROW_EXISTS)
    .get(groupId, target) !== undefined);
}

function readLogEntryTermIn(db, groupId, logIndex) {
  return readLogTable(() => {
    const row = sqliteConnectionState(db)
      .exactStatement(RAFT_RS_SQL.SELECT_LOG_ENTRY_TERM_AT)
      .get(groupId, BigInt(logIndex));
    return row ? String(row.term) : null;
  });
}

function readLogDataBytesInRangeIn(db, groupId, afterIndex, upToIndex) {
  if (BigInt(upToIndex) <= BigInt(afterIndex)) {
    return 0;
  }
  return readLogTable(() => {
    const row = sqliteConnectionState(db)
      .exactStatement(RAFT_RS_SQL.SELECT_LOG_DATA_BYTES_RANGE)
      .get(groupId, BigInt(afterIndex), BigInt(upToIndex));
    return Number(row?.total_bytes ?? 0);
  });
}

function resolveDeleteChunkSize(options) {
  const configured = options?.deleteChunkSize;
  if (Number.isSafeInteger(configured) && configured > 0) {
    return configured;
  }
  return DEFAULT_COMPACTION_DELETE_CHUNK_SIZE;
}

function deleteLogChunkUpTo(db, groupId, exactToIndex, chunkSize) {
  const deleted = sqliteConnectionState(db).runNonApplication(
    RAFT_RS_SQL.DELETE_LOG_UP_TO_LIMIT, groupId, exactToIndex, chunkSize);
  return deleted.changes;
}

function advanceCompactedSnapshotTx(store, groupId, exactToIndex, options,
  pruneCompactedEffects, chunkSize) {
  return store.transaction(() => {
    const record = store.readDurableMetadata(groupId);
    const boundsRefusal = validateCompactionBounds(
      record, exactToIndex, options);
    if (boundsRefusal) {
      return {refusal: boundsRefusal};
    }
    const boundaryTerm = readLogEntryTermIn(store.db, groupId, exactToIndex);
    if (boundaryTerm === null) {
      return {refusal: refusal(RAFT_COMPACTION_OUTCOME.BOUNDARY_TERM_UNRESOLVABLE)};
    }
    if (options.boundaryTerm !== undefined &&
        options.boundaryTerm !== null &&
        BigInt(options.boundaryTerm) !== BigInt(boundaryTerm)) {
      return {refusal: refusal(RAFT_COMPACTION_OUTCOME.SNAPSHOT_PROOF_TERM_CONFLICT)};
    }
    const maxCommittedHlc = foldCompactedPrefixMaxHlc(
      store.db, groupId, exactToIndex, options.maxCommittedHlc);
    const witnessData = encodeSnapshotWitnessData(maxCommittedHlc);
    const confState = options.confState || record.confState;
    const membershipGenerationIndex = resolveSnapshotGeneration(
      record, exactToIndex, options.membershipGenerationIndex);
    store.putSnapshot(groupId, {
      ...(witnessData === null ? {} : {data: witnessData}),
      metadata: {
        index: String(exactToIndex),
        term: boundaryTerm,
        confState,
        membershipGenerationIndex,
      },
    });
    const removedInFirstChunk = deleteLogChunkUpTo(
      store.db, groupId, exactToIndex, chunkSize);
    pruneCompactedEffects(store.db, exactToIndex);
    return {
      refusal: null,
      boundaryTerm,
      maxCommittedHlc,
      removedInFirstChunk,
    };
  }, RAFT_RS_COMMIT_DURABILITY.SYNCED);
}

function compactedOutcome(exactToIndex, boundaryTerm, removedEntryCount,
  maxCommittedHlc, deletedChunks, logDrainComplete = true, changed = true) {
  return Object.freeze({
    outcome: RAFT_COMPACTION_OUTCOME.COMPACTED,
    changed,
    removedEntryCount,
    deletedChunks,
    logDrainComplete,
    ...(logDrainComplete ? {} : {logDeletePendingUpToIndex: Number(exactToIndex)}),
    boundary: Object.freeze({
      lastIncludedIndex: Number(exactToIndex),
      lastIncludedTerm: Number(boundaryTerm),
    }),
    maxCommittedHlc,
  });
}

function deleteCompactedLogChunksSync(store, groupId, exactToIndex, chunkSize,
  {initialRemoved = 0, initialChunks = 0, initialComplete = false} = {}) {
  let removedEntryCount = initialRemoved;
  let deletedChunks = initialChunks;
  let logDrainComplete = initialComplete;
  while (!logDrainComplete && store.db.open) {
    const removed = store.transaction(
      () => deleteLogChunkUpTo(store.db, groupId, exactToIndex, chunkSize),
      RAFT_RS_COMMIT_DURABILITY.CONNECTION_DEFAULT,
    );
    if (removed === 0) {
      logDrainComplete = true;
      break;
    }
    removedEntryCount += removed;
    deletedChunks += 1;
    if (removed < chunkSize) {
      logDrainComplete = true;
    }
  }
  if (!logDrainComplete && store.db.open) {
    logDrainComplete = !hasCompactedLogRowsIn(store.db, groupId, exactToIndex);
  }
  return {removedEntryCount, deletedChunks, logDrainComplete};
}

function compactRaftRsCommittedPrefix(store, groupId, options = {},
  pruneCompactedEffectsIn) {
  const pruneCompactedEffects =
    requireCompactedEffectsPrune(pruneCompactedEffectsIn);
  const exactToIndex = parseCompactionTargetIndex(options?.toIndex);
  if (exactToIndex === null) {
    return refusal(RAFT_COMPACTION_OUTCOME.INVALID_COMPACTION_INDEX);
  }
  const chunkSize = resolveDeleteChunkSize(options);
  const first = advanceCompactedSnapshotTx(
    store, groupId, exactToIndex, options, pruneCompactedEffects, chunkSize);
  if (first.refusal !== null) {
    return first.refusal;
  }
  const drained = deleteCompactedLogChunksSync(store, groupId, exactToIndex, chunkSize, {
    initialRemoved: first.removedInFirstChunk,
    initialChunks: 1,
    initialComplete: first.removedInFirstChunk < chunkSize,
  });
  return compactedOutcome(exactToIndex, first.boundaryTerm, drained.removedEntryCount,
    first.maxCommittedHlc, drained.deletedChunks, drained.logDrainComplete);
}

// ends-on: concurrent user transaction finishes and store persistence admission returns to ADMITTED
const CHUNK_ADMISSION_WAIT_POLL_MS = 8;
const CHUNK_ADMISSION_MAX_POLLS = 10;
const LOG_DRAIN_SCHEDULING_REQUIRED = 'async Raft log drain requires scheduling callbacks';

function requireLogDrainScheduling(scheduling) {
  return {
    yieldTurn: requireCompactionCallback(scheduling?.yieldTurn, LOG_DRAIN_SCHEDULING_REQUIRED),
    wait: requireCompactionCallback(scheduling?.wait, LOG_DRAIN_SCHEDULING_REQUIRED),
  };
}

async function awaitChunkPersistenceAdmission(store, scheduling) {
  if (!store.db.open) {
    return false;
  }
  if (store.persistenceAdmission() === RAFT_RS_PERSISTENCE_ADMISSION.ADMITTED) {
    return true;
  }
  for (let poll = 0; poll < CHUNK_ADMISSION_MAX_POLLS; poll += 1) {
    await scheduling.wait(CHUNK_ADMISSION_WAIT_POLL_MS);
    if (!store.db.open) {
      return false;
    }
    if (store.persistenceAdmission() === RAFT_RS_PERSISTENCE_ADMISSION.ADMITTED) {
      return true;
    }
  }
  return false;
}

function finalizeDrainCompleteness(store, groupId, exactToIndex, logDrainComplete) {
  return logDrainComplete ||
    (store.db.open && !hasCompactedLogRowsIn(store.db, groupId, exactToIndex));
}

function runLogChunkDeleteTx(store, groupId, exactToIndex, chunkSize) {
  return store.transaction(
    () => deleteLogChunkUpTo(store.db, groupId, exactToIndex, chunkSize),
    RAFT_RS_COMMIT_DURABILITY.CONNECTION_DEFAULT,
  );
}

async function deleteCompactedLogChunksAsync(store, groupId, exactToIndex, chunkSize,
  scheduling, {initialRemoved = 0, initialChunks = 0, initialComplete = false} = {}) {
  let removedEntryCount = initialRemoved;
  let deletedChunks = initialChunks;
  let logDrainComplete = initialComplete;
  while (!logDrainComplete && store.db.open) {
    if (deletedChunks > 0) await scheduling.yieldTurn();
    if (!(await awaitChunkPersistenceAdmission(store, scheduling))) break;
    const removed = runLogChunkDeleteTx(store, groupId, exactToIndex, chunkSize);
    if (removed === 0) {
      logDrainComplete = true;
      break;
    }
    removedEntryCount += removed;
    deletedChunks += 1;
    logDrainComplete = removed < chunkSize;
  }
  return {
    removedEntryCount,
    deletedChunks,
    logDrainComplete: finalizeDrainCompleteness(
      store, groupId, exactToIndex, logDrainComplete),
  };
}

function readSnapshotBoundaryInfo(store, groupId) {
  const metadata = store.readDurableMetadata(groupId);
  const snapTerm = metadata?.snapshot?.metadata?.term ?? ZERO_TERM_TEXT;
  const maxCommittedHlc = readCompactedMaxHlcIn(store.db, groupId) ?? NO_COMMITTED_HLC;
  return {snapTerm, maxCommittedHlc};
}

function drainCompactedLogPrefix(store, groupId, options = {}) {
  const snapshotIndex = readSnapshotIndexIn(store.db, groupId);
  if (snapshotIndex <= 0n || !hasCompactedLogRowsIn(store.db, groupId, snapshotIndex)) {
    return refusal(RAFT_COMPACTION_OUTCOME.ALREADY_COMPACTED);
  }
  const chunkSize = resolveDeleteChunkSize(options);
  const {snapTerm, maxCommittedHlc} = readSnapshotBoundaryInfo(store, groupId);
  const drained = deleteCompactedLogChunksSync(store, groupId, snapshotIndex, chunkSize);
  return compactedOutcome(snapshotIndex, snapTerm, drained.removedEntryCount,
    maxCommittedHlc, drained.deletedChunks, drained.logDrainComplete,
    drained.removedEntryCount > 0);
}

async function drainCompactedLogPrefixAsync(store, groupId, options = {}) {
  const snapshotIndex = readSnapshotIndexIn(store.db, groupId);
  if (snapshotIndex <= 0n || !hasCompactedLogRowsIn(store.db, groupId, snapshotIndex)) {
    return refusal(RAFT_COMPACTION_OUTCOME.ALREADY_COMPACTED);
  }
  const chunkSize = resolveDeleteChunkSize(options);
  const {snapTerm, maxCommittedHlc} = readSnapshotBoundaryInfo(store, groupId);
  const scheduling = requireLogDrainScheduling(options?.scheduling);
  const drained = await deleteCompactedLogChunksAsync(
    store, groupId, snapshotIndex, chunkSize, scheduling,
  );
  return compactedOutcome(snapshotIndex, snapTerm, drained.removedEntryCount,
    maxCommittedHlc, drained.deletedChunks, drained.logDrainComplete,
    drained.removedEntryCount > 0);
}

async function compactRaftRsCommittedPrefixAsync(store, groupId, options = {},
  pruneCompactedEffectsIn) {
  const pruneCompactedEffects =
    requireCompactedEffectsPrune(pruneCompactedEffectsIn);
  const exactToIndex = parseCompactionTargetIndex(options?.toIndex);
  if (exactToIndex === null) {
    return refusal(RAFT_COMPACTION_OUTCOME.INVALID_COMPACTION_INDEX);
  }
  const scheduling = requireLogDrainScheduling(options.scheduling);
  const chunkSize = resolveDeleteChunkSize(options);
  const first = advanceCompactedSnapshotTx(
    store, groupId, exactToIndex, options, pruneCompactedEffects, chunkSize);
  if (first.refusal !== null) {
    return first.refusal;
  }
  const drained = await deleteCompactedLogChunksAsync(
    store, groupId, exactToIndex, chunkSize, scheduling, {
      initialRemoved: first.removedInFirstChunk,
      initialChunks: 1,
      initialComplete: first.removedInFirstChunk < chunkSize,
    },
  );
  return compactedOutcome(exactToIndex, first.boundaryTerm, drained.removedEntryCount,
    first.maxCommittedHlc, drained.deletedChunks, drained.logDrainComplete);
}

export {
  compactRaftRsCommittedPrefix,
  compactRaftRsCommittedPrefixAsync,
  drainCompactedLogPrefix,
  drainCompactedLogPrefixAsync,
  encodeSnapshotWitnessData,
  foldDecodedCommandsMaxHlc,
  forgetAppliedMaxHlcIn,
  forgetSnapshotIndexIn,
  hasCompactedLogRowsIn,
  hasLogEntryIn,
  readCompactedMaxHlcIn,
  readLogDataBytesInRangeIn,
  readLogEntryTermIn,
  readSnapshotIndexIn,
  requireCompactedEffectsPrune,
  resolveAppliedMaxHlcUpdate,
  resolveCommittedMaxHlcIn,
  syncSnapshotMaxHlcIn,
};
