/**
 * Owner of generated component-entry emission from a normalized service
 * IR (the compiler's `generate` output).
 *
 * The emitted module statically imports the developer's unmodified
 * lagrange.service.js (sealed decision 4: no Function serialization, no
 * source rewriting) and adapts the world's fixed exports onto its
 * descriptor tables. Under the pre-v2 `service-cell` world: method+path
 * dispatch for request handlers, and the single distributed operation
 * behind run/reduce (the pre-v2 bridge's fail-closed restriction,
 * sealed decision 6 — the IR normalizer has already rejected
 * multi-operation services for that target). Under the `service-cell-v2`
 * generic-dispatch world: id-keyed dispatch — `handle-request(handler,
 * request)` routes by explicit handler id, and `run`/`reduce(operation,
 * …)` route by explicit operation id, each refusing unknown ids with a
 * typed error.
 *
 * Emission is deterministic: the source text depends only on the IR and
 * the developer module's import specifier, so repeated `generate` runs
 * reproduce a byte-identical entry.
 */

import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {
  renderGuestCanonicalPartialCodecSource,
} from './call-canonical-partial-codec.js';

const EMITTED_FILE_MODE = 'utf8';
const ENTRY_WORLD = Object.freeze({
  SERVICE_CELL: 'service-cell',
  SERVICE_CELL_V2: 'service-cell-v2',
});

