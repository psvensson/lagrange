import fs from 'node:fs';
import path from 'node:path';

import {
  readRaftDurabilityClockMs,
  recordRaftWalCheckpoint,
} from '../diagnostics/raft-durability-census.js';
import {yieldTimeSourceTurn} from '../time/time-source.js';
import {decodeCommittedProposal} from './raft-rs-proposal-codec.js';
import {RAFT_RS_ENTRY_TYPE} from './raft-rs-ready-loop-constants.js';
import {pendingTurn, settledTurn, turnChainValue} from './raft-rs-turn-answer.js';

const MEMBERSHIP_CONTEXT_APPLIER_REQUIRED =
  'committed membership context requires a registry applier';
const ANSWERING_MEMBERSHIP_CONTEXT_APPLIER_ERROR =
  'a committed membership context applier must complete inside its SQLite ' +
  'transaction and answer nothing';
const MULTI_ENTRY_SLICE_BOUNDARY_ERROR =
  'multi-entry application slice must contain only normal un-admitted entries';
const COMMITTED_ENTRIES_ARRAY_ERROR = 'committed entries must be an array';
const START_INDEX_RANGE_ERROR =
  'startIndex must be a non-negative safe integer';
const MAX_NORMAL_SLICE_RANGE_ERROR =
  'maxNormalSlice must be a positive safe integer';
const MAX_SLICE_BYTES_RANGE_ERROR =
  'maxSliceBytes must be a positive safe integer';
const COMMITTED_ENTRIES_SLICE_ARRAY_ERROR =
  'committed entries slice must be an array';
const MAX_NORMAL_APPLY_SLICE = 64;
const MAX_NORMAL_APPLY_SLICE_BYTES = 256 * 1024;
const APPLY_SLICE_YIELD_BUDGET_MS = 16;
const PAYLOAD_ENCODING = 'base64';
const WAL_CHECKPOINT_THRESHOLD_BYTES = 4 * 1024 * 1024;
const WAL_CHECKPOINT_PERSIST_CHECK_INTERVAL = 64;
const WAL_READY_BASE_OVERHEAD_BYTES = 256;
const WAL_SUFFIX = '-wal';
const WAL_FILE_MISSING_CODE = 'ENOENT';
const MEMORY_DB_PATH = ':memory:';
const WAL_STAT_STATE = Object.freeze({
  PRESENT: 'present',
  MISSING: 'missing',
  STAT_FAILED: 'stat_failed',
});

function isNormalCommittedEntry(entry) {
  return entry?.entryType === RAFT_RS_ENTRY_TYPE.NORMAL;
}

// Only a NORMAL entry that carries a payload is a proposed command. A
// configuration change stays with the runtime, and the empty entry a new
// leader appends carries no payload.
function carriesProposedCommand(entry) {
  return isNormalCommittedEntry(entry) &&
    typeof entry.data === 'string' && entry.data.length > 0;
}

function entryPayloadByteLength(entry) {
  return typeof entry?.data === 'string' ? entry.data.length : 0;
}

function assertValidSliceInputs(
  entries, startIndex, maxNormalSlice, maxSliceBytes,
) {
  if (!Array.isArray(entries)) {
    throw new TypeError(COMMITTED_ENTRIES_ARRAY_ERROR);
  }
  if (!Number.isSafeInteger(startIndex) || startIndex < 0) {
    throw new RangeError(START_INDEX_RANGE_ERROR);
  }
  if (!Number.isSafeInteger(maxNormalSlice) || maxNormalSlice < 1) {
    throw new RangeError(MAX_NORMAL_SLICE_RANGE_ERROR);
  }
  if (!Number.isSafeInteger(maxSliceBytes) || maxSliceBytes < 1) {
    throw new RangeError(MAX_SLICE_BYTES_RANGE_ERROR);
  }
}

/**
 * Select the next contiguous application slice starting at `startIndex`.
 * Normal entries batch up to both `maxNormalSlice` count and `maxSliceBytes`
 * payload bytes (always admitting at least the first entry even if it alone
 * exceeds `maxSliceBytes`), stopping before any config, membership, or other
 * non-normal entry; a non-normal entry is always a single-entry slice so
 * configuration/gate transitions stay isolated.
 * @param {Array<Object>} entries - Committed entries in log order.
 * @param {number} [startIndex=0] - Starting offset in `entries`.
 * @param {number} [maxNormalSlice=64] - Maximum normal entries in one slice.
 * @param {number} [maxSliceBytes=262144] - Maximum total payload bytes in one slice.
 * @return {Array<Object>} Contiguous entry slice (empty when exhausted).
 */
