/**
 * Scenario B (`tidb-distributed-risk-decision`) HTTP & Call Binding ingress
 * verification owner.
 */

import {
  CALL_INGRESS_SPECS,
  SCENARIO_B_DEPLOY_ERROR_CODE,
  SCENARIO_B_SERVICE_DEPLOY_PHASE,
  createDeploymentError,
  deployLagrangeScenarioBServices,
  executeWithProvisioningRetry,
  isNonEmptyString,
  resolveRowsExtractor,
  sleepDelayMs,
  validateDeployedBindingsManifest,
} from './scenario-b-service-deployment.js';
import {
  awaitScenarioBBindingPlacement,
} from './scenario-b-service-placement.js';

const DEFAULT_PROFILE_ID = 'b0-smoke';
const V1_SHALLOW_WORKLOAD_VERSION = 'scenario-b-shallow-v1';
const V2_DYNAMIC_WORKLOAD_VERSION = 'scenario-b-dynamic-investigation-v2';
const VALID_DECISION_OUTCOMES = new Set(['APPROVE', 'REVIEW', 'BLOCK']);
const HEX_64_PATTERN = /^[0-9a-f]{64}$/u;
const HTTP_STATUS_OK = 200;
const MAX_DECISION_BYTES = 1024;
const PROBE_AMOUNT_CENTS = 1500;
const CALL_BINDING_SCHEMA_VERSION = 2;
const DEFAULT_HEALTH_MAX_ATTEMPTS = 120;
const DEFAULT_HEALTH_POLL_DELAY_MS = 500;
const DEFAULT_INGRESS_MAX_ATTEMPTS = 60;
const DEFAULT_INGRESS_POLL_DELAY_MS = 500;
const DEFAULT_CALL_INGRESS_SLOTS = 2;
const RISK_HEALTH_PATH = '/risk/health';
const RISK_DECISION_PATH = '/risk/decision';

const SQL_FIRST_ACCOUNT = 'SELECT account_id FROM accounts ORDER BY account_id ASC LIMIT 1';
const SQL_FIRST_V1_ACCOUNT =
  'SELECT account_id, related_account_id FROM accounts ORDER BY account_id ASC LIMIT 1';
const SQL_FIRST_MERCHANT = 'SELECT merchant_id FROM merchants ORDER BY merchant_id ASC LIMIT 1';
const SQL_FIRST_DEVICE = 'SELECT device_id FROM devices ORDER BY device_id ASC LIMIT 1';

const INGRESS_PHASE = SCENARIO_B_SERVICE_DEPLOY_PHASE.INGRESS_VERIFIED;

function assertValidHttpClients(httpClients) {
  const code = SCENARIO_B_DEPLOY_ERROR_CODE.INGRESS_INVALID_HTTP_CLIENTS;
  if (!Array.isArray(httpClients) || httpClients.length === 0) {
    throw createDeploymentError(
      code,
      INGRESS_PHASE,
      'verifyScenarioBHttpAndCallIngress requires a non-empty httpClients array',
    );
  }
  for (let i = 0; i < httpClients.length; i += 1) {
    const client = httpClients[i];
    if (!client || typeof client.getJson !== 'function' || typeof client.postJson !== 'function') {
      throw createDeploymentError(
        code,
        INGRESS_PHASE,
        `httpClients[${i}] must implement both getJson and postJson`,
        {clientIndex: i},
      );
    }
  }
}

function evaluateHealthResponse(res, clientIndex) {
  const statusCode = res && res.statusCode !== undefined ? res.statusCode : HTTP_STATUS_OK;
  const body = res ? res.json : null;
  if (statusCode === HTTP_STATUS_OK && body && body.ok === true) {
    return {
      ok: true,
      receipt: Object.freeze({
        clientIndex,
        ok: true,
        service: body.service ?? null,
        statusCode,
      }),
    };
  }
  return {
    error: createDeploymentError(
      SCENARIO_B_DEPLOY_ERROR_CODE.HTTP_HEALTH_UNREADY,
      INGRESS_PHASE,
      `Unhealthy ${RISK_HEALTH_PATH} on httpClients[${clientIndex}] ` +
        `(status=${String(statusCode)}, body=${JSON.stringify(body)})`,
      {body, clientIndex, statusCode},
    ),
    ok: false,
  };
}

