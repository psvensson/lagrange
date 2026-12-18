// Recording-time and immutable receipt verification owner for release-hardening-tail
// child evidence (focused contracts, golden capability guard scenarios, and
// owner-debt report inputs). Node built-ins only (bare-CI safe).
//
// At recording time, recomputes manifest-defined artifact digests from disk,
// checks candidate-bound checkout freshness (head, tree, clean), and reconciles
// each child's output and subject-checkout test runs against its producer.
// Mints a self-contained `releaseTailEvidence` digest onto v2 receipts so
// verification succeeds immutably after temporary `test-output/` files disappear.

import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const UTF8 = 'utf8';
const SHA256 = 'sha256';
const HEX = 'hex';
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const EVIDENCE_SCHEMA_VERSION = 1;
const CAPTURED_ARTIFACT_SCHEMA_VERSION = 1;
const NODE_EXECUTABLE = 'node';
const NODE_BINARY_NAMES = Object.freeze(['node', 'node.exe']);
const PARENT_SEGMENT = '..';
const GUARD_PRODUCER = 'guard-test-scenario-runner';
const GUARD_REPORT_PREFIX = 'report: ';
const PASS_MARKER = ': PASS';
const UNKNOWN_LABEL = 'unknown';
const ABSENT_LABEL = 'absent';
const TAIL_EVIDENCE_UNAVAILABLE = 'release tail evidence unavailable';
const NEWLINE_PATTERN = /\r?\n/gu;

const TAIL_PRODUCER_KIND = Object.freeze({
  FOCUSED_TESTS: 'focused-tests',
  GOLDEN_GUARDS: 'golden-guards',
  OWNER_DEBT: 'owner-debt',
  GENERIC: 'generic',
});

const RELEASE_TAIL_PROBLEM = Object.freeze({
  ARTIFACT_MISSING: 'release-tail-artifact-missing',
  ARTIFACT_DIGEST_MISMATCH: 'release-tail-artifact-digest-mismatch',
  ARTIFACT_MALFORMED: 'release-tail-artifact-malformed',
  ARTIFACT_SWAPPED: 'release-tail-artifact-swapped',
  ARTIFACT_STALE: 'release-tail-artifact-stale',
  ARTIFACT_FAILED: 'release-tail-artifact-failed',
  FOCUSED_TEST_MISSING: 'release-tail-focused-test-missing',
  GOLDEN_GUARD_REPORT_INVALID: 'release-tail-golden-guard-report-invalid',
  GOLDEN_GUARD_TEST_MISSING: 'release-tail-golden-guard-test-missing',
  OWNER_DEBT_OUTPUT_INVALID: 'release-tail-owner-debt-output-invalid',
  EVIDENCE_MISSING: 'release-tail-evidence-missing',
  EVIDENCE_INVALID: 'release-tail-evidence-invalid',
});