// The emitted source is one fixed template; every behavior varies only
// with the developer module's descriptor tables at runtime, so the
// generator emits no conditional text of its own.
function entrySource(moduleSpecifier) {
  return `/**
 * GENERATED component entry (lagrange service generate, pre-v2 service-cell world).
 */
import {callBinding} from 'lagrange:cell/context';
import {emit} from 'lagrange:cell/call-context';

import service from ${JSON.stringify(moduleSpecifier)};

const AUTHORING_DESCRIPTOR_KIND = Object.freeze({
  DISTRIBUTED_OPERATION: 'distributed_operation',
  REQUEST_HANDLER: 'request_handler',
});

const HTTP_STATUS = Object.freeze({
  NOT_FOUND: 404,
  OK: 200,
});
const JSON_HEADERS = Object.freeze([
  Object.freeze(['content-type', 'application/json']),
]);
const ROUTE_NOT_FOUND_CODE = 'route_not_found';
const UNDECLARED_OPERATION_CODE = 'undeclared_operation';
const CALL_BINDING_INFIX = '--call--';
const CAMEL_TO_KEBAB_BOUNDARY = /([a-z0-9])([A-Z])/gu;
const KEBAB_BOUNDARY_REPLACEMENT = '$1-$2';
const SINGLE_DISTRIBUTED_OPERATION_MESSAGE =
  'the pre-v2 bridge requires exactly one distributed operation';
const CELL_VALUE_TAG = Object.freeze({
  INTEGER: 'integer',
  NULL: 'null-value',
});

function generatedCallBindingName(serviceName, operationId) {
  const kebabId = operationId
    .replace(CAMEL_TO_KEBAB_BOUNDARY, KEBAB_BOUNDARY_REPLACEMENT)
    .toLowerCase();
  return \`\${serviceName}\${CALL_BINDING_INFIX}\${kebabId}\`;
}

function routeKey(method, path) {
  return \`\${method} \${path}\`;
}

const OPERATION_ID_BY_DESCRIPTOR = (() => {
  const byDescriptor = new Map();
  for (const [operationId, descriptor] of Object.entries(service.operations)) {
    if (descriptor.kind !== AUTHORING_DESCRIPTOR_KIND.DISTRIBUTED_OPERATION) {
      continue;
    }
    byDescriptor.set(descriptor, operationId);
  }
  return byDescriptor;
})();

const DISPATCH_TABLE = (() => {
  const table = new Map();
  for (const handler of Object.values(service.handlers)) {
    if (handler.kind !== AUTHORING_DESCRIPTOR_KIND.REQUEST_HANDLER) continue;
    table.set(routeKey(handler.method, handler.path), handler);
  }
  return table;
})();

const DISTRIBUTED_OPERATION = (() => {
  const descriptors = [...OPERATION_ID_BY_DESCRIPTOR.keys()];
  if (descriptors.length !== 1) {
    throw new Error(SINGLE_DISTRIBUTED_OPERATION_MESSAGE);
  }
  return descriptors[0];
})();

function jsonResponse(value, status = HTTP_STATUS.OK) {
  return {
    body: JSON.stringify(value),
    headers: JSON_HEADERS,
    status,
  };
}

function createHandlerContext(handler) {
  const declared = new Set(handler.calls);
  return {
    call(operationRef, callArguments) {
      let bindingName;
      if (typeof operationRef === 'string') {
        bindingName = operationRef;
      } else {
        if (!declared.has(operationRef)) {
          throw new Error(UNDECLARED_OPERATION_CODE);
        }
        bindingName = generatedCallBindingName(
          service.name, OPERATION_ID_BY_DESCRIPTOR.get(operationRef));
      }
      return JSON.parse(
        callBinding(bindingName, JSON.stringify(callArguments)),
      );
    },
    json: jsonResponse,
  };
}

export function handleRequest(requestJson) {
  const request = JSON.parse(requestJson);
  const handler = DISPATCH_TABLE.get(routeKey(request.method, request.path));
  if (!handler) {
    return JSON.stringify(jsonResponse({
      code: ROUTE_NOT_FOUND_CODE,
      method: request.method,
      path: request.path,
    }, HTTP_STATUS.NOT_FOUND));
  }
  return JSON.stringify(
    handler.handle(request, createHandlerContext(handler)),
  );
}

function plainColumnValue(value) {
  if (value.tag === CELL_VALUE_TAG.NULL) return null;
  if (value.tag === CELL_VALUE_TAG.INTEGER) return Number(value.val);
  return value.val;
}

function plainRow(row) {
  const record = {};
  for (const column of row.columns) {
    record[column.name] = plainColumnValue(column.val);
  }
  return record;
}

export function run(batch, argumentsJson) {
  const rows = batch.map(plainRow);
  const encodingEmit = (key, partial) => emit(key, JSON.stringify(partial));
  return JSON.stringify(DISTRIBUTED_OPERATION.run(
    rows, JSON.parse(argumentsJson), {emit: encodingEmit},
  ));
}

export function reduce(partials, argumentsJson) {
  const decoded = partials.map(
    ([key, partialJson]) => [key, JSON.parse(partialJson)],
  );
  return JSON.stringify(DISTRIBUTED_OPERATION.reduce(
    decoded, JSON.parse(argumentsJson),
  ));
}
`;
}

