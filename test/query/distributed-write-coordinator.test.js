import {test} from '../../src/test-helpers/tap.js';
import {DistributedWriteCoordinator} from '../../src/query/distributed/distributed-write-coordinator.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';

const config = ConfigurationManager.getInstance();
const ORIGIN_HLC = '1785630280000:1:node-2';
if (!config.isInitialized()) {
  config.initialize();
}

function createTablePartitions() {
  return [
    {partition_id: 'p1', partition_key_start: null, partition_key_end: 'm', partition_key_type: 'TEXT'},
    {partition_id: 'p2', partition_key_start: 'm', partition_key_end: null, partition_key_type: 'TEXT'},
  ];
}

function createInsertExecutor() {
  return {
    async executeInsert(partitionAst, _partitionId, params) {
      const rows = partitionAst.values.map((row) => {
        const idExpr = row[0];
        if (typeof idExpr.index === 'number') {
          return {id: params[idExpr.index]};
        }
        return {id: idExpr.value};
      });
      return {
        success: true,
        affectedRows: partitionAst.values.length,
        rows,
      };
    },
    async executeUpdate(_ast, partitionIds, _params) {
      return {
        success: true,
        affectedRows: 1,
        rows: [{partitionId: partitionIds[0]}],
      };
    },
    async executeDelete(_ast, _partitionIds, _params) {
      return {
        success: true,
        affectedRows: 1,
        rows: [],
      };
    },
  };
}

test('DistributedWriteCoordinator - routes multi-row INSERT to all partitions', async (t) => {
  const partitions = createTablePartitions();
  const coordinator = new DistributedWriteCoordinator({
    partitionResolver: {
      resolvePartitionForKey(_table, keyValue) {
        return String(keyValue) < 'm' ? 'p1' : 'p2';
      },
    },
    queryExecutor: createInsertExecutor(),
    getTablePartitions() {
      return partitions;
    },
    getTableInfo() {
      return {primaryKey: 'id'};
    },
  });

  const ast = new SQLParser(
    'INSERT INTO users (id, name) VALUES (?, ?), (?, ?) RETURNING id',
  ).parse();
  const params = ['alice', 'Alice', 'zack', 'Zack'];

  const plan = coordinator.createWritePlan(ast, params, {sessionId: 's1'});
  t.equal(plan.partitionStatements.size, 2);
  t.equal(plan.idempotencyKey, plan.operationId);

  const result = await coordinator.executePlan(plan, params);
  t.equal(result.success, true);
  t.equal(result.affectedRows, 2);
  t.same(result.partitions, ['p1', 'p2']);
  t.same(result.rows.map((row) => row.id).sort(), ['alice', 'zack']);
});

test('DistributedWriteCoordinator preserves the shared committed origin HLC',
  async (t) => {
    const coordinator = new DistributedWriteCoordinator({
      partitionResolver: {},
      queryExecutor: {
        async executeUpdate() {
          return {
            success: true,
            affectedRows: 1,
            rows: [],
            originHlc: ORIGIN_HLC,
          };
        },
      },
      getTablePartitions() {
        return [];
      },
      getTableInfo() {
        return {primaryKey: 'id'};
      },
    });
    const ast = new SQLParser(
      'UPDATE users SET status = \'active\' WHERE id = 1',
    ).parse();
    const plan = coordinator.createWritePlan(ast, [], {
      partitionIds: ['p1'],
    });

    const result = await coordinator.executePlan(plan, []);

    t.equal(
      result.originHlc,
      ORIGIN_HLC,
      'the outer write owner retains the exact participant CDC version',
    );
  });

test('DistributedWriteCoordinator - surfaces participant failures', async (t) => {
  const coordinator = new DistributedWriteCoordinator({
    partitionResolver: {},
    queryExecutor: {
      async executeInsert() {
        return {success: true, affectedRows: 0, rows: []};
      },
      async executeUpdate(_ast, partitionIds, _params) {
        if (partitionIds[0] === 'p2') {
          return {success: false, error: 'update failed', affectedRows: 0, rows: []};
        }
        return {success: true, affectedRows: 1, rows: [{id: 1}]};
      },
      async executeDelete() {
        return {success: true, affectedRows: 0, rows: []};
      },
    },
    getTablePartitions() {
      return [];
    },
    getTableInfo() {
      return {primaryKey: 'id'};
    },
  });

  const ast = new SQLParser(
    'UPDATE users SET status = \'active\' WHERE id > 0 RETURNING id',
  ).parse();
  const plan = coordinator.createWritePlan(ast, [], {
    partitionIds: ['p1', 'p2'],
    idempotencyKey: 'explicit-key',
  });

  const result = await coordinator.executePlan(plan, []);
  t.equal(result.success, false);
  t.equal(result.idempotencyKey, 'explicit-key');
  t.same(result.failedPartitions, ['p2']);
  t.equal(result.affectedRows, 1);
  t.same(result.rows, [{id: 1}]);
});

