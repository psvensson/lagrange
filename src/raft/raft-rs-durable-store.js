// The durable Raft record of one replica's raft-rs groups, in that replica's
// own SQLite database. Preserves log entries, hard state (term, vote, commit
// index), applied progress, configuration state, and snapshot state.
//
// Connection runs journal_mode WAL with synchronous NORMAL (owner decision O4,
// 2026-10-05, "option 2"): Ready turns with mustSync are committed SYNCED
// (SQLite fsyncs the WAL on COMMIT before messages leave for transport).

import {
  readRaftDurabilityClockMs,
  recordRaftCommitIndexWrite,
  recordRaftPersistReady,
  recordRaftSyncedCommit,
} from '../diagnostics/raft-durability-census.js';
import {observePersistedPartitionTerm} from '../storage/retained-read-view-custody.js';
import {sqliteConnectionState} from '../storage/sqlite-connection-state.js';
import {
  RAFT_RS_BOOLEAN_COLUMN, RAFT_RS_COMMIT_DURABILITY, RAFT_RS_CONF_STATE_FIELD,
  RAFT_RS_CONF_STATE_MEMBER_FIELDS, RAFT_RS_MEMBERSHIP_GENERATION_COLUMN,
  RAFT_RS_PARTICIPATION_GATE_COLUMNS, RAFT_RS_PERSISTENCE_ADMISSION,
  RAFT_RS_RECORD_COMPATIBILITY, RAFT_RS_RECORD_TABLES, RAFT_RS_RETAINED_HISTORY_REASON,
  RAFT_RS_SCHEMA_SQL, RAFT_RS_SQL, RAFT_RS_STORE_ERROR_CODE, RAFT_RS_STORE_ERROR_MSG,
  RAFT_RS_SYNCHRONOUS_PRAGMA, RAFT_RS_TABLE, RAFT_RS_ZERO_INDEX,
} from './raft-rs-durable-store-constants.js';
import {RAFT_RS_HOST_WRITE} from './raft-rs-host-contract.js';
import {decodeCommittedProposal} from './raft-rs-proposal-codec.js';
import {RAFT_RS_ENTRY_TYPE} from './raft-rs-ready-loop-constants.js';
import {raftRsConfStateKey} from './raft-rs-conf-state-key.js';
import {
  fromExactInteger,
  nullableExactInteger,
  toExactInteger,
} from './raft-rs-record-integer.js';
import {retainedHistoryError, retainedHistoryOf, validateRetainedRows} from
  './raft-rs-retained-history.js';
import {
  compactRaftRsCommittedPrefix, encodeSnapshotWitnessData, forgetSnapshotIndexIn,
  hasLogEntryIn, readCompactedMaxHlcIn, readLogDataBytesInRangeIn,
  readLogEntryTermIn, readSnapshotIndexIn,
} from './raft-rs-snapshot-witness.js';

const DEFAULT_MAX_JOURNAL_ENTRIES = 256;
const DEFAULT_SYNC_CLOCK = Object.freeze({now: () => readRaftDurabilityClockMs()});
const DIRECT_RUN_PERSIST_READY = (fn) => fn();
const ABSENT_RAFT_STATE = () => undefined;
const PAYLOAD_ENCODING = 'base64';
const STORE_CONNECTION_PROPERTY = 'db';
// The log table and the applied-state table.
const LOG_AND_APPLIED_STATE_TABLE_COUNT = 2;
const MAX_SAFE_RAFT_POSITION = BigInt(Number.MAX_SAFE_INTEGER);
const SNAPSHOT_MEMBERSHIP_GENERATION_BOUNDARY_ERROR =
  'raft-rs snapshot membership generation exceeds or contradicts its applied boundary';

function exactSnapshotMembershipGeneration({generation, snapshotIndex,
  confState, appliedRow}) {
  if (generation === null) return null;
  const exactGeneration = toExactInteger(generation);
  const exceedsBoundary = exactGeneration > snapshotIndex ||
    exactGeneration > MAX_SAFE_RAFT_POSITION;
  const currentGeneration = appliedRow === undefined ? null :
    BigInt(appliedRow.membership_generation_index);
  const regresses = currentGeneration !== null &&
    currentGeneration <= snapshotIndex &&
    exactGeneration < currentGeneration;
  const contradictsCurrent = currentGeneration !== null &&
    exactGeneration === currentGeneration &&
    snapshotIndex >= BigInt(appliedRow.applied_index) &&
    raftRsConfStateKey(confState) !==
      raftRsConfStateKey(confStateFromRow(appliedRow));
  if (exceedsBoundary || regresses || contradictsCurrent) {
    throw new Error(SNAPSHOT_MEMBERSHIP_GENERATION_BOUNDARY_ERROR);
  }
  return exactGeneration;
}

