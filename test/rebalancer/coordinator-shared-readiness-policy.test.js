/**
 * Bug test: RebalanceCoordinator must use the shared readiness policy.
 */

import {test} from '../../src/test-helpers/tap.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {
  NODE_STATE,
  SERVICE_STATUS,
  SERVICE_TYPE,
  WORKFLOW_STEP,
} from '../../src/constants/index.js';
import {
  TOKEN_STATUS,
} from '../../src/control-plane/readiness-planning-version-contract.js';
import {
  OperationType,
} from '../../src/rebalancer/replica-status.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {createTestCoordinator} from './test-helpers.js';

test('RebalanceCoordinator - readiness requires ACTIVE node status', async (t) => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  const config = ConfigurationManager.getInstance();
  config.initialize({});
  const logging = LoggingService.getInstance();
  logging.initialize({level: 'error'});

  const now = Date.now();
  const coordinator = createTestCoordinator({
    nodeId: 'seed-node',
    enableTimeouts: false,
    cacheData: {
      nodes: [
        {
          node_id: 'node-2',
          status: NODE_STATE.FAILED,
          connection_state: NODE_STATE.READY,
          ready_lease_expires_at: now + 60000,
        },
      ],
    },
  });

  coordinator.initialize();
  try {
    t.equal(
      coordinator.isNodeReadyForRouting('node-2'),
      false,
      'FAILED node must not be considered routable',
    );
  } finally {
    await coordinator.shutdown();
    ConfigurationManager.resetInstance();
    LoggingService.resetInstance();
  }
});

