import {provePlacementFounders} from './partition-placement-founder-proof.js';
import {buildGrowthPromotionCohort, readGrowthPromotionCohortFromRow} from
  '../rebalancer/growth-promotion-subject.js';
// Public entry: decidePlacementAdmission, decideHoldRelease, readPlacementCensus, isOccupyingCopy, LEDGER_PARTITION_ID.
// Required collaborators: PartitionService SQLite db connection inside apply transaction (replica_operations-p1).
// Durable authority / commit point: replica_operations rows in SQLite read and mutated inside applyPlacementCommand's SQLite transaction.
// Permitted post-commit work: none; returns frozen decision results and row images to applyPlacementCommand.
// Recovery / wake entry: readPlacementCensus re-reads durable replica_operations rows on leader start and pass evaluation.
// Representative production tests: test/partition/placement-admission-apply.test.js, test/convergence/dt-placement-owner-formation-drain.test.js.
import {SYSTEM_TABLE_NAME} from '../bootstrap/system-table-schemas-constants.js';
import {classifySystemPartition, SYSTEM_PARTITION_CLASS} from
  '../bootstrap/system-partition-classification.js';
import {UNIFIED_SERVICE_TYPE} from '../constants/unified-service-lifecycle.js';
import {WORKFLOW_STEP} from '../constants/workflow.js';
import {genesisStamp} from '../raft/raft-committed-membership-stamp.js';
import {OPERATION_METADATA_KEY, OperationType, ReplicaStatus} from
  '../rebalancer/replica-operation-progress.js';
import {
  createOperationAt, getOperationMetadataValue,
  readOriginalCreateBootstrapMembership, readOriginalCreatePlacementAdmission,
} from '../rebalancer/replica-status.js';
import {memoizedParseStepsHistoryString} from '../rebalancer/steps-history-parse-memo.js';
import {isGenesisFoundingCreateOperation, ReplicaOperationField} from
  '../rebalancer/replica-operation-constants.js';
import {COPY_PHASE_WORKFLOW_STEPS, INCOMPLETE_OPERATION_CANDIDATE_WORKFLOW_STEPS,
  isIncompleteOperationRowStep} from '../rebalancer/replica-operation-step-policy.js';
import {buildCanonicalReplicaOperationRow} from
  '../rebalancer/replica-operation-repository-mutation-row-methods.js';
import {buildRuntimeServiceTargetClaimKey} from
  '../rebalancer/runtime-service-replica-identity.js';
import {PLACEMENT_DISPATCH_HOLD, PLACEMENT_MOVE_TYPE, PLACEMENT_OUTCOME,
  PLACEMENT_REFUSAL as REFUSAL, PLACEMENT_TRANSITION_KIND as KIND} from
  '../rebalancer/replica-placement-owner-constants.js';
import {
  RUNTIME_CONCURRENT_ADD_POLICY, RUNTIME_CONCURRENT_ADD_POLICY_DISJOINT_HOST,
  RUNTIME_TARGET_CLAIMS, placementOperationIdOf, placementReplicaIdOf,
  runtimeTargetClaimsDigest,
} from './partition-placement-admission-identity.js';
import {sqliteConnectionState} from '../storage/sqlite-connection-state.js';

const ENTITY_ADMISSION_STATE = Object.freeze({CLEAR: 'clear', REFUSED: 'refused'});
const ENTITY_CLEAR = Object.freeze({state: ENTITY_ADMISSION_STATE.CLEAR});
const TABLE = SYSTEM_TABLE_NAME.REPLICA_OPERATIONS;
const SQL_PARAMETER = '?';
const SQL_LIST_SEPARATOR = ', ';
const LEDGER_PARTITION_ID = `${TABLE}-p1`;
const CENSUS_SQL = 'SELECT operation_id, type, partition_id, entity_type, entity_id, ' +
  'replica_id, source_replica_id, ' +
  'target_node_id, copy_source_node_id, target_claim_key, workflow_step, status, completed_at, ' +
  `steps_history FROM ${TABLE} WHERE workflow_step IN ` +
  `(${INCOMPLETE_OPERATION_CANDIDATE_WORKFLOW_STEPS.map(() => SQL_PARAMETER)
    .join(SQL_LIST_SEPARATOR)}) ` +
  'ORDER BY operation_id';
