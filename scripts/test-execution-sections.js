// The runner's side of the execution report (scripts/test-execution-report.js):
// the environment envelope, canonical execution-census vocabulary, bounded
// census journal writer, and the sections one run appends to the file its
// environment names. Holds describeEnvelope here (rather than in
// test-execution-retention.js) so the runner stays acyclic with the change
// selector and delta evaluator.

import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {MOVIELENS_DATA_RELATIVE_PATH} from './checks/change-selection-constants.js';
import {spawnGit} from './checks/git-invocation.js';
import {gitProcessEnvironment} from './checks/git-process-environment.js';
import {IMPORT_GRAPH_PATH} from './checks/impact-proof-cone-constants.js';
import {
  EXECUTION_SECTIONS_ENV, SECTION_KIND, appendExecutionSection, describeCheckout,
  fileResultRecord, readExecutionReport,
} from './test-execution-report.js';

const arrayIncludes = Function.call.bind(Array.prototype.includes);
const INSTALLED_LOCK = 'node_modules/.package-lock.json';
const DIGEST_ALGORITHM = 'sha256';
const DIGEST_ENCODING = 'hex';
const UTF8 = 'utf8';
const NEWLINE = '\n';
const EXIT_SUCCESS = 0;
const GIT_COMMON_DIR_ARGS = Object.freeze(['rev-parse', '--git-common-dir']);
const GIT_STDIO = Object.freeze(['ignore', 'pipe', 'pipe']);
const READ_ONLY_FS_CODES = Object.freeze(['EACCES', 'EPERM', 'EROFS']);

const EXECUTION_CONTEXT_ENV = 'LAGRANGE_EXECUTION_CONTEXT';
const EXECUTION_CENSUS_FILE_ENV = 'LAGRANGE_EXECUTION_CENSUS_FILE';
const EXECUTION_RUNNER_KIND_ENV = 'LAGRANGE_EXECUTION_RUNNER_KIND';
const EXECUTION_ACTOR_ENV = 'LAGRANGE_EXECUTION_ACTOR';
const GITHUB_ACTIONS_ENV = 'GITHUB_ACTIONS';
const GITHUB_ACTIONS_TRUE = 'true';
const GITHUB_ACTOR_ENV = 'GITHUB_ACTOR';
const RUNNER_ENVIRONMENT_ENV = 'RUNNER_ENVIRONMENT';
const RUNNER_ENVIRONMENT_SELF_HOSTED = 'self-hosted';
const CENSUS_EVENT_SCHEMA = 'lagrange-execution-census-event/v1';
const CENSUS_OFF = 'off';
const CENSUS_JOURNAL_DIR = 'lagrange-execution-census';
const CENSUS_JOURNAL_FILE = 'events.ndjson';
const CENSUS_JOURNAL_PREVIOUS = 'events.previous.ndjson';
const CENSUS_JOURNAL_ROTATE_BYTES = 32 * 1024 * 1024;
const UNKNOWN_ACTOR = 'unknown';

