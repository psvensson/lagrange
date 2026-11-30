import {createComparisonHistoryRecord} from './oltp-comparison-history-store.js';

const stringTrim = Function.call.bind(String.prototype.trim);
const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayJoin = Function.call.bind(Array.prototype.join);
const objectKeys = Object.keys;
const objectFreeze = Object.freeze;

export const SCENARIO_B_FAIRNESS_GATE_VERSION =
  'scenario-b-fairness-and-version-gate-v1';

const DEFAULT_FRAMEWORK_SHA = 'bc2875e0f521686ff7c176d84b7c4ab9195bb8a4';
const DEFAULT_TIDB_SHA = 'pingcap/tidb:v8.5.8+tikv:v8.5.8+pd:v8.5.8';
const DEFAULT_SCENARIO_ID = 'tidb-distributed-risk-decision';
const DEFAULT_PROFILE_ID = 'risk-three-island-rf3';
const DEFAULT_RECORDED_AT = '2026-10-30T15:30:00.000Z';

const DEFAULT_GATE_SYSTEMS = objectFreeze({
  lagrange: objectFreeze({version: '0.3.0', commitSha: DEFAULT_FRAMEWORK_SHA}),
  tidbTikv: objectFreeze({version: 'v8.5.8', commitSha: DEFAULT_TIDB_SHA}),
});

function validateScenarioId(scenarioId) {
  if (typeof scenarioId !== 'string' || stringTrim(scenarioId).length === 0) {
    throw new Error('scenarioId must be a non-empty string');
  }
}

function extractVersion(systemObj) {
  if (typeof systemObj?.version === 'string') {
    return stringTrim(systemObj.version);
  }
  return '';
}

function resolveSystemVersions(systems) {
  const lagrangeVersion = extractVersion(systems?.lagrange);
  const tidbTikvVersion = extractVersion(systems?.tidbTikv);
  if (!lagrangeVersion || !tidbTikvVersion) {
    throw new Error('systems.lagrange.version and systems.tidbTikv.version must be non-empty');
  }
  return {lagrangeVersion, tidbTikvVersion};
}

function isRecordMatchingScenario(record, scenarioId, profileId, filterProfile) {
  if (record?.framework?.scenarioId !== scenarioId) {
    return false;
  }
  if (filterProfile && record?.framework?.profileId !== profileId) {
    return false;
  }
  return true;
}

function findMatchingRecords(
  records, scenarioId, profileId, lagrangeVersion, tidbTikvVersion,
) {
  const filterProfile = typeof profileId === 'string' && stringTrim(profileId).length > 0;
  let latestScenarioRecord;
  let matchedRecord;

  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (!isRecordMatchingScenario(record, scenarioId, profileId, filterProfile)) {
      continue;
    }
    latestScenarioRecord = record;
    if (
      record?.systems?.lagrange?.version === lagrangeVersion &&
      record?.systems?.tidbTikv?.version === tidbTikvVersion
    ) {
      matchedRecord = record;
    }
  }

  return {latestScenarioRecord, matchedRecord};
}

function buildRunReason(
  forceRerun, scenarioId, latestScenarioRecord, lagrangeVersion, tidbTikvVersion,
) {
  if (forceRerun) {
    return `Force rerun requested for ${scenarioId}`;
  }
  if (latestScenarioRecord) {
    return `System version changed for ${scenarioId}`;
  }
  return `No prior record for ${scenarioId} at lagrange=${lagrangeVersion}, ` +
    `tidbTikv=${tidbTikvVersion}`;
}

function buildSkippedGateResult(context) {
  const {scenarioId, profileId, lagrangeVersion, tidbTikvVersion, matchedRecord} = context;
  return objectFreeze({
    shouldRun: false,
    skippedBecauseSystemVersionsUnchanged: true,
    scenarioId,
    profileId: profileId || undefined,
    lagrangeVersion,
    tidbTikvVersion,
    matchedCombinationSha256: matchedRecord.combinationSha256,
    matchedRecord,
    reason: `Skipped scenario ${scenarioId}: lagrange (${lagrangeVersion}) and ` +
      `tidbTikv (${tidbTikvVersion}) versions unchanged`,
  });
}

function buildExecutableGateResult(context) {
  const {
    scenarioId, profileId, lagrangeVersion, tidbTikvVersion,
    forceRerun, latestScenarioRecord,
  } = context;
  const lagrangeVersionChanged = Boolean(
    latestScenarioRecord && latestScenarioRecord?.systems?.lagrange?.version !== lagrangeVersion,
  );
  const tidbTikvVersionChanged = Boolean(
    latestScenarioRecord && latestScenarioRecord?.systems?.tidbTikv?.version !== tidbTikvVersion,
  );
  return objectFreeze({
    shouldRun: true,
    skippedBecauseSystemVersionsUnchanged: false,
    scenarioId,
    profileId: profileId || undefined,
    lagrangeVersion,
    tidbTikvVersion,
    lagrangeVersionChanged,
    tidbTikvVersionChanged,
    matchedCombinationSha256: undefined,
    matchedRecord: undefined,
    reason: buildRunReason(
      forceRerun, scenarioId, latestScenarioRecord, lagrangeVersion, tidbTikvVersion,
    ),
  });
}

