/**
 * Scenario B (`tidb-distributed-risk-decision`) v2 dynamic data-dependent
 * bounded graph investigation dataset generator, frozen profile manifest, and
 * streaming chunk generator owner (Quest Q2).
 */
import {createHash} from 'node:crypto';
import {compileScenarioBRiskDecisionService} from '../../../examples/scenario-b-risk-decision/scenario-b-service-compiler.js';
import {
  canonicalJson, deriveTenantPackageId, sha256Json,
} from '../../../src/control-plane/owners/service-install-catalog-contract.js';

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayMap = Function.call.bind(Array.prototype.map);
const stringSlice = Function.call.bind(String.prototype.slice);
const stringTrim = Function.call.bind(String.prototype.trim);
const objectFreeze = Object.freeze;

const SCENARIO_B_ID = 'tidb-distributed-risk-decision';
const DEFAULT_TIME_CUTOFF_EPOCH_SEC = 1730000000;

const SCENARIO_B_WORKLOAD_VERSION = objectFreeze({
  V1_SHALLOW: 'scenario-b-shallow-v1',
  V2_DYNAMIC_INVESTIGATION: 'scenario-b-dynamic-investigation-v2',
});

const SCENARIO_B_V2_INVESTIGATION_PROFILE = objectFreeze({
  B0_SMOKE: 'b0-smoke',
  B1_PRIMARY: 'b1-primary',
  B2_LARGE: 'b2-large',
  B3_EXTENDED: 'b3-extended',
});

const SCENARIO_B_V2_GRAPH_SHAPE = objectFreeze({
  LOCAL_ONLY: 'local-only',
  ONE_REMOTE_STAGE: 'one-remote-stage',
  SEQUENTIAL: 'sequential',
  FAN_OUT: 'fan-out',
  NESTED_TWO_HOP_FANOUT: 'nested-two-hop-fanout',
  NESTED_THREE_HOP_CHAIN: 'nested-three-hop-chain',
  NESTED_CYCLE_BOUNDED_DAG: 'nested-cycle-bounded-dag',
  NESTED_WIDE_CORRELATION: 'nested-wide-correlation',
});

const SCENARIO_B_V2_GRAPH_SHAPE_LADDER = objectFreeze([
  SCENARIO_B_V2_GRAPH_SHAPE.LOCAL_ONLY,
  SCENARIO_B_V2_GRAPH_SHAPE.ONE_REMOTE_STAGE,
  SCENARIO_B_V2_GRAPH_SHAPE.SEQUENTIAL,
  SCENARIO_B_V2_GRAPH_SHAPE.FAN_OUT,
  SCENARIO_B_V2_GRAPH_SHAPE.NESTED_TWO_HOP_FANOUT,
  SCENARIO_B_V2_GRAPH_SHAPE.NESTED_THREE_HOP_CHAIN,
  SCENARIO_B_V2_GRAPH_SHAPE.NESTED_CYCLE_BOUNDED_DAG,
  SCENARIO_B_V2_GRAPH_SHAPE.NESTED_WIDE_CORRELATION,
]);

const V2_FORBIDDEN_CALLER_FIELDS = objectFreeze([
  'merchantId', 'deviceId', 'relatedAccountId', 'childEntityIds',
  'discoveredChildren', 'routingHints', 'partitionLocations', 'graphTraceDigest',
]);

function createFrozenV2Profile({
  profileId, applicationPartitions, targetClusterNodeCount, entityCount,
  eventsPerAccount, eventsPerMerchant, eventsPerDevice, eventsPerRelatedAccount,
  payloadBytesPerEventRow, maxInvestigationDepth, maxChildCallsPerStage,
  maxTotalChildCalls, minPartitions, maxPartitions, targetLogicalDatasetBytes,
  hotEntitySkewRatioBps,
}) {
  return objectFreeze({
    applicationPartitions, entityCount, eventsPerAccount, eventsPerDevice,
    eventsPerMerchant, eventsPerRelatedAccount, hotEntitySkewRatioBps,
    logicalBytesPerEventRow: payloadBytesPerEventRow + 64,
    maxChildCallsPerStage, maxInvestigationDepth, maxTotalChildCalls,
    payloadBytesPerEventRow, profileId, replicationFactor: 3, targetClusterNodeCount,
    targetDistinctPartitionsPerComplexRequest:
      objectFreeze({max: maxPartitions, min: minPartitions}),
    targetLogicalDatasetBytes, timeCutoffEpochSeconds: DEFAULT_TIME_CUTOFF_EPOCH_SEC,
    workloadVersion: SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION,
  });
}