const EXECUTION_SURFACE = Object.freeze({
  AUTHOR_VERIFICATION: 'author-verification', INDEPENDENT_REVIEW: 'independent-review',
  PUBLICATION: 'publication', HOSTED_CI: 'hosted-ci',
  LOCAL_CORPUS: 'local-corpus', RELEASE_QUALIFICATION: 'release-qualification',
});
const RUNNER_KIND = Object.freeze({
  LOCAL_CONTROLLER: 'local-controller', LAB_SSH: 'lab-ssh',
  GITHUB_HOSTED: 'github-hosted', GCP_SELF_HOSTED: 'gcp-self-hosted',
  NIGHTLY_JAIL: 'nightly-jail',
});
const EXECUTION_ITEM_KIND = Object.freeze({
  TEST_FILE: 'test-file', TEST_SUBTEST: 'test-subtest', STATIC_AUDIT: 'static-audit',
  MODEL_CONTRACT: 'model-contract', MANIFEST_COMMAND: 'manifest-command',
  LIVE_E2E: 'live-e2e', GATE_CHECK: 'gate-check',
});
const PROOF_OBLIGATION = Object.freeze({
  SAFETY_SPINE: 'safety-spine', DEVELOPER_SMOKE: 'developer-smoke',
  FOCUSED_CONTRACTS: 'focused-contracts', CHANGED_TEST: 'changed-test',
  DIRECT_IMPORTER: 'direct-importer', OBSERVER: 'observer',
  IMPACT_WITNESS: 'impact-witness', COUPLED_PAIR_WITNESS: 'coupled-pair-witness',
  FULL_CORPUS: 'full-corpus', INCREMENTAL_AFFECTED: 'incremental-affected',
  PREDECESSOR_UNION: 'predecessor-union', STATIC_AUDIT: 'static-audit',
  MODEL_CONTRACT: 'model-contract', LIVE_E2E: 'live-e2e', RELEASE_TAIL: 'release-tail',
  QUEST_RECEIPT: 'quest-receipt', PRE_COMMIT_STAGED: 'pre-commit-staged',
  PRE_PUSH_RATCHET: 'pre-push-ratchet', GATE_INTEGRITY: 'gate-integrity',
  UNCLASSIFIED_DIRECT: 'unclassified-direct',
});
const EXECUTION_VERDICT = Object.freeze({
  PASS: 'pass', FAIL: 'fail', RETRIED_PASS: 'retried-pass', INTERRUPTED: 'interrupted',
  REFUSED: 'refused', NOT_RUN: 'not-run', SKIPPED_BY_INPUTS: 'skipped-by-inputs', REUSED: 'reused',
});
const REUSE_MODE = Object.freeze({
  EXACT_SHA_RECEIPT: 'exact-sha-receipt', RELEASE_CONTENT_IDENTITY: 'release-content-identity',
  INCREMENTAL_ANCESTOR_CORPUS: 'incremental-ancestor-corpus',
  SAME_SHA_CONTINUATION: 'same-sha-continuation', DELTA_CONTINUATION: 'delta-continuation',
  FROM_REPORT_METRIC: 'from-report-metric', SKIPPED_UNCHANGED_INPUTS: 'skipped-unchanged-inputs',
  SAME_CANDIDATE_COMPOSED: 'same-candidate-composed',
});
const REPEAT_CLASS = Object.freeze({
  INITIAL: 'initial', REQUIRED_REVERIFICATION: 'required_reverification',
  NECESSARY_RETRY: 'necessary_retry', ENVIRONMENT_QUALIFICATION: 'environment_qualification',
  DELIBERATE_INDEPENDENT_REPRODUCTION: 'deliberate_independent_reproduction',
  UNNECESSARY_DUPLICATE: 'unnecessary_duplicate',
});
const ATTEMPT_TRIGGER = Object.freeze({
  INITIAL: 'initial', IN_RUN_RETRY: 'in-run-retry', LAB_FAILOVER: 'lab-failover',
  CONTINUATION_AUTO: 'continuation-automatic', CONTINUATION_EXPLICIT: 'continuation-explicit',
  FORCE: 'force',
});
const CENSUS_EVENT_KIND = Object.freeze({
  RUN: 'run', ITEM: 'item', REUSE: 'reuse',
  EXECUTION_REPORT: 'execution-report', VERIFICATION: 'verification',
});

const VALID_SURFACES = Object.freeze(Object.values(EXECUTION_SURFACE));
const VALID_RUNNER_KINDS = Object.freeze(Object.values(RUNNER_KIND));
const VALID_REUSE_MODES = Object.freeze(Object.values(REUSE_MODE));
const INVALID_RUNNER_KIND_PREFIX = `invalid ${EXECUTION_RUNNER_KIND_ENV}: `;
const INVALID_SURFACE_PREFIX = 'invalid execution surface: ';
const INVALID_CONTEXT_PREFIX = `invalid ${EXECUTION_CONTEXT_ENV}: `;
const INVALID_CONTEXT_OBJECT = `${INVALID_CONTEXT_PREFIX}must be a JSON object`;
const INVALID_REUSE_MODE_PREFIX = 'invalid reuseMode: ';
const FIELD_SEPARATOR = '-';