const CENSUS_STAMP_SQL = 'SELECT total_changes() AS tc, ' +
  '(SELECT data_version FROM pragma_data_version) AS dv, ' +
  '(SELECT schema_version FROM pragma_schema_version) AS sv';
const CLAIM_SQL = `SELECT operation_id FROM ${TABLE} WHERE target_claim_key = ?`;
const ROW_SQL = `SELECT * FROM ${TABLE} WHERE operation_id = ?`;
const RELEASE_SQL = `UPDATE ${TABLE} SET steps_history = ?, updated_at = ? ` +
  'WHERE operation_id = ?';
const COPY_TYPES = Object.freeze(new Set([OperationType.ADD, OperationType.REPLACE]));
const PLACEMENT_CENSUS_FACT = 'placement-admission-census';
const PLACEMENT_CENSUS_ROW_MEMO = 'placement-admission-census-rows';
const CENSUS_ROW_COMPARE_COLUMNS = Object.freeze([
  'type', 'partition_id', 'entity_type', 'entity_id',
  'replica_id', 'source_replica_id', 'target_node_id',
  'copy_source_node_id', 'workflow_step', 'status',
  'completed_at', 'steps_history',
]);

function sameRawCensusRow(cached, row) {
  for (let index = 0; index < CENSUS_ROW_COMPARE_COLUMNS.length; index += 1) {
    const column = CENSUS_ROW_COMPARE_COLUMNS[index];
    if (cached[column] !== row[column]) return false;
  }
  return true;
}

function memoizedCensusRowOf(rowMemo, row) {
  if (rowMemo === null) return censusRowOf(row);
  const key = row.operation_id;
  const cached = rowMemo.get(key);
  if (cached !== undefined && sameRawCensusRow(cached.raw, row)) {
    return cached.derived;
  }
  const derived = censusRowOf(row);
  rowMemo.set(key, {raw: row, derived});
  return derived;
}

function parsedHistory(row) {
  return typeof row.steps_history === 'string' && row.steps_history.length > 0 ?
    memoizedParseStepsHistoryString(row.steps_history) : [];
}

function censusRowOf(row) {
  const history = parsedHistory(row);
  const growth = row.type === OperationType.GROWTH_PROMOTE;
  const unresolvedActiveGrowth = growth && row.workflow_step === WORKFLOW_STEP.ACTIVE &&
    (row.status !== ReplicaStatus.ACTIVE || !Number.isFinite(row.completed_at));
  const bootstrapMembership = readOriginalCreateBootstrapMembership(history);
  const founder = isGenesisFoundingCreateOperation({type: row.type,
    [ReplicaOperationField.BOOTSTRAP_MEMBERSHIP]: bootstrapMembership});
  return Object.freeze({operationId: row.operation_id, type: row.type,
    partitionId: row.partition_id, replicaId: row.replica_id, bootstrapMembership,
    entityType: row.entity_type, entityId: row.entity_id,
    targetNodeId: row.target_node_id, copySourceNodeId: row.copy_source_node_id,
    step: row.workflow_step, founder,
    incomplete: unresolvedActiveGrowth || isIncompleteOperationRowStep(row.type, row.workflow_step),
    dispatchHold: getOperationMetadataValue(history, OPERATION_METADATA_KEY.DISPATCH_HOLD),
    admission: readOriginalCreatePlacementAdmission(history),
    promoteReplicaIds: growth ?
      Object.freeze(readGrowthPromotionCohortFromRow(row, history)) : null});
}

/**
 * Every committed row at a step where it can be incomplete, in id order.
 * @param {Object} db - The partition's connection (inside the apply).
 * @return {Array<Object>} Frozen census rows.
 */
