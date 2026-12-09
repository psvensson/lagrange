#!/usr/bin/env node

/**
 * Fail-slow aggregate runner for the static audit corpus.
 *
 * The previous `a && b && c && ...` npm chain surfaced ONE failure per
 * full gate cycle - the 2026-08-04 retrospective paid five ~15-minute
 * push cycles to discover five independent audit failures serially.
 * This runner executes every audit, reports EVERY failure in one pass,
 * and exits non-zero if any failed, so a red gate enumerates the whole
 * remaining work list at once.
 *
 * The audit list mirrors test:static:postpush; `--fast-fail` restores
 * the old behavior for callers that want the first failure only, and
 * `--chain "<npm run a && npm run b ...>"` runs an explicit chain with
 * bounded concurrency while preserving deterministic output order.
 */

import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import Ajv from 'ajv';
import {
  changedRecords,
  resolvedCheckBaseCommit,
  resolvedCheckRange,
  semanticPaths,
} from './changed-paths.js';
import {
  PACKAGE_MANIFEST_PATH,
  RANGE_SOURCE,
} from './change-selection-constants.js';
import {verifyFastStaticReceipt} from '../check-fast-static.js';
import process from 'node:process';

// Module-load intrinsic captures (adversarial-js-intrinsics guideline).
const arrayFill = Function.call.bind(Array.prototype.fill);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayIndexOf = Function.call.bind(Array.prototype.indexOf);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySome = Function.call.bind(Array.prototype.some);
const arrayEvery = Function.call.bind(Array.prototype.every);
const arrayPush = Function.call.bind(Array.prototype.push);
const arrayShift = Function.call.bind(Array.prototype.shift);
const stringEndsWith = Function.call.bind(String.prototype.endsWith);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringSlice = Function.call.bind(String.prototype.slice);
const stringMatchAll = Function.call.bind(String.prototype.matchAll);
const arrayFilter = Function.call.bind(Array.prototype.filter);

const REPOSITORY_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const NPM_BINARY = 'npm';
const NPM_RUN_ARGUMENTS = Object.freeze(['run', '-s']);
const FAST_FAIL_FLAG = '--fast-fail';
const CHAIN_FLAG = '--chain';
const VERIFIED_RECEIPT_FLAG = '--verified-receipt';
const FLAG_PREFIX = '--';
const CHAIN_SCRIPT_PATTERN = /npm run (?:-s )?([A-Za-z0-9:_-]+)/gu;
const MAXIMUM_PARALLEL_AUDITS = 8;
const MAXIMUM_HEAVY_PARALLEL_AUDITS = 4;
const SERIAL_PARALLEL_AUDITS = 1;
const PIPE_STREAM_MODE = 'pipe';
const IGNORE_STREAM_MODE = 'ignore';
const STREAM_MODES = Object.freeze([
  IGNORE_STREAM_MODE,
  PIPE_STREAM_MODE,
  PIPE_STREAM_MODE,
]);
const DATA_EVENT = 'data';
const CLOSE_EVENT = 'close';
const ERROR_EVENT = 'error';
const UTF_EIGHT_ENCODING = 'utf8';
const EMPTY_OUTPUT = '';
const NEWLINE = '\n';
const STATUS_LABEL = Object.freeze({
  FAIL: 'FAIL',
  PASS: 'PASS',
  REUSED: 'REUSED',
  SKIPPED: 'SKIPPED',
});
const SUMMARY_HEADER = '\nstatic-audits summary:\n';
const FAILURE_TAIL =
  'every failure above is independently fixable before the next run\n';
const RECEIPT_MSG = Object.freeze({
  REFUSAL_PREFIX: 'static-audits: refusing --verified-receipt ',
  MISSING_PATH: '(--verified-receipt requires a receipt file path)',
  MISSING_BASE: '(LAGRANGE_CHECK_BASE or publication merge-base is required)',
  MISSING_SCRIPTS: '(package.json scripts table is missing or unreadable)',
  NOTICE_PREFIX: 'static-audits: NOTICE refusing fast-static receipt reuse (',
  NOTICE_MIDDLE: '): ',
  NOTICE_TAIL: '; executing all ',
  LIVE_SUFFIX: ' audits live\n',
  REUSED_REASON: ' (verified fast-static receipt)\n',
});

