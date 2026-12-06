/**
 * Quest runtime-service-remote-owner-deferral-custody: a runtime-service ADD
 * whose target defers its CREATE (the typed store-unavailable deferral of
 * Quest runtime-service-activation-store-unavailable-deferral) keeps one
 * creation custody at its owner, whether the owner is the target node or a
 * remote node, and settles FAILED only on a fresh terminal fact.
 *
 * Real: both coordinators, the target's executor-outcome reconcile and
 * remote-owner wake, the owner's replica-dispatch ingress, queue, dispatch,
 * transition-retry owner and timeout reconcile. Substituted: the transport
 * between the two nodes, the target's executor (the outcome is emitted on
 * the target's real ExecutorOutcomeEmitter with the fields the generic
 * replica emits) and the authoritative services read (a SQL answer).
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {UNIFIED_SERVICE_TYPE, WORKFLOW_STEP} from '../../src/constants/index.js';
import {
  ControlPlaneField,
  ControlPlaneMessageType,
} from '../../src/control-plane/control-plane-constants.js';
import {EXECUTOR_OUTCOME_TYPE} from '../../src/rebalancer/executor-outcome-constants.js';
import {expectedCreateAttemptTokenOf} from
  '../../src/rebalancer/operation-workflow-target-runtime-create-failure.js';
import {
  REBALANCER_DEFAULT,
  REBALANCE_COORDINATOR_EVENT,
} from '../../src/rebalancer/rebalancer-constants.js';
import {readLastDeferralReason} from
  '../../src/rebalancer/operation-workflow-transition-retry.js';
import {buildCanonicalReplicaOperationRow} from
  '../../src/rebalancer/replica-operation-repository-mutation-row-methods.js';
import {OperationType, ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {
  createMockControlPlaneReadinessService,
  createTestCoordinator,
} from './test-helpers.js';
import {createService} from
  '../control-plane/replica-dispatch-node-state-update-test-support.js';
import {drainOperationDispatchQueue} from
  '../control-plane/replica-dispatch-virtual-timer-test-support.js';

const OWNER_NODE_ID = 'owner-node';
const TARGET_NODE_ID = 'target-node';
const OPERATION_ID = 'add-remote-owner-deferral';
const SERVICE_ID = 'svc-remote-owner-deferral';
const REPLICA_ID = `${SERVICE_ID}-r1`;
const PARTITION_ID = 'ratings-p1';
const PARTITION_REPLICA_ID = `${PARTITION_ID}-r2`;
const HINT_MS = 250;
const STORE_UNAVAILABLE = 'artifact_payload_store_unavailable';
const DEFERRAL_MESSAGE = `Lifecycle prepare failed: ${STORE_UNAVAILABLE}`;
const CREATING_TIMEOUT_MS = REBALANCER_DEFAULT.COORDINATOR.CREATING_TIMEOUT_MS;
const RECOVERY_TICK_MS = REBALANCER_DEFAULT.COORDINATOR.TIMEOUT_CHECK_INTERVAL_MS;
const SERVICES_READ = 'FROM services WHERE service_id = ?';
const SETTLE_TURNS = 160;
const SETTLE_STEP_MS = 5;
const TIMEOUT_TEXT = /^Timeout in CREATING step/;
const FAILURE_FIELD = ControlPlaneField.TARGET_RUNTIME_CREATE_FAILURE;
const PERMANENT_FAILURE = 'Lifecycle prepare failed: boom';

function createAdd({ownerNodeId, createdAt, partition, createAdmissionAttemptSeq = 1}) {
  return {
    completedAt: null,
    createdAt,
    createAdmissionAttemptSeq,
    entityId: partition ? PARTITION_ID : SERVICE_ID,
    entityType: partition ? 'partition' : UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
    errorMessage: null,
    operationId: OPERATION_ID,
    partitionId: partition ? PARTITION_ID : SERVICE_ID,
    replicaId: partition ? PARTITION_REPLICA_ID : REPLICA_ID,
    sourceNodeId: ownerNodeId,
    status: ReplicaStatus.CREATING,
    stepsHistory: [{step: WORKFLOW_STEP.CREATING, timestamp: createdAt}],
    targetNodeId: TARGET_NODE_ID,
    type: OperationType.ADD,
    updatedAt: createdAt,
    workflowStep: WORKFLOW_STEP.CREATING,
  };
}

function servicesRow(status, replicaId = REPLICA_ID, partitionId = SERVICE_ID) {
  const now = Date.now();
  return {
    service_id: replicaId,
    replica_id: replicaId,
    partition_id: partitionId,
    service_type: partitionId === SERVICE_ID ?
      UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE : 'partition',
    node_id: TARGET_NODE_ID,
    status,
    created_at: now,
    updated_at: now,
    state_entered_at: now,
  };
}

const DEFERRAL_OPTIONS = Object.freeze({
  replicaId: REPLICA_ID,
  errorMessage: DEFERRAL_MESSAGE,
  errorCode: STORE_UNAVAILABLE,
  retryAfterMs: HINT_MS,
  deferRetry: true,
});

function isCreateDispatch(payload) {
  return payload?.type !== ControlPlaneMessageType.REPLICA_OPERATION_DISPATCH &&
    (payload?.operationId === OPERATION_ID ||
      payload?.[ControlPlaneField.OPERATION_ID] === OPERATION_ID);
}

// Records the owner's CREATE deliveries to the target.
function recordOwnerDeliveries(owner) {
  const deliveries = [];
  const router = owner.messageRouter;
  const deliver = router.deliver.bind(router);
  router.deliver = (target, payload, ...rest) => {
    if (isCreateDispatch(payload)) {
      deliveries.push({at: Date.now(), target, type: payload?.type ?? null});
    }
    return deliver(target, payload, ...rest);
  };
  return deliveries;
}

function ownerCoordinator(nodeId, row, servicesAnswer) {
  return createTestCoordinator({
    cacheData: {replicaOperations: [row]},
    nodeId,
    sqlQueryResults: servicesAnswer,
  });
}

function ownerIngress(owner, nodeId) {
  return createService({
    nodeId,
    rebalanceCoordinator: owner,
    cdcIntegrationService: {
      updateSystemTableRow: async () => ({success: true}),
      upsertSystemTableRow: async () => ({success: true}),
    },
    controlPlaneReadinessService: createMockControlPlaneReadinessService({
      defaultRepairEligible: true,
    }),
  });
}

function authenticatedDelivery(senderNodeId, current = true) {
  return Object.freeze({
    senderNodeId,
    isCurrent: () => current,
  });
}

function targetCoordinator(scenario) {
  return createTestCoordinator({
    cacheData: {replicaOperations: [scenario.row]},
    nodeId: TARGET_NODE_ID,
    messageRouter: {
      getConnectionState: () => 'connected',
      pingNode: async () => true,
      isOutboundQueueAvailable: () => true,
      async deliver(destination, payload) {
        if (payload?.type === ControlPlaneMessageType.REPLICA_OPERATION_DISPATCH) {
          scenario.wakes.push({destination, payload});
          if (!scenario.dropWake) {
            await scenario.ingress.handleReplicaOperationDispatch(
              payload,
              authenticatedDelivery(TARGET_NODE_ID, true),
            );
          }
        }
        return buildDeliveryEnvelope({acknowledged: true}, {status: 'completed'});
      },
    },
  });
}

/**
 * The owner (coordinator + replica-dispatch ingress) and, for a remote
 * owner, the target coordinator whose wake transport forwards into the
 * owner's ingress unless the scenario drops it. A local owner is its own
 * target: its executor emits on the owner's own emitter.
 */
