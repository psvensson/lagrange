/**
 * Scenario B (`tidb-distributed-risk-decision`) exact per-Binding Cell
 * placement readiness owner (`SHOW SERVICES`, `nodes`, `service_bindings`,
 * `service_definitions`, `services`, and `replica_operations` diagnostics).
 */

import {
  runtimeServiceReplicaBelongsToEntity,
} from '../../src/rebalancer/runtime-service-replica-identity.js';
import {
  SCENARIO_B_DEPLOY_ERROR_CODE,
  SCENARIO_B_REQUIRED_SERVICE_NAMES,
  SCENARIO_B_SERVICE_DEPLOY_PHASE,
  SERVICE_STATUS,
  createDeploymentError,
  isNonEmptyString,
  isTransientProvisioningError,
  resolveRowsExtractor,
  sleepDelayMs,
  validateDeployedBindingsManifest,
} from './scenario-b-service-deployment.js';

const MAX_REPLICATION_FACTOR = 3;
const DEFAULT_PLACEMENT_MAX_ATTEMPTS = 180;
const DEFAULT_PLACEMENT_POLL_DELAY_MS = 500;

const SQL_SHOW_SERVICES = 'SHOW SERVICES';
const SQL_READY_NODES =
  'SELECT node_id FROM nodes WHERE status = \'active\' AND connection_state = \'ready\'';
const SQL_SERVICE_BINDINGS =
  'SELECT binding_version_id, binding_id, binding_name, source_kind FROM service_bindings';
const SQL_SERVICE_DEFINITIONS =
  'SELECT service_id, binding_version_id, status FROM service_definitions';
const SQL_ACTIVE_RUNTIME_SERVICES =
  'SELECT service_id, node_id, status FROM services ' +
  'WHERE service_type = \'runtime_service\' AND status = \'active\'';
const SQL_RUNTIME_REPLICA_OPS =
  'SELECT operation_id, entity_type, entity_id, replica_id, source_node_id, target_node_id, ' +
  'workflow_step, status, create_admission_state, error_message, completed_at ' +
  'FROM replica_operations WHERE entity_type = \'runtime_service\'';

const PLACEMENT_PHASE = SCENARIO_B_SERVICE_DEPLOY_PHASE.BINDING_CELLS_READY;
const PLACEMENT_ERR_CODE = SCENARIO_B_DEPLOY_ERROR_CODE.BINDING_PLACEMENT_UNREADY;

function assertValidQueryResultShape(queryResult, queryLabel) {
  const validObject = queryResult !== null && typeof queryResult === 'object' &&
    Array.isArray(queryResult.rows);
  if (Array.isArray(queryResult) || validObject) return;
  throw createDeploymentError(
    PLACEMENT_ERR_CODE,
    PLACEMENT_PHASE,
    `Query "${queryLabel}" returned malformed result shape`,
    {queryLabel, reason: 'malformed_query_result'},
  );
}

function extractStrictRows(queryResult, extractRowsArray, queryLabel) {
  assertValidQueryResultShape(queryResult, queryLabel);
  const rows = extractRowsArray(queryResult);
  if (!Array.isArray(rows)) {
    throw createDeploymentError(
      PLACEMENT_ERR_CODE,
      PLACEMENT_PHASE,
      `Query "${queryLabel}" did not produce a rows array`,
      {queryLabel, reason: 'malformed_rows_array'},
    );
  }
  for (let i = 0; i < rows.length; i += 1) {
    if (!rows[i] || typeof rows[i] !== 'object' || Array.isArray(rows[i])) {
      throw createDeploymentError(
        PLACEMENT_ERR_CODE,
        PLACEMENT_PHASE,
        `Query "${queryLabel}" returned null or non-object row at index ${i}`,
        {queryLabel, reason: 'malformed_row', rowIndex: i},
      );
    }
  }
  return rows;
}

function assertRowsHaveStringColumns(rows, columns, queryLabel) {
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    for (let c = 0; c < columns.length; c += 1) {
      const col = columns[c];
      if (!isNonEmptyString(row[col])) {
        throw createDeploymentError(
          PLACEMENT_ERR_CODE,
          PLACEMENT_PHASE,
          `Query "${queryLabel}" row[${i}] is missing required string column "${col}"`,
          {column: col, queryLabel, reason: 'missing_required_column', rowIndex: i},
        );
      }
    }
  }
}

