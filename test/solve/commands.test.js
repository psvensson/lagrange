// The four v2 commands over a scratch git repository: start refuses a green
// probe and records the seal-time value; note needs a seal for attempts;
// land honors the last verdict, requires verification for src/, enforces the
// altitude budget and the epic scope, then commits and records prepared.

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {
  ENTRY_TYPE, FINDING_KIND, NEXT_OWNER, PROBE, QUEST_STATUS, VERDICT,
} from '../../scripts/solve/schema.js';
import {readLog, readQuest} from '../../scripts/solve/store.js';
import {
  ALTITUDE_BUDGET, LAND_LOCK_TIMEOUT_REFUSAL,
  acquireLandingLock, board, computeCandidateDigest, land, note, probe,
  requiresInventoryRefresh, stageGeneratedArtifacts, start, verificationProblems,
} from '../../scripts/solve/commands.js';
import {
  LAND_LOCK_FILENAME, isKernelThreadPid, isLockStale, isPidAlive, tryCreateLandingLock,
} from '../../scripts/solve/landing-lock.js';
import {gitWorktreeDir} from '../../scripts/solve/guards.js';
import {
  PLACEMENT_CANDIDATE_REF_PREFIX, PLACEMENT_COMMIT_ENV, bundleFor, commitAt,
} from '../../scripts/lab/probe.js';
import {COMMANDS, main} from '../../scripts/solve.js';
import {REVIEW_APPLICABILITY} from '../../scripts/solve/board-detail.js';
import {
  DOC_FILE, EPIC_ID, ORACLE, QUEST_ID, SRC_FILE, TEXT, VERIFIER, approve, assign, git,
  goGreen, refuses, repo, write,
} from './land-fixture.js';
import {GENERATED_FIXTURE_PATHS, refreshMetadata} from './land-metadata-fixture.js';

const OUTSIDE_FILE = 'other/thing.txt';
const PATHS_FILE_FLAG = 'paths-file';

test('a receipt epic seals a red quest and keeps every required receipt in its probe', (t) => {
  const root = repo(t);
  const receipt = 'solve/quests/demo/evidence/receipt.json';
  write(root, 'solve/epics/demo-epic.md', ['---', `id: ${EPIC_ID}`, 'status: open',
    'proof: deterministic', 'doneWhen:', '  probe: test-receipt', '  args:',
    `    file: ${receipt}`, '    requiredReceipts:', '      - cause-repaired',
    '      - independent-review', 'quests:', `  - ${QUEST_ID}`,
    'authorizes:', '  - src/**', '---'].join('\n'));
  write(root, receipt, JSON.stringify({schema: 'test-receipt/1', status: 'pass',
    receipts: [{id: 'cause-repaired', passed: true}]}));
  assert.match(start(root, {id: QUEST_ID}).sealedAt, /^[0-9a-f]{40}$/u);
  const result = probe(root, {epic: EPIC_ID});
  assert.equal(result.probe.measuring, true);
  assert.equal(result.probe.done, false, 'missing review cannot become success');
  assert.deepEqual(result.probe.outstanding, ['independent-review']);
  write(root, receipt, JSON.stringify({schema: 'test-receipt/1', status: 'pass',
    receipts: [{id: 'cause-repaired', passed: true},
      {id: 'independent-review', passed: true}]}));
  assert.equal(probe(root, {epic: EPIC_ID}).probe.done, true);
});

test('start refuses a green or non-measuring probe; a red one seals', (t) => {
  refuses(() => start(repo(t, {metric: 0}), {id: QUEST_ID}), /green probe/u);
  const unmeasured = repo(t);
  fs.unlinkSync(path.join(unmeasured, ORACLE));
  refuses(() => start(unmeasured, {id: QUEST_ID}), /does not measure/u);
  const root = repo(t);
  const sealed = start(root, {id: QUEST_ID});
  assert.match(sealed.sealedAt, /^[0-9a-f]{40}$/u);
  assert.equal(readQuest(root, QUEST_ID).sealedAt, sealed.sealedAt);
  const log = readLog(root, QUEST_ID);
  assert.equal(log.find((entry) => entry.seal).seal.metric, 1);
  refuses(() => start(root, {id: QUEST_ID}), /already sealed/u);
  refuses(() => start(root, {id: 'missing'}), /no quest/u);
});

test('note: attempts need a seal; findings, verifications and blocked entries record', (t) => {
  const root = repo(t);
  refuses(() => note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT}), /not sealed/u);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING, text: TEXT, kind: FINDING_KIND.THEORY,
    status: 'active'});
  start(root, {id: QUEST_ID});
  write(root, DOC_FILE, TEXT);
  const attempt = note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  assert.deepEqual(attempt.entry.paths, [DOC_FILE]);
  assert.equal(attempt.entry.pathCount, 1);
  assert.equal(attempt.entry.truncated, undefined);
  refuses(() => note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING, text: TEXT, kind: 'vibes'}),
    /kind/u);
  refuses(() => note(root, {id: QUEST_ID, type: ENTRY_TYPE.TERMINAL, text: TEXT,
    status: QUEST_STATUS.SOLVED}), /land/u);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.TERMINAL, text: TEXT, status: QUEST_STATUS.BLOCKED,
    nextOwner: NEXT_OWNER.JUDGMENT});
  const shown = probe(root, {id: QUEST_ID});
  assert.equal(shown.status, QUEST_STATUS.BLOCKED);
  assert.equal(shown.delta, 0);
  assert.equal(shown.recent.length, 3);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.TERMINAL, text: TEXT, status: QUEST_STATUS.EXHAUSTED});
  refuses(() => note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT}), /exhausted/u);
});

test('land: red probe, standing rejection, src without verification, altitude, scope', (t) => {
  const root = repo(t);
  start(root, {id: QUEST_ID});
  refuses(() => land(root, {id: QUEST_ID}), /not green/u);
  goGreen(root);
  write(root, SRC_FILE, TEXT);
  refreshMetadata(root);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  refuses(() => land(root, {id: QUEST_ID}),
    /changes need a verification/u);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.VERIFICATION, text: TEXT, verifier: VERIFIER,
    verdict: VERDICT.REJECT});
  refuses(() => land(root, {id: QUEST_ID}), /rejection/u);
  for (let index = 0; index <= ALTITUDE_BUDGET; index += 1) {
    note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  }
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.VERIFICATION, text: TEXT, verifier: VERIFIER,
    verdict: VERDICT.APPROVE});
  refuses(() => land(root, {id: QUEST_ID}), /altitude-check/u);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING, text: TEXT,
    kind: FINDING_KIND.ALTITUDE_CHECK});
  write(root, OUTSIDE_FILE, TEXT);
  refuses(() => land(root, {id: QUEST_ID}), /outside epic/u);
  fs.unlinkSync(path.join(root, OUTSIDE_FILE));
  const landed = land(root, {id: QUEST_ID});
  assert.match(landed.commit, /^[0-9a-f]{40}$/u);
  assert.ok(landed.paths.includes(SRC_FILE));
  assert.equal(git(root, ['status', '--porcelain']).trim(), '', 'everything committed');
  assert.match(git(root, ['log', '-1', '--format=%B']), new RegExp(`Quest: ${QUEST_ID}`, 'u'));
  const entry = readLog(root, QUEST_ID).at(-1);
  assert.equal(entry.type, ENTRY_TYPE.FINDING, 'land records a prepared finding, not a terminal entry');
  assert.equal(entry.prepared.pathCount, landed.paths.length, 'the source and its generated graph and seal');
  assert.equal(probe(root, {id: QUEST_ID}).status, QUEST_STATUS.PREPARED);
});

test('a legacy epic retains package scope; explanatory docs need no verifier', (t) => {
  const root = repo(t, {legacy: true});
  start(root, {id: QUEST_ID});
  goGreen(root);
  git(root, ['add', ORACLE]);
  git(root, ['commit', '-q', '-m', 'retain the unchanged proof input']);
  write(root, DOC_FILE, TEXT);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  const landed = land(root, {id: QUEST_ID});
  assert.ok(landed.paths.includes(DOC_FILE));
  const shown = board(root);
  assert.equal(shown.quests.length, 1, 'a prepared quest is still open work');
  assert.equal(shown.quests[0].status, QUEST_STATUS.PREPARED);
  assert.equal(shown.counts.quests, 1);
  assert.equal(shown.epics[0].legacy, true);
});

