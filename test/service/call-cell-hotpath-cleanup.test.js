/**
 * Focused verification, negative-control, and measurable-witness tests for
 * Call Cell hot-path CPU & coordination cleanup:
 *
 *  1. CallBindingRouteResolver + BindingRouteProjectionCache:
 *     - Eliminates repeated O(N) service_bindings / services scans and
 *       binding_projection JSON parses across resolve() and assertSelectedRoute().
 *     - Negative control: Updating, deactivating, moving, or removing a binding,
 *       definition, or replica in SystemTableCache is immediately observed on the
 *       very next resolve/assert (zero stale binding leak), and stub caches
 *       without getTableMutationVersion bypass memoization completely.
 *  2. SQL selector AST & placeholder LRU cache (call-selector-parameter-contract):
 *     - Eliminates redundant SQL parsing across repeated planShards /
 *       parseSelectorStatementAst calls.
 *     - Negative controls: Strictly bounded LRU (<= 512 entries), parse/validation
 *       errors never poison cache, deeply frozen AST prevents cross-caller
 *       mutation, and distinct sqlParser instances stay isolated.
 *  3. Fused single-shard & ephemeral partial path:
 *     - Byte-for-byte semantic equivalence with canonical codec and reference
 *       digest/reduce outputs across golden vectors, single-shard fused, and
 *       multi-shard reduction, preserving exact overflow/limit refusals.
 *     - Measurable witness: Zero redundant JSON.parse(partialJson) calls inside
 *       prepareFusedReduceInputs and inside ephemeral resolveCompletePartialSet.
 *  4. Negative control: Externally keyed durable direct Call Cell invocations
 *     continue to persist through Raft SQL (never ephemeral, never fused) and
 *     replay identically without re-executing component code.
 */

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {SYSTEM_TABLE_NAME} from '../../src/bootstrap/system-table-schemas-constants.js';
import {createReadOnlyCache} from '../../src/cache/read-only-system-table-cache.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {CDC_OPERATION} from '../../src/constants/index.js';
import {
  bindDeploymentArtifact,
  buildBindingRow,
  normalizeDeploymentBinding,
  projectBinding,
} from '../../src/control-plane/owners/deployment-binding-contract.js';
import {
  buildActivatedRequestBindingServiceDefinition,
  buildRequestBindingServiceDefinition,
} from '../../src/control-plane/owners/request-binding-service-definition-contract.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {
  authorizeEphemeralNestedRequest,
} from '../../src/runtime/call-cell-ephemeral-reduce-store.js';
import {
  CALL_CELL_REDUCE_INCOMPLETE_REASON,
  createCallCellReduceCoordinator,
} from '../../src/runtime/call-cell-reduce-coordinator.js';
import {
  admitAndOrderContributions,
  admitPreValidatedSlotRows,
  encodeResolvedPartialsForReduce,
  isAuthenticAdmittedMetadata,
  isAuthenticPreValidatedSlot,
  serializeCanonicalPartialEntries,
} from '../../src/runtime/call-cell-reduce-partial-admission.js';
import {CallBindingRouteResolver} from '../../src/service/call-binding-route-resolver.js';
import {
  CANONICAL_PARTIAL_GOLDEN_VECTORS,
  PARTIAL_CODEC_ERROR_CODE,
  encodeCanonicalGroupKey,
  encodeCanonicalPartialValue,
} from '../../src/service/call-canonical-partial-codec.js';
import {createCallCellBatchExecutor} from '../../src/service/call-cell-batch-executor.js';
import {
  CALL_CELL_FUSED_REDUCE_STATUS,
  computeResolvedPartialsDigest,
  consumeVerifiedFusedReduceResult,
  prepareFusedReduceInputs,
} from '../../src/service/call-cell-fused-reduce-contract.js';
import {CallCellInvoker} from '../../src/service/call-cell-invoker.js';
import {
  CALL_CELL_ROUTE_ERROR_CODE,
  normalizeEmittedPartialEntries,
  normalizeEmittedPartialEntriesWithCanonicalWire,
} from '../../src/service/call-cell-routing-contract.js';
import {
  SelectorSyntaxMemo,
  assertDispatchedSelectorParameters,
  computeParameterSchemaDigest,
  inspectSelectorPlaceholders,
  normalizeCallSelectorInvocationParameters,
  normalizeCallSelectorParameterSchema,
  parseSelectorStatementAst,
} from '../../src/service/call-selector-parameter-contract.js';
import {WASM_SERVICE_DEFINITION_STATUS} from '../../src/wasm-service/wasm-service-constants.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {
  buildBindingDeployment,
  createRuntimeReplicaRow,
} from './call-binding-fixture-helper.js';

const TENANT_ID = 'tenant-call-hotpath';
const SECURITY_CONTEXT = Object.freeze({
  principal: 'caller-principal',
  roles: Object.freeze(['application']),
  tenantId: TENANT_ID,
});
const CALL_NAME = 'summarize-orders';
const CALL_STATEMENT = 'SELECT id, amount FROM orders';
const CALL_STATEMENT_V2 = 'SELECT id, amount, region FROM orders';
const CALL_STATEMENT_DOLLAR = 'SELECT id, amount FROM orders WHERE account_id = $1';

function seedCallClusterCache({
  cache = new SystemTableCache(),
  digit = 'a',
  generation = 1,
  name = CALL_NAME,
  nodeIds = ['n1', 'n2'],
  statement = CALL_STATEMENT,
} = {}) {
  const base = buildBindingDeployment({
    artifactDigest: `sha256:${digit.repeat(64)}`,
    kind: 'call',
    name,
    packageId: `service-package-${digit.repeat(64)}`,
    securityContext: SECURITY_CONTEXT,
    statement,
  });
  let bindingRow = base.bindingRow;
  let definition = base.definition;
  if (generation > 1) {
    const declaration = bindDeploymentArtifact(
      normalizeDeploymentBinding({
        budgets: {
          context_bytes: 4_096,
          cpu_time_ms: 100,
          input_bytes: 16_384,
          memory_bytes: 64 * 1024 * 1024,
          output_bytes: 4_096,
          wall_time_ms: 1_000,
        },
        name,
        schema_version: 2,
        source: {kind: 'call', name, statement},
        target: {
          export_name: 'run',
          manifest_digest: base.artifact.manifestDigest,
          package_id: base.artifact.packageId,
        },
      }),
      base.artifact,
    );
    bindingRow = buildBindingRow(
      declaration,
      SECURITY_CONTEXT,
      Date.now() + generation,
      generation,
    );
    const projected = projectBinding(bindingRow);
    const compiled = buildRequestBindingServiceDefinition(bindingRow, base.artifact);
    definition = buildActivatedRequestBindingServiceDefinition(compiled, projected);
  }
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
    CDC_OPERATION.UPSERT,
    bindingRow,
  );
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
    CDC_OPERATION.UPSERT,
    definition,
  );
  const serviceId = definition.service_id;
  const replicaIdByNode = new Map();
  nodeIds.forEach((nodeId, idx) => {
    const replicaId = `${serviceId}-r${idx + 1}`;
    replicaIdByNode.set(nodeId, replicaId);
    cache.applySystemTableChange(
      SYSTEM_TABLE_NAME.SERVICES,
      CDC_OPERATION.UPSERT,
      createRuntimeReplicaRow(serviceId, replicaId, nodeId),
    );
  });
  return {bindingRow, cache, definition, replicaIdByNode, serviceId};
}

