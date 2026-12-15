import Database from 'better-sqlite3';
import {EventEmitter} from 'node:events';

import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {CACHE_CDC_OPERATIONS as CDC_OP} from '../../src/cache/cache-constants.js';
import {ERRORS, TABLES} from '../../src/constants/index.js';
import {INITIAL_PARTITION_IDS} from '../../src/bootstrap/system-table-schemas-constants.js';
import {PartitionService} from '../../src/partition/partition-service.js';
import {
  PARTITION_SERVICE_MESSAGE_TYPE,
} from '../../src/partition/partition-service-constants.js';
import {
  PARTICIPANT_TRANSACTION_FAILURE_CODE as TX_CODE,
  PARTICIPANT_TRANSACTION_SQL,
} from '../../src/partition/partition-participant-transaction-constants.js';
import {RAFT_OPERATION_OUTCOME} from
  '../../src/raft/raft-operation-port-constants.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {QUERY_OPERATION} from '../../src/query/query-constants.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {
  PG_BACKEND_MSG,
  PG_FRONTEND_MSG,
  PG_PROTOCOL_VERSION,
} from '../../src/runtime/pgwire-protocol-constants.js';
import {PgWireProtocolHandler} from '../../src/runtime/pgwire-protocol-handler.js';
import {PostgresWireAdapter} from '../../src/query/pg/postgres-wire-adapter.js';
import {IndexService} from '../../src/index-management/index-service.js';
import {
  buildIndexDatasetSchema,
  generateCreateIndexDatasetSql,
  getGlobalIndexDatasetName,
} from '../../src/index-management/global-index-dataset-manager.js';
import {GLOBAL_INDEX_STATE} from
  '../../src/index-management/global-index-catalog-contract.js';
import {createCommittedServeEligibilityOwner} from
  '../control-plane/serve-eligibility-test-support.js';
import {tableRowFromDdl} from '../test-helpers/canonical-system-metadata-seed.js';
import {answerParticipantTransactionRequest} from
  '../test-helpers/participant-protocol-double.js';
import {createTransactionPersistenceGateway} from
  '../test-helpers/transaction-persistence-gateway.js';

const TEST_NODE_ID = 'node-select-split-1';
const SQL_READ_RE = /^\s*(?:SELECT|WITH|PRAGMA)\b/iu;
const SILENT_LOGGER = Object.freeze({
  debug() {},
  info() {},
  warn() {},
  error() {},
});

function ensureQuietConfig() {
  if (!ConfigurationManager.getInstance().isInitialized()) {
    ConfigurationManager.getInstance().initialize({node: {id: TEST_NODE_ID}});
  }
  if (!LoggingService.getInstance().isInitialized()) {
    LoggingService.getInstance().initialize({level: 'error'});
  }
}

function makeWitness(systemTable, appliedIndex, observedAtMs) {
  const partitionId = INITIAL_PARTITION_IDS[systemTable] || `${systemTable}-p1`;
  return {
    state: 'observed',
    partitionId,
    role: RAFT_ROLE.LEADER,
    servingNodeId: TEST_NODE_ID,
    servingReplicaId: `${partitionId}-r1`,
    term: 2,
    appliedIndex,
    commitIndex: appliedIndex,
    currentTermApplied: true,
    observedAtMs,
  };
}

function makeServiceRow(partitionId, updatedAt = 1000, status = 'active') {
  return {
    service_id: `${partitionId}-r1`,
    service_type: 'partition',
    partition_id: partitionId,
    node_id: TEST_NODE_ID,
    raft_role: RAFT_ROLE.LEADER,
    address: `${TEST_NODE_ID}/partition/${partitionId}`,
    status,
    updated_at: updatedAt,
  };
}

function encodeSqliteBoundaryText(bound) {
  if (bound === null || bound === undefined) return null;
  if (Array.isArray(bound)) return JSON.stringify(bound);
  return String(bound);
}

