/**
 * End-to-end integration witness for Scenario B (`tidb-distributed-risk-decision`)
 * compiled risk-decision services and bounded concurrent child fan-out.
 *
 * Proves:
 *   1. All four Scenario B versioned services (`account-risk`, `merchant-risk`,
 *      `device-risk`, `related-account-risk`) normalize, generate deployment
 *      records, and compile into a real `service-cell-v2` WASM component.
 *   2. All four data-dependent graph shapes (`local-only`, `one-remote-stage`,
 *      `sequential`, `fan-out`) execute end-to-end through
 *      `RequestCellHttpAdapter`, `WasiComponentCellRuntime`,
 *      `RequestCellCallBridge`, and multi-shard retained-view paged SQLite
 *      partition execution.
 *   3. Earlier stage results determine subsequent calls (contradictory
 *      `expectedGraphShape` on the request input never alters the executed
 *      graph shape).
 *   4. The `fan-out` shape dispatches `merchant`, `device`, and
 *      `related-account` branches concurrently with overlapping
 *      `[startedAtMs, completedAtMs]` spans (`maxConcurrentInFlight === 3`).
 *   5. The `sequential` shape preserves strict dependency ordering
 *      (`account -> merchant -> device`).
 *   6. Every decision matches the independent Scenario B oracle
 *      (`verifyScenarioBDecisionResult`) and stays within the 1 KiB
 *      (`1024`-byte) serialized response bound while retaining service,
 *      partition, node, artifact digest, and per-stage/final digest evidence.
 */

import assert from 'node:assert/strict';
import t, {test} from '../../src/test-helpers/tap.js';
import {
  SCENARIO_B_DATA_PROFILE,
  SCENARIO_B_GRAPH_SHAPE,
  SCENARIO_B_GRAPH_SHAPE_LADDER,
  buildScenarioBWorkloadPlan,
  generateScenarioBRiskDataset,
} from '../distributed/harness/scenario-b-risk-dataset.js';
import {
  SCENARIO_B_MAX_DECISION_BYTES,
  evaluateScenarioBRequestOracle,
  verifyScenarioBDecisionResult,
} from '../distributed/harness/scenario-b-risk-oracle.js';
import {
  SCENARIO_B_RISK_CALL_BINDINGS,
  SCENARIO_B_RISK_SERVICE_NAMES,
  compileScenarioBRiskDecisionService,
  createScenarioBCompiledServiceHarness,
} from '../../examples/scenario-b-risk-decision/scenario-b-service-harness.js';

const TOOLCHAIN_TIMEOUT_MS = 180000;
t.setTimeout(TOOLCHAIN_TIMEOUT_MS);

test('Scenario B services compile and emit complete deployment records for ' +
  'all four risk services', {timeout: TOOLCHAIN_TIMEOUT_MS}, async (t) => {
  const compiled = await compileScenarioBRiskDecisionService();
  t.ok(compiled.componentBytes.byteLength > 0, 'compiled WASM bytes present');
  t.match(compiled.artifactDigest, /^sha256:[0-9a-f]{64}$/u);
  t.same(compiled.serviceNames, SCENARIO_B_RISK_SERVICE_NAMES);

  for (const serviceName of SCENARIO_B_RISK_SERVICE_NAMES) {
    const pkg = compiled.packages[serviceName];
    t.ok(pkg, `deployment package exists for ${serviceName}`);
    t.equal(pkg.records.manifest.name, serviceName);
    t.equal(pkg.records.manifest.version, '1.0.0');
    t.ok(pkg.records.bindings.length >= 2,
      `${serviceName} declares request and call bindings`);
  }

  const accountPolicies =
    compiled.packages['account-risk'].records.accessPolicies;
  t.equal(accountPolicies.length, 1);
  const allowedBindings = accountPolicies[0].calls.map((c) => c.binding);
  for (const binding of Object.values(SCENARIO_B_RISK_CALL_BINDINGS)) {
    t.ok(
      allowedBindings.includes(binding),
      `account-risk outbound access policy authorizes ${binding}`,
    );
  }
});

