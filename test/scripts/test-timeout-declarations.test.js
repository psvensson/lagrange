import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';

import {
  extractTimeoutDeclarations,
} from '../../scripts/checks/test-timeout-declarations.js';

const FILE = 'fixture.test.js';
const RUNNER = 'scripts/run-test-files.js';
const TAP_DEFAULT_SECONDS = 30;
const MACHINE_FACTOR_IMPORT =
  'import {scaleByMachineFactor as scale} from \'./scripts/test-machine-factor.js\';\n';

function extract(source) {
  return extractTimeoutDeclarations(source, FILE);
}

test('a literal timeout resolves', () => {
  const {milliseconds, problems} = extract(
    'test(\'slow\', {timeout: 90000}, async () => {});');
  assert.deepEqual(problems, []);
  assert.equal(milliseconds, 90000);
});

test('a file-local named constant resolves', () => {
  const {milliseconds, problems} = extract(
    'const TOOLCHAIN_TIMEOUT_MS = 300000;\n' +
    'test(\'slow\', {timeout: TOOLCHAIN_TIMEOUT_MS}, async () => {});');
  assert.deepEqual(problems, []);
  assert.equal(milliseconds, 300000,
    'the guideline-compliant named form must not be inert: this exact shape ' +
    'silently ran under the 30s cap in 18 files');
});

test('numeric separators in a named constant resolve', () => {
  const {milliseconds, problems} = extract(
    'const FILE_TIMEOUT_MS = 180_000;\n' +
    'test(\'slow\', {timeout: FILE_TIMEOUT_MS}, async () => {});');
  assert.deepEqual(problems, []);
  assert.equal(milliseconds, 180000);
});

test('arithmetic over resolvable operands folds', () => {
  const {milliseconds, problems} = extract(
    'const BASE_MS = 120000;\n' +
    'test(\'slow\', {timeout: BASE_MS * 2}, async () => {});');
  assert.deepEqual(problems, []);
  assert.equal(milliseconds, 240000);
});

test('only the canonical machine-factor operation scales a declaration', () => {
  const source = MACHINE_FACTOR_IMPORT +
    'const SEEDS = 3; const REFERENCE_MS = 10000;\n' +
    'test(\'seed work\', {timeout: SEEDS * scale(REFERENCE_MS)}, () => {});';
  for (const [factor, expected] of [['1', 30000], ['3', 90000], ['1.4', 42000]]) {
    assert.deepEqual(extractTimeoutDeclarations(source, FILE, {
      env: {LAGRANGE_TEST_MACHINE_FACTOR: factor},
    }), {milliseconds: expected, hasDeclaration: true, problems: []});
  }
});

test('declaration presence distinguishes absent, small, equal and non-positive budgets', () => {
  assert.deepEqual(extract('test(\'ordinary\', () => {});'), {
    milliseconds: 0, hasDeclaration: false, problems: [],
  });
  for (const [budget, milliseconds] of [[0, 0], ['0 - 1', 0],
    [1000, 1000], [30000, 30000], [90000, 90000]]) {
    assert.deepEqual(extract(`test('declared', {timeout: ${budget}}, () => {});`), {
      milliseconds, hasDeclaration: true, problems: [],
    });
  }
  const unsupported = extract('test(\'unresolved\', {timeout: -1}, () => {});');
  assert.equal(unsupported.hasDeclaration, true);
  assert.equal(unsupported.problems.length, 1, 'unsupported unary syntax retains its refusal');
});