function isShowServiceRowReady(row) {
  return row.desired_state === SERVICE_STATUS.ACTIVE &&
    row.rollout_state === SERVICE_STATUS.CONVERGED &&
    row.readiness_state === SERVICE_STATUS.READY &&
    row.latest_failure_id == null;
}

function evaluateShowServicesReadiness(showRows) {
  const byName = new Map(showRows.map((row) => [row.service_name, row]));
  const unreadyServices = [];
  for (const serviceName of SCENARIO_B_REQUIRED_SERVICE_NAMES) {
    const row = byName.get(serviceName);
    if (!row) {
      unreadyServices.push(Object.freeze({reason: 'service_not_listed', serviceName}));
      continue;
    }
    if (!isShowServiceRowReady(row)) {
      unreadyServices.push(Object.freeze({
        desiredState: row.desired_state,
        latestFailureId: row.latest_failure_id ?? null,
        readinessReason: row.readiness_reason ?? null,
        readinessState: row.readiness_state,
        rolloutState: row.rollout_state,
        serviceName,
      }));
    }
  }
  return Object.freeze(unreadyServices);
}

function collectBindingCatalogReasons(binding, bindingRow, defRow) {
  const reasons = [];
  if (!bindingRow) {
    reasons.push('missing_service_binding_row');
  } else if (bindingRow.binding_name !== undefined &&
      bindingRow.binding_name !== binding.bindingName) {
    reasons.push('binding_name_mismatch');
  }
  if (!defRow) {
    reasons.push('missing_service_definition_row');
    return reasons;
  }
  if (defRow.status !== SERVICE_STATUS.ACTIVE) {
    reasons.push(`service_definition_status_${defRow.status}`);
  }
  if (defRow.binding_version_id !== binding.bindingVersionId) {
    reasons.push('service_definition_binding_version_mismatch');
  }
  return reasons;
}

function collectBindingReadyCells(serviceId, activeServiceRows, readyNodeSet) {
  const distinctReadyNodes = new Set();
  let readyCellCount = 0;
  for (const svcRow of activeServiceRows) {
    if (svcRow.status !== SERVICE_STATUS.ACTIVE) continue;
    if (!runtimeServiceReplicaBelongsToEntity(svcRow.service_id, serviceId)) continue;
    if (!readyNodeSet.has(svcRow.node_id)) continue;
    readyCellCount += 1;
    distinctReadyNodes.add(svcRow.node_id);
  }
  return {
    readyCellCount,
    readyNodeIds: [...distinctReadyNodes].sort(),
  };
}

function evaluateSingleBindingPlacement(
  binding, bindingsByVersionId, defsByServiceId, activeServiceRows, readyNodeSet, expectedReplicas,
) {
  const bindingRow = bindingsByVersionId.get(binding.bindingVersionId);
  const defRow = defsByServiceId.get(binding.serviceId);
  const reasons = collectBindingCatalogReasons(binding, bindingRow, defRow);
  const {readyCellCount, readyNodeIds} = collectBindingReadyCells(
    binding.serviceId, activeServiceRows, readyNodeSet,
  );
  if (expectedReplicas <= 0 || readyNodeIds.length < expectedReplicas) {
    reasons.push(`ready_nodes_${readyNodeIds.length}_of_${expectedReplicas}`);
  }
  const receipt = Object.freeze({
    bindingName: binding.bindingName,
    bindingVersionId: binding.bindingVersionId,
    readyCellCount,
    readyNodeIds: Object.freeze(readyNodeIds),
    serviceId: binding.serviceId,
    sourceKind: binding.sourceKind,
  });
  const deficiency = reasons.length === 0 ? null : Object.freeze({
    ...receipt,
    definitionStatus: defRow ? defRow.status : null,
    distinctReadyNodeCount: readyNodeIds.length,
    expectedReplicaCount: expectedReplicas,
    reasons: Object.freeze(reasons),
  });
  return {deficiency, receipt};
}