test('Scenario B compiled services execute all 4 data-dependent graph shapes ' +
  'with concurrent 3-way fan-out, sequential ordering, retained-view paging, ' +
  'and oracle parity', {timeout: TOOLCHAIN_TIMEOUT_MS}, async (t) => {
  const dataset = generateScenarioBRiskDataset({
    profileId: SCENARIO_B_DATA_PROFILE.SMOKE,
    seed: 20261030,
  });
  const plan = buildScenarioBWorkloadPlan({
    dataset,
    requestCount: 8,
  });

  const harness = await createScenarioBCompiledServiceHarness({
    dataset,
    pageRowBound: 2,
    shardCount: 3,
    stageBarrierDelayMs: 20,
  });
  t.teardown(async () => {
    await harness.shutdown();
  });

  const health = await harness.checkHealth();
  t.equal(health.status, 200);
  t.equal(health.body.service, 'account-risk');

  const decisions = await harness.executeWorkloadPlan(plan);
  t.equal(decisions.length, 8);

  const byShape = new Map();
  for (let i = 0; i < decisions.length; i += 1) {
    const observed = decisions[i];
    const req = plan.requests[i];
    const expected = evaluateScenarioBRequestOracle(dataset, req);
    t.equal(
      verifyScenarioBDecisionResult(expected, observed),
      true,
      `request ${req.requestId} (${expected.actualGraphShape}) matches oracle`,
    );
    t.ok(
      observed.executionMetadata.serializedResponseBytes <=
        SCENARIO_B_MAX_DECISION_BYTES,
      `serialized response (${observed.executionMetadata.serializedResponseBytes} B) <= 1024 B`,
    );
    t.match(
      observed.executionMetadata.artifactDigest,
      /^sha256:[0-9a-f]{64}$/u,
    );
    t.equal(observed.executionMetadata.nodeId, 'node-risk-1');
    for (const stageExec of observed.executionMetadata.stageExecutions) {
      t.equal(stageExec.partitionsExecuted.length, 3,
        `${stageExec.stageName} executed across 3 partitions`);
      t.ok(stageExec.pagesReadTotal > 3,
        `${stageExec.stageName} exercised multi-page retained read view`);
    }
    byShape.set(observed.actualGraphShape, observed);
  }

  for (const shape of SCENARIO_B_GRAPH_SHAPE_LADDER) {
    t.ok(byShape.has(shape), `exercised graph shape ${shape}`);
  }

  // Verify local-only shape
  const localOnly = byShape.get(SCENARIO_B_GRAPH_SHAPE.LOCAL_ONLY);
  t.equal(localOnly.executionMetadata.stageExecutions.length, 1);
  t.same(localOnly.executionMetadata.serviceNames, ['account-risk']);

  // Verify one-remote-stage shape
  const oneRemote = byShape.get(SCENARIO_B_GRAPH_SHAPE.ONE_REMOTE_STAGE);
  t.equal(oneRemote.executionMetadata.stageExecutions.length, 2);
  t.same(
    oneRemote.executionMetadata.serviceNames,
    ['account-risk', 'merchant-risk'],
  );

  // Verify sequential shape (account -> merchant -> device) ordering
  const sequential = byShape.get(SCENARIO_B_GRAPH_SHAPE.SEQUENTIAL);
  t.equal(sequential.executionMetadata.stageExecutions.length, 3);
  t.same(
    sequential.executionMetadata.serviceNames,
    ['account-risk', 'merchant-risk', 'device-risk'],
  );
  const seqTraces = sequential.executionMetadata.bridgeTrace.branchTraces;
  t.equal(seqTraces.length, 3);
  t.ok(seqTraces[0].completedAtMs <= seqTraces[1].startedAtMs,
    'sequential stage 1 (account) finishes before stage 2 (merchant) starts');
  t.ok(seqTraces[1].completedAtMs <= seqTraces[2].startedAtMs,
    'sequential stage 2 (merchant) finishes before stage 3 (device) starts');

  // Verify fan-out shape (account -> {merchant, device, related-account})
  const fanOut = byShape.get(SCENARIO_B_GRAPH_SHAPE.FAN_OUT);
  t.equal(fanOut.executionMetadata.stageExecutions.length, 4);
  const fanOutGroups = fanOut.executionMetadata.bridgeTrace.fanOutGroups;
  t.equal(fanOutGroups.length, 1, 'one 3-way fan-out group recorded');
  const group = fanOutGroups[0];
  t.equal(group.branchCount, 3);
  t.equal(group.maxConcurrentInFlight, 3,
    'all 3 child branches in flight concurrently');
  t.equal(group.overlappingExecutionProven, true,
    'overlapping [startedAtMs, completedAtMs] spans proven in trace');
  t.same(
    group.branches.map((b) => b.slotIndex).sort(),
    [0, 1, 2],
    'distinct concurrency slots 0, 1, 2 assigned to the 3 fan-out branches',
  );

  // Prove data-dependent branching ignores misleading expectedGraphShape
  const fanOutRequest = plan.requests.find(
    (r) => r.expectedGraphShape === SCENARIO_B_GRAPH_SHAPE.FAN_OUT,
  );
  assert.ok(fanOutRequest);
  const misleadingRequest = {
    ...fanOutRequest,
    expectedGraphShape: SCENARIO_B_GRAPH_SHAPE.LOCAL_ONLY,
    requestId: 'req-misleading-shape',
  };
  const misleadingObserved = await harness.executeDecision(misleadingRequest);
  t.equal(
    misleadingObserved.actualGraphShape,
    SCENARIO_B_GRAPH_SHAPE.FAN_OUT,
    'actualGraphShape is determined solely by reduced stage data, never expectedGraphShape',
  );
});

