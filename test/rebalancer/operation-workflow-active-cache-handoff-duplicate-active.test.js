import {test} from '../../src/test-helpers/tap.js';
import {
  CDC_OPERATION,
  WORKFLOW_STEP,
} from '../../src/constants/index.js';
import {SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {
  applyCDCIntegrationServiceCacheVisibilityWait,
} from '../../src/cdc/cdc-integration-service-cache-visibility-wait.js';
import {
  EXECUTOR_OUTCOME_FIELD,
  EXECUTOR_OUTCOME_TYPE,
} from '../../src/rebalancer/executor-outcome-constants.js';
import {buildExecutorOutcome} from
  '../../src/rebalancer/executor-outcome-emitter.js';
import {REBALANCE_COORDINATOR_EVENT} from
  '../../src/rebalancer/rebalancer-constants.js';
import {REPLICA_OPERATION_UPDATE_DISPOSITION} from
  '../../src/rebalancer/replica-operation-update-disposition.js';
import {buildOperationTransitionOutcome} from
  '../../src/rebalancer/operation-workflow-transition-outcome.js';
import {buildOperationUpdateOutcome} from
  '../../src/rebalancer/replica-operation-update-outcome.js';
import {
  createOperation,
  OperationType,
  ReplicaStatus,
} from '../../src/rebalancer/replica-status.js';
import {UNIFIED_SERVICE_TYPE} from
  '../../src/constants/unified-service-lifecycle.js';
import {VirtualTimeSource} from '../../src/time/time-source.js';
import {buildTerminalOperationFixtureOutcome} from
  './operation-outcome-fixture.js';
import {createTestCoordinator} from './test-helpers.js';

const TEST_NODE_ID = 'active-cache-handoff-owner';
const TEST_OPERATION_ID = 'active-cache-handoff-duplicate-active-op';
const TEST_PARTITION_ID = 'sql_write_operations-p1';
const TEST_REPLICA_ID = 'sql_write_operations-p1-r4';
const STUDY_START_MS = 1_000_000;
const STUDY_FIRST_RETRY_DELAY_MS = 250;
const STUDY_SECOND_RETRY_DELAY_MS = 500;
const MAX_SETTLE_TURNS = 100;
const CREATE_ADMISSION_ATTEMPT_TOKEN_VALUE = 'T';

class ActiveCacheRefreshHost {}
applyCDCIntegrationServiceCacheVisibilityWait(ActiveCacheRefreshHost);

function buildSyncingAddOperation() {
  const operation = createOperation({
    operationId: TEST_OPERATION_ID,
    type: OperationType.ADD,
    partitionId: TEST_PARTITION_ID,
    replicaId: TEST_REPLICA_ID,
    sourceNodeId: TEST_NODE_ID,
    targetNodeId: TEST_NODE_ID,
  });
  operation.entityType = UNIFIED_SERVICE_TYPE.PARTITION;
  operation.entityId = TEST_PARTITION_ID;
  operation.status = ReplicaStatus.SYNCING;
  operation.workflowStep = WORKFLOW_STEP.SYNCING;
  operation.createAdmissionAttemptToken = CREATE_ADMISSION_ATTEMPT_TOKEN_VALUE;
  operation.stepsHistory.push({
    step: WORKFLOW_STEP.SYNCING,
    timestamp: operation.updatedAt,
    previousStep: WORKFLOW_STEP.PENDING,
  });
  return operation;
}

function buildAuthoritativeServiceRow() {
  return {
    service_id: TEST_REPLICA_ID,
    service_type: UNIFIED_SERVICE_TYPE.PARTITION,
    partition_id: TEST_PARTITION_ID,
    replica_id: TEST_REPLICA_ID,
    node_id: TEST_NODE_ID,
    address: `${TEST_NODE_ID}/partition/${TEST_REPLICA_ID}`,
    status: ReplicaStatus.ACTIVE,
    raft_role: 'follower',
    state_entered_at: 9,
    created_at: 3,
    updated_at: 9,
  };
}

function buildProductionCacheRefreshHost({
  cache,
  authoritativeRow,
  dropRepair = false,
}) {
  const host = new ActiveCacheRefreshHost();
  host.logger = {
    info: () => {},
    warn: () => {},
    debug: () => {},
    error: () => {},
  };
  host.systemTableCache = cache;
  host.cacheMutationTarget = dropRepair ? {
    applySystemTableChange() {
      return true;
    },
  } : cache;
  host.getPrimaryKeyField = () => 'service_id';
  host.executeAuthoritativeSystemTableRead =
    async () => ({success: true, rows: [authoritativeRow]});
  host.insertSystemTableRow = async () => ({success: true});
  host.updateSystemTableRow = async () => ({success: true});
  return host;
}

function createTrackedClock() {
  const clock = new VirtualTimeSource({startMs: STUDY_START_MS});
  const activeTimers = new Map();
  const scheduledDelays = [];
  const clearedHandles = [];
  let maxConcurrentTimers = 0;

  return {
    activeTimers,
    scheduledDelays,
    clearedHandles,
    get maxConcurrentTimers() {
      return maxConcurrentTimers;
    },
    now() {
      return clock.now();
    },
    advance(ms) {
      clock.advance(ms);
    },
    setTimeoutFn(callback, delayMs) {
      const handle = clock.setTimeout(() => {
        activeTimers.delete(handle);
        return callback();
      }, delayMs);
      activeTimers.set(handle, {delayMs, dueAtMs: clock.now() + delayMs});
      scheduledDelays.push(delayMs);
      if (activeTimers.size > maxConcurrentTimers) {
        maxConcurrentTimers = activeTimers.size;
      }
      return handle;
    },
    clearTimeoutFn(handle) {
      if (activeTimers.delete(handle)) {
        clearedHandles.push(handle);
      }
      clock.clearTimeout(handle);
    },
  };
}

function buildTokenlessActiveOutcome() {
  return buildExecutorOutcome(
    EXECUTOR_OUTCOME_TYPE.REPLICA_CREATE_ACTIVE,
    TEST_OPERATION_ID,
    WORKFLOW_STEP.ACTIVE,
    {
      replicaId: TEST_REPLICA_ID,
      partitionId: TEST_PARTITION_ID,
    },
  );
}

function buildFailedOutcome() {
  return buildExecutorOutcome(
    EXECUTOR_OUTCOME_TYPE.REPLICA_CREATE_FAILED,
    TEST_OPERATION_ID,
    WORKFLOW_STEP.FAILED,
    {
      replicaId: TEST_REPLICA_ID,
      partitionId: TEST_PARTITION_ID,
      errorMessage: 'definitive ACTIVE persistence failure',
    },
  );
}

function createDeferred() {
  let resolvePromise;
  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
  });
  return {promise, resolve: resolvePromise};
}