function makePartitionRow(tableName, spec, version = 1, updatedAt = 1000) {
  return {
    partition_id: spec.partitionId,
    table_id: tableName,
    table_name: tableName,
    partition_key_start: encodeSqliteBoundaryText(spec.start),
    partition_key_end: encodeSqliteBoundaryText(spec.end),
    partition_key_type: spec.keyType || 'INTEGER',
    partition_version: version,
    state: spec.state || 'NORMAL',
    leader_node_id: TEST_NODE_ID,
    created_at: updatedAt,
    updated_at: updatedAt,
  };
}

function makeTableRow(tableSpec, version = 1, transitionState = null, updatedAt = 1000) {
  const base = tableRowFromDdl({
    name: tableSpec.name,
    primaryKey: tableSpec.primaryKey,
    ddl: tableSpec.ddl,
  });
  return {
    ...base,
    table_id: tableSpec.name,
    table_name: tableSpec.name,
    active_partition_version: version,
    pending_partition_version: null,
    partition_transition_state: transitionState,
    partition_transition_metadata: null,
    created_at: 1000,
    updated_at: updatedAt,
  };
}

function createPartitionDouble({
  partitionId,
  tableName,
  ddl,
  rows = [],
  localTableVersion = 1,
  splitReplication = null,
  mergeReplication = null,
  removalServingAdmissionFenced = false,
}) {
  const db = new Database(':memory:');
  db.exec(ddl);
  db.exec(PARTICIPANT_TRANSACTION_SQL.CREATE_TABLE);
  const proto = PartitionService.prototype;
  const localCache = new SystemTableCache();
  localCache.applySystemTableChange(TABLES.TABLES, CDC_OP.UPSERT, {
    table_id: tableName,
    table_name: tableName,
    active_partition_version: localTableVersion,
    updated_at: 1000,
  });
  const sessions = new Map();
  const txLog = [];
  const state = {
    partitionId,
    tableId: tableName,
    tableName,
    replicaId: `${partitionId}-r1`,
    nodeId: TEST_NODE_ID,
    role: RAFT_ROLE.LEADER,
    initialized: true,
    db,
    raft: {
      observeCurrentAuthority: () => ({
        outcome: RAFT_OPERATION_OUTCOME.CORE_OK,
        groupId: partitionId,
        replicaIdentity: `${partitionId}-r1`,
        role: RAFT_ROLE.LEADER,
        term: 1,
        appliedIndex: 10,
        commitIndex: 10,
        currentTermApplied: true,
      }),
    },
    logger: SILENT_LOGGER,
    timeSource: {now: () => Date.now()},
    splitReplication,
    mergeReplication,
    removalServingAdmissionFenced,
    activeServingRequestCount: 0,
    systemTableCache: localCache,
    pendingOwnerCommandDigests: new WeakMap(),
    participantTransactionSessions: sessions,
    registered: true,
    txLog,
    queryLog: [],
    isWriteQuery: proto.isWriteQuery,
    resolveRemovalServingAdmission: proto.resolveRemovalServingAdmission,
    isRemovalServingRequestType: proto.isRemovalServingRequestType,
    canAdmitSettledRemoteWriteDuringRemoval: proto.canAdmitSettledRemoteWriteDuringRemoval,
    handleCanonicalApplicationPayload: proto.handleCanonicalApplicationPayload,
    handleAdmittedApplicationMessage: proto.handleAdmittedApplicationMessage,
    handleRemoteQuery: proto.handleRemoteQuery,
    extractApplicationPayload: proto.extractApplicationPayload,
    rejectStalePartitionEpochWrite: proto.rejectStalePartitionEpochWrite,
    resolveLocalActivePartitionVersion: proto.resolveLocalActivePartitionVersion,
    resolveEpochEvidenceGapOutcome: proto.resolveEpochEvidenceGapOutcome,
    resolveLeaderAddress: () => `${TEST_NODE_ID}/partition/${partitionId}`,
    getPendingCommittedWriteOutcome: () => null,
    getCommittedEntryKey: (entry) => `key:${entry.entryId}`,
    answerSettledWrite: () => undefined,
    isSettledRedelivery: () => false,
    buildRemoteReadAuthorityWitness: () => ({
      state: 'observed',
      partitionId,
      servingNodeId: TEST_NODE_ID,
      servingReplicaId: `${partitionId}-r1`,
      role: RAFT_ROLE.LEADER,
      term: 1,
      appliedIndex: 10,
      commitIndex: 10,
      currentTermApplied: true,
      observedAtMs: Date.now(),
    }),
    async executeQuery(sql, params = []) {
      state.queryLog.push({sql, params: [...params]});
      if (SQL_READ_RE.test(sql)) {
        const resultRows = db.prepare(sql).all(...params);
        return {success: true, rows: resultRows, rowSetComplete: true};
      }
      const info = db.prepare(sql).run(...params);
      return {success: true, rows: [], changes: info.changes};
    },
    async handleTransactionMessage(payload) {
      txLog.push({operation: payload.operation, transactionId: payload.transactionId});
      if (payload.operation === QUERY_OPERATION.BEGIN) {
        if (state.removalServingAdmissionFenced === true) {
          return {
            success: false,
            operation: payload.operation,
            partitionId,
            transactionId: payload.transactionId,
            participantId: payload.participantId,
            failureCode: TX_CODE.REMOVAL_FENCED,
            error: `Participant transaction request refused: ${TX_CODE.REMOVAL_FENCED}`,
            deferRetry: true,
          };
        }
        if (state.splitReplication || state.mergeReplication) {
          return {
            success: false,
            operation: payload.operation,
            partitionId,
            transactionId: payload.transactionId,
            participantId: payload.participantId,
            failureCode: TX_CODE.TOPOLOGY_TRANSITION_ACTIVE,
            error:
              `Participant transaction request refused: ${TX_CODE.TOPOLOGY_TRANSITION_ACTIVE}`,
            deferRetry: true,
          };
        }
        sessions.set(payload.transactionId, {
          identity: {
            sessionId: payload.sessionId,
            transactionId: payload.transactionId,
            participantId: payload.participantId,
            commitMode: payload.commitMode,
            transactionEpoch: payload.transactionEpoch,
          },
          operations: [],
        });
      }
      if (payload.operation === QUERY_OPERATION.ROLLBACK) {
        sessions.delete(payload.transactionId);
      }
      if (payload.operation === QUERY_OPERATION.COMMIT) {
        const session = sessions.get(payload.transactionId);
        if (session) {
          for (const op of session.operations) {
            db.prepare(op.sql).run(...op.params);
          }
          sessions.delete(payload.transactionId);
        }
      }
      return answerParticipantTransactionRequest(payload, partitionId);
    },
  };

  if (rows.length > 0) {
    const cols = Object.keys(rows[0]);
    const placeholders = cols.map(() => '?').join(', ');
    const stmt = db.prepare(
      `INSERT INTO ${tableName} (${cols.join(', ')}) VALUES (${placeholders})`,
    );
    for (const row of rows) {
      stmt.run(...cols.map((col) => row[col]));
    }
  }
  return state;
}

