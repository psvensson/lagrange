#!/usr/bin/env node

// Fleet pre-push static orchestrator & non-pushing full-gate rehearsal CLI.
// - `--prepush-static --head <sha> [--base <sha>] --result-dir <dir>`:
//     Runs the 5 pre-push static stages in isolated parallel groups across
//     prepared Lab workers via Harnessd, verifies the relayed file-size
//     metric report without shared-cache reuse, preserves canonical fail-fast
//     ordering and cancellation, and writes bound per-stage + summary JSONs
//     for `.githooks/pre-push` to replay and verify.
// - `--rehearse --head <sha> --base <sha> [--report <path>]`:
//     Delegates directly to `runFleetPublicationAdmission` (one single
//     admission path shared with `scripts/publish-head.js`).

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import {isDirectExecution} from '../entrypoint-identity.js';
import {METRIC_REPORTS} from '../metric-report-constants.js';
import {requireCurrentMetricReport} from '../metric-report-provenance.js';
import {
  FLEET_ATTEMPT_ENV,
  FLEET_PLAN_DIGEST_ENV,
} from './fleet-accounting.js';
import {
  FLEET_REFUSAL_CODE,
  FleetOnlyRefusalError,
  formatOutstandingObligations,
} from './fleet-policy.js';
import {
  prepareFleetSession,
  runFleetJobWave,
} from './fleet-job-runner.js';
import {
  CANONICAL_PREPUSH_STAGES,
  runFleetPublicationAdmission,
} from './fleet-publication-admission.js';

const STAGE_ID = Object.freeze({
  UNUSED_FILES: 'unused-files',
  LINT: 'lint',
  CORPUS_RATCHETS: 'corpus-ratchets',
  CIRCULAR: 'circular-dependencies',
  UNUSED_EXPORTS: 'unused-exports',
});

const FILE_SIZE_REPORT_REL = METRIC_REPORTS.fileSize.reportPath;
const METRIC_ID_FILE_SIZE = 'fileSize';
const PREPUSH_STAGE_GROUP = 'prepush-static';
const METRIC_NO_SHARED_CACHE_ENV = 'LAGRANGE_METRIC_NO_SHARED_CACHE';
const METRIC_NO_REUSE_ENV = 'LAGRANGE_METRIC_NO_REUSE';
const ENABLED = '1';
const UTF8 = 'utf8';
const NEWLINE = '\n';
const EMPTY = '';
const SHA40 = /^[0-9a-f]{40}$/u;
const TIMEOUT_SHORT_S = 300;
const TIMEOUT_LONG_S = 600;
const EXIT_USAGE = 2;
const FILE_MODE_PRIVATE = 0o600;
const MAX_EXIT_CODE = 255;

const CLI_FLAG = Object.freeze({
  PREPUSH_STATIC: '--prepush-static',
  REHEARSE: '--rehearse',
  HEAD: '--head',
  BASE: '--base',
  RESULT_DIR: '--result-dir',
  REPORT: '--report',
});
const CLI_MODE = Object.freeze({
  PREPUSH_STATIC: 'prepush-static',
  REHEARSE: 'rehearse',
});
const EXEC = Object.freeze({
  NPM: 'npm',
  NPM_RUN: 'run',
  NPM_SILENT: '-s',
  UNUSED_PUSH_SCRIPT: 'test:unused:push',
  SHELL: '/bin/sh',
  SHELL_C: '-c',
  NODE: 'node',
  CIRCULAR_SCRIPT: 'scripts/check-circular-dependencies.js',
  CORPUS_SCRIPT: 'scripts/checks/push-gate-corpus-worktree.js',
  CORPUS_PREREQ_FLAG: '--integration-prerequisites',
  UNUSED_EXPORTS_SCRIPT: 'scripts/check-unused-exports.js',
  SUMMARY_FILE: 'summary.json',
  NO_WORKERS_MSG: 'no ready measured fleet worker available for pre-push static checks',
  NO_WORKER_REASON: 'no ready worker',
  USAGE_MSG: 'usage: fleet-prepush-orchestrator.js --prepush-static | --rehearse\n',
});