// What the environment decides about a run's verdict. The in-run retry switch
// (LAGRANGE_RETRY_FAILED_ONCE) is not here: it only adds a recorded attempt,
// and the contract's retry policy reads the attempts, so the same unit reached
// through `npm run publish` and through `npm run check:daily` is one key.
const ENVELOPE_ENV = Object.freeze([
  'TAP_TIMEOUT', 'TAP_TIMEOUT_FLOOR', 'LAGRANGE_TEST_MACHINE_FACTOR',
  'LAGRANGE_TEST_MAX_OLD_SPACE_MB', 'NODE_OPTIONS', 'CI', GITHUB_ACTIONS_ENV,
]);
// Untracked inputs tests read, which the tree does not bind: the generated
// import graph and the digest-pinned dataset (absent is a value too).
const ENVELOPE_INPUTS = Object.freeze([IMPORT_GRAPH_PATH, MOVIELENS_DATA_RELATIVE_PATH]);
// The inputs a proof checkout's preparation generates from its commit
// (scripts/checks/proof-checkout-preparation.js): in an exact checkout
// prepared from the sha the key binds, that sha decides their bytes, and the
// controller's own copy says nothing about them.
const GENERATED_INPUTS = Object.freeze([IMPORT_GRAPH_PATH]);
const PREPARED_FROM_COMMIT = 'prepared-from-commit';

let runCounter = 0;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fileDigest(file) {
  return fs.existsSync(file) ?
    createHash(DIGEST_ALGORITHM).update(fs.readFileSync(file)).digest(DIGEST_ENCODING) : null;
}

/**
 * Deterministic runner-kind classification from explicit env override or
 * GitHub Actions runner metadata. Fails closed on an invalid explicit value.
 * @param {Object} [env]
 * @return {string}
 */
function resolveRunnerKind(env = process.env) {
  const explicit = env?.[EXECUTION_RUNNER_KIND_ENV];
  if (typeof explicit === 'string' && explicit.trim().length > 0) {
    const normalized = explicit.trim();
    if (!arrayIncludes(VALID_RUNNER_KINDS, normalized)) {
      throw new Error(`${INVALID_RUNNER_KIND_PREFIX}${normalized}`);
    }
    return normalized;
  } else if (env?.[GITHUB_ACTIONS_ENV] === GITHUB_ACTIONS_TRUE) {
    return env?.[RUNNER_ENVIRONMENT_ENV] === RUNNER_ENVIRONMENT_SELF_HOSTED ?
      RUNNER_KIND.GCP_SELF_HOSTED :
      RUNNER_KIND.GITHUB_HOSTED;
  }
  return RUNNER_KIND.LOCAL_CONTROLLER;
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!isPlainObject(value)) return value;
  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) sorted[key] = canonicalValue(value[key]);
  }
  return sorted;
}

function canonicalJson(value) {
  return JSON.stringify(canonicalValue(value));
}

/**
 * Cryptographic fingerprint of a canonicalized execution envelope.
 * @param {Object|null} envelope
 * @return {string|null}
 */
function envelopeFingerprint(envelope) {
  if (!isPlainObject(envelope)) return null;
  return createHash(DIGEST_ALGORITHM)
    .update(canonicalJson(envelope))
    .digest(DIGEST_ENCODING);
}

/**
 * What an execution ran in, beyond the tree: a runner records it in its start
 * section (each host its own) and the key binds the controller's, so evidence
 * never crosses an environment.
 * @param {string} checkoutRoot
 * @param {Object} [env]
 * @param {{prepared?: boolean}} [options]
 * @return {Object}
 */
function describeEnvelope(checkoutRoot, env = process.env, {prepared = false} = {}) {
  const variables = {};
  for (let index = 0; index < ENVELOPE_ENV.length; index += 1) {
    variables[ENVELOPE_ENV[index]] = env[ENVELOPE_ENV[index]] ?? null;
  }
  const inputs = {};
  for (let index = 0; index < ENVELOPE_INPUTS.length; index += 1) {
    const input = ENVELOPE_INPUTS[index];
    inputs[input] = prepared && arrayIncludes(GENERATED_INPUTS, input) ? PREPARED_FROM_COMMIT :
      fileDigest(path.join(checkoutRoot, input));
  }
  return {
    node: process.version,
    host: os.hostname(),
    platform: process.platform,
    arch: process.arch,
    runnerKind: resolveRunnerKind(env),
    lockInstalledDigest: fileDigest(path.join(checkoutRoot, INSTALLED_LOCK)),
    inputs,
    env: variables,
  };
}

/**
 * Normalize an execution envelope for cross-commit delta matching: keeps every
 * runtime invariant exact while dropping commit-derived generated inputs.
 * @param {Object} envelope
 * @return {Object|null}
 */
const ENVELOPE_DELTA_FIELDS = Object.freeze([
  'node', 'host', 'platform', 'arch', 'runnerKind', 'lockInstalledDigest', 'env',
]);

