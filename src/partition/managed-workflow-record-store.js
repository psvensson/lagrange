import {endsSourceExecutionAttempt} from './partition-constants.js';
import {
  GENERATION_COLUMN, generationOf, recordBytesOf, rereadLagsBase, sameBytes, storedRecordOf,
  withNextGeneration, writtenRowOf,
} from './managed-workflow-record-bytes.js';
import {
  MIRROR_RELEASE_ACK_ERROR, MIRROR_RELEASE_UNRESOLVED, dropsOwedGrant, endsAttemptOwingGrants,
  mirrorReleaseUnresolvedError, releaseAttemptOf, releaseReceiptMismatches, reopensEndedAttempt,
  withEndedMirrorExecution,
} from './managed-workflow-mirror-custody-grants.js';
/**
 * Owner contract:
 * Owner: every write of a split or merge workflow's durable record, and of a
 * schema migration's occupancy of it - the
 * table's `tables` row transition columns (partition_transition_state,
 * partition_transition_metadata, the epoch columns they carry, and the
 * record GENERATION partition_transition_generation). Owner
 * decision 2026-10-05 (option A): writes are functions of the stored
 * version. The store accepts only "apply this change to the record"; per
 * workflow, at its turn in a queue, each change is applied to the latest
 * acknowledged record and compared against exactly that. No caller passes a
 * pre-built record; there is no rebase.
 * Input: applyRecordChange(owner, workflowId, change, {tableId, kind}) where
 * `change(workflow, stored)` is a pure function over the DECODED record
 * (`workflow`: the owner's decodeWorkflowRecord of it overlaid with this
 * process's non-durable runtime fields, or null when the record does not
 * hold this workflow; `stored`: {bytes, exists, workflowId, state, metadata,
 * claim}) answering the next workflow, RECORD_UNCHANGED (its postcondition
 * already holds), RECORD_CLEARED (the terminal clear) or
 * refuseRecordChange(reason). The caller's expectation is a precondition
 * inside the change, never a record or witness passed in.
 * The turn: base = the latest record this owner ACKNOWLEDGED for the
 * workflow (the exact stored metadata bytes and state), or - with no
 * lineage yet - the row the caller read (a registration) or the owner's
 * view row (a read, never content);
 * next = change(decode(base)); encode; UPDATE ... SET ..., generation =
 * base generation + 1 WHERE metadata = base bytes AND state = base state
 * AND generation = base generation (round 7: the generation strictly
 * increases on every accepted change, the terminal clear included, so a
 * record - a cleared one too - never repeats; a row that predates the
 * column reads 0) (proposed through the table partition's Raft
 * log, evaluated by SQLite at apply time, the proposer answered with that
 * apply's `changes`). One row: the acknowledged record becomes the written
 * bytes and the in-memory workflow is rebuilt from them (a projection)
 * BEFORE the queue releases the next change.
 * Refusal (zero rows, a refused or failed submission): the AUTHORITATIVE
 * re-read (owner.readAuthoritativeWorkflowRecord, else the control plane's
 * owner-RPC leader read) - never the local view, which may lag this owner's
 * own acknowledged write. It decides:
 *   - it holds exactly the bytes this change wrote: a lost acknowledgement,
 *     ACCEPTED;
 *   - no answer: UNCONFIRMED (nothing decided, nothing adopted);
 *   - it lags the base (the base's own record, or a LOWER generation): the
 *     base stands; the same compare-and-swap - the same bytes, encoded once
 *     per base - is retried after a failed submission (bounded; a first
 *     submission that lands late is then recognised as this change's own),
 *     else UNCONFIRMED;
 *   - otherwise it becomes the base (and the projection) and the SAME change
 *     is applied to it: its precondition decides - REFUSED, SUPERSEDED (the
 *     record is not this workflow, or the change refused it as another
 *     owner's: this owner stops driving it, drops its copy, logs ONE WARN),
 *     ALREADY_APPLIED (RECORD_UNCHANGED), or a new compare-and-swap.
 *   Bounded: MAX_COMPARE_AND_SWAP_ATTEMPTS per change. A precondition
 *   refusal decided on an unconfirmed base is confirmed the same way once:
 *   the authoritative record, when it moved past the base, gets the change
 *   re-applied (a refusal never rests on a stale copy alone).
 * Record kinds: a split's or merge's transition (its owner's states), a
 * schema migration's occupancy (SCHEMA_MIGRATION_RECORD_STATE, metadata
 * {workflowId: the migration id}, no claim fields), or an index build's
 * occupancy (INDEX_BUILD_RECORD_STATE, metadata {workflowId, indexName,
 * isGlobal}), held from admission until completion/recovery release. Each
 * kind is decoded only by its own owner (the others decode it as not theirs);
 * every kind is written only through applyRecordChange. A record holding any
 * kind refuses a split or merge registration (its state is not retryable for
 * their admission, and the registration compares the record as read), and an
 * occupancy is taken only over an empty record, so one record never holds two
 * kinds.
 * Prohibited: a write whose bytes derive from a record other than the one
 * compared; adopting the local view on a refusal; an unconditional UPDATE of
 * these columns; treating a refused write as landed without the
 * authoritative re-read; any exported entry point that takes record content
 * (bytes, metadata or a workflow object) to write.
 */