async function resolveTransactionalQuerySession(partition, payload) {
  const existing = partition.participantTransactionSessions.get(payload.transactionId);
  if (existing) return {session: existing, refusal: null};
  if (payload.implicitBegin === true) {
    const beginReply = await partition.handleTransactionMessage({
      ...payload,
      operation: QUERY_OPERATION.BEGIN,
    });
    if (beginReply?.success !== true) return {session: null, refusal: beginReply};
    return {
      session: partition.participantTransactionSessions.get(payload.transactionId) ?? null,
      refusal: null,
    };
  }
  return {
    session: null,
    refusal: {
      success: false,
      operation: payload.operation,
      partitionId: partition.partitionId,
      transactionId: payload.transactionId,
      participantId: payload.participantId,
      failureCode: TX_CODE.NOT_ACTIVE,
      error: `Participant transaction request refused: ${TX_CODE.NOT_ACTIVE}`,
    },
  };
}

function createTransactionalQueryHandler(partition) {
  return async (payload) => {
    if (!payload.transactionId || payload.type !== PARTITION_SERVICE_MESSAGE_TYPE.QUERY) {
      return partition.handleCanonicalApplicationPayload(payload);
    }
    const admission = partition.resolveRemovalServingAdmission(payload);
    if (admission.allowed !== true) {
      return partition.handleCanonicalApplicationPayload(payload);
    }
    const epochRefusal = partition.rejectStalePartitionEpochWrite(
      payload.expectedPartitionVersion,
      payload,
    );
    if (epochRefusal !== null) {
      return epochRefusal;
    }
    const {session, refusal} = await resolveTransactionalQuerySession(partition, payload);
    if (!session) return refusal;
    partition.queryLog.push({
      sql: payload.sql,
      params: [...(payload.params || [])],
      transactionId: payload.transactionId,
      expectedPartitionVersion: payload.expectedPartitionVersion ?? null,
    });
    if (SQL_READ_RE.test(payload.sql)) {
      const rows = partition.db.prepare(payload.sql).all(...(payload.params || []));
      return {
        success: true,
        rows,
        rowSetComplete: true,
        partitionId: partition.partitionId,
        readAuthorityWitness: partition.buildRemoteReadAuthorityWitness(false),
      };
    }
    session.operations.push({sql: payload.sql, params: [...(payload.params || [])]});
    return {
      success: true,
      rows: [],
      changes: 1,
      partitionId: partition.partitionId,
    };
  };
}

