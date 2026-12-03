#!/usr/bin/env node
// The push gate's test stage.
//
//   node scripts/checks/push-gate-change-proof.js [--explain]
//
// A push is proved by its CHANGE: the safety spine plus what the changed
// paths oblige, selected by the same orchestrator CI runs (`npm test`) against
// the same base - the remote sha the pre-push hook receives, exported to this
// stage as LAGRANGE_CHECK_BASE. Until 2026-09-12 this stage ran the whole
// corpus on every push: seventeen minutes of test time re-proving bytes that
// had not changed. Now it runs the change proof, and the WHOLE corpus
// (test:all) only when the change proof cannot stand for it:
//
//   refused     the selector could not scope the change
//   machinery   the change touches the selector, the runner, the generated
//               selection state, the hook or the package manifests - a proof
//               selected by the thing the change altered proves nothing (a
//               file under a trigger directory that the gate never reads is
//               exempted by name in FULL_CORPUS_TRIGGER_RULES)
//   size        the cone is more than half the corpus; the rest is cheap
//   no range    no committed base could be resolved (working tree only)
//   operator    LAGRANGE_PUSH_FULL_CORPUS=1
//
// The decision is a pure function of the plan (decidePushProof), so it is
// tested without running a test. The whole corpus still runs on main after
// every push, gating nothing, in the full-corpus canary workflow.

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {
  clearProofScope,
  planChangeProof,
  planTestPaths,
  writeProofScope,
} from '../select-change-tests.js';
import {
  appendArrayValue,
  appendArrayValues,
} from './change-proof-string-collections.js';
import {
  FULL_CORPUS_SHARE,
  FULL_CORPUS_TRIGGER_RULES,
  PROOF_MODE,
  PUSH_FULL_CORPUS_ENV,
  RANGE_SOURCE,
  SELECTION_REFUSED,
  WORKSPACE_INJECTION_ENV,
} from './change-selection-constants.js';
import {resolvedCheckBaseCommit, resolvedCheckRange} from './changed-paths.js';
import {spawnGit} from './git-invocation.js';
import {gitProcessEnvironment} from './git-process-environment.js';
import {
  SUBSYSTEM_MANIFEST_PATH,
} from './test-subsystem-classification-constants.js';
import {ACCEPTANCE_PROOF} from './acceptance-proof-manifest-constants.js';
import {
  describeExecutionEnvelope,
  loadPriorContinuationEntries,
} from './acceptance-proof-manifest-runner.js';
import {wholeCorpusFiles} from '../plan-test-lane.js';
import {
  EXECUTION_REPORT_PATH, EXECUTION_SECTIONS_ENV, EXECUTION_SECTIONS_PATH,
  buildExecutionReport, describeCheckout, extractContinuationTestEvidence,
  openExecutionSections, readExecutionRuns, writeExecutionReport,
} from '../test-execution-report.js';

const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayJoin = Function.call.bind(Array.prototype.join);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const regExpTest = Function.call.bind(RegExp.prototype.test);
const jsonParse = JSON.parse.bind(JSON);
const objectKeys = Object.keys;
const objectHasOwn = Object.hasOwn;

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const UTF8 = 'utf8';
const NEWLINE = '\n';
const INDENT = '  ';
const EXPLAIN_FLAG = '--explain';
const LOG_PREFIX = '[push-gate-change-proof]';
const NPM = 'npm';
const NPM_RUN_SILENT = Object.freeze(['run', '-s']);
const FULL_CORPUS_SCRIPT = 'test:all';
// The cone runs through the classified runner's own entry point, as the
// whole corpus does through test:all, so both may be placed across the lab
// machines when that shortens them (test-placement).
const CLASSIFIED_RUNNER = 'scripts/run-classified-test-files.js';
const STDIN_FLAG = '--stdin';
const STDIO_INPUT_THEN_INHERIT = Object.freeze(['pipe', 'inherit', 'inherit']);
const STDIO_INHERIT = 'inherit';
const WORKTREE_RANGE_LABEL = 'working tree';
const PERCENT = 100;
const EXIT_FAILURE = 1;
const EXIT_SUCCESS = 0;
// The same digest-pinned dataset prerequisite CI's gate workflow provisions
// before npm test (.github/workflows/full-gate.yml); the materialised gate
// checkout has no gitignored data/ tree, so the stage provisions it here.
const MOVIELENS_DATA_RELATIVE_PATH = 'data/examples/movielens-100k/u.data';
const MOVIELENS_DIGEST =
  '06416e597f82b7342361e41163890c81036900f418ad91315590814211dca490';
