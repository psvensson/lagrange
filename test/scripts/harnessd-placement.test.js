import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {estimateFileCosts} from '../../scripts/run-classified-test-files.js';
import {discoverNative, nativeShard} from '../../scripts/lab/harnessd.js';
import {
  DEFAULT_MAX_TELEMETRY_AGE_MS,
  NATIVE_MAX_BUNDLE_BYTES,
  PREFLIGHT_REASON,
} from '../../scripts/lab/placement-scheduler.js';
import {placementMachines, placementScript, runPlacedTestFiles} from '../../scripts/lab/probe.js';
import {fakeInventory} from './test-placement-fixtures.js';

const sha = 'a'.repeat(40);
const FIXED_NOW_MS = 1_760_000_000_000;
const target = {host: 'alpha', endpoint: 'peer@alpha', worker: 'generation', generation: 'controller'};
const file = 'test/example.test.js';
function validMachine(overrides = {}) {
  return {
    name: target.host,
    capability: {
      bootId: 'boot',
      probedAt: FIXED_NOW_MS - 10_000,
      nodeVersion: 'v22.22.3',
      thermal: 'measured',
      repoPath: '/repo',
      repo: {present: true, head: sha, nodeModules: true, dependenciesCurrent: true},
      tools: {git: true, helm: true},
      usernsAvailable: true,
      ...overrides.capability,
    },
    readiness: overrides.readiness !== undefined ?
      overrides.readiness :
      {ready: true, missing: [], gaps: []},
    requirement: overrides.requirement !== undefined ?
      overrides.requirement :
      {nodeMinimum: '22.12.0'},
    factor: 1,
    target: overrides.target !== undefined ? overrides.target : target,
    repoPath: overrides.repoPath !== undefined ? overrides.repoPath : '/repo',
    speed: 1,
    nodeMajor: overrides.nodeMajor !== undefined ? overrides.nodeMajor : '22',
    avoid: [],
    ...(overrides.name !== undefined ? {name: overrides.name} : {}),
  };
}
const machine = validMachine();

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

function shard(t, call, files = [file], extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'harnessd-placement-'));
  t.after(() => rmSync(root, {force: true, recursive: true}));
  return nativeShard(
    {machine: extra.machine ?? machine, files, requires: extra.requires},
    {sha, deadlineMs: 2000, now: () => FIXED_NOW_MS, ...extra.options},
    {
      root,
      args: ['', '', '', '', ''],
      bundleFor: extra.bundleFor ?? (() => null),
      call,
      script: (list, head) => placementScript(list, true, head),
    },
  );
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

test('native preflight refuses missing, stale, or incompatible discovery facts before invoking transport',
  async (t) => {
    const cases = [
      {
        label: 'missing nodeVersion despite truthy nodeMajor',
        machine: validMachine({capability: {nodeVersion: null}}),
        expectedReason: PREFLIGHT_REASON.NODE_INCOMPATIBLE,
      },
      {
        label: 'incompatible Node semver below nodeMinimum',
        machine: validMachine({capability: {nodeVersion: 'v20.11.0'}, nodeMajor: '20'}),
        expectedReason: PREFLIGHT_REASON.NODE_INCOMPATIBLE,
      },
      {
        label: 'missing Git repo / objects unavailable',
        machine: validMachine({capability: {repo: {present: false, head: null}}}),
        expectedReason: PREFLIGHT_REASON.MISSING_OBJECTS,
      },
      {
        label: 'unbundled unknown SHA without objectsAvailable',
        machine: validMachine({
          capability: {repo: {present: true, head: 'b'.repeat(40), nodeModules: true, dependenciesCurrent: true}},
        }),
        expectedReason: PREFLIGHT_REASON.MISSING_OBJECTS,
      },
      {
        label: 'missing git tool',
        machine: validMachine({capability: {tools: {git: false}}}),
        expectedReason: PREFLIGHT_REASON.TOOLS_MISSING,
      },
      {
        label: 'missing userns support',
        machine: validMachine({capability: {usernsAvailable: false}}),
        expectedReason: PREFLIGHT_REASON.TOOLS_MISSING,
      },
      {
        label: 'missing shard-required tool (psql)',
        machine: validMachine({capability: {tools: {git: true, psql: false}}}),
        requires: ['exec:psql'],
        expectedReason: PREFLIGHT_REASON.TOOLS_MISSING,
      },
      {
        label: 'stale telemetry past maxTelemetryAgeMs',
        machine: validMachine({
          capability: {probedAt: FIXED_NOW_MS - DEFAULT_MAX_TELEMETRY_AGE_MS - 1},
        }),
        expectedReason: PREFLIGHT_REASON.TELEMETRY_STALE,
      },
      {
        label: 'missing telemetry timestamp',
        machine: validMachine({capability: {probedAt: null}}),
        expectedReason: PREFLIGHT_REASON.TELEMETRY_STALE,
      },
      {
        label: 'missing bootId refuses both telemetry and identity',
        machine: validMachine({capability: {bootId: ''}}),
        expectedReason: PREFLIGHT_REASON.IDENTITY_INVALID,
      },
      {
        label: 'mismatched target.host vs machine.name',
        machine: validMachine({target: {...target, host: 'beta'}}),
        expectedReason: PREFLIGHT_REASON.IDENTITY_INVALID,
      },
    ];

    for (const entry of cases) {
      let calls = 0;
      const result = await shard(t, async () => {
        calls += 1;
        return {status: 0, log: `placement-head=${sha}`};
      }, [file], {machine: entry.machine, requires: entry.requires}).done;
      assert.equal(calls, 0, `${entry.label}: transport must NOT be invoked`);
      assert.equal(result.status, 1, `${entry.label}: expected refusal`);
      assert.ok(result.reason.includes(entry.expectedReason),
        `${entry.label}: expected ${entry.expectedReason}, got ${result.reason}`);
    }

    // Oversized bundle refused before transport call.
    let bundleCalls = 0;
    const bundleRoot = mkdtempSync(join(tmpdir(), 'harnessd-oversized-'));
    t.after(() => rmSync(bundleRoot, {force: true, recursive: true}));
    const oversized = join(bundleRoot, 'big.bundle');
    writeFileSync(oversized, Buffer.alloc(NATIVE_MAX_BUNDLE_BYTES + 1, 0x42));
    const bundleResult = await shard(t, async () => {
      bundleCalls += 1;
      return {status: 0, log: `placement-head=${sha}`};
    }, [file], {bundleFor: () => oversized}).done;
    assert.equal(bundleCalls, 0);
    assert.equal(bundleResult.status, 1);
    assert.ok(bundleResult.reason.includes(PREFLIGHT_REASON.BUNDLE_TOO_LARGE));

    // Positive control: complete valid discovery facts (including WSL2 thermal=unmeasurable) dispatch cleanly.
    let dispatched = 0;
    const wslMachine = validMachine({capability: {thermal: 'unmeasurable'}});
    const ok = await shard(t, async () => {
      dispatched += 1;
      return {status: 0, log: `placement-head=${sha}`};
    }, [file], {machine: wslMachine}).done;
    assert.equal(dispatched, 1);
    assert.equal(ok.status, 0, ok.reason);
  });
