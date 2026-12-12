/**
 * Shared fixture of the TX1 (quest replicated-transaction-decision-and-apply)
 * participant witnesses: the pinned revision-10 wire vocabulary, the canonical
 * committed commands of design-leg-a-v10-2026-10-10.md section 2 (with the
 * execution envelope every replica checks), the staging
 * classifier's refusal cases with the layer that must refuse each (section 3.3), controllable replicas, request
 * builders and measurements. The literals below are the
 * design's pinned values until their owners export them; the implementation
 * replaces them with owner imports without changing a value.
 */
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {RAFT_EVENT} from '../../src/raft/raft-operation-port-constants.js';
import {deepFreeze} from '../../src/raft/raft-operation-port.js';
import {deriveRaftRsPeerId} from '../../src/raft/raft-rs-peer-identity.js';
import {raftRsConfStateKey} from '../../src/raft/raft-rs-conf-state-key.js';
import {COMMITTED_MEMBERSHIP_ANSWER_KIND} from
  '../../src/raft/raft-committed-membership-constants.js';
import {RAFT_OPERATION_PORT_REQUEST} from '../../src/raft/raft-operation-port-request.js';
import {RaftRsDurableStore} from '../../src/raft/raft-rs-durable-store.js';
import {
  PARTITION_SERVICE_MESSAGE_TYPE,
  PARTITION_SERVICE_OPERATION,
  PARTITION_WRITE_LEADERSHIP_REFUSAL,
} from '../../src/partition/partition-service-constants.js';
import {QUERY_OPERATION} from '../../src/query/query-constants.js';
import {TABLES} from '../../src/constants/index.js';
import {
  getSystemCachePrimaryKeyField,
  hasSystemCacheKeyDescriptor,
} from '../../src/cache/system-cache-key-descriptor.js';
import {getSchemaByTableName} from '../../src/bootstrap/system-table-schemas-constants.js';
import {readCommittedStatementOutcome} from
  '../../src/partition/partition-committed-statement-outcome.js';
import {isReleaseDrained, releaseIdentityOf, releaseMemberIds} from
  '../../src/partition/partition-participant-release-contract.js';
import {invalidateParticipantReleaseAdmission, raiseParticipantCutoverPause,
  readParticipantReleaseFacts, resumeParticipantCutoverAdmission} from
  '../../src/partition/partition-participant-transaction-pause.js';
import {enableParticipantTransactionAdmission} from
  '../../src/partition/partition-participant-transaction-request.js';
import {
  PARTICIPANT_CUTOVER_BOUND,
  PARTICIPANT_CUTOVER_OUTCOME,
  PARTICIPANT_RELEASE_ACTION,
  PARTICIPANT_RELEASE_RESULT_FIELD,
  PARTICIPANT_RELEASE_ROUTE_SUFFIX,
  PARTICIPANT_RELEASE_TYPE,
} from
  '../../src/partition/partition-participant-transaction-cutover-constants.js';
import {COMMIT_MODE, PARTICIPANT_COMMIT_OUTCOME} from '../../src/constants/transactions.js';
import {TRANSACTION_CLASSIFIER_LIST_VERSION} from
  '../../src/partition/partition-transaction-determinism-constants.js';
import {
  ControllableConsensusPort,
  createControllablePartitionService,
} from '../partition/partition-service-test-support.js';

const PARTITION_ID = 'tx1-v3';
const REPLICAS = Object.freeze(['tx1-v3-r1', 'tx1-v3-r2', 'tx1-v3-r3']);
const TABLE = 'test_table';
const SESSION = 'tx1-v3-session';
const EPOCH = 7;
const ELSEWHERE = 'tx1-v3-elsewhere';
const INSERT_SQL = 'INSERT INTO test_table (id, value) VALUES (?, ?)';
// The fixture's two-column shape under a table whose committed writes owe a
// durable CDC obligation. The CDC policy owner records obligations only for
// the internally propagated system tables (owner decision D2: a user table
// such as TABLE owes none), so the CDC-lane witnesses host their partition
// under one of them, through the same `extra.tableName` as any other table.
// Known doubles smell: it names a real system table (latency_groups) over the
// fixture's own two-column schema, not that table's schema.
const CDC_TABLE = TABLES.LATENCY_GROUPS;
const CDC_INSERT_SQL =
  `INSERT INTO ${CDC_TABLE} (group_id, representative_node_id) VALUES (?, ?)`;
const CDC_SCHEMA = Object.freeze({
  tableName: CDC_TABLE,
  columns: [
    {name: 'group_id', type: 'TEXT', primaryKey: true},
    {name: 'representative_node_id', type: 'TEXT'},
    {name: 'coordinator_node_id', type: 'TEXT'},
    {name: 'state', type: 'TEXT', notNull: true, defaultValue: '\'ACTIVE\''},
    {name: 'created_at', type: 'INTEGER', notNull: true, defaultValue: 0},
    {name: 'updated_at', type: 'INTEGER', notNull: true, defaultValue: 0},
  ],
});
const ROW = Object.freeze({id: 'row-1', value: 'value-1'});
const ROW_2 = Object.freeze({id: 'row-2', value: 'value-2'});
const OTHER_ROW = Object.freeze({id: 'row-9', value: 'other'});
const SETTLE_TICKS = 25;
// Where every fixture replica's write generation counts from (design 0.0.13):
// the generation origin is the first data entry of a fresh group, after the
// empty entry its first leader appends at index 1 (as on a real rs-raft group,
// partition-rs-raft-restart-fixture.js), so the controllable replicas apply
// it at index 2 too and the PREPAREs this fixture builds carry that origin.
const GENERATION_ORIGIN_INDEX = 2;

const V3 = Object.freeze({
  PREPARE_COMMAND: 'PARTICIPANT_PREPARE',
  DECISION_COMMAND: 'PARTICIPANT_DECISION',
  DECISION: Object.freeze({COMMIT: 'COMMIT', ROLLBACK: 'ROLLBACK'}),
  STATE: Object.freeze({
    ABSENT: 'ABSENT',
    PREPARED: 'PREPARED',
    COMMITTED: 'COMMITTED',
    ROLLED_BACK: 'ROLLED_BACK',
    REFUSED: 'REFUSED',
  }),
  REFUSAL_CAUSE: Object.freeze({
    CONFLICT: 'conflict',
    STATEMENT_FAILED: 'statement_failed',
    DIGEST_INVALID: 'digest_invalid',
    ROWID_CEILING: 'rowid_ceiling',
  }),
  CODE: Object.freeze({
    DECISION_BINDING_REQUIRED: 'participant_transaction_decision_binding_required',
    DECISION_DIGEST_MISMATCH: 'participant_transaction_decision_digest_mismatch',
    PREPARING: 'participant_transaction_preparing',
    NOT_ACTIVE: 'participant_transaction_not_active',
    PREPARE_REFUSED: 'participant_transaction_prepare_refused',
    SESSION_WRITE_NONDETERMINISTIC:
      'participant_transaction_session_write_nondeterministic',
    SESSION_WRITE_PARAM_UNSUPPORTED:
      'participant_transaction_session_write_param_unsupported',
    DETERMINISM_SELF_CHECK_FAILED:
      'participant_transaction_determinism_self_check_failed',
    // The query wire and the committed SQL apply (design v7 section 3.3).
    WRITE_STATEMENT_REFUSED: 'partition_write_statement_refused',
  }),
  // The classifier layer that refused a statement (design v6 section 3.3).
  CLASSIFIER_LAYER: Object.freeze({
    STATEMENT_KIND: 'statement_kind',
    COMPILE: 'compile',
    OPCODE: 'opcode',
    DATABASE: 'database',
    ROOT_PAGE: 'root_page',
    FUNCTION: 'function',
    IMPLICIT_KEY: 'implicit_key',
    ROWID_ALIAS: 'rowid_alias',
    ROW_ORDER: 'row_order',
    ROWID_CEILING: 'rowid_ceiling',
    // R2 on the ordinary path (design v9 3.3): a statement that can allocate a key in a
    // shape that could lower the top key.
    ROWID_ALLOCATION: 'rowid_allocation',
  }),
  // The participant's read surface for envelope diagnostics (design v10 3.3, R9-2): a
  // mismatch is applied as carried and counted, never refused.
  ENVELOPE_DIAGNOSTICS_READER: 'readTransactionEnvelopeDiagnostics',
  // The classifier owner to create (design v6 section 3.3).
  DETERMINISM_MODULE: '../../src/partition/partition-transaction-determinism.js',
  PARTITION_SCOPE: 'partition',
  OPERATION_KEY_PREFIX: 'txop:',
  GENERATION_TABLE: '_partition_write_generation',
  GENERATION_ORIGIN_COMMAND: 'PARTICIPANT_GENERATION_ORIGIN',
});

