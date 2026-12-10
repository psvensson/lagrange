import assert from 'node:assert/strict';
import {test} from 'node:test';

import {ERRORS} from '../../src/constants/errors.js';
import {
  QUERY_ERROR_CODE,
  QUERY_ROUTING_DIAGNOSTIC_REASON,
} from '../../src/query/query-constants.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {
  SQLQueryEnginePartitionRoutingReadiness,
} from '../../src/query/sql-query-engine-partition-routing-readiness.js';
import {ManagedMergeTopologyAdapter} from '../../src/partition/managed-merge-topology-adapter.js';
import {
  SOURCE_REPLICATION_START_ERROR_CODE,
  deliverProcessedSourceReplicationStart,
  sourceReplicationStartAnswerMayBeLost,
} from '../../src/partition/managed-source-replication-start-delivery.js';
import {
  PARTITION_TRANSITION_STATE,
  WORKFLOW_FAMILY,
} from '../../src/partition/partition-constants.js';
import {PARTITION_SERVICE_MESSAGE_TYPE} from '../../src/partition/partition-service-constants.js';
import {
  isRetryableManagedSplitExecutionFailure,
  isRetryableManagedSplitTransition,
} from '../../src/partition/managed-split-retry-policy.js';
import {
  REPLICATION_FAILURE_REASON,
  createReplicationRejection,
} from '../../src/partition/partition-replication-error.js';
import {
  createPartitionServiceSourceReplicationStartMethods,
} from '../../src/partition/partition-service-source-replication-start-methods.js';
import {
  createPartitionServiceMergeReplicationMethods,
} from '../../src/partition/partition-service-merge-replication-methods.js';
import {
  isMergeTransitionAbortedForService,
} from '../../src/partition/partition-service-merge-replication-state.js';
import {
  OUTBOUND_QUEUE_BACKPRESSURE_ERROR_CODE,
  ROUTER_CONNECTION_CLOSED_ERROR_CODE,
  ROUTER_MESSAGE_TIMEOUT_ERROR_CODE,
  ROUTER_NO_CONNECTION_ERROR_CODE,
  WEBSOCKET_CONNECT_TIMEOUT_ERROR_CODE,
} from '../../src/transport/transport-error-codes.js';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {TIMEOUT_BUDGET_CLASSIFICATION} from '../../src/control-plane/timeout-budget.js';
import {STORAGE_ADMISSION_DECISION_TYPE} from '../../src/rebalancer/storage-admission-constants.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {buildWorkflow} from './managed-split-workflow-test-helpers.js';
import {
  FIXTURE_LEFT_PARTITION_ID,
  FIXTURE_RIGHT_PARTITION_ID,
  buildMergeWorkflow,
  createDefaultPartitionInfos,
} from './managed-merge-workflow-test-helpers.js';
import {
  openDescriptorRecordStore,
  openRecordStore,
  parsePartitionTransition,
  readAuthoritativelyFrom,
} from './workflow-record-sqlite-world.js';

const SOURCE = 'users-p1';
const TABLE_ID = 'tbl-users';
const NO_TIMERS = Object.freeze({setTimeout: () => null, clearTimeout() {}});

const tapContextOf = (t) => ({teardown: (fn) => t.after(fn)});

function createReadinessFilteredSnapshot(partitionId) {
  return Object.freeze({
    partitionId,
    routingReadinessDimension: 'serveEligible',
    reasonCode: QUERY_ROUTING_DIAGNOSTIC_REASON.ALL_SERVICES_FILTERED_BY_READINESS,
    serviceRowCount: 3,
    activeAddressedServiceCount: 3,
    routableServiceCount: 0,
    canonicalLeaderServiceCount: 1,
    leaderKnown: true,
    canonicalLeaderNodeId: 'node-a',
  });
}

function createQueryExecutorStub({
  findPartitionService,
  getPartitionRoutingSnapshot = createReadinessFilteredSnapshot,
  isShuttingDownRequested = () => false,
} = {}) {
  if (findPartitionService === null) return null;
  return {
    findPartitionService,
    getPartitionRoutingSnapshot,
    summarizePartitionRoutingSnapshot: (snapshot) => ({
      reasonCode: snapshot.reasonCode,
      serviceRowCount: snapshot.serviceRowCount,
      routableServiceCount: snapshot.routableServiceCount,
    }),
    isShuttingDownRequested,
  };
}

