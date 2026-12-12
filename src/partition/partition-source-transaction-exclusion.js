/** Durable exclusion of prepared writes and locking reads across a source snapshot. */
import {SOURCE_PIN_REFUSAL} from './partition-committed-statement-outcome-constants.js';
import {sqliteConnectionState} from '../storage/sqlite-connection-state.js';
import {PARTICIPANT_TRANSACTION_SQL, PARTICIPANT_TRANSACTION_STATE} from
  './partition-participant-transaction-constants.js';
import {hasSourceLockingReadReservations} from './partition-locking-read-store.js';
import {canAssumeMirrorCustody, sameMirrorCustody, validMirrorCustody} from './partition-mirror-custody-codec.js';

// The source group's own SQLite state crosses Raft checkpoint/install. Mirror
// byte retention may end while the retired original must still reject PREPARE.
const TABLE = '_partition_source_transaction_exclusion';
const EXISTS = 'SELECT 1 FROM sqlite_schema WHERE type = \'table\' AND name = ?';
const CREATE = `CREATE TABLE IF NOT EXISTS ${TABLE} (` +
  'singleton INTEGER PRIMARY KEY CHECK(singleton = 1), partition_id TEXT NOT NULL, ' +
  'custody TEXT NOT NULL, pin_index INTEGER NOT NULL, pin_term INTEGER NOT NULL)';
const READ = `SELECT partition_id, custody, pin_index, pin_term FROM ${TABLE} WHERE singleton = 1`;
const WRITE = `INSERT INTO ${TABLE} VALUES (1, ?, ?, ?, ?) ON CONFLICT(singleton) ` +
  'DO UPDATE SET custody = excluded.custody';
const DELETE = `DELETE FROM ${TABLE} WHERE singleton = 1`;
const INVALID_SOURCE_CERTIFICATE = 'Invalid source transaction exclusion certificate';
const positive = (value) => Number.isSafeInteger(value) && value > 0;

export function readSourceTransactionExclusion(service) {
  const state = sqliteConnectionState(service.db);
  return state.committedFact(TABLE, service.partitionId, () => {
    if (!state.statement(EXISTS).get(TABLE)) return null;
    const row = state.statement(READ).get();
    if (!row) return null;
    const custody = JSON.parse(row.custody);
    if (row.partition_id !== service.partitionId || !validMirrorCustody(custody) ||
        !positive(row.pin_index) || !positive(row.pin_term)) {
      throw new Error(INVALID_SOURCE_CERTIFICATE);
    }
    return Object.freeze({custody: Object.freeze(custody), pinIndex: row.pin_index,
      pinTerm: row.pin_term});
  });
}

function sourcePinRefusal(service, state, existingPin, prior, custody) {
  if ((existingPin === null) !== (prior === null)) return SOURCE_PIN_REFUSAL.UNCERTIFIED;
  if (prior) {
    const sameOrigin = sameMirrorCustody(existingPin, prior.custody) &&
      existingPin.barrierIndex === prior.custody.barrierIndex;
    return sameOrigin && canAssumeMirrorCustody(prior.custody, custody) ?
      null : SOURCE_PIN_REFUSAL.UNCERTIFIED;
  }
  if (state.statement(PARTICIPANT_TRANSACTION_SQL.SELECT_RESERVATION)
    .get(PARTICIPANT_TRANSACTION_STATE.PREPARED)) return SOURCE_PIN_REFUSAL.PREPARED;
  return hasSourceLockingReadReservations(service.db, service.partitionId) ?
    SOURCE_PIN_REFUSAL.LOCKED : null;
}

// A v1 capture is never converted into proof by a later command. The source
// apply turn is the ordering boundary for both the census and closing admission.
export function certifySourceTransactionExclusion(service, committed, existingPin) {
  const {custody} = committed.command;
  const prior = readSourceTransactionExclusion(service);
  const state = sqliteConnectionState(service.db);
  const reason = sourcePinRefusal(service, state, existingPin, prior, custody);
  if (reason) return {reason};

  // A takeover changes the owner fence and preserves the original applied
  // coordinate. Only initial capture obtains its coordinate from this entry.
  const certificate = prior ? {
    pinIndex: prior.pinIndex, pinTerm: prior.pinTerm,
    custody: {...custody, barrierIndex: prior.custody.barrierIndex},
  } : {pinIndex: committed.index, pinTerm: committed.term, custody};
  const {pinIndex, pinTerm} = certificate;
  if (!positive(pinIndex) || !positive(pinTerm)) throw new Error(INVALID_SOURCE_CERTIFICATE);
  service.db.exec(CREATE);
  state.runNonApplication(WRITE, service.partitionId, JSON.stringify(certificate.custody),
    pinIndex, pinTerm);
  state.forgetFact(TABLE, service.partitionId);
  return {pinIndex, pinTerm};
}

export function reopenAbortedSource(service, custody) {
  const prior = readSourceTransactionExclusion(service);
  if (!prior || !canAssumeMirrorCustody(prior.custody, custody)) return;
  const state = sqliteConnectionState(service.db);
  state.runNonApplication(DELETE);
  state.forgetFact(TABLE, service.partitionId);
}