const MOVIELENS_FETCH_SCRIPT =
  'examples/service-data-affinity/download-movielens.js';
const SHA_BINARY = 'sha256sum';
const LABEL_CORPUS_RECEIPT = 'whole-corpus receipt for';
const LABEL_CORPUS_RECEIPT_SKIPPED = 'whole-corpus receipt not recorded:';
// The proof authority owns this contract (scripts/proof-authority.js exports
// it as CORPUS_FULL_PROOF); it is spawned rather than imported so the gate's
// own import closure keeps proving itself - every module in it trips a
// full-corpus trigger, and the authority is not selection machinery. A
// witness pins this literal to the authority's exported id.
const CORPUS_PROOF_ID = 'corpus-full-v1';
const PROOF_AUTHORITY_SCRIPT = 'scripts/proof-authority.js';
const PROOF_RECORD_COMMAND = 'record';
const PROOF_REPORT_FLAG = '--report';
const REPORT_PRODUCER_KIND = 'push-gate';
const REPORT_PRODUCER_ID_PREFIX = 'pid-';
const REPORT_LABEL = Object.freeze({FULL: 'full-corpus', CONE: 'cone'});
const LABEL_REPORT_UNWRITTEN = 'execution report not written (no receipt can rest on it):';
const EMPTY_REASON = 'the authority gave no reason';
const RECORD_TIMEOUT_MS = 60000;
const EMPTY_TEXT = '';
const LABEL_CORPUS_RECEIPT_UNPROVED_TREE =
  'whole-corpus receipt not recorded: this tree is not that commit';
const LABEL_DIRTY_GATE_CHECKOUT =
  'refusing to run change-proof: a prior gate stage mutated the exact-HEAD checkout';
// Untracked files count: a committed test whose fixture exists only in the
// tree passes locally while HEAD's own corpus would be red. Ignored build
// artifacts are not listed by --porcelain, so the gate's own materialised
// checkout stays clean (verifier round 2).
const STATUS_ARGUMENTS = Object.freeze(['status', '--porcelain']);
const MAIN_REMOTE_REF = 'origin/main';
const ANCESTOR_ARGUMENTS = Object.freeze(['merge-base', '--is-ancestor']);
const LABEL_CORPUS_RECEIPT_UNPUBLISHED =
  'whole-corpus receipt deferred to the publisher: this commit is not on ' +
  'origin/main yet';
const LABEL_RANGE = 'proof range:';
const LABEL_SELECTION = 'selection:';
const LABEL_MODE = 'test stage:';
const stringTrim = Function.call.bind(String.prototype.trim);
const DEFAULT_HEAD = 'HEAD';
const HEAD_REVISION_ARGUMENTS = Object.freeze(['rev-parse', DEFAULT_HEAD]);
const TEXT_ENCODING = 'utf8';
const LABEL_BECAUSE = 'because:';
const TESTS_SUFFIX = ' test(s)';

// The triggers and modes are owned by change-selection-constants.js, next to
// the selection outcomes they are decided from.
const TRIGGER = Object.freeze({
  OPERATOR: `operator: ${PUSH_FULL_CORPUS_ENV} is set`,
  REFUSED: 'selection refused',
  NO_RANGE: 'no committed proof range: only the working tree could be diffed',
});

// A rule triggers on a path it matches unless it exempts that path by name.
function ruleTriggersOn(rule, changedPath) {
  return regExpTest(rule.pattern, changedPath) &&
    !(rule.exempt !== undefined && objectHasOwn(rule.exempt, changedPath));
}

