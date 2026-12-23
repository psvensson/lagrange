// The golden corpus: independently justified proof obligations.
//
// Every obligation here was established OUTSIDE the selector - a real fix and
// the test that shipped with it, a declared impact contract, or a policy
// decision. None of it records what some earlier version of the selector chose,
// because freezing a mechanism's own output as its oracle proves only that the
// mechanism still agrees with itself. That was the defect three review rounds
// kept finding elsewhere in this work.
//
// The contract is one-directional on purpose:
//
//   the selector may become NARROWER or smarter over time
//   it may NEVER omit an obligation listed here
//
// So these fixtures assert minimum obligations, never exact selection counts.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';

import {
  buildExecutionPlan,
  loadSafetySpine,
} from '../../scripts/select-change-tests.js';
import {
  loadDailySelectionUniverse,
  selectDailyProofPlan,
} from '../../scripts/checks/daily-change-selection.js';
import {
  buildImpactContractRegistry,
} from '../../scripts/checks/impact-contract-registry.js';
import {
  REASON_COUPLED_WITNESS,
  REASON_IMPACT_WITNESS,
  SELECTION_PRECISE,
  SELECTION_REFUSED,
} from '../../scripts/checks/change-selection-constants.js';

const root = process.cwd();
const UTF8 = 'utf8';
const CORPUS_PATH = 'test/shards/selection-golden-corpus.json';
const VALID_DAILY_CASE_KINDS = new Set([
  'historical-source-only',
  'isolated-current-path',
  'inert-control',
  'unrelated-control',
]);

const corpus = JSON.parse(
  fs.readFileSync(path.join(root, CORPUS_PATH), UTF8));
const spine = loadSafetySpine(root);
const dailyUniverse = loadDailySelectionUniverse(root);

function planFor(fixture) {
  return buildExecutionPlan({
    changedPaths: fixture.changed,
    packageFields: fixture.changedPackageFields,
    planRoot: root,
  });
}

test('the corpus is a live oracle, not an abandoned fixture file', () => {
  assert.ok(corpus.fixtures.length >= 10,
    'too few fixtures to cover the policy surface');
  for (const fixture of corpus.fixtures) {
    assert.ok(fixture.provenance,
      `${fixture.id} must record WHERE its obligation came from`);
    assert.ok(fixture.why, `${fixture.id} must record why it matters`);
    assert.ok(Array.isArray(fixture.changed) && fixture.changed.length > 0);
    assert.ok(
      fixture.expectRefusal || fixture.mustIncludeSubsystems ||
      fixture.mustIncludeTests || fixture.expectSpineOnly,
      `${fixture.id} asserts nothing`);
  }
});

// One fixture's obligations, per kind. Split out so the test body reads as
// "every fixture, every obligation" rather than as one long branch tree.
function refusalFailures(fixture, plan) {
  if (plan.kind !== SELECTION_REFUSED) {
    return [`${fixture.id}: expected REFUSED, got ${plan.kind}`];
  }
  if (plan.refusalCode !== fixture.expectRefusal) {
    return [
      `${fixture.id}: refusal ${plan.refusalCode} != ${fixture.expectRefusal}`,
    ];
  }
  return [];
}

function obligationFailures(fixture, plan) {
  const selected = new Set(plan.tests.map((entry) => entry.path));
  const failures = [];
  for (const subsystem of fixture.mustIncludeSubsystems || []) {
    if (!plan.subsystems.includes(subsystem)) {
      failures.push(`${fixture.id}: missing subsystem ${subsystem}`);
    }
  }
  for (const testPath of fixture.mustIncludeTests || []) {
    if (!selected.has(testPath)) {
      failures.push(`${fixture.id}: MISSING OBLIGATION ${testPath}`);
    }
  }
  // Spine-only means no behavioural widening: beyond the spine, only a
  // test that OBSERVES a changed path (reads the document, lists its
  // directory) may run, and only for that reason (proof-authority-integrity).
  if (fixture.expectSpineOnly) {
    for (const entry of plan.tests) {
      if (spine.includes(entry.path)) continue;
      if (entry.reasons.every((reason) => reason.startsWith('observer:'))) {
        continue;
      }
      failures.push(
        `${fixture.id}: expected spine-only, got ${entry.path} for ` +
        `${entry.reasons.join(', ')}`);
    }
  }
  return failures;
}

