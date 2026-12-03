import {test} from '../../src/test-helpers/tap.js';
import {OperationType, ReplicaStatus, createOperationAt} from
  '../../src/rebalancer/replica-status.js';
import {WORKFLOW_STEP} from '../../src/constants/workflow.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {INITIAL_PARTITION_IDS, SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {createNodeHosts} from '../integration/membership-consistency-integration-test-helpers.js';
import {
  buildSuccessorReplaceIntentIdentity,
} from '../../src/rebalancer/rebalance-replace-intent-identity.js';
import {
  buildMockPolicyAuthorityWitness,
  createCoordinatorSqlStore,
  createTestCoordinator,
  withAuthoritativeReadDefaults,
} from './test-helpers.js';
import {engineCommittedWriteAnswer} from '../test-helpers/committed-write-answer.js';

const REPLACE = 'REPLACE';
const PENDING = 'PENDING';
const FAILED = 'FAILED';
const PARTITION_ID = 'sql_transactions-p1';
const SOURCE_REPLICA_ID = `${PARTITION_ID}-r2`;
const INSERT_OBSERVATION_DEADLINE_MS = 2_000;
const LEDGER_TABLE_NAME = SYSTEM_TABLE_NAME.REPLICA_OPERATIONS;
const LEDGER_PARTITION_ID = INITIAL_PARTITION_IDS[LEDGER_TABLE_NAME];

function createSharedOperationGateway() {
  const operations = new Map();
  const reservations = new Map();
  let readable = true;

  function read(tableName, sql, params = []) {
    if (!readable) {
      return {success: true, rows: [], rowSetComplete: true};
    }
    if (tableName === 'storage_reservations') {
      const row = reservations.get(params[0]);
      return {success: true, rows: row ? [row] : [], rowSetComplete: true};
    }
    if (sql.includes('operation_id = ?')) {
      const row = operations.get(params[0]);
      return {success: true, rows: row ? [row] : [], rowSetComplete: true};
    }
    return {success: true, rows: Array.from(operations.values()), rowSetComplete: true};
  }

  return {
    operations,
    reservations,
    setReadable(value) {
      readable = value === true;
    },
    cdcIntegrationService: {
      insertSystemTableRow: async () => ({success: true}),
      updateSystemTableRow: async () => ({success: true}),
    },
    readAuthoritativeRows: async (tableName, sql, params, options) =>
      withAuthoritativeReadDefaults(tableName, read(tableName, sql, params), options),
    readRows: async (tableName, sql, params) => read(tableName, sql, params),
    executeQuery: async (sql, params) => read(null, sql, params),
    async submitMutation(mutation) {
      if (mutation?.tableName !== 'replica_operations') {
        return {success: true, partitionResult: {affectedRows: 1}};
      }
      const operationId = mutation.row.operation_id;
      if (operations.has(operationId)) {
        return {success: true, partitionResult: {affectedRows: 0}};
      }
      operations.set(operationId, {...mutation.row});
      return {success: true, partitionResult: {affectedRows: 1}};
    },
  };
}

function createBarrier(parties) {
  let arrivals = 0;
  let release;
  const released = new Promise((resolve) => {
    release = resolve;
  });
  return async () => {
    arrivals++;
    if (arrivals === parties) {
      release();
    }
    await released;
    return null;
  };
}

function configureCoordinator(coordinator, options = {}) {
  const counters = {reservations: 0};
  coordinator.isPlacementAdmissionManagedEntityType = () => false;
  coordinator.assertLocalControlPlaneMutationReady = () => {};
  coordinator.runOperationLedgerInterlockAccountedCreate = async (_move, create) =>
    create();
  coordinator.getRetiredReplaceSourceMoveSafetyError = async () => null;
  coordinator.queryExistingInFlightOperation = options.queryExisting ||
    (async () => null);
  coordinator.ensurePriorityControlPlaneRemoveLaneAvailable = async () => {};
  coordinator.ensureEntityAddLikeCreateLaneAvailable = async () => {};
  coordinator.ensureCriticalPartitionCreateLaneAvailable = async () => {};
  coordinator.ensureCreateTopologyGuardAllowed = async () => {};
  coordinator.shouldEnforceConcurrentOperationBudget = () => false;
  coordinator.ensureProvisioningAdmissionAllowed = async () => {};
  coordinator.buildOperationBootstrapTopology = () => null;
  coordinator.createReservationForOperation = async (operation) => {
    if (options.gateway.reservations.has(operation.operationId)) {
      return {outcome: 'already_active'};
    }
    options.gateway.reservations.set(operation.operationId, {
      operation_id: operation.operationId,
      status: 'active',
    });
    counters.reservations++;
    return {outcome: 'created'};
  };
  coordinator.queryShutdownIncompleteOperations = async () => [];
  return counters;
}

