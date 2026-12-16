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
import {fileURLToPath, pathToFileURL} from 'node:url';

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
import {runProcessGroupSync} from './process-group-supervisor.js';
import {
  buildPlacementContinuation,
  effectiveControllerAloneMs,
  isLargeTestBatch,
  isSingleHostAllowed,
  resolveControllerThermalCap,
  withControllerThermalLaneCap,
} from '../lab/placement-policy.js';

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
const GIT_VERIFY_QUIET = Object.freeze(['--verify', '--quiet']);
const STAGED_FLAG = Object.freeze({
  BASE: '--base', PRED_DIR: '--pred-dir', ROOT: '--root', SHA: '--sha',
});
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
// The classified runner launches this leaf by its repository-relative path; the
// predecessor's leaf runs instead of the candidate's.
const LEAF_RUNNER = 'scripts/run-test-files.js';
const STAGED_PLACED_RUNNER_REL = 'scripts/checks/proof-machinery-placed.js';
const STAGED_PLACED_RUNNER = fileURLToPath(
  new URL('./proof-machinery-placed.js', import.meta.url),
);
const FULL_HEX_SHA = /^[0-9a-f]{40}$/u;
const GIT_COMMIT_SUFFIX = '^{commit}';
const REQUIRED_EXPORTS = Object.freeze([
  [MODULE.SELECTION, 'selectDailyProofPlan'],
  [MODULE.PLAN, 'planTestPaths'],
  [MODULE.RUNNER, 'runClassifiedTestFiles'],
  ...arrayMap(REPORT_EXPORTS, (name) => [MODULE.REPORT, name]),
]);
const REPORT_PRODUCER = Object.freeze({kind: 'push-gate-predecessor', idPrefix: 'pid-'});
const REPORT_LABEL = 'predecessor';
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
  PLACED_STAGED_ACTIVE: 'predecessor staged placement active: distributing base machinery for',
  PLACED_LOCAL_CLOSURE: 'predecessor execution closure changed; staying local',
  PLACED_LOCAL_CHECKOUT: 'predecessor placement refused; staying local',
  PLACED_DIRTY_REFUSED: 'predecessor placement refused: checkout is not clean at candidate',
  PLACED_UNAVAILABLE_REFUSED: 'predecessor placement refused: large batch cannot run single-host',
});
const PLACEMENT_MIN_PLAN_MS = 5 * 60000;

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
  return {modules, missing: arrayMap(missing, ([relative, name]) => `${relative} ${name}`)};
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
  const leaf = path.join(directory, LEAF_RUNNER);
  return (command, args, options) => {
    if (args[0] !== LEAF_RUNNER) throw new Error(`${PROBLEM.UNEXPECTED_LEAF} ${args[0]}`);
    return spawnSync(command, [leaf, ...args.slice(1)], {...options, stdio: [...RUNNER_STDIO]});
  };
}

function runPlacedRunner(files, {root, env}) {
  const result = runProcessGroupSync(process.execPath, [MODULE.RUNNER, STDIN_FLAG], {
    cwd: root, env, input: arrayJoin(files, NEWLINE) + NEWLINE,
    capture: false, stdio: [...PLACED_RUNNER_STDIO],
  });
  return typeof result.status === 'number' ? result.status : EXIT_FAILURE;
}