function sha256(bytesOrText) {
  return createHash(SHA256).update(bytesOrText).digest(HEX);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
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

function resolveContainedFile(cwd, relativePath) {
  if (!isNonEmptyString(cwd) || !isNonEmptyString(relativePath)) return null;
  const root = path.resolve(cwd);
  const full = path.isAbsolute(relativePath) ?
    path.resolve(relativePath) :
    path.resolve(root, relativePath);
  const rel = path.relative(root, full);
  if (rel === '' || rel === PARENT_SEGMENT || rel.startsWith(`${PARENT_SEGMENT}${path.sep}`) ||
      path.isAbsolute(rel)) {
    return null;
  }
  return full;
}

function readContainedBytes(cwd, relativePath) {
  const full = resolveContainedFile(cwd, relativePath);
  if (!full) return null;
  try {
    if (!fs.statSync(full).isFile()) return null;
    return fs.readFileSync(full);
  } catch {
    return null;
  }
}

function problem(code, detail) {
  return {code, detail};
}

function collectSubjectPassingFiles(runs, sha, tree) {
  const passing = new Set();
  for (const run of Array.isArray(runs) ? runs : []) {
    if (run?.complete !== true || run.exitStatus !== 0) continue;
    const checkout = run.checkout;
    if (checkout?.head !== sha || checkout?.clean !== true) continue;
    if (tree && checkout?.tree !== undefined && checkout.tree !== tree) continue;
    for (const result of Array.isArray(run.results) ? run.results : []) {
      if (result?.ok === true && Number(result.assertions) > 0 && isNonEmptyString(result.file)) {
        passing.add(result.file);
      }
    }
  }
  return passing;
}

function verifyCapturedArtifactEnvelope(expected, reported, artifact, {sha, tree}) {
  const problems = [];
  if (!isPlainObject(artifact) || artifact.schemaVersion !== CAPTURED_ARTIFACT_SCHEMA_VERSION) {
    return [problem(RELEASE_TAIL_PROBLEM.ARTIFACT_MALFORMED,
      `${expected.id} invalid captured artifact schema`)];
  }
  const argvMatches = executableMatches(artifact.executable, expected.executable) &&
    arraysEqual(artifact.argv, expected.argv);
  if (artifact.commandId !== expected.id || !argvMatches) {
    problems.push(problem(RELEASE_TAIL_PROBLEM.ARTIFACT_SWAPPED,
      `${expected.id} captured artifact belongs to ${artifact.commandId ?? UNKNOWN_LABEL}`));
  }
  if (artifact.exitCode !== 0 || artifact.signal !== null || artifact.error !== null) {
    problems.push(problem(RELEASE_TAIL_PROBLEM.ARTIFACT_FAILED,
      `${expected.id} captured exitCode=${artifact.exitCode} signal=${artifact.signal}`));
  }
  const checkout = artifact.checkout;
  const fresh = isPlainObject(checkout) && checkout.head === sha && checkout.clean === true &&
    (!tree || checkout.tree === tree);
  if (!fresh) {
    problems.push(problem(RELEASE_TAIL_PROBLEM.ARTIFACT_STALE,
      `${expected.id} artifact checkout ${checkout?.head ?? ABSENT_LABEL} != ${sha}`));
  }
  if (reported.exitStatus !== 0) {
    problems.push(problem(RELEASE_TAIL_PROBLEM.ARTIFACT_FAILED,
      `${expected.id} reported exitStatus=${reported.exitStatus}`));
  }
  return problems;
}

function stdoutNamesPassingTestFile(stdout, file) {
  const lines = String(stdout ?? '').split(NEWLINE_PATTERN);
  const okPrefix = `ok ${file} `;
  const exactOk = `ok ${file}`;
  return lines.some((line) => {
    const trimmed = line.trim();
    return trimmed === exactOk || trimmed.startsWith(okPrefix);
  });
}

function verifyFocusedTestsChild(expected, artifact, passingFiles) {
  const problems = [];
  const stdout = String(artifact.stdout ?? '');
  const covered = [];
  for (const file of expected.requiredTestFiles) {
    if (!passingFiles.has(file)) {
      problems.push(problem(RELEASE_TAIL_PROBLEM.FOCUSED_TEST_MISSING,
        `${expected.id} missing passing subject execution for ${file}`));
      continue;
    }
    if (!stdoutNamesPassingTestFile(stdout, file)) {
      problems.push(problem(RELEASE_TAIL_PROBLEM.FOCUSED_TEST_MISSING,
        `${expected.id} artifact stdout omits passing line for ${file}`));
      continue;
    }
    covered.push(file);
  }
  return {problems, coveredTestFiles: covered, outputPath: null, outputDigest: null};
}

function extractGuardReportPath(stdout) {
  const lines = String(stdout ?? '').split(NEWLINE_PATTERN);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const trimmed = lines[index].trim();
    if (trimmed.startsWith(GUARD_REPORT_PREFIX)) {
      const value = trimmed.slice(GUARD_REPORT_PREFIX.length).trim();
      if (value.length > 0) return value;
    }
  }
  return null;
}

function collectGuardScenarioResults(parsed) {
  const passedByFile = new Map();
  const scenarios = Array.isArray(parsed?.standardSummary?.scenarios) ?
    parsed.standardSummary.scenarios : [];
  if (scenarios.length === 0 || !scenarios.every((s) => s?.passed === true)) {
    return null;
  }
  for (const scenario of scenarios) {
    for (const entry of Array.isArray(scenario?.detail?.guardTests) ?
      scenario.detail.guardTests : []) {
      if (isNonEmptyString(entry?.file) && entry.passed === true && Number(entry.assertions) > 0) {
        passedByFile.set(entry.file, entry);
      }
    }
  }
  return passedByFile;
}

