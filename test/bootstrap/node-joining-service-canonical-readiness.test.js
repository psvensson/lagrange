/**
 * Tests for Node Joining Service.
 * Requirements: 7.8, 7.10, 7.11, 7.14
 */

import {LOCAL_MACHINE_HOST_ID} from '../test-helpers/declared-node-host.js';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {test} from '../../src/test-helpers/tap.js';
import {
  NodeJoiningService,
} from '../../src/bootstrap/node-joining-service.js';
import {NodeService} from '../../src/node/node-service.js';
import {
  initializeTestEnvironment,
} from './node-joining-service-test-support.js';
import {CACHE_HYDRATION_TABLES} from '../../src/cache/cache-constants.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {
} from '../../src/bootstrap/shared/partition-service-activation.js';
import {
} from '../../src/control-plane/control-plane-kernel-ingress.js';
import {
} from '../../src/bootstrap/join-session-store.js';
import {
  JOINING_LOG_MSG,
} from '../../src/bootstrap/node-joining-constants.js';
import {
} from '../../src/control-plane/membership-lifecycle-controller.js';
import {
  CONTROL_PLANE_READINESS_DIMENSION,
} from '../../src/control-plane/control-plane-readiness-constants.js';
import {
} from '../../src/control-plane/owner-contract-outcome.js';
import {
} from '../../src/control-plane/control-plane-constants.js';
import {
} from '../../src/query/query-constants.js';
import {
} from '../../src/bootstrap/bootstrap-constants.js';
import {
} from '../../src/bootstrap/join-promotion-state-owner.js';
import {
  CDC_OPERATION,
  COLUMN,
  ENDPOINT_STATUS,
  SERVICE_TYPE,
  SERVICE_STATUS,
  STATE,
  TABLES,
  TRANSPORT_TYPE,
} from '../../src/constants/index.js';
import {META_SERVICE_ID} from '../../src/constants/wasm-meta.js';
import {FIXTURE_ENDPOINT_INCARNATION} from
  '../test-helpers/endpoint-incarnation-fixture.js';


function attachStartupAuthority(service, canonicalStartupNodeIds) {
  service.rebalanceCoordinator = {
    controlPlaneReadinessService: {
      getStartupAuthoritySnapshotSync: () => ({
        authorityAvailable: true,
        canonicalStartupNodeIds,
      }),
    },
  };
}

test('NodeJoiningService - canonical readiness accepts local kernel ingress',
  async (t) => {
    initializeTestEnvironment();

    const service = new NodeJoiningService({
      hostId: LOCAL_MACHINE_HOST_ID,
      bootIncarnation: 1,
      nodeId: 'joining-node-local-ingress',
      nodeAddress: 'ws://localhost:9090',
      seedNodeAddress: 'http://localhost:8080',
    });
    service.bootstrapResponse = {
      messageGroupAssignment: {
        groupId: 'mg-1',
        peerAddresses: ['seed-node/message-group/mg-1-r1'],
      },
    };
    service.messageRouter = {
      getConnectionState() {
        return STATE.DISCONNECTED;
      },
    };
    service.messageGroupServices.set('mg-local-r1', {
      groupId: 'mg-1',
      unifiedAddress:
        'joining-node-local-ingress/message-group/mg-local-r1',
      isLeaderReplica: () => true,
      isMetadataIngressReady: () => true,
    });

    const snapshot = service.joinReadinessEvaluator
      .buildCanonicalJoinReadinessSnapshot({
        systemTableCache: new SystemTableCache(),
        tableName: TABLES.SERVICES,
      });

    t.equal(
      snapshot.controlPlaneTargetAddress,
      'joining-node-local-ingress/message-group/mg-local-r1',
      'local kernel ingress should be preferred for readiness checks',
    );
    t.equal(
      snapshot.routingReady,
      true,
      'local control-plane ingress should satisfy routing readiness',
    );
  },
);

test('NodeJoiningService - canonical readiness snapshot tracks active required node IDs',
  async (t) => {
    initializeTestEnvironment();

    const service = new NodeJoiningService({
      hostId: LOCAL_MACHINE_HOST_ID,
      bootIncarnation: 1,
      nodeId: 'joining-node-required-node-ids',
      nodeAddress: 'ws://localhost:9090',
      seedNodeAddress: 'http://localhost:8080',
    });
    attachStartupAuthority(service, [
      'seed-node',
      'joining-node-required-node-ids',
    ]);
    const cache = new SystemTableCache();

    cache.applySystemTableChange(TABLES.NODES, CDC_OPERATION.UPSERT, {
      boot_incarnation: FIXTURE_ENDPOINT_INCARNATION,
      [COLUMN.NODE_ID]: 'seed-node',
      [COLUMN.STATUS]: 'active',
    });
    cache.applySystemTableChange(TABLES.NODES, CDC_OPERATION.UPSERT, {
      boot_incarnation: FIXTURE_ENDPOINT_INCARNATION,
      [COLUMN.NODE_ID]: 'joining-node-required-node-ids',
      [COLUMN.STATUS]: 'active',
    });

    const snapshot = service.joinReadinessEvaluator
      .buildCanonicalJoinReadinessSnapshot({
        systemTableCache: cache,
        tableName: TABLES.SERVICES,
      });

    t.same(
      snapshot.requiredNodeIds.sort(),
      ['joining-node-required-node-ids', 'seed-node'],
      'canonical readiness snapshot should retain active node diagnostics',
    );
  });

