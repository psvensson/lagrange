/**
 * Quest artifact-payload-absence-owner-fact-read: every absence or
 * completeness conclusion of the artifact payload store is decided on the
 * owner fact of the artifact partitions, never on a replica that merely
 * answered a plain read.
 *
 * REAL: the store (createArtifactPayloadStore) composed by the production
 * seam attachArtifactPayloadStore; the SQLQueryEngine and, under it, the
 * QueryExecutor routing and executeOnPartition delivery (including the
 * fall-through of a plain read to the next candidate on a transient
 * failure); the real ControlPlaneSystemTableGateway, the real
 * CDCIntegrationService authoritative read flow and the real readOwnerFact
 * over them; the real leader-read predicate (leaderReadWitnessRefusal) that
 * the receiver double applies to the witness it builds.
 * SUBSTITUTED (each named here, none hidden):
 *  - the replicas: two per-replica SQLite databases per artifact partition
 *    (a leads, b follows) with the production table schemas behind a
 *    message-router double. The receiver is a double, not PartitionService:
 *    it answers a plain read from its local database with no read-point check
 *    (as the real receiver does when the request carries no leaderRead
 *    field), and answers a leader-qualified read by building the witness
 *    from the replica's role, term, applied and commit numbers and refusing
 *    with the real predicate. The real receiver's raft observation is NOT
 *    exercised here (tier B, test/cdc/cdc-owner-fact-artifact-chunks.test.js,
 *    runs it on a real raft group for the chunks table);
 *  - the routing snapshot: a mock system cache whose partitions rows publish
 *    the leader and whose services rows list the replicas;
 *  - the CDC service has no partition services and no transport readiness
 *    (it reaches the replicas only through the owner-RPC lane).
 *
 * One injected schedule, no timer, no retry loop, no sleep. Every chunk write
 * lands on the leader a and is mirrored to b, except as the schedule says:
 *  - lagLastChunkOnFollower: b does not receive the last chunk insert;
 *  - leaderSealReadsFail: every chunk read (seal-time, or a chunk row read) delivered to the leader
 *    fails with the transport timeout until the test restores the leader (the
 *    delivery layer under the owner fact retries a transient failure itself,
 *    so one failed delivery is absorbed there and proves nothing here);
 *  - freshLeaderAtSeal: at the last chunk insert the leadership moves to b in
 *    a later term, b knows the commit of that insert but has not applied it.
 */

import Database from 'better-sqlite3';