function createSplitSender(options = {}) {
  const sender = Object.create(SQLQueryEnginePartitionRoutingReadiness.prototype);
  sender.isShutdown = options.isShutdown === true;
  sender.messageRouter = 'messageRouter' in options ? options.messageRouter : {
    deliver: async () => buildDeliveryEnvelope({acknowledged: true}, {success: true}),
  };
  sender.queryExecutor = createQueryExecutorStub(options);
  return sender;
}

function createMergeSender(options = {}) {
  const engine = Object.assign(Object.create(SQLQueryEngine.prototype), {
    isShutdown: options.isShutdown === true,
    messageRouter: 'messageRouter' in options ? options.messageRouter : {
      deliver: async () => buildDeliveryEnvelope({acknowledged: true}, {success: true}),
    },
    queryExecutor: createQueryExecutorStub(options),
  });
  return new ManagedMergeTopologyAdapter({sqlQueryEngine: engine});
}

function createSplitWorkflowForStore(store, ownerId, clock, overrides = {}) {
  const {workflow} = buildWorkflow({
    workflowOwnerId: ownerId,
    now: () => clock.now,
    cdcIntegrationService: store.cdcFor(ownerId),
    getTableInfo: store.tablesRow,
    listTableInfos: () => [store.tablesRow()],
    getPartitionInfo: store.partitionRow,
    listTablePartitionRows: () => store.partitionIds().map(store.partitionRow),
    parsePartitionTransition,
    groupRetirementScheduler: NO_TIMERS,
    groupRetirementLeaseScheduler: NO_TIMERS,
    ...overrides,
  });
  readAuthoritativelyFrom(workflow, store);
  return workflow;
}

function createMergeWorkflowForStore(store, ownerId, clock, overrides = {}) {
  const {workflow} = buildMergeWorkflow({
    workflowOwnerId: ownerId,
    now: () => clock.now,
    cdcIntegrationService: store.cdcFor(ownerId),
    getTableInfo: store.tablesRow,
    listTableInfos: () => [store.tablesRow()],
    getPartitionInfo: store.partitionRow,
    listTablePartitionRows: () => store.partitionIds().map(store.partitionRow),
    parsePartitionTransition,
    resolveActivePartitionVersion: (row) => Number(row?.active_partition_version) || 1,
    groupRetirementScheduler: NO_TIMERS,
    groupRetirementLeaseScheduler: NO_TIMERS,
    ...overrides,
  });
  readAuthoritativelyFrom(workflow, store);
  return workflow;
}