function seedClusterPartition(state, tbl, partSpec) {
  const ver = partSpec.version ?? (tbl.version ?? 1);
  const pRow = makePartitionRow(tbl.name, partSpec, ver);
  state.authorityPartitions.set(partSpec.partitionId, pRow);
  state.cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OP.UPSERT, pRow, {
    sourcePartition: 'partitions-p1',
    sourceLogIndex: 50,
  });
  if (partSpec.registerService !== false) {
    const sRow = makeServiceRow(partSpec.partitionId, 1000, partSpec.serviceStatus || 'active');
    state.authorityServices.set(sRow.service_id, sRow);
    state.cache.applySystemTableChange(TABLES.SERVICES, CDC_OP.UPSERT, sRow, {
      sourcePartition: 'services-p1',
      sourceLogIndex: 50,
    });
  }
  if (partSpec.createDb !== false) {
    const dbl = createPartitionDouble({
      partitionId: partSpec.partitionId,
      tableName: tbl.name,
      ddl: tbl.ddl,
      rows: partSpec.rows || [],
      localTableVersion: partSpec.localTableVersion ?? (tbl.version ?? 1),
      splitReplication: partSpec.splitReplication ?? null,
      mergeReplication: partSpec.mergeReplication ?? null,
      removalServingAdmissionFenced: partSpec.removalServingAdmissionFenced === true,
    });
    dbl.registered = partSpec.registered !== false;
    state.partitions.set(partSpec.partitionId, dbl);
  }
}

function seedClusterTables(state, tables) {
  for (const tbl of tables) {
    const tRow = makeTableRow(tbl, tbl.version ?? 1, tbl.transitionState ?? null, 1000);
    state.authorityTables.set(tbl.name, tRow);
    state.cache.applySystemTableChange(TABLES.TABLES, CDC_OP.UPSERT, tRow, {
      sourcePartition: 'tables-p1',
      sourceLogIndex: 50,
    });
    for (const partSpec of tbl.partitions) {
      seedClusterPartition(state, tbl, partSpec);
    }
  }
}

const TX_COORDINATOR_TABLES = new Set([
  TABLES.SQL_TRANSACTIONS,
  TABLES.SQL_TRANSACTION_PARTICIPANTS,
  TABLES.SQL_WRITE_OPERATIONS,
]);

function readAuthoritySnapshotRows(state, tableName, target) {
  if (tableName === TABLES.TABLES) {
    const row = target ? state.authorityTables.get(target) : null;
    if (row) return [{...row}];
    return target ? [] : Array.from(state.authorityTables.values());
  }
  if (tableName === TABLES.PARTITIONS) {
    return Array.from(state.authorityPartitions.values())
      .filter((r) => !target || r.table_name === target)
      .map((r) => ({...r}));
  }
  if (tableName === TABLES.SERVICES) {
    return Array.from(state.authorityServices.values()).map((r) => ({...r}));
  }
  if (tableName === TABLES.INDICES) {
    return Array.from(state.authorityIndices.values()).map((r) => ({...r}));
  }
  return [];
}