test('same-named functions and shadowed imports cannot impersonate the scaler', () => {
  const use = 'test(\'work\', {timeout: scale(10000)}, () => {});';
  const sources = [
    'function scale(value) {return value;}\n' + use,
    'import {scaleByMachineFactor as scale} from \'./not-the-owner.js\';\n' + use,
    MACHINE_FACTOR_IMPORT + 'function run(scale) {' + use + '}',
    MACHINE_FACTOR_IMPORT + 'function run({scale}) {' + use + '}',
    MACHINE_FACTOR_IMPORT + 'function run([scale]) {' + use + '}',
    MACHINE_FACTOR_IMPORT + 'function run(...scale) {' + use + '}',
    MACHINE_FACTOR_IMPORT + 'function run(scale = 0) {' + use + '}',
    MACHINE_FACTOR_IMPORT + 'function run() {function scale() {} ' + use + '}',
    MACHINE_FACTOR_IMPORT + 'try {} catch (scale) {' + use + '}',
    MACHINE_FACTOR_IMPORT + 'scale = other;\n' + use,
    MACHINE_FACTOR_IMPORT + '({scale} = other);\n' + use,
    MACHINE_FACTOR_IMPORT + 'test(\'work\', {timeout: scale(10000, 3)}, () => {});',
  ];
  for (const source of sources) {
    const result = extractTimeoutDeclarations(source, FILE, {
      env: {LAGRANGE_TEST_MACHINE_FACTOR: '3'},
    });
    assert.equal(result.milliseconds, 0, source);
    assert.equal(result.problems.length, 1, source);
  }
});

test('the largest of several declarations wins', () => {
  const {milliseconds, problems} = extract(
    'const SMALL_MS = 45000;\n' +
    'test(\'a\', {timeout: SMALL_MS}, async () => {});\n' +
    'test(\'b\', {timeout: 90000}, async () => {});\n' +
    'test(\'c\', {timeout: 60000}, async () => {});');
  assert.deepEqual(problems, []);
  assert.equal(milliseconds, 90000);
});

test('declarations below the tap default need no lift', () => {
  const {milliseconds, problems} = extract(
    'test(\'quick\', {timeout: 5000}, async () => {});');
  assert.deepEqual(problems, []);
  assert.ok(milliseconds / 1000 <= TAP_DEFAULT_SECONDS,
    'a sub-default declaration must not raise the cap');
});

test('comments and strings are never read as declarations', () => {
  const {milliseconds, problems} = extract(
    '// test("x", {timeout: 999000}, async () => {});\n' +
    '/* {timeout: 888000} */\n' +
    'const note = \'use {timeout: 777000} for slow tests\';\n' +
    'test(\'quick\', {timeout: 5000}, async () => {});');
  assert.deepEqual(problems, []);
  assert.equal(milliseconds, 5000,
    'a regex over raw source would have picked up the commented and quoted ' +
    'values; parsing must not');
});

test('a timeout option not passed to a test call is ignored', () => {
  const {milliseconds, problems} = extract(
    'validateRuntimeConfig({timeout: 500000});\n' +
    'test(\'quick\', {timeout: 5000}, async () => {});');
  assert.deepEqual(problems, []);
  assert.equal(milliseconds, 5000,
    'only options objects passed to a test call declare a test timeout');
});

test('an unresolvable expression is reported, never silently inert', () => {
  const {milliseconds, problems} = extract(
    'const BASE_MS = 1000;\n' +
    'test(\'slow\', {timeout: BASE_MS * multiplier()}, async () => {});');
  assert.equal(milliseconds, 0);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /cannot resolve/u);
  assert.match(problems[0], new RegExp(FILE, 'u'),
    'the diagnostic must name the file');
});

test('an unknown identifier is reported with its name', () => {
  const {problems} = extract(
    'test(\'slow\', {timeout: SOME_OTHER_TIMEOUT_MS}, async () => {});');
  assert.equal(problems.length, 1);
  assert.match(problems[0], /SOME_OTHER_TIMEOUT_MS/u);
});

test('an ambiguously rebound identifier is reported', () => {
  const {problems} = extract(
    'const LIMIT_MS = 45000;\n' +
    'function other() { const LIMIT_MS = 90000; return LIMIT_MS; }\n' +
    'test(\'slow\', {timeout: LIMIT_MS}, async () => {});');
  assert.equal(problems.length, 1);
  assert.match(problems[0], /ambiguous/u);
});

