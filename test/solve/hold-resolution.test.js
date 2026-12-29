// Prospective deliberate hold resolution (recordVersion 3): attributed real
// log-prefix fixtures, all A1/A2 production sequences, mixed/conflicting flag
// rejection, merge-safe holdRef validation, uncertainty handling, and CLI E2E.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';

import {
  CURRENT_RECORD_VERSION, ENTRY_TYPE, FINDING_KIND, NEXT_OWNER, QUEST_STATUS,
  THEORY_STATUS, VERDICT, entryProblems,
} from '../../scripts/solve/schema.js';
import {questState, readLog, readQuest} from '../../scripts/solve/store.js';
import {board, evidenceAdd, land, note, probe, start} from '../../scripts/solve/commands.js';
import {REVIEW_APPLICABILITY} from '../../scripts/solve/board-detail.js';
import {COMMANDS, main} from '../../scripts/solve.js';
import {
  DOC_FILE, GATED_FILE, QUEST_ID, TEXT, VERIFIER, approve, assign, git, goGreen,
  refuses, repo, write,
} from './land-fixture.js';

function fakeGh() {
  const uploaded = new Map();
  return {
    run: (args) => {
      const [verb, action] = args;
      if (verb === 'release' && action === 'upload') {
        const staged = args[3];
        uploaded.set(path.basename(staged), fs.readFileSync(staged));
        return '';
      }
      if (verb === 'release' && action === 'download') {
        const name = args[args.indexOf('--pattern') + 1];
        const dir = args[args.indexOf('--dir') + 1];
        fs.writeFileSync(path.join(dir, name), uploaded.get(name));
        return '';
      }
      if (verb === 'release' && action === 'view') {
        return JSON.stringify({
          assets: [...uploaded.keys()].map((name) => ({name, url: `https://example.test/${name}`})),
        });
      }
      throw new Error(`unexpected gh ${args.join(' ')}`);
    },
  };
}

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

// Minimized, attributed prefixes from real repository logs at baseline f8cd5fb29.
const ATTRIBUTED_REAL_PREFIXES = Object.freeze({
  // Source: solve/quests/active-gate-authoritative-repair-convergence/log.ndjson (legacy v1)
  legacyV1: Object.freeze([
    {ts: '2026-08-29T11:07:09.684Z', type: 'quest-declared'},
    {ts: '2026-08-29T11:35:56.615Z', type: 'violation'},
    {ts: '2026-08-29T12:08:57.985Z', type: 'attempt'},
    {ts: '2026-08-29T12:08:58.004Z', type: 'solved'},
    {ts: '2026-08-29T12:08:58.006Z', type: 'quest', status: 'solved'},
    {ts: '2026-08-29T17:15:34.601Z', type: 'evidence-ingested', text: 'Evidence ingested'},
  ]),
  // Source: solve/quests/action-authority-owner/log.ndjson (unmarked v2)
  unmarkedV2: Object.freeze([
    {ts: '2026-09-07T14:47:54.557Z', type: ENTRY_TYPE.FINDING, kind: FINDING_KIND.DECISION,
      text: 'sealed at b8ee3a0556e81b5917c72a2dbea3441fef3b8cc0',
      seal: {sealedAt: 'b8ee3a0556e81b5917c72a2dbea3441fef3b8cc0', metric: 1}},
    {ts: '2026-09-07T15:07:21.780Z', type: ENTRY_TYPE.ATTEMPT, text: 'Built the owner'},
    {ts: '2026-09-07T15:19:36.198Z', type: ENTRY_TYPE.VERIFICATION, verdict: VERDICT.REJECT,
      verifier: 'subagent:v1', text: 'Rejected with defects'},
    {ts: '2026-09-07T15:31:38.398Z', type: ENTRY_TYPE.ATTEMPT, text: 'Repaired defects'},
    {ts: '2026-09-07T16:09:19.023Z', type: ENTRY_TYPE.VERIFICATION, verdict: VERDICT.APPROVE,
      verifier: 'subagent:v2', text: 'Approved'},
    {ts: '2026-09-07T16:35:08.804Z', type: ENTRY_TYPE.TERMINAL, status: QUEST_STATUS.SOLVED,
      text: 'landed'},
  ]),
  // Source: solve/quests/scenario-a-prestart-cluster-admission-v2/log.ndjson (historically cleared v2 hold)
  historicallyClearedHold: Object.freeze([
    {ts: '2026-10-28T07:28:42.202Z', type: ENTRY_TYPE.FINDING, kind: FINDING_KIND.DECISION,
      text: 'sealed', seal: {sealedAt: '0f9072c7c73d8f6bc92553d110cb050e16e502df', metric: 1}},
    {ts: '2026-10-28T07:31:46.340Z', type: ENTRY_TYPE.ATTEMPT, text: 'Attempt 1'},
    {ts: '2026-10-28T08:01:14.981Z', type: ENTRY_TYPE.TERMINAL, status: QUEST_STATUS.BLOCKED,
      nextOwner: NEXT_OWNER.AUTHORIZATION, text: 'Governed land refused'},
    {ts: '2026-10-29T07:03:19.122Z', type: ENTRY_TYPE.FINDING, kind: FINDING_KIND.EVIDENCE,
      text: 'Verified on Node 22 host runtime'},
    {ts: '2026-10-29T07:10:00.000Z', type: ENTRY_TYPE.TERMINAL, status: QUEST_STATUS.SOLVED,
      text: 'landed'},
  ]),
  // Source: solve/quests/snapshot-transfer-outcome-reported-to-raft/log.ndjson (still-outstanding old hold prefix)
  outstandingOldHold: Object.freeze([
    {ts: '2026-12-06T04:00:00.000Z', type: ENTRY_TYPE.FINDING, kind: FINDING_KIND.DECISION,
      text: 'sealed', seal: {sealedAt: 'a'.repeat(40), metric: 1}},
    {ts: '2026-12-06T04:11:36.375Z', type: ENTRY_TYPE.FINDING, kind: FINDING_KIND.EVIDENCE,
      text: 'STEP 1 pacing measured'},
    {ts: '2026-12-06T04:11:46.136Z', type: ENTRY_TYPE.TERMINAL, status: QUEST_STATUS.BLOCKED,
      nextOwner: NEXT_OWNER.AUTHORIZATION, text: 'STOP after STEP 1 (lead decision needed)'},
  ]),
});