function buildClusterAuthorityGateway(state, resolveNow) {
  let appliedIndexSeq = 100;
  return {
    supportsMutationSubmission: () => true,
    async readRows(tableName, sql, params, options) {
      return this.readAuthoritativeRows(tableName, sql, params, options);
    },
    async readAuthoritativeRows(tableName, sql, params = [], options = {}) {
      if (TX_COORDINATOR_TABLES.has(tableName)) {
        return state.txGateway.readAuthoritativeRows(tableName, sql, params, options);
      }
      state.authorityReadOrder.push({tableName, target: params[0] ?? null});
      appliedIndexSeq += 1;
      const witness = makeWitness(tableName, appliedIndexSeq, resolveNow());
      const rows = readAuthoritySnapshotRows(state, tableName, params[0]);
      return {success: true, rows, rowSetComplete: true, readAuthorityWitness: witness};
    },
    async submitMutation(mutation, options) {
      return state.txGateway.submitMutation(mutation, options);
    },
  };
}

function applySourceDissolutionMode(state, opts) {
  const {
    tableName, newVersion, sourcePartitionId, dissolutionMode,
    updateSourceLocalVersion, sourceSplitReplication, sourceRemovalFenced, updatedAt,
  } = opts;
  const srcPart = state.partitions.get(sourcePartitionId);
  if (dissolutionMode === 'complete') {
    state.authorityPartitions.delete(sourcePartitionId);
    state.authorityServices.delete(`${sourcePartitionId}-r1`);
    if (srcPart) srcPart.registered = false;
    return;
  }
  if (dissolutionMode === 'incomplete') {
    state.authorityServices.delete(`${sourcePartitionId}-r1`);
    if (srcPart) srcPart.registered = false;
    return;
  }
  if (dissolutionMode !== 'live_fenced' || !srcPart) return;
  if (updateSourceLocalVersion) {
    srcPart.systemTableCache.applySystemTableChange(TABLES.TABLES, CDC_OP.UPSERT, {
      table_id: tableName, table_name: tableName,
      active_partition_version: newVersion, updated_at: updatedAt,
    });
  }
  if (sourceSplitReplication) srcPart.splitReplication = sourceSplitReplication;
  if (sourceRemovalFenced) srcPart.removalServingAdmissionFenced = true;
}

function applySplitSiblings(
  state, {tableName, newVersion, keepSiblings, syncLocalCache, updatedAt},
) {
  for (const sib of keepSiblings) {
    const sibRow = makePartitionRow(tableName, sib, newVersion, updatedAt);
    state.authorityPartitions.set(sib.partitionId, sibRow);
    const sibPart = state.partitions.get(sib.partitionId);
    if (sibPart) {
      sibPart.systemTableCache.applySystemTableChange(TABLES.TABLES, CDC_OP.UPSERT, {
        table_id: tableName, table_name: tableName,
        active_partition_version: newVersion, updated_at: updatedAt,
      });
      if (typeof sib.onSplit === 'function') sib.onSplit(sibPart.db);
    }
    if (syncLocalCache) {
      state.cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OP.UPSERT, sibRow);
    }
  }
}

function applySplitChildren(
  state, {tableName, ddl, newVersion, children, syncLocalCache, updatedAt},
) {
  for (const child of children) {
    const childRow = makePartitionRow(tableName, child, newVersion, updatedAt);
    const childSvc = makeServiceRow(child.partitionId, updatedAt, 'active');
    state.authorityPartitions.set(child.partitionId, childRow);
    state.authorityServices.set(childSvc.service_id, childSvc);
    state.partitions.set(child.partitionId, createPartitionDouble({
      partitionId: child.partitionId, tableName, ddl,
      rows: child.rows || [], localTableVersion: newVersion,
    }));
    if (syncLocalCache) {
      state.cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OP.UPSERT, childRow);
      state.cache.applySystemTableChange(TABLES.SERVICES, CDC_OP.UPSERT, childSvc);
    }
  }
}