async function waitForRedriveSettled(owner) {
  for (let turn = 0; turn < MAX_SETTLE_TURNS; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    if (owner.executorOutcomeRedriveInFlightByOperationId.size === 0) {
      return;
    }
  }
  throw new Error('executor-outcome redrive did not settle');
}

function assertRetryStateClean(t, coordinator, trackedClock) {
  const owner = coordinator.workflowOwner;
  t.equal(trackedClock.activeTimers.size, 0, 'no active scheduled retry timer remains');
  t.equal(
    owner.executorOutcomeRetryTimerByOperationId.size,
    0,
    'executor-outcome retry timer map is empty',
  );
  t.equal(
    owner.executorOutcomeRetryPayloadByOperationId.size,
    0,
    'executor-outcome retry payload map is empty',
  );
  t.equal(
    owner.executorOutcomeRetryDelayMsByOperationId.size,
    0,
    'executor-outcome retry delay backoff map is empty',
  );
  t.equal(
    owner.executorOutcomeRedriveInFlightByOperationId.size,
    0,
    'executor-outcome redrive in-flight set is empty',
  );
  t.equal(
    owner.executorOutcomeRedrivePendingWakeByOperationId.size,
    0,
    'executor-outcome redrive pending-wake set is empty',
  );
  t.equal(
    owner.observedProgressRetryTimerByOperationId.size,
    0,
    'observed-progress retry timer map is empty',
  );
  t.equal(
    owner.transitionRetryTimerByOperationId.size,
    0,
    'transition retry timer map is empty',
  );
  t.equal(
    coordinator.operationWorkflowCoordinator.inFlightExecutionsByOwnerKey.size,
    0,
    'workflow lane has no lingering in-flight execution',
  );
}