test('DistributedWriteCoordinator delegates participant retry ownership', async (t) => {
  const attempts = new Map();
  const coordinator = new DistributedWriteCoordinator({
    partitionResolver: {},
    queryExecutor: {
      async executeInsert() {
        return {success: true, affectedRows: 0, rows: []};
      },
      async executeUpdate() {
        return {success: true, affectedRows: 0, rows: []};
      },
      async executeDelete(_ast, partitionIds, _params) {
        const partitionId = partitionIds[0];
        const attempt = (attempts.get(partitionId) || 0) + 1;
        attempts.set(partitionId, attempt);
        throw new Error('terminal participant failure');
      },
    },
    getTablePartitions() {
      return [];
    },
    getTableInfo() {
      return {primaryKey: 'id'};
    },
  });

  const ast = new SQLParser('DELETE FROM users WHERE id = 1').parse();
  const plan = coordinator.createWritePlan(ast, [], {partitionIds: ['p1']});

  const result = await coordinator.executePlan(plan, []);
  t.equal(result.success, false);
  t.equal(result.affectedRows, 0);
  t.equal(
    attempts.get('p1'),
    1,
    'the aggregation owner must not replay a canonical delivery outcome',
  );
});

test('DistributedWriteCoordinator preserves committed deterministic failure identity',
  async (t) => {
    let executions = 0;
    const coordinator = new DistributedWriteCoordinator({
      partitionResolver: {},
      queryExecutor: {
        async executeInsert() {
          return {success: true, affectedRows: 0, rows: []};
        },
        async executeUpdate() {
          executions += 1;
          return executions === 1 ? {
            success: false,
            error: 'UNIQUE constraint failed: services.service_id',
            failureCode: 'SQLITE_CONSTRAINT_PRIMARYKEY',
            committed: true,
            outcome: 'statement_failed',
            logIndex: 41,
            entryId: 'entry-41',
          } : {success: true, affectedRows: 1, rows: []};
        },
        async executeDelete() {
          return {success: true, affectedRows: 0, rows: []};
        },
      },
      getTablePartitions: () => [],
      getTableInfo: () => ({primaryKey: 'id'}),
    });
    const ast = new SQLParser(
      'UPDATE users SET status = \'active\' WHERE id = 1',
    ).parse();
    const firstPlan = coordinator.createWritePlan(ast, [], {
      partitionIds: ['p1'], operationId: 'operation-41',
      idempotencyKey: 'entry-41',
    });
    const failed = await coordinator.executePlan(firstPlan, []);
    t.match(failed.firstFailedParticipant, {
      failureCode: 'SQLITE_CONSTRAINT_PRIMARYKEY',
      committed: true,
      outcome: 'statement_failed',
      logIndex: 41,
      entryId: 'entry-41',
    }, 'aggregate retains the committed participant disposition');
    t.equal(executions, 1, 'deterministic failing executor runs once');
    const nextPlan = coordinator.createWritePlan(ast, [], {
      partitionIds: ['p1'], operationId: 'operation-42',
      idempotencyKey: 'entry-42',
    });
    t.equal((await coordinator.executePlan(nextPlan, [])).success, true,
      'a distinct subsequent write advances independently');
    t.equal(executions, 2, 'no retry storm minted extra execution identities');
  });

