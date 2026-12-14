import {isDeepStrictEqual} from 'node:util';
import {COLUMN, TABLES} from '../constants/index.js';
import {UNIFIED_SERVICE_TYPE} from '../constants/unified-service-lifecycle.js';
import {PARTITION_CDC_COMMAND} from '../partition/partition-cdc-obligation-constants.js';
import {COPY_PHASE_WORKFLOW_STEPS} from './replica-operation-step-policy.js';
import {classifyNodeStorageExclusion} from './replica-placement-owner-capacity.js';
import {isFunction} from './replica-placement-owner-collaborators.js';
import {PLACEMENT_DISPATCH_HOLD, PLACEMENT_TRIGGER} from './replica-placement-owner-constants.js';

const CACHE_OP_DELETE = 'DELETE';
const CACHE_OP_UPDATE = 'UPDATE';
const SIGNATURE_SEPARATOR = ':';
const SERVICE_SIG_SEPARATOR = '\0';
const SERVICE_PLACEMENT_FIELDS = Object.freeze([
  COLUMN.SERVICE_TYPE, COLUMN.PARTITION_ID, COLUMN.REPLICA_ID, COLUMN.NODE_ID,
  COLUMN.STATUS, COLUMN.RAFT_ROLE, 'caught_up', 'caughtUp',
  'cleanup_token', 'previous_state', COLUMN.CREATED_AT,
]);
const OPERATION_SIGNATURE_SQL = Object.freeze({
  BY_ID: 'SELECT workflow_step, status, steps_history FROM replica_operations WHERE operation_id = ?',
});

const servicePlacementSignatureOf = (row) =>
  SERVICE_PLACEMENT_FIELDS.map((f) => String(row[f] ?? '')).join(SERVICE_SIG_SEPARATOR);

function seedSeenServices(systemTableCache) {
  const seen = new Map();
  for (const row of systemTableCache?.getAll?.(TABLES.SERVICES) || []) {
    const id = row?.[COLUMN.SERVICE_ID];
    if (typeof id === 'string' && id.length > 0) {
      seen.set(id, {sig: servicePlacementSignatureOf(row),
        hasPartition: Boolean(row[COLUMN.PARTITION_ID]), row});
    }
  }
  return seen;
}

const isNoOpServiceUpdate = (prev, row, sig, op) => op === CACHE_OP_UPDATE && Boolean(prev) &&
  prev.sig === sig && !isDeepStrictEqual(prev.row, row);

function shouldWakeOnServiceChange(seenServices, row, op) {
  const id = row?.[COLUMN.SERVICE_ID];
  if (typeof id !== 'string' || id.length === 0) return true;
  const prev = seenServices.get(id);
  if (op === CACHE_OP_DELETE) {
    seenServices.delete(id);
    return Boolean(prev ? prev.hasPartition : (row[COLUMN.PARTITION_ID] ?? true));
  }
  const hasPartition = Boolean(row[COLUMN.PARTITION_ID]);
  const sig = servicePlacementSignatureOf(row);
  seenServices.set(id, {sig, hasPartition, row});
  return (hasPartition || Boolean(prev?.hasPartition)) && !isNoOpServiceUpdate(prev, row, sig, op);
}

function readLedgerOperationRowById(ledgerService, operationId) {
  const store = ledgerService?.db;
  if (!store || store.open === false || !isFunction(store.prepare)) return null;
  return store.prepare(OPERATION_SIGNATURE_SQL.BY_ID).get(operationId) ?? null;
}

function rowSignatureOf(row) {
  return `${row.workflow_step}:${row.status}:${row.steps_history}`;
}

function isInFlightCopyStepRow(row) {
  return Boolean(row && COPY_PHASE_WORKFLOW_STEPS.has(row.workflow_step)) &&
    !(typeof row.steps_history === 'string' &&
      row.steps_history.includes(PLACEMENT_DISPATCH_HOLD.LEDGER_AWAITING_COPY_IDLE));
}

function isOwnInFlightOperationRow(ownEntryIds, row) {
  if (ownEntryIds.size === 0 || typeof row?.steps_history !== 'string') return false;
  for (const entryId of ownEntryIds) if (row.steps_history.includes(entryId)) return true;
  return false;
}

function isInFlightCopyStepTransition(prevSig, row) {
  if (prevSig === undefined || !isInFlightCopyStepRow(row)) return false;
  return COPY_PHASE_WORKFLOW_STEPS.has(prevSig.split(SIGNATURE_SEPARATOR)[0]) &&
    !prevSig.includes(PLACEMENT_DISPATCH_HOLD.LEDGER_AWAITING_COPY_IDLE);
}

