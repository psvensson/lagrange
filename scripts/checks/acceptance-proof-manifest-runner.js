import {spawnSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  ACCEPTANCE_MANIFEST_SCHEMA_VERSION,
  ACCEPTANCE_PROOF,
  DEFAULT_ACCEPTANCE_MANIFEST,
} from './acceptance-proof-manifest-constants.js';
import {RANGE_SOURCE} from './change-selection-constants.js';
import {
  EXECUTION_REPORT_PATH, EXECUTION_SECTIONS_ENV, candidateProblems, describeCheckout,
  executionEnvelopeProblems, extractContinuationTestEvidence, isHexDigest, isNonEmptyString,
  isUnfilteredRun, openExecutionSections, readExecutionReport, readExecutionRuns,
} from '../test-execution-report.js';

export {
  ACCEPTANCE_MANIFEST_SCHEMA_VERSION, DEFAULT_ACCEPTANCE_MANIFEST,
  executionEnvelopeProblems, extractContinuationTestEvidence,
};

const NONCE_LENGTH = 8;
const AUTHORIZED_CONTINUATION_PRODUCERS = Object.freeze([
  ACCEPTANCE_PROOF.PRODUCER_PUBLISH,
  ACCEPTANCE_PROOF.PRODUCER,
]);
const arrayEvery = Function.call.bind(Array.prototype.every);
const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayFind = Function.call.bind(Array.prototype.find);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayIndexOf = Function.call.bind(Array.prototype.indexOf);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySlice = Function.call.bind(Array.prototype.slice);
const arraySome = Function.call.bind(Array.prototype.some);
const stringEndsWith = Function.call.bind(String.prototype.endsWith);
const stringReplace = Function.call.bind(String.prototype.replace);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);

const CAPTURED_OUTPUT = 'captured-output';
const EXTERNAL_ARTIFACT = 'external';
const ARTIFACT_MODES = Object.freeze([CAPTURED_OUTPUT, EXTERNAL_ARTIFACT]);
const FORBIDDEN_SHELL_EXECUTABLES = Object.freeze([
  'bash',
  'cmd',
  'cmd.exe',
  'dash',
  'fish',
  'ksh',
  'powershell',
  'pwsh',
  'sh',
  'zsh',
]);
const MAX_TIMEOUT_MS = 60 * 60 * 1000;
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const NO_COMMAND_FAILURE_REASONS = Object.freeze([]);
const ARTIFACT_NOT_PRODUCED_PREFIX =
  'required artifact is stale or was not produced or updated: ';

function sha256(value) {
  return createHash(ACCEPTANCE_PROOF.HASH_ALGORITHM)
    .update(value)
    .digest(ACCEPTANCE_PROOF.HASH_ENCODING);
}

function rootRelativePath(root, value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  const absolute = path.isAbsolute(value) ? path.normalize(value) : path.resolve(root, value);
  const relative = path.relative(root, absolute).replaceAll(path.sep, '/');
  if (!relative || relative.startsWith(ACCEPTANCE_PROOF.PARENT_SEGMENT) ||
    path.isAbsolute(relative)) return null;
  return {absolute, relative};
}

function validEnvironmentContract(environment) {
  if (!environment || typeof environment !== 'object' ||
    Array.isArray(environment)) {
    return false;
  }
  if (typeof environment.inherit !== 'boolean') return false;
  if (!environment.set || typeof environment.set !== 'object' ||
    Array.isArray(environment.set)) {
    return false;
  }
  return Object.entries(environment.set).every(([key, value]) =>
    /^[A-Z_][A-Z0-9_]*$/u.test(key) && typeof value === 'string');
}