import {TABLES} from '../constants/index.js';
import {
  CONTROL_PLANE_AUTHORITATIVE_READ_MODE,
  CONTROL_PLANE_READ_LEADER_MODE,
  isAuthoritativeControlPlaneRowReadSuccessful,
  readAuthoritativeControlPlaneRows,
} from '../control-plane/control-plane-system-table-gateway.js';
import {PRESSURE_WORK_CLASS} from '../control-plane/pressure-governor.js';
import {RESUME_TRIGGER} from './partition-constants.js';
import {
  RECORD_CHANGE_OUTCOME,
  WORKFLOW_CLAIM_RESULT,
} from '../workflow/workflow-constants.js';
import {
  readWaitClock,
  reportWaitBoundSpent,
} from '../logging/wait-bound-spent.js';

const RECORD_SQL = 'SELECT * FROM tables WHERE table_id = ?';
const FUNCTION_TYPE = 'function';
const MAX_COMPARE_AND_SWAP_ATTEMPTS = 3;
// The change's bounded attempts spent undecided (UNCONFIRMED).
const RECORD_CHANGE_ATTEMPTS_WAIT = Object.freeze({
  wait: 'MAX_COMPARE_AND_SWAP_ATTEMPTS',
  awaited: 'the workflow record change decided on the authoritative record',
});
const STATE_COLUMN = 'partition_transition_state';
const READ_BASE_OPTION = 'readBase';

const LANDED_OUTCOMES = Object.freeze(new Set([
  RECORD_CHANGE_OUTCOME.ACCEPTED,
  RECORD_CHANGE_OUTCOME.ALREADY_APPLIED,
]));

// How a change's next record is encoded.
const RECORD_CHANGE_KIND = Object.freeze({
  // The owner's full transition payload (state, metadata, epoch columns).
  TRANSITION: 'transition',
  // The metadata only (a claim or a renewal).
  CLAIM: 'claim',
});

// Typed refusal reasons of the record changes.
const RECORD_CHANGE_REFUSAL = Object.freeze({
  RECORD_GONE: 'record-gone',
  RECORD_MOVED_SINCE_READ: 'record-moved-since-read',
  REGISTRATION_INPUT_MOVED: 'registration-input-moved',
  ATTEMPT_MISMATCH: 'attempt-mismatch',
  STATE_NOT_EXPECTED: 'state-not-expected',
  ...WORKFLOW_CLAIM_RESULT,
  // A source mirror custody grant on the record is still owed its release.
  SOURCE_MIRROR_RELEASE_PENDING: 'source-mirror-release-pending',
  // The record's source execution attempt ended; it cannot run again.
  SOURCE_MIRROR_ATTEMPT_ENDED: 'source-mirror-attempt-ended',
});

const RECORD_UNCHANGED = Symbol('workflow-record-unchanged');
// The state of a schema migration's occupancy of its table's record (see
// the owner contract's record kinds).
const SCHEMA_MIGRATION_RECORD_STATE = 'schema_migration';
// The state of a CREATE INDEX build's occupancy of its table's record.
const INDEX_BUILD_RECORD_STATE = 'index_build';
const RECORD_CLEARED = Symbol('workflow-record-cleared');
const REFUSAL = Symbol('workflow-record-refusal');

const RECORD_CHANGE_LOG_MSG = Object.freeze({
  SUPERSEDED: 'Workflow record change refused: another owner holds the ' +
    'record; this owner stops driving the workflow and discards its copy',
});

const RECORD_CHANGE_ERROR_MSG = Object.freeze({
  REFUSED: 'Workflow record change refused: ',
  NOT_A_CHANGE: 'Workflow record writes take a change function of the ' +
    'stored record, never a pre-built record: ',
  UNDECODABLE: 'Workflow record of this workflow does not decode: ',
});