/**
 * The empty configuration, used when a group has no record yet.
 * @return {Object} A ConfState with no members.
 */
function emptyConfState() {
  return {
    [RAFT_RS_CONF_STATE_FIELD.VOTERS]: [],
    [RAFT_RS_CONF_STATE_FIELD.LEARNERS]: [],
    [RAFT_RS_CONF_STATE_FIELD.VOTERS_OUTGOING]: [],
    [RAFT_RS_CONF_STATE_FIELD.LEARNERS_NEXT]: [],
    [RAFT_RS_CONF_STATE_FIELD.AUTO_LEAVE]: false,
  };
}

/**
 * The member columns of a ConfState, as the row stores them.
 * @param {Object} confState - A ConfState from the core.
 * @return {Array} The four member lists as JSON text, then the auto-leave flag.
 */
function confStateColumns(confState) {
  const members = RAFT_RS_CONF_STATE_MEMBER_FIELDS.map((field) =>
    JSON.stringify(confState?.[field] || []));
  const autoLeave = confState?.[RAFT_RS_CONF_STATE_FIELD.AUTO_LEAVE] === true ?
    RAFT_RS_BOOLEAN_COLUMN.TRUE :
    RAFT_RS_BOOLEAN_COLUMN.FALSE;
  return [...members, autoLeave];
}

/**
 * Rebuild a ConfState from the row that stores it.
 * @param {Object} row - A row of the applied-state or snapshot table.
 * @return {Object} The ConfState.
 */
function confStateFromRow(row) {
  const confState = {};
  for (const field of RAFT_RS_CONF_STATE_MEMBER_FIELDS) {
    const column = field.replace(/[A-Z]/gu, (letter) =>
      `_${letter.toLowerCase()}`);
    confState[field] = JSON.parse(row[column]);
  }
  confState[RAFT_RS_CONF_STATE_FIELD.AUTO_LEAVE] =
    Number(row.auto_leave) === RAFT_RS_BOOLEAN_COLUMN.TRUE;
  return confState;
}

/**
 * One read of a record table. A read that fails (the table is missing, the
 * file is unreadable or corrupt) throws an error that names the table beside
 * SQLite's own code, so its reader can say which part of the record it could
 * not read.
 * @param {string} table - The record table the read reaches.
 * @param {Function} read - The read.
 * @return {*} What the read returned.
 */
function readRecordTable(table, read) {
  try {
    return read();
  } catch (error) {
    throw Object.assign(new Error(String(error?.message || error),
      {cause: error}), {code: error?.code, table});
  }
}

/**
 * Run work as one SQLite transaction whose COMMIT is synced to disk (FULL
 * around BEGIN..COMMIT when below FULL; restored in finally; refused nested).
 * @param {Object} db - A better-sqlite3 database.
 * @param {Function} work - The transaction's work.
 * @return {*} Whatever the work returned.
 */
function commitDurably(db, work) {
  const startMs = readRaftDurabilityClockMs();
  if (db.inTransaction) {
    recordRaftSyncedCommit(readRaftDurabilityClockMs() - startMs, false);
    throw Object.assign(
      new Error(RAFT_RS_STORE_ERROR_MSG.DURABLE_COMMIT_INSIDE_TRANSACTION),
      {code: RAFT_RS_STORE_ERROR_CODE.DURABLE_COMMIT_INSIDE_TRANSACTION});
  }
  const level = db.pragma(RAFT_RS_SYNCHRONOUS_PRAGMA.READ, {simple: true});
  const raiseLevel = level < RAFT_RS_SYNCHRONOUS_PRAGMA.FULL_LEVEL;
  let committed = false;
  if (raiseLevel) db.pragma(RAFT_RS_SYNCHRONOUS_PRAGMA.SET_FULL);
  try {
    const result = db.transaction(work)();
    committed = true;
    return result;
  } finally {
    if (raiseLevel) db.pragma(RAFT_RS_SYNCHRONOUS_PRAGMA.setLevel(level));
    recordRaftSyncedCommit(readRaftDurabilityClockMs() - startMs, committed);
  }
}