const settle = () => new Promise((resolve) => setImmediate(resolve));
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

function identityOf(transactionId, overrides = {}) {
  const partitionId = overrides.partitionId ?? PARTITION_ID;
  return {
    sessionId: SESSION,
    transactionId,
    participantId: `${transactionId}:${partitionId}`,
    commitMode: COMMIT_MODE.TWO_PHASE_COMMIT,
    transactionEpoch: EPOCH,
    ...overrides,
  };
}
function identityFields(identity) {
  const {sessionId, transactionId, participantId, commitMode, transactionEpoch} = identity;
  return {sessionId, transactionId, participantId, commitMode, transactionEpoch};
}
// The partition write generation (design v4 section 3.2): one replicated row,
// absent on the sealed head (null there).
function generationOf(partition) {
  try {
    return partition.db.prepare(
      `SELECT generation FROM ${V3.GENERATION_TABLE} WHERE singleton = 1`).get()?.generation ??
      null;
  } catch {
    return null;
  }
}
function validationTextOf(generation, partitionId = PARTITION_ID,
  originIndex = GENERATION_ORIGIN_INDEX, readDeps = {readScope: 'none'}) {
  return JSON.stringify([[V3.PARTITION_SCOPE, partitionId,
    sha256(`generation:${generation === null ? 'none' : generation}`), originIndex, readDeps]]);
}
// The log index the replica's write generation counts from (null when no
// origin has applied there, or the table is absent).
function originOf(partition) {
  try {
    return partition.db.prepare(
      `SELECT origin_index FROM ${V3.GENERATION_TABLE} WHERE singleton = 1`).get()
      ?.origin_index ?? null;
  } catch {
    return null;
  }
}
// The committed generation origin of the fixture partition (design 0.0.13).
function originCommandOf(partitionId = PARTITION_ID) {
  return {type: V3.GENERATION_ORIGIN_COMMAND, entryId: `${partitionId}:generation-origin`,
    partitionId, timestamp: '', proposedBy: ELSEWHERE, proposedAt: 0};
}
// The execution compatibility envelope (design v8 section 3.3): the build every
// replica must run to apply a transaction command; this process's own build.
// The classifier list version is the classifier owner's (tx1-leg-a-1 in the
// design; tx1-leg-a-3 since the owner vetted HaltIfNull and seek/lookup opcodes).
const ENVELOPE = (() => {
  const db = new Database(':memory:');
  try {
    return Object.freeze({
      sqliteVersion: db.prepare('SELECT sqlite_version() AS v').get().v,
      sqliteSourceId: db.prepare('SELECT sqlite_source_id() AS v').get().v,
      compileOptionsDigest: sha256(db.pragma('compile_options', {simple: false})
        .map((row) => row.compile_options).join('\n')),
      classifierListVersion: TRANSACTION_CLASSIFIER_LIST_VERSION,
    });
  } finally {
    db.close();
  }
})();
function operationOf(row, extra = {}) {
  return {entryId: extra.entryId ?? `op-${row.id}`, sql: extra.sql ?? INSERT_SQL,
    params: extra.params ?? [row.id, row.value]};
}
function prepareCommandOf(identity, operations, generation, partitionId = PARTITION_ID,
  originIndex = GENERATION_ORIGIN_INDEX, readDeps = {readScope: 'none'}) {
  const operationsText = JSON.stringify(operations);
  const validationText = validationTextOf(generation, partitionId, originIndex, readDeps);
  return {
    type: V3.PREPARE_COMMAND,
    entryId: `${identity.participantId}:prepare`,
    ...identityFields(identity),
    operationsText,
    validationText,
    preparedDigest: sha256(`${operationsText}\n${validationText}`),
    executionEnvelope: ENVELOPE,
    timestamp: '',
    proposedBy: ELSEWHERE,
    proposedAt: 0,
  };
}
function bindingOf(identity, decision, preparedDigest) {
  const decisionText = JSON.stringify({transactionId: identity.transactionId, decision,
    participants: [[identity.participantId, preparedDigest ?? null]]});
  return {decision, preparedDigest: preparedDigest ?? null, decisionText,
    decisionDigest: sha256(decisionText)};
}
function decisionCommandOf(identity, decision, preparedDigest) {
  const binding = bindingOf(identity, decision, preparedDigest);
  return {
    type: V3.DECISION_COMMAND,
    entryId: `${identity.participantId}:decision:${binding.decisionDigest}`,
    ...identityFields(identity),
    ...binding,
    executionEnvelope: ENVELOPE,
    timestamp: '',
    proposedBy: ELSEWHERE,
    proposedAt: 0,
  };
}
function ordinaryWriteOf(entryId, row, table = TABLE) {
  return {type: PARTITION_SERVICE_OPERATION.INSERT, entryId,
    sql: `INSERT INTO ${table} (id, value) VALUES (?, ?)`,
    params: [row.id, row.value], timestamp: '', proposedBy: ELSEWHERE, proposedAt: 0};
}

function alterCommandOf(entryId, sql) {
  return {type: PARTITION_SERVICE_OPERATION.MIGRATION_ALTER_TABLE, entryId, sql, params: [],
    timestamp: '', proposedBy: ELSEWHERE, proposedAt: 0};
}
const columnsOf = (partition) =>
  partition.db.prepare(`PRAGMA table_info(${TABLE})`).all().map((column) => column.name);
