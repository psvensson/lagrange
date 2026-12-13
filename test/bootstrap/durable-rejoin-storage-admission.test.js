// Durable rejoin storage admission (src/bootstrap/durable-rejoin-storage-admission.js):
// a restoring replica waits for its authoritative lifecycle observation within
// its bound and refuses, retryable, when the authority stays unavailable.
import {test} from '../../src/test-helpers/tap.js';
import {NodeJoiningService} from '../../src/bootstrap/node-joining-service.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {LOCAL_MACHINE_HOST_ID} from '../test-helpers/declared-node-host.js';
import {
  DURABLE_REJOIN_LIFECYCLE_AUTHORITY_UNAVAILABLE,
  assertDurableRejoinStorageAdmission,
} from '../../src/bootstrap/durable-rejoin-storage-admission.js';

test('assertDurableRejoinStorageAdmission - retries transient unavailable lifecycle authority before succeeding',
  async (t) => {
    let observations = 0;
    const expectedRow = {
      service_id: 'stock-p5-r3',
      replica_id: 'stock-p5-r3',
      partition_id: 'stock-p5',
      node_id: 'node-3',
      service_type: 'partition',
      status: 'active',
      raft_role: 'VOTER',
      created_at: 100,
      state_entered_at: 200,
      cleanup_token: null,
    };
    const fakeStateMachine = {
      sleep: async () => {},
      getControlPlaneSystemTableGateway: () => ({
        readAuthoritativeRows: async () => {
          observations += 1;
          if (observations < 3) {
            return {success: false, error: 'owner_fact_below_term_floor'};
          }
          return {success: true, rows: [expectedRow]};
        },
      }),
    };

    await assertDurableRejoinStorageAdmission(fakeStateMachine, {
      restoringExistingReplica: true,
      replicaId: 'stock-p5-r3',
      authorityObservationPollIntervalMs: 1,
      maxAuthorityObservationAttempts: 5,
      lifecycleAuthority: {
        replicaId: 'stock-p5-r3',
        replicaCreatedAt: 100,
        partitionId: 'stock-p5',
        nodeId: 'node-3',
        serviceType: 'partition',
        status: 'active',
        durableVersionColumn: 'state_entered_at',
        durableVersion: 200,
      },
    });
    t.equal(observations, 3,
      'must retry transient services-p1 election unavailability and succeed once authoritative row is readable');

    const alwaysUnavailableMachine = {
      sleep: async () => {},
      getControlPlaneSystemTableGateway: () => ({
        readAuthoritativeRows: async () => ({
          success: false,
          error: 'owner_fact_below_term_floor',
        }),
      }),
    };
    let caught = null;
    try {
      await assertDurableRejoinStorageAdmission(alwaysUnavailableMachine, {
        restoringExistingReplica: true,
        replicaId: 'stock-p5-r3',
        authorityObservationPollIntervalMs: 0,
        maxAuthorityObservationAttempts: 3,
        lifecycleAuthority: {
          replicaId: 'stock-p5-r3',
          replicaCreatedAt: 100,
          partitionId: 'stock-p5',
          nodeId: 'node-3',
          serviceType: 'partition',
          status: 'active',
          durableVersionColumn: 'state_entered_at',
          durableVersion: 200,
        },
      });
    } catch (error) {
      caught = error;
    }
    t.ok(caught, 'must throw when authority remains unavailable after retry budget');
    t.equal(caught?.code, DURABLE_REJOIN_LIFECYCLE_AUTHORITY_UNAVAILABLE);
    t.equal(caught?.deferRetry, true);
  });