function createCoordinator(nodeId, gateway, options = {}) {
  const coordinator = createTestCoordinator({
    nodeId,
    controlPlaneSystemTableGateway: gateway,
    enableTimeouts: false,
  });
  return {
    coordinator,
    counters: configureCoordinator(coordinator, {...options, gateway}),
  };
}

function buildMove(targetNodeId, overrides = {}) {
  return {
    type: REPLACE,
    partitionId: PARTITION_ID,
    entityType: 'partition',
    entityId: PARTITION_ID,
    nodeId: targetNodeId,
    sourceNodeId: 'source-node',
    replicaId: SOURCE_REPLICA_ID,
    enforceConcurrentOperationBudget: true,
    ...overrides,
  };
}

test('coordinator-managed REPLACE creation has one durable cluster-wide identity', async (t) => {
  const gateway = createSharedOperationGateway();
  const queryBarrier = createBarrier(2);
  const left = createCoordinator('creator-left', gateway, {
    queryExisting: queryBarrier,
  });
  const right = createCoordinator('creator-right', gateway, {
    queryExisting: queryBarrier,
  });
  t.teardown(async () => {
    await left.coordinator.shutdown();
    await right.coordinator.shutdown();
  });

  const move = buildMove('target-node');
  const [leftOperation, rightOperation] = await Promise.all([
    left.coordinator.createOperation(move),
    right.coordinator.createOperation(move),
  ]);

  t.equal(leftOperation.operationId, rightOperation.operationId,
    'both coordinators converge on one operation identity');
  t.equal(leftOperation.replicaId, rightOperation.replicaId,
    'both coordinators converge on one target replica identity');
  t.equal(gateway.operations.size, 1, 'one replica_operations row is durable');
  t.equal(left.coordinator.stats.operationsCreated +
    right.coordinator.stats.operationsCreated, 1,
  'only the insert winner records operation creation');
  t.equal(left.counters.reservations + right.counters.reservations, 1,
    'only the insert winner creates a reservation');
});

test('a terminal deterministic REPLACE advances one durable generation', async (t) => {
  const gateway = createSharedOperationGateway();
  const first = createCoordinator('creator-first', gateway);
  const retry = createCoordinator('creator-retry', gateway);
  t.teardown(async () => {
    await first.coordinator.shutdown();
    await retry.coordinator.shutdown();
  });

  const move = buildMove('target-node');
  const terminalOperation = await first.coordinator.createOperation(move);
  const terminalRow = gateway.operations.get(terminalOperation.operationId);
  gateway.operations.set(terminalOperation.operationId, {
    ...terminalRow,
    status: 'failed',
    workflow_step: FAILED,
    completed_at: Date.now(),
  });

  const successor = await retry.coordinator.createOperation(move);
  retry.coordinator.recentOperationIntents.clear();
  const successorRetry = await retry.coordinator.createOperation(move);

  t.not(successor.operationId, terminalOperation.operationId,
    'a terminal row deterministically advances the operation generation');
  t.not(successor.replicaId, terminalOperation.replicaId,
    'the successor generation owns a new deterministic target replica');
  t.equal(successorRetry.operationId, successor.operationId,
    'the nonterminal successor is reused instead of advancing again');
  t.equal(successorRetry.replicaId, successor.replicaId,
    'the reused successor keeps its target replica identity');
  t.equal(gateway.operations.size, 2,
    'terminal history and its one successor remain durable');
  t.equal(successor.workflowStep, PENDING, 'the successor starts pending');
});

