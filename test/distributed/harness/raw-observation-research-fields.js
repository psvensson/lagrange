// The fields a research-grade run record adds to the v2 raw observation record:
// the per-statement timeline and statement catalog, the custody of retained
// statement evidence, the substrate descriptor and the round-trip matrices.
// They are validated here, beside their owner, through the helper kit the one
// record validator passes in (raw-observation-record.js), so there is one
// validator and one entry point. Records of earlier campaigns carry none of
// these fields and stay valid; where a field is present it must be well formed.
import path from 'node:path';

import {
  DateConstructor,
  arrayEvery,
  arrayFind,
  arrayIncludes,
  arrayIsArray,
  arrayJoin,
  arrayMap,
  dateNow,
  dateParse,
  dateToISOString,
  jsonStringify,
  numberIsFinite,
  objectFreeze,
  objectHasOwn,
  objectKeys,
  stringTrim,
} from './real-product-captured-intrinsics.js';
import {
  DEPLOYMENT_FAILURE,
  deploymentFailure,
} from './real-product-deployment-contract.js';
import {compareProductIdentity} from './real-product-identity.js';
import {errorText} from './real-product-remote-shell.js';
import {summarizeResearchSession} from './raw-observation-metrics.js';
import {
  createTransactionTelemetryCollectors,
  validateTransactionTelemetryObservation,
} from './raw-observation-transaction-telemetry.js';

const TIMELINE_ENTRY_LENGTH = 4;
// Matrices of one moment each: right after the containers started (a formation that
// fails keeps it), and before and after the measurement window.
const ROUND_TRIP_SIDES = Object.freeze(['atDeployment', 'before', 'after']);
const ROUND_TRIP_FIELDS = Object.freeze(['transmitted', 'received', 'lossPercent', 'minMs',
  'avgMs', 'maxMs', 'mdevMs']);

// Timeline entry: [catalogIndex, startedMs, endedMs or null (pending), status].
function validateTimeline(checks, timeline, at, catalogSize) {
  const {reject, requireArray, requireCount, requireTiming, requireText, invalidTiming} = checks;
  requireArray(timeline, at).forEach((entry, index) => {
    const where = `${at}[${index}]`;
    const [catalogIndex, started, ended, status] = Array.isArray(entry) &&
      entry.length === TIMELINE_ENTRY_LENGTH ? entry :
      reject(invalidTiming, `${where} is not [index, start, end, status]`);
    if (requireCount(catalogIndex, where) >= catalogSize ||
        requireTiming(started, where) > (ended ?? started)) {
      reject(invalidTiming, `${where} lies outside the catalog or ends early`);
    }
    requireText(status, where);
  });
}

function validateStatementCatalog(checks, catalog, at) {
  checks.requireArray(catalog, at).forEach((sql) => checks.requireText(sql, at));
}

// Custody of retained statement evidence: path, size and its verified digest.
function validateEvidenceCustody(checks, evidence, at) {
  const custody = evidence?.custody;
  if (custody === undefined) return;
  checks.requireText(checks.requireObject(custody, at).path, `${at}.path`);
  checks.requireCount(custody.bytes, `${at}.bytes`);
  if (custody.sha256 !== evidence.sha256) checks.reject(checks.digestMismatch, at);
}

function validateMatrix(checks, matrix, at) {
  const {requireArray, requireIsoTime, requireTiming, requireObject} = checks;
  requireIsoTime(requireObject(matrix, at).startedAt, `${at}.startedAt`);
  requireIsoTime(matrix.endedAt, `${at}.endedAt`);
  requireArray(matrix.entries, `${at}.entries`).forEach((entry, index) => {
    requireObject(entry, `${at}.entries[${index}]`);
    for (const field of ROUND_TRIP_FIELDS) {
      requireTiming(entry[field], `${at}.entries[${index}].${field}`);
    }
  });
}

// observations.network.roundTrip: the matrices measured before and after the
// measurement window.
function validateRoundTrip(checks, roundTrip, at) {
  if (roundTrip === undefined) return;
  checks.requireObject(roundTrip, at);
  for (const side of ROUND_TRIP_SIDES) {
    if (roundTrip[side] !== undefined) validateMatrix(checks, roundTrip[side], `${at}.${side}`);
  }
}

const SUBSTRATE_TEXT_FIELDS = Object.freeze(['kind', 'interNodePath', 'evidenceUse',
  'declaredHostIdentity']);
const VM_HOST_MODE = Object.freeze({
  STANDARD: 'standard',
  PREPARED: 'prepared',
});
const VALID_VM_HOST_MODES = Object.freeze([
  VM_HOST_MODE.STANDARD,
  VM_HOST_MODE.PREPARED,
]);
const STOCK_UBUNTU_IMAGE_PROJECT = 'ubuntu-os-cloud';

function validateSubstrateHostImageModeRules(checks, hostImage, hasName, hasId, at) {
  if (hasName !== hasId) {
    checks.reject(
      checks.invalidTiming,
      `${at}.imageName and ${at}.imageId must both be set or both be null`,
    );
  }
  if (hostImage.hostMode === VM_HOST_MODE.PREPARED) {
    if (!hasName || !hasId) {
      checks.reject(
        checks.invalidTiming,
        `${at} with hostMode=prepared requires non-empty imageName and imageId`,
      );
    }
    if (hostImage.imageProject === STOCK_UBUNTU_IMAGE_PROJECT) {
      checks.reject(
        checks.invalidTiming,
        `${at} with hostMode=prepared refuses stock OS project ${STOCK_UBUNTU_IMAGE_PROJECT}`,
      );
    }
  }
  if (hostImage.hostMode !== VM_HOST_MODE.PREPARED && (hasName || hasId)) {
    checks.reject(
      checks.invalidTiming,
      `${at} imageName/imageId requires hostMode=prepared`,
    );
  }
  if (hostImage.hostMode === VM_HOST_MODE.STANDARD) {
    checks.requireText(hostImage.imageFamily, `${at}.imageFamily`);
  }
}

