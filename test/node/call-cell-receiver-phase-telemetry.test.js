/**
 * Receiver phase telemetry through the real Call Cell receiver
 * (quest scenario-b-warm-path-phase-telemetry). The runtime lifecycle is the
 * substituted port: it advances the shared telemetry clock by a known amount
 * per call and reports worker CPU the way WasiComponentCellRuntime does (see
 * test/runtime/call-cell-worker.test.js for that producer).
 * Every assertion is exact because the telemetry clock is virtual.
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {handleCallCellInvocation} from
  '../../src/node/runtime-service-call-cell-handler.js';
import {createCallCellTelemetryStore} from '../../src/diagnostics/call-cell-telemetry.js';
import {configureSharedSyncSectionClock} from '../../src/diagnostics/event-loop-gap-watchdog.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {
  CALL_CELL_ROUTE_MESSAGE_TYPE,
  CALL_CELL_ROUTE_OPERATION,
} from '../../src/service/call-cell-routing-contract.js';

const NODE_ID = 'receiver-node';
const REPLICA_ID = 'phase-call-r1';
const SERVICE_ID = 'phase-call';
const TENANT_ID = 'tenant-phase';
const HEALTH_MS = 3;
const INVOKE_MS = 11;
const WORKER_CPU_US = 2500;

function dispatchEnvelope({exportName, id}) {
  const invocation = {deadlineMs: Date.now() + 30_000, id, intentDigest: `${id}-digest`};
  if (exportName !== undefined) invocation.exportName = exportName;
  return {
    metadata: {roles: ['service-caller']},
    operation: CALL_CELL_ROUTE_OPERATION,
    payload: {
      ...(exportName === 'reduce' ? {partials: [['k1', 1]]} : {batch: []}),
      call: {arguments: JSON.stringify({topN: 2}), name: 'phase-top'},
      invocation,
      operation: CALL_CELL_ROUTE_OPERATION,
      route: {
        bindingVersionId: 'bv-phase', name: 'phase-top', nodeId: NODE_ID,
        replicaId: REPLICA_ID, serviceId: SERVICE_ID, tenantId: TENANT_ID,
      },
      type: CALL_CELL_ROUTE_MESSAGE_TYPE,
    },
    principal: 'principal-phase',
    tenantId: TENANT_ID,
  };
}

function receiver({clock, healthy = true, reportCpu = true, store}) {
  const invocations = [];
  const handler = {
    callBindingRouteResolver: {assertSelectedRoute: (_call, route) => route},
    localReplicas: new Map([[REPLICA_ID, {
      entityId: SERVICE_ID, replicaHandle: {serviceId: REPLICA_ID}, status: ReplicaStatus.ACTIVE,
    }]]),
    nodeId: NODE_ID,
    serviceRuntimeLifecycle: {
      async health() {
        clock.advance(HEALTH_MS);
        return {status: healthy ? 'healthy' : 'unhealthy'};
      },
      async invoke(_handle, invocation) {
        invocations.push(invocation);
        clock.advance(INVOKE_MS);
        if (reportCpu) invocation.onWorkerCpuDeltaUs?.(WORKER_CPU_US);
        return {partials: [], result: JSON.stringify({kept: []})};
      },
    },
    ...(store ? {cdcIntegrationService: {sqlQueryEngine: {callCellTelemetry: store}}} : {}),
  };
  return {handler, invocations};
}

function virtualClock() {
  let nowMs = 1000;
  configureSharedSyncSectionClock(() => nowMs);
  return {advance: (ms) => {
    nowMs += ms;
  }};
}

test('run and reduce phases, worker CPU and failures are attributed exactly', async () => {
  const clock = virtualClock();
  try {
    const store = createCallCellTelemetryStore();
    const run = receiver({clock, store});
    const runResponse = await handleCallCellInvocation(
      run.handler, dispatchEnvelope({id: 'phase-run-1'}));
    assert.equal(runResponse.processed, true);
    assert.equal(typeof run.invocations[0].onWorkerCpuDeltaUs, 'function');

    const reduce = receiver({clock, reportCpu: false, store});
    const reduceResponse = await handleCallCellInvocation(
      reduce.handler, dispatchEnvelope({exportName: 'reduce', id: 'phase-reduce-1'}));
    assert.equal(reduceResponse.processed, true);

    const unhealthy = receiver({clock, healthy: false, store});
    const refused = await handleCallCellInvocation(
      unhealthy.handler, dispatchEnvelope({id: 'phase-run-2'}));
    assert.equal(refused.processed, false);
    assert.equal(unhealthy.invocations.length, 0);

    const {receiverPhases} = store.snapshot({includeRaftDurability: false});
    const runPhases = receiverPhases.run;
    assert.equal(runPhases.total, 2);
    assert.equal(runPhases.succeeded, 1);
    assert.equal(runPhases.failed, 1);
    assert.equal(runPhases.histograms.healthMs.count, 2);
    assert.equal(runPhases.histograms.healthMs.sumMs, 2 * HEALTH_MS);
    assert.equal(runPhases.histograms.admissionMs.count, 1,
      'a refused dispatch is never admitted');
    assert.equal(runPhases.histograms.admissionMs.sumMs, HEALTH_MS);
    assert.equal(runPhases.histograms.inputReadMs.sumMs, 0, 'the batch rode the message');
    assert.equal(runPhases.histograms.invokeMs.count, 1);
    assert.equal(runPhases.histograms.invokeMs.sumMs, INVOKE_MS);
    assert.equal(runPhases.histograms.totalMs.sumMs, HEALTH_MS + INVOKE_MS + HEALTH_MS);
    assert.equal(runPhases.histograms.workerCpuMs.count, 1);
    assert.equal(runPhases.histograms.workerCpuMs.sumMs, WORKER_CPU_US / 1000);

    const reducePhases = receiverPhases.reduce;
    assert.equal(reducePhases.total, 1);
    assert.equal(reducePhases.succeeded, 1);
    assert.equal(reducePhases.histograms.invokeMs.sumMs, INVOKE_MS);
    assert.equal(reducePhases.histograms.workerCpuMs.count, 0,
      'no CPU report stays an absence, never a zero sample');
  } finally {
    configureSharedSyncSectionClock(null);
  }
});

test('without a composed store the receiver answers identically and passes no CPU sink',
  async () => {
    const clock = virtualClock();
    try {
      const store = createCallCellTelemetryStore();
      const measured = receiver({clock, store});
      const bare = receiver({clock});
      const envelope = dispatchEnvelope({id: 'phase-same-1'});
      const measuredResponse = await handleCallCellInvocation(measured.handler, envelope);
      const bareResponse = await handleCallCellInvocation(bare.handler, envelope);
      assert.deepEqual(measuredResponse, bareResponse);
      assert.equal('onWorkerCpuDeltaUs' in bare.invocations[0], false);
      const {onWorkerCpuDeltaUs: _sink, ...measuredRest} = measured.invocations[0];
      const {assertCurrentTarget: _a, ...measuredFields} = measuredRest;
      const {assertCurrentTarget: _b, ...bareFields} = bare.invocations[0];
      assert.deepEqual(measuredFields, bareFields,
        'the dispatched invocation differs only by the telemetry sink');
    } finally {
      configureSharedSyncSectionClock(null);
    }
  });