test('board reports recorded dates and dispositions through text and JSON', (t) => {
  const root = repo(t, {assigned: false});
  const firstTs = '2026-01-03T08:30:00.000Z';
  const lastTs = '2026-01-05T13:00:00.000Z';
  const draft = readQuest(root, QUEST_ID);
  const logs = {
    'board-blocked': [{ts: firstTs, type: ENTRY_TYPE.TERMINAL, status: QUEST_STATUS.BLOCKED,
      nextOwner: NEXT_OWNER.VERIFICATION, text: TEXT}],
    'board-prepared': [{ts: firstTs, type: ENTRY_TYPE.FINDING, seal: {metric: 1}, text: TEXT},
      {ts: lastTs, type: ENTRY_TYPE.FINDING, prepared: {pathCount: 1}, text: TEXT},
      {type: ENTRY_TYPE.FINDING, text: TEXT}],
    'board-terminal': [{ts: lastTs, type: ENTRY_TYPE.TERMINAL, status: QUEST_STATUS.EXHAUSTED,
      text: TEXT}],
  };
  for (const [id, entries] of Object.entries(logs)) {
    write(root, `solve/quests/${id}/quest.json`, JSON.stringify({...draft, id}));
    write(root, `solve/quests/${id}/log.ndjson`,
      entries.map((entry) => JSON.stringify(entry)).join('\n'));
  }

  const output = [];
  const writer = t.mock.method(process.stdout, 'write', (chunk) => output.push(chunk));
  try {
    assert.equal(main(['board'], root), 0);
    assert.equal(main(['board', '--json'], root), 0);
  } finally {
    writer.mock.restore();
  }

  const [human, json] = output;
  const {quests, counts} = JSON.parse(json);
  assert.equal(counts.quests, 4);
  assert.deepEqual(quests.map(({id}) => id), ['board-blocked', 'board-prepared', QUEST_ID]);
  assert.deepEqual(quests[0], {id: 'board-blocked', epic: EPIC_ID, class: null,
    status: QUEST_STATUS.BLOCKED, sealed: false, attempts: 0,
    nextOwner: NEXT_OWNER.VERIFICATION, lastRecordedAt: firstTs});
  assert.equal(quests[1].status, QUEST_STATUS.PREPARED);
  assert.equal(quests[1].lastRecordedAt, lastTs);
  assert.equal(quests[2].status, QUEST_STATUS.OPEN);
  assert.equal(quests[2].lastRecordedAt, null);
  assert.match(human, /board-blocked blocked -> verification .*last-recorded=2026-01-03/u);
  assert.match(human, /board-prepared prepared \(publication proof or closure pending\) .*last-recorded=2026-01-05/u);
  assert.match(human, /demo open .*last-recorded=unrecorded/u);
  assert.doesNotMatch(human, /board-terminal/u);
});

test('package assignment refuses missing and unintended scope before staging', (t) => {
  const root = repo(t, {legacy: true, assigned: false});
  start(root, {id: QUEST_ID});
  goGreen(root);
  write(root, DOC_FILE, TEXT);
  refuses(() => land(root, {id: QUEST_ID}), /package assignment/u);
  assign(root, [DOC_FILE]);
  write(root, OUTSIDE_FILE, TEXT);
  git(root, ['add', OUTSIDE_FILE]);
  const staged = git(root, ['diff', '--cached', '--name-only']);
  refuses(() => land(root, {id: QUEST_ID}), /outside package assignment.*other\/thing/u);
  assert.equal(git(root, ['diff', '--cached', '--name-only']), staged,
    'refusal leaves the pre-existing index intact');
  git(root, ['reset', '--quiet', '--', OUTSIDE_FILE]);
  refuses(() => land(root, {id: QUEST_ID}), /outside package assignment/u);
  assign(root, [DOC_FILE, OUTSIDE_FILE], 'authorized scope amendment for the same task');
  approve(root);
  assert.match(land(root, {id: QUEST_ID}).commit, /^[0-9a-f]{40}$/u);
});

// The generated import graph and seal of the committed sources, staged with a seed
// commit that adds JavaScript, so a landing's own refresh changes nothing.
function seedGenerated(root) {
  refreshMetadata(root);
  git(root, ['add', ...GENERATED_FIXTURE_PATHS]);
}

// A commit-time hook that changes the candidate while land waits on it.
function installHook(root, body) {
  write(root, '.githooks/pre-commit', `#!/usr/bin/env bash\n${body}\n`);
  git(root, ['add', '.githooks/pre-commit']);
  git(root, ['commit', '-q', '-m', 'add a commit-time hook']);
}

test('scope is rechecked when a commit-time check stages a foreign path', (t) => {
  const root = repo(t, {legacy: true});
  installHook(root, `mkdir -p other\necho foreign > ${OUTSIDE_FILE}\ngit add ${OUTSIDE_FILE}`);
  start(root, {id: QUEST_ID});
  goGreen(root);
  assign(root, [DOC_FILE]);
  write(root, DOC_FILE, TEXT);
  approve(root);
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  refuses(() => land(root, {id: QUEST_ID}), /outside package assignment/u);
  assert.equal(git(root, ['rev-parse', 'HEAD']).trim(), head);
});

test('scope refuses whitespace aliases and the unassigned source of a staged rename', (t) => {
  for (const rename of [false, true]) {
    const root = repo(t, {legacy: true});
    if (rename) {
      write(root, OUTSIDE_FILE, TEXT);
      git(root, ['add', OUTSIDE_FILE]);
      git(root, ['commit', '-q', '-m', 'retain the unrelated source']);
    }
    start(root, {id: QUEST_ID});
    goGreen(root);
    assign(root, [DOC_FILE]);
    if (rename) {
      fs.mkdirSync(path.join(root, 'docs'), {recursive: true});
      git(root, ['mv', OUTSIDE_FILE, DOC_FILE]);
    } else {
      write(root, `${DOC_FILE} `, TEXT);
      git(root, ['add', '--', `${DOC_FILE} `]);
    }
    approve(root);
    const index = git(root, ['write-tree']);
    const log = readLog(root, QUEST_ID);
    refuses(() => land(root, {id: QUEST_ID}), /outside package assignment/u);
    assert.equal(git(root, ['write-tree']), index, 'the original index is preserved');
    assert.deepEqual(readLog(root, QUEST_ID), log, 'a refusal adds no terminal record');
  }
});

test('land rejects reviewed content, acceptance or assignment mutated by a commit-time check', (t) => {
  const quest = `solve/quests/${QUEST_ID}/quest.json`;
  const mutations = [
    `echo 'changed after review' > ${SRC_FILE}`,
    `node -e "const f=require('fs');const q=JSON.parse(f.readFileSync('${quest}'));` +
      `q.statement='A replacement acceptance claim.';f.writeFileSync('${quest}',JSON.stringify(q))"`,
    'echo \'{"type":"finding","text":"amendment during the check","assignment":' +
      `{"paths":["${SRC_FILE}"],"authority":"x"}}' >> solve/quests/${QUEST_ID}/log.ndjson`,
    `echo 'staged after review' > ${SRC_FILE}\ngit add ${SRC_FILE}\necho note > ${SRC_FILE}`,
  ];
  for (const mutation of mutations) {
    const root = repo(t, {legacy: true});
    installHook(root, mutation);
    start(root, {id: QUEST_ID});
    goGreen(root);
    write(root, SRC_FILE, TEXT);
    refreshMetadata(root);
    approve(root);
    const head = git(root, ['rev-parse', 'HEAD']);
    refuses(() => land(root, {id: QUEST_ID}), /candidate digest|staged candidate|append-only/u);
    assert.equal(git(root, ['rev-parse', 'HEAD']), head);
    assert.equal(probe(root, {id: QUEST_ID}).status, QUEST_STATUS.OPEN);
  }
});

test('land reloads holds after the commit-time checks and permits an ordinary observation', (t) => {
  for (const blocked of [true, false]) {
    const root = repo(t, {legacy: true});
    const entry = blocked ?
      {type: ENTRY_TYPE.TERMINAL, status: QUEST_STATUS.BLOCKED, nextOwner: NEXT_OWNER.JUDGMENT} :
      {type: ENTRY_TYPE.FINDING};
    installHook(root, `echo '${JSON.stringify({...entry, text: 'A new observation.'})}' >> ` +
      `solve/quests/${QUEST_ID}/log.ndjson`);
    start(root, {id: QUEST_ID});
    goGreen(root);
    write(root, DOC_FILE, TEXT);
    approve(root);
    const finish = () => land(root, {id: QUEST_ID});
    if (blocked) refuses(finish, /blocked/u);
    else assert.match(finish().commit, /^[0-9a-f]{40}$/u);
  }
});

test('land refuses historical log rewrites and symlink substitution during the commit-time checks', (t) => {
  const log = `solve/quests/${QUEST_ID}/log.ndjson`;
  for (const linked of [false, true]) {
    const root = repo(t, {legacy: true});
    installHook(root, linked ?
      `cp ${log} solve/quests/${QUEST_ID}/retained-log.ndjson\nrm ${log}\n` +
        `ln -s retained-log.ndjson ${log}` :
      `sed -i 's/Retain this historical note./Rewrite the historical note./' ${log}`);
    start(root, {id: QUEST_ID});
    goGreen(root);
    note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING, text: 'Retain this historical note.'});
    write(root, DOC_FILE, TEXT);
    approve(root);
    const head = git(root, ['rev-parse', 'HEAD']);
    refuses(() => land(root, {id: QUEST_ID}), /quest log.*append-only|quest log.*regular file/u);
    assert.equal(git(root, ['rev-parse', 'HEAD']), head);
    assert.equal(readLog(root, QUEST_ID).some((entry) => entry.prepared !== undefined), false);
  }
});

test('standalone fixes retain package scope and directory boundaries', (t) => {
  const root = repo(t, {assigned: false});
  const quest = readQuest(root, QUEST_ID);
  delete quest.epic;
  quest.class = 'fix';
  write(root, `solve/quests/${QUEST_ID}/quest.json`, JSON.stringify(quest));
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'standalone fixture']);
  start(root, {id: QUEST_ID});
  goGreen(root);
  assign(root, ['docs/']);
  write(root, 'docs-extra/foreign.md', TEXT);
  refuses(() => land(root, {id: QUEST_ID}), /outside package assignment/u);
  fs.unlinkSync(path.join(root, 'docs-extra/foreign.md'));
  write(root, DOC_FILE, TEXT);
  approve(root);
  assert.match(land(root, {id: QUEST_ID}).commit, /^[0-9a-f]{40}$/u);
});