test('split: transient findPartitionService null defers from SPLIT_BACKFILLING ' +
  'without bricking the table and resumes cleanly on redrive', async (t) => {
  const store = await openDescriptorRecordStore(tapContextOf(t), {
    partitions: [{partition_id: SOURCE}],
  });
  const clock = {now: 1000};
  let sourceRoutable = false;
  let planCount = 0;
  const deliveredMessages = [];
  const sender = createSplitSender({
    findPartitionService: (partitionId) => (
      sourceRoutable ? {address: `node-a/service/${partitionId}`, nodeId: 'node-a'} : null
    ),
    messageRouter: {
      deliver: async (address, message) => {
        deliveredMessages.push({address, message});
        return buildDeliveryEnvelope({acknowledged: true}, {success: true});
      },
    },
  });

  await assert.rejects(
    () => sender.startSplitReplicationOnSourcePartition(SOURCE, TABLE_ID, 'users', {}),
    (error) => {
      assert.equal(error.retryable, true);
      assert.equal(error.deferRetry, true);
      assert.equal(error.code, QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE);
      assert.equal(
        error.reasonCode,
        QUERY_ROUTING_DIAGNOSTIC_REASON.ALL_SERVICES_FILTERED_BY_READINESS,
      );
      assert.equal(sourceReplicationStartAnswerMayBeLost(error), false);
      assert.equal(isRetryableManagedSplitExecutionFailure(error), true);
      return true;
    },
  );

  const workflow = createSplitWorkflowForStore(store, 'owner-split-w1', clock, {
    startSplitReplicationOnSourcePartition: (partitionId, tableId, tableName, metadata) =>
      sender.startSplitReplicationOnSourcePartition(partitionId, tableId, tableName, metadata),
  });
  workflow.buildManagedSplitPlan = async () => {
    planCount += 1;
    return {
      medianKey: 'k50',
      leftPartition: {
        partitionId: `${TABLE_ID}_p_plan${planCount}_left`,
        keyRange: {start: null, end: 'k50'},
      },
      rightPartition: {
        partitionId: `${TABLE_ID}_p_plan${planCount}_right`,
        keyRange: {start: 'k50', end: null},
      },
    };
  };

  const first = await workflow.execute(SOURCE);
  assert.equal(first.success, false);
  assert.equal(first.state, PARTITION_TRANSITION_STATE.DEFERRED);
  assert.equal(deliveredMessages.length, 0);
  assert.equal(store.tablesRow().partition_transition_state, PARTITION_TRANSITION_STATE.DEFERRED);
  const meta1 = store.metadata();
  const [left1, right1] = meta1.targetPartitionIds;
  assert.equal(left1, `${TABLE_ID}_p_plan1_left`);
  assert.equal(right1, `${TABLE_ID}_p_plan1_right`);
  assert.deepEqual(meta1.targetProvisioning, {[left1]: 'dispatched', [right1]: 'dispatched'});
  assert.deepEqual(meta1.splitIssuedChildren, [left1, right1]);
  assert.equal(meta1.failure.retryable, true);
  assert.equal(meta1.failure.code, QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE);
  assert.equal(
    meta1.failure.reasonCode,
    QUERY_ROUTING_DIAGNOSTIC_REASON.ALL_SERVICES_FILTERED_BY_READINESS,
  );
  assert.equal(
    isRetryableManagedSplitTransition({
      state: store.tablesRow().partition_transition_state,
      metadata: meta1,
    }, clock.now),
    true,
  );

  const readinessView = Object.create(SQLQueryEnginePartitionRoutingReadiness.prototype);
  readinessView.systemCache = {
    getAll: (tableName) => (tableName === 'tables' ?
      [store.tablesRow()] :
      store.partitionIds().map(store.partitionRow)),
  };
  readinessView.managedSplitWorkflow = workflow;
  readinessView.nowFn = () => clock.now;
  readinessView.parsePartitionTransition = parsePartitionTransition;
  readinessView.resolveActivePartitionVersion = (row) => Number(row?.active_partition_version) || 1;
  readinessView.isLocalManagedSplitLeader = () => true;
  readinessView.isPartitionVisibleForRouting = (partition, activeVersion) =>
    Number(partition?.partition_version || 1) === activeVersion;

  assert.deepEqual(
    readinessView.listManagedSplitPartitions().map((row) => row.partition_id),
    [],
    'deferred split waits until nextAttemptAt before re-listing',
  );
  clock.now = Date.parse(meta1.retry.nextAttemptAt) + 1000;
  assert.deepEqual(
    readinessView.listManagedSplitPartitions().map((row) => row.partition_id),
    [SOURCE],
    'due deferred split is re-listed rather than permanently blocked',
  );
  const proposals = readinessView.listOutstandingManagedSplitProposals();
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].partitionId, SOURCE);
  assert.equal(proposals[0].retryDue, true);
  assert.equal(proposals[0].hasPersistedSplitPlan, true);

  sourceRoutable = true;
  const second = await workflow.execute(SOURCE);
  assert.equal(second.success, true);
  assert.equal(planCount, 1, 'redrive must reuse persisted split plan without re-planning');
  assert.deepEqual(second.targetPartitionIds, [left1, right1]);
  assert.equal(
    store.tablesRow().partition_transition_state,
    PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING,
  );
  assert.equal(deliveredMessages.length, 1);
  assert.equal(deliveredMessages[0].address, `node-a/service/${SOURCE}`);
  assert.equal(
    deliveredMessages[0].message.type,
    PARTITION_SERVICE_MESSAGE_TYPE.START_SPLIT_REPLICATION,
  );
});