function verifyGoldenGuardsChild(expected, artifact, passingFiles, cwd) {
  const problems = [];
  const stdout = String(artifact.stdout ?? '');
  if (!stdout.includes(PASS_MARKER)) {
    problems.push(problem(RELEASE_TAIL_PROBLEM.GOLDEN_GUARD_REPORT_INVALID,
      `${expected.id} stdout lacks PASS verdict`));
  }
  const reportPath = extractGuardReportPath(stdout);
  if (!reportPath) {
    return {
      problems: [...problems, problem(RELEASE_TAIL_PROBLEM.GOLDEN_GUARD_REPORT_INVALID,
        `${expected.id} stdout omits guard report path`)],
      coveredTestFiles: [], outputPath: null, outputDigest: null,
    };
  }
  const bytes = readContainedBytes(cwd, reportPath);
  if (!bytes) {
    return {
      problems: [...problems, problem(RELEASE_TAIL_PROBLEM.GOLDEN_GUARD_REPORT_INVALID,
        `${expected.id} missing guard report ${reportPath}`)],
      coveredTestFiles: [], outputPath: reportPath, outputDigest: null,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString(UTF8));
  } catch {
    return {
      problems: [...problems, problem(RELEASE_TAIL_PROBLEM.GOLDEN_GUARD_REPORT_INVALID,
        `${expected.id} malformed guard report JSON ${reportPath}`)],
      coveredTestFiles: [], outputPath: reportPath, outputDigest: null,
    };
  }
  const guardMap = parsed?.producer === GUARD_PRODUCER && parsed?.summary?.failed === 0 ?
    collectGuardScenarioResults(parsed) : null;
  if (!guardMap) {
    return {
      problems: [...problems, problem(RELEASE_TAIL_PROBLEM.GOLDEN_GUARD_REPORT_INVALID,
        `${expected.id} guard report failed or has invalid producer`)],
      coveredTestFiles: [], outputPath: reportPath, outputDigest: null,
    };
  }
  const covered = [];
  for (const file of expected.requiredTestFiles) {
    if (!passingFiles.has(file)) {
      problems.push(problem(RELEASE_TAIL_PROBLEM.GOLDEN_GUARD_TEST_MISSING,
        `${expected.id} missing passing subject execution for ${file}`));
      continue;
    }
    if (!guardMap.has(file)) {
      problems.push(problem(RELEASE_TAIL_PROBLEM.GOLDEN_GUARD_TEST_MISSING,
        `${expected.id} guard report omits passing scenario ${file}`));
      continue;
    }
    covered.push(file);
  }
  return {
    problems,
    coveredTestFiles: covered,
    outputPath: reportPath,
    outputDigest: sha256(bytes),
  };
}

function verifyOwnerDebtChild(expected, artifact, cwd) {
  const stdout = String(artifact.stdout ?? '').trim();
  const outputPath = expected.ownerDebtOutputPath;
  if (!outputPath) {
    try {
      const parsed = JSON.parse(stdout);
      if (!isPlainObject(parsed) || parsed.ok === false) {
        return {
          problems: [problem(RELEASE_TAIL_PROBLEM.OWNER_DEBT_OUTPUT_INVALID,
            `${expected.id} stdout receipt is not a passing JSON object`)],
          coveredTestFiles: [], outputPath: null, outputDigest: null,
        };
      }
      return {problems: [], coveredTestFiles: [], outputPath: null, outputDigest: sha256(stdout)};
    } catch {
      return {
        problems: [problem(RELEASE_TAIL_PROBLEM.OWNER_DEBT_OUTPUT_INVALID,
          `${expected.id} stdout receipt is not valid JSON`)],
        coveredTestFiles: [], outputPath: null, outputDigest: null,
      };
    }
  }
  const bytes = readContainedBytes(cwd, outputPath);
  if (!bytes) {
    return {
      problems: [problem(RELEASE_TAIL_PROBLEM.OWNER_DEBT_OUTPUT_INVALID,
        `${expected.id} missing owner-debt output ${outputPath}`)],
      coveredTestFiles: [], outputPath, outputDigest: null,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString(UTF8));
  } catch {
    return {
      problems: [problem(RELEASE_TAIL_PROBLEM.OWNER_DEBT_OUTPUT_INVALID,
        `${expected.id} malformed owner-debt output ${outputPath}`)],
      coveredTestFiles: [], outputPath, outputDigest: null,
    };
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.summary)) {
    return {
      problems: [problem(RELEASE_TAIL_PROBLEM.OWNER_DEBT_OUTPUT_INVALID,
        `${expected.id} owner-debt output missing summary object`)],
      coveredTestFiles: [], outputPath, outputDigest: null,
    };
  }
  const expectedSummaryText = JSON.stringify(parsed.summary);
  if (!stdout.includes(outputPath) || !stdout.includes(expectedSummaryText)) {
    return {
      problems: [problem(RELEASE_TAIL_PROBLEM.OWNER_DEBT_OUTPUT_INVALID,
        `${expected.id} artifact stdout does not reconcile with ${outputPath}`)],
      coveredTestFiles: [], outputPath, outputDigest: null,
    };
  }
  return {problems: [], coveredTestFiles: [], outputPath, outputDigest: sha256(bytes)};
}