function validateCommand(command, index, seenIds, seenArtifacts) {
  const label = `commands[${index}]`;
  const problems = [];
  if (!command || typeof command !== 'object' || Array.isArray(command)) {
    return [`${label} must be an object`];
  }
  if (typeof command.id !== 'string' || command.id.length === 0) {
    problems.push(`${label}.id must be a non-empty string`);
  } else if (seenIds.has(command.id)) {
    problems.push(`${label}.id is duplicated: ${command.id}`);
  } else {
    seenIds.add(command.id);
  }
  if (command.skip === true || command.enabled === false ||
    command.status === ACCEPTANCE_PROOF.SKIPPED_STATUS) {
    problems.push(`${label} must not be skipped or disabled`);
  }
  if (Object.hasOwn(command, ACCEPTANCE_PROOF.COMMAND_FIELD) ||
    Object.hasOwn(command, ACCEPTANCE_PROOF.SHELL_FIELD)) {
    problems.push(`${label} must use executable + argv, not a shell string`);
  }
  if (typeof command.executable !== 'string' || command.executable.length === 0) {
    problems.push(`${label}.executable must be a non-empty string`);
  } else if (FORBIDDEN_SHELL_EXECUTABLES.includes(
    path.basename(command.executable).toLowerCase(),
  )) {
    problems.push(`${label}.executable must not be a shell interpreter`);
  }
  if (!Array.isArray(command.argv) ||
    !command.argv.every((value) => typeof value === 'string')) {
    problems.push(`${label}.argv must be an array of strings`);
  }
  if (!Number.isInteger(command.timeoutMs) || command.timeoutMs <= 0 ||
    command.timeoutMs > MAX_TIMEOUT_MS) {
    problems.push(`${label}.timeoutMs must be an integer from 1 to ${MAX_TIMEOUT_MS}`);
  }
  if (!Array.isArray(command.acceptableExitCodes) ||
    command.acceptableExitCodes.length === 0 ||
    !command.acceptableExitCodes.every((value) =>
      Number.isInteger(value) && value >= 0 &&
        value <= ACCEPTANCE_PROOF.MAX_EXIT_CODE)) {
    problems.push(`${label}.acceptableExitCodes must contain exit codes from 0 to 255`);
  }
  const artifact = command.requiredArtifact;
  if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact)) {
    problems.push(`${label}.requiredArtifact must be an object`);
  } else {
    if (!ARTIFACT_MODES.includes(artifact.mode)) {
      problems.push(`${label}.requiredArtifact.mode is invalid`);
    }
    if (typeof artifact.path !== 'string' || artifact.path.length === 0 ||
      path.isAbsolute(artifact.path) ||
      artifact.path.split(/[\\/]/u).includes(ACCEPTANCE_PROOF.PARENT_SEGMENT)) {
      problems.push(`${label}.requiredArtifact.path must stay inside the workspace`);
    } else if (seenArtifacts.has(artifact.path)) {
      problems.push(`${label}.requiredArtifact.path is duplicated: ${artifact.path}`);
    } else {
      seenArtifacts.add(artifact.path);
    }
  }
  return problems;
}

export function validateAcceptanceManifest(manifest) {
  const problems = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return [ACCEPTANCE_PROOF.MANIFEST_OBJECT_REQUIRED];
  }
  if (manifest.schemaVersion !== ACCEPTANCE_MANIFEST_SCHEMA_VERSION) {
    problems.push(
      `schemaVersion must be ${ACCEPTANCE_MANIFEST_SCHEMA_VERSION}`,
    );
  }
  if (typeof manifest.id !== 'string' || manifest.id.length === 0) {
    problems.push(ACCEPTANCE_PROOF.MANIFEST_ID_REQUIRED);
  }
  if (!validEnvironmentContract(manifest.environment)) {
    problems.push(ACCEPTANCE_PROOF.ENVIRONMENT_CONTRACT_REQUIRED);
  }
  if (!Array.isArray(manifest.commands) || manifest.commands.length === 0) {
    problems.push(ACCEPTANCE_PROOF.COMMANDS_REQUIRED);
    return problems;
  }
  const seenIds = new Set();
  const seenArtifacts = new Set();
  manifest.commands.forEach((command, index) => {
    problems.push(...validateCommand(command, index, seenIds, seenArtifacts));
  });
  return problems;
}

export function acceptanceArtifactIdentity(root, artifactPath) {
  const resolved = rootRelativePath(root, artifactPath);
  if (!resolved || !fs.existsSync(resolved.absolute) ||
    !fs.statSync(resolved.absolute).isFile()) {
    return {
      path: artifactPath || null,
      exists: false,
      size: null,
      mtimeMs: null,
      sha256: null,
    };
  }
  const content = fs.readFileSync(resolved.absolute);
  const stat = fs.statSync(resolved.absolute);
  return {
    path: resolved.relative,
    exists: true,
    size: content.length,
    mtimeMs: stat.mtimeMs,
    sha256: sha256(content),
  };
}

function commandEnvironment(manifestEnvironment, sourceEnv = process.env) {
  const base = manifestEnvironment.inherit ? {...sourceEnv} : {};
  return {...base, ...manifestEnvironment.set};
}

function defaultExecute(command, options) {
  return spawnSync(command.executable, command.argv, {
    cwd: options.root,
    env: options.env,
    encoding: ACCEPTANCE_PROOF.TEXT_ENCODING,
    timeout: command.timeoutMs,
    maxBuffer: MAX_BUFFER_BYTES,
  });
}