test('merge: transient findPartitionService null defers from MERGE_BACKFILLING ' +
  'without bricking the table and resumes cleanly on redrive', async () => {
  const store = openRecordStore({
    partitions: Object.values(createDefaultPartitionInfos()).map((row) => ({...row})),
  });
  const clock = {now: 1000};
  let rightSourceRoutable = false;
  const deliveredMessages = [];
  const mergeAdapter = createMergeSender({
    findPartitionService: (partitionId) => {
      if (partitionId === FIXTURE_RIGHT_PARTITION_ID && !rightSourceRoutable) {
        return null;
      }
      return {address: `node-a/service/${partitionId}`, nodeId: 'node-a'};
    },
    messageRouter: {
      deliver: async (address, message) => {
        deliveredMessages.push({address, message});
        return buildDeliveryEnvelope({acknowledged: true}, {success: true});
      },
    },
  });

  await assert.rejects(
    () => mergeAdapter.startMergeReplicationOnSourcePartition(
      FIXTURE_RIGHT_PARTITION_ID, TABLE_ID, 'users', {},
    ),
    (error) => {
      assert.equal(error.retryable, true);
      assert.equal(error.deferRetry, true);
      assert.equal(error.code, QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE);
      assert.equal(
        error.reasonCode,
        QUERY_ROUTING_DIAGNOSTIC_REASON.ALL_SERVICES_FILTERED_BY_READINESS,
      );
      assert.equal(sourceReplicationStartAnswerMayBeLost(error), false);
      return true;
    },
  );

  const workflow = createMergeWorkflowForStore(store, 'owner-merge-w1', clock, {
    startMergeReplicationOnSourcePartition: (partitionId, tableId, tableName, metadata) =>
      mergeAdapter.startMergeReplicationOnSourcePartition(
        partitionId, tableId, tableName, metadata,
      ),
  });
  const candidate = {
    leftPartitionId: FIXTURE_LEFT_PARTITION_ID,
    rightPartitionId: FIXTURE_RIGHT_PARTITION_ID,
  };
  const first = await workflow.execute(candidate);
  assert.equal(first.success, false);
  assert.equal(first.state, PARTITION_TRANSITION_STATE.DEFERRED);
  assert.equal(store.tablesRow().partition_transition_state, PARTITION_TRANSITION_STATE.DEFERRED);
  const meta1 = store.metadata();
  const target1 = meta1.targetPartitionIds[0];
  assert.ok(target1);
  assert.deepEqual(meta1.targetProvisioning, {[target1]: 'dispatched'});
  assert.deepEqual(meta1.mergeIssuedTargets, [target1]);
  assert.equal(meta1.failure.retryable, true);
  assert.equal(meta1.failure.code, QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE);
  assert.equal(
    meta1.failure.reasonCode,
    QUERY_ROUTING_DIAGNOSTIC_REASON.ALL_SERVICES_FILTERED_BY_READINESS,
  );
  assert.equal(
    isRetryableManagedSplitTransition({
      state: store.tablesRow().partition_transition_state,
      metadata: meta1,
    }, clock.now),
    true,
  );

  deliveredMessages.length = 0;
  rightSourceRoutable = true;
  clock.now = Date.parse(meta1.retry.nextAttemptAt) + 1000;
  const second = await workflow.execute(candidate);
  assert.equal(second.success, true);
  assert.equal(second.targetPartitionId, target1);
  assert.equal(
    store.tablesRow().partition_transition_state,
    PARTITION_TRANSITION_STATE.MERGE_BACKFILLING,
  );
  assert.deepEqual(
    deliveredMessages.map((entry) => entry.message.partitionId),
    [FIXTURE_LEFT_PARTITION_ID, FIXTURE_RIGHT_PARTITION_ID],
  );
  for (const entry of deliveredMessages) {
    assert.equal(entry.message.type, PARTITION_SERVICE_MESSAGE_TYPE.START_MERGE_REPLICATION);
  }
});

