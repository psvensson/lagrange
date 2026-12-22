/**
 * Tests for ControlPlaneSetup shared component.
 *
 * @module test/bootstrap/shared/control-plane-setup
 */

import {describe, it, beforeEach, afterEach} from 'node:test';
import assert from 'node:assert';
import {ControlPlaneSetup} from
  '../../../src/bootstrap/shared/control-plane-setup.js';
import {DependencyError} from
  '../../../src/bootstrap/bootstrap-errors.js';
import {DistributedTransactionCoordinator} from
  '../../../src/query/distributed/distributed-transaction-coordinator.js';
import {LEASE_STATE} from
  '../../../src/control-plane/lease-service-constants.js';
import {ExecutorOutcomeEmitter} from
  '../../../src/rebalancer/executor-outcome-emitter.js';
import {TEST_BOOT_INCARNATION} from '../../test-helpers/boot-incarnation-fixture.js';
import {readinessCollaboratorFake} from
  '../../helpers/readiness-service-fixture.js';

const TEST_NODE_ID = 'test-node';
const TEST_NODE_ADDRESS = 'localhost:8080';
const TEST_FORWARDS_EXECUTOR_OUTCOME_EMITTER =
  'should forward optional executorOutcomeEmitter to RebalanceCoordinator';
const TEST_CLUSTER_INCARNATION_FENCE_BLOCKED = Object.freeze({
  state: 'identity_mismatch',
  allowed: false,
  reasonCodes: Object.freeze(['cluster_incarnation_identity_mismatch']),
  localIdentityState: 'mismatched',
  durableMembershipState: 'present',
  peerProofState: 'recovered',
});

async function shutdownControlPlaneResult(result) {
  const shutdownCoordinator = result.rebalanceCoordinator.shutdown;
  if (typeof shutdownCoordinator === 'function') {
    await shutdownCoordinator.call(result.rebalanceCoordinator);
  }
  result.leaseService.stop();
  result.heartbeatService.stop();
  result.endpointService.stop();
  result.dispatchService.stop();
}