/**
 * A change's refusal: its precondition is false on the record it was given.
 * @param {string} reason
 * @param {Object} [details]
 * @param {boolean} [details.superseded] - The record is another owner's.
 * @return {Object}
 */
function refuseRecordChange(reason, details = {}) {
  return Object.freeze({[REFUSAL]: true, reason: String(reason),
    superseded: details.superseded === true, details});
}

function isRefusal(value) {
  return Boolean(value && value[REFUSAL] === true);
}

function affectedRowsOf(result) {
  return Number(result?.partitionResult?.affectedRows ?? result?.affectedRows);
}

// The owner's view of the table's record (a read; only ever a base).
function viewRecordOf(owner, tableId) {
  const rows = typeof owner.listTableInfos === FUNCTION_TYPE ?
    owner.listTableInfos() || [] : [];
  return rows.find((row) => String(row?.table_id ?? row?.tableId ?? '') ===
    String(tableId)) || null;
}

/**
 * The authoritative read of the record after a refused write: the owner's
 * own authoritative read when it has one, else the control plane's
 * owner-RPC read at the table partition's leader. undefined when it did not
 * answer (nothing is then decided).
 * @param {Object} owner
 * @param {string} tableId
 * @return {Promise<Object|null|undefined>}
 */
async function authoritativeRecordOf(owner, tableId) {
  if (typeof owner.readAuthoritativeWorkflowRecord === FUNCTION_TYPE) {
    try {
      return await owner.readAuthoritativeWorkflowRecord(tableId) ?? null;
    } catch (_error) {
      return undefined;
    }
  }
  let result = null;
  try {
    result = await readAuthoritativeControlPlaneRows(
      owner.getControlPlaneSystemTableGateway(), TABLES.TABLES, RECORD_SQL,
      [tableId], {
        authoritativeReadMode:
          CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_REQUIRED,
        leaderMode: CONTROL_PLANE_READ_LEADER_MODE.REQUIRED,
        workClass: PRESSURE_WORK_CLASS.CRITICAL,
      });
  } catch (_error) {
    return undefined;
  }
  if (!isAuthoritativeControlPlaneRowReadSuccessful(result) ||
      !Array.isArray(result.rows)) {
    return undefined;
  }
  return result.rows.find((row) =>
    String(row?.table_id || '') === String(tableId)) || null;
}

// The acknowledged records of this owner, per workflow.
function lineagesOf(owner) {
  owner.workflowRecordLineages ??= new Map();
  return owner.workflowRecordLineages;
}

/**
 * Forget this owner's acknowledged record of one workflow (its in-memory
 * copy was dropped): its next change starts from a read.
 * @param {Object} owner
 * @param {string} workflowId
 * @return {void}
 */
function forgetWorkflowRecord(owner, workflowId) {
  owner.workflowRecordLineages?.delete(String(workflowId));
}

// The durable fields of a workflow projection: only ever assigned from a
// decoded record.
const DURABLE_FIELDS = Object.freeze(['status', 'metadata', 'participants',
  'fenceToken', 'workflowOwnerId', 'leaseExpiresAt']);

function durableFieldsOf(decoded) {
  const fields = {};
  for (const field of DURABLE_FIELDS) {
    fields[field] = decoded[field];
  }
  return fields;
}

function runtimeFieldsOf(workflow) {
  if (!workflow) {
    return {};
  }
  const runtime = {...workflow};
  for (const field of DURABLE_FIELDS) {
    delete runtime[field];
  }
  return runtime;
}

/**
 * The workflow a change is given: the record decoded by the owner, overlaid
 * on this process's non-durable runtime fields; null when the record does
 * not hold this workflow.
 * @param {Object} owner
 * @param {string} workflowId
 * @param {Object|null} row
 * @return {Object|null}
 */
function decodedWorkflowOf(owner, workflowId, row) {
  const stored = storedRecordOf(row);
  if (!row || stored.workflowId !== workflowId) {
    return null;
  }
  const decoded = owner.decodeWorkflowRecord(workflowId, row);
  if (!decoded) {
    return null;
  }
  const live = owner.workflowCoordinator.getWorkflowById(workflowId);
  return {...decoded, ...runtimeFieldsOf(live), ...durableFieldsOf(decoded)};
}

/**
 * Rebuild the in-memory workflow as a projection of one record: its durable
 * fields from the decoded record, its runtime fields from `runtime` (the
 * change's next workflow) or the live copy.
 * @param {Object} owner
 * @param {string} workflowId
 * @param {Object|null} row
 * @param {Object|null} runtime
 * @return {Object|null} The projection.
 */
