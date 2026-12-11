import assert from 'node:assert/strict';
import {test} from 'node:test';

import {ERRORS} from '../../src/constants/errors.js';
import {TABLES} from '../../src/constants/index.js';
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
  SOURCE_START_OUTCOME,
  deliverProcessedSourceReplicationStart,
  sourceReplicationStartAnswerMayBeLost,
} from '../../src/partition/managed-source-replication-start-delivery.js';
import {CDC_ERROR_CODE} from '../../src/cdc/cdc-constants.js';
import {
  MANAGED_MERGE_LOG_MSG,
  MANAGED_SPLIT_LOG_MSG,
  PARTITION_TRANSITION_STATE,
  WORKFLOW_FAMILY,
} from '../../src/partition/partition-constants.js';
import {PARTITION_SERVICE_MESSAGE_TYPE} from '../../src/partition/partition-service-constants.js';
import {
  MERGE_ACK_STATUS,
  buildMergeSourceParticipantKey,
} from '../../src/partition/merge-ack-constants.js';
import {
  SPLIT_ACK_STATUS,
  SPLIT_PARTICIPANT_PREFIX,
} from '../../src/partition/split-ack-constants.js';
import {PARTICIPANT_ACK_FIELD} from '../../src/workflow/workflow-constants.js';
import {MERGE_TARGET_CLEANUP_PENDING} from '../../src/partition/managed-merge-target-cleanup.js';
import {
  RECORD_CHANGE_OUTCOME,
  RECORD_CHANGE_REFUSAL,
} from '../../src/partition/managed-workflow-record-store.js';
import {
  readDurableMirrorRetentionCustodyIn,
} from '../../src/partition/partition-mirror-effect-retention.js';
import {
  isRetryableManagedSplitExecutionFailure,
  isRetryableManagedSplitTransition,
  resolveManagedTransitionDeferral,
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
  ROUTER_HANDLER_FAILED_ERROR_CODE,
  ROUTER_MESSAGE_TIMEOUT_ERROR_CODE,
  ROUTER_NO_CONNECTION_ERROR_CODE,
  ROUTER_RESPONSE_FRAME_OVERSIZED_ERROR_CODE,
  WEBSOCKET_CONNECT_TIMEOUT_ERROR_CODE,
} from '../../src/transport/transport-error-codes.js';
import {
  TRANSPORT_DELIVERY_OUTCOME_REASON_CODE,
  buildDeliveryEnvelope,
} from '../../src/transport/transport-semantic-outcome.js';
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
import {admittedMirrorSource} from './source-mirror-reservation-fixture.js';
import {
  resumeFixtureParticipantAdmission,
} from '../test-helpers/participant-transaction-fixture.js';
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
  summarizePartitionRoutingSnapshot = (snapshot) => ({
    reasonCode: snapshot.reasonCode,
    serviceRowCount: snapshot.serviceRowCount,
    routableServiceCount: snapshot.routableServiceCount,
  }),
  isShuttingDownRequested = () => false,
} = {}) {
  if (findPartitionService === null) return null;
  return {
    findPartitionService,
    getPartitionRoutingSnapshot,
    summarizePartitionRoutingSnapshot,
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
  assert.equal(meta1.failure.classification, 'split_execution_deferred');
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

async function waitUntil(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return Boolean(predicate());
}

function syncStoreToSourceCache(source, store) {
  const sync = (notifyTables = false) => {
    if (!store.db?.open) return;
    const row = store.tablesRow();
    if (row) {
      source.systemTableCache.applySystemTableChange(TABLES.TABLES, 'UPDATE', {...row});
      if (notifyTables) {
        setImmediate(() => {
          if (store.db?.open && !source.isShutdown) {
            source.handleSystemTableCacheChange(TABLES.TABLES, 'UPDATE', {...row});
          }
        });
      }
    }
    for (const id of store.partitionIds()) {
      const part = store.partitionRow(id);
      if (part) {
        source.systemTableCache.applySystemTableChange(TABLES.PARTITIONS, 'UPDATE', {...part});
      }
    }
  };
  sync(false);
  store.observers.push((write) => {
    if (write.changes > 0) sync(/UPDATE\s+tables\b/iu.test(write.sql));
  });
}

function createRecordingWorkflowLogger() {
  const errors = [];
  return {
    errors,
    logger: {
      debug() {},
      info() {},
      warn() {},
      error(message, context) {
        errors.push({message, context});
      },
    },
  };
}

function applyMirroredRowMutation(rowsByTarget, partitionId, sql, params) {
  if (!rowsByTarget.has(partitionId)) {
    rowsByTarget.set(partitionId, new Map());
  }
  const tableRows = rowsByTarget.get(partitionId);
  if (/^\s*INSERT\s+OR\s+REPLACE\b/iu.test(sql)) {
    tableRows.set(params[0], params[1]);
  } else if (/^\s*DELETE\b/iu.test(sql)) {
    tableRows.delete(params[0]);
  }
}

test('B1 merge: source 0 acquires custody + backfills while source 1 is unroutable -> promotes to ' +
  'retryable FAILED, tears down dirty M1, and Attempt 2 mints clean M2 with zero ghost rows',
async (t) => {
  const store = openRecordStore({
    partitions: Object.values(createDefaultPartitionInfos()).map((row) => ({
      ...row, leader_node_id: 'n1',
    })),
  });
  const clock = {now: 1000};
  const {errors: errorLogs, logger} = createRecordingWorkflowLogger();
  const rowsByTarget = new Map();
  const sourceLeft = await admittedMirrorSource(tapContextOf(t), FIXTURE_LEFT_PARTITION_ID, [
    {name: 'id', type: 'TEXT', primaryKey: true},
    {name: 'v', type: 'INTEGER'},
  ]);
  await resumeFixtureParticipantAdmission(sourceLeft);
  await sourceLeft.executeQuery(
    'INSERT INTO users (id, v) VALUES (?, ?)', ['row-keep', 1], {entryId: 'seed-1'},
  );
  await sourceLeft.executeQuery(
    'INSERT INTO users (id, v) VALUES (?, ?)', ['row-deleted-mid-retry', 2], {entryId: 'seed-2'},
  );
  syncStoreToSourceCache(sourceLeft, store);

  let rightSourceRoutable = false;
  const mergeAdapter = createMergeSender({
    findPartitionService: (partitionId) => {
      if (partitionId === FIXTURE_RIGHT_PARTITION_ID && !rightSourceRoutable) return null;
      return {address: `n1/service/${partitionId}`, nodeId: 'n1'};
    },
    messageRouter: {
      deliver: async () => buildDeliveryEnvelope({acknowledged: true}, {success: true}),
    },
  });

  const workflow = createMergeWorkflowForStore(store, 'owner-merge-b1', clock, {
    nodeId: 'n1',
    logger,
    listPartitionServiceRows: (id) => [{partition_id: id, replica_id: `${id}-r1`, node_id: 'n1'}],
    readCommittedGroupMembers: async (id) => ({
      replicaIds: [`${id}-r1`], nodeIdsByReplicaId: {},
    }),
    deliverReplicaRemoval: async ({partitionId}) => {
      rowsByTarget.delete(partitionId);
      return {status: 'completed'};
    },
    startMergeReplicationOnSourcePartition: async (partitionId, tableId, tableName, metadata) => {
      if (partitionId === FIXTURE_LEFT_PARTITION_ID) {
        const res = await sourceLeft.handleStartMergeReplication({
          partitionId, tableId, tableName, transitionMetadata: metadata,
        });
        assert.equal(res.success, true, 'source 0 START must succeed');
        const targetId = metadata.targetPartitionIds[0];
        const backfilled = await waitUntil(() =>
          (rowsByTarget.get(targetId)?.size ?? 0) >= 1 &&
          store.metadata()?.mirrorCustodyGrants?.some((g) => g.acquired === true),
        );
        assert.equal(backfilled, true, 'source 0 acquired custody and began backfilling target');
        return;
      }
      await mergeAdapter.startMergeReplicationOnSourcePartition(
        partitionId, tableId, tableName, metadata,
      );
    },
  });

  sourceLeft.sqlQueryEngine = {
    managedMergeWorkflow: workflow,
    queryExecutor: {
      async executeOnPartition(partitionId, sql, params) {
        applyMirroredRowMutation(rowsByTarget, partitionId, sql, params);
        return {success: true};
      },
    },
  };

  const candidate = {
    leftPartitionId: FIXTURE_LEFT_PARTITION_ID,
    rightPartitionId: FIXTURE_RIGHT_PARTITION_ID,
  };
  const first = await workflow.execute(candidate);
  assert.equal(first.success, false);
  assert.equal(first.state, PARTITION_TRANSITION_STATE.FAILED);
  assert.equal(store.tablesRow().partition_transition_state, PARTITION_TRANSITION_STATE.FAILED);
  assert.equal(store.tablesRow().pending_partition_version, null,
    'promoted FAILED must withdraw pending_partition_version');
  const meta1 = store.metadata();
  const dirtyTarget1 = meta1.targetPartitionIds[0];
  assert.equal(meta1.failure.retryable, true);
  assert.equal(meta1.mirrorExecutionEnded, true);
  assert.deepEqual(meta1.mergeTargetCleanup.pendingTargets, [dirtyTarget1]);
  assert.equal(rowsByTarget.get(dirtyTarget1).has('row-deleted-mid-retry'), true,
    'dirty M1 actually received the soon-to-be-deleted row during Attempt 1');

  // Wait for source 0 to observe FAILED, release mirror custody, and exit cleanly.
  await sourceLeft.mergeReplicationRun;
  const custodyReleased = await waitUntil(() =>
    readDurableMirrorRetentionCustodyIn(sourceLeft.db) === null &&
    (store.metadata()?.mirrorCustodyGrants?.length ?? 0) === 0,
  );
  assert.equal(custodyReleased, true, 'source 0 released mirror custody cleanly on FAILED');
  assert.equal(
    errorLogs.some((entry) =>
      entry.message === MANAGED_MERGE_LOG_MSG.POST_CUTOVER_SOURCE_FAILURE_RECORDED),
    false,
    'source 0 abort on promoted FAILED must NOT log POST_CUTOVER_SOURCE_FAILURE_RECORDED',
  );

  // Delete the row on source 0 between Attempt 1 and Attempt 2.
  await sourceLeft.executeQuery(
    'DELETE FROM users WHERE id = ?', ['row-deleted-mid-retry'], {entryId: 'del-between'},
  );

  // Redrive is gated until dirty M1 teardown completes.
  const deferralBeforeTeardown = resolveManagedTransitionDeferral({
    state: store.tablesRow().partition_transition_state,
    metadata: store.metadata(),
  }, {nowMs: clock.now, tableId: TABLE_ID});
  assert.equal(deferralBeforeTeardown?.reason, MERGE_TARGET_CLEANUP_PENDING);

  await workflow.teardownAbortedMergeTarget(
    first.workflowId,
    workflow.resolveWorkflowState(first.workflowId),
  );
  assert.equal(store.partitionRow(dirtyTarget1), null, 'dirty M1 descriptor deleted');
  assert.deepEqual(store.metadata().mergeTargetCleanup.pendingTargets, []);
  assert.equal(
    isRetryableManagedSplitTransition({
      state: store.tablesRow().partition_transition_state,
      metadata: store.metadata(),
    }, clock.now),
    true,
    'promoted retryable FAILED keeps table retryable after cleanup',
  );

  // Attempt 2 mints a brand-new M2 and backfills ONLY surviving rows (zero ghost rows).
  rightSourceRoutable = true;
  clock.now = Date.parse(meta1.retry.nextAttemptAt) + 1000;
  const second = await workflow.execute(candidate);
  assert.equal(second.success, true);
  const freshTarget2 = second.targetPartitionId;
  assert.notEqual(freshTarget2, dirtyTarget1, 'Attempt 2 must mint fresh target ID M2 !== M1');

  const backfilledFresh = await waitUntil(() =>
    rowsByTarget.get(freshTarget2)?.has('row-keep') === true &&
    store.metadata()?.participants?.[buildMergeSourceParticipantKey(FIXTURE_LEFT_PARTITION_ID)]
      ?.status === MERGE_ACK_STATUS.CATCHUP_READY,
  );
  assert.equal(backfilledFresh, true, 'Attempt 2 backfilled surviving row into fresh M2');
  assert.equal(rowsByTarget.get(freshTarget2).get('row-keep'), 1);
  assert.equal(rowsByTarget.get(freshTarget2).has('row-deleted-mid-retry'), false,
    'deleted row from Attempt 1 must NEVER resurrect as a ghost row in M2');

  // Stop sourceLeft cleanly before teardown.
  await workflow.persistExecutionFailure(second.workflowId, new Error('test stop'));
  await sourceLeft.mergeReplicationRun;
});

test('B1 split: ANSWER_UNKNOWN race after grant.acquired promotes DEFERRED -> retryable FAILED ' +
  'with child cleanup, zero post-cutover error logs, and fresh children on Attempt 2',
async (t) => {
  const store = await openDescriptorRecordStore(tapContextOf(t), {
    partitions: [{partition_id: SOURCE}],
  });
  const clock = {now: 1000};
  const {errors: errorLogs, logger} = createRecordingWorkflowLogger();
  let planSeq = 0;
  let attemptSeq = 0;
  const workflow = createSplitWorkflowForStore(store, 'owner-split-b1', clock, {
    logger,
    listPartitionServiceRows: (id) => [{partition_id: id, replica_id: `${id}-r1`, node_id: 'n1'}],
    readCommittedGroupMembers: async (id) => ({
      replicaIds: [`${id}-r1`], nodeIdsByReplicaId: {},
    }),
    deliverReplicaRemoval: async () => ({status: 'completed'}),
    confirmSplitReplicationStart: async () => false,
    startSplitReplicationOnSourcePartition: async (partitionId, tableId, tableName, metadata) => {
      attemptSeq += 1;
      if (attemptSeq === 1) {
        // Source actually reserved + acquired custody before the response timed out!
        await workflow.reserveSourceMirrorCustody(
          WORKFLOW_FAMILY.SPLIT, partitionId, metadata, tableId, tableName,
        );
        const startAck = await workflow.acknowledgeSourceParticipant(metadata.workflowId, {
          [PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY]: SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION,
          [PARTICIPANT_ACK_FIELD.STATUS]: SPLIT_ACK_STATUS.SNAPSHOT_STARTED,
          [PARTICIPANT_ACK_FIELD.ATTEMPT]: metadata.workflowAttempt,
          [PARTICIPANT_ACK_FIELD.FENCE_TOKEN]: metadata.workflowFenceToken,
          [PARTICIPANT_ACK_FIELD.ACKNOWLEDGED_AT]: clock.now,
        }, {
          sourcePartitionId: partitionId,
          targetPartitionIds: metadata.targetPartitionIds,
          targetPartitionVersion: metadata.targetPartitionVersion,
        });
        assert.equal(startAck.result, 'accepted');
        await deliverProcessedSourceReplicationStart(
          {
            deliver: async () => {
              throw Object.assign(new Error('start answer lost after acquisition'), {
                code: ROUTER_MESSAGE_TIMEOUT_ERROR_CODE,
              });
            },
          },
          'node-a/service/users-p1', {type: 'START'}, 'start failed',
        );
      }
    },
  });
  workflow.buildManagedSplitPlan = async () => {
    planSeq += 1;
    return {
      medianKey: 'k50',
      leftPartition: {
        partitionId: `${TABLE_ID}_p_b1_${planSeq}_left`,
        keyRange: {start: null, end: 'k50'},
      },
      rightPartition: {
        partitionId: `${TABLE_ID}_p_b1_${planSeq}_right`,
        keyRange: {start: 'k50', end: null},
      },
    };
  };

  const first = await workflow.execute(SOURCE);
  assert.equal(first.success, false);
  assert.equal(first.state, PARTITION_TRANSITION_STATE.FAILED);
  assert.equal(store.tablesRow().partition_transition_state, PARTITION_TRANSITION_STATE.FAILED);
  assert.equal(store.tablesRow().pending_partition_version, null);
  const meta1 = store.metadata();
  const [left1, right1] = meta1.targetPartitionIds;
  assert.equal(meta1.failure.retryable, true);
  assert.equal(meta1.mirrorExecutionEnded, true);
  assert.deepEqual(meta1.splitDescriptorCleanup.pendingChildren, [left1, right1]);

  // Late BACKFILL_FAILED from source after promotion to FAILED must NOT log post-cutover ERROR.
  await workflow.acknowledgeSourceParticipant(first.workflowId, {
    [PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY]: SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION,
    [PARTICIPANT_ACK_FIELD.STATUS]: SPLIT_ACK_STATUS.BACKFILL_FAILED,
    [PARTICIPANT_ACK_FIELD.ATTEMPT]: meta1.workflowAttempt,
    [PARTICIPANT_ACK_FIELD.FENCE_TOKEN]: meta1.workflowFenceToken,
    [PARTICIPANT_ACK_FIELD.ACKNOWLEDGED_AT]: clock.now,
  });
  assert.equal(
    errorLogs.some((entry) =>
      entry.message === MANAGED_SPLIT_LOG_MSG.POST_CUTOVER_SOURCE_FAILURE_RECORDED),
    false,
    'late BACKFILL_FAILED on promoted FAILED split must NOT log POST_CUTOVER_SOURCE_FAILURE',
  );

  // Redrive blocked while mirror custody grant is owed.
  const custodyDeferral = resolveManagedTransitionDeferral({
    state: store.tablesRow().partition_transition_state,
    metadata: store.metadata(),
  }, {nowMs: clock.now, tableId: TABLE_ID});
  assert.equal(custodyDeferral?.reason, RECORD_CHANGE_REFUSAL.SOURCE_MIRROR_RELEASE_PENDING);

  // Release mirror custody grant via direct metadata discharge, then verify descriptor cleanup gate.
  const releasedMeta = {...store.metadata(), mirrorCustodyGrants: []};
  store.db.prepare(
    'UPDATE tables SET partition_transition_metadata = ?, ' +
    'partition_transition_generation = partition_transition_generation + 1 WHERE table_id = ?',
  ).run(JSON.stringify(releasedMeta), TABLE_ID);
  const cleanupDeferral = resolveManagedTransitionDeferral({
    state: store.tablesRow().partition_transition_state,
    metadata: store.metadata(),
  }, {nowMs: clock.now, tableId: TABLE_ID});
  assert.equal(cleanupDeferral?.reason, 'split-descriptor-cleanup-pending');

  // Complete aborted child cleanup and re-drive -> must mint fresh [L2, R2].
  await workflow.resumeAbortedSplitCleanup(
    first.workflowId,
    workflow.resolveWorkflowState(first.workflowId),
  );
  assert.deepEqual(store.metadata().splitDescriptorCleanup.pendingChildren, []);

  clock.now = Date.parse(meta1.retry.nextAttemptAt) + 1000;
  const second = await workflow.execute(SOURCE);
  assert.equal(second.success, true);
  const [left2, right2] = second.targetPartitionIds;
  assert.equal(planSeq, 2);
  assert.notEqual(left2, left1);
  assert.notEqual(right2, right1);
});

test('B1 logging: abortMergeOnSourceFailure and abortSplitOnSourceFailure ignore DEFERRED/BLOCKED ' +
  'without logging POST_CUTOVER_SOURCE_FAILURE_RECORDED, but still log on actual cutover states',
async (t) => {
  const mergeStore = openRecordStore({
    partitions: Object.values(createDefaultPartitionInfos()).map((row) => ({...row})),
  });
  const mergeLog = createRecordingWorkflowLogger();
  const mergeWf = createMergeWorkflowForStore(mergeStore, 'owner-merge-log', {now: 1000}, {
    logger: mergeLog.logger,
  });
  for (const status of [PARTITION_TRANSITION_STATE.DEFERRED, PARTITION_TRANSITION_STATE.BLOCKED]) {
    mergeWf.resolveWorkflowState = () => ({workflowId: 'wf-m', status, metadata: {}});
    const res = await mergeWf.abortMergeOnSourceFailure('wf-m', MERGE_ACK_STATUS.BACKFILL_FAILED);
    assert.equal(res, false);
  }
  assert.equal(mergeLog.errors.length, 0, 'DEFERRED/BLOCKED merge must not log post-cutover error');
  mergeWf.resolveWorkflowState = () => ({
    workflowId: 'wf-m', status: PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE, metadata: {},
  });
  await mergeWf.abortMergeOnSourceFailure('wf-m', MERGE_ACK_STATUS.BACKFILL_FAILED);
  assert.equal(
    mergeLog.errors.some((e) =>
      e.message === MANAGED_MERGE_LOG_MSG.POST_CUTOVER_SOURCE_FAILURE_RECORDED),
    true,
    'actual MERGE_CUTOVER_ACTIVE must still log POST_CUTOVER_SOURCE_FAILURE_RECORDED',
  );

  const splitStore = await openDescriptorRecordStore(tapContextOf(t), {
    partitions: [{partition_id: SOURCE}],
  });
  const splitLog = createRecordingWorkflowLogger();
  const splitWf = createSplitWorkflowForStore(splitStore, 'owner-split-log', {now: 1000}, {
    logger: splitLog.logger,
  });
  const auth = {
    workflowId: 'wf-s', workflowAttempt: 1, fenceToken: 1,
    participantKey: SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION,
    status: SPLIT_ACK_STATUS.BACKFILL_FAILED,
  };
  for (const status of [PARTITION_TRANSITION_STATE.DEFERRED, PARTITION_TRANSITION_STATE.BLOCKED]) {
    splitWf.resolveWorkflowState = () => ({
      workflowId: 'wf-s', status, metadata: {splitSourceFailure: auth},
    });
    const res = await splitWf.abortSplitOnSourceFailure('wf-s', auth);
    assert.equal(res, false);
  }
  assert.equal(splitLog.errors.length, 0, 'DEFERRED/BLOCKED split must not log post-cutover error');
  splitWf.resolveWorkflowState = () => ({
    workflowId: 'wf-s',
    status: PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
    metadata: {splitSourceFailure: auth},
  });
  await splitWf.abortSplitOnSourceFailure('wf-s', auth);
  assert.equal(
    splitLog.errors.some((e) =>
      e.message === MANAGED_SPLIT_LOG_MSG.POST_CUTOVER_SOURCE_FAILURE_RECORDED),
    true,
    'actual SPLIT_CUTOVER_ACTIVE must still log POST_CUTOVER_SOURCE_FAILURE_RECORDED',
  );
});

test('B2: throwing getPartitionRoutingSnapshot or summarizePartitionRoutingSnapshot still surfaces ' +
  'retryable ROUTING_METADATA_UNAVAILABLE with explicit routingSnapshotError', async () => {
  const snapshotThrowsSplit = createSplitSender({
    findPartitionService: () => null,
    getPartitionRoutingSnapshot: () => {
      throw new Error('routing index uninitialized');
    },
  });
  await assert.rejects(
    () => snapshotThrowsSplit.startSplitReplicationOnSourcePartition(SOURCE, TABLE_ID, 'users', {}),
    (error) => {
      assert.equal(error.code, QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE);
      assert.equal(error.reasonCode, QUERY_ROUTING_DIAGNOSTIC_REASON.NO_ACTIVE_ADDRESSED_SERVICES);
      assert.equal(error.retryable, true);
      assert.equal(error.deferRetry, true);
      assert.equal(error.routingSnapshotError, 'routing index uninitialized');
      return true;
    },
  );

  const summaryThrowsMerge = createMergeSender({
    findPartitionService: () => null,
    summarizePartitionRoutingSnapshot: () => {
      throw new Error('summary formatter failed');
    },
  });
  await assert.rejects(
    () => summaryThrowsMerge.startMergeReplicationOnSourcePartition(
      FIXTURE_LEFT_PARTITION_ID, TABLE_ID, 'users', {},
    ),
    (error) => {
      assert.equal(error.code, QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE);
      assert.equal(
        error.reasonCode,
        QUERY_ROUTING_DIAGNOSTIC_REASON.ALL_SERVICES_FILTERED_BY_READINESS,
      );
      assert.equal(error.retryable, true);
      assert.equal(error.deferRetry, true);
      assert.equal(error.routingSnapshotError, 'summary formatter failed');
      return true;
    },
  );
});

test('N1: explicit retryable:false is honored even with substring "closed", and deterministic ' +
  'router/handler failures set retryable:false', async () => {
  const closedDbErr = Object.assign(new Error('SQLite database is closed'), {retryable: false});
  assert.equal(
    isRetryableManagedSplitExecutionFailure(closedDbErr),
    false,
    'explicit retryable:false must override substring matches like "closed"',
  );

  const nonRetryableDeliveries = [
    ['resolved ROUTER_HANDLER_FAILED', async () => buildDeliveryEnvelope({
      acknowledged: false, errorCode: ROUTER_HANDLER_FAILED_ERROR_CODE,
      error: 'SQLite database is closed',
    })],
    ['resolved ROUTER_RESPONSE_FRAME_OVERSIZED', async () => buildDeliveryEnvelope({
      acknowledged: false, errorCode: ROUTER_RESPONSE_FRAME_OVERSIZED_ERROR_CODE,
      error: 'response frame too large',
    })],
    ['thrown ROUTER_HANDLER_FAILED with "closed"', async () => {
      throw Object.assign(new Error('SQLite database is closed'), {
        code: ROUTER_HANDLER_FAILED_ERROR_CODE,
      });
    }],
    ['thrown ROUTER_RESPONSE_FRAME_OVERSIZED', async () => {
      throw Object.assign(new Error('response frame too large'), {
        code: ROUTER_RESPONSE_FRAME_OVERSIZED_ERROR_CODE,
      });
    }],
  ];
  for (const [name, deliver] of nonRetryableDeliveries) {
    await assert.rejects(
      () => deliverProcessedSourceReplicationStart(
        {deliver}, 'node-b/service/p1', {type: 'START'}, 'start failed',
      ),
      (error) => {
        assert.equal(error.retryable, false, `${name}: must explicitly set retryable=false`);
        assert.equal(sourceReplicationStartAnswerMayBeLost(error), false);
        assert.equal(
          isRetryableManagedSplitExecutionFailure(error),
          false,
          `${name}: must remain non-retryable in split/merge retry policy`,
        );
        return true;
      },
    );
  }
});

test('N2: deliveryAnswerMayBeLost handles reasonCode CONNECTION_CLOSED symmetrically while ' +
  'respecting recoverableBeforeSend', async () => {
  await assert.rejects(
    () => deliverProcessedSourceReplicationStart(
      {
        deliver: async () => {
          throw Object.assign(new Error('peer reset after send'), {
            deliveryOutcome: {
              reasonCode: TRANSPORT_DELIVERY_OUTCOME_REASON_CODE.CONNECTION_CLOSED,
              recoverableBeforeSend: false,
            },
          });
        },
      },
      'node-b/service/p1', {type: 'START'}, 'start failed',
    ),
    (error) => {
      assert.equal(error.retryable, true);
      assert.equal(sourceReplicationStartAnswerMayBeLost(error), true);
      return true;
    },
  );
  await assert.rejects(
    () => deliverProcessedSourceReplicationStart(
      {
        deliver: async () => {
          throw Object.assign(new Error('peer reset before send'), {
            deliveryOutcome: {
              reasonCode: TRANSPORT_DELIVERY_OUTCOME_REASON_CODE.CONNECTION_CLOSED,
              recoverableBeforeSend: true,
            },
          });
        },
      },
      'node-b/service/p1', {type: 'START'}, 'start failed',
    ),
    (error) => {
      assert.equal(error.retryable, true);
      assert.equal(sourceReplicationStartAnswerMayBeLost(error), false);
      return true;
    },
  );
});

test('Track 1 START UNCONFIRMED: reserveSourceMirrorCustody and ' +
  'acknowledgeCommittedStart return typed retryable rejections (ANSWER_UNKNOWN ' +
  'only after custodyAcquired) while SHUT_DOWN still rethrows', async (t) => {
  const columns = [{name: 'id', type: 'TEXT', primaryKey: true}];
  const source = await admittedMirrorSource(tapContextOf(t), SOURCE, columns);
  const unconfirmedErr = (cause) => Object.assign(
    new Error('Participant acknowledgement did not land (unconfirmed)',
      cause ? {cause} : undefined),
    {recordChangeOutcome: RECORD_CHANGE_OUTCOME.UNCONFIRMED, superseded: false},
  );
  const splitMeta = {
    workflowId: 'wf-start-unconfirmed-split', workflowAttempt: 1, workflowFenceToken: 1,
    primaryKeyColumn: 'id', sourcePartitionId: SOURCE, splitKey: 'm',
    targetPartitionIds: ['users-p-left', 'users-p-right'], targetPartitionVersion: 2,
  };
  const mergeMeta = {
    workflowId: 'wf-start-unconfirmed-merge', workflowAttempt: 1, workflowFenceToken: 1,
    primaryKeyColumn: 'id', sourcePartitionIds: [SOURCE, 'users-p2'],
    targetPartitionIds: ['users-p-merged'], targetPartitionVersion: 2,
  };

  // (1) Pre-custody reserveSourceMirrorCustody UNCONFIRMED -> retryable, NO ANSWER_UNKNOWN.
  source.sqlQueryEngine = {
    managedSplitWorkflow: {
      reserveSourceMirrorCustody: async () => {
        throw unconfirmedErr();
      },
    },
    managedMergeWorkflow: {
      reserveSourceMirrorCustody: async () => {
        throw unconfirmedErr();
      },
    },
  };
  const splitPreCustody = await source.handleStartSplitReplication({
    partitionId: SOURCE, tableId: TABLE_ID, tableName: 'users',
    transitionMetadata: splitMeta,
  });
  assert.equal(splitPreCustody.success, false);
  assert.equal(splitPreCustody.retryable, true);
  assert.equal(splitPreCustody.deferRetry, true);
  assert.equal(splitPreCustody.recordChangeOutcome, RECORD_CHANGE_OUTCOME.UNCONFIRMED);
  assert.equal(splitPreCustody.sourceStartOutcome, undefined,
    'pre-custody UNCONFIRMED must NOT set ANSWER_UNKNOWN');
  assert.equal(source.splitReplication, null, 'provisional split handle discarded');

  const mergePreCustody = await source.handleStartMergeReplication({
    partitionId: SOURCE, tableId: TABLE_ID, tableName: 'users',
    transitionMetadata: mergeMeta,
  });
  assert.equal(mergePreCustody.success, false);
  assert.equal(mergePreCustody.retryable, true);
  assert.equal(mergePreCustody.recordChangeOutcome, RECORD_CHANGE_OUTCOME.UNCONFIRMED);
  assert.equal(mergePreCustody.sourceStartOutcome, undefined,
    'merge pre-custody UNCONFIRMED must NOT set ANSWER_UNKNOWN');
  assert.equal(source.mergeReplication, null, 'provisional merge handle discarded');

  // Verify buildStartRefusalError propagates recordChangeOutcome through delivery.
  await assert.rejects(
    () => deliverProcessedSourceReplicationStart(
      {deliver: async () => buildDeliveryEnvelope({acknowledged: true}, splitPreCustody)},
      'node-a/service/users-p1', {type: 'START'}, 'start failed',
    ),
    (error) => {
      assert.equal(error.retryable, true);
      assert.equal(error.recordChangeOutcome, RECORD_CHANGE_OUTCOME.UNCONFIRMED);
      assert.equal(sourceReplicationStartAnswerMayBeLost(error), false);
      assert.equal(isRetryableManagedSplitExecutionFailure(error), true);
      return true;
    },
  );

  // (2) Post-custody acknowledgeCommittedStart UNCONFIRMED -> retryable WITH ANSWER_UNKNOWN.
  source.sqlQueryEngine = {
    managedSplitWorkflow: {
      reserveSourceMirrorCustody: async () => true,
      acknowledgeSourceParticipant: async () => {
        throw unconfirmedErr();
      },
      confirmSplitReplicationStart: async () => {
        throw unconfirmedErr();
      },
    },
    managedMergeWorkflow: {
      reserveSourceMirrorCustody: async () => true,
      acknowledgeMergeSourceParticipant: async () => {
        throw unconfirmedErr();
      },
      confirmMergeReplicationStart: async () => {
        throw unconfirmedErr();
      },
    },
  };
  const splitPostCustody = await source.handleStartSplitReplication({
    partitionId: SOURCE, tableId: TABLE_ID, tableName: 'users',
    transitionMetadata: splitMeta,
  });
  assert.equal(splitPostCustody.success, false);
  assert.equal(splitPostCustody.retryable, true);
  assert.equal(splitPostCustody.deferRetry, true);
  assert.equal(splitPostCustody.recordChangeOutcome, RECORD_CHANGE_OUTCOME.UNCONFIRMED);
  assert.equal(splitPostCustody.sourceStartOutcome, SOURCE_START_OUTCOME.ANSWER_UNKNOWN,
    'post-custody UNCONFIRMED must set ANSWER_UNKNOWN');

  await assert.rejects(
    () => deliverProcessedSourceReplicationStart(
      {deliver: async () => buildDeliveryEnvelope({acknowledged: true}, splitPostCustody)},
      'node-a/service/users-p1', {type: 'START'}, 'start failed',
    ),
    (error) => {
      assert.equal(error.retryable, true);
      assert.equal(error.recordChangeOutcome, RECORD_CHANGE_OUTCOME.UNCONFIRMED);
      assert.equal(sourceReplicationStartAnswerMayBeLost(error), true);
      return true;
    },
  );

  const mergeSource = await admittedMirrorSource(tapContextOf(t), SOURCE, columns);
  mergeSource.sqlQueryEngine = source.sqlQueryEngine;
  const mergePostCustody = await mergeSource.handleStartMergeReplication({
    partitionId: SOURCE, tableId: TABLE_ID, tableName: 'users',
    transitionMetadata: mergeMeta,
  });
  assert.equal(mergePostCustody.success, false);
  assert.equal(mergePostCustody.retryable, true);
  assert.equal(mergePostCustody.recordChangeOutcome, RECORD_CHANGE_OUTCOME.UNCONFIRMED);
  assert.equal(mergePostCustody.sourceStartOutcome, SOURCE_START_OUTCOME.ANSWER_UNKNOWN,
    'merge post-custody UNCONFIRMED must set ANSWER_UNKNOWN');

  // (3) Non-retryable UNCONFIRMED (SHUT_DOWN or cause.retryable=false) must rethrow.
  const nonRetryableCauses = [
    ['SHUT_DOWN', {success: false, errorCode: CDC_ERROR_CODE.SHUT_DOWN}],
    ['cause.retryable=false', Object.assign(new Error('non-retryable fatal'), {retryable: false})],
  ];
  for (const [label, cause] of nonRetryableCauses) {
    const failSource = await admittedMirrorSource(tapContextOf(t), SOURCE, columns);
    const throwUnconfirmed = async () => {
      throw unconfirmedErr(cause);
    };
    failSource.sqlQueryEngine = {
      managedSplitWorkflow: {reserveSourceMirrorCustody: throwUnconfirmed},
      managedMergeWorkflow: {reserveSourceMirrorCustody: throwUnconfirmed},
    };
    await assert.rejects(
      () => failSource.handleStartSplitReplication({
        partitionId: SOURCE, tableId: TABLE_ID, tableName: 'users',
        transitionMetadata: splitMeta,
      }),
      /did not land/u,
      `split ${label} UNCONFIRMED must rethrow instead of returning retryable`,
    );
    await assert.rejects(
      () => failSource.handleStartMergeReplication({
        partitionId: SOURCE, tableId: TABLE_ID, tableName: 'users',
        transitionMetadata: mergeMeta,
      }),
      /did not land/u,
      `merge ${label} UNCONFIRMED must rethrow instead of returning retryable`,
    );
  }
});
