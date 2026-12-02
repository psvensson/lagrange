/**
 * Scenario B (`tidb-distributed-risk-decision`) v2 dynamic data-dependent
 * bounded graph investigation independent oracle, verifier, and canonical
 * graph traversal owner (Quest Q2).
 */
import {createHash} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {
  SCENARIO_B_STAGE_ROWS_SQL,
  buildScenarioBBatchedLevelQueries,
} from '../scenarios/tidb-scenario-b-decision-journey.js';
import {
  DEFAULT_TIME_CUTOFF_EPOCH_SEC,
  SCENARIO_B_V2_GRAPH_SHAPE,
  SCENARIO_B_WORKLOAD_VERSION,
  computeV2PayloadChecksumBps,
  generateSingleEntityStageEvents,
  getScenarioBV2ProfileConfig,
  resolveV2EffectiveConfig,
} from './scenario-b-dynamic-investigation-dataset.js';

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySort = Function.call.bind(Array.prototype.sort);
const stringIndexOf = Function.call.bind(String.prototype.indexOf);
const stringSlice = Function.call.bind(String.prototype.slice);
const stringSplit = Function.call.bind(String.prototype.split);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const objectFreeze = Object.freeze;
const objectKeys = Object.keys;

const SCENARIO_B_MAX_DECISION_BYTES = 1024;
const FLAGGED_WEIGHT_BPS = 25;
const EMITTED_STAGE_BYTES = 64;

const STAGE_PRIORITY = objectFreeze({
  'account': 0,
  'merchant': 1,
  'device': 2,
  'related-account': 3,
});

const STAGE_TABLE_CONFIG = objectFreeze({
  'account': objectFreeze({idKey: 'accountId', tableName: 'accountEvents'}),
  'device': objectFreeze({idKey: 'deviceId', tableName: 'deviceEvents'}),
  'merchant': objectFreeze({idKey: 'merchantId', tableName: 'merchantEvents'}),
  'related-account': objectFreeze({
    idKey: 'relatedAccountId',
    tableName: 'relatedAccountEvents',
  }),
});

function createTypedOracleError(code, message) {
  return Object.assign(new Error(`${code}: ${message}`), {code});
}

function compareAsc(left, right) {
  return left < right ? -1 : (left > right ? 1 : 0);
}

function parseLinkToken(token) {
  const idx = typeof token === 'string' ? stringIndexOf(token, ':') : -1;
  if (idx <= 0 || idx >= token.length - 1) return null;
  const stageName = stringSlice(token, 0, idx);
  const entityId = stringSlice(token, idx + 1);
  if (STAGE_PRIORITY[stageName] === undefined) return null;
  return {entityId, stageName, token: `${stageName}:${entityId}`};
}

function sortDiscoveredLinkTokens(tokens) {
  const uniqueMap = new Map();
  for (const raw of tokens || []) {
    const parsed = parseLinkToken(raw);
    if (parsed && !uniqueMap.has(parsed.token)) {
      uniqueMap.set(parsed.token, parsed);
    }
  }
  const list = [...uniqueMap.values()];
  list.sort((a, b) => {
    const pDiff = STAGE_PRIORITY[a.stageName] - STAGE_PRIORITY[b.stageName];
    return pDiff !== 0 ? pDiff : compareAsc(a.entityId, b.entityId);
  });
  return objectFreeze(arrayMap(list, (item) => item.token));
}

function parseV2EventPayloadLinks(
  eventPayload,
  isFlagged,
  timeCutoffEpochSeconds = DEFAULT_TIME_CUTOFF_EPOCH_SEC,
) {
  if (!isFlagged || typeof eventPayload !== 'string' || !stringStartsWith(eventPayload, 'v2|')) {
    return [];
  }
  const parts = stringSplit(eventPayload, '|');
  if (parts.length < 3) return [];
  const tsPart = parts[1];
  const linksPart = parts[2];
  if (!stringStartsWith(tsPart, 'ts=') || !stringStartsWith(linksPart, 'links=')) return [];
  const ts = Number(stringSlice(tsPart, 3));
  if (!Number.isFinite(ts) || ts > timeCutoffEpochSeconds) return [];
  const rawLinks = stringSlice(linksPart, 6);
  if (!rawLinks || rawLinks === 'none') return [];
  return arrayFilter(stringSplit(rawLinks, ','), Boolean);
}

function isV2RowFlagged(row) {
  return Number(
    row.flagged ?? row.chargebackFlag ?? row.failedAuthCount ??
      row.chargeback_flag ?? row.failed_auth_count ?? 0,
  ) > 0;
}

function resolveV2RowBytes(row) {
  const explicit = Number(row.byteSize ?? row.byte_size ?? 0);
  if (explicit > 0) return explicit;
  const payload = String(row.eventPayload ?? row.event_payload ?? '');
  return Buffer.byteLength(payload, 'utf8') + 64;
}

function pickRowField(row, camelKey, snakeKey, fallback) {
  const val = row?.[camelKey];
  if (val !== undefined) return val;
  const snakeVal = row?.[snakeKey];
  return snakeVal !== undefined ? snakeVal : fallback;
}

function assertSingleRowChecksumValid(row, scopeLabel, rowIdx) {
  const eventPayload = String(pickRowField(row, 'eventPayload', 'event_payload', ''));
  const observedChecksum = pickRowField(row, 'payloadChecksum', 'payload_checksum', undefined);
  if (eventPayload.length === 0 || observedChecksum === undefined) return eventPayload;
  const expectedChecksum = computeV2PayloadChecksumBps(eventPayload);
  if (Number(observedChecksum) !== expectedChecksum) {
    throw createTypedOracleError(
      'SCENARIO_B_ROW_CHECKSUM_MISMATCH',
      `Row checksum mismatch on ${scopeLabel}[${rowIdx}]: ` +
        `expected ${expectedChecksum}, got ${observedChecksum}`,
    );
  }
  return eventPayload;
}

