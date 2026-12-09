// The production write surface the unknown-outcome witnesses drive: lone
// rs-raft leaders (one per table) or a three-replica group behind the real
// SQLQueryEngine, QueryExecutor, distributed write coordinator and the
// control-plane gateway; a runtime replacement is the runtime owner's
// setCoreFaultInjector trap on a group's light-Ready advance.
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

import {formAdmittedGroup} from '../partition/partition-admitted-group-fixture.js';
import {LOCAL_MACHINE_HOST_ID} from '../test-helpers/declared-node-host.js';
import {withFoundingStamp} from '../partition/partition-founding-stamp.js';
import {
  resumeFixtureParticipantAdmission,
  resumeFixtureParticipantGroupAdmission,
} from '../test-helpers/participant-transaction-fixture.js';
import {ConfigurationManager} from
  '../../src/config/configuration-manager.js';
import {TABLES} from '../../src/constants/index.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {seedTableRow, seedPartitionRow} from '../../src/bootstrap/seed-foundation-rows.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {
  CDCOperation,
  PartitionService,
} from '../../src/partition/partition-service.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {tuningOf} from '../../src/raft/raft-rs-runtime-tuning.js';
import {ROUTER_CONNECTION_CLOSED_ERROR_CODE} from
  '../../src/transport/transport-error-codes.js';
import {setCoreFaultInjector} from
  '../../src/raft/raft-rs-runtime-owner.js';
import {createControlPlaneRuntimeBundle} from
  '../../src/control-plane/control-plane-runtime-bundle.js';
import {CONTROL_PLANE_PHASE_SCOPE} from
  '../../src/control-plane/control-plane-system-table-gateway.js';
import {getSchemaByTableName} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {CDCIntegrationService} from '../../src/cdc/cdc-integration-service.js';
import {turnChainValue} from '../../src/raft/raft-rs-turn-answer.js';
import {RebalanceCoordinator} from
  '../../src/rebalancer/rebalance-coordinator.js';

import {createCommittedServeEligibilityOwner} from '../control-plane/serve-eligibility-test-support.js';
const TEMP_PREFIX = 'unknown-outcome-surface-';
const NODE_ID = 'uo-node';
const EXECUTOR_RETRY_DELAY_MS = 5;
// The executor budget of a delivery the trap outlasts.
const SPENT_BUDGET_MS = 600;
const SETTLE_BUDGET_MS = 8000;
const POLL_MS = 10;
const ADVANCE_APPEND = 'advance_append';
const TRAP_MESSAGE = 'unreachable';
const JOINER_ID = 'uo-joiner';
const USER_TABLE = 'uo_rows';
const COUNTER_TABLE = 'uo_counters';
const CASE_SENSITIVE_USER_TABLE = 'Logs';
const SURFACE_INSERT = `INSERT INTO ${USER_TABLE} (node_id, value) ` +
  'VALUES (?, ?)';
const GROUP_TIMING = Object.freeze({
  heartbeatIntervalMs: 20,
  electionTimeoutMinMs: 150,
  electionTimeoutMaxMs: 300,
});
const GROUP_BUDGET_MS = 10000;
const JOIN_WRITE_OPTIONS = Object.freeze({
  deliveryPriority: 'critical',
  phaseScope: CONTROL_PLANE_PHASE_SCOPE.JOIN,
});

function quietEnvironment(raft = {}) {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({node: {id: NODE_ID}, raft});
  LoggingService.getInstance().initialize({level: 'fatal'});
}

function resetEnvironment() {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, budgetMs = SETTLE_BUDGET_MS) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return true;
    }
    await sleep(POLL_MS);
  }
  return false;
}

// Every row a query reads, as an independent reader sees it.
function selectRows(dbPath, sql, params = []) {
  const independent = new Database(dbPath, {readonly: true});
  try {
    return independent.prepare(sql).all(...params);
  } finally {
    independent.close();
  }
}

function rowsOf(dbPath, table, keyColumn) {
  return selectRows(dbPath, `SELECT ${keyColumn} AS k FROM ${table}`)
    .map((row) => row.k);
}

