/**
 * Measured witness for control-plane incarnation-write error poisoning:
 *
 * When observe() times out -> speculative blind INSERT hits expected
 * SQLITE_CONSTRAINT_PRIMARYKEY (committed: true, outcome: 'statement_failed')
 * -> authoritative readback ALSO times out ({available: false, row: null}),
 * neither endpoint nor NODES incarnation authorities may poison
 * AUTHORITY_UNAVAILABLE / UNRESOLVED (or REFUSED_STALE_INCARNATION) with the
 * speculative blind-INSERT PK-conflict error. Genuine non-retryable SQL errors
 * observed against a readable authority MUST remain terminal (retryable: false).
 */
import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {
  COLUMN,
  ENDPOINT_STATUS,
  SERVICE_STATUS,
  STATE,
  TABLES,
  TRANSPORT_TYPE,
} from '../../src/constants/index.js';
import {
  CONTROL_PLANE_SYSTEM_TABLE_GATEWAY_ERROR,
} from '../../src/control-plane/control-plane-system-table-gateway-constants.js';
import {
  isRetryableControlPlaneError,
} from '../../src/control-plane/control-plane-error-classification.js';
import {
  PARTITION_WRITE_LEADERSHIP_REFUSAL,
} from '../../src/partition/partition-service-constants.js';
import {
  ENDPOINT_INCARNATION_OUTCOME,
  mutateEndpointAtIncarnation,
  writeEndpointAtIncarnation,
} from '../../src/control-plane/owners/endpoint-incarnation-authority.js';
import {
  NODE_IDENTITY_TWIN_SUSPECTED,
  NODE_REGISTRATION_OUTCOME,
  createNodeRegistrationIssueRecord,
  writeNodeRegistrationAtIncarnation,
} from '../../src/control-plane/owners/node-registration-incarnation-write.js';
import {HeartbeatService} from '../../src/control-plane/heartbeat-service.js';
import {NodeRegistrationOwner} from
  '../../src/bootstrap/shared/node-registration-owner.js';
import {JoiningPhase, NodeJoiningService} from
  '../../src/bootstrap/node-joining-service.js';
import {LOCAL_MACHINE_HOST_ID} from '../test-helpers/declared-node-host.js';

const NODE_ID = 'node-poison-witness';
const ENDPOINT_ID = `ep-${NODE_ID}-ws`;
const NOW = 500_000;
const G1 = 1;
const G2 = 2;

function initEnv() {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({});
  LoggingService.getInstance().initialize({level: 'error'});
}

function makeCommittedStatementFailure(failureCode, message) {
  const participantFailure = {
    partitionId: 'node_endpoints-p1',
    committed: true,
    outcome: 'statement_failed',
    failureCode,
    error: message,
  };
  const result = {
    success: false,
    error: message,
    failureCode,
    committed: true,
    outcome: 'statement_failed',
    participantFailures: [participantFailure],
  };
  const error = new Error(message);
  error.code = failureCode;
  error.failureCode = failureCode;
  error.committed = true;
  error.outcome = 'statement_failed';
  error.participantFailures = [participantFailure];
  error.cause = result;
  return {error, result};
}

function makeEndpointRow(incarnation = G2) {
  return {
    [COLUMN.ENDPOINT_ID]: ENDPOINT_ID,
    [COLUMN.NODE_ID]: NODE_ID,
    [COLUMN.TRANSPORT_TYPE]: TRANSPORT_TYPE.WEBSOCKET,
    [COLUMN.ADDRESS]: 'ws://10.0.0.9:8082',
    [COLUMN.PRIORITY]: 0,
    [COLUMN.METADATA]: '{}',
    [COLUMN.STATUS]: ENDPOINT_STATUS.ACTIVE,
    [COLUMN.BOOT_INCARNATION]: incarnation,
    [COLUMN.CREATED_AT]: NOW - 10_000,
    [COLUMN.UPDATED_AT]: NOW,
  };
}

