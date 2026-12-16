#!/usr/bin/env node
// The push gate's test stage (Tier 1 daily merge gate, 2026-12-04).
//
//   node scripts/checks/push-gate-change-proof.js [--explain]
//
// Daytime pushes and PRs run a fast, bounded Tier 1 daily proof:
//   1. Direct changed-file tests + 1-hop same-subsystem importers + exact file
//      observers + the 17-file developer-smoke manifest + the safety spine and
//      the interaction witnesses of the changed source paths for every
//      non-inert range (daily-change-selection.js).
//   2. One live local 3-node MovieLens E2E cluster run exercising distributed
//      SQL, pgwire, WASI service execution, and partition affinity.
//
// Tier 2 nightly runs and Tier 3 release cuts retain the full 2,941-test corpus.
// A range that changes the proof machinery is proved under its predecessor
// (proof-machinery.js), never by an automatic whole corpus. Operators can add
// the whole corpus via LAGRANGE_PUSH_FULL_CORPUS=1, never substitute it for a
// required proof. A red execution is retained under the git common directory
// and continued by scripts/test-execution-retention.js (same-SHA continuation
// for cones and whole corpus, and corrected-candidate delta continuation for
// non-receipt-minting cones). Unknown impact refuses integration until repaired.

import {spawnSync} from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {
  clearProofScope,
  planChangeProof,
  planTestPaths,
  releaseProofSatisfiesRefusal,
  writeProofScope,
} from '../select-change-tests.js';
import {
  appendArrayValue, appendArrayValues,
} from './change-proof-string-collections.js';
import {
  PACKAGE_LOCKFILE_PATH,
  PACKAGE_MANIFEST_PATH,
  PROOF_MODE,
  PUSH_FULL_CORPUS_ENV,
  REFUSAL_RELEASE_PROOF_REQUIRED,
  SELECTION_REFUSED,
  WORKSPACE_INJECTION_ENV,
} from './change-selection-constants.js';
import {
  changedRecords, resolvedCheckBaseCommit, resolvedCheckRange, semanticPaths,
  vanishedPaths,
} from './changed-paths.js';
import {selectDailyProofPlan} from './daily-change-selection.js';
import {
  prepareSelectedObligations, refusalsHere, reportRefusals,
} from './test-resource-classification-prerequisites.js';
import {spawnGit} from './git-invocation.js';
import {gitProcessEnvironment} from './git-process-environment.js';
import {
  PROOF_MACHINERY_TEXT, loadPredecessor, proofMachineryChanges, provePredecessor,
  selectPredecessorProof,
} from './proof-machinery.js';
import {runProcessGroupSync} from './process-group-supervisor.js';
import {buildPlacementContinuation} from '../lab/placement-policy.js';
import {classifyDeltaCandidate, deltaContinuedReportInput} from '../test-execution-delta.js';
import {continuedReportInput, executeWithContinuation} from '../test-execution-retention.js';
import {waitForLoadHeadroomSync} from './wait-for-load-headroom.js';
import {CORPUS_FULL_PROOF, validatedExecution} from '../proof-authority.js';
import {DUPLICATION_CHECKER} from '../metric-report-constants.js';
import {wholeCorpusFiles} from '../plan-test-lane.js';
import {
  EXECUTION_REPORT_PATH, EXECUTION_SECTIONS_ENV, EXECUTION_SECTIONS_PATH,
  RETRY_POLICY, TEST_EXECUTION_OBLIGATION, buildExecutionReport, describeCheckout,
  executionReportProblems, openExecutionSections, readExecutionRuns, writeExecutionReport,
} from '../test-execution-report.js';

const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayMap = Function.call.bind(Array.prototype.map);

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const NEWLINE = '\n';
const INDENT = '  ';
const EXPLAIN_FLAG = '--explain';
const RELEASE_RECEIPT_REQUIRED = 'Release proof is required for this change. ' +
  'Run npm run check:release and record the result.';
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
const EXIT_FAILURE = 1;
const EXIT_SUCCESS = 0;
const MOVIELENS_3NODE_E2E_SCRIPT =
  'examples/service-data-affinity/run-movielens-3node-e2e.js';