/**
 * The full-corpus triggers among the changed paths, one line per hit.
 * @param {string[]} changedPaths
 * @return {string[]}
 */
export function fullCorpusTriggers(changedPaths) {
  const hits = [];
  for (let ruleIndex = 0; ruleIndex < FULL_CORPUS_TRIGGER_RULES.length;
    ruleIndex += 1) {
    const rule = FULL_CORPUS_TRIGGER_RULES[ruleIndex];
    for (let pathIndex = 0; pathIndex < changedPaths.length; pathIndex += 1) {
      if (ruleTriggersOn(rule, changedPaths[pathIndex])) {
        appendArrayValue(hits,
          `changed ${rule.id}: ${changedPaths[pathIndex]}`);
      }
    }
  }
  return hits;
}

/**
 * Whether the push runs its change proof or the whole corpus, and why.
 * @param {{plan: object, corpusSize: number, rangeSource: string,
 *   env?: object}} input
 * @return {{mode: string, reasons: string[]}}
 */
export function decidePushProof({plan, corpusSize, rangeSource,
  env = process.env}) {
  const because = [];
  if (env[PUSH_FULL_CORPUS_ENV]) appendArrayValue(because, TRIGGER.OPERATOR);
  if (rangeSource === RANGE_SOURCE.WORKTREE) {
    appendArrayValue(because, TRIGGER.NO_RANGE);
  }
  if (plan.kind === SELECTION_REFUSED) {
    appendArrayValue(because, `${TRIGGER.REFUSED}: ${plan.refusalCode}`);
  }
  appendArrayValues(because, fullCorpusTriggers(plan.changedPaths));
  if (plan.tests.length > corpusSize * FULL_CORPUS_SHARE) {
    appendArrayValue(because, `cone is ${plan.tests.length} of ${corpusSize} ` +
      `classified tests, above ${FULL_CORPUS_SHARE * PERCENT}%`);
  }
  return {
    mode: because.length > 0 ? PROOF_MODE.FULL_CORPUS : PROOF_MODE.CHANGE_PROOF,
    reasons: because,
  };
}

/**
 * How many tests the classified corpus holds.
 * @param {string} planRoot
 * @return {number}
 */
function classifiedCorpusSize(planRoot = root) {
  const manifest = jsonParse(fs.readFileSync(
    path.join(planRoot, SUBSYSTEM_MANIFEST_PATH), UTF8));
  return objectKeys(manifest.classes).length;
}

function renderDecision(range, plan, decision) {
  const lines = [
    `${LOG_PREFIX} ${LABEL_RANGE} ${range.base || WORKTREE_RANGE_LABEL} ` +
      `(${range.source})`,
    `${LOG_PREFIX} ${LABEL_SELECTION} ${plan.kind}, ` +
      `${plan.tests.length}${TESTS_SUFFIX} ` +
      `(${plan.spineCount} spine, ${plan.selectedCount} selected)`,
  ];
  for (let index = 0; index < plan.refusals.length; index += 1) {
    appendArrayValue(lines, `${LOG_PREFIX}${INDENT}${plan.refusals[index]}`);
  }
  appendArrayValue(lines, `${LOG_PREFIX} ${LABEL_MODE} ${decision.mode}`);
  for (let index = 0; index < decision.reasons.length; index += 1) {
    appendArrayValue(lines,
      `${LOG_PREFIX}${INDENT}${LABEL_BECAUSE} ${decision.reasons[index]}`);
  }
  return arrayJoin(lines, NEWLINE) + NEWLINE;
}

function executeClassifiedRunner(testList, options = {}) {
  const {spawn = spawnSync} = options;
  const result = spawn(process.execPath, [CLASSIFIED_RUNNER, STDIN_FLAG], {
    cwd: root,
    env: options.env,
    input: arrayJoin(testList, NEWLINE) + NEWLINE,
    stdio: [...STDIO_INPUT_THEN_INHERIT],
  });
  return result?.status ?? EXIT_FAILURE;
}