function custodyScenario({
  local = false,
  dropWake = false,
  partition = false,
  createdAt = Date.now(),
  type = OperationType.ADD,
  createAdmissionAttemptSeq = 1,
} = {}) {
  const ownerNodeId = local ? TARGET_NODE_ID : OWNER_NODE_ID;
  const operation = {
    ...createAdd({ownerNodeId, createdAt, partition, createAdmissionAttemptSeq}),
    type,
  };
  const row = buildCanonicalReplicaOperationRow(operation, null);
  const servicesAnswer = {};
  const owner = ownerCoordinator(ownerNodeId, row, servicesAnswer);
  const scenario = {
    local, operation, row, owner, servicesAnswer, wakes: [], failures: [],
    ingress: ownerIngress(owner, ownerNodeId), dropWake,
  };
  owner.on(REBALANCE_COORDINATOR_EVENT.OPERATION_FAILED,
    (event) => scenario.failures.push(event));
  scenario.ownerDeliveries = recordOwnerDeliveries(owner);
  scenario.target = local ? owner : targetCoordinator(scenario);
  return scenario;
}

function setServicesFact(scenario, status) {
  scenario.servicesAnswer[SERVICES_READ] = {success: true, rows: [servicesRow(status)]};
  scenario.owner.systemTableCache.upsert('services', servicesRow(status));
}

async function settle(scenario, done) {
  for (let turn = 0; turn < SETTLE_TURNS; turn += 1) {
    await drainOperationDispatchQueue(scenario.ingress);
    if (done()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, SETTLE_STEP_MS));
  }
}

async function shutdown(scenario) {
  await scenario.owner.shutdown();
  if (scenario.target !== scenario.owner) {
    await scenario.target.shutdown();
  }
}

function emitDeferral(scenario, attemptToken = expectedCreateAttemptTokenOf(scenario.operation)) {
  scenario.target.executorOutcomeEmitter.emitOutcome(
    EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_FAILED, OPERATION_ID,
    WORKFLOW_STEP.FAILED, {...DEFERRAL_OPTIONS, createAdmissionAttemptToken: attemptToken});
}

function emitActive(scenario) {
  scenario.target.executorOutcomeEmitter.emitOutcome(
    EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_ACTIVE, OPERATION_ID,
    WORKFLOW_STEP.ACTIVE, {replicaId: REPLICA_ID});
}

// The owner's own timeout pass at `atMs` on the operation's clock.
async function ownerTimeoutPass(scenario, atMs) {
  const current = await scenario.owner.getOperation(OPERATION_ID);
  await scenario.owner.workflowOwner.reconcileTimeoutOperation(current, atMs);
  return scenario.owner.getOperation(OPERATION_ID);
}

function creatingTimeoutPlusTick(scenario) {
  return scenario.operation.createdAt + CREATING_TIMEOUT_MS + RECOVERY_TICK_MS;
}

function graceArmed(scenario) {
  return scenario.owner.workflowOwner.hasActiveTransitionRetryGrace(OPERATION_ID);
}

/**
 * Deliver one deferral and follow the owner's custody: the armed retry, the
 * single CREATE after the hint, the target's ACTIVE and the timeout pass.
 * @return {Promise<Object>} what the owner did, for the witness assertions.
 */