import {test} from '../../src/test-helpers/tap.js';
import {CDCIntegrationService} from '../../src/cdc/cdc-integration-service.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {
  ARTIFACT_PAYLOAD_CHUNKS_SCHEMA,
  ARTIFACT_PAYLOAD_STATE,
  ARTIFACT_PAYLOADS_SCHEMA,
} from '../../src/bootstrap/system-table-artifact-schema-definitions.js';
import {
  generateCreateIndexSQL,
  generateCreateTableSQL,
} from '../../src/bootstrap/system-table-schema-sql.js';
import {INITIAL_PARTITION_IDS, SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {
  attachArtifactPayloadStore,
} from '../../src/bootstrap/shared/artifact-payload-store-setup.js';
import {
  CONTROL_PLANE_READINESS_DIMENSION,
} from '../../src/control-plane/control-plane-readiness-constants.js';
import {
  OWNER_FACT_UNAVAILABLE_REASON,
  leaderReadOf,
  leaderReadWitnessRefusal,
} from '../../src/control-plane/control-plane-owner-fact-read-contract.js';
import {
  OWNER_FACT_STATE,
  ownerFactRows,
  readOwnerFact,
} from '../../src/control-plane/control-plane-owner-fact-read.js';
import {
  readAuthoritativeControlPlaneRows,
} from '../../src/control-plane/control-plane-system-table-gateway.js';
import {
  buildChunkLayout,
  sha256DigestOf,
} from '../../src/service/artifact-payload-store-contract.js';
import {
  seedPartitionRow,
  seedTableRow,
} from '../../src/bootstrap/seed-foundation-rows.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {TRANSPORT_ERROR_MSG} from '../../src/constants/transport.js';
import {
  ROUTER_MESSAGE_TIMEOUT_ERROR_CODE,
} from '../../src/transport/transport-error-codes.js';
import {buildDeliveryEnvelope} from
  '../../src/transport/transport-semantic-outcome.js';
import {
  createCommittedServeEligibilityOwner,
} from '../control-plane/serve-eligibility-test-support.js';
import {createMockSystemCache} from '../query/sql-query-engine-test-support.js';

const config = ConfigurationManager.getInstance();
if (!config.isInitialized()) {
  config.initialize();
}

const LEADER_NODE = 'node-a';
const FOLLOWER_NODE = 'node-b';
const PAYLOADS_PARTITION = INITIAL_PARTITION_IDS[SYSTEM_TABLE_NAME.ARTIFACT_PAYLOADS];
const CHUNKS_PARTITION =
  INITIAL_PARTITION_IDS[SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS];
const SEED_NOW_MS = 1_000_000;
const TEST_CHUNK_SIZE = 8;
const LEADER_TERM = 3;
const FRESH_LEADER_TERM = 4;
const OWNER_FACT_DEADLINE_MS = 5000;
// 37 bytes -> 5 chunks of 8, 8, 8, 8, 5 at TEST_CHUNK_SIZE.
const PAYLOAD_BYTES = Buffer.from('the-artifact-payload-bytes-0123456789', 'utf8');
const PAYLOAD_DIGEST = sha256DigestOf(PAYLOAD_BYTES);
const ARTIFACT_DIGEST = sha256DigestOf(Buffer.from('artifact-identity', 'utf8'));
const MEDIA_TYPE = 'application/wasm';
const CHUNK_LAYOUT = buildChunkLayout(PAYLOAD_BYTES, TEST_CHUNK_SIZE);
const CHUNK_INSERT_PATTERN = /^\s*INSERT INTO artifact_payload_chunks\b/iu;
const CHUNK_SELECT_PATTERN = /^\s*SELECT\b[^]*\bFROM artifact_payload_chunks\b/iu;
const SELECT_PATTERN = /^\s*SELECT\b/iu;
// The typed retryable outcome of an unavailable owner fact: the store's
// existing code, which the lifecycle already classifies as STORE_UNAVAILABLE.
const STORE_UNAVAILABLE_CODE = 'artifact_payload_store_unavailable';
const ABSENCE_CODES = Object.freeze([
  'artifact_payload_chunk_missing',
  'artifact_payload_missing',
]);

function timeoutError() {
  return Object.assign(new Error(TRANSPORT_ERROR_MSG.MESSAGE_TIMEOUT), {
    code: ROUTER_MESSAGE_TIMEOUT_ERROR_CODE,
  });
}

function replicaDatabase(schema) {
  const db = new Database(':memory:');
  db.exec(generateCreateTableSQL(schema));
  for (const sql of generateCreateIndexSQL(schema)) db.exec(sql);
  return db;
}

function answer(body) {
  return buildDeliveryEnvelope({acknowledged: true}, body);
}

/**
 * Apply one statement to a replica's database and shape the answer body.
 * @param {Object} replica The replica double.
 * @param {string} sql The statement.
 * @return {Object} The answer body.
 */
function executeOnReplica(replica, sql, params = []) {
  const bound = Array.isArray(params) ? params : [];
  const statement = replica.db.prepare(sql);
  if (statement.reader) {
    const rows = statement.all(...bound);
    return {count: rows.length, rows, success: true};
  }
  return {changes: statement.run(...bound).changes, count: 0, rows: [], success: true};
}

function addressOf(nodeId, partitionId) {
  return `${nodeId}/partition/${partitionId}`;
}

/**
 * The witness a replica double builds for a leader-qualified read: the same
 * fields PartitionService's readAuthorityWitnessOf builds from its raft
 * observation, here from the double's own role, term and log numbers.
 * @param {Object} replica The replica double.
 * @param {Object} read The parsed leaderRead field.
 * @return {Object} The witness.
 */
function witnessOf(replica, read) {
  return Object.freeze({
    state: 'observed',
    partitionId: replica.partitionId,
    servingNodeId: replica.nodeId,
    servingReplicaId: `${replica.partitionId}-${replica.nodeId}`,
    term: replica.term,
    appliedIndex: replica.applied,
    commitIndex: replica.commit,
    currentTermApplied: true,
    role: replica.role,
    leaderRead: read,
    observedAtMs: SEED_NOW_MS,
  });
}

/**
 * The replicas behind the message-router double and the injected schedule.
 * @param {{lagLastChunkOnFollower: boolean, leaderSealReadsFail: boolean,
 *   freshLeaderAtSeal: boolean}} schedule The one injected schedule.
 * @param {Object} routing {partitions, services}: the mock system cache's
 *   live rows, changed when a leadership change publishes.
 * @return {Object} {messageRouter, services, trace}; the trace records what
 *   each replica answered, so a failure reports which replica concluded what.
 */
function createReplicatedArtifactPartitions(schedule, routing) {
  const replicas = new Map();
  const services = [];
  const logIndexOf = new Map();
  for (const [partitionId, schema] of [
    [PAYLOADS_PARTITION, ARTIFACT_PAYLOADS_SCHEMA],
    [CHUNKS_PARTITION, ARTIFACT_PAYLOAD_CHUNKS_SCHEMA],
  ]) {
    logIndexOf.set(partitionId, 0);
    for (const nodeId of [LEADER_NODE, FOLLOWER_NODE]) {
      replicas.set(addressOf(nodeId, partitionId), {
        applied: 0,
        commit: 0,
        db: replicaDatabase(schema),
        nodeId,
        partitionId,
        role: nodeId === LEADER_NODE ? RAFT_ROLE.LEADER : RAFT_ROLE.FOLLOWER,
        term: LEADER_TERM,
      });
      services.push({
        address: addressOf(nodeId, partitionId),
        node_id: nodeId,
        partition_id: partitionId,
        raft_role: nodeId === LEADER_NODE ? 'leader' : 'follower',
        service_id: `${partitionId}-${nodeId}`,
        service_type: 'partition',
        status: 'active',
      });
    }
  }
  const trace = {chunkInserts: 0, sealReadFailures: 0, reads: []};
  const peerOf = (replica) => replicas.get(addressOf(
    replica.nodeId === LEADER_NODE ? FOLLOWER_NODE : LEADER_NODE,
    replica.partitionId));

  function moveLeadershipToFollower(partitionId) {
    const oldLeader = replicas.get(addressOf(LEADER_NODE, partitionId));
    const newLeader = replicas.get(addressOf(FOLLOWER_NODE, partitionId));
    oldLeader.role = RAFT_ROLE.FOLLOWER;
    newLeader.role = RAFT_ROLE.LEADER;
    newLeader.term = FRESH_LEADER_TERM;
    routing.partitions.find((row) => row.partition_id === partitionId)
      .leader_node_id = FOLLOWER_NODE;
    for (const row of routing.services) {
      if (row.partition_id === partitionId) {
        row.raft_role = row.node_id === FOLLOWER_NODE ? 'leader' : 'follower';
      }
    }
  }

  // A write is applied by the replica it was delivered to and replicated to
  // its peer, except as the schedule says for the last chunk insert.
  function replicate(replica, sql, params, index) {
    const peer = peerOf(replica);
    const isLastChunk = CHUNK_INSERT_PATTERN.test(sql) &&
      trace.chunkInserts === CHUNK_LAYOUT.length;
    if (isLastChunk && schedule.lagLastChunkOnFollower) {
      return;
    }
    if (isLastChunk && schedule.freshLeaderAtSeal) {
      // The commit reaches b, its apply of that entry has not happened.
      peer.commit = index;
      peer.applied = index - 1;
      moveLeadershipToFollower(replica.partitionId);
      return;
    }
    executeOnReplica(peer, sql, params);
    peer.applied = index;
    peer.commit = index;
  }

  function applyWrite(replica, sql, params = []) {
    const body = executeOnReplica(replica, sql, params);
    if (CHUNK_INSERT_PATTERN.test(sql)) trace.chunkInserts += 1;
    const index = logIndexOf.get(replica.partitionId) + 1;
    logIndexOf.set(replica.partitionId, index);
    replica.applied = index;
    replica.commit = index;
    replicate(replica, sql, params, index);
    return body;
  }

  function readFails(replica, sql) {
    const allChunksWritten = trace.chunkInserts === CHUNK_LAYOUT.length;
    return replica.nodeId === LEADER_NODE && allChunksWritten &&
      CHUNK_SELECT_PATTERN.test(sql) && schedule.leaderSealReadsFail;
  }

  function traceChunkRead(replica, sql, read, outcome) {
    if (trace.chunkInserts === CHUNK_LAYOUT.length &&
        CHUNK_SELECT_PATTERN.test(sql)) {
      trace.reads.push({
        address: addressOf(replica.nodeId, replica.partitionId),
        qualified: read !== undefined,
        outcome,
      });
    }
  }

  // A leader-qualified read: the witness is built from the replica's state and
  // judged by the real leader-read predicate before any row is read.
  function answerQualifiedRead(replica, sql, requested) {
    const read = leaderReadOf(requested);
    const witness = witnessOf(replica, read);
    const refusal = leaderReadWitnessRefusal(witness,
      {partitionId: replica.partitionId, read});
    if (refusal !== null) {
      traceChunkRead(replica, sql, requested, `refused ${refusal}`);
      return {success: false, error: refusal, failureCode: refusal,
        partitionId: replica.partitionId, readAuthorityWitness: witness};
    }
    const body = executeOnReplica(replica, sql);
    traceChunkRead(replica, sql, requested, `${body.rows.length} chunk rows`);
    return {...body, partitionId: replica.partitionId,
      readAuthorityWitness: witness, rowSetComplete: true};
  }

  function answerRead(replica, message) {
    const sql = message.sql;
    if (readFails(replica, sql)) {
      trace.sealReadFailures += 1;
      traceChunkRead(replica, sql, message.leaderRead, 'transport timeout');
      throw timeoutError();
    }
    if (message.leaderRead !== undefined) {
      return answerQualifiedRead(replica, sql, message.leaderRead);
    }
    const body = executeOnReplica(replica, sql);
    traceChunkRead(replica, sql, undefined, `${body.rows.length} chunk rows`);
    return body;
  }

  const messageRouter = {
    async deliver(address, message) {
      const replica = replicas.get(address);
      return answer(SELECT_PATTERN.test(message.sql || '') ?
        answerRead(replica, message) :
        applyWrite(replica, message.sql, message.params));
    },
  };
  return {messageRouter, services, trace};
}

/**
 * The production composition over the substituted replicas: the engine runs
 * on the follower's node, so a plain read that leaves the leader falls
 * through to the local replica b first.
 * @param {Object} injected The injected schedule.
 * @return {Object} {engine, failLeader, restoreLeader, store, trace};
 *   failLeader starts and restoreLeader ends the leader's chunk read failures
 *   (once every chunk is written).
 */
function composeStore(injected) {
  const schedule = {...injected};
  const schemas = [ARTIFACT_PAYLOADS_SCHEMA, ARTIFACT_PAYLOAD_CHUNKS_SCHEMA];
  const tables = schemas.map((schema) => seedTableRow(schema, SEED_NOW_MS));
  const partitions = schemas.map((schema) =>
    seedPartitionRow(schema, LEADER_NODE, SEED_NOW_MS));
  const routingServices = [];
  const systemCache = createMockSystemCache(tables, partitions, routingServices);
  const replicas = createReplicatedArtifactPartitions(schedule, systemCache);
  routingServices.push(...replicas.services);
  const sqlQueryEngine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter: replicas.messageRouter,
    nodeId: FOLLOWER_NODE,
    systemCache,
  });
  sqlQueryEngine.cdcIntegrationService = new CDCIntegrationService({
    messageRouter: replicas.messageRouter,
    nodeId: FOLLOWER_NODE,
    sqlQueryEngine,
    systemTableCache: systemCache,
  });
  const store = attachArtifactPayloadStore({
    serviceLifecycleCommandOwner: {},
    sqlQueryEngine,
    tunables: {chunkSizeBytes: TEST_CHUNK_SIZE},
  });
  return {
    engine: sqlQueryEngine,
    failLeader() {
      schedule.leaderSealReadsFail = true;
    },
    restoreLeader() {
      schedule.leaderSealReadsFail = false;
    },
    store,
    trace: replicas.trace,
  };
}

