// Every exact checkout the push-gate materializer proves a command in is
// brought to the generated state a CI or lab-placed proof checkout has before
// the command starts (clean-worktree-generated-import-graph). The post-merge
// corpus for b3b366573 ran push-gate-change-proof.test.js in a materialized
// checkout that never generated the sealed import graph, and it was red there
// only. Proved against a disposable repository whose producer is a stand-in
// at the real producer's path, through the real materializer.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {execGit} from '../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';
import {IMPORT_GRAPH_PATH, IMPORT_GRAPH_SEAL_PATH}
  from '../../scripts/checks/impact-proof-cone-constants.js';
import {PROOF_CHECKOUT_GENERATORS} from '../../scripts/checks/proof-checkout-preparation.js';
import {EXECUTION_SECTIONS_ENV, readGateSections} from '../../scripts/test-execution-report.js';

const MATERIALIZER = path.resolve('scripts/checks/push-gate-corpus-worktree.js');
const PRODUCER = 'scripts/generate-global-owner-debt-inventory.js';
const SEAL_COMMITTED = '{"sealed": "committed"}\n';

function git(cwd, ...args) {
  return execGit(args, {cwd, encoding: 'utf8', env: gitProcessEnvironment()}).trim();
}

// A repository whose producer writes the graph, and - when asked to - also
// rewrites the tracked seal or fails.
function fixture(t, producerBody) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-checkout-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const write = (relative, text) => {
    fs.mkdirSync(path.dirname(path.join(root, relative)), {recursive: true});
    fs.writeFileSync(path.join(root, relative), text);
  };
  write('.gitignore', 'test-output\n');
  write(IMPORT_GRAPH_SEAL_PATH, SEAL_COMMITTED);
  if (producerBody !== null) write(PRODUCER, producerBody);
  git(root, 'init', '--quiet');
  git(root, 'config', 'user.name', 'Preparation Fixture');
  git(root, 'config', 'user.email', 'preparation@example.invalid');
  git(root, 'add', '.');
  git(root, 'commit', '--quiet', '-m', 'fixture');
  return root;
}

const WRITES_GRAPH =
  'import fs from \'node:fs\';\n' +
  `if (!process.argv.includes(${JSON.stringify(PROOF_CHECKOUT_GENERATORS[0].args[0])})) ` +
  'process.exit(9);\n' +
  `fs.mkdirSync(${JSON.stringify(path.dirname(IMPORT_GRAPH_PATH))}, {recursive: true});\n` +
  `fs.writeFileSync(${JSON.stringify(IMPORT_GRAPH_PATH)}, '{"graph": true}\\n');\n`;

// The command the gate proves: it records what it found before it started.
function gate(root, sha = 'HEAD') {
  const seen = path.join(root, '..', `${path.basename(root)}-seen.json`);
  const probe = 'const fs = require("node:fs");' +
    `fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({` +
    `graph: fs.existsSync(${JSON.stringify(IMPORT_GRAPH_PATH)}),` +
    `seal: fs.readFileSync(${JSON.stringify(IMPORT_GRAPH_SEAL_PATH)}, "utf8")}));`;
  const env = gitProcessEnvironment();
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath,
    [MATERIALIZER, '--gate', sha, '--run', process.execPath, '-e', probe],
    {cwd: root, encoding: 'utf8', env});
  const saw = fs.existsSync(seen) ? JSON.parse(fs.readFileSync(seen, 'utf8')) : null;
  fs.rmSync(seen, {force: true});
  return {status: result.status, output: `${result.stdout}${result.stderr}`, saw};
}

test('the gated command starts in a checkout that already has the import graph', (t) => {
  const root = fixture(t, WRITES_GRAPH);
  const {status, output, saw} = gate(root);
  assert.equal(status, 0, output);
  assert.deepEqual(saw, {graph: true, seal: SEAL_COMMITTED},
    'generated for this commit before the command, its tracked bytes untouched');
  assert.match(output, /prepared import-graph/u);
});

test('a producer that fails refuses the gate before the command runs', (t) => {
  const root = fixture(t, 'process.exit(4);\n');
  const {status, output, saw} = gate(root);
  assert.notEqual(status, 0);
  assert.equal(saw, null, 'the command never ran without its generated material');
  assert.match(output, /import-graph could not be generated/u);
});

test('a producer that rewrites tracked metadata refuses the gate before the command runs',
  (t) => {
    const root = fixture(t, WRITES_GRAPH +
      `fs.writeFileSync(${JSON.stringify(IMPORT_GRAPH_SEAL_PATH)}, '{"sealed": "rewritten"}\\n');\n`);
    const {status, output, saw} = gate(root);
    assert.notEqual(status, 0, 'a commit whose generated metadata is stale is refused');
    assert.equal(saw, null, 'the command never ran on bytes that are not the commit\'s');
    assert.match(output, new RegExp('import-graph: the commit\'s generated metadata is stale; ' +
      `regenerate and commit ${IMPORT_GRAPH_SEAL_PATH}`, 'u'));
  });