test('assignment validates paths and authorization references without clearing holds', (t) => {
  const root = repo(t);
  for (const invalid of ['/tmp/escape', '../escape', 'src/../escape', '.git/config',
    'src/.git/config', 'C:/escape', 'src\\escape', 'src//escape', '*', '.']) {
    refuses(() => assign(root, [invalid]), /assignment/u);
  }
  refuses(() => assign(root, [DOC_FILE], ''), /authority/u);
  refuses(() => assign(root, []), /paths/u);
  start(root, {id: QUEST_ID});
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.TERMINAL, text: 'awaiting a decision',
    status: QUEST_STATUS.BLOCKED, nextOwner: NEXT_OWNER.JUDGMENT});
  assign(root, [DOC_FILE]);
  assert.equal(probe(root, {id: QUEST_ID}).status, QUEST_STATUS.BLOCKED,
    'an assignment observation does not settle the missing input');
});

test('the note CLI records the exact assignment list and existing authority reference', (t) => {
  const root = repo(t, {assigned: false});
  const list = path.join(root, 'assignment-paths.txt');
  fs.writeFileSync(list, `${DOC_FILE}\nsrc/\n`);
  const result = COMMANDS.note(root, {flags: {id: QUEST_ID, assignment: 'bounded fix',
    [PATHS_FILE_FLAG]: list, authority: 'current authorized task'}});
  assert.deepEqual(result.entry.assignment,
    {paths: [DOC_FILE, 'src/'], authority: 'current authorized task'});
  assert.equal(result.entry.kind, undefined);
  refuses(() => COMMANDS.note(root, {flags: {id: QUEST_ID, assignment: 'missing authority',
    [PATHS_FILE_FLAG]: list}}), /authorization reference/u);
  fs.writeFileSync(list, `${DOC_FILE} \n`);
  refuses(() => COMMANDS.note(root, {flags: {id: QUEST_ID, assignment: 'unsafe exact path',
    [PATHS_FILE_FLAG]: list, authority: 'current authorized task'}}), /assignment paths/u);
});

test('a scope amendment invalidates previous review without changing the seal', (t) => {
  const root = repo(t, {legacy: true});
  const sealed = start(root, {id: QUEST_ID});
  goGreen(root);
  write(root, SRC_FILE, TEXT);
  refreshMetadata(root);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  approve(root);
  assign(root, [SRC_FILE, 'test/', 'test-output/']);
  refuses(() => land(root, {id: QUEST_ID}), /candidate digest/u);
  assert.equal(readQuest(root, QUEST_ID).sealedAt, sealed.sealedAt);
  approve(root);
  assign(root, [SRC_FILE, 'test/', 'test-output/']);
  refuses(() => land(root, {id: QUEST_ID}), /candidate digest/u);
  approve(root);
  assert.match(land(root, {id: QUEST_ID}).commit, /^[0-9a-f]{40}$/u);
});

test('proof-only changes require current content-bound independent approval', (t) => {
  const root = repo(t, {legacy: true});
  start(root, {id: QUEST_ID});
  goGreen(root);
  write(root, 'test/fixtures/expected.json', '{"expected":true}\n');
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  refuses(() => land(root, {id: QUEST_ID}), /changes need a verification/u);
  approve(root);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING, text: 'An unchanged observation.'});
  assert.match(land(root, {id: QUEST_ID}).commit, /^[0-9a-f]{40}$/u);
});

test('own acceptance terms and declared proof inputs require review without outside changes', (t) => {
  const proofRoot = repo(t);
  start(proofRoot, {id: QUEST_ID});
  goGreen(proofRoot);
  // A proof-only candidate is prepared only for a quest whose package is its record.
  assign(proofRoot, [`solve/quests/${QUEST_ID}/`]);
  refuses(() => land(proofRoot, {id: QUEST_ID}), /changes need a verification/u);
  approve(proofRoot);
  assert.match(land(proofRoot, {id: QUEST_ID}).commit, /^[0-9a-f]{40}$/u);

  const contractRoot = repo(t);
  start(contractRoot, {id: QUEST_ID});
  goGreen(contractRoot);
  git(contractRoot, ['add', ORACLE]);
  git(contractRoot, ['commit', '-q', '-m', 'retain the proof input']);
  const quest = readQuest(contractRoot, QUEST_ID);
  write(contractRoot, `solve/quests/${QUEST_ID}/quest.json`, JSON.stringify({...quest,
    constraints: [{id: 'changed', statement: 'An acceptance-bearing constraint changed.'}]}));
  refuses(() => land(contractRoot, {id: QUEST_ID}), /changes need a verification/u);
});

test('missing candidate digest cannot authorize a reviewed input', () => {
  const state = {verificationIsCurrent: true,
    lastVerification: {type: ENTRY_TYPE.VERIFICATION, verdict: VERDICT.APPROVE}};
  assert.ok(verificationProblems(state, [SRC_FILE], 'a'.repeat(64))
    .some((problem) => /candidate digest/u.test(problem)));
});

test('review binds acceptance terms and referenced proof bytes but not ordinary notes', (t) => {
  const root = repo(t);
  const quest = readQuest(root, QUEST_ID);
  const initial = computeCandidateDigest(root, quest);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING, text: 'Additional observation.'});
  assert.equal(computeCandidateDigest(root, quest), initial);
  assert.notEqual(computeCandidateDigest(root, {...quest, statement: 'A wider claim.'}), initial);
  assert.notEqual(computeCandidateDigest(root, {...quest,
    constraints: [{id: 'weakening', statement: 'A different acceptance condition.'}]}), initial);
  assert.notEqual(computeCandidateDigest(root, {...quest,
    verificationTemplates: ['owner-interaction']}), initial);
  goGreen(root);
  assert.notEqual(computeCandidateDigest(root, quest), initial,
    'the actual probe input is part of the reviewed candidate');
});

test('review binds the bytes consumed through an internal proof symlink', (t) => {
  const root = repo(t);
  const target = `solve/quests/${QUEST_ID}/evidence/target.json`;
  fs.renameSync(path.join(root, ORACLE), path.join(root, target));
  fs.symlinkSync('target.json', path.join(root, ORACLE));
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'retain the linked proof input']);
  start(root, {id: QUEST_ID});
  goGreen(root);
  refuses(() => land(root, {id: QUEST_ID}), /changes need a verification/u);
  approve(root);
  const digest = computeCandidateDigest(root, readQuest(root, QUEST_ID));
  write(root, target, JSON.stringify({metric: 0, target: 1}));
  assert.notEqual(computeCandidateDigest(root, readQuest(root, QUEST_ID)), digest);
  refuses(() => land(root, {id: QUEST_ID}), /candidate digest/u);
});

test('approval and land refuse external declared proof inputs', (t) => {
  for (const linked of [true, false]) {
    const root = repo(t);
    start(root, {id: QUEST_ID});
    goGreen(root);
    approve(root);
    const external = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'external-proof-')), 'oracle.json');
    t.after(() => fs.rmSync(path.dirname(external), {recursive: true, force: true}));
    fs.writeFileSync(external, JSON.stringify({metric: 0, target: 0}));
    if (linked) {
      fs.unlinkSync(path.join(root, ORACLE));
      fs.symlinkSync(external, path.join(root, ORACLE));
    } else {
      const quest = readQuest(root, QUEST_ID);
      write(root, `solve/quests/${QUEST_ID}/quest.json`, JSON.stringify({...quest,
        doneWhen: {...quest.doneWhen, args: {file: external}}}));
    }
    refuses(() => approve(root), /proof input/u);
    refuses(() => land(root, {id: QUEST_ID}), /proof input|immutable after start/u);
    note(root, {id: QUEST_ID, type: ENTRY_TYPE.VERIFICATION, text: 'Reject invalid proof.',
      verifier: VERIFIER, verdict: VERDICT.REJECT});
  }
});

test('land refuses a blocked quest and a probe changed after the seal', (t) => {
  const root = repo(t);
  start(root, {id: QUEST_ID});
  goGreen(root);
  const held = note(root, {id: QUEST_ID, type: ENTRY_TYPE.TERMINAL, text: TEXT,
    status: QUEST_STATUS.BLOCKED, nextOwner: NEXT_OWNER.AUTHORIZATION});
  refuses(() => land(root, {id: QUEST_ID}), /blocked/u);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  refuses(() => land(root, {id: QUEST_ID}), /blocked/u);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING, text: 'authorization recorded',
    holdResolution: {holdRef: held.holdRef, basis: 'owner authorization'}});
  const drifted = {...readQuest(root, QUEST_ID),
    doneWhen: {probe: PROBE.ORACLE, args: {file: `${ORACLE}.other`}}};
  write(root, `solve/quests/${QUEST_ID}/quest.json`, JSON.stringify(drifted));
  refuses(() => land(root, {id: QUEST_ID}), /immutable after start/u);
});