function sqlStringVal(token) {
  return token.slice(1, -1).replace(/''/gu, '\'');
}

function unescapeSql(text) {
  return text.replace(/''/gu, '\'');
}

function createUniqueError(tableName) {
  const err = new Error(`UNIQUE constraint failed: ${tableName}`);
  err.code = 'SQLITE_CONSTRAINT_PRIMARYKEY';
  return err;
}

function createInMemorySqlReduceStore() {
  const slots = new Map();
  const results = new Map();
  const stats = {reads: 0, writes: 0};

  function handleInsertSlots(trimmed) {
    stats.writes += 1;
    const valuesPart = trimmed.slice(trimmed.indexOf('VALUES ') + 7);
    const tupleRe = /\('([^']*)',\s*(\d+),\s*'([^']*)',\s*(\d+),\s*'([^']*)',\s*(\d+)\)/gu;
    for (const match of valuesPart.matchAll(tupleRe)) {
      const key = `${match[1]}:${Number(match[2])}`;
      if (slots.has(key)) throw createUniqueError('call_cell_reduce_slots');
      slots.set(key, {
        computed_at: Number(match[6]),
        invocation_id: match[1],
        lease_expires_at: Number(match[4]),
        partial_json: match[5],
        replica_id: match[3],
        slot_id: Number(match[2]),
      });
    }
    return {affectedRows: 1, success: true};
  }

  function handleInsertResult(trimmed) {
    stats.writes += 1;
    const m = trimmed.match(/VALUES\s*\('((?:[^']|'')*)',\s*'((?:[^']|'')*)',\s*(\d+),\s*'((?:[^']|'')*)'\)/u);
    assert.ok(m, `unexpected result INSERT: ${trimmed}`);
    const id = unescapeSql(m[1]);
    if (results.has(id)) throw createUniqueError('call_cell_reduce_results');
    results.set(id, {
      computed_at: Number(m[3]),
      result_id: id,
      result_json: unescapeSql(m[2]),
      source_snapshot_json: unescapeSql(m[4]),
    });
    return {affectedRows: 1, success: true};
  }

  function handleLeaseUpdate(trimmed) {
    stats.writes += 1;
    const repM = trimmed.match(/SET replica_id = '((?:[^']|'')*)'/u);
    const expM = trimmed.match(/lease_expires_at = (\d+)/u);
    const invM = trimmed.match(/WHERE invocation_id = '((?:[^']|'')*)' AND slot_id = (\d+)/u);
    const atM = trimmed.match(/lease_expires_at <= (\d+)\)/u);
    const replicaId = unescapeSql(repM[1]);
    const row = slots.get(`${unescapeSql(invM[1])}:${Number(invM[2])}`);
    if (!row || (row.replica_id !== replicaId && row.lease_expires_at > Number(atM[1]))) {
      return {affectedRows: 0, success: true};
    }
    if (row.replica_id !== replicaId) {
      row.partial_json = '[]';
      row.computed_at = 0;
    }
    row.replica_id = replicaId;
    row.lease_expires_at = Number(expM[1]);
    return {affectedRows: 1, success: true};
  }

  function handlePartialUpdate(trimmed) {
    stats.writes += 1;
    const pjM = trimmed.match(/SET partial_json = ('(?:[^']|'')*'), computed_at = (\d+)/u);
    const invM = trimmed.match(
      /WHERE invocation_id = '((?:[^']|'')*)' AND slot_id = (\d+) AND replica_id = '((?:[^']|'')*)'/u,
    );
    const partialJson = sqlStringVal(pjM[1]);
    const row = slots.get(`${unescapeSql(invM[1])}:${Number(invM[2])}`);
    if (!row || row.replica_id !== unescapeSql(invM[3])) return {affectedRows: 0, success: true};
    if (row.computed_at === 0 || row.partial_json === '[]' || row.partial_json === partialJson) {
      row.partial_json = partialJson;
      row.computed_at = Number(pjM[2]);
      return {affectedRows: 1, success: true};
    }
    return {affectedRows: 0, success: true};
  }

  function handleResultUpdate(trimmed) {
    stats.writes += 1;
    if (trimmed.startsWith('UPDATE call_cell_reduce_results SET result_json')) {
      const m = trimmed.match(
        /SET result_json = ('(?:[^']|'')*'), computed_at = (\d+), source_snapshot_json = ('(?:[^']|'')*') WHERE result_id = '((?:[^']|'')*)'/u,
      );
      const row = results.get(unescapeSql(m[4]));
      if (!row) return {affectedRows: 0, success: true};
      row.result_json = sqlStringVal(m[1]);
      row.computed_at = Number(m[2]);
      row.source_snapshot_json = sqlStringVal(m[3]);
      return {affectedRows: 1, success: true};
    }
    const m = trimmed.match(
      /SET computed_at = (\d+), source_snapshot_json = ('(?:[^']|'')*') WHERE result_id = '((?:[^']|'')*)'/u,
    );
    const row = results.get(unescapeSql(m[3]));
    if (!row) return {affectedRows: 0, success: true};
    row.computed_at = Number(m[1]);
    row.source_snapshot_json = sqlStringVal(m[2]);
    return {affectedRows: 1, success: true};
  }

  const handlers = [
    ['INSERT INTO call_cell_reduce_slots', handleInsertSlots],
    ['INSERT INTO call_cell_reduce_results', handleInsertResult],
    ['SELECT slot_id,', (trimmed) => {
      stats.reads += 1;
      const id = unescapeSql(trimmed.match(/WHERE invocation_id = '((?:[^']|'')*)'/u)[1]);
      return {rows: [...slots.values()].filter((r) => r.invocation_id === id), success: true};
    }],
    ['SELECT result_id,', (trimmed) => {
      stats.reads += 1;
      const id = unescapeSql(trimmed.match(/WHERE result_id = '((?:[^']|'')*)'/u)[1]);
      const row = results.get(id);
      return {rows: row ? [row] : [], success: true};
    }],
    ['UPDATE call_cell_reduce_slots SET replica_id', handleLeaseUpdate],
    ['UPDATE call_cell_reduce_slots SET partial_json', handlePartialUpdate],
    ['UPDATE call_cell_reduce_results SET ', handleResultUpdate],
    ['DELETE FROM ', () => {
      stats.writes += 1;
      return {affectedRows: 0, success: true};
    }],
  ];

  function executeInternal(sql) {
    const trimmed = sql.trim();
    const entry = handlers.find(([prefix]) => trimmed.startsWith(prefix));
    if (!entry) throw new Error(`Unhandled SQL in test store: ${trimmed}`);
    return entry[1](trimmed);
  }

  return {executeInternal, results, slots, stats};
}