export function runClassifiedCone(tests, options = {}) {
  return executeClassifiedRunner(tests, options);
}

export function provisionDatasetFixtures(options = {}) {
  const {exists = fs.existsSync} = options;
  const dataPath = path.join(root, MOVIELENS_DATA_RELATIVE_PATH);
  const expectedDigestLine =
    `${MOVIELENS_DIGEST}  ${MOVIELENS_DATA_RELATIVE_PATH}${NEWLINE}`;
  if (exists(dataPath)) {
    const digestCheck = spawnSync(SHA_BINARY, ['--check'],
      {cwd: root, input: expectedDigestLine, encoding: UTF8});
    if ((digestCheck.status ?? EXIT_FAILURE) === EXIT_SUCCESS) {
      return EXIT_SUCCESS;
    }
  }
  process.stdout.write(
    `${LOG_PREFIX} provisioning ${MOVIELENS_DATA_RELATIVE_PATH} ` +
    `(digest-pinned, the CI gate prerequisite)${NEWLINE}`);
  const fetchResult = spawnSync(process.execPath, [MOVIELENS_FETCH_SCRIPT],
    {cwd: root, stdio: 'inherit'});
  if ((fetchResult.status ?? EXIT_FAILURE) !== EXIT_SUCCESS) {
    process.stdout.write(`${LOG_PREFIX} dataset provisioning failed${NEWLINE}`);
    return fetchResult.status ?? EXIT_FAILURE;
  }
  const digestCheck = spawnSync(SHA_BINARY, ['--check'],
    {cwd: root, input: expectedDigestLine, encoding: UTF8});
  return digestCheck.status ?? EXIT_FAILURE;
}

function executeFullCorpus(options = {}) {
  const {spawn = spawnSync} = options;
  const result = spawn(NPM, [...NPM_RUN_SILENT, FULL_CORPUS_SCRIPT],
    {cwd: root, env: options.env, stdio: STDIO_INHERIT});
  return result?.status ?? EXIT_FAILURE;
}

export function runFullCorpus(options = {}) {
  return executeFullCorpus(options);
}

// A green whole-corpus run is a fact about this commit, so it is recorded
// where it happened: a receipt in the proof authority, which the post-push
// canary consults instead of re-proving the same sha (74 min on 0f93df70c).
// Best effort by design - the gate's verdict is the tests, never the
// bookkeeping - and never reached by a cone proof, which proves no corpus.
export function recordCorpusProof(sha, options = {}) {
  const {spawn = spawnSync,
    write = (value) => process.stdout.write(value)} = options;
  if (typeof sha !== 'string' || sha.length === 0) return null;
  // Only a tree that IS that commit may mint its receipt. The gate's own run
  // is an immutable checkout of the pushed sha, but a manual invocation gates
  // HEAD plus whatever is in the tree, and a receipt minted there would let a
  // red commit's canary skip (verifier round 1, working-tree-not-proof).
  if (!treeIsCommit(sha, options)) {
    write(`${LOG_PREFIX} ${LABEL_CORPUS_RECEIPT_UNPROVED_TREE}${NEWLINE}`);
    return null;
  }
  // A receipt is pushed as refs/lagrange-proofs/<contract>/<sha>, and the
  // pre-push fast path exempts that ref only for a commit ALREADY on
  // origin/main. Inside the gate the pushed sha is by construction not there
  // yet, so recording here would re-enter the gate and hang until the bound
  // below kills it (verifier round 1 of proof-ref-push-fast-path). The
  // publisher records instead, straight after the push it verified.
  if (!commitIsPublished(sha, options)) {
    write(`${LOG_PREFIX} ${LABEL_CORPUS_RECEIPT_UNPUBLISHED}${NEWLINE}`);
    return null;
  }
  const result = spawn(process.execPath,
    [PROOF_AUTHORITY_SCRIPT, PROOF_RECORD_COMMAND, CORPUS_PROOF_ID, sha,
      PROOF_REPORT_FLAG, gateReportFile(options)],
    {cwd: root, encoding: TEXT_ENCODING, timeout: RECORD_TIMEOUT_MS});
  const recorded = result?.status === EXIT_SUCCESS;
  write(`${LOG_PREFIX} ${recorded ?
    `${LABEL_CORPUS_RECEIPT} ${sha}` :
    `${LABEL_CORPUS_RECEIPT_SKIPPED} ${stringTrim(
      String(result?.stderr || result?.stdout || EMPTY_REASON))}`}${NEWLINE}`);
  return recorded;
}

