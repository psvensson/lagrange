// Formation under every arrival order of its joiners (quest
// formation-ready-lease-independent-of-spread). With no bound or timeout
// expiring: every admitted joiner holds a READY lease; every priority
// control-plane partition, the operation ledger included, ends on three
// distinct READY nodes with the seed's surplus replicas removed and no
// operation unfinished; no client-facing cluster gate is open while the
// spread is unpublished; no removal takes a priority partition below its
// voter-ready floor.
//
// REAL: the join ready-signal path and the durable READY heartbeat
// (NodeJoiningService, the node lifecycle publication owner); each node's
// readiness service with the startup-authority evaluation; the membership
// publication coordinator (derivation, publication, acknowledgement); the
// planner of every priority partition, the rebalance coordinators with their
// operation workflow owners, and the replica dispatch service; the committed
// serve-eligibility answer and the priority-recovery health /readyz consumes.
// DOUBLES (formation-joint-admission-world.js states each boundary): the
// clock, the transport (mesh connectivity, one shared row store), the
// node-local publication mode, and the replica runtime with its consensus
// group: the replica handler's answers and executor reports, learner
// promotion, the replacement-target leadership transfer, the committed
// removal.
// TIME: no bound, timeout or deadline is ever reached. Retry and
// re-evaluation cadences are stepped by name, once per round
// (formation-joint-admission-rounds.js lists them); the report counts them.
//
// On main (232082669) four of the nine orders below left every admitted
// joiner waiting at the operation-ledger formation barrier (lab jobs
// b9946a68, be96bee0 and 618296c9 in the quest's evidence).
//
// LIMITS: every node reads one shared row store, so no node is ever behind
// another (no replication lag). BootstrapReadinessOwner is not mounted
// (/readyz is read through the HARD priority-recovery health it consumes).

import assert from 'node:assert/strict';
import {after, test} from 'node:test';

import {COMMITTED_MEMBERSHIP_REFUSAL} from
  '../../src/raft/raft-committed-membership-constants.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {
  ARRIVAL_SCENARIO_KIND,
  LOSING_ORDER,
  OUTCOME,
  STEPPED_CADENCE_NAMES,
  SWEEP,
  VOTER_READY_FLOOR,
  WINNING_ORDER,
  createArrivalScenarioBatch,
  describeOrder,
  formatStuckReport,
} from './formation-joint-admission-scenario.js';

const J1 = 'j1';
const J2 = 'j2';
const J3 = 'j3';
const J4 = 'j4';
const TABLE_PAD = 9;
const FOUR_JOINER_SWEEP_PREFIX = 'four/';
const SWEEP_KEY_PREFIX = 'sweep:';
const BATCH_PRIORITY = Object.freeze({
  FOUR_JOINER: 3,
  TWO_JOINER: 2,
  SHORT: 1,
  SINGLE_NODE: 0,
});
const SCENARIO_KEY = Object.freeze({
  WINNING: 'winning',
  LOSING: 'losing',
  DEAD_READY_PRE: 'dead-ready-pre',
  DEAD_READY_POST: 'dead-ready-post',
  DURABLE_REJOIN: 'durable-rejoin',
  ROLLING_RESTART_JOINER: 'rolling-restart-joiner',
  ROLLING_RESTART_SEED: 'rolling-restart-seed',
  WIPED_DATA_DIR: 'wiped-data-dir',
  SINGLE_NODE: 'single-node',
  SCALE_OUT: 'scale-out',
});

function sweepKeyFor(entry) {
  if (entry.order === LOSING_ORDER) return SCENARIO_KEY.LOSING;
  if (entry.order === WINNING_ORDER) return SCENARIO_KEY.WINNING;
  return `${SWEEP_KEY_PREFIX}${entry.name}`;
}

function assertEveryAdmittedJoinerReady(report, label) {
  assert.equal(report.fixpoint, true,
    `${label}: the world must reach a fixpoint inside the round cap`);
  assert.deepEqual(report.stuckJoiners, [],
    `${label}: every admitted joiner holds a READY lease at the fixpoint ` +
    `with no timer expiring\n${formatStuckReport(report)}`);
}

function assertSafety(report, label) {
  assert.deepEqual(report.safety.openClusterGates, [],
    `${label}: no client-facing cluster gate is open while the spread is ` +
    'unpublished');
  assert.deepEqual(report.safety.floorViolations, [],
    `${label}: no priority partition drops below its voter-ready floor`);
  assert.deepEqual(report.safety.summaryAheadOfRows, [],
    `${label}: the published summary never states a spread the rows lack`);
}