const LINT_WORKER_SCRIPT = [
  'set -eu',
  'base="$1"',
  'if [ -n "$base" ] && git cat-file -e "$base^{commit}" 2>/dev/null; then',
  '  if [ -n "$(git diff --name-only "$base" HEAD -- eslint.config.js package.json package-lock.json)" ]; then',
  '    echo "pre-push: the lint contract changed - linting every tracked file" >&2',
  '    base=""',
  '  fi',
  'else',
  '  base=""',
  'fi',
  'if [ -n "$base" ]; then',
  '  echo "pre-push: linting the pushed range ${base}..HEAD" >&2',
  '  git diff --name-only --diff-filter=ACMR -z "$base" HEAD -- ' +
    '\':(glob)src/**/*.js\' \':(glob)src/**/*.mjs\' \':(glob)src/**/*.cjs\' ' +
    '\':(glob)test/**/*.js\' \':(glob)test/**/*.mjs\' \':(glob)test/**/*.cjs\' ' +
    '\':(glob)scripts/**/*.js\' \':(glob)scripts/**/*.mjs\' \':(glob)scripts/**/*.cjs\'',
  'else',
  '  echo "pre-push: no pushed range to diff against - linting every tracked file" >&2',
  '  git ls-files -z -- ' +
    '\':(glob)src/**/*.js\' \':(glob)src/**/*.mjs\' \':(glob)src/**/*.cjs\' ' +
    '\':(glob)test/**/*.js\' \':(glob)test/**/*.mjs\' \':(glob)test/**/*.cjs\' ' +
    '\':(glob)scripts/**/*.js\' \':(glob)scripts/**/*.mjs\' \':(glob)scripts/**/*.cjs\'',
  'fi | xargs -0 -r npx eslint --no-warn-ignored --ignore-pattern test/.gitkeep',
].join(NEWLINE);

function makeStaticTask(id, executable, argv, {env, timeoutSeconds, relayArtifacts = []}) {
  return {
    id,
    stage: PREPUSH_STAGE_GROUP,
    commands: [{id, executable, argv}],
    env,
    ...(relayArtifacts.length > 0 ? {relayArtifacts} : {}),
    timeoutSeconds,
  };
}

const METRIC_ISOLATION_ENV = Object.freeze({
  [METRIC_NO_SHARED_CACHE_ENV]: ENABLED,
  [METRIC_NO_REUSE_ENV]: ENABLED,
});

function buildPrepushStaticTasks({base}) {
  const validBase = base && SHA40.test(base) ? base : EMPTY;
  const env = validBase ?
    {...METRIC_ISOLATION_ENV, LAGRANGE_CHECK_BASE: validBase} :
    {...METRIC_ISOLATION_ENV};
  return [
    makeStaticTask(
      STAGE_ID.UNUSED_FILES, EXEC.NPM,
      [EXEC.NPM_RUN, EXEC.NPM_SILENT, EXEC.UNUSED_PUSH_SCRIPT],
      {env, timeoutSeconds: TIMEOUT_SHORT_S},
    ),
    makeStaticTask(
      STAGE_ID.LINT, EXEC.SHELL,
      [EXEC.SHELL_C, LINT_WORKER_SCRIPT, EXEC.SHELL, validBase],
      {env, timeoutSeconds: TIMEOUT_SHORT_S},
    ),
    makeStaticTask(
      STAGE_ID.CORPUS_RATCHETS, EXEC.NODE,
      [EXEC.CORPUS_SCRIPT, EXEC.CORPUS_PREREQ_FLAG],
      {env, timeoutSeconds: TIMEOUT_LONG_S, relayArtifacts: [FILE_SIZE_REPORT_REL]},
    ),
    makeStaticTask(
      STAGE_ID.CIRCULAR, EXEC.NODE, [EXEC.CIRCULAR_SCRIPT],
      {env, timeoutSeconds: TIMEOUT_SHORT_S},
    ),
    makeStaticTask(
      STAGE_ID.UNUSED_EXPORTS, EXEC.NODE, [EXEC.UNUSED_EXPORTS_SCRIPT],
      {env, timeoutSeconds: TIMEOUT_LONG_S},
    ),
  ];
}

function normalizeExitCode(value) {
  if (Number.isInteger(value) && value >= 0 && value <= MAX_EXIT_CODE) return value;
  return 1;
}

function computeStageExitAndStderr(stageId, outcome, baseStderr, fsVerified, fsError) {
  if (!outcome) {
    return {exitCode: 1, stderr: `stage ${stageId} was not executed (cancelled or no worker)\n`};
  }
  let exitCode = outcome.ok ? 0 : normalizeExitCode(outcome.exitCode ?? 1);
  let stderr = baseStderr;
  if (!outcome.ok && outcome.error) {
    const sep = stderr && !stderr.endsWith(NEWLINE) ? NEWLINE : EMPTY;
    stderr += `${sep}${outcome.error}${NEWLINE}`;
  }
  if (stageId === STAGE_ID.CORPUS_RATCHETS && outcome.ok && !fsVerified) {
    exitCode = 1;
    stderr += `relayed file-size report provenance failed: ${fsError}${NEWLINE}`;
  }
  return {exitCode, stderr};
}