export function evaluateScenarioSystemVersionGate(options = {}) {
  const {
    existingRecords = [], scenarioId, profileId, systems = {}, forceRerun = false,
  } = options;

  validateScenarioId(scenarioId);
  const {lagrangeVersion, tidbTikvVersion} = resolveSystemVersions(systems);
  const records = Array.isArray(existingRecords) ? existingRecords : [];

  const {latestScenarioRecord, matchedRecord} = findMatchingRecords(
    records, scenarioId, profileId, lagrangeVersion, tidbTikvVersion,
  );

  const matched = Boolean(matchedRecord && forceRerun !== true);
  const context = {
    scenarioId,
    profileId,
    lagrangeVersion,
    tidbTikvVersion,
    forceRerun,
    matchedRecord,
    latestScenarioRecord,
  };

  if (matched) {
    return buildSkippedGateResult(context);
  }
  return buildExecutableGateResult(context);
}

export function evaluateScenarioBFairnessGate(evidence = {}) {
  const checks = objectFreeze({
    tidbPushdownDiagnosticsVerified: Boolean(
      evidence.tidbPushdownVerified === true &&
      evidence.tidbRawHistoryForcedThroughCoordinator !== true,
    ),
    distributedCoordinatorFairnessVerified: Boolean(
      evidence.topologyProfile === 'single-zone-rf3' ||
      evidence.distributedCoordinatorFairnessSatisfied === true,
    ),
    warmStateAndReadOnlyHistoryVerified: Boolean(
      evidence.warmStateVerified === true && evidence.readOnlyHistoryVerified === true,
    ),
    resourceParityAndCoordinatorBudgetVerified: Boolean(
      evidence.resourceParityVerified === true && evidence.coordinatorResourcesCounted === true,
    ),
    edgeAccountingWindowVerified: Boolean(
      evidence.edgeAccountingWindowClosed === true &&
      typeof evidence.crossIslandBytesPerRequest === 'number' &&
      evidence.crossIslandBytesPerRequest >= 0,
    ),
    oracleAndMovementIdentityVerified: Boolean(
      evidence.oraclePassed === true && evidence.movementIdentityPreserved === true,
    ),
    observedTimingVerified: Boolean(evidence.timingSource === 'observed'),
  });

  const failedChecks = arrayFilter(objectKeys(checks), (key) => !checks[key]);
  const comparable = failedChecks.length === 0;
  const nonComparableReason = comparable ?
    '' : `Scenario B non-comparable: failed [${arrayJoin(failedChecks, ', ')}]`;

  return objectFreeze({
    gateVersion: SCENARIO_B_FAIRNESS_GATE_VERSION,
    comparable,
    nonComparableReason,
    failedChecks: objectFreeze(failedChecks),
    checks,
  });
}

function nullableFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function resolveLagrangeBytes(edgeSummary) {
  return nullableFiniteNumber(
    edgeSummary?.lagrangeCrossIslandBytesPerRequest ??
    edgeSummary?.crossIslandBytesPerRequest,
  );
}

function buildLagrangeScorecard(edgeSummary, movementComparison) {
  const bytes = resolveLagrangeBytes(edgeSummary);
  const moveP99 = nullableFiniteNumber(movementComparison?.lagrange?.duringMoveP99Ms);
  const routing = nullableFiniteNumber(movementComparison?.lagrange?.routingConvergenceMs);
  const advantage = typeof movementComparison?.colocationAdvantage === 'boolean' ?
    movementComparison.colocationAdvantage : null;

  return objectFreeze({
    crossIslandBytesPerRequest: bytes,
    duringMoveP99Ms: moveP99,
    routingConvergenceMs: routing,
    colocationAdvantage: advantage,
  });
}

function buildTiDbScorecard(edgeSummary, movementComparison) {
  const bytes = nullableFiniteNumber(edgeSummary?.tidbCrossIslandBytesPerRequest);
  const moveP99 = nullableFiniteNumber(movementComparison?.tidb?.duringMoveP99Ms);
  const routing = nullableFiniteNumber(movementComparison?.tidb?.routingConvergenceMs);

  return objectFreeze({
    crossIslandBytesPerRequest: bytes,
    duringMoveP99Ms: moveP99,
    routingConvergenceMs: routing,
    colocationAdvantage: false,
  });
}

function buildFrameworkSection(framework = {}) {
  return {
    ...framework,
    frameworkVersion: framework.frameworkVersion || '0.3.0',
    frameworkCommitSha: framework.frameworkCommitSha || DEFAULT_FRAMEWORK_SHA,
    scenarioId: framework.scenarioId || DEFAULT_SCENARIO_ID,
    profileId: framework.profileId || DEFAULT_PROFILE_ID,
  };
}

function buildSystemEntry(sys, defaultVersion, defaultSha) {
  return {
    present: true,
    version: sys?.version || defaultVersion,
    commitSha: sys?.commitSha || defaultSha,
  };
}

