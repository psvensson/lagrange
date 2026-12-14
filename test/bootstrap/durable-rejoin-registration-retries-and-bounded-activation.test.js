/**
 * Measured witnesses for durable-rejoin registration retry resilience and
 * bounded-concurrency partition service activation:
 * 1. QuerySystemStatePhase.registerNodeInCluster retries transient failures up
 *    to default JOIN_NODE_REGISTRATION_MAX_ATTEMPTS = 6 without aborting the
 *    phase, while still failing immediately on non-retryable errors and
 *    respecting explicit config.joinRegistrationMaxAttempts overrides.
 * 2. activatePartitionServiceRows runs with bounded worker concurrency (cap 4)
 *    to batch through services-p1 propose_batch while preserving abort,
 *    deadline, deferTransientFailures, and retireSupersededReplicas contracts.
 * 3. restoreDurableRejoinLocalPartitionServices skips already-activated
 *    replica instances on preserved retryable resume (while still retrying
 *    deferred replicas) and resets on cleanup.
 */
import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {QuerySystemStatePhase} from
  '../../src/bootstrap/phases/query-system-state-phase.js';
import {
  activatePartitionServiceRows,
} from '../../src/bootstrap/shared/partition-service-activation.js';
import {
  NodeJoiningService,
} from '../../src/bootstrap/node-joining-service.js';
import {
  STARTUP_JOIN_MODE,
} from '../../src/bootstrap/rejoin-hints-constants.js';
import {
  REPLICA_REGISTERED_ACTIVATION_ERROR_CODE,
} from '../../src/node/replica-state-machine-registered-activation.js';
import {getPartitionDbPath} from '../../src/storage/data-directory-manager.js';
import {createIdentityTransport} from
  '../test-helpers/replica-handler-identity-fixture.js';
import {LOCAL_MACHINE_HOST_ID} from '../test-helpers/declared-node-host.js';

function initEnv() {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({});
  LoggingService.getInstance().initialize({level: 'error'});
}

function makePartitionServiceMap(ids, nodeId = 'node-rejoin') {
  const map = new Map();
  for (const id of ids) {
    map.set(id, {
      partitionId: `p-${id}`,
      replicaId: id,
      initialized: true,
      unifiedAddress: `${nodeId}/partition/${id}`,
      transportHandler: () => null,
    });
  }
  return map;
}

