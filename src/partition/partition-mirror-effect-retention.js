// Committed retention custody and retirement of
// committed statement mirror effects (_partition_statement_outcome_effects).

import {certifySourceTransactionExclusion, reopenAbortedSource} from
  './partition-source-transaction-exclusion.js';
import {isKnownSystemTable} from '../cache/cdc-table-policy.js';
import {materializeTypedRowSetObjects} from '../query/sql-value-codec.js';
import {sqliteConnectionState} from '../storage/sqlite-connection-state.js';
import {
  SOURCE_PIN_REFUSAL,
  PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL,
  MIRROR_CUSTODY_FORMAT,
  MIRROR_RELEASE_SQL,
  MIRROR_RETENTION_BARRIER_ENTRY_KEY,
  MIRROR_RETENTION_BARRIER_KIND,
  MIRROR_RETENTION_CUSTODY_ACTION,
  MIRROR_RETENTION_CUSTODY_COMMAND_ERROR,
} from './partition-committed-statement-outcome-constants.js';
import {
  PARTITION_TRANSITION_METADATA_FIELD,
} from './partition-constants.js';
import {
  PARTITION_COMMITTED_COMMAND_OUTCOME,
  PARTITION_SERVICE_EVENT,
  PARTITION_SERVICE_OPERATION,
} from './partition-service-constants.js';
import {decodeMirrorCustodyRow, decodeMirrorReplayRecord,
  canAssumeMirrorCustody, sameMirrorCustody, validMirrorCustody}
  from './partition-mirror-custody-codec.js';

const mirrorRetentionRaftHooks = {
  partitionWriteLeadershipRefusalOf: null,
  startPartitionRaftWriteCommit: null,
  sourceSnapshotBuildGrantIsCurrent: null,
};

function registerMirrorRetentionRaftHooks(hooks = {}) {
  Object.assign(mirrorRetentionRaftHooks, hooks);
}

const CUSTODY_ENTRY_ID_PREFIX = 'mirror-retention';
const MIRROR_RETENTION_CUSTODY_FACT = 'partition-mirror-retention-custody';
const COMPACTION_ZERO_INDEX = 0n;
const MIRROR_REPLAY_OPTIONAL_STRING_FIELDS = Object.freeze([
  'operationId', 'idempotencyKey', 'tableName', 'splitMirrorOrigin',
]);
// The exact fields of a pinned custody command, as
// buildMirrorRetentionCustodyCommand writes them; any other field is malformed.
const CUSTODY_COMMAND_FIELDS = Object.freeze(['type', 'entryId', 'partitionId', 'action',
  'custody', 'timestamp', 'proposedBy', 'proposedAt']);
const MIRROR_RETENTION_MESSAGE = Object.freeze({
  RELEASED_HANDLE_RETIREMENT_FAILED: 'Committed mirror release could not retire its local handle',
  PROPOSAL_UNAVAILABLE: 'Mirror retention custody proposal unavailable',
  COMMITMENT_UNCONFIRMED: 'Mirror retention custody commitment unconfirmed',
});

function isUserTableNameEligibleForMirror(tableName) {
  return typeof tableName === 'string' && tableName.length > 0 &&
    !isKnownSystemTable(tableName);
}

function buildCustodyFromMetadata(metadata, barrierIndex, family = null) {
  const meta = metadata || {};
  return {
    format: MIRROR_CUSTODY_FORMAT,
    barrierIndex,
    workflowId: meta[PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ID] ?? null,
    workflowAttempt: meta[PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ATTEMPT],
    workflowFenceToken:
      meta[PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_FENCE_TOKEN] ?? null,
    targetPartitionVersion:
      meta[PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_VERSION] ?? null,
    family,
  };
}

function partitionOwesDurableMirrorEffects(
  service, tableName = service?.tableName, logIndex = null,
) {
  if (!service?.db?.open || !isUserTableNameEligibleForMirror(tableName)) {
    return false;
  }
  const custody = readDurableMirrorRetentionCustodyIn(service.db);
  if (custody === null) return false;
  return logIndex === null || Number(logIndex) > custody.barrierIndex;
}

function capturedRowEffectsTableExistsIn(db) {
  const state = sqliteConnectionState(db);
  return state.committedFact(
    PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.TABLE,
    PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.TABLE,
    () => state
      .statement(PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.TABLE_EXISTS)
      .get(PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.TABLE) !== undefined,
  );
}

