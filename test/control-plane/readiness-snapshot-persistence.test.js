/**
 * Tests proving readiness snapshots are persisted with decisions.
 * Task 4.2 — Requirements 4, 7, 9.
 */

import {
  createFixtureSystemMutationPort,
  withAuthoritativeReadDefaults,
} from '../rebalancer/test-helpers.js';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {test} from '../../src/test-helpers/tap.js';
import Database from 'better-sqlite3';
import {
  REPLICA_OPERATIONS_SCHEMA,
  STORAGE_RESERVATIONS_SCHEMA,
  SYSTEM_TABLE_NAME,
  getSchemaByTableName,
} from '../../src/bootstrap/system-table-schemas-constants.js';
import {
  generateCreateIndexSQL,
  generateCreateTableSQL,
} from '../../src/bootstrap/system-table-schema-sql.js';
import {
  ControlPlaneReadinessService,
} from '../../src/control-plane/control-plane-readiness-service.js';
import {
  AUTHORITY_DESCRIPTOR_STATE,
  READINESS_SNAPSHOT_KEY,
  CONTROL_PLANE_READINESS_DIMENSION,
  PROVISIONING_ELIGIBILITY_STATE,
  RUNTIME_AUTHORITY_PUBLICATION_STATE,
  RUNTIME_AUTHORITY_REPAIR_STATE,
  RUNTIME_AUTHORITY_STATE,
  RUNTIME_AUTHORITY_VISIBILITY_STATE,
} from '../../src/control-plane/control-plane-readiness-constants.js';
import {
  OPERATION_METADATA_KEY,
  ReplicaStatus,
  WORKFLOW_STEP_TO_STATUS,
} from '../../src/rebalancer/replica-status.js';
import {
  RebalanceCoordinator as ProductionRebalanceCoordinator,
} from '../../src/rebalancer/rebalance-coordinator.js';
import {fixtureCommittedReadCoordinator} from
  '../rebalancer/committed-membership-fixture.js';

// Joins are stamped from the committed-membership read, answered here by
// the fixture world (owner decision O1).
const RebalanceCoordinator =
  fixtureCommittedReadCoordinator(ProductionRebalanceCoordinator);
import {ReplicaDispatchService} from
  '../../src/control-plane/replica-dispatch-service.js';
import {
  StorageAdmissionService,
} from '../../src/rebalancer/storage-admission-service.js';
import {StorageCapacityAccountingService} from
  '../../src/rebalancer/storage-capacity-accounting-service.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {CDC_OPERATION} from '../../src/constants/cdc.js';
import {ConfigurationManager} from
  '../../src/config/configuration-manager.js';
import {
  COLUMN,
  NUM,
  SERVICE_TYPE,
  TABLES,
  WORKFLOW_STEP,
} from '../../src/constants/index.js';
import {
  ADMISSION_MODE,
  STORAGE_CAPACITY_DEFAULT,
} from '../../src/rebalancer/storage-capacity-constants.js';
import {
  STORAGE_ADMISSION_DECISION_TYPE,
} from '../../src/rebalancer/storage-admission-constants.js';
import {DISPATCH_EVENT} from
  '../../src/control-plane/replica-dispatch-service-constants.js';
import {partialReadinessFake} from '../helpers/readiness-service-fixture.js';

const TEST_NODE_ID = 'node-test-1';
const TEST_BUDGET_BYTES = 1000000;
const TEST_ESTIMATED_BYTES = 100;

function initializeConfig(overrides = {}) {
  ConfigurationManager.resetInstance();
  const config = ConfigurationManager.getInstance();
  config.initialize({
    rebalancer: {
      minimumReplicaBytes: NUM.TEN,
      partitionReplicaOverheadBytes: NUM.FIVE,
      messageGroupReplicaOverheadBytes: 2,
      serviceReplicaOverheadBytes: 1,
      storageSoftPressurePercent:
        STORAGE_CAPACITY_DEFAULT.SOFT_PRESSURE_PERCENT,
      storageHardPressurePercent:
        STORAGE_CAPACITY_DEFAULT.HARD_PRESSURE_PERCENT,
      storageEmergencyHeadroomPercent:
        STORAGE_CAPACITY_DEFAULT.EMERGENCY_HEADROOM_PERCENT,
      storageAdmissionMode: ADMISSION_MODE.ENFORCE,
      ...overrides,
    },
  });
}

