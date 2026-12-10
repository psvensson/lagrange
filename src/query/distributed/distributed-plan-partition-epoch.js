/**
 * Resolve the planned partition-version epoch expectation for a table in a
 * distributed SELECT plan. Leaf helper shared by join execution and
 * range-ordered LIMIT scans without creating a circular dependency.
 */
import {INITIAL_PARTITION_IDS} from '../../bootstrap/system-table-schemas-constants.js';

function findTablePlanInMap(tablePlans, tableName, aliasName) {
  if (aliasName && tablePlans.has(aliasName)) return tablePlans.get(aliasName);
  if (tablePlans.has(tableName)) return tablePlans.get(tableName);
  for (const entry of tablePlans.values()) {
    if (entry?.tableName === tableName) return entry;
  }
  return null;
}

function findTablePlanInRecord(tablePlans, tableName, aliasName) {
  if (aliasName && tablePlans[aliasName]) return tablePlans[aliasName];
  if (tablePlans[tableName]) return tablePlans[tableName];
  return Object.values(tablePlans).find((entry) => entry?.tableName === tableName) || null;
}

function findTablePlanForEpoch(tablePlans, tableName, aliasName) {
  if (!tablePlans) return null;
  if (tablePlans instanceof Map) {
    return findTablePlanInMap(tablePlans, tableName, aliasName);
  }
  return findTablePlanInRecord(tablePlans, tableName, aliasName);
}

function parsePositiveVersion(raw) {
  const version = Number(raw);
  return Number.isSafeInteger(version) && version > 0 ? version : null;
}

/**
 * Resolve the planned active_partition_version for a user table; returns null
 * for system tables or when no positive version was planned.
 * @param {Object} options - Execution options.
 * @param {string} tableName - Target table name.
 * @param {string|null} [aliasName=null] - Optional table alias in plan.
 * @return {number|null}
 */
function resolvePlannedExpectedPartitionVersion(options, tableName, aliasName = null) {
  if (!tableName || INITIAL_PARTITION_IDS[tableName]) return null;
  const entry = findTablePlanForEpoch(options?.distributedPlan?.tablePlans, tableName, aliasName);
  if (entry) {
    return parsePositiveVersion(entry.partitionVersion);
  }
  return parsePositiveVersion(options?.expectedPartitionVersion);
}

function buildSelectPartitionExecOptions(
  options, tableName, expectedPartitionVersion, maxBytes = options.resultMaxBytes,
  maxRows = options.resultMaxRows,
) {
  const execOpts = {
    sessionId: options.sessionId,
    transactionIdentity: options.transactionIdentity,
    deliveryPriority: options.deliveryPriority,
    routingReadinessDimension: options.routingReadinessDimension,
    timeoutMs: options.timeoutMs,
    timeoutBudget: options.timeoutBudget || null,
    resultMaxBytes: maxBytes,
    resultMaxRows: maxRows,
    cancellationToken: options.cancellationToken || null,
    tableName,
    safeIntegers: true,
  };
  if (expectedPartitionVersion !== null) {
    execOpts.expectedPartitionVersion = expectedPartitionVersion;
  }
  if (options.ownerFactFloor) execOpts.ownerFactFloor = options.ownerFactFloor;
  if (options.requireLeader === true) execOpts.requireLeader = true;
  if (options.readAuthority) execOpts.readAuthority = options.readAuthority;
  return execOpts;
}

function resolveTableActivePartitionVersion(tableInfo) {
  return parsePositiveVersion(tableInfo?.active_partition_version);
}

export {
  buildSelectPartitionExecOptions,
  resolvePlannedExpectedPartitionVersion,
  resolveTableActivePartitionVersion,
};