function formatHealthExhaustedError(lastError, clientIndex) {
  const code = SCENARIO_B_DEPLOY_ERROR_CODE.HTTP_HEALTH_UNREADY;
  if (lastError && lastError.code === code) return lastError;
  const msg = lastError && lastError.message ? String(lastError.message) : String(lastError);
  return createDeploymentError(
    code,
    INGRESS_PHASE,
    `HTTP health check failed on httpClients[${clientIndex}]: ${msg}`,
    {clientIndex},
  );
}

async function verifySingleHttpClientHealth(httpClient, clientIndex, maxAttempts, delayMs) {
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await httpClient.getJson(RISK_HEALTH_PATH);
      const outcome = evaluateHealthResponse(response, clientIndex);
      if (outcome.ok) return outcome.receipt;
      lastError = outcome.error;
    } catch (err) {
      lastError = err;
    }
    if (attempt < maxAttempts && delayMs > 0) await sleepDelayMs(delayMs);
  }
  throw formatHealthExhaustedError(lastError, clientIndex);
}

function parseCallBindingResultPayload(row, bindingName) {
  const code = SCENARIO_B_DEPLOY_ERROR_CODE.CALL_BINDING_INGRESS_FAILED;
  if (typeof row.result === 'string' && row.result.length > 0) {
    try {
      return JSON.parse(row.result);
    } catch (parseErr) {
      throw createDeploymentError(
        code,
        INGRESS_PHASE,
        `CALL BINDING "${bindingName}" returned invalid JSON result: ${parseErr.message}`,
        {bindingName},
      );
    }
  }
  return row.result && typeof row.result === 'object' ? row.result : null;
}

function isValidStagePayload(parsed, spec, probeEntityId) {
  if (!parsed || typeof parsed !== 'object') return false;
  if (parsed.stageName !== spec.stageName || parsed.entityId !== probeEntityId) return false;
  const validScore = typeof parsed.scoreBps === 'number' && Number.isFinite(parsed.scoreBps);
  const validRows = typeof parsed.rowsScanned === 'number' &&
    Number.isFinite(parsed.rowsScanned) && parsed.rowsScanned >= 0;
  const validDigest = typeof parsed.stageDigest === 'string' &&
    HEX_64_PATTERN.test(parsed.stageDigest);
  return validScore && validRows && validDigest;
}

function validateCallBindingIngressPayload(res, rowsExtractor, spec, probeEntityId) {
  const code = SCENARIO_B_DEPLOY_ERROR_CODE.CALL_BINDING_INGRESS_FAILED;
  const rows = rowsExtractor(res);
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) {
    throw createDeploymentError(
      code, INGRESS_PHASE, `CALL BINDING "${spec.bindingName}" returned empty result`,
      {bindingName: spec.bindingName},
    );
  }
  if (row.name !== undefined && row.name !== spec.bindingName) {
    throw createDeploymentError(
      code,
      INGRESS_PHASE,
      `CALL BINDING "${spec.bindingName}" returned mismatched name "${String(row.name)}"`,
      {bindingName: spec.bindingName, observedName: row.name},
    );
  }
  const parsed = parseCallBindingResultPayload(row, spec.bindingName);
  if (!isValidStagePayload(parsed, spec, probeEntityId)) {
    throw createDeploymentError(
      code,
      INGRESS_PHASE,
      `CALL BINDING "${spec.bindingName}" returned invalid stage payload structure`,
      {bindingName: spec.bindingName, payload: parsed},
    );
  }
  return Object.freeze({
    bindingName: spec.bindingName,
    entityId: parsed.entityId,
    rowsScanned: parsed.rowsScanned,
    stageDigest: parsed.stageDigest,
    stageName: parsed.stageName,
  });
}

const SCENARIO_B_ERROR_PREFIX = 'SCENARIO_B_';

function wrapIngressError(err, code, contextLabel, detail = null) {
  if (err && typeof err.code === 'string' && err.code.startsWith(SCENARIO_B_ERROR_PREFIX)) {
    return err;
  }
  const causeCode = err && err.code ? err.code : null;
  const causeMessage = err && err.message ? String(err.message) : String(err);
  const fullDetail = detail ? {...detail, causeCode, causeMessage} : {causeCode, causeMessage};
  return createDeploymentError(
    code,
    INGRESS_PHASE,
    `${contextLabel}: ${causeMessage}`,
    fullDetail,
    {cause: err, sqlState: causeCode},
  );
}

