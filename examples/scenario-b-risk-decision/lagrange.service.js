/**
 * Scenario B (`tidb-distributed-risk-decision`) code-first risk-decision
 * service definitions.
 *
 * Implements the four canonical data-dependent execution shapes through
 * compiled WASM components, typed entity selectors, retained-view paged
 * accumulators, structured partials, and RequestCellCallBridge concurrent
 * fan-out:
 *   1. `local-only`: `account`
 *   2. `one-remote-stage`: `account -> merchant`
 *   3. `sequential`: `account -> merchant -> device`
 *   4. `fan-out`: `account -> {merchant, device, related-account}`
 *
 * Earlier stage results solely determine subsequent calls; the HTTP handler
 * never reads `expectedGraphShape`.
 */

import {Hono} from 'hono';
import {defineService} from '../../src/authoring/define-service.js';
import {distributed} from '../../src/authoring/distributed-operation.js';
import {sql} from '../../src/authoring/sql-template.js';

const SERVICE_VERSION = '1.0.0';
const MOUNT_PREFIX = '/risk';
const PAGE_ROW_BOUND = 32;
const EMITTED_STAGE_BYTES = 64;
const FLAGGED_WEIGHT_BPS = 25;
const LOCAL_ONLY_UPPER_BPS = 1000;
const FAN_OUT_LOWER_BPS = 5000;
const SEQUENTIAL_MERCHANT_LOWER_BPS = 2000;
const DECISION_BLOCK_LOWER_BPS = 6000;
const DECISION_REVIEW_LOWER_BPS = 1500;

const STAGE_NAME = Object.freeze({
  ACCOUNT: 'account',
  DEVICE: 'device',
  MERCHANT: 'merchant',
  RELATED_ACCOUNT: 'related-account',
});

const GRAPH_SHAPE = Object.freeze({
  FAN_OUT: 'fan-out',
  LOCAL_ONLY: 'local-only',
  ONE_REMOTE_STAGE: 'one-remote-stage',
  SEQUENTIAL: 'sequential',
});

const DECISION_OUTCOME = Object.freeze({
  APPROVE: 'APPROVE',
  BLOCK: 'BLOCK',
  REVIEW: 'REVIEW',
});

const REMOTE_BINDING = Object.freeze({
  DEVICE: 'device-risk--call--evaluate-device',
  MERCHANT: 'merchant-risk--call--evaluate-merchant',
  RELATED_ACCOUNT: 'related-account-risk--call--evaluate-related-account',
});

const STAGE_STATE_SCHEMA = Object.freeze({
  fields: {
    bytesScanned: {type: 'integer'},
    crossEntityAlertCount: {type: 'integer'},
    discoveredLinks: {items: {type: 'text'}, optional: true, type: 'array'},
    flaggedCount: {type: 'integer'},
    pagesProcessed: {type: 'integer'},
    rowsScanned: {type: 'integer'},
    sumAmountCents: {type: 'integer'},
    sumRiskPoints: {type: 'integer'},
  },
  type: 'record',
});

const STAGE_PARTIAL_SCHEMA = Object.freeze({
  fields: {
    bytesScanned: {type: 'integer'},
    crossEntityAlertCount: {type: 'integer'},
    discoveredLinks: {items: {type: 'text'}, optional: true, type: 'array'},
    flaggedCount: {type: 'integer'},
    nestedInvestigationJson: {optional: true, type: 'text'},
    pagesProcessed: {type: 'integer'},
    rowsScanned: {type: 'integer'},
    sumAmountCents: {type: 'integer'},
    sumRiskPoints: {type: 'integer'},
  },
  type: 'record',
});

// Derive standard 32-bit fractional root constants from primes at init.
const [INITIAL_WORDS, ROUND_WORDS] = (() => {
  const primes = [];
  for (let candidate = 2; primes.length < 64; candidate += 1) {
    let isPrime = true;
    for (let div = 2; div * div <= candidate; div += 1) {
      if (candidate % div === 0) {
        isPrime = false;
        break;
      }
    }
    if (isPrime) primes.push(candidate);
  }
  const toWord = (fraction) => Math.floor((fraction % 1) * 4294967296) >>> 0;
  const initWords = primes.slice(0, 8).map((p) => toWord(Math.sqrt(p)));
  const roundWords = primes.map((p) => toWord(Math.cbrt(p)));
  return [Object.freeze(initWords), Object.freeze(roundWords)];
})();

const UTF8_ENCODER = new globalThis.TextEncoder();
const SHA256_W = new Uint32Array(64);

function rotr32(x, n) {
  return (x >>> n) | (x << (32 - n));
}

function encodeUtf8Bytes(text) {
  return UTF8_ENCODER.encode(text);
}

function computeDigestHex(text) {
  const bytes = encodeUtf8Bytes(text);
  const bitLen = bytes.length * 8;
  const totalBytes = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(totalBytes);
  padded.set(bytes, 0);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(totalBytes - 8, Math.floor(bitLen / 4294967296), false);
  view.setUint32(totalBytes - 4, bitLen >>> 0, false);

  const [init0, init1, init2, init3, init4, init5, init6, init7] = INITIAL_WORDS;
  let h0 = init0;
  let h1 = init1;
  let h2 = init2;
  let h3 = init3;
  let h4 = init4;
  let h5 = init5;
  let h6 = init6;
  let h7 = init7;
  const w = SHA256_W;

  for (let offset = 0; offset < totalBytes; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let hh = h7;
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + s1 + ch + ROUND_WORDS[i] + w[i]) >>> 0;
      const s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + hh) >>> 0;
  }
  return (
    h0.toString(16).padStart(8, '0') +
    h1.toString(16).padStart(8, '0') +
    h2.toString(16).padStart(8, '0') +
    h3.toString(16).padStart(8, '0') +
    h4.toString(16).padStart(8, '0') +
    h5.toString(16).padStart(8, '0') +
    h6.toString(16).padStart(8, '0') +
    h7.toString(16).padStart(8, '0')
  );
}

const STAGE_PRIORITY = Object.freeze({
  'account': 0,
  'merchant': 1,
  'device': 2,
  'related-account': 3,
});
const DEFAULT_TIME_CUTOFF_SEC = 1730000000;
const WORKLOAD_VERSION_V2 = 'scenario-b-dynamic-investigation-v2';
const CALL_CONTEXT_KEY = '__lagrangeCallContext';

function compareCanonicalAsc(a, b) {
  return a < b ? -1 : (a > b ? 1 : 0);
}

