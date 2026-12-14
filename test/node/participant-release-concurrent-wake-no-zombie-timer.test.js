import assert from 'node:assert/strict';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {SERVICES_SCHEMA} from
  '../../src/bootstrap/system-table-core-schema-definitions.js';
import {SQL_TRANSACTIONS_SCHEMA} from
  '../../src/bootstrap/system-table-workflow-schema-definitions.js';
import {runtimeBuildProvenance} from '../../src/diagnostics/runtime-build-provenance.js';
import {ReplicaHandler} from '../../src/node/replica-handler-class.js';
import {
  PARTICIPANT_CUTOVER_BOUND as BOUND,
  PARTICIPANT_CUTOVER_OUTCOME as OUTCOME,
  PARTICIPANT_RELEASE_ADMISSION as ADMISSION,
} from '../../src/partition/partition-participant-transaction-cutover-constants.js';
import {
  participantCutoverPauseOf,
  participantReleaseAdmissionOf,
} from '../../src/partition/partition-participant-transaction-pause.js';
import {PartitionService} from '../../src/partition/partition-service.js';
import {
  COMMITTED_MEMBERSHIP_ANSWER_KIND,
} from '../../src/raft/raft-committed-membership-constants.js';
import {durableRecordBootstrap} from '../../src/raft/raft-committed-membership-stamp.js';
import {RAFT_EVENT, RAFT_OPERATION_OUTCOME} from
  '../../src/raft/raft-operation-port-constants.js';
import {turnChainValue} from '../../src/raft/raft-rs-turn-answer.js';
import {withFoundingStamp} from '../partition/partition-founding-stamp.js';
import {waitForCondition} from '../partition/partition-service-test-support.js';
import {
  CONTROL_PARTITION,
  NODE,
  cache,
  withParticipantReleaseProtocol,
} from '../test-helpers/participant-release-protocol-fixture.js';
import {
  cleanOwnedParticipantFixture,
  clearFixtureSingletons,
  resetFixtureSingletons,
} from '../test-helpers/participant-transaction-fixture.js';
import {createInProcessMockTransport} from '../test-helpers/replica-handler-identity-fixture.js';

const SERVICES_PARTITION_ID = 'services-p1';
const SERVICES_REPLICA_ID = 'services-p1-r1';
const CONTROL_REPLICA_ID = 'sql_transactions-p1-r1';
const ABSENT_PEER_ID = '607135468826016999';
const BOOT_MEMBERSHIP_DELAY_MS = 30;
const CLOSED_WINDOW_MS = 1500;
const CLOSED_WINDOW_SLICES = 6;
const IMMEDIATE_WAKE_BOUND_MS = 500;
const TEST_TIMEOUT_MS = 30_000;

beforeEach(resetFixtureSingletons);
afterEach(clearFixtureSingletons);

function makeSystemPartition(dbPath, spec, extra = {}) {
  return new PartitionService(withFoundingStamp({
    nodeId: NODE,
    partitionId: spec.partitionId,
    replicaId: spec.replicaId,
    replicaIds: [spec.replicaId],
    tableId: spec.schema.tableName,
    tableName: spec.schema.tableName,
    schema: spec.schema,
    dbPath,
    systemTableCache: cache,
    deferElection: true,
    ...extra,
  }));
}

function attachConfChangeRelayDetacher(partitionService) {
  let unsubscribeRelay = null;
  const origCheck = partitionService.refuseConsensusHeldAtOpen.bind(partitionService);
  partitionService.refuseConsensusHeldAtOpen = async () => {
    await origCheck();
    const nativePort = partitionService.raft;
    partitionService.raft = Object.freeze({
      ...nativePort,
      subscribe(eventName, listener) {
        const stop = nativePort.subscribe(eventName, listener);
        if (eventName === RAFT_EVENT.CONF_CHANGE_APPLIED && unsubscribeRelay === null) {
          unsubscribeRelay = stop;
          partitionService.raft = nativePort;
        }
        return stop;
      },
    });
  };
  return () => unsubscribeRelay;
}