/**
 * The calls the PUBLISH SERVICE ARTIFACT statements make on the store:
 * the begin action calls beginStagedPayload, each chunk action calls
 * putStagedChunk and the seal action calls sealStagedPayload
 * (service-lifecycle-publish-handler.js handleBeginAction, handleChunkAction,
 * handleSealAction). The manifest identity step of begin and seal is not part
 * of the store and is not driven here.
 * @param {Object} store The store.
 * @return {Promise<Object>} {sealed} or {error} of the seal.
 */
async function publishThroughStoreEntryPoints(store) {
  const identity = {
    artifactDigest: ARTIFACT_DIGEST,
    chunkCount: CHUNK_LAYOUT.length,
    mediaType: MEDIA_TYPE,
    payloadDigest: PAYLOAD_DIGEST,
    totalSize: PAYLOAD_BYTES.length,
  };
  await store.beginStagedPayload(identity);
  for (const chunk of CHUNK_LAYOUT) {
    await store.putStagedChunk({
      artifactDigest: ARTIFACT_DIGEST,
      chunkBytes: chunk.chunkBytes.toString('base64'),
      chunkDigest: chunk.chunkDigest,
      chunkNumber: chunk.chunkNumber,
      chunkSize: chunk.chunkSize,
      payloadDigest: PAYLOAD_DIGEST,
    });
  }
  try {
    return {sealed: await store.sealStagedPayload(identity)};
  } catch (error) {
    return {error};
  }
}

