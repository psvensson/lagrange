import {createHash} from 'node:crypto';
import {
  SCENARIO_B_V2_GRAPH_SHAPE,
  SCENARIO_B_V2_GRAPH_SHAPE_LADDER,
  SCENARIO_B_V2_INVESTIGATION_PROFILE,
  SCENARIO_B_V2_WORKLOAD_MANIFEST,
  SCENARIO_B_V3_REALIZED_PROFILE,
  SCENARIO_B_WORKLOAD_VERSION,
  V2_FORBIDDEN_CALLER_FIELDS,
  createScenarioBRiskDatasetChunkStream,
  createStreamingScenarioBV3Dataset,
  generateScenarioBV2RiskDataset,
  getScenarioBV2ProfileConfig,
  getScenarioBV3ProfileConfig,
  isScenarioBV2ProfileId,
  isScenarioBV3ProfileId,
  resolveV2CandidateAccounts,
  streamScenarioBProfileTables,
} from './scenario-b-dynamic-investigation-dataset.js';

const stringTrim = Function.call.bind(String.prototype.trim);
const stringSlice = Function.call.bind(String.prototype.slice);
const stringPadStart = Function.call.bind(String.prototype.padStart);
const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayMap = Function.call.bind(Array.prototype.map);
const objectFreeze = Object.freeze;

const SCENARIO_B_ID = 'tidb-distributed-risk-decision';

const SCENARIO_B_DATA_PROFILE = objectFreeze({
  SMOKE: 'smoke',
  RISK: 'risk',
  HEAVY_CORRELATION: 'heavy-correlation',
  HEAVY_WORKING_SET: 'heavy-working-set',
  B0_SMOKE: SCENARIO_B_V2_INVESTIGATION_PROFILE.B0_SMOKE,
  B0_LAB_PARTITIONED_V3: SCENARIO_B_V3_REALIZED_PROFILE.B0_LAB_PARTITIONED_V3,
  B1_PRIMARY: SCENARIO_B_V2_INVESTIGATION_PROFILE.B1_PRIMARY,
  B1_PRIMARY_V3: SCENARIO_B_V3_REALIZED_PROFILE.B1_PRIMARY_V3,
  B2_LARGE: SCENARIO_B_V2_INVESTIGATION_PROFILE.B2_LARGE,
  B3_EXTENDED: SCENARIO_B_V2_INVESTIGATION_PROFILE.B3_EXTENDED,
});

const SCENARIO_B_GRAPH_SHAPE = objectFreeze({
  LOCAL_ONLY: 'local-only',
  ONE_REMOTE_STAGE: 'one-remote-stage',
  SEQUENTIAL: 'sequential',
  FAN_OUT: 'fan-out',
});

const SCENARIO_B_GRAPH_SHAPE_LADDER = objectFreeze([
  SCENARIO_B_GRAPH_SHAPE.LOCAL_ONLY,
  SCENARIO_B_GRAPH_SHAPE.ONE_REMOTE_STAGE,
  SCENARIO_B_GRAPH_SHAPE.SEQUENTIAL,
  SCENARIO_B_GRAPH_SHAPE.FAN_OUT,
]);

const FORBIDDEN_PRODUCT_REQUEST_FIELDS = objectFreeze([
  'expectedGraphShape',
  'expectedStageDigests',
  'expectedDecision',
  'oracleDigest',
  'oracle',
  'stageDigests',
  'stages',
]);

