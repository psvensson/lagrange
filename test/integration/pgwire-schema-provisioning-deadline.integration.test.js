import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from '../../src/test-helpers/tap.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {isTerminalReplicaOperationRecord} from
  '../../src/rebalancer/replica-operation-progress.js';
import {selectCurrentEndpointRows} from
  '../../src/control-plane/owners/endpoint-incarnation-currentness.js';
import {isVoterRaftRole} from '../../src/raft/replica-voter-readiness.js';
import {readPersistedLocalClusterId} from '../../src/bootstrap/rejoin-hints.js';
import {createEmbeddedCluster, readUntil} from './helpers/embedded-cluster-harness.js';
import {decodeExposure, EMBEDDED_STEP_OUTCOME} from './helpers/embedded-node-protocol.js';
import {createPortAllocator} from '../../src/test-helpers/port-allocator.js';
import {managedSleep} from '../../src/test-helpers/managed-timers.js';
import {scaleByMachineFactor} from '../../scripts/test-machine-factor.js';
import {scalePasswordPgwire} from './helpers/public-binding-seam-harness.js';

const ports = createPortAllocator(import.meta.url);
const workerPath = fileURLToPath(new URL('./helpers/schema-provisioning-wire-worker.js', import.meta.url));
const tableName = 'wire_deadline_orders';
const dataDirPrefix = 'lagrange-wire-deadline-';
const pgwireEndpointBudgetMs = 60000;
const pgwireEndpointPollMs = 100;
// Three logical placement hosts in one lab test process tree.
const hostIds = ['wire-host-a', 'wire-host-b', 'wire-host-c'];
const pgwireReplicaCount = hostIds.length;
const configuration = {formation: {declaredHostCount: hostIds.length}};

function isReopenedIncarnationObserved(nodesById, reopenedNodeId, priorBootIncarnation) {
  if (!reopenedNodeId) return true;
  const incarnation = Number(nodesById.get(reopenedNodeId)?.boot_incarnation);
  return Number.isSafeInteger(incarnation) && incarnation > priorBootIncarnation;
}

function hasInFlightPgwireOperations(operationsReply) {
  if (!operationsReply) return false;
  if (operationsReply.outcome !== EMBEDDED_STEP_OUTCOME.FULFILLED) return true;
  const rows = decodeExposure(operationsReply.value).rows;
  return rows.some((row) => !isTerminalReplicaOperationRecord(row));
}

function observeCurrentPgwireListeners(endpointsReply, nodesReply, operationsReply, criteria) {
  if (endpointsReply.outcome !== EMBEDDED_STEP_OUTCOME.FULFILLED ||
      nodesReply.outcome !== EMBEDDED_STEP_OUTCOME.FULFILLED) {
    return null;
  }
  const endpoints = decodeExposure(endpointsReply.value).rows;
  const nodes = decodeExposure(nodesReply.value).rows;
  const nodesById = new Map(nodes.map((row) => [row.node_id, row]));
  const reopenedObserved = isReopenedIncarnationObserved(
    nodesById, criteria.reopenedNodeId, criteria.priorBootIncarnation,
  );
  const inFlight = hasInFlightPgwireOperations(operationsReply);
  const current = selectCurrentEndpointRows(endpoints, nodesById);
  return {
    matched: reopenedObserved && !inFlight && current.length >= criteria.minCount,
    current,
    nodesById,
    observation: {endpoints, nodes, current, reopenedObserved, inFlight},
  };
}

