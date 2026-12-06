/**
 * Campaign- and session-level fail-fast dependency owner for comparative
 * benchmarks.
 *
 * When a fresh deployment for a bound `{target, product, topology, formation}`
 * dependency identity fails during deployment readiness with a genuine product
 * formation failure (`readiness_exhausted`, neither observer infrastructure nor
 * watchdog/signal interruption), subsequent dependent runs — both later in the
 * same campaign and in later campaigns sharing `--formation-fail-fast-state` —
 * are not executed and receive an explicit `not-executed` disposition citing
 * the triggering campaign, run, failure code, and bound dependency identity.
 */
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  MapConstructor,
  arrayFilter,
  arrayFind,
  arrayIsArray,
  arrayMap,
  arraySome,
  jsonParse,
  jsonStringify,
  mapGet,
  mapSet,
  numberIsFinite,
  objectFreeze,
  objectHasOwn,
  objectKeys,
  stringTrim,
} from './real-product-captured-intrinsics.js';
import {DEPLOYMENT_FAILURE} from './real-product-deployment-contract.js';

const RUN_STATE = objectFreeze({
  COMPLETED: 'completed',
  FAILED: 'failed',
  INTERRUPTED: 'interrupted',
  BLOCKED: 'blocked',
  PRODUCT_FAILURE: 'product-failure',
  NOT_EXECUTED: 'not-executed',
});

const COMMON_FORMATION_FAILURE_SKIP_CODE = 'not_executed_after_common_formation_failure';
const DEPENDENCY_FORMATION_FAILED_EVENT = 'dependency-formation-failed';
const FORMATION_FAIL_FAST_STATE_SCHEMA = 'lagrange-formation-fail-fast-state/v1';
const READINESS_SETUP_FAILURE_CLASS = 'product_error';
const INFRASTRUCTURE_SETUP_FAILURE_CLASS = 'infrastructure_error';
const INTERRUPTED_SETUP_FAILURE_CLASS = 'interrupted';
const LAGRANGE_SYSTEM_ID = 'lagrange';
const LAGRANGE_TARGET_IDS = objectFreeze(new Set([
  'lagrange',
  'lagrange-5node-rf3',
  'lagrange-7node-rf3',
]));

function isNonEmptyString(value) {
  return typeof value === 'string' && stringTrim(value) !== '';
}

function normalizeOptionalText(value) {
  return isNonEmptyString(value) ? stringTrim(value) : null;
}

function normalizeOptionalNumber(value) {
  const num = Number(value);
  return numberIsFinite(num) && num > 0 ? num : null;
}

function isInterruptedFailure(error, signal) {
  return Boolean(
    error?.code === DEPLOYMENT_FAILURE.WATCHDOG_STOPPED ||
    error?.aborted === true ||
    error?.diagnostic?.aborted === true ||
    signal?.aborted === true,
  );
}

function isDeadlineExpiredReadinessExhaustion(error) {
  return error?.code === DEPLOYMENT_FAILURE.READINESS_EXHAUSTED &&
    (error?.deadlineExpired === true || error?.diagnostic?.deadlineExpired === true);
}

function isObserverInfrastructureFailure(error) {
  if (isDeadlineExpiredReadinessExhaustion(error)) return false;
  return Boolean(
    error?.observerInfrastructure === true ||
    error?.diagnostic?.observerInfrastructure === true,
  );
}

function isTimedOutFailure(error) {
  return Boolean(error?.timedOut === true || error?.diagnostic?.timedOut === true);
}

function isTransportFailure(error) {
  return Boolean(error?.transportError === true || error?.diagnostic?.transportError === true);
}

function classifySetupFailureClass({interrupted, observerInfrastructure, isReadiness}) {
  if (interrupted) return INTERRUPTED_SETUP_FAILURE_CLASS;
  if (observerInfrastructure) return INFRASTRUCTURE_SETUP_FAILURE_CLASS;
  if (isReadiness) return READINESS_SETUP_FAILURE_CLASS;
  return null;
}

