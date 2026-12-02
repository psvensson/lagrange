/**
 * Scenario B (`tidb-distributed-risk-decision`) stage execution owner.
 *
 * Executes each stage's multi-shard retained read-view paging through one
 * canonical path: `executeSqliteShardsPagedStage` acquires a retained read view
 * per local shard from `readViewManager`, reads all bounded pages per shard,
 * dispatches the stage's local shard page sequences + in-place partial
 * reduction to the compiled `service-cell-v2` WASM `call-cell` worker in a
 * single batched component invocation (`__lagrangePagedShardBatch`), validates
 * emitted partials against `STAGE_PARTIAL_SCHEMA`, and commits every page
 * transition and shard finish to `createPagedShardProgressTracker` via
 * `executePagedShardSlot`.
 */

import {performance} from 'node:perf_hooks';
import {
  decodeCanonicalPartialValue,
  validateValueAgainstSchema,
} from '../../src/service/call-canonical-partial-codec.js';
import {CALL_CELL_PARTIAL_KEY_PREFIX} from '../../src/service/call-cell-routing-contract.js';
import {
  normalizeCallSelectorInvocationParameters,
} from '../../src/service/call-selector-parameter-contract.js';
import {
  createPagedShardProgressTracker,
  executePagedShardSlot,
} from '../../src/service/call-shard-paged-execution.js';
import {
  STAGE_PARTIAL_SCHEMA,
} from './scenario-b-service-compiler.js';

const RUN_EXPORT = 'run';
const DEFAULT_PAGE_BYTE_BOUND = 65536;

function validateAndCollectEmittedPartials(rawPartials, collectedPartials) {
  for (const [key, partialJson] of rawPartials || []) {
    const decodedPartial = decodeCanonicalPartialValue(partialJson, {
      schema: STAGE_PARTIAL_SCHEMA,
    });
    validateValueAgainstSchema(decodedPartial, STAGE_PARTIAL_SCHEMA);
    collectedPartials.push([key, partialJson]);
  }
}

function assertStageStorageCollaborators(readViewManager, shardPartitionServices) {
  if (!readViewManager ||
      typeof readViewManager.acquireReadView !== 'function' ||
      typeof readViewManager.readPage !== 'function' ||
      typeof readViewManager.releaseReadView !== 'function') {
    throw new Error('executePagedStageCall requires a valid readViewManager');
  }
  if (!Array.isArray(shardPartitionServices) || shardPartitionServices.length === 0) {
    throw new Error('executePagedStageCall requires non-empty shardPartitionServices');
  }
}

function parseBatchedStageOutcome(runOut) {
  const rawValue = typeof runOut === 'object' && runOut !== null && 'value' in runOut ?
    runOut.value :
    runOut;
  if (typeof rawValue !== 'string') {
    throw new Error('Batched shard stage invocation returned non-string outcome');
  }
  const parsed = JSON.parse(rawValue);
  const inner = parsed?.value && typeof parsed.value === 'object' ?
    parsed.value :
    parsed;
  if (inner?.__lagrangePagedShardBatchOutcome !== 'finished') {
    throw new Error(
      `Unexpected batched shard stage outcome: ${String(inner?.__lagrangePagedShardBatchOutcome)}`,
    );
  }
  if (typeof inner.reducedJson !== 'string') {
    throw new Error('Batched shard stage outcome missing in-place reducedJson');
  }
  return inner;
}

function plainRowFromCellRow(cellRow) {
  if (!cellRow || !Array.isArray(cellRow.columns)) return cellRow;
  const record = {};
  for (const col of cellRow.columns) {
    const v = col.val;
    if (!v || v.tag === 'null-value') {
      record[col.name] = null;
    } else if (v.tag === 'integer') {
      record[col.name] = Number(v.val);
    } else {
      record[col.name] = v.val;
    }
  }
  return record;
}

async function invokeBatchedShardStage({
  bindingCallDelegate = null,
  callContextBag,
  callRuntime,
  callServiceId,
  collectedPartials,
  deadlineMs = null,
  operationId,
  rawArgs,
  shardPages,
  signal = null,
}) {
  const batchArgsJson = JSON.stringify({
    __lagrangePagedShardBatch: {
      reduceInPlace: true,
      requireAccumulator: true,
      shardPages,
    },
    arguments: rawArgs,
  });
  const invokeOptions = {
    ...(typeof bindingCallDelegate === 'function' ? {
      bindingCallDelegate,
      maxHostCalls: callContextBag.nestedCallBudget,
    } : {}),
    callContext: callContextBag,
    ...(Number.isFinite(deadlineMs) ? {deadlineMs} : {}),
    exportName: RUN_EXPORT,
    ...(signal instanceof globalThis.AbortSignal ? {signal} : {}),
  };
  const runOut = await callRuntime.invoke(
    callServiceId,
    [operationId, [], batchArgsJson],
    () => [],
    () => {},
    () => {},
    invokeOptions,
  );
  validateAndCollectEmittedPartials(runOut.partials, collectedPartials);
  return parseBatchedStageOutcome(runOut);
}