function projectWorkflow(owner, workflowId, row, runtime) {
  const coordinator = owner.workflowCoordinator;
  const decoded = row ? owner.decodeWorkflowRecord(workflowId, row) : null;
  if (!decoded) {
    // A record of this workflow its own owner cannot decode: fail-closed.
    throw new Error(RECORD_CHANGE_ERROR_MSG.UNDECODABLE + workflowId);
  }
  const live = coordinator.getWorkflowById(workflowId);
  const next = {...decoded, ...runtimeFieldsOf(live),
    ...runtimeFieldsOf(runtime), ...durableFieldsOf(decoded)};
  if (!live) {
    return coordinator.adoptWorkflowProjection(next);
  }
  for (const key of Object.keys(live)) {
    if (!Object.hasOwn(next, key)) {
      delete live[key];
    }
  }
  Object.assign(live, next);
  return live;
}

function shouldWarnRelinquish(owner, workflowId, live, row, refusal) {
  if (lineagesOf(owner).has(workflowId) || live?.workflowOwnerId === owner.workflowOwnerId) {
    return true;
  }
  const holder = storedRecordOf(row).claim.workflowOwnerId;
  return refusal?.reason === RECORD_CHANGE_REFUSAL.RECORD_MOVED_SINCE_READ &&
    Boolean(holder) && holder !== owner.workflowOwnerId;
}

// This owner lost the workflow: stop driving it, log once (per workflow and
// fence) when it held ownership or lost a racing registration, and discard it.
function relinquishWorkflow(owner, workflowId, row, refusal = null) {
  const live = owner.workflowCoordinator.getWorkflowById(workflowId);
  owner.relinquishedWorkflowFences ??= new Set();
  const logKey = `${workflowId}\u0000${live?.fenceToken ?? ''}`;
  if (shouldWarnRelinquish(owner, workflowId, live, row, refusal) &&
      !owner.relinquishedWorkflowFences.has(logKey)) {
    owner.relinquishedWorkflowFences.add(logKey);
    owner.logger?.warn?.(RECORD_CHANGE_LOG_MSG.SUPERSEDED,
      relinquishFieldsOf(owner, workflowId, live, row));
  }
  owner.groupRetirementRedrive?.abandon?.(workflowId);
  forgetWorkflowRecord(owner, workflowId);
  if (live) owner.workflowCoordinator.removeWorkflow(workflowId);
}

// The lost workflow's WARN: this owner's fence and the record's owner/fence.
function relinquishFieldsOf(owner, workflowId, live, row) {
  const stored = storedRecordOf(row);
  return {
    workflowId,
    fenceToken: live?.fenceToken ?? null,
    ownerId: owner.workflowOwnerId,
    recordWorkflowId: stored.workflowId,
    recordOwnerId: stored.claim.workflowOwnerId ?? null,
    recordFenceToken: stored.claim.fenceToken ?? null,
    recordState: stored.state,
  };
}

// Encode one change's next record into the UPDATE's data and options.
function encodeChange(owner, next, kind, base) {
  if (next === RECORD_CLEARED) {
    return withNextGeneration(owner.encodeWorkflowRecordClear(), base);
  }
  const encoded = withNextGeneration(owner.encodeWorkflowRecord(next, kind),
    base);
  if (!Object.hasOwn(encoded.data, STATE_COLUMN)) {
    // A claim leaves the state column alone: the written state is the base's.
    return {...encoded, writtenState: recordBytesOf(base).state};
  }
  return {...encoded, writtenState: encoded.data.partition_transition_state};
}

// The compare-and-swap of one encoded change against exactly `base`.
async function compareAndSwap(owner, tableId, base, encoded) {
  const compared = recordBytesOf(base);
  try {
    const result = await owner.getControlPlaneSystemTableGateway()
      .updateSystemTableRow(TABLES.TABLES, {
        table_id: tableId,
        partition_transition_metadata: compared.metadata,
        partition_transition_state: compared.state,
        [GENERATION_COLUMN]: compared.generation,
      }, encoded.data, encoded.options);
    return {landed: result?.success !== false && affectedRowsOf(result) === 1,
      submitError: null, submission: result};
  } catch (error) {
    return {landed: false, submitError: error};
  }
}

