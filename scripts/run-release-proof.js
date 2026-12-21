#!/usr/bin/env node

import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  PROOF_MODE,
  PUSH_FULL_CORPUS_ENV,
  SELECTION_REFUSED,
} from './checks/change-selection-constants.js';
import {spawnGit} from './checks/git-invocation.js';
import {isDirectExecution} from './entrypoint-identity.js';
import {
  findNearestProvenCorpusAncestor,
  planIncrementalReleaseProof,
} from './incremental-release-proof.js';
import {
  OUTCOME, PROOF, RESOLUTION, defaultProducer, describeCandidate, proofRef, resolveProof,
} from './proof-authority.js';
import {
  RELEASE_COMMAND_LABEL, RELEASE_TAIL_MANIFEST_PATH, formatQualifiedVerdictLines,
} from './release-proof-obligations.js';
import {wholeCorpusFiles} from './plan-test-lane.js';
import {
  EXECUTION_REPORT_PATH, EXECUTION_SECTIONS_ENV, EXECUTION_SECTIONS_PATH,
  buildExecutionReport, openExecutionSections, readExecutionRuns, writeExecutionReport,
} from './test-execution-report.js';
import {RETRY_LEDGER_ENV} from './test-retry-policy.js';

const GIT_FAILED_FALLBACK = 'git failed';
const FALLBACK_TO_RUNNING = 'running proof rather than claiming reuse';
const PERSIST_HINT_PREFIX =
  '[release-proof] persist with: node scripts/proof-authority.js record ';
const REPORT_HINT_FLAG = ' --report ';
const DEFAULT_REMOTE = 'origin';
const CLASSIFIED_RUNNER_SCRIPT = 'scripts/run-classified-test-files.js';
const HARDENING_RUNNER_SCRIPT = 'scripts/run-project-hardening-acceptance.js';
const ACCEPTANCE_RECEIPT_DIR = 'test-output/acceptance';
const TAIL_RECEIPT_PREFIX = 'release-hardening-tail-';
const TAIL_RECEIPT_SUFFIX = '.report.json';
const STDIN_FLAG = '--stdin';
const MANIFEST_FLAG = '--manifest';
const RETRY_FAILED_ONCE_ENV = 'LAGRANGE_RETRY_FAILED_ONCE';
const RETRY_ENABLED = '1';
const NEWLINE = '\n';
const REASON_SEPARATOR = '; ';
const GIT_HEAD_ARGS = Object.freeze(['rev-parse', 'HEAD']);
const NO_REASONS = Object.freeze([]);
const STDIO_INPUT_INHERIT = Object.freeze(['pipe', 'inherit', 'inherit']);
const STDIO_CAPTURE = Object.freeze(['ignore', 'pipe', 'pipe']);
const STDIO_INHERIT = 'inherit';
const SHA256_ALGORITHM = 'sha256';
const HEX_ENCODING = 'hex';
const UTF8 = 'utf8';
const RECEIPT_MTIME_TOLERANCE_MS = 1000;
const VERDICT_LABEL = Object.freeze({
  REUSE: '[release-proof] verdict:',
  CITED_CORPUS: '[release-proof] cited corpus verdict:',
  ANCESTOR_CORPUS: '[release-proof] ancestor corpus verdict:',
  FIRST_FAILURE_PREFIX: '[release-proof]   ',
  HISTORICAL_INCOMPLETE_SUFFIX: ' historicalDetailIncomplete=true',
});
const RELEASE_PROOF_MODE = Object.freeze({
  REUSE_RELEASE: 'reuse-release',
  REUSE_EXACT_CORPUS: 'reuse-exact-corpus',
  INCREMENTAL_CORPUS: 'incremental-corpus',
  FULL_CORPUS: 'full-corpus',
});

const STATIC_STEP = Object.freeze({
  label: RELEASE_COMMAND_LABEL.STATIC,
  command: 'npm',
  args: ['run', 'test:static'],
});
const MODEL_STEP = Object.freeze({
  label: RELEASE_COMMAND_LABEL.MODELS,
  command: 'npm',
  args: ['run', 'model:contracts'],
});
const CORPUS_STEP = Object.freeze({
  label: RELEASE_COMMAND_LABEL.CORPUS,
  command: 'npm',
  args: ['run', 'test:all'],
});
const CHART_STEP = Object.freeze({
  label: RELEASE_COMMAND_LABEL.CHART_SYNC,
  command: 'npm',
  args: ['run', 'test:chart:endpoint-sync'],
});
const TAIL_STEP = Object.freeze({
  label: RELEASE_COMMAND_LABEL.HARDENING_TAIL,
  command: process.execPath,
  args: [HARDENING_RUNNER_SCRIPT, MANIFEST_FLAG, RELEASE_TAIL_MANIFEST_PATH],
});