// The spread half: three distinct READY voter holders per priority
// partition, the surplus removed, nothing unfinished, the summary satisfied.
function assertSpreadComplete(report, label) {
  const detail = `${label}\n${formatStuckReport(report)}`;
  assert.equal(report.fixpoint, true,
    `${label}: the world must reach a fixpoint inside the round cap`);
  assert.equal(report.spread.spreadOnDistinctNodes, true,
    `every priority partition is on three distinct READY nodes: ${detail}`);
  assert.equal(report.spread.surplusRemoved, true,
    `the surplus replicas are removed: ${detail}`);
  assert.deepEqual(report.spread.unfinishedOperations, [],
    `no operation is left unfinished: ${detail}`);
  assert.equal(report.spread.summarySatisfied, true,
    `the published priority summary is satisfied: ${detail}`);
  assert.deepEqual(report.spentBounds, [], `${label}: no bound was spent`);
}

function lowestFloor(report) {
  return Math.min(...Object.values(report.safety.lowestVoterReady));
}

const scenarioBatch = createArrivalScenarioBatch([
  {
    key: SCENARIO_KEY.WINNING,
    priority: BATCH_PRIORITY.TWO_JOINER,
    payload: {kind: ARRIVAL_SCENARIO_KIND.ORDER, order: WINNING_ORDER},
  },
  {
    key: SCENARIO_KEY.LOSING,
    priority: BATCH_PRIORITY.TWO_JOINER,
    payload: {kind: ARRIVAL_SCENARIO_KIND.ORDER, order: LOSING_ORDER},
  },
  ...SWEEP
    .filter((entry) =>
      entry.order !== LOSING_ORDER && entry.order !== WINNING_ORDER)
    .map((entry) => ({
      key: sweepKeyFor(entry),
      priority: entry.name.startsWith(FOUR_JOINER_SWEEP_PREFIX) ?
        BATCH_PRIORITY.FOUR_JOINER :
        BATCH_PRIORITY.TWO_JOINER,
      payload: {kind: ARRIVAL_SCENARIO_KIND.ORDER, order: entry.order},
    })),
  {
    key: SCENARIO_KEY.DEAD_READY_PRE,
    priority: BATCH_PRIORITY.SHORT,
    payload: {kind: ARRIVAL_SCENARIO_KIND.DEAD_READY_PRE},
  },
  {
    key: SCENARIO_KEY.DEAD_READY_POST,
    priority: BATCH_PRIORITY.SHORT,
    payload: {kind: ARRIVAL_SCENARIO_KIND.DEAD_READY_POST},
  },
  {
    key: SCENARIO_KEY.DURABLE_REJOIN,
    priority: BATCH_PRIORITY.TWO_JOINER,
    payload: {kind: ARRIVAL_SCENARIO_KIND.DURABLE_REJOIN},
  },
  {
    key: SCENARIO_KEY.ROLLING_RESTART_JOINER,
    priority: BATCH_PRIORITY.TWO_JOINER,
    payload: {kind: ARRIVAL_SCENARIO_KIND.ROLLING_RESTART_JOINER},
  },
  {
    key: SCENARIO_KEY.ROLLING_RESTART_SEED,
    priority: BATCH_PRIORITY.TWO_JOINER,
    payload: {kind: ARRIVAL_SCENARIO_KIND.ROLLING_RESTART_SEED},
  },
  {
    key: SCENARIO_KEY.WIPED_DATA_DIR,
    priority: BATCH_PRIORITY.TWO_JOINER,
    payload: {
      kind: ARRIVAL_SCENARIO_KIND.WIPED_DATA_DIR,
      failedStatus: ReplicaStatus.FAILED,
      missingRecordReason: COMMITTED_MEMBERSHIP_REFUSAL.DURABLE_RECORD_MISSING,
    },
  },
  {
    key: SCENARIO_KEY.SINGLE_NODE,
    priority: BATCH_PRIORITY.SINGLE_NODE,
    payload: {kind: ARRIVAL_SCENARIO_KIND.ORDER, order: []},
  },
  {
    key: SCENARIO_KEY.SCALE_OUT,
    priority: BATCH_PRIORITY.TWO_JOINER,
    payload: {kind: ARRIVAL_SCENARIO_KIND.SCALE_OUT},
  },
]);