function nextCommittedEntrySlice(
  entries,
  startIndex = 0,
  maxNormalSlice = MAX_NORMAL_APPLY_SLICE,
  maxSliceBytes = MAX_NORMAL_APPLY_SLICE_BYTES,
) {
  assertValidSliceInputs(entries, startIndex, maxNormalSlice, maxSliceBytes);
  if (startIndex >= entries.length) {
    return [];
  }
  const first = entries[startIndex];
  if (!isNormalCommittedEntry(first)) {
    return [first];
  }
  const endLimit = Math.min(entries.length, startIndex + maxNormalSlice);
  let sliceBytes = entryPayloadByteLength(first);
  let endIndex = startIndex + 1;
  while (endIndex < endLimit && isNormalCommittedEntry(entries[endIndex])) {
    const nextBytes = entryPayloadByteLength(entries[endIndex]);
    if (sliceBytes + nextBytes > maxSliceBytes) {
      break;
    }
    sliceBytes += nextBytes;
    endIndex += 1;
  }
  return entries.slice(startIndex, endIndex);
}

function decodeSingleCommittedEntry(entry) {
  if (!carriesProposedCommand(entry)) {
    return null;
  }
  const bytes = Buffer.from(entry.data, PAYLOAD_ENCODING);
  try {
    return Object.freeze({
      bytes,
      command: decodeCommittedProposal(bytes),
      decodeError: null,
    });
  } catch (error) {
    return Object.freeze({
      bytes,
      command: undefined,
      decodeError: error,
    });
  }
}

/**
 * Decode every NORMAL command entry in a slice once so max-HLC extraction and
 * state-machine application reuse the same decoded command without repeating
 * base64 decoding and JSON parsing.
 * @param {Array<Object>} entries - Contiguous committed entry slice.
 * @return {Array<Object|null>} Per-entry decoded record or null.
 */
function decodeCommittedEntrySlice(entries) {
  return entries.map(decodeSingleCommittedEntry);
}

// Each deferred effect is isolated: an effect cannot reverse the transaction
// it follows, and one failing effect must not starve the others. The
// application that scheduled an effect owns reporting its failure; the owner
// counts what escaped anyway.
function runIsolatedEffects(effects) {
  let escapedFailures = 0;
  for (const effect of effects) {
    try {
      effect();
    } catch {
      escapedFailures += 1;
    }
  }
  return escapedFailures;
}

function validateEntrySlice({entries, committedMembershipContext,
  applyCommittedMembershipContext, admitted}) {
  if (committedMembershipContext !== null &&
      typeof applyCommittedMembershipContext !== 'function') {
    throw new Error(MEMBERSHIP_CONTEXT_APPLIER_REQUIRED);
  }
  if (entries.length > 1 && (admitted ||
      committedMembershipContext !== null ||
      entries.some((entry) => !isNormalCommittedEntry(entry)))) {
    throw new Error(MULTI_ENTRY_SLICE_BOUNDARY_ERROR);
  }
}

function applyOneSliceEntry(entry, decoded, applyCommittedEntry, effects) {
  if (decoded !== null) {
    applyCommittedEntry(decoded.bytes, {
      index: entry.index,
      term: entry.term,
      effects,
      decodedCommand: decoded.command,
      decodeError: decoded.decodeError,
    });
    return;
  }
  if (carriesProposedCommand(entry)) {
    applyCommittedEntry(Buffer.from(entry.data, PAYLOAD_ENCODING), {
      index: entry.index,
      term: entry.term,
      effects,
    });
  }
}

function applySliceEntries(
  entries, applyCommittedEntry, effects, decodedEntries = null,
) {
  if (typeof applyCommittedEntry !== 'function') {
    return;
  }
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const decoded = decodedEntries ? decodedEntries[index] : null;
    if (decodedEntries && decoded === null) {
      continue;
    }
    applyOneSliceEntry(entry, decoded, applyCommittedEntry, effects);
  }
}

function applyCommittedMembershipContextInTx(
  committedMembershipContext, applyCommittedMembershipContext, entry,
) {
  // The membership applier records its registry facts and answers nothing
  // (undefined on every path); any answer - a promise above all - would be
  // work this transaction cannot contain.
  if (committedMembershipContext !== null &&
      applyCommittedMembershipContext(committedMembershipContext,
        Object.freeze({index: entry.index, term: entry.term})) !== undefined) {
    throw new TypeError(ANSWERING_MEMBERSHIP_CONTEXT_APPLIER_ERROR);
  }
}

const DIRECT_APPLY_SLICE = (transact) => transact();

