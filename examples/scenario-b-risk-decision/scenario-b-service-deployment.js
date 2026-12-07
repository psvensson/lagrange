/**
 * Scenario B (`tidb-distributed-risk-decision`) PG-wire service installation,
 * binding creation, access policy configuration, and provisioning retry owner.
 */

import {
  deriveRequestServiceDefinitionId,
} from '../../src/control-plane/owners/request-binding-service-definition-contract.js';
import {
  canonicalJson,
  sha256Json,
} from '../../src/control-plane/owners/service-install-catalog-contract.js';
import {
  publishArtifactThroughLifecycleSql,
} from '../../src/service/artifact-payload-publish-client.js';

const DEFAULT_MEDIA_TYPE = 'application/wasm';

const SCENARIO_B_SERVICE_DEPLOY_PHASE = Object.freeze({
  BINDING_CELLS_READY: 'binding_cells_ready',
  INGRESS_VERIFIED: 'ingress_verified',
  SERVICE_DEFINITIONS_DEPLOYED: 'service_definitions_deployed',
});

const SCENARIO_B_DEPLOY_ERROR_CODE = Object.freeze({
  BINDING_PLACEMENT_UNREADY: 'SCENARIO_B_BINDING_PLACEMENT_UNREADY',
  CALL_BINDING_INGRESS_FAILED: 'SCENARIO_B_CALL_BINDING_INGRESS_FAILED',
  CREATE_BINDING_INVALID_ROW: 'SCENARIO_B_CREATE_BINDING_INVALID_ROW',
  DEPLOY_BINDING_MANIFEST_INCOMPLETE: 'SCENARIO_B_DEPLOY_BINDING_MANIFEST_INCOMPLETE',
  HTTP_DECISION_INGRESS_FAILED: 'SCENARIO_B_HTTP_DECISION_INGRESS_FAILED',
  HTTP_HEALTH_UNREADY: 'SCENARIO_B_HTTP_HEALTH_UNREADY',
  HTTP_INGRESS_ORACLE_MISMATCH: 'SCENARIO_B_HTTP_INGRESS_ORACLE_MISMATCH',
  INGRESS_INVALID_HTTP_CLIENTS: 'SCENARIO_B_INGRESS_INVALID_HTTP_CLIENTS',
  INSTALL_MISSING_PACKAGE_ID: 'SCENARIO_B_SERVICE_INSTALL_MISSING_PACKAGE_ID',
  INVALID_RETRY_BUDGET: 'SCENARIO_B_INVALID_RETRY_BUDGET',
  INVALID_TABLE_DDL: 'SCENARIO_B_INVALID_TABLE_DDL',
  RETAINED_SERVICES_DRIFT: 'SCENARIO_B_RETAINED_SERVICES_DRIFT',
  RETAINED_SERVICE_MANIFEST_MISSING: 'SCENARIO_B_RETAINED_SERVICE_MANIFEST_MISSING',
  SEEDED_ACCOUNT_MISSING: 'SCENARIO_B_SEEDED_ACCOUNT_MISSING',
});

const SCENARIO_B_REQUIRED_SERVICE_NAMES = Object.freeze([
  'account-risk',
  'merchant-risk',
  'device-risk',
  'related-account-risk',
]);

const LAGRANGE_DEPLOY_SERVICE_ORDER = Object.freeze([
  'related-account-risk',
  'device-risk',
  'merchant-risk',
  'account-risk',
]);

const CALL_INGRESS_SPECS = Object.freeze([
  Object.freeze({
    bindingName: 'related-account-risk--call--evaluate-related-account',
    paramName: 'relatedAccountId',
    stageName: 'related-account',
  }),
  Object.freeze({
    bindingName: 'device-risk--call--evaluate-device',
    paramName: 'deviceId',
    stageName: 'device',
  }),
  Object.freeze({
    bindingName: 'merchant-risk--call--evaluate-merchant',
    paramName: 'merchantId',
    stageName: 'merchant',
  }),
  Object.freeze({
    bindingName: 'account-risk--call--evaluate-account',
    paramName: 'accountId',
    stageName: 'account',
  }),
]);

const ALL_SCENARIO_B_CALL_BINDING_NAMES = Object.freeze(
  CALL_INGRESS_SPECS.map((spec) => spec.bindingName).sort(),
);

const SOURCE_KIND = Object.freeze({
  CALL: 'call',
  REQUEST: 'request',
});

const SERVICE_STATUS = Object.freeze({
  ACTIVE: 'active',
  CONVERGED: 'converged',
  READY: 'ready',
});

