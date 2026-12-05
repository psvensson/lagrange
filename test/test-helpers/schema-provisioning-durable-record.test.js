import assert from 'node:assert/strict';
import {test} from '../../src/test-helpers/tap.js';
import {
  assertSameJobFenceNeverRegressed,
  assertProvisionedOnce,
  jobOf,
} from '../integration/helpers/schema-provisioning-durable-record.js';

const durableRow = (over = {}) => ({
  job_id: 'job-1', table_id: 'tbl-1', status: 'SUCCEEDED', workflow_owner_id: 'owner-a',
  workflow_fence_token: '2', row_version: '12', ...over,
});
const job = {jobId: 'job-1', tableId: 'tbl-1', status: 'SUCCEEDED', owner: 'owner-a',
  fence: 2, version: 12};

// A client answering the three reads the exactly-once assertion makes.
function fakeClient({jobs = [durableRow()], tables = [{table_id: 'tbl-1'}],
  partitions = [{partition_id: 'tbl-1-p1'}]} = {}) {
  return {
    async query(sql) {
      if (sql.includes('FROM schema_operations')) return {rows: jobs};
      if (sql.includes('FROM tables')) return {rows: tables};
      return {rows: partitions};
    },
  };
}

test('one durable job row is read in the comparable shape', async () => {
  assert.deepEqual(jobOf([durableRow()]), job);
});

test('two terminal job rows, or none, are not one completion', async () => {
  assert.throws(() => jobOf([durableRow(), durableRow({job_id: 'job-2'})]), /exactly one/);
  assert.throws(() => jobOf([]), /exactly one/);
});

test('a fence that goes backwards is refused and a held or higher one is accepted', async () => {
  const same = {jobId: 'job-1', tableId: 'tbl-1'};
  assert.doesNotThrow(() => assertSameJobFenceNeverRegressed(
    {...same, fence: 1}, {...same, fence: 1}, {...same, fence: 3}));
  assert.throws(() => assertSameJobFenceNeverRegressed(
    {...same, fence: 3}, {...same, fence: 2}), /monotonic/);
});

test('a sequence whose job id or table id changes is not one job', async () => {
  const first = {jobId: 'job-1', tableId: 'tbl-1', fence: 1};
  assert.throws(() => assertSameJobFenceNeverRegressed(
    first, {...first, jobId: 'job-2', fence: 2}), /one job throughout/);
  assert.throws(() => assertSameJobFenceNeverRegressed(
    first, {...first, fence: 1}, {...first, tableId: 'tbl-2', fence: 2}), /one job throughout/);
});

test('exactly-once holds for one job, one table and one partition, unchanged', async () => {
  await assertProvisionedOnce(fakeClient(), job);
});

test('a second job, table or partition, or a rewritten job row, is not exactly-once', async () => {
  const refusals = [
    fakeClient({jobs: [durableRow(), durableRow({job_id: 'job-2'})]}),
    fakeClient({jobs: [durableRow({row_version: '13'})]}),
    fakeClient({jobs: [durableRow({workflow_owner_id: 'owner-b'})]}),
    fakeClient({tables: [{table_id: 'tbl-1'}, {table_id: 'tbl-2'}]}),
    fakeClient({partitions: [{partition_id: 'p1'}, {partition_id: 'p2'}]}),
    fakeClient({partitions: []}),
  ];
  for (const client of refusals) {
    await assert.rejects(assertProvisionedOnce(client, job));
  }
});