function runStagedPlacedRunner(files, {base, predDir, root, sha, env}) {
  const predRunner = path.join(predDir, STAGED_PLACED_RUNNER_REL);
  const runnerPath = fs.existsSync(predRunner) ? predRunner : STAGED_PLACED_RUNNER;
  const result = runProcessGroupSync(process.execPath, [
    runnerPath, STAGED_FLAG.BASE, base, STAGED_FLAG.PRED_DIR, predDir,
    STAGED_FLAG.ROOT, root, STAGED_FLAG.SHA, sha,
  ], {
    cwd: root, env, input: arrayJoin(files, NEWLINE) + NEWLINE,
    capture: false, stdio: [...PLACED_RUNNER_STDIO],
  });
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
  const {modules, missing} = await importModules(directory);
  if (missing.length > 0) {
    return {problem: `${PROBLEM.NO_EXPORT} ${arrayJoin(missing, LIST_SEPARATOR)} (${base})`};
  }
  const runFiles = (files, {env}) => modules[MODULE.RUNNER].runClassifiedTestFiles(files,
    {root, env: withControllerThermalLaneCap(env), spawn: predecessorLeaf(directory),
      write: writeRunner});
  const estimateAloneMs = (files, env) => {
    const mod = modules[MODULE.RUNNER];
    if (typeof mod.planClassifiedTestFiles !== 'function' ||
        typeof mod.estimateFileCosts !== 'function' ||
        typeof mod.lastResultsRoots !== 'function') {
      return 0;
    }
    try {
      const costs = mod.estimateFileCosts(
        mod.planClassifiedTestFiles(root, files), mod.lastResultsRoots(root));
      return effectiveControllerAloneMs(costs, resolveControllerThermalCap({env}));
    } catch {
      return 0;
    }
  };
  const hasPlacedRunner =
    typeof modules[MODULE.RUNNER].runPlacedClassifiedTestFiles === 'function';
  return {predecessor: {
    base,
    directory,
    hasPlacedRunner,
    estimateAloneMs,
    plan: () => modules[MODULE.SELECTION].selectDailyProofPlan(
      {root, changedPaths, vanishedPaths}),
    planTestPaths: modules[MODULE.PLAN].planTestPaths,
    runFiles,
    defaultRunFiles: runFiles,
    runPlacedFiles: (files, {root: checkoutRoot = root, env}) =>
      runPlacedRunner(files, {root: checkoutRoot, env}),
    runStagedPlacedFiles: (files, {root: checkoutRoot = root, sha, env}) =>
      runStagedPlacedRunner(files, {base, predDir: directory, root: checkoutRoot, sha, env}),
    report: modules[MODULE.REPORT],
  }};
}

/**
 * Take the machinery at `base` from Git and load it to prove the candidate
 * checkout at `root`. Anything that cannot be established is a problem, never
 * a fallback to the candidate's own machinery.
 * @param {{root: string, base: string|null, changedPaths: string[],
 *   vanishedPaths: Object}} input
 * @return {Promise<{predecessor?: Object, problem?: string}>}
 */
function resolveBaseCommit(root, base) {
  if (!base || regExpTest(FULL_HEX_SHA, base)) return base;
  const resolved = spawnGit([GIT_REV_PARSE, ...GIT_VERIFY_QUIET, `${base}${GIT_COMMIT_SUFFIX}`],
    {cwd: root, encoding: UTF8, env: gitProcessEnvironment()});
  return resolved.status === EXIT_SUCCESS ? stringTrim(String(resolved.stdout)) : base;
}