const LABEL_CORPUS_RECEIPT = 'whole-corpus receipt for';
const LABEL_CORPUS_RECEIPT_SKIPPED = 'whole-corpus receipt not recorded:';
const PROOF_AUTHORITY_SCRIPT = 'scripts/proof-authority.js';
const PROOF_RECORD_COMMAND = 'record';
const PROOF_REPORT_FLAG = '--report';
const REPORT_PRODUCER_KIND = 'push-gate';
const REPORT_PRODUCER_ID_PREFIX = 'pid-';
const REPORT_LABEL = Object.freeze({FULL: 'full-corpus', CONE: 'cone'});
const LABEL_REPORT_UNWRITTEN = 'execution report unavailable for qualification:';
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
const LABEL_LIVE_E2E = 'live-e2e:';
const LIVE_E2E_LABEL = 'movielens-3node';
const LIVE_E2E_NONE = 'none (inert)';
const LIVE_E2E_OUTSIDE_CLOSURE = 'none (outside closure)';
const stringTrim = Function.call.bind(String.prototype.trim);
const DEFAULT_HEAD = 'HEAD';
const HEAD_REVISION_ARGUMENTS = Object.freeze(['rev-parse', DEFAULT_HEAD]);
const TREE_OF_SUFFIX = '^{tree}';
const REV_PARSE_COMMAND = 'rev-parse';
const PROBLEM_LIST_SEPARATOR = ', ';
const PROBLEM_DISPLAY_LIMIT = 10;
const CONE_VALIDATION_PREFIX = 'cone execution report refused: ';
const TEXT_ENCODING = 'utf8';
const LABEL_BECAUSE = 'because:';
const TESTS_SUFFIX = ' test(s)';
const WITNESS_SUFFIX = ' witness';

// The triggers and modes are owned by change-selection-constants.js, next to
// the selection outcomes they are decided from.
const TRIGGER = Object.freeze({
  OPERATOR: `operator: ${PUSH_FULL_CORPUS_ENV} is set`,
  REFUSED: 'selection refused',
});

/**
 * Whether the push runs its Tier 1 daily change proof or the whole corpus.
 * Under the 3-tier policy (2026-12-04), daytime pushes run bounded direct +
 * developer-smoke and safety-spine tests plus live 3-node MovieLens E2E;
 * full-corpus execution is reserved for Tier 2 nightly, Tier 3 release, or
 * explicit operator opt-in.
 * @param {{plan: object, env?: object}} input
 * @return {{mode: string, reasons: string[]}}
 */
export function decidePushProof({plan, env = process.env}) {
  const because = [];
  if (env[PUSH_FULL_CORPUS_ENV]) appendArrayValue(because, TRIGGER.OPERATOR);
  if (plan.kind === SELECTION_REFUSED) {
    appendArrayValue(because, `${TRIGGER.REFUSED}: ${plan.refusalCode}`);
    if (plan.refusalCode !== REFUSAL_RELEASE_PROOF_REQUIRED) {
      return {mode: PROOF_MODE.REFUSED, reasons: because};
    }
  }
  return {
    mode: because.length > 0 ? PROOF_MODE.FULL_CORPUS : PROOF_MODE.CHANGE_PROOF,
    reasons: because,
  };
}

// The proof-machinery paths the range changes, as decision lines; none for
// any other range.
function machineryLines(plan) {
  const machinery = proofMachineryChanges(plan.changedPaths ?? []);
  return machinery.length === 0 ? [] : [`${LOG_PREFIX} ${PROOF_MACHINERY_TEXT.MACHINERY}`,
    ...arrayMap(machinery, (line) => `${LOG_PREFIX}${INDENT}${line}`)];
}