test('a refused commit takes the prepared entry back out', (t) => {
  const root = repo(t, {legacy: true});
  start(root, {id: QUEST_ID});
  goGreen(root);
  write(root, DOC_FILE, TEXT);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  approve(root);
  const hooks = path.join(root, '.git', 'hooks');
  fs.mkdirSync(hooks, {recursive: true});
  fs.writeFileSync(path.join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n', {mode: 0o755});
  const before = readLog(root, QUEST_ID).length;
  refuses(() => land(root, {id: QUEST_ID}), /commit was refused/u);
  assert.equal(readLog(root, QUEST_ID).length, before, 'no prepared entry survives');
  assert.equal(git(root, ['diff', '--cached', '--name-only']).trim(), '', 'nothing stays staged');
  assert.equal(probe(root, {id: QUEST_ID}).status, QUEST_STATUS.OPEN);
  fs.unlinkSync(path.join(hooks, 'pre-commit'));
  assert.match(land(root, {id: QUEST_ID}).commit, /^[0-9a-f]{40}$/u);
});

test('the commit-time checks run against the tree that will be committed', (t) => {
  const root = repo(t, {legacy: true});
  write(root, '.gitignore', 'tracked-during-check.txt\n');
  installHook(root, `git ls-files ${DOC_FILE} > tracked-during-check.txt`);
  git(root, ['add', '.gitignore']);
  git(root, ['commit', '-q', '-m', 'ignore the hook output']);
  start(root, {id: QUEST_ID});
  goGreen(root);
  write(root, DOC_FILE, TEXT);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  approve(root);
  // A checker that reads the repository through `git ls-files` (the test
  // taxonomy liveness rules, the classification shards) must see the new
  // file while the checks run, not after the commit.
  land(root, {id: QUEST_ID});
  assert.equal(fs.readFileSync(path.join(root, 'tracked-during-check.txt'), 'utf8').trim(), DOC_FILE);
});

test('land stages the regenerated src directory indexes by pathspec', (t) => {
  const root = repo(t);
  write(root, 'src/added/INDEX.md', 'no root index yet\n');
  stageGeneratedArtifacts(root);
  assert.equal(git(root, ['diff', '--cached', '--name-only']).trim(), '',
    'a tree with no src/INDEX.md has no generated indexes to stage');
  write(root, 'src/INDEX.md', 'old index\n');
  write(root, 'src/gone/INDEX.md', 'removed directory\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'add indexes']);
  // What the land refresh's generator leaves behind, after the change set
  // was measured: a rewritten index, a new directory's index and a removed
  // directory's index gone with it.
  write(root, 'src/INDEX.md', 'new index\n');
  fs.rmSync(path.join(root, 'src/gone'), {recursive: true});
  write(root, DOC_FILE, TEXT);
  stageGeneratedArtifacts(root);
  assert.deepEqual(git(root, ['diff', '--cached', '--name-status']).trim().split('\n'),
    ['M\tsrc/INDEX.md', 'D\tsrc/gone/INDEX.md'],
    'every index, a deletion included, and nothing else');
});

for (const partial of [false, true]) {
  test(`a failing commit-time check restores ${partial ? 'partially staged' : 'empty'} index and open quest`, (t) => {
    const root = repo(t, {legacy: true});
    installHook(root, 'mkdir -p src/new\necho generated > src/new/INDEX.md\n' +
      'git add -- src/new/INDEX.md\necho "the check failed"\nexit 1');
    start(root, {id: QUEST_ID});
    goGreen(root);
    if (partial) {
      write(root, DOC_FILE, 'staged bytes\n');
      git(root, ['add', '--', DOC_FILE]);
    }
    const before = git(root, ['write-tree']);
    write(root, DOC_FILE, TEXT);
    note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
    approve(root);
    refuses(() => land(root, {id: QUEST_ID}), /the check failed/u);
    assert.equal(git(root, ['write-tree']), before);
    assert.equal(fs.readFileSync(path.join(root, DOC_FILE), 'utf8'), TEXT);
    assert.equal(probe(root, {id: QUEST_ID}).status, QUEST_STATUS.OPEN);
  });
}

test('a commit-time check that refuses costs the index and nothing else', (t) => {
  const root = repo(t, {legacy: true});
  start(root, {id: QUEST_ID});
  goGreen(root);
  write(root, DOC_FILE, TEXT);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  // A hook that refuses the staged tree the way the file-size ratchet does.
  write(root, '.githooks/pre-commit',
    'echo "Source oversized-file ratchet: 28/27 over 800 lines."; exit 1\n');
  approve(root);
  refuses(() => land(root, {id: QUEST_ID}), /commit-time checks refused[\s\S]*oversized-file ratchet/u);
  assert.equal(git(root, ['diff', '--cached', '--name-only']).trim(), '',
    'the index is given back');
  assert.equal(probe(root, {id: QUEST_ID}).status, QUEST_STATUS.OPEN);
  // The hook sees the staged tree and the landing marker the commit carries.
  write(root, '.githooks/pre-commit',
    '[ "$LAGRANGE_SOLVER_LANDING" = 1 ] && git diff --cached --name-only | grep -q docs/ ' +
    '&& exit 0; exit 1\n');
  approve(root);
  assert.match(land(root, {id: QUEST_ID}).commit, /^[0-9a-f]{40}$/u);
});

test('a path already staged as a deletion still lands', (t) => {
  const root = repo(t, {legacy: true});
  const doomed = 'docs/retired.md';
  write(root, doomed, TEXT);
  git(root, ['add', doomed]);
  git(root, ['commit', '-q', '-m', 'add the file the cutover deletes']);
  start(root, {id: QUEST_ID});
  goGreen(root);
  // `git rm` leaves the path in neither the working tree nor the index; a
  // bare `git add -- <path>` would refuse the pathspec outright.
  git(root, ['rm', '--quiet', doomed]);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  approve(root);
  const landed = land(root, {id: QUEST_ID});
  assert.ok(landed.paths.includes(doomed));
  assert.equal(git(root, ['status', '--porcelain']).trim(), '');
  assert.equal(git(root, ['ls-files', doomed]).trim(), '', 'the deletion is committed');
});

test('probe --epic measures the epic doneWhen', (t) => {
  const root = repo(t);
  const shown = probe(root, {epic: EPIC_ID});
  assert.equal(shown.probe.metric, 1);
  refuses(() => probe(root, {epic: 'nope'}), /no epic/u);
});

test('a large change set is recorded by size and a bounded sample', (t) => {
  const root = repo(t, {legacy: true});
  start(root, {id: QUEST_ID});
  for (let index = 0; index < 60; index += 1) {
    write(root, `docs/bulk-${index}.md`, TEXT);
  }
  const attempt = note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  assert.equal(attempt.entry.pathCount, 60);
  assert.equal(attempt.entry.paths.length, 50);
  assert.equal(attempt.entry.truncated, true);
  goGreen(root);
  approve(root);
  const landed = land(root, {id: QUEST_ID});
  const {prepared} = readLog(root, QUEST_ID).at(-1);
  assert.equal(prepared.pathCount, landed.paths.length);
  assert.equal(prepared.paths.length, 50);
  // The log stays small; the commit holds the exact set.
  assert.ok(fs.statSync(path.join(root, `solve/quests/${QUEST_ID}/log.ndjson`)).size < 16384);
});

test('requiresInventoryRefresh skips docs and architecture while including code', () => {
  assert.equal(requiresInventoryRefresh([]), true);
  assert.equal(requiresInventoryRefresh(null), true);
  assert.equal(requiresInventoryRefresh(['docs/plan.md']), false);
  assert.equal(requiresInventoryRefresh(['architecture/postgres-locking-reads.md']), false);
  assert.equal(requiresInventoryRefresh(['src/index.js']), true);
  assert.equal(requiresInventoryRefresh(['test/unit.test.js']), true);
  assert.equal(requiresInventoryRefresh(['scripts/solve.js']), true);
  assert.equal(requiresInventoryRefresh(['package.json']), true);
  assert.equal(requiresInventoryRefresh(['package-lock.json']), true);
  assert.equal(requiresInventoryRefresh(['examples/demo.mjs']), true);
  assert.equal(requiresInventoryRefresh(['docs/example.mjs']), true);
  assert.equal(requiresInventoryRefresh(['docs/imported-layout.json']), true);
  assert.equal(requiresInventoryRefresh(['new-owner/config.toml']), true);
  assert.equal(requiresInventoryRefresh(['dependency-policy.json']), true);
  assert.equal(requiresInventoryRefresh(['dependency-cruiser.config.cjs']), true);
  assert.equal(requiresInventoryRefresh(['docs/readme.md', 'src/app.js']), true);
});

test('the landing lock is held in this worktree\'s git directory across the commit-time checks and released on success', (t) => {
  const root = repo(t, {legacy: true});
  const lockPath = path.join(gitWorktreeDir(root), LAND_LOCK_FILENAME);
  write(root, '.gitignore', 'lock-seen.txt\n');
  installHook(root, `test -f "$(git rev-parse --git-dir)/${LAND_LOCK_FILENAME}" && echo held > lock-seen.txt`);
  git(root, ['add', '.gitignore']);
  git(root, ['commit', '-q', '-m', 'ignore the hook output']);
  start(root, {id: QUEST_ID});
  goGreen(root);
  write(root, DOC_FILE, TEXT);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  approve(root);
  const landed = land(root, {id: QUEST_ID});
  assert.equal(fs.existsSync(path.join(root, 'lock-seen.txt')), true, 'lock held during the checks');
  assert.match(landed.commit, /^[0-9a-f]{40}$/u);
  assert.equal(fs.existsSync(lockPath), false, 'lock released after successful landing');
});

test('the landing lock is released on refusal', (t) => {
  const root = repo(t, {legacy: true});
  write(root, '.githooks/pre-commit', 'echo refused; exit 1\n');
  start(root, {id: QUEST_ID});
  goGreen(root);
  write(root, DOC_FILE, TEXT);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  approve(root);
  refuses(() => land(root, {id: QUEST_ID}), /refused/u);
  assert.equal(fs.existsSync(path.join(gitWorktreeDir(root), LAND_LOCK_FILENAME)), false,
    'lock released after refusal');
});

test('acquireLandingLock detects held locks and clears stale locks', (t) => {
  assert.equal(isPidAlive(process.pid), true);
  assert.equal(isPidAlive(9999999), false);
  assert.equal(isLockStale({pid: 9999999, createdAt: Date.now()}), true);
  assert.equal(isLockStale({pid: process.pid, createdAt: Date.now()}), false);
  const root = repo(t, {legacy: true});
  const lock = acquireLandingLock(root, {id: 'q1'});
  const common = gitWorktreeDir(root);
  const lockPath = path.join(common, LAND_LOCK_FILENAME);
  assert.equal(fs.existsSync(lockPath), true);

  refuses(() => acquireLandingLock(root, {id: 'q2', lockTimeoutMs: 10, lockPollMs: 5}),
    new RegExp(LAND_LOCK_TIMEOUT_REFUSAL, 'u'));

  lock.release();
  assert.equal(fs.existsSync(lockPath), false);

  fs.writeFileSync(lockPath, JSON.stringify({pid: 9999999, createdAt: Date.now() - 1000}));
  assert.equal(fs.existsSync(lockPath), true);
  const reacquired = acquireLandingLock(root, {id: 'q3'});
  assert.equal(fs.existsSync(lockPath), true);
  reacquired.release();
  assert.equal(fs.existsSync(lockPath), false);
});

test('tryCreateLandingLock and acquireLandingLock record pidStartTime and pidNamespace', (t) => {
  const root = repo(t, {legacy: true});
  const common = gitWorktreeDir(root);
  const lockPath = path.join(common, LAND_LOCK_FILENAME);

  const lock = acquireLandingLock(root, {id: 'q-live-inspect'});
  assert.equal(fs.existsSync(lockPath), true);
  const content = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  assert.equal(content.pid, process.pid);
  assert.equal(content.questId, 'q-live-inspect');
  assert.equal(typeof content.createdAt, 'number');
  if (process.platform === 'linux' && fs.existsSync('/proc/self/stat')) {
    assert.equal(typeof content.pidStartTime, 'string');
    assert.equal(typeof content.pidNamespace, 'string');
  }
  lock.release();
  assert.equal(fs.existsSync(lockPath), false);

  const injectedLock = acquireLandingLock(root, {
    id: 'q-injected-inspect',
    inspectPid: () => ({
      alive: true,
      pidStartTime: '98765',
      pidNamespace: 'pid:[4026532000]',
      isKernelThread: false,
    }),
  });
  const injectedContent = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  assert.equal(injectedContent.pid, process.pid);
  assert.equal(injectedContent.pidStartTime, '98765');
  assert.equal(injectedContent.pidNamespace, 'pid:[4026532000]');
  injectedLock.release();
  assert.equal(fs.existsSync(lockPath), false);

  const created = tryCreateLandingLock(lockPath, 'q-direct', () => 123456, () => ({
    alive: true,
    pidStartTime: '54321',
    pidNamespace: 'pid:[4026531111]',
    isKernelThread: false,
  }));
  assert.equal(created, true);
  const directContent = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  assert.equal(directContent.pidStartTime, '54321');
  assert.equal(directContent.pidNamespace, 'pid:[4026531111]');
  assert.equal(directContent.createdAt, 123456);
  fs.unlinkSync(lockPath);
});

test('isLockStale and acquireLandingLock clear stale locks with recycled PID or isolated PID namespace mismatch', (t) => {
  const root = repo(t, {legacy: true});
  const common = gitWorktreeDir(root);
  const lockPath = path.join(common, LAND_LOCK_FILENAME);

  const startTimeMismatchRecord = {
    pid: process.pid,
    pidStartTime: '100',
    pidNamespace: 'pid:[4026531836]',
    createdAt: Date.now(),
  };
  const mockCurrentIdentity = () => ({
    alive: true,
    pidStartTime: '200',
    pidNamespace: 'pid:[4026531836]',
    isKernelThread: false,
  });
  assert.equal(isLockStale(startTimeMismatchRecord, Date.now(), mockCurrentIdentity), true);

  const nsMismatchRecord = {
    pid: process.pid,
    pidStartTime: '100',
    pidNamespace: 'pid:[4026531836]',
    createdAt: Date.now(),
  };
  const mockOtherNsIdentity = () => ({
    alive: true,
    pidStartTime: '100',
    pidNamespace: 'pid:[4026539999]',
    isKernelThread: false,
  });
  assert.equal(isLockStale(nsMismatchRecord, Date.now(), mockOtherNsIdentity), true);

  fs.writeFileSync(lockPath, JSON.stringify(startTimeMismatchRecord));
  assert.equal(fs.existsSync(lockPath), true);
  const acquired = acquireLandingLock(root, {
    id: 'q-cleared-starttime',
    lockTimeoutMs: 50,
    lockPollMs: 10,
    inspectPid: mockCurrentIdentity,
  });
  assert.equal(fs.existsSync(lockPath), true);
  const newContent = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  assert.equal(newContent.pidStartTime, '200');
  acquired.release();
  assert.equal(fs.existsSync(lockPath), false);

  fs.writeFileSync(lockPath, JSON.stringify(nsMismatchRecord));
  assert.equal(fs.existsSync(lockPath), true);
  const acquiredNs = acquireLandingLock(root, {
    id: 'q-cleared-ns',
    lockTimeoutMs: 50,
    lockPollMs: 10,
    inspectPid: mockOtherNsIdentity,
  });
  assert.equal(fs.existsSync(lockPath), true);
  acquiredNs.release();
  assert.equal(fs.existsSync(lockPath), false);
});

test('isLockStale and acquireLandingLock clear lock when PID is a kernel thread (PID 2)', (t) => {
  const root = repo(t, {legacy: true});
  const common = gitWorktreeDir(root);
  const lockPath = path.join(common, LAND_LOCK_FILENAME);

  const legacyRecord = {pid: 2, createdAt: Date.now()};
  const mockKernelThread = (pid) => ({
    alive: true,
    pidStartTime: null,
    pidNamespace: null,
    isKernelThread: pid === 2,
  });
  assert.equal(isLockStale(legacyRecord, Date.now(), mockKernelThread), true);

  fs.writeFileSync(lockPath, JSON.stringify(legacyRecord));
  assert.equal(fs.existsSync(lockPath), true);
  const acquired = acquireLandingLock(root, {
    id: 'q-cleared-kthread',
    lockTimeoutMs: 50,
    lockPollMs: 10,
    inspectPid: mockKernelThread,
  });
  assert.equal(fs.existsSync(lockPath), true);
  acquired.release();
  assert.equal(fs.existsSync(lockPath), false);

  if (process.platform === 'linux' && isKernelThreadPid(2)) {
    assert.equal(isLockStale(legacyRecord, Date.now()), true);
    fs.writeFileSync(lockPath, JSON.stringify(legacyRecord));
    const realAcquired = acquireLandingLock(root, {
      id: 'q-cleared-real-kthread',
      lockTimeoutMs: 50,
      lockPollMs: 10,
    });
    assert.equal(fs.existsSync(lockPath), true);
    realAcquired.release();
    assert.equal(fs.existsSync(lockPath), false);
  }
});

test('isLockStale returns false and acquireLandingLock refuses when lock is actively held with matching identity', (t) => {
  const root = repo(t, {legacy: true});
  const common = gitWorktreeDir(root);
  const lockPath = path.join(common, LAND_LOCK_FILENAME);

  const matchingInspect = () => ({
    alive: true,
    pidStartTime: '55555',
    pidNamespace: 'pid:[4026531836]',
    isKernelThread: false,
  });
  const activeRecord = {
    pid: process.pid,
    pidStartTime: '55555',
    pidNamespace: 'pid:[4026531836]',
    createdAt: Date.now(),
  };
  assert.equal(isLockStale(activeRecord, Date.now(), matchingInspect), false);

  fs.writeFileSync(lockPath, JSON.stringify(activeRecord));
  refuses(
    () => acquireLandingLock(root, {
      id: 'q-blocked',
      lockTimeoutMs: 20,
      lockPollMs: 5,
      inspectPid: matchingInspect,
    }),
    new RegExp(LAND_LOCK_TIMEOUT_REFUSAL, 'u'),
  );
  fs.unlinkSync(lockPath);

  const lock = acquireLandingLock(root, {
    id: 'q-check-release',
    lockTimeoutMs: 20,
    inspectPid: matchingInspect,
  });
  fs.writeFileSync(lockPath, JSON.stringify({
    pid: process.pid,
    pidStartTime: 'different-starttime',
    createdAt: Date.now(),
  }));
  lock.release();
  assert.equal(fs.existsSync(lockPath), true, 'did not unlink lock owned by different start-time');
  fs.unlinkSync(lockPath);
});

test('a land waits for a held landing lock no longer than the hook may run (ten minutes)', (t) => {
  const root = repo(t, {legacy: true});
  const lockPath = path.join(gitWorktreeDir(root), LAND_LOCK_FILENAME);
  const identity = {pidStartTime: 'held-start', pidNamespace: 'pid:[held]'};
  fs.writeFileSync(lockPath, JSON.stringify({pid: process.pid, ...identity, createdAt: 0}));
  let clock = 0;
  refuses(() => acquireLandingLock(root, {id: 'waiter', lockPollMs: 60 * 1000,
    now: () => clock, sleep: (ms) => {
      clock += ms;
    },
    inspectPid: () => ({alive: true, isKernelThread: false, ...identity})}),
  new RegExp(LAND_LOCK_TIMEOUT_REFUSAL, 'u'));
  assert.equal(clock, 10 * 60 * 1000, 'the wait is bounded by the ten-minute hook bound');
  fs.unlinkSync(lockPath);
});

test('a commit-time check that changes only the index refuses landing before the commit', (t) => {
  const root = repo(t, {legacy: true});
  installHook(root, [
    'blob="$(printf \'index only\\n\' | git hash-object -w --stdin)"',
    `git update-index --cacheinfo "100644,$blob,${DOC_FILE}"`].join('\n'));
  start(root, {id: QUEST_ID});
  goGreen(root);
  write(root, DOC_FILE, TEXT);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  approve(root);
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  refuses(() => land(root, {id: QUEST_ID}), /staged candidate changed/u);
  assert.equal(git(root, ['rev-parse', 'HEAD']).trim(), head, 'nothing committed');
  assert.equal(probe(root, {id: QUEST_ID}).status, QUEST_STATUS.OPEN);
});

test('a staged-only index synthesizes a candidate commit for lab placement without moving HEAD', (t) => {
  const root = repo(t, {legacy: true});
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  write(root, DOC_FILE, TEXT);
  assert.equal(commitAt(root, {}), null, 'untracked change returns null');
  git(root, ['add', '--all']);
  const candidateSha = commitAt(root, {});
  assert.match(candidateSha, /^[0-9a-f]{40}$/u);
  assert.notEqual(candidateSha, head);
  assert.equal(git(root, ['rev-parse', 'HEAD']).trim(), head, 'HEAD does not move');
  assert.equal(git(root, ['rev-parse', `${candidateSha}^`]).trim(), head);
  assert.equal(git(root, ['rev-parse', `${candidateSha}^{tree}`]).trim(),
    git(root, ['write-tree']).trim());
  const bundleLocal = path.join(os.tmpdir(), `cand-bundle-${process.pid}`);
  const bundleFile = bundleFor({repoHead: head, name: 'lab-test'},
    {root, sha: candidateSha, local: bundleLocal});
  assert.equal(fs.existsSync(bundleFile), true);
  const listHeads = git(root, ['bundle', 'list-heads', bundleFile]).trim();
  assert.ok(listHeads.includes(candidateSha));
  assert.ok(listHeads.includes(`${PLACEMENT_CANDIDATE_REF_PREFIX}${candidateSha.slice(0, 12)}`));
  fs.rmSync(bundleFile, {force: true});
  assert.match(commitAt(root, {[PLACEMENT_COMMIT_ENV]: '1'}), /^[0-9a-f]{40}$/u);
});

test('independent candidate review digest refuses mutated proof input and admits exact approved candidate', (t) => {
  const root = repo(t, {legacy: true});
  start(root, {id: QUEST_ID});
  write(root, SRC_FILE, 'export const ok = true;\n');
  goGreen(root);
  refreshMetadata(root);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  approve(root);
  write(root, ORACLE, JSON.stringify({metric: 0, target: 0, mutated: true}));
  refuses(() => land(root, {id: QUEST_ID}),
    /candidate digest does not match/u);
  approve(root);
  const landed = land(root, {id: QUEST_ID});
  assert.match(landed.commit, /^[0-9a-f]{40}$/u);
});

const SIX_STAGED_JS_CHECKERS = Object.freeze([
  ['eslint', 'node_modules/eslint/bin/eslint.js'],
  ['literals', 'scripts/check-guideline-literals.js'],
  ['decision-boundaries', 'scripts/check-guideline-decision-boundaries.js'],
  ['ambient-intrinsics', 'scripts/check-guideline-ambient-intrinsics.js'],
  ['silent-catch', 'scripts/check-guideline-silent-catch.js'],
  ['navigability', 'scripts/check-guideline-navigability.js'],
]);

function installSixCheckerStubs(root, logPath, failName = null) {
  for (const [name, scriptPath] of SIX_STAGED_JS_CHECKERS) {
    const body = [
      'const fs = require("node:fs");',
      'const cp = require("node:child_process");',
      'const staged = cp.execSync("git diff --cached --name-only", {encoding: "utf8"}).trim();',
      `fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({`,
      `  name: ${JSON.stringify(name)},`,
      '  args: process.argv.slice(2),',
      '  landing: process.env.LAGRANGE_SOLVER_LANDING || "",',
      '  staged: staged ? staged.split("\\n") : [],',
      '}) + "\\n");',
      ...(failName === name ?
        [`process.stderr.write(${JSON.stringify(`${name} failed\\n`)});`, 'process.exit(1);'] :
        []),
    ].join('\n');
    write(root, scriptPath, `${body}\n`);
  }
}

function installStagedSixCheckerHook(root, hookLogPath = null) {
  const lines = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    ...(hookLogPath ? [`printf "hook\\n" >> ${JSON.stringify(hookLogPath)}`] : []),
    'mapfile -d "" -t STAGED < <(git diff --cached --name-only -z --diff-filter=ACMR)',
    'JS_FILES=()',
    'for f in "${STAGED[@]}"; do',
    '  [ -f "$f" ] || continue',
    '  case "$f" in *.js|*.mjs|*.cjs) JS_FILES+=("$f") ;; esac',
    'done',
    'if [ "${#JS_FILES[@]}" -gt 0 ]; then',
    '  node node_modules/eslint/bin/eslint.js --no-warn-ignored "${JS_FILES[@]}"',
    '  node scripts/check-guideline-literals.js "${JS_FILES[@]}"',
    '  node scripts/check-guideline-decision-boundaries.js "${JS_FILES[@]}"',
    '  node scripts/check-guideline-ambient-intrinsics.js "${JS_FILES[@]}"',
    '  node scripts/check-guideline-silent-catch.js "${JS_FILES[@]}"',
    '  node scripts/check-guideline-navigability.js "${JS_FILES[@]}"',
    'fi',
  ];
  write(root, '.githooks/pre-commit', `${lines.join('\n')}\n`);
}

function readJsonLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('landing invokes each of the 6 overlapping JS static checkers exactly once across add/edit/delete paths', (t) => {
  const root = repo(t, {legacy: true});
  write(root, '.gitignore', 'checker-log.ndjson\n');
  write(root, 'src/edited.js', 'export const v = 1;\n');
  write(root, 'src/removed.js', 'export const gone = 1;\n');
  write(root, 'src/old-name.js', 'export const moved = 1;\n');
  const logPath = path.join(root, 'checker-log.ndjson');
  installSixCheckerStubs(root, logPath);
  installStagedSixCheckerHook(root);
  git(root, ['add', '.gitignore', 'src/edited.js', 'src/removed.js', 'src/old-name.js',
    '.githooks/pre-commit', ...SIX_STAGED_JS_CHECKERS.map(([, p]) => p)]);
  seedGenerated(root);
  git(root, ['commit', '-q', '-m', 'seed checkers and source']);
  start(root, {id: QUEST_ID});
  goGreen(root);
  write(root, 'src/added.js', 'export const a = 1;\n');
  write(root, 'src/edited.js', 'export const v = 2;\n');
  git(root, ['mv', 'src/old-name.js', 'src/renamed.js']);
  git(root, ['rm', '--quiet', 'src/removed.js']);
  refreshMetadata(root);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  approve(root);
  land(root, {id: QUEST_ID});
  const calls = readJsonLines(logPath);
  assert.equal(calls.length, 6,
    `expected 6 single-owner checker invocations, got ${calls.length}`);
  assert.deepEqual(calls.map((c) => c.name), SIX_STAGED_JS_CHECKERS.map(([name]) => name));
  for (const call of calls) {
    assert.ok(call.args.includes('src/added.js'), `${call.name} checked added file`);
    assert.ok(call.args.includes('src/edited.js'), `${call.name} checked edited file`);
    assert.ok(call.args.includes('src/renamed.js'), `${call.name} checked renamed destination`);
    assert.ok(!call.args.includes('src/old-name.js'), `${call.name} skipped old renamed source`);
    assert.ok(!call.args.includes('src/removed.js'), `${call.name} skipped deleted file`);
  }
  assert.equal(git(root, ['ls-files', 'src/removed.js']).trim(), '', 'deletion committed');
  assert.equal(git(root, ['ls-files', 'src/renamed.js']).trim(), 'src/renamed.js');
});

test('staged hook is sole static-quality owner on normal land while fixture repos without hook retain staticQualityProblems', (t) => {
  const root = repo(t, {legacy: true});
  write(root, '.gitignore', 'checker-log.ndjson\n');
  const logPath = path.join(root, 'checker-log.ndjson');
  installSixCheckerStubs(root, logPath);
  installStagedSixCheckerHook(root);
  git(root, ['add', '.gitignore', '.githooks/pre-commit',
    ...SIX_STAGED_JS_CHECKERS.map(([, p]) => p)]);
  seedGenerated(root);
  git(root, ['commit', '-q', '-m', 'seed hook and checkers']);
  start(root, {id: QUEST_ID});
  goGreen(root);
  write(root, SRC_FILE, 'export const ok = 1;\n');
  refreshMetadata(root);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  approve(root);
  land(root, {id: QUEST_ID});
  const calls = readJsonLines(logPath);
  assert.equal(calls.length, 6);
  for (const call of calls) {
    assert.equal(call.landing, '1', `${call.name} ran inside staged landing hook`);
    assert.ok(call.staged.includes(SRC_FILE), `${call.name} observed staged ${SRC_FILE}`);
  }

  // Fixture repository without .githooks/pre-commit still enforces staticQualityProblems.
  const noHookRoot = repo(t, {legacy: true});
  write(noHookRoot, 'node_modules/eslint/bin/eslint.js',
    'process.stderr.write("lint fail\\n"); process.exit(1);\n');
  git(noHookRoot, ['add', 'node_modules/eslint/bin/eslint.js']);
  git(noHookRoot, ['commit', '-q', '-m', 'seed eslint stub']);
  start(noHookRoot, {id: QUEST_ID});
  goGreen(noHookRoot);
  write(noHookRoot, SRC_FILE, 'export const bad = 1;\n');
  refreshMetadata(noHookRoot);
  note(noHookRoot, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  approve(noHookRoot);
  refuses(() => land(noHookRoot, {id: QUEST_ID}),
    /static-quality eslint failed/u);
});

test('each of the 6 staged JS quality checker failures refuses landing and unstages index', (t) => {
  const base = repo(t, {legacy: true});
  write(base, '.gitignore', 'checker-log.ndjson\n');
  installSixCheckerStubs(base, 'checker-log.ndjson');
  installStagedSixCheckerHook(base);
  git(base, ['add', '.gitignore', '.githooks/pre-commit',
    ...SIX_STAGED_JS_CHECKERS.map(([, p]) => p)]);
  seedGenerated(base);
  git(base, ['commit', '-q', '-m', 'seed passing checkers']);
  for (const [failingName, failingScript] of SIX_STAGED_JS_CHECKERS) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'solve-v2-cmd-'));
    t.after(() => fs.rmSync(root, {recursive: true, force: true}));
    fs.cpSync(base, root, {recursive: true});
    write(root, failingScript,
      `process.stderr.write(${JSON.stringify(`${failingName} failed\n`)}); process.exit(1);\n`);
    git(root, ['add', failingScript]);
    seedGenerated(root);
    git(root, ['commit', '-q', '-m', 'seed failing checker']);
    start(root, {id: QUEST_ID});
    goGreen(root);
    write(root, SRC_FILE, 'export const broken = 1;\n');
    refreshMetadata(root);
    note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
    approve(root);
    refuses(() => land(root, {id: QUEST_ID}),
      new RegExp(`commit-time checks refused[\\s\\S]*${failingName} failed`, 'u'));
    assert.equal(git(root, ['diff', '--cached', '--name-only']).trim(), '',
      `${failingName} failure unstaged index`);
    assert.equal(probe(root, {id: QUEST_ID}).status, QUEST_STATUS.OPEN);
  }
});

