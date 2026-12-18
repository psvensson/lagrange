/**
 * Live local 3-node MovieLens end-to-end runner for Lagrange's Tier 1 daily
 * merge gate (zero Docker, zero hardcoded ports, loopback 127.0.0.1 only).
 */

import {existsSync, realpathSync} from 'node:fs';
import {resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {Client} from 'pg';
import {AdminWsClient} from '../../scripts/examples/admin-ws-client.js';
import {resolveTestMachineFactor, scaleByMachineFactor} from '../../scripts/test-machine-factor.js';
import {BOOTSTRAP_API_ROUTE} from '../../src/bootstrap/bootstrap-api-constants.js';
import {HTTP_STATUS, SERVICE_TYPE, STATE, TABLES} from '../../src/constants/index.js';
import {META_SERVICE_ID} from '../../src/constants/wasm-meta.js';
import {SERVICE_INSTALL_CATALOG_MESSAGE} from '../../src/control-plane/owners/service-install-catalog-contract.js';
import {CONTROL_PLANE_PUBLICATION_STATUS} from '../../src/control-plane/publication-owner-constants.js';
import {isTerminalReplicaOperationRecord} from '../../src/rebalancer/replica-operation-progress.js';
import {refuseUnderProbe} from '../../src/test-helpers/probe-guard.js';
import {readUpperStateField} from '../../src/utils/state-field-read.js';
import {EP_COL} from '../../src/wasm-service/service-endpoint-builder.js';
import {WASM_SERVICE_HEALTH_STATUS, WASM_SERVICE_PROTOCOL} from '../../src/wasm-service/wasm-service-constants.js';
import {
  DEMO_PGWIRE_AUTH, MOVIELENS_CALL_BINDING_NAME, MOVIELENS_CALL_SERVICE_ID,
  buildMovieLensServiceArtifacts, deployMovieLensCallBinding,
  invokeMovieLensCallBinding, scalePostgresWireListener,
} from './affinity-demo-binding-service.js';
import {topNRowsEqual} from './affinity-demo-evidence.js';
import {queryRows, startLocalCluster} from './cluster-harness.js';
import {createRatingsTableWithRetry} from './lagrange-loader.js';
import {RATINGS_AGGREGATE_SQL, RATINGS_FILE, TOP_N, rankMovieQuality} from './movie-ranking.js';
import {loadMovielensPublicRequestDataset} from './movielens-public-request-workload-dataset.js';

const NODE_COUNT = 3;
const LOOPBACK_HOST = '127.0.0.1';
const BIND_ALL_HOST = '0.0.0.0';
const WILDCARD_IPV6_HOST = '::';
const LOCALHOST_NAME = 'localhost';
const SYNTHETIC_HOST_IDS = Object.freeze([
  'movielens-e2e-host-0', 'movielens-e2e-host-1', 'movielens-e2e-host-2',
]);
// Canonical (movie_id, user_id, rating_ts) prefix from MovieLens 100K: 4,800
// rows span movies 1..28, where both boundary movies (1 and 28) sit inside the
// true top-10 so single-partition `lagrange.service.js` `topnRun` matches the
// distributed SQL oracle on all 10 ranks without waiting 60s+ for a split.
const DEFAULT_ROW_LIMIT = 4800;
const INSERT_BATCH_SIZE = 500;
const MIN_REPLICA_HOLDER_NODES = 2;
const DEFAULT_LOG_LEVEL = 'warn';
const SERVICE_ARTIFACTS_DIRNAME = 'service-artifacts';
const LOAD_LANE_SUFFIX = '?lane=load';
const NODE_STATUS_ACTIVE = 'active';
const MEMBERSHIP_PUBLICATION_KIND = 'cluster_membership';
const RATINGS_TABLE_NAME = 'ratings';
const LOG_TAIL_LINES = 60;
const PG_CONNECT_TIMEOUT_MS = 5_000;
const INSTALL_RETRY_DELAY_MS = 2_000;
const INSTALL_MAX_ATTEMPTS = 30;
const IDEMPOTENT_INSTALL_STATEMENT = /^\s*INSTALL\b/iu;
const RUN_STATUS = Object.freeze({PASS: 'PASS', FAIL: 'FAIL'});

const SQL_QUERY = Object.freeze({
  ACTIVE_NODES: `SELECT node_id, status FROM ${TABLES.NODES}`,
  NODE_ADDRESSES: `SELECT node_id, node_address FROM ${TABLES.NODES}`,
  PGWIRE_ENDPOINTS:
    `SELECT ${EP_COL.NODE_ID}, ${EP_COL.ADDRESS}, ${EP_COL.PORT}, ${EP_COL.HEALTH_STATUS} ` +
    `FROM ${TABLES.SERVICE_ENDPOINTS} ` +
    `WHERE ${EP_COL.PROTOCOL} = '${WASM_SERVICE_PROTOCOL.POSTGRESQL}' ` +
    `AND ${EP_COL.SERVICE_ID} = '${META_SERVICE_ID.POSTGRES_WIRE}'`,
  PUBLICATIONS:
    'SELECT publication_id, publication_kind, publication_epoch, status, ' +
    `published_active_node_ids FROM ${TABLES.CONTROL_PLANE_PUBLICATIONS}`,
  REPLICA_OPERATIONS:
    'SELECT operation_id, type, partition_id, status, workflow_step, ' +
    `completed_at, updated_at FROM ${TABLES.REPLICA_OPERATIONS}`,
  RATINGS_COUNT: `SELECT COUNT(*) AS row_count FROM ${RATINGS_TABLE_NAME}`,
  PARTITIONS:
    `SELECT partition_id, table_name, leader_node_id, state FROM ${TABLES.PARTITIONS}`,
  SERVICES:
    `SELECT partition_id, node_id, service_type, status FROM ${TABLES.SERVICES}`,
  ATTRIBUTION:
    `SELECT node_id, service_id, access_json, published_at FROM ${TABLES.SERVICE_PARTITION_ACCESS}`,
});

const REFERENCE_BUDGET_MS = Object.freeze({
  ADMIN_READY: 60_000, CLUSTER_FORM: 120_000, READINESS: 120_000,
  SCHEMA_CREATE: 90_000, CROSS_NODE_COUNT: 45_000, REPLICA_SPREAD: 60_000,
  PGWIRE_READY: 90_000, CALL_BINDING: 90_000, ATTRIBUTION: 60_000,
  STOP_GRACE: 15_000, QUERY_TIMEOUT: 20_000, HTTP_FETCH_TIMEOUT: 10_000,
  POLL_INTERVAL: 1_000, CONNECT_POLL_INTERVAL: 250,
});

function buildE2eBudgets(machineFactor = resolveTestMachineFactor()) {
  const scale = (referenceMs) => scaleByMachineFactor(referenceMs, machineFactor);
  return Object.freeze({
    machineFactor,
    adminReadyMs: scale(REFERENCE_BUDGET_MS.ADMIN_READY),
    clusterFormMs: scale(REFERENCE_BUDGET_MS.CLUSTER_FORM),
    readinessMs: scale(REFERENCE_BUDGET_MS.READINESS),
    schemaCreateMs: scale(REFERENCE_BUDGET_MS.SCHEMA_CREATE),
    crossNodeCountMs: scale(REFERENCE_BUDGET_MS.CROSS_NODE_COUNT),
    replicaSpreadMs: scale(REFERENCE_BUDGET_MS.REPLICA_SPREAD),
    pgwireReadyMs: scale(REFERENCE_BUDGET_MS.PGWIRE_READY),
    callBindingMs: scale(REFERENCE_BUDGET_MS.CALL_BINDING),
    attributionMs: scale(REFERENCE_BUDGET_MS.ATTRIBUTION),
    stopGraceMs: scale(REFERENCE_BUDGET_MS.STOP_GRACE),
    queryTimeoutMs: scale(REFERENCE_BUDGET_MS.QUERY_TIMEOUT),
    httpFetchTimeoutMs: scale(REFERENCE_BUDGET_MS.HTTP_FETCH_TIMEOUT),
    pollIntervalMs: REFERENCE_BUDGET_MS.POLL_INTERVAL,
    connectPollIntervalMs: REFERENCE_BUDGET_MS.CONNECT_POLL_INTERVAL,
  });
}

function parsePublishedActiveNodeIds(rawValue) {
  if (Array.isArray(rawValue)) return rawValue.filter((entry) => typeof entry === 'string');
  if (typeof rawValue !== 'string' || rawValue.length === 0) return [];
  try {
    const parsed = JSON.parse(rawValue);
    return Array.isArray(parsed) ? parsed.filter((entry) => typeof entry === 'string') : [];
  } catch (error) {
    throw new Error(`Malformed published_active_node_ids JSON: ${error.message}`);
  }
}

function toPublishedMembershipCandidate(row, expectedSet) {
  const status = readUpperStateField(row?.status);
  const kind = String(row?.publication_kind ?? '').toLowerCase();
  if (status !== CONTROL_PLANE_PUBLICATION_STATUS.PUBLISHED ||
      kind !== MEMBERSHIP_PUBLICATION_KIND) {
    return null;
  }
  const publishedSet = new Set(parsePublishedActiveNodeIds(row.published_active_node_ids));
  if (![...expectedSet].every((id) => publishedSet.has(id))) return null;
  const epoch = Number(row.publication_epoch);
  return {
    publicationId: row.publication_id,
    publicationEpoch: Number.isFinite(epoch) ? epoch : 0,
    publishedNodeCount: publishedSet.size,
  };
}

function evaluatePublishedMembership(publicationRows, expectedNodeIds) {
  const expectedSet = new Set(expectedNodeIds);
  let bestMatch = null;
  for (const row of publicationRows) {
    const candidate = toPublishedMembershipCandidate(row, expectedSet);
    if (candidate && (!bestMatch || candidate.publicationEpoch > bestMatch.publicationEpoch)) {
      bestMatch = candidate;
    }
  }
  if (!bestMatch) {
    return Object.freeze({
      ready: false, publicationId: null, publicationEpoch: 0, publishedNodeCount: 0,
    });
  }
  return Object.freeze({ready: true, ...bestMatch});
}

function countInFlightReplicaOperations(operationRows) {
  let count = 0;
  for (const row of operationRows) {
    if (!isTerminalReplicaOperationRecord(row)) count += 1;
  }
  return count;
}

function selectDeterministicRatingsPrefix(ratings, limit = DEFAULT_ROW_LIMIT) {
  if (!Number.isInteger(limit) || limit <= 0 || limit > ratings.length) {
    throw new RangeError(`rowLimit must be in 1..${ratings.length}; received ${String(limit)}`);
  }
  const sorted = [...ratings].sort((left, right) =>
    (left.movie_id - right.movie_id) ||
    (left.user_id - right.user_id) ||
    (left.rating_ts - right.rating_ts));
  return sorted.slice(0, limit).map((row, index) => ({
    ratingId: index + 1,
    userId: row.user_id,
    movieId: row.movie_id,
    rating: row.rating,
    ratingTs: row.rating_ts,
  }));
}

function normalizeOracleTopN(rankedRows) {
  return rankedRows.map((row, index) => ({
    rank: index + 1, group_key: Number(row.movieId), agg_value: Number(row.score),
  }));
}

function normalizeCallBindingTopN(rawRows) {
  return rawRows.map((row, index) => ({
    rank: index + 1, group_key: Number(row.movie_id), agg_value: Number(row.score),
  }));
}

function assertTopNMatch(oracleTopN, callBindingTopN) {
  if (oracleTopN.length !== TOP_N) {
    throw new Error(`Distributed SQL oracle returned ${oracleTopN.length} rows; expected ${TOP_N}`);
  }
  if (!topNRowsEqual(oracleTopN, callBindingTopN)) {
    throw new Error(
      'CALL BINDING top-10 diverged from distributed SQL oracle.\n' +
      `Oracle: ${JSON.stringify(oracleTopN)}\n` +
      `CallBinding: ${JSON.stringify(callBindingTopN)}`,
    );
  }
}

function tailNodeLogs(nodeLogs, maxLines = LOG_TAIL_LINES) {
  return nodeLogs.map((entry) => {
    const lines = String(entry.text || '').split('\n').filter(Boolean);
    return {
      nodeId: entry.nodeId,
      readError: entry.readError || null,
      tailLines: lines.slice(-maxLines),
    };
  });
}

async function pollUntil(label, timeoutMs, pollIntervalMs, probe, sleepImpl = sleep) {
  const deadline = Date.now() + timeoutMs;
  let lastState = null;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const outcome = await probe();
      lastState = outcome.detail;
      lastError = null;
      if (outcome.ready === true) return outcome.value;
    } catch (error) {
      lastError = error.message;
    }
    if (Date.now() >= deadline) break;
    await sleepImpl(pollIntervalMs);
  }
  const detailText = lastError ? `lastError=${lastError}` : `lastState=${JSON.stringify(lastState)}`;
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms (${detailText})`);
}

async function fetchJsonWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {signal: controller.signal});
    const text = await response.text();
    const body = text.length > 0 ? JSON.parse(text) : null;
    return {status: response.status, body};
  } finally {
    clearTimeout(timer);
  }
}

async function probeNodeHttpHealth(node, timeoutMs) {
  const [livez, readyz] = await Promise.all([
    fetchJsonWithTimeout(`${node.restUrl}${BOOTSTRAP_API_ROUTE.LIVEZ}`, timeoutMs),
    fetchJsonWithTimeout(`${node.restUrl}${BOOTSTRAP_API_ROUTE.READYZ}`, timeoutMs),
  ]);
  const liveOk = livez.status === HTTP_STATUS.OK &&
    livez.body?.alive === true && livez.body?.nodeId === node.nodeId;
  const readyOk = readyz.status === HTTP_STATUS.OK && readyz.body?.ready === true;
  return {
    nodeId: node.nodeId, liveOk, readyOk,
    livezStatus: livez.status, readyzStatus: readyz.status,
    readyzReasons: readyz.body?.reasons || [],
  };
}

function recordMilestone(milestones, key, condition, elapsed) {
  if (condition && milestones[key] === null) milestones[key] = elapsed;
}

async function stepVerifyReadiness(cluster, budgets, deps = {}) {
  const queryImpl = deps.queryRows || queryRows;
  const probeHttp = deps.probeNodeHttpHealth || probeNodeHttpHealth;
  const sleepImpl = deps.sleep || sleep;
  const expectedNodeIds = cluster.nodes.map((node) => node.nodeId);
  const expectedSet = new Set(expectedNodeIds);
  const startedAt = Date.now();
  const milestones = {
    activeNodesMs: null, httpHealthMs: null,
    publishedMembershipMs: null, replicaOpsSettledMs: null, pollCount: 0,
  };
  return pollUntil(
    'cluster health, published membership, and settled replica_operations',
    budgets.readinessMs, budgets.pollIntervalMs,
    async () => {
      milestones.pollCount += 1;
      const [nodeRows, publicationRows, operationRows, httpChecks] = await Promise.all([
        queryImpl(cluster.target, SQL_QUERY.ACTIVE_NODES, budgets.queryTimeoutMs),
        queryImpl(cluster.target, SQL_QUERY.PUBLICATIONS, budgets.queryTimeoutMs),
        queryImpl(cluster.target, SQL_QUERY.REPLICA_OPERATIONS, budgets.queryTimeoutMs),
        Promise.all(cluster.nodes.map((n) => probeHttp(n, budgets.httpFetchTimeoutMs))),
      ]);
      const elapsed = Date.now() - startedAt;
      const activeIds = nodeRows
        .filter((r) => r.status === NODE_STATUS_ACTIVE && expectedSet.has(r.node_id))
        .map((r) => r.node_id);
      const allHttpReady = httpChecks.every((check) => check.liveOk && check.readyOk);
      const membership = evaluatePublishedMembership(publicationRows, expectedNodeIds);
      const inFlightOps = countInFlightReplicaOperations(operationRows);
      const allActive = activeIds.length === expectedNodeIds.length;
      recordMilestone(milestones, 'activeNodesMs', allActive, elapsed);
      recordMilestone(milestones, 'httpHealthMs', allHttpReady, elapsed);
      recordMilestone(milestones, 'publishedMembershipMs', membership.ready, elapsed);
      recordMilestone(milestones, 'replicaOpsSettledMs', inFlightOps === 0, elapsed);
      const ready = allActive && allHttpReady && membership.ready && inFlightOps === 0;
      const summary = {
        activeNodeCount: activeIds.length, httpChecks, membership,
        totalReplicaOperations: operationRows.length, inFlightReplicaOperations: inFlightOps,
        substeps: milestones,
      };
      return {ready, value: summary, detail: summary};
    },
    sleepImpl,
  );
}

async function insertRatingsBatches(loadTarget, rows, queryTimeoutMs) {
  const client = new AdminWsClient({target: loadTarget, timeoutMs: queryTimeoutMs});
  try {
    for (let offset = 0; offset < rows.length; offset += INSERT_BATCH_SIZE) {
      const slice = rows.slice(offset, offset + INSERT_BATCH_SIZE);
      const values = slice
        .map((r) => `(${r.ratingId}, ${r.userId}, ${r.movieId}, ${r.rating}, ${r.ratingTs})`)
        .join(',');
      const sql =
        `INSERT INTO ${RATINGS_TABLE_NAME} ` +
        '(rating_id, user_id, movie_id, rating, rating_ts) VALUES ' + values;
      await client.query(sql);
    }
  } finally {
    await client.close();
  }
}

async function verifyCrossNodeRatingsCount(cluster, expectedCount, budgets) {
  return pollUntil(
    `cross-node ratings count=${expectedCount} across all ${cluster.nodes.length} nodes`,
    budgets.crossNodeCountMs, budgets.pollIntervalMs,
    async () => {
      const perNode = await Promise.all(cluster.nodes.map(async (node) => {
        const rows = await queryRows(
          node.adminUrl, SQL_QUERY.RATINGS_COUNT, budgets.queryTimeoutMs,
        );
        return {nodeId: node.nodeId, count: Number(rows[0]?.row_count)};
      }));
      return {
        ready: perNode.every((entry) => entry.count === expectedCount),
        value: perNode, detail: perNode,
      };
    },
  );
}

async function verifyRatingsReplicaSpread(cluster, budgets) {
  return pollUntil(
    'ratings partition leadership and multi-node replica spread',
    budgets.replicaSpreadMs, budgets.pollIntervalMs,
    async () => {
      const [partitions, services] = await Promise.all([
        queryRows(cluster.target, SQL_QUERY.PARTITIONS, budgets.queryTimeoutMs),
        queryRows(cluster.target, SQL_QUERY.SERVICES, budgets.queryTimeoutMs),
      ]);
      const ratingsPartitions = partitions.filter((r) => r.table_name === RATINGS_TABLE_NAME);
      const partitionIds = new Set(ratingsPartitions.map((r) => r.partition_id));
      const allReady = ratingsPartitions.length > 0 &&
        ratingsPartitions.every((r) => r.state === STATE.NORMAL && Boolean(r.leader_node_id));
      const holderNodeIds = new Set();
      for (const row of services) {
        if (row.service_type === SERVICE_TYPE.PARTITION &&
            row.status === NODE_STATUS_ACTIVE &&
            partitionIds.has(row.partition_id) && row.node_id) {
          holderNodeIds.add(row.node_id);
        }
      }
      const summary = {
        partitionCount: ratingsPartitions.length,
        leaderNodeIds: ratingsPartitions.map((r) => r.leader_node_id),
        holderNodeIds: [...holderNodeIds],
      };
      return {
        ready: allReady && holderNodeIds.size >= MIN_REPLICA_HOLDER_NODES,
        value: summary, detail: summary,
      };
    },
  );
}

async function stepLoadAndVerifyRatings(cluster, rowLimit, budgets) {
  const substeps = {};
  const dataset = await measureStep('datasetLoadMs', substeps, () =>
    loadMovielensPublicRequestDataset(RATINGS_FILE));
  const rowsToLoad = selectDeterministicRatingsPrefix(dataset.ratings, rowLimit);
  await measureStep('schemaCreateMs', substeps, () =>
    createRatingsTableWithRetry({target: cluster.target, timeoutMs: budgets.schemaCreateMs}));
  await measureStep('insertBatchesMs', substeps, () => insertRatingsBatches(
    `${cluster.target}${LOAD_LANE_SUFFIX}`, rowsToLoad, budgets.queryTimeoutMs,
  ));
  const crossNodeCounts = await measureStep('crossNodeCountMs', substeps, () =>
    verifyCrossNodeRatingsCount(cluster, rowsToLoad.length, budgets));
  const replicaSpread = await measureStep('replicaSpreadMs', substeps, () =>
    verifyRatingsReplicaSpread(cluster, budgets));
  return {
    datasetDigest: dataset.digest,
    loadedRows: rowsToLoad.length,
    crossNodeCounts,
    replicaSpread,
    substeps,
  };
}

async function stepDistributedSqlOracle(cluster, budgets) {
  const aggregateRows = await queryRows(
    cluster.target, RATINGS_AGGREGATE_SQL, budgets.queryTimeoutMs,
  );
  const oracleTopN = normalizeOracleTopN(rankMovieQuality(aggregateRows, TOP_N));
  if (oracleTopN.length !== TOP_N) {
    throw new Error(`Expected ${TOP_N} ranked movies from SQL oracle; got ${oracleTopN.length}`);
  }
  return {aggregateRowCount: aggregateRows.length, oracleTopN};
}

function normalizeConnectHost(rawHost, defaultHost) {
  const trimmed = String(rawHost || '').trim();
  if (!trimmed || trimmed === BIND_ALL_HOST || trimmed === WILDCARD_IPV6_HOST) return defaultHost;
  const hostOnly = trimmed.includes(':') ? trimmed.split(':')[0] : trimmed;
  if (!hostOnly || hostOnly === BIND_ALL_HOST) return defaultHost;
  return hostOnly === LOCALHOST_NAME ? LOOPBACK_HOST : hostOnly;
}

function isRetryableInstallError(error) {
  const message = String(error?.message || '');
  return error?.deferred === true || Number.isFinite(error?.retryAfterMs) ||
    message.includes(SERVICE_INSTALL_CATALOG_MESSAGE.GATEWAY_OPERATION_LOOKUP_FAILED);
}

async function executeLifecycleStatement(client, statement, parameters) {
  const retryable = IDEMPOTENT_INSTALL_STATEMENT.test(statement);
  for (let attempt = 1; ; attempt += 1) {
    try {
      const result = await client.query(statement, parameters);
      return {rows: Array.isArray(result?.rows) ? result.rows : []};
    } catch (error) {
      if (!retryable || attempt >= INSTALL_MAX_ATTEMPTS || !isRetryableInstallError(error)) {
        throw error;
      }
      await sleep(INSTALL_RETRY_DELAY_MS);
    }
  }
}

function toHealthyPgwireCandidate(row, nodeHostById, defaultHost) {
  const port = Number(row?.[EP_COL.PORT]);
  const nodeId = row?.[EP_COL.NODE_ID];
  if (typeof nodeId !== 'string' || !Number.isInteger(port) || port <= 0) return null;
  if (row?.[EP_COL.HEALTH_STATUS] !== WASM_SERVICE_HEALTH_STATUS.HEALTHY) return null;
  const host = normalizeConnectHost(
    row?.[EP_COL.ADDRESS], nodeHostById.get(nodeId) || defaultHost,
  );
  return {nodeId, host, port};
}

async function discoverPgwireCandidates(target, queryTimeoutMs) {
  const defaultHost = new URL(target).hostname || LOOPBACK_HOST;
  const [endpointRows, nodeRows] = await Promise.all([
    queryRows(target, SQL_QUERY.PGWIRE_ENDPOINTS, queryTimeoutMs),
    queryRows(target, SQL_QUERY.NODE_ADDRESSES, queryTimeoutMs),
  ]);
  const nodeHostById = new Map();
  for (const row of nodeRows) {
    if (row?.node_id) {
      nodeHostById.set(row.node_id, normalizeConnectHost(row.node_address, defaultHost));
    }
  }
  const candidates = [];
  for (const row of endpointRows) {
    const candidate = toHealthyPgwireCandidate(row, nodeHostById, defaultHost);
    if (candidate) candidates.push(candidate);
  }
  return candidates;
}

async function connectFirstCandidate(candidates) {
  let lastError = 'no healthy sys-postgres-wire endpoint row';
  for (const candidate of candidates) {
    const client = new Client({
      connectionTimeoutMillis: PG_CONNECT_TIMEOUT_MS,
      database: DEMO_PGWIRE_AUTH.DATABASE,
      host: candidate.host,
      password: DEMO_PGWIRE_AUTH.PASSWORD,
      port: candidate.port,
      user: DEMO_PGWIRE_AUTH.USER,
    });
    let healthy = true;
    client.on('error', () => {
      healthy = false;
    });
    try {
      await client.connect();
      return {
        session: {
          client, nodeId: candidate.nodeId, host: candidate.host, port: candidate.port,
          isHealthy: () => healthy,
          execute: (sql, params) => executeLifecycleStatement(client, sql, params),
          close: () => client.end(),
        },
        lastError: null,
      };
    } catch (error) {
      lastError = `${candidate.host}:${candidate.port}: ${error.message}`;
    }
  }
  return {session: null, lastError};
}

function createPgSessionOpener(budgets) {
  return async ({target, timeoutMs = budgets.pgwireReadyMs}) => pollUntil(
    'reachable authenticated sys-postgres-wire listener',
    timeoutMs, budgets.connectPollIntervalMs ?? budgets.pollIntervalMs,
    async () => {
      const candidates = await discoverPgwireCandidates(target, budgets.queryTimeoutMs);
      const {session, lastError} = await connectFirstCandidate(candidates);
      return {
        ready: session !== null,
        value: session,
        detail: {candidateCount: candidates.length, lastError},
      };
    },
  );
}

async function openAndVerifyPgwireRatingsCount(
  target, openSession, expectedCount, budgets, substeps, scaleListener,
) {
  await measureStep('pgwireScaleMs', substeps, () =>
    scaleListener({target, replicaCount: NODE_COUNT, timeoutMs: budgets.pgwireReadyMs}));
  const session = await measureStep('pgwireConnectMs', substeps, () =>
    openSession({target, timeoutMs: budgets.pgwireReadyMs}));
  try {
    const result = await measureStep('pgwireCountQueryMs', substeps, () =>
      session.client.query(SQL_QUERY.RATINGS_COUNT));
    const observedCount = Number(result.rows?.[0]?.row_count);
    if (observedCount !== expectedCount) {
      throw new Error(
        `PG-wire ratings count mismatch: expected ${expectedCount}, observed ${observedCount}`,
      );
    }
    return {
      session,
      pgwire: {
        nodeId: session.nodeId, host: session.host,
        port: session.port, ratingCount: observedCount,
      },
    };
  } catch (error) {
    await session.close().catch(() => {});
    throw error;
  }
}

async function invokeCallBindingWithRetry(
  target, queryRowsSqlFirst, openSession, sessionRef, budgets, invokeBinding, sleepImpl,
) {
  return pollUntil(
    `CALL BINDING ${MOVIELENS_CALL_BINDING_NAME}`,
    budgets.callBindingMs, budgets.pollIntervalMs,
    async () => {
      if (sessionRef.current && sessionRef.current.isHealthy?.() === false) {
        const dropped = sessionRef.current;
        sessionRef.current = null;
        await dropped.close?.().catch(() => {});
      }
      if (!sessionRef.current) {
        sessionRef.current = await openSession({target, timeoutMs: budgets.pgwireReadyMs});
      }
      try {
        const rawRows = await invokeBinding({
          target, queryRows: queryRowsSqlFirst, openSession, session: sessionRef.current,
        });
        const normalized = normalizeCallBindingTopN(rawRows);
        return {
          ready: normalized.length === TOP_N,
          value: normalized, detail: {returnedRows: normalized.length},
        };
      } catch (error) {
        const broken = sessionRef.current;
        sessionRef.current = null;
        await broken?.close?.().catch(() => {});
        throw error;
      }
    },
    sleepImpl,
  );
}

async function waitForServiceAttribution(
  cluster, budgets, queryImpl = queryRows, sleepImpl = sleep,
) {
  return pollUntil(
    `service_partition_access attribution for ${MOVIELENS_CALL_SERVICE_ID}`,
    budgets.attributionMs, budgets.pollIntervalMs,
    async () => {
      const rows = await queryImpl(cluster.target, SQL_QUERY.ATTRIBUTION, budgets.queryTimeoutMs);
      const matching = rows.filter(
        (row) => row.service_id === MOVIELENS_CALL_SERVICE_ID &&
          typeof row.access_json === 'string' && row.access_json.length > 0,
      );
      return {
        ready: matching.length > 0,
        value: {rowCount: matching.length, nodeIds: matching.map((row) => row.node_id)},
        detail: {matchingRows: matching.length, totalRows: rows.length},
      };
    },
    sleepImpl,
  );
}

async function stepPgwireAndCallBinding(
  cluster, oracleTopN, expectedCount, budgets, options = {},
) {
  const substeps = {};
  const {
    queryRows: queryImpl = queryRows, sleep: sleepImpl = sleep,
    scaleListener = scalePostgresWireListener, deployBinding = deployMovieLensCallBinding,
    invokeBinding = invokeMovieLensCallBinding,
  } = options;
  const queryRowsSqlFirst = (sql, targetUrl) => queryImpl(targetUrl, sql, budgets.queryTimeoutMs);
  const openSession = options.openSession || createPgSessionOpener(budgets);
  const {session, pgwire} = await openAndVerifyPgwireRatingsCount(
    cluster.target, openSession, expectedCount, budgets, substeps, scaleListener,
  );
  const sessionRef = {current: session};
  try {
    const prebuilt = options.prebuiltArtifactsPromise ?
      await measureStep('serviceArtifactsWaitMs', substeps, () =>
        options.prebuiltArtifactsPromise) : null;
    const deployed = await deployBinding({
      target: cluster.target, queryRows: queryRowsSqlFirst, replicaCount: NODE_COUNT,
      artifactsBaseDir: resolve(cluster.dataRoot, SERVICE_ARTIFACTS_DIRNAME),
      openSession, skipScale: true, timings: substeps,
      preparedProjectDirectory: prebuilt?.projectDirectory ?? null, session: sessionRef.current,
    });
    const callBindingTopN = await measureStep('serviceCallMs', substeps, () =>
      invokeCallBindingWithRetry(
        cluster.target, queryRowsSqlFirst, openSession, sessionRef,
        budgets, invokeBinding, sleepImpl,
      ));
    assertTopNMatch(oracleTopN, callBindingTopN);
    const attribution = await measureStep('attributionMs', substeps, () =>
      waitForServiceAttribution(cluster, budgets, queryImpl, sleepImpl));
    return {pgwire, deployed, callBindingTopN, attribution, substeps};
  } finally {
    if (sessionRef.current) {
      await sessionRef.current.close().catch(() => {});
      sessionRef.current = null;
    }
  }
}

async function measureStep(stepName, timings, action) {
  const startedAt = Date.now();
  const value = await action();
  timings[stepName] = Date.now() - startedAt;
  return value;
}

async function harvestNodeLogTailsSafe(cluster) {
  if (!cluster) return [];
  try {
    return tailNodeLogs(await cluster.getNodeLogs(), LOG_TAIL_LINES);
  } catch (error) {
    return [{nodeId: 'harvest', readError: error.message, tailLines: []}];
  }
}

async function runMovieLens3NodeE2e(options = {}) {
  refuseUnderProbe('the 3-node MovieLens E2E runner');
  const rowLimit = options.rowLimit ?? DEFAULT_ROW_LIMIT;
  const budgets = buildE2eBudgets(options.machineFactor);
  const totalStartedAt = Date.now();
  const steps = {};
  let currentStep = 'bootCluster';
  let cluster = null;
  let startupFailureLogs = null;
  const overlappedBuildTimings = {};
  let prebuiltArtifactsPromise = null;

  try {
    cluster = await measureStep('bootCluster', steps, () =>
      startLocalCluster({
        nodeCount: NODE_COUNT, ephemeralPorts: true, host: LOOPBACK_HOST,
        nodeHostIds: SYNTHETIC_HOST_IDS,
        env: {
          PGWIRE_AUTH_DATABASE: DEMO_PGWIRE_AUTH.DATABASE,
          PGWIRE_AUTH_USER: DEMO_PGWIRE_AUTH.USER,
          PGWIRE_AUTH_PASSWORD: DEMO_PGWIRE_AUTH.PASSWORD,
          LOG_LEVEL: options.logLevel || DEFAULT_LOG_LEVEL,
        },
        seedEnv: {FORMATION_DECLARED_HOST_COUNT: String(NODE_COUNT)},
        onStartupFailure: (logs) => {
          startupFailureLogs = logs;
        },
        adminTimeoutMs: budgets.adminReadyMs, clusterFormTimeoutMs: budgets.clusterFormMs,
        stopGraceMs: budgets.stopGraceMs,
      }));
    prebuiltArtifactsPromise = buildMovieLensServiceArtifacts({
      artifactsBaseDir: resolve(cluster.dataRoot, SERVICE_ARTIFACTS_DIRNAME),
      timings: overlappedBuildTimings,
    });
    prebuiltArtifactsPromise.catch(() => {});

    currentStep = 'readiness';
    const readiness = await measureStep('readiness', steps, () =>
      stepVerifyReadiness(cluster, budgets));
    currentStep = 'loadAndVerify';
    const loadAndVerify = await measureStep('loadAndVerify', steps, () =>
      stepLoadAndVerifyRatings(cluster, rowLimit, budgets));
    currentStep = 'distributedSqlOracle';
    const oracle = await measureStep('distributedSqlOracle', steps, () =>
      stepDistributedSqlOracle(cluster, budgets));
    currentStep = 'pgwireAndCallBinding';
    const serviceResult = await measureStep('pgwireAndCallBinding', steps, () =>
      stepPgwireAndCallBinding(
        cluster, oracle.oracleTopN, rowLimit, budgets, {prebuiltArtifactsPromise},
      ));
    currentStep = 'cleanup';
    await measureStep('cleanup', steps, () => cluster.stop());

    return {
      status: RUN_STATUS.PASS, machineFactor: budgets.machineFactor,
      totalElapsedMs: Date.now() - totalStartedAt, rowCount: loadAndVerify.loadedRows,
      nodes: cluster.nodes.map((n) => ({
        index: n.index, nodeId: n.nodeId, restPort: n.restPort,
        adminPort: n.adminPort, transportPort: n.transportPort,
      })),
      steps,
      substeps: {
        bootCluster: {
          adminReadyMs: cluster.adminReadyMs ?? null,
          clusterFormationMs: cluster.clusterFormationMs ?? null,
        },
        readiness: readiness.substeps, loadAndVerify: loadAndVerify.substeps,
        distributedSqlOracle: {sqlMs: steps.distributedSqlOracle},
        overlappedServiceBuild: overlappedBuildTimings,
        pgwireAndCallBinding: serviceResult.substeps, cleanup: {stopMs: steps.cleanup},
      },
      verification: {
        readiness, datasetDigest: loadAndVerify.datasetDigest,
        crossNodeCounts: loadAndVerify.crossNodeCounts,
        replicaSpread: loadAndVerify.replicaSpread,
        sqlOracleAggregateRows: oracle.aggregateRowCount,
        pgwire: serviceResult.pgwire, deployedBinding: serviceResult.deployed,
        top10ExactMatch: true, attribution: serviceResult.attribution,
      },
      top10: serviceResult.callBindingTopN,
    };
  } catch (error) {
    const nodeLogTails = startupFailureLogs ?
      tailNodeLogs(startupFailureLogs, LOG_TAIL_LINES) :
      await harvestNodeLogTailsSafe(cluster);
    error.e2eDiagnostics = {
      status: RUN_STATUS.FAIL, failedStep: currentStep, error: error.message,
      machineFactor: budgets.machineFactor, totalElapsedMs: Date.now() - totalStartedAt,
      steps, nodeLogTails,
    };
    throw error;
  } finally {
    if (prebuiltArtifactsPromise) await Promise.allSettled([prebuiltArtifactsPromise]);
    if (cluster) await cluster.stop();
  }
}

const isMainModule = Boolean(
  process.argv[1] && existsSync(process.argv[1]) &&
  realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url)),
);

if (isMainModule) {
  runMovieLens3NodeE2e()
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
      process.exitCode = 0;
    })
    .catch((error) => {
      const diagnostics = error?.e2eDiagnostics || {
        status: RUN_STATUS.FAIL, error: error?.message || String(error),
      };
      console.error(JSON.stringify(diagnostics, null, 2));
      process.exitCode = 1;
    });
}

export {
  DEFAULT_ROW_LIMIT, NODE_COUNT, SYNTHETIC_HOST_IDS, assertTopNMatch,
  buildE2eBudgets, countInFlightReplicaOperations, evaluatePublishedMembership,
  normalizeCallBindingTopN, normalizeOracleTopN, runMovieLens3NodeE2e,
  selectDeterministicRatingsPrefix, stepPgwireAndCallBinding,
  stepVerifyReadiness, tailNodeLogs,
};