test('merge: non-viable target provisioning precheck defers/blocks instead of bricking as FAILED',
  async () => {
    for (const decisionType of [
      STORAGE_ADMISSION_DECISION_TYPE.DEFERRED,
      STORAGE_ADMISSION_DECISION_TYPE.BLOCKED,
    ]) {
      const store = openRecordStore({
        partitions: Object.values(createDefaultPartitionInfos()).map((row) => ({...row})),
      });
      const workflow = createMergeWorkflowForStore(
        store,
        `owner-merge-precheck-${decisionType}`,
        {now: 1000},
        {
          probeInitialTablePartitionProvisioning: async () => ({
            existingRoutableNodeIds: [],
            admittedTargetNodeIds: [],
            maximumProvisionableReplicaCount: 0,
            rejectedTargetNodePlans: [{targetNodeId: 'node-a', decisionType}],
          }),
        },
      );
      const expectedState = decisionType === STORAGE_ADMISSION_DECISION_TYPE.BLOCKED ?
        PARTITION_TRANSITION_STATE.BLOCKED :
        PARTITION_TRANSITION_STATE.DEFERRED;
      const result = await workflow.execute({
        leftPartitionId: FIXTURE_LEFT_PARTITION_ID,
        rightPartitionId: FIXTURE_RIGHT_PARTITION_ID,
      });
      assert.equal(result.success, false);
      assert.equal(result.state, expectedState);
      assert.equal(store.tablesRow().partition_transition_state, expectedState);
    }
  });

test('deliverProcessedSourceReplicationStart classifies pre-send recoverable errors as retryable ' +
  'without ANSWER_UNKNOWN and post-send loss with ANSWER_UNKNOWN', async () => {
  const preSendCases = [
    ['resolved CONNECTION_CLOSED pre-send', async () => buildDeliveryEnvelope({
      acknowledged: false, errorCode: ROUTER_CONNECTION_CLOSED_ERROR_CODE,
      recoverableBeforeSend: true, error: 'socket closed before write',
    })],
    ['resolved NO_CONNECTION pre-send', async () => buildDeliveryEnvelope({
      acknowledged: false, errorCode: ROUTER_NO_CONNECTION_ERROR_CODE,
      recoverableBeforeSend: true, error: 'peer not connected',
    })],
    ['resolved OUTBOUND_QUEUE_BACKPRESSURE pre-send', async () => buildDeliveryEnvelope({
      acknowledged: false, errorCode: OUTBOUND_QUEUE_BACKPRESSURE_ERROR_CODE,
      recoverableBeforeSend: true, error: 'outbound queue full',
    })],
    ['resolved WEBSOCKET_CONNECT_TIMEOUT', async () => buildDeliveryEnvelope({
      acknowledged: false, errorCode: WEBSOCKET_CONNECT_TIMEOUT_ERROR_CODE,
      recoverableBeforeSend: true, error: 'connect timed out',
    })],
    ['thrown CONNECTION_CLOSED pre-send', async () => {
      throw Object.assign(new Error('socket closed pre-send'), {
        code: ROUTER_CONNECTION_CLOSED_ERROR_CODE, recoverableBeforeSend: true,
      });
    }],
    ['thrown NO_CONNECTION pre-send', async () => {
      throw Object.assign(new Error('peer offline'), {
        code: ROUTER_NO_CONNECTION_ERROR_CODE, recoverableBeforeSend: true,
      });
    }],
    ['thrown WEBSOCKET_CONNECT_TIMEOUT', async () => {
      throw Object.assign(new Error('dial timeout'), {
        code: WEBSOCKET_CONNECT_TIMEOUT_ERROR_CODE,
      });
    }],
  ];
  for (const [name, deliver] of preSendCases) {
    await assert.rejects(
      () => deliverProcessedSourceReplicationStart(
        {deliver}, 'node-b/service/p1', {type: 'START'}, 'fallback',
      ),
      (error) => {
        assert.equal(error.retryable, true, `${name}: must be retryable`);
        assert.equal(
          sourceReplicationStartAnswerMayBeLost(error),
          false,
          `${name}: must NOT set ANSWER_UNKNOWN`,
        );
        return true;
      },
    );
  }

  const postSendCases = [
    ['resolved CONNECTION_CLOSED after send', async () => buildDeliveryEnvelope({
      acknowledged: false, errorCode: ROUTER_CONNECTION_CLOSED_ERROR_CODE,
      recoverableBeforeSend: false, error: 'socket reset after ack',
    })],
    ['thrown MESSAGE_TIMEOUT', async () => {
      throw Object.assign(new Error('timed out awaiting handler response'), {
        code: ROUTER_MESSAGE_TIMEOUT_ERROR_CODE,
      });
    }],
  ];
  for (const [name, deliver] of postSendCases) {
    await assert.rejects(
      () => deliverProcessedSourceReplicationStart(
        {deliver}, 'node-b/service/p1', {type: 'START'}, 'fallback',
      ),
      (error) => {
        assert.equal(error.retryable, true, `${name}: must be retryable`);
        assert.equal(
          sourceReplicationStartAnswerMayBeLost(error),
          true,
          `${name}: must set ANSWER_UNKNOWN`,
        );
        return true;
      },
    );
  }
});

