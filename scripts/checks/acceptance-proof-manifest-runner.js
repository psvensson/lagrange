import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {describeCheckout} from '../test-execution-report.js';
import {
  classifyCommandDiagnostic,
  effectiveDrainReserve,
  executeCommandWithAlignedDeadline,
  parsePositiveIntEnv,
} from './acceptance-command-deadline.js';
import {
  ACCEPTANCE_MANIFEST_SCHEMA_VERSION,
  ACCEPTANCE_PROOF,
  DEFAULT_ACCEPTANCE_MANIFEST,
} from './acceptance-proof-manifest-constants.js';
import {
  HEADROOM,
  THERMAL_REFUSAL_EXIT,
  formatThermalOutcome,
  readThermalHeadroom,
  waitForThermalHeadroom,
} from './wait-for-thermal-headroom.js';
import {
  FLEET_REFUSAL_CODE,
  FLEET_SESSION_CACHE_ENV,
  FleetOnlyRefusalError,
  isFleetOnlyMode,
} from '../lab/fleet-policy.js';
import {
  isFleetDirectManifestCommand,
  manifestCommandRequirements,
  runManifestCommandOnFleet,
} from '../lab/fleet-gate-dispatch.js';
import {selectEligibleWorkers} from '../lab/fleet-job-runner.js';
import {prepareFleetSessionCached} from '../lab/worker-preparation.js';
import {resolvedCheckRange} from './changed-paths.js';

export {
  ACCEPTANCE_MANIFEST_SCHEMA_VERSION,
  DEFAULT_ACCEPTANCE_MANIFEST,
  classifyCommandDiagnostic,
  executeCommandWithAlignedDeadline,
};

const CAPTURED_OUTPUT = 'captured-output';
const EXTERNAL_ARTIFACT = 'external';
const ARTIFACT_MODES = Object.freeze([CAPTURED_OUTPUT, EXTERNAL_ARTIFACT]);
const FORBIDDEN_SHELL_EXECUTABLES = Object.freeze([
  'bash', 'cmd', 'cmd.exe', 'dash', 'fish', 'ksh', 'powershell', 'pwsh', 'sh', 'zsh',
]);
const MAX_TIMEOUT_MS = 60 * 60 * 1000;
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const NO_COMMAND_FAILURE_REASONS = Object.freeze([]);
const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySome = Function.call.bind(Array.prototype.some);
const ARTIFACT_NOT_PRODUCED_PREFIX =
  'required artifact is stale or was not produced or updated: ';
const NEWLINE = '\n';
const MIN_EFFECTIVE_TIMEOUT_MS = 1;
const LIST_SEPARATOR = ', ';
const VALIDATION_LABEL = 'validation';
const INVALID_MANIFEST_REASON = 'invalid-manifest';
const NO_TERMINATION_REASON = null;
const FLEET_SELF_DISPATCH_COMMANDS = Object.freeze(new Set([
  'static-analysis-postpush', 'static-analysis', 'change-proof', 'fast-tests',
]));
const FLEET_PRIVATE_TMP_COMMANDS = Object.freeze(new Set(['change-proof', 'fast-tests']));
const FLEET_PREFLIGHT_TEXT = Object.freeze({
  UNKNOWN_CMD: 'command is not whitelisted for fleet-only execution',
  NO_WORKERS: 'no eligible measured fleet worker available for manifest execution',
  NO_PRIVATE_TMP: 'no measured fleet worker provides private /tmp ownership',
  PREFLIGHT_FAILED: 'manifest preflight failed before Command 1: ',
  SESSION_DIR_PREFIX: 'lagrange-manifest-session-',
  SESSION_FILE: 'session-cache.json',
  REASON_SEP: '; ',
});