function readDurableRowsIn(db, groupId, includeEntries = true) {
  const statements = sqliteConnectionState(db);
  const hardStateRow = readRecordTable(RAFT_RS_TABLE.HARD_STATE, () =>
    statements.exactStatement(RAFT_RS_SQL.SELECT_HARD_STATE).get(groupId));
  const appliedRow = readRecordTable(RAFT_RS_TABLE.APPLIED_STATE, () =>
    statements.exactStatement(RAFT_RS_SQL.SELECT_APPLIED_STATE).get(groupId));
  const snapshotRow = readRecordTable(RAFT_RS_TABLE.SNAPSHOT, () =>
    statements.exactStatement(RAFT_RS_SQL.SELECT_SNAPSHOT).get(groupId));
  const entryRows = includeEntries ?
    readRecordTable(RAFT_RS_TABLE.LOG, () =>
      statements.exactStatement(RAFT_RS_SQL.SELECT_LOG_ENTRIES).all(groupId)) :
    [];
  return {hardStateRow, appliedRow, snapshotRow, entryRows};
}

function durableRecordOf({hardStateRow, appliedRow, snapshotRow, entryRows}) {
  return {
    hardState: hardStateRow ? {
      term: fromExactInteger(hardStateRow.term),
      vote: fromExactInteger(hardStateRow.vote),
      commit: fromExactInteger(hardStateRow.commit_index),
    } : null,
    appliedIndex: appliedRow ? fromExactInteger(appliedRow.applied_index) :
      RAFT_RS_ZERO_INDEX,
    confState: appliedRow ? confStateFromRow(appliedRow) : emptyConfState(),
    bootstrapIndex: nullableExactInteger(appliedRow?.bootstrap_index),
    admissionIndex: nullableExactInteger(appliedRow?.admission_index),
    membershipGenerationIndex: appliedRow ?
      fromExactInteger(appliedRow.membership_generation_index) :
      RAFT_RS_ZERO_INDEX,
    entries: entryRows.map((row) => ({
      index: fromExactInteger(row.log_index),
      term: fromExactInteger(row.term),
      entryType: Number(row.entry_type),
      ...(row.data === null ? {} : {data: row.data}),
    })),
    snapshot: snapshotRow ? {
      ...(snapshotRow.data === null ? {} : {data: snapshotRow.data}),
      metadata: {
        index: fromExactInteger(snapshotRow.snapshot_index),
        term: fromExactInteger(snapshotRow.snapshot_term),
        confState: confStateFromRow(snapshotRow),
        membershipGenerationIndex:
          nullableExactInteger(snapshotRow.membership_generation_index),
      },
    } : null,
  };
}

function readDurableRecordIn(db, groupId) {
  return durableRecordOf(readDurableRowsIn(db, groupId));
}

function readRetainedHistoryIn(db, groupId) {
  let rows;
  try {
    rows = readDurableRowsIn(db, groupId);
  } catch (cause) {
    throw Object.assign(new Error(RAFT_RS_RETAINED_HISTORY_REASON.OBSERVATION, {cause}),
      {code: RAFT_RS_STORE_ERROR_CODE.RETAINED_HISTORY_UNAVAILABLE});
  }
  validateRetainedRows(rows);
  try {
    return retainedHistoryOf(durableRecordOf(rows));
  } catch (cause) {
    if (cause.code === RAFT_RS_STORE_ERROR_CODE.RETAINED_HISTORY_INVALID) throw cause;
    throw retainedHistoryError(RAFT_RS_RETAINED_HISTORY_REASON.OBSERVATION, cause);
  }
}

/**
 * How durably one Ready must commit: raft-rs's own `Ready::must_sync`, which
 * the binding reports as `mustSync`. A Ready that does not say is synced.
 * @param {Object} ready - A Ready from the core.
 * @return {string} A RAFT_RS_COMMIT_DURABILITY state.
 */
function readyCommitDurability(ready) {
  return ready.mustSync === false ?
    RAFT_RS_COMMIT_DURABILITY.CONNECTION_DEFAULT :
    RAFT_RS_COMMIT_DURABILITY.SYNCED;
}

/**
 * The durable Raft record for the raft-rs-wasm backend.
 */