// Boundary cases an independent verifier found silently returning a wrong
// number or a silent 0 — each contradicting this module's promise that anything
// unresolvable is reported. They are regression tests, not hypotheticals.
test('a let-bound timeout is reported rather than assumed constant', () => {
  const rebound = extract(
    'let LIMIT_MS = 90000;\n' +
    'LIMIT_MS = 1000;\n' +
    'test(\'slow\', {timeout: LIMIT_MS}, async () => {});');
  assert.equal(rebound.milliseconds, 0,
    'a reassignable binding must never be resolved to a stale literal');
  assert.equal(rebound.problems.length, 1);

  const declaredLet = extract(
    'let LIMIT_MS = 90000;\n' +
    'test(\'slow\', {timeout: LIMIT_MS}, async () => {});');
  assert.equal(declaredLet.problems.length, 1,
    'let is reassignable anywhere, so it is not a stable declaration');
});

test('a computed timeout key is reported, not skipped', () => {
  const {milliseconds, problems} = extract(
    'test(\'slow\', {[\'timeout\']: 300000}, async () => {});');
  assert.equal(milliseconds, 0);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /computed key/u);
});

test('a spread options object is reported, not silently empty', () => {
  const {milliseconds, problems} = extract(
    'const OPTS = {timeout: 300000};\n' +
    'test(\'slow\', {...OPTS}, async () => {});');
  assert.equal(milliseconds, 0);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /spread/u);
});

test('division by zero is reported, not a silent fallback', () => {
  const {milliseconds, problems} = extract(
    'const BASE_MS = 300000;\n' +
    'const DIVISOR = 0;\n' +
    'test(\'slow\', {timeout: BASE_MS / DIVISOR}, async () => {});');
  assert.equal(milliseconds, 0);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /divides by zero/u);
});

test('modifier forms such as test.only still declare a timeout', () => {
  const only = extract(
    'test.only(\'slow\', {timeout: 300000}, async () => {});');
  assert.deepEqual(only.problems, []);
  assert.equal(only.milliseconds, 300000,
    'matching only on the property name missed test.only entirely');
});

test('an unparseable file is reported rather than treated as undeclared', () => {
  const {problems} = extract('this is ( not javascript');
  assert.equal(problems.length, 1);
  assert.match(problems[0], /could not be parsed/u);
});

// End-to-end: the runner must export the derived TAP_TIMEOUT, and an explicit
// caller value must still win (the classified exclusive lane relies on it).
// The fixture must live INSIDE the working directory (the runner refuses
// outside paths) but OUTSIDE test/ (a *.test.js file there would join the live
// census and show up as manifest drift). test-output/ is gitignored and is not
// walked by the classification census, so it satisfies both.
const FIXTURE_PARENT = 'test-output/tap-timeout-fixtures';

// The fixture ASSERTS the cap it was given rather than printing it: the runner
// summarises child TAP output, so a printed value would never reach stdout,
// whereas a mismatch fails the child and makes execFileSync throw.
function runFixture(declaredMs, expectedSeconds, env, expectedCaseMs = null) {
  fs.mkdirSync(FIXTURE_PARENT, {recursive: true});
  const directory = fs.mkdtempSync(path.join(FIXTURE_PARENT, 'run-'));
  const fixture = path.join(directory, 'echo-timeout.test.js');
  const factorOwner = path.relative(directory, 'scripts/test-machine-factor.js');
  fs.writeFileSync(fixture,
    'import t from \'tap\';\n' +
    `import {scaleByMachineFactor} from ${JSON.stringify(factorOwner)};\n` +
    `const FIXTURE_TIMEOUT_MS = ${declaredMs};\n` +
    `t.test('observes the cap', {timeout: ${declaredMs}}, (tt) => {\n` +
    '  tt.equal(process.env.TAP_TIMEOUT, ' +
    `${JSON.stringify(expectedSeconds)});\n` +
    `  tt.equal(t.options.timeout, ${(expectedSeconds === undefined ?
      TAP_DEFAULT_SECONDS : Number(expectedSeconds)) * 1000});\n` +
    (expectedCaseMs === null ? '' :
      `  tt.equal(FIXTURE_TIMEOUT_MS, ${expectedCaseMs});\n`) +
    '  tt.end();\n' +
    '});\n');
  // Strip any ambient lane-owned TAP_TIMEOUT / TAP_TIMEOUT_FLOOR before
  // applying the case's own env: CI lanes legitimately export a floor
  // (release.yml/ci.yml set TAP_TIMEOUT_FLOOR=120), and the derivation
  // cases must observe the runner's derived value, not the lane's. The
  // explicit-caller and floor cases supply their own values via `env`.
  const {
    TAP_TIMEOUT: _ambientLaneCap,
    TAP_TIMEOUT_FLOOR: _ambientLaneFloor,
    ...hermeticEnv
  } = process.env;
  try {
    execFileSync(process.execPath, [RUNNER, '--jobs=1', fixture], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: {...hermeticEnv, ...env},
    });
    return true;
  } finally {
    fs.rmSync(directory, {force: true, recursive: true});
  }
}