function makeNodeRow(incarnation = G2, overrides = {}) {
  return {
    [COLUMN.NODE_ID]: NODE_ID,
    [COLUMN.HOST_ID]: LOCAL_MACHINE_HOST_ID,
    [COLUMN.NODE_ADDRESS]: '10.0.0.9:8080',
    [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
    [COLUMN.CONNECTION_STATE]: STATE.READY,
    [COLUMN.BOOT_INCARNATION]: incarnation,
    [COLUMN.LAST_HEARTBEAT]: NOW,
    [COLUMN.READY_LEASE_EXPIRES_AT]: NOW + 15_000,
    [COLUMN.CREATED_AT]: NOW - 10_000,
    [COLUMN.UPDATED_AT]: NOW,
    ...overrides,
  };
}

function createRegistrationOwner(gateway) {
  const owner = new NodeRegistrationOwner({
    hostId: LOCAL_MACHINE_HOST_ID,
    nodeId: NODE_ID,
    nodeAddress: '10.0.0.9:8080',
    delegates: {
      getLogger: () => ({debug() {}, info() {}, warn() {}, error() {}}),
      getNow: () => () => NOW,
      getSleep: () => async () => {},
      getBootIncarnation: () => G2,
      getSystemTableCache: () => ({applySystemTableChange() {}}),
    },
  });
  owner.getJoinAdmissionWriteRetryTimeoutMs = () => 0;
  owner.getJoinAdmissionControlPlaneSystemTableGateway = () => gateway;
  return owner;
}

function createResumeDecisionService() {
  const service = Object.create(NodeJoiningService.prototype);
  service.nodeId = NODE_ID;
  service.joinSessionId = 'join-session-poison-test';
  service.startTime = NOW - 100;
  service.now = () => NOW;
  service.logger = {debug() {}, info() {}, warn() {}, error() {}};
  service.config = {
    autoResumeRetryableFailures: true,
    retryableFailureResumeMaxAttempts: 4,
    retryableFailureResumeMaxElapsedMs: 60_000,
  };
  return service;
}

describe('incarnation write AUTHORITY_UNAVAILABLE/UNRESOLVED unpoisoned errors', () => {
  it('Positive 1 (Endpoints): observe timeout -> blind-INSERT PK conflict -> ' +
    'readback timeout yields unpoisoned retryable AUTHORITY_UNAVAILABLE and ' +
    'resumable join decision', async () => {
    initEnv();
    const pk = makeCommittedStatementFailure(
      'SQLITE_CONSTRAINT_PRIMARYKEY',
      'UNIQUE constraint failed: node_endpoints.endpoint_id',
    );
    const unavailable = {available: false, row: null};

    // 1a. Thrown PK conflict on blind INSERT
    const thrownOutcome = await writeEndpointAtIncarnation({
      row: makeEndpointRow(G2),
      bootIncarnation: G2,
      observe: async () => unavailable,
      readback: async () => unavailable,
      insert: async () => {
        throw pk.error;
      },
      update: async () => {
        throw new Error('update must not be called on blind birth');
      },
    });
    assert.equal(thrownOutcome.outcome, ENDPOINT_INCARNATION_OUTCOME.AUTHORITY_UNAVAILABLE);
    assert.equal(thrownOutcome.error, null);
    assert.equal(thrownOutcome.result, null);

    // 1b. Non-throwing {success: false, participantFailures} PK conflict on blind INSERT
    const returnedOutcome = await writeEndpointAtIncarnation({
      row: makeEndpointRow(G2),
      bootIncarnation: G2,
      observe: async () => unavailable,
      readback: async () => unavailable,
      insert: async () => pk.result,
      update: async () => {
        throw new Error('update must not be called on blind birth');
      },
    });
    assert.equal(returnedOutcome.outcome, ENDPOINT_INCARNATION_OUTCOME.AUTHORITY_UNAVAILABLE);
    assert.equal(returnedOutcome.error, null);
    assert.equal(returnedOutcome.result, null);

    // 1c. End-to-end through NodeRegistrationOwner -> buildRegistrationFailureError ->
    // isRetryableControlPlaneError -> NodeJoiningService.resolveRetryableJoinResumeDecision
    const gateway = {
      readAuthoritativeRows: async () => ({success: false, error: 'timeout'}),
      insertSystemTableRow: async () => {
        throw pk.error;
      },
      updateSystemTableRow: async () => {
        throw new Error('update must not be called on blind birth');
      },
    };
    const owner = createRegistrationOwner(gateway);
    const normalized = await owner.upsertSystemTableRowWithRetry(
      TABLES.NODE_ENDPOINTS,
      makeEndpointRow(G2),
    );
    assert.equal(normalized.success, false);
    assert.equal(normalized.outcome, ENDPOINT_INCARNATION_OUTCOME.AUTHORITY_UNAVAILABLE);
    assert.equal(normalized.deferRetry, true);
    assert.equal(normalized.retryable, true);
    assert.ok(normalized.retryAfterMs > 0);
    assert.equal(
      normalized.errorCode,
      CONTROL_PLANE_SYSTEM_TABLE_GATEWAY_ERROR.AUTHORITATIVE_READ_OWNER_UNAVAILABLE,
    );
    assert.equal(normalized.cause, undefined);

    let thrownRegistrationError = null;
    try {
      await owner.registerNodeEndpoint(NOW);
    } catch (error) {
      thrownRegistrationError = error;
    }
    assert.ok(thrownRegistrationError instanceof Error);
    assert.equal(isRetryableControlPlaneError(thrownRegistrationError), true);

    const joinService = createResumeDecisionService();
    const decision = joinService.resolveRetryableJoinResumeDecision(
      thrownRegistrationError,
      {phase: JoiningPhase.QUERYING_STATE, error: thrownRegistrationError.message},
      1,
      {
        enabled: true,
        maxAttempts: 4,
        maxElapsedMs: 60_000,
      },
    );
    assert.equal(decision.action, 'resume');
  });

  it('Positive 2 (Heartbeat sibling): blind-INSERT PK conflict + unavailable ' +
    'readback does not throw terminal PK-conflict error', async () => {
    initEnv();
    const pk = makeCommittedStatementFailure(
      'SQLITE_CONSTRAINT_PRIMARYKEY',
      'UNIQUE constraint failed: node_endpoints.endpoint_id',
    );
    const gateway = {
      readAuthoritativeRows: async () => ({success: false, error: 'timeout'}),
      insertSystemTableRow: async () => {
        throw pk.error;
      },
      updateSystemTableRow: async () => {
        throw new Error('update must not be called');
      },
    };
    const hb = Object.create(HeartbeatService.prototype);
    hb.nodeId = NODE_ID;
    hb.bootIncarnation = G2;
    hb.logger = {debug() {}, info() {}, warn() {}, error() {}};
    hb.controlPlaneSystemTableGateway = gateway;

    const result = await hb.writeNodeEndpointAtIncarnation(
      makeEndpointRow(G2),
      null,
      {deferOnPressure: true},
    );
    assert.equal(result, null);
  });

  it('Positive 3 (NODES sibling): observe timeout -> blind-birth PK conflict -> ' +
    'readback timeout yields unpoisoned UNRESOLVED and retryable registerJoinNodeRow error', async () => {
    initEnv();
    const pk = makeCommittedStatementFailure(
      'SQLITE_CONSTRAINT_PRIMARYKEY',
      'UNIQUE constraint failed: nodes.node_id',
    );
    const issueRecord = createNodeRegistrationIssueRecord();
    const directOutcome = await writeNodeRegistrationAtIncarnation({
      row: makeNodeRow(G2),
      bootIncarnation: G2,
      issueRecord,
      nowMs: NOW,
      observe: async () => ({available: false, row: null}),
      insert: async () => {
        throw pk.error;
      },
      advance: async () => {
        throw new Error('advance must not be called on blind birth');
      },
    });
    assert.equal(directOutcome.outcome, NODE_REGISTRATION_OUTCOME.UNRESOLVED);
    assert.equal(directOutcome.error, null);

    const gateway = {
      readAuthoritativeRows: async () => ({success: false, error: 'timeout'}),
      insertSystemTableRow: async () => {
        throw pk.error;
      },
      updateSystemTableRow: async () => {
        throw new Error('advance must not be called on blind birth');
      },
    };
    const owner = createRegistrationOwner(gateway);
    let caught = null;
    try {
      await owner.registerJoinNodeRow(makeNodeRow(G2), {});
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof Error);
    assert.equal(caught.outcome, NODE_REGISTRATION_OUTCOME.UNRESOLVED);
    assert.equal(caught.deferRetry, true);
    assert.ok(caught.retryAfterMs > 0);
    assert.equal(isRetryableControlPlaneError(caught), true);
  });

  it('Negative 1 (Genuine non-retryable SQL error preserved): readable authority ' +
    'NOT_APPLIED / absent row preserves SQLITE_CONSTRAINT_CHECK as terminal', async () => {
    initEnv();
    const check = makeCommittedStatementFailure(
      'SQLITE_CONSTRAINT_CHECK',
      'CHECK constraint failed: status',
    );
    const endpointOutcome = await writeEndpointAtIncarnation({
      row: makeEndpointRow(G2),
      bootIncarnation: G2,
      observe: async () => ({available: true, row: null}),
      readback: async () => ({available: true, row: null}),
      insert: async () => {
        throw check.error;
      },
      update: async () => {
        throw new Error('update must not be called');
      },
    });
    assert.equal(endpointOutcome.outcome, ENDPOINT_INCARNATION_OUTCOME.NOT_APPLIED);
    assert.equal(endpointOutcome.error, check.error);

    const endpointGateway = {
      readAuthoritativeRows: async () => ({success: true, rows: []}),
      insertSystemTableRow: async () => {
        throw check.error;
      },
      updateSystemTableRow: async () => {
        throw new Error('update must not be called');
      },
    };
    const endpointOwner = createRegistrationOwner(endpointGateway);
    let endpointErr = null;
    try {
      await endpointOwner.registerNodeEndpoint(NOW);
    } catch (error) {
      endpointErr = error;
    }
    assert.equal(endpointErr, check.error);
    assert.equal(isRetryableControlPlaneError(endpointErr), false);

    const joinService = createResumeDecisionService();
    const decision = joinService.resolveRetryableJoinResumeDecision(
      endpointErr,
      {phase: JoiningPhase.QUERYING_STATE, error: endpointErr.message},
      1,
      {enabled: true, maxAttempts: 4, maxElapsedMs: 60_000},
    );
    assert.equal(decision.action, 'stop');

    const nodeOutcome = await writeNodeRegistrationAtIncarnation({
      row: makeNodeRow(G2),
      bootIncarnation: G2,
      issueRecord: createNodeRegistrationIssueRecord(),
      nowMs: NOW,
      observe: async () => ({available: true, row: null}),
      insert: async () => {
        throw check.error;
      },
      advance: async () => {
        throw new Error('advance must not be called');
      },
    });
    assert.equal(nodeOutcome.outcome, NODE_REGISTRATION_OUTCOME.UNRESOLVED);
    assert.equal(nodeOutcome.error, check.error);
    assert.equal(isRetryableControlPlaneError(nodeOutcome.error), false);
  });

  it('Negative 2 (REFUSED_STALE_INCARNATION & NODE_IDENTITY_TWIN_SUSPECTED preserved): ' +
    'newer owner on readback is never poisoned by blind-INSERT PK conflict', async () => {
    initEnv();
    const pk = makeCommittedStatementFailure(
      'SQLITE_CONSTRAINT_PRIMARYKEY',
      'UNIQUE constraint failed',
    );
    const newerEndpointRow = makeEndpointRow(G2 + 1);
    const staleEndpointOutcome = await writeEndpointAtIncarnation({
      row: makeEndpointRow(G1),
      bootIncarnation: G1,
      observe: async () => ({available: false, row: null}),
      readback: async () => ({available: true, row: newerEndpointRow}),
      insert: async () => {
        throw pk.error;
      },
      update: async () => {
        throw new Error('update must not be called');
      },
    });
    assert.equal(
      staleEndpointOutcome.outcome,
      ENDPOINT_INCARNATION_OUTCOME.REFUSED_STALE_INCARNATION,
    );
    assert.equal(staleEndpointOutcome.error, null);
    assert.equal(staleEndpointOutcome.result, null);

    // Live twin on another host holding the node id at a newer incarnation
    const liveTwinRow = makeNodeRow(G2 + 1, {
      [COLUMN.HOST_ID]: 'other-host-twin',
      [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
      [COLUMN.CONNECTION_STATE]: STATE.READY,
      [COLUMN.READY_LEASE_EXPIRES_AT]: NOW + 15_000,
    });
    let nodeReadCount = 0;
    const twinGateway = {
      readAuthoritativeRows: async () => {
        nodeReadCount += 1;
        if (nodeReadCount === 1) {
          return {success: false, error: 'timeout'};
        }
        return {success: true, rows: [liveTwinRow]};
      },
      insertSystemTableRow: async () => {
        throw pk.error;
      },
      updateSystemTableRow: async () => {
        throw new Error('advance must not be called');
      },
    };
    const owner = createRegistrationOwner(twinGateway);
    let twinErr = null;
    try {
      await owner.registerJoinNodeRow(makeNodeRow(G2), {});
    } catch (error) {
      twinErr = error;
    }
    assert.ok(twinErr instanceof Error);
    assert.equal(twinErr.code, NODE_IDENTITY_TWIN_SUSPECTED);
    assert.equal(twinErr.retryable, false);
    assert.equal(isRetryableControlPlaneError(twinErr), false);
  });

  it('Positive 4 (Endpoint advance timeout against older incarnation): boot 2 CAS ' +
    'advance failing with retryable cutover-paused/timeout while readback still shows ' +
    'boot 1 returns NOT_APPLIED with retryable error preserved', async () => {
    initEnv();
    const cutoverPausedError = new Error(
      'Partition node_endpoints-p1 write paused for cutover',
    );
    cutoverPausedError.failureCode = PARTITION_WRITE_LEADERSHIP_REFUSAL.CUTOVER_PAUSED;
    cutoverPausedError.retryable = true;
    const boot1Row = makeEndpointRow(G1);

    const outcome = await writeEndpointAtIncarnation({
      row: makeEndpointRow(G2),
      bootIncarnation: G2,
      observe: async () => ({available: true, row: boot1Row}),
      readback: async () => ({available: true, row: boot1Row}),
      insert: async () => {
        throw new Error('insert must not be called when boot-1 row is observed');
      },
      update: async () => {
        throw cutoverPausedError;
      },
    });
    assert.equal(outcome.outcome, ENDPOINT_INCARNATION_OUTCOME.NOT_APPLIED);
    assert.equal(outcome.error, cutoverPausedError);

    // End-to-end through NodeRegistrationOwner -> isRetryableControlPlaneError ->
    // NodeJoiningService.resolveRetryableJoinResumeDecision
    const gateway = {
      readAuthoritativeRows: async () => ({success: true, rows: [boot1Row]}),
      insertSystemTableRow: async () => {
        throw new Error('insert must not be called when boot-1 row is observed');
      },
      updateSystemTableRow: async () => {
        throw cutoverPausedError;
      },
    };
    const owner = createRegistrationOwner(gateway);
    let thrownRegistrationError = null;
    try {
      await owner.registerNodeEndpoint(NOW);
    } catch (error) {
      thrownRegistrationError = error;
    }
    assert.equal(thrownRegistrationError, cutoverPausedError);
    assert.equal(isRetryableControlPlaneError(thrownRegistrationError), true);

    const joinService = createResumeDecisionService();
    const decision = joinService.resolveRetryableJoinResumeDecision(
      thrownRegistrationError,
      {phase: JoiningPhase.QUERYING_STATE, error: thrownRegistrationError.message},
      1,
      {enabled: true, maxAttempts: 4, maxElapsedMs: 60_000},
    );
    assert.equal(decision.action, 'resume');
  });

  it('Negative 3 (Genuine newer incarnation on advance readback): readback returning ' +
    'boot 3 > boot 2 still yields unpoisoned REFUSED_STALE_INCARNATION (retryable: false)', async () => {
    initEnv();
    const timeoutError = new Error('ROUTER_MESSAGE_TIMEOUT');
    timeoutError.code = 'ROUTER_MESSAGE_TIMEOUT';
    timeoutError.retryable = true;
    const boot1Row = makeEndpointRow(G1);
    const boot3Row = makeEndpointRow(G2 + 1);

    const outcome = await writeEndpointAtIncarnation({
      row: makeEndpointRow(G2),
      bootIncarnation: G2,
      observe: async () => ({available: true, row: boot1Row}),
      readback: async () => ({available: true, row: boot3Row}),
      insert: async () => {
        throw new Error('insert must not be called');
      },
      update: async () => {
        throw timeoutError;
      },
    });
    assert.equal(outcome.outcome, ENDPOINT_INCARNATION_OUTCOME.REFUSED_STALE_INCARNATION);
    assert.equal(outcome.error, null);
    assert.equal(outcome.result, null);

    let readCount = 0;
    const gateway = {
      readAuthoritativeRows: async () => {
        readCount += 1;
        return {success: true, rows: [readCount === 1 ? boot1Row : boot3Row]};
      },
      insertSystemTableRow: async () => {
        throw new Error('insert must not be called');
      },
      updateSystemTableRow: async () => {
        throw timeoutError;
      },
    };
    const owner = createRegistrationOwner(gateway);
    let staleErr = null;
    try {
      await owner.registerNodeEndpoint(NOW);
    } catch (error) {
      staleErr = error;
    }
    assert.ok(staleErr instanceof Error);
    assert.equal(isRetryableControlPlaneError(staleErr), false);

    const joinService = createResumeDecisionService();
    const decision = joinService.resolveRetryableJoinResumeDecision(
      staleErr,
      {phase: JoiningPhase.QUERYING_STATE, error: staleErr.message},
      1,
      {enabled: true, maxAttempts: 4, maxElapsedMs: 60_000},
    );
    assert.equal(decision.action, 'stop');
  });

  it('Negative 4 (Exact-incarnation withdraw/mutate on older boot-1 row): ' +
    'mutateEndpointAtIncarnation still returns REFUSED_STALE_INCARNATION', async () => {
    initEnv();
    const boot1Row = makeEndpointRow(G1);
    const outcome = await mutateEndpointAtIncarnation({
      bootIncarnation: G2,
      whereClause: {[COLUMN.ENDPOINT_ID]: ENDPOINT_ID},
      destination: {[COLUMN.STATUS]: ENDPOINT_STATUS.INACTIVE},
      write: async () => ({success: true, affectedRows: 0}),
      observe: async () => ({available: true, row: boot1Row}),
    });
    assert.equal(outcome.outcome, ENDPOINT_INCARNATION_OUTCOME.REFUSED_STALE_INCARNATION);
    assert.equal(outcome.error, null);
    assert.equal(outcome.result, null);
  });
});