function normalizeCompactionFloor(throughLogIndex) {
  if (typeof throughLogIndex === 'bigint') {
    return throughLogIndex > COMPACTION_ZERO_INDEX ? throughLogIndex : COMPACTION_ZERO_INDEX;
  }
  if (typeof throughLogIndex === 'number' &&
      Number.isSafeInteger(throughLogIndex) && throughLogIndex > 0) {
    return BigInt(throughLogIndex);
  }
  return COMPACTION_ZERO_INDEX;
}

function ensureCapturedRowEffectsTableIn(db, state) {
  if (capturedRowEffectsTableExistsIn(db)) return;
  db.exec(PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.CREATE_TABLE);
  db.exec(PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.CREATE_LOG_INDEX_IDX);
  state.forgetFact(PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.TABLE,
    PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.TABLE);
}

function compactMirrorReplayCommand(command) {
  if (!command || typeof command !== 'object') return command;
  const compacted = {type: command.type, entryId: command.entryId, sql: command.sql};
  if (command.typedParams !== undefined && command.typedParams !== null) {
    compacted.typedParams = command.typedParams;
  } else if (Array.isArray(command.params)) {
    compacted.params = command.params;
  }
  for (const field of MIRROR_REPLAY_OPTIONAL_STRING_FIELDS) {
    const value = command[field];
    if (typeof value === 'string' && value.length > 0) compacted[field] = value;
  }
  return compacted;
}

function persistCapturedRowEffectsIn(
  service, state, entryKey, logIndex, mutationKind, typedEffects, command,
) {
  ensureCapturedRowEffectsTableIn(service.db, state);
  state.runNonApplication(
    PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.INSERT,
    entryKey,
    logIndex,
    typeof mutationKind === 'string' ? mutationKind : null,
    JSON.stringify({typedEffects, command: compactMirrorReplayCommand(command)}),
  );
}

// Outcome rows survive effect pruning. Only the range still owed by this
// checkpoint or replay cursor requires a matching retained effect.
export function assertMirrorReplayCoverageIn(db, watermark) {
  const effectsPresent = capturedRowEffectsTableExistsIn(db);
  const missing = db.prepare(effectsPresent ?
    PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.SELECT_FIRST_UNCOVERED_REQUIRED_OUTCOME_AFTER :
    PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.SELECT_FIRST_REQUIRED_OUTCOME_AFTER,
  ).get(watermark);
  if (missing) {
    throw Object.assign(new TypeError(`Missing retained mirror effect for ${missing.entry_key}`),
      {code: MIRROR_RETENTION_CUSTODY_COMMAND_ERROR.BYTES});
  }
}

function readMirrorReplayCommandsIn(db, watermark) {
  assertMirrorReplayCoverageIn(db, watermark);
  if (!capturedRowEffectsTableExistsIn(db)) return [];
  return sqliteConnectionState(db).statement(
    PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.SELECT_REPLAY_AFTER_LOG_INDEX,
  ).all(watermark).map((row) => ({
    index: row.log_index, command: decodeMirrorReplayRecord(row).command,
  }));
}

function pruneCompactedStatementOutcomeEffectsIn(db, compactedIndex) {
  if (!capturedRowEffectsTableExistsIn(db)) return;
  const exactCompacted = normalizeCompactionFloor(compactedIndex);
  if (exactCompacted <= COMPACTION_ZERO_INDEX) return;
  const custody = readDurableMirrorRetentionCustodyIn(db);
  const floor = custody !== null && BigInt(custody.barrierIndex) < exactCompacted ?
    BigInt(custody.barrierIndex) : exactCompacted;
  pruneEffectsThroughFloorIn(sqliteConnectionState(db), floor);
}

function readCapturedRowEffectsIn(db, entryKey) {
  if (!capturedRowEffectsTableExistsIn(db)) return null;
  const row = sqliteConnectionState(db)
    .statement(PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.SELECT_BY_ENTRY_KEY)
    .get(entryKey);
  if (typeof row?.typed_effects_json !== 'string') return null;
  return {
    mutationKind: typeof row.mutation_kind === 'string' ? row.mutation_kind : null,
    affectedRows: materializeTypedRowSetObjects(decodeMirrorReplayRecord(row).typedEffects),
  };
}