async function waitForCurrentPgwireListeners(t, node, sessionKey, options = {}) {
  const criteria = {
    minCount: options.minCount ?? 1,
    reopenedNodeId: options.reopenedNodeId ?? null,
    priorBootIncarnation: options.priorBootIncarnation ?? 0,
    requireSettled: options.requireSettled === true,
  };
  const deadline = Date.now() + scaleByMachineFactor(pgwireEndpointBudgetMs);
  let lastObservation = null;
  while (Date.now() < deadline) {
    const queries = [
      node.query(sessionKey,
        'SELECT node_id, address, port, boot_incarnation FROM service_endpoints ' +
        'WHERE protocol = ? AND service_id = ?',
        ['postgresql', 'sys-postgres-wire']),
      node.query(sessionKey, 'SELECT node_id, status, boot_incarnation FROM nodes', []),
    ];
    if (criteria.requireSettled) {
      queries.push(node.query(sessionKey,
        'SELECT operation_id, type, status, workflow_step FROM replica_operations ' +
        'WHERE entity_id = ?',
        ['sys-postgres-wire']));
    }
    const [endpointsReply, nodesReply, operationsReply] = await Promise.all(queries);
    const observed = observeCurrentPgwireListeners(
      endpointsReply, nodesReply, operationsReply, criteria,
    );
    if (observed) {
      lastObservation = observed.observation;
      if (observed.matched) return {current: observed.current, nodesById: observed.nodesById};
    }
    await managedSleep(t, pgwireEndpointPollMs);
  }
  throw new Error(
    `current-incarnation PG-wire listeners (min=${criteria.minCount}) not observed within ` +
    `${pgwireEndpointBudgetMs} ms: ${JSON.stringify(lastObservation)}`,
  );
}

async function observe(node, op, input) {
  const reply = await node.channel.request(op, input);
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  return reply.value;
}

async function checkCompletedJob(client, jobId, tableId) {
  const jobs = await client.query(
    'SELECT job_id, table_id, status FROM schema_operations WHERE table_name = $1', [tableName]);
  assert.deepEqual(jobs.rows, [{job_id: jobId, table_id: tableId, status: 'SUCCEEDED'}]);
}

