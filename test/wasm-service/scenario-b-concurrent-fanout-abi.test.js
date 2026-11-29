/**
 * Compiled `service-cell-v2` ABI witness for bounded concurrent child fan-out
 * (`c.env.lagrange.fanOut`) over `lagrange:cell/context#call-binding` and
 * `createRequestCellCallBridge`.
 *
 * Proves:
 *   1. A real compiled `service-cell-v2` WASM guest invokes
 *      `c.env.lagrange.fanOut` across the synchronous WIT `call-binding`
 *      import, and `RequestCellCallBridge` dispatches all 3 branches
 *      concurrently on the parent thread with barrier synchronization.
 *   2. The guest receives both the ordered array of parsed branch outputs and
 *      the fan-out execution trace (`maxConcurrentInFlight === 3`,
 *      `overlappingExecutionProven === true`, child call IDs, slot indices).
 *   3. Undeclared branch targets (`target_not_allowed`), concurrency-bound
 *      violations (`unsupported_concurrency`), and branch failures
 *      (`target_failed` with sibling cancellation teardown) surface as typed
 *      client errors inside the compiled WASM guest.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import t, {test} from '../../src/test-helpers/tap.js';
import {
  HOST_CALL_ERROR_CODE,
} from '../../src/runtime/cell-host-call-protocol.js';
import {
  WasiComponentCellRuntime,
} from '../../src/runtime/wasi-component-cell-runtime.js';
import {
  CALL_CELL_ROUTE_ERROR_CODE,
  createCallRoutingFailure,
} from '../../src/service/call-cell-routing-contract.js';
import {
  createRequestCellCallBridge,
} from '../../src/service/request-cell-call-bridge.js';
import {
  buildServiceComponent,
} from '../../src/service/service-component-build.js';
import {
  emitServiceEntry,
} from '../../src/service/service-entry-generator.js';

const TOOLCHAIN_TIMEOUT_MS = 180000;
t.setTimeout(TOOLCHAIN_TIMEOUT_MS);

const SERVICE_ID = 'fanout-abi-test-service';
const SECURITY_CONTEXT = Object.freeze({
  principal: 'principal-abi',
  roles: Object.freeze(['application']),
  tenantId: 'tenant-abi',
});

const RUNTIME_BUDGETS = Object.freeze({
  context_bytes: 65536,
  cpu_time_ms: 5000,
  input_bytes: 262144,
  memory_bytes: 128 * 1024 * 1024,
  output_bytes: 262144,
  wall_time_ms: 30000,
});

const FANOUT_ABI_SERVICE_SOURCE = `
import {Hono} from 'hono';
import {defineService} from 'lagrange-server/authoring';

const app = new Hono();

app.post('/fanout/three-way', async (c) => {
  const body = await c.req.json();
  const outcome = await c.env.lagrange.fanOut([
    {
      target: 'merchant-risk--call--evaluate-merchant',
      arguments: {merchantId: body.merchantId},
      branchId: 'merchant',
    },
    {
      target: 'device-risk--call--evaluate-device',
      arguments: {deviceId: body.deviceId},
      branchId: 'device',
    },
    {
      target: 'related-account-risk--call--evaluate-related-account',
      arguments: {relatedAccountId: body.relatedAccountId},
      branchId: 'related-account',
    },
  ], {withTrace: true});
  return c.json({
    results: outcome.results,
    maxConcurrentInFlight: outcome.trace?.maxConcurrentInFlight,
    overlappingExecutionProven: outcome.trace?.overlappingExecutionProven,
  });
});

app.post('/fanout/error-probe', async (c) => {
  const body = await c.req.json();
  try {
    await c.env.lagrange.fanOut(body.branches, {
      maxConcurrency: body.maxConcurrency,
    });
    return c.json({unexpected: true}, 200);
  } catch (error) {
    return c.json({
      code: error.code,
      retryable: error.retryable,
    }, 409);
  }
});

export default defineService({
  name: 'fanout-abi-probe',
  version: '1.0.0',
  mount: '/fanout',
  dependencies: [
    'merchant-risk--call--evaluate-merchant',
    'device-risk--call--evaluate-device',
    'related-account-risk--call--evaluate-related-account',
  ],
  operations: {},
  fetch: (request, env) => app.fetch(request, env),
});
`;

async function invokeGuestFetch(runtime, callBridge, invocationId, pathUrl, body) {
  const invocation = {
    deadlineMs: Date.now() + 15000,
    invocationId,
    invocationServiceId: SERVICE_ID,
    securityContext: SECURITY_CONTEXT,
  };
  const envelopeJson = JSON.stringify({
    body: JSON.stringify(body),
    deadlineMs: invocation.deadlineMs,
    headers: [['content-type', 'application/json']],
    method: 'POST',
    path: pathUrl,
    principal: SECURITY_CONTEXT.principal,
    roles: SECURITY_CONTEXT.roles,
    tenantId: SECURITY_CONTEXT.tenantId,
    url: `http://localhost${pathUrl}`,
  });
  try {
    const rawOut = await runtime.invoke(
      SERVICE_ID,
      ['fetch', envelopeJson],
      async () => [],
      async () => {},
      () => {},
      {
        bindingCallDelegate: ({argumentsJson, name}) =>
          callBridge.invoke({argumentsJson, invocation, name}),
        deadlineMs: invocation.deadlineMs,
      },
    );
    const parsed = JSON.parse(rawOut);
    return {
      body: JSON.parse(parsed.body),
      status: parsed.status,
    };
  } finally {
    callBridge.completeInvocation(invocationId);
  }
}

test('compiled service-cell-v2 guest executes 3-way concurrent fan-out and ' +
  'propagates typed policy, concurrency-bound, and teardown errors across ABI',
{timeout: TOOLCHAIN_TIMEOUT_MS}, async (t) => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'lagrange-fanout-abi-'),
  );
  const runtime = new WasiComponentCellRuntime();
  t.teardown(async () => {
    await runtime.shutdown();
    await fs.rm(tmpDir, {force: true, recursive: true});
  });

  const servicePath = path.join(tmpDir, 'lagrange.service.js');
  const entryPath = path.join(tmpDir, 'generated-entry.js');
  const componentPath = path.join(tmpDir, 'fanout.component.wasm');
  await fs.writeFile(servicePath, FANOUT_ABI_SERVICE_SOURCE, 'utf8');
  await emitServiceEntry({
    moduleSpecifier: './lagrange.service.js',
    outputPath: entryPath,
    world: 'service-cell-v2',
  });
  const built = await buildServiceComponent({
    entryPath,
    outputPath: componentPath,
    worldName: 'service-cell-v2',
  });

  await runtime.start({
    budgets: RUNTIME_BUDGETS,
    bytes: built.component,
    capabilities: [],
    exportName: 'handle-request',
    serviceId: SERVICE_ID,
    world: 'request-cell',
  });

  let entered = 0;
  let releaseAll;
  const barrier = new Promise((resolve) => {
    releaseAll = resolve;
  });
  let shouldFailDevice = false;
  const siblingSignals = [];

  const callBridge = createRequestCellCallBridge({
    callCellInvoker: {
      async invoke(callRequest) {
        if (shouldFailDevice) {
          siblingSignals.push({
            name: callRequest.name,
            signal: callRequest.signal,
          });
          if (callRequest.name === 'device-risk--call--evaluate-device') {
            await Promise.resolve();
            throw createCallRoutingFailure(
              CALL_CELL_ROUTE_ERROR_CODE.COMPONENT_FAILED,
              'device reducer internal failure',
            );
          }
          return new Promise(() => {});
        }
        entered += 1;
        if (entered === 3) {
          releaseAll();
        }
        await barrier;
        return JSON.stringify({
          args: JSON.parse(callRequest.argumentsJson),
          childCallId: callRequest.invocationId,
          slotIndex: callRequest.childCallMetadata?.slotIndex,
          target: callRequest.name,
        });
      },
    },
    maxFanOutConcurrency: 3,
    runtimeAccessPolicyOwner: {
      async getOutboundCallPolicy() {
        return Object.freeze({
          calls: Object.freeze([
            'merchant-risk--call--evaluate-merchant',
            'device-risk--call--evaluate-device',
            'related-account-risk--call--evaluate-related-account',
          ]),
          status: 'resolved',
        });
      },
    },
  });

  // 1. 3-way concurrent fan-out with barrier synchronization
  const okRes = await invokeGuestFetch(
    runtime,
    callBridge,
    'abi-fanout-req-1',
    '/fanout/three-way',
    {deviceId: 'dev-9', merchantId: 'mer-9', relatedAccountId: 'rel-9'},
  );
  t.equal(okRes.status, 200);
  t.equal(okRes.body.maxConcurrentInFlight, 3);
  t.equal(okRes.body.overlappingExecutionProven, true);
  t.equal(okRes.body.results.length, 3);
  t.same(
    okRes.body.results.map((r) => r.childCallId),
    [
      'abi-fanout-req-1#call-1',
      'abi-fanout-req-1#call-2',
      'abi-fanout-req-1#call-3',
    ],
  );
  t.same(
    okRes.body.results.map((r) => r.slotIndex),
    [0, 1, 2],
  );

  // 2. Undeclared target in fan-out refused with target_not_allowed
  const undeclaredRes = await invokeGuestFetch(
    runtime,
    callBridge,
    'abi-fanout-req-2',
    '/fanout/error-probe',
    {
      branches: [
        {arguments: {}, target: 'merchant-risk--call--evaluate-merchant'},
        {arguments: {}, target: 'undeclared-service--call--op'},
      ],
    },
  );
  t.equal(undeclaredRes.status, 409);
  t.equal(undeclaredRes.body.code, HOST_CALL_ERROR_CODE.TARGET_NOT_ALLOWED);

  // 3. Concurrency bound exceeded (> 3 branches) refused with unsupported_concurrency
  const boundRes = await invokeGuestFetch(
    runtime,
    callBridge,
    'abi-fanout-req-3',
    '/fanout/error-probe',
    {
      branches: [
        {arguments: {}, target: 'merchant-risk--call--evaluate-merchant'},
        {arguments: {}, target: 'device-risk--call--evaluate-device'},
        {
          arguments: {},
          target: 'related-account-risk--call--evaluate-related-account',
        },
        {arguments: {}, target: 'merchant-risk--call--evaluate-merchant'},
      ],
    },
  );
  t.equal(boundRes.status, 409);
  t.equal(boundRes.body.code, HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY);

  // 4. Branch failure deterministically cancels in-flight siblings and returns target_failed
  shouldFailDevice = true;
  const failRes = await invokeGuestFetch(
    runtime,
    callBridge,
    'abi-fanout-req-4',
    '/fanout/error-probe',
    {
      branches: [
        {arguments: {}, target: 'merchant-risk--call--evaluate-merchant'},
        {arguments: {}, target: 'device-risk--call--evaluate-device'},
        {
          arguments: {},
          target: 'related-account-risk--call--evaluate-related-account',
        },
      ],
    },
  );
  t.equal(failRes.status, 409);
  t.equal(failRes.body.code, HOST_CALL_ERROR_CODE.TARGET_FAILED);
  t.equal(siblingSignals.length, 3);
  t.equal(siblingSignals[0].signal?.aborted, true);
  t.equal(siblingSignals[2].signal?.aborted, true);
});