test('Finding 5: inverted-polarity callers stay conservative on transient ' +
  'deferred readiness snapshots while forward-polarity callers fail closed',
async (t) => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  const config = ConfigurationManager.getInstance();
  config.initialize({});
  const logging = LoggingService.getInstance();
  logging.initialize({level: 'error'});

  let mode = 'deferred';
  const makeSnapshot = (nodeId) => {
    if (mode === 'ready') {
      return {
        nodeId,
        dimensions: {
          repairEligible: true,
          controlPlaneRecoveryEligible: true,
          serveEligible: true,
        },
        reasons: [],
      };
    }
    if (mode === 'deferred') {
      return {
        nodeId,
        dimensions: {
          repairEligible: false,
          controlPlaneRecoveryEligible: false,
          serveEligible: false,
        },
        reasons: [{code: 'planning_snapshot_refresh_pending'}],
        readinessPlanningTokenStatus: TOKEN_STATUS.STALE,
      };
    }
    return {
      nodeId,
      dimensions: {
        repairEligible: false,
        controlPlaneRecoveryEligible: false,
        serveEligible: false,
      },
      reasons: [{code: 'cluster_member_unhealthy'}],
    };
  };

  const readinessStub = {
    getNodeReadinessSync(nodeId) {
      return makeSnapshot(nodeId);
    },
    getControlPlaneParticipationSync(nodeId) {
      const snapshot = makeSnapshot(nodeId);
      return {
        nodeId,
        eligible: mode === 'ready',
        snapshot,
      };
    },
  };

  const coordinator = createTestCoordinator({
    nodeId: 'node-1',
    enableTimeouts: false,
    controlPlaneReadinessService: readinessStub,
  });
  coordinator.initialize();
  try {
    // 1. Typed observation & forward-polarity fail-closed behavior.
    mode = 'deferred';
    t.equal(
      coordinator.observeNodeRoutingReadiness('node-2').state,
      'deferred',
      'deferred snapshot reports explicit typed state=deferred',
    );
    t.equal(
      coordinator.isNodeReadyForRouting('node-2'),
      false,
      'forward-polarity isNodeReadyForRouting fails closed on deferred snapshot',
    );
    t.equal(
      coordinator.isNodeReadyForRouting('node-2', {
        treatDeferredAsAvailable: true,
      }),
      true,
      'inverted-polarity callers treat deferred snapshot conservatively as available',
    );

    mode = 'not_ready';
    t.equal(
      coordinator.observeNodeRoutingReadiness('node-2').state,
      'not_ready',
      'genuinely unready snapshot reports state=not_ready',
    );
    t.equal(
      coordinator.isNodeReadyForRouting('node-2', {
        treatDeferredAsAvailable: true,
      }),
      false,
      'inverted-polarity callers still treat genuine not_ready as unavailable',
    );

    // 2. Inverted-polarity caller #1: holdCriticalPartitionCreateLaneIfOverTarget
    // counts deferred hosting nodes conservatively in occupiedAliveCount so a
    // transient planning deferral never undercounts and over-admits ADD/REPLACE.
    const partitionId = 'control_plane_publications-p1';
    coordinator.resolveTopologyGuardTargetReplicaCount = async () => 3;
    const ownerFactRows = [
      {
        service_id: 'svc-1',
        partition_id: partitionId,
        node_id: 'node-1',
        service_type: SERVICE_TYPE.PARTITION,
        status: SERVICE_STATUS.ACTIVE,
      },
      {
        service_id: 'svc-2',
        partition_id: partitionId,
        node_id: 'node-2',
        service_type: SERVICE_TYPE.PARTITION,
        status: SERVICE_STATUS.ACTIVE,
      },
      {
        service_id: 'svc-3',
        partition_id: partitionId,
        node_id: 'node-3',
        service_type: SERVICE_TYPE.PARTITION,
        status: SERVICE_STATUS.ACTIVE,
      },
      {
        service_id: 'svc-4',
        partition_id: partitionId,
        node_id: 'node-4',
        service_type: SERVICE_TYPE.PARTITION,
        status: SERVICE_STATUS.ACTIVE,
      },
    ];
    coordinator.controlPlaneSystemTableGateway = {
      readAuthoritativeRows: async (_table, _sql, _params, readOptions = {}) => {
        const floor = readOptions.ownerFactFloor;
        return {
          success: true,
          rowSetComplete: true,
          rows: ownerFactRows,
          readAuthorityWitness: {
            state: 'observed',
            partitionId: floor.partitionId,
            role: RAFT_ROLE.LEADER,
            servingNodeId: 'node-1',
            servingReplicaId: 'services-r1',
            term: Math.max(1, floor.term),
            appliedIndex: Math.max(1, floor.index),
            commitIndex: Math.max(1, floor.index),
            currentTermApplied: true,
            observedAtMs: 1000,
            leaderRead: {kind: 'owner_fact', floor},
          },
        };
      },
    };
    const overTargetContext = {
      partitionId,
      entityId: partitionId,
      entityType: SERVICE_TYPE.PARTITION,
      normalizedMoveType: OperationType.ADD,
      move: {nodeId: 'node-5'},
    };

    mode = 'deferred';
    let deferredHeldError = null;
    try {
      await coordinator.holdCriticalPartitionCreateLaneIfOverTarget(
        overTargetContext,
      );
    } catch (error) {
      deferredHeldError = error;
    }
    t.ok(
      deferredHeldError &&
        String(deferredHeldError.message).includes('over target 3'),
      'over-target hold conservatively counts deferred hosting nodes and rejects over-admitting ADD',
    );

    mode = 'not_ready';
    let notReadyHeldError = null;
    try {
      await coordinator.holdCriticalPartitionCreateLaneIfOverTarget(
        overTargetContext,
      );
    } catch (error) {
      notReadyHeldError = error;
    }
    t.equal(
      notReadyHeldError,
      null,
      'genuinely not_ready hosting nodes are excluded from occupiedAliveCount and do not hold',
    );

    // 3. Inverted-polarity caller #2: isPriorityRecoveryDrainOwnerUnavailable
    // treats deferred owner readiness as availability-unknown (unavailable=false)
    // instead of failing open to HEURISTIC_UNAVAILABLE.
    const drainOp = {
      operationId: 'op-drain-deferred-1',
      type: OperationType.REPLACE,
      partitionId,
      workflowStep: WORKFLOW_STEP.ACTIVE,
      sourceNodeId: 'node-2',
      targetNodeId: 'node-3',
    };
    mode = 'deferred';
    t.equal(
      coordinator.workflowOwner.isPriorityRecoveryDrainOwnerUnavailable(
        'node-2',
        drainOp,
      ),
      false,
      'deferred owner readiness keeps drain owner availability conservative (unavailable=false)',
    );
    mode = 'not_ready';
    t.equal(
      coordinator.workflowOwner.isPriorityRecoveryDrainOwnerUnavailable(
        'node-2',
        drainOp,
      ),
      true,
      'genuine not_ready owner readiness still reports HEURISTIC_UNAVAILABLE (unavailable=true)',
    );
  } finally {
    await coordinator.shutdown();
    ConfigurationManager.resetInstance();
    LoggingService.resetInstance();
  }
});
