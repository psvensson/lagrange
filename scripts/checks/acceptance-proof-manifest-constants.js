import {
  DEADLINE_EXHAUSTED_REASON,
  DEFAULT_DRAIN_RESERVE_MS,
  DEFAULT_TERMINATE_GRACE_MS,
  DRAIN_RESERVE_MS_ENV,
  PARENT_DEADLINE_AT_MS_ENV,
} from '../predecessor-progress-constants.js';

export const ACCEPTANCE_MANIFEST_SCHEMA_VERSION = 1;
export const DEFAULT_ACCEPTANCE_MANIFEST =
  'test/manifests/project-hardening-proof-manifest.json';

export const ACCEPTANCE_PROOF = Object.freeze({
  HASH_ALGORITHM: 'sha256',
  HASH_ENCODING: 'hex',
  PARENT_SEGMENT: '..',
  SKIPPED_STATUS: 'skipped',
  COMMAND_FIELD: 'command',
  SHELL_FIELD: 'shell',
  MAX_EXIT_CODE: 255,
  MANIFEST_OBJECT_REQUIRED: 'manifest must be an object',
  MANIFEST_ID_REQUIRED: 'id must be a non-empty string',
  ENVIRONMENT_CONTRACT_REQUIRED:
    'environment must declare inherit:boolean and string set values',
  COMMANDS_REQUIRED: 'commands must be a non-empty ordered array',
  TEXT_ENCODING: 'utf8',
  MISSING_ERROR: 'missing',
  TIMEOUT_ERROR_CODE: 'ETIMEDOUT',
  TERMINATION_SIGNAL: 'SIGTERM',
  MANIFEST_DRIFT_REASON: 'manifest drifted while the proof run was active',
  STATUS_PASS: 'PASS',
  STATUS_FAIL: 'FAIL',
  STATUS_NOT_RUN: 'NOT_RUN',
  PRIOR_COMMAND_FAILED: 'a prior manifest command failed',
  PATH_SEPARATOR: '/',
  PRODUCER: 'acceptance-proof-manifest-runner',
  FIDELITY: 'deterministic-acceptance-manifest',
  FALLBACK_MANIFEST_ID: 'acceptance-manifest',
  INVALID_MANIFEST_ID: 'invalid-acceptance-manifest',
  // Explicit per-state counts. A bare `N/6` reads as "6 minus N failed", but
  // the manifest FAILS FAST: everything after the first failure is NOT_RUN, so
  // `1/6` meant one failure and four unexecuted commands. That misreading cost
  // a diagnosis cycle on 2026-08-19.
  SUMMARY_INDENT: '  ',
  SUMMARY_LABEL_WIDTH: 8,
  FIRST_FAILURE_LABEL: 'first failure: ',
  // A captured command's stdout as raw text, beside its artifact.
  CAPTURED_STDOUT_SUFFIX: '.stdout.txt',
  FLAG_MANIFEST: '--manifest',
  FLAG_SCENARIO: '--scenario',
  FLAG_RECEIPT_DIR: '--receipt-dir',
  PARENT_DEADLINE_AT_MS_ENV,
  DRAIN_RESERVE_MS_ENV,
  DEFAULT_DRAIN_RESERVE_MS,
  DEFAULT_TERMINATE_GRACE_MS,
  DEADLINE_EXHAUSTED_REASON,
  DIAGNOSTIC_CLASS: Object.freeze({
    THERMAL_HOLD: 'thermal-hold',
    LOCK_WAIT: 'lock-wait',
    LOST_TELEMETRY: 'lost-telemetry',
    DEADLINE_DRAIN: 'deadline-drain',
    TEST_FAILURE: 'test-failure',
    UNKNOWN: 'unknown',
  }),
});
