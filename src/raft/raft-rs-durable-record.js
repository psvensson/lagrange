// Pure row-mapping and durable-record reading helpers shared by
// `RaftRsDurableStore`. Keeps read-only row deserialization and snapshot
// membership-generation validation separate from transaction/durability state.

import {sqliteConnectionState} from '../storage/sqlite-connection-state.js';
import {
  RAFT_RS_BOOLEAN_COLUMN,
  RAFT_RS_CONF_STATE_FIELD,
  RAFT_RS_CONF_STATE_MEMBER_FIELDS,
  RAFT_RS_RETAINED_HISTORY_REASON,
  RAFT_RS_SQL,
  RAFT_RS_STORE_ERROR_CODE,
  RAFT_RS_TABLE,
  RAFT_RS_ZERO_INDEX,
} from './raft-rs-durable-store-constants.js';
import {raftRsConfStateKey} from './raft-rs-conf-state-key.js';
import {
  fromExactInteger,
  nullableExactInteger,
  toExactInteger,
} from './raft-rs-record-integer.js';
import {
  retainedHistoryError,
  retainedHistoryOf,
  validateRetainedRows,
} from './raft-rs-retained-history.js';

const MAX_SAFE_RAFT_POSITION = BigInt(Number.MAX_SAFE_INTEGER);
const SNAPSHOT_MEMBERSHIP_GENERATION_BOUNDARY_ERROR =
  'raft-rs snapshot membership generation exceeds or contradicts its applied boundary';

function emptyConfState() {
  return {
    [RAFT_RS_CONF_STATE_FIELD.VOTERS]: [],
    [RAFT_RS_CONF_STATE_FIELD.LEARNERS]: [],
    [RAFT_RS_CONF_STATE_FIELD.VOTERS_OUTGOING]: [],
    [RAFT_RS_CONF_STATE_FIELD.LEARNERS_NEXT]: [],
    [RAFT_RS_CONF_STATE_FIELD.AUTO_LEAVE]: false,
  };
}

function confStateColumns(confState) {
  const members = RAFT_RS_CONF_STATE_MEMBER_FIELDS.map((field) =>
    JSON.stringify(confState?.[field] || []));
  const autoLeave = confState?.[RAFT_RS_CONF_STATE_FIELD.AUTO_LEAVE] === true ?
    RAFT_RS_BOOLEAN_COLUMN.TRUE :
    RAFT_RS_BOOLEAN_COLUMN.FALSE;
  return [...members, autoLeave];
}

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

function exactSnapshotMembershipGeneration({
  generation, snapshotIndex, confState, appliedRow,
}) {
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

function readRecordTable(table, read) {
  try {
    return read();
  } catch (error) {
    throw Object.assign(new Error(String(error?.message || error),
      {cause: error}), {code: error?.code, table});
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
    throw Object.assign(
      new Error(RAFT_RS_RETAINED_HISTORY_REASON.OBSERVATION, {cause}),
      {code: RAFT_RS_STORE_ERROR_CODE.RETAINED_HISTORY_UNAVAILABLE});
  }
  validateRetainedRows(rows);
  try {
    return retainedHistoryOf(durableRecordOf(rows));
  } catch (cause) {
    if (cause.code === RAFT_RS_STORE_ERROR_CODE.RETAINED_HISTORY_INVALID) {
      throw cause;
    }
    throw retainedHistoryError(RAFT_RS_RETAINED_HISTORY_REASON.OBSERVATION, cause);
  }
}

export {
  confStateColumns,
  durableRecordOf,
  emptyConfState,
  exactSnapshotMembershipGeneration,
  readDurableRecordIn,
  readDurableRowsIn,
  readRecordTable,
  readRetainedHistoryIn,
};
