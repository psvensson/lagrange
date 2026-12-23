// The proof machinery and its trusted predecessor (owner direction 2026-12-05,
// set 4: "a new gate must not authorize itself").
//
// A range that changes a module the gate itself depends on (PROOF_MACHINERY_RULES)
// is not proved by its own selector, runner and authority alone. The machinery at
// the range's base - the predecessor, extracted from Git - establishes, over the
// candidate's checkout:
//   1. selection: the predecessor's Tier 1 plan for the same changed paths, unioned
//      with the candidate's own plan (its changed and new tests) and with every
//      test the base's curated selection state names that the candidate's no
//      longer does (the candidate cannot narrow its own acceptance: a dropped
//      test still on disk runs; one deleted, and not renamed, is outstanding);
//   2. execution and accounting: the predecessor's classified runner and its leaf
//      runner execute that union once and write the execution sections; when
//      every file in the predecessor's execution/placement/reporting/preparation
//      closure (plus scripts/lab/, package.json, package-lock.json and .taprc)
//      is byte-identical (mode:type:oid) between base and HEAD on a clean
//      checkout, execution may run through the placed classified runner entry
//      while selection and admission remain the extracted predecessor's;
//   3. admission: the predecessor's execution-report validation must find every
//      planned file executed and passed, at the candidate's exact sha and tree.
// The files executed are the candidate tree's tests against the candidate tree's
// source: the predecessor's leaf runs in the candidate checkout, never in its
// own extraction. Predecessor code reads the candidate's generated census and
// curated state for its plan; the base's curated state is read from Git. This
// module, the gate that dispatches to it and the hook stay the candidate's.

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {pathToFileURL} from 'node:url';

import {
  PROOF_MACHINERY_RULES,
  proofMachineryChanges,
  proofMachineryRuleNames as ruleNames,
} from './change-selection-constants.js';
import {spawnGit} from './git-invocation.js';
import {gitProcessEnvironment} from './git-process-environment.js';
import {
  predecessorExecutionClosureIdentical,
} from './proof-machinery-execution-closure.js';
import {
  RECOVERY_ACTION,
  abortIfSignaled,
  appendSectionBlocks,
  buildCombinedExecution,
  buildRoundEnv,
  executeWithSignalCapture,
  formatRoundMarker,
  persistSettledPredecessorState,
  readTextOrEmpty,
  resolveLedgerDirectory,
  resolvePriorRounds,
  resolveRecoveryPlan,
} from './proof-machinery-recovery.js';
import {canonicalizeDirectoryPath} from '../entrypoint-identity.js';
import {
  PREDECESSOR_PROGRESS_CAPABILITY,
  PREDECESSOR_PROGRESS_CONSUME_ENABLED,
  PREDECESSOR_PROGRESS_STAGE,
  PREDECESSOR_RETRY_LEDGER_FILE,
} from '../predecessor-progress-constants.js';
import {isFleetOnlyMode} from '../lab/fleet-policy.js';
import {runBaseOwnedPredecessorOnFleetSync} from '../lab/fleet-gate-dispatch.js';

export {PREDECESSOR_PROGRESS_CONSUME_ENABLED, PREDECESSOR_PROGRESS_STAGE};

const regExpTest = Function.call.bind(RegExp.prototype.test);
const objectValues = Object.values;
const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayFind = Function.call.bind(Array.prototype.find);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayMap = Function.call.bind(Array.prototype.map);
const stringSplit = Function.call.bind(String.prototype.split);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringTrim = Function.call.bind(String.prototype.trim);

