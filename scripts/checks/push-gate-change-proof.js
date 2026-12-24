#!/usr/bin/env node
// The push gate's test stage (Tier 1 daily merge gate, 2026-12-04).
//   node scripts/checks/push-gate-change-proof.js [--explain|--plan-summary|--plan-json]
// Runs bounded direct + smoke + safety-spine tests plus live 3-node MovieLens E2E;
// proof-machinery edits run under their trusted predecessor (proof-machinery.js).

import {spawnSync} from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {
  clearProofScope, planTestPaths, releaseProofSatisfiesRefusal, writeProofScope,
} from '../select-change-tests.js';
import {canonicalizeDirectoryPath, isDirectExecution} from '../entrypoint-identity.js';
import {appendArrayValue, appendArrayValues} from './change-proof-string-collections.js';
import {
  formatPushGateChangeProofHelp, parsePushGateChangeProofArgs, validateNpmConfigEnv,
} from './change-selection-cli.js';
import {
  PROOF_MODE, PUSH_FULL_CORPUS_ENV, REFUSAL_RELEASE_PROOF_REQUIRED,
  SELECTION_REFUSED, WORKSPACE_INJECTION_ENV,
} from './change-selection-constants.js';
import {loadResourceManifest} from './test-resource-classification.js';
import {
  resolvedCheckBaseCommit, resolvedCheckRange, semanticPaths, vanishedPaths,
} from './changed-paths.js';
import {selectDailyProofPlan} from './daily-change-selection.js';
import {REQUIRES_DOCKER} from './test-resource-classification-constants.js';
import {
  prepareSelectedObligations, refusalsHere, reportRefusals,
} from './test-resource-classification-prerequisites.js';
import {spawnGit} from './git-invocation.js';
import {gitProcessEnvironment} from './git-process-environment.js';
import {
  PROOF_MACHINERY_TEXT, loadPredecessor, proofMachineryChanges, provePredecessor,
  selectPredecessorProof,
} from './proof-machinery.js';
import {
  buildEffectivePushProofPlan, extractCommittedCliArgs, isDuplicationRequired,
  readManifestCommandIds, resolveEffectiveChangedRecords,
} from './push-gate-effective-plan.js';
import {LIVE_PHASE_STATUS} from '../predecessor-progress-retention.js';
import {classifyDeltaCandidate, deltaContinuedReportInput} from '../test-execution-delta.js';
import {continuedReportInput, executeWithContinuation} from '../test-execution-retention.js';
import {
  groupInvocationsBySemanticContext, invocationContextEnv,
} from '../test-execution-invocation-dispatch.js';
import {waitForLoadHeadroomSync} from './wait-for-load-headroom.js';
import {CORPUS_FULL_PROOF, validatedExecution} from '../proof-authority.js';
import {DUPLICATION_CHECKER} from '../metric-report-constants.js';
import {FLEET_ACCOUNTING_ENV, FLEET_PLAN_DIGEST_ENV} from '../lab/fleet-accounting.js';
import {
  FLEET_REFUSAL_CODE, FleetOnlyRefusalError, formatOutstandingObligations, isFleetOnlyMode,
} from '../lab/fleet-policy.js';
import {
  runDuplicationOnFleetSync, runMovielens3NodeE2eOnFleetSync,
} from '../lab/fleet-gate-dispatch.js';
import {wholeCorpusFiles} from '../plan-test-lane.js';
import {
  EXECUTION_REPORT_PATH, EXECUTION_SECTIONS_ENV, EXECUTION_SECTIONS_PATH,
  TEST_EXECUTION_OBLIGATION, buildExecutionReport, describeCheckout, openExecutionSections,
  RETRY_POLICY, executionReportProblems, readExecutionRuns, writeExecutionReport,
} from '../test-execution-report.js';

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayFlatMap = Function.call.bind(Array.prototype.flatMap);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySlice = Function.call.bind(Array.prototype.slice);

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const NEWLINE = '\n';
const INDENT = '  ';
const PLACEMENT_ENV = 'LAGRANGE_PLACEMENT';
const DEFAULT_PLACEMENT_MODE = 'auto';
const CLI_ENTRYPOINT = 'push-gate-change-proof';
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
const CANDIDATE_FULL_CORPUS_REPORT_PATH =
  'test-output/reports/candidate-full-corpus-execution-report.json';