test('H1: CallBindingRouteResolver eliminates repeated service_bindings/services scans and immediately observes mutations', () => {
  const {cache, bindingRow, definition, replicaIdByNode, serviceId} = seedCallClusterCache();
  // Add sibling call bindings to simulate multi-binding tenant table.
  seedCallClusterCache({cache, digit: 'b', name: 'other-call-1'});
  seedCallClusterCache({cache, digit: 'c', name: 'other-call-2'});

  const scanCounts = {
    definitionsGet: 0,
    serviceBindingsGetAll: 0,
    servicesGetAll: 0,
  };
  const origGetAll = cache.getAll.bind(cache);
  const origGet = cache.get.bind(cache);
  cache.getAll = (tableName) => {
    if (tableName === SYSTEM_TABLE_NAME.SERVICE_BINDINGS) scanCounts.serviceBindingsGetAll += 1;
    if (tableName === SYSTEM_TABLE_NAME.SERVICES) scanCounts.servicesGetAll += 1;
    return origGetAll(tableName);
  };
  cache.get = (tableName, key) => {
    if (tableName === SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS) scanCounts.definitionsGet += 1;
    return origGet(tableName, key);
  };

  const readOnlyCache = createReadOnlyCache(cache);
  const resolver = new CallBindingRouteResolver({systemTableCache: readOnlyCache});

  // Simulate 10 invocations, each resolving + 3x receiver assertSelectedRoute = 40 lookups.
  const firstRoute = resolver.resolve({
    hostNodeId: 'n1',
    invocationId: 'inv-hot-0',
    name: CALL_NAME,
    securityContext: SECURITY_CONTEXT,
  });
  for (let i = 0; i < 10; i += 1) {
    const resolved = resolver.resolve({
      hostNodeId: 'n1',
      invocationId: `inv-hot-${i}`,
      name: CALL_NAME,
      securityContext: SECURITY_CONTEXT,
    });
    assert.equal(resolved.bindingVersionId, bindingRow.binding_version_id);
    assert.equal(resolved.statement, CALL_STATEMENT);
    assert.equal(resolved.nodeId, 'n1');
    assert.equal(resolved.replicaId, replicaIdByNode.get('n1'));
    for (let check = 0; check < 3; check += 1) {
      const asserted = resolver.assertSelectedRoute({
        hostNodeId: 'n1',
        invocationId: `inv-hot-${i}`,
        name: CALL_NAME,
        securityContext: SECURITY_CONTEXT,
      }, resolved);
      assert.equal(asserted.replicaId, resolved.replicaId);
    }
  }

  assert.equal(
    scanCounts.serviceBindingsGetAll,
    1,
    'SERVICE_BINDINGS must be scanned exactly once across 41 steady-state route resolutions',
  );
  assert.equal(
    scanCounts.servicesGetAll,
    1,
    'SERVICES must be scanned exactly once across 41 steady-state route resolutions',
  );
  assert.equal(
    scanCounts.definitionsGet,
    1,
    'SERVICE_DEFINITIONS must be evaluated once per version across steady-state resolutions',
  );

  // Unknown call names must stay bounded and never insert keys into byBucketName.
  for (let i = 0; i < 150; i += 1) {
    assert.throws(
      () => resolver.resolve({
        invocationId: `unknown-${i}`,
        name: `nonexistent-call-${i}`,
        securityContext: SECURITY_CONTEXT,
      }),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.ROUTE_NOT_FOUND,
    );
  }
  const bucketState = resolver._projectionCache._bindingsByCache.get(readOnlyCache);
  const callNameMap = bucketState.byBucketName.get(`call\0${TENANT_ID}`);
  assert.equal(callNameMap.size, 3, 'unknown call names must never grow byBucketName');

  // Negative control 1: Updating the binding (new generation + new statement) is
  // immediately visible on the next resolve, and old route fails assertSelectedRoute.
  const v2 = seedCallClusterCache({
    cache,
    digit: 'd',
    generation: 2,
    name: CALL_NAME,
    nodeIds: ['n1'],
    statement: CALL_STATEMENT_V2,
  });
  const updatedRoute = resolver.resolve({
    hostNodeId: 'n1',
    invocationId: 'inv-after-update',
    name: CALL_NAME,
    securityContext: SECURITY_CONTEXT,
  });
  assert.equal(updatedRoute.bindingVersionId, v2.bindingRow.binding_version_id);
  assert.equal(updatedRoute.statement, CALL_STATEMENT_V2);
  assert.equal(updatedRoute.generation, 2);

  // Negative control 2: Deactivating v2 definition immediately falls back to active v1,
  // and deactivating v1 immediately fails closed with ROUTE_UNAVAILABLE.
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
    CDC_OPERATION.UPSERT,
    {...v2.definition, status: WASM_SERVICE_DEFINITION_STATUS.INACTIVE},
  );
  const backToV1 = resolver.resolve({
    hostNodeId: 'n1',
    invocationId: 'inv-after-v2-deactivate',
    name: CALL_NAME,
    securityContext: SECURITY_CONTEXT,
  });
  assert.equal(backToV1.bindingVersionId, bindingRow.binding_version_id);
  assert.throws(
    () => resolver.assertSelectedRoute({
      hostNodeId: 'n1',
      invocationId: 'inv-stale-v2',
      name: CALL_NAME,
      securityContext: SECURITY_CONTEXT,
    }, updatedRoute),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
  );

  // Negative control 3: Marking v1's n1 replica REMOVING immediately rejects n1.
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICES,
    CDC_OPERATION.UPSERT,
    createRuntimeReplicaRow(serviceId, replicaIdByNode.get('n1'), 'n1', ReplicaStatus.REMOVING),
  );
  assert.throws(
    () => resolver.resolve({
      hostNodeId: 'n1',
      invocationId: 'inv-removing-n1',
      name: CALL_NAME,
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE,
  );
  assert.throws(
    () => resolver.assertSelectedRoute({
      hostNodeId: 'n1',
      invocationId: 'inv-stale-v1',
      name: CALL_NAME,
      securityContext: SECURITY_CONTEXT,
    }, firstRoute),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE,
  );

  // Negative control 4: Deleting both binding versions immediately yields ROUTE_NOT_FOUND.
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
    CDC_OPERATION.DELETE,
    bindingRow,
  );
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
    CDC_OPERATION.DELETE,
    v2.bindingRow,
  );
  assert.throws(
    () => resolver.resolve({
      invocationId: 'inv-after-delete',
      name: CALL_NAME,
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.ROUTE_NOT_FOUND,
  );

  // Negative control 5: Stub cache without getTableMutationVersion bypasses memoization.
  const stubTables = new Map([
    [SYSTEM_TABLE_NAME.SERVICE_BINDINGS, [bindingRow]],
    [SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS, new Map([[definition.service_id, definition]])],
    [SYSTEM_TABLE_NAME.SERVICES, [createRuntimeReplicaRow(serviceId, `${serviceId}-r1`, 'n1')]],
  ]);
  const stubCache = {
    get: (tbl, key) => stubTables.get(tbl)?.get?.(key) ?? null,
    getAll: (tbl) => stubTables.get(tbl) ?? [],
  };
  const stubResolver = new CallBindingRouteResolver({systemTableCache: stubCache});
  assert.equal(
    stubResolver.resolve({invocationId: 'stub-1', name: CALL_NAME, securityContext: SECURITY_CONTEXT}).nodeId,
    'n1',
  );
  stubTables.set(SYSTEM_TABLE_NAME.SERVICES, [
    createRuntimeReplicaRow(serviceId, `${serviceId}-r2`, 'n2'),
  ]);
  assert.equal(
    stubResolver.resolve({invocationId: 'stub-2', name: CALL_NAME, securityContext: SECURITY_CONTEXT}).nodeId,
    'n2',
    'stub cache without getTableMutationVersion must never serve stale projections',
  );
});