function captureCommandOutput(root, command, execution, startedAt) {
  const resolved = rootRelativePath(root, command.requiredArtifact.path);
  if (!resolved) return;
  fs.mkdirSync(path.dirname(resolved.absolute), {recursive: true});
  fs.writeFileSync(resolved.absolute, JSON.stringify({
    schemaVersion: 1,
    commandId: command.id,
    startedAt,
    finishedAt: new Date().toISOString(),
    executable: command.executable,
    argv: command.argv,
    exitCode: Number.isInteger(execution.status) ? execution.status : null,
    signal: execution.signal || null,
    error: execution.error ? {
      code: execution.error.code || null,
      message: execution.error.message || String(execution.error),
    } : null,
    stdout: execution.stdout || '',
    stderr: execution.stderr || '',
  }, null, 2));
  // The same stdout as raw text beside it, for a reader that takes it line by
  // line through the bounded reader instead of parsing the document.
  fs.writeFileSync(`${resolved.absolute}${ACCEPTANCE_PROOF.CAPTURED_STDOUT_SUFFIX}`,
    execution.stdout || '');
}

function manifestSnapshot(root, manifestPath) {
  const resolved = rootRelativePath(root, manifestPath);
  if (!resolved || !fs.existsSync(resolved.absolute)) {
    return {
      resolved,
      content: null,
      sha256: null,
      manifest: null,
      error: ACCEPTANCE_PROOF.MISSING_ERROR,
    };
  }
  try {
    const content = fs.readFileSync(resolved.absolute);
    return {
      resolved,
      content,
      sha256: sha256(content),
      manifest: JSON.parse(content.toString(ACCEPTANCE_PROOF.TEXT_ENCODING)),
      error: null,
    };
  } catch (error) {
    return {
      resolved,
      content: null,
      sha256: null,
      manifest: null,
      error: error.message,
    };
  }
}

function artifactIdentityChanged(before, after) {
  if (!after.exists) return false;
  if (!before.exists) return true;
  return before.size !== after.size ||
    before.mtimeMs !== after.mtimeMs ||
    before.sha256 !== after.sha256;
}

function commandFailureReasons(command, execution, beforeIdentity, identity) {
  const reasons = Array.from(NO_COMMAND_FAILURE_REASONS);
  if (execution.error?.code === ACCEPTANCE_PROOF.TIMEOUT_ERROR_CODE ||
    execution.signal === ACCEPTANCE_PROOF.TERMINATION_SIGNAL) {
    reasons.push(`timed out after ${command.timeoutMs}ms`);
  } else if (execution.error) {
    reasons.push(`execution failed: ${execution.error.message}`);
  }
  if (!command.acceptableExitCodes.includes(execution.status)) {
    reasons.push(`exit status ${execution.status} is not acceptable`);
  }
  if (!identity.exists) {
    reasons.push(`required artifact is missing: ${command.requiredArtifact.path}`);
  } else if (!artifactIdentityChanged(beforeIdentity, identity)) {
    reasons.push(ARTIFACT_NOT_PRODUCED_PREFIX + command.requiredArtifact.path);
  }
  return reasons;
}

function executeManifestCommand({
  root,
  manifestPath,
  manifestSha256,
  command,
  env,
  execute,
}) {
  const artifactPath = rootRelativePath(root, command.requiredArtifact.path);
  const beforeIdentity = acceptanceArtifactIdentity(
    root,
    command.requiredArtifact.path,
  );
  if (command.requiredArtifact.mode === CAPTURED_OUTPUT && artifactPath) {
    fs.rmSync(artifactPath.absolute, {force: true});
    fs.rmSync(`${artifactPath.absolute}${ACCEPTANCE_PROOF.CAPTURED_STDOUT_SUFFIX}`, {force: true});
  }
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  let execution;
  try {
    execution = execute(command, {root, env});
  } catch (error) {
    execution = {status: null, signal: null, stdout: '', stderr: '', error};
  }
  if (command.requiredArtifact.mode === CAPTURED_OUTPUT) {
    try {
      captureCommandOutput(root, command, execution, startedAt);
    } catch (error) {
      execution = {...execution, error: execution.error || error};
    }
  }
  const identity = acceptanceArtifactIdentity(root, command.requiredArtifact.path);
  const reasons = commandFailureReasons(
    command,
    execution,
    beforeIdentity,
    identity,
  );
  if (manifestSnapshot(root, manifestPath).sha256 !== manifestSha256) {
    reasons.push(ACCEPTANCE_PROOF.MANIFEST_DRIFT_REASON);
  }
  const passed = reasons.length === 0;
  return {
    id: command.id,
    status: passed ? ACCEPTANCE_PROOF.STATUS_PASS : ACCEPTANCE_PROOF.STATUS_FAIL,
    executable: command.executable,
    argv: command.argv,
    timeoutMs: command.timeoutMs,
    exitCode: Number.isInteger(execution.status) ? execution.status : null,
    signal: execution.signal || null,
    startedAt,
    finishedAt: new Date().toISOString(),
    reasons,
    artifactBeforeIdentity: beforeIdentity,
    artifactIdentity: identity,
  };
}