function describeOutcome(outcome, trace) {
  const result = outcome.error ?
    `${outcome.error.code}: ${outcome.error.message} ` +
      `${JSON.stringify(outcome.error.detail)}` :
    `sealed ${outcome.sealed.payload.state}`;
  return `${result}; seal-time chunk reads: ` +
    `${JSON.stringify(trace.reads)}`;
}

function ownerFactDraftOf(tableName, sql) {
  return {
    deadline: {timeoutMs: OWNER_FACT_DEADLINE_MS},
    floor: {index: 0, partitionId: INITIAL_PARTITION_IDS[tableName], term: 0},
    params: [],
    routingReadinessDimension:
      CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE,
    sql,
    tableName,
  };
}

function readThroughGateway(engine, draft) {
  return readOwnerFact((table, sql, params, options) =>
    readAuthoritativeControlPlaneRows(
      engine.controlPlaneSystemTableGateway, table, sql, params, options),
  draft);
}

const CHUNK_PROBE_SQL = 'SELECT chunk_number FROM artifact_payload_chunks ' +
  'ORDER BY chunk_number';

test('harness: the real owner fact over the replica doubles is READY from the ' +
  'leader and typed unavailable from a leader behind its commit', async (t) => {
  const ready = composeStore({freshLeaderAtSeal: false,
    lagLastChunkOnFollower: false, leaderSealReadsFail: false});
  await publishThroughStoreEntryPoints(ready.store);
  const readyAnswer = await readThroughGateway(ready.engine,
    ownerFactDraftOf(SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS, CHUNK_PROBE_SQL));
  t.equal(readyAnswer.state, OWNER_FACT_STATE.READY,
    `leader answer: ${JSON.stringify(readyAnswer)}`);
  t.equal(ownerFactRows(readyAnswer).length, CHUNK_LAYOUT.length,
    'every chunk row is in the leader answer');
  t.equal(readyAnswer.witness.servingNodeId, LEADER_NODE,
    'the serving replica is the leader a');

  const behind = composeStore({freshLeaderAtSeal: true,
    lagLastChunkOnFollower: false, leaderSealReadsFail: false});
  await publishThroughStoreEntryPoints(behind.store);
  const behindAnswer = await readThroughGateway(behind.engine,
    ownerFactDraftOf(SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS, CHUNK_PROBE_SQL));
  t.equal(behindAnswer.state, OWNER_FACT_STATE.UNAVAILABLE,
    `fresh leader answer: ${JSON.stringify(behindAnswer)}`);
  t.equal(behindAnswer.reason, OWNER_FACT_UNAVAILABLE_REASON.APPLY_BEHIND_COMMIT,
    'the refusal is the apply-behind-commit predicate');
  t.end();
});