const PROFILES = objectFreeze({
  [SCENARIO_B_DATA_PROFILE.SMOKE]: objectFreeze({
    profileId: 'smoke',
    entityCount: 4,
    eventsPerAccount: 16,
    eventsPerMerchant: 12,
    eventsPerDevice: 10,
    eventsPerRelatedAccount: 8,
    logicalBytesPerEventRow: 128,
    payloadBytesPerEventRow: 64,
  }),
  [SCENARIO_B_DATA_PROFILE.RISK]: objectFreeze({
    profileId: 'risk',
    entityCount: 8,
    eventsPerAccount: 64,
    eventsPerMerchant: 48,
    eventsPerDevice: 40,
    eventsPerRelatedAccount: 32,
    logicalBytesPerEventRow: 256,
    payloadBytesPerEventRow: 160,
  }),
  [SCENARIO_B_DATA_PROFILE.HEAVY_CORRELATION]: objectFreeze({
    profileId: 'heavy-correlation',
    entityCount: 12,
    eventsPerAccount: 240,
    eventsPerMerchant: 160,
    eventsPerDevice: 120,
    eventsPerRelatedAccount: 80,
    logicalBytesPerEventRow: 512,
    payloadBytesPerEventRow: 384,
  }),
  [SCENARIO_B_DATA_PROFILE.HEAVY_WORKING_SET]: objectFreeze({
    profileId: 'heavy-working-set',
    entityCount: 12,
    eventsPerAccount: 480,
    eventsPerMerchant: 320,
    eventsPerDevice: 240,
    eventsPerRelatedAccount: 160,
    logicalBytesPerEventRow: 1024,
    payloadBytesPerEventRow: 860,
  }),
});

function getScenarioBProfileConfig(profileId = 'smoke') {
  const resolved = typeof profileId === 'string' ? stringTrim(profileId) : '';
  const key = resolved || 'smoke';
  const cfg = PROFILES[key] || getScenarioBV2ProfileConfig(key);
  if (!cfg) {
    throw new Error(`Unsupported Scenario B data profile: ${profileId}`);
  }
  return cfg;
}

function buildDeterministicEventPayload(prefix, seed, entityIdx, eventIdx, targetBytes) {
  const safeBytes = Math.max(32, Number(targetBytes) || 64);
  const blockSeed = `${prefix}:${seed}:${entityIdx}:${eventIdx}:`;
  const digestHex = createHash('sha256').update(blockSeed).digest('hex');
  const unit = `${blockSeed}${digestHex}|`;
  const repeatCount = Math.ceil(safeBytes / unit.length);
  return stringSlice(unit.repeat(repeatCount), 0, safeBytes);
}

function computePayloadChecksumBps(eventPayload) {
  let acc = 0;
  for (let i = 0; i < eventPayload.length; i += 1) {
    acc = (acc * 33 + eventPayload.charCodeAt(i)) % 10007;
  }
  return acc;
}

/**
 * Distributes a deterministic target risk-point budget across `totalEvents`
 * rows while incorporating each row's actual `payloadChecksum` contribution,
 * so that:
 * 1. Every event row's deterministic payload content contributes to the
 *    integer/fixed-point sum (skipping rows or ignoring payload content changes
 *    `sumRiskPoints`, `scoreBps`, and `stageDigest`).
 * 2. Increasing `totalEvents` in larger working-set profiles never causes
 *    cumulative `scoreBps` to cross into a different graph-shape branch.
 */
function distributeEventRiskPoints(targetTotalPoints, totalEvents, eventIdx, payloadChecksum) {
  const baseShare = Math.floor(targetTotalPoints / totalEvents);
  const remainder = targetTotalPoints % totalEvents;
  const share = baseShare + (eventIdx < remainder ? 1 : 0);
  // Bounded deterministic perturbation in {0, 1} from actual payload content
  // on the first 8 rows so total stays inside the branch window.
  const payloadBonus = eventIdx < 8 ? (payloadChecksum % 2) : 0;
  return share + payloadBonus;
}

