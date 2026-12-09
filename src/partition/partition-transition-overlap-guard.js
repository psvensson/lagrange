/**
 * Durable split/merge overlap guard (F23).
 *
 * The workflow owners (ManagedSplitWorkflow, ManagedMergeWorkflow)
 * refuse to register a split or merge whose source/target key ranges
 * overlap an already-persisted in-flight transition's ranges. The
 * check consults the DURABLE tables transition rows (via listTableInfos
 * + parsePartitionTransition) and the authoritative partitions rows —
 * never the process-local splitReplication/mergeReplication handle
 * check that dies with a restart and cannot see a transition another
 * node owns.
 *
 * Overlap semantics come from the key-range-manager contiguity
 * authority (KeyRange.overlaps: [start, end) ranges, NULL unbounded).
 * Fail-closed: a persisted in-flight transition whose key ranges
 * cannot be resolved is treated as overlapping the full key space
 * rather than silently admitting a potentially-conflicting transition.
 */

import {
  QUERY_ERROR_MSG,
} from '../query/query-constants.js';
import {
  MANAGED_MERGE_ERROR_MSG,
  MANAGED_MERGE_LOG_MSG,
  MANAGED_SPLIT_LOG_MSG,
  PARTITION_TRANSITION_METADATA_FIELD,
  PARTITION_TRANSITION_STATE,
} from './partition-constants.js';
import {
  isRetryableManagedSplitTransition,
} from './managed-split-retry-policy.js';
import {KeyRange} from './key-range-manager.js';
import {
  PARTITION_BOUNDARY_KEY_TYPE,
  decodePartitionBoundaryValue,
  normalizePartitionBoundaryKeyType,
  resolveDeclaredPartitionKeyType,
} from './partition-boundary-representation.js';

const LOCAL_STR_OBJECT = 'object';
const LOCAL_STR_FUNCTION = 'function';
const LOCAL_STR_STRING = 'string';
const COMPOSITE_KEY_SEPARATOR = ',';

const PARTITION_ID_FIELD = Object.freeze({
  CAMEL: 'partitionId',
  SNAKE: 'partition_id',
});

function resolvePartitionInfoId(partitionIdOrInfo) {
  if (typeof partitionIdOrInfo === LOCAL_STR_STRING) {
    return partitionIdOrInfo;
  }
  return readDefinedField(
    partitionIdOrInfo,
    PARTITION_ID_FIELD.SNAKE,
    PARTITION_ID_FIELD.CAMEL,
  );
}

function normalizePartitionIdList(partitionIds) {
  if (!Array.isArray(partitionIds)) {
    return [];
  }
  return partitionIds
    .map((partitionId) => resolvePartitionInfoId(partitionId))
    .filter((partitionId) => partitionId.length > 0);
}

function resolveSplitTransitionSourcePartitionId(transition) {
  const metadata = transition?.metadata;
  if (!metadata || typeof metadata !== LOCAL_STR_OBJECT) {
    return '';
  }
  const mergeSourceIds = normalizePartitionIdList(
    metadata[PARTITION_TRANSITION_METADATA_FIELD.SOURCE_PARTITION_IDS],
  );
  if (mergeSourceIds.length > 0) {
    return '';
  }
  return resolvePartitionInfoId(
    metadata[PARTITION_TRANSITION_METADATA_FIELD.SOURCE_PARTITION_ID],
  );
}

function resolveMergeTransitionSourcePartitionIds(transition) {
  const metadata = transition?.metadata;
  if (!metadata || typeof metadata !== LOCAL_STR_OBJECT) {
    return [];
  }
  const splitSourceId = resolvePartitionInfoId(
    metadata[PARTITION_TRANSITION_METADATA_FIELD.SOURCE_PARTITION_ID],
  );
  if (splitSourceId.length > 0) {
    return [];
  }
  return normalizePartitionIdList(
    metadata[PARTITION_TRANSITION_METADATA_FIELD.SOURCE_PARTITION_IDS],
  );
}