// A temporary table on the leader's own connection (a per-connection channel).
const SCRATCH_TABLE = 'tx1_v3_scratch';
// Session statements the staging classifier refuses, each with its params and
// the layer that must refuse it: the function census (rev 4-5), the channels of
// round-5 R5-1 that compile to no function opcode, and the round-6 unlisted
// shapes (N6-3).
function classifierRefusalCases() {
  const L = V3.CLASSIFIER_LAYER;
  const value = (expression) => `INSERT INTO ${TABLE} (id, value) VALUES (?, ${expression})`;
  const select = (from) => `INSERT INTO ${TABLE} (id, value) SELECT ${from}`;
  const fn = (expression, params) => [value(expression), params, L.FUNCTION];
  return [
    fn('datetime(\'now\')', ['n1']), fn('DATETIME(\'NOW\')', ['n2']), fn('datetime()', ['n3']),
    fn('unixepoch()', ['n4']), fn('strftime(\'%s\')', ['n5']), fn('datetime(?)', ['n6', 'now']),
    fn('datetime(?)', ['n7', 'NOW']), fn('datetime(\'2020-01-01\', ?)', ['n8', 'localtime']),
    fn('random()', ['n9']), fn('hex(randomblob(4))', ['n10']), fn('sqlite_version()', ['n11']),
    [`INSERT INTO ${TABLE} (value) VALUES (?)`, ['k'], L.IMPLICIT_KEY],
    [select('?, page_count FROM pragma_page_count()'), ['c1'], L.OPCODE],
    [select('?, file FROM pragma_database_list'), ['c2'], L.OPCODE],
    [select('?, sum(pgsize) FROM dbstat'), ['c3'], L.OPCODE],
    [select('?, \'x\' FROM _raft_rs_log'), ['c4'], L.ROOT_PAGE],
    [select(`id || ?, value FROM ${SCRATCH_TABLE}`), ['c5'], L.DATABASE],
    ['PRAGMA page_count', [], L.STATEMENT_KIND],
    ['PRAGMA reverse_unordered_selects = 1', [], L.STATEMENT_KIND],
    [select(`?, name FROM pragma_table_info('${TABLE}')`), ['u1'], L.OPCODE],
    [select('? || key, value FROM json_each(\'[1]\')'), ['u2'], L.OPCODE],
    [select('?, name FROM sqlite_master'), ['u3'], L.ROOT_PAGE],
    [select('?, outcome FROM _partition_statement_outcomes'), ['u4'], L.ROOT_PAGE],
    ['VALUES (?, \'v\')', ['u5'], L.STATEMENT_KIND],
  ];
}
// Rowid-alias, order-dependent and ceiling cases of round-6 R6-1 (design v7 3.3).
const ROWID_CEILING = 2n ** 62n;
function rowidRefusalCases() {
  const L = V3.CLASSIFIER_LAYER;
  return [
    [`INSERT INTO ${TABLE} (rowid, id, value) VALUES (9223372036854775807, ?, ?)`, ['top', 'T'],
      L.ROWID_ALIAS],
    [`UPDATE ${TABLE} SET rowid = ? WHERE id = ?`, [7, 'p'], L.ROWID_ALIAS],
    [`INSERT INTO ${TABLE} (id, value) SELECT value, 'x' FROM ${TABLE} WHERE id <> ? LIMIT 1`,
      ['top'], L.ROW_ORDER],
    [`DELETE FROM ${TABLE} WHERE id <> ? LIMIT 1`, ['top'], L.ROW_ORDER],
    [`INSERT INTO ${TABLE} (id, value) SELECT ?, group_concat(id) FROM ${TABLE}`, ['gc'],
      L.ROW_ORDER],
    [`UPDATE ${TABLE} SET value = (SELECT value FROM ${TABLE} WHERE id <> ?) WHERE id = ?`,
      ['top', 'q'], L.ROW_ORDER],
    // revision 8 (round-7 N7-3): quoted, oid, _rowid_ and qualified forms
    [`UPDATE ${TABLE} SET "rowid" = ? WHERE id = ?`, [8, 'p'], L.ROWID_ALIAS],
    [`INSERT INTO ${TABLE} (oid, id, value) VALUES (?, ?, ?)`, [9, 'o', 'O'], L.ROWID_ALIAS],
    [`UPDATE ${TABLE} SET value = ? WHERE _rowid_ = ?`, ['v', 1], L.ROWID_ALIAS],
    [`UPDATE main.${TABLE} SET value = main.${TABLE}.rowid WHERE id = ?`, ['p'],
      L.ROWID_ALIAS],
  ];
}
// An INTEGER PRIMARY KEY partition table (the key is the rowid alias).
const IPK_SCHEMA = Object.freeze({columns: [
  {name: 'id', type: 'INTEGER', primaryKey: true},
  {name: 'value', type: 'TEXT'},
]});
const INT64_MAX = 9223372036854775807n;
// Statements the statement-kind owner refuses before any prepare (round-7 N7-1,
// N7-2, N7-4); each ends with a flag-setting PRAGMA where the lexer could be fooled.
function kindRefusalCases() {
  const flag = 'PRAGMA reverse_unordered_selects = 1';
  return [
    flag,
    `DROP TABLE ${TABLE}`,
    'ATTACH DATABASE \':memory:\' AS tx1_attached',
    `CREATE TRIGGER tx1_trigger AFTER INSERT ON ${TABLE} BEGIN SELECT 1; END`,
    'ANALYZE',
    `;${flag}`,
    `-- c\rINSERT INTO ${TABLE} (id, value) VALUES ('l', 'v')\n${flag}`,
    `-- c\u2028INSERT INTO ${TABLE} (id, value) VALUES ('m', 'v')\n${flag}`,
    'CREATE UNIQUE INDEX tx1_unique ON _participant_transactions(state)',
    'CREATE INDEX tx1_foreign ON _partition_statement_outcomes(outcome)',
  ];
}
// A schema whose table declares an index (an init-time index, round-7 N7-12).
const DECLARED_INDEX = 'tx1_declared_value';
const DECLARED_INDEX_SCHEMA = Object.freeze({tableName: TABLE, columns: [
  {name: 'id', type: 'TEXT', primaryKey: true},
  {name: 'value', type: 'TEXT'},
], indices: [{name: DECLARED_INDEX, columns: ['value']}]});
// The envelope diagnostics a replica recorded: how many applied transaction commands
// carried an envelope other than its own build, and the last such command (null when the
// surface is absent).
function envelopeDiagnosticsOf(partition) {
  const read = partition[V3.ENVELOPE_DIAGNOSTICS_READER];
  if (typeof read !== 'function') {
    return null;
  }
  const facts = read.call(partition);
  const last = facts?.lastMismatch ?? null;
  return {mismatchCount: facts?.mismatchCount ?? null, lastMismatch: last && {
    commandType: last.commandType ?? null,
    carried: last.carried?.classifierListVersion ?? null,
    own: last.own?.classifierListVersion ?? null}};
}
function plantRowid(partition, rowid, id) {
  partition.db.prepare(`INSERT INTO ${TABLE} (rowid, id, value) VALUES (?, ?, ?)`)
    .run(rowid, id, 'planted');
}
const rowidsOf = (partition) => partition.db.prepare(`SELECT rowid AS r FROM ${TABLE} ORDER BY id`)
  .safeIntegers(true).all().map((row) => String(row.r));
