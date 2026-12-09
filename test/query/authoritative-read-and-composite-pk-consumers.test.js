/**
 * Regression suite for Step 03: Systemic Authoritative-Read & Composite-PK
 * Consumer Repairs (B2–B5, B7–B13, L1–L4).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';
import Database from 'better-sqlite3';

import {
  SYSTEM_TABLE_NAME,
  getSchemaByTableName,
} from '../../src/bootstrap/system-table-schemas-constants.js';
import {generateCreateTableSQL} from
  '../../src/bootstrap/system-table-schema-sql.js';
import {NodeJoiningBackfillMergeAndStatus} from
  '../../src/bootstrap/node-joining-backfill-merge-and-status.js';
import {
  CDC_OPERATIONS,
  SystemTableCache,
} from '../../src/cache/system-table-cache.js';
import {
  resolveSystemCacheRowMergeKey,
} from '../../src/cache/system-cache-key-descriptor.js';
import {CDCIntegrationService} from
  '../../src/cdc/cdc-integration-service.js';
import {executeAuthoritativeSystemTableRead} from
  '../../src/cdc/cdc-integration-service-authoritative-read-flow.js';
import {ConnectionManager} from '../../src/cli/core/connection-manager.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {
  CONFIG_ERROR_CODE,
} from '../../src/config/config-constants.js';
import {DynamicConfigService} from
  '../../src/config/dynamic-config-service.js';
import {STATE, TABLES} from '../../src/constants/index.js';
import {
  CONTROL_PLANE_AUTHORITATIVE_READ_MODE,
  CONTROL_PLANE_READ_LEADER_MODE,
} from '../../src/control-plane/control-plane-system-table-gateway-constants.js';
import {buildControlPlaneReadAuthority} from
  '../../src/control-plane/control-plane-system-table-gateway-read-contracts.js';
import {AuthoritativeControlPlaneView} from
  '../../src/control-plane/authoritative-control-plane-view.js';
import {ControlPlaneSystemTableGateway} from
  '../../src/control-plane/control-plane-system-table-gateway.js';
import {LeaseService} from '../../src/control-plane/lease-service.js';
import {LEASE_LOG_MSG} from
  '../../src/control-plane/lease-service-constants.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {LogRetentionService} from
  '../../src/logging/log-retention-service.js';
import {MIGRATION_ERROR_CODE} from
  '../../src/migration/migration-constants.js';
import {MigrationCoordinator} from
  '../../src/migration/migration-coordinator.js';
import {attachOwnStateReads} from '../migration/migration-own-state-read-double.js';
import {FailureDetector} from '../../src/node/failure-detector.js';
import {
  FAILURE_DETECTOR_ERROR_CODE,
  FAILURE_DETECTOR_SQL,
  NODE_STATUS,
} from '../../src/node/node-constants.js';
import {
  PartitionCDCGenerator,
  hasValidPartitionCdcRowPayload,
} from '../../src/partition/partition-cdc-generator.js';
import {
  extractParamDeleteData,
  extractParamInsertData,
  extractParamUpdateData,
  fetchInsertRow,
  fetchUpdatedRow,
} from '../../src/partition/partition-cdc-parameterized-sql.js';
import {
  extractDeleteDataFromSQL,
  extractInsertDataFromSQL,
  extractInsertRowsFromSQL,
  extractUpdateDataFromSQL,
} from '../../src/partition/partition-sql-parser.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {
  isAggregateOrGroupedSystemTableSelect,
  resolveConfirmEmptyExpectedUniqueKeyCount,
} from '../../src/query/sql-select-execution-helpers.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {
  COMMITTED_MEMBERSHIP_ANSWER_KIND,
} from '../../src/raft/raft-committed-membership-constants.js';
import {committedStampOfAnswer} from
  '../../src/raft/raft-committed-membership-stamp.js';
import {raftRsConfStateKey} from '../../src/raft/raft-rs-conf-state-key.js';
import {deriveRaftRsPeerId} from '../../src/raft/raft-rs-peer-identity.js';
import {
  MEMBERSHIP_PHASE,
  encodeMembershipPermit,
  messageGroupMembershipLaneKey,
} from '../../src/rebalancer/replica-operation-message-group-membership-permit.js';
import {
  retireRemovedMessageGroupSourceReplica,
} from '../../src/rebalancer/replica-operation-message-group-removal.js';
import {OperationType} from '../../src/rebalancer/replica-status.js';
import {buildDeliveryEnvelope} from
  '../../src/transport/transport-semantic-outcome.js';
import {createCommittedServeEligibilityOwner} from
  '../control-plane/serve-eligibility-test-support.js';
import {createCanonicalSystemCache} from
  '../test-helpers/canonical-system-metadata-seed.js';
import {
  executeMetaRead,
  executeMetaWrite,
} from '../../src/wasm-service/meta-write-executor.js';
import {
  ServiceDefinitionValidator,
} from '../../src/wasm-service/service-definition-validator.js';
import {
  READ_CONSISTENCY_MODE,
  WRITE_CONSISTENCY_MODE,
} from '../../src/wasm-service/wasm-service-constants.js';

const NOOP_LOGGER = Object.freeze({
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
});

function ensureSingletons() {
  const config = ConfigurationManager.getInstance();
  if (!config.isInitialized()) {
    config.initialize({node: {id: 'test-node'}});
  }
  const logging = LoggingService.getInstance();
  if (!logging.isInitialized()) {
    logging.initialize({level: 'error'});
  }
}

function buildCommittedStamp(replicas, nodeByReplica, term, index) {
  const voters = replicas.map((id) => deriveRaftRsPeerId(id));
  const identities = Object.fromEntries(
    replicas.map((id) => [deriveRaftRsPeerId(id), id]),
  );
  const nodeIds = Object.fromEntries(
    replicas.map((id) => [deriveRaftRsPeerId(id), nodeByReplica[id]]),
  );
  const answer = {
    kind: COMMITTED_MEMBERSHIP_ANSWER_KIND.COMMITTED,
    voters,
    votersOutgoing: [],
    learners: [],
    learnersNext: [],
    appliedIndex: index,
    configurationKey: raftRsConfStateKey({voters, learners: []}),
    membershipGenerationIndex: index,
    commitIndex: index,
    term,
    leaderId: replicas[replicas.length - 1],
    gateOpen: true,
    identities,
    nodeIds,
  };
  const stamp = committedStampOfAnswer(answer);
  assert.ok(stamp, 'committed stamp fixture must validate');
  return stamp;
}

function buildRemovedOperationRow(sourceReplicaId) {
  const identity = {
    operationId: 'op-b2',
    groupId: 'mg-1',
    sourceReplicaId,
    sourceNodeId: 'node-a',
    sourceCreatedAt: 100,
    sourceCreateAttemptToken: 'tok-100',
    targetReplicaId: 'mg-1-r4',
    targetPeerId: deriveRaftRsPeerId('mg-1-r4'),
    targetNodeId: 'node-b',
    targetAddress: 'node-b/message-group/mg-1-r4',
    transitionIdentity: 'tr-1',
    membershipLaneKey: messageGroupMembershipLaneKey('mg-1'),
  };
  const nodeByReplica = {
    'mg-1-r1': 'node-c',
    [sourceReplicaId]: 'node-a',
    'mg-1-r3': 'node-d',
    'mg-1-r4': 'node-b',
  };
  const voterStamp = buildCommittedStamp(
    ['mg-1-r1', sourceReplicaId, 'mg-1-r3', 'mg-1-r4'],
    nodeByReplica,
    3,
    12,
  );
  const removalStamp = buildCommittedStamp(
    ['mg-1-r1', 'mg-1-r3', 'mg-1-r4'],
    nodeByReplica,
    3,
    14,
  );
  const encodedPermit = encodeMembershipPermit({
    version: 2,
    transitionIdentity: 'tr-1',
    permitSequence: 3,
    permitStage: 'remove',
    permitState: 'committed',
    workflowOwnerNodeId: 'node-a',
    workflowOwnerFence: 'fence-1',
    membershipLeaseExpiresAt: 999999,
    proposerNodeId: 'node-a',
    proposerBootIncarnation: 1,
    destinationNodeId: 'node-b',
    destinationBootIncarnation: 1,
    replicaLifecycleIncarnation: 'inc-1',
    runtimeGeneration: 1,
    leaderTerm: 3,
    leaderConfigurationStamp: {
      configurationKey: voterStamp.configurationKey,
      membershipGenerationIndex: voterStamp.membershipGenerationIndex,
    },
    proposalIndex: removalStamp.membershipGenerationIndex,
    replicaIdentity: sourceReplicaId,
    peerId: deriveRaftRsPeerId(sourceReplicaId),
  });
  assert.ok(encodedPermit, 'membership permit fixture must encode');
  return {
    operationId: 'op-b2',
    type: OperationType.REPLACE,
    partitionId: 'mg-1',
    entityType: 'message_group',
    entityId: 'mg-1',
    sourceNodeId: 'node-a',
    sourceReplicaId,
    targetNodeId: 'node-b',
    replicaId: 'mg-1-r4',
    messageGroupMembershipIdentity: JSON.stringify(identity),
    messageGroupMembershipLaneKey: null,
    messageGroupMembershipPhase: MEMBERSHIP_PHASE.SOURCE_REMOVED,
    messageGroupMembershipObligationState: 'settled',
    messageGroupSourceLifecycleClaim: JSON.stringify({
      replicaId: sourceReplicaId,
      createdAt: 100,
      createAttemptToken: 'tok-100',
    }),
    messageGroupMembershipPermit: encodedPermit,
    messageGroupVoterStamp: JSON.stringify(voterStamp),
    messageGroupRemovalStamp: JSON.stringify(removalStamp),
  };
}

describe('B2: retireRemovedMessageGroupSourceReplica fails closed on read unavailability', () => {
  it('refuses cleanup and preserves SQLite artifacts on failed service row read', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2-fail-closed-'));
    t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}));
    const dbPath = path.join(tmpDir, 'mg-1-r2.db');
    fs.writeFileSync(dbPath, 'live-sqlite-bytes');

    const opRow = buildRemovedOperationRow('mg-1-r2');
    const repository = {
      async queryAuthoritativeOperationVisibilityObservation() {
        return {deferredOutcome: null, operation: opRow};
      },
    };
    let shutdownCalled = false;
    const sourceService = {
      replicaId: 'mg-1-r2',
      raft: {
        readCommittedMembership() {
          return {
            kind: COMMITTED_MEMBERSHIP_ANSWER_KIND.COMMITTED,
            gateOpen: true,
            voters: [deriveRaftRsPeerId('mg-1-r1'), deriveRaftRsPeerId('mg-1-r4')],
            learners: [],
          };
        },
      },
      async shutdown() {
        shutdownCalled = true;
      },
    };

    const capturedReadOptions = [];
    const failedOwner = {
      systemTableWriter: {
        async readAuthoritativeRows(_table, _sql, _params, opts) {
          capturedReadOptions.push(opts);
          return {success: false, rows: [], error: 'services leader unavailable'};
        },
      },
    };

    const firstFailure = await retireRemovedMessageGroupSourceReplica({
      repository,
      operationId: 'op-b2',
      sourceService,
      serviceRowOwner: failedOwner,
      dbPath,
      backstopMs: 50,
      pollMs: 5,
    });
    assert.equal(firstFailure.outcome, 'service_row_unavailable');
    assert.equal(firstFailure.stopped, false);
    assert.equal(firstFailure.deleted, false);
    assert.equal(shutdownCalled, false);
    assert.equal(fs.existsSync(dbPath), true);
    assert.equal(
      capturedReadOptions[0]?.authoritativeReadMode,
      CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_REQUIRED,
    );
    assert.equal(
      capturedReadOptions[0]?.leaderMode,
      CONTROL_PLANE_READ_LEADER_MODE.REQUIRED,
    );

    // Second read (after consensus exit) failing also fails closed.
    let readCall = 0;
    const secondReadFailsOwner = {
      systemTableWriter: {
        async readAuthoritativeRows() {
          readCall += 1;
          if (readCall === 1) {
            return {
              success: true,
              rows: [{
                service_id: 'mg-1-r2',
                created_at: 100,
                create_attempt_token: 'tok-100',
              }],
            };
          }
          return {success: true, rows: [], rowSetComplete: false};
        },
      },
    };
    const secondFailure = await retireRemovedMessageGroupSourceReplica({
      repository,
      operationId: 'op-b2',
      sourceService,
      serviceRowOwner: secondReadFailsOwner,
      dbPath,
      backstopMs: 50,
      pollMs: 5,
    });
    assert.equal(secondFailure.outcome, 'service_row_unavailable');
    assert.equal(shutdownCalled, false);
    assert.equal(fs.existsSync(dbPath), true);
  });
});

describe('B3: FailureDetector throws typed unavailability on failed authoritative reads', () => {
  it('rejects getNodes and handleNodeFailure instead of abandoning replica failure', async () => {
    ensureSingletons();
    let failServicesRead = false;
    let failNodesRead = true;
    const now = 500_000;
    const gateway = {
      async readAuthoritativeRows(_table, sql) {
        if (sql === FAILURE_DETECTOR_SQL.SELECT_ALL_NODES && failNodesRead) {
          return {success: false, rows: [], error: 'nodes leader unavailable'};
        }
        if (sql === FAILURE_DETECTOR_SQL.SELECT_ALL_NODES) {
          return {
            success: true,
            rows: [{
              node_id: 'node-2',
              status: NODE_STATUS.SUSPECTED,
              last_heartbeat: now - 30_000,
            }],
          };
        }
        if (failServicesRead) {
          return {success: false, rows: [], error: 'services leader unavailable'};
        }
        return {success: true, rows: [], rowSetComplete: false};
      },
      async submitMutation() {
        return {success: true, partitionResult: {affectedRows: 1}};
      },
    };
    const detector = new FailureDetector({
      nodeId: 'node-1',
      now: () => now,
      sqlQueryEngine: {
        async executeQuery() {
          return {success: true, rows: []};
        },
      },
      controlPlaneSystemTableGateway: gateway,
    });
    detector.initialize();

    await assert.rejects(
      () => detector.checkNodeHealth(),
      (err) => err.code === FAILURE_DETECTOR_ERROR_CODE.AUTHORITATIVE_READ_UNAVAILABLE,
    );

    failNodesRead = false;
    failServicesRead = true;
    let failureEventEmitted = false;
    detector.on('nodeFailure', () => {
      failureEventEmitted = true;
    });
    await assert.rejects(
      () => detector.checkNodeHealth(),
      (err) => err.code === FAILURE_DETECTOR_ERROR_CODE.AUTHORITATIVE_READ_UNAVAILABLE,
    );
    assert.equal(
      failureEventEmitted,
      false,
      'must not emit nodeFailure when replica inventory read failed',
    );
  });

  it('FailureDetector.start() handles retryable authoritative read outages without unhandledRejection', async (t) => {
    ensureSingletons();
    const rejections = [];
    const onUnhandled = (reason) => rejections.push(reason);
    process.on('unhandledRejection', onUnhandled);
    t.after(() => process.off('unhandledRejection', onUnhandled));

    const now = 500_000;
    let tickCount = 0;
    const gateway = {
      async readRows(_table, sql) {
        tickCount += 1;
        if (tickCount === 1 && sql === FAILURE_DETECTOR_SQL.SELECT_ALL_NODES) {
          return {success: false, rows: [], error: 'nodes leader unavailable'};
        }
        if (sql === FAILURE_DETECTOR_SQL.SELECT_ALL_NODES) {
          return {
            success: true,
            rows: [{
              node_id: 'node-2',
              status: NODE_STATUS.SUSPECTED,
              last_heartbeat: now - 30_000,
            }],
          };
        }
        return {success: false, rows: [], error: 'services leader unavailable'};
      },
      async submitMutation() {
        return {success: true, partitionResult: {affectedRows: 1}};
      },
    };
    const detector = new FailureDetector({
      nodeId: 'node-1',
      now: () => now,
      sqlQueryEngine: {
        async executeQuery() {
          return {success: true, rows: []};
        },
      },
      controlPlaneSystemTableGateway: gateway,
    });
    detector.initialize();
    detector.checkIntervalMs = 10;
    detector.start();
    t.after(() => detector.stop());

    await new Promise((resolve) => setTimeout(resolve, 45));
    detector.stop();
    await new Promise((resolve) => setImmediate(resolve));

    assert.ok(tickCount >= 2, 'periodic check must run across both nodes and services failures');
    assert.equal(
      rejections.length,
      0,
      'periodic authoritative read outage must never cause unhandledRejection',
    );
  });
});

describe('B4: Authoritative read stale-follower aggregate & partial IN protection', () => {
  it('routes aggregate, GROUP BY, DISTINCT, and LIMIT 0 system queries past local follower', async () => {
    const authoritativeReads = [];
    const routedSqls = [];
    const systemCache = createCanonicalSystemCache({
      tables: [{
        table_name: SYSTEM_TABLE_NAME.LOGS,
        primaryKey: 'log_id',
        active_partition_version: 1,
      }],
      partitions: [{
        partition_id: 'logs-p1',
        table_name: SYSTEM_TABLE_NAME.LOGS,
        partition_key_start: null,
        partition_key_end: null,
        partition_version: 1,
        state: 'NORMAL',
        leader_node_id: 'node-leader',
      }],
      services: [{
        service_id: 'logs-p1-r1',
        service_type: 'partition',
        partition_id: 'logs-p1',
        node_id: 'node-leader',
        raft_role: 'leader',
        address: 'node-leader/partition/logs-p1-r1',
        status: 'active',
      }],
    });
    const engine = new SQLQueryEngine({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      systemCache,
      messageRouter: {
        async deliver(_address, message) {
          routedSqls.push(message?.payload?.sql ?? message?.sql ?? 'routed');
          return buildDeliveryEnvelope({acknowledged: true}, {
            success: true,
            rows: [{c: 7}],
            changes: 0,
          });
        },
      },
      authoritativeControlPlaneView: {
        async readRows(tableName, sql, params, options) {
          authoritativeReads.push({tableName, sql, params, options});
          return {success: true, rows: [{c: 0}], rowCount: 1};
        },
      },
    });

    const bypassedQueries = [
      'SELECT COUNT(*) AS c FROM logs WHERE log_id = \'log-1\'',
      'SELECT MAX(timestamp) AS c FROM logs WHERE log_id = \'log-1\'',
      'SELECT TOTAL(timestamp) AS c FROM logs WHERE log_id = \'log-1\'',
      'SELECT DISTINCT log_id FROM logs WHERE log_id = \'log-1\'',
      'SELECT log_id FROM logs WHERE log_id = \'log-1\' GROUP BY log_id HAVING COUNT(*) > 0',
      'SELECT log_id FROM logs WHERE log_id = \'log-1\' LIMIT 0',
    ];
    for (const sql of bypassedQueries) {
      const res = await engine.executeQuery(sql);
      assert.equal(res.success, true, `routed query should succeed: ${sql}`);
    }
    assert.equal(
      authoritativeReads.length,
      0,
      'aggregates/GROUP BY/DISTINCT/LIMIT 0 must never hit local confirm-empty fast path',
    );
    assert.equal(routedSqls.length, bypassedQueries.length);
  });

  it('confirms partial multi-key IN matches from a stale local follower via owner RPC', async () => {
    let ownerRpcCalls = 0;
    const cdcService = new CDCIntegrationService({
      nodeId: 'follower-node',
      sqlQueryEngine: {
        queryExecutor: {
          async executeOnPartition() {
            ownerRpcCalls += 1;
            return {
              success: true,
              participantNodeId: 'leader-node',
              rows: [{ack_id: 'log-1'}, {ack_id: 'log-2'}],
            };
          },
          getPartitionRoutingSnapshot() {
            return {
              canonicalLeaderNodeId: 'leader-node',
              serviceRowCount: 1,
              routableServiceCount: 1,
            };
          },
        },
        async executeQuery() {
          return {success: true, rows: []};
        },
      },
      partitionServicesProvider: () => new Map([
        ['logs-p1', {
          partitionId: 'logs-p1',
          replicaId: 'logs-p1-r2',
          initialized: true,
          getRole: () => 'follower',
          async executeLocalQuery() {
            // Stale follower only has 1 of the 2 requested keys!
            return {success: true, rows: [{ack_id: 'log-1'}], rowSetComplete: true};
          },
        }],
      ]),
    });
    cdcService.initialize();

    const readAuthority = buildControlPlaneReadAuthority({
      authoritativeReadMode:
        CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_LOCAL_CONFIRM_EMPTY_WITH_OWNER_RPC,
      localReadConsistency: 'local_leader',
      replicaFallbackConsistency: 'any_replica',
    });
    const partialResult = await executeAuthoritativeSystemTableRead(
      cdcService,
      SYSTEM_TABLE_NAME.LOGS,
      'SELECT log_id AS ack_id FROM logs WHERE log_id IN (?, ?)',
      ['log-1', 'log-2'],
      {readAuthority, queryOptions: {expectedUniqueKeyCount: 2}},
    );
    assert.equal(ownerRpcCalls, 1, 'stale partial IN must confirm via owner RPC');
    assert.deepEqual(partialResult.rows, [{ack_id: 'log-1'}, {ack_id: 'log-2'}]);
  });

  it('disqualifies real SQLParser CASE/subquery/ORDER BY/BETWEEN aggregates and handles duplicate/NULL IN', async () => {
    const disqualifiedSqls = [
      'SELECT CASE WHEN COUNT(*) > 0 THEN 1 ELSE 0 END AS x FROM logs WHERE log_id = \'a\'',
      'SELECT CASE log_id WHEN \'a\' THEN MAX(timestamp) ELSE 0 END AS x ' +
        'FROM logs WHERE log_id = \'a\'',
      'SELECT (SELECT COUNT(*) FROM logs) AS x FROM logs WHERE log_id = \'a\'',
      'SELECT log_id FROM logs WHERE log_id = \'a\' ORDER BY COUNT(*)',
      'SELECT 1 BETWEEN 0 AND COUNT(*) AS x FROM logs WHERE log_id = \'a\'',
      'SELECT log_id FROM logs WHERE log_id = \'a\' AND EXISTS(SELECT 1 FROM logs)',
    ];
    for (const sql of disqualifiedSqls) {
      const ast = new SQLParser(sql).parse();
      assert.equal(
        isAggregateOrGroupedSystemTableSelect(ast),
        true,
        `expected disqualifying AST for: ${sql}`,
      );
      assert.equal(
        resolveConfirmEmptyExpectedUniqueKeyCount(SYSTEM_TABLE_NAME.LOGS, ast, ['log_id'], []),
        null,
        `must not allow confirm-empty fast path for: ${sql}`,
      );
    }

    const dupInAst = new SQLParser('SELECT log_id FROM logs WHERE log_id IN (?, ?)').parse();
    assert.equal(
      resolveConfirmEmptyExpectedUniqueKeyCount(
        SYSTEM_TABLE_NAME.LOGS, dupInAst, ['log_id'], ['a', 'a'],
      ),
      1,
    );
    const nullInAst = new SQLParser('SELECT log_id FROM logs WHERE log_id IN (?, NULL)').parse();
    assert.equal(
      resolveConfirmEmptyExpectedUniqueKeyCount(
        SYSTEM_TABLE_NAME.LOGS, nullInAst, ['log_id'], ['a'],
      ),
      null,
    );

    // MINOR-2: AuthoritativeControlPlaneView does not coalesce different expectedUniqueKeyCount.
    const startedCounts = [];
    let releaseReads = null;
    const gate = new Promise((resolve) => {
      releaseReads = resolve;
    });
    const view = new AuthoritativeControlPlaneView({
      nodeId: 'node-1',
      cdcIntegrationService: {
        async executeAuthoritativeSystemTableRead(_t, _sql, _params, opts) {
          startedCounts.push(opts?.queryOptions?.expectedUniqueKeyCount ?? null);
          await gate;
          return {success: true, rows: [], rowCount: 0, source: 'owner_rpc_lane'};
        },
      },
    });
    const readAuthority = buildControlPlaneReadAuthority({
      authoritativeReadMode:
        CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_LOCAL_CONFIRM_EMPTY_WITH_OWNER_RPC,
    });
    const p1 = view.readRows(
      SYSTEM_TABLE_NAME.LOGS,
      'SELECT log_id FROM logs WHERE log_id IN (?, ?)',
      ['a', 'b'],
      {readAuthority, queryOptions: {expectedUniqueKeyCount: 1}},
    );
    const p2 = view.readRows(
      SYSTEM_TABLE_NAME.LOGS,
      'SELECT log_id FROM logs WHERE log_id IN (?, ?)',
      ['a', 'b'],
      {readAuthority, queryOptions: {expectedUniqueKeyCount: 2}},
    );
    await new Promise((resolve) => setImmediate(resolve));
    releaseReads();
    await Promise.all([p1, p2]);
    assert.deepEqual(startedCounts, [1, 2]);
  });
});

describe('B5: LeaseService preserves leaseSkipObservations on failed nodes read', () => {
  it('does not prune skip observations or emit sweepComplete when read fails', async () => {
    ensureSingletons();
    let nowMs = 100_000;
    let failRead = false;
    const warnings = [];
    let completeCount = 0;

    const service = new LeaseService({
      nodeId: 'leader-0',
      now: () => nowMs,
      nodeLeaseOwner: {
        async disconnectNodeDueToLeaseExpiry() {
          return {success: true, partitionResult: {affectedRows: 1}};
        },
      },
      systemTableCache: {getAll: () => []},
      controlPlaneSystemTableGateway: {
        async readAuthoritativeRows() {
          if (failRead) {
            return {success: false, rows: [], error: 'nodes partition unavailable'};
          }
          return {
            success: true,
            rows: [{
              node_id: 'node-1',
              status: 'active',
              ready_lease_expires_at: 99_000,
              last_heartbeat: 98_000,
            }],
          };
        },
      },
      messageGroupServices: new Set([{isLeaderReplica: () => true}]),
      messageRouter: {getConnectionState: () => STATE.CONNECTED},
    });
    service.initialize();
    service.logger = {
      ...NOOP_LOGGER,
      warn(msg, fields) {
        warnings.push({msg, fields});
      },
    };
    service.on('sweepComplete', () => {
      completeCount += 1;
    });

    await service.sweepExpiredLeases();
    assert.equal(service.leaseSkipObservations.has('node-1'), true);
    assert.equal(completeCount, 1);

    // Failed authoritative read must preserve skip observation and skip sweepComplete.
    nowMs += 5_000;
    failRead = true;
    const failedResult = await service.sweepExpiredLeases();
    assert.deepEqual(failedResult, []);
    assert.equal(service.leaseSkipObservations.has('node-1'), true);
    assert.equal(
      service.leaseSkipObservations.get('node-1').sinceMs,
      100_000,
      'skip observation start timestamp must survive a failed read',
    );
    assert.equal(completeCount, 1);
    assert.equal(
      warnings.some((w) => w.msg === LEASE_LOG_MSG.SWEEP_NODES_READ_UNAVAILABLE),
      true,
    );
  });
});

describe('B7: Composite-PK CDC hydration across multiple rows sharing keyFields[0]', () => {
  it('hydrates exact inserted/updated rows and validates full composite PK', () => {
    const db = new Database(':memory:');
    try {
      for (const tableName of [
        SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS,
        SYSTEM_TABLE_NAME.CALL_CELL_REDUCE_SLOTS,
        SYSTEM_TABLE_NAME.MODULE_MANIFESTS,
        SYSTEM_TABLE_NAME.PACKAGE_REGISTRY_OVERRIDES,
        SYSTEM_TABLE_NAME.SCHEMA_MIGRATION_PARTITIONS,
      ]) {
        db.exec(generateCreateTableSQL(getSchemaByTableName(tableName)));
      }

      // artifact_payload_chunks: two chunks sharing payload_digest
      const chunkInsertSql =
        'INSERT INTO artifact_payload_chunks ' +
        '(payload_digest, chunk_number, chunk_digest, chunk_size, chunk_bytes_base64) ' +
        'VALUES (?, ?, ?, ?, ?)';
      db.prepare(chunkInsertSql).run('sha256-x', 0, 'cd-0', 10, 'chunk-zero');
      db.prepare(chunkInsertSql).run('sha256-x', 1, 'cd-1', 9, 'chunk-one');

      const hydratedRows = extractInsertRowsFromSQL(
        chunkInsertSql,
        ['sha256-x', 1, 'cd-1', 9, 'chunk-one'],
        SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS,
        db,
        NOOP_LOGGER,
      );
      assert.equal(hydratedRows.length, 1);
      assert.equal(hydratedRows[0].chunk_number, 1);
      assert.equal(hydratedRows[0].chunk_bytes_base64, 'chunk-one');

      const paramChunk = extractParamInsertData({
        sql: chunkInsertSql,
        params: ['sha256-x', 1, 'cd-1', 9, 'chunk-one'],
        tableName: SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS,
        db,
        logger: NOOP_LOGGER,
        fetchInsertRow: (tableName, keyColumn, keyValue, extractedRow) =>
          fetchInsertRow({
            tableName,
            keyColumn,
            keyValue,
            extractedRow,
            db,
            logger: NOOP_LOGGER,
          }),
      });
      assert.equal(paramChunk.chunk_number, 1);
      assert.equal(paramChunk.chunk_bytes_base64, 'chunk-one');

      // schema_migration_partitions: literal INSERT + literal UPDATE with CAS guard
      db.prepare(
        'INSERT INTO schema_migration_partitions ' +
        '(migration_id, partition_id, status, retry_count, updated_at) ' +
        'VALUES (\'mig-1\', \'p1\', \'running\', 0, 10)',
      ).run();
      db.prepare(
        'INSERT INTO schema_migration_partitions ' +
        '(migration_id, partition_id, status, retry_count, updated_at) ' +
        'VALUES (\'mig-1\', \'p2\', \'running\', 0, 11)',
      ).run();
      const litInserted = extractInsertDataFromSQL(
        'INSERT INTO schema_migration_partitions ' +
        '(migration_id, partition_id, status, retry_count, updated_at) ' +
        'VALUES (\'mig-1\', \'p2\', \'running\', 0, 11)',
        SYSTEM_TABLE_NAME.SCHEMA_MIGRATION_PARTITIONS,
        db,
        NOOP_LOGGER,
      );
      assert.equal(litInserted.partition_id, 'p2');

      db.prepare(
        'UPDATE schema_migration_partitions SET status = \'completed\', updated_at = 22 ' +
        'WHERE migration_id = \'mig-1\' AND partition_id = \'p2\' AND status = \'running\'',
      ).run();
      const litUpdated = extractUpdateDataFromSQL(
        'UPDATE schema_migration_partitions SET status = \'completed\', updated_at = 22 ' +
        'WHERE migration_id = \'mig-1\' AND partition_id = \'p2\' AND status = \'running\'',
        SYSTEM_TABLE_NAME.SCHEMA_MIGRATION_PARTITIONS,
        db,
        NOOP_LOGGER,
      );
      assert.equal(litUpdated.partition_id, 'p2');
      assert.equal(litUpdated.status, 'completed');

      // Literal DELETE extracts all composite PK columns
      const litDeleted = extractDeleteDataFromSQL(
        'DELETE FROM artifact_payload_chunks ' +
        'WHERE payload_digest = \'sha256-x\' AND chunk_number = 1',
        NOOP_LOGGER,
        db,
      );
      assert.deepEqual(litDeleted, {payload_digest: 'sha256-x', chunk_number: 1});

      // call_cell_reduce_slots + module_manifests via PartitionCDCGenerator.buildEvents
      const slotInsertSql =
        'INSERT INTO call_cell_reduce_slots ' +
        '(invocation_id, slot_id, replica_id, lease_expires_at, partial_json, computed_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?)';
      db.prepare(slotInsertSql).run('inv-1', 'slot-0', 'r1', 1000, '{"n":0}', 1);
      db.prepare(slotInsertSql).run('inv-1', 'slot-1', 'r1', 2000, '{"n":1}', 2);

      const generator = new PartitionCDCGenerator({
        partitionId: 'call_cell_reduce_slots-p1',
        replicaId: 'r1',
        tableName: SYSTEM_TABLE_NAME.CALL_CELL_REDUCE_SLOTS,
        db,
        logger: NOOP_LOGGER,
      });
      const built = generator.buildEvents({
        type: 'QUERY',
        sql: slotInsertSql,
        params: ['inv-1', 'slot-1', 'r1', 2000, '{"n":1}', 2],
        timestamp: '100-0-n1',
      });
      assert.equal(built.state, 'built');
      assert.equal(built.cdcEvent.data.slot_id, 'slot-1');
      assert.equal(built.cdcEvent.data.partial_json, '{"n":1}');

      // Parameterized UPDATE with CAS non-literal SET expression hydrates live retry_count=1
      const casUpdateSql =
        'UPDATE schema_migration_partitions ' +
        'SET retry_count = retry_count + 1, status = ? ' +
        'WHERE migration_id = ? AND partition_id = ? AND retry_count = ?';
      db.prepare(casUpdateSql).run('retrying', 'mig-1', 'p2', 0);
      const casUpdated = extractParamUpdateData({
        sql: casUpdateSql,
        params: ['retrying', 'mig-1', 'p2', 0],
        tableName: SYSTEM_TABLE_NAME.SCHEMA_MIGRATION_PARTITIONS,
        db,
        logger: NOOP_LOGGER,
        fetchUpdatedRow: (tableName, whereClause) =>
          fetchUpdatedRow({tableName, whereClause, db, logger: NOOP_LOGGER}),
      });
      assert.equal(casUpdated.partition_id, 'p2');
      assert.equal(casUpdated.status, 'retrying');
      assert.equal(casUpdated.retry_count, 1);

      // Parameterized UPDATE with quoted identifiers + falsy chunk_number = 0
      const quotedChunkUpdateSql =
        'UPDATE artifact_payload_chunks SET "chunk_bytes_base64" = ? ' +
        'WHERE "payload_digest" = ? AND "chunk_number" = ?';
      db.prepare(quotedChunkUpdateSql).run('chunk-zero-updated', 'sha256-x', 0);
      const quotedUpdated = extractParamUpdateData({
        sql: quotedChunkUpdateSql,
        params: ['chunk-zero-updated', 'sha256-x', 0],
        tableName: SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS,
        db,
        logger: NOOP_LOGGER,
        fetchUpdatedRow: (tableName, whereClause) =>
          fetchUpdatedRow({tableName, whereClause, db, logger: NOOP_LOGGER}),
      });
      assert.equal(quotedUpdated.chunk_number, 0);
      assert.equal(quotedUpdated.chunk_bytes_base64, 'chunk-zero-updated');

      // Partial composite-PK parameterized UPDATE fails closed (never emits chunk 0)
      const partialUpdateRes = extractParamUpdateData({
        sql: 'UPDATE artifact_payload_chunks SET chunk_size = ? WHERE payload_digest = ?',
        params: [42, 'sha256-x'],
        tableName: SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS,
        db,
        logger: NOOP_LOGGER,
        fetchUpdatedRow: (tableName, whereClause) =>
          fetchUpdatedRow({tableName, whereClause, db, logger: NOOP_LOGGER}),
      });
      assert.deepEqual(partialUpdateRes, {});
      assert.equal(
        fetchUpdatedRow({
          tableName: SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS,
          whereClause: {payload_digest: 'sha256-x'},
          db,
          logger: NOOP_LOGGER,
        }),
        null,
      );

      // package_registry_overrides + module_manifests: parameterized INSERT/UPDATE/DELETE
      const overrideInsertSql =
        'INSERT INTO package_registry_overrides ' +
        '(namespace, name, registry_url, policy_metadata, created_at, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?)';
      db.prepare(overrideInsertSql).run('acme', 'pkg-a', 'https://a', '{}', 1, 1);
      db.prepare(overrideInsertSql).run('acme', 'pkg-b', 'https://b', '{}', 2, 2);
      const overrideHydrated = extractParamInsertData({
        sql: overrideInsertSql,
        params: ['acme', 'pkg-b', 'https://b', '{}', 2, 2],
        tableName: SYSTEM_TABLE_NAME.PACKAGE_REGISTRY_OVERRIDES,
        db,
        logger: NOOP_LOGGER,
        fetchInsertRow: (tableName, keyColumn, keyValue, extractedRow) =>
          fetchInsertRow({
            tableName, keyColumn, keyValue, extractedRow, db, logger: NOOP_LOGGER,
          }),
      });
      assert.equal(overrideHydrated.name, 'pkg-b');
      assert.equal(overrideHydrated.registry_url, 'https://b');

      const overrideDel = extractParamDeleteData({
        sql: 'DELETE FROM package_registry_overrides WHERE "namespace" = ? AND "name" = ?',
        params: ['acme', 'pkg-b'],
        tableName: SYSTEM_TABLE_NAME.PACKAGE_REGISTRY_OVERRIDES,
        db,
        logger: NOOP_LOGGER,
      });
      assert.deepEqual(overrideDel, {namespace: 'acme', name: 'pkg-b'});

      const manifestInsertSql =
        'INSERT INTO module_manifests ' +
        '(namespace, name, version, digest, run_export, exports, ' +
        'dependencies, capabilities, created_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)';
      db.prepare(manifestInsertSql).run(
        'acme', 'pkg', '1.0.0', 'd1', 'run', '[]', '[]', '[]', 10,
      );
      db.prepare(manifestInsertSql).run(
        'acme', 'pkg', '2.0.0', 'd2', 'run', '[]', '[]', '[]', 20,
      );
      const manifestHydrated = extractParamInsertData({
        sql: manifestInsertSql,
        params: ['acme', 'pkg', '2.0.0', 'd2', 'run', '[]', '[]', '[]', 20],
        tableName: SYSTEM_TABLE_NAME.MODULE_MANIFESTS,
        db,
        logger: NOOP_LOGGER,
        fetchInsertRow: (tableName, keyColumn, keyValue, extractedRow) =>
          fetchInsertRow({
            tableName, keyColumn, keyValue, extractedRow, db, logger: NOOP_LOGGER,
          }),
      });
      assert.equal(manifestHydrated.version, '2.0.0');
      assert.equal(manifestHydrated.digest, 'd2');

      // Full composite-PK validation refuses partial keys and accepts integer 0
      assert.equal(
        hasValidPartitionCdcRowPayload(SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS, {
          payload_digest: 'sha256-x',
        }),
        false,
      );
      assert.equal(
        hasValidPartitionCdcRowPayload(SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS, {
          payload_digest: 'sha256-x',
          chunk_number: 0,
        }),
        true,
      );
      assert.equal(
        hasValidPartitionCdcRowPayload(SYSTEM_TABLE_NAME.MODULE_MANIFESTS, {
          namespace: 'acme',
          name: 'pkg',
        }),
        false,
      );
      assert.equal(
        hasValidPartitionCdcRowPayload(SYSTEM_TABLE_NAME.MODULE_MANIFESTS, {
          namespace: 'acme',
          name: 'pkg',
          version: '1.0.0',
        }),
        true,
      );
    } finally {
      db.close();
    }
  });
});

describe('B8–B13: Fail-closed metadata readers & canonical CLI key resolution', () => {
  it('B8: MigrationCoordinator surfaces typed unavailability on failed reads', async () => {
    const unreachableSqlCore = {
      async executeQuery() {
        return {success: false, error: 'leader unreachable', errorCode: 'NOT_LEADER'};
      },
    };
    attachOwnStateReads(unreachableSqlCore);
    const coordinator = new MigrationCoordinator({
      sqlCore: unreachableSqlCore,
      systemTableCache: new SystemTableCache(),
      logger: NOOP_LOGGER,
    });
    const isUnavailable = (err) => err.code === MIGRATION_ERROR_CODE.STORAGE_UNAVAILABLE;
    await assert.rejects(() => coordinator.resolveTableMetadata('users'), isUnavailable);
    await assert.rejects(() => coordinator.getMigrationById('m1'), isUnavailable);
    await assert.rejects(() => coordinator.getPartitionMigrationRows('m1'), isUnavailable);
    await assert.rejects(() => coordinator.recoverMigrations(), isUnavailable);

    // initiateMigration()'s committed partitions read, after a claimed and
    // bound admission, must also fail closed
    const startFailCoord = new MigrationCoordinator({
      sqlCore: {
        getControlPlaneSystemTableGateway: () => ({
          updateSystemTableRow: async () => ({success: true, affectedRows: 1}),
        }),
        async executeQuery(sql) {
          if (sql.includes('FROM partitions')) {
            return {success: false, error: 'partitions leader unavailable'};
          }
          if (sql.startsWith('INSERT') || sql.startsWith('UPDATE')) {
            return {success: true, affectedRows: 1, rows: []};
          }
          if (sql.includes('FROM tables')) {
            return {
              success: true,
              rows: [{
                table_id: 't1',
                table_name: 'users',
                schema_definition: '{"columns":[{"name":"id","type":"TEXT","primaryKey":true}]}',
              }],
            };
          }
          return {success: true, rows: []};
        },
      },
      systemTableCache: new SystemTableCache(),
      logger: NOOP_LOGGER,
    });
    await assert.rejects(
      () => startFailCoord.initiateMigration('users', {
        migrationType: 'add_column',
        columnName: 'extra',
        columnDefinition: {type: 'TEXT'},
      }),
      isUnavailable,
    );
  });

  it('B9: executeMetaWrite and executeMetaRead propagate engine failure', async () => {
    const failingEngine = {
      async executeQuery() {
        return {success: false, error: 'not leader', errorCode: 'NOT_LEADER'};
      },
    };
    const writeRes = await executeMetaWrite(failingEngine, {
      success: true,
      sql: 'INSERT INTO module_manifests VALUES (?)',
      params: ['x'],
    });
    assert.equal(writeRes.success, false);
    assert.equal(writeRes.error, 'not leader');
    assert.equal(writeRes.errorCode, 'NOT_LEADER');

    const readRes = await executeMetaRead(failingEngine, {
      success: true,
      sql: 'SELECT * FROM module_manifests',
      params: [],
    });
    assert.equal(readRes.success, false);
    assert.equal(readRes.error, 'not leader');
    assert.equal(readRes.errorCode, 'NOT_LEADER');
  });

  it('B10: DynamicConfigService throws typed unavailability instead of falling back', async () => {
    const failingGateway = {
      async readRows() {
        return {success: false, rows: [], error: 'config leader unavailable'};
      },
      async submitMutation() {
        throw new Error('must not reach mutation when pre-read fails');
      },
    };
    const service = new DynamicConfigService({
      nodeId: 'node-1',
      controlPlaneSystemTableGateway: failingGateway,
    });
    await service.initialize();

    await assert.rejects(
      () => service.getAll(),
      (err) => err.code === CONFIG_ERROR_CODE.READ_UNAVAILABLE,
    );
    await assert.rejects(
      () => service.getConfigFromTable('logging.level'),
      (err) => err.code === CONFIG_ERROR_CODE.READ_UNAVAILABLE,
    );
    await assert.rejects(
      () => service.set('logging.level', 'warn', 'admin'),
      (err) => err.code === CONFIG_ERROR_CODE.READ_UNAVAILABLE,
    );

    const incompleteGateway = {
      async readRows() {
        return {success: true, rows: [], rowSetComplete: false};
      },
    };
    const incompleteService = new DynamicConfigService({
      nodeId: 'node-1',
      controlPlaneSystemTableGateway: incompleteGateway,
    });
    await incompleteService.initialize();
    await assert.rejects(
      () => incompleteService.getAll(),
      (err) => err.code === CONFIG_ERROR_CODE.READ_UNAVAILABLE,
    );
    await assert.rejects(
      () => incompleteService.getConfigFromTable('logging.level'),
      (err) => err.code === CONFIG_ERROR_CODE.READ_UNAVAILABLE,
    );
  });

  it('B11: ServiceDefinitionValidator distinguishes read unavailability from not-found', async () => {
    const validator = new ServiceDefinitionValidator({
      sqlQueryEngine: {
        async executeQuery() {
          return {success: false, rows: [], error: 'code partition unavailable'};
        },
      },
    });
    const sampleDef = {
      serviceId: 'svc-1',
      serviceName: 'test-svc',
      handlerFunctionId: 'fn-1',
      readConsistency: READ_CONSISTENCY_MODE.STRONG,
      writeConsistency: WRITE_CONSISTENCY_MODE.STRONG,
      replicaCount: 3,
    };
    await assert.rejects(
      () => validator.validate(sampleDef),
      (err) => err.code === 'WASM_SERVICE_HANDLER_LOOKUP_UNAVAILABLE' && err.retryable === true,
    );
    const incompleteValidator = new ServiceDefinitionValidator({sqlQueryEngine: null});
    incompleteValidator.controlPlaneSystemTableGateway = {
      async readRows() {
        return {success: true, rows: [], rowSetComplete: false};
      },
    };
    await assert.rejects(
      () => incompleteValidator.validate(sampleDef),
      (err) => err.code === 'WASM_SERVICE_HANDLER_LOOKUP_UNAVAILABLE' && err.retryable === true,
    );

    // Local follower fallback read (rowSetComplete=false only due to non-leader witness) stays usable
    const followerValidator = new ServiceDefinitionValidator({sqlQueryEngine: null});
    followerValidator.controlPlaneSystemTableGateway = {
      async readRows() {
        return {
          success: true,
          rows: [{function_id: 'fn-1'}],
          rowSetComplete: false,
          localReplicaFallbackHit: true,
        };
      },
    };
    const followerRes = await followerValidator.validate(sampleDef);
    assert.equal(followerRes.valid, true);
  });

  it('B12: LogRetentionService fails closed on failed SELECT/DELETE and honors affectedRows=0', async () => {
    ensureSingletons();
    const failSelect = new LogRetentionService({
      isLogsLeader: () => true,
      sqlQueryEngine: {
        async executeQuery() {
          return {success: false, error: 'logs select failed'};
        },
      },
    });
    failSelect.initialize();
    await assert.rejects(
      () => failSelect.runCleanup(),
      (err) => err.code === 'LOG_RETENTION_SELECT_FAILED',
    );

    const failDelete = new LogRetentionService({
      isLogsLeader: () => true,
      sqlQueryEngine: {
        async executeQuery(sql) {
          if (sql.includes('SELECT')) return {success: true, results: [{log_id: 'l1'}]};
          return {success: false, error: 'logs delete failed'};
        },
      },
    });
    failDelete.initialize();
    await assert.rejects(
      () => failDelete.runCleanup(),
      (err) => err.code === 'LOG_RETENTION_DELETE_FAILED',
    );

    const zeroAffected = new LogRetentionService({
      isLogsLeader: () => true,
      sqlQueryEngine: {
        async executeQuery(sql) {
          if (sql.includes('SELECT')) return {success: true, results: [{log_id: 'l1'}]};
          return {success: true, affectedRows: 0};
        },
      },
    });
    zeroAffected.initialize();
    const zeroResult = await zeroAffected.runCleanup();
    assert.equal(zeroResult.deleted, 0);
  });

  it('B13: ConnectionManager uses canonical descriptor without stale map or id fallback', () => {
    const manager = new ConnectionManager();
    assert.equal(manager.getPrimaryKeyField('config'), 'config_key');
    assert.equal(manager.getPrimaryKeyField('unknown_custom_table'), null);

    const received = [];
    manager.onCDCEvent = (event) => received.push(event);
    manager.handleMessage(JSON.stringify({
      type: 'cdc_event',
      table: SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS,
      operation: 'insert',
      record: {payload_digest: 'sha256-a', chunk_number: 2},
      timestamp: 10,
    }));
    manager.handleMessage(JSON.stringify({
      type: 'cdc_event',
      table: 'unknown_custom_table',
      operation: 'insert',
      record: {id: 'legacy-1'},
      timestamp: 11,
    }));
    assert.equal(received[0].key, JSON.stringify(['sha256-a', 2]));
    assert.equal(received[1].key, undefined);
  });
});

describe('L1–L4: Composite-PK preservation & legacy id fallback removal', () => {
  it('L1: mergeBackfillRowSets preserves distinct composite-PK rows', () => {
    const merged = NodeJoiningBackfillMergeAndStatus.prototype.mergeBackfillRowSets(
      SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS,
      [
        [{payload_digest: 'sha256-a', chunk_number: 0, chunk_bytes_base64: 'aa'}],
        [{payload_digest: 'sha256-a', chunk_number: 1, chunk_bytes_base64: 'bb'}],
      ],
    );
    assert.equal(merged.length, 2);
  });

  it('L2 & L4: SystemTableCache, absence sweep, and gateway reconciliation handle composite PKs and reject legacy id', async () => {
    const cache = new SystemTableCache();
    const chunk0 = {payload_digest: 'sha256-a', chunk_number: 0, chunk_bytes_base64: 'aa'};
    const chunk1 = {payload_digest: 'sha256-a', chunk_number: 1, chunk_bytes_base64: 'bb'};

    cache.applySystemTableChange(
      SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS, CDC_OPERATIONS.INSERT, chunk0,
    );
    cache.applySystemTableChange(
      SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS, CDC_OPERATIONS.INSERT, chunk1,
    );
    assert.equal(cache.count(SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS), 2);
    assert.deepEqual(
      cache.get(
        SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS,
        resolveSystemCacheRowMergeKey(SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS, chunk1),
      ),
      chunk1,
    );

    const sweep = cache.reconcileAgainstAuthoritativeTruth({
      [SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS]: [chunk0],
    });
    assert.equal(sweep.removed.length, 1);
    assert.equal(cache.count(SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS), 1);

    const gatewayCache = new SystemTableCache();
    const gateway = new ControlPlaneSystemTableGateway({
      nodeId: 'node-1',
      systemTableCache: gatewayCache,
    });
    const reconciled = await gateway.reconcileAuthoritativeCacheRows(
      SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS,
      [chunk0, chunk1],
      {cacheMutationTarget: gatewayCache, systemTableCache: gatewayCache},
    );
    assert.equal(reconciled.success, true);
    assert.equal(gatewayCache.count(SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS), 2);

    const pruned = await gateway.reconcileAuthoritativeCacheRows(
      SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS,
      [chunk0],
      {
        cacheMutationTarget: gatewayCache,
        systemTableCache: gatewayCache,
        deleteMissing: true,
      },
    );
    assert.equal(pruned.success, true);
    assert.equal(gatewayCache.count(SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS), 1);

    // Legacy {id: ...} without declared primary key must not be indexed on nodes.
    const legacyNodes = await gateway.reconcileAuthoritativeCacheRows(
      TABLES.NODES,
      [{id: 'legacy-node-1', status: 'active'}],
      {cacheMutationTarget: gatewayCache, systemTableCache: gatewayCache},
    );
    assert.equal(legacyNodes.mutationCount, 0);
    assert.equal(gatewayCache.count(TABLES.NODES), 0);
  });

  it('L3: CDC mutation helpers support composite PKs (including 0), reject missing PKs & legacy id fallback, and scope zero-row deletion reconcile', async () => {
    ensureSingletons();
    const executed = [];
    let nextAffectedRows = 1;
    const cdc = new CDCIntegrationService({
      nodeId: 'node-1',
      sqlQueryEngine: {
        async executeQuery(sql, params = []) {
          executed.push({sql, params});
          return {
            success: true,
            rows: [],
            affectedRows: nextAffectedRows,
            originHlc: '100-0-node-1',
          };
        },
      },
    });
    cdc.initialize();

    const chunkTable = SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS;
    const chunkZeroKey = JSON.stringify(['sha256-a', 0]);
    const chunkRow = (chunkNumber, bytes = 'aa') => ({
      payload_digest: 'sha256-a',
      chunk_number: chunkNumber,
      chunk_digest: `cd-${chunkNumber}`,
      chunk_size: 2,
      chunk_bytes_base64: bytes,
    });

    // Full composite-PK support across all 5 CDC mutation helpers, preserving chunk_number = 0
    const insertRes = await cdc.insertSystemTableRow(chunkTable, chunkRow(0));
    assert.equal(insertRes.success, true);
    assert.equal(insertRes.data.chunk_number, 0);
    assert.equal(insertRes.position.key, chunkZeroKey);

    const updateRes = await cdc.updateSystemTableRow(
      chunkTable, {payload_digest: 'sha256-a', chunk_number: 0}, {chunk_bytes_base64: 'bb'},
    );
    assert.equal(updateRes.success, true);
    assert.equal(updateRes.position.key, chunkZeroKey);
    assert.deepEqual(executed[executed.length - 1].params, ['bb', 'sha256-a', 0]);

    const deleteRes = await cdc.deleteSystemTableRow(
      chunkTable, {payload_digest: 'sha256-a', chunk_number: 0},
    );
    assert.equal(deleteRes.success, true);
    assert.equal(deleteRes.id, chunkZeroKey);
    assert.equal(deleteRes.position.key, chunkZeroKey);
    assert.deepEqual(executed[executed.length - 1].params, ['sha256-a', 0]);

    const upsertRes = await cdc.upsertSystemTableRow(chunkTable, chunkRow(0, 'cc'));
    assert.equal(upsertRes.success, true);
    assert.equal(upsertRes.data.chunk_number, 0);
    assert.equal(upsertRes.position.key, chunkZeroKey);

    const batchRes = await cdc.upsertSystemTableRows(
      chunkTable, [chunkRow(0, 'c0'), chunkRow(1, 'c1')],
    );
    assert.equal(batchRes.success, true);
    assert.equal(batchRes.rows.length, 2);
    assert.equal(batchRes.rows[0].chunk_number, 0);
    assert.equal(batchRes.position.key, chunkZeroKey);

    // Zero-row deletion reconciliation fires on pure composite-PK deletes only
    const repairs = [];
    cdc.repairCacheVisibilityHole = async (...args) => {
      repairs.push(args);
      return {};
    };
    nextAffectedRows = 0;

    const conditionalZeroDel = await cdc.deleteSystemTableRow(
      chunkTable, {payload_digest: 'sha256-a', chunk_number: 0, chunk_size: 2},
    );
    assert.equal(conditionalZeroDel.position, null);
    assert.equal(repairs.length, 0);

    const pureZeroDel = await cdc.deleteSystemTableRow(
      chunkTable, {payload_digest: 'sha256-a', chunk_number: 0},
    );
    assert.equal(pureZeroDel.position, null);
    assert.deepEqual(repairs, [
      [chunkTable, chunkZeroKey, false, {payload_digest: 'sha256-a', chunk_number: 0}],
    ]);

    // Fail-closed refusal on legacy id fallback and missing/null/empty composite PK columns
    await assert.rejects(
      () => cdc.updateSystemTableRow(TABLES.NODES, {id: 'node-1'}, {status: 'failed'}),
      /UPDATE requires primary key \(node_id\) in whereClause/,
    );
    await assert.rejects(
      () => cdc.deleteSystemTableRow(TABLES.NODES, {id: 'node-1'}),
      /DELETE requires primary key \(node_id\) in whereClause/,
    );
    await assert.rejects(
      () => cdc.upsertSystemTableRow(TABLES.NODES, {id: 'node-1', status: 'active'}),
      /UPSERT requires primary key \(node_id\) in data/,
    );
    assert.throws(
      () => cdc.prepareInsertData(chunkTable, {payload_digest: 'sha256-a'}),
      /INSERT requires primary key \(chunk_number\) in data/,
    );
    await assert.rejects(
      () => cdc.insertSystemTableRow(chunkTable, chunkRow(null)),
      /INSERT requires primary key \(chunk_number\) in data/,
    );
    await assert.rejects(
      () => cdc.insertSystemTableRow(chunkTable, {...chunkRow(0), payload_digest: ''}),
      /INSERT requires primary key \(payload_digest\) in data/,
    );
    await assert.rejects(
      () => cdc.updateSystemTableRow(
        chunkTable, {payload_digest: 'sha256-a', id: 'legacy'}, {chunk_bytes_base64: 'bb'},
      ),
      /UPDATE requires primary key \(chunk_number\) in whereClause/,
    );
    await assert.rejects(
      () => cdc.deleteSystemTableRow(chunkTable, {payload_digest: 'sha256-a', id: 'legacy'}),
      /DELETE requires primary key \(chunk_number\) in whereClause/,
    );
    await assert.rejects(
      () => cdc.upsertSystemTableRow(chunkTable, {
        payload_digest: 'sha256-a', chunk_bytes_base64: 'aa',
      }),
      /UPSERT requires primary key \(chunk_number\) in data/,
    );
    await assert.rejects(
      () => cdc.upsertSystemTableRows(chunkTable, [chunkRow(0, 'c0'), chunkRow(null, 'c1')]),
      /UPSERT requires primary key \(chunk_number\) in data/,
    );
  });
});