const STEPS = Object.freeze([STATIC_STEP, MODEL_STEP, CORPUS_STEP, CHART_STEP, TAIL_STEP]);
const STEPS_WITH_PROVEN_CORPUS = Object.freeze([STATIC_STEP, MODEL_STEP, CHART_STEP, TAIL_STEP]);

function gitOutput(args, cwd = process.cwd()) {
  const result = spawnGit(args, {cwd, encoding: UTF8, stdio: [...STDIO_CAPTURE]});
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || GIT_FAILED_FALLBACK).trim());
  }
  return result.stdout.trim();
}

function buildIncrementalStep(files) {
  return Object.freeze({
    label: RELEASE_COMMAND_LABEL.INCREMENTAL,
    command: process.execPath,
    args: [CLASSIFIED_RUNNER_SCRIPT, STDIN_FLAG],
    input: `${files.join(NEWLINE)}${NEWLINE}`,
  });
}

function buildStepEnv(env, sectionsFile, retryLedgerFile = null) {
  return {
    ...env,
    [EXECUTION_SECTIONS_ENV]: sectionsFile,
    [RETRY_FAILED_ONCE_ENV]: RETRY_ENABLED,
    ...(retryLedgerFile ? {[RETRY_LEDGER_ENV]: retryLedgerFile} : {}),
  };
}

function isIncrementalPlanAdmitted(incremental) {
  return incremental.admitted === true &&
    incremental.mode === PROOF_MODE.CHANGE_PROOF &&
    incremental.status !== SELECTION_REFUSED &&
    incremental.files.length > 0;
}

function fullCorpusPlan({
  existing, corpusFiles, cwd, baseSha = null, reasons = NO_REASONS,
}) {
  return {
    mode: RELEASE_PROOF_MODE.FULL_CORPUS,
    existing,
    ...(baseSha ? {baseSha} : {}),
    incrementalReasons: reasons,
    steps: STEPS,
    planned: [...corpusFiles(cwd)],
    reusedProofs: [],
  };
}

function resolveIncrementalReleasePlan({
  headSha, remote, cwd, existing, resolve, findAncestor, planIncremental, corpusFiles,
}) {
  const ancestor = findAncestor({
    headSha, remote, cwd, resolveProof: resolve, proofRef,
    corpusProofId: PROOF.CORPUS_FULL,
    provenOutcome: OUTCOME.PROVEN,
    exactResolution: RESOLUTION.EXACT_SHA,
  });
  if (!ancestor) return fullCorpusPlan({existing, corpusFiles, cwd});
  const incremental = planIncremental({baseSha: ancestor.baseSha, subjectSha: headSha, cwd});
  if (isIncrementalPlanAdmitted(incremental)) {
    return {
      mode: RELEASE_PROOF_MODE.INCREMENTAL_CORPUS,
      existing,
      baseSha: ancestor.baseSha,
      baseProof: ancestor.proof,
      steps: [
        STATIC_STEP,
        MODEL_STEP,
        buildIncrementalStep(incremental.files),
        CHART_STEP,
        TAIL_STEP,
      ],
      planned: [...incremental.files],
      reusedProofs: [{
        proofId: PROOF.CORPUS_FULL,
        objectSha: ancestor.proof.objectSha,
        baseSha: ancestor.baseSha,
        affectedCount: incremental.files.length,
      }],
    };
  }
  return fullCorpusPlan({
    existing, corpusFiles, cwd, baseSha: ancestor.baseSha, reasons: incremental.reasons,
  });
}

function normalizePlanOptions(options) {
  const cwd = options.cwd || process.cwd();
  return {
    headSha: options.headSha,
    remote: options.remote || DEFAULT_REMOTE,
    cwd,
    env: options.env || process.env,
    resolve: options.resolve || resolveProof,
    findAncestor: options.findAncestor || findNearestProvenCorpusAncestor,
    planIncremental: options.planIncremental || planIncrementalReleaseProof,
    corpusFiles: options.corpusFiles || wholeCorpusFiles,
  };
}

/**
 * Choose the release proof execution strategy for `headSha`:
 * 1. Exact/identity release-full-v1 reuse
 * 2. Exact-SHA corpus-full-v1 reuse
 * 3. Lawful incremental ancestor corpus-full-v1 + affected change-proof cone
 * 4. Full corpus + hardening tail
 * @param {Object} options
 * @return {Object}
 */
