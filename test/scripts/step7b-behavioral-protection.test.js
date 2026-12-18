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
import {SELECTION_PRECISE} from '../../scripts/checks/change-selection-constants.js';
import {selectDailyProofPlan} from '../../scripts/checks/daily-change-selection.js';
import {TABLES} from '../../src/constants/index.js';
import {
  PARTITION_MAP_INCOMPLETE_REASON,
  assertCompleteTablePartitionMap,
  evaluateTablePartitionMapCompleteness,
} from '../../src/partition/partition-routing-completeness.js';
import {PARTITION_SERVICE_REMOTE_QUERY_METHODS} from '../../src/partition/partition-service-remote-query-methods.js';
import {QUERY_ERROR_CODE} from '../../src/query/query-constants.js';
import {
  isPartitionVisibleForRouting,
  resolveActivePartitionVersion,
} from '../../src/query/sql-query-engine-table-routing-methods.js';
import {
  ADMISSION_REASON,
  checkSemanticGate,
  validateCanonicalDurabilityCaseRecord,
} from '../distributed/harness/benchmark-claim-admission.js';
import {OPERATION_OUTCOME} from '../distributed/harness/benchmark-operation-outcome.js';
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
import {
  CANONICAL_SCENARIO_A_CASE_PROOF_IDS,
  CANONICAL_SCENARIO_A_PROOF_IDS,
  OLTP_SCENARIO_A_SEMANTIC_GATE_STATUS,
} from '../distributed/harness/oltp-scenario-a-semantic-gate.js';
import {
  STORAGE_KIND,
  buildCanonicalSemanticGateCaseRecord,
} from '../distributed/harness/raw-observation-record.js';

const REPO_ROOT = process.cwd();
const PRIMARY_CLASSES_PATH = path.join(REPO_ROOT, 'test/shards/primary-classes.json');
const EXPECTED_CONVERGENCE_PROBES = Object.freeze([
  'test/integration/message-group-multi-join-formation.integration.test.js',
  'test/integration/node-join-convergence-slo.integration.test.js',
  'test/integration/user-table-metadata-fanout.integration.test.js',
]);
const MEMBERSHIP_WITNESS_TEST = 'test/node/lost-joiner-write-pause-bounded.test.js';
const MEMBERSHIP_ADMISSION_OWNERS = Object.freeze([
  'src/partition/partition-participant-transaction-pause.js',
  'src/partition/partition-participant-release-contract.js',
  'src/partition/partition-service-raft-membership-administration.js',
  'src/node/replica-handler-membership-recovery-decision.js',
]);

function checkMembershipWitnessSelected(selectPlan) {
  for (const ownerPath of MEMBERSHIP_ADMISSION_OWNERS) {
    const plan = selectPlan({root: REPO_ROOT, changedPaths: [ownerPath]});
    assert.equal(plan.kind, SELECTION_PRECISE, `${ownerPath} must produce a precise daily plan`);
    assert.ok(
      plan.tests.some((entry) => entry.path === MEMBERSHIP_WITNESS_TEST),
      `${ownerPath} must select promoted-leader witness ${MEMBERSHIP_WITNESS_TEST}`,
    );
  }
}

function makeEpochFencedService(activeVersion, partitionVersion) {
  const rows = new Map([
    [`${TABLES.TABLES}:accounts`, {table_id: 'accounts', active_partition_version: activeVersion}],
    [`${TABLES.PARTITIONS}:p1`, {partition_id: 'p1', partition_version: partitionVersion}],
  ]);
  return {
    tableId: 'accounts',
    tableName: 'accounts',
    partitionId: 'p1',
    splitReplication: null,
    mergeReplication: null,
    logger: {warn() {}, info() {}},
    systemTableCache: {get: (table, key) => rows.get(`${table}:${key}`) ?? null},
    resolveLocalActivePartitionVersion:
      PARTITION_SERVICE_REMOTE_QUERY_METHODS.resolveLocalActivePartitionVersion,
    resolveEpochEvidenceGapOutcome:
      PARTITION_SERVICE_REMOTE_QUERY_METHODS.resolveEpochEvidenceGapOutcome,
    rejectStalePartitionEpochWrite:
      PARTITION_SERVICE_REMOTE_QUERY_METHODS.rejectStalePartitionEpochWrite,
  };
}