test('mutation during staged pre-commit check refuses landing before the commit', (t) => {
  const root = repo(t, {legacy: true});
  write(root, '.githooks/pre-commit',
    `#!/usr/bin/env bash\necho "// mutated" >> ${SRC_FILE}\nexit 0\n`);
  git(root, ['add', '.githooks/pre-commit']);
  git(root, ['commit', '-q', '-m', 'add mutating hook']);
  start(root, {id: QUEST_ID});
  goGreen(root);
  write(root, SRC_FILE, 'export const clean = 1;\n');
  refreshMetadata(root);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  approve(root);
  refuses(() => land(root, {id: QUEST_ID}),
    /candidate digest does not match|staged candidate changed/u);
  assert.equal(probe(root, {id: QUEST_ID}).status, QUEST_STATUS.OPEN);
});

test('real pre-commit hook skips benchmark producer discovery under LAGRANGE_SOLVER_LANDING=1 and runs cached node eslint directly', (t) => {
  const realHook = fs.readFileSync(path.resolve('.githooks/pre-commit'), 'utf8');
  assert.equal(realHook.includes('npx eslint'), false,
    'real .githooks/pre-commit must invoke node_modules/eslint/bin/eslint.js directly instead of npx');
  const root = repo(t, {legacy: true});
  const logPath = path.join(root, 'hook-trace.ndjson');
  write(root, '.gitignore', 'hook-trace.ndjson\n');
  write(root, '.githooks/pre-commit', realHook);
  write(root, 'package.json', JSON.stringify({
    name: 'hook-fixture',
    scripts: {'audit:guideline:hot-path-diagnostics': 'exit 0', 'generate:integration-metadata': 'exit 0'},
  }));
  const generator = path.resolve('scripts/generate-integration-metadata.js');
  write(root, 'scripts/generate-integration-metadata.js', `
    require('node:child_process').execFileSync(process.execPath,
      [${JSON.stringify(generator)}, ...process.argv.slice(2)], {stdio: 'inherit'});`);
  installSixCheckerStubs(root, logPath);
  for (const stub of [
    'scripts/checks/check-solve-binary-guard.js',
    'scripts/check-file-size-thresholds.js',
    'scripts/check-staged-constant-names.js',
    'scripts/check-complexity.js',
  ]) {
    write(root, stub, 'process.exit(0);\n');
  }
  write(root, 'scripts/checks/check-pushed-benchmark-freshness.js', [
    'const fs = require("node:fs");',
    `fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({name: "benchmark-freshness", args: process.argv.slice(2)}) + "\\n");`,
    'process.stdout.write("scripts/benchmark-producer.js\\n");',
  ].join('\n') + '\n');
  git(root, ['add', '.']);
  seedGenerated(root);
  git(root, ['commit', '-q', '-m', 'seed real hook fixture']);
  write(root, SRC_FILE, 'export const x = 1;\n');
  git(root, ['add', SRC_FILE]);

  const landingRun = spawnSync('bash', ['.githooks/pre-commit'], {
    cwd: root,
    encoding: 'utf8',
    env: {...process.env, LAGRANGE_SOLVER_LANDING: '1'},
  });
  assert.equal(landingRun.status, 0, landingRun.stdout + landingRun.stderr);
  const landingCalls = readJsonLines(logPath);
  assert.equal(landingCalls.some((c) => c.name === 'benchmark-freshness'), false,
    'LAGRANGE_SOLVER_LANDING=1 must skip --list-producers benchmark discovery');
  const eslintCall = landingCalls.find((c) => c.name === 'eslint');
  assert.ok(eslintCall && eslintCall.args.includes('--cache'),
    'cached node eslint must run directly under landing');

  fs.rmSync(logPath, {force: true});
  const directEnv = {...process.env};
  delete directEnv.LAGRANGE_SOLVER_LANDING;
  delete directEnv.LAGRANGE_SKIP_INVENTORY_REGEN;
  const directRun = spawnSync('bash', ['.githooks/pre-commit'], {
    cwd: root,
    encoding: 'utf8',
    env: directEnv,
  });
  assert.equal(directRun.status, 0, directRun.stdout + directRun.stderr);
  const directCalls = readJsonLines(logPath);
  assert.equal(directCalls.some((c) => c.name === 'benchmark-freshness' &&
    c.args.includes('--list-producers')), true,
  'direct commit must preserve benchmark producer discovery');

  // Direct hook invocation with both LAGRANGE_SOLVER_LANDING=1 and LAGRANGE_SKIP_PRECOMMIT=1 fails closed.
  const bypassHook = spawnSync('bash', ['.githooks/pre-commit'], {
    cwd: root,
    encoding: 'utf8',
    env: {...process.env, LAGRANGE_SOLVER_LANDING: '1', LAGRANGE_SKIP_PRECOMMIT: '1'},
  });
  assert.notEqual(bypassHook.status, 0, 'hook refuses LAGRANGE_SKIP_PRECOMMIT during landing');

  // End-to-end land() against real .githooks/pre-commit strips LAGRANGE_SKIP_PRECOMMIT and refuses broken JS.
  git(root, ['reset', '-q', 'HEAD', '--', SRC_FILE]);
  fs.rmSync(path.join(root, SRC_FILE), {force: true});
  installSixCheckerStubs(root, logPath, 'eslint');
  git(root, ['add', 'node_modules/eslint/bin/eslint.js']);
  seedGenerated(root);
  git(root, ['commit', '-q', '-m', 'make eslint fail']);
  start(root, {id: QUEST_ID});
  goGreen(root);
  write(root, SRC_FILE, 'export const bad = 1;\n');
  refreshMetadata(root);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
  approve(root);
  const priorSkip = process.env.LAGRANGE_SKIP_PRECOMMIT;
  process.env.LAGRANGE_SKIP_PRECOMMIT = '1';
  try {
    refuses(() => land(root, {id: QUEST_ID}),
      /commit-time checks refused[\s\S]*eslint failed/u);
  } finally {
    if (priorSkip === undefined) delete process.env.LAGRANGE_SKIP_PRECOMMIT;
    else process.env.LAGRANGE_SKIP_PRECOMMIT = priorSkip;
  }
});