function insertRow(cache, tableName, row) {
  cache.applySystemTableChange(tableName, CDC_OPERATION.INSERT, row);
}

function createReadiness(nodeId, overrides = {}) {
  return Object.freeze({
    nodeId,
    lifecycleState: overrides.lifecycleState || 'running',
    publication: Object.freeze({mode: 'grouped'}),
    capacity: null,
    observedAt: overrides.observedAt || '2026-03-06T00:00:00.000Z',
    runtimeAuthority: Object.freeze(overrides.runtimeAuthority || {
      state: RUNTIME_AUTHORITY_STATE.CONFIRMED,
      authorityAvailable: true,
      ready: true,
      processAlive: true,
      clusterMemberHealthy: true,
      routingReady: true,
      writeEligible: true,
      recoveryEligible: true,
      repairEligible: true,
      publication: Object.freeze({
        state: RUNTIME_AUTHORITY_PUBLICATION_STATE.HEALTHY,
        healthy: true,
      }),
      visibility: Object.freeze({
        state: RUNTIME_AUTHORITY_VISIBILITY_STATE.CONFIRMED,
        published: true,
        observedAt: overrides.observedAt || '2026-03-06T00:00:00.000Z',
      }),
      repair: Object.freeze({
        state: RUNTIME_AUTHORITY_REPAIR_STATE.NOT_ATTEMPTED,
        applied: false,
      }),
      provisioning: Object.freeze({
        state: PROVISIONING_ELIGIBILITY_STATE.STEADY,
        eligible: true,
      }),
      failure: Object.freeze({
        state: AUTHORITY_DESCRIPTOR_STATE.NONE,
        reason: null,
      }),
      reasonCodes: Object.freeze([]),
    }),
    dimensions: Object.freeze({
      processAlive: true,
      clusterMemberHealthy: true,
      routingReady: true,
      loadReady: true,
      placementEligible: true,
      provisioningEligible: true,
      controlPlaneWritable: true,
      metadataPublicationHealthy: true,
      [CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE]: true,
      [CONTROL_PLANE_READINESS_DIMENSION.SERVE_ELIGIBLE]: true,
      ...(overrides.dimensions || {}),
    }),
    reasons: Object.freeze(overrides.reasons || []),
  });
}

function createReadinessService(readinessByNodeId) {
  return partialReadinessFake({
    getNodeReadinessSync(nodeId) {
      return readinessByNodeId[nodeId] || null;
    },
    async getNodeReadiness(nodeId) {
      return readinessByNodeId[nodeId] || createReadiness(nodeId);
    },
  });
}

function createTransactionCoordinator() {
  return {
    async begin() {
      return {success: true};
    },
    async commit() {
      return {success: true};
    },
    async rollback() {
      return {success: true};
    },
  };
}

function createCanonicalOperationStore(t) {
  const database = new Database(':memory:');
  const sqlCalls = [];
  t.teardown(() => database.close());
  // SERVICES is answered by the same store as its leader (owner-fact reads).
  for (const schema of [
    REPLICA_OPERATIONS_SCHEMA,
    STORAGE_RESERVATIONS_SCHEMA,
    getSchemaByTableName(SYSTEM_TABLE_NAME.SERVICES),
  ]) {
    database.exec(generateCreateTableSQL(schema));
    for (const indexSql of generateCreateIndexSQL(schema)) {
      database.exec(indexSql);
    }
  }
  const executeQuery = async (sql, params = []) => {
    sqlCalls.push({sql, params: [...params]});
    try {
      const statement = database.prepare(sql);
      if (statement.reader) {
        const rows = statement.all(...params);
        return {success: true, rows, rowSetComplete: true, affectedRows: rows.length};
      }
      const result = statement.run(...params);
      return {
        success: true,
        rows: [],
        changes: result.changes,
        affectedRows: result.changes,
      };
    } catch (error) {
      return {success: false, error: error.message, errorCode: error.code};
    }
  };
  const gateway = {
    submitMutation: createFixtureSystemMutationPort(executeQuery),
    executeQuery,
    async readAuthoritativeRows(tableName, sql, params, queryOptions = {}) {
      return withAuthoritativeReadDefaults(
        tableName,
        await executeQuery(sql, params),
        queryOptions,
      );
    },
    async readRows(_tableName, sql, params) {
      return executeQuery(sql, params);
    },
  };
  return {executeQuery, sqlCalls, gateway};
}