function validateSubstrateHostImage(checks, hostImage, at) {
  if (hostImage === undefined || hostImage === null) return;
  checks.requireObject(hostImage, at);
  checks.requireText(hostImage.imageProject, `${at}.imageProject`);
  if (hostImage.hostMode !== undefined && hostImage.hostMode !== null) {
    const mode = checks.requireText(hostImage.hostMode, `${at}.hostMode`);
    if (!arrayIncludes(VALID_VM_HOST_MODES, mode)) {
      checks.reject(
        checks.invalidTiming,
        `${at}.hostMode must be one of ${arrayJoin(VALID_VM_HOST_MODES, '|')}`,
      );
    }
  }
  if (hostImage.imageFamily !== undefined && hostImage.imageFamily !== null) {
    checks.requireText(hostImage.imageFamily, `${at}.imageFamily`);
  }
  const hasName = hostImage.imageName !== undefined && hostImage.imageName !== null;
  const hasId = hostImage.imageId !== undefined && hostImage.imageId !== null;
  if (hasName) checks.requireText(hostImage.imageName, `${at}.imageName`);
  if (hasId) checks.requireText(hostImage.imageId, `${at}.imageId`);
  validateSubstrateHostImageModeRules(checks, hostImage, hasName, hasId, at);
}

// The campaign header's substrate descriptor, where one is recorded.
function validateSubstrate(checks, substrate, at) {
  if (substrate === undefined) return;
  checks.requireObject(substrate, at);
  for (const field of SUBSTRATE_TEXT_FIELDS) checks.requireText(substrate[field], `${at}.${field}`);
  checks.requireArray(substrate.hosts, `${at}.hosts`);
  checks.requireArray(substrate.nodeHostMap, `${at}.nodeHostMap`);
  checks.requireCount(substrate.declaredHostCount, `${at}.declaredHostCount`);
  validateSubstrateHostImage(checks, substrate.hostImage, `${at}.hostImage`);
}

const PRODUCT_QUIESCENCE_STATUS = Object.freeze({
  QUIESCENT: 'quiescent',
  ACTIVE: 'active',
  UNAVAILABLE: 'unavailable',
});
const VALID_PRODUCT_QUIESCENCE_STATUSES = Object.freeze([
  PRODUCT_QUIESCENCE_STATUS.QUIESCENT,
  PRODUCT_QUIESCENCE_STATUS.ACTIVE,
  PRODUCT_QUIESCENCE_STATUS.UNAVAILABLE,
]);
const PRODUCT_QUIESCENCE_UNAVAILABLE = Object.freeze({
  status: PRODUCT_QUIESCENCE_STATUS.UNAVAILABLE,
  reason: 'no-product-census-call',
});
const STRATEGY_FAILURE_CODE = Object.freeze({
  APPLICATOR_UNAVAILABLE: 'STRATEGY_APPLICATOR_UNAVAILABLE',
  ACTIVATION_UNCONFIRMED: 'STRATEGY_ACTIVATION_UNCONFIRMED',
  UNSUPPORTED: 'STRATEGY_UNSUPPORTED',
});
const STRATEGY_FAILURE_CODES = Object.freeze([
  STRATEGY_FAILURE_CODE.APPLICATOR_UNAVAILABLE,
  STRATEGY_FAILURE_CODE.ACTIVATION_UNCONFIRMED,
  STRATEGY_FAILURE_CODE.UNSUPPORTED,
]);
const CANONICAL_BASELINE_STRATEGY_IDS = Object.freeze(['baseline', 'default']);
const RESEARCH_SESSION_SUMMARY_FILE = 'research-session-summary.json';
const QUIESCENCE_SQL =
  'SELECT status FROM sql_transactions WHERE status NOT IN (\'COMMITTED\', \'ROLLED_BACK\')';
const NON_AUTHORITATIVE_CENSUS = 'non-authoritative';
const SQL_TRANSACTIONS_SOURCE = 'sql_transactions';
const IDENTITY_UNVERIFIED_CODE = 'identity_unverified';

function validateTrialStrategy(checks, strategy, at) {
  if (strategy === undefined || strategy === null) return;
  checks.requireObject(strategy, at);
  checks.requireText(strategy.strategyId, `${at}.strategyId`);
  checks.requireObject(strategy.parameters, `${at}.parameters`);
  if (strategy.transitionKind !== undefined) {
    checks.requireText(strategy.transitionKind, `${at}.transitionKind`);
  }
  if (strategy.activatedAt !== undefined && strategy.activatedAt !== null) {
    checks.requireIsoTime(strategy.activatedAt, `${at}.activatedAt`);
  }
}