function syncSplitDissolutionToLocalCache(
  state, {updatedTable, sourcePartitionId, dissolutionMode},
) {
  state.cache.applySystemTableChange(TABLES.TABLES, CDC_OP.UPSERT, updatedTable);
  if (dissolutionMode === 'incomplete' || dissolutionMode === 'complete') {
    state.cache.applySystemTableChange(
      TABLES.SERVICES, CDC_OP.DELETE, makeServiceRow(sourcePartitionId),
    );
  }
  if (dissolutionMode === 'complete') {
    state.cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OP.DELETE, {
      partition_id: sourcePartitionId,
    });
  }
}

function createSplitRetirementCluster({
  tables,
  nowFn = null,
  readRetryAttempts = 2,
  leaderRetryDelayMs = 5,
  queryTimeoutMs = 400,
  transactionBudgetMs = 800,
}) {
  ensureQuietConfig();
  let clockOffsetMs = 0;
  const resolveNow = nowFn || (() => Date.now() + clockOffsetMs);
  const advanceNow = (deltaMs) => {
    clockOffsetMs += deltaMs;
  };
  const state = {
    cache: new SystemTableCache(),
    txGateway: createTransactionPersistenceGateway(),
    partitions: new Map(),
    authorityTables: new Map(),
    authorityPartitions: new Map(),
    authorityServices: new Map(),
    authorityIndices: new Map(),
    authorityReadOrder: [],
  };
  seedClusterTables(state, tables);
  const gateway = buildClusterAuthorityGateway(state, resolveNow);

  const deliveryLog = [];
  const messageRouter = {
    async deliver(address, message) {
      const partitionId = address.split('/')[2];
      deliveryLog.push({
        address,
        partitionId,
        type: message.type,
        operation: message.operation ?? null,
        expectedPartitionVersion: message.expectedPartitionVersion ?? null,
        transactionId: message.transactionId ?? null,
      });
      const partition = state.partitions.get(partitionId);
      if (!partition || partition.registered !== true) {
        return buildDeliveryEnvelope({acknowledged: true, noHandler: true}, {
          success: false,
          error: `${ERRORS.NO_HANDLER_FOR_ADDRESS} ${address}`,
        });
      }
      const handler = createTransactionalQueryHandler(partition);
      const answer = await handler(message);
      return buildDeliveryEnvelope({acknowledged: true}, answer);
    },
  };

  const engine = new SQLQueryEngine({
    nodeId: TEST_NODE_ID,
    systemCache: state.cache,
    controlPlaneSystemTableGateway: gateway,
    messageRouter,
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    nowFn: resolveNow,
  });
  engine.queryExecutor.readRetryAttempts = readRetryAttempts;
  engine.queryExecutor.leaderRetryDelayMs = leaderRetryDelayMs;
  engine.queryExecutor.queryTimeoutMs = queryTimeoutMs;
  engine.transactionCoordinator.transactionBudgetMs = transactionBudgetMs;

  function applySplitOnAuthority(splitOpts) {
    const {
      tableName, newVersion, sourcePartitionId, children,
      keepSiblings = [], dissolutionMode = 'incomplete', syncLocalCache = false,
      transitionState = null,
    } = splitOpts;
    const updatedAt = resolveNow() + 100;
    const updatedTable = {
      ...state.authorityTables.get(tableName),
      active_partition_version: newVersion,
      partition_transition_state: transitionState,
      updated_at: updatedAt,
    };
    state.authorityTables.set(tableName, updatedTable);
    applySourceDissolutionMode(state, {...splitOpts, dissolutionMode, updatedAt});
    applySplitSiblings(state, {tableName, newVersion, keepSiblings, syncLocalCache, updatedAt});
    const tblSpec = tables.find((t) => t.name === tableName);
    applySplitChildren(state, {
      tableName, ddl: tblSpec.ddl, newVersion, children, syncLocalCache, updatedAt,
    });
    if (syncLocalCache) {
      syncSplitDissolutionToLocalCache(state, {updatedTable, sourcePartitionId, dissolutionMode});
    }
  }

  function close() {
    state.txGateway.db.close();
    for (const part of state.partitions.values()) {
      part.db.close();
    }
  }

  return {
    engine,
    cache: state.cache,
    gateway,
    partitions: state.partitions,
    authorityTables: state.authorityTables,
    authorityPartitions: state.authorityPartitions,
    authorityServices: state.authorityServices,
    authorityIndices: state.authorityIndices,
    authorityReadOrder: state.authorityReadOrder,
    deliveryLog,
    applySplitOnAuthority,
    advanceNow,
    getNow: resolveNow,
    close,
  };
}

