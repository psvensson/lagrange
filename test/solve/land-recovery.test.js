// A3 landing log-recovery witnesses: concurrent appends after logBefore +
// commit refusal, post-commit result-read failure (persistent & transient),
// stranded uncommitted prepared reconciliation on retry, and per-quest log lock.

import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {
  CURRENT_RECORD_VERSION, ENTRY_TYPE, NEXT_OWNER, QUEST_STATUS,
} from '../../scripts/solve/schema.js';
import {questState, readLog} from '../../scripts/solve/store.js';
import {board, land, note, probe, start} from '../../scripts/solve/commands.js';
import {withQuestLogLock} from '../../scripts/solve/landing-lock.js';
import {questLogOffences} from '../../scripts/checks/check-quest-log-append-only.js';
import {
  DOC_FILE, QUEST_ID, TEXT, approve, git, goGreen, refuses, repo, write,
} from './land-fixture.js';

function prepareLandableRepo(t, {withPreCommitHook = true} = {}) {
  const root = repo(t, {legacy: true});
  if (withPreCommitHook) {
    write(root, '.githooks/pre-commit', '#!/bin/sh\nexit 0\n');
    fs.chmodSync(path.join(root, '.githooks/pre-commit'), 0o755);
    git(root, ['add', '.githooks/pre-commit']);
    git(root, ['commit', '-q', '-m', 'add noop pre-commit hook']);
  }
  start(root, {id: QUEST_ID});
  goGreen(root);
  write(root, DOC_FILE, TEXT);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: 'ready to land'});
  approve(root);
  return root;
}

function installPrepareCommitMsgHook(root, body) {
  const hook = path.join(root, '.git/hooks/prepare-commit-msg');
  fs.mkdirSync(path.dirname(hook), {recursive: true});
  fs.writeFileSync(hook, `#!/bin/sh\n${body}\n`, {mode: 0o755});
  return hook;
}

test('A3 case 1a: concurrent blocked hold appended during refused commit survives at exact position, voids provisional prepared, and blocks retry until resolved', (t) => {
  const root = prepareLandableRepo(t);
  const headBefore = git(root, ['rev-parse', 'HEAD']).trim();
  const countBefore = readLog(root, QUEST_ID).length;
  const logRel = `solve/quests/${QUEST_ID}/log.ndjson`;
  const concurrentEntry = {
    ts: '2026-12-29T12:00:00.000Z',
    type: ENTRY_TYPE.TERMINAL,
    status: QUEST_STATUS.BLOCKED,
    nextOwner: NEXT_OWNER.AUTHORIZATION,
    text: 'concurrent hold arrived during git commit',
  };
  const hook = installPrepareCommitMsgHook(root,
    `printf '%s\\n' ${JSON.stringify(JSON.stringify(concurrentEntry))} >> ${logRel}\nexit 1`);

  refuses(() => land(root, {id: QUEST_ID}), /later log entries were preserved.*blocked/u);
  assert.equal(git(root, ['rev-parse', 'HEAD']).trim(), headBefore, 'HEAD unchanged');
  assert.equal(git(root, ['diff', '--cached', '--name-only']).trim(), '', 'index restored');

  const logAfter = readLog(root, QUEST_ID);
  assert.equal(logAfter.length, countBefore + 3,
    'provisional prepared + concurrent blocked hold + preparedVoided all retained append-only');
  assert.ok(logAfter[countBefore].prepared, 'provisional prepared retained at its original index');
  assert.equal(logAfter[countBefore + 1].text, concurrentEntry.text,
    'concurrent hold preserved at exact index without renumbering');
  assert.ok(logAfter[countBefore + 2].preparedVoided, 'explicit preparedVoided appended');

  const detail = board(root, {id: QUEST_ID});
  assert.equal(detail.status, QUEST_STATUS.BLOCKED);
  assert.equal(detail.prepared, null);
  assert.notEqual(detail.recordedBase.source, 'prepared', 'voided prepared not reported as base');
  assert.equal(detail.uncertain, false);
  const holdRef = detail.hold.ref;
  assert.match(holdRef, new RegExp(`^${QUEST_ID}:hold:${countBefore + 2}:[0-9a-f]{8}$`, 'u'));

  // Retry refuses on the preserved hold; removing hook + resolving hold lets land succeed cleanly.
  fs.unlinkSync(hook);
  refuses(() => land(root, {id: QUEST_ID}), /blocked/u);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING, text: 'hold cleared',
    holdResolution: {holdRef, basis: 'owner-authorization'}});
  const landed = land(root, {id: QUEST_ID});
  assert.match(landed.commit, /^[0-9a-f]{40}$/u);
  assert.equal(probe(root, {id: QUEST_ID}).status, QUEST_STATUS.PREPARED);
  assert.equal(readLog(root, QUEST_ID).filter((e) => e.prepared).length, 2,
    'original voided provisional + single committed preparation');
});