async function followDeferredCreate(scenario) {
  const deferredAt = Date.now();
  emitDeferral(scenario);
  await settle(scenario, () => scenario.local || scenario.wakes.length > 0);
  const armed = graceArmed(scenario);
  const sentBeforeHint = scenario.ownerDeliveries.filter(
    (delivery) => delivery.at - deferredAt < HINT_MS).length;
  await settle(scenario, () => scenario.ownerDeliveries.length > 0 &&
    Date.now() - deferredAt > HINT_MS * 2);
  const redispatched = scenario.ownerDeliveries.map((d) => d.at - deferredAt);
  setServicesFact(scenario, ReplicaStatus.ACTIVE);
  emitActive(scenario);
  await settle(scenario, () => false);
  const afterActive = await scenario.owner.getOperation(OPERATION_ID);
  const afterTimeout = await ownerTimeoutPass(scenario,
    creatingTimeoutPlusTick(scenario));
  return {armed, sentBeforeHint, redispatched, afterActive, afterTimeout};
}

function assertCustody(t, label, scenario, seen) {
  t.diagnostic(`${label}: grace ${seen.armed}, CREATE at ms ` +
    `${JSON.stringify(seen.redispatched)}, after ACTIVE ` +
    `${seen.afterActive.workflowStep}, after timeout pass ` +
    `${seen.afterTimeout.workflowStep} (${seen.afterTimeout.errorMessage})`);
  assert.deepEqual({
    armed: seen.armed,
    sentBeforeHint: seen.sentBeforeHint,
    redispatched: seen.redispatched.length,
    notBeforeHint: seen.redispatched.every((ms) => ms >= HINT_MS),
    afterActive: seen.afterActive.workflowStep,
    afterTimeout: seen.afterTimeout.workflowStep,
    failed: scenario.failures.length,
  }, {
    armed: true,
    sentBeforeHint: 0,
    redispatched: 1,
    notBeforeHint: true,
    afterActive: WORKFLOW_STEP.ACTIVE,
    afterTimeout: WORKFLOW_STEP.ACTIVE,
    failed: 0,
  }, `${label}: one custody (retry armed with the hint, one CREATE after it, ACTIVE)`);
}

test('(w1) a remote owner keeps custody of a deferred CREATE: retry armed ' +
  'with the hint, one CREATE after it, ACTIVE, not FAILED at the CREATING ' +
  'timeout plus one tick', async (t) => {
  const scenario = custodyScenario();
  try {
    const seen = await followDeferredCreate(scenario);
    const wakeKeys = scenario.wakes.map((wake) => Object.keys(wake.payload));
    t.diagnostic(`wake keys ${JSON.stringify(wakeKeys)}`);
    assertCustody(t, 'remote owner', scenario, seen);
    assert.deepEqual(wakeKeys.map((keys) => keys.includes(FAILURE_FIELD)), [true, false],
      'the deferral wake carries the target failure; the ACTIVE wake carries none');
  } finally {
    await shutdown(scenario);
  }
});

test('(w3) a locally owned ADD gets the same custody from the same deferral',
  async (t) => {
    const scenario = custodyScenario({local: true});
    try {
      assertCustody(t, 'local owner', scenario, await followDeferredCreate(scenario));
    } finally {
      await shutdown(scenario);
    }
  });

test('(w-stale) a deferral of an earlier attempt that arrives after the ADD ' +
  'is ACTIVE neither resurrects nor re-arms it', async (t) => {
  const scenario = custodyScenario();
  try {
    await followDeferredCreate(scenario);
    const createsBefore = scenario.ownerDeliveries.length;
    emitDeferral(scenario);
    await settle(scenario, () => false);
    const durable = await scenario.owner.getOperation(OPERATION_ID);
    t.diagnostic(`stale deferral: step ${durable.workflowStep}, grace ${graceArmed(scenario)}`);
    assert.deepEqual({
      workflowStep: durable.workflowStep,
      armed: graceArmed(scenario),
      creates: scenario.ownerDeliveries.length - createsBefore,
    }, {workflowStep: WORKFLOW_STEP.ACTIVE, armed: false, creates: 0});
  } finally {
    await shutdown(scenario);
  }
});

test('(w-late) a deferral that reaches the owner after its CREATING budget ' +
  'ended fails the ADD with the typed store reason, not the timeout text',
async (t) => {
  const scenario = custodyScenario({
    createdAt: Date.now() - CREATING_TIMEOUT_MS - RECOVERY_TICK_MS,
  });
  try {
    emitDeferral(scenario);
    await settle(scenario, () => scenario.failures.length > 0);
    const durable = await ownerTimeoutPass(scenario, Date.now());
    t.diagnostic(`late deferral: step ${durable.workflowStep}, error ` +
      `${durable.errorMessage}, creates ${scenario.ownerDeliveries.length}`);
    assert.deepEqual({
      workflowStep: durable.workflowStep,
      typedReason: String(durable.errorMessage).includes(STORE_UNAVAILABLE),
      creates: scenario.ownerDeliveries.length,
    }, {workflowStep: WORKFLOW_STEP.FAILED, typedReason: true, creates: 0});
  } finally {
    await shutdown(scenario);
  }
});