/**
 * Verify that a persisted split transition belongs to the exact candidate
 * source partition (prevents a sibling partition from adopting or hijacking
 * another partition's active, deferred, blocked, or expired transition).
 * @param {Object|null} transition - Parsed transition.
 * @param {string|Object|null} partitionIdOrInfo - Candidate source partition id or row.
 * @return {boolean}
 */
function doesSplitTransitionMatchSourcePartition(transition, partitionIdOrInfo) {
  const expectedPartitionId = resolvePartitionInfoId(partitionIdOrInfo);
  const persistedPartitionId = resolveSplitTransitionSourcePartitionId(transition);
  return expectedPartitionId.length > 0 &&
    persistedPartitionId.length > 0 &&
    persistedPartitionId === expectedPartitionId;
}

/**
 * Verify that a persisted merge transition belongs to the exact ordered
 * candidate source partition pair (prevents another merge pair or a split
 * transition from being hijacked).
 * @param {Object|null} transition - Parsed transition.
 * @param {Array<string|Object>} sourcePartitionIds - Candidate merge source pair.
 * @return {boolean}
 */
function doesMergeTransitionMatchSourcePartitions(transition, sourcePartitionIds) {
  const expectedIds = normalizePartitionIdList(sourcePartitionIds);
  const persistedIds = resolveMergeTransitionSourcePartitionIds(transition);
  return expectedIds.length >= 2 &&
    persistedIds.length === expectedIds.length &&
    persistedIds.every((partitionId, index) => partitionId === expectedIds[index]);
}

function doesTransitionOwnCandidateSources(transition, candidateSourcePartitionIds) {
  if (!Array.isArray(candidateSourcePartitionIds) ||
      candidateSourcePartitionIds.length === 0) {
    return false;
  }
  if (candidateSourcePartitionIds.length === 1) {
    return doesSplitTransitionMatchSourcePartition(
      transition,
      candidateSourcePartitionIds[0],
    );
  }
  return doesMergeTransitionMatchSourcePartitions(
    transition,
    candidateSourcePartitionIds,
  );
}

function isCompositeBoundaryType(keyType) {
  return normalizePartitionBoundaryKeyType(keyType) ===
    PARTITION_BOUNDARY_KEY_TYPE.COMPOSITE;
}

function decodeBoundaryForOverlap(value, composite) {
  if (!composite || value === null || value === undefined) {
    return value;
  }
  return decodePartitionBoundaryValue(
    value,
    PARTITION_BOUNDARY_KEY_TYPE.COMPOSITE,
  );
}

function isCompositeTransitionMetadata(metadata, tableInfo) {
  if (isCompositeBoundaryType(resolveDeclaredPartitionKeyType(tableInfo))) {
    return true;
  }
  const primaryKeyColumn =
    metadata?.[PARTITION_TRANSITION_METADATA_FIELD.PRIMARY_KEY_COLUMN];
  return typeof primaryKeyColumn === 'string' &&
    primaryKeyColumn.includes(COMPOSITE_KEY_SEPARATOR);
}

function readBoundaryField(
  partitionInfo,
  snakeKey,
  camelKey,
  defaultBoundaryValue,
) {
  if (partitionInfo && partitionInfo[snakeKey] !== undefined &&
      partitionInfo[snakeKey] !== null) {
    return partitionInfo[snakeKey];
  }
  if (partitionInfo && partitionInfo[camelKey] !== undefined &&
      partitionInfo[camelKey] !== null) {
    return partitionInfo[camelKey];
  }
  return defaultBoundaryValue ?? null;
}

const PARTITION_KEY_FIELD = Object.freeze({
  END_CAMEL: 'partitionKeyEnd',
  END_SNAKE: 'partition_key_end',
  START_CAMEL: 'partitionKeyStart',
  START_SNAKE: 'partition_key_start',
  TYPE_CAMEL: 'partitionKeyType',
  TYPE_SNAKE: 'partition_key_type',
});

/**
 * Resolve the {start, end} key range of one partition row (NULL
 * unbounded), mirroring the workflow's resolvePartitionKeyRange field
 * precedence.
 * @param {Object|null} partitionInfo - Partition row.
 * @param {Object} [fallbackRange={}] - Fallback bounds.
 * @param {boolean} [compositeOverride=false] - Force composite tuple decoding.
 * @return {{start: *, end: *}} Key range.
 */