class RaftRsDurableStore {
  /**
   * @param {Object} db - The replica's own better-sqlite3 database.
   * @param {Object} [options] - Options for the durable store.
   */
  constructor(db, options = {}) {
    Object.defineProperty(this, STORE_CONNECTION_PROPERTY, {
      value: db,
      writable: false,
      configurable: false,
      enumerable: true,
    });
    this.maxJournalEntries =
      Number.isInteger(options?.maxJournalEntries) && options.maxJournalEntries >= 0 ?
        options.maxJournalEntries :
        DEFAULT_MAX_JOURNAL_ENTRIES;
    this.clock = options?.clock ?? DEFAULT_SYNC_CLOCK;
    this.runPersistReady = options?.runPersistReady ?? DIRECT_RUN_PERSIST_READY;
    this.readRaftState = options?.readRaftState ?? ABSENT_RAFT_STATE;
    this.journal = [];
    this.journalWriteCount = 0;
    this.ownTransactionDepth = 0;
    this.syncCommitCount = 0;
    this.syncFailureCount = 0;
    this.totalSyncMs = 0;
    this.maxSyncMs = 0;
    this.batchedEntryCount = 0;
    this.multiEntryReadyCount = 0;
    this.createRecordTables();
    this.addMembershipGenerationColumns();
  }

  // Create all record tables atomically when none exist yet; partial records
  // stay incomplete so readers fail closed naming the missing table.
  createRecordTables() {
    const tablePresent = sqliteConnectionState(this.db).statement(
      RAFT_RS_SCHEMA_SQL.SELECT_TABLE_PRESENT);
    if (RAFT_RS_RECORD_TABLES.some((table) =>
      tablePresent.get(table) !== undefined)) {
      return;
    }
    this.transaction(() => {
      this.db.exec(RAFT_RS_SQL.CREATE_LOG_TABLE);
      this.db.exec(RAFT_RS_SQL.CREATE_HARD_STATE_TABLE);
      this.db.exec(RAFT_RS_SQL.CREATE_APPLIED_STATE_TABLE);
      this.db.exec(RAFT_RS_SQL.CREATE_SNAPSHOT_TABLE);
    });
  }

  // The configuration-only generation was added after the record shipped.
  // It is additive on every complete or partial record: missing record tables
  // remain missing (and therefore fail closed). An applied row gains neutral
  // generation 0; an old snapshot stays null because native metadata cannot
  // identify the sender's configuration-only generation.
  addMembershipGenerationColumns() {
    const statements = sqliteConnectionState(this.db);
    const tablePresent = statements.statement(
      RAFT_RS_SCHEMA_SQL.SELECT_TABLE_PRESENT);
    const upgrades = [
      [RAFT_RS_TABLE.APPLIED_STATE, RAFT_RS_SQL.SELECT_APPLIED_STATE_COLUMNS,
        RAFT_RS_SQL.ADD_APPLIED_MEMBERSHIP_GENERATION],
      [RAFT_RS_TABLE.SNAPSHOT, RAFT_RS_SQL.SELECT_SNAPSHOT_COLUMNS,
        RAFT_RS_SQL.ADD_SNAPSHOT_MEMBERSHIP_GENERATION],
    ];
    for (const [table, columnsSql, alterSql] of upgrades) {
      if (tablePresent.get(table) === undefined) continue;
      const columns = new Set(statements.statement(columnsSql).all()
        .map(({name}) => name));
      if (!columns.has(RAFT_RS_MEMBERSHIP_GENERATION_COLUMN)) this.db.exec(alterSql);
    }
  }

  /**
   * Record that a durable write happened, in order.
   * @param {string} write - A RAFT_RS_HOST_WRITE name.
   * @param {Object} detail - What the write carried.
   * @private
   */
  record(write, detail) {
    this.journalWriteCount += 1;
    if (this.maxJournalEntries <= 0) return;
    if (this.journal.length >= this.maxJournalEntries) {
      this.journal.splice(0, this.journal.length - this.maxJournalEntries + 1);
    }
    this.journal.push(Object.freeze({write, ...detail}));
  }

  /** Safely and idempotently close the database connection if open. */
  close() {
    if (this.db && this.db.open) this.db.close();
  }

  /** The durable writes made so far, in the order they were made.
   * @return {Array<Object>} The journal. */
  writesMade() {
    return this.journal.slice();
  }

  /** Forget the journal without touching the record. */
  clearJournal() {
    this.journal.length = 0;
  }

  /**
   * Whether the store may write now: only when its connection is in
   * autocommit or inside a transaction the store itself opened. A transaction
   * someone else opened on the shared connection (a user session's `BEGIN`)
   * would absorb the write, and its ROLLBACK would erase consensus rows.
   * @return {string} A RAFT_RS_PERSISTENCE_ADMISSION state.
   */
  persistenceAdmission() {
    return this.db.inTransaction && this.ownTransactionDepth === 0 ?
      RAFT_RS_PERSISTENCE_ADMISSION.USER_TRANSACTION_OPEN :
      RAFT_RS_PERSISTENCE_ADMISSION.ADMITTED;
  }

