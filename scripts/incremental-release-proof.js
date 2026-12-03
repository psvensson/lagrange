/**
 * Incremental release-proof planning and verification owner.
 *
 * A bounded commit on top of an ancestor with an exact-SHA corpus-full-v1
 * receipt can satisfy release-full-v1 by proving the affected change-proof
 * cone (zero retries) plus the static/model/chart/hardening release tail.
 *
 * Every decision is fail-closed and uses ONLY Node built-ins plus zero-external
 * repository checks so `proof-authority.js check` executes cleanly in bare CI
 * before `npm ci` installs node_modules.
 */

import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';

import {
  appendArrayValue, copyOwnDataRecord, copyOwnStringArray,
  createOrderedStringMap, createOrderedStringSet, orderedStringMapGet,
  orderedStringMapHas, orderedStringMapKeys, orderedStringMapSet,
  orderedStringSetAdd, orderedStringSetHas, orderedStringSetValues,
  sortStrings,
} from './checks/change-proof-string-collections.js';
import {
  packageChangeRequiresRelease, selectChangedTests,
} from './checks/change-selection.js';
import {
  CHANGE_ADDED, CHANGE_DELETED, CHANGE_MODIFIED, CHANGE_RENAMED,
  FULL_CORPUS_SHARE, FULL_CORPUS_TRIGGER_RULES,
  JSON_NUMBER_DECIMAL, JSON_NUMBER_EXPONENT_LOWER, JSON_NUMBER_EXPONENT_UPPER,
  JSON_STRING_QUOTE,
  LOCKFILE_PACKAGES_FIELD, LOCKFILE_ROOT_PACKAGE_KEY,
  PACKAGE_LOCKFILE_PATH, PACKAGE_MANIFEST_PATH, PROOF_MODE,
  REASON_SAFETY_SPINE, SAFETY_SPINE_PATH, SAFETY_SPINE_TESTS_FIELD,
  SELECTION_REFUSED,
} from './checks/change-selection-constants.js';
import {semanticPaths, vanishedPaths} from './checks/changed-paths.js';
import {spawnGit} from './checks/git-invocation.js';
import {gitProcessEnvironment} from './checks/git-process-environment.js';
import {IMPORT_GRAPH_PATH} from './checks/impact-proof-cone-constants.js';
import {derivePrimaryClasses} from './checks/test-primary-classification.js';
import {
  PRIMARY_CLASS_CONVERGENCE_PROBE,
} from './checks/test-primary-classification-constants.js';
import {
  SUBSYSTEM_MANIFEST_PATH,
} from './checks/test-subsystem-classification-constants.js';

const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayIsArray = Array.isArray;
const arrayJoin = Function.call.bind(Array.prototype.join);
const jsonParse = JSON.parse.bind(JSON);
const numberIsInteger = Number.isInteger;
const numberIsSafeInteger = Number.isSafeInteger;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectKeys = Object.keys;
const regExpTest = Function.call.bind(RegExp.prototype.test);
const stringIncludes = Function.call.bind(String.prototype.includes);
const stringMatchAll = Function.call.bind(String.prototype.matchAll);
const stringSplit = Function.call.bind(String.prototype.split);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringTrim = Function.call.bind(String.prototype.trim);
const toNumber = Number;

const UTF8 = 'utf8';
const NUL = '\0';
const NEWLINE = '\n';
const WHITESPACE_SPLIT = /\s+/u;
const FULL_SHA = /^[0-9a-f]{40}$/u;
const JSON_STRING_OR_NUMBER =
  /"(?:\\.|[^"\\])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/gu;