function resolvePartitionRowKeyRange(
  partitionInfo,
  fallbackRange = {},
  compositeOverride = false,
) {
  const keyType = readBoundaryField(
    partitionInfo,
    PARTITION_KEY_FIELD.TYPE_SNAKE,
    PARTITION_KEY_FIELD.TYPE_CAMEL,
    null,
  );
  const composite = compositeOverride || isCompositeBoundaryType(keyType);
  const rawStart = readBoundaryField(
    partitionInfo,
    PARTITION_KEY_FIELD.START_SNAKE,
    PARTITION_KEY_FIELD.START_CAMEL,
    fallbackRange.start,
  );
  const rawEnd = readBoundaryField(
    partitionInfo,
    PARTITION_KEY_FIELD.END_SNAKE,
    PARTITION_KEY_FIELD.END_CAMEL,
    fallbackRange.end,
  );
  return {
    start: decodeBoundaryForOverlap(rawStart, composite),
    end: decodeBoundaryForOverlap(rawEnd, composite),
  };
}

/**
 * Resolve the source partition ids one persisted transition covers.
 * @param {Object} metadata - Persisted transition metadata.
 * @return {string[]} Source partition ids.
 */
function resolveTransitionSourcePartitionIds(metadata) {
  const sourcePartitionId = String(
    metadata[PARTITION_TRANSITION_METADATA_FIELD.SOURCE_PARTITION_ID] || '',
  );
  const sourcePartitionIds =
    metadata[PARTITION_TRANSITION_METADATA_FIELD.SOURCE_PARTITION_IDS];
  return [
    ...(sourcePartitionId ? [sourcePartitionId] : []),
    ...(Array.isArray(sourcePartitionIds) ?
      sourcePartitionIds.map((partitionId) => String(partitionId || '')) :
      []),
  ].filter((partitionId) => partitionId.length > 0);
}

/**
 * Resolve the durable key ranges a persisted in-flight transition
 * covers: the source partition ranges (re-resolved against the
 * authoritative partitions rows, with the persisted snapshot range as
 * fallback), and — for a split whose splitKey is already persisted —
 * the planned target child ranges.
 * @param {Object} transition - Parsed {state, metadata} transition.
 * @param {Function} getPartitionInfo - Durable partition row lookup.
 * @return {Array<{start: *, end: *}>} Covered key ranges.
 */
function resolvePersistedTransitionKeyRanges(
  transition,
  getPartitionInfo,
  tableInfo = null,
) {
  const metadata = transition?.metadata &&
      typeof transition.metadata === LOCAL_STR_OBJECT ?
    transition.metadata :
    {};
  const composite = isCompositeTransitionMetadata(metadata, tableInfo);
  const lookupPartitionInfo = typeof getPartitionInfo ===
    LOCAL_STR_FUNCTION ?
    getPartitionInfo :
    () => null;
  const snapshotRanges =
    metadata[PARTITION_TRANSITION_METADATA_FIELD.TOPOLOGY_SNAPSHOT]
      ?.sourcePartitionKeyRanges || {};
  const ranges = resolveTransitionSourcePartitionIds(metadata).map(
    (partitionId) => resolvePartitionRowKeyRange(
      lookupPartitionInfo(partitionId),
      snapshotRanges[partitionId] || {},
      composite,
    ),
  );

  const rawSplitKey =
    metadata[PARTITION_TRANSITION_METADATA_FIELD.SPLIT_KEY];
  if (rawSplitKey !== undefined && rawSplitKey !== null && ranges.length > 0) {
    // A split's target children partition the source range at splitKey;
    // persist them explicitly so the durable row alone proves which key
    // ranges the in-flight transition covers.
    const splitKey = decodeBoundaryForOverlap(rawSplitKey, composite);
    const sourceRange = ranges[0];
    ranges.push({start: sourceRange.start, end: splitKey});
    ranges.push({start: splitKey, end: sourceRange.end});
  }
  return ranges;
}

