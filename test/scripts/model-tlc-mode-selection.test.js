import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';

import tap from 'tap';

import {CONFIGS} from '../../scripts/model-tlc-configs.js';
import {
  computeTlcInputDigest,
  selectTlcConfigs,
  tlcWorkerCount,
} from '../../scripts/model-tlc.js';
import {spawnGit} from '../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';
import {
  THERMAL_SKIP_ENV,
  THERMAL_STATE,
} from '../../scripts/checks/wait-for-thermal-headroom.js';

const ABSOLUTE_RUNNER_PATH = path.resolve('scripts', 'model-tlc.js');
const ACTIVE_GATE_MODELS_SOURCE = path.resolve('models', 'active-gate');
const ROUTE_MODE = 'route';
const STALL_MODE = 'stall';
const FAKE_CALL_LOG_ENV = 'FAKE_TLC_CALL_LOG';
const FAKE_JAVA_VERSION_ENV = 'FAKE_TLC_JAVA_VERSION';
const TLC_NO_REUSE_ENV = 'LAGRANGE_TLC_NO_REUSE';
const DEFAULT_JAVA_VERSION = 'openjdk version "21.0.2"';
const ALTERNATE_JAVA_VERSION = 'openjdk version "21.0.3"';
const RECEIPT_JAVA_SOURCE =
  '#!/usr/bin/env node\n' +
  'const fs = require(\'node:fs\');\n' +
  'const args = process.argv.slice(2);\n' +
  'if (args.length === 1 && args[0] === \'-version\') {\n' +
  `  process.stderr.write((process.env.${FAKE_JAVA_VERSION_ENV} || ` +
    `${JSON.stringify(DEFAULT_JAVA_VERSION)}) + '\\n');\n` +
  '  process.exit(0);\n' +
  '}\n' +
  `fs.appendFileSync(process.env.${FAKE_CALL_LOG_ENV}, JSON.stringify(args) + '\\n');\n` +
  'const outcomes = JSON.parse(process.env.MODEL_TLC_EXPECTED_OUTCOMES);\n' +
  'const config = args[args.indexOf(\'-config\') + 1];\n' +
  'const outcome = outcomes[config] || {exitCode: 0, output: \'No error has been found\'};\n' +
  'process.stdout.write(outcome.output + \'\\n\');\n' +
  'process.exit(outcome.exitCode);\n';

const RUNNER_PATH = 'scripts/model-tlc.js';
const MODE_ARGUMENT = '--mode';
const TLC_CONFIG_ARGUMENT = '-config';
const WILDCARD_MODE = '*';
const DUPLICATE_MODE_PATTERN = /--mode may be provided exactly once/u;
const MISSING_MODE_PATTERN = /--mode requires one registered mode value/u;
const UNKNOWN_MODE_PATTERN = /unknown registered mode/u;
const NO_ERROR_OUTPUT = 'No error has been found';
const UTF8_ENCODING = 'utf8';
const FAKE_JAVA_NAME = 'java';
const FAKE_JAR_NAME = 'tla2tools.jar';
const INVOCATION_LOG_NAME = 'java-invocations.ndjson';
const INVOCATION_LOG_ENV = 'MODEL_TLC_INVOCATION_LOG';
const EXPECTED_OUTCOMES_ENV = 'MODEL_TLC_EXPECTED_OUTCOMES';
const EXECUTABLE_MODE = 0o755;
const FIXTURE_JAR_BYTES = 'fixture';
const LINE_SEPARATOR = '\n';
const JAVA_SOURCE =
  '#!/usr/bin/env node\n' +
  'const fs = require(\'node:fs\');\n' +
  'const args = process.argv.slice(2);\n' +
  `fs.appendFileSync(process.env.${INVOCATION_LOG_ENV}, ` +
    'JSON.stringify(args) + \'\\n\');\n' +
  `const outcomes = JSON.parse(process.env.${EXPECTED_OUTCOMES_ENV});\n` +
  `const config = args[args.indexOf('${TLC_CONFIG_ARGUMENT}') + 1];\n` +
  'const failure = outcomes[config];\n' +
  `process.stdout.write((failure || '${NO_ERROR_OUTPUT}') + '\\n');\n`;