// Which audits this run owes, from the obligations registry: an audit whose
// declared inputs the pushed range did not touch proves the same bytes it
// proved last time (gate-work-consolidation). With no range to compare
// against, every audit runs - an unknown range is not an unchanged tree.
// Canonical static audit ordering in proof-obligations.json preserves
// 'audit:impact-contracts' before 'audit:shards' and runs serialFirst
// obligations ('steering:check') before launching parallel workers.
const PROOF_OBLIGATIONS_PATH = 'test/manifests/proof-obligations.json';
const PROOF_OBLIGATIONS_SCHEMA_ID = 'lagrange.proof-obligations.v1';
const PROOF_OBLIGATIONS_REGISTRY_ID = 'proof-obligations';
const PROOF_OBLIGATIONS_SCHEMA_VERSION = 1;
const JSON_SCHEMA_OBJECT_TYPE = 'object';
const JSON_SCHEMA_ARRAY_TYPE = 'array';
const JSON_SCHEMA_STRING_TYPE = 'string';
const JSON_SCHEMA_BOOLEAN_TYPE = 'boolean';
const JSON_SCHEMA_INTEGER_TYPE = 'integer';
const INVALID_PROOF_OBLIGATIONS_ERROR =
  'Invalid proof-obligations registry schema';
const NON_EMPTY_STRING_SCHEMA = Object.freeze({
  type: JSON_SCHEMA_STRING_TYPE,
  minLength: 1,
});
const SUBTASK_RECORD_SCHEMA = Object.freeze({
  type: JSON_SCHEMA_OBJECT_TYPE,
  additionalProperties: false,
  required: Object.freeze(['scriptName', 'extraArguments', 'priority']),
  properties: Object.freeze({
    scriptName: NON_EMPTY_STRING_SCHEMA,
    extraArguments: Object.freeze({
      type: JSON_SCHEMA_ARRAY_TYPE,
      items: NON_EMPTY_STRING_SCHEMA,
    }),
    priority: Object.freeze({type: JSON_SCHEMA_BOOLEAN_TYPE}),
  }),
});
const OBLIGATION_RECORD_SCHEMA = Object.freeze({
  type: JSON_SCHEMA_OBJECT_TYPE,
  additionalProperties: false,
  required: Object.freeze(['id', 'command', 'inputs']),
  properties: Object.freeze({
    id: NON_EMPTY_STRING_SCHEMA,
    command: NON_EMPTY_STRING_SCHEMA,
    scriptName: NON_EMPTY_STRING_SCHEMA,
    staticAudit: Object.freeze({type: JSON_SCHEMA_BOOLEAN_TYPE}),
    priority: Object.freeze({type: JSON_SCHEMA_BOOLEAN_TYPE}),
    serialFirst: Object.freeze({type: JSON_SCHEMA_BOOLEAN_TYPE}),
    wholeTree: Object.freeze({type: JSON_SCHEMA_BOOLEAN_TYPE}),
    inputs: Object.freeze({
      type: JSON_SCHEMA_ARRAY_TYPE,
      minItems: 1,
      items: NON_EMPTY_STRING_SCHEMA,
    }),
    subtasks: Object.freeze({
      type: JSON_SCHEMA_ARRAY_TYPE,
      minItems: 1,
      items: SUBTASK_RECORD_SCHEMA,
    }),
  }),
});
const PROOF_OBLIGATIONS_JSON_SCHEMA = Object.freeze({
  $id: PROOF_OBLIGATIONS_SCHEMA_ID,
  type: JSON_SCHEMA_OBJECT_TYPE,
  additionalProperties: false,
  required: Object.freeze(['schemaVersion', 'id', 'contract', 'obligations']),
  properties: Object.freeze({
    schemaVersion: Object.freeze({
      type: JSON_SCHEMA_INTEGER_TYPE,
      const: PROOF_OBLIGATIONS_SCHEMA_VERSION,
    }),
    id: Object.freeze({
      type: JSON_SCHEMA_STRING_TYPE,
      const: PROOF_OBLIGATIONS_REGISTRY_ID,
    }),
    contract: NON_EMPTY_STRING_SCHEMA,
    obligations: Object.freeze({
      type: JSON_SCHEMA_ARRAY_TYPE,
      minItems: 1,
      items: OBLIGATION_RECORD_SCHEMA,
    }),
  }),
});
const ajv = new Ajv({allErrors: true, strict: true});
const validateProofObligationsSchema = ajv.compile(PROOF_OBLIGATIONS_JSON_SCHEMA);
const NPM_RUN_PREFIX = 'npm run ';
const PATTERN_SUFFIX = '/**';
const SKIP_LABEL = STATUS_LABEL.SKIPPED;
const SKIP_REASON = ' (no declared input changed in ';
const SKIP_REASON_TAIL = ')\n';