function buildSystemsSection(systems = {}) {
  return {
    lagrange: buildSystemEntry(systems.lagrange, '0.3.0', DEFAULT_FRAMEWORK_SHA),
    tidbTikv: buildSystemEntry(systems.tidbTikv, 'v8.5.8', DEFAULT_TIDB_SHA),
  };
}

function resolveRecordedAt(recordedAt) {
  if (typeof recordedAt === 'string') {
    const trimmed = stringTrim(recordedAt);
    if (trimmed) return trimmed;
  }
  return DEFAULT_RECORDED_AT;
}

function resolveOpsPerSec(result) {
  return nullableFiniteNumber(result?.decisionsPerSec ?? result?.opsPerSec);
}

function nonNegativeIntOrZero(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

function intOrFallback(value, fallback) {
  return Number.isInteger(value) ? value : fallback;
}

function buildSystemMetrics(result, scorecard) {
  const ops = resolveOpsPerSec(result);
  const latency = result?.latencyMs && typeof result.latencyMs === 'object' ?
    result.latencyMs : null;
  const totalDecisions = nonNegativeIntOrZero(result?.totalDecisions);
  const transactions = result?.transactions || {
    measuredAttempted: totalDecisions,
    measuredSucceeded: totalDecisions,
    failed: 0,
    retries: 0,
  };
  return {
    opsPerSec: ops,
    latencyMs: latency,
    transactions,
    semanticProofs: {
      passedCount: intOrFallback(result?.oraclePassedCount, totalDecisions),
      requiredCount: intOrFallback(result?.oracleRequiredCount, totalDecisions),
    },
    scenarioBScorecard: scorecard,
  };
}

export function buildScenarioBScorecardRecord(options = {}) {
  const {
    fairnessReport,
    lagrangeResult,
    tidbResult,
    edgeSummary,
    movementComparison,
    framework = {},
    systems = {},
    recordedAt,
    evidenceSource = {},
  } = options;

  const lagrangeScorecard = buildLagrangeScorecard(edgeSummary, movementComparison);
  const tidbScorecard = buildTiDbScorecard(edgeSummary, movementComparison);

  const evidenceKind = fairnessReport?.comparable ?
    'observed-paired-run' : 'contract-model-verification';

  const record = createComparisonHistoryRecord({
    framework: buildFrameworkSection(framework),
    systems: buildSystemsSection(systems),
    recordedAt: resolveRecordedAt(recordedAt),
    evidenceSource: {
      kind: evidenceKind,
      ...evidenceSource,
    },
    metrics: {
      lagrange: buildSystemMetrics(lagrangeResult, lagrangeScorecard),
      tidbTikv: buildSystemMetrics(tidbResult, tidbScorecard),
    },
  });

  return objectFreeze({
    ...record,
    comparable: Boolean(fairnessReport?.comparable),
    nonComparableReason: fairnessReport?.nonComparableReason || '',
  });
}

function buildSkippedComparisonOutcome(versionGate) {
  return objectFreeze({
    skipped: true,
    skippedBecauseSystemVersionsUnchanged: true,
    executed: false,
    versionGate,
    record: versionGate.matchedRecord,
  });
}

async function executeComparisonRun(executeComparison, context) {
  if (typeof executeComparison === 'function') {
    return await executeComparison(context);
  }
  return {};
}

function buildComparisonRunRecord(runOutput, fairnessReport, scenarioId, profileId, systems) {
  return buildScenarioBScorecardRecord({
    fairnessReport,
    lagrangeResult: runOutput?.lagrangeResult,
    tidbResult: runOutput?.tidbResult,
    edgeSummary: runOutput?.edgeSummary,
    movementComparison: runOutput?.movementComparison,
    framework: {...runOutput?.framework, scenarioId, profileId},
    systems,
    recordedAt: runOutput?.recordedAt,
    evidenceSource: runOutput?.evidenceSource,
  });
}

export async function runScenarioBVersionGatedComparison(options = {}) {
  const {
    existingRecords = [],
    scenarioId = DEFAULT_SCENARIO_ID,
    profileId = DEFAULT_PROFILE_ID,
    systems = DEFAULT_GATE_SYSTEMS,
    forceRerun = false,
    executeComparison,
  } = options;

  const versionGate = evaluateScenarioSystemVersionGate({
    existingRecords, scenarioId, profileId, systems, forceRerun,
  });

  if (versionGate.shouldRun === false) {
    return buildSkippedComparisonOutcome(versionGate);
  }

  const runOutput = await executeComparisonRun(
    executeComparison, {scenarioId, profileId, systems},
  );
  const fairnessReport = evaluateScenarioBFairnessGate(runOutput?.fairnessEvidence || {});
  const record = buildComparisonRunRecord(
    runOutput, fairnessReport, scenarioId, profileId, systems,
  );

  return objectFreeze({
    skipped: false,
    skippedBecauseSystemVersionsUnchanged: false,
    executed: true,
    versionGate,
    fairnessReport,
    record,
  });
}