test('A1 attributed real log prefixes retain exact legacy projection and activate deliberate holds prospectively', () => {
  const v1 = questState(ATTRIBUTED_REAL_PREFIXES.legacyV1,
    {questId: 'active-gate-authoritative-repair-convergence'});
  assert.equal(v1.status, QUEST_STATUS.SOLVED);
  assert.equal(v1.terminal, true);
  assert.equal(v1.attempts.length, 1);
  assert.equal(v1.deliberateHolds, false);
  assert.equal(v1.uncertain, false);

  const unmarked = questState(ATTRIBUTED_REAL_PREFIXES.unmarkedV2,
    {questId: 'action-authority-owner'});
  assert.equal(unmarked.status, QUEST_STATUS.SOLVED);
  assert.equal(unmarked.attempts.length, 2);
  assert.equal(unmarked.verificationIsCurrent, true);
  assert.equal(unmarked.deliberateHolds, false);
  assert.equal(unmarked.uncertain, false);

  const cleared = questState(ATTRIBUTED_REAL_PREFIXES.historicallyClearedHold,
    {questId: 'scenario-a-prestart-cluster-admission-v2'});
  assert.equal(cleared.status, QUEST_STATUS.SOLVED);
  assert.equal(cleared.blocked, null);
  assert.equal(cleared.deliberateHolds, false);
  assert.equal(cleared.uncertain, false);
  // Prefix right after legacy evidence finding (before terminal solved) was historically open.
  const clearedMid = questState(ATTRIBUTED_REAL_PREFIXES.historicallyClearedHold.slice(0, 4),
    {questId: 'scenario-a-prestart-cluster-admission-v2'});
  assert.equal(clearedMid.status, QUEST_STATUS.OPEN);
  assert.equal(clearedMid.blocked, null);

  // Still-outstanding old hold: remains blocked before any v3 entry, and stays blocked when a
  // prospective recordVersion 3 evidence/attempt entry arrives right after it!
  const qid = 'snapshot-transfer-outcome-reported-to-raft';
  const oldHold = questState(ATTRIBUTED_REAL_PREFIXES.outstandingOldHold, {questId: qid});
  assert.equal(oldHold.status, QUEST_STATUS.BLOCKED);
  assert.equal(oldHold.deliberateHolds, false);
  assert.match(oldHold.holdRef, new RegExp(`^${qid}:hold:3:[0-9a-f]{8}$`, 'u'));

  const withV3Evidence = [
    ...ATTRIBUTED_REAL_PREFIXES.outstandingOldHold,
    {recordVersion: CURRENT_RECORD_VERSION, type: ENTRY_TYPE.FINDING, kind: FINDING_KIND.EVIDENCE,
      text: 'additional diagnostic evidence'},
    // Even an unmarked v2 attempt appended later by an older mixed-version client cannot clear it.
    {type: ENTRY_TYPE.ATTEMPT, text: 'older client unmarked attempt'},
  ];
  const stillHeldWithId = questState(withV3Evidence, {questId: qid});
  const stillHeldWithoutId = questState(withV3Evidence);
  assert.equal(stillHeldWithId.status, QUEST_STATUS.BLOCKED);
  assert.equal(stillHeldWithoutId.status, QUEST_STATUS.BLOCKED);
  assert.equal(stillHeldWithId.deliberateHolds, true);
  assert.equal(stillHeldWithId.attempts.length, 1);

  // Explicit resolution clears the legacy hold identically with and without questId (B-1 convergence).
  const resolvedLog = [
    ...withV3Evidence,
    {recordVersion: CURRENT_RECORD_VERSION, type: ENTRY_TYPE.FINDING,
      text: 'Lead decision D-A supplied and recorded.',
      holdResolution: {holdRef: oldHold.holdRef, basis: 'briefs/m16-lead-decision'}},
  ];
  const resolvedWithId = questState(resolvedLog, {questId: qid});
  const resolvedWithoutId = questState(resolvedLog);
  assert.equal(resolvedWithId.status, QUEST_STATUS.OPEN);
  assert.equal(resolvedWithoutId.status, QUEST_STATUS.OPEN);
  assert.equal(resolvedWithId.blocked, null);
  assert.equal(resolvedWithId.uncertain, false);
  assert.equal(resolvedWithoutId.uncertain, false);
});