async function queryPlacementSnapshot(executeSql, rowsExtractor) {
  const showRows = extractStrictRows(
    await executeSql(SQL_SHOW_SERVICES, []), rowsExtractor, 'SHOW SERVICES',
  );
  assertRowsHaveStringColumns(
    showRows, ['service_name', 'desired_state', 'rollout_state', 'readiness_state'],
    'SHOW SERVICES',
  );
  const nodeRows = extractStrictRows(
    await executeSql(SQL_READY_NODES, []), rowsExtractor, 'ready_nodes',
  );
  assertRowsHaveStringColumns(nodeRows, ['node_id'], 'ready_nodes');
  const bindingRows = extractStrictRows(
    await executeSql(SQL_SERVICE_BINDINGS, []), rowsExtractor, 'service_bindings',
  );
  assertRowsHaveStringColumns(bindingRows, ['binding_version_id'], 'service_bindings');
  const defRows = extractStrictRows(
    await executeSql(SQL_SERVICE_DEFINITIONS, []), rowsExtractor, 'service_definitions',
  );
  assertRowsHaveStringColumns(
    defRows, ['service_id', 'binding_version_id', 'status'], 'service_definitions',
  );
  const svcRows = extractStrictRows(
    await executeSql(SQL_ACTIVE_RUNTIME_SERVICES, []), rowsExtractor, 'services',
  );
  assertRowsHaveStringColumns(svcRows, ['service_id', 'node_id', 'status'], 'services');
  return {bindingRows, defRows, nodeRows, showRows, svcRows};
}

function evaluatePlacementSnapshot(snapshot, deployedBindings) {
  const unreadyServices = evaluateShowServicesReadiness(snapshot.showRows);
  const readyNodeIds = [...new Set(snapshot.nodeRows.map((row) => row.node_id))].sort();
  const readyNodeSet = new Set(readyNodeIds);
  const expectedReplicaCount = Math.min(MAX_REPLICATION_FACTOR, readyNodeIds.length);
  const bindingsByVersionId = new Map(
    snapshot.bindingRows.map((row) => [row.binding_version_id, row]),
  );
  const defsByServiceId = new Map(snapshot.defRows.map((row) => [row.service_id, row]));
  const bindings = [];
  const deficientBindings = [];
  for (const binding of deployedBindings) {
    const evaluated = evaluateSingleBindingPlacement(
      binding, bindingsByVersionId, defsByServiceId,
      snapshot.svcRows, readyNodeSet, expectedReplicaCount,
    );
    bindings.push(evaluated.receipt);
    if (evaluated.deficiency) deficientBindings.push(evaluated.deficiency);
  }
  const ready = unreadyServices.length === 0 &&
    readyNodeIds.length > 0 &&
    deficientBindings.length === 0;
  return {
    bindings: Object.freeze(bindings),
    deficientBindings: Object.freeze(deficientBindings),
    expectedReplicaCount,
    ready,
    readyNodeIds: Object.freeze(readyNodeIds),
    unreadyServices,
  };
}

async function queryRuntimeReplicaOperationsDiagnostic(executeSql, rowsExtractor) {
  try {
    const res = await executeSql(SQL_RUNTIME_REPLICA_OPS, []);
    return {
      replicaOperations: Object.freeze(rowsExtractor(res)),
      replicaOperationsDiagnosticError: null,
    };
  } catch (diagErr) {
    return {
      replicaOperations: Object.freeze([]),
      replicaOperationsDiagnosticError: String(diagErr?.message || diagErr),
    };
  }
}

function formatPlacementUnreadyMessage(lastEval, lastError) {
  if (!lastEval) {
    const cause = lastError ? String(lastError.message || lastError) : 'unknown';
    return `Scenario B binding placement failed before evaluation: ${cause}`;
  }
  const parts = [];
  if (lastEval.readyNodeIds.length === 0) parts.push('readyNodes=0');
  if (lastEval.unreadyServices.length > 0) {
    const names = lastEval.unreadyServices.map((s) => s.serviceName).join(', ');
    parts.push(`unreadyServices=[${names}]`);
  }
  if (lastEval.deficientBindings.length > 0) {
    const desc = lastEval.deficientBindings.map(
      (b) => `${b.bindingName}(${b.reasons.join('+')})`,
    ).join(', ');
    parts.push(`deficientBindings=[${desc}]`);
  }
  if (lastError) parts.push(`lastError=${String(lastError.message || lastError)}`);
  return `Scenario B binding placement unready: ${parts.join('; ')}`;
}