after(async () => {
  await scenarioBatch.close();
});

const losingReport = () => scenarioBatch.get(SCENARIO_KEY.LOSING);

test('negative control: one joiner per derivation releases every joiner ' +
  'and completes the spread', async () => {
  const report = await scenarioBatch.get(SCENARIO_KEY.WINNING);
  assertEveryAdmittedJoinerReady(report, 'winning order');
  assert.deepEqual(report.admittedJoiners, [J1, J2]);
  assertSafety(report, 'winning order');
  assertSpreadComplete(report, 'winning order');
});

test('no joiner consults a formation barrier or a release handoff',
  async () => {
    const report = await losingReport();
    process.stdout.write(`MEASURED LOSING ORDER ${describeOrder(LOSING_ORDER)}\n` +
      `${formatStuckReport(report)}\n`);
    assert.equal(report.fixpoint, true);
    assert.deepEqual(report.admittedJoiners, [J1, J2]);
    for (const joiner of report.joiners) {
      assert.equal(joiner.readyLease, true);
      assert.equal(joiner.barrier, null, 'no barrier state is ever stated');
      assert.deepEqual(joiner.armedSleeps, [], 'no joiner waits on a timer');
    }
    assert.deepEqual(report.handoffTransitions, [],
      'no formation-release handoff transition is logged');
    assert.equal(report.authority.handoff, null,
      'the startup authority carries no release handoff');
    assert.deepEqual(report.otherPublicationKinds, [],
      'no formation-release publication row is written');
    assertSafety(report, 'measured losing order');
  });

test('liveness: the losing order releases every admitted joiner and ' +
  'completes the spread', async () => {
  const report = await losingReport();
  assertEveryAdmittedJoinerReady(report, 'losing order');
  assertSpreadComplete(report, 'losing order');
});

test('the ledger quorum hold engages while the ledger is concentrated and ' +
  'releases once it is spread', async () => {
  const report = await losingReport();
  process.stdout.write('OPERATION SEQUENCE (losing order)\n' +
    `${report.timeline.join('\n')}\n` +
    `ledger hold: ${JSON.stringify(report.ledgerHold)}\n` +
    `planner refusals: ${JSON.stringify(report.refusalReasons)}\n` +
    `gates: ${JSON.stringify(report.gates)}\n`);
  assert.ok(report.ledgerHold.engagedRounds.length > 0,
    'dependent moves are deferred while the ledger quorum is concentrated');
  assert.ok(Math.max(...report.ledgerHold.engagedRounds) < report.rounds,
    'the hold is not standing at the fixpoint');
  // The removals the floor admitted, and the count it never went below.
  assert.ok(report.safety.admittedRemovals > 0,
    'the run admitted removals, so the floor probe observed some');
  assert.equal(lowestFloor(report), VOTER_READY_FLOOR);
});

test('cadences are stepped by name and no bound expires', async () => {
  const report = await losingReport();
  process.stdout.write('CADENCES STEPPED (losing order) ' +
    `${JSON.stringify(report.steppedCadences)}\n` +
    `elapsed ${report.elapsedMs} ms, shortest armed bound ` +
    `${report.shortestArmedDelayMs} ms\n` +
    'ARMED AND NEVER RUN ' +
    `${JSON.stringify(report.timersThatWouldHaveToExpire)}\n`);
  assert.deepEqual(Object.keys(report.steppedCadences).sort(),
    [...STEPPED_CADENCE_NAMES].sort());
  assert.ok(report.elapsedMs < report.shortestArmedDelayMs);
  assert.deepEqual(report.spentBounds, []);
});

test('sweep: every arrival order releases every admitted joiner and ' +
  'completes the spread', async () => {
  const rows = await Promise.all(SWEEP.map(async (entry) => ({
    name: entry.name,
    report: await scenarioBatch.get(sweepKeyFor(entry)),
  })));
  process.stdout.write('ARRIVAL-ORDER SWEEP\n' + rows.map(({name, report}) =>
    `${report.outcome.padEnd(TABLE_PAD)} ${name} ` +
    `stuck=[${report.stuckJoiners}] rounds=${report.rounds} ` +
    `spread=${report.spread.spreadOnDistinctNodes} ` +
    `surplusRemoved=${report.spread.surplusRemoved} ` +
    `unfinished=${report.spread.unfinishedOperations.length} ` +
    `summary=${report.spread.summarySatisfied} ` +
    `removals=${report.safety.admittedRemovals} ` +
    `lowestVoterReady=${lowestFloor(report)} ` +
    `holdRounds=${report.ledgerHold.engagedRounds.length}`).join('\n') +
    '\n');
  for (const {name, report} of rows) {
    assertSafety(report, name);
  }
  const stuck = rows.filter(({report}) => report.outcome !== OUTCOME.RELEASED);
  assert.deepEqual(stuck.map(({name}) => name), [],
    'arrival orders whose admitted joiners never publish READY');
  for (const {name, report} of rows) {
    assertSpreadComplete(report, name);
  }
});