function notRunCommand(command) {
  return {
    id: command.id,
    status: ACCEPTANCE_PROOF.STATUS_NOT_RUN,
    reasons: [ACCEPTANCE_PROOF.PRIOR_COMMAND_FAILED],
    artifactIdentity: null,
  };
}

function commandSummary(commands) {
  return {
    total: commands.length,
    passed: arrayFilter(commands, (command) =>
      command.status === ACCEPTANCE_PROOF.STATUS_PASS).length,
    failed: arrayFilter(commands, (command) =>
      command.status === ACCEPTANCE_PROOF.STATUS_FAIL).length,
    notRun: arrayFilter(commands, (command) =>
      command.status === ACCEPTANCE_PROOF.STATUS_NOT_RUN).length,
    reused: arrayFilter(commands, (command) => command.reused === true).length,
  };
}

function fileDigestOr(filePath, absentValue) {
  if (!fs.existsSync(filePath)) return absentValue;
  try {
    return sha256(fs.readFileSync(filePath));
  } catch {
    return null;
  }
}

function safeRealpath(target) {
  if (!isNonEmptyString(target)) return null;
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

export function describeExecutionEnvelope({root, base = null, rangeSource = null,
  env = process.env, manifestSha256 = null, repoRoot = null, producer = null} = {}) {
  const envVector = {};
  for (const key of ACCEPTANCE_PROOF.CONTINUATION_ENV_KEYS) {
    envVector[key] = typeof env?.[key] === 'string' ? env[key] : null;
  }
  return {
    schema: ACCEPTANCE_PROOF.CONTINUATION_ENVELOPE_SCHEMA,
    base: base ?? null, rangeSource: rangeSource ?? null,
    manifestSha256: manifestSha256 ?? null, repoRoot: safeRealpath(repoRoot || root),
    producer: producer ?? null, nodeVersion: process.version,
    platform: process.platform, arch: process.arch,
    lockfileDigest: root ?
      fileDigestOr(path.join(root, ACCEPTANCE_PROOF.PACKAGE_LOCK_FILE), null) : null,
    installedLockDigest: root ? fileDigestOr(
      path.join(root, ACCEPTANCE_PROOF.INSTALLED_LOCK_FILE), ACCEPTANCE_PROOF.ABSENT_DIGEST) : null,
    datasetDigest: root ? fileDigestOr(
      path.join(root, ACCEPTANCE_PROOF.MOVIELENS_FILE), ACCEPTANCE_PROOF.ABSENT_DIGEST) : null,
    envVector,
  };
}

function readJsonOrNull(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, ACCEPTANCE_PROOF.TEXT_ENCODING));
  } catch {
    return null;
  }
}

function sortedAttemptDirs(continuationDir) {
  const attemptsRoot = path.join(continuationDir, ACCEPTANCE_PROOF.ATTEMPTS_DIR);
  if (!fs.existsSync(attemptsRoot)) return [];
  const dirs = arrayFilter(fs.readdirSync(attemptsRoot),
    (name) => fs.statSync(path.join(attemptsRoot, name)).isDirectory()).sort();
  return arrayMap(dirs, (name) => ({attemptId: name, dir: path.join(attemptsRoot, name)}));
}

export function loadPriorContinuationEntries(continuationDir) {
  if (!isNonEmptyString(continuationDir)) return [];
  const entries = [];
  for (const {attemptId, dir} of sortedAttemptDirs(continuationDir)) {
    const envelopeRecord = readJsonOrNull(path.join(dir, ACCEPTANCE_PROOF.ENVELOPE_FILE));
    const envelope = envelopeRecord?.envelope ?? null;
    const candidate = envelopeRecord?.candidate ?? null;
    const execReport = readExecutionReport(path.join(dir, ACCEPTANCE_PROOF.EXECUTION_REPORT_FILE));
    if (execReport !== null) entries.push({attemptId, envelope, report: execReport});
    const sectionsPath = path.join(dir, ACCEPTANCE_PROOF.MANIFEST_SECTIONS_FILE);
    if (fs.existsSync(sectionsPath) && candidate) {
      entries.push({
        attemptId,
        envelope,
        allowExtraPlanned: true,
        report: {candidate, runs: readExecutionRuns(sectionsPath)},
      });
    }
  }
  return entries;
}

