import {assertMirrorReplayCoverageIn} from '../partition/partition-mirror-effect-retention.js';
import {assertAppliedMirrorEffect, decodeMirrorCustodyRow, decodeMirrorReplayRecord} from '../partition/partition-mirror-custody-codec.js';
import {
  RETAINED_STORE_ERROR, assertRetainedStoreDefinitionIn, detectCommittedStatementOutcomeFormat,
} from '../partition/partition-retained-store-observation.js';
import {MIRROR_RETENTION_BARRIER_ENTRY_KEY, MIRROR_RETENTION_CUSTODY_COMMAND_ERROR,
  PARTITION_COMMITTED_STATEMENT_FORMAT,
  PARTITION_COMMITTED_STATEMENT_OUTCOME_SQL, PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL} from
  '../partition/partition-committed-statement-outcome-constants.js';
// Application and durable partition table policy for raft-rs replica-image
// checkpoints (SN1 / F5). Separates partition state-machine payloads (which
// preserve user tables and canonical partition metadata tables while scrubbing
// replica-local `_raft_*` tables) from message-group fresh-learner payloads
// (which carry only `raft_rs_peer_identity`), and enforces the
// `PREPARED_TRANSACTIONS_PENDING` gate and HLC non-regression across compaction.

import {
  PARTITIONS_SCHEMA_UNSUPPORTED, SYSTEM_TABLE_NAME,
} from '../bootstrap/system-table-schema-shared-constants.js';
import {partitionDescriptorsAreCurrentIn} from '../partition/partition-service-table-bootstrap.js';
import {ENTITY_TYPE} from '../constants/addresses.js';
import {HLCTimestamp} from '../hlc/hlc-timestamp.js';
import {RaftRsDurableStore} from './raft-rs-durable-store.js';

const NO_COMMITTED_HLC = '0';
const RAFT_RS_PEER_TABLE = 'raft_rs_peer_identity';
const RAFT_INTERNAL_TABLE_PREFIX = '_raft_';
const PARTICIPANT_TRANSACTIONS_TABLE = '_participant_transactions';
const PREPARED_PARTICIPANT_STATE = 'PREPARED';
const IDENTIFIER_QUOTE = '"';
const IDENTIFIER_ESCAPED_QUOTE = '""';
const SQLITE_DELETE_JOURNAL_MODE = 'journal_mode = DELETE';
const VACUUM_SQL = 'VACUUM';
const SELECT_TABLE_PRESENT_SQL =
  'SELECT 1 FROM sqlite_master WHERE type = \'table\' AND name = ?';
const SELECT_PREPARED_PARTICIPANT_SQL =
  `SELECT 1 FROM ${PARTICIPANT_TRANSACTIONS_TABLE} ` +
  'WHERE state = ? LIMIT 1';
const SELECT_RAFT_LOCAL_TABLES_SQL =
  'SELECT name FROM sqlite_master WHERE type = \'table\' AND name LIKE \'_raft_%\'';
const SELECT_USER_TABLES_SQL =
  'SELECT name FROM sqlite_master WHERE type = \'table\'';
// The retained replay rows above the mirror retention barrier row, each with
// its committed statement outcome (NULL outcome columns when it has none).
const SELECT_PINNED_REPLAY_ROWS_SQL =
  'SELECT e.entry_key, e.log_index, e.mutation_kind, e.typed_effects_json, ' +
  'o.outcome, o.log_index AS outcome_index, o.changes, o.mirror_effect_required ' +
  `FROM ${PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.TABLE} e ` +
  `LEFT JOIN ${PARTITION_COMMITTED_STATEMENT_OUTCOME_SQL.TABLE} o ON o.entry_key = e.entry_key ` +
  'WHERE e.entry_key != ? ORDER BY e.log_index';