/**
 * Resolve whether one persisted transition is ineligible as a conflict
 * witness (unparseable, retryable, or the registering workflow's own
 * row — a retry never self-conflicts).
 * @param {Object|null} transition - Parsed transition or null.
 * @param {string} registeringWorkflowId - Registering workflow id.
 * @return {boolean}
 */
function isIneligibleConflictTransition(
  transition,
  registeringWorkflowId,
  nowMs = null,
  candidateSourcePartitionIds = null,
) {
  if (!transition || transition.state === PARTITION_TRANSITION_STATE.FAILED) {
    return true;
  }
  if (!doesTransitionOwnCandidateSources(transition, candidateSourcePartitionIds)) {
    return false;
  }
  if (isRetryableManagedSplitTransition(transition, nowMs)) {
    return true;
  }
  const transitionWorkflowId = String(
    transition.metadata?.[
      PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ID
    ] || '',
  );
  return transitionWorkflowId.length > 0 &&
    transitionWorkflowId === registeringWorkflowId;
}

/**
 * Resolve the persisted key ranges one transition covers, failing
 * closed to the full key space when no range can be resolved.
 * @param {Object} transition - Parsed transition.
 * @param {Function} getPartitionInfo - Durable partition row lookup.
 * @return {Array<{start: *, end: *}>} Covered key ranges.
 */
function resolveConflictWitnessRanges(transition, getPartitionInfo, tableInfo = null) {
  const persistedRanges = resolvePersistedTransitionKeyRanges(
    transition,
    getPartitionInfo,
    tableInfo,
  );
  if (persistedRanges.length === 0) {
    // Fail closed: a persisted in-flight transition whose key ranges
    // cannot be resolved is treated as covering the full key space.
    return [{start: null, end: null}];
  }
  return persistedRanges;
}

const TABLE_ROW_FIELD = Object.freeze({
  TABLE_ID: 'table_id',
  TABLE_ID_CAMEL: 'tableId',
  TABLE_NAME: 'table_name',
  TABLE_NAME_CAMEL: 'tableName',
});

function readDefinedField(record, snakeKey, camelKey) {
  if (!record || typeof record !== LOCAL_STR_OBJECT) {
    return '';
  }
  if (record[snakeKey] !== undefined && record[snakeKey] !== null) {
    return String(record[snakeKey]);
  }
  if (record[camelKey] !== undefined && record[camelKey] !== null) {
    return String(record[camelKey]);
  }
  return '';
}

function decodeTableRowIdentity(tableInfo) {
  return {
    tableId: readDefinedField(
      tableInfo,
      TABLE_ROW_FIELD.TABLE_ID,
      TABLE_ROW_FIELD.TABLE_ID_CAMEL,
    ),
    tableName: readDefinedField(
      tableInfo,
      TABLE_ROW_FIELD.TABLE_NAME,
      TABLE_ROW_FIELD.TABLE_NAME_CAMEL,
    ),
  };
}

function isDifferentTableTransitionRow(tableInfo, targetTableId) {
  if (!targetTableId) {
    return false;
  }
  const {tableId, tableName} = decodeTableRowIdentity(tableInfo);
  if (!tableId && !tableName) {
    return false;
  }
  return tableId !== targetTableId && tableName !== targetTableId;
}

function overlapsAnyCandidateRange(persistedRanges, candidateRanges) {
  return persistedRanges.some((persistedRange) => {
    const persistedKeyRange = KeyRange.fromObject(persistedRange);
    return candidateRanges.some((candidateRange) =>
      candidateRange.overlaps(persistedKeyRange));
  });
}

function buildTransitionConflictDescriptor(tableInfo, transition) {
  const {tableId} = decodeTableRowIdentity(tableInfo);
  return {
    conflictingTableId: tableId,
    conflictingWorkflowId: String(
      transition.metadata?.[
        PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ID
      ] || '',
    ),
    conflictingState: String(transition.state || ''),
  };
}

