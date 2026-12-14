/**
 * Measured witnesses for the 3-link rolling-restart convergence deadlock:
 * 1. Defect 1: Pre-intent ACTIVE REPLACE permanently deadlocked at 2/3 when
 *    authoritative committed Raft membership proves total voters <= minReplicaCount
 *    with both source and target already voting.
 * 2. Defect 2: ReplicaPlacementOwner head-of-line freeze when a LEDGER candidate
 *    sits at ordered[0] while ledgerIncomplete === false && incompleteCount > 0.
 * 3. Defect 3: Autonomous permanent-loss recovery ignoring declared host spread
 *    and co-locating replacements onto already-occupied hosts.
 */
import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {PLACEMENT_CLASS} from '../../src/bootstrap/system-partition-classification.js';
import {getSchemaByTableName} from '../../src/bootstrap/system-table-schemas-constants.js';
import {
  COLUMN,
  NODE_STATE,
  SERVICE_TYPE,
  STATE,
  TABLES,
} from '../../src/constants/index.js';
import {CONNECTION_STATE} from '../../src/constants/transport.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {LEDGER_PARTITION_ID} from
  '../../src/partition/partition-placement-admission-decision.js';
import {
  deriveCanonicalPeerIdString,
  recordPartitionMemberBinding,
} from '../../src/partition/partition-membership-recovery.js';
import {planAutonomousPermanentLossRecovery} from
  '../../src/node/replica-handler-membership-recovery-decision.js';
import {buildDeliveryEnvelope} from
  '../../src/transport/transport-semantic-outcome.js';
import {
  OPERATION_WORKFLOW_OWNER_SHARED,
} from '../../src/rebalancer/operation-workflow-owner-shared.js';
import {
  evaluateRemoveSafety,
} from '../../src/rebalancer/operation-workflow-remove-safety-evaluator.js';
import {
  admitCreateTerminalFailure,
} from '../../src/rebalancer/operation-workflow-replace-terminal-admission.js';
import {createPlacementDecisionDiagnostics} from
  '../../src/rebalancer/replica-placement-owner-capacity.js';
import {beginPlacementPass} from
  '../../src/rebalancer/replica-placement-owner-pass-observation.js';
import {createReplicaPlacementOwner} from
  '../../src/rebalancer/replica-placement-owner.js';
import {formAdmittedGroup} from '../partition/partition-admitted-group-fixture.js';
import {createLoopbackTransport} from '../partition/partition-service-test-support.js';

const {
  OperationType,
  REMOVE_SAFETY_EVALUATION_CLASSIFICATION,
  ReplicaOperationField,
  ReplicaOperationMessageType,
  ReplicaOperationResponseStatus,
  ReplicaStatus,
  WORKFLOW_STEP,
} = OPERATION_WORKFLOW_OWNER_SHARED;

const NOW_MS = 3_000_000;
const BUDGET_MS = 12_000;

function initEnv() {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({});
  LoggingService.getInstance().initialize({level: 'error'});
}

function makeCommittedNodeRow(nodeId) {
  return {
    node_id: nodeId,
    status: NODE_STATE.ACTIVE,
    connection_state: STATE.READY,
    ready_lease_expires_at: NOW_MS + 15_000,
    last_heartbeat: NOW_MS,
    boot_incarnation: 1,
  };
}

function makeReplaceWitnessDeliver({
  partitionId,
  sourceReplicaId,
  leaderReplicaId,
  voterReplicaIds,
  votersOutgoingReplicaIds,
  gateOpen,
  witnessUnavailable,
}) {
  return async (_address, payload) => {
    if (payload?.[ReplicaOperationField.TYPE] !==
        ReplicaOperationMessageType.READ_REPLICA_MEMBERSHIP) {
      return buildDeliveryEnvelope({acknowledged: true}, {
        status: ReplicaOperationResponseStatus.COMPLETED,
      });
    }
    if (witnessUnavailable) {
      throw new Error('witness unavailable');
    }
    return buildDeliveryEnvelope({acknowledged: true}, {
      status: ReplicaOperationResponseStatus.COMPLETED,
      [ReplicaOperationField.MEMBERSHIP]: {
        replicaId: payload[ReplicaOperationField.REPLICA_ID],
        partitionId,
        leaderReplicaId,
        state: voterReplicaIds.includes(sourceReplicaId) ? 'voter' : 'absent',
        term: 7,
        commitIndex: 42,
        appliedIndex: 42,
        gateOpen,
        voterReplicaIds,
        votersOutgoingReplicaIds,
        learnerReplicaIds: [],
        role: 'VOTER',
        transferWindowMaxMs: 5_000,
      },
    });
  };
}

