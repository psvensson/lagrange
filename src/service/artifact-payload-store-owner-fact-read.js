/**
 * The artifact payload store's one read owner: every SELECT of the store is an
 * owner fact (src/control-plane/control-plane-owner-fact-read.js
 * readOwnerFact) of the artifact partitions, read through the gateway port the
 * seam injected. An absence, a short chunk set or a state is concluded only
 * from a READY answer, which the serving leader vouched for at a read point
 * that has applied everything it committed. When the owner fact is not
 * available the read throws the typed store-unavailable outcome carrying the
 * owner-fact reason and its retry-after hint; it is never mapped to absence and
 * never retried here (the publish client owns the one retry).
 *
 * The store's plain internal SQL path stays for its writes only.
 */

import {INITIAL_PARTITION_IDS} from
  '../bootstrap/system-table-schemas-constants.js';
import {
  CONTROL_PLANE_READINESS_DIMENSION,
} from '../control-plane/control-plane-readiness-constants.js';
import {
  OWNER_FACT_STATE,
  ownerFactRows,
  readOwnerFact,
} from '../control-plane/control-plane-owner-fact-read.js';
import {
  OWNER_FACT_UNAVAILABLE_REASON,
} from '../control-plane/control-plane-owner-fact-read-contract.js';
import {
  resolveControlPlaneQueryTimeoutMs,
} from '../control-plane/timeout-budget.js';
import {
  ARTIFACT_PAYLOAD_ERROR_CODE,
  ARTIFACT_PAYLOAD_MESSAGE,
  failTyped,
} from './artifact-payload-store-contract.js';

// The store holds no position in an artifact partition: its owner-fact reads
// ask for none (index 0, term 0), a leader that has applied its election log
// and its commit.
const NO_POSITION = 0;
const NO_PARAMS = Object.freeze([]);

function noPositionFloorOf(tableName) {
  return Object.freeze({
    index: NO_POSITION,
    partitionId: INITIAL_PARTITION_IDS[tableName],
    term: NO_POSITION,
  });
}

function failUnavailable(tableName, reason, retryAfterMs) {
  failTyped(
    ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE,
    ARTIFACT_PAYLOAD_MESSAGE.OWNER_FACT_UNAVAILABLE,
    {
      reason,
      ...(retryAfterMs === undefined ? {} : {retryAfterMs}),
      tableName,
    },
  );
}

function servingIdentityOf(witness) {
  return `${witness.servingNodeId}/${witness.servingReplicaId}/${witness.term}`;
}

/**
 * Create the store's owner-fact reader over the gateway port.
 * @param {Function} readLeaderRows - (tableName, sql, params, readOptions) ->
 *   Promise<gateway read result>, the readOwnerFact reader port.
 * @return {Readonly<{readRows: Function, readRowBatches: Function}>} The
 *   reader. Both throw ArtifactPayloadStoreError STORE_UNAVAILABLE.
 */
function createStoreOwnerFactReader(readLeaderRows) {
  async function readAnswer(tableName, sql) {
    const answer = await readOwnerFact(readLeaderRows, {
      deadline: {timeoutMs: resolveControlPlaneQueryTimeoutMs()},
      floor: noPositionFloorOf(tableName),
      params: NO_PARAMS,
      routingReadinessDimension:
        CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE,
      sql,
      tableName,
    });
    if (answer.state !== OWNER_FACT_STATE.READY) {
      failUnavailable(tableName, answer.reason, answer.retryAfterMs);
    }
    return answer;
  }

  /**
   * Read one statement as an owner fact.
   * @param {string} tableName - An artifact system table.
   * @param {string} sql - The SELECT, parameters rendered inline.
   * @return {Promise<Array<Object>>} The READY rows.
   */
  async function readRows(tableName, sql) {
    return ownerFactRows(await readAnswer(tableName, sql));
  }

  /**
   * Read several statements of one table as one logical read: every batch is
   * an owner fact and all of them name the same serving replica and term, or
   * the read is unavailable (a leader change between batches could otherwise
   * join two read points into one set).
   * @param {string} tableName - An artifact system table.
   * @param {Array<string>} statements - The batch SELECTs, in order.
   * @return {Promise<Array<Object>>} The rows of every batch, in order.
   */
  async function readRowBatches(tableName, statements) {
    const rows = [];
    let servedBy = null;
    for (const sql of statements) {
      const answer = await readAnswer(tableName, sql);
      const identity = servingIdentityOf(answer.witness);
      if (servedBy !== null && identity !== servedBy) {
        failUnavailable(
          tableName, OWNER_FACT_UNAVAILABLE_REASON.UNEXPECTED_SERVING_REPLICA);
      }
      servedBy = identity;
      rows.push(...ownerFactRows(answer));
    }
    return rows;
  }

  return Object.freeze({readRowBatches, readRows});
}

export {createStoreOwnerFactReader};