const INVALID_PINNED_REPLAY_ROWS_MSG = 'Invalid pinned mirror replay rows';
const MALFORMED_PINNED_REPLAY_PAYLOAD_MSG = 'Pinned mirror replay payload is malformed';
// The effects table's stored definition differs from its owner's DDL.
const EFFECTS_DEFINITION_REFUSALS = Object.freeze(new Set([
  RETAINED_STORE_ERROR.SCHEMA_UNAVAILABLE, RETAINED_STORE_ERROR.SCHEMA_CONTRARY,
]));
// The SQLite result codes a payload's own bytes raise on a read: a corrupt
// page, or a file that is no database (primary codes and their extensions).
const PAYLOAD_CORRUPTION_SQLITE_CODES = Object.freeze(['SQLITE_CORRUPT', 'SQLITE_NOTADB']);
const SQLITE_CODE_EXTENSION_SEPARATOR = '_';

function quotedIdentifier(identifier) {
  return `${IDENTIFIER_QUOTE}${identifier.replaceAll(
    IDENTIFIER_QUOTE, IDENTIFIER_ESCAPED_QUOTE)}${IDENTIFIER_QUOTE}`;
}

/**
 * Whether the database currently holds any undecided PREPARED participant
 * transaction row. A partition checkpoint must never seal an image with
 * in-flight two-phase commit state.
 * @param {Object} db - Open better-sqlite3 database.
 * @return {boolean} True when at least one PREPARED participant row exists.
 */
function hasPendingPreparedParticipantTransactions(db) {
  const tablePresent = db.prepare(SELECT_TABLE_PRESENT_SQL)
    .get(PARTICIPANT_TRANSACTIONS_TABLE);
  if (!tablePresent) {
    return false;
  }
  const row = db.prepare(SELECT_PREPARED_PARTICIPANT_SQL)
    .get(PREPARED_PARTICIPANT_STATE);
  return Boolean(row);
}

/**
 * Compute the maximum committed HLC timestamp across all applied proposal
 * entries in `_raft_rs_log` and any prior compacted witness in
 * `_raft_rs_snapshot`, so a checkpoint created after log compaction or
 * snapshot installation never regresses the sealed HLC clock.
 * @param {Object} copyDb - Open better-sqlite3 checkpoint copy.
 * @param {string} groupId - Raft group identifier.
 * @return {string} Maximum HLC timestamp string, or `'0'` when none exists.
 */
function computeRaftRsMaxCommittedHlc(copyDb, groupId) {
  let max = null;
  const entries = RaftRsDurableStore.readCommittedEntriesIn(copyDb, groupId);
  for (const entry of entries) {
    const rawTimestamp = entry.command?.timestamp;
    const parsed = typeof rawTimestamp === 'string' ?
      HLCTimestamp.tryFromString(rawTimestamp) :
      null;
    if (parsed && (max === null || parsed.compare(max) > 0)) {
      max = parsed;
    }
  }
  const compacted = RaftRsDurableStore.readCompactedMaxHlcIn(copyDb, groupId);
  const parsedCompacted = typeof compacted === 'string' ?
    HLCTimestamp.tryFromString(compacted) :
    null;
  if (parsedCompacted &&
      (max === null || parsedCompacted.compare(max) > 0)) {
    max = parsedCompacted;
  }
  return max === null ? NO_COMMITTED_HLC : max.toString();
}

// A payload whose pinned replay cannot be read for a reason in its own bytes:
// the mirror codec's BYTES code, as every other malformed retained record has.
function malformedPinnedReplayPayload(cause) {
  return Object.assign(new TypeError(MALFORMED_PINNED_REPLAY_PAYLOAD_MSG, {cause}),
    {code: MIRROR_RETENTION_CUSTODY_COMMAND_ERROR.BYTES});
}

function isPayloadCorruption(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  return PAYLOAD_CORRUPTION_SQLITE_CODES.some((primary) => code === primary ||
    code.startsWith(primary + SQLITE_CODE_EXTENSION_SEPARATOR));
}

