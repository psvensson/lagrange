import {Worker} from 'node:worker_threads';
import {
  resolveModuleDirectory, resolvePackagedRuntimeFile,
} from '../sea/runtime-file-resolution.js';
import {
  RequestCellTableReadBoundError, indexRequestCellTableReads,
  requestCellTableIndexEstimatedBytes, requestCellTableIndexRowBound,
} from './request-cell-table-read-index.js';
import {
  DEFAULT_REQUEST_HOST_CALL_BUDGET, HOST_CALL_MESSAGE,
  HOST_CALL_RESPONDER_STATUS, createHostCallDescriptor,
  createParentHostCallResponder,
} from './cell-host-call-protocol.js';
import {
  CELL_EMIT_BUFFER_META_SLOTS, DEFAULT_CELL_EMIT_BUFFER_BYTES as CELL_EMIT_BUFFER_BYTES,
  WasiComponentCellPressureTracker, assertInvocationSignalNotAborted,
  createInvocationSignalWatcher, isCallerSignalAbortError,
  normalizeCallInvokeOptions, prepareCallEmitPayload,
} from './wasi-component-cell-pressure-tracker.js';
import {
  abortUnreadyEntryOnStop, acquirePoolSlotSync, beginPoolDrain,
  buildPoolWitness, checkPoolHealth, clearSlotIdleTimer,
  handlePoolHostCallRequest, handlePoolSlotFault, handlePoolWorkerFailure,
  isCallModeHostCallAuthorized, releasePoolSlot,
  removePoolSlot, startCellSlotPool, terminatePoolEntry,
} from './wasi-component-cell-slot-pool.js';
import {
  startOrReuseLivePool,
} from './wasi-component-cell-slot-pool-admission.js';
import {
  abortActiveInvocation, clearActiveInvocationAbort, createTerminatedCellDrainError,
  executeRuntimeCellStop, resolveNonNegativeMs, runInvocationWithinWallBudget,
  scheduleRuntimeCellStop,
} from './wasi-component-cell-drain.js';
import {reportWaitBoundSpent} from '../logging/wait-bound-spent.js';
import {
  WASI_COMPONENT_CELL_ERROR_CODE, WASI_COMPONENT_CELL_ERROR_MESSAGE,
  WasiComponentCellError,
} from './wasi-component-cell-errors.js';
import {
  DERIVATION_OUTCOME, WasiComponentDerivationOwner,
} from './wasi-component-derivation.js';

const BYTE_ENCODING = 'utf8';
// Liveness bound over spawn, memory cap, glue import, core compile and
// instantiate: the transpile is derived beforehand by the derivation owner
// (measured 0.1 s alone, 1.9 s at 8-way contention on one core).
const STARTUP_TIMEOUT_MS = 10_000; // ends-on: the cell worker posts its ready message
const CELL_START_PHASE_SPAWN = 'spawn';
const HEALTH_TIMEOUT_MS = 1_000; // ends-on: the cell worker answers the health probe
const CPU_SAMPLE_INTERVAL_MS = 2;
const MICROSECONDS_PER_MILLISECOND = 1_000;
const CELL_STARTUP_WAIT = Object.freeze({
  wait: 'STARTUP_TIMEOUT_MS',
  awaited: 'component cell worker ready message',
});
const CELL_MESSAGE_WAIT = Object.freeze({
  wait: 'cell_worker_message_timeout',
  awaited: 'component cell worker reply to a posted message',
});
const CELL_WORKER_SOURCE_FILE = 'wasi-component-cell-worker.js';
const CELL_WORKER_BUNDLE_FILE = 'request-cell-worker.bundle.mjs';
const CELL_WORLD = Object.freeze({
  CALL: 'call-cell',
  REQUEST: 'request-cell',
});
const CELL_EMIT_LENGTH_INDEX = 0;
const CELL_EMIT_ERROR_INDEX = 1;
const CELL_EMIT_OVERFLOW_MARKER = '__call_cell_emit_overflow__';
const WALL_BUDGET_EXHAUSTED_ACTUAL_OFFSET_MS = 1;
const CELL_BUDGET_FIELD = Object.freeze({
  CONTEXT_BYTES: 'context_bytes',
  CPU_TIME_MS: 'cpu_time_ms',
  INPUT_BYTES: 'input_bytes',
  MEMORY_BYTES: 'memory_bytes',
  OUTPUT_BYTES: 'output_bytes',
  WALL_TIME_MS: 'wall_time_ms',
});
const CELL_WORKER_EVENT = Object.freeze({
  ERROR: 'error',
  EXIT: 'exit',
  MESSAGE: 'message',
});
const CELL_OPERATION_TYPE = Object.freeze({
  START: 'start',
  STOP: 'stop',
});
const CELL_RUNTIME_MODULE_DIR = resolveModuleDirectory(resolveModuleDirectory);