async function verifyCallBindingIngressSlot(
  executeSql, rowsExtractor, spec, slot, maxAttempts, delayMs, trialIdempotencyPrefix = '',
) {
  let callAttempt = 0;
  const probeEntityId = `__ingress_probe_${slot}__`;
  let res;
  try {
    res = await executeWithProvisioningRetry(() => {
      callAttempt += 1;
      return executeSql('CALL BINDING $1', [JSON.stringify({
        arguments: {[spec.paramName]: probeEntityId},
        idempotency_key:
          `${trialIdempotencyPrefix}ingress-${spec.bindingName}-${slot}-a${callAttempt}`,
        name: spec.bindingName,
        schema_version: CALL_BINDING_SCHEMA_VERSION,
      })]);
    }, maxAttempts, delayMs, `ingress-call:${spec.bindingName}:${slot}`);
  } catch (err) {
    throw wrapIngressError(
      err,
      SCENARIO_B_DEPLOY_ERROR_CODE.CALL_BINDING_INGRESS_FAILED,
      `CALL BINDING "${spec.bindingName}" ingress probe failed`,
      {bindingName: spec.bindingName, slot},
    );
  }
  return validateCallBindingIngressPayload(res, rowsExtractor, spec, probeEntityId);
}

async function queryV1CompanionEntities(
  executeSql, rowsExtractor, firstAccount, maxAtt, delayMs,
) {
  const merRows = rowsExtractor(await executeWithProvisioningRetry(
    () => executeSql(SQL_FIRST_MERCHANT, []), maxAtt, delayMs, 'ingress-select-merchant',
  ));
  const devRows = rowsExtractor(await executeWithProvisioningRetry(
    () => executeSql(SQL_FIRST_DEVICE, []), maxAtt, delayMs, 'ingress-select-device',
  ));
  const merchantId = merRows[0] ? merRows[0].merchant_id : null;
  const deviceId = devRows[0] ? devRows[0].device_id : null;
  const relatedAccountId = firstAccount.related_account_id;
  if (!isNonEmptyString(merchantId) || !isNonEmptyString(deviceId) ||
      !isNonEmptyString(relatedAccountId)) {
    throw createDeploymentError(
      SCENARIO_B_DEPLOY_ERROR_CODE.SEEDED_ACCOUNT_MISSING,
      INGRESS_PHASE,
      'v1 shallow ingress verification requires seeded merchant_id, device_id, ' +
        'and related_account_id',
      {accountId: firstAccount.account_id, deviceId, merchantId},
    );
  }
  return {
    accountId: firstAccount.account_id,
    deviceId,
    merchantId,
    relatedAccountId,
  };
}

async function querySeededProbeEntities(
  executeSql, rowsExtractor, workloadVersion, maxAtt, delayMs,
) {
  const isV1 = workloadVersion === V1_SHALLOW_WORKLOAD_VERSION;
  const accRows = rowsExtractor(await executeWithProvisioningRetry(
    () => executeSql(isV1 ? SQL_FIRST_V1_ACCOUNT : SQL_FIRST_ACCOUNT, []),
    maxAtt, delayMs, 'ingress-select-account',
  ));
  const firstAccount = Array.isArray(accRows) ? accRows[0] : null;
  if (!firstAccount || !isNonEmptyString(firstAccount.account_id)) {
    throw createDeploymentError(
      SCENARIO_B_DEPLOY_ERROR_CODE.SEEDED_ACCOUNT_MISSING,
      INGRESS_PHASE,
      'accounts table returned no seeded account_id for HTTP ingress verification',
      {rowCount: Array.isArray(accRows) ? accRows.length : 0},
    );
  }
  if (!isV1) return {accountId: firstAccount.account_id};
  return queryV1CompanionEntities(executeSql, rowsExtractor, firstAccount, maxAtt, delayMs);
}

function hasValidStageDigestsMap(stageDigests) {
  return Boolean(stageDigests) && typeof stageDigests === 'object' &&
    !Array.isArray(stageDigests) && Object.keys(stageDigests).length > 0;
}

function hasValidDecisionNumerics(body) {
  const validScore = typeof body.totalScoreBps === 'number' && Number.isFinite(body.totalScoreBps);
  const validBytes = typeof body.decisionBytes === 'number' &&
    body.decisionBytes > 0 && body.decisionBytes <= MAX_DECISION_BYTES;
  return validScore && validBytes;
}

