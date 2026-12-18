// Step 7B Behavioral Protection: targeted Core-owned negative counterexamples
// and deliberately-broken-variant controls linking model-level invariants to
// real production/harness owners. Kept out of routine broad mutation runs.
//
// Inventory of existing owner witnesses already covering parts of these five
// invariants (verified prior to adding only the missing cross-cutting controls):
//   1. Membership: test/node/lost-joiner-write-pause-bounded.test.js (Step 1A)
//   2. Split & routing: test/query/torn-partition-map-routing-completeness.test.js
//   3. Transactions: test/query/unknown-outcome-same-entry.test.js,
//      test/query/transaction-coordinator-settlement.test.js
//   4. Formation: test/distributed/harness/__tests__/benchmark-partition-convergence.test.js,
//      test/distributed/harness/__tests__/formation-placement-window-sampler.test.js
//   5. Scenario A/B: test/distributed/harness/__tests__/benchmark-claim-admission.test.js,
//      test/distributed/harness/__tests__/scenario-b-configuration-contracts.test.js

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {
  PARTITION_MAP_INCOMPLETE_REASON,
  assertCompleteTablePartitionMap,
  evaluateTablePartitionMapCompleteness,
} from '../../src/partition/partition-routing-completeness.js';
import {
  ADMISSION_REASON,
  checkSemanticGate,
  validateCanonicalDurabilityCaseRecord,
} from '../distributed/harness/benchmark-claim-admission.js';
import {
  OLTP_RECONCILIATION_STATUS,
  reconcileOltpFinalState,
  reconcileOltpTableRows,
} from '../distributed/harness/benchmark-oltp-state-reconciliation.js';
import {
  BENCHMARK_CRITICAL_CONTROL_PLANE_STABILITY_STATE,
  BENCHMARK_PARTITION_CONVERGENCE_STATE,
  buildBenchmarkCriticalControlPlaneStabilitySnapshot,
  buildBenchmarkLoadAdmissionSnapshot,
  resolveBenchmarkPartitionConvergenceState,
} from '../distributed/harness/benchmark-partition-convergence.js';

const REPO_ROOT = process.cwd();
const PRIMARY_CLASSES_PATH = path.join(REPO_ROOT, 'test/shards/primary-classes.json');
const EXPECTED_CONVERGENCE_PROBES = Object.freeze([
  'test/integration/message-group-multi-join-formation.integration.test.js',
  'test/integration/node-join-convergence-slo.integration.test.js',
  'test/integration/user-table-metadata-fanout.integration.test.js',
]);

function checkSplitAndRoutingInvariant(evaluateCompleteness, assertComplete) {
  const tableInfo = {
    table_name: 'accounts',
    key_type: 'INTEGER',
    partition_count: 3,
    catalogEpoch: 4,
  };
  const gappedMap = [
    {partitionId: 'p1', keyRange: {start: null, end: 100}, catalogEpoch: 4},
    {partitionId: 'p2', keyRange: {start: 200, end: 300}, catalogEpoch: 4},
    {partitionId: 'p3', keyRange: {start: 300, end: null}, catalogEpoch: 4},
  ];
  const overlappingMap = [
    {partitionId: 'p1', keyRange: {start: null, end: 200}, catalogEpoch: 4},
    {partitionId: 'p2', keyRange: {start: 150, end: 300}, catalogEpoch: 4},
    {partitionId: 'p3', keyRange: {start: 300, end: null}, catalogEpoch: 4},
  ];
  const staleEpochMap = [
    {partitionId: 'p1', keyRange: {start: null, end: 100}, catalogEpoch: 3},
    {partitionId: 'p2', keyRange: {start: 100, end: null}, catalogEpoch: 3},
  ];
  const recoveredCutoverMap = [
    {partitionId: 'p1', keyRange: {start: null, end: 100}, catalogEpoch: 4},
    {partitionId: 'p2', keyRange: {start: 100, end: 200}, catalogEpoch: 4},
    {partitionId: 'p3', keyRange: {start: 200, end: null}, catalogEpoch: 4},
  ];

  const gapResult = evaluateCompleteness(tableInfo, gappedMap);
  assert.equal(gapResult.complete, false, 'gap must never return a misleading complete map');
  assert.equal(gapResult.reason, PARTITION_MAP_INCOMPLETE_REASON.RANGE_GAP);
  assert.throws(() => assertComplete('accounts', tableInfo, gappedMap));

  const overlapResult = evaluateCompleteness(tableInfo, overlappingMap);
  assert.equal(overlapResult.complete, false, 'overlap must never return a misleading complete map');
  assert.equal(overlapResult.reason, PARTITION_MAP_INCOMPLETE_REASON.RANGE_OVERLAP);
  assert.throws(() => assertComplete('accounts', tableInfo, overlappingMap));

  const staleResult = evaluateCompleteness(tableInfo, staleEpochMap);
  assert.equal(staleResult.complete, false, 'stale catalog epoch count mismatch must fail closed');
  assert.equal(staleResult.reason, PARTITION_MAP_INCOMPLETE_REASON.PARTITION_COUNT_MISMATCH);

  // After cutover recovery, completeness succeeds and routed keys map uniquely to committed contents.
  const recoveredResult = evaluateCompleteness(tableInfo, recoveredCutoverMap);
  assert.equal(recoveredResult.complete, true);
  assert.doesNotThrow(() => assertComplete('accounts', tableInfo, recoveredCutoverMap));
  const committedByKey = new Map([
    [10, {partitionId: 'p1', balance: 100}],
    [150, {partitionId: 'p2', balance: 250}],
    [350, {partitionId: 'p3', balance: 400}],
  ]);
  const ownerOf = (key) => recoveredCutoverMap.filter((p) => {
    const lo = p.keyRange.start === null ? -Infinity : Number(p.keyRange.start);
    const hi = p.keyRange.end === null ? Infinity : Number(p.keyRange.end);
    return key >= lo && key < hi;
  });
  for (const [key, expected] of committedByKey.entries()) {
    const owners = ownerOf(key);
    assert.equal(owners.length, 1, `key ${key} must route uniquely post-cutover`);
    assert.equal(owners[0].partitionId, expected.partitionId);
  }
}