function createActiveHandoffHarness(options = {}) {
  const {dropRepair = true, completeOperation} = options;
  const cache = new SystemTableCache();
  const authoritativeRow = buildAuthoritativeServiceRow();
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICES,
    CDC_OPERATION.UPSERT,
    {...authoritativeRow, status: ReplicaStatus.SYNCING},
  );
  const cacheRefreshHost = buildProductionCacheRefreshHost({
    cache,
    authoritativeRow,
    dropRepair,
  });
  const trackedClock = createTrackedClock();
  const coordinator = createTestCoordinator({
    nodeId: TEST_NODE_ID,
    enableTimeouts: false,
    systemTableCache: cache,
    cdcIntegrationService: cacheRefreshHost,
    setTimeoutFn: trackedClock.setTimeoutFn,
    clearTimeoutFn: trackedClock.clearTimeoutFn,
  });
  const operation = buildSyncingAddOperation();
  const reconciles = [];
  const refreshResults = [];
  const completions = [];
  const routedEvents = [];

  coordinator.on(REBALANCE_COORDINATOR_EVENT.OUTCOME_ROUTED, (event) => {
    routedEvents.push(event);
  });
  coordinator.repository.getOperationByIdVisibilityObservation =
    async () => ({
      state: 'present',
      operation,
      deferredOutcome: null,
      retryAfterMs: null,
    });

  const baseRefresh = coordinator.repository.refreshAuthoritativeReplicaCacheRow
    .bind(coordinator.repository);
  coordinator.repository.refreshAuthoritativeReplicaCacheRow = async (
    replicaId,
    targetNodeId,
  ) => {
    const aligned = await baseRefresh(replicaId, targetNodeId);
    refreshResults.push({replicaId, targetNodeId, aligned});
    return aligned;
  };

  const baseReconcile = coordinator.workflowOwner.reconcileExecutorOutcome
    .bind(coordinator.workflowOwner);
  coordinator.workflowOwner.reconcileExecutorOutcome = async (payload) => {
    reconciles.push(payload);
    return baseReconcile(payload);
  };

  coordinator.workflowOwner.completeOperation = completeOperation ||
    (async (completedOperation) => {
      completions.push({
        operationId: completedOperation.operationId,
        afterRefreshCount: refreshResults.length,
      });
      return buildTerminalOperationFixtureOutcome(completedOperation);
    });

  return {
    cache,
    cacheRefreshHost,
    completions,
    coordinator,
    operation,
    reconciles,
    refreshResults,
    routedEvents,
    trackedClock,
  };
}