function validateSettleObservation(checks, settle, at) {
  if (settle === undefined || settle === null) return;
  checks.requireObject(settle, at);
  checks.requireIsoTime(settle.settledAt, `${at}.settledAt`);
  const trialIndex = checks.requireCount(settle.trialIndex, `${at}.trialIndex`);
  if (trialIndex < 1) {
    checks.reject(checks.invalidTiming, `${at}.trialIndex must be >= 1`);
  }
  if (typeof settle.previousTrialAccounted !== 'boolean') {
    checks.reject(checks.invalidTiming, `${at}.previousTrialAccounted must be a boolean`);
  }
  if (typeof settle.identityVerified !== 'boolean') {
    checks.reject(checks.invalidTiming, `${at}.identityVerified must be a boolean`);
  }
  const quiescence = checks.requireObject(settle.productQuiescence, `${at}.productQuiescence`);
  const status = checks.requireText(quiescence.status, `${at}.productQuiescence.status`);
  if (!arrayIncludes(VALID_PRODUCT_QUIESCENCE_STATUSES, status)) {
    checks.reject(
      checks.invalidTiming,
      `${at}.productQuiescence.status must be one of ` +
        VALID_PRODUCT_QUIESCENCE_STATUSES.join('|'),
    );
  }
  if (settle.strategy !== undefined && settle.strategy !== null) {
    validateTrialStrategy(checks, settle.strategy, `${at}.strategy`);
  }
}

function validateResearchSessionRunFields(checks, run) {
  validateSettleObservation(checks, run?.settle, 'settle');
  validateSettleObservation(checks, run?.observations?.settle, 'observations.settle');
  validateTrialStrategy(checks, run?.strategy, 'strategy');
  validateTrialStrategy(checks, run?.plan?.strategy, 'plan.strategy');
  validateTransactionTelemetryObservation(
    checks,
    run?.observations?.transactionTelemetry,
    'observations.transactionTelemetry',
  );
}

function strategyFailure(code, message, diagnostic = null) {
  const err = new Error(message);
  err.name = 'StrategyActivationError';
  err.code = code;
  err.diagnostic = diagnostic;
  return err;
}

function isStrategyFailure(error) {
  return Boolean(error && typeof error === 'object' &&
    arrayIncludes(STRATEGY_FAILURE_CODES, error.code));
}

function isPlainRecordObject(value) {
  return Boolean(value && typeof value === 'object' && !arrayIsArray(value));
}

function isValidIsoTimestamp(value) {
  return typeof value === 'string' && stringTrim(value) !== '' &&
    numberIsFinite(dateParse(value));
}

function requireStrategyApplicator({run, trialIndex = 1, deps}) {
  if (!run?.strategy) return;
  if (typeof deps?.applyTrialStrategy !== 'function') {
    throw strategyFailure(
      STRATEGY_FAILURE_CODE.APPLICATOR_UNAVAILABLE,
      `trial ${trialIndex} (${run.runId}) requests strategy ` +
        `${jsonStringify(run.strategy.strategyId)} without deps.applyTrialStrategy`,
      {runId: run.runId, trialIndex, strategy: run.strategy},
    );
  }
}

function resolveUnconfirmedStrategyCode(applied) {
  if (applied?.code === STRATEGY_FAILURE_CODE.UNSUPPORTED || applied?.supported === false) {
    return STRATEGY_FAILURE_CODE.UNSUPPORTED;
  }
  return STRATEGY_FAILURE_CODE.ACTIVATION_UNCONFIRMED;
}

function hasConfirmedStrategyFields(requested, applied) {
  return applied.applied === true &&
    applied.strategyId === requested.strategyId &&
    applied.transitionKind === requested.transitionKind &&
    isPlainRecordObject(applied.parameters) &&
    isValidIsoTimestamp(applied.activatedAt);
}

function confirmAppliedTrialStrategy({requested, applied, runId = null, trialIndex = 1}) {
  if (!isPlainRecordObject(requested) || !isPlainRecordObject(applied) ||
      !hasConfirmedStrategyFields(requested, applied)) {
    const code = resolveUnconfirmedStrategyCode(applied);
    throw strategyFailure(
      code,
      `trial ${trialIndex} (${runId}) strategy ${jsonStringify(requested?.strategyId)} ` +
        'activation was not confirmed by applyTrialStrategy',
      {runId, trialIndex, requested: requested ?? null, applied: applied ?? null},
    );
  }
  return objectFreeze({
    applied: true,
    strategyId: applied.strategyId,
    parameters: objectFreeze({...applied.parameters}),
    transitionKind: applied.transitionKind,
    activatedAt: applied.activatedAt,
  });
}

function activeDeploymentOf(deployment, groupState) {
  if (deployment) return deployment;
  if (!groupState) return null;
  return groupState.activeDeployment ?? groupState.deployment ?? null;
}

async function applyConfiguredTrialStrategy({run, manifest, deployment, groupState,
  trialIndex = 1, deps, signal, deadlineAtMs}) {
  if (!run?.strategy) return null;
  requireStrategyApplicator({run, trialIndex, deps});
  const activeDeployment = activeDeploymentOf(deployment, groupState);
  const applied = await deps.applyTrialStrategy({
    run,
    manifest,
    deployment: activeDeployment,
    groupState,
    strategy: run.strategy,
    trialIndex,
    signal,
    deadlineAtMs,
  });
  return confirmAppliedTrialStrategy({
    requested: run.strategy,
    applied,
    runId: run.runId,
    trialIndex,
  });
}

function resolveRegisteredStrategyHandler(strategies, strategyId, activeDeployment) {
  if (strategies) {
    if (typeof strategies.get === 'function') return strategies.get(strategyId) ?? null;
    if (isPlainRecordObject(strategies) && objectHasOwn(strategies, strategyId)) {
      return strategies[strategyId];
    }
  }
  const opHandler = activeDeployment?.operations?.applyTrialStrategy;
  return typeof opHandler === 'function' ? opHandler : null;
}

function isRoleBoundToEndpoint(role, containerId, host) {
  const roleHost = role.address ?? role.host;
  return role.containerId === containerId && roleHost === host;
}