test('A2 sequence 1: hold survives evidence add, theory, ruled-out, altitude-check, decision, assignment and verification while independent effects apply', (t) => {
  const root = repo(t, {legacy: true});
  start(root, {id: QUEST_ID});
  write(root, DOC_FILE, TEXT);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: 'attempt 1'});
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: 'attempt 2'});
  const held = note(root, {id: QUEST_ID, type: ENTRY_TYPE.TERMINAL,
    status: QUEST_STATUS.BLOCKED, nextOwner: NEXT_OWNER.AUTHORIZATION,
    text: 'awaiting operator scope decision'});
  assert.equal(held.entry.recordVersion, CURRENT_RECORD_VERSION);
  assert.match(held.holdRef, new RegExp(`^${QUEST_ID}:hold:\\d+:[0-9a-f]{8}$`, 'u'));

  // Deterministic real evidenceAdd upload fixture
  const artifact = path.join(root, 'diag.log');
  fs.writeFileSync(artifact, 'diagnostic bytes\n');
  const gh = fakeGh();
  const uploaded = evidenceAdd(root, {id: QUEST_ID, file: artifact, text: 'diag upload',
    run: gh.run});
  assert.equal(uploaded.entry.recordVersion, CURRENT_RECORD_VERSION);
  assert.equal(probe(root, {id: QUEST_ID}).status, QUEST_STATUS.BLOCKED);
  assert.equal(probe(root, {id: QUEST_ID}).blocked.ref, held.holdRef);

  note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING, kind: FINDING_KIND.THEORY,
    status: THEORY_STATUS.ACTIVE, text: 'hypothesis A'});
  assert.equal(probe(root, {id: QUEST_ID}).status, QUEST_STATUS.BLOCKED);

  note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING, kind: FINDING_KIND.RULED_OUT,
    text: 'ruled out cause X'});
  assert.equal(probe(root, {id: QUEST_ID}).status, QUEST_STATUS.BLOCKED);

  note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING, kind: FINDING_KIND.ALTITUDE_CHECK,
    text: 'reassessed scope'});
  assert.equal(probe(root, {id: QUEST_ID}).status, QUEST_STATUS.BLOCKED);
  assert.equal(probe(root, {id: QUEST_ID}).attemptsSinceAltitudeCheck, 0,
    'altitude-check independent effect still applies');

  note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING, kind: FINDING_KIND.DECISION,
    text: 'recorded architectural note'});
  assert.equal(probe(root, {id: QUEST_ID}).status, QUEST_STATUS.BLOCKED);

  assign(root, [DOC_FILE, GATED_FILE], 'amended test authority');
  const detailAfterAssign = board(root, {id: QUEST_ID});
  assert.equal(detailAfterAssign.status, QUEST_STATUS.BLOCKED);
  assert.deepEqual(detailAfterAssign.assignment.paths, [DOC_FILE, GATED_FILE]);

  approve(root);
  const detailAfterReview = board(root, {id: QUEST_ID});
  assert.equal(detailAfterReview.status, QUEST_STATUS.BLOCKED);
  assert.equal(detailAfterReview.review.verdict, VERDICT.APPROVE);
  assert.equal(detailAfterReview.review.newerThanLastAttempt, true);
  assert.equal(detailAfterReview.hold.ref, held.holdRef);
});