test('doc-only and proof-only landings execute zero JS quality checkers while still running staged pre-commit hook', (t) => {
  for (const mode of ['doc-only', 'proof-only']) {
    const root = repo(t, {legacy: true});
    write(root, '.gitignore', 'checker-log.ndjson\nhook-log.txt\n');
    const logPath = path.join(root, 'checker-log.ndjson');
    const hookLogPath = path.join(root, 'hook-log.txt');
    installSixCheckerStubs(root, logPath);
    installStagedSixCheckerHook(root, hookLogPath);
    git(root, ['add', '.gitignore', '.githooks/pre-commit',
      ...SIX_STAGED_JS_CHECKERS.map(([, p]) => p)]);
    seedGenerated(root);
    git(root, ['commit', '-q', '-m', `seed ${mode} fixture`]);
    start(root, {id: QUEST_ID});
    goGreen(root);
    if (mode === 'doc-only') write(root, DOC_FILE, TEXT);
    // A proof-only candidate is prepared only for a quest whose package is its record.
    else assign(root, [`solve/quests/${QUEST_ID}/`]);
    refreshMetadata(root);
    note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: TEXT});
    approve(root);
    const landed = land(root, {id: QUEST_ID});
    assert.match(landed.commit, /^[0-9a-f]{40}$/u);
    assert.equal(readJsonLines(logPath).length, 0, `${mode} land ran zero JS checkers`);
    assert.equal(fs.readFileSync(hookLogPath, 'utf8').trim(), 'hook',
      `${mode} staged pre-commit hook still ran once`);
  }
});

