import {parentPort, workerData} from 'node:worker_threads';

import {
  RequestCellTableReadBoundError,
  indexRequestCellTableReads,
  readIndexedRequestCellTable,
  requestCellTableIndexEstimatedBytes,
  requestCellTableIndexRowBound,
} from './request-cell-table-read-index.js';
import {
  DEFAULT_REQUEST_HOST_CALL_BUDGET,
  HOST_CALL_ERROR_CODE,
  createWorkerHostCallClient,
} from './cell-host-call-protocol.js';
import {resolveComponentExport} from './component-export-resolution.js';

const WORKER_MESSAGE = Object.freeze({
  INVOKE: 'invoke',
  INVOKE_RESULT: 'invoke_result',
  PHASE: 'phase',
  PING: 'ping',
  PONG: 'pong',
  READY: 'ready',
  START_FAILED: 'start_failed',
});

const CELL_START_PHASE_INSTANTIATE = 'instantiate';
const WORKER_ERROR_CODE = Object.freeze({
  BUDGET_EXHAUSTED: 'request_cell_budget_exhausted',
  CAPABILITY_DENIED: 'request_cell_capability_denied',
  CONTEXT_BUDGET_EXCEEDED: 'request_cell_context_budget_exceeded',
  EMIT_BUFFER_OVERFLOW: 'request_cell_emit_buffer_overflow',
  EXPORT_MISSING: 'request_cell_export_missing',
  INVOCATION_FAILED: 'request_cell_invocation_failed',
  TABLE_READ_DENIED: 'request_cell_table_read_denied',
  TABLE_WRITE_DENIED: 'request_cell_table_write_denied',
  UNFINISHED_CHILD_WORK: 'unfinished_child_work',
});
const CONTEXT_BUDGET_FIELD = 'context_bytes';
const WORKER_EVENT = Object.freeze({
  MESSAGE: 'message',
});
const CELL_WORLD = Object.freeze({
  CALL: 'call-cell',
  REQUEST: 'request-cell',
});
const CELL_IMPORT_NAMESPACE = Object.freeze({
  CALL_CONTEXT: 'lagrange:cell/call-context',
  CONTEXT: 'lagrange:cell/context',
});
const WORKER_DENY_CODE = Object.freeze({
  BUDGET_EXHAUSTED: 'budget-exhausted',
  INVALID_ARGUMENT: 'invalid-argument',
  UNDECLARED_CAPABILITY: 'undeclared-capability',
});
// Closed code set for the typed `binding-call-error` record of
// `lagrange:cell/context#call-binding` (wit/world.wit). The WIT `code`
// field is a string so this host-owned set can grow without resealing
// the ABI; guests must treat unknown codes as non-retryable failures.
const BINDING_CALL_ERROR_CODE = Object.freeze({
  CALL_BRIDGE_UNAVAILABLE: 'call_bridge_unavailable',
  NOT_AVAILABLE_IN_CALL_MODE: 'not_available_in_call_mode',
});
const BRIDGE_UNAVAILABLE_MESSAGE =
  'No request-call bridge is available for this invocation';
const FANOUT_BINDING_SENTINEL = 'lagrange--call--fan-out';
const INVALID_FANOUT_ENVELOPE_MESSAGE =
  'Fan-out envelope must carry a non-empty branches array';
const NESTED_CALL_BOUNDED_FAILED_MESSAGE =
  'Nested call-bounded invocation failed';
const UNFINISHED_CHILD_WORK_DEFAULT_MESSAGE =
  'Request handler returned with unfinished child work';
const EMIT_BUFFER_META_SLOTS = 2;
const EMIT_LENGTH_INDEX = 0;
const EMIT_ERROR_INDEX = 1;
const EMIT_DATA_OFFSET = EMIT_BUFFER_META_SLOTS * 4;
const EMIT_OVERFLOW_MARKER = '__call_cell_emit_overflow__';
const BYTE_ENCODING = 'utf8';
const INITIAL_JSON_ARRAY_BYTES = 2;
const JSON_ARRAY_SEPARATOR_BYTES = 1;

function createWorkerDeny(code) {
  const error = new Error(code);
  error.payload = code;
  return error;
}

function createBindingCallDeny(code, message) {
  const error = new Error(message);
  error.payload = {code, message, retryable: false};
  return error;
}
const TABLE_ACCESS = Object.freeze({
  READ: 'read',
  WRITE: 'write',
});