function copyIfPresent(source, destination) {
  if (!fs.existsSync(source) || !fs.statSync(source).isFile()) return false;
  fs.mkdirSync(path.dirname(destination), {recursive: true});
  fs.copyFileSync(source, destination);
  return true;
}

function saveAttemptSnapshot(destination, worktree, reportPath, report, options) {
  const stamp = stringReplace(new Date().toISOString(), /[:.]/gu, ACCEPTANCE_PROOF.STAMP_SEPARATOR);
  const attemptId = `${stamp}-${process.pid}-${randomUUID().slice(0, NONCE_LENGTH)}`;
  const attemptDir = path.join(destination, ACCEPTANCE_PROOF.ATTEMPTS_DIR, attemptId);
  fs.mkdirSync(attemptDir, {recursive: true});
  const checkout = describeCheckout(worktree);
  const rawEnv = options.env || process.env;
  const env = validEnvironmentContract(report?.environment) ?
    commandEnvironment(report.environment, rawEnv) : rawEnv;
  const base = options.base ?? env[ACCEPTANCE_PROOF.CHECK_BASE_ENV] ?? null;
  const rangeSource = options.rangeSource ??
    (base ? RANGE_SOURCE.ENVIRONMENT : RANGE_SOURCE.WORKTREE);
  const envelope = report?.executionEnvelope || describeExecutionEnvelope({
    root: worktree,
    base,
    rangeSource,
    env,
    manifestSha256: report?.manifest?.sha256 ?? null,
    repoRoot: options.repoRoot ?? options.root,
    producer: ACCEPTANCE_PROOF.PRODUCER_PUBLISH,
  });
  fs.writeFileSync(path.join(attemptDir, ACCEPTANCE_PROOF.ENVELOPE_FILE), JSON.stringify({
    attemptId,
    candidate: {sha: checkout.head, tree: checkout.tree, clean: checkout.clean},
    envelope,
  }, null, 2));
  fs.copyFileSync(reportPath, path.join(attemptDir, ACCEPTANCE_PROOF.ACCEPTANCE_REPORT_FILE));
  copyIfPresent(path.join(worktree, EXECUTION_REPORT_PATH),
    path.join(attemptDir, ACCEPTANCE_PROOF.EXECUTION_REPORT_FILE));
  copyIfPresent(path.join(worktree, ACCEPTANCE_PROOF.MANIFEST_SECTIONS_PATH),
    path.join(attemptDir, ACCEPTANCE_PROOF.MANIFEST_SECTIONS_FILE));
  for (const cmd of report?.commands || []) {
    if (cmd.status !== ACCEPTANCE_PROOF.STATUS_PASS || !cmd.artifactIdentity?.path) continue;
    const srcArtifact = path.join(worktree, cmd.artifactIdentity.path);
    const dstArtifact = path.join(attemptDir, ACCEPTANCE_PROOF.ARTIFACTS_DIR, `${cmd.id}.json`);
    copyIfPresent(srcArtifact, dstArtifact);
    copyIfPresent(`${srcArtifact}${ACCEPTANCE_PROOF.CAPTURED_STDOUT_SUFFIX}`,
      `${dstArtifact}${ACCEPTANCE_PROOF.CAPTURED_STDOUT_SUFFIX}`);
  }
}

