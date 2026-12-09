// The durable Raft record of the raft-rs-wasm backend, as SQL.
//
// It lives in the replica's OWN SQLite database - the same file and the same
// connection the replica already uses - so that the configuration state and
// its applied progress can be one transaction with the rest of the replica's
// durable state. It does NOT reuse the retired `_raft_log` and `_raft_state`
// tables: those carry a different entry shape and are never migrated; a
// database that still holds them fails closed at partition initialization.
//
// Every sixty-four-bit Raft value crosses this boundary as a decimal string
// and is bound as a BigInt. Nothing passes through a JavaScript Number.

const RAFT_RS_TABLE = Object.freeze({
  LOG: '_raft_rs_log',
  HARD_STATE: '_raft_rs_hard_state',
  APPLIED_STATE: '_raft_rs_applied_state',
  SNAPSHOT: '_raft_rs_snapshot',
});

// A caller that must not create the record asks the schema whether its
// tables exist instead of opening a store (whose constructor creates them).
const RAFT_RS_RECORD_TABLES = Object.freeze(Object.values(RAFT_RS_TABLE));
const RAFT_RS_SCHEMA_SQL = Object.freeze({
  SELECT_TABLE_PRESENT:
    'SELECT 1 FROM sqlite_master WHERE type = \'table\' AND name = ?',
});

