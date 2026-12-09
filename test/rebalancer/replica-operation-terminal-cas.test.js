import {unavailableRetainedRepairPorts} from '../test-helpers/retained-repair-ports.js';
import {buildOperationTransitionOutcome} from '../../src/rebalancer/operation-workflow-transition-outcome.js';
// Audit finding 6 (quest replica-operation-terminal-cas): terminal
// replica-operation transitions are first-terminal-wins, never
// last-writer-wins. The terminal UPDATE guards on `completed_at IS NULL`
// (the gateway whereClause null-sentinel) while
// keeping the deliberate no-expected-step design, and a writer whose guarded
// write changes zero rows ADOPTS the winning terminal outcome instead of
// re-asserting its own.
//
// Red-on-revert: removing the `completed_at IS NULL` predicate (or the
// whereClause null-sentinel) fails the guard tests; removing the
// loser-adopts-winner disposition in resolveZeroChangeOperationUpdate fails
// the adoption tests — while every other mechanism stays in place.

import Database from 'better-sqlite3';
import {generateCreateTableSQL, generateCreateIndexSQL} from
  '../../src/bootstrap/system-table-schema-sql.js';
import {REPLICA_OPERATIONS_SCHEMA} from '../../src/bootstrap/system-table-schemas-constants.js';
import {ControlPlaneSystemTableGateway} from
  '../../src/control-plane/control-plane-system-table-gateway.js';
import {test} from '../../src/test-helpers/tap.js';
import {WORKFLOW_STEP} from '../../src/constants/index.js';
import {SERVICE_TYPE} from '../../src/constants/service.js';
import {
  CONTROL_PLANE_AUTHORITATIVE_READ_MODE,
} from '../../src/control-plane/control-plane-system-table-gateway.js';
import {
  FOUNDING_STATE,
  censusRowOf,
  readFoundingAnswer,
} from '../../src/partition/partition-placement-admission-decision.js';
import {provePlacementFounders} from
  '../../src/partition/partition-placement-founder-proof.js';
import {
  placementOperationIdOf,
  placementReplicaIdOf,
} from '../../src/partition/partition-placement-admission-identity.js';
import {PLACEMENT_TRANSITION_KIND} from
  '../../src/rebalancer/replica-placement-owner-constants.js';
import {genesisStamp} from '../../src/raft/raft-committed-membership-stamp.js';
import {
  OPERATION_METADATA_KEY,
  OperationType,
  ReplicaStatus,
} from '../../src/rebalancer/replica-status.js';
import {
  ReplicaOperationField,
  compactTerminalOperationForPersistence,
} from '../../src/rebalancer/replica-operation-constants.js';
import {buildCanonicalReplicaOperationRow} from
  '../../src/rebalancer/replica-operation-repository-mutation-row-methods.js';
import {compactEligibilitySnapshotForHistory} from
  '../../src/control-plane/eligibility-snapshot.js';
import {CONTROL_PLANE_READINESS_DIMENSION} from
  '../../src/control-plane/control-plane-readiness-constants.js';
import {compactReplicaOperationSummary} from
  '../../src/admin/admin-replica-operation-summary-compaction.js';
import {normalizeReplicaOperationRecord} from
  '../../src/rebalancer/replica-operation-liveness.js';
import {ReplicaOperationRepository} from '../../src/rebalancer/replica-operation-repository.js';
import {
  REPLICA_OPERATION_UPDATE_DISPOSITION,
} from '../../src/rebalancer/replica-operation-update-disposition.js';
import {
  armTerminalTransitionRepair,
  runTerminalTransitionRepairAttempt,
} from '../../src/rebalancer/operation-workflow-terminal-transition-repair.js';
import {
  isTerminalTransitionOutcomeSettled,
  shouldReleaseReservationForTerminalOutcome,
} from '../../src/rebalancer/operation-workflow-terminal-reservation-release.js';
import {createTestCoordinator} from './test-helpers.js';

const TEST_NODE_ID = 'node-a';
const TEST_TARGET_NODE_ID = 'node-b';
const TEST_OPERATION_ID = 'op-terminal-cas';
const TEST_PARTITION_ID = 'replica_operations-p1';
const TEST_REPLICA_ID = 'replica_operations-p1-r5';
const TEST_CREATED_AT_MS = 1_000;
const TEST_TERMINAL_AT_MS = 2_000;
const TEST_WINNER_TERMINAL_AT_MS = 3_000;
const TEST_RETRY_DELAY_MS = 1;
const TEST_VISIBILITY_TIMEOUT_MS = 0;

function makeRow(overrides = {}) {
  return {
    operation_id: TEST_OPERATION_ID,
    type: OperationType.ADD,
    partition_id: TEST_PARTITION_ID,
    replica_id: TEST_REPLICA_ID,
    source_node_id: TEST_NODE_ID,
    target_node_id: TEST_TARGET_NODE_ID,
    status: ReplicaStatus.ACTIVE,
    workflow_step: WORKFLOW_STEP.ACTIVE,
    created_at: TEST_CREATED_AT_MS,
    updated_at: TEST_TERMINAL_AT_MS,
    completed_at: TEST_TERMINAL_AT_MS,
    error_message: null,
    steps_history: JSON.stringify([
      {step: WORKFLOW_STEP.ACTIVE, timestamp: TEST_TERMINAL_AT_MS},
    ]),
    entity_type: SERVICE_TYPE.PARTITION,
    entity_id: TEST_PARTITION_ID,
    ...overrides,
  };
}

function makeLosingProjection(repository, overrides = {}) {
  return {
    ...repository.rowToOperation(makeRow()),
    workflowStep: WORKFLOW_STEP.FAILED,
    status: ReplicaStatus.FAILED,
    updatedAt: TEST_TERMINAL_AT_MS,
    completedAt: TEST_TERMINAL_AT_MS,
    errorMessage: 'losing terminal projection',
    ...overrides,
  };
}