// --- compactSnapshotSummary ---

test('compactSnapshotSummary extracts key fields from full snapshot',
  async (t) => {
    const snapshot = createReadiness(TEST_NODE_ID, {
      lifecycleState: 'running',
      observedAt: '2026-03-06T00:00:00.000Z',
      reasons: [
        {code: 'storage_budget_unavailable', dimension: 'placementEligible'},
      ],
    });

    const summary =
      ControlPlaneReadinessService.compactSnapshotSummary(
        snapshot,
        CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE,
      );

    t.equal(
      summary[READINESS_SNAPSHOT_KEY.NODE_ID],
      TEST_NODE_ID,
    );
    t.ok(summary[READINESS_SNAPSHOT_KEY.DIMENSIONS]);
    t.equal(
      summary[READINESS_SNAPSHOT_KEY.DIMENSIONS].processAlive,
      true,
    );
    t.same(
      summary[READINESS_SNAPSHOT_KEY.REASON_CODES],
      ['storage_budget_unavailable'],
    );
    t.equal(
      summary[READINESS_SNAPSHOT_KEY.LIFECYCLE_STATE],
      'running',
    );
    t.equal(
      summary[READINESS_SNAPSHOT_KEY.OBSERVED_AT],
      '2026-03-06T00:00:00.000Z',
    );
    t.equal(
      summary[READINESS_SNAPSHOT_KEY.DECISION_DIMENSION],
      CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE,
    );
    t.match(
      summary[READINESS_SNAPSHOT_KEY.RUNTIME_AUTHORITY],
      {
        state: RUNTIME_AUTHORITY_STATE.CONFIRMED,
        publication: {
          state: RUNTIME_AUTHORITY_PUBLICATION_STATE.HEALTHY,
        },
        visibility: {
          state: RUNTIME_AUTHORITY_VISIBILITY_STATE.CONFIRMED,
        },
      },
    );
  });

test('compactSnapshotSummary returns null for null input',
  async (t) => {
    const summary =
      ControlPlaneReadinessService.compactSnapshotSummary(null);
    t.equal(summary, null);
  });

test('compactSnapshotSummary returns frozen object', async (t) => {
  const snapshot = createReadiness(TEST_NODE_ID);
  const summary =
    ControlPlaneReadinessService.compactSnapshotSummary(snapshot);
  t.ok(Object.isFrozen(summary));
  t.ok(Object.isFrozen(summary[READINESS_SNAPSHOT_KEY.DIMENSIONS]));
  t.ok(Object.isFrozen(summary[READINESS_SNAPSHOT_KEY.REASON_CODES]));
});

// --- StorageAdmissionService includes readinessSnapshots ---

test('admission result includes readinessSnapshots per candidate node',
  async (t) => {
    initializeConfig();
    const cache = new SystemTableCache();
    const accounting = new StorageCapacityAccountingService({
      systemTableCache: cache,
    });
    accounting.initialize({systemTableCache: cache});

    insertRow(cache, TABLES.NODES, {
      [COLUMN.NODE_ID]: TEST_NODE_ID,
      [COLUMN.STORAGE_BUDGET_BYTES]: TEST_BUDGET_BYTES,
    });

    const readiness = createReadiness(TEST_NODE_ID);
    const readinessService = createReadinessService({
      [TEST_NODE_ID]: readiness,
    });

    const admission = new StorageAdmissionService({
      accountingService: accounting,
      controlPlaneReadinessService: readinessService,
    });

    const result = await admission.checkAdd({
      targetNodeId: TEST_NODE_ID,
      estimatedBytes: TEST_ESTIMATED_BYTES,
    });

    t.equal(result.allowed, true);
    t.equal(
      result.decisionType,
      STORAGE_ADMISSION_DECISION_TYPE.ADMITTED,
    );
    t.ok(result.readinessSnapshots, 'result has readinessSnapshots');
    t.ok(
      result.readinessSnapshots[TEST_NODE_ID],
      'snapshot present for target node',
    );
    t.equal(
      result.readinessSnapshots[TEST_NODE_ID][
        READINESS_SNAPSHOT_KEY.NODE_ID
      ],
      TEST_NODE_ID,
    );
    t.ok(
      result.readinessSnapshots[TEST_NODE_ID][
        READINESS_SNAPSHOT_KEY.DIMENSIONS
      ],
    );
    t.equal(
      result.readinessSnapshots[TEST_NODE_ID][
        READINESS_SNAPSHOT_KEY.DECISION_DIMENSION
      ],
      CONTROL_PLANE_READINESS_DIMENSION.PROVISIONING_ELIGIBLE,
    );
    t.equal(
      result.readinessSnapshots[TEST_NODE_ID][
        READINESS_SNAPSHOT_KEY.OBSERVED_AT
      ],
      readiness.observedAt,
    );
  });