function hasValidDecisionFields(body, reqId) {
  if (!body || typeof body !== 'object' || body.requestId !== reqId) return false;
  if (!VALID_DECISION_OUTCOMES.has(body.decision) || !isNonEmptyString(body.actualGraphShape)) {
    return false;
  }
  const validDigest = typeof body.oracleDigest === 'string' &&
    HEX_64_PATTERN.test(body.oracleDigest);
  return validDigest &&
    hasValidDecisionNumerics(body) &&
    hasValidStageDigestsMap(body.stageDigests);
}

function validateHttpDecisionStructure(res, reqId, clientIndex) {
  const code = SCENARIO_B_DEPLOY_ERROR_CODE.HTTP_DECISION_INGRESS_FAILED;
  const statusCode = res && res.statusCode !== undefined ? res.statusCode : HTTP_STATUS_OK;
  if (statusCode !== HTTP_STATUS_OK) {
    throw createDeploymentError(
      code,
      INGRESS_PHASE,
      `HTTP POST ${RISK_DECISION_PATH} on httpClients[${clientIndex}] returned status ${statusCode}`,
      {clientIndex, statusCode},
    );
  }
  const body = res ? res.json : null;
  if (!hasValidDecisionFields(body, reqId)) {
    throw createDeploymentError(
      code,
      INGRESS_PHASE,
      `HTTP POST ${RISK_DECISION_PATH} on httpClients[${clientIndex}] returned invalid decision body`,
      {body, clientIndex, expectedRequestId: reqId},
    );
  }
  return {body, statusCode};
}

function assertIngressOracleMatch(expected, observed, clientIndex) {
  const code = SCENARIO_B_DEPLOY_ERROR_CODE.HTTP_INGRESS_ORACLE_MISMATCH;
  if (!expected || typeof expected !== 'object') {
    throw createDeploymentError(
      code,
      INGRESS_PHASE,
      `oracleLookup returned non-object expected decision for httpClients[${clientIndex}]`,
    );
  }
  const fields = ['decision', 'actualGraphShape', 'totalScoreBps', 'oracleDigest'];
  for (const field of fields) {
    if (expected[field] !== observed[field]) {
      throw createDeploymentError(
        code,
        INGRESS_PHASE,
        `HTTP ingress oracle mismatch on httpClients[${clientIndex}] field "${field}": ` +
          `expected ${String(expected[field])}, got ${String(observed[field])}`,
        {clientIndex, expected: expected[field], field, observed: observed[field]},
      );
    }
  }
  if (expected.graphTraceDigest !== undefined &&
      expected.graphTraceDigest !== observed.graphTraceDigest) {
    throw createDeploymentError(
      code,
      INGRESS_PHASE,
      `HTTP ingress oracle mismatch on httpClients[${clientIndex}] field "graphTraceDigest"`,
      {clientIndex, expected: expected.graphTraceDigest, observed: observed.graphTraceDigest},
    );
  }
  const expectedStageKeys = Object.keys(expected.stageDigests || {}).sort();
  const observedStageKeys = Object.keys(observed.stageDigests || {}).sort();
  const stageMismatch = expectedStageKeys.length !== observedStageKeys.length ||
    expectedStageKeys.some((k, idx) =>
      k !== observedStageKeys[idx] || expected.stageDigests[k] !== observed.stageDigests[k],
    );
  if (stageMismatch) {
    throw createDeploymentError(
      code,
      INGRESS_PHASE,
      `HTTP ingress oracle stageDigests mismatch on httpClients[${clientIndex}]`,
      {clientIndex, expectedStageKeys, observedStageKeys},
    );
  }
}

function buildProbeDecisionRequest(probeEntities, profileId, workloadVersion, reqId) {
  if (workloadVersion === V1_SHALLOW_WORKLOAD_VERSION) {
    return {
      accountId: probeEntities.accountId,
      amountCents: PROBE_AMOUNT_CENTS,
      deviceId: probeEntities.deviceId,
      merchantId: probeEntities.merchantId,
      relatedAccountId: probeEntities.relatedAccountId,
      requestId: reqId,
    };
  }
  return {
    accountId: probeEntities.accountId,
    amountCents: PROBE_AMOUNT_CENTS,
    profileId,
    requestId: reqId,
    workloadVersion: V2_DYNAMIC_WORKLOAD_VERSION,
  };
}