const TEST_NAME = Object.freeze({
  exact: 'exact mode selection returns only the registered configuration',
  all: 'no mode selector preserves the complete registered corpus',
  workers: 'tlcWorkerCount caps measured hosts to 1 JVM and keeps 4 when unmeasured or skipped',
  cli: 'CLI runs only the exact selected configuration',
  cliAll: 'CLI without a selector runs every registered configuration',
  invalid: 'CLI rejects malformed and non-exact mode selectors before TLC',
});
const ASSERTION = Object.freeze({
  oneInvocation: 'exact selection launches TLC once',
  selectedConfig: 'the TLC invocation names only the selected config',
  allInvocations: 'the no-selector route launches every TLC configuration',
  allConfigs: 'the no-selector route preserves registered configuration order',
  noTlc: 'invalid selectors are rejected before Java starts',
});

function createCliFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'model-tlc-mode-'));
  const bin = path.join(root, 'bin');
  const java = path.join(bin, FAKE_JAVA_NAME);
  const jar = path.join(root, FAKE_JAR_NAME);
  const log = path.join(root, INVOCATION_LOG_NAME);
  fs.mkdirSync(bin, {recursive: true});
  fs.writeFileSync(java, JAVA_SOURCE);
  fs.chmodSync(java, EXECUTABLE_MODE);
  fs.writeFileSync(jar, FIXTURE_JAR_BYTES);
  t.teardown(() => fs.rmSync(root, {recursive: true, force: true}));
  return {bin, jar, log};
}

function runCli(fixture, argv) {
  const outcomes = Object.fromEntries(CONFIGS.map((config) => [
    config.cfg,
    config.expectedFailurePattern || '',
  ]));
  return spawnSync(process.execPath, [RUNNER_PATH, ...argv], {
    cwd: process.cwd(),
    encoding: UTF8_ENCODING,
    env: {
      ...process.env,
      TLA_TOOLS_JAR: fixture.jar,
      [INVOCATION_LOG_ENV]: fixture.log,
      [EXPECTED_OUTCOMES_ENV]: JSON.stringify(outcomes),
      [THERMAL_SKIP_ENV]: '1',
      PATH: `${fixture.bin}${path.delimiter}${process.env.PATH}`,
    },
  });
}

function readInvocations(fixture) {
  if (!fs.existsSync(fixture.log)) return [];
  return fs.readFileSync(fixture.log, UTF8_ENCODING).trim().split(LINE_SEPARATOR)
    .filter(Boolean).map((line) => JSON.parse(line));
}

tap.test(TEST_NAME.exact, (t) => {
  const expected = CONFIGS.find((config) => config.expectConverged);
  t.same(selectTlcConfigs([MODE_ARGUMENT, expected.mode]), [expected]);
  t.end();
});

tap.test(TEST_NAME.all, (t) => {
  t.equal(selectTlcConfigs([]), CONFIGS);
  t.same(selectTlcConfigs([]).map((config) => config.mode),
    CONFIGS.map((config) => config.mode));
  t.end();
});

tap.test(TEST_NAME.workers, (t) => {
  const measured = {state: THERMAL_STATE.OK, cpuCelsius: 55};
  const unmeasurable = {state: THERMAL_STATE.UNMEASURABLE};
  t.equal(tlcWorkerCount(4, {env: {}, reading: measured, availableParallelism: 8}), 1);
  t.equal(tlcWorkerCount(4, {env: {}, reading: unmeasurable, availableParallelism: 8}), 4);
  t.equal(tlcWorkerCount(4, {env: {[THERMAL_SKIP_ENV]: '1'}, availableParallelism: 8}), 4);
  t.end();
});

tap.test(TEST_NAME.cli, (t) => {
  const fixture = createCliFixture(t);
  const selected = CONFIGS.find((config) => config.expectConverged);
  const result = runCli(fixture, [MODE_ARGUMENT, selected.mode]);
  const invocations = readInvocations(fixture);

  t.equal(result.status, 0, result.stderr || result.stdout);
  t.equal(invocations.length, 1, ASSERTION.oneInvocation);
  t.ok(invocations[0].includes(selected.cfg), ASSERTION.selectedConfig);
  t.end();
});