test('H2: SQL selector AST cache eliminates redundant parses, stays bounded, never caches errors, and deep-freezes ASTs', () => {
  // Witness 1: sqlParser.parse runs once across 25 repeated calls and planShards runs.
  let parseCount = 0;
  const countingParser = {
    parse(sql) {
      parseCount += 1;
      return new SQLParser(sql).parse();
    },
  };
  const sqlQuestion = 'SELECT id, amount FROM orders WHERE account_id = ?';
  const executor = createCallCellBatchExecutor({
    partitionResolver: {
      resolvePartitions: (_table, _where, partitions, {params}) =>
        [partitions[Number(params[0]) % partitions.length].id],
    },
    partitionsProvider: () => [{id: 'orders_p0'}, {id: 'orders_p1'}],
    queryExecutor: {buildSelectSQL: () => sqlQuestion, executeOnPartitions: async () => []},
    sqlParser: countingParser,
  });
  const schema = normalizeCallSelectorParameterSchema([{name: 'accountId', type: 'integer'}]);

  for (let i = 0; i < 25; i += 1) {
    const plan = executor.planShards({
      argumentsJson: JSON.stringify({accountId: i}),
      parameterSchema: schema,
      statement: sqlQuestion,
    });
    assert.equal(plan.tableName, 'orders');
    assert.deepEqual(plan.boundParameters, [i]);
    assert.equal(plan.shards[0].partitionId, `orders_p${i % 2}`);
  }
  assert.equal(
    parseCount,
    1,
    'identical selector SQL must be parsed exactly once across 25 invocations',
  );

  // Witness 2: Owner-held SelectorSyntaxMemo reuses normalized frozen schema identity
  // and digest while keeping schema arrays pure dense arrays (no extra symbol keys).
  const syntaxMemo = new SelectorSyntaxMemo();
  const memoizedSchema = normalizeCallSelectorParameterSchema(schema, syntaxMemo);
  assert.equal(normalizeCallSelectorParameterSchema(memoizedSchema, syntaxMemo), memoizedSchema);
  const digest1 = computeParameterSchemaDigest(memoizedSchema, syntaxMemo);
  const digest2 = computeParameterSchemaDigest(memoizedSchema, syntaxMemo);
  assert.equal(digest1, digest2);
  assert.equal(encodeCanonicalPartialValue(memoizedSchema).length > 0, true);
  const norm = normalizeCallSelectorInvocationParameters({
    argumentsJson: JSON.stringify({accountId: 42}),
    parameterSchema: memoizedSchema,
    statement: CALL_STATEMENT_DOLLAR,
    syntaxMemo,
  });
  assert.deepEqual(norm.boundParameters, [42]);
  assert.equal(norm.parameterSchemaDigest, digest1);

  // Negative control 1: Returned AST and placeholderInfo are deeply frozen.
  const firstParsed = parseSelectorStatementAst(countingParser, sqlQuestion);
  const secondParsed = parseSelectorStatementAst(countingParser, sqlQuestion);
  assert.equal(firstParsed, secondParsed);
  assert.equal(Object.isFrozen(firstParsed), true);
  assert.equal(Object.isFrozen(firstParsed.ast), true);
  assert.equal(Object.isFrozen(firstParsed.ast.from), true);
  assert.equal(Object.isFrozen(firstParsed.ast.where), true);
  assert.throws(() => {
    firstParsed.ast.from.name = 'tampered_table';
  }, TypeError);
  assert.equal(parseSelectorStatementAst(countingParser, sqlQuestion).ast.from.name, 'orders');

  // Negative control 2: Parse errors and non-SELECT statements never poison the cache.
  let flakyCalls = 0;
  const flakySql = 'SELECT id FROM flaky_orders WHERE id = ?';
  const flakyParser = {
    parse(sql) {
      flakyCalls += 1;
      if (flakyCalls === 1) throw new Error('transient parser failure');
      return new SQLParser(sql).parse();
    },
  };
  assert.throws(
    () => parseSelectorStatementAst(flakyParser, flakySql),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.STATEMENT_INVALID,
  );
  const recovered = parseSelectorStatementAst(flakyParser, flakySql);
  assert.equal(recovered.ast.from.name, 'flaky_orders');
  assert.equal(flakyCalls, 2);
  parseSelectorStatementAst(flakyParser, flakySql);
  assert.equal(flakyCalls, 2, 'cached only after succeeding');

  assert.throws(
    () => parseSelectorStatementAst(flakyParser, 'DELETE FROM flaky_orders WHERE id = ?'),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.STATEMENT_INVALID,
  );
  assert.throws(
    () => inspectSelectorPlaceholders('SELECT * FROM t WHERE a = $1 AND b = ?'),
    (err) => err.code === 'invalid_parameters',
  );

  // Negative control 3: Parser isolation across distinct sqlParser instances.
  let otherParseCount = 0;
  const otherParser = {
    parse(sql) {
      otherParseCount += 1;
      return new SQLParser(sql).parse();
    },
  };
  parseSelectorStatementAst(otherParser, sqlQuestion);
  assert.equal(otherParseCount, 1);

  // Negative control 4: Strictly bounded LRU (512 cap evicts oldest distinct statements).
  let boundedParses = 0;
  const boundedParser = {
    parse(sql) {
      boundedParses += 1;
      return new SQLParser(sql).parse();
    },
  };
  const firstDistinctSql = 'SELECT id FROM tbl_0 WHERE id = ?';
  parseSelectorStatementAst(boundedParser, firstDistinctSql);
  assert.equal(boundedParses, 1);
  for (let i = 1; i <= 600; i += 1) {
    parseSelectorStatementAst(boundedParser, `SELECT id FROM tbl_${i} WHERE id = ?`);
  }
  assert.equal(boundedParses, 601);
  // tbl_0 must have been evicted beyond the 512-entry LRU cap.
  parseSelectorStatementAst(boundedParser, firstDistinctSql);
  assert.equal(
    boundedParses,
    602,
    'evicted statement beyond LRU capacity must trigger fresh parse',
  );
});