const CELL_MESSAGE = Object.freeze({
  INVOKE: 'invoke',
  INVOKE_RESULT: 'invoke_result',
  PING: 'ping',
  PHASE: 'phase',
  PONG: 'pong',
  READY: 'ready',
  START_FAILED: 'start_failed',
});

function handleCellReadyMessage(state, message) {
  if (state.readySettled) return;
  state.ready = true;
  state.lastKnownCpuUsage = message.cpuUsage ?? null;
  state.readyResolve?.();
}

function encodedBytes(value) {
  return Buffer.byteLength(
    JSON.stringify(
      value,
      (_key, entry) => typeof entry === 'bigint' ? String(entry) : entry,
    ),
    BYTE_ENCODING,
  );
}

function budgetFailure(field, actual, limit) {
  return new WasiComponentCellError(
    WASI_COMPONENT_CELL_ERROR_CODE.BUDGET_EXHAUSTED,
    `Binding ${field} budget exhausted (${actual} > ${limit})`,
  );
}

// Attach the per-invocation host-call channel (descriptor in the invoke
// payload + async responder on this thread) when an authorized binding
// call delegate is present. Call-mode Cells receive a channel only when
// callContext.onCallBounded === true and nestedCallBudget > 0.
function attachInvocationHostCall(state, payload, options) {
  if (typeof options.bindingCallDelegate !== 'function' ||
      (state.cell.world === CELL_WORLD.CALL &&
        !isCallModeHostCallAuthorized(options))) {
    return null;
  }
  const descriptor = createHostCallDescriptor();
  const maxCalls =
    Number.isSafeInteger(options.maxHostCalls) && options.maxHostCalls > 0 ?
      options.maxHostCalls :
      DEFAULT_REQUEST_HOST_CALL_BUDGET;
  payload.hostCall = {descriptor, maxCalls};
  return createParentHostCallResponder({
    delegate: options.bindingCallDelegate,
    descriptor,
  });
}

// Null-object retired responder: released channels keep a callable,
// inert responder so the state field always carries an explicit variant
// (never a raw null standing in for "no channel").
const HOST_CALL_RESPONDER_RETIRED = Object.freeze({
  async handleRequest() {
    return HOST_CALL_RESPONDER_STATUS.DROPPED_RETIRED;
  },
  retire() {},
});

function releaseInvocationHostCall(state) {
  state.hostCallResponder?.retire();
  state.hostCallResponder = HOST_CALL_RESPONDER_RETIRED;
}

function cellWorld(cell) {
  return cell.world === CELL_WORLD.CALL ? CELL_WORLD.CALL : CELL_WORLD.REQUEST;
}

function stoppedCellError() {
  return new WasiComponentCellError(
    WASI_COMPONENT_CELL_ERROR_CODE.COMPONENT_UNAVAILABLE,
    WASI_COMPONENT_CELL_ERROR_MESSAGE.STOPPED,
  );
}

function terminatedCellError(state) {
  return createTerminatedCellDrainError(state, stoppedCellError);
}

function assertCellNotTerminated(state) {
  if (state.terminated || state.drainTimedOut || state.drainInterrupted) {
    throw terminatedCellError(state);
  }
}

function resolveCellWorkerPath() {
  return resolvePackagedRuntimeFile({
    bundledFileName: CELL_WORKER_BUNDLE_FILE,
    moduleDir: CELL_RUNTIME_MODULE_DIR,
    sourceFileName: CELL_WORKER_SOURCE_FILE,
  });
}