function envelopeForDeltaComparison(envelope) {
  if (!isPlainObject(envelope)) return null;
  const inputs = {};
  for (const input of ENVELOPE_INPUTS) {
    if (!arrayIncludes(GENERATED_INPUTS, input)) inputs[input] = envelope.inputs?.[input] ?? null;
  }
  const normalized = {inputs};
  for (const field of ENVELOPE_DELTA_FIELDS) normalized[field] = envelope[field] ?? null;
  return normalized;
}

function defaultActor(env) {
  const explicit = env?.[EXECUTION_ACTOR_ENV] || env?.[GITHUB_ACTOR_ENV];
  if (typeof explicit === 'string' && explicit.trim().length > 0) return explicit.trim();
  try {
    return os.userInfo().username || UNKNOWN_ACTOR;
  } catch {
    return UNKNOWN_ACTOR;
  }
}

function assertValidSurface(surface) {
  if (!arrayIncludes(VALID_SURFACES, surface)) {
    throw new Error(`${INVALID_SURFACE_PREFIX}${surface}`);
  }
  return surface;
}

function assertValidRunnerKindValue(value) {
  if (!arrayIncludes(VALID_RUNNER_KINDS, value)) {
    throw new Error(`${INVALID_RUNNER_KIND_PREFIX}${value}`);
  }
  return value;
}

/**
 * Parse LAGRANGE_EXECUTION_CONTEXT from env; null when absent, throws when malformed.
 * @param {Object} [env]
 * @return {Object|null}
 */
function readInvocationContext(env = process.env) {
  const raw = env?.[EXECUTION_CONTEXT_ENV];
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  let parsed;
  try {
    parsed = JSON.parse(String(raw));
  } catch (error) {
    throw new Error(`${INVALID_CONTEXT_PREFIX}${error.message}`);
  }
  if (!isPlainObject(parsed)) throw new Error(INVALID_CONTEXT_OBJECT);
  if (parsed.surface !== undefined) assertValidSurface(parsed.surface);
  if (parsed.runnerKind !== undefined) assertValidRunnerKindValue(parsed.runnerKind);
  return parsed;
}

/**
 * Build a validated execution invocation context by merging inherited env context
 * with explicit overrides.
 * @param {Object} [overrides]
 * @param {Object} [env]
 * @return {Object}
 */
function nonEmptyOr(value, fallback) {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

function describeInvocationContext(overrides = {}, env = process.env) {
  const merged = {...(readInvocationContext(env) ?? {})};
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (value !== undefined) merged[key] = value;
  }
  const surface = assertValidSurface(merged.surface ?? EXECUTION_SURFACE.AUTHOR_VERIFICATION);
  const runnerKind = assertValidRunnerKindValue(merged.runnerKind ?? resolveRunnerKind(env));
  const fallbackId = `${surface}${FIELD_SEPARATOR}${process.pid}${FIELD_SEPARATOR}${Date.now()}`;
  return {
    ...merged, surface, runnerKind,
    invocationId: nonEmptyOr(merged.invocationId, fallbackId),
    actor: nonEmptyOr(merged.actor, defaultActor(env)),
    force: merged.force === true,
  };
}

function serializeInvocationContext(ctx) {
  return JSON.stringify(ctx);
}

/**
 * Resolve the bounded execution census journal path:
 * `<git-common-dir>/lagrange-execution-census/events.ndjson` unless overridden
 * by LAGRANGE_EXECUTION_CENSUS_FILE (or disabled via `'off'`).
 * @param {string} [cwd]
 * @param {Object} [env]
 * @return {string|null}
 */
function resolveCensusJournalPath(cwd = process.cwd(), env = process.env) {
  const configured = env?.[EXECUTION_CENSUS_FILE_ENV];
  if (configured === CENSUS_OFF) return null;
  if (typeof configured === 'string' && configured.trim().length > 0) {
    return path.resolve(cwd, configured.trim());
  }
  const common = spawnGit([...GIT_COMMON_DIR_ARGS], {
    cwd, encoding: UTF8, env: gitProcessEnvironment(), stdio: [...GIT_STDIO],
  });
  if (common?.status !== EXIT_SUCCESS) return null;
  const resolved = String(common.stdout || '').trim();
  if (!resolved) return null;
  return path.join(path.resolve(cwd, resolved), CENSUS_JOURNAL_DIR, CENSUS_JOURNAL_FILE);
}

