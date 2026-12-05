import assert from 'node:assert/strict';
import {test} from '../../src/test-helpers/tap.js';
import {createPortAllocator} from '../../src/test-helpers/port-allocator.js';
import {
  assertSameJobFenceNeverRegressed,
  assertProvisionedOnce,
  awaitJob,
  completionWindowMs,
  formProvisioningCluster,
  handoverWindowMs,
  holdCreateUntilDeadline,
  observe,
  releaseAll,
  tableName,
} from './helpers/schema-provisioning-durable-record.js';

const ports = createPortAllocator(import.meta.url);
const handoverTitle = 'PG-wire CREATE deadline: a stalled owner loses its job to one other ' +
  'owner and cannot commit it again';

test(handoverTitle, {timeout: 240000}, async (t) => {
  const formed = await formProvisioningCluster(t, ports);
  const {cluster, endpoint} = formed;
  try {
    // The held owner stops renewing, so its lease expires inside the hold.
    const {member, observer, running} = await holdCreateUntilDeadline(t, formed, false);
    const takenOver = await awaitJob(t, observer, (job) => job.fence > running.fence,
      handoverWindowMs);
    assert.notEqual(takenOver.owner, running.owner, 'another owner took the job');
    const completed = await awaitJob(t, observer, (job) => job.status === 'SUCCEEDED',
      completionWindowMs);
    assert.equal(completed.owner, takenOver.owner, 'the owner that took the job completed it');
    assertSameJobFenceNeverRegressed(running, takenOver, completed);

    const fresh = await cluster.createPgClient(endpoint);
    await assertProvisionedOnce(fresh, completed);
    const inserted = await fresh.query(`INSERT INTO ${tableName} (id, payload) VALUES ($1, $2)`,
      ['first', 'after takeover']);
    assert.equal(inserted.rowCount, 1);
    // The stalled owner resumes only now, after its job is done by another owner.
    await observe(member, 'releaseProvisioning');
    const ended = await member.channel.request('heldRunEnded', {}, handoverWindowMs);
    assert.equal(ended.ok, true, JSON.stringify(ended.error));
    t.comment(JSON.stringify({running, takenOver, completed, stalledRun: ended.value}));
    await assertProvisionedOnce(fresh, completed);
    assert.deepEqual((await fresh.query(`SELECT payload FROM ${tableName} WHERE id = $1`,
      ['first'])).rows, [{payload: 'after takeover'}]);
    await fresh.end();
  } finally {
    await releaseAll(cluster);
  }
});

