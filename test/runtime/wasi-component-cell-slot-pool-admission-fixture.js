/**
 * Shared harness for the cell-slot-pool-overload-admission witnesses.
 *
 * Composes the production invocation seam for one deployment on one node:
 * RuntimeServiceHandler (request or call handler) -> ServiceRuntimeLifecycle
 * (durable fence for request Cells) -> WasmComponentDriver ->
 * WasiComponentCellRuntime slot pool -> real worker threads running the
 * drain-witness worker, which makes exactly one blocking host call per
 * invocation. The host call reaches a per-invocation bridge gate, so a test
 * can hold an invocation "parent-held" (busy and waiting on a host call)
 * exactly as a slow nested child call would.
 *
 * Instrumentation (no production behaviour change):
 * - worker accounting wraps runtime.spawnPoolSlotWorker to see every slot
 *   worker and its exit, so a worker no pool owns any more is observable;
 * - a startup gate wraps runtime.waitForReady to keep a freshly spawned slot
 *   "starting" for as long as a test needs (a slow cold start);
 * - a sampler records the highest slots+startingSlots per pool.
 */

import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

import {SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {UNIFIED_SERVICE_TYPE} from '../../src/constants/index.js';
import {RuntimeServiceHandler} from
  '../../src/node/runtime-service-handler.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {RuntimeDriverRegistry} from
  '../../src/runtime/runtime-driver-registry.js';
import {ServiceRuntimeLifecycle} from
  '../../src/runtime/service-runtime-lifecycle.js';
import {WasiComponentCellRuntime} from
  '../../src/runtime/wasi-component-cell-runtime.js';
import {WasmComponentDriver} from
  '../../src/runtime/wasm-component-driver.js';
import {
  CALL_CELL_ROUTE_MESSAGE_TYPE,
  CALL_CELL_ROUTE_OPERATION,
} from '../../src/service/call-cell-routing-contract.js';
import {REQUEST_CELL_ROUTE_MESSAGE_TYPE} from
  '../../src/service/request-cell-routing-contract.js';
import {heldPromise} from '../helpers/promise-settlement.js';
import {
  MemoryInvocationJournal,
  MutableSystemTableCache,
  createActualRow,
} from '../service/minimal-deployment-request-cell-routing-fixture.js';

const HOST_CALL_WORKER_PATH = fileURLToPath(
  new URL('./helpers/drain-witness-cell-worker.js', import.meta.url),
);
const NODE_ID = 'slot-admission-node';
const TENANT_ID = 'tenant-a';
const SECURITY_CONTEXT = Object.freeze({
  principal: 'app-user',
  roles: Object.freeze(['application']),
  tenantId: TENANT_ID,
});
const CELL_KIND = Object.freeze({CALL: 'call', REQUEST: 'request'});
// Long enough that parent-held slots outlive the test steps; the pool
// topology (slots, reserve, queue) is unchanged by these budgets.
const ADMISSION_BUDGETS = Object.freeze({cpu_time_ms: 5_000, wall_time_ms: 30_000});
const INVOCATION_DEADLINE_MS = 25_000;
const WAIT_TIMEOUT_MS = 8_000;
const POLL_INTERVAL_MS = 10;
const PENDING_PROBE_MS = 200;
const WORKER_EXIT_GRACE_MS = 2_000;
const STILL_PENDING = Symbol('still_pending');
const DEFAULT_CALL_CELL_OPTIONS = Object.freeze({emitBudget: 2, nestedCallBudget: 2});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, description, timeoutMs = WAIT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(POLL_INTERVAL_MS);
  }
  assert.fail(`Timed out waiting for: ${description}`);
}

// Real elapsed time is the point here: the refusal under test is decided on
// another thread's schedule (worker readiness, host-call messages), so a
// microtask-turn probe cannot tell "queued" from "not yet refused".
async function settledWithin(promise, ms) {
  return Promise.race([promise, sleep(ms).then(() => STILL_PENDING)]);
}