test('(w-lost) a lost deferral wake degrades to the existing recovery: no ' +
  'more sends, FAILED at the unchanged CREATING timeout with the timeout ' +
  'reason, no services row', async (t) => {
  const scenario = custodyScenario({dropWake: true});
  try {
    emitDeferral(scenario);
    await settle(scenario, () => scenario.wakes.length > 0);
    await settle(scenario, () => false);
    const before = await ownerTimeoutPass(scenario,
      scenario.operation.createdAt + CREATING_TIMEOUT_MS - RECOVERY_TICK_MS);
    const after = await ownerTimeoutPass(scenario, creatingTimeoutPlusTick(scenario));
    t.diagnostic(`lost wake: creates ${scenario.ownerDeliveries.length}, before ` +
      `timeout ${before.workflowStep}, after ${after.workflowStep} (${after.errorMessage})`);
    assert.deepEqual({
      creates: scenario.ownerDeliveries.length,
      beforeTimeout: before.workflowStep,
      afterTimeout: after.workflowStep,
      timeoutReason: TIMEOUT_TEXT.test(String(after.errorMessage)),
      servicesRow: scenario.owner.systemTableCache.get('services', REPLICA_ID) ?? null,
    }, {
      creates: 0,
      beforeTimeout: WORKFLOW_STEP.CREATING,
      afterTimeout: WORKFLOW_STEP.FAILED,
      timeoutReason: true,
      servicesRow: null,
    });
  } finally {
    await shutdown(scenario);
  }
});

test('(w-restart) an owner restarted between the deferral and the ' +
  're-dispatch holds the CREATING operation and sends nothing', async (t) => {
  const scenario = custodyScenario();
  let restarted = null;
  try {
    emitDeferral(scenario);
    await settle(scenario, () => scenario.wakes.length > 0);
    const durableRow = buildCanonicalReplicaOperationRow(
      await scenario.owner.getOperation(OPERATION_ID), null);
    await scenario.owner.shutdown();
    restarted = ownerCoordinator(OWNER_NODE_ID, durableRow, scenario.servicesAnswer);
    const creates = recordOwnerDeliveries(restarted);
    const startedAt = Date.now();
    await restarted.checkTimeouts();
    await restarted.reconcileOrphanedOperations();
    await new Promise((resolve) => setTimeout(resolve, HINT_MS * 2));
    const durable = await restarted.getOperation(OPERATION_ID);
    t.diagnostic('restarted owner: grace ' +
      `${restarted.workflowOwner.hasActiveTransitionRetryGrace(OPERATION_ID)}, ` +
      `CREATE at ms ${JSON.stringify(creates.map((d) => d.at - startedAt))}, ` +
      `step ${durable.workflowStep}`);
    assert.deepEqual({creates: creates.length, workflowStep: durable.workflowStep},
      {creates: 0, workflowStep: WORKFLOW_STEP.CREATING});
  } finally {
    await restarted?.shutdown();
    await scenario.target.shutdown();
  }
});

async function reconcileOnce(scenario) {
  await scenario.owner.workflowOwner.reconcileOperationLifecycle(
    await scenario.owner.getOperation(OPERATION_ID), {cause: 'progress'});
  return scenario.owner.getOperation(OPERATION_ID);
}

test('(w2) a cache-only FAILED exact-target row does not fail a runtime-service ' +
  'ADD; a fresh authoritative FAILED of the current attempt does', async (t) => {
  const cacheOnly = custodyScenario();
  const authoritative = custodyScenario();
  try {
    cacheOnly.servicesAnswer[SERVICES_READ] = {success: false, error: 'read unavailable'};
    cacheOnly.owner.systemTableCache.upsert('services', servicesRow(ReplicaStatus.FAILED));
    const held = await reconcileOnce(cacheOnly);
    setServicesFact(authoritative, ReplicaStatus.FAILED);
    const failed = await reconcileOnce(authoritative);
    t.diagnostic(`cache-only FAILED: ${held.workflowStep}; authoritative FAILED: ` +
      `${failed.workflowStep}`);
    assert.deepEqual({cacheOnly: held.workflowStep, authoritative: failed.workflowStep},
      {cacheOnly: WORKFLOW_STEP.CREATING, authoritative: WORKFLOW_STEP.FAILED});
  } finally {
    await shutdown(cacheOnly);
    await shutdown(authoritative);
  }
});

test('(w4) a partition ADD settles as before on a FAILED observation, held ' +
  'on the cache, failed on the authoritative read', async (t) => {
  const cacheOnly = custodyScenario({partition: true});
  const authoritative = custodyScenario({partition: true});
  const failedPartitionRow = servicesRow(ReplicaStatus.FAILED,
    PARTITION_REPLICA_ID, PARTITION_ID);
  try {
    cacheOnly.servicesAnswer[SERVICES_READ] = {success: false, error: 'read unavailable'};
    cacheOnly.owner.systemTableCache.upsert('services', failedPartitionRow);
    const fromCache = await reconcileOnce(cacheOnly);
    authoritative.servicesAnswer[SERVICES_READ] = {success: true, rows: [failedPartitionRow]};
    authoritative.owner.systemTableCache.upsert('services', failedPartitionRow);
    const fromRead = await reconcileOnce(authoritative);
    t.diagnostic(`partition: cache-only ${fromCache.workflowStep}, authoritative ` +
      `${fromRead.workflowStep}`);
    assert.deepEqual({cacheOnly: fromCache.workflowStep, authoritative: fromRead.workflowStep},
      {cacheOnly: WORKFLOW_STEP.CREATING, authoritative: WORKFLOW_STEP.FAILED},
      'as measured on the base: a partition holds on a cache-only FAILED row ' +
      'and fails on the authoritative one');
  } finally {
    await shutdown(cacheOnly);
    await shutdown(authoritative);
  }
});

// ---- Corrective 1 (verification 1): the admission of a carried failure,
// forwarding, the non-deferred arm, the budget-end reason, the cache hold.