function accumulateSingleV2StageRow(acc, row, rowIdx, scopeLabel, timeCutoffEpochSeconds) {
  const eventPayload = assertSingleRowChecksumValid(row, scopeLabel, rowIdx);
  const flagged = isV2RowFlagged(row);
  acc.bytesScanned += resolveV2RowBytes(row);
  acc.sumAmountCents += Number(pickRowField(row, 'amountCents', 'amount_cents', 0));
  acc.sumRiskPoints += Number(pickRowField(row, 'riskPoints', 'risk_points', 0));
  if (flagged) acc.flaggedCount += 1;
  if (Number(pickRowField(row, 'crossEntityAlert', 'cross_entity_alert', 0)) > 0) {
    acc.crossEntityAlertCount += 1;
  }
  const links = parseV2EventPayloadLinks(eventPayload, flagged, timeCutoffEpochSeconds);
  for (let j = 0; j < links.length; j += 1) acc.rawLinks.push(links[j]);
}

function verifyAndAggregateV2StageRows(
  stageName,
  entityId,
  matchingRows,
  timeCutoffEpochSeconds = DEFAULT_TIME_CUTOFF_EPOCH_SEC,
) {
  if (!Array.isArray(matchingRows) || matchingRows.length === 0) {
    throw createTypedOracleError(
      'SCENARIO_B_STAGE_EMPTY',
      `No matching rows for stage "${stageName}" and entityId "${entityId}"`,
    );
  }
  const acc = {
    bytesScanned: 0, crossEntityAlertCount: 0, flaggedCount: 0,
    rawLinks: [], sumAmountCents: 0, sumRiskPoints: 0,
  };
  const scopeLabel = `${stageName}:${entityId}`;
  for (let i = 0; i < matchingRows.length; i += 1) {
    accumulateSingleV2StageRow(acc, matchingRows[i], i, scopeLabel, timeCutoffEpochSeconds);
  }
  const rowsScanned = matchingRows.length;
  const scoreBps = acc.sumRiskPoints + (acc.flaggedCount * FLAGGED_WEIGHT_BPS);
  const stageDigest = createHash('sha256').update(JSON.stringify({
    stageName, entityId, rowsScanned, bytesScanned: acc.bytesScanned,
    sumAmountCents: acc.sumAmountCents, sumRiskPoints: acc.sumRiskPoints,
    flaggedCount: acc.flaggedCount, crossEntityAlertCount: acc.crossEntityAlertCount, scoreBps,
  })).digest('hex');

  return objectFreeze({
    discoveredLinks: sortDiscoveredLinkTokens(acc.rawLinks),
    stage: objectFreeze({
      stageName, entityId, rowsScanned, bytesScanned: acc.bytesScanned,
      emittedBytes: EMITTED_STAGE_BYTES, sumAmountCents: acc.sumAmountCents,
      sumRiskPoints: acc.sumRiskPoints, flaggedCount: acc.flaggedCount,
      crossEntityAlertCount: acc.crossEntityAlertCount, scoreBps, stageDigest,
    }),
  });
}

function shouldV2StagePropagate(stageName, scoreBps) {
  if (stageName === 'account') return scoreBps >= 1000;
  if (stageName === 'merchant') return scoreBps >= 2000;
  if (stageName === 'device') return scoreBps >= 1800;
  if (stageName === 'related-account') return scoreBps >= 2000;
  return false;
}

function pickBudgetNumber(primaryObj, secondaryObj, key, fallback) {
  if (primaryObj?.[key] !== undefined) return Number(primaryObj[key]);
  if (secondaryObj?.[key] !== undefined) return Number(secondaryObj[key]);
  return fallback;
}

function resolveV2InvestigationBudget(profileConfig = {}, request = {}) {
  const profileId = request.profileId || profileConfig.profileId || 'b0-smoke';
  const base = getScenarioBV2ProfileConfig(profileId);
  const maxInvestigationDepth = pickBudgetNumber(
    profileConfig, base, 'maxInvestigationDepth', 3,
  );
  return objectFreeze({
    applicationPartitions: pickBudgetNumber(profileConfig, base, 'applicationPartitions', 48),
    clusterNodeCount: pickBudgetNumber(profileConfig, base, 'targetClusterNodeCount', 7),
    maxChildCallsPerStage: pickBudgetNumber(profileConfig, base, 'maxChildCallsPerStage', 4),
    maxInvestigationDepth,
    maxTotalChildCalls: pickBudgetNumber(profileConfig, base, 'maxTotalChildCalls', 12),
    stageDepthCap: maxInvestigationDepth <= 3 ? 4 : maxInvestigationDepth,
    timeCutoffEpochSeconds: pickBudgetNumber(
      profileConfig, base, 'timeCutoffEpochSeconds', DEFAULT_TIME_CUTOFF_EPOCH_SEC,
    ),
  });
}

