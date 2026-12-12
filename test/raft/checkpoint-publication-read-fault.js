// Run as the main entry and worker preload of an isolated fixture process.
// The single injected error leaves the existing checkpoint's bytes and mode intact.
import fs from 'node:fs';
import path from 'node:path';
import {isMainThread} from 'node:worker_threads';

const target = process.env.LAGRANGE_TEST_CHECKPOINT_DESCRIPTOR;
const observed = process.env.LAGRANGE_TEST_CHECKPOINT_READ_ERROR;

if (!isMainThread) {
  const readFile = fs.readFileSync;
  fs.readFileSync = function(file, ...args) {
    if (file === target && !fs.existsSync(observed)) {
      fs.writeFileSync(observed, 'EIO');
      throw Object.assign(new Error('checkpoint storage temporarily unavailable'), {code: 'EIO'});
    }
    return readFile.call(this, file, ...args);
  };
} else {
  const {default: Database} = await import('better-sqlite3');
  const {createSqliteStateMachineCheckpoint} = await import(
    '../../src/raft/snapshot-checkpoint-store.js');
  const [sourceDbPath, serializedIdentity, resultPath] = process.argv.slice(2);
  const identity = JSON.parse(serializedIdentity);
  const writer = new Database(sourceDbPath);
  let result;
  try {
    result = await createSqliteStateMachineCheckpoint({
      db: writer, identity, raftRsGroupId: identity.raftGroupId,
      checkpointsRoot: path.dirname(path.dirname(target)),
    });
  } catch (error) {
    result = {error: error.message, code: error.code};
  } finally {
    writer.close();
  }
  fs.writeFileSync(resultPath, JSON.stringify(result));
}