// The pinned replay reads only tables a well-formed payload holds: the effects
// table exactly as its owner defines it (columns, collations, its one index,
// no trigger, no virtual table: compared before any statement compiles it),
// and a committed outcome table to check every replayed row against. Whether
// that table's format is current is the payload validator's to judge (it
// refuses an unsupported one before this runs); a local copy being scrubbed
// reaches the creator's own validation and its typed IMAGE_REJECTED.
function assertPinnedReplayTables(db) {
  try {
    assertRetainedStoreDefinitionIn(db, {
      table: PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.TABLE,
      create: PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.CREATE_TABLE,
      indexes: [PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.CREATE_LOG_INDEX_IDX],
    });
  } catch (error) {
    if (EFFECTS_DEFINITION_REFUSALS.has(error?.code)) throw malformedPinnedReplayPayload(error);
    throw error;
  }
  if (detectCommittedStatementOutcomeFormat(db).outcome ===
      PARTITION_COMMITTED_STATEMENT_FORMAT.ABSENT) {
    throw malformedPinnedReplayPayload(null);
  }
}

// Whether the pinned replay rows are complete and applied (false: no pin). Every
// failure the payload's own bytes cause carries the BYTES code; any other
// failure (a closed database, an I/O error) propagates.
function validatePinnedReplayRows(db) {
  try {
    assertPinnedReplayTables(db);
    return readPinnedReplayRows(db);
  } catch (error) {
    if (isPayloadCorruption(error)) throw malformedPinnedReplayPayload(error);
    throw error;
  }
}

function readPinnedReplayRows(db) {
  const pin = db.prepare(PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.SELECT_BY_ENTRY_KEY)
    .get(MIRROR_RETENTION_BARRIER_ENTRY_KEY);
  if (!pin) return false;
  const custody = decodeMirrorCustodyRow(pin);
  assertMirrorReplayCoverageIn(db, custody.barrierIndex);
  const rows = db.prepare(SELECT_PINNED_REPLAY_ROWS_SQL);
  let previousIndex = custody.barrierIndex;
  for (const row of rows.iterate(MIRROR_RETENTION_BARRIER_ENTRY_KEY)) {
    const {command, typedEffects} = decodeMirrorReplayRecord(row);
    assertAppliedMirrorEffect(command, row.log_index, previousIndex, typedEffects.rows.length, {
      mutationKind: row.mutation_kind,
      outcome: row.outcome,
      logIndex: row.outcome_index,
      changes: row.changes,
      mirrorEffectRequired: row.mirror_effect_required,
    });
    previousIndex = row.log_index;
  }
  return true;
}

function scrubStatementOutcomeEffectsTable(copyDb, entityKind) {
  if (!copyDb.prepare(SELECT_TABLE_PRESENT_SQL)
    .get(PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.TABLE)) return;
  if (entityKind === ENTITY_TYPE.PARTITION && copyDb.prepare(
    PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.SELECT_BY_ENTRY_KEY,
  ).get(MIRROR_RETENTION_BARRIER_ENTRY_KEY)) {
    if (!validatePinnedReplayRows(copyDb)) throw new Error(INVALID_PINNED_REPLAY_ROWS_MSG);
    return;
  }
  copyDb.exec(`DROP TABLE ${quotedIdentifier(PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.TABLE)}`);
}

function hasValidPayloadStatementOutcomeEffectsTable(payloadDb, tables) {
  if (!tables.includes(PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.TABLE)) return true;
  try {
    return validatePinnedReplayRows(payloadDb);
  } catch (error) {
    // Only the BYTES code is evidence that the payload is malformed.
    if (error?.code === MIRROR_RETENTION_CUSTODY_COMMAND_ERROR.BYTES) return false;
    throw error;
  }
}