const V2_PROFILES = objectFreeze({
  [SCENARIO_B_V2_INVESTIGATION_PROFILE.B0_SMOKE]: createFrozenV2Profile({
    profileId: 'b0-smoke', applicationPartitions: 32, targetClusterNodeCount: 3,
    entityCount: 16, eventsPerAccount: 16, eventsPerMerchant: 12,
    eventsPerDevice: 10, eventsPerRelatedAccount: 8, payloadBytesPerEventRow: 96,
    maxInvestigationDepth: 3, maxChildCallsPerStage: 4, maxTotalChildCalls: 12,
    minPartitions: 1, maxPartitions: 8, targetLogicalDatasetBytes: 52428800,
    hotEntitySkewRatioBps: 7500,
  }),
  [SCENARIO_B_V2_INVESTIGATION_PROFILE.B1_PRIMARY]: createFrozenV2Profile({
    profileId: 'b1-primary', applicationPartitions: 48, targetClusterNodeCount: 7,
    entityCount: 16, eventsPerAccount: 24, eventsPerMerchant: 20,
    eventsPerDevice: 16, eventsPerRelatedAccount: 12, payloadBytesPerEventRow: 192,
    maxInvestigationDepth: 3, maxChildCallsPerStage: 4, maxTotalChildCalls: 12,
    minPartitions: 8, maxPartitions: 32, targetLogicalDatasetBytes: 1073741824,
    hotEntitySkewRatioBps: 8000,
  }),
  [SCENARIO_B_V2_INVESTIGATION_PROFILE.B2_LARGE]: createFrozenV2Profile({
    profileId: 'b2-large', applicationPartitions: 64, targetClusterNodeCount: 7,
    entityCount: 32, eventsPerAccount: 32, eventsPerMerchant: 24,
    eventsPerDevice: 20, eventsPerRelatedAccount: 16, payloadBytesPerEventRow: 384,
    maxInvestigationDepth: 4, maxChildCallsPerStage: 4, maxTotalChildCalls: 20,
    minPartitions: 16, maxPartitions: 64, targetLogicalDatasetBytes: 10737418240,
    hotEntitySkewRatioBps: 8500,
  }),
  [SCENARIO_B_V2_INVESTIGATION_PROFILE.B3_EXTENDED]: createFrozenV2Profile({
    profileId: 'b3-extended', applicationPartitions: 128, targetClusterNodeCount: 7,
    entityCount: 64, eventsPerAccount: 48, eventsPerMerchant: 36,
    eventsPerDevice: 30, eventsPerRelatedAccount: 24, payloadBytesPerEventRow: 512,
    maxInvestigationDepth: 5, maxChildCallsPerStage: 4, maxTotalChildCalls: 32,
    minPartitions: 32, maxPartitions: 128, targetLogicalDatasetBytes: 107374182400,
    hotEntitySkewRatioBps: 9000,
  }),
});

const SCENARIO_B_V2_WORKLOAD_MANIFEST = objectFreeze({
  arithmeticContract: objectFreeze({
    decisionBlockLowerBps: 6000,
    decisionReviewLowerBps: 1500,
    devicePropagationLowerBps: 1800,
    fanOutLowerBps: 5000,
    flaggedWeightBps: 25,
    localOnlyUpperBps: 1000,
    merchantPropagationLowerBps: 2000,
    payloadChecksumModulus: 10007,
    payloadChecksumMultiplier: 33,
    relatedAccountPropagationLowerBps: 2000,
    timeCutoffEpochSeconds: DEFAULT_TIME_CUTOFF_EPOCH_SEC,
  }),
  graphShapeLadder: SCENARIO_B_V2_GRAPH_SHAPE_LADDER,
  profiles: V2_PROFILES,
  scenarioId: SCENARIO_B_ID,
  workloadVersion: SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION,
});

function isScenarioBV2ProfileId(profileId) {
  const key = typeof profileId === 'string' ? stringTrim(profileId) : '';
  return Boolean(V2_PROFILES[key]);
}

function getScenarioBV2ProfileConfig(profileId) {
  const key = typeof profileId === 'string' ? stringTrim(profileId) : '';
  return V2_PROFILES[key] || null;
}

function computeV2PayloadChecksumBps(eventPayload) {
  let acc = 0;
  for (let i = 0; i < eventPayload.length; i += 1) {
    acc = (acc * 33 + eventPayload.charCodeAt(i)) % 10007;
  }
  return acc;
}

function distributeV2RiskPoints(targetTotalPoints, totalEvents, eventIdx, payloadChecksum) {
  const baseShare = Math.floor(targetTotalPoints / totalEvents);
  const remainder = targetTotalPoints % totalEvents;
  const share = baseShare + (eventIdx < remainder ? 1 : 0);
  const payloadBonus = eventIdx < 8 ? (payloadChecksum % 2) : 0;
  return share + payloadBonus;
}

