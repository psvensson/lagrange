import fc from 'fast-check';
import {test} from '../../src/test-helpers/tap.js';
import {
  MIGRATION_CATALOG_STAMP_KEY,
  MIGRATION_DEFAULT,
  MIGRATION_ERROR_CODE,
  MIGRATION_LOG_MSG,
  MIGRATION_STATUS,
  MIGRATION_TYPE,
} from '../../src/migration/migration-constants.js';
import {
  TIMEOUT_BUDGET_DEFAULT,
  createTopLevelOperationBudget,
  getRemainingBudgetMs,
} from '../../src/control-plane/timeout-budget.js';
import {
  alterSpecOf,
  createAlterSpec,
  createCoordinatorHarness,
  createInitialSchema,
  createSqlitePartitionExecution,
  expectedTransitionAllowed,
} from './migration-coordinator-core-harness.js';

test('Property 1: Migration record creation completeness', async (t) => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(...Object.values(MIGRATION_TYPE)),
      fc.integer({min: 1, max: 1000}),
      async (migrationType, seed) => {
        const harness = createCoordinatorHarness({
          tableId: `table-${seed}`,
          tableName: `users_${seed}`,
          partitions: [
            {partition_id: `table-${seed}-p1`, table_id: `table-${seed}`},
          ],
        });
        const alterSpec = createAlterSpec(migrationType, seed);
        const migrationId = await harness.coordinator.initiateMigration(
          harness.tableId,
          alterSpec,
        );
        const row = harness.state.migrations.find(
          (entry) => entry.migration_id === migrationId,
        );
        return (
          row &&
          row.table_id === harness.tableId &&
          row.migration_type === migrationType &&
          row.status === MIGRATION_STATUS.PENDING &&
          row.current_stage === MIGRATION_STATUS.PENDING &&
          Number.isFinite(row.created_at) &&
          Number.isFinite(row.updated_at) &&
          typeof row.source_schema === 'string' &&
          typeof row.target_schema === 'string'
        );
      },
    ),
    {numRuns: 10},
  );
  t.pass('migration record creation includes required fields');
});
test('Property 2: Active migration exclusion', async (t) => {
  await fc.assert(
    fc.asyncProperty(fc.uuid(), async (tableId) => {
      const conflictingMigrationId = `m-${tableId}`;
      const harness = createCoordinatorHarness({
        tableId,
        tableName: `users_${tableId.slice(0, 6)}`,
        migrations: [
          {
            migration_id: conflictingMigrationId,
            table_id: tableId,
            table_name: `users_${tableId.slice(0, 6)}`,
            migration_type: MIGRATION_TYPE.ADD_COLUMN,
            source_schema: JSON.stringify(createInitialSchema()),
            target_schema: JSON.stringify({schema: createInitialSchema()}),
            status: MIGRATION_STATUS.DUAL_WRITE,
            current_stage: MIGRATION_STATUS.DUAL_WRITE,
            error_message: null,
            created_at: 1,
            updated_at: 1,
            completed_at: null,
          },
        ],
      });

      try {
        await harness.coordinator.initiateMigration(
          tableId,
          createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, 1),
        );
        return false;
      } catch (error) {
        return String(error.message || '').includes(conflictingMigrationId);
      }
    }),
    {numRuns: 10},
  );
  t.pass('active migrations are rejected with conflict id');
});
test('Property 3: Partition migration record enumeration', async (t) => {
  await fc.assert(
    fc.asyncProperty(fc.integer({min: 1, max: 20}), async (partitionCount) => {
      const tableId = `table-${partitionCount}`;
      const partitions = [];
      for (let index = 0; index < partitionCount; index++) {
        partitions.push({
          partition_id: `${tableId}-p${index + 1}`,
          table_id: tableId,
        });
      }
      const harness = createCoordinatorHarness({
        tableId,
        tableName: `users_${partitionCount}`,
        partitions,
      });

      const migrationId = await harness.coordinator.initiateMigration(
        tableId,
        createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, partitionCount),
      );
      const count = harness.state.partitionMigrations.filter((row) => {
        return row.migration_id === migrationId;
      }).length;
      return count === partitionCount;
    }),
    {numRuns: 10},
  );
  t.pass('partition rows are created for every table partition');
});
// supersedes-sealed-properties (owner ruling 4; Quest
// migration-physical-step-after-supersession, slice S4):
// this test pinned FAILED as a transition from every non-terminal status
// (through the harness's expected rule) and the cancel transitions. FAILED is
// now allowed only from PENDING, and there is no cancellation.
// supersedes-sealed-properties (owner direction 2026-12-05 set 6, instruction
// 4; Quest migration-refused-step-settlement): Old property: 'FAILED is now
// allowed only from PENDING'. New anchor: FAILED from DUAL_WRITE only on the
// settlement predicate (every partition of the committed set answered the
// committed refusal under its step key, in one advance; reason
// migration_step_refused_settled); any other failure after DUAL_WRITE stays a
// recorded attempt. Property 18 checks the transition rule without a reason,
// which is unchanged; the reason-gated transition is
// test/migration/migration-refused-step-settlement.test.js.
test('Property 18: Monotonic stage transitions', async (t) => {
  const harness = createCoordinatorHarness();
  await fc.assert(
    fc.property(
      fc.constantFrom(...Object.values(MIGRATION_STATUS)),
      fc.constantFrom(...Object.values(MIGRATION_STATUS)),
      (fromStage, toStage) => {
        const expected = expectedTransitionAllowed(fromStage, toStage);
        return (
          harness.coordinator.isMonotonicStepAllowed(
            fromStage,
            toStage,
          ) === expected
        );
      },
    ),
    {numRuns: 10},
  );
  t.pass(
    'transition validation enforces monotonic ordering with terminal exceptions',
  );
});
const {MINIMUM_OPERATION_BUDGET_MS} = TIMEOUT_BUDGET_DEFAULT;
const MINIMUM_BUDGET_EXAMPLE_CONFIGURED_MS = 100;
test('Property 20: Timeout budget derivation', async (t) => {
  await fc.assert(
    fc.property(
      fc.integer({min: 100, max: 5000}),
      fc.integer({min: 0, max: 4000}),
      (configuredBudgetMs, elapsedMs) => {
        const nowMs = 100000;
        const startedAtMs = nowMs - elapsedMs;
        const parentBudget = createTopLevelOperationBudget({
          configuredBudgetMs,
          operationName: 'migration_parent',
          startedAtMs,
          now: () => nowMs,
        });

        const harness = createCoordinatorHarness({
          nowValues: [nowMs, nowMs, nowMs],
        });
        const allocation = harness.coordinator.migrationTimeoutPolicy.allocate({
          timeoutBudget: parentBudget,
          now: () => nowMs,
        });
        const childBudget = allocation.budget;

        const remainingBudgetMs = getRemainingBudgetMs(parentBudget, {
          now: () => nowMs,
        });
        // The budget owner refuses a child below its minimum operation
        // budget (architecture overview, Timeout Budget Tree), and only then.
        const refused = !allocation.allowed || !childBudget;
        if (refused !== remainingBudgetMs < MINIMUM_OPERATION_BUDGET_MS) {
          return false;
        }
        return refused || (
          childBudget.configuredBudgetMs <= remainingBudgetMs &&
          childBudget.configuredBudgetMs <= configuredBudgetMs
        );
      },
    ),
    // The floor's boundary every run: 0, floor - 1 and floor ms remaining.
    {numRuns: 10, examples: [
      [MINIMUM_BUDGET_EXAMPLE_CONFIGURED_MS, MINIMUM_BUDGET_EXAMPLE_CONFIGURED_MS],
      [MINIMUM_BUDGET_EXAMPLE_CONFIGURED_MS,
        MINIMUM_BUDGET_EXAMPLE_CONFIGURED_MS - MINIMUM_OPERATION_BUDGET_MS + 1],
      [MINIMUM_BUDGET_EXAMPLE_CONFIGURED_MS,
        MINIMUM_BUDGET_EXAMPLE_CONFIGURED_MS - MINIMUM_OPERATION_BUDGET_MS],
    ]},
  );
  t.pass('child budget is derived from remaining parent time, refused below the floor');
});
test('Property 4: Dual-write schema shape acceptance', async (t) => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.boolean(), {minLength: 1, maxLength: 12}),
      async (includeNewColumnFlags) => {
        const sqlite = createSqlitePartitionExecution({tableName: 'users'});
        const harness = createCoordinatorHarness({
          executeOnPartition: sqlite.executeOnPartition,
        });

        try {
          const alterSpec = alterSpecOf('ALTER TABLE users ADD COLUMN age INTEGER DEFAULT 5');
          const migrationId = await harness.coordinator.initiateMigration(
            harness.tableId,
            alterSpec,
          );
          await harness.coordinator.transitionMigrationStage(
            migrationId,
            MIGRATION_STATUS.DUAL_WRITE,
            'test_dual_write_stage',
            {decidedFromStatus: MIGRATION_STATUS.PENDING},
          );
          await harness.coordinator.executePartitionSql(
            harness.state.partitions[0].partition_id,
            alterSpec.sql,
            [],
            {forRead: false},
          );

          let nextId = 1;
          for (const includeNewColumn of includeNewColumnFlags) {
            if (includeNewColumn) {
              await harness.coordinator.executePartitionSql(
                harness.state.partitions[0].partition_id,
                'INSERT INTO users (id, name, age) VALUES (?, ?, ?)',
                [nextId, `user_${nextId}`, 50 + nextId],
                {forRead: false},
              );
            } else {
              await harness.coordinator.executePartitionSql(
                harness.state.partitions[0].partition_id,
                'INSERT INTO users (id, name) VALUES (?, ?)',
                [nextId, `user_${nextId}`],
                {forRead: false},
              );
            }
            nextId += 1;
          }

          const queryResult = await harness.coordinator.executePartitionSql(
            harness.state.partitions[0].partition_id,
            'SELECT id, name, age FROM users ORDER BY id',
            [],
            {forRead: true},
          );
          return (
            queryResult.success === true &&
            queryResult.rows.length === includeNewColumnFlags.length
          );
        } finally {
          sqlite.close();
        }
      },
    ),
    {numRuns: 10},
  );
  t.pass('dual-write accepts both legacy and expanded write shapes');
});
test('Property 5: Dual-write default application and query inclusion', async (t) => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({min: 1, max: 20}),
      fc.integer({min: 0, max: 500}),
      async (rowCount, defaultValue) => {
        const sqlite = createSqlitePartitionExecution({tableName: 'users'});
        const harness = createCoordinatorHarness({
          executeOnPartition: sqlite.executeOnPartition,
        });

        try {
          const alterSpec = alterSpecOf(
            `ALTER TABLE users ADD COLUMN age INTEGER DEFAULT ${defaultValue}`);
          const migrationId = await harness.coordinator.initiateMigration(
            harness.tableId,
            alterSpec,
          );
          await harness.coordinator.transitionMigrationStage(
            migrationId,
            MIGRATION_STATUS.DUAL_WRITE,
            'test_dual_write_stage',
            {decidedFromStatus: MIGRATION_STATUS.PENDING},
          );
          await harness.coordinator.executePartitionSql(
            harness.state.partitions[0].partition_id,
            alterSpec.sql,
            [],
            {forRead: false},
          );

          for (let rowId = 1; rowId <= rowCount; rowId++) {
            await harness.coordinator.executePartitionSql(
              harness.state.partitions[0].partition_id,
              'INSERT INTO users (id, name) VALUES (?, ?)',
              [rowId, `u_${rowId}`],
              {forRead: false},
            );
          }

          const queryResult = await harness.coordinator.executePartitionSql(
            harness.state.partitions[0].partition_id,
            'SELECT age FROM users ORDER BY id',
            [],
            {forRead: true},
          );

          if (
            queryResult.success !== true ||
            queryResult.rows.length !== rowCount
          ) {
            return false;
          }
          return queryResult.rows.every((row) => row.age === defaultValue);
        } finally {
          sqlite.close();
        }
      },
    ),
    {numRuns: 10},
  );
  t.pass(
    'dual-write writes without new columns persist defaults and remain queryable',
  );
});
test('Property 7: Partition operation retry with backoff and recording', async (t) => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({min: 0, max: MIGRATION_DEFAULT.MAX_RETRY_COUNT + 2}),
      async (failureCount) => {
        const harness = createCoordinatorHarness();
        harness.coordinator.buildExponentialBackoffDelay = () => 0;

        const migrationId = await harness.coordinator.initiateMigration(
          harness.tableId,
          createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, 1),
        );
        const decidedFrom = {...harness.state.partitionMigrations[0]};
        const partitionId = decidedFrom.partition_id;
        let attempt = 0;
        const operation = async () => {
          attempt += 1;
          if (attempt <= failureCount) {
            throw new Error(`simulated failure ${attempt}`);
          }
          return {success: true};
        };

        let operationSucceeded = false;
        try {
          await harness.coordinator.runPartitionOperationWithRetry({
            partitionRow: decidedFrom,
            timeoutBudget: null,
            operation,
          });
          operationSucceeded = true;
        } catch (_error) {
          operationSucceeded = false;
        }

        const partitionRow = harness.state.partitionMigrations.find((row) => {
          return (
            row.migration_id === migrationId && row.partition_id === partitionId
          );
        });
        const expectedFailureAttempts = Math.min(
          failureCount,
          MIGRATION_DEFAULT.MAX_RETRY_COUNT + 1,
        );
        const expectedSuccess =
          failureCount <= MIGRATION_DEFAULT.MAX_RETRY_COUNT;
        return (
          operationSucceeded === expectedSuccess &&
          partitionRow.retry_count === expectedFailureAttempts &&
          partitionRow.status === decidedFrom.status
        );
      },
    ),
    {numRuns: 10},
  );
  t.pass('retry path records retry_count, keeps the decided-from status and ' +
    'respects retry budget');
});
test('Property 8: Aggregate partition completion triggers parent transition', async (t) => {
  await fc.assert(
    fc.asyncProperty(fc.integer({min: 1, max: 20}), async (partitionCount) => {
      const tableId = `table-parent-${partitionCount}`;
      const partitions = [];
      for (let index = 0; index < partitionCount; index++) {
        partitions.push({
          partition_id: `${tableId}-p${index + 1}`,
          table_id: tableId,
        });
      }
      const harness = createCoordinatorHarness({
        tableId,
        tableName: `users_${partitionCount}`,
        partitions,
        executeOnPartition: async (_partitionId, sql, _params, forRead) => {
          if (forRead && /SELECT rowid AS row_id/i.test(sql)) {
            return {success: true, rows: []};
          }
          return {success: true, rows: []};
        },
      });
      const migrationId = await harness.coordinator.initiateMigration(
        tableId,
        createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, partitionCount),
      );
      const createdRow = harness.state.migrations.find(
        (row) => row.migration_id === migrationId,
      );
      await harness.coordinator.executeDualWriteStage(createdRow, null);
      const afterDualWrite = harness.state.migrations.find(
        (row) => row.migration_id === migrationId,
      );
      if (afterDualWrite.status !== MIGRATION_STATUS.DUAL_WRITE_COMPLETE) {
        return false;
      }
      await harness.coordinator.executeBackfillStage(afterDualWrite, null);
      const afterBackfill = harness.state.migrations.find(
        (row) => row.migration_id === migrationId,
      );
      return afterBackfill.status === MIGRATION_STATUS.BACKFILL_COMPLETE;
    }),
    {numRuns: 10},
  );
  t.pass(
    'parent transitions complete once all partition rows reach completion stage',
  );
});
// supersedes-sealed-properties: this property pinned the BEGIN/COMMIT
// cutover session (table and partition rows in one transaction, rolled back
// on a partition row failure). Under owner ruling 3 the cutover is one
// autocommit compare-and-set of the catalog on the source bytes, writing no
// partition row; a catalog that moved is exposed, never FAILED.
test('Property 12: The cutover is one catalog compare-and-set on the source bytes',
  async (t) => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({min: 1, max: 10}),
        fc.boolean(),
        async (partitionCount, catalogMoved) => {
          const tableId = `table-cutover-${partitionCount}-${catalogMoved ? 1 : 0}`;
          const partitions = [];
          for (let index = 0; index < partitionCount; index++) {
            partitions.push({
              partition_id: `${tableId}-p${index + 1}`,
              table_id: tableId,
            });
          }
          const alterSpec = createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, 12);
          const migrationId = `migration-cutover-${partitionCount}`;
          const sourceBytes = JSON.stringify(createInitialSchema());
          const movedBytes = JSON.stringify({...createInitialSchema(),
            [MIGRATION_CATALOG_STAMP_KEY]: 'another-migration'});
          const targetSchema = {
            ...createInitialSchema(),
            columns: [
              ...createInitialSchema().columns,
              {name: alterSpec.columnName, type: alterSpec.dataType},
            ],
            [MIGRATION_CATALOG_STAMP_KEY]: migrationId,
          };
          const harness = createCoordinatorHarness({
            tableId,
            tableName: `users_cutover_${partitionCount}`,
            partitions,
            tables: [{table_id: tableId, table_name: `users_cutover_${partitionCount}`,
              schema_definition: catalogMoved ? movedBytes : sourceBytes}],
            migrations: [
              {
                migration_id: migrationId,
                table_id: tableId,
                table_name: `users_cutover_${partitionCount}`,
                migration_type: alterSpec.migrationType,
                source_schema: sourceBytes,
                target_schema: JSON.stringify({schema: targetSchema, alterSpec}),
                status: MIGRATION_STATUS.BACKFILL_COMPLETE,
                current_stage: MIGRATION_STATUS.BACKFILL_COMPLETE,
                error_message: null,
                created_at: 1,
                updated_at: 1,
                completed_at: null,
              },
            ],
            partitionMigrations: partitions.map((partition) => ({
              migration_id: migrationId,
              partition_id: partition.partition_id,
              status: MIGRATION_STATUS.BACKFILL_COMPLETE,
              backfill_cursor: '8',
              retry_count: 0,
              error_message: null,
              updated_at: 1,
            })),
          });
          const partitionRowsBefore = JSON.stringify(harness.state.partitionMigrations);

          await harness.coordinator.executeCutoverStage(harness.state.migrations[0], null);

          const migrationRow = harness.state.migrations[0];
          const partitionRowsUntouched =
            JSON.stringify(harness.state.partitionMigrations) === partitionRowsBefore;
          if (catalogMoved) {
            return harness.state.tables[0].schema_definition === movedBytes &&
              migrationRow.status === MIGRATION_STATUS.CUTOVER_PENDING &&
              String(migrationRow.error_message).startsWith(
                MIGRATION_ERROR_CODE.CUTOVER_SOURCE_MISMATCH) &&
              harness.state.catalogUpdateCount === 1 &&
              partitionRowsUntouched;
          }
          return harness.state.tables[0].schema_definition ===
              JSON.stringify(targetSchema) &&
            migrationRow.status === MIGRATION_STATUS.COMPLETED &&
            harness.state.catalogUpdateCount === 1 &&
            partitionRowsUntouched;
        },
      ),
      {numRuns: 10},
    );
    t.pass('the cutover decides by one catalog compare-and-set and writes no partition row');
  });
