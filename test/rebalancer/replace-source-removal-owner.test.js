import {OPERATION_RECONCILE_OUTCOME} from '../../src/rebalancer/operation-workflow-reconcile-outcome.js';
/**
 * Direct witnesses for the REPLACE source-removal owner (quest
 * replace-source-removal-owner, amendment-1 step 3: (iii) + (i) + D2).
 * Every case reads behaviour only through the coordinator's own entry points
 * and the witness replica double (its committed configuration moves only
 * when a case commits the removal):
 *   W1  the removal intent (STOPPING with its witness metadata) is durable
 *       before REMOVE_REPLICA leaves the owner;
 *   W2  C1: completion is refused while the witness still counts the source
 *       as a voter, and granted once the removal is committed;
 *   W3  AN11: an absence read below the intent's commit index is not a
 *       retirement, nor is one read from a witness below its participation
 *       gate (B12);
 *   W4  R-1f: a retired-but-still-voting source is re-driven through the
 *       witness once per changed level, never on a wake that changed nothing;
 *   W5  D2/P4: time passing the former 60 s / 300 s budgets fails nothing
 *       after the intent;
 *   W6  P6: target death - the source still a voter fails safely (source
 *       retained); an unreadable witness waits; an absent source completes;
 *   W7  step 0 + step 1: the waiting owner is woken by the node's consensus
 *       relay (a committed membership change), with no timer firing.
 */