const SQL_STATE = Object.freeze({
  CANNOT_CONNECT_NOW: '57P03',
  DUPLICATE_TABLE: '42P07',
  LOCK_NOT_AVAILABLE: '55P03',
  SERIALIZATION_FAILURE: '40001',
  TOO_MANY_CONNECTIONS: '53300',
  UNDEFINED_TABLE: '42P01',
  UNIQUE_VIOLATION: '23505',
  UNKNOWN_TX_OUTCOME: '08007',
});

const TRANSIENT_SQL_STATES = new Set([
  SQL_STATE.LOCK_NOT_AVAILABLE,
  SQL_STATE.CANNOT_CONNECT_NOW,
  SQL_STATE.SERIALIZATION_FAILURE,
  SQL_STATE.TOO_MANY_CONNECTIONS,
]);

const PERMANENT_ERROR_CODES = new Set([
  SQL_STATE.UNDEFINED_TABLE,
  'CALL_BINDING_NOT_FOUND',
]);

const EXPECTED_TOTAL_BINDINGS = 5;
const EXPECTED_REQUEST_BINDINGS = 1;
const EXPECTED_CALL_BINDINGS = 4;
const DEFAULT_RETRY_ATTEMPTS = 60;
const DEFAULT_RETRY_DELAY_MS = 500;
const MIN_CONTEXT_BYTES = 262_144;
const MIN_CPU_TIME_MS = 10_000;
const MIN_OUTPUT_BYTES = 262_144;
const MIN_WALL_TIME_MS = 90_000;
const ACCOUNT_RISK_SERVICE_NAME = 'account-risk';
const ACCESS_POLICY_SCHEMA_VERSION = 2;
const SCENARIO_B_ERROR_PREFIX = 'SCENARIO_B_';
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/u;
const SQL_RETAINED_SHOW_SERVICES = 'SHOW SERVICES';
const SQL_RETAINED_SERVICE_PACKAGES =
  'SELECT package_id, package_name, artifact_digest FROM service_packages';
const SQL_RETAINED_SERVICE_BINDINGS =
  'SELECT binding_version_id, binding_id, binding_name, source_kind FROM service_bindings';
const SQL_RETAINED_SERVICE_DEFINITIONS =
  'SELECT service_id, binding_version_id, status FROM service_definitions';

const TRANSIENT_DDL_INSERT_RE =
  /Schema provisioning remains active|No partitions available|Partition service not found|not routable|Distributed operation failed due to participant failures|timed out|timeout|not leader|Leader is not ready|HOST_CELL_UNAVAILABLE|CALL_INVOCATION_DEADLINE_EXCEEDED|Call Binding has no ready Cell|Call target moved|Call Cell transport failed|durable binding state|HTTP POST \/risk\/decision failed \(50[234]\)|HTTP GET \/risk\/health failed \(50[234]\)|target_unavailable|deadline_exhausted|projection wait ended|cannot yet answer it visible|query_admission_deferred|authoritative_row_source_unavailable|control_plane_pressure_degraded|Outbound queue for node|No connection to node|Connection to node|No handler registered for address|Cache update not observed for|stale partition epoch|topology_transition_active|serving admission fenced|partition_write_cutover_paused|not_applied_source_unchanged/iu;

function sleepDelayMs(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function createDeploymentError(code, phase, message, detail = null, extra = null) {
  const err = new Error(message);
  err.code = code;
  if (phase) err.phase = phase;
  if (detail !== null && detail !== undefined) err.detail = detail;
  if (extra && typeof extra === 'object') Object.assign(err, extra);
  return err;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function defaultExtractRowsArray(queryResult) {
  if (Array.isArray(queryResult?.rows)) return queryResult.rows;
  if (Array.isArray(queryResult)) {
    return Array.isArray(queryResult[0]) ? queryResult[0] : queryResult;
  }
  return [];
}

function resolveRowsExtractor(extractRowsArray) {
  return typeof extractRowsArray === 'function' ? extractRowsArray : defaultExtractRowsArray;
}

function isTransientProvisioningError(err) {
  const errCode = String((err && err.code) || '');
  if (PERMANENT_ERROR_CODES.has(errCode) || errCode.startsWith(SCENARIO_B_ERROR_PREFIX)) {
    return false;
  }
  const errMsg = String((err && err.message) || '');
  return TRANSIENT_SQL_STATES.has(errCode) || TRANSIENT_DDL_INSERT_RE.test(errMsg);
}

// Separate from isTransientProvisioningError so non-idempotent DDL/service calls
// never blindly retry PostgreSQL 08007 (transaction_resolution_unknown).
function isAmbiguousWriteOutcomeError(err) {
  const errCode = String((err && (err.code || err.sqlState)) || '');
  const errMsg = String((err && err.message) || '');
  return errCode === SQL_STATE.UNKNOWN_TX_OUTCOME || /outcome is unknown/iu.test(errMsg);
}

function annotateRetryErrorLabel(err, label) {
  if (!label || !err || typeof err !== 'object') return;
  const prefix = `[${label}]`;
  if (!String(err.message).startsWith(prefix)) {
    err.message = `${prefix} ${err.message}`;
  }
}

function assertPositiveMaxAttempts(maxAttempts, label) {
  if (Number.isInteger(maxAttempts) && maxAttempts > 0) return;
  const suffix = label ? ` [${label}]` : '';
  throw createDeploymentError(
    SCENARIO_B_DEPLOY_ERROR_CODE.INVALID_RETRY_BUDGET,
    null,
    `Invalid maxAttempts (${String(maxAttempts)}) for provisioning retry${suffix}`,
  );
}

async function executeWithProvisioningRetry(
  fn, maxAttempts = DEFAULT_RETRY_ATTEMPTS, delayMs = DEFAULT_RETRY_DELAY_MS, label = '',
) {
  assertPositiveMaxAttempts(maxAttempts, label);
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (!isTransientProvisioningError(err) || attempt === maxAttempts) {
        annotateRetryErrorLabel(err, label);
        throw err;
      }
      if (delayMs > 0) await sleepDelayMs(delayMs);
    }
  }
  throw lastError;
}

