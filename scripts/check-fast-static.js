#!/usr/bin/env node
// The fast static layer for ordinary development.
//
//   node scripts/check-fast-static.js [--base <sha>] [--explain] [--write-receipt <path>]
//
// READ-ONLY BY DEFAULT. Never writes to the worktree unless receipt emission
// is explicitly opted into via `--write-receipt <path>` or
// `LAGRANGE_STATIC_AUDIT_RECEIPT_OUT=<path>`. Generated artefacts are checked
// by deriving expected bytes and comparing, never by regenerating in place.

import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {
  PACKAGE_LOCKFILE_PATH, PACKAGE_MANIFEST_PATH, RANGE_SOURCE,
} from './checks/change-selection-constants.js';
import {
  changedCandidatePaths, changedRecords, declaredWorkspaceInjections,
  isWorkspaceInjection, javaScriptPaths, resolvedCheckBaseCommit,
  resolvedCheckRange, semanticPaths,
} from './checks/changed-paths.js';
import {spawnGit} from './checks/git-invocation.js';
import {gitProcessEnvironment} from './checks/git-process-environment.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UTF8 = 'utf8';
const NEWLINE = '\n';
const SEP = Object.freeze({NUL: '\0', COMMA: ',', COLON: ':', LIST: ', '});
const CLI = Object.freeze({
  BASE: '--base', EXPLAIN: '--explain', WRITE_RECEIPT: '--write-receipt', FLAG: '--',
  INDENT: '  ', OK: 'ok', FAIL: 'FAIL', NPM: 'npm', RUN: 'run', NPX: 'npx', ESLINT: 'eslint',
  ESLINT_EMPTY: 'eslint(changed)', SCOPED_RATCHET: 'test:metrics:scoped',
  FILE_SIZE: 'audit:file-size', HEAD: 'HEAD', RANGE_PREFIX: 'proof range: ',
  WORKTREE_NOTE: 'no publication remote', MS_WIDTH: 6, EXCERPT_CHARS: 2000,
});
const NO_JAVASCRIPT_WARNING = 'fast-static: no JavaScript in the proof range; ' +
  'eslint and the scoped ratchets examined nothing';
const NO_JAVASCRIPT_SUMMARY = ' (0 JavaScript changed)';
const WORKTREE_ONLY_SUMMARY = ' (worktree only)';
const WORKTREE_ONLY_WARNING = 'fast-static: no publication remote reachable; ' +
  'only the working tree was proved, nothing already committed';