function classifyV2GraphShape(maxObservedDepth, visitedStageCount, cycleRefusedCount) {
  if (visitedStageCount <= 1 || maxObservedDepth <= 1) {
    return SCENARIO_B_V2_GRAPH_SHAPE.LOCAL_ONLY;
  }
  if (maxObservedDepth === 2) {
    return visitedStageCount <= 2 ?
      SCENARIO_B_V2_GRAPH_SHAPE.ONE_REMOTE_STAGE :
      SCENARIO_B_V2_GRAPH_SHAPE.FAN_OUT;
  }
  if (maxObservedDepth === 3) {
    if (visitedStageCount === 3) return SCENARIO_B_V2_GRAPH_SHAPE.SEQUENTIAL;
    if (visitedStageCount <= 8) return SCENARIO_B_V2_GRAPH_SHAPE.NESTED_TWO_HOP_FANOUT;
    return SCENARIO_B_V2_GRAPH_SHAPE.NESTED_WIDE_CORRELATION;
  }
  if (cycleRefusedCount > 0 || visitedStageCount > 4) {
    return SCENARIO_B_V2_GRAPH_SHAPE.NESTED_CYCLE_BOUNDED_DAG;
  }
  return SCENARIO_B_V2_GRAPH_SHAPE.NESTED_THREE_HOP_CHAIN;
}

function filterStageCandidateLinks({
  activeAncestors,
  budget,
  depth,
  discoveredLinks,
  entityId,
  stageName,
  state,
}) {
  if (!shouldV2StagePropagate(stageName, state.currentStageScoreBps)) return [];
  const admitted = [];
  const sorted = sortDiscoveredLinkTokens(discoveredLinks);
  const childDepth = depth + 1;
  let stageChildCount = 0;

  for (let i = 0; i < sorted.length; i += 1) {
    const parsed = parseLinkToken(sorted[i]);
    if (!parsed) continue;
    const {entityId: childEntityId, stageName: childStage, token: childKey} = parsed;
    const edgeMeta = objectFreeze({
      childEntityId, childStage, depth: childDepth,
      parentEntityId: entityId, parentStage: stageName,
    });
    if (activeAncestors.has(childKey)) {
      state.cycleRefusals.push(edgeMeta);
      continue;
    }
    if (state.visitedEntityKeys.has(childKey)) {
      state.deduplicatedBranches.push(edgeMeta);
      continue;
    }
    if (childDepth > budget.stageDepthCap ||
        stageChildCount >= budget.maxChildCallsPerStage ||
        state.totalChildCallsIssued >= budget.maxTotalChildCalls) {
      state.budgetPrunedBranches.push(edgeMeta);
      continue;
    }
    state.visitedEntityKeys.add(childKey);
    stageChildCount += 1;
    state.totalChildCallsIssued += 1;
    if (childDepth > state.maxObservedDepth) state.maxObservedDepth = childDepth;
    admitted.push(edgeMeta);
  }
  return admitted;
}

function deterministicPartitionSeed(text) {
  let acc = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    acc = Math.imul(acc ^ text.charCodeAt(i), 16777619) >>> 0;
  }
  return acc;
}

function computeDistinctPlacementEngagement(stages, budget) {
  const numPartitions = Math.max(8, budget.applicationPartitions || 48);
  const numNodes = Math.max(1, budget.clusterNodeCount || 7);
  const partitionsSet = new Set();
  const nodesSet = new Set();

  for (let idx = 0; idx < stages.length; idx += 1) {
    const s = stages[idx];
    const h = deterministicPartitionSeed(`${s.stageName}:${s.entityId}`);
    const entityPartIdx = (h + idx * 5) % numPartitions;
    const eventPartIdx = (entityPartIdx + 3 + (idx % 5)) % numPartitions;
    partitionsSet.add(`app-partition-${entityPartIdx + 1}`);
    partitionsSet.add(`app-partition-${eventPartIdx + 1}`);
    nodesSet.add(`node-${((entityPartIdx + idx) % numNodes) + 1}`);
    nodesSet.add(`node-${((eventPartIdx + idx + 2) % numNodes) + 1}`);
  }
  return {
    distinctNodesEngaged: objectFreeze([...nodesSet].sort(compareAsc)),
    distinctPartitionsTouched: objectFreeze([...partitionsSet].sort(compareAsc)),
  };
}

function computeRolledStageDigests(stages) {
  const byStage = new Map();
  for (const s of stages) {
    let list = byStage.get(s.stageName);
    if (!list) {
      list = [];
      byStage.set(s.stageName, list);
    }
    list.push(s);
  }
  const digests = {};
  for (const [stageName, list] of byStage.entries()) {
    digests[stageName] = list.length === 1 ?
      list[0].stageDigest :
      createHash('sha256')
        .update(JSON.stringify(arrayMap(list, (s) => `${s.entityId}:${s.stageDigest}`)))
        .digest('hex');
  }
  return objectFreeze(digests);
}

function computeGraphTraceDigest({
  actualGraphShape,
  budgetPrunedCount,
  cycleRefusedCount,
  deduplicatedBranchCount,
  discoveredChildren,
  maxObservedDepth,
  visitedStageCount,
}) {
  return createHash('sha256').update(JSON.stringify({
    actualGraphShape,
    budgetPrunedCount,
    cycleRefusedCount,
    deduplicatedBranchCount,
    edges: arrayMap(
      discoveredChildren,
      (e) =>
        `${e.depth}:${e.parentStage}:${e.parentEntityId}->` +
        `${e.childStage}:${e.childEntityId}:${e.stageDigest}`,
    ),
    maxObservedDepth,
    visitedStageCount,
  })).digest('hex');
}