function freezeSubtaskRecord(subtask) {
  return Object.freeze({
    extraArguments: Object.freeze([...subtask.extraArguments]),
    priority: subtask.priority === true,
    scriptName: subtask.scriptName,
  });
}

function deriveStaticAuditConfiguration(registry) {
  const staticAuditScripts = [];
  const priorityAuditScripts = [];
  const serialFirstAuditScripts = [];
  const compositeSubtasks = Object.create(null);
  for (const obligation of registry.obligations) {
    const scriptName = obligation.scriptName;
    if (typeof scriptName !== 'string') continue;
    if (obligation.staticAudit === true) {
      arrayPush(staticAuditScripts, scriptName);
    }
    if (obligation.priority === true) {
      arrayPush(priorityAuditScripts, scriptName);
    }
    if (obligation.serialFirst === true) {
      arrayPush(serialFirstAuditScripts, scriptName);
    }
    if (Array.isArray(obligation.subtasks)) {
      compositeSubtasks[scriptName] = Object.freeze(
        arrayMap(obligation.subtasks, freezeSubtaskRecord),
      );
    }
  }
  return Object.freeze({
    compositeSubtasks: Object.freeze(compositeSubtasks),
    priorityAuditScripts: Object.freeze(priorityAuditScripts),
    registry,
    serialFirstAuditScripts: Object.freeze(serialFirstAuditScripts),
    staticAuditScripts: Object.freeze(staticAuditScripts),
  });
}

function loadProofObligationsRegistry(root = REPOSITORY_ROOT) {
  const registryPath = path.join(root, PROOF_OBLIGATIONS_PATH);
  const registry = JSON.parse(fs.readFileSync(registryPath, UTF_EIGHT_ENCODING));
  if (!validateProofObligationsSchema(registry)) {
    throw new Error(INVALID_PROOF_OBLIGATIONS_ERROR);
  }
  return deriveStaticAuditConfiguration(registry);
}

const DEFAULT_AUDIT_CONFIGURATION = loadProofObligationsRegistry();
const COMPOSITE_SUBTASKS = DEFAULT_AUDIT_CONFIGURATION.compositeSubtasks;
const PRIORITY_AUDIT_SCRIPTS = DEFAULT_AUDIT_CONFIGURATION.priorityAuditScripts;
const SERIAL_FIRST_AUDIT_SCRIPTS =
  DEFAULT_AUDIT_CONFIGURATION.serialFirstAuditScripts;
const STATIC_AUDIT_SCRIPTS = DEFAULT_AUDIT_CONFIGURATION.staticAuditScripts;

function isValidObligationRecord(obligation) {
  if (typeof obligation.command !== 'string') return false;
  return Array.isArray(obligation.inputs);
}

function obligationInputs(root) {
  try {
    const registry = JSON.parse(
      fs.readFileSync(
        path.join(root, PROOF_OBLIGATIONS_PATH),
        UTF_EIGHT_ENCODING,
      ),
    );
    const byCommand = new Map();
    for (const obligation of registry.obligations || []) {
      if (isValidObligationRecord(obligation)) {
        byCommand.set(obligation.command, {
          inputs: obligation.inputs,
          wholeTree: obligation.wholeTree === true,
        });
      }
    }
    return byCommand;
  } catch {
    return new Map();
  }
}

function inputMatches(pattern, changedPath) {
  return stringEndsWith(pattern, PATTERN_SUFFIX) ?
    stringStartsWith(changedPath,
      stringSlice(pattern, 0, -PATTERN_SUFFIX.length + 1)) :
    changedPath === pattern;
}

function hasMissingAuditContext(obligation, changedPaths) {
  if (changedPaths === null) return true;
  return !obligation;
}