test('NodeJoiningService - canonical readiness snapshot does not use partial readiness cohorts when startup authority is available',
  async (t) => {
    initializeTestEnvironment();

    const JOINING_NODE_ID = 'joining-node-startup-authority-empty';
    const PARTIAL_READY_NODE_ID = 'seed-node';
    const service = new NodeJoiningService({
      hostId: LOCAL_MACHINE_HOST_ID,
      bootIncarnation: 1,
      nodeId: JOINING_NODE_ID,
      nodeAddress: 'ws://localhost:9090',
      seedNodeAddress: 'http://localhost:8080',
    });
    service.rebalanceCoordinator = {
      controlPlaneReadinessService: {
        getStartupAuthoritySnapshotSync: () => ({
          authorityAvailable: true,
          canonicalStartupNodeIds: [],
        }),
        getNodeReadinessSync: () => ({
          dimensions: {
            [CONTROL_PLANE_READINESS_DIMENSION
              .CONTROL_PLANE_RECOVERY_ELIGIBLE]: true,
          },
        }),
      },
    };
    const cache = new SystemTableCache();

    cache.applySystemTableChange(TABLES.NODES, CDC_OPERATION.UPSERT, {
      boot_incarnation: FIXTURE_ENDPOINT_INCARNATION,
      [COLUMN.NODE_ID]: PARTIAL_READY_NODE_ID,
      [COLUMN.STATUS]: 'active',
    });
    cache.applySystemTableChange(TABLES.NODES, CDC_OPERATION.UPSERT, {
      boot_incarnation: FIXTURE_ENDPOINT_INCARNATION,
      [COLUMN.NODE_ID]: JOINING_NODE_ID,
      [COLUMN.STATUS]: 'active',
    });

    const snapshot = service.joinReadinessEvaluator
      .buildCanonicalJoinReadinessSnapshot({
        systemTableCache: cache,
        tableName: TABLES.SERVICES,
      });

    t.same(
      snapshot.requiredNodeIds,
      [JOINING_NODE_ID],
      'available startup authority should prevent partial readiness cohorts from owning join diagnostics',
    );
  });

test('NodeJoiningService - canonical readiness snapshot uses startup authority with bootstrap topology metadata when cache is incomplete',
  async (t) => {
    initializeTestEnvironment();

    const service = new NodeJoiningService({
      hostId: LOCAL_MACHINE_HOST_ID,
      bootIncarnation: 1,
      nodeId: 'joining-node-topology-meta',
      nodeAddress: 'ws://localhost:9090',
      seedNodeAddress: 'http://localhost:8080',
    });
    attachStartupAuthority(service, [
      'seed-node',
      'joining-node-topology-meta',
    ]);
    service.bootstrapResponse = {
      currentEpoch: {
        epoch: 7,
        assignments: {},
        proposedBy: 'seed-node',
        timestamp: '1740000000000:1:seed-node',
      },
      topologySnapshotMeta: {
        topologyEpoch: 7,
        activeNodeIds: ['seed-node', 'joining-node-topology-meta'],
        hydrationTables: CACHE_HYDRATION_TABLES,
        tableRowCounts: {
          [TABLES.NODES]: 2,
        },
      },
      systemTableSnapshots: {
        nodes: [
          {[COLUMN.NODE_ID]: 'seed-node', [COLUMN.STATUS]: 'active'},
          {[COLUMN.NODE_ID]: 'joining-node-topology-meta', [COLUMN.STATUS]: 'active'},
        ],
      },
    };

    const snapshot = service.joinReadinessEvaluator
      .buildCanonicalJoinReadinessSnapshot({
        systemTableCache: new SystemTableCache(),
        tableName: TABLES.SERVICES,
      });

    t.same(
      snapshot.requiredNodeIds.sort(),
      ['joining-node-topology-meta', 'seed-node'],
      'required-node diagnostics should come from readiness-owned startup authority',
    );
    t.equal(
      snapshot.topologySnapshotEpoch,
      7,
      'snapshot diagnostics should include the bootstrap topology epoch',
    );
    t.equal(
      snapshot.appliedTopologyEpoch,
      0,
      'snapshot diagnostics should include the locally applied topology epoch',
    );
    t.equal(
      snapshot.snapshotRevision,
      7,
      'snapshot diagnostics should surface the bootstrap topology revision',
    );
    t.equal(
      snapshot.snapshotResumeToken,
      'control-plane-revision:topology_epoch:7',
      'snapshot diagnostics should expose the bootstrap resume token',
    );
  });

test('NodeJoiningService - canonical readiness snapshot surfaces behind revisions when topology metadata regresses',
  async (t) => {
    initializeTestEnvironment();

    const service = new NodeJoiningService({
      hostId: LOCAL_MACHINE_HOST_ID,
      bootIncarnation: 1,
      nodeId: 'joining-node-topology-regression',
      nodeAddress: 'ws://localhost:9090',
      seedNodeAddress: 'http://localhost:8080',
    });
    service.systemCacheHydrated = true;
    service.bootstrapTopologySnapshotHydratedAtMs = 1000;
    service.bootstrapTopologySnapshotMeta = {
      topologyEpoch: 7,
      activeNodeIds: ['seed-node', 'joining-node-topology-regression'],
    };

    const firstSnapshot = service.joinReadinessEvaluator
      .buildCanonicalJoinReadinessSnapshot({
        systemTableCache: new SystemTableCache(),
        tableName: TABLES.SERVICES,
      });

    service.bootstrapTopologySnapshotMeta = {
      topologyEpoch: 6,
      activeNodeIds: ['seed-node', 'joining-node-topology-regression'],
    };

    const regressedSnapshot = service.joinReadinessEvaluator
      .buildCanonicalJoinReadinessSnapshot({
        systemTableCache: new SystemTableCache(),
        tableName: TABLES.SERVICES,
      });

    t.equal(
      firstSnapshot.snapshotRevisionState,
      'current',
      'first observed snapshot should establish the current revision baseline',
    );
    t.equal(
      regressedSnapshot.snapshotRevisionState,
      'behind',
      'regressed topology metadata should surface an explicit behind-revision state',
    );
    t.equal(
      regressedSnapshot.snapshotExpectedMinimumRevision,
      7,
      'regressed snapshot diagnostics should preserve the required minimum revision',
    );
    t.equal(
      regressedSnapshot.snapshotRevisionGap,
      1,
      'regressed snapshot diagnostics should expose the missing revision gap',
    );
  });

