import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {WASM_OPERATION_STATE} from '../../src/constants/wasm-meta.js';
import {
  OPERATION_LIFECYCLE_ERROR_MSG,
  createOperation,
} from '../../src/wasm-service/operation-lifecycle.js';
import {
  REQUEST_CELL_ROUTE_CLASSIFICATION,
  REQUEST_CELL_ROUTE_ERROR_CODE,
} from '../../src/service/request-cell-routing-contract.js';
import {
  createRequestCellInvocationOwner,
} from '../../src/runtime/request-cell-invocation-owner.js';

const QUERY_EXECUTOR_FACTORY_EVENT = Object.freeze({
  EXECUTOR_INJECTED: 'executor_injected',
});

function createOwnerHarness(executor) {
  const owner = {
    _queryExecutorFactory: () => executor,
    emit() {},
  };
  const invocationOwner = createRequestCellInvocationOwner({
    QUERY_EXECUTOR_FACTORY_EVENT,
    WASM_OPERATION_STATE,
  });
  return {invocationOwner, owner};
}

describe('createRequestCellInvocationOwner journal authority', () => {
  it('throws INVOCATION_AMBIGUOUS when a COMPLETED row has missing or malformed result JSON', async () => {
    const command = 'invoke:svc-1:intent-digest-1';
    const corruptResults = [null, undefined, '', '{corrupt-json', 42];

    for (const rawResult of corruptResults) {
      const executor = {
        async executeInternal(sql) {
          if (sql.startsWith('INSERT')) {
            return {error: 'UNIQUE constraint failed: wasm_operations.operation_id', success: false};
          }
          assert.match(sql, /^SELECT/u);
          return {
            rows: [{
              command,
              created_at: 1000,
              operation_id: 'op-completed-corrupt',
              result: rawResult,
              state: WASM_OPERATION_STATE.COMPLETED,
              updated_at: 1000,
            }],
            success: true,
          };
        },
      };
      const {invocationOwner, owner} = createOwnerHarness(executor);
      let driverCalled = false;

      await assert.rejects(
        () => invocationOwner.invokeWithDurableFence(
          owner,
          {service_id: 'svc-1', tenantId: 'tenant-1'},
          'svc-1',
          {
            intentDigest: 'intent-digest-1',
            invocationId: 'inv-corrupt-1',
            now: () => 1000,
            tenantId: 'tenant-1',
          },
          async () => {
            driverCalled = true;
            return {ok: true};
          },
        ),
        (err) =>
          err.code === REQUEST_CELL_ROUTE_ERROR_CODE.INVOCATION_AMBIGUOUS &&
          err.classification === REQUEST_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS,
      );
      assert.equal(driverCalled, false);
    }
  });

  it('replays valid COMPLETED result JSON including explicit JSON null', async () => {
    const command = 'invoke:svc-1:intent-digest-1';
    for (const [rawResult, expectedValue] of [
      ['{"status":200,"body":"ok"}', {body: 'ok', status: 200}],
      ['null', null],
    ]) {
      const executor = {
        async executeInternal() {
          return {
            rows: [{
              command,
              created_at: 1000,
              operation_id: 'op-completed-ok',
              result: rawResult,
              state: WASM_OPERATION_STATE.COMPLETED,
              updated_at: 1000,
            }],
            success: true,
          };
        },
      };
      const {invocationOwner, owner} = createOwnerHarness(executor);
      const outcome = await invocationOwner.invokeWithDurableFence(
        owner,
        {service_id: 'svc-1', tenantId: 'tenant-1'},
        'svc-1',
        {
          intentDigest: 'intent-digest-1',
          invocationId: 'inv-valid-1',
          now: () => 1000,
          tenantId: 'tenant-1',
        },
        async () => assert.fail('replayed completed invocation must not run driver'),
      );
      assert.equal(outcome.replayed, true);
      assert.deepEqual(outcome.value, expectedValue);
    }
  });

  it('rejects legacy bare-function queryExecutor without executeInternal', async () => {
    const legacyBareFunction = async () => ({rows: [], success: true});
    const {invocationOwner, owner} = createOwnerHarness(legacyBareFunction);

    await assert.rejects(
      () => invocationOwner.invokeWithDurableFence(
        owner,
        {service_id: 'svc-1', tenantId: 'tenant-1'},
        'svc-1',
        {
          intentDigest: 'intent-digest-1',
          invocationId: 'inv-legacy-exec',
          now: () => 1000,
          tenantId: 'tenant-1',
        },
        async () => ({ok: true}),
      ),
      (err) => err.code === REQUEST_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
    );
  });

  it('claims a fresh invocation with ONE INSERT directly in in_progress and ONE UPDATE to completed (zero pre-INSERT SELECT)',
    async () => {
      const statements = [];
      const executor = {
        async executeInternal(sql, params) {
          statements.push({params: [...params], sql});
          if (sql.startsWith('SELECT')) {
            return {rows: [], success: true};
          }
          return {affectedRows: 1, success: true};
        },
      };
      const {invocationOwner, owner} = createOwnerHarness(executor);
      const outcome = await invocationOwner.invokeWithDurableFence(
        owner,
        {service_id: 'svc-1', tenantId: 'tenant-1'},
        'svc-1',
        {
          intentDigest: 'intent-direct-1',
          invocationId: 'inv-direct-claim-1',
          now: () => 2000,
          tenantId: 'tenant-1',
        },
        async () => ({body: 'fresh', status: 200}),
      );

      assert.equal(outcome.journaled, true);
      assert.equal(outcome.replayed, false);
      assert.deepEqual(outcome.value, {body: 'fresh', status: 200});

      assert.equal(statements.length, 2,
        'fresh claim executes exactly INSERT(in_progress) + UPDATE(completed) with zero SELECT');
      assert.match(statements[0].sql, /^INSERT INTO wasm_operations/u);
      assert.equal(statements[0].params[4], WASM_OPERATION_STATE.IN_PROGRESS,
        'INSERT writes state=in_progress directly with zero pending->in_progress UPDATE');
      assert.match(statements[1].sql, /^UPDATE wasm_operations/u);
      assert.equal(statements[1].params[0], WASM_OPERATION_STATE.COMPLETED);
      assert.equal(statements[1].params.at(-1), WASM_OPERATION_STATE.IN_PROGRESS);
    });

  it('still recovers legacy PENDING rows via PK conflict -> SELECT -> PENDING -> IN_PROGRESS -> COMPLETED', async () => {
    const command = 'invoke:svc-1:intent-legacy-pending';
    const statements = [];
    const executor = {
      async executeInternal(sql, params) {
        statements.push({params: [...params], sql});
        if (sql.startsWith('INSERT')) {
          return {error: 'UNIQUE constraint failed: wasm_operations.operation_id', success: false};
        }
        if (sql.startsWith('SELECT')) {
          return {
            rows: [{
              command,
              created_at: 1000,
              operation_id: 'op-legacy-pending-1',
              result: '{}',
              state: WASM_OPERATION_STATE.PENDING,
              updated_at: 1000,
            }],
            success: true,
          };
        }
        return {affectedRows: 1, success: true};
      },
    };
    const {invocationOwner, owner} = createOwnerHarness(executor);
    const outcome = await invocationOwner.invokeWithDurableFence(
      owner,
      {service_id: 'svc-1', tenantId: 'tenant-1'},
      'svc-1',
      {
        intentDigest: 'intent-legacy-pending',
        invocationId: 'inv-legacy-pending-1',
        now: () => 1000,
        tenantId: 'tenant-1',
      },
      async () => ({ok: 'recovered'}),
    );
    assert.deepEqual(outcome.value, {ok: 'recovered'});
    assert.equal(statements.length, 4);
    assert.match(statements[0].sql, /^INSERT INTO wasm_operations/u);
    assert.match(statements[1].sql, /^SELECT/u);
    assert.match(statements[2].sql, /^UPDATE wasm_operations/u);
    assert.equal(statements[2].params[0], WASM_OPERATION_STATE.IN_PROGRESS);
    assert.equal(statements[2].params.at(-1), WASM_OPERATION_STATE.PENDING);
    assert.match(statements[3].sql, /^UPDATE wasm_operations/u);
    assert.equal(statements[3].params[0], WASM_OPERATION_STATE.COMPLETED);
  });

  it('createOperation allows pending (default) and in_progress and rejects invalid initialState',
    () => {
      const pendingDefault = createOperation('tenant-1', 'cmd', 'k1');
      assert.equal(pendingDefault.success, true);
      assert.equal(pendingDefault.operation.state, WASM_OPERATION_STATE.PENDING);

      const directInProgress = createOperation('tenant-1', 'cmd', 'k2', {
        initialState: WASM_OPERATION_STATE.IN_PROGRESS,
      });
      assert.equal(directInProgress.success, true);
      assert.equal(directInProgress.operation.state, WASM_OPERATION_STATE.IN_PROGRESS);
      assert.equal(directInProgress.params[4], WASM_OPERATION_STATE.IN_PROGRESS);

      for (const badState of [
        WASM_OPERATION_STATE.COMPLETED,
        WASM_OPERATION_STATE.FAILED,
        WASM_OPERATION_STATE.CANCELLED,
        '',
        'unknown',
        null,
      ]) {
        const rejected = createOperation('tenant-1', 'cmd', 'k-bad', {initialState: badState});
        assert.equal(rejected.success, false);
        assert.ok(rejected.errors.includes(OPERATION_LIFECYCLE_ERROR_MSG.INVALID_INITIAL_STATE));
      }
    });
});