test('control: the follower lags the last chunk but the leader answers the ' +
  'seal read through the owner fact, so the seal succeeds', async (t) => {
  const {store, trace} = composeStore({
    freshLeaderAtSeal: false,
    lagLastChunkOnFollower: true,
    leaderSealReadsFail: false,
  });

  const outcome = await publishThroughStoreEntryPoints(store);

  t.equal(outcome.sealed?.payload.state, ARTIFACT_PAYLOAD_STATE.SEALED,
    describeOutcome(outcome, trace));
  t.same(
    trace.reads,
    Array.from({length: CHUNK_LAYOUT.length}, () => ({
      address: addressOf(LEADER_NODE, CHUNKS_PARTITION),
      outcome: '1 chunk rows',
      qualified: true,
    })),
    'every single-chunk seal read was a leader-qualified read answered by the leader a',
  );
  t.end();
});

test('control: the follower is fully mirrored and the leader answer fails, ' +
  'so the seal is typed unavailable and the same seal succeeds once the ' +
  'leader answers', async (t) => {
  const {restoreLeader, store, trace} = composeStore({
    freshLeaderAtSeal: false,
    lagLastChunkOnFollower: false,
    leaderSealReadsFail: true,
  });
  const failed = await publishThroughStoreEntryPoints(store);
  t.equal(failed.error?.code, STORE_UNAVAILABLE_CODE,
    describeOutcome(failed, trace));
  t.equal(failed.error?.detail?.reason, OWNER_FACT_UNAVAILABLE_REASON.READ_FAILED,
    'the unavailable outcome names the owner-fact reason');

  restoreLeader();
  const sealed = await store.sealStagedPayload({
    artifactDigest: ARTIFACT_DIGEST,
    chunkCount: CHUNK_LAYOUT.length,
    mediaType: MEDIA_TYPE,
    payloadDigest: PAYLOAD_DIGEST,
    totalSize: PAYLOAD_BYTES.length,
  });
  t.equal(sealed.payload.state, ARTIFACT_PAYLOAD_STATE.SEALED,
    'the same seal, repeated, seals once the leader answers');
  t.ok(trace.sealReadFailures >= 1, 'the leader failed before it was restored');
  t.end();
});

