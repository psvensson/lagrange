import fs from 'node:fs';
import path from 'node:path';

import {
  RAFT_CHECKPOINT_DESCRIPTOR_FILE,
  RAFT_CHECKPOINT_PAYLOAD_FILE,
} from '../../src/raft/snapshot-checkpoint-constants.js';
import {gatherRetentionPins} from '../../src/raft/snapshot-retention.js';
import {createSealedSourceGeneration} from './snapshot-catchup-fixture.js';

// A real process exit drops the process-local pins and bypasses every finally.
// Record which file reached its ordinary rename boundary for the parent.
const [phase, workDir, checkpointsRoot, serializedIdentity] = process.argv.slice(2);
const identity = JSON.parse(serializedIdentity);
const directory = path.join(checkpointsRoot, '2');
const payload = path.join(directory, RAFT_CHECKPOINT_PAYLOAD_FILE);
const descriptor = path.join(directory, RAFT_CHECKPOINT_DESCRIPTOR_FILE);
const rename = fs.promises.rename.bind(fs.promises);

function crash(stagingFile) {
  fs.writeFileSync(path.join(workDir, 'interruption.json'), JSON.stringify({
    phase,
    stagingDirectory: path.dirname(stagingFile),
    payloadPresent: fs.existsSync(payload),
    descriptorPresent: fs.existsSync(descriptor),
    pins: gatherRetentionPins({checkpointsRoot}),
  }));
  process.kill(process.pid, 'SIGKILL');
}

fs.promises.rename = async (from, to) => {
  if (to === payload && phase === 'before-payload') crash(from);
  if (to === descriptor && phase === 'between-files') crash(from);
  await rename(from, to);
  if (to === descriptor && phase === 'after-descriptor') crash(from);
};

await createSealedSourceGeneration({
  workDir, checkpointsRoot, identity, partitionId: identity.raftGroupId,
  stateTable: identity.entity.id, term: 3, entryCount: 2,
});
throw new Error('checkpoint publisher did not reach the requested interruption');
