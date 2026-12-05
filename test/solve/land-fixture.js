// The scratch repository the Solver command tests run `land` against: one
// sealed demo quest in one demo epic, a seed commit, a package assignment.
// Shared by the command tests and the land lifecycle tests.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ENTRY_TYPE, PROBE, QUEST_SCHEMA, VERDICT,
} from '../../scripts/solve/schema.js';
import {SolveError, note} from '../../scripts/solve/commands.js';
import {execGit} from '../../scripts/checks/git-invocation.js';
import {installMetadataFixture} from './land-metadata-fixture.js';

const QUEST_ID = 'demo';
const EPIC_ID = 'demo-epic';
const ORACLE = `solve/quests/${QUEST_ID}/evidence/oracle.json`;
const STATEMENT = 'The demo metric reaches zero.';
const VERIFIER = 'subagent:v1';
const SRC_FILE = 'src/thing.js';
// Needs an independent approval like source does, and is inert for the
// metadata refresh, so a landing needs no regenerated graph.
const GATED_FILE = 'docs/thing.txt';
const DOC_FILE = 'docs/thing.md';
const TEXT = 'note';
const GIT_USER = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];

function git(root, args) {
  return execGit([...GIT_USER, ...args], {cwd: root, encoding: 'utf8'});
}

function write(root, relative, content) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, content);
}

function repo(t, {metric = 1, legacy = false, assigned = true} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'solve-v2-cmd-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  git(root, ['init', '-q']);
  // The code under test commits through this repository, and a machine
  // without a global git identity (any CI runner) would otherwise refuse.
  git(root, ['config', 'user.name', 'lagrange-test']);
  git(root, ['config', 'user.email', 'lagrange-test@example.com']);
  write(root, 'solve/epics/demo-epic.md', ['---', `id: ${EPIC_ID}`, 'status: open',
    'proof: deterministic', legacy ? 'legacy: true' : 'doneWhen:',
    ...(legacy ? [] : ['  probe: oracle', '  args:', `    file: ${ORACLE}`]),
    'quests:', `  - ${QUEST_ID}`, 'authorizes:', '  - src/**', '  - docs/**', '  - test/**', '  - test-output/**', '---', '',
    '# Demo', ''].join('\n'));
  write(root, `solve/quests/${QUEST_ID}/quest.json`, JSON.stringify({
    schema: QUEST_SCHEMA, id: QUEST_ID, statement: STATEMENT, epic: EPIC_ID,
    doneWhen: {probe: PROBE.ORACLE, args: {file: ORACLE}},
  }));
  write(root, ORACLE, JSON.stringify({metric, target: 0}));
  write(root, '.gitkeep', '');
  installMetadataFixture(root);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'seed']);
  if (assigned) {
    assign(root, ['src/', 'docs/', 'other/', 'scripts/', 'test/',
      'test-output/', '.githooks/', 'package.json', 'solve/epics/demo-epic.md']);
  }
  return root;
}

function assign(root, paths, authority = 'test task authorization') {
  return note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING,
    text: 'Assign the bounded test package.', assignment: {paths, authority}});
}

function approve(root) {
  return note(root, {id: QUEST_ID, type: ENTRY_TYPE.VERIFICATION, text: TEXT,
    verifier: VERIFIER, verdict: VERDICT.APPROVE});
}

function refuses(fn, pattern) {
  assert.throws(fn, (error) => error instanceof SolveError && pattern.test(error.message),
    `expected refusal matching ${pattern}`);
}

function goGreen(root) {
  write(root, ORACLE, JSON.stringify({metric: 0, target: 0}));
}

export {
  DOC_FILE, EPIC_ID, GATED_FILE, ORACLE, QUEST_ID, SRC_FILE, STATEMENT, TEXT, VERIFIER,
  approve, assign, git, goGreen, refuses, repo, write,
};