const FAST_STATIC_RECEIPT_SCHEMA = 'lagrange-static-audit-evidence/v1';
const FAST_STATIC_RECEIPT_ENV = 'LAGRANGE_STATIC_AUDIT_RECEIPT_OUT';
const STATIC_AUDIT_RECEIPT_MACHINERY_PATHS = Object.freeze([
  'scripts/check-fast-static.js', 'scripts/checks/run-static-audits.js',
]);
const GIT = Object.freeze({
  DIGEST_ALG: 'sha256', DIGEST_ENC: 'hex', REV_PARSE: 'rev-parse', VERIFY: '--verify',
  TREE_SUFFIX: '^{tree}', STATUS_ARGS: Object.freeze(['status', '--porcelain', '-z']),
  STDIO: Object.freeze(['ignore', 'pipe', 'pipe']), UNTRACKED: '?? ',
  INSTALLED_LOCK: 'node_modules/.package-lock.json',
  DEPCRUISE_PKG: 'node_modules/dependency-cruiser/package.json',
  TMP_SUFFIX: '.tmp', FAIL_LABEL: 'fast-static-receipt',
  STATUS_OFFSET: 3, CANDIDATE_FIELDS: 3, JSON_INDENT: 2,
});
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/u;
const HEX_DIGEST_PATTERN = /^[0-9a-f]{64}$/u;
const RENAME_OR_COPY_PREFIX = /^[RC]/u;
const RUNTIME_FIELDS = Object.freeze([
  'nodeVersion', 'platform', 'arch', 'lockInstalledDigest',
  'packageJsonSha256', 'packageLockSha256', 'depcruiseToolsDigest',
]);
const ERR = Object.freeze({
  BASE_INVALID: ['check-base-invalid', 'checkBase must be a 40-character commit SHA'],
  NO_BASE: ['check-base-invalid', 'a committed check base is required to emit a receipt'],
  MACHINERY_CHANGED: ['proof-machinery-changed', 'receipt machinery changed in range: '],
  GIT_DIFF: ['git-diff-failed', ''],
  MISSING: ['receipt-missing', 'receipt file does not exist: '],
  MALFORMED: ['receipt-malformed', 'receipt file is not a valid JSON object: '],
  SCHEMA: ['schema-mismatch', 'unexpected receipt schema: '],
  DIGEST: ['digest-mismatch', 'receiptDigest does not match canonical payload digest'],
  CANDIDATE_DIRTY: ['candidate-not-clean', 'receipt candidate metadata is malformed or dirty'],
  LIVE_DIRTY: ['checkout-dirty', 'live checkout is dirty or HEAD/tree could not be resolved'],
  SHA: ['candidate-sha-mismatch', 'receipt candidate sha does not match live HEAD'],
  TREE: ['candidate-tree-mismatch', 'receipt candidate tree does not match live HEAD tree'],
  BASE: ['check-base-mismatch', 'receipt checkBase does not match expected LAGRANGE_CHECK_BASE'],
  RUNTIME_UNAVAIL: ['runtime-unavailable', ''],
  RUNTIME_SHAPE: ['runtime-mismatch', 'receipt runtime block is malformed or has extra fields'],
  RUNTIME_FIELD: ['runtime-mismatch', 'receipt runtime field mismatch for '],
  MACHINERY_UNAVAIL: ['machinery-unavailable', ''],
  MACHINERY_DIGEST: ['machinery-digest-mismatch', 'receipt machineryDigest mismatch'],
  SCRIPTS_UNAVAIL: ['package-scripts-unavailable', ''],
  CHECKS_ARRAY: ['checks-incomplete', 'receipt checks must be an array of all global checks'],
  CHECK_MALFORMED: ['check-malformed', 'receipt check entry is malformed'],
  CHECK_UNKNOWN: ['checks-incomplete', 'receipt check is unknown or duplicated: '],
  CHECK_FAILED: ['check-failed', 'receipt check did not record exitCode=0, signal=null: '],
  COMMAND_DRIFT: ['command-drift', 'package.json script body drifted for: '],
  CHECKS_INCOMPLETE: ['checks-incomplete', 'receipt omits required global fast-static checks'],
  RUN_FAILED: ['checks-failed', 'one or more fast-static checks failed'],
  BEFORE_DIRTY: ['checkout-not-clean', 'checkout was not clean before running fast-static'],
  AFTER_DIRTY: ['checkout-not-clean', 'checkout was not clean after running fast-static'],
  CANDIDATE_CHANGED: ['candidate-changed', 'checkout HEAD or tree changed during run'],
  BUILD_FAILED: ['receipt-build-failed', ''],
});
const THROW_MSG = Object.freeze({
  MISSING_FILE: 'missing required receipt input file: ',
  DIRTY_CHECKOUT: 'cannot emit fast-static receipt on a dirty or unresolved checkout',
  INVALID_RUNTIME: 'runtime object is missing required string field: ',
  INVALID_SCRIPTS: 'package.json scripts table is missing or malformed',
  DUPLICATE_CHECK: 'duplicate fast-static check result for: ',
  MISSING_CHECK: 'missing fast-static check result for: ',
  FAILED_CHECK: 'fast-static check did not pass cleanly: ',
  MISSING_COMMAND: 'package.json is missing script command for: ',
  WRITE_FLAG: '--write-receipt requires a target file path',
});