function runCommittedSliceTransaction(transact, runApplySlice, effects) {
  const executeSlice = runApplySlice === null ? DIRECT_APPLY_SLICE : runApplySlice;
  try {
    executeSlice(transact);
  } catch (error) {
    runIsolatedEffects(effects.afterRollback);
    throw error;
  }
}

function runAfterCommitSliceEffects(effects, runAfterCommitEffects) {
  if (effects.afterCommit.length === 0) {
    return 0;
  }
  const runEffects = runAfterCommitEffects === null ?
    DIRECT_APPLY_SLICE : runAfterCommitEffects;
  return runEffects(() => runIsolatedEffects(effects.afterCommit));
}

function createDeferredAfterCommitEffects(runAfterCommitEffects = null) {
  const queued = [];
  const runEffects = runAfterCommitEffects === null ?
    DIRECT_APPLY_SLICE : runAfterCommitEffects;
  return {
    collect: (run) => {
      queued.push(run);
      return 0;
    },
    flush: () => {
      for (const run of queued.splice(0)) {
        runEffects(run);
      }
    },
  };
}

/**
 * Apply a contiguous slice of committed entries and advance the durable
 * applied state in one SQLite transaction. Non-normal/admitting/membership
 * entries must pass as a 1-entry slice. Any failure rolls back the entire
 * SQLite transaction, runs every scheduled `afterRollback` effect, and
 * rethrows; on commit, scheduled `afterCommit` effects run in order outside
 * `runApplySlice`.
 * @param {Object} options - Slice transaction inputs.
 * @return {{escapedEffectFailures: number}} How many post-commit effects
 *   threw past the application's own reporting.
 */
function applyCommittedEntrySliceTransaction({store, groupId, entries,
  decodedEntries = null, confState, membershipGenerationIndex,
  applyCommittedEntry, admitted = false, committedMembershipContext = null,
  applyCommittedMembershipContext = null, runApplySlice = null,
  runAfterCommitEffects = null}) {
  if (!Array.isArray(entries)) {
    throw new TypeError(COMMITTED_ENTRIES_SLICE_ARRAY_ERROR);
  }
  if (entries.length === 0) {
    return Object.freeze({escapedEffectFailures: 0});
  }
  validateEntrySlice({entries, committedMembershipContext,
    applyCommittedMembershipContext, admitted});
  const effects = {afterCommit: [], afterRollback: []};
  const lastEntry = entries[entries.length - 1];
  const transact = () => store.transaction(() => {
    applySliceEntries(entries, applyCommittedEntry, effects, decodedEntries);
    applyCommittedMembershipContextInTx(committedMembershipContext,
      applyCommittedMembershipContext, lastEntry);
    store.putAppliedState(groupId, lastEntry.index, confState, undefined,
      membershipGenerationIndex);
    // The entry that admitted this replica as a voter: its index is the
    // participation gate's admission index, durable with the entry itself.
    if (admitted) {
      store.putAdmissionIndex(groupId, lastEntry.index);
    }
  });
  runCommittedSliceTransaction(transact, runApplySlice, effects);
  return Object.freeze({
    escapedEffectFailures: runAfterCommitSliceEffects(
      effects, runAfterCommitEffects),
  });
}

function resolveSliceClockNow(now, clockSource) {
  if (now !== null) {
    return now;
  }
  if (clockSource != null) {
    return () => Number(clockSource.now());
  }
  return readRaftDurabilityClockMs;
}

function slicePayloadBytes(slice) {
  let bytes = 0;
  for (let index = 0; index < slice.length; index += 1) {
    bytes += entryPayloadByteLength(slice[index]);
  }
  return bytes;
}

function shouldYieldBetweenEntrySlices({
  slice,
  nextEntry,
  appliedEntries,
  appliedBytes,
  maxNormalSlice,
  maxSliceBytes,
  elapsedMs,
  maxTurnMs,
}) {
  if (elapsedMs < maxTurnMs) {
    return false;
  }
  if (appliedEntries >= maxNormalSlice || appliedBytes >= maxSliceBytes) {
    return true;
  }
  if (!isNormalCommittedEntry(slice[0]) || !isNormalCommittedEntry(nextEntry)) {
    return false;
  }
  return slice.length >= maxNormalSlice ||
    slicePayloadBytes(slice) + entryPayloadByteLength(nextEntry) > maxSliceBytes;
}

/**
 * Apply committed entries in count- and byte-bounded slices, yielding a
 * macrotask between bulk-capped slices whenever elapsed turn time reaches
 * `maxTurnMs` (default 16 ms) so Raft ticks/heartbeats/ACKs are not starved
 * by large catch-up bursts while small non-bulk control Readies remain
 * synchronous. Returns a settledTurn synchronously when no yield occurs.
 * @param {Object} options - Multi-slice application inputs.
 * @return {Object} Turn answer (settledTurn or pendingTurn).
 */