test('A2 sequence 2: hold before seal survives start refusal and allowed red seal', (t) => {
  // Refusal (green probe) leaves pre-seal hold intact
  const greenRoot = repo(t, {metric: 0, assigned: false});
  const greenHold = note(greenRoot, {id: QUEST_ID, type: ENTRY_TYPE.TERMINAL,
    status: QUEST_STATUS.BLOCKED, nextOwner: NEXT_OWNER.JUDGMENT,
    text: 'pre-seal hold on green probe'});
  refuses(() => start(greenRoot, {id: QUEST_ID}), /green probe/u);
  assert.equal(probe(greenRoot, {id: QUEST_ID}).status, QUEST_STATUS.BLOCKED);
  assert.equal(probe(greenRoot, {id: QUEST_ID}).blocked.ref, greenHold.holdRef);

  // Allowed red seal preserves pre-seal hold (even when pre-seal hold was unmarked legacy v2)
  const redRoot = repo(t, {metric: 1, assigned: false});
  write(redRoot, `solve/quests/${QUEST_ID}/log.ndjson`, `${JSON.stringify({
    ts: '2026-12-01T00:00:00.000Z',
    type: ENTRY_TYPE.TERMINAL,
    status: QUEST_STATUS.BLOCKED,
    nextOwner: NEXT_OWNER.AUTHORIZATION,
    text: 'legacy pre-seal hold',
  })}\n`);
  const beforeSeal = probe(redRoot, {id: QUEST_ID});
  assert.equal(beforeSeal.status, QUEST_STATUS.BLOCKED);
  const sealed = start(redRoot, {id: QUEST_ID});
  assert.equal(sealed.entry.recordVersion, CURRENT_RECORD_VERSION);
  const afterSeal = board(redRoot, {id: QUEST_ID});
  assert.equal(afterSeal.sealed, true);
  assert.equal(afterSeal.status, QUEST_STATUS.BLOCKED);
  assert.equal(afterSeal.hold.ref, beforeSeal.blocked.ref);
});

test('A2 sequences 3 & 4: prepared + hold survives unrelated evidence and matching resolution, while attempt voids prepared permanently', (t) => {
  const root = repo(t, {legacy: true});
  start(root, {id: QUEST_ID});
  goGreen(root);
  write(root, GATED_FILE, TEXT);
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: 'initial'});
  approve(root);
  const landed = land(root, {id: QUEST_ID});
  const preparedDigest = board(root, {id: QUEST_ID}).prepared.contentDigest;
  const preparedIdentity = board(root, {id: QUEST_ID}).prepared.contentIdentity;

  // Sequence 3: Prepared -> hold -> real evidenceAdd -> matching resolution
  const hold1 = note(root, {id: QUEST_ID, type: ENTRY_TYPE.TERMINAL,
    status: QUEST_STATUS.BLOCKED, nextOwner: NEXT_OWNER.VERIFICATION,
    text: 'awaiting post-prepare confirmation'});
  const detailHeld = board(root, {id: QUEST_ID});
  assert.equal(detailHeld.status, QUEST_STATUS.BLOCKED);
  assert.equal(detailHeld.prepared.contentDigest, preparedDigest);
  assert.equal(detailHeld.review.applicability, REVIEW_APPLICABILITY.PREPARED_CANDIDATE,
    'prepared review remains classified as prepared-candidate while held');
  const evidenceFile = path.join(root, 'unrelated.txt');
  fs.writeFileSync(evidenceFile, 'unrelated evidence\n');
  evidenceAdd(root, {id: QUEST_ID, file: evidenceFile, text: 'unrelated upload',
    run: fakeGh().run});
  assert.equal(probe(root, {id: QUEST_ID}).status, QUEST_STATUS.BLOCKED);
  const resolved1 = note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING,
    text: 'confirmation recorded',
    holdResolution: {holdRef: hold1.holdRef, basis: 'verification-confirmation-1'}});
  assert.equal(resolved1.resolved, true);
  assert.equal(resolved1.idempotent, false);
  const detailRestored = board(root, {id: QUEST_ID});
  assert.equal(detailRestored.status, QUEST_STATUS.PREPARED);
  assert.equal(detailRestored.prepared.contentDigest, preparedDigest);
  assert.equal(detailRestored.prepared.contentIdentity, preparedIdentity);
  assert.equal(detailRestored.terminal, false, 'no integration claim');
  assert.match(landed.commit, /^[0-9a-f]{40}$/u);
  refuses(() => land(root, {id: QUEST_ID}), /not activated/u);

  // Sequence 4: Prepared -> hold -> real attempt -> resolution (never resurrects prepared)
  const hold2 = note(root, {id: QUEST_ID, type: ENTRY_TYPE.TERMINAL,
    status: QUEST_STATUS.BLOCKED, nextOwner: NEXT_OWNER.JUDGMENT,
    text: 'design follow-up needed'});
  write(root, GATED_FILE, 'revised candidate\n');
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: 'post-hold revision'});
  const heldAfterAttempt = board(root, {id: QUEST_ID});
  assert.equal(heldAfterAttempt.status, QUEST_STATUS.BLOCKED);
  assert.equal(heldAfterAttempt.prepared, null, 'attempt invalidated prepared');
  assert.equal(heldAfterAttempt.review.newerThanLastAttempt, false,
    'attempt invalidated earlier approval');
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING,
    text: 'follow-up decision supplied',
    holdResolution: {holdRef: hold2.holdRef, basis: 'decision-2'}});
  const afterResolve2 = board(root, {id: QUEST_ID});
  assert.equal(afterResolve2.status, QUEST_STATUS.OPEN);
  assert.equal(afterResolve2.prepared, null, 'never resurrects prepared');
  assert.equal(afterResolve2.review.newerThanLastAttempt, false);
});