const NEGATIVE_ZERO = -0;
const PERCENT = 100;
const INCREMENTAL_ANCESTOR_LIMIT = 25;
const FIELD_BASE_SHA = 'baseSha';
const FIELD_AFFECTED_COUNT = 'affectedCount';
const FIELD_VERSION = 'version';
const FIELD_CLASSES = 'classes';
const STATUS_RENAMED_PREFIX = 'R';
const STATUS_DELETED_PREFIX = 'D';
const STATUS_ADDED_PREFIX = 'A';
const STDIO_IGNORE = 'ignore';
const STDIO_PIPE = 'pipe';
const GIT_DIFF = 'diff';
const GIT_NAME_STATUS = '--name-status';
const GIT_NULL_TERMINATED = '-z';
const GIT_RENAME_DETECTION = '-M';
const GIT_SHOW = 'show';
const GIT_MERGE_BASE = 'merge-base';
const GIT_IS_ANCESTOR = '--is-ancestor';
const GIT_REV_PARSE = 'rev-parse';
const GIT_HEAD = 'HEAD';
const GIT_REV_LIST = 'rev-list';
const GIT_FIRST_PARENT = '--first-parent';
const GIT_LS_REMOTE = 'ls-remote';
const GIT_REFS_FLAG = '--refs';
const GIT_STATUS_CLEAN_ARGS = Object.freeze([
  'status', '--porcelain', '--untracked-files=no', '--', '.', ':!solve/',
]);
const REASON_SEPARATOR = '; ';
const UNKNOWN_OUTCOME = 'unknown';
const RENAMED_RECORD_STRIDE = 3;
const NO_REASONS = Object.freeze([]);
const NO_FILES = Object.freeze([]);
const CITATION_VALID = Object.freeze({valid: true});

const INCREMENTAL_VALIDATION_MODE = Object.freeze({
  RECORD: 'record',
  CHECK: 'check',
});

const INCREMENTAL_PROBLEM = Object.freeze({
  DIFF_UNAVAILABLE: 'unable to diff incremental commit range',
  MALFORMED_DIFF: 'git returned an incomplete NUL-delimited change record',
  MANIFEST_UNAVAILABLE: 'subsystem manifest is unavailable or invalid',
  SAFETY_SPINE_UNAVAILABLE: 'safety spine manifest is unavailable or invalid',
  EMPTY_AFFECTED_PLAN: 'incremental affected test plan is empty',
  MULTIPLE_CITATIONS: 'incremental release proof must cite exactly one ancestor corpus proof',
  NOT_CITABLE_CONTRACT:
    'incremental corpus citation is allowed only for release-full-v1 citing corpus-full-v1',
  INVALID_BASE_SHA: 'incremental baseSha must be a full 40-char commit SHA',
  SELF_BASE_SHA: 'incremental baseSha must not equal subject SHA',
  INVALID_AFFECTED_COUNT: 'incremental affectedCount must be a positive integer',
  SUMMARY_SHORTFALL: 'receipt execution summary does not cover incremental affectedCount',
  NOT_ANCESTOR: 'incremental baseSha is not an ancestor of subject SHA',
});

function defaultGit(args, {cwd = process.cwd()} = {}) {
  return spawnGit(args, {
    cwd,
    encoding: UTF8,
    env: gitProcessEnvironment(),
    stdio: [STDIO_IGNORE, STDIO_PIPE, STDIO_PIPE],
  });
}

function trimmedText(value) {
  return typeof value === 'string' ? stringTrim(value) : '';
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !arrayIsArray(value);
}

/**
 * Whether a reusedProofs entry carries incremental-composition fields.
 * Any own baseSha or affectedCount field routes strictly through fail-closed
 * incremental verification and never through exact-SHA citation.
 * @param {unknown} cited
 * @return {boolean}
 */
function isIncrementalCitation(cited) {
  if (!isPlainRecord(cited)) return false;
  return (objectHasOwn(cited, FIELD_BASE_SHA) && cited.baseSha !== undefined) ||
    (objectHasOwn(cited, FIELD_AFFECTED_COUNT) && cited.affectedCount !== undefined);
}

function isLossyJsonNumberToken(token) {
  if (stringIncludes(token, JSON_NUMBER_DECIMAL) ||
      stringIncludes(token, JSON_NUMBER_EXPONENT_LOWER) ||
      stringIncludes(token, JSON_NUMBER_EXPONENT_UPPER)) {
    return true;
  }
  const numericValue = toNumber(token);
  return !numberIsSafeInteger(numericValue) || objectIs(numericValue, NEGATIVE_ZERO);
}