function verifyLiveDeploymentForStrategy(deployment, strategyId, trialIndex) {
  const endpoint = deployment?.endpoint;
  const containerId = endpoint?.containerId;
  const roles = deployment?.roles;
  const bound = arrayIsArray(roles) && Boolean(containerId) &&
    Boolean(arrayFind(roles, (role) => isRoleBoundToEndpoint(role, containerId, endpoint.host)));
  if (!bound) {
    throw strategyFailure(
      STRATEGY_FAILURE_CODE.ACTIVATION_UNCONFIRMED,
      `cannot confirm strategy ${jsonStringify(strategyId)} on trial ${trialIndex}: ` +
        'deployment endpoint is not bound to a live role container',
      {strategyId, trialIndex, endpoint: endpoint ?? null},
    );
  }
}

function extractRequestedStrategy(context) {
  const requested = context.strategy ?? context.run?.strategy ?? null;
  const rawId = requested?.strategyId;
  const strategyId = typeof rawId === 'string' ? stringTrim(rawId) : '';
  const trialIndex = context.trialIndex ?? 1;
  if (!strategyId) {
    throw strategyFailure(
      STRATEGY_FAILURE_CODE.UNSUPPORTED,
      `trial ${trialIndex} strategy requires a non-empty strategyId`,
      {trialIndex, strategy: requested},
    );
  }
  return {requested, strategyId, trialIndex};
}

async function runCustomStrategyHandler({handler, context, activeDeployment, requested,
  trialIndex, clock}) {
  const out = await handler({...context, deployment: activeDeployment, strategy: requested});
  const activatedAt = out?.activatedAt ?? dateToISOString(new DateConstructor(clock()));
  return confirmAppliedTrialStrategy({
    requested,
    applied: isPlainRecordObject(out) ? {activatedAt, ...out} : out,
    runId: context.run?.runId ?? null,
    trialIndex,
  });
}

function requireSupportedBaselineStrategy(strategyId, requested, trialIndex, run) {
  const isBaseline = arrayIncludes(CANONICAL_BASELINE_STRATEGY_IDS, strategyId);
  const params = isPlainRecordObject(requested.parameters) ? requested.parameters : {};
  if (!isBaseline || objectKeys(params).length > 0) {
    throw strategyFailure(
      STRATEGY_FAILURE_CODE.UNSUPPORTED,
      `unsupported trial strategy ${jsonStringify(strategyId)}`,
      {strategyId, parameters: params, trialIndex, runId: run?.runId ?? null},
    );
  }
  return params;
}

function createTrialStrategyApplicator({
  now = dateNow,
  strategies = null,
  verifyDeployment = null,
} = {}) {
  const clock = typeof now === 'function' ? now : dateNow;
  return async function applyTrialStrategy(context = {}) {
    const {requested, strategyId, trialIndex} = extractRequestedStrategy(context);
    const activeDeployment = activeDeploymentOf(context.deployment, context.groupState);
    const handler = resolveRegisteredStrategyHandler(strategies, strategyId, activeDeployment);
    if (typeof handler === 'function') {
      return runCustomStrategyHandler({
        handler, context, activeDeployment, requested, trialIndex, clock,
      });
    }
    const params = requireSupportedBaselineStrategy(strategyId, requested, trialIndex, context.run);
    if (activeDeployment) verifyLiveDeploymentForStrategy(activeDeployment, strategyId, trialIndex);
    if (typeof verifyDeployment === 'function') {
      await verifyDeployment({...context, deployment: activeDeployment, strategy: requested});
    }
    return objectFreeze({
      applied: true,
      strategyId,
      parameters: objectFreeze({...params}),
      transitionKind: requested.transitionKind,
      activatedAt: dateToISOString(new DateConstructor(clock())),
    });
  };
}

function assertValidQuiescenceObservation(observed, trialIndex, run) {
  if (!isPlainRecordObject(observed) ||
      !arrayIncludes(VALID_PRODUCT_QUIESCENCE_STATUSES, observed.status)) {
    throw deploymentFailure(
      IDENTITY_UNVERIFIED_CODE,
      `invalid productQuiescence status: ${jsonStringify(observed?.status)}`,
      {observed: observed ?? null, trialIndex, runId: run?.runId ?? null},
    );
  }
}

async function observeConfiguredProductQuiescence({run, manifest, deployment, groupState,
  trialIndex = 1, deps, signal, deadlineAtMs}) {
  if (typeof deps?.observeProductQuiescence !== 'function') {
    return PRODUCT_QUIESCENCE_UNAVAILABLE;
  }
  const activeDeployment = activeDeploymentOf(deployment, groupState);
  const observed = await deps.observeProductQuiescence({
    run,
    manifest,
    groupState,
    deployment: activeDeployment,
    trialIndex,
    signal,
    deadlineAtMs,
  });
  assertValidQuiescenceObservation(observed, trialIndex, run);
  return objectFreeze({...observed});
}

const LAGRANGE_QUIESCENCE_TARGETS = Object.freeze([
  'lagrange', 'lagrange-5node-rf3', 'lagrange-7node-rf3',
]);

function isLagrangeDeploymentForQuiescence(deployment) {
  if (deployment?.endpoint?.protocol === 'mysql') return false;
  return !deployment?.targetId || arrayIncludes(LAGRANGE_QUIESCENCE_TARGETS, deployment.targetId);
}

function canQueryDeploymentTransactions(createQueryReader, deployment) {
  return typeof createQueryReader === 'function' &&
    isLagrangeDeploymentForQuiescence(deployment) &&
    Boolean(deployment?.endpoint?.host) &&
    Boolean(deployment?.access?.connection);
}

