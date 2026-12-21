// Canonical release-acceptance obligation and inherited-qualification owner.
// Node built-ins only (bare-CI safe). Independently derives required release
// commands, release-tail child obligations, and inherited corpus findings from
// the committed tree and immutable proof citations rather than trusting the
// submitted summary.
import {createHash} from 'node:crypto';
import path from 'node:path';
import {
  TAIL_PRODUCER_KIND, verifyReleaseTailEvidenceOnReceipt,
} from './release-tail-evidence.js';
import {isHistoricalAttemptIncomplete} from './test-retry-policy.js';

const RELEASE_TAIL_MANIFEST_PATH =
  'test/manifests/project-hardening-proof-release-tail-manifest.json';
const GOLDEN_GUARD_SCRIPT_PATH =
  'scripts/checks/run-golden-capability-guard-scenarios.js';
const FOCUSED_RUNNER_SCRIPT_PATH = 'scripts/run-test-files.js';
const OWNER_DEBT_SCRIPT_PATH = 'scripts/generate-global-owner-debt-inventory.js';
const DEFAULT_OWNER_DEBT_OUTPUT_PATH = 'test-output/analysis/owner-debt-live-inventory.json';
const OWNER_DEBT_OUTPUT_FLAG = '--output';
const OWNER_DEBT_RECEIPT_ONLY_FLAGS = Object.freeze([
  '--verify-import-graph', '--refresh-import-graph-only',
]);
const RELEASE_EXECUTION_SEMANTICS_VERSION = 2;
const DIGEST_SHA256 = 'sha256';
const DIGEST_HEX = 'hex';
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const GIT_SHOW = 'show';
const TEST_PATH_PREFIX = 'test/';
const TEST_FILE_SUFFIX = '.test.js';
const RELEASE_MODE_FULL = 'full-corpus';
const RELEASE_MODE_INCREMENTAL = 'incremental-corpus';
const RELEASE_MODE_EXACT_CORPUS = 'reuse-exact-corpus';
const VERDICT_PASSED = 'passed';
const VERDICT_PASSED_QUALIFIED = 'passed-qualified';
const VERDICT_UNKNOWN = 'unknown';
const RETRY_POLICY_REFUSE = 'refuse';
const NODE_EXECUTABLE = 'node';
const NODE_BINARY_NAMES = Object.freeze(['node', 'node.exe']);
const CLASSIFIED_RUNNER_SCRIPT = 'scripts/run-classified-test-files.js';
const STDIN_FLAG = '--stdin';
const HARDENING_RUNNER_SCRIPT = 'scripts/run-project-hardening-acceptance.js';
const MANIFEST_FLAG = '--manifest';
const TAG_HEADER_TYPE_LINE = 'type commit';
const RECEIPT_TAG_ROOT = 'lagrange-proof';
const TAG_HAS_NO_MESSAGE = 'annotated tag has no message';
const PRODUCER_KIND_GITHUB_ACTIONS = 'github-actions';
const PRODUCER_KIND_LOCAL_CLI = 'local-cli';
const PRODUCER_FALLBACK_WORKFLOW = 'workflow';
const PRODUCER_FALLBACK_RUN = 'run';
const PRODUCER_FALLBACK_ATTEMPT = '1';
const GITHUB_ACTIONS_TRUE = 'true';
const TAG_BODY_SEPARATOR = '\n\n';
const NEWLINE = '\n';
const SPACE = ' ';
const MS_PER_SECOND = 1000;
const FIRST_FAILURE_LABEL = 'first-failure';
const FIRST_FAILURE_INDENT = '  ';
const FIRST_FAILURE_DETAIL_SEP = '; ';
const ORIGIN_OWN = 'own';
const ORIGIN_INHERITED = 'inherited';
const HISTORICAL_INCOMPLETE_TAG = 'historicalDetailIncomplete=true';
const MANIFEST_ERROR = Object.freeze({
  COMMANDS_MISSING: 'commands missing',
  COMMAND_ID_MISSING: 'command id missing',
  ARTIFACT_PATH_MISSING: 'command requiredArtifact.path missing',
  GOLDEN_GUARD_UNREADABLE: `${GOLDEN_GUARD_SCRIPT_PATH} unreadable`,
  GOLDEN_GUARD_EMPTY: `${GOLDEN_GUARD_SCRIPT_PATH} names no test files`,
});

const RELEASE_COMMAND_LABEL = Object.freeze({
  STATIC: 'complete-ci-static-proof',
  MODELS: 'complete-ci-model-contracts',
  CORPUS: 'complete-ci-corpus',
  INCREMENTAL: 'incremental-affected-tests',
  CHART_SYNC: 'complete-ci-chart-endpoint-sync',
  HARDENING_TAIL: 'release-hardening-tail',
});