function sortGuestLinkTokens(tokens) {
  const byToken = new Map();
  for (const raw of tokens || []) {
    const idx = typeof raw === 'string' ? raw.indexOf(':') : -1;
    if (idx <= 0 || idx >= raw.length - 1) continue;
    const stageName = raw.slice(0, idx);
    const entityId = raw.slice(idx + 1);
    if (STAGE_PRIORITY[stageName] === undefined) continue;
    const token = `${stageName}:${entityId}`;
    if (!byToken.has(token)) byToken.set(token, {entityId, stageName, token});
  }
  const items = [...byToken.values()];
  items.sort((a, b) => {
    const diff = STAGE_PRIORITY[a.stageName] - STAGE_PRIORITY[b.stageName];
    return diff !== 0 ? diff : compareCanonicalAsc(a.entityId, b.entityId);
  });
  return items.map((item) => item.token);
}

function extractGuestRowLinks(eventPayload, isFlagged) {
  if (!isFlagged || typeof eventPayload !== 'string' || !eventPayload.startsWith('v2|')) {
    return [];
  }
  const parts = eventPayload.split('|');
  if (parts.length < 3) return [];
  const tsPart = parts[1];
  const linksPart = parts[2];
  if (!tsPart.startsWith('ts=') || !linksPart.startsWith('links=')) return [];
  const ts = Number(tsPart.slice(3));
  if (!Number.isFinite(ts) || ts > DEFAULT_TIME_CUTOFF_SEC) return [];
  const rawLinks = linksPart.slice(6);
  if (!rawLinks || rawLinks === 'none') return [];
  return rawLinks.split(',').filter(Boolean);
}

function createInitialStageAccumulator() {
  return {
    bytesScanned: 0,
    crossEntityAlertCount: 0,
    discoveredLinks: [],
    flaggedCount: 0,
    pagesProcessed: 0,
    rowsScanned: 0,
    sumAmountCents: 0,
    sumRiskPoints: 0,
  };
}

function isEventRowFlagged(row) {
  return Number(
    row.flagged ?? row.chargeback_flag ?? row.failed_auth_count ?? 0,
  ) > 0;
}

const PAYLOAD_CHECKSUM_MULTIPLIER = 33;
const PAYLOAD_CHECKSUM_MODULUS = 10007;

function computeGuestPayloadChecksumBps(eventPayload) {
  let acc = 0;
  for (let i = 0; i < eventPayload.length; i += 1) {
    acc = (acc * PAYLOAD_CHECKSUM_MULTIPLIER + eventPayload.charCodeAt(i)) %
      PAYLOAD_CHECKSUM_MODULUS;
  }
  return acc;
}

function assertGuestRowPayloadChecksumValid(row, entityColumn) {
  const eventPayload = typeof row.event_payload === 'string' ? row.event_payload : '';
  if (eventPayload.length === 0) {
    return;
  }
  const observedChecksum = row.payload_checksum;
  if (observedChecksum === undefined || observedChecksum === null) {
    throw new Error(
      `SCENARIO_B_ROW_CHECKSUM_MISSING on ${entityColumn}=${row[entityColumn]} ` +
      `event=${row.event_id}`,
    );
  }
  const expectedChecksum = computeGuestPayloadChecksumBps(eventPayload);
  if (Number(observedChecksum) !== expectedChecksum) {
    throw new Error(
      `SCENARIO_B_ROW_CHECKSUM_MISMATCH on ${entityColumn}=${row[entityColumn]} ` +
      `event=${row.event_id}: expected ${expectedChecksum}, got ${observedChecksum}`,
    );
  }
}

function stepStageRows(state, rows, entityColumn, targetEntityId) {
  let bytesScanned = state.bytesScanned;
  let crossEntityAlertCount = state.crossEntityAlertCount;
  let flaggedCount = state.flaggedCount;
  let rowsScanned = state.rowsScanned;
  let sumAmountCents = state.sumAmountCents;
  let sumRiskPoints = state.sumRiskPoints;
  const linkTokens = Array.isArray(state.discoveredLinks) ? [...state.discoveredLinks] : [];

  for (const row of rows) {
    if (targetEntityId !== undefined && row[entityColumn] !== targetEntityId) {
      continue;
    }
    assertGuestRowPayloadChecksumValid(row, entityColumn);
    const flagged = isEventRowFlagged(row);
    rowsScanned += 1;
    bytesScanned += Number(row.byte_size ?? 0);
    sumAmountCents += Number(row.amount_cents ?? 0);
    sumRiskPoints += Number(row.risk_points ?? 0);
    if (flagged) {
      flaggedCount += 1;
    }
    if (Number(row.cross_entity_alert ?? 0) > 0) {
      crossEntityAlertCount += 1;
    }
    const rowLinks = extractGuestRowLinks(row.event_payload, flagged);
    for (const token of rowLinks) linkTokens.push(token);
  }
  return {
    bytesScanned,
    crossEntityAlertCount,
    discoveredLinks: sortGuestLinkTokens(linkTokens),
    flaggedCount,
    pagesProcessed: state.pagesProcessed + 1,
    rowsScanned,
    sumAmountCents,
    sumRiskPoints,
  };
}

const CHILD_BINDING_BY_STAGE = Object.freeze({
  'device': Object.freeze({
    bindingName: REMOTE_BINDING.DEVICE,
    paramName: 'deviceId',
  }),
  'merchant': Object.freeze({
    bindingName: REMOTE_BINDING.MERCHANT,
    paramName: 'merchantId',
  }),
  'related-account': Object.freeze({
    bindingName: REMOTE_BINDING.RELATED_ACCOUNT,
    paramName: 'relatedAccountId',
  }),
});

const V2_PROFILE_BUDGET_BY_ID = Object.freeze({
  'b0-lab-partitioned-v3': Object.freeze({
    maxChildCallsPerStage: 4, maxTotalChildCalls: 12, stageDepthCap: 4,
  }),
  'b0-smoke': Object.freeze({
    maxChildCallsPerStage: 4, maxTotalChildCalls: 12, stageDepthCap: 4,
  }),
  'b1-primary': Object.freeze({
    maxChildCallsPerStage: 4, maxTotalChildCalls: 12, stageDepthCap: 4,
  }),
  'b1-primary-v3': Object.freeze({
    maxChildCallsPerStage: 4, maxTotalChildCalls: 12, stageDepthCap: 4,
  }),
  'b2-large': Object.freeze({
    maxChildCallsPerStage: 4, maxTotalChildCalls: 20, stageDepthCap: 4,
  }),
  'b3-extended': Object.freeze({
    maxChildCallsPerStage: 4, maxTotalChildCalls: 32, stageDepthCap: 5,
  }),
});