// --- RebalanceCoordinator persists readiness snapshot in stepsHistory ---

test('coordinator createOperation persists readiness snapshot in initial step',
  async (t) => {
    initializeConfig();
    const targetNodeId = 'node-target-1';
    const readiness = createReadiness(targetNodeId, {
      lifecycleState: 'running',
      reasons: [{code: 'test_reason', dimension: 'loadReady'}],
    });
    const readinessService = createReadinessService({
      [targetNodeId]: readiness,
    });
    const storageAccountingService = {
      estimateReplicaBytes() {
        return TEST_ESTIMATED_BYTES;
      },
    };
    const storageAdmissionService = {
      async checkAdd() {
        return {
          allowed: true,
          decisionType: STORAGE_ADMISSION_DECISION_TYPE.ADMITTED,
          readinessSnapshots: {
            [targetNodeId]:
              ControlPlaneReadinessService.compactSnapshotSummary(
                readiness,
                CONTROL_PLANE_READINESS_DIMENSION.PROVISIONING_ELIGIBLE,
              ),
          },
        };
      },
    };

    const canonicalStore = createCanonicalOperationStore(t);
    const executeCanonicalQuery = canonicalStore.executeQuery;
    const coordinator = new RebalanceCoordinator({
      nodeId: 'node-local',
      systemTableCache: {
        get() {
          return null;
        },
      },
      cdcIntegrationService: {
      },
      tablePolicyService: {
        async getPolicyForPartition() {
          return {targetReplicaCount: 3, minReplicaCount: 1};
        },
      },
      messageRouter: {
        async deliver() {
          return buildDeliveryEnvelope({acknowledged: true}, {status: 'initiated'});
        },
      },
      sqlQueryEngine: {
        executeQuery: executeCanonicalQuery,
      },
      controlPlaneReadinessService: readinessService,
      controlPlaneSystemTableGateway: canonicalStore.gateway,
      storageAccountingService,
      storageAdmissionService,
      enableTimeouts: false,
    });
    coordinator.initialize();
    coordinator.isPlacementAdmissionManagedEntityType = () => false;

    try {
      const operation = await coordinator.createOperation({
        type: 'ADD',
        partitionId: 'partition-1',
        nodeId: targetNodeId,
        deferDispatchUntilBootstrapTopology: true,
      });

      t.ok(operation, 'operation created');
      const reservationInsertIndex = canonicalStore.sqlCalls.findIndex(
        ({sql}) => sql.includes('INSERT OR IGNORE INTO storage_reservations'),
      );
      t.ok(reservationInsertIndex >= 0,
        'the production reservation INSERT executes against the canonical schema');
      t.ok(canonicalStore.sqlCalls.slice(reservationInsertIndex + 1).some(
        ({sql, params}) =>
          sql.includes('FROM replica_operations WHERE operation_id = ?') &&
          params[0] === operation.operationId,
      ), 'reservation adoption performs the strict operation-owner read');
      const persistedOperation = (await executeCanonicalQuery(
        'SELECT * FROM replica_operations WHERE operation_id = ?',
        [operation.operationId],
      )).rows[0];
      const persistedStepsHistory = JSON.parse(
        persistedOperation.steps_history,
      );
      const persistedReservationCount = (await executeCanonicalQuery(
        'SELECT COUNT(*) AS count FROM storage_reservations ' +
        'WHERE operation_id = ?', [operation.operationId],
      )).rows[0].count;
      t.equal(persistedReservationCount, 1,
        'the readiness fixture owns one real reservation row');
      t.ok(persistedStepsHistory, 'stepsHistory was persisted');
      t.ok(
        persistedStepsHistory.length > 0,
        'stepsHistory has entries',
      );

      const initialStep = persistedStepsHistory[0];
      const initialSnapshot =
        initialStep[OPERATION_METADATA_KEY.READINESS_SNAPSHOT];
      t.ok(
        initialSnapshot,
        'initial step has readinessSnapshot',
      );
      t.equal(
        initialSnapshot[READINESS_SNAPSHOT_KEY.NODE_ID],
        targetNodeId,
      );
      t.same(
        initialSnapshot[READINESS_SNAPSHOT_KEY.REASON_CODES],
        ['test_reason'],
      );
      t.equal(
        initialSnapshot[READINESS_SNAPSHOT_KEY.DECISION_DIMENSION],
        CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE,
      );
      t.equal(initialSnapshot.eligible, true);
      t.equal(initialSnapshot[READINESS_SNAPSHOT_KEY.LIFECYCLE_STATE], 'running');
      t.equal(typeof initialSnapshot.publicationReady, 'boolean');
      t.equal(READINESS_SNAPSHOT_KEY.DIMENSIONS in initialSnapshot, false,
        'persisted creation step omits heavy dimensions map');
      t.equal(READINESS_SNAPSHOT_KEY.RUNTIME_AUTHORITY in initialSnapshot, false,
        'persisted creation step omits heavy runtimeAuthority object');
      t.equal(
        READINESS_SNAPSHOT_KEY.PROJECTION_READINESS_CONTRACT in initialSnapshot,
        false,
        'persisted creation step omits projectionReadinessContract',
      );
      const initialSnapshotBytes = Buffer.byteLength(
        JSON.stringify(initialSnapshot),
      );
      t.ok(
        initialSnapshotBytes <= 300,
        `creation step readinessSnapshot stays <= 300 B (${initialSnapshotBytes} B)`,
      );
    } finally {
      await coordinator.shutdown();
    }
  });