  /**
   * Refuse, with a typed error, a write the connection cannot admit.
   * @private
   */
  admitWrite() {
    const admission = this.persistenceAdmission();
    if (admission !== RAFT_RS_PERSISTENCE_ADMISSION.ADMITTED) {
      throw Object.assign(
        new Error(RAFT_RS_STORE_ERROR_MSG.USER_TRANSACTION_OPEN),
        {code: RAFT_RS_STORE_ERROR_CODE.USER_TRANSACTION_OPEN, admission});
    }
  }

  recordSyncedTransactionOutcome(startMs, committed) {
    const elapsedMs = Math.max(0, this.clock.now() - startMs);
    this.totalSyncMs += elapsedMs;
    if (elapsedMs > this.maxSyncMs) this.maxSyncMs = elapsedMs;
    if (committed) {
      this.syncCommitCount += 1;
    } else {
      this.syncFailureCount += 1;
    }
  }

  /**
   * Run a unit of work as one SQLite transaction the store opens itself;
   * refused while a transaction the store did not open is in progress.
   * @param {Function} work - The work to run.
   * @param {string} [durability] - A RAFT_RS_COMMIT_DURABILITY state; the
   *   connection's own setting unless SYNCED.
   * @return {*} Whatever the work returned.
   */
  transaction(work,
    durability = RAFT_RS_COMMIT_DURABILITY.CONNECTION_DEFAULT) {
    this.admitWrite();
    this.ownTransactionDepth += 1;
    const synced = durability === RAFT_RS_COMMIT_DURABILITY.SYNCED;
    const startMs = synced ? this.clock.now() : 0;
    let committed = false;
    try {
      const result = synced ? commitDurably(this.db, work) : this.db.transaction(work)();
      committed = true;
      return result;
    } finally {
      if (synced) {
        this.recordSyncedTransactionOutcome(startMs, committed);
      }
      this.ownTransactionDepth -= 1;
    }
  }

  getDurableSyncStats() {
    return {
      batchedEntryCount: this.batchedEntryCount,
      maxSyncMs: this.maxSyncMs,
      multiEntryReadyCount: this.multiEntryReadyCount,
      syncCommitCount: this.syncCommitCount,
      syncFailureCount: this.syncFailureCount,
      totalSyncMs: this.totalSyncMs,
    };
  }

  /**
   * Persist the storage-bearing portion of one Ready atomically, synced to
   * disk when raft-rs says it must be. Empty Readies open no transaction.
   * @param {string} groupId - The group.
   * @param {Object} ready - A Ready from the core.
   */
  persistReady(groupId, ready) {
    const entries = ready.entries || [];
    const raftState = ready.softState?.raftState !== undefined ?
      ready.softState.raftState : this.readRaftState();
    const storageBearing = Boolean(ready.snapshot || entries.length > 0 || ready.hardState);
    if (!storageBearing) {
      recordRaftPersistReady({
        raftState, storageBearing: false, synced: false,
        snapshot: false, entriesCount: 0, syncDurationMs: 0,
      });
      return;
    }
    const durability = readyCommitDurability(ready);
    const synced = durability === RAFT_RS_COMMIT_DURABILITY.SYNCED;
    const startMs = synced ? readRaftDurabilityClockMs() : 0;
    this.runPersistReady(() => this.transaction(() => {
      if (ready.snapshot) this.putSnapshot(groupId, ready.snapshot);
      this.appendEntries(groupId, entries);
      if (ready.hardState) this.putHardState(groupId, ready.hardState);
      if (synced) {
        this.batchedEntryCount += entries.length;
        if (entries.length > 1) this.multiEntryReadyCount += 1;
      }
    }, durability));
    recordRaftPersistReady({
      raftState, storageBearing: true, synced, snapshot: Boolean(ready.snapshot),
      entriesCount: entries.length,
      syncDurationMs: synced ? readRaftDurabilityClockMs() - startMs : 0,
    });
  }

