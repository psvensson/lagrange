// Actual Raft election, query route, coordinator and placement apply. The
// ledger has a controllable consensus port. The split case seeds the prior
// placement on the majority as in the original residual witness.
import {OWNER_FACT_UNAVAILABLE_REASON} from
  '../../src/control-plane/control-plane-owner-fact-read-contract.js';
import {WORKFLOW_STEP} from '../../src/constants/workflow.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-operation-progress.js';
import {PLACEMENT_REFUSAL} from '../../src/rebalancer/replica-placement-owner-constants.js';
import {PLACEMENT_ADMISSION_ERROR, PLACEMENT_RESULT_FIELD} from
  '../../src/partition/partition-placement-admission-constants.js';
import {test} from '../../src/test-helpers/tap.js';
import {createPortAllocator} from '../../src/test-helpers/port-allocator.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {turnChainValue} from '../../src/raft/raft-rs-turn-answer.js';
import {REBALANCE_COORDINATOR_SHARED} from
  '../../src/rebalancer/rebalance-coordinator-shared.js';
import {STORAGE_ADMISSION_DECISION_TYPE} from
  '../../src/rebalancer/storage-admission-constants.js';
import {
  NODE, RUNTIME_SERVICE_ID, buildPlannerAddRequest, buildRuntimeOccupantRow,
  initializeGuardEnvironment,
  openPlannerHost, openServicesWorld, refusalOf, resetGuardEnvironment,
} from './topology-guard-inventory-authority-fixture.js';

const PORTS = createPortAllocator(import.meta.url);
const CASE_TIMEOUT_MS = 120000;
const MAJORITY_TICK_LIMIT = 256;
const {TOPOLOGY_GUARD_REASON} = REBALANCE_COORDINATOR_SHARED;

async function start(t) {
  initializeGuardEnvironment();
  t.teardown(resetGuardEnvironment);
  const world = await openServicesWorld({leaderNodeId: NODE.PEER_A, ports: PORTS});
  t.teardown(() => world.close());
  await world.settleLeader(NODE.PEER_A);
  return world;
}