function wakeWith(field, {operationId = OPERATION_ID, row = null} = {}) {
  return {type: ControlPlaneMessageType.REPLICA_OPERATION_DISPATCH,
    [ControlPlaneField.OPERATION_ID]: operationId,
    ...(row ? {[ControlPlaneField.OPERATION_ROW]: row} : {}),
    [ControlPlaneField.HANDOFF_MODE]: 'target_executor_outcome',
    [FAILURE_FIELD]: field};
}

function outcome(type, step, extra = {}) {
  return {operationId: OPERATION_ID, outcomeType: type, workflowStep: step,
    replicaId: REPLICA_ID, timestamp: Date.now(), ...extra};
}

// One wake straight into the owner's ingress; what the owner then did.
async function wakeOwner(t, label, {field, partition = false, operationId, row = null,
  type, delivery = authenticatedDelivery(TARGET_NODE_ID, true)}) {
  const scenario = custodyScenario({partition, type});
  try {
    const startedAt = Date.now();
    await scenario.ingress.handleReplicaOperationDispatch(wakeWith(field,
      {operationId, row: row && scenario.row}), delivery);
    await settle(scenario, () => false);
    await new Promise((resolve) => setTimeout(resolve, HINT_MS + 100));
    await settle(scenario, () => false);
    const durable = await scenario.owner.getOperation(OPERATION_ID);
    const facts = {step: durable.workflowStep, failed: scenario.failures.length,
      grace: graceArmed(scenario), creates: scenario.ownerDeliveries.length};
    t.diagnostic(`${label}: ${JSON.stringify({...facts, error: durable.errorMessage ?? null,
      createsAt: scenario.ownerDeliveries.map((d) => d.at - startedAt)})}`);
    return facts;
  } finally {
    await shutdown(scenario);
  }
}

const UNTOUCHED = Object.freeze({step: WORKFLOW_STEP.CREATING, failed: 0, grace: false,
  creates: 0});

test('(A1, A3, A3b, A8) a carried field that is not this runtime ADD\'s target ' +
  'CREATE failure leaves the operation as the base does', async (t) => {
  const attacks = {
    'A1 non-deferred runtime CREATE_FAILED without the target node': {field: outcome(
      EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_FAILED, WORKFLOW_STEP.FAILED,
      {errorMessage: 'forged permanent failure'})},
    'A3 partition ADD, REPLICA_CREATE_FAILED': {partition: true, field: {...outcome(
      EXECUTOR_OUTCOME_TYPE.REPLICA_CREATE_FAILED, WORKFLOW_STEP.FAILED,
      {errorMessage: 'forged partition failure'}), replicaId: PARTITION_REPLICA_ID,
    targetNodeId: TARGET_NODE_ID}},
    'A3b partition ADD, a runtime deferral': {partition: true, field: outcome(
      EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_FAILED, WORKFLOW_STEP.FAILED,
      {...DEFERRAL_OPTIONS, replicaId: PARTITION_REPLICA_ID, targetNodeId: TARGET_NODE_ID})},
    'A8 RUNTIME_SERVICE_REMOVE_COMPLETED on the ADD': {field: outcome(
      EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_REMOVE_COMPLETED, WORKFLOW_STEP.REMOVED,
      {targetNodeId: TARGET_NODE_ID})},
  };
  for (const [label, attack] of Object.entries(attacks)) {
    assert.deepEqual(await wakeOwner(t, label, attack), UNTOUCHED, label);
  }
});

test('(A10) a target failure naming another operation leaves the ordinary wake: ' +
  'one CREATE at the wake, as on the base', async (t) => {
  const facts = await wakeOwner(t, 'A10', {row: true, field: {...outcome(
    EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_FAILED, WORKFLOW_STEP.FAILED,
    {...DEFERRAL_OPTIONS, targetNodeId: TARGET_NODE_ID}), operationId: 'other-operation'}});
  assert.deepEqual(facts, {...UNTOUCHED, creates: 1});
});

test('(B2) a target failure naming another replica of the right operation and ' +
  'node is not admitted: the ordinary wake, one CREATE, no FAILED', async (t) => {
  const facts = await wakeOwner(t, 'B2', {row: true, field: outcome(
    EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_FAILED, WORKFLOW_STEP.FAILED,
    {errorMessage: PERMANENT_FAILURE, targetNodeId: TARGET_NODE_ID,
      replicaId: 'other-replica-id'})});
  assert.deepEqual(facts, {...UNTOUCHED, creates: 1});
});