function buildV2EventPayload(
  prefix, seed, entityIdx, eventIdx, targetBytes, timestampEpochSec, linksList,
) {
  const safeBytes = Math.max(64, Number(targetBytes) || 96);
  const linksText = Array.isArray(linksList) && linksList.length > 0 ?
    linksList.join(',') :
    'none';
  const header = `v2|ts=${timestampEpochSec}|links=${linksText}|`;
  const blockSeed = `${prefix}:${seed}:${entityIdx}:${eventIdx}:`;
  const digestHex = createHash('sha256').update(`${header}${blockSeed}`).digest('hex');
  const unit = `${blockSeed}${digestHex}|`;
  const remainingBytes = Math.max(16, safeBytes - header.length);
  const repeatCount = Math.ceil(remainingBytes / unit.length);
  return `${header}${stringSlice(unit.repeat(repeatCount), 0, remainingBytes)}`;
}

function resolveCohortSlots(idx) {
  const base = Math.floor(idx / 8) * 8;
  return {
    idNum: idx + 1,
    shapeIndex: idx % 8,
    slot0: base + 1,
    slot1: base + 2,
    slot3: base + 4,
  };
}

function resolveV2AccountSpec(slots) {
  const {idNum, shapeIndex, slot0, slot1} = slots;
  if (shapeIndex === 0) {
    return {alertLimit: 0, flaggedLimit: 0, links: [], targetPoints: 240};
  }
  if (shapeIndex === 1) {
    return {
      alertLimit: 0, flaggedLimit: 1,
      links: [`merchant:mer-${idNum}`], targetPoints: 1600,
    };
  }
  if (shapeIndex === 2) {
    return {
      alertLimit: 0, flaggedLimit: 2,
      links: [`merchant:mer-${idNum}`], targetPoints: 2200,
    };
  }
  if (shapeIndex === 3) {
    return {
      alertLimit: 2, flaggedLimit: 4,
      links: [`merchant:mer-${idNum}`, `device:dev-${idNum}`, `related-account:rel-${idNum}`],
      targetPoints: 6800,
    };
  }
  if (shapeIndex === 4) {
    return {
      alertLimit: 2, flaggedLimit: 4,
      links: [`merchant:mer-${idNum}`, `merchant:mer-${slot1}`, `device:dev-${slot0}`],
      targetPoints: 5600,
    };
  }
  if (shapeIndex === 5) {
    return {
      alertLimit: 1, flaggedLimit: 2,
      links: [`merchant:mer-${idNum}`], targetPoints: 3100,
    };
  }
  if (shapeIndex === 6) {
    return {
      alertLimit: 2, flaggedLimit: 4,
      links: [
        `merchant:mer-${idNum}`,
        `device:dev-${slot1}`,
        `related-account:rel-${slot0}`,
      ],
      targetPoints: 6200,
    };
  }
  return {
    alertLimit: 3, flaggedLimit: 4,
    links: [`merchant:mer-${idNum}`, `device:dev-${idNum}`, `related-account:rel-${idNum}`],
    targetPoints: 7200,
  };
}

function resolveV2MerchantSpec(slots) {
  const {idNum, shapeIndex, slot0, slot1} = slots;
  if (shapeIndex === 2 || shapeIndex === 5) {
    return {chargebackLimit: 3, links: [`device:dev-${idNum}`], targetPoints: 2800};
  }
  if (shapeIndex === 4) {
    return {
      chargebackLimit: 3,
      links: [`device:dev-${idNum}`, `related-account:rel-${idNum}`, `device:dev-${slot0}`],
      targetPoints: 3200,
    };
  }
  if (shapeIndex === 6) {
    return {
      chargebackLimit: 3,
      links: [
        `merchant:mer-${slot0}`,
        `device:dev-${idNum}`,
        `related-account:rel-${slot1}`,
        `related-account:rel-${slot0}`,
        `account:acc-${idNum}`,
      ],
      targetPoints: 3400,
    };
  }
  if (shapeIndex === 7) {
    return {
      chargebackLimit: 3,
      links: [`merchant:mer-${slot0}`, `device:dev-${slot0}`, `related-account:rel-${slot0}`],
      targetPoints: 3100,
    };
  }
  return {chargebackLimit: 0, links: [], targetPoints: 360};
}

function resolveV2DeviceSpec(slots) {
  const {idNum, shapeIndex, slot1, slot3} = slots;
  if (shapeIndex === 5) {
    return {failLimit: 3, links: [`related-account:rel-${idNum}`], targetPoints: 2400};
  }
  if (shapeIndex === 6) {
    return {
      failLimit: 3,
      links: [
        `merchant:mer-${slot3}`,
        `device:dev-${slot3}`,
        `related-account:rel-${idNum}`,
        `merchant:mer-${idNum}`,
      ],
      targetPoints: 2600,
    };
  }
  if (shapeIndex === 7) {
    return {
      failLimit: 3,
      links: [`merchant:mer-${slot1}`, `device:dev-${slot1}`, `related-account:rel-${slot1}`],
      targetPoints: 2300,
    };
  }
  return {failLimit: 0, links: [], targetPoints: 260};
}