// Plant a row at the rowid ceiling directly on a replica's own connection.
function plantRowidCeiling(partition) {
  partition.db.prepare(`INSERT INTO ${TABLE} (rowid, id, value) VALUES (?, ?, ?)`)
    .run(ROWID_CEILING, 'ceiling', 'c');
}
const statementOutcomeOf = (partition, entryId) =>
  pick(readCommittedStatementOutcome(partition, `entry:${entryId}`), ['outcome', 'failureCode']);
const connectionFlag = (partition) =>
  partition.db.pragma('reverse_unordered_selects', {simple: true});
const tableExists = (partition) => partition.db
  .prepare('SELECT COUNT(*) AS count FROM sqlite_master WHERE name = ?').get(TABLE).count;
function committedQueryOf(entryId, sql) {
  return {type: PARTITION_SERVICE_OPERATION.QUERY, entryId, sql, params: [], timestamp: '',
    proposedBy: ELSEWHERE, proposedAt: 0};
}

// A fixture replica: the fixture table unless `extra.tableName` names
// another (a production system table, with `extra.schema`), of the fixture
// partition unless `partitionId` names another.
function fixtureReplicaNodeId(extra) {
  return extra.nodeId ?? 'test-node';
}

function defaultFixtureSchemaOf(tableName) {
  if (tableName === CDC_TABLE) {
    return CDC_SCHEMA;
  }
  if (tableName === TABLES.NODES || tableName === TABLES.PARTITIONS) {
    return getSchemaByTableName(tableName);
  }
  if (hasSystemCacheKeyDescriptor(tableName)) {
    return {
      columns: [
        {name: getSystemCachePrimaryKeyField(tableName), type: 'TEXT', primaryKey: true},
        {name: 'value', type: 'TEXT'},
      ],
    };
  }
  return {
    columns: [
      {name: 'id', type: 'TEXT', primaryKey: true},
      {name: 'value', type: 'TEXT'},
    ],
  };
}

function createReplica(replicaId, extra = {}, partitionId = PARTITION_ID) {
  const replicaIds = extra.replicaIds ?? [...REPLICAS];
  const tableName = extra.tableName ?? TABLE;
  return createControllablePartitionService({
    partitionId,
    tableId: tableName,
    tableName,
    replicaId,
    replicaIds,
    nodeId: fixtureReplicaNodeId(extra),
    peerAddresses: replicaIds.map((id) => `test-node/partition/${id}`),
    // A readable empty topology owner for these isolated participant groups.
    // Unavailable/active topology is supplied explicitly by its witnesses.
    systemTableCache: extra.systemTableCache ?? {
      getAll: () => [], get: () => null, filter: () => [],
    },
    schema: extra.schema ?? defaultFixtureSchemaOf(tableName),
    dbPath: extra.dbPath ?? ':memory:',
    ...(extra.transport ? {transport: extra.transport} : {}),
    ...(extra.timeSource ? {timeSource: extra.timeSource} : {}),
    // The leader's determinism self-check, injectable (design v6 section 3.3).
    ...(extra.determinismSelfCheck ?
      {transactionDeterminismSelfCheck: extra.determinismSelfCheck} : {}),
  }, new ControllableConsensusPort());
}

async function retireFixtureParticipants(replicas, failure, message) {
  try {
    await shutdownAll(...replicas);
  } catch (error) {
    return retainFixtureParticipantFailure(failure, error, message);
  }
  return failure;
}

// Start a replica; unless `extra.generationOrigin` is false, a fresh one
// applies the partition's generation origin first, at GENERATION_ORIGIN_INDEX
// (transaction admission enabled on the partition, design 0.0.13).
async function startReplica(replicaId, extra, partitionId = PARTITION_ID) {
  const replica = createReplica(replicaId, extra, partitionId);
  try {
    await replica.initialize();
    const persistedApplied = durableAppliedIndex(replica);
    if (persistedApplied > replica.controllablePort.committedIndex) {
      replica.controllablePort.committedIndex = persistedApplied;
    }
    if (extra?.generationOrigin !== false && originOf(replica) === null) {
      replica.controllablePort.committedIndex = GENERATION_ORIGIN_INDEX - 1;
      applyCommitted(replica, originCommandOf(partitionId));
    }
    return replica;
  } catch (error) {
    throw await retireFixtureParticipants([replica], error,
      'fixture participant startup and service cleanup failed');
  }
}
// The leader of the fixture partition, or of the partition `partitionId`
// names (several leaders of one table on one node, each its own partition).
async function startLeader(extra, partitionId = PARTITION_ID) {
  const leader = await startReplica(extra?.replicaId ?? REPLICAS[0], extra, partitionId);
  try {
    leader.role = 'leader';
    leader.isLeader = true;
    leader.leaderId = leader.replicaId;
    leader.controllablePort.setRole(RAFT_ROLE.LEADER);
    const proposed = [];
    leader.controllablePort.setProposeHandler(async (entry) => {
      proposed.push({...entry});
    });
    if (extra?.generationOrigin !== false && extra?.releaseAdmission !== false) {
      await resumeFixtureParticipantAdmission(leader);
    }
    return {leader, proposed};
  } catch (error) {
    throw await retireFixtureParticipants([leader], error,
      'fixture participant leader setup and service cleanup failed');
  }
}

function setFixtureParticipantMembership(leader, memberIds,
  membershipGenerationIndex, learnerReplicaIds = []) {
  const port = leader.controllablePort;
  if (!port || !Array.isArray(memberIds) || memberIds.length === 0 ||
      !Number.isSafeInteger(membershipGenerationIndex) ||
      membershipGenerationIndex < 0) {
    throw new Error('fixture participant membership requires current members and generation');
  }
  const identities = {};
  const peerIdentity = (replicaId) => {
    const peerId = deriveRaftRsPeerId(replicaId);
    identities[peerId] = replicaId;
    return peerId;
  };
  const confState = deepFreeze({voters: memberIds.map(peerIdentity), votersOutgoing: [],
    learners: learnerReplicaIds.map(peerIdentity),
    learnersNext: []});
  port.fixtureParticipantMembership = deepFreeze({confState, identities});
  port.configurationKey = raftRsConfStateKey(confState);
  port.membershipGenerationIndex = membershipGenerationIndex;
}

function changeFixtureParticipantMembership(leader, replicaId = REPLICAS[1]) {
  const current = leader.controllablePort?.fixtureParticipantMembership;
  if (!current) throw new Error('fixture participant membership is not installed');
  const memberIds = current.confState.voters.map((peerId) =>
    current.identities[peerId]);
  if (!memberIds.includes(replicaId)) memberIds.push(replicaId);
  setFixtureParticipantMembership(leader, memberIds,
    leader.controllablePort.committedIndex);
  return deepFreeze({configurationKey: leader.controllablePort.configurationKey,
    membershipGenerationIndex: leader.controllablePort.membershipGenerationIndex,
    memberIds: [...memberIds]});
}