function resolveV2ProfileBudget(profileId, body) {
  const base = V2_PROFILE_BUDGET_BY_ID[profileId] || V2_PROFILE_BUDGET_BY_ID['b0-smoke'];
  const stageDepthCap = Number.isSafeInteger(body?.stageDepthCap) && body.stageDepthCap > 0 ?
    body.stageDepthCap : base.stageDepthCap;
  const maxChildCallsPerStage =
    Number.isSafeInteger(body?.maxChildCallsPerStage) && body.maxChildCallsPerStage > 0 ?
      body.maxChildCallsPerStage : base.maxChildCallsPerStage;
  const maxTotalChildCalls =
    Number.isSafeInteger(body?.maxTotalChildCalls) && body.maxTotalChildCalls >= 0 ?
      body.maxTotalChildCalls : base.maxTotalChildCalls;
  return {maxChildCallsPerStage, maxTotalChildCalls, stageDepthCap};
}

function shouldGuestStagePropagate(stageName, scoreBps) {
  if (stageName === 'account') return scoreBps >= 1000;
  if (stageName === 'merchant') return scoreBps >= 2000;
  if (stageName === 'device') return scoreBps >= 1800;
  if (stageName === 'related-account') return scoreBps >= 2000;
  return false;
}

function parseGuestLinkToken(token) {
  const idx = typeof token === 'string' ? token.indexOf(':') : -1;
  if (idx <= 0 || idx >= token.length - 1) return null;
  const stageName = token.slice(0, idx);
  const entityId = token.slice(idx + 1);
  if (STAGE_PRIORITY[stageName] === undefined) return null;
  return {entityId, stageName, token: `${stageName}:${entityId}`};
}

function intAtLeastOr(value, minVal, fallback) {
  return Number.isSafeInteger(value) && value >= minVal ? value : fallback;
}

function arrayToSet(value) {
  return new Set(Array.isArray(value) ? value : []);
}