  /**
   * Durably append entries, replacing any conflicting suffix first, exactly as
   * raft-rs's own storage append does.
   * @param {string} groupId - The group.
   * @param {Array<Object>} entries - Ready entries from the core.
   */
  appendEntries(groupId, entries) {
    this.admitWrite();
    if (entries.length === 0) {
      return;
    }
    const statements = sqliteConnectionState(this.db);
    statements.runNonApplication(
      RAFT_RS_SQL.DELETE_LOG_FROM, groupId, toExactInteger(entries[0].index));
    const insert = statements.statement(RAFT_RS_SQL.INSERT_LOG_ENTRY);
    let inserted = 0;
    for (const entry of entries) {
      const result = insert.run(
        groupId, toExactInteger(entry.index), toExactInteger(entry.term),
        entry.entryType, entry.data === undefined ? null : entry.data);
      if (result && result.changes > 0) inserted += result.changes;
    }
    statements.recordNonApplicationChanges(inserted);
    this.record(RAFT_RS_HOST_WRITE.ENTRIES, {
      groupId,
      firstIndex: entries[0].index,
      lastIndex: entries[entries.length - 1].index,
    });
  }

  /**
   * Durably store the hard state: term, vote and commit index together.
   * @param {string} groupId - The group.
   * @param {Object} hardState - {term, vote, commit} as decimal strings.
   */
  putHardState(groupId, hardState) {
    this.admitWrite();
    sqliteConnectionState(this.db).runNonApplication(
      RAFT_RS_SQL.UPSERT_HARD_STATE,
      groupId,
      toExactInteger(hardState.term),
      toExactInteger(hardState.vote),
      toExactInteger(hardState.commit),
    );
    this.record(RAFT_RS_HOST_WRITE.HARD_STATE, {groupId, ...hardState});
  }

  /**
   * Durably move the commit index the LightReady reported.
   * @param {string} groupId - The group.
   * @param {string} commitIndex - The commit index as a decimal string.
   */
  putCommitIndex(groupId, commitIndex) {
    this.admitWrite();
    sqliteConnectionState(this.db).runNonApplication(
      RAFT_RS_SQL.UPSERT_COMMIT_INDEX, groupId, toExactInteger(commitIndex));
    recordRaftCommitIndexWrite();
    this.record(RAFT_RS_HOST_WRITE.COMMIT_INDEX, {groupId, commitIndex});
  }

  // Durably record applied index together with configuration state in one row.
  putAppliedState(groupId, appliedIndex, confState,
    write = RAFT_RS_HOST_WRITE.CONF_STATE_AND_APPLIED,
    membershipGenerationIndex = null) {
    this.admitWrite();
    const generation = membershipGenerationIndex === null ? null :
      toExactInteger(membershipGenerationIndex);
    sqliteConnectionState(this.db).runNonApplication(
      RAFT_RS_SQL.UPSERT_APPLIED_STATE,
      groupId,
      toExactInteger(appliedIndex),
      ...confStateColumns(confState),
      generation,
      generation,
    );
    this.record(write, {groupId, appliedIndex, confState,
      membershipGenerationIndex});
  }

  // Durably record a created group's first applied state and participation gate.
  putBootstrapAppliedState(groupId, confState, {bootstrapIndex,
    admissionIndex, membershipGenerationIndex = RAFT_RS_ZERO_INDEX}) {
    this.admitWrite();
    sqliteConnectionState(this.db).runNonApplication(
      RAFT_RS_SQL.UPSERT_BOOTSTRAP_APPLIED_STATE,
      groupId,
      toExactInteger(RAFT_RS_ZERO_INDEX),
      ...confStateColumns(confState),
      toExactInteger(bootstrapIndex),
      admissionIndex === null ? null : toExactInteger(admissionIndex),
      toExactInteger(membershipGenerationIndex),
    );
    this.record(RAFT_RS_HOST_WRITE.CONF_STATE_AND_APPLIED, {groupId,
      appliedIndex: RAFT_RS_ZERO_INDEX, confState, bootstrapIndex,
      admissionIndex, membershipGenerationIndex});
  }

  // Durably record the index of the applied entry admitting this voter.
  putAdmissionIndex(groupId, admissionIndex) {
    this.admitWrite();
    sqliteConnectionState(this.db).runNonApplication(
      RAFT_RS_SQL.UPDATE_ADMISSION_INDEX,
      toExactInteger(admissionIndex), groupId);
  }

