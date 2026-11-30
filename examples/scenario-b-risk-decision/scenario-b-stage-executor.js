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
  SCENARIO_B_RISK_CALL_BINDINGS,
  STAGE_DESCRIPTOR_BY_BINDING,
  STAGE_PARTIAL_SCHEMA,
} from './scenario-b-service-compiler.js';

const RUN_EXPORT = 'run';
const REDUCE_EXPORT = 'reduce';
const DEFAULT_PAGE_BYTE_BOUND = 65536;
const STAGE_PRIORITY = Object.freeze({
  'account': 0,
  'merchant': 1,
  'device': 2,
  'related-account': 3,
});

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
          {callContext: callContextBag, exportName: RUN_EXPORT},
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

function shouldNestedStagePropagate(stageName, scoreBps) {
  if (stageName === 'account') return scoreBps >= 1000;
  if (stageName === 'merchant') return scoreBps >= 2000;
  if (stageName === 'device') return scoreBps >= 1800;
  if (stageName === 'related-account') return scoreBps >= 2000;
  return false;
}

function parseDiscoveredLinkToken(token) {
  const idx = typeof token === 'string' ? token.indexOf(':') : -1;
  if (idx <= 0 || idx >= token.length - 1) return null;
  const stageName = token.slice(0, idx);
  const entityId = token.slice(idx + 1);
  if (STAGE_PRIORITY[stageName] === undefined) return null;
  return {entityId, stageName, token: `${stageName}:${entityId}`};
}

function sortDiscoveredTokens(tokens) {
  const map = new Map();
  for (const raw of tokens || []) {
    const parsed = parseDiscoveredLinkToken(raw);
    if (parsed && !map.has(parsed.token)) map.set(parsed.token, parsed);
  }
  const list = [...map.values()];
  list.sort((a, b) => {
    const diff = STAGE_PRIORITY[a.stageName] - STAGE_PRIORITY[b.stageName];
    return diff !== 0 ? diff : (a.entityId < b.entityId ? -1 : (a.entityId > b.entityId ? 1 : 0));
  });
  return list;
}

function admitNestedChildBranches({
  activeAncestors,
  depth,
  discoveredLinks,
  entityId,
  investigationState,
  scoreBps,
  stageName,
}) {
  if (!shouldNestedStagePropagate(stageName, scoreBps)) return [];
  const sorted = sortDiscoveredTokens(discoveredLinks);
  const childDepth = depth + 1;
  const admitted = [];
  let stageChildCount = 0;

  for (const item of sorted) {
    const edge = {
      childEntityId: item.entityId,
      childStage: item.stageName,
      depth: childDepth,
      parentEntityId: entityId,
      parentStage: stageName,
    };
    if (activeAncestors.has(item.token)) {
      investigationState.cycleRefusedCount += 1;
      continue;
    }
    if (investigationState.visitedEntityKeys.has(item.token)) {
      investigationState.deduplicatedBranchCount += 1;
      continue;
    }
    if (childDepth > investigationState.stageDepthCap ||
        stageChildCount >= investigationState.maxChildCallsPerStage ||
        investigationState.totalChildCallsIssued >= investigationState.maxTotalChildCalls) {
      investigationState.budgetPrunedCount += 1;
      continue;
    }
    investigationState.visitedEntityKeys.add(item.token);
    stageChildCount += 1;
    investigationState.totalChildCallsIssued += 1;
    if (childDepth > investigationState.maxObservedDepth) {
      investigationState.maxObservedDepth = childDepth;
    }
    admitted.push(edge);
  }
  if (admitted.length > investigationState.fanOutMaxInFlight) {
    investigationState.fanOutMaxInFlight = admitted.length;
  }
  return admitted;
}

function createInvestigationState(rootAccountId, profileConfig = {}) {
  const maxInvestigationDepth = Number(profileConfig.maxInvestigationDepth ?? 3);
  return {
    budgetPrunedCount: 0,
    cycleRefusedCount: 0,
    deduplicatedBranchCount: 0,
    discoveredChildren: [],
    fanOutMaxInFlight: 1,
    maxChildCallsPerStage: Number(profileConfig.maxChildCallsPerStage ?? 4),
    maxObservedDepth: 1,
    maxTotalChildCalls: Number(profileConfig.maxTotalChildCalls ?? 12),
    stageDepthCap: maxInvestigationDepth <= 3 ? 4 : maxInvestigationDepth,
    stages: [],
    totalChildCallsIssued: 0,
    visitedEntityKeys: new Set([`account:${rootAccountId}`]),
  };
}