// A check whose scope IS the tree - a grep over every tracked file - has no
// input list that could be complete, so it declares itself whole-tree and is
// always owed. Anything else is owed when one of its declared inputs changed.
function auditIsOwed(obligation, changedPaths) {
  if (hasMissingAuditContext(obligation, changedPaths)) return true;
  if (obligation.wholeTree === true) return true;
  return arraySome(obligation.inputs, (pattern) =>
    arraySome(changedPaths, (changedPath) => inputMatches(pattern, changedPath)));
}

function hasNoChangedPaths(changedPaths) {
  if (changedPaths === null) return true;
  return changedPaths.length === 0;
}

// Skipping is admissible only when the registry can account for EVERY path
// the range changed. An empty range is not evidence of an unchanged tree (a
// stale base names one), and a path no obligation declares is territory the
// registry cannot speak for, so both run everything. Under-running is the
// failure this registry must never cause; over-running only costs minutes.
function skippingIsAdmissible(changedPaths, inputsByCommand) {
  if (hasNoChangedPaths(changedPaths)) return false;
  const declared = [];
  for (const obligation of inputsByCommand.values()) {
    for (const pattern of obligation.inputs) appendPattern(declared, pattern);
  }
  return arrayEvery(changedPaths, (changedPath) =>
    arraySome(declared, (pattern) => inputMatches(pattern, changedPath)));
}

function appendPattern(patterns, pattern) {
  if (!arrayIncludes(patterns, pattern)) arrayPush(patterns, pattern);
}

function isUnboundedRange(range) {
  if (range.source === RANGE_SOURCE.WORKTREE) return true;
  return !range.base;
}

// The changed paths of the range this gate is proving, or null when there is
// no committed range to read.
function rangeChangedPaths(root) {
  const range = resolvedCheckRange(null, process.env, root);
  if (isUnboundedRange(range)) return null;
  return semanticPaths(changedRecords({root, base: range.base}));
}

function resolveChainScripts(argv) {
  const flagIndex = arrayIndexOf(argv, CHAIN_FLAG);
  if (flagIndex < 0) return null;
  const chainText = String(argv[flagIndex + 1] || EMPTY_OUTPUT);
  const scripts = [];
  for (const match of stringMatchAll(chainText, CHAIN_SCRIPT_PATTERN)) {
    arrayPush(scripts, match[1]);
  }
  return scripts;
}

function resolveVerifiedReceiptFlag(argv) {
  const flagIndex = arrayIndexOf(argv, VERIFIED_RECEIPT_FLAG);
  if (flagIndex < 0) return {path: null, present: false};
  const value = argv[flagIndex + 1];
  if (typeof value !== 'string' || value.length === 0 ||
      stringStartsWith(value, FLAG_PREFIX)) {
    return {path: null, present: true};
  }
  return {path: value, present: true};
}

function readRepositoryPackageScripts(root) {
  try {
    const raw = fs.readFileSync(
      path.join(root, PACKAGE_MANIFEST_PATH), UTF_EIGHT_ENCODING);
    const manifest = JSON.parse(raw);
    if (!manifest || typeof manifest.scripts !== 'object' ||
        manifest.scripts === null || Array.isArray(manifest.scripts)) {
      return null;
    }
    return manifest.scripts;
  } catch {
    return null;
  }
}

function resolveReceiptContext(flag, root) {
  if (!flag.path) {
    return {message: `${RECEIPT_MSG.REFUSAL_PREFIX}${RECEIPT_MSG.MISSING_PATH}`, ok: false};
  }
  let expectedCheckBase;
  try {
    expectedCheckBase = resolvedCheckBaseCommit(null, process.env, root);
  } catch (error) {
    return {message: `${RECEIPT_MSG.REFUSAL_PREFIX}${error.message}`, ok: false};
  }
  if (!expectedCheckBase) {
    return {message: `${RECEIPT_MSG.REFUSAL_PREFIX}${RECEIPT_MSG.MISSING_BASE}`, ok: false};
  }
  const packageScripts = readRepositoryPackageScripts(root);
  if (!packageScripts) {
    return {message: `${RECEIPT_MSG.REFUSAL_PREFIX}${RECEIPT_MSG.MISSING_SCRIPTS}`, ok: false};
  }
  return {expectedCheckBase, ok: true, packageScripts, receiptPath: flag.path};
}