function resolveAccountTargetBudget(shapeIndex) {
  // Branch rules in oracle:
  // - local-only (0): scoreBps < 1000
  // - one-remote-stage (1): 1000 <= scoreBps < 5000, crossEntityAlertCount === 0
  // - sequential (2): 1000 <= scoreBps < 5000, crossEntityAlertCount === 0
  // - fan-out (3): scoreBps >= 5000, crossEntityAlertCount > 0
  if (shapeIndex === 1) return {targetPoints: 1600, flaggedLimit: 1, alertLimit: 0};
  if (shapeIndex === 2) return {targetPoints: 2200, flaggedLimit: 2, alertLimit: 0};
  if (shapeIndex === 3) return {targetPoints: 6800, flaggedLimit: 4, alertLimit: 2};
  return {targetPoints: 240, flaggedLimit: 0, alertLimit: 0};
}

function appendAccountEvents(accountEvents, idNum, accountId, shapeIndex, cfg, seed, idx) {
  const budget = resolveAccountTargetBudget(shapeIndex);
  const count = cfg.eventsPerAccount;
  let totalContentBytes = 0;
  for (let eIdx = 0; eIdx < count; eIdx += 1) {
    const eventPayload = buildDeterministicEventPayload(
      'acc', seed, idx, eIdx, cfg.payloadBytesPerEventRow,
    );
    const payloadChecksum = computePayloadChecksumBps(eventPayload);
    const riskPoints = distributeEventRiskPoints(
      budget.targetPoints, count, eIdx, payloadChecksum,
    );
    const flagged = eIdx < budget.flaggedLimit ? 1 : 0;
    const crossEntityAlert = eIdx < budget.alertLimit ? 1 : 0;
    const contentBytes = Buffer.byteLength(eventPayload, 'utf8') + 64;
    totalContentBytes += contentBytes;
    accountEvents.push(objectFreeze({
      eventId: `ae-${idNum}-${eIdx + 1}`,
      accountId,
      amountCents: 1000 + ((seed + idx * 31 + eIdx * 17 + (payloadChecksum % 97)) % 9000),
      riskPoints,
      flagged,
      crossEntityAlert,
      payloadChecksum,
      eventPayload,
      byteSize: contentBytes,
    }));
  }
  return totalContentBytes;
}

function appendMerchantEvents(merchantEvents, idNum, merchantId, shapeIndex, cfg, seed, idx) {
  // Merchant branch rule:
  // - one-remote-stage (1): merchantStage.scoreBps < 2000
  // - sequential (2) / fan-out (3): merchantStage.scoreBps >= 2000
  const isHighRisk = shapeIndex === 2 || shapeIndex === 3;
  const targetPoints = isHighRisk ? 2800 : 360;
  const chargebackLimit = isHighRisk ? 3 : 0;
  const count = cfg.eventsPerMerchant;
  let totalContentBytes = 0;
  for (let eIdx = 0; eIdx < count; eIdx += 1) {
    const eventPayload = buildDeterministicEventPayload(
      'mer', seed, idx, eIdx, cfg.payloadBytesPerEventRow,
    );
    const payloadChecksum = computePayloadChecksumBps(eventPayload);
    const riskPoints = distributeEventRiskPoints(targetPoints, count, eIdx, payloadChecksum);
    const chargebackFlag = eIdx < chargebackLimit ? 1 : 0;
    const contentBytes = Buffer.byteLength(eventPayload, 'utf8') + 64;
    totalContentBytes += contentBytes;
    merchantEvents.push(objectFreeze({
      eventId: `me-${idNum}-${eIdx + 1}`,
      merchantId,
      amountCents: 2000 + ((seed + idx * 19 + eIdx * 13 + (payloadChecksum % 89)) % 5000),
      riskPoints,
      chargebackFlag,
      payloadChecksum,
      eventPayload,
      byteSize: contentBytes,
    }));
  }
  return totalContentBytes;
}