class ComponentPolicyError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const cellWorld = workerData.world || CELL_WORLD.REQUEST;

let componentExports = null;
let selectedExport = null;
let currentEffects = null;
let currentEffectBytes = 0;
let currentPolicyError = null;
let currentTableReads = null;
let currentTables = null;
let currentCallContext = null;
let currentBindingCallBridge = null;
let lastBridgeError = null;

function recordWorkerDeny(denyCode, message = denyCode, preservedCode = denyCode) {
  lastBridgeError = new ComponentPolicyError(preservedCode, message);
  return createWorkerDeny(denyCode);
}

function recordBindingCallDeny(code, message) {
  lastBridgeError = new ComponentPolicyError(code, message);
  return createBindingCallDeny(code, message);
}

function recordPolicyError(code, message) {
  const error = new ComponentPolicyError(code, message);
  currentPolicyError = error;
  return error;
}

function requireTable(index, access) {
  const table = currentTables.find((entry) => entry.slot === index);
  if (!table || !table[access]) {
    const code = access === TABLE_ACCESS.READ ?
      WORKER_ERROR_CODE.TABLE_READ_DENIED :
      WORKER_ERROR_CODE.TABLE_WRITE_DENIED;
    throw new ComponentPolicyError(
      code,
      `Component ${access} access is not configured for table slot ${index}`,
    );
  }
  return table;
}

const componentContext = Object.freeze({
  capability(index) {
    if (workerData.capabilities[index] === undefined) {
      throw new ComponentPolicyError(
        WORKER_ERROR_CODE.CAPABILITY_DENIED,
        `Component capability index ${index} is not declared`,
      );
    }
    return 1;
  },
  read(tableIndex, key) {
    const table = requireTable(tableIndex, TABLE_ACCESS.READ);
    return readIndexedRequestCellTable(
      currentTableReads,
      table.context,
      key,
    );
  },
  write(tableIndex, key, value) {
    const table = requireTable(tableIndex, TABLE_ACCESS.WRITE);
    const effectRecord = {
      context: table.context,
      key,
      operation: TABLE_ACCESS.WRITE,
      value,
    };
    const entryBytes = Buffer.byteLength(
      JSON.stringify(effectRecord),
      BYTE_ENCODING,
    );
    const nextEffectBytes = currentEffectBytes + entryBytes;
    if (
      Number.isFinite(workerData.contextBytes) &&
      nextEffectBytes > workerData.contextBytes
    ) {
      throw recordPolicyError(
        WORKER_ERROR_CODE.CONTEXT_BUDGET_EXCEEDED,
        `Binding ${CONTEXT_BUDGET_FIELD} budget exhausted (` +
          `${nextEffectBytes} > ${workerData.contextBytes})`,
      );
    }
    currentEffectBytes = nextEffectBytes;
    currentEffects.push(effectRecord);
  },
});

function requireCallInvocationContext(unavailableMessage) {
  if (currentCallContext === null) {
    throw new ComponentPolicyError(
      WORKER_ERROR_CODE.INVOCATION_FAILED,
      unavailableMessage,
    );
  }
  return currentCallContext;
}

function isJsonObjectString(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  let parsed = null;
  try {
    parsed = JSON.parse(value);
  } catch {
    parsed = null;
  }
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
}

const HOST_CALL_CODE_TO_WORKER_DENY = new Map([
  [HOST_CALL_ERROR_CODE.CALL_BRIDGE_UNAVAILABLE, WORKER_DENY_CODE.UNDECLARED_CAPABILITY],
  [HOST_CALL_ERROR_CODE.INVALID_ARGUMENTS, WORKER_DENY_CODE.INVALID_ARGUMENT],
  [HOST_CALL_ERROR_CODE.NOT_AVAILABLE_IN_CALL_MODE, WORKER_DENY_CODE.UNDECLARED_CAPABILITY],
  [HOST_CALL_ERROR_CODE.RECURSION_REFUSED, WORKER_DENY_CODE.BUDGET_EXHAUSTED],
  [HOST_CALL_ERROR_CODE.RESPONSE_TOO_LARGE, WORKER_DENY_CODE.BUDGET_EXHAUSTED],
  [HOST_CALL_ERROR_CODE.TARGET_NOT_ALLOWED, WORKER_DENY_CODE.UNDECLARED_CAPABILITY],
  [HOST_CALL_ERROR_CODE.TARGET_NOT_INVOCABLE, WORKER_DENY_CODE.UNDECLARED_CAPABILITY],
  [HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY, WORKER_DENY_CODE.BUDGET_EXHAUSTED],
]);