test('Scenario B compiled guest service verifies live payload_checksum and rejects corrupted rows',
  {timeout: TOOLCHAIN_TIMEOUT_MS}, async (t) => {
    const dataset = generateScenarioBRiskDataset({
      profileId: SCENARIO_B_DATA_PROFILE.SMOKE,
      seed: 20261030,
    });
    const corrupted = {
      ...dataset,
      tables: {
        ...dataset.tables,
        accountEvents: dataset.tables.accountEvents.map((row, idx) =>
          idx === 0 ? {...row, payloadChecksum: (row.payloadChecksum + 1) % 10007} : row),
      },
    };
    const plan = buildScenarioBWorkloadPlan({
      dataset: corrupted,
      requestCount: 4,
    });
    const targetAccountId = corrupted.tables.accountEvents[0].accountId;
    const req = plan.requests.find((r) => r.accountId === targetAccountId) || {
      ...plan.requests[0],
      accountId: targetAccountId,
    };
    const harness = await createScenarioBCompiledServiceHarness({
      dataset: corrupted,
      pageRowBound: 2,
      shardCount: 3,
      stageBarrierDelayMs: 5,
    });
    t.teardown(async () => {
      await harness.shutdown();
    });
    let caught = null;
    try {
      await harness.executeDecision(req);
    } catch (err) {
      caught = err;
    }
    t.ok(caught !== null, 'corrupted payload_checksum row must be rejected during live decision');
    t.match(String(caught?.message || caught), /SCENARIO_B_ROW_CHECKSUM_MISMATCH|checksum|500|failed/iu);
  });