export async function loadPredecessor({root, base, changedPaths, vanishedPaths}) {
  if (!base) return {problem: PROBLEM.NO_BASE};
  const resolvedBase = resolveBaseCommit(root, base);
  const directory = predecessorDirectory(root);
  const remove = () => fs.rmSync(directory, {recursive: true, force: true});
  const failure = extract(root, resolvedBase, directory);
  const loaded = failure === null ?
    await predecessorIn({directory, root, base: resolvedBase, changedPaths, vanishedPaths}) :
    {problem: `${PROBLEM.NOT_EXTRACTED} ${resolvedBase}: ${stringTrim(failure)}`};
  let retained = null;
  try {
    retained = loaded.problem ? null : retainedObligations({root, base: resolvedBase});
  } catch (error) {
    loaded.problem = `${PROBLEM.NOT_EXTRACTED} ${resolvedBase}: ${stringTrim(error.message)}`;
  }
  if (loaded.problem) {
    remove();
    return {problem: loaded.problem};
  }
  return {predecessor: {...loaded.predecessor, retained, remove}};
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

function canAttemptStagedPlacement(predecessor) {
  return isNonEmptyString(predecessor.directory) &&
    isNonEmptyString(predecessor.base) &&
    regExpTest(FULL_HEX_SHA, predecessor.base) &&
    typeof predecessor.runStagedPlacedFiles === 'function' &&
    predecessor.runFiles === predecessor.defaultRunFiles;
}

function isLargePredecessorBatch(predecessor, tests, env) {
  const aloneMs = typeof predecessor.estimateAloneMs === 'function' ?
    predecessor.estimateAloneMs(tests, env) : 0;
  return isLargeTestBatch({fileCount: tests.length, aloneMs, minPlanMs: PLACEMENT_MIN_PLAN_MS});
}

function executePredecessorTests(predecessor, tests, {checkoutRoot, checkout, sha, tree,
  env, say}) {
  if (tests.length === 0) return EXIT_SUCCESS;
  const isDefaultRunner = predecessor.runFiles === predecessor.defaultRunFiles;
  const large = isDefaultRunner && isLargePredecessorBatch(predecessor, tests, env);
  if (!canAttemptPlacedExecution(predecessor)) {
    if (large && !isSingleHostAllowed(env)) {
      say(`${TEXT.PLACED_UNAVAILABLE_REFUSED} (${tests.length} test(s))`);
      return EXIT_FAILURE;
    }
    return predecessor.runFiles(tests, {env});
  }
  if (!hasCleanCandidateCheckout(checkout, sha, tree)) {
    if (large && !isSingleHostAllowed(env)) {
      say(`${TEXT.PLACED_DIRTY_REFUSED} ${sha} (${tests.length} test(s))`);
      return EXIT_FAILURE;
    }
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
    if (canAttemptStagedPlacement(predecessor)) {
      say(`${TEXT.PLACED_STAGED_ACTIVE} ${predecessor.base} (${closure.reason})`);
      return predecessor.runStagedPlacedFiles(tests, {root: checkoutRoot, sha, env});
    }
    if (large && !isSingleHostAllowed(env)) {
      say(`${TEXT.PLACED_UNAVAILABLE_REFUSED} (${tests.length} test(s))`);
      return EXIT_FAILURE;
    }
    say(`${TEXT.PLACED_LOCAL_CLOSURE} (${closure.reason})`);
    return predecessor.runFiles(tests, {env});
  }
  say(`${TEXT.PLACED_ACTIVE} ${predecessor.base}`);
  return predecessor.runPlacedFiles(tests, {root: checkoutRoot, env});
}

// The predecessor's runner executes `tests` once; its report owner writes and
// validates the report. The problems that refuse admission, none when admitted.
function executeAndAdmit(predecessor, tests, {checkoutRoot, reportRoot, sha, say}) {
  const {report} = predecessor;
  const sections = report.openExecutionSections(
    path.resolve(reportRoot, report.EXECUTION_SECTIONS_PATH));
  const checkout = report.describeCheckout(checkoutRoot);
  const tree = treeOf(checkoutRoot, sha);
  const env = {...process.env, [report.EXECUTION_SECTIONS_ENV]: sections};
  const status = executePredecessorTests(predecessor, tests,
    {checkoutRoot, checkout, sha, tree, env, say});
  const runs = report.readExecutionRuns(sections);
  const continuation = buildPlacementContinuation(runs, tests, status);
  const execution = report.buildExecutionReport({
    candidate: {sha: checkout.head, tree: checkout.tree, clean: checkout.clean, identity: null},
    producer: {kind: REPORT_PRODUCER.kind, id: `${REPORT_PRODUCER.idPrefix}${process.pid}`},
    commands: [{
      label: REPORT_LABEL,
      argv: process.argv,
      exitStatus: status,
      ...(report.TEST_EXECUTION_OBLIGATION ? {obligation: report.TEST_EXECUTION_OBLIGATION} : {}),
      runs: arrayMap(runs, (run) => run.runId),
    }],
    planned: tests,
    runs,
    ...(continuation === null ? {} : {continuation}),
  });
  report.writeExecutionReport(path.join(reportRoot, report.EXECUTION_REPORT_PATH), execution);
  return report.executionReportProblems(execution, {sha,
    tree, retryPolicy: report.RETRY_POLICY.ADMIT_QUALIFIED,
    requiredFiles: tests}).problems;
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
  sha, write = (line) => process.stdout.write(line), selected = null}) {
  const say = (line) => write(`${LOG_PREFIX} ${line}${NEWLINE}`);
  const resolved = selected ?? selectPredecessorProof({predecessor, candidateTests});
  if (!resolved.ready) {
    say(resolved.blocked);
    return {status: EXIT_FAILURE, tests: []};
  }
  const {tests, ownCount, retainedCount, runLiveE2e} = resolved;
  say(`${TEXT.PLAN} ${predecessor.base}: ${tests.length} ${TEXT.UNION} ${ownCount}, ` +
    `${retainedCount} ${TEXT.RETAINED}`);
  const problems = executeAndAdmit(predecessor, tests, {checkoutRoot, reportRoot, sha, say});
  for (const found of problems) say(`${PROBLEM.NOT_ADMITTED} ${found.code} ${found.detail}`);
  if (problems.length === 0) say(`${TEXT.ADMITTED} ${tests.length} test(s) at ${sha}`);
  return {status: problems.length === 0 ? EXIT_SUCCESS : EXIT_FAILURE, tests, runLiveE2e};
}

export {TEXT as PROOF_MACHINERY_TEXT, predecessorExecutionClosureIdentical};