// Advance the connected majority before the isolated leader expires its
// quorum contact. Never force a role or wait out check_quorum.
async function electSuccessor(world) {
  const members = [NODE.PLANNER, NODE.PEER_B].map((id) => world.replicaOn(id));
  world.cutOffFromConsensus(NODE.PEER_A);
  for (let tick = 0; tick < MAJORITY_TICK_LIMIT; tick++) {
    if (members.some(({raft}) => raft.readStatus().role === RAFT_ROLE.LEADER)) break;
    for (const {raft} of members) {
      await turnChainValue(raft.tick());
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  const elected = await world.awaitLeaderOtherThan(NODE.PEER_A);
  if (elected === NODE.PLANNER) await world.transferLeadership(elected, NODE.PEER_B);
  await world.settleLeader(NODE.PEER_B);
}

test('a deposed SERVICES leader still answering the planner cannot admit a duplicate ADD',
  {timeout: CASE_TIMEOUT_MS}, async (t) => {
    const world = await start(t);
    const old = world.replicaOn(NODE.PEER_A);
    const term = old.raft.readStatus().term;
    await electSuccessor(world);
    world.seedRowOnNodes([NODE.PLANNER, NODE.PEER_B],
      buildRuntimeOccupantRow(NODE.PLANNER, Date.now()));
    const host = await openPlannerHost(t, world, {publishedLeaderNodeId: NODE.PEER_A});
    const next = world.replicaOn(NODE.PEER_B);
    t.ok(next.raft.readStatus().term > term, 'the majority elected a newer leader');
    t.equal(world.replicaOn(NODE.PLANNER).raft.readStatus().leaderId, next.replicaId);
    t.equal(old.raft.readStatus().role, RAFT_ROLE.LEADER, 'old leader still serves');
    const result = await host.createAdd();
    const refusal = refusalOf(result.error);
    const replies = result.hops.filter(({nodeId}) => nodeId === NODE.PEER_A);
    t.comment(JSON.stringify({refusal, replies: replies.map(({answer}) =>
      [answer?.success, answer?.readAuthorityWitness?.term, answer?.failureCode]),
    ledger: host.ledgerRows().map((row) => row.replica_id)}));
    t.ok(replies.some(({answer}) => answer?.success &&
      answer.readAuthorityWitness?.term === term), 'stale planning answer reached coordinator');
    t.equal(refusal?.decisionType, STORAGE_ADMISSION_DECISION_TYPE.DEFERRED);
    t.ok(result.servicesReads.some(({options}) => options.quorumRead),
      'the guard demanded a quorum after the stale answer');
    t.type(refusal?.authoritativeReasonCode, 'string', 'typed authority refusal');
    t.same(host.ledgerRows(), [], 'no duplicate operation');
  });

test('an occupied target invalidates a prior successful plan even with budget checks off',
  {timeout: CASE_TIMEOUT_MS}, async (t) => {
    const world = await start(t);
    const host = await openPlannerHost(t, world);
    const move = buildPlannerAddRequest();
    await host.coordinator.ensureCreateTopologyGuardAllowed({
      ...move, move, normalizedMoveType: move.type,
    });
    t.equal(host.ledgerRows().length, 0, 'the planning guard passed without persisting');
    await world.writeRowThroughLeader(NODE.PEER_A,
      buildRuntimeOccupantRow(NODE.PLANNER, Date.now()), 'runtime-add-between-plan-and-create');
    const result = await host.createAdd({...move, enforceConcurrentOperationBudget: false,
      operationCreationAdmission: Object.freeze({allowed: true})});
    t.equal(refusalOf(result.error)?.reason, TOPOLOGY_GUARD_REASON.TARGET_NODE_ALREADY_OCCUPIED);
    t.same(host.ledgerRows(), [], 'the stale plan admitted nothing');
  });

test('current quorum can admit exactly one ADD on an empty target',
  {timeout: CASE_TIMEOUT_MS}, async (t) => {
    const world = await start(t);
    const host = await openPlannerHost(t, world);
    const result = await host.createAdd();
    t.error(result.error);
    const fresh = result.servicesReads.find(({options}) => options.quorumRead);
    t.equal(fresh?.result.readAuthorityWitness?.linearizable, true, 'quorum reached');
    t.equal(fresh.options.deadlineMs, fresh.options.timeoutBudget.deadlineMs);
    const key = () => host.gateway.buildReadRequestKey('services', fresh.sql, fresh.params,
      {...fresh.options, coalescingKey: 'earlier-flight'});
    t.not(key(), key(), 'even an explicit request key cannot join a stale flight');
    t.same(host.ledgerRows().map((row) => row.target_node_id), [NODE.PLANNER]);
  });

test('a successful leader-local answer cannot substitute for quorum confirmation',
  {timeout: CASE_TIMEOUT_MS}, async (t) => {
    const world = await start(t);
    const host = await openPlannerHost(t, world);
    const read = host.gateway.readAuthoritativeRows.bind(host.gateway);
    let earlier;
    host.gateway.readAuthoritativeRows = async (table, sql, params, options) => {
      if (options?.quorumRead) return earlier;
      const result = await read(table, sql, params, options);
      if (options?.ownerFactFloor && table === 'services') earlier = result;
      return result;
    };
    const result = await host.createAdd();
    t.equal(earlier?.success, true);
    t.equal(refusalOf(result.error)?.authoritativeReasonCode,
      OWNER_FACT_UNAVAILABLE_REASON.ANSWER_FOR_ANOTHER_REQUEST);
    t.same(host.ledgerRows(), []);
  });

test('two quorum reads remain independently owned until both settle',
  {timeout: CASE_TIMEOUT_MS}, async (t) => {
    const world = await start(t);
    const host = await openPlannerHost(t, world);
    const read = () => host.coordinator.readEntityServiceOwnerFact(buildPlannerAddRequest(), true);
    const first = world.holdNextStatementAfterRead(NODE.PEER_A);
    const a = read();
    await Promise.race([first.entered, a]);
    const second = world.holdNextStatementAfterRead(NODE.PEER_A);
    const b = read();
    let idle = false;
    const settled = host.gateway.awaitCurrentWorkIdle().then(() => {
      idle = true;
    });
    try {
      await Promise.race([second.entered, a, b]);
      t.equal(host.gateway.activeOwnerWorkCount(), 2);
      t.equal(idle, false);
      first.release();
      t.ok((await a).witness?.linearizable);
      t.equal(host.gateway.activeOwnerWorkCount(), 1);
      t.equal(idle, false);
    } finally {
      first.release();
      second.release();
    }
    t.ok((await b).witness?.linearizable);
    await settled;
    t.equal(host.gateway.activeOwnerWorkCount(), 0);
  });

test('blank and padded targets cannot bypass runtime occupancy by changing key',
  {timeout: CASE_TIMEOUT_MS}, async (t) => {
    const world = await start(t);
    const host = await openPlannerHost(t, world);
    for (const nodeId of [' ', ` ${NODE.PLANNER}`]) {
      const result = await host.createAdd({...buildPlannerAddRequest(), nodeId,
        enforceConcurrentOperationBudget: false});
      t.equal(result.error?.code, PLACEMENT_ADMISSION_ERROR.TARGET);
      t.same(host.ledgerRows(), []);
    }
  });

// Pause delivery after the coordinator has observed absence. Another ADD
// passes real placement apply, then the fixture settles it as a workflow
// writer would. The incomplete-only census now sees no competitor.
test('a completed ADD between quorum read and ledger apply invalidates the pending proposal',
  {timeout: CASE_TIMEOUT_MS}, async (t) => {
    const world = await start(t);
    const host = await openPlannerHost(t, world);
    const {coordinator} = host;
    const submit = coordinator.submitPlacementPayload.bind(coordinator);
    const winnerId = `${RUNTIME_SERVICE_ID}-r2`;
    let earlier;
    coordinator.submitPlacementPayload = async (proposal, timeoutMs) => {
      const {body} = proposal;
      const unscoped = await submit({entryId: 'runtime-add-missing-condition',
        body: {...body, positions: {}}}, timeoutMs);
      t.equal(unscoped.failureCode, PLACEMENT_ADMISSION_ERROR.BYTES);
      const padded = await submit({entryId: 'runtime-add-padded-target',
        body: {...body, moves: [{...body.moves[0], targetNodeId: `${NODE.PLANNER} `}]}},
      timeoutMs);
      t.equal(padded.failureCode, PLACEMENT_ADMISSION_ERROR.TARGET);
      const competing = {entryId: 'runtime-add-earlier',
        body: {...body, moves: [{...body.moves[0], replicaId: winnerId}]}};
      earlier = await submit(competing, timeoutMs);
      t.equal(earlier.committed, true);
      const [id] = earlier[PLACEMENT_RESULT_FIELD].operationIds;
      const updated = host.store.execute('UPDATE replica_operations SET workflow_step = ?, ' +
        'status = ?, completed_at = ? WHERE operation_id = ?',
      [WORKFLOW_STEP.ACTIVE, ReplicaStatus.ACTIVE, Date.now(), id]);
      t.equal(updated.changes, 1, 'competitor completed before original apply');
      const replay = await submit(competing, timeoutMs);
      t.same(replay[PLACEMENT_RESULT_FIELD], earlier[PLACEMENT_RESULT_FIELD],
        'identical replay returns original admission');
      return submit(proposal, timeoutMs);
    };
    const result = await host.createAdd();
    t.equal(result.error?.reasonCode, PLACEMENT_REFUSAL.RUNTIME_CLAIMS_CHANGED);
    t.equal(result.error?.admissionAnswer?.committed, true, 'refusal decided at apply');
    t.same(host.ledgerRows().map((row) => row.replica_id), [winnerId]);
  });