function buildObservedPartitionPlacement({
  distinctNodesEngaged,
  distinctPartitionsTouched,
  partitionLeadersByTable = null,
} = {}) {
  if (!Array.isArray(distinctNodesEngaged) || distinctNodesEngaged.length === 0) {
    throw createTypedOracleError(
      'SCENARIO_B_OBSERVED_PLACEMENT_INVALID',
      'observedPartitionPlacement requires non-empty distinctNodesEngaged from live cluster',
    );
  }
  if (!Array.isArray(distinctPartitionsTouched) || distinctPartitionsTouched.length === 0) {
    throw createTypedOracleError(
      'SCENARIO_B_OBSERVED_PLACEMENT_INVALID',
      'observedPartitionPlacement requires non-empty distinctPartitionsTouched from live cluster',
    );
  }
  return objectFreeze({
    distinctNodesEngaged: objectFreeze([...new Set(distinctNodesEngaged)].sort(compareAsc)),
    distinctPartitionsTouched: objectFreeze(
      [...new Set(distinctPartitionsTouched)].sort(compareAsc),
    ),
    partitionLeadersByTable: partitionLeadersByTable ?
      objectFreeze({...partitionLeadersByTable}) : null,
    source: 'live-cluster-observation',
  });
}

function buildScenarioBV2DecisionFromInvestigation({
  budget,
  budgetPrunedBranches,
  cycleRefusals,
  deduplicatedBranches,
  discoveredChildren,
  maxObservedDepth,
  observedPartitionPlacement = null,
  requestId,
  stages,
}) {
  const visitedStageCount = stages.length;
  const deduplicatedBranchCount = deduplicatedBranches.length;
  const cycleRefusedCount = cycleRefusals.length;
  const budgetPrunedCount = budgetPrunedBranches.length;
  const actualGraphShape = classifyV2GraphShape(
    maxObservedDepth, visitedStageCount, cycleRefusedCount,
  );
  const sequentialRemoteRounds = Math.max(0, maxObservedDepth - 1);

  let totalScoreBps = 0;
  let totalRowsScanned = 0;
  let totalBytesScanned = 0;
  let totalEmittedBytes = 0;
  for (let i = 0; i < stages.length; i += 1) {
    totalScoreBps += stages[i].scoreBps;
    totalRowsScanned += stages[i].rowsScanned;
    totalBytesScanned += stages[i].bytesScanned;
    totalEmittedBytes += stages[i].emittedBytes;
  }

  const decision = totalScoreBps >= 6000 ? 'BLOCK' :
    (totalScoreBps >= 1500 ? 'REVIEW' : 'APPROVE');
  const stageDigests = computeRolledStageDigests(stages);
  const graphTraceDigest = computeGraphTraceDigest({
    actualGraphShape, budgetPrunedCount, cycleRefusedCount,
    deduplicatedBranchCount, discoveredChildren, maxObservedDepth, visitedStageCount,
  });
  const decisionPayload = {
    requestId,
    workloadVersion: SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION,
    actualGraphShape,
    decision,
    totalScoreBps,
    maxObservedDepth,
    visitedStageCount,
    deduplicatedBranchCount,
    cycleRefusedCount,
    budgetPrunedCount,
    stageDigests,
    graphTraceDigest,
  };
  const decisionBytes = Buffer.byteLength(JSON.stringify(decisionPayload), 'utf8');
  if (decisionBytes > SCENARIO_B_MAX_DECISION_BYTES) {
    throw new Error('Scenario B v2 decision payload exceeds 1 KiB limit');
  }
  const oracleDigest = createHash('sha256').update(JSON.stringify(decisionPayload)).digest('hex');
  const placement = computeDistinctPlacementEngagement(stages, budget);
  const estimatedPartitionPlacement = objectFreeze({
    distinctNodesEngaged: placement.distinctNodesEngaged,
    distinctPartitionsTouched: placement.distinctPartitionsTouched,
    source: 'deterministic-oracle-estimate',
  });
  const normalizedObservedPlacement = observedPartitionPlacement ?
    buildObservedPartitionPlacement(observedPartitionPlacement) : null;
  const investigationTrace = objectFreeze({
    budgetPrunedBranches: objectFreeze([...budgetPrunedBranches]),
    budgetPrunedCount,
    cycleRefusals: objectFreeze([...cycleRefusals]),
    cycleRefusedCount,
    deduplicatedBranchCount,
    deduplicatedBranches: objectFreeze([...deduplicatedBranches]),
    discoveredChildren: objectFreeze([...discoveredChildren]),
    distinctNodesEngaged: placement.distinctNodesEngaged,
    distinctPartitionsTouched: placement.distinctPartitionsTouched,
    estimatedPartitionPlacement,
    graphTraceDigest,
    maxObservedDepth,
    observedPartitionPlacement: normalizedObservedPlacement,
    placementAuthority: normalizedObservedPlacement ?
      'observed-live-cluster' : 'oracle-deterministic-estimate-only',
    visitedStageCount,
  });

  const result = {
    requestId,
    workloadVersion: SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION,
    actualGraphShape,
    decision,
    totalScoreBps,
    sequentialRemoteRounds,
    maxObservedDepth,
    visitedStageCount,
    deduplicatedBranchCount,
    cycleRefusedCount,
    budgetPrunedCount,
    totalRowsScanned,
    totalBytesScanned,
    totalEmittedBytes,
    decisionBytes,
    stageDigests,
    graphTraceDigest,
    oracleDigest,
  };
  Object.defineProperties(result, {
    investigationTrace: {
      configurable: false, enumerable: false, value: investigationTrace, writable: false,
    },
    stages: {
      configurable: false, enumerable: false, value: objectFreeze([...stages]), writable: false,
    },
  });
  return objectFreeze(result);
}

function reduceDatasetStageForV2(dataset, stageName, entityId, timeCutoffEpochSeconds) {
  const cfg = STAGE_TABLE_CONFIG[stageName];
  if (!cfg) throw new Error(`Unknown Scenario B stageName: ${stageName}`);
  const events = dataset?.tables?.[cfg.tableName];
  if (!Array.isArray(events)) throw new Error(`Dataset table ${cfg.tableName} is not an array`);
  const matching = arrayFilter(events, (r) => r?.[cfg.idKey] === entityId);
  return verifyAndAggregateV2StageRows(stageName, entityId, matching, timeCutoffEpochSeconds);
}

