// Part B witnesses: opt-in bounded single-quest resumption view (`board --id --resume`),
// B2 active-epic Current work anchors, and committed-only `lagrange-quest-handoff/v1`
// JSON export + strict validator (`board --id --handoff --json`).

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';

import {
  CURRENT_RECORD_VERSION, ENTRY_TYPE, FINDING_KIND, NEXT_OWNER, PROBE,
  QUEST_SCHEMA, QUEST_STATUS, THEORY_STATUS, VERDICT,
} from '../../scripts/solve/schema.js';
import {board, land, note, start} from '../../scripts/solve/commands.js';
import {
  ANCHOR_STATUS, APPLICABILITY, DRIFT_STATUS, MAX_RESUME_BYTES, QUEST_RESUME_VIEW,
} from '../../scripts/solve/board-resume.js';
import {
  HANDOFF_KEYS, HANDOFF_MAX_UTF8_BYTES, HANDOFF_PROTOCOL, HANDOFF_PUBLICATION,
  HANDOFF_REPOSITORY, exportCommittedQuestHandoff, parseStrictJsonNoDuplicateKeys,
  validateQuestHandoffJson,
} from '../../scripts/solve/board-handoff.js';
import {main} from '../../scripts/solve.js';
import {
  DOC_FILE, EPIC_ID, GATED_FILE, ORACLE, QUEST_ID, TEXT, approve, assign, git,
  goGreen, refuses, repo, write,
} from './land-fixture.js';

const SOLVE_BIN = fileURLToPath(new URL('../../scripts/solve.js', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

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

function runFreshSolve(root, argv) {
  const args = root === REPO_ROOT ?
    [SOLVE_BIN, ...argv] :
    ['--input-type=module', '-e',
      `import {main} from ${JSON.stringify(SOLVE_BIN)}; ` +
      `process.exitCode = main(${JSON.stringify(argv)}, ${JSON.stringify(root)});`];
  const res = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: 'utf8',
  });
  return {code: res.status, stdout: res.stdout || '', stderr: res.stderr || ''};
}