test('the seal never concludes chunk absence from a follower that lags the ' +
  'last chunk write when the leader answer fails', async (t) => {
  const {store, trace} = composeStore({
    freshLeaderAtSeal: false,
    lagLastChunkOnFollower: true,
    leaderSealReadsFail: true,
  });

  const outcome = await publishThroughStoreEntryPoints(store);

  t.ok(trace.sealReadFailures >= 1,
    'the schedule fired: the leader seal read failed');
  t.equal(outcome.error?.code, STORE_UNAVAILABLE_CODE,
    `the seal returns the typed retryable unavailable outcome: ${
      describeOutcome(outcome, trace)}`);
  t.equal(outcome.error?.detail?.reason,
    OWNER_FACT_UNAVAILABLE_REASON.READ_FAILED,
    'the outcome carries the owner-fact reason');
  t.notOk(ABSENCE_CODES.includes(outcome.error?.code),
    `no absence conclusion: ${describeOutcome(outcome, trace)}`);
  t.notOk(trace.reads.some((read) =>
    read.address.startsWith(FOLLOWER_NODE) && read.outcome.endsWith('chunk rows')),
  'no follower answered a chunk read for the seal');
  t.end();
});

test('a fresh leader whose apply is behind its commit makes the seal typed ' +
  'unavailable, never chunk-missing', async (t) => {
  const {store, trace} = composeStore({
    freshLeaderAtSeal: true,
    lagLastChunkOnFollower: false,
    leaderSealReadsFail: false,
  });

  const outcome = await publishThroughStoreEntryPoints(store);

  t.equal(outcome.error?.code, STORE_UNAVAILABLE_CODE,
    describeOutcome(outcome, trace));
  t.equal(outcome.error?.detail?.reason,
    OWNER_FACT_UNAVAILABLE_REASON.APPLY_BEHIND_COMMIT,
    'the outcome carries the apply-behind-commit reason');
  t.notOk(ABSENCE_CODES.includes(outcome.error?.code),
    `no absence conclusion: ${describeOutcome(outcome, trace)}`);
  t.end();
});

