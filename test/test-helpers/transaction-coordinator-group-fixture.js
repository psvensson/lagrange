/**
 * The integrated TX1 fixture (quest replicated-transaction-decision-and-apply,
 * design revision 10, sections 10.2 and 11): the real SQLQueryEngine and its
 * DistributedTransactionCoordinator drive a real three-replica rs-raft
 * participant group (production PartitionService replicas on the WASM core,
 * one database file each, admitted the way production admits them,
 * partition-admitted-group-fixture.js) over the group's own transport, with
 * participant transaction admission enabled through the participant's
 * production entry point (the cutover sequence's caller, design 0.0.13).
 *
 * The coordinator uses transaction-persistence-gateway.js, a double backed
 * by one in-memory SQLite store with production schemas and mutation SQL.
 * A reconstructed engine uses activateDistributedTransactionRecovery over
 * those retained rows; it is not a new process or a replicated coordinator
 * store. Holds suspend exact persistence continuations, not operating-system
 * processes. Participant state is read independently from three real files.
 *
 * Routing rows are the cache's: the engine routes to the replica the cache
 * names leader, and is redirected by the participant's typed not-leader
 * answer after the group's leadership moves.
 */
import Database from 'better-sqlite3';
import assert from 'node:assert/strict';
import path from 'node:path';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {
  SERVICE_STATUS,
  SERVICE_TYPE,
  TABLES,
} from '../../src/constants/index.js';
import {CDCOperation, PartitionService} from
  '../../src/partition/partition-service.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {RAFT_LEADERSHIP_TRANSFER_SUCCESSOR} from
  '../../src/raft/raft-operation-port-constants.js';
import {RaftRsDurableStore} from '../../src/raft/raft-rs-durable-store.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {formAdmittedGroup} from '../partition/partition-admitted-group-fixture.js';
import {CDC_TABLE} from './participant-transaction-fixture.js';
import {attachPartitionReleaseOwners} from '../partition/partition-release-fixture.js';
import {withFoundingStamp} from '../partition/partition-founding-stamp.js';
import {turnChainValue} from '../../src/raft/raft-rs-turn-answer.js';
import {createTransactionPersistenceGateway} from
  './transaction-persistence-gateway.js';
import {coordinatorReplicaOf, hostedCoordinatorReplicasOf} from
  './coordinator-table-replica-fixture.js';

import {createCommittedServeEligibilityOwner} from '../control-plane/serve-eligibility-test-support.js';
// A CDC-carrying table: the TX1 witnesses measure the committed decision's
// CDC obligation, which only a propagated table owes (owner decision D2).
const GROUP_TABLE = CDC_TABLE;
const GROUP_SCHEMA = Object.freeze({columns: [
  {name: 'id', type: 'TEXT', primaryKey: true},
  {name: 'value', type: 'TEXT'},
  {name: 'group_id', type: 'TEXT GENERATED ALWAYS AS (id) VIRTUAL'},
]});
const GROUP_BUDGET_MS = 20000;
const COORDINATOR_NODE_ID = 'tx1-coordinator-node';
const RAFT_TIMING = Object.freeze({heartbeatIntervalMs: 20,
  electionTimeoutMinMs: 150, electionTimeoutMaxMs: 300});
const COORDINATOR_TABLES = Object.freeze([
  TABLES.SQL_TRANSACTIONS,
  TABLES.SQL_TRANSACTION_PARTICIPANTS,
  TABLES.SQL_WRITE_OPERATIONS,
]);

function initializeGroupEnvironment(nodeId) {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({node: {id: nodeId},
    raft: RAFT_TIMING});
  LoggingService.getInstance().initialize({level: 'fatal'});
}

function readReplica(dbPath, read) {
  const db = new Database(dbPath, {readonly: true});
  try {
    return read(db);
  } finally {
    db.close();
  }
}

/**
 * A hold on one coordinator persistence write: the first mutation the
 * predicate matches waits until release() - forever when release is never
 * called (its coordinator process stops there); `reached` settles with that
 * mutation. When a status predicate matches a mutation that also records a
 * decision (the atomic decision + COMMITTING/ROLLING_BACK update), the hold
 * fires after the durable row is written and before submitMutation returns to
 * the coordinator, so the decision is durable before fan-out is suspended.
 * @param {Function} predicate - (mutation) => boolean.
 * @return {Object} {beforeMutation, afterMutation, reached, release, isHeld}.
 */