const DEFAULT_REPLACE_SAFETY_OPTS = Object.freeze({
  partitionId: 'sql_transactions-p1',
  sourceReplicaId: 'sql_transactions-p1-r-src',
  targetReplicaId: 'sql_transactions-p1-r-tgt',
  otherReplicaId: 'sql_transactions-p1-r-other',
  workflowStep: WORKFLOW_STEP.ACTIVE,
  removalIntent: null,
  votersOutgoingReplicaIds: [],
  gateOpen: true,
  witnessUnavailable: false,
  minReplicaCount: 3,
  serviceRows: null,
});

function makeReplaceRemoveSafetyContext(rawOpts) {
  const {
    partitionId,
    sourceReplicaId,
    targetReplicaId,
    otherReplicaId,
    workflowStep,
    removalIntent,
    voterReplicaIds,
    votersOutgoingReplicaIds,
    gateOpen,
    witnessUnavailable,
    minReplicaCount,
    serviceRows,
  } = {...DEFAULT_REPLACE_SAFETY_OPTS, ...rawOpts};
  const operation = {
    operationId: 'pl-sql_transactions-p1-1083-0',
    type: OperationType.REPLACE,
    entityType: 'partition',
    entityId: partitionId,
    partitionId,
    replicaId: targetReplicaId,
    sourceReplicaId,
    sourceNodeId: 'node-src',
    targetNodeId: 'node-tgt',
    workflowStep,
    stepsHistory: removalIntent ? [{replaceRemovalIntent: removalIntent}] : [{}],
  };
  const rows = serviceRows || [
    {
      service_id: sourceReplicaId,
      replica_id: sourceReplicaId,
      partition_id: partitionId,
      node_id: 'node-src',
      service_type: SERVICE_TYPE.PARTITION,
      status: ReplicaStatus.ACTIVE,
      raft_role: RAFT_ROLE.FOLLOWER,
    },
    {
      service_id: targetReplicaId,
      replica_id: targetReplicaId,
      partition_id: partitionId,
      node_id: 'node-tgt',
      service_type: SERVICE_TYPE.PARTITION,
      status: ReplicaStatus.ACTIVE,
      raft_role: RAFT_ROLE.FOLLOWER,
    },
    {
      service_id: otherReplicaId,
      replica_id: otherReplicaId,
      partition_id: partitionId,
      node_id: 'node-other',
      service_type: SERVICE_TYPE.PARTITION,
      status: ReplicaStatus.ACTIVE,
      raft_role: RAFT_ROLE.LEADER,
    },
  ];
  const nodeByReplica = new Map([
    [sourceReplicaId, 'node-src'],
    [targetReplicaId, 'node-tgt'],
    [otherReplicaId, 'node-other'],
    ['sql_transactions-p1-r-fourth', 'node-fourth'],
  ]);
  const deliver = makeReplaceWitnessDeliver({
    partitionId,
    sourceReplicaId,
    leaderReplicaId: otherReplicaId,
    voterReplicaIds,
    votersOutgoingReplicaIds,
    gateOpen,
    witnessUnavailable,
  });
  const committedNodeRows = [
    makeCommittedNodeRow('node-src'),
    makeCommittedNodeRow('node-tgt'),
    makeCommittedNodeRow('node-other'),
  ];

  const context = {
    nodeId: 'node-coord',
    config: {replicationFactor: minReplicaCount},
    controlPlaneReadinessService: {
      readServeEligibility: async () => ({state: 'ready', nodeRows: committedNodeRows}),
      readCommittedNodes: async () => ({state: 'ready', nodeRows: committedNodeRows}),
      answerCommittedNodes: () => ({state: 'ready', nodeRows: committedNodeRows}),
    },
    messageRouter: {
      deliver,
      getConnectionState: () => STATE.CONNECTED,
    },
    repository: {
      getRequiredRemoveArbitrationCompetitors: () => [],
      getRequiredOperationsByEntity: () => [],
      isOperationTerminal: () => false,
      isReplaceRemoveDispatchPhase: (op) =>
        op.type === OperationType.REPLACE &&
        (op.workflowStep === WORKFLOW_STEP.ACTIVE ||
          op.workflowStep === WORKFLOW_STEP.STOPPING),
      getRemoveOperationTargetReplicaId: (op) => op.sourceReplicaId,
      getReplaceSourceReplicaId: (op) => op.sourceReplicaId,
      getReplaceTargetReplicaId: (op) => op.replicaId,
      getObservedReplicaStatusFromCache: (rId) =>
        rows.find((r) => r.replica_id === rId)?.status ?? null,
      getActualReplicaObservation: async (rId) => {
        const row = rows.find((r) => r.replica_id === rId) || null;
        return row ? {
          state: 'observed',
          lifecycleStatus: row.status,
          previousState: row.status,
          lifecyclePrecondition: null,
        } : {state: 'absent'};
      },
      queryReplicaOperationPersistenceAuthorityOperation: async () => ({
        ...operation,
      }),
    },
    isRemoveInitialDispatchPhase: () => false,
    resolveTimeoutCheckNowMs: () => NOW_MS,
    isConcurrentOperationStalePastStepTimeout: () => false,
    isConcurrentOperationTargetUncontactable: async () => false,
    getCriticalReplicaRowsForSafety: async () => rows,
    getCriticalMinReplicaCount: async () => minReplicaCount,
    isVoterReadyFloorCountableReplica: (row) => row?.status === ReplicaStatus.ACTIVE,
    isVoterReadyRoutableReplica: (row) => row?.status === ReplicaStatus.ACTIVE,
    getCachedCriticalReplicaRows: () => {
      const extra = [];
      for (const rId of voterReplicaIds) {
        if (!rows.some((r) => r.replica_id === rId)) {
          extra.push({
            service_id: rId,
            replica_id: rId,
            partition_id: partitionId,
            node_id: nodeByReplica.get(rId) || `node-${rId}`,
            service_type: SERVICE_TYPE.PARTITION,
            status: ReplicaStatus.ACTIVE,
            raft_role: RAFT_ROLE.FOLLOWER,
          });
        }
      }
      return [...rows, ...extra];
    },
    isOperationReplicaRow: (row, op) =>
      row?.replica_id === op?.replicaId || row?.service_id === op?.replicaId,
    isReplaceSourceLeaderHandoffRequiredPartition: () => false,
    evaluatePriorityRecoveryCompletionRemoveSafety: async () => null,
    evaluatePriorityPublishedMembershipRemoveSafety: async () => ({
      classification: REMOVE_SAFETY_EVALUATION_CLASSIFICATION.SAFE,
      error: null,
    }),
    evaluatePriorityPublicationLeaderRemoveSafety: async () => null,
    isVoterReadyReplicaTopology: (row) => row?.status === ReplicaStatus.ACTIVE,
    buildSafeRemoveSafetyEvaluation: () => ({
      classification: REMOVE_SAFETY_EVALUATION_CLASSIFICATION.SAFE,
      error: null,
    }),
    buildFailedRemoveSafetyEvaluation: (error) => ({
      classification: REMOVE_SAFETY_EVALUATION_CLASSIFICATION.FAIL,
      error,
    }),
    buildDeferredRemoveSafetyEvaluationForOperation: (_op, error) => ({
      classification: REMOVE_SAFETY_EVALUATION_CLASSIFICATION.DEFER,
      deferReason: 'remove_safety_blocked',
      error,
    }),
  };
  return {context, operation};
}