function buildSqlQuiescenceObservation(rows) {
  const activeTransactions = arrayIsArray(rows) ? rows.length : 0;
  const status = activeTransactions === 0 ?
    PRODUCT_QUIESCENCE_STATUS.QUIESCENT :
    PRODUCT_QUIESCENCE_STATUS.ACTIVE;
  return objectFreeze({
    status,
    activeTransactions,
    authority: NON_AUTHORITATIVE_CENSUS,
    source: SQL_TRANSACTIONS_SOURCE,
  });
}

function handleQuiescenceQueryError(error, signal) {
  if (signal?.aborted || error?.aborted) throw error;
  return objectFreeze({
    status: PRODUCT_QUIESCENCE_STATUS.UNAVAILABLE,
    reason: errorText(error),
    source: SQL_TRANSACTIONS_SOURCE,
  });
}

function createProductQuiescenceObserver({createQueryReader = null} = {}) {
  return async function observeProductQuiescence({deployment, signal, deadlineAtMs} = {}) {
    const customOp = deployment?.operations?.observeProductQuiescence;
    if (typeof customOp === 'function') {
      return customOp({signal, deadlineAtMs});
    }
    if (!canQueryDeploymentTransactions(createQueryReader, deployment)) {
      return PRODUCT_QUIESCENCE_UNAVAILABLE;
    }
    try {
      const query = createQueryReader(deployment);
      return buildSqlQuiescenceObservation(await query(QUIESCENCE_SQL, {signal}));
    } catch (error) {
      return handleQuiescenceQueryError(error, signal);
    }
  };
}

function buildSessionSummaryInput(header, records) {
  const list = arrayIsArray(records) ? records : [];
  return header ? [header, ...list] : list;
}

function canWriteSessionSummaryFile(rootDir, rawObservationsPath, writeFileSync) {
  return Boolean(rootDir && rawObservationsPath && typeof writeFileSync === 'function');
}

function writeResearchSessionSummary(options = {}) {
  const {rootDir, rawObservationsPath, header, records, writeFileSync, mkdirSync} = options;
  const sessionSummary = summarizeResearchSession(buildSessionSummaryInput(header, records));
  if (!canWriteSessionSummaryFile(rootDir, rawObservationsPath, writeFileSync)) {
    return {sessionSummary, sessionSummaryPath: null};
  }
  const rawAbsPath = path.resolve(rootDir, rawObservationsPath);
  const summaryAbsPath = path.join(path.dirname(rawAbsPath), RESEARCH_SESSION_SUMMARY_FILE);
  if (typeof mkdirSync === 'function') {
    mkdirSync(path.dirname(summaryAbsPath), {recursive: true});
  }
  writeFileSync(summaryAbsPath, `${jsonStringify(sessionSummary, null, 2)}\n`);
  return {
    sessionSummary,
    sessionSummaryPath: path.relative(rootDir, summaryAbsPath),
  };
}

const FIRST_TRIAL_INDEX = 1;
const INITIAL_PLACEMENT_EPOCH = 1;
const COMPLETED_RUN_STATE = 'completed';

function isoFromClock(clock) {
  const fn = typeof clock === 'function' ? clock : dateNow;
  return dateToISOString(new DateConstructor(fn()));
}

function isPreviousTrialAccounted(trialIndex, previousRecord) {
  if (trialIndex <= FIRST_TRIAL_INDEX) return true;
  return Boolean(previousRecord && previousRecord.execution?.state === COMPLETED_RUN_STATE);
}

async function defaultSettleBeforeRun({run, manifest, deployment, trialIndex, previousRecord,
  groupState, deps, events, signal, deadlineAtMs}) {
  const previousTrialAccounted = isPreviousTrialAccounted(trialIndex, previousRecord);
  if (typeof deps.checkThermalHeadroom === 'function') {
    await deps.checkThermalHeadroom({run, manifest, deployment, trialIndex, signal, deadlineAtMs});
  }
  const strategy = await applyConfiguredTrialStrategy({
    run, manifest, deployment, groupState, trialIndex, deps, signal, deadlineAtMs,
  });
  const productQuiescence = await observeConfiguredProductQuiescence({
    run, manifest, deployment, groupState, trialIndex, deps, signal, deadlineAtMs,
  });
  const productsBefore = await deps.inspectProducts(deployment);
  const baselineProducts = groupState?.baselineProducts ?? deployment.identity.products;
  const identityEvents = compareProductIdentity(
    baselineProducts,
    productsBefore,
    isoFromClock(deps.now),
  );
  events.push(...identityEvents);
  if (identityEvents.length > 0) {
    throw deploymentFailure(DEPLOYMENT_FAILURE.PRODUCT_CHANGED,
      'product containers changed before trial start',
      {events: identityEvents, trialIndex});
  }
  return {
    settledAt: isoFromClock(deps.now),
    trialIndex,
    previousTrialAccounted,
    identityVerified: true,
    productQuiescence,
    strategy,
  };
}

async function resolveCustomSettleStrategy({src, run, manifest, deployment, groupState,
  trialIndex, deps, signal, deadlineAtMs}) {
  if (!run.strategy) return src.strategy ?? null;
  if (src.strategy !== undefined) {
    return confirmAppliedTrialStrategy({
      requested: run.strategy,
      applied: src.strategy,
      runId: run.runId,
      trialIndex,
    });
  }
  return applyConfiguredTrialStrategy({
    run, manifest, deployment, groupState, trialIndex, deps, signal, deadlineAtMs,
  });
}