function resolveReleaseProofPlan(options = {}) {
  const opts = normalizePlanOptions(options);
  const {headSha, remote, cwd, env, resolve, corpusFiles} = opts;
  const existing = resolve({proofId: PROOF.RELEASE_FULL, sha: headSha, remote, cwd});
  if (existing.outcome === OUTCOME.PROVEN) {
    return {
      mode: RELEASE_PROOF_MODE.REUSE_RELEASE, existing, steps: [], planned: [], reusedProofs: [],
    };
  }
  const corpusProof = resolve({proofId: PROOF.CORPUS_FULL, sha: headSha, remote, cwd});
  if (corpusProof.outcome === OUTCOME.PROVEN && corpusProof.resolution === RESOLUTION.EXACT_SHA) {
    return {
      mode: RELEASE_PROOF_MODE.REUSE_EXACT_CORPUS,
      existing,
      corpusProof,
      steps: STEPS_WITH_PROVEN_CORPUS,
      planned: [],
      reusedProofs: [{proofId: PROOF.CORPUS_FULL, objectSha: corpusProof.objectSha}],
    };
  }
  if (env[PUSH_FULL_CORPUS_ENV]) return fullCorpusPlan({existing, corpusFiles, cwd});
  return resolveIncrementalReleasePlan({...opts, existing});
}

function sha256File(filePath) {
  try {
    return createHash(SHA256_ALGORITHM).update(fs.readFileSync(filePath)).digest(HEX_ENCODING);
  } catch {
    return null;
  }
}

function latestTailReceiptPath(cwd, startedAtMs) {
  const dir = path.join(cwd, ACCEPTANCE_RECEIPT_DIR);
  if (!fs.existsSync(dir)) return null;
  const candidates = fs.readdirSync(dir)
    .filter((name) => name.startsWith(TAIL_RECEIPT_PREFIX) && name.endsWith(TAIL_RECEIPT_SUFFIX))
    .map((name) => {
      const fullPath = path.join(dir, name);
      return {fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs};
    })
    .filter((entry) => entry.mtimeMs >= startedAtMs - RECEIPT_MTIME_TOLERANCE_MS)
    .sort((left, right) => right.mtimeMs - left.mtimeMs);
  return candidates[0]?.fullPath ?? null;
}

function parseTailChildEntry(cmd, cwd) {
  const artifactPath = cmd.artifactIdentity?.path ?? cmd.requiredArtifact?.path ?? null;
  const diskDigest = artifactPath ? sha256File(path.resolve(cwd, artifactPath)) : null;
  const reportedDigest = cmd.artifactIdentity?.sha256 ?? null;
  const digestMatches = diskDigest !== null &&
    (reportedDigest === null || reportedDigest === diskDigest);
  const ok = cmd.exitCode === 0 && (artifactPath === null || digestMatches);
  const child = {
    id: cmd.id,
    argv: [cmd.executable, ...(Array.isArray(cmd.argv) ? cmd.argv : [])].filter(Boolean),
    exitStatus: cmd.exitCode ?? 1,
    status: cmd.status ?? null,
    artifactPath,
    artifactDigest: digestMatches ? diskDigest : null,
  };
  return {ok, child};
}

function collectHardeningTailChildren(cwd, startedAtMs) {
  const receiptPath = latestTailReceiptPath(cwd, startedAtMs);
  if (!receiptPath) return {ok: false, children: []};
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(receiptPath, UTF8));
  } catch {
    return {ok: false, children: []};
  }
  const commands = Array.isArray(parsed?.commands) ? parsed.commands : [];
  if (commands.length === 0) return {ok: false, children: []};
  const evaluated = commands.map((cmd) => parseTailChildEntry(cmd, cwd));
  const ok = parsed.passed === true && evaluated.every((item) => item.ok);
  return {ok, children: evaluated.map((item) => item.child)};
}

function formatVerdictLine(prefix, verdict) {
  if (!verdict) return '';
  return `${prefix} own=${verdict.ownResult} (retried=${verdict.ownPassedOnRetry}) ` +
    `inherited=${verdict.inheritedPassedOnRetry} effective=${verdict.effectiveVerdict}` +
    `${verdict.historicalDetailIncomplete ? VERDICT_LABEL.HISTORICAL_INCOMPLETE_SUFFIX : ''}`;
}

function logVerdict(prefix, verdict) {
  const line = formatVerdictLine(prefix, verdict);
  if (line) console.log(line);
  for (const detail of formatQualifiedVerdictLines(verdict, VERDICT_LABEL.FIRST_FAILURE_PREFIX)) {
    console.log(detail);
  }
}