function parseInvestigationContext(rawContext) {
  let parsed = null;
  if (typeof rawContext === 'string' && rawContext.length > 0) {
    try {
      parsed = JSON.parse(rawContext);
    } catch {
      return null;
    }
  } else if (rawContext && typeof rawContext === 'object' && !Array.isArray(rawContext)) {
    parsed = rawContext;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return {
    activeAncestors: arrayToSet(parsed.a),
    depth: intAtLeastOr(parsed.d, 1, 1),
    maxChildCallsPerStage: intAtLeastOr(parsed.m, 1, 4),
    parentCanReclaim: parsed.p === 1 || parsed.p === true,
    remainingChildCalls: intAtLeastOr(parsed.r, 0, 0),
    stageDepthCap: intAtLeastOr(parsed.c, 1, 4),
    visitedEntityKeys: arrayToSet(parsed.v),
  };
}

function stageKeyOf(stage) {
  return `${stage.stageName}:${stage.entityId}`;
}

function edgeChildKey(edge) {
  return `${edge.childStage}:${edge.childEntityId}`;
}

function edgeParentKey(edge) {
  return `${edge.parentStage}:${edge.parentEntityId}`;
}

function partitionRemainingBudget(total, count) {
  if (count <= 0) return [];
  const safeTotal = Math.max(0, total);
  const base = Math.floor(safeTotal / count);
  const remainder = safeTotal % count;
  const shares = [];
  for (let i = 0; i < count; i += 1) {
    shares.push(base + (i < remainder ? 1 : 0));
  }
  return shares;
}

function stripStageSubtreeFields(stage) {
  const {
    discoveredLinks: _dl,
    nestedInvestigation: _ni,
    ...rest
  } = stage;
  return rest;
}

function selectAdmittedChildBranches({
  activeAncestors,
  ctx,
  currentStage,
  visitedEntityKeys,
}) {
  const nextVisited = new Set(visitedEntityKeys);
  const admitted = [];
  const deferredEdges = [];
  let budgetPrunedCount = 0;
  let cycleRefusedCount = 0;
  let deduplicatedBranchCount = 0;
  if (!shouldGuestStagePropagate(currentStage.stageName, currentStage.scoreBps)) {
    return {
      admitted, budgetPrunedCount, cycleRefusedCount, deduplicatedBranchCount,
      deferredEdges, nextVisited,
    };
  }
  const sortedTokens = sortGuestLinkTokens(currentStage.discoveredLinks);
  const childDepth = ctx.depth + 1;
  const ancestorList = [...activeAncestors];
  let stageChildCount = 0;
  for (const rawToken of sortedTokens) {
    const item = parseGuestLinkToken(rawToken);
    if (!item) continue;
    if (activeAncestors.has(item.token)) {
      cycleRefusedCount += 1;
      continue;
    }
    if (nextVisited.has(item.token)) {
      deduplicatedBranchCount += 1;
      continue;
    }
    if (childDepth > ctx.stageDepthCap || stageChildCount >= ctx.maxChildCallsPerStage) {
      budgetPrunedCount += 1;
      continue;
    }
    const edge = {
      childEntityId: item.entityId,
      childStage: item.stageName,
      depth: childDepth,
      parentEntityId: currentStage.entityId,
      parentStage: currentStage.stageName,
    };
    if (stageChildCount >= ctx.remainingChildCalls) {
      if (ctx.parentCanReclaim) {
        stageChildCount += 1;
        deferredEdges.push({...edge, ancestors: ancestorList});
      } else {
        budgetPrunedCount += 1;
      }
      continue;
    }
    nextVisited.add(item.token);
    stageChildCount += 1;
    admitted.push(edge);
  }
  return {
    admitted, budgetPrunedCount, cycleRefusedCount, deduplicatedBranchCount,
    deferredEdges, nextVisited,
  };
}

function buildChildBranchRequests({
  activeAncestors,
  admitted,
  ctx,
  nextVisited,
  remainingBudget,
}) {
  const totalBudget = Number.isSafeInteger(remainingBudget) ?
    remainingBudget : ctx.remainingChildCalls;
  const remainingAfterSelf = Math.max(0, totalBudget - admitted.length);
  const siblingShares = partitionRemainingBudget(remainingAfterSelf, admitted.length);
  const childCanReclaim = ctx.parentCanReclaim || admitted.length >= 2;
  const visitedList = [...nextVisited];
  const branches = [];
  for (let i = 0; i < admitted.length; i += 1) {
    const edge = admitted[i];
    const childSpec = CHILD_BINDING_BY_STAGE[edge.childStage];
    if (!childSpec) continue;
    const childKey = edgeChildKey(edge);
    const edgeAncestors = Array.isArray(edge.ancestors) ? edge.ancestors : [...activeAncestors];
    const childContext = {
      a: [...edgeAncestors, childKey],
      c: ctx.stageDepthCap,
      d: edge.depth,
      m: ctx.maxChildCallsPerStage,
      ...(childCanReclaim ? {p: 1} : {}),
      r: siblingShares[i],
      v: visitedList,
    };
    branches.push({
      arguments: {
        [childSpec.paramName]: edge.childEntityId,
        [CALL_CONTEXT_KEY]: childContext,
      },
      branchId: `${edge.childStage}-${edge.childEntityId}`,
      edge: {
        childEntityId: edge.childEntityId,
        childStage: edge.childStage,
        depth: edge.depth,
        parentEntityId: edge.parentEntityId,
        parentStage: edge.parentStage,
      },
      target: childSpec.bindingName,
    });
  }
  return branches;
}

function invokeChildBranchRequests(branches, callBounded, callFanOut) {
  if (branches.length === 0) {
    return {childResults: [], observedFanOutInFlight: 1};
  }
  if (branches.length >= 2 && typeof callFanOut === 'function') {
    const wireBranches = branches.map((b) => ({
      arguments: b.arguments,
      branchId: b.branchId,
      target: b.target,
    }));
    const fanOutOutcome = callFanOut(wireBranches, {withTrace: true});
    const observed = Number(fanOutOutcome?.trace?.maxConcurrentInFlight ?? 1);
    return {
      childResults: Array.isArray(fanOutOutcome?.results) ? fanOutOutcome.results : [],
      observedFanOutInFlight: Number.isFinite(observed) && observed >= 1 ? observed : 1,
    };
  }
  const childResults = [];
  for (const branch of branches) {
    childResults.push(callBounded(branch.target, branch.arguments));
  }
  return {childResults, observedFanOutInFlight: 1};
}

function indexSubtreeStages(stages) {
  const byKey = new Map();
  for (const stage of stages) {
    const key = stageKeyOf(stage);
    if (!byKey.has(key)) byKey.set(key, stripStageSubtreeFields(stage));
  }
  return byKey;
}

function addStageLocalCounters(acc, stageKey, delta) {
  let bucket = acc.localCountersByStageKey[stageKey];
  if (!bucket) {
    bucket = {b: 0, c: 0, d: 0};
    acc.localCountersByStageKey[stageKey] = bucket;
  }
  bucket.b += Number(delta?.b || 0);
  bucket.c += Number(delta?.c || 0);
  bucket.d += Number(delta?.d || 0);
}

function sumLocalStageCounters(localCountersByStageKey) {
  let budgetPrunedCount = 0;
  let cycleRefusedCount = 0;
  let deduplicatedBranchCount = 0;
  for (const entry of Object.values(localCountersByStageKey || {})) {
    budgetPrunedCount += Number(entry?.b || 0);
    cycleRefusedCount += Number(entry?.c || 0);
    deduplicatedBranchCount += Number(entry?.d || 0);
  }
  return {budgetPrunedCount, cycleRefusedCount, deduplicatedBranchCount};
}

function mergeSubtreeCounters(acc, childSubtree, prunedKeys) {
  acc.callsUsed += Number(childSubtree.callsUsed || 0);
  acc.fanOutMaxInFlight = Math.max(
    acc.fanOutMaxInFlight, Number(childSubtree.fanOutMaxInFlight || 1),
  );
  for (const [stageKey, counts] of Object.entries(childSubtree.localCountersByStageKey || {})) {
    if (!prunedKeys.has(stageKey)) {
      addStageLocalCounters(acc, stageKey, counts);
    }
  }
}

function mergeSubtreeDiscoveredEdges(acc, edges, stageByKey, targetStages, targetEdges) {
  const prunedKeys = new Set();
  for (const edge of edges) {
    const pKey = edgeParentKey(edge);
    const cKey = edgeChildKey(edge);
    if (prunedKeys.has(pKey)) {
      prunedKeys.add(cKey);
      continue;
    }
    if (acc.seenStageKeys.has(cKey)) {
      prunedKeys.add(cKey);
      addStageLocalCounters(acc, pKey, {d: 1});
      continue;
    }
    acc.seenStageKeys.add(cKey);
    targetEdges.push(edge);
    if (edge.depth > acc.maxObservedDepth) acc.maxObservedDepth = edge.depth;
    const stageRecord = stageByKey.get(cKey);
    if (stageRecord) targetStages.push(stageRecord);
  }
  return prunedKeys;
}

function appendUnseenSubtreeStages(acc, subStages, prunedKeys, targetStages) {
  for (const stage of subStages) {
    const key = stageKeyOf(stage);
    if (!acc.seenStageKeys.has(key) && !prunedKeys.has(key)) {
      acc.seenStageKeys.add(key);
      targetStages.push(stripStageSubtreeFields(stage));
    }
  }
}

function mergeChildSubtreeIntoAcc(acc, childSubtree, targetStages = acc.stages,
  targetEdges = acc.discoveredChildren) {
  if (!childSubtree) return;
  const subStages = (childSubtree.stages || []).slice(1);
  const stageByKey = indexSubtreeStages(subStages);
  const prunedKeys = mergeSubtreeDiscoveredEdges(
    acc, childSubtree.discoveredChildren || [], stageByKey, targetStages, targetEdges,
  );
  appendUnseenSubtreeStages(acc, subStages, prunedKeys, targetStages);
  for (const defEdge of childSubtree.deferredEdges || []) {
    if (!prunedKeys.has(edgeParentKey(defEdge))) acc.deferredEdges.push(defEdge);
  }
  mergeSubtreeCounters(acc, childSubtree, prunedKeys);
}

function findParentSubtreeInsertIndex(list, keyOfItem, parentKey, edgeParentsByChild) {
  const parentIdx = list.findIndex((item) => keyOfItem(item) === parentKey);
  if (parentIdx < 0) return list.length;
  const subtreeKeys = new Set([parentKey]);
  let insertIdx = parentIdx + 1;
  while (insertIdx < list.length) {
    const key = keyOfItem(list[insertIdx]);
    const pKey = edgeParentsByChild.get(key);
    if (pKey && subtreeKeys.has(pKey)) {
      subtreeKeys.add(key);
      insertIdx += 1;
    } else {
      break;
    }
  }
  return insertIdx;
}

function spliceDeferredBranchIntoAcc(acc, edge, childReduced) {
  const pKey = edgeParentKey(edge);
  const edgeParentsByChild = new Map();
  for (const existing of acc.discoveredChildren) {
    edgeParentsByChild.set(edgeChildKey(existing), edgeParentKey(existing));
  }
  const newStages = [stripStageSubtreeFields(childReduced)];
  const newEdges = [{...edge, stageDigest: childReduced.stageDigest}];
  if (edge.depth > acc.maxObservedDepth) acc.maxObservedDepth = edge.depth;
  mergeChildSubtreeIntoAcc(acc, childReduced.nestedInvestigation, newStages, newEdges);
  const stageIdx = findParentSubtreeInsertIndex(
    acc.stages, stageKeyOf, pKey, edgeParentsByChild,
  );
  acc.stages.splice(stageIdx, 0, ...newStages);
  const edgeIdx = findParentSubtreeInsertIndex(
    acc.discoveredChildren, edgeChildKey, pKey, edgeParentsByChild,
  );
  acc.discoveredChildren.splice(edgeIdx, 0, ...newEdges);
}

function createInvestigationFoldAccumulator(currentStage, depth, localCounts,
  observedFanOutInFlight, directCallCount) {
  const selfKey = stageKeyOf(currentStage);
  return {
    callsUsed: directCallCount,
    deferredEdges: [...(localCounts.deferredEdges || [])],
    discoveredChildren: [],
    fanOutMaxInFlight: observedFanOutInFlight,
    localCountersByStageKey: {
      [selfKey]: {
        b: Number(localCounts.budgetPrunedCount || 0),
        c: Number(localCounts.cycleRefusedCount || 0),
        d: Number(localCounts.deduplicatedBranchCount || 0),
      },
    },
    maxObservedDepth: depth,
    rootDepth: depth,
    seenStageKeys: new Set([selfKey]),
    stages: [stripStageSubtreeFields(currentStage)],
  };
}

function selectReclaimedDeferredWave(acc, pending, remaining, parentCanReclaim) {
  const waveEdges = [];
  const carryDeferred = [];
  for (const defEdge of pending) {
    const cKey = edgeChildKey(defEdge);
    if (acc.seenStageKeys.has(cKey)) {
      addStageLocalCounters(acc, edgeParentKey(defEdge), {d: 1});
      continue;
    }
    if (waveEdges.length >= remaining) {
      if (parentCanReclaim) {
        carryDeferred.push(defEdge);
      } else {
        addStageLocalCounters(acc, edgeParentKey(defEdge), {b: 1});
      }
      continue;
    }
    acc.seenStageKeys.add(cKey);
    waveEdges.push(defEdge);
  }
  return {carryDeferred, waveEdges};
}

function expandReclaimedDeferredWaves({
  acc, activeAncestors, callBounded, callFanOut, ctx,
}) {
  let remaining = ctx.remainingChildCalls - acc.callsUsed;
  while (acc.deferredEdges.length > 0 && remaining > 0) {
    const pending = acc.deferredEdges;
    acc.deferredEdges = [];
    const {carryDeferred, waveEdges} = selectReclaimedDeferredWave(
      acc, pending, remaining, ctx.parentCanReclaim,
    );
    if (waveEdges.length === 0) {
      acc.deferredEdges = carryDeferred;
      break;
    }
    const waveBranches = buildChildBranchRequests({
      activeAncestors,
      admitted: waveEdges,
      ctx,
      nextVisited: acc.seenStageKeys,
      remainingBudget: remaining,
    });
    const {childResults, observedFanOutInFlight} = invokeChildBranchRequests(
      waveBranches, callBounded, callFanOut,
    );
    acc.callsUsed += waveBranches.length;
    acc.fanOutMaxInFlight = Math.max(acc.fanOutMaxInFlight, observedFanOutInFlight);
    for (let i = 0; i < waveBranches.length; i += 1) {
      const childReduced = childResults[i];
      if (!childReduced) continue;
      spliceDeferredBranchIntoAcc(acc, waveBranches[i].edge, childReduced);
    }
    for (const defEdge of carryDeferred) acc.deferredEdges.push(defEdge);
    remaining = ctx.remainingChildCalls - acc.callsUsed;
  }
  if (!ctx.parentCanReclaim && acc.deferredEdges.length > 0) {
    for (const defEdge of acc.deferredEdges) {
      addStageLocalCounters(acc, edgeParentKey(defEdge), {b: 1});
    }
    acc.deferredEdges = [];
  }
}

function buildInvestigationSnapshot(acc) {
  const {
    budgetPrunedCount,
    cycleRefusedCount,
    deduplicatedBranchCount,
  } = sumLocalStageCounters(acc.localCountersByStageKey);
  return {
    budgetPrunedCount,
    callsUsed: acc.callsUsed,
    cycleRefusedCount,
    deduplicatedBranchCount,
    ...(acc.deferredEdges.length > 0 ? {deferredEdges: acc.deferredEdges} : {}),
    discoveredChildren: acc.discoveredChildren,
    fanOutMaxInFlight: acc.fanOutMaxInFlight,
    localCountersByStageKey: acc.localCountersByStageKey,
    maxObservedDepth: acc.maxObservedDepth,
    rootDepth: acc.rootDepth,
    stages: acc.stages,
  };
}

function serializeInvestigationAcc(acc) {
  return JSON.stringify(buildInvestigationSnapshot(acc));
}

function foldChildSubtrees({
  activeAncestors,
  branches,
  callBounded,
  callFanOut,
  childResults,
  ctx,
  currentStage,
  localCounts,
  observedFanOutInFlight,
}) {
  const acc = createInvestigationFoldAccumulator(
    currentStage, ctx.depth, localCounts, observedFanOutInFlight, branches.length,
  );
  for (const branch of branches) acc.seenStageKeys.add(edgeChildKey(branch.edge));
  for (let i = 0; i < branches.length; i += 1) {
    const {edge} = branches[i];
    const childReduced = childResults[i];
    if (!childReduced) continue;
    acc.stages.push(stripStageSubtreeFields(childReduced));
    acc.discoveredChildren.push({...edge, stageDigest: childReduced.stageDigest});
    if (edge.depth > acc.maxObservedDepth) acc.maxObservedDepth = edge.depth;
    mergeChildSubtreeIntoAcc(acc, childReduced.nestedInvestigation);
  }
  expandReclaimedDeferredWaves({acc, activeAncestors, callBounded, callFanOut, ctx});
  return serializeInvestigationAcc(acc);
}

function tryExpandGuestNestedInvestigation(
  state,
  entityId,
  stageName,
  rawContext,
  callBounded,
  callFanOut,
) {
  const ctx = parseInvestigationContext(rawContext);
  if (!ctx || typeof callBounded !== 'function') return null;
  const currentStage = reduceStagePartials([[String(entityId), state]], stageName, entityId);
  const selfKey = stageKeyOf(currentStage);
  const activeAncestors = new Set(ctx.activeAncestors);
  activeAncestors.add(selfKey);
  const visitedEntityKeys = new Set(ctx.visitedEntityKeys);
  visitedEntityKeys.add(selfKey);
  const selection = selectAdmittedChildBranches({
    activeAncestors,
    ctx,
    currentStage,
    visitedEntityKeys,
  });
  const branches = buildChildBranchRequests({
    activeAncestors,
    admitted: selection.admitted,
    ctx,
    nextVisited: selection.nextVisited,
    remainingBudget: ctx.remainingChildCalls,
  });
  const {childResults, observedFanOutInFlight} = invokeChildBranchRequests(
    branches, callBounded, callFanOut,
  );
  return foldChildSubtrees({
    activeAncestors,
    branches,
    callBounded,
    callFanOut,
    childResults,
    ctx,
    currentStage,
    localCounts: selection,
    observedFanOutInFlight,
  });
}

function emitStageAccumulator(
  state,
  entityId,
  stageName,
  emit,
  callBounded,
  callFanOut,
  rawContext,
) {
  if (state.rowsScanned > 0) {
    const nestedInvestigationJson = tryExpandGuestNestedInvestigation(
      state,
      entityId,
      stageName,
      rawContext,
      callBounded,
      callFanOut,
    );
    emit(String(entityId), {
      bytesScanned: state.bytesScanned,
      crossEntityAlertCount: state.crossEntityAlertCount,
      discoveredLinks: Array.isArray(state.discoveredLinks) ? state.discoveredLinks : [],
      flaggedCount: state.flaggedCount,
      ...(nestedInvestigationJson ? {nestedInvestigationJson} : {}),
      pagesProcessed: state.pagesProcessed,
      rowsScanned: state.rowsScanned,
      sumAmountCents: state.sumAmountCents,
      sumRiskPoints: state.sumRiskPoints,
    });
  }
  return {
    pagesProcessed: state.pagesProcessed,
    rowsScanned: state.rowsScanned,
  };
}

function accumulatePartialIntoTotals(totals, partial) {
  totals.contributingShards += 1;
  totals.bytesScanned += Number(partial.bytesScanned || 0);
  totals.crossEntityAlertCount += Number(partial.crossEntityAlertCount || 0);
  totals.flaggedCount += Number(partial.flaggedCount || 0);
  totals.pagesProcessed += Number(partial.pagesProcessed || 0);
  totals.rowsScanned += Number(partial.rowsScanned || 0);
  totals.sumAmountCents += Number(partial.sumAmountCents || 0);
  totals.sumRiskPoints += Number(partial.sumRiskPoints || 0);
  if (Array.isArray(partial.discoveredLinks)) {
    for (const token of partial.discoveredLinks) totals.mergedLinks.push(token);
  }
  if (typeof partial.nestedInvestigationJson === 'string') {
    totals.shardInvestigations.push(JSON.parse(partial.nestedInvestigationJson));
  }
}

function mergeShardNestedInvestigations(reducedStage, shardInvestigations) {
  const first = shardInvestigations[0] || {};
  const rootDepth = intAtLeastOr(first.rootDepth, 1, 1);
  const acc = {
    callsUsed: 0,
    deferredEdges: [],
    discoveredChildren: [],
    fanOutMaxInFlight: 1,
    localCountersByStageKey: {},
    maxObservedDepth: rootDepth,
    rootDepth,
    seenStageKeys: new Set([stageKeyOf(reducedStage)]),
    stages: [stripStageSubtreeFields(reducedStage)],
  };
  for (const shardInv of shardInvestigations) {
    mergeChildSubtreeIntoAcc(acc, shardInv);
  }
  return buildInvestigationSnapshot(acc);
}

function reduceStagePartials(partials, stageName, entityId) {
  const totals = {
    bytesScanned: 0,
    contributingShards: 0,
    crossEntityAlertCount: 0,
    flaggedCount: 0,
    mergedLinks: [],
    pagesProcessed: 0,
    rowsScanned: 0,
    shardInvestigations: [],
    sumAmountCents: 0,
    sumRiskPoints: 0,
  };
  for (const [, partial] of partials) accumulatePartialIntoTotals(totals, partial);
  const {
    bytesScanned, contributingShards, crossEntityAlertCount, flaggedCount,
    mergedLinks, pagesProcessed, rowsScanned, shardInvestigations,
    sumAmountCents, sumRiskPoints,
  } = totals;
  const scoreBps = sumRiskPoints + (flaggedCount * FLAGGED_WEIGHT_BPS);
  const stageDigest = computeDigestHex(JSON.stringify({
    stageName, entityId, rowsScanned, bytesScanned, sumAmountCents,
    sumRiskPoints, flaggedCount, crossEntityAlertCount, scoreBps,
  }));
  const baseStage = {
    bytesScanned, contributingShards, crossEntityAlertCount,
    discoveredLinks: sortGuestLinkTokens(mergedLinks),
    emittedBytes: EMITTED_STAGE_BYTES, entityId, flaggedCount,
    pagesProcessed, rowsScanned, scoreBps, stageDigest, stageName,
    sumAmountCents, sumRiskPoints,
  };
  if (shardInvestigations.length === 0) return baseStage;
  const nestedInvestigation = mergeShardNestedInvestigations(baseStage, shardInvestigations);
  return {...baseStage, nestedInvestigation};
}

function createStageOperation({
  entityColumn,
  paramName,
  stageName,
  statementText,
}) {
  return distributed({
    pageKey: ['event_id'],
    pageRowBound: PAGE_ROW_BOUND,
    parameters: [
      {name: paramName, nullable: false, type: 'text'},
    ],
    partialSchema: STAGE_PARTIAL_SCHEMA,
    stateSchema: STAGE_STATE_SCHEMA,
    statement: statementText,
    init() {
      return createInitialStageAccumulator();
    },
    step(state, pageRows, args) {
      return stepStageRows(state, pageRows, entityColumn, args?.[paramName]);
    },
    finish(state, args, {callBounded, callFanOut, emit}) {
      return emitStageAccumulator(
        state, args?.[paramName], stageName, emit, callBounded, callFanOut,
        args?.[CALL_CONTEXT_KEY],
      );
    },
    run(rows, args, {callBounded, callFanOut, emit}) {
      const next = stepStageRows(
        createInitialStageAccumulator(),
        rows,
        entityColumn,
        args?.[paramName],
      );
      return emitStageAccumulator(
        next, args?.[paramName], stageName, emit, callBounded, callFanOut,
        args?.[CALL_CONTEXT_KEY],
      );
    },
    reduce(partials, args) {
      return reduceStagePartials(partials, stageName, args?.[paramName]);
    },
  });
}

const evaluateAccount = createStageOperation({
  entityColumn: 'account_id',
  paramName: 'accountId',
  stageName: STAGE_NAME.ACCOUNT,
  statementText: sql`SELECT event_id, account_id, amount_cents, risk_points, flagged, cross_entity_alert, payload_checksum, event_payload, byte_size FROM account_events WHERE account_id = $1 ORDER BY event_id ASC`,
});

const evaluateMerchant = createStageOperation({
  entityColumn: 'merchant_id',
  paramName: 'merchantId',
  stageName: STAGE_NAME.MERCHANT,
  statementText: sql`SELECT event_id, merchant_id, amount_cents, risk_points, chargeback_flag, payload_checksum, event_payload, byte_size FROM merchant_events WHERE merchant_id = $1 ORDER BY event_id ASC`,
});

const evaluateDevice = createStageOperation({
  entityColumn: 'device_id',
  paramName: 'deviceId',
  stageName: STAGE_NAME.DEVICE,
  statementText: sql`SELECT event_id, device_id, risk_points, failed_auth_count, payload_checksum, event_payload, byte_size FROM device_events WHERE device_id = $1 ORDER BY event_id ASC`,
});

const evaluateRelatedAccount = createStageOperation({
  entityColumn: 'related_account_id',
  paramName: 'relatedAccountId',
  stageName: STAGE_NAME.RELATED_ACCOUNT,
  statementText: sql`SELECT event_id, related_account_id, risk_points, flagged, payload_checksum, event_payload, byte_size FROM related_account_events WHERE related_account_id = $1 ORDER BY event_id ASC`,
});

function classifyDecisionOutcome(totalScoreBps) {
  if (totalScoreBps >= DECISION_BLOCK_LOWER_BPS) {
    return DECISION_OUTCOME.BLOCK;
  }
  if (totalScoreBps >= DECISION_REVIEW_LOWER_BPS) {
    return DECISION_OUTCOME.REVIEW;
  }
  return DECISION_OUTCOME.APPROVE;
}

function classifyGuestV2GraphShape(maxObservedDepth, visitedStageCount, cycleRefusedCount) {
  if (visitedStageCount <= 1 || maxObservedDepth <= 1) return GRAPH_SHAPE.LOCAL_ONLY;
  if (maxObservedDepth === 2) {
    return visitedStageCount <= 2 ? GRAPH_SHAPE.ONE_REMOTE_STAGE : GRAPH_SHAPE.FAN_OUT;
  }
  if (maxObservedDepth === 3) {
    if (visitedStageCount === 3) return GRAPH_SHAPE.SEQUENTIAL;
    if (visitedStageCount <= 8) return 'nested-two-hop-fanout';
    return 'nested-wide-correlation';
  }
  if (cycleRefusedCount > 0 || visitedStageCount > 4) return 'nested-cycle-bounded-dag';
  return 'nested-three-hop-chain';
}

function computeGuestRolledStageDigests(stages) {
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
      computeDigestHex(JSON.stringify(list.map((s) => `${s.entityId}:${s.stageDigest}`)));
  }
  return digests;
}