function buildEffectiveBindingBudgets(baseBudgets = {}) {
  return {
    ...baseBudgets,
    context_bytes: Math.max(Number(baseBudgets.context_bytes) || 0, MIN_CONTEXT_BYTES),
    cpu_time_ms: Math.max(Number(baseBudgets.cpu_time_ms) || 0, MIN_CPU_TIME_MS),
    output_bytes: Math.max(Number(baseBudgets.output_bytes) || 0, MIN_OUTPUT_BYTES),
    wall_time_ms: Math.max(Number(baseBudgets.wall_time_ms) || 0, MIN_WALL_TIME_MS),
  };
}

function validateCreatedBindingRow(row, serviceName, binding) {
  const phase = SCENARIO_B_SERVICE_DEPLOY_PHASE.SERVICE_DEFINITIONS_DEPLOYED;
  const code = SCENARIO_B_DEPLOY_ERROR_CODE.CREATE_BINDING_INVALID_ROW;
  if (!row || !isNonEmptyString(row.binding_id) || !isNonEmptyString(row.binding_version_id)) {
    throw createDeploymentError(
      code,
      phase,
      `CREATE BINDING for "${binding.name}" returned missing binding_id or binding_version_id`,
      {bindingName: binding.name, row: row ?? null, serviceName},
    );
  }
  if (row.binding_name !== undefined && row.binding_name !== binding.name) {
    throw createDeploymentError(
      code,
      phase,
      `CREATE BINDING returned mismatched binding_name "${String(row.binding_name)}" ` +
        `(expected "${binding.name}")`,
      {bindingName: binding.name, observedBindingName: row.binding_name, serviceName},
    );
  }
  const expectedKind = binding.source.kind;
  if (row.source_kind !== undefined && row.source_kind !== expectedKind) {
    throw createDeploymentError(
      code,
      phase,
      `CREATE BINDING "${binding.name}" returned source_kind "${String(row.source_kind)}" ` +
        `(expected "${expectedKind}")`,
      {bindingName: binding.name, expectedKind, observedKind: row.source_kind, serviceName},
    );
  }
  return Object.freeze({
    bindingId: row.binding_id,
    bindingName: binding.name,
    bindingVersionId: row.binding_version_id,
    serviceId: deriveRequestServiceDefinitionId(row.binding_version_id),
    serviceName,
    sourceKind: expectedKind,
  });
}

async function createServiceBindingsOverPgWire(
  executeSql, extractRowsArray, serviceName, activeBindings, packageId,
) {
  const created = [];
  for (const binding of activeBindings) {
    const res = await executeWithProvisioningRetry(() => executeSql('CREATE BINDING $1', [
      JSON.stringify({
        budgets: buildEffectiveBindingBudgets(binding.budgets),
        name: binding.name,
        schema_version: binding.schema_version,
        source: binding.source,
        target: {...binding.target, package_id: packageId},
      }),
    ]), DEFAULT_RETRY_ATTEMPTS, DEFAULT_RETRY_DELAY_MS, `create-binding:${binding.name}`);
    const rows = extractRowsArray(res);
    created.push(validateCreatedBindingRow(rows[0], serviceName, binding));
  }
  return created;
}

