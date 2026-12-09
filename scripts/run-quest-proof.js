#!/usr/bin/env node
// Executes the proof cone for a changed-path set (developer-velocity epic
// V4c): derives the selection deterministically, then runs exactly those
// tests through the classified runner, the one entry every surface runs tests
// through (it prepares the selection's prerequisites first). Full-
// suite tiers print the complete census; the cone tiers run the bounded
// selection. This is the Quest-landing evidence command: the repository
// derives the proof, the agent never picks the tests.
//
//   node scripts/run-quest-proof.js --changed <file> [--changed <file> ...]
//   node scripts/run-quest-proof.js --diff-base <git-ref>
//   node scripts/run-quest-proof.js --dry-run ...   (print selection, do not run)

import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {
  assertRunnableProofSelection,
  selectProofCone,
  writeReceipt,
} from './checks/impact-proof-cone.js';
import {
  ERR_SELECT_USAGE,
  NEWLINE_SEPARATOR,
  OUTCOME_FAIL,
  OUTCOME_PASS,
  SELECTION_CHANGED_TEST,
  SELECTION_SAFETY_FLOOR,
} from './checks/impact-proof-cone-constants.js';
import {execGit} from './checks/git-invocation.js';
import {describeCheckout} from './test-execution-report.js';
import {
  CENSUS_EVENT_KIND, EXECUTION_CONTEXT_ENV, EXECUTION_ITEM_KIND, EXECUTION_SURFACE,
  EXECUTION_VERDICT, PROOF_OBLIGATION, appendCensusEvent, describeEnvelope,
  describeInvocationContext, envelopeFingerprint, readInvocationContext,
  serializeInvocationContext,
} from './test-execution-sections.js';

const CHANGED_FLAG = '--changed';
const DIFF_BASE_FLAG = '--diff-base';
const DRY_RUN_FLAG = '--dry-run';
const TEST_RUNNER = 'scripts/run-classified-test-files.js';
const STDIN_FLAG = '--stdin';
const RUNNER_STDIO = Object.freeze(['pipe', 'inherit', 'inherit']);
const UTF8_ENCODING = 'utf8';
const GIT_DIFF_NAME_ONLY_ARGS = ['diff', '--name-only', '--end-of-options'];
const GIT_HEAD_REF = 'HEAD';
const COMMAND_RUN_QUEST_PROOF = 'run-quest-proof';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);

const changed = [];
let diffBase = null;
let dryRun = false;
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === CHANGED_FLAG) {
    changed.push(args[index + 1]);
    index += 1;
  } else if (args[index] === DIFF_BASE_FLAG) {
    diffBase = args[index + 1];
    index += 1;
  } else if (args[index] === DRY_RUN_FLAG) {
    dryRun = true;
  }
}

if (diffBase) {
  const output = execGit([
    ...GIT_DIFF_NAME_ONLY_ARGS,
    diffBase,
    GIT_HEAD_REF,
  ], {
    cwd: root, encoding: UTF8_ENCODING});
  for (const line of output.split(NEWLINE_SEPARATOR)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) changed.push(trimmed);
  }
}

if (changed.length === 0) {
  console.error(ERR_SELECT_USAGE);
  process.exit(1);
}

const {selection} = selectProofCone(root, changed);
try {
  assertRunnableProofSelection(selection);
} catch (error) {
  console.error(`${OUTCOME_FAIL} quest-proof: ${error.message}`);
  process.exit(1);
}
const receiptPath = writeReceipt(root, selection);
console.error(
  `quest-proof: tier=${selection.escalation} fullSuite=${selection.fullSuite} ` +
  `selected=${selection.counts.uniqueSelected}/${selection.counts.totalTests} ` +
  `(static=${selection.counts.static} coverage=${selection.counts.coverage} ` +
  `contract=${selection.counts.contract} floor=${selection.counts[SELECTION_SAFETY_FLOOR]} ` +
  `changed=${selection.counts[SELECTION_CHANGED_TEST]}) ` +
  `receipt=${path.relative(root, receiptPath)}`);

const SELECTION_LINE_SEPARATOR = '\n';

// Emit the selection completely before exiting. fs.writeSync is not an option:
// Node opens a piped stdout non-blocking, so it partial-writes and then raises
// EAGAIN once the pipe buffer fills.
function writeSelection(selectedTests) {
  if (selectedTests.length === 0) return Promise.resolve();
  const payload =
    `${selectedTests.join(SELECTION_LINE_SEPARATOR)}${SELECTION_LINE_SEPARATOR}`;
  return new Promise((resolve, reject) => {
    process.stdout.write(payload, (error) => {
      if (error) reject(error); else resolve();
    });
  });
}

if (dryRun) {
  // Same output-loss hazard as select-proof-cone.js: a console.log loop leaves
  // data in an asynchronous pipe buffer that process.exit() discards, so a
  // large selection was delivered truncated with a zero exit status. Await the
  // write and let the process end naturally rather than exiting here.
  await writeSelection(selection.selectedTests);
}

if (!dryRun) {
  // Run the whole selection through the classified runner, which plans its
  // lanes and jobs and prepares its prerequisites before any test starts.
  const inheritedSurface = readInvocationContext(process.env)?.surface ??
    EXECUTION_SURFACE.AUTHOR_VERIFICATION;
  const obligationMap = Object.fromEntries(selection.selectedTests.map((file) => [
    file, [PROOF_OBLIGATION.IMPACT_WITNESS],
  ]));
  const context = describeInvocationContext({
    surface: inheritedSurface, command: COMMAND_RUN_QUEST_PROOF,
    obligations: [PROOF_OBLIGATION.IMPACT_WITNESS], obligationMap,
  }, process.env);
  const startedMs = Date.now();
  const result = spawnSync(
    process.execPath,
    [path.join(root, TEST_RUNNER), STDIN_FLAG],
    {
      cwd: root,
      env: {...process.env, [EXECUTION_CONTEXT_ENV]: serializeInvocationContext(context)},
      input: `${selection.selectedTests.join(NEWLINE_SEPARATOR)}${NEWLINE_SEPARATOR}`,
      stdio: [...RUNNER_STDIO],
    },
  );
  const finishedMs = Date.now();
  const status = result.status ?? 1;
  const envelope = describeEnvelope(root, process.env);
  appendCensusEvent(root, {
    eventKind: CENSUS_EVENT_KIND.ITEM, itemKind: EXECUTION_ITEM_KIND.MANIFEST_COMMAND,
    id: COMMAND_RUN_QUEST_PROOF, surface: context.surface, invocation: context,
    obligation: PROOF_OBLIGATION.IMPACT_WITNESS,
    verdict: status === 0 ? EXECUTION_VERDICT.PASS : EXECUTION_VERDICT.FAIL,
    startedAt: new Date(startedMs).toISOString(),
    finishedAt: new Date(finishedMs).toISOString(),
    durationMs: Math.max(0, finishedMs - startedMs),
    checkout: describeCheckout(root), envelope, envFingerprint: envelopeFingerprint(envelope),
  });
  console.error(status === 0 ?
    `${OUTCOME_PASS} quest-proof: ${selection.counts.uniqueSelected} tests passed` :
    `${OUTCOME_FAIL} quest-proof: the classified runner exited ${status}`);
  process.exitCode = status;
}