test('(G2) two nodes that each see the other as owner: a carried failure on a ' +
  'node that does not own the operation is neither admitted nor forwarded, no wake ' +
  'as on the base', async (t) => {
  const nodes = {};
  const wakes = [];
  function node(nodeId, ownerNodeId) {
    const row = buildCanonicalReplicaOperationRow(
      createAdd({ownerNodeId, createdAt: Date.now()}), null);
    const coordinator = createTestCoordinator({cacheData: {replicaOperations: [row]},
      nodeId, sqlQueryResults: {},
      messageRouter: {getConnectionState: () => 'connected', pingNode: async () => true,
        isOutboundQueueAvailable: () => true,
        async deliver(destination, payload) {
          if (payload?.type === ControlPlaneMessageType.REPLICA_OPERATION_DISPATCH) {
            wakes.push({from: nodeId, field: Boolean(payload[FAILURE_FIELD])});
            const peer = Object.values(nodes).find((n) => n.nodeId !== nodeId);
            if (wakes.length < 50) {
              setTimeout(() =>
                peer.ingress.handleReplicaOperationDispatch(payload).catch(() => null), 1);
            }
          }
          return buildDeliveryEnvelope({acknowledged: true}, {status: 'completed'});
        }}});
    nodes[nodeId] = {nodeId, coordinator, ingress: ownerIngress(coordinator, nodeId)};
  }
  node('node-x', 'node-y');
  node('node-y', 'node-x');
  try {
    await nodes['node-x'].ingress.handleReplicaOperationDispatch(wakeWith(outcome(
      EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_FAILED, WORKFLOW_STEP.FAILED,
      {...DEFERRAL_OPTIONS, targetNodeId: TARGET_NODE_ID})));
    await new Promise((resolve) => setTimeout(resolve, 1000));
    t.diagnostic(`G2: wakes ${wakes.length}, with the field ` +
        `${wakes.filter((w) => w.field).length}`);
    assert.deepEqual({wakes: wakes.length, withField: wakes.filter((w) => w.field).length},
      {wakes: 0, withField: 0}, 'the ordinary enqueue sends no wake, as on the base');
  } finally {
    for (const n of Object.values(nodes)) await n.coordinator.shutdown();
  }
});

test('(A-REPLACE) a runtime CREATE failure carried on a runtime-service REPLACE\'s ' +
  'wake is not admitted: the ordinary wake, as on the base', async (t) => {
  const seen = {};
  for (const [kind, extra] of [['deferral', DEFERRAL_OPTIONS],
    ['permanent', {errorMessage: PERMANENT_FAILURE}]]) {
    seen[kind] = await wakeOwner(t, `A-REPLACE ${kind}`, {type: OperationType.REPLACE,
      field: outcome(EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_FAILED,
        WORKFLOW_STEP.FAILED, {...extra, targetNodeId: TARGET_NODE_ID})});
  }
  assert.deepEqual(seen, {deferral: UNTOUCHED, permanent: UNTOUCHED});
});

test('(B6-auth-and-attempt-binding) carried failure is refused on spoofed senderNodeId, ' +
  'missing/stale delivery, or mismatched createAdmissionAttemptToken, and admitted only when ' +
  'both authenticated target sender and current attempt token match', async (t) => {
  // Capture a genuine carried failure emitted through the real ExecutorOutcomeEmitter so we verify
  // the emitter preserves createAdmissionAttemptToken end-to-end.
  const probe = custodyScenario({dropWake: true});
  let validFailure;
  const attempt1Token = expectedCreateAttemptTokenOf(probe.operation);
  try {
    probe.target.executorOutcomeEmitter.emitOutcome(
      EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_FAILED,
      OPERATION_ID,
      WORKFLOW_STEP.FAILED,
      {
        replicaId: REPLICA_ID,
        errorMessage: PERMANENT_FAILURE,
        createAdmissionAttemptToken: attempt1Token,
      },
    );
    await settle(probe, () => probe.wakes.length > 0);
    validFailure = probe.wakes[0].payload[FAILURE_FIELD];
    assert.equal(validFailure.createAdmissionAttemptToken, attempt1Token);
  } finally {
    await shutdown(probe);
  }

  // Real emitter + stale attempt race: both owner and target have already advanced to attempt 2
  // when attempt 1's failure is emitted. Emitter must preserve attempt 1's token (never fabricate
  // attempt 2's token from the updated row), and the owner on attempt 2 must reject it.
  const race = custodyScenario({createAdmissionAttemptSeq: 2});
  try {
    const attempt1 = expectedCreateAttemptTokenOf({
      ...race.operation,
      createAdmissionAttemptToken: null,
      createAdmissionAttemptSeq: 1,
    });
    const attempt2 = expectedCreateAttemptTokenOf(race.operation);
    assert.notEqual(attempt1, attempt2);
    race.target.executorOutcomeEmitter.emitOutcome(
      EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_FAILED,
      OPERATION_ID,
      WORKFLOW_STEP.FAILED,
      {
        replicaId: REPLICA_ID,
        errorMessage: PERMANENT_FAILURE,
        createAdmissionAttemptToken: attempt1,
      },
    );
    await settle(race, () => race.wakes.length > 0);
    assert.equal(race.wakes[0].payload[FAILURE_FIELD].createAdmissionAttemptToken, attempt1);
    await settle(race, () => false);
    const durable = await race.owner.getOperation(OPERATION_ID);
    assert.equal(durable.workflowStep, WORKFLOW_STEP.CREATING);
    assert.equal(race.failures.length, 0);
  } finally {
    await shutdown(race);
  }

  // Missing token on emitted outcome is never fabricated from the target's operation row.
  const noTokenProbe = custodyScenario({dropWake: true});
  try {
    noTokenProbe.target.executorOutcomeEmitter.emitOutcome(
      EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_FAILED,
      OPERATION_ID,
      WORKFLOW_STEP.FAILED,
      {replicaId: REPLICA_ID, errorMessage: PERMANENT_FAILURE},
    );
    await settle(noTokenProbe, () => noTokenProbe.wakes.length > 0);
    assert.equal(
      noTokenProbe.wakes[0].payload[FAILURE_FIELD].createAdmissionAttemptToken,
      undefined,
    );
  } finally {
    await shutdown(noTokenProbe);
  }

  // 1. Spoofed connection senderNodeId (impostor peer) -> refused (ordinary wake, NOT failed)
  const spoofedSender = await wakeOwner(t, 'B6 spoofed senderNodeId', {
    field: validFailure,
    delivery: authenticatedDelivery('node-impostor', true),
  });
  assert.deepEqual(spoofedSender, UNTOUCHED);

  // 2. Missing delivery (unauthenticated/message-group path) -> refused
  const missingDelivery = await wakeOwner(t, 'B6 missing delivery', {
    field: validFailure,
    delivery: null,
  });
  assert.deepEqual(missingDelivery, UNTOUCHED);

  // 3. Stale/retired socket delivery (isCurrent() === false) -> refused
  const staleDelivery = await wakeOwner(t, 'B6 stale delivery', {
    field: validFailure,
    delivery: authenticatedDelivery(TARGET_NODE_ID, false),
  });
  assert.deepEqual(staleDelivery, UNTOUCHED);

  // 4. Stale / mismatched createAdmissionAttemptToken from prior attempt -> refused
  const staleAttempt = await wakeOwner(t, 'B6 stale attemptToken', {
    field: {...validFailure, createAdmissionAttemptToken: 'stale-attempt-token-0'},
    delivery: authenticatedDelivery(TARGET_NODE_ID, true),
  });
  assert.deepEqual(staleAttempt, UNTOUCHED);

  // 5. Missing createAdmissionAttemptToken -> refused
  const {createAdmissionAttemptToken: _omitted, ...withoutToken} = validFailure;
  const missingAttempt = await wakeOwner(t, 'B6 missing attemptToken', {
    field: withoutToken,
    delivery: authenticatedDelivery(TARGET_NODE_ID, true),
  });
  assert.deepEqual(missingAttempt, UNTOUCHED);
});