function evaluateVerifiedReceipt(argv, root, totalScriptCount) {
  const flag = resolveVerifiedReceiptFlag(argv);
  if (!flag.present) return {ok: true, reusedScripts: new Set()};
  const context = resolveReceiptContext(flag, root);
  if (!context.ok) return context;
  const verification = verifyFastStaticReceipt({
    cwd: root,
    expectedCheckBase: context.expectedCheckBase,
    packageScripts: context.packageScripts,
    receiptPath: context.receiptPath,
  });
  if (verification.selfAdmission === true) {
    process.stdout.write(
      `${RECEIPT_MSG.NOTICE_PREFIX}${verification.reason}${RECEIPT_MSG.NOTICE_MIDDLE}` +
      `${verification.detail}${RECEIPT_MSG.NOTICE_TAIL}${totalScriptCount}` +
      `${RECEIPT_MSG.LIVE_SUFFIX}`,
    );
    return {ok: true, reusedScripts: new Set()};
  }
  if (!verification.ok) {
    return {
      message: `${RECEIPT_MSG.REFUSAL_PREFIX}(${verification.reason}): ${verification.detail}`,
      ok: false,
    };
  }
  return {ok: true, reusedScripts: new Set(verification.verifiedScripts)};
}

function runLeafAudit(scriptName, extraArguments = []) {
  return new Promise((resolve) => {
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const child = spawn(
      NPM_BINARY,
      [...NPM_RUN_ARGUMENTS, scriptName, ...extraArguments],
      {stdio: STREAM_MODES},
    );
    let output = EMPTY_OUTPUT;
    let settled = false;
    function finish(exitCode) {
      if (settled) return;
      settled = true;
      const finishedAtMs = Date.now();
      resolve({
        durationMs: Math.max(0, finishedAtMs - startedAtMs),
        exitCode,
        finishedAt: new Date(finishedAtMs).toISOString(),
        output,
        scriptName,
        startedAt,
      });
    }
    child.stdout.on(DATA_EVENT, (chunk) => {
      output += String(chunk);
    });
    child.stderr.on(DATA_EVENT, (chunk) => {
      output += String(chunk);
    });
    child.on(ERROR_EVENT, (err) => {
      output += `${String(err)}${NEWLINE}`;
      finish(1);
    });
    child.on(CLOSE_EVENT, (code) => {
      finish(code ?? 1);
    });
  });
}

function flushAuditOutput(result) {
  if (result.output.length > 0) {
    process.stdout.write(result.output);
  }
}

function shouldSkipAudit(maySkip, obligation, changedPaths) {
  if (!maySkip) return false;
  return !auditIsOwed(obligation, changedPaths);
}

function selectOwedAudits(
  scripts, maySkip, inputsByCommand, changedPaths, reusedScripts = new Set(),
) {
  const owed = [];
  const reused = [];
  const skipped = [];
  for (const scriptName of scripts) {
    const obligation = inputsByCommand.get(`${NPM_RUN_PREFIX}${scriptName}`);
    if (shouldSkipAudit(maySkip, obligation, changedPaths)) {
      arrayPush(skipped, scriptName);
    } else if (reusedScripts.has(scriptName)) {
      arrayPush(reused, scriptName);
    } else {
      arrayPush(owed, scriptName);
    }
  }
  return {owed, reused, skipped};
}

function expandAuditTasks(owed) {
  const heavy = [];
  const regular = [];
  const taskCounts = arrayFill(new Array(owed.length), 0);
  for (let parentIndex = 0; parentIndex < owed.length; parentIndex += 1) {
    const scriptName = owed[parentIndex];
    if (arrayIncludes(SERIAL_FIRST_AUDIT_SCRIPTS, scriptName)) continue;
    const subtasks = COMPOSITE_SUBTASKS[scriptName];
    if (subtasks) {
      taskCounts[parentIndex] = subtasks.length;
      for (let subIndex = 0; subIndex < subtasks.length; subIndex += 1) {
        const sub = subtasks[subIndex];
        const task = {
          extraArguments: sub.extraArguments,
          parentIndex,
          scriptName: sub.scriptName,
          subIndex,
        };
        if (sub.priority) arrayPush(heavy, task);
        else arrayPush(regular, task);
      }
    } else {
      taskCounts[parentIndex] = 1;
      const task = {
        extraArguments: [],
        parentIndex,
        scriptName,
        subIndex: 0,
      };
      if (arrayIncludes(PRIORITY_AUDIT_SCRIPTS, scriptName)) {
        arrayPush(heavy, task);
      } else {
        arrayPush(regular, task);
      }
    }
  }
  return {heavy, regular, taskCounts};
}