function summarizePrepushStage({
  stageId, outcome, head, base, attemptId,
  fileSizeReportVerified, fileSizeReportError, failFastTripped,
}) {
  const cmd = outcome?.results?.[0];
  const skippedByFailFast = (!outcome && failFastTripped) || outcome?.abortedByFailFast === true;
  const stdout = String(cmd?.stdout || EMPTY);
  const {exitCode, stderr} = computeStageExitAndStderr(
    stageId, outcome, String(cmd?.stderr || EMPTY),
    fileSizeReportVerified, fileSizeReportError,
  );
  return {
    head, base, attemptId, stage: stageId, exitCode, skippedByFailFast,
    stdout, stderr, output: `${stdout}${stderr}`,
    host: outcome?.host || null, requestId: outcome?.requestId || null,
    timingMs: outcome?.timingMs || null,
  };
}

function verifyRelayedFileSizeStrict(root) {
  const prevNoShared = process.env[METRIC_NO_SHARED_CACHE_ENV];
  const prevNoReuse = process.env[METRIC_NO_REUSE_ENV];
  process.env[METRIC_NO_SHARED_CACHE_ENV] = ENABLED;
  process.env[METRIC_NO_REUSE_ENV] = ENABLED;
  try {
    requireCurrentMetricReport(root, METRIC_ID_FILE_SIZE);
    return {verified: true, error: null};
  } catch (error) {
    return {verified: false, error: error.message};
  } finally {
    if (prevNoShared === undefined) delete process.env[METRIC_NO_SHARED_CACHE_ENV];
    else process.env[METRIC_NO_SHARED_CACHE_ENV] = prevNoShared;
    if (prevNoReuse === undefined) delete process.env[METRIC_NO_REUSE_ENV];
    else process.env[METRIC_NO_REUSE_ENV] = prevNoReuse;
  }
}

function writePrepushStageResults(resultDir, {
  stageResults, firstFailedStage, session, base, attemptId, fileSizeReportVerified, wave,
}) {
  if (!resultDir) return;
  fs.mkdirSync(resultDir, {recursive: true});
  const stageSummaries = {};
  for (const stageId of CANONICAL_PREPUSH_STAGES) {
    const d = stageResults[stageId];
    fs.writeFileSync(
      path.join(resultDir, `${stageId}.json`),
      `${JSON.stringify(d, null, 2)}${NEWLINE}`,
      {encoding: UTF8, mode: FILE_MODE_PRIVATE},
    );
    fs.writeFileSync(
      path.join(resultDir, `${stageId}.log`), d.output,
      {encoding: UTF8, mode: FILE_MODE_PRIVATE},
    );
    stageSummaries[stageId] = {
      stage: stageId, exitCode: d.exitCode, skippedByFailFast: d.skippedByFailFast,
      host: d.host, requestId: d.requestId, timingMs: d.timingMs,
    };
  }
  const summary = {
    ok: firstFailedStage === null && wave.outstanding.length === 0 &&
      fileSizeReportVerified === true,
    firstFailedStage, head: session.head, tree: session.tree, base, attemptId,
    fileSizeReportVerified, outstanding: wave.outstanding, stages: stageSummaries,
    workers: session.workers.map((w) => ({
      host: w.host, outcome: w.outcome, warmHit: w.warmHit,
      installCount: w.installCount, durationMs: w.durationMs,
    })),
  };
  fs.writeFileSync(
    path.join(resultDir, EXEC.SUMMARY_FILE),
    `${JSON.stringify(summary, null, 2)}${NEWLINE}`,
    {encoding: UTF8, mode: FILE_MODE_PRIVATE},
  );
}

function collectPrepushStageResults({wave, session, base, attemptId, fileSizeCheck}) {
  const failFastTripped = Boolean(wave.firstFailure);
  const stageResults = {};
  let firstFailedStage = null;
  for (const stageId of CANONICAL_PREPUSH_STAGES) {
    const summary = summarizePrepushStage({
      stageId, outcome: wave.resultsByTaskId.get(stageId),
      head: session.head, base, attemptId,
      fileSizeReportVerified: fileSizeCheck.verified,
      fileSizeReportError: fileSizeCheck.error, failFastTripped,
    });
    stageResults[stageId] = summary;
    if (summary.exitCode !== 0 && !summary.skippedByFailFast && !firstFailedStage) {
      firstFailedStage = stageId;
    }
  }
  if (!firstFailedStage) {
    firstFailedStage = CANONICAL_PREPUSH_STAGES.find((id) => stageResults[id].exitCode !== 0) ||
      null;
  }
  return {stageResults, firstFailedStage};
}

