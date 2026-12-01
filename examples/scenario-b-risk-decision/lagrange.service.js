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

function admitGuestChildBranches({
  activeAncestors,
  depth,
  discoveredLinks,
  entityId,
  invState,
  scoreBps,
  stageName,
}) {
  if (!shouldGuestStagePropagate(stageName, scoreBps)) return [];
  const sortedTokens = sortGuestLinkTokens(discoveredLinks);
  const childDepth = depth + 1;
  const admitted = [];
  let stageChildCount = 0;

  for (const rawToken of sortedTokens) {
    const item = parseGuestLinkToken(rawToken);
    if (!item) continue;
    const edge = {
      childEntityId: item.entityId,
      childStage: item.stageName,
      depth: childDepth,
      parentEntityId: entityId,
      parentStage: stageName,
    };
    if (activeAncestors.has(item.token)) {
      invState.cycleRefusedCount += 1;
      continue;
    }
    if (invState.visitedEntityKeys.has(item.token)) {
      invState.deduplicatedBranchCount += 1;
      continue;
    }
    if (childDepth > invState.stageDepthCap ||
        stageChildCount >= invState.maxChildCallsPerStage ||
        invState.totalChildCallsIssued >= invState.maxTotalChildCalls) {
      invState.budgetPrunedCount += 1;
      continue;
    }
    invState.visitedEntityKeys.add(item.token);
    stageChildCount += 1;
    invState.totalChildCallsIssued += 1;
    if (childDepth > invState.maxObservedDepth) {
      invState.maxObservedDepth = childDepth;
    }
    admitted.push(edge);
  }
  if (admitted.length > invState.fanOutMaxInFlight) {
    invState.fanOutMaxInFlight = admitted.length;
  }
  return admitted;
}

function expandGuestNestedStage({
  activeAncestors,
  callBounded,
  currentStage,
  depth,
  invState,
}) {
  const admitted = admitGuestChildBranches({
    activeAncestors,
    depth,
    discoveredLinks: currentStage.discoveredLinks,
    entityId: currentStage.entityId,
    invState,
    scoreBps: currentStage.scoreBps,
    stageName: currentStage.stageName,
  });
  const scannedChildren = [];
  for (const edge of admitted) {
    const childSpec = CHILD_BINDING_BY_STAGE[edge.childStage];
    if (!childSpec) continue;
    const childReduced = callBounded(childSpec.bindingName, {
      [childSpec.paramName]: edge.childEntityId,
    });
    scannedChildren.push({childReduced, childSpec, edge});
  }
  for (const {childReduced, edge} of scannedChildren) {
    invState.stages.push(childReduced);
    invState.discoveredChildren.push({
      ...edge,
      stageDigest: childReduced.stageDigest,
    });
    const nextAncestors = new Set(activeAncestors);
    nextAncestors.add(`${edge.childStage}:${edge.childEntityId}`);
    expandGuestNestedStage({
      activeAncestors: nextAncestors,
      callBounded,
      currentStage: childReduced,
      depth: edge.depth,
      invState,
    });
  }
}

function tryExpandGuestNestedInvestigation(state, entityId, stageName, callBounded) {
  if (stageName !== STAGE_NAME.ACCOUNT ||
      typeof callBounded !== 'function' ||
      !Array.isArray(state.discoveredLinks) ||
      state.discoveredLinks.length === 0) {
    return null;
  }
  const rootStage = reduceStagePartials([[String(entityId), state]], stageName, entityId);
  const invState = {
    budgetPrunedCount: 0,
    cycleRefusedCount: 0,
    deduplicatedBranchCount: 0,
    discoveredChildren: [],
    fanOutMaxInFlight: 1,
    maxChildCallsPerStage: 4,
    maxObservedDepth: 1,
    maxTotalChildCalls: 12,
    stageDepthCap: 4,
    stages: [rootStage],
    totalChildCallsIssued: 0,
    visitedEntityKeys: new Set([`account:${entityId}`]),
  };
  expandGuestNestedStage({
    activeAncestors: new Set([`account:${entityId}`]),
    callBounded,
    currentStage: rootStage,
    depth: 1,
    invState,
  });
  return JSON.stringify({
    budgetPrunedCount: invState.budgetPrunedCount,
    cycleRefusedCount: invState.cycleRefusedCount,
    deduplicatedBranchCount: invState.deduplicatedBranchCount,
    discoveredChildren: invState.discoveredChildren,
    fanOutMaxInFlight: invState.fanOutMaxInFlight,
    maxObservedDepth: invState.maxObservedDepth,
    stages: invState.stages.map(({discoveredLinks: _dl, ...s}) => s),
  });
}

