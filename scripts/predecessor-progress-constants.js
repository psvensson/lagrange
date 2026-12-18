// Canonical constants owner for Step 3 effective push-gate planning,
// atomic predecessor progress persistence/validation, and aligned
// placement deadlines.

export const PREDECESSOR_PROGRESS_SCHEMA = 'lagrange-predecessor-progress/v1';
export const PREDECESSOR_PROGRESS_CAPABILITY = 'predecessor-progress-v1';
export const PREDECESSOR_PROGRESS_DIRECTORY = 'lagrange-predecessor-progress';
export const PREDECESSOR_PROGRESS_TTL_MS = 24 * 3600000;
export const PREDECESSOR_PROGRESS_STAGE = 'stage-2-consume-enabled';
export const PREDECESSOR_PROGRESS_CONSUME_ENABLED = true;
export const PREDECESSOR_ROUND_SECTION_KIND = 'predecessor-round';
export const PREDECESSOR_RETRY_LEDGER_FILE = 'retry-ledger.json';
export const RECOVERY_ACTION = Object.freeze({
  FRESH: 'fresh',
  RESUME: 'resume',
  REUSE_COMPLETE: 'reuse-complete',
  BLOCK: 'block',
});

export const PREDECESSOR_PROGRESS_FILES = Object.freeze({
  STATE: 'state.json',
  SECTIONS: 'sections.ndjson',
});

export const PREDECESSOR_PROGRESS_REFUSAL = Object.freeze({
  MISSING_STATE: 'missing-state',
  CORRUPT_STATE: 'corrupt-state',
  CORRUPT_SECTIONS: 'corrupt-sections',
  SCHEMA_MISMATCH: 'schema-mismatch',
  EXPIRED: 'expired',
  CANDIDATE_SHA_MISMATCH: 'candidate-sha-mismatch',
  CANDIDATE_TREE_MISMATCH: 'candidate-tree-mismatch',
  BASE_SHA_MISMATCH: 'base-sha-mismatch',
  BASE_TREE_MISMATCH: 'base-tree-mismatch',
  PLAN_DIGEST_MISMATCH: 'plan-digest-mismatch',
  PREDECESSOR_DIGEST_MISMATCH: 'predecessor-digest-mismatch',
  EXECUTOR_CLOSURE_MISMATCH: 'executor-closure-mismatch',
  VALIDATOR_CLOSURE_MISMATCH: 'validator-closure-mismatch',
  LANE_INVOCATION_MISMATCH: 'lane-invocation-mismatch',
  LOCKFILE_MISMATCH: 'lockfile-mismatch',
  RUNTIME_MISMATCH: 'runtime-mismatch',
  CONFIGURATION_MISMATCH: 'configuration-mismatch',
  DATASET_MISMATCH: 'dataset-mismatch',
  PREPARED_INPUTS_MISMATCH: 'prepared-inputs-mismatch',
  POLICY_MISMATCH: 'policy-mismatch',
  OUTPUT_DIGEST_MISMATCH: 'output-digest-mismatch',
  UNRESOLVED_WORKER: 'unresolved-worker',
  NON_TEST_OBLIGATION_OUTSTANDING: 'non-test-obligation-outstanding',
  UNREADABLE_CHECKOUT: 'unreadable-checkout',
});

export const LIVE_PHASE_STATUS = Object.freeze({
  NOT_REQUIRED: 'not-required',
  PENDING: 'pending',
  PASSED: 'passed',
  FAILED: 'failed',
});

export const EFFECTIVE_PLAN_SCHEMA = 'lagrange-push-gate-effective-plan/v1';

export const EXECUTION_ROUTE = Object.freeze({
  INERT: 'inert',
  REFUSED: 'refused',
  CONE: 'cone',
  PREDECESSOR_LOCAL: 'predecessor-local',
  PREDECESSOR_PLACED: 'predecessor-placed',
  FULL_CORPUS: 'full-corpus',
  PREDECESSOR_PLUS_FULL_CORPUS: 'predecessor-plus-full-corpus',
});

export const PARENT_DEADLINE_AT_MS_ENV = 'LAGRANGE_PARENT_DEADLINE_AT_MS';
export const DRAIN_RESERVE_MS_ENV = 'LAGRANGE_DRAIN_RESERVE_MS';
export const DEFAULT_DRAIN_RESERVE_MS = 30000;
export const DEFAULT_TERMINATE_GRACE_MS = 15000;
export const MIN_SHARD_DEADLINE_MS = 1000;
export const DEADLINE_BUDGET_EXHAUSTED = 'deadline-budget-exhausted';
export const DEADLINE_EXHAUSTED_REASON =
  'deadline-budget-exhausted: insufficient remaining budget before cleanup reserve';
export const DEADLINE_EXIT_CODE = 124;
export const PLACEMENT_BUSY_EXIT = 98;
export const LIVE_CHECK_MOVIELENS = 'movielens-3node';
export const OBLIGATION_PASSED = 'passed';

export const PLACEMENT_DIAGNOSTIC = Object.freeze({
  OK: 'ok',
  THERMAL_HOLD: 'thermal-hold',
  LOCK_WAIT: 'lock-wait',
  LOST_TELEMETRY: 'lost-telemetry',
  DEADLINE_DRAIN: 'deadline-drain',
  TEST_FAILURE: 'test-failure',
  UNRESOLVED_WORKER: 'unresolved-worker',
});