export function retainPublicationDiagnostics(root, worktree, head, options = {}) {
  let kept = null;
  try {
    const source = path.join(worktree, ACCEPTANCE_PROOF.ACCEPTANCE_OUTPUT_DIR);
    const reports = arrayFilter(fs.readdirSync(source),
      (name) => stringEndsWith(name, ACCEPTANCE_PROOF.REPORT_SUFFIX));
    if (reports.length === 0) return kept;
    const newest = [...reports].sort().at(-1);
    const reportPath = path.join(source, newest);
    const parent = path.join(root, ACCEPTANCE_PROOF.GATE_DIAGNOSTIC_DIR);
    const destination = path.join(parent, head);
    const replaced = fs.existsSync(destination);
    fs.mkdirSync(destination, {recursive: true});
    for (const entry of fs.readdirSync(destination)) {
      if (entry !== ACCEPTANCE_PROOF.ATTEMPTS_DIR) {
        fs.rmSync(path.join(destination, entry), {recursive: true, force: true});
      }
    }
    fs.copyFileSync(reportPath, path.join(destination, newest));
    kept = replaced ? `${destination}${ACCEPTANCE_PROOF.GATE_DIAGNOSTIC_REPLACED}` : destination;
    const age = (name) => -fs.statSync(path.join(parent, name)).mtimeMs;
    const older = fs.readdirSync(parent).sort((left, right) => age(left) - age(right))
      .slice(ACCEPTANCE_PROOF.GATE_DIAGNOSTIC_KEEP);
    for (const name of older) fs.rmSync(path.join(parent, name), {recursive: true, force: true});
    const report = JSON.parse(fs.readFileSync(reportPath, ACCEPTANCE_PROOF.TEXT_ENCODING));
    saveAttemptSnapshot(destination, worktree, reportPath, report, {...options, root});
    const failing = arrayFind(report.commands || [],
      (command) => command.status === ACCEPTANCE_PROOF.STATUS_FAIL);
    const artifact = failing &&
      (failing.artifactIdentity || failing.requiredArtifact || {}).path;
    for (const file of artifact ?
      [artifact, `${artifact}${ACCEPTANCE_PROOF.CAPTURED_STDOUT_SUFFIX}`] : []) {
      fs.copyFileSync(path.join(worktree, file), path.join(destination, path.basename(file)));
    }
  } catch {
    // kept as far as it got
  }
  return kept;
}

function isChangeProofCommand(command) {
  return Array.isArray(command?.argv) &&
    arrayIncludes(command.argv, ACCEPTANCE_PROOF.CHANGE_PROOF_SCRIPT);
}

function isUnfilteredRunTestFilesCommand(command) {
  if (!Array.isArray(command?.argv) ||
      !arrayIncludes(command.argv, ACCEPTANCE_PROOF.RUN_TEST_FILES_SCRIPT)) {
    return false;
  }
  return isUnfilteredRun({argv: command.argv});
}

function commandSpecMatches(prior, command) {
  if (command.requiredArtifact.mode !== CAPTURED_OUTPUT || isChangeProofCommand(command)) {
    return false;
  }
  return prior.id === command.id && prior.executable === command.executable &&
    prior.timeoutMs === command.timeoutMs &&
    JSON.stringify(prior.argv) === JSON.stringify(command.argv) &&
    prior.artifactIdentity?.path === command.requiredArtifact.path &&
    isHexDigest(prior.artifactIdentity?.sha256);
}

function testFilesFromRunTestFilesArgv(argv) {
  const scriptIndex = arrayIndexOf(argv, ACCEPTANCE_PROOF.RUN_TEST_FILES_SCRIPT);
  if (scriptIndex < 0) return NO_COMMAND_FAILURE_REASONS;
  return arrayFilter(arraySlice(argv, scriptIndex + 1),
    (arg) => typeof arg === 'string' && !stringStartsWith(arg, ACCEPTANCE_PROOF.STAMP_SEPARATOR));
}

function focusedSectionsValid(dir, currentCmd, checkout) {
  if (!isUnfilteredRunTestFilesCommand(currentCmd)) return true;
  const expectedFiles = testFilesFromRunTestFilesArgv(currentCmd.argv);
  if (expectedFiles.length === 0) return true;
  const sectionsPath = path.join(dir, ACCEPTANCE_PROOF.MANIFEST_SECTIONS_FILE);
  if (!fs.existsSync(sectionsPath)) return false;
  const extracted = extractContinuationTestEvidence([{
    allowExtraPlanned: true,
    report: {
      candidate: {sha: checkout.head, tree: checkout.tree, clean: checkout.clean},
      runs: readExecutionRuns(sectionsPath),
    },
  }], {sha: checkout.head, tree: checkout.tree, planned: expectedFiles});
  if (extracted.preservedFailureRuns.length > 0 || extracted.truncatedRuns.length > 0) {
    return false;
  }
  return arrayEvery(expectedFiles, (file) => extracted.coveredFiles.has(file));
}

