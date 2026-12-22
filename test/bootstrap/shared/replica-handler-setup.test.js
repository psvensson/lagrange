/**
 * Tests for ReplicaHandlerSetup shared component.
 *
 * @module test/bootstrap/shared/replica-handler-setup
 */

import {describe, it, beforeEach, afterEach} from 'node:test';
import assert from 'node:assert';
import {SERVICE_TYPE, TABLES} from '../../../src/constants/index.js';
import {CACHE_CDC_OPERATIONS} from '../../../src/cache/cache-constants.js';
import {RAFT_ROLE} from '../../../src/raft/constants.js';
import {ReplicaStatus} from '../../../src/rebalancer/replica-status.js';
import {SystemTableCache} from '../../../src/cache/system-table-cache.js';
import {ReplicaHandlerSetup} from '../../../src/bootstrap/shared/replica-handler-setup.js';
import {DependencyError} from '../../../src/bootstrap/bootstrap-errors.js';
import {TEST_BOOT_INCARNATION} from '../../test-helpers/boot-incarnation-fixture.js';

const TEST_NODE_ID = 'test-node';
const TEST_FORWARDS_EXECUTOR_OUTCOME_EMITTER =
  'should forward optional executorOutcomeEmitter to ReplicaHandler';

describe('ReplicaHandlerSetup', () => {
  let mockMessageRouter;
  let mockCdcIntegrationService;
  let mockSystemTableCache;
  let mockCreatePartitionService;
  let createdStateMachines;

  beforeEach(() => {
    createdStateMachines = [];

    // Create mock message router
    mockMessageRouter = {
      register: () => {},
    };

    // Create mock CDC integration service
    mockCdcIntegrationService = {
      updateSystemTableRow: async () => {},
      insertSystemTableRow: async () => {},
    };

    // Create mock system table cache
    mockSystemTableCache = new SystemTableCache();

    // Create mock partition service factory
    mockCreatePartitionService = async () => ({
      initialize: async () => {},
      shutdown: async () => {},
    });
  });

  afterEach(() => {
    // Clean up any created state machines
    for (const sm of createdStateMachines) {
      if (sm && typeof sm.stopTimeoutChecker === 'function') {
        sm.stopTimeoutChecker();
      }
      if (sm && typeof sm.clear === 'function') {
        sm.clear();
      }
    }
    createdStateMachines = [];
  });

  describe('create()', () => {
    it('should throw DependencyError when nodeId is missing', () => {
      assert.throws(
        () => ReplicaHandlerSetup.create({
          messageRouter: mockMessageRouter,
          cdcIntegrationService: mockCdcIntegrationService,
          systemTableCache: mockSystemTableCache,
          createPartitionService: mockCreatePartitionService,
        }),
        (error) => {
          assert.strictEqual(error instanceof DependencyError, true);
          assert.strictEqual(error.serviceName, 'ReplicaHandlerSetup');
          assert.strictEqual(error.dependencyName, 'nodeId');
          return true;
        },
      );
    });

    it('should throw DependencyError when messageRouter is missing', () => {
      assert.throws(
        () => ReplicaHandlerSetup.create({
          nodeId: 'test-node',
          cdcIntegrationService: mockCdcIntegrationService,
          systemTableCache: mockSystemTableCache,
          createPartitionService: mockCreatePartitionService,
        }),
        (error) => {
          assert.strictEqual(error instanceof DependencyError, true);
          assert.strictEqual(error.serviceName, 'ReplicaHandlerSetup');
          assert.strictEqual(error.dependencyName, 'messageRouter');
          return true;
        },
      );
    });

    it('should throw DependencyError when cdcIntegrationService is missing', () => {
      assert.throws(
        () => ReplicaHandlerSetup.create({
          nodeId: 'test-node',
          messageRouter: mockMessageRouter,
          systemTableCache: mockSystemTableCache,
          createPartitionService: mockCreatePartitionService,
        }),
        (error) => {
          assert.strictEqual(error instanceof DependencyError, true);
          assert.strictEqual(error.serviceName, 'ReplicaHandlerSetup');
          assert.strictEqual(error.dependencyName, 'cdcIntegrationService');
          return true;
        },
      );
    });

    it('should throw DependencyError when systemTableCache is missing', () => {
      assert.throws(
        () => ReplicaHandlerSetup.create({
          nodeId: 'test-node',
          messageRouter: mockMessageRouter,
          cdcIntegrationService: mockCdcIntegrationService,
          createPartitionService: mockCreatePartitionService,
        }),
        (error) => {
          assert.strictEqual(error instanceof DependencyError, true);
          assert.strictEqual(error.serviceName, 'ReplicaHandlerSetup');
          assert.strictEqual(error.dependencyName, 'systemTableCache');
          return true;
        },
      );
    });

    it('refuses a cache with no matching unsubscribe before acquiring the handler', () => {
      let subscriptions = 0;
      assert.throws(() => {
        const acquired = ReplicaHandlerSetup.create({
          nodeId: TEST_NODE_ID,
          messageRouter: mockMessageRouter,
          cdcIntegrationService: mockCdcIntegrationService,
          systemTableCache: {
            get: mockSystemTableCache.get.bind(mockSystemTableCache),
            filter: mockSystemTableCache.filter.bind(mockSystemTableCache),
            onCacheChange() {
              subscriptions += 1;
            },
          },
          createPartitionService: mockCreatePartitionService,
          ownerIncarnation: TEST_BOOT_INCARNATION,
          deferInitialization: true,
        });
        createdStateMachines.push(acquired.replicaStateMachine);
      }, {serviceName: 'ReplicaHandlerSetup', dependencyName: 'systemTableCache'});
      assert.equal(subscriptions, 0);
    });

    it('should throw DependencyError when createPartitionService is missing', () => {
      assert.throws(
        () => ReplicaHandlerSetup.create({
          nodeId: 'test-node',
          messageRouter: mockMessageRouter,
          cdcIntegrationService: mockCdcIntegrationService,
          systemTableCache: mockSystemTableCache,
        }),
        (error) => {
          assert.strictEqual(error instanceof DependencyError, true);
          assert.strictEqual(error.serviceName, 'ReplicaHandlerSetup');
          assert.strictEqual(error.dependencyName, 'createPartitionService');
          return true;
        },
      );
    });

    it('should create replicaHandler and replicaStateMachine with valid options', () => {
      const result = ReplicaHandlerSetup.create({
        nodeId: TEST_NODE_ID,
        messageRouter: mockMessageRouter,
        cdcIntegrationService: mockCdcIntegrationService,
        systemTableCache: mockSystemTableCache,
        createPartitionService: mockCreatePartitionService,
      });

      // Track for cleanup
      createdStateMachines.push(result.replicaStateMachine);

      assert.ok(result.replicaHandler, 'should return replicaHandler');
      assert.ok(result.replicaStateMachine, 'should return replicaStateMachine');
    });

    it('should return initialized replicaHandler', () => {
      const result = ReplicaHandlerSetup.create({
        nodeId: TEST_NODE_ID,
        messageRouter: mockMessageRouter,
        cdcIntegrationService: mockCdcIntegrationService,
        systemTableCache: mockSystemTableCache,
        createPartitionService: mockCreatePartitionService,
      });

      // Track for cleanup
      createdStateMachines.push(result.replicaStateMachine);

      // ReplicaHandler should be initialized
      assert.strictEqual(result.replicaHandler.initialized, true);
    });

    it('should reuse the canonical replicaStateMachine supplied by startup',
      () => {
        const replicaStateMachine =
          ReplicaHandlerSetup.createReplicaStateMachine({
            nodeId: TEST_NODE_ID,
            cdcIntegrationService: mockCdcIntegrationService,
            systemTableCache: mockSystemTableCache,
            ownerIncarnation: TEST_BOOT_INCARNATION,
          });
        createdStateMachines.push(replicaStateMachine);

        const result = ReplicaHandlerSetup.create({
          nodeId: TEST_NODE_ID,
          messageRouter: mockMessageRouter,
          cdcIntegrationService: mockCdcIntegrationService,
          systemTableCache: mockSystemTableCache,
          createPartitionService: mockCreatePartitionService,
          replicaStateMachine,
          ownerIncarnation: TEST_BOOT_INCARNATION,
        });

        assert.strictEqual(
          result.replicaStateMachine,
          replicaStateMachine,
          'handler setup must not replace the startup lifecycle owner',
        );
        assert.strictEqual(
          result.replicaHandler.replicaStateMachine,
          replicaStateMachine,
          'handler should receive the startup lifecycle owner',
        );
      });

    it('should accept optional dataDir parameter', () => {
      const result = ReplicaHandlerSetup.create({
        nodeId: TEST_NODE_ID,
        messageRouter: mockMessageRouter,
        cdcIntegrationService: mockCdcIntegrationService,
        systemTableCache: mockSystemTableCache,
        createPartitionService: mockCreatePartitionService,
        dataDir: '/custom/data/dir',
      });

      // Track for cleanup
      createdStateMachines.push(result.replicaStateMachine);

      assert.ok(result.replicaHandler);
      assert.strictEqual(result.replicaHandler.dataDir, '/custom/data/dir');
    });

    it('should accept optional rpcClient parameter', () => {
      const mockRpcClient = {send: () => {}};

      const result = ReplicaHandlerSetup.create({
        nodeId: TEST_NODE_ID,
        messageRouter: mockMessageRouter,
        cdcIntegrationService: mockCdcIntegrationService,
        systemTableCache: mockSystemTableCache,
        createPartitionService: mockCreatePartitionService,
        rpcClient: mockRpcClient,
      });

      // Track for cleanup
      createdStateMachines.push(result.replicaStateMachine);

      assert.ok(result.replicaHandler);
    });

    it('should register handler with message router', () => {
      let registerCalled = false;
      const trackingRouter = {
        register: () => {
          registerCalled = true;
        },
      };

      const result = ReplicaHandlerSetup.create({
        nodeId: TEST_NODE_ID,
        messageRouter: trackingRouter,
        cdcIntegrationService: mockCdcIntegrationService,
        systemTableCache: mockSystemTableCache,
        createPartitionService: mockCreatePartitionService,
      });

      // Track for cleanup
      createdStateMachines.push(result.replicaStateMachine);

      assert.strictEqual(registerCalled, true, 'should register with message router');
    });

    it(TEST_FORWARDS_EXECUTOR_OUTCOME_EMITTER, () => {
      const executorOutcomeEmitter = Object.freeze({
        emitOutcome() {},
      });

      const result = ReplicaHandlerSetup.create({
        nodeId: TEST_NODE_ID,
        messageRouter: mockMessageRouter,
        cdcIntegrationService: mockCdcIntegrationService,
        systemTableCache: mockSystemTableCache,
        createPartitionService: mockCreatePartitionService,
        executorOutcomeEmitter,
      });

      createdStateMachines.push(result.replicaStateMachine);

      assert.strictEqual(
        result.replicaHandler.executorOutcomeEmitter,
        executorOutcomeEmitter,
      );
    });

    it('should wire systemTableCache into ReplicaStateMachine so cached ' +
      'service role and group metadata are preserved', () => {
      const serviceId = 'p-cache-wire-r1';
      mockSystemTableCache.applySystemTableChange(
        TABLES.SERVICES,
        CACHE_CDC_OPERATIONS.INSERT,
        {
          service_id: serviceId,
          replica_id: serviceId,
          partition_id: 'p-cache-wire',
          node_id: TEST_NODE_ID,
          service_type: SERVICE_TYPE.PARTITION,
          group_id: 'group-seeded-cl021',
          status: ReplicaStatus.ACTIVE,
          raft_role: RAFT_ROLE.FOLLOWER,
          created_at: 1000,
          updated_at: 1000,
        },
      );

      const result = ReplicaHandlerSetup.create({
        nodeId: TEST_NODE_ID,
        messageRouter: mockMessageRouter,
        cdcIntegrationService: mockCdcIntegrationService,
        systemTableCache: mockSystemTableCache,
        createPartitionService: mockCreatePartitionService,
      });

      createdStateMachines.push(result.replicaStateMachine);

      assert.strictEqual(
        result.replicaStateMachine.systemTableCache,
        mockSystemTableCache,
        'ReplicaStateMachine must receive systemTableCache from setup',
      );
      const cdcData = result.replicaStateMachine._buildCreateCdcData(
        {
          replicaId: serviceId,
          replicaIdentity: serviceId,
          serviceId,
          partitionId: 'p-cache-wire',
          nodeId: TEST_NODE_ID,
          state: ReplicaStatus.ACTIVE,
          createdAt: 1000,
          stateEnteredAt: 1000,
        },
        serviceId,
        SERVICE_TYPE.PARTITION,
        `${TEST_NODE_ID}/partition/${serviceId}`,
      );
      assert.strictEqual(
        cdcData.raft_role,
        RAFT_ROLE.FOLLOWER,
        'cached raft_role must be preserved through wired systemTableCache',
      );
      assert.strictEqual(
        cdcData.group_id,
        'group-seeded-cl021',
        'cached group_id must be preserved through wired systemTableCache',
      );
    });
  });
});