// The partition schema of a table: a witness table's own columns, or a
// system table's real columns and key.
function partitionSchemaOf(table) {
  if (table === USER_TABLE) {
    return {tableName: table, columns: [
      {name: 'node_id', type: 'TEXT', primaryKey: true},
      {name: 'value', type: 'TEXT'},
    ]};
  }
  if (table === COUNTER_TABLE || table === CASE_SENSITIVE_USER_TABLE) {
    return {tableName: table, columns: [
      {name: 'id', type: 'TEXT', primaryKey: true},
      {name: 'n', type: 'INTEGER'},
    ]};
  }
  return getSchemaByTableName(table);
}

function keyOf(table) {
  return partitionSchemaOf(table).columns.find((column) => column.primaryKey)
    .name;
}

// A trap of the shared core on `groupId`'s light-Ready advance (after the
// write's entry is durable, before it commits), as a trapped WASM instance
// throws: `once` traps the next one; otherwise every one until released.
let activeTrap = null;

function trapCore(groupId, {once}) {
  const trap = {count: 0, armed: true};
  activeTrap = trap;
  setCoreFaultInjector((stepGroupId, operation) => {
    if (trap.armed && stepGroupId === groupId &&
        operation === ADVANCE_APPEND) {
      trap.count += 1;
      if (once) {
        trap.armed = false;
        setCoreFaultInjector(null);
      }
      throw new globalThis.WebAssembly.RuntimeError(TRAP_MESSAGE);
    }
  });
  trap.release = () => {
    trap.armed = false;
    if (activeTrap === trap) {
      activeTrap = null;
    }
    setCoreFaultInjector(null);
  };
  return trap;
}

// The trap in force, once it has trapped, ends now (the runtime is replaced
// and recovers while the call that hit it goes on - e.g. before its owner's
// readback). Returns true when a tripped trap was released so callers know an
// entry may still be committing on the replaced runtime.
function releaseActiveTrap() {
  if (activeTrap?.count > 0) {
    activeTrap.release();
    return true;
  }
  return false;
}

async function withMutedConsoleError(body) {
  const original = console.error;
  console.error = () => undefined;
  try {
    return await body();
  } finally {
    console.error = original;
  }
}

// Use the bootstrap row builders with this fixture's actual hosted group.
function surfaceDescriptors(table, partitionId, leaderNodeId, replicaCount) {
  const schema = partitionSchemaOf(table);
  const now = Date.now();
  const tableRow = seedTableRow(schema, now);
  const partitionRow = {...seedPartitionRow(schema, leaderNodeId, now),
    partition_id: partitionId, replica_count: replicaCount};
  return {schema, tableRow, partitionRow};
}

function buildSurfaceEngine(systemCache, messageRouter) {
  const engine = new SQLQueryEngine({
    // Gateway writes route user tables on the recovery dimension and pass
    // mutation admission, which still read the projection until attempt 3
    // of quest serve-eligibility-committed-epoch-read: a healthy projection.
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    nodeId: NODE_ID,
    systemCache,
    messageRouter,
    cdcIntegrationService: {
      async upsertSystemTableRow() {
        return {success: true};
      },
    },
  });
  engine.persistDistributedWriteOperationRow = async () => ({success: true});
  engine.queryExecutor.leaderRetryDelayMs = EXECUTOR_RETRY_DELAY_MS;
  return engine;
}

function pinSurfaceParticipantAdmission(service) {
  const rawRaft = service.raft;
  const readStatus = rawRaft.readStatus.bind(rawRaft);
  const admittedStatus = readStatus();
  let useAdmittedStatusOnce = false;
  service.raft = Object.create(rawRaft, {
    readStatus: {
      value(...args) {
        if (useAdmittedStatusOnce) {
          useAdmittedStatusOnce = false;
          return admittedStatus;
        }
        return readStatus(...args);
      },
    },
  });
  const answerSettledWrite = service.answerSettledWrite.bind(service);
  service.answerSettledWrite = (...args) => {
    const settled = answerSettledWrite(...args);
    useAdmittedStatusOnce = settled === undefined;
    return settled;
  };
}