function verifySingleChildAtRecordTime(expected, reported, {sha, tree, cwd, passingFiles}) {
  if (!reported) return {problems: [], childEvidence: null};
  if (!expected.artifactPath) {
    return {
      problems: [problem(RELEASE_TAIL_PROBLEM.ARTIFACT_MISSING,
        `${expected.id} manifest omits requiredArtifact.path`)],
      childEvidence: null,
    };
  }
  const bytes = readContainedBytes(cwd, expected.artifactPath);
  if (!bytes) {
    return {
      problems: [problem(RELEASE_TAIL_PROBLEM.ARTIFACT_MISSING,
        `${expected.id} missing artifact ${expected.artifactPath}`)],
      childEvidence: null,
    };
  }
  const diskDigest = sha256(bytes);
  if (reported.artifactDigest !== diskDigest) {
    return {
      problems: [problem(RELEASE_TAIL_PROBLEM.ARTIFACT_DIGEST_MISMATCH,
        `${expected.id} digest ${reported.artifactDigest} != disk ${diskDigest}`)],
      childEvidence: null,
    };
  }
  let artifact;
  try {
    artifact = JSON.parse(bytes.toString(UTF8));
  } catch {
    return {
      problems: [problem(RELEASE_TAIL_PROBLEM.ARTIFACT_MALFORMED,
        `${expected.id} artifact is not valid JSON`)],
      childEvidence: null,
    };
  }
  const problems = verifyCapturedArtifactEnvelope(expected, reported, artifact, {sha, tree});
  let producerCheck = {problems: [], coveredTestFiles: [], outputPath: null, outputDigest: null};
  if (expected.producerKind === TAIL_PRODUCER_KIND.FOCUSED_TESTS) {
    producerCheck = verifyFocusedTestsChild(expected, artifact, passingFiles);
  } else if (expected.producerKind === TAIL_PRODUCER_KIND.GOLDEN_GUARDS) {
    producerCheck = verifyGoldenGuardsChild(expected, artifact, passingFiles, cwd);
  } else if (expected.producerKind === TAIL_PRODUCER_KIND.OWNER_DEBT) {
    producerCheck = verifyOwnerDebtChild(expected, artifact, cwd);
  }
  problems.push(...producerCheck.problems);
  return {
    problems,
    childEvidence: {
      id: expected.id,
      producerKind: expected.producerKind,
      artifactPath: expected.artifactPath,
      artifactDigest: diskDigest,
      checkoutHead: sha,
      checkoutTree: tree,
      coveredTestFiles: [...producerCheck.coveredTestFiles].sort(),
      ...(producerCheck.outputPath !== null ? {outputPath: producerCheck.outputPath} : {}),
      ...(producerCheck.outputDigest !== null ? {outputDigest: producerCheck.outputDigest} : {}),
    },
  };
}

function buildCanonicalTailEvidencePayload({tailObligations, sha, tree, children}) {
  return {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    tailManifestDigest: tailObligations.manifestDigest,
    subjectSha: sha,
    subjectTree: tree,
    children,
    coveredFocusedTests: [...tailObligations.focusedTestFiles].sort(),
    coveredGoldenGuards: [...tailObligations.goldenGuardTestFiles].sort(),
  };
}

