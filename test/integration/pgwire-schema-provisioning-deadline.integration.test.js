import assert from 'node:assert/strict';
import {test} from '../../src/test-helpers/tap.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {isVoterRaftRole} from '../../src/raft/replica-voter-readiness.js';
import {readPersistedLocalClusterId} from '../../src/bootstrap/rejoin-hints.js';
import {createEmbeddedCluster, readUntil} from './helpers/embedded-cluster-harness.js';
import {createPortAllocator} from '../../src/test-helpers/port-allocator.js';
import {
  assertSameJobFenceNeverRegressed,
  assertProvisionedOnce,
  awaitJob,
  completionWindowMs,
  formProvisioningCluster,
  holdCreateUntilDeadline,
  observe,
  releaseAll,
  tableName,
  waitForCurrentPgwireListeners,
  workerPath,
} from './helpers/schema-provisioning-durable-record.js';

const ports = createPortAllocator(import.meta.url);
const steadyOwnerTitle = 'PG-wire CREATE deadline leaves its durable job owned after ' +
  'disconnect and its table usable after reopen';

test(steadyOwnerTitle, {timeout: 240000}, async (t) => {
  const formed = await formProvisioningCluster(t, ports);
  const {cluster, node, dataDir, listenerPorts, beforeStop, endpoint} = formed;
  const {founderInitialIncarnation} = formed;
  try {
    // The held owner renews its lease, so releasing it can never fall on the lease boundary.
    const {member, observer, running} = await holdCreateUntilDeadline(t, formed, true);
    // The job is still the held owner's after the client's deadline and disconnect.
    const afterDeadline = await awaitJob(t, observer, () => true, completionWindowMs);
    assert.deepEqual([afterDeadline.status, afterDeadline.owner], ['RUNNING', running.owner]);
    const held = await observe(member, 'holdState');
    assert.ok(held.renewals >= 1, `the held owner renewed its lease: ${JSON.stringify(held)}`);
    assert.equal(held.refusal, null, 'no renewal of the held owner was refused');
    await observe(member, 'releaseProvisioning');
    const completed = await awaitJob(t, observer, (job) => job.status === 'SUCCEEDED',
      completionWindowMs);
    t.comment(JSON.stringify({running, completed, held}));
    assert.equal(completed.owner, running.owner, 'the renewing owner kept its job');
    assertSameJobFenceNeverRegressed(running, afterDeadline, completed);

    const fresh = await cluster.createPgClient(endpoint);
    await assertProvisionedOnce(fresh, completed);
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
    await assertProvisionedOnce(reader, completed);
    assert.deepEqual((await reader.query(select, ['first'])).rows, expectedRows);
  } finally {
    await releaseAll(cluster);
  }
});