async function startLoneLeader(directory, table, systemCache) {
  const partitionId = `${table}-p1`;
  const replicaId = `${partitionId}-r1`;
  const address = `${NODE_ID}/partition/${replicaId}`;
  const dbPath = path.join(directory, `${partitionId}.sqlite`);
  const {schema, tableRow, partitionRow} = surfaceDescriptors(table, partitionId, null, 1);
  systemCache.applySystemTableChange(TABLES.TABLES, CDCOperation.INSERT, tableRow);
  systemCache.applySystemTableChange(TABLES.PARTITIONS, CDCOperation.INSERT, partitionRow);
  const partition = new PartitionService(withFoundingStamp({
    tableId: table, tableName: table, partitionId, replicaId,
    replicaIds: [replicaId], nodeId: NODE_ID, dbPath,
    systemTableCache: systemCache, schema,
  }));
  await partition.initialize();
  partition.startElection();
  // Leading, as the core says and as the service's write path sees it.
  assert.equal(await waitFor(() => partition.raft.readStatus().role ===
    RAFT_ROLE.LEADER && partition.role === RAFT_ROLE.LEADER), true,
  `setup: ${partitionId} leads`);
  systemCache.applySystemTableChange(TABLES.PARTITIONS, CDCOperation.UPDATE,
    {partition_id: partitionId, leader_node_id: NODE_ID});
  systemCache.applySystemTableChange(TABLES.SERVICES, CDCOperation.INSERT, {
    service_id: replicaId, service_type: 'partition', partition_id: partitionId,
    node_id: NODE_ID, raft_role: 'leader', address, status: 'active'});
  await resumeFixtureParticipantAdmission(partition);
  pinSurfaceParticipantAdmission(partition);
  return {address, surface: {partition, dbPath, partitionId, table}};
}

// Lone rs-raft leaders, one per table, behind the production engine and a
// router that delivers to each partition's remote-query handler; the
// control-plane gateway on that engine: its SQL path (as the joiner's), or
// with `{cdc: true}` the real CDC routed path every other writer takes.
async function withSurface(tables, body, {cdc = false} = {}) {
  quietEnvironment();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_PREFIX));
  const surfaces = new Map();
  const systemCache = new SystemTableCache();
  const deliveries = [];
  let cdcIntegrationService = null;
  try {
    for (const table of tables) {
      const leader = await startLoneLeader(directory, table, systemCache);
      surfaces.set(leader.address, leader.surface);
    }
    const messageRouter = {
      async deliver(address, message) {
        const surface = surfaces.get(address);
        const answer = await surface.partition.handleRemoteQuery(message);
        deliveries.push({table: surface.table, entryId: message.entryId,
          sql: message.sql, answer});
        return buildDeliveryEnvelope({acknowledged: true}, answer);
      },
    };
    const engine = buildSurfaceEngine(systemCache, messageRouter);
    if (cdc) {
      cdcIntegrationService = new CDCIntegrationService({nodeId: NODE_ID,
        sqlQueryEngine: engine});
      cdcIntegrationService.initialize();
      cdcIntegrationService.retryDelayMs = EXECUTOR_RETRY_DELAY_MS;
    }
    const gateway = createControlPlaneRuntimeBundle({nodeId: NODE_ID,
      sqlQueryEngine: engine, messageRouter,
      ...(cdc ? {cdcIntegrationService} :
        {startupSqlMutationPhase: CONTROL_PLANE_PHASE_SCOPE.JOIN}),
    }).controlPlaneSystemTableGateway;
    const of = (table) => [...surfaces.values()].find((surface) =>
      surface.table === table);
    await body({engine, gateway, deliveries, messageRouter,
      cdcIntegrationService, of});
  } finally {
    setCoreFaultInjector(null);
    cdcIntegrationService?.shutdown?.();
    for (const {partition} of surfaces.values()) {
      // A group the trap left held is restored before its partition stops
      // (a group stopped while held keeps the shared core from electing the
      // next test's groups - recorded as a runtime-owner finding).
      await waitFor(() => partition.raft.readStatus().role ===
        RAFT_ROLE.LEADER);
      await partition.shutdown();
    }
    fs.rmSync(directory, {recursive: true, force: true});
    resetEnvironment();
  }
}

// Wait until the partition applied a row with this key (the replaced
// runtime commits the trapped entry; reads drive the runtime).
async function appliedRow(surface, key) {
  return waitFor(() => {
    surface.partition.raft.readStatus();
    return rowsOf(surface.dbPath, surface.table, keyOf(surface.table))
      .includes(key);
  });
}

