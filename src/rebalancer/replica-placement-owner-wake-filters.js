import {COLUMN} from '../constants/index.js';
import {PARTITION_CDC_COMMAND} from '../partition/partition-cdc-obligation-constants.js';
import {COPY_PHASE_WORKFLOW_STEPS} from './replica-operation-step-policy.js';
import {classifyNodeStorageExclusion} from './replica-placement-owner-capacity.js';
import {isFunction} from './replica-placement-owner-collaborators.js';
import {PLACEMENT_DISPATCH_HOLD} from './replica-placement-owner-constants.js';

const CACHE_OP_DELETE = 'DELETE';
const CACHE_OP_UPDATE = 'UPDATE';
const SIGNATURE_SEPARATOR = ':';
const OPERATION_SIGNATURE_SQL = Object.freeze({
  BY_ID: 'SELECT workflow_step, status, steps_history FROM replica_operations WHERE operation_id = ?',
});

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

export {
  hasStorageExclusionChanged,
  readLedgerOperationRowById,
  rowSignatureOf,
  shouldWakeOnCommittedLedgerEntry,
  shouldWakeOnOperationRowChange,
};