function retainedRepairCensusRead(operationId) {
  return {sql: `SELECT * FROM ${TABLE} WHERE operation_id = ? OR workflow_step IN ` +
    `(${INCOMPLETE_OPERATION_CANDIDATE_WORKFLOW_STEPS.map(() => SQL_PARAMETER)
      .join(SQL_LIST_SEPARATOR)}) ORDER BY operation_id`,
  params: [operationId, ...INCOMPLETE_OPERATION_CANDIDATE_WORKFLOW_STEPS]};
}

function queryPlacementCensusRows(statements) {
  const rowMemo = statements.retainedRowMemo(PLACEMENT_CENSUS_ROW_MEMO);
  const rawRows = statements.statement(CENSUS_SQL)
    .all(...INCOMPLETE_OPERATION_CANDIDATE_WORKFLOW_STEPS);
  const derived = new Array(rawRows.length);
  for (let index = 0; index < rawRows.length; index += 1) {
    derived[index] = memoizedCensusRowOf(rowMemo, rawRows[index]);
  }
  if (rowMemo !== null && rowMemo.size > rawRows.length) {
    const activeIds = new Set();
    for (let index = 0; index < rawRows.length; index += 1) {
      activeIds.add(rawRows[index].operation_id);
    }
    for (const key of rowMemo.keys()) {
      if (!activeIds.has(key)) rowMemo.delete(key);
    }
  }
  return Object.freeze(derived);
}

function readPlacementCensus(db) {
  const statements = sqliteConnectionState(db);
  if (db.open !== true) {
    return queryPlacementCensusRows(statements);
  }
  const stamp = statements.statement(CENSUS_STAMP_SQL).get();
  return statements.applicationStampedFact(
    PLACEMENT_CENSUS_FACT,
    stamp,
    () => queryPlacementCensusRows(statements),
  );
}

function refused(reason, detail = {}) {
  return Object.freeze({outcome: PLACEMENT_OUTCOME.REFUSED, reason, ...detail});
}

function idsOf(rows) {
  return Object.freeze(rows.map((row) => row.operationId));
}

// A copy occupies its copy source and its target while its durable step is
// in the copy phase. A founder ADD is not a copy (FOUND is exempt) and a
// REMOVE copies nothing.
function operationHoldsPlacementCopyCapacity(operation) {
  return isOccupyingCopy(censusRowOf(buildCanonicalReplicaOperationRow(
    operation, operation.ownerLeaseExpiresAt ?? null)));
}

function isOccupyingCopy(row) {
  return row.incomplete && COPY_TYPES.has(row.type) && !row.founder &&
    COPY_PHASE_WORKFLOW_STEPS.has(row.step) &&
    row.entityType === UNIFIED_SERVICE_TYPE.PARTITION;
}

function isOccupyingRuntimeActivation(row) {
  return row.incomplete && COPY_TYPES.has(row.type) &&
    row.entityType === UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE;
}

const FOUNDING_STATE = Object.freeze({
  UNFOUNDED: 'unfounded', FOUNDED: 'founded', SEED_FOUNDED: 'seed_founded',
});
const UNFOUNDED_ANSWER = Object.freeze({state: FOUNDING_STATE.UNFOUNDED, adoptable: false});
const SEED_FOUNDED_ANSWER = Object.freeze({state: FOUNDING_STATE.SEED_FOUNDED, adoptable: false});

function isLiveCensusRow(row) {
  return row.incomplete || row.step === WORKFLOW_STEP.ACTIVE;
}

function isLiveFounderOf(row, statement) {
  return row.founder && row.entityType === statement.entityType &&
    row.entityId === statement.entityId && isLiveCensusRow(row);
}

// The same liveness for one operation record: a founder generation whose operation is not live
// (reaped, superseded, removed) is not the generation the ledger answers for.
function isFounderOperationLive(operation) {
  return operation.workflowStep === WORKFLOW_STEP.ACTIVE ||
    isIncompleteOperationRowStep(operation.type, operation.workflowStep);
}