function rotateCensusJournal(journalPath) {
  if (!fs.existsSync(journalPath)) return;
  const size = fs.statSync(journalPath).size;
  if (size < CENSUS_JOURNAL_ROTATE_BYTES) return;
  fs.renameSync(journalPath, path.join(path.dirname(journalPath), CENSUS_JOURNAL_PREVIOUS));
}

/**
 * Append one canonical census event to the bounded census journal.
 * Returns the journal path when written, or null when disabled/unavailable.
 * @param {string} cwd
 * @param {Object} event
 * @param {Object} [env]
 * @return {string|null}
 */
function appendCensusEvent(cwd, event, env = process.env) {
  const journalPath = resolveCensusJournalPath(cwd, env);
  if (!journalPath) return null;
  const record = {
    schema: CENSUS_EVENT_SCHEMA,
    recordedAt: event.recordedAt ?? new Date().toISOString(),
    ...event,
  };
  try {
    fs.mkdirSync(path.dirname(journalPath), {recursive: true});
    rotateCensusJournal(journalPath);
    fs.appendFileSync(journalPath, `${JSON.stringify(record)}${NEWLINE}`, UTF8);
    return journalPath;
  } catch (error) {
    if (arrayIncludes(READ_ONLY_FS_CODES, error?.code)) return null;
    throw error;
  }
}

/**
 * Archive an execution report (object or file path) into the census journal
 * before temporary worktrees are removed.
 * @param {string} cwd
 * @param {Object|string} reportOrPath
 * @param {Object|null} [context]
 * @param {Object} [env]
 * @return {string|null}
 */
function archiveExecutionReportToCensus(cwd, reportOrPath, context = null, env = process.env) {
  const report = typeof reportOrPath === 'string' ?
    readExecutionReport(reportOrPath) : reportOrPath;
  if (!isPlainObject(report) || !Array.isArray(report.runs)) return null;
  const invocation = isPlainObject(context) ?
    describeInvocationContext(context, env) :
    (isPlainObject(report.invocation) ? report.invocation : describeInvocationContext({}, env));
  return appendCensusEvent(cwd, {
    eventKind: CENSUS_EVENT_KIND.EXECUTION_REPORT,
    invocation,
    report,
  }, env);
}

/**
 * Build a timed file result record carrying explicit timing and trigger fields.
 * @param {string} file
 * @param {Object} observed
 * @param {{retry?: Object|null, trigger?: string|null, retryTrigger?: string|null}} [meta]
 * @return {Object}
 */
function buildTimedFileResultRecord(file, observed, meta = {}) {
  const first = {
    ...observed,
    file,
    durationMs: observed?.durationMs ?? observed?.elapsedMs,
    trigger: meta.trigger ?? observed?.trigger ?? null,
  };
  const second = meta.retry ? {
    ...meta.retry,
    file,
    durationMs: meta.retry.durationMs ?? meta.retry.elapsedMs,
    trigger: meta.retryTrigger ?? meta.retry.trigger ?? ATTEMPT_TRIGGER.IN_RUN_RETRY,
  } : null;
  return fileResultRecord(first, second);
}

/**
 * Append a typed static-audit / model-contract / gate-check section.
 * @param {string|null} sectionsPath
 * @param {Object} payload
 * @return {Object}
 */
function appendAuditSection(sectionsPath, payload) {
  const section = {
    kind: SECTION_KIND.AUDIT,
    itemKind: payload.itemKind ?? EXECUTION_ITEM_KIND.STATIC_AUDIT,
    obligation: payload.obligation ?? PROOF_OBLIGATION.STATIC_AUDIT,
    ...payload,
  };
  if (sectionsPath) appendExecutionSection(sectionsPath, section);
  return section;
}

/**
 * Append a typed reuse-claim section; validates reuseMode against REUSE_MODE.
 * @param {string|null} sectionsPath
 * @param {Object} payload
 * @return {Object}
 */
function appendReuseSection(sectionsPath, payload) {
  if (!arrayIncludes(VALID_REUSE_MODES, payload?.reuseMode)) {
    throw new Error(`${INVALID_REUSE_MODE_PREFIX}${payload?.reuseMode}`);
  }
  const section = {kind: SECTION_KIND.REUSE, ...payload};
  if (sectionsPath) appendExecutionSection(sectionsPath, section);
  return section;
}

