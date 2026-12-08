import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  ControlPlaneSystemTableGateway,
} from '../../src/control-plane/control-plane-system-table-gateway.js';
import {
  CONTROL_PLANE_AUTHORITATIVE_READ_MODE,
  CONTROL_PLANE_READ_LEADER_MODE,
} from '../../src/control-plane/control-plane-system-table-gateway-constants.js';
import {
  ReplicaOperationRepository,
} from '../../src/rebalancer/replica-operation-repository.js';
import {
  OperationType,
} from '../../src/rebalancer/replica-operation-progress.js';
import {
  OPERATION_METADATA_KEY,
  ReplicaStatus,
} from '../../src/rebalancer/replica-status.js';
import {TABLES, WORKFLOW_STEP} from '../../src/constants/index.js';

test('Bug 5: non-hosting node executes failed-create cleanup and in-flight reads via authoritative owner-RPC fallback', async () => {
  const observedReadOptions = [];
  const gateway = new ControlPlaneSystemTableGateway({
    nodeId: 'n0005-non-hosting',
    logger: {info() {}, warn() {}, error() {}, debug() {}},
    cdcIntegrationService: {
      // Simulate ControlPlaneSystemTableGateway -> CDC authoritative read boundary.
      executeAuthoritativeSystemTableRead: async (tableName, _sql, _params, opts) => {
        observedReadOptions.push({tableName, opts});
        assert.equal(tableName, TABLES.REPLICA_OPERATIONS);
        assert.equal(
          opts.readAuthority?.authoritativeReadMode,
          CONTROL_PLANE_AUTHORITATIVE_READ_MODE
            .OWNER_LOCAL_PREFERRED_OWNER_RPC_FALLBACK,
          'must resolve to OWNER_LOCAL_PREFERRED_OWNER_RPC_FALLBACK, never OWNER_LOCAL_ONLY',
        );
        assert.equal(
          opts.readAuthority?.leaderMode,
          CONTROL_PLANE_READ_LEADER_MODE.PREFERRED,
        );
        return {
          success: true,
          rows: [
            {
              operation_id: 'op-cleanup-1',
              type: OperationType.REMOVE,
              entity_type: 'partition',
              entity_id: 'p1',
              partition_id: 'p1',
              replica_id: 'r-failed-1',
              target_node_id: 'n0005-non-hosting',
              status: ReplicaStatus.REMOVED,
              workflow_step: WORKFLOW_STEP.REMOVED,
              created_at: 1000,
              updated_at: 2000,
              completed_at: 2000,
              retry_count: 0,
              steps_history: JSON.stringify([{
                step: WORKFLOW_STEP.REMOVED,
                [OPERATION_METADATA_KEY.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION]: {
                  service_id: 'r-failed-1',
                  cleanup_token: 'failed-create-remove:tok-1',
                },
              }]),
            },
            {
              operation_id: 'op-active-1',
              type: OperationType.ADD,
              entity_type: 'partition',
              entity_id: 'p1',
              partition_id: 'p1',
              replica_id: 'r-live-2',
              target_node_id: 'n0006',
              status: ReplicaStatus.CREATING,
              workflow_step: WORKFLOW_STEP.CREATING,
              created_at: 1500,
              updated_at: 1600,
              completed_at: null,
              retry_count: 0,
              steps_history: JSON.stringify([]),
            },
          ],
        };
      },
    },
  });

  const repo = new ReplicaOperationRepository({
    nodeId: 'n0005-non-hosting',
    controlPlaneSystemTableGateway: gateway,
    repairRetainedPlacement: async () => ({applied: false}),
    resolveRetainedPlacementRepairRoute: () => null,
    prepareRetainedPlacementRepair: async () => null,
    reportRetainedRepairVerdict: () => {},
    logger: {info() {}, warn() {}, error() {}, debug() {}},
  });

  const cleanupOps = await repo.queryTerminalReplicaCleanupOperations();
  assert.equal(cleanupOps.length, 1);
  assert.equal(cleanupOps[0].operationId, 'op-cleanup-1');

  const inFlight = await repo.getEntityInFlightReplicaIds({
    entityType: 'partition',
    entityId: 'p1',
  });
  assert.deepEqual([...inFlight], ['r-live-2']);

  assert.equal(observedReadOptions.length, 2);
  for (const call of observedReadOptions) {
    assert.equal(
      call.opts.readAuthority?.authoritativeReadMode,
      CONTROL_PLANE_AUTHORITATIVE_READ_MODE
        .OWNER_LOCAL_PREFERRED_OWNER_RPC_FALLBACK,
    );
  }
});
