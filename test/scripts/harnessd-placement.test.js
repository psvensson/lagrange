import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {estimateFileCosts} from '../../scripts/run-classified-test-files.js';
import {discoverNative, nativeShard} from '../../scripts/lab/harnessd.js';
import {placementMachines, placementScript, runPlacedTestFiles} from '../../scripts/lab/probe.js';
import {fakeInventory} from './test-placement-fixtures.js';

const sha = 'a'.repeat(40);
const target = {host: 'alpha', endpoint: 'peer@alpha', worker: 'generation', generation: 'controller'};
const file = 'test/example.test.js';
const machine = {name: target.host, capability: {bootId: 'boot'}, factor: 1,
  target, repoPath: '/repo', speed: 1, nodeMajor: '22', avoid: []};

test('the placement threshold accounts for the controller lane limit', () => {
  const lanes = [{jobs: 4, files: [file]}, {jobs: 1, files: ['other']}];
  assert.deepEqual(estimateFileCosts(lanes, [], 2).map((cost) => cost.jobs), [2, 1]);
  assert.deepEqual(estimateFileCosts(lanes, []).map((cost) => cost.jobs), [4, 1]);
});

test('Harnessd discovery only uses registered workers under the Lab lock', async () => {
  const {state, fleet} = fakeInventory();
  fleet[0].capability.bootId = 'local';
  const calls = [];
  const input = {
    state, placementMachines, script: 'probe', parse: () => fleet[1].capability,
    call: async (request) => {
      calls.push(request);
      if (request.op === 'hosts') return [target, {host: 'local-workstation'}, {host: 'beta', endpoint: 'old'}];
      return {status: 0, log: 'probe'};
    },
    discoverFleet: async ({nodes, probe}) => {
      assert.deepEqual(nodes.map((n) => n.name), [target.host]);
      const capability = await probe({sshTarget: nodes[0].name, repoPath: '/repo'});
      return [fleet[0], {...fleet[1], capability}];
    },
  };
  Object.assign(fleet[1].capability, {bootId: 'remote', machineLock: {state: 'busy'}});
  const result = await discoverNative(input);
  assert.equal(result.fleet.length, 2);
  assert.deepEqual(result.machines.map((m) => m.target), [target]);
  assert.deepEqual(calls.map((r) => r.op), ['hosts', 'run']);
  fleet[1].capability.machineLock.state = 'free';
  assert.deepEqual((await discoverNative(input)).machines, []);
});

test('empty placement still measures the controller without contacting an unconfigured lab',
  async () => {
    const {fleet, state} = fakeInventory();
    const [controller] = fleet;
    controller.capability.bootId = 'local';
    const calls = [];
    const input = {
      placementMachines, requirement: {nodeMinimum: '22.12.0'},
      call: async (request) => {
        calls.push(request.op); return [];
      },
      localProbe: () => controller.capability,
      discoverFleet: async ({nodes, probe, nodeMinimum}) => {
        assert.deepEqual(nodes, []);
        assert.equal(nodeMinimum, '22.12.0');
        assert.equal(await probe({sshTarget: null}), controller.capability);
        return [controller];
      },
    };
    const discover = (nodes) => discoverNative({...input, state: {nodes}});
    const measured = {fleet: [controller], machines: []};
    assert.deepEqual(await discover({}), measured);
    assert.deepEqual(await discover({'local-workstation': {ssh: 'local'}}), measured);
    assert.deepEqual(calls, []);
    assert.deepEqual(await discover(state.nodes), measured);
    assert.deepEqual(calls, ['hosts']);
    delete controller.capability.bootId;
    assert.deepEqual(await discover({}), measured);
  });

function shard(t, call, files = [file]) {
  const root = mkdtempSync(join(tmpdir(), 'harnessd-placement-'));
  t.after(() => rmSync(root, {force: true, recursive: true}));
  return nativeShard({machine, files}, {sha, deadlineMs: 2000}, {
    root, args: ['', '', '', '', ''], bundleFor: () => null, call,
    script: (list, head) => placementScript(list, true, head),
  });
}

test('the native command binds source, worker, supervisor and a private mount', async (t) => {
  const result = await shard(t, async (request) => {
    assert.equal(request.target, target);
    assert.equal(request.timeoutSeconds, 2);
    assert.ok(request.argv.includes(sha));
    const script = request.argv.find((arg) => arg.includes('git clone'));
    assert.match(request.argv.join(' '), /mount -t tmpfs/u);
    assert.match(script, /git bundle|bundle verify/u);
    assert.match(script, /LAGRANGE_PLACEMENT=local/u);
    assert.match(script, /placement-worker\.js/u);
    assert.ok(script.includes(file));
    assert.doesNotMatch(script, /worktree prune|machine\.lock|ssh /u);
    return {status: 0, log: 'placement-head=' + sha};
  }).done;
  assert.equal(result.status, 0, result.reason);
  const mismatch = await shard(t, async () => ({status: 0, log: 'placement-head=bad'})).done;
  assert.equal(mismatch.status, 1);
});

test('lost Harnessd observation blocks the run without issuing the shard again', async (t) => {
  const seen = [];
  const files = Array.from({length: 10}, (_, i) => 'file-' + i);
  const status = await runPlacedTestFiles(files, {
    env: {}, write: () => {}, checkBase: () => sha, commitAt: () => sha,
    discover: async () => ({machines: [machine]}),
    planCosts: () => files.map((name) => ({file: name, jobs: 1, ms: 90000})),
    runLocal: (list) => {
      seen.push(...list); return 0;
    },
    runRemote: (batch) => shard(t, async () => {
      seen.push(...batch.files);
      throw new Error('uncertain');
    }, batch.files),
  });
  assert.equal(status, 1);
  assert.deepEqual(seen.sort(), files);
});