test(
  'duplicate tokenless ACTIVE while armed retains one timer across 250 and ' +
    '500 ms delays and completes once after refresh false, false, true',
  async (t) => {
    const harness = createActiveHandoffHarness({dropRepair: true});
    const {
      cache,
      cacheRefreshHost,
      completions,
      coordinator,
      reconciles,
      refreshResults,
      routedEvents,
      trackedClock,
    } = harness;
    const owner = coordinator.workflowOwner;

    try {
      const firstActive = buildTokenlessActiveOutcome();
      const secondActive = buildTokenlessActiveOutcome();
      t.equal(
        Object.hasOwn(
          firstActive,
          EXECUTOR_OUTCOME_FIELD.CREATE_ADMISSION_ATTEMPT_TOKEN,
        ),
        false,
        'first ordinary ACTIVE carries no admission attempt token',
      );
      t.equal(
        Object.hasOwn(
          secondActive,
          EXECUTOR_OUTCOME_FIELD.CREATE_ADMISSION_ATTEMPT_TOKEN,
        ),
        false,
        'second ordinary ACTIVE carries no admission attempt token',
      );

      owner.handleExecutorOutcome(firstActive);
      await waitForRedriveSettled(owner);

      t.equal(reconciles.length, 1, 'initial delivery reconciles once');
      t.same(
        refreshResults.map((entry) => entry.aligned),
        [false],
        'first authoritative refresh returns false while repair is dropped',
      );
      t.same(completions, [], 'no completion on first false refresh');
      t.equal(
        routedEvents.length,
        1,
        'a routed notice fires on deferral without completing the ADD',
      );
      t.equal(trackedClock.activeTimers.size, 1, 'one timer is armed');
      t.same(
        trackedClock.scheduledDelays,
        [STUDY_FIRST_RETRY_DELAY_MS],
        'first retry delay is 250 ms',
      );

      const retainedBeforeDuplicate =
        owner.executorOutcomeRetryPayloadByOperationId.get(TEST_OPERATION_ID);
      const armedTimerHandles = [...trackedClock.activeTimers.keys()];

      owner.handleExecutorOutcome(secondActive);
      await waitForRedriveSettled(owner);

      const retainedAfterDuplicate =
        owner.executorOutcomeRetryPayloadByOperationId.get(TEST_OPERATION_ID);
      t.not(
        retainedAfterDuplicate,
        retainedBeforeDuplicate,
        'equal-rank duplicate ACTIVE replaces the retained payload reference',
      );
      t.same(
        retainedAfterDuplicate,
        secondActive,
        'retained payload matches the newer tokenless ACTIVE notice',
      );
      t.same(
        [...trackedClock.activeTimers.keys()],
        armedTimerHandles,
        'duplicate tokenless ACTIVE while armed keeps the existing timer handle',
      );
      t.equal(
        trackedClock.activeTimers.size,
        1,
        'duplicate tokenless ACTIVE never leaks a second parallel timer',
      );
      t.same(
        trackedClock.scheduledDelays,
        [STUDY_FIRST_RETRY_DELAY_MS],
        'no extra timer is scheduled while already armed',
      );
      t.equal(
        reconciles.length,
        1,
        'duplicate tokenless ACTIVE while armed triggers no immediate reconcile',
      );
      t.same(
        completions,
        [],
        'duplicate tokenless ACTIVE cannot settle early',
      );

      trackedClock.advance(STUDY_FIRST_RETRY_DELAY_MS - 1);
      await waitForRedriveSettled(owner);
      t.equal(
        reconciles.length,
        1,
        'timer does not fire before the configured 250 ms delay elapses',
      );

      trackedClock.advance(1);
      await waitForRedriveSettled(owner);

      t.equal(
        reconciles.length,
        2,
        'registered 250 ms timer callback triggers the second reconciliation',
      );
      t.same(
        refreshResults.map((entry) => entry.aligned),
        [false, false],
        'second authoritative refresh still returns false before repair',
      );
      t.same(completions, [], 'no early settlement on second false refresh');
      t.equal(
        routedEvents.length,
        2,
        'second deferred reconcile emits a routed notice without completing',
      );
      t.equal(
        trackedClock.activeTimers.size,
        1,
        'strictly one timer remains armed after exponential backoff',
      );
      t.same(
        trackedClock.scheduledDelays,
        [STUDY_FIRST_RETRY_DELAY_MS, STUDY_SECOND_RETRY_DELAY_MS],
        'backoff schedules 250 ms then 500 ms delays',
      );

      cacheRefreshHost.cacheMutationTarget = cache;

      trackedClock.advance(STUDY_SECOND_RETRY_DELAY_MS - 1);
      await waitForRedriveSettled(owner);
      t.equal(
        reconciles.length,
        2,
        'second timer does not fire before the full 500 ms backoff elapses',
      );

      trackedClock.advance(1);
      await waitForRedriveSettled(owner);

      t.equal(reconciles.length, 3, 'exact total of 3 reconciliations');
      t.same(
        reconciles[0],
        firstActive,
        'first reconcile ran against the initial tokenless ACTIVE payload',
      );
      t.equal(
        reconciles[1],
        retainedAfterDuplicate,
        'first timer retry reconciled the replacement tokenless ACTIVE payload',
      );
      t.same(
        reconciles[2],
        secondActive,
        'second timer retry reconciled the replacement tokenless ACTIVE payload',
      );
      t.equal(
        reconciles.every((payload) => !Object.hasOwn(
          payload,
          EXECUTOR_OUTCOME_FIELD.CREATE_ADMISSION_ATTEMPT_TOKEN,
        )),
        true,
        'all three reconciliations remained tokenless',
      );
      t.same(
        refreshResults,
        [
          {replicaId: TEST_REPLICA_ID, targetNodeId: TEST_NODE_ID, aligned: false},
          {replicaId: TEST_REPLICA_ID, targetNodeId: TEST_NODE_ID, aligned: false},
          {replicaId: TEST_REPLICA_ID, targetNodeId: TEST_NODE_ID, aligned: true},
        ],
        'authoritative refresh sequence is false, false, true on target replica',
      );
      t.same(
        completions,
        [{operationId: TEST_OPERATION_ID, afterRefreshCount: 3}],
        'exact total of 1 validated completion after the 3rd refresh succeeds',
      );
      t.equal(
        cache.get(SYSTEM_TABLE_NAME.SERVICES, TEST_REPLICA_ID).status,
        ReplicaStatus.ACTIVE,
        'authoritative target SERVICES row is ACTIVE in cache at completion',
      );
      t.equal(
        trackedClock.maxConcurrentTimers,
        1,
        'at most one retry timer was ever armed concurrently',
      );
      t.same(
        trackedClock.scheduledDelays,
        [STUDY_FIRST_RETRY_DELAY_MS, STUDY_SECOND_RETRY_DELAY_MS],
        'only the 250 ms and 500 ms timers were scheduled',
      );
      t.equal(
        routedEvents.length,
        3,
        'three routed notices occurred across two deferrals and one completion',
      );
      assertRetryStateClean(t, coordinator, trackedClock);
    } finally {
      await coordinator.shutdown();
    }
  },
);

