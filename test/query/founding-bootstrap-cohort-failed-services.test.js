import {test} from '../../src/test-helpers/tap.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {TABLES, WORKFLOW_STEP} from '../../src/constants/index.js';
import {genesisStamp} from '../../src/raft/raft-committed-membership-stamp.js';
import {
  OPERATION_METADATA_KEY,
  OperationType,
  ReplicaStatus,
} from '../../src/rebalancer/replica-operation-progress.js';
import {
  PLACEMENT_OUTCOME,
  PLACEMENT_REFUSAL,
  PLACEMENT_TRANSITION_KIND,
} from '../../src/rebalancer/replica-placement-owner-constants.js';
import {
  placementOperationIdOf,
  placementReplicaIdOf,
} from '../../src/partition/partition-placement-admission-identity.js';
import {
  REPLICA_OPERATION_UPDATE_DISPOSITION,
} from '../../src/rebalancer/replica-operation-update-disposition.js';
import {
  buildOperationUpdateOutcome,
} from '../../src/rebalancer/replica-operation-update-outcome.js';
import {createTestCoordinator} from '../rebalancer/test-helpers.js';
import {
  createMockMessageRouter,
  createProvisioningReadyService,
} from './sql-query-engine-test-support.js';

function createFoundingGeneration({
  partitionId,
  foundingIntentId,
  logIndex,
  entryId,
  nodeIds,
  releasedOrdinals = new Set(),
}) {
  const operations = nodeIds.map((targetNodeId, ordinal) => {
    const operationId = placementOperationIdOf(partitionId, logIndex, ordinal);
    const replicaId = placementReplicaIdOf(operationId);
    return {
      operationId,
      replicaId,
      targetNodeId,
    };
  });
  const replicaIds = operations.map((op) => op.replicaId);
  const founderNodeIds = Object.fromEntries(
    operations.map((op) => [op.replicaId, op.targetNodeId]),
  );
  const bootstrapMembership = genesisStamp(replicaIds, founderNodeIds);
  return operations.map((op, ordinal) => {
    const released = releasedOrdinals.has(ordinal);
    const creationEntry = {
      step: WORKFLOW_STEP.PENDING,
      timestamp: 100,
      [OPERATION_METADATA_KEY.REPLICA_IDS]: [...replicaIds],
      [OPERATION_METADATA_KEY.BOOTSTRAP_MEMBERSHIP]: bootstrapMembership,
      [OPERATION_METADATA_KEY.PLACEMENT_ADMISSION]: {
        transitionKind: PLACEMENT_TRANSITION_KIND.FOUND,
        foundingIntentId,
        entryId,
      },
      ...(released ? {} : {[OPERATION_METADATA_KEY.BOOTSTRAP_TOPOLOGY_DISPATCH_DEFERRED]: true}),
    };
    return {
      operationId: op.operationId,
      type: OperationType.ADD,
      entityType: 'partition',
      entityId: partitionId,
      partitionId,
      replicaId: op.replicaId,
      sourceNodeId: nodeIds[0],
      targetNodeId: op.targetNodeId,
      status: ReplicaStatus.PENDING,
      workflowStep: WORKFLOW_STEP.PENDING,
      createdAt: 100,
      updatedAt: 100,
      completedAt: null,
      replicaIds: [...replicaIds],
      bootstrapMembership,
      stepsHistory: [creationEntry],
    };
  });
}