test('initiation supports all migration types', async (t) => {
  for (const migrationType of Object.values(MIGRATION_TYPE)) {
    const harness = createCoordinatorHarness({
      tableId: `table-${migrationType}`,
      tableName: `users_${migrationType}`,
      partitions: [
        {
          partition_id: `table-${migrationType}-p1`,
          table_id: `table-${migrationType}`,
        },
      ],
    });
    const migrationId = await harness.coordinator.initiateMigration(
      harness.tableId,
      createAlterSpec(migrationType, 1),
    );
    t.ok(migrationId, `initiated migration type ${migrationType}`);
  }
});

test('duplicate active migration on same table is rejected', async (t) => {
  const harness = createCoordinatorHarness();
  await harness.coordinator.initiateMigration(
    harness.tableId,
    createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, 1),
  );
  await t.rejects(
    harness.coordinator.initiateMigration(
      harness.tableId,
      createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, 2),
    ),
  );
});

// supersedes-sealed-properties: this test pinned a failed COMMIT rolled back
// and committed again (rollbackCount 1, commitCount 2). The cutover is now one
// catalog compare-and-set: a refused write is retried within the bound.
test('a refused cutover catalog write keeps the migration in cutover_pending ' +
  'and is retried to completion', async (t) => {
  const alterSpec = createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, 33);
  const migrationId = 'migration-cutover-retry';
  const harness = createCoordinatorHarness({
    catalogRefusals: 1,
    migrations: [
      {
        migration_id: migrationId,
        table_id: 'table-1',
        table_name: 'users',
        migration_type: alterSpec.migrationType,
        source_schema: JSON.stringify(createInitialSchema()),
        target_schema: JSON.stringify({
          schema: {
            columns: [
              {name: 'id', type: 'TEXT', primaryKey: true},
              {name: 'name', type: 'TEXT'},
              {name: alterSpec.columnName, type: alterSpec.dataType},
            ],
            [MIGRATION_CATALOG_STAMP_KEY]: migrationId,
          },
          alterSpec,
        }),
        status: MIGRATION_STATUS.BACKFILL_COMPLETE,
        current_stage: MIGRATION_STATUS.BACKFILL_COMPLETE,
        error_message: null,
        created_at: 1,
        updated_at: 1,
        completed_at: null,
      },
    ],
    partitionMigrations: [
      {
        migration_id: migrationId,
        partition_id: 'table-1-p1',
        status: MIGRATION_STATUS.BACKFILL_COMPLETE,
        backfill_cursor: '4',
        retry_count: 0,
        error_message: null,
        updated_at: 1,
      },
    ],
  });
  const migrationRow = harness.state.migrations[0];

  await harness.coordinator.executeCutoverStage(migrationRow, null);

  const finalRow = harness.state.migrations[0];
  const workflow =
    harness.coordinator.workflowCoordinator.getWorkflowById(migrationId);
  const failedTransition = workflow.transitionHistory.find(
    (entry) => entry.nextStep === MIGRATION_STATUS.FAILED,
  );
  t.equal(finalRow.status, MIGRATION_STATUS.COMPLETED);
  t.equal(harness.state.catalogUpdateCount, 2, 'refused once, then applied');
  t.equal(JSON.parse(harness.state.tables[0].schema_definition)[MIGRATION_CATALOG_STAMP_KEY],
    migrationId, 'the catalog carries the migration\'s stamp');
  t.equal(Boolean(failedTransition), false);
});