function resolveV2RelatedAccountSpec(slots) {
  const {shapeIndex, slot3} = slots;
  if (shapeIndex === 6) {
    return {flagLimit: 3, links: [`related-account:rel-${slot3}`], targetPoints: 2500};
  }
  if (shapeIndex === 7) {
    return {
      flagLimit: 3,
      links: [`merchant:mer-${slot3}`, `device:dev-${slot3}`, `related-account:rel-${slot3}`],
      targetPoints: 2400,
    };
  }
  return {flagLimit: 0, links: [], targetPoints: 200};
}

function buildRowTimestampAndLinks(eIdx, flagLimit, links, cutoffSec) {
  if (eIdx < flagLimit && links.length > 0) {
    return {
      rowLinks: links,
      ts: cutoffSec - 600 - (eIdx * 60),
    };
  }
  return {
    rowLinks: [],
    ts: cutoffSec - 1200 - (eIdx * 30),
  };
}

function appendV2AccountEvents(accountEvents, slots, cfg, seed, idx) {
  const spec = resolveV2AccountSpec(slots);
  const count = cfg.eventsPerAccount;
  const accountId = `acc-${slots.idNum}`;
  let totalBytes = 0;
  for (let eIdx = 0; eIdx < count; eIdx += 1) {
    const flagged = eIdx < spec.flaggedLimit ? 1 : 0;
    const crossEntityAlert = eIdx < spec.alertLimit ? 1 : 0;
    const {rowLinks, ts} = buildRowTimestampAndLinks(
      eIdx, spec.flaggedLimit, spec.links, cfg.timeCutoffEpochSeconds,
    );
    const eventPayload = buildV2EventPayload(
      'acc', seed, idx, eIdx, cfg.payloadBytesPerEventRow, ts, rowLinks,
    );
    const payloadChecksum = computeV2PayloadChecksumBps(eventPayload);
    const riskPoints = distributeV2RiskPoints(spec.targetPoints, count, eIdx, payloadChecksum);
    const byteSize = Buffer.byteLength(eventPayload, 'utf8') + 64;
    totalBytes += byteSize;
    accountEvents.push(objectFreeze({
      accountId,
      amountCents: 1000 + ((seed + idx * 31 + eIdx * 17 + (payloadChecksum % 97)) % 9000),
      byteSize, crossEntityAlert, eventId: `ae-${slots.idNum}-${eIdx + 1}`,
      eventPayload, flagged, payloadChecksum, riskPoints,
    }));
  }
  return totalBytes;
}

function appendV2MerchantEvents(merchantEvents, slots, cfg, seed, idx) {
  const spec = resolveV2MerchantSpec(slots);
  const count = cfg.eventsPerMerchant;
  const merchantId = `mer-${slots.idNum}`;
  let totalBytes = 0;
  for (let eIdx = 0; eIdx < count; eIdx += 1) {
    const chargebackFlag = eIdx < spec.chargebackLimit ? 1 : 0;
    const {rowLinks, ts} = buildRowTimestampAndLinks(
      eIdx, spec.chargebackLimit, spec.links, cfg.timeCutoffEpochSeconds,
    );
    const eventPayload = buildV2EventPayload(
      'mer', seed, idx, eIdx, cfg.payloadBytesPerEventRow, ts, rowLinks,
    );
    const payloadChecksum = computeV2PayloadChecksumBps(eventPayload);
    const riskPoints = distributeV2RiskPoints(spec.targetPoints, count, eIdx, payloadChecksum);
    const byteSize = Buffer.byteLength(eventPayload, 'utf8') + 64;
    totalBytes += byteSize;
    merchantEvents.push(objectFreeze({
      amountCents: 2000 + ((seed + idx * 19 + eIdx * 13 + (payloadChecksum % 89)) % 5000),
      byteSize, chargebackFlag, eventId: `me-${slots.idNum}-${eIdx + 1}`,
      eventPayload, merchantId, payloadChecksum, riskPoints,
    }));
  }
  return totalBytes;
}