/**
 * Scrub replica-local consensus tables from a backup copy before sealing a
 * `raft_rs_replica_image` payload. Partition checkpoints keep committed user
 * tables and canonical partition metadata tables (`_transaction_outcomes`,
 * `_partition_statement_outcomes`, `_participant_transactions`,
 * `_partition_write_generation`, `_cdc_obligations`,
 * `_cdc_obligation_progress`, `sqlite_sequence`, `raft_rs_peer_identity`) while
 * dropping all `_raft_*` tables; message-group checkpoints additionally drop
 * all non-`sqlite_` tables except `raft_rs_peer_identity`.
 * @param {Object} copyDb - Open better-sqlite3 checkpoint copy.
 * @param {string} [entityKind] - Descriptor entity kind.
 */
function scrubRaftRsCheckpointPayload(copyDb, entityKind, entityId) {
  if (entityKind === ENTITY_TYPE.PARTITION && entityId === SYSTEM_TABLE_NAME.PARTITIONS &&
      (!partitionDescriptorsAreCurrentIn(copyDb) ||
      detectCommittedStatementOutcomeFormat(copyDb).outcome !==
        PARTITION_COMMITTED_STATEMENT_FORMAT.CURRENT)) {
    throw Object.assign(new Error(PARTITIONS_SCHEMA_UNSUPPORTED),
      {code: PARTITIONS_SCHEMA_UNSUPPORTED});
  }
  const raftTables = copyDb.prepare(SELECT_RAFT_LOCAL_TABLES_SQL)
    .all()
    .map(({name}) => name);
  for (const table of raftTables) {
    copyDb.exec(`DROP TABLE IF EXISTS ${quotedIdentifier(table)}`);
  }
  scrubStatementOutcomeEffectsTable(copyDb, entityKind);
  if (entityKind !== ENTITY_TYPE.PARTITION) {
    const tables = copyDb.prepare(SELECT_USER_TABLES_SQL)
      .all()
      .map(({name}) => name)
      .filter((name) => !name.startsWith('sqlite_'));
    for (const table of tables) {
      if (table !== RAFT_RS_PEER_TABLE) {
        copyDb.exec(`DROP TABLE IF EXISTS ${quotedIdentifier(table)}`);
      }
    }
  }
  copyDb.pragma(SQLITE_DELETE_JOURNAL_MODE);
  copyDb.exec(VACUUM_SQL);
}

/**
 * Validate the table set and participant transaction invariants of a sealed
 * `raft_rs_replica_image` payload against its descriptor.
 * @param {Object} payloadDb - Readonly better-sqlite3 payload database.
 * @param {Object} descriptor - Validated checkpoint descriptor.
 * @return {boolean} True when the payload tables satisfy the entity contract.
 */
function validateRaftRsPayloadTables(payloadDb, descriptor) {
  const tables = payloadDb.prepare(SELECT_USER_TABLES_SQL)
    .all()
    .map(({name}) => name)
    .filter((name) => !name.startsWith('sqlite_'));
  if (descriptor.entity?.kind === ENTITY_TYPE.PARTITION) {
    const outcomeFormat = detectCommittedStatementOutcomeFormat(payloadDb).outcome;
    if (descriptor.entity.id === SYSTEM_TABLE_NAME.PARTITIONS &&
        (!partitionDescriptorsAreCurrentIn(payloadDb) ||
        outcomeFormat !== PARTITION_COMMITTED_STATEMENT_FORMAT.CURRENT)) {
      return false;
    }
    if (!tables.includes(RAFT_RS_PEER_TABLE) ||
        outcomeFormat === PARTITION_COMMITTED_STATEMENT_FORMAT.UNSUPPORTED) {
      return false;
    }
    if (tables.some((name) => name.startsWith(RAFT_INTERNAL_TABLE_PREFIX)) ||
        !hasValidPayloadStatementOutcomeEffectsTable(payloadDb, tables)) {
      return false;
    }
    if (hasPendingPreparedParticipantTransactions(payloadDb)) {
      return false;
    }
    return true;
  }
  return tables.length === 1 && tables[0] === RAFT_RS_PEER_TABLE;
}

export {
  computeRaftRsMaxCommittedHlc,
  hasPendingPreparedParticipantTransactions,
  scrubRaftRsCheckpointPayload,
  validateRaftRsPayloadTables,
};
