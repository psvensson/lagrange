// Scratch candidate checkout fixture for push-gate predecessor tests.
// Builds one baseline committed fixture repository per process and clones it
// into an isolated temporary directory per test.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {spawnGit} from '../../scripts/checks/git-invocation.js';
import {
  EXECUTION_SECTIONS_ENV, SECTION_KIND, appendExecutionSection, describeCheckout,
} from '../../scripts/test-execution-report.js';

const UTF8 = 'utf8';
const PASSING_TEST = 'test/fx/passes.test.js';
const FAILING_TEST = 'test/fx/fails.test.js';
const GIT_IDENTITY = Object.freeze(['-c', 'user.email=gate@example.invalid',
  '-c', 'user.name=gate']);

const testOf = (assertion, imports = '') => 'import assert from \'node:assert/strict\';\n' +
  `import {test} from 'node:test';\n${imports}test('witness', () => ${assertion});\n`;

const FIXTURE_FILES = Object.freeze({
  'package.json': '{"type":"module"}\n',
  '.gitignore': 'test-output/\n',
  [PASSING_TEST]: testOf('assert.equal(1, 1)'),
  [FAILING_TEST]: testOf('assert.equal(1, 2)'),
});

let baselineTemplate = null;

function writeFiles(root, files) {
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(root, file);
    if (text === null) {
      fs.rmSync(target);
      continue;
    }
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(target, text);
  }
}

function commitAll(root, message) {
  for (const args of [['add', '-A'], [...GIT_IDENTITY, 'commit', '-qm', message]]) {
    const result = spawnGit(args, {cwd: root, encoding: UTF8});
    assert.equal(result.status, 0, result.stderr);
  }
  return spawnGit(['rev-parse', 'HEAD'], {cwd: root, encoding: UTF8}).stdout.trim();
}

function initFixtureRepo(root) {
  for (const args of [
    ['init', '-q'],
    ['config', 'maintenance.auto', 'false'],
    ['config', 'gc.auto', '0'],
  ]) {
    const result = spawnGit(args, {cwd: root, encoding: UTF8});
    assert.equal(result.status, 0, result.stderr);
  }
}

function baselineCandidateTemplate() {
  if (baselineTemplate !== null) return baselineTemplate;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-predecessor-tpl-'));
  process.on('exit', () => fs.rmSync(root, {recursive: true, force: true}));
  initFixtureRepo(root);
  writeFiles(root, FIXTURE_FILES);
  const sha = commitAll(root, 'base');
  baselineTemplate = {root, sha};
  return baselineTemplate;
}

// A real candidate checkout: `base` committed first, then `files` over it.
function candidateCheckout(t, files = {}, base = null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-predecessor-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  if (base === null) {
    const template = baselineCandidateTemplate();
    fs.cpSync(template.root, root, {recursive: true});
    writeFiles(root, files);
    return {root, sha: template.sha, baseSha: template.sha};
  }
  initFixtureRepo(root);
  writeFiles(root, {...FIXTURE_FILES, ...base});
  const baseSha = commitAll(root, 'base');
  writeFiles(root, files);
  return {root, sha: commitAll(root, 'candidate'), baseSha};
}

function emitPassingSections(files, options = {}, checkoutRoot = process.cwd()) {
  const sectionsFile = options?.env?.[EXECUTION_SECTIONS_ENV];
  if (!sectionsFile) return 0;
  const checkout = describeCheckout(checkoutRoot);
  appendExecutionSection(sectionsFile, {
    kind: SECTION_KIND.START, runId: 'fixture-run-1', checkout, argv: files, planned: files,
  });
  appendExecutionSection(sectionsFile, {
    kind: SECTION_KIND.END, runId: 'fixture-run-1', exitStatus: 0,
    results: files.map((file) => ({
      file, ok: true, assertions: 2,
      attempts: [{attempt: 1, ok: true, assertions: 2, reasons: []}],
    })),
  });
  return 0;
}

function corpusCandidateCheckout(t) {
  const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), UTF8));
  const fx = candidateCheckout(t, {
    '.gitignore': 'test-output/\ntest\n',
    'package.json': JSON.stringify({type: 'module', scripts: {'test:all': pkg.scripts['test:all']}}) + '\n',
  });
  fs.rmSync(path.join(fx.root, 'test'), {recursive: true, force: true});
  const sha = commitAll(fx.root, 'configure isolated corpus fixture');
  fs.symlinkSync(path.resolve('test'), path.join(fx.root, 'test'));
  return {...fx, sha};
}

export {
  FAILING_TEST,
  FIXTURE_FILES,
  PASSING_TEST,
  candidateCheckout,
  commitAll,
  corpusCandidateCheckout,
  emitPassingSections,
  testOf,
  writeFiles,
};