test('split: ANSWER_UNKNOWN with confirm=false cleanly defers and redrives without losing plan',
  async (t) => {
    const store = await openDescriptorRecordStore(tapContextOf(t), {
      partitions: [{partition_id: SOURCE}],
    });
    const clock = {now: 1000};
    let attempt = 0;
    const sender = createSplitSender({
      findPartitionService: () => ({address: 'node-a/service/users-p1', nodeId: 'node-a'}),
      messageRouter: {
        deliver: async () => {
          attempt += 1;
          if (attempt === 1) {
            throw Object.assign(new Error('response lost'), {
              code: ROUTER_MESSAGE_TIMEOUT_ERROR_CODE,
            });
          }
          return buildDeliveryEnvelope({acknowledged: true}, {success: true});
        },
      },
    });
    const workflow = createSplitWorkflowForStore(store, 'owner-split-unknown', clock, {
      startSplitReplicationOnSourcePartition: (partitionId, tableId, tableName, metadata) =>
        sender.startSplitReplicationOnSourcePartition(partitionId, tableId, tableName, metadata),
    });

    const first = await workflow.execute(SOURCE);
    assert.equal(first.success, false);
    assert.equal(first.state, PARTITION_TRANSITION_STATE.DEFERRED);
    const meta1 = store.metadata();
    assert.equal(meta1.targetPartitionIds.length, 2);

    clock.now = Date.parse(meta1.retry.nextAttemptAt) + 1000;
    const second = await workflow.execute(SOURCE);
    assert.equal(second.success, true);
    assert.deepEqual(second.targetPartitionIds, meta1.targetPartitionIds);
    assert.equal(
      store.tablesRow().partition_transition_state,
      PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING,
    );
  });

test('source START handler refusals mark transient reasons retryable and keep permanent ' +
  'refusals non-retryable', async () => {
  for (const reasonCode of [
    REPLICATION_FAILURE_REASON.PRIOR_CUSTODY_DEFERRED,
    REPLICATION_FAILURE_REASON.LEADERSHIP_LOST,
    REPLICATION_FAILURE_REASON.SERVICE_SHUTTING_DOWN,
    REPLICATION_FAILURE_REASON.CONFLICTING_REPLICATION_ACTIVE,
  ]) {
    const rejection = createReplicationRejection(WORKFLOW_FAMILY.SPLIT, reasonCode);
    assert.equal(rejection.success, false);
    assert.equal(rejection.retryable, true, `${reasonCode} should be retryable`);
    assert.equal(rejection.deferRetry, true, `${reasonCode} should set deferRetry`);
  }
  for (const reasonCode of [
    REPLICATION_FAILURE_REASON.CUSTODY_RESERVATION_REFUSED,
    REPLICATION_FAILURE_REASON.START_AUTHORIZATION_REFUSED,
    REPLICATION_FAILURE_REASON.PRIOR_CUSTODY_ABORTED,
    REPLICATION_FAILURE_REASON.STOPPED_WORKER_UNRESUMABLE,
  ]) {
    const rejection = createReplicationRejection(WORKFLOW_FAMILY.SPLIT, reasonCode);
    assert.equal(rejection.success, false);
    assert.notEqual(rejection.retryable, true, `${reasonCode} must stay non-retryable`);
  }

  const splitStartMethods = createPartitionServiceSourceReplicationStartMethods();
  const followerSplitResult = await splitStartMethods.handleStartSplitReplication.call({
    partitionId: SOURCE,
    tableId: TABLE_ID,
    tableName: 'users',
    role: RAFT_ROLE.FOLLOWER,
    logger: {info() {}},
    normalizeSplitTransitionMetadata: () => ({
      targetPartitionIds: ['l', 'r'],
      targetPartitionVersion: 2,
    }),
    resolveLeaderAddress: () => {
      throw new Error('no leader');
    },
  }, {transitionMetadata: {}});
  assert.equal(followerSplitResult.success, false);
  assert.equal(followerSplitResult.error, ERRORS.NO_LEADER_AVAILABLE_FOR_WRITE);
  assert.equal(followerSplitResult.retryable, true);
  assert.equal(followerSplitResult.deferRetry, true);

  const mergeMethods = createPartitionServiceMergeReplicationMethods();
  const followerMergeResult = await mergeMethods.forwardStartMergeReplicationToLeader.call({
    partitionId: FIXTURE_LEFT_PARTITION_ID,
    tableId: TABLE_ID,
    tableName: 'users',
    resolveLeaderAddress: () => {
      throw new Error('no leader');
    },
  }, {}, {});
  assert.equal(followerMergeResult.success, false);
  assert.equal(followerMergeResult.error, ERRORS.NO_LEADER_AVAILABLE_FOR_WRITE);
  assert.equal(followerMergeResult.retryable, true);
  assert.equal(followerMergeResult.deferRetry, true);

  await assert.rejects(
    () => deliverProcessedSourceReplicationStart(
      {deliver: async () => buildDeliveryEnvelope({acknowledged: true}, followerSplitResult)},
      'node-b/service/p1', {type: 'START'}, 'fallback',
    ),
    (error) => {
      assert.equal(error.retryable, true);
      assert.equal(error.deferRetry, true);
      assert.equal(sourceReplicationStartAnswerMayBeLost(error), false);
      return true;
    },
  );
});