function extractHostCallFailureDetails(error) {
  const payload = error?.payload;
  const code = typeof payload?.code === 'string' ?
    payload.code :
    error?.code;
  const message = typeof payload?.message === 'string' ?
    payload.message :
    (error?.message || NESTED_CALL_BOUNDED_FAILED_MESSAGE);
  return {code, message};
}

function translateCallBoundedBridgeError(error) {
  const {code, message} = extractHostCallFailureDetails(error);
  const denyCode = HOST_CALL_CODE_TO_WORKER_DENY.get(code);
  if (denyCode) {
    lastBridgeError = new ComponentPolicyError(code, message);
    return createWorkerDeny(denyCode);
  }
  return recordPolicyError(
    code || WORKER_ERROR_CODE.INVOCATION_FAILED,
    message,
  );
}

function resolveFanOutCallCharge(exportName, argument, createInvalidError) {
  if (exportName !== FANOUT_BINDING_SENTINEL) {
    return 1;
  }
  let parsed = null;
  try {
    parsed = JSON.parse(argument);
  } catch {
    throw createInvalidError();
  }
  const branches = parsed?.branches;
  if (!Array.isArray(branches) || branches.length === 0) {
    throw createInvalidError();
  }
  return branches.length;
}

function invokeCallBoundedHostImport(exportName, argument) {
  const context = requireCallInvocationContext(
    'Call Cell call-bounded host import is unavailable ' +
      'for this invocation',
  );
  if (context.onCallBounded !== true) {
    throw recordWorkerDeny(WORKER_DENY_CODE.UNDECLARED_CAPABILITY);
  }
  if (typeof exportName !== 'string' || exportName.trim().length === 0 ||
      !isJsonObjectString(argument)) {
    throw recordWorkerDeny(WORKER_DENY_CODE.INVALID_ARGUMENT);
  }
  const callCharge = resolveFanOutCallCharge(
    exportName,
    argument,
    () => recordWorkerDeny(WORKER_DENY_CODE.INVALID_ARGUMENT),
  );
  if (context.nestedCalls + callCharge > context.nestedCallBudget) {
    throw recordWorkerDeny(
      WORKER_DENY_CODE.BUDGET_EXHAUSTED,
      `Nested call budget exhausted (${context.nestedCalls + callCharge} > ` +
        `${context.nestedCallBudget})`,
      HOST_CALL_ERROR_CODE.RECURSION_REFUSED,
    );
  }
  if (currentBindingCallBridge === null) {
    throw recordWorkerDeny(WORKER_DENY_CODE.UNDECLARED_CAPABILITY);
  }
  context.nestedCalls += callCharge;
  try {
    const result = currentBindingCallBridge(exportName, argument);
    lastBridgeError = null;
    return result;
  } catch (error) {
    throw translateCallBoundedBridgeError(error);
  }
}

// The invoke payload carries a per-invocation request-call bridge hook
// (installed by the parent runtime for authorized request invocations);
// without one, `call-binding` fails closed with the typed error.
function invokeBindingCallBridge(name, argumentsJson) {
  if (currentBindingCallBridge === null) {
    throw recordBindingCallDeny(
      BINDING_CALL_ERROR_CODE.CALL_BRIDGE_UNAVAILABLE,
      BRIDGE_UNAVAILABLE_MESSAGE,
    );
  }
  try {
    const result = currentBindingCallBridge(name, argumentsJson);
    lastBridgeError = null;
    return result;
  } catch (error) {
    lastBridgeError = extractHostCallFailureDetails(error);
    throw error;
  }
}

// Request invocation mode: the full `lagrange:cell/context` surface is
// live; the call-context surface fails closed with the typed deny-code.
const requestModeContextImports = Object.freeze({
  ...componentContext,
  callBinding(name, argumentsJson) {
    return invokeBindingCallBridge(name, argumentsJson);
  },
});
const requestModeCallContextImports = Object.freeze({
  callBounded(_exportName, _argument) {
    throw recordWorkerDeny(WORKER_DENY_CODE.UNDECLARED_CAPABILITY);
  },
  emit(_key, _partial) {
    throw recordWorkerDeny(WORKER_DENY_CODE.UNDECLARED_CAPABILITY);
  },
});

