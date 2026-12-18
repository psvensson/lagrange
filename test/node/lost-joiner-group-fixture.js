import assert from 'node:assert/strict';
import path from 'node:path';
import {AddressManager} from '../../src/address/address-manager.js';
import {seedPartitionRow, seedTableRow} from '../../src/bootstrap/seed-foundation-rows.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {CDC_OPERATION} from '../../src/constants/cdc.js';
import {TABLES} from
  '../../src/constants/index.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {NodeService} from '../../src/node/node-service.js';
import {ReplicaHandler} from '../../src/node/replica-handler.js';
import {handleMaterializeRecoveryLearner, recoveryMaterializePayload} from
  '../../src/node/replica-handler-membership-recovery-decision.js';
import {PartitionService} from '../../src/partition/partition-service.js';
import {admitPartitionRaftLearner} from
  '../../src/partition/partition-service-raft-membership-administration.js';
import {COMMITTED_MEMBERSHIP_READ_PURPOSE} from
  '../../src/raft/raft-committed-membership-constants.js';
import {committedStampOfAnswer} from
  '../../src/raft/raft-committed-membership-stamp.js';
import {ReplicaOperationResponseStatus} from
  '../../src/rebalancer/replica-operation-constants.js';
import {
  PARTICIPANT_RELEASE_ACTION as ACTION,
  PARTICIPANT_RELEASE_TYPE,
} from '../../src/partition/partition-participant-transaction-cutover-constants.js';
import {formAdmittedGroup} from '../partition/partition-admitted-group-fixture.js';
import {attachPartitionReleaseOwners} from '../partition/partition-release-fixture.js';

const NODE_UUID = '550e8400-e29b-41d4-a716-446655440f19';
const ITEMS_TABLE = 'items';
const ITEMS_PARTITION = 'items-p1';
const ITEMS_SCHEMA = Object.freeze({
  tableName: ITEMS_TABLE,
  columns: [
    {name: 'id', type: 'INTEGER', primaryKey: true},
    {name: 'payload', type: 'TEXT'},
  ],
});
const memberOf = (partitionId, index) => [`${partitionId}-r${index}`, `node-${index}`];

function resetSingletons() {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  AddressManager.resetInstance();
  NodeService.resetInstance();
}

function initSingletons() {
  resetSingletons();
  ConfigurationManager.getInstance().initialize({
    node: {id: NODE_UUID},
    raft: {heartbeatIntervalMs: 20, electionTimeoutMinMs: 150, electionTimeoutMaxMs: 300},
  });
  LoggingService.getInstance().initialize({level: 'error'});
}
function buildCatalogCache(partitionId, schema) {
  const cache = new SystemTableCache();
  cache.applySystemTableChange(TABLES.TABLES, CDC_OPERATION.INSERT,
    {...seedTableRow(schema, 1), schema_definition: JSON.stringify(schema)});
  cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OPERATION.INSERT,
    {...seedPartitionRow(schema, NODE_UUID, 1), partition_id: partitionId});
  return cache;
}
async function createThreeVoterGroup({
  partitionId = ITEMS_PARTITION,
  tableName = ITEMS_TABLE,
  schema = ITEMS_SCHEMA,
} = {}) {
  const members = [1, 2, 3].map((index) => memberOf(partitionId, index));
  const group = await formAdmittedGroup({
    partitionId,
    members,
    tempPrefix: 'm19-',
    budgetMs: 12000,
    serviceOptions: {tableId: tableName, tableName, schema},
  });
  const directory = path.dirname(group.dbFileOf(members[0]));
  const owners = await attachPartitionReleaseOwners(group.services, {directory, budgetMs: 12000});
  const cleanup = [];
  const decisions = new Map();
  const ctx = {
    partitionId, tableName, schema, members, group, owners, directory, cleanup, decisions,
    leader: group.services[0],
  };
  try {
    await owners.release(partitionId);
    for (const service of group.services) {
      const list = [];
      decisions.set(service, list);
      service.onSnapshotCatchupNeeded = (decision) => list.push(decision);
    }
    return ctx;
  } catch (error) {
    await disposeGroup(ctx);
    throw error;
  }
}

async function disposeGroup(ctx) {
  while (ctx.cleanup.length > 0) {
    await Promise.resolve().then(ctx.cleanup.pop()).catch(() => undefined);
  }
  await ctx.owners?.dispose().catch(() => undefined);
  await ctx.group?.dispose().catch(() => undefined);
}

function installAppendGate(ctx, service, joiner) {
  const transport = ctx.leader.transport;
  const address = service.unifiedAddress;
  const deliver = transport.deliver.bind(transport);
  transport.deliver = async (to, payload, ...rest) => {
    const message = payload?.message;
    if (joiner.gated && to === address && message?.msgType === 3 &&
        (message.entries?.length ?? 0) > 0) {
      joiner.gateDrops += 1;
      throw new Error('gated learner append');
    }
    return deliver(to, payload, ...rest);
  };
  joiner.gated = true;
  ctx.cleanup.push(() => {
    transport.deliver = deliver;
  });
}

