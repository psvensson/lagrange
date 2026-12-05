import assert from 'node:assert/strict';
import {existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from '../../src/test-helpers/tap.js';
import {createEmbeddedCluster} from '../integration/helpers/embedded-cluster-harness.js';
import {EMBEDDED_WORKER_OP} from '../integration/helpers/embedded-node-protocol.js';

const FORCED_LOG_BYTES = 9 * 1024 * 1024;
const RETAINED_LOG_BYTES = 8 * 1024 * 1024;

// A stand-in for the tap test the harness settles against: it records the
// teardowns and answers the verdict the case needs, and nothing else.
function fakeTest(passing) {
  const teardowns = [];
  const comments = [];
  return {
    passing: () => passing,
    teardown: (fn) => teardowns.push(fn),
    comment: (text) => comments.push(text),
    comments,
    async finish() {
      for (const fn of teardowns.reverse()) await fn();
    },
  };
}

// A node that never ran: the cluster root holds its log and data directory. It
// reports itself running until it is asked to stop, and records at that moment
// whether its data directory and its whole log still exist.
function planNode(cluster, logText) {
  const logPath = join(cluster.rootDir, 'node-0.log');
  const dataDir = join(cluster.rootDir, 'node-0');
  const marker = join(dataDir, 'partition.db');
  writeFileSync(logPath, logText);
  mkdirSync(dataDir);
  writeFileSync(marker, 'data');
  const atStop = {requested: false, dataDirExists: null, logBytes: null};
  let exited = null;
  const channel = {
    exitState: () => exited,
    async request(op) {
      assert.equal(op, EMBEDDED_WORKER_OP.STOP);
      atStop.requested = true;
      atStop.dataDirExists = existsSync(dataDir);
      atStop.logBytes = statSync(logPath).size;
      exited = {code: 0};
      return {ok: true, value: null};
    },
  };
  cluster.nodes.push({logPath, dataDir, nodeId: 'planned', channel});
  return {logPath, dataDir, atStop, logBytes: Buffer.byteLength(logText)};
}

test('a passed test leaves no cluster root behind', async () => {
  const t = fakeTest(true);
  const cluster = createEmbeddedCluster(t);
  const {atStop, logBytes} = planNode(cluster, 'evidence');
  assert.equal(existsSync(cluster.rootDir), true);
  await t.finish();
  // The root is settled only after the process stopped: both were whole when it was asked to stop.
  assert.deepEqual(atStop, {requested: true, dataDirExists: true, logBytes});
  assert.equal(existsSync(cluster.rootDir), false);
  assert.deepEqual(t.comments, []);
});

test('a failed test keeps every node log, drops the data directory and names the root', async () => {
  const t = fakeTest(false);
  const cluster = createEmbeddedCluster(t);
  const {logPath, dataDir, atStop, logBytes} = planNode(cluster, 'the node said something');
  writeFileSync(join(cluster.rootDir, 'node-0-extra.txt'), 'kept');
  await t.finish();
  assert.deepEqual(atStop, {requested: true, dataDirExists: true, logBytes});
  assert.equal(readFileSync(logPath, 'utf8'), 'the node said something');
  assert.equal(existsSync(dataDir), false);
  assert.equal(readFileSync(join(cluster.rootDir, 'node-0-extra.txt'), 'utf8'), 'kept');
  assert.deepEqual(t.comments, [`embedded cluster evidence retained at ${cluster.rootDir}`]);
  rmSync(cluster.rootDir, {recursive: true, force: true});
});

test('a failed test keeps only the newest bytes of an oversized node log', async () => {
  const t = fakeTest(false);
  const cluster = createEmbeddedCluster(t);
  const {logPath, atStop} = planNode(cluster, 'x'.repeat(FORCED_LOG_BYTES - 1) + 'Z');
  await t.finish();
  assert.equal(atStop.logBytes, FORCED_LOG_BYTES, 'the log was whole when the node was asked to stop');
  assert.equal(statSync(logPath).size, RETAINED_LOG_BYTES);
  assert.equal(readFileSync(logPath, 'utf8').endsWith('Z'), true);
  rmSync(cluster.rootDir, {recursive: true, force: true});
});