function appendDeviceEvents(deviceEvents, idNum, deviceId, shapeIndex, cfg, seed, idx) {
  const isHighRisk = shapeIndex >= 2;
  const targetPoints = isHighRisk ? 1800 : 200;
  const failLimit = isHighRisk ? 2 : 0;
  const count = cfg.eventsPerDevice;
  let totalContentBytes = 0;
  for (let eIdx = 0; eIdx < count; eIdx += 1) {
    const eventPayload = buildDeterministicEventPayload(
      'dev', seed, idx, eIdx, cfg.payloadBytesPerEventRow,
    );
    const payloadChecksum = computePayloadChecksumBps(eventPayload);
    const riskPoints = distributeEventRiskPoints(targetPoints, count, eIdx, payloadChecksum);
    const failedAuthCount = eIdx < failLimit ? 1 : 0;
    const contentBytes = Buffer.byteLength(eventPayload, 'utf8') + 64;
    totalContentBytes += contentBytes;
    deviceEvents.push(objectFreeze({
      eventId: `de-${idNum}-${eIdx + 1}`,
      deviceId,
      riskPoints,
      failedAuthCount,
      payloadChecksum,
      eventPayload,
      byteSize: contentBytes,
    }));
  }
  return totalContentBytes;
}

function appendRelatedAccountEvents(
  relatedAccountEvents, idNum, relatedAccountId, shapeIndex, cfg, seed, idx,
) {
  const isHighRisk = shapeIndex === 3;
  const targetPoints = isHighRisk ? 2200 : 160;
  const flagLimit = isHighRisk ? 2 : 0;
  const count = cfg.eventsPerRelatedAccount;
  let totalContentBytes = 0;
  for (let eIdx = 0; eIdx < count; eIdx += 1) {
    const eventPayload = buildDeterministicEventPayload(
      'rel', seed, idx, eIdx, cfg.payloadBytesPerEventRow,
    );
    const payloadChecksum = computePayloadChecksumBps(eventPayload);
    const riskPoints = distributeEventRiskPoints(targetPoints, count, eIdx, payloadChecksum);
    const flagged = eIdx < flagLimit ? 1 : 0;
    const contentBytes = Buffer.byteLength(eventPayload, 'utf8') + 64;
    totalContentBytes += contentBytes;
    relatedAccountEvents.push(objectFreeze({
      eventId: `re-${idNum}-${eIdx + 1}`,
      relatedAccountId,
      riskPoints,
      flagged,
      payloadChecksum,
      eventPayload,
      byteSize: contentBytes,
    }));
  }
  return totalContentBytes;
}

function resolvePositiveIntOption(value, fallback, min = 1) {
  return Number.isInteger(value) && value >= min ? value : fallback;
}