test('durable transition persistence records previous/next stage, reason, timestamp', async (t) => {
  const harness = createCoordinatorHarness();
  const migrationId = await harness.coordinator.initiateMigration(
    harness.tableId,
    createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, 34),
  );

  await harness.coordinator.transitionMigrationStage(
    migrationId,
    MIGRATION_STATUS.DUAL_WRITE,
    'test_transition_reason',
    {decidedFromStatus: MIGRATION_STATUS.PENDING},
  );

  const workflow =
    harness.coordinator.workflowCoordinator.getWorkflowById(migrationId);
  const transition = workflow.transitionHistory[0];
  t.equal(transition.previousStep, MIGRATION_STATUS.PENDING);
  t.equal(transition.nextStep, MIGRATION_STATUS.DUAL_WRITE);
  t.equal(transition.reason, 'test_transition_reason');
  t.equal(Number.isFinite(transition.timestamp), true);
  t.equal(transition.previous_stage, MIGRATION_STATUS.PENDING);
  t.equal(transition.next_stage, MIGRATION_STATUS.DUAL_WRITE);
});

test('stage transition emits structured migration log entry', async (t) => {
  const logEntries = [];
  const harness = createCoordinatorHarness({
    logger: {
      info(message, payload) {
        logEntries.push({message, payload});
      },
      warn() {},
      error() {},
      debug() {},
    },
  });
  const migrationId = await harness.coordinator.initiateMigration(
    harness.tableId,
    createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, 35),
  );

  await harness.coordinator.transitionMigrationStage(
    migrationId,
    MIGRATION_STATUS.DUAL_WRITE,
    'log_test_transition',
    {decidedFromStatus: MIGRATION_STATUS.PENDING},
  );

  const transitionLog = logEntries.find(
    (entry) =>
      entry.message === MIGRATION_LOG_MSG.STAGE_TRANSITION &&
      entry.payload?.migration_id === migrationId &&
      entry.payload?.previous_stage === MIGRATION_STATUS.PENDING &&
      entry.payload?.next_stage === MIGRATION_STATUS.DUAL_WRITE &&
      entry.payload?.reason === 'log_test_transition',
  );
  t.equal(Boolean(transitionLog), true);
});