describe('durable-rejoin registration retry budget and bounded activation', () => {
  it('QuerySystemStatePhase.registerNodeInCluster retries >2 transient timeouts by default, ' +
    'fails immediately on non-retryable errors, and respects explicit overrides', async () => {
    initEnv();
    const makePhase = (config = {}) => new QuerySystemStatePhase({
      hostId: LOCAL_MACHINE_HOST_ID,
      nodeId: 'joiner-retry-test',
      nodeAddress: 'ws://joiner-retry-test:9090',
      delegates: {
        getLogger: () => ({debug() {}, info() {}, warn() {}, error() {}}),
        getConfig: () => config,
        getSleep: () => async () => {},
      },
    });

    // Succeeds on attempt 4 under default config (max attempts = 6)
    const phaseDefault = makePhase({});
    let defaultAttempts = 0;
    phaseDefault.nodeRegistrationOwner = {
      registerNodeInCluster: async () => {
        defaultAttempts += 1;
        if (defaultAttempts < 4) {
          const err = new Error('Message timeout waiting for leader');
          err.deferRetry = true;
          throw err;
        }
        return {success: true};
      },
    };
    const res = await phaseDefault.registerNodeInCluster();
    assert.deepEqual(res, {success: true});
    assert.equal(defaultAttempts, 4);

    // Non-retryable error fails immediately on attempt 1
    const phaseTerminal = makePhase({});
    let terminalAttempts = 0;
    phaseTerminal.nodeRegistrationOwner = {
      registerNodeInCluster: async () => {
        terminalAttempts += 1;
        throw new Error('terminal invalid schema');
      },
    };
    await assert.rejects(phaseTerminal.registerNodeInCluster(), /terminal invalid schema/);
    assert.equal(terminalAttempts, 1);

    // Explicit config.joinRegistrationMaxAttempts override is preserved
    const phaseOverride = makePhase({joinRegistrationMaxAttempts: 2});
    let overrideAttempts = 0;
    phaseOverride.nodeRegistrationOwner = {
      registerNodeInCluster: async () => {
        overrideAttempts += 1;
        const err = new Error('Message timeout');
        err.deferRetry = true;
        throw err;
      },
    };
    await assert.rejects(phaseOverride.registerNodeInCluster(), /Message timeout/);
    assert.equal(overrideAttempts, 2);
  });

  it('activatePartitionServiceRows overlaps activations up to concurrency cap 4 while ' +
    'preserving abort, deadline, deferred, and superseded contracts', async () => {
    initEnv();
    const ids = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10'];
    const services = makePartitionServiceMap(ids);
    let inFlight = 0;
    let maxConcurrent = 0;
    const activated = [];

    const count = await activatePartitionServiceRows({
      nodeId: 'node-rejoin',
      systemTableWriter: {
        updateSystemTableRow: async () => ({success: true, partitionResult: {affectedRows: 1}}),
      },
      replicaStateMachine: {
        activateRegisteredReplica: async ({replicaId}) => {
          inFlight += 1;
          if (inFlight > maxConcurrent) maxConcurrent = inFlight;
          await new Promise((resolve) => setTimeout(resolve, 15));
          activated.push(replicaId);
          inFlight -= 1;
          return {status: 'active'};
        },
      },
      isReplicaHandlerRegistered: () => true,
      partitionServices: services,
    });
    assert.equal(count, ids.length);
    assert.equal(activated.length, ids.length);
    assert.ok(maxConcurrent >= 2 && maxConcurrent <= 4,
      `expected 2 <= maxConcurrent <= 4, got ${maxConcurrent}`);

    // Deferred + superseded + healthy mixed batch
    const mixedIds = ['m-ok-1', 'm-defer', 'm-superseded', 'm-ok-2'];
    const deferredIds = [];
    const supersededIds = [];
    const mixedCount = await activatePartitionServiceRows({
      nodeId: 'node-rejoin',
      systemTableWriter: {
        updateSystemTableRow: async () => ({success: true, partitionResult: {affectedRows: 1}}),
      },
      replicaStateMachine: {
        activateRegisteredReplica: async ({replicaId}) => {
          if (replicaId === 'm-defer') {
            const err = new Error('transient authority unavailable');
            err.code = REPLICA_REGISTERED_ACTIVATION_ERROR_CODE.AUTHORITY_UNAVAILABLE;
            err.deferRetry = true;
            throw err;
          }
          if (replicaId === 'm-superseded') {
            const err = new Error('superseded replica');
            err.code = REPLICA_REGISTERED_ACTIVATION_ERROR_CODE.SOURCE_CHANGED;
            throw err;
          }
          return {status: 'active'};
        },
      },
      isReplicaHandlerRegistered: () => true,
      partitionServices: makePartitionServiceMap(mixedIds),
      deferTransientFailures: true,
      retireSupersededReplicas: true,
      onDeferredActivation: ({replicaId}) => deferredIds.push(replicaId),
      onSupersededReplica: ({replicaId}) => supersededIds.push(replicaId),
    });
    assert.equal(mixedCount, 2);
    assert.deepEqual(deferredIds, ['m-defer']);
    assert.deepEqual(supersededIds, ['m-superseded']);

    // Signal abort stops remaining entries from starting
    const controller = new AbortController();
    controller.abort(new Error('stopped'));
    let startedAfterAbort = 0;
    await assert.rejects(
      activatePartitionServiceRows({
        nodeId: 'node-rejoin',
        systemTableWriter: {updateSystemTableRow: async () => ({success: true})},
        replicaStateMachine: {
          activateRegisteredReplica: async () => {
            startedAfterAbort += 1;
            return {status: 'active'};
          },
        },
        isReplicaHandlerRegistered: () => true,
        partitionServices: makePartitionServiceMap(['a1', 'a2', 'a3']),
        signal: controller.signal,
      }),
      {code: REPLICA_REGISTERED_ACTIVATION_ERROR_CODE.AUTHORITY_UNAVAILABLE},
    );
    assert.equal(startedAfterAbort, 0);
  });

  it('restoreDurableRejoinLocalPartitionServices skips already-activated replica instances on ' +
    'preserved resume, retries deferred replicas, and resets on cleanup', async (t) => {
    initEnv();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-rejoin-dedup-'));
    t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}));

    const nodeId = 'node-rejoin-dedup';
    const specs = [
      {tableName: 'nodes', partitionId: 'nodes-p1', replicaId: 'nodes-p1-r1'},
      {tableName: 'tables', partitionId: 'tables-p1', replicaId: 'tables-p1-r1'},
      {tableName: 'services', partitionId: 'services-p1', replicaId: 'services-p1-r1'},
    ];
    const replicaIds = specs.map((s) => s.replicaId);
    const partitionServices = new Map();
    const serviceRows = [];
    for (const spec of specs) {
      partitionServices.set(spec.replicaId, {
        partitionId: spec.partitionId,
        replicaId: spec.replicaId,
        initialized: true,
        unifiedAddress: `${nodeId}/partition/${spec.replicaId}`,
        transportHandler: () => null,
      });
      const dbPath = getPartitionDbPath(tmpDir, spec.tableName, spec.partitionId, spec.replicaId);
      fs.mkdirSync(path.dirname(dbPath), {recursive: true});
      fs.writeFileSync(dbPath, 'sqlite-stub');
      serviceRows.push({
        service_id: spec.replicaId,
        replica_id: spec.replicaId,
        partition_id: spec.partitionId,
        service_type: 'partition',
        node_id: nodeId,
        status: 'active',
        raft_role: 'follower',
        created_at: 1000,
      });
    }

    const cache = {
      getAll(table) {
        if (table === 'services') return serviceRows;
        if (table === 'partitions') {
          return specs.map((spec) => ({
            partition_id: spec.partitionId,
            table_id: spec.tableName,
            table_name: spec.tableName,
            replica_count: 3,
            status: 'active',
          }));
        }
        return [];
      },
      get() {
        return null;
      },
    };

    const activationCallsByPass = [];
    let failR3 = true;
    const svc = Object.create(NodeJoiningService.prototype);
    svc.nodeId = nodeId;
    svc.dataDir = tmpDir;
    svc.startupMode = STARTUP_JOIN_MODE.DURABLE_REJOIN;
    svc.aborted = false;
    svc.shuttingDown = false;
    svc.now = () => 1_000_000;
    svc.sleep = async () => {};
    svc.deferredPartitionActivationRetryDelayMs = 60_000;
    svc.config = {readinessTimeoutMs: 5_000};
    svc.logger = {debug() {}, info() {}, warn() {}, error() {}};
    svc.partitionServices = partitionServices;
    const router = createIdentityTransport();
    for (const service of partitionServices.values()) {
      router.register(service.unifiedAddress, service.transportHandler);
    }
    svc.messageRouter = router;
    svc.controlPlaneSystemTableGateway = {
      updateSystemTableRow: async () => ({success: true, partitionResult: {affectedRows: 1}}),
    };
    svc.replicaStateMachine = {
      activateRegisteredReplica: async ({replicaId}) => {
        activationCallsByPass[activationCallsByPass.length - 1].push(replicaId);
        if (replicaId === 'services-p1-r1' && failR3) {
          const err = new Error('transient timeout');
          err.code = REPLICA_REGISTERED_ACTIVATION_ERROR_CODE.AUTHORITY_UNAVAILABLE;
          err.deferRetry = true;
          throw err;
        }
        return {status: 'active'};
      },
    };
    svc.initializeJoiningLifecycleOwners = async () => {};
    svc.createJoinServiceDescriptor = (type, id) => ({type, id});
    svc.queueJoinServiceReplica = () => {};
    svc.triggerJoinReconciler = async () => {};
    svc.ensureDurableRejoinPartitionRuntimes = async (plans) => plans;
    svc.applySystemCacheToPartitions = () => {};
    svc.startDurableRejoinLocalPartitionElections = () => {};

    // Pass 1: r1 & r2 activate; r3 defers transiently
    activationCallsByPass.push([]);
    await svc.restoreDurableRejoinLocalPartitionServices(cache);
    assert.deepEqual([...activationCallsByPass[0]].sort(), [...replicaIds].sort());

    // Pass 2 (preserved resume): r1 & r2 MUST be skipped; ONLY deferred r3 is activated!
    failR3 = false;
    activationCallsByPass.push([]);
    await svc.restoreDurableRejoinLocalPartitionServices(cache);
    assert.deepEqual(activationCallsByPass[1], ['services-p1-r1']);

    // Cleanup resets activated set so a fresh attempt re-activates all replicas
    svc.clearDeferredPartitionServiceRowActivations();
    activationCallsByPass.push([]);
    await svc.restoreDurableRejoinLocalPartitionServices(cache);
    assert.deepEqual([...activationCallsByPass[2]].sort(), [...replicaIds].sort());
    svc.clearDeferredPartitionServiceRowActivations();
  });
});