function resolveNonNegativeIntOption(value, fallback) {
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

function resolveNonEmptyString(primary, secondary, fallback) {
  if (typeof primary === 'string' && primary !== '') return primary;
  if (typeof secondary === 'string' && secondary !== '') return secondary;
  return fallback;
}

function resolveEffectiveProfileConfig(profileId, options = {}) {
  const base = getScenarioBProfileConfig(profileId);
  const eventsPerAccount = resolvePositiveIntOption(
    options.eventsPerAccount, base.eventsPerAccount,
  );
  const eventsPerMerchant = resolvePositiveIntOption(
    options.eventsPerMerchant, base.eventsPerMerchant,
  );
  const eventsPerDevice = resolvePositiveIntOption(
    options.eventsPerDevice, base.eventsPerDevice,
  );
  const eventsPerRelatedAccount = resolvePositiveIntOption(
    options.eventsPerRelatedAccount, base.eventsPerRelatedAccount,
  );
  const payloadBytesPerEventRow = resolvePositiveIntOption(
    options.payloadBytesPerEventRow, base.payloadBytesPerEventRow, 32,
  );
  const entityCount = resolvePositiveIntOption(options.entityCount, base.entityCount, 4);
  return objectFreeze({
    ...base,
    entityCount,
    eventsPerAccount,
    eventsPerMerchant,
    eventsPerDevice,
    eventsPerRelatedAccount,
    payloadBytesPerEventRow,
    logicalBytesPerEventRow: payloadBytesPerEventRow + 64,
  });
}

function generateScenarioBRiskDataset(options = {}) {
  const profileId = options.profileId || options.profile || 'smoke';
  if (options.workloadVersion === SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION ||
      isScenarioBV2ProfileId(profileId)) {
    return generateScenarioBV2RiskDataset(options);
  }
  const seed = Number.isInteger(options.seed) ? options.seed : 20261030;
  const cfg = resolveEffectiveProfileConfig(profileId, options);

  const accounts = [];
  const accountEvents = [];
  const merchants = [];
  const merchantEvents = [];
  const devices = [];
  const deviceEvents = [];
  const relatedAccounts = [];
  const relatedAccountEvents = [];
  let logicalContentBytes = 0;

  for (let idx = 0; idx < cfg.entityCount; idx += 1) {
    const idNum = idx + 1;
    const shapeIndex = idx % 4;
    const expectedGraphShape = SCENARIO_B_GRAPH_SHAPE_LADDER[shapeIndex];
    const accountId = `acc-${idNum}`;
    const merchantId = `mer-${idNum}`;
    const deviceId = `dev-${idNum}`;
    const relatedAccountId = `rel-${idNum}`;

    accounts.push(objectFreeze({accountId, relatedAccountId, expectedGraphShape}));
    merchants.push(objectFreeze({merchantId, categoryCode: (idx + seed) % 10}));
    devices.push(objectFreeze({deviceId, osFamily: idx % 2 === 0 ? 'linux' : 'ios'}));
    relatedAccounts.push(objectFreeze({relatedAccountId, linkedAccountId: accountId}));

    logicalContentBytes += appendAccountEvents(
      accountEvents, idNum, accountId, shapeIndex, cfg, seed, idx,
    );
    logicalContentBytes += appendMerchantEvents(
      merchantEvents, idNum, merchantId, shapeIndex, cfg, seed, idx,
    );
    logicalContentBytes += appendDeviceEvents(
      deviceEvents, idNum, deviceId, shapeIndex, cfg, seed, idx,
    );
    logicalContentBytes += appendRelatedAccountEvents(
      relatedAccountEvents, idNum, relatedAccountId, shapeIndex, cfg, seed, idx,
    );
  }

  const tables = objectFreeze({
    accounts: objectFreeze(accounts),
    accountEvents: objectFreeze(accountEvents),
    merchants: objectFreeze(merchants),
    merchantEvents: objectFreeze(merchantEvents),
    devices: objectFreeze(devices),
    deviceEvents: objectFreeze(deviceEvents),
    relatedAccounts: objectFreeze(relatedAccounts),
    relatedAccountEvents: objectFreeze(relatedAccountEvents),
  });

  const totalEventRows = accountEvents.length + merchantEvents.length +
    deviceEvents.length + relatedAccountEvents.length;
  const totalEntityRows = accounts.length + merchants.length +
    devices.length + relatedAccounts.length;
  const totalRows = totalEntityRows + totalEventRows;
  const serializedTableJsonBytes = Buffer.byteLength(JSON.stringify(tables), 'utf8');

  const tableRowCounts = objectFreeze({
    accounts: accounts.length,
    accountEvents: accountEvents.length,
    merchants: merchants.length,
    merchantEvents: merchantEvents.length,
    devices: devices.length,
    deviceEvents: deviceEvents.length,
    relatedAccounts: relatedAccounts.length,
    relatedAccountEvents: relatedAccountEvents.length,
  });

  const datasetSha256 = createHash('sha256').update(JSON.stringify({
    scenarioId: SCENARIO_B_ID,
    profileId: cfg.profileId,
    seed,
    tables,
  })).digest('hex');

  return objectFreeze({
    scenarioId: SCENARIO_B_ID,
    profileId: cfg.profileId,
    seed,
    profileConfig: cfg,
    tables,
    tableRowCounts,
    tableStats: objectFreeze({
      totalEntityRows,
      totalEventRows,
      totalRows,
      totalLogicalBytes: logicalContentBytes,
      logicalContentBytes,
      serializedTableJsonBytes,
    }),
    dataAccounting: objectFreeze({
      logicalContentBytes,
      serializedTableJsonBytes,
      verifiedLoadedData: objectFreeze({
        status: 'unverified',
        verifiedRowCount: null,
        verifiedLogicalBytes: null,
        verifiedChecksumSha256: null,
      }),
      physicalStorageBytes: null,
      observedScannedBytes: null,
      transmittedBytes: null,
    }),
    datasetSha256,
  });
}

function resolveCandidateAccounts(dataset, rawShape) {
  if (dataset?.workloadVersion === SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION) {
    return resolveV2CandidateAccounts(dataset, rawShape);
  }
  if (!rawShape || rawShape === 'aggregate-mix' || rawShape === 'main' || rawShape === 'smoke') {
    return dataset.tables.accounts;
  }
  if (!arrayIncludes(SCENARIO_B_GRAPH_SHAPE_LADDER, rawShape)) {
    throw new Error(`Unsupported Scenario B target graph shape: ${rawShape}`);
  }
  return arrayFilter(
    dataset.tables.accounts,
    (acc) => acc.expectedGraphShape === rawShape,
  );
}

function isV2RequestContext(request, options = {}) {
  const ver = options.workloadVersion || request.workloadVersion;
  if (ver === SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION) return true;
  if (isScenarioBV2ProfileId(options.profileId || request.profileId)) return true;
  return (
    request.merchantId === undefined &&
    request.deviceId === undefined &&
    request.relatedAccountId === undefined &&
    Boolean(request.accountId)
  );
}

/**
 * Strips any harness-only expectation or oracle properties from a request so
 * that product adapters and wire payloads receive ONLY decision inputs.
 */
function toScenarioBProductRequestPayload(request, options = {}) {
  if (!request || typeof request !== 'object') {
    throw new Error('Scenario B request must be an object');
  }
  const phase = options.phase || request.phase || 'measurement';
  const seq = resolveNonNegativeIntOption(request.sequenceIndex, 0);
  const workerId = resolvePositiveIntOption(
    options.workerId, resolvePositiveIntOption(request.workerId, 1),
  );
  const requestId = resolveNonEmptyString(options.requestId, request.requestId, 'req-1');
  const defaultInv = `${phase}-inv-${stringPadStart(String(seq + 1), 4, '0')}`;
  const invocationId = resolveNonEmptyString(
    options.invocationId, request.invocationId, defaultInv,
  );
  const defaultIdem = `${phase}-idem-${requestId}-${invocationId}`;
  const idempotencyKey = resolveNonEmptyString(
    options.idempotencyKey, request.idempotencyKey, defaultIdem,
  );
  if (isV2RequestContext(request, options)) {
    const profileId = resolveNonEmptyString(options.profileId, request.profileId, 'b0-smoke');
    return objectFreeze({
      requestId,
      invocationId,
      idempotencyKey,
      phase,
      workerId,
      sequenceIndex: seq,
      accountId: request.accountId,
      amountCents: request.amountCents,
      profileId,
      workloadVersion: SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION,
    });
  }
  return objectFreeze({
    requestId,
    invocationId,
    idempotencyKey,
    phase,
    workerId,
    sequenceIndex: seq,
    accountId: request.accountId,
    merchantId: request.merchantId,
    deviceId: request.deviceId,
    relatedAccountId: request.relatedAccountId,
    amountCents: request.amountCents,
  });
}

function assertScenarioBProductRequestClean(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Scenario B product request payload must be an object');
  }
  for (let i = 0; i < FORBIDDEN_PRODUCT_REQUEST_FIELDS.length; i += 1) {
    const field = FORBIDDEN_PRODUCT_REQUEST_FIELDS[i];
    if (Object.hasOwn(payload, field)) {
      throw new Error(
        `Scenario B product request payload must not contain harness expectation field "${field}"`,
      );
    }
  }
  if (payload.workloadVersion === SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION ||
      isScenarioBV2ProfileId(payload.profileId)) {
    for (let i = 0; i < V2_FORBIDDEN_CALLER_FIELDS.length; i += 1) {
      const field = V2_FORBIDDEN_CALLER_FIELDS[i];
      if (Object.hasOwn(payload, field)) {
        throw new Error(
          'Scenario B v2 dynamic investigation request payload must not contain ' +
            `precomputed child entity or routing field "${field}"`,
        );
      }
    }
  }
  return true;
}