test('a deterministic REPLACE successor rejects an identity cycle', (t) => {
  const identity = {
    baseOperationIntentId: 'replace-op-base',
    operationIntentId: 'replace-op-base',
    replicaIntentId: 'replace-replica-base',
    collidedOperationIntentIds: [],
  };
  const successor = buildSuccessorReplaceIntentIdentity(
    identity,
    'replace-op-terminal',
  );

  t.throws(
    () => buildSuccessorReplaceIntentIdentity({
      ...identity,
      collidedOperationIntentIds: [successor.operationIntentId],
    }, 'replace-op-terminal'),
    /REPLACE intent generation revisited a durable operation ID/u,
    'a revisited successor generation fails instead of recurring forever',
  );
  t.end();
});

test('persist-give-up suppresses target churn and recovers the original intent', async (t) => {
  const gateway = createSharedOperationGateway();
  const owner = createCoordinator('creator-one', gateway);
  t.teardown(async () => owner.coordinator.shutdown());

  const persistNewOperation = owner.coordinator.persistNewOperation.bind(
    owner.coordinator,
  );
  let loseFirstOutcome = true;
  owner.coordinator.persistNewOperation = async (...args) => {
    const outcome = await persistNewOperation(...args);
    if (loseFirstOutcome) {
      loseFirstOutcome = false;
      throw new Error('synthetic post-persist outcome loss');
    }
    return outcome;
  };

  await t.rejects(
    owner.coordinator.createOperation(buildMove('target-a')),
    /synthetic post-persist outcome loss/u,
    'the first creator gives up after the row became durable',
  );
  t.equal(owner.coordinator.recentOperationIntents.size, 0,
    'the failed create has no coordinator intent memory');
  await t.rejects(owner.coordinator.createOperation(buildMove('target-b')),
    {rebalanceSkipReason: 'budget_exceeded'},
    'a different target cannot replay the committed winner');
  const retry = await owner.coordinator.createOperation(buildMove('target-a'));

  t.equal(retry.targetNodeId, 'target-a',
    'the first durable target remains the lifecycle owner');
  t.equal(gateway.operations.size, 1,
    'target churn cannot mint a twin replacement');
  t.equal(gateway.reservations.size, 1,
    'the collision retry repairs the missing first-creator reservation');
  t.equal(owner.coordinator.stats.operationsCreated, 0,
    'the collision retry does not claim a second creation');
});

test('explicit caller operation and replica intent IDs remain authoritative', async (t) => {
  const gateway = createSharedOperationGateway();
  const owner = createCoordinator('creator-explicit', gateway);
  t.teardown(async () => owner.coordinator.shutdown());

  const operation = await owner.coordinator.createOperation(buildMove(
    'target-node',
    {
      operationIntentId: 'caller-operation-id',
      replicaIntentId: 'caller-replica-id',
    },
  ));

  t.equal(operation.operationId, 'caller-operation-id');
  t.equal(operation.replicaId, 'caller-replica-id');
});

test('collision visibility loss defers only the colliding move identity', async (t) => {
  const gateway = createSharedOperationGateway();
  const owner = createCoordinator('creator-visibility', gateway);
  owner.coordinator.repository.replicaOperationAuthoritativeVisibilityTimeoutMs =
    0;
  t.teardown(async () => owner.coordinator.shutdown());

  const userMove = {
    partitionId: 'user-orders-p1',
    entityId: 'user-orders-p1',
    replicaId: 'user-orders-p1-r1',
  };
  const first = await owner.coordinator.createOperation(buildMove(
    'target-a',
    userMove,
  ));
  owner.coordinator.recentOperationIntents.clear();
  gateway.setReadable(false);

  await t.rejects(
    owner.coordinator.createOperation(buildMove('target-a', userMove)),
    /Authoritative replica operation not confirmed/u,
    'the exact colliding move defers without authoritative collision proof',
  );
  const unrelatedTarget = await owner.coordinator.createOperation(buildMove(
    'target-b',
    userMove,
  ));
  gateway.setReadable(true);

  t.not(unrelatedTarget.operationId, first.operationId,
    'a distinct target retains its own move identity');
  t.equal(gateway.operations.size, 2,
    'collision visibility loss does not blanket-block unrelated healing');
});