function hasLossyJsonNumber(text) {
  for (const match of stringMatchAll(text, JSON_STRING_OR_NUMBER)) {
    const token = match[0];
    if (token[0] === JSON_STRING_QUOTE) continue;
    if (isLossyJsonNumberToken(token)) return true;
  }
  return false;
}

function parseSafeJson(text) {
  if (hasLossyJsonNumber(text)) {
    return {ok: false, value: null};
  }
  try {
    return {ok: true, value: jsonParse(text)};
  } catch (error) {
    return {ok: false, value: null, detail: error.message};
  }
}

function readJsonFromRevision({relativePath, revision, cwd, git}) {
  const shown = git([GIT_SHOW, `${revision}:${relativePath}`], {cwd});
  if (shown.status !== 0) return {ok: false, value: null};
  return parseSafeJson(String(shown.stdout));
}

function readJsonFileSafe(filePath) {
  try {
    return {ok: true, value: jsonParse(fs.readFileSync(filePath, UTF8))};
  } catch (error) {
    return {ok: false, value: null, detail: error.message};
  }
}

function diffFailure(reason) {
  return {ok: false, records: NO_FILES, reason};
}

function parseNameStatusStep(fields, index) {
  const code = fields[index];
  const firstPath = fields[index + 1];
  if (!firstPath) return {ok: false, nextIndex: index + 2};
  if (stringStartsWith(code, STATUS_RENAMED_PREFIX)) {
    const destination = fields[index + 2];
    if (!destination) return {ok: false, nextIndex: index + RENAMED_RECORD_STRIDE};
    return {
      ok: true,
      nextIndex: index + RENAMED_RECORD_STRIDE,
      record: {status: CHANGE_RENAMED, oldPath: firstPath, path: destination},
    };
  }
  if (stringStartsWith(code, STATUS_DELETED_PREFIX)) {
    return {
      ok: true,
      nextIndex: index + 2,
      record: {status: CHANGE_DELETED, oldPath: firstPath, path: null},
    };
  }
  return {
    ok: true,
    nextIndex: index + 2,
    record: {
      status: stringStartsWith(code, STATUS_ADDED_PREFIX) ? CHANGE_ADDED : CHANGE_MODIFIED,
      oldPath: null,
      path: firstPath,
    },
  };
}

function parseCommittedNameStatus(stdout) {
  const rawFields = stringSplit(String(stdout), NUL);
  const fields = [];
  for (let index = 0; index < rawFields.length; index += 1) {
    if (rawFields[index].length > 0) appendArrayValue(fields, rawFields[index]);
  }
  const records = [];
  for (let index = 0; index < fields.length;) {
    const step = parseNameStatusStep(fields, index);
    if (!step.ok) return diffFailure(INCREMENTAL_PROBLEM.MALFORMED_DIFF);
    appendArrayValue(records, step.record);
    index = step.nextIndex;
  }
  return {ok: true, records};
}

function committedChangedPaths({baseSha, subjectSha, cwd, git}) {
  const diff = git([
    GIT_DIFF, GIT_NAME_STATUS, GIT_NULL_TERMINATED, GIT_RENAME_DETECTION,
    `${baseSha}..${subjectSha}`,
  ], {cwd});
  const parsed = diff.status === 0 ?
    parseCommittedNameStatus(diff.stdout) :
    diffFailure(INCREMENTAL_PROBLEM.DIFF_UNAVAILABLE);
  if (!parsed.ok) return diffFailure(parsed.reason);
  return {
    ok: true,
    changedPaths: semanticPaths(parsed.records),
    vanished: vanishedPaths(parsed.records),
  };
}