test('Invariant 1 & 2: membership witness retained and split/routing rejects gaps, overlaps, and stale epochs', () => {
  const membershipWitness = fs.readFileSync(
    path.join(REPO_ROOT, 'test/node/lost-joiner-write-pause-bounded.test.js'),
    'utf8',
  );
  assert.match(membershipWitness, /stale.*proof|STALE_RELEASE_PROOF/u);
  assert.match(membershipWitness, /fresh.*proof|fresh release/u);

  // Real owner satisfies the split & routing invariant.
  checkSplitAndRoutingInvariant(
    evaluateTablePartitionMapCompleteness,
    assertCompleteTablePartitionMap,
  );

  // Deliberately broken variant that ignores gaps/overlaps fails the invariant check.
  const brokenCompleteness = () => ({complete: true, reason: null});
  assert.throws(
    () => checkSplitAndRoutingInvariant(brokenCompleteness, () => {}),
    /gap must never return a misleading complete map/u,
  );
});

function checkTransactionUnknownOutcomeInvariant(reconcileRows) {
  const scale = {districtsPerWarehouse: 10};
  const before = {orders: 100, history: 50, new_order: 20, order_line: 400};
  const op1 = {
    operationId: 'op-committed-1',
    operationKind: 'new_order',
    outcome: 'committed',
    attempts: [{attempt: 1, status: 'committed'}],
    effectSummary: {lineCount: 3},
  };
  const delayedReplyOp = {
    operationId: 'op-delayed-reply-2',
    operationKind: 'new_order',
    outcome: 'unresolved',
    attempts: [{attempt: 1, status: 'unknown', reason: 'commit-reply-delayed'}],
    effectSummary: null,
  };

  // Client preserves unknown/unresolved outcome; independent state read sees the delayed op landed once.
  assert.equal(delayedReplyOp.outcome, 'unresolved');
  const afterEventualSingleApply = {orders: 102, history: 50, new_order: 22, order_line: 406};
  const reconciled = reconcileRows([op1, delayedReplyOp], before, afterEventualSingleApply, scale);
  assert.equal(
    reconciled.status,
    OLTP_RECONCILIATION_STATUS.UNRESOLVED_EFFECTS_OBSERVED,
    'single eventual apply of delayed commit is explained by unresolved op',
  );
  assert.equal(reconciled.committedEffects.newOrders, 1, 'unknown op not silently counted as committed');
  assert.equal(reconciled.unresolvedRequests.newOrders, 1);

  // Duplicate effect after recovery (2 extra rows for 1 unresolved op) MUST fail reconciliation.
  const afterDuplicateApply = {orders: 103, history: 50, new_order: 23, order_line: 409};
  const duplicateVerdict = reconcileRows([op1, delayedReplyOp], before, afterDuplicateApply, scale);
  assert.equal(
    duplicateVerdict.status,
    OLTP_RECONCILIATION_STATUS.MISMATCH,
    'duplicate effect past maxExcess must be rejected as MISMATCH',
  );

  // Missing committed effect must NEVER be masked by unresolved ops.
  const afterLostCommit = {orders: 100, history: 50, new_order: 20, order_line: 400};
  const lostVerdict = reconcileRows([op1, delayedReplyOp], before, afterLostCommit, scale);
  assert.equal(lostVerdict.status, OLTP_RECONCILIATION_STATUS.MISMATCH);
}