async function verifySingleHttpDecisionClient({
  httpClient, clientIndex, probeEntities, profileId, workloadVersion,
  oracleLookup, maxAttempts, delayMs, trialIdempotencyPrefix = '',
}) {
  let attempt = 0;
  let lastReqId = '';
  let lastProbeRequest = null;
  let res;
  try {
    res = await executeWithProvisioningRetry(() => {
      attempt += 1;
      lastReqId = `${trialIdempotencyPrefix}ingress-http-${clientIndex}-a${attempt}`;
      lastProbeRequest = buildProbeDecisionRequest(
        probeEntities, profileId, workloadVersion, lastReqId,
      );
      return httpClient.postJson(
        RISK_DECISION_PATH, lastProbeRequest, {'idempotency-key': lastReqId},
      );
    }, maxAttempts, delayMs, `ingress-http:${clientIndex}`);
  } catch (err) {
    throw wrapIngressError(
      err,
      SCENARIO_B_DEPLOY_ERROR_CODE.HTTP_DECISION_INGRESS_FAILED,
      `HTTP POST ${RISK_DECISION_PATH} on httpClients[${clientIndex}] failed`,
      {clientIndex, requestId: lastReqId},
    );
  }
  const {body, statusCode} = validateHttpDecisionStructure(res, lastReqId, clientIndex);
  if (oracleLookup !== null && oracleLookup !== undefined) {
    if (typeof oracleLookup !== 'function') {
      throw createDeploymentError(
        SCENARIO_B_DEPLOY_ERROR_CODE.HTTP_INGRESS_ORACLE_MISMATCH,
        INGRESS_PHASE,
        'oracleLookup must be a function when provided',
      );
    }
    assertIngressOracleMatch(oracleLookup(lastProbeRequest), body, clientIndex);
  }
  return Object.freeze({
    actualGraphShape: body.actualGraphShape,
    clientIndex,
    decision: body.decision,
    oracleDigest: body.oracleDigest,
    requestId: body.requestId,
    statusCode,
  });
}

function validateIngressInputs(executeSql, httpClients, deployedBindings) {
  if (typeof executeSql !== 'function') {
    throw createDeploymentError(
      SCENARIO_B_DEPLOY_ERROR_CODE.CALL_BINDING_INGRESS_FAILED,
      INGRESS_PHASE,
      'verifyScenarioBHttpAndCallIngress requires executeSql function',
    );
  }
  assertValidHttpClients(httpClients);
  if (deployedBindings !== null && deployedBindings !== undefined) {
    validateDeployedBindingsManifest(
      deployedBindings,
      INGRESS_PHASE,
      SCENARIO_B_DEPLOY_ERROR_CODE.DEPLOY_BINDING_MANIFEST_INCOMPLETE,
    );
  }
}

async function verifyAllCallBindingsIngress(
  executeSql, rowsExtractor, slotsCount, maxAttempts, delayMs, trialIdempotencyPrefix = '',
) {
  const callBindings = [];
  for (const spec of CALL_INGRESS_SPECS) {
    const slotPromises = [];
    for (let slot = 0; slot < slotsCount; slot += 1) {
      slotPromises.push(verifyCallBindingIngressSlot(
        executeSql, rowsExtractor, spec, slot, maxAttempts, delayMs, trialIdempotencyPrefix,
      ));
    }
    const results = await Promise.all(slotPromises);
    callBindings.push(results[0]);
  }
  return Object.freeze(callBindings);
}

async function verifyAllHttpHealthEndpoints(httpClients, maxAttempts, delayMs) {
  const healthChecks = [];
  for (let i = 0; i < httpClients.length; i += 1) {
    healthChecks.push(
      await verifySingleHttpClientHealth(httpClients[i], i, maxAttempts, delayMs),
    );
  }
  return Object.freeze(healthChecks);
}

async function verifyAllHttpDecisionEndpoints({
  httpClients, probeEntities, profileId, workloadVersion, oracleLookup, maxAttempts, delayMs,
  trialIdempotencyPrefix = '',
}) {
  const httpDecisions = [];
  for (let i = 0; i < httpClients.length; i += 1) {
    httpDecisions.push(await verifySingleHttpDecisionClient({
      clientIndex: i,
      delayMs,
      httpClient: httpClients[i],
      maxAttempts,
      oracleLookup,
      probeEntities,
      profileId,
      trialIdempotencyPrefix,
      workloadVersion,
    }));
  }
  return Object.freeze(httpDecisions);
}