const UTF8 = 'utf8';
const EXIT_SUCCESS = 0;
const EXIT_FAILURE = 1;
const LOG_PREFIX = '[push-gate-change-proof]';
const NEWLINE = '\n';
// What the predecessor's machinery needs to run: its modules and their package
// type. Its test files are never taken: the candidate's tests are under proof.
const PREDECESSOR_PATHS = Object.freeze(['package.json', 'scripts', 'src']);
const OPTIONAL_PREDECESSOR_PATHS = Object.freeze([
  'examples/service-data-affinity', 'eslint.config.js',
]);
const PREDECESSOR_PARENT = Object.freeze(['test-output', 'predecessor-proof']);
const PREDECESSOR_PREFIX = 'base-';
const ARCHIVE_FILE = 'predecessor.tar';
const NODE_MODULES = 'node_modules';
const GIT_TREE_SUFFIX = '^{tree}';
const CANDIDATE_REVISION = 'HEAD';
const CURATED_RULE = 'selection-state';
const NAMED_TEST = /test\/[\w./-]+?\.test\.js/gu;
const RENAMED = 'R';
// A rename or copy record carries two paths after its status field, any other one.
const TWO_PATHS = /^[CR]\d*$/u;
const NUL = '\0';
const LIST_SEPARATOR = ', ';
const REFUSAL_SEPARATOR = '; ';
const PATHSPEC_SEPARATOR = '--';
const GIT_ARCHIVE = Object.freeze(['archive', '--format=tar', '-o']);
const TAR = 'tar';
const TAR_EXTRACT = '-xf';
const TAR_DIRECTORY = '-C';
const GIT_LIST_TREE = Object.freeze(['ls-tree', '-r', '-z', '--name-only']);
const GIT_RENAMES = Object.freeze(['diff', '--name-status', '-M', '-z']);
const GIT_SHOW = 'show';
const GIT_REV_PARSE = 'rev-parse';
const STDIN_FLAG = '--stdin';
const REPORT_EXPORTS = Object.freeze(['openExecutionSections', 'describeCheckout',
  'readExecutionRuns', 'buildExecutionReport', 'writeExecutionReport',
  'executionReportProblems']);
const MODULE = Object.freeze({
  SELECTION: 'scripts/checks/daily-change-selection.js',
  PLAN: 'scripts/select-change-tests.js',
  RUNNER: 'scripts/run-classified-test-files.js',
  REPORT: 'scripts/test-execution-report.js',
});
const PROGRESS_MODULE = 'scripts/predecessor-progress-retention.js';
const PROGRESS_EXPORTS = Object.freeze([
  'buildPredecessorProgressBinding',
  'persistPredecessorProgress',
  'updatePredecessorLivePhase',
  'validatePredecessorProgress',
  'loadPredecessorProgress',
]);
const NO_PERSISTED_STATE = null;
const NO_LIVE_PHASE = null;
const EMPTY_TEXT = '';
const ROUND_SECTIONS_SUFFIX = '.round';
// The classified runner launches this leaf by its repository-relative path; the
// predecessor's leaf runs instead of the candidate's.
const LEAF_RUNNER = 'scripts/run-test-files.js';
const REQUIRED_EXPORTS = Object.freeze([
  [MODULE.SELECTION, 'selectDailyProofPlan'],
  [MODULE.PLAN, 'planTestPaths'],
  [MODULE.RUNNER, 'runClassifiedTestFiles'],
  ...arrayMap(REPORT_EXPORTS, (name) => [MODULE.REPORT, name]),
]);
const PROBLEM = Object.freeze({
  NO_BASE: 'a range that changes the proof machinery is proved under its predecessor, ' +
    'and this range has no base to take it from',
  NOT_EXTRACTED: 'the predecessor could not be taken from the base',
  NO_EXPORT: 'the predecessor machinery does not load:',
  NOT_LOADED: 'the range changes the proof machinery and no predecessor was established',
  REFUSED: 'the predecessor refuses the selection:',
  UNEXPECTED_LEAF: 'the predecessor runner launched an unexpected command:',
  NOT_ADMITTED: 'the predecessor does not admit the execution:',
  OUTSTANDING: 'required at the base and deleted by the candidate (restore it, or carry ' +
    'it under its new name; retiring a required test is an owner decision):',
});
const TEXT = Object.freeze({
  MACHINERY: 'proof machinery changed (proved under the predecessor at the base):',
  PLAN: 'predecessor',
  UNION: 'test(s) for the predecessor to execute and admit; it selected',
  RETAINED: 'retained from the base\'s curated obligations',
  ADMITTED: 'predecessor admitted the execution of',
  PLACED_ACTIVE: 'predecessor placement active: execution closure identical to',
  PLACED_LOCAL_CLOSURE: 'predecessor execution closure changed; staying local',
  PLACED_FLEET_BASE_CLOSURE: 'predecessor execution closure changed; dispatching intact base-owned predecessor proof on fleet',
  PLACED_FLEET_CHECKOUT_REFUSED: 'predecessor fleet proof refused: checkout is not clean at candidate',
  PLACED_BASE_NO_RUNNER: 'base lacks placed classified runner',
  PLACED_LOCAL_CHECKOUT: 'predecessor placement refused; staying local',
  PROGRESS_REFUSED: 'predecessor progress not reused; running full union:',
  PROGRESS_RESUMING: 'resuming predecessor progress:',
  PROGRESS_REUSED_COMPLETE: 'reusing validated complete predecessor test progress:',
  PROGRESS_BLOCKED_WORKER: 'refusing predecessor recovery: unresolved active worker must close first',
  PROGRESS_BLOCKED_FAILURE: 'predecessor progress preserved blocking failure:',
  PROGRESS_BLOCKED_BUDGET: 'predecessor progress retry budget exhausted; refusing automatic retry',
});

