// D12/D15/D22: the campaign is driven by a frozen manifest written and
// digested before any run; digests come from the canonical owners; claims
// with no execution are not-measured, never a knob on a run.
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  COMPARATIVE_CAPACITY_PROFILE,
  COMPARATIVE_SMOKE_PROFILE,
  buildComparativeCampaignManifest,
  digestCampaignManifest,
} from '../comparative-benchmark-campaign-manifest.js';
import {buildScenarioAPairedSweepPlan} from '../oltp-paired-sweep-plan.js';
import {
  arrayEvery,
  arrayFilter,
  arrayMap,
  stringIncludes,
} from '../real-product-captured-intrinsics.js';

const TARGETS = ['lagrange', 'tidb-tikv', 'pg-patroni-sync-ha-rf3'];

function manifest() {
  return buildComparativeCampaignManifest({campaignId: 'bench-m-1',
    profile: COMPARATIVE_SMOKE_PROFILE, targets: TARGETS});
}

test('D15: dataset and plan digests come from the canonical owners, not label hashes',
  () => {
    const capacity = buildComparativeCampaignManifest({campaignId: 'bench-m-1',
      profile: COMPARATIVE_CAPACITY_PROFILE, targets: TARGETS});
    const sweep = buildScenarioAPairedSweepPlan({...COMPARATIVE_CAPACITY_PROFILE.sweep,
      slo: COMPARATIVE_CAPACITY_PROFILE.slo, workload: COMPARATIVE_CAPACITY_PROFILE.workload,
      systems: ['lagrange', 'tidb-tikv', 'postgresql'], repetitions: 6});
    assert.equal(capacity.plan.datasetDigest, `sha256:${sweep.identity.datasetSha256}`);
    assert.equal(capacity.plan.sweepPlanDigest, `sha256:${sweep.sweepPlanSha256}`);
    const smoke = manifest();
    assert.equal(smoke.plan.datasetDigest, capacity.plan.datasetDigest,
      'the same canonical dataset digest without a sweep');
    assert.equal(smoke.plan.semanticProfileDigest,
      `sha256:${sweep.identity.semanticProfileSha256}`);
  });

test('capacity manifest: every target x rate x repetition is a run, the system order ' +
  'rotated by the sweep owner', () => {
  const built = buildComparativeCampaignManifest({campaignId: 'bench-m-1',
    profile: COMPARATIVE_CAPACITY_PROFILE, targets: TARGETS});
  assert.deepEqual(built.plan.systems, ['lagrange', 'tidb-tikv', 'postgresql']);
  assert.equal(new Set(arrayMap(built.runs, (run) => run.claimKey)).size, built.runs.length);
  const leaderOf = (repetition) => arrayFilter(built.runs,
    (run) => run.repetition === repetition)[0].targetId;
  assert.deepEqual(arrayMap([1, 2, 3], leaderOf),
    ['lagrange', 'tidb-tikv', 'pg-patroni-sync-ha-rf3']);
  assert.ok(arrayEvery(built.runs, (run, index) => run.orderIndex === index &&
    run.workloadSubkind === 'main'));
});

test('manifest: the smoke workload is the workload dispatch owner\'s', () => {
  assert.equal(manifest().plan.workloadProfileId, 'scenario-a-smoke-v1');
});

test('manifest: multiple PostgreSQL configurations run together without system collision, ' +
  'while duplicate targetIds are refused', () => {
  const built = buildComparativeCampaignManifest({campaignId: 'bench-m-1',
    profile: COMPARATIVE_SMOKE_PROFILE, targets: ['pg-single-primary',
      'pg-patroni-sync-ha-rf3']});
  assert.equal(built.runs.length, 2);
  assert.deepEqual(arrayMap(built.runs, (r) => r.targetId), [
    'pg-single-primary', 'pg-patroni-sync-ha-rf3',
  ]);
  assert.throws(() => buildComparativeCampaignManifest({campaignId: 'bench-m-1',
    profile: COMPARATIVE_SMOKE_PROFILE, targets: ['pg-single-primary',
      'pg-single-primary']}), /duplicate configuration target/u);
});

test('D12/D22: runs carry no unobserved knobs; they are all Scenario A smoke', () => {
  // Claims without execution are stream A's coverage-manifest cells, not runs.
  const built = manifest();
  assert.equal(built.claims, undefined);
  const text = JSON.stringify(built.runs);
  for (const knob of ['liveMoveActive', 'partitionCount', 'netDelayMs', 'hopMult']) {
    assert.equal(stringIncludes(text, knob), false, knob);
  }
  assert.ok(arrayEvery(built.runs, (run) => run.scenario === 'scenarioA' &&
    run.subkind === 'smoke'));
  assert.equal(built.plan.profileClass, 'smoke');
});

test('manifest: frozen and digested; any change changes the digest', () => {
  const built = manifest();
  assert.ok(Object.isFrozen(built) && Object.isFrozen(built.runs));
  assert.match(built.manifestDigest, /^sha256:[0-9a-f]{64}$/u);
  const {manifestDigest, ...body} = built;
  assert.equal(digestCampaignManifest(body), manifestDigest);
  assert.notEqual(digestCampaignManifest({...body, campaignId: 'bench-m-2'}), manifestDigest);
});

test('manifest: an unknown target is refused', () => {
  assert.throws(() => buildComparativeCampaignManifest({campaignId: 'bench-m-1',
    profile: COMPARATIVE_SMOKE_PROFILE, targets: ['unknown-comparative-target']}),
  /unknown comparative target/u);
});

test('smoke plan: one run per arm at one offered rate, recorded order, not comparable, ' +
  'no sweep plan', () => {
  const built = manifest();
  assert.equal(built.comparable, false);
  assert.equal(built.runs.length, TARGETS.length);
  assert.deepEqual(arrayMap(built.runs, (run) => run.targetId), TARGETS);
  assert.equal(new Set(arrayMap(built.runs, (run) => run.offeredRatePerSec)).size, 1);
  assert.ok(arrayEvery(built.runs, (run) => run.repetition === 1));
  assert.equal(built.plan.sweepPlanDigest, null);
  assert.equal(built.plan.executionOrder, 'recorded-not-counterbalanced');
});

test('capacity plan keeps the v2 paired sweep', () => {
  const built = buildComparativeCampaignManifest({campaignId: 'bench-m-1',
    profile: COMPARATIVE_CAPACITY_PROFILE, targets: TARGETS});
  assert.equal(built.comparable, true);
  assert.match(built.plan.sweepPlanDigest, /^sha256:/u);
  assert.equal(built.runs.length, TARGETS.length * 2 * 6);
});