function emitPermanentFailure(
  scenario,
  attemptToken = expectedCreateAttemptTokenOf(scenario.operation),
) {
  scenario.target.executorOutcomeEmitter.emitOutcome(
    EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_FAILED, OPERATION_ID,
    WORKFLOW_STEP.FAILED, {
      replicaId: REPLICA_ID,
      errorMessage: PERMANENT_FAILURE,
      createAdmissionAttemptToken: attemptToken,
    });
}

function readUnavailableCacheFailed(scenario) {
  scenario.servicesAnswer[SERVICES_READ] = {success: false, error: 'read unavailable'};
  scenario.owner.systemTableCache.upsert('services', servicesRow(ReplicaStatus.FAILED));
}

test('(R8, R9L) a non-deferred runtime CREATE failure of the remote ADD fails it at ' +
  'once with the executor\'s reason and sends no CREATE, with the authoritative read ' +
  'available or not', async (t) => {
  for (const [label, arrange] of [
    ['R8 authoritative FAILED', (scenario) => setServicesFact(scenario, ReplicaStatus.FAILED)],
    ['R9L read unavailable, cache FAILED', readUnavailableCacheFailed]]) {
    const scenario = custodyScenario();
    try {
      arrange(scenario);
      const startedAt = Date.now();
      emitPermanentFailure(scenario);
      await settle(scenario, () => scenario.failures.length > 0);
      const failedAtMs = Date.now() - startedAt;
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await settle(scenario, () => false);
      const durable = await scenario.owner.getOperation(OPERATION_ID);
      t.diagnostic(`${label}: ${durable.workflowStep} (${durable.errorMessage}) by ` +
        `${failedAtMs} ms, creates ${scenario.ownerDeliveries.length} within ` +
        `${Date.now() - startedAt} ms`);
      assert.deepEqual({step: durable.workflowStep, error: durable.errorMessage,
        creates: scenario.ownerDeliveries.length},
      {step: WORKFLOW_STEP.FAILED, error: PERMANENT_FAILURE, creates: 0}, label);
    } finally {
      await shutdown(scenario);
    }
  }
});