test('DistributedWriteCoordinator - propagates global execution options to participants',
  async (t) => {
    const capturedExecutionOptions = [];
    const cancellationToken = {token: 'cancel-token'};
    const coordinator = new DistributedWriteCoordinator({
      partitionResolver: {},
      queryExecutor: {
        async executeInsert() {
          return {success: true, affectedRows: 0, rows: []};
        },
        async executeUpdate() {
          return {success: true, affectedRows: 0, rows: []};
        },
        async executeDelete() {
          return {success: true, affectedRows: 0, rows: []};
        },
      },
      getTablePartitions() {
        return [];
      },
      getTableInfo() {
        return {primaryKey: 'id'};
      },
    });

    coordinator.executePartitionStatement =
      async (_type, _ast, partitionId, _params, executionOptions = {}) => {
        capturedExecutionOptions.push({
          partitionId,
          executionOptions: {...executionOptions},
        });
        return {
          success: true,
          affectedRows: 1,
          rows: [],
          attempts: 1,
        };
      };

    const plan = {
      statementType: 'UPDATE',
      partitionStatements: new Map([
        ['p1', {
          ast: {type: 'UPDATE'},
          role: 'primary',
          executionOptions: {
            splitMirrorOrigin: 'target',
          },
        }],
        ['p2', {
          ast: {type: 'UPDATE'},
          role: 'primary',
          executionOptions: {},
        }],
      ]),
      idempotencyKey: 'idempotency-key',
      operationId: 'operation-id',
    };

    const result = await coordinator.executePlan(
      plan,
      [],
      {
        timeoutMs: 1234,
        cancellationToken,
      },
    );

    t.equal(result.success, true);
    t.equal(capturedExecutionOptions.length, 2);
    t.match(capturedExecutionOptions[0], {
      partitionId: 'p1',
      executionOptions: {
        timeoutMs: 1234,
        cancellationToken,
        splitMirrorOrigin: 'target',
      },
    });
    t.match(capturedExecutionOptions[1], {
      partitionId: 'p2',
      executionOptions: {
        timeoutMs: 1234,
        cancellationToken,
      },
    });
  },
);


// ---------------------------------------------------------------------------
// Task 1.3: Unit tests for parallel partition execution
// ---------------------------------------------------------------------------

/**
 * Helper: build a minimal write plan targeting the given partition IDs.
 */
function buildPlan(partitionIds, statementType = 'INSERT') {
  const partitionStatements = new Map();
  for (const id of partitionIds) {
    partitionStatements.set(id, {type: statementType, table: 't'});
  }
  return {
    statementType,
    partitionStatements,
    idempotencyKey: 'idem-1',
    operationId: 'op-1',
  };
}

/**
 * Helper: create a coordinator with overridden executePartitionStatement.
 */
function createTestCoordinator(resultsByPartition) {
  const coordinator = new DistributedWriteCoordinator({
    partitionResolver: {},
    queryExecutor: {
      async executeInsert() {
        return {success: true, affectedRows: 0, rows: []};
      },
      async executeUpdate() {
        return {success: true, affectedRows: 0, rows: []};
      },
      async executeDelete() {
        return {success: true, affectedRows: 0, rows: []};
      },
    },
    getTablePartitions() {
      return [];
    },
    getTableInfo() {
      return {primaryKey: 'id'};
    },
  });

  coordinator.executePartitionStatement =
    async (_type, _ast, partitionId, _params) => {
      const entry = resultsByPartition.get(partitionId);
      if (!entry) {
        return {success: true, affectedRows: 0, rows: [], attempts: 1};
      }
      if (entry.shouldThrow) {
        throw new Error(entry.error || 'unexpected');
      }
      return entry;
    };

  return coordinator;
}

test('executePlan - single-partition fast path executes directly', async (t) => {
  const resultsByPartition = new Map();
  resultsByPartition.set('p1', {
    success: true,
    affectedRows: 3,
    rows: [{id: 'a'}, {id: 'b'}, {id: 'c'}],
    attempts: 1,
  });

  const coordinator = createTestCoordinator(resultsByPartition);
  const plan = buildPlan(['p1']);
  const result = await coordinator.executePlan(plan, []);

  t.equal(result.success, true);
  t.equal(result.affectedRows, 3);
  t.equal(result.rows.length, 3);
  t.same(result.partitions, ['p1']);
  t.equal(result.participantResults.length, 1);
  t.equal(result.participantResults[0].partitionId, 'p1');
});