async function normalizeCustomSettle(custom, {run, manifest, deployment, groupState,
  trialIndex, previousRecord, deps, signal, deadlineAtMs}) {
  const src = custom || {};
  const strategy = await resolveCustomSettleStrategy({
    src, run, manifest, deployment, groupState, trialIndex, deps, signal, deadlineAtMs,
  });
  const productQuiescence = src.productQuiescence ??
    await observeConfiguredProductQuiescence({
      run, manifest, deployment, groupState, trialIndex, deps, signal, deadlineAtMs,
    });
  return {
    settledAt: src.settledAt || isoFromClock(deps.now),
    trialIndex: src.trialIndex || trialIndex,
    previousTrialAccounted: typeof src.previousTrialAccounted === 'boolean' ?
      src.previousTrialAccounted :
      isPreviousTrialAccounted(trialIndex, previousRecord),
    identityVerified: typeof src.identityVerified === 'boolean' ? src.identityVerified : true,
    productQuiescence,
    strategy,
  };
}

function shouldRunSettleStage(run, groupState, deps) {
  return Boolean(
    groupState?.isSessionGroup ||
    typeof deps.settleBeforeRun === 'function' ||
    typeof deps.observeProductQuiescence === 'function' ||
    run.strategy,
  );
}

async function executeSettleStage({run, manifest, deployment, trialIndex, groupState, deps,
  events, signal, deadlineAtMs}) {
  if (!shouldRunSettleStage(run, groupState, deps)) return null;
  const previousRecord = groupState?.previousRecord ?? null;
  if (typeof deps.settleBeforeRun === 'function') {
    const custom = await deps.settleBeforeRun({
      run,
      manifest,
      deployment,
      groupState,
      trialIndex,
      previousRecord,
      signal,
      deadlineAtMs,
    });
    return normalizeCustomSettle(custom, {
      run, manifest, deployment, groupState, trialIndex, previousRecord, deps, signal,
      deadlineAtMs,
    });
  }
  return defaultSettleBeforeRun({
    run,
    manifest,
    deployment,
    trialIndex,
    previousRecord,
    groupState,
    deps,
    events,
    signal,
    deadlineAtMs,
  });
}

function groupCampaignRuns(runs) {
  const groups = [];
  for (const run of runs) {
    const groupId = run.deploymentGroup ?? null;
    const last = groups[groups.length - 1];
    if (groupId && last && last.deploymentGroup === groupId) {
      last.runs.push(run);
    } else {
      groups.push({deploymentGroup: groupId, runs: [run]});
    }
  }
  return groups;
}

function createDeploymentGroupState(group) {
  return {
    deploymentGroup: group.deploymentGroup,
    isSessionGroup: Boolean(group.deploymentGroup),
    trialCount: group.runs.length,
    deployment: null,
    activeDeployment: null,
    activeRun: null,
    readyAfterMs: null,
    semanticGate: null,
    baselineProducts: null,
    roundTripAtDeployment: null,
    previousRecord: null,
    previousRolesAfter: null,
    previousTelemetryCursor: null,
    placementEpoch: INITIAL_PLACEMENT_EPOCH,
    stopped: null,
  };
}

function attachCleanupOutcomeToError(caughtError, recordedClosure, teardownError, rawClosure) {
  if (!caughtError || typeof caughtError !== 'object') return;
  caughtError.cleanupClosure = recordedClosure;
  if (teardownError) {
    caughtError.cleanupError = teardownError;
    return;
  }
  const hasUnclosed = (rawClosure?.unclosed?.length ?? 0) > 0;
  if (rawClosure?.complete === false || hasUnclosed) {
    caughtError.cleanupError = new Error(
      rawClosure?.error || 'retained deployment teardown incomplete',
    );
  }
}

function setGroupActiveDeployment(groupState, deployment, run) {
  if (!groupState) return;
  if (deployment === null || groupState.deployment !== deployment) {
    groupState.previousTelemetryCursor = null;
  }
  groupState.deployment = deployment;
  groupState.activeDeployment = deployment;
  if (run !== undefined) groupState.activeRun = run;
}

function clearGroupActiveDeployment(groupState) {
  if (!groupState) return;
  groupState.deployment = null;
  groupState.activeDeployment = null;
  groupState.previousTelemetryCursor = null;
  groupState.activeRun = null;
}

async function runTeardownForCleanup(deps, targetRun, activeDeployment) {
  const teardownFn = deps.teardownRun ?? deps.teardown;
  if (typeof teardownFn !== 'function') {
    return {
      rawClosure: {complete: false, removed: [], unclosed: [], error: 'teardownRun not configured'},
      teardownError: null,
    };
  }
  try {
    return {rawClosure: await teardownFn(targetRun, activeDeployment), teardownError: null};
  } catch (error) {
    return {
      rawClosure: {complete: false, removed: [], unclosed: [], error: errorText(error)},
      teardownError: error,
    };
  }
}

async function cleanupRetainedGroupDeployment({groupState, run, deps, closureOf,
  caughtError = null}) {
  const activeDeployment = activeDeploymentOf(null, groupState);
  if (!activeDeployment) return null;
  const targetRun = run ?? groupState.activeRun;
  clearGroupActiveDeployment(groupState);
  const {rawClosure, teardownError} =
    await runTeardownForCleanup(deps, targetRun, activeDeployment);
  const recordedClosure = typeof closureOf === 'function' ? closureOf(rawClosure) : rawClosure;
  attachCleanupOutcomeToError(caughtError, recordedClosure, teardownError, rawClosure);
  return recordedClosure;
}

// The gate event's method text: what the adapter that did the reset reported.
const RESET_METHOD_NOT_REPORTED = 'not-reported';
const RESET_METHOD_FIELD = 'datasetPreparationMethod';