function nodeRow() {
  const now = Date.now();
  return {node_id: JOINER_ID, node_address: 'ws://uo-joiner:1',
    host_id: LOCAL_MACHINE_HOST_ID,
    cpu_cores: 1, memory_mb: 1, disk_gb: 1, status: 'joining',
    connection_state: 'connected', last_heartbeat: now,
    latency_assignment_state: 'unassigned', created_at: now};
}

// Bound the real executor attempt inside the longer named caller wait.
function limitSurfaceWriteAttempt(engine) {
  const executeQuery = engine.executeQuery;
  engine.executeQuery = (sql, params, options = {}) => {
    const writeOptions = /^\s*(INSERT|UPDATE|DELETE)\b/iu.test(sql) ?
      {...options, timeoutMs: Math.min(options.timeoutMs ?? SPENT_BUDGET_MS, SPENT_BUDGET_MS)} :
      options;
    return executeQuery.call(engine, sql, params, writeOptions);
  };
  return () => {
    engine.executeQuery = executeQuery;
  };
}

// The budget-spent shape (the lab chain): the trap outlasts the executor's
// budget, so the attempt ends unknown; the entry commits once it is gone.
async function spendFirstAttempt({engine, surface, attempt}) {
  const restoreLimit = limitSurfaceWriteAttempt(engine);
  const warnings = [];
  const logger = engine.queryExecutor.logger;
  engine.queryExecutor.logger = {...logger,
    warn: (message, context) => warnings.push({message, context}),
    debug: () => undefined, info: () => undefined, error: () => undefined};
  const trap = trapCore(surface.partitionId, {once: false});
  let first;
  try {
    first = await withMutedConsoleError(attempt);
  } finally {
    trap.release();
    restoreLimit();
    engine.queryExecutor.logger = logger;
  }
  return {first, trap, warnings};
}

// One budget spent unknown inside a longer call: the trap lasts until the
// executor reports the wait it spent on the first unknown outcome, then the
// replaced runtime commits the entry while the call goes on (its owner's
// readback, its retry loop).
async function spendOneBudget({engine, surface, attempt}) {
  const restoreLimit = limitSurfaceWriteAttempt(engine);
  const trap = trapCore(surface.partitionId, {once: false});
  const logger = engine.queryExecutor.logger;
  engine.queryExecutor.logger = {...logger, debug: () => undefined,
    info: () => undefined, error: () => undefined,
    warn: (_message, context) => {
      if (context?.awaited !== undefined) {
        trap.release();
      }
    }};
  let result;
  try {
    result = await withMutedConsoleError(attempt);
  } finally {
    trap.release();
    restoreLimit();
    engine.queryExecutor.logger = logger;
  }
  return {result, trap};
}

const READBACK_SETTLE_MS = 2000;
const RAFT_LOG_TABLE = '_raft_rs_log';
const BASE64 = 'base64';

// The log entries of a replica that carry `entryId`.
function logEntriesOf(dbFile, entryId) {
  return selectRows(dbFile, 'SELECT log_index, term, data FROM ' +
    `${RAFT_LOG_TABLE} ORDER BY log_index`).filter((row) => {
    const data = String(row.data ?? '');
    return data.includes(entryId) ||
      Buffer.from(data, BASE64).toString().includes(entryId);
  }).map((row) => ({logIndex: Number(row.log_index), term: Number(row.term)}));
}

// The last index of a replica's durable log.
function lastLogIndexOf(dbFile) {
  return Number(selectRows(dbFile, 'SELECT MAX(log_index) AS i FROM ' +
    RAFT_LOG_TABLE)[0]?.i ?? 0);
}


// The gateway's authoritative read answered by a lone leader: its applied
// rows once the runtime is driven and an entry in flight had its chance to
// commit (the readback an owner classifies an unknown with; the trap that
// cut the write, if it trapped, ends first). When no trap tripped and the
// leader has already applied through lastIndex, the current table rows are
// already authoritative and need no empty-table settle wait.
function authoritativeLeaderReads(gateway, surface) {
  gateway.readAuthoritativeRows = async (_table, sql, params = []) => {
    const releasedTrap = releaseActiveTrap();
    const status = surface.partition.raft.readStatus();
    const awaitingCommit = releasedTrap ||
      status.role !== RAFT_ROLE.LEADER ||
      status.appliedIndex < status.lastIndex;
    if (awaitingCommit) {
      await waitFor(() => {
        surface.partition.raft.readStatus();
        return selectRows(surface.dbPath, sql, params).length > 0;
      }, READBACK_SETTLE_MS);
    }
    return {success: true, rows: selectRows(surface.dbPath, sql, params)};
  };
}