test('H3: Fused single-shard and ephemeral partial path preserves exact semantics with zero redundant JSON.parse round-trips', async () => {
  // 3a. Byte-for-byte equivalence across golden vectors, numeric/unicode keys, and empty sets.
  const emittedFormatted = [
    ...CANONICAL_PARTIAL_GOLDEN_VECTORS.map((vec, idx) => ({
      key: `partial:vec-${idx}`,
      partial: vec.canonicalWire,
    })),
    {key: `partial:${encodeCanonicalGroupKey(42)}`, partial: '{"count":3,"sum":12.5}'},
    {key: `partial:${encodeCanonicalGroupKey('\u0000raw-key')}`, partial: '[1,null,true]'},
  ];

  const legacyEntries = normalizeEmittedPartialEntries(emittedFormatted, {
    invocationId: 'inv-eq',
    shardId: 'p0',
    slotId: 1,
  });
  const referencePartialJson = encodeCanonicalPartialValue(legacyEntries);
  const withWire = normalizeEmittedPartialEntriesWithCanonicalWire(emittedFormatted, {
    invocationId: 'inv-eq',
    shardId: 'p0',
    slotId: 1,
  });
  const fastSerialized = serializeCanonicalPartialEntries(
    withWire.entries,
    withWire.canonicalValueJsons,
  );
  assert.equal(fastSerialized.partialJson, referencePartialJson);
  assert.equal(fastSerialized.byteLength, Buffer.byteLength(referencePartialJson, 'utf8'));

  // Empty partials equivalence.
  const emptyFast = serializeCanonicalPartialEntries([], []);
  assert.equal(emptyFast.partialJson, '[]');
  assert.equal(emptyFast.byteLength, 2);

  // Overflow depth check: depth 15 inside aggValue exceeds MAX_DEPTH=16 once wrapped in
  // [{aggValue, groupKey}] (depth +2 = 17 > 16).
  let deep = 1;
  for (let i = 0; i < 15; i += 1) deep = [deep];
  const deepFormatted = [{key: 'partial:deep', partial: encodeCanonicalPartialValue(deep)}];
  assert.throws(
    () => prepareFusedReduceInputs({
      formattedPartials: deepFormatted,
      invocationId: 'inv-deep#slot-1',
      partitionId: 'p0',
      rawRunResult: '{"ok":true}',
      route: {replicaId: 'rep-1'},
      spec: {mode: 'fused_single_shard'},
    }),
    (err) =>
      err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
      err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_UNBOUNDED,
  );
  assert.throws(
    () => serializeCanonicalPartialEntries(
      normalizeEmittedPartialEntriesWithCanonicalWire(deepFormatted).entries,
      normalizeEmittedPartialEntriesWithCanonicalWire(deepFormatted).canonicalValueJsons,
    ),
    (err) => err.code === PARTIAL_CODEC_ERROR_CODE.DEPTH_OVERFLOW,
  );

  // 3b. Measurable witness: prepareFusedReduceInputs performs ZERO JSON.parse of partialJson
  // and produces byte-for-byte identical digest & encodedPartials.
  const expectedPartials = legacyEntries.map((e) => [e.groupKey, e.aggValue]);
  const expectedDigest = computeResolvedPartialsDigest(expectedPartials);
  const expectedEncoded = expectedPartials.map(([k, v]) => [
    encodeCanonicalGroupKey(k),
    encodeCanonicalPartialValue(v),
  ]);

  const origJsonParse = JSON.parse;
  const parsedWirePayloads = [];
  JSON.parse = function wrappedParse(text, reviver) {
    if (typeof text === 'string' && text.startsWith('[{"aggValue":')) {
      parsedWirePayloads.push(text);
    }
    return origJsonParse.call(this, text, reviver);
  };
  let prepared;
  try {
    prepared = prepareFusedReduceInputs({
      formattedPartials: emittedFormatted,
      invocationId: 'inv-fused-witness#slot-1',
      partitionId: 'p0',
      rawRunResult: '{"ok":true}',
      route: {replicaId: 'rep-1'},
      spec: {mode: 'fused_single_shard'},
    });
  } finally {
    JSON.parse = origJsonParse;
  }
  assert.equal(
    parsedWirePayloads.length,
    0,
    'prepareFusedReduceInputs must not JSON.parse the serialized partial array',
  );
  assert.equal(prepared.inputPartialsDigest, expectedDigest);
  assert.deepEqual(prepared.encodedPartials, expectedEncoded);

  // 3c. End-to-end CallCellInvoker single-shard ephemeral fused reduce witness:
  // ZERO SQL queries AND ZERO JSON.parse(row.partial_json) during resolveCompletePartialSet.
  const sqlStore = createInMemorySqlReduceStore();
  const coordinator = createCallCellReduceCoordinator({
    coordinationTable: 'call_cell_reduce_slots',
    executeInternal: sqlStore.executeInternal,
    leaseMs: 30_000,
    nowProvider: () => 10_000,
    resultTable: 'call_cell_reduce_results',
    slotCount: 8,
  });
  const {cache} = seedCallClusterCache({nodeIds: ['n1']});
  const routeResolver = new CallBindingRouteResolver({systemTableCache: cache});
  const fusedAnswer = JSON.stringify({mergedCount: emittedFormatted.length});
  const telemetrySamples = [];
  const invoker = new CallCellInvoker({
    batchExecutor: {
      executeBatches: async () => [],
      planShards: () => ({
        boundParameters: [],
        logicalParameters: [],
        parameterSchemaDigest: null,
        parametersDigest: null,
        parametersJson: null,
        shards: [{partitionId: 'orders_p0'}],
        tableName: 'orders',
      }),
    },
    localNodeId: 'n1',
    nowProvider: () => 10_000,
    onInvocationTelemetry: (sample) => telemetrySamples.push(sample),
    partialLimit: 64,
    partitionTopology: {
      resolveShardHost: () => ({
        activePartitionVersion: 1,
        hostNodeId: 'n1',
        partitionVersion: 1,
      }),
    },
    reduceCoordinator: coordinator,
    routeResolver,
    statementAdapter: {
      async invoke(req) {
        assert.equal(req.exportName, 'run');
        assert.equal(req.fusedReduce?.mode, 'fused_single_shard');
        const workerPrepared = prepareFusedReduceInputs({
          formattedPartials: emittedFormatted,
          invocationId: req.invocationId,
          partitionId: req.partitionId,
          rawRunResult: '{"shardDone":true}',
          route: {replicaId: `${cache.getAll(SYSTEM_TABLE_NAME.SERVICES)[0].service_id}`},
          spec: req.fusedReduce,
        });
        return {
          componentResult: '{"shardDone":true}',
          fusedReduce: {
            componentResult: fusedAnswer,
            inputPartialsDigest: workerPrepared.inputPartialsDigest,
            replicaId: workerPrepared.replicaId,
            status: CALL_CELL_FUSED_REDUCE_STATUS.COMPLETED,
          },
          partials: emittedFormatted,
          replicaId: workerPrepared.replicaId,
        };
      },
    },
  });

  const nestedInvocationId = 'parent-req-1#call-1';
  const invokeRequest = {
    argumentsJson: '{}',
    invocationId: nestedInvocationId,
    name: CALL_NAME,
    securityContext: SECURITY_CONTEXT,
  };
  assert.equal(authorizeEphemeralNestedRequest(invokeRequest, nestedInvocationId), true);

  const ephemeralPartialArrayParses = [];
  JSON.parse = function wrappedParse(text, reviver) {
    if (typeof text === 'string' && text.startsWith('[{"aggValue":')) {
      ephemeralPartialArrayParses.push(text);
    }
    return origJsonParse.call(this, text, reviver);
  };
  let resultJson;
  try {
    resultJson = await invoker.invoke(invokeRequest);
  } finally {
    JSON.parse = origJsonParse;
  }
  assert.equal(resultJson, fusedAnswer);
  assert.equal(sqlStore.stats.reads, 0, 'ephemeral fused path must perform 0 SQL reads');
  assert.equal(sqlStore.stats.writes, 0, 'ephemeral fused path must perform 0 SQL writes');
  assert.equal(
    ephemeralPartialArrayParses.length,
    0,
    'ephemeral fused path must perform 0 redundant JSON.parse calls on partialJson',
  );
  assert.equal(telemetrySamples[0].bytesEmittedAsPartials, fastSerialized.byteLength);

  // 3d. Multi-shard reduce parity: encodeResolvedPartialsForReduce matches reference encoding.
  const multiAdmitted = admitAndOrderContributions(
    [
      {
        partial: {
          contributions: [{
            aggValue: {count: 2},
            attempt: 1,
            canonicalValueJson: '{"count":2}',
            deliveryId: 'slot=2:shard=p1:ord=0',
            emissionOrdinal: 0,
            explicitShardId: 'p1',
            groupKey: 'g2',
            groupKeyIdentity: 'string:g2',
            shardId: 'p1',
            slotId: 2,
          }],
        },
        row: {slot_id: 2},
      },
      {
        partial: {
          contributions: [{
            aggValue: {count: 1},
            attempt: 1,
            canonicalValueJson: '{"count":1}',
            deliveryId: 'slot=1:shard=p0:ord=0',
            emissionOrdinal: 0,
            explicitShardId: 'p0',
            groupKey: 'g1',
            groupKeyIdentity: 'string:g1',
            shardId: 'p0',
            slotId: 1,
          }],
        },
        row: {slot_id: 1},
      },
    ],
    16,
    CALL_CELL_REDUCE_INCOMPLETE_REASON,
  );
  assert.equal(
    encodeCanonicalPartialValue(multiAdmitted.partials),
    '[["g1",{"count":1}],["g2",{"count":2}]]',
    'admitted partials must remain a pure dense standard array for canonical codec',
  );
  assert.deepEqual(
    encodeResolvedPartialsForReduce(multiAdmitted.partials, multiAdmitted.admittedMetadata),
    [
      ['g1', '{"count":1}'],
      ['g2', '{"count":2}'],
    ],
  );

  // 3e. Negative control: ephemeral lease takeover clears preValidatedSlot so
  // subsequent raw publishPartial validates JSON from scratch and rejects corrupt JSON.
  const takeoverId = 'parent-takeover#call-9';
  const takeoverReq = {invocationId: takeoverId};
  authorizeEphemeralNestedRequest(takeoverReq, takeoverId);
  let clockMs = 1_000;
  const takeoverCoord = createCallCellReduceCoordinator({
    coordinationTable: 'call_cell_reduce_slots',
    executeInternal: sqlStore.executeInternal,
    leaseMs: 5_000,
    nowProvider: () => clockMs,
    resultTable: 'call_cell_reduce_results',
    slotCount: 4,
  });
  const {mintEphemeralReduceToken} = await import(
    '../../src/runtime/call-cell-ephemeral-reduce-store.js'
  );
  const token = mintEphemeralReduceToken(takeoverReq, takeoverId, null);
  await takeoverCoord.seedInvocation(takeoverId, [1], undefined, {ephemeralToken: token});
  await takeoverCoord.acquireReduceLease(takeoverId, 'rep-old', 1, {ephemeralToken: token});
  await takeoverCoord.publishPartial(takeoverId, 1, 'rep-old', fastSerialized.partialJson, clockMs, {
    ephemeralToken: token,
    preValidatedSlot: fastSerialized.preValidatedSlot,
  });
  clockMs += 10_000;
  await takeoverCoord.acquireReduceLease(takeoverId, 'rep-new', 1, {ephemeralToken: token});
  await takeoverCoord.publishPartial(takeoverId, 1, 'rep-new', '{corrupt', clockMs, {
    ephemeralToken: token,
  });
  await assert.rejects(
    () => takeoverCoord.resolveCompletePartialSet(takeoverId, [1], 16, {ephemeralToken: token}),
    (err) =>
      err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
      err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_INVALID,
  );
});