function shouldWakeOnOperationRowChange(seenSigs, ownIds, row, op) {
  if (!row) return false;
  const opId = row[COLUMN.OPERATION_ID];
  if (typeof opId !== 'string' || opId.length === 0) return true;
  if (op === CACHE_OP_DELETE) return seenSigs.delete(opId), true;
  const sig = rowSignatureOf(row);
  const prevSig = seenSigs.get(opId);
  if (prevSig === sig) return false;
  seenSigs.set(opId, sig);
  return !isOwnInFlightOperationRow(ownIds, row) && !isInFlightCopyStepTransition(prevSig, row);
}

function shouldWakeOnAffectedUpdateRows(seenSigs, ownIds, affectedRows) {
  let wake = false;
  for (const row of affectedRows) {
    if (shouldWakeOnOperationRowChange(seenSigs, ownIds, row, CACHE_OP_UPDATE)) {
      wake = true;
    }
  }
  return wake;
}

function isSuppressedLedgerCommand(ownIds, command) {
  if (command?.type === PARTITION_CDC_COMMAND.DELIVERED) return true;
  return Boolean(command?.entryId && ownIds.has(command.entryId));
}

function isNoOpLedgerMutation(event) {
  const kind = event?.mutationKind;
  return event?.changes === 0 && (kind === CACHE_OP_UPDATE || kind === CACHE_OP_DELETE);
}

function hasAffectedUpdateRows(event) {
  return event?.mutationKind === CACHE_OP_UPDATE &&
    Array.isArray(event?.affectedRows) &&
    event.affectedRows.length > 0;
}

/**
 * Decide whether a committed `replica_operations` ledger entry must wake the
 * placement owner, using only typed command and applied-row metadata emitted
 * by the partition state machine. Any unrecognized command or missing typed
 * effect metadata returns `true` (conservative wake).
 * @param {Map<string, string>} seenSigs
 * @param {Set<string>} ownIds
 * @param {Set<string>|null|undefined} retainedTriggers
 * @param {Object|null|undefined} event
 * @return {boolean}
 */
function shouldWakeOnCommittedLedgerEntry(seenSigs, ownIds, retainedTriggers, event) {
  if (isSuppressedLedgerCommand(ownIds, event?.command)) return false;
  if (retainedTriggers && retainedTriggers.size > 0) return true;
  if (isNoOpLedgerMutation(event)) return false;
  if (hasAffectedUpdateRows(event)) {
    return shouldWakeOnAffectedUpdateRows(seenSigs, ownIds, event.affectedRows);
  }
  return true;
}

function hasStorageExclusionChanged(change) {
  if (!change?.previousProjection || !change?.projection) return true;
  return classifyNodeStorageExclusion({projection: change.previousProjection}) !==
    classifyNodeStorageExclusion({projection: change.projection});
}

function recordPendingServiceWakePartition(serviceWakes, row) {
  const pid = row?.[COLUMN.PARTITION_ID];
  if (typeof pid === 'string' && pid.length > 0) {
    serviceWakes.pendingPartitionIds.add(pid);
  } else {
    serviceWakes.pendingUnscoped = true;
  }
}

function takePendingServiceWakeScope(serviceWakes) {
  const scope = {
    partitionIds: [...serviceWakes.pendingPartitionIds],
    unscoped: serviceWakes.pendingUnscoped,
  };
  serviceWakes.pendingPartitionIds.clear();
  serviceWakes.pendingUnscoped = false;
  return scope;
}

function collectUnheldBusyPartitions(census) {
  const busyPartitions = new Set();
  for (const row of census) {
    if (!row.incomplete) continue;
    if (row.dispatchHold) return null;
    if (row.entityType === UNIFIED_SERVICE_TYPE.PARTITION) {
      busyPartitions.add(row.entityId);
    }
  }
  return busyPartitions;
}

function canSkipBusyServiceOnlyPass({
  triggers, repeatOnly, hasLastDecision, serviceScope, census,
}) {
  if (!hasLastDecision || repeatOnly) return false;
  if (triggers.size !== 1 || !triggers.has(PLACEMENT_TRIGGER.SERVICES_CHANGED)) return false;
  if (!serviceScope || serviceScope.unscoped || serviceScope.partitionIds.length === 0) {
    return false;
  }
  const busyPartitions = collectUnheldBusyPartitions(census);
  if (!busyPartitions) return false;
  for (const pid of serviceScope.partitionIds) {
    if (!busyPartitions.has(pid)) return false;
  }
  return true;
}

export {
  canSkipBusyServiceOnlyPass,
  hasStorageExclusionChanged,
  readLedgerOperationRowById,
  recordPendingServiceWakePartition,
  rowSignatureOf,
  seedSeenServices,
  shouldWakeOnCommittedLedgerEntry,
  shouldWakeOnOperationRowChange,
  shouldWakeOnServiceChange,
  takePendingServiceWakeScope,
};