async function configureServiceAccessPoliciesOverPgWire(executeSql, pkg, activeBindings) {
  const activeBindingNames = new Set(activeBindings.map((b) => b.name));
  const policied = new Set();
  for (const policy of pkg.records.accessPolicies) {
    if (!activeBindingNames.has(policy.binding_name)) continue;
    const filteredCalls = Array.isArray(policy.calls) ?
      policy.calls.filter((c) => ALL_SCENARIO_B_CALL_BINDING_NAMES.includes(c.binding)) : [];
    await executeWithProvisioningRetry(() => executeSql('CONFIGURE SERVICE ACCESS $1', [
      JSON.stringify({...policy, calls: filteredCalls}),
    ]), DEFAULT_RETRY_ATTEMPTS, DEFAULT_RETRY_DELAY_MS, `configure-access:${policy.binding_name}`);
    policied.add(policy.binding_name);
  }
  for (const binding of activeBindings) {
    if (policied.has(binding.name)) continue;
    const kind = binding.source && binding.source.kind;
    if (kind !== SOURCE_KIND.REQUEST && kind !== SOURCE_KIND.CALL) continue;
    const calls = kind === SOURCE_KIND.REQUEST ?
      [] : ALL_SCENARIO_B_CALL_BINDING_NAMES.map((b) => ({binding: b}));
    await executeWithProvisioningRetry(() => executeSql('CONFIGURE SERVICE ACCESS $1', [
      JSON.stringify({
        binding_name: binding.name,
        calls,
        schema_version: ACCESS_POLICY_SCHEMA_VERSION,
        tables: [],
      }),
    ]), DEFAULT_RETRY_ATTEMPTS, DEFAULT_RETRY_DELAY_MS, `configure-${kind}-access:${binding.name}`);
  }
}

async function publishArtifactIfNeeded(executeSql, compiled, manifest, shouldPublish) {
  if (!shouldPublish) return;
  const componentBytes = Buffer.from(compiled.componentBytes);
  // The publish client's own bounded retry is the one retry of PUBLISH
  // SERVICE ARTIFACT; this harness neither replaces nor wraps it.
  await publishArtifactThroughLifecycleSql({
    artifactDigest: compiled.artifactDigest,
    bytes: componentBytes,
    execute: executeSql,
    manifest,
    mediaType: (manifest.artifact && manifest.artifact.media_type) || DEFAULT_MEDIA_TYPE,
  });
}

async function deployLagrangeServicePackageOverPgWire(
  executeSql, extractRowsArray, compiled, serviceName, shouldPublishArtifact,
) {
  const pkg = compiled.packages[serviceName];
  const manifest = pkg.records.manifest;
  const manifestDigest = sha256Json(canonicalJson(manifest));
  await publishArtifactIfNeeded(executeSql, compiled, manifest, shouldPublishArtifact);
  const installed = await executeWithProvisioningRetry(() => executeSql('INSTALL SERVICE $1', [
    JSON.stringify({
      config: {},
      idempotency_key: `scenario-b-install-${serviceName}`,
      manifest,
    }),
  ]), DEFAULT_RETRY_ATTEMPTS, DEFAULT_RETRY_DELAY_MS, `install-service:${serviceName}`);
  const firstInstalled = extractRowsArray(installed)[0];
  if (!firstInstalled || !isNonEmptyString(firstInstalled.package_id)) {
    throw createDeploymentError(
      SCENARIO_B_DEPLOY_ERROR_CODE.INSTALL_MISSING_PACKAGE_ID,
      SCENARIO_B_SERVICE_DEPLOY_PHASE.SERVICE_DEFINITIONS_DEPLOYED,
      `INSTALL SERVICE for "${serviceName}" returned no package_id`,
      {row: firstInstalled ?? null, serviceName},
    );
  }
  const packageId = firstInstalled.package_id;
  const activeBindings = pkg.records.bindings.filter((binding) =>
    binding.source && binding.source.kind === SOURCE_KIND.REQUEST ?
      serviceName === ACCOUNT_RISK_SERVICE_NAME :
      ALL_SCENARIO_B_CALL_BINDING_NAMES.includes(binding.name),
  );
  const bindings = await createServiceBindingsOverPgWire(
    executeSql, extractRowsArray, serviceName, activeBindings, packageId,
  );
  await configureServiceAccessPoliciesOverPgWire(executeSql, pkg, activeBindings);
  return {
    bindings,
    service: Object.freeze({
      artifactDigest: compiled.artifactDigest,
      manifestDigest,
      packageId,
      serviceName,
    }),
  };
}

function isValidDeployedBindingEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (!isNonEmptyString(entry.bindingId) ||
      !isNonEmptyString(entry.bindingName) ||
      !isNonEmptyString(entry.bindingVersionId)) {
    return false;
  }
  if (!isNonEmptyString(entry.serviceId) || !isNonEmptyString(entry.sourceKind)) return false;
  return entry.serviceId === deriveRequestServiceDefinitionId(entry.bindingVersionId);
}

function summarizeManifestEntries(deployedBindings, phase, errorCode) {
  let requestCount = 0;
  const callNames = new Set();
  for (const entry of deployedBindings) {
    if (!isValidDeployedBindingEntry(entry)) {
      throw createDeploymentError(
        errorCode, phase, `Invalid deployed binding entry: ${JSON.stringify(entry)}`,
        {binding: entry ?? null},
      );
    }
    if (entry.sourceKind === SOURCE_KIND.REQUEST) requestCount += 1;
    if (entry.sourceKind === SOURCE_KIND.CALL) callNames.add(entry.bindingName);
  }
  return {callNames, requestCount};
}

function validateDeployedBindingsManifest(deployedBindings, phase, errorCode) {
  if (!Array.isArray(deployedBindings) || deployedBindings.length !== EXPECTED_TOTAL_BINDINGS) {
    const count = Array.isArray(deployedBindings) ? deployedBindings.length : 'non-array';
    throw createDeploymentError(
      errorCode,
      phase,
      `Expected exactly ${EXPECTED_TOTAL_BINDINGS} Scenario B bindings, got ${count}`,
      {bindingCount: Array.isArray(deployedBindings) ? deployedBindings.length : null},
    );
  }
  const {callNames, requestCount} = summarizeManifestEntries(deployedBindings, phase, errorCode);
  const missingCallBindings = ALL_SCENARIO_B_CALL_BINDING_NAMES.filter(
    (name) => !callNames.has(name),
  );
  if (requestCount !== EXPECTED_REQUEST_BINDINGS ||
      callNames.size !== EXPECTED_CALL_BINDINGS ||
      missingCallBindings.length > 0) {
    throw createDeploymentError(
      errorCode,
      phase,
      `Incomplete Scenario B binding manifest (requests=${requestCount}, ` +
        `calls=${callNames.size}, missing=${missingCallBindings.join(',')})`,
      {callCount: callNames.size, missingCallBindings, requestCount},
    );
  }
}

async function resolveCompiledArtifact(compiled, compileService) {
  if (compiled) return compiled;
  if (typeof compileService !== 'function') {
    throw createDeploymentError(
      SCENARIO_B_DEPLOY_ERROR_CODE.DEPLOY_BINDING_MANIFEST_INCOMPLETE,
      SCENARIO_B_SERVICE_DEPLOY_PHASE.SERVICE_DEFINITIONS_DEPLOYED,
      'deployLagrangeScenarioBServices requires compiled artifact or compileService',
    );
  }
  return compileService();
}

async function deployLagrangeScenarioBServices({
  executeSql,
  extractRowsArray,
  compiled = null,
  compileService = null,
}) {
  if (typeof executeSql !== 'function') {
    throw createDeploymentError(
      SCENARIO_B_DEPLOY_ERROR_CODE.DEPLOY_BINDING_MANIFEST_INCOMPLETE,
      SCENARIO_B_SERVICE_DEPLOY_PHASE.SERVICE_DEFINITIONS_DEPLOYED,
      'deployLagrangeScenarioBServices requires executeSql function',
    );
  }
  const rowsExtractor = resolveRowsExtractor(extractRowsArray);
  const resolvedCompiled = await resolveCompiledArtifact(compiled, compileService);
  const services = [];
  const servicesByName = {};
  const deployedBindings = [];
  let accountRegistration = null;
  for (let i = 0; i < LAGRANGE_DEPLOY_SERVICE_ORDER.length; i += 1) {
    const serviceName = LAGRANGE_DEPLOY_SERVICE_ORDER[i];
    const deployed = await deployLagrangeServicePackageOverPgWire(
      executeSql, rowsExtractor, resolvedCompiled, serviceName, i === 0,
    );
    services.push(deployed.service);
    servicesByName[serviceName] = deployed.service;
    deployedBindings.push(...deployed.bindings);
    if (serviceName === ACCOUNT_RISK_SERVICE_NAME) accountRegistration = deployed.service;
  }
  validateDeployedBindingsManifest(
    deployedBindings,
    SCENARIO_B_SERVICE_DEPLOY_PHASE.SERVICE_DEFINITIONS_DEPLOYED,
    SCENARIO_B_DEPLOY_ERROR_CODE.DEPLOY_BINDING_MANIFEST_INCOMPLETE,
  );
  return Object.freeze({
    artifactDigest: resolvedCompiled.artifactDigest,
    deployedBindings: Object.freeze(deployedBindings),
    manifestDigest: accountRegistration.manifestDigest,
    packageId: accountRegistration.packageId,
    serviceName: accountRegistration.serviceName,
    serviceNames: Object.freeze(services.map((s) => s.serviceName)),
    services: Object.freeze(services),
    servicesByName: Object.freeze(servicesByName),
  });
}