function applyCommittedEntrySlices({
  entries,
  maxNormalSlice = MAX_NORMAL_APPLY_SLICE,
  maxSliceBytes = MAX_NORMAL_APPLY_SLICE_BYTES,
  maxTurnMs = APPLY_SLICE_YIELD_BUDGET_MS,
  clockSource = null,
  now = null,
  yieldTurn = () => yieldTimeSourceTurn(clockSource),
  applySlice,
  beforeResumedSlice = null,
  onComplete,
}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return settledTurn(onComplete());
  }
  const readNow = resolveSliceClockNow(now, clockSource);
  const runFrom = (startOffset) => {
    const turnStartMs = readNow();
    let appliedEntries = 0;
    let appliedBytes = 0;
    for (let offset = startOffset; offset < entries.length;) {
      const slice = nextCommittedEntrySlice(
        entries, offset, maxNormalSlice, maxSliceBytes);
      offset += slice.length;
      const applied = applySlice(slice);
      if (!applied.ok) {
        return settledTurn(applied.result);
      }
      appliedEntries += slice.length;
      appliedBytes += slicePayloadBytes(slice);
      if (offset < entries.length && shouldYieldBetweenEntrySlices({
        slice,
        nextEntry: entries[offset],
        appliedEntries,
        appliedBytes,
        maxNormalSlice,
        maxSliceBytes,
        elapsedMs: readNow() - turnStartMs,
        maxTurnMs,
      })) {
        return pendingTurn(yieldTurn().then(() => turnChainValue(
          beforeResumedSlice ?
            beforeResumedSlice(() => runFrom(offset)) :
            runFrom(offset),
        )));
      }
    }
    return settledTurn(onComplete());
  };
  return runFrom(0);
}

// ---------------------------------------------------------------------------
// Single-flight off-thread passive WAL checkpoint controller (wal_autocheckpoint = 0).
// ---------------------------------------------------------------------------

function resolveFileBackedDbPath(db) {
  if (!db?.open || db.memory) {
    return null;
  }
  const candidate = typeof db.name === 'string' ? db.name : '';
  if (candidate.length === 0 || candidate === MEMORY_DB_PATH) {
    return null;
  }
  return path.resolve(candidate);
}

function estimatePersistedReadyBytes(ready) {
  let bytes = WAL_READY_BASE_OVERHEAD_BYTES;
  const entries = ready?.entries;
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      bytes += WAL_READY_BASE_OVERHEAD_BYTES + entryPayloadByteLength(entry);
    }
  }
  if (typeof ready?.snapshot?.data === 'string') {
    bytes += ready.snapshot.data.length;
  }
  return bytes;
}

function isStorageBearingReadyPayload(ready) {
  return Boolean(
    ready && (ready.snapshot || ready.hardState ||
      (Array.isArray(ready.entries) && ready.entries.length > 0)),
  );
}

function defaultStatWal(walPath) {
  return fs.promises.stat(walPath);
}

async function readWalSizeOutcomeAsync(statWal, walPath) {
  try {
    const stat = await statWal(walPath);
    return Object.freeze({
      state: WAL_STAT_STATE.PRESENT,
      bytes: Number.isFinite(stat?.size) ? stat.size : 0,
    });
  } catch (error) {
    return Object.freeze({
      state: error?.code === WAL_FILE_MISSING_CODE ?
        WAL_STAT_STATE.MISSING :
        WAL_STAT_STATE.STAT_FAILED,
      bytes: 0,
      error,
    });
  }
}

function recordPassiveCheckpointOutcome(result) {
  if (!result?.passive) {
    return;
  }
  recordRaftWalCheckpoint({
    durationMs: result.passiveDurationMs,
    busyPages: result.passive.busy,
    logPages: result.passive.log,
    checkpointedPages: result.passive.checkpointed,
  });
}

const IDLE_CHECKPOINT_PROMISE = Promise.resolve();

function createInertWalCheckpointController() {
  return Object.freeze({
    observePersistedReady() {},
    close() {},
    whenIdle() {
      return IDLE_CHECKPOINT_PROMISE;
    },
    stats() {
      return Object.freeze({
        inFlight: false,
        closed: true,
        checkpointCount: 0,
        checkpointFailureCount: 0,
        statFailureCount: 0,
        suppressedClosedErrorCount: 0,
      });
    },
  });
}