function createTerminalCasHarness(t, {
  winnerRow = null,
  authorityRows = null,
  localRows = null,
  // Optional seam the CAS harnesses use to model the winner landing between
  // the pre-write terminal-conflict guard and the guarded UPDATE: the guard
  // is stubbed to "no rejection", the guarded UPDATE is issued, loses the
  // completed_at-IS-NULL CAS against the already-terminal row, and the real
  // post-write zero-change resolution reads the winner.
  skipPreWriteTerminalGuard = null,
  initialRow = null,
} = {}) {
  const mutations = [];
  const database = new Database(':memory:');
  database.exec(generateCreateTableSQL(REPLICA_OPERATIONS_SCHEMA));
  for (const sql of generateCreateIndexSQL(REPLICA_OPERATIONS_SCHEMA)) database.exec(sql);
  t.teardown(() => database.close());
  const planner = new ControlPlaneSystemTableGateway();
  const seed = winnerRow || initialRow || authorityRows?.[0] || localRows?.[0] || makeRow({
    workflow_step: WORKFLOW_STEP.PENDING, status: ReplicaStatus.PENDING, completed_at: null,
  });
  const insert = planner.buildSqlMutationPlan({operation: 'insert',
    tableName: 'replica_operations', row: seed});
  database.prepare(insert.sql).run(...insert.params);
  const gateway = {
    readAuthoritativeRows: async (_table, sql, params, options = {}) => {
      if (options.authoritativeReadMode ===
          CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_LOCAL_ONLY && localRows) {
        return {success: true, rows: localRows};
      }
      return {success: true, rows: database.prepare(sql).all(...params)};
    },
    executeQuery: async (sql, params = []) => {
      const statement = database.prepare(sql);
      return statement.reader ? {success: true, rows: statement.all(...params)} :
        {success: true, changes: statement.run(...params).changes};
    },
    async submitMutation(mutation) {
      mutations.push(mutation);
      const {sql, params} = planner.buildSqlMutationPlan(mutation);
      const {changes} = database.prepare(sql).run(...params);
      return {success: true, partitionResult: {affectedRows: changes}};
    },
  };
  const repository = new ReplicaOperationRepository({
    ...unavailableRetainedRepairPorts(),
    nodeId: TEST_NODE_ID,
    systemTableCache: {
      get: () => null,
      getAll: () => [],
      filter: () => [],
    },
    cdcIntegrationService: {},
    controlPlaneSystemTableGateway: gateway,
    authoritativeVisibilityTimeoutMs: TEST_VISIBILITY_TIMEOUT_MS,
    authoritativeVisibilityRetryDelayMs: TEST_RETRY_DELAY_MS,
    logger: {info() {}, warn() {}, error() {}, debug() {}},
  });
  if (typeof skipPreWriteTerminalGuard === 'function') {
    skipPreWriteTerminalGuard(repository);
  }
  return {repository, mutations};
}

test(
  'terminal-transition UPDATE carries the completed_at IS NULL guard in the gateway whereClause',
  async (t) => {
    // A durable NON-terminal row (the common terminal-write case): the guard
    // does not reject and the guarded write lands with the CAS attached.
    const laggingRow = makeRow({
      workflow_step: WORKFLOW_STEP.SYNCING,
      status: ReplicaStatus.SYNCING,
      completed_at: null,
    });
    const {repository, mutations} = createTerminalCasHarness(t, {
      localRows: [laggingRow],
    });
    const projectedOperation = makeLosingProjection(repository);

    const persisted = await repository.persistOperationUpdate(
      projectedOperation,
      {
        terminalTransition: true,
        confirmPersistence: false,
        disableSystemWriteSession: true,
      },
    );

    t.equal(persisted.persisted, true, 'the guarded write against a non-terminal row persists');
    t.equal(mutations.length, 1, 'exactly one mutation reached the gateway');
    t.equal(
      mutations[0]?.whereClause?.completed_at,
      null,
      'the terminal whereClause carries the completed_at null-sentinel ' +
        '(rendered as `completed_at IS NULL` by the gateway SQL plan)',
    );
    t.equal(
      Object.hasOwn(mutations[0]?.whereClause || {}, 'workflow_step'),
      false,
      'the terminal write keeps the deliberate no-expected-step design ' +
        '(no workflow_step CAS — lagging non-terminal steps are overwritten)',
    );
  },
);

test(
  'non-terminal UPDATE keeps the expected-step CAS and no completed_at guard',
  async (t) => {
    const {repository} = createTerminalCasHarness(t);
    const operation = repository.rowToOperation(
      makeRow({completed_at: null, workflow_step: WORKFLOW_STEP.CREATING}),
    );
    const projectedOperation = {
      ...operation,
      workflowStep: WORKFLOW_STEP.SYNCING,
      updatedAt: TEST_TERMINAL_AT_MS,
    };

    const whereClause = repository.buildReplicaOperationUpdateWhereClause(
      projectedOperation,
      WORKFLOW_STEP.CREATING,
    );

    t.equal(
      whereClause.workflow_step,
      WORKFLOW_STEP.CREATING,
      'the non-terminal where clause keeps the expected-step CAS',
    );
    t.equal(
      Object.hasOwn(whereClause, 'completed_at'),
      false,
      'the non-terminal where clause carries no terminal guard',
    );
  },
);

test(
  'an observed-history CAS pins the exact steps history the writer read ' +
    'beside its expected step, in the whereClause and the raw-SQL fallback',
  async (t) => {
    const heldRow = makeRow({
      completed_at: null,
      workflow_step: WORKFLOW_STEP.PENDING,
      status: ReplicaStatus.PENDING,
      steps_history: JSON.stringify([{
        step: WORKFLOW_STEP.PENDING,
        bootstrapTopologyDispatchDeferred: true,
      }]),
    });
    const {repository, mutations} = createTerminalCasHarness(t, {initialRow: heldRow});
    const held = repository.rowToOperation(heldRow);
    const released = {
      ...held,
      stepsHistory: [{step: WORKFLOW_STEP.PENDING}],
      updatedAt: TEST_TERMINAL_AT_MS,
    };
    const observedHistory = JSON.stringify(held.stepsHistory);

    const persisted = await repository.persistOperationUpdate(released, {
      expectedWorkflowStep: WORKFLOW_STEP.PENDING,
      expectedStepsHistory: held.stepsHistory,
      confirmPersistence: false,
    });

    t.equal(persisted.persisted, true, 'the CAS against the observed row persists');
    t.equal(mutations[0].whereClause.workflow_step, WORKFLOW_STEP.PENDING);
    t.equal(mutations[0].whereClause.steps_history, observedHistory,
      'a same-step change of the history (a released hold, an appended ' +
        'claim) fails the whereClause');
    t.equal(mutations[0].whereClause.created_at, held.createdAt);
    t.equal(mutations[0].whereClause.completed_at, null);
    await t.rejects(
      repository.persistOperationUpdate(released, {
        expectedStepsHistory: held.stepsHistory,
      }),
      /refines a non-terminal expected-step CAS/,
      'an observed history without an expected step is refused',
    );
    await t.rejects(
      repository.persistOperationUpdate({...released, workflowStep: WORKFLOW_STEP.ACTIVE,
        status: ReplicaStatus.ACTIVE, completedAt: TEST_TERMINAL_AT_MS}, {
        expectedWorkflowStep: WORKFLOW_STEP.PENDING,
        expectedStepsHistory: held.stepsHistory,
        terminalTransition: true,
      }),
      /refines a non-terminal expected-step CAS/,
      'a terminal write never carries an observed history',
    );
    t.equal(mutations.length, 1, 'a refused misuse issues no mutation');
  },
);

