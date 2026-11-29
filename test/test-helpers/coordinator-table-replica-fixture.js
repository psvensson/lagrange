/**
 * Local replicas of the coordinator table `sql_transactions` for recovery
 * discovery witnesses: a database with the table's production schema and
 * indexes, and a replica double in the shape an engine's hosted-replica owner
 * answers (partition id, role, leadership tenure, consensus status, its own
 * connection).
 *
 * Fidelity limit: the production replica is a PartitionService of a
 * replicated system partition; this double is one SQLite database whose role
 * the test sets. A follower double holds what the test copied into it, so a
 * lagging follower is a copy taken earlier.
 */
import Database from 'better-sqlite3';
import {TABLES} from '../../src/constants/index.js';
import {
  generateCreateIndexSQL,
  generateCreateTableSQL,
} from '../../src/bootstrap/system-table-schema-sql.js';
import {getSchemaByTableName} from
  '../../src/bootstrap/system-table-schemas-constants.js';

const COORDINATOR_PARTITION_ID = 'sql_transactions-p1';
const REPLICA_TERM = 3;

/**
 * A database holding the production schema and indexes of sql_transactions.
 * @return {Database} The database.
 */
function coordinatorTableDb() {
  const db = new Database(':memory:');
  const schema = getSchemaByTableName(TABLES.SQL_TRANSACTIONS);
  db.exec(generateCreateTableSQL(schema));
  for (const sql of generateCreateIndexSQL(schema)) db.exec(sql);
  return db;
}

/**
 * Write rows into a coordinator-table database.
 * @param {Database} db - The database.
 * @param {Object[]} rows - sql_transactions rows (one column set).
 */
function insertCoordinatorRows(db, rows) {
  if (rows.length === 0) return;
  const columns = Object.keys(rows[0]);
  const insert = db.prepare(`INSERT OR REPLACE INTO ${TABLES.SQL_TRANSACTIONS} ` +
    `(${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
  db.transaction(() => {
    for (const row of rows) insert.run(...columns.map((column) => row[column]));
  })();
}

/**
 * A follower's copy of the owner's sql_transactions rows as of now.
 * @param {Database} ownerDb - The owner's database.
 * @return {Database} The copy.
 */
function copyCoordinatorRows(ownerDb) {
  const db = coordinatorTableDb();
  insertCoordinatorRows(db,
    ownerDb.prepare(`SELECT * FROM ${TABLES.SQL_TRANSACTIONS}`).all());
  return db;
}

/**
 * One local replica of sql_transactions-p1.
 * @param {Database} db - Its connection.
 * @param {Object} [options] - {leads, termStartApplied, replicaId}.
 * @return {Object} The replica double.
 */
function coordinatorReplicaOf(db, {leads = false, termStartApplied = true,
  replicaId = `${COORDINATOR_PARTITION_ID}-r${leads ? 1 : 2}`} = {}) {
  return {partitionId: COORDINATOR_PARTITION_ID, replicaId, initialized: true,
    isShutdown: false, isLeader: leads,
    leadershipTenure: leads ? Object.freeze({term: REPLICA_TERM}) : null, db,
    raft: {readStatus: () => ({role: leads ? 'leader' : 'follower',
      term: REPLICA_TERM, currentTermApplied: termStartApplied})}};
}

/**
 * The CDC integration service surface an engine resolves its local system
 * table replicas through: the table's partition ids and the hosted replicas.
 * @param {Object[]} replicas - The node's hosted replicas.
 * @return {Object} The surface.
 */
function hostedCoordinatorReplicasOf(replicas) {
  return {
    resolveSystemTablePartitionIds: (tableName) =>
      tableName === TABLES.SQL_TRANSACTIONS ? [COORDINATOR_PARTITION_ID] : [],
    hostedReplicaOwner: {hostedPartitionReplicas: (partitionId) =>
      replicas.filter((replica) => replica.partitionId === partitionId)},
  };
}

export {
  coordinatorReplicaOf,
  coordinatorTableDb,
  copyCoordinatorRows,
  hostedCoordinatorReplicasOf,
  insertCoordinatorRows,
};