function buildCommittedCreationWitness(partitionId, executionOptions) {
  return Object.freeze({
    ...buildMockPolicyAuthorityWitness(
      partitionId,
      executionOptions?.ownerFactFloor ?? null,
    ),
    servingNodeId: 'creator-sqlite',
    leaderNodeId: 'creator-sqlite',
    observedAtMs: Date.now(),
  });
}

function createCommittedCreationFixture(t, {hideCensus = false} = {}) {
  const cache = new SystemTableCache();
  const ledger = createCoordinatorSqlStore(cache);
  let beforeInsert = null;
  let readMode = 'normal';
  let insertCount = 0;
  const sqlQueryEngine = {
    async executeQuery(sql, params, options) {
      if (/^INSERT(?: OR IGNORE)? INTO replica_operations\s/iu.test(sql)) {
        insertCount++;
        await beforeInsert?.();
      }
      const result = ledger.execute(sql, params);
      return result.success && Number.isSafeInteger(result.changes) ?
        engineCommittedWriteAnswer(sql, params, options, {changes: result.changes}) :
        result;
    },
    queryExecutor: {
      async executeOnPartition(
        partitionId, sql, params, _txn, _leader, _budget, executionOptions,
      ) {
        const raw = ledger.execute(sql, params);
        const result = raw.success ? {
          ...raw,
          readAuthorityWitness: buildCommittedCreationWitness(
            partitionId,
            executionOptions,
          ),
        } : raw;
        if (partitionId !== LEDGER_PARTITION_ID) return result;
        const isPoint = sql.includes('WHERE operation_id = ?');
        if (isPoint && readMode === 'unavailable') {
          return {success: false, error: 'owner not reachable'};
        }
        if (isPoint && readMode === 'absent') {
          return {
            ...ledger.execute(sql, ['missing-commit-at-owner']),
            readAuthorityWitness: result.readAuthorityWitness,
          };
        }
        if (isPoint && readMode === 'foreign') {
          return {...result, rows: result.rows.map((row) => ({
            ...row, operation_id: 'foreign-owner-record',
          }))};
        }
        return !isPoint && hideCensus ? {...result, rows: []} : result;
      },
    },
  };
  const hosts = createNodeHosts(cache, {nodeId: 'creator-sqlite', sqlQueryEngine});
  const {controlPlaneSystemTableGateway: gateway, cdcIntegrationService: cdc} = hosts;
  gateway.submitMutation = (mutation, options) => {
    if (mutation.operation === 'insert') {
      return cdc.insertSystemTableRow(mutation.tableName, mutation.row, options);
    }
    return cdc.updateSystemTableRow(mutation.tableName,
      mutation.whereClause, mutation.data, options);
  };
  const {coordinator} = createCoordinator('creator-sqlite', gateway);
  delete coordinator.createReservationForOperation;
  delete coordinator.queryExistingInFlightOperation;
  coordinator.repository.replicaOperationAuthoritativeVisibilityTimeoutMs = 0;
  t.teardown(async () => {
    await coordinator.shutdown();
    ledger.suspend();
  });
  return {
    coordinator,
    get insertCount() {
      return insertCount;
    },
    setReadMode(mode) {
      readMode = mode;
    },
    setBeforeInsert(callback) {
      beforeInsert = callback;
    },
    terminalize(operationId, {
      step = WORKFLOW_STEP.FAILED, status = ReplicaStatus.FAILED,
    } = {}) {
      const now = Date.now();
      const result = ledger.execute(
        `UPDATE replica_operations SET status = ?, workflow_step = ?, completed_at = ?,
          updated_at = ?, steps_history = json_insert(steps_history, '$[#]', json(?))
          WHERE operation_id = ?`,
        [status, step, now, now, JSON.stringify({step, timestamp: now}), operationId],
      );
      t.equal(result.changes, 1, 'the original operation commits a terminal step in SQLite');
    },
    rows() {
      return ledger.execute(
        'SELECT operation_id, target_node_id FROM replica_operations ORDER BY operation_id',
      ).rows;
    },
  };
}