/**
 * Verify all release-hardening-tail child artifacts and producer outputs at
 * recording time (all release modes: full, incremental, and reuse-exact-corpus).
 * Returns typed problems and, when clean, an immutable `releaseTailEvidence`
 * record verifiable after temporary `test-output/` files are deleted.
 * @param {{report: Object, sha: string, tree: string|null, cwd: string,
 *   tailObligations: Object, tailCommandLabel: string}} input
 * @return {{problems: Array<{code: string, detail: string}>, evidence: Object|null}}
 */
export function verifyReleaseTailEvidenceAtRecordTime({
  report, sha, tree, cwd, tailObligations, tailCommandLabel,
}) {
  if (!tailObligations?.ok) return {problems: [], evidence: null};
  const tailCommand = (Array.isArray(report?.commands) ? report.commands : [])
    .find((cmd) => cmd?.label === tailCommandLabel);
  if (!tailCommand || tailCommand.exitStatus !== 0) return {problems: [], evidence: null};
  const reportedById = new Map();
  for (const child of Array.isArray(tailCommand.children) ? tailCommand.children : []) {
    if (isNonEmptyString(child?.id) && !reportedById.has(child.id)) {
      reportedById.set(child.id, child);
    }
  }
  const passingFiles = collectSubjectPassingFiles(report.runs, sha, tree);
  const problems = [];
  const children = [];
  for (const expected of tailObligations.childCommands) {
    const checked = verifySingleChildAtRecordTime(
      expected, reportedById.get(expected.id), {sha, tree, cwd, passingFiles},
    );
    problems.push(...checked.problems);
    if (checked.childEvidence) children.push(checked.childEvidence);
  }
  if (problems.length > 0) return {problems, evidence: null};
  if (children.length !== tailObligations.childCommands.length) {
    return {
      problems: [problem(RELEASE_TAIL_PROBLEM.EVIDENCE_INVALID,
        `incomplete release tail child evidence (${children.length}/${tailObligations.childCommands.length})`)],
      evidence: null,
    };
  }
  const payload = buildCanonicalTailEvidencePayload({tailObligations, sha, tree, children});
  return {problems: [], evidence: {...payload, evidenceDigest: sha256(JSON.stringify(payload))}};
}

/**
 * Evaluate release command obligations together with recording-time tail child
 * evidence, failing closed whenever verified `releaseTailEvidence` is absent.
 * @param {Object} input
 * @return {{problems: Array<{code: string, detail: string}>, evidence: Object|null}}
 */
export function evaluateReleaseRecordTail({
  report, sha, tree, cwd, tailObligations, mode, tailCommandLabel, checkCommands,
}) {
  const releaseProblems = checkCommands({commands: report.commands, mode, tailObligations});
  const tailEvidence = verifyReleaseTailEvidenceAtRecordTime({
    report, sha, tree, cwd, tailObligations, tailCommandLabel,
  });
  const problems = [...releaseProblems, ...tailEvidence.problems];
  if (problems.length === 0 && !tailEvidence.evidence) {
    problems.push({code: RELEASE_TAIL_PROBLEM.EVIDENCE_MISSING, detail: TAIL_EVIDENCE_UNAVAILABLE});
  }
  return {problems, evidence: tailEvidence.evidence};
}

function verifySingleReceiptChildEvidence(expected, recordedChild, reportedChild, {
  subjectSha, subjectTree, problems,
}) {
  if (!isPlainObject(recordedChild)) {
    problems.push(`${RELEASE_TAIL_PROBLEM.EVIDENCE_INVALID} (missing child ${expected.id})`);
    return;
  }
  if (recordedChild.artifactPath !== expected.artifactPath ||
      !SHA256_HEX.test(String(recordedChild.artifactDigest ?? '')) ||
      (reportedChild && recordedChild.artifactDigest !== reportedChild.artifactDigest)) {
    problems.push(`${RELEASE_TAIL_PROBLEM.EVIDENCE_INVALID} (artifact digest ${expected.id})`);
  }
  if (recordedChild.checkoutHead !== subjectSha ||
      (subjectTree && recordedChild.checkoutTree !== subjectTree)) {
    problems.push(`${RELEASE_TAIL_PROBLEM.ARTIFACT_STALE} (receipt checkout ${expected.id})`);
  }
  const covered = new Set(Array.isArray(recordedChild.coveredTestFiles) ?
    recordedChild.coveredTestFiles : []);
  for (const file of expected.requiredTestFiles) {
    if (!covered.has(file)) {
      problems.push(`${RELEASE_TAIL_PROBLEM.EVIDENCE_INVALID} (${expected.id} omits ${file})`);
    }
  }
  const requiresOutputDigest = expected.producerKind === TAIL_PRODUCER_KIND.GOLDEN_GUARDS ||
    expected.producerKind === TAIL_PRODUCER_KIND.OWNER_DEBT;
  if (requiresOutputDigest && !SHA256_HEX.test(String(recordedChild.outputDigest ?? ''))) {
    problems.push(`${RELEASE_TAIL_PROBLEM.EVIDENCE_INVALID} (${expected.id} missing outputDigest)`);
  }
}