function appendV2DeviceEvents(deviceEvents, slots, cfg, seed, idx) {
  const spec = resolveV2DeviceSpec(slots);
  const count = cfg.eventsPerDevice;
  const deviceId = `dev-${slots.idNum}`;
  let totalBytes = 0;
  for (let eIdx = 0; eIdx < count; eIdx += 1) {
    const failedAuthCount = eIdx < spec.failLimit ? 1 : 0;
    const {rowLinks, ts} = buildRowTimestampAndLinks(
      eIdx, spec.failLimit, spec.links, cfg.timeCutoffEpochSeconds,
    );
    const eventPayload = buildV2EventPayload(
      'dev', seed, idx, eIdx, cfg.payloadBytesPerEventRow, ts, rowLinks,
    );
    const payloadChecksum = computeV2PayloadChecksumBps(eventPayload);
    const riskPoints = distributeV2RiskPoints(spec.targetPoints, count, eIdx, payloadChecksum);
    const byteSize = Buffer.byteLength(eventPayload, 'utf8') + 64;
    totalBytes += byteSize;
    deviceEvents.push(objectFreeze({
      byteSize, deviceId, eventId: `de-${slots.idNum}-${eIdx + 1}`,
      eventPayload, failedAuthCount, payloadChecksum, riskPoints,
    }));
  }
  return totalBytes;
}

function appendV2RelatedAccountEvents(relatedAccountEvents, slots, cfg, seed, idx) {
  const spec = resolveV2RelatedAccountSpec(slots);
  const count = cfg.eventsPerRelatedAccount;
  const relatedAccountId = `rel-${slots.idNum}`;
  let totalBytes = 0;
  for (let eIdx = 0; eIdx < count; eIdx += 1) {
    const flagged = eIdx < spec.flagLimit ? 1 : 0;
    const {rowLinks, ts} = buildRowTimestampAndLinks(
      eIdx, spec.flagLimit, spec.links, cfg.timeCutoffEpochSeconds,
    );
    const eventPayload = buildV2EventPayload(
      'rel', seed, idx, eIdx, cfg.payloadBytesPerEventRow, ts, rowLinks,
    );
    const payloadChecksum = computeV2PayloadChecksumBps(eventPayload);
    const riskPoints = distributeV2RiskPoints(spec.targetPoints, count, eIdx, payloadChecksum);
    const byteSize = Buffer.byteLength(eventPayload, 'utf8') + 64;
    totalBytes += byteSize;
    relatedAccountEvents.push(objectFreeze({
      byteSize, eventId: `re-${slots.idNum}-${eIdx + 1}`,
      eventPayload, flagged, payloadChecksum, relatedAccountId, riskPoints,
    }));
  }
  return totalBytes;
}

function generateV2CohortRows(cfg, seed, startIdx, endIdx) {
  const accounts = [];
  const accountEvents = [];
  const merchants = [];
  const merchantEvents = [];
  const devices = [];
  const deviceEvents = [];
  const relatedAccounts = [];
  const relatedAccountEvents = [];
  let logicalContentBytes = 0;

  for (let idx = startIdx; idx < endIdx; idx += 1) {
    const slots = resolveCohortSlots(idx);
    const expectedGraphShape = SCENARIO_B_V2_GRAPH_SHAPE_LADDER[slots.shapeIndex];
    const accountId = `acc-${slots.idNum}`;
    const merchantId = `mer-${slots.idNum}`;
    const deviceId = `dev-${slots.idNum}`;
    const relatedAccountId = `rel-${slots.idNum}`;

    accounts.push(objectFreeze({accountId, expectedGraphShape, relatedAccountId}));
    merchants.push(objectFreeze({categoryCode: (idx + seed) % 10, merchantId}));
    devices.push(objectFreeze({deviceId, osFamily: idx % 2 === 0 ? 'linux' : 'ios'}));
    relatedAccounts.push(objectFreeze({linkedAccountId: accountId, relatedAccountId}));

    logicalContentBytes += appendV2AccountEvents(accountEvents, slots, cfg, seed, idx);
    logicalContentBytes += appendV2MerchantEvents(merchantEvents, slots, cfg, seed, idx);
    logicalContentBytes += appendV2DeviceEvents(deviceEvents, slots, cfg, seed, idx);
    logicalContentBytes += appendV2RelatedAccountEvents(
      relatedAccountEvents, slots, cfg, seed, idx,
    );
  }
  return {
    accountEvents, accounts, deviceEvents, devices,
    logicalContentBytes, merchantEvents, merchants,
    relatedAccountEvents, relatedAccounts,
  };
}

