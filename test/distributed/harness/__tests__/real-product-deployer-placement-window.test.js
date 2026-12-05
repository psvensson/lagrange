// The placement window sampled beside the Lagrange formation wait, through the real deployer: the
// record of a ready or failed formation, and a sample that cannot change either outcome.
// Substituted: the ssh transport (scripted answers).
import assert from 'node:assert/strict';
import {mock, test} from 'node:test';

import * as deployers from '../real-product-cluster-deployers.js';
import {createScriptedSsh} from './real-product-deployer-scripted-ssh-fixture.js';
import {
  LAGRANGE_IMAGE,
  createContainerLedger,
  dataHostNameRules,
  dockerRules,
  http,
  lagrangeHealthyRules,
} from './real-product-deployer-product-answers-fixture.js';
import {
  arrayFilter,
  arrayMap,
  arraySome,
} from '../real-product-captured-intrinsics.js';

const HOSTS = ['10.0.0.1', '10.0.0.2', '10.0.0.3'];
const FAST = {lagrangeImage: LAGRANGE_IMAGE,
  readiness: {stablePolls: 1, attempts: 3, intervalMs: 0, timeoutMs: 30, pollIntervalMs: 1}};

function baseInput(sshRun) {
  return {hosts: HOSTS, clientIp: '10.0.0.9', sshRun, opts: FAST, campaignId: 'camp-window',
    sleep: async () => {}};
}

test('the formation states its placement window record, ready or exhausted, and a sample ' +
  'cannot change either outcome', {timeout: 300000}, async () => {
  const ledger = createContainerLedger();
  const {sshRun, calls} = createScriptedSsh(lagrangeHealthyRules(ledger, {hosts: HOSTS}));
  const ready = await deployers.deployLagrangeCluster(baseInput(sshRun));
  assert.equal(ready.readiness.state, 'ready');
  assert.equal(ready.formationPlacementWindow.schema, 'formation-placement-window/v1');
  assert.equal(ready.formationPlacementWindow.intervalMs, 5000);
  assert.deepEqual(ready.formationPlacementWindow.samples, [],
    'a formation shorter than the sample interval takes no sample');
  assert.equal(arraySome(calls, (call) => /diagnostics\/services/u.test(call.command)), false);
  const notReady = http(503, {ready: false, phase: 'init', reasons: ['seed-contact']});
  const exhausted = createScriptedSsh([
    ...dataHostNameRules(), ...dockerRules(createContainerLedger()), [/curl/u, notReady]]);
  await assert.rejects(deployers.deployLagrangeCluster(baseInput(exhausted.sshRun)), (error) => {
    assert.equal(error.code, 'readiness_exhausted');
    assert.equal(error.deployment.formationPlacementWindow.schema, 'formation-placement-window/v1');
    assert.equal(error.deployment.formationPlacementWindow.taken, 0);
    return true;
  });
});

const settleTurns = async () => {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
};
const isSamplerRequest = (call) => /diagnostics\/services/u.test(call.command);

test('a failure that is no readiness exhaustion stops the sampler and still carries its record',
  {timeout: 300000}, async () => {
    mock.timers.enable({apis: ['setTimeout']});
    try {
      const {sshRun, calls} = createScriptedSsh(
        lagrangeHealthyRules(createContainerLedger(), {hosts: HOSTS}));
      await assert.rejects(deployers.deployLagrangeCluster({...baseInput(sshRun),
        onNodesStarted: async () => {
          throw new Error('hook failed');
        }}), (error) => {
        assert.equal(error.message, 'hook failed');
        assert.equal(error.formationPlacementWindow.schema, 'formation-placement-window/v1');
        return true;
      });
      mock.timers.tick(5000);
      await settleTurns();
      assert.equal(arraySome(calls, isSamplerRequest), false,
        'no sampler request after the formation ended');
    } finally {
      mock.timers.reset();
    }
  });

test('an exhausted formation whose description fails still carries the placement window record',
  {timeout: 300000}, async () => {
    const notReady = http(503, {ready: false, phase: 'init', reasons: ['seed-contact']});
    const scripted = createScriptedSsh([
      ...dataHostNameRules(), ...dockerRules(createContainerLedger()), [/curl/u, notReady]]);
    let polled = false;
    const sshRun = async (host, opts, command, timeoutMs) => {
      if (/readyz/u.test(command)) polled = true;
      if (polled && /docker (image )?inspect/u.test(command)) throw new Error('inspect down');
      return scripted.sshRun(host, opts, command, timeoutMs);
    };
    await assert.rejects(deployers.deployLagrangeCluster(baseInput(sshRun)), (error) => {
      assert.equal(error.code, 'readiness_exhausted');
      assert.equal(typeof error.deploymentUnobservable, 'string');
      assert.equal(error.deployment, undefined);
      assert.equal(error.formationPlacementWindow.schema, 'formation-placement-window/v1');
      return true;
    });
  });

async function formWithSamplerTick({tick}) {
  mock.timers.enable({apis: ['setTimeout']});
  try {
    const rules = [[/diagnostics\/services/u,
      () => new Promise(() => {})],
    ...lagrangeHealthyRules(createContainerLedger(), {hosts: HOSTS})];
    const scripted = createScriptedSsh(rules);
    let ticked = false;
    const sshRun = async (host, opts, command, timeoutMs) => {
      if (tick && !ticked && /readyz/u.test(command)) {
        ticked = true;
        mock.timers.tick(5000);
        await settleTurns();
      }
      return scripted.sshRun(host, opts, command, timeoutMs);
    };
    const deployment = await deployers.deployLagrangeCluster({...baseInput(sshRun),
      now: () => 1000000});
    return {deployment, calls: scripted.calls};
  } finally {
    mock.timers.reset();
  }
}

test('a sample that really occurs while its request hangs leaves the formation outcome unchanged',
  {timeout: 300000}, async () => {
    const control = await formWithSamplerTick({tick: false});
    const sampled = await formWithSamplerTick({tick: true});
    assert.equal(arraySome(control.calls, isSamplerRequest), false);
    assert.equal(arrayFilter(sampled.calls, isSamplerRequest).length, 1,
      'the sampler asked one node while the formation was polling');
    const formationCommands = (calls) => arrayMap(arrayFilter(calls, (call) =>
      !isSamplerRequest(call)), (call) => `${call.host} ${call.command}`);
    assert.deepEqual(formationCommands(sampled.calls), formationCommands(control.calls));
    assert.deepEqual(sampled.deployment.readiness, control.deployment.readiness);
    assert.deepEqual(sampled.deployment.formationTimes, control.deployment.formationTimes);
    assert.deepEqual(sampled.deployment.endpoint, control.deployment.endpoint);
    assert.deepEqual(sampled.deployment.formationPlacementWindow.samples, [],
      'the hanging request ended the formation without a retained answer');
  });