function resolveSectionRunMeta(meta, env) {
  const overrides = {};
  if (meta.jobs !== undefined) overrides.jobs = meta.jobs;
  if (meta.lane !== undefined) overrides.lane = meta.lane;
  const invocation = describeInvocationContext(overrides, env);
  const jobs = Number.isInteger(meta.jobs) && meta.jobs > 0 ?
    meta.jobs : (Number.isInteger(invocation.jobs) ? invocation.jobs : null);
  const lane = nonEmptyOr(meta.lane, nonEmptyOr(invocation.lane, null));
  const obligationMap = isPlainObject(meta.obligationMap) ? meta.obligationMap :
    (isPlainObject(invocation.obligationMap) ? invocation.obligationMap : null);
  const trigger = nonEmptyOr(invocation.trigger, null);
  return {invocation, jobs, lane, obligationMap, trigger};
}

// The execution report's runner sections (scripts/test-execution-report.js):
// appends START/FILE/END to LAGRANGE_EXECUTION_REPORT when set, and records
// the completed run to the bounded census journal when enabled.
function executionSections(files, env = process.env, meta = {}) {
  const cwd = meta.cwd ?? process.cwd();
  const file = env[EXECUTION_SECTIONS_ENV] || null;
  const runStartedMs = Date.now();
  const startedAt = new Date(runStartedMs).toISOString();
  runCounter += 1;
  const runId = `${os.hostname()}${FIELD_SEPARATOR}${process.pid}` +
    `${FIELD_SEPARATOR}${runStartedMs}${FIELD_SEPARATOR}${runCounter}`;
  const {invocation, jobs, lane, obligationMap, trigger} = resolveSectionRunMeta(meta, env);
  const checkout = describeCheckout(cwd);
  const envelope = describeEnvelope(cwd, env);
  const planned = [...files];
  const obligations = obligationMap ? {obligationMap} : {};

  if (file) {
    appendExecutionSection(file, {
      kind: SECTION_KIND.START, runId, startedAt, jobs, lane, invocation, ...obligations,
      argv: process.argv.slice(2), checkout, envelope, planned,
    });
  }
  return {
    settled(result, retry = null) {
      if (!file) return;
      appendExecutionSection(file, {
        kind: SECTION_KIND.FILE, runId,
        result: buildTimedFileResultRecord(result.file, result, {retry, trigger}),
      });
    },
    end(summary, retried, exitStatus) {
      const finishedMs = Date.now();
      const finishedAt = new Date(finishedMs).toISOString();
      const durationMs = Math.max(0, finishedMs - runStartedMs);
      const results = summary.results.map((result) =>
        buildTimedFileResultRecord(result.file, result, {
          retry: retried.get(result.file) || null, trigger,
        }));
      if (file) {
        appendExecutionSection(file, {
          kind: SECTION_KIND.END, runId, finishedAt, durationMs, exitStatus, results,
        });
      }
      appendCensusEvent(cwd, {
        eventKind: CENSUS_EVENT_KIND.RUN, runId, startedAt, finishedAt, durationMs,
        jobs, lane, invocation, ...obligations, checkout, envelope,
        envFingerprint: envelopeFingerprint(envelope), planned, results, exitStatus, complete: true,
      }, env);
    },
  };
}

export {
  ATTEMPT_TRIGGER, CENSUS_EVENT_KIND, CENSUS_EVENT_SCHEMA, CENSUS_JOURNAL_DIR,
  CENSUS_JOURNAL_FILE, CENSUS_JOURNAL_PREVIOUS, CENSUS_JOURNAL_ROTATE_BYTES, CENSUS_OFF,
  EXECUTION_CENSUS_FILE_ENV, EXECUTION_CONTEXT_ENV, EXECUTION_ITEM_KIND,
  EXECUTION_RUNNER_KIND_ENV, EXECUTION_SURFACE, PROOF_OBLIGATION, REPEAT_CLASS, REUSE_MODE,
  RUNNER_KIND, EXECUTION_VERDICT, appendAuditSection, appendCensusEvent, appendReuseSection,
  archiveExecutionReportToCensus, buildTimedFileResultRecord, canonicalJson, describeEnvelope,
  describeInvocationContext, envelopeFingerprint, envelopeForDeltaComparison, executionSections,
  readInvocationContext, resolveCensusJournalPath, resolveRunnerKind, serializeInvocationContext,
};
