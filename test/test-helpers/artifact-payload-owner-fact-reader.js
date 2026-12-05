/**
 * The owner-fact reader port (`readLeaderRows`) of the artifact payload store
 * for a test whose replicas are ONE in-process database: the gateway-shaped
 * read result readOwnerFact accepts, answered by a leader that is always
 * caught up (applied index = commit index, current term applied) and echoes
 * the owner-fact read it was asked for.
 *
 * Substituted: the receiver and the gateway (the answer is the double's own;
 * readOwnerFact itself is the real one and applies the real witness
 * predicate to it). It proves the store's consumer half only, never a
 * replica's read point: the witnesses with a lagging or deposed replica are
 * test/service/artifact-payload-seal-follower-absence.test.js (tier A) and
 * test/cdc/cdc-owner-fact-artifact-chunks.test.js (tier B).
 */

import {INITIAL_PARTITION_IDS} from
  '../../src/bootstrap/system-table-schemas-constants.js';

const LEADER_TERM = 1;
const LEADER_LOG_INDEX = 1;
const OBSERVED_AT_MS = 1_000_000;

function caughtUpLeaderWitnessOf(tableName, readOptions) {
  const partitionId = INITIAL_PARTITION_IDS[tableName];
  return Object.freeze({
    appliedIndex: LEADER_LOG_INDEX,
    commitIndex: LEADER_LOG_INDEX,
    currentTermApplied: true,
    leaderRead: Object.freeze({
      floor: Object.freeze({...readOptions.ownerFactFloor}),
      kind: 'owner_fact',
    }),
    observedAtMs: OBSERVED_AT_MS,
    partitionId,
    role: 'leader',
    servingNodeId: 'artifact-owner-fact-double',
    servingReplicaId: `${partitionId}-r1`,
    state: 'observed',
    term: LEADER_TERM,
  });
}

/**
 * Build the store's `readLeaderRows` over a statement runner.
 * @param {Function} selectRows - async (tableName, sql) => the rows of the
 *   SELECT; it may throw, which readOwnerFact answers as unavailable.
 * @return {Function} (tableName, sql, params, readOptions) => the gateway
 *   read result of a caught-up leader.
 */
function createCaughtUpLeaderReader(selectRows) {
  return async function readLeaderRows(tableName, sql, _params, readOptions) {
    const rows = await selectRows(tableName, sql);
    return {
      count: rows.length,
      readAuthorityWitness: caughtUpLeaderWitnessOf(tableName, readOptions),
      rowSetComplete: true,
      rows,
      success: true,
    };
  };
}

/**
 * The rows an `executeInternal`-shaped runner answers for a SELECT; a failed
 * result is a thrown read failure.
 * @param {Function} executeInternal - async (sql, params) => {rows, success}.
 * @return {Function} async (tableName, sql) => rows.
 */
function selectRowsThrough(executeInternal) {
  return async (_tableName, sql) => {
    const result = await executeInternal(sql, []);
    if (result?.success === false) {
      throw new Error(result.error ?? 'select failed');
    }
    return result?.rows ?? result?.results ?? [];
  };
}

export {createCaughtUpLeaderReader, selectRowsThrough};