// Remove this source's grants only after its group has committed the release.
// The exact authoritative bytes and generation also fence concurrent source ACKs.
async function acknowledgeMirrorCustodyRelease(owner, row, receipt) {
  const {custody} = receipt;
  const {metadata, state} = storedRecordOf(row);
  if (releaseReceiptMismatches(receipt, metadata, state)) {
    throw new TypeError(MIRROR_RELEASE_ACK_ERROR.MISMATCH_MESSAGE);
  }
  const observed = await enqueueChange(owner, custody.workflowId, async () => {
    const confirmed = await commitReleaseReceipt(owner, row, receipt);
    if (lineagesOf(owner).has(custody.workflowId)) {
      lineagesOf(owner).set(custody.workflowId, confirmed);
      if (owner.workflowCoordinator && owner.decodeWorkflowRecord &&
          storedRecordOf(confirmed).workflowId === custody.workflowId) {
        projectWorkflow(owner, custody.workflowId, confirmed, null);
      }
    }
    return confirmed;
  });
  if (!endsSourceExecutionAttempt(storedRecordOf(observed).state)) {
    await owner.resumeGroupRetirement?.(observed, RESUME_TRIGGER.SOURCE_CUSTODY_RELEASED);
  }
  return true;
}

// The cause of a write that did not land: compareAndSwap answers
// `submitError: null` exactly when the submission returned an answer.
function swapFailureCauseOf(swap) {
  return swap.submitError === null ? swap.submission?.error : swap.submitError;
}

function releaseObservationOf(attempt, base, observed, result) {
  return {
    attempt: attempt + 1, comparedGeneration: generationOf(base),
    observedGeneration: observed ? generationOf(observed) : null,
    affectedRows: result.submission ? affectedRowsOf(result.submission) : null,
    outcome: result.submission?.outcome,
    cause: swapFailureCauseOf(result),
  };
}

async function commitReleaseReceipt(owner, row, receipt) {
  let base = await authoritativeRecordOf(owner, row.table_id);
  let lastObservation;
  for (let attempt = 0; ; attempt++) {
    const step = releaseAttemptOf(base, row, receipt, attempt, MAX_COMPARE_AND_SWAP_ATTEMPTS);
    if (step.unresolved) {
      throw mirrorReleaseUnresolvedError(receipt, step.unresolved, lastObservation);
    }
    if (step.done) return base;
    const {current, remaining} = step;
    const encoded = withNextGeneration({data: {partition_transition_metadata:
      JSON.stringify({...current.metadata, mirrorCustodyGrants: remaining})},
    options: {workClass: PRESSURE_WORK_CLASS.CRITICAL}}, base);
    const result = await compareAndSwap(owner, base.table_id, base, encoded);
    const written = writtenRowOf(base, {...encoded, writtenState: current.state}, base.table_id);
    const observed = result.landed ? written : await authoritativeRecordOf(owner, base.table_id);
    lastObservation = releaseObservationOf(attempt, base, observed, result);
    if (observed && sameBytes(observed, written)) {
      return observed;
    }
    if (!observed) {
      throw mirrorReleaseUnresolvedError(receipt, MIRROR_RELEASE_UNRESOLVED.ROW_UNAVAILABLE,
        lastObservation);
    }
    if (sameBytes(base, observed)) {
      continue;
    }
    if (rereadLagsBase(observed, base)) {
      throw mirrorReleaseUnresolvedError(receipt, MIRROR_RELEASE_UNRESOLVED.GENERATION_BEHIND,
        lastObservation);
    }
    base = observed;
  }
}

function refreshOwnedProjectionFromRead(owner, workflow, record, row) {
  if (record.claim.workflowOwnerId !== owner.workflowOwnerId ||
      !owner.decodeWorkflowRecord ||
      !owner.workflowCoordinator?.getWorkflowById) return workflow;
  const current = lineagesOf(owner).get(workflow.workflowId) ?? null;
  if (!current || !rereadLagsBase(row, current)) {
    adoptAuthoritative(owner, workflow.workflowId, row);
    return owner.workflowCoordinator.getWorkflowById(workflow.workflowId) || workflow;
  }
  return workflow;
}

export async function readSourceGrantAuthority(owner, workflow) {
  const row = await authoritativeRecordOf(owner, workflow.tableId);
  if (row === undefined) {
    return {available: false, matchesAttempt: false, pendingGrants: true, row: null, workflow};
  }
  const record = storedRecordOf(row);
  const matchesAttempt = record.workflowId === workflow.workflowId &&
    record.metadata.workflowAttempt === workflow.metadata.workflowAttempt;
  const refreshed = matchesAttempt ?
    refreshOwnedProjectionFromRead(owner, workflow, record, row) : workflow;
  return {available: true, matchesAttempt, workflow: refreshed,
    pendingGrants: !matchesAttempt || Boolean(record.metadata.mirrorCustodyGrants?.length), row};
}