/**
 * Check one persisted table row's transition against the candidate
 * ranges. Returns the conflict descriptor or null.
 * @param {Object} tableInfo - Durable tables row.
 * @param {Object} options - Guard options (see
 *   findPersistedTransitionOverlap).
 * @param {Array<KeyRange>} candidateRanges - Candidate key ranges.
 * @return {Object|null} Conflict descriptor or null.
 */
function checkTableInfoTransitionOverlap(
  tableInfo,
  options,
  candidateRanges,
) {
  const targetTableId = options.tableId ? String(options.tableId) : '';
  if (isDifferentTableTransitionRow(tableInfo, targetTableId)) {
    return null;
  }
  const transition = options.parsePartitionTransition(tableInfo);
  const workflowId = options.workflowId ? String(options.workflowId) : '';
  const candidateSourcePartitionIds = Array.isArray(options.sourcePartitionIds) ?
    options.sourcePartitionIds :
    null;
  if (isIneligibleConflictTransition(
    transition,
    workflowId,
    options.nowMs ?? null,
    candidateSourcePartitionIds,
  )) {
    return null;
  }
  const persistedRanges = resolveConflictWitnessRanges(
    transition,
    options.getPartitionInfo,
    tableInfo,
  );
  if (!overlapsAnyCandidateRange(persistedRanges, candidateRanges)) {
    return null;
  }
  return buildTransitionConflictDescriptor(tableInfo, transition);
}

/**
 * Check one candidate range list against the durable in-flight
 * transition rows. Returns the first overlapping persisted transition
 * conflict, or null when every candidate range is clear.
 * @param {Object} options
 * @param {Array<{start: *, end: *}>} options.candidateRanges - Ranges
 *   the new transition would cover.
 * @param {string} options.tableId - Registering table.
 * @param {string} options.workflowId - Registering workflow id (a
 *   retry of the same persisted transition is not a self-conflict).
 * @param {Function} options.listTableInfos - Durable tables row list.
 * @param {Function} options.parsePartitionTransition - Transition row
 *   parser.
 * @param {Function} options.getPartitionInfo - Durable partition row
 *   lookup.
 * @return {Object|null} {conflictingTableId, conflictingWorkflowId,
 *   conflictingState} or null.
 */
function findPersistedTransitionOverlap(options) {
  if (typeof options.listTableInfos !== LOCAL_STR_FUNCTION ||
      typeof options.parsePartitionTransition !== LOCAL_STR_FUNCTION) {
    return null;
  }
  const candidateRanges = (Array.isArray(options.candidateRanges) ?
    options.candidateRanges :
    []
  ).map((range) => KeyRange.fromObject(range));

  for (const tableInfo of options.listTableInfos() || []) {
    const conflict = checkTableInfoTransitionOverlap(
      tableInfo,
      options,
      candidateRanges,
    );
    if (conflict) {
      return conflict;
    }
  }
  return null;
}

function isTableRowActiveTransitionConflict(tableInfo, context) {
  if (isDifferentTableTransitionRow(tableInfo, context.targetTableId)) {
    return false;
  }
  const transition = context.parsePartitionTransition(tableInfo);
  return !isIneligibleConflictTransition(
    transition,
    context.registeringWorkflowId,
    context.nowMs,
    context.candidateSourcePartitionIds,
  );
}

/**
 * Check whether any durable tables row for the same table carries an
 * active (non-retryable, non-self) transition. Because `tables` has a
 * single `partition_transition` column per `table_id`, at most one
 * active transition can be persisted per table at a time.
 * @param {Object} options
 * @return {boolean}
 */
function hasActiveSameTableTransition(options) {
  if (!options?.listTableInfos || !options?.parsePartitionTransition) {
    return false;
  }
  const context = {
    targetTableId: options.tableId ? String(options.tableId) : '',
    registeringWorkflowId: options.workflowId ? String(options.workflowId) : '',
    nowMs: options.nowMs ?? null,
    candidateSourcePartitionIds: Array.isArray(options.sourcePartitionIds) ?
      options.sourcePartitionIds :
      null,
    parsePartitionTransition: options.parsePartitionTransition,
  };
  return (options.listTableInfos() || []).some((tableInfo) =>
    isTableRowActiveTransitionConflict(tableInfo, context));
}