/**
 * Verify immutable `releaseTailEvidence` stored on a v2 release receipt without
 * reading temporary `test-output/` files from disk. Enforced identically across
 * full-corpus, incremental-corpus, and reuse-exact-corpus modes.
 * @param {{receipt: Object, subjectSha: string, subjectTree: string|null,
 *   tailObligations: Object, tailCommandLabel: string}} input
 * @return {string[]}
 */
export function verifyReleaseTailEvidenceOnReceipt({
  receipt, subjectSha, subjectTree, tailObligations, tailCommandLabel,
}) {
  if (!tailObligations?.ok) return [];
  const evidence = receipt?.execution?.releaseTailEvidence;
  if (!isPlainObject(evidence)) return [RELEASE_TAIL_PROBLEM.EVIDENCE_MISSING];
  const problems = [];
  if (evidence.schemaVersion !== EVIDENCE_SCHEMA_VERSION) {
    problems.push(`${RELEASE_TAIL_PROBLEM.EVIDENCE_INVALID} (schemaVersion)`);
  }
  if (evidence.tailManifestDigest !== tailObligations.manifestDigest) {
    problems.push(`${RELEASE_TAIL_PROBLEM.EVIDENCE_INVALID} (tailManifestDigest)`);
  }
  if (evidence.subjectSha !== subjectSha ||
      (subjectTree && evidence.subjectTree !== subjectTree)) {
    problems.push(`${RELEASE_TAIL_PROBLEM.ARTIFACT_STALE} (receipt subject mismatch)`);
  }
  const {evidenceDigest, ...unsigned} = evidence;
  if (!SHA256_HEX.test(String(evidenceDigest ?? '')) ||
      sha256(JSON.stringify(unsigned)) !== evidenceDigest) {
    problems.push(`${RELEASE_TAIL_PROBLEM.EVIDENCE_INVALID} (evidenceDigest mismatch)`);
  }
  const tailCmd = (Array.isArray(receipt?.execution?.summary?.commands) ?
    receipt.execution.summary.commands : []).find((cmd) => cmd?.label === tailCommandLabel);
  const reportedById = new Map(
    (Array.isArray(tailCmd?.children) ? tailCmd.children : []).map((child) => [child?.id, child]),
  );
  const evidenceById = new Map(
    (Array.isArray(evidence.children) ? evidence.children : []).map((child) => [child?.id, child]),
  );
  for (const expected of tailObligations.childCommands) {
    verifySingleReceiptChildEvidence(
      expected, evidenceById.get(expected.id), reportedById.get(expected.id),
      {subjectSha, subjectTree, problems},
    );
  }
  const focusedSet = new Set(Array.isArray(evidence.coveredFocusedTests) ?
    evidence.coveredFocusedTests : []);
  for (const file of tailObligations.focusedTestFiles) {
    if (!focusedSet.has(file)) {
      problems.push(`${RELEASE_TAIL_PROBLEM.FOCUSED_TEST_MISSING} (${file})`);
    }
  }
  const goldenSet = new Set(Array.isArray(evidence.coveredGoldenGuards) ?
    evidence.coveredGoldenGuards : []);
  for (const file of tailObligations.goldenGuardTestFiles) {
    if (!goldenSet.has(file)) {
      problems.push(`${RELEASE_TAIL_PROBLEM.GOLDEN_GUARD_TEST_MISSING} (${file})`);
    }
  }
  return problems;
}

export {RELEASE_TAIL_PROBLEM, TAIL_PRODUCER_KIND};