function logPlanDecision(headSha, plan) {
  if (plan.existing?.outcome === OUTCOME.UNAVAILABLE) {
    console.log(
      `[release-proof] durable receipt unavailable (${plan.existing.because}); ` +
      FALLBACK_TO_RUNNING,
    );
  } else {
    console.log(`[release-proof] no durable receipt for ${headSha}; running once`);
  }
  if (plan.mode === RELEASE_PROOF_MODE.REUSE_EXACT_CORPUS) {
    console.log(
      `[release-proof] reuse ${PROOF.CORPUS_FULL} for ${headSha} ` +
      `(${plan.corpusProof.objectSha})`,
    );
    logVerdict(VERDICT_LABEL.CITED_CORPUS, plan.corpusProof.verdict);
  } else if (plan.mode === RELEASE_PROOF_MODE.INCREMENTAL_CORPUS) {
    console.log(
      `[release-proof] incremental reuse ${PROOF.CORPUS_FULL} from ancestor ` +
      `${plan.baseSha} (${plan.baseProof.objectSha}); ` +
      `running ${plan.planned.length} affected/tail test(s)`,
    );
    logVerdict(VERDICT_LABEL.ANCESTOR_CORPUS, plan.baseProof.verdict);
  } else if (plan.baseSha && plan.incrementalReasons?.length > 0) {
    console.log(
      `[release-proof] ancestor ${plan.baseSha} incremental plan not admitted ` +
      `(${plan.incrementalReasons.join(REASON_SEPARATOR)}); running full corpus`,
    );
  }
}

function executeReleaseStep(step, {cwd, sectionsFile, retryLedgerFile}) {
  console.log(`[release-proof] ${step.label}`);
  const startedAtMs = Date.now();
  const spawnOptions = {
    cwd,
    env: buildStepEnv(process.env, sectionsFile, retryLedgerFile),
    stdio: step.input === undefined ? STDIO_INHERIT : [...STDIO_INPUT_INHERIT],
    ...(step.input === undefined ? {} : {input: step.input}),
  };
  const result = spawnSync(step.command, step.args, spawnOptions);
  let exitStatus = result.error ? null : result.status;
  let children;
  if (step.label === RELEASE_COMMAND_LABEL.HARDENING_TAIL) {
    const tail = collectHardeningTailChildren(cwd, startedAtMs);
    children = tail.children;
    if (exitStatus === 0 && !tail.ok) exitStatus = 1;
  }
  return {
    error: result.error ?? null,
    exitStatus,
    record: {
      label: step.label, argv: [step.command, ...step.args], exitStatus,
      ...(children ? {children} : {}),
    },
  };
}

function main() {
  const cwd = process.cwd();
  const remote = process.env.LAGRANGE_PROOF_REMOTE || DEFAULT_REMOTE;
  const headSha = gitOutput(GIT_HEAD_ARGS, cwd);
  const plan = resolveReleaseProofPlan({headSha, remote, cwd, env: process.env});

  if (plan.mode === RELEASE_PROOF_MODE.REUSE_RELEASE) {
    console.log(
      `[release-proof] reuse ${PROOF.RELEASE_FULL} for ${headSha} ` +
      `(${plan.existing.objectSha})`,
    );
    logVerdict(VERDICT_LABEL.REUSE, plan.existing.verdict);
    process.exit(0);
  }

  logPlanDecision(headSha, plan);
  const candidate = describeCandidate({cwd});
  const sectionsFile = openExecutionSections(path.resolve(cwd, EXECUTION_SECTIONS_PATH));
  const reportFile = path.resolve(cwd, EXECUTION_REPORT_PATH);
  const retryLedgerFile = path.join(os.tmpdir(), `lagrange-release-retry-${headSha}-${process.pid}.json`);
  const commands = [];

  function writeReport() {
    writeExecutionReport(reportFile, buildExecutionReport({
      candidate,
      producer: defaultProducer(),
      commands,
      planned: plan.planned,
      reusedProofs: plan.reusedProofs,
      runs: readExecutionRuns(sectionsFile),
    }));
    console.log(`[release-proof] execution report ${reportFile}`);
  }

  try {
    for (const step of plan.steps) {
      const outcome = executeReleaseStep(step, {cwd, sectionsFile, retryLedgerFile});
      commands.push(outcome.record);
      if (outcome.error) {
        writeReport();
        throw outcome.error;
      }
      if (outcome.exitStatus !== 0) {
        writeReport();
        process.exit(outcome.exitStatus ?? 1);
      }
    }
    writeReport();
    console.log(`[release-proof] complete ${PROOF.RELEASE_FULL} for ${headSha}`);
    console.log(`${PERSIST_HINT_PREFIX}${PROOF.RELEASE_FULL} ${headSha}` +
      `${REPORT_HINT_FLAG}${EXECUTION_REPORT_PATH}`);
  } finally {
    fs.rmSync(retryLedgerFile, {force: true});
  }
}

if (isDirectExecution(import.meta.url, process.argv[1])) {
  main();
}

export {
  RELEASE_PROOF_MODE,
  buildStepEnv,
  collectHardeningTailChildren,
  resolveReleaseProofPlan,
};