async function resumeFixtureParticipantAdmission(leader, {learnerReplicaIds = []} = {}) {
  const port = leader.controllablePort;
  if (port) {
    setFixtureParticipantMembership(leader, [leader.replicaId],
      port.committedIndex, learnerReplicaIds);
    port.committedMembershipHandler = () => deepFreeze({
      kind: COMMITTED_MEMBERSHIP_ANSWER_KIND.COMMITTED,
      ...port.fixtureParticipantMembership.confState,
      identities: port.fixtureParticipantMembership.identities,
      appliedIndex: port.committedIndex, commitIndex: port.committedIndex,
      configurationKey: port.configurationKey,
      membershipGenerationIndex: port.membershipGenerationIndex,
      term: port.term, leaderId: leader.replicaId, gateOpen: true,
    });
  }
  if (originOf(leader) === null) {
    const priorProposeHandler = port?.proposeHandler ?? null;
    if (port) {
      port.setProposeHandler(async (entry) => {
        port.commit(entry);
      });
    }
    let enabled;
    try {
      enabled = await enableParticipantTransactionAdmission(leader);
    } finally {
      if (port) port.setProposeHandler(priorProposeHandler);
    }
    if (enabled?.success !== true) {
      throw new Error(`fixture participant origin refused: ${JSON.stringify(enabled)}`);
    }
  }
  const handler = {nodeId: leader.nodeId, ownerIncarnation: 1,
    localServices: new Map([[leader.replicaId, leader]])};
  // As release recovery does before it runs a cutover: an admission whose
  // proof no longer matches the current runtime is closed first.
  invalidateParticipantReleaseAdmission(leader);
  const facts = await readParticipantReleaseFacts(handler, leader);
  const release = releaseIdentityOf({partitionId: leader.partitionId,
    targetBuildDigest: facts.buildDigest,
    configurationKey: facts.membership.configurationKey,
    membershipGenerationIndex: facts.membership.membershipGenerationIndex});
  const outcome = await resumeParticipantCutoverAdmission(handler, leader,
    {release, census: [facts]});
  if (outcome !== 'resumed') {
    throw new Error(`fixture participant release refused: ${outcome}`);
  }
}

function participantFixtureHandlerOf(service) {
  return {nodeId: service.nodeId, ownerIncarnation: 1,
    localServices: new Map([[service.replicaId, service]])};
}

function fixtureParticipantObservationListenerCount(service) {
  return service.controllablePort.listeners
    .get(RAFT_EVENT.APPLIED_PROGRESS)?.size ?? 0;
}

function retainFixtureParticipantFailure(current, next, message) {
  if (current === null) return next;
  if (current === next) return current;
  return new AggregateError([current, next], message);
}

async function cleanOwnedParticipantFixture({directory, failure, label, operations,
  settlements = []}) {
  let retained = failure;
  let retirementFailed = false;
  for (const [owner, operation] of operations) {
    try {
      await operation();
    } catch (error) {
      retirementFailed = true;
      retained = retainFixtureParticipantFailure(retained, error,
        `${label} assertion and ${owner} cleanup failed`);
    }
  }
  for (const [owner, settlement] of settlements) {
    try {
      await settlement();
    } catch (error) {
      retained = retainFixtureParticipantFailure(retained, error,
        `${label} assertion and ${owner} settlement failed`);
    }
  }
  if (retirementFailed) {
    if (retained !== null && typeof retained === 'object') {
      retained.retainedDirectory = directory;
    }
    return retained;
  }
  try {
    fs.rmSync(directory, {recursive: true, force: true});
  } catch (error) {
    retained = retainFixtureParticipantFailure(retained, error,
      `${label} assertion and artifact cleanup failed`);
  }
  return retained;
}

function scriptedFixtureTimeSource(values) {
  let reads = 0;
  return {
    now() {
      const value = values[Math.min(reads, values.length - 1)];
      reads += 1;
      if (value instanceof Error) throw value;
      return value;
    },
    reads: () => reads,
    setTimeout,
    clearTimeout,
  };
}

function deferFixtureParticipantMembership(service) {
  const port = service.controllablePort;
  const original = port?.committedMembershipHandler;
  if (typeof original !== 'function') {
    throw new Error('fixture participant membership owner is not installed');
  }
  const started = Promise.withResolvers();
  const continuation = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const settlements = [];
  let reads = 0;
  const deferred = async (...args) => {
    reads += 1;
    started.resolve();
    try {
      await continuation.promise;
      return await original(...args);
    } finally {
      finished.resolve();
    }
  };
  port.committedMembershipHandler = deferred;
  const release = continuation.resolve;
  const restore = () => {
    if (port.committedMembershipHandler === original) return;
    if (port.committedMembershipHandler !== deferred) {
      throw new Error('fixture participant membership gate lost exact ownership');
    }
    port.committedMembershipHandler = original;
  };
  const trackSettlement = (owner, settlement) => {
    const promise = Promise.resolve(settlement);
    const observed = promise.then(
      (value) => ({status: 'fulfilled', value}),
      (reason) => ({status: 'rejected', reason}),
    );
    settlements.push(Object.freeze({owner, observed}));
    return promise;
  };
  const retire = async (failure = null,
    message = 'fixture participant membership custody failed') => {
    let retained = failure;
    try {
      release();
    } catch (error) {
      retained = retainFixtureParticipantFailure(retained, error,
        `${message}: release failed`);
    }
    for (const {owner, observed} of settlements) {
      const answer = await observed;
      if (answer.status === 'rejected') {
        retained = retainFixtureParticipantFailure(retained, answer.reason,
          `${message}: ${owner} settlement failed`);
      }
    }
    if (reads > 0) {
      try {
        await finished.promise;
      } catch (error) {
        retained = retainFixtureParticipantFailure(retained, error,
          `${message}: membership settlement failed`);
      }
    }
    try {
      restore();
    } catch (error) {
      retained = retainFixtureParticipantFailure(retained, error,
        `${message}: restore failed`);
    }
    return retained;
  };
  return Object.freeze({started: started.promise, finished: finished.promise,
    release, reads: () => reads, restore, trackSettlement, retire});
}

async function fixtureParticipantObservationRequest(handler, service, fields = {}) {
  raiseParticipantCutoverPause(service);
  const facts = await readParticipantReleaseFacts(handler, service);
  if (facts.outcome !== PARTICIPANT_CUTOVER_OUTCOME.OBSERVED) {
    throw new Error(`fixture participant facts unavailable: ${JSON.stringify(facts)}`);
  }
  const release = releaseIdentityOf({partitionId: service.partitionId,
    targetBuildDigest: facts.buildDigest,
    configurationKey: facts.membership.configurationKey,
    membershipGenerationIndex: facts.membership.membershipGenerationIndex});
  if (release === null) throw new Error('fixture participant release identity unavailable');
  const deadlineAtMs = fields.deadlineAtMs ?? handler.timeSource.now() + 30000;
  return {type: PARTICIPANT_RELEASE_TYPE, partitionId: service.partitionId,
    replicaId: service.replicaId, release,
    attempt: {leaderReplicaId: facts.leaderReplicaId,
      leaderLifecycleIncarnation: facts.generation.lifecycleIncarnation,
      term: facts.membership.term, deadlineAtMs},
    target: facts.generation,
    action: PARTICIPANT_RELEASE_ACTION.OBSERVE_APPLIED_POSITION,
    origin: facts.origin,
    deadlineAtMs,
    observationDeadlineAtMs: fields.observationDeadlineAtMs ??
      Math.min(deadlineAtMs,
        handler.timeSource.now() + PARTICIPANT_CUTOVER_BOUND.REQUEST_TIMEOUT_MS),
    ...fields};
}

