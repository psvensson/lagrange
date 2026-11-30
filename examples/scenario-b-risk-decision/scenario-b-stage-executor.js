/**
 * Scenario B (`tidb-distributed-risk-decision`) stage execution owner.
 *
 * Executes each stage's multi-shard retained read-view paging (or external SQL
 * stage query paging) and dispatches the stage's local shard page sequences +
 * in-place partial reduction to the compiled `service-cell-v2` WASM `call-cell`
 * worker in a single batched component invocation while preserving full
 * `executePagedShardSlot` progress-tracker commits and `STAGE_PARTIAL_SCHEMA`
 * partial validation.
 */

import {toCellBatch} from '../../src/runtime/call-cell-value-mapping.js';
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
import {STAGE_PARTIAL_SCHEMA} from './scenario-b-service-compiler.js';

const RUN_EXPORT = 'run';
const REDUCE_EXPORT = 'reduce';
const DEFAULT_PAGE_BYTE_BOUND = 65536;

const EXTERNAL_ROW_NUMERIC_KEYS = Object.freeze([
  'amount_cents',
  'risk_points',
  'flagged',
  'cross_entity_alert',
  'chargeback_flag',
  'failed_auth_count',
  'payload_checksum',
  'byte_size',
]);

function normalizeExternalStageRow(row) {
  if (!row || typeof row !== 'object') return row;
  const out = {...row};
  for (const key of EXTERNAL_ROW_NUMERIC_KEYS) {
    if (out[key] !== undefined && out[key] !== null) {
      out[key] = Number(out[key]);
    }
  }
  return out;
}

function validateAndCollectEmittedPartials(rawPartials, collectedPartials) {
  for (const [key, partialJson] of rawPartials || []) {
    const decodedPartial = decodeCanonicalPartialValue(partialJson, {
      schema: STAGE_PARTIAL_SCHEMA,
    });
    validateValueAgainstSchema(decodedPartial, STAGE_PARTIAL_SCHEMA);
    collectedPartials.push([key, partialJson]);
  }
}

function parseBatchedStageOutcome(runOut) {
  const rawValue = typeof runOut === 'object' && runOut !== null && 'value' in runOut ?
    runOut.value :
    runOut;
  if (typeof rawValue !== 'string') return null;
  const parsed = JSON.parse(rawValue);
  const inner = parsed?.value && typeof parsed.value === 'object' ?
    parsed.value :
    parsed;
  if (inner?.__lagrangePagedShardBatchOutcome !== 'finished') {
    return null;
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
  callContextBag,
  callRuntime,
  callServiceId,
  collectedPartials,
  operationId,
  rawArgs,
  shardPages,
}) {
  const batchArgsJson = JSON.stringify({
    __lagrangePagedShardBatch: {
      reduceInPlace: true,
      requireAccumulator: true,
      shardPages,
    },
    arguments: rawArgs,
  });
  const runOut = await callRuntime.invoke(
    callServiceId,
    [operationId, [], batchArgsJson],
    () => [],
    () => {},
    () => {},
    {callContext: callContextBag, exportName: RUN_EXPORT},
  );
  validateAndCollectEmittedPartials(runOut.partials, collectedPartials);
  return parseBatchedStageOutcome(runOut);
}

function extractValidExternalRows(rawResult) {
  const rawRows = Array.isArray(rawResult?.rows) ?
    rawResult.rows :
    (Array.isArray(rawResult) ? rawResult : null);
  if (!Array.isArray(rawRows)) return null;
  if (rawRows.length > 0 && rawRows[0]?.event_id === undefined) return null;
  return rawRows;
}

async function executeExternalSqlPagedStage({
  callContextBag,
  callRuntime,
  callServiceId,
  collectedPartials,
  descriptor,
  entityId,
  executeStageSql,
  pageRowBound,
  partitionsExecuted,
  rawArgs,
  shardCount,
  slotIndex,
}) {
  const rawResult = await executeStageSql(
    slotIndex,
    descriptor.selectorSql,
    [entityId],
    descriptor,
  );
  const rawRows = extractValidExternalRows(rawResult);
  if (rawRows === null) return null;

  const shardBuckets = Array.from({length: shardCount}, () => []);
  for (let i = 0; i < rawRows.length; i += 1) {
    shardBuckets[i % shardCount].push(normalizeExternalStageRow(rawRows[i]));
  }
  const shardPages = [];
  let pagesReadTotal = 0;

  for (let s = 0; s < shardCount; s += 1) {
    partitionsExecuted.push(`${descriptor.tableName}-p${s + 1}`);
    const bucket = shardBuckets[s];
    const pageTotal = Math.max(1, Math.ceil(bucket.length / pageRowBound));
    const pagesForShard = [];
    for (let pageIndex = 0; pageIndex < pageTotal; pageIndex += 1) {
      const slice = bucket.slice(
        pageIndex * pageRowBound,
        (pageIndex + 1) * pageRowBound,
      );
      const cellPage = toCellBatch(slice, pageRowBound);
      pagesForShard.push(cellPage.map(plainRowFromCellRow));
      pagesReadTotal += 1;
    }
    shardPages.push(pagesForShard);
  }

  const batchOutcome = await invokeBatchedShardStage({
    callContextBag,
    callRuntime,
    callServiceId,
    collectedPartials,
    operationId: descriptor.operationId,
    rawArgs,
    shardPages,
  });
  return {
    pagesReadTotal,
    reducedResultString: batchOutcome?.reducedJson ?? null,
  };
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
  readViewManager.releaseReadView(activeReadViewId);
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
  boundParams,
  callContextBag,
  callRuntime,
  callServiceId,
  collectedPartials,
  descriptor,
  invocationId,
  normalizedParams,
  pageRowBound,
  partitionsExecuted,
  rawArgs,
  readViewManager,
  shardPartitionServices,
}) {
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
    callContextBag,
    callRuntime,
    callServiceId,
    collectedPartials,
    operationId: descriptor.operationId,
    rawArgs,
    shardPages,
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
    reducedResultString: batchOutcome?.reducedJson ?? null,
  };
}