// The applied index and the configuration state are COLUMNS OF ONE ROW,
// written by one statement. That is the whole mechanism behind "ConfState and
// its applied progress are written atomically": there is no write that can
// move one without the other, because there is no statement that touches one
// alone.
const RAFT_RS_SQL = Object.freeze({
  CREATE_LOG_TABLE: `
    CREATE TABLE IF NOT EXISTS ${RAFT_RS_TABLE.LOG} (
      group_id TEXT NOT NULL,
      log_index INTEGER NOT NULL,
      term INTEGER NOT NULL,
      entry_type INTEGER NOT NULL,
      data TEXT,
      PRIMARY KEY (group_id, log_index)
    )
  `,
  CREATE_HARD_STATE_TABLE: `
    CREATE TABLE IF NOT EXISTS ${RAFT_RS_TABLE.HARD_STATE} (
      group_id TEXT PRIMARY KEY,
      term INTEGER NOT NULL,
      vote INTEGER NOT NULL,
      commit_index INTEGER NOT NULL
    )
  `,
  CREATE_APPLIED_STATE_TABLE: `
    CREATE TABLE IF NOT EXISTS ${RAFT_RS_TABLE.APPLIED_STATE} (
      group_id TEXT PRIMARY KEY,
      applied_index INTEGER NOT NULL,
      voters TEXT NOT NULL,
      learners TEXT NOT NULL,
      voters_outgoing TEXT NOT NULL,
      learners_next TEXT NOT NULL,
      auto_leave INTEGER NOT NULL,
      bootstrap_index INTEGER,
      admission_index INTEGER,
      membership_generation_index INTEGER NOT NULL DEFAULT 0,
      max_committed_hlc TEXT,
      max_hlc_index INTEGER NOT NULL DEFAULT 0
    )
  `,
  CREATE_SNAPSHOT_TABLE: `
    CREATE TABLE IF NOT EXISTS ${RAFT_RS_TABLE.SNAPSHOT} (
      group_id TEXT PRIMARY KEY,
      snapshot_index INTEGER NOT NULL,
      snapshot_term INTEGER NOT NULL,
      data TEXT,
      voters TEXT NOT NULL,
      learners TEXT NOT NULL,
      voters_outgoing TEXT NOT NULL,
      learners_next TEXT NOT NULL,
      auto_leave INTEGER NOT NULL,
      membership_generation_index INTEGER
    )
  `,
  DELETE_LOG_FROM: `
    DELETE FROM ${RAFT_RS_TABLE.LOG}
    WHERE group_id = ? AND log_index >= ?
  `,
  DELETE_LOG_UP_TO_LIMIT: `
    DELETE FROM ${RAFT_RS_TABLE.LOG}
    WHERE rowid IN (
      SELECT rowid FROM ${RAFT_RS_TABLE.LOG}
      WHERE group_id = ? AND log_index <= ?
      ORDER BY log_index ASC
      LIMIT ?
    )
  `,
  INSERT_LOG_ENTRY: `
    INSERT OR REPLACE INTO ${RAFT_RS_TABLE.LOG}
      (group_id, log_index, term, entry_type, data)
    VALUES (?, ?, ?, ?, ?)
  `,
  SELECT_LOG_ENTRIES: `
    SELECT log_index, term, entry_type, data
    FROM ${RAFT_RS_TABLE.LOG}
    WHERE group_id = ?
    ORDER BY log_index ASC
  `,
  SELECT_LOG_ENTRY_AT: `
    SELECT log_index, term, entry_type, data
    FROM ${RAFT_RS_TABLE.LOG}
    WHERE group_id = ? AND log_index = ?
  `,
  SELECT_LOG_ENTRY_EXISTS: `
    SELECT 1 AS present
    FROM ${RAFT_RS_TABLE.LOG}
    WHERE group_id = ?
    LIMIT 1
  `,
  SELECT_COMPACTED_LOG_ROW_EXISTS: `
    SELECT 1 AS present
    FROM ${RAFT_RS_TABLE.LOG}
    WHERE group_id = ? AND log_index <= ?
    LIMIT 1
  `,
  SELECT_LOG_ENTRY_TERM_AT: `
    SELECT term
    FROM ${RAFT_RS_TABLE.LOG}
    WHERE group_id = ? AND log_index = ?
  `,
  SELECT_LOG_DATA_BYTES_RANGE: `
    SELECT COALESCE(SUM(OCTET_LENGTH(data)), 0) AS total_bytes
    FROM ${RAFT_RS_TABLE.LOG}
    WHERE group_id = ? AND log_index > ? AND log_index <= ?
  `,
  SELECT_LOG_ENTRIES_RANGE: `
    SELECT log_index, term, entry_type, data
    FROM ${RAFT_RS_TABLE.LOG}
    WHERE group_id = ? AND log_index > ? AND log_index <= ?
    ORDER BY log_index ASC
  `,
  // The applied proposals of one group: NORMAL entries that carry a
  // payload, at or below the durable applied index, in log order. The applied
  // index is written in the same transaction as the state machine's SQL, so
  // this is exactly the prefix the state machine holds; an entry that is
  // committed but not yet applied is not part of it. One statement, so the
  // boundary and the entries are one read.
  SELECT_APPLIED_PROPOSAL_ENTRIES: `
    SELECT log.log_index, log.term, log.data
    FROM ${RAFT_RS_TABLE.LOG} AS log
    JOIN ${RAFT_RS_TABLE.APPLIED_STATE} AS applied
      ON applied.group_id = log.group_id
    WHERE log.group_id = ?
      AND log.entry_type = ?
      AND log.data IS NOT NULL
      AND log.log_index <= applied.applied_index
    ORDER BY log.log_index ASC
  `,
  // Whether the tables a read-only reader needs exist, asked of the schema
  // rather than created: a reader never runs DDL.
  COUNT_LOG_AND_APPLIED_STATE_TABLES: `
    SELECT COUNT(*) AS present
    FROM sqlite_master
    WHERE type = 'table'
      AND name IN ('${RAFT_RS_TABLE.LOG}', '${RAFT_RS_TABLE.APPLIED_STATE}')
  `,
  COUNT_APPLIED_STATE_TABLE: `
    SELECT COUNT(*) AS present
    FROM sqlite_master
    WHERE type = 'table' AND name = '${RAFT_RS_TABLE.APPLIED_STATE}'
  `,
  COUNT_SNAPSHOT_TABLE: `
    SELECT COUNT(*) AS present
    FROM sqlite_master
    WHERE type = 'table' AND name = '${RAFT_RS_TABLE.SNAPSHOT}'
  `,
  SELECT_SNAPSHOT_DATA: `
    SELECT data
    FROM ${RAFT_RS_TABLE.SNAPSHOT}
    WHERE group_id = ?
  `,
  SELECT_SNAPSHOT_INDEX: `
    SELECT snapshot_index
    FROM ${RAFT_RS_TABLE.SNAPSHOT}
    WHERE group_id = ?
  `,
  UPSERT_HARD_STATE: `
    INSERT INTO ${RAFT_RS_TABLE.HARD_STATE}
      (group_id, term, vote, commit_index)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(group_id) DO UPDATE SET
      term = excluded.term,
      vote = excluded.vote,
      commit_index = excluded.commit_index
  `,
  UPSERT_COMMIT_INDEX: `
    INSERT INTO ${RAFT_RS_TABLE.HARD_STATE}
      (group_id, term, vote, commit_index)
    VALUES (?, 0, 0, ?)
    ON CONFLICT(group_id) DO UPDATE SET
      commit_index = excluded.commit_index
  `,
  SELECT_HARD_STATE: `
    SELECT term, vote, commit_index
    FROM ${RAFT_RS_TABLE.HARD_STATE}
    WHERE group_id = ?
  `,
  UPSERT_APPLIED_STATE: `
    INSERT INTO ${RAFT_RS_TABLE.APPLIED_STATE}
      (group_id, applied_index, voters, learners, voters_outgoing,
       learners_next, auto_leave, membership_generation_index,
       max_committed_hlc, max_hlc_index)
    VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, 0), ?, ?)
    ON CONFLICT(group_id) DO UPDATE SET
      applied_index = excluded.applied_index,
      voters = excluded.voters,
      learners = excluded.learners,
      voters_outgoing = excluded.voters_outgoing,
      learners_next = excluded.learners_next,
      auto_leave = excluded.auto_leave,
      membership_generation_index = COALESCE(?, membership_generation_index),
      max_committed_hlc = excluded.max_committed_hlc,
      max_hlc_index = excluded.max_hlc_index
  `,
  SELECT_APPLIED_MAX_HLC: `
    SELECT applied_index, max_committed_hlc, max_hlc_index
    FROM ${RAFT_RS_TABLE.APPLIED_STATE}
    WHERE group_id = ?
  `,
  UPDATE_APPLIED_MAX_HLC: `
    UPDATE ${RAFT_RS_TABLE.APPLIED_STATE}
    SET max_committed_hlc = ?, max_hlc_index = ?
    WHERE group_id = ?
  `,
  SELECT_APPLIED_STATE: `
    SELECT applied_index, voters, learners, voters_outgoing, learners_next,
           auto_leave, bootstrap_index, admission_index,
           membership_generation_index
    FROM ${RAFT_RS_TABLE.APPLIED_STATE}
    WHERE group_id = ?
  `,
  // The participation gate's durable inputs (committed-read amendment 1,
  // section 3.3), written with the index-0 applied state of a created group:
  // the committed index its bootstrap configuration was read at (0 for a
  // genesis) and the index of the applied entry that admitted this replica
  // as a voter (null until one is applied). The per-entry upsert above never
  // names them, so every later applied state keeps them.
  UPSERT_BOOTSTRAP_APPLIED_STATE: `
    INSERT INTO ${RAFT_RS_TABLE.APPLIED_STATE}
      (group_id, applied_index, voters, learners, voters_outgoing,
       learners_next, auto_leave, bootstrap_index, admission_index,
       membership_generation_index)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(group_id) DO UPDATE SET
      applied_index = excluded.applied_index,
      voters = excluded.voters,
      learners = excluded.learners,
      voters_outgoing = excluded.voters_outgoing,
      learners_next = excluded.learners_next,
      auto_leave = excluded.auto_leave,
      bootstrap_index = excluded.bootstrap_index,
      admission_index = excluded.admission_index,
      membership_generation_index = excluded.membership_generation_index
  `,
  // The applied-state table's columns, asked of the schema: a record written
  // before the participation gate lacks the gate's columns.
  SELECT_APPLIED_STATE_COLUMNS:
    `SELECT name FROM pragma_table_info('${RAFT_RS_TABLE.APPLIED_STATE}')`,
  SELECT_SNAPSHOT_COLUMNS:
    `SELECT name FROM pragma_table_info('${RAFT_RS_TABLE.SNAPSHOT}')`,
  ADD_APPLIED_MEMBERSHIP_GENERATION: `
    ALTER TABLE ${RAFT_RS_TABLE.APPLIED_STATE}
    ADD COLUMN membership_generation_index INTEGER NOT NULL DEFAULT 0
  `,
  ADD_SNAPSHOT_MEMBERSHIP_GENERATION: `
    ALTER TABLE ${RAFT_RS_TABLE.SNAPSHOT}
    ADD COLUMN membership_generation_index INTEGER
  `,
  ADD_APPLIED_MAX_COMMITTED_HLC: `
    ALTER TABLE ${RAFT_RS_TABLE.APPLIED_STATE}
    ADD COLUMN max_committed_hlc TEXT
  `,
  ADD_APPLIED_MAX_HLC_INDEX: `
    ALTER TABLE ${RAFT_RS_TABLE.APPLIED_STATE}
    ADD COLUMN max_hlc_index INTEGER NOT NULL DEFAULT 0
  `,
  UPDATE_ADMISSION_INDEX: `
    UPDATE ${RAFT_RS_TABLE.APPLIED_STATE}
    SET admission_index = ?
    WHERE group_id = ?
  `,
  UPSERT_SNAPSHOT: `
    INSERT INTO ${RAFT_RS_TABLE.SNAPSHOT}
      (group_id, snapshot_index, snapshot_term, data, voters, learners,
       voters_outgoing, learners_next, auto_leave,
       membership_generation_index)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(group_id) DO UPDATE SET
      snapshot_index = excluded.snapshot_index,
      snapshot_term = excluded.snapshot_term,
      data = excluded.data,
      voters = excluded.voters,
      learners = excluded.learners,
      voters_outgoing = excluded.voters_outgoing,
      learners_next = excluded.learners_next,
      auto_leave = excluded.auto_leave,
      membership_generation_index = excluded.membership_generation_index
  `,
  SELECT_SNAPSHOT: `
    SELECT snapshot_index, snapshot_term, data, voters, learners,
           voters_outgoing, learners_next, auto_leave,
           membership_generation_index
    FROM ${RAFT_RS_TABLE.SNAPSHOT}
    WHERE group_id = ?
  `,
});