test(
  'routed ACTIVE notices alone and unvalidated completion results cannot ' +
    'complete or drop retry ownership',
  async (t) => {
    await t.test(
      'persistent unaligned refresh keeps retrying despite routed notices',
      async (t) => {
        const harness = createActiveHandoffHarness({dropRepair: true});
        const {
          cache,
          completions,
          coordinator,
          reconciles,
          refreshResults,
          routedEvents,
          trackedClock,
        } = harness;
        const owner = coordinator.workflowOwner;

        try {
          owner.handleExecutorOutcome(buildTokenlessActiveOutcome());
          await waitForRedriveSettled(owner);
          owner.handleExecutorOutcome(buildTokenlessActiveOutcome());
          await waitForRedriveSettled(owner);
          trackedClock.advance(STUDY_FIRST_RETRY_DELAY_MS);
          await waitForRedriveSettled(owner);

          t.equal(reconciles.length, 2, 'two reconciliations ran');
          t.same(
            refreshResults.map((entry) => entry.aligned),
            [false, false],
            'authoritative refresh stayed false',
          );
          t.equal(
            routedEvents.length,
            2,
            'routed notices emitted even though completion never became valid',
          );
          t.same(
            completions,
            [],
            'routed notices alone cannot complete the ADD without alignment',
          );
          t.equal(
            cache.get(SYSTEM_TABLE_NAME.SERVICES, TEST_REPLICA_ID).status,
            ReplicaStatus.SYNCING,
            'cache row stays SYNCING while authoritative alignment fails',
          );
          t.equal(
            trackedClock.activeTimers.size,
            1,
            'one bounded retry timer remains armed',
          );
          t.equal(
            owner.executorOutcomeRetryPayloadByOperationId.has(TEST_OPERATION_ID),
            true,
            'retained ACTIVE payload stays owned for subsequent retries',
          );
        } finally {
          await coordinator.shutdown();
        }
      },
    );

    await t.test(
      'unsettled terminal completion retains retry ownership after alignment',
      async (t) => {
        let completionAttempts = 0;
        const refusedOutcome = buildOperationTransitionOutcome(
          buildOperationUpdateOutcome({
            persisted: false,
            operation: null,
            disposition: REPLICA_OPERATION_UPDATE_DISPOSITION.REFUSED,
          }),
        );
        const harness = createActiveHandoffHarness({
          dropRepair: false,
          completeOperation: async () => {
            completionAttempts += 1;
            return refusedOutcome;
          },
        });
        const {
          coordinator,
          refreshResults,
          routedEvents,
          trackedClock,
        } = harness;
        const owner = coordinator.workflowOwner;

        try {
          owner.handleExecutorOutcome(buildTokenlessActiveOutcome());
          await waitForRedriveSettled(owner);

          t.same(
            refreshResults.map((entry) => entry.aligned),
            [true],
            'authoritative refresh aligned the row',
          );
          t.equal(completionAttempts, 1, 'completion was attempted once');
          t.equal(routedEvents.length, 1, 'routed notice fired');
          t.equal(
            trackedClock.activeTimers.size,
            1,
            'unsettled completion keeps a retry timer armed',
          );
          t.same(
            trackedClock.scheduledDelays,
            [STUDY_FIRST_RETRY_DELAY_MS],
            'unsettled completion arms the initial 250 ms retry delay',
          );
          t.equal(
            owner.executorOutcomeRetryPayloadByOperationId.has(TEST_OPERATION_ID),
            true,
            'unsettled completion does not drop retained ACTIVE evidence',
          );
        } finally {
          await coordinator.shutdown();
        }
      },
    );
  },
);

