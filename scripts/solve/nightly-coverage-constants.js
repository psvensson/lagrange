// Canonical constants owner for Step 5 nightly coverage visibility,
// independent missing-night evaluation, delivery retry, and bounded catch-up.

export const NIGHTLY_SUMMARY_SCHEMA = 'nightly-lab-summary/1';
export const NIGHTLY_COVERAGE_STATUS_SCHEMA = 'nightly-coverage-status/1';
export const NIGHTLY_DELIVERY_RETRY_SCHEMA = 'nightly-delivery-retry/1';
export const NIGHTLY_CATCHUP_PLAN_SCHEMA = 'nightly-catchup-plan/1';
export const NIGHTLY_CATCHUP_RESULT_SCHEMA = 'nightly-catchup-result/1';
export const NIGHTLY_CONVERGENCE_PROBES_SCHEMA = 'nightly-convergence-probes/1';
export const NIGHTLY_DELIVERY_STATE_SCHEMA = 'nightly-delivery-state/1';

export const NIGHTLY_DISPOSITION = Object.freeze({
  VERIFIED: 'verified',
  VALID_REUSE: 'valid-reuse',
  MISSED_ADMISSION: 'missed-admission',
  UNAVAILABLE_STAFF: 'unavailable-staff',
  FAILED_EXECUTION: 'failed-execution',
  DELIVERY_FAILURE: 'delivery-failure',
  IN_PROGRESS: 'in-progress',
});

export const NIGHTLY_PHASE_DISPOSITION = Object.freeze({
  PASSED: 'passed',
  VALID_REUSE: 'valid-reuse',
  FAILED: 'failed',
  OUTSTANDING: 'outstanding',
  UNAVAILABLE_STAFF: 'unavailable-staff',
  ERROR: 'error',
});

export const CONVERGENCE_PROBE_DISPOSITION = Object.freeze({
  PASSED: 'passed',
  FAILED: 'failed',
  OUTSTANDING: 'outstanding',
  UNSTAFFED: 'unstaffed',
});

export const NIGHTLY_DELIVERY_DISPOSITION = Object.freeze({
  DELIVERED: 'delivered',
  DELIVERY_FAILURE: 'delivery-failure',
  NOT_DELIVERED: 'not-delivered',
  NOT_APPLICABLE: 'not-applicable',
});

export const NIGHTLY_DELIVERY_STAGE = Object.freeze({
  EVIDENCE_UPLOAD: 'evidence-upload',
  STATUS_REPORT: 'status-report',
  COMPLETE: 'complete',
});

export const NIGHTLY_CUSTODY_STATE = Object.freeze({
  VERIFIED: 'verified',
  MISSING: 'missing',
  INVALID: 'invalid',
});

export const NIGHTLY_CONTROLLER_STATE = Object.freeze({
  COMMISSIONED: 'commissioned',
  UNCOMMISSIONED_HOST: 'uncommissioned-host',
  UNREADABLE: 'unreadable',
});

export const NIGHTLY_CONTROLLER_REASON = Object.freeze({
  DIRECTORY_PRESENT: 'controller-directory-present',
  DIRECTORY_ABSENT: 'controller-directory-absent',
  DIRECTORY_UNREADABLE: 'controller-directory-unreadable',
  ACCOUNT_UNAVAILABLE: 'controller-account-unavailable',
});

export const NIGHTLY_PROOF_SOURCE = Object.freeze({
  LOCAL_GIT_REFS: 'local-git-refs',
  EXPLICIT_RECEIPTS: 'explicit-receipts',
  NONE: 'none',
});

export const NIGHTLY_FRESHNESS_STATE = Object.freeze({
  KNOWN: 'known',
  UNKNOWN: 'unknown',
});

export const NIGHTLY_CITATION_STATUS = Object.freeze({
  VERIFIED: 'verified',
  INCOMPLETE: 'incomplete',
  UNKNOWN: 'unknown',
});

export const NIGHTLY_OUTSTANDING_CHANGES_REASON = Object.freeze({
  MISSING_BASE_PROOF: 'missing-base-proof-sha',
  MISSING_HEAD_SHA: 'missing-head-sha',
  MISSING_REPO_ROOT: 'missing-repo-root',
  GIT_RANGE_UNAVAILABLE: 'git-range-unavailable',
  GIT_RANGE_TIMEOUT: 'git-range-timeout',
});