const CANDIDATE_FULL_CORPUS_SECTIONS_PATH =
  'test-output/reports/candidate-full-corpus-execution-sections.ndjson';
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
const STATUS_ARGUMENTS = Object.freeze(['status', '--porcelain', '--untracked-files=normal']);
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
const stringTrim = Function.call.bind(String.prototype.trim);
const DEFAULT_HEAD = 'HEAD';
const HEAD_REVISION_ARGUMENTS = Object.freeze(['rev-parse', DEFAULT_HEAD]);
const TEXT_ENCODING = 'utf8';
const LABEL_BECAUSE = 'because:';
const TESTS_SUFFIX = ' test(s)';
const WITNESS_SUFFIX = ' witness';
const PLAN_DIGEST_MISMATCH_PREFIX = 'authoritative planDigest mismatch: ';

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
  if (typeof plan.runLiveE2e === 'boolean') {
    appendArrayValue(lines,
      `${LOG_PREFIX} ${LABEL_LIVE_E2E} ${plan.runLiveE2e ? LIVE_E2E_LABEL : LIVE_E2E_NONE}`);
  }
  for (let index = 0; index < decision.reasons.length; index += 1) {
    appendArrayValue(lines,
      `${LOG_PREFIX}${INDENT}${LABEL_BECAUSE} ${decision.reasons[index]}`);
  }
  return arrayJoin(lines, NEWLINE) + NEWLINE;
}

function executeClassifiedRunner(testList, options = {}) {
  const {spawn = spawnSync} = options;
  const groups = groupInvocationsBySemanticContext(options.invocations, testList);
  let firstFailure = EXIT_SUCCESS;
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index];
    const groupEnv = invocationContextEnv(options.env, group.context);
    const result = spawn(process.execPath, [CLASSIFIED_RUNNER, STDIN_FLAG, ...group.cliArgs], {
      cwd: root,
      env: groupEnv,
      input: arrayJoin(group.files, NEWLINE) + NEWLINE,
      stdio: [...STDIO_INPUT_THEN_INHERIT],
    });
    const status = result?.status ?? EXIT_FAILURE;
    if (firstFailure === EXIT_SUCCESS && status !== EXIT_SUCCESS) firstFailure = status;
  }
  return firstFailure;
}

export function runClassifiedCone(tests, options = {}) {
  return executeClassifiedRunner(tests, options);
}

export function runMovielens3NodeE2e(options = {}) {
  const env = options.env ?? process.env;
  if (!options.spawn && isFleetOnlyMode(env)) {
    return runMovielens3NodeE2eOnFleetSync({root: options.root || root, env});
  }
  const {spawn = spawnSync} = options;
  const result = spawn(process.execPath, [MOVIELENS_3NODE_E2E_SCRIPT], {
    cwd: root,
    env,
    stdio: STDIO_INHERIT,
  });
  return result?.status ?? EXIT_FAILURE;
}