import Database from 'better-sqlite3';
import {generateCreateTableSQL} from '../../src/bootstrap/system-table-schema-sql.js';
import {SERVICES_SCHEMA, SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {ControlPlaneSystemTableGateway} from
  '../../src/control-plane/control-plane-system-table-gateway.js';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {test} from '../../src/test-helpers/tap.js';
import {WORKFLOW_STEP} from '../../src/constants/index.js';
import {
  OperationType,
  ReplicaStatus,
} from '../../src/rebalancer/replica-status.js';
import {
  ReplicaOperationMessageType,
} from '../../src/rebalancer/replica-operation-constants.js';
import {
  TERMINAL_TRANSITION_REPAIR_CAUSE,
  armTerminalTransitionRepair,
} from '../../src/rebalancer/operation-workflow-terminal-transition-repair.js';
import {buildMockPolicyAuthorityWitness} from './test-helpers.js';
import {createPlacementBoundTestCoordinator} from './placement-bound-coordinator-fixture.js';
import {installServicesAuthorityFixture} from './operation-outcome-fixture.js';
import {
  createReplaceWitness,
  deliveredReplaceWitnessResponse,
} from './replace-witness-fixture.js';

const PARTITION_ID = 'users-p1';
const SOURCE_NODE_ID = 'seed-node';
const TARGET_NODE_ID = 'node-2';
const PEER_NODE_ID = 'node-3';
const SOURCE_REPLICA_ID = `${PARTITION_ID}-r1`;
const TARGET_REPLICA_ID = `${PARTITION_ID}-r2`;
const PEER_REPLICA_ID = `${PARTITION_ID}-r3`;
const INTENT_COMMIT_INDEX = 10;
// Cold-disk runtimeBuildProvenance() in startPlacementLedger() hashes src and
// production node_modules; lift TAP_TIMEOUT past the 30s default.
const CASE_TIMEOUT_MS = 120000;
// Past the former STOPPING step budget (60 s) and operation budget (300 s).
const LONG_AFTER_MS = 3_600_000;
const POST_INTENT_TARGET_DEATH = 'replace_target_dead_source_retained';

function targetRow(status) {
  return {
    service_id: TARGET_REPLICA_ID,
    replica_id: TARGET_REPLICA_ID,
    partition_id: PARTITION_ID,
    node_id: TARGET_NODE_ID,
    service_type: 'partition',
    status,
    raft_role: 'leader',
    address: `${TARGET_NODE_ID}/partition/${TARGET_REPLICA_ID}`,
    created_at: 1,
    updated_at: 1,
    state_entered_at: 1,
  };
}

function sourceRow(status) {
  return {
    service_id: SOURCE_REPLICA_ID,
    replica_id: SOURCE_REPLICA_ID,
    partition_id: PARTITION_ID,
    node_id: SOURCE_NODE_ID,
    service_type: 'partition',
    status,
    raft_role: 'follower',
    address: `${SOURCE_NODE_ID}/partition/${SOURCE_REPLICA_ID}`,
    created_at: 1,
    updated_at: 1,
    state_entered_at: 1,
  };
}

function parseSteps(row) {
  try {
    return JSON.parse(row?.steps_history || '[]');
  } catch {
    return [];
  }
}

function installCommittedServices(t, coordinator, initialRows) {
  const authority = new Database(':memory:');
  t.after(() => authority.close());
  authority.exec(generateCreateTableSQL(SERVICES_SCHEMA));
  const planner = new ControlPlaneSystemTableGateway();
  const serviceIds = new Set();
  const tableName = SYSTEM_TABLE_NAME.SERVICES;
  function commitServiceRow(row) {
    const mutation = serviceIds.has(row.service_id) ?
      {operation: 'update', tableName, whereClause: {service_id: row.service_id}, data: row} :
      {operation: 'insert', tableName, row};
    const {sql, params} = planner.buildSqlMutationPlan(mutation);
    const result = authority.prepare(sql).run(...params);
    if (result.changes !== 1) throw new Error(`uncommitted service fixture row: ${row.service_id}`);
    serviceIds.add(row.service_id);
    coordinator.systemTableCache.upsert(tableName, row);
  }
  initialRows.forEach(commitServiceRow);
  installServicesAuthorityFixture(coordinator.controlPlaneSystemTableGateway,
    (sql, params) => ({
      success: true,
      rows: authority.prepare(sql).all(...params),
      rowSetComplete: true,
      readAuthorityWitness: buildMockPolicyAuthorityWitness('services-p1'),
    }));
  return commitServiceRow;
}

async function createHarness(t, {
  witness = createReplaceWitness({leaderReplicaId: TARGET_REPLICA_ID}),
  sourceStatus = ReplicaStatus.ACTIVE,
  // Other members' own ports, by replica id (D2 target death): each answers
  // READ_REPLICA_MEMBERSHIP addressed to it.
  members = {},
} = {}) {
  const deliveries = [];
  const clock = {baseMs: null, offsetMs: 0};
  const now = () => (clock.baseMs ?? Date.now()) + clock.offsetMs;
  // Timers are held, never fired: every progress below is an entry point
  // the case drives or a wake the case emits.
  const heldTimers = [];
  let coordinator = null;
  const messageRouter = {
    async deliver(target, payload, options) {
      const member = members[payload?.replicaId];
      const answered = member ? member.answer(payload) :
        witness.answer(payload);
      if (answered) {
        return deliveredReplaceWitnessResponse(answered);
      }
      const operationId = payload?.operationId || null;
      deliveries.push({
        target,
        payload,
        options,
        // The durable row as it stands when the effect leaves the owner.
        durableRow: operationId ? (await coordinator.sqlQueryEngine.executeQuery(
          'SELECT * FROM replica_operations WHERE operation_id = ?', [operationId],
        )).rows[0] : null,
      });
      return buildDeliveryEnvelope({acknowledged: true}, {status: 'initiated',
        operationId, replicaId: payload?.replicaId, nodeId: options.targetNodeId});
    },
  };
  coordinator = await createPlacementBoundTestCoordinator({
    nodeId: SOURCE_NODE_ID,
    enableTimeouts: false,
    replaceWitness: false,
    messageRouter,
    setTimeoutFn(fn, delayMs) {
      const handle = {fn, delayMs, unref() {}};
      heldTimers.push(handle);
      return handle;
    },
    clearTimeoutFn(handle) {
      const index = heldTimers.indexOf(handle);
      if (index !== -1) heldTimers.splice(index, 1);
    },
    readinessFixture: {
      now,
      readNodeRows: () => [SOURCE_NODE_ID, TARGET_NODE_ID, PEER_NODE_ID].map(
        (nodeId) => ({
          node_id: nodeId,
          status: 'active',
          connection_state: 'ready',
          ready_lease_expires_at: now() + 60_000,
        }),
      ),
    },
  });
  clock.baseMs = Date.now();
  const owner = coordinator.workflowOwner;
  owner.timeSource = {now};
  const commitServiceRow = installCommittedServices(t, coordinator,
    [sourceRow(sourceStatus), targetRow(ReplicaStatus.ACTIVE)]);
  const operation = await coordinator.createOperation({
    type: OperationType.REPLACE,
    partitionId: PARTITION_ID,
    entityType: 'partition',
    entityId: PARTITION_ID,
    nodeId: TARGET_NODE_ID,
    sourceNodeId: SOURCE_NODE_ID,
    replicaId: SOURCE_REPLICA_ID,
  });
  operation.replicaId = TARGET_REPLICA_ID;
  operation.sourceReplicaId = SOURCE_REPLICA_ID;
  await coordinator.repository.persistOperationUpdate(operation);
  return {coordinator, owner, operation, witness, deliveries, clock, now,
    heldTimers, commitServiceRow};
}

function removalEffects(deliveries) {
  return deliveries.filter(({payload}) =>
    payload?.type === ReplicaOperationMessageType.REMOVE_REPLICA);
}

// SYNCING -> remove safety SAFE -> the removal-intent boundary.
async function driveToRemovalIntent(harness) {
  harness.operation.workflowStep = WORKFLOW_STEP.SYNCING;
  harness.operation.status = ReplicaStatus.SYNCING;
  // The SYNCING step is durable before its reconcile: the STOPPING
  // transition compare-and-swaps on it.
  await harness.coordinator.repository.persistOperationUpdate(
    harness.operation, {expectedWorkflowStep: WORKFLOW_STEP.PENDING});
  await harness.coordinator.reconcileSyncingOperation(harness.operation);
}

async function persistedOperation(harness) {
  return harness.coordinator.getOperation(harness.operation.operationId);
}

test('W1: the removal intent is durable before REMOVE_REPLICA is sent',
  {timeout: CASE_TIMEOUT_MS}, async (t) => {
    const harness = await createHarness(t);
    try {
      await driveToRemovalIntent(harness);
      const effects = removalEffects(harness.deliveries);
      t.equal(effects.length, 1, 'the source removal effect is sent once');
      const durableRow = effects[0]?.durableRow || {};
      t.equal(durableRow.workflow_step, WORKFLOW_STEP.STOPPING,
        'the durable row is already STOPPING when the effect leaves');
      const intent = parseSteps(durableRow).at(-1) || {};
      t.equal(intent.replaceRemovalIntent, true,
        'the STOPPING entry carries the removal intent');
      t.equal(intent.replaceWitnessCommitIndex, INTENT_COMMIT_INDEX,
        'the intent records the witness commit index it was read at');
      t.equal(intent.replaceWitnessReplicaId, TARGET_REPLICA_ID,
        'the intent names the witness replica');
    } finally {
      await harness.coordinator.shutdown();
    }
  });

test('W2 (C1): completion is refused while the witness counts the source ' +
  'as a voter, and granted once its removal is committed', async (t) => {
  const harness = await createHarness(t);
  try {
    await driveToRemovalIntent(harness);
    await harness.owner.completeOperation(harness.operation);
    t.equal((await persistedOperation(harness)).workflowStep,
      WORKFLOW_STEP.STOPPING,
      'a still-voting source does not complete the REPLACE');
    harness.witness.commitRemoval();
    await harness.owner.completeOperation(harness.operation);
    t.equal((await persistedOperation(harness)).workflowStep,
      WORKFLOW_STEP.REMOVED, 'the committed removal completes it');
  } finally {
    await harness.coordinator.shutdown();
  }
});

test('W3 (AN11): an absence read below the intent\'s commit index is not ' +
  'a retirement', async (t) => {
  const harness = await createHarness(t);
  try {
    await driveToRemovalIntent(harness);
    // A lagging witness: the source is absent in a configuration older than
    // the one the intent was recorded against.
    harness.witness.sourceVoter = false;
    harness.witness.commitIndex = INTENT_COMMIT_INDEX - 1;
    await harness.owner.completeOperation(harness.operation);
    t.equal((await persistedOperation(harness)).workflowStep,
      WORKFLOW_STEP.STOPPING, 'the stale absence completes nothing');
    // B12: an absence at or past C0 read from a witness still below its
    // participation gate (a replaying target's transient view) is no
    // retirement either.
    harness.witness.commitIndex = INTENT_COMMIT_INDEX + 1;
    harness.witness.gateOpen = false;
    await harness.owner.completeOperation(harness.operation);
    t.equal((await persistedOperation(harness)).workflowStep,
      WORKFLOW_STEP.STOPPING, 'a below-gate absence completes nothing');
    harness.witness.gateOpen = true;
    await harness.owner.completeOperation(harness.operation);
    t.equal((await persistedOperation(harness)).workflowStep,
      WORKFLOW_STEP.REMOVED, 'the current absence completes it');
  } finally {
    await harness.coordinator.shutdown();
  }
});

test('W4 (R-1f): a retired source still in the configuration is re-driven ' +
  'once per changed level, never on an unchanged wake', async (t) => {
  const harness = await createHarness(t, {sourceStatus: ReplicaStatus.FAILED});
  try {
    // A STOPPING row another writer left without an intent: the owner
    // records its intent (C0) from a fresh witness read first.
    harness.operation.workflowStep = WORKFLOW_STEP.STOPPING;
    harness.operation.status = ReplicaStatus.REMOVING;
    harness.operation.stepsHistory = [...harness.operation.stepsHistory,
      {step: WORKFLOW_STEP.STOPPING, timestamp: harness.now()}];
    await harness.coordinator.repository.persistOperationUpdate(
      harness.operation);
    await harness.coordinator.reconcileOperationLifecycle(harness.operation);
    t.equal(parseSteps(harness.coordinator.repository
      .getReplicaOperationRowFromCache(harness.operation.operationId))
      .find((entry) => entry?.replaceRemovalIntent === true)
      ?.replaceWitnessCommitIndex, INTENT_COMMIT_INDEX,
    'the adopted intent records C0 from the fresh witness read');
    t.equal(harness.witness.retirements.length, 1,
      'REMOVE_PEER of the source is proposed through the witness');
    t.equal(harness.witness.retirements[0]?.sourceReplicaId,
      SOURCE_REPLICA_ID, 'the proposal names the source');
    await harness.coordinator.reconcileOperationLifecycle(harness.operation);
    t.equal(harness.witness.retirements.length, 1,
      'a wake with the same leader, term and membership proposes nothing');
    harness.witness.term += 1;
    await harness.coordinator.reconcileOperationLifecycle(harness.operation);
    t.equal(harness.witness.retirements.length, 2,
      'a term change (a proposal it may have dropped) re-drives once');
    t.equal(removalEffects(harness.deliveries).length, 0,
      'the failed source is sent no REMOVE_REPLICA');
    harness.witness.commitRemoval();
    await harness.coordinator.reconcileOperationLifecycle(harness.operation);
    t.equal((await persistedOperation(harness)).workflowStep,
      WORKFLOW_STEP.REMOVED, 'the committed removal completes it');
  } finally {
    await harness.coordinator.shutdown();
  }
});

test('W5 (D2/P4): time past the former budgets fails nothing after the ' +
  'removal intent', async (t) => {
  const harness = await createHarness(t);
  try {
    await driveToRemovalIntent(harness);
    harness.clock.offsetMs = LONG_AFTER_MS;
    await harness.owner.checkTimeouts();
    await harness.owner.checkTimeouts();
    const persisted = await persistedOperation(harness);
    t.equal(persisted.workflowStep, WORKFLOW_STEP.STOPPING,
      'the REPLACE is still waiting on its source removal');
    t.notOk(harness.coordinator.repository.isOperationTerminal(persisted),
      'no timer reached a terminal');
    harness.witness.commitRemoval();
    await harness.coordinator.reconcileOperationLifecycle(harness.operation);
    t.equal((await persistedOperation(harness)).workflowStep,
      WORKFLOW_STEP.REMOVED, 'the committed removal still completes it');
  } finally {
    await harness.coordinator.shutdown();
  }
});

test('W5b (D2): the exempt REPLACE budget check reports no ' +
  'wait_bound_spent (as at base, it only records its diagnostic)', async (t) => {
  const harness = await createHarness(t);
  try {
    await driveToRemovalIntent(harness);
    const lines = [];
    const owner = harness.owner;
    owner.logger = {
      error: (message, context) => lines.push({level: 'error', context}),
      warn: (message) => lines.push({level: 'warn', message}),
      info: (message) => lines.push({level: 'info', message}),
      debug: () => {},
    };
    // Reach the budget check itself: no retry grace, no observed progress.
    owner.hasActiveTransitionRetryGrace = () => false;
    owner.reconcileOperationLifecycle = async () => OPERATION_RECONCILE_OUTCOME.WAITING;
    const operation = await persistedOperation(harness);
    t.equal(operation.workflowStep, WORKFLOW_STEP.STOPPING,
      'the REPLACE waits at STOPPING (a time-exempt owner phase)');

    await owner.reconcileTimeoutOperation(operation,
      harness.now() + LONG_AFTER_MS);

    t.equal(lines.filter((line) =>
      line.context?.event === 'wait_bound_spent').length, 0,
    'a diagnostic-only budget is not a bound: no wait_bound_spent');
    t.equal(lines.filter((line) => line.level === 'error').length, 0,
      'and no ERROR at all');
    t.notOk(harness.coordinator.repository.isOperationTerminal(
      await persistedOperation(harness)), 'and nothing is failed');
  } finally {
    await harness.coordinator.shutdown();
  }
});

test('W6 (P6): target death after the intent', async (t) => {
  await t.test('the source still a voter: FAILED, the source retained',
    async (t) => {
      const harness = await createHarness(t);
      try {
        await driveToRemovalIntent(harness);
        harness.commitServiceRow(targetRow(ReplicaStatus.FAILED));
        await harness.coordinator.reconcileOperationLifecycle(
          harness.operation);
        const persisted = await persistedOperation(harness);
        t.equal(persisted.workflowStep, WORKFLOW_STEP.FAILED,
          'the premise changed: the REPLACE fails');
        t.match(String(persisted.errorMessage || ''),
          POST_INTENT_TARGET_DEATH, 'the one admitted post-intent failure');
        t.equal(harness.witness.retirements.length, 0,
          'the source is not taken out of the configuration');
      } finally {
        await harness.coordinator.shutdown();
      }
    });
  await t.test('the witness unreadable: the REPLACE waits', async (t) => {
    const harness = await createHarness(t);
    try {
      await driveToRemovalIntent(harness);
      harness.commitServiceRow(targetRow(ReplicaStatus.FAILED));
      harness.witness.available = false;
      await harness.coordinator.reconcileOperationLifecycle(harness.operation);
      harness.clock.offsetMs = LONG_AFTER_MS;
      await harness.owner.checkTimeouts();
      const persisted = await persistedOperation(harness);
      t.equal(persisted.workflowStep, WORKFLOW_STEP.STOPPING,
        'nothing is concluded from an unreadable configuration');
    } finally {
      await harness.coordinator.shutdown();
    }
  });
  await t.test('the source already absent: completed, no rollback',
    async (t) => {
      const harness = await createHarness(t);
      try {
        await driveToRemovalIntent(harness);
        harness.witness.commitRemoval();
        harness.commitServiceRow(targetRow(ReplicaStatus.FAILED));
        await harness.coordinator.reconcileOperationLifecycle(
          harness.operation);
        t.equal((await persistedOperation(harness)).workflowStep,
          WORKFLOW_STEP.REMOVED, 'the committed removal stands');
      } finally {
        await harness.coordinator.shutdown();
      }
    });
});

const MAX_WAKE_TURNS = 200;

async function settleTurns(until) {
  for (let turn = 0; turn < MAX_WAKE_TURNS && !await until(); turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  return until();
}

test('W7: a committed membership change relayed by the node wakes the ' +
  'waiting owner, which completes with no timer firing', async (t) => {
  const listeners = new Set();
  const relay = {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const harness = await createHarness(t);
  try {
    harness.coordinator.attachReplicaConsensusEvents(relay);
    t.equal(listeners.size, 1, 'the owner holds one relay subscription');
    await driveToRemovalIntent(harness);
    t.equal((await persistedOperation(harness)).workflowStep,
      WORKFLOW_STEP.STOPPING, 'the owner waits on the source removal');
    harness.witness.commitRemoval();
    // Control: the commit alone, unannounced, moves nothing (no polling).
    t.notOk(await settleTurns(async () =>
      (await persistedOperation(harness)).workflowStep ===
        WORKFLOW_STEP.REMOVED), 'no wake, no completion');
    for (const listener of [...listeners]) {
      listener({
        partitionId: PARTITION_ID,
        replicaId: TARGET_REPLICA_ID,
        confState: {voters: ['2', '3'], votersOutgoing: []},
        commitIndex: harness.witness.commitIndex,
      });
    }
    const completed = await settleTurns(async () =>
      (await persistedOperation(harness)).workflowStep ===
        WORKFLOW_STEP.REMOVED);
    t.ok(completed, 'the relayed change completed the REPLACE');
  } finally {
    await harness.coordinator.shutdown();
  }
});

// A durable write of replica_operations that honours an expected-step CAS
// (WHERE workflow_step = ?), as the production store does, on both write
// routes (the gateway mutation and its SQL fallback).
function enforceDurableStepCas(harness) {
  const repository = harness.coordinator.repository;
  const casHolds = (operationId, expectedStep) => {
    const row = repository.getReplicaOperationRowFromCache?.(operationId);
    return !row || row.workflow_step === expectedStep;
  };
  const gateway = harness.coordinator.controlPlaneSystemTableGateway;
  const baseSubmit = gateway.submitMutation.bind(gateway);
  gateway.submitMutation = async (mutation, options) => {
    const expectedStep = mutation?.whereClause?.workflow_step;
    const operationId = mutation?.whereClause?.operation_id;
    if (typeof expectedStep === 'string' && operationId &&
        !casHolds(operationId, expectedStep)) {
      return {success: true, partitionResult: {affectedRows: 0}};
    }
    return baseSubmit(mutation, options);
  };
  const engine = harness.coordinator.sqlQueryEngine;
  const baseExecute = engine.executeQuery.bind(engine);
  engine.executeQuery = async (sql, params, options) => {
    if (typeof sql === 'string' && sql.includes('UPDATE replica_operations') &&
        sql.includes('AND workflow_step = ?') &&
        !casHolds(params.at(-2), params.at(-1))) {
      return {success: true, affectedRows: 0, changes: 0};
    }
    return baseExecute(sql, params, options);
  };
}

function staleActiveCopy(operation) {
  return {
    ...operation,
    workflowStep: WORKFLOW_STEP.ACTIVE,
    status: ReplicaStatus.ACTIVE,
    stepsHistory: operation.stepsHistory.filter((entry) =>
      entry?.step !== WORKFLOW_STEP.STOPPING),
  };
}

test('W8 (D2 boundary is durable): a stale in-memory copy cannot FAIL a ' +
  'REPLACE past its durable removal intent', async (t) => {
  const harness = await createHarness(t);
  try {
    await driveToRemovalIntent(harness);
    enforceDurableStepCas(harness);
    t.equal((await persistedOperation(harness)).workflowStep,
      WORKFLOW_STEP.STOPPING, 'the intent is durable');
    // A caller still holding the pre-intent (ACTIVE) copy.
    await harness.owner.failOperation(
      staleActiveCopy(harness.operation), 'Timeout in ACTIVE step');
    t.equal((await persistedOperation(harness)).workflowStep,
      WORKFLOW_STEP.STOPPING,
      'the refusal reads the durable step, not the caller\'s copy');
    // The copy's durable read also lags (it read ACTIVE before the intent
    // landed): the terminal write itself is a CAS on that step.
    const repository = harness.coordinator.repository;
    const baseRead = repository.queryReplicaOperationPersistenceAuthorityOperation
      .bind(repository);
    repository.queryReplicaOperationPersistenceAuthorityOperation =
      async (operation, options) => {
        const read = await baseRead(operation, options);
        return read ? staleActiveCopy(read) : read;
      };
    await harness.owner.failOperation(
      staleActiveCopy(harness.operation), 'Timeout in ACTIVE step');
    repository.queryReplicaOperationPersistenceAuthorityOperation = baseRead;
    t.equal((await persistedOperation(harness)).workflowStep,
      WORKFLOW_STEP.STOPPING,
      'the FAILED write is a CAS on the step it was admitted against');
    harness.witness.commitRemoval();
    await harness.coordinator.reconcileOperationLifecycle(
      await persistedOperation(harness));
    t.equal((await persistedOperation(harness)).workflowStep,
      WORKFLOW_STEP.REMOVED, 'the owner still completes it');
  } finally {
    await harness.coordinator.shutdown();
  }
});

async function fireHeldTimers(harness) {
  for (const handle of harness.heldTimers.splice(0)) {
    await handle.fn();
  }
}

test('W9 (R11/A11.1): the terminal-transition repair is not a second route ' +
  'to a REPLACE terminal', async (t) => {
  await t.test('a retained REMOVED is re-decided by R-1a before it is ' +
    're-asserted', async (t) => {
    const harness = await createHarness(t);
    try {
      await driveToRemovalIntent(harness);
      const persisted = await persistedOperation(harness);
      // A REMOVED projection held for repair while the source is still a
      // committed voter on the witness.
      armTerminalTransitionRepair(harness.owner, {
        ...persisted,
        workflowStep: WORKFLOW_STEP.REMOVED,
        status: ReplicaStatus.REMOVED,
        completedAt: harness.now(),
      }, TERMINAL_TRANSITION_REPAIR_CAUSE.PERSIST_NOT_COMMITTED);
      await fireHeldTimers(harness);
      t.equal((await persistedOperation(harness)).workflowStep,
        WORKFLOW_STEP.STOPPING, 'the repair writes no REMOVED while the ' +
          'source is a voter');
      t.ok(harness.owner.terminalTransitionRepairStateByOperationId.has(
        harness.operation.operationId), 'refused persistence remains owned without releasing debt');
    } finally {
      await harness.coordinator.shutdown();
    }
  });
  await t.test('a refused FAILED is not re-asserted past the durable intent',
    async (t) => {
      const harness = await createHarness(t);
      try {
        await driveToRemovalIntent(harness);
        enforceDurableStepCas(harness);
        const repository = harness.coordinator.repository;
        const baseRead = repository
          .queryReplicaOperationPersistenceAuthorityOperation.bind(repository);
        repository.queryReplicaOperationPersistenceAuthorityOperation =
          async (operation, options) => {
            const read = await baseRead(operation, options);
            return read ? staleActiveCopy(read) : read;
          };
        await harness.owner.failOperation(
          staleActiveCopy(harness.operation), 'Timeout in ACTIVE step');
        repository.queryReplicaOperationPersistenceAuthorityOperation = baseRead;
        await fireHeldTimers(harness);
        await fireHeldTimers(harness);
        t.equal((await persistedOperation(harness)).workflowStep,
          WORKFLOW_STEP.STOPPING, 'no repair write crossed the intent');
      } finally {
        await harness.coordinator.shutdown();
      }
    });
});

test('W10 (C0): the removal intent\'s witness commit index is recorded at ' +
  'the first intent write and preserved; never re-derived as 0',
async (t) => {
  const harness = await createHarness(t);
  try {
    await driveToRemovalIntent(harness);
    const recorded = await persistedOperation(harness);
    // Another writer's STOPPING (no intent metadata) is what the durable
    // row holds when this owner's own intent write lands idempotently.
    const bareStopping = {
      ...recorded,
      stepsHistory: recorded.stepsHistory.map((entry) =>
        entry?.step === WORKFLOW_STEP.STOPPING ?
          {step: entry.step, timestamp: entry.timestamp} : entry),
    };
    await harness.coordinator.repository.persistOperationUpdate(bareStopping);
    enforceDurableStepCas(harness);
    const stale = staleActiveCopy(recorded);
    t.ok(await harness.owner.persistReplaceRemovalIntent(stale, {
      replaceRemovalIntent: true,
      replaceWitnessReplicaId: TARGET_REPLICA_ID,
      replaceWitnessNodeId: TARGET_NODE_ID,
      replaceWitnessCommitIndex: INTENT_COMMIT_INDEX,
      replaceSourceUnreachable: false,
    }), 'the intent is durable (idempotently)');
    const durable = await persistedOperation(harness);
    const intent = parseStepsFromOperation(durable).find((entry) =>
      entry?.replaceRemovalIntent === true);
    t.equal(intent?.replaceWitnessCommitIndex, INTENT_COMMIT_INDEX,
      'the idempotent intent write still records C0 durably');
    // A second intent write never replaces the first C0.
    await harness.owner.persistReplaceRemovalIntent(staleActiveCopy(durable), {
      replaceRemovalIntent: true,
      replaceWitnessCommitIndex: INTENT_COMMIT_INDEX + 5,
    });
    const again = parseStepsFromOperation(await persistedOperation(harness))
      .filter((entry) => entry?.replaceRemovalIntent === true);
    t.same(again.map((entry) => entry.replaceWitnessCommitIndex),
      [INTENT_COMMIT_INDEX], 'the first C0 is preserved');
    // AN11 on the preserved C0: a lagging absence completes nothing.
    harness.witness.sourceVoter = false;
    harness.witness.commitIndex = INTENT_COMMIT_INDEX - 1;
    await harness.coordinator.reconcileOperationLifecycle(
      await persistedOperation(harness));
    t.equal((await persistedOperation(harness)).workflowStep,
      WORKFLOW_STEP.STOPPING, 'an absence below C0 is not a retirement');
  } finally {
    await harness.coordinator.shutdown();
  }
});

function parseStepsFromOperation(operation) {
  return Array.isArray(operation?.stepsHistory) ? operation.stepsHistory : [];
}

// D2 / P6: target death is decided from committed membership, never by
// elapsed time and never by waiting forever for the dead target to answer.
// The source's own port is the surviving member read here.
async function targetDeathOutcome(t, {targetStatus, sourceMember,
  afterIntent = true}) {
  const witness = createReplaceWitness({leaderReplicaId: TARGET_REPLICA_ID});
  const members = sourceMember ? {[SOURCE_REPLICA_ID]: sourceMember} : {};
  const harness = await createHarness(t, {witness, members});
  try {
    if (afterIntent) {
      await driveToRemovalIntent(harness);
    } else {
      harness.operation.workflowStep = WORKFLOW_STEP.ACTIVE;
      harness.operation.status = ReplicaStatus.ACTIVE;
      await harness.coordinator.repository.persistOperationUpdate(
        harness.operation);
    }
    const effectsBefore = removalEffects(harness.deliveries).length;
    witness.available = false;
    harness.commitServiceRow(targetRow(targetStatus));
    await harness.coordinator.reconcileOperationLifecycle(
      await persistedOperation(harness));
    const persisted = await persistedOperation(harness);
    return {
      workflowStep: persisted.workflowStep,
      errorMessage: String(persisted.errorMessage || ''),
      newEffects: removalEffects(harness.deliveries).length - effectsBefore,
      retirements: witness.retirements.length,
    };
  } finally {
    await harness.coordinator.shutdown();
  }
}

function sourceMemberSaying(sourceVoter) {
  return createReplaceWitness({leaderReplicaId: SOURCE_REPLICA_ID,
    sourceVoter, commitIndex: INTENT_COMMIT_INDEX + 1});
}

test('W11 (D2/P6): target death after the intent is decided from committed ' +
  'membership', async (t) => {
  for (const targetStatus of [ReplicaStatus.FAILED, ReplicaStatus.REMOVED]) {
    const retained = await targetDeathOutcome(t, {targetStatus,
      sourceMember: sourceMemberSaying(true)});
    t.equal(retained.workflowStep, WORKFLOW_STEP.FAILED,
      `target ${targetStatus}, source still a voter: FAILED`);
    t.match(retained.errorMessage, POST_INTENT_TARGET_DEATH,
      `target ${targetStatus}: the source is retained`);
    t.equal(retained.retirements, 0,
      `target ${targetStatus}: no removal is proposed`);
    const removed = await targetDeathOutcome(t, {targetStatus,
      sourceMember: sourceMemberSaying(false)});
    t.equal(removed.workflowStep, WORKFLOW_STEP.REMOVED,
      `target ${targetStatus}, source already absent: completed, no ` +
        'rollback');
  }
  const unknowable = await targetDeathOutcome(t, {
    targetStatus: ReplicaStatus.FAILED, sourceMember: null});
  t.equal(unknowable.workflowStep, WORKFLOW_STEP.STOPPING,
    'no member can be read: nothing is concluded (waits visibly)');
});

test('W12 (D2 pre-effect): target death before the intent fails the ' +
  'REPLACE with the source retained and no removal effect', async (t) => {
  for (const targetStatus of [ReplicaStatus.FAILED, ReplicaStatus.REMOVED]) {
    const outcome = await targetDeathOutcome(t, {targetStatus,
      sourceMember: sourceMemberSaying(true), afterIntent: false});
    t.equal(outcome.workflowStep, WORKFLOW_STEP.FAILED,
      `target ${targetStatus} before the intent: FAILED`);
    t.equal(outcome.newEffects, 0,
      `target ${targetStatus}: the source is sent no removal`);
  }
});

// BR12: an operation copy the owner holds only as a deferred-visibility
// snapshot (the authoritative read deferred; the copy is the previous
// snapshot) is not grounds for an effect: the removal effect and the
// handoff both WAIT on it, and a fresh read proceeds.
async function deferredSnapshotOf(harness) {
  const fresh = await persistedOperation(harness);
  return harness.owner.resolveDeferredRetryVisibleOperation(
    {operation: null, deferredOutcome: {reasonCode: 'visibility_deferred'}},
    fresh);
}

test('W13 (BR12): a deferred-visibility snapshot waits at the removal ' +
  'effect boundary', async (t) => {
  const harness = await createHarness(t);
  try {
    harness.operation.workflowStep = WORKFLOW_STEP.ACTIVE;
    harness.operation.status = ReplicaStatus.ACTIVE;
    await harness.coordinator.repository.persistOperationUpdate(
      harness.operation);
    await harness.coordinator.executeOperation(
      await deferredSnapshotOf(harness));
    t.equal(removalEffects(harness.deliveries).length, 0,
      'no REMOVE_REPLICA leaves on a deferred snapshot');
    await harness.coordinator.executeOperation(
      await persistedOperation(harness));
    t.equal(removalEffects(harness.deliveries).length, 1,
      'control: a fresh read of the same state sends the effect');
  } finally {
    await harness.coordinator.shutdown();
  }
});

// F1 (committed-read amendment, owner ruling 2026-09-26): the completion
// authority is the group's leader-answered CURRENT committed configuration,
// reached through the witness read (one redirect from the target to the
// leader it names). The target's own view is never the verdict.
function peerRow() {
  return {...targetRow(ReplicaStatus.ACTIVE), service_id: PEER_REPLICA_ID,
    replica_id: PEER_REPLICA_ID, node_id: PEER_NODE_ID, raft_role: 'leader',
    address: `${PEER_NODE_ID}/partition/${PEER_REPLICA_ID}`};
}

async function completionAfterTargetSeesAbsence(harness, leaderReplicaId) {
  await driveToRemovalIntent(harness);
  // The target has applied the removal (its own view: the source absent) and
  // names who it thinks leads.
  harness.witness.commitRemoval();
  harness.witness.leaderReplicaId = leaderReplicaId;
  await harness.owner.completeOperation(await persistedOperation(harness));
  await harness.coordinator.reconcileOperationLifecycle(
    await persistedOperation(harness));
  return persistedOperation(harness);
}

test('W14 (F1): the leader-answered committed configuration decides ' +
  'completion; an unknown, unreachable or non-leading answer waits', async (t) => {
  await t.test('no leader known: WAIT, nothing written', async (t) => {
    const harness = await createHarness(t);
    try {
      const persisted = await completionAfterTargetSeesAbsence(harness, null);
      t.equal(persisted.workflowStep, WORKFLOW_STEP.STOPPING,
        'the target\'s own absence is not the verdict');
    } finally {
      await harness.coordinator.shutdown();
    }
  });
  await t.test('the named leader unreachable (no route): WAIT', async (t) => {
    const harness = await createHarness(t);
    try {
      const persisted = await completionAfterTargetSeesAbsence(harness,
        PEER_REPLICA_ID);
      t.equal(persisted.workflowStep, WORKFLOW_STEP.STOPPING,
        'nothing is concluded without the leader\'s answer');
    } finally {
      await harness.coordinator.shutdown();
    }
  });
  await t.test('the redirect answers NOT_LEADER: WAIT (one redirect only)',
    async (t) => {
      const elsewhere = createReplaceWitness({
        leaderReplicaId: SOURCE_REPLICA_ID, sourceVoter: false,
        commitIndex: INTENT_COMMIT_INDEX + 5});
      const harness = await createHarness(t, {
        members: {[PEER_REPLICA_ID]: elsewhere}});
      try {
        harness.commitServiceRow(peerRow());
        const persisted = await completionAfterTargetSeesAbsence(harness,
          PEER_REPLICA_ID);
        t.equal(persisted.workflowStep, WORKFLOW_STEP.STOPPING,
          'a redirected answer from a non-leader decides nothing');
      } finally {
        await harness.coordinator.shutdown();
      }
    });
  await t.test('the leader still holds the source (re-admitted): ' +
    'STILL_VOTER and R-1f re-drives; its absence then completes', async (t) => {
    const leader = createReplaceWitness({leaderReplicaId: PEER_REPLICA_ID,
      sourceVoter: true, commitIndex: INTENT_COMMIT_INDEX + 5});
    const harness = await createHarness(t, {
      members: {[PEER_REPLICA_ID]: leader},
      sourceStatus: ReplicaStatus.FAILED});
    try {
      harness.commitServiceRow(peerRow());
      const persisted = await completionAfterTargetSeesAbsence(harness,
        PEER_REPLICA_ID);
      t.equal(persisted.workflowStep, WORKFLOW_STEP.STOPPING,
        'the leader\'s configuration holds the source: no completion');
      t.ok(harness.witness.retirements.length +
        leader.retirements.length >= 1,
      'the removal is re-driven');
      leader.commitRemoval();
      await harness.coordinator.reconcileOperationLifecycle(
        await persistedOperation(harness));
      t.equal((await persistedOperation(harness)).workflowStep,
        WORKFLOW_STEP.REMOVED, 'the leader\'s committed absence completes it');
    } finally {
      await harness.coordinator.shutdown();
    }
  });
});

test('W15 (F-3, O1 round 2): an absence in a configuration applied below ' +
  'the answer\'s commit index is not a retirement', async (t) => {
  const harness = await createHarness(t, {witness: createReplaceWitness({
    leaderReplicaId: TARGET_REPLICA_ID, appliedLag: 1})});
  try {
    await driveToRemovalIntent(harness);
    // The leader committed one more conf entry than it applied (an ADD held
    // by persistence admission): its applied configuration may miss a
    // committed voter, so its absence decides nothing.
    harness.witness.sourceVoter = false;
    harness.witness.commitIndex = INTENT_COMMIT_INDEX + 1;
    await harness.owner.completeOperation(harness.operation);
    t.equal((await persistedOperation(harness)).workflowStep,
      WORKFLOW_STEP.STOPPING, 'the lagging applied configuration completes ' +
        'nothing');
    harness.witness.appliedLag = 0;
    await harness.owner.completeOperation(harness.operation);
    t.equal((await persistedOperation(harness)).workflowStep,
      WORKFLOW_STEP.REMOVED, 'applied at the commit index, the absence ' +
        'completes it');
  } finally {
    await harness.coordinator.shutdown();
  }
});

test('ensureReplaceRemovalIntentRecorded transitions non-terminal pre-STOPPING durable row to STOPPING with intent',
  async (t) => {
    const harness = await createHarness(t);
    try {
      const initialDurable = await persistedOperation(harness);
      t.equal(initialDurable.workflowStep, WORKFLOW_STEP.PENDING,
        'durable row starts at pre-STOPPING step PENDING');

      harness.operation.workflowStep = WORKFLOW_STEP.ACTIVE;
      const stepMetadata = {
        replaceRemovalIntent: true,
        replaceWitnessCommitIndex: INTENT_COMMIT_INDEX,
        replaceWitnessReplicaId: TARGET_REPLICA_ID,
      };

      const recorded = await harness.owner.ensureReplaceRemovalIntentRecorded(
        harness.operation,
        stepMetadata,
      );
      t.equal(recorded, true,
        'transition to STOPPING succeeds from pre-STOPPING durable row');

      const updatedDurable = await persistedOperation(harness);
      t.equal(updatedDurable.workflowStep, WORKFLOW_STEP.STOPPING,
        'durable row transitioned to STOPPING');
      const latestStep = updatedDurable.stepsHistory?.at(-1) || {};
      t.equal(latestStep.replaceRemovalIntent, true,
        'removal intent recorded on durable STOPPING step');
      t.equal(latestStep.replaceWitnessCommitIndex, INTENT_COMMIT_INDEX,
        'witness commit index recorded');

      const recordedAgain = await harness.owner.ensureReplaceRemovalIntentRecorded(
        harness.operation,
        stepMetadata,
      );
      t.equal(recordedAgain, true, 'idempotent call returns true');

      // A REMOVED row's status is ReplicaStatus.REMOVED (there is no
      // COMPLETED status; an undefined status is no row the schema holds).
      updatedDurable.workflowStep = WORKFLOW_STEP.REMOVED;
      updatedDurable.status = ReplicaStatus.REMOVED;
      await harness.coordinator.repository.persistOperationUpdate(
        updatedDurable,
        {requireDurable: false},
      );
      const terminalResult = await harness.owner.ensureReplaceRemovalIntentRecorded(
        harness.operation,
        stepMetadata,
      );
      t.equal(terminalResult, false, 'terminal durable row refuses transition');
    } finally {
      await harness.coordinator.shutdown();
    }
  },
);