function createLeftoverDeadFounderServices(partitionId) {
  return [
    {
      service_id: 'replace-replica-dead-1862-0',
      replica_id: 'replace-replica-dead-1862-0',
      partition_id: partitionId,
      service_type: 'partition',
      status: 'failed',
      node_id: 'node-3',
      raft_role: null,
      address: 'node-3/partition/replace-replica-dead-1862-0',
    },
    {
      service_id: 'replace-replica-dead-1862-1',
      replica_id: 'replace-replica-dead-1862-1',
      partition_id: partitionId,
      service_type: 'partition',
      status: 'failed',
      node_id: 'node-1',
      raft_role: 'follower',
      address: 'node-1/partition/replace-replica-dead-1862-1',
    },
    {
      service_id: 'replace-replica-dead-1862-2',
      replica_id: 'replace-replica-dead-1862-2',
      partition_id: partitionId,
      service_type: 'partition',
      status: 'failed',
      node_id: 'node-2',
      raft_role: 'leader',
      address: 'node-2/partition/replace-replica-dead-1862-2',
    },
    {
      service_id: `${partitionId}-r1`,
      replica_id: `${partitionId}-r1`,
      partition_id: partitionId,
      service_type: 'partition',
      status: 'failed',
      node_id: 'node-9',
      raft_role: 'leader',
      address: 'node-9/partition/dead-r1',
    },
    {
      service_id: 'replace-replica-removing-old',
      replica_id: 'replace-replica-removing-old',
      partition_id: partitionId,
      service_type: 'partition',
      status: 'removing',
      node_id: 'node-4',
      raft_role: 'follower',
      address: 'node-4/partition/replace-replica-removing-old',
    },
    {
      service_id: 'replace-replica-removed-old',
      replica_id: 'replace-replica-removed-old',
      partition_id: partitionId,
      service_type: 'partition',
      status: 'removed',
      node_id: 'node-5',
      raft_role: 'follower',
      address: 'node-5/partition/replace-replica-removed-old',
    },
  ];
}

function createServiceCache(services, nodes) {
  return {
    get: (type, id) => (
      type === TABLES.NODES ?
        nodes.find((node) => node.node_id === id) || null :
        type === TABLES.SERVICES ?
          services.find((service) => service.service_id === id) || null :
          null
    ),
    has: () => false,
    find: () => null,
    filter: (type, pred) => (type === TABLES.SERVICES ? services.filter(pred) : []),
    getAll: (type) => (type === TABLES.NODES ? nodes : type === TABLES.SERVICES ? services : []),
  };
}

