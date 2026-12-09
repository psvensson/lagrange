import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import {
  INITIAL_PARTITION_IDS,
  SYSTEM_TABLE_NAME,
  SYSTEM_TABLE_SCHEMAS,
} from '../../src/bootstrap/system-table-schemas-constants.js';
import {generateCreateTableSQL} from '../../src/bootstrap/system-table-schema-sql.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {LEADER_READ_KIND} from
  '../../src/control-plane/control-plane-owner-fact-read-contract.js';
import {CONTROL_PLANE_PUBLICATION_STATUS} from
  '../../src/control-plane/publication-owner-constants.js';
import {
  FORMATION_PUBLICATION_ID,
  FORMATION_PUBLICATION_KIND,
} from '../../src/control-plane/membership-publication-formation-record.js';
import {WORKFLOW_STEP} from '../../src/constants/workflow.js';
import {COMMITTED_MEMBERSHIP_STAMP_KIND} from
  '../../src/raft/raft-committed-membership-constants.js';
import {
  OperationType,
  REPLICA_OPERATION_SUPERSEDED_STATUS,
  ReplicaStatus,
} from '../../src/rebalancer/replica-operation-progress.js';
import {ReplicaOperationField} from
  '../../src/rebalancer/replica-operation-constants.js';
import {CREATE_ADMISSION_STATE} from
  '../../src/node/replica-create-admission-state.js';
import {learnerRetirementToken} from
  '../../src/node/replica-learner-retirement-lifecycle.js';
import {GLOBAL_INDEX_STATE} from
  '../../src/index-management/index-constants.js';
import {WRITE_OPERATION_STATUS} from
  '../../src/query/distributed/distributed-transaction-coordinator-constants.js';
import {participantSetTextOf} from
  '../../src/query/distributed/distributed-transaction-participant-manifest.js';
import {
  buildDecisionRecord,
  participantIdOf,
} from '../../src/partition/partition-participant-transaction-bytes.js';
import {PARTICIPANT_TRANSACTION_DECISION} from
  '../../src/partition/partition-participant-transaction-constants.js';
import {
  OPERATIONAL_RETENTION_DEFAULT,
  OperationalSystemTableRetentionOwner,
  RETENTION_SWEEP_OUTCOME,
  RETENTION_TABLE_OUTCOME,
} from '../../src/control-plane/operational-system-table-retention-owner.js';
import {
  NodeOperationalRetentionLifecycle,
} from '../../src/node/node-operational-retention-lifecycle.js';
import {NODE_SERVICE_EVENT} from '../../src/node/node-constants.js';
import {VirtualTimeSource} from '../../src/time/time-source.js';
import {EventEmitter} from 'node:events';

const REQUIRED_TABLES = Object.freeze([
  SYSTEM_TABLE_NAME.PARTITIONS,
  SYSTEM_TABLE_NAME.SERVICES,
  SYSTEM_TABLE_NAME.INDICES,
  SYSTEM_TABLE_NAME.REPLICA_OPERATIONS,
  SYSTEM_TABLE_NAME.STORAGE_RESERVATIONS,
  SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS,
  SYSTEM_TABLE_NAME.SQL_TRANSACTIONS,
  SYSTEM_TABLE_NAME.SQL_TRANSACTION_PARTICIPANTS,
  SYSTEM_TABLE_NAME.SQL_WRITE_OPERATIONS,
  SYSTEM_TABLE_NAME.SCHEMA_OPERATIONS,
  SYSTEM_TABLE_NAME.SCHEMA_MIGRATIONS,
  SYSTEM_TABLE_NAME.SCHEMA_MIGRATION_PARTITIONS,
  SYSTEM_TABLE_NAME.WASM_OPERATIONS,
  SYSTEM_TABLE_NAME.LOGS,
]);

const NOW_MS = 1_700_000_000_000;
const RETENTION_MS = 600_000;
const OLD_TS = NOW_MS - RETENTION_MS - 60_000;
const FRESH_TS = NOW_MS - 30_000;
const QUIET_LOGGER = Object.freeze({
  debug() {},
  info() {},
  warn() {},
  error() {},
  log() {},
});

function createSqliteRetentionHarness(t, options = {}) {
  const db = new Database(':memory:');
  t.after(() => {
    db.close();
  });
  for (const tableName of REQUIRED_TABLES) {
    const schema = SYSTEM_TABLE_SCHEMAS.find((s) => s.tableName === tableName);
    assert.ok(schema, `production schema must exist for ${tableName}`);
    db.exec(generateCreateTableSQL(schema));
  }

  const timeSource = new VirtualTimeSource({startMs: options.nowMs ?? NOW_MS});
  const leaderTables = new Set(options.leaderTables ?? REQUIRED_TABLES);
  const readFaults = new Map();
  const deleteFaults = new Map();
  const deleteHooks = [];
  const deleteLog = [];
  const authoritativeReadCounts = new Map();
  const selectQueries = [];

  const gateway = {
    async readAuthoritativeRows(tableName, sql, params = [], readOptions = {}) {
      authoritativeReadCounts.set(
        tableName,
        (authoritativeReadCounts.get(tableName) ?? 0) + 1,
      );
      const fault = readFaults.get(tableName);
      if (typeof fault === 'function') {
        const injected = fault({tableName, sql, params, readOptions});
        if (injected) return injected;
      } else if (fault) {
        return fault;
      }
      const rows = db.prepare(sql).all(...params);
      const partitionId = INITIAL_PARTITION_IDS[tableName];
      return {
        success: true,
        rows,
        partial: false,
        degraded: false,
        rowSetComplete: true,
        readAuthorityWitness: {
          state: 'observed',
          partitionId,
          role: RAFT_ROLE.LEADER,
          servingNodeId: 'node-1',
          servingReplicaId: `${partitionId}-r1`,
          observedAtMs: timeSource.now(),
          leaderRead: {
            kind: LEADER_READ_KIND.OWNER_FACT,
            floor: readOptions.ownerFactFloor,
          },
          appliedIndex: 42,
          commitIndex: 42,
          term: 3,
          currentTermApplied: true,
        },
      };
    },

    async deleteSystemTableRow(tableName, whereClause) {
      const deleteFault = deleteFaults.get(tableName);
      if (typeof deleteFault === 'function') {
        const override = deleteFault({tableName, whereClause});
        if (override) {
          return override;
        }
      }
      const columns = Object.keys(whereClause);
      const predicates = columns.map((column) => `${column} = ?`).join(' AND ');
      const values = columns.map((column) => whereClause[column]);
      const info = db.prepare(
        `DELETE FROM ${tableName} WHERE ${predicates}`,
      ).run(...values);
      deleteLog.push({tableName, whereClause, changes: info.changes});
      for (const hook of deleteHooks) {
        hook({tableName, whereClause, changes: info.changes});
      }
      return {success: true, partitionResult: {affectedRows: info.changes}};
    },

    async executeQuery(sql, params = []) {
      const trimmed = sql.trim();
      if (/^SELECT\b/iu.test(trimmed)) {
        selectQueries.push(sql);
        const results = db.prepare(sql).all(...params);
        return {success: true, results, count: results.length};
      }
      const info = db.prepare(sql).run(...params);
      deleteLog.push({sql, params, changes: info.changes});
      return {success: true, affectedRows: info.changes};
    },
  };

  const cdcIntegrationService = {
    canWriteSystemTableLocally(tableName) {
      return leaderTables.has(tableName);
    },
  };

  function createOwner(ownerOptions = {}) {
    return new OperationalSystemTableRetentionOwner({
      controlPlaneSystemTableGateway: gateway,
      cdcIntegrationService,
      timeSource,
      retentionMs: RETENTION_MS,
      batchSize: 100,
      logger: QUIET_LOGGER,
      ...ownerOptions,
    });
  }

  return {
    db,
    gateway,
    cdcIntegrationService,
    timeSource,
    leaderTables,
    readFaults,
    deleteFaults,
    deleteHooks,
    deleteLog,
    authoritativeReadCounts,
    selectQueries,
    createOwner,
  };
}

function insertPartition(db, partitionId, overrides = {}) {
  db.prepare(
    'INSERT INTO partitions (partition_id, table_id, table_name, state, ' +
    'created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(
    partitionId,
    overrides.table_id ?? 'tbl-orders',
    overrides.table_name ?? 'orders',
    overrides.state ?? 'NORMAL',
    overrides.created_at ?? OLD_TS,
    overrides.updated_at ?? OLD_TS,
  );
}

function insertService(db, serviceId, overrides = {}) {
  db.prepare(
    'INSERT INTO services (service_id, service_type, node_id, partition_id, ' +
    'replica_id, status, cleanup_token, created_at, updated_at) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    serviceId,
    overrides.service_type ?? 'partition',
    overrides.node_id ?? 'node-1',
    overrides.partition_id ?? 'orders-p1',
    overrides.replica_id ?? serviceId,
    overrides.status ?? 'active',
    overrides.cleanup_token ?? null,
    overrides.created_at ?? OLD_TS,
    overrides.updated_at ?? OLD_TS,
  );
}

const FOUNDING_STEPS_HISTORY = JSON.stringify([
  {
    step: WORKFLOW_STEP.PENDING,
    [ReplicaOperationField.BOOTSTRAP_MEMBERSHIP]: {
      kind: COMMITTED_MEMBERSHIP_STAMP_KIND.GENESIS,
    },
  },
]);
const NON_FOUNDING_STEPS_HISTORY = JSON.stringify([
  {
    step: WORKFLOW_STEP.PENDING,
    [ReplicaOperationField.BOOTSTRAP_MEMBERSHIP]: {
      kind: COMMITTED_MEMBERSHIP_STAMP_KIND.COMMITTED,
    },
  },
]);