test('(R3 lost wake) a lost non-deferred failure wake: what ends the ADD and how ' +
  'many CREATEs go out until then', async (t) => {
  for (const [label, arrange, expected] of [
    ['authoritative FAILED', (scenario) => setServicesFact(scenario, ReplicaStatus.FAILED),
      {step: WORKFLOW_STEP.FAILED, timeoutText: false}],
    ['read unavailable, cache FAILED', readUnavailableCacheFailed,
      {step: WORKFLOW_STEP.FAILED, timeoutText: true}]]) {
    const scenario = custodyScenario({dropWake: true});
    try {
      arrange(scenario);
      const startedAt = Date.now();
      emitPermanentFailure(scenario);
      while (Date.now() - startedAt < 2000 && scenario.failures.length === 0) {
        await scenario.owner.checkTimeouts();
        await scenario.owner.reconcileOrphanedOperations();
        await settle(scenario, () => true);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const beforeTimeout = await scenario.owner.getOperation(OPERATION_ID);
      const creates = scenario.ownerDeliveries.length;
      const after = beforeTimeout.workflowStep === WORKFLOW_STEP.FAILED ? beforeTimeout :
        await ownerTimeoutPass(scenario, creatingTimeoutPlusTick(scenario));
      t.diagnostic(`lost ${label}: ${beforeTimeout.workflowStep} after ` +
        `${Date.now() - startedAt} ms of recovery passes, creates ${creates}; then ` +
        `${after.workflowStep} (${after.errorMessage})`);
      assert.deepEqual({step: after.workflowStep, creates,
        timeoutText: TIMEOUT_TEXT.test(String(after.errorMessage))},
      {...expected, creates: 0}, label);
    } finally {
      await shutdown(scenario);
    }
  }
});

// The target answers every CREATE the owner sends with a fresh deferral.
function persistentTarget(scenario) {
  const router = scenario.owner.messageRouter;
  const deliver = router.deliver.bind(router);
  router.deliver = (target, payload, ...rest) => {
    const result = deliver(target, payload, ...rest);
    if (isCreateDispatch(payload) && scenario.persist) {
      setTimeout(() => emitDeferral(
        scenario,
        payload.createAdmissionAttemptToken ?? expectedCreateAttemptTokenOf(scenario.operation),
      ), 5);
    }
    return result;
  };
}

test('(P2, P2L) a deferral that persists to the end of the CREATING budget ends ' +
  'the ADD with its typed reason, remote and local alike', async (t) => {
  for (const local of [false, true]) {
    const label = local ? 'P2L local' : 'P2 remote';
    const scenario = custodyScenario({local,
      createdAt: Date.now() - CREATING_TIMEOUT_MS + 1500});
    scenario.persist = true;
    persistentTarget(scenario);
    const startedAt = Date.now();
    try {
      emitDeferral(scenario);
      let tick = 0;
      while (Date.now() - startedAt < 5000 && scenario.failures.length === 0) {
        await settle(scenario, () => true);
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (Date.now() - startedAt > tick * 100) {
          tick += 1;
          await scenario.owner.checkTimeouts();
        }
      }
      scenario.persist = false;
      const durable = await scenario.owner.getOperation(OPERATION_ID);
      const at = scenario.ownerDeliveries.map((d) => d.at - startedAt);
      t.diagnostic(`${label}: ${durable.workflowStep} (${durable.errorMessage}) at ` +
        `${Date.now() - startedAt} ms, CREATEs ${at.length}, min gap ` +
        `${Math.min(...at.slice(1).map((v, i) => v - at[i]))} ms`);
      assert.deepEqual({step: durable.workflowStep, error: durable.errorMessage},
        {step: WORKFLOW_STEP.FAILED, error: DEFERRAL_MESSAGE}, label);
    } finally {
      scenario.persist = false;
      await shutdown(scenario);
    }
  }
});

test('(R7) a cache-only REMOVED exact-target row does not end a runtime-service ADD',
  async (t) => {
    const scenario = custodyScenario();
    try {
      scenario.servicesAnswer[SERVICES_READ] = {success: true, rows: []};
      scenario.owner.systemTableCache.upsert('services', servicesRow(ReplicaStatus.REMOVED));
      const after = await reconcileOnce(scenario);
      t.diagnostic(`R7: ${after.workflowStep} (${after.errorMessage ?? null})`);
      assert.equal(after.workflowStep, WORKFLOW_STEP.CREATING);
    } finally {
      await shutdown(scenario);
    }
  });

test('(w4b) the cache hold is a runtime-service rule: both cache readers still ' +
  'answer a partition\'s cache-only FAILED and REMOVED rows as they are', async (t) => {
  for (const cache of [ReplicaStatus.FAILED, ReplicaStatus.REMOVED]) {
    const scenario = custodyScenario({partition: true});
    try {
      scenario.servicesAnswer[SERVICES_READ] = {success: false, error: 'read unavailable'};
      scenario.owner.systemTableCache.upsert('services',
        servicesRow(cache, PARTITION_REPLICA_ID, PARTITION_ID));
      const operation = await scenario.owner.getOperation(OPERATION_ID);
      const owner = scenario.owner.workflowOwner;
      const read = {
        reconciled: await owner.getReconciledReplicaStatus(PARTITION_REPLICA_ID,
          PARTITION_ID, TARGET_NODE_ID, {entityType: operation.entityType}),
        progress: owner.getObservedOperationRowTargetProgressStatus(operation),
      };
      t.diagnostic(`partition cache-only ${cache}: ${JSON.stringify(read)}`);
      assert.deepEqual(read, {reconciled: cache, progress: cache});
    } finally {
      await shutdown(scenario);
    }
  }
});

test('(L3) a transition retry re-armed for another cause from a snapshot that ' +
  'already carries a deferral reason keeps none: the later timeout has the ' +
  'ordinary text', async (t) => {
  const scenario = custodyScenario();
  try {
    emitDeferral(scenario);
    await settle(scenario, () => graceArmed(scenario));
    const workflowOwner = scenario.owner.workflowOwner;
    const carrying = workflowOwner.getTransitionRetryOperationSnapshot(OPERATION_ID);
    const before = readLastDeferralReason(workflowOwner, OPERATION_ID);
    const otherCause = Object.assign(new Error('transport pressure'), {
      code: 'control_plane_pressure_degraded',
      errorCode: 'control_plane_pressure_degraded', deferRetry: true,
      retryAfterMs: HINT_MS * 2});
    const armed = workflowOwner.deferTransitionRetry(OPERATION_ID, otherCause,
      {boundary: 'resume', workflowStep: carrying.workflowStep,
        operationSnapshot: carrying});
    const after = readLastDeferralReason(workflowOwner, OPERATION_ID);
    const durable = await ownerTimeoutPass(scenario, creatingTimeoutPlusTick(scenario));
    t.diagnostic(`L3: ${JSON.stringify({before, armed, after, step: durable.workflowStep,
      error: durable.errorMessage})}`);
    assert.deepEqual({
      carried: typeof before, armed, after, step: durable.workflowStep,
      ordinaryText: TIMEOUT_TEXT.test(durable.errorMessage),
    }, {carried: 'string', armed: true, after: null, step: WORKFLOW_STEP.FAILED,
      ordinaryText: true});
  } finally {
    await shutdown(scenario);
  }
});