test('missing messageRouter, missing queryExecutor, or shutdown fails closed as non-retryable ' +
  'in both split and merge', async (t) => {
  const failClosedCases = [
    ['split missing messageRouter', () => createSplitSender({
      findPartitionService: () => ({address: 'node-a/service/p1'}), messageRouter: null,
    }).startSplitReplicationOnSourcePartition(SOURCE, TABLE_ID, 'users', {}),
    SOURCE_REPLICATION_START_ERROR_CODE.DEPENDENCY_UNAVAILABLE],
    ['split missing queryExecutor', () => createSplitSender({
      findPartitionService: null,
    }).startSplitReplicationOnSourcePartition(SOURCE, TABLE_ID, 'users', {}),
    SOURCE_REPLICATION_START_ERROR_CODE.DEPENDENCY_UNAVAILABLE],
    ['split queryExecutor shutting down', () => createSplitSender({
      findPartitionService: () => null, isShuttingDownRequested: () => true,
    }).startSplitReplicationOnSourcePartition(SOURCE, TABLE_ID, 'users', {}),
    SOURCE_REPLICATION_START_ERROR_CODE.SHUTTING_DOWN],
    ['split engine shutting down', () => createSplitSender({
      findPartitionService: () => null, isShutdown: true,
    }).startSplitReplicationOnSourcePartition(SOURCE, TABLE_ID, 'users', {}),
    SOURCE_REPLICATION_START_ERROR_CODE.SHUTTING_DOWN],
    ['merge missing messageRouter', () => createMergeSender({
      findPartitionService: () => ({address: 'node-a/service/p1'}), messageRouter: null,
    }).startMergeReplicationOnSourcePartition(FIXTURE_LEFT_PARTITION_ID, TABLE_ID, 'users', {}),
    SOURCE_REPLICATION_START_ERROR_CODE.DEPENDENCY_UNAVAILABLE],
    ['merge missing queryExecutor', () => createMergeSender({
      findPartitionService: null,
    }).startMergeReplicationOnSourcePartition(FIXTURE_LEFT_PARTITION_ID, TABLE_ID, 'users', {}),
    SOURCE_REPLICATION_START_ERROR_CODE.DEPENDENCY_UNAVAILABLE],
    ['merge queryExecutor shutting down', () => createMergeSender({
      findPartitionService: () => null, isShuttingDownRequested: () => true,
    }).startMergeReplicationOnSourcePartition(FIXTURE_LEFT_PARTITION_ID, TABLE_ID, 'users', {}),
    SOURCE_REPLICATION_START_ERROR_CODE.SHUTTING_DOWN],
    ['merge engine shutting down', () => createMergeSender({
      findPartitionService: () => null, isShutdown: true,
    }).startMergeReplicationOnSourcePartition(FIXTURE_LEFT_PARTITION_ID, TABLE_ID, 'users', {}),
    SOURCE_REPLICATION_START_ERROR_CODE.SHUTTING_DOWN],
  ];
  for (const [name, run, expectedCode] of failClosedCases) {
    await assert.rejects(run, (error) => {
      assert.equal(error.code, expectedCode, `${name}: expected typed code`);
      assert.equal(error.retryable, false, `${name}: must NOT be retryable`);
      assert.equal(
        isRetryableManagedSplitExecutionFailure(error),
        false,
        `${name}: retry policy must reject fail-closed dependency/shutdown error`,
      );
      return true;
    });
  }

  const store = await openDescriptorRecordStore(tapContextOf(t), {
    partitions: [{partition_id: SOURCE}],
  });
  const brokenSender = createSplitSender({
    findPartitionService: () => ({address: 'node-a/service/users-p1'}),
    messageRouter: null,
  });
  const workflow = createSplitWorkflowForStore(store, 'owner-split-failclosed', {now: 1000}, {
    startSplitReplicationOnSourcePartition: (partitionId, tableId, tableName, metadata) =>
      brokenSender.startSplitReplicationOnSourcePartition(
        partitionId, tableId, tableName, metadata,
      ),
  });

  await assert.rejects(
    () => workflow.execute(SOURCE),
    (error) => error.code === SOURCE_REPLICATION_START_ERROR_CODE.DEPENDENCY_UNAVAILABLE,
  );
  assert.equal(store.tablesRow().partition_transition_state, PARTITION_TRANSITION_STATE.FAILED);
  assert.notEqual(store.metadata().failure.retryable, true);
  assert.equal(
    isRetryableManagedSplitTransition({
      state: PARTITION_TRANSITION_STATE.FAILED,
      metadata: store.metadata(),
    }),
    false,
    'non-retryable FAILED must remain non-retryable in transition classifier',
  );
});