/**
 * Run the durable overlap guard for one candidate source range and
 * throw the qualified refusal on a conflict. When the registering
 * workflow id is null (same-table admission) or another active
 * transition is already persisted on the same table, a clear overlap
 * guard keeps the plain already-in-progress refusal.
 * @param {Object} owner - Workflow owner (durable-row lookups, logger).
 * @param {Object} partitionInfo - Source partition row.
 * @param {Object} options - {partitionId?, tableId, workflowId}.
 * @return {void}
 */
function assertSplitOverlapRefusal(owner, partitionInfo, options) {
  const sourcePartitionId = resolvePartitionInfoId(
    options.partitionId ?? partitionInfo,
  );
  if (!sourcePartitionId) {
    throw new Error(QUERY_ERROR_MSG.TABLE_SPLIT_ALREADY_IN_PROGRESS);
  }
  const guardOptions = {
    candidateRanges: [resolvePartitionRowKeyRange(partitionInfo)],
    sourcePartitionIds: [sourcePartitionId],
    tableId: options.tableId,
    workflowId: options.workflowId,
    listTableInfos: owner.listTableInfos,
    parsePartitionTransition: owner.parsePartitionTransition,
    getPartitionInfo: owner.getPartitionInfo,
    nowMs: owner.now(),
  };
  const persistedOverlap = findPersistedTransitionOverlap(guardOptions);
  if (!persistedOverlap) {
    if (options.workflowId === null ||
        hasActiveSameTableTransition(guardOptions)) {
      throw new Error(QUERY_ERROR_MSG.TABLE_SPLIT_ALREADY_IN_PROGRESS);
    }
    return;
  }
  if (options.workflowId !== null) {
    owner.logger.info(MANAGED_SPLIT_LOG_MSG.OVERLAP_REFUSED, {
      partitionId: options.partitionId,
      tableId: options.tableId,
      workflowId: options.workflowId,
      conflictingWorkflowId: persistedOverlap.conflictingWorkflowId,
      conflictingState: persistedOverlap.conflictingState,
    });
  }
  throw new Error(
    QUERY_ERROR_MSG.TABLE_SPLIT_ALREADY_IN_PROGRESS +
    QUERY_ERROR_MSG.TABLE_SPLIT_OVERLAPPING_TRANSITION_SUFFIX,
  );
}

/**
 * Assert no non-retryable in-flight transition blocks this split.
 * F23 overlap qualification: when the candidate split's source key
 * range overlaps a persisted in-flight transition's ranges, the
 * refusal carries the overlap suffix; a non-overlapping in-flight
 * transition keeps the plain refusal.
 * @param {Object} owner - Workflow owner (durable-row lookups).
 * @param {Object} options - {partitionInfo, tableId, existingTransition}.
 * @return {void}
 */
function assertSplitTransitionAdmissionClear(owner, options) {
  const existingTransition = options.existingTransition;
  if (!existingTransition ||
      existingTransition.state === PARTITION_TRANSITION_STATE.FAILED) {
    return;
  }
  const sameSourcePartition = doesSplitTransitionMatchSourcePartition(
    existingTransition,
    options.partitionInfo,
  );
  if (sameSourcePartition && owner.isRetryableAdmissionState(existingTransition)) {
    return;
  }
  assertSplitOverlapRefusal(owner, options.partitionInfo, {
    partitionId: resolvePartitionInfoId(options.partitionInfo),
    tableId: options.tableId,
    workflowId: null,
  });
}

/**
 * Assert no non-retryable or foreign-source transition blocks this merge.
 * A merge may only resume a retryable transition owned by the exact same
 * source partition pair; another partition's split or merge transition is
 * refused cleanly so it can never be hijacked.
 * @param {Object} owner - Workflow owner (durable-row lookups).
 * @param {Object} options - {sourcePartitionIds, leftRange, rightRange,
 *   tableId, existingTransition}.
 * @return {void}
 */