async function runPrepushStaticOnFleet({
  root, head = null, base = null, resultDir = null, env = process.env, call = undefined,
  attemptId: explicitAttemptId = null, planDigest: explicitPlanDigest = null,
}) {
  const normalizedBase = base && SHA40.test(base) ? base : null;
  const attemptId = explicitAttemptId || env?.[FLEET_ATTEMPT_ENV] || null;
  const planDigest = explicitPlanDigest || env?.[FLEET_PLAN_DIGEST_ENV] || null;
  const session = await prepareFleetSession({root, sha: head, base: normalizedBase, env, call});
  if (session.workers.length === 0) {
    throw new FleetOnlyRefusalError(
      FLEET_REFUSAL_CODE.NO_ELIGIBLE_HOST,
      EXEC.NO_WORKERS_MSG,
      {
        outstanding: CANONICAL_PREPUSH_STAGES.map(
          (stage) => ({stage, reason: EXEC.NO_WORKER_REASON}),
        ),
      },
    );
  }
  const tasks = buildPrepushStaticTasks({base: normalizedBase});
  const wave = await runFleetJobWave({
    workers: session.workers, controllerToolDigests: session.controllerToolDigests,
    tasks, root, sha: session.head, tree: session.tree, base: normalizedBase,
    planDigest, attemptId, failFast: true, preserveCanonicalOrder: true, env, call,
  });
  const ratchetsOutcome = wave.resultsByTaskId.get(STAGE_ID.CORPUS_RATCHETS);
  const fileSizeCheck = ratchetsOutcome?.ok ?
    verifyRelayedFileSizeStrict(root) : {verified: false, error: null};
  const {stageResults, firstFailedStage} = collectPrepushStageResults({
    wave, session, base: normalizedBase, attemptId, fileSizeCheck,
  });
  writePrepushStageResults(resultDir, {
    stageResults, firstFailedStage, session, base: normalizedBase, attemptId,
    fileSizeReportVerified: fileSizeCheck.verified, wave,
  });
  return {
    ok: firstFailedStage === null && wave.outstanding.length === 0 && fileSizeCheck.verified,
    firstFailedStage, stageResults, fileSizeReportVerified: fileSizeCheck.verified,
    outstanding: wave.outstanding, session,
  };
}

async function runNonPushingGateRehearsal({
  root, head = null, base = null, reportPath = null, env = process.env, ...rest
}) {
  return runFleetPublicationAdmission({
    root,
    args: {
      rehearse: true,
      ...(head ? {head} : {}),
      ...(base ? {base} : {}),
      ...(reportPath ? {reportPath} : {}),
    },
    env,
    rehearse: true,
    throwOnFailure: false,
    ...rest,
  });
}

function parseCliArgs(argv) {
  const out = {mode: null, head: null, base: null, resultDir: null, reportPath: null};
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === CLI_FLAG.PREPUSH_STATIC) out.mode = CLI_MODE.PREPUSH_STATIC;
    else if (tok === CLI_FLAG.REHEARSE) out.mode = CLI_MODE.REHEARSE;
    else if (tok === CLI_FLAG.HEAD) out.head = argv[++i];
    else if (tok === CLI_FLAG.BASE) out.base = argv[++i];
    else if (tok === CLI_FLAG.RESULT_DIR) out.resultDir = argv[++i];
    else if (tok === CLI_FLAG.REPORT) out.reportPath = argv[++i];
    else throw new Error(`unknown option: ${tok}`);
  }
  return out;
}

if (isDirectExecution(import.meta.url, process.argv[1])) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    if (args.mode === CLI_MODE.PREPUSH_STATIC) {
      const res = await runPrepushStaticOnFleet({
        root: process.cwd(), head: args.head || null,
        base: args.base || null, resultDir: args.resultDir || null,
      });
      process.exitCode = res.ok ? 0 : 1;
    } else if (args.mode === CLI_MODE.REHEARSE) {
      const res = await runNonPushingGateRehearsal({
        root: process.cwd(), head: args.head || null,
        base: args.base || null, reportPath: args.reportPath || null,
      });
      process.exitCode = res.ok ? 0 : 1;
    } else {
      process.stderr.write(EXEC.USAGE_MSG);
      process.exitCode = EXIT_USAGE;
    }
  } catch (error) {
    process.stderr.write(`${formatOutstandingObligations(error)}${NEWLINE}`);
    process.exitCode = 1;
  }
}

export {
  CANONICAL_PREPUSH_STAGES,
  buildPrepushStaticTasks,
  runNonPushingGateRehearsal,
  runPrepushStaticOnFleet,
};