test('a producer killed by a signal is named as killed', (t) => {
  const root = fixture(t, 'process.kill(process.pid, \'SIGTERM\');\n');
  const {status, output, saw} = gate(root);
  assert.notEqual(status, 0);
  assert.equal(saw, null);
  assert.match(output, /import-graph could not be generated: killed by SIGTERM/u);
});

test('a commit without the producer has nothing to generate, and says so', (t) => {
  const root = fixture(t, null);
  const {status, output, saw} = gate(root);
  assert.equal(status, 0, output);
  assert.deepEqual(saw, {graph: false, seal: SEAL_COMMITTED});
  assert.match(output, new RegExp(`import-graph not generated: this commit has no ${PRODUCER}`,
    'u'));
});

// What the gate executed is typed apart from the command it ran, through the
// sections file its caller names: a dirtied checkout is the gate's
// checkout-integrity obligation failing, never the command's, and a gate that
// never started the command says so.
test('the gate records each of its own obligations and the command\'s status', (t) => {
  const outcome = (root, script) => {
    const sections = path.join(root, '..', `${path.basename(root)}-sections.ndjson`);
    t.after(() => fs.rmSync(sections, {force: true}));
    const env = {...gitProcessEnvironment(), [EXECUTION_SECTIONS_ENV]: sections};
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath,
      [MATERIALIZER, '--gate', 'HEAD', '--run', process.execPath, '-e', script],
      {cwd: root, encoding: 'utf8', env});
    const [gateSection] = readGateSections(sections);
    return [result.status, gateSection.commandStatus,
      Object.fromEntries(gateSection.checks.map((check) => [check.obligation, check.ok]))];
  };
  const held = {'checkout-preparation': true, 'gate-command': true, 'injection-links': true};
  assert.deepEqual(outcome(fixture(t, WRITES_GRAPH), 'process.exit(3)'),
    [3, 3, {...held, 'checkout-integrity': true}], 'a red command, its checkout intact');
  assert.deepEqual(outcome(fixture(t, WRITES_GRAPH),
    'require("node:fs").writeFileSync(".gitignore", "dirtied\\n")'),
  [1, 0, {...held, 'checkout-integrity': false}], 'a green command that dirtied the checkout');
  assert.deepEqual(outcome(fixture(t, 'process.exit(4);\n'), 'process.exit(0)'),
    [1, null, {'checkout-preparation': false}], 'the command never started');
});

// Verif-3 Finding 2: on the outer gate path (where LAGRANGE_EXECUTION_REPORT
// is unset), a checkout-integrity or injection-links failure moves aside any
// retained continuation unit for that SHA (`replaced-*`) so a dirty-checkout
// or broken-link run can never be continued to green.
test('outer gate checkout-integrity and injection-links failures invalidate retained units', (t) => {
  const runOuterGate = (script, {withDataDir = false} = {}) => {
    const root = fixture(t, WRITES_GRAPH);
    if (withDataDir) fs.mkdirSync(path.join(root, 'data'), {recursive: true});
    const sha = git(root, 'rev-parse', 'HEAD');
    const retentionParent = path.join(root, '.git', 'lagrange-corpus-continuation');
    const unitDir = path.join(retentionParent, `${sha}-0123456789abcdef`);
    fs.mkdirSync(unitDir, {recursive: true});
    fs.writeFileSync(path.join(unitDir, 'state.json'), JSON.stringify({sha, retainedAt: 1}));
    const env = gitProcessEnvironment();
    delete env.NODE_TEST_CONTEXT;
    delete env[EXECUTION_SECTIONS_ENV];
    const result = spawnSync(process.execPath,
      [MATERIALIZER, '--gate', sha, '--run', process.execPath, '-e', script],
      {cwd: root, encoding: 'utf8', env});
    const entries = fs.existsSync(retentionParent) ? fs.readdirSync(retentionParent) : [];
    return {status: result.status, sha, entries};
  };

  const dirty = runOuterGate('require("node:fs").writeFileSync(".gitignore", "dirtied\\n"); process.exit(1);');
  assert.equal(dirty.status, 1);
  assert.equal(dirty.entries.some((entry) => entry.startsWith(`${dirty.sha}-`)), false,
    'dirty checkout must leave no active retained unit for that SHA');
  assert.equal(dirty.entries.some((entry) => entry.startsWith(`replaced-${dirty.sha}-`)), true,
    'invalidated unit is moved aside to replaced-*');

  const brokenLink = runOuterGate(
    'const fs = require("node:fs"); fs.unlinkSync("data"); fs.mkdirSync("data"); process.exit(1);',
    {withDataDir: true},
  );
  assert.equal(brokenLink.status, 1);
  assert.equal(brokenLink.entries.some((entry) => entry.startsWith(`${brokenLink.sha}-`)), false,
    'broken injection link must leave no active retained unit for that SHA');
  assert.equal(brokenLink.entries.some((entry) => entry.startsWith(`replaced-${brokenLink.sha}-`)),
    true, 'invalidated unit is moved aside to replaced-*');
});