function committedPackageFields({baseSha, subjectSha, changedPaths, cwd, git}) {
  if (!arrayIncludes(changedPaths, PACKAGE_MANIFEST_PATH)) return [];
  const before = copyOwnDataRecord(
    readJsonFromRevision({relativePath: PACKAGE_MANIFEST_PATH, revision: baseSha, cwd, git}).value);
  const after = copyOwnDataRecord(
    readJsonFromRevision({
      relativePath: PACKAGE_MANIFEST_PATH, revision: subjectSha, cwd, git,
    }).value);
  if (!before || !after) return null;
  const keys = createOrderedStringSet(objectKeys(before));
  const afterKeys = objectKeys(after);
  for (let index = 0; index < afterKeys.length; index += 1) {
    orderedStringSetAdd(keys, afterKeys[index]);
  }
  const changed = createOrderedStringSet();
  const allKeys = orderedStringSetValues(keys);
  for (let index = 0; index < allKeys.length; index += 1) {
    const key = allKeys[index];
    const beforeOwn = objectHasOwn(before, key);
    const afterOwn = objectHasOwn(after, key);
    if (beforeOwn !== afterOwn || (beforeOwn && !isDeepStrictEqual(before[key], after[key]))) {
      orderedStringSetAdd(changed, key);
    }
  }
  return sortStrings(orderedStringSetValues(changed));
}

function lockfileDependencyGraph(lockfile) {
  const graph = copyOwnDataRecord(lockfile);
  if (!graph || !objectHasOwn(graph, LOCKFILE_PACKAGES_FIELD)) return null;
  const packages = copyOwnDataRecord(graph[LOCKFILE_PACKAGES_FIELD]);
  if (!packages || !objectHasOwn(packages, LOCKFILE_ROOT_PACKAGE_KEY)) return null;
  const packagePaths = objectKeys(packages);
  for (let index = 0; index < packagePaths.length; index += 1) {
    const packagePath = packagePaths[index];
    const record = copyOwnDataRecord(packages[packagePath]);
    if (!record) return null;
    packages[packagePath] = record;
  }
  const rootPackage = packages[LOCKFILE_ROOT_PACKAGE_KEY];
  graph[LOCKFILE_PACKAGES_FIELD] = packages;
  delete graph[FIELD_VERSION];
  delete rootPackage[FIELD_VERSION];
  return graph;
}

function committedLockfileGraphChanged({baseSha, subjectSha, changedPaths, cwd, git}) {
  if (!arrayIncludes(changedPaths, PACKAGE_LOCKFILE_PATH)) return false;
  const before = lockfileDependencyGraph(readJsonFromRevision({
    relativePath: PACKAGE_LOCKFILE_PATH, revision: baseSha, cwd, git,
  }).value);
  const after = lockfileDependencyGraph(readJsonFromRevision({
    relativePath: PACKAGE_LOCKFILE_PATH, revision: subjectSha, cwd, git,
  }).value);
  if (!before || !after) return null;
  return !isDeepStrictEqual(before, after);
}

function ruleTriggersOn(rule, changedPath) {
  return regExpTest(rule.pattern, changedPath) &&
    !(rule.exempt !== undefined && objectHasOwn(rule.exempt, changedPath));
}

function fullCorpusTriggerHits(changedPaths) {
  const hits = [];
  for (let ruleIndex = 0; ruleIndex < FULL_CORPUS_TRIGGER_RULES.length; ruleIndex += 1) {
    const rule = FULL_CORPUS_TRIGGER_RULES[ruleIndex];
    for (let pathIndex = 0; pathIndex < changedPaths.length; pathIndex += 1) {
      if (ruleTriggersOn(rule, changedPaths[pathIndex])) {
        appendArrayValue(hits, `changed ${rule.id}: ${changedPaths[pathIndex]}`);
      }
    }
  }
  return hits;
}

function incrementalRangeAnalysis({baseSha, subjectSha, cwd, git = defaultGit}) {
  const diff = committedChangedPaths({baseSha, subjectSha, cwd, git});
  if (!diff.ok) {
    return {
      ok: false,
      changedPaths: [],
      vanished: createOrderedStringSet(),
      packageFields: null,
      lockfileChanged: null,
      problems: [diff.reason],
    };
  }
  const packageFields = committedPackageFields({
    baseSha, subjectSha, changedPaths: diff.changedPaths, cwd, git,
  });
  const lockfileChanged = committedLockfileGraphChanged({
    baseSha, subjectSha, changedPaths: diff.changedPaths, cwd, git,
  });
  const problems = fullCorpusTriggerHits(diff.changedPaths);
  const releaseProblem = packageChangeRequiresRelease(
    diff.changedPaths, packageFields, lockfileChanged);
  if (releaseProblem) appendArrayValue(problems, releaseProblem);
  return {
    ok: true,
    changedPaths: diff.changedPaths,
    vanished: diff.vanished,
    packageFields,
    lockfileChanged,
    problems,
  };
}