// The execution report the gate's run wrote, which the receipt rests on.
function gateReportFile(options) {
  return path.join(options.reportRoot || root, EXECUTION_REPORT_PATH);
}

// Already an ancestor of origin/main: the receipt's own push is then exempt
// from the gate, so recording cannot re-enter it.
function commitIsPublished(sha, options = {}) {
  const {git = spawnGit} = options;
  const ancestor = git([...ANCESTOR_ARGUMENTS, sha, MAIN_REMOTE_REF],
    {cwd: root, encoding: TEXT_ENCODING, env: gitProcessEnvironment()});
  return ancestor?.status === EXIT_SUCCESS;
}

// HEAD is this sha and nothing is modified: the tree the corpus ran against
// is the commit the receipt would speak for.
function treeIsCommit(sha, options = {}) {
  const {git = spawnGit} = options;
  const head = git([...HEAD_REVISION_ARGUMENTS],
    {cwd: root, encoding: TEXT_ENCODING, env: gitProcessEnvironment()});
  if (head?.status !== EXIT_SUCCESS ||
      stringTrim(String(head.stdout || EMPTY_TEXT)) !== sha) {
    return false;
  }
  const status = git([...STATUS_ARGUMENTS],
    {cwd: root, encoding: TEXT_ENCODING, env: gitProcessEnvironment()});
  return status?.status === EXIT_SUCCESS &&
    stringTrim(String(status.stdout || EMPTY_TEXT)) === EMPTY_TEXT;
}

/**
 * Run what the decision chose, and record a whole-corpus receipt only when
 * the whole corpus actually ran and passed. Every effect is injectable so the
 * seam itself has a witness: a cone proof must never mint a corpus receipt.
 * The scope WRITER is injectable too, and deliberately so - this file's own
 * witness is in the safety spine, so a witness that called the real writer
 * would stamp fullCorpus:true into the artifact ci uploads on every push, and
 * the canary would then skip the corpus for ever (verifier round 2).
 * @param {Object} plan
 * @param {{mode: string}} decision
 * @param {Object} [runners]
 * @return {number} the exit status
 */
function isPathWithinRoot(candidatePath, baseRoot) {
  try {
    const resolvedBase = fs.realpathSync(baseRoot);
    const resolvedCandidate = fs.realpathSync(candidatePath);
    const relative = path.relative(resolvedBase, resolvedCandidate);
    return Boolean(relative) &&
      !stringStartsWith(relative, ACCEPTANCE_PROOF.PARENT_SEGMENT) &&
      !path.isAbsolute(relative);
  } catch {
    return false;
  }
}

function buildPriorContinuationEntries(checkout, env, reportRoot) {
  const entries = [];
  const manifestSections = env[ACCEPTANCE_PROOF.MANIFEST_SECTIONS_ENV];
  if (typeof manifestSections === 'string' && manifestSections.length > 0 &&
      fs.existsSync(manifestSections) && isPathWithinRoot(manifestSections, reportRoot)) {
    appendArrayValue(entries, {
      allowExtraPlanned: true,
      report: {
        candidate: {sha: checkout.head, tree: checkout.tree, clean: checkout.clean},
        runs: readExecutionRuns(manifestSections),
      },
    });
  }
  const continuationDir = env[ACCEPTANCE_PROOF.CONTINUATION_DIR_ENV];
  if (typeof continuationDir === 'string' && continuationDir.length > 0) {
    appendArrayValues(entries, loadPriorContinuationEntries(continuationDir));
  }
  return entries;
}