class WasiComponentCellRuntime {
  constructor(options = {}) {
    this.cells = new Map();
    this.operations = new Map();
    this.serviceGenerations = new Map();
    this.nextGeneration = 1;
    this.nextMessageId = 1;
    this.poolOptions = options;
    this.configuredDrainTimeoutMs = resolveNonNegativeMs(options.drainTimeoutMs);
    this.workerPath = options.workerPath || resolveCellWorkerPath();
    this.pressureTracker = new WasiComponentCellPressureTracker(options);
    this.derivations = new WasiComponentDerivationOwner();
    this.maxAggregateEmitBufferBytes =
      this.pressureTracker.maxAggregateEmitBufferBytes;
  }

  get instanceCount() {
    return this.cells.size;
  }

  getRuntimePressureTelemetry() {
    return this.pressureTracker.getTelemetry(this.cells);
  }

  getDerivationTelemetry() {
    return this.derivations.telemetry();
  }

  // Driver prepare triggers the single-flight derivation; start awaits the
  // same outcome. Resolves to a named outcome and never rejects.
  prepareComponent(cell) {
    return this.derivations.acquire(cell.serviceId, {
      bytes: cell.bytes,
      world: cellWorld(cell),
    });
  }

  releaseComponent(serviceId) {
    this.derivations.release(serviceId);
  }

  advanceServiceGeneration(serviceId) {
    const generation = (this.serviceGenerations.get(serviceId) ?? 0) + 1;
    this.serviceGenerations.set(serviceId, generation);
    return generation;
  }

  isCurrentServiceGeneration(serviceId, generation) {
    return this.serviceGenerations.get(serviceId) === generation;
  }

  assertCurrentServiceGeneration(serviceId, generation) {
    if (!this.isCurrentServiceGeneration(serviceId, generation)) {
      throw stoppedCellError();
    }
  }

  start(cell) {
    const current = this.operations.get(cell.serviceId);
    if (current?.type === CELL_OPERATION_TYPE.START) return current.promise;
    const existing = this.cells.get(cell.serviceId);
    const reuse = !current && existing && !existing.stopped && !existing.draining ?
      existing : null;
    const startGeneration = reuse ?
      null : this.advanceServiceGeneration(cell.serviceId);
    return this.scheduleOperation(
      cell.serviceId, CELL_OPERATION_TYPE.START,
      () => this._start(cell, startGeneration, reuse),
    );
  }

  scheduleOperation(serviceId, type, execute, metadata = {}) {
    const current = this.operations.get(serviceId);
    if (current?.type === type) return current.promise;
    const prior = current ? current.promise.catch(() => {}) : Promise.resolve();
    const promise = prior
      .then(execute)
      .finally(() => {
        if (this.operations.get(serviceId)?.promise === promise) {
          this.operations.delete(serviceId);
        }
      });
    this.operations.set(serviceId, {...metadata, promise, type});
    return promise;
  }

  workerDataForCell(cell, derivedFiles) {
    return {
      capabilities: cell.capabilities,
      contextBytes: cell.budgets.context_bytes,
      derivedFiles,
      exportName: cell.exportName,
      memoryBytes: cell.budgets.memory_bytes,
      requestCellWorker: true,
      world: cellWorld(cell),
    };
  }

  spawnPoolSlotWorker(pool) {
    return this.spawnCellWorker(pool.cell, pool.derivedFiles, pool);
  }

  spawnCellWorker(cell, derivedFiles, pool = null) {
    const worker = new Worker(this.workerPath, {
      workerData: this.workerDataForCell(cell, derivedFiles),
    });
    const state = {
      activeDeadlineMs: null,
      startPhase: CELL_START_PHASE_SPAWN,
      busy: false,
      busySinceMs: null,
      cell,
      componentInvocationCount: 0,
      drainAborted: false,
      drainWaiters: [],
      draining: false,
      generation: `request-cell-generation-${this.nextGeneration}`,
      hostCallResponder: HOST_CALL_RESPONDER_RETIRED,
      idleTimer: null,
      pending: new Map(),
      pool,
      ready: false,
      readySettled: false,
      terminated: false,
      worker,
    };
    this.nextGeneration += 1;
    if (!pool) {
      this.cells.set(cell.serviceId, state);
    }
    worker.on(CELL_WORKER_EVENT.MESSAGE, (msg) => this.onMessage(state, msg));
    worker.on(
      CELL_WORKER_EVENT.ERROR,
      (err) => this.onWorkerFailure(state, err),
    );
    worker.on(CELL_WORKER_EVENT.EXIT, (code) => {
      if (
        state.terminated === true ||
        (!state.pool && this.cells.get(cell.serviceId) !== state)
      ) {
        return;
      }
      this.onWorkerFailure(
        state,
        new Error(`Component worker exited with code ${code}`),
      );
    });
    return state;
  }