test('NodeJoiningService - canonical join timeout preserves topology diagnostics',
  async (t) => {
    initializeTestEnvironment();

    let now = 0;
    const errorEvents = [];
    const service = new NodeJoiningService({
      hostId: LOCAL_MACHINE_HOST_ID,
      bootIncarnation: 1,
      nodeId: 'joining-node-join-gate-3',
      nodeAddress: 'ws://localhost:9090',
      seedNodeAddress: 'http://localhost:8080',
      now: () => now,
      sleep: async (delayMs = 0) => {
        now += delayMs;
      },
      config: {
        joinReadinessTimeoutMs: 20,
        joinReadinessPollIntervalMs: 5,
      },
    });
    service.systemCacheHydrated = true;
    service.logger = {
      debug() {},
      info() {},
      warn() {},
      error(message, context) {
        errorEvents.push({message, context});
      },
    };
    service.joinReadinessSnapshotProvider = async () => ({
      routingReady: true,
      topologyReady: false,
      requiredSchemaVersion: '1740589945123:7:seed-1',
      appliedSchemaVersion: '1740589945123:7:seed-1',
      missingLeaders: {
        [TABLES.NODE_ENDPOINTS]: ['seed-node'],
      },
      inFlightReplicaOperations: 1,
      inFlightReplicaOperationDetails: [{
        operationId: 'op-1',
        type: 'MOVE_REPLICA',
        partitionId: 'services-p1',
        replicaId: 'services-p1-r2',
        sourceNodeId: 'seed-node',
        targetNodeId: 'joining-node-join-gate-3',
        status: 'pending',
        workflowStep: 'ASSIGNED',
        completedAt: null,
      }],
      missingNodeEndpointNodeIds: ['joining-node-join-gate-3'],
    });

    let thrownError = null;
    try {
      await service.joinReadinessEvaluator
        .waitForCanonicalJoinReadinessConvergence();
    } catch (error) {
      thrownError = error;
    }

    t.equal(thrownError?.code, 'JOIN_READINESS_TIMEOUT',
      'timeout should surface the canonical join readiness error code');
    t.same(
      thrownError?.joinReadiness?.missingNodeEndpointNodeIds,
      ['joining-node-join-gate-3'],
      'timeout should retain missing websocket endpoint diagnostics',
    );
    t.equal(
      thrownError?.joinReadiness?.inFlightReplicaOperations,
      1,
      'timeout should retain in-flight replica operation counts',
    );
    t.equal(
      thrownError?.joinReadiness?.timeoutKind,
      'no_progress',
      'timeout should classify stagnant readiness as no_progress',
    );
    t.same(
      thrownError?.joinReadiness?.inFlightReplicaOperationDetails,
      [{
        operationId: 'op-1',
        type: 'MOVE_REPLICA',
        partitionId: 'services-p1',
        replicaId: 'services-p1-r2',
        sourceNodeId: 'seed-node',
        targetNodeId: 'joining-node-join-gate-3',
        status: 'pending',
        workflowStep: 'ASSIGNED',
        completedAt: null,
      }],
      'timeout should retain in-flight replica operation details',
    );
    // The spent readiness bound is reported once as wait_bound_spent; the
    // former timeout diagnostics ride in lastObserved.
    const spentEvents = errorEvents.filter(
      (event) => event.context?.event === 'wait_bound_spent');
    t.equal(spentEvents.length, 1, 'timeout logs exactly one wait_bound_spent');
    t.equal(spentEvents[0]?.context?.wait, 'joinReadinessTimeoutMs',
      'timeout log names the spent join-readiness bound');
    t.same(
      spentEvents[0]?.context?.lastObserved?.missingNodeEndpointNodeIds,
      ['joining-node-join-gate-3'],
      'timeout log should include missing websocket endpoint diagnostics',
    );
    t.equal(
      spentEvents[0]?.context?.lastObserved?.timeoutKind,
      'no_progress',
      'timeout log should classify stagnant readiness explicitly',
    );
  });

test('NodeJoiningService - canonical readiness blocked log includes control-plane diagnostics',
  async (t) => {
    initializeTestEnvironment();

    let now = 0;
    const warnEvents = [];
    const service = new NodeJoiningService({
      hostId: LOCAL_MACHINE_HOST_ID,
      bootIncarnation: 1,
      nodeId: 'joining-node-join-gate-blocked',
      nodeAddress: 'ws://localhost:9090',
      seedNodeAddress: 'http://localhost:8080',
      now: () => now,
      sleep: async (delayMs = 0) => {
        now += delayMs;
      },
      config: {
        joinReadinessTimeoutMs: 6,
        joinReadinessPollIntervalMs: 2,
      },
    });
    service.systemCacheHydrated = true;
    service.logger = {
      debug() {},
      info() {},
      warn(message, context) {
        warnEvents.push({message, context});
      },
      error() {},
    };
    service.joinReadinessSnapshotProvider = async () => ({
      routingReady: false,
      topologyReady: false,
      requiredSchemaVersion: '1740589945123:7:seed-1',
      appliedSchemaVersion: '1740589945123:7:seed-1',
      missingNodeEndpointNodeIds: ['joining-node-join-gate-blocked'],
      controlPlaneTargetAddress: 'seed-node/message-group/mg-1-r1',
      controlPlaneTargetCandidates: [
        'joining-node-join-gate-blocked/message-group/mg-local-r1',
        'seed-node/message-group/mg-1-r1',
      ],
      controlPlaneTargetConnectionStates: {
        'joining-node-join-gate-blocked/message-group/mg-local-r1': 'self',
        'seed-node/message-group/mg-1-r1': STATE.DISCONNECTED,
      },
    });

    try {
      await service.joinReadinessEvaluator
        .waitForCanonicalJoinReadinessConvergence();
    } catch (_error) {
      // Expected timeout for the blocked readiness snapshot.
    }

    t.equal(
      warnEvents[0]?.message,
      JOINING_LOG_MSG.CANONICAL_READINESS_BLOCKED,
      'blocked canonical readiness should emit a progress log',
    );
    t.same(
      warnEvents[0]?.context?.reasons,
      ['routing_not_ready', 'topology_not_ready'],
      'blocked progress log should classify the current readiness reasons',
    );
    t.equal(
      warnEvents[0]?.context?.controlPlaneTargetAddress,
      'seed-node/message-group/mg-1-r1',
      'blocked progress log should include the selected control-plane target',
    );
    t.same(
      warnEvents[0]?.context?.controlPlaneTargetCandidates,
      [
        'joining-node-join-gate-blocked/message-group/mg-local-r1',
        'seed-node/message-group/mg-1-r1',
      ],
      'blocked progress log should include all target candidates',
    );
  });