const NO_CONTINUATION_ITEMS = Object.freeze([]);

function emptyContinuationEvidence() {
  return {
    admissibleRuns: NO_CONTINUATION_ITEMS,
    preservedFailureRuns: NO_CONTINUATION_ITEMS,
    truncatedRuns: NO_CONTINUATION_ITEMS,
    coveredFiles: new Set(),
    extraCoveredFiles: new Set(),
    invalidatedFiles: new Set(),
    refusedReasons: NO_CONTINUATION_ITEMS,
  };
}

function collectContinuationEvidence({checkout, planned, range, env, reportRoot}) {
  const eligible = Boolean(checkout.clean && checkout.head && checkout.tree &&
    range?.source !== RANGE_SOURCE.WORKTREE);
  const entries = eligible ?
    buildPriorContinuationEntries(checkout, env, reportRoot) : NO_CONTINUATION_ITEMS;
  if (entries.length === 0) return emptyContinuationEvidence();
  const base = range?.base ?? env[ACCEPTANCE_PROOF.CHECK_BASE_ENV] ?? null;
  const rangeSource = range?.source ??
    (base ? RANGE_SOURCE.ENVIRONMENT : RANGE_SOURCE.WORKTREE);
  const envelope = describeExecutionEnvelope({
    root, base, rangeSource, env,
    manifestSha256: env[ACCEPTANCE_PROOF.MANIFEST_SHA256_ENV] || null,
    repoRoot: env[ACCEPTANCE_PROOF.PUBLICATION_REPO_ROOT_ENV] || root,
    producer: ACCEPTANCE_PROOF.PRODUCER_PUBLISH,
  });
  return extractContinuationTestEvidence(entries, {
    sha: checkout.head,
    tree: checkout.tree,
    envelope,
    planned,
    authorizedProducers: [ACCEPTANCE_PROOF.PRODUCER_PUBLISH, ACCEPTANCE_PROOF.PRODUCER],
  });
}

function unionedPlanForScope(plan, extraCoveredFiles) {
  if (!extraCoveredFiles || extraCoveredFiles.size === 0) return plan;
  const existing = new Set(planTestPaths(plan));
  const tests = [...(plan.tests || [])];
  for (const file of extraCoveredFiles) {
    if (!existing.has(file)) appendArrayValue(tests, {path: file});
  }
  return {...plan, tests};
}

export function runDecision(plan, decision, runners = {}) {
  const {
    reportRoot = root,
    runFull = runFullCorpus,
    runCone = runClassifiedCone,
    record = recordCorpusProof,
    head = headRevision,
    range = null,
    env = process.env,
    checkout = null,
    writeScope = (scope) => writeProofScope({...scope, scopeRoot: reportRoot}),
    clearScope = runners.writeScope ? () => {} : () => clearProofScope({scopeRoot: reportRoot}),
  } = runners;
  const sha = head();
  const fullCorpus = decision.mode === PROOF_MODE.FULL_CORPUS;
  clearScope();
  const {status, extraCoveredFiles} = reportedGateRun(
    {reportRoot, fullCorpus, plan, range, env, checkout},
    (runnerEnv, outstanding, totalPlanned) => {
      if (outstanding.length === 0) return EXIT_SUCCESS;
      if (fullCorpus && outstanding.length === totalPlanned) return runFull({env: runnerEnv});
      return runCone(outstanding, {env: runnerEnv});
    },
  );
  // Record what this run proved only after execution succeeded, so a failed or
  // crashed run never publishes a scope artifact claiming coverage.
  if (status === EXIT_SUCCESS) {
    const scopePlan = fullCorpus ? plan : unionedPlanForScope(plan, extraCoveredFiles);
    writeScope({head: sha, fullCorpus, plan: scopePlan});
    if (fullCorpus) record(sha, {reportRoot});
  }
  return status;
}

