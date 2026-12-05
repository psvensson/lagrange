#!/usr/bin/env node
// TX1 (PR100 Leg A) receipts, design revision 10 (design-leg-a-v10-2026-10-10.md
// section 10.2). All eight sealed receipt ids are bound to their witness suites,
// including recovery-and-cdc-survive-deadline-and-crash across coordinator
// restart, recovery ownership, and CDC obligation, reclamation, and handoff.
//
// Every receipt names its witnesses with an exact expected count per file, so
// a renamed or dropped witness cannot pass as a subset:
// - the participant witnesses (controllable port), including the statement
//   classifier witnesses W6n, W6s, W6p and W6r, which live in the replay-cursor
//   sibling file under the participant prefix (the participant file is at
//   jscpd's 1000-line cap);
// - the query-lane seam falsifiers;
// - the real three-replica rs-raft witnesses PR100 A1-A5 in
//   test/raft/raft-rs-backend/transaction-leg-a-three-replica.test.js;
// - a real explicit two-participant transaction and the schema migration's
//   stamped catalog decision through the production seed-hydration composition
//   (owner decision S4c option 1; supersedes-sealed-properties, owner ruling 3),
//   TX1 M1, in test/integration/seed-migration-cutover-persisted.integration.test.js;
// - the coordinator restart, recovery ownership, and CDC obligation,
//   reclamation, and live/seed handoff witnesses for receipt 8.
// A receipt drawing on one file is a subtest receipt (the harness's exact-count
// rule); a receipt drawing on several files is a shell receipt that applies the
// same rule (exactly N selected, none failed, skipped or todo) to each file.
import {runQuestEvidenceHarness} from './harness-runtime.js';

const QUEST_ID = 'replicated-transaction-decision-and-apply';
const OUTPUT_FILE_SEGMENTS = Object.freeze([
  'solve', 'quests', QUEST_ID, 'evidence', 'receipt.json']);
const PATH_JOINER = '/';
const PARTICIPANT = Object.freeze({file:
  'test/partition/partition-transaction-replicated-apply-v3.test.js', prefix: 'TX1 v3'});
const CLASSIFIER = Object.freeze({file:
  'test/partition/partition-transaction-replay-cursor-v4.test.js', prefix: 'TX1 v3'});
const SEAM = Object.freeze({file: 'test/query/partition-transaction-seam-falsifiers.test.js',
  prefix: 'TX1 seam'});
const REAL = Object.freeze({file:
  'test/raft/raft-rs-backend/transaction-leg-a-three-replica.test.js', prefix: 'TX1'});
const MIGRATION = Object.freeze({file:
  'test/integration/seed-migration-cutover-persisted.integration.test.js', prefix: 'TX1'});
const RESTART = Object.freeze({file:
  'test/integration/transaction-coordinator-restart.integration.test.js', prefix: 'TX1'});
const RECOVERY = Object.freeze({file:
  'test/query/transaction-recovery-ownership.test.js', prefix: 'TX1'});
const CDC_OBLIGATION = Object.freeze({file:
  'test/partition/partition-cdc-obligation.test.js', prefix: 'TX1 CDC'});
const CDC_RECLAMATION = Object.freeze({file:
  'test/partition/partition-cdc-obligation-reclamation.test.js', prefix: ''});
const CDC_HANDOFF = Object.freeze({file:
  'test/partition/cdc-hydration-live-handoff.test.js', prefix: ''});
const SEED_HANDOFF = Object.freeze({file:
  'test/bootstrap/seed-cache-hydration-handoff.test.js', prefix: ''});
const CDC_OBLIGATION_NAMES = Object.freeze(
  Array.from({length: 21}, (_, index) => `O${index + 1}`));
const pattern = (source, names) => source.prefix ?
  `^${source.prefix} (${names.join('|')}): .*$` : `^(${names.join('|')}): .*$`;