function buildGuestV2DecisionResponse(requestId, accountStage) {
  const inv = accountStage.nestedInvestigation || {};
  const stages = Array.isArray(inv.stages) && inv.stages.length > 0 ?
    inv.stages : [accountStage];
  const discoveredChildren = Array.isArray(inv.discoveredChildren) ? inv.discoveredChildren : [];
  const maxObservedDepth = Number(inv.maxObservedDepth ?? 1);
  const visitedStageCount = stages.length;
  const deduplicatedBranchCount = Number(inv.deduplicatedBranchCount ?? 0);
  const cycleRefusedCount = Number(inv.cycleRefusedCount ?? 0);
  const budgetPrunedCount = Number(inv.budgetPrunedCount ?? 0);
  const fanOutMaxInFlight = Number(inv.fanOutMaxInFlight ?? 1);
  const actualGraphShape = classifyGuestV2GraphShape(
    maxObservedDepth, visitedStageCount, cycleRefusedCount,
  );
  const sequentialRemoteRounds = Math.max(0, maxObservedDepth - 1);

  let totalScoreBps = 0;
  let totalRowsScanned = 0;
  let totalBytesScanned = 0;
  let totalEmittedBytes = 0;
  for (const stage of stages) {
    totalScoreBps += stage.scoreBps;
    totalRowsScanned += stage.rowsScanned;
    totalBytesScanned += stage.bytesScanned;
    totalEmittedBytes += stage.emittedBytes;
  }

  const decision = classifyDecisionOutcome(totalScoreBps);
  const stageDigests = computeGuestRolledStageDigests(stages);
  const graphTraceDigest = computeDigestHex(JSON.stringify({
    actualGraphShape,
    budgetPrunedCount,
    cycleRefusedCount,
    deduplicatedBranchCount,
    edges: discoveredChildren.map(
      (e) =>
        `${e.depth}:${e.parentStage}:${e.parentEntityId}->` +
        `${e.childStage}:${e.childEntityId}:${e.stageDigest}`,
    ),
    maxObservedDepth,
    visitedStageCount,
  }));
  const decisionPayload = {
    requestId,
    workloadVersion: WORKLOAD_VERSION_V2,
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
  const decisionPayloadText = JSON.stringify(decisionPayload);
  const decisionBytes = encodeUtf8Bytes(decisionPayloadText).byteLength;
  const oracleDigest = computeDigestHex(decisionPayloadText);

  return {
    requestId,
    workloadVersion: WORKLOAD_VERSION_V2,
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
    execution: {
      fanOutMaxInFlight,
      service: 'account-risk',
      stageCount: visitedStageCount,
      version: SERVICE_VERSION,
    },
  };
}

const app = new Hono();
app.onError((err) => {
  throw err;
});

app.get('/risk/health', (c) => c.json({
  ok: true,
  service: 'account-risk',
  version: SERVICE_VERSION,
}));

function buildV2NestedTraceHeaderValue(accountStage) {
  const inv = accountStage.nestedInvestigation || null;
  const nestedEdges = Array.isArray(inv?.discoveredChildren) ? inv.discoveredChildren : [];
  return JSON.stringify({
    discoveredChildren: nestedEdges.map((edge) => ({
      childBindingName: CHILD_BINDING_BY_STAGE[edge.childStage]?.bindingName || null,
      childEntityId: edge.childEntityId,
      childStage: edge.childStage,
      depth: edge.depth,
      parentEntityId: edge.parentEntityId,
      parentStage: edge.parentStage,
      stageDigest: edge.stageDigest,
    })),
    nestedCallCount: nestedEdges.length,
    originCellWorld: inv ? 'call-cell' : 'request-cell',
  });
}

async function resolveV1DecisionStages(lagrange, accountStage, ids) {
  if (accountStage.scoreBps < LOCAL_ONLY_UPPER_BPS) {
    return {
      actualGraphShape: GRAPH_SHAPE.LOCAL_ONLY,
      fanOutMaxInFlight: 1,
      sequentialRemoteRounds: 0,
      stages: [accountStage],
    };
  }
  if (accountStage.scoreBps >= FAN_OUT_LOWER_BPS && accountStage.crossEntityAlertCount > 0) {
    const fanOutOutcome = await lagrange.fanOut([
      {
        arguments: {merchantId: ids.merchantId},
        branchId: STAGE_NAME.MERCHANT,
        target: REMOTE_BINDING.MERCHANT,
      },
      {
        arguments: {deviceId: ids.deviceId},
        branchId: STAGE_NAME.DEVICE,
        target: REMOTE_BINDING.DEVICE,
      },
      {
        arguments: {relatedAccountId: ids.relatedAccountId},
        branchId: STAGE_NAME.RELATED_ACCOUNT,
        target: REMOTE_BINDING.RELATED_ACCOUNT,
      },
    ], {withTrace: true});
    const [merchantStage, deviceStage, relatedAccountStage] = fanOutOutcome.results;
    return {
      actualGraphShape: GRAPH_SHAPE.FAN_OUT,
      fanOutMaxInFlight: fanOutOutcome.trace?.maxConcurrentInFlight ?? 0,
      sequentialRemoteRounds: 1,
      stages: [accountStage, merchantStage, deviceStage, relatedAccountStage],
    };
  }
  const merchantStage = await lagrange.call(
    REMOTE_BINDING.MERCHANT,
    {merchantId: ids.merchantId},
  );
  if (merchantStage.scoreBps >= SEQUENTIAL_MERCHANT_LOWER_BPS) {
    const deviceStage = await lagrange.call(
      REMOTE_BINDING.DEVICE,
      {deviceId: ids.deviceId},
    );
    return {
      actualGraphShape: GRAPH_SHAPE.SEQUENTIAL,
      fanOutMaxInFlight: 1,
      sequentialRemoteRounds: 2,
      stages: [accountStage, merchantStage, deviceStage],
    };
  }
  return {
    actualGraphShape: GRAPH_SHAPE.ONE_REMOTE_STAGE,
    fanOutMaxInFlight: 1,
    sequentialRemoteRounds: 1,
    stages: [accountStage, merchantStage],
  };
}

function buildV1DecisionPayload(requestId, resolved) {
  const {actualGraphShape, fanOutMaxInFlight, sequentialRemoteRounds, stages} = resolved;
  let totalScoreBps = 0;
  let totalRowsScanned = 0;
  let totalBytesScanned = 0;
  let totalEmittedBytes = 0;
  const stageDigests = {};
  for (const stage of stages) {
    totalScoreBps += stage.scoreBps;
    totalRowsScanned += stage.rowsScanned;
    totalBytesScanned += stage.bytesScanned;
    totalEmittedBytes += stage.emittedBytes;
    stageDigests[stage.stageName] = stage.stageDigest;
  }
  const decision = classifyDecisionOutcome(totalScoreBps);
  const decisionPayloadText = JSON.stringify({
    requestId, actualGraphShape, decision, totalScoreBps, stageDigests,
  });
  return {
    requestId, actualGraphShape, decision, totalScoreBps, sequentialRemoteRounds,
    totalRowsScanned, totalBytesScanned, totalEmittedBytes,
    decisionBytes: encodeUtf8Bytes(decisionPayloadText).byteLength,
    stageDigests,
    oracleDigest: computeDigestHex(decisionPayloadText),
    execution: {
      fanOutMaxInFlight,
      service: 'account-risk',
      stageCount: stages.length,
      version: SERVICE_VERSION,
    },
  };
}

function parseDecisionBody(body) {
  const {
    accountId, deviceId, merchantId, profileId, relatedAccountId, requestId, workloadVersion,
  } = body || {};
  if (!requestId || !accountId) return {error: 'missing_required_entity_ids'};
  const isV2Request = workloadVersion === WORKLOAD_VERSION_V2 ||
    (!merchantId && !deviceId && !relatedAccountId);
  if (!isV2Request && (!merchantId || !deviceId || !relatedAccountId)) {
    return {error: 'missing_required_entity_ids'};
  }
  return {
    accountId, deviceId, isV2Request, merchantId, profileId, relatedAccountId, requestId,
  };
}

app.post('/risk/decision', async (c) => {
  let body;
  try {
    body = JSON.parse(await c.req.text());
  } catch {
    return c.json({code: 'invalid_json'}, 400);
  }
  const req = parseDecisionBody(body);
  if (req.error) return c.json({code: req.error}, 400);
  const profileBudget = req.isV2Request ? resolveV2ProfileBudget(req.profileId, body) : null;
  const accountArgs = req.isV2Request ? {
    accountId: req.accountId,
    [CALL_CONTEXT_KEY]: {
      a: [`account:${req.accountId}`],
      c: profileBudget.stageDepthCap,
      d: 1,
      m: profileBudget.maxChildCallsPerStage,
      r: profileBudget.maxTotalChildCalls,
      v: [`account:${req.accountId}`],
    },
  } : {accountId: req.accountId};

  const accountStage = await c.env.lagrange.call(evaluateAccount, accountArgs);
  if (req.isV2Request) {
    c.header('x-lagrange-nested-trace', buildV2NestedTraceHeaderValue(accountStage));
    return c.json(buildGuestV2DecisionResponse(req.requestId, accountStage));
  }
  const resolved = await resolveV1DecisionStages(c.env.lagrange, accountStage, req);
  return c.json(buildV1DecisionPayload(req.requestId, resolved));
});

const accountRiskService = defineService({
  dependencies: [
    REMOTE_BINDING.MERCHANT,
    REMOTE_BINDING.DEVICE,
    REMOTE_BINDING.RELATED_ACCOUNT,
  ],
  fetch: (request, env) => app.fetch(request, env),
  mount: MOUNT_PREFIX,
  name: 'account-risk',
  operations: {
    evaluateAccount,
    evaluateDevice,
    evaluateMerchant,
    evaluateRelatedAccount,
  },
  version: SERVICE_VERSION,
});

const merchantRiskService = defineService({
  fetch: (request, env) => app.fetch(request, env),
  mount: '/merchant-risk',
  name: 'merchant-risk',
  operations: {
    evaluateMerchant,
  },
  version: SERVICE_VERSION,
});

const deviceRiskService = defineService({
  fetch: (request, env) => app.fetch(request, env),
  mount: '/device-risk',
  name: 'device-risk',
  operations: {
    evaluateDevice,
  },
  version: SERVICE_VERSION,
});

const relatedAccountRiskService = defineService({
  fetch: (request, env) => app.fetch(request, env),
  mount: '/related-account-risk',
  name: 'related-account-risk',
  operations: {
    evaluateRelatedAccount,
  },
  version: SERVICE_VERSION,
});

export {
  accountRiskService,
  computeDigestHex,
  deviceRiskService,
  evaluateAccount,
  evaluateDevice,
  evaluateMerchant,
  evaluateRelatedAccount,
  merchantRiskService,
  relatedAccountRiskService,
};
export default accountRiskService;