const RELEASE_NON_CORPUS_COMMANDS = Object.freeze([
  RELEASE_COMMAND_LABEL.STATIC,
  RELEASE_COMMAND_LABEL.MODELS,
  RELEASE_COMMAND_LABEL.CHART_SYNC,
  RELEASE_COMMAND_LABEL.HARDENING_TAIL,
]);

const EXPECTED_NPM_COMMAND_ARGV = Object.freeze({
  [RELEASE_COMMAND_LABEL.STATIC]: Object.freeze(['npm', 'run', 'test:static']),
  [RELEASE_COMMAND_LABEL.MODELS]: Object.freeze(['npm', 'run', 'model:contracts']),
  [RELEASE_COMMAND_LABEL.CORPUS]: Object.freeze(['npm', 'run', 'test:all']),
  [RELEASE_COMMAND_LABEL.CHART_SYNC]: Object.freeze(['npm', 'run', 'test:chart:endpoint-sync']),
});

const RELEASE_OBLIGATION_PROBLEM = Object.freeze({
  TAIL_MANIFEST_UNREADABLE: 'release-tail-manifest-unreadable',
  REQUIRED_COMMAND_MISSING: 'release-required-command-missing',
  REQUIRED_COMMAND_FAILED: 'release-required-command-failed',
  REQUIRED_COMMAND_DUPLICATE: 'release-required-command-duplicate',
  REQUIRED_COMMAND_ARGV_MISMATCH: 'release-required-command-argv-mismatch',
  TAIL_CHILD_MISSING: 'release-tail-child-missing',
  TAIL_CHILD_FAILED: 'release-tail-child-failed',
  TAIL_CHILD_ARGV_MISMATCH: 'release-tail-child-argv-mismatch',
  TAIL_CHILD_ARTIFACT_PATH_MISMATCH: 'release-tail-child-artifact-path-mismatch',
  TAIL_CHILD_ARTIFACT_DIGEST_INVALID: 'release-tail-child-artifact-digest-invalid',
  TAIL_TESTS_NOT_COVERED: 'release-tail-tests-not-covered',
  INHERITED_QUALIFICATION_MISMATCH: 'release-inherited-qualification-mismatch',
  INHERITED_OUTCOME_MISMATCH: 'release-inherited-outcome-mismatch',
});