test('persistExecutionFailure preserves retryable flag for retryable errors that bypass deferral ' +
  '(caller deadline exhaustion)', async (t) => {
  const store = await openDescriptorRecordStore(tapContextOf(t), {
    partitions: [{partition_id: SOURCE}],
  });
  const workflow = createSplitWorkflowForStore(store, 'owner-split-deadline', {now: 1000}, {
    startSplitReplicationOnSourcePartition: async () => {
      throw Object.assign(new Error('caller deadline exceeded'), {
        timeoutClassification: {
          classification: TIMEOUT_BUDGET_CLASSIFICATION.ABSOLUTE_DEADLINE_EXHAUSTED,
        },
      });
    },
  });

  await assert.rejects(
    () => workflow.execute(SOURCE, {timeoutBudget: {remainingMs: () => 5000}}),
    /caller deadline exceeded/,
  );
  assert.equal(store.tablesRow().partition_transition_state, PARTITION_TRANSITION_STATE.FAILED);
  assert.equal(store.metadata().failure.retryable, true);
  assert.equal(
    isRetryableManagedSplitTransition({
      state: PARTITION_TRANSITION_STATE.FAILED,
      metadata: store.metadata(),
    }),
    true,
  );
});

test('isMergeTransitionAbortedForService treats FAILED, DEFERRED, and BLOCKED as ended attempts',
  () => {
    const checkState = (state) => isMergeTransitionAbortedForService({
      tableId: TABLE_ID,
      tableName: 'users',
      systemTableCache: {get: () => ({partition_transition_state: state})},
    });
    assert.equal(checkState(PARTITION_TRANSITION_STATE.FAILED), true);
    assert.equal(checkState(PARTITION_TRANSITION_STATE.DEFERRED), true);
    assert.equal(checkState(PARTITION_TRANSITION_STATE.BLOCKED), true);
    assert.equal(checkState(PARTITION_TRANSITION_STATE.MERGE_BACKFILLING), false);
    assert.equal(checkState(PARTITION_TRANSITION_STATE.MERGE_CATCHUP), false);
    assert.equal(checkState(PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE), false);
  });