  // Durably store a snapshot and the configuration it carries.
  putSnapshot(groupId, snapshot, membershipGenerationIndex = null) {
    this.admitWrite();
    const metadata = snapshot.metadata || {};
    const snapshotIndex = metadata.index || RAFT_RS_ZERO_INDEX;
    const generation = metadata.membershipGenerationIndex ??
      membershipGenerationIndex;
    const exactSnapshotIndex = toExactInteger(snapshotIndex);
    const confState = metadata.confState || emptyConfState();
    const statements = sqliteConnectionState(this.db);
    const appliedRow = statements.exactStatement(RAFT_RS_SQL.SELECT_APPLIED_STATE)
      .get(groupId);
    const exactGeneration = exactSnapshotMembershipGeneration({generation,
      snapshotIndex: exactSnapshotIndex, confState, appliedRow});
    statements.runNonApplication(
      RAFT_RS_SQL.UPSERT_SNAPSHOT,
      groupId,
      exactSnapshotIndex,
      toExactInteger(metadata.term || RAFT_RS_ZERO_INDEX),
      snapshot.data === undefined ? null : snapshot.data,
      ...confStateColumns(confState),
      exactGeneration,
    );
    forgetSnapshotIndexIn(this.db, groupId);
    this.record(RAFT_RS_HOST_WRITE.SNAPSHOT, {
      groupId,
      index: snapshotIndex,
      membershipGenerationIndex: generation === null ? null :
        String(generation),
    });
  }

  /**
   * Read one group's whole durable Raft record. A table it cannot read is
   * named on the error it throws (readRecordTable).
   * @param {string} groupId - The group.
   * @return {Object} {hardState, confState, appliedIndex, bootstrapIndex,
   *   admissionIndex, entries, snapshot}; the two gate indices are decimal
   *   strings, or null when the record holds none.
   */
  readDurableRecord(groupId) {
    return readDurableRecordIn(this.db, groupId);
  }
  static readDurableRecordIn(db, groupId) {
    return readDurableRecordIn(db, groupId);
  }
  readDurableMetadata(groupId) {
    return durableRecordOf(readDurableRowsIn(this.db, groupId, false));
  }
  static readDurableMetadataIn(db, groupId) {
    return durableRecordOf(readDurableRowsIn(db, groupId, false));
  }
  static readLogEntryTermIn(db, groupId, logIndex) {
    return readLogEntryTermIn(db, groupId, logIndex);
  }
  static readLogDataBytesInRangeIn(db, groupId, afterIndex, upToIndex) {
    return readLogDataBytesInRangeIn(db, groupId, afterIndex, upToIndex);
  }

  // One read snapshot, no DDL or normalization before raw-row validation.
  // A caller composing application observations may own the enclosing read
  // transaction. The result describes that view; it grants no opening right.
  static readRetainedHistoryIn(db, groupId) {
    return db.transaction(() => readRetainedHistoryIn(db, groupId))();
  }

  /**
   * The hard-state and applied-state rows of one group.
   * @param {string} groupId - The group.
   * @return {Object} {hardStateRow, appliedRow}, each undefined when absent.
   * @private
   */
  readProgressRows(groupId) {
    return {
      hardStateRow: readRecordTable(RAFT_RS_TABLE.HARD_STATE, () =>
        sqliteConnectionState(this.db)
          .exactStatement(RAFT_RS_SQL.SELECT_HARD_STATE).get(groupId)),
      appliedRow: readRecordTable(RAFT_RS_TABLE.APPLIED_STATE, () =>
        sqliteConnectionState(this.db)
          .exactStatement(RAFT_RS_SQL.SELECT_APPLIED_STATE).get(groupId)),
    };
  }

  /**
   * Read one group's durable progress without its log: the commit index of
   * its hard state and its applied index.
   * @param {string} groupId - The group.
   * @return {Object} {commitIndex, appliedIndex} as decimal strings (zero
   *   when the group has no such row).
   */
  readDurableProgress(groupId) {
    const {hardStateRow, appliedRow} = this.readProgressRows(groupId);
    return {
      commitIndex: hardStateRow ?
        fromExactInteger(hardStateRow.commit_index) : RAFT_RS_ZERO_INDEX,
      appliedIndex: appliedRow ?
        fromExactInteger(appliedRow.applied_index) : RAFT_RS_ZERO_INDEX,
    };
  }

  /**
   * Read one group's applied NORMAL proposals at or below the durable applied
   * index, each decoded through the proposal codec. Read-only and DDL-free.
   * @param {Object} db - An open better-sqlite3 database.
   * @param {string} groupId - The group.
   * @return {Array<Object>} Frozen {index, term, command} records in log order.
   */
  static readCommittedEntriesIn(db, groupId) {
    const statements = sqliteConnectionState(db);
    const {present} = statements.statement(
      RAFT_RS_SQL.COUNT_LOG_AND_APPLIED_STATE_TABLES).get();
    if (present !== LOG_AND_APPLIED_STATE_TABLE_COUNT) {
      return [];
    }
    return statements.exactStatement(RAFT_RS_SQL.SELECT_APPLIED_PROPOSAL_ENTRIES)
      .all(groupId, RAFT_RS_ENTRY_TYPE.NORMAL)
      .map((row) => Object.freeze({
        index: fromExactInteger(row.log_index),
        term: fromExactInteger(row.term),
        command: decodeCommittedProposal(
          Buffer.from(row.data, PAYLOAD_ENCODING)),
      }));
  }