const DEFAULT_REPLICA_OP_FIELDS = Object.freeze({
  type: OperationType.ADD,
  partition_id: 'orders-p1',
  entity_type: 'partition',
  entity_id: 'orders-p1',
  target_claim_key: null,
  source_node_id: 'node-1',
  target_node_id: 'node-2',
  workflow_step: WORKFLOW_STEP.ACTIVE,
  status: ReplicaStatus.ACTIVE,
  created_at: OLD_TS,
  updated_at: OLD_TS,
  completed_at: OLD_TS,
  steps_history: NON_FOUNDING_STEPS_HISTORY,
  create_admission_state: null,
  message_group_membership_obligation_state: null,
});

function insertReplicaOp(db, operationId, overrides = {}) {
  const row = {
    ...DEFAULT_REPLICA_OP_FIELDS,
    replica_id: `${operationId}-r`,
    ...overrides,
  };
  db.prepare(
    'INSERT INTO replica_operations (operation_id, type, partition_id, entity_type, ' +
    'entity_id, replica_id, target_claim_key, source_node_id, target_node_id, ' +
    'workflow_step, status, created_at, updated_at, completed_at, steps_history, ' +
    'create_admission_state, message_group_membership_obligation_state) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    operationId,
    row.type,
    row.partition_id,
    row.entity_type,
    row.entity_id,
    row.replica_id,
    row.target_claim_key,
    row.source_node_id,
    row.target_node_id,
    row.workflow_step,
    row.status,
    row.created_at,
    row.updated_at,
    row.completed_at,
    row.steps_history,
    row.create_admission_state,
    row.message_group_membership_obligation_state,
  );
}

function buildCanonicalTxRow(txId, partitionIds, decision) {
  const participantSetText = participantSetTextOf(txId, partitionIds);
  const digest = decision === PARTICIPANT_TRANSACTION_DECISION.COMMIT ?
    'a'.repeat(64) :
    null;
  const record = buildDecisionRecord(
    txId,
    decision,
    partitionIds.map((partitionId) => [participantIdOf(txId, partitionId), digest]),
  );
  assert.ok(record, `canonical TX1 decision record must build for ${txId}`);
  return {
    participantSetText,
    decisionText: record.decisionText,
    decisionDigest: record.decisionDigest,
  };
}

function readIds(db, tableName, idColumn) {
  return db.prepare(`SELECT ${idColumn} AS id FROM ${tableName} ORDER BY ${idColumn}`)
    .all()
    .map((row) => row.id);
}