// The founding answer: the one derivation of whether an entity is founded.
// A static-catalog partition is founded by the seed; any other entity is
// founded while some founder row is incomplete or ACTIVE, and a set whose
// founders all reached a terminal step is unfounded. A founded answer is
// adoptable by the asked intent only when the live founders prove one
// complete generation of that intent; it then names that generation's entry.
function readFoundingAnswer(census, statement) {
  if (classifySystemPartition({partitionId: statement.partitionId})
    .partitionClass === SYSTEM_PARTITION_CLASS.BOOTSTRAP_CRITICAL) {
    return SEED_FOUNDED_ANSWER;
  }
  const live = census.filter((row) => isLiveFounderOf(row, statement));
  if (live.length === 0) return UNFOUNDED_ANSWER;
  const proof = provePlacementFounders(live, statement);
  return Object.freeze({state: FOUNDING_STATE.FOUNDED, adoptable: proof !== null,
    liveOperationIds: idsOf(live),
    liveFounderNodeIds: Object.freeze([...new Set(live.map((row) => row.targetNodeId)
      .filter(Boolean))]),
    foundingEntryId: proof?.entryId ?? null});
}

// The refusal a FOUND for the asked intent receives under this answer (null: admissible).
function refusalOfFoundingAnswer(answer, foundingIntentId) {
  if (answer.state === FOUNDING_STATE.SEED_FOUNDED) {
    return refused(REFUSAL.SYSTEM_PARTITION_SEED_FOUNDED);
  }
  if (answer.state === FOUNDING_STATE.UNFOUNDED) return null;
  return refused(REFUSAL.ALREADY_FOUNDED, {
    operationIds: answer.liveOperationIds,
    foundingIntentId: answer.adoptable ? foundingIntentId : null,
    foundingEntryId: answer.foundingEntryId,
  });
}

// Step 4 (FOUND only).
function foundingRefusal(statement, census) {
  return refusalOfFoundingAnswer(readFoundingAnswer(census, statement),
    statement.foundingIntentId);
}

// The wire form of "adoptable by this intent": the refusal names the asked
// intent only when the answer was adoptable (see foundingRefusal).
function isFoundingRefusalAdoptable(result, foundingIntentId) {
  return result?.outcome === PLACEMENT_OUTCOME.REFUSED &&
    result.reason === REFUSAL.ALREADY_FOUNDED && result.foundingIntentId === foundingIntentId;
}

// Step 7 (PLACEMENT copies only): occupancy over every committed copy-phase
// row; a row without copy_source_node_id counts against every source.
function readPlacementCopyOccupancy(statement, census) {
  const move = statement.moves[0];
  const copies = census.filter(isOccupyingCopy);
  const sourceOccupancy = copies.filter((row) => row.copySourceNodeId === null ||
    row.copySourceNodeId === move.copySourceNodeId).length;
  const targetOccupancy = copies.filter((row) =>
    row.targetNodeId === move.targetNodeId).length;
  return Object.freeze({copySourceNodeId: move.copySourceNodeId,
    sourceOccupancy, sourceLimit: statement.kSrcForClass,
    targetNodeId: move.targetNodeId, targetOccupancy, targetLimit: statement.kTgt});
}

// A CDC row for a live or just-finished copy can clear a retained capacity
// refusal. Scope belongs to the same canonical founder/copy classifier as apply.
function copyCapacityObservationAffects(statement, row) {
  const peer = censusRowOf(row);
  const move = statement.moves[0];
  return COPY_TYPES.has(peer.type) && !peer.founder &&
    peer.entityType === UNIFIED_SERVICE_TYPE.PARTITION &&
    (peer.copySourceNodeId === null || peer.copySourceNodeId === move.copySourceNodeId ||
      peer.targetNodeId === move.targetNodeId);
}