function validatePlacementInputs(executeSql, deployedBindings, placementMaxAttempts) {
  if (typeof executeSql !== 'function') {
    throw createDeploymentError(
      PLACEMENT_ERR_CODE, PLACEMENT_PHASE, 'awaitScenarioBBindingPlacement requires executeSql',
    );
  }
  validateDeployedBindingsManifest(deployedBindings, PLACEMENT_PHASE, PLACEMENT_ERR_CODE);
  if (!Number.isInteger(placementMaxAttempts) || placementMaxAttempts <= 0) {
    throw createDeploymentError(
      SCENARIO_B_DEPLOY_ERROR_CODE.INVALID_RETRY_BUDGET,
      PLACEMENT_PHASE,
      `Invalid placementMaxAttempts (${String(placementMaxAttempts)})`,
    );
  }
}

function wrapPlacementQueryFailure(err) {
  if (err && err.code === PLACEMENT_ERR_CODE) return err;
  const causeCode = err && err.code ? err.code : null;
  const causeMessage = err && err.message ? String(err.message) : String(err);
  return createDeploymentError(
    PLACEMENT_ERR_CODE,
    PLACEMENT_PHASE,
    `Scenario B binding placement query failed: ${causeMessage}`,
    {causeCode, causeMessage},
    {sqlState: causeCode},
  );
}

function buildPlacementUnreadyError(lastEval, lastError, opsDiag) {
  const emptyList = Object.freeze([]);
  return createDeploymentError(
    PLACEMENT_ERR_CODE,
    PLACEMENT_PHASE,
    formatPlacementUnreadyMessage(lastEval, lastError),
    Object.freeze({
      deficientBindings: lastEval ? lastEval.deficientBindings : emptyList,
      expectedReplicaCount: lastEval ? lastEval.expectedReplicaCount : 0,
      readyNodeIds: lastEval ? lastEval.readyNodeIds : emptyList,
      replicaOperations: opsDiag.replicaOperations,
      replicaOperationsDiagnosticError: opsDiag.replicaOperationsDiagnosticError,
      unreadyServices: lastEval ? lastEval.unreadyServices : emptyList,
    }),
  );
}

async function awaitScenarioBBindingPlacement({
  executeSql,
  extractRowsArray,
  deployedBindings,
  placementMaxAttempts = DEFAULT_PLACEMENT_MAX_ATTEMPTS,
  placementPollDelayMs = DEFAULT_PLACEMENT_POLL_DELAY_MS,
}) {
  validatePlacementInputs(executeSql, deployedBindings, placementMaxAttempts);
  const pollMs = Number.isInteger(placementPollDelayMs) && placementPollDelayMs >= 0 ?
    placementPollDelayMs : DEFAULT_PLACEMENT_POLL_DELAY_MS;
  const rowsExtractor = resolveRowsExtractor(extractRowsArray);
  let lastEval = null;
  let lastError = null;
  for (let attempt = 1; attempt <= placementMaxAttempts; attempt += 1) {
    try {
      const snapshot = await queryPlacementSnapshot(executeSql, rowsExtractor);
      lastError = null;
      lastEval = evaluatePlacementSnapshot(snapshot, deployedBindings);
      if (lastEval.ready) {
        return Object.freeze({
          bindings: lastEval.bindings,
          expectedReplicaCount: lastEval.expectedReplicaCount,
          readyNodeIds: lastEval.readyNodeIds,
          servicesShowReady: true,
        });
      }
    } catch (err) {
      if (!isTransientProvisioningError(err) || attempt === placementMaxAttempts) {
        throw wrapPlacementQueryFailure(err);
      }
      lastError = err;
    }
    if (attempt < placementMaxAttempts && pollMs > 0) await sleepDelayMs(pollMs);
  }
  const opsDiag = await queryRuntimeReplicaOperationsDiagnostic(executeSql, rowsExtractor);
  throw buildPlacementUnreadyError(lastEval, lastError, opsDiag);
}

export {
  awaitScenarioBBindingPlacement,
};