function sha256Of(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function commitAll(root, msg) {
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', msg]);
  return git(root, ['rev-parse', 'HEAD']).trim();
}

test('B1 --resume stays bounded on synthetic long histories, preserves critical constraints/hold/scope, skips unrelated corrupt quests, and separates evidence from claims', (t) => {
  const root = repo(t, {legacy: true});
  // Long epic with code fence containing fake heading + subsection under ## Current work
  const longEpicBody = [
    '# Demo Epic',
    '',
    '## Current work',
    '',
    '### Current work — 2026-12-02',
    '',
    '```markdown',
    '## Not a real heading inside fence',
    '```',
    '',
    `Summary detail ${'alpha '.repeat(300)}`,
    '',
    '## Decision log',
    '',
    'Should not be extracted into Current work.',
  ].join('\n');
  write(root, `solve/epics/${EPIC_ID}.md`, [
    '---', `id: ${EPIC_ID}`, 'status: open', 'proof: deterministic', 'legacy: true',
    'quests:', `  - ${QUEST_ID}`, 'authorizes:', '  - docs/**', '---', '', longEpicBody,
  ].join('\n'));
  write(root, `solve/quests/${QUEST_ID}/quest.json`, JSON.stringify({
    schema: QUEST_SCHEMA,
    id: QUEST_ID,
    statement: 'Keep resumption bounded while preserving every constraint and hold.',
    epic: EPIC_ID,
    doneWhen: {probe: PROBE.ORACLE, args: {file: ORACLE}},
    constraints: [
      {id: 'keep-hold-visible', statement: 'Active hold and ref survive truncation.'},
      {id: 'keep-scope-visible', statement: 'Package assignment survives truncation.'},
    ],
  }));
  commitAll(root, 'seed long epic and constrained quest');
  start(root, {id: QUEST_ID});
  assign(root, ['docs/'], 'bounded test authority');

  // Deliberately corrupt unrelated quest must NEVER break targeted --resume
  write(root, 'solve/quests/corrupt-unrelated/quest.json', '{broken json');
  write(root, 'solve/quests/corrupt-unrelated/log.ndjson', '{broken log\n');

  // Synthetic long history (150+ entries including superseded/falsified/ruled-out/evidence)
  const logPath = path.join(root, `solve/quests/${QUEST_ID}/log.ndjson`);
  const extraLines = [];
  for (let index = 0; index < 45; index += 1) {
    extraLines.push(JSON.stringify({
      ts: `2026-12-29T10:${String(index % 60).padStart(2, '0')}:00.000Z`,
      recordVersion: CURRENT_RECORD_VERSION,
      type: ENTRY_TYPE.FINDING,
      kind: FINDING_KIND.THEORY,
      status: index % 3 === 0 ? THEORY_STATUS.FALSIFIED :
        index % 3 === 1 ? THEORY_STATUS.SUPERSEDED : THEORY_STATUS.ACTIVE,
      evidence: `sha256:${String(index).padStart(64, '0')}`,
      text: `Hypothesis ${index}: ${'detail '.repeat(40)}`,
    }));
    extraLines.push(JSON.stringify({
      ts: `2026-12-29T11:${String(index % 60).padStart(2, '0')}:00.000Z`,
      recordVersion: CURRENT_RECORD_VERSION,
      type: ENTRY_TYPE.FINDING,
      kind: FINDING_KIND.RULED_OUT,
      text: `Ruled out approach ${index}: ${'reason '.repeat(40)}`,
    }));
    extraLines.push(JSON.stringify({
      ts: `2026-12-29T12:${String(index % 60).padStart(2, '0')}:00.000Z`,
      recordVersion: CURRENT_RECORD_VERSION,
      type: ENTRY_TYPE.FINDING,
      kind: FINDING_KIND.EVIDENCE,
      evidence: `sha256:${String(index + 100).padStart(64, '0')}`,
      asset: `${QUEST_ID}--artifact-${index}.json`,
      bytes: 1234 + index,
      text: `Evidence upload ${index}: ${'obs '.repeat(40)}`,
    }));
  }
  fs.appendFileSync(logPath, `${extraLines.join('\n')}\n`);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING, kind: FINDING_KIND.DECISION,
    text: 'Next experiment: run focused isolation witness on clean base.'});
  const held = note(root, {id: QUEST_ID, type: ENTRY_TYPE.TERMINAL,
    status: QUEST_STATUS.BLOCKED, nextOwner: NEXT_OWNER.AUTHORIZATION,
    text: 'awaiting operator confirmation before widening'});

  const readdirSpy = t.mock.method(fs, 'readdirSync');
  let resumeJson;
  let resumeHuman;
  try {
    resumeJson = captureMain(t, ['board', '--id', QUEST_ID, '--resume', '--json'], root);
    resumeHuman = captureMain(t, ['board', '--id', QUEST_ID, '--resume'], root);
  } finally {
    readdirSpy.mock.restore();
  }
  assert.equal(readdirSpy.mock.callCount(), 0, '--resume never scans solve/quests');
  assert.equal(resumeJson.code, 0);
  assert.equal(resumeHuman.code, 0);
  const parsed = JSON.parse(resumeJson.stdout);
  const compactBytes = Buffer.byteLength(JSON.stringify(parsed), 'utf8');
  assert.ok(compactBytes <= MAX_RESUME_BYTES,
    `bounded payload (${compactBytes} B <= ${MAX_RESUME_BYTES} B)`);
  assert.equal(parsed.omissions.actualBytes, compactBytes,
    'omissions.actualBytes converges to exact serialized UTF-8 byte length');
  assert.equal(parsed.view, QUEST_RESUME_VIEW);

  // Critical invariants preserved even under truncation: claim, constraints, scope, hold+ref, review, unresolvedWork
  assert.equal(parsed.claim.constraints.length, 2, 'zero missing constraints under truncation');
  assert.deepEqual(parsed.assignment.paths, ['docs/']);
  assert.equal(parsed.hold.ref, held.holdRef);
  assert.equal(parsed.hold.nextOwner, NEXT_OWNER.AUTHORIZATION);
  assert.equal(parsed.claimSeparation.service, 'unassessed');
  assert.equal(parsed.claimSeparation.publication, 'unassessed');
  assert.equal(parsed.claimSeparation.release, 'unassessed');
  assert.equal(parsed.activeExecution.run, null);
  assert.equal(parsed.activeExecution.observer, null);
  assert.ok(parsed.unresolvedWork.some((item) => item.includes(held.holdRef)));
  assert.equal(parsed.originalEvidence.declaredProofInputs[0].source, 'declared-proof-input');
  assert.equal(parsed.originalEvidence.recordedUploads[0].source, 'evidence-upload');
  assert.equal(parsed.hypotheses.falsified[0].source, 'recorded-claim');
  assert.ok(parsed.omissions.totalLogEntries > 130);
  assert.ok(parsed.hypotheses.omittedFalsified > 0);
  assert.ok(parsed.ruledOut.omittedCount > 0);
  assert.equal(parsed.nextExperiment.text, 'run focused isolation witness on clean base.');

  // Fence-aware epic Current work extraction includes subsection and omits Decision log
  assert.equal(parsed.epicSummary.anchorStatus, ANCHOR_STATUS.EXACT);
  assert.equal(parsed.epicSummary.anchorPointer, `solve/epics/${EPIC_ID}.md#current-work`);
  assert.match(parsed.epicSummary.excerpt, /### Current work — 2026-12-02/u);
  assert.doesNotMatch(parsed.epicSummary.excerpt, /Should not be extracted/u);
  assert.equal(parsed.epicSummary.truncated, true);
  assert.match(resumeHuman.stdout, new RegExp(`ref=${held.holdRef}`, 'u'));
  assert.match(resumeHuman.stdout, /ruled-out/u);
});