// The ConfState fields, in the shape the binding serialises them.
const RAFT_RS_CONF_STATE_FIELD = Object.freeze({
  VOTERS: 'voters',
  LEARNERS: 'learners',
  VOTERS_OUTGOING: 'votersOutgoing',
  LEARNERS_NEXT: 'learnersNext',
  AUTO_LEAVE: 'autoLeave',
});

const RAFT_RS_CONF_STATE_MEMBER_FIELDS = Object.freeze([
  RAFT_RS_CONF_STATE_FIELD.VOTERS,
  RAFT_RS_CONF_STATE_FIELD.LEARNERS,
  RAFT_RS_CONF_STATE_FIELD.VOTERS_OUTGOING,
  RAFT_RS_CONF_STATE_FIELD.LEARNERS_NEXT,
]);

// Whether the store may write now. The record shares its connection with
// the replica's user sessions, which hold `BEGIN` across round trips; a write
// made while such a transaction is open would become part of it (better-sqlite3
// nests a savepoint) and the session's ROLLBACK would erase it. The store
// writes only when the connection is in autocommit or inside a transaction the
// store itself opened.
const RAFT_RS_PERSISTENCE_ADMISSION = Object.freeze({
  ADMITTED: 'admitted',
  USER_TRANSACTION_OPEN: 'user-transaction-open',
});