function isNotExecutedRun(run) {
  return run?.execution?.state === RUN_STATE.NOT_EXECUTED;
}

function partitionNotExecutedEntries(entries) {
  const executed = arrayFilter(entries, (entry) => !isNotExecutedRun(entry?.run));
  const notExecuted = arrayFilter(entries, (entry) => isNotExecutedRun(entry?.run));
  return {
    executed,
    notExecuted,
    notExecutedRunIds: arrayMap(notExecuted, (entry) => entry.run.runId),
  };
}

function admitPartitionedNotExecutedRuns({
  claim,
  executed,
  notExecuted,
  evidence,
  defectIds,
  setReasons,
  checkEntry,
  isNonBlockingReason,
  buildCell,
  admittedCell,
  statuses,
  semanticGateFailedReason,
}) {
  const notExecReasons = [...setReasons];
  for (const entry of notExecuted) notExecReasons.push(...checkEntry(entry));
  if (executed.length === 0) {
    return buildCell(claim, statuses.NOT_MEASURED, {
      reasons: notExecReasons,
      defectIds,
      evidence,
    });
  }
  const execReasons = [];
  for (const entry of executed) execReasons.push(...checkEntry(entry));
  const allReasons = [...notExecReasons, ...execReasons];
  if (arraySome([...setReasons, ...execReasons], (r) => !isNonBlockingReason(r))) {
    return buildCell(claim, statuses.INVALID_MEASUREMENT, {
      reasons: allReasons,
      defectIds,
      evidence,
    });
  }
  const notes = arrayFilter([...new Set(allReasons)].sort(), (r) => r !== semanticGateFailedReason);
  const cell = admittedCell(claim, executed, evidence, defectIds, notes);
  return cell.status === statuses.PRODUCT_FAILURE ? cell :
    buildCell(claim, statuses.INVALID_MEASUREMENT, {
      reasons: allReasons,
      defectIds,
      evidence,
    });
}

function resolveDataHostsFromHeaderOrContext(header, dependencyContext) {
  if (arrayIsArray(dependencyContext?.dataHosts) && dependencyContext.dataHosts.length > 0) {
    return arrayMap(dependencyContext.dataHosts, (host) => String(host));
  }
  if (arrayIsArray(header?.physicalHosts)) {
    const dataHosts = arrayFilter(header.physicalHosts, (host) => host?.role === 'data');
    if (dataHosts.length > 0) {
      return arrayMap(dataHosts, (host) =>
        normalizeOptionalText(host?.ip) ?? normalizeOptionalText(host?.name) ?? '');
    }
  }
  return [];
}

function firstText(...values) {
  for (const value of values) {
    const normalized = normalizeOptionalText(value);
    if (normalized !== null) return normalized;
  }
  return null;
}

function resolveProductPin(header, targetId) {
  const pins = arrayIsArray(header?.productPins) ? header.productPins : [];
  return arrayFind(pins, (entry) => entry?.targetId === targetId) ?? null;
}

function resolveLagrangeProductIdentity(pin, pinImage, ctx, planProduct) {
  return objectFreeze({
    image: firstText(pinImage, ctx.lagrangeImage),
    contentIdentity: firstText(pin.contentIdentity, ctx.lagrangeImageContent),
    reportedVersion: firstText(pin.reportedVersion, ctx.lagrangeVersion),
    productCommit: firstText(ctx.productCommit, planProduct.declaredCommit),
    revision: normalizeOptionalText(ctx.lagrangeRevision),
    sourceFingerprint: firstText(ctx.lagrangeSrcFingerprint, planProduct.sourceFingerprintExpected),
  });
}

function resolveProductIdentityForTarget(targetId, system, manifest, header, dependencyContext) {
  const pin = resolveProductPin(header, targetId) || {};
  const pinImage = arrayIsArray(pin.images) ? pin.images[0] : null;
  if (system === LAGRANGE_SYSTEM_ID || LAGRANGE_TARGET_IDS.has(targetId)) {
    return resolveLagrangeProductIdentity(
      pin, pinImage, dependencyContext || {}, manifest?.plan?.product || {},
    );
  }
  return objectFreeze({
    image: normalizeOptionalText(pinImage),
    contentIdentity: normalizeOptionalText(pin.contentIdentity),
    reportedVersion: normalizeOptionalText(pin.reportedVersion),
    productCommit: null,
    revision: null,
    sourceFingerprint: null,
  });
}