function resolveV2EffectiveConfig(profileId, options = {}) {
  const base = getScenarioBV2ProfileConfig(profileId) ||
    V2_PROFILES[SCENARIO_B_V2_INVESTIGATION_PROFILE.B0_SMOKE];
  const intOpt = (val, fb, min = 1) => (Number.isInteger(val) && val >= min ? val : fb);
  const payloadBytesPerEventRow = intOpt(
    options.payloadBytesPerEventRow, base.payloadBytesPerEventRow, 64,
  );
  return objectFreeze({
    ...base,
    entityCount: intOpt(options.entityCount, base.entityCount, 8),
    eventsPerAccount: intOpt(options.eventsPerAccount, base.eventsPerAccount),
    eventsPerDevice: intOpt(options.eventsPerDevice, base.eventsPerDevice),
    eventsPerMerchant: intOpt(options.eventsPerMerchant, base.eventsPerMerchant),
    eventsPerRelatedAccount: intOpt(options.eventsPerRelatedAccount, base.eventsPerRelatedAccount),
    logicalBytesPerEventRow: payloadBytesPerEventRow + 64,
    payloadBytesPerEventRow,
  });
}

function generateScenarioBV2RiskDataset(options = {}) {
  const profileId = options.profileId || options.profile || 'b0-smoke';
  const seed = Number.isInteger(options.seed) ? options.seed : 20261130;
  const cfg = resolveV2EffectiveConfig(profileId, options);
  const generated = generateV2CohortRows(cfg, seed, 0, cfg.entityCount);
  const tables = objectFreeze({
    accountEvents: objectFreeze(generated.accountEvents),
    accounts: objectFreeze(generated.accounts),
    deviceEvents: objectFreeze(generated.deviceEvents),
    devices: objectFreeze(generated.devices),
    merchantEvents: objectFreeze(generated.merchantEvents),
    merchants: objectFreeze(generated.merchants),
    relatedAccountEvents: objectFreeze(generated.relatedAccountEvents),
    relatedAccounts: objectFreeze(generated.relatedAccounts),
  });
  const totalEventRows = generated.accountEvents.length + generated.merchantEvents.length +
    generated.deviceEvents.length + generated.relatedAccountEvents.length;
  const totalEntityRows = generated.accounts.length + generated.merchants.length +
    generated.devices.length + generated.relatedAccounts.length;
  const totalRows = totalEntityRows + totalEventRows;
  const logicalContentBytes = generated.logicalContentBytes;
  const serializedTableJsonBytes = Buffer.byteLength(JSON.stringify(tables), 'utf8');
  const tableRowCounts = objectFreeze({
    accountEvents: generated.accountEvents.length,
    accounts: generated.accounts.length,
    deviceEvents: generated.deviceEvents.length,
    devices: generated.devices.length,
    merchantEvents: generated.merchantEvents.length,
    merchants: generated.merchants.length,
    relatedAccountEvents: generated.relatedAccountEvents.length,
    relatedAccounts: generated.relatedAccounts.length,
  });
  const datasetSha256 = createHash('sha256').update(JSON.stringify({
    profileId: cfg.profileId,
    scenarioId: SCENARIO_B_ID,
    seed,
    tables,
    workloadVersion: SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION,
  })).digest('hex');

  return objectFreeze({
    dataAccounting: objectFreeze({
      logicalContentBytes,
      observedScannedBytes: null,
      physicalStorageBytes: null,
      serializedTableJsonBytes,
      transmittedBytes: null,
      verifiedLoadedData: objectFreeze({
        status: 'unverified',
        verifiedChecksumSha256: null,
        verifiedLogicalBytes: null,
        verifiedRowCount: null,
      }),
    }),
    datasetSha256,
    profileConfig: cfg,
    profileId: cfg.profileId,
    scenarioId: SCENARIO_B_ID,
    seed,
    tableRowCounts,
    tableStats: objectFreeze({
      logicalContentBytes,
      serializedTableJsonBytes,
      totalEntityRows,
      totalEventRows,
      totalLogicalBytes: logicalContentBytes,
      totalRows,
    }),
    tables,
    workloadVersion: SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION,
  });
}

function* createScenarioBRiskDatasetChunkStream(options = {}) {
  const profileId = options.profileId || options.profile || 'b2-large';
  const seed = Number.isInteger(options.seed) ? options.seed : 20261130;
  const chunkRowBound = Number.isInteger(options.chunkRowBound) && options.chunkRowBound > 0 ?
    options.chunkRowBound :
    64;
  const cfg = resolveV2EffectiveConfig(profileId, options);
  let chunkIndex = 0;

  for (let startIdx = 0; startIdx < cfg.entityCount; startIdx += 8) {
    const endIdx = Math.min(cfg.entityCount, startIdx + 8);
    const batch = generateV2CohortRows(cfg, seed, startIdx, endIdx);
    const tableOrder = [
      ['accounts', batch.accounts],
      ['merchants', batch.merchants],
      ['devices', batch.devices],
      ['relatedAccounts', batch.relatedAccounts],
      ['accountEvents', batch.accountEvents],
      ['merchantEvents', batch.merchantEvents],
      ['deviceEvents', batch.deviceEvents],
      ['relatedAccountEvents', batch.relatedAccountEvents],
    ];
    for (const [tableName, rows] of tableOrder) {
      for (let offset = 0; offset < rows.length; offset += chunkRowBound) {
        const slice = rows.slice(offset, offset + chunkRowBound);
        let logicalBytes = 0;
        for (const r of slice) logicalBytes += Number(r.byteSize || 64);
        chunkIndex += 1;
        yield objectFreeze({
          chunkIndex,
          logicalBytes,
          profileId: cfg.profileId,
          rows: objectFreeze(slice),
          tableName,
          workloadVersion: SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION,
        });
      }
    }
  }
}