// --- ReplicaDispatchService includes readiness snapshot in dispatch event ---

test('dispatch service emits readiness snapshot with dispatch event',
  async (t) => {
    initializeConfig();
    const targetNodeId = 'node-dispatch-target';
    const readiness = createReadiness(targetNodeId, {
      lifecycleState: 'running',
    });
    const readinessService = createReadinessService({
      [targetNodeId]: readiness,
    });

    const now = Date.now();
    let dispatchedEvent = null;
    const dispatchService = new ReplicaDispatchService({
      nodeId: 'node-local',
      messageRouter: {
        async deliver() {
          return buildDeliveryEnvelope({acknowledged: true}, {status: 'initiated'});
        },
      },
      cdcIntegrationService: {
      },
      systemTableCache: {
        get() {
          return null;
        },
        getAll() {
          return [];
        },
        onCacheChange() {},
        offCacheChange() {},
      },
      rebalanceCoordinator: {
        async dispatchOperation() {
          return {success: true};
        },
        on() {},
        off() {},
      },
      controlPlaneReadinessService: readinessService,
    });

    t.teardown(() => dispatchService.stop());
    dispatchService.on(DISPATCH_EVENT.OPERATION_DISPATCHED, (event) => {
      dispatchedEvent = event;
    });

    const row = {
      operation_id: 'op-dispatch-1',
      type: 'ADD',
      partition_id: 'partition-1',
      entity_type: SERVICE_TYPE.PARTITION,
      entity_id: 'partition-1',
      replica_id: 'partition-1-r1',
      source_node_id: 'node-local',
      target_node_id: targetNodeId,
      status: ReplicaStatus.PENDING,
      workflow_step: WORKFLOW_STEP.PENDING,
      created_at: now,
      updated_at: now,
      completed_at: null,
      error_message: null,
      steps_history: JSON.stringify([{step: WORKFLOW_STEP.PENDING, timestamp: now}]),
    };

    await dispatchService.dispatchOperationRow(row);

    t.ok(dispatchedEvent, 'dispatch event was emitted');
    t.ok(
      dispatchedEvent.readinessSnapshot,
      'dispatch event includes readinessSnapshot',
    );
    t.equal(
      dispatchedEvent.readinessSnapshot[READINESS_SNAPSHOT_KEY.NODE_ID],
      targetNodeId,
    );
    t.ok(
      dispatchedEvent.readinessSnapshot[
        READINESS_SNAPSHOT_KEY.DIMENSIONS
      ],
    );
  });