function buildPlanRequests(candidateAccounts, requestCount, workers = 2, dataset = null) {
  const isV2 = dataset?.workloadVersion === SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION;
  const requests = [];
  const productRequests = [];
  const harnessExpectations = {};
  for (let i = 0; i < requestCount; i += 1) {
    const acc = candidateAccounts[i % candidateAccounts.length];
    const idNum = stringSlice(acc.accountId, 4);
    const requestId = `req-${i + 1}`;
    const invocationId = `meas-inv-${stringPadStart(String(i + 1), 4, '0')}`;
    const idempotencyKey = `meas-idem-${requestId}-${invocationId}`;
    const workerId = (i % Math.max(1, workers)) + 1;
    const amountCents = 1500 + ((i * 37) % 4000);
    const productReq = toScenarioBProductRequestPayload(isV2 ? {
      requestId,
      invocationId,
      idempotencyKey,
      phase: 'measurement',
      workerId,
      sequenceIndex: i,
      accountId: acc.accountId,
      amountCents,
      profileId: dataset.profileId,
      workloadVersion: SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION,
    } : {
      requestId,
      invocationId,
      idempotencyKey,
      phase: 'measurement',
      workerId,
      sequenceIndex: i,
      accountId: acc.accountId,
      merchantId: `mer-${idNum}`,
      deviceId: `dev-${idNum}`,
      relatedAccountId: acc.relatedAccountId,
      amountCents,
    });
    productRequests.push(productReq);
    harnessExpectations[requestId] = objectFreeze({
      requestId,
      invocationId,
      idempotencyKey,
      expectedGraphShape: acc.expectedGraphShape,
    });
    requests.push(objectFreeze({
      ...productReq,
      expectedGraphShape: acc.expectedGraphShape,
    }));
  }
  return {
    requests: objectFreeze(requests),
    productRequests: objectFreeze(productRequests),
    harnessExpectations: objectFreeze(harnessExpectations),
  };
}