// Reservation witnesses use the real coordinator/repository owner over the
// same production gateway and table surfaces as the unknown-outcome write.
// Unrelated coordinator dependencies are inert; the operation and reservation
// authorities both remain durable partition rows reached through the gateway.
function reservationCoordinator({engine, gateway, messageRouter,
  cdcIntegrationService}) {
  return new RebalanceCoordinator({
    nodeId: NODE_ID,
    systemTableCache: engine.systemCache,
    cdcIntegrationService,
    controlPlaneSystemTableGateway: gateway,
    tablePolicyService: {getPolicy: () => null},
    messageRouter,
    sqlQueryEngine: engine,
    controlPlaneReadinessService: {shutdown: () => undefined},
    storageAccountingService: {estimateReplicaBytes: () => 1},
    storageAdmissionService: {
      checkAdd: async () => ({allowed: true, decisionType: 'admitted'}),
      checkReplace: async () => ({allowed: true, decisionType: 'admitted'}),
    },
    enableTimeouts: false,
  });
}

// End the fault only when the owner reaches its authoritative readback, while
// preserving the gateway's real table routing, read mode and timeout budget.
function releaseTrapOnAuthoritativeRead(gateway) {
  const readAuthoritativeRows = gateway.readAuthoritativeRows.bind(gateway);
  const observations = [];
  gateway.readAuthoritativeRows = async (tableName, sql, params, options) => {
    releaseActiveTrap();
    const result = await readAuthoritativeRows(
      tableName, sql, params, options);
    observations.push({tableName, options, result});
    return result;
  };
  return observations;
}

// A three-replica rs-raft group of `table` behind the production engine; the
// group's network drops the directed peer pairs in `blocked` ("p1>p3") and
// every Raft packet a predicate in `dropIf` matches.
async function withGroupSurface({partitionId, table, tempPrefix}, body) {
  quietEnvironment(GROUP_TIMING);
  const members = [[`${partitionId}-r1`, 'node-1'],
    [`${partitionId}-r2`, 'node-2'], [`${partitionId}-r3`, 'node-3']];
  const group = await formAdmittedGroup({partitionId, members,
    tempPrefix: tempPrefix || TEMP_PREFIX, budgetMs: GROUP_BUDGET_MS,
    serviceOptions: {tableId: table, tableName: table,
      schema: partitionSchemaOf(table)}});
  const {services, dbFileOf, addressOf} = group;
  const network = services[0].transport;
  const deliver = network.deliver;
  const blocked = new Set();
  const dropIf = new Set();
  network.deliver = (address, envelope, ...rest) => {
    const packet = envelope?.payload ?? envelope;
    return blocked.has(`${packet?.from}>${packet?.to}`) ||
      [...dropIf].some((drop) => drop(packet)) ?
      Promise.resolve(buildDeliveryEnvelope({acknowledged: true})) :
      deliver.call(network, address, envelope, ...rest);
  };
  try {
    const {tableRow, partitionRow} = surfaceDescriptors(table, partitionId, members[0][1],
      members.length);
    const systemCache = new SystemTableCache();
    systemCache.applySystemTableChange(TABLES.TABLES, CDCOperation.INSERT, tableRow);
    systemCache.applySystemTableChange(TABLES.PARTITIONS, CDCOperation.INSERT, partitionRow);
    // Keep the group's own membership views and publish the same active
    // descriptor to each receiver that validates the engine's epoch.
    for (const service of services) {
      service.systemTableCache.applySystemTableChange(TABLES.TABLES, CDCOperation.INSERT, tableRow);
      service.systemTableCache.applySystemTableChange(TABLES.PARTITIONS, CDCOperation.UPDATE,
        partitionRow);
      systemCache.applySystemTableChange(TABLES.SERVICES, CDCOperation.INSERT, {
        service_id: service.replicaId, service_type: 'partition', partition_id: partitionId,
        node_id: service.nodeId, address: addressOf([service.replicaId, service.nodeId]),
        raft_role: service.role, status: 'active'});
    }
    await resumeFixtureParticipantGroupAdmission(services, group.waitFor);
    for (const service of services) {
      pinSurfaceParticipantAdmission(service);
    }
    const sent = [];
    const interceptors = [];
    const messageRouter = {
      async deliver(address, message) {
        const index = members.findIndex((member) =>
          addressOf(member) === address);
        const entry = {address, index, entryId: message.entryId,
          answer: null};
        sent.push(entry);
        for (const intercept of interceptors) {
          const replaced = await intercept(entry, message);
          if (replaced !== undefined) {
            entry.answer = replaced;
            return buildDeliveryEnvelope({acknowledged: true}, replaced);
          }
        }
        entry.answer = await services[index].handleRemoteQuery(message);
        return buildDeliveryEnvelope({acknowledged: true}, entry.answer);
      },
    };
    const engine = buildSurfaceEngine(systemCache, messageRouter);
    const peers = services.map((service) =>
      String(service.raft.readStatus().peerId));
    const rowsEverywhere = (sql) => members.map((member) =>
      selectRows(dbFileOf(member), sql));
    await body({engine, services, members, peers, blocked, dropIf, sent,
      interceptors, dbFileOf, rowsEverywhere});
  } finally {
    network.deliver = deliver;
    await group.dispose();
    resetEnvironment();
  }
}