/**
 * Run the gate's tests with the runner's execution sections on, and write the
 * execution report a receipt is recorded from: the checkout taken before
 * anything runs, the command's status, the files the run owes (the whole
 * corpus, or the cone) and every runner section (proof-receipt-bound-to-
 * validated-execution). A cone's report is what the local corpus completes.
 * @param {{reportRoot: string, fullCorpus: boolean, plan: Object,
 *   range?: Object|null, env?: Object, checkout?: Object|null}} input
 * @param {Function} run called with the environment the runner must see
 * @return {{status: number, extraCoveredFiles: Set<string>}} the run's status and unioned files
 */
export function reportedGateRun({reportRoot, fullCorpus, plan, range = null,
  env = process.env, checkout: overrideCheckout = null}, run) {
  const checkout = overrideCheckout || describeCheckout(root);
  const basePlanned = fullCorpus ? wholeCorpusFiles(root) : planTestPaths(plan);
  const continuation = collectContinuationEvidence(
    {checkout, planned: basePlanned, range, env, reportRoot});
  const outstanding = [];
  for (let index = 0; index < basePlanned.length; index += 1) {
    const file = basePlanned[index];
    if (!continuation.coveredFiles.has(file)) appendArrayValue(outstanding, file);
  }
  const sections = openExecutionSections(path.join(reportRoot, EXECUTION_SECTIONS_PATH));
  const runStatus = run({...env, [EXECUTION_SECTIONS_ENV]: sections},
    outstanding, basePlanned.length);
  const hasUnresolvedPriorFailure = continuation.preservedFailureRuns.length > 0;
  const status = hasUnresolvedPriorFailure ? EXIT_FAILURE : runStatus;
  const finalPlanned = [...basePlanned];
  for (const file of continuation.extraCoveredFiles) appendArrayValue(finalPlanned, file);
  const composedRuns = [
    ...continuation.admissibleRuns,
    ...continuation.preservedFailureRuns,
    ...readExecutionRuns(sections),
  ];
  // Bookkeeping never changes the gate's verdict: a report that cannot be
  // written is absent, and an absent report mints no receipt.
  try {
    writeExecutionReport(path.join(reportRoot, EXECUTION_REPORT_PATH), buildExecutionReport({
      candidate: {sha: checkout.head, tree: checkout.tree, clean: checkout.clean,
        identity: null},
      producer: {kind: REPORT_PRODUCER_KIND, id: `${REPORT_PRODUCER_ID_PREFIX}${process.pid}`},
      commands: [{label: fullCorpus ? REPORT_LABEL.FULL : REPORT_LABEL.CONE,
        argv: process.argv, exitStatus: status}],
      planned: finalPlanned,
      runs: composedRuns,
    }));
  } catch (error) {
    process.stdout.write(`${LOG_PREFIX} ${LABEL_REPORT_UNWRITTEN} ${error.message}${NEWLINE}`);
  }
  return {status, extraCoveredFiles: continuation.extraCoveredFiles};
}

function headRevision() {
  return resolvedCheckBaseCommit(DEFAULT_HEAD, {}, root);
}

function main() {
  const explain = arrayIncludes(process.argv, EXPLAIN_FLAG);
  const range = resolvedCheckRange(null, process.env, root);
  const plan = planChangeProof({base: range.base});
  const decision = decidePushProof({
    plan, corpusSize: classifiedCorpusSize(root), rangeSource: range.source,
  });
  process.stdout.write(renderDecision(range, plan, decision));
  // --explain exits 0 even on a REFUSED plan: for the gate a refusal is not
  // an error but the full-corpus branch, and the decision above says so.
  if (explain) return;
  if (process.env[WORKSPACE_INJECTION_ENV] && !treeIsCommit(headRevision())) {
    process.stdout.write(`${LOG_PREFIX} ${LABEL_DIRTY_GATE_CHECKOUT}${NEWLINE}`);
    process.exitCode = EXIT_FAILURE;
    return;
  }
  const datasetStatus = provisionDatasetFixtures();
  if (datasetStatus !== EXIT_SUCCESS) {
    process.exitCode = datasetStatus;
    return;
  }
  process.exitCode = runDecision(plan, decision, {range});
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