function datasetResetEventMethod(reporters) {
  for (const reporter of reporters) {
    const method = reporter?.[RESET_METHOD_FIELD];
    if (typeof method === 'string' && method !== '') return `adapter ${method}`;
  }
  return `adapter ${RESET_METHOD_NOT_REPORTED}`;
}

// --- the substrate ladder (owner, 2026-11-28) ---------------------------------

const SUBSTRATE_KIND = Object.freeze({
  SINGLE_HOST: 'lab-single-host',
  MULTI_HOST: 'lab-multi-host',
  GCP: 'gcp-same-zone',
});
const INTER_NODE_PATH = Object.freeze({LAN: 'lan', BRIDGE: 'docker-bridge',
  VPC: 'vpc-same-zone'});
const EVIDENCE_USE = Object.freeze({FIRST_LOOK: 'first-look', WORKING: 'working-evidence',
  FINAL: 'final-verification'});
const NODE_COUNT = 3;
// How a node's host identity was declared: the observed machine name (every rung but
// the first look), or a synthetic id of the first look (owner, 2026-11-28: a truthfully
// declared one-host cluster never becomes ready, and one host is only ever a research
// artifact).
const DECLARED_HOST_IDENTITY = Object.freeze({OBSERVED: 'observed', SYNTHETIC: 'synthetic'});
const REFUSED_SUBSTRATE = 'refused_substrate_descriptor';

// What each rung is: its inter-node path, the use of its evidence and how many
// distinct hosts carry the three nodes.
const RUNG = Object.freeze({
  [SUBSTRATE_KIND.SINGLE_HOST]: Object.freeze({interNodePath: INTER_NODE_PATH.BRIDGE,
    evidenceUse: EVIDENCE_USE.FIRST_LOOK, hosts: 1}),
  [SUBSTRATE_KIND.MULTI_HOST]: Object.freeze({interNodePath: INTER_NODE_PATH.LAN,
    evidenceUse: EVIDENCE_USE.WORKING, hosts: NODE_COUNT}),
  [SUBSTRATE_KIND.GCP]: Object.freeze({interNodePath: INTER_NODE_PATH.VPC,
    evidenceUse: EVIDENCE_USE.FINAL, hosts: NODE_COUNT}),
});

// The statement a research report makes about what its rung's evidence may be used for.
const EVIDENCE_USE_NOTE = Object.freeze({
  [EVIDENCE_USE.FIRST_LOOK]: 'first look: three nodes on one host declaring synthetic host ' +
    'identities, no network between them; not speed or efficiency evidence',
  [EVIDENCE_USE.WORKING]: 'working evidence: three separate hosts with the network as it is',
  [EVIDENCE_USE.FINAL]: 'final verification: same-zone cloud hosts',
});

function refuseSubstrate(message, details) {
  throw deploymentFailure(REFUSED_SUBSTRATE, message, details);
}

/**
 * The substrate descriptor of a research campaign, or a typed refusal: the kind
 * names its rung, the inter-node path is the rung's own, the node-to-host map
 * has one node per distinct host (three hosts) or all three nodes on the one
 * host of the first look, and the load generator is a fourth machine except on
 * the first look, where it is that same host.
 * @param {Object} input {kind, interNodePath, hosts, loadGeneratorHostId, nodeHostMap,
 *   declaredHostCount, storage}
 * @return {Object} the frozen descriptor
 */
function verifySubstrateHostIdentity(input, nodes, identity) {
  const synthetic = identity === DECLARED_HOST_IDENTITY.SYNTHETIC;
  const declared = new Set(arrayMap(nodes, (node) => node.declaredHostId));
  const honest = arrayEvery(nodes, (node) => node.declaredHostIdentity === identity &&
    typeof node.machineHostName === 'string' &&
    (node.declaredHostId === node.machineHostName) === !synthetic);
  if (!honest || (synthetic && declared.size !== nodes.length)) {
    refuseSubstrate(`${input.kind} declares ${identity} host identities: ` +
      (synthetic ? 'one distinct synthetic id per node, marked synthetic, never the machine ' +
        'name' : 'each node declares its observed machine name, marked observed'),
    {kind: input.kind});
  }
}

function validateSubstrateNodeCounts(input, rung, nodes, nodeHosts) {
  const singleHost = input.kind === SUBSTRATE_KIND.SINGLE_HOST;
  const valid = singleHost ?
    (nodes.length === NODE_COUNT && nodeHosts.size === rung.hosts &&
      input.declaredHostCount === NODE_COUNT) :
    (nodes.length >= NODE_COUNT && nodeHosts.size === nodes.length &&
      input.declaredHostCount === nodes.length);
  if (valid) return;
  const expectedNodes = singleHost ? NODE_COUNT : Math.max(NODE_COUNT, nodes.length);
  const expectedHosts = singleHost ? rung.hosts : expectedNodes;
  refuseSubstrate(`${input.kind} places ${expectedNodes} nodes on ${expectedHosts} distinct ` +
    `host(s) and declares ${expectedNodes}; the map names ${nodeHosts.size}`, {kind: input.kind});
}

function nonEmptyOptionalText(value, fieldName, kind) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || stringTrim(value) === '') {
    refuseSubstrate(`substrate hostImage.${fieldName} must be a non-empty string or null`, {kind});
  }
  return stringTrim(value);
}

