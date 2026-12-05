import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isTerminalReplicaOperationRecord} from
  '../../../src/rebalancer/replica-operation-progress.js';
import {selectCurrentEndpointRows} from
  '../../../src/control-plane/owners/endpoint-incarnation-currentness.js';
import {SCHEMA_PROVISIONING_DEFAULT} from '../../../src/query/schema-provisioning-job-constants.js';
import {createEmbeddedCluster, readUntil} from './embedded-cluster-harness.js';
import {decodeExposure, EMBEDDED_STEP_OUTCOME} from './embedded-node-protocol.js';
import {managedSleep} from '../../../src/test-helpers/managed-timers.js';
import {scaleByMachineFactor} from '../../../scripts/test-machine-factor.js';
import {scalePasswordPgwire} from './public-binding-seam-harness.js';

// The scenario both the steady-owner and the handover test run: a CREATE TABLE held
// past its statement deadline over PG-wire, observed on the durable job record.
const workerPath = fileURLToPath(new URL('./schema-provisioning-wire-worker.js', import.meta.url));
const tableName = 'wire_deadline_orders';
const dataDirPrefix = 'lagrange-wire-deadline-';
const pgwireEndpointBudgetMs = 60000;
const pgwireEndpointPollMs = 100;
// Three logical placement hosts in one lab test process tree.
const hostIds = ['wire-host-a', 'wire-host-b', 'wire-host-c'];
const pgwireReplicaCount = hostIds.length;
const configuration = {formation: {declaredHostCount: hostIds.length}};
// Which owner finishes the job is the product's decision: an owner that stops
// renewing loses it at lease expiry and the next recovery discovery hands it
// over. A handover therefore waits at most one lease plus one discovery
// period, both the product's own cadence.
const handoverWindowMs = 2 * SCHEMA_PROVISIONING_DEFAULT.LEASE_MS;
const completionWindowMs = SCHEMA_PROVISIONING_DEFAULT.LEASE_MS;
const jobColumns = 'job_id, table_id, status, workflow_owner_id, workflow_fence_token, row_version';
const jobSql = `SELECT ${jobColumns} FROM schema_operations WHERE table_name = `;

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

// The durable job record, exactly one row, in the shape a test can compare.
function jobOf(rows) {
  assert.equal(rows.length, 1, `exactly one schema job row: ${JSON.stringify(rows)}`);
  const [row] = rows;
  return {
    jobId: row.job_id, tableId: row.table_id, status: row.status, owner: row.workflow_owner_id,
    fence: Number(row.workflow_fence_token), version: Number(row.row_version),
  };
}

// Completion is observed on the durable record from a live node that is not
// the one held: whichever owner finishes the job, the record is the same.
async function awaitJob(t, observer, satisfied, windowMs) {
  const {rows} = await readUntil(t, observer.node, observer.session, `${jobSql}?`, [tableName],
    (found) => found.length === 1 && satisfied(jobOf(found)), windowMs);
  return jobOf(rows);
}

// One job, one table, one initial partition: nothing a second owner could
// have provisioned again exists, whoever completed the job.
async function assertProvisionedOnce(client, job) {
  assert.deepEqual(jobOf((await client.query(`${jobSql}$1`, [tableName])).rows), job);
  const tables = await client.query('SELECT table_id FROM tables WHERE table_name = $1', [tableName]);
  assert.deepEqual(tables.rows, [{table_id: job.tableId}]);
  const partitions = await client.query(
    'SELECT partition_id FROM partitions WHERE table_id = $1', [job.tableId]);
  assert.equal(partitions.rows.length, 1, JSON.stringify(partitions.rows));
}

// The observed sequence is one job throughout: the same job and table id, and a
// fence that never goes down.
function assertSameJobFenceNeverRegressed(...jobs) {
  for (let index = 1; index < jobs.length; index++) {
    const [before, after] = [jobs[index - 1], jobs[index]];
    assert.deepEqual([after.jobId, after.tableId], [before.jobId, before.tableId],
      `one job throughout: ${JSON.stringify(jobs)}`);
    assert.ok(after.fence >= before.fence, `the fence is monotonic: ${JSON.stringify(jobs)}`);
  }
}

// Form three nodes with one PG-wire replica each, so that no mid-CREATE
// rebalance move happens and live survivors remain.
// `ports` is the calling test file's allocator, so files running in parallel never share a block.
async function formProvisioningCluster(t, ports) {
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
  return {cluster, node, dataDir, listenerPorts, beforeStop, founderInitialIncarnation, endpoint};
}

// Hold one CREATE after its catalog commit, past the statement deadline, and
// disconnect the client. Only the first owner stays held; every other node
// is released at once so that a successor owner is never held with it.
// `heartbeat` says whether the held owner keeps renewing its job lease.
async function holdCreateUntilDeadline(t, formed, heartbeat) {
  const {cluster, endpoint} = formed;
  const original = await cluster.createPgClient(endpoint);
  await Promise.all(cluster.nodes.map((member) =>
    observe(member, 'holdProvisioning', {tableName, heartbeat})));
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
  const {member, identity} = await Promise.race([catalogCommitted, deadline.then(() => {
    throw new Error('CREATE answered before the catalog-commit barrier');
  })]);
  await Promise.all(cluster.nodes.filter((worker) => worker !== member)
    .map((worker) => observe(worker, 'releaseProvisioning')));
  // Sampled while the first owner's lease is fresh: its owner and fence are the baseline.
  const observerNode = cluster.nodes.find((worker) => worker !== formed.node && worker !== member);
  const observer = {node: observerNode,
    session: await observerNode.openApplicationDatabase('wire-deadline-observer')};
  const running = await awaitJob(t, observer, (job) => job.status === 'RUNNING', completionWindowMs);
  assert.deepEqual([running.jobId, running.tableId], [identity.jobId, identity.tableId]);
  assert.equal(typeof running.owner, 'string');
  await deadline;
  assert.equal(pending.provisioning_job_id, identity.jobId);
  // The session that got the 55P03 still answers, and the job it names is the one job.
  const named = await original.query(
    'SELECT job_id, table_id FROM schema_operations WHERE job_id = $1', [identity.jobId]);
  assert.deepEqual(named.rows, [{job_id: identity.jobId, table_id: identity.tableId}]);
  await original.end();
  return {member, observer, running};
}

async function releaseAll(cluster) {
  await Promise.all(cluster.nodes.filter((worker) => !worker.channel.exitState())
    .map((worker) => observe(worker, 'releaseProvisioning')));
}

export {
  assertSameJobFenceNeverRegressed,
  assertProvisionedOnce,
  awaitJob,
  completionWindowMs,
  formProvisioningCluster,
  handoverWindowMs,
  holdCreateUntilDeadline,
  jobOf,
  observe,
  releaseAll,
  tableName,
  waitForCurrentPgwireListeners,
  workerPath,
};