function prepareTxWorkloadStatements(db) {
  return {
    insertTx: db.prepare(
      'INSERT INTO sql_transactions (transaction_id, session_id, status, ' +
      'transaction_mode, participant_set_state, participant_set_text, commit_mode, ' +
      'frozen_participant_count, decision, decision_text, decision_digest, ' +
      'created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    insertParticipant: db.prepare(
      'INSERT INTO sql_transaction_participants (participant_id, transaction_id, ' +
      'partition_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ),
    insertWriteOp: db.prepare(
      'INSERT INTO sql_write_operations (operation_id, transaction_id, statement_type, ' +
      'status, idempotency_key, payload_hash, created_at, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ),
  };
}

function prepareSchemaOpStatement(db) {
  return db.prepare(
    'INSERT INTO schema_operations (job_id, record_version, row_version, workflow_id, ' +
    'owner_key, idempotency_key, operation_type, namespace, table_identity_key, ' +
    'table_id, table_name, normalized_ddl, intent_version, intent_hash, ' +
    'schema_revision, status, current_step, reason_codes, retry_after_ms, ' +
    'workflow_record, workflow_fence_token, attempt_count, created_at, updated_at, completed_at) ' +
    'VALUES (?, 1, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 1, ?, ?, ?, 0, ?, 1, 1, ?, ?, ?)',
  );
}

function assertZeroWriteOpReads(harness) {
  assert.equal(
    harness.authoritativeReadCounts.get(SYSTEM_TABLE_NAME.SQL_WRITE_OPERATIONS) ?? 0,
    0,
  );
  assert.equal(
    harness.selectQueries.some((sql) => /sql_write_operations/i.test(sql)),
    false,
  );
}

test('replica_operations strictly enforces all 5 safety invariants', async (t) => {
  const harness = createSqliteRetentionHarness(t);
  const {db} = harness;

  insertPartition(db, 'live-p1');
  insertService(db, 'svc-failed-add-r', {
    service_type: 'partition',
    status: 'provisioning',
    entity_id: 'live-p1',
    replica_id: 'failed-add-r1',
  });
  insertService(db, 'svc-failed-replace-r', {
    service_type: 'partition',
    status: 'failed',
    entity_id: 'live-p1',
    replica_id: 'failed-replace-r1',
  });
  insertService(db, 'svc-cleanup-tombstone', {
    service_type: 'partition_cleanup',
    status: 'owned',
    partition_id: 'live-p1',
    replica_id: 'tombstone-r1',
    cleanup_token: learnerRetirementToken('op-tombstone-protected'),
  });

  // Invariant #1: ACTIVE founder ADD on a live partition MUST NOT be deleted.
  insertReplicaOp(db, 'op-live-founder', {
    type: OperationType.ADD,
    partition_id: 'live-p1',
    entity_id: 'live-p1',
    workflow_step: WORKFLOW_STEP.ACTIVE,
    status: ReplicaStatus.ACTIVE,
    completed_at: OLD_TS,
    steps_history: FOUNDING_STEPS_HISTORY,
  });
  // Invariant #1 converse: ACTIVE founder ADD for a dissolved partition IS deleted.
  insertReplicaOp(db, 'op-dissolved-founder', {
    type: OperationType.ADD,
    partition_id: 'dissolved-p1',
    entity_id: 'dissolved-p1',
    workflow_step: WORKFLOW_STEP.ACTIVE,
    status: ReplicaStatus.ACTIVE,
    completed_at: OLD_TS,
    steps_history: FOUNDING_STEPS_HISTORY,
  });
  // Invariant #1 non-founder: completed non-founder ADD on live partition IS deleted.
  insertReplicaOp(db, 'op-live-nonfounder-add', {
    type: OperationType.ADD,
    partition_id: 'live-p1',
    entity_id: 'live-p1',
    workflow_step: WORKFLOW_STEP.ACTIVE,
    status: ReplicaStatus.ACTIVE,
    completed_at: OLD_TS,
    steps_history: NON_FOUNDING_STEPS_HISTORY,
  });
  // Invariant #2: Permanent target_claim_key IS NOT NULL MUST NOT be deleted.
  insertReplicaOp(db, 'op-claimed', {
    type: OperationType.ADD,
    partition_id: 'dissolved-p1',
    target_claim_key: 'service_instance:svc-1:slot-0',
    workflow_step: WORKFLOW_STEP.ACTIVE,
    status: ReplicaStatus.ACTIVE,
    completed_at: OLD_TS,
  });
  // Invariant #3: Unresolved message_group_membership_obligation_state MUST NOT be deleted.
  insertReplicaOp(db, 'op-membership-intent', {
    type: OperationType.REMOVE,
    partition_id: 'live-p1',
    workflow_step: WORKFLOW_STEP.REMOVED,
    status: ReplicaStatus.REMOVED,
    completed_at: OLD_TS,
    message_group_membership_obligation_state: 'intent_recorded',
  });
  insertReplicaOp(db, 'op-membership-unknown', {
    type: OperationType.REMOVE,
    partition_id: 'live-p1',
    workflow_step: WORKFLOW_STEP.REMOVED,
    status: ReplicaStatus.REMOVED,
    completed_at: OLD_TS,
    message_group_membership_obligation_state: 'unknown',
  });
  insertReplicaOp(db, 'op-membership-settled', {
    type: OperationType.REMOVE,
    partition_id: 'live-p1',
    workflow_step: WORKFLOW_STEP.REMOVED,
    status: ReplicaStatus.REMOVED,
    completed_at: OLD_TS,
    message_group_membership_obligation_state: 'settled',
  });
  // Invariant #4: FAILED ADD/REPLACE with matching replica in services MUST NOT be deleted.
  insertReplicaOp(db, 'op-failed-add-with-service', {
    type: OperationType.ADD,
    partition_id: 'live-p1',
    replica_id: 'failed-add-r1',
    workflow_step: WORKFLOW_STEP.FAILED,
    status: ReplicaStatus.FAILED,
    completed_at: OLD_TS,
  });
  insertReplicaOp(db, 'op-failed-replace-with-service', {
    type: OperationType.REPLACE,
    partition_id: 'live-p1',
    replica_id: 'failed-replace-r1',
    workflow_step: WORKFLOW_STEP.FAILED,
    status: ReplicaStatus.FAILED,
    completed_at: OLD_TS,
  });
  // Invariant #4 converse: FAILED ADD whose replica is absent from services IS deleted.
  insertReplicaOp(db, 'op-failed-add-cleaned', {
    type: OperationType.ADD,
    partition_id: 'live-p1',
    replica_id: 'already-cleaned-r1',
    workflow_step: WORKFLOW_STEP.FAILED,
    status: ReplicaStatus.FAILED,
    completed_at: OLD_TS,
  });
  // Invariant #5: Active cleanup tombstone OR within grace TTL MUST NOT be deleted.
  insertReplicaOp(db, 'op-tombstone-protected', {
    type: OperationType.REMOVE,
    partition_id: 'live-p1',
    workflow_step: WORKFLOW_STEP.REMOVED,
    status: ReplicaStatus.REMOVED,
    completed_at: OLD_TS,
  });
  insertReplicaOp(db, 'op-within-ttl', {
    type: OperationType.REMOVE,
    partition_id: 'live-p1',
    workflow_step: WORKFLOW_STEP.REMOVED,
    status: ReplicaStatus.REMOVED,
    completed_at: FRESH_TS,
  });
  // Corrupt steps_history fails closed.
  insertReplicaOp(db, 'op-corrupt-history', {
    type: OperationType.ADD,
    partition_id: 'live-p1',
    workflow_step: WORKFLOW_STEP.ACTIVE,
    status: ReplicaStatus.ACTIVE,
    completed_at: OLD_TS,
    steps_history: '{not-valid-json',
  });

  const owner = harness.createOwner({
    targetTables: [SYSTEM_TABLE_NAME.REPLICA_OPERATIONS],
  });
  const firstSweep = await owner.runSweep();
  assert.equal(firstSweep.outcome, RETENTION_SWEEP_OUTCOME.COMPLETED);
  assert.equal(
    firstSweep.tables[SYSTEM_TABLE_NAME.REPLICA_OPERATIONS].deleted,
    4,
    'only dissolved founder, non-founder add, settled membership op, and cleaned failed add may be deleted',
  );

  assert.deepEqual(
    readIds(db, SYSTEM_TABLE_NAME.REPLICA_OPERATIONS, 'operation_id'),
    [
      'op-claimed',
      'op-corrupt-history',
      'op-failed-add-with-service',
      'op-failed-replace-with-service',
      'op-live-founder',
      'op-membership-intent',
      'op-membership-unknown',
      'op-tombstone-protected',
      'op-within-ttl',
    ],
  );

  // Now remove the failed-add service row and active tombstone, verify cleanup unlocks both.
  db.prepare('DELETE FROM services WHERE service_id IN (?, ?)').run(
    'svc-failed-add-r',
    'svc-cleanup-tombstone',
  );
  const secondSweep = await owner.runSweep();
  assert.equal(secondSweep.tables[SYSTEM_TABLE_NAME.REPLICA_OPERATIONS].deleted, 2);
  assert.deepEqual(
    readIds(db, SYSTEM_TABLE_NAME.REPLICA_OPERATIONS, 'operation_id'),
    [
      'op-claimed',
      'op-corrupt-history',
      'op-failed-replace-with-service',
      'op-live-founder',
      'op-membership-intent',
      'op-membership-unknown',
      'op-within-ttl',
    ],
  );
});

test('replica_operations fails closed when authoritative partitions or services reads are unavailable',
  async (t) => {
    const harness = createSqliteRetentionHarness(t);
    const {db, readFaults} = harness;

    insertReplicaOp(db, 'op-dissolved-founder', {
      type: OperationType.ADD,
      partition_id: 'maybe-live-p1',
      workflow_step: WORKFLOW_STEP.ACTIVE,
      status: ReplicaStatus.ACTIVE,
      completed_at: OLD_TS,
      steps_history: FOUNDING_STEPS_HISTORY,
    });
    insertReplicaOp(db, 'op-terminal-remove', {
      type: OperationType.REMOVE,
      partition_id: 'maybe-live-p1',
      workflow_step: WORKFLOW_STEP.REMOVED,
      status: ReplicaStatus.REMOVED,
      completed_at: OLD_TS,
    });

    const owner = harness.createOwner({
      targetTables: [SYSTEM_TABLE_NAME.REPLICA_OPERATIONS],
    });

    // 1. services read returns partial: true -> ZERO deletes!
    readFaults.set(SYSTEM_TABLE_NAME.SERVICES, {
      success: true,
      rows: [],
      partial: true,
      rowSetComplete: true,
    });
    const partialServices = await owner.runSweep();
    assert.equal(
      partialServices.tables[SYSTEM_TABLE_NAME.REPLICA_OPERATIONS].outcome,
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE,
    );
    assert.equal(partialServices.totalDeleted, 0);
    assert.equal(readIds(db, SYSTEM_TABLE_NAME.REPLICA_OPERATIONS, 'operation_id').length, 2);

    // 2. services witness lacks currentTermApplied -> readOwnerFact refuses -> ZERO deletes!
    readFaults.set(SYSTEM_TABLE_NAME.SERVICES, ({readOptions}) => ({
      success: true,
      rows: [],
      partial: false,
      degraded: false,
      rowSetComplete: true,
      readAuthorityWitness: {
        state: 'observed',
        partitionId: INITIAL_PARTITION_IDS[SYSTEM_TABLE_NAME.SERVICES],
        role: RAFT_ROLE.LEADER,
        servingNodeId: 'node-1',
        servingReplicaId: 'services-p1-r1',
        observedAtMs: NOW_MS,
        leaderRead: {
          kind: LEADER_READ_KIND.OWNER_FACT,
          floor: readOptions.ownerFactFloor,
        },
        appliedIndex: 10,
        commitIndex: 10,
        term: 3,
        currentTermApplied: false,
      },
    }));
    const staleLeader = await owner.runSweep();
    assert.equal(
      staleLeader.tables[SYSTEM_TABLE_NAME.REPLICA_OPERATIONS].outcome,
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE,
    );
    assert.equal(readIds(db, SYSTEM_TABLE_NAME.REPLICA_OPERATIONS, 'operation_id').length, 2);

    // 3. services ready, partitions unavailable -> founder row MUST NOT be deleted!
    readFaults.delete(SYSTEM_TABLE_NAME.SERVICES);
    readFaults.set(SYSTEM_TABLE_NAME.PARTITIONS, {
      success: false,
      error: 'partitions leader unreachable',
    });
    const missingPartitions = await owner.runSweep();
    assert.equal(missingPartitions.tables[SYSTEM_TABLE_NAME.REPLICA_OPERATIONS].deleted, 1);
    assert.deepEqual(
      readIds(db, SYSTEM_TABLE_NAME.REPLICA_OPERATIONS, 'operation_id'),
      ['op-dissolved-founder'],
      'founder row MUST remain protected when partitions authority is unavailable',
    );
  });

test('replica_operations cursor advances past > batchSize protected founders in one sweep',
  async (t) => {
    const harness = createSqliteRetentionHarness(t);
    const {db} = harness;
    insertPartition(db, 'live-p1');

    // Insert 5 old protected founders (older than eligible rows) with batchSize=3.
    for (let i = 0; i < 5; i += 1) {
      insertReplicaOp(db, `op-founder-${i}`, {
        type: OperationType.ADD,
        partition_id: 'live-p1',
        workflow_step: WORKFLOW_STEP.ACTIVE,
        status: ReplicaStatus.ACTIVE,
        completed_at: OLD_TS - 10_000 + i,
        steps_history: FOUNDING_STEPS_HISTORY,
      });
    }
    for (let i = 0; i < 3; i += 1) {
      insertReplicaOp(db, `op-prunable-${i}`, {
        type: OperationType.REMOVE,
        partition_id: 'live-p1',
        workflow_step: WORKFLOW_STEP.REMOVED,
        status: ReplicaStatus.REMOVED,
        completed_at: OLD_TS - 1000 + i,
      });
    }

    const owner = harness.createOwner({
      targetTables: [SYSTEM_TABLE_NAME.REPLICA_OPERATIONS],
      batchSize: 3,
      maxScanPagesPerSweep: 4,
    });
    const sweep = await owner.runSweep();
    assert.equal(sweep.tables[SYSTEM_TABLE_NAME.REPLICA_OPERATIONS].deleted, 3);
    assert.equal(readIds(db, SYSTEM_TABLE_NAME.REPLICA_OPERATIONS, 'operation_id').length, 5);
  });

test('follower deletes nothing, leadership loss aborts mid-batch, and stop() halts timers',
  async (t) => {
    const harness = createSqliteRetentionHarness(t, {leaderTables: []});
    const {db, leaderTables, deleteHooks, timeSource} = harness;
    for (let i = 0; i < 5; i += 1) {
      insertReplicaOp(db, `op-r-${i}`, {
        type: OperationType.REMOVE,
        workflow_step: WORKFLOW_STEP.REMOVED,
        status: ReplicaStatus.REMOVED,
        completed_at: OLD_TS + i,
      });
    }

    const owner = harness.createOwner({
      targetTables: [SYSTEM_TABLE_NAME.REPLICA_OPERATIONS],
      intervalMs: 1000,
      initialDelayMs: 500,
    });

    // Non-leader deletes zero rows.
    const followerSweep = await owner.runSweep();
    assert.equal(
      followerSweep.tables[SYSTEM_TABLE_NAME.REPLICA_OPERATIONS].outcome,
      RETENTION_TABLE_OUTCOME.SKIPPED_NOT_LEADER,
    );
    assert.equal(readIds(db, SYSTEM_TABLE_NAME.REPLICA_OPERATIONS, 'operation_id').length, 5);

    // Lose leadership after 2 deletes mid-batch -> abort immediately!
    leaderTables.add(SYSTEM_TABLE_NAME.REPLICA_OPERATIONS);
    let deleteCount = 0;
    deleteHooks.push(() => {
      deleteCount += 1;
      if (deleteCount === 2) {
        leaderTables.delete(SYSTEM_TABLE_NAME.REPLICA_OPERATIONS);
      }
    });
    const interruptedSweep = await owner.runSweep();
    assert.equal(interruptedSweep.tables[SYSTEM_TABLE_NAME.REPLICA_OPERATIONS].deleted, 2);
    assert.equal(readIds(db, SYSTEM_TABLE_NAME.REPLICA_OPERATIONS, 'operation_id').length, 3);

    // start() + stop() clears timers and returns STOPPED on runSweep.
    leaderTables.add(SYSTEM_TABLE_NAME.REPLICA_OPERATIONS);
    deleteHooks.length = 0;
    owner.start();
    owner.stop();
    timeSource.advance(5000);
    const afterStop = await owner.runSweep();
    assert.equal(afterStop.outcome, RETENTION_SWEEP_OUTCOME.STOPPED);
    assert.equal(readIds(db, SYSTEM_TABLE_NAME.REPLICA_OPERATIONS, 'operation_id').length, 3);
  });

test('storage_reservations prunes settled past-TTL rows in bounded batches and fails closed',
  async (t) => {
    const harness = createSqliteRetentionHarness(t);
    const {db, readFaults} = harness;

    insertReplicaOp(db, 'op-live-inflight', {
      type: OperationType.ADD,
      workflow_step: WORKFLOW_STEP.CREATING,
      status: ReplicaStatus.CREATING,
      completed_at: null,
    });
    insertReplicaOp(db, 'op-done', {
      type: OperationType.ADD,
      workflow_step: WORKFLOW_STEP.ACTIVE,
      status: ReplicaStatus.ACTIVE,
      completed_at: OLD_TS,
    });

    const insertRes = db.prepare(
      'INSERT INTO storage_reservations (reservation_id, operation_id, entity_type, ' +
      'entity_id, partition_id, target_node_id, estimated_bytes, status, expires_at, ' +
      'created_at, updated_at, released_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    insertRes.run('res-active', 'op-live-inflight', 'partition', 'p1', 'p1', 'node-1', 100, 'active', OLD_TS, OLD_TS, OLD_TS, null);
    insertRes.run('res-live-op-ref', 'op-live-inflight', 'partition', 'p1', 'p1', 'node-1', 100, 'expired', OLD_TS, OLD_TS, OLD_TS + 100, null);
    insertRes.run('res-fresh-released', 'op-done', 'partition', 'p1', 'p1', 'node-1', 100, 'released', FRESH_TS, FRESH_TS, FRESH_TS, FRESH_TS);
    insertRes.run('res-prunable-1', 'op-done', 'partition', 'p1', 'p1', 'node-1', 100, 'released', OLD_TS, OLD_TS, OLD_TS, OLD_TS);
    insertRes.run('res-prunable-2', 'op-expired-gone', 'partition', 'p1', 'p1', 'node-1', 100, 'expired', OLD_TS, OLD_TS, OLD_TS + 1, null);
    insertRes.run('res-prunable-3', 'op-gone', 'partition', 'p1', 'p1', 'node-1', 100, 'released', OLD_TS, OLD_TS, OLD_TS + 2, OLD_TS);

    const owner = harness.createOwner({
      targetTables: [SYSTEM_TABLE_NAME.STORAGE_RESERVATIONS],
      batchSize: 2,
    });

    // Fail closed when replica_operations authority is unavailable.
    readFaults.set(SYSTEM_TABLE_NAME.REPLICA_OPERATIONS, {
      success: false,
      error: 'ops unavailable',
    });
    const blocked = await owner.runSweep();
    assert.equal(
      blocked.tables[SYSTEM_TABLE_NAME.STORAGE_RESERVATIONS].outcome,
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE,
    );
    assert.equal(readIds(db, SYSTEM_TABLE_NAME.STORAGE_RESERVATIONS, 'reservation_id').length, 6);

    // Restore authority: batchSize=2 deletes at most 2 per sweep.
    readFaults.delete(SYSTEM_TABLE_NAME.REPLICA_OPERATIONS);
    const sweep1 = await owner.runSweep();
    assert.equal(sweep1.tables[SYSTEM_TABLE_NAME.STORAGE_RESERVATIONS].deleted, 2);
    const sweep2 = await owner.runSweep();
    assert.equal(sweep2.tables[SYSTEM_TABLE_NAME.STORAGE_RESERVATIONS].deleted, 1);

    assert.deepEqual(
      readIds(db, SYSTEM_TABLE_NAME.STORAGE_RESERVATIONS, 'reservation_id'),
      ['res-active', 'res-fresh-released', 'res-live-op-ref'],
    );
  });

test('control_plane_publications keeps formation record, latest K epochs, latest PUBLISHED, and open rows',
  async (t) => {
    const harness = createSqliteRetentionHarness(t);
    const {db} = harness;

    const insertPub = db.prepare(
      'INSERT INTO control_plane_publications (publication_id, publication_kind, ' +
      'publication_epoch, publisher_node_id, published_active_node_ids, ' +
      'required_ack_node_ids, acknowledged_node_ids, status, created_at, updated_at, ' +
      'transition_history) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    // Cluster formation anchor MUST NEVER be pruned!
    insertPub.run(
      FORMATION_PUBLICATION_ID,
      FORMATION_PUBLICATION_KIND,
      0,
      'node-1',
      '[]',
      '[]',
      '[]',
      CONTROL_PLANE_PUBLICATION_STATUS.PUBLISHED,
      OLD_TS,
      OLD_TS,
      '[]',
    );
    // Epochs 1..6: epoch 1 superseded, epoch 2 open (protected!), epoch 3 latest PUBLISHED (protected!),
    // epochs 4..6 ABANDONED (top K=3 epochs).
    insertPub.run('pub-1', 'membership', 1, 'node-1', '[]', '[]', '[]', CONTROL_PLANE_PUBLICATION_STATUS.SUPERSEDED, OLD_TS, OLD_TS, '[]');
    insertPub.run('pub-2', 'membership', 2, 'node-1', '[]', '[]', '[]', CONTROL_PLANE_PUBLICATION_STATUS.OPEN, OLD_TS, OLD_TS, '[]');
    insertPub.run('pub-3', 'membership', 3, 'node-1', '[]', '[]', '[]', CONTROL_PLANE_PUBLICATION_STATUS.PUBLISHED, OLD_TS, OLD_TS, '[]');
    insertPub.run('pub-4', 'membership', 4, 'node-1', '[]', '[]', '[]', CONTROL_PLANE_PUBLICATION_STATUS.ABANDONED, OLD_TS, OLD_TS, '[]');
    insertPub.run('pub-5', 'membership', 5, 'node-1', '[]', '[]', '[]', CONTROL_PLANE_PUBLICATION_STATUS.ABANDONED, OLD_TS, OLD_TS, '[]');
    insertPub.run('pub-6', 'membership', 6, 'node-1', '[]', '[]', '[]', CONTROL_PLANE_PUBLICATION_STATUS.ABANDONED, OLD_TS, OLD_TS, '[]');
    // Another kind with 6 superseded/published rows to test bounded batchSize=2.
    for (let epoch = 1; epoch <= 6; epoch += 1) {
      const status = epoch === 6 ?
        CONTROL_PLANE_PUBLICATION_STATUS.PUBLISHED :
        CONTROL_PLANE_PUBLICATION_STATUS.SUPERSEDED;
      insertPub.run(`topo-${epoch}`, 'topology', epoch, 'node-1', '[]', '[]', '[]', status, OLD_TS, OLD_TS, '[]');
    }

    const owner = harness.createOwner({
      targetTables: [SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS],
      publicationRetainEpochs: 3,
      batchSize: 2,
    });

    const sweep1 = await owner.runSweep();
    assert.equal(sweep1.tables[SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS].deleted, 2);
    const sweep2 = await owner.runSweep();
    assert.equal(sweep2.tables[SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS].deleted, 2);
    const sweep3 = await owner.runSweep();
    assert.equal(sweep3.tables[SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS].deleted, 0);

    assert.deepEqual(
      readIds(db, SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS, 'publication_id'),
      [
        FORMATION_PUBLICATION_ID,
        'pub-2',
        'pub-3',
        'pub-4',
        'pub-5',
        'pub-6',
        'topo-4',
        'topo-5',
        'topo-6',
      ],
    );
  });

test('sql_transactions and participants obey TX1 while sql_write_operations prunes independently without reads',
  async (t) => {
    const harness = createSqliteRetentionHarness(t);
    const {db, readFaults, deleteLog} = harness;
    const {insertTx, insertParticipant, insertWriteOp} = prepareTxWorkloadStatements(db);

    // tx-settled: canonical TX1 COMMITTED + all participants COMMITTED + write SUCCEEDED -> PRUNABLE!
    const settledBytes = buildCanonicalTxRow(
      'tx-settled',
      ['t-p1'],
      PARTICIPANT_TRANSACTION_DECISION.COMMIT,
    );
    const settledPid = participantIdOf('tx-settled', 't-p1');
    insertTx.run(
      'tx-settled', 'sess-1', 'COMMITTED', 'explicit', 'FROZEN',
      settledBytes.participantSetText, '2pc', 1, 'COMMIT',
      settledBytes.decisionText, settledBytes.decisionDigest, OLD_TS, OLD_TS,
    );
    insertParticipant.run(settledPid, 'tx-settled', 't-p1', 'COMMITTED', OLD_TS, OLD_TS);
    insertWriteOp.run(
      'w-settled', 'tx-settled', 'INSERT', WRITE_OPERATION_STATUS.SUCCEEDED,
      'idem-1', 'hash-1', OLD_TS, OLD_TS,
    );

    // tx-elided: COMMITTED naming 2 participants, but 2nd participant row missing -> BLOCKED (B1)!
    const elidedBytes = buildCanonicalTxRow(
      'tx-elided',
      ['t-p1', 't-p2'],
      PARTICIPANT_TRANSACTION_DECISION.COMMIT,
    );
    const elidedPid1 = participantIdOf('tx-elided', 't-p1');
    insertTx.run(
      'tx-elided', 'sess-2', 'COMMITTED', 'explicit', 'FROZEN',
      elidedBytes.participantSetText, '2pc', 2, 'COMMIT',
      elidedBytes.decisionText, elidedBytes.decisionDigest, OLD_TS, OLD_TS,
    );
    insertParticipant.run(elidedPid1, 'tx-elided', 't-p1', 'COMMITTED', OLD_TS, OLD_TS);

    // tx-pending-write: canonical ROLLED_BACK IS pruned even with PENDING write op (A2 detached),
    // while w-pending stays protected and non-transactional failures prune independently!
    const pendingBytes = buildCanonicalTxRow(
      'tx-pending-write',
      ['t-p1'],
      PARTICIPANT_TRANSACTION_DECISION.ROLLBACK,
    );
    const pendingPid = participantIdOf('tx-pending-write', 't-p1');
    insertTx.run(
      'tx-pending-write', 'sess-3', 'ROLLED_BACK', 'explicit', 'FROZEN',
      pendingBytes.participantSetText, '2pc', 1, 'ROLLBACK',
      pendingBytes.decisionText, pendingBytes.decisionDigest, OLD_TS, OLD_TS,
    );
    insertParticipant.run(pendingPid, 'tx-pending-write', 't-p1', 'ROLLED_BACK', OLD_TS, OLD_TS);
    insertWriteOp.run('w-pending', 'tx-pending-write', 'INSERT', 'PENDING', 'idem-2', 'hash-2', OLD_TS, OLD_TS);
    insertWriteOp.run('w-nontx-failed', null, 'UPDATE', WRITE_OPERATION_STATUS.FAILED, 'idem-3', 'hash-3', OLD_TS, OLD_TS);
    insertWriteOp.run('w-fresh', null, 'UPDATE', WRITE_OPERATION_STATUS.FAILED, 'idem-4', 'hash-4', FRESH_TS, FRESH_TS);

    // tx-failed-rb: FAILED + ROLLBACK decision with FAILED participant -> NEVER pruned (B1)!
    const failedRbBytes = buildCanonicalTxRow(
      'tx-failed-rb',
      ['t-p1'],
      PARTICIPANT_TRANSACTION_DECISION.ROLLBACK,
    );
    const failedRbPid = participantIdOf('tx-failed-rb', 't-p1');
    insertTx.run(
      'tx-failed-rb', 'sess-4', 'FAILED', 'explicit', 'FROZEN',
      failedRbBytes.participantSetText, '2pc', 1, 'ROLLBACK',
      failedRbBytes.decisionText, failedRbBytes.decisionDigest, OLD_TS, OLD_TS,
    );
    insertParticipant.run(failedRbPid, 'tx-failed-rb', 't-p1', 'FAILED', OLD_TS, OLD_TS);
    // Standalone FAILED participant even without parent MUST NEVER be treated as discharged!
    insertParticipant.run('p-orphan-failed', 'tx-gone', 't-p1', 'FAILED', OLD_TS, OLD_TS);

    // tx-failed-open: FAILED + OPEN + frozen_participant_count=0 + participant_set_text -> NEVER pruned (B1)!
    insertTx.run(
      'tx-failed-open', 'sess-5', 'FAILED', 'explicit', 'OPEN',
      participantSetTextOf('tx-failed-open', ['t-p1']), '2pc', 0, null, null, null, OLD_TS, OLD_TS,
    );

    // tx-active: ACTIVE -> BLOCKED (along with its COMMITTED participant)!
    insertTx.run(
      'tx-active', 'sess-6', 'ACTIVE', 'explicit', 'OPEN',
      '[]', '2pc', 0, null, null, null, OLD_TS, OLD_TS,
    );
    insertParticipant.run('p-under-active', 'tx-active', 't-p1', 'COMMITTED', OLD_TS, OLD_TS);

    // Default order runs SQL_TRANSACTIONS BEFORE SQL_TRANSACTION_PARTICIPANTS and SQL_WRITE_OPERATIONS!
    const owner = harness.createOwner({
      targetTables: [
        SYSTEM_TABLE_NAME.SQL_TRANSACTIONS,
        SYSTEM_TABLE_NAME.SQL_TRANSACTION_PARTICIPANTS,
        SYSTEM_TABLE_NAME.SQL_WRITE_OPERATIONS,
      ],
    });

    // sql_transactions + participants fail closed on tx fault; sql_write_operations prunes independently!
    readFaults.set(SYSTEM_TABLE_NAME.SQL_TRANSACTIONS, {success: false, error: 'tx leader down'});
    const blocked = await owner.runSweep();
    assert.equal(
      blocked.tables[SYSTEM_TABLE_NAME.SQL_TRANSACTIONS].outcome,
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE,
    );
    assert.equal(
      blocked.tables[SYSTEM_TABLE_NAME.SQL_TRANSACTION_PARTICIPANTS].outcome,
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE,
    );
    assert.equal(
      blocked.tables[SYSTEM_TABLE_NAME.SQL_WRITE_OPERATIONS].outcome,
      RETENTION_TABLE_OUTCOME.PRUNED,
    );
    assert.equal(blocked.tables[SYSTEM_TABLE_NAME.SQL_WRITE_OPERATIONS].deleted, 2);
    assert.equal(readIds(db, SYSTEM_TABLE_NAME.SQL_TRANSACTIONS, 'transaction_id').length, 6);
    assert.deepEqual(
      readIds(db, SYSTEM_TABLE_NAME.SQL_WRITE_OPERATIONS, 'operation_id'),
      ['w-fresh', 'w-pending'],
    );

    readFaults.delete(SYSTEM_TABLE_NAME.SQL_TRANSACTIONS);
    deleteLog.length = 0;
    const sweep = await owner.runSweep();
    assert.equal(sweep.tables[SYSTEM_TABLE_NAME.SQL_TRANSACTIONS].deleted, 2);
    assert.equal(sweep.tables[SYSTEM_TABLE_NAME.SQL_TRANSACTION_PARTICIPANTS].deleted, 2);
    assert.equal(
      sweep.tables[SYSTEM_TABLE_NAME.SQL_WRITE_OPERATIONS].outcome,
      RETENTION_TABLE_OUTCOME.NO_CANDIDATES,
    );

    // Verify parent-before-child order and bounded DELETE on sql_write_operations.
    const sqlDeleteOrder = deleteLog.map((entry) => entry.sql);
    assert.match(sqlDeleteOrder[0], /^DELETE FROM sql_transactions\b/);
    assert.match(sqlDeleteOrder[1], /^DELETE FROM sql_transaction_participants\b/);
    assert.match(
      sqlDeleteOrder[2],
      /^DELETE FROM sql_write_operations\b[\s\S]*ORDER BY updated_at ASC, operation_id ASC LIMIT \?$/,
    );

    assert.deepEqual(
      readIds(db, SYSTEM_TABLE_NAME.SQL_TRANSACTIONS, 'transaction_id'),
      ['tx-active', 'tx-elided', 'tx-failed-open', 'tx-failed-rb'],
    );
    assert.deepEqual(
      readIds(db, SYSTEM_TABLE_NAME.SQL_TRANSACTION_PARTICIPANTS, 'participant_id'),
      [elidedPid1, 'p-orphan-failed', 'p-under-active', failedRbPid].sort(),
    );
    assert.deepEqual(
      readIds(db, SYSTEM_TABLE_NAME.SQL_WRITE_OPERATIONS, 'operation_id'),
      ['w-fresh', 'w-pending'],
    );
    assertZeroWriteOpReads(harness);
  });

test('schema_operations, schema_migration_partitions, and wasm_operations enforce terminal status and batch limits',
  async (t) => {
    const harness = createSqliteRetentionHarness(t);
    const {db, readFaults} = harness;

    const insertSchemaOp = prepareSchemaOpStatement(db);
    const addSchemaJob = (jobId, opType, tableName, status, ts, completedAt) => {
      insertSchemaOp.run(
        jobId, `wf-${jobId}`, `owner-${jobId}`, `idem-${jobId}`, opType, 'default',
        `default.${tableName}`, `tid-${tableName}`, tableName, 'CREATE TABLE t (id INT)',
        `hash-${jobId}`, status, 'done', '[]', '{}', ts, ts, completedAt,
      );
    };
    addSchemaJob('job-running', 'CREATE_TABLE', 't1', 'RUNNING', OLD_TS, null);
    addSchemaJob('job-fresh', 'CREATE_TABLE', 't2', 'SUCCEEDED', FRESH_TS, FRESH_TS);
    addSchemaJob('job-done-1', 'CREATE_TABLE', 't3', 'SUCCEEDED', OLD_TS, OLD_TS);
    addSchemaJob('job-done-2', 'DROP_TABLE', 't4', 'FAILED', OLD_TS, OLD_TS);

    const insertMigration = db.prepare(
      'INSERT INTO schema_migrations (migration_id, table_id, table_name, migration_type, ' +
      'source_schema, target_schema, status, current_stage, created_at, updated_at, ' +
      'completed_at, active_lane_key) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const insertMigPart = db.prepare(
      'INSERT INTO schema_migration_partitions (migration_id, partition_id, status, ' +
      'updated_at) VALUES (?, ?, ?, ?)',
    );
    insertMigration.run('mig-done', 'tid-orders', 'orders', 'alter', '{}', '{}', 'completed', 'done', OLD_TS, OLD_TS, OLD_TS, null);
    insertMigration.run('mig-active', 'tid-orders', 'orders', 'alter', '{}', '{}', 'dual_write', 'dual_write', OLD_TS, OLD_TS, null, 'lane-1');
    insertMigration.run('mig-lane-held', 'tid-orders', 'orders', 'alter', '{}', '{}', 'completed', 'done', OLD_TS, OLD_TS, OLD_TS, 'lane-2');
    insertMigPart.run('mig-done', 'orders-p1', 'dual_write', OLD_TS);
    insertMigPart.run('mig-active', 'orders-p1', 'dual_write', OLD_TS);
    insertMigPart.run('mig-lane-held', 'orders-p2', 'dual_write', OLD_TS);
    insertMigPart.run('mig-missing-parent', 'orders-p3', 'pending', OLD_TS);

    const insertWasmOp = db.prepare(
      'INSERT INTO wasm_operations (operation_id, tenant_id, command, state, created_at, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?)',
    );
    insertWasmOp.run('wasm-running', 'tenant-1', 'deploy', 'in_progress', OLD_TS, OLD_TS);
    insertWasmOp.run('wasm-fresh', 'tenant-1', 'deploy', 'completed', FRESH_TS, FRESH_TS);
    insertWasmOp.run('wasm-done-1', 'tenant-1', 'deploy', 'completed', OLD_TS, OLD_TS);
    insertWasmOp.run('wasm-done-2', 'tenant-1', 'deploy', 'failed', OLD_TS, OLD_TS);
    insertWasmOp.run('wasm-done-3', 'tenant-1', 'deploy', 'cancelled', OLD_TS, OLD_TS);

    const owner = harness.createOwner({
      targetTables: [
        SYSTEM_TABLE_NAME.SCHEMA_OPERATIONS,
        SYSTEM_TABLE_NAME.SCHEMA_MIGRATION_PARTITIONS,
        SYSTEM_TABLE_NAME.WASM_OPERATIONS,
      ],
      batchSize: 2,
    });

    // Fail closed on schema_migrations authority loss.
    readFaults.set(SYSTEM_TABLE_NAME.SCHEMA_MIGRATIONS, {success: false, error: 'migrations down'});
    const sweep1 = await owner.runSweep();
    assert.equal(sweep1.tables[SYSTEM_TABLE_NAME.SCHEMA_OPERATIONS].deleted, 2);
    assert.equal(
      sweep1.tables[SYSTEM_TABLE_NAME.SCHEMA_MIGRATION_PARTITIONS].outcome,
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE,
    );
    assert.equal(sweep1.tables[SYSTEM_TABLE_NAME.WASM_OPERATIONS].deleted, 2, 'batchSize=2 cap enforced');

    readFaults.delete(SYSTEM_TABLE_NAME.SCHEMA_MIGRATIONS);
    const sweep2 = await owner.runSweep();
    assert.equal(sweep2.tables[SYSTEM_TABLE_NAME.SCHEMA_MIGRATION_PARTITIONS].deleted, 1);
    assert.equal(sweep2.tables[SYSTEM_TABLE_NAME.WASM_OPERATIONS].deleted, 1);

    assert.deepEqual(
      readIds(db, SYSTEM_TABLE_NAME.SCHEMA_OPERATIONS, 'job_id'), ['job-fresh', 'job-running']);
    assert.deepEqual(
      readIds(db, SYSTEM_TABLE_NAME.SCHEMA_MIGRATION_PARTITIONS, 'migration_id'),
      ['mig-active', 'mig-lane-held', 'mig-missing-parent']);
    assert.deepEqual(
      readIds(db, SYSTEM_TABLE_NAME.WASM_OPERATIONS, 'operation_id'), ['wasm-fresh', 'wasm-running']);
    // A3.3: empty migration_id page must not construct invalid `IN ()` SQL.
    insertMigPart.run('', 'orders-p0', 'pending', OLD_TS - 1);
    const emptyMigOwner = harness.createOwner({
      targetTables: [SYSTEM_TABLE_NAME.SCHEMA_MIGRATION_PARTITIONS],
      batchSize: 1, maxScanPagesPerSweep: 1,
    });
    const emptyMigSweep = await emptyMigOwner.runSweep();
    assert.equal(emptyMigSweep.tables.schema_migration_partitions.outcome,
      RETENTION_TABLE_OUTCOME.NO_CANDIDATES);
  });

test('NodeOperationalRetentionLifecycle starts both retention owners and stops on NodeService shutdown',
  async (t) => {
    const harness = createSqliteRetentionHarness(t);
    const fakeNodeService = new EventEmitter();
    fakeNodeService.getTimeSource = () => harness.timeSource;

    const lifecycle = new NodeOperationalRetentionLifecycle({
      nodeService: fakeNodeService,
      controlPlaneSystemTableGateway: harness.gateway,
      cdcIntegrationService: harness.cdcIntegrationService,
      logger: QUIET_LOGGER,
    });

    assert.equal(OPERATIONAL_RETENTION_DEFAULT.BATCH_SIZE, 100);
    lifecycle.start();
    assert.equal(lifecycle.getStats().started, true);
    assert.equal(lifecycle.getStats().operationalTables.started, true);
    assert.equal(lifecycle.getStats().logs.initialized, true);
    assert.notEqual(lifecycle.logRetentionService.cleanupTimer, null);

    fakeNodeService.emit(NODE_SERVICE_EVENT.SHUTDOWN, 'node-1');
    assert.equal(lifecycle.getStats().started, false);
    assert.equal(lifecycle.getStats().operationalTables.stopped, true);
    assert.equal(lifecycle.getStats().logs.initialized, false);
    assert.equal(lifecycle.logRetentionService.cleanupTimer, null);
    assert.equal(lifecycle.logRetentionService.initialCleanupTimer, null);
  });

test('B4: replica_operations protects unclosed create_admission_state and SUPERSEDED create rows with live services',
  async (t) => {
    const harness = createSqliteRetentionHarness(t);
    const {db} = harness;
    insertPartition(db, 'live-p1');
    insertService(db, 'svc-superseded-add', {
      replica_id: 'superseded-add-r1',
      status: 'provisioning',
    });

    insertReplicaOp(db, 'op-admission-materialized', {
      type: OperationType.ADD,
      workflow_step: WORKFLOW_STEP.FAILED,
      status: ReplicaStatus.FAILED,
      completed_at: OLD_TS,
      create_admission_state: CREATE_ADMISSION_STATE.MATERIALIZED,
    });
    insertReplicaOp(db, 'op-admission-closed', {
      type: OperationType.ADD,
      workflow_step: WORKFLOW_STEP.FAILED,
      status: ReplicaStatus.FAILED,
      completed_at: OLD_TS,
      create_admission_state: CREATE_ADMISSION_STATE.CLOSED,
    });
    insertReplicaOp(db, 'op-superseded-add-live-svc', {
      type: OperationType.ADD,
      replica_id: 'superseded-add-r1',
      workflow_step: WORKFLOW_STEP.SUPERSEDED,
      status: ReplicaStatus.FAILED,
      completed_at: OLD_TS,
    });
    insertReplicaOp(db, 'op-superseded-add-pure', {
      type: OperationType.ADD,
      replica_id: 'superseded-add-r1',
      workflow_step: WORKFLOW_STEP.SUPERSEDED,
      status: REPLICA_OPERATION_SUPERSEDED_STATUS,
      completed_at: OLD_TS,
    });

    const owner = harness.createOwner({
      targetTables: [SYSTEM_TABLE_NAME.REPLICA_OPERATIONS],
    });
    const sweep1 = await owner.runSweep();
    assert.equal(sweep1.tables[SYSTEM_TABLE_NAME.REPLICA_OPERATIONS].deleted, 1);
    assert.deepEqual(
      readIds(db, SYSTEM_TABLE_NAME.REPLICA_OPERATIONS, 'operation_id'),
      [
        'op-admission-materialized',
        'op-superseded-add-live-svc',
        'op-superseded-add-pure',
      ],
    );

    // Closing create_admission_state and removing live service unlocks deletion.
    db.prepare(
      'UPDATE replica_operations SET create_admission_state = ? WHERE operation_id = ?',
    ).run(CREATE_ADMISSION_STATE.CLOSED, 'op-admission-materialized');
    db.prepare('DELETE FROM services WHERE service_id = ?').run('svc-superseded-add');

    const sweep2 = await owner.runSweep();
    assert.equal(sweep2.tables[SYSTEM_TABLE_NAME.REPLICA_OPERATIONS].deleted, 2);
    assert.deepEqual(
      readIds(db, SYSTEM_TABLE_NAME.REPLICA_OPERATIONS, 'operation_id'),
      ['op-superseded-add-pure'],
    );
  });

test('B3: schema_operations protects SUCCEEDED rows for incomplete GSIs and fails closed when indices is unavailable',
  async (t) => {
    const harness = createSqliteRetentionHarness(t);
    const {db, readFaults} = harness;

    const insertIndex = db.prepare(
      'INSERT INTO indices (index_id, table_id, table_name, index_name, column_names, ' +
      'is_global, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)',
    );
    insertIndex.run(
      'idx-1', 'tbl-orders', 'orders', 'idx_email', '["email"]',
      GLOBAL_INDEX_STATE.BACKFILLING, OLD_TS, OLD_TS,
    );
    insertIndex.run(
      'idx-2', 'tbl-orders', 'orders', 'idx_status', '["status"]',
      GLOBAL_INDEX_STATE.CREATING, OLD_TS, OLD_TS,
    );
    insertIndex.run(
      'idx-3', 'tbl-orders', 'orders', 'idx_created', '["created_at"]',
      GLOBAL_INDEX_STATE.READ_WRITE, OLD_TS, OLD_TS,
    );

    const insertSchemaOp = prepareSchemaOpStatement(db);
    const addJob = (jobId, tableName, identityKey, status) => {
      insertSchemaOp.run(
        jobId, `wf-${jobId}`, `owner-${jobId}`, `idem-${jobId}`, 'CREATE_TABLE', 'global',
        identityKey, `tid-${jobId}`, tableName, '{}', `hash-${jobId}`,
        status, 'SUCCEEDED', '[]', '{}', OLD_TS, OLD_TS, OLD_TS,
      );
    };
    addJob('job-gsi-backfill', '__idx_orders_idx_email', 'global.__idx_orders_idx_email', 'SUCCEEDED');
    addJob('job-gsi-creating-gen2', 'other_alias', 'global.__idx_orders_idx_status:gen-2', 'SUCCEEDED');
    addJob('job-gsi-ready', '__idx_orders_idx_created', 'global.__idx_orders_idx_created', 'SUCCEEDED');

    const owner = harness.createOwner({
      targetTables: [SYSTEM_TABLE_NAME.SCHEMA_OPERATIONS],
    });

    // Fail closed when indices authority is unavailable!
    readFaults.set(SYSTEM_TABLE_NAME.INDICES, {success: false, error: 'indices leader down'});
    const blocked = await owner.runSweep();
    assert.equal(
      blocked.tables[SYSTEM_TABLE_NAME.SCHEMA_OPERATIONS].outcome,
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE,
    );
    assert.equal(readIds(db, SYSTEM_TABLE_NAME.SCHEMA_OPERATIONS, 'job_id').length, 3);

    // Restore indices authority: only READ_WRITE GSI job is pruned; BACKFILLING + CREATING protected!
    readFaults.delete(SYSTEM_TABLE_NAME.INDICES);
    const sweep1 = await owner.runSweep();
    assert.equal(sweep1.tables[SYSTEM_TABLE_NAME.SCHEMA_OPERATIONS].deleted, 1);
    assert.deepEqual(
      readIds(db, SYSTEM_TABLE_NAME.SCHEMA_OPERATIONS, 'job_id'),
      ['job-gsi-backfill', 'job-gsi-creating-gen2'],
    );

    // Completing backfill to READ_WRITE unlocks pruning on the next sweep!
    db.prepare('UPDATE indices SET state = ? WHERE index_id = ?').run(
      GLOBAL_INDEX_STATE.READ_WRITE,
      'idx-1',
    );
    const sweep2 = await owner.runSweep();
    assert.equal(sweep2.tables[SYSTEM_TABLE_NAME.SCHEMA_OPERATIONS].deleted, 1);
    assert.deepEqual(
      readIds(db, SYSTEM_TABLE_NAME.SCHEMA_OPERATIONS, 'job_id'),
      ['job-gsi-creating-gen2'],
    );
  });

test('B5: avoids head-of-line stalls across sweeps and commits cursors only to last processed/deleted row',
  async (t) => {
    const harness = createSqliteRetentionHarness(t);
    const {db, deleteFaults} = harness;
    insertPartition(db, 'live-p1');

    // 1. control_plane_publications: 2 older OPEN rows ahead of older SUPERSEDED rows below floorEpoch.
    const insertPub = db.prepare(
      'INSERT INTO control_plane_publications (publication_id, publication_kind, ' +
      'publication_epoch, publisher_node_id, published_active_node_ids, ' +
      'required_ack_node_ids, acknowledged_node_ids, status, created_at, updated_at, ' +
      'transition_history) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    insertPub.run('pub-open-1', 'membership', 1, 'node-1', '[]', '[]', '[]', CONTROL_PLANE_PUBLICATION_STATUS.OPEN, OLD_TS, OLD_TS, '[]');
    insertPub.run('pub-open-2', 'membership', 2, 'node-1', '[]', '[]', '[]', CONTROL_PLANE_PUBLICATION_STATUS.OPEN, OLD_TS, OLD_TS, '[]');
    insertPub.run('pub-sup-3', 'membership', 3, 'node-1', '[]', '[]', '[]', CONTROL_PLANE_PUBLICATION_STATUS.SUPERSEDED, OLD_TS, OLD_TS, '[]');
    insertPub.run('pub-sup-4', 'membership', 4, 'node-1', '[]', '[]', '[]', CONTROL_PLANE_PUBLICATION_STATUS.SUPERSEDED, OLD_TS, OLD_TS, '[]');
    insertPub.run('pub-top-5', 'membership', 5, 'node-1', '[]', '[]', '[]', CONTROL_PLANE_PUBLICATION_STATUS.PUBLISHED, OLD_TS, OLD_TS, '[]');

    // 2. storage_reservations: 2 older protected rows ahead of 2 prunable rows with batchSize=2, maxScanPagesPerSweep=1.
    insertReplicaOp(db, 'op-inflight', {
      type: OperationType.ADD,
      workflow_step: WORKFLOW_STEP.CREATING,
      status: ReplicaStatus.CREATING,
      completed_at: null,
    });
    const insertRes = db.prepare(
      'INSERT INTO storage_reservations (reservation_id, operation_id, entity_type, ' +
      'entity_id, partition_id, target_node_id, estimated_bytes, status, expires_at, ' +
      'created_at, updated_at, released_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    insertRes.run('res-prot-1', 'op-inflight', 'partition', 'p1', 'p1', 'node-1', 100, 'expired', OLD_TS, OLD_TS, OLD_TS + 1, null);
    insertRes.run('res-prot-2', 'op-inflight', 'partition', 'p1', 'p1', 'node-1', 100, 'expired', OLD_TS, OLD_TS, OLD_TS + 2, null);
    insertRes.run('res-ok-3', 'op-gone', 'partition', 'p1', 'p1', 'node-1', 100, 'released', OLD_TS, OLD_TS, OLD_TS + 3, OLD_TS);
    insertRes.run('res-ok-4', 'op-gone', 'partition', 'p1', 'p1', 'node-1', 100, 'released', OLD_TS, OLD_TS, OLD_TS + 4, OLD_TS);

    const holOwner = harness.createOwner({
      targetTables: [
        SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS,
        SYSTEM_TABLE_NAME.STORAGE_RESERVATIONS,
      ],
      publicationRetainEpochs: 1,
      batchSize: 2,
      maxScanPagesPerSweep: 1,
    });
    const s1 = await holOwner.runSweep();
    assert.equal(s1.tables[SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS].deleted, 2, 'SQL status filter bypasses older OPEN publications immediately');
    assert.equal(s1.tables[SYSTEM_TABLE_NAME.STORAGE_RESERVATIONS].deleted, 0, 'sweep 1 advances reservation cursor past 2 older protected rows');
    const s2 = await holOwner.runSweep();
    assert.equal(s2.tables[SYSTEM_TABLE_NAME.STORAGE_RESERVATIONS].deleted, 2, 'sweep 2 resumes from cursor and prunes rows behind protected head');

    // 3. Mid-page truncation & delete-failure exact cursor witness on replica_operations!
    insertReplicaOp(db, 'op-1-prot', {
      type: OperationType.ADD,
      partition_id: 'live-p1',
      workflow_step: WORKFLOW_STEP.ACTIVE,
      status: ReplicaStatus.ACTIVE,
      completed_at: OLD_TS + 10,
      steps_history: FOUNDING_STEPS_HISTORY,
    });
    insertReplicaOp(db, 'op-2-ok', {
      type: OperationType.REMOVE,
      workflow_step: WORKFLOW_STEP.REMOVED,
      status: ReplicaStatus.REMOVED,
      completed_at: OLD_TS + 11,
    });
    insertReplicaOp(db, 'op-3-ok', {
      type: OperationType.REMOVE,
      workflow_step: WORKFLOW_STEP.REMOVED,
      status: ReplicaStatus.REMOVED,
      completed_at: OLD_TS + 12,
    });
    insertReplicaOp(db, 'op-4-tail', {
      type: OperationType.REMOVE,
      workflow_step: WORKFLOW_STEP.REMOVED,
      status: ReplicaStatus.REMOVED,
      completed_at: OLD_TS + 13,
    });

    const cursorOwner = harness.createOwner({
      targetTables: [SYSTEM_TABLE_NAME.REPLICA_OPERATIONS],
      batchSize: 2,
      maxScanPagesPerSweep: 4,
    });

    // Inject delete failure on op-3-ok -> cursor MUST NOT advance past op-3-ok!
    deleteFaults.set(SYSTEM_TABLE_NAME.REPLICA_OPERATIONS, ({whereClause}) => {
      if (whereClause.operation_id === 'op-3-ok') {
        return {success: false, error: 'transient delete failure'};
      }
      return null;
    });
    const failedSweep = await cursorOwner.runSweep();
    assert.equal(
      failedSweep.tables[SYSTEM_TABLE_NAME.REPLICA_OPERATIONS].outcome,
      RETENTION_TABLE_OUTCOME.FAILED,
    );
    assert.equal(
      cursorOwner.getTableCursor(SYSTEM_TABLE_NAME.REPLICA_OPERATIONS),
      null,
      'cursor must NOT advance when delete fails mid-batch',
    );

    // Clear fault: sweep truncates mid-page after op-3-ok (op-2-ok already gone -> deletes op-3-ok + op-4-tail)!
    // Add one more row op-5-after-tail so page 1 truncates after op-4-tail!
    insertReplicaOp(db, 'op-5-after-tail', {
      type: OperationType.REMOVE,
      workflow_step: WORKFLOW_STEP.REMOVED,
      status: ReplicaStatus.REMOVED,
      completed_at: OLD_TS + 14,
    });
    deleteFaults.delete(SYSTEM_TABLE_NAME.REPLICA_OPERATIONS);
    const truncSweep = await cursorOwner.runSweep();
    assert.equal(truncSweep.tables[SYSTEM_TABLE_NAME.REPLICA_OPERATIONS].deleted, 2);
    assert.deepEqual(
      cursorOwner.getTableCursor(SYSTEM_TABLE_NAME.REPLICA_OPERATIONS),
      {completedAt: OLD_TS + 13, operationId: 'op-4-tail'},
      'mid-page truncation must set cursor to last processed row (op-4-tail), NOT skip op-5-after-tail',
    );

    const nextSweep = await cursorOwner.runSweep();
    assert.equal(nextSweep.tables[SYSTEM_TABLE_NAME.REPLICA_OPERATIONS].deleted, 1);
    assert.deepEqual(
      readIds(db, SYSTEM_TABLE_NAME.REPLICA_OPERATIONS, 'operation_id'),
      ['op-1-prot', 'op-inflight'],
    );
  });

test('B5: workload tables advance keyset cursors past protected older head rows without stalling',
  async (t) => {
    const harness = createSqliteRetentionHarness(t);
    const {db, readFaults} = harness;
    const {insertTx, insertParticipant: insertPart, insertWriteOp} =
      prepareTxWorkloadStatements(db);
    const insertSchemaOp = prepareSchemaOpStatement(db);

    // 1. sql_transactions: 2 protected COMMITTED rows (missing participant discharge) ahead of 1 prunable row.
    for (const [id, ts] of [['tx-prot-1', OLD_TS + 1], ['tx-prot-2', OLD_TS + 2]]) {
      const b = buildCanonicalTxRow(id, ['p-missing'], PARTICIPANT_TRANSACTION_DECISION.COMMIT);
      insertTx.run(
        id, 's1', 'COMMITTED', 'explicit', 'FROZEN', b.participantSetText, '2pc', 1,
        'COMMIT', b.decisionText, b.decisionDigest, OLD_TS, ts,
      );
    }
    const okBytes = buildCanonicalTxRow('tx-ok-3', ['p-ok-3'], PARTICIPANT_TRANSACTION_DECISION.COMMIT);
    const okPid = participantIdOf('tx-ok-3', 'p-ok-3');
    insertTx.run(
      'tx-ok-3', 's1', 'COMMITTED', 'explicit', 'FROZEN', okBytes.participantSetText, '2pc', 1,
      'COMMIT', okBytes.decisionText, okBytes.decisionDigest, OLD_TS, OLD_TS + 3,
    );

    // 2. sql_transaction_participants: 2 protected rows (live parents) ahead of 2 prunable rows.
    insertPart.run('part-prot-1', 'tx-prot-1', 'p-live', 'COMMITTED', OLD_TS, OLD_TS + 1);
    insertPart.run('part-prot-2', 'tx-prot-2', 'p-live', 'COMMITTED', OLD_TS, OLD_TS + 2);
    insertPart.run('part-ok-3', 'tx-absent', 'p-old', 'COMMITTED', OLD_TS, OLD_TS + 3);
    insertPart.run(okPid, 'tx-ok-3', 'p-ok-3', 'COMMITTED', OLD_TS, OLD_TS + 4);

    // 3. sql_write_operations: older PENDING + FRESH + 3 eligible rows pruned by (updated_at, operation_id) LIMIT 2.
    insertWriteOp.run('wop-pending', null, 'INSERT', 'PENDING', 'i0', 'h0', OLD_TS, OLD_TS + 1);
    insertWriteOp.run('wop-fresh', null, 'INSERT', WRITE_OPERATION_STATUS.FAILED, 'if', 'hf', FRESH_TS, FRESH_TS);
    insertWriteOp.run('wop-ok-1', null, 'INSERT', WRITE_OPERATION_STATUS.FAILED, 'i1', 'h1', OLD_TS, OLD_TS + 2);
    insertWriteOp.run('wop-ok-2', null, 'INSERT', WRITE_OPERATION_STATUS.SUCCEEDED, 'i2', 'h2', OLD_TS, OLD_TS + 3);
    insertWriteOp.run('wop-ok-3', null, 'INSERT', WRITE_OPERATION_STATUS.FAILED, 'i3', 'h3', OLD_TS, OLD_TS + 3);

    // 4. schema_operations: 2 protected BACKFILLING GSI rows ahead of 1 prunable row.
    db.prepare(
      'INSERT INTO indices (index_id, table_id, table_name, index_name, column_names, ' +
      'is_unique, is_global, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 1, ?, ?, ?)',
    ).run('idx-hol', 't1', 'orders', 'idx_hol', '["c"]', GLOBAL_INDEX_STATE.BACKFILLING, OLD_TS, OLD_TS);
    for (const [id, tbl, ts] of [
      ['job-prot-1', '__idx_orders_idx_hol', OLD_TS + 1],
      ['job-prot-2', '__idx_orders_idx_hol', OLD_TS + 2],
      ['job-ok-3', 'regular_table', OLD_TS + 3],
    ]) {
      insertSchemaOp.run(
        id, `wf-${id}`, `owner-${id}`, `idem-${id}`, 'CREATE_TABLE', 'global',
        `global.${tbl}:${id}`, `tid-${id}`, tbl, '{}', `h-${id}`, 'SUCCEEDED', 'SUCCEEDED',
        '[]', '{}', OLD_TS, ts, ts);
    }

    // A3.2: page > 0 read failure with 0 collected rows reports SKIPPED_AUTHORITY_UNAVAILABLE & holds cursor.
    readFaults.set(SYSTEM_TABLE_NAME.SQL_TRANSACTIONS, ({sql}) => (
      sql.includes('transaction_id > ?') ? {success: false, error: 'page 1 unavailable'} : null
    ));
    const page1Owner = harness.createOwner({
      targetTables: [SYSTEM_TABLE_NAME.SQL_TRANSACTIONS], batchSize: 2, maxScanPagesPerSweep: 2,
    });
    const page1Fail = await page1Owner.runSweep();
    assert.equal(page1Fail.tables.sql_transactions.outcome,
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE);
    assert.equal(page1Owner.getTableCursor(SYSTEM_TABLE_NAME.SQL_TRANSACTIONS), null);
    readFaults.delete(SYSTEM_TABLE_NAME.SQL_TRANSACTIONS);

    const owner = harness.createOwner({
      targetTables: [
        SYSTEM_TABLE_NAME.SQL_TRANSACTIONS, SYSTEM_TABLE_NAME.SQL_TRANSACTION_PARTICIPANTS,
        SYSTEM_TABLE_NAME.SQL_WRITE_OPERATIONS, SYSTEM_TABLE_NAME.SCHEMA_OPERATIONS,
      ],
      batchSize: 2, maxScanPagesPerSweep: 1,
    });

    // Sweep 1 advances cursors past protected heads; sql_write_operations prunes 2 oldest eligible directly.
    const s1 = await owner.runSweep();
    assert.deepEqual(
      [s1.tables.sql_transactions.deleted, s1.tables.sql_transaction_participants.deleted,
        s1.tables.sql_write_operations.deleted, s1.tables.schema_operations.deleted], [0, 0, 2, 0]);
    assert.deepEqual(readIds(db, SYSTEM_TABLE_NAME.SQL_WRITE_OPERATIONS, 'operation_id'),
      ['wop-fresh', 'wop-ok-3', 'wop-pending']);

    // Sweep 2 resumes from cursors and deletes the 3rd eligible write op; sweep 3 reports NO_CANDIDATES.
    const s2 = await owner.runSweep();
    assert.deepEqual(
      [s2.tables.sql_transactions.deleted, s2.tables.sql_transaction_participants.deleted,
        s2.tables.sql_write_operations.deleted, s2.tables.schema_operations.deleted], [1, 2, 1, 1]);
    assert.deepEqual(readIds(db, SYSTEM_TABLE_NAME.SQL_TRANSACTIONS, 'transaction_id'), ['tx-prot-1', 'tx-prot-2']);
    assert.deepEqual(readIds(db, SYSTEM_TABLE_NAME.SQL_TRANSACTION_PARTICIPANTS, 'participant_id'), ['part-prot-1', 'part-prot-2']);
    assert.deepEqual(readIds(db, SYSTEM_TABLE_NAME.SQL_WRITE_OPERATIONS, 'operation_id'), ['wop-fresh', 'wop-pending']);
    assert.deepEqual(readIds(db, SYSTEM_TABLE_NAME.SCHEMA_OPERATIONS, 'job_id'), ['job-prot-1', 'job-prot-2']);

    const s3 = await owner.runSweep();
    assert.equal(s3.tables.sql_write_operations.outcome, RETENTION_TABLE_OUTCOME.NO_CANDIDATES);
    assertZeroWriteOpReads(harness);
  });