test('NodeJoiningService - canonical readiness treats self target as unreachable until local query transport is ready',
  async (t) => {
    initializeTestEnvironment();

    const service = new NodeJoiningService({
      hostId: LOCAL_MACHINE_HOST_ID,
      bootIncarnation: 1,
      nodeId: 'joining-node-self-transport-gate',
      nodeAddress: 'ws://localhost:9090',
      seedNodeAddress: 'http://localhost:8080',
    });

    service.messageRouter = {
      getQueryDataPlaneTransportReadiness() {
        return {
          ready: false,
          state: 'deferred',
          reason: 'Query/data-plane message-group transport is not configured',
          retryAfterMs: 100,
        };
      },
    };

    t.equal(
      service.joinReadinessEvaluator.isControlPlaneAddressReachable(
        'joining-node-self-transport-gate/message-group/mg-local-r1',
      ),
      false,
      'self target should stay ineligible while local query transport is deferred',
    );

    service.messageRouter.getQueryDataPlaneTransportReadiness = () => ({
      ready: true,
      state: 'ready',
    });

    t.equal(
      service.joinReadinessEvaluator.isControlPlaneAddressReachable(
        'joining-node-self-transport-gate/message-group/mg-local-r1',
      ),
      true,
      'self target should become reachable once local query transport is ready',
    );
    t.same(
      service.joinReadinessEvaluator.resolveControlPlaneTargetConnectionStates([
        'joining-node-self-transport-gate/message-group/mg-local-r1',
      ]),
      {
        'joining-node-self-transport-gate/message-group/mg-local-r1': 'self',
      },
      'diagnostics should report self once the local query transport is ready',
    );
  });