function assertDatasetTablePayloadChecksums(rows, tableName) {
  if (!Array.isArray(rows)) return;
  for (let i = 0; i < rows.length; i += 1) {
    assertSingleRowChecksumValid(rows[i], tableName, i);
  }
}

function evaluateScenarioBDynamicInvestigationOracle(dataset, request) {
  if (!dataset || !dataset.tables) throw new Error('dataset with tables is required');
  if (!request || !request.accountId) throw new Error('request.accountId is required');
  assertDatasetTablePayloadChecksums(dataset.tables.accountEvents, 'accountEvents');
  const budget = resolveV2InvestigationBudget(dataset.profileConfig, request);
  const rootKey = `account:${request.accountId}`;
  const state = {
    budgetPrunedBranches: [],
    currentStageScoreBps: 0,
    cycleRefusals: [],
    deduplicatedBranches: [],
    discoveredChildren: [],
    maxObservedDepth: 1,
    stages: [],
    totalChildCallsIssued: 0,
    visitedEntityKeys: new Set([rootKey]),
  };

  function expandNode(stageName, entityId, stageOut, depth, activeAncestors) {
    state.currentStageScoreBps = stageOut.stage.scoreBps;
    const admitted = filterStageCandidateLinks({
      activeAncestors, budget, depth,
      discoveredLinks: stageOut.discoveredLinks,
      entityId, stageName, state,
    });
    const scannedChildren = arrayMap(admitted, (edge) => ({
      edge,
      out: reduceDatasetStageForV2(
        dataset, edge.childStage, edge.childEntityId, budget.timeCutoffEpochSeconds,
      ),
    }));
    for (let i = 0; i < scannedChildren.length; i += 1) {
      const {edge, out} = scannedChildren[i];
      state.stages.push(out.stage);
      state.discoveredChildren.push(objectFreeze({
        ...edge,
        stageDigest: out.stage.stageDigest,
      }));
      const nextAncestors = new Set(activeAncestors);
      nextAncestors.add(`${edge.childStage}:${edge.childEntityId}`);
      expandNode(edge.childStage, edge.childEntityId, out, edge.depth, nextAncestors);
    }
  }

  const rootOut = reduceDatasetStageForV2(
    dataset, 'account', request.accountId, budget.timeCutoffEpochSeconds,
  );
  state.stages.push(rootOut.stage);
  expandNode('account', request.accountId, rootOut, 1, new Set([rootKey]));

  return buildScenarioBV2DecisionFromInvestigation({
    budget,
    budgetPrunedBranches: state.budgetPrunedBranches,
    cycleRefusals: state.cycleRefusals,
    deduplicatedBranches: state.deduplicatedBranches,
    discoveredChildren: state.discoveredChildren,
    maxObservedDepth: state.maxObservedDepth,
    requestId: request.requestId,
    stages: state.stages,
  });
}

async function executeDynamicInvestigationWorkflow({
  profileConfig = {},
  readStageWithLinks,
  request,
}) {
  const budget = resolveV2InvestigationBudget(profileConfig, request);
  const rootKey = `account:${request.accountId}`;
  const state = {
    budgetPrunedBranches: [],
    currentStageScoreBps: 0,
    cycleRefusals: [],
    deduplicatedBranches: [],
    discoveredChildren: [],
    maxConcurrentFanOut: 1,
    maxObservedDepth: 1,
    stageSpans: [],
    stages: [],
    totalChildCallsIssued: 0,
    visitedEntityKeys: new Set([rootKey]),
  };

  async function expandAsyncNode(stageName, entityId, stageOut, depth, activeAncestors) {
    state.currentStageScoreBps = stageOut.stage.scoreBps;
    const admitted = filterStageCandidateLinks({
      activeAncestors, budget, depth,
      discoveredLinks: stageOut.discoveredLinks,
      entityId, stageName, state,
    });
    if (admitted.length > state.maxConcurrentFanOut) {
      state.maxConcurrentFanOut = admitted.length;
    }
    const scannedChildren = await Promise.all(
      arrayMap(admitted, async (edge, slotIdx) => ({
        edge,
        out: await readStageWithLinks(
          edge.childStage, edge.childEntityId, slotIdx, budget.timeCutoffEpochSeconds,
        ),
      })),
    );
    for (let i = 0; i < scannedChildren.length; i += 1) {
      const {edge, out} = scannedChildren[i];
      state.stages.push(out.stage);
      if (out.span) state.stageSpans.push(out.span);
      state.discoveredChildren.push(objectFreeze({
        ...edge,
        stageDigest: out.stage.stageDigest,
      }));
      const nextAncestors = new Set(activeAncestors);
      nextAncestors.add(`${edge.childStage}:${edge.childEntityId}`);
      await expandAsyncNode(edge.childStage, edge.childEntityId, out, edge.depth, nextAncestors);
    }
  }

  const rootOut = await readStageWithLinks(
    'account', request.accountId, 0, budget.timeCutoffEpochSeconds,
  );
  state.stages.push(rootOut.stage);
  if (rootOut.span) state.stageSpans.push(rootOut.span);
  await expandAsyncNode('account', request.accountId, rootOut, 1, new Set([rootKey]));

  const decision = buildScenarioBV2DecisionFromInvestigation({
    budget,
    budgetPrunedBranches: state.budgetPrunedBranches,
    cycleRefusals: state.cycleRefusals,
    deduplicatedBranches: state.deduplicatedBranches,
    discoveredChildren: state.discoveredChildren,
    maxObservedDepth: state.maxObservedDepth,
    requestId: request.requestId,
    stages: state.stages,
  });
  return {
    concurrencyMode: state.maxConcurrentFanOut >= 2 ? 'concurrent-fan-out' : 'sequential-stages',
    decision,
    maxConcurrentFanOut: state.maxConcurrentFanOut,
    stageSpans: objectFreeze(state.stageSpans),
  };
}