// Call invocation mode: the request-context surface fails closed by
// invocation mode — explicitly, not incidentally via missing tables.
function denyRequestContextInCallMode(code, surface) {
  return new ComponentPolicyError(
    code,
    `Request ${surface} host import is unavailable in call invocation mode`,
  );
}

const callModeContextImports = Object.freeze({
  callBinding(_name, _argumentsJson) {
    throw recordBindingCallDeny(
      BINDING_CALL_ERROR_CODE.NOT_AVAILABLE_IN_CALL_MODE,
      'call-binding host import is unavailable in call invocation mode',
    );
  },
  capability(_index) {
    throw denyRequestContextInCallMode(
      WORKER_ERROR_CODE.CAPABILITY_DENIED,
      'capability',
    );
  },
  read(_tableIndex, _key) {
    throw denyRequestContextInCallMode(
      WORKER_ERROR_CODE.TABLE_READ_DENIED,
      'table read',
    );
  },
  write(_tableIndex, _key, _value) {
    throw denyRequestContextInCallMode(
      WORKER_ERROR_CODE.TABLE_WRITE_DENIED,
      'table write',
    );
  },
});
const callModeCallContextImports = Object.freeze({
  emit(key, partial) {
    const context = requireCallInvocationContext(
      'Call Cell emit host import is unavailable for this invocation',
    );
    if (context.emits.length >= context.emitBudget) {
      throw recordWorkerDeny(WORKER_DENY_CODE.BUDGET_EXHAUSTED);
    }
    const entryBytes = Buffer.byteLength(
      JSON.stringify([key, partial]),
      BYTE_ENCODING,
    );
    const separatorBytes = context.emits.length > 0 ?
      JSON_ARRAY_SEPARATOR_BYTES :
      INITIAL_JSON_ARRAY_BYTES;
    const nextEmitBytes = context.emitBytes + separatorBytes + entryBytes;
    if (
      Number.isFinite(context.maxEmitPayloadBytes) &&
      nextEmitBytes > context.maxEmitPayloadBytes
    ) {
      throw recordPolicyError(
        WORKER_ERROR_CODE.EMIT_BUFFER_OVERFLOW,
        `Call Cell emit payload (${nextEmitBytes} bytes) exceeds buffer ` +
          `capacity (${context.maxEmitPayloadBytes} bytes)`,
      );
    }
    context.emitBytes = nextEmitBytes;
    context.emits.push([key, partial]);
    lastBridgeError = null;
  },
  callBounded(exportName, argument) {
    return invokeCallBoundedHostImport(exportName, argument);
  },
});

// Both namespaces are always supplied so a combined service-cell
// component instantiates; the per-Cell invocation mode (workerData.world,
// stamped by the driver) decides which surface is live. No mode gains
// authority merely because the component imports both interfaces.
function resolveWorkerHostImports() {
  const callMode = cellWorld === CELL_WORLD.CALL;
  return Object.freeze({
    [CELL_IMPORT_NAMESPACE.CALL_CONTEXT]: callMode ?
      callModeCallContextImports :
      requestModeCallContextImports,
    [CELL_IMPORT_NAMESPACE.CONTEXT]: callMode ?
      callModeContextImports :
      requestModeContextImports,
  });
}

// The component arrives already derived, memory-capped, and compiled
// (glueModuleUrl plus WebAssembly.Module map) from the runtime's
// derivation owner; this worker only imports the glue and instantiates
// under the parent's liveness bound.
async function instantiateComponent() {
  parentPort.postMessage({
    phase: CELL_START_PHASE_INSTANTIATE,
    type: WORKER_MESSAGE.PHASE,
  });
  const moduleUrl = workerData.glueModuleUrl;
  const generated = await import(moduleUrl);
  const compiledModules = workerData.compiledModules;
  componentExports = await generated.instantiate(
    async (path) => {
      const compiled = compiledModules[path];
      if (!(compiled instanceof globalThis.WebAssembly.Module)) {
        throw new ComponentPolicyError(
          WORKER_ERROR_CODE.INVOCATION_FAILED,
          `Precompiled core module '${path}' is unavailable`,
        );
      }
      return compiled;
    },
    resolveWorkerHostImports(),
  );
  selectedExport = resolveComponentExport(
    componentExports,
    workerData.exportName,
  );
  if (typeof selectedExport !== 'function') {
    throw new ComponentPolicyError(
      WORKER_ERROR_CODE.EXPORT_MISSING,
      `Component export '${workerData.exportName}' is unavailable`,
    );
  }
}