async function seedControlAndServicesOrigins(dir) {
  const controlDb = join(dir, 'control-origin.sqlite');
  const servicesDb = join(dir, 'services-origin.sqlite');
  const transport = createInProcessMockTransport();
  const seeder = new ReplicaHandler({
    nodeId: NODE,
    ownerIncarnation: 1,
    systemTableCache: cache,
    cdcIntegrationService: {},
    createPartitionService: () => null,
    messageRouter: transport,
    dataDir: dir,
  });
  seeder.registerWithRouter(transport);
  const controlSvc = makeSystemPartition(controlDb, {
    partitionId: CONTROL_PARTITION,
    replicaId: CONTROL_REPLICA_ID,
    schema: SQL_TRANSACTIONS_SCHEMA,
  });
  const servicesSvc = makeSystemPartition(servicesDb, {
    partitionId: SERVICES_PARTITION_ID,
    replicaId: SERVICES_REPLICA_ID,
    schema: SERVICES_SCHEMA,
  });
  try {
    await Promise.all([controlSvc.initialize(), servicesSvc.initialize()]);
    seeder.localServices.set(CONTROL_REPLICA_ID, controlSvc);
    seeder.localServices.set(SERVICES_REPLICA_ID, servicesSvc);
    await turnChainValue(controlSvc.raft.campaign());
    await turnChainValue(servicesSvc.raft.campaign());
    const build = await runtimeBuildProvenance();
    assert.equal(build.state, 'measured', build.reason);
    const deadlineAtMs = seeder.timeSource.now() + TEST_TIMEOUT_MS;
    for (const partitionId of [CONTROL_PARTITION, SERVICES_PARTITION_ID]) {
      const answer = await seeder.participantReleaseRecovery.releaseOperator({
        partitionId,
        targetBuildDigest: build.digest,
        deadlineAtMs,
      });
      assert.equal(answer.outcome, OUTCOME.CUT_OVER, JSON.stringify(answer));
    }
  } finally {
    await seeder.shutdown();
    await Promise.all([servicesSvc.shutdown(), controlSvc.shutdown()]);
  }
  return {controlDb, servicesDb};
}