function loadDurableMirrorRetentionCustodyRow(db) {
  if (!capturedRowEffectsTableExistsIn(db)) return null;
  const row = sqliteConnectionState(db)
    .statement(PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.SELECT_BY_ENTRY_KEY)
    .get(MIRROR_RETENTION_BARRIER_ENTRY_KEY);
  return row ? Object.freeze(decodeMirrorCustodyRow(row)) : null;
}

function readDurableMirrorRetentionCustodyIn(db) {
  if (!db?.open) return null;
  return sqliteConnectionState(db).committedFact(
    MIRROR_RETENTION_CUSTODY_FACT,
    MIRROR_RETENTION_BARRIER_ENTRY_KEY,
    () => loadDurableMirrorRetentionCustodyRow(db),
  );
}

function writeDurableMirrorRetentionCustodyIn(service, state, custody) {
  ensureCapturedRowEffectsTableIn(service.db, state);
  state.runNonApplication(
    PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.UPSERT_RETENTION_BARRIER,
    MIRROR_RETENTION_BARRIER_ENTRY_KEY,
    MIRROR_RETENTION_BARRIER_KIND,
    JSON.stringify(custody),
  );
  state.forgetFact(MIRROR_RETENTION_CUSTODY_FACT, MIRROR_RETENTION_BARRIER_ENTRY_KEY);
}

function deleteDurableMirrorRetentionCustodyIn(service, state) {
  if (!service?.db?.open || !capturedRowEffectsTableExistsIn(service.db)) return;
  state.runNonApplication(
    PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.DELETE_BY_ENTRY_KEY,
    MIRROR_RETENTION_BARRIER_ENTRY_KEY,
  );
  state.forgetFact(MIRROR_RETENTION_CUSTODY_FACT, MIRROR_RETENTION_BARRIER_ENTRY_KEY);
}

function resolveActiveMirrorRetentionBarrierIndex(service) {
  return readDurableMirrorRetentionCustodyIn(service.db)?.barrierIndex ?? null;
}

function pruneEffectsThroughFloorIn(state, floorIndex) {
  if (floorIndex > 0) {
    state.runNonApplication(
      PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.DELETE_THROUGH_LOG_INDEX,
      floorIndex,
    );
  }
}

function reconcileCommittedStatementMirrorEffects(
  service, state, entryKey, index, result, command,
) {
  const custody = readDurableMirrorRetentionCustodyIn(service.db);
  if (custody === null || Number(index) <= custody.barrierIndex) return;
  persistCapturedRowEffectsIn(
    service, state, entryKey, index, result.mutationKind, result.typedEffects, command,
  );
}

export function isVersionedSourceCustodyAction(action) {
  return action === MIRROR_RETENTION_CUSTODY_ACTION.CERTIFY ||
    action === MIRROR_RETENTION_CUSTODY_ACTION.ABORT_RELEASE;
}

function isPinnedMirrorRetentionCustodyCommand(command) {
  if (!command || command.type !== PARTITION_SERVICE_OPERATION.MIRROR_RETENTION_CUSTODY) {
    return false;
  }
  if (typeof command.entryId !== 'string' || command.entryId.length === 0) return false;
  if (typeof command.partitionId !== 'string' || command.partitionId.length === 0) return false;
  if (!Object.values(MIRROR_RETENTION_CUSTODY_ACTION).includes(command.action)) {
    return false;
  }
  return hasCustodyCommandFields(command) && validMirrorCustody(command.custody);
}

function hasCustodyCommandFields(command) {
  return Object.keys(command).length === CUSTODY_COMMAND_FIELDS.length &&
    CUSTODY_COMMAND_FIELDS.every((field) => Object.hasOwn(command, field));
}

// One monotonically increasing release acknowledgement per source database.
// It crosses snapshot installation as application state. START may arrive
// after RELEASE when the workflow reply was lost before the source proposed.
function releasedMirrorAttemptIn(db, state) {
  if (!state.statement(PARTITION_STATEMENT_OUTCOME_EFFECTS_SQL.TABLE_EXISTS)
    .get(MIRROR_RELEASE_SQL.TABLE)) return 0;
  return state.statement(MIRROR_RELEASE_SQL.SELECT_ATTEMPT).get().attempt;
}

function recordMirrorReleaseIn(db, state, attempt) {
  db.exec(MIRROR_RELEASE_SQL.CREATE_TABLE);
  state.runNonApplication(MIRROR_RELEASE_SQL.RECORD_ATTEMPT, attempt);
}