// `audit:source-owner-index` is intentionally omitted: it requires the generated
// import graph, whereas fast-static stays read-only by default on fresh checkouts.
const GLOBAL_CHEAP_CHECKS = Object.freeze([
  'audit:impact-contracts', 'audit:shards', 'audit:closure-ledger',
  'audit:current-capabilities', 'audit:cli-docs', 'audit:doc-ascii',
  'audit:roadmap-authority', 'audit:service-portability-claims', 'audit:doc-audience',
  'audit:runtime-grammar', 'test:metadata-gateway:audit',
  'audit:leader-required-read-census', 'audit:coordinator-sql-evaluation-census',
  'audit:contract-authoring-fidelity',
  'audit:partition-write-phase-field-producer-census',
  'audit:quest-log-append-only', 'audit:closed-quest-shape',
  'audit:steering-diet', 'audit:rule-set',
]);
const GLOBAL_DEPENDENCY_CHECK = 'test:deps';
const GLOBAL_FAST_STATIC_CHECKS = Object.freeze([
  ...GLOBAL_CHEAP_CHECKS, GLOBAL_DEPENDENCY_CHECK,
]);
const GLOBAL_CHECK_SET = new Set(GLOBAL_FAST_STATIC_CHECKS);
const MACHINERY_PATH_SET = new Set(STATIC_AUDIT_RECEIPT_MACHINERY_PATHS);

const fail = (entry, suffix = '', extra = null) => ({
  ok: false, reason: entry[0], detail: `${entry[1]}${suffix}`, ...(extra || {}),
});
const unwritten = (filePath, entry, suffix = '', error = true) => ({
  written: false, path: filePath, error, reason: entry[0], detail: `${entry[1]}${suffix}`,
});
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isFullSha = (v) => typeof v === 'string' && FULL_SHA_PATTERN.test(v);
const isNonNegNum = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isCleanCandidate = (c) =>
  isPlainObject(c) && c.clean === true && isFullSha(c.sha) && isFullSha(c.tree);