const SHELL_AND = ' && ';
const tapSummary = (count) => [`# tests ${count}`, '# fail 0', '# skipped 0', '# todo 0'];
function subsetCommand([source, names, expectedCount = names.length]) {
  const run = `out=$(env -u NODE_TEST_CONTEXT ${process.execPath} --test-reporter=tap ` +
    `--test-name-pattern='${pattern(source, names)}' ${source.file} 2>&1)`;
  const checks = tapSummary(expectedCount)
    .map((line) => `printf '%s\\n' "$out" | grep -qx '${line}'`);
  return [run, ...checks].join(SHELL_AND);
}
const RECEIPT = Object.freeze([
  ['no-speculative-visibility-before-consensus', [[PARTICIPANT, ['W1a', 'W5a', 'W5b']]],
    'no staged row is readable before the decision applies; no SQLite transaction is open ' +
    'during ACTIVE and reads replay over current committed state; a request without a ' +
    'transactionId is never absorbed into a session'],
  ['replicated-prepare-committed-and-applied-on-every-replica', [
    [PARTICIPANT, ['W1a', 'W1b', 'W12c', 'W11a', 'W11b', 'W11c', 'W11d', 'W11e', 'W15',
      'W20']],
    [REAL, ['A1', 'A2', 'A3']]],
  'PREPARE is acknowledged only after its committed command applies on every replica, ' +
    'carries the BEGIN-time base, survives restart as a durable row, and answers UNKNOWN ' +
    'whenever it may still commit; plus the real three-replica A1-A3'],
  ['commit-applies-operations-outcome-and-applied-index-atomically', [
    [PARTICIPANT, ['W1b', 'W2a', 'W2b', 'W2c', 'W3a', 'W3b', 'W3c', 'W4', 'W6', 'W13', 'W14',
      'W17', 'W18', 'W19']],
    [CLASSIFIER, ['W6n', 'W6s', 'W6p', 'W6r', 'W6r-b']],
    [REAL, ['A5']]],
  'the decision applies operations, per-operation outcomes, the state transition, the write ' +
    'generation and the applied index in one application transaction; committed PREPAREs ' +
    'apply as carried; the staging classifier admits only allow-listed programs over the ' +
    'partition table and proves itself at leader start; nothing but an admitted head is ' +
    'prepared on the shared connection; no replicated write assigns a rowid or reaches the ' +
    'rowid ceiling; control rows, a reserved schema ' +
    'change and a zero-operation decision never move the generation; plus the real A5 ' +
    'crash boundaries'],
  ['duplicate-and-conflicting-decisions-idempotent-or-refused', [
    [PARTICIPANT, ['W9', 'W12a', 'W12e', 'W10b']],
    [SEAM, ['W10a', 'W10c', 'S5']],
    [REAL, ['A4']]],
  'unbound or foreign-digest terminals are refused, a late PREPARE after a tombstone is ' +
    'refused terminal, entry keys and random insert-once transaction identities never ' +
    'collide and travel on every request; plus the real A4'],
  ['exact-participant-outcome-no-transaction-is-not-committed', [
    [PARTICIPANT, ['W12b', 'W1b', 'W11f', 'W11e-ord', 'W11f-ord']],
    [SEAM, ['S2']]],
  'an outcome read answers UNKNOWN from absence or PREPARED and a terminal state only from ' +
    'its durable row; a write that may still commit is answered UNKNOWN by the write kernel; ' +
    'a NO_TRANSACTION commit miss is resolved by an outcome read'],
  ['immutable-coordinator-decision-before-fanout', [
    [SEAM, ['S1', 'S4b', 'S4c', 'S4d', 'S6', 'S7', 'S8']],
    [MIGRATION, ['M1']]],
  'the decision is inserted once before fanout from retained PREPARE answers, transaction ' +
    'state is never silently unpersisted (the seed engine holds its CDC service, an explicit ' +
    'transaction on it persists its decision, and a seed migration\'s stamped catalog ' +
    'decision precedes its COMPLETED record), single-participant transactions prepare first, ' +
    'concurrent recovery converges on one decision (query lane)'],
  ['no-rollback-after-commit-decision-and-no-prepared-erasure', [
    [PARTICIPANT, ['W9', 'W12d', 'W17']],
    [SEAM, ['S1', 'S3', 'S4a']]],
  'a bound ROLLBACK after COMMITTED cannot reverse it; the hold sweep keeps PREPARED; foreign ' +
    'control rows never refuse a decided COMMIT; no timeout or commit failure selects ' +
    'rollback or FAILED after the decision, and recovery completes a decided transaction'],
  ['recovery-and-cdc-survive-deadline-and-crash', [
    [RESTART, ['restart milestone']],
    [RECOVERY, ['Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q2/Q5'], 13],
    [CDC_OBLIGATION, CDC_OBLIGATION_NAMES],
    [CDC_RECLAMATION, ['W-D1a', 'W-D1b', 'W-D1c', 'W-D1d', 'W-D1e', 'W-D1f']],
    [CDC_HANDOFF, ['W-D4a'], 2],
    [SEED_HANDOFF, ['seed handoff'], 5]],
  'coordinator recovery drives durable decisions across restart and leader change; ' +
    'CDC obligations record atomically with committed operations, survive restart, ' +
    'reclaim delivered prefixes safely, and preserve subscribe-before-hydrate handoff'],
]);
function receiptOf([id, parts, detail]) {
  if (parts.length === 1) {
    const [[source, names]] = parts;
    return Object.freeze({id, testFile: source.file, testNamePattern: pattern(source, names),
      expectedTests: names.length, detail});
  }
  return Object.freeze({id, testFile: parts[0][0].file, detail,
    command: parts.map(subsetCommand).join(SHELL_AND)});
}
runQuestEvidenceHarness({
  questId: QUEST_ID,
  outputFile: OUTPUT_FILE_SEGMENTS.join(PATH_JOINER),
  receipts: Object.freeze(RECEIPT.map(receiptOf)),
});