test('partition migration record count matches 1/3/5 partitions', async (t) => {
  for (const partitionCount of [1, 3, 5]) {
    const partitions = [];
    for (let index = 0; index < partitionCount; index++) {
      partitions.push({
        partition_id: `table-${partitionCount}-p${index + 1}`,
        table_id: `table-${partitionCount}`,
      });
    }
    const harness = createCoordinatorHarness({
      tableId: `table-${partitionCount}`,
      tableName: `users_${partitionCount}`,
      partitions,
    });

    const migrationId = await harness.coordinator.initiateMigration(
      harness.tableId,
      createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, partitionCount),
    );
    const rows = harness.state.partitionMigrations.filter(
      (row) => row.migration_id === migrationId,
    );
    t.equal(
      rows.length,
      partitionCount,
      `created ${partitionCount} partition rows`,
    );
  }
});

test('recovery resumes from persisted stage without re-running completed stages', async (t) => {
  const harness = createCoordinatorHarness({
    migrations: [
      {
        migration_id: 'migration-1',
        table_id: 'table-1',
        table_name: 'users',
        migration_type: MIGRATION_TYPE.ADD_COLUMN,
        source_schema: JSON.stringify(createInitialSchema()),
        target_schema: JSON.stringify({
          schema: createInitialSchema(),
          alterSpec: createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, 1),
        }),
        status: MIGRATION_STATUS.BACKFILL_COMPLETE,
        current_stage: MIGRATION_STATUS.BACKFILL_COMPLETE,
        error_message: null,
        created_at: 1,
        updated_at: 1,
        completed_at: null,
      },
    ],
    partitionMigrations: [
      {
        migration_id: 'migration-1',
        partition_id: 'table-1-p1',
        status: MIGRATION_STATUS.BACKFILL_COMPLETE,
        backfill_cursor: '10',
        retry_count: 0,
        error_message: null,
        updated_at: 1,
      },
    ],
  });

  let dualWriteCalled = 0;
  let backfillCalled = 0;
  let cutoverCalled = 0;
  harness.coordinator.executeDualWriteStage = async () => {
    dualWriteCalled += 1;
  };
  harness.coordinator.executeBackfillStage = async () => {
    backfillCalled += 1;
  };
  harness.coordinator.executeCutoverStage = async () => {
    cutoverCalled += 1;
  };

  const recoveryResult = await harness.coordinator.recoverMigrations();
  t.equal(recoveryResult.recovered, 1);
  t.equal(dualWriteCalled, 0);
  t.equal(backfillCalled, 0);
  t.equal(cutoverCalled, 1);
});

// supersedes-sealed-properties (owner ruling 4; Quest
// migration-physical-step-after-supersession, slice S4):
// this test pinned FAILED with the error after the partition retries were spent
// at DUAL_WRITE. The migration now keeps DUAL_WRITE with the error as its
// attempt record.
test('retry exhaustion after DUAL_WRITE records an attempt with the error and ' +
  'keeps the migration in dual_write', async (t) => {
  const harness = createCoordinatorHarness({
    executeOnPartition: async () => ({
      success: false,
      error: 'partition apply failed',
    }),
  });
  const migrationId = await harness.coordinator.initiateMigration(
    harness.tableId,
    createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, 1),
  );

  await harness.coordinator.advanceMigration(migrationId);
  const row = harness.state.migrations.find(
    (entry) => entry.migration_id === migrationId,
  );
  t.equal(row.status, MIGRATION_STATUS.DUAL_WRITE);
  t.match(row.error_message, /partition apply failed|retry/i);
  t.ok(row.updated_at >= row.created_at);
});