function buildWarmupRequests(candidateAccounts, warmupCount, workers = 2, dataset = null) {
  const isV2 = dataset?.workloadVersion === SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION;
  const warmupRequests = [];
  const warmupExpectations = {};
  for (let i = 0; i < warmupCount; i += 1) {
    const acc = candidateAccounts[i % candidateAccounts.length];
    const idNum = stringSlice(acc.accountId, 4);
    const requestId = `warmup-req-${i + 1}`;
    const invocationId = `warmup-inv-${stringPadStart(String(i + 1), 4, '0')}`;
    const idempotencyKey = `warmup-idem-${requestId}-${invocationId}`;
    const workerId = (i % Math.max(1, workers)) + 1;
    const amountCents = 1200 + ((i * 29) % 3500);
    const productReq = toScenarioBProductRequestPayload(isV2 ? {
      requestId,
      invocationId,
      idempotencyKey,
      phase: 'warmup',
      workerId,
      sequenceIndex: i,
      accountId: acc.accountId,
      amountCents,
      profileId: dataset.profileId,
      workloadVersion: SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION,
    } : {
      requestId,
      invocationId,
      idempotencyKey,
      phase: 'warmup',
      workerId,
      sequenceIndex: i,
      accountId: acc.accountId,
      merchantId: `mer-${idNum}`,
      deviceId: `dev-${idNum}`,
      relatedAccountId: acc.relatedAccountId,
      amountCents,
    });
    warmupRequests.push(productReq);
    warmupExpectations[requestId] = objectFreeze({
      requestId,
      invocationId,
      idempotencyKey,
      expectedGraphShape: acc.expectedGraphShape,
    });
  }
  return {
    warmupRequests: objectFreeze(warmupRequests),
    warmupExpectations: objectFreeze(warmupExpectations),
  };
}