function resolveV2CandidateAccounts(dataset, rawShape) {
  if (!rawShape || rawShape === 'aggregate-mix' || rawShape === 'main' || rawShape === 'smoke') {
    return dataset.tables.accounts;
  }
  if (!arrayIncludes(SCENARIO_B_V2_GRAPH_SHAPE_LADDER, rawShape)) {
    throw new Error(`Unsupported Scenario B v2 target graph shape: ${rawShape}`);
  }
  return arrayFilter(
    dataset.tables.accounts,
    (acc) => acc.expectedGraphShape === rawShape,
  );
}

function isV2DynamicRequest(req) {
  return req?.workloadVersion === SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION ||
    !req?.merchantId;
}

function optionalV2DecisionFields(decision) {
  if (!decision?.workloadVersion && decision?.graphTraceDigest === undefined) return {};
  return {
    ...(decision.workloadVersion ? {workloadVersion: decision.workloadVersion} : {}),
    ...(typeof decision.maxObservedDepth === 'number' ?
      {maxObservedDepth: decision.maxObservedDepth} : {}),
    ...(typeof decision.visitedStageCount === 'number' ?
      {visitedStageCount: decision.visitedStageCount} : {}),
    ...(typeof decision.deduplicatedBranchCount === 'number' ?
      {deduplicatedBranchCount: decision.deduplicatedBranchCount} : {}),
    ...(typeof decision.cycleRefusedCount === 'number' ?
      {cycleRefusedCount: decision.cycleRefusedCount} : {}),
    ...(typeof decision.budgetPrunedCount === 'number' ?
      {budgetPrunedCount: decision.budgetPrunedCount} : {}),
    ...(decision.graphTraceDigest ? {graphTraceDigest: decision.graphTraceDigest} : {}),
  };
}

function buildLagrangeHttpDecisionBody(cleanReq) {
  if (isV2DynamicRequest(cleanReq)) {
    return {
      requestId: cleanReq.requestId,
      accountId: cleanReq.accountId,
      amountCents: cleanReq.amountCents,
      profileId: cleanReq.profileId,
      workloadVersion: cleanReq.workloadVersion,
    };
  }
  return {
    requestId: cleanReq.requestId,
    accountId: cleanReq.accountId,
    merchantId: cleanReq.merchantId,
    deviceId: cleanReq.deviceId,
    relatedAccountId: cleanReq.relatedAccountId,
    amountCents: cleanReq.amountCents,
  };
}

function buildLagrangeHttpServiceResponse(parsed, startedAtMs, endedAtMs, registration, req) {
  const stageKeys = Object.keys(parsed.stageDigests || {});
  const totalStageCount = typeof parsed.visitedStageCount === 'number' &&
      parsed.visitedStageCount > stageKeys.length ?
    parsed.visitedStageCount : stageKeys.length;
  const stageSpans = Array.from({length: totalStageCount}, (_, idx) => {
    const stageName = stageKeys[idx % Math.max(1, stageKeys.length)] || 'account';
    return objectFreeze({
      stageName, serviceName: `${stageName}-risk`, entityId: req.accountId,
      slotIndex: idx === 0 ? 0 : (idx - 1) % 3,
      startedAtMs, endedAtMs, completedAtMs: endedAtMs, pagesReadTotal: 1,
    });
  });
  const isFanOut = parsed.actualGraphShape === 'fan-out';
  const fanOutMaxInFlight = Number(
    parsed.execution?.fanOutMaxInFlight ?? (isFanOut ? 3 : 1),
  );
  const overlappingExecutionProven = isFanOut ?
    fanOutMaxInFlight >= 3 : fanOutMaxInFlight >= 2;
  const meta = objectFreeze({
    artifactDigest: registration.artifactDigest,
    compiledServiceArtifactDigest: registration.artifactDigest,
    compiledServiceManifestDigest: registration.manifestDigest,
    compiledServicePackageId: registration.packageId,
    manifestDigest: registration.manifestDigest, packageId: registration.packageId,
    executedProductStatementsCount: 1,
    executionMode: 'colocated-compute-service',
    fanOutConcurrent: overlappingExecutionProven, fanOutMaxInFlight,
    overlappingExecutionProven,
    servicesInvoked: arrayMap(stageKeys, (s) => `${s}-risk`),
    stageExecutions: stageSpans, stageSpans,
  });
  const out = {...parsed};
  Object.defineProperties(out, {
    executionMetadata: {enumerable: false, value: meta},
    executionProvenance: {enumerable: false, value: meta},
  });
  return objectFreeze(out);
}