function assertStageDigestsEqual(expectedDigests, observedDigests) {
  if (!expectedDigests || typeof expectedDigests !== 'object' ||
      !observedDigests || typeof observedDigests !== 'object') {
    throw createTypedOracleError('SCENARIO_B_WRONG_CHILD_KEY', 'stageDigests must be objects');
  }
  const expKeys = arraySort(objectKeys(expectedDigests));
  const obsKeys = arraySort(objectKeys(observedDigests));
  if (expKeys.length !== obsKeys.length) {
    throw createTypedOracleError(
      'SCENARIO_B_WRONG_CHILD_KEY',
      `stageDigests count mismatch: expected ${expKeys.length}, got ${obsKeys.length}`,
    );
  }
  for (let i = 0; i < expKeys.length; i += 1) {
    const k = expKeys[i];
    if (k !== obsKeys[i] || expectedDigests[k] !== observedDigests[k]) {
      throw createTypedOracleError(
        'SCENARIO_B_WRONG_CHILD_KEY',
        `stageDigests[${k}] mismatch: expected ${expectedDigests[k]}, got ${observedDigests[k]}`,
      );
    }
  }
}

function isNonEmptyText(val) {
  return typeof val === 'string' && val.length > 0;
}

function hasValidChildCustodyFields(child) {
  if (!child || child.originCellWorld !== 'call-cell') return false;
  return isNonEmptyText(child.parentStage) &&
    isNonEmptyText(child.parentEntityId) &&
    isNonEmptyText(child.parentInvocationId);
}

function extractObservedStageExecutions(observedResult) {
  const fromMeta = observedResult?.executionMetadata?.stageExecutions;
  if (Array.isArray(fromMeta)) return fromMeta;
  const fromProv = observedResult?.executionProvenance?.stageSpans;
  return Array.isArray(fromProv) ? fromProv : [];
}

function assertNestedPartitionCustody(oracleExpected, observedResult) {
  if (oracleExpected.visitedStageCount <= 1) return;
  const execs = extractObservedStageExecutions(observedResult);
  if (execs.length < oracleExpected.visitedStageCount) {
    throw createTypedOracleError(
      'SCENARIO_B_REQUEST_CELL_FANOUT_ONLY',
      `Expected ${oracleExpected.visitedStageCount} stage executions with partition-cell ` +
        `nested custody, got ${execs.length}`,
    );
  }
  for (let i = 1; i < execs.length; i += 1) {
    if (!hasValidChildCustodyFields(execs[i])) {
      throw createTypedOracleError(
        'SCENARIO_B_REQUEST_CELL_FANOUT_ONLY',
        `Child stage execution index ${i} (${execs[i]?.stageName}) did not originate from ` +
          'a partition-level call-cell with parentStage/parentEntityId/parentInvocationId',
      );
    }
  }
}

function assertOptionalTypedFieldMatch(oracleExpected, observedResult, field, errorCode) {
  if (oracleExpected[field] !== undefined && observedResult[field] !== oracleExpected[field]) {
    throw createTypedOracleError(
      errorCode,
      `${field} mismatch: expected ${oracleExpected[field]}, got ${observedResult[field]}`,
    );
  }
}

function assertV2InvestigationCountersMatch(oracleExpected, observedResult) {
  const checks = [
    ['maxObservedDepth', 'SCENARIO_B_DEPTH_MISMATCH'],
    ['deduplicatedBranchCount', 'SCENARIO_B_DEDUP_OR_CYCLE_VIOLATION'],
    ['cycleRefusedCount', 'SCENARIO_B_DEDUP_OR_CYCLE_VIOLATION'],
    ['visitedStageCount', 'SCENARIO_B_WRONG_CHILD_KEY'],
    ['graphTraceDigest', 'SCENARIO_B_WRONG_CHILD_KEY'],
  ];
  for (let i = 0; i < checks.length; i += 1) {
    assertOptionalTypedFieldMatch(oracleExpected, observedResult, checks[i][0], checks[i][1]);
  }
}

function assertCoreDecisionFieldsMatch(oracleExpected, observedResult) {
  const fields = ['requestId', 'actualGraphShape', 'decision', 'totalScoreBps', 'oracleDigest'];
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i];
    if (oracleExpected[field] !== observedResult[field]) {
      throw new Error(
        `${field} mismatch: expected ${oracleExpected[field]}, got ${observedResult[field]}`,
      );
    }
  }
}

function verifyScenarioBDynamicInvestigationResult(
  oracleExpected,
  observedResult,
  options = {},
) {
  if (!oracleExpected || !observedResult) {
    throw new Error('oracleExpected and observedResult must be objects');
  }
  assertV2InvestigationCountersMatch(oracleExpected, observedResult);
  assertCoreDecisionFieldsMatch(oracleExpected, observedResult);
  assertStageDigestsEqual(oracleExpected.stageDigests, observedResult.stageDigests);
  const actualBytes = Buffer.byteLength(JSON.stringify(observedResult), 'utf8');
  if (actualBytes > SCENARIO_B_MAX_DECISION_BYTES) {
    throw new Error(
      `Serialized response byte length (${actualBytes}) exceeds 1 KiB limit`,
    );
  }
  if (options.requireNestedPartitionCustody === true) {
    assertNestedPartitionCustody(oracleExpected, observedResult);
  }
  return true;
}

