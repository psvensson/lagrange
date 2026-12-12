/**
 * Scenario B (`tidb-distributed-risk-decision`) v2 dynamic data-dependent
 * bounded graph investigation dataset generator, frozen profile manifest, and
 * streaming chunk generator owner (Quest Q2).
 */
import {createHash} from 'node:crypto';
import {
  deployAndAwaitLagrangeHttpServices,
} from '../../../examples/scenario-b-risk-decision/scenario-b-service-compiler.js';

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayIndexOf = Function.call.bind(Array.prototype.indexOf);
const arrayMap = Function.call.bind(Array.prototype.map);
const stringPadStart = Function.call.bind(String.prototype.padStart);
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
  B0_LAB_PARTITIONED_V3: 'b0-lab-partitioned-v3',
  B1_PRIMARY: 'b1-primary',
  B1_PRIMARY_V3: 'b1-primary-v3',
  B2_LARGE: 'b2-large',
  B3_EXTENDED: 'b3-extended',
});

const SCENARIO_B_V3_REALIZED_PROFILE = objectFreeze({
  B0_LAB_PARTITIONED_V3: 'b0-lab-partitioned-v3',
  B1_PRIMARY_V3: 'b1-primary-v3',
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

// Pigeonhole lower bound for organic streaming-ingestion splits: when fast
// splits fire mid-ingestion (asymmetric left/right medians), every settled
// partition can sit just below splitStorageThresholdBytes, so guaranteeing
// observed >= targetPartitions requires ceil(dbstat / threshold) >= target
// while keeping settledAvg = dbstat / target < threshold (measured dbstat /
// expectedLogicalBytes is 1.113-1.161 on event tables, 0.988-1.007 on b1 dims,
// so 0.82 guarantees minParts === targetPartitions and settledAvg < threshold
// across every b0-lab-partitioned-v3 and b1-primary-v3 table).
const PARTITION_TARGET_FILL_FACTOR = 0.82;
const PARTITION_MERGE_HYSTERESIS_FACTOR = 0.5;
const ENTITY_ROW_LOGICAL_BYTES = 64;
// Measured SQLite `dbstat('main', 1)` user-table + autoindex B-tree bytes per
// row for the four Scenario B dimension tables at b1-primary-v3 scale (16,384
// rows: accounts=44.00, merchants=36.25, devices=39.50, related_accounts=44.00).
// Kept separate from ENTITY_ROW_LOGICAL_BYTES so logical dataset accounting and
// digests stay unchanged while split/merge storage thresholds track real SQLite
// `dbstat('main', 1)` partition sizing accurately.
const ENTITY_TABLE_STORAGE_BYTES_PER_ROW = objectFreeze({
  accounts: 44,
  devices: 40,
  merchants: 36,
  related_accounts: 44,
});
const MIN_SQLITE_SAFE_SPLIT_STORAGE_THRESHOLD_BYTES = 1024 * 1024;
// Reproducible traffic split ceiling (QPM) for storage-sized Scenario B v3
// layouts so neither bulk load nor benchmark QPM triggers unintended
// traffic-based splits on dimension or event tables.
const SCENARIO_B_V3_SPLIT_TRAFFIC_THRESHOLD_QPM = 1_000_000;

function buildTablePartitionPolicy(tableName, expectedRowCount, bytesPerRow, targetPartitions) {
  const expectedLogicalBytes = expectedRowCount * bytesPerRow;
  const settledLogicalBytesPerPartition = Math.floor(expectedLogicalBytes / targetPartitions);
  const splitStorageThresholdBytes = targetPartitions <= 1 ?
    Math.max(MIN_SQLITE_SAFE_SPLIT_STORAGE_THRESHOLD_BYTES, expectedLogicalBytes * 4) :
    Math.max(
      4096,
      Math.round(expectedLogicalBytes / (targetPartitions * PARTITION_TARGET_FILL_FACTOR)),
    );
  const mergeHysteresisBytes = Math.floor(
    splitStorageThresholdBytes * PARTITION_MERGE_HYSTERESIS_FACTOR,
  );
  const tidbPreSplitRegions = targetPartitions <= 1 ?
    0 :
    Math.min(10, Math.max(1, Math.ceil(Math.log2(targetPartitions))));
  const tidbShardRowIdBits = targetPartitions <= 1 ?
    0 :
    Math.min(15, Math.max(4, tidbPreSplitRegions + 1));
  return objectFreeze({
    expectedLogicalBytes, expectedRowCount, mergeHysteresisBytes,
    settledLogicalBytesPerPartition, splitStorageThresholdBytes,
    splitTrafficThresholdQpm: SCENARIO_B_V3_SPLIT_TRAFFIC_THRESHOLD_QPM,
    tableName, targetPartitions, tidbPreSplitRegions, tidbShardRowIdBits,
  });
}

function buildV3PartitionPolicies(spec) {
  const {entityCount, logicalBytesPerEventRow: eb, targetPartitionsByTable: tp} = spec;
  const esb = ENTITY_TABLE_STORAGE_BYTES_PER_ROW;
  return objectFreeze({
    accounts: buildTablePartitionPolicy('accounts', entityCount, esb.accounts, tp.accounts),
    account_events: buildTablePartitionPolicy(
      'account_events', entityCount * spec.eventsPerAccount, eb, tp.account_events,
    ),
    merchants: buildTablePartitionPolicy('merchants', entityCount, esb.merchants, tp.merchants),
    merchant_events: buildTablePartitionPolicy(
      'merchant_events', entityCount * spec.eventsPerMerchant, eb, tp.merchant_events,
    ),
    devices: buildTablePartitionPolicy('devices', entityCount, esb.devices, tp.devices),
    device_events: buildTablePartitionPolicy(
      'device_events', entityCount * spec.eventsPerDevice, eb, tp.device_events,
    ),
    related_accounts: buildTablePartitionPolicy(
      'related_accounts', entityCount, esb.related_accounts, tp.related_accounts,
    ),
    related_account_events: buildTablePartitionPolicy(
      'related_account_events', entityCount * spec.eventsPerRelatedAccount, eb, tp.related_account_events,
    ),
  });
}

function createFrozenV3Profile(spec) {
  const partitionPolicies = buildV3PartitionPolicies({
    ...spec,
    logicalBytesPerEventRow: spec.payloadBytesPerEventRow + 64,
  });
  return objectFreeze({
    ...createFrozenV2Profile(spec),
    isPrimaryB1Profile: Boolean(spec.isPrimaryB1Profile),
    partitionPolicies, profileFormat: 'v3', profileRole: spec.profileRole,
  });
}

const V3_PROFILES = objectFreeze({
  [SCENARIO_B_V3_REALIZED_PROFILE.B0_LAB_PARTITIONED_V3]: createFrozenV3Profile({
    profileId: 'b0-lab-partitioned-v3', profileRole: 'lab-diagnostic-partitioned',
    isPrimaryB1Profile: false, applicationPartitions: 16, targetClusterNodeCount: 3,
    entityCount: 1024, eventsPerAccount: 24, eventsPerMerchant: 20,
    eventsPerDevice: 16, eventsPerRelatedAccount: 12, payloadBytesPerEventRow: 576,
    maxInvestigationDepth: 3, maxChildCallsPerStage: 4, maxTotalChildCalls: 12,
    minPartitions: 4, maxPartitions: 16, targetLogicalDatasetBytes: 47448064,
    hotEntitySkewRatioBps: 7500,
    targetPartitionsByTable: objectFreeze({
      accounts: 1, account_events: 4, merchants: 1, merchant_events: 4,
      devices: 1, device_events: 2, related_accounts: 1, related_account_events: 2,
    }),
  }),
  [SCENARIO_B_V3_REALIZED_PROFILE.B1_PRIMARY_V3]: createFrozenV3Profile({
    profileId: 'b1-primary-v3', profileRole: 'primary-b1-realized',
    isPrimaryB1Profile: true, applicationPartitions: 48, targetClusterNodeCount: 7,
    entityCount: 16384, eventsPerAccount: 24, eventsPerMerchant: 20,
    eventsPerDevice: 16, eventsPerRelatedAccount: 12, payloadBytesPerEventRow: 848,
    maxInvestigationDepth: 3, maxChildCallsPerStage: 4, maxTotalChildCalls: 12,
    minPartitions: 8, maxPartitions: 32, targetLogicalDatasetBytes: 1073741824,
    hotEntitySkewRatioBps: 8000,
    targetPartitionsByTable: objectFreeze({
      accounts: 2, account_events: 16, merchants: 2, merchant_events: 8,
      devices: 2, device_events: 8, related_accounts: 2, related_account_events: 8,
    }),
  }),
});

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
  ...V3_PROFILES,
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

function isScenarioBV3ProfileId(profileId) {
  const key = typeof profileId === 'string' ? stringTrim(profileId) : '';
  return Boolean(V3_PROFILES[key]);
}

function getScenarioBV3ProfileConfig(profileId) {
  const key = typeof profileId === 'string' ? stringTrim(profileId) : '';
  return V3_PROFILES[key] || null;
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

const V3_GEO_REGIONS = objectFreeze([
  'us-east', 'us-west', 'eu-west', 'eu-central', 'ap-south', 'ap-east', 'sa-east', 'ca-central',
]);
const V3_CHANNELS = objectFreeze(['web', 'ios', 'android', 'api', 'pos', 'atm']);
const V3_CURRENCIES = objectFreeze(['USD', 'EUR', 'GBP', 'JPY', 'CAD', 'AUD']);

function advanceDeterministicWord(state) {
  let x = (state ^ (state >>> 16)) >>> 0;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x = (x ^ (x >>> 15)) >>> 0;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}

function buildV3EventPayload(
  prefix, seed, entityIdx, eventIdx, targetBytes, timestampEpochSec, linksList,
) {
  const safeBytes = Math.max(128, Number(targetBytes) || 576);
  const linksText = Array.isArray(linksList) && linksList.length > 0 ?
    linksList.join(',') : 'none';
  const header = `v2|ts=${timestampEpochSec}|links=${linksText}|`;
  const digestHex = createHash('sha256')
    .update(`${header}${prefix}:${seed}:${entityIdx}:${eventIdx}`)
    .digest('hex');
  const seedWord = parseInt(stringSlice(digestHex, 0, 8), 16);
  let word = (seedWord ^ (seed >>> 0) ^ (entityIdx * 2654435761)) >>> 0;
  const geo = V3_GEO_REGIONS[word % V3_GEO_REGIONS.length];
  word = advanceDeterministicWord(word ^ eventIdx);
  const asn = 13335 + (word % 50000);
  const ch = V3_CHANNELS[(word >>> 8) % V3_CHANNELS.length];
  const cur = V3_CURRENCIES[(word >>> 16) % V3_CURRENCIES.length];
  const mcc = 5000 + (word % 999);
  const vel1m = 1 + ((word >>> 4) % 48);
  const vel1h = vel1m + ((word >>> 12) % 320);
  let body = `${header}src=${prefix}|ent=${entityIdx + 1}|seq=${eventIdx + 1}|` +
    `geo=${geo}|asn=${asn}|ch=${ch}|cur=${cur}|mcc=${mcc}|` +
    `v1m=${vel1m}|v1h=${vel1h}|fp=${digestHex}`;
  let sigIdx = 0;
  while (body.length < safeBytes) {
    word = advanceDeterministicWord(word ^ (sigIdx + 1) * 0x9e3779b9);
    const w2 = advanceDeterministicWord(word ^ 0xa5a5a5a5);
    const segHex =
      stringPadStart(word.toString(16), 8, '0') +
      stringPadStart(w2.toString(16), 8, '0');
    body += `|f${sigIdx}=${segHex}`;
    sigIdx += 1;
  }
  return stringSlice(body, 0, safeBytes);
}

function buildEventPayloadForProfile(
  cfg, prefix, seed, entityIdx, eventIdx, timestampEpochSec, linksList,
) {
  if (cfg.profileFormat === 'v3') {
    return buildV3EventPayload(
      prefix, seed, entityIdx, eventIdx, cfg.payloadBytesPerEventRow, timestampEpochSec, linksList,
    );
  }
  return buildV2EventPayload(
    prefix, seed, entityIdx, eventIdx, cfg.payloadBytesPerEventRow, timestampEpochSec, linksList,
  );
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

function resolveV3CohortSlots(idx, entityCount) {
  const cohortCount = Math.max(1, Math.floor(entityCount / 8));
  const cohortIdx = Math.floor(idx / 8);
  const stride0 = cohortCount > 1 ? Math.max(1, Math.floor((cohortCount * 3) / 11)) : 0;
  const stride1 = cohortCount > 1 ? Math.max(2, Math.floor((cohortCount * 5) / 11)) : 0;
  const stride3 = cohortCount > 1 ? Math.max(3, Math.floor((cohortCount * 7) / 11)) : 0;
  const c0 = (cohortIdx + stride0) % cohortCount;
  const c1 = (cohortIdx + stride1) % cohortCount;
  const c3 = (cohortIdx + stride3) % cohortCount;
  return {
    idNum: idx + 1,
    shapeIndex: idx % 8,
    slot0: (c0 * 8) + 1,
    slot1: (c1 * 8) + 2,
    slot3: (c3 * 8) + 4,
  };
}

function resolveSlotsForProfile(idx, cfg) {
  return cfg.profileFormat === 'v3' ?
    resolveV3CohortSlots(idx, cfg.entityCount) :
    resolveCohortSlots(idx);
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

function buildV2AccountEventRow(slots, spec, cfg, seed, idx, eIdx) {
  const flagged = eIdx < spec.flaggedLimit ? 1 : 0;
  const crossEntityAlert = eIdx < spec.alertLimit ? 1 : 0;
  const {rowLinks, ts} = buildRowTimestampAndLinks(
    eIdx, spec.flaggedLimit, spec.links, cfg.timeCutoffEpochSeconds,
  );
  const eventPayload = buildEventPayloadForProfile(
    cfg, 'acc', seed, idx, eIdx, ts, rowLinks,
  );
  const payloadChecksum = computeV2PayloadChecksumBps(eventPayload);
  const riskPoints = distributeV2RiskPoints(
    spec.targetPoints, cfg.eventsPerAccount, eIdx, payloadChecksum,
  );
  const byteSize = Buffer.byteLength(eventPayload, 'utf8') + 64;
  return objectFreeze({
    accountId: `acc-${slots.idNum}`,
    amountCents: 1000 + ((seed + idx * 31 + eIdx * 17 + (payloadChecksum % 97)) % 9000),
    byteSize, crossEntityAlert, eventId: `ae-${slots.idNum}-${eIdx + 1}`,
    eventPayload, flagged, payloadChecksum, riskPoints,
  });
}

function buildV2MerchantEventRow(slots, spec, cfg, seed, idx, eIdx) {
  const chargebackFlag = eIdx < spec.chargebackLimit ? 1 : 0;
  const {rowLinks, ts} = buildRowTimestampAndLinks(
    eIdx, spec.chargebackLimit, spec.links, cfg.timeCutoffEpochSeconds,
  );
  const eventPayload = buildEventPayloadForProfile(
    cfg, 'mer', seed, idx, eIdx, ts, rowLinks,
  );
  const payloadChecksum = computeV2PayloadChecksumBps(eventPayload);
  const riskPoints = distributeV2RiskPoints(
    spec.targetPoints, cfg.eventsPerMerchant, eIdx, payloadChecksum,
  );
  const byteSize = Buffer.byteLength(eventPayload, 'utf8') + 64;
  return objectFreeze({
    amountCents: 2000 + ((seed + idx * 19 + eIdx * 13 + (payloadChecksum % 89)) % 5000),
    byteSize, chargebackFlag, eventId: `me-${slots.idNum}-${eIdx + 1}`,
    eventPayload, merchantId: `mer-${slots.idNum}`, payloadChecksum, riskPoints,
  });
}

function buildV2DeviceEventRow(slots, spec, cfg, seed, idx, eIdx) {
  const failedAuthCount = eIdx < spec.failLimit ? 1 : 0;
  const {rowLinks, ts} = buildRowTimestampAndLinks(
    eIdx, spec.failLimit, spec.links, cfg.timeCutoffEpochSeconds,
  );
  const eventPayload = buildEventPayloadForProfile(
    cfg, 'dev', seed, idx, eIdx, ts, rowLinks,
  );
  const payloadChecksum = computeV2PayloadChecksumBps(eventPayload);
  const riskPoints = distributeV2RiskPoints(
    spec.targetPoints, cfg.eventsPerDevice, eIdx, payloadChecksum,
  );
  const byteSize = Buffer.byteLength(eventPayload, 'utf8') + 64;
  return objectFreeze({
    byteSize, deviceId: `dev-${slots.idNum}`, eventId: `de-${slots.idNum}-${eIdx + 1}`,
    eventPayload, failedAuthCount, payloadChecksum, riskPoints,
  });
}

function buildV2RelatedAccountEventRow(slots, spec, cfg, seed, idx, eIdx) {
  const flagged = eIdx < spec.flagLimit ? 1 : 0;
  const {rowLinks, ts} = buildRowTimestampAndLinks(
    eIdx, spec.flagLimit, spec.links, cfg.timeCutoffEpochSeconds,
  );
  const eventPayload = buildEventPayloadForProfile(
    cfg, 'rel', seed, idx, eIdx, ts, rowLinks,
  );
  const payloadChecksum = computeV2PayloadChecksumBps(eventPayload);
  const riskPoints = distributeV2RiskPoints(
    spec.targetPoints, cfg.eventsPerRelatedAccount, eIdx, payloadChecksum,
  );
  const byteSize = Buffer.byteLength(eventPayload, 'utf8') + 64;
  return objectFreeze({
    byteSize, eventId: `re-${slots.idNum}-${eIdx + 1}`,
    eventPayload, flagged, payloadChecksum, relatedAccountId: `rel-${slots.idNum}`, riskPoints,
  });
}

function appendV2AccountEvents(accountEvents, slots, cfg, seed, idx) {
  const spec = resolveV2AccountSpec(slots);
  let totalBytes = 0;
  for (let eIdx = 0; eIdx < cfg.eventsPerAccount; eIdx += 1) {
    const row = buildV2AccountEventRow(slots, spec, cfg, seed, idx, eIdx);
    totalBytes += row.byteSize;
    accountEvents.push(row);
  }
  return totalBytes;
}

function appendV2MerchantEvents(merchantEvents, slots, cfg, seed, idx) {
  const spec = resolveV2MerchantSpec(slots);
  let totalBytes = 0;
  for (let eIdx = 0; eIdx < cfg.eventsPerMerchant; eIdx += 1) {
    const row = buildV2MerchantEventRow(slots, spec, cfg, seed, idx, eIdx);
    totalBytes += row.byteSize;
    merchantEvents.push(row);
  }
  return totalBytes;
}

function appendV2DeviceEvents(deviceEvents, slots, cfg, seed, idx) {
  const spec = resolveV2DeviceSpec(slots);
  let totalBytes = 0;
  for (let eIdx = 0; eIdx < cfg.eventsPerDevice; eIdx += 1) {
    const row = buildV2DeviceEventRow(slots, spec, cfg, seed, idx, eIdx);
    totalBytes += row.byteSize;
    deviceEvents.push(row);
  }
  return totalBytes;
}

function appendV2RelatedAccountEvents(relatedAccountEvents, slots, cfg, seed, idx) {
  const spec = resolveV2RelatedAccountSpec(slots);
  let totalBytes = 0;
  for (let eIdx = 0; eIdx < cfg.eventsPerRelatedAccount; eIdx += 1) {
    const row = buildV2RelatedAccountEventRow(slots, spec, cfg, seed, idx, eIdx);
    totalBytes += row.byteSize;
    relatedAccountEvents.push(row);
  }
  return totalBytes;
}

function generateSingleEntityStageEvents(stageName, idx, cfg, seed) {
  const slots = resolveSlotsForProfile(idx, cfg);
  const rows = [];
  if (stageName === 'account') {
    appendV2AccountEvents(rows, slots, cfg, seed, idx);
    return rows;
  }
  if (stageName === 'merchant') {
    appendV2MerchantEvents(rows, slots, cfg, seed, idx);
    return rows;
  }
  if (stageName === 'device') {
    appendV2DeviceEvents(rows, slots, cfg, seed, idx);
    return rows;
  }
  if (stageName === 'related-account') {
    appendV2RelatedAccountEvents(rows, slots, cfg, seed, idx);
    return rows;
  }
  throw new Error(`Unsupported Scenario B stageName: ${stageName}`);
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
    const slots = resolveSlotsForProfile(idx, cfg);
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

function rebuildPartitionPoliciesIfV3(base, effective) {
  if (base.profileFormat !== 'v3' || !base.partitionPolicies) return {};
  const targetPartitionsByTable = {};
  for (const tableName of Object.keys(base.partitionPolicies)) {
    targetPartitionsByTable[tableName] = base.partitionPolicies[tableName].targetPartitions;
  }
  return {
    partitionPolicies: buildV3PartitionPolicies({
      entityCount: effective.entityCount,
      eventsPerAccount: effective.eventsPerAccount,
      eventsPerDevice: effective.eventsPerDevice,
      eventsPerMerchant: effective.eventsPerMerchant,
      eventsPerRelatedAccount: effective.eventsPerRelatedAccount,
      logicalBytesPerEventRow: effective.logicalBytesPerEventRow,
      targetPartitionsByTable,
    }),
  };
}

function resolveBaseV2Profile(profileId) {
  if (typeof profileId === 'object' && profileId !== null) {
    return profileId;
  }
  if (profileId === undefined || profileId === null || profileId === '') {
    return V2_PROFILES[SCENARIO_B_V2_INVESTIGATION_PROFILE.B0_SMOKE];
  }
  const found = getScenarioBV2ProfileConfig(profileId);
  if (!found) {
    throw new Error(`Unsupported Scenario B v2/v3 profileId: ${profileId}`);
  }
  return found;
}

function resolveV2EffectiveConfig(profileId, options = {}) {
  const base = resolveBaseV2Profile(profileId);
  const intOpt = (val, fb, min = 1) => (Number.isInteger(val) && val >= min ? val : fb);
  const payloadBytesPerEventRow = intOpt(
    options.payloadBytesPerEventRow, base.payloadBytesPerEventRow, 64,
  );
  const effective = {
    ...base,
    entityCount: intOpt(options.entityCount, base.entityCount, 8),
    eventsPerAccount: intOpt(options.eventsPerAccount, base.eventsPerAccount),
    eventsPerDevice: intOpt(options.eventsPerDevice, base.eventsPerDevice),
    eventsPerMerchant: intOpt(options.eventsPerMerchant, base.eventsPerMerchant),
    eventsPerRelatedAccount: intOpt(options.eventsPerRelatedAccount, base.eventsPerRelatedAccount),
    logicalBytesPerEventRow: payloadBytesPerEventRow + 64,
    payloadBytesPerEventRow,
  };
  return objectFreeze({
    ...effective,
    ...rebuildPartitionPoliciesIfV3(base, effective),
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

const STREAMING_COMMON_EVENT_COLS = [
  ['risk_points', 'riskPoints', 'number'],
  ['payload_checksum', 'payloadChecksum', 'number'],
  ['event_payload', 'eventPayload', 'string'],
  ['byte_size', 'byteSize', 'number'],
];

const STREAMING_TABLE_READBACK_SPECS = objectFreeze([
  objectFreeze({
    sqlTable: 'accounts', dsKey: 'accounts', pkCol: 'account_id',
    pkCols: objectFreeze(['account_id']), isEventTable: false,
    columns: objectFreeze([
      ['account_id', 'accountId', 'string'],
      ['related_account_id', 'relatedAccountId', 'string'],
    ]),
  }),
  objectFreeze({
    sqlTable: 'account_events', dsKey: 'accountEvents', pkCol: 'event_id',
    pkCols: objectFreeze(['account_id', 'event_id']), isEventTable: true,
    columns: objectFreeze([
      ['event_id', 'eventId', 'string'], ['account_id', 'accountId', 'string'],
      ['amount_cents', 'amountCents', 'number'], ['flagged', 'flagged', 'number'],
      ['cross_entity_alert', 'crossEntityAlert', 'number'], ...STREAMING_COMMON_EVENT_COLS,
    ]),
  }),
  objectFreeze({
    sqlTable: 'merchants', dsKey: 'merchants', pkCol: 'merchant_id',
    pkCols: objectFreeze(['merchant_id']), isEventTable: false,
    columns: objectFreeze([
      ['merchant_id', 'merchantId', 'string'],
      ['category_code', 'categoryCode', 'string'],
    ]),
  }),
  objectFreeze({
    sqlTable: 'merchant_events', dsKey: 'merchantEvents', pkCol: 'event_id',
    pkCols: objectFreeze(['merchant_id', 'event_id']), isEventTable: true,
    columns: objectFreeze([
      ['event_id', 'eventId', 'string'], ['merchant_id', 'merchantId', 'string'],
      ['amount_cents', 'amountCents', 'number'], ['chargeback_flag', 'chargebackFlag', 'number'],
      ...STREAMING_COMMON_EVENT_COLS,
    ]),
  }),
  objectFreeze({
    sqlTable: 'devices', dsKey: 'devices', pkCol: 'device_id',
    pkCols: objectFreeze(['device_id']), isEventTable: false,
    columns: objectFreeze([
      ['device_id', 'deviceId', 'string'],
      ['os_family', 'osFamily', 'string'],
    ]),
  }),
  objectFreeze({
    sqlTable: 'device_events', dsKey: 'deviceEvents', pkCol: 'event_id',
    pkCols: objectFreeze(['device_id', 'event_id']), isEventTable: true,
    columns: objectFreeze([
      ['event_id', 'eventId', 'string'], ['device_id', 'deviceId', 'string'],
      ['failed_auth_count', 'failedAuthCount', 'number'], ...STREAMING_COMMON_EVENT_COLS,
    ]),
  }),
  objectFreeze({
    sqlTable: 'related_accounts', dsKey: 'relatedAccounts', pkCol: 'related_account_id',
    pkCols: objectFreeze(['related_account_id']), isEventTable: false,
    columns: objectFreeze([
      ['related_account_id', 'relatedAccountId', 'string'],
      ['linked_account_id', 'linkedAccountId', 'string'],
    ]),
  }),
  objectFreeze({
    sqlTable: 'related_account_events', dsKey: 'relatedAccountEvents', pkCol: 'event_id',
    pkCols: objectFreeze(['related_account_id', 'event_id']), isEventTable: true,
    columns: objectFreeze([
      ['event_id', 'eventId', 'string'], ['related_account_id', 'relatedAccountId', 'string'],
      ['flagged', 'flagged', 'number'], ...STREAMING_COMMON_EVENT_COLS,
    ]),
  }),
]);

function normalizeRowForStreamingDigest(row, spec, useCamelCase = false) {
  const out = {};
  for (let i = 0; i < spec.columns.length; i += 1) {
    const [sqlCol, camelCol, colType] = spec.columns[i];
    const raw = useCamelCase ? (row[camelCol] ?? row[sqlCol]) : (row[sqlCol] ?? row[camelCol]);
    out[sqlCol] = colType === 'number' ? Number(raw ?? 0) : String(raw ?? '');
  }
  return out;
}

function computeStreamingDatasetDigest({
  profileId, seed, tableDigests, tableLogicalBytes, tableRowCounts,
}) {
  const canonicalTables = [];
  for (let i = 0; i < STREAMING_TABLE_READBACK_SPECS.length; i += 1) {
    const sqlTable = STREAMING_TABLE_READBACK_SPECS[i].sqlTable;
    canonicalTables.push({
      digest: tableDigests[sqlTable],
      logicalBytes: Number(tableLogicalBytes[sqlTable] ?? 0),
      rowCount: Number(tableRowCounts[sqlTable] ?? 0),
      table: sqlTable,
    });
  }
  return createHash('sha256').update(JSON.stringify({
    profileId: profileId || null,
    scenarioId: SCENARIO_B_ID,
    seed: Number.isInteger(seed) ? seed : null,
    tables: canonicalTables,
    verificationMethod: 'streaming-incremental-sha256-v3',
  })).digest('hex');
}

function* iterateLexicographicalIds(maxId) {
  if (!Number.isInteger(maxId) || maxId < 1) return;
  let current = 1;
  for (let count = 0; count < maxId; count += 1) {
    yield current;
    if (count + 1 >= maxId) break;
    if (current * 10 <= maxId) {
      current *= 10;
    } else {
      while (current % 10 === 9 || current + 1 > maxId) {
        current = Math.floor(current / 10);
      }
      current += 1;
    }
  }
}

function buildStreamingEntityRow(sqlTable, idNum, seed) {
  const idx = idNum - 1;
  if (sqlTable === 'accounts') {
    return objectFreeze({
      accountId: `acc-${idNum}`,
      expectedGraphShape: SCENARIO_B_V2_GRAPH_SHAPE_LADDER[idx % 8],
      relatedAccountId: `rel-${idNum}`,
    });
  }
  if (sqlTable === 'merchants') {
    return objectFreeze({categoryCode: (idx + seed) % 10, merchantId: `mer-${idNum}`});
  }
  if (sqlTable === 'devices') {
    return objectFreeze({deviceId: `dev-${idNum}`, osFamily: idx % 2 === 0 ? 'linux' : 'ios'});
  }
  return objectFreeze({linkedAccountId: `acc-${idNum}`, relatedAccountId: `rel-${idNum}`});
}

function buildStreamingEventRowForTable(sqlTable, slots, spec, cfg, seed, idx, eIdx) {
  if (sqlTable === 'account_events') {
    return buildV2AccountEventRow(slots, spec, cfg, seed, idx, eIdx);
  }
  if (sqlTable === 'merchant_events') {
    return buildV2MerchantEventRow(slots, spec, cfg, seed, idx, eIdx);
  }
  if (sqlTable === 'device_events') {
    return buildV2DeviceEventRow(slots, spec, cfg, seed, idx, eIdx);
  }
  return buildV2RelatedAccountEventRow(slots, spec, cfg, seed, idx, eIdx);
}

function resolveEventCountAndSpec(sqlTable, slots, cfg) {
  if (sqlTable === 'account_events') {
    return {count: cfg.eventsPerAccount, spec: resolveV2AccountSpec(slots)};
  }
  if (sqlTable === 'merchant_events') {
    return {count: cfg.eventsPerMerchant, spec: resolveV2MerchantSpec(slots)};
  }
  if (sqlTable === 'device_events') {
    return {count: cfg.eventsPerDevice, spec: resolveV2DeviceSpec(slots)};
  }
  return {count: cfg.eventsPerRelatedAccount, spec: resolveV2RelatedAccountSpec(slots)};
}

function* streamSingleTableRowsLexicographically(tableSpec, cfg, seed) {
  if (!tableSpec.isEventTable) {
    for (const idNum of iterateLexicographicalIds(cfg.entityCount)) {
      yield buildStreamingEntityRow(tableSpec.sqlTable, idNum, seed);
    }
    return;
  }
  for (const idNum of iterateLexicographicalIds(cfg.entityCount)) {
    const idx = idNum - 1;
    const slots = resolveSlotsForProfile(idx, cfg);
    const {count, spec} = resolveEventCountAndSpec(tableSpec.sqlTable, slots, cfg);
    for (const eNum of iterateLexicographicalIds(count)) {
      yield buildStreamingEventRowForTable(
        tableSpec.sqlTable, slots, spec, cfg, seed, idx, eNum - 1,
      );
    }
  }
}

function createStreamingTableChunk(chunkIndex, tableSpec, cfg, batch, logicalBytes) {
  return objectFreeze({
    chunkIndex,
    isEventTable: tableSpec.isEventTable,
    logicalBytes,
    pkCol: tableSpec.pkCol,
    profileId: cfg.profileId,
    rowCount: batch.length,
    rows: objectFreeze(batch),
    sqlTable: tableSpec.sqlTable,
    tableName: tableSpec.dsKey,
    workloadVersion: SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION,
  });
}

function resolveStreamOptions(options = {}) {
  const profileOrId = options.profileConfig || options.profileId || options.profile ||
    SCENARIO_B_V3_REALIZED_PROFILE.B0_LAB_PARTITIONED_V3;
  const seed = Number.isInteger(options.seed) ? options.seed : 20261130;
  const chunkRowBound = Number.isInteger(options.chunkRowBound) && options.chunkRowBound > 0 ?
    options.chunkRowBound : 256;
  return {cfg: resolveV2EffectiveConfig(profileOrId, options), chunkRowBound, seed};
}

function* streamSingleTableBatches(tableSpec, cfg, seed, chunkRowBound) {
  let batch = [];
  let batchLogicalBytes = 0;
  for (const row of streamSingleTableRowsLexicographically(tableSpec, cfg, seed)) {
    batch.push(row);
    batchLogicalBytes += tableSpec.isEventTable ? Number(row.byteSize || 64) : 64;
    if (batch.length >= chunkRowBound) {
      yield {batch, batchLogicalBytes, tableSpec};
      batch = [];
      batchLogicalBytes = 0;
    }
  }
  if (batch.length > 0) {
    yield {batch, batchLogicalBytes, tableSpec};
  }
}

function* interleaveTableBatchStreams(tableSpecs, cfg, seed, chunkRowBound) {
  const active = arrayMap(tableSpecs, (tableSpec) =>
    streamSingleTableBatches(tableSpec, cfg, seed, chunkRowBound),
  );
  while (active.length > 0) {
    let idx = 0;
    while (idx < active.length) {
      const next = active[idx].next();
      if (next.done) {
        active.splice(idx, 1);
      } else {
        yield next.value;
        idx += 1;
      }
    }
  }
}

function* streamScenarioBProfileTables(options = {}) {
  const {cfg, chunkRowBound, seed} = resolveStreamOptions(options);
  const dimensionSpecs = arrayFilter(
    STREAMING_TABLE_READBACK_SPECS, (spec) => !spec.isEventTable,
  );
  const eventSpecs = arrayFilter(
    STREAMING_TABLE_READBACK_SPECS, (spec) => spec.isEventTable,
  );
  let chunkIndex = 0;
  for (const groupSpecs of [dimensionSpecs, eventSpecs]) {
    for (const {batch, batchLogicalBytes, tableSpec} of interleaveTableBatchStreams(
      groupSpecs, cfg, seed, chunkRowBound,
    )) {
      chunkIndex += 1;
      yield createStreamingTableChunk(chunkIndex, tableSpec, cfg, batch, batchLogicalBytes);
    }
  }
}

function computeExpectedStreamingTableStats(cfg) {
  const entityCount = cfg.entityCount;
  const bytesPerEvent = cfg.logicalBytesPerEventRow;
  const expectedTableRowCounts = objectFreeze({
    accounts: entityCount,
    account_events: entityCount * cfg.eventsPerAccount,
    merchants: entityCount,
    merchant_events: entityCount * cfg.eventsPerMerchant,
    devices: entityCount,
    device_events: entityCount * cfg.eventsPerDevice,
    related_accounts: entityCount,
    related_account_events: entityCount * cfg.eventsPerRelatedAccount,
  });
  const expectedTableLogicalBytes = objectFreeze({
    accounts: entityCount * ENTITY_ROW_LOGICAL_BYTES,
    account_events: expectedTableRowCounts.account_events * bytesPerEvent,
    merchants: entityCount * ENTITY_ROW_LOGICAL_BYTES,
    merchant_events: expectedTableRowCounts.merchant_events * bytesPerEvent,
    devices: entityCount * ENTITY_ROW_LOGICAL_BYTES,
    device_events: expectedTableRowCounts.device_events * bytesPerEvent,
    related_accounts: entityCount * ENTITY_ROW_LOGICAL_BYTES,
    related_account_events: expectedTableRowCounts.related_account_events * bytesPerEvent,
  });
  const totalEntityRows = entityCount * 4;
  const totalEventRows = expectedTableRowCounts.account_events +
    expectedTableRowCounts.merchant_events +
    expectedTableRowCounts.device_events +
    expectedTableRowCounts.related_account_events;
  const totalEntityLogicalBytes = totalEntityRows * ENTITY_ROW_LOGICAL_BYTES;
  const totalEventLogicalBytes = totalEventRows * bytesPerEvent;
  const totalLogicalBytes = totalEntityLogicalBytes + totalEventLogicalBytes;
  return {
    expectedTableLogicalBytes,
    expectedTableRowCounts,
    tableStats: objectFreeze({
      logicalContentBytes: totalEventLogicalBytes,
      totalEntityLogicalBytes,
      totalEntityRows,
      totalEventLogicalBytes,
      totalEventRows,
      totalLogicalBytes,
      totalRows: totalEntityRows + totalEventRows,
    }),
  };
}

function computeStreamingDatasetVerification(cfg, seed, streamOptions = {}) {
  const specBySqlTable = Object.fromEntries(
    arrayMap(STREAMING_TABLE_READBACK_SPECS, (s) => [s.sqlTable, s]),
  );
  const hashers = {};
  const tableRowCounts = {};
  const tableLogicalBytes = {};
  for (let i = 0; i < STREAMING_TABLE_READBACK_SPECS.length; i += 1) {
    const sqlTable = STREAMING_TABLE_READBACK_SPECS[i].sqlTable;
    hashers[sqlTable] = createHash('sha256');
    tableRowCounts[sqlTable] = 0;
    tableLogicalBytes[sqlTable] = 0;
  }
  let totalRows = 0;
  let totalLogicalBytes = 0;
  let totalEventRows = 0;
  let totalEntityRows = 0;
  let chunkCount = 0;
  for (const chunk of streamScenarioBProfileTables({
    ...streamOptions, profileConfig: cfg, seed,
  })) {
    chunkCount += 1;
    const spec = specBySqlTable[chunk.sqlTable];
    const hasher = hashers[chunk.sqlTable];
    for (let i = 0; i < chunk.rows.length; i += 1) {
      const norm = normalizeRowForStreamingDigest(chunk.rows[i], spec, true);
      hasher.update(`${JSON.stringify(norm)}\n`);
    }
    tableRowCounts[chunk.sqlTable] += chunk.rowCount;
    tableLogicalBytes[chunk.sqlTable] += chunk.logicalBytes;
    totalRows += chunk.rowCount;
    totalLogicalBytes += chunk.logicalBytes;
    if (chunk.isEventTable) totalEventRows += chunk.rowCount;
    else totalEntityRows += chunk.rowCount;
  }
  const tableDigests = {};
  for (let i = 0; i < STREAMING_TABLE_READBACK_SPECS.length; i += 1) {
    const sqlTable = STREAMING_TABLE_READBACK_SPECS[i].sqlTable;
    tableDigests[sqlTable] = hashers[sqlTable].digest('hex');
  }
  const datasetDigest = computeStreamingDatasetDigest({
    profileId: cfg.profileId,
    seed,
    tableDigests,
    tableLogicalBytes,
    tableRowCounts,
  });
  return objectFreeze({
    chunkCount,
    datasetDigest,
    profileId: cfg.profileId,
    seed,
    tableDigests: objectFreeze(tableDigests),
    tableLogicalBytes: objectFreeze(tableLogicalBytes),
    tableRowCounts: objectFreeze(tableRowCounts),
    totalEntityRows,
    totalEventRows,
    totalLogicalBytes,
    totalRows,
    verificationMethod: 'streaming-incremental-sha256-v3',
  });
}

function isWildcardV2Shape(rawShape) {
  return !rawShape || rawShape === 'aggregate-mix' || rawShape === 'main' || rawShape === 'smoke';
}

function computeGcd(a, b) {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function chooseCoprimeCohortStride(totalCohorts) {
  if (totalCohorts <= 2) return 1;
  let candidate = Math.max(1, Math.floor(totalCohorts * 0.6180339887));
  while (computeGcd(candidate, totalCohorts) !== 1) {
    candidate = (candidate + 1) % totalCohorts || 1;
  }
  return candidate;
}

function resolveStridedCandidateSpec(i, params) {
  const {coprimeStep, fixedShapeIdx, isAll, shapeStride, totalCohorts} = params;
  const shapeIdx = isAll ? (i % 8) : fixedShapeIdx;
  const cohortRound = isAll ? Math.floor(i / 8) : i;
  const offset = isAll ? (shapeIdx * shapeStride) : 0;
  const cohortIdx = ((cohortRound * coprimeStep) + offset) % totalCohorts;
  const idNum = (cohortIdx * 8) + shapeIdx + 1;
  return objectFreeze({
    accountId: `acc-${idNum}`,
    expectedGraphShape: SCENARIO_B_V2_GRAPH_SHAPE_LADDER[shapeIdx],
    relatedAccountId: `rel-${idNum}`,
  });
}

function buildStreamingCandidateAccounts(cfg, rawShape, desiredCount = 256) {
  const isAll = isWildcardV2Shape(rawShape);
  if (!isAll && !arrayIncludes(SCENARIO_B_V2_GRAPH_SHAPE_LADDER, rawShape)) {
    throw new Error(`Unsupported Scenario B v2 target graph shape: ${rawShape}`);
  }
  const totalCohorts = Math.max(1, Math.floor(cfg.entityCount / 8));
  const maxForShape = isAll ? cfg.entityCount : totalCohorts;
  const resolvedDesired = Number.isInteger(desiredCount) && desiredCount > 0 ? desiredCount : 256;
  const targetCount = Math.min(maxForShape, Math.max(isAll ? 8 : 1, resolvedDesired));
  const params = {
    coprimeStep: chooseCoprimeCohortStride(totalCohorts),
    fixedShapeIdx: isAll ? -1 : arrayIndexOf(SCENARIO_B_V2_GRAPH_SHAPE_LADDER, rawShape),
    isAll,
    shapeStride: Math.max(1, Math.floor(totalCohorts / 8)),
    totalCohorts,
  };
  const out = [];
  for (let i = 0; i < targetCount; i += 1) {
    out.push(resolveStridedCandidateSpec(i, params));
  }
  return objectFreeze(out);
}

function isProfileConfigObject(input) {
  return Boolean(
    input && typeof input === 'object' &&
    input.applicationPartitions !== undefined &&
    input.eventsPerAccount !== undefined,
  );
}

function normalizeV3StreamingOptions(input = {}) {
  const options = isProfileConfigObject(input) ? {profileConfig: input} : (input || {});
  const explicit = options.profileConfig ?? options.profileId ?? options.profile;
  const profileOrId = explicit === undefined ?
    SCENARIO_B_V3_REALIZED_PROFILE.B1_PRIMARY_V3 : explicit;
  const seed = Number.isInteger(options.seed) ? options.seed : 20261130;
  return {cfg: resolveV2EffectiveConfig(profileOrId, options), seed};
}

function createStreamingScenarioBV3Dataset(profileConfigOrOptions = {}) {
  const {cfg, seed} = normalizeV3StreamingOptions(profileConfigOrOptions);
  const {expectedTableLogicalBytes, expectedTableRowCounts, tableStats} =
    computeExpectedStreamingTableStats(cfg);
  const profileFormat = cfg.profileFormat || 'v2';
  const descriptorDigest = createHash('sha256').update(JSON.stringify({
    entityCount: cfg.entityCount,
    eventsPerAccount: cfg.eventsPerAccount,
    eventsPerDevice: cfg.eventsPerDevice,
    eventsPerMerchant: cfg.eventsPerMerchant,
    eventsPerRelatedAccount: cfg.eventsPerRelatedAccount,
    payloadBytesPerEventRow: cfg.payloadBytesPerEventRow,
    profileFormat,
    profileId: cfg.profileId,
    scenarioId: SCENARIO_B_ID,
    seed,
    workloadVersion: SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION,
  })).digest('hex');

  return objectFreeze({
    computeStreamingVerification: (streamOptions = {}) =>
      computeStreamingDatasetVerification(cfg, seed, streamOptions),
    datasetSha256: descriptorDigest,
    expectedTableLogicalBytes,
    expectedTableRowCounts,
    getCandidateAccounts: (rawShape, limit) =>
      buildStreamingCandidateAccounts(cfg, rawShape, limit),
    materialized: false,
    partitionPolicies: cfg.partitionPolicies || null,
    profileConfig: cfg,
    profileFormat,
    profileId: cfg.profileId,
    scenarioId: SCENARIO_B_ID,
    seed,
    streamTables: (streamOptions = {}) =>
      streamScenarioBProfileTables({...streamOptions, profileConfig: cfg, seed}),
    tableRowCounts: expectedTableRowCounts,
    tableStats,
    workloadVersion: SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION,
  });
}

function resolveV2CandidateAccounts(dataset, rawShape, desiredCount) {
  if (typeof dataset?.getCandidateAccounts === 'function') {
    return dataset.getCandidateAccounts(rawShape, desiredCount);
  }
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

export {
  DEFAULT_TIME_CUTOFF_EPOCH_SEC,
  SCENARIO_B_V2_GRAPH_SHAPE,
  SCENARIO_B_V2_GRAPH_SHAPE_LADDER,
  SCENARIO_B_V2_INVESTIGATION_PROFILE,
  SCENARIO_B_V2_WORKLOAD_MANIFEST,
  SCENARIO_B_V3_REALIZED_PROFILE,
  SCENARIO_B_WORKLOAD_VERSION,
  STREAMING_TABLE_READBACK_SPECS,
  V2_FORBIDDEN_CALLER_FIELDS,
  buildLagrangeHttpDecisionBody,
  computeStreamingDatasetDigest,
  computeV2PayloadChecksumBps,
  createScenarioBRiskDatasetChunkStream,
  createStreamingScenarioBV3Dataset,
  deployAndAwaitLagrangeHttpServices,
  generateScenarioBV2RiskDataset,
  generateSingleEntityStageEvents,
  getScenarioBV2ProfileConfig,
  getScenarioBV3ProfileConfig,
  isScenarioBV2ProfileId,
  isScenarioBV3ProfileId,
  isV2DynamicRequest,
  normalizeRowForStreamingDigest,
  optionalV2DecisionFields,
  resolveV2CandidateAccounts,
  resolveV2EffectiveConfig,
  streamScenarioBProfileTables,
};