function requireInvocationExport(message) {
  if (message.exportName === undefined) return selectedExport;
  const exported = resolveComponentExport(
    componentExports,
    message.exportName,
  );
  if (typeof exported !== 'function') {
    throw new ComponentPolicyError(
      WORKER_ERROR_CODE.EXPORT_MISSING,
      `Component export '${message.exportName}' is unavailable`,
    );
  }
  return exported;
}

function buildWorkerInvocationFailure(error, message) {
  const effectiveError = currentPolicyError || error;
  const contextBudgetExceeded =
    effectiveError instanceof RequestCellTableReadBoundError;
  const reportedError =
    currentPolicyError === null && !effectiveError?.code && lastBridgeError ?
      lastBridgeError :
      effectiveError;
  return {
    error: {
      code: contextBudgetExceeded ?
        WORKER_ERROR_CODE.BUDGET_EXHAUSTED :
        (reportedError.code || WORKER_ERROR_CODE.INVOCATION_FAILED),
      message: contextBudgetExceeded ?
        `Binding ${CONTEXT_BUDGET_FIELD} budget exhausted (` +
          `${requestCellTableIndexEstimatedBytes(effectiveError.actualRows)} > ` +
          `${workerData.contextBytes})` :
        reportedError.message,
    },
    id: message.id,
    totalCpuUsage: process.threadCpuUsage(),
    type: WORKER_MESSAGE.INVOKE_RESULT,
  };
}

function assertNoGuestLifecycleViolation(value) {
  if (typeof value !== 'string' ||
      !value.includes(WORKER_ERROR_CODE.UNFINISHED_CHILD_WORK)) {
    return;
  }
  let parsed = null;
  try {
    parsed = JSON.parse(value);
  } catch {
    parsed = null;
  }
  if (parsed?.code === WORKER_ERROR_CODE.UNFINISHED_CHILD_WORK &&
      parsed?.status === undefined) {
    throw new ComponentPolicyError(
      WORKER_ERROR_CODE.UNFINISHED_CHILD_WORK,
      parsed.message || UNFINISHED_CHILD_WORK_DEFAULT_MESSAGE,
    );
  }
}

async function invoke(message) {
  currentEffects = [];
  currentEffectBytes = 0;
  currentPolicyError = null;
  lastBridgeError = null;
  const cpuBefore = process.threadCpuUsage();
  try {
    currentTableReads = indexRequestCellTableReads(
      message.tableReads,
      requestCellTableIndexRowBound(workerData.contextBytes),
    );
    currentTables = Array.isArray(message.tables) ? message.tables : [];
    const invocationExport = requireInvocationExport(message);
    const value = await invocationExport(...message.args);
    if (currentPolicyError !== null) {
      throw currentPolicyError;
    }
    assertNoGuestLifecycleViolation(value);
    const cpuDelta = process.threadCpuUsage(cpuBefore);
    const totalCpuUsage = process.threadCpuUsage();
    const result = {
      cpuDeltaUs: cpuDelta.user + cpuDelta.system,
      effects: currentEffects,
      id: message.id,
      totalCpuUsage,
      type: WORKER_MESSAGE.INVOKE_RESULT,
      value,
    };
    flushCallEmits(currentCallContext);
    parentPort.postMessage(result);
  } catch (error) {
    parentPort.postMessage(buildWorkerInvocationFailure(error, message));
  } finally {
    currentEffects = null;
    currentEffectBytes = 0;
    currentPolicyError = null;
    lastBridgeError = null;
    currentTableReads = null;
    currentTables = null;
    currentCallContext = null;
    currentBindingCallBridge = null;
  }
}

