/**
 * Scenario B (`tidb-distributed-risk-decision`) stage execution owner.
 *
 * Executes each stage's multi-shard retained read-view paging through one
 * canonical path: `executeSqliteShardsPagedStage` acquires a retained read view
 * per local shard from `readViewManager`, steps each page sequentially inside
 * `executePagedShardSlot` via the compiled `service-cell-v2` WASM `call-cell`
 * worker (`__lagrangePagedStep`), commits every page transition and shard
 * finish to `createPagedShardProgressTracker`, validates emitted partials
 * against `STAGE_PARTIAL_SCHEMA`, and reduces the stage partials via the
 * component's `reduce` export.
 */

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
  STAGE_DESCRIPTOR_BY_BINDING,
  STAGE_PARTIAL_SCHEMA,
} from './scenario-b-service-compiler.js';

const RUN_EXPORT = 'run';
const REDUCE_EXPORT = 'reduce';
const DEFAULT_PAGE_BYTE_BOUND = 65536;

function validateAndCollectEmittedPartials(rawPartials, collectedPartials) {
  const slotPartials = [];
  for (const [key, partialJson] of rawPartials || []) {
    const decodedPartial = decodeCanonicalPartialValue(partialJson, {
      schema: STAGE_PARTIAL_SCHEMA,
    });
    validateValueAgainstSchema(decodedPartial, STAGE_PARTIAL_SCHEMA);
    collectedPartials.push([key, partialJson]);
    slotPartials.push({
      key: `${CALL_CELL_PARTIAL_KEY_PREFIX}${key}`,
      partial: partialJson,
    });
  }
  return slotPartials;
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

async function executeSingleShardPagedSlot({
  argumentsJson,
  bindingCallDelegate = null,
  boundParams,
  callContextBag,
  callRuntime,
  callServiceId,
  collectedPartials,
  descriptor,
  normalizedParams,
  pageRowBound,
  partitionId,
  partitionService,
  progressTracker,
  rawArgs,
  readViewManager,
  shardIndex,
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
  const replicaId = `${descriptor.callServiceId}-r${shardIndex + 1}`;
  try {
    return await executePagedShardSlot({
      dispatchPage: async (pageReq) => {
        const pageRead = readViewManager.readPage({
          boundParameters: boundParams,
          deadlineMs: Date.now() + 30000,
          keyColumns: ['event_id'],
          pageByteBound: pageReq.pageByteBound,
          pageCursor: pageReq.pageCursor,
          pageIndex: pageReq.pageIndex,
          pageRowBound: pageReq.pageRowBound,
          partitionVersion: 1,
          readViewId: activeReadViewId,
          statement: descriptor.selectorSql,
        });
        const isFinalPage = !pageRead.pageMeta.hasMore;
        const stepArgsJson = JSON.stringify({
          __lagrangePagedStep: {
            isFinalPage,
            pageIndex: pageReq.pageIndex,
            requireAccumulator: true,
            stateJson: pageReq.stateJson,
          },
          arguments: rawArgs,
        });
        const runOut = await callRuntime.invoke(
          callServiceId,
          [descriptor.operationId, pageRead.batch, stepArgsJson],
          () => [],
          () => {},
          () => {},
          {
            ...(typeof bindingCallDelegate === 'function' ? {bindingCallDelegate} : {}),
            callContext: callContextBag,
            exportName: RUN_EXPORT,
          },
        );
        const slotPartials = validateAndCollectEmittedPartials(
          runOut.partials,
          collectedPartials,
        );
        const componentResult =
          typeof runOut === 'object' && runOut !== null && 'value' in runOut ?
            runOut.value :
            runOut;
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
  } finally {
    readViewManager.releaseReadView(activeReadViewId);
  }
}

async function executeSqliteShardsPagedStage({
  argumentsJson,
  bindingCallDelegate = null,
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
  assertStageStorageCollaborators(readViewManager, shardPartitionServices);
  const progressTracker = createPagedShardProgressTracker({
    coordinationTable: 'scenario_b_paged_progress',
    executeInternal: async () => ({changes: 1, rows: [], success: true}),
  });
  let pagesReadTotal = 0;

  for (let s = 0; s < shardPartitionServices.length; s += 1) {
    const partitionId = `${descriptor.tableName}-p${s + 1}`;
    partitionsExecuted.push(partitionId);
    const slotInvocationId = `${invocationId}-s${s + 1}`;
    const slotOutcome = await executeSingleShardPagedSlot({
      argumentsJson,
      bindingCallDelegate,
      boundParams,
      callContextBag,
      callRuntime,
      callServiceId,
      collectedPartials,
      descriptor,
      normalizedParams,
      pageRowBound,
      partitionId,
      partitionService: shardPartitionServices[s],
      progressTracker,
      rawArgs,
      readViewManager,
      shardIndex: s,
      slotInvocationId,
    });
    pagesReadTotal += slotOutcome.pagesConsumed;
  }

  return {pagesReadTotal};
}

async function resolveStageReducedResultString({
  argumentsJson,
  callContextBag,
  callRuntime,
  callServiceId,
  collectedPartials,
  descriptor,
}) {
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

async function executeSingleWasmStageScan({
  argumentsJson,
  bindingCallDelegate = null,
  callRuntime,
  callServiceId,
  depth = 1,
  descriptor,
  invocationId,
  originCellWorld = 'request-cell',
  pageRowBound,
  parentEntityId = null,
  parentInvocationId = null,
  parentStage = null,
  readViewManager,
  shardPartitionServices,
  slotIndex = 0,
  stageBarrierDelayMs,
}) {
  assertStageStorageCollaborators(readViewManager, shardPartitionServices);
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
  const allowNested = typeof bindingCallDelegate === 'function';
  const callContextBag = {
    emitBudget: 64,
    emitBufferBytes: DEFAULT_PAGE_BYTE_BOUND,
    nestedCallBudget: allowNested ? 16 : 0,
    onCallBounded: allowNested,
  };
  const collectedPartials = [];
  const partitionsExecuted = [];

  const stageOutcome = await executeSqliteShardsPagedStage({
    argumentsJson,
    bindingCallDelegate,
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

  const resultString = await resolveStageReducedResultString({
    argumentsJson,
    callContextBag,
    callRuntime,
    callServiceId,
    collectedPartials,
    descriptor,
  });
  const completedAtMs = Date.now();
  const executionRecord = Object.freeze({
    bindingName: descriptor.bindingName,
    childInvocationId: invocationId,
    completedAtMs,
    depth,
    endedAtMs: completedAtMs,
    entityId,
    nodeId: descriptor.nodeId,
    operationId: descriptor.operationId,
    originCellWorld,
    pagesReadTotal: stageOutcome.pagesReadTotal,
    parentEntityId,
    parentInvocationId,
    parentStage,
    partialCount: collectedPartials.length,
    partitionsExecuted: Object.freeze(partitionsExecuted),
    serviceName: descriptor.serviceName,
    slotIndex,
    stageName: descriptor.stageName,
    startedAtMs,
  });
  return {
    entityId,
    executionRecord,
    reducedStage: JSON.parse(resultString),
    resultString,
  };
}

async function executePagedStageCall({
  argumentsJson,
  callRuntime,
  callServiceId,
  descriptor,
  enableNestedInvestigation = false,
  invocationId,
  pageRowBound,
  readViewManager,
  resolveServiceIdForDescriptor = null,
  shardPartitionServices,
  slotIndex = 0,
  stageBarrierDelayMs,
  stageExecutions,
}) {
  const childExecutions = [];
  let childSeq = 0;
  const bindingCallDelegate =
    enableNestedInvestigation && descriptor.stageName === 'account' ?
      async ({argumentsJson: childArgsJson, name}) => {
        const childDesc = STAGE_DESCRIPTOR_BY_BINDING[name];
        if (!childDesc) {
          throw new Error(`Unknown Scenario B nested call target: ${name}`);
        }
        childSeq += 1;
        const childServiceId = typeof resolveServiceIdForDescriptor === 'function' ?
          resolveServiceIdForDescriptor(childDesc) :
          childDesc.callServiceId;
        const childScan = await executeSingleWasmStageScan({
          argumentsJson: childArgsJson,
          bindingCallDelegate: null,
          callRuntime,
          callServiceId: childServiceId,
          depth: 2,
          descriptor: childDesc,
          invocationId: `${invocationId}#call-${childSeq}`,
          originCellWorld: 'call-cell',
          pageRowBound,
          parentInvocationId: invocationId,
          readViewManager,
          shardPartitionServices,
          slotIndex: (childSeq - 1) % 4,
          stageBarrierDelayMs,
        });
        childExecutions.push(childScan.executionRecord);
        return childScan.resultString;
      } :
      null;

  const rootScan = await executeSingleWasmStageScan({
    argumentsJson,
    bindingCallDelegate,
    callRuntime,
    callServiceId,
    depth: 1,
    descriptor,
    invocationId,
    originCellWorld: 'request-cell',
    pageRowBound,
    readViewManager,
    shardPartitionServices,
    slotIndex,
    stageBarrierDelayMs,
  });
  stageExecutions.push(rootScan.executionRecord);
  const discoveredEdges = rootScan.reducedStage?.nestedInvestigation?.discoveredChildren || [];
  for (let i = 0; i < childExecutions.length; i += 1) {
    const rec = childExecutions[i];
    const edge = discoveredEdges[i] || null;
    stageExecutions.push(Object.freeze({
      ...rec,
      ...(edge ? {
        depth: edge.depth,
        parentEntityId: edge.parentEntityId,
        parentStage: edge.parentStage,
      } : {}),
    }));
  }
  return rootScan.resultString;
}

export {
  RUN_EXPORT,
  executePagedStageCall,
};