function readRuntimeServiceActivationOccupancy(statement, census) {
  const move = statement.moves[0];
  const activations = census.filter(isOccupyingRuntimeActivation);
  const targetOccupancy = activations.filter((row) =>
    row.targetNodeId === move.targetNodeId).length;
  return Object.freeze({
    targetNodeId: move.targetNodeId,
    targetOccupancy,
    targetLimit: statement.kTgt,
  });
}

function capacityRefusal(statement, census) {
  const move = statement.moves[0];
  if (!COPY_TYPES.has(move.type)) return null;
  if (statement.transitionKind === KIND.RUNTIME_SERVICE) {
    const occupancy = readRuntimeServiceActivationOccupancy(statement, census);
    return occupancy.targetOccupancy >= occupancy.targetLimit ?
      refused(REFUSAL.RUNTIME_TARGET_AT_CAPACITY, {occupancy}) : null;
  }
  if (statement.transitionKind !== KIND.PLACEMENT) return null;
  const occupancy = readPlacementCopyOccupancy(statement, census);
  if (occupancy.sourceOccupancy >= occupancy.sourceLimit) {
    return refused(REFUSAL.SOURCE_AT_CAPACITY, {occupancy});
  }
  return occupancy.targetOccupancy >= occupancy.targetLimit ?
    refused(REFUSAL.TARGET_AT_CAPACITY, {occupancy}) : null;
}

function runtimeServiceClaimKeyOf(statement, move, replicaId) {
  return statement.transitionKind === KIND.RUNTIME_SERVICE &&
    move.type !== OperationType.REMOVE ?
    buildRuntimeServiceTargetClaimKey(replicaId, statement.entityId) : null;
}

// A runtime-service target identity is claimed once, for ever.
function claimRefusal(db, statement) {
  const move = statement.moves[0];
  const claimKey = runtimeServiceClaimKeyOf(statement, move, move.replicaId);
  if (claimKey === null) return null;
  const holder = sqliteConnectionState(db).statement(CLAIM_SQL).get(claimKey);
  return holder === undefined ? null :
    refused(REFUSAL.TARGET_CLAIM_TAKEN, {operationIds: Object.freeze([holder.operation_id])});
}

function ledgerPartitionRefusal(command) {
  return command.partitionId === LEDGER_PARTITION_ID ? null :
    refused(REFUSAL.LEDGER_PARTITION_REQUIRED, {partitionId: command.partitionId,
      ledgerPartitionId: LEDGER_PARTITION_ID});
}

function entityRefused(result) {
  return {state: ENTITY_ADMISSION_STATE.REFUSED, result};
}

function isConcurrentIndependentRuntimeAdd(statement, entityRows) {
  if (statement.transitionKind !== KIND.RUNTIME_SERVICE ||
      statement.moves.length !== 1 ||
      statement.moves[0].type !== OperationType.ADD) {
    return false;
  }
  const [move] = statement.moves;
  if (!Object.hasOwn(move, RUNTIME_CONCURRENT_ADD_POLICY) ||
      move[RUNTIME_CONCURRENT_ADD_POLICY] !== RUNTIME_CONCURRENT_ADD_POLICY_DISJOINT_HOST) {
    return false;
  }
  const targetNodeId = move.targetNodeId;
  if (!targetNodeId) return false;
  return entityRows.every((row) =>
    row.type === OperationType.ADD &&
    Boolean(row.targetNodeId) &&
    row.targetNodeId !== targetNodeId,
  );
}