async function executeSingleWasmStageScan({
  argumentsJson,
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
  const callContextBag = {
    emitBudget: 64,
    emitBufferBytes: DEFAULT_PAGE_BYTE_BOUND,
    nestedCallBudget: 16,
    onCallBounded: true,
  };
  const collectedPartials = [];
  const partitionsExecuted = [];

  const stageOutcome = await executeSqliteShardsPagedStage({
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

async function expandNestedPartitionCellTree({
  activeAncestors,
  callRuntime,
  currentScan,
  depth,
  descriptor,
  investigationState,
  invocationId,
  pageRowBound,
  readViewManager,
  resolveServiceIdForDescriptor,
  shardPartitionServices,
  stageBarrierDelayMs,
  stageExecutions,
}) {
  const admitted = admitNestedChildBranches({
    activeAncestors,
    depth,
    discoveredLinks: currentScan.reducedStage.discoveredLinks,
    entityId: currentScan.entityId,
    investigationState,
    scoreBps: currentScan.reducedStage.scoreBps,
    stageName: descriptor.stageName,
  });
  const scannedChildren = [];
  for (let idx = 0; idx < admitted.length; idx += 1) {
    const edge = admitted[idx];
    const bindingName = SCENARIO_B_RISK_CALL_BINDINGS[edge.childStage];
    const childDescriptor = STAGE_DESCRIPTOR_BY_BINDING[bindingName];
    const childArgsJson = JSON.stringify({[childDescriptor.entityIdField]: edge.childEntityId});
    const childInvId = `${invocationId}#nested-${edge.depth}-${idx + 1}`;
    const childServiceId = typeof resolveServiceIdForDescriptor === 'function' ?
      resolveServiceIdForDescriptor(childDescriptor, idx) :
      childDescriptor.callServiceId;
    const scanOut = await executeSingleWasmStageScan({
      argumentsJson: childArgsJson,
      callRuntime,
      callServiceId: childServiceId,
      depth: edge.depth,
      descriptor: childDescriptor,
      invocationId: childInvId,
      originCellWorld: 'call-cell',
      pageRowBound,
      parentEntityId: currentScan.entityId,
      parentInvocationId: invocationId,
      parentStage: descriptor.stageName,
      readViewManager,
      shardPartitionServices,
      slotIndex: idx,
      stageBarrierDelayMs,
    });
    scannedChildren.push({childDescriptor, childInvId, edge, scanOut});
  }
  for (const {childDescriptor, childInvId, edge, scanOut} of scannedChildren) {
    stageExecutions.push(scanOut.executionRecord);
    investigationState.stages.push(scanOut.reducedStage);
    investigationState.discoveredChildren.push(Object.freeze({
      ...edge,
      stageDigest: scanOut.reducedStage.stageDigest,
    }));
    const nextAncestors = new Set(activeAncestors);
    nextAncestors.add(`${edge.childStage}:${edge.childEntityId}`);
    await expandNestedPartitionCellTree({
      activeAncestors: nextAncestors,
      callRuntime,
      currentScan: scanOut,
      depth: edge.depth,
      descriptor: childDescriptor,
      investigationState,
      invocationId: childInvId,
      pageRowBound,
      readViewManager,
      resolveServiceIdForDescriptor,
      shardPartitionServices,
      stageBarrierDelayMs,
      stageExecutions,
    });
  }
}

async function executePagedStageCall({
  argumentsJson,
  callRuntime,
  callServiceId,
  descriptor,
  enableNestedInvestigation = false,
  invocationId,
  pageRowBound,
  profileConfig = {},
  readViewManager,
  resolveServiceIdForDescriptor = null,
  shardPartitionServices,
  slotIndex = 0,
  stageBarrierDelayMs,
  stageExecutions,
}) {
  const rootScan = await executeSingleWasmStageScan({
    argumentsJson,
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
  if (!enableNestedInvestigation || descriptor.stageName !== 'account') {
    return rootScan.resultString;
  }

  const investigationState = createInvestigationState(rootScan.entityId, profileConfig);
  investigationState.stages.push(rootScan.reducedStage);
  await expandNestedPartitionCellTree({
    activeAncestors: new Set([`account:${rootScan.entityId}`]),
    callRuntime,
    currentScan: rootScan,
    depth: 1,
    descriptor,
    investigationState,
    invocationId,
    pageRowBound,
    readViewManager,
    resolveServiceIdForDescriptor,
    shardPartitionServices,
    stageBarrierDelayMs,
    stageExecutions,
  });

  return JSON.stringify({
    ...rootScan.reducedStage,
    nestedInvestigation: {
      budgetPrunedCount: investigationState.budgetPrunedCount,
      cycleRefusedCount: investigationState.cycleRefusedCount,
      deduplicatedBranchCount: investigationState.deduplicatedBranchCount,
      discoveredChildren: investigationState.discoveredChildren,
      fanOutMaxInFlight: investigationState.fanOutMaxInFlight,
      maxObservedDepth: investigationState.maxObservedDepth,
      stages: investigationState.stages,
    },
  });
}

export {
  RUN_EXPORT,
  executePagedStageCall,
};