test(
  'ambiguous CREATE terminal settlement is one CAS on terminal and absent admission',
  async (t) => {
    const {repository, mutations} = createTerminalCasHarness(t);
    const operation = repository.rowToOperation(makeRow({
      completed_at: null,
      workflow_step: WORKFLOW_STEP.SENDING,
      create_admission_state: null,
    }));
    const projectedOperation = {
      ...operation,
      workflowStep: WORKFLOW_STEP.FAILED,
      status: ReplicaStatus.FAILED,
      updatedAt: TEST_TERMINAL_AT_MS,
      completedAt: TEST_TERMINAL_AT_MS,
      errorMessage: 'lost CREATE response',
    };

    const persisted = await repository.persistOperationUpdate(
      projectedOperation,
      {
        terminalTransition: true,
        requireCreateAdmissionAbsent: true,
        confirmPersistence: false,
      },
    );

    t.equal(persisted.persisted, true, 'the terminal-first arm commits');
    t.equal(mutations.length, 1, 'one authoritative mutation is issued');
    t.equal(mutations[0].whereClause.completed_at, null,
      'the mutation retains the first-terminal-wins guard');
    t.equal(mutations[0].whereClause.create_admission_state, null,
      'the same mutation requires CREATE admission to remain absent');
  },
);

test(
  'a losing terminal write adopts the winning terminal outcome',
  async (t) => {
    const winnerRow = makeRow({
      workflow_step: WORKFLOW_STEP.ACTIVE,
      status: ReplicaStatus.ACTIVE,
      updated_at: TEST_WINNER_TERMINAL_AT_MS,
      completed_at: TEST_WINNER_TERMINAL_AT_MS,
      error_message: null,
    });
    // The winner lands between the pre-write conflict guard and the guarded
    // UPDATE: the write loses the CAS, and the zero-change resolution reads
    // the winner.
    const {repository} = createTerminalCasHarness(t, {
      winnerRow,
      skipPreWriteTerminalGuard: (repository) => {
        repository.shouldRejectConflictingTerminalTransitionMutation =
          async () => false;
      },
    });
    const losingProjection = makeLosingProjection(repository);

    const result = await repository.persistOperationUpdate(
      losingProjection,
      {
        terminalTransition: true,
        confirmPersistence: false,
        disableSystemWriteSession: true,
      },
    );

    t.equal(result.persisted, false, 'the losing terminal write is not a persistence');
    t.equal(
      result.disposition,
      REPLICA_OPERATION_UPDATE_DISPOSITION.TERMINAL_ADOPTED,
      'the typed disposition tells the caller a different terminal won',
    );
    t.ok(result.operation, 'the winning terminal row is surfaced to the caller');
    t.equal(
      losingProjection.workflowStep,
      WORKFLOW_STEP.ACTIVE,
      'the loser adopts the winning workflow step instead of re-asserting its own',
    );
    t.equal(
      losingProjection.status,
      ReplicaStatus.ACTIVE,
      'the loser adopts the winning status',
    );
    t.equal(
      losingProjection.completedAt,
      TEST_WINNER_TERMINAL_AT_MS,
      'the loser adopts the winning completion timestamp',
    );
    t.equal(
      losingProjection.errorMessage,
      null,
      'the loser drops its own terminal error message for the winner outcome',
    );
  },
);

test(
  'an idempotent terminal replay still resolves as a persistence',
  async (t) => {
    // The durable row already matches the writer's own terminal projection:
    // the guarded write changes zero rows but the visibility comparison is
    // satisfied, so this is an idempotent replay, not a lost CAS.
    const ownTerminalRow = makeRow();
    const {repository} = createTerminalCasHarness(t, {
      winnerRow: ownTerminalRow,
      localRows: [ownTerminalRow],
    });
    const projectedOperation = repository.rowToOperation(ownTerminalRow);

    const result = await repository.persistOperationUpdate(
      projectedOperation,
      {
        terminalTransition: true,
        confirmPersistence: false,
        disableSystemWriteSession: true,
      },
    );

    t.equal(result.persisted, true, 'an idempotent replay persists');
    t.equal(
      result.disposition,
      REPLICA_OPERATION_UPDATE_DISPOSITION.IDEMPOTENT_REPLAY,
      'the disposition distinguishes an own-terminal replay from a lost CAS',
    );
  },
);

test(
  'a lost terminal writer reports canonical terminal adoption',
  async (t) => {
    const winnerRow = makeRow({
      workflow_step: WORKFLOW_STEP.ACTIVE,
      updated_at: TEST_WINNER_TERMINAL_AT_MS,
      completed_at: TEST_WINNER_TERMINAL_AT_MS,
    });
    const {repository} = createTerminalCasHarness(t, {
      winnerRow,
      skipPreWriteTerminalGuard: (repository) => {
        repository.shouldRejectConflictingTerminalTransitionMutation =
          async () => false;
      },
    });
    const losingProjection = makeLosingProjection(repository);

    const persisted = await repository.persistOperationUpdate(
      losingProjection,
      {
        terminalTransition: true,
        confirmPersistence: false,
        disableSystemWriteSession: true,
      },
    );

    t.equal(
      persisted.disposition,
      REPLICA_OPERATION_UPDATE_DISPOSITION.TERMINAL_ADOPTED,
      'every caller consumes the mandatory typed winning terminal outcome',
    );
    t.equal(
      losingProjection.workflowStep,
      WORKFLOW_STEP.ACTIVE,
      'the loser adopts the exact terminal winner',
    );
  },
);