export function renderDecision(range, plan, decision) {
  const witnesses = typeof plan.witnessCount === 'number' ?
    `, ${plan.witnessCount}${WITNESS_SUFFIX}` : '';
  const lines = [
    `${LOG_PREFIX} ${LABEL_RANGE} ${range.base || WORKTREE_RANGE_LABEL} ` +
      `(${range.source})`,
    `${LOG_PREFIX} ${LABEL_SELECTION} ${plan.kind}, ` +
      `${plan.tests.length}${TESTS_SUFFIX} ` +
      `(${plan.spineCount} spine, ${plan.selectedCount} selected${witnesses})`,
  ];
  for (let index = 0; index < plan.refusals.length; index += 1) {
    appendArrayValue(lines, `${LOG_PREFIX}${INDENT}${plan.refusals[index]}`);
  }
  const explanation = Array.isArray(plan.explanation) ? plan.explanation : [];
  for (let index = 0; index < explanation.length; index += 1) {
    appendArrayValue(lines, `${LOG_PREFIX}${INDENT}${explanation[index]}`);
  }
  appendArrayValues(lines, machineryLines(plan));
  appendArrayValue(lines, `${LOG_PREFIX} ${LABEL_MODE} ${decision.mode}`);
  if (typeof plan.runLiveE2e === 'boolean' && decision.mode === PROOF_MODE.CHANGE_PROOF) {
    const liveLabel = plan.runLiveE2e ?
      LIVE_E2E_LABEL :
      (plan.inert === true ? LIVE_E2E_NONE : LIVE_E2E_OUTSIDE_CLOSURE);
    appendArrayValue(lines, `${LOG_PREFIX} ${LABEL_LIVE_E2E} ${liveLabel}`);
  }
  for (let index = 0; index < decision.reasons.length; index += 1) {
    appendArrayValue(lines,
      `${LOG_PREFIX}${INDENT}${LABEL_BECAUSE} ${decision.reasons[index]}`);
  }
  return arrayJoin(lines, NEWLINE) + NEWLINE;
}

function executeClassifiedRunner(testList, options = {}) {
  const input = arrayJoin(testList, NEWLINE) + NEWLINE;
  const result = options.spawn ?
    options.spawn(process.execPath, [CLASSIFIED_RUNNER, STDIN_FLAG], {
      cwd: root, env: options.env, input, stdio: [...STDIO_INPUT_THEN_INHERIT],
    }) :
    runProcessGroupSync(process.execPath, [CLASSIFIED_RUNNER, STDIN_FLAG], {
      cwd: root, env: options.env, input, capture: false, stdio: [...STDIO_INPUT_THEN_INHERIT],
    });
  return result?.status ?? EXIT_FAILURE;
}

export function runClassifiedCone(tests, options = {}) {
  return executeClassifiedRunner(tests, options);
}

/**
 * Run the Tier 1 live local 3-node MovieLens end-to-end cluster check.
 * @param {{spawn?: Function, env?: Object}} [options]
 * @return {number} exit status
 */
export function runMovielens3NodeE2e(options = {}) {
  const {spawn = spawnSync} = options;
  const result = spawn(process.execPath, [MOVIELENS_3NODE_E2E_SCRIPT], {
    cwd: root,
    env: options.env,
    stdio: STDIO_INHERIT,
  });
  return result?.status ?? EXIT_FAILURE;
}

function checkDuplication() {
  const result = spawnSync(process.execPath, [DUPLICATION_CHECKER],
    {cwd: root, stdio: STDIO_INHERIT});
  return result.status ?? EXIT_FAILURE;
}