function checkDuplication(options = {}) {
  const env = options.env ?? process.env;
  if (isFleetOnlyMode(env)) {
    return runDuplicationOnFleetSync({root: options.root || root, env});
  }
  const result = spawnSync(process.execPath, [DUPLICATION_CHECKER],
    {cwd: root, stdio: STDIO_INHERIT});
  return result.status ?? EXIT_FAILURE;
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

// Full corpus receipt recorded after push (best effort).
export function recordCorpusProof(sha, options = {}) {
  const {spawn = spawnSync,
    write = (value) => process.stdout.write(value)} = options;
  if (typeof sha !== 'string' || sha.length === 0) return null;
  if (!treeIsCommit(sha, options)) {
    write(`${LOG_PREFIX} ${LABEL_CORPUS_RECEIPT_UNPROVED_TREE}${NEWLINE}`);
    return null;
  }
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

// Full proof retains the whole-tree ratchet. Package, lockfile and duplication
// contract edits can change the analyzer or its report provenance even on a
// scoped test plan.
function runRequiredDuplicationCheck(fullCorpus, changedPaths, run) {
  if (isDuplicationRequired(fullCorpus, changedPaths)) return run();
  return EXIT_SUCCESS;
}

function resolveDecisionRunners(runners) {
  const checkoutRoot = runners.checkoutRoot || root;
  const reportRoot = runners.reportRoot || root;
  const write = runners.write ?? defaultMachinePlanWrite;
  const writeScope = runners.writeScope ||
    ((scope) => writeProofScope({...scope, scopeRoot: reportRoot}));
  const clearScope = runners.clearScope ||
    (runners.writeScope ? () => {} : () => clearProofScope({scopeRoot: reportRoot}));
  return {
    checkoutRoot, runFull: runFullCorpus, runDuplication: checkDuplication,
    runCone: runClassifiedCone, runLiveE2e: runMovielens3NodeE2e,
    prepare: (files) => prepareSelectedObligations(files, {root: checkoutRoot}),
    record: recordCorpusProof, head: headRevision, waitForLoad: waitForLoadHeadroomSync,
    classifyDelta: classifyDeltaCandidate, now: Date.now,
    log: defaultMachinePlanWrite, ...runners, reportRoot, write, writeScope, clearScope,
  };
}

function liveE2eRuns(plan) {
  return plan.runLiveE2e === true;
}
function runDecisionLiveE2e(plan, runLiveE2e, env = process.env) {
  return liveE2eRuns(plan) ? runLiveE2e({env}) : EXIT_SUCCESS;
}
function selectedPlanTestPaths(plan) {
  return Array.isArray(plan?.tests) ? planTestPaths(plan) : [];
}
function predecessorForRange(plan, ops) {
  if (proofMachineryChanges(plan.changedPaths ?? []).length === 0) return null;
  return selectPredecessorProof({
    predecessor: ops.predecessor, candidateTests: selectedPlanTestPaths(plan),
  });
}
function needsLivePreparation(plan, selected) {
  return plan.runLiveE2e === true || selected?.runLiveE2e === true;
}
function additiveFullPlanned(checkoutRoot, plan) {
  return [...new Set([...wholeCorpusFiles(checkoutRoot), ...selectedPlanTestPaths(plan)])].sort();
}

function prepareDecision({plan, ops, selected}) {
  if (isFleetOnlyMode(ops.env ?? process.env)) return EXIT_SUCCESS;
  const machinery = selected !== null;
  const includeLive = needsLivePreparation(plan, selected);
  if (!includeLive && !machinery) return EXIT_SUCCESS;
  const tests = machinery ? selected.tests : selectedPlanTestPaths(plan);
  const union = includeLive ? [...new Set([...tests, MOVIELENS_3NODE_E2E_SCRIPT])] : tests;
  const here = machinery ? union : [MOVIELENS_3NODE_E2E_SCRIPT];
  const refused = refusalsHere(ops.prepare(union).refusals, here);
  if (refused.length === 0) return EXIT_SUCCESS;
  return reportRefusals(ops.write, refused);
}

function executeAdditiveFullCorpus(ops, env) {
  const fullStatus = ops.runFull({env});
  if (fullStatus !== EXIT_SUCCESS) return fullStatus;
  const corpus = wholeCorpusFiles(ops.checkoutRoot);
  const corpusSet = new Set(corpus);
  const daily = selectedPlanTestPaths(ops.plan);
  const extraDaily = [];
  for (let index = 0; index < daily.length; index += 1) {
    if (!corpusSet.has(daily[index])) appendArrayValue(extraDaily, daily[index]);
  }
  if (extraDaily.length === 0) return fullStatus;
  return ops.runCone(extraDaily, {env});
}

function executeDecisionTests(ops) {
  const {checkoutRoot, fullCorpus, plan, runCone} = ops;
  const dailyTests = selectedPlanTestPaths(plan);
  if (!fullCorpus && plan.inert === true && dailyTests.length === 0) {
    return EXIT_SUCCESS;
  }
  const unit = fullCorpus ?
    {fullCorpus, allowDelta: false, label: REPORT_LABEL.FULL,
      planned: additiveFullPlanned(checkoutRoot, plan),
      run: (env) => executeAdditiveFullCorpus(ops, env),
      outputs: checkoutRoot} :
    {fullCorpus, allowDelta: true, label: REPORT_LABEL.CONE,
      planned: dailyTests, run: (env) => runCone(dailyTests, {env}),
      outputs: checkoutRoot};
  return executeWithContinuation(ops, reportedGateRun, unit);
}

// A proof-machinery range is proved under its predecessor: the union of its
// plan and this one, executed once and admitted by the base's machinery, and
// the live run owed when either plan owes it. The operator's whole corpus then
// runs as an addition into its own report file so predecessor admission stays
// distinct and unoverwritten.
function executeProof(ops) {
  const {fullCorpus, plan, sha, selected} = ops;
  if (selected === null) {
    return {status: executeDecisionTests(ops), scope: {fullCorpus, plan}, records: fullCorpus};
  }
  const proved = provePredecessor({predecessor: ops.predecessor,
    candidateTests: selectedPlanTestPaths(plan), checkoutRoot: ops.checkoutRoot,
    reportRoot: ops.reportRoot, sha, write: ops.write, selected, now: ops.now,
    candidateRunLiveE2e: plan.runLiveE2e === true,
    nonTestObligations: ops.nonTestObligations ?? {},
    progressDirectory: ops.progressDirectory ?? null, env: ops.env ?? process.env});
  return {
    status: proved.status === EXIT_SUCCESS && fullCorpus ?
      reportedGateRun({checkoutRoot: ops.checkoutRoot, reportRoot: ops.reportRoot,
        reportFile: path.join(ops.reportRoot, CANDIDATE_FULL_CORPUS_REPORT_PATH),
        sectionsFile: path.join(ops.reportRoot, CANDIDATE_FULL_CORPUS_SECTIONS_PATH),
        fullCorpus: true, plan, sha}, (env) => executeAdditiveFullCorpus(ops, env)) :
      proved.status,
    scope: {fullCorpus: false, plan: {...plan, runLiveE2e: plan.runLiveE2e === true ||
      proved.runLiveE2e === true, tests: arrayMap(proved.tests, (file) => ({path: file}))}},
    records: false,
    progressState: proved.progressState ?? null,
    livePhase: proved.livePhase ?? null,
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
function writeEffectiveRefusals(effective, write) {
  const code = effective.refusalCode ? ` (${effective.refusalCode})` : EMPTY_TEXT;
  const refusals = Array.isArray(effective.refusals) && effective.refusals.length > 0 ?
    effective.refusals : [EMPTY_REASON];
  for (let index = 0; index < refusals.length; index += 1) {
    write(`${LOG_PREFIX}${code} ${refusals[index]}${NEWLINE}`);
  }
}

function hasFleetHardCapabilityRefusal(ops, env) {
  if (!isFleetOnlyMode(env)) return false;
  const hard = arrayFilter(
    ops.effective?.fleetPlan?.capabilityRefusals ?? [],
    (entry) => entry.capability === REQUIRES_DOCKER,
  );
  if (hard.length === 0) return false;
  const outstanding = arrayFlatMap(hard, (entry) =>
    arrayMap(entry.files, (file) => ({file, reason: entry.reason})));
  const err = new FleetOnlyRefusalError(
    FLEET_REFUSAL_CODE.PREDECESSOR_CLOSURE_UNPLACEABLE,
    `fleet proof refused: ${outstanding.length} test(s) require unavailable sandbox capability`,
    {outstanding},
  );
  ops.write(`${formatOutstandingObligations(err)}${NEWLINE}`);
  return true;
}

function hasPreDispatchRefusal({plan, decision, sha, ops, env}) {
  if (decision.mode === PROOF_MODE.REFUSED) return true;
  if (plan.refusalCode === REFUSAL_RELEASE_PROOF_REQUIRED &&
      !releaseProofSatisfiesRefusal(plan, {sha})) {
    process.stderr.write(RELEASE_RECEIPT_REQUIRED + NEWLINE);
    return true;
  }
  if (ops.effective?.ok === false) {
    writeEffectiveRefusals(ops.effective, ops.write);
    return true;
  }
  if (hasFleetHardCapabilityRefusal(ops, env)) return true;
  const manifestInfo = readManifestCommandIds(ops.checkoutRoot);
  if (!manifestInfo.ok) {
    ops.write(`${LOG_PREFIX} ${manifestInfo.error}${NEWLINE}`);
    return true;
  }
  return false;
}

function resolveDispatchPlanEnv(baseEnv, effective) {
  const injected = typeof baseEnv[FLEET_PLAN_DIGEST_ENV] === 'string' ?
    stringTrim(baseEnv[FLEET_PLAN_DIGEST_ENV]) : EMPTY_TEXT;
  const computed = typeof effective?.planDigest === 'string' ?
    stringTrim(effective.planDigest) : EMPTY_TEXT;
  if (injected.length > 0 && (effective != null || computed.length > 0) &&
      injected !== computed) {
    throw new FleetOnlyRefusalError(
      FLEET_REFUSAL_CODE.ACCOUNTING_INVALID,
      `${PLAN_DIGEST_MISMATCH_PREFIX}${injected} !== ${computed}`,
    );
  }
  const fleetContext = isFleetOnlyMode(baseEnv) ||
    (typeof baseEnv[FLEET_ACCOUNTING_ENV] === 'string' &&
      stringTrim(baseEnv[FLEET_ACCOUNTING_ENV]).length > 0);
  return !injected && computed && fleetContext ?
    {...baseEnv, [FLEET_PLAN_DIGEST_ENV]: computed} : baseEnv;
}

export function runDecision(plan, decision, runners = {}) {
  const ops = resolveDecisionRunners(runners);
  const dispatchEnv = resolveDispatchPlanEnv(ops.env ?? process.env, ops.effective);
  const sha = ops.head();
  const fullCorpus = decision.mode === PROOF_MODE.FULL_CORPUS;
  ops.clearScope();
  if (hasPreDispatchRefusal({plan, decision, sha, ops, env: dispatchEnv})) return EXIT_FAILURE;
  const selected = predecessorForRange(plan, ops);
  if (selected !== null && !selected.ready) {
    ops.write(`${LOG_PREFIX} ${selected.blocked}${NEWLINE}`);
    return EXIT_FAILURE;
  }
  const preparedStatus = prepareDecision({plan, ops: {...ops, env: dispatchEnv}, selected});
  if (preparedStatus !== EXIT_SUCCESS) return preparedStatus;
  const duplicationStatus = runRequiredDuplicationCheck(
    fullCorpus, plan.changedPaths, () => ops.runDuplication({env: dispatchEnv}));
  if (duplicationStatus !== EXIT_SUCCESS) return duplicationStatus;
  const executed = executeProof({
    ...ops, env: dispatchEnv, fullCorpus, plan, sha, selected,
    nonTestObligations: {
      preparation: LIVE_PHASE_STATUS.PASSED,
      duplication: LIVE_PHASE_STATUS.PASSED,
    },
  });
  if (executed.status !== EXIT_SUCCESS) return executed.status;
  const verifiedLiveArtifacts = Object.keys(executed.livePhase?.artifactDigests ?? {}).length > 0;
  const reuseVerifiedLive = executed.livePhase?.required === true &&
    executed.livePhase.status === LIVE_PHASE_STATUS.PASSED && verifiedLiveArtifacts;
  const liveE2eStatus = reuseVerifiedLive ?
    EXIT_SUCCESS : runDecisionLiveE2e(executed.scope.plan, ops.runLiveE2e, dispatchEnv);
  if (!reuseVerifiedLive && executed.progressState &&
      ops.predecessor?.progress?.updatePredecessorLivePhase) {
    ops.predecessor.progress.updatePredecessorLivePhase({
      directory: executed.progressState.directory,
      bindingDigest: executed.progressState.bindingDigest,
      livePhase: {
        required: executed.scope.plan.runLiveE2e === true,
        status: executed.scope.plan.runLiveE2e === true ?
          (liveE2eStatus === EXIT_SUCCESS ? LIVE_PHASE_STATUS.PASSED : LIVE_PHASE_STATUS.FAILED) :
          LIVE_PHASE_STATUS.NOT_REQUIRED,
      },
      now: ops.now(),
    });
  }
  if (liveE2eStatus !== EXIT_SUCCESS) return liveE2eStatus;
  ops.writeScope({head: sha, ...executed.scope});
  if (executed.records) ops.record(sha, {reportRoot: ops.reportRoot});
  return EXIT_SUCCESS;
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
  reportFile = path.join(reportRoot, EXECUTION_REPORT_PATH),
  sectionsFile = path.join(reportRoot, EXECUTION_SECTIONS_PATH), continued = null,
  deltaContinued = null}, run) {
  const checkout = describeCheckout(checkoutRoot);
  const frozenConeFiles = [...selectedPlanTestPaths(plan)];
  const sections = openExecutionSections(sectionsFile);
  const status = run({...process.env, [EXECUTION_SECTIONS_ENV]: sections});
  try {
    const expectedFiles = fullCorpus ?
      additiveFullPlanned(checkoutRoot, plan) : frozenConeFiles;
    const input = gateReportInput({checkout, fullCorpus, expectedFiles, status,
      runs: readExecutionRuns(sections)});
    let composed = input;
    if (deltaContinued) composed = deltaContinuedReportInput(input, deltaContinued, sha);
    else if (continued) composed = continuedReportInput(input, continued, sha);
    const report = buildExecutionReport(composed);
    writeExecutionReport(reportFile, report);
    const ownCheckout = canonicalizeDirectoryPath(checkoutRoot) === canonicalizeDirectoryPath(root);
    const requireClean = Boolean(
      checkout.clean ||
      (ownCheckout && (process.env[WORKSPACE_INJECTION_ENV] || process.env.CI)),
    );
    if (fullCorpus && status === EXIT_SUCCESS) {
      if (requireClean) {
        validatedExecution({proofId: CORPUS_FULL_PROOF, sha, report, cwd: checkoutRoot});
      }
      const additive = executionReportProblems(report, {sha, tree: checkout.tree,
        requiredFiles: expectedFiles, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
        allowPlacement: !requireClean, requireClean, root: checkoutRoot});
      if (additive.problems.length > 0) throw new Error(JSON.stringify(additive.problems[0]));
    } else if (status === EXIT_SUCCESS && (expectedFiles.length > 0 || plan?.inert !== true)) {
      const checked = executionReportProblems(report, {sha, tree: checkout.tree,
        requiredFiles: expectedFiles, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
        allowDelta: Boolean(deltaContinued), allowPlacement: true, requireClean,
        root: checkoutRoot});
      if (checked.problems.length > 0) throw new Error(JSON.stringify(checked.problems[0]));
    }
  } catch (error) {
    process.stderr.write(`${LOG_PREFIX} ${LABEL_REPORT_UNWRITTEN} ${error.message}${NEWLINE}`);
    if (status === EXIT_SUCCESS) return EXIT_FAILURE;
  }
  return status;
}

// The report input one gate run writes: its one command is a test execution,
// its status the runner's, and it names the runs that account for it.
function gateReportInput({checkout, fullCorpus, expectedFiles, status, runs}) {
  return {
    candidate: {sha: checkout.head, tree: checkout.tree, clean: checkout.clean, identity: null},
    producer: {kind: REPORT_PRODUCER_KIND, id: `${REPORT_PRODUCER_ID_PREFIX}${process.pid}`},
    commands: [{label: fullCorpus ? REPORT_LABEL.FULL : REPORT_LABEL.CONE, argv: process.argv,
      exitStatus: status, obligation: TEST_EXECUTION_OBLIGATION,
      runs: Array.from(runs, (run) => run.runId)}],
    planned: [...expectedFiles],
    runs,
  };
}

function headRevision() {
  return resolvedCheckBaseCommit(DEFAULT_HEAD, {}, root);
}

function buildPushProofPlan(records, baseCommit = null) {
  return selectDailyProofPlan({
    root,
    changedPaths: semanticPaths(records),
    vanishedPaths: vanishedPaths(records),
    baseCommit,
  });
}

function defaultMachinePlanWrite(text) {
  process.stdout.write(text);
}

function formatMachinePlan(effective) {
  return `${JSON.stringify(effective, null, 2)}${NEWLINE}`;
}

async function loadPlanSummaryFormatter() {
  const {renderPushGatePlanSummary} = await import('./push-gate-plan-summary.js');
  return (effective) => {
    const {base, head} = effective.range;
    return renderPushGatePlanSummary(effective, {
      baseCommit: base === null ? null : resolvedCheckBaseCommit(base, {}, root),
      exactCheckout: head !== null && treeIsCommit(head),
      checkoutRoot: root,
    });
  };
}

async function loadExplainFormatter(range, plan, decision) {
  const {renderPushGateExplain} = await import('./push-gate-plan-summary.js');
  const decisionText = renderDecision(range, plan, decision);
  const manifest = loadResourceManifest(root);
  const resourceClasses = manifest.ok ? manifest.manifest.classes : null;
  const requestedPlacement = process.env[PLACEMENT_ENV] || DEFAULT_PLACEMENT_MODE;
  return (effective) => renderPushGateExplain(decisionText, effective, {
    resourceClasses, requestedPlacement,
  });
}

const DEFAULT_MACHINE_PLAN_DEPS = Object.freeze({
  checkoutRoot: root,
  loadPredecessorFn: loadPredecessor,
  buildPlan: buildEffectivePushProofPlan,
  format: formatMachinePlan,
  write: defaultMachinePlanWrite,
});

export async function emitMachinePlan(input) {
  const {range, records, plan, decision} = input;
  const deps = {...DEFAULT_MACHINE_PLAN_DEPS, ...input};
  const env = deps.env ?? process.env;
  const machinery = proofMachineryChanges(plan.changedPaths ?? []).length > 0;
  const loaded = machinery && decision.mode !== PROOF_MODE.REFUSED ?
    await deps.loadPredecessorFn({
      root: deps.checkoutRoot,
      base: range.base,
      changedPaths: semanticPaths(records),
      vanishedPaths: vanishedPaths(records),
    }) : {};
  try {
    const effective = deps.buildPlan({
      root: deps.checkoutRoot, range, plan, decision,
      predecessor: loaded.predecessor ?? null,
      predecessorProblem: loaded.problem ?? null,
      head: deps.head ?? null, committed: deps.committed === true, env,
    });
    deps.write(deps.format(effective));
    return effective;
  } finally {
    loaded.predecessor?.remove?.();
  }
}

async function executeGateDecision(
  range, records, plan, decision, {head = null, committed = false} = {},
) {
  if (process.env[WORKSPACE_INJECTION_ENV] && !treeIsCommit(headRevision())) {
    process.stdout.write(`${LOG_PREFIX} ${LABEL_DIRTY_GATE_CHECKOUT}${NEWLINE}`);
    clearProofScope();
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
    const effective = buildEffectivePushProofPlan({
      root, range, plan, decision, predecessor: loaded.predecessor ?? null,
      predecessorProblem: null, head, committed, env: process.env,
    });
    resolveDispatchPlanEnv(process.env, effective);
    const {renderPushGateExecutionBanner} = await import('./push-gate-plan-summary.js');
    const manifest = loadResourceManifest(root);
    const requestedPlacement = process.env[PLACEMENT_ENV] || DEFAULT_PLACEMENT_MODE;
    process.stdout.write(renderPushGateExecutionBanner(effective, {
      resourceClasses: manifest.ok ? manifest.manifest.classes : null, requestedPlacement,
    }));
    process.exitCode = runDecision(plan, decision, {predecessor: loaded.predecessor, effective});
  } finally {
    loaded.predecessor?.remove();
  }
}

async function main() {
  const envCheck = validateNpmConfigEnv(CLI_ENTRYPOINT, process.env);
  const splitArgs = envCheck.ok ? extractCommittedCliArgs(arraySlice(process.argv, 2)) : envCheck;
  const invocation = splitArgs.ok ? parsePushGateChangeProofArgs(splitArgs.rest) : splitArgs;
  if (!invocation.ok) {
    process.stderr.write(`${invocation.error}${NEWLINE}`);
    process.exitCode = EXIT_FAILURE;
    return;
  }
  if (invocation.help) {
    process.stdout.write(formatPushGateChangeProofHelp());
    return;
  }
  const committed = splitArgs.committed === true;
  const head = splitArgs.head ?? null;
  const range = resolvedCheckRange(invocation.base, process.env, root);
  const records = resolveEffectiveChangedRecords({root, base: range.base, head, committed});
  const plan = buildPushProofPlan(records, range.base);
  const decision = decidePushProof({plan, env: process.env});
  if (invocation.planJson || invocation.planSummary || invocation.explain) {
    let format = formatMachinePlan;
    if (invocation.planSummary) format = await loadPlanSummaryFormatter();
    else if (invocation.explain) format = await loadExplainFormatter(range, plan, decision);
    const effective = await emitMachinePlan({
      range, records, plan, decision, head, committed, format,
    });
    process.exitCode = effective.exitCode;
    return;
  }
  process.stdout.write(renderDecision(range, plan, decision));
  await executeGateDecision(range, records, plan, decision, {head, committed});
}

if (isDirectExecution(import.meta.url, process.argv[1])) await main();