test('dispatch service passes row metadata through direct dispatch',
  async (t) => {
    initializeConfig();
    const targetNodeId = 'node-dispatch-target';
    const readiness = createReadiness(targetNodeId);
    const readinessService = createReadinessService({
      [targetNodeId]: readiness,
    });

    let capturedOperation = null;
    const dispatchService = new ReplicaDispatchService({
      nodeId: 'node-local',
      messageRouter: {
        async deliver() {
          return buildDeliveryEnvelope({acknowledged: true}, {status: 'initiated'});
        },
      },
      cdcIntegrationService: {
      },
      systemTableCache: {
        get() {
          return null;
        },
        getAll() {
          return [];
        },
        onCacheChange() {},
        offCacheChange() {},
      },
      rebalanceCoordinator: {
        async dispatchOperation(operation) {
          capturedOperation = operation;
          return {success: true};
        },
        on() {},
        off() {},
      },
      controlPlaneReadinessService: readinessService,
    });

    const row = {
      operation_id: 'op-dispatch-bootstrap',
      type: 'ADD',
      partition_id: 'partition-1',
      entity_type: SERVICE_TYPE.PARTITION,
      entity_id: 'partition-1',
      replica_id: 'partition-1-r1',
      source_node_id: 'node-local',
      target_node_id: targetNodeId,
      status: 'pending',
      workflow_step: WORKFLOW_STEP.PENDING,
      created_at: Date.now(),
      updated_at: Date.now(),
      steps_history: JSON.stringify([{
        [OPERATION_METADATA_KEY.REPLICA_IDS]: ['partition-1-r1'],
        [OPERATION_METADATA_KEY.PEER_ADDRESSES]: ['node-a:8080'],
        [OPERATION_METADATA_KEY.BOOTSTRAP_TABLE_METADATA]: {
          table_id: 'table-1',
          table_name: 'benchmark_events',
        },
        [OPERATION_METADATA_KEY.BOOTSTRAP_PARTITION_METADATA]: {
          partition_id: 'partition-1',
          table_id: 'table-1',
        },
      }]),
    };

    await dispatchService.dispatchOperationRow(row);

    t.ok(capturedOperation, 'dispatch coordinator received an operation');
    t.same(
      capturedOperation.replicaIds,
      ['partition-1-r1'],
      'dispatch uses replica metadata from the row context',
    );
    t.same(
      capturedOperation.peerAddresses,
      ['node-a:8080'],
      'dispatch uses peer metadata from the row context',
    );
    t.same(
      capturedOperation.bootstrapTableMetadata,
      {
        table_id: 'table-1',
        table_name: 'benchmark_events',
      },
      'dispatch uses bootstrap table metadata from the row context',
    );
    t.same(
      capturedOperation.bootstrapPartitionMetadata,
      {
        partition_id: 'partition-1',
        table_id: 'table-1',
      },
      'dispatch uses bootstrap partition metadata from the row context',
    );
  });

test('dispatch service emits failure event when target is not ready',
  async (t) => {
    initializeConfig();
    const targetNodeId = 'node-dispatch-blocked';
    const readiness = createReadiness(targetNodeId, {
      dimensions: {
        [CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE]: false,
      },
    });
    const readinessService = createReadinessService({
      [targetNodeId]: readiness,
    });

    const now = Date.now();
    let failureEvent = null;
    const dispatchService = new ReplicaDispatchService({
      nodeId: 'node-local',
      messageRouter: {
        async deliver() {
          return buildDeliveryEnvelope({acknowledged: true}, {status: 'initiated'});
        },
      },
      cdcIntegrationService: {
      },
      systemTableCache: {
        get() {
          return null;
        },
        getAll() {
          return [];
        },
        onCacheChange() {},
        offCacheChange() {},
      },
      rebalanceCoordinator: {
        async dispatchOperation() {
          t.fail('dispatch should not run for a not-ready target');
        },
        on() {},
        off() {},
      },
      controlPlaneReadinessService: readinessService,
    });
    t.teardown(() => {
      dispatchService.stop();
    });

    dispatchService.on(DISPATCH_EVENT.OPERATION_FAILED, (event) => {
      failureEvent = event;
    });

    await dispatchService.dispatchOperationRow({
      operation_id: 'op-dispatch-blocked',
      type: 'ADD',
      partition_id: 'partition-1',
      entity_type: SERVICE_TYPE.PARTITION,
      entity_id: 'partition-1',
      replica_id: 'partition-1-r1',
      source_node_id: 'node-local',
      target_node_id: targetNodeId,
      status: ReplicaStatus.PENDING,
      workflow_step: WORKFLOW_STEP.PENDING,
      created_at: now,
      updated_at: now,
      completed_at: null,
      error_message: null,
      steps_history: JSON.stringify([{step: WORKFLOW_STEP.PENDING, timestamp: now}]),
    });

    t.ok(failureEvent, 'dispatch failure event was emitted');
    t.equal(
      failureEvent.reason,
      'target_node_not_ready',
      'failure event reports readiness gate reason',
    );
    t.equal(
      failureEvent.targetNodeId,
      targetNodeId,
      'failure event reports target node',
    );
    t.ok(
      failureEvent.readinessSnapshot,
      'failure event includes readiness snapshot',
    );
  });