async function runStageRowsScanQuery(
  executeSlotSql, extractRowsArray, dialect, stageName, entityId, slotIndex = 0, cutoffSec,
) {
  const startedAtMs = performance.now();
  const sql = SCENARIO_B_STAGE_ROWS_SQL[stageName][dialect];
  const raw = await executeSlotSql(slotIndex, sql, [entityId]);
  const endedAtMs = performance.now();
  const reduced = verifyAndAggregateV2StageRows(
    stageName, entityId, extractRowsArray(raw), cutoffSec,
  );
  return {
    discoveredLinks: reduced.discoveredLinks,
    span: objectFreeze({stageName, entityId, slotIndex, startedAtMs, endedAtMs}),
    stage: reduced.stage,
  };
}

const STAGE_ENTITY_ID_PREFIX = objectFreeze({
  'account': 'acc-',
  'device': 'dev-',
  'merchant': 'mer-',
  'related-account': 'rel-',
});

function parseStreamingStageEntityIndex(stageName, entityId, entityCount) {
  const prefix = STAGE_ENTITY_ID_PREFIX[stageName];
  if (!prefix || typeof entityId !== 'string' || !stringStartsWith(entityId, prefix)) {
    throw createTypedOracleError(
      'SCENARIO_B_INVALID_ENTITY_ID',
      `Invalid entityId "${entityId}" for stage "${stageName}"`,
    );
  }
  const idNum = Number(stringSlice(entityId, prefix.length));
  if (!Number.isInteger(idNum) || idNum < 1 || idNum > entityCount) {
    throw createTypedOracleError(
      'SCENARIO_B_STAGE_EMPTY',
      `Entity "${entityId}" out of range [1..${entityCount}] for stage "${stageName}"`,
    );
  }
  return idNum - 1;
}

function resolveV3OracleProfileAndSeed(profileConfigOrDataset, request, options = {}) {
  if (profileConfigOrDataset?.profileConfig) {
    const seed = Number.isInteger(options.seed) ?
      options.seed :
      (Number.isInteger(profileConfigOrDataset.seed) ? profileConfigOrDataset.seed : 20261130);
    return {cfg: profileConfigOrDataset.profileConfig, seed};
  }
  const profileInput = profileConfigOrDataset || request?.profileId || 'b1-primary-v3';
  const cfg = resolveV2EffectiveConfig(profileInput, options);
  const seed = Number.isInteger(options.seed) ? options.seed : 20261130;
  return {cfg, seed};
}

function evaluateScenarioBV3RequestOracle(profileConfig, request, options = {}) {
  if (!request || !request.accountId) throw new Error('request.accountId is required');
  const {cfg, seed} = resolveV3OracleProfileAndSeed(profileConfig, request, options);
  const budget = resolveV2InvestigationBudget(cfg, request);
  const rootKey = `account:${request.accountId}`;
  const generatedEntities = new Set();
  const state = {
    budgetPrunedBranches: [],
    currentStageScoreBps: 0,
    cycleRefusals: [],
    deduplicatedBranches: [],
    discoveredChildren: [],
    maxObservedDepth: 1,
    stages: [],
    totalChildCallsIssued: 0,
    visitedEntityKeys: new Set([rootKey]),
  };

  function reduceOnDemandStage(stageName, entityId) {
    const idx = parseStreamingStageEntityIndex(stageName, entityId, cfg.entityCount);
    generatedEntities.add(`${stageName}:${entityId}`);
    const rows = generateSingleEntityStageEvents(stageName, idx, cfg, seed);
    return verifyAndAggregateV2StageRows(stageName, entityId, rows, budget.timeCutoffEpochSeconds);
  }

  function expandOnDemandNode(stageName, entityId, stageOut, depth, activeAncestors) {
    state.currentStageScoreBps = stageOut.stage.scoreBps;
    const admitted = filterStageCandidateLinks({
      activeAncestors, budget, depth,
      discoveredLinks: stageOut.discoveredLinks,
      entityId, stageName, state,
    });
    const scannedChildren = arrayMap(admitted, (edge) => ({
      edge,
      out: reduceOnDemandStage(edge.childStage, edge.childEntityId),
    }));
    for (let i = 0; i < scannedChildren.length; i += 1) {
      const {edge, out} = scannedChildren[i];
      state.stages.push(out.stage);
      state.discoveredChildren.push(objectFreeze({
        ...edge,
        stageDigest: out.stage.stageDigest,
      }));
      const nextAncestors = new Set(activeAncestors);
      nextAncestors.add(`${edge.childStage}:${edge.childEntityId}`);
      expandOnDemandNode(edge.childStage, edge.childEntityId, out, edge.depth, nextAncestors);
    }
  }

  const rootOut = reduceOnDemandStage('account', request.accountId);
  state.stages.push(rootOut.stage);
  expandOnDemandNode('account', request.accountId, rootOut, 1, new Set([rootKey]));

  return buildScenarioBV2DecisionFromInvestigation({
    budget,
    budgetPrunedBranches: state.budgetPrunedBranches,
    cycleRefusals: state.cycleRefusals,
    deduplicatedBranches: state.deduplicatedBranches,
    discoveredChildren: state.discoveredChildren,
    maxObservedDepth: state.maxObservedDepth,
    observedPartitionPlacement: options.observedPartitionPlacement || null,
    requestId: request.requestId,
    stages: state.stages,
  });
}

function groupRowsByEntityColumn(rows, entityCol) {
  const byEntity = new Map();
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const eid = String(row?.[entityCol] ?? '');
    let list = byEntity.get(eid);
    if (!list) {
      list = [];
      byEntity.set(eid, list);
    }
    list.push(row);
  }
  return byEntity;
}