// A custody command this replica does not apply: not in its pinned form, for
// another partition, or arriving on a closed database.
function isInapplicableCustodyCommand(service, command) {
  return !isPinnedMirrorRetentionCustodyCommand(command) ||
    command.partitionId !== service.partitionId ||
    !service.db?.open;
}

// Whether a pinned command acquires or releases the durable custody: an
// acquisition needs a newer attempt than the last release and an assumable
// holder; a release matches no holder, the same holder, or an older attempt.
function custodyCommandMatches(acquiring, custody, existing, released) {
  return acquiring ?
    custody.workflowAttempt > released && (!existing || canAssumeMirrorCustody(existing, custody)) :
    !existing || sameMirrorCustody(existing, custody) || custody.workflowAttempt <= released;
}

function applyMirrorCustodyReleaseIn(
  service, state, command, {custody, existing, index, released},
) {
  if (!(custody.workflowAttempt > released)) return;
  if (command.action === MIRROR_RETENTION_CUSTODY_ACTION.ABORT_RELEASE) {
    reopenAbortedSource(service, custody);
  }
  recordMirrorReleaseIn(service.db, state, custody.workflowAttempt);
  if (existing) {
    deleteDurableMirrorRetentionCustodyIn(service, state);
    pruneEffectsThroughFloorIn(state, index);
  }
}

function applyMirrorRetentionCustodyCommand(service, committed) {
  const {command, index} = committed;
  committed.afterCommit(() =>
    service.emit(PARTITION_SERVICE_EVENT.ENTRY_COMMITTED, {
      partitionId: service.partitionId,
      command,
    }),
  );
  if (isInapplicableCustodyCommand(service, command)) {
    committed.afterCommit(() => {
      if (command.proposedBy === service.replicaId) {
        service.resolveCommittedWrite(command.entryId, {
          success: false,
          partitionId: service.partitionId,
          logIndex: index,
        });
      }
    });
    return PARTITION_COMMITTED_COMMAND_OUTCOME.RECORDED_ONLY;
  }
  const state = sqliteConnectionState(service.db);
  const custody = command.custody;
  const existing = readDurableMirrorRetentionCustodyIn(service.db);
  const certifying = command.action === MIRROR_RETENTION_CUSTODY_ACTION.CERTIFY;
  const acquiring = certifying || command.action === MIRROR_RETENTION_CUSTODY_ACTION.PIN;
  const released = releasedMirrorAttemptIn(service.db, state);
  const authorized = custodyCommandMatches(acquiring, custody, existing, released);
  const certificate = authorized && certifying ?
    certifySourceTransactionExclusion(service, committed, existing) : null;
  const matches = authorized && !certificate?.reason;
  if (matches && acquiring) {
    // The first committed acquisition protects every subsequently owed effect:
    // with no durable custody yet the command's barrier, else the holder's.
    const barrierIndex = existing === null ? custody.barrierIndex : existing.barrierIndex;
    writeDurableMirrorRetentionCustodyIn(service, state, {...custody, barrierIndex});
    pruneEffectsThroughFloorIn(state, barrierIndex);
  } else if (matches && !acquiring) {
    applyMirrorCustodyReleaseIn(service, state, command, {custody, existing, index, released});
  }
  committed.afterCommit(() => {
    if (matches && service.db?.open) {
      readDurableMirrorRetentionCustodyIn(service.db);
    }
    if (matches && !acquiring) {
      // Every replica consumes the terminal release, including a former
      // leader whose local execution still appears in the topology census.
      void service.retireReleasedMirrorHandle(custody).catch((error) => service.logger.error(
        MIRROR_RETENTION_MESSAGE.RELEASED_HANDLE_RETIREMENT_FAILED,
        {partitionId: service.partitionId, error},
      ));
    }
    if (command.proposedBy === service.replicaId) {
      service.resolveCommittedWrite(command.entryId, {
        success: matches,
        ...(certificate ?? {}),
        partitionId: service.partitionId,
        logIndex: index,
      });
    }
  });
  return PARTITION_COMMITTED_COMMAND_OUTCOME.APPLIED;
}

let custodySequenceCounter = 0;