test('B1 fresh reader after restart avoids disproved experiment on unchanged inputs yet revisits after relevant input changes', (t) => {
  const root = repo(t, {legacy: true});
  start(root, {id: QUEST_ID});
  commitAll(root, 'commit sealed quest');
  assign(root, ['docs/'], 'test auth');
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING, kind: FINDING_KIND.THEORY,
    status: THEORY_STATUS.FALSIFIED,
    text: 'Hypothesis H1 (timeout causes flake): falsified on clean base with deterministic replay.'});
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING, kind: FINDING_KIND.RULED_OUT,
    text: 'Ruled out R1: raising timeout did not change failure mode.'});

  // Fresh process #1 (after restart on unchanged inputs -> unchanged-inputs)
  const beforeRestart = runFreshSolve(root, ['board', '--id', QUEST_ID, '--resume', '--json']);
  assert.equal(beforeRestart.code, 0, beforeRestart.stderr);
  const view1 = JSON.parse(beforeRestart.stdout);
  assert.equal(view1.ownerDrift.status, DRIFT_STATUS.CURRENT);
  assert.equal(view1.hypotheses.falsified[0].applicability, APPLICABILITY.UNCHANGED_INPUTS);
  assert.equal(view1.ruledOut.items[0].applicability, APPLICABILITY.UNCHANGED_INPUTS);
  assert.ok(view1.hypotheses.falsified[0].reconsiderWhen);

  // Working-tree relevant input change flips applicability conservatively
  write(root, DOC_FILE, 'relevant input changed\n');
  const afterDirty = runFreshSolve(root, ['board', '--id', QUEST_ID, '--resume', '--json']);
  assert.equal(afterDirty.code, 0, afterDirty.stderr);
  const viewDirty = JSON.parse(afterDirty.stdout);
  assert.equal(viewDirty.hypotheses.falsified[0].applicability,
    APPLICABILITY.RECHECK_INPUTS_CHANGED);
  assert.equal(viewDirty.ruledOut.items[0].applicability, APPLICABILITY.RECHECK_INPUTS_CHANGED);

  // Committing that change also surfaces ownerDrift against recorded base
  commitAll(root, 'change relevant input under docs/');
  const afterChange = runFreshSolve(root, ['board', '--id', QUEST_ID, '--resume', '--json']);
  assert.equal(afterChange.code, 0, afterChange.stderr);
  const view2 = JSON.parse(afterChange.stdout);
  assert.equal(view2.ownerDrift.status, DRIFT_STATUS.DRIFTED);
  assert.deepEqual(view2.ownerDrift.relevantChangedPaths, [DOC_FILE]);
  assert.equal(view2.hypotheses.falsified[0].applicability, APPLICABILITY.RECHECK_INPUTS_CHANGED);
  assert.equal(view2.ruledOut.items[0].applicability, APPLICABILITY.RECHECK_INPUTS_CHANGED);

  // Later verification recorded at the newer commit MUST NOT mask post-finding drift
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.VERIFICATION, verifier: 'subagent:check',
    verdict: VERDICT.REJECT, text: 'reject at newer commit'});
  const afterLaterVer = board(root, {id: QUEST_ID, resume: true});
  assert.equal(afterLaterVer.ownerDrift.status, DRIFT_STATUS.CURRENT);
  assert.equal(afterLaterVer.hypotheses.falsified[0].applicability,
    APPLICABILITY.RECHECK_INPUTS_CHANGED,
    'verification at newer commit never restores unchanged-inputs for earlier finding');
  assert.equal(afterLaterVer.ruledOut.items[0].applicability,
    APPLICABILITY.RECHECK_INPUTS_CHANGED);

  // Uncertain/corrupt log MUST NOT label negative findings as unchanged-inputs
  const rootUnc = repo(t, {legacy: true});
  start(rootUnc, {id: QUEST_ID});
  commitAll(rootUnc, 'commit sealed quest for uncertainty witness');
  assign(rootUnc, ['docs/'], 'test auth');
  note(rootUnc, {id: QUEST_ID, type: ENTRY_TYPE.FINDING, kind: FINDING_KIND.THEORY,
    status: THEORY_STATUS.FALSIFIED, text: 'H-unc falsified'});
  fs.appendFileSync(path.join(rootUnc, `solve/quests/${QUEST_ID}/log.ndjson`), '{corrupt json\n');
  const uncView = board(rootUnc, {id: QUEST_ID, resume: true});
  assert.equal(uncView.uncertain, true);
  assert.equal(uncView.hypotheses.falsified[0].applicability,
    APPLICABILITY.RECHECK_INPUTS_CHANGED,
    'uncertain log conservatively forces recheck-inputs-changed');
});