async function sendRegisteredFixtureParticipantObservation(handler, transport,
  request) {
  const response = await sendRegisteredFixtureParticipantMessage(handler, transport,
    request);
  return response[PARTICIPANT_RELEASE_RESULT_FIELD];
}

async function sendRegisteredFixtureParticipantMessage(handler, transport,
  payload, correlationId = 'fixture-participant-release') {
  const registered = transport.getRegisteredHandler(
    `${handler.nodeId}${PARTICIPANT_RELEASE_ROUTE_SUFFIX}`);
  if (typeof registered !== 'function') {
    throw new Error('fixture participant release route is not registered');
  }
  return registered({payload, correlationId});
}

function sameExactMemberIds(actual, expected) {
  return actual !== null && actual.length === expected.length &&
    actual.every((replicaId, index) => replicaId === expected[index]);
}

function isMemberReleaseLeaderAligned(facts, leaderReplicaId, leaderTerm) {
  return facts?.outcome === PARTICIPANT_CUTOVER_OUTCOME.OBSERVED &&
    facts.leaderReplicaId === leaderReplicaId &&
    facts.membership.term === leaderTerm;
}

/**
 * Open current participant admission on a real one- or multi-replica fixture
 * group. The production origin owner commits the origin; the caller's bounded
 * group wait observes exact committed membership and applied origin on every
 * member before one complete release census is admitted on each replica.
 * @param {Array<Object>} services - Every exact current group member.
 * @param {Function} waitFor - The group's existing bounded wait owner.
 * @return {Promise<Object>} The committed origin, release, census and outcomes.
 */
async function resumeFixtureParticipantGroupAdmission(services, waitFor) {
  if (!Array.isArray(services) || services.length === 0 ||
      typeof waitFor !== 'function') {
    throw new Error('fixture participant group release requires members and wait owner');
  }
  const expectedMemberIds = services.map(({replicaId}) => replicaId).sort();
  const leaders = services.filter((service) => {
    const status = service.raft.readStatus();
    return status.role === RAFT_ROLE.LEADER && status.leaderId === service.replicaId;
  });
  if (leaders.length !== 1) {
    throw new Error(`fixture participant group has ${leaders.length} current leaders`);
  }
  const origin = await enableParticipantTransactionAdmission(leaders[0]);
  if (origin?.success !== true) {
    throw new Error(`fixture participant origin refused: ${JSON.stringify(origin)}`);
  }

  const handlers = services.map(participantFixtureHandlerOf);
  let census = null;
  const converged = await waitFor(async () => {
    const observed = await Promise.all(services.map((service, index) =>
      readParticipantReleaseFacts(handlers[index], service)));
    const originFact = observed[0]?.origin;
    const leaderObserved = observed.find(({generation}) =>
      generation?.replicaId === leaders[0].replicaId);
    const leaderAppliedIndex = leaderObserved?.work?.appliedIndex;
    const leaderTerm = leaderObserved?.membership?.term;
    const ready = originFact !== null && originFact !== undefined &&
      Number.isSafeInteger(leaderAppliedIndex) &&
      observed.every((facts) => {
        const memberIds = releaseMemberIds(facts?.membership);
        return isMemberReleaseLeaderAligned(facts, leaders[0].replicaId, leaderTerm) &&
          sameExactMemberIds(memberIds, expectedMemberIds) &&
          facts.origin?.originIndex === originFact.originIndex &&
          facts.origin?.originTerm === originFact.originTerm &&
          facts.membership.appliedIndex >= originFact.originIndex &&
          isReleaseDrained(facts.work) &&
          facts.work.appliedIndex === leaderAppliedIndex;
      });
    if (ready) census = observed;
    return ready;
  });
  if (converged !== true || census === null) {
    throw new Error('fixture participant group release convergence bound spent');
  }
  const leaderFacts = census.find(({generation}) =>
    generation.replicaId === leaders[0].replicaId);
  const release = releaseIdentityOf({partitionId: leaders[0].partitionId,
    targetBuildDigest: leaderFacts.buildDigest,
    configurationKey: leaderFacts.membership.configurationKey,
    membershipGenerationIndex: leaderFacts.membership.membershipGenerationIndex});
  const outcomes = [];
  for (let index = 0; index < services.length; index += 1) {
    outcomes.push(await resumeParticipantCutoverAdmission(
      handlers[index], services[index], {release, census}));
  }
  if (!outcomes.every((outcome) =>
    outcome === PARTICIPANT_CUTOVER_OUTCOME.RESUMED)) {
    throw new Error(`fixture participant group release refused: ${outcomes.join(',')}`);
  }
  return {origin, release, census, outcomes};
}
async function shutdownAll(...replicas) {
  const owned = replicas.filter((replica) => replica != null);
  const settled = await Promise.allSettled(owned.map((replica) =>
    replica.shutdown()));
  const failures = settled.flatMap((answer, index) =>
    answer.status === 'rejected' ?
      [Object.freeze({replicaId: owned[index].replicaId, error: answer.reason})] : []);
  if (failures.length > 0) {
    const error = new AggregateError(failures.map(({error: cause}) => cause),
      'fixture participant shutdown failed');
    error.shutdownFailures = failures;
    throw error;
  }
}
// Run `measure(leader, proposed)` on a fresh fixture leader and shut it down.
async function onFixtureLeader(measure, extra) {
  const {leader, proposed} = await startLeader(extra);
  let result;
  let failure = null;
  try {
    result = await measure(leader, proposed);
  } catch (error) {
    failure = error;
  }
  failure = await retireFixtureParticipants([leader], failure,
    'fixture participant assertion and service cleanup failed');
  if (failure !== null) throw failure;
  return result;
}
// The configuration and logging singletons a participant witness resets
// around each test: fresh before it, cleared after it.
function resetFixtureSingletons() {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({node: {id: 'test-node'}});
  LoggingService.getInstance().initialize({level: 'error'});
}
function clearFixtureSingletons() {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
}
function temporaryDbPath() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tx1-v3-'));
  return {directory, dbPath: path.join(directory, 'partition.db')};
}
const send = (partition, payload) => partition.handleApplicationMessage(payload);
function txMessage(operation, identity, extra = {}) {
  return {type: PARTITION_SERVICE_MESSAGE_TYPE.TRANSACTION, operation,
    ...identityFields(identity), ...extra};
}
function beginMessage(identity) {
  return txMessage(QUERY_OPERATION.BEGIN, identity,
    {commitMode: COMMIT_MODE.NOT_SELECTED});
}
const prepareMessage = (identity) =>
  txMessage(QUERY_OPERATION.PREPARE, identity);
const commitMessage = (identity, preparedDigest) => txMessage(
  PARTITION_SERVICE_OPERATION.COMMIT, identity,
  bindingOf(identity, V3.DECISION.COMMIT, preparedDigest));