export {proofMachineryChanges};

function predecessorDirectory(root) {
  const parent = path.join(root, ...PREDECESSOR_PARENT);
  fs.mkdirSync(parent, {recursive: true});
  return fs.mkdtempSync(path.join(parent, PREDECESSOR_PREFIX));
}

function predecessorArchivePaths(root, base) {
  const paths = [...PREDECESSOR_PATHS];
  for (const optional of OPTIONAL_PREDECESSOR_PATHS) {
    const listed = spawnGit([...GIT_LIST_TREE, base, PATHSPEC_SEPARATOR, optional],
      {cwd: root, encoding: UTF8, env: gitProcessEnvironment()});
    if (listed.status === EXIT_SUCCESS && stringTrim(String(listed.stdout ?? '')).length > 0) {
      paths.push(optional);
    }
  }
  return paths;
}

function extract(root, base, directory) {
  const archive = path.join(directory, ARCHIVE_FILE);
  const archived = spawnGit([...GIT_ARCHIVE, archive, base, PATHSPEC_SEPARATOR,
    ...predecessorArchivePaths(root, base)],
  {cwd: root, encoding: UTF8, env: gitProcessEnvironment()});
  if (archived.status !== EXIT_SUCCESS) return String(archived.stderr || archived.error);
  const unpacked = spawnSync(TAR, [TAR_EXTRACT, archive, TAR_DIRECTORY, directory],
    {encoding: UTF8});
  fs.rmSync(archive, {force: true});
  if (unpacked.status !== EXIT_SUCCESS) return String(unpacked.stderr || unpacked.error);
  fs.symlinkSync(fs.realpathSync(path.join(root, NODE_MODULES)),
    path.join(directory, NODE_MODULES));
  return null;
}

async function importModules(directory) {
  const modules = {};
  for (const relative of objectValues(MODULE)) {
    try {
      modules[relative] = await import(pathToFileURL(path.join(directory, relative)).href);
    } catch (error) {
      return {modules, missing: [`${relative} (${error.message})`]};
    }
  }
  const missing = arrayFilter(REQUIRED_EXPORTS, ([relative, name]) =>
    typeof modules[relative][name] !== 'function');
  let progress = null;
  const progressFile = path.join(directory, PROGRESS_MODULE);
  if (fs.existsSync(progressFile)) {
    try {
      const loadedProgress = await import(pathToFileURL(progressFile).href);
      const missingProgress = arrayFilter(
        PROGRESS_EXPORTS, (name) => typeof loadedProgress[name] !== 'function',
      );
      if (missingProgress.length > 0) {
        return {
          modules,
          progress: null,
          missing: arrayMap(missingProgress, (name) => `${PROGRESS_MODULE} ${name}`),
        };
      }
      progress = loadedProgress;
    } catch (error) {
      return {modules, progress: null, missing: [`${PROGRESS_MODULE} (${error.message})`]};
    }
  }
  return {
    modules,
    progress,
    missing: arrayMap(missing, ([relative, name]) => `${relative} ${name}`),
  };
}