describe('ControlPlaneSetup', () => {
  let mockMessageRouter;
  let mockCdcIntegrationService;
  let mockSystemTableCache;
  let mockTablePolicyService;
  let mockMessageGroupServices;
  let createdServices;

  beforeEach(() => {
    createdServices = [];
    const transactionCoordinator = new DistributedTransactionCoordinator({
      beginParticipant: async () => {},
      prepareParticipant: async () => {},
      commitParticipant: async () => {},
      rollbackParticipant: async () => {},
      persistTransaction: async () => {},
      persistParticipant: async () => {},
      persistWriteOperation: async () => {},
    });

    const registeredHandlers = new Map();
    // ControlPlaneSetup wires the router and the cache into the node's
    // readiness service, which validates each collaborator's interface:
    // the fixture completes these stubs with the neutral answers.
    mockMessageRouter = readinessCollaboratorFake('messageRouter', {
      register: (address, handler) => {
        registeredHandlers.set(address, handler);
      },
      getRegisteredHandler: (address) =>
        registeredHandlers.get(address) || null,
      unregisterExact: (address, handler) => {
        if (registeredHandlers.get(address) !== handler) {
          return false;
        }
        registeredHandlers.delete(address);
        return true;
      },
      send: async () => {},
    });

    mockCdcIntegrationService = {
      updateSystemTableRow: async () => {},
      insertSystemTableRow: async () => {},
      sqlQueryEngine: {
        execute: async () => ({rows: []}),
        transactionCoordinator,
        setServiceLifecycleCommandOwner(owner) {
          this.serviceLifecycleCommandOwner = owner;
        },
        setRuntimeAccessPolicyOwner(owner) {
          this.runtimeAccessPolicyOwner = owner;
        },
      },
    };

    mockSystemTableCache = readinessCollaboratorFake('systemTableCache', {
      get: () => null,
      getAll: () => [],
      filter: () => [],
    });

    mockTablePolicyService = {
      getPolicy: () => null,
      initialize: () => {},
    };

    mockMessageGroupServices = new Map();
  });

  afterEach(async () => {
    for (const result of createdServices) {
      await shutdownControlPlaneResult(result);
    }
    createdServices = [];
  });

  describe('create()', () => {
    it('should throw DependencyError when nodeId is missing',
      async () => {
        await assert.rejects(
          async () => ControlPlaneSetup.create({
            bootIncarnation: TEST_BOOT_INCARNATION,
            nodeAddress: 'localhost:8080',
            messageRouter: mockMessageRouter,
            cdcIntegrationService: mockCdcIntegrationService,
            systemTableCache: mockSystemTableCache,
            tablePolicyService: mockTablePolicyService,
          }),
          (error) => {
            assert.strictEqual(
              error instanceof DependencyError, true,
            );
            assert.strictEqual(
              error.serviceName, 'ControlPlaneSetup',
            );
            assert.strictEqual(error.dependencyName, 'nodeId');
            return true;
          },
        );
      });

    it('should throw DependencyError when nodeAddress is missing',
      async () => {
        await assert.rejects(
          async () => ControlPlaneSetup.create({
            bootIncarnation: TEST_BOOT_INCARNATION,
            nodeId: 'test-node',
            messageRouter: mockMessageRouter,
            cdcIntegrationService: mockCdcIntegrationService,
            systemTableCache: mockSystemTableCache,
            tablePolicyService: mockTablePolicyService,
          }),
          (error) => {
            assert.strictEqual(
              error instanceof DependencyError, true,
            );
            assert.strictEqual(
              error.serviceName, 'ControlPlaneSetup',
            );
            assert.strictEqual(
              error.dependencyName, 'nodeAddress',
            );
            return true;
          },
        );
      });

    it('should throw DependencyError when messageRouter is missing',
      async () => {
        await assert.rejects(
          async () => ControlPlaneSetup.create({
            bootIncarnation: TEST_BOOT_INCARNATION,
            nodeId: 'test-node',
            nodeAddress: 'localhost:8080',
            cdcIntegrationService: mockCdcIntegrationService,
            systemTableCache: mockSystemTableCache,
            tablePolicyService: mockTablePolicyService,
          }),
          (error) => {
            assert.strictEqual(
              error instanceof DependencyError, true,
            );
            assert.strictEqual(
              error.serviceName, 'ControlPlaneSetup',
            );
            assert.strictEqual(
              error.dependencyName, 'messageRouter',
            );
            return true;
          },
        );
      });

    it('should throw DependencyError when cdc is missing',
      async () => {
        await assert.rejects(
          async () => ControlPlaneSetup.create({
            bootIncarnation: TEST_BOOT_INCARNATION,
            nodeId: 'test-node',
            nodeAddress: 'localhost:8080',
            messageRouter: mockMessageRouter,
            systemTableCache: mockSystemTableCache,
            tablePolicyService: mockTablePolicyService,
          }),
          (error) => {
            assert.strictEqual(
              error instanceof DependencyError, true,
            );
            assert.strictEqual(
              error.serviceName, 'ControlPlaneSetup',
            );
            assert.strictEqual(
              error.dependencyName, 'cdcIntegrationService',
            );
            return true;
          },
        );
      });

    it('should throw DependencyError when cache is missing',
      async () => {
        await assert.rejects(
          async () => ControlPlaneSetup.create({
            bootIncarnation: TEST_BOOT_INCARNATION,
            nodeId: 'test-node',
            nodeAddress: 'localhost:8080',
            messageRouter: mockMessageRouter,
            cdcIntegrationService: mockCdcIntegrationService,
            tablePolicyService: mockTablePolicyService,
          }),
          (error) => {
            assert.strictEqual(
              error instanceof DependencyError, true,
            );
            assert.strictEqual(
              error.serviceName, 'ControlPlaneSetup',
            );
            assert.strictEqual(
              error.dependencyName, 'systemTableCache',
            );
            return true;
          },
        );
      });

    it('should throw DependencyError when policy is missing',
      async () => {
        await assert.rejects(
          async () => ControlPlaneSetup.create({
            bootIncarnation: TEST_BOOT_INCARNATION,
            nodeId: 'test-node',
            nodeAddress: 'localhost:8080',
            messageRouter: mockMessageRouter,
            cdcIntegrationService: mockCdcIntegrationService,
            systemTableCache: mockSystemTableCache,
          }),
          (error) => {
            assert.strictEqual(
              error instanceof DependencyError, true,
            );
            assert.strictEqual(
              error.serviceName, 'ControlPlaneSetup',
            );
            assert.strictEqual(
              error.dependencyName, 'tablePolicyService',
            );
            return true;
          },
        );
      });

    it('should throw DependencyError when transactionCoordinator is missing',
      async () => {
        await assert.rejects(
          async () => ControlPlaneSetup.create({
            bootIncarnation: TEST_BOOT_INCARNATION,
            nodeId: 'test-node',
            nodeAddress: 'localhost:8080',
            messageRouter: mockMessageRouter,
            cdcIntegrationService: {
              ...mockCdcIntegrationService,
              sqlQueryEngine: {
                execute: async () => ({rows: []}),
              },
            },
            systemTableCache: mockSystemTableCache,
            tablePolicyService: mockTablePolicyService,
          }),
          (error) => {
            assert.strictEqual(
              error instanceof DependencyError, true,
            );
            assert.strictEqual(
              error.serviceName, 'ControlPlaneSetup',
            );
            assert.strictEqual(
              error.dependencyName, 'transactionCoordinator',
            );
            return true;
          },
        );
      });

    it(TEST_FORWARDS_EXECUTOR_OUTCOME_EMITTER,
      async () => {
        const executorOutcomeEmitter = new ExecutorOutcomeEmitter();

        const result = await ControlPlaneSetup.create({
          bootIncarnation: TEST_BOOT_INCARNATION,
          nodeId: TEST_NODE_ID,
          nodeAddress: TEST_NODE_ADDRESS,
          messageRouter: mockMessageRouter,
          cdcIntegrationService: mockCdcIntegrationService,
          systemTableCache: mockSystemTableCache,
          tablePolicyService: mockTablePolicyService,
          executorOutcomeEmitter,
        });

        createdServices.push(result);

        assert.strictEqual(
          result.rebalanceCoordinator.executorOutcomeEmitter,
          executorOutcomeEmitter,
        );
      });

    it('should attach replicaConsensusEvents relay to RebalanceCoordinator ' +
      'and detach on shutdown',
    async () => {
      const listeners = new Set();
      let unsubscribedCount = 0;
      const replicaConsensusEvents = {
        subscribe(listener) {
          listeners.add(listener);
          return () => {
            unsubscribedCount += 1;
            listeners.delete(listener);
          };
        },
      };

      const result = await ControlPlaneSetup.create({
        bootIncarnation: TEST_BOOT_INCARNATION,
        nodeId: TEST_NODE_ID,
        nodeAddress: TEST_NODE_ADDRESS,
        messageRouter: mockMessageRouter,
        cdcIntegrationService: mockCdcIntegrationService,
        systemTableCache: mockSystemTableCache,
        tablePolicyService: mockTablePolicyService,
        replicaConsensusEvents,
      });

      try {
        assert.strictEqual(
          result.rebalanceCoordinator.workflowOwner.replicaConsensusEvents,
          replicaConsensusEvents,
          'workflow owner must receive the node replicaConsensusEvents relay',
        );
        assert.strictEqual(
          listeners.size,
          1,
          'ControlPlaneSetup must subscribe RebalanceCoordinator to the relay',
        );
        for (const listener of listeners) {
          listener({
            partitionId: 'p-relay-wiring',
            replicaId: 'p-relay-wiring-r1',
            confState: {voters: ['p-relay-wiring-r1'], learners: []},
            leaderId: 'p-relay-wiring-r1',
            term: 2,
          });
        }
      } finally {
        await shutdownControlPlaneResult(result);
      }

      assert.strictEqual(
        unsubscribedCount,
        1,
        'coordinator shutdown must detach the replicaConsensusEvents listener',
      );
      assert.strictEqual(listeners.size, 0);
    });

    it('should return decomposed services and coordinator',
      async () => {
        let componentArtifactLoader = null;
        const result = await ControlPlaneSetup.create({
          bootIncarnation: TEST_BOOT_INCARNATION,
          nodeId: 'test-node',
          nodeAddress: 'localhost:8080',
          messageRouter: mockMessageRouter,
          cdcIntegrationService: mockCdcIntegrationService,
          systemTableCache: mockSystemTableCache,
          tablePolicyService: mockTablePolicyService,
          wasmComponentDriver: {
            setArtifactLoader(loader) {
              componentArtifactLoader = loader;
            },
          },
        });

        createdServices.push(result);

        assert.ok(result.heartbeatService);
        const beforePressureSampleMs = Date.now();
        const pressureSample = result.heartbeatService.resourceDiagnosticsSampler
          .collectProcessPressureSample();
        assert.ok(pressureSample.timestamp >= beforePressureSampleMs &&
          pressureSample.timestamp <= Date.now(), 'ordinary nodes use wall-clock observation stamps');
        assert.ok(result.leaseService);
        assert.ok(result.endpointService);
        assert.ok(result.dispatchService);
        assert.ok(result.rebalanceCoordinator);
        assert.ok(result.systemMetadataOwners);
        assert.strictEqual(
          typeof result.controlPlaneSystemTableGateway?.readAuthoritativeRows,
          'function',
        );
        assert.strictEqual(result.controlPlaneSystemTableGateway,
          result.dispatchService.controlPlaneSystemTableGateway);
        assert.strictEqual(result.controlPlaneSystemTableGateway,
          result.rebalanceCoordinator.controlPlaneSystemTableGateway);
        assert.strictEqual(
          result.serviceLifecycleCommandOwner.catalogOwner,
          result.systemMetadataOwners.serviceInstallCatalogOwner,
        );
        assert.strictEqual(
          mockCdcIntegrationService.sqlQueryEngine
            .serviceLifecycleCommandOwner,
          result.serviceLifecycleCommandOwner,
        );
        assert.strictEqual(
          result.serviceLifecycleCommandOwner.runtimeAccessPolicyOwner,
          result.systemMetadataOwners.runtimeAccessPolicyOwner,
        );
        assert.strictEqual(
          mockCdcIntegrationService.sqlQueryEngine.runtimeAccessPolicyOwner,
          result.systemMetadataOwners.runtimeAccessPolicyOwner,
        );
        assert.strictEqual(
          result.endpointService.serviceEndpointsOwner,
          result.systemMetadataOwners.serviceEndpointsOwner,
        );
        assert.strictEqual(typeof componentArtifactLoader, 'function');
        const forwardedCalls = [];
        const originalLoad = result.serviceLifecycleCommandOwner.loadComponentArtifact;
        result.serviceLifecycleCommandOwner.loadComponentArtifact = async (
          targetArg, optionsArg,
        ) => {
          forwardedCalls.push([targetArg, optionsArg]);
          return {forwarded: true};
        };
        try {
          const sampleTarget = {artifactDigest: 'sha256:test'};
          const sampleOptions = {findPreparedBytes: () => null};
          const loaded = await componentArtifactLoader(sampleTarget, sampleOptions);
          assert.deepStrictEqual(loaded, {forwarded: true});
          assert.deepStrictEqual(forwardedCalls, [[sampleTarget, sampleOptions]]);
        } finally {
          result.serviceLifecycleCommandOwner.loadComponentArtifact = originalLoad;
        }
      });

    it('stamps the shared placement and heartbeat pressure sample on the supplied clock',
      async () => {
        let nodeNowMs = 4_000;
        const maxAgeMs = 1_000;
        const result = await ControlPlaneSetup.create({
          bootIncarnation: TEST_BOOT_INCARNATION,
          nodeId: TEST_NODE_ID,
          nodeAddress: TEST_NODE_ADDRESS,
          messageRouter: mockMessageRouter,
          cdcIntegrationService: mockCdcIntegrationService,
          systemTableCache: mockSystemTableCache,
          tablePolicyService: mockTablePolicyService,
          now: () => nodeNowMs,
        });
        createdServices.push(result);

        const sampler = result.heartbeatService.resourceDiagnosticsSampler;
        const first = sampler.getSharedProcessPressureSample(maxAgeMs);
        assert.strictEqual(first.timestamp, nodeNowMs);
        nodeNowMs += maxAgeMs - 1;
        assert.strictEqual(sampler.getSharedProcessPressureSample(maxAgeMs), first);
        nodeNowMs += 1;
        const next = sampler.getSharedProcessPressureSample(maxAgeMs);
        assert.strictEqual(next.timestamp, nodeNowMs);
        assert.strictEqual(next.sampleId, first.sampleId + 1);
      });

    it('should keep lease sweep frozen until activation barrier',
      async () => {
        const result = await ControlPlaneSetup.create({
          bootIncarnation: TEST_BOOT_INCARNATION,
          nodeId: 'test-node',
          nodeAddress: 'localhost:8080',
          messageRouter: mockMessageRouter,
          cdcIntegrationService: mockCdcIntegrationService,
          systemTableCache: mockSystemTableCache,
          tablePolicyService: mockTablePolicyService,
        });

        createdServices.push(result);

        assert.strictEqual(
          result.leaseService.getState(),
          LEASE_STATE.INITIALIZED,
        );
        assert.strictEqual(result.leaseService.sweepTimer, null);
      });

    it('should use existing rebalanceCoordinator if provided',
      async () => {
        const existingCoordinator = {
          nodeId: 'test-node',
          initialize: () => {},
          bindReplicaPlacementOwnerFactory: () => {},
        };

        const result = await ControlPlaneSetup.create({
          bootIncarnation: TEST_BOOT_INCARNATION,
          nodeId: 'test-node',
          nodeAddress: 'localhost:8080',
          messageRouter: mockMessageRouter,
          cdcIntegrationService: mockCdcIntegrationService,
          systemTableCache: mockSystemTableCache,
          tablePolicyService: mockTablePolicyService,
          rebalanceCoordinator: existingCoordinator,
        });

        createdServices.push(result);

        assert.strictEqual(
          result.rebalanceCoordinator, existingCoordinator,
        );
        assert.ok(
          existingCoordinator.storageAccountingService,
        );
        assert.ok(
          existingCoordinator.storageAdmissionService,
        );
        assert.ok(
          existingCoordinator.controlPlaneReadinessService,
        );
      });

    it('should wire canonical readiness owners through coordinator and dispatch',
      async () => {
        const cdcGroupPropagationService = {
          getPublicationModeDiagnostics: () => ({
            currentMode: 'grouped',
            reasonCode: null,
            enteredAt: '2026-03-06T00:00:00.000Z',
            recentTransitions: [],
          }),
        };

        const result = await ControlPlaneSetup.create({
          bootIncarnation: TEST_BOOT_INCARNATION,
          nodeId: 'test-node',
          nodeAddress: 'localhost:8080',
          messageRouter: mockMessageRouter,
          cdcIntegrationService: mockCdcIntegrationService,
          cdcGroupPropagationService,
          systemTableCache: mockSystemTableCache,
          tablePolicyService: mockTablePolicyService,
        });

        createdServices.push(result);

        assert.ok(
          result.rebalanceCoordinator.storageAccountingService,
        );
        assert.strictEqual(
          result.rebalanceCoordinator.cdcGroupPropagationService,
          cdcGroupPropagationService,
        );
        assert.strictEqual(
          result.dispatchService.controlPlaneReadinessService,
          result.rebalanceCoordinator.controlPlaneReadinessService,
        );
        assert.strictEqual(
          result.rebalanceCoordinator.storageAdmissionService
            .controlPlaneReadinessService,
          result.rebalanceCoordinator.controlPlaneReadinessService,
        );
        assert.strictEqual(
          result.rebalanceCoordinator.controlPlaneReadinessService
            .cdcGroupPropagationService,
          cdcGroupPropagationService,
        );
        assert.strictEqual(
          result.rebalanceCoordinator.transactionCoordinator,
          mockCdcIntegrationService.sqlQueryEngine.transactionCoordinator,
        );
      });

    it('should pass the local cluster-incarnation fence into readiness planning',
      async () => {
        const result = await ControlPlaneSetup.create({
          bootIncarnation: TEST_BOOT_INCARNATION,
          nodeId: 'test-node',
          nodeAddress: 'localhost:8080',
          messageRouter: mockMessageRouter,
          cdcIntegrationService: mockCdcIntegrationService,
          systemTableCache: mockSystemTableCache,
          tablePolicyService: mockTablePolicyService,
          getLocalClusterIncarnationFence: () =>
            TEST_CLUSTER_INCARNATION_FENCE_BLOCKED,
        });

        createdServices.push(result);

        const planningSnapshot =
          result.rebalanceCoordinator.controlPlaneReadinessService
            .buildMembershipPublicationPlanningSnapshot({
              nodeId: 'test-node',
              membershipPublication: {
                publicationEpoch: 12,
                status: 'PUBLISHED',
                publishedActiveNodeIds: ['test-node'],
                requiredAckNodeIds: ['test-node'],
                acknowledgedNodeIds: ['test-node'],
              },
            });

        assert.strictEqual(
          planningSnapshot.admissionState,
          'blocked',
        );
        assert.deepStrictEqual(
          planningSnapshot.admissionReasonCodes,
          ['cluster_incarnation_identity_mismatch'],
        );
        assert.deepStrictEqual(
          planningSnapshot.clusterIncarnationFence,
          TEST_CLUSTER_INCARNATION_FENCE_BLOCKED,
        );
      });

    it('should enable canonical heartbeat visibility verification when ' +
      'using the control-plane reporter path',
    async () => {
      const result = await ControlPlaneSetup.create({
        bootIncarnation: TEST_BOOT_INCARNATION,
        nodeId: 'test-node',
        nodeAddress: 'localhost:8080',
        messageRouter: mockMessageRouter,
        cdcIntegrationService: mockCdcIntegrationService,
        systemTableCache: mockSystemTableCache,
        tablePolicyService: mockTablePolicyService,
      });

      createdServices.push(result);

      assert.strictEqual(
        result.heartbeatService.verifyReporterVisibilityOnSuccess,
        true,
      );
    });

    it('should attach message group services when provided',
      async () => {
        const createMockMgService = (serviceId) => ({
          id: serviceId,
          on: () => {},
          off: () => {},
        });

        const mockMg1 = createMockMgService('mg-1');
        const mockMg2 = createMockMgService('mg-2');
        mockMessageGroupServices.set('mg-1', mockMg1);
        mockMessageGroupServices.set('mg-2', mockMg2);

        const result = await ControlPlaneSetup.create({
          bootIncarnation: TEST_BOOT_INCARNATION,
          nodeId: 'test-node',
          nodeAddress: 'localhost:8080',
          messageRouter: mockMessageRouter,
          cdcIntegrationService: mockCdcIntegrationService,
          systemTableCache: mockSystemTableCache,
          tablePolicyService: mockTablePolicyService,
          messageGroupServices: mockMessageGroupServices,
        });

        createdServices.push(result);

        assert.strictEqual(
          result.dispatchService.messageGroupServices.size, 2,
        );
      });

    it('should work with empty message group services map',
      async () => {
        const result = await ControlPlaneSetup.create({
          bootIncarnation: TEST_BOOT_INCARNATION,
          nodeId: 'test-node',
          nodeAddress: 'localhost:8080',
          messageRouter: mockMessageRouter,
          cdcIntegrationService: mockCdcIntegrationService,
          systemTableCache: mockSystemTableCache,
          tablePolicyService: mockTablePolicyService,
          messageGroupServices: new Map(),
        });

        createdServices.push(result);

        assert.ok(result.heartbeatService);
        assert.ok(result.rebalanceCoordinator);
      });

    it('should work without message group services parameter',
      async () => {
        const result = await ControlPlaneSetup.create({
          bootIncarnation: TEST_BOOT_INCARNATION,
          nodeId: 'test-node',
          nodeAddress: 'localhost:8080',
          messageRouter: mockMessageRouter,
          cdcIntegrationService: mockCdcIntegrationService,
          systemTableCache: mockSystemTableCache,
          tablePolicyService: mockTablePolicyService,
        });

        createdServices.push(result);

        assert.ok(result.heartbeatService);
        assert.ok(result.rebalanceCoordinator);
      });
  });

  describe('registerNode()', () => {
    it('should do nothing when heartbeatService is not provided',
      async () => {
        await ControlPlaneSetup.registerNode({
          nodeAddress: 'localhost:8080',
        });
      });

    it('should do nothing when heartbeatService is null',
      async () => {
        await ControlPlaneSetup.registerNode({
          heartbeatService: null,
          nodeAddress: 'localhost:8080',
        });
      });
  });
});
