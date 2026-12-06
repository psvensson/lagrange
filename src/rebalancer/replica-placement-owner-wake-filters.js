import {COLUMN} from '../constants/index.js';
import {PARTITION_CDC_COMMAND} from '../partition/partition-cdc-obligation-constants.js';
import {decodeTypedParams} from '../query/sql-value-codec.js';
import {COPY_PHASE_WORKFLOW_STEPS} from './replica-operation-step-policy.js';
import {classifyNodeStorageExclusion} from './replica-placement-owner-capacity.js';
import {isFunction} from './replica-placement-owner-collaborators.js';
import {PLACEMENT_DISPATCH_HOLD} from './replica-placement-owner-constants.js';

const CACHE_OP_DELETE = 'DELETE';
const CACHE_OP_UPDATE = 'UPDATE';
const SIGNATURE_SEPARATOR = ':';
const SQL_SCAN_TOKEN = Object.freeze({
  SINGLE_QUOTE: '\'',
  DOUBLE_SPACE: '  ',
  SPACE: ' ',
  PLACEHOLDER: '?',
});
const OPERATION_SIGNATURE_SQL = Object.freeze({
  BY_ID: 'SELECT workflow_step, status, steps_history FROM replica_operations WHERE operation_id = ?',
});
const REPLICA_OPERATIONS_UPDATE_PREFIX = /^\s*UPDATE\s+"?replica_operations"?\s+SET\s+/iu;
const OR_TOKEN_PATTERN = /\bOR\b/iu;
const OPERATION_ID_PARAM_PATTERN = /(?<![A-Za-z0-9_])"?operation_id"?\s*=\s*\?/iu;
const WHERE_TOKEN_PATTERN = /\bWHERE\b/iu;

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
  if (typeof opId !== 'string') return true;
  if (op === CACHE_OP_DELETE) return seenSigs.delete(opId), true;
  const sig = rowSignatureOf(row);
  const prevSig = seenSigs.get(opId);
  if (prevSig === sig) return false;
  seenSigs.set(opId, sig);
  return !isOwnInFlightOperationRow(ownIds, row) && !isInFlightCopyStepTransition(prevSig, row);
}

// Replace single-quoted SQL literals with equal-length spaces so keyword and
// placeholder offsets match the original SQL without miscounting literals.
function maskSingleQuotedLiterals(sql) {
  let out = '';
  let inQuote = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === SQL_SCAN_TOKEN.SINGLE_QUOTE) {
      if (inQuote && sql[i + 1] === SQL_SCAN_TOKEN.SINGLE_QUOTE) {
        out += SQL_SCAN_TOKEN.DOUBLE_SPACE;
        i += 1;
        continue;
      }
      inQuote = !inQuote;
      out += SQL_SCAN_TOKEN.SPACE;
    } else {
      out += inQuote ? SQL_SCAN_TOKEN.SPACE : ch;
    }
  }
  return inQuote ? null : out;
}

function countQuestionMarksBefore(maskedSql, limit) {
  let count = 0;
  for (let i = 0; i < limit; i += 1) {
    if (maskedSql[i] === SQL_SCAN_TOKEN.PLACEHOLDER) count += 1;
  }
  return count;
}

function resolveCommandParams(command) {
  if (command?.typedParams && typeof command.typedParams === 'object') {
    return decodeTypedParams(command.typedParams);
  }
  return Array.isArray(command?.params) ? command.params : null;
}

function extractSingleOperationUpdateId(command) {
  const sql = command?.sql;
  if (typeof sql !== 'string' || !REPLICA_OPERATIONS_UPDATE_PREFIX.test(sql)) return null;
  const masked = maskSingleQuotedLiterals(sql);
  if (masked === null) return null;
  const whereMatch = WHERE_TOKEN_PATTERN.exec(masked);
  if (!whereMatch) return null;
  const whereStart = whereMatch.index + whereMatch[0].length;
  const whereClause = masked.slice(whereStart);
  if (OR_TOKEN_PATTERN.test(whereClause)) return null;
  const opMatch = OPERATION_ID_PARAM_PATTERN.exec(whereClause);
  if (!opMatch) return null;
  const qIndex = whereStart + opMatch.index + opMatch[0].length - 1;
  const paramIndex = countQuestionMarksBefore(masked, qIndex);
  const params = resolveCommandParams(command);
  const opId = params?.[paramIndex];
  return typeof opId === 'string' && opId.length > 0 ? opId : null;
}

function shouldWakeOnCommittedLedgerEntry(ledger, seenSigs, ownIds, retainedTriggers, event) {
  const cmd = event?.command;
  if (cmd?.type === PARTITION_CDC_COMMAND.DELIVERED) return false;
  if (cmd?.entryId && ownIds.has(cmd.entryId)) return false;
  if (retainedTriggers && retainedTriggers.size > 0) return true;
  const opId = extractSingleOperationUpdateId(cmd);
  if (opId === null) return true;
  const row = readLedgerOperationRowById(ledger, opId);
  if (!row) return true;
  return shouldWakeOnOperationRowChange(
    seenSigs,
    ownIds,
    {...row, [COLUMN.OPERATION_ID]: opId},
    CACHE_OP_UPDATE,
  );
}

function hasStorageExclusionChanged(change) {
  if (!change?.previousProjection || !change?.projection) return true;
  return classifyNodeStorageExclusion({projection: change.previousProjection}) !==
    classifyNodeStorageExclusion({projection: change.projection});
}

export {
  extractSingleOperationUpdateId,
  hasStorageExclusionChanged,
  readLedgerOperationRowById,
  rowSignatureOf,
  shouldWakeOnCommittedLedgerEntry,
  shouldWakeOnOperationRowChange,
};