// The classified runner spawns its leaf by relative path from the checkout it
// runs in; the predecessor's leaf runs in that checkout instead. Its stream
// goes to stderr, so it never reads as the caller's own TAP.
const STDIN_FD = 0;
const STDERR_FD = 2;
const RUNNER_STDIO = Object.freeze([STDIN_FD, STDERR_FD, STDERR_FD]);
const PLACED_RUNNER_STDIO = Object.freeze(['pipe', STDERR_FD, STDERR_FD]);
const writeRunner = (text) => process.stderr.write(text);
function predecessorLeaf(directory) {
  const leaf = canonicalizeDirectoryPath(path.join(directory, LEAF_RUNNER));
  return (command, args, options) => {
    if (args[0] !== LEAF_RUNNER) throw new Error(`${PROBLEM.UNEXPECTED_LEAF} ${args[0]}`);
    return abortIfSignaled(
      spawnSync(command, [leaf, ...args.slice(1)], {...options, stdio: [...RUNNER_STDIO]}),
    );
  };
}

function runPlacedRunner(files, {root, env}) {
  const canonicalRoot = canonicalizeDirectoryPath(root);
  const result = abortIfSignaled(spawnSync(process.execPath, [MODULE.RUNNER, STDIN_FLAG], {
    cwd: canonicalRoot, env, input: arrayJoin(files, NEWLINE) + NEWLINE,
    stdio: [...PLACED_RUNNER_STDIO],
  }));
  return typeof result.status === 'number' ? result.status : EXIT_FAILURE;
}

const isNonEmptyString = (value) => typeof value === 'string' && value.length > 0;

/**
 * The predecessor machinery in `directory`, bound to prove the candidate
 * checkout at `root`: its selection, its runner and leaf, its report owner.
 * @param {{directory: string, root: string, base: string, changedPaths: string[],
 *   vanishedPaths: Object}} input
 * @return {Promise<{predecessor?: Object, problem?: string}>}
 */
export async function predecessorIn({directory, root, base, changedPaths, vanishedPaths}) {
  const {modules, progress, missing} = await importModules(directory);
  if (missing.length > 0) {
    return {problem: `${PROBLEM.NO_EXPORT} ${arrayJoin(missing, LIST_SEPARATOR)} (${base})`};
  }
  const runFiles = (files, {env}) => modules[MODULE.RUNNER].runClassifiedTestFiles(files,
    {root, env, spawn: predecessorLeaf(directory), write: writeRunner});
  const hasPlacedRunner =
    typeof modules[MODULE.RUNNER].runPlacedClassifiedTestFiles === 'function';
  return {predecessor: {
    base,
    directory,
    hasPlacedRunner,
    hasProgressSupport: progress !== null,
    progressCapability: progress ? PREDECESSOR_PROGRESS_CAPABILITY : null,
    progress,
    plan: () => modules[MODULE.SELECTION].selectDailyProofPlan(
      {root, changedPaths, vanishedPaths, baseCommit: base}),
    planTestPaths: modules[MODULE.PLAN].planTestPaths,
    runFiles,
    defaultRunFiles: runFiles,
    runPlacedFiles: (files, {root: checkoutRoot = root, env}) =>
      runPlacedRunner(files, {root: checkoutRoot, env}),
    report: modules[MODULE.REPORT],
  }};
}