function entityAdmissionDecision(statement, census) {
  const entityRows = census.filter((row) => row.incomplete &&
    row.entityType === statement.entityType && row.entityId === statement.entityId);
  const ledgerRows = census.filter((row) => row.incomplete &&
    row.entityType === UNIFIED_SERVICE_TYPE.PARTITION &&
    row.entityId === LEDGER_PARTITION_ID);
  if (statement.transitionKind === KIND.FOUND) {
    const founded = foundingRefusal(statement, census);
    if (founded !== null) return entityRefused(founded);
  }
  if (statement.entityType === UNIFIED_SERVICE_TYPE.PARTITION &&
      statement.entityId === LEDGER_PARTITION_ID &&
      statement.dispatchHold !== PLACEMENT_DISPATCH_HOLD.LEDGER_AWAITING_COPY_IDLE) {
    const active = census.filter((row) => row.incomplete);
    if (active.length > 0) {
      return entityRefused(refused(REFUSAL.LEDGER_TRANSITION_UNRESOLVED,
        {operationIds: idsOf(active)}));
    }
  }
  if (entityRows.length > 0 && !isConcurrentIndependentRuntimeAdd(statement, entityRows)) {
    return entityRefused(refused(REFUSAL.PARTITION_BUSY, {operationIds: idsOf(entityRows)}));
  }
  if (ledgerRows.length > 0) {
    return entityRefused(refused(REFUSAL.LEDGER_TRANSITION_UNRESOLVED,
      {operationIds: idsOf(ledgerRows)}));
  }
  return ENTITY_CLEAR;
}

function placementContentionRefusal(statement, census) {
  const entity = entityAdmissionDecision(statement, census);
  return entity.state === ENTITY_ADMISSION_STATE.REFUSED ? entity.result :
    capacityRefusal(statement, census);
}

const TARGET_HISTORY_SQL = 'SELECT operation_id, type, target_node_id, replica_id, ' +
  'workflow_step, status, completed_at ' +
  `FROM ${TABLE} WHERE entity_type = ? AND entity_id = ? AND target_node_id = ?`;

function runtimeClaimsRefusal(db, statement) {
  const move = statement.moves[0];
  // Proposal ingress requires the condition. Replay of a historical log
  // entry must still evaluate exactly the conditions in its committed bytes.
  if (statement.transitionKind !== KIND.RUNTIME_SERVICE || move.type !== OperationType.ADD ||
      !Object.hasOwn(statement.positions, RUNTIME_TARGET_CLAIMS)) return null;
  const rows = sqliteConnectionState(db).statement(TARGET_HISTORY_SQL)
    .all(statement.entityType, statement.entityId, move.targetNodeId);
  return runtimeTargetClaimsDigest(statement.entityId, move.targetNodeId, rows) ===
    statement.positions[RUNTIME_TARGET_CLAIMS] ? null : refused(REFUSAL.RUNTIME_CLAIMS_CHANGED);
}

function admissionRefusal(db, statement, census) {
  return placementContentionRefusal(statement, census) ?? runtimeClaimsRefusal(db, statement) ??
    claimRefusal(db, statement);
}

function admissionMetadataOf(command, statement, move) {
  return Object.freeze({entryId: command.entryId,
    transitionKind: statement.transitionKind, placementClass: statement.placementClass,
    repair: statement.repair, formationLatchEpoch: statement.formationLatchEpoch,
    foundingIntentId: statement.foundingIntentId,
    ...(move.voterRetirement === undefined ? {} : {voterRetirement: move.voterRetirement}),
    ...(move.learnerRetirement === undefined ? {} : {learnerRetirement: move.learnerRetirement})});
}

function promoteReplicaIdsOf(move) {
  if (move.type === PLACEMENT_MOVE_TYPE.GROWTH_PROMOTE) {
    return Object.freeze(buildGrowthPromotionCohort(move.replicaId, move.sourceReplicaId));
  }
  return move.type === PLACEMENT_MOVE_TYPE.PROMOTE ? Object.freeze([move.replicaId]) : null;
}