test('ensureDurableRejoinPartitionRuntimes skips replicas authoritatively absent or ' +
  'terminal (removed/failed) in services-p1 while still aborting on unavailable ' +
  'authority or live-status version mismatch', async (t) => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({
    node: {id: 'a1476559'},
    logging: {level: 'error'},
  });
  LoggingService.getInstance().initialize({level: 'error'});

  const makeRestorePlan = (replicaId, partitionId) => ({
    replicaId,
    partitionId,
    restoringExistingReplica: true,
    authorityObservationPollIntervalMs: 0,
    maxAuthorityObservationAttempts: 1,
    lifecycleAuthority: {
      replicaId,
      replicaCreatedAt: 100,
      partitionId,
      nodeId: 'a1476559',
      serviceType: 'partition',
      status: 'active',
      durableVersionColumn: 'state_entered_at',
      durableVersion: 200,
    },
  });

  const makeJoinService = (readRowsForReplica) => {
    const service = new NodeJoiningService({
      hostId: LOCAL_MACHINE_HOST_ID,
      bootIncarnation: 2,
      nodeId: 'a1476559',
      nodeAddress: 'ws://127.0.0.1:19200',
      seedNodeAddress: 'http://127.0.0.1:18080',
    });
    service.joinDesiredServiceDefinitions = new Map();
    service.joinReplicaOptionsByServiceId = new Map();
    service.replicaStateMachine = {
      sleep: async () => {},
      getControlPlaneSystemTableGateway: () => ({
        readAuthoritativeRows: async (_table, _sql, params) =>
          readRowsForReplica(params?.[0]),
      }),
    };
    service.createJoinPartitionReplica = async ({replicaOptions}) => {
      await assertDurableRejoinStorageAdmission(
        service.replicaStateMachine,
        replicaOptions,
      );
      service.partitionServices.set(replicaOptions.replicaId, {
        replicaId: replicaOptions.replicaId,
        initialized: true,
      });
    };
    return service;
  };

  // Positive cases: authoritatively deleted (row=null), REMOVED, and FAILED replicas
  // are skipped cleanly without aborting surviving replicas in the same rejoin batch.
  const absentId = 'replace-replica-2ed2ac8c';
  const removedId = 'replace-replica-removed';
  const failedId = 'replace-replica-failed';
  const liveId = 'replica_operations-p1-r2';
  const liveRow = {
    service_id: liveId,
    replica_id: liveId,
    partition_id: 'replica_operations-p1',
    node_id: 'a1476559',
    service_type: 'partition',
    status: 'active',
    raft_role: 'VOTER',
    created_at: 100,
    state_entered_at: 200,
    cleanup_token: null,
  };
  const service = makeJoinService((replicaId) => {
    if (replicaId === absentId) return {success: true, rows: []};
    if (replicaId === removedId) {
      return {
        success: true,
        rows: [{...liveRow, service_id: removedId, replica_id: removedId, status: 'removed'}],
      };
    }
    if (replicaId === failedId) {
      return {
        success: true,
        rows: [{...liveRow, service_id: failedId, replica_id: failedId, status: 'failed'}],
      };
    }
    return {success: true, rows: [liveRow]};
  });
  const plans = [
    makeRestorePlan(absentId, 'replica_operations-p1'),
    makeRestorePlan(removedId, 'replica_operations-p1'),
    makeRestorePlan(failedId, 'replica_operations-p1'),
    makeRestorePlan(liveId, 'replica_operations-p1'),
  ];
  for (const plan of plans) {
    service.joinDesiredServiceDefinitions.set(plan.replicaId, plan);
    service.joinReplicaOptionsByServiceId.set(plan.replicaId, plan);
  }

  const restored = await service.ensureDurableRejoinPartitionRuntimes(plans);
  t.same(
    restored.map((plan) => plan.replicaId),
    [liveId],
    'must skip authoritatively absent/removed/failed replicas and restore surviving live replicas',
  );
  t.equal(service.joinDesiredServiceDefinitions.has(absentId), false);
  t.equal(service.joinDesiredServiceDefinitions.has(removedId), false);
  t.equal(service.joinDesiredServiceDefinitions.has(failedId), false);
  t.equal(service.joinDesiredServiceDefinitions.has(liveId), true);

  // Negative control 1: unavailable services-p1 authority MUST still throw/abort
  const unavailableService = makeJoinService(() => ({
    success: false,
    error: 'owner_fact_below_term_floor',
  }));
  await t.rejects(
    unavailableService.ensureDurableRejoinPartitionRuntimes([
      makeRestorePlan(liveId, 'replica_operations-p1'),
    ]),
    {code: DURABLE_REJOIN_LIFECYCLE_AUTHORITY_UNAVAILABLE},
    'unavailable lifecycle authority must never be skipped',
  );

  // Negative control 2: live non-terminal status with changed durableVersion MUST still throw/abort
  const changedLiveService = makeJoinService(() => ({
    success: true,
    rows: [{...liveRow, state_entered_at: 999}],
  }));
  await t.rejects(
    changedLiveService.ensureDurableRejoinPartitionRuntimes([
      makeRestorePlan(liveId, 'replica_operations-p1'),
    ]),
    {code: 'DURABLE_REJOIN_LIFECYCLE_AUTHORITY_CHANGED'},
    'live non-terminal version mismatch must still abort and retry cleanly',
  );
});