// The first delivery to r1 is proposed there, then its answer is lost (the
// router's connection closes) once `afterProposed` has run: the executor
// re-delivers it under the same entryId elsewhere.
function loseFirstAnswerFromR1({interceptors, services, members, dbFileOf,
  afterProposed}) {
  const lost = {entryId: null, done: false};
  interceptors.push(async (entry, message) => {
    if (lost.done || entry.index !== 0) {
      return undefined;
    }
    lost.done = true;
    lost.entryId = message.entryId;
    services[0].handleRemoteQuery(message).catch(() => undefined);
    assert.equal(await waitFor(() =>
      logEntriesOf(dbFileOf(members[0]), message.entryId).length === 1),
    true, 'setup: the first delivery is on r1\'s log');
    await afterProposed();
    const error = new Error(`connection to ${members[0][1]} closed`);
    error.code = ROUTER_CONNECTION_CLOSED_ERROR_CODE;
    throw error;
  });
  return lost;
}

// Hands leadership to r2 through native ticks only, then resumes scheduling.
async function driveNativeR2Election(services) {
  for (const service of services.slice(1)) {
    service.raft.stopScheduling();
  }
  const rounds = 2 * Math.max(...services.slice(1).map((service) =>
    tuningOf({
      heartbeatMs: service.raftTimingConfig.heartbeatMs,
      electionMinMs: service.raftTimingConfig.electionMinMs,
      tickIntervalMs: service.raftTimingConfig.tickIntervalMs,
    }).electionTick)) + 1;
  for (let round = 0; round < rounds; round += 1) {
    await turnChainValue(services[1].raft.tick());
    await turnChainValue(services[2].raft.tick());
    if (services[1].raft.readStatus().role === RAFT_ROLE.LEADER) {
      for (const service of services.slice(1)) {
        service.raft.startScheduling();
      }
      return;
    }
  }
  assert.fail('setup: r2 did not lead after the native lease/election bound');
}

export {
  CASE_SENSITIVE_USER_TABLE,
  COUNTER_TABLE,
  EXECUTOR_RETRY_DELAY_MS,
  JOINER_ID,
  JOIN_WRITE_OPTIONS,
  NODE_ID,
  SETTLE_BUDGET_MS,
  SPENT_BUDGET_MS,
  SURFACE_INSERT,
  USER_TABLE,
  appliedRow,
  authoritativeLeaderReads,
  driveNativeR2Election,
  releaseTrapOnAuthoritativeRead,
  reservationCoordinator,
  lastLogIndexOf,
  limitSurfaceWriteAttempt,
  logEntriesOf,
  loseFirstAnswerFromR1,
  nodeRow,
  rowsOf,
  selectRows,
  sleep,
  spendFirstAttempt,
  spendOneBudget,
  trapCore,
  waitFor,
  withGroupSurface,
  withMutedConsoleError,
  withSurface,
};
