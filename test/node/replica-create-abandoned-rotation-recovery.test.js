import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {SYSTEM_TABLE_NAME} from '../../src/bootstrap/system-table-schemas-constants.js';
import {WORKFLOW_STEP} from '../../src/constants/workflow.js';
import {CREATE_ADMISSION_STATE} from '../../src/node/replica-create-admission-state.js';
import {buildFailedCreateCleanupToken} from '../../src/rebalancer/failed-create-cleanup-token.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {
  createHandlerFixture,
  operationRow,
  routedCreateRequest,
  targetLifecycle,
} from '../test-helpers/replica-create-admission-recovery-fixture.js';

function abandonedRotationRow(overrides = {}) {
  const base = operationRow();
  const previousAttempt = base.create_admission_attempt_token;
  const currentAttempt = `${base.create_admission_token}:attempt:2`;
  return {
    previousAttempt,
    currentAttempt,
    row: operationRow({
      status: ReplicaStatus.FAILED,
      workflow_step: WORKFLOW_STEP.FAILED,
      completed_at: 250,
      create_admission_state: CREATE_ADMISSION_STATE.ROTATING,
      create_admission_attempt_token: currentAttempt,
      create_admission_previous_attempt_token: previousAttempt,
      create_admission_attempt_seq: 2,
      ...overrides,
    }),
  };
}

describe('ReplicaHandler abandoned ROTATING terminal FAILED recovery', () => {
  it('claims cleanup and settles ROTATING -> FAILED without resurrecting services on retained recovery', async () => {
    const {row, previousAttempt} = abandonedRotationRow();
    const fixture = await createHandlerFixture({
      row,
      targetRow: targetLifecycle(row, {
        status: ReplicaStatus.FAILED,
        previous_state: ReplicaStatus.PENDING,
        cleanup_token: null,
        create_attempt_token: previousAttempt,
      }),
    });
    try {
      fixture.handler.initialize();
      await fixture.handler.awaitReplicaCreateAdmissionRecoveryBarrier();

      const serviceRow = fixture.cache.get(SYSTEM_TABLE_NAME.SERVICES, row.replica_id);
      assert.equal(fixture.physicalStarts(), 0, 'terminal FAILED abandoned rotation must never start a physical worker');
      assert.equal(serviceRow.status, ReplicaStatus.FAILED, 'services row must never be resurrected to CREATING');
      assert.equal(serviceRow.create_attempt_token, previousAttempt, 'services row keeps T1');
      assert.equal(
        serviceRow.cleanup_token,
        buildFailedCreateCleanupToken(row.operation_id),
        'retained recovery claims cleanup_token on the T1 FAILED row',
      );
      assert.equal(row.create_admission_state, CREATE_ADMISSION_STATE.FAILED);
      assert.equal(row.create_admission_previous_attempt_token, previousAttempt);

      const closed = await fixture.handler.getReplicaCreateAdmissionOwner().closeForLifecycle({
        replicaId: row.replica_id,
        createdAt: serviceRow.created_at,
        createAttemptToken: serviceRow.create_attempt_token,
      });
      assert.equal(closed, true, 'subsequent REMOVE closeForLifecycle(T1) closes the settled FAILED row');
      assert.equal(row.create_admission_state, CREATE_ADMISSION_STATE.CLOSED);
    } finally {
      await fixture.handler.shutdown();
    }
  });

  it('claims cleanup on a second recovery pass after ROTATING -> FAILED when first claim fails transiently', async () => {
    const {row, previousAttempt} = abandonedRotationRow({
      create_admission_state: CREATE_ADMISSION_STATE.FAILED,
    });
    const fixture = await createHandlerFixture({
      row,
      targetRow: targetLifecycle(row, {
        status: ReplicaStatus.FAILED,
        previous_state: ReplicaStatus.PENDING,
        cleanup_token: null,
        create_attempt_token: previousAttempt,
      }),
    });
    try {
      fixture.handler.initialize();
      await fixture.handler.awaitReplicaCreateAdmissionRecoveryBarrier();

      const serviceRow = fixture.cache.get(SYSTEM_TABLE_NAME.SERVICES, row.replica_id);
      assert.equal(fixture.physicalStarts(), 0);
      assert.equal(serviceRow.status, ReplicaStatus.FAILED);
      assert.equal(serviceRow.create_attempt_token, previousAttempt);
      assert.equal(
        serviceRow.cleanup_token,
        buildFailedCreateCleanupToken(row.operation_id),
        'second pass after ROTATING -> FAILED reconciles T1 and claims cleanup instead of throwing STALE',
      );
    } finally {
      await fixture.handler.shutdown();
    }
  });

  it('claims cleanup and refuses resurrection on late routed CREATE_REPLICA replay for terminal FAILED ROTATING', async () => {
    const {row, previousAttempt, currentAttempt} = abandonedRotationRow({
      create_admission_owner_incarnation: 102,
    });
    const fixture = await createHandlerFixture({
      row,
      targetRow: targetLifecycle(row, {
        status: ReplicaStatus.FAILED,
        previous_state: ReplicaStatus.PENDING,
        cleanup_token: null,
        create_attempt_token: previousAttempt,
      }),
    });
    try {
      const replayRequest = {
        ...routedCreateRequest(row),
        createAdmissionAttemptToken: currentAttempt,
        createAdmissionAttemptSeq: 2,
      };
      const response = await fixture.handler.handleCreateReplica(replayRequest);
      const serviceRow = fixture.cache.get(SYSTEM_TABLE_NAME.SERVICES, row.replica_id);
      assert.equal(response.status, 'error');
      assert.equal(fixture.physicalStarts(), 0);
      assert.equal(serviceRow.status, ReplicaStatus.FAILED);
      assert.equal(serviceRow.create_attempt_token, previousAttempt);
      assert.equal(serviceRow.cleanup_token, buildFailedCreateCleanupToken(row.operation_id));
      assert.equal(row.create_admission_state, CREATE_ADMISSION_STATE.FAILED);
      assert.equal(row.create_admission_previous_attempt_token, previousAttempt);
    } finally {
      await fixture.handler.shutdown();
    }
  });
});