const QUALIFICATION_PROBLEM = Object.freeze({
  RETRY_REFUSED_BY_CONTRACT: 'contract does not allow retry-qualified tests',
  QUALIFIED_OUTCOME_MISMATCH: 'retry-qualified execution requires outcome passed-qualified',
  QUALIFICATION_COUNT_MISMATCH: 'receipt qualification count does not match passedOnRetry',
  QUALIFICATION_ENTRY_INCOMPLETE: 'receipt qualification entry is incomplete',
  UNQUALIFIED_OUTCOME_MISMATCH: 'unqualified execution requires outcome passed',
  UNQUALIFIED_CARRIES_ENTRIES: 'unqualified receipt must not carry qualification entries',
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function validQualificationEntry(entry) {
  return isPlainObject(entry) && isNonEmptyString(entry.file) &&
    Array.isArray(entry.attempts) && entry.attempts.length > 1;
}

function validInheritedQualificationEntry(entry) {
  return isPlainObject(entry) && isNonEmptyString(entry.file) &&
    isNonEmptyString(entry.sourceProofId) && isNonEmptyString(entry.sourceObjectSha) &&
    Array.isArray(entry.attempts) && entry.attempts.length > 1;
}

function arraysEqual(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function executableMatches(actual, expected) {
  if (!isNonEmptyString(actual) || !isNonEmptyString(expected)) return false;
  const actualBase = path.basename(actual);
  if (expected === NODE_EXECUTABLE) return NODE_BINARY_NAMES.includes(actualBase);
  return actualBase === path.basename(expected);
}

function commandArgvMatches(label, argv) {
  if (!Array.isArray(argv) || argv.length === 0) return false;
  if (Object.hasOwn(EXPECTED_NPM_COMMAND_ARGV, label)) {
    const expected = EXPECTED_NPM_COMMAND_ARGV[label];
    return executableMatches(argv[0], expected[0]) && arraysEqual(argv.slice(1), expected.slice(1));
  }
  if (label === RELEASE_COMMAND_LABEL.INCREMENTAL) {
    return executableMatches(argv[0], NODE_EXECUTABLE) &&
      arraysEqual(argv.slice(1), [CLASSIFIED_RUNNER_SCRIPT, STDIN_FLAG]);
  }
  if (label === RELEASE_COMMAND_LABEL.HARDENING_TAIL) {
    return executableMatches(argv[0], NODE_EXECUTABLE) &&
      arraysEqual(argv.slice(1),
        [HARDENING_RUNNER_SCRIPT, MANIFEST_FLAG, RELEASE_TAIL_MANIFEST_PATH]);
  }
  return true;
}

function childArgvMatches(actualArgv, expected) {
  if (!Array.isArray(actualArgv) || actualArgv.length === 0) return false;
  if (arraysEqual(actualArgv, expected.argv)) return true;
  if (expected.executable !== null && executableMatches(actualArgv[0], expected.executable)) {
    return arraysEqual(actualArgv.slice(1), expected.argv);
  }
  return false;
}

function readCommittedFile(sha, relativePath, {cwd, git}) {
  if (!cwd || typeof git !== 'function') return null;
  const result = git([GIT_SHOW, `${sha}:${relativePath}`], {cwd});
  if (result?.status !== 0) return null;
  return String(result.stdout ?? '');
}

function extractGuardTestPathsFromScript(source) {
  if (typeof source !== 'string' || source.length === 0) return [];
  const matches = source.matchAll(/['"](test\/[^'"]+\.test\.js)['"]/gu);
  const files = new Set();
  for (const match of matches) files.add(match[1]);
  return [...files].sort();
}

function extractTestFilesFromArgv(argv) {
  if (!Array.isArray(argv)) return [];
  const files = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (typeof arg === 'string' && arg.startsWith(TEST_PATH_PREFIX) &&
        arg.endsWith(TEST_FILE_SUFFIX)) {
      files.push(arg);
    }
  }
  return files;
}

function unreadableTail(detail) {
  return {
    ok: false,
    reason: `${RELEASE_OBLIGATION_PROBLEM.TAIL_MANIFEST_UNREADABLE}: ${detail}`,
    manifestDigest: null,
    childCommands: [],
    requiredTestFiles: [],
    focusedTestFiles: [],
    goldenGuardTestFiles: [],
  };
}

function parseReleaseTailManifest(manifestText) {
  if (manifestText === null) return {manifest: null, error: RELEASE_TAIL_MANIFEST_PATH};
  try {
    const manifest = JSON.parse(manifestText);
    if (!Array.isArray(manifest?.commands) || manifest.commands.length === 0) {
      return {manifest: null, error: MANIFEST_ERROR.COMMANDS_MISSING};
    }
    return {manifest, error: null};
  } catch (error) {
    return {manifest: null, error: error.message};
  }
}

function ownerDebtOutputPathFromArgv(argv) {
  if (OWNER_DEBT_RECEIPT_ONLY_FLAGS.some((flag) => argv.includes(flag))) return null;
  const outputIndex = argv.indexOf(OWNER_DEBT_OUTPUT_FLAG);
  if (outputIndex >= 0 && isNonEmptyString(argv[outputIndex + 1])) return argv[outputIndex + 1];
  return DEFAULT_OWNER_DEBT_OUTPUT_PATH;
}

function classifyTailChild(cmd) {
  const argv = Array.isArray(cmd?.argv) ? cmd.argv : [];
  if (argv.includes(GOLDEN_GUARD_SCRIPT_PATH)) return TAIL_PRODUCER_KIND.GOLDEN_GUARDS;
  if (argv.includes(OWNER_DEBT_SCRIPT_PATH)) return TAIL_PRODUCER_KIND.OWNER_DEBT;
  if (argv.includes(FOCUSED_RUNNER_SCRIPT_PATH)) return TAIL_PRODUCER_KIND.FOCUSED_TESTS;
  return TAIL_PRODUCER_KIND.GENERIC;
}

function collectManifestCommand(cmd, {
  sha, cwd, git, childCommands, testFiles, focusedTestFiles, goldenGuardTestFiles,
}) {
  if (!isNonEmptyString(cmd?.id)) return MANIFEST_ERROR.COMMAND_ID_MISSING;
  if (!isNonEmptyString(cmd?.requiredArtifact?.path)) return MANIFEST_ERROR.ARTIFACT_PATH_MISSING;
  const argv = Array.isArray(cmd.argv) ? [...cmd.argv] : [];
  const producerKind = classifyTailChild(cmd);
  const childTests = [];
  if (producerKind === TAIL_PRODUCER_KIND.FOCUSED_TESTS) {
    for (const file of extractTestFilesFromArgv(argv)) {
      childTests.push(file);
      testFiles.add(file);
      focusedTestFiles.add(file);
    }
  } else if (producerKind === TAIL_PRODUCER_KIND.GOLDEN_GUARDS) {
    const guardSource = readCommittedFile(sha, GOLDEN_GUARD_SCRIPT_PATH, {cwd, git});
    if (guardSource === null) return MANIFEST_ERROR.GOLDEN_GUARD_UNREADABLE;
    const guardFiles = extractGuardTestPathsFromScript(guardSource);
    if (guardFiles.length === 0) return MANIFEST_ERROR.GOLDEN_GUARD_EMPTY;
    for (const file of guardFiles) {
      childTests.push(file);
      testFiles.add(file);
      goldenGuardTestFiles.add(file);
    }
  } else {
    for (const file of extractTestFilesFromArgv(argv)) {
      childTests.push(file);
      testFiles.add(file);
    }
  }
  childCommands.push({
    id: cmd.id,
    executable: cmd.executable ?? null,
    argv,
    artifactPath: cmd.requiredArtifact?.path ?? null,
    producerKind,
    requiredTestFiles: [...new Set(childTests)].sort(),
    ownerDebtOutputPath: producerKind === TAIL_PRODUCER_KIND.OWNER_DEBT ?
      ownerDebtOutputPathFromArgv(argv) : null,
  });
  return null;
}

/**
 * Independently derive the release-hardening-tail child command specs and
 * required test files directly from the committed tree at `sha`.
 * Fails closed if the release-tail manifest is missing or malformed.
 * @param {{sha: string, cwd: string, git: Function}} input
 * @return {{ok: boolean, reason?: string, manifestDigest: string|null,
 *   childCommands: Array<Object>, requiredTestFiles: string[],
 *   focusedTestFiles: string[], goldenGuardTestFiles: string[]}}
 */
export function deriveReleaseTailObligations({sha, cwd, git}) {
  const manifestText = readCommittedFile(sha, RELEASE_TAIL_MANIFEST_PATH, {cwd, git});
  const {manifest, error} = parseReleaseTailManifest(manifestText);
  if (error !== null) return unreadableTail(error);
  const childCommands = [];
  const testFiles = new Set((manifest.requiredTestFiles ?? []).filter(isNonEmptyString));
  const focusedTestFiles = new Set();
  const goldenGuardTestFiles = new Set();
  for (const cmd of manifest.commands) {
    const cmdError = collectManifestCommand(cmd, {
      sha, cwd, git, childCommands, testFiles, focusedTestFiles, goldenGuardTestFiles,
    });
    if (cmdError !== null) return unreadableTail(cmdError);
  }
  return {
    ok: true,
    manifestDigest: createHash(DIGEST_SHA256).update(manifestText).digest(DIGEST_HEX),
    childCommands,
    requiredTestFiles: [...testFiles].sort(),
    focusedTestFiles: [...focusedTestFiles].sort(),
    goldenGuardTestFiles: [...goldenGuardTestFiles].sort(),
  };
}

function validateSingleTailChild(expected, actual, problems) {
  if (!actual) {
    problems.push({code: RELEASE_OBLIGATION_PROBLEM.TAIL_CHILD_MISSING, detail: expected.id});
    return;
  }
  if (actual.exitStatus !== 0) {
    problems.push({
      code: RELEASE_OBLIGATION_PROBLEM.TAIL_CHILD_FAILED,
      detail: `${expected.id} exited ${actual.exitStatus}`,
    });
  }
  if (!childArgvMatches(actual.argv, expected)) {
    problems.push({
      code: RELEASE_OBLIGATION_PROBLEM.TAIL_CHILD_ARGV_MISMATCH,
      detail: `${expected.id} argv mismatch`,
    });
  }
  if (expected.artifactPath !== null && actual.artifactPath !== expected.artifactPath) {
    problems.push({
      code: RELEASE_OBLIGATION_PROBLEM.TAIL_CHILD_ARTIFACT_PATH_MISMATCH,
      detail: `${expected.id} artifactPath mismatch`,
    });
  }
  if (expected.artifactPath !== null && !SHA256_HEX.test(String(actual.artifactDigest ?? ''))) {
    problems.push({
      code: RELEASE_OBLIGATION_PROBLEM.TAIL_CHILD_ARTIFACT_DIGEST_INVALID,
      detail: `${expected.id} missing sha256 artifactDigest`,
    });
  }
}

function validateTailChildren(tailCommand, childCommands) {
  const problems = [];
  const reported = Array.isArray(tailCommand?.children) ? tailCommand.children : [];
  const byId = new Map();
  for (let index = 0; index < reported.length; index += 1) {
    const child = reported[index];
    if (!isNonEmptyString(child?.id)) continue;
    if (byId.has(child.id)) {
      problems.push({
        code: RELEASE_OBLIGATION_PROBLEM.REQUIRED_COMMAND_DUPLICATE,
        detail: `duplicate release-tail child ${child.id}`,
      });
      continue;
    }
    byId.set(child.id, child);
  }
  for (let index = 0; index < childCommands.length; index += 1) {
    validateSingleTailChild(childCommands[index], byId.get(childCommands[index].id), problems);
  }
  return problems;
}

function indexReleaseCommands(commands, problems) {
  const byLabel = new Map();
  for (const entry of Array.isArray(commands) ? commands : []) {
    if (!isNonEmptyString(entry?.label)) continue;
    if (byLabel.has(entry.label)) {
      problems.push({code: RELEASE_OBLIGATION_PROBLEM.REQUIRED_COMMAND_DUPLICATE,
        detail: entry.label});
    } else {
      byLabel.set(entry.label, entry);
    }
  }
  return byLabel;
}

function validateRequiredCommand(label, entry, problems) {
  if (!entry) {
    problems.push({code: RELEASE_OBLIGATION_PROBLEM.REQUIRED_COMMAND_MISSING, detail: label});
    return;
  }
  if (entry.exitStatus !== 0) {
    problems.push({code: RELEASE_OBLIGATION_PROBLEM.REQUIRED_COMMAND_FAILED,
      detail: `${label} exited ${entry.exitStatus}`});
  }
  if (!commandArgvMatches(label, entry.argv)) {
    problems.push({code: RELEASE_OBLIGATION_PROBLEM.REQUIRED_COMMAND_ARGV_MISMATCH,
      detail: `${label} argv mismatch`});
  }
}

/**
 * Validate release-specific required commands, invocation inputs, statuses,
 * and release-hardening-tail child evidence.
 * @param {{commands: Array<Object>, mode: string, tailObligations: Object}} input
 * @return {Array<{code: string, detail: string}>}
 */
export function releaseCommandObligationProblems({commands, mode, tailObligations}) {
  if (!tailObligations?.ok) {
    return [{
      code: RELEASE_OBLIGATION_PROBLEM.TAIL_MANIFEST_UNREADABLE,
      detail: tailObligations?.reason || RELEASE_TAIL_MANIFEST_PATH,
    }];
  }
  const problems = [];
  const required = [...RELEASE_NON_CORPUS_COMMANDS];
  if (mode === RELEASE_MODE_FULL) required.push(RELEASE_COMMAND_LABEL.CORPUS);
  if (mode === RELEASE_MODE_INCREMENTAL) required.push(RELEASE_COMMAND_LABEL.INCREMENTAL);
  const byLabel = indexReleaseCommands(commands, problems);
  for (const label of required) validateRequiredCommand(label, byLabel.get(label), problems);
  const tailCommand = byLabel.get(RELEASE_COMMAND_LABEL.HARDENING_TAIL);
  if (tailCommand && tailCommand.exitStatus === 0) {
    problems.push(...validateTailChildren(tailCommand, tailObligations.childCommands));
  }
  return problems;
}

function qualifiedEntryProblems(entries, expectedCount, validator) {
  if (expectedCount <= 0) return [];
  if (!Array.isArray(entries) || entries.length !== expectedCount) {
    return [QUALIFICATION_PROBLEM.QUALIFICATION_COUNT_MISMATCH];
  }
  return entries.every(validator) ? [] : [QUALIFICATION_PROBLEM.QUALIFICATION_ENTRY_INCOMPLETE];
}

function unqualifiedEntryProblems(qualification, inheritedQualification, semanticsVersion) {
  const hasOwn = Array.isArray(qualification) && qualification.length > 0;
  const hasInherited = semanticsVersion >= RELEASE_EXECUTION_SEMANTICS_VERSION &&
    Array.isArray(inheritedQualification) && inheritedQualification.length > 0;
  return hasOwn || hasInherited ? [QUALIFICATION_PROBLEM.UNQUALIFIED_CARRIES_ENTRIES] : [];
}

/**
 * Validate structural agreement between qualification arrays, retry counts,
 * receipt outcome, and contract retry policy.
 * @param {Object} input
 * @return {string[]}
 */
export function qualificationStructureProblems({
  summary, qualification, inheritedQualification, outcome, contract, semanticsVersion = 1,
}) {
  if (!contract || !isPlainObject(summary) || !isNonNegativeInteger(summary.passedOnRetry)) {
    return [];
  }
  const problems = [];
  const inheritedCount = isNonNegativeInteger(summary.inheritedPassedOnRetry) ?
    summary.inheritedPassedOnRetry : 0;
  const totalQualified = summary.passedOnRetry + inheritedCount;
  if (contract.retryPolicy === RETRY_POLICY_REFUSE && totalQualified > 0) {
    problems.push(QUALIFICATION_PROBLEM.RETRY_REFUSED_BY_CONTRACT);
  }
  if (totalQualified > 0) {
    if (outcome !== VERDICT_PASSED_QUALIFIED) {
      problems.push(QUALIFICATION_PROBLEM.QUALIFIED_OUTCOME_MISMATCH);
    }
    problems.push(...qualifiedEntryProblems(
      qualification, summary.passedOnRetry, validQualificationEntry,
    ));
    problems.push(...qualifiedEntryProblems(
      inheritedQualification, inheritedCount, validInheritedQualificationEntry,
    ));
    return problems;
  }
  if (outcome !== VERDICT_PASSED) problems.push(QUALIFICATION_PROBLEM.UNQUALIFIED_OUTCOME_MISMATCH);
  problems.push(...unqualifiedEntryProblems(
    qualification, inheritedQualification, semanticsVersion,
  ));
  return problems;
}

function producerUrlOfReceipt(receipt) {
  const url = receipt?.producer?.url ?? receipt?.execution?.producer?.url ?? null;
  return isNonEmptyString(url) ? url : null;
}

function appendOwnInheritedEntries(item, seen, inherited) {
  const ownEntries = Array.isArray(item?.receipt?.execution?.qualification) ?
    item.receipt.execution.qualification : [];
  const sourceProducerUrl = producerUrlOfReceipt(item?.receipt);
  for (const entry of ownEntries) {
    const key = `${item.objectSha}:${entry.file}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const attempts = Array.isArray(entry.attempts) ?
      entry.attempts.map((attempt) => ({...attempt})) : [];
    inherited.push({
      sourceProofId: item.proofId,
      sourceObjectSha: item.objectSha,
      sourceSubjectSha: item.subjectSha ?? item.receipt?.subjectSha ?? null,
      sourceProducerUrl,
      file: entry.file,
      attempts,
      historicalDetailIncomplete: attempts.some(isHistoricalAttemptIncomplete),
    });
  }
}

function appendNestedInheritedEntries(item, seen, inherited) {
  const nestedEntries = Array.isArray(item?.receipt?.execution?.inheritedQualification) ?
    item.receipt.execution.inheritedQualification : [];
  for (const entry of nestedEntries) {
    const key = `${entry.sourceObjectSha}:${entry.file}`;
    if (seen.has(key)) continue;
    seen.add(key);
    inherited.push({
      ...entry,
      sourceProducerUrl: isNonEmptyString(entry.sourceProducerUrl) ?
        entry.sourceProducerUrl : null,
    });
  }
}

/**
 * Collect deduplicated inherited qualification entries from resolved cited
 * proof receipts (carrying each `(sourceObjectSha, file)` once and marking
 * incomplete historical attempt detail).
 * @param {Array<{proofId: string, objectSha: string, subjectSha: string, receipt: Object}>} cited
 * @return {Array<Object>}
 */
export function collectInheritedQualifications(cited) {
  const seen = new Set();
  const inherited = [];
  for (const item of cited ?? []) {
    appendOwnInheritedEntries(item, seen, inherited);
    appendNestedInheritedEntries(item, seen, inherited);
  }
  return inherited;
}

function inheritedSetMatches(expected, actual, recordedCount) {
  if (recordedCount !== expected.length) return false;
  const expectedKeys = new Set(expected.map((e) => `${e.sourceObjectSha}:${e.file}`));
  const actualKeys = new Set(actual.map((e) => `${e.sourceObjectSha}:${e.file}`));
  return expectedKeys.size === actualKeys.size &&
    [...expectedKeys].every((key) => actualKeys.has(key));
}

function tailCoverageProblem(summary, tailObligations, mode) {
  if (mode !== RELEASE_MODE_FULL) return [];
  const requiredCount = tailObligations?.ok ? tailObligations.requiredTestFiles.length : 0;
  if (requiredCount <= 0) return [];
  const covered = (summary?.planned ?? 0) >= requiredCount &&
    (summary?.executed ?? 0) >= requiredCount;
  return covered ? [] : [RELEASE_OBLIGATION_PROBLEM.TAIL_TESTS_NOT_COVERED];
}

/**
 * Validate v2 release receipt command obligations and inherited-qualification
 * agreement against independently derived obligations and cited receipts.
 * Historical v1 receipts (`semanticsVersion < 2`) remain readable without
 * rewriting immutable history; their effective verdict still surfaces inherited
 * findings via `summarizeEffectiveReceiptVerdict`.
 * @param {Object} input
 * @return {string[]}
 */
export function releaseReceiptV2Problems({
  receipt, isReleaseContract, mode, resolvedCitations, tailObligations,
  subjectSha = null, subjectTree = null,
}) {
  const exec = receipt?.execution;
  if (!(exec?.semanticsVersion >= RELEASE_EXECUTION_SEMANTICS_VERSION)) return [];
  const problems = [];
  const expectedInherited = collectInheritedQualifications(resolvedCitations);
  const actualInherited = Array.isArray(exec.inheritedQualification) ?
    exec.inheritedQualification : [];
  if (!inheritedSetMatches(
    expectedInherited, actualInherited, exec.summary?.inheritedPassedOnRetry ?? 0,
  )) {
    problems.push(RELEASE_OBLIGATION_PROBLEM.INHERITED_QUALIFICATION_MISMATCH);
  }
  if (expectedInherited.length > 0 && receipt.outcome !== VERDICT_PASSED_QUALIFIED) {
    problems.push(RELEASE_OBLIGATION_PROBLEM.INHERITED_OUTCOME_MISMATCH);
  }
  if (isReleaseContract) {
    const commandProblems = releaseCommandObligationProblems({
      commands: exec.summary?.commands, mode, tailObligations,
    });
    for (const entry of commandProblems) problems.push(`${entry.code} (${entry.detail})`);
    problems.push(...tailCoverageProblem(exec.summary, tailObligations, mode));
    problems.push(...verifyReleaseTailEvidenceOnReceipt({
      receipt,
      subjectSha: subjectSha ?? receipt?.subjectSha ?? null,
      subjectTree,
      tailObligations,
      tailCommandLabel: RELEASE_COMMAND_LABEL.HARDENING_TAIL,
    }));
  }
  return problems;
}

/**
 * Determine the release-proof execution mode from its reusedProofs citations.
 * @param {Array<Object>|undefined} reusedProofs
 * @param {Function} isIncremental
 * @return {string}
 */
export function releaseModeOfCitations(reusedProofs, isIncremental) {
  if (!Array.isArray(reusedProofs) || reusedProofs.length === 0) return RELEASE_MODE_FULL;
  return reusedProofs.some(isIncremental) ? RELEASE_MODE_INCREMENTAL : RELEASE_MODE_EXACT_CORPUS;
}

function entryHasIncompleteDetail(entry) {
  return entry?.historicalDetailIncomplete === true ||
    (Array.isArray(entry?.attempts) && entry.attempts.some(isHistoricalAttemptIncomplete));
}

/**
 * Derive own result, inherited findings, historical-detail completeness, and
 * effective verdict for any proof receipt (v1 historical or v2 strict).
 * A citation never converts a qualified corpus into clean first-attempt evidence.
 * @param {Object} receipt
 * @param {Array<{proofId: string, objectSha: string, subjectSha: string, receipt: Object}>} cited
 * @return {Object}
 */
export function summarizeEffectiveReceiptVerdict(receipt, cited = []) {
  const exec = receipt?.execution ?? {};
  const ownQualification = Array.isArray(exec.qualification) ? exec.qualification : [];
  const ownPassedOnRetry = Number(exec.summary?.passedOnRetry) || ownQualification.length;
  const resolvedInherited = collectInheritedQualifications(cited);
  const inheritedFindings = resolvedInherited.length > 0 ?
    resolvedInherited :
    (Array.isArray(exec.inheritedQualification) ? exec.inheritedQualification : []);
  const ownResult = ownPassedOnRetry > 0 ? VERDICT_PASSED_QUALIFIED :
    (receipt?.outcome ?? VERDICT_UNKNOWN);
  const effectiveVerdict = ownPassedOnRetry > 0 || inheritedFindings.length > 0 ?
    VERDICT_PASSED_QUALIFIED : ownResult;
  return {
    ownResult,
    ownPassedOnRetry,
    ownQualification,
    inheritedPassedOnRetry: inheritedFindings.length,
    inheritedFindings,
    effectiveVerdict,
    historicalDetailIncomplete: ownQualification.some(entryHasIncompleteDetail) ||
      inheritedFindings.some(entryHasIncompleteDetail),
  };
}

function inheritedEntryProvenance(entry, origin) {
  return origin !== ORIGIN_INHERITED ?
    {sourceProofId: null, sourceObjectSha: null, sourceSubjectSha: null, sourceProducerUrl: null} :
    {
      sourceProofId: entry.sourceProofId ?? null,
      sourceObjectSha: entry.sourceObjectSha ?? null,
      sourceSubjectSha: entry.sourceSubjectSha ?? null,
      sourceProducerUrl: entry.sourceProducerUrl ?? null,
    };
}

function summarizeFirstFailureEntry(entry, origin) {
  const attempts = Array.isArray(entry?.attempts) ? entry.attempts : [];
  const firstFailed = attempts.find((attempt) => attempt?.ok !== true) ?? null;
  const reasons = Array.isArray(firstFailed?.reasons) ? firstFailed.reasons.map(String) : [];
  const rawLine = firstFailed?.firstFailureLine;
  const rawClass = firstFailed?.failureClass;
  return {
    origin, file: entry.file, ...inheritedEntryProvenance(entry, origin),
    failureClass: isNonEmptyString(rawClass) ? rawClass : null,
    firstFailureLine: isNonEmptyString(rawLine) ? rawLine : (reasons[0] ?? null),
    reasons, signal: firstFailed?.signal ?? null, status: firstFailed?.status ?? null,
    historicalDetailIncomplete: entryHasIncompleteDetail(entry),
  };
}

export function summarizeVerdictFirstFailures(verdict) {
  const valid = isPlainObject(verdict);
  const own = valid && Array.isArray(verdict.ownQualification) ? verdict.ownQualification : [];
  const inherited = valid && Array.isArray(verdict.inheritedFindings) ?
    verdict.inheritedFindings : [];
  return [
    ...own.map((entry) => summarizeFirstFailureEntry(entry, ORIGIN_OWN)),
    ...inherited.map((entry) => summarizeFirstFailureEntry(entry, ORIGIN_INHERITED)),
  ];
}

function formatSingleFirstFailureLine(item, prefix) {
  const source = item.origin === ORIGIN_INHERITED ?
    `${ORIGIN_INHERITED} ${item.sourceProofId}@${item.sourceObjectSha}` +
      `${item.sourceProducerUrl ? ` (${item.sourceProducerUrl})` : ''}` :
    ORIGIN_OWN;
  const details = [];
  if (item.failureClass) details.push(item.failureClass);
  if (item.firstFailureLine) details.push(item.firstFailureLine);
  if (item.historicalDetailIncomplete) details.push(HISTORICAL_INCOMPLETE_TAG);
  const suffix = details.length > 0 ? `: ${details.join(FIRST_FAILURE_DETAIL_SEP)}` : '';
  return `${prefix}${FIRST_FAILURE_LABEL} [${source}] ${item.file}${suffix}`;
}

export function formatQualifiedVerdictLines(verdict, prefix = FIRST_FAILURE_INDENT) {
  const isQualified = isPlainObject(verdict) && (
    verdict.effectiveVerdict === VERDICT_PASSED_QUALIFIED ||
    (verdict.ownPassedOnRetry ?? 0) > 0 || (verdict.inheritedPassedOnRetry ?? 0) > 0
  );
  return isQualified ?
    summarizeVerdictFirstFailures(verdict)
      .map((item) => formatSingleFirstFailureLine(item, prefix)) :
    [];
}

export function parseAnnotatedTag(body) {
  const separator = body.indexOf(TAG_BODY_SEPARATOR);
  if (separator < 0) return {ok: false, because: TAG_HAS_NO_MESSAGE};
  const headerLines = body.slice(0, separator).split(NEWLINE);
  const headers = {};
  for (const line of headerLines) {
    const space = line.indexOf(SPACE);
    if (space <= 0) continue;
    const key = line.slice(0, space);
    if (!Object.hasOwn(headers, key)) headers[key] = line.slice(space + 1);
  }
  let receipt;
  try {
    receipt = JSON.parse(body.slice(separator + 2).trim());
  } catch (error) {
    return {ok: false, because: `receipt message is not JSON: ${error.message}`};
  }
  return {ok: true, headers, receipt};
}

function defaultCiProducer(env) {
  const workflow = env?.GITHUB_WORKFLOW || PRODUCER_FALLBACK_WORKFLOW;
  const runId = env?.GITHUB_RUN_ID || PRODUCER_FALLBACK_RUN;
  const attempt = env?.GITHUB_RUN_ATTEMPT || PRODUCER_FALLBACK_ATTEMPT;
  const defaults = {kind: PRODUCER_KIND_GITHUB_ACTIONS, id: `${workflow}:${runId}:${attempt}`};
  if (env?.GITHUB_SERVER_URL && env?.GITHUB_REPOSITORY && env?.GITHUB_RUN_ID) {
    defaults.url =
      `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  }
  return defaults;
}

export function defaultProducer(producer = {}, env = process.env) {
  const defaults = env?.GITHUB_ACTIONS === GITHUB_ACTIONS_TRUE ?
    defaultCiProducer(env) :
    {kind: PRODUCER_KIND_LOCAL_CLI, id: `pid-${process.pid}`};
  const attributable = {...defaults};
  if (producer && typeof producer === 'object') {
    for (const [key, value] of Object.entries(producer)) {
      if (value !== undefined && value !== null && String(value).trim() !== '') {
        attributable[key] = value;
      }
    }
  }
  return attributable;
}

export function buildTagBody({proofId, sha, receipt, now = Date.now()}) {
  const seconds = Math.floor(now / MS_PER_SECOND);
  return [
    `object ${sha}`,
    TAG_HEADER_TYPE_LINE,
    `tag ${RECEIPT_TAG_ROOT}/${proofId}/${sha}`,
    `tagger Lagrange Proof Authority <proof-authority@lagrange.invalid> ${seconds} +0000`,
    '',
    JSON.stringify(receipt),
    '',
  ].join(NEWLINE);
}

export {
  RELEASE_COMMAND_LABEL,
  RELEASE_EXECUTION_SEMANTICS_VERSION,
  RELEASE_MODE_EXACT_CORPUS,
  RELEASE_MODE_FULL,
  RELEASE_MODE_INCREMENTAL,
  RELEASE_NON_CORPUS_COMMANDS,
  RELEASE_OBLIGATION_PROBLEM,
  RELEASE_TAIL_MANIFEST_PATH,
};