function loadCorpusManifestSize(cwd) {
  const manifest = copyOwnDataRecord(readJsonFileSafe(
    path.join(cwd, SUBSYSTEM_MANIFEST_PATH)).value);
  const classes = copyOwnDataRecord(manifest?.[FIELD_CLASSES]);
  if (!classes) return {ok: false, size: 0};
  const size = objectKeys(classes).length;
  return size > 0 ? {ok: true, size} : {ok: false, size: 0};
}

function loadSafetySpineTests(cwd) {
  const manifest = copyOwnDataRecord(readJsonFileSafe(path.join(cwd, SAFETY_SPINE_PATH)).value);
  const tests = copyOwnStringArray(manifest?.[SAFETY_SPINE_TESTS_FIELD]);
  if (!tests || tests.length === 0) return {ok: false, tests: []};
  const unique = createOrderedStringSet(tests);
  if (orderedStringSetValues(unique).length !== tests.length) return {ok: false, tests: []};
  return {ok: true, tests};
}

function addTestReasons(merged, testPath, reasons) {
  if (!orderedStringMapHas(merged, testPath)) {
    orderedStringMapSet(merged, testPath, createOrderedStringSet());
  }
  const held = orderedStringMapGet(merged, testPath);
  for (let index = 0; index < reasons.length; index += 1) {
    orderedStringSetAdd(held, reasons[index]);
  }
}

function buildIncrementalFileList(spineTests, selectedTests, cwd) {
  const merged = createOrderedStringMap();
  for (let index = 0; index < spineTests.length; index += 1) {
    addTestReasons(merged, spineTests[index], [REASON_SAFETY_SPINE]);
  }
  for (let index = 0; index < selectedTests.length; index += 1) {
    addTestReasons(merged, selectedTests[index].path, selectedTests[index].reasons);
  }
  const primaryClasses = derivePrimaryClasses(cwd).classes;
  const sortedPaths = sortStrings(orderedStringMapKeys(merged));
  const files = [];
  for (let index = 0; index < sortedPaths.length; index += 1) {
    const testPath = sortedPaths[index];
    const reasons = orderedStringSetValues(orderedStringMapGet(merged, testPath));
    const excludedProbe = primaryClasses[testPath] === PRIMARY_CLASS_CONVERGENCE_PROBE &&
      !arrayIncludes(reasons, REASON_SAFETY_SPINE);
    if (!excludedProbe) appendArrayValue(files, testPath);
  }
  return files;
}

function refusedIncrementalPlan(reasons, changedPaths = [], selectionKind = SELECTION_REFUSED) {
  return {
    admitted: false,
    mode: PROOF_MODE.FULL_CORPUS,
    status: selectionKind,
    files: [],
    reasons,
    changedPaths,
  };
}

function collectPlanBlockers({selection, rangeProblems, files, corpusSize}) {
  const blockers = [];
  if (selection.kind === SELECTION_REFUSED) {
    appendArrayValue(blockers, `selection refused: ${selection.refusalCode}`);
    for (let index = 0; index < selection.refusals.length; index += 1) {
      appendArrayValue(blockers, selection.refusals[index]);
    }
  }
  for (let index = 0; index < rangeProblems.length; index += 1) {
    appendArrayValue(blockers, rangeProblems[index]);
  }
  if (selection.kind !== SELECTION_REFUSED && files.length > corpusSize * FULL_CORPUS_SHARE) {
    appendArrayValue(blockers, `cone is ${files.length} of ${corpusSize} ` +
      `classified tests, above ${FULL_CORPUS_SHARE * PERCENT}%`);
  }
  if (selection.kind !== SELECTION_REFUSED && files.length === 0) {
    appendArrayValue(blockers, INCREMENTAL_PROBLEM.EMPTY_AFFECTED_PLAN);
  }
  return blockers;
}