function sha256Hex(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function outcomeOf(response) {
  if (response === STILL_PENDING) return 'still-pending';
  if (response?.processed === true) return 'committed';
  const outcome = response?.invocationOutcome || {};
  return {
    classification: outcome.classification,
    code: outcome.code,
    invoked: outcome.invoked,
  };
}

function countParentHeld(pool) {
  return pool ?
    pool.slots.filter((slot) => slot.busy && slot.waitingOnHostCall).length :
    0;
}

function instrumentCellRuntime(cellRuntime) {
  const spawnedSlots = [];
  const exitedSlots = new Set();
  let startupGate = null;
  const realSpawn = cellRuntime.spawnPoolSlotWorker.bind(cellRuntime);
  cellRuntime.spawnPoolSlotWorker = (targetPool) => {
    const slot = realSpawn(targetPool);
    spawnedSlots.push(slot);
    slot.worker.once('exit', () => exitedSlots.add(slot));
    return slot;
  };
  const realWaitForReady = cellRuntime.waitForReady.bind(cellRuntime);
  cellRuntime.waitForReady = (slot) => realWaitForReady(slot).then(async (value) => {
    if (startupGate) await startupGate.promise;
    return value;
  });
  const unownedLiveWorkers = () => {
    const owned = new Set();
    for (const current of cellRuntime.cells.values()) {
      for (const slot of current.slots || []) owned.add(slot);
      for (const slot of current.startingSlots || []) owned.add(slot);
    }
    return spawnedSlots.filter((slot) => !exitedSlots.has(slot) && !owned.has(slot)).length;
  };
  return {
    closeStartupGate() {
      startupGate = heldPromise();
    },
    openStartupGate() {
      const gate = startupGate;
      startupGate = null;
      gate?.release();
    },
    // Live worker threads no pool owns (not in slots or startingSlots of any
    // pool): nothing will ever terminate them. Termination is asynchronous,
    // so unowned workers get WORKER_EXIT_GRACE_MS to exit first.
    async settledUnownedLiveWorkers() {
      const deadline = Date.now() + WORKER_EXIT_GRACE_MS;
      while (unownedLiveWorkers() > 0 && Date.now() < deadline) {
        await sleep(POLL_INTERVAL_MS);
      }
      return unownedLiveWorkers();
    },
    // Reap workers the pool lost track of, so a leak fails an assertion
    // instead of keeping the test process alive.
    async reap() {
      startupGate?.release();
      await cellRuntime.shutdown().catch(() => {});
      await Promise.all(spawnedSlots
        .filter((slot) => !exitedSlots.has(slot))
        .map((slot) => slot.worker.terminate().catch(() => {})));
    },
  };
}

function createBridgeGate() {
  const guestEntries = [];
  const holds = new Map();
  const entered = new Map();
  const enteredFor = (id) => {
    if (!entered.has(id)) entered.set(id, heldPromise());
    return entered.get(id);
  };
  return {
    guestEntries,
    // The guest has entered once its host call reaches the bridge.
    async bridge(call) {
      const id = call.invocation?.invocationId;
      guestEntries.push(id);
      enteredFor(id).release();
      const hold = holds.get(id);
      if (hold) await hold.promise;
      return JSON.stringify({child: id});
    },
    entered: (id) => enteredFor(id).promise,
    hold(id) {
      holds.set(id, heldPromise());
    },
    release(id) {
      holds.get(id)?.release();
    },
    releaseAll() {
      for (const hold of holds.values()) hold.release();
    },
  };
}

function buildRequestEnvelope(route, invocationId, deadlineMs, signal = null) {
  const body = {invocationId};
  return {
    metadata: {roles: ['application']},
    payload: {
      invocation: {
        deadlineMs,
        id: invocationId,
        intentDigest: sha256Hex(JSON.stringify(body)),
        kind: 'request',
        ...(signal ? {signal} : {}),
      },
      request: {
        body: JSON.stringify(body),
        headers: {'content-type': 'application/json'},
        method: 'POST',
        path: '/cell',
        query: {},
      },
      route,
    },
    principal: SECURITY_CONTEXT.principal,
    tenantId: TENANT_ID,
    type: REQUEST_CELL_ROUTE_MESSAGE_TYPE,
  };
}

function buildCallEnvelope(
  route, invocationId, deadlineMs, bindingName, callCell, signal = null,
) {
  return {
    metadata: {roles: ['application']},
    operation: CALL_CELL_ROUTE_OPERATION,
    payload: {
      batch: [],
      call: {arguments: JSON.stringify({invocationId}), name: bindingName},
      invocation: {
        callCell: {...DEFAULT_CALL_CELL_OPTIONS, ...callCell},
        deadlineMs,
        exportName: 'run',
        id: invocationId,
        intentDigest: sha256Hex(invocationId),
        ...(signal ? {signal} : {}),
      },
      route,
      type: CALL_CELL_ROUTE_MESSAGE_TYPE,
    },
    principal: SECURITY_CONTEXT.principal,
    tenantId: TENANT_ID,
  };
}

async function startLocalReplica(ctx, entityId, suffix) {
  const {definition} = ctx.rows;
  const replicaId = `${entityId}-${suffix}`;
  const handle = {
    ...definition,
    entityId,
    nodeId: NODE_ID,
    replicaId,
    serviceId: replicaId,
    serviceType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
    tenantId: TENANT_ID,
  };
  await ctx.lifecycle.prepare(handle, {nodeId: NODE_ID});
  await ctx.lifecycle.start(handle);
  ctx.systemTableCache.set(
    SYSTEM_TABLE_NAME.SERVICES,
    replicaId,
    createActualRow(definition, replicaId, NODE_ID),
  );
  ctx.handler.localReplicas.set(replicaId, {
    entityId,
    replicaHandle: handle,
    replicaId,
    status: ReplicaStatus.ACTIVE,
  });
  return handle;
}

/**
 * @param {object} options
 * @param {object} options.rows - deployment rows ({artifact, bindingRow, definition}).
 * @param {string} [options.cellKind] - CELL_KIND.REQUEST or CELL_KIND.CALL.
 * @param {string} [options.callBindingName] - binding name for call envelopes.
 * @param {object} [options.poolOptions] - WasiComponentCellRuntime options.
 * @param {string[]} [options.replicaSuffixes] - local replicas to start.
 * @return {Promise<object>} harness.
 */
async function createSlotPoolAdmissionHarness({
  callBindingName = null,
  cellKind = CELL_KIND.REQUEST,
  poolOptions = {},
  replicaSuffixes = ['r1'],
  rows,
}) {
  const entityId = rows.definition.service_id;
  const journal = new MemoryInvocationJournal();
  const projectedStatuses = [];
  const gate = createBridgeGate();
  let maxObservedSlots = 0;

  const cellRuntime = new WasiComponentCellRuntime({
    workerPath: HOST_CALL_WORKER_PATH,
    ...poolOptions,
  });
  const instrumentation = instrumentCellRuntime(cellRuntime);
  const driver = new WasmComponentDriver({
    artifactLoader: async () => rows.artifact,
    componentRuntime: cellRuntime,
  });
  driver.setRequestCallBridge((call) => gate.bridge(call));
  const registry = new RuntimeDriverRegistry();
  registry.register(driver);
  registry.freeze();
  const lifecycle = new ServiceRuntimeLifecycle(registry);
  lifecycle.setStateProjectionWriter(async (serviceId, stateRow) => {
    projectedStatuses.push(`${serviceId}:${stateRow.status}`);
  });
  lifecycle.setQueryExecutorFactory(() => ({
    executeInternal: (sql, params) => journal.execute(sql, params),
    executeRequest: async () => ({rows: [], success: true}),
    getRuntimeAccessPolicy: async () => ({policy: {tables: []}, status: 'resolved'}),
  }));
  const systemTableCache = new MutableSystemTableCache(rows);
  const handler = new RuntimeServiceHandler({
    cdcIntegrationService: {},
    nodeId: NODE_ID,
    serviceRuntimeLifecycle: lifecycle,
    systemTableCache,
  });
  const ctx = {handler, lifecycle, rows, systemTableCache};
  const handles = new Map();
  for (const suffix of replicaSuffixes) {
    handles.set(suffix, await startLocalReplica(ctx, entityId, suffix));
  }

  const replicaIdOf = (suffix) => handles.get(suffix).replicaId;
  const pool = (suffix) => cellRuntime.cells.get(replicaIdOf(suffix));
  const sampler = setInterval(() => {
    for (const suffix of handles.keys()) {
      const current = pool(suffix);
      if (current?.slots) {
        maxObservedSlots = Math.max(
          maxObservedSlots,
          current.slots.length + current.startingSlots.size,
        );
      }
    }
  }, POLL_INTERVAL_MS);

  function invoke(suffix, invocationId, {callCell = {}, deadlineMs, signal = null} = {}) {
    const deadline = deadlineMs ?? Date.now() + INVOCATION_DEADLINE_MS;
    if (cellKind === CELL_KIND.CALL) {
      const route = handler.callBindingRouteResolver.resolve({
        expectedNodeId: NODE_ID,
        expectedReplicaId: replicaIdOf(suffix),
        invocationId,
        name: callBindingName,
        securityContext: SECURITY_CONTEXT,
      });
      return handler.handleCallCellInvocation(buildCallEnvelope(
        route, invocationId, deadline, callBindingName, callCell, signal,
      ));
    }
    const route = handler.requestBindingRouteResolver.resolve({
      expectedNodeId: NODE_ID,
      expectedReplicaId: replicaIdOf(suffix),
      method: 'POST',
      path: '/cell',
      securityContext: SECURITY_CONTEXT,
    });
    return handler.handleRequestCellInvocation(
      buildRequestEnvelope(route, invocationId, deadline, signal),
    );
  }

  return {
    cellRuntime,
    closeStartupGate: instrumentation.closeStartupGate,
    driver,
    entered: gate.entered,
    guestEntries: gate.guestEntries,
    handler,
    handles,
    hold: gate.hold,
    invoke,
    journal,
    lifecycle,
    openStartupGate: instrumentation.openStartupGate,
    pool,
    projectedStatuses,
    release: gate.release,
    replicaIdOf,
    settledUnownedLiveWorkers: instrumentation.settledUnownedLiveWorkers,
    get maxObservedSlots() {
      return maxObservedSlots;
    },
    journalFor(invocationId) {
      const row = [...journal.rows.values()].find(
        (candidate) => candidate.idempotency_key === invocationId,
      );
      if (!row) return {state: 'absent'};
      const error = row.error ? JSON.parse(row.error) : {};
      return {safeToRetry: error.safeToRetry === true, state: row.state};
    },
    // Starts each holder only after the previous one is parent-held, so the
    // pool grows through the production scale-up path one slot at a time and
    // every holder occupies its own slot.
    async startHolders(suffix, ids, options = {}) {
      const started = [];
      for (const id of ids) {
        gate.hold(id);
        const before = countParentHeld(pool(suffix));
        started.push(invoke(suffix, id, options));
        await waitFor(
          () => countParentHeld(pool(suffix)) >= before + 1,
          `holder ${id} parent-held on ${suffix}`,
        );
      }
      return started;
    },
    async waitForParentHeld(suffix, count) {
      await waitFor(
        () => countParentHeld(pool(suffix)) >= count,
        `${count} parent-held slots on ${suffix}`,
      );
    },
    async close() {
      clearInterval(sampler);
      gate.releaseAll();
      await instrumentation.reap();
    },
  };
}

export {
  ADMISSION_BUDGETS,
  CELL_KIND,
  PENDING_PROBE_MS,
  SECURITY_CONTEXT,
  STILL_PENDING,
  TENANT_ID,
  countParentHeld,
  createSlotPoolAdmissionHarness,
  outcomeOf,
  settledWithin,
  sleep,
  waitFor,
};