function canProposeReplicatedCustody(service) {
  const checkRefusal = mirrorRetentionRaftHooks.partitionWriteLeadershipRefusalOf;
  const startCommit = mirrorRetentionRaftHooks.startPartitionRaftWriteCommit;
  return Boolean(
    service?.raft &&
    Array.isArray(service.replicaIds) &&
    service.replicaIds.length > 0 &&
    typeof service.partitionId === 'string' &&
    service.partitionId.length > 0 &&
    checkRefusal &&
    startCommit &&
    checkRefusal(service) === null,
  );
}

function buildMirrorRetentionCustodyCommand(service, action, custody, nowMs) {
  custodySequenceCounter += 1;
  const workflowKey = custody.workflowId;
  const attemptKey = custody.workflowAttempt;
  const fenceKey = custody.workflowFenceToken;
  return Object.freeze({
    type: PARTITION_SERVICE_OPERATION.MIRROR_RETENTION_CUSTODY,
    entryId: `${CUSTODY_ENTRY_ID_PREFIX}:${service.partitionId}:${action}:` +
      `${workflowKey}:${attemptKey}:${fenceKey}:${custody.barrierIndex}:` +
      `${nowMs}:${custodySequenceCounter}`,
    partitionId: service.partitionId,
    action,
    custody,
    timestamp: service.hlcClock?.now?.()?.toString?.() ?? String(nowMs),
    proposedBy: service.replicaId ?? null,
    proposedAt: nowMs,
  });
}

function requireMirrorCustodyCommit(result) {
  if (result?.success !== true) {
    if (result?.reason && Object.values(SOURCE_PIN_REFUSAL).includes(result.reason)) {
      throw Object.assign(new Error(result.reason), {sourcePinRefusal: result.reason});
    }
    throw new Error(MIRROR_RETENTION_MESSAGE.COMMITMENT_UNCONFIRMED, {cause: result});
  }
}

async function proposeMirrorCustody(service, metadata, {family, barrierIndex}, action) {
  const custody = buildCustodyFromMetadata(metadata, barrierIndex, family);
  if (!validMirrorCustody(custody)) {
    throw Object.assign(new TypeError(MIRROR_RETENTION_CUSTODY_COMMAND_ERROR.BYTES),
      {code: MIRROR_RETENTION_CUSTODY_COMMAND_ERROR.BYTES});
  }
  if (!canProposeReplicatedCustody(service)) {
    throw new Error(MIRROR_RETENTION_MESSAGE.PROPOSAL_UNAVAILABLE);
  }
  if (isVersionedSourceCustodyAction(action) &&
      !mirrorRetentionRaftHooks.sourceSnapshotBuildGrantIsCurrent?.(service)) {
    throw Object.assign(new Error(SOURCE_PIN_REFUSAL.BUILD),
      {sourcePinRefusal: SOURCE_PIN_REFUSAL.BUILD});
  }
  const nowMs = service.timeSource?.now?.() ?? Date.now();
  const command = buildMirrorRetentionCustodyCommand(service, action, custody, nowMs);
  const result = await mirrorRetentionRaftHooks.startPartitionRaftWriteCommit(
    service,
    {entry: command, phaseTimings: null, applyStartMs: nowMs},
  );
  requireMirrorCustodyCommit(result);
  return Object.freeze({partitionId: service.partitionId, action, custody,
    logIndex: result.logIndex,
    ...(result.pinIndex ? {pinIndex: result.pinIndex, pinTerm: result.pinTerm} : {})});
}

function replicateSourceMirrorRetentionCustody(service, metadata, options) {
  return proposeMirrorCustody(service, metadata, options, MIRROR_RETENTION_CUSTODY_ACTION.CERTIFY);
}

function releaseSourceMirrorRetentionCustody(service, metadata, options) {
  return proposeMirrorCustody(service, metadata, options, options.reopenSource === true ?
    MIRROR_RETENTION_CUSTODY_ACTION.ABORT_RELEASE : MIRROR_RETENTION_CUSTODY_ACTION.RELEASE);
}

export {
  applyMirrorRetentionCustodyCommand,
  isPinnedMirrorRetentionCustodyCommand,
  partitionOwesDurableMirrorEffects,
  readCapturedRowEffectsIn,
  readMirrorReplayCommandsIn,
  pruneCompactedStatementOutcomeEffectsIn,
  readDurableMirrorRetentionCustodyIn,
  reconcileCommittedStatementMirrorEffects,
  registerMirrorRetentionRaftHooks,
  releaseSourceMirrorRetentionCustody,
  replicateSourceMirrorRetentionCustody,
  resolveActiveMirrorRetentionBarrierIndex,
};