function admitPriorCommand({priorCmd, currentCmd, dir, attemptId, reportSha256,
  checkout, failedCommands, reusable}) {
  if (priorCmd.status !== ACCEPTANCE_PROOF.STATUS_PASS) {
    if (priorCmd.status === ACCEPTANCE_PROOF.STATUS_FAIL) failedCommands.add(priorCmd.id);
    reusable.delete(priorCmd.id);
    return;
  }
  if (failedCommands.has(priorCmd.id)) return;
  const artifactFile = path.join(dir, ACCEPTANCE_PROOF.ARTIFACTS_DIR, `${priorCmd.id}.json`);
  if (!commandSpecMatches(priorCmd, currentCmd) || !fs.existsSync(artifactFile)) return;
  if (sha256(fs.readFileSync(artifactFile)) !== priorCmd.artifactIdentity.sha256) return;
  if (!focusedSectionsValid(dir, currentCmd, checkout)) return;
  reusable.set(priorCmd.id, {
    attemptId, reportSha256, priorCmd, artifactFile,
    stdoutFile: `${artifactFile}${ACCEPTANCE_PROOF.CAPTURED_STDOUT_SUFFIX}`,
  });
}

function loadReusableCommands({continuationDir, checkout, envelope, manifestCommands}) {
  const reusable = new Map();
  const failedCommands = new Set();
  const priorAttempts = [];
  const refusedReasons = Array.from(NO_COMMAND_FAILURE_REASONS);
  if (!isNonEmptyString(continuationDir) || !checkout.clean || !checkout.head || !checkout.tree) {
    return {reusable, priorAttempts, refusedReasons};
  }
  const byId = new Map(arrayMap(manifestCommands, (cmd) => [cmd.id, cmd]));
  for (const {attemptId, dir} of sortedAttemptDirs(continuationDir)) {
    const envDoc = readJsonOrNull(path.join(dir, ACCEPTANCE_PROOF.ENVELOPE_FILE));
    const reportPath = path.join(dir, ACCEPTANCE_PROOF.ACCEPTANCE_REPORT_FILE);
    const priorReport = readJsonOrNull(reportPath);
    if (!envDoc || !priorReport) {
      refusedReasons.push(`attempt-malformed:${attemptId}`);
      continue;
    }
    priorAttempts.push({attemptId, passed: priorReport.passed === true});
    const candProblems = candidateProblems(envDoc.candidate || {},
      {sha: checkout.head, tree: checkout.tree, identity: null});
    const envProblems = executionEnvelopeProblems(envDoc.envelope, envelope,
      {authorizedProducers: AUTHORIZED_CONTINUATION_PRODUCERS});
    if (candProblems.length > 0 || envProblems.length > 0) {
      refusedReasons.push(...arrayMap(candProblems, (item) => item.code), ...envProblems);
      continue;
    }
    const reportSha256 = sha256(fs.readFileSync(reportPath));
    for (const priorCmd of priorReport.commands || []) {
      const currentCmd = byId.get(priorCmd.id);
      if (currentCmd) {
        admitPriorCommand({priorCmd, currentCmd, dir, attemptId, reportSha256,
          checkout, failedCommands, reusable});
      }
    }
  }
  return {reusable, priorAttempts, refusedReasons};
}

function reuseManifestCommand(root, command, match) {
  const dest = rootRelativePath(root, command.requiredArtifact.path);
  if (!dest) return null;
  fs.mkdirSync(path.dirname(dest.absolute), {recursive: true});
  fs.copyFileSync(match.artifactFile, dest.absolute);
  copyIfPresent(match.stdoutFile, `${dest.absolute}${ACCEPTANCE_PROOF.CAPTURED_STDOUT_SUFFIX}`);
  const identity = acceptanceArtifactIdentity(root, command.requiredArtifact.path);
  if (!identity.exists || identity.sha256 !== match.priorCmd.artifactIdentity.sha256) return null;
  return {
    ...match.priorCmd,
    status: ACCEPTANCE_PROOF.STATUS_PASS,
    reasons: Array.from(NO_COMMAND_FAILURE_REASONS),
    reused: true,
    reusedFrom: {
      attemptId: match.attemptId,
      reportSha256: match.reportSha256,
      originalStartedAt: match.priorCmd.startedAt || null,
      originalFinishedAt: match.priorCmd.finishedAt || null,
    },
    artifactIdentity: identity,
  };
}

function commandEnvFor(command, env, manifestSha256, manifestSectionsFile) {
  const clean = {...env};
  delete clean[ACCEPTANCE_PROOF.MANIFEST_SECTIONS_ENV];
  delete clean[ACCEPTANCE_PROOF.MANIFEST_SHA256_ENV];
  if (manifestSectionsFile && isUnfilteredRunTestFilesCommand(command)) {
    clean[EXECUTION_SECTIONS_ENV] = manifestSectionsFile;
    return clean;
  }
  if (!isChangeProofCommand(command)) return clean;
  clean[ACCEPTANCE_PROOF.MANIFEST_SHA256_ENV] = manifestSha256;
  if (manifestSectionsFile) clean[ACCEPTANCE_PROOF.MANIFEST_SECTIONS_ENV] = manifestSectionsFile;
  return clean;
}