function createPersistenceHold(predicate) {
  let held = false;
  let signal;
  let release;
  const reached = new Promise((resolve) => {
    signal = resolve;
  });
  const released = new Promise((resolve) => {
    release = resolve;
  });
  const shouldHoldAfterMutation = (mutation) =>
    predicate !== isDecisionWrite && isDecisionWrite(mutation);
  return {
    reached,
    release: () => release(),
    isHeld: () => held,
    async beforeMutation(mutation) {
      if (held || shouldHoldAfterMutation(mutation) || !predicate(mutation)) {
        return;
      }
      held = true;
      signal(mutation);
      await released;
    },
    async afterMutation(mutation) {
      if (held || !shouldHoldAfterMutation(mutation) || !predicate(mutation)) {
        return;
      }
      held = true;
      signal(mutation);
      await released;
    },
  };
}

/**
 * Whether a mutation writes the transaction row's status.
 * @param {string} status - The status.
 * @return {Function} The predicate.
 */
function statusWriteOf(status) {
  return (mutation) => mutation.tableName === TABLES.SQL_TRANSACTIONS &&
    mutation.data?.status === status;
}

/**
 * Whether a mutation records a transaction decision.
 * @param {Object} mutation - The mutation.
 * @return {boolean}
 */
function isDecisionWrite(mutation) {
  return mutation.tableName === TABLES.SQL_TRANSACTIONS &&
    typeof mutation.data?.decision === 'string';
}

/**
 * Whether a mutation writes a participant row with `status` (the coordinator
 * persists each participant after its answer: PREPARED retains the PREPARE
 * evidence, COMMITTED records a COMMIT answered).
 * @param {string} status - The participant status.
 * @return {Function} The predicate.
 */
function participantWriteOf(status) {
  return (mutation) =>
    mutation.tableName === TABLES.SQL_TRANSACTION_PARTICIPANTS &&
    (mutation.row?.status === status ||
      (Array.isArray(mutation.rows) &&
        mutation.rows.some((row) => row?.status === status)));
}

function routingRowsOf(group, members, partitionId, leaderReplicaId) {
  return members.map(([replicaId, nodeId]) => ({
    service_id: replicaId,
    replica_id: replicaId,
    partition_id: partitionId,
    service_type: SERVICE_TYPE.PARTITION,
    node_id: nodeId,
    status: SERVICE_STATUS.ACTIVE,
    address: group.addressOf([replicaId, nodeId]),
    raft_role: replicaId === leaderReplicaId ? RAFT_ROLE.LEADER :
      RAFT_ROLE.FOLLOWER,
  }));
}

function createCoordinatorGateway(store, hold) {
  const gateway = createTransactionPersistenceGateway({db: store,
    beforeMutation: hold?.beforeMutation});
  if (typeof hold?.afterMutation === 'function') {
    const submitMutation = gateway.submitMutation.bind(gateway);
    gateway.submitMutation = async (mutation, mutationOptions = {}) => {
      const result = await submitMutation(mutation, mutationOptions);
      if (result?.success === true) {
        await hold.afterMutation(mutation, mutationOptions);
      }
      return result;
    };
  }
  return gateway;
}

function installPreparedParticipantHoldHook(engine, hold) {
  if (typeof hold?.beforeMutation !== 'function') return;
  const persistParticipantRow =
    engine.persistDistributedTransactionParticipantRow.bind(engine);
  engine.persistDistributedTransactionParticipantRow = async (record) => {
    if (record?.status === 'PREPARED') {
      await hold.beforeMutation({
        tableName: TABLES.SQL_TRANSACTION_PARTICIPANTS,
        row: {
          participant_id: record.participantId,
          transaction_id: record.transactionId,
          partition_id: record.partitionId,
          status: record.status,
        },
      });
    }
    return persistParticipantRow(record);
  };
}

/**
 * Form the group and run `body` with the fixture's context.
 * @param {string} name - Names the partition (and its table).
 * @param {Function} body - async (ctx) => result.
 * @return {Promise<*>} What body returned.
 */