function validateNormalizedHostImage(normalized, kind) {
  const hasName = normalized.imageName !== null;
  const hasId = normalized.imageId !== null;
  if (hasName !== hasId) {
    refuseSubstrate('substrate hostImage imageName and imageId must both be set or both null',
      {kind});
  }
  if (normalized.hostMode === VM_HOST_MODE.PREPARED &&
      (!hasName || !hasId || normalized.imageProject === STOCK_UBUNTU_IMAGE_PROJECT)) {
    refuseSubstrate(
      'substrate hostImage with hostMode=prepared requires imageName, imageId and a ' +
        `non-${STOCK_UBUNTU_IMAGE_PROJECT} imageProject`,
      {kind},
    );
  }
  if (normalized.hostMode !== VM_HOST_MODE.PREPARED && (hasName || hasId)) {
    refuseSubstrate(
      'substrate hostImage imageName/imageId requires hostMode=prepared',
      {kind},
    );
  }
  if (normalized.hostMode === VM_HOST_MODE.STANDARD && !normalized.imageFamily) {
    refuseSubstrate(
      'substrate hostImage with hostMode=standard requires imageFamily',
      {kind},
    );
  }
}

function normalizeSubstrateHostImage(kind, hostImage) {
  if (hostImage === undefined || hostImage === null) return null;
  if (kind !== SUBSTRATE_KIND.GCP) {
    refuseSubstrate(`substrate hostImage is only valid for ${SUBSTRATE_KIND.GCP}`, {kind});
  }
  if (!isPlainRecordObject(hostImage)) {
    refuseSubstrate('substrate hostImage must be an object', {kind});
  }
  const imageProject = nonEmptyOptionalText(hostImage.imageProject, 'imageProject', kind);
  if (!imageProject) {
    refuseSubstrate('substrate hostImage.imageProject must be a non-empty string', {kind});
  }
  const hostMode = nonEmptyOptionalText(hostImage.hostMode, 'hostMode', kind);
  if (hostMode !== null && !arrayIncludes(VALID_VM_HOST_MODES, hostMode)) {
    refuseSubstrate(
      `substrate hostImage.hostMode must be one of ${arrayJoin(VALID_VM_HOST_MODES, '|')}`,
      {kind},
    );
  }
  const normalized = {
    hostMode,
    imageProject,
    imageFamily: nonEmptyOptionalText(hostImage.imageFamily, 'imageFamily', kind),
    imageName: nonEmptyOptionalText(hostImage.imageName, 'imageName', kind),
    imageId: nonEmptyOptionalText(hostImage.imageId, 'imageId', kind),
  };
  validateNormalizedHostImage(normalized, kind);
  return objectFreeze(normalized);
}

function buildSubstrateDescriptor(input) {
  const rung = RUNG[input?.kind];
  if (!rung) refuseSubstrate(`unknown substrate kind ${JSON.stringify(input?.kind)}`, {input});
  if (input.interNodePath !== rung.interNodePath) {
    refuseSubstrate(`${input.kind} has inter-node path ${rung.interNodePath}, not ` +
      `${JSON.stringify(input.interNodePath)}`, {kind: input.kind});
  }
  const nodes = input.nodeHostMap;
  const nodeHosts = new Set(arrayMap(nodes, (node) => node.hostId));
  validateSubstrateNodeCounts(input, rung, nodes, nodeHosts);
  const identity = input.kind === SUBSTRATE_KIND.SINGLE_HOST ?
    DECLARED_HOST_IDENTITY.SYNTHETIC : DECLARED_HOST_IDENTITY.OBSERVED;
  verifySubstrateHostIdentity(input, nodes, identity);
  const loadGeneratorOnProductHost = nodeHosts.has(input.loadGeneratorHostId);
  if (loadGeneratorOnProductHost !== (input.kind === SUBSTRATE_KIND.SINGLE_HOST)) {
    refuseSubstrate(`${input.kind}: the load generator ` +
      `${loadGeneratorOnProductHost ? 'is' : 'is not'} a product host`, {kind: input.kind});
  }
  const hostImage = normalizeSubstrateHostImage(input.kind, input.hostImage);
  return objectFreeze({kind: input.kind, evidenceUse: rung.evidenceUse,
    declaredHostIdentity: identity,
    interNodePath: rung.interNodePath, hosts: input.hosts,
    loadGenerator: objectFreeze({hostId: input.loadGeneratorHostId}),
    nodeHostMap: input.nodeHostMap, declaredHostCount: input.declaredHostCount,
    storage: input.storage, note: EVIDENCE_USE_NOTE[rung.evidenceUse],
    ...(hostImage ? {hostImage} : {})});
}

/**
 * Whether a run's substrate puts its load generator on the product's host (the first look only).
 * @param {Object} run a run record
 * @return {boolean}
 */
function loadGeneratorSharesProductHost(run) {
  return run?.substrate?.kind === SUBSTRATE_KIND.SINGLE_HOST;
}

export {
  DECLARED_HOST_IDENTITY,
  EVIDENCE_USE,
  EVIDENCE_USE_NOTE,
  INTER_NODE_PATH,
  NODE_COUNT,
  PRODUCT_QUIESCENCE_STATUS,
  STOCK_UBUNTU_IMAGE_PROJECT,
  STRATEGY_FAILURE_CODE,
  SUBSTRATE_KIND,
  VM_HOST_MODE,
  buildSubstrateDescriptor,
  cleanupRetainedGroupDeployment,
  createDeploymentGroupState,
  createProductQuiescenceObserver,
  createTransactionTelemetryCollectors,
  createTrialStrategyApplicator,
  datasetResetEventMethod,
  executeSettleStage,
  groupCampaignRuns,
  isStrategyFailure,
  loadGeneratorSharesProductHost,
  requireStrategyApplicator,
  setGroupActiveDeployment,
  validateEvidenceCustody,
  validateResearchSessionRunFields,
  validateRoundTrip,
  validateStatementCatalog,
  validateSubstrate,
  validateTimeline,
  writeResearchSessionSummary,
};