test(
  'a terminal write against a lagging non-terminal row still overwrites it',
  async (t) => {
    // The deliberate no-expected-step design: a durable row stuck at a
    // non-terminal step (completed_at NULL) must be overwritten by the
    // terminal truth — the guard only yields to a DIFFERENT terminal.
    const laggingRow = makeRow({
      workflow_step: WORKFLOW_STEP.SYNCING,
      status: ReplicaStatus.SYNCING,
      completed_at: null,
    });
    const {repository, mutations} = createTerminalCasHarness(t, {
      localRows: [laggingRow],
    });
    const projectedOperation = makeLosingProjection(repository, {
      workflowStep: WORKFLOW_STEP.ACTIVE,
      status: ReplicaStatus.ACTIVE,
      errorMessage: null,
    });

    const result = await repository.persistOperationUpdate(
      projectedOperation,
      {
        terminalTransition: true,
        confirmPersistence: false,
        disableSystemWriteSession: true,
      },
    );

    t.equal(result.persisted, true, 'the terminal write overwrites the lagging step');
    t.equal(
      result.disposition,
      REPLICA_OPERATION_UPDATE_DISPOSITION.UPDATED,
      'the write is an ordinary update, not an adoption',
    );
    t.equal(
      mutations.length,
      1,
      'exactly one guarded mutation was issued (no refusal short-circuit)',
    );
  },
);

// ---------------------------------------------------------------------------
// dueling-terminal-converges: two owners project terminal truth for the same
// operation (run-21's FAILED ghost vs the winner's completed projection).
// Exactly one terminal write wins the completed_at-IS-NULL CAS; the loser's
// armed terminal-transition repair adopts the winner and stands down instead
// of oscillating. Red-on-revert: removing the guard (last-writer-wins) or
// the repair stand-down leaves a repair armed against the winner.
// ---------------------------------------------------------------------------

const DUEL_OPERATION_ID = 'op-dueling-terminal';
const DUEL_PARTITION_ID = 'replica_operations-p1';
const DUEL_REPLICA_ID = 'replica_operations-p1-r5';

function buildDuelOperationRow(overrides = {}) {
  return {
    operation_id: DUEL_OPERATION_ID,
    type: OperationType.REPLACE,
    partition_id: DUEL_PARTITION_ID,
    replica_id: DUEL_REPLICA_ID,
    source_node_id: TEST_NODE_ID,
    target_node_id: TEST_TARGET_NODE_ID,
    status: ReplicaStatus.SYNCING,
    workflow_step: WORKFLOW_STEP.SYNCING,
    created_at: TEST_CREATED_AT_MS,
    updated_at: TEST_CREATED_AT_MS,
    completed_at: null,
    error_message: null,
    steps_history: JSON.stringify([]),
    entity_type: SERVICE_TYPE.PARTITION,
    entity_id: DUEL_PARTITION_ID,
    ...overrides,
  };
}

function buildDuelProjection(repository, overrides = {}) {
  return {
    ...repository.rowToOperation(buildDuelOperationRow()),
    ...overrides,
  };
}

function buildWinnerProjection(repository, now) {
  return buildDuelProjection(repository, {
    workflowStep: WORKFLOW_STEP.REMOVED,
    status: 'removed',
    updatedAt: now,
    completedAt: now,
    errorMessage: null,
  });
}

function buildLoserProjection(repository, now) {
  return buildDuelProjection(repository, {
    workflowStep: WORKFLOW_STEP.FAILED,
    status: ReplicaStatus.FAILED,
    updatedAt: now,
    completedAt: now,
    errorMessage: 'voter-ready timeout (dueling terminal)',
  });
}

test(
  'dueling terminal projections converge: one winner, the loser repair stands down',
  async (t) => {
    const coordinator = createTestCoordinator({nodeId: TEST_NODE_ID});
    const repository = coordinator.repository;
    repository.replicaOperationAuthoritativeVisibilityTimeoutMs = 20;
    repository.replicaOperationAuthoritativeVisibilityRetryDelayMs = 1;
    const now = Date.now();
    try {
      // Seed the operation at a non-terminal step (both owners progressed it).
      await repository.persistNewOperation(
        buildDuelProjection(repository),
        {confirmPersistence: false},
      );

      // The winner's terminal write lands first through the REAL guarded
      // terminal statement.
      const winnerProjection = buildWinnerProjection(repository, now);
      const winnerResult = await repository.persistOperationUpdate(
        winnerProjection,
        {
          terminalTransition: true,
          confirmPersistence: false,
          disableSystemWriteSession: true,
        },
      );
      t.equal(
        winnerResult.persisted,
        true,
        'the first terminal write wins the completed_at-IS-NULL CAS',
      );
      t.equal(
        winnerResult.disposition,
        REPLICA_OPERATION_UPDATE_DISPOSITION.UPDATED,
        'the winning write is an ordinary terminal update',
      );

      // The loser's terminal write for the SAME operation arrives after the
      // winner: the guard must refuse to clobber the winner (zero rows) and
      // the loser adopts the winning terminal outcome.
      const loserProjection = buildLoserProjection(repository, now + 1);
      const loserResult = await repository.persistOperationUpdate(
        loserProjection,
        {
          terminalTransition: true,
          confirmPersistence: false,
          disableSystemWriteSession: true,
        },
      );
      t.equal(
        loserResult.persisted,
        false,
        'the losing terminal write changes zero rows (the winner is never clobbered)',
      );
      t.equal(
        loserResult.disposition,
        REPLICA_OPERATION_UPDATE_DISPOSITION.TERMINAL_ADOPTED,
        'the loser learns a different terminal won',
      );
      t.equal(
        loserProjection.workflowStep,
        WORKFLOW_STEP.REMOVED,
        'the loser projection adopts the winning terminal step',
      );
      t.equal(
        loserProjection.errorMessage,
        null,
        'the loser projection drops its own error for the winner outcome',
      );

      // The loser's post-commit visibility confirmation failed/deferred
      // before it learned it lost (run-21's ghost shape): the repair was
      // armed with the losing projection. One repair attempt must observe
      // the winner, adopt it, and STAND DOWN — never re-assert the loser.
      const owner = coordinator.workflowOwner;
      armTerminalTransitionRepair(owner, loserProjection, 'confirmation_failed');
      t.ok(
        owner.terminalTransitionRepairStateByOperationId.has(DUEL_OPERATION_ID),
        'the loser repair is armed against the winning terminal (the dueling shape)',
      );

      await runTerminalTransitionRepairAttempt(owner, DUEL_OPERATION_ID);

      t.notOk(
        owner.terminalTransitionRepairStateByOperationId.has(DUEL_OPERATION_ID),
        'the loser repair stands down against the confirmed winner',
      );
      t.notOk(
        owner.terminalTransitionRepairTimerByOperationId.has(DUEL_OPERATION_ID),
        'no repair timer remains armed (no oscillation)',
      );

      // The durable row still carries exactly the winner's terminal state.
      const durable = await repository.queryReplicaOperationPersistenceAuthorityOperation(
        {operationId: DUEL_OPERATION_ID},
      );
      t.equal(
        durable?.workflowStep,
        WORKFLOW_STEP.REMOVED,
        'the durable terminal state is exactly the winner outcome',
      );
      t.equal(
        durable?.status,
        'removed',
        'the durable terminal status is the winner status',
      );
      t.ok(
        durable?.workflowStep !== WORKFLOW_STEP.FAILED,
        'the loser never re-asserts its own terminal state',
      );
    } finally {
      await coordinator.shutdown();
    }
  },
);