function computeWorkloadPlanSha256(datasetSha256, targetGraphShape, productRequests) {
  return createHash('sha256').update(JSON.stringify({
    scenarioId: SCENARIO_B_ID,
    datasetSha256,
    targetGraphShape,
    productRequests: arrayMap(productRequests, (r) => ({
      requestId: r.requestId,
      invocationId: r.invocationId,
      accountId: r.accountId,
      merchantId: r.merchantId,
      deviceId: r.deviceId,
      relatedAccountId: r.relatedAccountId,
      amountCents: r.amountCents,
    })),
  })).digest('hex');
}

function buildScenarioBWorkloadPlan(options = {}) {
  if (!options?.dataset || !options.dataset.datasetSha256) {
    throw new Error('options.dataset with datasetSha256 is required');
  }
  const dataset = options.dataset;
  const requestCount = resolvePositiveIntOption(options.requestCount, 8);
  const warmupCount = resolveNonNegativeIntOption(options.warmupCount, Math.min(4, requestCount));
  const workers = resolvePositiveIntOption(options.workers, 2);
  const rawShape = typeof options.targetGraphShape === 'string' ?
    stringTrim(options.targetGraphShape) : '';

  const candidateAccounts = resolveCandidateAccounts(dataset, rawShape);
  const {requests, productRequests, harnessExpectations} = buildPlanRequests(
    candidateAccounts, requestCount, workers, dataset,
  );
  const {warmupRequests, warmupExpectations} = buildWarmupRequests(
    candidateAccounts, warmupCount, workers, dataset,
  );

  const targetGraphShape = rawShape || 'aggregate-mix';
  const workloadPlanSha256 = computeWorkloadPlanSha256(
    dataset.datasetSha256, targetGraphShape, productRequests,
  );
  const warmupPlanSha256 = warmupRequests.length === 0 ? null :
    createHash('sha256').update(JSON.stringify(warmupRequests)).digest('hex');

  return objectFreeze({
    scenarioId: SCENARIO_B_ID,
    profileId: dataset.profileId,
    ...(dataset.workloadVersion ? {workloadVersion: dataset.workloadVersion} : {}),
    datasetSha256: dataset.datasetSha256,
    targetGraphShape,
    workers,
    requestCount: requests.length,
    warmupCount: warmupRequests.length,
    requests,
    productRequests,
    warmupRequests,
    harnessExpectations,
    warmupExpectations,
    warmupPlanSha256,
    workloadPlanSha256,
  });
}

export {
  SCENARIO_B_DATA_PROFILE,
  SCENARIO_B_GRAPH_SHAPE,
  SCENARIO_B_GRAPH_SHAPE_LADDER,
  SCENARIO_B_ID,
  SCENARIO_B_V2_GRAPH_SHAPE,
  SCENARIO_B_V2_GRAPH_SHAPE_LADDER,
  SCENARIO_B_V2_INVESTIGATION_PROFILE,
  SCENARIO_B_V2_WORKLOAD_MANIFEST,
  SCENARIO_B_V3_REALIZED_PROFILE,
  SCENARIO_B_WORKLOAD_VERSION,
  assertScenarioBProductRequestClean,
  buildScenarioBWorkloadPlan,
  createScenarioBRiskDatasetChunkStream,
  createStreamingScenarioBV3Dataset,
  generateScenarioBRiskDataset,
  getScenarioBProfileConfig,
  getScenarioBV3ProfileConfig,
  isScenarioBV2ProfileId,
  isScenarioBV3ProfileId,
  streamScenarioBProfileTables,
  toScenarioBProductRequestPayload,
};