function buildFormationDependencyContext({opts, manifest, dataHosts, pinned}) {
  const safeOpts = opts || {};
  const safePinned = pinned || {};
  const plan = manifest?.plan || {};
  const hosts = arrayIsArray(dataHosts) ? arrayMap(dataHosts, (host) => String(host)) : [];
  return objectFreeze({
    executionTarget: normalizeOptionalText(safeOpts.executionTarget),
    substrate: normalizeOptionalText(safeOpts.substrate),
    dataHosts: hosts,
    formationWaitSeconds: normalizeOptionalNumber(plan.formationWaitSeconds),
    storageRoot: normalizeOptionalText(safeOpts.storageRoot),
    lagrangeImage: normalizeOptionalText(safeOpts.lagrangeImage),
    lagrangeImageContent: firstText(safePinned.contentIdentity, safeOpts.lagrangeImageContent),
    lagrangeVersion: normalizeOptionalText(safeOpts.lagrangeVersion),
    lagrangeRevision: normalizeOptionalText(safeOpts.lagrangeRevision),
    lagrangeSrcFingerprint: normalizeOptionalText(safeOpts.lagrangeSrcFingerprint),
    productCommit: firstText(safeOpts.productCommit, plan.product?.declaredCommit),
  });
}

function buildTopologyDependencyIdentity(header, dependencyContext) {
  const ctx = dependencyContext || {};
  const dataHosts = resolveDataHostsFromHeaderOrContext(header, dependencyContext);
  return objectFreeze({
    executionTarget: firstText(ctx.executionTarget, header?.executionTarget),
    substrate: firstText(ctx.substrate, header?.substrate?.kind),
    dataHosts: objectFreeze(dataHosts),
    dataHostCount: dataHosts.length,
  });
}

function buildFormationConfigDependencyIdentity(manifest, dependencyContext) {
  const ctx = dependencyContext || {};
  const wait = normalizeOptionalNumber(ctx.formationWaitSeconds) ??
    normalizeOptionalNumber(manifest?.plan?.formationWaitSeconds);
  return objectFreeze({
    formationWaitSeconds: wait,
    storageRoot: normalizeOptionalText(ctx.storageRoot),
  });
}

function buildCommonFormationDependencyIdentity({
  run,
  manifest = null,
  header = null,
  dependencyContext = null,
}) {
  if (!run || typeof run !== 'object' || !isNonEmptyString(run.targetId)) return null;
  const targetId = stringTrim(run.targetId);
  const system = normalizeOptionalText(run.system);
  return objectFreeze({
    targetId,
    system,
    product: resolveProductIdentityForTarget(
      targetId, system, manifest, header, dependencyContext,
    ),
    topology: buildTopologyDependencyIdentity(header, dependencyContext),
    formation: buildFormationConfigDependencyIdentity(manifest, dependencyContext),
  });
}

function dependencyKeyFromIdentity(identity) {
  if (!identity) return null;
  const digest = createHash('sha256').update(jsonStringify(identity)).digest('hex');
  return `sha256:${digest}`;
}

function commonFormationDependencyKeyOf(run, context = {}) {
  const identity = buildCommonFormationDependencyIdentity({
    run,
    manifest: context.manifest ?? null,
    header: context.header ?? null,
    dependencyContext: context.dependencyContext ?? null,
  });
  return dependencyKeyFromIdentity(identity);
}