test('dead-ready-node-witnessed: pre-placement and post-placement death ' +
  'exclude expired READY lease from placement and removal floor', async () => {
  // 1. Pre-placement death: j2 dies after publishing READY before any placement.
  const prePlacementReport = await scenarioBatch.get(
    SCENARIO_KEY.DEAD_READY_PRE,
  );
  process.stdout.write('DEAD-READY-NODE (pre-placement)\n' +
    `membership=${JSON.stringify(prePlacementReport.membership)}\n` +
    `placement=${JSON.stringify(prePlacementReport.placement)}\n` +
    `spread=${JSON.stringify(prePlacementReport.spread)}\n`);
  assertSafety(prePlacementReport, 'dead-ready-node pre-placement');
  assert.equal(lowestFloor(prePlacementReport), VOTER_READY_FLOOR);
  for (const holders of Object.values(prePlacementReport.placement)) {
    assert.equal(
      holders.some((holder) => holder.startsWith(`${J2}:`)),
      false,
      'dead joiner receives no placement after its READY lease lapses',
    );
  }

  // 2. Post-placement death (9e943db3 witness): j1 dies with expired READY
  // lease after receiving ACTIVE voter replicas on control_plane_publications-p1
  // and replica_operations-p1 while seed still holds 2 ACTIVE voters on
  // replica_operations-p1 (surplus voter about to be removed in round 7).
  // Seed must refuse to remove its surplus voter down to 2 live READY voters
  // while j1's lease is expired, and converge once j1 recovers (or a
  // replacement node joins).
  const {
    report: postPlacementReport,
    seedLedgerVotersBeforeDeath,
    seedLedgerVotersWhileDead,
  } = await scenarioBatch.get(SCENARIO_KEY.DEAD_READY_POST);
  assert.equal(seedLedgerVotersBeforeDeath, 2,
    'seed holds 2 ACTIVE ledger voters before round 7 removal evaluation');
  assert.equal(seedLedgerVotersWhileDead, 2,
    'seed refuses to remove its surplus ledger voter while j1 lease is expired');
  assertEveryAdmittedJoinerReady(
    postPlacementReport, 'dead-ready-node post-placement');
  assertSafety(postPlacementReport, 'dead-ready-node post-placement');
  assertSpreadComplete(postPlacementReport, 'dead-ready-node post-placement');
  assert.equal(lowestFloor(postPlacementReport), VOTER_READY_FLOOR);
});

test('join-core-coupling: durable-rejoin converges to TRAFFIC_READY',
  async () => {
    const report = await scenarioBatch.get(SCENARIO_KEY.DURABLE_REJOIN);
    assertEveryAdmittedJoinerReady(report, 'durable-rejoin');
    assertSafety(report, 'durable-rejoin');
    assertSpreadComplete(report, 'durable-rejoin');
    assert.equal(lowestFloor(report), VOTER_READY_FLOOR);
    for (const nodeId of ['seed', J1, J2]) {
      assert.equal(report.clusterGates.serve[nodeId]?.decision, 'eligible');
      assert.equal(
        report.clusterGates.readyz[nodeId]?.priorityControlPlaneRecoveryHealthy,
        true,
      );
    }
  });

test('join-core-coupling: rolling-restart-joiner-during-formation converges ' +
  'to TRAFFIC_READY', async () => {
  const report = await scenarioBatch.get(SCENARIO_KEY.ROLLING_RESTART_JOINER);
  assertEveryAdmittedJoinerReady(
    report, 'rolling-restart-joiner-during-formation');
  assertSafety(report, 'rolling-restart-joiner-during-formation');
  assertSpreadComplete(report, 'rolling-restart-joiner-during-formation');
  assert.equal(lowestFloor(report), VOTER_READY_FLOOR);
});