function assertMergeTransitionAdmissionClear(owner, options) {
  const existingTransition = options.existingTransition;
  if (!existingTransition ||
      existingTransition.state === PARTITION_TRANSITION_STATE.FAILED) {
    return;
  }
  const sameSources = doesMergeTransitionMatchSourcePartitions(
    existingTransition,
    options.sourcePartitionIds,
  );
  if (sameSources && owner.isRetryableAdmissionState(existingTransition)) {
    return;
  }
  const overlap = findPersistedTransitionOverlap({
    candidateRanges: [options.leftRange, options.rightRange],
    sourcePartitionIds: options.sourcePartitionIds,
    tableId: options.tableId,
    workflowId: null,
    listTableInfos: owner.listTableInfos,
    parsePartitionTransition: owner.parsePartitionTransition,
    getPartitionInfo: owner.getPartitionInfo,
    nowMs: owner.now(),
  });
  throw new Error(
    MANAGED_MERGE_ERROR_MSG.ALREADY_IN_PROGRESS +
    (overlap ? MANAGED_MERGE_ERROR_MSG.OVERLAPPING_TRANSITION_SUFFIX : ''),
  );
}

/**
 * Durable overlap guard (F23) at split registration: refuse when the
 * source key range overlaps an already-persisted in-flight
 * transition's ranges.
 * @param {Object} owner - Workflow owner (durable-row lookups, logger).
 * @param {Object} options - {partitionInfo, partitionId, tableId,
 *   workflowId}.
 * @return {void}
 */
function assertSplitRegistrationOverlapGuardClear(owner, options) {
  assertSplitOverlapRefusal(owner, options.partitionInfo, options);
}

/**
 * Durable overlap guard (F23) at merge registration: refuse when
 * either source key range overlaps an already-persisted in-flight
 * transition's ranges, or with the plain already-in-progress refusal
 * when a non-overlapping transition is active on the same table.
 * @param {Object} owner - Workflow owner (durable-row lookups, logger).
 * @param {Object} options - {sourcePartitionIds, tableId, workflowId,
 *   leftRange, rightRange}.
 * @return {void}
 */
function assertMergeRegistrationOverlapGuardClear(owner, options) {
  const normalizedSourceIds = normalizePartitionIdList(
    options.sourcePartitionIds,
  );
  if (normalizedSourceIds.length < 2) {
    throw new Error(MANAGED_MERGE_ERROR_MSG.ALREADY_IN_PROGRESS);
  }
  const guardOptions = {
    candidateRanges: [options.leftRange, options.rightRange],
    sourcePartitionIds: normalizedSourceIds,
    tableId: options.tableId,
    workflowId: options.workflowId,
    listTableInfos: owner.listTableInfos,
    parsePartitionTransition: owner.parsePartitionTransition,
    getPartitionInfo: owner.getPartitionInfo,
    nowMs: owner.now(),
  };
  const persistedOverlap = findPersistedTransitionOverlap(guardOptions);
  if (!persistedOverlap) {
    if (hasActiveSameTableTransition(guardOptions)) {
      throw new Error(MANAGED_MERGE_ERROR_MSG.ALREADY_IN_PROGRESS);
    }
    return;
  }
  owner.logger.info(MANAGED_MERGE_LOG_MSG.OVERLAP_REFUSED, {
    sourcePartitionIds: options.sourcePartitionIds,
    tableId: options.tableId,
    workflowId: options.workflowId,
    conflictingWorkflowId: persistedOverlap.conflictingWorkflowId,
    conflictingState: persistedOverlap.conflictingState,
  });
  throw new Error(
    MANAGED_MERGE_ERROR_MSG.ALREADY_IN_PROGRESS +
    MANAGED_MERGE_ERROR_MSG.OVERLAPPING_TRANSITION_SUFFIX,
  );
}

export {
  assertMergeRegistrationOverlapGuardClear,
  assertMergeTransitionAdmissionClear,
  assertSplitRegistrationOverlapGuardClear,
  assertSplitTransitionAdmissionClear,
  doesMergeTransitionMatchSourcePartitions,
  doesSplitTransitionMatchSourcePartition,
  findPersistedTransitionOverlap,
  resolvePartitionRowKeyRange,
};