export const NIGHTLY_CATCHUP_DECISION = Object.freeze({
  ADMIT: 'admit',
  VALID_REUSE: 'valid-reuse',
  REFUSED: 'refused',
});

export const NIGHTLY_CATCHUP_REASON = Object.freeze({
  SLEPT_THROUGH_MIDNIGHT: 'slept-through-midnight',
  ALREADY_ADMITTED: 'already-admitted',
  ALREADY_COMPLETED: 'already-completed',
  WINDOW_CLOSED: 'window-closed',
  UNAPPROVED_SOURCE: 'unapproved-source',
  CANONICAL_MAIN_UNAVAILABLE: 'canonical-main-unavailable',
  BUSY_FLEET: 'busy-fleet',
  MISSING_TELEMETRY: 'missing-telemetry',
  THERMAL_UNAVAILABLE: 'thermal-unavailable',
  UNSTAFFED_ROLE: 'unstaffed-role',
  STALE_PROOF: 'stale-proof',
  LOCK_CONTENDED: 'lock-contended',
  NO_COMMISSIONED_WORKERS: 'no-commissioned-workers',
});

export const NIGHTLY_WARNING_REASON = Object.freeze({
  BEHAVIORAL_UNVERIFIED_24H: 'behavioral-changes-unverified-24h',
  UNKNOWN_PROOF_AGE_WITH_BEHAVIORAL_CHANGES: 'unknown-proof-age-with-behavioral-changes',
  UNKNOWN_CHANGE_HISTORY: 'unknown-change-or-proof-history',
});

export const NIGHTLY_INVESTIGATION_REASON = Object.freeze({
  CONSECUTIVE_UNVERIFIED_NIGHTS: 'two-or-more-consecutive-nights-without-comprehensive-verification',
});

export const NIGHTLY_WITNESS_STATE = Object.freeze({
  SATISFIED: 'satisfied',
  OUTSTANDING: 'outstanding',
});

export const NIGHTLY_EARLY_WARNING_HOURS = 24;
export const NIGHTLY_INVESTIGATION_MISSED_NIGHTS = 2;
export const NIGHTLY_DEFAULT_LOOKBACK_NIGHTS = 7;
export const NIGHTLY_WINDOW_CLOSE_HOUR = 6;
export const NIGHTLY_PHYSICAL_HOSTS_DEFAULT = 5;
export const NIGHTLY_MS_PER_HOUR = 3_600_000;
export const NIGHTLY_MAX_FIRST_FAILURES = 25;
export const NIGHTLY_MAX_EXCERPT_CHARS = 1024;
export const NIGHTLY_MAX_OUTSTANDING_COMMITS = 50;
export const NIGHTLY_MAX_OUTSTANDING_PATHS = 100;

export const NIGHTLY_CONVERGENCE_PROBES_FILE = 'convergence-probes.json';
export const NIGHTLY_EVIDENCE_CUSTODY_DIRECTORY = '/var/lib/lagrange-local-corpus/nightly-evidence';
export const NIGHTLY_DELIVERY_STATE_SUFFIX = '.delivery.json';
export const NIGHTLY_CATCHUP_LOCK_SUFFIX = '.catchup.lock';
export const NIGHTLY_VALIDATED_CORPUS_PROOF = 'validated-corpus-proof';
export const NIGHTLY_NOT_OBSERVED_REASON = 'not-observed';
export const NIGHTLY_PROOF_OUTCOME_CLEAN = 'passed';
export const NIGHTLY_PROOF_OUTCOME_QUALIFIED = 'passed-qualified';

export const NIGHTLY_UNSTAFFED_REASONS = Object.freeze([
  'no-commissioned-workers',
  'insufficient-independent-hosts',
]);

export const NIGHTLY_STAFF_UNAVAILABLE_REASONS = Object.freeze([
  'worker-busy',
  'worker-unavailable',
  'worker-thermal',
  'not-admitted',
  'trusted-observer-unavailable',
  'window-closed',
]);