/**
 * Take the machinery at `base` from Git and load it to prove the candidate
 * checkout at `root`. Anything that cannot be established is a problem, never
 * a fallback to the candidate's own machinery.
 * @param {{root: string, base: string|null, changedPaths: string[],
 *   vanishedPaths: Object, allocateDirectory?: Function}} input
 * @return {Promise<{predecessor?: Object, problem?: string}>}
 */
export async function loadPredecessor({
  root, base, changedPaths, vanishedPaths, allocateDirectory = predecessorDirectory,
}) {
  if (!base) return {problem: PROBLEM.NO_BASE};
  const directory = allocateDirectory(root);
  const remove = () => fs.rmSync(directory, {recursive: true, force: true});
  try {
    const failure = extract(root, base, directory);
    const loaded = failure === null ?
      await predecessorIn({directory, root, base, changedPaths, vanishedPaths}) :
      {problem: `${PROBLEM.NOT_EXTRACTED} ${base}: ${stringTrim(failure)}`};
    let retained = null;
    try {
      retained = loaded.problem ? null : retainedObligations({root, base});
    } catch (error) {
      loaded.problem = `${PROBLEM.NOT_EXTRACTED} ${base}: ${stringTrim(error.message)}`;
    }
    if (loaded.problem) {
      remove();
      return {problem: loaded.problem};
    }
    return {predecessor: {...loaded.predecessor, retained, remove}};
  } catch (error) {
    remove();
    throw error;
  }
}

function git(root, args) {
  const result = spawnGit(args, {cwd: root, encoding: UTF8, env: gitProcessEnvironment()});
  if (result.status !== EXIT_SUCCESS) throw new Error(String(result.stderr || result.error));
  return String(result.stdout);
}

function namedTests(text) {
  return new Set(text === null ? [] : text.match(NAMED_TEST) ?? []);
}

/**
 * The obligations the base's curated selection state names and the candidate's
 * no longer does, followed through renames: `required` still exist in the
 * candidate tree, `outstanding` were deleted.
 * @param {{root: string, base: string}} input
 * @return {{required: string[], outstanding: string[]}}
 */
export function retainedObligations({root, base}) {
  const rule = arrayFind(PROOF_MACHINERY_RULES, (entry) => entry.id === CURATED_RULE);
  const curated = arrayFilter(stringSplit(git(root, [...GIT_LIST_TREE, base]), NUL),
    (file) => file !== '' && ruleNames(rule, file));
  const renames = new Map();
  const status = stringSplit(git(root, [...GIT_RENAMES, base, CANDIDATE_REVISION]), NUL);
  for (let index = 0; index + 1 < status.length; index += 2) {
    if (!regExpTest(TWO_PATHS, status[index])) continue;
    if (stringStartsWith(status[index], RENAMED)) renames.set(status[index + 1], status[index + 2]);
    index += 1;
  }
  const required = new Set();
  const outstanding = new Set();
  for (const file of curated) {
    const current = path.join(root, file);
    const kept = namedTests(fs.existsSync(current) ? fs.readFileSync(current, UTF8) : null);
    for (const test of namedTests(git(root, [GIT_SHOW, `${base}:${file}`]))) {
      const carried = renames.get(test) ?? test;
      if (kept.has(carried)) continue;
      if (fs.existsSync(path.join(root, carried))) required.add(carried);
      else outstanding.add(`${test} (${file})`);
    }
  }
  return {required: [...required].sort(), outstanding: [...outstanding].sort()};
}

function treeOf(root, sha) {
  const result = spawnGit([GIT_REV_PARSE, `${sha}${GIT_TREE_SUFFIX}`],
    {cwd: root, encoding: UTF8, env: gitProcessEnvironment()});
  return result.status === EXIT_SUCCESS ? stringTrim(String(result.stdout)) : null;
}

function refusal(plan) {
  const refusals = Array.isArray(plan.refusals) ? plan.refusals : [];
  return refusals.length > 0 || plan.refusalCode ?
    arrayFilter([plan.refusalCode, ...refusals], Boolean) : null;
}