function createPlacementOwnerWorld() {
  const ledger = {
    on() {},
    off() {},
    partitionId: LEDGER_PARTITION_ID,
    db: {},
    leadershipTenure: Object.freeze({term: 1}),
  };
  const owner = createReplicaPlacementOwner({
    nodeId: 'n1',
    ledgerPartitionService: ledger,
    nodeAuthority: {answerCommittedNodes() {}, scheduleRefresh() {}, subscribe: () => () => {}},
    systemTableCache: {getAll: () => [], onCacheApplyChange() {}, offCacheApplyChange() {}},
    now: () => NOW_MS,
    logger: {debug() {}, info() {}, warn() {}, error() {}},
  });
  owner.custody = {tenure: ledger.leadershipTenure};
  const pass = beginPlacementPass(owner.observation, owner.custody, new Set());
  pass.decisionDiagnostics = createPlacementDecisionDiagnostics(pass, NOW_MS);
  return {owner, pass};
}

function makePlacementCandidate(partitionId, placementClass = PLACEMENT_CLASS.SYSTEM) {
  return {partitionId, placementClass, move: Object.freeze({type: 'REMOVE'})};
}

function makeAdmissionContext(pass, ordered, overrides = {}) {
  return {
    ordered,
    pass,
    busyPartitions: new Set(),
    saturatedTargets: new Set(),
    occupancy: {bySource: new Map(), byTarget: new Map(), copies: []},
    budgetSnapshot: null,
    incompleteCount: 0,
    copyCount: 0,
    ledgerIncomplete: false,
    ...overrides,
  };
}