function queryMessage(identity, sql, params = []) {
  return {type: PARTITION_SERVICE_MESSAGE_TYPE.QUERY, sql, params,
    ...identityFields(identity), commitMode: COMMIT_MODE.NOT_SELECTED};
}
function pick(answer, fields) {
  const picked = {};
  for (const field of fields) {
    picked[field] = answer?.[field] ?? null;
  }
  return picked;
}
async function outcomeOf(partition, identity, extraFields = []) {
  const answer = await send(partition,
    txMessage(PARTITION_SERVICE_OPERATION.TRANSACTION_OUTCOME, identity));
  return pick(answer, ['outcome', 'state', ...extraFields]);
}
// Apply one committed command through the production application owner;
// null when it applied, else the typed code (or message) it failed closed with.
function applyCommitted(partition, command) {
  try {
    partition.controllablePort.commit(command);
    return null;
  } catch (error) {
    return error?.code ?? error?.message ?? String(error);
  }
}
function rowCount(partition, id = ROW.id) {
  return partition.db.prepare('SELECT COUNT(*) AS count FROM test_table WHERE id = ?')
    .get(id).count;
}
function statementState(partition, entryId) {
  return readCommittedStatementOutcome(partition, `entry:${entryId}`).state;
}
function transactionOperationOutcomes(partition) {
  return partition.db.prepare('SELECT COUNT(*) AS count FROM _partition_statement_outcomes ' +
    'WHERE entry_key LIKE ?').get(`${V3.OPERATION_KEY_PREFIX}%`).count;
}
function durableAppliedIndex(partition) {
  const request = partition.controllablePort.request;
  return Number(new RaftRsDurableStore(request[RAFT_OPERATION_PORT_REQUEST.DURABLE_STORAGE])
    .readDurableProgress(request[RAFT_OPERATION_PORT_REQUEST.GROUP_ID]).appliedIndex);
}
// Observe a pending request without awaiting it.
function track(promise) {
  const tracked = {settled: false, value: undefined, promise};
  promise.then((value) => {
    tracked.settled = true;
    tracked.value = value;
  }, (error) => {
    tracked.settled = true;
    tracked.value = {thrown: error?.message ?? String(error)};
  });
  return tracked;
}
// Hold the write kernel's deferral retry sleeps on a replica's clock (armed by
// partition-service-raft-write-commit.js's sleep inside the retry owner's
// delayRetryableControlPlaneWrite) until release(); every other timer of the
// clock, the commit deadline among them, runs as before. A witness uses it to
// keep a deferred write pending across a step without racing the retry.
const KERNEL_RETRY_FRAME =
  /partition-service-raft-write-commit\.js[\s\S]*delayRetryableControlPlaneWrite/u;
function holdKernelRetries(service) {
  const clock = service.timeSource;
  const held = [];
  const heldSetTimeout = (fn, ms, ...args) => {
    if (!KERNEL_RETRY_FRAME.test(new Error().stack)) return clock.setTimeout(fn, ms, ...args);
    held.push(() => fn(...args));
    return null;
  };
  service.timeSource = new Proxy(clock, {get: (target, property) => {
    if (property === 'setTimeout') return heldSetTimeout;
    const value = Reflect.get(target, property);
    return typeof value === 'function' ? value.bind(target) : value;
  }});
  return {held, release() {
    service.timeSource = clock;
    for (const run of held.splice(0)) run();
  }};
}
async function settleTicks() {
  for (let tick = 0; tick < SETTLE_TICKS; tick += 1) {
    await settle();
  }
}
async function awaitProposal(proposed, predicate) {
  for (let tick = 0; tick < SETTLE_TICKS && !proposed.some(predicate); tick += 1) {
    await settle();
  }
  return proposed.find(predicate) ?? null;
}
// The test commits the leader's first matching proposal: the entry (or null)
// and its apply answer, 'not proposed' when the leader proposed none.
async function applyProposal(leader, proposed, predicate) {
  const entry = await awaitProposal(proposed, predicate);
  return {entry, apply: entry === null ? 'not proposed' : applyCommitted(leader, entry)};
}
const isPrepareCommand = (entry) => entry.type === V3.PREPARE_COMMAND;
const isDecisionCommand = (entry) => entry.type === V3.DECISION_COMMAND;
const isOrdinaryWrite = (entry) => entry.type === PARTITION_SERVICE_OPERATION.QUERY ||
  entry.type === PARTITION_SERVICE_OPERATION.INSERT;
const hasEntryId = (entryId) => (entry) => entry.entryId === entryId;
// A planted failure of a later step of the same application transaction: the
// rs-raft applied-state write that follows the application callback.
function plantAppliedStateFailure(db) {
  for (const event of ['INSERT', 'UPDATE']) {
    db.exec(`CREATE TRIGGER tx1_v3_planted_${event.toLowerCase()} BEFORE ${event} ON ` +
      '_raft_rs_applied_state BEGIN SELECT RAISE(ABORT, \'tx1-v3 planted\'); END');
  }
}
function removeAppliedStateFailure(db) {
  db.exec('DROP TRIGGER IF EXISTS tx1_v3_planted_insert');
  db.exec('DROP TRIGGER IF EXISTS tx1_v3_planted_update');
}
// A single-replica environmental (host) failure while a statement runs: a
// JavaScript throw is not a deterministic SQLite outcome.
function plantStorageFault(db) {
  db.function('tx1_v3_storage_fault', () => {
    throw new Error('tx1-v3 planted storage fault');
  });
  db.exec('CREATE TRIGGER tx1_v3_storage_fault AFTER INSERT ON test_table ' +
    'BEGIN SELECT tx1_v3_storage_fault(); END');
}
function removeStorageFault(db) {
  db.exec('DROP TRIGGER IF EXISTS tx1_v3_storage_fault');
}
// A sessionless ordinary write proposed by the leader and committed by the test.
async function commitOrdinaryWrite(leader, proposed, entryId, row) {
  const pending = track(leader.executeQuery(INSERT_SQL, [row.id, row.value], {entryId}));
  const entry = await awaitProposal(proposed, hasEntryId(entryId));
  const apply = entry ? applyCommitted(leader, entry) : 'not proposed';
  await settleTicks();
  return {apply, answer: pending.settled ? pending.value?.success === true : 'pending'};
}
async function stagedLeaderTransaction(identity, rows, extra) {
  const {leader, proposed} = await startLeader(extra);
  try {
    const begun = await send(leader, beginMessage(identity));
    const staged = [];
    for (const row of rows) {
      staged.push(await send(leader, queryMessage(identity, INSERT_SQL, [row.id, row.value])));
    }
    return {leader, proposed, begun, staged};
  } catch (error) {
    throw await retireFixtureParticipants([leader], error,
      'fixture participant staging and service cleanup failed');
  }
}


// Stage one row in `tx`, optionally commit an interfering write, then PREPARE.
async function prepareRound(leader, proposed, tx, interfere) {
  await send(leader, beginMessage(tx));
  await send(leader, queryMessage(tx, INSERT_SQL, [`${tx.transactionId}-row`, 'staged']));
  if (interfere) {
    await commitOrdinaryWrite(leader, proposed, `${tx.transactionId}-w`,
      {id: `${tx.transactionId}-w`, value: 'writer'});
  }
  const prepare = track(send(leader, prepareMessage(tx)));
  const command = await awaitProposal(proposed,
    (entry) => isPrepareCommand(entry) && entry.transactionId === tx.transactionId);
  if (command) {
    applyCommitted(leader, command);
  }
  await settleTicks();
  return prepare.settled ? prepare.value : null;
}