test('A2 sequence 5: repeated identical holds get distinct refs, exact retry is idempotent, stale/wrong-quest/second holds are refused', (t) => {
  const root = repo(t);
  start(root, {id: QUEST_ID});
  const reason = 'awaiting operator decision on policy X';
  const holdA = note(root, {id: QUEST_ID, type: ENTRY_TYPE.TERMINAL,
    status: QUEST_STATUS.BLOCKED, nextOwner: NEXT_OWNER.JUDGMENT, text: reason});

  // Cannot silently replace a live hold
  refuses(() => note(root, {id: QUEST_ID, type: ENTRY_TYPE.TERMINAL,
    status: QUEST_STATUS.BLOCKED, nextOwner: NEXT_OWNER.AUTHORIZATION,
    text: 'different blocker'}), /already has active hold/u);
  assert.equal(probe(root, {id: QUEST_ID}).blocked.ref, holdA.holdRef);

  // Wrong quest ref and missing basis refused
  const wrongQuestRef = holdA.holdRef.replace(`${QUEST_ID}:`, 'other-quest:');
  refuses(() => note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING,
    text: 'wrong quest', holdResolution: {holdRef: wrongQuestRef, basis: 'b'}}), /does not belong/u);
  refuses(() => note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING,
    text: 'missing basis', holdResolution: {holdRef: holdA.holdRef, basis: ''}}), /basis/u);

  const resA = note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING,
    text: 'policy X decided', holdResolution: {holdRef: holdA.holdRef, basis: 'owner-note-1'}});
  assert.equal(resA.id, QUEST_ID);
  assert.equal(resA.resolved, true);
  assert.equal(resA.idempotent, false);
  const lenAfterResA = readLog(root, QUEST_ID).length;

  // Exact retry when no hold active is idempotent without duplicating log line
  const retryA = note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING,
    text: 'policy X decided', holdResolution: {holdRef: holdA.holdRef, basis: 'owner-note-1'}});
  assert.equal(retryA.id, QUEST_ID);
  assert.equal(retryA.resolved, true);
  assert.equal(retryA.idempotent, true);
  assert.equal(readLog(root, QUEST_ID).length, lenAfterResA);

  // Conflicting retry with different basis is refused
  refuses(() => note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING,
    text: 'policy X decided', holdResolution: {holdRef: holdA.holdRef, basis: 'different-basis'}}),
  /already resolved with a different basis/u);

  // Hold B for the EXACT same reason must produce a different holdRef
  const holdB = note(root, {id: QUEST_ID, type: ENTRY_TYPE.TERMINAL,
    status: QUEST_STATUS.BLOCKED, nextOwner: NEXT_OWNER.JUDGMENT, text: reason});
  assert.notEqual(holdB.holdRef, holdA.holdRef);

  // Delayed retry of A cannot resolve B; wrong quest cannot resolve B
  refuses(() => note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING,
    text: 'policy X decided', holdResolution: {holdRef: holdA.holdRef, basis: 'owner-note-1'}}),
  /does not match active hold/u);
  assert.equal(probe(root, {id: QUEST_ID}).status, QUEST_STATUS.BLOCKED);
  assert.equal(probe(root, {id: QUEST_ID}).blocked.ref, holdB.holdRef);

  // Superseded terminal disposition still closes a held quest through its current owner
  note(root, {id: QUEST_ID, type: ENTRY_TYPE.TERMINAL, status: QUEST_STATUS.SUPERSEDED,
    supersededBy: 'successor-quest', text: 'premise replaced'});
  assert.equal(probe(root, {id: QUEST_ID}).status, QUEST_STATUS.SUPERSEDED);
  // Terminal refusal takes precedence over idempotent resolve retry
  refuses(() => note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING,
    text: 'policy X decided', holdResolution: {holdRef: holdA.holdRef, basis: 'owner-note-1'}}),
  /terminal quest takes no entries/u);
});