test('A3 case 1b-d: concurrent finding preserves & retries; concurrent terminal avoids post-terminal void; concurrent attempt avoids orphan void', (t) => {
  // 1b: harmless concurrent finding survives, preparedVoided lets retry land cleanly
  const findingRoot = prepareLandableRepo(t);
  const logRel = `solve/quests/${QUEST_ID}/log.ndjson`;
  const findingHook = installPrepareCommitMsgHook(findingRoot,
    `printf '%s\\n' ${JSON.stringify(JSON.stringify({
      ts: '2026-12-29T12:01:00.000Z', recordVersion: CURRENT_RECORD_VERSION,
      type: ENTRY_TYPE.FINDING, text: 'concurrent benign note',
    }))} >> ${logRel}\nexit 1`);
  refuses(() => land(findingRoot, {id: QUEST_ID}), /later log entries were preserved.*open/u);
  assert.ok(readLog(findingRoot, QUEST_ID).some((e) => e.text === 'concurrent benign note'));
  fs.unlinkSync(findingHook);
  const landed = land(findingRoot, {id: QUEST_ID});
  assert.match(landed.commit, /^[0-9a-f]{40}$/u);
  assert.equal(probe(findingRoot, {id: QUEST_ID}).status, QUEST_STATUS.PREPARED);

  // 1c: concurrent terminal exhausted during commit refusal must NOT append post-terminal preparedVoided
  const termRoot = prepareLandableRepo(t);
  installPrepareCommitMsgHook(termRoot,
    `printf '%s\\n' ${JSON.stringify(JSON.stringify({
      ts: '2026-12-29T12:02:00.000Z', recordVersion: CURRENT_RECORD_VERSION,
      type: ENTRY_TYPE.TERMINAL, status: QUEST_STATUS.EXHAUSTED, text: 'closed concurrently',
    }))} >> ${logRel}\nexit 1`);
  refuses(() => land(termRoot, {id: QUEST_ID}), /later log entries were preserved.*exhausted/u);
  const termLog = readLog(termRoot, QUEST_ID);
  assert.equal(termLog.at(-1).status, QUEST_STATUS.EXHAUSTED, 'no post-terminal preparedVoided');
  const termState = questState(termLog, {questId: QUEST_ID});
  assert.equal(termState.status, QUEST_STATUS.EXHAUSTED);
  assert.equal(termState.uncertain, false);

  // 1d: concurrent attempt during commit refusal already clears prepared -> no orphan preparedVoided
  const attRoot = prepareLandableRepo(t);
  installPrepareCommitMsgHook(attRoot,
    `printf '%s\\n' ${JSON.stringify(JSON.stringify({
      ts: '2026-12-29T12:03:00.000Z', recordVersion: CURRENT_RECORD_VERSION,
      type: ENTRY_TYPE.ATTEMPT, text: 'concurrent attempt',
    }))} >> ${logRel}\nexit 1`);
  refuses(() => land(attRoot, {id: QUEST_ID}), /later log entries were preserved.*open/u);
  const attLog = readLog(attRoot, QUEST_ID);
  assert.equal(attLog.some((e) => e.preparedVoided !== undefined), false, 'no orphan preparedVoided');
  assert.equal(questState(attLog, {questId: QUEST_ID}).prepared, null);
});