/**
 * Compute the fail-closed incremental release-proof plan for `baseSha..subjectSha`.
 * Admits ONLY when selection is not REFUSED, zero full-corpus triggers or
 * release-surface changes hit, cone size is within FULL_CORPUS_SHARE, and the
 * resulting affected file list is non-empty.
 * @param {{baseSha: string, subjectSha: string, cwd?: string, git?: Function}} input
 * @return {{admitted: boolean, mode: string, status: string, files: string[],
 *   reasons: string[], changedPaths: string[]}}
 */
function planIncrementalReleaseProof({
  baseSha, subjectSha, cwd = process.cwd(), git = defaultGit,
}) {
  const range = incrementalRangeAnalysis({baseSha, subjectSha, cwd, git});
  if (!range.ok) return refusedIncrementalPlan(range.problems);
  const corpus = loadCorpusManifestSize(cwd);
  if (!corpus.ok) {
    return refusedIncrementalPlan([INCREMENTAL_PROBLEM.MANIFEST_UNAVAILABLE], range.changedPaths);
  }
  const spine = loadSafetySpineTests(cwd);
  if (!spine.ok) {
    return refusedIncrementalPlan(
      [INCREMENTAL_PROBLEM.SAFETY_SPINE_UNAVAILABLE], range.changedPaths);
  }
  const selection = selectChangedTests({
    root: cwd,
    changedPaths: range.changedPaths,
    changedPackageFields: range.packageFields,
    lockfileGraphChanged: range.lockfileChanged,
    vanishedPaths: range.vanished,
  });
  const files = selection.kind === SELECTION_REFUSED ?
    NO_FILES : buildIncrementalFileList(spine.tests, selection.tests, cwd);
  const blockers = collectPlanBlockers({
    selection, rangeProblems: range.problems, files, corpusSize: corpus.size,
  });
  if (blockers.length > 0) {
    return refusedIncrementalPlan(blockers, range.changedPaths, selection.kind);
  }
  return {
    admitted: true,
    mode: PROOF_MODE.CHANGE_PROOF,
    status: selection.kind,
    files,
    reasons: NO_REASONS,
    changedPaths: range.changedPaths,
  };
}

function isGitAncestor({ancestorSha, descendantSha, cwd, git = defaultGit}) {
  const check = git([GIT_MERGE_BASE, GIT_IS_ANCESTOR, ancestorSha, descendantSha], {cwd});
  return check.status === 0;
}

function hasFullIncrementalCheckMetadata({subjectSha, cwd, git = defaultGit}) {
  if (!cwd) return false;
  if (!fs.existsSync(path.join(cwd, IMPORT_GRAPH_PATH)) ||
      !fs.existsSync(path.join(cwd, SUBSYSTEM_MANIFEST_PATH)) ||
      !fs.existsSync(path.join(cwd, SAFETY_SPINE_PATH))) {
    return false;
  }
  const head = git([GIT_REV_PARSE, GIT_HEAD], {cwd});
  if (head.status !== 0 || trimmedText(head.stdout) !== subjectSha) return false;
  const clean = git([...GIT_STATUS_CLEAN_ARGS], {cwd});
  return clean.status === 0 && trimmedText(clean.stdout) === '';
}

function summaryCoversIncremental(summary, affectedCount) {
  return isPlainRecord(summary) &&
    numberIsInteger(summary.planned) && summary.planned >= affectedCount &&
    numberIsInteger(summary.executed) && summary.executed >= affectedCount &&
    numberIsInteger(summary.assertions) && summary.assertions > 0 &&
    numberIsInteger(summary.runs) && summary.runs > 0;
}

function invalidCitation(code, detail) {
  return {valid: false, problem: {code, detail}};
}