function resolveIngressOptions(options) {
  return {
    healthMaxAttempts: options.healthMaxAttempts ?? DEFAULT_HEALTH_MAX_ATTEMPTS,
    healthPollDelayMs: options.healthPollDelayMs ?? DEFAULT_HEALTH_POLL_DELAY_MS,
    ingressMaxAttempts: options.ingressMaxAttempts ?? DEFAULT_INGRESS_MAX_ATTEMPTS,
    ingressPollDelayMs: options.ingressPollDelayMs ?? DEFAULT_INGRESS_POLL_DELAY_MS,
    oracleLookup: options.oracleLookup ?? null,
    profileId: isNonEmptyString(options.profileId) ? options.profileId : DEFAULT_PROFILE_ID,
    slotsCount: Number.isInteger(options.callIngressSlots) && options.callIngressSlots >= 1 ?
      options.callIngressSlots : DEFAULT_CALL_INGRESS_SLOTS,
    trialIdempotencyPrefix: typeof options.trialIdempotencyPrefix === 'string' ?
      options.trialIdempotencyPrefix : '',
    workloadVersion: options.workloadVersion ?? V2_DYNAMIC_WORKLOAD_VERSION,
  };
}

async function verifyScenarioBHttpAndCallIngress(options) {
  const {executeSql, extractRowsArray, httpClients, deployedBindings = null} = options;
  validateIngressInputs(executeSql, httpClients, deployedBindings);
  const rowsExtractor = resolveRowsExtractor(extractRowsArray);
  const cfg = resolveIngressOptions(options);

  const healthChecks = await verifyAllHttpHealthEndpoints(
    httpClients, cfg.healthMaxAttempts, cfg.healthPollDelayMs,
  );
  const callBindings = await verifyAllCallBindingsIngress(
    executeSql, rowsExtractor, cfg.slotsCount, cfg.ingressMaxAttempts, cfg.ingressPollDelayMs,
    cfg.trialIdempotencyPrefix,
  );
  const probeEntities = await querySeededProbeEntities(
    executeSql, rowsExtractor, cfg.workloadVersion, cfg.ingressMaxAttempts, cfg.ingressPollDelayMs,
  );
  const httpDecisions = await verifyAllHttpDecisionEndpoints({
    delayMs: cfg.ingressPollDelayMs,
    httpClients,
    maxAttempts: cfg.ingressMaxAttempts,
    oracleLookup: cfg.oracleLookup,
    probeEntities,
    profileId: cfg.profileId,
    trialIdempotencyPrefix: cfg.trialIdempotencyPrefix,
    workloadVersion: cfg.workloadVersion,
  });
  return Object.freeze({
    callBindings,
    healthChecks,
    httpClientCount: httpClients.length,
    httpDecisions,
    oracleVerified: cfg.oracleLookup !== null,
    sampleAccountId: probeEntities.accountId,
  });
}

async function deployAndAwaitLagrangeHttpServices(
  executeSql, extractRowsArray, _createTypedError, httpClients, options = {},
) {
  const deployment = await deployLagrangeScenarioBServices({
    compileService: options.compileService,
    compiled: options.compiled ?? null,
    executeSql,
    extractRowsArray,
  });
  const placement = await awaitScenarioBBindingPlacement({
    deployedBindings: deployment.deployedBindings,
    executeSql,
    expectedClusterNodeCount: options.expectedClusterNodeCount ??
      (Array.isArray(httpClients) ? httpClients.length : 0),
    expectedReplicationFactor: options.expectedReplicationFactor,
    extractRowsArray,
    placementMaxAttempts: options.placementMaxAttempts,
    placementPollDelayMs: options.placementPollDelayMs,
  });
  const ingress = await verifyScenarioBHttpAndCallIngress({
    callIngressSlots: options.callIngressSlots,
    deployedBindings: deployment.deployedBindings,
    executeSql,
    extractRowsArray,
    healthMaxAttempts: options.healthMaxAttempts,
    healthPollDelayMs: options.healthPollDelayMs,
    httpClients,
    ingressMaxAttempts: options.ingressMaxAttempts,
    ingressPollDelayMs: options.ingressPollDelayMs,
    oracleLookup: options.oracleLookup ?? null,
    profileId: options.profileId,
    workloadVersion: options.workloadVersion,
  });
  return Object.freeze({
    ...deployment,
    ingress,
    placement,
  });
}

export {
  deployAndAwaitLagrangeHttpServices,
  verifyScenarioBHttpAndCallIngress,
};