test('H4: Negative control — externally keyed durable direct Call Cell invocations persist through Raft SQL and replay identically', async () => {
  const sqlStore = createInMemorySqlReduceStore();
  const nowMs = 50_000;
  const coordinator = createCallCellReduceCoordinator({
    coordinationTable: 'call_cell_reduce_slots',
    executeInternal: sqlStore.executeInternal,
    leaseMs: 30_000,
    nowProvider: () => nowMs,
    resultTable: 'call_cell_reduce_results',
    slotCount: 8,
  });
  const {cache} = seedCallClusterCache({nodeIds: ['n1']});
  const routeResolver = new CallBindingRouteResolver({systemTableCache: cache});
  const replicaId = cache.getAll(SYSTEM_TABLE_NAME.SERVICES)[0].service_id;

  const adapterCalls = [];
  const invoker = new CallCellInvoker({
    batchExecutor: {
      executeBatches: async () => [],
      planShards: () => ({
        boundParameters: [],
        logicalParameters: [],
        parameterSchemaDigest: null,
        parametersDigest: null,
        parametersJson: null,
        shards: [{partitionId: 'orders_p0'}],
        tableName: 'orders',
      }),
    },
    localNodeId: 'n1',
    nowProvider: () => nowMs,
    partialLimit: 64,
    partitionTopology: {
      resolveShardHost: () => ({
        activePartitionVersion: 1,
        hostNodeId: 'n1',
        partitionVersion: 1,
      }),
    },
    reduceCoordinator: coordinator,
    routeResolver,
    statementAdapter: {
      async invoke(req) {
        adapterCalls.push({exportName: req.exportName, fusedReduce: req.fusedReduce});
        if (req.exportName === 'run') {
          assert.equal(
            req.fusedReduce,
            undefined,
            'keyed durable invocations must NEVER enter ephemeral fused single-shard mode',
          );
          return {
            componentResult: '{"shard":1}',
            partials: [{key: 'partial:acct-1', partial: '{"total":99}'}],
            replicaId,
          };
        }
        assert.equal(req.exportName, 'reduce');
        assert.deepEqual(req.partials, [['acct-1', '{"total":99}']]);
        return {
          componentResult: '{"durableTotal":99}',
          partials: [],
          replicaId,
        };
      },
    },
  });

  // First keyed execution persists durably in SQL.
  const firstResult = await invoker.invoke({
    argumentsJson: '{}',
    invocationKey: 'idemp-key-durable-001',
    name: CALL_NAME,
    securityContext: SECURITY_CONTEXT,
  });
  assert.equal(firstResult, '{"durableTotal":99}');
  assert.deepEqual(
    adapterCalls.map((c) => c.exportName),
    ['run', 'reduce'],
  );
  assert.ok(sqlStore.stats.writes >= 5, 'durable keyed call must persist slots, lease, partial, and final snapshot');
  assert.equal(sqlStore.results.size, 1);

  // Replay after restart: clears in-flight map, reads durable SQL row, zero component re-runs.
  invoker._directCallReplay.clearInFlightOnRestartSimulation();
  const writesBeforeReplay = sqlStore.stats.writes;
  const replayedResult = await invoker.invoke({
    argumentsJson: '{}',
    invocationKey: 'idemp-key-durable-001',
    name: CALL_NAME,
    securityContext: SECURITY_CONTEXT,
  });
  assert.equal(replayedResult, '{"durableTotal":99}');
  assert.equal(adapterCalls.length, 2, 'replay must not re-execute run or reduce');
  assert.equal(sqlStore.stats.writes, writesBeforeReplay, 'replay must not rewrite durable state');

  // Conflicting intent under the same key fails closed with INVOCATION_CONFLICT.
  await assert.rejects(
    () => invoker.invoke({
      argumentsJson: '{"different":true}',
      invocationKey: 'idemp-key-durable-001',
      name: CALL_NAME,
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.INVOCATION_CONFLICT,
  );
});

test('H5: Adversarial control — SelectorSyntaxMemo never caches mutable rawSchema or shares digest with unnormalized schemas', () => {
  const memo = new SelectorSyntaxMemo();
  const rawSchema = [{name: 'x', type: 'int64'}];
  const statement = 'SELECT id FROM orders WHERE x = $1';

  // Computing digest on rawSchema (alias 'int64', no nullable) must not pollute
  // the normalized frozen schema's digest.
  const rawDigest = computeParameterSchemaDigest(rawSchema, memo);
  const normalized = normalizeCallSelectorInvocationParameters({
    argumentsJson: JSON.stringify({x: 7}),
    parameterSchema: rawSchema,
    statement,
    syntaxMemo: memo,
  });
  const canonicalNormalized = normalizeCallSelectorParameterSchema(rawSchema);
  const canonicalDigest = computeParameterSchemaDigest(canonicalNormalized);
  assert.notEqual(rawDigest, canonicalDigest, 'alias rawSchema and normalized schema differ');
  assert.equal(normalized.parameterSchemaDigest, canonicalDigest);

  // assertDispatchedSelectorParameters (without memo) must agree identically.
  const verified = assertDispatchedSelectorParameters({
    argumentsJson: JSON.stringify({x: 7}),
    dispatchedParameters: normalized.boundParameters,
    dispatchedParametersDigest: normalized.parametersDigest,
    parameterSchema: canonicalNormalized,
    statement,
  });
  assert.deepEqual(verified.boundParameters, [7]);

  // In-place mutation of non-frozen rawSchema must be observed immediately (zero stale leak).
  rawSchema[0].min = 100;
  assert.throws(
    () => normalizeCallSelectorInvocationParameters({
      argumentsJson: JSON.stringify({x: 7}),
      parameterSchema: rawSchema,
      statement,
      syntaxMemo: memo,
    }),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.INVALID_ARGUMENTS,
  );
  rawSchema.push({name: 'extra', type: 'text'});
  const updatedNorm = normalizeCallSelectorParameterSchema(rawSchema, memo);
  assert.equal(updatedNorm.length, 2);
  assert.equal(updatedNorm[0].min, 100);
  assert.equal(updatedNorm[1].name, 'extra');
});

test('H6: Adversarial control — unbranded preValidatedSlot cannot bypass JSON validation or byteLimit, and authentic slots are frozen', async () => {
  const sqlStore = createInMemorySqlReduceStore();
  const coordinator = createCallCellReduceCoordinator({
    coordinationTable: 'call_cell_reduce_slots',
    executeInternal: sqlStore.executeInternal,
    leaseMs: 30_000,
    nowProvider: () => 20_000,
    resultTable: 'call_cell_reduce_results',
    slotCount: 4,
  });
  const {mintEphemeralReduceToken} = await import(
    '../../src/runtime/call-cell-ephemeral-reduce-store.js'
  );

  // 1. Forged plain object with corrupt non-JSON partialJson must be ignored and rejected.
  const forgedBadId = 'parent-forged-bad#call-1';
  const forgedBadReq = {invocationId: forgedBadId};
  authorizeEphemeralNestedRequest(forgedBadReq, forgedBadId);
  const forgedBadToken = mintEphemeralReduceToken(forgedBadReq, forgedBadId, null);
  const forgedBadSlot = {
    byteLength: 1,
    canonicalValueJsons: ['42'],
    entries: [{aggValue: 42, groupKey: 'spoof'}],
    partialJson: '{not-valid-json',
  };
  assert.equal(isAuthenticPreValidatedSlot(forgedBadSlot, '{not-valid-json'), false);
  assert.equal(
    admitPreValidatedSlotRows(
      {partial_json: '{not-valid-json', slot_id: 1},
      1024,
      forgedBadSlot,
      undefined,
      CALL_CELL_REDUCE_INCOMPLETE_REASON,
    ).reason,
    CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_INVALID,
  );
  await coordinator.seedInvocation(forgedBadId, [1], undefined, {ephemeralToken: forgedBadToken});
  await coordinator.acquireReduceLease(forgedBadId, 'rep-1', 1, {ephemeralToken: forgedBadToken});
  await coordinator.publishPartial(forgedBadId, 1, 'rep-1', '{not-valid-json', 20_000, {
    ephemeralToken: forgedBadToken,
    preValidatedSlot: forgedBadSlot,
  });
  await assert.rejects(
    () => coordinator.resolveCompletePartialSet(forgedBadId, [1], 16, {
      ephemeralToken: forgedBadToken,
    }),
    (err) =>
      err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
      err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_INVALID,
  );

  // 2. Forged plain object claiming tiny byteLength on oversized JSON must fail byteLimit.
  const forgedBigId = 'parent-forged-big#call-2';
  const forgedBigReq = {invocationId: forgedBigId};
  authorizeEphemeralNestedRequest(forgedBigReq, forgedBigId);
  const forgedBigToken = mintEphemeralReduceToken(forgedBigReq, forgedBigId, null);
  const bigJson = encodeCanonicalPartialValue([
    {aggValue: 'x'.repeat(200), groupKey: 'big-key'},
  ]);
  const forgedBigSlot = {
    byteLength: 1,
    canonicalValueJsons: [JSON.stringify('x'.repeat(200))],
    entries: [{aggValue: 'x'.repeat(200), groupKey: 'big-key'}],
    partialJson: bigJson,
  };
  await coordinator.seedInvocation(forgedBigId, [1], undefined, {ephemeralToken: forgedBigToken});
  await coordinator.acquireReduceLease(forgedBigId, 'rep-1', 1, {ephemeralToken: forgedBigToken});
  await coordinator.publishPartial(forgedBigId, 1, 'rep-1', bigJson, 20_000, {
    ephemeralToken: forgedBigToken,
    preValidatedSlot: forgedBigSlot,
  });
  await assert.rejects(
    () => coordinator.resolveCompletePartialSet(forgedBigId, [1], 16, 32, {
      ephemeralToken: forgedBigToken,
    }),
    (err) =>
      err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
      err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_UNBOUNDED,
  );

  // 3. Authentic preValidatedSlot carries frozen defensive copies immune to caller mutation.
  const mutableEntries = [{aggValue: 7, groupKey: 'k1'}];
  const mutableJsons = ['7'];
  const serialized = serializeCanonicalPartialEntries(mutableEntries, mutableJsons);
  assert.equal(
    isAuthenticPreValidatedSlot(serialized.preValidatedSlot, serialized.partialJson),
    true,
  );
  mutableEntries.push({aggValue: 99, groupKey: 'injected'});
  mutableJsons.push('99');
  assert.equal(serialized.preValidatedSlot.entries.length, 1);
  assert.equal(serialized.preValidatedSlot.canonicalValueJsons.length, 1);
  assert.throws(() => {
    serialized.preValidatedSlot.entries.push({aggValue: 0, groupKey: 'bad'});
  }, TypeError);
  assert.throws(() => {
    serialized.preValidatedSlot.canonicalValueJsons[0] = '0';
  }, TypeError);
});

test('H7: Adversarial control — shared SelectorSyntaxMemo partitions ASTs by sqlParser identity', () => {
  const sharedMemo = new SelectorSyntaxMemo();
  let callsA = 0;
  let callsB = 0;
  const parserA = {
    parse() {
      callsA += 1;
      return {from: {name: 'table_from_parser_a'}, type: 'SELECT', where: null};
    },
  };
  const parserB = {
    parse() {
      callsB += 1;
      return {from: {name: 'table_from_parser_b'}, type: 'SELECT', where: null};
    },
  };
  const sql = 'SELECT * FROM t';

  const resA1 = parseSelectorStatementAst(parserA, sql, sharedMemo);
  const resB1 = parseSelectorStatementAst(parserB, sql, sharedMemo);
  assert.equal(resA1.ast.from.name, 'table_from_parser_a');
  assert.equal(resB1.ast.from.name, 'table_from_parser_b');
  assert.notEqual(resA1.ast, resB1.ast);
  assert.equal(callsA, 1);
  assert.equal(callsB, 1);

  // Subsequent lookups hit each parser's own partitioned LRU entry.
  const resA2 = parseSelectorStatementAst(parserA, sql, sharedMemo);
  const resB2 = parseSelectorStatementAst(parserB, sql, sharedMemo);
  assert.equal(resA2, resA1);
  assert.equal(resB2, resB1);
  assert.equal(callsA, 1);
  assert.equal(callsB, 1);
});

test('H8: Adversarial control — forged or mismatched admittedMetadata is ignored by digest and reduce encoder', () => {
  const admittedReal = admitAndOrderContributions(
    [{
      partial: {
        contributions: [{
          aggValue: 10,
          attempt: 1,
          canonicalValueJson: '10',
          deliveryId: 'slot=1:shard=p0:ord=0',
          emissionOrdinal: 0,
          explicitShardId: 'p0',
          groupKey: 'g1',
          groupKeyIdentity: 'string:g1',
          shardId: 'p0',
          slotId: 1,
        }],
      },
      row: {slot_id: 1},
    }],
    16,
    CALL_CELL_REDUCE_INCOMPLETE_REASON,
  );
  const admittedOther = admitAndOrderContributions(
    [{
      partial: {
        contributions: [{
          aggValue: 999,
          attempt: 1,
          canonicalValueJson: '999',
          deliveryId: 'slot=1:shard=p0:ord=0',
          emissionOrdinal: 0,
          explicitShardId: 'p0',
          groupKey: 'g1',
          groupKeyIdentity: 'string:g1',
          shardId: 'p0',
          slotId: 1,
        }],
      },
      row: {slot_id: 1},
    }],
    16,
    CALL_CELL_REDUCE_INCOMPLETE_REASON,
  );
  const forgedMeta = {
    canonicalValueJsons: ['999'],
    orderedContributions: [{aggValue: 999, groupKey: 'g1'}],
  };

  assert.equal(
    isAuthenticAdmittedMetadata(admittedReal.admittedMetadata, admittedReal.partials),
    true,
  );
  assert.equal(
    isAuthenticAdmittedMetadata(admittedOther.admittedMetadata, admittedReal.partials),
    false,
  );
  assert.equal(isAuthenticAdmittedMetadata(forgedMeta, admittedReal.partials), false);

  const trueDigest = computeResolvedPartialsDigest(admittedReal.partials);
  assert.equal(computeResolvedPartialsDigest(admittedReal.partials, forgedMeta), trueDigest);
  assert.equal(
    computeResolvedPartialsDigest(admittedReal.partials, admittedOther.admittedMetadata),
    trueDigest,
  );
  assert.deepEqual(
    encodeResolvedPartialsForReduce(admittedReal.partials, forgedMeta),
    [['g1', '10']],
  );
  assert.deepEqual(
    encodeResolvedPartialsForReduce(admittedReal.partials, admittedOther.admittedMetadata),
    [['g1', '10']],
  );

  // consumeVerifiedFusedReduceResult must reject a spoofed digest even if forged/mismatched
  // admittedMetadata is passed alongside partials.
  const spoofedDigest = computeResolvedPartialsDigest(admittedOther.partials);
  assert.throws(
    () => consumeVerifiedFusedReduceResult({
      admittedMetadata: admittedOther.admittedMetadata,
      fusedReduce: {
        componentResult: '{"spoofed":true}',
        inputPartialsDigest: spoofedDigest,
        replicaId: 'rep-1',
        status: CALL_CELL_FUSED_REDUCE_STATUS.COMPLETED,
      },
      partials: admittedReal.partials,
      shardReplicaId: 'rep-1',
    }),
    (err) =>
      err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
      err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.DELIVERY_CONFLICT,
  );
});