const UNKNOWN_ANSWER = Object.freeze({success: false,
  outcome: PARTICIPANT_COMMIT_OUTCOME.UNKNOWN,
  failureCode: PARTITION_WRITE_LEADERSHIP_REFUSAL.OUTCOME_UNKNOWN});
const UNKNOWN_FIELDS = Object.freeze(['success', 'outcome', 'failureCode']);
const COMMITTED = Object.freeze({outcome: PARTICIPANT_COMMIT_OUTCOME.COMMITTED,
  state: V3.STATE.COMMITTED});
const PREPARED = Object.freeze({outcome: PARTICIPANT_COMMIT_OUTCOME.UNKNOWN,
  state: V3.STATE.PREPARED});
const notCommitted = (state) => ({outcome: PARTICIPANT_COMMIT_OUTCOME.NOT_COMMITTED, state});

// Run `measure(replica)` on two fresh follower replicas and return both facts.
async function onTwoReplicas(measure, extra) {
  const replicas = [];
  let result;
  let failure = null;
  try {
    replicas.push(await startReplica(REPLICAS[1], extra));
    replicas.push(await startReplica(REPLICAS[2], extra));
    const perReplica = [];
    for (const replica of replicas) {
      perReplica.push(await measure(replica));
    }
    result = perReplica;
  } catch (error) {
    failure = error;
  }
  failure = await retireFixtureParticipants(replicas, failure,
    'two-replica assertion and service cleanup failed');
  if (failure !== null) throw failure;
  return result;
}
// Record `selectSql` (one row) inside every rs-raft applied-state write of the
// same application transaction, into tx1_v3_probe.
function probeAppliedStateWrite(db, columns, selectSql) {
  db.exec(`CREATE TABLE tx1_v3_probe (${columns.join(', ')})`);
  for (const event of ['INSERT', 'UPDATE']) {
    db.exec(`CREATE TRIGGER tx1_v3_probe_${event.toLowerCase()} AFTER ${event} ON ` +
      `_raft_rs_applied_state BEGIN INSERT INTO tx1_v3_probe (${columns.join(', ')}) ` +
      `${selectSql}; END`);
  }
  return () => db.prepare('SELECT * FROM tx1_v3_probe').all();
}
const GENERATION_SQL =
  `(SELECT generation FROM ${V3.GENERATION_TABLE} WHERE singleton = 1)`;
// A PREPARE request left pending on a staged leader; `interrupt(leader,
// command)` runs once the PREPARE is proposed; the answer is then observed.
async function pendingPrepareAnswer(extra, interrupt) {
  const tx = identityOf(`a11-${extra?.label ?? 'x'}`);
  const {leader, proposed} = await stagedLeaderTransaction(tx, [ROW], extra);
  let result;
  let failure = null;
  try {
    const prepare = track(send(leader, prepareMessage(tx)));
    const prepareCommand = await awaitProposal(proposed, isPrepareCommand);
    const settledBefore = prepare.settled;
    const interruption = prepareCommand ? interrupt(leader, prepareCommand) : null;
    await settleTicks();
    result = {prepareProposed: prepareCommand !== null, settledBefore, interruption,
      answer: prepare.settled ? pick(prepare.value, UNKNOWN_FIELDS) : null};
  } catch (error) {
    failure = error;
  }
  failure = await retireFixtureParticipants([leader], failure,
    'pending prepare assertion and service cleanup failed');
  if (failure !== null) throw failure;
  return result;
}

const commitDecision = (tx, prepareCommand) =>
  decisionCommandOf(tx, V3.DECISION.COMMIT, prepareCommand.preparedDigest);
// Apply a hand-built PREPARE and its COMMIT decision on two replicas.
async function decidedOnTwoReplicas(tx, operations, setup) {
  return onTwoReplicas(async (replica) => {
    const setupApply = setup ? applyCommitted(replica, setup) : null;
    const prepareCommand = prepareCommandOf(tx, operations, generationOf(replica));
    const appliedBefore = durableAppliedIndex(replica);
    const prepareApply = applyCommitted(replica, prepareCommand);
    const afterPrepare = await outcomeOf(replica, tx, ['refusalCause']);
    const decisionApply = applyCommitted(replica, commitDecision(tx, prepareCommand));
    return {setupApply, prepareApply, afterPrepare, decisionApply,
      afterDecision: await outcomeOf(replica, tx), rows: rowCount(replica),
      values: replica.db.prepare('SELECT value FROM test_table WHERE id = ?').all(ROW.id)
        .map((row) => row.value),
      appliedAdvance: durableAppliedIndex(replica) - appliedBefore};
  });
}

export {
  changeFixtureParticipantMembership,
  cleanOwnedParticipantFixture,
  deferFixtureParticipantMembership,
  fixtureParticipantObservationListenerCount,
  fixtureParticipantObservationRequest,
  sendRegisteredFixtureParticipantMessage,
  sendRegisteredFixtureParticipantObservation,
  scriptedFixtureTimeSource,
  resumeFixtureParticipantGroupAdmission,
  resumeFixtureParticipantAdmission,
  COMMITTED,
  GENERATION_ORIGIN_INDEX,
  clearFixtureSingletons,
  onFixtureLeader,
  resetFixtureSingletons,
  originCommandOf,
  originOf,
  prepareRound,
  DECLARED_INDEX,
  DECLARED_INDEX_SCHEMA,
  envelopeDiagnosticsOf,
  ENVELOPE,
  INT64_MAX,
  IPK_SCHEMA,
  kindRefusalCases,
  plantRowid,
  rowidsOf,
  SCRATCH_TABLE,
  committedQueryOf,
  connectionFlag,
  plantRowidCeiling,
  rowidRefusalCases,
  statementOutcomeOf,
  tableExists,
  alterCommandOf,
  classifierRefusalCases,
  columnsOf,
  ELSEWHERE,
  GENERATION_SQL,
  PREPARED,
  UNKNOWN_ANSWER,
  UNKNOWN_FIELDS,
  EPOCH,
  CDC_INSERT_SQL,
  CDC_SCHEMA,
  CDC_TABLE,
  INSERT_SQL,
  OTHER_ROW,
  PARTITION_ID,
  REPLICAS,
  ROW,
  ROW_2,
  TABLE,
  V3,
  applyCommitted,
  applyProposal,
  awaitProposal,
  beginMessage,
  bindingOf,
  commitMessage,
  commitOrdinaryWrite,
  decisionCommandOf,
  durableAppliedIndex,
  generationOf,
  hasEntryId,
  holdKernelRetries,
  identityOf,
  notCommitted,
  commitDecision,
  decidedOnTwoReplicas,
  onTwoReplicas,
  pendingPrepareAnswer,
  probeAppliedStateWrite,
  isDecisionCommand,
  isOrdinaryWrite,
  isPrepareCommand,
  operationOf,
  ordinaryWriteOf,
  outcomeOf,
  pick,
  plantAppliedStateFailure,
  plantStorageFault,
  prepareCommandOf,
  prepareMessage,
  queryMessage,
  removeAppliedStateFailure,
  removeStorageFault,
  rowCount,
  send,
  settle,
  settleTicks,
  sha256,
  shutdownAll,
  stagedLeaderTransaction,
  startLeader,
  startReplica,
  statementState,
  temporaryDbPath,
  track,
  transactionOperationOutcomes,
  txMessage,
  validationTextOf,
};