async function readShardRetainedViewPages({
  boundParams,
  descriptor,
  pageRowBound,
  partitionId,
  partitionService,
  readViewManager,
  slotInvocationId,
}) {
  const acquired = await readViewManager.acquireReadView({
    attemptId: 'attempt-1',
    boundParameters: boundParams,
    deadlineMs: Date.now() + 30000,
    invocationId: slotInvocationId,
    keyColumns: ['event_id'],
    partitionId,
    partitionService,
    partitionVersion: 1,
    statement: descriptor.selectorSql,
  });
  const activeReadViewId = acquired.readViewId;
  const pages = [];
  let pageCursor = null;
  let pageIndex = 0;
  let hasMore = true;
  try {
    while (hasMore) {
      const pageRead = readViewManager.readPage({
        boundParameters: boundParams,
        deadlineMs: Date.now() + 30000,
        keyColumns: ['event_id'],
        pageByteBound: DEFAULT_PAGE_BYTE_BOUND,
        pageCursor,
        pageIndex,
        pageRowBound,
        partitionVersion: 1,
        readViewId: activeReadViewId,
        statement: descriptor.selectorSql,
      });
      pages.push(pageRead);
      hasMore = Boolean(pageRead.pageMeta.hasMore);
      pageCursor = pageRead.pageMeta.nextCursor;
      pageIndex += 1;
    }
  } finally {
    readViewManager.releaseReadView(activeReadViewId);
  }
  return pages;
}

async function commitShardPagedSlotOutcome({
  argumentsJson,
  collectedPartials,
  descriptor,
  normalizedParams,
  pageOutcomes,
  pageRowBound,
  pages,
  partitionId,
  progressTracker,
  shardIndex,
  slotInvocationId,
}) {
  const replicaId = `${descriptor.callServiceId}-r${shardIndex + 1}`;
  const partialEntry = collectedPartials[shardIndex];
  const slotPartials = partialEntry ?
    [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}${partialEntry[0]}`, partial: partialEntry[1]}] :
    [];

  await executePagedShardSlot({
    dispatchPage: async (pageReq) => {
      const pageRead = pages[pageReq.pageIndex];
      const componentResult = pageOutcomes[pageReq.pageIndex];
      const isFinalPage = !pageRead.pageMeta.hasMore;
      return {
        componentResult,
        pageMeta: pageRead.pageMeta,
        partials: isFinalPage ? slotPartials : [],
        replicaId,
      };
    },
    limits: {pageByteBound: DEFAULT_PAGE_BYTE_BOUND, pageRowBound},
    progressTracker,
    request: {
      argumentsJson,
      attemptId: 'attempt-1',
      invocationId: slotInvocationId,
      name: descriptor.operationId,
      parametersDigest: normalizedParams.parametersDigest,
      resolution: {
        bindingVersionId: `bv-${descriptor.bindingName}`,
        handlerId: descriptor.operationId,
        replicaId,
        stateSchema: STAGE_PARTIAL_SCHEMA,
      },
      shard: {partitionId},
      slotId: shardIndex + 1,
    },
  });
}

async function executeSqliteShardsPagedStage({
  argumentsJson,
  bindingCallDelegate = null,
  boundParams,
  callContextBag,
  callRuntime,
  callServiceId,
  collectedPartials,
  deadlineMs = null,
  descriptor,
  invocationId,
  normalizedParams,
  pageRowBound,
  partitionsExecuted,
  rawArgs,
  readViewManager,
  shardPartitionServices,
  signal = null,
}) {
  assertStageStorageCollaborators(readViewManager, shardPartitionServices);
  const progressTracker = createPagedShardProgressTracker({
    coordinationTable: 'scenario_b_paged_progress',
    executeInternal: async () => ({changes: 1, rows: [], success: true}),
  });
  const shardPagesList = [];
  const shardPages = [];
  let pagesReadTotal = 0;

  for (let s = 0; s < shardPartitionServices.length; s += 1) {
    const partitionId = `${descriptor.tableName}-p${s + 1}`;
    partitionsExecuted.push(partitionId);
    const slotInvocationId = `${invocationId}-s${s + 1}`;
    const pages = await readShardRetainedViewPages({
      boundParams,
      descriptor,
      pageRowBound,
      partitionId,
      partitionService: shardPartitionServices[s],
      readViewManager,
      slotInvocationId,
    });
    shardPagesList.push({pages, partitionId, slotInvocationId});
    const pagesForShard = [];
    for (const pageRead of pages) {
      pagesForShard.push(pageRead.batch.map(plainRowFromCellRow));
      pagesReadTotal += 1;
    }
    shardPages.push(pagesForShard);
  }

  const batchOutcome = await invokeBatchedShardStage({
    bindingCallDelegate,
    callContextBag,
    callRuntime,
    callServiceId,
    collectedPartials,
    deadlineMs,
    operationId: descriptor.operationId,
    rawArgs,
    shardPages,
    signal,
  });

  for (let s = 0; s < shardPagesList.length; s += 1) {
    const {pages, partitionId, slotInvocationId} = shardPagesList[s];
    await commitShardPagedSlotOutcome({
      argumentsJson,
      collectedPartials,
      descriptor,
      normalizedParams,
      pageOutcomes: batchOutcome.shardOutcomes[s],
      pageRowBound,
      pages,
      partitionId,
      progressTracker,
      shardIndex: s,
      slotInvocationId,
    });
  }

  return {
    pagesReadTotal,
    reducedResultString: batchOutcome.reducedJson,
  };
}

function buildStageExecutionRecord(fields) {
  return Object.freeze({
    bindingName: fields.descriptor.bindingName,
    childInvocationId: fields.invocationId,
    completedAtMs: fields.completedAtMs,
    depth: fields.depth,
    emittedPartialBytes: fields.emittedPartialBytes,
    endedAtMs: fields.completedAtMs,
    entityId: fields.entityId,
    nodeId: fields.descriptor.nodeId,
    operationId: fields.descriptor.operationId,
    originCellWorld: fields.originCellWorld,
    pagesReadTotal: fields.pagesReadTotal,
    parentEntityId: fields.parentEntityId,
    parentInvocationId: fields.parentInvocationId,
    parentStage: fields.parentStage,
    partialCount: fields.partialCount,
    partitionsExecuted: Object.freeze(fields.partitionsExecuted),
    serviceName: fields.descriptor.serviceName,
    slotIndex: fields.slotIndex,
    stageName: fields.descriptor.stageName,
    startedAtMs: fields.startedAtMs,
    wireStageInvocationId: fields.wireStageInvocationId || `${fields.invocationId}#slot-1`,
  });
}