async function admitRecoveryJoiner(ctx, {index = 4, gate = false, host = true} = {}) {
  const member = memberOf(ctx.partitionId, index);
  const leader = ctx.leader;
  const dbPath = ctx.group.dbFileOf(member);
  const stamp = committedStampOfAnswer(await leader.raft.readCommittedMembership({
    purpose: COMMITTED_MEMBERSHIP_READ_PURPOSE.BOOTSTRAP,
  }));
  const handler = new ReplicaHandler({
    nodeId: member[1],
    ownerIncarnation: 1,
    systemTableCache: buildCatalogCache(ctx.partitionId, ctx.schema),
    cdcIntegrationService: {},
    createPartitionService: (options) => new PartitionService(options),
    messageRouter: leader.transport,
    dataDir: ctx.directory,
  });
  handler.getPartitionDbPath = () => dbPath;
  handler.registerWithRouter(leader.transport);
  ctx.cleanup.push(() => handler.unregisterFromRouter(leader.transport));
  const payload = recoveryMaterializePayload(leader, {
    targetReplicaId: member[0],
    targetNodeId: member[1],
    targetNodeBootIncarnation: 1,
    targetReplicaCreatedAt: 1,
    decisionId: `m19-${member[0]}`,
  }, null);
  const request = {...payload, bootstrapMembership: stamp};
  const materialized = await handleMaterializeRecoveryLearner(handler, request);
  assert.equal(materialized.status, ReplicaOperationResponseStatus.COMPLETED,
    `learner materialization failed: ${JSON.stringify(materialized)}`);
  const service = handler.getTrackedService(member[0]);
  const joiner = {member, dbPath, handler, request, materialized, service, gated: false,
    gateDrops: 0};
  if (gate) installAppendGate(ctx, service, joiner);
  const admission = admitPartitionRaftLearner(leader, {
    replicaIdentity: member[0],
    nodeId: member[1],
    operationId: `m19-${member[0]}`,
  });
  await admission.settled;
  ctx.cleanup.push(() => joiner.service?.shutdown());
  const inProgress = await ctx.group.waitFor(() =>
    member[0] in (leader.raft.readStatus().followerProgress || {}));
  assert.equal(inProgress, true, 'setup: leader sees admitted learner');
  if (host) ctx.owners.host(service);
  return joiner;
}
async function seedItems(leader) {
  for (const id of [1, 2, 3]) {
    const answer = await leader.executeQuery(
      `INSERT INTO ${ITEMS_TABLE} (id, payload) VALUES (?, ?)`,
      [id, `seed-${id}`],
      {entryId: `seed-${id}`},
    );
    assert.equal(answer.success, true, `setup write ${id} failed`);
  }
}

const BARRIER_PHASE = Object.freeze({
  CAPTURING: 'capturing',
  HOLDING: 'holding',
  RELEASED: 'released',
});

/**
 * Core-owned transport barrier for promoted-leader release transitions:
 * captures the last valid RESUME message (and its exact route) addressed to
 * `targetReplicaId` before leadership transfer (stale-generation evidence),
 * then — once `armHoldAfterTerm(term)` is called — holds any fresh RESUME
 * addressed to `targetReplicaId` for a higher term until `releaseHeld()`.
 * Uses only the fixture's loopback transport; introduces no production hook.
 * @param {Object} ctx - Group fixture context from createThreeVoterGroup.
 * @param {{targetReplicaId: string}} options
 * @return {Object} Barrier controller with capture, arm, await, release and deliverRaw.
 */
function installPromotedLeaderReleaseBarrier(ctx, {targetReplicaId}) {
  const transport = ctx.leader.transport;
  const origDeliver = transport.deliver.bind(transport);
  let phase = BARRIER_PHASE.CAPTURING;
  let capturedStaleResume = null;
  let capturedStaleAddress = null;
  let holdAfterTerm = null;
  let heldCount = 0;
  let restored = false;
  const heldWaiters = [];

  const releaseHeld = () => {
    phase = BARRIER_PHASE.RELEASED;
    holdAfterTerm = null;
    while (heldWaiters.length > 0) {
      heldWaiters.shift()();
    }
  };

  transport.deliver = async (to, payload, ...rest) => {
    const isTargetResume = payload?.type === PARTICIPANT_RELEASE_TYPE &&
      payload?.action === ACTION.RESUME &&
      payload.replicaId === targetReplicaId;
    if (isTargetResume) {
      if (phase === BARRIER_PHASE.CAPTURING) {
        capturedStaleResume = structuredClone(payload);
        capturedStaleAddress = to;
      } else if (phase === BARRIER_PHASE.HOLDING &&
          (payload.attempt?.term ?? 0) > holdAfterTerm) {
        heldCount += 1;
        await new Promise((resolve) => {
          heldWaiters.push(resolve);
        });
      }
    }
    return origDeliver(to, payload, ...rest);
  };

  const restore = () => {
    releaseHeld();
    if (restored) return;
    restored = true;
    transport.deliver = origDeliver;
  };
  ctx.cleanup.push(restore);

  return {
    armHoldAfterTerm(term) {
      phase = BARRIER_PHASE.HOLDING;
      holdAfterTerm = term;
    },
    getCapturedStaleResume() {
      return capturedStaleResume ? structuredClone(capturedStaleResume) : null;
    },
    getCapturedStaleAddress() {
      return capturedStaleAddress;
    },
    getHeldCount() {
      return heldCount;
    },
    deliverRaw(to, payload) {
      return origDeliver(to, payload);
    },
    releaseHeld,
  };
}

export {
  ITEMS_TABLE,
  ITEMS_PARTITION,
  ITEMS_SCHEMA,
  memberOf,
  initSingletons,
  resetSingletons,
  buildCatalogCache,
  createThreeVoterGroup,
  disposeGroup,
  admitRecoveryJoiner,
  seedItems,
  installPromotedLeaderReleaseBarrier,
};
