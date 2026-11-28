/**
 * Conformance of the replica handle fixture to production: the handle the
 * product's `createGenericReplica` passes to the lifecycle manager equals
 * `buildRuntimeServiceReplicaHandle` for the same definition and identity.
 */
import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {createGenericReplica} from
  '../../src/node/runtime-service-generic-replica.js';
import {buildRuntimeServiceReplicaHandle} from './runtime-service-replica-handle.js';

const NODE_ID = 'conformance-node-a';
const ENTITY_ID = 'conformance-service-a';
const REPLICA_ID = `${ENTITY_ID}-r1`;
const OPERATION_ID = 'conformance-operation-1';

const DEFINITION = Object.freeze({
  service_id: ENTITY_ID,
  tenantId: 'conformance-tenant',
  runtime_kind: 'wasm_component',
  runtime_ref: 'registry.example.test/acme/conformance:1.0.0',
  runtime_config: JSON.stringify({export_name: 'handle'}),
  binding_version_id: 'conformance-binding-version',
});

function capturingHandler() {
  const calls = [];
  const inProgressOperations = new Map();
  const handler = {
    nodeId: NODE_ID,
    stopped: false,
    inProgressOperations,
    localReplicas: new Map(),
    logger: {info() {}, error() {}},
    emitExecutorOutcome() {},
    resumeRestartPlans() {},
    serviceLifecycleManager: {
      async createReplica(handle, options) {
        calls.push({method: 'createReplica', handle, options});
      },
      async startReplica(handle, options) {
        calls.push({method: 'startReplica', handle, options});
      },
    },
  };
  return {calls, handler};
}

describe('runtime service replica handle fixture', () => {
  it('equals the handle the product passes to the lifecycle manager', async () => {
    const {calls, handler} = capturingHandler();
    const params = {
      operationId: OPERATION_ID, entityId: ENTITY_ID, replicaId: REPLICA_ID,
    };
    const entry = {operationId: OPERATION_ID, params};
    handler.inProgressOperations.set(OPERATION_ID, entry);

    await createGenericReplica(handler, params, entry, {definition: DEFINITION});

    const started = calls.find((call) => call.method === 'startReplica');
    assert.ok(started, 'the product starts the replica');
    assert.deepEqual(
      started.handle,
      buildRuntimeServiceReplicaHandle(DEFINITION, {
        entityId: ENTITY_ID, replicaId: REPLICA_ID, nodeId: NODE_ID,
      }),
    );
  });
});