test('B1 --resume enforces <= 16384 B under large candidates without falsely marking untouched short epic excerpts truncated', (t) => {
  const root = repo(t, {legacy: true});
  write(root, `solve/epics/${EPIC_ID}.md`, [
    '---', `id: ${EPIC_ID}`, 'status: open', 'proof: deterministic', 'legacy: true',
    'quests:', `  - ${QUEST_ID}`, 'authorizes:', '  - docs/**', '---', '',
    '# Stress Epic', '', '## Current work', '', 'Short excerpt of 30 chars.',
  ].join('\n'));
  write(root, `solve/quests/${QUEST_ID}/quest.json`, JSON.stringify({
    schema: QUEST_SCHEMA,
    id: QUEST_ID,
    epic: EPIC_ID,
    statement: 'Keep stress candidate strictly under 16KB.',
    doneWhen: {probe: PROBE.ORACLE, args: {file: ORACLE}},
    constraints: [{id: 'c1', statement: 'Must stay visible under budget pressure.'}],
  }));
  commitAll(root, 'seed stress epic');
  start(root, {id: QUEST_ID});

  // Case A: budget trims arrays, leaving short 26-char epic excerpt untouched (truncated=false)
  assign(root, ['docs/'], 'short-excerpt test');
  const lp = path.join(root, `solve/quests/${QUEST_ID}/log.ndjson`);
  const bulk = [];
  for (let idx = 0; idx < 30; idx += 1) {
    bulk.push(JSON.stringify({
      ts: '2026-12-29T10:00:00.000Z',
      recordVersion: CURRENT_RECORD_VERSION,
      type: ENTRY_TYPE.FINDING,
      kind: FINDING_KIND.EVIDENCE,
      asset: `a-${idx}.json`,
      text: `Observation ${idx}: ${'x'.repeat(220)}`,
    }));
  }
  fs.appendFileSync(lp, `${bulk.join('\n')}\n`);
  const shortRes = board(root, {id: QUEST_ID, resume: true});
  const shortBytes = Buffer.byteLength(JSON.stringify(shortRes), 'utf8');
  assert.ok(shortBytes <= MAX_RESUME_BYTES);
  assert.equal(shortRes.omissions.actualBytes, shortBytes);
  assert.equal(shortRes.epicSummary.excerpt, 'Short excerpt of 30 chars.');
  assert.equal(shortRes.epicSummary.truncated, false);
  assert.equal(shortRes.epicSummary.omittedChars, 0);

  // Case B: extreme stress (400 assigned paths + 25 dirty outside paths + 8KB attempt text)
  const manyPaths = Array.from({length: 400}, (_, idx) =>
    `docs/assigned/very-long-subsystem-dir-${idx}/nested-component-file-${idx}.md`);
  assign(root, manyPaths, 'stress-assignment');
  for (let idx = 0; idx < 25; idx += 1) {
    write(root, `outside/extra-${idx}.txt`, 'dirty\n');
  }
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: `Attempt: ${'y'.repeat(8192)}`});
  const held = note(root, {id: QUEST_ID, type: ENTRY_TYPE.TERMINAL,
    status: QUEST_STATUS.BLOCKED, nextOwner: NEXT_OWNER.JUDGMENT, text: 'stress hold'});
  const stress = board(root, {id: QUEST_ID, resume: true});
  const stressBytes = Buffer.byteLength(JSON.stringify(stress), 'utf8');
  assert.ok(stressBytes <= MAX_RESUME_BYTES,
    `stress payload (${stressBytes} B) must stay <= ${MAX_RESUME_BYTES} B`);
  assert.equal(stress.omissions.actualBytes, stressBytes);
  assert.equal(stress.claim.constraints.length, 1);
  assert.equal(stress.hold.ref, held.holdRef);
  assert.equal(stress.assignment.pathCount, 400);
  assert.ok(stress.assignment.omittedPaths > 0);
});