function captureMain(t, argv, root) {
  const stdout = [];
  const stderr = [];
  const outMock = t.mock.method(process.stdout, 'write', (chunk) => stdout.push(chunk));
  const errMock = t.mock.method(process.stderr, 'write', (chunk) => stderr.push(chunk));
  try {
    const code = main(argv, root);
    return {code, stdout: stdout.join(''), stderr: stderr.join('')};
  } finally {
    outMock.mock.restore();
    errMock.mock.restore();
  }
}

test('board --id reports targeted quest details without scanning unrelated quests', (t) => {
  const root = repo(t, {assigned: false});
  const sealed = start(root, {id: QUEST_ID});
  const assignedPaths = [SRC_FILE, DOC_FILE];
  assign(root, assignedPaths, 'bounded lane-a authority');
  write(root, DOC_FILE, TEXT);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: 'first measured pass'});
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.TERMINAL, status: QUEST_STATUS.BLOCKED,
    nextOwner: NEXT_OWNER.VERIFICATION, text: 'awaiting independent verifier'});
  write(root, 'solve/quests/unrelated-corrupt/quest.json', '{not valid json');

  const readdirSpy = t.mock.method(fs, 'readdirSync');
  let humanRun;
  let jsonRun;
  let direct;
  try {
    direct = board(root, {id: QUEST_ID});
    humanRun = captureMain(t, ['board', '--id', QUEST_ID], root);
    jsonRun = captureMain(t, ['board', '--id', QUEST_ID, '--json'], root);
  } finally {
    readdirSpy.mock.restore();
  }

  assert.equal(readdirSpy.mock.callCount(), 0, 'targeted board never scans solve/quests');
  assert.equal(humanRun.code, 0);
  assert.equal(jsonRun.code, 0);
  const parsed = JSON.parse(jsonRun.stdout);
  assert.deepEqual(parsed, direct);
  assert.equal(parsed.view, 'quest');
  assert.equal(parsed.id, QUEST_ID);
  assert.equal(parsed.status, QUEST_STATUS.BLOCKED);
  assert.equal(parsed.sealedAt, sealed.sealedAt);
  assert.deepEqual(parsed.recordedBase, {commit: sealed.sealedAt, source: 'attempt'});
  assert.deepEqual(parsed.assignment.paths, assignedPaths);
  assert.equal(parsed.assignment.authority, 'bounded lane-a authority');
  assert.equal(parsed.attempts.count, 1);
  assert.equal(parsed.review.applicability, REVIEW_APPLICABILITY.NONE);
  assert.equal(parsed.nextOwner, NEXT_OWNER.VERIFICATION);
  assert.equal(parsed.hold.text, 'awaiting independent verifier');
  assert.match(parsed.lastRecordedDate, /^\d{4}-\d{2}-\d{2}$/u);
  assert.equal(parsed.resume.epicCurrentWork, `solve/epics/${EPIC_ID}.md#current-work`);
  assert.match(humanRun.stdout, new RegExp(`quest ${QUEST_ID}: blocked`, 'u'));
  assert.match(humanRun.stdout, new RegExp(`base: ${sealed.sealedAt} \\(from attempt\\)`, 'u'));
  assert.match(humanRun.stdout, /paths: src\/thing\.js, docs\/thing\.md/u);
  assert.match(humanRun.stdout, /review: none \(no verification recorded\)/u);
  assert.match(humanRun.stdout, /hold: next-owner=verification/u);
  assert.match(humanRun.stdout, /resume: solve\/quests\/demo\/quest\.json/u);

  fs.rmSync(path.join(root, 'solve/quests/unrelated-corrupt'), {recursive: true, force: true});
  const wholeRun = captureMain(t, ['board', '--json'], root);
  assert.equal(wholeRun.code, 0);
  const whole = JSON.parse(wholeRun.stdout);
  assert.equal(whole.view, undefined);
  assert.equal(whole.counts.quests, 1);
  assert.equal(whole.counts.epics, 1);
  assert.equal(whole.quests[0].id, QUEST_ID);
});