function fixtureFailures(fixture) {
  const plan = planFor(fixture);
  if (fixture.expectRefusal) return refusalFailures(fixture, plan);
  if (plan.kind === SELECTION_REFUSED) {
    return [`${fixture.id}: unexpected refusal ${plan.refusals[0]}`];
  }
  return obligationFailures(fixture, plan);
}

test('every fixture obligation is met by the current selector', () => {
  assert.deepEqual(corpus.fixtures.flatMap(
    (fixture) => fixtureFailures(fixture)), []);
});

test('a refusal never smuggles a partial selection through', () => {
  // "the spine passed, therefore success" is the worst reading of a refusal:
  // it is exactly when scope is unknown that a green result misleads most.
  for (const fixture of corpus.fixtures.filter((f) => f.expectRefusal)) {
    const plan = planFor(fixture);
    assert.equal(plan.kind, SELECTION_REFUSED);
    assert.equal(plan.selectedCount, 0,
      `${fixture.id}: a refusal must select nothing`);
  }
});

test('every fixture path is real, or the obligation is fiction', () => {
  // A fixture naming a deleted file would pass forever while proving nothing.
  for (const fixture of corpus.fixtures) {
    for (const testPath of fixture.mustIncludeTests || []) {
      assert.ok(fs.existsSync(path.join(root, testPath)),
        `${fixture.id} names a test that no longer exists: ${testPath}`);
    }
    for (const changed of fixture.changed) {
      const synthetic = fixture.expectRefusal === 'UNKNOWN_SCOPE';
      if (synthetic) continue;
      assert.ok(fs.existsSync(path.join(root, changed)),
        `${fixture.id} names a source path that no longer exists: ${changed}`);
    }
  }
});

function dailyBooleanFailures(fixture, plan) {
  const failures = [];
  if (typeof fixture.expectInert === 'boolean' &&
      plan.inert !== fixture.expectInert) {
    failures.push(`${fixture.id}: expected inert=${fixture.expectInert}, ` +
      `got ${plan.inert}`);
  }
  if (typeof fixture.expectRunLiveE2e === 'boolean' &&
      plan.runLiveE2e !== fixture.expectRunLiveE2e) {
    failures.push(
      `${fixture.id}: expected runLiveE2e=${fixture.expectRunLiveE2e}, ` +
      `got ${plan.runLiveE2e}`,
    );
  }
  return failures;
}

function dailyFixtureFailures(fixture, plan) {
  if (plan.kind !== SELECTION_PRECISE) {
    return [`${fixture.id}: expected ${SELECTION_PRECISE}, got ${plan.kind} ` +
      `(${(plan.refusals || []).join('; ')})`];
  }
  const failures = dailyBooleanFailures(fixture, plan);
  const selected = new Set(plan.tests.map((entry) => entry.path));
  for (const testPath of fixture.mustIncludeTests || []) {
    if (!selected.has(testPath)) {
      failures.push(`${fixture.id}: MISSING TIER1 OBLIGATION ${testPath}`);
    }
  }
  for (const testPath of fixture.mustExcludeTests || []) {
    if (selected.has(testPath)) {
      failures.push(`${fixture.id}: UNEXPECTED TIER1 WIDENING ${testPath}`);
    }
  }
  return failures;
}

test('Tier 1 daily golden corpus keeps historical, isolated, inert, and unrelated cases well-formed and real', () => {
  const dailyFixtures = corpus.dailyFixtures || [];
  assert.ok(dailyFixtures.length >= 15,
    'dailyFixtures must cover historical, isolated, inert, and unrelated cases');
  const seenKinds = new Set();
  for (const fixture of dailyFixtures) {
    assert.ok(VALID_DAILY_CASE_KINDS.has(fixture.caseKind),
      `${fixture.id}: invalid caseKind ${fixture.caseKind}`);
    seenKinds.add(fixture.caseKind);
    assert.ok(fixture.provenance, `${fixture.id} must record provenance`);
    assert.ok(fixture.why, `${fixture.id} must record why it matters`);
    assert.ok(Array.isArray(fixture.changed) && fixture.changed.length > 0);
    assert.ok(
      (fixture.mustIncludeTests && fixture.mustIncludeTests.length > 0) ||
      (fixture.mustExcludeTests && fixture.mustExcludeTests.length > 0),
      `${fixture.id} must assert at least one inclusion or exclusion`,
    );
    for (const rel of [
      ...fixture.changed,
      ...(fixture.mustIncludeTests || []),
      ...(fixture.mustExcludeTests || []),
    ]) {
      assert.ok(fs.existsSync(path.join(root, rel)),
        `${fixture.id} names a path that no longer exists: ${rel}`);
    }
  }
  for (const kind of VALID_DAILY_CASE_KINDS) {
    assert.ok(seenKinds.has(kind),
      `dailyFixtures must include at least one ${kind} case`);
  }
});