tap.test(TEST_NAME.cliAll, (t) => {
  const fixture = createCliFixture(t);
  const result = runCli(fixture, []);
  const invocations = readInvocations(fixture);
  const invokedConfigs = invocations.map((argv) =>
    argv[argv.indexOf(TLC_CONFIG_ARGUMENT) + 1]);

  t.equal(result.status, 0, result.stderr || result.stdout);
  t.equal(invocations.length, CONFIGS.length, ASSERTION.allInvocations);
  t.same(invokedConfigs, CONFIGS.map((config) => config.cfg),
    ASSERTION.allConfigs);
  t.end();
});

tap.test(TEST_NAME.invalid, (t) => {
  const fixture = createCliFixture(t);
  const selected = CONFIGS.find((config) => config.expectConverged);
  const cases = [
    {argv: [MODE_ARGUMENT], pattern: MISSING_MODE_PATTERN},
    {
      argv: [MODE_ARGUMENT, selected.mode, MODE_ARGUMENT, selected.mode],
      pattern: DUPLICATE_MODE_PATTERN,
    },
    {argv: [MODE_ARGUMENT, 'not-registered'], pattern: UNKNOWN_MODE_PATTERN},
    {argv: [MODE_ARGUMENT, WILDCARD_MODE], pattern: UNKNOWN_MODE_PATTERN},
  ];
  for (const item of cases) {
    const result = runCli(fixture, item.argv);
    t.equal(result.status, 1);
    t.match(result.stderr, item.pattern);
  }
  t.same(readInvocations(fixture), [], ASSERTION.noTlc);
  t.end();
});