test('Invariant 3: delayed commit preserves unknown outcome, reconciles by op ID, and rejects duplicate effects', () => {
  checkTransactionUnknownOutcomeInvariant(reconcileOltpTableRows);

  // Deliberately broken variant that coerces duplicate excess to reconciled fails the check.
  const brokenReconciler = () => ({
    status: OLTP_RECONCILIATION_STATUS.UNRESOLVED_EFFECTS_OBSERVED,
    committedEffects: {newOrders: 1},
    unresolvedRequests: {newOrders: 1},
  });
  assert.throws(
    () => checkTransactionUnknownOutcomeInvariant(brokenReconciler),
    /duplicate effect past maxExcess must be rejected as MISMATCH/u,
  );
});

function checkFormationScheduleInvariant(evaluateConvergence) {
  const primaryClasses = JSON.parse(fs.readFileSync(PRIMARY_CLASSES_PATH, 'utf8'));
  const declaredProbes = Object.entries(primaryClasses.classes)
    .filter(([, cls]) => cls === 'convergence-probe')
    .map(([file]) => file)
    .sort();
  assert.deepEqual(
    declaredProbes,
    [...EXPECTED_CONVERGENCE_PROBES].sort(),
    'all three named convergence probes must be tracked in primary-classes.json',
  );

  // Stalled schedule: control-plane backlog growing & replicas not locally ready -> blocked.
  const stalled = evaluateConvergence({
    stability: buildBenchmarkCriticalControlPlaneStabilitySnapshot({
      snapshotCoverageComplete: true,
      snapshotCoverageNodeCount: 3,
      expectedNodeCount: 3,
      controlPlaneOwnerQueueDepth: {retainedBacklogGrowthCount: 4},
    }),
    evaluations: [
      {nodeId: 'n1', replicaBearing: true, localAdmissionReady: false, admissionReady: false, reasonCodes: ['replication_lag']},
      {nodeId: 'n2', replicaBearing: true, localAdmissionReady: false, admissionReady: false, reasonCodes: ['replication_lag']},
      {nodeId: 'n3', replicaBearing: true, localAdmissionReady: false, admissionReady: false, reasonCodes: ['replication_lag']},
    ],
  });
  assert.equal(stalled.stabilityState, BENCHMARK_CRITICAL_CONTROL_PLANE_STABILITY_STATE.PENDING);
  assert.equal(stalled.readyReplicaCount, 0, 'stalled schedule cannot report ready replicas');
  assert.equal(stalled.usefulRequestAdmissible, false);

  // Converging schedule: backlog clear, RF=3 replicas ready, useful request admissible.
  const converging = evaluateConvergence({
    stability: buildBenchmarkCriticalControlPlaneStabilitySnapshot({
      snapshotCoverageComplete: true,
      snapshotCoverageNodeCount: 3,
      expectedNodeCount: 3,
    }),
    evaluations: [
      {nodeId: 'n1', replicaBearing: true, localAdmissionReady: true, admissionReady: true, reasonCodes: []},
      {nodeId: 'n2', replicaBearing: true, localAdmissionReady: true, admissionReady: true, reasonCodes: []},
      {nodeId: 'n3', replicaBearing: true, localAdmissionReady: true, admissionReady: true, reasonCodes: []},
    ],
  });
  assert.equal(converging.stabilityState, BENCHMARK_CRITICAL_CONTROL_PLANE_STABILITY_STATE.READY);
  assert.equal(converging.readyReplicaCount, 3);
  assert.equal(converging.usefulRequestAdmissible, true);
}

