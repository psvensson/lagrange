import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {NodeJoiningPublicationActivation} from '../../src/bootstrap/node-joining-publication-activation.js';
import {PartitionService} from '../../src/partition/partition-service.js';
import {genesisStamp} from '../../src/raft/raft-committed-membership-stamp.js';
import {NODES_SCHEMA, SYSTEM_TABLE_NAME} from '../../src/bootstrap/system-table-schemas-constants.js';
import {WORKFLOW_STEP} from '../../src/constants/workflow.js';
import {CREATE_ADMISSION_STATE} from '../../src/node/replica-create-admission-state.js';
import {OperationType, ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {
  ReplicaOperationField,
  ReplicaOperationMessageType,
} from '../../src/rebalancer/replica-operation-constants.js';
import {PARTICIPANT_CUTOVER_OUTCOME, PARTICIPANT_RELEASE_ACTION,
  PARTICIPANT_RELEASE_RESULT_FIELD} from
  '../../src/partition/partition-participant-transaction-cutover-constants.js';
import {VirtualTimeSource} from '../../src/time/time-source.js';
import {buildDeliveryEnvelope, deliveryAnswerOf} from
  '../../src/transport/transport-semantic-outcome.js';
import {
  retainCreateReadinessWake,
} from '../../src/node/replica-handler-create-work.js';
import {committedStampFor} from './replica-handler-bootstrap-stamps.js';
import {createHandlerFixture, operationRow, routedCreateRequest,
  sqlOperationsAuthority, targetLifecycle, waitForCreateCompletion, waitForPhysicalStart,
} from '../test-helpers/replica-create-admission-recovery-fixture.js';

const CREATE_AUTHORITY_BUDGET_MS = 100;
const turn = () => new Promise((resolve) => setImmediate(resolve));

async function withHeldActivationRead(t, run, {refuseRead = false,
  loseReleaseReply = false, supersedeBeforeRead = false, unavailableReleaseRoute = null} = {}) {
  const row = operationRow();
  const clock = new VirtualTimeSource({startMs: 1000});
  const outcomes = [];
  const fixture = await createHandlerFixture({
    row, targetRow: targetLifecycle(row), timeSource: clock,
    authorityFor: (cache) => sqlOperationsAuthority(cache, [row]),
    executorOutcomeEmitter: {emitOutcome: (_type, _id, step) => outcomes.push(step)},
  });
  const {handler, authority} = fixture;
  handler.syncTimeoutMs = CREATE_AUTHORITY_BUDGET_MS;
  const entered = Promise.withResolvers();
  const held = Promise.withResolvers();
  const releaseRequests = [];
  const releaseRouter = handler.messageRouter;
  const releaseDelivery = releaseRouter.deliver;
  if (loseReleaseReply) {
    const deliver = releaseRouter.deliver.bind(releaseRouter);
    releaseRouter.deliver = async (address, payload) => {
      assert.equal(payload.action, PARTICIPANT_RELEASE_ACTION.RELEASE);
      releaseRequests.push(payload);
      const delivered = await deliver(address, payload);
      assert.equal(deliveryAnswerOf(delivered)?.[PARTICIPANT_RELEASE_RESULT_FIELD]?.outcome,
        PARTICIPANT_CUTOVER_OUTCOME.CUT_OVER, 'the registered performer answered before reply loss');
      if (releaseRequests.length === 1) {
        entered.resolve();
        await held.promise;
        return buildDeliveryEnvelope({acknowledged: false, error: 'release reply lost'});
      }
      return delivered;
    };
  }
  let armed = false;
  const persist = handler.persistReplicaStatusWithRetry.bind(handler);
  handler.persistReplicaStatusWithRetry = async (replicaId, status, options) => {
    const result = await persist(replicaId, status, options);
    if (status === ReplicaStatus.SYNCING) {
      if (unavailableReleaseRoute === 'registration') {
        handler.unregisterFromRouter(releaseRouter);
      } else if (unavailableReleaseRoute === 'delivery') {
        releaseRouter.deliver = undefined;
      }
      if (unavailableReleaseRoute) entered.resolve();
      else armed = true;
    }
    return result;
  };
  const gateway = authority.gateway;
  const read = gateway.readAuthoritativeRows.bind(gateway);
  const changeOperation = (data) => gateway.updateSystemTableRow(
    SYSTEM_TABLE_NAME.REPLICA_OPERATIONS, {operation_id: row.operation_id}, data);
  gateway.readAuthoritativeRows = async (table, sql, params, options) => {
    if (armed && !loseReleaseReply && table === SYSTEM_TABLE_NAME.REPLICA_OPERATIONS &&
        sql.includes('WHERE operation_id = ?') && params[0] === row.operation_id) {
      armed = false;
      if (supersedeBeforeRead) {
        await changeOperation({create_admission_state: CREATE_ADMISSION_STATE.CLOSED});
      }
      entered.resolve();
      await held.promise;
      if (refuseRead) return {success: false, error: 'held authority became unavailable'};
    }
    return read(table, sql, params, options);
  };
  handler.initialize();
  await handler.awaitReplicaCreateAdmissionRecoveryBarrier();
  await waitForPhysicalStart(fixture);
  assert.equal(fixture.physicalStarts(), 1);
  const worker = Promise.all([...handler.operationTasks]);
  try {
    fixture.releaseFactory();
    await Promise.race([
      entered.promise,
      worker.then(() => {
        throw new Error('CREATE left before its authoritative activation read');
      }),
    ]);
    assert.deepEqual(outcomes, [WORKFLOW_STEP.SYNCING]);
    await run({...fixture, row, clock, outcomes, worker, release: held.resolve,
      changeOperation, releaseRequests, releaseRouter, releaseDelivery,
      currentStatus: () => fixture.cache.get(SYSTEM_TABLE_NAME.SERVICES, row.replica_id)?.status,
    });
  } finally {
    held.resolve();
    await worker;
    await handler.shutdown();
    authority.close();
  }
}

function cdcScenarioTableOverride(rejectedSubscription, unacknowledged) {
  return rejectedSubscription || unacknowledged ?
    {tableName: SYSTEM_TABLE_NAME.NODES, schema: NODES_SCHEMA} : {};
}

for (const scenario of ['owned join factory', 'replaced during join factory',
  'refused CDC subscription', 'unacknowledged CDC path', 'uncaptured native return',
  'mismatched native return', 'repeated handoff']) {
  it(`fresh CREATE custody with the production factory: ${scenario}`, {timeout: 10_000}, async () => {
    const unacknowledged = scenario === 'unacknowledged CDC path';
    const rejectedSubscription = scenario === 'refused CDC subscription';
    const row = operationRow();
    const outcomes = [];
    const fixture = await createHandlerFixture({
      row, targetRow: targetLifecycle(row),
      ...cdcScenarioTableOverride(rejectedSubscription, unacknowledged),
      authorityFor: (cache) => sqlOperationsAuthority(cache, [row]),
      executorOutcomeEmitter: {emitOutcome: (_type, _id, step) => outcomes.push(step)},
    });
    const {handler, authority} = fixture;
    const openedAndHeld = Promise.withResolvers();
    const finishFactory = Promise.withResolvers();
    const uncapturedReturn = scenario === 'uncaptured native return';
    const mismatchedReturn = scenario === 'mismatched native return';
    const foreignReturn = uncapturedReturn || mismatchedReturn;
    let enteredCdc = false;
    const joining = Object.assign(Object.create(NodeJoiningPublicationActivation.prototype), {
      nodeId: row.target_node_id,
      replicaHandler: handler,
      replicaStateMachine: handler.replicaStateMachine,
      partitionServices: new Map(),
      transport: handler.messageRouter,
      messageRouter: handler.messageRouter,
      tablePolicyService: {},
      createCdcIntegrationService: () => null,
      getLeaderMessageGroupService: () => null,
      resolveOperationalMessageGroupSelectionAsync: async () => ({
        service: {async subscribeToCDC() {
          enteredCdc = true;
          openedAndHeld.resolve();
          await finishFactory.promise;
          throw new Error('controlled CDC refusal after native initialization');
        }},
      }),
    });
    const resolveContext = handler.resolveReplicaContextWithRetry.bind(handler);
    handler.resolveReplicaContextWithRetry = async (...args) => ({
      ...await resolveContext(...args),
      // The ownership handoff is independent of group growth. Use one real
      // native voter so this fixture needs no synthetic remote membership.
      replicaIds: [row.replica_id],
      existingReplicaCount: 0,
      bootstrapMembership: genesisStamp([row.replica_id], {[row.replica_id]: row.target_node_id}),
    });
    let opened;
    let other;
    let foreignSnapshotDispatcher;
    const createOther = async (options) => {
      const replicaId = 'unowned-native-replica';
      other = new PartitionService({...options,
        replicaId, replicaIds: [replicaId], dbPath: ':memory:',
        bootstrapMembership: genesisStamp([replicaId], {[replicaId]: row.target_node_id}),
        identityExisted: false, identityRecorded: undefined,
        transport: handler.messageRouter,
      });
      await other.initialize();
      foreignSnapshotDispatcher = other.onSnapshotCatchupNeeded;
      return other;
    };
    handler.createPartitionService = async (options) => {
      if (uncapturedReturn) {
        const foreign = await createOther(options);
        openedAndHeld.resolve();
        await finishFactory.promise;
        return foreign;
      }
      const initialized = await joining.createJoinLocalPartitionService({
        ...options,
        onPartitionConstructed(service, publish) {
          opened = service;
          if (unacknowledged) return undefined;
          const acknowledgement = options.onPartitionConstructed(service, publish);
          if (scenario === 'repeated handoff') {
            assert.throws(() => options.onPartitionConstructed(service, publish),
              /one exact construction handoff/u);
          }
          return acknowledgement;
        },
      });
      if (mismatchedReturn) await createOther(options);
      openedAndHeld.resolve();
      await finishFactory.promise;
      return mismatchedReturn ? other : initialized;
    };
    try {
      handler.initialize();
      await handler.awaitReplicaCreateAdmissionRecoveryBarrier();
      const worker = Promise.allSettled([...handler.operationTasks]);
      await Promise.race([openedAndHeld.promise, worker.then(() => {
        if (!unacknowledged) {
          assert.fail('CREATE completed before reaching the held factory or CDC checkpoint');
        }
      })]);
      if (unacknowledged) {
        finishFactory.resolve();
        await worker;
        assert.ok(opened, 'the native factory presented a concrete instance');
        assert.equal(enteredCdc, false, 'no CDC work starts without retained opening custody');
        assert.equal(Boolean(opened.raft), false);
        assert.equal(opened.db, null);
        assert.equal(handler.messageRouter.getRegisteredHandler(opened.unifiedAddress), null);
        return;
      }
      if (rejectedSubscription) assert.equal(enteredCdc, true);
      if (foreignReturn) {
        assert.ok(other?.raft && other.db?.open, 'the foreign native runtime is live');
      }
      if (!uncapturedReturn) {
        assert.ok(opened?.raft, 'production join factory opened the native port');
      }
      assert.equal(handler.getTrackedService(row.replica_id), null);
      assert.equal(joining.partitionServices.has(row.replica_id), false);
      const address = opened?.unifiedAddress;
      const router = handler.messageRouter;
      const replacement = {
        replicaId: row.replica_id, partitionId: row.partition_id,
        transportHandler: () => ({}),
      };
      if (scenario === 'replaced during join factory') {
        joining.partitionServices.set(row.replica_id, replacement);
        handler.localServices.set(row.replica_id, replacement);
        handler.setLocalReplica(row.replica_id, replacement);
        router.register(address, replacement.transportHandler);
      }
      finishFactory.resolve();
      await worker;
      if (foreignReturn) {
        assert.deepEqual(outcomes, [WORKFLOW_STEP.FAILED]);
        if (mismatchedReturn) assert.equal(opened.isShutdown, true, 'only the captured runtime retires');
        assert.equal(other.isShutdown, false, 'the foreign runtime remains live');
        assert.equal(other.onSnapshotCatchupNeeded, foreignSnapshotDispatcher,
          'the concrete factory never wires the foreign return');
        assert.equal(router.getRegisteredHandler(other.unifiedAddress), other.transportHandler);
      } else if (rejectedSubscription || scenario.endsWith('handoff')) {
        assert.equal(opened.isShutdown, true);
        assert.deepEqual(outcomes, [WORKFLOW_STEP.FAILED]);
        assert.equal(handler.getTrackedService(row.replica_id), null);
        assert.equal(joining.partitionServices.has(row.replica_id), false);
        assert.equal(router.getRegisteredHandler(address), null);
      } else if (scenario === 'replaced during join factory') {
        assert.equal(opened.isShutdown, true);
        assert.deepEqual(outcomes, []);
        assert.equal(handler.getTrackedService(row.replica_id), replacement);
        assert.equal(joining.partitionServices.get(row.replica_id), replacement);
        assert.equal(router.getRegisteredHandler(address), replacement.transportHandler);
      } else {
        assert.deepEqual(outcomes, [WORKFLOW_STEP.SYNCING, WORKFLOW_STEP.ACTIVE]);
        assert.equal(handler.getTrackedService(row.replica_id), opened);
        assert.equal(joining.partitionServices.get(row.replica_id), opened);
        assert.equal(authority.lifecycleStore.durableRow(
          SYSTEM_TABLE_NAME.SERVICES, row.replica_id)?.status, ReplicaStatus.ACTIVE);
      }
    } finally {
      finishFactory.resolve();
      await handler.shutdown();
      if (opened && !opened.isShutdown) await opened.shutdown();
      if (other && !other.isShutdown) await other.shutdown();
      authority.close();
    }
  });
}

it('direct join lifecycle refuses adoption after shutdown starts', {timeout: 10_000}, async () => {
  const row = operationRow();
  const {handler} = await createHandlerFixture({row, targetRow: targetLifecycle(row)});
  const ready = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const joining = Object.assign(Object.create(NodeJoiningPublicationActivation.prototype), {
    nodeId: row.target_node_id,
    replicaHandler: handler,
    replicaStateMachine: handler.replicaStateMachine,
    partitionServices: new Map(),
    transport: handler.messageRouter,
    messageRouter: handler.messageRouter,
    tablePolicyService: {},
    createCdcIntegrationService: () => null,
    getLeaderMessageGroupService: () => null,
    async createJoinLocalPartitionService(options) {
      const service = await NodeJoiningPublicationActivation.prototype
        .createJoinLocalPartitionService.call(this, options);
      ready.resolve(service);
      await resume.promise;
      return service;
    },
  });
  const {replica_id: replicaId, partition_id: partitionId, target_node_id: nodeId} = row;
  const creation = joining.createJoinPartitionReplica({replicaOptions: {
    replicaId, partitionId, nodeId, replicaIds: [replicaId], dbPath: ':memory:',
    tableId: 'table-1', tableName: 'test_table',
    schema: {columns: [{name: 'id', type: 'TEXT', primaryKey: true}]},
    bootstrapMembership: genesisStamp([replicaId], {[replicaId]: nodeId}),
  }});
  creation.catch(ready.reject);
  try {
    const service = await ready.promise;
    assert.ok(service.raft && service.db.open);
    joining.shuttingDown = true;
    resume.resolve();
    await assert.rejects(creation, /Partition construction was superseded/u);
    assert.equal(service.isShutdown, true);
    assert.equal(joining.partitionServices.has(replicaId), false);
    assert.equal(handler.getTrackedService(replicaId), null);
    assert.equal(handler.messageRouter.getRegisteredHandler(service.unifiedAddress), null);
  } finally {
    resume.resolve();
    await Promise.allSettled([creation]);
    await handler.shutdown();
  }
});

it('unavailable final CREATE authority retains the live work for existing admission recovery',
  async (t) => withHeldActivationRead(t, async (f) => {
    const original = f.handler.getTrackedService(f.row.replica_id);
    f.release();
    await f.worker;
    assert.equal(f.physicalShutdowns(), 0, 'unknown authority is not a FAILED create');
    assert.equal(f.handler.getTrackedService(f.row.replica_id), original);
    assert.deepEqual(f.outcomes, [WORKFLOW_STEP.SYNCING]);
    assert.equal(f.currentStatus(), ReplicaStatus.SYNCING);
    assert.equal(f.authority.read(f.row.operation_id).create_admission_state,
      CREATE_ADMISSION_STATE.MATERIALIZED);
    assert.ok(f.handler.replicaCreateAdmissionRecoveryRearmOwner.current());
    f.handler.startReplicaCreateAdmissionRecovery();
    await f.handler.replicaCreateAdmissionRecoveryTask;
    await Promise.all([...f.handler.operationTasks]);
    assert.equal(f.handler.getTrackedService(f.row.replica_id), original);
    assert.equal(f.physicalStarts(), 1, 'recovery finishes the same already-open runtime');
    assert.equal(f.currentStatus(), ReplicaStatus.ACTIVE);
    assert.deepEqual(f.outcomes, [WORKFLOW_STEP.SYNCING, WORKFLOW_STEP.ACTIVE]);
  }, {refuseRead: true}));

it('original CREATE wait ends before a held matching authority reply and the reply publishes nothing',
  async (t) => withHeldActivationRead(t, async (f) => {
    const original = f.handler.getTrackedService(f.row.replica_id);
    f.clock.advance(CREATE_AUTHORITY_BUDGET_MS);
    const settled = await Promise.race([f.worker.then(() => true), turn().then(() => false)]);
    f.release();
    await f.worker;
    assert.equal(settled, true, 'the original worker stops waiting while the read is still held');
    assert.deepEqual(f.outcomes, [WORKFLOW_STEP.SYNCING],
      'the late current reply cannot publish advisory ACTIVE');
    assert.equal(f.handler.getTrackedService(f.row.replica_id), original);
    assert.equal(f.currentStatus(), ReplicaStatus.SYNCING);
    assert.equal(f.authority.read(f.row.operation_id).create_admission_state,
      CREATE_ADMISSION_STATE.MATERIALIZED);
  }));

it('matching final CREATE authority can publish before the original deadline',
  async (t) => withHeldActivationRead(t, async (f) => {
    f.clock.advance(CREATE_AUTHORITY_BUDGET_MS - 1);
    f.release();
    await f.worker;
    assert.deepEqual(f.outcomes, [WORKFLOW_STEP.SYNCING, WORKFLOW_STEP.ACTIVE]);
    assert.equal(f.currentStatus(), ReplicaStatus.ACTIVE);
    assert.equal(f.physicalShutdowns(), 0);
  }));

it('lost fresh CREATE release reply retains and resumes the exact materialized work',
  async (t) => withHeldActivationRead(t, async (f) => {
    const original = f.handler.getTrackedService(f.row.replica_id);
    f.clock.advance(CREATE_AUTHORITY_BUDGET_MS / 2);
    f.release();
    await f.worker;
    assert.equal(f.physicalShutdowns(), 0, 'the actual release client uncertainty retains its target');
    assert.equal(f.currentStatus(), ReplicaStatus.SYNCING);
    assert.deepEqual(f.outcomes, [WORKFLOW_STEP.SYNCING]);
    assert.equal(f.releaseRequests.length, 1);
    f.handler.startReplicaCreateAdmissionRecovery();
    await f.handler.replicaCreateAdmissionRecoveryTask;
    assert.equal(f.releaseRequests.length, 2);
    assert.deepEqual(f.releaseRequests[1].createAdmissionIdentity,
      f.releaseRequests[0].createAdmissionIdentity);
    assert.equal(f.releaseRequests[1].deadlineAtMs, f.releaseRequests[0].deadlineAtMs);
    assert.equal(f.handler.getTrackedService(f.row.replica_id), original);
    assert.equal(f.physicalStarts(), 1);
    assert.equal(f.currentStatus(), ReplicaStatus.ACTIVE);
    assert.deepEqual(f.outcomes, [WORKFLOW_STEP.SYNCING, WORKFLOW_STEP.ACTIVE]);
  }, {loseReleaseReply: true}));

for (const unavailableReleaseRoute of ['registration', 'delivery']) {
  it(`fresh CREATE retains the target without participant release ${unavailableReleaseRoute}`,
    async (t) => withHeldActivationRead(t, async (f) => {
      await f.worker;
      const original = f.handler.getTrackedService(f.row.replica_id);
      assert.ok(original);
      assert.equal(f.currentStatus(), ReplicaStatus.SYNCING);
      assert.deepEqual(f.outcomes, [WORKFLOW_STEP.SYNCING]);
      assert.equal(f.physicalShutdowns(), 0);
      if (unavailableReleaseRoute === 'registration') {
        f.handler.registerWithRouter(f.releaseRouter);
      } else {
        f.releaseRouter.deliver = f.releaseDelivery;
      }
      f.handler.startReplicaCreateAdmissionRecovery();
      await f.handler.replicaCreateAdmissionRecoveryTask;
      assert.equal(f.handler.getTrackedService(f.row.replica_id), original);
      assert.equal(f.physicalStarts(), 1);
      assert.equal(f.currentStatus(), ReplicaStatus.ACTIVE);
      assert.deepEqual(f.outcomes, [WORKFLOW_STEP.SYNCING, WORKFLOW_STEP.ACTIVE]);
    }, {unavailableReleaseRoute}));
}

for (const beforeRead of [true, false]) {
  it(`supersession ${beforeRead ? 'before' : 'during'} final CREATE authority retires the old work`,
    async (t) => withHeldActivationRead(t, async (f) => {
      if (!beforeRead) {
        await f.changeOperation({create_admission_owner_incarnation: 103});
      }
      f.release();
      await f.worker;
      assert.deepEqual(f.outcomes, [WORKFLOW_STEP.SYNCING]);
      assert.equal(f.physicalShutdowns(), 1);
      assert.equal(f.currentStatus(), ReplicaStatus.SYNCING);
      assert.equal(f.handler.replicaCreateAdmissionRecoveryRearmOwner.current(), null);
    }, {supersedeBeforeRead: beforeRead}));
}

for (const disposition of [
  {name: 'terminal success', status: ReplicaStatus.ACTIVE, step: WORKFLOW_STEP.ACTIVE,
    allowed: true},
  {name: 'terminal failure', status: ReplicaStatus.FAILED, step: WORKFLOW_STEP.FAILED,
    allowed: false},
  {name: 'retired target', status: ReplicaStatus.REMOVED, step: WORKFLOW_STEP.REMOVED,
    allowed: false},
  {name: 'conflicting terminal effect', status: ReplicaStatus.ACTIVE, step: WORKFLOW_STEP.FAILED,
    allowed: false},
]) {
  it(`final CREATE authority distinguishes ${disposition.name}`, async (t) =>
    withHeldActivationRead(t, async (f) => {
      await f.changeOperation({
        completed_at: 21, status: disposition.status, workflow_step: disposition.step,
      });
      f.release();
      await f.worker;
      assert.deepEqual(f.outcomes, disposition.allowed ?
        [WORKFLOW_STEP.SYNCING, WORKFLOW_STEP.ACTIVE] : [WORKFLOW_STEP.SYNCING]);
      assert.equal(f.physicalShutdowns(), disposition.allowed ? 0 : 1);
      assert.equal(f.currentStatus(), disposition.allowed ?
        ReplicaStatus.ACTIVE : ReplicaStatus.SYNCING);
    }));
}

// A message-group REPLACE admission retained by an older boot (FreshMG B1).
function messageGroupAdmissionRow(operationId, replicaId, state) {
  return operationRow({operation_id: operationId, type: OperationType.REPLACE,
    entity_type: 'message_group', entity_id: 'mg-1', partition_id: 'mg-1',
    replica_id: replicaId, steps_history: '[]', create_admission_state: state});
}

describe('ReplicaHandler retained CREATE admission recovery', () => {
  it('leaves older-boot message-group admissions untouched while it recovers a partition one',
    async () => {
      const partition = operationRow();
      const admitted = messageGroupAdmissionRow('op-mg-admitted', 'mg-fresh-a',
        CREATE_ADMISSION_STATE.ADMITTED);
      const materialized = messageGroupAdmissionRow('op-mg-materialized',
        'mg-fresh-m', CREATE_ADMISSION_STATE.MATERIALIZED);
      let authority = null;
      const fixture = await createHandlerFixture({row: partition,
        targetRow: targetLifecycle(partition), authorityFor: (cache) => {
          authority = sqlOperationsAuthority(cache, [partition, admitted, materialized]);
          return authority;
        }});
      const before = [admitted, materialized].map(({operation_id: id}) =>
        authority.read(id));
      const completed = waitForCreateCompletion(fixture.handler);
      fixture.handler.initialize();
      await fixture.handler.awaitReplicaCreateAdmissionRecoveryBarrier();
      await waitForPhysicalStart(fixture);
      fixture.releaseFactory();
      await completed;
      assert.deepEqual([admitted, materialized].map(({operation_id: id}) =>
        authority.read(id)), before,
      'no takeover, advance or CLOSE of a message-group admission row');
      for (const replicaId of ['mg-fresh-a', 'mg-fresh-m']) {
        assert.equal(fixture.cache.get(SYSTEM_TABLE_NAME.SERVICES, replicaId) ?? null,
          null, `no SERVICES row for ${replicaId}`);
      }
      assert.equal(fixture.physicalStarts(), 1, 'only the partition CREATE starts');
      const recovered = authority.read(partition.operation_id);
      assert.equal(recovered.create_admission_owner_incarnation, 102,
        'the partition admission is still taken over (positive control)');
      assert.equal(recovered.create_admission_state, CREATE_ADMISSION_STATE.ACTIVE);
      await fixture.handler.shutdown();
      authority.close();
    });

  it('terminal-first routed CREATE performs no physical work', async () => {
    const row = operationRow({
      status: ReplicaStatus.FAILED,
      workflow_step: 'FAILED',
      completed_at: 12,
      create_admission_state: null,
      create_admission_token: null,
      create_admission_replica_created_at: null,
      create_admission_attempt_token: null,
      create_admission_previous_attempt_token: null,
      create_admission_attempt_seq: null,
      create_admission_workflow_updated_at: null,
      create_admission_owner_incarnation: null,
    });
    const fixture = await createHandlerFixture({row, targetRow: null});
    fixture.handler.initialize();
    await fixture.handler.awaitReplicaCreateAdmissionRecoveryBarrier();
    const response = await fixture.handler.handleCreateReplica(
      routedCreateRequest(row),
    );
    assert.equal(response.status, 'error');
    assert.match(response.error, /Terminal/u);
    assert.equal(fixture.physicalStarts(), 0);
    assert.equal(row.create_admission_state, null);
    await fixture.handler.shutdown();
  });

  it('takes over CREATING work on the current boot and starts one worker',
    async () => {
      const row = operationRow();
      const fixture = await createHandlerFixture({
        row,
        targetRow: targetLifecycle(row),
      });
      const completed = waitForCreateCompletion(fixture.handler);
      fixture.handler.initialize();
      await fixture.handler.awaitReplicaCreateAdmissionRecoveryBarrier();
      await waitForPhysicalStart(fixture);
      assert.equal(row.create_admission_owner_incarnation, 102);
      assert.equal(fixture.physicalStarts(), 1);
      fixture.releaseFactory();
      await completed;
      assert.equal(row.create_admission_state, CREATE_ADMISSION_STATE.ACTIVE);
      await fixture.handler.shutdown();
    });

  it('completes the operation-first ROTATING half-write before restart',
    async () => {
      const base = operationRow();
      const previousAttempt = base.create_admission_attempt_token;
      const currentAttempt = `${base.create_admission_token}:attempt:2`;
      const row = operationRow({
        create_admission_state: CREATE_ADMISSION_STATE.ROTATING,
        create_admission_attempt_token: currentAttempt,
        create_admission_previous_attempt_token: previousAttempt,
        create_admission_attempt_seq: 2,
      });
      const fixture = await createHandlerFixture({
        row,
        targetRow: targetLifecycle(row, {
          status: ReplicaStatus.FAILED,
          create_attempt_token: previousAttempt,
        }),
      });
      const completed = waitForCreateCompletion(fixture.handler);
      fixture.handler.initialize();
      await fixture.handler.awaitReplicaCreateAdmissionRecoveryBarrier();
      await waitForPhysicalStart(fixture);
      assert.equal(row.create_admission_state,
        CREATE_ADMISSION_STATE.MATERIALIZED);
      assert.equal(fixture.cache.get(
        SYSTEM_TABLE_NAME.SERVICES,
        row.replica_id,
      ).create_attempt_token, currentAttempt);
      assert.equal(fixture.physicalStarts(), 1);
      fixture.releaseFactory();
      await completed;
      assert.equal(row.create_admission_state, CREATE_ADMISSION_STATE.ACTIVE);
      await fixture.handler.shutdown();
    });

  it('finishes the lifecycle-first ROTATING half-write and resumes once',
    async () => {
      const base = operationRow();
      const previousAttempt = base.create_admission_attempt_token;
      const currentAttempt = `${base.create_admission_token}:attempt:2`;
      const row = operationRow({
        create_admission_state: CREATE_ADMISSION_STATE.ROTATING,
        create_admission_attempt_token: currentAttempt,
        create_admission_previous_attempt_token: previousAttempt,
        create_admission_attempt_seq: 2,
      });
      const fixture = await createHandlerFixture({
        row,
        targetRow: targetLifecycle(row, {
          create_attempt_token: currentAttempt,
        }),
      });
      const completed = waitForCreateCompletion(fixture.handler);
      fixture.handler.initialize();
      await fixture.handler.awaitReplicaCreateAdmissionRecoveryBarrier();
      await waitForPhysicalStart(fixture);
      assert.equal(row.create_admission_state,
        CREATE_ADMISSION_STATE.MATERIALIZED);
      assert.equal(fixture.physicalStarts(), 1);
      fixture.releaseFactory();
      await completed;
      assert.equal(row.create_admission_state, CREATE_ADMISSION_STATE.ACTIVE);
      await fixture.handler.shutdown();
    });

  it('closes a materialized admission when its lifecycle row was removed',
    async () => {
      const row = operationRow();
      const fixture = await createHandlerFixture({row, targetRow: null});
      fixture.handler.initialize();
      await fixture.handler.awaitReplicaCreateAdmissionRecoveryBarrier();
      assert.equal(row.create_admission_state, CREATE_ADMISSION_STATE.CLOSED);
      assert.equal(fixture.physicalStarts(), 0);
      await fixture.handler.shutdown();
    });

  it('keeps an unavailable scan retryable and cancels its unref timer',
    async () => {
      const row = operationRow();
      const fixture = await createHandlerFixture({
        row,
        targetRow: targetLifecycle(row),
        gatewayOptions: {bootIncarnation: 102, snapshotFailures: 1},
      });
      fixture.handler.initialize();
      await fixture.handler.replicaCreateAdmissionRecoveryTask;
      const timer = fixture.handler.replicaCreateAdmissionRecoveryRearmOwner
        .current();
      assert.ok(timer);
      assert.equal(timer.hasRef(), false);
      await fixture.handler.shutdown();
      assert.equal(fixture.handler.replicaCreateAdmissionRecoveryRearmOwner
        .current(), null);
      assert.equal(fixture.physicalStarts(), 0);
    });

  it('isolates a deferred retained row so a later row recovers once',
    async () => {
      const deferredRow = operationRow();
      const laterToken =
        'replica-create-admission:v1:op-2:replica-2:node-1:12';
      const laterRow = operationRow({
        operation_id: 'op-2',
        replica_id: 'replica-2',
        updated_at: 12,
        create_admission_token: laterToken,
        create_admission_replica_created_at: 21,
        create_admission_attempt_token: `${laterToken}:attempt:1`,
        create_admission_workflow_updated_at: 12,
      });
      const fixture = await createHandlerFixture({
        row: deferredRow,
        targetRow: targetLifecycle(deferredRow),
        additionalTargetRows: [targetLifecycle(laterRow)],
        gatewayOptions: {
          bootIncarnation: 102,
          additionalRows: [laterRow],
          deferredLifecycleReplicaId: deferredRow.replica_id,
        },
      });
      const completed = waitForCreateCompletion(fixture.handler);
      fixture.handler.initialize();
      await fixture.handler.replicaCreateAdmissionRecoveryTask;
      await waitForPhysicalStart(fixture);
      assert.equal(fixture.physicalStarts(), 1,
        'the later valid retained row starts despite the earlier deferral');
      const timer = fixture.handler.replicaCreateAdmissionRecoveryRearmOwner
        .current();
      assert.ok(timer, 'one bounded retry remains for the deferred census');
      assert.equal(timer.hasRef(), false);
      fixture.releaseFactory();
      await completed;
      fixture.handler.startReplicaCreateAdmissionRecovery();
      await fixture.handler.replicaCreateAdmissionRecoveryTask;
      assert.equal(fixture.physicalStarts(), 1,
        'retrying the deferred row does not duplicate the recovered worker');
      await fixture.handler.shutdown();
    });

  it('admits a routed CREATE while an unrelated startup scan is pending',
    async () => {
      const row = operationRow({
        create_admission_state: null,
        create_admission_token: null,
        create_admission_replica_created_at: null,
        create_admission_attempt_token: null,
        create_admission_previous_attempt_token: null,
        create_admission_attempt_seq: null,
        create_admission_workflow_updated_at: null,
        create_admission_owner_incarnation: null,
      });
      let releaseSnapshot;
      const snapshotBarrier = new Promise((resolve) => {
        releaseSnapshot = resolve;
      });
      const fixture = await createHandlerFixture({
        row,
        targetRow: null,
        gatewayOptions: {bootIncarnation: 102, snapshotBarrier},
      });
      const completed = waitForCreateCompletion(fixture.handler);
      fixture.handler.initialize();
      const response = await fixture.handler.handleCreateReplica(
        routedCreateRequest(row),
      );
      assert.equal(response.status, 'initiated');
      releaseSnapshot();
      fixture.releaseFactory();
      await completed;
      await fixture.handler.shutdown();
    });

  it('does not make direct bootstrap recovery depend on the operation ledger',
    async () => {
      const row = operationRow({
        create_admission_state: null,
        create_admission_token: null,
        create_admission_replica_created_at: null,
        create_admission_attempt_token: null,
        create_admission_previous_attempt_token: null,
        create_admission_attempt_seq: null,
        create_admission_workflow_updated_at: null,
        create_admission_owner_incarnation: null,
      });
      const fixture = await createHandlerFixture({
        row,
        targetRow: null,
        gatewayOptions: {bootIncarnation: 102, snapshotFailures: 1},
      });
      fixture.handler.initialize();
      await fixture.handler.replicaCreateAdmissionRecoveryTask;
      const completed = waitForCreateCompletion(fixture.handler);
      const response = await fixture.handler.handleCreateReplica({
        [ReplicaOperationField.OPERATION_ID]: 'bootstrap-op',
        [ReplicaOperationField.PARTITION_ID]: row.partition_id,
        [ReplicaOperationField.REPLICA_ID]: row.replica_id,
        [ReplicaOperationField.BOOTSTRAP_MEMBERSHIP]:
          committedStampFor(['leader-replica']),
      });
      assert.equal(response.status, 'initiated');
      await waitForPhysicalStart(fixture);
      assert.equal(fixture.physicalStarts(), 1);
      fixture.releaseFactory();
      await completed;
      await fixture.handler.shutdown();
    });

  it('preserves the live ACTIVE runtime and arms recovery when post-ACTIVE ' +
    'markProgress hits a transient boot-authority read failure', async () => {
    const row = operationRow();
    const fixture = await createHandlerFixture({
      row,
      targetRow: targetLifecycle(row),
    });
    const completed = waitForCreateCompletion(fixture.handler);
    fixture.handler.initialize();
    await fixture.handler.awaitReplicaCreateAdmissionRecoveryBarrier();
    await waitForPhysicalStart(fixture);
    const originalPersist =
      fixture.handler.persistReplicaStatusWithRetry.bind(fixture.handler);
    fixture.handler.persistReplicaStatusWithRetry = async (
      replicaId,
      newStatus,
      additionalData,
    ) => {
      const result = await originalPersist(replicaId, newStatus, additionalData);
      if (newStatus === ReplicaStatus.ACTIVE) {
        fixture.authority.failNextBootReads(1);
      }
      return result;
    };
    fixture.releaseFactory();
    await completed;
    assert.equal(fixture.physicalShutdowns(), 0,
      'transient post-ACTIVE markProgress failure must not tear down the live service');
    assert.ok(fixture.handler.localServices.get(row.replica_id),
      'the activated partition service remains hosted in localServices');
    assert.equal(
      fixture.cache.get(SYSTEM_TABLE_NAME.SERVICES, row.replica_id)?.status,
      ReplicaStatus.ACTIVE,
    );
    assert.equal(row.create_admission_state, CREATE_ADMISSION_STATE.MATERIALIZED);
    assert.ok(fixture.handler.replicaCreateAdmissionRecoveryRearmOwner.current(),
      'recovery is re-armed to settle create_admission_state = ACTIVE');
    fixture.handler.startReplicaCreateAdmissionRecovery();
    await fixture.handler.replicaCreateAdmissionRecoveryTask;
    assert.equal(row.create_admission_state, CREATE_ADMISSION_STATE.ACTIVE);
    assert.equal(fixture.physicalStarts(), 1);
    await fixture.handler.shutdown();
  });

  it('fences a superseded boot incarnation without arming recovery on the ' +
    'stale boot when boot authority changes before physical creation', async () => {
    const row = operationRow();
    const fixture = await createHandlerFixture({
      row,
      targetRow: targetLifecycle(row),
    });
    const owner = fixture.handler.getReplicaCreateAdmissionOwner();
    fixture.authority.failNextBootReads(1);
    await assert.rejects(
      owner.requireCurrentBootIncarnation(),
      {
        bootAuthorityUnavailable: true,
        bootIncarnationSuperseded: false,
      },
    );
    fixture.authority.setBootIncarnation(103);
    await assert.rejects(
      owner.requireCurrentBootIncarnation(),
      {
        bootAuthorityUnavailable: true,
        bootIncarnationSuperseded: true,
      },
    );
    await fixture.handler.shutdown();
  });

  it('fences the runtime and removes localServices/localReplicas when ' +
    'post-ACTIVE markProgress observes a superseded admission or boot', async () => {
    const row = operationRow();
    const fixture = await createHandlerFixture({
      row,
      targetRow: targetLifecycle(row),
    });
    fixture.handler.initialize();
    await fixture.handler.awaitReplicaCreateAdmissionRecoveryBarrier();
    await waitForPhysicalStart(fixture);
    const originalPersist =
      fixture.handler.persistReplicaStatusWithRetry.bind(fixture.handler);
    fixture.handler.persistReplicaStatusWithRetry = async (
      replicaId,
      newStatus,
      additionalData,
    ) => {
      const result = await originalPersist(replicaId, newStatus, additionalData);
      if (newStatus === ReplicaStatus.ACTIVE) {
        row.create_admission_state = CREATE_ADMISSION_STATE.CLOSED;
      }
      return result;
    };
    fixture.releaseFactory();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(fixture.physicalShutdowns(), 1,
      'confirmed post-ACTIVE supersession must fence and shut down the runtime');
    assert.equal(fixture.handler.localServices.get(row.replica_id), undefined);
    assert.equal(
      fixture.handler.localReplicas.get(row.replica_id)?.service ?? null,
      null,
    );
    assert.equal(
      fixture.handler.replicaCreateAdmissionRecoveryRearmOwner.current(),
      null,
      'superseded attempt must not re-arm recovery',
    );
    await fixture.handler.shutdown();
  });

  it('retires a superseded retained admission runtime via single cleanup owner while preserving untagged and newer successor runtimes', async () => {
    const row = operationRow();
    const fixture = await createHandlerFixture({
      row,
      targetRow: targetLifecycle(row),
    });
    const staleService = {
      createAdmissionOperationId: row.operation_id,
      createAdmissionToken: row.create_admission_token,
      createAttemptToken: row.create_admission_attempt_token,
      shutdownCalls: 0,
      async shutdown() {
        this.shutdownCalls += 1;
      },
    };
    fixture.handler.localServices.set(row.replica_id, staleService);
    fixture.handler.setLocalReplica(row.replica_id, {
      replicaId: row.replica_id,
      partitionId: row.partition_id,
      service: staleService,
      createAdmissionOperationId: row.operation_id,
      createAdmissionToken: row.create_admission_token,
      createAttemptToken: row.create_admission_attempt_token,
    });
    row.create_admission_state = CREATE_ADMISSION_STATE.CLOSED;
    await fixture.handler.recoverRetainedReplicaCreateAdmissions();
    assert.equal(staleService.shutdownCalls, 1,
      'retained recovery retires the superseded admission runtime');
    assert.equal(fixture.handler.localServices.get(row.replica_id), undefined);
    assert.equal(
      fixture.handler.localReplicas.get(row.replica_id)?.service ?? null,
      null,
      'fenceFailedReplicaCreateRuntime clears the service reference on localReplicas',
    );

    // Negative control 1: an untagged runtime must NOT be matched or retired by fallback.
    const untaggedService = {
      shutdownCalls: 0,
      async shutdown() {
        this.shutdownCalls += 1;
      },
    };
    fixture.handler.localServices.set(row.replica_id, untaggedService);
    fixture.handler.setLocalReplica(row.replica_id, {
      replicaId: row.replica_id,
      partitionId: row.partition_id,
      service: untaggedService,
    });
    await fixture.handler.recoverRetainedReplicaCreateAdmissions();
    assert.equal(untaggedService.shutdownCalls, 0,
      'retained recovery must not match or retire an untagged runtime');
    assert.equal(
      fixture.handler.localServices.get(row.replica_id),
      untaggedService,
    );

    // Negative control 2: a newer successor runtime with different tags must be preserved.
    const successorService = {
      createAdmissionOperationId: 'op-successor',
      createAdmissionToken: 'admission-successor',
      createAttemptToken: 'attempt-successor',
      shutdownCalls: 0,
      async shutdown() {
        this.shutdownCalls += 1;
      },
    };
    fixture.handler.localServices.set(row.replica_id, successorService);
    fixture.handler.setLocalReplica(row.replica_id, {
      replicaId: row.replica_id,
      partitionId: row.partition_id,
      service: successorService,
      createAdmissionOperationId: 'op-successor',
      createAdmissionToken: 'admission-successor',
      createAttemptToken: 'attempt-successor',
    });
    await fixture.handler.recoverRetainedReplicaCreateAdmissions();
    assert.equal(successorService.shutdownCalls, 0,
      'retained recovery must not tear down a newer successor runtime');
    assert.equal(
      fixture.handler.localServices.get(row.replica_id),
      successorService,
    );
    await fixture.handler.shutdown();
  });

  it('releases retained CREATE physical worker claim when operation becomes terminal while SYNCING, unblocking closeForLifecycle',
    async (t) => withHeldActivationRead(t, async (f) => {
      const owner = f.handler.getReplicaCreateAdmissionOwner();
      const lifecycle = f.authority.lifecycleStore.durableRow(
        SYSTEM_TABLE_NAME.SERVICES, f.row.replica_id);
      f.clock.advance(CREATE_AUTHORITY_BUDGET_MS / 2);
      f.release();
      await f.worker;
      assert.equal(owner.activePhysicalWorkerOperationIds.has(f.row.operation_id), true,
        'parked activation holds the physical worker claim before recovery');
      // Mirror the split deadlock: the operation became terminal while the
      // replica remained SYNCING with its retained activation parked.
      await f.changeOperation({
        status: ReplicaStatus.ACTIVE,
        workflow_step: WORKFLOW_STEP.ACTIVE,
        completed_at: 2000,
      });
      f.handler.startReplicaCreateAdmissionRecovery();
      await f.handler.replicaCreateAdmissionRecoveryTask;
      assert.equal(owner.activePhysicalWorkerOperationIds.has(f.row.operation_id), false,
        'non-resuming terminal exit releases the exact retired physical worker claim');
      assert.equal(f.handler.inProgressOperations.has(f.row.operation_id), false);
      assert.equal(f.physicalStarts(), 1, 'no duplicate physical creation');
      assert.equal(f.physicalShutdowns(), 0,
        'consensus-participating runtime stays live until REMOVE_REPLICA drains exit');
      const closed = await owner.closeForLifecycle({
        replicaId: f.row.replica_id,
        createdAt: lifecycle.created_at,
        createAttemptToken: lifecycle.create_attempt_token,
      });
      assert.equal(closed, true,
        'REMOVE_REPLICA closeForLifecycle succeeds instead of wedging on admission_held');
      assert.equal(f.authority.read(f.row.operation_id).create_admission_state,
        CREATE_ADMISSION_STATE.CLOSED);
    }, {loseReleaseReply: true}));

  it('releases retained CREATE physical worker claim when lifecycle transitions to FAILED while parked, unblocking closeForLifecycle',
    async (t) => withHeldActivationRead(t, async (f) => {
      const owner = f.handler.getReplicaCreateAdmissionOwner();
      f.clock.advance(CREATE_AUTHORITY_BUDGET_MS / 2);
      f.release();
      await f.worker;
      assert.equal(owner.activePhysicalWorkerOperationIds.has(f.row.operation_id), true);
      const current = f.authority.lifecycleStore.durableRow(
        SYSTEM_TABLE_NAME.SERVICES, f.row.replica_id);
      const updated = await f.authority.lifecycleStore.gateway.updateSystemTableRow(
        SYSTEM_TABLE_NAME.SERVICES,
        {service_id: f.row.replica_id, status: current.status},
        {
          status: ReplicaStatus.FAILED,
          previous_state: ReplicaStatus.SYNCING,
          state_entered_at: current.state_entered_at + 10,
          updated_at: current.updated_at + 10,
        },
      );
      assert.equal(updated.outcome, 'applied');
      const failedRow = f.authority.lifecycleStore.durableRow(
        SYSTEM_TABLE_NAME.SERVICES, f.row.replica_id);
      f.cache.applySystemTableChange(SYSTEM_TABLE_NAME.SERVICES, 'UPSERT', failedRow);
      f.handler.startReplicaCreateAdmissionRecovery();
      await f.handler.replicaCreateAdmissionRecoveryTask;
      assert.equal(f.authority.read(f.row.operation_id).create_admission_state,
        CREATE_ADMISSION_STATE.FAILED);
      assert.equal(owner.activePhysicalWorkerOperationIds.has(f.row.operation_id), false,
        'settled FAILED lifecycle releases the parked physical worker claim');
      assert.equal(f.handler.inProgressOperations.has(f.row.operation_id), false);
      assert.equal(f.physicalStarts(), 1);
      const closed = await owner.closeForLifecycle({
        replicaId: f.row.replica_id,
        createdAt: failedRow.created_at,
        createAttemptToken: failedRow.create_attempt_token,
      });
      assert.equal(closed, true,
        'REMOVE_REPLICA closeForLifecycle succeeds after parked FAILED settlement');
      assert.equal(f.authority.read(f.row.operation_id).create_admission_state,
        CREATE_ADMISSION_STATE.CLOSED);
    }, {loseReleaseReply: true}));

  it('releases retained CREATE physical worker claim when lifecycle is already ACTIVE while keeping live service',
    async (t) => withHeldActivationRead(t, async (f) => {
      const owner = f.handler.getReplicaCreateAdmissionOwner();
      const originalService = f.handler.getTrackedService(f.row.replica_id);
      f.clock.advance(CREATE_AUTHORITY_BUDGET_MS / 2);
      f.release();
      await f.worker;
      assert.equal(owner.activePhysicalWorkerOperationIds.has(f.row.operation_id), true);
      const current = f.authority.lifecycleStore.durableRow(
        SYSTEM_TABLE_NAME.SERVICES, f.row.replica_id);
      const updated = await f.authority.lifecycleStore.gateway.updateSystemTableRow(
        SYSTEM_TABLE_NAME.SERVICES,
        {service_id: f.row.replica_id, status: current.status},
        {
          status: ReplicaStatus.ACTIVE,
          previous_state: ReplicaStatus.SYNCING,
          state_entered_at: current.state_entered_at + 10,
          updated_at: current.updated_at + 10,
        },
      );
      assert.equal(updated.outcome, 'applied');
      const activeRow = f.authority.lifecycleStore.durableRow(
        SYSTEM_TABLE_NAME.SERVICES, f.row.replica_id);
      f.cache.applySystemTableChange(SYSTEM_TABLE_NAME.SERVICES, 'UPSERT', activeRow);
      f.handler.startReplicaCreateAdmissionRecovery();
      await f.handler.replicaCreateAdmissionRecoveryTask;
      assert.equal(f.authority.read(f.row.operation_id).create_admission_state,
        CREATE_ADMISSION_STATE.ACTIVE);
      assert.equal(owner.activePhysicalWorkerOperationIds.has(f.row.operation_id), false,
        'settled ACTIVE lifecycle releases the parked physical worker claim');
      assert.equal(f.handler.inProgressOperations.has(f.row.operation_id), false);
      assert.equal(f.physicalShutdowns(), 0, 'live ACTIVE service must not be shut down');
      assert.equal(f.handler.getTrackedService(f.row.replica_id), originalService);
    }, {loseReleaseReply: true}));

  it('retires displaced parked runtime and releases claim on CLOSED fast-path while preserving successor',
    async (t) => withHeldActivationRead(t, async (f) => {
      const owner = f.handler.getReplicaCreateAdmissionOwner();
      f.clock.advance(CREATE_AUTHORITY_BUDGET_MS / 2);
      f.release();
      await f.worker;
      assert.equal(owner.activePhysicalWorkerOperationIds.has(f.row.operation_id), true);
      const successorService = {
        createAdmissionOperationId: 'op-successor',
        createAdmissionToken: 'admission-successor',
        createAttemptToken: 'attempt-successor',
        shutdownCalls: 0,
        async shutdown() {
          this.shutdownCalls += 1;
        },
      };
      f.handler.localServices.set(f.row.replica_id, successorService);
      f.handler.setLocalReplica(f.row.replica_id, {
        replicaId: f.row.replica_id,
        partitionId: f.row.partition_id,
        service: successorService,
        createAdmissionOperationId: 'op-successor',
        createAdmissionToken: 'admission-successor',
        createAttemptToken: 'attempt-successor',
      });
      await f.changeOperation({create_admission_state: CREATE_ADMISSION_STATE.CLOSED});
      f.handler.startReplicaCreateAdmissionRecovery();
      await f.handler.replicaCreateAdmissionRecoveryTask;
      assert.equal(owner.activePhysicalWorkerOperationIds.has(f.row.operation_id), false,
        'CLOSED recovery releases parked claim even when localServices holds a successor');
      assert.equal(f.handler.inProgressOperations.has(f.row.operation_id), false);
      assert.equal(f.physicalShutdowns(), 1, 'stale parked service is shut down');
      assert.equal(successorService.shutdownCalls, 0, 'successor runtime is preserved');
      assert.equal(f.handler.localServices.get(f.row.replica_id), successorService);
    }, {loseReleaseReply: true}));

  it('does not let a stale attempt snapshot release a newer live or parked worker claim',
    async (t) => withHeldActivationRead(t, async (f) => {
      const owner = f.handler.getReplicaCreateAdmissionOwner();
      f.clock.advance(CREATE_AUTHORITY_BUDGET_MS / 2);
      f.release();
      await f.worker;
      const retained = f.handler.inProgressOperations.get(f.row.operation_id)?.retainedActivation;
      assert.ok(retained, 'parked activation exists');
      const liveClaim = owner.activePhysicalWorkerOperationIds.get(f.row.operation_id);
      assert.ok(liveClaim);
      // Simulate the parked worker belonging to attempt 2 while recovery sees a
      // stale CLOSED/terminal snapshot for attempt 1.
      const attempt2Token = `${f.row.create_admission_token}:attempt:2`;
      retained.work.createAdmissionEvidence = {
        ...retained.work.createAdmissionEvidence,
        attemptSeq: 2,
        attemptToken: attempt2Token,
      };
      const service = f.handler.getTrackedService(f.row.replica_id);
      service.createAttemptToken = attempt2Token;
      f.handler.setLocalReplica(f.row.replica_id, {
        replicaId: f.row.replica_id,
        partitionId: f.row.partition_id,
        service,
        createAdmissionOperationId: f.row.operation_id,
        createAdmissionToken: f.row.create_admission_token,
        createAttemptToken: attempt2Token,
      });
      const staleAttempt1Row = {
        ...f.authority.read(f.row.operation_id),
        create_admission_state: CREATE_ADMISSION_STATE.CLOSED,
        create_admission_attempt_seq: 1,
        create_admission_attempt_token: `${f.row.create_admission_token}:attempt:1`,
      };
      const origSnapshot = owner.snapshotTargetAdmissions.bind(owner);
      owner.snapshotTargetAdmissions = async () => [staleAttempt1Row];
      try {
        f.handler.startReplicaCreateAdmissionRecovery();
        await f.handler.replicaCreateAdmissionRecoveryTask;
      } finally {
        owner.snapshotTargetAdmissions = origSnapshot;
      }
      assert.equal(owner.activePhysicalWorkerOperationIds.get(f.row.operation_id), liveClaim,
        'stale attempt 1 snapshot must never release attempt 2 physical worker claim');
      assert.equal(f.physicalShutdowns(), 0,
        'stale attempt 1 snapshot must never shut down attempt 2 runtime');
    }, {loseReleaseReply: true}));

  it('closes admission, retires runtime, and releases parked claim when operation is terminal and lifecycle row is absent',
    async (t) => withHeldActivationRead(t, async (f) => {
      const owner = f.handler.getReplicaCreateAdmissionOwner();
      f.clock.advance(CREATE_AUTHORITY_BUDGET_MS / 2);
      f.release();
      await f.worker;
      assert.equal(owner.activePhysicalWorkerOperationIds.has(f.row.operation_id), true);
      const deleted = await f.authority.lifecycleStore.gateway.deleteSystemTableRow(
        SYSTEM_TABLE_NAME.SERVICES,
        {service_id: f.row.replica_id},
      );
      assert.equal(deleted.outcome, 'applied');
      f.cache.applySystemTableChange(SYSTEM_TABLE_NAME.SERVICES, 'DELETE', {
        service_id: f.row.replica_id,
      });
      await f.changeOperation({
        status: ReplicaStatus.FAILED,
        workflow_step: WORKFLOW_STEP.FAILED,
        completed_at: 2000,
      });
      f.handler.startReplicaCreateAdmissionRecovery();
      await f.handler.replicaCreateAdmissionRecoveryTask;
      assert.equal(f.authority.read(f.row.operation_id).create_admission_state,
        CREATE_ADMISSION_STATE.CLOSED);
      assert.equal(owner.activePhysicalWorkerOperationIds.has(f.row.operation_id), false,
        'terminal rowless exit releases parked physical worker claim');
      assert.equal(f.handler.inProgressOperations.has(f.row.operation_id), false);
      assert.equal(f.physicalShutdowns(), 1, 'rowless terminal exit retires orphaned runtime');
    }, {loseReleaseReply: true}));

  it('does not release an active non-retained live physical worker when recovery observes a stale snapshot row',
    async (t) => withHeldActivationRead(t, async (f) => {
      const owner = f.handler.getReplicaCreateAdmissionOwner();
      // While the activation read is still held, the worker is actively running
      // (NOT parked in retainedActivation).
      const liveClaim = owner.activePhysicalWorkerOperationIds.get(f.row.operation_id);
      assert.ok(liveClaim, 'active worker holds physical worker claim');
      assert.equal(
        f.handler.inProgressOperations.get(f.row.operation_id)?.retainedActivation ?? null,
        null,
        'active worker is not parked in retainedActivation',
      );
      const staleClosedRow = {
        ...f.authority.read(f.row.operation_id),
        create_admission_state: CREATE_ADMISSION_STATE.CLOSED,
      };
      const origSnapshot = owner.snapshotTargetAdmissions.bind(owner);
      owner.snapshotTargetAdmissions = async () => [staleClosedRow];
      try {
        f.handler.startReplicaCreateAdmissionRecovery();
        await f.handler.replicaCreateAdmissionRecoveryTask;
      } finally {
        owner.snapshotTargetAdmissions = origSnapshot;
      }
      assert.equal(
        owner.activePhysicalWorkerOperationIds.get(f.row.operation_id),
        liveClaim,
        'recovery must not release an active non-retained worker claim externally',
      );
      f.release();
      await f.worker;
    }));

  it('wakes a readiness-parked CREATE when SERVICES becomes FAILED or REPLICA_OPERATIONS becomes terminal',
    async (t) => withHeldActivationRead(t, async (f) => {
      const owner = f.handler.getReplicaCreateAdmissionOwner();
      f.clock.advance(CREATE_AUTHORITY_BUDGET_MS / 2);
      f.release();
      await f.worker;
      f.handler.replicaCreateAdmissionRecoveryRearmOwner.cancel();
      const retained = f.handler.inProgressOperations.get(f.row.operation_id)?.retainedActivation;
      assert.ok(retained);
      const current = f.authority.lifecycleStore.durableRow(
        SYSTEM_TABLE_NAME.SERVICES, f.row.replica_id);
      f.cache.applySystemTableChange(SYSTEM_TABLE_NAME.SERVICES, 'UPSERT', {
        ...current,
        address: null,
        updated_at: current.updated_at + 1,
      });
      retained.work.waitingForReadiness = true;
      retained.work.voterReadinessRequired = true;
      retainCreateReadinessWake(f.handler, retained.work);
      assert.equal(f.handler.replicaCreateAdmissionRecoveryRearmOwner.current(), null,
        'readiness-parked work stays quiet without a wake event');
      // Negative control: unrelated non-terminal SYNCING row does not wake.
      f.cache.applySystemTableChange(SYSTEM_TABLE_NAME.SERVICES, 'UPSERT', {
        ...current,
        create_attempt_token: 'other-attempt',
        updated_at: current.updated_at + 2,
      });
      await turn();
      assert.equal(f.handler.replicaCreateAdmissionRecoveryRearmOwner.current(), null,
        'unrelated non-terminal SERVICES update must not wake readiness-parked work');
      // Terminal SERVICES FAILED wakes recovery so the parked claim is released.
      const updated = await f.authority.lifecycleStore.gateway.updateSystemTableRow(
        SYSTEM_TABLE_NAME.SERVICES,
        {service_id: f.row.replica_id, status: current.status},
        {
          status: ReplicaStatus.FAILED,
          previous_state: ReplicaStatus.SYNCING,
          state_entered_at: current.state_entered_at + 10,
          updated_at: current.updated_at + 10,
        },
      );
      assert.equal(updated.outcome, 'applied');
      const failedRow = f.authority.lifecycleStore.durableRow(
        SYSTEM_TABLE_NAME.SERVICES, f.row.replica_id);
      f.cache.applySystemTableChange(SYSTEM_TABLE_NAME.SERVICES, 'UPSERT', failedRow);
      await turn();
      assert.ok(f.handler.replicaCreateAdmissionRecoveryRearmOwner.current(),
        'terminal SERVICES FAILED transition wakes readiness-parked CREATE recovery');
      f.handler.replicaCreateAdmissionRecoveryRearmOwner.cancel();
      // Terminal REPLICA_OPERATIONS publication also wakes readiness-parked work.
      f.cache.applySystemTableChange(SYSTEM_TABLE_NAME.REPLICA_OPERATIONS, 'UPSERT', {
        ...f.authority.read(f.row.operation_id),
        completed_at: 2000,
      });
      await turn();
      assert.ok(f.handler.replicaCreateAdmissionRecoveryRearmOwner.current(),
        'terminal REPLICA_OPERATIONS publication wakes readiness-parked CREATE recovery');
      f.handler.startReplicaCreateAdmissionRecovery();
      await f.handler.replicaCreateAdmissionRecoveryTask;
      assert.equal(owner.activePhysicalWorkerOperationIds.has(f.row.operation_id), false,
        'woken recovery settles FAILED and releases the readiness-parked claim');
    }, {loseReleaseReply: true}));

  it('performs an initial level check in retainCreateReadinessWake when terminal operation or FAILED service landed before parking',
    async (t) => withHeldActivationRead(t, async (f) => {
      const owner = f.handler.getReplicaCreateAdmissionOwner();
      const lifecycle = f.authority.lifecycleStore.durableRow(
        SYSTEM_TABLE_NAME.SERVICES, f.row.replica_id);
      f.clock.advance(CREATE_AUTHORITY_BUDGET_MS / 2);
      f.release();
      await f.worker;
      f.handler.replicaCreateAdmissionRecoveryRearmOwner.cancel();
      const retained = f.handler.inProgressOperations.get(f.row.operation_id)?.retainedActivation;
      assert.ok(retained);
      // Terminal operation lands in cache BEFORE retainCreateReadinessWake subscribes.
      await f.changeOperation({
        status: ReplicaStatus.FAILED,
        workflow_step: WORKFLOW_STEP.FAILED,
        completed_at: 2000,
      });
      f.cache.applySystemTableChange(SYSTEM_TABLE_NAME.REPLICA_OPERATIONS, 'UPSERT',
        f.authority.read(f.row.operation_id));
      f.cache.applySystemTableChange(SYSTEM_TABLE_NAME.SERVICES, 'UPSERT', {
        ...lifecycle,
        address: null,
        updated_at: lifecycle.updated_at + 1,
      });
      await turn();
      retained.work.waitingForReadiness = true;
      retained.work.voterReadinessRequired = true;
      retainCreateReadinessWake(f.handler, retained.work);
      assert.ok(f.handler.replicaCreateAdmissionRecoveryRearmOwner.current(),
        'parking level check arms recovery for already-terminal cached REPLICA_OPERATIONS');
      f.handler.startReplicaCreateAdmissionRecovery();
      await f.handler.replicaCreateAdmissionRecoveryTask;
      assert.equal(owner.activePhysicalWorkerOperationIds.has(f.row.operation_id), false,
        'recovery releases parked claim after level-check wake');
      assert.equal(await owner.closeForLifecycle({
        replicaId: f.row.replica_id,
        createdAt: lifecycle.created_at,
        createAttemptToken: lifecycle.create_attempt_token,
      }), true, 'closeForLifecycle succeeds after level-check wake releases claim');
    }, {loseReleaseReply: true}));

  it('preserves live consensus runtime during concurrent CLOSED recovery while REMOVE_REPLICA owns consensus exit (Ruling F2)',
    async (t) => withHeldActivationRead(t, async (f) => {
      const owner = f.handler.getReplicaCreateAdmissionOwner();
      const liveService = f.handler.getTrackedService(f.row.replica_id);
      const lifecycle = f.authority.lifecycleStore.durableRow(
        SYSTEM_TABLE_NAME.SERVICES, f.row.replica_id);
      f.clock.advance(CREATE_AUTHORITY_BUDGET_MS / 2);
      f.release();
      await f.worker;
      await f.changeOperation({
        status: ReplicaStatus.ACTIVE,
        workflow_step: WORKFLOW_STEP.ACTIVE,
        completed_at: 2000,
      });
      f.handler.startReplicaCreateAdmissionRecovery();
      await f.handler.replicaCreateAdmissionRecoveryTask;
      assert.equal(f.physicalShutdowns(), 0);
      // REMOVE_REPLICA starts, tracks removal in progress, and closes admission to CLOSED.
      f.handler.inProgressOperations.set('remove-op-1', {
        type: ReplicaOperationMessageType.REMOVE_REPLICA,
        replicaId: f.row.replica_id,
        partitionId: f.row.partition_id,
        startedAt: 2100,
      });
      try {
        const closed = await owner.closeForLifecycle({
          replicaId: f.row.replica_id,
          createdAt: lifecycle.created_at,
          createAttemptToken: lifecycle.create_attempt_token,
        });
        assert.equal(closed, true);
        // Concurrent recovery observes CLOSED while REMOVE_REPLICA is still draining leaveConsensus.
        f.handler.startReplicaCreateAdmissionRecovery();
        await f.handler.replicaCreateAdmissionRecoveryTask;
        assert.equal(f.physicalShutdowns(), 0,
          'concurrent CLOSED recovery must not shut down live service owned by active REMOVE_REPLICA');
        assert.equal(f.handler.localServices.get(f.row.replica_id), liveService,
          'live service stays registered for REMOVE_REPLICA leaveConsensus');
      } finally {
        f.handler.inProgressOperations.delete('remove-op-1');
      }
    }, {loseReleaseReply: true}));

  it('invokes service.shutdown once and preserves the first error when retiring a failing parked runtime',
    async (t) => withHeldActivationRead(t, async (f) => {
      const owner = f.handler.getReplicaCreateAdmissionOwner();
      const service = f.handler.getTrackedService(f.row.replica_id);
      f.clock.advance(CREATE_AUTHORITY_BUDGET_MS / 2);
      f.release();
      await f.worker;
      let shutdownAttempts = 0;
      const originalShutdown = service.shutdown.bind(service);
      service.shutdown = async () => {
        shutdownAttempts += 1;
        if (shutdownAttempts === 1) throw new Error('transient shutdown error #1');
        throw new Error(`transient shutdown error #${shutdownAttempts}`);
      };
      await f.changeOperation({create_admission_state: CREATE_ADMISSION_STATE.CLOSED});
      let caughtError = null;
      try {
        await f.handler.recoverRetainedReplicaCreateAdmissions();
      } catch (error) {
        caughtError = error;
      } finally {
        service.shutdown = originalShutdown;
      }
      assert.equal(shutdownAttempts, 1,
        'retireSupersededTargetAndParkedWork must not double-invoke shutdown on the same failing service');
      assert.equal(caughtError?.message, 'transient shutdown error #1',
        'the first shutdown error must not be masked by a second attempt');
      assert.equal(f.handler.pendingRuntimeShutdowns.has(service), true,
        'failing service remains in pendingRuntimeShutdowns host custody');
      assert.equal(owner.activePhysicalWorkerOperationIds.has(f.row.operation_id), false,
        'parked physical worker claim is still released in finally');
    }, {loseReleaseReply: true}));
});