function createTestPgWireAdapter(engine) {
  return new PostgresWireAdapter({
    sqlCore: engine,
    logger: SILENT_LOGGER,
    authHandler: {
      async authenticate({user, database}) {
        return {
          authenticated: true,
          context: {
            tenantId: database || 'app',
            principal: user || 'tester',
            roles: ['admin'],
          },
        };
      },
      authorizeQuery() {
        return {authorized: true};
      },
    },
  });
}

function attachGlobalIndexFixture(cluster, {
  tableName,
  indexName,
  columnNames,
  basePrimaryKeyColumns = ['id'],
  columnTypes = {tenant: 'TEXT', id: 'INTEGER'},
  indexPartitionId = 'gsi-p1',
  indexRows = [],
}) {
  const datasetName = getGlobalIndexDatasetName(tableName, indexName);
  const schema = buildIndexDatasetSchema({
    tableName,
    indexName,
    columnNames,
    basePrimaryKeyColumns,
    columnTypes,
  });
  const ddl = generateCreateIndexDatasetSql(schema);
  const tRow = {
    ...makeTableRow({
      name: datasetName,
      primaryKey: schema.primaryKey,
      ddl,
    }, 1, null, 1000),
    partition_key: columnNames[0],
  };
  cluster.authorityTables.set(datasetName, tRow);
  cluster.cache.applySystemTableChange(TABLES.TABLES, CDC_OP.UPSERT, tRow, {
    sourcePartition: 'tables-p1',
    sourceLogIndex: 60,
  });
  const pRow = makePartitionRow(datasetName, {
    partitionId: indexPartitionId,
    start: null,
    end: null,
    keyType: 'TEXT',
  }, 1, 1000);
  const sRow = makeServiceRow(indexPartitionId, 1000, 'active');
  cluster.authorityPartitions.set(indexPartitionId, pRow);
  cluster.authorityServices.set(sRow.service_id, sRow);
  cluster.cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OP.UPSERT, pRow, {
    sourcePartition: 'partitions-p1',
    sourceLogIndex: 60,
  });
  cluster.cache.applySystemTableChange(TABLES.SERVICES, CDC_OP.UPSERT, sRow, {
    sourcePartition: 'services-p1',
    sourceLogIndex: 60,
  });
  const idxDouble = createPartitionDouble({
    partitionId: indexPartitionId,
    tableName: datasetName,
    ddl,
    rows: indexRows,
    localTableVersion: 1,
  });
  cluster.partitions.set(indexPartitionId, idxDouble);

  const indexRow = {
    index_id: `${indexName}-gen1`,
    table_id: tableName,
    table_name: tableName,
    index_name: indexName,
    column_names: JSON.stringify(columnNames),
    is_unique: 0,
    is_global: 1,
    state: GLOBAL_INDEX_STATE.READ_WRITE,
    generation: 1,
    created_at: 1000,
    updated_at: 1000,
  };
  cluster.authorityIndices.set(indexRow.index_id, indexRow);
  cluster.cache.applySystemTableChange(TABLES.INDICES, CDC_OP.UPSERT, indexRow, {
    sourcePartition: 'indices-p1',
    sourceLogIndex: 60,
  });

  const indexService = new IndexService({
    systemTableCache: cluster.cache,
    sqlQueryEngine: cluster.engine,
    partitionExecutor: cluster.engine.queryExecutor,
    controlPlaneSystemTableGateway: cluster.gateway,
    logger: SILENT_LOGGER,
  });
  cluster.engine.indexService = indexService;
  return {indexService, datasetName, indexPartitionId};
}