// Why the predecessor cannot prove the range before anything runs, or null.
function blockedBefore(predecessor, plan) {
  if (!predecessor) return PROBLEM.NOT_LOADED;
  const refused = refusal(plan);
  if (refused) return `${PROBLEM.REFUSED} ${arrayJoin(refused, REFUSAL_SEPARATOR)}`;
  const {outstanding} = predecessor.retained;
  return outstanding.length > 0 ?
    `${PROBLEM.OUTSTANDING} ${arrayJoin(outstanding, LIST_SEPARATOR)}` : null;
}

function hasCleanCandidateCheckout(checkout, sha, tree) {
  return checkout?.clean === true &&
    isNonEmptyString(tree) &&
    checkout.head === sha &&
    checkout.tree === tree;
}

function canAttemptPlacedExecution(predecessor) {
  return predecessor.hasPlacedRunner === true &&
    isNonEmptyString(predecessor.directory) &&
    typeof predecessor.runPlacedFiles === 'function' &&
    predecessor.runFiles === predecessor.defaultRunFiles;
}

function executePredecessorTests(predecessor, tests, {checkoutRoot, checkout, sha, tree,
  env, say}) {
  if (tests.length === 0) return EXIT_SUCCESS;
  const fleetOnly = isFleetOnlyMode(env);
  const usingRealRunner = predecessor.runFiles === predecessor.defaultRunFiles;
  if (fleetOnly && usingRealRunner) {
    if (!hasCleanCandidateCheckout(checkout, sha, tree)) {
      say(`${TEXT.PLACED_FLEET_CHECKOUT_REFUSED} ${sha}`);
      return EXIT_FAILURE;
    }
    const closure = canAttemptPlacedExecution(predecessor) ?
      predecessorExecutionClosureIdentical({
        directory: predecessor.directory,
        root: checkoutRoot,
        base: predecessor.base,
        sha,
      }) : {identical: false, reason: TEXT.PLACED_BASE_NO_RUNNER};
    if (closure.identical) {
      say(`${TEXT.PLACED_ACTIVE} ${predecessor.base}`);
      return predecessor.runPlacedFiles(tests, {root: checkoutRoot, env});
    }
    say(`${TEXT.PLACED_FLEET_BASE_CLOSURE} (${closure.reason})`);
    return runBaseOwnedPredecessorOnFleetSync({
      predecessorBase: predecessor.base,
      tests,
      checkoutRoot,
      roundSectionsPath: env[predecessor.report.EXECUTION_SECTIONS_ENV],
      sha,
      tree,
      env,
    });
  }
  if (!canAttemptPlacedExecution(predecessor)) {
    return predecessor.runFiles(tests, {env});
  }
  if (!hasCleanCandidateCheckout(checkout, sha, tree)) {
    say(`${TEXT.PLACED_LOCAL_CHECKOUT} (checkout is not clean at candidate ${sha})`);
    return predecessor.runFiles(tests, {env});
  }
  const closure = predecessorExecutionClosureIdentical({
    directory: predecessor.directory,
    root: checkoutRoot,
    base: predecessor.base,
    sha,
  });
  if (!closure.identical) {
    say(`${TEXT.PLACED_LOCAL_CLOSURE} (${closure.reason})`);
    return predecessor.runFiles(tests, {env});
  }
  say(`${TEXT.PLACED_ACTIVE} ${predecessor.base}`);
  return predecessor.runPlacedFiles(tests, {root: checkoutRoot, env});
}