test('PG-wire CREATE deadline leaves its durable job owned after disconnect and its table usable after reopen',
  {timeout: 240000}, async (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), dataDirPrefix));
    t.teardown(() => rmSync(dataDir, {recursive: true, force: true}));
    const cluster = createEmbeddedCluster(t);
    const listenerPorts = ports.getListenerPorts();
    const node = await cluster.startEmbeddedNode({
      workerPath, dataDir, configuration, listenerPorts, hostId: hostIds[0],
    });
    for (const hostId of hostIds.slice(1)) {
      await cluster.startEmbeddedNode({
        workerPath, role: 'joiner', hostId, seedRestPort: node.restPort,
        listenerPorts: ports.getListenerPorts(),
      });
    }
    await cluster.waitForClusterSize(hostIds.length);
    // One PG-wire replica per node avoids mid-CREATE rebalance moves and leaves live survivors.
    const bindPorts = ports.getPortBlock(pgwireReplicaCount);
    await scalePasswordPgwire(pgwireReplicaCount, {
      portRangeStart: bindPorts[0],
      portRangeEnd: bindPorts.at(-1),
    }, {
      restPort: node.restPort,
      deadlineMs: Date.now() + scaleByMachineFactor(pgwireEndpointBudgetMs),
      pause: () => managedSleep(t, pgwireEndpointPollMs),
    });
    const beforeStop = await node.openApplicationDatabase('wire-restart-authority');
    const {current: initialListeners, nodesById: initialNodes} =
      await waitForCurrentPgwireListeners(t, node, beforeStop, {
        minCount: pgwireReplicaCount,
        requireSettled: true,
      });
    const founderInitialIncarnation = Number(initialNodes.get(node.nodeId)?.boot_incarnation);
    assert.ok(Number.isSafeInteger(founderInitialIncarnation) && founderInitialIncarnation > 0);
    const endpoint = {
      host: initialListeners[0].address,
      port: Number(initialListeners[0].port),
    };
    const original = await cluster.createPgClient(endpoint);
    await Promise.all(cluster.nodes.map((member) => observe(member, 'holdProvisioning', {tableName})));
    let pending;
    const catalogCommitted = Promise.any(cluster.nodes.map(async (member) => ({
      member, identity: await observe(member, 'catalogCommitted'),
    })));
    const create = original.query(`CREATE TABLE ${tableName} (id TEXT PRIMARY KEY, payload TEXT)`);
    const deadline = assert.rejects(create, (error) => {
      assert.equal(error.code, '55P03');
      pending = JSON.parse(error.detail);
      assert.equal(typeof pending.provisioning_job_id, 'string');
      return true;
    });
    try {
      const {member, identity} = await Promise.race([catalogCommitted, deadline.then(() => {
        throw new Error('CREATE answered before the catalog-commit barrier');
      })]);
      await deadline;
      assert.equal(pending.provisioning_job_id, identity.jobId);
      const active = await original.query(
        'SELECT table_id, status FROM schema_operations WHERE job_id = $1', [identity.jobId]);
      assert.deepEqual(active.rows, [{table_id: identity.tableId, status: 'RUNNING'}]);
      await original.end();
      await Promise.all(cluster.nodes.map((worker) => observe(worker, 'releaseProvisioning')));
      const terminal = await observe(member, 'terminalProvisioning');
      assert.deepEqual(terminal, {jobId: identity.jobId, status: 'SUCCEEDED'});

      const fresh = await cluster.createPgClient(endpoint);
      await checkCompletedJob(fresh, identity.jobId, identity.tableId);
      const inserted = await fresh.query(`INSERT INTO ${tableName} (id, payload) VALUES ($1, $2)`,
        ['first', 'after deadline']);
      assert.equal(inserted.rowCount, 1);
      const select = `SELECT payload FROM ${tableName} WHERE id = $1`;
      const expectedRows = [{payload: 'after deadline'}];
      assert.deepEqual((await fresh.query(select, ['first'])).rows, expectedRows);
      await fresh.end();
      // Rejoin must read lifecycle authority from the services partition
      // while the founder is down. ACTIVE node membership alone cannot prove it.
      const survivorIds = cluster.nodes.slice(1).map((peer) => peer.nodeId);
      await readUntil(t, node, beforeStop,
        'SELECT node_id, status, raft_role FROM services WHERE partition_id = ?',
        ['services-p1'], (rows) => survivorIds.every((id) => rows.some((row) =>
          row.node_id === id && row.status === ReplicaStatus.ACTIVE &&
          isVoterRaftRole(row.raft_role))));
      const identitySql = 'SELECT config_value FROM config WHERE config_key = ?';
      const clusterKey = ['cluster_id'];
      const [{config_value: clusterId}] = await cluster.seedQueryRows(identitySql, clusterKey);
      assert.ok(typeof clusterId === 'string' && clusterId.length > 0);
      await node.stop();
      assert.equal(await readPersistedLocalClusterId(dataDir), clusterId);

      const reopened = createEmbeddedCluster(t);
      const restored = await reopened.startEmbeddedNode({
        workerPath, dataDir,
        nodeId: node.nodeId, hostId: node.hostId,
        listenerPorts,
      });
      assert.deepEqual(await reopened.seedQueryRows(identitySql, clusterKey),
        [{config_value: clusterId}]);
      const session = await restored.openApplicationDatabase('wire-deadline-reopen');
      const {current: reopenedListeners} = await waitForCurrentPgwireListeners(
        t, restored, session, {
          minCount: 1,
          reopenedNodeId: restored.nodeId,
          priorBootIncarnation: founderInitialIncarnation,
        },
      );
      const [listener] = reopenedListeners;
      const reader = await reopened.createPgClient({host: listener.address,
        port: Number(listener.port)});
      await checkCompletedJob(reader, identity.jobId, identity.tableId);
      assert.deepEqual((await reader.query(select, ['first'])).rows, expectedRows);
    } finally {
      await Promise.all(cluster.nodes.filter((worker) => !worker.channel.exitState())
        .map((worker) => observe(worker, 'releaseProvisioning')));
    }
  });