test('the runner exports the derived cap and honours a lane-owned one', () => {
  assert.equal(runFixture(90000, '90', {}), true,
    'a 90000ms declaration must reach the child as TAP_TIMEOUT=90');
  assert.equal(runFixture(90000, '120', {TAP_TIMEOUT: '120'}), true,
    'an explicit caller TAP_TIMEOUT must win over the derived value');
  assert.throws(() => runFixture(90000, '45', {}), /Command failed/u,
    'the fixture must genuinely observe the cap, not pass unconditionally');
});

test('case timer and file cap scale once while an explicit caller cap wins', () => {
  const factor = {LAGRANGE_TEST_MACHINE_FACTOR: '3'};
  assert.equal(runFixture('3 * scaleByMachineFactor(10000)', '90', factor, 90000), true);
  assert.equal(runFixture('8 * scaleByMachineFactor(10000)', '240', factor, 240000), true);
  assert.equal(runFixture('3 * scaleByMachineFactor(10000)', '120',
    {...factor, TAP_TIMEOUT: '120'}, 90000), true);
  assert.equal(runFixture(90000, '90', factor, 90000), true,
    'an already numeric budget is not scaled again by the runner');
});

test('small and non-positive declarations retain their existing root and floor behavior', () => {
  const factor = {LAGRANGE_TEST_MACHINE_FACTOR: '2.3'};
  for (const budget of [1000, 30000, 0, '0 - 1']) {
    assert.equal(runFixture(budget, undefined, factor), true,
      'a declared budget is not an implicit machine-scaled root');
    assert.equal(runFixture(budget, '120', {...factor, TAP_TIMEOUT_FLOOR: '120'}), true,
      'the existing lane floor remains effective');
  }
  assert.equal(runFixture(1000, '10', {...factor, TAP_TIMEOUT_FLOOR: '10'}), true,
    'the small-declaration floor behavior is unchanged');
  assert.throws(() => runFixture(-1, undefined, factor), /Command failed/u,
    'unresolved unary declarations still refuse before launch');
});

// The CI lanes export TAP_TIMEOUT_FLOOR (ci.yml, release.yml): a minimum for
// files that declare less, never a cap on a file that declares more. An
// ambient TAP_TIMEOUT clobbered declarations — critical-replica-placement-
// causal-trace declares 300s, runs ~150s, and died at 120s on main.
test('a lane floor raises a smaller declaration and never cuts a larger one',
  () => {
    assert.equal(runFixture(90000, '120', {TAP_TIMEOUT_FLOOR: '120'}), true,
      'a 90000ms declaration under a 120s floor runs at the floor');
    assert.equal(runFixture(300000, '300', {TAP_TIMEOUT_FLOOR: '120'}), true,
      'a 300000ms declaration under a 120s floor keeps its 300s budget');
    assert.throws(
      () => runFixture(300000, '120', {TAP_TIMEOUT_FLOOR: '120'}),
      /Command failed/u,
      'the floor must not be observed as a 120s cap on a 300s declaration');
  });