test('Invariant 4: formation retains stalled vs converging schedules and tracks all three convergence probes', () => {
  const realEvaluate = ({stability, evaluations}) => {
    const snapshot = buildBenchmarkLoadAdmissionSnapshot({
      criticalControlPlaneStability: stability,
      evaluations,
    });
    const states = evaluations.map((e) => resolveBenchmarkPartitionConvergenceState(e));
    const readyReplicaCount = states.filter(
      (s) => s === BENCHMARK_PARTITION_CONVERGENCE_STATE.READY_REPLICA,
    ).length;
    return {
      stabilityState: snapshot.criticalControlPlaneStability.state,
      readyReplicaCount,
      usefulRequestAdmissible:
        snapshot.criticalControlPlaneStability.state ===
          BENCHMARK_CRITICAL_CONTROL_PLANE_STABILITY_STATE.READY &&
        readyReplicaCount === evaluations.length,
    };
  };
  checkFormationScheduleInvariant(realEvaluate);

  // Deliberately broken variant marking stalled schedules as ready fails the check.
  const brokenEvaluate = () => ({
    stabilityState: BENCHMARK_CRITICAL_CONTROL_PLANE_STABILITY_STATE.READY,
    readyReplicaCount: 3,
    usefulRequestAdmissible: true,
  });
  assert.throws(
    () => checkFormationScheduleInvariant(brokenEvaluate),
    /pending|stalled schedule/iu,
  );
});

function checkScenarioFaultAndReadbackInvariant(checkGate, validateDurability, reconcileFinal) {
  const sampleRun = {
    targetId: 'lagrange-3node-rf3',
    identity: {
      products: [{
        nodeId: 'node-1',
        containerId: 'c'.repeat(64),
        imageRef: 'europe-north1-docker.pkg.dev/p/lagrange/lagrange:sha-abc',
      }],
    },
    deployment: {
      hosts: [{hostId: 'gcp-host-1', bootId: 'boot-uuid-1'}],
    },
  };

  // Unengaged failure injection: durability case marked skipped/not-executed must fail admission.
  const unengagedRun = {
    ...sampleRun,
    correctness: {
      semanticGate: {
        status: 'passed',
        system: 'lagrange',
        cases: [{
          caseId: 'durability-leader-kill',
          proofIds: ['A-DUR-01'],
          status: 'not-executed',
          faultEvidence: {faultTarget: null},
        }],
      },
    },
  };
  const gateReasons = checkGate(unengagedRun);
  assert.ok(
    gateReasons.includes(ADMISSION_REASON.SEMANTIC_GATE_INCOMPLETE) ||
    gateReasons.includes(ADMISSION_REASON.SEMANTIC_GATE_NOT_PASSED) ||
    gateReasons.includes(ADMISSION_REASON.SEMANTIC_GATE_UNBOUND),
    `unengaged failure injection must be rejected: [${gateReasons.join(', ')}]`,
  );

  // Unbound durability fault target (claimed passed without deployment join) must be rejected.
  const unboundFaultCase = validateDurability({
    caseId: 'durability-leader-kill',
    proofIds: ['A-DUR-01'],
    status: 'passed',
    faultEvidence: {
      action: 'kill-leader',
      faultTarget: {nodeId: 'wrong-node-99', containerId: 'f'.repeat(64)},
    },
  }, sampleRun);
  assert.equal(unboundFaultCase.valid, false, 'unbound fault injection target must be refused');

  // Incomplete independent readback (missing after snapshot) must never reconcile.
  const incompleteReadback = reconcileFinal(
    [{
      operationKind: 'new_order',
      outcome: 'committed',
      attempts: [{attempt: 1}, {attempt: 2}],
      effectSummary: {lineCount: 2},
    }],
    {snapshot: null, error: 'before-readback-unavailable'},
    {snapshot: null, error: 'after-readback-unavailable'},
    {districtsPerWarehouse: 10},
  );
  assert.equal(incompleteReadback.status, OLTP_RECONCILIATION_STATUS.UNOBSERVED);
}

test('Invariant 5: Scenario A/B rejects unengaged failure injection and incomplete independent readback', () => {
  checkScenarioFaultAndReadbackInvariant(
    checkSemanticGate,
    validateCanonicalDurabilityCaseRecord,
    reconcileOltpFinalState,
  );

  // Deliberately broken variant that ignores unengaged fault cases fails the check.
  assert.throws(
    () => checkScenarioFaultAndReadbackInvariant(
      () => [],
      () => ({valid: true, reasons: []}),
      () => ({status: OLTP_RECONCILIATION_STATUS.RECONCILED}),
    ),
    /unengaged failure injection must be rejected/u,
  );
});