function captureCreation(promise) {
  return promise.then((operation) => ({operation}), (error) => ({error}));
}

async function waitForHeldInsert(entered, firstResult) {
  let timeout;
  try {
    await Promise.race([
      entered,
      firstResult.then(({operation, error}) => {
        throw new Error(`creation settled before reaching held SQL insert: ${operation?.operationId}`,
          {cause: error});
      }),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('creation never reached the held SQL insert')),
          INSERT_OBSERVATION_DEADLINE_MS);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

test('one critical lane serializes concurrent subjects and replays the exact winner', async (t) => {
  const fixture = createCommittedCreationFixture(t);
  const {coordinator} = fixture;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  fixture.setBeforeInsert(async () => {
    entered.resolve();
    await release.promise;
  });
  const original = buildMove('target-a');
  const first = captureCreation(coordinator.createOperation(original));
  t.teardown(() => release.resolve());
  await waitForHeldInsert(entered.promise, first);
  const matching = captureCreation(coordinator.createOperation(original));
  const conflicting = captureCreation(coordinator.createOperation(buildMove('target-b')));
  await new Promise((resolve) => setImmediate(resolve));
  t.same(fixture.rows(), [], 'both callers arrive before the first insert');
  release.resolve();

  const [initial, replay, conflict] = await Promise.all([first, matching, conflicting]);
  if (initial.error) throw initial.error;
  const winner = initial.operation;
  t.equal(replay.operation?.operationId, winner.operationId);
  t.equal(replay.operation?.targetNodeId, original.nodeId);
  t.notOk(conflict.operation, 'a different move cannot receive a successful operation');
  t.ok(conflict.error?.rebalanceSkipReason, 'the contender receives a typed refusal');
  t.same(fixture.rows(), [{operation_id: winner.operationId, target_node_id: original.nodeId}]);
  t.equal(fixture.insertCount, 1, 'only the winner invokes the insert');
});

test('a remembered operation requires exact live owner evidence before replay', async (t) => {
  const fixture = createCommittedCreationFixture(t);
  const {coordinator} = fixture;
  const move = buildMove('target-a');
  const first = await coordinator.createOperation(move);
  for (const answer of ['unavailable', 'absent', 'foreign']) {
    fixture.setReadMode(answer);
    const result = await captureCreation(coordinator.createOperation(move));
    t.notOk(result.operation, `the ${answer} owner answer cannot authorize replay`);
    t.ok(result.error?.rebalanceSkipReason, `the ${answer} owner answer defers the caller`);
    t.same(fixture.rows(), [{operation_id: first.operationId, target_node_id: move.nodeId}]);
  }
  fixture.setReadMode('normal');
  const replay = await coordinator.createOperation(move);
  t.equal(replay.operationId, first.operationId, 'positive owner evidence restores exact replay');
  t.equal(fixture.insertCount, 1, 'failed replay observations never attempted a second write');
});

test('the critical follower can acquire its own subject after a pre-insert failure', async (t) => {
  const fixture = createCommittedCreationFixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  fixture.setBeforeInsert(async () => {
    if (fixture.insertCount !== 1) return;
    entered.resolve();
    await release.promise;
    throw new Error('original insert was refused before SQLite');
  });
  const first = captureCreation(fixture.coordinator.createOperation(buildMove('target-a')));
  t.teardown(() => release.resolve());
  await waitForHeldInsert(entered.promise, first);
  const second = captureCreation(fixture.coordinator.createOperation(buildMove('target-b')));
  await new Promise((resolve) => setImmediate(resolve));
  release.resolve();

  const [refused, recovered] = await Promise.all([first, second]);
  t.ok(refused.error);
  t.equal(recovered.operation?.targetNodeId, 'target-b',
    'the distinct caller runs its own admission after the original rejection');
  t.same(fixture.rows(), recovered.operation ? [{
    operation_id: recovered.operation.operationId, target_node_id: 'target-b',
  }] : [], 'only the independently admitted request committed');
});

test('persistent collision retains the winner and only its physical subject can recover', async (t) => {
  const fixture = createCommittedCreationFixture(t, {hideCensus: true});
  const {coordinator} = fixture;
  const original = buildMove('target-a');
  const winner = await coordinator.createOperation(original);
  coordinator.recentOperationIntents.clear();

  const conflict = await captureCreation(coordinator.createOperation(buildMove('target-b')));
  t.notOk(conflict.operation, 'a durable insert collision cannot adopt another target');
  t.equal(conflict.error?.rebalanceSkipReason, 'budget_exceeded', conflict.error?.message);
  const replay = await coordinator.createOperation(original);
  t.equal(replay.operationId, winner.operationId);
  t.equal(replay.targetNodeId, original.nodeId);
  t.same(fixture.rows(), [{operation_id: winner.operationId, target_node_id: original.nodeId}]);
  t.ok(fixture.insertCount > 1, 'SQLite evaluated the contention at the insert boundary');

  fixture.terminalize(winner.operationId);
  const successor = await coordinator.createOperation(buildMove('target-b'));
  t.not(successor.operationId, winner.operationId, 'terminal predecessor permits a new generation');
  t.equal(successor.targetNodeId, 'target-b', 'only the new generation owns the changed target');
  t.equal(fixture.rows().length, 2, 'the terminal history and one successor remain durable');
});

test('exact creation distinguishes a bound zero publication epoch from malformed input', async (t) => {
  const fixture = createCommittedCreationFixture(t);
  const {coordinator} = fixture;
  const original = buildMove('target-a', {membershipPublicationEpoch: 0});
  const winner = createOperationAt({
    operationId: 'committed-zero-epoch',
    type: OperationType.REPLACE,
    partitionId: PARTITION_ID,
    replicaId: `${PARTITION_ID}-r3`,
    sourceReplicaId: original.replicaId,
    sourceNodeId: original.sourceNodeId,
    targetNodeId: original.nodeId,
    membershipPublicationEpoch: 0,
  }, Date.now());
  winner.entityType = original.entityType;
  winner.entityId = original.entityId;
  t.equal(await coordinator.repository.persistNewOperation(winner), true,
    'the committed owner row carries a real zero binding');
  const key = coordinator.buildOperationIntentKey(original, winner.entityType, winner.entityId);
  coordinator.rememberOperationIntent(key, winner, null);
  const replay = await coordinator.createOperation(original);
  t.equal(replay.operationId, winner.operationId);
  t.equal(replay.membershipPublicationEpoch, 0);
  await t.rejects(coordinator.createOperation({
    ...original, membershipPublicationEpoch: 1,
  }), {rebalanceSkipReason: 'budget_exceeded'});
  await t.rejects(coordinator.createOperation({
    ...original, membershipPublicationEpoch: '0',
  }), {code: 'INVALID_MEMBERSHIP_PUBLICATION_EPOCH_BINDING'});
  t.equal(fixture.rows().length, 1);
});

for (const step of [WORKFLOW_STEP.FAILED, WORKFLOW_STEP.ACTIVE]) {
  test(`deterministic SQLite collision preserves terminal ${step} without another effect`, async (t) => {
    const fixture = createCommittedCreationFixture(t, {hideCensus: true});
    const {coordinator} = fixture;
    const move = buildMove('terminal-target', {
      type: OperationType.ADD,
      replicaId: `${PARTITION_ID}-r4`,
      operationIntentId: 'sqlite-terminal-original-create',
    });
    const created = await coordinator.createOperation(move);
    fixture.terminalize(created.operationId, {step, status: step.toLowerCase()});
    coordinator.recentOperationIntents.clear();
    const effects = coordinator.stats.operationsCreated;
    if (step === WORKFLOW_STEP.FAILED) {
      await t.rejects(coordinator.createOperation(move), {
        code: 'REPLICA_CREATION_FAILED', operationId: created.operationId,
      });
    } else {
      const replay = await coordinator.createOperation(move);
      t.equal(replay.operationId, created.operationId);
      t.equal(replay.workflowStep, step);
    }
    t.equal(coordinator.stats.operationsCreated, effects,
      'replaying a terminal result never announces another creation');
    t.equal(fixture.rows().length, 1);
  });
}