function runFixtureGit(cwd, args) {
  const result = spawnGit(args, {
    cwd,
    encoding: UTF8_ENCODING,
    env: gitProcessEnvironment(),
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

function createReceiptFixture(t) {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'model-tlc-receipt-'));
  const bin = path.join(repoRoot, '.fake-bin');
  const java = path.join(bin, FAKE_JAVA_NAME);
  const jar = path.join(repoRoot, 'tools', FAKE_JAR_NAME);
  const callLog = path.join(repoRoot, '.tlc-calls.ndjson');
  const modelsTarget = path.join(repoRoot, 'models', 'active-gate');
  fs.mkdirSync(bin, {recursive: true});
  fs.mkdirSync(path.dirname(jar), {recursive: true});
  fs.mkdirSync(modelsTarget, {recursive: true});
  fs.cpSync(ACTIVE_GATE_MODELS_SOURCE, modelsTarget, {recursive: true});
  fs.writeFileSync(java, RECEIPT_JAVA_SOURCE);
  fs.chmodSync(java, EXECUTABLE_MODE);
  fs.writeFileSync(jar, FIXTURE_JAR_BYTES);
  fs.writeFileSync(path.join(repoRoot, '.gitignore'),
    '.fake-bin/\n.tlc-calls.ndjson\ntools/\ntest-output/\n');
  runFixtureGit(repoRoot, ['init', '--quiet']);
  runFixtureGit(repoRoot, ['config', 'user.name', 'tlc-fixture']);
  runFixtureGit(repoRoot, ['config', 'user.email', 'tlc-fixture@example.invalid']);
  runFixtureGit(repoRoot, ['add', '.gitignore', 'models']);
  runFixtureGit(repoRoot, ['commit', '--quiet', '-m', 'seed active-gate models']);
  t.teardown(() => fs.rmSync(repoRoot, {recursive: true, force: true}));
  return {repoRoot, bin, jar, callLog};
}

function defaultReceiptOutcomes(cwd) {
  const routeCfg = path.resolve(cwd, 'models', 'active-gate', 'ActiveGate_route.cfg');
  const stallCfg = path.resolve(cwd, 'models', 'active-gate', 'ActiveGate_stall.cfg');
  const stallConfig = CONFIGS.find((config) => config.mode === STALL_MODE);
  return {
    [routeCfg]: {exitCode: 0, output: NO_ERROR_OUTPUT},
    [stallCfg]: {exitCode: 13, output: stallConfig.expectedFailurePattern},
  };
}

function runReceiptCli(fixture, argv, {cwd = fixture.repoRoot, outcomes, extraEnv = {}} = {}) {
  const env = {
    ...gitProcessEnvironment(),
    TLA_TOOLS_JAR: fixture.jar,
    [FAKE_CALL_LOG_ENV]: fixture.callLog,
    [FAKE_JAVA_VERSION_ENV]: DEFAULT_JAVA_VERSION,
    [EXPECTED_OUTCOMES_ENV]: JSON.stringify(outcomes || defaultReceiptOutcomes(cwd)),
    [THERMAL_SKIP_ENV]: '1',
    PATH: `${fixture.bin}${path.delimiter}${process.env.PATH}`,
    ...extraEnv,
  };
  delete env[INVOCATION_LOG_ENV];
  return spawnSync(process.execPath, [ABSOLUTE_RUNNER_PATH, ...argv], {
    cwd,
    encoding: UTF8_ENCODING,
    env,
  });
}

function readReceiptCalls(fixture) {
  if (!fs.existsSync(fixture.callLog)) return [];
  return fs.readFileSync(fixture.callLog, UTF8_ENCODING).trim().split(LINE_SEPARATOR)
    .filter(Boolean).map((line) => JSON.parse(line));
}

function receiptFileForMode(repoRoot, mode) {
  const config = CONFIGS.find((item) => item.mode === mode);
  return path.join(repoRoot, '.git', 'lagrange-tlc-receipts', `${config.id}.json`);
}

function reportFileForMode(cwd, mode) {
  const config = CONFIGS.find((item) => item.mode === mode);
  return path.join(cwd, 'test-output', 'reports', config.report);
}

tap.test('exact-input TLC second run and sibling worktree reuse verified receipts with zero Java TLC calls', (t) => {
  const fixture = createReceiptFixture(t);
  const firstRoute = runReceiptCli(fixture, [MODE_ARGUMENT, ROUTE_MODE]);
  const firstStall = runReceiptCli(fixture, [MODE_ARGUMENT, STALL_MODE]);
  t.equal(firstRoute.status, 0, firstRoute.stderr || firstRoute.stdout);
  t.equal(firstStall.status, 0, firstStall.stderr || firstStall.stdout);
  t.equal(readReceiptCalls(fixture).length, 2, 'cold runs execute Java TLC once per config');

  const routeReportBytes = fs.readFileSync(
    reportFileForMode(fixture.repoRoot, ROUTE_MODE), UTF8_ENCODING,
  );
  const stallReportBytes = fs.readFileSync(
    reportFileForMode(fixture.repoRoot, STALL_MODE), UTF8_ENCODING,
  );
  t.equal(fs.existsSync(receiptFileForMode(fixture.repoRoot, ROUTE_MODE)), true);
  t.equal(fs.existsSync(receiptFileForMode(fixture.repoRoot, STALL_MODE)), true);

  fs.rmSync(path.join(fixture.repoRoot, 'test-output'), {recursive: true, force: true});
  const secondRoute = runReceiptCli(fixture, [MODE_ARGUMENT, ROUTE_MODE]);
  const secondStall = runReceiptCli(fixture, [MODE_ARGUMENT, STALL_MODE]);
  t.equal(secondRoute.status, 0, secondRoute.stderr || secondRoute.stdout);
  t.equal(secondStall.status, 0, secondStall.stderr || secondStall.stdout);
  t.equal(readReceiptCalls(fixture).length, 2, 'warm runs perform 0 Java TLC invocations');
  t.match(secondRoute.stdout, /\(reused verified receipt\)/u);
  t.match(secondStall.stdout, /\(reused verified receipt\)/u);
  t.equal(
    fs.readFileSync(reportFileForMode(fixture.repoRoot, ROUTE_MODE), UTF8_ENCODING),
    routeReportBytes,
    'reused route report is byte-identical',
  );
  t.equal(
    fs.readFileSync(reportFileForMode(fixture.repoRoot, STALL_MODE), UTF8_ENCODING),
    stallReportBytes,
    'reused stall report is byte-identical',
  );

  // Sibling git worktree shares <git-common-dir> receipts cleanly.
  const siblingParent = fs.mkdtempSync(path.join(os.tmpdir(), 'model-tlc-sibling-'));
  const siblingRoot = path.join(siblingParent, 'worktree');
  t.teardown(() => fs.rmSync(siblingParent, {recursive: true, force: true}));
  runFixtureGit(fixture.repoRoot, ['worktree', 'add', '--quiet', '--detach', siblingRoot, 'HEAD']);
  const siblingRoute = runReceiptCli(fixture, [MODE_ARGUMENT, ROUTE_MODE], {cwd: siblingRoot});
  t.equal(siblingRoute.status, 0, siblingRoute.stderr || siblingRoute.stdout);
  t.equal(readReceiptCalls(fixture).length, 2, 'sibling worktree performs 0 Java TLC calls');
  t.equal(
    fs.readFileSync(reportFileForMode(siblingRoot, ROUTE_MODE), UTF8_ENCODING),
    routeReportBytes,
    'sibling worktree emits byte-identical route report',
  );

  // Escape hatch LAGRANGE_TLC_NO_REUSE=1 forces live execution.
  const forced = runReceiptCli(fixture, [MODE_ARGUMENT, ROUTE_MODE], {
    extraEnv: {[TLC_NO_REUSE_ENV]: '1'},
  });
  t.equal(forced.status, 0, forced.stderr || forced.stdout);
  t.equal(readReceiptCalls(fixture).length, 3, 'LAGRANGE_TLC_NO_REUSE=1 executes Java live');
  t.end();
});

tap.test('1-byte edit to .tla, sibling .tla, .cfg, jar, java version, or contract invalidates TLC receipt', (t) => {
  const fixture = createReceiptFixture(t);
  t.equal(runReceiptCli(fixture, [MODE_ARGUMENT, ROUTE_MODE]).status, 0);
  t.equal(readReceiptCalls(fixture).length, 1);

  const mainTla = path.join(fixture.repoRoot, 'models', 'active-gate', 'ActiveGate.tla');
  const siblingTla = path.join(fixture.repoRoot, 'models', 'active-gate', 'SiblingHelper.tla');
  const routeCfg = path.join(fixture.repoRoot, 'models', 'active-gate', 'ActiveGate_route.cfg');

  fs.appendFileSync(mainTla, ' ');
  t.equal(runReceiptCli(fixture, [MODE_ARGUMENT, ROUTE_MODE]).status, 0);
  t.equal(readReceiptCalls(fixture).length, 2, '1-byte edit to .tla invalidates receipt');

  fs.writeFileSync(siblingTla, '---- MODULE SiblingHelper ----\n====\n');
  t.equal(runReceiptCli(fixture, [MODE_ARGUMENT, ROUTE_MODE]).status, 0);
  t.equal(readReceiptCalls(fixture).length, 3, 'new sibling .tla invalidates receipt');

  fs.appendFileSync(siblingTla, ' ');
  t.equal(runReceiptCli(fixture, [MODE_ARGUMENT, ROUTE_MODE]).status, 0);
  t.equal(readReceiptCalls(fixture).length, 4, '1-byte edit to sibling .tla invalidates receipt');

  fs.appendFileSync(routeCfg, ' ');
  t.equal(runReceiptCli(fixture, [MODE_ARGUMENT, ROUTE_MODE]).status, 0);
  t.equal(readReceiptCalls(fixture).length, 5, '1-byte edit to .cfg invalidates receipt');

  fs.appendFileSync(fixture.jar, 'x');
  t.equal(runReceiptCli(fixture, [MODE_ARGUMENT, ROUTE_MODE]).status, 0);
  t.equal(readReceiptCalls(fixture).length, 6, '1-byte edit to tla2tools.jar invalidates receipt');

  const changedJvm = runReceiptCli(fixture, [MODE_ARGUMENT, ROUTE_MODE], {
    extraEnv: {[FAKE_JAVA_VERSION_ENV]: ALTERNATE_JAVA_VERSION},
  });
  t.equal(changedJvm.status, 0, changedJvm.stderr || changedJvm.stdout);
  t.equal(readReceiptCalls(fixture).length, 7, 'java -version change invalidates receipt');

  // Direct unit witness: mutating config.expectConverged changes inputDigest.
  const routeConfig = {
    ...CONFIGS.find((item) => item.mode === ROUTE_MODE),
    module: mainTla,
    cfg: routeCfg,
  };
  const baseDigest = computeTlcInputDigest(routeConfig, {
    root: fixture.repoRoot,
    jarPath: fixture.jar,
    javaVersion: DEFAULT_JAVA_VERSION,
  });
  const flippedDigest = computeTlcInputDigest(
    {...routeConfig, expectConverged: !routeConfig.expectConverged},
    {root: fixture.repoRoot, jarPath: fixture.jar, javaVersion: DEFAULT_JAVA_VERSION},
  );
  t.not(flippedDigest, baseDigest, 'expectConverged mutation changes TLC inputDigest');
  t.throws(
    () => computeTlcInputDigest(routeConfig, {
      root: fixture.repoRoot, jarPath: fixture.jar, javaVersion: '',
    }),
    /javaVersion is required/u,
    'missing javaVersion refuses digest computation fail-closed',
  );
  t.end();
});

tap.test('tampered TLC receipt is refused fail-closed and executes Java live', (t) => {
  const fixture = createReceiptFixture(t);
  t.equal(runReceiptCli(fixture, [MODE_ARGUMENT, ROUTE_MODE]).status, 0);
  t.equal(readReceiptCalls(fixture).length, 1);

  const receiptPath = receiptFileForMode(fixture.repoRoot, ROUTE_MODE);
  const validReceipt = JSON.parse(fs.readFileSync(receiptPath, UTF8_ENCODING));
  const forgedReport = {...validReceipt.report, converged: false};
  const forgedDigest = createHash('sha256').update(JSON.stringify(forgedReport)).digest('hex');
  const forgedOwnerReport = {...validReceipt.report, owner: 'forged_owner'};
  const forgedOwnerDigest = createHash('sha256')
    .update(JSON.stringify(forgedOwnerReport))
    .digest('hex');

  const tamperedCases = [
    ['altered report.converged', JSON.stringify({...validReceipt, report: forgedReport})],
    ['altered reportDigest', JSON.stringify({...validReceipt, reportDigest: '0'.repeat(64)})],
    [
      're-hashed report contradicting config.expectConverged',
      JSON.stringify({
        ...validReceipt,
        verdict: {...validReceipt.verdict, converged: false},
        report: forgedReport,
        reportDigest: forgedDigest,
      }),
    ],
    [
      're-hashed report tampering report.owner',
      JSON.stringify({
        ...validReceipt,
        report: forgedOwnerReport,
        reportDigest: forgedOwnerDigest,
      }),
    ],
    ['malformed JSON', '{broken'],
  ];

  let expectedCalls = 1;
  for (const [label, payload] of tamperedCases) {
    fs.writeFileSync(receiptPath, payload);
    const result = runReceiptCli(fixture, [MODE_ARGUMENT, ROUTE_MODE]);
    expectedCalls += 1;
    t.equal(result.status, 0, `${label}: ${result.stderr || result.stdout}`);
    t.equal(readReceiptCalls(fixture).length, expectedCalls, `${label}: executes Java live`);
    const written = JSON.parse(
      fs.readFileSync(reportFileForMode(fixture.repoRoot, ROUTE_MODE), UTF8_ENCODING),
    );
    t.equal(written.converged, true, `${label}: live run writes truthful report`);
    t.equal(written.owner, validReceipt.report.owner, `${label}: live run writes truthful owner`);
  }
  t.end();
});

tap.test('failing TLC run is never persisted as a reusable receipt', (t) => {
  const fixture = createReceiptFixture(t);
  const routeCfg = path.resolve(fixture.repoRoot, 'models', 'active-gate', 'ActiveGate_route.cfg');
  const failingOutcomes = {
    [routeCfg]: {
      exitCode: 13,
      output: 'Error: Temporal property EventuallyConverged was violated.',
    },
  };
  const receiptPath = receiptFileForMode(fixture.repoRoot, ROUTE_MODE);

  const firstFail = runReceiptCli(fixture, [MODE_ARGUMENT, ROUTE_MODE], {
    outcomes: failingOutcomes,
  });
  t.equal(firstFail.status, 1, 'failing expectation exits 1');
  t.equal(readReceiptCalls(fixture).length, 1);
  t.equal(fs.existsSync(receiptPath), false, 'failing run does not write a reusable receipt');

  const secondFail = runReceiptCli(fixture, [MODE_ARGUMENT, ROUTE_MODE], {
    outcomes: failingOutcomes,
  });
  t.equal(secondFail.status, 1, 'second failing run still exits 1');
  t.equal(readReceiptCalls(fixture).length, 2, 'failing run executes Java live every time');
  t.equal(fs.existsSync(receiptPath), false, 'still no cached receipt after failing run');
  t.end();
});