function hasEmptySubResults(subResults) {
  if (!subResults) return true;
  return subResults.length === 0;
}

function mergeSubTiming(subResults) {
  let minStart = Infinity;
  let maxFinish = 0;
  for (const sub of subResults) {
    const startMs = Date.parse(sub.startedAt);
    const finishMs = Date.parse(sub.finishedAt);
    if (Number.isFinite(startMs) && startMs < minStart) minStart = startMs;
    if (Number.isFinite(finishMs) && finishMs > maxFinish) maxFinish = finishMs;
  }
  if (!Number.isFinite(minStart)) {
    return {durationMs: 0, finishedAt: null, startedAt: null};
  }
  return {
    durationMs: subResults.length === 1 ?
      subResults[0].durationMs :
      Math.max(0, maxFinish - minStart),
    finishedAt: new Date(maxFinish).toISOString(),
    startedAt: new Date(minStart).toISOString(),
  };
}

function combineParentResult(scriptName, subResults) {
  if (hasEmptySubResults(subResults)) return null;
  let exitCode = 0;
  let output = EMPTY_OUTPUT;
  for (const sub of subResults) {
    if (!sub) return null;
    output += sub.output;
    if (sub.exitCode !== 0) exitCode = sub.exitCode;
  }
  const timing = mergeSubTiming(subResults);
  return {...timing, exitCode, output, scriptName};
}

function shouldAbortFastFail(fastFail, result) {
  if (!fastFail) return false;
  return result.exitCode !== 0;
}

function shouldTakeHeavyTask(heavy, isHeavyWorker) {
  if (!isHeavyWorker) return false;
  return heavy.length > 0;
}

function nextTaskForWorker(heavy, regular, isHeavyWorker) {
  if (shouldTakeHeavyTask(heavy, isHeavyWorker)) {
    return arrayShift(heavy);
  }
  return arrayShift(regular);
}

async function runSerialFirstAudits(owed, subResultsByParent, fastFail) {
  for (const serialScript of SERIAL_FIRST_AUDIT_SCRIPTS) {
    const serialIndex = arrayIndexOf(owed, serialScript);
    if (serialIndex < 0) continue;
    const serialResult = await runLeafAudit(serialScript);
    subResultsByParent[serialIndex] = [serialResult];
    if (shouldAbortFastFail(fastFail, serialResult)) {
      flushAuditOutput(serialResult);
      return [serialResult];
    }
  }
  return null;
}

async function executeOwedAudits(owed, fastFail) {
  const {heavy, regular, taskCounts} = expandAuditTasks(owed);
  const subResultsByParent = arrayMap(
    taskCounts,
    (count) => new Array(count),
  );
  const abortedSerialResult = await runSerialFirstAudits(
    owed,
    subResultsByParent,
    fastFail,
  );
  if (abortedSerialResult) {
    return abortedSerialResult;
  }
  const totalTasks = heavy.length + regular.length;
  const workerLimit = fastFail ?
    SERIAL_PARALLEL_AUDITS :
    Math.min(MAXIMUM_PARALLEL_AUDITS, totalTasks);
  let aborted = false;
  async function runWorker(isHeavyWorker) {
    while (!aborted) {
      const task = nextTaskForWorker(heavy, regular, isHeavyWorker);
      if (!task) return;
      const result = await runLeafAudit(task.scriptName, task.extraArguments);
      subResultsByParent[task.parentIndex][task.subIndex] = result;
      if (shouldAbortFastFail(fastFail, result)) {
        aborted = true;
        return;
      }
    }
  }
  const workers = [];
  for (let index = 0; index < workerLimit; index += 1) {
    arrayPush(workers, runWorker(index < MAXIMUM_HEAVY_PARALLEL_AUDITS));
  }
  await Promise.all(workers);
  const completed = [];
  for (let index = 0; index < owed.length; index += 1) {
    const combined = combineParentResult(
      owed[index],
      subResultsByParent[index],
    );
    if (combined) {
      flushAuditOutput(combined);
      arrayPush(completed, combined);
    }
  }
  return completed;
}