  /**
   * Read one group's durable applied index from an existing connection (read-only).
   * @param {Object} db - An open better-sqlite3 database.
   * @param {string} groupId - The group.
   * @return {string|null} The applied index as a decimal string, or null.
   */
  static readAppliedIndexIn(db, groupId) {
    const statements = sqliteConnectionState(db);
    const {present} = statements.statement(RAFT_RS_SQL.COUNT_APPLIED_STATE_TABLE).get();
    if (present === 0) return null;
    const row = statements.exactStatement(RAFT_RS_SQL.SELECT_APPLIED_STATE).get(groupId);
    return row ? fromExactInteger(row.applied_index) : null;
  }

  static readPersistedTermIn(db, groupId) {
    const statements = sqliteConnectionState(db);
    const hasTable = statements.statement(
      RAFT_RS_SCHEMA_SQL.SELECT_TABLE_PRESENT,
    ).get(RAFT_RS_TABLE.HARD_STATE) !== undefined;
    if (!hasTable) return null;
    const row = statements.exactStatement(RAFT_RS_SQL.SELECT_HARD_STATE).get(groupId);
    return row ? fromExactInteger(row.term) : null;
  }

  static observePersistedPartitionTerm(exactReplicaIdentity) {
    return observePersistedPartitionTerm(exactReplicaIdentity);
  }

  static encodeSnapshotWitnessData(maxCommittedHlc) {
    return encodeSnapshotWitnessData(maxCommittedHlc);
  }
  static readCompactedMaxHlcIn(db, groupId) {
    return readCompactedMaxHlcIn(db, groupId);
  }
  static readSnapshotIndexIn(db, groupId) {
    return readSnapshotIndexIn(db, groupId);
  }
  readSnapshotIndex(groupId) {
    return readSnapshotIndexIn(this.db, groupId);
  }
  compactCommittedPrefix(groupId, options, pruneCompactedEffectsIn) {
    return compactRaftRsCommittedPrefix(this, groupId, options, pruneCompactedEffectsIn);
  }

  /**
   * Whether the record's schema carries the participation gate columns.
   * @return {string} A RAFT_RS_RECORD_COMPATIBILITY state.
   */
  recordCompatibility() {
    const columns = new Set(readRecordTable(RAFT_RS_TABLE.APPLIED_STATE, () =>
      sqliteConnectionState(this.db)
        .statement(RAFT_RS_SQL.SELECT_APPLIED_STATE_COLUMNS).all())
      .map((row) => row.name));
    if (columns.size === 0) return RAFT_RS_RECORD_COMPATIBILITY.TABLE_MISSING;
    return RAFT_RS_PARTICIPATION_GATE_COLUMNS.every((column) =>
      columns.has(column)) ? RAFT_RS_RECORD_COMPATIBILITY.COMPATIBLE :
      RAFT_RS_RECORD_COMPATIBILITY.PRE_GATE;
  }

  /**
   * Whether this group has a durable record to come back from.
   * @param {string} groupId - The group.
   * @return {boolean} Whether a record exists.
   */
  hasDurableRecord(groupId) {
    const metadata = this.readDurableMetadata(groupId);
    const hasLog = readRecordTable(RAFT_RS_TABLE.LOG, () => hasLogEntryIn(this.db, groupId));
    return metadata.hardState !== null || hasLog || metadata.confState.voters.length > 0;
  }

  /**
   * Whether a group has a durable record in a database without opening a store.
   * @param {Object} db - A better-sqlite3 database.
   * @param {string} groupId - The group.
   * @return {boolean} Whether a record exists.
   */
  static hasDurableRecordIn(db, groupId) {
    const tablePresent = sqliteConnectionState(db)
      .statement(RAFT_RS_SCHEMA_SQL.SELECT_TABLE_PRESENT);
    if (!RAFT_RS_RECORD_TABLES.every((table) =>
      tablePresent.get(table) !== undefined)) {
      return false;
    }
    const readView = Object.create(RaftRsDurableStore.prototype, {
      db: {value: db},
    });
    return readView.hasDurableRecord(groupId);
  }
}

export {
  RaftRsDurableStore,
  commitDurably,
  observePersistedPartitionTerm,
};