// How durably one store transaction commits (owner decision O4, 2026-10-05,
// "option 2"). The replica database runs journal_mode WAL with synchronous
// NORMAL: a NORMAL commit survives a process crash but not a power loss or
// an OS crash, because SQLite does not sync the WAL on commit. What raft-rs
// requires on disk before the Ready's messages leave (`Ready::must_sync`:
// a changed term or vote, appended entries, a snapshot) commits SYNCED: the
// connection is raised to synchronous FULL for that one transaction, so
// SQLite fsyncs the WAL as part of COMMIT, and set back afterwards. Every
// other transaction keeps the connection's own setting.
const RAFT_RS_COMMIT_DURABILITY = Object.freeze({
  SYNCED: 'synced',
  CONNECTION_DEFAULT: 'connection-default',
});
// SQLite's own levels and pragma text for the durable commit. A level is a
// number SQLite returned (0 OFF, 1 NORMAL, 2 FULL, 3 EXTRA); FULL and above
// sync the WAL on every commit in WAL mode.
const RAFT_RS_SYNCHRONOUS_PRAGMA = Object.freeze({
  READ: 'synchronous',
  FULL_LEVEL: 2,
  SET_FULL: 'synchronous = FULL',
  setLevel: (level) => `synchronous = ${Number(level)}`,
});

// Whether a durable record's schema carries the participation gate.
const RAFT_RS_RECORD_COMPATIBILITY = Object.freeze({
  COMPATIBLE: 'compatible',
  PRE_GATE: 'pre-gate',
  // No applied-state table at all: a lost table, which the record read
  // itself reports (an unreadable record), not a pre-gate schema.
  TABLE_MISSING: 'table-missing',
});
const RAFT_RS_PARTICIPATION_GATE_COLUMNS = Object.freeze([
  'bootstrap_index', 'admission_index']);