test('A2 sequence 7: malformed/interrupted resolutions, unsupported recordVersion, merge duplicates and mixed CLI flags', (t) => {
  const root = repo(t);
  start(root, {id: QUEST_ID});
  const held = note(root, {id: QUEST_ID, type: ENTRY_TYPE.TERMINAL,
    status: QUEST_STATUS.BLOCKED, nextOwner: NEXT_OWNER.VERIFICATION, text: 'waiting'});
  const logPath = path.join(root, `solve/quests/${QUEST_ID}/log.ndjson`);

  // CLI mixed/conflicting/duplicate flag rejections
  for (const argv of [
    ['note', '--id', QUEST_ID, '--finding', 'a', '--attempt', 'b'],
    ['note', '--id', QUEST_ID, '--blocked', '--finding', 'a'],
    ['note', '--id', QUEST_ID, '--resolve-hold', held.holdRef, '--finding', 'a',
      '--explanation', 'e', '--basis', 'b'],
    ['note', '--id', QUEST_ID, '--resolve-hold', held.holdRef, '--explanation', 'e'],
    ['note', '--id', QUEST_ID, '--resolve-hold', held.holdRef, '--basis', 'b'],
    ['note', '--id', QUEST_ID, '--attempt', 'a', '--kind', 'theory'],
    ['note', '--id', QUEST_ID, '--finding', 'a', '--finding', 'b'],
    ['note', '--id', QUEST_ID, '--finding', 'a', '--json', 'nope'],
    ['note', '--id', QUEST_ID, '--finding', 'a', '--evidence'],
    ['note', '--id', QUEST_ID, '--superseded', 'why', '--by'],
    ['note', '--id', QUEST_ID, '--finding', 'a', 'stray-positional'],
  ]) {
    const res = captureMain(t, argv, root);
    assert.equal(res.code, 1, `expected refusal for ${argv.join(' ')}`);
  }

  // Schema refuses malformed holdResolution and unsupported recordVersion
  assert.ok(entryProblems({type: ENTRY_TYPE.FINDING, kind: FINDING_KIND.DECISION, text: 'x',
    holdResolution: {holdRef: held.holdRef, basis: 'b'}}).length > 0);
  assert.ok(entryProblems({type: ENTRY_TYPE.FINDING, recordVersion: 99, text: 'x'}).length > 0);

  // Merge-safe replay: shifting physical line + exact duplicate holdResolution stays certain
  const baseEntries = readLog(root, QUEST_ID);
  const shiftedAndMerged = [
    {ts: '2026-12-29T00:00:00.000Z', type: ENTRY_TYPE.FINDING, text: 'other branch finding'},
    ...baseEntries,
    {recordVersion: CURRENT_RECORD_VERSION, type: ENTRY_TYPE.FINDING, text: 'resolved',
      holdResolution: {holdRef: held.holdRef, basis: 'verifier-pass'}},
    {recordVersion: CURRENT_RECORD_VERSION, type: ENTRY_TYPE.FINDING, text: 'resolved',
      holdResolution: {holdRef: held.holdRef, basis: 'verifier-pass'}},
  ];
  const mergedState = questState(shiftedAndMerged, {questId: QUEST_ID});
  assert.equal(mergedState.status, QUEST_STATUS.OPEN);
  assert.equal(mergedState.uncertain, false);

  // Unsupported recordVersion, truncated JSON, non-object JSON, malformed resolution NEVER clear hold
  for (const badLine of [
    JSON.stringify({recordVersion: 4, type: ENTRY_TYPE.FINDING, text: 'future'}),
    '{"recordVersion":3,"type":"finding","holdResolution":',
    'null',
    JSON.stringify({recordVersion: CURRENT_RECORD_VERSION, type: ENTRY_TYPE.FINDING,
      text: 'bad res', holdResolution: {holdRef: held.holdRef}}),
    JSON.stringify({recordVersion: CURRENT_RECORD_VERSION, type: ENTRY_TYPE.TERMINAL,
      status: QUEST_STATUS.BLOCKED, nextOwner: NEXT_OWNER.JUDGMENT, text: 'second hold'}),
  ]) {
    const saved = fs.readFileSync(logPath);
    try {
      fs.appendFileSync(logPath, `${badLine}\n`);
      const st = questState(readLog(root, QUEST_ID), {questId: QUEST_ID});
      assert.equal(st.status, QUEST_STATUS.BLOCKED, `bad line must not clear hold: ${badLine}`);
      assert.equal(st.uncertain, true, `bad line must surface uncertainty: ${badLine}`);
      refuses(() => note(root, {id: QUEST_ID, type: ENTRY_TYPE.FINDING, text: 'blocked by uncertainty'}),
        /uncertainty/u);
    } finally {
      fs.writeFileSync(logPath, saved);
    }
  }

  // Post-terminal append under v3 preserves terminal immutability and flags uncertainty
  const terminalPlusExtra = [
    ...baseEntries,
    {recordVersion: CURRENT_RECORD_VERSION, type: ENTRY_TYPE.TERMINAL,
      status: QUEST_STATUS.EXHAUSTED, text: 'done'},
    {recordVersion: CURRENT_RECORD_VERSION, type: ENTRY_TYPE.TERMINAL,
      status: QUEST_STATUS.BLOCKED, nextOwner: NEXT_OWNER.JUDGMENT,
      holdRef: `${QUEST_ID}:hold:99:12345678`, text: 'late hold'},
  ];
  const terminalState = questState(terminalPlusExtra, {questId: QUEST_ID});
  assert.equal(terminalState.status, QUEST_STATUS.EXHAUSTED);
  assert.equal(terminalState.terminal, true);
  assert.equal(terminalState.uncertain, true);

  // BLOCKER-2: unqualified holdResolution.holdRef fails closed identically with AND without questId
  const legacyBlocked = {
    ts: '2026-12-01T00:00:00.000Z',
    type: ENTRY_TYPE.TERMINAL,
    status: QUEST_STATUS.BLOCKED,
    nextOwner: NEXT_OWNER.JUDGMENT,
    text: 'legacy hold',
  };
  const unqualifiedSuffix = questState([legacyBlocked]).holdRef;
  const unqualifiedLog = [
    legacyBlocked,
    {recordVersion: CURRENT_RECORD_VERSION, type: ENTRY_TYPE.FINDING, text: 'resolved',
      holdResolution: {holdRef: unqualifiedSuffix, basis: 'b1'}},
  ];
  assert.equal(questState(unqualifiedLog, {questId: QUEST_ID}).status, QUEST_STATUS.BLOCKED);
  assert.equal(questState(unqualifiedLog, {questId: QUEST_ID}).uncertain, true);
  assert.equal(questState(unqualifiedLog).status, QUEST_STATUS.BLOCKED);
  assert.equal(questState(unqualifiedLog).uncertain, true);

  // BLOCKER-3: holdResolution must NOT release a hold when log is already uncertain
  // 3a: v3 blocked missing stamped holdRef
  const missingRefBlocked = {
    ts: '2026-12-29T12:00:00.000Z',
    recordVersion: CURRENT_RECORD_VERSION,
    type: ENTRY_TYPE.TERMINAL,
    status: QUEST_STATUS.BLOCKED,
    nextOwner: NEXT_OWNER.AUTHORIZATION,
    text: 'missing stamped ref',
  };
  const derivedRef = questState([missingRefBlocked], {questId: QUEST_ID}).holdRef;
  const st3a = questState([
    missingRefBlocked,
    {recordVersion: CURRENT_RECORD_VERSION, type: ENTRY_TYPE.FINDING, text: 'try resolve',
      holdResolution: {holdRef: derivedRef, basis: 'b1'}},
  ], {questId: QUEST_ID});
  assert.equal(st3a.status, QUEST_STATUS.BLOCKED);
  assert.equal(st3a.uncertain, true);

  // 3b: v3 blocked with corrupted digest
  const corruptRef = `${QUEST_ID}:hold:1:00000000`;
  const st3b = questState([
    {...missingRefBlocked, holdRef: corruptRef},
    {recordVersion: CURRENT_RECORD_VERSION, type: ENTRY_TYPE.FINDING, text: 'try resolve',
      holdResolution: {holdRef: corruptRef, basis: 'b1'}},
  ], {questId: QUEST_ID});
  assert.equal(st3b.status, QUEST_STATUS.BLOCKED);
  assert.equal(st3b.uncertain, true);

  // 3c: valid v3 hold followed by unsupported recordVersion 4 then matching holdResolution
  const st3c = questState([
    ...baseEntries,
    {recordVersion: 4, type: ENTRY_TYPE.FINDING, text: 'future v4 entry'},
    {recordVersion: CURRENT_RECORD_VERSION, type: ENTRY_TYPE.FINDING, text: 'try resolve',
      holdResolution: {holdRef: held.holdRef, basis: 'b1'}},
  ], {questId: QUEST_ID});
  assert.equal(st3c.status, QUEST_STATUS.BLOCKED);
  assert.equal(st3c.uncertain, true);
});