function validateExpectedRetainedManifest(expectedServiceManifest) {
  const phase = SCENARIO_B_SERVICE_DEPLOY_PHASE.SERVICE_DEFINITIONS_DEPLOYED;
  if (!expectedServiceManifest || typeof expectedServiceManifest !== 'object') {
    throw createDeploymentError(
      SCENARIO_B_DEPLOY_ERROR_CODE.RETAINED_SERVICE_MANIFEST_MISSING,
      phase,
      'Retained Scenario B trial requires expectedServiceManifest from trial 1',
    );
  }
  const artifactDigest = expectedServiceManifest.artifactDigest;
  if (!isNonEmptyString(artifactDigest) || !SHA256_DIGEST_RE.test(artifactDigest)) {
    throw createDeploymentError(
      SCENARIO_B_DEPLOY_ERROR_CODE.RETAINED_SERVICES_DRIFT,
      phase,
      `Retained expectedServiceManifest carries invalid artifactDigest: ${String(artifactDigest)}`,
      {artifactDigest: artifactDigest ?? null},
    );
  }
  const expectedNames = Array.isArray(expectedServiceManifest.serviceNames) ?
    expectedServiceManifest.serviceNames : [];
  const missingNames = SCENARIO_B_REQUIRED_SERVICE_NAMES.filter(
    (name) => !expectedNames.includes(name),
  );
  if (missingNames.length > 0) {
    throw createDeploymentError(
      SCENARIO_B_DEPLOY_ERROR_CODE.RETAINED_SERVICES_DRIFT,
      phase,
      `Retained expectedServiceManifest is missing required services: ${missingNames.join(',')}`,
      {missingServices: missingNames},
    );
  }
  const expectedBindings = expectedServiceManifest.deployedBindings ??
    expectedServiceManifest.bindings;
  validateDeployedBindingsManifest(
    expectedBindings,
    phase,
    SCENARIO_B_DEPLOY_ERROR_CODE.RETAINED_SERVICES_DRIFT,
  );
  return {artifactDigest, expectedBindings};
}

function isRetainedShowServiceRowActive(row) {
  return Boolean(
    row &&
    row.desired_state === SERVICE_STATUS.ACTIVE &&
    row.rollout_state === SERVICE_STATUS.CONVERGED &&
    row.readiness_state === SERVICE_STATUS.READY &&
    row.latest_failure_id == null,
  );
}

function findUnreadyRetainedServices(showRows) {
  const byName = new Map(showRows.map((row) => [row.service_name, row]));
  const unready = [];
  for (const serviceName of SCENARIO_B_REQUIRED_SERVICE_NAMES) {
    const row = byName.get(serviceName);
    if (!row) {
      unready.push(Object.freeze({reason: 'service_not_listed', serviceName}));
      continue;
    }
    if (!isRetainedShowServiceRowActive(row)) {
      unready.push(Object.freeze({
        desiredState: row.desired_state ?? null,
        latestFailureId: row.latest_failure_id ?? null,
        readinessState: row.readiness_state ?? null,
        rolloutState: row.rollout_state ?? null,
        serviceName,
      }));
    }
  }
  return unready;
}

function buildExpectedServiceEntries(expectedServiceManifest, artifactDigest) {
  const rawList = Array.isArray(expectedServiceManifest.services) ?
    expectedServiceManifest.services : [];
  const byName = new Map(rawList.filter((s) => s && s.serviceName).map((s) => [s.serviceName, s]));
  return LAGRANGE_DEPLOY_SERVICE_ORDER.map((serviceName) => {
    const existing = byName.get(serviceName) || {};
    return {
      artifactDigest: existing.artifactDigest ?? artifactDigest,
      manifestDigest: existing.manifestDigest ??
        (serviceName === ACCOUNT_RISK_SERVICE_NAME ?
          (expectedServiceManifest.manifestDigest ?? null) : null),
      packageId: existing.packageId ??
        (serviceName === ACCOUNT_RISK_SERVICE_NAME ?
          (expectedServiceManifest.packageId ?? null) : null),
      serviceName,
    };
  });
}