  async _start(cell, startGeneration, reuse = null) {
    await startOrReuseLivePool(this, cell, startGeneration, reuse, async (effectiveGen) => {
      const derivation = await this.prepareComponent(cell);
      if (derivation.outcome !== DERIVATION_OUTCOME.DERIVED) throw derivation.error;
      this.assertCurrentServiceGeneration(cell.serviceId, effectiveGen);
      await startCellSlotPool(
        this, cell, derivation.files, effectiveGen, stoppedCellError,
      );
    });
  }

  onMessage(state, message) {
    if (message.type === CELL_MESSAGE.PHASE) {
      state.startPhase = message.phase;
      return;
    }
    if (message.type === CELL_MESSAGE.READY) {
      handleCellReadyMessage(state, message);
      return;
    }
    if (message.type === HOST_CALL_MESSAGE.REQUEST) {
      if (state.hostCallResponder) handlePoolHostCallRequest(this, state, message);
      return;
    }
    if (message.type === CELL_MESSAGE.START_FAILED) {
      state.readyReject?.(new WasiComponentCellError(
        message.error?.code || WASI_COMPONENT_CELL_ERROR_CODE.START_FAILED,
        message.error?.message || WASI_COMPONENT_CELL_ERROR_MESSAGE.START_FAILED,
      ));
      return;
    }
    this.onOperationMessage(state, message);
  }