const STAGE_CALL_DEFAULTS = Object.freeze({
  bindingCallDelegate: null,
  deadlineMs: null,
  depth: 1,
  nestedCallBudget: 0,
  originCellWorld: 'request-cell',
  parentEntityId: null,
  parentInvocationId: null,
  parentStage: null,
  signal: null,
  slotIndex: 0,
  stageBarrierDelayMs: 0,
  stageExecutions: null,
  wireStageInvocationId: null,
});

function resolveStageCallOptions(params) {
  const out = {...STAGE_CALL_DEFAULTS};
  for (const key of Object.keys(STAGE_CALL_DEFAULTS)) {
    if (params[key] !== undefined) out[key] = params[key];
  }
  return out;
}

async function executePagedStageCall(params) {
  const {
    argumentsJson, callRuntime, callServiceId, descriptor,
    invocationId, pageRowBound, readViewManager, shardPartitionServices,
  } = params;
  const opts = resolveStageCallOptions(params);
  assertStageStorageCollaborators(readViewManager, shardPartitionServices);
  const startedAtMs = performance.now();
  if (opts.stageBarrierDelayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, opts.stageBarrierDelayMs));
  }
  const rawArgs = JSON.parse(argumentsJson);
  const normalizedParams = normalizeCallSelectorInvocationParameters({
    argumentsJson, parameterSchema: descriptor.paramSchema,
  });
  const boundParams = normalizedParams.boundParameters;
  const entityId = (boundParams[0] && boundParams[0].value) || rawArgs[descriptor.entityIdField];
  const allowNested = typeof opts.bindingCallDelegate === 'function' &&
    Number.isSafeInteger(opts.nestedCallBudget) && opts.nestedCallBudget > 0;
  const callContextBag = {
    emitBudget: 64,
    emitBufferBytes: DEFAULT_PAGE_BYTE_BOUND,
    nestedCallBudget: allowNested ? opts.nestedCallBudget : 0,
    onCallBounded: allowNested,
  };
  const collectedPartials = [];
  const partitionsExecuted = [];
  const stageOutcome = await executeSqliteShardsPagedStage({
    argumentsJson,
    bindingCallDelegate: allowNested ? opts.bindingCallDelegate : null,
    boundParams, callContextBag, callRuntime, callServiceId, collectedPartials,
    deadlineMs: opts.deadlineMs, descriptor, invocationId, normalizedParams,
    pageRowBound, partitionsExecuted, rawArgs, readViewManager,
    shardPartitionServices, signal: opts.signal,
  });
  const completedAtMs = performance.now();
  const emittedPartialBytes = collectedPartials.reduce(
    (sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry), 'utf8'), 0,
  );
  const executionRecord = buildStageExecutionRecord({
    completedAtMs, depth: opts.depth, descriptor, emittedPartialBytes, entityId,
    invocationId, originCellWorld: opts.originCellWorld,
    pagesReadTotal: stageOutcome.pagesReadTotal,
    parentEntityId: opts.parentEntityId,
    parentInvocationId: opts.parentInvocationId, parentStage: opts.parentStage,
    partialCount: collectedPartials.length, partitionsExecuted,
    slotIndex: opts.slotIndex, startedAtMs,
    wireStageInvocationId: opts.wireStageInvocationId,
  });
  if (Array.isArray(opts.stageExecutions)) opts.stageExecutions.push(executionRecord);
  return {
    emittedPartialBytes, entityId, executionRecord, partitionsExecuted,
    resultString: stageOutcome.reducedResultString,
  };
}

export {
  RUN_EXPORT,
  executePagedStageCall,
};