function createReplicaWalCheckpointController({
  db,
  runWalCheckpoint = null,
  thresholdBytes = WAL_CHECKPOINT_THRESHOLD_BYTES,
  persistCheckInterval = WAL_CHECKPOINT_PERSIST_CHECK_INTERVAL,
  statWal = defaultStatWal,
  onError = null,
}) {
  const resolvedDbPath = resolveFileBackedDbPath(db);
  if (resolvedDbPath === null || runWalCheckpoint === null) {
    return createInertWalCheckpointController();
  }
  const walPath = `${resolvedDbPath}${WAL_SUFFIX}`;
  const state = {
    accumulatedBytes: 0,
    persistsSinceCheck: 0,
    inFlight: false,
    activeCheckpoint: IDLE_CHECKPOINT_PROMISE,
    pendingRevalidate: false,
    pendingStatRecheck: false,
    closed: false,
    checkpointCount: 0,
    checkpointFailureCount: 0,
    statFailureCount: 0,
    suppressedClosedErrorCount: 0,
  };

  const canRun = () => !state.closed && Boolean(db.open);

  const runCheckAndCheckpoint = async () => {
    if (!canRun()) {
      return;
    }
    const walStat = await readWalSizeOutcomeAsync(statWal, walPath);
    if (!canRun()) {
      return;
    }
    if (walStat.state === WAL_STAT_STATE.STAT_FAILED) {
      state.statFailureCount += 1;
      onError?.(walStat.error);
      return;
    }
    if (walStat.state !== WAL_STAT_STATE.PRESENT ||
        walStat.bytes < thresholdBytes) {
      state.accumulatedBytes = 0;
      return;
    }
    state.accumulatedBytes = 0;
    const result = await runWalCheckpoint({
      sourceDbPath: resolvedDbPath,
      allowTruncate: false,
    });
    if (!state.closed) {
      state.checkpointCount += 1;
      recordPassiveCheckpointOutcome(result);
    }
  };

  const scheduleCheck = () => {
    if (state.inFlight || !canRun()) {
      return;
    }
    state.inFlight = true;
    const run = runCheckAndCheckpoint().catch((error) => {
      if (state.closed) {
        state.suppressedClosedErrorCount += 1;
      } else {
        state.checkpointFailureCount += 1;
        onError?.(error);
      }
    }).finally(() => {
      state.inFlight = false;
      if (state.activeCheckpoint === run) {
        state.activeCheckpoint = IDLE_CHECKPOINT_PROMISE;
      }
      if (canRun() && state.pendingRevalidate) {
        const forceStat = state.pendingStatRecheck;
        state.pendingRevalidate = false;
        state.pendingStatRecheck = false;
        if (forceStat || state.accumulatedBytes >= thresholdBytes) {
          queueMicrotask(scheduleCheck);
        }
      }
    });
    state.activeCheckpoint = run;
  };

  return Object.freeze({
    observePersistedReady(ready) {
      if (!canRun() || !isStorageBearingReadyPayload(ready)) {
        return;
      }
      state.accumulatedBytes += estimatePersistedReadyBytes(ready);
      state.persistsSinceCheck += 1;
      const hitPersistInterval = state.persistsSinceCheck >= persistCheckInterval;
      if (!hitPersistInterval && state.accumulatedBytes < thresholdBytes) {
        return;
      }
      state.persistsSinceCheck = 0;
      if (state.inFlight) {
        state.pendingRevalidate = true;
        if (hitPersistInterval) {
          state.pendingStatRecheck = true;
        }
        return;
      }
      scheduleCheck();
    },
    close() {
      state.closed = true;
      state.pendingRevalidate = false;
      state.pendingStatRecheck = false;
    },
    whenIdle() {
      return state.activeCheckpoint;
    },
    stats() {
      return Object.freeze({
        inFlight: state.inFlight,
        closed: state.closed,
        checkpointCount: state.checkpointCount,
        checkpointFailureCount: state.checkpointFailureCount,
        statFailureCount: state.statFailureCount,
        suppressedClosedErrorCount: state.suppressedClosedErrorCount,
      });
    },
  });
}

export {
  APPLY_SLICE_YIELD_BUDGET_MS,
  MAX_NORMAL_APPLY_SLICE,
  MAX_NORMAL_APPLY_SLICE_BYTES,
  WAL_CHECKPOINT_THRESHOLD_BYTES,
  applyCommittedEntrySliceTransaction,
  applyCommittedEntrySlices,
  createDeferredAfterCommitEffects,
  createReplicaWalCheckpointController,
  decodeCommittedEntrySlice,
  nextCommittedEntrySlice,
};