function writeSummaryFooter(failures, results, reused, skipped) {
  if (failures.length > 0) {
    if (reused.length > 0) {
      process.stdout.write(
        `static-audits: ${failures.length}/${results.length} executed audits ` +
        `FAILED (${reused.length} reused, ${skipped.length} skipped) - ` +
        FAILURE_TAIL);
    } else {
      process.stdout.write(
        `static-audits: ${failures.length}/${results.length} audits FAILED - ` +
          FAILURE_TAIL);
    }
    process.exit(1);
  }
  if (reused.length > 0) {
    process.stdout.write(
      `static-audits: all ${results.length + reused.length} audits satisfied ` +
      `(${results.length} passed, ${reused.length} reused, ` +
      `${skipped.length} skipped)\n`);
    return;
  }
  process.stdout.write(
    `static-audits: all ${results.length} audits passed\n`);
}

function writeSummary(skipped, results, changedPaths, reused = []) {
  const failures = arrayFilter(
    results, (result) => result.exitCode !== 0);
  process.stdout.write(SUMMARY_HEADER);
  for (const scriptName of skipped) {
    process.stdout.write(`  ${SKIP_LABEL}  ${scriptName}${SKIP_REASON}` +
      `${changedPaths ? changedPaths.length : 0} changed path(s)` +
      SKIP_REASON_TAIL);
  }
  for (const scriptName of reused) {
    process.stdout.write(
      `  ${STATUS_LABEL.REUSED}  ${scriptName}${RECEIPT_MSG.REUSED_REASON}`);
  }
  for (const result of results) {
    const label = result.exitCode === 0 ?
      STATUS_LABEL.PASS :
      STATUS_LABEL.FAIL;
    process.stdout.write(`  ${label}  ${result.scriptName}\n`);
  }
  writeSummaryFooter(failures, results, reused, skipped);
}

async function main() {
  const fastFail = arrayIncludes(process.argv, FAST_FAIL_FLAG);
  const chainScripts = resolveChainScripts(process.argv);
  const root = process.cwd();
  const changedPaths = chainScripts ? null : rangeChangedPaths(root);
  const inputsByCommand = chainScripts ? new Map() : obligationInputs(root);
  const maySkip = chainScripts ?
    false :
    skippingIsAdmissible(changedPaths, inputsByCommand);
  const scripts = chainScripts || STATIC_AUDIT_SCRIPTS;
  const receiptDecision = evaluateVerifiedReceipt(process.argv, root, scripts.length);
  if (!receiptDecision.ok) {
    process.stderr.write(`${receiptDecision.message}${NEWLINE}`);
    process.exit(1);
  }
  const {owed, reused, skipped} = selectOwedAudits(
    scripts, maySkip, inputsByCommand, changedPaths, receiptDecision.reusedScripts,
  );
  const results = await executeOwedAudits(owed, fastFail);
  writeSummary(skipped, results, changedPaths, reused);
}

// Only when run as a command: the skip decision above is imported by its
// witness, and an import must not run twenty-two audits.
// Both sides realpathed: Node realpaths import.meta.url but leaves argv[1] as
// typed, so an absolute symlinked invocation path would otherwise make this
// command exit 0 having run nothing.
function isDirectInvocation() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) ===
      fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  main().catch((err) => {
    process.stderr.write(`${String(err)}${NEWLINE}`);
    process.exit(1);
  });
}

// Exported for the witness that proves the skip decision: a registry nothing
// can test is a registry nobody should trust.
export {
  COMPOSITE_SUBTASKS,
  PRIORITY_AUDIT_SCRIPTS,
  PROOF_OBLIGATIONS_JSON_SCHEMA,
  SERIAL_FIRST_AUDIT_SCRIPTS,
  STATIC_AUDIT_SCRIPTS,
  auditIsOwed,
  inputMatches,
  loadProofObligationsRegistry,
  skippingIsAdmissible,
  validateProofObligationsSchema,
};