function matchRetainedPackageRow(expectedSvc, packageRows, packagesById) {
  if (isNonEmptyString(expectedSvc.packageId)) {
    const byId = packagesById.get(expectedSvc.packageId);
    if (!byId) return {reason: 'package_id_missing', row: null};
    if (byId.package_name !== expectedSvc.serviceName) {
      return {reason: 'package_name_mismatch', row: byId};
    }
    if (byId.artifact_digest !== expectedSvc.artifactDigest) {
      return {reason: 'artifact_digest_mismatch', row: byId};
    }
    return {reason: null, row: byId};
  }
  const matching = packageRows.find(
    (r) => r.package_name === expectedSvc.serviceName &&
      r.artifact_digest === expectedSvc.artifactDigest,
  );
  if (matching) return {reason: null, row: matching};
  const sameName = packageRows.find((r) => r.package_name === expectedSvc.serviceName);
  return {reason: sameName ? 'artifact_digest_mismatch' : 'package_missing', row: sameName ?? null};
}

function verifyRetainedPackages(expectedServiceManifest, artifactDigest, packageRows) {
  const expectedServices = buildExpectedServiceEntries(expectedServiceManifest, artifactDigest);
  const packagesById = new Map(packageRows.map((row) => [row.package_id, row]));
  const drifted = [];
  const verifiedServices = [];
  for (const expectedSvc of expectedServices) {
    const match = matchRetainedPackageRow(expectedSvc, packageRows, packagesById);
    if (match.reason) {
      drifted.push(Object.freeze({
        expectedArtifactDigest: expectedSvc.artifactDigest,
        expectedPackageId: expectedSvc.packageId,
        observedArtifactDigest: match.row?.artifact_digest ?? null,
        observedPackageId: match.row?.package_id ?? null,
        reason: match.reason,
        serviceName: expectedSvc.serviceName,
      }));
      continue;
    }
    verifiedServices.push(Object.freeze({
      artifactDigest: match.row.artifact_digest,
      manifestDigest: expectedSvc.manifestDigest,
      packageId: match.row.package_id,
      serviceName: expectedSvc.serviceName,
    }));
  }
  return {drifted, verifiedServices};
}

function checkSingleRetainedBinding(binding, bindingRow, defRow) {
  const reasons = [];
  if (!bindingRow) {
    reasons.push('missing_service_binding_row');
  } else {
    if (bindingRow.binding_id !== binding.bindingId) reasons.push('binding_id_mismatch');
    if (bindingRow.binding_name !== binding.bindingName) reasons.push('binding_name_mismatch');
    if (bindingRow.source_kind !== binding.sourceKind) reasons.push('binding_source_kind_mismatch');
  }
  if (!defRow) {
    reasons.push('missing_service_definition_row');
  } else {
    if (defRow.status !== SERVICE_STATUS.ACTIVE) {
      reasons.push(`service_definition_status_${String(defRow.status)}`);
    }
    if (defRow.binding_version_id !== binding.bindingVersionId) {
      reasons.push('service_definition_binding_version_mismatch');
    }
  }
  return reasons;
}

function findDriftedRetainedBindings(expectedBindings, bindingRows, defRows) {
  const bindingsByVersionId = new Map(bindingRows.map((row) => [row.binding_version_id, row]));
  const defsByServiceId = new Map(defRows.map((row) => [row.service_id, row]));
  const drifted = [];
  for (const binding of expectedBindings) {
    const bindingRow = bindingsByVersionId.get(binding.bindingVersionId);
    const defRow = defsByServiceId.get(binding.serviceId);
    const reasons = checkSingleRetainedBinding(binding, bindingRow, defRow);
    if (reasons.length > 0) {
      drifted.push(Object.freeze({
        bindingName: binding.bindingName,
        bindingVersionId: binding.bindingVersionId,
        reasons: Object.freeze(reasons),
        serviceId: binding.serviceId,
      }));
    }
  }
  return drifted;
}

async function queryRetainedServiceCatalog(executeSql, rowsExtractor, maxAttempts, delayMs) {
  const showRows = rowsExtractor(await executeWithProvisioningRetry(
    () => executeSql(SQL_RETAINED_SHOW_SERVICES, []),
    maxAttempts, delayMs, 'retained-show-services',
  ));
  const packageRows = rowsExtractor(await executeWithProvisioningRetry(
    () => executeSql(SQL_RETAINED_SERVICE_PACKAGES, []),
    maxAttempts, delayMs, 'retained-service-packages',
  ));
  const bindingRows = rowsExtractor(await executeWithProvisioningRetry(
    () => executeSql(SQL_RETAINED_SERVICE_BINDINGS, []),
    maxAttempts, delayMs, 'retained-service-bindings',
  ));
  const defRows = rowsExtractor(await executeWithProvisioningRetry(
    () => executeSql(SQL_RETAINED_SERVICE_DEFINITIONS, []),
    maxAttempts, delayMs, 'retained-service-definitions',
  ));
  return {bindingRows, defRows, packageRows, showRows};
}