test('A2 end-to-end disposable CLI sequence (human and JSON) with updated diagnostics and resume hints', (t) => {
  const root = repo(t, {legacy: true});
  assert.equal(captureMain(t, ['start', '--id', QUEST_ID, '--json'], root).code, 0);
  const blockJson = captureMain(t, ['note', '--id', QUEST_ID, '--blocked', 'needs owner approval',
    '--next-owner', NEXT_OWNER.AUTHORIZATION, '--json'], root);
  assert.equal(blockJson.code, 0);
  const {holdRef} = JSON.parse(blockJson.stdout);
  assert.match(holdRef, new RegExp(`^${QUEST_ID}:hold:\\d+:[0-9a-f]{8}$`, 'u'));

  // Human & JSON board --id and probe surface holdRef and --resolve-hold (never old attempt/finding advice)
  const detailHuman = captureMain(t, ['board', '--id', QUEST_ID], root);
  assert.equal(detailHuman.code, 0);
  assert.match(detailHuman.stdout, new RegExp(`ref=${holdRef}`, 'u'));
  assert.match(detailHuman.stdout, /--resolve-hold/u);
  assert.doesNotMatch(detailHuman.stdout, /clear the hold with a new attempt or typed finding/u);

  const probeHuman = captureMain(t, ['probe', '--id', QUEST_ID], root);
  assert.equal(probeHuman.code, 0);
  assert.match(probeHuman.stdout, new RegExp(`ref=${holdRef}`, 'u'));

  goGreen(root);
  write(root, DOC_FILE, TEXT);
  assert.equal(captureMain(t, ['note', '--id', QUEST_ID, '--attempt', 'work while blocked'], root).code, 0);
  const landBlocked = captureMain(t, ['land', '--id', QUEST_ID], root);
  assert.equal(landBlocked.code, 1);
  assert.match(landBlocked.stderr, new RegExp(`--resolve-hold ${holdRef}`, 'u'));
  assert.doesNotMatch(landBlocked.stderr, /attempt or typed finding/u);

  // Resolve via CLI
  const resolveJson = captureMain(t, ['note', '--id', QUEST_ID, '--resolve-hold', holdRef,
    '--explanation', 'Owner approved bounded change.', '--basis', 'owner-approval-2026-12-29',
    '--json'], root);
  assert.equal(resolveJson.code, 0);
  assert.equal(JSON.parse(resolveJson.stdout).resolved, true);

  assert.equal(captureMain(t, ['note', '--id', QUEST_ID, '--verification', 'approved',
    '--verifier', VERIFIER, '--verdict', VERDICT.APPROVE], root).code, 0);
  const landOk = captureMain(t, ['land', '--id', QUEST_ID, '--json'], root);
  assert.equal(landOk.code, 0);
  assert.equal(JSON.parse(landOk.stdout).phase, QUEST_STATUS.PREPARED);
  assert.equal(readQuest(root, QUEST_ID).id, QUEST_ID);
  assert.equal(git(root, ['status', '--porcelain']).trim(), '');
  assert.equal(typeof COMMANDS.note, 'function');
});