test('fresh FOUND after dead founding generation ignores leftover failed services and passes real hold release for split, merge, and schema jobs', async (t) => {
  const cases = [
    {
      label: 'split child',
      partitionId: 'tbl-9aed-p_right',
      context: {partitionWorkflowId: 'split-tbl-9aed-p1-v2'},
      workflowId: 'split-tbl-9aed-p1-v2',
    },
    {
      label: 'merge target',
      partitionId: 'tbl-9aed-p_merged',
      context: {partitionWorkflowId: 'merge-tbl-9aed-v3'},
      workflowId: 'merge-tbl-9aed-v3',
    },
    {
      label: 'CREATE TABLE schema job',
      partitionId: 'tbl-new-p1',
      context: {schemaJobId: 'schema-job-create-1'},
      workflowId: 'schema-job-create-1',
    },
  ];

  for (const scenario of cases) {
    const nodeIds = ['node-3', 'node-1', 'node-2'];
    const nodes = nodeIds.map((nodeId) => ({
      node_id: nodeId,
      status: 'active',
      connection_state: 'ready',
    }));
    const services = createLeftoverDeadFounderServices(scenario.partitionId);
    const foundingIntentId = `${scenario.workflowId}:${scenario.partitionId}`;
    const entryId = `found:${foundingIntentId}:1907`;
    const durableOps = createFoundingGeneration({
      partitionId: scenario.partitionId,
      foundingIntentId,
      logIndex: 1907,
      entryId,
      nodeIds,
    });
    const durableById = new Map(durableOps.map((op) => [op.operationId, op]));
    const coordinator = createTestCoordinator({nodeId: 'node-3'});
    coordinator.placementAdmissionEnabled = true;
    coordinator.checkProvisioningAdmission = async () => ({
      allowed: true,
      operationCreationAdmission: null,
    });
    coordinator.resolveFormationLatchEpochForPlacement = () => 1;
    coordinator.admitPlacementStatement = async () => ({
      committed: true,
      entryId,
      placementResult: {
        outcome: PLACEMENT_OUTCOME.ADMITTED,
        operationIds: durableOps.map((op) => op.operationId),
      },
    });
    coordinator.materializePlacementAdmittedOperations = async () =>
      durableOps.map((op) => structuredClone(op));
    coordinator.repository.queryAuthoritativeOperationById = async (operationId) =>
      structuredClone(durableById.get(operationId) || null);
    coordinator.repository.persistOperationUpdate = async (updated) => {
      durableById.set(updated.operationId, structuredClone(updated));
      return buildOperationUpdateOutcome({
        persisted: true,
        operation: updated,
        disposition: REPLICA_OPERATION_UPDATE_DISPOSITION.UPDATED,
      });
    };

    const executedIds = [];
    const observedLeaderHints = [];
    coordinator.executeOperation = async (op) => {
      executedIds.push(op.operationId);
      services.push({
        service_id: op.replicaId,
        replica_id: op.replicaId,
        partition_id: scenario.partitionId,
        service_type: 'partition',
        status: 'active',
        node_id: op.targetNodeId,
        raft_role: op.targetNodeId === nodeIds[0] ? 'leader' : 'follower',
        address: `${op.targetNodeId}/partition/${op.replicaId}`,
      });
      return {success: true, operationId: op.operationId};
    };

    const engine = new SQLQueryEngine({
      nodeId: 'node-3',
      systemCache: createServiceCache(services, nodes),
      controlPlaneReadinessService: createProvisioningReadyService(nodes),
      messageRouter: createMockMessageRouter(),
      rebalanceCoordinator: coordinator,
    });
    engine.waitForPartitionServiceMetadata = async () => {};
    engine.waitForMinimumRoutableReplicaMetadata = async () => {};
    engine.waitForRoutablePartitionServiceCount = async () => {};
    engine.waitForPartitionLeaderService = async (_pid, _budget, opts) => {
      observedLeaderHints.push(opts.bootstrapLeaderNodeId);
    };

    try {
      const summary = await engine.provisionInitialTablePartition({
        partitionId: scenario.partitionId,
        replicaCount: 3,
        minimumRoutableReplicaCount: 2,
        targetNodeIds: nodeIds,
        ...scenario.context,
      });
      t.equal(summary.routableReplicaCount, 3,
        `${scenario.label}: new 3-founder generation provisions despite leftover failed rows`);
      t.equal(executedIds.length, 3,
        `${scenario.label}: all 3 new founders released without topology_cohort_mismatch`);
      for (const op of durableById.values()) {
        t.same(
          op.replicaIds,
          durableOps.map((item) => item.replicaId),
          `${scenario.label}: released ${op.operationId} preserves exact 3-founder cohort`,
        );
        t.equal(
          op.stepsHistory[0][OPERATION_METADATA_KEY.BOOTSTRAP_TOPOLOGY_DISPATCH_DEFERRED],
          undefined,
          `${scenario.label}: dispatch hold cleared on ${op.operationId}`,
        );
      }
      t.equal(
        observedLeaderHints[0],
        nodeIds[0],
        `${scenario.label}: bootstrap leader hint ignores dead node-9/node-2 failed rows`,
      );
    } finally {
      await engine.shutdown();
    }
  }
});