const RAFT_RS_MEMBERSHIP_GENERATION_COLUMN = 'membership_generation_index';
const RAFT_RS_MAX_HLC_COLUMNS = Object.freeze({
  MAX_COMMITTED_HLC: 'max_committed_hlc',
  MAX_HLC_INDEX: 'max_hlc_index',
});

const RAFT_RS_STORE_ERROR_CODE = Object.freeze({
  USER_TRANSACTION_OPEN: 'RAFT_RS_STORE_USER_TRANSACTION_OPEN',
  DURABLE_COMMIT_INSIDE_TRANSACTION:
    'RAFT_RS_STORE_DURABLE_COMMIT_INSIDE_TRANSACTION',
  RETAINED_HISTORY_INVALID: 'RAFT_RS_RETAINED_HISTORY_INVALID',
  RETAINED_HISTORY_UNAVAILABLE: 'RAFT_RS_RETAINED_HISTORY_UNAVAILABLE',
});

// Observation, never application or opening permission. Snapshot coverage
// requires the checkpoint/application owner to supply the missing prefix.
const RAFT_RS_RETAINED_HISTORY_COVERAGE = Object.freeze({
  COMPLETE: 'complete',
  SNAPSHOT_PREFIX: 'snapshot-prefix',
});
const RAFT_RS_RETAINED_ENTRY_PHASE = Object.freeze({
  APPLIED: 'applied',
  COMMITTED_PENDING: 'committed-pending',
  LOCAL_UNCOMMITTED: 'local-uncommitted',
});
const RAFT_RS_RETAINED_ENTRY_KIND = Object.freeze({
  NOOP: 'noop',
  COMMAND: 'command',
  CONFIGURATION: 'configuration',
});
const RAFT_RS_RETAINED_HISTORY_REASON = Object.freeze({
  OBSERVATION: 'retained native record could not be read',
  APPLIED_ROW: 'retained native record has no required applied row',
  INTEGER: 'retained native record has an invalid exact integer',
  CONFIGURATION: 'retained native record has an invalid configuration',
  FRONTIER: 'retained native frontiers contradict each other',
  TERM: 'retained native terms contradict each other',
  GAP: 'retained native suffix has a gap',
  ENTRY_TYPE: 'retained native record has an unknown entry type',
  PAYLOAD: 'retained native record has invalid payload bytes',
});

const RAFT_RS_ZERO_INDEX = '0';
const RAFT_RS_BOOLEAN_COLUMN = Object.freeze({TRUE: 1, FALSE: 0});

const RAFT_RS_STORE_ERROR_MSG = Object.freeze({
  notAnIndex: (value) =>
    'a raft-rs 64-bit value must be a decimal string, got ' +
    `${JSON.stringify(value)}`,
  noRecord: (groupId) =>
    `no durable raft-rs record for group ${JSON.stringify(groupId)}`,
  USER_TRANSACTION_OPEN:
    'the rs-raft store refuses to write while its connection is inside a ' +
    'transaction the store did not open',
  DURABLE_COMMIT_INSIDE_TRANSACTION:
    'a durable rs-raft commit must be its own transaction: SQLite cannot ' +
    'raise the synchronous level inside an open one, and an enclosing ' +
    'commit would not be synced',
});

export {
  RAFT_RS_BOOLEAN_COLUMN,
  RAFT_RS_COMMIT_DURABILITY,
  RAFT_RS_CONF_STATE_FIELD,
  RAFT_RS_CONF_STATE_MEMBER_FIELDS,
  RAFT_RS_MAX_HLC_COLUMNS,
  RAFT_RS_MEMBERSHIP_GENERATION_COLUMN,
  RAFT_RS_PARTICIPATION_GATE_COLUMNS,
  RAFT_RS_PERSISTENCE_ADMISSION,
  RAFT_RS_RECORD_COMPATIBILITY,
  RAFT_RS_RECORD_TABLES,
  RAFT_RS_RETAINED_ENTRY_KIND,
  RAFT_RS_RETAINED_ENTRY_PHASE,
  RAFT_RS_RETAINED_HISTORY_COVERAGE,
  RAFT_RS_RETAINED_HISTORY_REASON,
  RAFT_RS_SCHEMA_SQL,
  RAFT_RS_SQL,
  RAFT_RS_STORE_ERROR_CODE,
  RAFT_RS_STORE_ERROR_MSG,
  RAFT_RS_SYNCHRONOUS_PRAGMA,
  RAFT_RS_TABLE,
  RAFT_RS_ZERO_INDEX,
};