describe('Defect 1: pre-intent ACTIVE REPLACE committed-floor termination', () => {
  it('Positive 1a: terminates pre-intent ACTIVE REPLACE cleanly when committed Raft ' +
    'voters are already <= minReplicaCount with both source and target voting', async () => {
    initEnv();
    const {context, operation} = makeReplaceRemoveSafetyContext({
      voterReplicaIds: [
        'sql_transactions-p1-r-src',
        'sql_transactions-p1-r-tgt',
        'sql_transactions-p1-r-other',
      ],
      minReplicaCount: 3,
    });

    const evaluation = await evaluateRemoveSafety(context, operation);
    assert.equal(
      evaluation.classification,
      REMOVE_SAFETY_EVALUATION_CLASSIFICATION.FAIL,
    );
    assert.match(evaluation.error || '', /committed voters/i);

    const admission = await admitCreateTerminalFailure(context, operation);
    assert.equal(admission.admitted, true);
    assert.equal(admission.expectedWorkflowStep, WORKFLOW_STEP.ACTIVE);
    assert.equal(admission.stepMetadata, null);
  });

  it('Negative 1b: 4 committed voters (1 temporarily down -> voter-ready 2/3) MUST DEFER', async () => {
    initEnv();
    const {context, operation} = makeReplaceRemoveSafetyContext({
      voterReplicaIds: [
        'sql_transactions-p1-r-src',
        'sql_transactions-p1-r-tgt',
        'sql_transactions-p1-r-other',
        'sql_transactions-p1-r-fourth',
      ],
      minReplicaCount: 3,
    });

    const evaluation = await evaluateRemoveSafety(context, operation);
    assert.equal(
      evaluation.classification,
      REMOVE_SAFETY_EVALUATION_CLASSIFICATION.DEFER,
    );
  });

  it('Negative 1c: target not yet a committed voter, unavailable witness, or joint consensus MUST DEFER',
    async () => {
      initEnv();
      const notVoter = makeReplaceRemoveSafetyContext({
        voterReplicaIds: [
          'sql_transactions-p1-r-src',
          'sql_transactions-p1-r-other',
        ],
      });
      assert.equal(
        (await evaluateRemoveSafety(notVoter.context, notVoter.operation)).classification,
        REMOVE_SAFETY_EVALUATION_CLASSIFICATION.DEFER,
      );

      const unavailable = makeReplaceRemoveSafetyContext({
        voterReplicaIds: [
          'sql_transactions-p1-r-src',
          'sql_transactions-p1-r-tgt',
          'sql_transactions-p1-r-other',
        ],
        witnessUnavailable: true,
      });
      assert.equal(
        (await evaluateRemoveSafety(unavailable.context, unavailable.operation)).classification,
        REMOVE_SAFETY_EVALUATION_CLASSIFICATION.DEFER,
      );

      const joint = makeReplaceRemoveSafetyContext({
        voterReplicaIds: [
          'sql_transactions-p1-r-src',
          'sql_transactions-p1-r-tgt',
          'sql_transactions-p1-r-other',
        ],
        votersOutgoingReplicaIds: ['sql_transactions-p1-r-fourth'],
      });
      assert.equal(
        (await evaluateRemoveSafety(joint.context, joint.operation)).classification,
        REMOVE_SAFETY_EVALUATION_CLASSIFICATION.DEFER,
      );
    });

  it('Negative 1d: post-intent STOPPING REPLACE MUST NOT terminate and admission refuses FAILED',
    async () => {
      initEnv();
      const {context, operation} = makeReplaceRemoveSafetyContext({
        workflowStep: WORKFLOW_STEP.STOPPING,
        removalIntent: {entryId: 'intent-1', commitIndex: 40},
        voterReplicaIds: [
          'sql_transactions-p1-r-src',
          'sql_transactions-p1-r-tgt',
          'sql_transactions-p1-r-other',
        ],
      });

      const evaluation = await evaluateRemoveSafety(context, operation);
      assert.equal(
        evaluation.classification,
        REMOVE_SAFETY_EVALUATION_CLASSIFICATION.DEFER,
      );

      const admission = await admitCreateTerminalFailure(context, operation);
      assert.equal(admission.admitted, false);
    });
});