function validateCitationShape({
  cited, subjectSha, contract, releaseContract, corpusProofId, summary, mode, problemCodes,
}) {
  if (contract !== releaseContract || cited.proofId !== corpusProofId) {
    return invalidCitation(
      problemCodes.REUSED_PROOF_NOT_CITABLE, INCREMENTAL_PROBLEM.NOT_CITABLE_CONTRACT);
  }
  if (!regExpTest(FULL_SHA, trimmedText(cited.baseSha))) {
    return invalidCitation(
      problemCodes.REUSED_PROOF_UNPROVEN, INCREMENTAL_PROBLEM.INVALID_BASE_SHA);
  }
  if (cited.baseSha === subjectSha) {
    return invalidCitation(problemCodes.REUSED_PROOF_UNPROVEN, INCREMENTAL_PROBLEM.SELF_BASE_SHA);
  }
  if (!numberIsInteger(cited.affectedCount) || cited.affectedCount <= 0) {
    return invalidCitation(
      problemCodes.REUSED_PROOF_UNPROVEN, INCREMENTAL_PROBLEM.INVALID_AFFECTED_COUNT);
  }
  if (mode === INCREMENTAL_VALIDATION_MODE.CHECK &&
      !summaryCoversIncremental(summary, cited.affectedCount)) {
    return invalidCitation(
      problemCodes.REUSED_PROOF_UNPROVEN, INCREMENTAL_PROBLEM.SUMMARY_SHORTFALL);
  }
  return CITATION_VALID;
}

function refusedCitation(code, detail) {
  return {problems: [{code, detail}], requiredFiles: NO_FILES};
}

function resolveAncestorCorpusProof({
  cited, corpusProofId, remote, cwd, git, resolveProof, provenOutcome, exactResolution,
  problemCodes,
}) {
  const resolved = resolveProof({proofId: corpusProofId, sha: cited.baseSha, remote, cwd, git});
  if (resolved?.outcome === provenOutcome &&
      resolved.resolution === exactResolution &&
      resolved.objectSha === cited.objectSha) {
    return CITATION_VALID;
  }
  const outcome = resolved?.outcome ? resolved.outcome : UNKNOWN_OUTCOME;
  return invalidCitation(
    problemCodes.REUSED_PROOF_UNPROVEN,
    `${corpusProofId} ${cited.baseSha} ${cited.objectSha}: ${outcome}`,
  );
}

function verifyIncrementalPlanOrRange({cited, subjectSha, mode, cwd, git, problemCodes}) {
  const requireFullPlan = mode === INCREMENTAL_VALIDATION_MODE.RECORD ||
    hasFullIncrementalCheckMetadata({subjectSha, cwd, git});
  if (requireFullPlan) {
    const plan = planIncrementalReleaseProof({baseSha: cited.baseSha, subjectSha, cwd, git});
    if (!plan.admitted || plan.mode !== PROOF_MODE.CHANGE_PROOF) {
      return refusedCitation(
        problemCodes.REUSED_PROOF_UNPROVEN,
        `incremental range ${cited.baseSha}..${subjectSha} requires full-corpus: ` +
          arrayJoin(plan.reasons, REASON_SEPARATOR),
      );
    }
    if (plan.files.length !== cited.affectedCount) {
      return refusedCitation(
        problemCodes.REUSED_PROOF_UNPROVEN,
        `incremental affectedCount ${cited.affectedCount} != planned ${plan.files.length}`,
      );
    }
    return {problems: NO_REASONS, requiredFiles: plan.files};
  }
  const range = incrementalRangeAnalysis({baseSha: cited.baseSha, subjectSha, cwd, git});
  if (!range.ok || range.problems.length > 0) {
    return refusedCitation(
      problemCodes.REUSED_PROOF_UNPROVEN,
      `incremental range ${cited.baseSha}..${subjectSha} violates release/trigger guard: ` +
        arrayJoin(range.problems, REASON_SEPARATOR),
    );
  }
  return {problems: NO_REASONS, requiredFiles: NO_FILES};
}

/**
 * Validate incremental reusedProofs entries at record time or check time.
 * @param {Object} options
 * @return {{problems: Array<{code: string, detail: string}>, requiredFiles: string[]}}
 */