function installPostPlanPauseHook(engine, {onBeforeExecute}) {
  const origExecuteSelect = engine.queryExecutor.executeSelect.bind(engine.queryExecutor);
  let selectCalls = 0;
  engine.queryExecutor.executeSelect = async (...args) => {
    selectCalls += 1;
    if (selectCalls === 1 && onBeforeExecute) {
      await onBeforeExecute();
    }
    return origExecuteSelect(...args);
  };
  return {
    getSelectCalls: () => selectCalls,
    restore: () => {
      engine.queryExecutor.executeSelect = origExecuteSelect;
    },
  };
}

function installPostPlanEnlistPauseHook(engine, {onBeforeEnlist}) {
  const coord = engine.transactionCoordinator;
  const origEnlist = coord.enlistParticipantsOwned.bind(coord);
  let enlistCalls = 0;
  coord.enlistParticipantsOwned = async (...args) => {
    enlistCalls += 1;
    if (enlistCalls === 1 && onBeforeEnlist) {
      await onBeforeEnlist();
    }
    return origEnlist(...args);
  };
  return {
    getEnlistCalls: () => enlistCalls,
    restore: () => {
      coord.enlistParticipantsOwned = origEnlist;
    },
  };
}

class CapturingPgSocket extends EventEmitter {
  written = [];
  write(chunk) {
    this.written.push(Buffer.from(chunk));
    return true;
  }
  end() {}
  destroy() {}
  messages() {
    const all = Buffer.concat(this.written);
    const found = [];
    for (let offset = 0; offset + 5 <= all.length;) {
      const length = all.readInt32BE(offset + 1);
      found.push({
        type: all[offset],
        body: all.subarray(offset + 5, offset + 1 + length),
      });
      offset += 1 + length;
    }
    return found;
  }
}

function buildPgFrontendMessage(type, body) {
  const header = Buffer.alloc(5);
  header[0] = type;
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

function buildPgStartupMessage() {
  const params = Buffer.from('user\0tester\0database\0app\0\0');
  const message = Buffer.alloc(8 + params.length);
  message.writeInt32BE(message.length, 0);
  message.writeInt32BE(PG_PROTOCOL_VERSION.CODE, 4);
  params.copy(message, 8);
  return message;
}

function parsePgErrorFields(body) {
  const fields = {};
  for (let offset = 0; body[offset] !== 0;) {
    const end = body.indexOf(0, offset + 1);
    fields[String.fromCharCode(body[offset])] =
      body.subarray(offset + 1, end).toString('utf8');
    offset = end + 1;
  }
  return fields;
}

async function runPgWireSequence(adapter, queries) {
  const socket = new CapturingPgSocket();
  const handler = new PgWireProtocolHandler({
    adapter,
    socket,
    logger: SILENT_LOGGER,
  });
  handler.start();
  socket.emit('data', buildPgStartupMessage());
  await new Promise((resolve) => setTimeout(resolve, 10));
  const exchanges = [];
  for (const query of queries) {
    socket.written = [];
    socket.emit(
      'data',
      buildPgFrontendMessage(PG_FRONTEND_MSG.QUERY, Buffer.from(`${query}\0`)),
    );
    while (!socket.messages().some((m) => m.type === PG_BACKEND_MSG.READY_FOR_QUERY)) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    exchanges.push(socket.messages());
  }
  handler.destroy();
  return exchanges;
}

function extractPgErrorSqlStates(messages) {
  return messages
    .filter((m) => m.type === PG_BACKEND_MSG.ERROR_RESPONSE)
    .map((m) => parsePgErrorFields(m.body).C);
}

export {
  attachGlobalIndexFixture,
  createSplitRetirementCluster,
  createTestPgWireAdapter,
  extractPgErrorSqlStates,
  installPostPlanEnlistPauseHook,
  installPostPlanPauseHook,
  makePartitionRow,
  makeServiceRow,
  runPgWireSequence,
};