function lastChunkRequest() {
  const chunk = CHUNK_LAYOUT.at(-1);
  return {
    artifactDigest: ARTIFACT_DIGEST,
    chunkBytes: chunk.chunkBytes.toString('base64'),
    chunkDigest: chunk.chunkDigest,
    chunkNumber: chunk.chunkNumber,
    chunkSize: chunk.chunkSize,
    payloadDigest: PAYLOAD_DIGEST,
  };
}

async function errorOf(promise) {
  try {
    await promise;
    return null;
  } catch (error) {
    return error;
  }
}

const CHUNK_CONFLICT_CODES = Object.freeze([
  'artifact_payload_query_failed',
  'artifact_payload_conflicting_payload',
]);

// The chunk entry point concludes the absence of ONE chunk row in two places:
// for a chunk put on an already SEALED payload (here, through the production
// fall-through) and after a failed chunk INSERT, a retry whose first
// acknowledgement was lost (store level, artifact-payload-store-owner-fact-
// read.test.js: the engine retries a refused write for about 30 s before the
// store sees the duplicate-key failure, which no witness should wait for).
test('control: a chunk put on a sealed payload is idempotent when ' +
  'the leader answers, although the follower lags that chunk', async (t) => {
  const {store} = composeStore({
    freshLeaderAtSeal: false,
    lagLastChunkOnFollower: true,
    leaderSealReadsFail: false,
  });
  await publishThroughStoreEntryPoints(store);

  const retried = await store.putStagedChunk(lastChunkRequest());

  t.equal(retried.chunkNumber, CHUNK_LAYOUT.length - 1);
  t.equal(retried.alreadySealed, true, 'the retry saw the sealed payload');
  t.end();
});

test('a chunk put on a SEALED payload whose leader answer fails is typed ' +
  'unavailable, never a conflict concluded from the lagging follower',
async (t) => {
  const {failLeader, store} = composeStore({
    freshLeaderAtSeal: false,
    lagLastChunkOnFollower: true,
    leaderSealReadsFail: false,
  });
  const published = await publishThroughStoreEntryPoints(store);
  t.equal(published.sealed?.payload.state, ARTIFACT_PAYLOAD_STATE.SEALED,
    'setup: sealed through the leader');
  failLeader();

  const error = await errorOf(store.putStagedChunk(lastChunkRequest()));

  t.equal(error?.code, STORE_UNAVAILABLE_CODE,
    `typed unavailable: ${error?.code} ${error?.message}`);
  t.equal(error?.detail?.reason, OWNER_FACT_UNAVAILABLE_REASON.READ_FAILED);
  t.notOk(CHUNK_CONFLICT_CODES.includes(error?.code), 'not a conflict');
  t.end();
});