function evaluateIncrementalCitations({
  reusedProofs,
  subjectSha,
  contract,
  releaseContract,
  corpusProofId,
  summary = null,
  mode,
  remote,
  cwd,
  git = defaultGit,
  resolveProof,
  provenOutcome,
  exactResolution,
  problemCodes,
}) {
  if (!arrayIsArray(reusedProofs) || reusedProofs.length !== 1) {
    return refusedCitation(
      problemCodes.REUSED_PROOF_UNPROVEN, INCREMENTAL_PROBLEM.MULTIPLE_CITATIONS);
  }
  const [cited] = reusedProofs;
  const shape = validateCitationShape({
    cited, subjectSha, contract, releaseContract, corpusProofId, summary, mode, problemCodes,
  });
  if (!shape.valid) return {problems: [shape.problem], requiredFiles: NO_FILES};
  if (!cwd || !isGitAncestor({ancestorSha: cited.baseSha, descendantSha: subjectSha, cwd, git})) {
    return refusedCitation(
      problemCodes.REUSED_PROOF_UNPROVEN,
      `${INCREMENTAL_PROBLEM.NOT_ANCESTOR}: ${cited.baseSha} !<= ${subjectSha}`,
    );
  }
  const ancestorProof = resolveAncestorCorpusProof({
    cited, corpusProofId, remote, cwd, git, resolveProof, provenOutcome, exactResolution,
    problemCodes,
  });
  if (!ancestorProof.valid) return {problems: [ancestorProof.problem], requiredFiles: NO_FILES};
  return verifyIncrementalPlanOrRange({cited, subjectSha, mode, cwd, git, problemCodes});
}

function listFirstParentAncestors({headSha, cwd, git}) {
  const revList = git([
    GIT_REV_LIST, GIT_FIRST_PARENT, `--max-count=${INCREMENTAL_ANCESTOR_LIMIT + 1}`, headSha,
  ], {cwd});
  if (revList.status !== 0) return [];
  const lines = stringSplit(trimmedText(revList.stdout), NEWLINE);
  const ancestors = [];
  for (let index = 0; index < lines.length; index += 1) {
    const candidate = stringTrim(lines[index]);
    if (candidate === headSha || !regExpTest(FULL_SHA, candidate)) continue;
    appendArrayValue(ancestors, candidate);
    if (ancestors.length >= INCREMENTAL_ANCESTOR_LIMIT) break;
  }
  return ancestors;
}

function parsePresentRefs(stdout) {
  const present = createOrderedStringSet();
  const lines = stringSplit(trimmedText(stdout), NEWLINE);
  for (let index = 0; index < lines.length; index += 1) {
    const line = stringTrim(lines[index]);
    if (line.length === 0) continue;
    const fields = stringSplit(line, WHITESPACE_SPLIT);
    if (fields.length === 2 && regExpTest(FULL_SHA, fields[0])) {
      orderedStringSetAdd(present, fields[1]);
    }
  }
  return present;
}

/**
 * Walk up to 25 first-parent ancestors (skipping HEAD) and return the nearest
 * ancestor with a PROVEN exact-SHA corpus-full-v1 receipt, or null.
 * @param {Object} options
 * @return {{baseSha: string, proof: Object}|null}
 */
function findNearestProvenCorpusAncestor({
  headSha,
  remote,
  cwd = process.cwd(),
  git = defaultGit,
  resolveProof,
  proofRef,
  corpusProofId,
  provenOutcome,
  exactResolution,
}) {
  const ancestors = listFirstParentAncestors({headSha, cwd, git});
  if (ancestors.length === 0) return null;
  const refs = [];
  for (let index = 0; index < ancestors.length; index += 1) {
    appendArrayValue(refs, proofRef(corpusProofId, ancestors[index]));
  }
  const listed = git([GIT_LS_REMOTE, GIT_REFS_FLAG, remote, ...refs], {cwd});
  if (listed.status !== 0) return null;
  const present = parsePresentRefs(listed.stdout);
  for (let index = 0; index < ancestors.length; index += 1) {
    const baseSha = ancestors[index];
    if (!orderedStringSetHas(present, proofRef(corpusProofId, baseSha))) continue;
    const resolved = resolveProof({proofId: corpusProofId, sha: baseSha, remote, cwd, git});
    if (resolved?.outcome === provenOutcome && resolved.resolution === exactResolution) {
      return {baseSha, proof: resolved};
    }
  }
  return null;
}

export {
  INCREMENTAL_ANCESTOR_LIMIT,
  INCREMENTAL_VALIDATION_MODE,
  evaluateIncrementalCitations,
  findNearestProvenCorpusAncestor,
  isIncrementalCitation,
  planIncrementalReleaseProof,
};