describe('Defect 2: ReplicaPlacementOwner avoids LEDGER head-of-line freeze while preserving exclusivity',
  () => {
    it('Positive 2a: defers LEDGER candidate when incompleteCount > 0 without starving ' +
      'subsequent non-ledger candidates', async () => {
      const {owner, pass} = createPlacementOwnerWorld();
      owner.proposeCandidateIsolated = async (raw) => ({
        candidate: raw,
        operationId: `op-${raw.partitionId}`,
      });
      const ordered = [
        makePlacementCandidate(LEDGER_PARTITION_ID, PLACEMENT_CLASS.LEDGER),
        makePlacementCandidate('debug_snapshots-p1', PLACEMENT_CLASS.SYSTEM),
        makePlacementCandidate('nodes-p1', PLACEMENT_CLASS.SYSTEM),
      ];
      await owner.admitOrderedCandidates(makeAdmissionContext(pass, ordered, {
        incompleteCount: 2,
        copyCount: 0,
        ledgerIncomplete: false,
      }));
      assert.deepEqual(pass.operationIds, ['op-debug_snapshots-p1', 'op-nodes-p1']);
      assert.equal(pass.decisionDiagnostics.snapshot.admissionExamined, 2);
      assert.equal(pass.decisionDiagnostics.snapshot.stopReason, null);
    });

    it('Negative 2b & 2c & Positive 2d: preserves full ledger exclusivity when ledgerIncomplete ' +
      'is true, when only ledger is ordered, and after admitting ledger at idle', async () => {
      // 2b: ledgerIncomplete === true stops pass immediately
      const w1 = createPlacementOwnerWorld();
      w1.owner.proposeCandidateIsolated = async (raw) => ({
        candidate: raw,
        operationId: `op-${raw.partitionId}`,
      });
      await w1.owner.admitOrderedCandidates(makeAdmissionContext(w1.pass, [
        makePlacementCandidate('debug_snapshots-p1'),
      ], {ledgerIncomplete: true, incompleteCount: 1}));
      assert.deepEqual(w1.pass.operationIds, []);
      assert.equal(w1.pass.decisionDiagnostics.snapshot.stopReason, 'ledger_exclusion');

      // 2c: only LEDGER candidate ordered while incompleteCount > 0 -> deferred with ledger_exclusion
      const w2 = createPlacementOwnerWorld();
      w2.owner.proposeCandidateIsolated = async (raw) => ({
        candidate: raw,
        operationId: `op-${raw.partitionId}`,
      });
      await w2.owner.admitOrderedCandidates(makeAdmissionContext(w2.pass, [
        makePlacementCandidate(LEDGER_PARTITION_ID, PLACEMENT_CLASS.LEDGER),
      ], {ledgerIncomplete: false, incompleteCount: 2}));
      assert.deepEqual(w2.pass.operationIds, []);
      assert.equal(w2.pass.decisionDiagnostics.snapshot.stopReason, 'ledger_exclusion');

      // 2d: idle cluster admits LEDGER candidate then stops before non-ledger candidates
      const w3 = createPlacementOwnerWorld();
      w3.owner.proposeCandidateIsolated = async (raw) => ({
        candidate: raw,
        operationId: `op-${raw.partitionId}`,
      });
      w3.owner.submitHoldRelease = async () => ({outcome: 'released'});
      await w3.owner.admitOrderedCandidates(makeAdmissionContext(w3.pass, [
        makePlacementCandidate(LEDGER_PARTITION_ID, PLACEMENT_CLASS.LEDGER),
        makePlacementCandidate('debug_snapshots-p1'),
      ], {ledgerIncomplete: false, incompleteCount: 0, copyCount: 0}));
      assert.deepEqual(w3.pass.operationIds, [`op-${LEDGER_PARTITION_ID}`]);
      assert.equal(w3.pass.decisionDiagnostics.snapshot.stopReason, 'ledger_exclusion');
    });
  });