test('A2 sequence 6: hold or rejection arriving during staging/hook refuses land and preserves new record while benign observation lands', (t) => {
  for (const mode of ['hold', 'reject', 'benign']) {
    const root = repo(t, {legacy: true});
    const payload = mode === 'hold' ?
      {ts: '2026-12-29T12:10:00.000Z', recordVersion: CURRENT_RECORD_VERSION,
        type: ENTRY_TYPE.TERMINAL, status: QUEST_STATUS.BLOCKED,
        nextOwner: NEXT_OWNER.AUTHORIZATION,
        holdRef: `${QUEST_ID}:hold:99:00000000`,
        text: 'hook hold'} :
      mode === 'reject' ?
        {ts: '2026-12-29T12:10:00.000Z', recordVersion: CURRENT_RECORD_VERSION,
          type: ENTRY_TYPE.VERIFICATION, verifier: VERIFIER, verdict: VERDICT.REJECT,
          text: 'hook rejection'} :
        {ts: '2026-12-29T12:10:00.000Z', recordVersion: CURRENT_RECORD_VERSION,
          type: ENTRY_TYPE.FINDING, text: 'benign hook observation'};
    const entryLine = mode === 'hold' ?
      `node scripts/solve.js note --id ${QUEST_ID} --blocked "hook hold" --next-owner authorization` :
      `printf '%s\\n' ${JSON.stringify(JSON.stringify(payload))} >> solve/quests/${QUEST_ID}/log.ndjson`;
    const hookCmd = mode === 'hold' ?
      `printf '%s\\n' ${JSON.stringify(JSON.stringify({
        ts: '2026-12-29T12:10:00.000Z', type: ENTRY_TYPE.TERMINAL,
        status: QUEST_STATUS.BLOCKED, nextOwner: NEXT_OWNER.AUTHORIZATION,
        text: 'hook hold',
      }))} >> solve/quests/${QUEST_ID}/log.ndjson` :
      entryLine;
    write(root, '.githooks/pre-commit', `#!/usr/bin/env bash\n${hookCmd}\nexit 0\n`);
    fs.chmodSync(path.join(root, '.githooks/pre-commit'), 0o755);
    git(root, ['add', '.githooks/pre-commit']);
    git(root, ['commit', '-q', '-m', `hook-${mode}`]);
    start(root, {id: QUEST_ID});
    goGreen(root);
    write(root, DOC_FILE, TEXT);
    note(root, {id: QUEST_ID, type: ENTRY_TYPE.ATTEMPT, text: 'cand'});
    approve(root);
    const headBefore = git(root, ['rev-parse', 'HEAD']).trim();
    if (mode === 'hold') {
      refuses(() => land(root, {id: QUEST_ID}), /blocked/u);
      assert.equal(git(root, ['rev-parse', 'HEAD']).trim(), headBefore);
      assert.equal(probe(root, {id: QUEST_ID}).status, QUEST_STATUS.BLOCKED);
      assert.ok(readLog(root, QUEST_ID).some((e) => e.text === 'hook hold'));
    } else if (mode === 'reject') {
      refuses(() => land(root, {id: QUEST_ID}), /rejection/u);
      assert.equal(git(root, ['rev-parse', 'HEAD']).trim(), headBefore);
      assert.ok(readLog(root, QUEST_ID).some((e) => e.text === 'hook rejection'));
    } else {
      const landed = land(root, {id: QUEST_ID});
      assert.match(landed.commit, /^[0-9a-f]{40}$/u);
      assert.ok(readLog(root, QUEST_ID).some((e) => e.text === 'benign hook observation'));
    }
  }
});