test('NodeJoiningService - canonical join readiness repairs endpoint visibility',
  async (t) => {
    initializeTestEnvironment();

    const service = new NodeJoiningService({
      hostId: LOCAL_MACHINE_HOST_ID,
      bootIncarnation: 1,
      nodeId: 'joining-node-join-gate-repair',
      nodeAddress: 'ws://localhost:9090',
      seedNodeAddress: 'http://localhost:8080',
      sleep: async () => {},
      config: {
        joinReadinessTimeoutMs: 20,
        joinReadinessPollIntervalMs: 1,
      },
    });
    const cache = new SystemTableCache();
    const repairCalls = [];

    service.systemCacheHydrated = true;
    service.cdcIntegrationService = {sqlQueryEngine: {}};
    service.getMissingSystemServiceLeaders = () => ({});
    service.getBlockingSystemServiceLeaders = (missing) => missing;
    service.joinReadinessSnapshotProvider = async () => {
      return {
        ...service.joinReadinessEvaluator
          .buildCanonicalJoinReadinessSnapshot({systemTableCache: cache}),
        routingReady: true,
        requiredSchemaVersion: '1740589945123:7:seed-1',
        appliedSchemaVersion: '1740589945123:7:seed-1',
      };
    };
    service.backfillPropagatedCacheTablesFromAuthoritativeState = async (tableNames) => {
      repairCalls.push(Array.isArray(tableNames) ? [...tableNames] : []);
      cache.applySystemTableChange(TABLES.NODE_ENDPOINTS, CDC_OPERATION.UPSERT, {
        boot_incarnation: FIXTURE_ENDPOINT_INCARNATION,
        [COLUMN.ENDPOINT_ID]: 'ep-joining-node-join-gate-repair-ws',
        [COLUMN.NODE_ID]: 'joining-node-join-gate-repair',
        [COLUMN.TRANSPORT_TYPE]: TRANSPORT_TYPE.WEBSOCKET,
        [COLUMN.STATUS]: ENDPOINT_STATUS.ACTIVE,
        [COLUMN.UPDATED_AT]: 3,
      });
    };

    cache.applySystemTableChange(TABLES.NODES, CDC_OPERATION.UPSERT, {
      boot_incarnation: FIXTURE_ENDPOINT_INCARNATION,
      [COLUMN.NODE_ID]: 'seed-node',
      [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
    });
    cache.applySystemTableChange(TABLES.NODES, CDC_OPERATION.UPSERT, {
      boot_incarnation: FIXTURE_ENDPOINT_INCARNATION,
      [COLUMN.NODE_ID]: 'joining-node-join-gate-repair',
      [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
    });
    // The joining node's own websocket endpoint row was missed by CDC; only
    // the authoritative repair backfill restores it.

    await service.joinReadinessEvaluator
      .waitForCanonicalJoinReadinessConvergence();

    t.equal(
      repairCalls.length,
      1,
      'canonical readiness should trigger one authoritative repair backfill',
    );
    t.ok(
      repairCalls[0].includes(TABLES.NODE_ENDPOINTS),
      'repair backfill should include discovery-critical node endpoints',
    );
    t.ok(
      repairCalls[0].includes(TABLES.SERVICE_ENDPOINTS),
      'repair backfill still refreshes propagated service_endpoints rows ' +
        'even though join admission does not gate on them',
    );
  });

test('NodeJoiningService - canonical join readiness snapshot waits for endpoint visibility',
  async (t) => {
    initializeTestEnvironment();

    const service = new NodeJoiningService({
      hostId: LOCAL_MACHINE_HOST_ID,
      bootIncarnation: 1,
      nodeId: 'joining-node-endpoint-gate',
      nodeAddress: 'ws://localhost:9090',
      seedNodeAddress: 'http://localhost:8080',
    });
    const cache = new SystemTableCache();

    service.getMissingSystemServiceLeaders = () => ({});
    service.getBlockingSystemServiceLeaders = (missing) => missing;

    cache.applySystemTableChange(TABLES.NODES, CDC_OPERATION.UPSERT, {
      boot_incarnation: FIXTURE_ENDPOINT_INCARNATION,
      [COLUMN.NODE_ID]: 'seed-node',
      [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
    });
    cache.applySystemTableChange(TABLES.NODES, CDC_OPERATION.UPSERT, {
      boot_incarnation: FIXTURE_ENDPOINT_INCARNATION,
      [COLUMN.NODE_ID]: 'joining-node-endpoint-gate',
      [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
    });

    let snapshot = service.joinReadinessEvaluator
      .buildCanonicalJoinReadinessSnapshot({systemTableCache: cache});
    t.equal(snapshot.topologyReady, false, 'topology should fail closed without endpoints');
    t.same(
      snapshot.missingNodeEndpointNodeIds,
      ['joining-node-endpoint-gate'],
      'topology should require websocket node endpoints for the joining node',
    );
    t.equal(
      'missingPostgresWireNodeIds' in snapshot,
      false,
      'join readiness carries no postgres-wire visibility field',
    );

    // A healthy sys-postgres-wire endpoint is an optional runtime service and
    // never substitutes for the bootstrap transport endpoint.
    cache.applySystemTableChange(TABLES.SERVICE_ENDPOINTS, CDC_OPERATION.UPSERT, {
      boot_incarnation: FIXTURE_ENDPOINT_INCARNATION,
      [COLUMN.ENDPOINT_ID]: 'sys-postgres-wire-ep-joining-node-endpoint-gate',
      [COLUMN.SERVICE_ID]: META_SERVICE_ID.POSTGRES_WIRE,
      [COLUMN.NODE_ID]: 'joining-node-endpoint-gate',
      health_status: 'healthy',
    });

    snapshot = service.joinReadinessEvaluator
      .buildCanonicalJoinReadinessSnapshot({systemTableCache: cache});
    t.equal(
      snapshot.topologyReady,
      false,
      'topology should still fail closed without the websocket endpoint',
    );
    t.same(
      snapshot.missingNodeEndpointNodeIds,
      ['joining-node-endpoint-gate'],
      'a postgres-wire endpoint must not satisfy bootstrap transport visibility',
    );

    cache.applySystemTableChange(TABLES.NODE_ENDPOINTS, CDC_OPERATION.UPSERT, {
      boot_incarnation: FIXTURE_ENDPOINT_INCARNATION,
      [COLUMN.ENDPOINT_ID]: 'ep-joining-node-endpoint-gate-ws',
      [COLUMN.NODE_ID]: 'joining-node-endpoint-gate',
      [COLUMN.TRANSPORT_TYPE]: TRANSPORT_TYPE.WEBSOCKET,
      [COLUMN.STATUS]: ENDPOINT_STATUS.ACTIVE,
    });

    snapshot = service.joinReadinessEvaluator
      .buildCanonicalJoinReadinessSnapshot({systemTableCache: cache});
    t.equal(snapshot.topologyReady, true, 'topology should become ready once the websocket endpoint is visible');
  });

test('NodeJoiningService - authoritative cache backfill closes the CDC blind window',
  async (t) => {
    initializeTestEnvironment();

    const cache = new SystemTableCache();
    const originalGetNodeService = NodeService.getInstance;
    const queriedTables = [];

    try {
      NodeService.getInstance = () => ({
        getSystemTableCache() {
          return cache;
        },
      });

      const service = new NodeJoiningService({
        hostId: LOCAL_MACHINE_HOST_ID,
        bootIncarnation: 1,
        nodeId: 'joining-node-backfill-gate',
        nodeAddress: 'ws://localhost:9090',
        seedNodeAddress: 'http://localhost:8080',
      });
      service.getMissingSystemServiceLeaders = () => ({});
      service.getBlockingSystemServiceLeaders = (missing) => missing;

      cache.applySystemTableChange(TABLES.NODES, CDC_OPERATION.UPSERT, {
        boot_incarnation: FIXTURE_ENDPOINT_INCARNATION,
        [COLUMN.NODE_ID]: 'seed-node',
        [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
      });
      cache.applySystemTableChange(TABLES.NODES, CDC_OPERATION.UPSERT, {
        boot_incarnation: FIXTURE_ENDPOINT_INCARNATION,
        [COLUMN.NODE_ID]: 'joining-node-backfill-gate',
        [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
      });
      cache.applySystemTableChange(TABLES.NODE_ENDPOINTS, CDC_OPERATION.UPSERT, {
        boot_incarnation: FIXTURE_ENDPOINT_INCARNATION,
        [COLUMN.ENDPOINT_ID]: 'ep-seed-node-ws',
        [COLUMN.NODE_ID]: 'seed-node',
        [COLUMN.TRANSPORT_TYPE]: TRANSPORT_TYPE.WEBSOCKET,
        [COLUMN.STATUS]: ENDPOINT_STATUS.ACTIVE,
        [COLUMN.UPDATED_AT]: 2,
      });
      cache.applySystemTableChange(TABLES.SERVICE_ENDPOINTS, CDC_OPERATION.UPSERT, {
        boot_incarnation: FIXTURE_ENDPOINT_INCARNATION,
        [COLUMN.ENDPOINT_ID]: 'sys-postgres-wire-ep-seed-node',
        [COLUMN.SERVICE_ID]: META_SERVICE_ID.POSTGRES_WIRE,
        [COLUMN.NODE_ID]: 'seed-node',
        health_status: 'healthy',
        [COLUMN.UPDATED_AT]: 2,
      });

      service.cdcIntegrationService = {
        sqlQueryEngine: {
          executeQuery: async (sql) => {
            const tableName = sql.match(/^SELECT \* FROM (\S+)/)?.[1] || '';
            queriedTables.push(tableName);
            switch (tableName) {
            case TABLES.NODES:
              return {
                success: true,
                rows: cache.getAll(TABLES.NODES),
              };
            case TABLES.NODE_ENDPOINTS:
              return {
                success: true,
                rows: [
                  ...cache.getAll(TABLES.NODE_ENDPOINTS),
                  {
                    boot_incarnation: FIXTURE_ENDPOINT_INCARNATION,
                    [COLUMN.ENDPOINT_ID]: 'ep-joining-node-backfill-gate-ws',
                    [COLUMN.NODE_ID]: 'joining-node-backfill-gate',
                    [COLUMN.TRANSPORT_TYPE]: TRANSPORT_TYPE.WEBSOCKET,
                    [COLUMN.STATUS]: ENDPOINT_STATUS.ACTIVE,
                    [COLUMN.UPDATED_AT]: 3,
                  },
                ],
              };
            case TABLES.SERVICE_ENDPOINTS:
              return {
                success: true,
                rows: [
                  ...cache.getAll(TABLES.SERVICE_ENDPOINTS),
                  {
                    boot_incarnation: FIXTURE_ENDPOINT_INCARNATION,
                    [COLUMN.ENDPOINT_ID]: 'sys-postgres-wire-ep-joining-node-backfill-gate',
                    [COLUMN.SERVICE_ID]: META_SERVICE_ID.POSTGRES_WIRE,
                    [COLUMN.NODE_ID]: 'joining-node-backfill-gate',
                    health_status: 'healthy',
                    [COLUMN.UPDATED_AT]: 3,
                  },
                ],
              };
            default:
              return {success: true, rows: []};
            }
          },
        },
      };

      let snapshot = service.joinReadinessEvaluator
        .buildCanonicalJoinReadinessSnapshot({systemTableCache: cache});
      t.equal(snapshot.topologyReady, false,
        'topology should fail before authoritative backfill restores missed rows');
      t.same(
        snapshot.missingNodeEndpointNodeIds,
        ['joining-node-backfill-gate'],
        'joining node websocket endpoint should be missing before backfill',
      );

      await service.backfillPropagatedCacheTablesFromAuthoritativeState();

      snapshot = service.joinReadinessEvaluator
        .buildCanonicalJoinReadinessSnapshot({systemTableCache: cache});
      t.equal(snapshot.topologyReady, true,
        'topology should converge after authoritative backfill restores missed rows');
      t.ok(
        queriedTables.includes(TABLES.NODE_ENDPOINTS),
        'backfill should query node_endpoints authoritatively',
      );
      t.ok(
        queriedTables.includes(TABLES.SERVICE_ENDPOINTS),
        'backfill should query service_endpoints authoritatively',
      );
    } finally {
      NodeService.getInstance = originalGetNodeService;
    }
  });

test('NodeJoiningService - authoritative backfill merges divergent replica snapshots',
  async (t) => {
    initializeTestEnvironment();

    const cache = new SystemTableCache();
    const originalGetNodeService = NodeService.getInstance;

    try {
      NodeService.getInstance = () => ({
        getSystemTableCache() {
          return cache;
        },
      });

      const service = new NodeJoiningService({
        hostId: LOCAL_MACHINE_HOST_ID,
        bootIncarnation: 1,
        nodeId: 'joining-node-replica-merge',
        nodeAddress: 'ws://localhost:9090',
        seedNodeAddress: 'http://localhost:8080',
      });

      const incompleteSeedRows = [
        {
          [COLUMN.ENDPOINT_ID]: 'sys-postgres-wire-ep-joining-node-replica-merge',
          [COLUMN.SERVICE_ID]: META_SERVICE_ID.POSTGRES_WIRE,
          [COLUMN.NODE_ID]: 'joining-node-replica-merge',
          health_status: 'healthy',
          [COLUMN.UPDATED_AT]: 10,
        },
      ];
      const replicaRowsA = [
        ...incompleteSeedRows,
        {
          [COLUMN.ENDPOINT_ID]: 'sys-postgres-wire-ep-seed-node',
          [COLUMN.SERVICE_ID]: META_SERVICE_ID.POSTGRES_WIRE,
          [COLUMN.NODE_ID]: 'seed-node',
          health_status: 'healthy',
          [COLUMN.UPDATED_AT]: 11,
        },
      ];
      const replicaRowsB = [
        ...incompleteSeedRows,
        {
          [COLUMN.ENDPOINT_ID]: 'sys-postgres-wire-ep-peer-node',
          [COLUMN.SERVICE_ID]: META_SERVICE_ID.POSTGRES_WIRE,
          [COLUMN.NODE_ID]: 'peer-node',
          health_status: 'healthy',
          [COLUMN.UPDATED_AT]: 12,
        },
      ];

      service.messageRouter = {
        async deliver(address, payload) {
          t.equal(payload.type, 'QUERY', 'replica fanout should issue partition queries');
          t.equal(
            payload.sql,
            `SELECT * FROM ${TABLES.SERVICE_ENDPOINTS} ORDER BY ${COLUMN.ENDPOINT_ID} ASC LIMIT ?`,
            'replica fanout should query the propagated table via canonical keyset pagination',
          );
          if (address === 'seed/partition/service_endpoints-p1-r1') {
            return buildDeliveryEnvelope({acknowledged: true}, {
              success: true,
              rows: replicaRowsA,
            });
          }
          if (address === 'seed/partition/service_endpoints-p1-r2') {
            return buildDeliveryEnvelope({acknowledged: true}, {
              success: true,
              rows: replicaRowsB,
            });
          }
          throw new Error(`unexpected address ${address}`);
        },
      };

      service.cdcIntegrationService = {
        sqlQueryEngine: {
          async executeQuery(sql) {
            if (sql.startsWith(`SELECT * FROM ${TABLES.SERVICE_ENDPOINTS}`)) {
              return {
                success: true,
                rows: incompleteSeedRows,
              };
            }
            return {success: true, rows: []};
          },
          getTablePartitions(tableName) {
            if (tableName === TABLES.SERVICE_ENDPOINTS) {
              return [{partition_id: 'service_endpoints-p1'}];
            }
            return [];
          },
          queryExecutor: {
            getRoutablePartitionServices(partitionId) {
              if (partitionId !== 'service_endpoints-p1') {
                return [];
              }
              return [
                {
                  service_id: 'service_endpoints-p1-r1',
                  partition_id: partitionId,
                  service_type: SERVICE_TYPE.PARTITION,
                  status: SERVICE_STATUS.ACTIVE,
                  address: 'seed/partition/service_endpoints-p1-r1',
                },
                {
                  service_id: 'service_endpoints-p1-r2',
                  partition_id: partitionId,
                  service_type: SERVICE_TYPE.PARTITION,
                  status: SERVICE_STATUS.ACTIVE,
                  address: 'seed/partition/service_endpoints-p1-r2',
                },
              ];
            },
          },
        },
      };

      await service.backfillPropagatedCacheTablesFromAuthoritativeState();

      const endpointRows = cache.getAll(TABLES.SERVICE_ENDPOINTS);
      t.same(
        endpointRows
          .filter((row) => row.service_id === META_SERVICE_ID.POSTGRES_WIRE)
          .map((row) => row.node_id)
          .sort(),
        ['joining-node-replica-merge', 'peer-node', 'seed-node'],
        'replica fanout merge should recover rows hidden by a stale routed read',
      );
    } finally {
      NodeService.getInstance = originalGetNodeService;
    }
  });

test('NodeJoiningService - authoritative backfill canonicalizes ' +
  'control-plane publication rows before cache apply',
async (t) => {
  initializeTestEnvironment();

  const cache = new SystemTableCache();
  const originalGetNodeService = NodeService.getInstance;

  try {
    NodeService.getInstance = () => ({
      getSystemTableCache() {
        return cache;
      },
    });

    const service = new NodeJoiningService({
      hostId: LOCAL_MACHINE_HOST_ID,
      bootIncarnation: 1,
      nodeId: 'joining-node-publication-backfill',
      nodeAddress: 'ws://localhost:9090',
      seedNodeAddress: 'http://localhost:8080',
    });

    service.cdcIntegrationService = {
      sqlQueryEngine: {
        async executeQuery(sql) {
          if (sql.startsWith(`SELECT * FROM ${TABLES.CONTROL_PLANE_PUBLICATIONS}`)) {
            return {
              success: true,
              rows: [{
                publicationId: 'publication-backfill-1',
                publicationKind: 'cluster_membership',
                publicationEpoch: 9,
                publisherNodeId: 'seed-node',
                publishedActiveNodeIds: ['node-a', 'node-b'],
                requiredAckNodeIds: ['node-a', 'node-b'],
                acknowledgedNodeIds: ['node-a'],
                status: 'ack_pending',
                updatedAt: 25,
              }],
            };
          }
          return {success: true, rows: []};
        },
        getTablePartitions() {
          return [];
        },
        queryExecutor: {},
      },
    };

    await service.backfillPropagatedCacheTablesFromAuthoritativeState([
      TABLES.CONTROL_PLANE_PUBLICATIONS,
    ]);

    t.same(
      cache.getAll(TABLES.CONTROL_PLANE_PUBLICATIONS),
      [{
        publication_id: 'publication-backfill-1',
        publication_kind: 'cluster_membership',
        publication_epoch: 9,
        publisher_node_id: 'seed-node',
        source_topology_epoch: null,
        source_snapshot_version: null,
        published_active_node_ids: ['node-a', 'node-b'],
        required_ack_node_ids: ['node-a', 'node-b'],
        acknowledged_node_ids: ['node-a'],
        priority_partition_summary: null,
        membership_lifecycle_summary: null,
        status: 'ACK_PENDING',
        reason_code: '',
        created_at: null,
        updated_at: 25,
        published_at: null,
        closed_at: null,
        transition_history: [],
      }],
      'authoritative backfill should persist publication rows in canonical cache shape',
    );
  } finally {
    NodeService.getInstance = originalGetNodeService;
  }
});

test(
  'NodeJoiningService - authoritative backfill preserves bootstrap snapshot rows',
  async (t) => {
    initializeTestEnvironment();

    const cache = new SystemTableCache();
    const originalGetNodeService = NodeService.getInstance;

    try {
      NodeService.getInstance = () => ({
        getSystemTableCache() {
          return cache;
        },
      });

      const service = new NodeJoiningService({
        hostId: LOCAL_MACHINE_HOST_ID,
        bootIncarnation: 1,
        nodeId: 'joining-node-bootstrap-snapshot',
        nodeAddress: 'ws://localhost:9090',
        seedNodeAddress: 'http://localhost:8080',
      });

      const bootstrapSnapshotRows = [
        {
          [COLUMN.ENDPOINT_ID]: 'sys-postgres-wire-ep-seed-node',
          [COLUMN.SERVICE_ID]: META_SERVICE_ID.POSTGRES_WIRE,
          [COLUMN.NODE_ID]: 'seed-node',
          health_status: 'healthy',
          [COLUMN.UPDATED_AT]: 10,
        },
        {
          [COLUMN.ENDPOINT_ID]: 'sys-postgres-wire-ep-peer-node',
          [COLUMN.SERVICE_ID]: META_SERVICE_ID.POSTGRES_WIRE,
          [COLUMN.NODE_ID]: 'peer-node',
          health_status: 'healthy',
          [COLUMN.UPDATED_AT]: 20,
        },
      ];
      service.bootstrapResponse = {
        systemTableSnapshots: {
          [TABLES.SERVICE_ENDPOINTS]: bootstrapSnapshotRows,
        },
      };
      service.cdcIntegrationService = {
        sqlQueryEngine: {
          async executeQuery(sql) {
            if (sql === `SELECT * FROM ${TABLES.SERVICE_ENDPOINTS}`) {
              return {
                success: true,
                rows: [bootstrapSnapshotRows[0]],
              };
            }
            return {success: true, rows: []};
          },
          getTablePartitions() {
            return [];
          },
          queryExecutor: {},
        },
      };

      await service.backfillPropagatedCacheTablesFromAuthoritativeState();

      const endpointRows = cache.getAll(TABLES.SERVICE_ENDPOINTS);
      t.same(
        endpointRows
          .filter((row) => row.service_id === META_SERVICE_ID.POSTGRES_WIRE)
          .map((row) => row.node_id)
          .sort(),
        ['peer-node', 'seed-node'],
        'bootstrap snapshot rows should survive a stale routed backfill query',
      );
    } finally {
      NodeService.getInstance = originalGetNodeService;
    }
  },
);

test(
  'NodeJoiningService - blocking authoritative backfill prefers bootstrap snapshot over immediate live reread',
  async (t) => {
    initializeTestEnvironment();

    const cache = new SystemTableCache();
    const originalGetNodeService = NodeService.getInstance;

    try {
      NodeService.getInstance = () => ({
        getSystemTableCache() {
          return cache;
        },
      });

      const service = new NodeJoiningService({
        hostId: LOCAL_MACHINE_HOST_ID,
        bootIncarnation: 1,
        nodeId: 'joining-node-snapshot-first',
        nodeAddress: 'ws://localhost:9090',
        seedNodeAddress: 'http://localhost:8080',
      });

      service.bootstrapResponse = {
        systemTableSnapshots: {
          [TABLES.SERVICE_ENDPOINTS]: [
            {
              [COLUMN.ENDPOINT_ID]: 'sys-postgres-wire-ep-seed-node',
              [COLUMN.SERVICE_ID]: META_SERVICE_ID.POSTGRES_WIRE,
              [COLUMN.NODE_ID]: 'seed-node',
              health_status: 'healthy',
              [COLUMN.UPDATED_AT]: 10,
            },
          ],
        },
      };

      let routedReadCount = 0;
      const replicaDeliveries = [];
      service.messageRouter = {
        getOutboundPressureSummary() {
          return {
            backpressured: false,
            saturatedNodeCount: 0,
            totalPending: 0,
            maxPendingUtilization: 0,
          };
        },
        async deliver(address, payload, options) {
          replicaDeliveries.push({address, payload, options});
          return buildDeliveryEnvelope({acknowledged: true}, {success: true, rows: []});
        },
      };
      service.cdcIntegrationService = {
        sqlQueryEngine: {
          async executeQuery() {
            routedReadCount += 1;
            return {
              success: true,
              rows: [],
            };
          },
          getTablePartitions() {
            return [{partition_id: 'service_endpoints-p1'}];
          },
          queryExecutor: {
            getRoutablePartitionServices() {
              return [
                {
                  service_id: 'service_endpoints-p1-r1',
                  partition_id: 'service_endpoints-p1',
                  service_type: SERVICE_TYPE.PARTITION,
                  status: SERVICE_STATUS.ACTIVE,
                  address: 'seed/partition/service_endpoints-p1-r1',
                },
              ];
            },
          },
        },
      };

      await service.backfillPropagatedCacheTablesFromAuthoritativeState([
        TABLES.SERVICE_ENDPOINTS,
      ]);

      t.equal(
        routedReadCount,
        0,
        'blocking backfill should not immediately reread a table already covered by bootstrap snapshot',
      );
      t.equal(
        replicaDeliveries.length,
        0,
        'blocking backfill should not fan out to replicas when bootstrap snapshot already covers the table',
      );
    } finally {
      NodeService.getInstance = originalGetNodeService;
    }
  },
);

test('NodeJoiningService - authoritative backfill coalesces concurrent identical requests',
  async (t) => {
    initializeTestEnvironment();

    const cache = new SystemTableCache();
    const originalGetNodeService = NodeService.getInstance;

    try {
      NodeService.getInstance = () => ({
        getSystemTableCache() {
          return cache;
        },
      });

      const service = new NodeJoiningService({
        hostId: LOCAL_MACHINE_HOST_ID,
        bootIncarnation: 1,
        nodeId: 'joining-node-backfill-single-flight',
        nodeAddress: 'ws://localhost:9090',
        seedNodeAddress: 'http://localhost:8080',
      });

      let executeCount = 0;
      let releaseQuery = null;
      const queryGate = new Promise((resolve) => {
        releaseQuery = resolve;
      });
      service.cdcIntegrationService = {
        sqlQueryEngine: {
          async executeQuery(sql) {
            executeCount += 1;
            t.equal(
              sql,
              `SELECT * FROM ${TABLES.SERVICE_ENDPOINTS} ORDER BY ${COLUMN.ENDPOINT_ID} ASC LIMIT ?`,
              'single-flight test should query the requested propagated table via keyset pagination',
            );
            await queryGate;
            return {
              success: true,
              rows: [],
            };
          },
          getTablePartitions() {
            return [];
          },
          queryExecutor: {},
        },
      };

      const firstBackfill = service
        .backfillPropagatedCacheTablesFromAuthoritativeState([
          TABLES.SERVICE_ENDPOINTS,
        ]);
      const secondBackfill = service
        .backfillPropagatedCacheTablesFromAuthoritativeState([
          TABLES.SERVICE_ENDPOINTS,
        ]);

      await new Promise((resolve) => setTimeout(resolve, 0));

      t.equal(
        executeCount,
        1,
        'concurrent identical backfill requests should share one in-flight owner path',
      );

      releaseQuery();
      await Promise.all([firstBackfill, secondBackfill]);
    } finally {
      NodeService.getInstance = originalGetNodeService;
    }
  });