// --- Coordinator updateStep persists readiness snapshot ---

test('coordinator updateStep persists readiness snapshot in step entry',
  async (t) => {
    initializeConfig();
    const targetNodeId = 'node-step-target';
    const readiness = createReadiness(targetNodeId, {
      lifecycleState: 'running',
    });
    const readinessService = createReadinessService({
      [targetNodeId]: readiness,
    });

    const canonicalStore = createCanonicalOperationStore(t);
    const coordinator = new RebalanceCoordinator({
      nodeId: 'node-local',
      systemTableCache: {
        get() {
          return null;
        },
      },
      cdcIntegrationService: {
      },
      tablePolicyService: {
        async getPolicyForPartition() {
          return {targetReplicaCount: 3, minReplicaCount: 1};
        },
      },
      messageRouter: {
        async deliver() {
          return buildDeliveryEnvelope({acknowledged: true}, {status: 'initiated'});
        },
      },
      sqlQueryEngine: {executeQuery: canonicalStore.executeQuery},
      controlPlaneSystemTableGateway: canonicalStore.gateway,
      controlPlaneReadinessService: readinessService,
      transactionCoordinator: createTransactionCoordinator(),
      enableTimeouts: false,
    });
    coordinator.initialize();

    try {
      const now = Date.now();
      const operation = {
        operationId: 'op-step-test',
        type: 'ADD',
        partitionId: 'partition-1',
        entityType: SERVICE_TYPE.PARTITION,
        entityId: 'partition-1',
        replicaId: 'partition-1-r1',
        sourceNodeId: 'node-local',
        targetNodeId,
        status: ReplicaStatus.PENDING,
        workflowStep: WORKFLOW_STEP.PENDING,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
        errorMessage: null,
        stepsHistory: [{step: WORKFLOW_STEP.PENDING, timestamp: now}],
      };

      const inserted = await coordinator.repository.persistNewOperation(operation);
      t.equal(inserted, true, 'the founding PENDING row was inserted');
      await coordinator.updateStep(operation, WORKFLOW_STEP.SENDING);

      const persisted = (await canonicalStore.executeQuery(
        'SELECT * FROM replica_operations WHERE operation_id = ?',
        [operation.operationId],
      )).rows[0];
      t.equal(persisted.workflow_step, WORKFLOW_STEP.SENDING);
      t.equal(persisted.status, WORKFLOW_STEP_TO_STATUS[WORKFLOW_STEP.SENDING]);
      const sendingEntry = JSON.parse(persisted.steps_history).find(
        (e) => e.step === WORKFLOW_STEP.SENDING,
      );
      t.ok(sendingEntry, 'SENDING step entry exists');
      const sendingSnapshot =
        sendingEntry[OPERATION_METADATA_KEY.READINESS_SNAPSHOT];
      t.ok(
        sendingSnapshot,
        'SENDING step has readinessSnapshot',
      );
      t.equal(
        sendingSnapshot[READINESS_SNAPSHOT_KEY.NODE_ID],
        targetNodeId,
      );
      t.equal(
        sendingSnapshot[READINESS_SNAPSHOT_KEY.DECISION_DIMENSION],
        CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE,
      );
      t.equal(sendingSnapshot.eligible, true);
      t.equal(sendingSnapshot[READINESS_SNAPSHOT_KEY.LIFECYCLE_STATE], 'running');
      t.equal(typeof sendingSnapshot.publicationReady, 'boolean');
      t.equal(READINESS_SNAPSHOT_KEY.DIMENSIONS in sendingSnapshot, false,
        'updateStep omits heavy dimensions map');
      t.equal(READINESS_SNAPSHOT_KEY.RUNTIME_AUTHORITY in sendingSnapshot, false,
        'updateStep omits heavy runtimeAuthority object');
      t.equal(
        READINESS_SNAPSHOT_KEY.PROJECTION_READINESS_CONTRACT in sendingSnapshot,
        false,
        'updateStep omits projectionReadinessContract',
      );
      const sendingSnapshotBytes = Buffer.byteLength(
        JSON.stringify(sendingSnapshot),
      );
      t.ok(
        sendingSnapshotBytes <= 300,
        `updateStep readinessSnapshot stays <= 300 B (${sendingSnapshotBytes} B)`,
      );
    } finally {
      await coordinator.shutdown();
    }
  });