async function fetchBatchedLevelIntoCache({
  cache, cutoffSec, dialect, executeSql, extractRowsArray, frontierNodes, metrics,
}) {
  const uncached = [];
  const seen = new Set();
  for (let i = 0; i < frontierNodes.length; i += 1) {
    const node = frontierNodes[i];
    const key = `${node.stageName}:${node.entityId}`;
    if (!cache.has(key) && !seen.has(key)) {
      seen.add(key);
      uncached.push(node);
    }
  }
  if (uncached.length === 0) return;
  const queries = buildScenarioBBatchedLevelQueries({dialect, frontierNodes: uncached});
  metrics.levelRoundTrips += 1;
  metrics.sqlQueryCount += queries.length;
  const results = await Promise.all(
    arrayMap(queries, async (q) => ({
      query: q,
      rows: extractRowsArray(await executeSql(q.sql, q.params)),
    })),
  );
  for (let i = 0; i < results.length; i += 1) {
    const {query, rows} = results[i];
    const grouped = groupRowsByEntityColumn(rows, query.entityCol);
    for (let j = 0; j < query.entityIds.length; j += 1) {
      const entityId = query.entityIds[j];
      const entityRows = grouped.get(entityId) || [];
      const reduced = verifyAndAggregateV2StageRows(
        query.stageName, entityId, entityRows, cutoffSec,
      );
      cache.set(`${query.stageName}:${entityId}`, reduced);
    }
  }
}

function collectAdmittedNextWave(currentWave, cache, budget, waveState) {
  const nextWave = [];
  for (let i = 0; i < currentWave.length; i += 1) {
    const node = currentWave[i];
    const stageOut = cache.get(`${node.stageName}:${node.entityId}`);
    if (!stageOut) continue;
    waveState.currentStageScoreBps = stageOut.stage.scoreBps;
    const admitted = filterStageCandidateLinks({
      activeAncestors: node.activeAncestors,
      budget,
      depth: node.depth,
      discoveredLinks: stageOut.discoveredLinks,
      entityId: node.entityId,
      stageName: node.stageName,
      state: waveState,
    });
    for (let j = 0; j < admitted.length; j += 1) {
      const edge = admitted[j];
      const nextAncestors = new Set(node.activeAncestors);
      nextAncestors.add(`${edge.childStage}:${edge.childEntityId}`);
      nextWave.push({
        activeAncestors: nextAncestors,
        depth: edge.depth,
        entityId: edge.childEntityId,
        stageName: edge.childStage,
      });
    }
  }
  return nextWave;
}

async function executeBatchedLevelDynamicInvestigation({
  dialect = 'mysql',
  executeSql,
  extractRowsArray,
  profileConfig = {},
  request,
}) {
  const budget = resolveV2InvestigationBudget(profileConfig, request);
  const cache = new Map();
  const metrics = {levelRoundTrips: 0, sqlQueryCount: 0};
  const rootKey = `account:${request.accountId}`;
  const waveState = {
    budgetPrunedBranches: [],
    currentStageScoreBps: 0,
    cycleRefusals: [],
    deduplicatedBranches: [],
    maxObservedDepth: 1,
    totalChildCallsIssued: 0,
    visitedEntityKeys: new Set([rootKey]),
  };
  let wave = [{
    activeAncestors: new Set([rootKey]),
    depth: 1,
    entityId: request.accountId,
    stageName: 'account',
  }];

  for (let depth = 1; depth <= budget.stageDepthCap && wave.length > 0; depth += 1) {
    await fetchBatchedLevelIntoCache({
      cache,
      cutoffSec: budget.timeCutoffEpochSeconds,
      dialect,
      executeSql,
      extractRowsArray,
      frontierNodes: wave,
      metrics,
    });
    if (depth < budget.stageDepthCap) {
      wave = collectAdmittedNextWave(wave, cache, budget, waveState);
    }
  }

  const workflow = await executeDynamicInvestigationWorkflow({
    profileConfig,
    readStageWithLinks: async (stageName, entityId, slotIndex = 0, cutoffSec) => {
      const key = `${stageName}:${entityId}`;
      if (!cache.has(key)) {
        await fetchBatchedLevelIntoCache({
          cache,
          cutoffSec,
          dialect,
          executeSql,
          extractRowsArray,
          frontierNodes: [{entityId, stageName}],
          metrics,
        });
      }
      const reduced = cache.get(key);
      return {
        discoveredLinks: reduced.discoveredLinks,
        span: objectFreeze({entityId, slotIndex, stageName}),
        stage: reduced.stage,
      };
    },
    request,
  });

  return objectFreeze({
    ...workflow,
    levelRoundTrips: metrics.levelRoundTrips,
    sqlQueryCount: metrics.sqlQueryCount,
    strategyId: dialect === 'mysql' ?
      'tidb-batched-level-pushdown-v2' : 'pg-batched-level-pushdown-v2',
  });
}

export {
  STAGE_PRIORITY,
  buildObservedPartitionPlacement,
  buildScenarioBV2DecisionFromInvestigation,
  classifyV2GraphShape,
  computeGraphTraceDigest,
  computeRolledStageDigests,
  evaluateScenarioBDynamicInvestigationOracle,
  evaluateScenarioBV3RequestOracle,
  executeBatchedLevelDynamicInvestigation,
  executeDynamicInvestigationWorkflow,
  filterStageCandidateLinks,
  parseLinkToken,
  parseV2EventPayloadLinks,
  resolveV2InvestigationBudget,
  runStageRowsScanQuery,
  shouldV2StagePropagate,
  sortDiscoveredLinkTokens,
  verifyAndAggregateV2StageRows,
  verifyScenarioBDynamicInvestigationResult,
};