// The predecessor's runner executes `tests` (or only validated remaining files on
// same-candidate Stage 2 recovery); its report owner writes and validates the report.
function executeAndAdmit(predecessor, tests, {
  checkoutRoot, reportRoot, sha, say, runLiveE2e = false, nonTestObligations = {},
  now, progressDirectory = null, env = process.env,
}) {
  const {report} = predecessor;
  const nowMs = typeof now === 'function' ? now() : Date.now();
  const checkout = report.describeCheckout(checkoutRoot);
  const tree = treeOf(checkoutRoot, sha);
  const checkoutClean = hasCleanCandidateCheckout(checkout, sha, tree);
  const recovery = resolveRecoveryPlan({
    predecessor, tests, checkout, checkoutRoot, checkoutClean, sha, tree, runLiveE2e,
    nowMs, progressDirectory, env, say, text: TEXT,
  });
  if (recovery.action === RECOVERY_ACTION.BLOCK) {
    return {
      problems: [{code: recovery.reason, detail: recovery.reason}],
      persisted: recovery.loaded ?
        {directory: recovery.loaded.directory, bindingDigest: recovery.bindingInfo?.bindingDigest} :
        NO_PERSISTED_STATE,
      livePhase: recovery.loaded?.livePhase ?? NO_LIVE_PHASE,
    };
  }
  const combinedSections = report.openExecutionSections(
    path.resolve(reportRoot, report.EXECUTION_SECTIONS_PATH));
  const priorText = recovery.loaded ? readTextOrEmpty(recovery.loaded.sectionsPath) : EMPTY_TEXT;
  const priorRounds = recovery.loaded ?
    resolvePriorRounds(recovery.loaded.priorRuns, priorText) : [];
  let status = EXIT_SUCCESS;
  let interruptedSignal = null;
  let rounds = priorRounds;

  if (recovery.action === RECOVERY_ACTION.REUSE_COMPLETE) {
    appendSectionBlocks(combinedSections, [priorText]);
  } else {
    const isResume = recovery.action === RECOVERY_ACTION.RESUME && priorRounds.length > 0;
    const filesToRun = isResume ? recovery.filesToRun : tests;
    const roundSections = report.openExecutionSections(`${combinedSections}${ROUND_SECTIONS_SUFFIX}`);
    const ledgerDir = resolveLedgerDirectory({
      progressDirectory, loaded: recovery.loaded, predecessor, checkoutRoot,
      sha, bindingInfo: recovery.bindingInfo, reportRoot,
    });
    if (!isResume && ledgerDir) {
      fs.rmSync(path.join(ledgerDir, PREDECESSOR_RETRY_LEDGER_FILE), {force: true});
    }
    const runEnv = buildRoundEnv({
      baseEnv: env, sectionsPath: roundSections, report, isResume, ledgerDir,
    });
    try {
      const ran = executeWithSignalCapture(() => executePredecessorTests(
        predecessor, filesToRun, {checkoutRoot, checkout, sha, tree, env: runEnv, say},
      ));
      status = ran.status;
      interruptedSignal = ran.interruptedSignal;
      const newRuns = report.readExecutionRuns(roundSections);
      const newRunIds = arrayMap(newRuns, (run) => run.runId);
      const roundMarker = formatRoundMarker(priorRounds.length, newRunIds, status);
      appendSectionBlocks(
        combinedSections, [priorText, readTextOrEmpty(roundSections), roundMarker],
      );
      rounds = newRunIds.length > 0 ?
        [...priorRounds, {roundIndex: priorRounds.length, runIds: newRunIds, exitStatus: status}] :
        priorRounds;
    } finally {
      fs.rmSync(roundSections, {force: true});
    }
  }

  const persisted = recovery.action === RECOVERY_ACTION.REUSE_COMPLETE ?
    {directory: recovery.loaded.directory, bindingDigest: recovery.bindingInfo.bindingDigest} :
    persistSettledPredecessorState({
      predecessor, tests, checkoutRoot, checkoutClean, sha, tree, sections: combinedSections,
      runLiveE2e, nonTestObligations, status, nowMs, progressDirectory,
      bindingInfo: recovery.bindingInfo, env,
      terminationReason: interruptedSignal ? `signal-${interruptedSignal}` : null,
      preservedLivePhase: recovery.loaded?.livePhase ?? null,
    });
  const allRuns = report.readExecutionRuns(combinedSections);
  const execution = buildCombinedExecution({
    report, checkout, tests, allRuns, rounds, priorSectionsText: priorText, sha, status,
  });
  report.writeExecutionReport(path.join(reportRoot, report.EXECUTION_REPORT_PATH), execution);
  const problems = report.executionReportProblems(execution, {
    sha, tree, retryPolicy: report.RETRY_POLICY.ADMIT_QUALIFIED,
    requiredFiles: tests, allowPlacement: true, root: checkoutRoot,
  }).problems;
  return {
    problems,
    persisted,
    livePhase: recovery.loaded?.livePhase ?? NO_LIVE_PHASE,
    ...(interruptedSignal ? {interruptedSignal} : {}),
  };
}