test('board --id handles historical undated entries, legacy approvals and terminal quests', (t) => {
  const root = repo(t, {assigned: false});
  const draft = readQuest(root, QUEST_ID);
  write(root, 'solve/quests/legacy-undated/quest.json', JSON.stringify({
    ...draft, id: 'legacy-undated',
  }));
  write(root, 'solve/quests/legacy-undated/log.ndjson', [
    JSON.stringify({type: ENTRY_TYPE.FINDING, text: 'undated historical note'}),
    JSON.stringify({type: ENTRY_TYPE.FINDING, kind: 'verifier-approval', text: 'v1 ok'}),
  ].join('\n'));
  write(root, 'solve/quests/old-superseded/quest.json', JSON.stringify({
    ...draft, id: 'old-superseded',
  }));
  write(root, 'solve/quests/old-superseded/log.ndjson', JSON.stringify({
    type: ENTRY_TYPE.TERMINAL, status: QUEST_STATUS.SUPERSEDED,
    supersededBy: QUEST_ID, text: 'replaced by demo',
  }));

  const legacy = board(root, {id: 'legacy-undated'});
  assert.equal(legacy.lastRecordedAt, null);
  assert.equal(legacy.lastRecordedDate, null);
  assert.equal(legacy.undatedEntries, 2);
  assert.equal(legacy.recordedBase.commit, null);
  assert.equal(legacy.review.verdict, VERDICT.APPROVE);
  assert.equal(legacy.review.applicability, REVIEW_APPLICABILITY.MISSING_CANDIDATE_DIGEST);
  const legacyHuman = captureMain(t, ['board', '--id', 'legacy-undated'], root);
  assert.equal(legacyHuman.code, 0);
  assert.match(legacyHuman.stdout, /last-recorded: unrecorded \(2 undated\)/u);
  assert.match(legacyHuman.stdout, /review: missing-candidate-digest/u);

  const superseded = board(root, {id: 'old-superseded'});
  assert.equal(superseded.status, QUEST_STATUS.SUPERSEDED);
  assert.equal(superseded.terminal, true);
  assert.equal(superseded.terminalRecord.supersededBy, QUEST_ID);
  assert.match(superseded.resume.hint, new RegExp(`superseded by ${QUEST_ID}`, 'u'));
});

test('board --id marks changed-after-review and never infers approval', (t) => {
  const root = repo(t, {legacy: true});
  start(root, {id: QUEST_ID});
  goGreen(root);
  write(root, SRC_FILE, 'export const v = 1;\n');
  refreshMetadata(root);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: 'initial attempt'});
  approve(root);

  const matched = board(root, {id: QUEST_ID});
  assert.equal(matched.review.applicability, REVIEW_APPLICABILITY.MATCHES_CURRENT_CANDIDATE);
  assert.equal(matched.review.currentCandidateDigest, matched.review.candidateDigest);
  assert.match(matched.review.note, /probes and guards not run/u);

  write(root, SRC_FILE, 'export const v = 2;\n');
  const mutated = board(root, {id: QUEST_ID});
  assert.equal(mutated.review.applicability, REVIEW_APPLICABILITY.STALE_CANDIDATE_CHANGED);
  assert.notEqual(mutated.review.currentCandidateDigest, mutated.review.candidateDigest);

  approve(root);
  assign(root, [SRC_FILE, DOC_FILE], 'amended scope authority');
  const amended = board(root, {id: QUEST_ID});
  assert.equal(amended.review.applicability, REVIEW_APPLICABILITY.STALE_AFTER_ASSIGNMENT);
  assert.deepEqual(amended.assignment.paths, [SRC_FILE, DOC_FILE]);

  approve(root);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: 'post-review attempt'});
  const afterAttempt = board(root, {id: QUEST_ID});
  assert.equal(afterAttempt.review.applicability, REVIEW_APPLICABILITY.STALE_AFTER_ATTEMPT);
  assert.equal(afterAttempt.review.newerThanLastAttempt, false);

  note(root, {id: QUEST_ID, type: ENTRY_TYPE.VERIFICATION, text: 'needs repair',
    verifier: VERIFIER, verdict: VERDICT.REJECT});
  assert.equal(board(root, {id: QUEST_ID}).review.applicability, REVIEW_APPLICABILITY.REJECTED);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: 'repair after reject'});
  assert.equal(board(root, {id: QUEST_ID}).review.applicability,
    REVIEW_APPLICABILITY.ATTEMPT_AFTER_REJECTION);

  assign(root, [SRC_FILE, 'test/', 'test-output/'], 'full scope for prepared check');
  refreshMetadata(root);
  approve(root);
  const landed = land(root, {id: QUEST_ID});
  const prepared = board(root, {id: QUEST_ID});
  assert.equal(prepared.status, QUEST_STATUS.PREPARED);
  assert.equal(prepared.review.applicability, REVIEW_APPLICABILITY.PREPARED_CANDIDATE);
  assert.equal(prepared.prepared.contentDigest, prepared.review.candidateDigest);
  assert.equal(prepared.recordedBase.source, 'prepared');
  assert.match(landed.commit, /^[0-9a-f]{40}$/u);
});

test('board --id rejects missing, unsafe or unknown IDs without whole-board fallback', (t) => {
  const root = repo(t);
  for (const badId of ['', '   ', true, undefined, '../escape', 'a/b', ' demo', 'UPPER']) {
    refuses(() => board(root, {id: badId}), /--id <quest> is required|invalid quest id/u);
  }
  refuses(() => board(root, {id: 'unknown-quest'}), /no quest unknown-quest/u);

  for (const argv of [
    ['board', '--id'],
    ['board', '--id', '--json'],
    ['board', '--id', '../escape'],
    ['board', '--id', 'unknown-quest', '--json'],
  ]) {
    const run = captureMain(t, argv, root);
    assert.equal(run.code, 1, `expected refusal for ${argv.join(' ')}`);
    assert.equal(run.stdout, '', `must not fall back to whole board for ${argv.join(' ')}`);
    assert.match(run.stderr, /--id <quest> is required|invalid quest id|no quest/u);
  }
});