test('join-core-coupling: rolling-restart-seed-during-formation converges ' +
  'to TRAFFIC_READY', async () => {
  const report = await scenarioBatch.get(SCENARIO_KEY.ROLLING_RESTART_SEED);
  assertEveryAdmittedJoinerReady(
    report, 'rolling-restart-seed-during-formation');
  assertSafety(report, 'rolling-restart-seed-during-formation');
  assertSpreadComplete(report, 'rolling-restart-seed-during-formation');
  assert.equal(lowestFloor(report), VOTER_READY_FLOOR);
});

test('join-core-coupling: joiner-restart-wiped-data-dir re-replicates and ' +
  'converges to TRAFFIC_READY without deleting REPLICA_OPERATIONS history',
async () => {
  // j1's data directory is wiped: its local replicas and its boot
  // incarnation reservation are gone, while neither SERVICES nor
  // REPLICA_OPERATIONS rows are deleted. Its restart reserves the number its
  // first life already registered; the D-7 registration owner refuses that
  // lifecycle (a row at its own number it never wrote), the superseding
  // incarnation becomes the floor and one new lifecycle registers above it
  // by one CAS. That fresh-storage registration fails j1's partition replicas
  // whose storage is gone, through their lifecycle owner, and placement
  // re-replicates them.
  const {
    report,
    servicesBefore,
    servicesAfterStop,
    failedAfterRegister,
    opsBefore,
    opsAfter,
    bootIncarnationBefore,
    bootIncarnationAfter,
    superseded,
  } = await scenarioBatch.get(SCENARIO_KEY.WIPED_DATA_DIR);
  assert.ok(servicesBefore >= 2,
    'j1 held ACTIVE priority partition SERVICES rows before the wipe');
  assert.equal(servicesAfterStop, servicesBefore,
    'stopping the wiped node leaves its SERVICES rows untouched');
  assert.deepEqual(superseded, [{nodeId: J1,
    bootIncarnation: bootIncarnationBefore,
    knownIncarnation: bootIncarnationBefore}],
  'the wiped node\'s first lifecycle reserved its earlier life\'s number ' +
    'and was superseded, carrying that number as the floor');
  assert.equal(bootIncarnationAfter, bootIncarnationBefore + 1,
    'the next lifecycle registers strictly above the earlier life');
  assert.equal(failedAfterRegister, servicesBefore,
    'every lost partition replica is FAILED with the open-time refusal\'s ' +
    'reason');
  assert.ok(opsBefore >= 2,
    'j1 had committed REPLICA_OPERATIONS history before the wipe');
  assert.equal(opsAfter, opsBefore,
    'REPLICA_OPERATIONS rows remain untouched in the cluster store');
  assertEveryAdmittedJoinerReady(report, 'joiner-restart-wiped-data-dir');
  assertSafety(report, 'joiner-restart-wiped-data-dir');
  assertSpreadComplete(report, 'joiner-restart-wiped-data-dir');
  assert.equal(lowestFloor(report), VOTER_READY_FLOOR);
});

test('join-core-coupling: single-node-operation and ' +
  'two-nodes-added-at-once-to-formed-three-node-cluster', async () => {
  const singleNodeReport = await scenarioBatch.get(SCENARIO_KEY.SINGLE_NODE);
  assertSafety(singleNodeReport, 'single-node-operation');
  assertSpreadComplete(singleNodeReport, 'single-node-operation');
  assert.equal(singleNodeReport.clusterGates.serve.seed?.decision, 'eligible');
  assert.equal(
    singleNodeReport.clusterGates.readyz.seed
      ?.priorityControlPlaneRecoveryHealthy,
    true,
  );

  const scaleOutReport = await scenarioBatch.get(SCENARIO_KEY.SCALE_OUT);
  assertEveryAdmittedJoinerReady(
    scaleOutReport, 'two-nodes-added-at-once-to-formed-three-node-cluster');
  assert.deepEqual(scaleOutReport.admittedJoiners, [J1, J2, J3, J4]);
  assertSafety(
    scaleOutReport, 'two-nodes-added-at-once-to-formed-three-node-cluster');
  assertSpreadComplete(
    scaleOutReport, 'two-nodes-added-at-once-to-formed-three-node-cluster');
  assert.equal(lowestFloor(scaleOutReport), VOTER_READY_FLOOR);
});