// Quest terminal-write-refusal-retry-ownership: the residual zero-change
// arm — a visible-but-unsatisfied NON-terminal authority row — REFUSES the
// terminal write, and the caller-side gates must treat that refusal as
// "still live, still owned": no reservation release, no drain progress.
test(
  'a refused terminal write (zero changes against a visible non-terminal ' +
    'authority row) reports the typed REFUSED disposition and the ' +
    'caller-side gates keep the operation owned',
  async (t) => {
    const nonTerminalRow = makeRow({
      status: ReplicaStatus.SYNCING,
      workflow_step: WORKFLOW_STEP.SYNCING,
      completed_at: null,
      updated_at: TEST_CREATED_AT_MS,
      steps_history: JSON.stringify([
        {step: WORKFLOW_STEP.SYNCING, timestamp: TEST_CREATED_AT_MS},
      ]),
    });
    const {repository, mutations} = createTerminalCasHarness(t, {
      authorityRows: [nonTerminalRow],
      skipPreWriteTerminalGuard: (repository) => {
        repository.shouldRejectExpectedWorkflowStepMutation = async () => false;
      },
    });
    const losingProjection = makeLosingProjection(repository);

    const result = await repository.persistOperationUpdate(
      losingProjection,
      {terminalTransition: true, expectedWorkflowStep: WORKFLOW_STEP.PENDING},
    );

    t.same(
      {persisted: result?.persisted, disposition: result?.disposition},
      {
        persisted: false,
        disposition: REPLICA_OPERATION_UPDATE_DISPOSITION.REFUSED,
      },
      'the zero-change terminal write against a live non-terminal row is ' +
        'the typed REFUSED disposition',
    );
    t.equal(mutations.length, 1, 'exactly one guarded mutation was issued');

    // Caller-side consequence: REFUSED is unresolved divergence.
    const refusedOutcome = buildOperationTransitionOutcome(result);
    t.equal(
      shouldReleaseReservationForTerminalOutcome(refusedOutcome),
      false,
      'REFUSED never releases the storage reservation',
    );
    t.equal(
      isTerminalTransitionOutcomeSettled(refusedOutcome),
      false,
      'REFUSED is not drain progress — the termination did not settle',
    );

    // Release-gated floor (fail-closed): the proven-terminal outcomes
    // keep today's behavior exactly.
    t.same(
      [
        REPLICA_OPERATION_UPDATE_DISPOSITION.TERMINAL_ADOPTED,
        REPLICA_OPERATION_UPDATE_DISPOSITION.IDEMPOTENT_REPLAY,
      ].map((disposition) =>
        isTerminalTransitionOutcomeSettled(buildOperationTransitionOutcome({
          persisted: disposition === REPLICA_OPERATION_UPDATE_DISPOSITION.IDEMPOTENT_REPLAY,
          disposition, operation: losingProjection,
        })),
      ),
      [true, true],
      'TERMINAL_ADOPTED and IDEMPOTENT_REPLAY settle (a durable terminal ' +
        'is proven)',
    );
    t.equal(
      isTerminalTransitionOutcomeSettled(buildOperationTransitionOutcome({
        persisted: true, disposition: REPLICA_OPERATION_UPDATE_DISPOSITION.UPDATED,
        operation: losingProjection,
      })),
      true,
      'a committed terminal settles',
    );
    t.equal(
      isTerminalTransitionOutcomeSettled(buildOperationTransitionOutcome({
        persisted: true, disposition: REPLICA_OPERATION_UPDATE_DISPOSITION.REINSERTED,
        operation: losingProjection,
      })),
      false,
      'REINSERTED is unresolved divergence, not settled progress',
    );
  },
);

function buildFounderCompactTestCohort({
  partitionId,
  logIndex,
  foundingIntentId,
  entryId,
  targetNodes,
  now,
}) {
  const opIds = targetNodes.map((_, ordinal) =>
    placementOperationIdOf(partitionId, logIndex, ordinal),
  );
  const replicaIds = opIds.map((opId) => placementReplicaIdOf(opId));
  const founderNodeIds = Object.fromEntries(
    replicaIds.map((replicaId, ordinal) => [replicaId, targetNodes[ordinal]]),
  );
  const stamp = genesisStamp(replicaIds, founderNodeIds);
  const peerAddresses = replicaIds.map(
    (replicaId, ordinal) => `${targetNodes[ordinal]}/partition/${replicaId}`,
  );
  const bootstrapTableMetadata = {
    table_id: 'tbl-compact',
    table_name: 'bench_accounts',
    schema_definition: JSON.stringify({
      columns: [{name: 'id', type: 'TEXT', primaryKey: true}],
    }),
    partition_key: 'id',
    table_policies: '{}',
    active_partition_version: 2,
    created_at: now,
    updated_at: now,
  };
  const bootstrapPartitionMetadata = {
    partition_id: partitionId,
    table_id: 'tbl-compact',
    table_name: 'bench_accounts',
    partition_key_start: null,
    partition_key_end: 'm',
    partition_key_type: 'TEXT',
    partition_version: 2,
    replica_count: targetNodes.length,
    size_bytes: 0,
    leader_node_id: null,
    state: 'NORMAL',
    created_at: now,
    updated_at: now,
  };
  const compactSnap = (nodeId) => compactEligibilitySnapshotForHistory({
    nodeId,
    lifecycleState: 'running',
    dimensions: {
      [CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE]: true,
      [CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_PUBLISHED]: true,
    },
    reasons: [],
  }, CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE);

  return targetNodes.map((targetNodeId, ordinal) => ({
    operationId: opIds[ordinal],
    type: OperationType.ADD,
    partitionId,
    entityType: SERVICE_TYPE.PARTITION,
    entityId: partitionId,
    replicaId: replicaIds[ordinal],
    sourceNodeId: targetNodes[0],
    targetNodeId,
    status: ReplicaStatus.SYNCING,
    workflowStep: WORKFLOW_STEP.SYNCING,
    createdAt: now,
    updatedAt: now + 300,
    completedAt: null,
    errorMessage: null,
    [ReplicaOperationField.REPLICA_IDS]: replicaIds,
    [ReplicaOperationField.PEER_ADDRESSES]: peerAddresses,
    [ReplicaOperationField.BOOTSTRAP_MEMBERSHIP]: stamp,
    [ReplicaOperationField.BOOTSTRAP_TABLE_METADATA]: bootstrapTableMetadata,
    [ReplicaOperationField.BOOTSTRAP_PARTITION_METADATA]: bootstrapPartitionMetadata,
    stepsHistory: [
      {
        step: WORKFLOW_STEP.PENDING,
        timestamp: now,
        [OPERATION_METADATA_KEY.PLACEMENT_ADMISSION]: {
          entryId,
          transitionKind: PLACEMENT_TRANSITION_KIND.FOUND,
          placementClass: 'USER',
          repair: false,
          formationLatchEpoch: 1,
          foundingIntentId,
        },
        [OPERATION_METADATA_KEY.REPLICA_IDS]: replicaIds,
        [OPERATION_METADATA_KEY.PEER_ADDRESSES]: peerAddresses,
        [OPERATION_METADATA_KEY.BOOTSTRAP_MEMBERSHIP]: stamp,
        [OPERATION_METADATA_KEY.BOOTSTRAP_TABLE_METADATA]: bootstrapTableMetadata,
        [OPERATION_METADATA_KEY.BOOTSTRAP_PARTITION_METADATA]: bootstrapPartitionMetadata,
      },
      {
        step: WORKFLOW_STEP.SENDING,
        timestamp: now + 100,
        previousStep: WORKFLOW_STEP.PENDING,
        reason: 'dispatch_sending',
        ownerKey: opIds[ordinal],
        [OPERATION_METADATA_KEY.READINESS_SNAPSHOT]: compactSnap(targetNodeId),
      },
      {
        step: WORKFLOW_STEP.CREATING,
        timestamp: now + 200,
        previousStep: WORKFLOW_STEP.SENDING,
        reason: 'replica_creating',
        ownerKey: opIds[ordinal],
        [OPERATION_METADATA_KEY.READINESS_SNAPSHOT]: compactSnap(targetNodeId),
      },
      {
        step: WORKFLOW_STEP.SYNCING,
        timestamp: now + 300,
        previousStep: WORKFLOW_STEP.CREATING,
        reason: 'replica_syncing',
        ownerKey: opIds[ordinal],
        [OPERATION_METADATA_KEY.READINESS_SNAPSHOT]: compactSnap(targetNodeId),
      },
    ],
  }));
}