// Per-invocation request-call bridge seam: an invoke payload carrying a
// host-call descriptor (installed by the parent runtime for authorized
// request invocations) gets a blocking protocol client whose deadline is
// the invocation's absolute deadline (the protocol owner applies a
// conservative fallback wait budget when none rides the payload).
// Contract: bridge(name, argumentsJson) -> string; typed failures throw
// with error.payload = {code, message, retryable} where code comes from
// BINDING_CALL_ERROR_CODE or the protocol's HOST_CALL_ERROR_CODE.
function resolveMessageBindingCallBridge(message) {
  if (message.hostCall?.descriptor === undefined) return null;
  try {
    const maxCalls = message.hostCall.maxCalls ?? DEFAULT_REQUEST_HOST_CALL_BUDGET;
    const client = createWorkerHostCallClient({
      deadlineMs: message.deadlineMs,
      descriptor: message.hostCall.descriptor,
      maxCalls,
      postToParent: (request) => parentPort.postMessage(request),
    });
    let chargedCalls = 0;
    return (name, argumentsJson) => {
      const callCharge = resolveFanOutCallCharge(
        name,
        argumentsJson,
        () => createBindingCallDeny(
          HOST_CALL_ERROR_CODE.INVALID_ARGUMENTS,
          INVALID_FANOUT_ENVELOPE_MESSAGE,
        ),
      );
      if (chargedCalls + callCharge > maxCalls) {
        throw createBindingCallDeny(
          HOST_CALL_ERROR_CODE.RECURSION_REFUSED,
          `Host call budget exhausted (${chargedCalls + callCharge} > ${maxCalls})`,
        );
      }
      chargedCalls += callCharge;
      return client.call(name, argumentsJson);
    };
  } catch {
    // Malformed descriptor: fall back to the typed bridge-unavailable
    // refusal instead of failing the whole invocation.
    return null;
  }
}

function resolveMaxEmitPayloadBytes(callContext) {
  if (Number.isSafeInteger(callContext.maxEmitPayloadBytes)) {
    return callContext.maxEmitPayloadBytes;
  }
  const bufferByteLength = callContext.emitBuffer?.byteLength;
  return Number.isSafeInteger(bufferByteLength) ?
    bufferByteLength - EMIT_DATA_OFFSET :
    0;
}

function resolveMessageCallContext(message) {
  if (message.callContext === undefined) return null;
  return {
    emitBudget: Number.isSafeInteger(message.callContext.emitBudget) ?
      message.callContext.emitBudget :
      0,
    emitBuffer: message.callContext.emitBuffer,
    emitBytes: 0,
    emits: [],
    maxEmitPayloadBytes: resolveMaxEmitPayloadBytes(message.callContext),
    nestedCallBudget:
      Number.isSafeInteger(message.callContext.nestedCallBudget) ?
        message.callContext.nestedCallBudget :
        0,
    nestedCalls: 0,
    onCallBounded: message.callContext.onCallBounded === true,
  };
}

function flushCallEmits(context) {
  if (context === null) return;
  const partialsJson = JSON.stringify(context.emits);
  const meta = new Int32Array(context.emitBuffer, 0, EMIT_BUFFER_META_SLOTS);
  const capacity = context.emitBuffer.byteLength - EMIT_DATA_OFFSET;
  const encoded = Buffer.from(partialsJson, BYTE_ENCODING);
  const view = new Uint8Array(context.emitBuffer);
  if (encoded.byteLength > capacity) {
    const marker = Buffer.from(EMIT_OVERFLOW_MARKER, BYTE_ENCODING);
    view.set(marker, EMIT_DATA_OFFSET);
    Atomics.store(meta, EMIT_LENGTH_INDEX, marker.byteLength);
    Atomics.store(meta, EMIT_ERROR_INDEX, 1);
    return;
  }
  view.set(encoded, EMIT_DATA_OFFSET);
  Atomics.store(meta, EMIT_LENGTH_INDEX, encoded.byteLength);
}

parentPort.on(WORKER_EVENT.MESSAGE, (message) => {
  if (message.type === WORKER_MESSAGE.PING) {
    parentPort.postMessage({
      id: message.id,
      totalCpuUsage: process.threadCpuUsage(),
      type: WORKER_MESSAGE.PONG,
    });
  } else if (message.type === WORKER_MESSAGE.INVOKE) {
    currentCallContext = resolveMessageCallContext(message);
    currentBindingCallBridge = resolveMessageBindingCallBridge(message);
    void invoke(message);
  }
});

async function startWorker() {
  try {
    await instantiateComponent();
    parentPort.postMessage({
      cpuUsage: process.threadCpuUsage(),
      type: WORKER_MESSAGE.READY,
    });
  } catch (error) {
    parentPort.postMessage({
      error: {
        code: error.code || WORKER_ERROR_CODE.INVOCATION_FAILED,
        message: error.message,
      },
      type: WORKER_MESSAGE.START_FAILED,
    });
  }
}

void startWorker();