function emitStageAccumulator(state, entityId, stageName, emit, callBounded) {
  if (state.rowsScanned > 0) {
    const nestedInvestigationJson = tryExpandGuestNestedInvestigation(
      state,
      entityId,
      stageName,
      callBounded,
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

function reduceStagePartials(partials, stageName, entityId) {
  let bytesScanned = 0;
  let crossEntityAlertCount = 0;
  let flaggedCount = 0;
  let pagesProcessed = 0;
  let rowsScanned = 0;
  let sumAmountCents = 0;
  let sumRiskPoints = 0;
  let contributingShards = 0;
  let nestedInvestigation = null;
  const mergedLinks = [];

  for (const [, partial] of partials) {
    contributingShards += 1;
    bytesScanned += Number(partial.bytesScanned ?? 0);
    crossEntityAlertCount += Number(partial.crossEntityAlertCount ?? 0);
    flaggedCount += Number(partial.flaggedCount ?? 0);
    pagesProcessed += Number(partial.pagesProcessed ?? 0);
    rowsScanned += Number(partial.rowsScanned ?? 0);
    sumAmountCents += Number(partial.sumAmountCents ?? 0);
    sumRiskPoints += Number(partial.sumRiskPoints ?? 0);
    for (const token of partial.discoveredLinks || []) mergedLinks.push(token);
    if (!nestedInvestigation && typeof partial.nestedInvestigationJson === 'string') {
      nestedInvestigation = JSON.parse(partial.nestedInvestigationJson);
    }
  }
  const scoreBps = sumRiskPoints + (flaggedCount * FLAGGED_WEIGHT_BPS);
  const stageDigest = computeDigestHex(JSON.stringify({
    stageName,
    entityId,
    rowsScanned,
    bytesScanned,
    sumAmountCents,
    sumRiskPoints,
    flaggedCount,
    crossEntityAlertCount,
    scoreBps,
  }));
  return {
    bytesScanned,
    contributingShards,
    crossEntityAlertCount,
    discoveredLinks: sortGuestLinkTokens(mergedLinks),
    emittedBytes: EMITTED_STAGE_BYTES,
    entityId,
    flaggedCount,
    ...(nestedInvestigation ? {nestedInvestigation} : {}),
    pagesProcessed,
    rowsScanned,
    scoreBps,
    stageDigest,
    stageName,
    sumAmountCents,
    sumRiskPoints,
  };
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
    parameters: [{name: paramName, nullable: false, type: 'text'}],
    partialSchema: STAGE_PARTIAL_SCHEMA,
    stateSchema: STAGE_STATE_SCHEMA,
    statement: statementText,
    init() {
      return createInitialStageAccumulator();
    },
    step(state, pageRows, args) {
      return stepStageRows(state, pageRows, entityColumn, args?.[paramName]);
    },
    finish(state, args, {callBounded, emit}) {
      return emitStageAccumulator(state, args?.[paramName], stageName, emit, callBounded);
    },
    run(rows, args, {callBounded, emit}) {
      const next = stepStageRows(
        createInitialStageAccumulator(),
        rows,
        entityColumn,
        args?.[paramName],
      );
      return emitStageAccumulator(next, args?.[paramName], stageName, emit, callBounded);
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

app.post('/risk/decision', async (c) => {
  let body;
  try {
    body = JSON.parse(await c.req.text());
  } catch {
    return c.json({code: 'invalid_json'}, 400);
  }
  const {
    accountId, deviceId, merchantId, relatedAccountId, requestId, workloadVersion,
  } = body || {};
  if (!requestId || !accountId) {
    return c.json({code: 'missing_required_entity_ids'}, 400);
  }
  const isV2Request = workloadVersion === WORKLOAD_VERSION_V2 ||
    (!merchantId && !deviceId && !relatedAccountId);
  if (!isV2Request && (!merchantId || !deviceId || !relatedAccountId)) {
    return c.json({code: 'missing_required_entity_ids'}, 400);
  }

  // Stage 1: Partition-local account event history reduction.
  const accountStage = await c.env.lagrange.call(evaluateAccount, {accountId});
  if (isV2Request) {
    const inv = accountStage.nestedInvestigation || null;
    const nestedEdges = Array.isArray(inv?.discoveredChildren) ? inv.discoveredChildren : [];
    c.header('x-lagrange-nested-trace', JSON.stringify({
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
    }));
    return c.json(buildGuestV2DecisionResponse(requestId, accountStage));
  }
  let actualGraphShape;
  let stages;
  let sequentialRemoteRounds;
  let fanOutMaxInFlight = 1;

  // Data-dependent graph selection from earlier stage outputs only.
  if (accountStage.scoreBps < LOCAL_ONLY_UPPER_BPS) {
    actualGraphShape = GRAPH_SHAPE.LOCAL_ONLY;
    stages = [accountStage];
    sequentialRemoteRounds = 0;
  } else if (
    accountStage.scoreBps >= FAN_OUT_LOWER_BPS &&
    accountStage.crossEntityAlertCount > 0
  ) {
    actualGraphShape = GRAPH_SHAPE.FAN_OUT;
    const fanOutOutcome = await c.env.lagrange.fanOut([
      {
        arguments: {merchantId},
        branchId: STAGE_NAME.MERCHANT,
        target: REMOTE_BINDING.MERCHANT,
      },
      {
        arguments: {deviceId},
        branchId: STAGE_NAME.DEVICE,
        target: REMOTE_BINDING.DEVICE,
      },
      {
        arguments: {relatedAccountId},
        branchId: STAGE_NAME.RELATED_ACCOUNT,
        target: REMOTE_BINDING.RELATED_ACCOUNT,
      },
    ], {withTrace: true});
    const [merchantStage, deviceStage, relatedAccountStage] = fanOutOutcome.results;
    fanOutMaxInFlight = fanOutOutcome.trace?.maxConcurrentInFlight ?? 0;
    stages = [accountStage, merchantStage, deviceStage, relatedAccountStage];
    sequentialRemoteRounds = 1;
  } else {
    const merchantStage = await c.env.lagrange.call(
      REMOTE_BINDING.MERCHANT,
      {merchantId},
    );
    if (merchantStage.scoreBps >= SEQUENTIAL_MERCHANT_LOWER_BPS) {
      actualGraphShape = GRAPH_SHAPE.SEQUENTIAL;
      const deviceStage = await c.env.lagrange.call(
        REMOTE_BINDING.DEVICE,
        {deviceId},
      );
      stages = [accountStage, merchantStage, deviceStage];
      sequentialRemoteRounds = 2;
    } else {
      actualGraphShape = GRAPH_SHAPE.ONE_REMOTE_STAGE;
      stages = [accountStage, merchantStage];
      sequentialRemoteRounds = 1;
    }
  }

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
  const decisionPayload = {
    requestId,
    actualGraphShape,
    decision,
    totalScoreBps,
    stageDigests,
  };
  const decisionPayloadText = JSON.stringify(decisionPayload);
  const decisionBytes = encodeUtf8Bytes(decisionPayloadText).byteLength;
  const oracleDigest = computeDigestHex(decisionPayloadText);

  return c.json({
    requestId,
    actualGraphShape,
    decision,
    totalScoreBps,
    sequentialRemoteRounds,
    totalRowsScanned,
    totalBytesScanned,
    totalEmittedBytes,
    decisionBytes,
    stageDigests,
    oracleDigest,
    execution: {
      fanOutMaxInFlight,
      service: 'account-risk',
      stageCount: stages.length,
      version: SERVICE_VERSION,
    },
  });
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