test('terminal transitions strip transient bootstrap blobs while preserving ' +
  'placementAdmission, bootstrapMembership, founder proofs, and copy stages',
async (t) => {
  const coordinator = createTestCoordinator({nodeId: 'node-1'});
  const repository = coordinator.repository;
  const owner = coordinator.workflowOwner;
  repository.replicaOperationAuthoritativeVisibilityTimeoutMs = 20;
  repository.replicaOperationAuthoritativeVisibilityRetryDelayMs = 1;
  const now = 1_700_000_000_000;
  const partitionId = 'tbl-compact-p2';
  const foundingIntentId = 'split-wf-compact:tbl-compact-p2';
  const entryId = 'found:split-wf-compact:tbl-compact-p2';
  const targetNodes = ['node-1', 'node-2', 'node-3'];

  try {
    // 1. Complete a full 3-founder ADD cohort via real completeOperation -> ACTIVE.
    const founders = buildFounderCompactTestCohort({
      partitionId, logIndex: 77, foundingIntentId, entryId, targetNodes, now,
    });
    const completedDurableRows = [];
    for (const founder of founders) {
      await repository.persistNewOperation(founder, {confirmPersistence: false});
      const outcome = await owner.completeOperation(founder);
      t.equal(outcome.committed, true, `founder ${founder.operationId} committed ACTIVE`);
      const durable = await repository.queryAuthoritativeOperationById(founder.operationId);
      const step0 = durable.stepsHistory[0];
      t.equal(OPERATION_METADATA_KEY.BOOTSTRAP_TABLE_METADATA in step0, false,
        'ACTIVE terminal strips bootstrapTableMetadata from stepsHistory[0]');
      t.equal(OPERATION_METADATA_KEY.BOOTSTRAP_PARTITION_METADATA in step0, false,
        'ACTIVE terminal strips bootstrapPartitionMetadata from stepsHistory[0]');
      t.equal(OPERATION_METADATA_KEY.PEER_ADDRESSES in step0, false,
        'ACTIVE terminal strips peerAddresses from stepsHistory[0]');
      t.equal(ReplicaOperationField.BOOTSTRAP_TABLE_METADATA in durable, false);
      t.equal(ReplicaOperationField.BOOTSTRAP_PARTITION_METADATA in durable, false);
      t.equal(ReplicaOperationField.PEER_ADDRESSES in durable, false);
      t.equal(ReplicaOperationField.BOOTSTRAP_TABLE_METADATA in founder, false,
        'live operation object also sheds transient bootstrap blobs');
      t.ok(step0[OPERATION_METADATA_KEY.PLACEMENT_ADMISSION],
        'placementAdmission is strictly preserved on terminal founder row');
      t.ok(step0[OPERATION_METADATA_KEY.BOOTSTRAP_MEMBERSHIP],
        'bootstrapMembership is strictly preserved on terminal founder row');
      for (let idx = 0; idx < durable.stepsHistory.length; idx += 1) {
        t.equal(OPERATION_METADATA_KEY.READINESS_SNAPSHOT in durable.stepsHistory[idx], false,
          `settled ACTIVE step ${idx} drops redundant readinessSnapshot on terminal`);
      }
      t.ok(Buffer.byteLength(JSON.stringify(step0)) < 1024,
        'compacted ACTIVE founder stepsHistory[0] shrinks below 1 KB');
      completedDurableRows.push(buildCanonicalReplicaOperationRow(durable, null));
    }

    // Real readFoundingAnswer + provePlacementFounders must PASS on compacted rows.
    const census = completedDurableRows.map((row) => censusRowOf(row));
    const statement = {
      partitionId,
      entityType: SERVICE_TYPE.PARTITION,
      entityId: partitionId,
      foundingIntentId,
    };
    const foundingAnswer = readFoundingAnswer(census, statement);
    t.equal(foundingAnswer.state, FOUNDING_STATE.FOUNDED,
      'readFoundingAnswer still recognizes compacted ACTIVE founders as FOUNDED');
    t.equal(foundingAnswer.adoptable, true,
      'readFoundingAnswer still proves adoptable generation after compaction');
    t.equal(foundingAnswer.foundingEntryId, entryId);
    const proof = provePlacementFounders(census, {partitionId, foundingIntentId});
    t.same(proof, {entryId},
      'provePlacementFounders succeeds on compacted terminal founder rows');

    // Real completedCopyStages must still derive copy stage durations.
    const normalized = normalizeReplicaOperationRecord(completedDurableRows[0], {nowMs: now + 500});
    const summary = compactReplicaOperationSummary({
      livenessSummary: {rows: [normalized], operationTimelineById: {}},
      livenessOptions: {nowMs: now + 500},
    });
    t.ok(summary.rows[0].completedCopyStages?.CREATING,
      'compacted terminal row preserves CREATING copy-stage timing');
    t.ok(summary.rows[0].completedCopyStages?.SYNCING,
      'compacted terminal row preserves SYNCING copy-stage timing');

    // 2. FAILED, REMOVED, and SUPERSEDED terminal transitions also strip transient blobs.
    const failedFounder = buildFounderCompactTestCohort({
      partitionId: 'tbl-fail-p2', logIndex: 88, foundingIntentId: 'wf-fail:tbl-fail-p2',
      entryId: 'found:wf-fail:tbl-fail-p2', targetNodes, now,
    })[0];
    await repository.persistNewOperation(failedFounder, {confirmPersistence: false});
    const failOutcome = await owner.failOperation(failedFounder, 'simulated failure');
    t.equal(failOutcome.committed, true, 'FAILED terminal committed');
    const durableFailed = await repository.queryAuthoritativeOperationById(
      failedFounder.operationId,
    );
    t.equal(
      OPERATION_METADATA_KEY.BOOTSTRAP_TABLE_METADATA in
        durableFailed.stepsHistory[0],
      false,
    );
    t.equal(OPERATION_METADATA_KEY.PEER_ADDRESSES in durableFailed.stepsHistory[0], false);
    t.ok(durableFailed.stepsHistory[0][OPERATION_METADATA_KEY.PLACEMENT_ADMISSION]);
    t.ok(durableFailed.stepsHistory[0][OPERATION_METADATA_KEY.BOOTSTRAP_MEMBERSHIP]);
    const failedTerminalSnap =
      durableFailed.stepsHistory.at(-1)[OPERATION_METADATA_KEY.READINESS_SNAPSHOT];
    t.ok(failedTerminalSnap,
      'FAILED terminal preserves final step compact readinessSnapshot for diagnosis');
    t.ok(Buffer.byteLength(JSON.stringify(failedTerminalSnap)) <= 300,
      'FAILED terminal step readinessSnapshot stays <= 300 B');

    const removeOp = {
      operationId: 'op-remove-compact-1',
      type: OperationType.REMOVE,
      partitionId: 'tbl-remove-p1',
      entityType: SERVICE_TYPE.PARTITION,
      entityId: 'tbl-remove-p1',
      replicaId: 'tbl-remove-p1-r1',
      sourceNodeId: 'node-1',
      targetNodeId: 'node-2',
      status: ReplicaStatus.REMOVING,
      workflowStep: WORKFLOW_STEP.STOPPING,
      createdAt: now,
      updatedAt: now + 100,
      completedAt: null,
      errorMessage: null,
      stepsHistory: [{
        step: WORKFLOW_STEP.PENDING,
        timestamp: now,
        [OPERATION_METADATA_KEY.PEER_ADDRESSES]: ['node-2/partition/tbl-remove-p1-r1'],
        [OPERATION_METADATA_KEY.PLACEMENT_ADMISSION]: {entryId: 'placement-admit:rm-1'},
      }],
    };
    await repository.persistNewOperation(removeOp, {confirmPersistence: false});
    const removeOutcome = await owner.completeOperation(removeOp);
    t.equal(removeOutcome.committed, true, 'REMOVED terminal committed');
    const durableRemoved = await repository.queryAuthoritativeOperationById(removeOp.operationId);
    t.equal(OPERATION_METADATA_KEY.PEER_ADDRESSES in durableRemoved.stepsHistory[0], false);
    t.ok(durableRemoved.stepsHistory[0][OPERATION_METADATA_KEY.PLACEMENT_ADMISSION]);

    const supersedeOp = {
      operationId: 'op-supersede-compact-1',
      type: OperationType.REMOVE,
      partitionId: 'tbl-sup-p1',
      entityType: SERVICE_TYPE.PARTITION,
      entityId: 'tbl-sup-p1',
      replicaId: 'tbl-sup-p1-r1',
      sourceNodeId: 'node-1',
      targetNodeId: 'node-2',
      status: ReplicaStatus.PENDING,
      workflowStep: WORKFLOW_STEP.PENDING,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      errorMessage: null,
      stepsHistory: [{
        step: WORKFLOW_STEP.PENDING,
        timestamp: now,
        [OPERATION_METADATA_KEY.PEER_ADDRESSES]: ['node-2/partition/tbl-sup-p1-r1'],
        [OPERATION_METADATA_KEY.PLACEMENT_ADMISSION]: {entryId: 'placement-admit:sup-1'},
      }],
    };
    await repository.persistNewOperation(supersedeOp, {confirmPersistence: false});
    const supOutcome = await owner.supersedePlacementRemoval(supersedeOp, {
      expectedWorkflowStep: WORKFLOW_STEP.PENDING,
      reason: 'superseded_by_reconcile',
    });
    t.equal(supOutcome.committed, true, 'SUPERSEDED terminal committed');
    const durableSup = await repository.queryAuthoritativeOperationById(supersedeOp.operationId);
    t.equal(OPERATION_METADATA_KEY.PEER_ADDRESSES in durableSup.stepsHistory[0], false);
    t.ok(durableSup.stepsHistory[0][OPERATION_METADATA_KEY.PLACEMENT_ADMISSION]);

    // 3. Non-terminal updateStep (including REPLACE at ACTIVE) preserves bootstrap blobs.
    const replaceOp = {
      operationId: 'op-replace-nonterminal-1',
      type: OperationType.REPLACE,
      partitionId: 'tbl-rep-p1',
      entityType: SERVICE_TYPE.PARTITION,
      entityId: 'tbl-rep-p1',
      replicaId: 'tbl-rep-p1-r4',
      sourceReplicaId: 'tbl-rep-p1-r1',
      sourceNodeId: 'node-1',
      targetNodeId: 'node-2',
      status: ReplicaStatus.SYNCING,
      workflowStep: WORKFLOW_STEP.SYNCING,
      createdAt: now,
      updatedAt: now + 100,
      completedAt: null,
      errorMessage: null,
      stepsHistory: [{
        step: WORKFLOW_STEP.PENDING,
        timestamp: now,
        [OPERATION_METADATA_KEY.SOURCE_REPLICA_ID]: 'tbl-rep-p1-r1',
        [OPERATION_METADATA_KEY.PEER_ADDRESSES]: ['node-2/partition/tbl-rep-p1-r4'],
      }],
    };
    await repository.persistNewOperation(replaceOp, {confirmPersistence: false});
    await owner.updateStep(replaceOp, WORKFLOW_STEP.ACTIVE, 'target_voter_ready');
    const durableActiveReplace = await repository.queryAuthoritativeOperationById(
      replaceOp.operationId,
    );
    t.same(
      durableActiveReplace.stepsHistory[0][OPERATION_METADATA_KEY.PEER_ADDRESSES],
      ['node-2/partition/tbl-rep-p1-r4'],
      'non-terminal REPLACE at ACTIVE does not strip peerAddresses prematurely',
    );
  } finally {
    await coordinator.shutdown();
  }
});