function sha256(value) {
  return createHash(ACCEPTANCE_PROOF.HASH_ALGORITHM).update(value)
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
  if (!environment || typeof environment !== 'object' || Array.isArray(environment)) return false;
  if (typeof environment.inherit !== 'boolean') return false;
  if (!environment.set || typeof environment.set !== 'object' || Array.isArray(environment.set)) {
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
  if (!resolved || !fs.existsSync(resolved.absolute) || !fs.statSync(resolved.absolute).isFile()) {
    return {path: artifactPath || null, exists: false, size: null, mtimeMs: null, sha256: null};
  }
  const content = fs.readFileSync(resolved.absolute);
  const stat = fs.statSync(resolved.absolute);
  return {
    path: resolved.relative, exists: true, size: content.length,
    mtimeMs: stat.mtimeMs, sha256: sha256(content),
  };
}

function commandEnvironment(manifestEnvironment) {
  const base = manifestEnvironment.inherit ? {...process.env} : {};
  return {...base, ...manifestEnvironment.set};
}

function defaultExecute(command, options) {
  const timeout = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ?
    options.timeoutMs : command.timeoutMs;
  return spawnSync(command.executable, command.argv, {
    cwd: options.root,
    env: options.env,
    encoding: ACCEPTANCE_PROOF.TEXT_ENCODING,
    timeout,
    maxBuffer: MAX_BUFFER_BYTES,
  });
}

function captureCommandOutput(root, command, execution, startedAt) {
  const resolved = rootRelativePath(root, command.requiredArtifact.path);
  if (!resolved) return;
  const checkout = describeCheckout(root);
  fs.mkdirSync(path.dirname(resolved.absolute), {recursive: true});
  fs.writeFileSync(resolved.absolute, JSON.stringify({
    schemaVersion: 1,
    commandId: command.id,
    startedAt,
    finishedAt: new Date().toISOString(),
    checkout: {head: checkout.head, tree: checkout.tree, clean: checkout.clean},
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

function finalizeManifestCommandResult({
  root, manifestPath, manifestSha256, command, execution, beforeIdentity, startedAt,
}) {
  if (command.requiredArtifact.mode === CAPTURED_OUTPUT) {
    try {
      captureCommandOutput(root, command, execution, startedAt);
    } catch (error) {
      execution = {...execution, error: execution.error || error};
    }
  }
  const identity = acceptanceArtifactIdentity(root, command.requiredArtifact.path);
  const reasons = commandFailureReasons(command, execution, beforeIdentity, identity);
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
    ...(passed ? {} : {diagnosticClass: classifyCommandDiagnostic(execution)}),
    artifactBeforeIdentity: beforeIdentity,
    artifactIdentity: identity,
  };
}

function buildCommandRunContext({root, command, env, now, deadlineAtMs, drainReserveMs}) {
  const artifactPath = rootRelativePath(root, command.requiredArtifact.path);
  const beforeIdentity = acceptanceArtifactIdentity(root, command.requiredArtifact.path);
  if (command.requiredArtifact.mode === CAPTURED_OUTPUT && artifactPath) {
    fs.rmSync(artifactPath.absolute, {force: true});
    fs.rmSync(`${artifactPath.absolute}${ACCEPTANCE_PROOF.CAPTURED_STDOUT_SUFFIX}`, {force: true});
  }
  const startedAtMs = now();
  const startedAt = new Date(startedAtMs).toISOString();
  const reserveMs = effectiveDrainReserve(command.timeoutMs, drainReserveMs);
  const commandDeadlineAtMs = deadlineAtMs !== null ?
    Math.min(deadlineAtMs, startedAtMs + command.timeoutMs) :
    startedAtMs + command.timeoutMs;
  const timeoutMs = Math.max(MIN_EFFECTIVE_TIMEOUT_MS, commandDeadlineAtMs - startedAtMs);
  const alignedEnv = {
    ...env,
    [ACCEPTANCE_PROOF.PARENT_DEADLINE_AT_MS_ENV]: String(commandDeadlineAtMs),
    [ACCEPTANCE_PROOF.DRAIN_RESERVE_MS_ENV]: String(reserveMs),
  };
  return {beforeIdentity, startedAt, timeoutMs, commandDeadlineAtMs, reserveMs, alignedEnv};
}

function executeManifestCommand({
  root, manifestPath, manifestSha256, command, env, execute,
  now, deadlineAtMs, drainReserveMs,
}) {
  const ctx = buildCommandRunContext({root, command, env, now, deadlineAtMs, drainReserveMs});
  let execution;
  try {
    execution = execute(command, {
      root,
      env: ctx.alignedEnv,
      timeoutMs: ctx.timeoutMs,
      deadlineAtMs: ctx.commandDeadlineAtMs,
      drainReserveMs: ctx.reserveMs,
    });
  } catch (error) {
    execution = {status: null, signal: null, stdout: '', stderr: '', error};
  }
  return finalizeManifestCommandResult({
    root, manifestPath, manifestSha256, command, execution,
    beforeIdentity: ctx.beforeIdentity, startedAt: ctx.startedAt,
  });
}

async function executeManifestCommandAsync({
  root, manifestPath, manifestSha256, command, env, execute,
  now, deadlineAtMs, drainReserveMs, terminateGraceMs,
}) {
  const ctx = buildCommandRunContext({root, command, env, now, deadlineAtMs, drainReserveMs});
  let execution;
  try {
    execution = await execute(command, {
      root,
      env: ctx.alignedEnv,
      timeoutMs: ctx.timeoutMs,
      deadlineAtMs: ctx.commandDeadlineAtMs,
      drainReserveMs: ctx.reserveMs,
      terminateGraceMs,
    });
  } catch (error) {
    execution = {status: null, signal: null, stdout: '', stderr: '', error};
  }
  return finalizeManifestCommandResult({
    root, manifestPath, manifestSha256, command, execution,
    beforeIdentity: ctx.beforeIdentity, startedAt: ctx.startedAt,
  });
}

function defaultWaitForThermal(cmdEnv) {
  const result = waitForThermalHeadroom({
    env: cmdEnv,
    read: () => readThermalHeadroom({preferSysfs: true}),
    log: (line) => process.stderr.write(`${line}${NEWLINE}`),
  });
  if (result.outcome === HEADROOM.EXHAUSTED) {
    process.stderr.write(`${formatThermalOutcome(result)}${NEWLINE}`);
  }
  return result;
}

function thermalRefusedCommand(command, thermalResult) {
  const timestamp = new Date().toISOString();
  return {
    id: command.id,
    status: ACCEPTANCE_PROOF.STATUS_FAIL,
    executable: command.executable,
    argv: command.argv,
    timeoutMs: command.timeoutMs,
    exitCode: THERMAL_REFUSAL_EXIT,
    signal: null,
    startedAt: timestamp,
    finishedAt: timestamp,
    reasons: [formatThermalOutcome(thermalResult)],
    diagnosticClass: ACCEPTANCE_PROOF.DIAGNOSTIC_CLASS.THERMAL_HOLD,
    artifactBeforeIdentity: null,
    artifactIdentity: null,
  };
}

function notRunCommand(command, reason = ACCEPTANCE_PROOF.PRIOR_COMMAND_FAILED,
  diagnosticClass = null) {
  return {
    id: command.id,
    status: ACCEPTANCE_PROOF.STATUS_NOT_RUN,
    reasons: [reason],
    ...(diagnosticClass ? {diagnosticClass} : {}),
    artifactIdentity: null,
  };
}

function commandSummary(commands) {
  return {
    total: commands.length,
    passed: commands.filter((command) =>
      command.status === ACCEPTANCE_PROOF.STATUS_PASS).length,
    failed: commands.filter((command) =>
      command.status === ACCEPTANCE_PROOF.STATUS_FAIL).length,
    notRun: commands.filter((command) =>
      command.status === ACCEPTANCE_PROOF.STATUS_NOT_RUN).length,
  };
}

function finalizeReportOutcome(report, {incomplete, terminationReason}) {
  report.summary = commandSummary(report.commands);
  report.passed = report.summary.total > 0 &&
    report.summary.passed === report.summary.total;
  report.incomplete = Boolean(incomplete);
  report.terminationReason = terminationReason ?? NO_TERMINATION_REASON;
  if (!report.passed) {
    const failedOrPending = arrayFilter(
      report.commands, (command) => command.status !== ACCEPTANCE_PROOF.STATUS_PASS,
    );
    const outstanding = arrayMap(failedOrPending, (command) => command.id);
    report.nextAction = incomplete ?
      `inspect retained progress and rerun outstanding command(s): ${arrayJoin(outstanding, LIST_SEPARATOR)}` :
      `inspect first failure (${outstanding[0] ?? VALIDATION_LABEL}) before retrying`;
  } else {
    report.nextAction = NO_TERMINATION_REASON;
  }
  return report;
}

function initAcceptanceReport(root, manifestPath, now) {
  const initial = manifestSnapshot(root, manifestPath);
  const validationProblems = initial.manifest ?
    validateAcceptanceManifest(initial.manifest) :
    [`manifest cannot be read: ${initial.error || manifestPath}`];
  const timestamp = new Date(now()).toISOString();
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
    summary: {total: 0, passed: 0, failed: 0, notRun: 0},
    passed: false,
    incomplete: false,
    terminationReason: null,
    nextAction: null,
  };
  return {initial, validationProblems, report};
}

function resolveDeadlineOptions(options, env) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const deadlineAtMs = Number.isFinite(options.deadlineAtMs) ?
    options.deadlineAtMs :
    parsePositiveIntEnv(env, ACCEPTANCE_PROOF.PARENT_DEADLINE_AT_MS_ENV);
  const drainReserveMs = Number.isFinite(options.drainReserveMs) ?
    options.drainReserveMs :
    (parsePositiveIntEnv(env, ACCEPTANCE_PROOF.DRAIN_RESERVE_MS_ENV) ??
      ACCEPTANCE_PROOF.DEFAULT_DRAIN_RESERVE_MS);
  const terminateGraceMs = Number.isFinite(options.terminateGraceMs) ?
    options.terminateGraceMs : ACCEPTANCE_PROOF.DEFAULT_TERMINATE_GRACE_MS;
  return {now, deadlineAtMs, drainReserveMs, terminateGraceMs};
}

function deadlineExhaustedFor(command, {now, deadlineAtMs, drainReserveMs}) {
  if (deadlineAtMs === null) return false;
  const reserveMs = effectiveDrainReserve(command.timeoutMs, drainReserveMs);
  return now() + reserveMs >= deadlineAtMs;
}

function isIncompleteDiagnostic(diagnosticClass) {
  return diagnosticClass === ACCEPTANCE_PROOF.DIAGNOSTIC_CLASS.DEADLINE_DRAIN ||
    diagnosticClass === ACCEPTANCE_PROOF.DIAGNOSTIC_CLASS.THERMAL_HOLD ||
    diagnosticClass === ACCEPTANCE_PROOF.DIAGNOSTIC_CLASS.LOCK_WAIT;
}

function deadlineStopDecision(command) {
  const diagnostic = ACCEPTANCE_PROOF.DIAGNOSTIC_CLASS.DEADLINE_DRAIN;
  return {
    stop: true, incomplete: true, terminationReason: diagnostic,
    stopReason: ACCEPTANCE_PROOF.DEADLINE_EXHAUSTED_REASON, stopClass: diagnostic,
    entry: notRunCommand(command, ACCEPTANCE_PROOF.DEADLINE_EXHAUSTED_REASON, diagnostic),
  };
}

function stepBeforeCommand(command, deadline, waitForThermal, env) {
  if (deadlineExhaustedFor(command, deadline)) return deadlineStopDecision(command);
  const thermalResult = waitForThermal ? waitForThermal(env, command) : null;
  if (thermalResult?.outcome === HEADROOM.EXHAUSTED) {
    return {
      stop: true, incomplete: true,
      terminationReason: ACCEPTANCE_PROOF.DIAGNOSTIC_CLASS.THERMAL_HOLD,
      stopReason: ACCEPTANCE_PROOF.PRIOR_COMMAND_FAILED, stopClass: NO_TERMINATION_REASON,
      entry: thermalRefusedCommand(command, thermalResult),
    };
  }
  return deadlineExhaustedFor(command, deadline) ? deadlineStopDecision(command) : {stop: false};
}

function createLoopState() {
  return {
    stopped: false, incomplete: false, terminationReason: NO_TERMINATION_REASON,
    stopReason: ACCEPTANCE_PROOF.PRIOR_COMMAND_FAILED, stopClass: NO_TERMINATION_REASON,
  };
}

function recordCompletedStep(report, loopState, result) {
  report.commands.push(result);
  if (result.status !== ACCEPTANCE_PROOF.STATUS_PASS) {
    const reason = result.diagnosticClass ?? ACCEPTANCE_PROOF.DIAGNOSTIC_CLASS.UNKNOWN;
    Object.assign(loopState, {
      stopped: true, terminationReason: reason,
      incomplete: loopState.incomplete || isIncompleteDiagnostic(reason),
    });
  }
}

function prepareManifestRun(options, defaultExec) {
  const root = path.resolve(options.root || process.cwd());
  const manifestPath = options.manifestPath || DEFAULT_ACCEPTANCE_MANIFEST;
  const deadline = resolveDeadlineOptions(options, process.env);
  const {initial, validationProblems, report} = initAcceptanceReport(
    root, manifestPath, deadline.now,
  );
  if (validationProblems.length > 0) {
    return {
      invalid: finalizeReportOutcome(
        report, {incomplete: false, terminationReason: INVALID_MANIFEST_REASON},
      ),
    };
  }
  const env = commandEnvironment(initial.manifest.environment);
  const fleetOnly = isFleetOnlyMode(env);
  return {
    invalid: null, root, manifestPath, deadline, initial, report,
    execute: options.execute || defaultExec,
    waitForThermal: options.waitForThermal ??
      ((options.execute || fleetOnly) ? null : defaultWaitForThermal),
    env,
    loopState: createLoopState(),
  };
}

export function isFleetSupportedManifestCommand(commandId) {
  return isFleetDirectManifestCommand(commandId) || FLEET_SELF_DISPATCH_COMMANDS.has(commandId);
}

function findUnmetManifestPrerequisites(commands, workers, digests) {
  const unmet = [];
  const hasPrivateTmp = arraySome(workers, (w) => w.capability?.privateTmpOwnership === true);
  for (const cmd of commands) {
    const spec = manifestCommandRequirements(cmd.id);
    if (spec) {
      const {eligible, rejected} = selectEligibleWorkers(workers, spec.requirements, digests);
      if (eligible.length === 0) {
        const detail = arrayJoin(
          arrayMap(rejected, (r) => `${r.host}: ${r.reason}`),
          FLEET_PREFLIGHT_TEXT.REASON_SEP,
        ) || FLEET_PREFLIGHT_TEXT.NO_WORKERS;
        unmet.push({id: cmd.id, reason: detail});
      }
    } else if (FLEET_PRIVATE_TMP_COMMANDS.has(cmd.id) && !hasPrivateTmp) {
      unmet.push({id: cmd.id, reason: FLEET_PREFLIGHT_TEXT.NO_PRIVATE_TMP});
    }
  }
  return unmet;
}

export async function preflightFleetManifest({
  root, commands, env, session = null, prepareSession = prepareFleetSessionCached,
}) {
  const unsupported = arrayMap(
    arrayFilter(commands, (cmd) => !isFleetSupportedManifestCommand(cmd.id)),
    (cmd) => ({id: cmd.id, reason: FLEET_PREFLIGHT_TEXT.UNKNOWN_CMD}),
  );
  if (unsupported.length > 0) {
    const ids = arrayJoin(arrayMap(unsupported, (u) => u.id), LIST_SEPARATOR);
    throw new FleetOnlyRefusalError(FLEET_REFUSAL_CODE.LOCAL_FORBIDDEN,
      `${FLEET_PREFLIGHT_TEXT.UNKNOWN_CMD}: ${ids}`, {outstanding: unsupported});
  }
  const range = session ? {base: null} : resolvedCheckRange(null, env, root);
  const resolved = session || await prepareSession({root, base: range.base, env});
  const workers = resolved?.workers || [];
  if (workers.length === 0) {
    const outstanding = arrayMap(
      commands, (c) => ({id: c.id, reason: FLEET_PREFLIGHT_TEXT.NO_WORKERS}),
    );
    throw new FleetOnlyRefusalError(
      FLEET_REFUSAL_CODE.NO_ELIGIBLE_HOST, FLEET_PREFLIGHT_TEXT.NO_WORKERS, {outstanding},
    );
  }
  const digests = resolved.controllerToolDigests || {};
  const unmet = findUnmetManifestPrerequisites(commands, workers, digests);
  if (unmet.length > 0) {
    const detail = arrayJoin(
      arrayMap(unmet, (u) => `${u.id} (${u.reason})`), FLEET_PREFLIGHT_TEXT.REASON_SEP,
    );
    throw new FleetOnlyRefusalError(FLEET_REFUSAL_CODE.TOOL_MISSING,
      `${FLEET_PREFLIGHT_TEXT.PREFLIGHT_FAILED}${detail}`, {outstanding: unmet});
  }
  return {ok: true, session: resolved};
}

function refuseUnknownFleetCommand(commandId) {
  throw new FleetOnlyRefusalError(
    FLEET_REFUSAL_CODE.LOCAL_FORBIDDEN,
    `${FLEET_PREFLIGHT_TEXT.UNKNOWN_CMD}: ${commandId}`,
    {outstanding: [{id: commandId, reason: FLEET_PREFLIGHT_TEXT.UNKNOWN_CMD}]},
  );
}

async function defaultFleetAwareExecuteAsync(command, options) {
  if (isFleetOnlyMode(options.env)) {
    if (isFleetDirectManifestCommand(command.id)) {
      const fleetResult = await runManifestCommandOnFleet({
        root: options.root, env: options.env, command, timeoutMs: options.timeoutMs,
      });
      if (fleetResult !== null) return fleetResult;
      refuseUnknownFleetCommand(command.id);
    }
    if (!FLEET_SELF_DISPATCH_COMMANDS.has(command.id)) refuseUnknownFleetCommand(command.id);
  }
  return executeCommandWithAlignedDeadline(command, options);
}

function handlePreCommandGate(ctx, command) {
  if (ctx.loopState.stopped) {
    ctx.report.commands.push(
      notRunCommand(command, ctx.loopState.stopReason, ctx.loopState.stopClass),
    );
    return true;
  }
  const gate = stepBeforeCommand(command, ctx.deadline, ctx.waitForThermal, ctx.env);
  if (!gate.stop) return false;
  ctx.report.commands.push(gate.entry);
  Object.assign(ctx.loopState, {
    stopped: true, incomplete: gate.incomplete, terminationReason: gate.terminationReason,
    stopReason: gate.stopReason, stopClass: gate.stopClass,
  });
  return true;
}

const FLEET_SYNC_MANIFEST_REFUSED =
  'sync runAcceptanceManifest refuses local workstation execution under LAGRANGE_PLACEMENT=fleet; ' +
  'use runAcceptanceManifestAsync';

export function runAcceptanceManifest(options = {}) {
  const ctx = prepareManifestRun(options, defaultExecute);
  if (ctx.invalid) return ctx.invalid;
  if (!options.execute && isFleetOnlyMode(ctx.env)) {
    const outstanding = arrayMap(ctx.initial.manifest.commands, (c) => ({id: c.id}));
    throw new FleetOnlyRefusalError(
      FLEET_REFUSAL_CODE.LOCAL_FORBIDDEN, FLEET_SYNC_MANIFEST_REFUSED, {outstanding},
    );
  }
  for (const command of ctx.initial.manifest.commands) {
    if (handlePreCommandGate(ctx, command)) continue;
    recordCompletedStep(ctx.report, ctx.loopState, executeManifestCommand({
      root: ctx.root, manifestPath: ctx.manifestPath, manifestSha256: ctx.initial.sha256,
      command, env: ctx.env, execute: ctx.execute, now: ctx.deadline.now,
      deadlineAtMs: ctx.deadline.deadlineAtMs, drainReserveMs: ctx.deadline.drainReserveMs,
    }));
  }
  return finalizeReportOutcome(ctx.report, ctx.loopState);
}

function ensureFleetSessionDir(ctx) {
  if (ctx.env[FLEET_SESSION_CACHE_ENV]) return null;
  const prefix = path.join(os.tmpdir(), FLEET_PREFLIGHT_TEXT.SESSION_DIR_PREFIX);
  const tempSessionDir = fs.mkdtempSync(prefix);
  ctx.env = {
    ...ctx.env,
    [FLEET_SESSION_CACHE_ENV]: path.join(tempSessionDir, FLEET_PREFLIGHT_TEXT.SESSION_FILE),
  };
  return tempSessionDir;
}

async function runFleetManifestPreflight(ctx, prepareFleetSession) {
  const tempSessionDir = ensureFleetSessionDir(ctx);
  try {
    await preflightFleetManifest({
      root: ctx.root, commands: ctx.initial.manifest.commands, env: ctx.env,
      prepareSession: prepareFleetSession || prepareFleetSessionCached,
    });
    return tempSessionDir;
  } catch (error) {
    if (tempSessionDir) fs.rmSync(tempSessionDir, {recursive: true, force: true});
    throw error;
  }
}

export async function runAcceptanceManifestAsync(options = {}) {
  const ctx = prepareManifestRun(options, defaultFleetAwareExecuteAsync);
  if (ctx.invalid) return ctx.invalid;
  let tempSessionDir = null;
  try {
    if (!options.execute && isFleetOnlyMode(ctx.env)) {
      tempSessionDir = await runFleetManifestPreflight(ctx, options.prepareFleetSession);
    }
    for (const command of ctx.initial.manifest.commands) {
      if (handlePreCommandGate(ctx, command)) continue;
      recordCompletedStep(ctx.report, ctx.loopState, await executeManifestCommandAsync({
        root: ctx.root, manifestPath: ctx.manifestPath, manifestSha256: ctx.initial.sha256,
        command, env: ctx.env, execute: ctx.execute, now: ctx.deadline.now,
        deadlineAtMs: ctx.deadline.deadlineAtMs, drainReserveMs: ctx.deadline.drainReserveMs,
        terminateGraceMs: ctx.deadline.terminateGraceMs,
      }));
    }
    return finalizeReportOutcome(ctx.report, ctx.loopState);
  } finally {
    if (tempSessionDir) fs.rmSync(tempSessionDir, {recursive: true, force: true});
  }
}

export function writeAcceptanceReport(root, report, directory, prefix) {
  const absoluteDir = path.resolve(root, directory);
  fs.mkdirSync(absoluteDir, {recursive: true});
  const stamp = report.timestamp.replace(/[:.]/gu, '-');
  const file = path.join(absoluteDir, `${prefix}-${stamp}.report.json`);
  fs.writeFileSync(file, JSON.stringify(report, null, 2));
  return path.relative(root, file)
    .replaceAll(path.sep, ACCEPTANCE_PROOF.PATH_SEPARATOR);
}
