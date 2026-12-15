// Scratch candidate checkout fixture for push-gate predecessor tests.
// Builds one baseline committed fixture repository per process and clones it
// into an isolated temporary directory per test.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {spawnGit} from '../../scripts/checks/git-invocation.js';
import {
  EXECUTION_SECTIONS_ENV, SECTION_KIND, appendExecutionSection,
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

function headTree(root, sha) {
  const result = spawnGit(['rev-parse', `${sha}^{tree}`], {cwd: root, encoding: UTF8});
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function baselineCandidateTemplate() {
  if (baselineTemplate !== null) return baselineTemplate;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-predecessor-tpl-'));
  process.on('exit', () => fs.rmSync(root, {recursive: true, force: true}));
  initFixtureRepo(root);
  writeFiles(root, FIXTURE_FILES);
  const sha = commitAll(root, 'base');
  baselineTemplate = {root, sha, tree: headTree(root, sha)};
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
    return {root, sha: template.sha, tree: template.tree, baseSha: template.sha};
  }
  initFixtureRepo(root);
  writeFiles(root, {...FIXTURE_FILES, ...base});
  const baseSha = commitAll(root, 'base');
  writeFiles(root, files);
  const sha = commitAll(root, 'candidate');
  return {root, sha, tree: headTree(root, sha), baseSha};
}

function passingConeSectionsRunner({sha, tree}, onRun = null) {
  let runCount = 0;
  return (files, {env} = {}) => {
    const hookResult = onRun ? onRun(files, {env}) : 0;
    const status = typeof hookResult === 'number' ? hookResult : 0;
    const sectionsFile = env?.[EXECUTION_SECTIONS_ENV];
    if (sectionsFile && status === 0) {
      runCount += 1;
      const runId = `cone-fixture-${runCount}`;
      const results = files.map((file) => ({
        file, ok: true, assertions: 2,
        attempts: [{attempt: 1, ok: true, assertions: 2, reasons: []}],
      }));
      appendExecutionSection(sectionsFile, {
        kind: SECTION_KIND.START, runId, planned: files, argv: files,
        checkout: {head: sha, tree, clean: true},
      });
      for (const result of results) {
        appendExecutionSection(sectionsFile, {kind: SECTION_KIND.FILE, runId, result});
      }
      appendExecutionSection(sectionsFile, {
        kind: SECTION_KIND.END, runId, exitStatus: 0, results,
      });
    }
    return status;
  };
}

export {
  FAILING_TEST,
  FIXTURE_FILES,
  PASSING_TEST,
  candidateCheckout,
  commitAll,
  passingConeSectionsRunner,
  testOf,
  writeFiles,
};