async function resolveStageReducedResultString({
  argumentsJson,
  callContextBag,
  callRuntime,
  callServiceId,
  collectedPartials,
  descriptor,
  preReducedString,
}) {
  if (typeof preReducedString === 'string') {
    return preReducedString;
  }
  const reduceOut = await callRuntime.invoke(
    callServiceId,
    [descriptor.operationId, collectedPartials, argumentsJson],
    () => [],
    () => {},
    () => {},
    {callContext: callContextBag, exportName: REDUCE_EXPORT},
  );
  const rawReduced = typeof reduceOut === 'object' && reduceOut !== null && 'value' in reduceOut ?
    reduceOut.value :
    reduceOut;
  return typeof rawReduced === 'string' ? rawReduced : JSON.stringify(rawReduced);
}

async function executePagedStageCall({
  argumentsJson,
  callRuntime,
  callServiceId,
  descriptor,
  executeStageSql,
  invocationId,
  pageRowBound,
  readViewManager,
  shardCount,
  shardPartitionServices,
  slotIndex = 0,
  stageBarrierDelayMs,
  stageExecutions,
}) {
  const startedAtMs = Date.now();
  if (stageBarrierDelayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, stageBarrierDelayMs));
  }
  const rawArgs = JSON.parse(argumentsJson);
  const normalizedParams = normalizeCallSelectorInvocationParameters({
    argumentsJson,
    parameterSchema: descriptor.paramSchema,
  });
  const boundParams = normalizedParams.boundParameters;
  const entityId = boundParams[0]?.value ?? rawArgs[descriptor.entityIdField];
  const callContextBag = {
    emitBudget: 64,
    emitBufferBytes: DEFAULT_PAGE_BYTE_BOUND,
    nestedCallBudget: 0,
    onCallBounded: false,
  };
  const collectedPartials = [];
  const partitionsExecuted = [];
  let stageOutcome = null;

  if (typeof executeStageSql === 'function') {
    stageOutcome = await executeExternalSqlPagedStage({
      callContextBag,
      callRuntime,
      callServiceId,
      collectedPartials,
      descriptor,
      entityId,
      executeStageSql,
      pageRowBound,
      partitionsExecuted,
      rawArgs,
      shardCount,
      slotIndex,
    });
  }
  if (stageOutcome === null) {
    stageOutcome = await executeSqliteShardsPagedStage({
      argumentsJson,
      boundParams,
      callContextBag,
      callRuntime,
      callServiceId,
      collectedPartials,
      descriptor,
      invocationId,
      normalizedParams,
      pageRowBound,
      partitionsExecuted,
      rawArgs,
      readViewManager,
      shardPartitionServices,
    });
  }

  const resultString = await resolveStageReducedResultString({
    argumentsJson,
    callContextBag,
    callRuntime,
    callServiceId,
    collectedPartials,
    descriptor,
    preReducedString: stageOutcome.reducedResultString,
  });
  const completedAtMs = Date.now();
  stageExecutions.push(Object.freeze({
    bindingName: descriptor.bindingName,
    childInvocationId: invocationId,
    completedAtMs,
    endedAtMs: completedAtMs,
    entityId,
    nodeId: descriptor.nodeId,
    operationId: descriptor.operationId,
    pagesReadTotal: stageOutcome.pagesReadTotal,
    partialCount: collectedPartials.length,
    partitionsExecuted: Object.freeze(partitionsExecuted),
    serviceName: descriptor.serviceName,
    slotIndex,
    stageName: descriptor.stageName,
    startedAtMs,
  }));
  return resultString;
}

export {
  REDUCE_EXPORT,
  RUN_EXPORT,
  executePagedStageCall,
};