function operationOf(command, statement, move, identity) {
  const operation = createOperationAt({operationId: identity.operationId,
    type: move.type, partitionId: statement.partitionId,
    sourceNodeId: statement.sourceNodeId, targetNodeId: move.targetNodeId,
    replicaId: identity.replicaId, sourceReplicaId: move.sourceReplicaId,
    membershipPublicationEpoch: statement.membershipPublicationEpoch,
    targetNodeBootIncarnation: move.targetNodeBootIncarnation,
    targetNodeStorageIncarnation: move.targetNodeStorageIncarnation},
  command.proposedAt);
  operation.entityType = statement.entityType;
  operation.entityId = statement.entityId;
  operation.membershipPublicationEpoch = statement.membershipPublicationEpoch;
  operation.targetClaimKey = runtimeServiceClaimKeyOf(statement, move,
    identity.replicaId);
  const first = operation.stepsHistory[0];
  first[OPERATION_METADATA_KEY.PLACEMENT_ADMISSION] =
    admissionMetadataOf(command, statement, move);
  if (statement.dispatchHold !== null) {
    first[OPERATION_METADATA_KEY.DISPATCH_HOLD] = statement.dispatchHold;
  }
  // A runtime-service cure REMOVE's precondition, where every REMOVE reads it.
  const removePrecondition =
    move[ReplicaOperationField.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION];
  if (removePrecondition !== undefined) {
    first[OPERATION_METADATA_KEY.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION] = removePrecondition;
  }
  const promoteIds = promoteReplicaIdsOf(move);
  if (promoteIds !== null) {
    operation.sourceReplicaId = move.sourceReplicaId;
    first.promoteReplicaIds = promoteIds;
    const expectedBaseConfig = move[ReplicaOperationField.EXPECTED_BASE_CONFIG];
    if (typeof expectedBaseConfig === 'string' && expectedBaseConfig.length > 0) {
      operation[ReplicaOperationField.EXPECTED_BASE_CONFIG] = expectedBaseConfig;
      first[ReplicaOperationField.EXPECTED_BASE_CONFIG] = expectedBaseConfig;
    }
  }
  return operation;
}

// A founding set opens its group from the GENESIS stamp of exactly its
// founders, minted here from the identities this apply derives; the rows
// wait for the provisioner's topology release as every founding create does.
function stampFoundingSet(operations) {
  const replicaIds = operations.map((operation) => operation.replicaId);
  const stamp = genesisStamp(replicaIds, Object.fromEntries(operations.map(
    (operation) => [operation.replicaId, operation.targetNodeId])));
  for (const operation of operations) {
    const first = operation.stepsHistory[0];
    first[OPERATION_METADATA_KEY.REPLICA_IDS] = replicaIds;
    first[OPERATION_METADATA_KEY.BOOTSTRAP_MEMBERSHIP] = stamp;
    first[OPERATION_METADATA_KEY.BOOTSTRAP_TOPOLOGY_DISPATCH_DEFERRED] = true;
    operation[ReplicaOperationField.BOOTSTRAP_MEMBERSHIP] = stamp;
  }
}

function insertRow(db, row) {
  const columns = Object.keys(row);
  sqliteConnectionState(db).statement(
    `INSERT INTO ${TABLE} (${columns.join(SQL_LIST_SEPARATOR)}) VALUES ` +
      `(${columns.map(() => SQL_PARAMETER).join(SQL_LIST_SEPARATOR)})`,
  ).run(...columns.map((column) => row[column]));
}

/**
 * Steps 4-8 of PLACEMENT_ADMIT at this log position: a typed refusal, or
 * the admitted rows inserted (operation ids pl-<partitionId>-<index>-<n>).
 * @param {Object} db - The partition's connection (inside the apply).
 * @param {Object} committed - {command, statement, index}.
 * @return {Object} {result, rows}: the frozen typed result and the rows
 *   inserted (none for a refusal).
 */
function decidePlacementAdmission(db, {command, statement, index}) {
  const refusal = ledgerPartitionRefusal(command) ??
    admissionRefusal(db, statement, readPlacementCensus(db));
  if (refusal !== null) return {result: refusal, rows: []};
  const operations = statement.moves.map((move, ordinal) => {
    const operationId = placementOperationIdOf(statement.partitionId, index, ordinal);
    return operationOf(command, statement, move, {operationId,
      replicaId: move.replicaId === null ? placementReplicaIdOf(operationId) :
        move.replicaId});
  });
  if (statement.transitionKind === KIND.FOUND) stampFoundingSet(operations);
  const rows = operations.map((operation, ordinal) => Object.freeze({
    ...buildCanonicalReplicaOperationRow(operation, null),
    copy_source_node_id: statement.moves[ordinal].copySourceNodeId}));
  for (const row of rows) insertRow(db, row);
  return {result: Object.freeze({outcome: PLACEMENT_OUTCOME.ADMITTED,
    operationIds: Object.freeze(rows.map((row) => row.operation_id))}), rows};
}