function executeFullCorpus(options = {}) {
  const result = options.spawn ?
    options.spawn(NPM, [...NPM_RUN_SILENT, FULL_CORPUS_SCRIPT],
      {cwd: root, env: options.env, stdio: STDIO_INHERIT}) :
    runProcessGroupSync(NPM, [...NPM_RUN_SILENT, FULL_CORPUS_SCRIPT],
      {cwd: root, env: options.env, capture: false, stdio: STDIO_INHERIT});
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
    [PROOF_AUTHORITY_SCRIPT, PROOF_RECORD_COMMAND, CORPUS_FULL_PROOF, sha,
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

const DUPLICATION_CONTRACT_PATTERN =
  /^scripts\/(?:check-duplication|metric-check-helpers|metric-report-(?:inputs|constants|provenance)|metric-cycle-input-facts|checks\/run-static-audits)\.js$/u;

function hasDuplicationContractChange(changedPaths) {
  for (let index = 0; index < changedPaths.length; index += 1) {
    if (DUPLICATION_CONTRACT_PATTERN.test(changedPaths[index])) return true;
  }
  return false;
}

// Full proof retains the whole-tree ratchet. Package, lockfile and duplication
// contract edits can change the analyzer or its report provenance even on a
// scoped test plan.
function runRequiredDuplicationCheck(fullCorpus, changedPaths, run) {
  if (fullCorpus || arrayIncludes(changedPaths, PACKAGE_MANIFEST_PATH) ||
      arrayIncludes(changedPaths, PACKAGE_LOCKFILE_PATH) ||
      hasDuplicationContractChange(changedPaths)) {
    return run();
  }
  return EXIT_SUCCESS;
}

function resolveDecisionRunners(runners) {
  const checkoutRoot = runners.checkoutRoot || root;
  const reportRoot = runners.reportRoot || root;
  const writeScope = runners.writeScope ||
    ((scope) => writeProofScope({...scope, scopeRoot: reportRoot}));
  const clearScope = runners.clearScope ||
    (runners.writeScope ? () => {} : () => clearProofScope({scopeRoot: reportRoot}));
  return {
    checkoutRoot,
    runFull: runFullCorpus,
    runDuplication: checkDuplication,
    runCone: runClassifiedCone,
    runLiveE2e: runMovielens3NodeE2e,
    prepare: (files) => prepareSelectedObligations(files, {root: checkoutRoot}),
    record: recordCorpusProof,
    head: headRevision,
    waitForLoad: waitForLoadHeadroomSync,
    classifyDelta: classifyDeltaCandidate,
    now: Date.now,
    log: (line) => process.stdout.write(line),
    ...runners,
    reportRoot,
    writeScope,
    clearScope,
  };
}

function liveE2eRuns(fullCorpus, plan) {
  return !fullCorpus && plan.runLiveE2e === true;
}

function runDecisionLiveE2e(fullCorpus, plan, runLiveE2e) {
  if (!liveE2eRuns(fullCorpus, plan)) return EXIT_SUCCESS;
  return runLiveE2e({env: process.env});
}

function predecessorForRange(plan, ops) {
  if (proofMachineryChanges(plan.changedPaths ?? []).length === 0) return null;
  return selectPredecessorProof({
    predecessor: ops.predecessor,
    candidateTests: planTestPaths(plan),
  });
}

function needsLivePreparation(fullCorpus, plan, selected) {
  if (fullCorpus) return false;
  return plan.runLiveE2e === true || selected?.runLiveE2e === true;
}

// ONE preparation of the gate's union before the first test of any stage:
// when the live check runs, or when proof machinery runs its predecessor union
// locally (bypassing the classified runner's placement entry). Refusals keep
// every union file sharing a refused capability; a cone-only host capability
// stays the classified runner's to place or refuse.
function prepareDecision({fullCorpus, plan, ops, selected}) {
  const machinery = selected !== null;
  if (machinery && !selected.ready) return EXIT_SUCCESS;
  const includeLive = needsLivePreparation(fullCorpus, plan, selected);
  if (!includeLive && !machinery) return EXIT_SUCCESS;
  const tests = machinery ? selected.tests : planTestPaths(plan);
  const union = includeLive ? [...new Set([...tests, MOVIELENS_3NODE_E2E_SCRIPT])] : tests;
  const here = machinery ? union : [MOVIELENS_3NODE_E2E_SCRIPT];
  const refused = refusalsHere(ops.prepare(union).refusals, here);
  if (refused.length === 0) return EXIT_SUCCESS;
  const write = ops.write ?? ((text) => process.stdout.write(text));
  return reportRefusals(write, refused);
}

function executeDecisionTests(ops) {
  const {checkoutRoot, fullCorpus, plan, runCone} = ops;
  if (!fullCorpus && plan.inert === true && planTestPaths(plan).length === 0) {
    return EXIT_SUCCESS;
  }
  const unit = fullCorpus ?
    {fullCorpus, allowDelta: false, label: REPORT_LABEL.FULL,
      planned: wholeCorpusFiles(checkoutRoot), run: (env) => ops.runFull({env}),
      outputs: checkoutRoot} :
    {fullCorpus, allowDelta: true, label: REPORT_LABEL.CONE,
      planned: planTestPaths(plan), run: (env) => runCone(planTestPaths(plan), {env}),
      outputs: checkoutRoot};
  return executeWithContinuation(ops, reportedGateRun, unit);
}

// A proof-machinery range is proved under its predecessor: the union of its
// plan and this one, executed once and admitted by the base's machinery, and
// the live run owed when either plan owes it. The operator's whole corpus then
// runs as an addition that records nothing.
function executeProof(ops) {
  const {fullCorpus, plan, sha, selected} = ops;
  if (selected === null) {
    return {status: executeDecisionTests(ops), scope: {fullCorpus, plan}, records: fullCorpus};
  }
  const proved = provePredecessor({predecessor: ops.predecessor,
    candidateTests: planTestPaths(plan), checkoutRoot: ops.checkoutRoot,
    reportRoot: ops.reportRoot, sha, write: ops.write, selected});
  return {
    status: proved.status === EXIT_SUCCESS && fullCorpus ?
      reportedGateRun({checkoutRoot: ops.checkoutRoot, reportRoot: ops.reportRoot,
        fullCorpus: true, plan, sha}, (env) => ops.runFull({env})) :
      proved.status,
    scope: {fullCorpus: false, plan: {...plan, runLiveE2e: plan.runLiveE2e === true ||
      proved.runLiveE2e === true, tests: arrayMap(proved.tests, (file) => ({path: file}))}},
    records: false,
  };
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
export function runDecision(plan, decision, runners = {}) {
  const ops = resolveDecisionRunners(runners);
  const sha = ops.head();
  const fullCorpus = decision.mode === PROOF_MODE.FULL_CORPUS;
  ops.clearScope();
  if (decision.mode === PROOF_MODE.REFUSED) return EXIT_FAILURE;
  if (plan.refusalCode === REFUSAL_RELEASE_PROOF_REQUIRED &&
      !releaseProofSatisfiesRefusal(plan, {sha})) {
    process.stderr.write(RELEASE_RECEIPT_REQUIRED + NEWLINE);
    return EXIT_FAILURE;
  }
  const selected = predecessorForRange(plan, ops);
  const preparedStatus = prepareDecision({fullCorpus, plan, ops, selected});
  if (preparedStatus !== EXIT_SUCCESS) return preparedStatus;
  const duplicationStatus = runRequiredDuplicationCheck(
    fullCorpus, plan.changedPaths, ops.runDuplication);
  if (duplicationStatus !== EXIT_SUCCESS) return duplicationStatus;
  const executed = executeProof({...ops, fullCorpus, plan, sha, selected});
  // Record what this run proved only after execution succeeded, so a failed or
  // crashed run never publishes a scope artifact claiming coverage.
  if (executed.status !== EXIT_SUCCESS) return executed.status;
  const liveE2eStatus = runDecisionLiveE2e(fullCorpus, executed.scope.plan, ops.runLiveE2e);
  if (liveE2eStatus !== EXIT_SUCCESS) return liveE2eStatus;
  ops.writeScope({head: sha, ...executed.scope});
  if (executed.records) ops.record(sha, {reportRoot: ops.reportRoot});
  return EXIT_SUCCESS;
}

function subjectTreeOf(checkoutRoot, sha) {
  const tree = spawnGit([REV_PARSE_COMMAND, `${sha}${TREE_OF_SUFFIX}`], {
    cwd: checkoutRoot, encoding: TEXT_ENCODING, env: gitProcessEnvironment(),
  });
  return tree?.status === EXIT_SUCCESS ? stringTrim(String(tree.stdout)) : null;
}

function validateConeExecution({checkoutRoot, sha, report, requiredFiles, allowDelta}) {
  const {problems} = executionReportProblems(report, {
    sha,
    tree: subjectTreeOf(checkoutRoot, sha),
    retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
    requiredFiles,
    allowDelta,
  });
  if (problems.length > 0) {
    const shown = problems.slice(0, PROBLEM_DISPLAY_LIMIT);
    const omitted = problems.length - shown.length;
    const summary = arrayJoin(
      arrayMap(shown, (entry) => `${entry.code} (${entry.detail})`),
      PROBLEM_LIST_SEPARATOR,
    );
    const suffix = omitted > 0 ? ` (+${omitted} more)` : EMPTY_TEXT;
    throw new Error(`${CONE_VALIDATION_PREFIX}${summary}${suffix}`);
  }
}

/**
 * Run the gate's tests with the runner's execution sections on, and write the
 * execution report a receipt is recorded from: the checkout taken before
 * anything runs, the command's status, the files the run owes (the whole
 * corpus, or the cone) and every runner section (proof-receipt-bound-to-
 * validated-execution). A cone's report is what the local corpus completes.
 * @param {{reportRoot: string, checkoutRoot?: string, fullCorpus: boolean, plan: Object,
 *   sha: string, sectionsFile?: string, continued?: Object, deltaContinued?: Object}} input
 * @param {Function} run called with the environment the runner must see
 * @return {number} the run's status
 */
export function reportedGateRun({reportRoot, checkoutRoot = root, fullCorpus, plan, sha,
  sectionsFile = path.join(reportRoot, EXECUTION_SECTIONS_PATH), continued = null,
  deltaContinued = null}, run) {
  const checkout = describeCheckout(checkoutRoot);
  const sections = openExecutionSections(sectionsFile);
  const status = run({...process.env, [EXECUTION_SECTIONS_ENV]: sections});
  try {
    const input = gateReportInput({checkout, checkoutRoot, fullCorpus, plan, status,
      runs: readExecutionRuns(sections)});
    let composed = input;
    if (deltaContinued) composed = deltaContinuedReportInput(input, deltaContinued, sha);
    else if (continued) composed = continuedReportInput(input, continued, sha);
    else {
      const placed = buildPlacementContinuation(input.runs, input.planned, status);
      if (placed !== null) composed = {...input, continuation: placed};
    }
    const report = buildExecutionReport(composed);
    writeExecutionReport(path.join(reportRoot, EXECUTION_REPORT_PATH), report);
    if (status === EXIT_SUCCESS) {
      if (fullCorpus) {
        validatedExecution({proofId: CORPUS_FULL_PROOF, sha, report, cwd: checkoutRoot});
      } else {
        validateConeExecution({
          checkoutRoot,
          sha,
          report,
          requiredFiles: composed.planned,
          allowDelta: Boolean(deltaContinued || report.deltaContinuation),
        });
      }
    }
  } catch (error) {
    process.stderr.write(`${LOG_PREFIX} ${LABEL_REPORT_UNWRITTEN} ${error.message}${NEWLINE}`);
    if (status === EXIT_SUCCESS) return EXIT_FAILURE;
  }
  return status;
}

// The report input one gate run writes: its one command is a test execution,
// its status the runner's, and it names the runs that account for it.
function gateReportInput({checkout, checkoutRoot, fullCorpus, plan, status, runs}) {
  return {
    candidate: {sha: checkout.head, tree: checkout.tree, clean: checkout.clean, identity: null},
    producer: {kind: REPORT_PRODUCER_KIND, id: `${REPORT_PRODUCER_ID_PREFIX}${process.pid}`},
    commands: [{label: fullCorpus ? REPORT_LABEL.FULL : REPORT_LABEL.CONE, argv: process.argv,
      exitStatus: status, obligation: TEST_EXECUTION_OBLIGATION,
      runs: Array.from(runs, (run) => run.runId)}],
    planned: fullCorpus ? wholeCorpusFiles(checkoutRoot) : planTestPaths(plan),
    runs,
  };
}

function headRevision() {
  return resolvedCheckBaseCommit(DEFAULT_HEAD, {}, root);
}

function buildPushProofPlan(range, records, env = process.env) {
  if (env[PUSH_FULL_CORPUS_ENV]) {
    return planChangeProof({base: range.base});
  }
  return selectDailyProofPlan({
    root,
    changedPaths: semanticPaths(records),
    vanishedPaths: vanishedPaths(records),
  });
}

async function main() {
  const explain = arrayIncludes(process.argv, EXPLAIN_FLAG);
  const range = resolvedCheckRange(null, process.env, root);
  const records = changedRecords({root, base: range.base});
  const plan = buildPushProofPlan(range, records, process.env);
  const decision = decidePushProof({plan, env: process.env});
  process.stdout.write(renderDecision(range, plan, decision));
  // Explanation inspects the decision without running its obligations.
  if (explain) return;
  if (process.env[WORKSPACE_INJECTION_ENV] && !treeIsCommit(headRevision())) {
    process.stdout.write(`${LOG_PREFIX} ${LABEL_DIRTY_GATE_CHECKOUT}${NEWLINE}`);
    process.exitCode = EXIT_FAILURE;
    return;
  }
  if (decision.mode === PROOF_MODE.REFUSED) {
    clearProofScope();
    process.exitCode = EXIT_FAILURE;
    return;
  }
  const machinery = proofMachineryChanges(plan.changedPaths ?? []).length > 0;
  const loaded = machinery ?
    await loadPredecessor({root, base: range.base, changedPaths: semanticPaths(records),
      vanishedPaths: vanishedPaths(records)}) : {};
  if (loaded.problem) {
    process.stdout.write(`${LOG_PREFIX} ${loaded.problem}${NEWLINE}`);
    clearProofScope();
    process.exitCode = EXIT_FAILURE;
    return;
  }
  try {
    process.exitCode = runDecision(plan, decision, {predecessor: loaded.predecessor});
  } finally {
    loaded.predecessor?.remove();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