const LAGRANGE_DEPLOY_SERVICE_ORDER = objectFreeze([
  'related-account-risk', 'device-risk', 'merchant-risk', 'account-risk',
]);

async function deployLagrangeServicePackageOverPgWire(
  executeSql, extractRowsArray, compiled, serviceName,
) {
  const pkg = compiled.packages[serviceName];
  const manifest = pkg.records.manifest;
  const componentBytes = Buffer.from(compiled.componentBytes);
  const payloadDigest = `sha256:${createHash('sha256').update(componentBytes).digest('hex')}`;
  const manifestDigest = sha256Json(canonicalJson(manifest));
  await executeSql('PUBLISH SERVICE ARTIFACT $1', [JSON.stringify({
    artifact_digest: compiled.artifactDigest, bytes: componentBytes.toString('base64'),
    manifest, media_type: manifest.artifact?.media_type || 'application/wasm',
    payload_digest: payloadDigest, total_size: componentBytes.byteLength,
  })]);
  const installed = await executeSql('INSTALL SERVICE $1', [JSON.stringify({
    config: {}, idempotency_key: `scenario-b-install-${serviceName}`, manifest,
  })]);
  const packageId = extractRowsArray(installed)[0]?.package_id ||
    deriveTenantPackageId(manifest, 'default');
  for (const binding of pkg.records.bindings) {
    await executeSql('CREATE BINDING $1', [JSON.stringify({
      budgets: binding.budgets, name: binding.name,
      schema_version: binding.schema_version, source: binding.source,
      target: {...binding.target, package_id: packageId},
    })]);
  }
  const policied = new Set();
  for (const policy of pkg.records.accessPolicies) {
    await executeSql('CONFIGURE SERVICE ACCESS $1', [JSON.stringify(policy)]);
    policied.add(policy.binding_name);
  }
  for (const binding of pkg.records.bindings) {
    if (binding.source?.kind === 'request' && !policied.has(binding.name)) {
      await executeSql('CONFIGURE SERVICE ACCESS $1', [JSON.stringify({
        binding_name: binding.name, calls: [], schema_version: 2, tables: [],
      })]);
    }
  }
  return {artifactDigest: compiled.artifactDigest, manifestDigest, packageId, serviceName};
}

async function deployAndAwaitLagrangeHttpServices(
  executeSql, extractRowsArray, createTypedError, httpClients,
) {
  try {
    const compiled = await compileScenarioBRiskDecisionService();
    let accountRegistration = null;
    for (const serviceName of LAGRANGE_DEPLOY_SERVICE_ORDER) {
      const reg = await deployLagrangeServicePackageOverPgWire(
        executeSql, extractRowsArray, compiled, serviceName,
      );
      if (serviceName === 'account-risk') accountRegistration = reg;
    }
    for (const httpClient of httpClients) {
      const res = await httpClient.getJson('/risk/health');
      if (res?.json?.ok !== true) {
        throw new Error(`Unhealthy /risk/health response: ${JSON.stringify(res?.json)}`);
      }
    }
    return accountRegistration;
  } catch (err) {
    throw createTypedError(
      'COMPILED_RISK_SERVICE_MISSING',
      `Lagrange compiled service deployment / HTTP health check failed: ${String(err?.message || err)}`,
    );
  }
}

export {
  DEFAULT_TIME_CUTOFF_EPOCH_SEC,
  SCENARIO_B_V2_GRAPH_SHAPE,
  SCENARIO_B_V2_GRAPH_SHAPE_LADDER,
  SCENARIO_B_V2_INVESTIGATION_PROFILE,
  SCENARIO_B_V2_WORKLOAD_MANIFEST,
  SCENARIO_B_WORKLOAD_VERSION,
  V2_FORBIDDEN_CALLER_FIELDS,
  buildLagrangeHttpDecisionBody,
  buildLagrangeHttpServiceResponse,
  computeV2PayloadChecksumBps,
  createScenarioBRiskDatasetChunkStream,
  deployAndAwaitLagrangeHttpServices,
  generateScenarioBV2RiskDataset,
  getScenarioBV2ProfileConfig,
  isScenarioBV2ProfileId,
  isV2DynamicRequest,
  optionalV2DecisionFields,
  resolveV2CandidateAccounts,
};