function resolveManifestContinuation({root, options, env, initial}) {
  const continuationDir = options.continuationDir ??
    env[ACCEPTANCE_PROOF.CONTINUATION_DIR_ENV] ?? null;
  const base = options.base ?? env[ACCEPTANCE_PROOF.CHECK_BASE_ENV] ?? null;
  const rangeSource = options.rangeSource ??
    (base ? RANGE_SOURCE.ENVIRONMENT : RANGE_SOURCE.WORKTREE);
  const repoRoot = options.repoRoot ?? env[ACCEPTANCE_PROOF.PUBLICATION_REPO_ROOT_ENV] ?? root;
  const checkout = describeCheckout(root);
  const envelope = describeExecutionEnvelope({
    root, base, rangeSource, env, manifestSha256: initial.sha256, repoRoot,
    producer: ACCEPTANCE_PROOF.PRODUCER_PUBLISH,
  });
  return {
    envelope,
    ...loadReusableCommands({
      continuationDir, checkout, envelope, manifestCommands: initial.manifest.commands,
    }),
  };
}

export function runAcceptanceManifest(options = {}) {
  const root = path.resolve(options.root || process.cwd());
  const manifestPath = options.manifestPath || DEFAULT_ACCEPTANCE_MANIFEST;
  const initial = manifestSnapshot(root, manifestPath);
  const validationProblems = initial.manifest ?
    validateAcceptanceManifest(initial.manifest) :
    [`manifest cannot be read: ${initial.error || manifestPath}`];
  const timestamp = new Date().toISOString();
  const report = {
    schemaVersion: 1,
    timestamp,
    manifest: {
      id: initial.manifest?.id || null,
      path: initial.resolved?.relative || manifestPath,
      sha256: initial.sha256,
      schemaVersion: initial.manifest?.schemaVersion || null,
    },
    validationProblems,
    environment: initial.manifest?.environment || null,
    commands: [],
    summary: {total: 0, passed: 0, failed: 0, notRun: 0, reused: 0},
    passed: false,
  };
  if (validationProblems.length > 0) return report;

  const execute = options.execute || defaultExecute;
  const env = commandEnvironment(initial.manifest.environment, options.env || process.env);
  const continuation = resolveManifestContinuation({root, options, env, initial});
  report.executionEnvelope = continuation.envelope;
  const hasChangeProof = arraySome(initial.manifest.commands, isChangeProofCommand);
  const manifestSectionsFile = hasChangeProof && !env[EXECUTION_SECTIONS_ENV] ?
    openExecutionSections(path.join(root, ACCEPTANCE_PROOF.MANIFEST_SECTIONS_PATH)) : null;

  let stopped = false;
  for (const command of initial.manifest.commands) {
    if (stopped) {
      report.commands.push(notRunCommand(command));
      continue;
    }
    const match = continuation.reusable.get(command.id);
    const reusedResult = match ? reuseManifestCommand(root, command, match) : null;
    const result = reusedResult || executeManifestCommand({
      root,
      manifestPath,
      manifestSha256: initial.sha256,
      command,
      env: commandEnvFor(command, env, initial.sha256, manifestSectionsFile),
      execute,
    });
    report.commands.push(result);
    stopped = result.status !== ACCEPTANCE_PROOF.STATUS_PASS;
  }
  report.summary = commandSummary(report.commands);
  report.continuation = {
    admittedCommands: arrayMap(
      arrayFilter(report.commands, (cmd) => cmd.reused === true),
      (cmd) => cmd.id,
    ),
    priorAttempts: continuation.priorAttempts,
    refusedReasons: continuation.refusedReasons,
  };
  report.passed = report.summary.total > 0 &&
    report.summary.passed === report.summary.total;
  return report;
}

export function writeAcceptanceReport(root, report, directory, prefix) {
  const absoluteDir = path.resolve(root, directory);
  fs.mkdirSync(absoluteDir, {recursive: true});
  const stamp = stringReplace(report.timestamp, /[:.]/gu, ACCEPTANCE_PROOF.STAMP_SEPARATOR);
  const file = path.join(absoluteDir, `${prefix}-${stamp}.report.json`);
  fs.writeFileSync(file, JSON.stringify(report, null, 2));
  return path.relative(root, file)
    .replaceAll(path.sep, ACCEPTANCE_PROOF.PATH_SEPARATOR);
}