/**
 * Resolve the predecessor's union plan once before preparation or execution.
 * @param {{predecessor: Object|undefined, candidateTests: string[]}} input
 * @return {{blocked: string|null, tests: string[], ownCount: number,
 *   retainedCount: number, runLiveE2e: boolean}}
 */
export function selectPredecessorProof({predecessor, candidateTests}) {
  const plan = predecessor ? predecessor.plan() : null;
  const blocked = blockedBefore(predecessor, plan);
  if (blocked) {
    return {ready: false, blocked, tests: [], ownCount: 0, retainedCount: 0, runLiveE2e: false};
  }
  const {required} = predecessor.retained;
  const own = predecessor.planTestPaths(plan);
  const tests = [...new Set([...candidateTests, ...own, ...required])].sort();
  return {ready: true, tests, ownCount: own.length, retainedCount: required.length,
    runLiveE2e: plan.runLiveE2e === true};
}

/**
 * Prove a proof-machinery range under its predecessor: the union of the
 * predecessor's plan and the candidate's, executed once by the predecessor's
 * runner and admitted by the predecessor's report validation. `runLiveE2e` is
 * the predecessor's own live-run obligation, which the gate adds to the candidate's.
 * @param {{predecessor: Object|undefined, candidateTests: string[],
 *   checkoutRoot: string, reportRoot: string, sha: string,
 *   write?: Function, selected?: Object}} input
 * @return {{status: number, tests: string[], runLiveE2e?: boolean}}
 */
export function provePredecessor({predecessor, candidateTests, checkoutRoot, reportRoot,
  sha, write = (line) => process.stdout.write(line), selected = null, now = Date.now,
  candidateRunLiveE2e = false, nonTestObligations = {}, progressDirectory = null,
  env = process.env}) {
  const say = (line) => write(`${LOG_PREFIX} ${line}${NEWLINE}`);
  const resolved = selected ?? selectPredecessorProof({predecessor, candidateTests});
  if (!resolved.ready) {
    say(resolved.blocked);
    return {status: EXIT_FAILURE, tests: []};
  }
  const {tests, ownCount, retainedCount, runLiveE2e} = resolved;
  const effectiveLive = candidateRunLiveE2e === true || runLiveE2e === true;
  say(`${TEXT.PLAN} ${predecessor.base}: ${tests.length} ${TEXT.UNION} ${ownCount}, ` +
    `${retainedCount} ${TEXT.RETAINED}`);
  const {problems, persisted, livePhase, interruptedSignal} = executeAndAdmit(
    predecessor, tests, {
      checkoutRoot, reportRoot, sha, say, runLiveE2e: effectiveLive,
      nonTestObligations, now, progressDirectory, env,
    },
  );
  for (const found of problems) say(`${PROBLEM.NOT_ADMITTED} ${found.code} ${found.detail}`);
  if (problems.length === 0) say(`${TEXT.ADMITTED} ${tests.length} test(s) at ${sha}`);
  return {
    status: problems.length === 0 ? EXIT_SUCCESS : EXIT_FAILURE,
    tests,
    runLiveE2e,
    ...(persisted ? {progressState: persisted} : {}),
    ...(livePhase ? {livePhase} : {}),
    ...(interruptedSignal ? {interruptedSignal} : {}),
  };
}

export {TEXT as PROOF_MACHINERY_TEXT, predecessorExecutionClosureIdentical};