test('B1 handles standalone fixes, absent/dated epic anchors, unavailable receipts, and unknown bases accurately', (t) => {
  const root = repo(t, {assigned: false});
  // Dated epic heading without exact ## Current work
  write(root, `solve/epics/${EPIC_ID}.md`, [
    '---', `id: ${EPIC_ID}`, 'status: open', 'proof: deterministic', 'legacy: true',
    'quests:', `  - ${QUEST_ID}`, 'authorizes:', '  - docs/**', '---', '',
    '# Demo', '', '## Current work — 2026-11-01', '', 'Dated summary text.',
  ].join('\n'));
  fs.unlinkSync(path.join(root, ORACLE));
  const dated = board(root, {id: QUEST_ID, resume: true});
  assert.equal(dated.epicSummary.anchorStatus, ANCHOR_STATUS.DATED_OR_VARIANT);
  assert.match(dated.epicSummary.note, /exact ## Current work anchor is absent/u);
  assert.equal(dated.actualCandidate.proofInputs[0].status, 'missing');
  assert.equal(dated.ownerDrift.status, DRIFT_STATUS.UNKNOWN);

  // Standalone fix with unavailable receipt
  write(root, 'solve/quests/standalone-fix/quest.json', JSON.stringify({
    schema: QUEST_SCHEMA,
    id: 'standalone-fix',
    class: 'fix',
    statement: 'Standalone fix with missing receipt.',
    doneWhen: {probe: PROBE.TEST_RECEIPT, args: {
      file: 'solve/quests/standalone-fix/evidence/receipt.json',
      requiredReceipts: ['r1'],
    }},
  }));
  const fixView = board(root, {id: 'standalone-fix', resume: true});
  assert.equal(fixView.epicSummary, null);
  assert.equal(fixView.activeExecution.declaredReceipt.status, 'missing');
});

test('B2 Scenario B and apparatus-release-consolidation epics restore exact ## Current work anchor while preserving dated headings', () => {
  for (const [file, expectedSub] of [
    ['solve/epics/scenario-b-nested-query-scaleout.md', '### Current work — 2026-12-02'],
    ['solve/epics/apparatus-release-consolidation.md',
      '### Current work — integration and nightly qualification (2026-12-03)'],
  ]) {
    const content = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    assert.match(content, /^## Current work$/mu, `${file} restores exact ## Current work anchor`);
    assert.ok(content.includes(expectedSub), `${file} preserves dated subheading ${expectedSub}`);
  }
});

test('B3 --handoff --json exports exact committed lagrange-quest-handoff/v1 snapshot across statuses, excludes dirty work, and rejects malformed/wrong inputs', (t) => {
  const root = repo(t, {legacy: true});
  start(root, {id: QUEST_ID});
  goGreen(root);
  write(root, GATED_FILE, TEXT);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: 'a1'});
  approve(root);
  const landed = land(root, {id: QUEST_ID});

  // 1. Committed `prepared` quest
  const prepRun = captureMain(t, ['board', '--id', QUEST_ID, '--handoff', '--json'], root);
  assert.equal(prepRun.code, 0, prepRun.stderr);
  const prepCheck = validateQuestHandoffJson(prepRun.stdout);
  assert.equal(prepCheck.valid, true, prepCheck.problems.join('; '));
  assert.ok(prepCheck.byteLength <= HANDOFF_MAX_UTF8_BYTES);
  const prep = prepCheck.payload;
  assert.deepEqual(Object.keys(prep), [...HANDOFF_KEYS]);
  assert.equal(prep.protocol, HANDOFF_PROTOCOL);
  assert.equal(prep.repository, HANDOFF_REPOSITORY);
  assert.equal(prep.revision, landed.commit);
  assert.equal(prep.questId, QUEST_ID);
  assert.equal(prep.questSha256,
    sha256Of(git(root, ['show', `${landed.commit}:solve/quests/${QUEST_ID}/quest.json`])));
  assert.equal(prep.logSha256,
    sha256Of(git(root, ['show', `${landed.commit}:solve/quests/${QUEST_ID}/log.ndjson`])));
  assert.equal(prep.status, QUEST_STATUS.PREPARED);
  assert.match(prep.preparedDigest, /^[0-9a-f]{64}$/u);
  assert.equal(prep.nextOwner, null);
  assert.equal(prep.publication, HANDOFF_PUBLICATION);

  // 2. Dirty working-tree mutations MUST NOT leak into committed-only --handoff --json
  const holdDirty = note(root, {id: QUEST_ID, type: ENTRY_TYPE.TERMINAL,
    status: QUEST_STATUS.BLOCKED, nextOwner: NEXT_OWNER.AUTHORIZATION,
    text: 'uncommitted dirty hold'});
  write(root, 'solve/quests/corrupt-dirty/quest.json', '{bad');
  const afterDirty = runFreshSolve(root, ['board', '--id', QUEST_ID, '--handoff', '--json']);
  assert.equal(afterDirty.code, 0, afterDirty.stderr);
  assert.deepEqual(JSON.parse(afterDirty.stdout), prep,
    'dirty local hold and corrupt unrelated quest do not affect committed handoff snapshot');

  // 3. Once the hold on top of prepared IS committed, status=blocked AND preparedDigest coexists!
  const blockedCommit = commitAll(root, 'commit hold on top of prepared');
  const blockedExport = exportCommittedQuestHandoff(root, QUEST_ID);
  assert.equal(blockedExport.revision, blockedCommit);
  assert.equal(blockedExport.status, QUEST_STATUS.BLOCKED);
  assert.equal(blockedExport.preparedDigest, prep.preparedDigest,
    'preparedDigest coexists with blocked');
  assert.equal(blockedExport.nextOwner, NEXT_OWNER.AUTHORIZATION);
  assert.equal(blockedExport.publication, HANDOFF_PUBLICATION);
  assert.ok(holdDirty.holdRef);

  // 4. Committed 0-byte log.ndjson is valid open quest with real sha256("")
  write(root, 'solve/quests/empty-log/quest.json', JSON.stringify({
    schema: QUEST_SCHEMA, id: 'empty-log', class: 'fix', statement: 'empty log',
    doneWhen: {probe: PROBE.ORACLE, args: {file: ORACLE}},
  }));
  write(root, 'solve/quests/empty-log/log.ndjson', '');
  // Missing committed log.ndjson refuses
  write(root, 'solve/quests/no-log/quest.json', JSON.stringify({
    schema: QUEST_SCHEMA, id: 'no-log', class: 'fix', statement: 'no log',
    doneWhen: {probe: PROBE.ORACLE, args: {file: ORACLE}},
  }));
  // Symlink log.ndjson refuses
  write(root, 'solve/quests/sym-log/quest.json', JSON.stringify({
    schema: QUEST_SCHEMA, id: 'sym-log', class: 'fix', statement: 'sym log',
    doneWhen: {probe: PROBE.ORACLE, args: {file: ORACLE}},
  }));
  fs.symlinkSync('quest.json', path.join(root, 'solve/quests/sym-log/log.ndjson'));
  // Duplicate-key committed quest.json refuses
  write(root, 'solve/quests/dup-key/quest.json',
    '{"schema":"solve-quest/2","id":"dup-key","id":"dup-key","class":"fix","statement":"x","doneWhen":{"probe":"oracle","args":{"file":"a"}}}');
  write(root, 'solve/quests/dup-key/log.ndjson', '');
  // Uncertain committed log (recordVersion 4) refuses
  write(root, 'solve/quests/unc-log/quest.json', JSON.stringify({
    schema: QUEST_SCHEMA, id: 'unc-log', class: 'fix', statement: 'unc log',
    doneWhen: {probe: PROBE.ORACLE, args: {file: ORACLE}},
  }));
  write(root, 'solve/quests/unc-log/log.ndjson', '{"recordVersion":4,"type":"finding","text":"future"}\n');
  // Non-object JSON line in committed log refuses
  write(root, 'solve/quests/nonobj-log/quest.json', JSON.stringify({
    schema: QUEST_SCHEMA, id: 'nonobj-log', class: 'fix', statement: 'nonobj log',
    doneWhen: {probe: PROBE.ORACLE, args: {file: ORACLE}},
  }));
  write(root, 'solve/quests/nonobj-log/log.ndjson', '123\n');
  // Prototype-poisoned committed quest.json missing schema/class refuses
  write(root, 'solve/quests/proto-quest/quest.json',
    '{"__proto__":{"schema":"solve-quest/2","class":"fix"},"id":"proto-quest","statement":"poisoned","doneWhen":{"probe":"oracle","args":{"file":"a"}}}');
  write(root, 'solve/quests/proto-quest/log.ndjson', '');
  commitAll(root, 'commit edge-case quests for handoff');

  const emptyExport = exportCommittedQuestHandoff(root, 'empty-log');
  assert.equal(emptyExport.status, QUEST_STATUS.OPEN);
  assert.equal(emptyExport.logSha256, sha256Of(''));
  assert.equal(emptyExport.preparedDigest, null);
  assert.equal(emptyExport.nextOwner, null);

  // Explicit historical --revision exports earlier prepared commit cleanly
  const histExport = captureMain(t, [
    'board', '--id', QUEST_ID, '--handoff', '--json', '--revision', landed.commit,
  ], root);
  assert.equal(histExport.code, 0, histExport.stderr);
  assert.deepEqual(JSON.parse(histExport.stdout), prep);

  refuses(() => board(root, {id: 'no-log', handoff: true}), /missing/u);
  refuses(() => board(root, {id: 'sym-log', handoff: true}), /regular Git blob/u);
  refuses(() => board(root, {id: 'dup-key', handoff: true}), /duplicate JSON key/u);
  refuses(() => board(root, {id: 'unc-log', handoff: true}), /uncertainty/u);
  refuses(() => board(root, {id: 'nonobj-log', handoff: true}), /JSON object with a type/u);
  refuses(() => board(root, {id: 'proto-quest', handoff: true}), /invalid/u);
  refuses(() => board(root, {id: QUEST_ID, handoff: true, revision: ''}), /revision/u);
  refuses(() => board(root, {id: QUEST_ID, handoff: true, revision: '   '}), /revision/u);

  // 5. Independent validator negative controls (wrong repo, protocol, revision, questId, hashes, size, duplicate key, __proto__ bypasses, invalid UTF-8, partial keys, status/field mismatches)
  const validRaw = `${JSON.stringify(prep, null, 2)}\n`;
  assert.equal(validateQuestHandoffJson(validRaw).valid, true);
  assert.throws(() => parseStrictJsonNoDuplicateKeys('{"a":1,"\\u0061":2}'), /duplicate JSON key/u);
  assert.equal(validateQuestHandoffJson(Buffer.from([0x7b, 0xff, 0x7d])).valid, false);
  const validInner = JSON.stringify(prep).slice(1, -1);
  const badPayloads = [
    JSON.stringify({...prep, protocol: 'lagrange-quest-handoff/v2'}),
    JSON.stringify({...prep, repository: 'other/repo'}),
    JSON.stringify({...prep, revision: 'deadbeef'}),
    JSON.stringify({...prep, questId: 'UPPER_BAD'}),
    JSON.stringify({...prep, questSha256: 'not-a-sha'}),
    JSON.stringify({...prep, logSha256: 'f'.repeat(63)}),
    JSON.stringify({...prep, status: QUEST_STATUS.PREPARED, preparedDigest: null}),
    JSON.stringify({...prep, status: QUEST_STATUS.OPEN, preparedDigest: prep.preparedDigest}),
    JSON.stringify({...prep, status: QUEST_STATUS.BLOCKED, nextOwner: null}),
    JSON.stringify({...prep, status: QUEST_STATUS.OPEN, nextOwner: NEXT_OWNER.JUDGMENT}),
    JSON.stringify({...prep, publication: 'published'}),
    JSON.stringify({...prep, extra: true}),
    JSON.stringify({...prep, publication: undefined}),
    `{${validInner},"__proto__":123}`,
    `{${validInner},"__proto__":null}`,
    `{${validInner},"__proto__":{"polluted":true}}`,
    `{${validInner},"\\u005f_proto__":123}`,
    `{"protocol":"${HANDOFF_PROTOCOL}","protocol":"${HANDOFF_PROTOCOL}"}`,
    `{"protocol":"${HANDOFF_PROTOCOL}","\\u0070rotocol":"${HANDOFF_PROTOCOL}"}`,
    `${validRaw}${' '.repeat(HANDOFF_MAX_UTF8_BYTES)}`,
  ];
  for (const raw of badPayloads) {
    assert.equal(validateQuestHandoffJson(raw).valid, false, `must reject: ${raw.slice(0, 120)}`);
  }

  // 6. Strict board CLI flag validation
  for (const argv of [
    ['board', '--resume'],
    ['board', '--handoff', '--json'],
    ['board', '--id', QUEST_ID, '--handoff'],
    ['board', '--id', QUEST_ID, '--resume', '--handoff', '--json'],
    ['board', '--id', QUEST_ID, '--revision', 'HEAD'],
    ['board', '--id', QUEST_ID, '--handoff', '--json', '--revision', ''],
    ['board', '--id', QUEST_ID, '--handoff', '--json', '--revision', '   '],
    ['board', '--id', QUEST_ID, '--resume', 'yes'],
    ['board', '--id', QUEST_ID, '--handoff', 'yes', '--json'],
    ['board', '--id', QUEST_ID, '--json', 'yes'],
    ['board', '--id', QUEST_ID, '--unknown-flag'],
    ['board', 'unexpected-positional'],
  ]) {
    const res = captureMain(t, argv, root);
    assert.equal(res.code, 1, `board CLI must refuse: ${argv.join(' ')}`);
  }
});