describe('Defect 3: autonomous recovery prefers unoccupied declared hosts', () => {
  async function runHostSpreadPlan(t, extraNodes) {
    const partitionId = 'tables-p1';
    const members = [
      [`${partitionId}-n1`, 'node-1'],
      [`${partitionId}-n2`, 'node-2'],
      [`${partitionId}-n3`, 'node-3'],
    ];
    const transport = createLoopbackTransport();
    const group = await formAdmittedGroup({
      partitionId,
      members,
      tempPrefix: 'recovery-host-spread-',
      budgetMs: BUDGET_MS,
      transport,
      serviceOptions: {
        tableId: TABLES.TABLES,
        tableName: TABLES.TABLES,
        schema: getSchemaByTableName(TABLES.TABLES),
      },
    });
    t.after(async () => {
      await group.dispose();
    });
    const leader = group.services[0];
    for (const [replicaId, nodeId] of members) {
      recordPartitionMemberBinding(leader.db, {
        peerId: deriveCanonicalPeerIdString(replicaId),
        replicaId,
        nodeId,
        nodeBootIncarnation: 1,
        replicaCreatedAt: 1000,
      });
    }
    const cache = new SystemTableCache();
    const seedNode = (nodeId, hostId, status = NODE_STATE.ACTIVE) => {
      cache.applySystemTableChange(TABLES.NODES, 'INSERT', {
        [COLUMN.NODE_ID]: nodeId,
        [COLUMN.HOST_ID]: hostId,
        [COLUMN.NODE_ADDRESS]: `${nodeId}:8080`,
        [COLUMN.STATUS]: status,
        [COLUMN.CONNECTION_STATE]: status === NODE_STATE.STOPPED ? STATE.DISCONNECTED : STATE.READY,
        [COLUMN.BOOT_INCARNATION]: 1,
        [COLUMN.LAST_HEARTBEAT]: NOW_MS,
        [COLUMN.READY_LEASE_EXPIRES_AT]: status === NODE_STATE.STOPPED ? null : NOW_MS + 15_000,
        [COLUMN.CREATED_AT]: NOW_MS - 60_000,
        [COLUMN.UPDATED_AT]: NOW_MS,
      });
    };
    seedNode('node-1', 'host-a', NODE_STATE.ACTIVE);
    seedNode('node-2', 'host-b', NODE_STATE.STOPPED);
    seedNode('node-3', 'host-c', NODE_STATE.ACTIVE);
    for (const {nodeId, hostId} of extraNodes) {
      seedNode(nodeId, hostId, NODE_STATE.ACTIVE);
    }
    const handler = {
      nodeId: 'node-1',
      timeSource: {now: () => NOW_MS},
      systemTableCache: cache,
      messageRouter: {
        getConnectionState: (id) =>
          id === 'node-2' ? CONNECTION_STATE.DISCONNECTED : CONNECTION_STATE.CONNECTED,
      },
      logger: {debug() {}, info() {}, warn() {}, error() {}},
    };
    return planAutonomousPermanentLossRecovery(handler, leader);
  }

  it('Positive 3a: prefers unoccupied host-b (z-distinct) over lexicographically earlier ' +
    'co-located host-a (a-colocated)', async (t) => {
    initEnv();
    const decision = await runHostSpreadPlan(t, [
      {nodeId: 'a-colocated', hostId: 'host-a'},
      {nodeId: 'z-distinct', hostId: 'host-b'},
    ]);
    assert.ok(decision.plan !== null);
    assert.equal(decision.plan.sourceNodeId, 'node-2');
    assert.equal(decision.plan.targetNodeId, 'z-distinct');
  });

  it('Negative 3b: falls back to co-located eligible node when all eligible hosts are occupied ' +
    '(2-host topology, zero refusal regression)', async (t) => {
    initEnv();
    const decision = await runHostSpreadPlan(t, [
      {nodeId: 'a-colocated', hostId: 'host-a'},
      {nodeId: 'b-colocated', hostId: 'host-c'},
    ]);
    assert.ok(decision.plan !== null);
    assert.equal(decision.plan.sourceNodeId, 'node-2');
    assert.equal(decision.plan.targetNodeId, 'a-colocated');
  });
});