test('adopted FOUND with leftover failed services aligns still-held founders and picks leader only within adopted cohort', async (t) => {
  const partitionId = 'tbl-adopted-found-p1';
  const workflowId = 'split-tbl-adopted-v2';
  const foundingIntentId = `${workflowId}:${partitionId}`;
  const entryId = `found:${foundingIntentId}:2001`;
  const nodeIds = ['node-1', 'node-2', 'node-3'];
  const nodes = nodeIds.map((nodeId) => ({
    node_id: nodeId,
    status: 'active',
    connection_state: 'ready',
  }));
  const durableOps = createFoundingGeneration({
    partitionId,
    foundingIntentId,
    logIndex: 2001,
    entryId,
    nodeIds,
    releasedOrdinals: new Set([0]),
  });
  const services = [
    ...createLeftoverDeadFounderServices(partitionId),
    {
      service_id: 'unrelated-active-leader',
      replica_id: 'unrelated-active-leader',
      partition_id: partitionId,
      service_type: 'partition',
      status: 'active',
      node_id: 'node-8',
      raft_role: 'leader',
      address: 'node-8/partition/unrelated-active-leader',
    },
    {
      service_id: durableOps[1].replicaId,
      replica_id: durableOps[1].replicaId,
      partition_id: partitionId,
      service_type: 'partition',
      status: 'active',
      node_id: durableOps[1].targetNodeId,
      raft_role: 'leader',
      address: `${durableOps[1].targetNodeId}/partition/${durableOps[1].replicaId}`,
    },
  ];
  const durableById = new Map(durableOps.map((op) => [op.operationId, op]));
  const coordinator = createTestCoordinator({nodeId: 'node-1'});
  coordinator.placementAdmissionEnabled = true;
  coordinator.checkProvisioningAdmission = async () => ({
    allowed: true,
    operationCreationAdmission: null,
  });
  coordinator.resolveFormationLatchEpochForPlacement = () => 1;
  coordinator.admitPlacementStatement = async () => ({
    committed: true,
    entryId: 'retry-entry',
    placementResult: {
      outcome: PLACEMENT_OUTCOME.REFUSED,
      reason: PLACEMENT_REFUSAL.ALREADY_FOUNDED,
      foundingIntentId,
      foundingEntryId: entryId,
      operationIds: durableOps.map((op) => op.operationId),
    },
  });
  coordinator.materializePlacementAdmittedOperations = async () =>
    durableOps.map((op) => structuredClone(op));
  coordinator.repository.queryAuthoritativeOperationById = async (operationId) =>
    structuredClone(durableById.get(operationId) || null);
  coordinator.repository.persistOperationUpdate = async (updated) => {
    durableById.set(updated.operationId, structuredClone(updated));
    return buildOperationUpdateOutcome({
      persisted: true,
      operation: updated,
      disposition: REPLICA_OPERATION_UPDATE_DISPOSITION.UPDATED,
    });
  };
  const executedIds = [];
  coordinator.executeOperation = async (op) => {
    executedIds.push(op.operationId);
    return {success: true, operationId: op.operationId};
  };

  let observedLeaderHint = null;
  const engine = new SQLQueryEngine({
    nodeId: 'node-1',
    systemCache: createServiceCache(services, nodes),
    controlPlaneReadinessService: createProvisioningReadyService(nodes),
    messageRouter: createMockMessageRouter(),
    rebalanceCoordinator: coordinator,
  });
  engine.waitForPartitionServiceMetadata = async () => {};
  engine.waitForMinimumRoutableReplicaMetadata = async () => {};
  engine.waitForRoutablePartitionServiceCount = async () => {};
  engine.waitForPartitionLeaderService = async (_pid, _budget, opts) => {
    observedLeaderHint = opts.bootstrapLeaderNodeId;
  };

  try {
    await engine.provisionInitialTablePartition({
      partitionId,
      replicaCount: 3,
      minimumRoutableReplicaCount: 2,
      targetNodeIds: nodeIds,
      partitionWorkflowId: workflowId,
    });
    t.equal(executedIds.length, 3, 'all adopted founders dispatch cleanly');
    t.equal(
      observedLeaderHint,
      durableOps[1].targetNodeId,
      'adopted FOUND selects active leader belonging to the adopted cohort (never dead or unrelated rows)',
    );
  } finally {
    await engine.shutdown();
  }
});