test('A3 case 2: commit success followed by persistent or transient headSha read failure never truncates log or reverts index', (t) => {
  const realGit = execFileSync('which', ['git'], {encoding: 'utf8'}).trim();

  // 2a: persistent headSha failure after git commit -> uncertain refusal, zero truncation/revert, retry avoids double preparation
  const root1 = prepareLandableRepo(t);
  const headBefore1 = git(root1, ['rev-parse', 'HEAD']).trim();
  const bin1 = fs.mkdtempSync(path.join(os.tmpdir(), 'a3-git-persist-'));
  t.after(() => fs.rmSync(bin1, {recursive: true, force: true}));
  const marker1 = path.join(bin1, 'committed');
  fs.writeFileSync(path.join(bin1, 'git'), [
    '#!/bin/sh',
    'if [ "$1" = "commit" ] || [ "$2" = "commit" ]; then',
    `  ${JSON.stringify(realGit)} "$@"`,
    '  rc=$?',
    `  touch ${JSON.stringify(marker1)}`,
    '  exit $rc',
    'fi',
    `if [ -f ${JSON.stringify(marker1)} ] && [ "$1" = "rev-parse" ] && [ "$2" = "--verify" ] && [ "$3" = "HEAD^{commit}" ]; then`,
    '  echo "simulated persistent headSha failure" >&2',
    '  exit 1',
    'fi',
    `exec ${JSON.stringify(realGit)} "$@"`,
  ].join('\n'), {mode: 0o755});
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin1}${path.delimiter}${savedPath}`;
  try {
    refuses(() => land(root1, {id: QUEST_ID}), /commit outcome is uncertain/u);
  } finally {
    process.env.PATH = savedPath;
  }
  const headAfter1 = git(root1, ['rev-parse', 'HEAD']).trim();
  assert.notEqual(headAfter1, headBefore1, 'commit actually landed on HEAD');
  const committedLog1 = git(root1, ['show', `HEAD:solve/quests/${QUEST_ID}/log.ndjson`]);
  const workingLog1 = fs.readFileSync(path.join(root1, `solve/quests/${QUEST_ID}/log.ndjson`), 'utf8');
  assert.equal(workingLog1, committedLog1, 'working log NOT truncated relative to HEAD');
  assert.equal(git(root1, ['status', '--porcelain']).trim(), '', 'index NOT reverted');
  assert.deepEqual(questLogOffences({root: root1, base: headBefore1}), [],
    'append-only audit clean');
  // Retry after git recovers sees committed prepared and avoids double preparation
  refuses(() => land(root1, {id: QUEST_ID}), /not activated/u);
  assert.equal(git(root1, ['rev-parse', 'HEAD']).trim(), headAfter1);

  // 2b: transient single headSha failure -> reconciles committed HEAD directly
  const root2 = prepareLandableRepo(t);
  const headBefore2 = git(root2, ['rev-parse', 'HEAD']).trim();
  const bin2 = fs.mkdtempSync(path.join(os.tmpdir(), 'a3-git-transient-'));
  t.after(() => fs.rmSync(bin2, {recursive: true, force: true}));
  const marker2 = path.join(bin2, 'committed');
  const failedOnce2 = path.join(bin2, 'failed-once');
  fs.writeFileSync(path.join(bin2, 'git'), [
    '#!/bin/sh',
    'if [ "$1" = "commit" ] || [ "$2" = "commit" ]; then',
    `  ${JSON.stringify(realGit)} "$@"`,
    '  rc=$?',
    `  touch ${JSON.stringify(marker2)}`,
    '  exit $rc',
    'fi',
    `if [ -f ${JSON.stringify(marker2)} ] && [ ! -f ${JSON.stringify(failedOnce2)} ] && [ "$1" = "rev-parse" ] && [ "$2" = "--verify" ] && [ "$3" = "HEAD^{commit}" ]; then`,
    `  touch ${JSON.stringify(failedOnce2)}`,
    '  echo "simulated transient headSha failure" >&2',
    '  exit 1',
    'fi',
    `exec ${JSON.stringify(realGit)} "$@"`,
  ].join('\n'), {mode: 0o755});
  process.env.PATH = `${bin2}${path.delimiter}${savedPath}`;
  let reconciled;
  try {
    reconciled = land(root2, {id: QUEST_ID});
  } finally {
    process.env.PATH = savedPath;
  }
  assert.equal(reconciled.phase, QUEST_STATUS.PREPARED);
  assert.notEqual(reconciled.commit, headBefore2);
  assert.equal(reconciled.commit, git(root2, ['rev-parse', 'HEAD']).trim());
  assert.equal(git(root2, ['status', '--porcelain']).trim(), '');
});

test('A3 case 3: retry reconciles stranded uncommitted prepared (even after HEAD advances or beneath a hold) without nesting locks', (t) => {
  const root = prepareLandableRepo(t);
  const head1 = git(root, ['rev-parse', 'HEAD']).trim();
  const logFile = path.join(root, `solve/quests/${QUEST_ID}/log.ndjson`);
  // Simulate stranded uncommitted prepared entry in working log
  fs.appendFileSync(logFile, `${JSON.stringify({
    ts: '2026-12-29T12:05:00.000Z',
    recordVersion: CURRENT_RECORD_VERSION,
    type: ENTRY_TYPE.FINDING,
    text: 'prepared: stranded provisional',
    prepared: {
      parent: head1,
      contentDigest: 'a'.repeat(64),
      contentIdentity: 'b'.repeat(64),
      reviewedBy: 'subagent:v1',
      pathCount: 1,
      paths: [DOC_FILE],
    },
  })}\n`);
  // Advance HEAD with an unrelated commit so HEAD !== prepared.parent
  write(root, 'unrelated.txt', 'advance head\n');
  git(root, ['add', 'unrelated.txt']);
  git(root, ['commit', '-q', '-m', 'unrelated commit']);
  // Re-approve against new HEAD
  approve(root);
  // Retrying land reconciles the stranded uncommitted prepared via preparedVoided (since approve followed it) and lands cleanly!
  const landed = land(root, {id: QUEST_ID});
  assert.equal(landed.phase, QUEST_STATUS.PREPARED);
  assert.match(landed.commit, /^[0-9a-f]{40}$/u);
  assert.ok(readLog(root, QUEST_ID).some((e) => e.preparedVoided !== undefined));

  // Subcase 3b: stranded uncommitted prepared beneath a blocked hold -> reconciles stranded prepared and refuses on hold
  const heldRoot = prepareLandableRepo(t);
  const heldHead = git(heldRoot, ['rev-parse', 'HEAD']).trim();
  fs.appendFileSync(path.join(heldRoot, `solve/quests/${QUEST_ID}/log.ndjson`), `${JSON.stringify({
    ts: '2026-12-29T12:06:00.000Z',
    recordVersion: CURRENT_RECORD_VERSION,
    type: ENTRY_TYPE.FINDING,
    text: 'prepared: stranded under hold',
    prepared: {
      parent: heldHead,
      contentDigest: 'c'.repeat(64),
      contentIdentity: 'd'.repeat(64),
      reviewedBy: 'subagent:v1',
      pathCount: 1,
      paths: [DOC_FILE],
    },
  })}\n`);
  const hold = note(heldRoot, {id: QUEST_ID, type: ENTRY_TYPE.TERMINAL,
    status: QUEST_STATUS.BLOCKED, nextOwner: NEXT_OWNER.AUTHORIZATION,
    text: 'blocked on top of stranded prepared'});
  refuses(() => land(heldRoot, {id: QUEST_ID}), /blocked/u);
  const heldDetail = board(heldRoot, {id: QUEST_ID});
  assert.equal(heldDetail.status, QUEST_STATUS.BLOCKED);
  assert.equal(heldDetail.hold.ref, hold.holdRef);
  assert.equal(heldDetail.prepared, null, 'stranded uncommitted prepared reconciled beneath hold');

  // Subcase 3c (BLOCKER-1): uncertain log (unsupported recordVersion 4) with stranded uncommitted
  // prepared MUST NOT be mutated or truncated by land() before assertLogCertain refuses!
  for (const order of ['prepared-then-v4', 'v4-then-prepared']) {
    const uncRoot = prepareLandableRepo(t);
    const uncHead = git(uncRoot, ['rev-parse', 'HEAD']).trim();
    const uncLogPath = path.join(uncRoot, `solve/quests/${QUEST_ID}/log.ndjson`);
    const strandedPrepared = JSON.stringify({
      ts: '2026-12-29T12:07:00.000Z',
      recordVersion: CURRENT_RECORD_VERSION,
      type: ENTRY_TYPE.FINDING,
      text: 'prepared: stranded under uncertainty',
      prepared: {
        parent: uncHead,
        contentDigest: 'e'.repeat(64),
        contentIdentity: 'f'.repeat(64),
        reviewedBy: 'subagent:v1',
        pathCount: 1,
        paths: [DOC_FILE],
      },
    });
    const futureV4 = JSON.stringify({
      ts: '2026-12-29T12:08:00.000Z',
      recordVersion: 4,
      type: ENTRY_TYPE.FINDING,
      text: 'future v4 semantics',
    });
    const appended = order === 'prepared-then-v4' ?
      `${strandedPrepared}\n${futureV4}\n` : `${futureV4}\n${strandedPrepared}\n`;
    fs.appendFileSync(uncLogPath, appended);
    const exactBefore = fs.readFileSync(uncLogPath);
    refuses(() => land(uncRoot, {id: QUEST_ID}), /uncertainty/u);
    assert.ok(fs.readFileSync(uncLogPath).equals(exactBefore),
      `land must not mutate or truncate uncertain log (${order})`);
  }
});

test('A3 case 4: withQuestLogLock rejects unsafe quest ids and surfaces timeout cleanly', (t) => {
  const root = repo(t);
  assert.throws(() => withQuestLogLock(root, '../escape', () => null), /invalid quest id/u);
  assert.throws(() => withQuestLogLock(root, 'UPPER', () => null), /invalid quest id/u);
  assert.throws(() => withQuestLogLock(root, 'a'.repeat(122), () => null), /invalid quest id/u);
  assert.equal(withQuestLogLock(root, 'ab-', () => 'ok'), 'ok');
  assert.equal(withQuestLogLock(root, 'a'.repeat(121), () => 'ok'), 'ok');
  withQuestLogLock(root, QUEST_ID, () => {
    assert.throws(
      () => withQuestLogLock(root, QUEST_ID, () => null, {lockTimeoutMs: 30, lockPollMs: 10}),
      /quest log lock.*busy/u,
    );
  });
});