test('every Tier 1 daily publication-selector obligation and non-widening control is met', () => {
  const failures = (corpus.dailyFixtures || []).flatMap((fixture) => {
    const plan = selectDailyProofPlan({
      root,
      changedPaths: fixture.changed,
      universe: dailyUniverse,
    });
    return dailyFixtureFailures(fixture, plan);
  });
  assert.deepEqual(failures, []);
});

test('Tier 1 daily corpus verifier negative control rejects missing obligations and over-widening', () => {
  const cl035 = corpus.dailyFixtures.find(
    (entry) => entry.id === 'daily-iso-cl035-seed-alone');
  const cl035Plan = selectDailyProofPlan({
    root,
    changedPaths: cl035.changed,
    universe: dailyUniverse,
  });
  const missingWitnessPlan = {
    ...cl035Plan,
    tests: cl035Plan.tests.filter(
      (entry) => !cl035.mustIncludeTests.includes(entry.path)),
  };
  assert.ok(
    dailyFixtureFailures(cl035, missingWitnessPlan).some((line) =>
      line.includes('MISSING TIER1 OBLIGATION')),
    'omitting a required Tier 1 obligation must fail the verifier',
  );

  const unrelated = corpus.dailyFixtures.find(
    (entry) => entry.id === 'daily-control-unrelated-cli-source');
  const unrelatedPlan = selectDailyProofPlan({
    root,
    changedPaths: unrelated.changed,
    universe: dailyUniverse,
  });
  const widenedPlan = {
    ...unrelatedPlan,
    tests: [
      ...unrelatedPlan.tests,
      {path: unrelated.mustExcludeTests[0], reasons: ['impact-witness: fake']},
    ],
  };
  assert.ok(
    dailyFixtureFailures(unrelated, widenedPlan).some((line) =>
      line.includes('UNEXPECTED TIER1 WIDENING')),
    'pulling a golden-guard witness onto an unrelated control must fail the verifier',
  );
});

function reasonsOf(plan, testPath) {
  return plan.tests.find((entry) => entry.path === testPath)?.reasons ?? [];
}

function stripStaticImporterRoutes(next, changedPath, witnessTest) {
  const importers = {...next.sealed.importers};
  const stripTest = (key) => {
    if (Array.isArray(importers[key])) {
      importers[key] = importers[key].filter((entry) => entry !== witnessTest);
    }
  };
  stripTest(changedPath);
  for (const parent of importers[changedPath] || []) {
    stripTest(parent);
  }
  return {...next, sealed: {...next.sealed, importers}};
}

function cloneUniverseWithoutRoutes(baseUniverse, changedPath, witnessTest, {
  removeContracts = [],
  removePairs = [],
  removeStaticImport = false,
  removeObserver = false,
} = {}) {
  const manifest = JSON.parse(JSON.stringify(baseUniverse.registry.manifest));
  for (const name of removeContracts) delete manifest.contracts[name];
  for (const pairId of removePairs) delete manifest.coupledPairs[pairId];
  const built = buildImpactContractRegistry(root, manifest);
  assert.deepEqual(built.problems, [], 'stripped test registry must remain valid');
  let next = {...baseUniverse, registry: built.registry};
  if (removeStaticImport) next = stripStaticImporterRoutes(next, changedPath, witnessTest);
  if (removeObserver && next.manifest.observations?.[witnessTest]) {
    const observations = {...next.manifest.observations};
    delete observations[witnessTest];
    next = {...next, manifest: {...next.manifest, observations}};
  }
  return next;
}

