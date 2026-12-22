import {buildReplicaCreateAdmissionToken, buildReplicaCreateAttemptToken} from
  '../../src/rebalancer/replica-create-admission-token.js';
import {buildTerminalOperationFixtureOutcome} from './operation-outcome-fixture.js';
import {buildOperationUpdateOutcome} from
  '../../src/rebalancer/replica-operation-update-outcome.js';
import {buildOperationTransitionOutcome} from
  '../../src/rebalancer/operation-workflow-transition-outcome.js';
import {OPERATION_RECONCILE_OUTCOME} from
  '../../src/rebalancer/operation-workflow-reconcile-outcome.js';
import {REPLICA_OPERATION_UPDATE_DISPOSITION} from
  '../../src/rebalancer/replica-operation-update-disposition.js';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {test} from '../../src/test-helpers/tap.js';
import {
  CONTROL_PLANE_AUTHORITATIVE_READ_MODE,
} from '../../src/control-plane/control-plane-system-table-gateway.js';
import {
  OWNER_FACT_UNAVAILABLE_REASON,
} from '../../src/control-plane/control-plane-owner-fact-read.js';
import {
  isRetryableControlPlaneError,
} from '../../src/control-plane/control-plane-error-classification.js';
import {createTimeoutBudget} from '../../src/control-plane/timeout-budget.js';
import {RebalanceCoordinator} from '../../src/rebalancer/rebalance-coordinator.js';
import {WORKFLOW_STEP} from '../../src/constants/index.js';
import {OperationType, ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {
  ReplicaOperationField,
  ReplicaOperationResponseStatus,
} from '../../src/rebalancer/replica-operation-constants.js';
import {buildCanonicalReplicaOperationRow} from
  '../../src/rebalancer/replica-operation-repository-mutation-row-methods.js';
import {OPERATION_METADATA_KEY} from '../../src/rebalancer/replica-operation-progress.js';
import {
  OPERATION_WORKFLOW_OWNER_SHARED,
} from '../../src/rebalancer/operation-workflow-owner-shared.js';
const {OPERATION_WORKFLOW_OWNER_REASON} = OPERATION_WORKFLOW_OWNER_SHARED;
import {
  buildMockPolicyAuthorityWitness,
  createMockControlPlaneReadinessService,
  createMockTransactionCoordinator,
} from './test-helpers.js';

function createAdmissionCoordinator() {
  const coordinator = new RebalanceCoordinator({
    nodeId: 'node-local',
    systemTableCache: {
      get() {
        return null;
      },
      getAll() {
        return [];
      },
      filter() {
        return [];
      },
    },
    cdcIntegrationService: {},
    messageRouter: {async deliver() {}},
    tablePolicyService: {
      async getPolicyForPartition() {
        return {targetReplicaCount: 3, minReplicaCount: 1};
      },
    },
    sqlQueryEngine: {
      async executeQuery() {
        return {success: true, rows: [], affectedRows: 0};
      },
    },
    controlPlaneReadinessService: createMockControlPlaneReadinessService({
      defaultRepairEligible: true,
    }),
    transactionCoordinator: createMockTransactionCoordinator(),
    enableTimeouts: false,
  });
  coordinator.initialize();
  return coordinator;
}

test('REPLACE binds a fresh target in the durable dispatch step before ' +
  'CREATE admission', async (t) => {
  const sourceReplicaId = 'sql_transactions-p1-r1';
  const targetReplicaId = 'sql_transactions-p1-r7';
  const persisted = [];
  const delivered = [];
  const events = [];
  const coordinator = createAdmissionCoordinator();
  const owner = coordinator.workflowOwner;
  owner.repository.isOperationLocallyOwned = () => true;
  owner.repository.isReplaceRemoveDispatchPhase = () => false;
  owner.repository.getReplaceSourceReplicaId = () => sourceReplicaId;
  owner.isCreateRearmDispatchPhase = () => false;
  owner.isPriorityRecoverySupersededTargetFailureApplicable = () => false;
  owner.allocateCanonicalReplicaId = async () => targetReplicaId;
  owner.buildOperationTransitionPersistOptions = () => ({});
  owner.repository.persistOperationUpdate = async (operation, options) => {
    events.push('persist');
    persisted.push({operation: {...operation}, options: {...options}});
    return buildOperationUpdateOutcome({persisted: true, operation,
      disposition: REPLICA_OPERATION_UPDATE_DISPOSITION.UPDATED});
  };
  owner.updateStep = async () => OPERATION_RECONCILE_OUTCOME.WAITING;
  owner.evaluateRemoveSafety = async () => null;
  owner.clearDeferredSafetyBlockState = () => {};
  owner.deliverReplicaOperationRequest = async (
    operation,
    target,
    request,
  ) => {
    events.push('deliver');
    delivered.push({operation: {...operation}, target, request: {...request}});
    return buildDeliveryEnvelope({acknowledged: true}, {
      status: ReplicaOperationResponseStatus.INITIATED,
    });
  };
  owner.retainDeliveredCreateProgress = () => {};
  owner._handleDispatchResponse = async (operation) => ({
    success: true,
    operationId: operation.operationId,
  });
  const sending = {
    operationId: 'replace-missing-durable-target',
    type: OperationType.REPLACE,
    partitionId: 'sql_transactions-p1',
    replicaId: sourceReplicaId,
    sourceReplicaId,
    sourceNodeId: 'node-source',
    targetNodeId: 'node-local',
    status: ReplicaStatus.PENDING,
    workflowStep: WORKFLOW_STEP.SENDING,
    createdAt: 100,
    updatedAt: 101,
    completedAt: null,
    entityType: 'partition',
    entityId: 'sql_transactions-p1',
    stepsHistory: [],
    createAdmissionState: null,
  };

  try {
    const result = await owner.executeOperationInternal(sending, {});
    t.equal(result.success, true, 'bound target dispatches');
    t.same(events, ['persist', 'deliver'],
      'durable target binding precedes physical CREATE delivery');
    t.equal(persisted[0].operation.replicaId, targetReplicaId,
      'the operation owner persists the new target replica id');
    t.equal(persisted[0].options.expectedWorkflowStep, WORKFLOW_STEP.SENDING,
      'the target binding is fenced on the durable SENDING step');
    t.equal(sending.sourceReplicaId, sourceReplicaId,
      'the source replica identity remains unchanged');
    t.equal(delivered[0].request.replicaId, targetReplicaId,
      'CREATE carries only the durably bound target replica id');
    t.equal(delivered[0].request.createAdmissionWorkflowUpdatedAt, 101,
      'admission keeps the exact durable SENDING anchor');
    t.match(delivered[0].request.createAdmissionToken,
      new RegExp(`:${targetReplicaId}:node-local:101$`),
      'admission token binds the persisted target and workflow anchor');

    let claimedPending = null;
    events.length = 0;
    persisted.length = 0;
    delivered.length = 0;
    owner.claimPendingDispatchOperation = async (operation) => {
      claimedPending = {...operation};
      return null;
    };
    const pending = {
      ...sending,
      operationId: 'replace-pending-missing-target',
      replicaId: sourceReplicaId,
      status: 'pending',
      workflowStep: WORKFLOW_STEP.PENDING,
      updatedAt: 202,
    };
    const pendingResult = await owner.executeOperationInternal(pending, {});
    t.equal(pendingResult.skipped, true,
      'a failed PENDING claim does not dispatch');
    t.equal(claimedPending.replicaId, targetReplicaId,
      'PENDING target identity is bound before the canonical claim write');
    t.equal(persisted.length, 0,
      'PENDING binding uses the owner claim write instead of a second write');
    t.equal(delivered.length, 0,
      'an uncommitted PENDING binding reaches no physical CREATE');

    let allocationCount = 0;
    owner.allocateCanonicalReplicaId = async () => {
      allocationCount += 1;
      return targetReplicaId;
    };
    const admitted = {
      ...sending,
      operationId: 'replace-admitted-stale-target',
      replicaId: sourceReplicaId,
      createAdmissionState: 'ADMITTED',
    };
    const admittedResult = await owner.executeOperationInternal(admitted, {});
    t.equal(admittedResult.skipped, true,
      'an admitted operation with a conflicting target is refused');
    t.equal(allocationCount, 0,
      'dispatch never rotates target identity after admission');
    t.equal(delivered.length, 0,
      'conflicting admitted identity reaches no physical CREATE');
  } finally {
    await coordinator.shutdown();
  }
});

test('CREATE redispatch adopts the durable admission tuple instead of mutable ' +
  'workflow updated_at', async (t) => {
  const delivered = [];
  const coordinator = createAdmissionCoordinator();
  const owner = coordinator.workflowOwner;
  const stale = {
    operationId: 'add-admitted-stale-anchor',
    type: OperationType.ADD,
    partitionId: 'user-p1',
    replicaId: 'user-p1-r2',
    sourceNodeId: 'node-source',
    targetNodeId: 'node-local',
    status: ReplicaStatus.CREATING,
    workflowStep: WORKFLOW_STEP.CREATING,
    createdAt: 100,
    updatedAt: 202,
    completedAt: null,
    entityType: 'partition',
    entityId: 'user-p1',
    stepsHistory: [],
  };
  const durable = {
    ...stale,
    createAdmissionState: 'MATERIALIZED',
    createAdmissionToken: 'admission-from-sending-101',
    createAdmissionReplicaCreatedAt: 303,
    createAdmissionAttemptToken: 'attempt-from-sending-101:1',
    createAdmissionAttemptSeq: 1,
    createAdmissionWorkflowUpdatedAt: 101,
    createAdmissionOwnerIncarnation: 7,
  };
  owner.repository.isOperationLocallyOwned = () => true;
  owner.repository.isReplaceRemoveDispatchPhase = () => false;
  owner.repository.getReplaceSourceReplicaId = () => null;
  owner.repository.getOperationByIdVisibilityObservation = async () => ({
    operation: durable,
    deferredOutcome: null,
  });
  owner.isCreateRearmDispatchPhase = () => false;
  owner.isPriorityRecoverySupersededTargetFailureApplicable = () => false;
  owner.evaluateRemoveSafety = async () => null;
  owner.clearDeferredSafetyBlockState = () => {};
  owner.deliverReplicaOperationRequest = async (operation, target, request) => {
    delivered.push({operation, target, request});
    return buildDeliveryEnvelope({acknowledged: true}, {
      status: ReplicaOperationResponseStatus.IN_PROGRESS,
    });
  };
  owner.retainDeliveredCreateProgress = () => {};
  owner._handleDispatchResponse = async (operation) => ({
    success: true,
    operationId: operation.operationId,
  });

  try {
    const result = await owner.executeOperationInternal(stale, {});
    t.equal(result.success, true, 'the admitted operation redispatches');
    t.equal(delivered.length, 1, 'one physical delivery is attempted');
    t.equal(delivered[0].request.createAdmissionToken,
      durable.createAdmissionToken,
      'redispatch carries the handler-owned durable admission token');
    t.equal(delivered[0].request.createAdmissionAttemptToken,
      durable.createAdmissionAttemptToken,
      'redispatch carries the exact durable attempt token');
    t.equal(delivered[0].request.createAdmissionWorkflowUpdatedAt, 101,
      'mutable CREATING updated_at cannot rotate the SENDING anchor');
    t.equal(delivered[0].operation, durable,
      'the workflow owner dispatches the authoritative row snapshot');

    delivered.length = 0;
    owner.repository.getOperationByIdVisibilityObservation = async () => ({
      operation: {
        ...stale,
        status: 'failed',
        workflowStep: WORKFLOW_STEP.FAILED,
        completedAt: 404,
      },
      deferredOutcome: null,
    });
    const terminalFirst = await owner.executeOperationInternal(stale, {});
    t.equal(terminalFirst.skipped, true,
      'a terminal row observed by the owner refuses late CREATE');
    t.equal(delivered.length, 0,
      'terminal-first ordering reaches no physical delivery');

    owner.repository.getOperationByIdVisibilityObservation = async () => ({
      operation: {
        ...durable,
        status: 'failed',
        workflowStep: WORKFLOW_STEP.FAILED,
        completedAt: 404,
      },
      deferredOutcome: null,
    });
    const admissionFirst = await owner.executeOperationInternal(stale, {});
    t.equal(admissionFirst.success, true,
      'admission-first terminal work remains recoverable');
    t.equal(delivered.length, 1,
      'settlement does not cancel already admitted physical work');
    t.equal(delivered[0].request.createAdmissionAttemptToken,
      durable.createAdmissionAttemptToken,
      'admission-first recovery retains the exact durable attempt');

    delivered.length = 0;
    const rotated = {
      ...durable,
      createAdmissionState: 'ROTATING',
      createAdmissionAttemptToken: 'attempt-from-sending-101:2',
      createAdmissionPreviousAttemptToken: durable.createAdmissionAttemptToken,
      createAdmissionAttemptSeq: 2,
    };
    owner.repository.getOperationByIdVisibilityObservation = async () => ({
      operation: rotated,
      deferredOutcome: null,
    });
    const rotatedResult = await owner.executeOperationInternal({...durable}, {});
    t.equal(rotatedResult.success, true,
      'redispatch when caller already holds attempt 1 refreshes from authority');
    t.equal(delivered.length, 1);
    t.equal(delivered[0].request.createAdmissionAttemptSeq, 2,
      'redispatch adopts rotated attempt sequence instead of stale attempt 1');
    t.equal(delivered[0].request.createAdmissionAttemptToken,
      rotated.createAdmissionAttemptToken,
      'redispatch carries rotated attempt token');
  } finally {
    await coordinator.shutdown();
  }
});

test('lost CREATE response adopts durable admission and cannot terminalize ' +
  'across the admission CAS', async (t) => {
  const coordinator = createAdmissionCoordinator();
  const owner = coordinator.workflowOwner;
  const operation = {
    operationId: 'add-lost-response-admission-race',
    type: OperationType.ADD,
    partitionId: 'user-lost-response-p1',
    replicaId: 'user-lost-response-p1-r2',
    sourceNodeId: 'node-source',
    targetNodeId: 'node-local',
    status: ReplicaStatus.PENDING,
    workflowStep: WORKFLOW_STEP.SENDING,
    createdAt: Date.now(),
    updatedAt: 101,
    completedAt: null,
    entityType: 'partition',
    entityId: 'user-lost-response-p1',
    stepsHistory: [],
  };
  const firstToken = buildReplicaCreateAdmissionToken(operation);
  const admitted = {
    ...operation,
    createAdmissionState: 'ADMITTED',
    createAdmissionToken: firstToken,
    createAdmissionReplicaCreatedAt: 303,
    createAdmissionAttemptToken: buildReplicaCreateAttemptToken(firstToken, 1),
    createAdmissionAttemptSeq: 1,
    createAdmissionWorkflowUpdatedAt: 101,
    createAdmissionOwnerIncarnation: 7,
  };
  const retained = [];
  const stepUpdates = [];
  let failCalls = 0;
  owner.repository.isOperationLocallyOwned = () => true;
  owner.repository.isReplaceRemoveDispatchPhase = () => false;
  owner.repository.getReplaceSourceReplicaId = () => null;
  owner.isCreateRearmDispatchPhase = () => false;
  owner.isPriorityRecoverySupersededTargetFailureApplicable = () => false;
  owner.evaluateRemoveSafety = async () => null;
  owner.clearDeferredSafetyBlockState = () => {};
  owner.updateStep = async (candidate, nextStep) => {
    stepUpdates.push({
      operationId: candidate.operationId,
      fromStep: candidate.workflowStep,
      nextStep,
    });
    candidate.workflowStep = nextStep;
    return OPERATION_RECONCILE_OUTCOME.ADVANCED;
  };
  owner.deliverReplicaOperationRequest = async () => (buildDeliveryEnvelope(
    {acknowledged: true},
    {
      error: 'Pending response timeout',
    }));
  owner.retainDeliveredCreateProgress = (candidate, response) => {
    if (response?.status !== ReplicaOperationResponseStatus.IN_PROGRESS) {
      return false;
    }
    retained.push({candidate: {...candidate}, response: {...response}});
    return true;
  };
  owner.failOperation = async (candidate) => {
    failCalls += 1;
    return buildTerminalOperationFixtureOutcome(candidate, {failed: true});
  };

  try {
    const originalRetry = owner.scheduleObservedProgressRetry;
    const retryIds = [];
    owner.scheduleObservedProgressRetry = (id) => retryIds.push(id);
    owner.repository.getOperationByIdVisibilityObservation = async () => ({
      operation: {...admitted, createAdmissionAttemptToken: 'unrelated:attempt:1'},
    });
    await owner.executeOperationInternal({...operation}, {});
    t.same(retryIds, [operation.operationId], 'same sequence and timestamp with wrong token retains observation');
    t.equal(stepUpdates.length, 0, 'another attempt cannot authorize CREATING');
    t.equal(failCalls, 0, 'another attempt cannot authorize failure');
    owner.scheduleObservedProgressRetry = originalRetry;
    owner.repository.getOperationByIdVisibilityObservation = async () => ({
      operation: admitted,
      deferredOutcome: null,
    });
    const admittedResult = await owner.executeOperationInternal(
      {...operation},
      {},
    );
    t.equal(admittedResult.skipped, true,
      'an answer loss after durable admission remains owned and retryable');
    t.equal(failCalls, 0,
      'observed admission prevents ordinary transport failure settlement');
    t.equal(retained.length, 1,
      'the existing delivered-progress owner retains the admitted work');
    t.equal(retained[0].candidate.createAdmissionAttemptToken,
      admitted.createAdmissionAttemptToken,
      'retention binds the exact durable attempt token');
    t.same(stepUpdates, [{
      operationId: operation.operationId,
      fromStep: WORKFLOW_STEP.SENDING,
      nextStep: WORKFLOW_STEP.CREATING,
    }], 'retained CREATE delivery advances SENDING to CREATING');

    retained.length = 0;
    stepUpdates.length = 0;
    owner.repository.getOperationByIdVisibilityObservation = async () => ({
      operation,
      deferredOutcome: null,
    });
    owner.failOperation = async (_candidate, _message, options) => {
      failCalls += 1;
      t.equal(options.requireCreateAdmissionAbsent, true,
        'terminal settlement CAS requires admission to remain absent');
      t.equal(options.deferWhenCreateAdmissionWins, true,
        'a concurrent admission winner is returned to the retry owner');
      return {
        ...buildOperationTransitionOutcome(buildOperationUpdateOutcome({
          persisted: false, disposition: REPLICA_OPERATION_UPDATE_DISPOSITION.REFUSED,
          operation: null,
        })),
        createAdmissionWon: true,
        createAdmissionOperation: admitted,
      };
    };
    const racedResult = await owner.executeOperationInternal(
      {...operation},
      {},
    );
    t.equal(racedResult.skipped, true,
      'admission winning the terminal CAS race is retained');
    t.equal(retained.length, 1,
      'the race winner converges on the same retained-progress owner');

    // When the authoritative OWNER_RPC_REQUIRED read returns empty/unavailable,
    // a stale cache row without create admission must NOT be fabricated via cache
    // fallback to trigger failOperation — ambiguous create delivery must defer.
    failCalls = 0;
    const staleCachedRow = {
      operation_id: operation.operationId,
      type: operation.type,
      entity_type: operation.entityType,
      entity_id: operation.entityId,
      partition_id: operation.partitionId,
      replica_id: operation.replicaId,
      target_node_id: operation.targetNodeId,
      node_id: operation.nodeId,
      status: ReplicaStatus.PENDING,
      workflow_step: WORKFLOW_STEP.SENDING,
      steps_history: '[]',
    };
    const originalGetObservation =
      Object.getPrototypeOf(owner.repository).getOperationByIdVisibilityObservation;
    owner.repository.getOperationByIdVisibilityObservation =
      originalGetObservation.bind(owner.repository);
    owner.repository.getReplicaOperationRowFromCache = () => staleCachedRow;
    owner.repository.executeReplicaOperationsRead = async () => ({
      success: true,
      rows: [],
    });
    const scheduledObservations = [];
    owner.scheduleObservedProgressRetry = (opId) => {
      scheduledObservations.push(opId);
      return true;
    };
    const absentResult = await owner.executeOperationInternal(
      {...operation},
      {},
    );
    t.equal(absentResult.skipped, true,
      'absent authoritative observation defers ambiguous create delivery instead of failing from cache');
    t.equal(failCalls, 0,
      'stale cached row must not trigger terminal failure when authoritative observation is absent');
    t.same(scheduledObservations, [operation.operationId],
      'ambiguous create delivery schedules authoritative observation retry');
  } finally {
    await coordinator.shutdown();
  }
});

test('operations with bootstrapTopologyDispatchDeferred are not claimed or executed', async (t) => {
  const coordinator = createAdmissionCoordinator();
  const owner = coordinator.workflowOwner;
  try {
    const deferredOp = {
      operationId: 'op-deferred-1',
      nodeId: 'node-local',
      targetNodeId: 'node-local',
      partitionId: 'user-p1',
      type: OperationType.ADD,
      workflowStep: WORKFLOW_STEP.PENDING,
      stepsHistory: [
        {
          [OPERATION_METADATA_KEY.BOOTSTRAP_TOPOLOGY_DISPATCH_DEFERRED]: true,
        },
      ],
    };

    const claimed = await owner.claimPendingDispatchOperation(deferredOp);
    t.equal(claimed, null, 'claimPendingDispatchOperation returns null for deferred bootstrap operation');

    const advanceResult = await owner.advanceDispatchCandidateStep(deferredOp, deferredOp);
    t.equal(advanceResult.skipped, true, 'advanceDispatchCandidateStep skips deferred bootstrap operation');
    t.equal(advanceResult.reason, OPERATION_WORKFLOW_OWNER_REASON.OPERATION_NOT_DISPATCHABLE);

    const execResult = await owner.executeOperationInternal(deferredOp, {});
    t.equal(execResult.skipped, true, 'executeOperationInternal skips deferred bootstrap operation');
    t.equal(execResult.reason, OPERATION_WORKFLOW_OWNER_REASON.OPERATION_NOT_DISPATCHABLE);
  } finally {
    await coordinator.shutdown();
  }
});

test('native placement founding, hold release, and exact creation observation require leader reads',
  async (t) => {
    const coordinator = createAdmissionCoordinator();
    const expectedOwnerFactRead = {
      authoritativeReadMode: CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_REQUIRED,
      ownerFact: true,
    };
    const exactReadCalls = [];
    const visibilityCalls = [];
    const sampleOp = {
      operationId: 'op-found-leader-1',
      type: OperationType.ADD,
      partitionId: 'tbl-events-p1',
      targetNodeId: 'node-local',
      status: ReplicaStatus.PENDING,
      workflowStep: WORKFLOW_STEP.PENDING,
      stepsHistory: [{
        [OPERATION_METADATA_KEY.PLACEMENT_ADMISSION]: {
          transitionKind: 'FOUND',
          foundingIntentId: 'split-v2:tbl-events-p1',
        },
        [OPERATION_METADATA_KEY.BOOTSTRAP_TOPOLOGY_DISPATCH_DEFERRED]: true,
        [OPERATION_METADATA_KEY.BOOTSTRAP_TOPOLOGY_COHORT_STAMP]: 'stamp-1',
      }],
    };
    coordinator.repository.queryAuthoritativeOperationById = async (operationId, options) => {
      exactReadCalls.push({operationId, options});
      if (options?.ownerFact !== true) {
        return null;
      }
      return {...sampleOp, operationId};
    };
    coordinator.repository.persistOperationUpdate = async () => buildOperationUpdateOutcome({
      persisted: false,
      operation: null,
      disposition: REPLICA_OPERATION_UPDATE_DISPOSITION.REFUSED,
    });
    coordinator.repository.queryAuthoritativeOperationVisibilityObservation =
      async (operationId, options) => {
        visibilityCalls.push({operationId, options});
        return {operation: {...sampleOp, operationId}};
      };
    try {
      const materialized = await coordinator.materializePlacementFoundingOperations({
        operationIds: ['op-found-leader-1', 'op-found-leader-2'],
      });
      t.equal(materialized.length, 2, 'materializes founding operations via owner-fact leader reads');
      for (const call of exactReadCalls) {
        t.same(call.options, expectedOwnerFactRead,
          'materializePlacementFoundingOperations passes OWNER_RPC_REQUIRED + ownerFact: true');
      }
      exactReadCalls.length = 0;

      const releaseOutcome = await coordinator.releaseBootstrapTopologyDispatchHoldUnderLane(
        'op-found-leader-1',
        'stamp-1',
      );
      t.equal(releaseOutcome.released, false, 'non-committed CAS returns unreleased outcome');
      t.equal(exactReadCalls.length, 2, 'hold release reads and re-reads via owner-fact leader');
      for (const call of exactReadCalls) {
        t.same(call.options, expectedOwnerFactRead,
          'releaseBootstrapTopologyDispatchHoldUnderLane passes owner-fact read options');
      }

      await coordinator.observeExactCreationOperation('op-found-leader-1');
      t.equal(visibilityCalls.length, 1);
      t.same(visibilityCalls[0].options, {
        ...expectedOwnerFactRead,
        requireCompleteExactKey: true,
      }, 'observeExactCreationOperation passes OWNER_RPC_REQUIRED + ownerFact: true');

      // Real repository owner-fact path refuses an unverified empty read instead
      // of treating it as confirmed absence, clamps deadline to timeoutBudget,
      // and succeeds with a valid echoing leader witness.
      const originalExec = coordinator.repository.executeReplicaOperationsRead
        .bind(coordinator.repository);
      let witnessedReadOptions = null;
      let nextReadResult = () => ({success: true, rows: [], rowSetComplete: true});
      coordinator.repository.executeReplicaOperationsRead = async (sql, params, opts) => {
        witnessedReadOptions = opts;
        return nextReadResult(opts);
      };
      try {
        const tightBudget = createTimeoutBudget({
          configuredBudgetMs: 250,
          now: () => coordinator.repository.timeSource.now(),
        });
        const unverified = await coordinator.repository.executeReplicaOperationsOwnerFactRead(
          'SELECT * FROM replica_operations WHERE operation_id = ?',
          ['op-unverified'],
          {timeoutMs: 5000, routingReadinessDimension: 'controlPlaneRecoveryEligible'},
          {timeoutBudget: tightBudget},
        );
        t.equal(unverified.success, false,
          'executeReplicaOperationsOwnerFactRead refuses empty rows lacking a leader witness');
        t.equal(unverified.failureCode, OWNER_FACT_UNAVAILABLE_REASON.NOT_LEADER);
        t.equal(unverified.deferRetry, true);
        t.equal(isRetryableControlPlaneError(unverified), true,
          'owner-fact unavailability is classified retryable by control-plane error classifier');
        t.equal(unverified.retryable, true);
        t.same(witnessedReadOptions?.ownerFactFloor,
          {partitionId: 'replica_operations-p1', index: 0, term: 0},
          'executeReplicaOperationsOwnerFactRead forwards canonical ownerFactFloor');
        t.ok(witnessedReadOptions?.timeoutMs <= 250,
          'executeReplicaOperationsOwnerFactRead clamps deadline to enclosing timeoutBudget');

        nextReadResult = (opts) => ({
          success: true,
          rows: [],
          rowSetComplete: false,
          readAuthorityWitness: buildMockPolicyAuthorityWitness(
            'replica_operations-p1',
            opts.ownerFactFloor,
          ),
        });
        const incomplete = await coordinator.repository.executeReplicaOperationsOwnerFactRead(
          'SELECT * FROM replica_operations WHERE operation_id = ?',
          ['op-incomplete'],
          {timeoutMs: 5000, routingReadinessDimension: 'controlPlaneRecoveryEligible'},
        );
        t.equal(incomplete.success, false, 'refuses incomplete row set');
        t.equal(incomplete.failureCode, OWNER_FACT_UNAVAILABLE_REASON.INCOMPLETE_ROW_SET);

        nextReadResult = (opts) => ({
          success: true,
          rows: [],
          rowSetComplete: true,
          readAuthorityWitness: buildMockPolicyAuthorityWitness(
            'replica_operations-p1',
            opts.ownerFactFloor,
          ),
        });
        const confirmedAbsent = await coordinator.repository.executeReplicaOperationsOwnerFactRead(
          'SELECT * FROM replica_operations WHERE operation_id = ?',
          ['op-absent'],
          {timeoutMs: 5000, routingReadinessDimension: 'controlPlaneRecoveryEligible'},
        );
        t.equal(confirmedAbsent.success, true, 'valid echoing leader witness confirms absence');
        t.same(confirmedAbsent.rows, []);
        t.equal(confirmedAbsent.rowSetComplete, true);
      } finally {
        coordinator.repository.executeReplicaOperationsRead = originalExec;
      }

      // Reordered identical founding cohort aligns without topology_cohort_mismatch
      // and preserves the durable canonical order; a different target node still fails.
      let persistedRelease = null;
      coordinator.repository.queryAuthoritativeOperationById = async () => ({
        operationId: 'op-found-order-1',
        type: 'ADD',
        entityType: 'partition',
        entityId: 'tbl-user-split_left',
        partitionId: 'tbl-user-split_left',
        replicaId: 'r-0',
        sourceNodeId: 'node-1',
        targetNodeId: 'node-1',
        status: ReplicaStatus.PENDING,
        workflowStep: WORKFLOW_STEP.PENDING,
        createdAt: 10,
        completedAt: null,
        updatedAt: 10,
        stepsHistory: [{
          step: WORKFLOW_STEP.PENDING,
          replicaIds: ['r-0', 'r-1', 'r-2'],
          bootstrapMembership: {
            kind: 'genesis',
            founders: ['r-0', 'r-1', 'r-2'],
            founderNodeIds: {'r-0': 'node-1', 'r-1': 'node-2', 'r-2': 'node-3'},
          },
          bootstrapTopologyDispatchDeferred: true,
        }],
      });
      coordinator.repository.persistOperationUpdate = async (op) => {
        persistedRelease = op;
        return buildOperationUpdateOutcome({
          persisted: true,
          operation: op,
          disposition: REPLICA_OPERATION_UPDATE_DISPOSITION.UPDATED,
        });
      };
      const aligned = await coordinator.releaseBootstrapTopologyDispatchHoldUnderLane(
        'op-found-order-1',
        {
          replicaIds: ['r-2', 'r-0', 'r-1'],
          bootstrapMembership: {
            kind: 'genesis',
            founders: ['r-2', 'r-0', 'r-1'],
            founderNodeIds: {'r-2': 'node-3', 'r-0': 'node-1', 'r-1': 'node-2'},
          },
          peerAddresses: ['node-1/partition/r-0', 'node-2/partition/r-1', 'node-3/partition/r-2'],
        },
      );
      t.equal(aligned.released, true, 'reordered identical cohort aligns and releases');
      t.same(persistedRelease.replicaIds, ['r-0', 'r-1', 'r-2'],
        'preserves canonical durable founding replicaIds order');

      const mismatchedTarget = await coordinator.releaseBootstrapTopologyDispatchHoldUnderLane(
        'op-found-order-1',
        {
          replicaIds: ['r-0', 'r-1', 'r-2'],
          bootstrapMembership: {
            kind: 'genesis',
            founders: ['r-0', 'r-1', 'r-2'],
            founderNodeIds: {'r-0': 'node-1', 'r-1': 'node-2', 'r-2': 'node-9'},
          },
        },
      );
      t.equal(mismatchedTarget.released, false);
      t.equal(mismatchedTarget.reason, 'topology_cohort_mismatch',
        'changed target node placement is still rejected');

      const duplicateIncoming = await coordinator.releaseBootstrapTopologyDispatchHoldUnderLane(
        'op-found-order-1',
        {replicaIds: ['r-0', 'r-0', 'r-1']},
      );
      t.equal(duplicateIncoming.released, false);
      t.equal(duplicateIncoming.reason, 'topology_cohort_mismatch',
        'duplicate incoming replicaIds fail exact set bijection');

      // User-table GENESIS founding create is eligible for progress-reconcile dispatch rearm.
      const rearmEvidence =
        coordinator.workflowOwner.buildDispatchRearmFromProgressReconcileEvidence(
          {
            operationId: 'op-found-order-1',
            type: 'ADD',
            partitionId: 'tbl-user-split_left',
            workflowStep: WORKFLOW_STEP.SENDING,
            bootstrapMembership: {kind: 'genesis', founders: ['r-0', 'r-1', 'r-2']},
            stepsHistory: [{step: WORKFLOW_STEP.PENDING}, {step: WORKFLOW_STEP.SENDING}],
          },
          null,
        );
      t.equal(rearmEvidence.priorityRecoveryPartition, true,
        'GENESIS founding create on user partition is eligible for progress-reconcile rearm');
    } finally {
      await coordinator.shutdown();
    }
  });

test('releaseBootstrapTopologyDispatchHold canonically strips ' +
  'partition_transition_metadata and keeps founding split row < 2 KB',
async (t) => {
  const coordinator = createAdmissionCoordinator();
  coordinator.initialize();
  try {
    let persistedRelease = null;
    const bloatedTransitionMetadata = JSON.stringify({
      workflowId: 'split-tbl-user-1-v2',
      transitionTopologySnapshot: {padding: 'x'.repeat(24_000)},
    });
    const founders = ['tbl-user-p2-r1', 'tbl-user-p2-r2', 'tbl-user-p2-r3'];
    const bootstrapMembership = {
      kind: 'genesis',
      founders,
      founderNodeIds: {
        'tbl-user-p2-r1': 'node-1',
        'tbl-user-p2-r2': 'node-2',
        'tbl-user-p2-r3': 'node-3',
      },
    };
    coordinator.repository.queryAuthoritativeOperationById = async () => ({
      operationId: 'pl-tbl-user-p2-42-0',
      type: OperationType.ADD,
      entityType: 'partition',
      entityId: 'tbl-user-p2',
      partitionId: 'tbl-user-p2',
      replicaId: founders[0],
      sourceNodeId: 'node-1',
      targetNodeId: 'node-1',
      status: ReplicaStatus.PENDING,
      workflowStep: WORKFLOW_STEP.PENDING,
      createdAt: 100,
      completedAt: null,
      updatedAt: 100,
      stepsHistory: [{
        step: WORKFLOW_STEP.PENDING,
        timestamp: 100,
        [OPERATION_METADATA_KEY.PLACEMENT_ADMISSION]: {
          entryId: 'found:wf-1:tbl-user-p2',
          transitionKind: 'FOUND',
          placementClass: 'USER',
          repair: false,
          formationLatchEpoch: 1,
          foundingIntentId: 'wf-1:tbl-user-p2',
        },
        [OPERATION_METADATA_KEY.REPLICA_IDS]: founders,
        [OPERATION_METADATA_KEY.BOOTSTRAP_MEMBERSHIP]: bootstrapMembership,
        [OPERATION_METADATA_KEY.BOOTSTRAP_TOPOLOGY_DISPATCH_DEFERRED]: true,
      }],
    });
    coordinator.repository.persistOperationUpdate = async (op) => {
      persistedRelease = op;
      return buildOperationUpdateOutcome({
        persisted: true,
        operation: op,
        disposition: REPLICA_OPERATION_UPDATE_DISPOSITION.UPDATED,
      });
    };

    const rawTableRow = {
      table_id: 'tbl-user',
      table_name: 'bench_accounts',
      schema_definition: JSON.stringify({
        columns: [{name: 'id', type: 'TEXT', primaryKey: true}],
      }),
      partition_key: 'id',
      table_policies: '{}',
      partition_count: 2,
      active_partition_version: 2,
      pending_partition_version: 3,
      partition_transition_state: 'SPLIT_PREPARING',
      partition_transition_metadata: bloatedTransitionMetadata,
      partition_transition_generation: 5,
      created_at: 100,
      updated_at: 200,
    };
    const outcome = await coordinator.releaseBootstrapTopologyDispatchHoldUnderLane(
      'pl-tbl-user-p2-42-0',
      {
        [ReplicaOperationField.REPLICA_IDS]: founders,
        [ReplicaOperationField.PEER_ADDRESSES]: [
          'node-1/partition/tbl-user-p2-r1',
          'node-2/partition/tbl-user-p2-r2',
          'node-3/partition/tbl-user-p2-r3',
        ],
        [ReplicaOperationField.BOOTSTRAP_MEMBERSHIP]: bootstrapMembership,
        [ReplicaOperationField.BOOTSTRAP_TABLE_METADATA]: rawTableRow,
        [ReplicaOperationField.BOOTSTRAP_PARTITION_METADATA]: {
          partition_id: 'tbl-user-p2',
          table_id: 'tbl-user',
          table_name: 'bench_accounts',
          partition_key_start: null,
          partition_key_end: 'm',
          partition_key_type: 'TEXT',
          partition_version: 2,
          replica_count: 3,
          size_bytes: 0,
          leader_node_id: null,
          state: 'NORMAL',
          created_at: 100,
          updated_at: 100,
        },
      },
    );

    t.equal(outcome.released, true, 'hold release succeeded');
    const step0Meta =
      persistedRelease.stepsHistory[0][OPERATION_METADATA_KEY.BOOTSTRAP_TABLE_METADATA];
    t.same(step0Meta, {
      table_id: 'tbl-user',
      table_name: 'bench_accounts',
      schema_definition: rawTableRow.schema_definition,
      partition_key: 'id',
      table_policies: '{}',
      active_partition_version: 2,
      created_at: 100,
      updated_at: 200,
    }, 'persisted stepsHistory[0].bootstrapTableMetadata excludes transition columns');
    t.equal('partition_transition_metadata' in step0Meta, false);
    t.equal('pending_partition_version' in step0Meta, false);
    t.equal('partition_transition_state' in step0Meta, false);
    t.equal('partition_transition_generation' in step0Meta, false);
    t.same(persistedRelease[ReplicaOperationField.BOOTSTRAP_TABLE_METADATA], step0Meta);

    const durableRow = buildCanonicalReplicaOperationRow(persistedRelease, null);
    const stepsHistoryBytes = Buffer.byteLength(durableRow.steps_history);
    const nonNullRow = Object.fromEntries(
      Object.entries(durableRow).filter(([, value]) => value !== null),
    );
    const rowBytes = Buffer.byteLength(JSON.stringify(nonNullRow));
    t.ok(stepsHistoryBytes < 2048,
      `released founding split steps_history stays < 2 KB (measured ${stepsHistoryBytes} B)`);
    t.ok(rowBytes < 2048,
      `released founding split row stays < 2 KB (measured ${rowBytes} B)`);
  } finally {
    await coordinator.shutdown();
  }
});

test('ensureOperationLedgerSelfMoveSerialized excludes stale dependent ' +
  'operations past step timeout (CL-043) while holding on fresh dependent ' +
  'operations', async (t) => {
  const coordinator = createAdmissionCoordinator();
  const nowMs = 10_000_000;
  const staleAgeMs = 3_600_000;
  const freshAgeMs = 1_000;
  coordinator.timeSource = {now: () => nowMs};
  coordinator.getIncompleteOperationObservation = () => ({
    deferredOutcome: null,
  });

  const makeDependentOp = (operationId, ageMs) => ({
    operationId,
    type: OperationType.ADD,
    partitionId: 'user_orders-p1',
    replicaId: 'user_orders-p1-r4',
    targetNodeId: 'node-4',
    status: ReplicaStatus.PENDING,
    workflowStep: WORKFLOW_STEP.SENDING,
    createdAt: nowMs - ageMs,
    updatedAt: nowMs - ageMs,
    completedAt: null,
    stepsHistory: [{step: WORKFLOW_STEP.SENDING, timestamp: nowMs - ageMs}],
  });

  const freshOp = makeDependentOp('op-dependent-fresh', freshAgeMs);
  const staleOp = makeDependentOp('op-dependent-stale', staleAgeMs);
  const selfMoveContext = {
    normalizedMoveType: OperationType.REPLACE,
    partitionId: 'replica_operations-p1',
    move: {operationId: 'op-ledger-self-move'},
  };

  try {
    t.equal(
      coordinator.workflowOwner.isConcurrentOperationStalePastStepTimeout(
        freshOp,
        nowMs,
      ),
      false,
      'fresh dependent operation must remain inside its step timeout',
    );
    t.equal(
      coordinator.workflowOwner.isConcurrentOperationStalePastStepTimeout(
        staleOp,
        nowMs,
      ),
      true,
      'expired dependent operation must classify as stale past step timeout',
    );

    coordinator.queryIncompleteOperations = async () => [freshOp];
    let freshRejection = null;
    try {
      await coordinator.ensureOperationLedgerSelfMoveSerialized(selfMoveContext);
    } catch (error) {
      freshRejection = error;
    }
    t.ok(freshRejection,
      'fresh dependent operation must block disruptive ledger self-move');
    t.equal(
      freshRejection?.admissionResult?.reason,
      'operation_ledger_self_move_waiting_for_idle_ledger',
    );

    coordinator.queryIncompleteOperations = async () => [staleOp];
    await coordinator.ensureOperationLedgerSelfMoveSerialized(selfMoveContext);
    t.pass(
      'stale dependent operation past step timeout yields to ledger self-move',
    );
  } finally {
    await coordinator.shutdown();
  }
});