test('executePlan - all partitions succeed aggregates totals', async (t) => {
  const resultsByPartition = new Map();
  resultsByPartition.set('p1', {
    success: true,
    affectedRows: 2,
    rows: [{id: 'r1'}],
    attempts: 1,
  });
  resultsByPartition.set('p2', {
    success: true,
    affectedRows: 5,
    rows: [{id: 'r2'}, {id: 'r3'}],
    attempts: 1,
  });
  resultsByPartition.set('p3', {
    success: true,
    affectedRows: 1,
    rows: [],
    attempts: 1,
  });

  const coordinator = createTestCoordinator(resultsByPartition);
  const plan = buildPlan(['p3', 'p1', 'p2']);
  const result = await coordinator.executePlan(plan, []);

  t.equal(result.success, true);
  t.equal(result.affectedRows, 8);
  t.equal(result.rows.length, 3);
  t.same(result.partitions, ['p1', 'p2', 'p3']);
});

test('executePlan - all partitions fail reports all failures', async (t) => {
  const resultsByPartition = new Map();
  resultsByPartition.set('p1', {
    success: false,
    error: 'disk full',
    attempts: 1,
  });
  resultsByPartition.set('p2', {
    success: false,
    error: 'timeout',
    attempts: 1,
  });

  const coordinator = createTestCoordinator(resultsByPartition);
  const plan = buildPlan(['p1', 'p2']);
  const result = await coordinator.executePlan(plan, []);

  t.equal(result.success, false);
  t.equal(result.affectedRows, 0);
  t.equal(result.rows.length, 0);
  t.same(result.failedPartitions.sort(), ['p1', 'p2']);
  t.equal(result.partitionErrors.length, 2);

  const errorMap = new Map(
    result.partitionErrors.map((e) => [e.partitionId, e.error]),
  );
  t.equal(errorMap.get('p1'), 'disk full');
  t.equal(errorMap.get('p2'), 'timeout');
});

test('executePlan - mixed success and failure collects all results',
  async (t) => {
    const resultsByPartition = new Map();
    resultsByPartition.set('p1', {
      success: true,
      affectedRows: 4,
      rows: [{id: 'x'}],
      attempts: 1,
    });
    resultsByPartition.set('p2', {
      success: false,
      error: 'leader unavailable',
      attempts: 1,
    });
    resultsByPartition.set('p3', {
      success: true,
      affectedRows: 2,
      rows: [],
      attempts: 1,
    });

    const coordinator = createTestCoordinator(resultsByPartition);
    const plan = buildPlan(['p1', 'p2', 'p3']);
    const result = await coordinator.executePlan(plan, []);

    t.equal(result.success, false);
    t.equal(result.affectedRows, 6);
    t.equal(result.rows.length, 1);
    t.same(result.failedPartitions, ['p2']);
    t.equal(result.partitionErrors.length, 1);
    t.equal(result.partitionErrors[0].error, 'leader unavailable');
  },
);

test('executePlan - rejected promises captured as failures', async (t) => {
  const resultsByPartition = new Map();
  resultsByPartition.set('p1', {
    success: true,
    affectedRows: 1,
    rows: [],
    attempts: 1,
  });
  resultsByPartition.set('p2', {
    shouldThrow: true,
    error: 'connection reset',
  });

  const coordinator = createTestCoordinator(resultsByPartition);
  const plan = buildPlan(['p1', 'p2']);
  const result = await coordinator.executePlan(plan, []);

  t.equal(result.success, false);
  t.equal(result.affectedRows, 1);

  // A rejected participant is attributed to its own partition (settled
  // outcomes keep the plan's partition order), so the failure names which
  // participant failed instead of an anonymous null-partition entry.
  const rejectedEntry = result.participantResults.find(
    (r) => r.partitionId === 'p2',
  );
  t.ok(rejectedEntry, 'rejected promise produces an entry for its partition');
  t.equal(rejectedEntry?.success, false);
  t.equal(rejectedEntry?.error, 'connection reset');
  t.equal(rejectedEntry?.errorCode, null);
  t.equal(
    result.participantResults.some((r) => r.partitionId === null),
    false,
    'no participant result is left without its partition',
  );
  t.same(result.failedPartitions, ['p2']);
  t.equal(result.firstFailedParticipant.partitionId, 'p2');
  t.equal(result.firstFailedParticipant.error, 'connection reset');
});

