#!/usr/bin/env node

import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {
  PROOF_MODE,
  PUSH_FULL_CORPUS_ENV,
  SELECTION_REFUSED,
} from './checks/change-selection-constants.js';
import {spawnGit} from './checks/git-invocation.js';
import {
  findNearestProvenCorpusAncestor,
  planIncrementalReleaseProof,
} from './incremental-release-proof.js';
import {
  OUTCOME, PROOF, RESOLUTION, defaultProducer, describeCandidate, proofRef, resolveProof,
} from './proof-authority.js';
import {wholeCorpusFiles} from './plan-test-lane.js';
import {
  EXECUTION_REPORT_PATH, EXECUTION_SECTIONS_ENV, EXECUTION_SECTIONS_PATH,
  buildExecutionReport, openExecutionSections, readExecutionRuns, writeExecutionReport,
} from './test-execution-report.js';

const GIT_FAILED_FALLBACK = 'git failed';
const FALLBACK_TO_RUNNING = 'running proof rather than claiming reuse';
const PERSIST_HINT_PREFIX =
  '[release-proof] persist with: node scripts/proof-authority.js record ';
const REPORT_HINT_FLAG = ' --report ';
const DEFAULT_REMOTE = 'origin';
const CLASSIFIED_RUNNER_SCRIPT = 'scripts/run-classified-test-files.js';
const STDIN_FLAG = '--stdin';
const INCREMENTAL_STEP_LABEL = 'incremental-affected-tests';
const RETRY_FAILED_ONCE_ENV = 'LAGRANGE_RETRY_FAILED_ONCE';
const RETRY_DISABLED = '0';
const NEWLINE = '\n';
const REASON_SEPARATOR = '; ';
const GIT_HEAD_ARGS = Object.freeze(['rev-parse', 'HEAD']);
const NO_REASONS = Object.freeze([]);
const STDIO_INPUT_INHERIT = Object.freeze(['pipe', 'inherit', 'inherit']);
const STDIO_INHERIT = 'inherit';
const RELEASE_PROOF_MODE = Object.freeze({
  REUSE_RELEASE: 'reuse-release',
  REUSE_EXACT_CORPUS: 'reuse-exact-corpus',
  INCREMENTAL_CORPUS: 'incremental-corpus',
  FULL_CORPUS: 'full-corpus',
});

const STEPS = Object.freeze([
  Object.freeze({
    label: 'complete-ci-proof',
    command: 'npm',
    args: ['run', 'test:ci'],
  }),
  Object.freeze({
    label: 'release-hardening-tail',
    command: process.execPath,
    args: [
      'scripts/run-project-hardening-acceptance.js',
      '--manifest',
      'test/manifests/project-hardening-proof-release-tail-manifest.json',
    ],
  }),
]);

const STEPS_WITH_PROVEN_CORPUS = Object.freeze([
  Object.freeze({
    label: 'complete-ci-static-proof',
    command: 'npm',
    args: ['run', 'test:static'],
  }),
  Object.freeze({
    label: 'complete-ci-model-contracts',
    command: 'npm',
    args: ['run', 'model:contracts'],
  }),
  Object.freeze({
    label: 'complete-ci-chart-endpoint-sync',
    command: 'npm',
    args: ['run', 'test:chart:endpoint-sync'],
  }),
  STEPS[1],
]);

const [STATIC_STEP, MODEL_STEP, CHART_STEP, TAIL_STEP] = STEPS_WITH_PROVEN_CORPUS;

function gitOutput(args, cwd = process.cwd()) {
  const result = spawnGit(args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || GIT_FAILED_FALLBACK).trim());
  }
  return result.stdout.trim();
}

function buildIncrementalStep(files) {
  return Object.freeze({
    label: INCREMENTAL_STEP_LABEL,
    command: process.execPath,
    args: [CLASSIFIED_RUNNER_SCRIPT, STDIN_FLAG],
    input: `${files.join(NEWLINE)}${NEWLINE}`,
  });
}

function buildStepEnv(env, sectionsFile) {
  return {
    ...env,
    [EXECUTION_SECTIONS_ENV]: sectionsFile,
    [RETRY_FAILED_ONCE_ENV]: RETRY_DISABLED,
  };
}

function isIncrementalPlanAdmitted(incremental) {
  return incremental.admitted === true &&
    incremental.mode === PROOF_MODE.CHANGE_PROOF &&
    incremental.status !== SELECTION_REFUSED &&
    incremental.files.length > 0;
}

function fullCorpusPlan({existing, corpusFiles, cwd, baseSha = null, reasons = NO_REASONS}) {
  return {
    mode: RELEASE_PROOF_MODE.FULL_CORPUS,
    existing,
    ...(baseSha ? {baseSha} : {}),
    incrementalReasons: reasons,
    steps: STEPS,
    planned: corpusFiles(cwd),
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
      planned: incremental.files,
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
  return {
    headSha: options.headSha,
    remote: options.remote || DEFAULT_REMOTE,
    cwd: options.cwd || process.cwd(),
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
  } else if (plan.mode === RELEASE_PROOF_MODE.INCREMENTAL_CORPUS) {
    console.log(
      `[release-proof] incremental reuse ${PROOF.CORPUS_FULL} from ancestor ` +
      `${plan.baseSha} (${plan.baseProof.objectSha}); ` +
      `running ${plan.planned.length} affected test(s)`,
    );
  } else if (plan.baseSha && plan.incrementalReasons?.length > 0) {
    console.log(
      `[release-proof] ancestor ${plan.baseSha} incremental plan not admitted ` +
      `(${plan.incrementalReasons.join(REASON_SEPARATOR)}); running full corpus`,
    );
  }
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
    process.exit(0);
  }

  logPlanDecision(headSha, plan);

  // The execution report the receipt is recorded from: the candidate taken
  // before anything runs, every step's exit status, the corpus manifest the run
  // owes (or the corpus receipt it lawfully reused), and the runner sections
  // every test process appends (scripts/test-execution-report.js).
  const candidate = describeCandidate({cwd});
  const sectionsFile = openExecutionSections(path.resolve(cwd, EXECUTION_SECTIONS_PATH));
  const reportFile = path.resolve(cwd, EXECUTION_REPORT_PATH);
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

  for (const step of plan.steps) {
    console.log(`[release-proof] ${step.label}`);
    const spawnOptions = {
      cwd,
      env: buildStepEnv(process.env, sectionsFile),
      stdio: step.input === undefined ? STDIO_INHERIT : [...STDIO_INPUT_INHERIT],
      ...(step.input === undefined ? {} : {input: step.input}),
    };
    const result = spawnSync(step.command, step.args, spawnOptions);
    commands.push({
      label: step.label,
      argv: [step.command, ...step.args],
      exitStatus: result.error ? null : result.status,
    });
    if (result.error) {
      writeReport();
      throw result.error;
    }
    if (result.status !== 0) {
      writeReport();
      process.exit(result.status ?? 1);
    }
  }

  writeReport();
  console.log(`[release-proof] complete ${PROOF.RELEASE_FULL} for ${headSha}`);
  console.log(`${PERSIST_HINT_PREFIX}${PROOF.RELEASE_FULL} ${headSha}` +
    `${REPORT_HINT_FLAG}${EXECUTION_REPORT_PATH}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main();
}

export {
  RELEASE_PROOF_MODE,
  buildStepEnv,
  resolveReleaseProofPlan,
};