export async function hasPendingSourceGrants(owner, workflow) {
  return (await readSourceGrantAuthority(owner, workflow)).pendingGrants;
}

// Apply the change to one base: the change's own answer, decoded.
function applyChangeTo(owner, workflowId, change, base) {
  const answer = change(decodedWorkflowOf(owner, workflowId, base), storedRecordOf(base));
  if (isRefusal(answer)) return {refusal: answer};
  if (answer === RECORD_UNCHANGED) return {unchanged: true};
  if (answer !== RECORD_CLEARED &&
      (!answer || typeof answer !== 'object')) {
    throw new TypeError(RECORD_CHANGE_ERROR_MSG.NOT_A_CHANGE + workflowId);
  }
  // A retried plan or owner reaction cannot turn a terminal release back
  // into executable work, or overwrite a source grant while the ACK races.
  const prior = storedRecordOf(base);
  if (answer !== RECORD_CLEARED) {
    if (dropsOwedGrant(prior.metadata, answer)) {
      return {refusal: refuseRecordChange(RECORD_CHANGE_REFUSAL.SOURCE_MIRROR_RELEASE_PENDING)};
    }
    if (reopensEndedAttempt(prior.metadata, answer)) {
      return {refusal: refuseRecordChange(RECORD_CHANGE_REFUSAL.SOURCE_MIRROR_ATTEMPT_ENDED)};
    }
    if (endsAttemptOwingGrants(prior.metadata, answer)) {
      return {next: withEndedMirrorExecution(answer)};
    }
  }
  return {next: answer};
}

function settled(outcome, extra = {}) {
  return {outcome, accepted: LANDED_OUTCOMES.has(outcome), ...extra};
}

// The record a landed change leaves: acknowledged, projected (or cleared).
function acknowledge(owner, workflowId, written, next) {
  if (next === RECORD_CLEARED) {
    forgetWorkflowRecord(owner, workflowId);
    return null;
  }
  lineagesOf(owner).set(workflowId, written);
  return projectWorkflow(owner, workflowId, written, next);
}

// A refusal on the authoritative record: SUPERSEDED (relinquish) when the
// record is not this workflow or the change refused it as another owner's.
function settleRefusal(owner, workflowId, refusal, base) {
  const observed = storedRecordOf(base);
  const holds = observed.workflowId === workflowId;
  if (refusal.superseded || !holds) {
    const live = owner.workflowCoordinator.getWorkflowById(workflowId);
    // A stale caller can be superseded by this same process's later attempt.
    // Preserve the authoritative newer projection and its independent retries.
    const ownsObserved = holds && live?.workflowOwnerId === owner.workflowOwnerId &&
      observed.claim.workflowOwnerId === owner.workflowOwnerId &&
      live.fenceToken === observed.claim.fenceToken &&
      live.metadata?.workflowAttempt === observed.metadata?.workflowAttempt;
    if (!ownsObserved) relinquishWorkflow(owner, workflowId, base, refusal);
    return settled(RECORD_CHANGE_OUTCOME.SUPERSEDED, {refusal});
  }
  return settled(RECORD_CHANGE_OUTCOME.REFUSED, {refusal});
}

// Adopt an authoritative record that moved past the base.
function adoptAuthoritative(owner, workflowId, reread) {
  if (storedRecordOf(reread).workflowId === workflowId) {
    lineagesOf(owner).set(workflowId, reread);
    projectWorkflow(owner, workflowId, reread, null);
  }
}

function unconfirmedExtra(submitError, submission) {
  return {submitError, ...(submission?.success === false ? {submission} : {})};
}

function recordChangeErrorCause(write) {
  return write?.submitError ??
    (write?.submission?.success === false ? write.submission : undefined);
}

/**
 * Decide a refused write from the authoritative re-read (settled or next base).
 * @param {Object} owner
 * @param {string} workflowId
 * @param {Object} attempt - {reread, base, written, next, submitError, submission}.
 * @return {Object} {settled} or {base}.
 */