test('500 compacted terminal replica_operations rows stay well below 1 MiB ' +
  'in SQLite storage and serialized payload (vs >5 MiB before)',
async (t) => {
  const now = 1_700_000_000_000;
  const targetNodes = ['node-1', 'node-2', 'node-3'];
  const db = new Database(':memory:');
  t.teardown(() => db.close());
  db.exec(generateCreateTableSQL(REPLICA_OPERATIONS_SCHEMA));
  for (const idxSql of generateCreateIndexSQL(REPLICA_OPERATIONS_SCHEMA)) {
    db.exec(idxSql);
  }

  const mixedRows = [];
  let mixedStepsHistoryBytes = 0;
  for (let idx = 0; idx < 500; idx += 1) {
    const isFounder = idx % 5 < 2;
    const partitionId = `tbl-scale-p${Math.floor(idx / 3) + 1}`;
    const ordinal = idx % 3;
    let terminalOp;
    if (isFounder) {
      const cohort = buildFounderCompactTestCohort({
        partitionId,
        logIndex: idx + 1,
        foundingIntentId: `wf-split-${idx}:${partitionId}`,
        entryId: `found:wf-split-${idx}:${partitionId}`,
        targetNodes,
        now: now + idx,
      });
      const op = cohort[ordinal];
      terminalOp = compactTerminalOperationForPersistence({
        ...op,
        workflowStep: WORKFLOW_STEP.ACTIVE,
        status: ReplicaStatus.ACTIVE,
        updatedAt: now + idx + 400,
        completedAt: now + idx + 400,
        stepsHistory: [
          ...op.stepsHistory,
          {
            step: WORKFLOW_STEP.ACTIVE,
            timestamp: now + idx + 400,
            previousStep: WORKFLOW_STEP.SYNCING,
            reason: 'operation_completed',
            ownerKey: op.operationId,
            [OPERATION_METADATA_KEY.READINESS_SNAPSHOT]: compactEligibilitySnapshotForHistory({
              nodeId: op.targetNodeId,
              lifecycleState: 'running',
              dimensions: {
                [CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE]: true,
                [CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_PUBLISHED]: true,
              },
              reasons: [],
            }, CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE),
          },
        ],
      });
    } else {
      const opId = `pl-${partitionId}-${idx + 1}-0`;
      const replicaId = `${partitionId}-r${ordinal + 1}`;
      terminalOp = compactTerminalOperationForPersistence({
        operationId: opId,
        type: idx % 2 === 0 ? OperationType.ADD : OperationType.REMOVE,
        partitionId,
        entityType: SERVICE_TYPE.PARTITION,
        entityId: partitionId,
        replicaId,
        sourceNodeId: 'node-1',
        targetNodeId: targetNodes[ordinal],
        status: idx % 2 === 0 ? ReplicaStatus.ACTIVE : ReplicaStatus.REMOVED,
        workflowStep: idx % 2 === 0 ? WORKFLOW_STEP.ACTIVE : WORKFLOW_STEP.REMOVED,
        createdAt: now + idx,
        updatedAt: now + idx + 400,
        completedAt: now + idx + 400,
        errorMessage: null,
        stepsHistory: [
          {
            step: WORKFLOW_STEP.PENDING,
            timestamp: now + idx,
            [OPERATION_METADATA_KEY.PLACEMENT_ADMISSION]: {
              entryId: `placement-admit:node-1:${idx}`,
              transitionKind: PLACEMENT_TRANSITION_KIND.PLACEMENT,
              placementClass: 'USER',
              repair: false,
              formationLatchEpoch: 1,
              foundingIntentId: null,
            },
          },
          {
            step: WORKFLOW_STEP.SENDING,
            timestamp: now + idx + 100,
            previousStep: WORKFLOW_STEP.PENDING,
            reason: 'dispatch_sending',
            ownerKey: opId,
          },
          {
            step: idx % 2 === 0 ? WORKFLOW_STEP.ACTIVE : WORKFLOW_STEP.REMOVED,
            timestamp: now + idx + 200,
            previousStep: WORKFLOW_STEP.SENDING,
            reason: 'operation_completed',
            ownerKey: opId,
          },
        ],
      });
    }
    const row = buildCanonicalReplicaOperationRow(terminalOp, null);
    const cols = Object.keys(row);
    db.prepare(
      `INSERT INTO replica_operations (${cols.join(', ')}) ` +
        `VALUES (${cols.map(() => '?').join(', ')})`,
    ).run(...cols.map((col) => row[col]));
    mixedRows.push(row);
    mixedStepsHistoryBytes += Buffer.byteLength(row.steps_history);
  }

  const sqliteBytes =
    db.pragma('page_count', {simple: true}) * db.pragma('page_size', {simple: true});
  const nonNullJsonBytes = Buffer.byteLength(JSON.stringify(
    mixedRows.map((row) =>
      Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)),
    ),
  ));
  t.ok(
    sqliteBytes < 1024 * 1024,
    '500 compacted terminal rows in SQLite stay well below 1 MiB ' +
      `(measured ${sqliteBytes} B)`,
  );
  t.ok(
    mixedStepsHistoryBytes < 512 * 1024,
    '500 compacted terminal steps_history payloads stay < 512 KiB ' +
      `(measured ${mixedStepsHistoryBytes} B, avg ` +
      `${Math.round(mixedStepsHistoryBytes / 500)} B/row)`,
  );
  t.ok(
    nonNullJsonBytes < 1024 * 1024,
    '500 compacted terminal non-null JSON rows serialize well below 1 MiB ' +
      `(measured ${nonNullJsonBytes} B, avg ${Math.round(nonNullJsonBytes / 500)} B/row)`,
  );
});