async function withTransactionGroup(name, body) {
  initializeGroupEnvironment(COORDINATOR_NODE_ID);
  const partitionId = `${name}-p1`;
  const members = [1, 2, 3].map((index) =>
    [`${partitionId}-r${index}`, `${name}-node-${index}`]);
  const tableRow = {table_id: GROUP_TABLE, table_name: GROUP_TABLE,
    active_partition_version: 1, schema: JSON.stringify(GROUP_SCHEMA),
    partition_key: 'id', primary_key: 'id'};
  const partitionRow = {partition_id: partitionId, table_id: GROUP_TABLE,
    table_name: GROUP_TABLE, partition_key_start: null,
    partition_key_end: null, partition_version: 1, state: 'NORMAL',
    replica_count: members.length, leader_node_id: members[0][1]};
  const group = await formAdmittedGroup({partitionId, members,
    tempPrefix: `tx1-coord-${name}-`, budgetMs: GROUP_BUDGET_MS,
    serviceOptions: {tableId: GROUP_TABLE, tableName: GROUP_TABLE,
      schema: GROUP_SCHEMA}});
  const engines = [];
  const store = new Database(':memory:');
  let releaseOwners;
  try {
    releaseOwners = await attachPartitionReleaseOwners(group.services, {
      directory: path.dirname(group.dbFileOf(members[0])),
      budgetMs: GROUP_BUDGET_MS,
    });
  } catch (error) {
    await group.dispose();
    store.close();
    throw error;
  }
  const ctx = {
    group,
    members,
    partitionId,
    table: GROUP_TABLE,
    store,
    services: () => group.services,
    leader: () => group.services.find((service) =>
      service.raft?.readStatus?.().role === RAFT_ROLE.LEADER) ?? null,
    /**
     * A coordinator: a new engine whose persistence is the shared durable
     * store (with an optional hold) and whose cache holds the routing rows.
     * A restarted coordinator (`recoverRows`) runs on the node that leads the
     * coordinator table: its local replica is the store itself, the source
     * its recovery discovers from (lever 1, 2026-11-28: no cache holds
     * coordinator rows). `localReplicas` are other coordinator-table replicas
     * this engine's node hosts (coordinator-table-replica-fixture.js);
     * `cacheRows` puts the durable coordinator rows into its cache, the input
     * a cache-fed discovery read before lever 1, which nothing reads now.
     * @param {Object} [options] - {hold, recoverRows, cacheRows,
     *   localReplicas, nowFn}.
     * @return {SQLQueryEngine} The engine.
     */
    createCoordinator(options = {}) {
      const cache = new SystemTableCache();
      cache.applySystemTableChange(TABLES.TABLES, CDCOperation.INSERT, tableRow);
      cache.applySystemTableChange(TABLES.PARTITIONS, CDCOperation.INSERT,
        partitionRow);
      for (const row of routingRowsOf(group, members, partitionId,
        members[0][0])) {
        cache.applySystemTableChange(TABLES.SERVICES, CDCOperation.INSERT, row);
      }
      const gateway = createCoordinatorGateway(store, options.hold);
      if (options.cacheRows === true) {
        for (const tableName of COORDINATOR_TABLES) {
          for (const row of gateway.rows(tableName)) {
            cache.applySystemTableChange(
              tableName,
              CDCOperation.INSERT,
              row,
            );
          }
        }
      }
      const engine = new SQLQueryEngine({
        controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
        systemCache: cache,
        messageRouter: group.services[0].transport,
        controlPlaneSystemTableGateway: gateway,
        nodeId: COORDINATOR_NODE_ID,
        autoStartDistributedTransactionRecovery: false,
        migrationAutoWire: false,
        unrefRetryDelayTimers: true,
        ...(options.localReplicas || options.recoverRows === true ? {
          cdcIntegrationService: hostedCoordinatorReplicasOf([
            ...(options.recoverRows === true ?
              [coordinatorReplicaOf(store, {leads: true})] : []),
            ...(options.localReplicas ?? [])])} : {}),
        ...(options.nowFn ? {nowFn: options.nowFn} : {})});
      engine.coordinatorStore = gateway;
      installPreparedParticipantHoldHook(engine, options.hold);
      engines.push(engine);
      return engine;
    },
    /**
     * Wait for every LIVE replica; stopped replicas retain deliberately stale
     * durable records until restart. A spent wait is a failure, never success.
     * @return {Promise<boolean>}
     */
    async settle() {
      const leader = ctx.leader();
      assert.ok(leader, 'settlement requires an actual consensus leader');
      const target = leader.raft.readStatus().commitIndex;
      const settled = await group.waitFor(() => members.every((member, index) =>
        group.services[index].isShutdown || ctx.appliedIndexOf(member) >= target));
      assert.equal(settled, true, 'every live replica must apply the committed prefix');
      return settled;
    },
    appliedIndexOf(member) {
      return readReplica(group.dbFileOf(member), (db) =>
        Number(RaftRsDurableStore.readAppliedIndexIn(db, partitionId)));
    },
    /**
     * What one replica durably holds for the transaction witnesses.
     * @param {Array} member - [replicaId, nodeId].
     * @return {Object} {rows, participants, generation, txopOutcomes}.
     */
    replicaState(member) {
      return readReplica(group.dbFileOf(member), (db) => ({
        rows: db.prepare(`SELECT id, value FROM ${GROUP_TABLE} ORDER BY id`)
          .all(),
        participants: db.prepare('SELECT transaction_id, participant_id, ' +
          'state, prepared_digest, prepare_index, prepare_term, decision, ' +
          'decision_digest FROM _participant_transactions ' +
          'ORDER BY transaction_id').all(),
        generation: db.prepare('SELECT generation FROM ' +
          '_partition_write_generation WHERE singleton = 1').get()
          ?.generation ?? null,
        txopOutcomes: db.prepare('SELECT COUNT(*) AS count FROM ' +
          '_partition_statement_outcomes WHERE entry_key LIKE ?')
          .get('txop:%').count,
      }));
    },
    replicaStates() {
      return members.map((member) => ctx.replicaState(member));
    },
    /**
     * Move the group's leadership to the replica at `index`.
     * @param {number} index - The successor's position.
     * @return {Promise<boolean>} Whether it leads now.
     */
    async transferLeadershipTo(index) {
      const from = ctx.leader();
      const to = group.services[index];
      if (from === to) {
        return true;
      }
      await turnChainValue(from.raft.transferLeadership({
        successor: RAFT_LEADERSHIP_TRANSFER_SUCCESSOR.NAMED,
        replicaIdentity: to.replicaId,
      }));
      return group.waitFor(() =>
        to.raft.readStatus().role === RAFT_ROLE.LEADER);
    },
    /**
     * Stop the replica at `index`; restart() reopens it on its own database.
     * @param {number} index - The replica's position.
     * @return {Promise<Function>} restart: async () => the new service.
     */
    async stopReplica(index) {
      const stopped = group.services[index];
      const member = members[index];
      await stopped.shutdown();
      return async () => {
        const restarted = new PartitionService(withFoundingStamp({
          tableId: GROUP_TABLE,
          tableName: GROUP_TABLE,
          schema: GROUP_SCHEMA,
          partitionId,
          replicaId: member[0],
          replicaIds: members.map(([replicaId]) => replicaId),
          peerAddresses: members.map(group.addressOf),
          nodeId: member[1],
          dbPath: group.dbFileOf(member),
          transport: stopped.transport,
          systemTableCache: stopped.systemTableCache,
        }));
        await restarted.initialize();
        group.services[index] = restarted;
        releaseOwners.host(restarted);
        return restarted;
      };
    },
  };
  try {
    for (const service of group.services) {
      service.systemTableCache.applySystemTableChange(TABLES.TABLES,
        CDCOperation.INSERT, tableRow);
    }
    await releaseOwners.release(partitionId);
    await ctx.settle();
    return await body(ctx);
  } finally {
    for (const engine of engines) {
      await engine.shutdown().catch(() => {});
    }
    await releaseOwners.dispose();
    await group.dispose();
    store.close();
  }
}

export {
  createPersistenceHold,
  isDecisionWrite,
  participantWriteOf,
  statusWriteOf,
  withTransactionGroup,
};