test(
  'asynchronous replacement protection through handleExecutorOutcome blocks ' +
    'stale ready tokenless ACTIVE when newer FAILED arrives in flight',
  async (t) => {
    const harness = createActiveHandoffHarness({dropRepair: false});
    const {
      completions,
      coordinator,
      trackedClock,
    } = harness;
    const owner = coordinator.workflowOwner;
    const handoffStarted = createDeferred();
    const releaseHandoff = createDeferred();
    const failedOperationIds = [];

    owner.confirmActiveReplicaTerminalHandoff = async () => {
      handoffStarted.resolve();
      await releaseHandoff.promise;
      return true;
    };
    owner.failOperation = async (failedOperation) => {
      failedOperationIds.push(failedOperation.operationId);
      return buildTerminalOperationFixtureOutcome(
        failedOperation,
        {failed: true},
      );
    };

    try {
      owner.handleExecutorOutcome(buildTokenlessActiveOutcome());
      await handoffStarted.promise;

      owner.handleExecutorOutcome(buildFailedOutcome());
      t.equal(
        owner.executorOutcomeRetryPayloadByOperationId
          .get(TEST_OPERATION_ID)?.outcomeType,
        EXECUTOR_OUTCOME_TYPE.REPLICA_CREATE_FAILED,
        'newer FAILED supersedes tokenless ACTIVE while handoff is in flight',
      );

      releaseHandoff.resolve();
      await waitForRedriveSettled(owner);

      t.same(
        completions,
        [],
        'stale ready tokenless ACTIVE cannot complete after FAILED superseded it',
      );
      t.same(
        failedOperationIds,
        [TEST_OPERATION_ID],
        'newer definitive FAILED is applied once when the lane releases',
      );
      assertRetryStateClean(t, coordinator, trackedClock);
    } finally {
      releaseHandoff.resolve();
      await coordinator.shutdown();
    }
  },
);