test('Tier 1 targeted route-removal negative controls verify sole contracts, redundant routes, and wiring witnesses', () => {
  const controls = corpus.dailyRouteControls;
  assert.ok(controls?.contractSoleCases?.length >= 10);
  assert.ok(controls?.redundantCases?.length >= 3);
  assert.ok(controls?.wiringWitnessCases?.length >= 4);

  for (const item of controls.contractSoleCases) {
    const plan = selectDailyProofPlan({
      root,
      changedPaths: [item.changedPath],
      universe: dailyUniverse,
    });
    assert.equal(plan.kind, SELECTION_PRECISE);
    const reasons = reasonsOf(plan, item.witnessTest);
    assert.ok(
      reasons.includes(`${REASON_IMPACT_WITNESS}: ${item.contract}`),
      `${item.changedPath} must select ${item.witnessTest} via ${item.contract}, got ${JSON.stringify(reasons)}`,
    );
    const nonContractReasons = reasons.filter((reason) =>
      !reason.startsWith(`${REASON_IMPACT_WITNESS}:`) &&
      !reason.startsWith(`${REASON_COUPLED_WITNESS}:`));
    assert.deepEqual(
      nonContractReasons,
      [],
      `${item.changedPath} contract-sole case should have no hidden redundant route: ${JSON.stringify(nonContractReasons)}`,
    );
    const stripped = cloneUniverseWithoutRoutes(
      dailyUniverse, item.changedPath, item.witnessTest,
      {removeContracts: [item.contract], removePairs: item.pairs},
    );
    const strippedPlan = selectDailyProofPlan({
      root,
      changedPaths: [item.changedPath],
      universe: stripped,
    });
    assert.equal(
      strippedPlan.tests.some((entry) => entry.path === item.witnessTest),
      false,
      `removing ${item.contract} must drop ${item.witnessTest} for ${item.changedPath}`,
    );
  }

  for (const item of controls.redundantCases) {
    const plan = selectDailyProofPlan({
      root,
      changedPaths: [item.changedPath],
      universe: dailyUniverse,
    });
    const reasons = reasonsOf(plan, item.witnessTest);
    assert.ok(reasons.includes(`${REASON_IMPACT_WITNESS}: ${item.contract}`));
    assert.ok(
      reasons.some((reason) => reason.startsWith(item.redundantPrefix)),
      `${item.changedPath} must record redundant route (${item.redundantPrefix}), got ${JSON.stringify(reasons)}`,
    );
    const contractOnlyRemoved = cloneUniverseWithoutRoutes(
      dailyUniverse, item.changedPath, item.witnessTest,
      {removeContracts: [item.contract], removePairs: item.pairs},
    );
    const stillSelected = selectDailyProofPlan({
      root,
      changedPaths: [item.changedPath],
      universe: contractOnlyRemoved,
    });
    assert.equal(
      stillSelected.tests.some((entry) => entry.path === item.witnessTest),
      true,
      `redundant route keeps ${item.witnessTest} selected when only ${item.contract} is removed`,
    );
    const allRemoved = cloneUniverseWithoutRoutes(
      dailyUniverse, item.changedPath, item.witnessTest,
      {removeContracts: [item.contract], removePairs: item.pairs, removeStaticImport: true},
    );
    const dropped = selectDailyProofPlan({
      root,
      changedPaths: [item.changedPath],
      universe: allRemoved,
    });
    assert.equal(
      dropped.tests.some((entry) => entry.path === item.witnessTest),
      false,
      `removing all relevant routes must drop ${item.witnessTest} for ${item.changedPath}`,
    );
  }

  for (const item of controls.wiringWitnessCases) {
    const plan = selectDailyProofPlan({
      root,
      changedPaths: [item.changedPath],
      universe: dailyUniverse,
    });
    assert.ok(
      plan.tests.some((entry) => entry.path === item.witnessTest),
      `${item.changedPath} must select wiring witness ${item.witnessTest}`,
    );
    const allRemoved = cloneUniverseWithoutRoutes(
      dailyUniverse, item.changedPath, item.witnessTest, item,
    );
    const dropped = selectDailyProofPlan({
      root,
      changedPaths: [item.changedPath],
      universe: allRemoved,
    });
    assert.equal(
      dropped.tests.some((entry) => entry.path === item.witnessTest),
      false,
      `removing all relevant routes must drop ${item.witnessTest} for ${item.changedPath}`,
    );
  }
});