test('Case A: overlapping boot cutover of sql_transactions-p1 and services-p1 leaks zero ' +
  '1000ms zombie retry timer across a 1500ms closed window', {timeout: TEST_TIMEOUT_MS},
async () => {
  assert.ok(CLOSED_WINDOW_MS > BOUND.RECOVERY_RETRY_MS,
    'observation window must exceed BOUND.RECOVERY_RETRY_MS');
  const workDir = await mkdtemp(join(tmpdir(), 'release-no-zombie-timer-'));
  let handler = null;
  let controlSvc = null;
  let servicesSvc = null;
  let failure = null;

  try {
    const {controlDb, servicesDb} = await seedControlAndServicesOrigins(workDir);
    const transport = createInProcessMockTransport();
    handler = new ReplicaHandler({
      nodeId: NODE,
      ownerIncarnation: 2,
      systemTableCache: cache,
      cdcIntegrationService: {},
      createPartitionService: () => null,
      messageRouter: transport,
      dataDir: workDir,
    });
    handler.registerWithRouter(transport);

    controlSvc = makeSystemPartition(controlDb, {
      partitionId: CONTROL_PARTITION,
      replicaId: CONTROL_REPLICA_ID,
      schema: SQL_TRANSACTIONS_SCHEMA,
    }, {bootstrapMembership: durableRecordBootstrap()});
    servicesSvc = makeSystemPartition(servicesDb, {
      partitionId: SERVICES_PARTITION_ID,
      replicaId: SERVICES_REPLICA_ID,
      schema: SERVICES_SCHEMA,
    }, {bootstrapMembership: durableRecordBootstrap()});

    const getRelayDetacher = attachConfChangeRelayDetacher(servicesSvc);
    await controlSvc.initialize();
    await servicesSvc.initialize();

    // Inject a 30ms delay on services-p1's first boot readCommittedMembership so
    // sql_transactions-p1 finishes cutover and enqueues services-p1 while
    // reconcile('services-p1') is actively in-flight in running.
    let bootDelayPending = true;
    let bootReadDelayed = false;
    let controlFinishedDuringServicesBootRead = false;
    const realServicesPort = servicesSvc.raft;
    const origReadMembership = realServicesPort.readCommittedMembership.bind(realServicesPort);
    servicesSvc.raft = Object.freeze({
      ...realServicesPort,
      async readCommittedMembership(options) {
        if (bootDelayPending) {
          bootDelayPending = false;
          bootReadDelayed = true;
          await delay(BOOT_MEMBERSHIP_DELAY_MS);
          controlFinishedDuringServicesBootRead =
            participantCutoverPauseOf(controlSvc) === null;
        }
        return origReadMembership(options);
      },
    });

    // Register both services and campaign concurrently so both partitions enter
    // autonomous boot cutover together while services-p1 holds its 30ms read delay.
    handler.localServices.set(CONTROL_REPLICA_ID, controlSvc);
    handler.localServices.set(SERVICES_REPLICA_ID, servicesSvc);
    await turnChainValue(controlSvc.raft.campaign());
    await turnChainValue(servicesSvc.raft.campaign());
    controlSvc.raft.startScheduling();
    servicesSvc.raft.startScheduling();

    assert.equal(await waitForCondition(() =>
      participantCutoverPauseOf(controlSvc) === null &&
      participantCutoverPauseOf(servicesSvc) === null,
    5000, 10), true, 'both control and services partitions open on boot');
    assert.equal(bootReadDelayed, true,
      'services-p1 boot cutover passed through the 30ms readCommittedMembership delay');
    assert.equal(controlFinishedDuringServicesBootRead, true,
      'sql_transactions-p1 cutover completed while services-p1 boot read was in-flight');

    // Allow the immediate post-boot queued reconcile to drain before detaching the relay.
    await delay(50);
    servicesSvc.raft = realServicesPort;

    const detachConfChangeRelay = getRelayDetacher();
    assert.equal(typeof detachConfChangeRelay, 'function');
    assert.equal(detachConfChangeRelay(), true,
      'must detach CONF_CHANGE_APPLIED consensus relay');

    const beforeStatus = servicesSvc.raft.readStatus();
    const removeAnswer = await turnChainValue(servicesSvc.raft.proposeConfChange({
      transition: 0,
      changes: [{changeType: 1, nodeId: ABSENT_PEER_ID}],
    }));
    assert.equal(removeAnswer?.outcome, RAFT_OPERATION_OUTCOME.CORE_OK,
      JSON.stringify(removeAnswer));
    assert.equal(await waitForCondition(() =>
      servicesSvc.raft.readStatus().membershipGenerationIndex >
        beforeStatus.membershipGenerationIndex,
    5000, 10), true, 'idempotent RemoveNode advances membershipGenerationIndex');

    assert.equal(servicesSvc.raft.readStatus().configurationKey, beforeStatus.configurationKey);
    assert.notEqual(participantCutoverPauseOf(servicesSvc), null,
      'services-p1 must close immediately on membershipGenerationIndex advance');
    assert.equal(participantReleaseAdmissionOf(servicesSvc).state, ADMISSION.CLOSED);

    const observeStart = Date.now();
    const sliceMs = Math.ceil(CLOSED_WINDOW_MS / CLOSED_WINDOW_SLICES);
    for (
      let slice = 0;
      slice < CLOSED_WINDOW_SLICES || Date.now() - observeStart < CLOSED_WINDOW_MS;
      slice += 1
    ) {
      await turnChainValue(servicesSvc.raft.tick());
      await delay(sliceMs);
      assert.notEqual(participantCutoverPauseOf(servicesSvc), null,
        `services-p1 stayed CLOSED on slice ${slice + 1} (${Date.now() - observeStart}ms elapsed)`);
      assert.equal(participantReleaseAdmissionOf(servicesSvc).state, ADMISSION.CLOSED);
    }
    assert.ok(Date.now() - observeStart >= CLOSED_WINDOW_MS,
      'closed observation window must cover at least 1500ms');
  } catch (error) {
    failure = error;
  }

  failure = await cleanOwnedParticipantFixture({
    directory: workDir,
    failure,
    label: 'concurrent-wake-no-zombie-timer',
    operations: [
      ['handler', () => handler?.shutdown()],
      ['services partition', () => servicesSvc?.shutdown()],
      ['control partition', () => controlSvc?.shutdown()],
    ],
  });
  if (failure !== null) throw failure;
});