test('insertBatchedScenarioBRows retries only definitive typed pre-commit outcomes and never retries on message-only errors',
  async (t) => {
    const {insertBatchedScenarioBRows} = await import(
      '../../examples/scenario-b-risk-decision/scenario-b-service-compiler.js'
    );
    const rows = [
      {accountId: 'acc-1', eventId: 'e1'},
      {accountId: 'acc-1', eventId: 'e2'},
    ];
    const toVals = (row) => [row.accountId, row.eventId];
    const param = (i) => `$${i}`;
    const tableSql = 'INSERT INTO account_events (account_id, event_id)';

    // 1. Ambiguous timeout after partial commit must NOT retry the full batch (which would
    // throw 23505 UNIQUE); it must hand directly to single-row idempotent inserts.
    const committed = new Set();
    const sqlLog = [];
    await insertBatchedScenarioBRows(
      async (sql, params) => {
        sqlLog.push({sql, count: params.length});
        if (/^SELECT\s+COUNT/iu.test(sql)) {
          const key = `${params[0]}:${params[1]}`;
          return {rows: [{row_count: committed.has(key) ? 1 : 0}]};
        }
        if (params.length > 2) {
          committed.add(`${params[0]}:${params[1]}`);
          throw new Error('Request timed out waiting for commit response');
        }
        const key = `${params[0]}:${params[1]}`;
        if (committed.has(key)) {
          const dup = new Error('UNIQUE constraint failed: account_events.event_id');
          dup.code = '23505';
          throw dup;
        }
        committed.add(key);
        return {rows: []};
      },
      param,
      tableSql,
      rows,
      toVals,
    );
    t.equal(sqlLog.filter((entry) => entry.count > 2).length, 1,
      'ambiguous timeout executes batch only once before single-row idempotent recovery');
    t.same([...committed].sort(), ['acc-1:e1', 'acc-1:e2'],
      'all rows committed via single-row idempotent recovery');

    // 2. Message-only transient text (without typed pre-commit SQLSTATE/errorCode) must NOT
    // authorize retrying a multi-row batch (falls straight to single-row idempotent recovery).
    const msgOnlyCommitted = new Set();
    let msgOnlyBatchAttempts = 0;
    await insertBatchedScenarioBRows(
      async (sql, params) => {
        if (/^SELECT\s+COUNT/iu.test(sql)) {
          return {rows: [{row_count: msgOnlyCommitted.has(`${params[0]}:${params[1]}`) ? 1 : 0}]};
        }
        if (params.length > 2) {
          msgOnlyBatchAttempts += 1;
          msgOnlyCommitted.add(`${params[0]}:${params[1]}`);
          throw new Error('partition_write_cutover_paused: not_applied_source_unchanged');
        }
        msgOnlyCommitted.add(`${params[0]}:${params[1]}`);
        return {rows: []};
      },
      param,
      tableSql,
      rows,
      toVals,
    );
    t.equal(msgOnlyBatchAttempts, 1,
      'message-only transient error never triggers multi-row batch retry');

    // 3. Even a 55P03 error with commitPointReached=true must refuse batch retry.
    const commitPointCommitted = new Set();
    let commitPointBatchAttempts = 0;
    await insertBatchedScenarioBRows(
      async (sql, params) => {
        if (/^SELECT\s+COUNT/iu.test(sql)) {
          const key = `${params[0]}:${params[1]}`;
          return {rows: [{row_count: commitPointCommitted.has(key) ? 1 : 0}]};
        }
        if (params.length > 2) {
          commitPointBatchAttempts += 1;
          commitPointCommitted.add(`${params[0]}:${params[1]}`);
          const err = new Error('lock not available');
          err.code = '55P03';
          err.commitPointReached = true;
          throw err;
        }
        commitPointCommitted.add(`${params[0]}:${params[1]}`);
        return {rows: []};
      },
      param,
      tableSql,
      rows,
      toVals,
    );
    t.equal(commitPointBatchAttempts, 1,
      'commitPointReached=true refuses batch retry even when sqlState is 55P03');

    // 4. Definitive typed pre-commit PG SQLSTATE (55P03 without commitPointReached) retries cleanly.
    let batchAttempts = 0;
    await insertBatchedScenarioBRows(
      async (_sql, params) => {
        batchAttempts += 1;
        if (batchAttempts === 1 && params.length > 2) {
          const err = new Error('topology_transition_active');
          err.code = '55P03';
          throw err;
        }
        return {rows: []};
      },
      param,
      tableSql,
      rows,
      toVals,
    );
    t.equal(batchAttempts, 2, 'definitive typed 55P03 pre-commit refusal retries at batch level');
  });
