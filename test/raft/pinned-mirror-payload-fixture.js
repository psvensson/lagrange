// A partition database holding one pinned, applied mirror effect, and the
// hostile producer's rewrite of a stored table definition: shared by the
// payload validation witnesses, the checkpoint creator's and the transfer
// receiver's.
import {
  MIRROR_CUSTODY_FORMAT,
  MIRROR_RETENTION_BARRIER_ENTRY_KEY, MIRROR_RETENTION_BARRIER_KIND,
  PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL,
} from '../../src/partition/partition-committed-statement-outcome-constants.js';
import {
  committedStatementEntryKey, createCommittedStatementOutcomeTable,
  recordCommittedStatementOutcome,
} from '../../src/partition/partition-committed-statement-outcome.js';
import {
  PARTITION_COMMITTED_COMMAND_OUTCOME, PARTITION_SERVICE_OPERATION,
} from '../../src/partition/partition-service-constants.js';
import {encodeTypedRowSet} from '../../src/query/sql-value-codec.js';

const PINNED_EFFECTS_TABLE = '_partition_statement_outcome_effects';

// Record one applied DELETE with its typed effects, and the retention barrier
// row that pins them for a mirror replay.
function seedPinnedMirrorEffect(db) {
  const service = {db, tableName: 'orders'};
  const command = {entryId: 'delete-order', type: PARTITION_SERVICE_OPERATION.QUERY,
    sql: 'DELETE FROM orders WHERE id = ?', params: [1]};
  createCommittedStatementOutcomeTable(db);
  db.exec('CREATE TABLE orders (id INTEGER PRIMARY KEY); INSERT INTO orders VALUES (1)');
  db.exec(PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.CREATE_TABLE);
  db.exec(PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.CREATE_LOG_INDEX_IDX);
  db.prepare(`INSERT INTO ${PINNED_EFFECTS_TABLE} VALUES (?, 0, ?, ?)`).run(
    MIRROR_RETENTION_BARRIER_ENTRY_KEY, MIRROR_RETENTION_BARRIER_KIND,
    JSON.stringify({format: MIRROR_CUSTODY_FORMAT, family: 'split', barrierIndex: 1,
      workflowId: 'w', workflowAttempt: 1, workflowFenceToken: 1, targetPartitionVersion: 2}));
  const removed = db.prepare(command.sql + ' RETURNING id').raw().all(...command.params);
  recordCommittedStatementOutcome(service, {
    command, entryKey: committedStatementEntryKey(command), index: 2, term: 1,
    outcome: PARTITION_COMMITTED_COMMAND_OUTCOME.APPLIED,
    result: {changes: removed.length, lastInsertRowid: null,
      mutationKind: PARTITION_SERVICE_OPERATION.DELETE,
      typedEffects: encodeTypedRowSet(['id'], removed)},
  });
}

// Rewrite one table's stored definition in place (a hostile producer's image).
function rewriteStoredDefinition(db, table, definition, {dropIndexes = false} = {}) {
  db.unsafeMode(true);
  db.pragma('writable_schema = ON');
  db.prepare('UPDATE sqlite_master SET sql = ? WHERE name = ?').run(definition, table);
  if (dropIndexes) {
    db.prepare('DELETE FROM sqlite_master WHERE type = \'index\' AND tbl_name = ?').run(table);
  }
  db.pragma('writable_schema = OFF');
  db.unsafeMode(false);
}

// The hostile effects-table definitions the witnesses use: its key column
// naming a collation this host lacks, and the table declared as a virtual
// table of an unknown module.
function unknownCollationEffectsDefinition(stored) {
  return stored.replace(/entry_key TEXT/u, 'entry_key TEXT COLLATE unknown_collation');
}

function unknownModuleEffectsDefinition() {
  return `CREATE VIRTUAL TABLE ${PINNED_EFFECTS_TABLE} ` +
    'USING unknown_module(entry_key, log_index, mutation_kind, typed_effects_json)';
}

function storedDefinition(db, table) {
  return db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(table).sql;
}

export {
  PINNED_EFFECTS_TABLE,
  rewriteStoredDefinition,
  seedPinnedMirrorEffect,
  storedDefinition,
  unknownCollationEffectsDefinition,
  unknownModuleEffectsDefinition,
};