function runInFlightImmediateWakeCase({withSiblingRetry}) {
  return withParticipantReleaseProtocol(async ({
    handler, service, release, create, replace,
  }) => {
    // Establish durable write origin on the partition, then shut down and reopen it paused.
    const initialRelease = await release();
    assert.equal(initialRelease.outcome, OUTCOME.CUT_OVER, JSON.stringify(initialRelease));
    await service.shutdown();

    const reopened = create({bootstrapMembership: durableRecordBootstrap()});
    await reopened.initialize();
    assert.notEqual(participantCutoverPauseOf(reopened), null,
      'reopened service starts CLOSED before autonomous cutover');

    if (withSiblingRetry) {
      handler.localServices.set('sibling-p1-r1', {
        partitionId: 'sibling-p1',
        replicaId: 'sibling-p1-r1',
        initialized: true,
        isShutdown: false,
        raft: {readStatus: () => ({role: 'follower', outcome: RAFT_OPERATION_OUTCOME.CORE_OK})},
      });
    }

    const releaseFirstAttempt = Promise.withResolvers();
    let membershipReads = 0;
    const nativePort = reopened.raft;
    const origRead = nativePort.readCommittedMembership.bind(nativePort);
    reopened.raft = Object.freeze({
      ...nativePort,
      async readCommittedMembership(options) {
        membershipReads += 1;
        if (membershipReads === 1) {
          await releaseFirstAttempt.promise;
          return {
            kind: COMMITTED_MEMBERSHIP_ANSWER_KIND.UNAVAILABLE,
            reason: 'injected_transient_in_flight_unavailable',
          };
        }
        return origRead(options);
      },
    });

    await turnChainValue(reopened.raft.campaign());
    reopened.raft.startScheduling();
    assert.equal(reopened.raft.readStatus().role, 'leader');

    // Swapping the service into handler.localServices starts reconcile #1.
    replace(reopened);
    assert.equal(await waitForCondition(() => membershipReads === 1, 5000, 10), true,
      'reconcile #1 is in-flight inside readCommittedMembership');

    if (withSiblingRetry) {
      // Arm a future retry timer on a sibling hosted partition before waking the in-flight partition.
      handler.participantReleaseRecovery.wake('sibling-p1', BOUND.RECOVERY_RETRY_MS);
    }

    // Deliver a real immediate wake while reconcile #1 is still in-flight, and yield
    // a macrotask so any premature dispatch() timer fires while running.has(partitionId).
    handler.participantReleaseRecovery.wake(reopened.partitionId, 0);
    await delay(25);
    assert.equal(membershipReads, 1,
      'in-flight reconcile #1 must remain single-flight while wake is queued');

    // Release reconcile #1 (which returns UNAVAILABLE); the queued wake must run
    // immediately on completion rather than waiting BOUND.RECOVERY_RETRY_MS (1000ms).
    const releasedAt = Date.now();
    releaseFirstAttempt.resolve();

    assert.equal(await waitForCondition(() =>
      participantCutoverPauseOf(reopened) === null,
    5000, 10), true, 'follow-up reconcile opens the partition');
    const wakeLatencyMs = Date.now() - releasedAt;

    assert.ok(membershipReads >= 2, `expected follow-up reconcile read, got ${membershipReads}`);
    assert.equal(participantReleaseAdmissionOf(reopened).state, ADMISSION.OPEN);
    assert.ok(wakeLatencyMs < IMMEDIATE_WAKE_BOUND_MS,
      `queued wake must run immediately (< ${IMMEDIATE_WAKE_BOUND_MS}ms, ` +
      `not ${BOUND.RECOVERY_RETRY_MS}ms); observed ${wakeLatencyMs}ms`);
    assert.ok(wakeLatencyMs < BOUND.RECOVERY_RETRY_MS);
  });
}

test('Case B: a real wake arriving while reconcile(partitionId) is in-flight runs immediately ' +
  'when the in-flight reconcile finishes (not penalized by BOUND.RECOVERY_RETRY_MS)',
{timeout: TEST_TIMEOUT_MS}, () => runInFlightImmediateWakeCase({withSiblingRetry: false}));

test('Case C: a sibling partition future retry timer does not delay an immediate wake ' +
  'queued while another partition reconcile is in-flight',
{timeout: TEST_TIMEOUT_MS}, () => runInFlightImmediateWakeCase({withSiblingRetry: true}));