function validateStoredCauseEntry(key, entry, filePath) {
  if (!entry || typeof entry !== 'object' || arrayIsArray(entry)) {
    throw new Error(`Invalid formation fail-fast state entry for ${key} in ${filePath}`);
  }
  if (!isNonEmptyString(entry.targetId) || !isNonEmptyString(entry.runId) ||
      !isNonEmptyString(entry.failureCode)) {
    throw new Error(
      `Incomplete formation fail-fast state entry for ${key} in ${filePath}: ` +
      'targetId, runId, and failureCode are required',
    );
  }
  return objectFreeze({
    dependencyKey: key,
    dependencyIdentity: entry.dependencyIdentity ?? null,
    campaignId: normalizeOptionalText(entry.campaignId),
    targetId: stringTrim(entry.targetId),
    runId: stringTrim(entry.runId),
    failureCode: stringTrim(entry.failureCode),
    message: typeof entry.message === 'string' ? entry.message : String(entry.failureCode),
    observedAt: normalizeOptionalText(entry.observedAt),
    observedProducts: arrayIsArray(entry.observedProducts) ? entry.observedProducts : null,
  });
}

function loadSessionFailFastFailures(filePath) {
  const failuresByKey = new MapConstructor();
  if (!isNonEmptyString(filePath) || !fs.existsSync(filePath)) return failuresByKey;
  let parsed;
  try {
    parsed = jsonParse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new Error(`Invalid formation fail-fast state JSON at ${filePath}: ${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' ||
      parsed.schema !== FORMATION_FAIL_FAST_STATE_SCHEMA ||
      !parsed.failuresByDependencyKey ||
      typeof parsed.failuresByDependencyKey !== 'object' ||
      arrayIsArray(parsed.failuresByDependencyKey)) {
    throw new Error(
      `Unsupported formation fail-fast state schema at ${filePath}: ` +
      `expected ${FORMATION_FAIL_FAST_STATE_SCHEMA}`,
    );
  }
  for (const key of objectKeys(parsed.failuresByDependencyKey)) {
    if (!objectHasOwn(parsed.failuresByDependencyKey, key)) continue;
    mapSet(
      failuresByKey,
      key,
      validateStoredCauseEntry(key, parsed.failuresByDependencyKey[key], filePath),
    );
  }
  return failuresByKey;
}

function persistSessionFailFastFailures(filePath, failuresByKey) {
  if (!isNonEmptyString(filePath)) return;
  const serialized = {};
  for (const [key, cause] of failuresByKey.entries()) {
    serialized[key] = {
      dependencyKey: cause.dependencyKey,
      dependencyIdentity: cause.dependencyIdentity ?? null,
      campaignId: cause.campaignId ?? null,
      targetId: cause.targetId,
      runId: cause.runId,
      failureCode: cause.failureCode,
      message: cause.message,
      observedAt: cause.observedAt ?? null,
      observedProducts: cause.observedProducts ?? null,
    };
  }
  const payload = `${jsonStringify({
    schema: FORMATION_FAIL_FAST_STATE_SCHEMA,
    failuresByDependencyKey: serialized,
  }, null, 2)}\n`;
  fs.mkdirSync(path.dirname(filePath), {recursive: true});
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, payload, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function isReadinessExhaustedCode(error, failure) {
  if (error?.code !== DEPLOYMENT_FAILURE.READINESS_EXHAUSTED) return false;
  return !failure || failure.code === DEPLOYMENT_FAILURE.READINESS_EXHAUSTED;
}

function isNonProductFormationCause(error, failure, signal) {
  if (isInterruptedFailure(error, signal) || failure?.aborted === true) return true;
  return isObserverInfrastructureFailure(error) || failure?.observerInfrastructure === true;
}

function isGenuineFormationReadinessFailure({
  run,
  error,
  failure,
  signal = null,
  formationDeployFailed = false,
}) {
  if (!formationDeployFailed || run?.freshDeployment === false) return false;
  if (!isReadinessExhaustedCode(error, failure)) return false;
  return !isNonProductFormationCause(error, failure, signal);
}

function extractObservedProductsFromError(error) {
  const candidates = [
    error?.deployment?.identity?.products,
    error?.attempt?.deployment?.identity?.products,
  ];
  for (const list of candidates) {
    if (arrayIsArray(list)) return list;
  }
  return null;
}

function buildFormationFailureCause({key, identity, campaignId, run, error, failure, observedAt}) {
  const failureCode = firstText(failure?.code, error?.code);
  const message = firstText(failure?.message, error?.message) ?? String(error);
  return objectFreeze({
    dependencyKey: key,
    dependencyIdentity: identity,
    campaignId,
    targetId: run.targetId,
    runId: run.runId,
    failureCode,
    message,
    observedAt: normalizeOptionalText(observedAt),
    observedProducts: extractObservedProductsFromError(error),
  });
}

function createCampaignFormationFailFastTracker({
  manifest = null,
  header = null,
  dependencyContext = null,
  sessionStatePath = null,
} = {}) {
  const failuresByKey = loadSessionFailFastFailures(sessionStatePath);
  const campaignId = normalizeOptionalText(manifest?.campaignId);
  return {
    getFailureForRun(run) {
      const identity = buildCommonFormationDependencyIdentity({
        run, manifest, header, dependencyContext,
      });
      const key = dependencyKeyFromIdentity(identity);
      return key === null ? null : (mapGet(failuresByKey, key) ?? null);
    },
    recordIfCommonFormationFailure(params) {
      if (!isGenuineFormationReadinessFailure(params)) return null;
      const identity = buildCommonFormationDependencyIdentity({
        run: params.run, manifest, header, dependencyContext,
      });
      const key = dependencyKeyFromIdentity(identity);
      if (key === null) return null;
      const existing = mapGet(failuresByKey, key);
      if (existing) return existing;
      const cause = buildFormationFailureCause({key, identity, campaignId, ...params});
      mapSet(failuresByKey, key, cause);
      persistSessionFailFastFailures(sessionStatePath, failuresByKey);
      return cause;
    },
  };
}

function buildNotExecutedAfterFormationFailure({run, cause, startedAt}) {
  const sourceCampaign = cause.campaignId ? `campaign ${cause.campaignId} ` : '';
  const message = `run ${run.runId} was not executed because common formation for target ` +
    `${cause.targetId} failed in ${sourceCampaign}${cause.runId} (${cause.failureCode})`;
  return {
    state: RUN_STATE.NOT_EXECUTED,
    failure: {
      code: COMMON_FORMATION_FAILURE_SKIP_CODE,
      reason: cause.failureCode,
      dependencyCampaignId: cause.campaignId ?? null,
      dependencyRunId: cause.runId,
      dependencyTargetId: cause.targetId,
      dependencyKey: cause.dependencyKey,
      dependencyIdentity: cause.dependencyIdentity ?? null,
      message,
      diagnostic: {
        triggeredByCampaignId: cause.campaignId ?? null,
        triggeredByRunId: cause.runId,
        triggeredByFailureCode: cause.failureCode,
        targetId: cause.targetId,
        dependencyKey: cause.dependencyKey,
        dependencyIdentity: cause.dependencyIdentity ?? null,
      },
    },
    events: [{
      kind: DEPENDENCY_FORMATION_FAILED_EVENT,
      triggeredByCampaignId: cause.campaignId ?? null,
      triggeredByRunId: cause.runId,
      failureCode: cause.failureCode,
      dependencyKey: cause.dependencyKey,
      observedAt: startedAt,
    }],
  };
}

export {
  COMMON_FORMATION_FAILURE_SKIP_CODE,
  DEPENDENCY_FORMATION_FAILED_EVENT,
  FORMATION_FAIL_FAST_STATE_SCHEMA,
  INFRASTRUCTURE_SETUP_FAILURE_CLASS,
  INTERRUPTED_SETUP_FAILURE_CLASS,
  READINESS_SETUP_FAILURE_CLASS,
  RUN_STATE,
  admitPartitionedNotExecutedRuns,
  buildFormationDependencyContext,
  buildNotExecutedAfterFormationFailure,
  classifySetupFailureClass,
  commonFormationDependencyKeyOf,
  createCampaignFormationFailFastTracker,
  isInterruptedFailure,
  isNotExecutedRun,
  isObserverInfrastructureFailure,
  isTimedOutFailure,
  isTransportFailure,
  partitionNotExecutedEntries,
};