  onOperationMessage(state, message) {
    if (message.totalCpuUsage && typeof message.totalCpuUsage === 'object') {
      state.lastKnownCpuUsage = message.totalCpuUsage;
    }
    const pending = state.pending.get(message.id);
    if (!pending) return;
    state.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      pending.reject(new WasiComponentCellError(
        message.error.code || WASI_COMPONENT_CELL_ERROR_CODE.COMPONENT_FAILED,
        message.error.message || WASI_COMPONENT_CELL_ERROR_MESSAGE.INVOCATION_FAILED,
      ));
    } else {
      pending.resolve(message);
    }
  }

  onWorkerFailure(state, error) {
    clearSlotIdleTimer(state);
    state.ready = false;
    state.readyReject?.(new WasiComponentCellError(
      WASI_COMPONENT_CELL_ERROR_CODE.START_FAILED,
      error.message,
      {cause: error},
    ));
    for (const pending of state.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new WasiComponentCellError(
        WASI_COMPONENT_CELL_ERROR_CODE.COMPONENT_UNAVAILABLE,
        error.message,
        {cause: error},
      ));
    }
    state.pending.clear();
    handlePoolWorkerFailure(this, state);
  }

  waitForReady(state) {
    return new Promise((resolve, reject) => {
      const startedAtMs = Date.now();
      const timer = setTimeout(() => {
        state.readySettled = true;
        reportWaitBoundSpent(null, {
          ...CELL_STARTUP_WAIT,
          boundMs: STARTUP_TIMEOUT_MS,
          startedAtMs,
          lastObserved: {ready: state.ready === true},
          scope: {serviceId: state.cell.serviceId},
        });
        reject(new WasiComponentCellError(
          WASI_COMPONENT_CELL_ERROR_CODE.START_FAILED,
          'Component startup timed out',
          {detail: {
            budgetMs: STARTUP_TIMEOUT_MS,
            elapsedMs: Date.now() - startedAtMs,
            phase: state.startPhase,
          }},
        ));
      }, STARTUP_TIMEOUT_MS);
      state.readyResolve = () => {
        if (state.readySettled) return;
        state.readySettled = true;
        clearTimeout(timer);
        resolve();
      };
      state.readyReject = (error) => {
        if (state.readySettled) return;
        state.readySettled = true;
        clearTimeout(timer);
        reject(error);
      };
    }).catch(async (error) => {
      await this.terminateCellState(state);
      throw error;
    });
  }

  send(state, type, payload, timeoutMs, budgetLimitMs = timeoutMs) {
    if (state.terminated || state.drainTimedOut === true) {
      return Promise.reject(terminatedCellError(state));
    }
    const id = this.nextMessageId++;
    const startedAtMs = Date.now();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        state.pending.delete(id);
        reportWaitBoundSpent(null, {
          ...CELL_MESSAGE_WAIT,
          boundMs: timeoutMs,
          startedAtMs,
          lastObserved: {
            messageType: type,
            pendingMessages: state.pending.size,
            busy: state.busy === true,
          },
          scope: {serviceId: state.cell.serviceId, messageId: id},
        });
        reject(budgetFailure(
          CELL_BUDGET_FIELD.WALL_TIME_MS,
          budgetLimitMs + WALL_BUDGET_EXHAUSTED_ACTUAL_OFFSET_MS,
          budgetLimitMs,
        ));
      }, timeoutMs);
      state.pending.set(id, {reject, resolve, timer});
      state.worker.postMessage({...payload, id, type});
    });
  }

  async health(serviceId) {
    return checkPoolHealth(
      this,
      serviceId,
      async (slot) => {
        const result = await this.send(
          slot, CELL_MESSAGE.PING, {}, HEALTH_TIMEOUT_MS,
        );
        return result.type === CELL_MESSAGE.PONG;
      },
    );
  }

  witness(serviceId) {
    return buildPoolWitness(this, serviceId);
  }

  async requireInputBudget(_serviceId, state, args) {
    const inputBytes = encodedBytes(args);
    if (inputBytes <= state.cell.budgets.input_bytes) return;
    throw budgetFailure(
      CELL_BUDGET_FIELD.INPUT_BYTES, inputBytes, state.cell.budgets.input_bytes,
    );
  }

  async readInvocationContexts(state, readContexts, wallBudget, cancelOperation, abortSignal) {
    const tableReads = await this.runWithinWallBudget(
      () => readContexts(wallBudget), wallBudget.deadlineMs,
      wallBudget.configuredBudgetMs, cancelOperation, abortSignal,
    );
    const contextBytes = encodedBytes(tableReads);
    if (contextBytes > state.cell.budgets.context_bytes) {
      throw budgetFailure(
        CELL_BUDGET_FIELD.CONTEXT_BYTES,
        contextBytes, state.cell.budgets.context_bytes,
      );
    }
    try {
      indexRequestCellTableReads(
        tableReads,
        requestCellTableIndexRowBound(state.cell.budgets.context_bytes),
      );
    } catch (error) {
      if (!(error instanceof RequestCellTableReadBoundError)) throw error;
      throw budgetFailure(
        CELL_BUDGET_FIELD.CONTEXT_BYTES,
        requestCellTableIndexEstimatedBytes(error.actualRows),
        state.cell.budgets.context_bytes,
      );
    }
    return tableReads;
  }

  async invokeComponent(state, args, tableReads, wallBudget, options) {
    assertInvocationSignalNotAborted(options.signal);
    const payload = {
      args, deadlineMs: wallBudget.deadlineMs, tableReads, tables: options.tables || [],
    };
    if (options.exportName !== undefined) payload.exportName = options.exportName;
    const {emitBuffer, releaseEmitBuffer} = prepareCallEmitPayload(
      this.pressureTracker,
      payload,
      options,
      (actual, limit) => new WasiComponentCellError(
        WASI_COMPONENT_CELL_ERROR_CODE.RUNTIME_MEMORY_PRESSURE_EXCEEDED,
        `Runtime aggregate emit buffer bytes exceeded (${actual} > ${limit})`,
        {preserveReplicaState: true},
      ),
      state,
    );
    try {
      const initialCpu = state.lastKnownCpuUsage ?? await state.worker.cpuUsage();
      if (typeof options.beforeComponentInvoke === 'function') {
        options.beforeComponentInvoke();
      }
      assertCellNotTerminated(state);
      assertInvocationSignalNotAborted(options.signal);
      const cpuMonitor = this.monitorCpuBudget(
        state, initialCpu, state.cell.budgets.cpu_time_ms,
      );
      state.hostCallResponder =
        attachInvocationHostCall(state, payload, options);
      const signalWatcher = createInvocationSignalWatcher(
        options.signal,
        () => {
          releaseInvocationHostCall(state);
          releaseEmitBuffer();
        },
      );
      let result;
      try {
        const racers = [
          this.send(
            state, CELL_MESSAGE.INVOKE, payload,
            this.remainingWallBudgetMs(
              wallBudget.deadlineMs, wallBudget.configuredBudgetMs,
            ),
            wallBudget.configuredBudgetMs,
          ),
          cpuMonitor.promise,
        ];
        if (signalWatcher.promise) racers.push(signalWatcher.promise);
        result = await Promise.race(racers);
      } finally {
        signalWatcher.cancel();
        cpuMonitor.cancel();
        // Late host-call responses after the invocation settles are
        // dropped: retiring the responder closes the shared channel.
        releaseInvocationHostCall(state);
      }
      state.componentInvocationCount += 1;
      if (state.pool) state.pool.componentInvocationCount += 1;
      const cpuBudget = state.cell.budgets.cpu_time_ms;
      if (Number.isFinite(result?.cpuDeltaUs)) {
        options.onWorkerCpuDeltaUs?.(result.cpuDeltaUs);
        const actualMs = Math.ceil(result.cpuDeltaUs / MICROSECONDS_PER_MILLISECOND);
        if (actualMs > cpuBudget) {
          throw budgetFailure(CELL_BUDGET_FIELD.CPU_TIME_MS, actualMs, cpuBudget);
        }
      } else {
        await this.assertCpuBudget(state, initialCpu, cpuBudget);
      }
      if (emitBuffer !== undefined) result = this.attachCallEmitPartials(result, emitBuffer);
      return result;
    } finally {
      releaseEmitBuffer();
    }
  }

  attachCallEmitPartials(result, emitBuffer) {
    const meta = new Int32Array(emitBuffer, 0, CELL_EMIT_BUFFER_META_SLOTS);
    const length = Atomics.load(meta, CELL_EMIT_LENGTH_INDEX);
    const errorCode = Atomics.load(meta, CELL_EMIT_ERROR_INDEX);
    const byteOffset =
      CELL_EMIT_BUFFER_META_SLOTS * Int32Array.BYTES_PER_ELEMENT;
    const bytes = new Uint8Array(emitBuffer, byteOffset, length);
    const partialsJson = Buffer.from(bytes).toString(BYTE_ENCODING);
    if (errorCode !== 0 || partialsJson === CELL_EMIT_OVERFLOW_MARKER) {
      throw budgetFailure(
        CELL_BUDGET_FIELD.CONTEXT_BYTES,
        CELL_EMIT_BUFFER_BYTES,
        CELL_EMIT_BUFFER_BYTES,
      );
    }
    return {...result, partials: JSON.parse(partialsJson)};
  }

  requireResultBudgets(state, result, tableReads) {
    const outputBytes = encodedBytes(result.value);
    if (outputBytes > state.cell.budgets.output_bytes) {
      throw budgetFailure(
        CELL_BUDGET_FIELD.OUTPUT_BYTES,
        outputBytes,
        state.cell.budgets.output_bytes,
      );
    }
    const contextBytes = encodedBytes({effects: result.effects, reads: tableReads});
    if (contextBytes > state.cell.budgets.context_bytes) {
      throw budgetFailure(
        CELL_BUDGET_FIELD.CONTEXT_BYTES, contextBytes, state.cell.budgets.context_bytes,
      );
    }
  }

  async invoke(
    serviceId, args, readContexts, writeEffects,
    cancelOperation = () => {}, options = {},
  ) {
    const acquisition = acquirePoolSlotSync(this, serviceId, cancelOperation, options);
    const {pool, slot: state, wallBudget} = acquisition.pending ?
      await acquisition.promise : acquisition;
    const invocationAbort = new AbortController();
    state.activeInvocationAbort = invocationAbort;
    try {
      await this.requireInputBudget(serviceId, state, args);
      const tableReads = await this.readInvocationContexts(
        state, readContexts, wallBudget, cancelOperation, invocationAbort.signal,
      );
      const result = await this.invokeComponent(state, args, tableReads, wallBudget, options);
      this.requireResultBudgets(state, result, tableReads);
      await this.runWithinWallBudget(
        () => writeEffects(result.effects, wallBudget),
        wallBudget.deadlineMs, wallBudget.configuredBudgetMs,
        cancelOperation, invocationAbort.signal,
      );
      return result.partials !== undefined ?
        {partials: result.partials, value: result.value} : result.value;
    } catch (error) {
      if (error?.preserveReplicaState !== true || isCallerSignalAbortError(error)) {
        await handlePoolSlotFault(this, serviceId, pool, state, error, cancelOperation);
      }
      throw error;
    } finally {
      clearActiveInvocationAbort(state, invocationAbort);
      releasePoolSlot(this, pool, state, releaseInvocationHostCall);
    }
  }

  async invokeCall(serviceId, args, options = {}) {
    return this.invoke(
      serviceId, args, () => [], () => {},
      options.cancelOperation || (() => {}), normalizeCallInvokeOptions(options),
    );
  }

  remainingWallBudgetMs(deadlineMs, limitMs) {
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      throw budgetFailure(
        CELL_BUDGET_FIELD.WALL_TIME_MS,
        limitMs + WALL_BUDGET_EXHAUSTED_ACTUAL_OFFSET_MS, limitMs,
      );
    }
    return remainingMs;
  }

  async runWithinWallBudget(operation, deadlineMs, limitMs, cancelOperation, abortSignal = null) {
    return runInvocationWithinWallBudget({
      abortSignal,
      cancelMessage: `Binding ${CELL_BUDGET_FIELD.WALL_TIME_MS} budget exhausted`,
      cancelOperation,
      createTimeoutError: () => budgetFailure(
        CELL_BUDGET_FIELD.WALL_TIME_MS,
        limitMs + WALL_BUDGET_EXHAUSTED_ACTUAL_OFFSET_MS, limitMs,
      ),
      operation,
      remainingMs: this.remainingWallBudgetMs(deadlineMs, limitMs),
    });
  }

  async assertCpuBudget(state, initialCpu, limitMs) {
    const usage = await state.worker.cpuUsage(initialCpu);
    const actualMs = Math.ceil((usage.system + usage.user) / MICROSECONDS_PER_MILLISECOND);
    if (actualMs > limitMs) {
      throw budgetFailure(CELL_BUDGET_FIELD.CPU_TIME_MS, actualMs, limitMs);
    }
  }

  monitorCpuBudget(state, initialCpu, limitMs) {
    let active = true;
    let timer = null;
    const promise = new Promise((_resolve, reject) => {
      const sample = async () => {
        if (!active) return;
        try {
          await this.assertCpuBudget(state, initialCpu, limitMs);
          timer = setTimeout(sample, CPU_SAMPLE_INTERVAL_MS);
          timer.unref();
        } catch (error) {
          reject(error);
        }
      };
      timer = setTimeout(sample, CPU_SAMPLE_INTERVAL_MS);
      timer.unref();
    });
    return {
      cancel() {
        active = false;
        if (timer) clearTimeout(timer);
      },
      promise,
    };
  }

  beginDrain(serviceId) {
    beginPoolDrain(this, serviceId, stoppedCellError);
  }

  isDraining(serviceId) {
    return this.cells.get(serviceId)?.draining === true;
  }

  stop(serviceId, options = {}) {
    return scheduleRuntimeCellStop(this, serviceId, options, {
      abortUnready: () => abortUnreadyEntryOnStop(this, serviceId, stoppedCellError),
      beginDrain: () => beginPoolDrain(this, serviceId, stoppedCellError),
      stopOperationType: CELL_OPERATION_TYPE.STOP,
      terminateEntry: (entry) => terminatePoolEntry(this, entry),
    });
  }

  async shutdown() {
    const ids = new Set([...this.cells.keys(), ...this.operations.keys()]);
    await Promise.all([...ids].map((id) => this.stop(id, {force: true})));
    await this.derivations.shutdown();
  }

  async terminateCellState(state) {
    if (!state) return;
    state.terminated = true;
    clearSlotIdleTimer(state);
    releaseInvocationHostCall(state);
    delete state.reusableEmitBuffer;
    if (state.pool) {
      removePoolSlot(state.pool, state);
    } else if (this.cells.get(state.cell.serviceId) === state) {
      this.cells.delete(state.cell.serviceId);
    }
    state.ready = false;
    abortActiveInvocation(state, terminatedCellError(state));
    for (const pending of state.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(terminatedCellError(state));
    }
    state.pending.clear();
    await state.worker.terminate();
  }

  async _stop(serviceId, options = {}) {
    await executeRuntimeCellStop(
      this, serviceId, options, (entry) => terminatePoolEntry(this, entry),
    );
  }
}

export {WasiComponentCellRuntime};