function decideRefusedWrite(owner, workflowId, attempt) {
  const {reread, base, written, next, submitError, submission} = attempt;
  if (reread === undefined) {
    return {settled: settled(RECORD_CHANGE_OUTCOME.UNCONFIRMED,
      unconfirmedExtra(submitError, submission))};
  }
  if (reread && sameBytes(reread, written)) {
    // A lost acknowledgement: the record holds exactly this change.
    return {settled: settled(RECORD_CHANGE_OUTCOME.ACCEPTED, {
      lostAcknowledgement: true,
      workflow: acknowledge(owner, workflowId, reread, next)})};
  }
  if (rereadLagsBase(reread, base)) {
    return submitError && sameBytes(reread, base) ? {base} :
      {settled: settled(RECORD_CHANGE_OUTCOME.UNCONFIRMED,
        unconfirmedExtra(submitError, submission))};
  }
  adoptAuthoritative(owner, workflowId, reread);
  return {base: reread};
}

/**
 * The authoritative record when it moved past `base` (adopted as the new
 * base and projection), else null (no answer, the same record, or a read
 * that lags the base: the base stands).
 * @param {Object} owner
 * @param {string} workflowId
 * @param {string} tableId
 * @param {Object|null} base
 * @return {Promise<Object|null>}
 */
async function movedRecordOf(owner, workflowId, tableId, base) {
  const reread = await authoritativeRecordOf(owner, tableId);
  if (reread === undefined || rereadLagsBase(reread, base)) {
    return null;
  }
  adoptAuthoritative(owner, workflowId, reread);
  return reread;
}

/**
 * One change at its turn (see the owner contract).
 * @param {Object} owner
 * @param {string} workflowId
 * @param {Function} change
 * @param {Object} options - {tableId, kind}.
 * @return {Promise<Object>} {outcome, accepted, workflow, refusal}.
 */
async function runChange(owner, workflowId, change, options) {
  const turn = {owner, workflowId, change, tableId: String(options.tableId),
    kind: options.kind || RECORD_CHANGE_KIND.TRANSITION,
    base: initialBaseOf(owner, workflowId, options), confirmed: false,
    // The write of this turn, encoded ONCE per base: a retry of the same
    // compare-and-swap after a failed submission resubmits the same bytes,
    // so a first submission that lands late is recognised as this change's
    // own.
    write: null};
  let submitError = null;
  let submission = null;
  const startedAtMs = readWaitClock(owner);
  for (let attempt = 0; attempt < MAX_COMPARE_AND_SWAP_ATTEMPTS;
    attempt += 1) {
    const step = turn.write?.base === turn.base ? null :
      await applyAtTurn(turn);
    if (step?.settled) {
      return step.settled;
    }
    if (step?.moved) {
      continue;
    }
    const {base, write} = turn;
    const swap = await compareAndSwap(owner, turn.tableId, base, write.encoded);
    submitError = swap.submitError;
    submission = swap.submission ?? null;
    if (swap.landed) {
      return settled(RECORD_CHANGE_OUTCOME.ACCEPTED, {
        workflow: acknowledge(owner, workflowId, write.written, write.next)});
    }
    const reread = await authoritativeRecordOf(owner, turn.tableId);
    const decided = decideRefusedWrite(owner, workflowId, {
      reread, base, written: write.written, next: write.next,
      submitError, submission,
    });
    if (decided.settled) {
      return decided.settled;
    }
    turn.confirmed = true;
    turn.base = decided.base;
  }
  reportWaitBoundSpent(owner.logger, {
    ...RECORD_CHANGE_ATTEMPTS_WAIT,
    boundMs: null,
    elapsedMs: readWaitClock(owner) - startedAtMs,
    lastObserved: () => ({attempts: MAX_COMPARE_AND_SWAP_ATTEMPTS,
      kind: turn.kind, baseState: turn.base?.[STATE_COLUMN] ?? null,
      baseGeneration: turn.base?.[GENERATION_COLUMN] ?? null,
      submitError: submitError ? String(submitError.message ?? submitError) :
        null}),
    scope: {workflowId, tableId: turn.tableId},
  });
  return settled(RECORD_CHANGE_OUTCOME.UNCONFIRMED,
    unconfirmedExtra(submitError, submission));
}

// A change's first base: this owner's acknowledged record of the workflow,
// else the row the caller read (a registration), else the owner's view row
// (a read, never content).
function initialBaseOf(owner, workflowId, options) {
  if (options?.preferReadBase !== true && lineagesOf(owner).has(workflowId)) {
    return lineagesOf(owner).get(workflowId);
  }
  return Object.hasOwn(options, READ_BASE_OPTION) ? options.readBase :
    viewRecordOf(owner, String(options.tableId));
}

/**
 * Apply the turn's change to its base: settled (a confirmed refusal, or
 * already applied), moved (a refusal decided on an unconfirmed base whose
 * authoritative record moved past it: the change is applied again to that),
 * or null with the turn's write encoded.
 * @param {Object} turn - The change's turn (see runChange).
 * @return {Promise<Object|null>}
 */