test('claimPriorityDispatchTransition delegates to canonical bounded step ' +
  'builder and persists <= 300 B readinessSnapshot', async (t) => {
  initializeConfig();
  const targetNodeId = '00000000-0000-4000-8000-000000000002';
  const readiness = createReadiness(targetNodeId, {
    lifecycleState: 'running',
    dimensions: {
      [CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE]: true,
      [CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_PUBLISHED]: true,
    },
    reasons: [{code: 'planning_snapshot_refresh_pending'}],
  });
  const readinessService = createReadinessService({
    [targetNodeId]: readiness,
  });

  const canonicalStore = createCanonicalOperationStore(t);
  const coordinator = new RebalanceCoordinator({
    nodeId: 'node-local',
    systemTableCache: {
      get() {
        return null;
      },
    },
    cdcIntegrationService: {},
    tablePolicyService: {
      async getPolicyForPartition() {
        return {targetReplicaCount: 3, minReplicaCount: 1};
      },
    },
    messageRouter: {
      async deliver() {
        return buildDeliveryEnvelope({acknowledged: true}, {status: 'initiated'});
      },
    },
    sqlQueryEngine: {executeQuery: canonicalStore.executeQuery},
    controlPlaneSystemTableGateway: canonicalStore.gateway,
    controlPlaneReadinessService: readinessService,
    transactionCoordinator: createTransactionCoordinator(),
    enableTimeouts: false,
  });
  coordinator.initialize();

  try {
    const now = Date.now();
    const operation = {
      operationId: 'op-priority-claim-compact',
      type: 'ADD',
      partitionId: 'replica_operations-p1',
      entityType: SERVICE_TYPE.PARTITION,
      entityId: 'replica_operations-p1',
      replicaId: 'replica_operations-p1-r2',
      sourceNodeId: 'node-local',
      targetNodeId,
      status: ReplicaStatus.PENDING,
      workflowStep: WORKFLOW_STEP.PENDING,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      errorMessage: null,
      [OPERATION_METADATA_KEY.TARGET_NODE_BOOT_INCARNATION]: 4,
      stepsHistory: [{
        step: WORKFLOW_STEP.PENDING,
        timestamp: now,
        [OPERATION_METADATA_KEY.TARGET_NODE_BOOT_INCARNATION]: 4,
      }],
    };
    const inserted = await coordinator.repository.persistNewOperation(operation);
    t.equal(inserted, true);

    const claimed = await coordinator.workflowOwner
      .claimPriorityDispatchTransition(operation);
    t.ok(claimed, 'priority claim succeeded');

    const persisted = (await canonicalStore.executeQuery(
      'SELECT * FROM replica_operations WHERE operation_id = ?',
      [operation.operationId],
    )).rows[0];
    const sendingEntry = JSON.parse(persisted.steps_history).find(
      (entry) => entry.step === WORKFLOW_STEP.SENDING,
    );
    t.ok(sendingEntry, 'priority claim persisted SENDING entry');
    t.equal(
      sendingEntry[OPERATION_METADATA_KEY.TARGET_NODE_BOOT_INCARNATION],
      4,
      'deduplicated step builder preserves targetNodeBootIncarnation',
    );
    const snapshot = sendingEntry[OPERATION_METADATA_KEY.READINESS_SNAPSHOT];
    t.same(snapshot, {
      nodeId: targetNodeId,
      decisionDimension:
        CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE,
      eligible: true,
      lifecycleState: 'running',
      publicationReady: true,
      reasonCodes: ['planning_snapshot_refresh_pending'],
    });
    const bytes = Buffer.byteLength(JSON.stringify(snapshot));
    t.ok(bytes <= 300,
      `claimPriorityDispatchTransition snapshot stays <= 300 B (${bytes} B)`);
  } finally {
    await coordinator.shutdown();
  }
});