function buildRetainedServicesReceipt(expectedServiceManifest, artifactDigest, expectedBindings,
  verifiedServices) {
  const servicesByName = {};
  let accountSvc = null;
  for (const svc of verifiedServices) {
    servicesByName[svc.serviceName] = svc;
    if (svc.serviceName === ACCOUNT_RISK_SERVICE_NAME) accountSvc = svc;
  }
  const normalizedBindings = expectedBindings.map((b) => Object.freeze({
    bindingId: b.bindingId,
    bindingName: b.bindingName,
    bindingVersionId: b.bindingVersionId,
    serviceId: b.serviceId,
    serviceName: b.serviceName ?? null,
    sourceKind: b.sourceKind,
  }));
  return Object.freeze({
    artifactDigest,
    deployedBindings: Object.freeze(normalizedBindings),
    manifestDigest: expectedServiceManifest.manifestDigest ?? accountSvc?.manifestDigest ?? null,
    packageId: accountSvc?.packageId ?? expectedServiceManifest.packageId ?? null,
    reusedRetainedServices: true,
    serviceName: ACCOUNT_RISK_SERVICE_NAME,
    serviceNames: Object.freeze(verifiedServices.map((s) => s.serviceName)),
    services: Object.freeze(verifiedServices),
    servicesByName: Object.freeze(servicesByName),
  });
}

async function verifyRetainedScenarioBServices({
  executeSql,
  extractRowsArray,
  expectedServiceManifest,
  retryMaxAttempts = DEFAULT_RETRY_ATTEMPTS,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
}) {
  const phase = SCENARIO_B_SERVICE_DEPLOY_PHASE.SERVICE_DEFINITIONS_DEPLOYED;
  if (typeof executeSql !== 'function') {
    throw createDeploymentError(
      SCENARIO_B_DEPLOY_ERROR_CODE.RETAINED_SERVICE_MANIFEST_MISSING,
      phase,
      'verifyRetainedScenarioBServices requires executeSql function',
    );
  }
  const {artifactDigest, expectedBindings} =
    validateExpectedRetainedManifest(expectedServiceManifest);
  const rowsExtractor = resolveRowsExtractor(extractRowsArray);
  const {bindingRows, defRows, packageRows, showRows} =
    await queryRetainedServiceCatalog(executeSql, rowsExtractor, retryMaxAttempts, retryDelayMs);

  const unreadyServices = findUnreadyRetainedServices(showRows);
  const {drifted: driftedPackages, verifiedServices} =
    verifyRetainedPackages(expectedServiceManifest, artifactDigest, packageRows);
  const driftedBindings = findDriftedRetainedBindings(expectedBindings, bindingRows, defRows);

  if (unreadyServices.length > 0 || driftedPackages.length > 0 || driftedBindings.length > 0) {
    throw createDeploymentError(
      SCENARIO_B_DEPLOY_ERROR_CODE.RETAINED_SERVICES_DRIFT,
      phase,
      `Retained Scenario B services drifted (unreadyServices=${unreadyServices.length}, ` +
        `driftedPackages=${driftedPackages.length}, driftedBindings=${driftedBindings.length})`,
      Object.freeze({
        driftedBindings: Object.freeze(driftedBindings),
        driftedPackages: Object.freeze(driftedPackages),
        expectedArtifactDigest: artifactDigest,
        unreadyServices: Object.freeze(unreadyServices),
      }),
    );
  }
  return buildRetainedServicesReceipt(
    expectedServiceManifest, artifactDigest, expectedBindings, verifiedServices,
  );
}

export {
  CALL_INGRESS_SPECS,
  DEFAULT_RETRY_ATTEMPTS,
  DEFAULT_RETRY_DELAY_MS,
  SCENARIO_B_DEPLOY_ERROR_CODE,
  SCENARIO_B_REQUIRED_SERVICE_NAMES,
  SCENARIO_B_SERVICE_DEPLOY_PHASE,
  SERVICE_STATUS,
  SQL_STATE,
  createDeploymentError,
  deployLagrangeScenarioBServices,
  executeWithProvisioningRetry,
  isAmbiguousWriteOutcomeError,
  isNonEmptyString,
  isTransientProvisioningError,
  resolveRowsExtractor,
  sleepDelayMs,
  validateDeployedBindingsManifest,
  verifyRetainedScenarioBServices,
};