async function applyAtTurn(turn) {
  const {owner, workflowId, base} = turn;
  const applied = applyChangeTo(owner, workflowId, turn.change, base);
  if (applied.refusal) {
    // A refusal decided on an unconfirmed base (this owner's acknowledged
    // record or a view) is confirmed against the authoritative record once.
    const moved = turn.confirmed ? null :
      await movedRecordOf(owner, workflowId, turn.tableId, base);
    turn.confirmed = true;
    if (!moved) {
      return {settled: settleRefusal(owner, workflowId, applied.refusal,
        base)};
    }
    turn.base = moved;
    return {moved: true};
  }
  if (applied.unchanged) {
    return {settled: settled(RECORD_CHANGE_OUTCOME.ALREADY_APPLIED, {
      workflow: owner.workflowCoordinator.getWorkflowById(workflowId)})};
  }
  turn.write = encodedWriteOf(owner, applied.next,
    {kind: turn.kind, base, tableId: turn.tableId});
  return null;
}

// One change's write against `base`: its encoded UPDATE and the row it
// leaves (what a lost acknowledgement's re-read must hold exactly).
function encodedWriteOf(owner, next, {kind, base, tableId}) {
  const encoded = encodeChange(owner, next, kind, base);
  return {base, next, encoded, written: writtenRowOf(base, encoded, tableId)};
}

// One owner's changes of one workflow run one at a time, in order.
function enqueueChange(owner, workflowId, run) {
  owner.workflowRecordChangeTails ??= new Map();
  const tails = owner.workflowRecordChangeTails;
  const previous = tails.get(workflowId) || Promise.resolve();
  const execution = previous.then(run, run);
  const tail = execution.then(() => {}, () => {});
  tails.set(workflowId, tail);
  tail.then(() => {
    if (tails.get(workflowId) === tail) {
      tails.delete(workflowId);
    }
  });
  return execution;
}

/**
 * Apply one change to the workflow's durable record (see the owner
 * contract).
 * @param {Object} owner - The split or merge workflow owner
 *   (decodeWorkflowRecord, encodeWorkflowRecord, encodeWorkflowRecordClear,
 *   workflowCoordinator, getControlPlaneSystemTableGateway, listTableInfos,
 *   workflowOwnerId, now).
 * @param {string} workflowId
 * @param {Function} change - (workflow|null, stored) => next |
 *   RECORD_UNCHANGED | RECORD_CLEARED | refuseRecordChange(...).
 * @param {Object} options
 * @param {string} options.tableId - The table whose record it is.
 * @param {string} [options.kind] - RECORD_CHANGE_KIND (TRANSITION default).
 * @param {Object|null} [options.readBase] - With no lineage, the row the
 *   caller READ (its registration derived from it): the first compared
 *   base instead of the view. Only ever compared, never written.
 * @return {Promise<Object>} {outcome, accepted, workflow, refusal}.
 */
function applyRecordChange(owner, workflowId, change, options) {
  if (typeof change !== FUNCTION_TYPE) {
    throw new TypeError(RECORD_CHANGE_ERROR_MSG.NOT_A_CHANGE +
      String(workflowId));
  }
  const id = String(workflowId);
  return enqueueChange(owner, id,
    () => runChange(owner, id, change, options));
}

function recordChangeRefusedError(workflowId, write) {
  const cause = recordChangeErrorCause(write);
  const message = RECORD_CHANGE_ERROR_MSG.REFUSED + `${workflowId} (${write.outcome}` +
    `${write.refusal ? `: ${write.refusal.reason}` : ''})`;
  return Object.assign(new Error(message, cause !== undefined ? {cause} : undefined), {
    recordChangeOutcome: write.outcome, refusal: write.refusal ?? null,
    superseded: write.outcome === RECORD_CHANGE_OUTCOME.SUPERSEDED,
    unacknowledged: [], acknowledgedReplicaIds: [],
  });
}

export {
  authoritativeRecordOf, acknowledgeMirrorCustodyRelease, RECORD_CHANGE_KIND,
  RECORD_CHANGE_OUTCOME, RECORD_CHANGE_REFUSAL, RECORD_CLEARED, RECORD_UNCHANGED,
  INDEX_BUILD_RECORD_STATE, SCHEMA_MIGRATION_RECORD_STATE, applyRecordChange,
  forgetWorkflowRecord, isRefusal as isRecordRefusal, recordChangeErrorCause,
  recordChangeRefusedError, refuseRecordChange,
};
