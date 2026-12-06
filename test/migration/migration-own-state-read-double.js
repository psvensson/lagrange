// The one committed-read double of the migration coordinator's control plane
// (Quest migration-reaches-terminal-without-external-event, scope amendment
// O1): the coordinator reads its own state through the control-plane
// gateway's leader-qualified owner-fact read and drives only on the node whose
// replica of schema_migrations-p1 serves it, so every double of that control
// plane models the same route.
// - attachOwnStateReads(sqlCore): a double whose rows come from its own
//   statement answers (sqlCore.executeQuery, looked up at each read, so a
//   test's wrapper of it still applies) gains the node's record replica and
//   the gateway read. The replica answers as a receiver does: with a witness
//   while it leads and has applied the read's floor, otherwise with the typed
//   refusal (not leader, below the floor). Its default (leading, fully
//   applied) answers every read: existing schedules behave as before.
// - leaderReceiverGateway(serviceFor): a real group's reads, sent as the
//   production owner-fact request to a real PartitionService's
//   handleRemoteQuery, its wire row set decoded as the sender's executor does.
import {INITIAL_PARTITION_IDS} from '../../src/bootstrap/system-table-schemas-constants.js';
import {OWNER_FACT_UNAVAILABLE_REASON} from
  '../../src/control-plane/control-plane-owner-fact-read-contract.js';
import {CONTROL_PLANE_READ_LEADER_MODE} from
  '../../src/control-plane/control-plane-system-table-gateway-constants.js';
import {
  createDefaultPartitionRequestBuilder,
  decodePartitionResponseRows,
} from '../../src/query/query-executor-partition-request-builders.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';

const RECORD_PARTITION_ID = INITIAL_PARTITION_IDS.schema_migrations;
const OWN_STATE_TABLES = new Set(['schema_migrations', 'schema_migration_partitions']);
const DOUBLE_NODE_ID = 'migration-double-node';

function refusal(reason) {
  return {success: false, error: reason, failureCode: reason, rows: []};
}

/**
 * Give a double's sqlCore the committed-read route of the coordinator's own
 * state: the node's record replica (partitionServicesProvider) and the
 * gateway's owner-fact read over the double's own statement answers. An
 * existing gateway keeps every other method and every other read.
 * @param {Object} sqlCore - The double's sqlCore (mutated).
 * @param {Object} [options] - {nodeId}.
 * @return {Object} The replica's state: {leads, appliedIndex (null: fully
 *   applied), term}; a test sets it to express a follower, a replica behind
 *   a floor, or a deposed leader.
 */
function attachOwnStateReads(sqlCore, {nodeId = DOUBLE_NODE_ID} = {}) {
  const replicaId = `${RECORD_PARTITION_ID}-${nodeId}`;
  const replica = {leads: true, appliedIndex: null, term: 1};
  const witnessOf = (partitionId, floor) => {
    const appliedIndex = replica.appliedIndex ?? floor.index;
    return {state: 'observed', partitionId, role: RAFT_ROLE.LEADER, servingNodeId: nodeId,
      servingReplicaId: replicaId, observedAtMs: 0, term: Math.max(replica.term, floor.term),
      appliedIndex, commitIndex: appliedIndex, currentTermApplied: true,
      leaderRead: {kind: 'owner_fact', floor: {...floor}}};
  };
  const readOwnState = async (tableName, sql, params, floor) => {
    if (!replica.leads) return refusal(OWNER_FACT_UNAVAILABLE_REASON.NOT_LEADER);
    if (replica.appliedIndex !== null && replica.appliedIndex < floor.index) {
      return refusal(OWNER_FACT_UNAVAILABLE_REASON.BELOW_INDEX_FLOOR);
    }
    const answer = await sqlCore.executeQuery(sql, params);
    return answer?.success === true ? {success: true, rows: answer.rows, rowSetComplete: true,
      readAuthorityWitness: witnessOf(INITIAL_PARTITION_IDS[tableName], floor)} : answer;
  };
  const base = sqlCore.getControlPlaneSystemTableGateway?.() ?? null;
  const gateway = Object.assign(Object.create(base), {
    readAuthoritativeRows(tableName, sql, params, options = {}) {
      if (OWN_STATE_TABLES.has(tableName) && options.ownerFactFloor) {
        return readOwnState(tableName, sql, params, options.ownerFactFloor);
      }
      if (typeof base?.readAuthoritativeRows !== 'function') {
        throw new Error(`the double has no gateway read for ${tableName}`);
      }
      return base.readAuthoritativeRows(tableName, sql, params, options);
    },
  });
  sqlCore.getControlPlaneSystemTableGateway = () => gateway;
  sqlCore.partitionServicesProvider = () => new Map([[replicaId,
    {partitionId: RECORD_PARTITION_ID, nodeId, replicaId}]]);
  return replica;
}

/**
 * A gateway whose own-state reads are the production owner-fact request sent
 * to a real PartitionService's receiver (handleRemoteQuery).
 * @param {Function} serviceFor - (tableName) => the PartitionService asked
 *   (the published leader, or any replica a test routes to).
 * @return {Object} {readAuthoritativeRows}.
 */
function leaderReceiverGateway(serviceFor) {
  return {
    async readAuthoritativeRows(tableName, sql, params, options = {}) {
      const service = serviceFor(tableName);
      const request = createDefaultPartitionRequestBuilder({
        executionOptions: {
          readAuthority: Object.freeze({leaderMode: CONTROL_PLANE_READ_LEADER_MODE.REQUIRED}),
          ownerFactFloor: Object.freeze({...options.ownerFactFloor}),
        },
        forRead: true, params, partitionId: service.partitionId, sql,
      })();
      const answer = await service.handleRemoteQuery(structuredClone(request));
      // The receiver's wire row set, decoded as the sender's executor does.
      return {...answer, rows: decodePartitionResponseRows(answer, {}).rows};
    },
  };
}

export {attachOwnStateReads, leaderReceiverGateway};