const sha256Bytes = (bytes) => createHash(GIT.DIGEST_ALG).update(bytes).digest(GIT.DIGEST_ENC);

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(SEP.COMMA)}]`;
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
  const pairs = keys.map((key) => `${JSON.stringify(key)}${SEP.COLON}${canonicalJson(value[key])}`);
  return `{${pairs.join(SEP.COMMA)}}`;
}
function computeReceiptDigest(payload) {
  const copy = {...payload};
  delete copy.receiptDigest;
  return sha256Bytes(canonicalJson(copy));
}
function readRequiredFileDigest(cwd, relativePath) {
  const filePath = path.join(cwd, relativePath);
  if (!fs.existsSync(filePath)) throw new Error(`${THROW_MSG.MISSING_FILE}${relativePath}`);
  return sha256Bytes(fs.readFileSync(filePath));
}
function gitStdout(cwd, args) {
  const result = spawnGit(args, {
    cwd, encoding: UTF8, env: gitProcessEnvironment(), stdio: [...GIT.STDIO],
  });
  return result.status === 0 ? String(result.stdout || '') : null;
}
function isPorcelainClean(statusOutput, injections) {
  const entries = statusOutput.split(SEP.NUL);
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry) continue;
    if (entry.startsWith(GIT.UNTRACKED)) {
      if (isWorkspaceInjection(entry.slice(GIT.STATUS_OFFSET), injections)) continue;
      return false;
    }
    if (RENAME_OR_COPY_PREFIX.test(entry)) index += 1;
    return false;
  }
  return true;
}
function inspectCheckout(cwd, env = process.env) {
  const sha = gitStdout(cwd, [GIT.REV_PARSE, GIT.VERIFY, CLI.HEAD])?.trim() ?? null;
  if (!isFullSha(sha)) return {sha: null, tree: null, clean: false};
  const tree = gitStdout(cwd, [GIT.REV_PARSE, GIT.VERIFY, `${sha}${GIT.TREE_SUFFIX}`])?.trim();
  if (!isFullSha(tree)) return {sha: null, tree: null, clean: false};
  const status = gitStdout(cwd, [...GIT.STATUS_ARGS]);
  if (status === null) return {sha, tree, clean: false};
  return {sha, tree, clean: isPorcelainClean(status, declaredWorkspaceInjections(env))};
}
function captureFastStaticRuntime(cwd) {
  return {
    nodeVersion: process.version, platform: process.platform, arch: process.arch,
    lockInstalledDigest: readRequiredFileDigest(cwd, GIT.INSTALLED_LOCK),
    packageJsonSha256: readRequiredFileDigest(cwd, PACKAGE_MANIFEST_PATH),
    packageLockSha256: readRequiredFileDigest(cwd, PACKAGE_LOCKFILE_PATH),
    depcruiseToolsDigest: readRequiredFileDigest(cwd, GIT.DEPCRUISE_PKG),
  };
}
function normalizeRuntimeObject(runtime) {
  if (!isPlainObject(runtime)) throw new Error(`${THROW_MSG.INVALID_RUNTIME}${RUNTIME_FIELDS[0]}`);
  const normalized = {};
  for (const field of RUNTIME_FIELDS) {
    const value = runtime[field];
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`${THROW_MSG.INVALID_RUNTIME}${field}`);
    }
    normalized[field] = value;
  }
  return normalized;
}
function computeMachineryDigest(cwd) {
  return sha256Bytes(JSON.stringify(STATIC_AUDIT_RECEIPT_MACHINERY_PATHS.map((rel) =>
    [rel, readRequiredFileDigest(cwd, rel)])));
}
function readPackageScripts(cwd) {
  const manifest = JSON.parse(fs.readFileSync(path.join(cwd, PACKAGE_MANIFEST_PATH), UTF8));
  if (!isPlainObject(manifest) || !isPlainObject(manifest.scripts)) {
    throw new Error(THROW_MSG.INVALID_SCRIPTS);
  }
  return manifest.scripts;
}
function indexGlobalCheckResults(results) {
  const byScript = new Map();
  for (const entry of results || []) {
    const scriptName = entry?.scriptName || entry?.script;
    if (!GLOBAL_CHECK_SET.has(scriptName)) continue;
    if (byScript.has(scriptName)) throw new Error(`${THROW_MSG.DUPLICATE_CHECK}${scriptName}`);
    byScript.set(scriptName, entry);
  }
  return byScript;
}
function isPassingCheckEntry(entry) {
  const exitCode = entry.exitCode !== undefined ? entry.exitCode : (entry.ok === true ? 0 : 1);
  const durationMs = Number.isFinite(entry.durationMs) ? entry.durationMs : entry.ms;
  return exitCode === 0 && (entry.signal ?? null) === null && entry.ok !== false &&
    isNonNegNum(durationMs);
}
function toReceiptCheckRecord(scriptName, entry, scripts) {
  if (!entry) throw new Error(`${THROW_MSG.MISSING_CHECK}${scriptName}`);
  if (!isPassingCheckEntry(entry)) throw new Error(`${THROW_MSG.FAILED_CHECK}${scriptName}`);
  const command = scripts[scriptName];
  if (typeof command !== 'string' || command.length === 0) {
    throw new Error(`${THROW_MSG.MISSING_COMMAND}${scriptName}`);
  }
  const durationMs = Number.isFinite(entry.durationMs) ? entry.durationMs : entry.ms;
  return {scriptName, command, exitCode: 0, signal: null, durationMs};
}
function buildFastStaticReceipt({cwd = root, checkBase, results, runtime = null,
  env = process.env} = {}) {
  if (!isFullSha(checkBase)) throw new Error(ERR.BASE_INVALID[1]);
  const candidate = inspectCheckout(cwd, env);
  if (!isCleanCandidate(candidate)) throw new Error(THROW_MSG.DIRTY_CHECKOUT);
  const resolvedRuntime = runtime ?
    normalizeRuntimeObject(runtime) : captureFastStaticRuntime(cwd);
  const scripts = readPackageScripts(cwd);
  const byScript = indexGlobalCheckResults(results);
  const payload = {
    schema: FAST_STATIC_RECEIPT_SCHEMA,
    candidate: {sha: candidate.sha, tree: candidate.tree, clean: true},
    checkBase,
    runtime: resolvedRuntime,
    machineryDigest: computeMachineryDigest(cwd),
    checks: GLOBAL_FAST_STATIC_CHECKS.map((scriptName) =>
      toReceiptCheckRecord(scriptName, byScript.get(scriptName), scripts)),
  };
  return {...payload, receiptDigest: computeReceiptDigest(payload)};
}
function checkSelfAdmission(cwd, expectedCheckBase, changedPaths) {
  let effectivePaths = changedPaths;
  if (!Array.isArray(effectivePaths)) {
    try {
      effectivePaths = semanticPaths(changedRecords({root: cwd, base: expectedCheckBase}));
    } catch (error) {
      return fail(ERR.GIT_DIFF, error.message);
    }
  }
  const touched = effectivePaths.filter((p) => MACHINERY_PATH_SET.has(p));
  return touched.length > 0 ?
    fail(ERR.MACHINERY_CHANGED, touched.join(SEP.LIST), {selfAdmission: true}) : {ok: true};
}
function readReceiptObject(receiptPath) {
  if (typeof receiptPath !== 'string' || receiptPath.length === 0 || !fs.existsSync(receiptPath)) {
    return fail(ERR.MISSING, String(receiptPath));
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(receiptPath, UTF8));
    return isPlainObject(parsed) ? {ok: true, receipt: parsed} : fail(ERR.MALFORMED, receiptPath);
  } catch (error) {
    return fail(ERR.MALFORMED, error.message);
  }
}
function verifyReceiptEnvelope(receipt, expectedCheckBase) {
  if (receipt.schema !== FAST_STATIC_RECEIPT_SCHEMA) {
    return fail(ERR.SCHEMA, String(receipt.schema));
  }
  if (!HEX_DIGEST_PATTERN.test(String(receipt.receiptDigest)) ||
      computeReceiptDigest(receipt) !== receipt.receiptDigest) {
    return fail(ERR.DIGEST);
  }
  return receipt.checkBase === expectedCheckBase ? {ok: true} : fail(ERR.BASE);
}
function verifyReceiptCandidate(receipt, cwd, env) {
  if (!isCleanCandidate(receipt.candidate) ||
      Object.keys(receipt.candidate).length !== GIT.CANDIDATE_FIELDS) {
    return fail(ERR.CANDIDATE_DIRTY);
  }
  const live = inspectCheckout(cwd, env);
  if (!isCleanCandidate(live)) return fail(ERR.LIVE_DIRTY);
  if (receipt.candidate.sha !== live.sha) return fail(ERR.SHA);
  return receipt.candidate.tree === live.tree ? {ok: true} : fail(ERR.TREE);
}
function verifyReceiptRuntime(receipt, cwd) {
  let liveRuntime;
  try {
    liveRuntime = captureFastStaticRuntime(cwd);
  } catch (error) {
    return fail(ERR.RUNTIME_UNAVAIL, error.message);
  }
  const runtime = receipt.runtime;
  if (!isPlainObject(runtime) || Object.keys(runtime).length !== RUNTIME_FIELDS.length) {
    return fail(ERR.RUNTIME_SHAPE);
  }
  for (const field of RUNTIME_FIELDS) {
    if (runtime[field] !== liveRuntime[field]) return fail(ERR.RUNTIME_FIELD, field);
  }
  return {ok: true};
}
function verifyReceiptMachinery(receipt, cwd) {
  let liveDigest;
  try {
    liveDigest = computeMachineryDigest(cwd);
  } catch (error) {
    return fail(ERR.MACHINERY_UNAVAIL, error.message);
  }
  return receipt.machineryDigest === liveDigest ? {ok: true} : fail(ERR.MACHINERY_DIGEST);
}
function isMalformedCheckEntry(entry) {
  return !isPlainObject(entry) || typeof entry.scriptName !== 'string' ||
    typeof entry.command !== 'string' || entry.command.length === 0 ||
    !isNonNegNum(entry.durationMs);
}
function verifySingleCheckEntry(entry, liveScripts, seen) {
  if (isMalformedCheckEntry(entry)) return fail(ERR.CHECK_MALFORMED);
  if (!GLOBAL_CHECK_SET.has(entry.scriptName) || seen.has(entry.scriptName)) {
    return fail(ERR.CHECK_UNKNOWN, entry.scriptName);
  }
  if (entry.exitCode !== 0 || entry.signal !== null) {
    return fail(ERR.CHECK_FAILED, entry.scriptName);
  }
  if (liveScripts[entry.scriptName] !== entry.command) {
    return fail(ERR.COMMAND_DRIFT, entry.scriptName);
  }
  seen.add(entry.scriptName);
  return {ok: true};
}
function verifyReceiptChecks(receipt, cwd, packageScripts) {
  let liveScripts = packageScripts;
  if (!isPlainObject(liveScripts)) {
    try {
      liveScripts = readPackageScripts(cwd);
    } catch (error) {
      return fail(ERR.SCRIPTS_UNAVAIL, error.message);
    }
  }
  if (!Array.isArray(receipt.checks)) return fail(ERR.CHECKS_ARRAY);
  const seen = new Set();
  for (const entry of receipt.checks) {
    const status = verifySingleCheckEntry(entry, liveScripts, seen);
    if (!status.ok) return status;
  }
  return seen.size === GLOBAL_FAST_STATIC_CHECKS.length ? {ok: true} : fail(ERR.CHECKS_INCOMPLETE);
}
function verifyFastStaticReceipt({cwd = root, receiptPath, expectedCheckBase,
  packageScripts = null, changedPaths = null, env = process.env} = {}) {
  if (!isFullSha(expectedCheckBase)) return fail(ERR.BASE_INVALID);
  const admission = checkSelfAdmission(cwd, expectedCheckBase, changedPaths);
  if (!admission.ok) return admission;
  const loaded = readReceiptObject(receiptPath);
  if (!loaded.ok) return loaded;
  const {receipt} = loaded;
  for (const check of [
    () => verifyReceiptEnvelope(receipt, expectedCheckBase),
    () => verifyReceiptCandidate(receipt, cwd, env),
    () => verifyReceiptRuntime(receipt, cwd),
    () => verifyReceiptMachinery(receipt, cwd),
    () => verifyReceiptChecks(receipt, cwd, packageScripts),
  ]) {
    const status = check();
    if (!status.ok) return status;
  }
  return {ok: true, receipt, verifiedScripts: [...GLOBAL_FAST_STATIC_CHECKS]};
}

function runNpm(script, extraArgs = [], cwd = root) {
  const args = extraArgs.length > 0 ?
    [CLI.RUN, script, CLI.FLAG, ...extraArgs] : [CLI.RUN, script];
  const started = Date.now();
  const result = spawnSync(CLI.NPM, args, {cwd, encoding: UTF8});
  const exitCode = result.error ? null : result.status;
  const signal = result.signal ?? null;
  return {
    script, args, ok: !result.error && exitCode === 0 && signal === null,
    exitCode, signal, ms: Date.now() - started,
    output: `${result.stdout || ''}${result.stderr || ''}`,
  };
}
function runEslint(paths, cwd = root) {
  if (paths.length === 0) return {script: CLI.ESLINT_EMPTY, ok: true, ms: 0};
  const started = Date.now();
  const result = spawnSync(CLI.NPX, [CLI.ESLINT, ...paths], {cwd, encoding: UTF8});
  return {
    script: `eslint(${paths.length} changed)`, ok: result.status === 0,
    ms: Date.now() - started, output: `${result.stdout || ''}${result.stderr || ''}`,
  };
}
function describeRange(range) {
  return range.base ?
    `${CLI.RANGE_PREFIX}${range.base}..${CLI.HEAD} (${range.source})` :
    `${CLI.RANGE_PREFIX}${range.source} (${CLI.WORKTREE_NOTE})`;
}
function rangeWarnings({range, changedJs}) {
  const warnings = [];
  if (range.source === RANGE_SOURCE.WORKTREE) warnings.push(WORKTREE_ONLY_WARNING);
  if (changedJs.length === 0) warnings.push(NO_JAVASCRIPT_WARNING);
  return warnings;
}
function summaryLine(outcome) {
  const noJavaScript = outcome.warnings.includes(NO_JAVASCRIPT_WARNING);
  const worktreeOnly = outcome.warnings.includes(WORKTREE_ONLY_WARNING);
  const passed = outcome.failures.length === 0 && !outcome.receipt?.error;
  return `fast-static: ${passed ? CLI.OK : CLI.FAIL}` +
    `${noJavaScript ? NO_JAVASCRIPT_SUMMARY : ''}` +
    `${worktreeOnly ? WORKTREE_ONLY_SUMMARY : ''} in ${outcome.totalMs}ms`;
}
function collectFastStaticResults(range, changedJs, cwd, runCheck) {
  const execNpm = runCheck || ((script, extraArgs = []) => runNpm(script, extraArgs, cwd));
  const results = GLOBAL_FAST_STATIC_CHECKS.map((script) => execNpm(script));
  results.push(runEslint(changedJs, cwd));
  if (changedJs.length > 0) {
    results.push(execNpm(CLI.FILE_SIZE, [CLI.BASE, range.base || CLI.HEAD, ...changedJs]));
    results.push(execNpm(CLI.SCOPED_RATCHET, changedJs));
  }
  return results;
}
function writeExplainReport(changed, changedJs, results) {
  process.stdout.write(`changed paths: ${changed.length}` +
    ` (${changedJs.length} JavaScript)${NEWLINE}`);
  for (const result of [...results].sort((a, b) => b.ms - a.ms)) {
    process.stdout.write(
      `${CLI.INDENT}${result.ok ? CLI.OK : CLI.FAIL} ` +
      `${String(result.ms).padStart(CLI.MS_WIDTH)}ms  ${result.script}${NEWLINE}`);
  }
}
function writeValidatedReceipt({cwd, env, range, results, beforeCandidate, resolvedPath}) {
  if (!isCleanCandidate(beforeCandidate)) return unwritten(resolvedPath, ERR.BEFORE_DIRTY);
  const after = inspectCheckout(cwd, env);
  if (!isCleanCandidate(after)) return unwritten(resolvedPath, ERR.AFTER_DIRTY);
  if (beforeCandidate.sha !== after.sha || beforeCandidate.tree !== after.tree) {
    return unwritten(resolvedPath, ERR.CANDIDATE_CHANGED);
  }
  if (!range.base) return unwritten(resolvedPath, ERR.NO_BASE);
  try {
    const checkBase = resolvedCheckBaseCommit(range.base, env, cwd);
    const receipt = buildFastStaticReceipt({cwd, checkBase, results, env});
    fs.mkdirSync(path.dirname(resolvedPath), {recursive: true});
    const tmp = `${resolvedPath}.${process.pid}${GIT.TMP_SUFFIX}`;
    fs.writeFileSync(tmp, `${JSON.stringify(receipt, null, GIT.JSON_INDENT)}${NEWLINE}`, UTF8);
    fs.renameSync(tmp, resolvedPath);
    return {written: true, path: resolvedPath, receipt};
  } catch (error) {
    fs.rmSync(resolvedPath, {force: true});
    return unwritten(resolvedPath, ERR.BUILD_FAILED, error.message);
  }
}
function resolveRunOptions(options) {
  const base = options.base ?? null;
  const cwd = options.cwd || root;
  const receiptOut = options.receiptOut;
  const resolvedPath = typeof receiptOut === 'string' && receiptOut.trim().length > 0 ?
    path.resolve(cwd, receiptOut.trim()) : null;
  return {
    cwd, env: options.env || process.env, explain: options.explain === true,
    range: options.range || {base, source: base ? RANGE_SOURCE.FLAG : RANGE_SOURCE.WORKTREE},
    resolvedPath, runCheck: options.runCheck || null,
  };
}
function runFastStatic(options = {}) {
  const {cwd, env, explain, range, resolvedPath, runCheck} = resolveRunOptions(options);
  if (resolvedPath) fs.rmSync(resolvedPath, {force: true});
  const beforeCandidate = resolvedPath ? inspectCheckout(cwd, env) : null;
  const changed = changedCandidatePaths({root: cwd, base: range.base});
  const changedJs = javaScriptPaths(changed);
  const warnings = rangeWarnings({range, changedJs});
  const results = collectFastStaticResults(range, changedJs, cwd, runCheck);
  const failures = results.filter((result) => !result.ok);
  const totalMs = results.reduce((total, result) => total + result.ms, 0);
  const receipt = !resolvedPath ? null : (failures.length > 0 ?
    unwritten(resolvedPath, ERR.RUN_FAILED, '', false) :
    writeValidatedReceipt({cwd, env, range, results, beforeCandidate, resolvedPath}));
  if (explain) writeExplainReport(changed, changedJs, results);
  return {results, failures, totalMs, changed, changedJs, range, warnings, receipt};
}
function parseCliReceiptOut(argv, env) {
  const flagIndex = argv.indexOf(CLI.WRITE_RECEIPT);
  if (flagIndex >= 0) {
    const value = argv[flagIndex + 1];
    if (typeof value !== 'string' || value.trim().length === 0 || value.startsWith(CLI.FLAG)) {
      throw new Error(THROW_MSG.WRITE_FLAG);
    }
    return value.trim();
  }
  const envValue = env[FAST_STATIC_RECEIPT_ENV];
  return typeof envValue === 'string' && envValue.trim().length > 0 ? envValue.trim() : null;
}
function main() {
  const argv = process.argv.slice(2);
  let receiptOut;
  try {
    receiptOut = parseCliReceiptOut(argv, process.env);
  } catch (error) {
    process.stderr.write(`${CLI.FAIL} ${GIT.FAIL_LABEL}: ${error.message}${NEWLINE}`);
    process.exitCode = 1;
    return;
  }
  const range = resolvedCheckRange(argv.includes(CLI.BASE) ?
    argv[argv.indexOf(CLI.BASE) + 1] : null, process.env, root);
  process.stdout.write(`${describeRange(range)}${NEWLINE}`);
  const outcome = runFastStatic({range, explain: argv.includes(CLI.EXPLAIN), receiptOut});
  for (const warning of outcome.warnings) process.stderr.write(`${warning}${NEWLINE}`);
  for (const failure of outcome.failures) {
    process.stderr.write(`${CLI.FAIL} ${failure.script}${NEWLINE}`);
    process.stderr.write((failure.output || '').trim().slice(-CLI.EXCERPT_CHARS) + NEWLINE);
  }
  if (outcome.receipt?.error) {
    process.stderr.write(`${CLI.FAIL} ${GIT.FAIL_LABEL}: ${outcome.receipt.detail}${NEWLINE}`);
  }
  process.stdout.write(`${summaryLine(outcome)}${NEWLINE}`);
  process.exitCode = outcome.failures.length === 0 && !outcome.receipt?.error ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();

export {
  FAST_STATIC_RECEIPT_ENV, FAST_STATIC_RECEIPT_SCHEMA,
  GLOBAL_FAST_STATIC_CHECKS, STATIC_AUDIT_RECEIPT_MACHINERY_PATHS,
  buildFastStaticReceipt, describeRange, rangeWarnings,
  runFastStatic, summaryLine, verifyFastStaticReceipt,
};