test('non-FOUND bootstrap topology and leader hint merge ACTIVE services while ignoring failed, removing, removed, and syncing rows', async (t) => {
  const partitionId = 'tbl-non-found-p1';
  const services = [
    ...createLeftoverDeadFounderServices(partitionId),
    {
      service_id: 'syncing-replica',
      replica_id: 'syncing-replica',
      partition_id: partitionId,
      service_type: 'partition',
      status: 'syncing',
      node_id: 'node-6',
      raft_role: 'learner',
      address: 'node-6/partition/syncing-replica',
    },
    {
      service_id: 'active-replica-1',
      replica_id: 'active-replica-1',
      partition_id: partitionId,
      service_type: 'partition',
      status: 'active',
      node_id: 'node-1',
      raft_role: 'follower',
      address: 'node-1/partition/active-replica-1',
    },
  ];
  const engine = new SQLQueryEngine({
    nodeId: 'node-1',
    systemCache: createServiceCache(services, []),
  });

  try {
    const planned = [
      {replicaId: 'planned-replica-2', targetNodeId: 'node-2'},
      {replicaId: 'planned-replica-3', targetNodeId: 'node-3'},
    ];
    const topology = engine.buildInitialPartitionBootstrapTopology(
      partitionId,
      planned,
      {foundedProvisioned: false},
    );
    t.same(
      topology.replicaIds,
      ['planned-replica-2', 'planned-replica-3', 'active-replica-1'],
      'non-FOUND topology includes planned operations plus ACTIVE services only',
    );
    t.same(
      topology.founderNodeIds,
      {
        'planned-replica-2': 'node-2',
        'planned-replica-3': 'node-3',
        'active-replica-1': 'node-1',
      },
      'non-FOUND founderNodeIds excludes every dead/non-active service row',
    );

    const foundedTopology = engine.buildInitialPartitionBootstrapTopology(
      partitionId,
      planned,
      {foundedProvisioned: true},
    );
    t.same(
      foundedTopology.replicaIds,
      ['planned-replica-2', 'planned-replica-3'],
      'FOUND topology derives exclusively from plannedOperations even when an ACTIVE row exists',
    );

    const leaderHint = engine.resolveInitialPartitionBootstrapLeaderNodeId(
      partitionId,
      planned,
      {foundedProvisioned: false},
    );
    t.equal(
      leaderHint,
      'node-1',
      'non-FOUND leader hint ignores dead failed leader/-r1 rows on node-2/node-9 and picks active node-1',
    );
  } finally {
    await engine.shutdown();
  }
});

test('authoritative routing overlay cacheServiceState counts only ACTIVE partition services toward replication-factor coverage', async (t) => {
  const partitionId = 'tbl-overlay-failed-p1';
  const cacheServices = [];
  let sqlServices = [
    ...createLeftoverDeadFounderServices(partitionId),
    {
      service_id: 'active-1',
      replica_id: 'active-1',
      partition_id: partitionId,
      service_type: 'partition',
      status: 'active',
      node_id: 'node-1',
      raft_role: 'leader',
      address: 'node-1/partition/active-1',
      updated_at: 200,
    },
  ];
  const engine = new SQLQueryEngine({
    nodeId: 'node-1',
    systemCache: createServiceCache(cacheServices, []),
  });
  engine.getAuthoritativeControlPlaneView = () => ({
    async readRows(tableName) {
      if (tableName === TABLES.PARTITIONS) {
        return {
          success: true,
          rows: [{partition_id: partitionId, replica_count: 3, updated_at: 200}],
        };
      }
      return {success: true, rows: sqlServices};
    },
  });

  try {
    t.equal(await engine.refreshAuthoritativeRoutingOverlay(partitionId), true);
    const incompleteState = engine.getAuthoritativeRoutingOverlayEntryState(partitionId);
    t.equal(
      incompleteState.cacheServiceState,
      'eligible',
      '3 leftover failed rows + 1 active row must stay eligible (not falsely masked as RF3 COMPLETE)',
    );

    sqlServices = [
      ...sqlServices,
      {
        service_id: 'active-2',
        replica_id: 'active-2',
        partition_id: partitionId,
        service_type: 'partition',
        status: 'active',
        node_id: 'node-2',
        raft_role: 'follower',
        address: 'node-2/partition/active-2',
        updated_at: 201,
      },
      {
        service_id: 'active-3',
        replica_id: 'active-3',
        partition_id: partitionId,
        service_type: 'partition',
        status: 'active',
        node_id: 'node-3',
        raft_role: 'follower',
        address: 'node-3/partition/active-3',
        updated_at: 202,
      },
    ];
    t.equal(await engine.refreshAuthoritativeRoutingOverlay(partitionId), true);
    const completeState = engine.getAuthoritativeRoutingOverlayEntryState(partitionId);
    t.equal(
      completeState.cacheServiceState,
      'masked',
      'once 3 ACTIVE rows exist, overlay coverage reaches COMPLETE and masks cache services',
    );
  } finally {
    await engine.shutdown();
  }
});