test('extractCoordinatorKeyValue fast path matches fresh in-memory SQLite across all affinities and edge cases', async (t) => {
  const {default: Database} = await import('better-sqlite3');
  const {EXPR_TYPE} = await import('../../src/query/parser-constants.js');
  const {evaluateKeyExpressionsInSqlite, extractCoordinatorKeyValue} = await import(
    '../../src/query/distributed/distributed-write-constraint-helpers.js'
  );
  const {decodeTypedParams, encodeTypedParams} = await import(
    '../../src/query/sql-value-codec.js'
  );
  const {renderTableColumnsSql} = await import('../../src/query/sql-table-definition.js');
  const minSafe = BigInt(Number.MIN_SAFE_INTEGER);
  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
  const normalizeOracleCell = (row) => {
    const out = row[0] === undefined ? null : row[0];
    return typeof out === 'bigint' && out >= minSafe && out <= maxSafe ? Number(out) : out;
  };
  const oracleEval = (val, columnSchema) => {
    const [typed] = decodeTypedParams(encodeTypedParams([val]));
    const db = new Database(':memory:');
    try {
      db.defaultSafeIntegers(true);
      if (columnSchema?.type || columnSchema?.collation) {
        db.exec(renderTableColumnsSql('__oracle', {columns: [{...columnSchema, name: 'c0'}]}));
        db.prepare('INSERT INTO "__oracle" ("c0") SELECT ?').run(typed);
        return normalizeOracleCell(
          db.prepare('SELECT "c0" FROM "__oracle"').raw(true).safeIntegers(true).get(),
        );
      }
      return normalizeOracleCell(db.prepare('SELECT ?').raw(true).safeIntegers(true).get(typed));
    } finally {
      db.close();
    }
  };
  const schemas = [
    null,
    {name: 'k', type: 'TEXT'},
    {name: 'k', type: 'TEXT', collation: 'NOCASE'},
    {name: 'k', type: 'INTEGER'},
    {name: 'k', type: 'BIGINT'},
    {name: 'k', type: 'REAL'},
    {name: 'k', type: 'NUMERIC'},
    {name: 'k', type: 'BLOB'},
  ];
  const values = [
    null, '', 'acct-0001', '42', '007', 'héllo🚀',
    0, -0, 1, -1, 42, 42.5, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER,
    0n, 42n, (1n << 60n), -(1n << 60n), true, false, Buffer.from('abc'),
  ];
  const paramExpr = {type: EXPR_TYPE.PARAMETER, index: 0};
  for (const schema of schemas) {
    for (const val of values) {
      const actual = extractCoordinatorKeyValue(null, paramExpr, [val], schema);
      const expected = oracleEval(val, schema);
      t.same(actual, expected,
        `affinity match for type=${schema?.type ?? 'NONE'} val=${String(val)} (${typeof val})`);
    }
  }
  // Invalid UTF-16 unpaired surrogate, NaN, and invalid collation must still fail closed.
  t.throws(() => extractCoordinatorKeyValue(null, paramExpr, ['\uD800'], {name: 'k', type: 'TEXT'}),
    'unpaired UTF-16 surrogate refused');
  t.throws(() => extractCoordinatorKeyValue(null, paramExpr, [Number.NaN], {name: 'k', type: 'REAL'}),
    'NaN parameter refused');
  t.throws(() => extractCoordinatorKeyValue(null, paramExpr, ['ok'],
    {name: 'k', type: 'TEXT', collation: 'NO_SUCH_COLLATION'}),
  'unknown collation refused');
  t.throws(() => extractCoordinatorKeyValue(null, paramExpr, ['ok'],
    {name: 'k', type: 'TEXT COLLATE NO_SUCH_COLLATION'}),
  'clause-bearing declared type bypasses fast path and fails closed');
  t.throws(() => extractCoordinatorKeyValue(null, paramExpr, [42],
    {name: 'k', type: 'INT)'}),
  'malformed declared type bypasses fast path and fails closed');
  t.throws(() => extractCoordinatorKeyValue(null,
    {type: EXPR_TYPE.PARAMETER, index: 0, extra: {type: 'column_ref', column: 'x'}},
    ['ok'], {name: 'k', type: 'TEXT'}),
  'hostile nested AST child inside parameter node is refused');
  t.throws(() => evaluateKeyExpressionsInSqlite([], [], null),
    'empty expression batch fails closed');
  t.equal(extractCoordinatorKeyValue(null, paramExpr, ['ok'], {name: 'k', type: '   '}), 'ok',
    'whitespace-only declared type matches canonical SQLite BLOB/NONE affinity');
});