// The service-cell-v2 generic-dispatch entry: fixed exports route through
// tables keyed by explicit descriptor keys and refuse unknown ids typed.
function entrySourceV2(moduleSpecifier) {
  return `/**
 * GENERATED component entry (lagrange service generate, service-cell-v2
 * generic-dispatch world). Regenerate with \`lagrange service generate\`.
 */
import {callBinding} from 'lagrange:cell/context';
import {callBounded, emit} from 'lagrange:cell/call-context';

import service from ${JSON.stringify(moduleSpecifier)};

const AUTHORING_DESCRIPTOR_KIND = Object.freeze({
  DISTRIBUTED_OPERATION: 'distributed_operation',
  REQUEST_HANDLER: 'request_handler',
});
const FETCH_HANDLER_ID = 'fetch';
const DEFAULT_REQUEST_ORIGIN = 'http://localhost';
const DEFAULT_REQUEST_PATH = '/';
const DEFAULT_REQUEST_METHOD = 'GET';
const HEAD_REQUEST_METHOD = 'HEAD';
const SET_COOKIE_HEADER = 'set-cookie';
const REQUEST_CLIENT_CLOSED_CODE = 'request_client_closed';
const UNSUPPORTED_CONCURRENCY_CODE = 'unsupported_concurrency';
const UNFINISHED_CHILD_WORK_CODE = 'unfinished_child_work';
const CALL_SETTLE_MICROTASK_TURNS = 8;
const BODY_FORBIDDEN_STATUSES = new Set([101, 204, 205, 304]);
const HTTP_STATUS = Object.freeze({NOT_FOUND: 404, OK: 200});
const JSON_HEADERS = Object.freeze([Object.freeze(['content-type', 'application/json'])]);
const UNKNOWN_HANDLER_CODE = 'unknown_handler_id';
const UNKNOWN_OPERATION_CODE = 'unknown_operation_id';
const ROUTE_NOT_FOUND_CODE = 'route_not_found';
const UNDECLARED_OPERATION_CODE = 'undeclared_operation';
const INVALID_ARGUMENTS_CODE = 'invalid_arguments';
const FANOUT_BINDING_SENTINEL = 'lagrange--call--fan-out';
const CALL_BINDING_INFIX = '--call--';
const CAMEL_TO_KEBAB_BOUNDARY = /([a-z0-9])([A-Z])/gu;
const KEBAB_BOUNDARY_REPLACEMENT = '$1-$2';
const CELL_VALUE_TAG = Object.freeze({INTEGER: 'integer', NULL: 'null-value'});

function generatedCallBindingName(serviceName, operationId) {
  const kebabId = operationId
    .replace(CAMEL_TO_KEBAB_BOUNDARY, KEBAB_BOUNDARY_REPLACEMENT)
    .toLowerCase();
  return \`\${serviceName}\${CALL_BINDING_INFIX}\${kebabId}\`;
}

function decodeBase64Bytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function encodeBase64Bytes(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

const OPERATION_ID_BY_DESCRIPTOR = (() => {
  const byDescriptor = new Map();
  for (const [operationId, descriptor] of Object.entries(service.operations || {})) {
    if (descriptor?.kind !== AUTHORING_DESCRIPTOR_KIND.DISTRIBUTED_OPERATION) {
      continue;
    }
    byDescriptor.set(descriptor, operationId);
  }
  return byDescriptor;
})();

const HANDLER_TABLE = (() => {
  const table = new Map();
  for (const [handlerId, handler] of Object.entries(service.handlers || {})) {
    if (handler?.kind !== AUTHORING_DESCRIPTOR_KIND.REQUEST_HANDLER) continue;
    table.set(handlerId, handler);
  }
  return table;
})();

const OPERATION_TABLE = new Map(OPERATION_ID_BY_DESCRIPTOR
  .entries()
  .map(([descriptor, operationId]) => [operationId, descriptor]));

function typedRefusal(code, id) {
  return JSON.stringify({code, id});
}

function jsonResponse(value, status = HTTP_STATUS.OK) {
  return {
    body: JSON.stringify(value),
    headers: JSON_HEADERS,
    status,
  };
}

function resolveBindingNameForOperationRef(operationRef, declaredSet) {
  if (typeof operationRef === 'string') {
    if (OPERATION_TABLE.has(operationRef)) {
      return generatedCallBindingName(service.name, operationRef);
    }
    return operationRef;
  }
  const operationId = OPERATION_ID_BY_DESCRIPTOR.get(operationRef);
  if (!operationId || (declaredSet && !declaredSet.has(operationRef))) {
    throw new Error(UNDECLARED_OPERATION_CODE);
  }
  return generatedCallBindingName(service.name, operationId);
}

function normalizeFanOutBranches(branches, declaredSet) {
  if (!Array.isArray(branches) || branches.length === 0) {
    throw createClientError(
      INVALID_ARGUMENTS_CODE,
      'Fan-out requires a non-empty array of branch specifications',
    );
  }
  return branches.map((branch, idx) => {
    const ref = branch?.target ?? branch?.operation ?? branch?.binding ?? branch?.name;
    const bindingName = resolveBindingNameForOperationRef(ref, declaredSet);
    const rawArgs = branch?.arguments !== undefined ?
      branch.arguments :
      (branch?.args !== undefined ? branch.args : {});
    return {
      argumentsJson: typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs),
      branchId: typeof branch?.branchId === 'string' && branch.branchId.length > 0 ?
        branch.branchId :
        \`branch-\${idx + 1}\`,
      deadlineMs: branch?.deadlineMs ?? null,
      name: bindingName,
    };
  });
}

function decodeFanOutResponse(rawResponse, options) {
  const parsed = JSON.parse(rawResponse);
  const results = Array.isArray(parsed?.results) ? parsed.results : [];
  if (options?.withTrace === true) {
    return {
      fanOutGroupId: parsed?.fanOutGroupId ?? null,
      results,
      trace: parsed?.trace ?? null,
    };
  }
  if (parsed?.trace) {
    Object.defineProperty(results, 'trace', {
      configurable: false, enumerable: false, value: parsed.trace, writable: false,
    });
  }
  return results;
}

function createHandlerContext(handler) {
  const declared = new Set(handler.calls);
  return {
    call(operationRef, callArguments) {
      const bindingName = resolveBindingNameForOperationRef(
        operationRef,
        declared,
      );
      return JSON.parse(
        callBinding(bindingName, JSON.stringify(callArguments)),
      );
    },
    fanOut(branches, options = {}) {
      const normalizedBranches = normalizeFanOutBranches(branches, declared);
      const rawResponse = callBinding(
        FANOUT_BINDING_SENTINEL,
        JSON.stringify({
          __lagrangeFanOut: true,
          branches: normalizedBranches,
          deadlineMs: options?.deadlineMs ?? null,
          maxConcurrency: options?.maxConcurrency ?? null,
        }),
      );
      return decodeFanOutResponse(rawResponse, options);
    },
    json: jsonResponse,
  };
}

function createClientError(code, message, retryable = false, payload = null) {
  const wrapped = new Error(message);
  wrapped.code = code;
  wrapped.retryable = Boolean(retryable);
  wrapped.payload = payload ?? {
    code,
    message,
    retryable: Boolean(retryable),
  };
  return wrapped;
}

function createFetchEnv(envelope, abortSignal) {
  let closed = false;
  let concurrencyViolated = false;
  let inFlightCalls = 0;
  const runClientHostTurn = async (executeHostCall) => {
    if (closed) {
      throw createClientError(
        REQUEST_CLIENT_CLOSED_CODE,
        'Request-scoped client is closed after handler completion',
      );
    }
    if (inFlightCalls > 0 || concurrencyViolated) {
      concurrencyViolated = true;
      throw createClientError(
        UNSUPPORTED_CONCURRENCY_CODE,
        'Concurrent Lagrange client calls are not supported',
      );
    }
    inFlightCalls += 1;
    try {
      for (let turn = 0; turn < CALL_SETTLE_MICROTASK_TURNS; turn += 1) {
        await Promise.resolve();
      }
      if (concurrencyViolated) {
        throw createClientError(
          UNSUPPORTED_CONCURRENCY_CODE,
          'Concurrent Lagrange client calls are not supported',
        );
      }
      if (closed) {
        throw createClientError(
          REQUEST_CLIENT_CLOSED_CODE,
          'Request-scoped client is closed after handler completion',
        );
      }
      return executeHostCall();
    } catch (caught) {
      if (caught?.code === REQUEST_CLIENT_CLOSED_CODE ||
          caught?.code === UNSUPPORTED_CONCURRENCY_CODE ||
          caught?.code === UNDECLARED_OPERATION_CODE ||
          caught?.code === INVALID_ARGUMENTS_CODE) {
        throw caught;
      }
      const payload = caught?.payload;
      throw createClientError(
        payload?.code ?? caught?.code ?? null,
        payload?.message ?? String(caught?.message ?? caught),
        payload?.retryable ?? caught?.retryable,
        payload ?? null,
      );
    } finally {
      inFlightCalls -= 1;
    }
  };
  const callOperation = async (operationRef, callArguments = {}) => {
    const bindingName = resolveBindingNameForOperationRef(operationRef, null);
    return runClientHostTurn(() => JSON.parse(
      callBinding(bindingName, JSON.stringify(callArguments)),
    ));
  };
  const fanOutOperation = async (branches, options = {}) => {
    const normalizedBranches = normalizeFanOutBranches(branches, null);
    return runClientHostTurn(() => {
      const rawResponse = callBinding(
        FANOUT_BINDING_SENTINEL,
        JSON.stringify({
          __lagrangeFanOut: true,
          branches: normalizedBranches,
          deadlineMs: options?.deadlineMs ?? null,
          maxConcurrency: options?.maxConcurrency ?? null,
        }),
      );
      return decodeFanOutResponse(rawResponse, options);
    });
  };
  const closeClient = (suppressUnfinishedError = false) => {
    const pending = inFlightCalls;
    closed = true;
    if (!suppressUnfinishedError && !concurrencyViolated && pending > 0) {
      throw createClientError(
        UNFINISHED_CHILD_WORK_CODE,
        'Request handler returned with unfinished child work',
      );
    }
  };
  const env = Object.freeze({
    call: callOperation,
    deadlineMs: envelope.deadlineMs ?? null,
    fanOut: fanOutOperation,
    lagrange: Object.freeze({
      call: callOperation,
      fanOut: fanOutOperation,
    }),
    principal: envelope.principal ?? null,
    roles: Object.freeze([...(envelope.roles || [])]),
    signal: abortSignal ?? null,
    tenantId: envelope.tenantId ?? null,
  });
  return {closeClient, env};
}

function toWebRequest(envelope, abortSignal) {
  const method = envelope.method || DEFAULT_REQUEST_METHOD;
  const url = envelope.url ||
    \`\${DEFAULT_REQUEST_ORIGIN}\${envelope.path || DEFAULT_REQUEST_PATH}\`;
  const headers = new Headers();
  for (const [name, value] of envelope.headers || []) {
    headers.append(name, value);
  }
  let body;
  if (method !== DEFAULT_REQUEST_METHOD && method !== HEAD_REQUEST_METHOD) {
    if (typeof envelope.bodyBase64 === 'string') {
      body = decodeBase64Bytes(envelope.bodyBase64);
    } else if (typeof envelope.body === 'string') {
      body = new TextEncoder().encode(envelope.body);
    }
  }
  const init = {body, headers, method};
  if (abortSignal) init.signal = abortSignal;
  return new Request(url, init);
}

async function fromWebResponse(response, requestMethod) {
  const rawBytes = new Uint8Array(await response.arrayBuffer());
  const isBodyForbidden =
    requestMethod === HEAD_REQUEST_METHOD ||
    BODY_FORBIDDEN_STATUSES.has(response.status);
  const responseBytes = isBodyForbidden ? new Uint8Array(0) : rawBytes;
  const headers = [];
  const setCookies = typeof response.headers.getSetCookie === 'function' ?
    response.headers.getSetCookie() :
    [];
  for (const cookie of setCookies) {
    headers.push([SET_COOKIE_HEADER, cookie]);
  }
  for (const [name, value] of response.headers.entries()) {
    if (name.toLowerCase() === SET_COOKIE_HEADER && setCookies.length > 0) {
      continue;
    }
    headers.push([name, value]);
  }
  return {
    body: new TextDecoder().decode(responseBytes),
    bodyBase64: encodeBase64Bytes(responseBytes),
    headers,
    status: response.status,
  };
}

export async function handleRequest(handlerId, requestJson) {
  if (handlerId === FETCH_HANDLER_ID && typeof service.fetch === 'function') {
    const envelope = JSON.parse(requestJson);
    const abortController = typeof AbortController === 'function' ?
      new AbortController() :
      null;
    const abortSignal = abortController ? abortController.signal : null;
    const webRequest = toWebRequest(envelope, abortSignal);
    const {closeClient, env} = createFetchEnv(envelope, abortSignal);
    let response;
    try {
      response = await service.fetch(webRequest, env);
    } catch (error) {
      closeClient(true);
      throw error;
    }
    try {
      closeClient(false);
    } catch (unfinishedError) {
      return JSON.stringify({
        code: unfinishedError.code,
        message: unfinishedError.message,
      });
    }
    return JSON.stringify(await fromWebResponse(response, webRequest.method));
  }
  const handler = HANDLER_TABLE.get(handlerId);
  if (!handler) return typedRefusal(UNKNOWN_HANDLER_CODE, handlerId);
  const request = JSON.parse(requestJson);
  return JSON.stringify(
    await handler.handle(request, createHandlerContext(handler)),
  );
}

function plainColumnValue(value) {
  if (value.tag === CELL_VALUE_TAG.NULL) return null;
  if (value.tag === CELL_VALUE_TAG.INTEGER) return Number(value.val);
  return value.val;
}

function plainRow(row) {
  const record = {};
  for (const column of row.columns) {
    record[column.name] = plainColumnValue(column.val);
  }
  return record;
}

${renderGuestCanonicalPartialCodecSource()}

function emitFinishEntries(entries, emitFn, alreadyEmitted) {
  if (alreadyEmitted || !Array.isArray(entries)) return;
  for (const entry of entries) {
    if (Array.isArray(entry)) {
      emitFn(entry[0], entry[1]);
    } else if (entry && typeof entry === 'object') {
      const groupKey = 'groupKey' in entry ? entry.groupKey : entry.key;
      const partial = 'partial' in entry ? entry.partial : entry.value;
      emitFn(groupKey, partial);
    }
  }
}

function encodingCallBounded(bindingName, callArguments = {}) {
  const resolvedName = resolveBindingNameForOperationRef(bindingName, null);
  const rawArgs = typeof callArguments === 'string' ?
    callArguments : JSON.stringify(callArguments ?? {});
  return JSON.parse(callBounded(resolvedName, rawArgs));
}

function encodingCallFanOut(branches, options = {}) {
  const normalizedBranches = normalizeFanOutBranches(branches, null);
  const rawResponse = callBounded(FANOUT_BINDING_SENTINEL, JSON.stringify({
    __lagrangeFanOut: true,
    branches: normalizedBranches,
    deadlineMs: options?.deadlineMs ?? null,
    maxConcurrency: options?.maxConcurrency ?? null,
  }));
  return decodeFanOutResponse(rawResponse, options);
}

function createCallCellRunContext(emitFn) {
  return {
    callBounded: encodingCallBounded,
    callFanOut: encodingCallFanOut,
    emit: emitFn,
  };
}

function executePagedStepEnvelope(operation, rows, stepSpec, userArgs, encodingEmit, didEmit) {
  const hasAccumulator = typeof operation.init === 'function' &&
    typeof operation.step === 'function' && typeof operation.finish === 'function';
  if (!hasAccumulator) {
    if (stepSpec.requireAccumulator === true || stepSpec.isFinalPage === false) {
      throw new Error('UNSUPPORTED_ACCUMULATOR_OPERATION');
    }
    const outcome = operation.run(rows, userArgs, createCallCellRunContext(encodingEmit));
    return encodeCanonicalPartialValue({
      __lagrangePagedOutcome: 'finished',
      outcome: outcome === undefined ? null : outcome,
      stateJson: 'null',
    });
  }
  const stateSchema = operation.stateSchema;
  let state;
  if (stepSpec.pageIndex === 0 || stepSpec.stateJson === null || stepSpec.stateJson === undefined) {
    state = operation.init(userArgs);
    encodeCanonicalPartialValue(state, {schema: stateSchema});
  } else {
    state = decodeCanonicalPartialValue(stepSpec.stateJson, {schema: stateSchema});
  }
  if (rows.length > 0) state = operation.step(state, rows, userArgs);
  const nextStateJson = encodeCanonicalPartialValue(state, {schema: stateSchema});
  state = decodeCanonicalPartialValue(nextStateJson, {schema: stateSchema});
  if (stepSpec.isFinalPage === true) {
    const finishOutcome = operation.finish(state, userArgs, createCallCellRunContext(encodingEmit));
    emitFinishEntries(finishOutcome, encodingEmit, didEmit());
    return encodeCanonicalPartialValue({__lagrangePagedOutcome: 'finished', stateJson: nextStateJson});
  }
  if (didEmit()) throw new Error('UNFINISHED_SHARD_EMIT_FORBIDDEN');
  return encodeCanonicalPartialValue({__lagrangePagedOutcome: 'stepped', stateJson: nextStateJson});
}

function executePagedShardBatchEnvelope(operation, rows, batchSpec, userArgs) {
  const shardPages = Array.isArray(batchSpec.shardPages) ? batchSpec.shardPages : null;
  const shardPageLengths = Array.isArray(batchSpec.shardPageLengths) ?
    batchSpec.shardPageLengths :
    (shardPages ? shardPages.map((pages) => pages.map((p) => p.length)) : []);
  const stateSchema = operation.stateSchema;
  const partialSchema = operation.partialSchema;
  const shardOutcomes = [];
  const decodedPairs = [];
  let rowOffset = 0;
  for (let s = 0; s < shardPageLengths.length; s += 1) {
    const pageLengths = shardPageLengths[s];
    const pageOutcomes = [];
    let state = operation.init(userArgs);
    for (let pageIndex = 0; pageIndex < pageLengths.length; pageIndex += 1) {
      const pageLen = pageLengths[pageIndex];
      const pageRows = shardPages ?
        shardPages[s][pageIndex] :
        rows.slice(rowOffset, rowOffset + pageLen);
      rowOffset += pageLen;
      if (pageRows.length > 0) state = operation.step(state, pageRows, userArgs);
      const nextStateJson = encodeCanonicalPartialValue(state, {schema: stateSchema});
      const isFinalPage = pageIndex + 1 >= pageLengths.length;
      if (isFinalPage) {
        let pageEmittedCount = 0;
        const shardEmit = (key, partial) => {
          pageEmittedCount += 1;
          const encodedKey = encodeCanonicalGroupKey(key);
          const encodedPartial = encodeCanonicalPartialValue(partial, {schema: partialSchema});
          decodedPairs.push(Object.freeze([String(key), partial]));
          return emit(encodedKey, encodedPartial);
        };
        const finishOutcome = operation.finish(
          state, userArgs, createCallCellRunContext(shardEmit));
        emitFinishEntries(finishOutcome, shardEmit, pageEmittedCount > 0);
      }
      pageOutcomes.push(JSON.stringify({
        __lagrangePagedOutcome: isFinalPage ? 'finished' : 'stepped',
        stateJson: nextStateJson,
      }));
    }
    shardOutcomes.push(pageOutcomes);
  }
  let reducedJson = null;
  if (batchSpec.reduceInPlace === true) {
    const reduced = operation.reduce(Object.freeze(decodedPairs), userArgs);
    reducedJson = encodeCanonicalPartialValue(reduced);
  }
  return JSON.stringify({
    __lagrangePagedShardBatchOutcome: 'finished',
    reducedJson,
    shardOutcomes,
  });
}

export function run(operationId, batch, argumentsJson) {
  const operation = OPERATION_TABLE.get(operationId);
  if (!operation) return typedRefusal(UNKNOWN_OPERATION_CODE, operationId);
  const parsedArgs = JSON.parse(argumentsJson);
  if (parsedArgs && typeof parsedArgs === 'object' && parsedArgs.__lagrangePagedShardBatch) {
    const rows = batch.length > 0 ? batch.map(plainRow) : [];
    return executePagedShardBatchEnvelope(
      operation, rows, parsedArgs.__lagrangePagedShardBatch, parsedArgs.arguments,
    );
  }
  const rows = batch.map(plainRow);
  const schema = operation.partialSchema;
  let emittedCount = 0;
  const encodingEmit = (key, partial) => {
    emittedCount += 1;
    return emit(
      encodeCanonicalGroupKey(key),
      encodeCanonicalPartialValue(partial, {schema}),
    );
  };
  if (parsedArgs && typeof parsedArgs === 'object' && parsedArgs.__lagrangePagedStep) {
    return executePagedStepEnvelope(
      operation, rows, parsedArgs.__lagrangePagedStep, parsedArgs.arguments,
      encodingEmit, () => emittedCount > 0,
    );
  }
  if (typeof operation.init === 'function' &&
      typeof operation.step === 'function' &&
      typeof operation.finish === 'function') {
    const stateSchema = operation.stateSchema;
    let state = operation.init(parsedArgs);
    encodeCanonicalPartialValue(state, {schema: stateSchema});
    if (rows.length > 0) state = operation.step(state, rows, parsedArgs);
    const nextStateJson = encodeCanonicalPartialValue(state, {schema: stateSchema});
    state = decodeCanonicalPartialValue(nextStateJson, {schema: stateSchema});
    const finishOutcome = operation.finish(
      state, parsedArgs, createCallCellRunContext(encodingEmit));
    emitFinishEntries(finishOutcome, encodingEmit, emittedCount > 0);
    return encodeCanonicalPartialValue(
      finishOutcome === undefined ? null : finishOutcome,
    );
  }
  const outcome = operation.run(rows, parsedArgs, createCallCellRunContext(encodingEmit));
  return encodeCanonicalPartialValue(outcome === undefined ? null : outcome);
}

export function reduce(operationId, partials, argumentsJson) {
  const operation = OPERATION_TABLE.get(operationId);
  if (!operation) return typedRefusal(UNKNOWN_OPERATION_CODE, operationId);
  const schema = operation.partialSchema;
  const decoded = partials.map(([key, partialJson]) => Object.freeze([
    decodeCanonicalGroupKey(key),
    decodeCanonicalPartialValue(partialJson, {schema}),
  ]));
  const reduced = operation.reduce(
    Object.freeze(decoded), JSON.parse(argumentsJson),
  );
  return encodeCanonicalPartialValue(reduced);
}
`;
}

/**
 * Emit the generated component entry for a service module.
 * @param {object} params
 * @param {string} params.moduleSpecifier - import specifier the entry
 *   uses for the developer's lagrange.service.js (typically './lagrange.service.js').
 * @param {string} params.outputPath - on-disk entry path to write.
 * @param {string} [params.world] - target world ('service-cell' default,
 *   or 'service-cell-v2' for the id-keyed generic-dispatch entry).
 * @return {Promise<{outputPath: string, bytes: number}>}
 */
async function emitServiceEntry({moduleSpecifier, outputPath, world}) {
  const source = world === ENTRY_WORLD.SERVICE_CELL_V2 ?
    entrySourceV2(moduleSpecifier) :
    entrySource(moduleSpecifier);
  await mkdir(path.dirname(outputPath), {recursive: true});
  await writeFile(outputPath, source, EMITTED_FILE_MODE);
  return Object.freeze({
    bytes: Buffer.byteLength(source, EMITTED_FILE_MODE),
    outputPath,
  });
}

export {emitServiceEntry};