function checkSplitAndRoutingInvariant(
  evaluateCompleteness,
  assertComplete,
  isVisibleForRouting,
  rejectWriteEpoch,
) {
  const tableInfo = {
    table_name: 'accounts',
    key_type: 'INTEGER',
    partition_count: 3,
    active_partition_version: 4,
  };
  const gappedMap = [
    {partitionId: 'p1', keyRange: {start: null, end: 100}, partition_version: 4, state: 'NORMAL'},
    {partitionId: 'p2', keyRange: {start: 200, end: 300}, partition_version: 4, state: 'NORMAL'},
    {partitionId: 'p3', keyRange: {start: 300, end: null}, partition_version: 4, state: 'NORMAL'},
  ];
  const overlappingMap = [
    {partitionId: 'p1', keyRange: {start: null, end: 200}, partition_version: 4, state: 'NORMAL'},
    {partitionId: 'p2', keyRange: {start: 150, end: 300}, partition_version: 4, state: 'NORMAL'},
    {partitionId: 'p3', keyRange: {start: 300, end: null}, partition_version: 4, state: 'NORMAL'},
  ];
  // Separate 2-of-3 count mismatch control (distinct from pure stale-epoch rejection).
  const countMismatchMap = [
    {partitionId: 'p1', keyRange: {start: null, end: 100}, partition_version: 4, state: 'NORMAL'},
    {partitionId: 'p2', keyRange: {start: 100, end: null}, partition_version: 4, state: 'NORMAL'},
  ];
  // Structurally valid, correctly sized 3-of-3 map from stale catalog epoch 3 (zero count/gap error).
  const validCountStaleEpochMap = [
    {partitionId: 'p1', keyRange: {start: null, end: 100}, partition_version: 3, state: 'NORMAL'},
    {partitionId: 'p2', keyRange: {start: 100, end: 200}, partition_version: 3, state: 'NORMAL'},
    {partitionId: 'p3', keyRange: {start: 200, end: null}, partition_version: 3, state: 'NORMAL'},
  ];
  const recoveredCutoverMap = [
    {partitionId: 'p1', keyRange: {start: null, end: 100}, partition_version: 4, state: 'NORMAL'},
    {partitionId: 'p2', keyRange: {start: 100, end: 200}, partition_version: 4, state: 'NORMAL'},
    {partitionId: 'p3', keyRange: {start: 200, end: null}, partition_version: 4, state: 'NORMAL'},
  ];

  const gapResult = evaluateCompleteness(tableInfo, gappedMap);
  assert.equal(gapResult.complete, false, 'gap must never return a misleading complete map');
  assert.equal(gapResult.reason, PARTITION_MAP_INCOMPLETE_REASON.RANGE_GAP);
  assert.throws(() => assertComplete('accounts', tableInfo, gappedMap));

  const overlapResult = evaluateCompleteness(tableInfo, overlappingMap);
  assert.equal(overlapResult.complete, false, 'overlap must never return a misleading complete map');
  assert.equal(overlapResult.reason, PARTITION_MAP_INCOMPLETE_REASON.RANGE_OVERLAP);
  assert.throws(() => assertComplete('accounts', tableInfo, overlappingMap));

  const countResult = evaluateCompleteness(tableInfo, countMismatchMap);
  assert.equal(countResult.complete, false, '2-of-3 count mismatch must fail closed');
  assert.equal(countResult.reason, PARTITION_MAP_INCOMPLETE_REASON.PARTITION_COUNT_MISMATCH);

  // Confirm the 3-of-3 stale-epoch map is structurally complete on its own (no count/gap defect),
  // then prove the REAL routing-visibility and write-fence owners reject epoch 3 and accept epoch 4.
  const completeStale = evaluateTablePartitionMapCompleteness(
    tableInfo, validCountStaleEpochMap,
  );
  assert.equal(completeStale.complete, true);
  const activeVersion = resolveActivePartitionVersion(tableInfo);
  assert.equal(activeVersion, 4);
  const visibleStale = validCountStaleEpochMap.filter((p) => isVisibleForRouting(p, activeVersion));
  assert.equal(visibleStale.length, 0, 'stale-epoch partitions must not be visible for current-epoch routing');
  const staleRoutingResult = evaluateCompleteness(tableInfo, visibleStale);
  assert.equal(staleRoutingResult.complete, false, 'structurally valid stale-epoch map must fail closed');
  assert.equal(staleRoutingResult.reason, PARTITION_MAP_INCOMPLETE_REASON.EMPTY_PARTITION_MAP);
  assert.throws(() => assertComplete('accounts', tableInfo, visibleStale));

  const staleWriteRefusal = rejectWriteEpoch(3, {sql: 'INSERT INTO accounts VALUES (10, 100)'});
  assert.ok(staleWriteRefusal, 'write planned against valid-count stale epoch 3 must be rejected');
  assert.equal(staleWriteRefusal.success, false);
  assert.equal(staleWriteRefusal.errorCode, QUERY_ERROR_CODE.STALE_PARTITION_EPOCH);
  assert.equal(
    rejectWriteEpoch(4, {sql: 'INSERT INTO accounts VALUES (10, 100)'}),
    null,
    'write planned against current epoch 4 must succeed',
  );

  // After cutover recovery, epoch-4 partitions are visible, completeness succeeds, and keys route uniquely.
  const visibleCurrent = recoveredCutoverMap.filter((p) => isVisibleForRouting(p, activeVersion));
  assert.equal(visibleCurrent.length, 3);
  const recoveredResult = evaluateCompleteness(tableInfo, visibleCurrent);
  assert.equal(recoveredResult.complete, true);
  assert.doesNotThrow(() => assertComplete('accounts', tableInfo, visibleCurrent));
  const committedByKey = new Map([
    [10, {partitionId: 'p1', balance: 100}],
    [150, {partitionId: 'p2', balance: 250}],
    [350, {partitionId: 'p3', balance: 400}],
  ]);
  const ownerOf = (key) => visibleCurrent.filter((p) => {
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

test('Invariant 1 & 2: membership witness stays selected and split/routing rejects gaps, overlaps, count mismatches, and valid-count stale epochs', () => {
  // Invariant 1: real daily selector keeps lost-joiner-write-pause-bounded selected on admission owner edits.
  checkMembershipWitnessSelected(selectDailyProofPlan);
  assert.throws(
    () => checkMembershipWitnessSelected(() => ({kind: SELECTION_PRECISE, tests: []})),
    /must select promoted-leader witness/u,
  );

  // Invariant 2: real routing completeness, routing visibility, and partition-boundary epoch fence pass.
  const service = makeEpochFencedService(4, 4);
  const realRejectWriteEpoch = (expectedVersion, payload) =>
    service.rejectStalePartitionEpochWrite(expectedVersion, payload);
  checkSplitAndRoutingInvariant(
    evaluateTablePartitionMapCompleteness,
    assertCompleteTablePartitionMap,
    isPartitionVisibleForRouting,
    realRejectWriteEpoch,
  );

  // Deliberately broken completeness, broken epoch visibility, and broken write epoch fence each fail.
  assert.throws(
    () => checkSplitAndRoutingInvariant(
      () => ({complete: true, reason: null}),
      () => {},
      isPartitionVisibleForRouting,
      realRejectWriteEpoch,
    ),
    /gap must never return a misleading complete map/u,
  );
  assert.throws(
    () => checkSplitAndRoutingInvariant(
      evaluateTablePartitionMapCompleteness,
      assertCompleteTablePartitionMap,
      () => true,
      realRejectWriteEpoch,
    ),
    /stale-epoch partitions must not be visible/u,
  );
  assert.throws(
    () => checkSplitAndRoutingInvariant(
      evaluateTablePartitionMapCompleteness,
      assertCompleteTablePartitionMap,
      isPartitionVisibleForRouting,
      () => null,
    ),
    /write planned against valid-count stale epoch 3 must be rejected/u,
  );
});

function checkTransactionUnknownOutcomeInvariant(reconcileRows) {
  const scale = {districtsPerWarehouse: 10};
  const before = {orders: 100, history: 50, new_order: 20, order_line: 400};
  const op1 = {
    operationId: 'op-committed-1',
    operationKind: 'new_order',
    outcome: OPERATION_OUTCOME.COMMITTED,
    attempts: [{attempt: 1, status: OPERATION_OUTCOME.COMMITTED}],
    effectSummary: {lineCount: 3},
  };
  const delayedReplyOp = {
    operationId: 'op-delayed-reply-2',
    operationKind: 'new_order',
    outcome: OPERATION_OUTCOME.UNRESOLVED,
    attempts: [{attempt: 1, status: OPERATION_OUTCOME.UNRESOLVED, reason: 'commit-reply-delayed'}],
    effectSummary: null,
  };

  // Independent state reconciliation accepts a single eventual apply of the unresolved op
  // without coercing it into committedEffects, and rejects duplicate effects past maxExcess.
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

function buildValidScenarioADurabilityRun() {
  const campaignId = 'step7b-campaign-001';
  const imageId = `sha256:${'d'.repeat(64)}`;
  const roles = ['a', 'b', 'c'].map((ch, idx) => ({
    role: 'lagrange-node',
    host: `gcp-host-${idx + 1}`,
    containerId: ch.repeat(64),
  }));
  const products = roles.map((r) => ({
    nodeId: r.containerId,
    containerId: r.containerId,
    role: r.role,
    host: r.host,
    imageId,
    imageRef: 'europe-north1-docker.pkg.dev/p/lagrange/lagrange:sha-abc',
  }));
  const endpoint = {host: roles[0].host, port: 5432, containerId: roles[0].containerId};
  const binding = {
    campaignId,
    containerId: endpoint.containerId,
    imageId,
    endpoint: `${endpoint.host}:${endpoint.port}`,
  };
  const targetRole = roles[1];
  const faultEvidence = {
    containerId: targetRole.containerId,
    host: targetRole.host,
    faultTarget: {
      nodeId: targetRole.containerId,
      role: targetRole.role,
      host: targetRole.host,
      isDataReplica: true,
      pgHostOnly: false,
    },
    startedAtBefore: '2026-12-18T10:00:00.000Z',
    startedAtAfter: '2026-12-18T10:01:00.000Z',
    beforeIncarnation: `${targetRole.containerId}:2026-12-18T10:00:00.000Z`,
    afterIncarnation: `${targetRole.containerId}:2026-12-18T10:01:00.000Z`,
    storageContinuity: 'preserved',
    retainedObligations: ['committed_payment_rows', 'full_oltp_state_sha256'],
  };
  const caseIds = [
    'new-order-contention', 'visibility', 'payment', 'order-status', 'delivery',
    'stock-level', 'failure-atomicity', 'retryable-conflict', 'durability',
  ];
  const cases = JSON.parse(JSON.stringify(caseIds.map((caseId) => {
    const proofIds = [...CANONICAL_SCENARIO_A_CASE_PROOF_IDS[caseId]];
    return buildCanonicalSemanticGateCaseRecord({
      proofCase: {id: caseId, proofIds},
      binding,
      evaluation: {passed: true, failures: []},
      proofRecord: {
        evidenceId: `lagrange-${caseId}`,
        system: 'lagrange',
        status: 'passed',
        artifactSha256: 'e'.repeat(64),
        proofIds,
      },
      ...(caseId === 'durability' ? {faultEvidence} : {}),
    });
  })));
  const semanticGate = {
    system: 'lagrange',
    status: OLTP_SCENARIO_A_SEMANTIC_GATE_STATUS.PASSED,
    passed: [...CANONICAL_SCENARIO_A_PROOF_IDS],
    failed: [],
    missing: [],
    passedCount: CANONICAL_SCENARIO_A_PROOF_IDS.length,
    failedCount: 0,
    missingCount: 0,
    binding,
    bindings: [binding],
    cases,
    proofs: cases.map((c) => c.proofRecord),
  };
  return {
    campaignId,
    targetId: 'lagrange',
    plan: {profileClass: 'capacity'},
    identity: {products},
    deployment: {
      endpoint,
      hosts: roles.map((r, idx) => ({ip: r.host, hostId: r.host, bootId: `boot-${idx + 1}`})),
      roles,
      products: products.map((p) => ({...p})),
      storage: roles.map((r) => ({
        role: r.role, host: r.host, containerId: r.containerId,
        mount: '/data', kind: STORAGE_KIND.HOST_VOLUME,
      })),
    },
    correctness: {semanticGate},
  };
}

function checkUnengagedFaultGate(checkGate, validRun) {
  // Positive control: canonical bound run passes semantic gate with zero reasons.
  assert.deepEqual(checkGate(validRun), [], 'valid canonical bound Scenario A run must pass gate');

  // Single mutation: mark durability case not-executed -> must reject as incomplete/not-passed (NOT unbound).
  const unengagedRun = structuredClone(validRun);
  const durCase = unengagedRun.correctness.semanticGate.cases.find((c) => c.caseId === 'durability');
  durCase.status = 'not-executed';
  const gateReasons = checkGate(unengagedRun);
  assert.equal(
    gateReasons.includes(ADMISSION_REASON.SEMANTIC_GATE_UNBOUND),
    false,
    `bound fixture must reach case inspection rather than short-circuiting as unbound: [${gateReasons.join(', ')}]`,
  );
  assert.ok(
    gateReasons.includes(ADMISSION_REASON.SEMANTIC_GATE_INCOMPLETE) ||
    gateReasons.includes(ADMISSION_REASON.SEMANTIC_GATE_NOT_PASSED),
    `unengaged failure injection must be rejected: [${gateReasons.join(', ')}]`,
  );
}

function checkUnboundDurabilityTarget(validateDurability, validRun) {
  // Positive control: canonical durability case bound to deployment role[1] passes validation.
  const validDurCase = validRun.correctness.semanticGate.cases.find((c) => c.caseId === 'durability');
  const okVerdict = validateDurability(validDurCase, validRun);
  assert.equal(
    okVerdict.valid,
    true,
    `canonical bound durability case must pass: [${(okVerdict.reasons || []).join(', ')}]`,
  );

  // Single mutation: point faultTarget to a ghost container/node absent from deployment -> durability_fault_target_unbound.
  const ghostDurCase = structuredClone(validDurCase);
  const ghostId = 'f'.repeat(64);
  ghostDurCase.faultEvidence.containerId = ghostId;
  ghostDurCase.faultEvidence.faultTarget.nodeId = ghostId;
  ghostDurCase.faultEvidence.beforeIncarnation = `${ghostId}:2026-12-18T10:00:00.000Z`;
  ghostDurCase.faultEvidence.afterIncarnation = `${ghostId}:2026-12-18T10:01:00.000Z`;
  const badVerdict = validateDurability(ghostDurCase, validRun);
  assert.equal(badVerdict.valid, false, 'unbound fault injection target must be refused');
  assert.ok(
    badVerdict.reasons.includes('durability_fault_target_unbound'),
    `expected durability_fault_target_unbound, got [${badVerdict.reasons.join(', ')}]`,
  );
}

function checkIncompleteReadback(reconcileFinal) {
  const incompleteReadback = reconcileFinal(
    [{
      operationKind: 'new_order',
      outcome: OPERATION_OUTCOME.COMMITTED,
      attempts: [{attempt: 1}, {attempt: 2}],
      effectSummary: {lineCount: 2},
    }],
    {snapshot: null, error: 'before-readback-unavailable'},
    {snapshot: null, error: 'after-readback-unavailable'},
    {districtsPerWarehouse: 10},
  );
  assert.equal(
    incompleteReadback.status,
    OLTP_RECONCILIATION_STATUS.UNOBSERVED,
    'incomplete readback must never reconcile',
  );
}

test('Invariant 5: Scenario A/B rejects unengaged failure injection, unbound fault targets, and incomplete readback', () => {
  const validRun = buildValidScenarioADurabilityRun();

  // Real owners pass all three positive+negative controls.
  checkUnengagedFaultGate(checkSemanticGate, validRun);
  checkUnboundDurabilityTarget(validateCanonicalDurabilityCaseRecord, validRun);
  checkIncompleteReadback(reconcileOltpFinalState);

  // Each deliberately broken variant is verified to fail its own check independently.
  assert.throws(
    () => checkUnengagedFaultGate(() => [], validRun),
    /unengaged failure injection must be rejected/u,
  );
  assert.throws(
    () => checkUnboundDurabilityTarget(() => ({valid: true, reasons: []}), validRun),
    /unbound fault injection target must be refused/u,
  );
  assert.throws(
    () => checkIncompleteReadback(() => ({status: OLTP_RECONCILIATION_STATUS.RECONCILED})),
    /incomplete readback must never reconcile/u,
  );
});