// Under predecessor-proof, the base checkout's run-test-files.js executes test
// files inside the candidate checkout (`cwd`). The canonical machine-factor
// owner belongs to that candidate checkout, not the predecessor extraction.
test('machine-factor owner resolves against the checkout root under test', () => {
  const candidateRoot = path.resolve(FIXTURE_PARENT, 'candidate-checkout');
  const testFile = path.join(candidateRoot, 'test', 'bootstrap', 'sample.test.js');
  const source =
    'import {scaleByMachineFactor} from \'../../scripts/test-machine-factor.js\';\n' +
    'const TEST_TIMEOUT_MS = 60000;\n' +
    'test(\'scaled\', {timeout: scaleByMachineFactor(TEST_TIMEOUT_MS)}, async () => {});\n';
  assert.deepEqual(extractTimeoutDeclarations(source, testFile, {
    cwd: candidateRoot,
    env: {LAGRANGE_TEST_MACHINE_FACTOR: '2'},
  }), {milliseconds: 120000, hasDeclaration: true, problems: []});

  // Importing a different checkout's scaler (even the runner's own checkout)
  // must remain refused when evaluating against candidateRoot.
  const runnerScalerSpecifier = path.relative(
    path.dirname(testFile), path.resolve('scripts/test-machine-factor.js'),
  );
  const wrongOwnerSource =
    `import {scaleByMachineFactor} from ${JSON.stringify(runnerScalerSpecifier)};\n` +
    'test(\'wrong\', {timeout: scaleByMachineFactor(60000)}, async () => {});\n';
  const refused = extractTimeoutDeclarations(wrongOwnerSource, testFile, {
    cwd: candidateRoot,
    env: {LAGRANGE_TEST_MACHINE_FACTOR: '2'},
  });
  assert.equal(refused.milliseconds, 0);
  assert.equal(refused.problems.length, 1);
});

test('run-test-files resolves scaleByMachineFactor when invoked from another checkout', () => {
  fs.mkdirSync(FIXTURE_PARENT, {recursive: true});
  const candidateRoot = fs.mkdtempSync(path.join(FIXTURE_PARENT, 'candidate-'));
  const absoluteRunner = path.resolve(RUNNER);
  const {
    TAP_TIMEOUT: _ambientLaneCap,
    TAP_TIMEOUT_FLOOR: _ambientLaneFloor,
    ...hermeticEnv
  } = process.env;
  try {
    const ownerSource = path.resolve('scripts/test-machine-factor.js');
    const ownerDest = path.join(candidateRoot, 'scripts/test-machine-factor.js');
    const fixture = path.join(candidateRoot, 'cases', 'cross-checkout.test.js');
    fs.mkdirSync(path.dirname(ownerDest), {recursive: true});
    fs.mkdirSync(path.dirname(fixture), {recursive: true});
    fs.copyFileSync(ownerSource, ownerDest);
    fs.symlinkSync(path.resolve('node_modules'), path.join(candidateRoot, 'node_modules'));
    fs.writeFileSync(path.join(candidateRoot, 'package.json'), '{"type":"module"}\n');
    fs.writeFileSync(fixture,
      'import t from \'tap\';\n' +
      'import {scaleByMachineFactor} from \'../scripts/test-machine-factor.js\';\n' +
      'const BASE_MS = 45000;\n' +
      't.test(\'scaled across checkout\', {timeout: scaleByMachineFactor(BASE_MS)}, (tt) => {\n' +
      '  tt.equal(process.env.TAP_TIMEOUT, \'90\');\n' +
      '  tt.equal(t.options.timeout, 90000);\n' +
      '  tt.end();\n' +
      '});\n');
    execFileSync(process.execPath, [absoluteRunner, '--jobs=1', 'cases/cross-checkout.test.js'], {
      cwd: candidateRoot,
      encoding: 'utf8',
      env: {...hermeticEnv, LAGRANGE_TEST_MACHINE_FACTOR: '2'},
    });
  } finally {
    fs.rmSync(candidateRoot, {force: true, recursive: true});
  }
});