test('B3 real committed checkout comparison on solver-deliberate-hold-resolution + deliberate mismatch check', () => {
  const questId = 'solver-deliberate-hold-resolution';
  const head = git(REPO_ROOT, ['rev-parse', 'HEAD']).trim();
  const res = runFreshSolve(REPO_ROOT, ['board', '--id', questId, '--handoff', '--json']);
  assert.equal(res.code, 0, res.stderr);
  const validated = validateQuestHandoffJson(res.stdout);
  assert.equal(validated.valid, true, validated.problems.join('; '));
  assert.ok(validated.byteLength <= HANDOFF_MAX_UTF8_BYTES);
  const exported = validated.payload;
  assert.equal(exported.revision, head);
  assert.equal(exported.questId, questId);
  assert.ok([QUEST_STATUS.PREPARED, QUEST_STATUS.SOLVED].includes(exported.status));
  if (exported.status === QUEST_STATUS.PREPARED) {
    assert.match(exported.preparedDigest, /^[0-9a-f]{64}$/u);
  } else {
    assert.equal(exported.preparedDigest, null);
  }
  assert.equal(exported.nextOwner, null);
  assert.equal(exported.publication, HANDOFF_PUBLICATION);
  // Independently verify committed raw blob SHA-256 directly from git
  const rawQuest = spawnSync('git', ['show', `${head}:solve/quests/${questId}/quest.json`], {
    cwd: REPO_ROOT,
  }).stdout;
  const rawLog = spawnSync('git', ['show', `${head}:solve/quests/${questId}/log.ndjson`], {
    cwd: REPO_ROOT,
  }).stdout;
  assert.equal(exported.questSha256, sha256Of(rawQuest));
  assert.equal(exported.logSha256, sha256Of(rawLog));
  // Deliberate mismatch check: flipping one byte of logSha256 does not match committed blob
  assert.notEqual(
    exported.logSha256,
    sha256Of(Buffer.concat([rawLog, Buffer.from('\n')])),
  );
});