// An engaged ledger hold: the move's row is incomplete and carries the
// LEDGER_AWAITING_COPY_IDLE dispatch hold. The hold is set only when the move
// is admitted (operationOf) and lifted only by a release; operation ids are
// minted from the admitting log index, so a lifted hold is never re-engaged
// under the same operation id by any owner.
function isEngagedLedgerHold(row) {
  return row !== undefined && row.incomplete &&
    row.dispatchHold === PLACEMENT_DISPATCH_HOLD.LEDGER_AWAITING_COPY_IDLE;
}

/**
 * Whether this store's committed ledger holds `operationId`'s dispatch hold
 * engaged (a read; the caller owns the transaction).
 * @param {Object} db - The ledger partition's connection.
 * @param {string} operationId - The held ledger move.
 * @return {boolean} True when the hold is engaged.
 */
function readEngagedLedgerHoldIn(db, operationId) {
  const row = sqliteConnectionState(db).statement(ROW_SQL).get(operationId);
  return row !== undefined && isEngagedLedgerHold(censusRowOf(row));
}

/**
 * PLACEMENT_RELEASE_HOLD at this log position: the engaged ledger move's
 * hold is lifted when no other copy-phase row exists; removal-phase rows
 * never delay it.
 * @param {Object} db - The partition's connection (inside the apply).
 * @param {Object} committed - {command, release}.
 * @return {Object} {result, rows}: the typed result and the changed row.
 */
function decideHoldRelease(db, {command, release}) {
  const wrongPartition = ledgerPartitionRefusal(command);
  if (wrongPartition !== null) return {result: wrongPartition, rows: []};
  const census = readPlacementCensus(db);
  const held = census.find((row) => row.operationId === release.operationId);
  if (!isEngagedLedgerHold(held)) {
    return {result: refused(REFUSAL.HOLD_NOT_HELD), rows: []};
  }
  const copying = census.filter((row) => row.operationId !== held.operationId &&
    isOccupyingCopy(row));
  if (copying.length > 0) {
    return {result: refused(REFUSAL.COPY_PHASE_NOT_IDLE,
      {operationIds: idsOf(copying)}), rows: []};
  }
  const statements = sqliteConnectionState(db);
  const row = statements.statement(ROW_SQL).get(held.operationId);
  const history = JSON.parse(row.steps_history);
  delete history[0][OPERATION_METADATA_KEY.DISPATCH_HOLD];
  statements.statement(RELEASE_SQL).run(JSON.stringify(history), command.proposedAt,
    held.operationId);
  return {result: Object.freeze({outcome: PLACEMENT_OUTCOME.RELEASED,
    operationIds: Object.freeze([held.operationId])}),
  rows: [Object.freeze({...statements.statement(ROW_SQL).get(held.operationId)})]};
}

export {
  LEDGER_PARTITION_ID,
  admissionRefusal,
  entityAdmissionDecision,
  ENTITY_ADMISSION_STATE,
  decideHoldRelease,
  decidePlacementAdmission,
  isOccupyingCopy,
  readEngagedLedgerHoldIn,
  readPlacementCensus,
  readPlacementCopyOccupancy,
  operationHoldsPlacementCopyCapacity,
  copyCapacityObservationAffects,
  censusRowOf,
  FOUNDING_STATE,
  isFoundingRefusalAdoptable,
  isFounderOperationLive,
  readFoundingAnswer,
  refusalOfFoundingAnswer,
  retainedRepairCensusRead,
  placementContentionRefusal,
};
